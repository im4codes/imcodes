use crate::port_forward::crypto::{
    compute_ecdh_shared_secret, compute_ephemeral_key_proof, derive_admission_mac_key,
    derive_e2e_transport_keys, generate_ephemeral_ecdh_keypair,
    is_port_forward_strict_trust_enabled, load_or_create_port_forward_identity,
    pin_trusted_peer_if_missing,
    read_trusted_peer_lookup_strict, sign_port_forward_transcript,
    validate_ed25519_spki_public_key, verify_ephemeral_key_proof, verify_port_forward_transcript,
    E2eIdentityContext, E2eTransportKeys, EndpointIdentityKeyPair, TranscriptParams,
    TrustedPeerLookup, PORT_FORWARD_IDENTITY_BASENAME, PORT_FORWARD_TRUSTED_PEERS_BASENAME,
};
use crate::port_forward::mux::{PortForwardCarrier, PortForwardMuxSession};
use crate::port_forward::p2p::{
    authenticate_tcp_socket, build_host_candidates, collect_interface_addresses,
    discover_stun_candidates, run_udp_hole_punch, DirectTcpTransport, ReliableUdpTransport,
    TcpAuthParams, UDP_P2P_MAGIC, UDP_PKT_ARQ_DATA, UDP_PKT_ARQ_PING,
};
use crate::port_forward::relay::RelayTransport;
use crate::port_forward::{
    deduplicate_candidates, errors, msg, validate_inbound_wire_message, ConnectMessage,
    IceServerConfig, IceUrls, InboundWireMessage, PortForwardCandidate, PortForwardRole,
    PortForwardTransport, PortForwardTransportPref, PrepareMessage,
    DIRECT_TCP_CONNECT_TIMEOUT_MS, DIRECT_TCP_PREFERENCE_WAIT_MS, DIRECT_TCP_TARGET_DIAL_DELAY_MS,
    HANDSHAKE_TIMEOUT_MS, LISTEN_HOST, MAX_CANDIDATES, MAX_CONCURRENT_STREAMS_PER_TUNNEL,
    MAX_PRECONNECT_TCP_SOCKETS, MAX_TUNNELS_PER_NODE, STUN_PROBE_TIMEOUT_MS,
    UDP_PUNCH_TIMEOUT_MS,
};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::sync::{mpsc, OwnedSemaphorePermit, Semaphore};
use tokio::time::Duration;
use x25519_dalek::StaticSecret as X25519StaticSecret;

struct PendingTcpAdmission {
    stream: TcpStream,
    _permit: OwnedSemaphorePermit,
}

struct SendTrueOnDrop(tokio::sync::watch::Sender<bool>);

impl Drop for SendTrueOnDrop {
    fn drop(&mut self) {
        let _ = self.0.send(true);
    }
}

async fn wait_cancelled(rx: &mut tokio::sync::watch::Receiver<bool>) {
    while !*rx.borrow_and_update() {
        if rx.changed().await.is_err() {
            break;
        }
    }
}

#[derive(Debug, Clone)]
pub struct ManagerOptions {
    pub stun_probe_ms: u64,
    pub udp_punch_ms: u64,
    pub handshake_ms: u64,
    pub direct_tcp_connect_ms: u64,
    pub direct_tcp_preference_wait_ms: u64,
    pub direct_tcp_target_dial_delay_ms: u64,
    pub stats_interval_ms: u64,
    pub disable_direct_tcp: bool,
    pub disable_direct_udp: bool,
    pub interface_addrs_override: Option<Vec<String>>,
}

impl Default for ManagerOptions {
    fn default() -> Self {
        Self {
            stun_probe_ms: STUN_PROBE_TIMEOUT_MS,
            udp_punch_ms: UDP_PUNCH_TIMEOUT_MS,
            handshake_ms: HANDSHAKE_TIMEOUT_MS,
            direct_tcp_connect_ms: DIRECT_TCP_CONNECT_TIMEOUT_MS,
            direct_tcp_preference_wait_ms: DIRECT_TCP_PREFERENCE_WAIT_MS,
            direct_tcp_target_dial_delay_ms: DIRECT_TCP_TARGET_DIAL_DELAY_MS,
            stats_interval_ms: 2_000,
            disable_direct_tcp: false,
            disable_direct_udp: false,
            interface_addrs_override: None,
        }
    }
}

struct TunnelState {
    tunnel_id: String,
    role: PortForwardRole,
    capability: String,
    self_server_id: String,
    peer_server_id: String,
    admission_mac_key: [u8; 32],
    ecdh_secret_key: Option<X25519StaticSecret>,
    local_public_key: String,
    peer_public_key: Option<String>,
    local_identity_public_key: String,
    peer_identity_public_key: Option<String>,
    ecdh_shared_secret: Option<[u8; 32]>,
    transport_pref: PortForwardTransportPref,
    listen_port: Option<u16>,
    target_host: Option<String>,
    target_port: Option<u16>,
    pending_client_sockets: Vec<TcpStream>,
    pre_connect_tcp_sockets: Vec<PendingTcpAdmission>,
    connect_tcp_tx: Option<mpsc::Sender<PendingTcpAdmission>>,
    pending_tcp_sem: Arc<Semaphore>,
    udp_socket: Option<Arc<UdpSocket>>,
    carrier: Option<Arc<dyn PortForwardCarrier>>,
    mux: Option<Arc<PortForwardMuxSession>>,
    relay_fallback: Option<Arc<RelayTransport>>,
    abort_tx: tokio::sync::watch::Sender<bool>,
    close_abort_tx: tokio::sync::watch::Sender<bool>,
    ttl_abort_tx: Option<tokio::sync::watch::Sender<bool>>,
    stats_abort_tx: Option<tokio::sync::watch::Sender<bool>>,
    last_stats_key: String,
    closed: bool,
}

const RECENT_CLOSED_ROLE_CACHE_LIMIT: usize = 512;

#[derive(Default)]
struct RecentClosedRoles {
    roles: HashMap<String, PortForwardRole>,
    order: VecDeque<String>,
}

impl RecentClosedRoles {
    fn record(&mut self, tunnel_id: &str, role: PortForwardRole) {
        if self.roles.contains_key(tunnel_id) {
            self.order.retain(|id| id != tunnel_id);
        }
        self.roles.insert(tunnel_id.to_string(), role);
        self.order.push_back(tunnel_id.to_string());
        while self.order.len() > RECENT_CLOSED_ROLE_CACHE_LIMIT {
            if let Some(oldest) = self.order.pop_front() {
                self.roles.remove(&oldest);
            }
        }
    }

    fn get(&self, tunnel_id: &str) -> Option<PortForwardRole> {
        self.roles.get(tunnel_id).copied()
    }

    fn remove(&mut self, tunnel_id: &str) {
        if self.roles.remove(tunnel_id).is_some() {
            self.order.retain(|id| id != tunnel_id);
        }
    }
}

pub struct PortForwardManager {
    state_dir: PathBuf,
    identity: EndpointIdentityKeyPair,
    ws_tx: mpsc::UnboundedSender<Value>,
    ws_buffered_bytes: Arc<AtomicUsize>,
    options: ManagerOptions,
    tunnels: Mutex<HashMap<String, Arc<Mutex<TunnelState>>>>,
    recent_closed_roles: Mutex<RecentClosedRoles>,
}

impl PortForwardManager {
    pub fn new(
        state_dir: PathBuf,
        ws_tx: mpsc::UnboundedSender<Value>,
        ws_buffered_bytes: Arc<AtomicUsize>,
        options: ManagerOptions,
    ) -> Result<Arc<Self>, String> {
        let identity = load_or_create_port_forward_identity(
            &state_dir.join(PORT_FORWARD_IDENTITY_BASENAME),
        );
        Ok(Arc::new(Self {
            state_dir,
            identity,
            ws_tx,
            ws_buffered_bytes,
            options,
            tunnels: Mutex::new(HashMap::new()),
            recent_closed_roles: Mutex::new(RecentClosedRoles::default()),
        }))
    }

    #[cfg(test)]
    fn pending_tcp_semaphore(&self, tunnel_id: &str) -> Option<Arc<Semaphore>> {
        self.tunnels
            .lock()
            .unwrap()
            .get(tunnel_id)
            .map(|t| Arc::clone(&t.lock().unwrap().pending_tcp_sem))
    }

    #[allow(dead_code)]
    pub fn identity_public_key_b64(&self) -> &str {
        &self.identity.public_key_b64
    }

    #[cfg(test)]
    pub fn active_tunnel_count(&self) -> usize {
        self.tunnels.lock().unwrap().len()
    }

    pub fn notify_ws_flushed(&self) {
        let relays: Vec<Arc<RelayTransport>> = self
            .tunnels
            .lock()
            .unwrap()
            .values()
            .filter_map(|t| t.lock().unwrap().relay_fallback.clone())
            .collect();
        for r in relays {
            r.notify_ws_flushed();
        }
    }

    pub async fn close_all(&self, reason: &str) {
        let ids: Vec<String> = self.tunnels.lock().unwrap().keys().cloned().collect();
        for id in ids {
            self.close_tunnel(&id, reason, false, None);
        }
    }

    fn send_ws(&self, payload: Value) {
        let _ = self.ws_tx.send(payload);
    }

    fn emit_error(&self, tunnel_id: &str, reason: &str, error: Option<&str>) {
        if tunnel_id.is_empty() {
            return;
        }
        let mut obj = json!({
            "type": msg::ERROR,
            "tunnelId": tunnel_id,
            "reason": reason,
        });
        if let Some(err) = error {
            let truncated: String = err.chars().take(512).collect();
            obj.as_object_mut()
                .unwrap()
                .insert("error".to_string(), Value::String(truncated));
        }
        self.send_ws(obj);
    }

    pub async fn handle_inbound_message(self: &Arc<Self>, raw: &Value) {
        let parsed = match validate_inbound_wire_message(raw) {
            Ok(v) => v,
            Err(err_reason) => {
                if let Some(tid) = raw.get("tunnelId").and_then(|v| v.as_str()) {
                    if crate::port_forward::is_valid_tunnel_id(tid) {
                        self.emit_error(tid, errors::INVALID_REQUEST, Some(err_reason));
                    }
                }
                return;
            }
        };

        match parsed {
            InboundWireMessage::Prepare(p) => self.handle_prepare(p).await,
            InboundWireMessage::Connect(c) => {
                let me = Arc::clone(self);
                tokio::spawn(async move {
                    me.handle_connect(c).await;
                });
            }
            InboundWireMessage::Close {
                tunnel_id,
                reason,
                role,
            } => {
                let ack_role = {
                    let tunnels = self.tunnels.lock().unwrap();
                    if let Some(t) = tunnels.get(&tunnel_id) {
                        let expected_role = t.lock().unwrap().role;
                        if role.is_none() || role == Some(expected_role) {
                            Some(expected_role)
                        } else {
                            None
                        }
                    } else if let Some(expected_role) =
                        self.recent_closed_roles.lock().unwrap().get(&tunnel_id)
                    {
                        if role.is_none() || role == Some(expected_role) {
                            Some(expected_role)
                        } else {
                            None
                        }
                    } else {
                        role
                    }
                };
                if let Some(ack_role) = ack_role {
                    self.close_tunnel(
                        &tunnel_id,
                        reason.as_deref().unwrap_or("peer_closed"),
                        false,
                        Some(ack_role),
                    );
                }
            }
            InboundWireMessage::RelayFrame { tunnel_id, data } => {
                self.handle_relay_frame(&tunnel_id, &data);
            }
            InboundWireMessage::RelayBackpressure { tunnel_id, paused } => {
                let t = self.tunnels.lock().unwrap().get(&tunnel_id).cloned();
                if let Some(t) = t {
                    let relay = t.lock().unwrap().relay_fallback.clone();
                    if let Some(r) = relay {
                        r.set_cluster_paused(paused);
                    }
                }
            }
            InboundWireMessage::Other => {}
        }
    }

    async fn handle_prepare(self: &Arc<Self>, msg_p: PrepareMessage) {
        if self.tunnels.lock().unwrap().contains_key(&msg_p.tunnel_id) {
            self.close_tunnel(&msg_p.tunnel_id, "replaced", false, None);
        }
        if self.tunnels.lock().unwrap().len() >= MAX_TUNNELS_PER_NODE {
            self.emit_error(
                &msg_p.tunnel_id,
                errors::LIMIT_EXCEEDED,
                Some("node tunnel limit exceeded"),
            );
            return;
        }

        let Ok(admission_mac_key) = derive_admission_mac_key(&msg_p.capability, &msg_p.tunnel_id) else {
            self.emit_error(
                &msg_p.tunnel_id,
                errors::INVALID_REQUEST,
                Some("invalid tunnel capability"),
            );
            return;
        };

        let ecdh = generate_ephemeral_ecdh_keypair();
        let (abort_tx, abort_rx) = tokio::sync::watch::channel(false);
        let (close_abort_tx, close_abort_rx) = tokio::sync::watch::channel(false);
        let (ttl_abort_tx, mut ttl_abort_rx) = tokio::sync::watch::channel(false);

        let tunnel_arc = Arc::new(Mutex::new(TunnelState {
            tunnel_id: msg_p.tunnel_id.clone(),
            role: msg_p.role,
            capability: msg_p.capability.clone(),
            self_server_id: msg_p.self_server_id.clone(),
            peer_server_id: msg_p.peer_server_id.clone(),
            admission_mac_key,
            ecdh_secret_key: Some(ecdh.secret),
            local_public_key: ecdh.public_key_b64.clone(),
            peer_public_key: None,
            local_identity_public_key: self.identity.public_key_b64.clone(),
            peer_identity_public_key: None,
            ecdh_shared_secret: None,
            transport_pref: msg_p.transport,
            listen_port: msg_p.listen_port,
            target_host: msg_p.target_host.clone(),
            target_port: msg_p.target_port,
            pending_client_sockets: Vec::new(),
            pre_connect_tcp_sockets: Vec::new(),
            connect_tcp_tx: None,
            pending_tcp_sem: Arc::new(Semaphore::new(MAX_PRECONNECT_TCP_SOCKETS)),
            udp_socket: None,
            carrier: None,
            mux: None,
            relay_fallback: None,
            abort_tx,
            close_abort_tx,
            ttl_abort_tx: Some(ttl_abort_tx),
            stats_abort_tx: None,
            last_stats_key: String::new(),
            closed: false,
        }));

        {
            let mut tunnels = self.tunnels.lock().unwrap();
            tunnels.insert(msg_p.tunnel_id.clone(), Arc::clone(&tunnel_arc));
            self.recent_closed_roles
                .lock()
                .unwrap()
                .remove(&msg_p.tunnel_id);
        }

        // TTL expiry watchdog
        let me_ttl = Arc::clone(self);
        let tid_ttl = msg_p.tunnel_id.clone();
        let ttl_ms = msg_p.ttl_ms;
        tokio::spawn(async move {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(ttl_ms)) => {
                    me_ttl.close_tunnel(&tid_ttl, "ttl_expired", true, None);
                }
                _ = ttl_abort_rx.changed() => {}
            }
        });

        let me_prep = Arc::clone(self);
        tokio::spawn(async move {
            me_prep
                .prepare_tunnel_resources(msg_p, tunnel_arc, abort_rx, close_abort_rx)
                .await;
        });
    }

    async fn prepare_tunnel_resources(
        self: &Arc<Self>,
        msg_p: PrepareMessage,
        tunnel_arc: Arc<Mutex<TunnelState>>,
        mut abort_rx: tokio::sync::watch::Receiver<bool>,
        close_abort_rx: tokio::sync::watch::Receiver<bool>,
    ) {
        let local_public_key = tunnel_arc.lock().unwrap().local_public_key.clone();
        let admission_mac_key = tunnel_arc.lock().unwrap().admission_mac_key;

        // 1. Bind loopback listener immediately when role is Listen.
        let mut actual_listen_port: Option<u16> = None;
        if msg_p.role == PortForwardRole::Listen {
            let req_port = msg_p.listen_port.unwrap_or(0);
            match TcpListener::bind((LISTEN_HOST, req_port)).await {
                Ok(listener) => {
                    let port = match listener.local_addr() {
                        Ok(sa) => sa.port(),
                        Err(e) => {
                            self.close_tunnel(&msg_p.tunnel_id, errors::INTERNAL_ERROR, false, None);
                            self.emit_error(
                                &msg_p.tunnel_id,
                                errors::INTERNAL_ERROR,
                                Some(&e.to_string()),
                            );
                            return;
                        }
                    };
                    {
                        let mut guard = tunnel_arc.lock().unwrap();
                        if guard.closed {
                            return;
                        }
                        guard.listen_port = Some(port);
                    }
                    actual_listen_port = Some(port);
                    let t_accept = Arc::clone(&tunnel_arc);
                    let mut abort_listen = close_abort_rx.clone();
                    let (confirmed_tx, mut confirmed_rx) =
                        mpsc::unbounded_channel::<Arc<PortForwardMuxSession>>();
                    // Instead of a separate channel, let listener check tunnel_arc.mux when each socket arrives.
                    drop((confirmed_tx, &mut confirmed_rx));
                    tokio::spawn(async move {
                        loop {
                            let accepted = tokio::select! {
                                r = listener.accept() => r,
                                _ = abort_listen.changed() => break,
                            };
                            let Ok((sock, _)) = accepted else {
                                break;
                            };
                            let mut guard = t_accept.lock().unwrap();
                            if guard.closed {
                                drop(sock);
                                break;
                            }
                            if let Some(mux) = guard.mux.clone() {
                                if mux.is_key_confirmed() {
                                    drop(guard);
                                    mux.accept_client_socket(sock);
                                    continue;
                                }
                            }
                            if guard.pending_client_sockets.len() >= MAX_CONCURRENT_STREAMS_PER_TUNNEL {
                                drop(sock);
                                continue;
                            }
                            guard.pending_client_sockets.push(sock);
                        }
                    });
                }
                Err(e) => {
                    let reason = if e.kind() == std::io::ErrorKind::AddrInUse {
                        errors::LISTEN_PORT_IN_USE
                    } else {
                        errors::INTERNAL_ERROR
                    };
                    self.close_tunnel(&msg_p.tunnel_id, reason, false, None);
                    self.emit_error(&msg_p.tunnel_id, reason, Some(&e.to_string()));
                    return;
                }
            }
        }

        if tunnel_arc.lock().unwrap().closed {
            return;
        }

        // 2. Gather host + STUN candidates if P2P may be used.
        let mut candidates: Vec<PortForwardCandidate> = Vec::new();
        if msg_p.transport != PortForwardTransportPref::Relay {
            let addrs = self
                .options
                .interface_addrs_override
                .clone()
                .unwrap_or_else(collect_interface_addresses);
            let mut tcp_port: Option<u16> = None;
            let mut udp_port: Option<u16> = None;

            if !self.options.disable_direct_tcp && !tunnel_arc.lock().unwrap().closed {
                if let Ok(p2p_tcp_listener) = TcpListener::bind("0.0.0.0:0").await {
                    if let Ok(sa) = p2p_tcp_listener.local_addr() {
                        let pending_sem = {
                            let g = tunnel_arc.lock().unwrap();
                            if g.closed {
                                None
                            } else {
                                Some(Arc::clone(&g.pending_tcp_sem))
                            }
                        };
                        if let Some(pending_sem) = pending_sem {
                            tcp_port = Some(sa.port());
                            let t_p2p = Arc::clone(&tunnel_arc);
                            tokio::spawn(async move {
                                loop {
                                    let accepted = tokio::select! {
                                        r = p2p_tcp_listener.accept() => r,
                                        _ = wait_cancelled(&mut abort_rx) => break,
                                    };
                                    let Ok((sock, _)) = accepted else {
                                        break;
                                    };
                                    // Fail closed whenever pending unauthenticated TCP admissions
                                    // hit the continuous per-tunnel ceiling.
                                    let Ok(permit) = Arc::clone(&pending_sem).try_acquire_owned() else {
                                        drop(sock);
                                        continue;
                                    };
                                    let pending = PendingTcpAdmission {
                                        stream: sock,
                                        _permit: permit,
                                    };
                                    let mut guard = t_p2p.lock().unwrap();
                                    if guard.closed || guard.carrier.is_some() {
                                        drop(pending);
                                        break;
                                    }
                                    if let Some(tx) = guard.connect_tcp_tx.as_ref() {
                                        let _ = tx.try_send(pending);
                                    } else if guard.pre_connect_tcp_sockets.len()
                                        < MAX_PRECONNECT_TCP_SOCKETS
                                    {
                                        guard.pre_connect_tcp_sockets.push(pending);
                                    } else {
                                        drop(pending);
                                    }
                                }
                            });
                        }
                    }
                }
            }

            if !self.options.disable_direct_udp && !tunnel_arc.lock().unwrap().closed {
                if let Ok(udp_sock) = UdpSocket::bind("0.0.0.0:0").await {
                    if let Ok(sa) = udp_sock.local_addr() {
                        let udp_arc = Arc::new(udp_sock);
                        let stun_urls = extract_stun_urls(&msg_p.ice_servers);
                        let stun_cands = discover_stun_candidates(
                            &udp_arc,
                            &stun_urls,
                            self.options.stun_probe_ms,
                        )
                        .await;
                        if !tunnel_arc.lock().unwrap().closed {
                            udp_port = Some(sa.port());
                            candidates.extend(stun_cands);
                            tunnel_arc.lock().unwrap().udp_socket = Some(udp_arc);
                        }
                    }
                }
            }

            candidates.extend(build_host_candidates(&addrs, tcp_port, udp_port));
        }

        if tunnel_arc.lock().unwrap().closed {
            return;
        }

        let deduped_candidates = deduplicate_candidates(candidates, MAX_CANDIDATES);
        let key_proof = compute_ephemeral_key_proof(
            &admission_mac_key,
            &msg_p.tunnel_id,
            msg_p.role,
            &msg_p.self_server_id,
            &msg_p.peer_server_id,
            &local_public_key,
        );
        let identity_signature = sign_port_forward_transcript(
            &self.identity.signing_key,
            &TranscriptParams {
                tunnel_id: &msg_p.tunnel_id,
                role: msg_p.role,
                self_server_id: &msg_p.self_server_id,
                peer_server_id: &msg_p.peer_server_id,
                capability: &msg_p.capability,
                ecdh_public_key: &local_public_key,
                candidates: &deduped_candidates,
            },
        );

        let mut ready_msg = json!({
            "type": msg::READY,
            "tunnelId": msg_p.tunnel_id,
            "role": msg_p.role.as_str(),
            "candidates": deduped_candidates,
            "publicKey": local_public_key,
            "keyProof": key_proof,
            "identityPublicKey": self.identity.public_key_b64,
            "identitySignature": identity_signature,
        });
        if msg_p.role == PortForwardRole::Listen {
            if let Some(lp) = actual_listen_port {
                ready_msg
                    .as_object_mut()
                    .unwrap()
                    .insert("listenPort".to_string(), json!(lp));
            }
        }
        self.send_ws(ready_msg);
    }

    async fn handle_connect(self: &Arc<Self>, msg_c: ConnectMessage) {
        let Some(tunnel_arc) = self.tunnels.lock().unwrap().get(&msg_c.tunnel_id).cloned() else {
            return;
        };

        let (role, self_id, peer_id, capability, admission_key, has_secret) = {
            let g = tunnel_arc.lock().unwrap();
            if g.closed || g.carrier.is_some() || msg_c.role != g.role {
                return;
            }
            (
                g.role,
                g.self_server_id.clone(),
                g.peer_server_id.clone(),
                g.capability.clone(),
                g.admission_mac_key,
                g.ecdh_secret_key.is_some(),
            )
        };
        if !has_secret {
            return;
        }

        let peer_role = role.peer();
        if !verify_ephemeral_key_proof(
            &admission_key,
            &msg_c.tunnel_id,
            peer_role,
            &peer_id,
            &self_id,
            &msg_c.peer_public_key,
            &msg_c.peer_key_proof,
        ) {
            self.close_tunnel(&msg_c.tunnel_id, errors::SCOPED_AUTH, false, None);
            self.emit_error(
                &msg_c.tunnel_id,
                errors::SCOPED_AUTH,
                Some("peer key proof verification failed"),
            );
            return;
        }

        let transcript = TranscriptParams {
            tunnel_id: &msg_c.tunnel_id,
            role: peer_role,
            self_server_id: &peer_id,
            peer_server_id: &self_id,
            capability: &capability,
            ecdh_public_key: &msg_c.peer_public_key,
            candidates: &msg_c.peer_candidates,
        };
        let trust_path = self.state_dir.join(PORT_FORWARD_TRUSTED_PEERS_BASENAME);
        let lookup = read_trusted_peer_lookup_strict(&trust_path, &peer_id);

        let trusted_peer_key = match lookup {
            TrustedPeerLookup::Error(reason) => {
                self.close_tunnel(&msg_c.tunnel_id, errors::SCOPED_AUTH, false, None);
                self.emit_error(
                    &msg_c.tunnel_id,
                    errors::SCOPED_AUTH,
                    Some(&format!("untrusted_peer_identity: {reason}")),
                );
                return;
            }
            TrustedPeerLookup::Absent | TrustedPeerLookup::Missing(_) => {
                if is_port_forward_strict_trust_enabled() {
                    self.close_tunnel(&msg_c.tunnel_id, errors::SCOPED_AUTH, false, None);
                    self.emit_error(
                        &msg_c.tunnel_id,
                        errors::SCOPED_AUTH,
                        Some(&format!(
                            "untrusted_peer_identity: missing local trusted public key for peer \"{peer_id}\""
                        )),
                    );
                    return;
                }
                if !validate_ed25519_spki_public_key(&msg_c.peer_identity_public_key)
                    || !verify_port_forward_transcript(
                        &msg_c.peer_identity_public_key,
                        &transcript,
                        &msg_c.peer_identity_signature,
                    )
                {
                    self.close_tunnel(&msg_c.tunnel_id, errors::SCOPED_AUTH, false, None);
                    self.emit_error(
                        &msg_c.tunnel_id,
                        errors::SCOPED_AUTH,
                        Some(&format!(
                            "peer identity signature verification failed for \"{peer_id}\""
                        )),
                    );
                    return;
                }
                match pin_trusted_peer_if_missing(
                    &trust_path,
                    &peer_id,
                    &msg_c.peer_identity_public_key,
                ) {
                    Ok((_, pinned)) => pinned,
                    Err(_) => {
                        self.close_tunnel(&msg_c.tunnel_id, errors::SCOPED_AUTH, false, None);
                        self.emit_error(
                            &msg_c.tunnel_id,
                            errors::SCOPED_AUTH,
                            Some(&format!(
                                "peer identity signature verification failed for \"{peer_id}\""
                            )),
                        );
                        return;
                    }
                }
            }
            TrustedPeerLookup::Pinned(existing) => {
                if msg_c.peer_identity_public_key.trim() != existing
                    || !verify_port_forward_transcript(
                        &existing,
                        &transcript,
                        &msg_c.peer_identity_signature,
                    )
                {
                    self.close_tunnel(&msg_c.tunnel_id, errors::SCOPED_AUTH, false, None);
                    self.emit_error(
                        &msg_c.tunnel_id,
                        errors::SCOPED_AUTH,
                        Some(&format!(
                            "peer identity signature verification failed for \"{peer_id}\""
                        )),
                    );
                    return;
                }
                existing
            }
        };

        // Compute ECDH shared secret and erase ephemeral private key.
        {
            let mut g = tunnel_arc.lock().unwrap();
            if g.closed {
                return;
            }
            let Some(ecdh_sec) = g.ecdh_secret_key.take() else {
                return;
            };
            match compute_ecdh_shared_secret(&ecdh_sec, &msg_c.peer_public_key) {
                Ok(secret) => {
                    g.peer_identity_public_key = Some(trusted_peer_key);
                    g.peer_public_key = Some(msg_c.peer_public_key.clone());
                    g.ecdh_shared_secret = Some(secret);
                }
                Err(_) => {
                    drop(g);
                    self.close_tunnel(&msg_c.tunnel_id, errors::SCOPED_AUTH, false, None);
                    self.emit_error(
                        &msg_c.tunnel_id,
                        errors::SCOPED_AUTH,
                        Some("invalid peer ephemeral public key"),
                    );
                    return;
                }
            }
        }

        if msg_c.transport == PortForwardTransportPref::Relay {
            if role == PortForwardRole::Listen {
                let relay = match self.create_relay_carrier(&tunnel_arc) {
                    Some(r) => r,
                    None => return,
                };
                let r_wire = Arc::clone(&relay);
                let t_wire = Arc::clone(&tunnel_arc);
                let me_wire = Arc::clone(self);
                match self
                    .confirm_listen_carrier(
                        &tunnel_arc,
                        relay.clone(),
                        PortForwardTransport::Relay,
                        None,
                        move |mux| {
                            me_wire.wire_relay_callbacks(&t_wire, &r_wire, mux);
                        },
                    )
                    .await
                {
                    Some(mux) => {
                        let _ = self.commit_confirmed_carrier(&tunnel_arc, relay, mux, true);
                    }
                    None => {
                        relay.close("relay_confirm_failed");
                        if !tunnel_arc.lock().unwrap().closed {
                            self.close_tunnel(&msg_c.tunnel_id, errors::TIMEOUT, false, None);
                            self.emit_error(
                                &msg_c.tunnel_id,
                                errors::TIMEOUT,
                                Some("relay key confirmation timed out"),
                            );
                        }
                    }
                }
            } else {
                self.send_ws(json!({
                    "type": msg::TARGET_READY,
                    "tunnelId": msg_c.tunnel_id,
                }));
            }
            return;
        }

        if role == PortForwardRole::Listen {
            self.connect_as_listen_arbiter(tunnel_arc, msg_c).await;
        } else {
            self.arm_target_responder(&tunnel_arc, &msg_c);
            self.send_ws(json!({
                "type": msg::TARGET_READY,
                "tunnelId": msg_c.tunnel_id,
            }));
        }
    }

    fn build_identity_context(
        g: &TunnelState,
        transport_mode: PortForwardTransport,
    ) -> Option<E2eIdentityContext> {
        let peer_pub = g.peer_public_key.as_ref()?;
        let peer_id_pub = g.peer_identity_public_key.as_ref()?;
        let (
            listen_server_id,
            target_server_id,
            listen_public_key,
            target_public_key,
            listen_identity_public_key,
            target_identity_public_key,
        ) = match g.role {
            PortForwardRole::Listen => (
                g.self_server_id.clone(),
                g.peer_server_id.clone(),
                g.local_public_key.clone(),
                peer_pub.clone(),
                g.local_identity_public_key.clone(),
                peer_id_pub.clone(),
            ),
            PortForwardRole::Target => (
                g.peer_server_id.clone(),
                g.self_server_id.clone(),
                peer_pub.clone(),
                g.local_public_key.clone(),
                peer_id_pub.clone(),
                g.local_identity_public_key.clone(),
            ),
        };
        Some(E2eIdentityContext {
            tunnel_id: g.tunnel_id.clone(),
            listen_server_id,
            target_server_id,
            listen_public_key,
            target_public_key,
            listen_identity_public_key,
            target_identity_public_key,
            transport_mode,
        })
    }

    fn derive_transport_keys(
        g: &TunnelState,
        transport_mode: PortForwardTransport,
    ) -> Option<(E2eTransportKeys, E2eIdentityContext)> {
        let ecdh = g.ecdh_shared_secret?;
        let ctx = Self::build_identity_context(g, transport_mode)?;
        let keys = derive_e2e_transport_keys(&ecdh, &g.capability, &ctx, "").ok()?;
        Some((keys, ctx))
    }

    fn create_relay_carrier(&self, tunnel_arc: &Arc<Mutex<TunnelState>>) -> Option<Arc<RelayTransport>> {
        let mut g = tunnel_arc.lock().unwrap();
        if g.closed {
            return None;
        }
        if let Some(existing) = g.relay_fallback.clone() {
            return Some(existing);
        }
        let (keys, _) = Self::derive_transport_keys(&g, PortForwardTransport::Relay)?;
        let relay = RelayTransport::new(
            g.tunnel_id.clone(),
            g.role,
            keys,
            self.ws_tx.clone(),
            Arc::clone(&self.ws_buffered_bytes),
        );
        g.relay_fallback = Some(Arc::clone(&relay));
        Some(relay)
    }

    fn handle_relay_frame(self: &Arc<Self>, tunnel_id: &str, data: &str) {
        let Some(tunnel_arc) = self.tunnels.lock().unwrap().get(tunnel_id).cloned() else {
            return;
        };
        let (role, transport_pref, has_ecdh, has_carrier, existing_relay) = {
            let g = tunnel_arc.lock().unwrap();
            if g.closed {
                return;
            }
            (
                g.role,
                g.transport_pref,
                g.ecdh_shared_secret.is_some(),
                g.carrier.is_some(),
                g.relay_fallback.clone(),
            )
        };

        if !has_carrier
            && role == PortForwardRole::Target
            && has_ecdh
            && transport_pref != PortForwardTransportPref::P2pOnly
            && existing_relay.is_none()
        {
            let Some(relay) = self.create_relay_carrier(&tunnel_arc) else {
                return;
            };
            let (keys, identity, target_host, target_port) = {
                let g = tunnel_arc.lock().unwrap();
                let Some((k, id)) = Self::derive_transport_keys(&g, PortForwardTransport::Relay) else {
                    return;
                };
                (k, id, g.target_host.clone(), g.target_port)
            };
            let me = Arc::clone(self);
            let t_arc = Arc::clone(&tunnel_arc);
            let relay_for_cb = Arc::clone(&relay);
            let mux_holder: Arc<Mutex<Option<Arc<PortForwardMuxSession>>>> =
                Arc::new(Mutex::new(None));
            let mh_confirm = Arc::clone(&mux_holder);
            let mux = PortForwardMuxSession::new(
                PortForwardRole::Target,
                relay.clone(),
                keys,
                identity,
                target_host,
                target_port,
                self.options.handshake_ms,
                Box::new(move || {
                    let m = mh_confirm.lock().unwrap().clone();
                    if let Some(m) = m {
                        let _ = me.commit_confirmed_carrier(&t_arc, relay_for_cb, m, true);
                    }
                }),
                Box::new(|_| {}),
                None,
            );
            *mux_holder.lock().unwrap() = Some(Arc::clone(&mux));

            let mux_frames = Arc::clone(&mux);
            let on_close = self.make_carrier_close_handler(&tunnel_arc, &mux);
            let mux_drain = Arc::clone(&mux);
            relay.set_handlers(
                Arc::new(move |frames| {
                    for f in frames {
                        mux_frames.handle_mux_frame(f);
                    }
                }),
                on_close,
                Arc::new(move || {
                    mux_drain.on_carrier_drain();
                }),
            );
            mux.start_key_confirmation();
            relay.handle_inbound_relay_frame(data);
            return;
        }

        if let Some(relay) = existing_relay {
            let mode_ok = tunnel_arc
                .lock()
                .unwrap()
                .carrier
                .as_ref()
                .is_none_or(|c| c.mode() == PortForwardTransport::Relay);
            if mode_ok {
                relay.handle_inbound_relay_frame(data);
            }
        }
    }

    async fn confirm_listen_carrier(
        self: &Arc<Self>,
        tunnel_arc: &Arc<Mutex<TunnelState>>,
        carrier: Arc<dyn PortForwardCarrier>,
        transport_mode: PortForwardTransport,
        override_keys: Option<(E2eTransportKeys, E2eIdentityContext)>,
        wire_callbacks: impl FnOnce(&Arc<PortForwardMuxSession>),
    ) -> Option<Arc<PortForwardMuxSession>> {
        let (keys, identity, target_host, target_port, mut abort_rx) = {
            let g = tunnel_arc.lock().unwrap();
            if g.closed {
                return None;
            }
            let (k, id) = match override_keys {
                Some(pair) => pair,
                None => Self::derive_transport_keys(&g, transport_mode)?,
            };
            (
                k,
                id,
                g.target_host.clone(),
                g.target_port,
                g.abort_tx.subscribe(),
            )
        };

        let (done_tx, mut done_rx) = mpsc::unbounded_channel::<Option<Arc<PortForwardMuxSession>>>();
        let done_confirm = done_tx.clone();
        let mux_slot: Arc<Mutex<Option<Arc<PortForwardMuxSession>>>> = Arc::new(Mutex::new(None));
        let mux_slot_cb = Arc::clone(&mux_slot);

        let me_stats = Arc::clone(self);
        let t_stats = Arc::clone(tunnel_arc);
        let mux = PortForwardMuxSession::new(
            PortForwardRole::Listen,
            carrier,
            keys,
            identity,
            target_host,
            target_port,
            self.options.handshake_ms,
            Box::new(move || {
                let m = mux_slot_cb.lock().unwrap().clone();
                let _ = done_confirm.send(m);
            }),
            Box::new(move |_| {
                let _ = done_tx.send(None);
            }),
            Some(Box::new(move || {
                me_stats.push_stats(&t_stats);
            })),
        );
        *mux_slot.lock().unwrap() = Some(Arc::clone(&mux));
        wire_callbacks(&mux);
        mux.start_key_confirmation();

        tokio::select! {
            res = done_rx.recv() => res.flatten(),
            _ = abort_rx.changed() => {
                mux.close_all("aborted");
                None
            }
        }
    }

    fn commit_confirmed_carrier(
        self: &Arc<Self>,
        tunnel_arc: &Arc<Mutex<TunnelState>>,
        carrier: Arc<dyn PortForwardCarrier>,
        mux: Arc<PortForwardMuxSession>,
        close_udp: bool,
    ) -> bool {
        let pending_socks: Vec<TcpStream>;
        let pre_socks: Vec<PendingTcpAdmission>;
        let role: PortForwardRole;
        let superseded_relay: Option<Arc<RelayTransport>>;
        let mut stats_abort_rx_opt: Option<tokio::sync::watch::Receiver<bool>> = None;
        let mode = carrier.mode();

        {
            let mut g = tunnel_arc.lock().unwrap();
            if g.closed || g.carrier.is_some() {
                drop(g);
                mux.close_all("duplicate_carrier");
                carrier.close("duplicate_carrier");
                return false;
            }
            if mux.is_closed() {
                let tid = g.tunnel_id.clone();
                drop(g);
                carrier.close("carrier_closed_before_commit");
                self.close_tunnel(&tid, "carrier_closed_before_commit", true, None);
                return false;
            }
            role = g.role;
            let tid = g.tunnel_id.clone();
            let listen_port = g.listen_port.unwrap_or(0);
            g.carrier = Some(Arc::clone(&carrier));
            g.mux = Some(Arc::clone(&mux));
            g.connect_tcp_tx = None;
            let _ = g.abort_tx.send(true);
            if close_udp && mode != PortForwardTransport::DirectUdpP2p {
                g.udp_socket = None;
            }
            superseded_relay = if mode != PortForwardTransport::Relay {
                g.relay_fallback.take()
            } else {
                None
            };
            if role == PortForwardRole::Listen && self.options.stats_interval_ms > 0 {
                let (stats_abort_tx, stats_abort_rx) = tokio::sync::watch::channel(false);
                g.stats_abort_tx = Some(stats_abort_tx);
                stats_abort_rx_opt = Some(stats_abort_rx);
            }
            pending_socks = g.pending_client_sockets.drain(..).collect();
            pre_socks = g.pre_connect_tcp_sockets.drain(..).collect();

            // Serialize ESTABLISHED under the tunnel commit critical section so it can never be
            // observed on ws_tx after a subsequent close_tunnel emits CLOSE.
            let mut established = json!({
                "type": msg::ESTABLISHED,
                "tunnelId": tid,
                "role": role.as_str(),
                "transportMode": mode.as_str(),
            });
            if role == PortForwardRole::Listen {
                established["listenPort"] = json!(listen_port);
            }
            self.send_ws(established);
        }
        drop(pre_socks);

        // Close any superseded fallback relay OUTSIDE the tunnel lock so reentrant on_close cannot deadlock.
        if let Some(r) = superseded_relay {
            r.close("superseded_by_p2p");
        }

        if let Some(mut stats_abort_rx) = stats_abort_rx_opt {
            if !*stats_abort_rx.borrow_and_update() && !tunnel_arc.lock().unwrap().closed {
                let me = Arc::clone(self);
                let t_arc = Arc::clone(tunnel_arc);
                let interval_ms = self.options.stats_interval_ms;
                tokio::spawn(async move {
                    let mut tick = tokio::time::interval(Duration::from_millis(interval_ms));
                    loop {
                        if *stats_abort_rx.borrow_and_update() || t_arc.lock().unwrap().closed {
                            break;
                        }
                        tokio::select! {
                            biased;
                            res = stats_abort_rx.changed() => {
                                if res.is_err() || *stats_abort_rx.borrow() {
                                    break;
                                }
                            }
                            _ = tick.tick() => {
                                if *stats_abort_rx.borrow() || t_arc.lock().unwrap().closed {
                                    break;
                                }
                                me.push_stats(&t_arc);
                            }
                        }
                    }
                });
            }
        }

        // Release pending loopback client sockets ONLY after KEY_CONFIRM, if still open.
        if role == PortForwardRole::Listen && !mux.is_closed() {
            for sock in pending_socks {
                mux.accept_client_socket(sock);
            }
        }
        true
    }

    fn push_stats(&self, tunnel_arc: &Arc<Mutex<TunnelState>>) {
        let payload = {
            let mut g = tunnel_arc.lock().unwrap();
            if g.closed || g.role != PortForwardRole::Listen {
                return;
            }
            let Some(mux) = g.mux.as_ref() else {
                return;
            };
            let active = mux.active_connections();
            let sent = mux.bytes_sent.load(Ordering::Relaxed);
            let recv = mux.bytes_received.load(Ordering::Relaxed);
            let key = format!("{active}:{sent}:{recv}");
            if key == g.last_stats_key {
                return;
            }
            g.last_stats_key = key;
            json!({
                "type": msg::STATS,
                "tunnelId": g.tunnel_id,
                "activeConnections": active,
                "bytesSent": sent,
                "bytesReceived": recv,
            })
        };
        self.send_ws(payload);
    }

    async fn connect_as_listen_arbiter(
        self: &Arc<Self>,
        tunnel_arc: Arc<Mutex<TunnelState>>,
        msg_c: ConnectMessage,
    ) {
        let tcp_cands: Vec<PortForwardCandidate> = if self.options.disable_direct_tcp {
            Vec::new()
        } else {
            msg_c
                .peer_candidates
                .iter()
                .filter(|c| c.transport == "tcp")
                .cloned()
                .collect()
        };
        let udp_cands: Vec<PortForwardCandidate> = if self.options.disable_direct_udp {
            Vec::new()
        } else {
            msg_c
                .peer_candidates
                .iter()
                .filter(|c| c.transport == "udp")
                .cloned()
                .collect()
        };

        let (race_tx, race_rx) = tokio::sync::watch::channel(false);
        let _race_drop_guard = SendTrueOnDrop(race_tx.clone());
        let mut arbiter_abort_rx = tunnel_arc.lock().unwrap().abort_tx.subscribe();
        let (tcp_tx, mut tcp_rx) =
            mpsc::unbounded_channel::<Option<(Arc<DirectTcpTransport>, E2eTransportKeys, E2eIdentityContext)>>();
        let (udp_tx, mut udp_rx) = mpsc::unbounded_channel::<
            Option<(Arc<UdpSocket>, std::net::SocketAddr, Vec<Vec<u8>>, E2eTransportKeys, E2eIdentityContext)>,
        >();

        // 1. Direct TCP race task (inbound pre-connect + accepted + outbound dialed).
        {
            let g = tunnel_arc.lock().unwrap();
            if g.closed {
                return;
            }
            let have_tcp = !self.options.disable_direct_tcp && (!tcp_cands.is_empty() || !g.pre_connect_tcp_sockets.is_empty());
            if have_tcp {
                let tid = g.tunnel_id.clone();
                let self_id = g.self_server_id.clone();
                let peer_id = g.peer_server_id.clone();
                let cap = g.capability.clone();
                let adm = g.admission_mac_key;
                let ecdh = g.ecdh_secret_key.as_ref().map(|_| [0u8; 32]);
                let _ = ecdh;
                let shared = match g.ecdh_shared_secret {
                    Some(s) => s,
                    None => return,
                };
                let l_pub = g.local_public_key.clone();
                let t_pub = g.peer_public_key.clone().unwrap_or_default();
                let l_id_pub = g.local_identity_public_key.clone();
                let t_id_pub = g.peer_identity_public_key.clone().unwrap_or_default();
                drop(g);

                let (accept_in_tx, mut accept_in_rx) =
                    mpsc::channel::<PendingTcpAdmission>(MAX_PRECONNECT_TCP_SOCKETS);
                {
                    let mut g = tunnel_arc.lock().unwrap();
                    if g.closed || g.carrier.is_some() {
                        return;
                    }
                    let pre: Vec<PendingTcpAdmission> = g.pre_connect_tcp_sockets.drain(..).collect();
                    g.connect_tcp_tx = Some(accept_in_tx.clone());
                    for s in pre {
                        let _ = accept_in_tx.try_send(s);
                    }
                }

                let hs_ms = self.options.handshake_ms;
                let conn_ms = self.options.direct_tcp_connect_ms;
                let mut race_tcp_rx = race_rx.clone();
                tokio::spawn(async move {
                    let settled = Arc::new(AtomicBool::new(false));
                    let (win_tx, mut win_rx) = mpsc::unbounded_channel::<(
                        Arc<DirectTcpTransport>,
                        E2eTransportKeys,
                        E2eIdentityContext,
                    )>();

                    // Spawn outbound dialers
                    for c in tcp_cands {
                        let win_out = win_tx.clone();
                        let s_out = Arc::clone(&settled);
                        let tid_o = tid.clone();
                        let self_o = self_id.clone();
                        let peer_o = peer_id.clone();
                        let cap_o = cap.clone();
                        let l_pub_o = l_pub.clone();
                        let t_pub_o = t_pub.clone();
                        let l_id_o = l_id_pub.clone();
                        let t_id_o = t_id_pub.clone();
                        let mut r_rx = race_tcp_rx.clone();
                        tokio::spawn(async move {
                            let conn = tokio::select! {
                                r = tokio::time::timeout(
                                    Duration::from_millis(conn_ms),
                                    TcpStream::connect((c.host.as_str(), c.port)),
                                ) => r,
                                _ = wait_cancelled(&mut r_rx) => return,
                            };
                            let Ok(Ok(stream)) = conn else {
                                return;
                            };
                            if s_out.load(Ordering::Acquire) || *r_rx.borrow() {
                                return;
                            }
                            let auth = tokio::select! {
                                r = authenticate_tcp_socket(
                                    stream,
                                    TcpAuthParams {
                                        tunnel_id: &tid_o,
                                        role: PortForwardRole::Listen,
                                        self_server_id: &self_o,
                                        peer_server_id: &peer_o,
                                        capability: &cap_o,
                                        admission_key: &adm,
                                        ecdh_secret: &shared,
                                        listen_public_key: &l_pub_o,
                                        target_public_key: &t_pub_o,
                                        listen_identity_public_key: &l_id_o,
                                        target_identity_public_key: &t_id_o,
                                        is_initiator: true,
                                        handshake_ms: hs_ms,
                                    },
                                ) => match r {
                                    Ok(a) => a,
                                    Err(_) => return,
                                },
                                _ = wait_cancelled(&mut r_rx) => return,
                            };
                            if s_out.swap(true, Ordering::AcqRel) {
                                return;
                            }
                            let tkeys = auth.transport_keys.clone();
                            let ctx = E2eIdentityContext {
                                tunnel_id: tid_o.clone(),
                                listen_server_id: self_o,
                                target_server_id: peer_o,
                                listen_public_key: l_pub_o,
                                target_public_key: t_pub_o,
                                listen_identity_public_key: l_id_o,
                                target_identity_public_key: t_id_o,
                                transport_mode: PortForwardTransport::DirectTcp,
                            };
                            let carrier = DirectTcpTransport::new(auth, tid_o, PortForwardRole::Listen);
                            let _ = win_out.send((carrier, tkeys, ctx));
                        });
                    }

                    // Handle inbound accepted TCP sockets
                    let s_in_root = Arc::clone(&settled);
                    let win_in_root = win_tx.clone();
                    let mut r_in_rx = race_tcp_rx.clone();
                    let tid_i = tid.clone();
                    let self_i = self_id.clone();
                    let peer_i = peer_id.clone();
                    let cap_i = cap.clone();
                    let l_pub_i = l_pub.clone();
                    let t_pub_i = t_pub.clone();
                    let l_id_i = l_id_pub.clone();
                    let t_id_i = t_id_pub.clone();
                    tokio::spawn(async move {
                        while let Some(pending) = tokio::select! {
                            s = accept_in_rx.recv() => s,
                            _ = wait_cancelled(&mut r_in_rx) => None,
                        } {
                            if s_in_root.load(Ordering::Acquire) || *r_in_rx.borrow() {
                                drop(pending);
                                break;
                            }
                            let win_in = win_in_root.clone();
                            let s_in = Arc::clone(&s_in_root);
                            let mut r_sock_rx = r_in_rx.clone();
                            let tid_s = tid_i.clone();
                            let self_s = self_i.clone();
                            let peer_s = peer_i.clone();
                            let cap_s = cap_i.clone();
                            let l_pub_s = l_pub_i.clone();
                            let t_pub_s = t_pub_i.clone();
                            let l_id_s = l_id_i.clone();
                            let t_id_s = t_id_i.clone();
                            tokio::spawn(async move {
                                let PendingTcpAdmission { stream: sock, _permit } = pending;
                                let auth = tokio::select! {
                                    r = authenticate_tcp_socket(
                                        sock,
                                        TcpAuthParams {
                                            tunnel_id: &tid_s,
                                            role: PortForwardRole::Listen,
                                            self_server_id: &self_s,
                                            peer_server_id: &peer_s,
                                            capability: &cap_s,
                                            admission_key: &adm,
                                            ecdh_secret: &shared,
                                            listen_public_key: &l_pub_s,
                                            target_public_key: &t_pub_s,
                                            listen_identity_public_key: &l_id_s,
                                            target_identity_public_key: &t_id_s,
                                            is_initiator: false,
                                            handshake_ms: hs_ms,
                                        },
                                    ) => match r {
                                        Ok(a) => a,
                                        Err(_) => return,
                                    },
                                    _ = wait_cancelled(&mut r_sock_rx) => return,
                                };
                                drop(_permit);
                                if s_in.swap(true, Ordering::AcqRel) {
                                    return;
                                }
                                let tkeys = auth.transport_keys.clone();
                                let ctx = E2eIdentityContext {
                                    tunnel_id: tid_s.clone(),
                                    listen_server_id: self_s,
                                    target_server_id: peer_s,
                                    listen_public_key: l_pub_s,
                                    target_public_key: t_pub_s,
                                    listen_identity_public_key: l_id_s,
                                    target_identity_public_key: t_id_s,
                                    transport_mode: PortForwardTransport::DirectTcp,
                                };
                                let carrier =
                                    DirectTcpTransport::new(auth, tid_s, PortForwardRole::Listen);
                                let _ = win_in.send((carrier, tkeys, ctx));
                            });
                        }
                    });

                    let winner = tokio::select! {
                        w = win_rx.recv() => w,
                        _ = tokio::time::sleep(Duration::from_millis(conn_ms + hs_ms)) => None,
                        _ = wait_cancelled(&mut race_tcp_rx) => None,
                    };
                    let _ = tcp_tx.send(winner);
                });
            } else {
                let _ = tcp_tx.send(None);
            }
        }

        // 2. UDP hole punch task.
        {
            let g = tunnel_arc.lock().unwrap();
            let udp_opt = g.udp_socket.clone();
            let keys_opt = Self::derive_transport_keys(&g, PortForwardTransport::DirectUdpP2p);
            let tid = g.tunnel_id.clone();
            let adm = g.admission_mac_key;
            drop(g);
            if let (Some(udp_sock), Some((ukeys, uctx))) = (udp_opt, keys_opt) {
                if !udp_cands.is_empty() {
                    let punch_ms = self.options.udp_punch_ms;
                    let race_udp_rx = race_rx.clone();
                    tokio::spawn(async move {
                        let res = run_udp_hole_punch(
                            &udp_sock,
                            &tid,
                            PortForwardRole::Listen,
                            adm,
                            Some(&ukeys),
                            udp_cands,
                            punch_ms,
                            race_udp_rx,
                        )
                        .await;
                        let _ = udp_tx.send(res.map(|(addr, pkts)| (udp_sock, addr, pkts, ukeys, uctx)));
                    });
                } else {
                    let _ = udp_tx.send(None);
                }
            } else {
                let _ = udp_tx.send(None);
            }
        }

        // Arbiter wait: TCP beats UDP; UDP waits up to direct_tcp_preference_wait_ms for TCP.
        enum ArbiterPick {
            Tcp(Arc<DirectTcpTransport>, E2eTransportKeys, E2eIdentityContext),
            Udp(Arc<UdpSocket>, std::net::SocketAddr, Vec<Vec<u8>>, E2eTransportKeys, E2eIdentityContext),
            None,
        }

        let mut tcp_done = false;
        let mut udp_done = false;
        let mut udp_win = None;

        let pick = loop {
            tokio::select! {
                _ = wait_cancelled(&mut arbiter_abort_rx) => {
                    break ArbiterPick::None;
                }
                r = tcp_rx.recv(), if !tcp_done => {
                    tcp_done = true;
                    if let Some((c, k, id)) = r.flatten() {
                        break ArbiterPick::Tcp(c, k, id);
                    }
                    if udp_done {
                        if let Some((s, a, p, k, id)) = udp_win.take() {
                            break ArbiterPick::Udp(s, a, p, k, id);
                        }
                        break ArbiterPick::None;
                    }
                }
                r = udp_rx.recv(), if !udp_done => {
                    udp_done = true;
                    udp_win = r.flatten();
                    if udp_win.is_some() && !tcp_done && self.options.direct_tcp_preference_wait_ms > 0 {
                        let wait_pick = tokio::select! {
                            _ = wait_cancelled(&mut arbiter_abort_rx) => None,
                            w = tokio::time::timeout(
                                Duration::from_millis(self.options.direct_tcp_preference_wait_ms),
                                tcp_rx.recv(),
                            ) => w.ok().flatten().flatten(),
                        };
                        if let Some((c, k, id)) = wait_pick {
                            break ArbiterPick::Tcp(c, k, id);
                        }
                        if *arbiter_abort_rx.borrow() {
                            break ArbiterPick::None;
                        }
                        let (s, a, p, k, id) = udp_win.take().unwrap();
                        break ArbiterPick::Udp(s, a, p, k, id);
                    }
                    if let Some((s, a, p, k, id)) = udp_win.take() {
                        break ArbiterPick::Udp(s, a, p, k, id);
                    }
                    if tcp_done {
                        break ArbiterPick::None;
                    }
                }
            }
        };

        let _ = race_tx.send(true);
        {
            let mut g = tunnel_arc.lock().unwrap();
            g.connect_tcp_tx = None;
            if g.closed {
                return;
            }
        }

        match pick {
            ArbiterPick::Tcp(carrier, keys, ctx) => {
                let c_wire = Arc::clone(&carrier);
                let t_wire = Arc::clone(&tunnel_arc);
                let me_wire = Arc::clone(self);
                if let Some(mux) = self
                    .confirm_listen_carrier(
                        &tunnel_arc,
                        carrier.clone(),
                        PortForwardTransport::DirectTcp,
                        Some((keys, ctx)),
                        move |mux| {
                            me_wire.wire_listen_direct_tcp_callbacks(&t_wire, &c_wire, mux);
                            c_wire.start_listen_chosen();
                        },
                    )
                    .await
                {
                    let _ = self.commit_confirmed_carrier(&tunnel_arc, carrier, mux, true);
                    return;
                }
                carrier.close("tcp_confirm_failed");
            }
            ArbiterPick::Udp(udp_sock, peer_addr, init_pkts, keys, ctx) => {
                let mux_slot: Arc<Mutex<Option<Arc<PortForwardMuxSession>>>> =
                    Arc::new(Mutex::new(None));
                let ms_wire = Arc::clone(&mux_slot);
                let tid = tunnel_arc.lock().unwrap().tunnel_id.clone();
                let me_u = Arc::clone(self);
                let t_u = Arc::clone(&tunnel_arc);
                let ms_f = Arc::clone(&mux_slot);
                let ms_c = Arc::clone(&mux_slot);
                let ms_d = Arc::clone(&mux_slot);
                let carrier = ReliableUdpTransport::new(
                    tid.clone(),
                    PortForwardRole::Listen,
                    keys.clone(),
                    udp_sock,
                    peer_addr,
                    Arc::new(move |frames| {
                        let m = ms_f.lock().unwrap().as_ref().cloned();
                        if let Some(m) = m {
                            for f in frames {
                                m.handle_mux_frame(f);
                            }
                        }
                    }),
                    Arc::new(move |reason| {
                        let m = ms_c.lock().unwrap().as_ref().cloned();
                        if let Some(m) = m {
                            m.on_carrier_closed(reason);
                            let should_close = {
                                let g = t_u.lock().unwrap();
                                !g.closed
                                    && g.carrier.is_some()
                                    && g.mux.as_ref().is_some_and(|active_mux| Arc::ptr_eq(active_mux, &m))
                            };
                            if should_close {
                                me_u.close_tunnel(&tid, reason, true, None);
                            }
                        }
                    }),
                    Arc::new(move || {
                        let m = ms_d.lock().unwrap().as_ref().cloned();
                        if let Some(m) = m {
                            m.on_carrier_drain();
                        }
                    }),
                );
                let c_init = Arc::clone(&carrier);
                if let Some(mux) = self
                    .confirm_listen_carrier(
                        &tunnel_arc,
                        carrier.clone(),
                        PortForwardTransport::DirectUdpP2p,
                        Some((keys, ctx)),
                        move |mux| {
                            *ms_wire.lock().unwrap() = Some(Arc::clone(mux));
                            c_init.deliver_initial_packets(init_pkts);
                        },
                    )
                    .await
                {
                    let _ = self.commit_confirmed_carrier(&tunnel_arc, carrier, mux, false);
                    return;
                }
                carrier.close("udp_confirm_failed");
            }
            ArbiterPick::None => {}
        }

        if tunnel_arc.lock().unwrap().closed {
            return;
        }
        if msg_c.transport == PortForwardTransportPref::P2pOnly {
            self.close_tunnel(&msg_c.tunnel_id, errors::P2P_FAILED, false, None);
            self.emit_error(
                &msg_c.tunnel_id,
                errors::P2P_FAILED,
                Some("P2P connection failed and relay fallback is disabled"),
            );
            return;
        }

        // Auto fallback to Relay
        let Some(relay) = self.create_relay_carrier(&tunnel_arc) else {
            return;
        };
        let r_wire = Arc::clone(&relay);
        let t_wire = Arc::clone(&tunnel_arc);
        let me_wire = Arc::clone(self);
        if let Some(mux) = self
            .confirm_listen_carrier(
                &tunnel_arc,
                relay.clone(),
                PortForwardTransport::Relay,
                None,
                move |mux| {
                    me_wire.wire_relay_callbacks(&t_wire, &r_wire, mux);
                },
            )
            .await
        {
            let _ = self.commit_confirmed_carrier(&tunnel_arc, relay, mux, true);
        } else {
            relay.close("relay_confirm_failed");
            if !tunnel_arc.lock().unwrap().closed {
                self.close_tunnel(&msg_c.tunnel_id, errors::TIMEOUT, false, None);
                self.emit_error(
                    &msg_c.tunnel_id,
                    errors::TIMEOUT,
                    Some("relay fallback confirmation timed out"),
                );
            }
        }
    }

    fn make_carrier_close_handler(
        self: &Arc<Self>,
        tunnel_arc: &Arc<Mutex<TunnelState>>,
        mux: &Arc<PortForwardMuxSession>,
    ) -> Arc<dyn Fn(&str) + Send + Sync> {
        let me = Arc::clone(self);
        let t_arc = Arc::clone(tunnel_arc);
        let mc = Arc::clone(mux);
        let tid = tunnel_arc.lock().unwrap().tunnel_id.clone();
        Arc::new(move |reason: &str| {
            mc.on_carrier_closed(reason);
            let should_close = {
                let g = t_arc.lock().unwrap();
                !g.closed
                    && g.carrier.is_some()
                    && g.mux.as_ref().is_some_and(|active_mux| Arc::ptr_eq(active_mux, &mc))
            };
            if should_close {
                me.close_tunnel(&tid, reason, true, None);
            }
        })
    }

    fn wire_listen_direct_tcp_callbacks(
        self: &Arc<Self>,
        tunnel_arc: &Arc<Mutex<TunnelState>>,
        carrier: &Arc<DirectTcpTransport>,
        mux: &Arc<PortForwardMuxSession>,
    ) {
        let mf = Arc::clone(mux);
        let on_close = self.make_carrier_close_handler(tunnel_arc, mux);
        let md = Arc::clone(mux);
        carrier.set_handlers(
            Arc::new(move |frames| {
                for f in frames {
                    mf.handle_mux_frame(f);
                }
            }),
            on_close,
            Arc::new(move || {
                md.on_carrier_drain();
            }),
            None,
        );
    }

    fn wire_relay_callbacks(
        self: &Arc<Self>,
        tunnel_arc: &Arc<Mutex<TunnelState>>,
        relay: &Arc<RelayTransport>,
        mux: &Arc<PortForwardMuxSession>,
    ) {
        let mf = Arc::clone(mux);
        let on_close = self.make_carrier_close_handler(tunnel_arc, mux);
        let md = Arc::clone(mux);
        relay.set_handlers(
            Arc::new(move |frames| {
                for f in frames {
                    mf.handle_mux_frame(f);
                }
            }),
            on_close,
            Arc::new(move || {
                md.on_carrier_drain();
            }),
        );
    }

    fn arm_target_responder(
        self: &Arc<Self>,
        tunnel_arc: &Arc<Mutex<TunnelState>>,
        msg_c: &ConnectMessage,
    ) {
        // TCP accept + delayed outbound dialer
        if !self.options.disable_direct_tcp {
            let mut g = tunnel_arc.lock().unwrap();
            if g.closed || g.carrier.is_some() {
                return;
            }
            let tid = g.tunnel_id.clone();
            let self_id = g.self_server_id.clone();
            let peer_id = g.peer_server_id.clone();
            let cap = g.capability.clone();
            let adm = g.admission_mac_key;
            let shared = g.ecdh_shared_secret.unwrap_or([0u8; 32]);
            let l_pub = g.peer_public_key.clone().unwrap_or_default();
            let t_pub = g.local_public_key.clone();
            let l_id_pub = g.peer_identity_public_key.clone().unwrap_or_default();
            let t_id_pub = g.local_identity_public_key.clone();
            let target_host = g.target_host.clone();
            let target_port = g.target_port;
            let pre: Vec<PendingTcpAdmission> = g.pre_connect_tcp_sockets.drain(..).collect();
            let (acc_tx, mut acc_rx) =
                mpsc::channel::<PendingTcpAdmission>(MAX_PRECONNECT_TCP_SOCKETS);
            let abort_rx = g.abort_tx.subscribe();
            g.connect_tcp_tx = Some(acc_tx.clone());
            drop(g);
            for s in pre {
                let _ = acc_tx.try_send(s);
            }

            let tcp_cands: Vec<PortForwardCandidate> = msg_c
                .peer_candidates
                .iter()
                .filter(|c| c.transport == "tcp")
                .cloned()
                .collect();
            let dial_delay = self.options.direct_tcp_target_dial_delay_ms;
            let hs_ms = self.options.handshake_ms;
            let conn_ms = self.options.direct_tcp_connect_ms;
            let me_tcp = Arc::clone(self);
            let t_tcp = Arc::clone(tunnel_arc);

            let adopt_target_tcp = move |auth: crate::port_forward::p2p::AuthenticatedTcpSocket,
                                         me: Arc<PortForwardManager>,
                                         t_arc: Arc<Mutex<TunnelState>>,
                                         tid_a: String,
                                         self_a: String,
                                         peer_a: String,
                                         l_pub_a: String,
                                         t_pub_a: String,
                                         l_id_a: String,
                                         t_id_a: String,
                                         th: Option<String>,
                                         tp: Option<u16>| {
                if t_arc.lock().unwrap().closed || t_arc.lock().unwrap().carrier.is_some() {
                    return;
                }
                let tkeys = auth.transport_keys.clone();
                let ctx = E2eIdentityContext {
                    tunnel_id: tid_a.clone(),
                    listen_server_id: peer_a,
                    target_server_id: self_a,
                    listen_public_key: l_pub_a,
                    target_public_key: t_pub_a,
                    listen_identity_public_key: l_id_a,
                    target_identity_public_key: t_id_a,
                    transport_mode: PortForwardTransport::DirectTcp,
                };
                let transport =
                    DirectTcpTransport::new(auth, tid_a.clone(), PortForwardRole::Target);
                let mux_slot: Arc<Mutex<Option<Arc<PortForwardMuxSession>>>> =
                    Arc::new(Mutex::new(None));
                let ms_c = Arc::clone(&mux_slot);
                let me_c = Arc::clone(&me);
                let t_c = Arc::clone(&t_arc);
                let tr_c = Arc::clone(&transport);
                let mux = PortForwardMuxSession::new(
                    PortForwardRole::Target,
                    transport.clone(),
                    tkeys,
                    ctx,
                    th,
                    tp,
                    hs_ms,
                    Box::new(move || {
                        let m = ms_c.lock().unwrap().clone();
                        if let Some(m) = m {
                            let _ = me_c.commit_confirmed_carrier(&t_c, tr_c, m, true);
                        }
                    }),
                    Box::new(|_| {}),
                    None,
                );
                *mux_slot.lock().unwrap() = Some(Arc::clone(&mux));
                let mf = Arc::clone(&mux);
                let on_close = me.make_carrier_close_handler(&t_arc, &mux);
                let md = Arc::clone(&mux);
                transport.set_handlers(
                    Arc::new(move |frames| {
                        for f in frames {
                            mf.handle_mux_frame(f);
                        }
                    }),
                    on_close,
                    Arc::new(move || {
                        md.on_carrier_drain();
                    }),
                    None,
                );
                mux.start_key_confirmation();
            };

            let adopt_acc = adopt_target_tcp.clone();
            let me_acc = Arc::clone(&me_tcp);
            let t_acc = Arc::clone(&t_tcp);
            let mut abort_acc = abort_rx.clone();
            let tid_a = tid.clone();
            let self_a = self_id.clone();
            let peer_a = peer_id.clone();
            let cap_a = cap.clone();
            let l_pub_a = l_pub.clone();
            let t_pub_a = t_pub.clone();
            let l_id_a = l_id_pub.clone();
            let t_id_a = t_id_pub.clone();
            let th_a = target_host.clone();
            tokio::spawn(async move {
                while let Some(pending) = tokio::select! {
                    s = acc_rx.recv() => s,
                    _ = wait_cancelled(&mut abort_acc) => None,
                } {
                    if *abort_acc.borrow()
                        || t_acc.lock().unwrap().closed
                        || t_acc.lock().unwrap().carrier.is_some()
                    {
                        drop(pending);
                        break;
                    }
                    let me_s = Arc::clone(&me_acc);
                    let t_s = Arc::clone(&t_acc);
                    let adopt_s = adopt_acc.clone();
                    let mut abort_sock = abort_acc.clone();
                    let tid_s = tid_a.clone();
                    let self_s = self_a.clone();
                    let peer_s = peer_a.clone();
                    let cap_s = cap_a.clone();
                    let l_pub_s = l_pub_a.clone();
                    let t_pub_s = t_pub_a.clone();
                    let l_id_s = l_id_a.clone();
                    let t_id_s = t_id_a.clone();
                    let th_s = th_a.clone();
                    tokio::spawn(async move {
                        let PendingTcpAdmission { stream: sock, _permit } = pending;
                        let auth = tokio::select! {
                            r = authenticate_tcp_socket(
                                sock,
                                TcpAuthParams {
                                    tunnel_id: &tid_s,
                                    role: PortForwardRole::Target,
                                    self_server_id: &self_s,
                                    peer_server_id: &peer_s,
                                    capability: &cap_s,
                                    admission_key: &adm,
                                    ecdh_secret: &shared,
                                    listen_public_key: &l_pub_s,
                                    target_public_key: &t_pub_s,
                                    listen_identity_public_key: &l_id_s,
                                    target_identity_public_key: &t_id_s,
                                    is_initiator: false,
                                    handshake_ms: hs_ms,
                                },
                            ) => match r {
                                Ok(a) => a,
                                Err(_) => return,
                            },
                            _ = wait_cancelled(&mut abort_sock) => return,
                        };
                        drop(_permit);
                        adopt_s(
                            auth, me_s, t_s, tid_s, self_s, peer_s, l_pub_s, t_pub_s, l_id_s,
                            t_id_s, th_s, target_port,
                        );
                    });
                }
            });

            if !tcp_cands.is_empty() {
                let mut abort_dial_wait = abort_rx.clone();
                tokio::spawn(async move {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(dial_delay)) => {}
                        _ = wait_cancelled(&mut abort_dial_wait) => return,
                    }
                    if t_tcp.lock().unwrap().closed || t_tcp.lock().unwrap().carrier.is_some() {
                        return;
                    }
                    for c in tcp_cands {
                        let me_d = Arc::clone(&me_tcp);
                        let t_d = Arc::clone(&t_tcp);
                        let adopt_d = adopt_target_tcp.clone();
                        let tid_d = tid.clone();
                        let self_d = self_id.clone();
                        let peer_d = peer_id.clone();
                        let cap_d = cap.clone();
                        let l_pub_d = l_pub.clone();
                        let t_pub_d = t_pub.clone();
                        let l_id_d = l_id_pub.clone();
                        let t_id_d = t_id_pub.clone();
                        let th_d = target_host.clone();
                        let mut a_d = abort_rx.clone();
                        tokio::spawn(async move {
                            let conn = tokio::select! {
                                r = tokio::time::timeout(
                                    Duration::from_millis(conn_ms),
                                    TcpStream::connect((c.host.as_str(), c.port)),
                                ) => r,
                                _ = wait_cancelled(&mut a_d) => return,
                            };
                            let Ok(Ok(stream)) = conn else {
                                return;
                            };
                            if t_d.lock().unwrap().closed || t_d.lock().unwrap().carrier.is_some() {
                                return;
                            }
                            let auth = tokio::select! {
                                r = authenticate_tcp_socket(
                                    stream,
                                    TcpAuthParams {
                                        tunnel_id: &tid_d,
                                        role: PortForwardRole::Target,
                                        self_server_id: &self_d,
                                        peer_server_id: &peer_d,
                                        capability: &cap_d,
                                        admission_key: &adm,
                                        ecdh_secret: &shared,
                                        listen_public_key: &l_pub_d,
                                        target_public_key: &t_pub_d,
                                        listen_identity_public_key: &l_id_d,
                                        target_identity_public_key: &t_id_d,
                                        is_initiator: true,
                                        handshake_ms: hs_ms,
                                    },
                                ) => match r {
                                    Ok(a) => a,
                                    Err(_) => return,
                                },
                                _ = wait_cancelled(&mut a_d) => return,
                            };
                            adopt_d(
                                auth, me_d, t_d, tid_d, self_d, peer_d, l_pub_d, t_pub_d, l_id_d,
                                t_id_d, th_d, target_port,
                            );
                        });
                    }
                });
            }
        }

        // UDP hole punch + wait for initial authentic ARQ datagram before committing carrier
        if !self.options.disable_direct_udp {
            let udp_cands: Vec<PortForwardCandidate> = msg_c
                .peer_candidates
                .iter()
                .filter(|c| c.transport == "udp")
                .cloned()
                .collect();
            let g = tunnel_arc.lock().unwrap();
            let udp_opt = g.udp_socket.clone();
            let keys_opt = Self::derive_transport_keys(&g, PortForwardTransport::DirectUdpP2p);
            let tid = g.tunnel_id.clone();
            let adm = g.admission_mac_key;
            let target_host = g.target_host.clone();
            let target_port = g.target_port;
            let mut abort_rx = g.abort_tx.subscribe();
            drop(g);

            if let (Some(udp_sock), Some((ukeys, uctx))) = (udp_opt, keys_opt) {
                if !udp_cands.is_empty() {
                    let punch_ms = self.options.udp_punch_ms;
                    let hs_ms = self.options.handshake_ms;
                    let me_u = Arc::clone(self);
                    let t_u = Arc::clone(tunnel_arc);
                    tokio::spawn(async move {
                        let Some((mut peer_addr, mut init_pkts)) = run_udp_hole_punch(
                            &udp_sock,
                            &tid,
                            PortForwardRole::Target,
                            adm,
                            Some(&ukeys),
                            udp_cands,
                            punch_ms,
                            abort_rx.clone(),
                        )
                        .await
                        else {
                            return;
                        };
                        if t_u.lock().unwrap().closed || t_u.lock().unwrap().carrier.is_some() {
                            return;
                        }
                        if init_pkts.is_empty() {
                            let mut buf = [0u8; 4096];
                            loop {
                                let res = tokio::select! {
                                    r = udp_sock.recv_from(&mut buf) => r,
                                    _ = abort_rx.changed() => return,
                                };
                                let Ok((n, from)) = res else {
                                    return;
                                };
                                if t_u.lock().unwrap().closed || t_u.lock().unwrap().carrier.is_some() {
                                    return;
                                }
                                let pkt = &buf[..n];
                                if pkt.len() >= 10
                                    && pkt[0] == UDP_P2P_MAGIC
                                    && (UDP_PKT_ARQ_DATA..=UDP_PKT_ARQ_PING).contains(&pkt[1])
                                    && ReliableUdpTransport::try_decrypt_initial_arq_packet(
                                        &tid,
                                        PortForwardRole::Target,
                                        &ukeys,
                                        pkt,
                                    )
                                {
                                    peer_addr = from;
                                    init_pkts.push(pkt.to_vec());
                                    break;
                                }
                            }
                        }

                        // Construct ReliableUdpTransport and MuxSession only after initial ARQ packet is authenticated!
                        let holder: Arc<Mutex<Option<Arc<PortForwardMuxSession>>>> =
                            Arc::new(Mutex::new(None));
                        let h_frames = Arc::clone(&holder);
                        let h_close = Arc::clone(&holder);
                        let h_drain = Arc::clone(&holder);
                        let h_confirm = Arc::clone(&holder);
                        let me_close = Arc::clone(&me_u);
                        let t_close = Arc::clone(&t_u);
                        let tid_close = tid.clone();
                        let t_confirm = Arc::clone(&t_u);
                        let me_confirm = Arc::clone(&me_u);

                        let udp_carrier = ReliableUdpTransport::new(
                            tid.clone(),
                            PortForwardRole::Target,
                            ukeys.clone(),
                            Arc::clone(&udp_sock),
                            peer_addr,
                            Arc::new(move |frames| {
                                let m = h_frames.lock().unwrap().clone();
                                if let Some(m) = m {
                                    for f in frames {
                                        m.handle_mux_frame(f);
                                    }
                                }
                            }),
                            Arc::new(move |reason| {
                                let m = h_close.lock().unwrap().clone();
                                if let Some(m) = m {
                                    m.on_carrier_closed(reason);
                                    let should_close = {
                                        let g = t_close.lock().unwrap();
                                        !g.closed
                                            && g.carrier.is_some()
                                            && g.mux
                                                .as_ref()
                                                .is_some_and(|active_mux| Arc::ptr_eq(active_mux, &m))
                                    };
                                    if should_close {
                                        me_close.close_tunnel(&tid_close, reason, true, None);
                                    }
                                }
                            }),
                            Arc::new(move || {
                                let m = h_drain.lock().unwrap().clone();
                                if let Some(m) = m {
                                    m.on_carrier_drain();
                                }
                            }),
                        );
                        let u_cf = Arc::clone(&udp_carrier);
                        let mux = PortForwardMuxSession::new(
                            PortForwardRole::Target,
                            udp_carrier.clone(),
                            ukeys,
                            uctx,
                            target_host,
                            target_port,
                            hs_ms,
                            Box::new(move || {
                                let m = h_confirm.lock().unwrap().clone();
                                if let Some(m) = m {
                                    let _ = me_confirm.commit_confirmed_carrier(&t_confirm, u_cf, m, false);
                                }
                            }),
                            Box::new(|_| {}),
                            None,
                        );
                        *holder.lock().unwrap() = Some(Arc::clone(&mux));
                        mux.start_key_confirmation();
                        udp_carrier.deliver_initial_packets(init_pkts);
                    });
                }
            }
        }
    }

    pub fn close_tunnel(
        &self,
        tunnel_id: &str,
        reason: &str,
        send_close_msg: bool,
        send_close_ack_role: Option<PortForwardRole>,
    ) {
        let extracted = {
            let mut tunnels = self.tunnels.lock().unwrap();
            let Some(tunnel_arc) = tunnels.remove(tunnel_id) else {
                drop(tunnels);
                if let Some(role) = send_close_ack_role {
                    self.send_ws(json!({
                        "type": msg::CLOSE_ACK,
                        "tunnelId": tunnel_id,
                        "role": role.as_str(),
                    }));
                }
                return;
            };

            let mut g = tunnel_arc.lock().unwrap();
            let role = g.role;
            self.recent_closed_roles
                .lock()
                .unwrap()
                .record(tunnel_id, role);
            if g.closed {
                drop(g);
                drop(tunnels);
                if let Some(ack_role) = send_close_ack_role {
                    self.send_ws(json!({
                        "type": msg::CLOSE_ACK,
                        "tunnelId": tunnel_id,
                        "role": ack_role.as_str(),
                    }));
                }
                return;
            }
            g.closed = true;
            let _ = g.abort_tx.send(true);
            let _ = g.close_abort_tx.send(true);
            if let Some(tx) = g.ttl_abort_tx.take() {
                let _ = tx.send(true);
            }
            if let Some(tx) = g.stats_abort_tx.take() {
                let _ = tx.send(true);
            }
            g.connect_tcp_tx = None;
            g.udp_socket = None;
            g.pending_client_sockets.clear();
            g.pre_connect_tcp_sockets.clear();
            (g.mux.take(), g.carrier.take(), g.relay_fallback.take())
        };

        let (mux, carrier, relay) = extracted;

        if let Some(m) = mux {
            m.close_all(reason);
        }
        if let Some(c) = carrier {
            c.close(reason);
        }
        if let Some(r) = relay {
            r.close(reason);
        }
        if send_close_msg {
            self.send_ws(json!({
                "type": msg::CLOSE,
                "tunnelId": tunnel_id,
                "reason": reason,
            }));
        }
        if let Some(role) = send_close_ack_role {
            self.send_ws(json!({
                "type": msg::CLOSE_ACK,
                "tunnelId": tunnel_id,
                "role": role.as_str(),
            }));
        }
    }
}

fn extract_stun_urls(ice_servers: &[IceServerConfig]) -> Vec<String> {
    let mut urls = Vec::new();
    for entry in ice_servers {
        match entry {
            IceServerConfig::Url(u) => {
                if u.trim_start().starts_with("stun:") {
                    urls.push(u.clone());
                }
            }
            IceServerConfig::Obj { urls: ice_urls, .. } => match ice_urls {
                IceUrls::Single(u) => {
                    if u.trim_start().starts_with("stun:") {
                        urls.push(u.clone());
                    }
                }
                IceUrls::Many(list) => {
                    for u in list {
                        if u.trim_start().starts_with("stun:") {
                            urls.push(u.clone());
                        }
                    }
                }
            },
        }
    }
    urls
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64URL;
    use base64::Engine;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn temp_state_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "imcodes-pf-mgr-test-{name}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn enforces_max_tunnels_per_node_and_listen_port_in_use() {
        let state = temp_state_dir("limits");
        let (ws_tx, mut ws_rx) = mpsc::unbounded_channel();
        let mgr = PortForwardManager::new(
            state.clone(),
            ws_tx,
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions {
                disable_direct_tcp: true,
                disable_direct_udp: true,
                ..Default::default()
            },
        )
        .unwrap();

        let cap = B64URL.encode([0x42u8; 32]);
        let occupied = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let occupied_port = occupied.local_addr().unwrap().port();

        mgr.handle_inbound_message(&json!({
            "type": msg::PREPARE,
            "tunnelId": "tun-port-in-use-1234",
            "role": "listen",
            "capability": cap,
            "selfServerId": "srv-listen",
            "peerServerId": "srv-target",
            "listenHost": "127.0.0.1",
            "listenPort": occupied_port,
            "transport": "relay",
            "iceServers": [],
            "ttlMs": 60_000
        }))
        .await;
        let err1 = ws_rx.recv().await.unwrap();
        assert_eq!(err1["type"], msg::ERROR);
        assert_eq!(err1["reason"], errors::LISTEN_PORT_IN_USE);

        // Fill up 16 active tunnels
        for i in 0..MAX_TUNNELS_PER_NODE {
            mgr.handle_inbound_message(&json!({
                "type": msg::PREPARE,
                "tunnelId": format!("tun-limit-item-{i:04}"),
                "role": "target",
                "capability": cap,
                "selfServerId": "srv-target",
                "peerServerId": "srv-listen",
                "targetHost": "127.0.0.1",
                "targetPort": 9999,
                "transport": "relay",
                "iceServers": [],
                "ttlMs": 60_000
            }))
            .await;
            let ready = ws_rx.recv().await.unwrap();
            assert_eq!(ready["type"], msg::READY);
        }
        assert_eq!(mgr.active_tunnel_count(), MAX_TUNNELS_PER_NODE);

        // 17th tunnel must fail with tunnel_limit_exceeded
        mgr.handle_inbound_message(&json!({
            "type": msg::PREPARE,
            "tunnelId": "tun-limit-item-0016",
            "role": "target",
            "capability": cap,
            "selfServerId": "srv-target",
            "peerServerId": "srv-listen",
            "targetHost": "127.0.0.1",
            "targetPort": 9999,
            "transport": "relay",
            "iceServers": [],
            "ttlMs": 60_000
        }))
        .await;
        let err2 = ws_rx.recv().await.unwrap();
        assert_eq!(err2["type"], msg::ERROR);
        assert_eq!(err2["reason"], errors::LIMIT_EXCEEDED);

        mgr.close_all("test_done").await;
        let _ = std::fs::remove_dir_all(&state);
    }

    #[tokio::test]
    async fn full_rust_listen_target_relay_forwarding_and_teardown() {
        let dir_l = temp_state_dir("e2e-l");
        let dir_t = temp_state_dir("e2e-t");
        let (ws_l_tx, mut ws_l_rx) = mpsc::unbounded_channel::<Value>();
        let (ws_t_tx, mut ws_t_rx) = mpsc::unbounded_channel::<Value>();

        let mgr_l = PortForwardManager::new(
            dir_l.clone(),
            ws_l_tx,
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions {
                stats_interval_ms: 0,
                ..Default::default()
            },
        )
        .unwrap();
        let mgr_t = PortForwardManager::new(
            dir_t.clone(),
            ws_t_tx,
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions {
                stats_interval_ms: 0,
                ..Default::default()
            },
        )
        .unwrap();

        // Start dummy echo server on target
        let echo_srv = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_port = echo_srv.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = echo_srv.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    loop {
                        match sock.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                if sock.write_all(&buf[..n]).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
            }
        });

        let cap = B64URL.encode([0x77u8; 32]);
        let tid = "tun-e2e-relay-123456";

        mgr_l
            .handle_inbound_message(&json!({
                "type": msg::PREPARE,
                "tunnelId": tid,
                "role": "listen",
                "capability": cap,
                "selfServerId": "srv-l",
                "peerServerId": "srv-t",
                "listenHost": "127.0.0.1",
                "listenPort": 0,
                "transport": "relay",
                "iceServers": [],
                "ttlMs": 60_000
            }))
            .await;
        mgr_t
            .handle_inbound_message(&json!({
                "type": msg::PREPARE,
                "tunnelId": tid,
                "role": "target",
                "capability": cap,
                "selfServerId": "srv-t",
                "peerServerId": "srv-l",
                "targetHost": "127.0.0.1",
                "targetPort": echo_port,
                "transport": "relay",
                "iceServers": [],
                "ttlMs": 60_000
            }))
            .await;

        let ready_l = ws_l_rx.recv().await.unwrap();
        let ready_t = ws_t_rx.recv().await.unwrap();
        assert_eq!(ready_l["type"], msg::READY);
        assert_eq!(ready_t["type"], msg::READY);
        let listen_port = ready_l["listenPort"].as_u64().unwrap() as u16;

        // Coordinator delivers CONNECT to Target first so it emits TARGET_READY, then to Listen
        mgr_t
            .handle_inbound_message(&json!({
                "type": msg::CONNECT,
                "tunnelId": tid,
                "role": "target",
                "peerCandidates": ready_l["candidates"],
                "peerPublicKey": ready_l["publicKey"],
                "peerKeyProof": ready_l["keyProof"],
                "peerIdentityPublicKey": ready_l["identityPublicKey"],
                "peerIdentitySignature": ready_l["identitySignature"],
                "transport": "relay"
            }))
            .await;
        let t_ready = ws_t_rx.recv().await.unwrap();
        assert_eq!(t_ready["type"], msg::TARGET_READY);

        // Relay pump between L and T
        let ml = Arc::clone(&mgr_l);
        let mt = Arc::clone(&mgr_t);
        let (est_tx, mut est_rx) = mpsc::unbounded_channel::<String>();
        let est_tx_t = est_tx.clone();
        tokio::spawn(async move {
            while let Some(m) = ws_l_rx.recv().await {
                if m["type"] == msg::RELAY_FRAME {
                    mt.handle_inbound_message(&m).await;
                } else if m["type"] == msg::ESTABLISHED {
                    let _ = est_tx.send(format!("L:{}", m["transportMode"].as_str().unwrap()));
                }
            }
        });
        tokio::spawn(async move {
            while let Some(m) = ws_t_rx.recv().await {
                if m["type"] == msg::RELAY_FRAME {
                    ml.handle_inbound_message(&m).await;
                } else if m["type"] == msg::ESTABLISHED {
                    let _ = est_tx_t.send(format!("T:{}", m["transportMode"].as_str().unwrap()));
                }
            }
        });

        mgr_l
            .handle_inbound_message(&json!({
                "type": msg::CONNECT,
                "tunnelId": tid,
                "role": "listen",
                "peerCandidates": ready_t["candidates"],
                "peerPublicKey": ready_t["publicKey"],
                "peerKeyProof": ready_t["keyProof"],
                "peerIdentityPublicKey": ready_t["identityPublicKey"],
                "peerIdentitySignature": ready_t["identitySignature"],
                "transport": "relay"
            }))
            .await;

        let e1 = tokio::time::timeout(Duration::from_secs(3), est_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let e2 = tokio::time::timeout(Duration::from_secs(3), est_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(e1.ends_with(":relay") && e2.ends_with(":relay") && e1 != e2);

        // Open TCP stream on loopback listen_port and verify echo through E2EE mux
        let mut client = TcpStream::connect(("127.0.0.1", listen_port)).await.unwrap();
        client.write_all(b"hello-rust-port-forward").await.unwrap();
        let mut reply = [0u8; 23];
        client.read_exact(&mut reply).await.unwrap();
        assert_eq!(&reply, b"hello-rust-port-forward");

        mgr_l.close_all("test_done").await;
        mgr_t.close_all("test_done").await;
        let _ = std::fs::remove_dir_all(&dir_l);
        let _ = std::fs::remove_dir_all(&dir_t);
    }

    #[tokio::test]
    async fn full_rust_listen_target_direct_udp_p2p_and_auth_rejection() {
        let dir_l = temp_state_dir("p2p-l");
        let dir_t = temp_state_dir("p2p-t");
        let (ws_l_tx, mut ws_l_rx) = mpsc::unbounded_channel::<Value>();
        let (ws_t_tx, mut ws_t_rx) = mpsc::unbounded_channel::<Value>();

        let mgr_l = PortForwardManager::new(
            dir_l.clone(),
            ws_l_tx,
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions {
                stats_interval_ms: 0,
                disable_direct_tcp: true,
                interface_addrs_override: Some(vec!["127.0.0.1".to_string()]),
                ..Default::default()
            },
        )
        .unwrap();
        let mgr_t = PortForwardManager::new(
            dir_t.clone(),
            ws_t_tx,
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions {
                stats_interval_ms: 0,
                disable_direct_tcp: true,
                interface_addrs_override: Some(vec!["127.0.0.1".to_string()]),
                ..Default::default()
            },
        )
        .unwrap();

        let echo_srv = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_port = echo_srv.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = echo_srv.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    loop {
                        match sock.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                if sock.write_all(&buf[..n]).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
            }
        });

        let cap = B64URL.encode([0x88u8; 32]);
        let tid = "tun-e2e-udp-p2p-1234";

        mgr_l
            .handle_inbound_message(&json!({
                "type": msg::PREPARE,
                "tunnelId": tid,
                "role": "listen",
                "capability": cap,
                "selfServerId": "srv-l",
                "peerServerId": "srv-t",
                "listenHost": "127.0.0.1",
                "listenPort": 0,
                "transport": "p2p_only",
                "iceServers": [],
                "ttlMs": 60_000
            }))
            .await;
        mgr_t
            .handle_inbound_message(&json!({
                "type": msg::PREPARE,
                "tunnelId": tid,
                "role": "target",
                "capability": cap,
                "selfServerId": "srv-t",
                "peerServerId": "srv-l",
                "targetHost": "127.0.0.1",
                "targetPort": echo_port,
                "transport": "p2p_only",
                "iceServers": [],
                "ttlMs": 60_000
            }))
            .await;

        let ready_l = ws_l_rx.recv().await.unwrap();
        let ready_t = ws_t_rx.recv().await.unwrap();
        let listen_port = ready_l["listenPort"].as_u64().unwrap() as u16;

        // Verify bad peerKeyProof fails closed with scoped_auth
        let tid_bad = "tun-bad-proof-123456";
        mgr_t
            .handle_inbound_message(&json!({
                "type": msg::PREPARE,
                "tunnelId": tid_bad,
                "role": "target",
                "capability": cap,
                "selfServerId": "srv-t",
                "peerServerId": "srv-l",
                "targetHost": "127.0.0.1",
                "targetPort": echo_port,
                "transport": "relay",
                "iceServers": [],
                "ttlMs": 60_000
            }))
            .await;
        let _ = ws_t_rx.recv().await.unwrap();
        mgr_t
            .handle_inbound_message(&json!({
                "type": msg::CONNECT,
                "tunnelId": tid_bad,
                "role": "target",
                "peerCandidates": [],
                "peerPublicKey": ready_l["publicKey"],
                "peerKeyProof": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                "peerIdentityPublicKey": ready_l["identityPublicKey"],
                "peerIdentitySignature": ready_l["identitySignature"],
                "transport": "relay"
            }))
            .await;
        let err_bad = ws_t_rx.recv().await.unwrap();
        assert_eq!(err_bad["type"], msg::ERROR);
        assert_eq!(err_bad["reason"], errors::SCOPED_AUTH);

        mgr_t
            .handle_inbound_message(&json!({
                "type": msg::CONNECT,
                "tunnelId": tid,
                "role": "target",
                "peerCandidates": ready_l["candidates"],
                "peerPublicKey": ready_l["publicKey"],
                "peerKeyProof": ready_l["keyProof"],
                "peerIdentityPublicKey": ready_l["identityPublicKey"],
                "peerIdentitySignature": ready_l["identitySignature"],
                "transport": "p2p_only"
            }))
            .await;
        let t_ready = ws_t_rx.recv().await.unwrap();
        assert_eq!(t_ready["type"], msg::TARGET_READY);

        tokio::time::timeout(
            Duration::from_secs(5),
            mgr_l.handle_inbound_message(&json!({
                "type": msg::CONNECT,
                "tunnelId": tid,
                "role": "listen",
                "peerCandidates": ready_t["candidates"],
                "peerPublicKey": ready_t["publicKey"],
                "peerKeyProof": ready_t["keyProof"],
                "peerIdentityPublicKey": ready_t["identityPublicKey"],
                "peerIdentitySignature": ready_t["identitySignature"],
                "transport": "p2p_only"
            })),
        )
        .await
        .expect("listen CONNECT timed out");

        let est_l = tokio::time::timeout(Duration::from_secs(4), ws_l_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let est_t = tokio::time::timeout(Duration::from_secs(4), ws_t_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(est_l["type"], msg::ESTABLISHED);
        assert_eq!(est_l["transportMode"], "direct_udp_p2p");
        assert_eq!(est_t["type"], msg::ESTABLISHED);
        assert_eq!(est_t["transportMode"], "direct_udp_p2p");

        let mut client = TcpStream::connect(("127.0.0.1", listen_port)).await.unwrap();
        client.write_all(b"udp-p2p-e2e-ok").await.unwrap();
        let mut reply = [0u8; 14];
        tokio::time::timeout(Duration::from_secs(4), client.read_exact(&mut reply))
            .await
            .expect("client read_exact timed out")
            .unwrap();
        assert_eq!(&reply, b"udp-p2p-e2e-ok");

        mgr_l.close_all("test_done").await;
        mgr_t.close_all("test_done").await;
        let _ = std::fs::remove_dir_all(&dir_l);
        let _ = std::fs::remove_dir_all(&dir_t);
    }

    #[tokio::test]
    async fn full_rust_direct_tcp_and_window_backpressure() {
        let dir_l = temp_state_dir("tcp-l");
        let dir_t = temp_state_dir("tcp-t");
        let (ws_l_tx, mut ws_l_rx) = mpsc::unbounded_channel::<Value>();
        let (ws_t_tx, mut ws_t_rx) = mpsc::unbounded_channel::<Value>();

        let mgr_l = PortForwardManager::new(
            dir_l.clone(),
            ws_l_tx,
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions {
                stats_interval_ms: 0,
                disable_direct_udp: true,
                interface_addrs_override: Some(vec!["127.0.0.1".to_string()]),
                ..Default::default()
            },
        )
        .unwrap();
        let mgr_t = PortForwardManager::new(
            dir_t.clone(),
            ws_t_tx,
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions {
                stats_interval_ms: 0,
                disable_direct_udp: true,
                interface_addrs_override: Some(vec!["127.0.0.1".to_string()]),
                ..Default::default()
            },
        )
        .unwrap();

        let echo_srv = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_port = echo_srv.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = echo_srv.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 16384];
                    loop {
                        match sock.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                if sock.write_all(&buf[..n]).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
            }
        });

        let cap = B64URL.encode([0x99u8; 32]);
        let tid = "tun-e2e-direct-tcp-1";
        mgr_l
            .handle_inbound_message(&json!({
                "type": msg::PREPARE,
                "tunnelId": tid,
                "role": "listen",
                "capability": cap,
                "selfServerId": "srv-l",
                "peerServerId": "srv-t",
                "listenHost": "127.0.0.1",
                "listenPort": 0,
                "transport": "auto",
                "iceServers": [],
                "ttlMs": 60_000
            }))
            .await;
        mgr_t
            .handle_inbound_message(&json!({
                "type": msg::PREPARE,
                "tunnelId": tid,
                "role": "target",
                "capability": cap,
                "selfServerId": "srv-t",
                "peerServerId": "srv-l",
                "targetHost": "127.0.0.1",
                "targetPort": echo_port,
                "transport": "auto",
                "iceServers": [],
                "ttlMs": 60_000
            }))
            .await;

        let ready_l = ws_l_rx.recv().await.unwrap();
        let ready_t = ws_t_rx.recv().await.unwrap();
        let listen_port = ready_l["listenPort"].as_u64().unwrap() as u16;

        mgr_t
            .handle_inbound_message(&json!({
                "type": msg::CONNECT,
                "tunnelId": tid,
                "role": "target",
                "peerCandidates": ready_l["candidates"],
                "peerPublicKey": ready_l["publicKey"],
                "peerKeyProof": ready_l["keyProof"],
                "peerIdentityPublicKey": ready_l["identityPublicKey"],
                "peerIdentitySignature": ready_l["identitySignature"],
                "transport": "auto"
            }))
            .await;
        let t_ready = ws_t_rx.recv().await.unwrap();
        assert_eq!(t_ready["type"], msg::TARGET_READY);

        tokio::time::timeout(
            Duration::from_secs(5),
            mgr_l.handle_inbound_message(&json!({
                "type": msg::CONNECT,
                "tunnelId": tid,
                "role": "listen",
                "peerCandidates": ready_t["candidates"],
                "peerPublicKey": ready_t["publicKey"],
                "peerKeyProof": ready_t["keyProof"],
                "peerIdentityPublicKey": ready_t["identityPublicKey"],
                "peerIdentitySignature": ready_t["identitySignature"],
                "transport": "auto"
            })),
        )
        .await
        .unwrap();

        let est_l = tokio::time::timeout(Duration::from_secs(4), ws_l_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let est_t = tokio::time::timeout(Duration::from_secs(4), ws_t_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(est_l["transportMode"], "direct_tcp");
        assert_eq!(est_t["transportMode"], "direct_tcp");

        // Stream 600 KiB (> STREAM_WINDOW_BYTES = 256 KiB) to exercise WINDOW_UPDATE refill
        let payload: Vec<u8> = (0..600 * 1024).map(|i| (i % 251) as u8).collect();
        let client = TcpStream::connect(("127.0.0.1", listen_port)).await.unwrap();
        let (mut rd, mut wr) = client.into_split();
        let expected = payload.clone();
        let write_fut = async move {
            wr.write_all(&payload).await.unwrap();
            wr.shutdown().await.unwrap();
        };
        let mut echoed = Vec::with_capacity(expected.len());
        let read_fut = async {
            rd.read_to_end(&mut echoed).await.unwrap();
        };
        tokio::time::timeout(Duration::from_secs(10), async {
            tokio::join!(write_fut, read_fut);
        })
        .await
        .unwrap();
        assert_eq!(echoed.len(), expected.len());
        assert_eq!(echoed, expected);

        mgr_l.close_all("test_done").await;
        mgr_t.close_all("test_done").await;
        let _ = std::fs::remove_dir_all(&dir_l);
        let _ = std::fs::remove_dir_all(&dir_t);
    }

    #[tokio::test]
    async fn rejects_tampered_identity_signature() {
        let dir_l = temp_state_dir("sig-l");
        let dir_t = temp_state_dir("sig-t");
        let (ws_l_tx, mut ws_l_rx) = mpsc::unbounded_channel::<Value>();
        let (ws_t_tx, mut ws_t_rx) = mpsc::unbounded_channel::<Value>();
        let mgr_l = PortForwardManager::new(
            dir_l.clone(),
            ws_l_tx,
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions {
                disable_direct_tcp: true,
                disable_direct_udp: true,
                ..Default::default()
            },
        )
        .unwrap();
        let mgr_t = PortForwardManager::new(
            dir_t.clone(),
            ws_t_tx,
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions {
                disable_direct_tcp: true,
                disable_direct_udp: true,
                ..Default::default()
            },
        )
        .unwrap();
        let cap = B64URL.encode([0x55u8; 32]);
        let tid = "tun-bad-sig-1234567";
        mgr_l
            .handle_inbound_message(&json!({
                "type": msg::PREPARE,
                "tunnelId": tid,
                "role": "listen",
                "capability": cap,
                "selfServerId": "srv-l",
                "peerServerId": "srv-t",
                "listenHost": "127.0.0.1",
                "listenPort": 0,
                "transport": "relay",
                "iceServers": [],
                "ttlMs": 60_000
            }))
            .await;
        mgr_t
            .handle_inbound_message(&json!({
                "type": msg::PREPARE,
                "tunnelId": tid,
                "role": "target",
                "capability": cap,
                "selfServerId": "srv-t",
                "peerServerId": "srv-l",
                "targetHost": "127.0.0.1",
                "targetPort": 9999,
                "transport": "relay",
                "iceServers": [],
                "ttlMs": 60_000
            }))
            .await;
        let ready_l = ws_l_rx.recv().await.unwrap();
        let _ready_t = ws_t_rx.recv().await.unwrap();
        let mut tampered_sig = ready_l["identitySignature"].as_str().unwrap().to_string();
        let last = tampered_sig.pop().unwrap();
        tampered_sig.push(if last == 'A' { 'B' } else { 'A' });
        mgr_t
            .handle_inbound_message(&json!({
                "type": msg::CONNECT,
                "tunnelId": tid,
                "role": "target",
                "peerCandidates": ready_l["candidates"],
                "peerPublicKey": ready_l["publicKey"],
                "peerKeyProof": ready_l["keyProof"],
                "peerIdentityPublicKey": ready_l["identityPublicKey"],
                "peerIdentitySignature": tampered_sig,
                "transport": "relay"
            }))
            .await;
        let err = ws_t_rx.recv().await.unwrap();
        assert_eq!(err["type"], msg::ERROR);
        assert_eq!(err["reason"], errors::SCOPED_AUTH);
        mgr_l.close_all("test_done").await;
        let _ = std::fs::remove_dir_all(&dir_l);
        let _ = std::fs::remove_dir_all(&dir_t);
    }

    #[tokio::test]
    async fn enforces_continuous_direct_tcp_admission_cap_and_cancellation() {
        for role in ["target", "listen"] {
            let dir = temp_state_dir(&format!("tcp-cap-{role}"));
            let dir_peer = temp_state_dir(&format!("tcp-cap-peer-{role}"));
            let (ws_tx, mut ws_rx) = mpsc::unbounded_channel::<Value>();
            let (peer_ws_tx, mut peer_ws_rx) = mpsc::unbounded_channel::<Value>();
            let mgr = PortForwardManager::new(
                dir.clone(),
                ws_tx,
                Arc::new(AtomicUsize::new(0)),
                ManagerOptions {
                    disable_direct_tcp: false,
                    disable_direct_udp: true,
                    handshake_ms: 8_000,
                    direct_tcp_connect_ms: 8_000,
                    interface_addrs_override: Some(vec!["127.0.0.1".into()]),
                    ..Default::default()
                },
            )
            .unwrap();
            let peer_mgr = PortForwardManager::new(
                dir_peer.clone(),
                peer_ws_tx,
                Arc::new(AtomicUsize::new(0)),
                ManagerOptions {
                    disable_direct_tcp: true,
                    disable_direct_udp: true,
                    ..Default::default()
                },
            )
            .unwrap();

            let cap = B64URL.encode([0x66u8; 32]);
            let tid = format!("tun-tcp-cap-{role}-1");
            let peer_role = if role == "target" { "listen" } else { "target" };
            let mut prep = json!({
                "type": msg::PREPARE,
                "tunnelId": tid,
                "role": role,
                "capability": cap,
                "selfServerId": "srv-self",
                "peerServerId": "srv-peer",
                "transport": "auto",
                "iceServers": [],
                "ttlMs": 60_000
            });
            if role == "listen" {
                prep["listenHost"] = json!("127.0.0.1");
                prep["listenPort"] = json!(0);
            } else {
                prep["targetHost"] = json!("127.0.0.1");
                prep["targetPort"] = json!(9999);
            }
            mgr.handle_inbound_message(&prep).await;

            let mut peer_prep = json!({
                "type": msg::PREPARE,
                "tunnelId": tid,
                "role": peer_role,
                "capability": cap,
                "selfServerId": "srv-peer",
                "peerServerId": "srv-self",
                "transport": "auto",
                "iceServers": [],
                "ttlMs": 60_000
            });
            if peer_role == "listen" {
                peer_prep["listenHost"] = json!("127.0.0.1");
                peer_prep["listenPort"] = json!(0);
            } else {
                peer_prep["targetHost"] = json!("127.0.0.1");
                peer_prep["targetPort"] = json!(9999);
            }
            peer_mgr.handle_inbound_message(&peer_prep).await;

            let ready = ws_rx.recv().await.unwrap();
            let peer_ready = peer_ws_rx.recv().await.unwrap();
            let p2p_tcp_port = ready["candidates"]
                .as_array()
                .unwrap()
                .iter()
                .find(|c| c["transport"] == "tcp")
                .expect("expected direct tcp host candidate")["port"]
                .as_u64()
                .unwrap() as u16;
            let sem = mgr.pending_tcp_semaphore(&tid).unwrap();
            assert_eq!(sem.available_permits(), MAX_PRECONNECT_TCP_SOCKETS);

            // 1) Pre-connect phase: fill half the continuous budget BEFORE CONNECT.
            let pre_count = MAX_PRECONNECT_TCP_SOCKETS / 2;
            let mut held_clients = Vec::new();
            for _ in 0..pre_count {
                let s = TcpStream::connect(("127.0.0.1", p2p_tcp_port)).await.unwrap();
                held_clients.push(s);
            }
            let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            while sem.available_permits() != MAX_PRECONNECT_TCP_SOCKETS - pre_count {
                assert!(tokio::time::Instant::now() < deadline, "pre-connect permits did not reserve");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }

            // 2) Connect phase: drain pre-connect into authenticate_tcp_socket tasks AND
            // fill the remaining half of the shared budget post-CONNECT.
            // Pass a closed local TCP candidate for listen arbiter so `have_tcp` is armed
            // without dialing Listen's own p2p listener.
            let dead_port = {
                let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
                l.local_addr().unwrap().port()
            };
            let fake_cand = json!([{
                "type": "host",
                "transport": "tcp",
                "host": "127.0.0.1",
                "port": dead_port,
                "priority": 100
            }]);
            mgr.handle_inbound_message(&json!({
                "type": msg::CONNECT,
                "tunnelId": tid,
                "role": role,
                "peerCandidates": if role == "listen" { &fake_cand } else { &peer_ready["candidates"] },
                "peerPublicKey": peer_ready["publicKey"],
                "peerKeyProof": peer_ready["keyProof"],
                "peerIdentityPublicKey": peer_ready["identityPublicKey"],
                "peerIdentitySignature": peer_ready["identitySignature"],
                "transport": "auto"
            }))
            .await;

            let post_count = MAX_PRECONNECT_TCP_SOCKETS - pre_count;
            for _ in 0..post_count {
                let s = TcpStream::connect(("127.0.0.1", p2p_tcp_port)).await.unwrap();
                held_clients.push(s);
            }
            let deadline2 = tokio::time::Instant::now() + Duration::from_secs(2);
            while sem.available_permits() != 0 {
                assert!(
                    tokio::time::Instant::now() < deadline2,
                    "role {role}: continuous budget should reach 0 across pre-connect + active auth ({} left)",
                    sem.available_permits()
                );
                tokio::time::sleep(Duration::from_millis(10)).await;
            }

            // 3) Excess requests beyond MAX_PRECONNECT_TCP_SOCKETS must fail closed immediately.
            for _ in 0..8 {
                let mut extra = TcpStream::connect(("127.0.0.1", p2p_tcp_port)).await.unwrap();
                let mut buf = [0u8; 16];
                let n = tokio::time::timeout(Duration::from_millis(500), extra.read(&mut buf))
                    .await
                    .expect("excess socket should be closed immediately, not held")
                    .unwrap_or(0);
                assert_eq!(n, 0, "excess socket must observe immediate EOF");
            }
            assert_eq!(sem.available_permits(), 0);

            // 4) Closing tunnel immediately cancels all pending unauthenticated tasks and sockets
            // well before the 8_000ms handshake timeout.
            mgr.close_all("test_cancel").await;
            let deadline3 = tokio::time::Instant::now() + Duration::from_secs(1);
            while sem.available_permits() != MAX_PRECONNECT_TCP_SOCKETS {
                assert!(
                    tokio::time::Instant::now() < deadline3,
                    "role {role}: close must immediately cancel all pending TCP auth tasks (permits={})",
                    sem.available_permits()
                );
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            for mut client in held_clients {
                let mut buf = [0u8; 16];
                let n = tokio::time::timeout(Duration::from_millis(500), client.read(&mut buf))
                    .await
                    .expect("pending socket should close immediately on tunnel close")
                    .unwrap_or(0);
                assert_eq!(n, 0);
            }

            peer_mgr.close_all("test_done").await;
            let _ = std::fs::remove_dir_all(&dir);
            let _ = std::fs::remove_dir_all(&dir_peer);
        }
    }

    #[tokio::test]
    async fn direct_tcp_and_relay_on_close_clean_up_tunnel_and_guard_superseded_candidates() {
        // 1. DirectTCP carrier drop cleans up BOTH Listen and Target sides cleanly + idempotent double close.
        for drop_side in ["target_drops_listen_cleans", "listen_drops_target_cleans"] {
            let dir_l = temp_state_dir("dtcp-close-l");
            let dir_t = temp_state_dir("dtcp-close-t");
            let (ws_l_tx, mut ws_l_rx) = mpsc::unbounded_channel::<Value>();
            let (ws_t_tx, mut ws_t_rx) = mpsc::unbounded_channel::<Value>();

            let echo_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let echo_port = echo_listener.local_addr().unwrap().port();
            let echo_task = tokio::spawn(async move {
                while let Ok((mut sock, _)) = echo_listener.accept().await {
                    tokio::spawn(async move {
                        let mut buf = [0u8; 256];
                        while let Ok(n) = sock.read(&mut buf).await {
                            if n == 0 || sock.write_all(&buf[..n]).await.is_err() {
                                break;
                            }
                        }
                    });
                }
            });

            let mgr_l = PortForwardManager::new(
                dir_l.clone(),
                ws_l_tx,
                Arc::new(AtomicUsize::new(0)),
                ManagerOptions {
                    stats_interval_ms: 0,
                    disable_direct_udp: true,
                    interface_addrs_override: Some(vec!["127.0.0.1".to_string()]),
                    ..Default::default()
                },
            )
            .unwrap();
            let mgr_t = PortForwardManager::new(
                dir_t.clone(),
                ws_t_tx,
                Arc::new(AtomicUsize::new(0)),
                ManagerOptions {
                    stats_interval_ms: 0,
                    disable_direct_udp: true,
                    interface_addrs_override: Some(vec!["127.0.0.1".to_string()]),
                    ..Default::default()
                },
            )
            .unwrap();

            let cap = B64URL.encode([0x42u8; 32]);
            let tid = format!("tun-{drop_side}");
            mgr_l
                .handle_inbound_message(&json!({
                    "type": msg::PREPARE,
                    "tunnelId": tid,
                    "role": "listen",
                    "capability": cap,
                    "selfServerId": "srv-l",
                    "peerServerId": "srv-t",
                    "listenHost": "127.0.0.1",
                    "listenPort": 0,
                    "transport": "auto",
                    "iceServers": [],
                    "ttlMs": 60_000
                }))
                .await;
            mgr_t
                .handle_inbound_message(&json!({
                    "type": msg::PREPARE,
                    "tunnelId": tid,
                    "role": "target",
                    "capability": cap,
                    "selfServerId": "srv-t",
                    "peerServerId": "srv-l",
                    "targetHost": "127.0.0.1",
                    "targetPort": echo_port,
                    "transport": "auto",
                    "iceServers": [],
                    "ttlMs": 60_000
                }))
                .await;

            let ready_l = ws_l_rx.recv().await.unwrap();
            let ready_t = ws_t_rx.recv().await.unwrap();

            mgr_t
                .handle_inbound_message(&json!({
                    "type": msg::CONNECT,
                    "tunnelId": tid,
                    "role": "target",
                    "peerCandidates": ready_l["candidates"],
                    "peerPublicKey": ready_l["publicKey"],
                    "peerKeyProof": ready_l["keyProof"],
                    "peerIdentityPublicKey": ready_l["identityPublicKey"],
                    "peerIdentitySignature": ready_l["identitySignature"],
                    "transport": "auto"
                }))
                .await;
            let t_ready = ws_t_rx.recv().await.unwrap();
            assert_eq!(t_ready["type"], msg::TARGET_READY);

            mgr_l
                .handle_inbound_message(&json!({
                    "type": msg::CONNECT,
                    "tunnelId": tid,
                    "role": "listen",
                    "peerCandidates": ready_t["candidates"],
                    "peerPublicKey": ready_t["publicKey"],
                    "peerKeyProof": ready_t["keyProof"],
                    "peerIdentityPublicKey": ready_t["identityPublicKey"],
                    "peerIdentitySignature": ready_t["identitySignature"],
                    "transport": "auto"
                }))
                .await;

            // Drain until msg::ESTABLISHED on both listen and target sides.
            loop {
                let ev = tokio::time::timeout(Duration::from_secs(3), ws_l_rx.recv())
                    .await
                    .expect("expected listen ESTABLISHED")
                    .unwrap();
                if ev["type"] == msg::ESTABLISHED {
                    assert_eq!(ev["transportMode"], "direct_tcp");
                    break;
                }
            }
            loop {
                let ev = tokio::time::timeout(Duration::from_secs(3), ws_t_rx.recv())
                    .await
                    .expect("expected target ESTABLISHED")
                    .unwrap();
                if ev["type"] == msg::ESTABLISHED {
                    assert_eq!(ev["transportMode"], "direct_tcp");
                    break;
                }
            }
            assert_eq!(mgr_l.tunnels.lock().unwrap().len(), 1);
            assert_eq!(mgr_t.tunnels.lock().unwrap().len(), 1);

            // A superseded/non-active MuxHandle closing must NOT tear down the active winning tunnel.
            let stale_t_arc = Arc::clone(mgr_l.tunnels.lock().unwrap().get(&tid).unwrap());
            let (stale_keys, stale_id) = {
                let g = stale_t_arc.lock().unwrap();
                PortForwardManager::derive_transport_keys(&g, PortForwardTransport::Relay).unwrap()
            };
            let (dummy_ws_tx, _dummy_ws_rx) = mpsc::unbounded_channel::<Value>();
            let stale_carrier = RelayTransport::new(
                tid.clone(),
                PortForwardRole::Listen,
                stale_keys.clone(),
                dummy_ws_tx,
                Arc::new(AtomicUsize::new(0)),
            );
            let stale_mux = PortForwardMuxSession::new(
                PortForwardRole::Listen,
                stale_carrier,
                stale_keys,
                stale_id,
                None,
                None,
                5_000,
                Box::new(|| {}),
                Box::new(|_| {}),
                None,
            );
            stale_mux.close_all("stale_probe");
            let stale_close = mgr_l.make_carrier_close_handler(&stale_t_arc, &stale_mux);
            stale_close("stale_carrier_closed");
            tokio::task::yield_now().await;
            assert_eq!(mgr_l.tunnels.lock().unwrap().len(), 1);
            assert!(mgr_l.tunnels.lock().unwrap().contains_key(&tid));

            // Close the remote peer carrier WITHOUT forwarding msg::CLOSE to force on_close cleanup.
            let survivor_rx = if drop_side == "target_drops_listen_cleans" {
                mgr_t.close_all("peer_drop").await;
                &mut ws_l_rx
            } else {
                mgr_l.close_all("peer_drop").await;
                &mut ws_t_rx
            };
            let survivor = if drop_side == "target_drops_listen_cleans" {
                &mgr_l
            } else {
                &mgr_t
            };

            let close_ev = tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    let ev = survivor_rx.recv().await.unwrap();
                    if ev["type"] == msg::CLOSE {
                        return ev;
                    }
                }
            })
            .await
            .unwrap_or_else(|_| panic!("{drop_side}: carrier on_close did not emit msg::CLOSE"));
            assert_eq!(close_ev["tunnelId"], tid);
            assert_eq!(survivor.tunnels.lock().unwrap().len(), 0);
            assert!(!survivor.tunnels.lock().unwrap().contains_key(&tid));

            // Idempotent duplicate close emits no extra msg::CLOSE.
            survivor.close_tunnel(&tid, "dup_close", true, None);
            assert!(survivor_rx.try_recv().is_err());

            mgr_l.close_all("test_done").await;
            mgr_t.close_all("test_done").await;
            echo_task.abort();
            let _ = std::fs::remove_dir_all(&dir_l);
            let _ = std::fs::remove_dir_all(&dir_t);
        }

        // 2. RelayTransport on_close cleans up both Listen and Target sides.
        let dir_l = temp_state_dir("relay-close-l");
        let dir_t = temp_state_dir("relay-close-t");
        let (ws_l_tx, mut ws_l_rx) = mpsc::unbounded_channel::<Value>();
        let (ws_t_tx, mut ws_t_rx) = mpsc::unbounded_channel::<Value>();

        let echo_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_port = echo_listener.local_addr().unwrap().port();
        let echo_task = tokio::spawn(async move {
            while let Ok((mut sock, _)) = echo_listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 256];
                    while let Ok(n) = sock.read(&mut buf).await {
                        if n == 0 || sock.write_all(&buf[..n]).await.is_err() {
                            break;
                        }
                    }
                });
            }
        });

        let mgr_l = PortForwardManager::new(
            dir_l.clone(),
            ws_l_tx,
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions {
                stats_interval_ms: 0,
                disable_direct_tcp: true,
                disable_direct_udp: true,
                ..Default::default()
            },
        )
        .unwrap();
        let mgr_t = PortForwardManager::new(
            dir_t.clone(),
            ws_t_tx,
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions {
                stats_interval_ms: 0,
                disable_direct_tcp: true,
                disable_direct_udp: true,
                ..Default::default()
            },
        )
        .unwrap();

        let cap = B64URL.encode([0x66u8; 32]);
        let tid = "tun-relay-on-close";
        mgr_l
            .handle_inbound_message(&json!({
                "type": msg::PREPARE,
                "tunnelId": tid,
                "role": "listen",
                "capability": cap,
                "selfServerId": "srv-l",
                "peerServerId": "srv-t",
                "listenHost": "127.0.0.1",
                "listenPort": 0,
                "transport": "relay",
                "iceServers": [],
                "ttlMs": 60_000
            }))
            .await;
        mgr_t
            .handle_inbound_message(&json!({
                "type": msg::PREPARE,
                "tunnelId": tid,
                "role": "target",
                "capability": cap,
                "selfServerId": "srv-t",
                "peerServerId": "srv-l",
                "targetHost": "127.0.0.1",
                "targetPort": echo_port,
                "transport": "relay",
                "iceServers": [],
                "ttlMs": 60_000
            }))
            .await;
        let ready_l = ws_l_rx.recv().await.unwrap();
        let ready_t = ws_t_rx.recv().await.unwrap();

        mgr_t
            .handle_inbound_message(&json!({
                "type": msg::CONNECT,
                "tunnelId": tid,
                "role": "target",
                "peerCandidates": ready_l["candidates"],
                "peerPublicKey": ready_l["publicKey"],
                "peerKeyProof": ready_l["keyProof"],
                "peerIdentityPublicKey": ready_l["identityPublicKey"],
                "peerIdentitySignature": ready_l["identitySignature"],
                "transport": "relay"
            }))
            .await;
        let _t_ready = ws_t_rx.recv().await.unwrap();

        mgr_l
            .handle_inbound_message(&json!({
                "type": msg::CONNECT,
                "tunnelId": tid,
                "role": "listen",
                "peerCandidates": ready_t["candidates"],
                "peerPublicKey": ready_t["publicKey"],
                "peerKeyProof": ready_t["keyProof"],
                "peerIdentityPublicKey": ready_t["identityPublicKey"],
                "peerIdentitySignature": ready_t["identitySignature"],
                "transport": "relay"
            }))
            .await;

        // Pump relay handshake frames in both directions until both Listen and Target reach ESTABLISHED.
        let mut listen_est = false;
        let mut target_est = false;
        let deadline_r = tokio::time::Instant::now() + Duration::from_secs(3);
        while !listen_est || !target_est {
            assert!(
                tokio::time::Instant::now() < deadline_r,
                "RelayTransport never confirmed (listen={listen_est}, target={target_est})"
            );
            tokio::select! {
                Some(ev) = ws_l_rx.recv() => {
                    if ev["type"] == msg::RELAY_FRAME {
                        mgr_t.handle_inbound_message(&ev).await;
                    } else if ev["type"] == msg::ESTABLISHED {
                        assert_eq!(ev["transportMode"], "relay");
                        listen_est = true;
                    }
                }
                Some(ev) = ws_t_rx.recv() => {
                    if ev["type"] == msg::RELAY_FRAME {
                        mgr_l.handle_inbound_message(&ev).await;
                    } else if ev["type"] == msg::ESTABLISHED {
                        assert_eq!(ev["transportMode"], "relay");
                        target_est = true;
                    }
                }
            }
        }

        let carrier_l = {
            let t_arc = Arc::clone(mgr_l.tunnels.lock().unwrap().get(tid).unwrap());
            let guard = t_arc.lock().unwrap();
            Arc::clone(guard.carrier.as_ref().unwrap())
        };
        let carrier_t = {
            let t_arc = Arc::clone(mgr_t.tunnels.lock().unwrap().get(tid).unwrap());
            let guard = t_arc.lock().unwrap();
            Arc::clone(guard.carrier.as_ref().unwrap())
        };

        carrier_l.close("listen_relay_drop");
        let close_l = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let ev = ws_l_rx.recv().await.unwrap();
                if ev["type"] == msg::CLOSE {
                    return ev;
                }
            }
        })
        .await
        .expect("listen RelayTransport on_close must emit msg::CLOSE");
        assert_eq!(close_l["tunnelId"], tid);
        assert_eq!(mgr_l.tunnels.lock().unwrap().len(), 0);
        assert!(!mgr_l.tunnels.lock().unwrap().contains_key(tid));

        carrier_t.close("target_relay_drop");
        let close_t = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let ev = ws_t_rx.recv().await.unwrap();
                if ev["type"] == msg::CLOSE {
                    return ev;
                }
            }
        })
        .await
        .expect("target RelayTransport on_close must emit msg::CLOSE");
        assert_eq!(close_t["tunnelId"], tid);
        assert_eq!(mgr_t.tunnels.lock().unwrap().len(), 0);
        assert!(!mgr_t.tunnels.lock().unwrap().contains_key(tid));

        // 3. commit_confirmed_carrier rejects already-closed mux and cleans up the tunnel slot.
        let closed_tid = "tun-closed-mux-commit";
        mgr_l
            .handle_inbound_message(&json!({
                "type": msg::PREPARE,
                "tunnelId": closed_tid,
                "role": "listen",
                "capability": cap,
                "selfServerId": "srv-l",
                "peerServerId": "srv-t",
                "listenHost": "127.0.0.1",
                "listenPort": 0,
                "transport": "relay",
                "iceServers": [],
                "ttlMs": 60_000
            }))
            .await;
        assert_eq!(mgr_l.tunnels.lock().unwrap().len(), 1);
        let dead_t_arc = Arc::clone(mgr_l.tunnels.lock().unwrap().get(closed_tid).unwrap());
        let (dead_keys, dead_id) = {
            let mut g = dead_t_arc.lock().unwrap();
            g.ecdh_shared_secret = Some([0x11u8; 32]);
            g.peer_public_key = Some(g.local_public_key.clone());
            g.peer_identity_public_key = Some(g.local_identity_public_key.clone());
            PortForwardManager::derive_transport_keys(&g, PortForwardTransport::Relay).unwrap()
        };
        let (dead_ws_tx, _dead_ws_rx) = mpsc::unbounded_channel::<Value>();
        let dead_relay = RelayTransport::new(
            closed_tid.to_string(),
            PortForwardRole::Listen,
            dead_keys.clone(),
            dead_ws_tx,
            Arc::new(AtomicUsize::new(0)),
        );
        let dead_carrier: Arc<dyn PortForwardCarrier> =
            Arc::clone(&dead_relay) as Arc<dyn PortForwardCarrier>;
        let dead_mux = PortForwardMuxSession::new(
            PortForwardRole::Listen,
            Arc::clone(&dead_carrier),
            dead_keys,
            dead_id,
            None,
            None,
            5_000,
            Box::new(|| {}),
            Box::new(|_| {}),
            None,
        );
        dead_mux.close_all("pre_commit_drop");
        assert!(!mgr_l.commit_confirmed_carrier(&dead_t_arc, dead_carrier, dead_mux, false));
        assert_eq!(mgr_l.tunnels.lock().unwrap().len(), 0);
        assert!(!mgr_l.tunnels.lock().unwrap().contains_key(closed_tid));

        mgr_l.close_all("test_done").await;
        mgr_t.close_all("test_done").await;
        echo_task.abort();
        let _ = std::fs::remove_dir_all(&dir_l);
        let _ = std::fs::remove_dir_all(&dir_t);
    }

    #[tokio::test]
    async fn commit_confirmed_carrier_handles_relay_fallback_race_and_stats_close_atomically() {
        // 1. Target P2P-wins-over-early-Relay race must NEVER deadlock in commit_confirmed_carrier.
        let dir_l = temp_state_dir("race-p2p-l");
        let dir_t = temp_state_dir("race-p2p-t");
        let (ws_l_tx, mut ws_l_rx) = mpsc::unbounded_channel::<Value>();
        let (ws_t_tx, mut ws_t_rx) = mpsc::unbounded_channel::<Value>();

        let echo_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let echo_port = echo_listener.local_addr().unwrap().port();
        let echo_task = tokio::spawn(async move {
            while let Ok((mut sock, _)) = echo_listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 256];
                    while let Ok(n) = sock.read(&mut buf).await {
                        if n == 0 || sock.write_all(&buf[..n]).await.is_err() {
                            break;
                        }
                    }
                });
            }
        });

        let mgr_l = PortForwardManager::new(
            dir_l.clone(),
            ws_l_tx,
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions {
                stats_interval_ms: 15,
                disable_direct_udp: true,
                interface_addrs_override: Some(vec!["127.0.0.1".to_string()]),
                ..Default::default()
            },
        )
        .unwrap();
        let mgr_t = PortForwardManager::new(
            dir_t.clone(),
            ws_t_tx,
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions {
                stats_interval_ms: 0,
                disable_direct_udp: true,
                interface_addrs_override: Some(vec!["127.0.0.1".to_string()]),
                ..Default::default()
            },
        )
        .unwrap();

        let cap = B64URL.encode([0x77u8; 32]);
        let tid = "tun-relay-fallback-p2p-race";
        mgr_l
            .handle_inbound_message(&json!({
                "type": msg::PREPARE,
                "tunnelId": tid,
                "role": "listen",
                "capability": cap,
                "selfServerId": "srv-l",
                "peerServerId": "srv-t",
                "listenHost": "127.0.0.1",
                "listenPort": 0,
                "transport": "auto",
                "iceServers": [],
                "ttlMs": 60_000
            }))
            .await;
        mgr_t
            .handle_inbound_message(&json!({
                "type": msg::PREPARE,
                "tunnelId": tid,
                "role": "target",
                "capability": cap,
                "selfServerId": "srv-t",
                "peerServerId": "srv-l",
                "targetHost": "127.0.0.1",
                "targetPort": echo_port,
                "transport": "auto",
                "iceServers": [],
                "ttlMs": 60_000
            }))
            .await;

        let ready_l = ws_l_rx.recv().await.unwrap();
        let ready_t = ws_t_rx.recv().await.unwrap();
        let listen_port = ready_l["listenPort"].as_u64().unwrap() as u16;

        mgr_t
            .handle_inbound_message(&json!({
                "type": msg::CONNECT,
                "tunnelId": tid,
                "role": "target",
                "peerCandidates": ready_l["candidates"],
                "peerPublicKey": ready_l["publicKey"],
                "peerKeyProof": ready_l["keyProof"],
                "peerIdentityPublicKey": ready_l["identityPublicKey"],
                "peerIdentitySignature": ready_l["identitySignature"],
                "transport": "auto"
            }))
            .await;
        assert_eq!(ws_t_rx.recv().await.unwrap()["type"], msg::TARGET_READY);

        // Speculatively deliver an early RELAY_FRAME to Target BEFORE P2P confirms so Target creates
        // g.relay_fallback wired with make_carrier_close_handler.
        mgr_t
            .handle_inbound_message(&json!({
                "type": msg::RELAY_FRAME,
                "tunnelId": tid,
                "data": "dGVzdA=="
            }))
            .await;
        let t_arc_target = Arc::clone(mgr_t.tunnels.lock().unwrap().get(tid).unwrap());
        assert!(
            t_arc_target.lock().unwrap().relay_fallback.is_some(),
            "Target must hold relay_fallback before P2P confirms"
        );

        // Now Listen connects DirectTCP; Target's DirectTCP wins commit_confirmed_carrier and closes
        // the speculative relay_fallback without self-deadlocking.
        mgr_l
            .handle_inbound_message(&json!({
                "type": msg::CONNECT,
                "tunnelId": tid,
                "role": "listen",
                "peerCandidates": ready_t["candidates"],
                "peerPublicKey": ready_t["publicKey"],
                "peerKeyProof": ready_t["keyProof"],
                "peerIdentityPublicKey": ready_t["identityPublicKey"],
                "peerIdentitySignature": ready_t["identitySignature"],
                "transport": "auto"
            }))
            .await;

        let l_est = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let ev = ws_l_rx.recv().await.unwrap();
                if ev["type"] == msg::ESTABLISHED {
                    return ev;
                }
            }
        })
        .await
        .expect("listen ESTABLISHED must complete without deadlock");
        assert_eq!(l_est["transportMode"], "direct_tcp");

        let t_est = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let ev = ws_t_rx.recv().await.unwrap();
                if ev["type"] == msg::ESTABLISHED {
                    return ev;
                }
            }
        })
        .await
        .expect("target ESTABLISHED must complete without relay_fallback deadlock");
        assert_eq!(t_est["transportMode"], "direct_tcp");
        assert!(t_arc_target.lock().unwrap().relay_fallback.is_none());
        assert_eq!(mgr_t.tunnels.lock().unwrap().len(), 1);

        // Verify live traffic works on the winning DirectTCP tunnel and stats ticker fires on Listen.
        let mut client = TcpStream::connect(("127.0.0.1", listen_port)).await.unwrap();
        client.write_all(b"p2p-won").await.unwrap();
        let mut reply = [0u8; 7];
        tokio::time::timeout(Duration::from_secs(2), client.read_exact(&mut reply))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&reply, b"p2p-won");

        let t_arc_listen = Arc::clone(mgr_l.tunnels.lock().unwrap().get(tid).unwrap());
        let stats_abort_rx_probe = t_arc_listen
            .lock()
            .unwrap()
            .stats_abort_tx
            .as_ref()
            .expect("stats_abort_tx must be installed during commit")
            .subscribe();

        // Wait for at least one STATS emission before closing, then verify close terminates stats and
        // orders ESTABLISHED strictly before CLOSE.
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let ev = ws_l_rx.recv().await.unwrap();
                if ev["type"] == msg::STATS {
                    break;
                }
            }
        })
        .await
        .expect("expected active STATS tick");

        // Trigger carrier drop on Target without forwarding msg::CLOSE so Listen on_close handles teardown.
        mgr_t.close_all("drop_after_stats").await;
        let mut saw_close = false;
        let mut saw_established_after_close = false;
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(ev) = ws_l_rx.recv().await {
                if ev["type"] == msg::CLOSE {
                    saw_close = true;
                    break;
                }
                if ev["type"] == msg::ESTABLISHED {
                    saw_established_after_close = true;
                }
            }
        })
        .await
        .expect("expected CLOSE after carrier drop");
        assert!(saw_close);
        assert!(!saw_established_after_close);
        assert!(
            *stats_abort_rx_probe.borrow(),
            "stats_abort_tx must be signaled by close_tunnel"
        );
        assert_eq!(mgr_l.tunnels.lock().unwrap().len(), 0);

        // No further STATS or ESTABLISHED may arrive after CLOSE.
        tokio::time::sleep(Duration::from_millis(80)).await;
        while let Ok(ev) = ws_l_rx.try_recv() {
            assert_ne!(ev["type"], msg::ESTABLISHED);
            assert_ne!(ev["type"], msg::STATS);
        }

        // 2. Synchronous on_close right at commit boundary (closing stats_abort_tx channel cleanly,
        // freeing tunnel slot, and strictly ordering ESTABLISHED -> CLOSE on ws_tx).
        let boundary_tid = "tun-commit-close-boundary";
        let (b_tx, mut b_rx) = mpsc::unbounded_channel::<Value>();
        let dir_b = temp_state_dir("commit-boundary");
        let mgr_b = PortForwardManager::new(
            dir_b.clone(),
            b_tx,
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions {
                stats_interval_ms: 15,
                disable_direct_tcp: true,
                disable_direct_udp: true,
                ..Default::default()
            },
        )
        .unwrap();
        mgr_b
            .handle_inbound_message(&json!({
                "type": msg::PREPARE,
                "tunnelId": boundary_tid,
                "role": "listen",
                "capability": cap,
                "selfServerId": "srv-l",
                "peerServerId": "srv-t",
                "listenHost": "127.0.0.1",
                "listenPort": 0,
                "transport": "relay",
                "iceServers": [],
                "ttlMs": 60_000
            }))
            .await;
        let _ready_b = b_rx.recv().await.unwrap();
        let t_arc_b = Arc::clone(mgr_b.tunnels.lock().unwrap().get(boundary_tid).unwrap());
        let (b_keys, b_id) = {
            let mut g = t_arc_b.lock().unwrap();
            g.ecdh_shared_secret = Some([0x22u8; 32]);
            g.peer_public_key = Some(g.local_public_key.clone());
            g.peer_identity_public_key = Some(g.local_identity_public_key.clone());
            PortForwardManager::derive_transport_keys(&g, PortForwardTransport::Relay).unwrap()
        };
        let b_relay = mgr_b.create_relay_carrier(&t_arc_b).unwrap();
        let b_carrier: Arc<dyn PortForwardCarrier> = Arc::clone(&b_relay) as Arc<dyn PortForwardCarrier>;
        let (dummy_ws_b, _) = mpsc::unbounded_channel::<Value>();
        let _ = dummy_ws_b;
        let b_mux = PortForwardMuxSession::new(
            PortForwardRole::Listen,
            Arc::clone(&b_carrier),
            b_keys,
            b_id,
            None,
            None,
            5_000,
            Box::new(|| {}),
            Box::new(|_| {}),
            None,
        );
        mgr_b.wire_relay_callbacks(&t_arc_b, &b_relay, &b_mux);
        assert!(mgr_b.commit_confirmed_carrier(&t_arc_b, b_carrier, b_mux, true));
        let b_stats_sub = t_arc_b
            .lock()
            .unwrap()
            .stats_abort_tx
            .as_ref()
            .unwrap()
            .subscribe();
        // Immediately fire synchronous Relay close callback right after commit.
        b_relay.close("immediate_drop");
        assert!(*b_stats_sub.borrow());
        assert_eq!(mgr_b.tunnels.lock().unwrap().len(), 0);
        let first = b_rx.recv().await.unwrap();
        let second = b_rx.recv().await.unwrap();
        assert_eq!(first["type"], msg::ESTABLISHED);
        assert_eq!(second["type"], msg::CLOSE);
        tokio::time::sleep(Duration::from_millis(60)).await;
        while let Ok(ev) = b_rx.try_recv() {
            assert_ne!(ev["type"], msg::ESTABLISHED);
            assert_ne!(ev["type"], msg::STATS);
        }

        mgr_b.close_all("test_done").await;
        mgr_l.close_all("test_done").await;
        mgr_t.close_all("test_done").await;
        echo_task.abort();
        let _ = std::fs::remove_dir_all(&dir_b);
        let _ = std::fs::remove_dir_all(&dir_l);
        let _ = std::fs::remove_dir_all(&dir_t);
    }

    #[tokio::test]
    async fn inbound_close_after_carrier_eof_still_emits_close_ack_and_validates_role() {
        let dir = std::env::temp_dir().join(format!("pf_close_ack_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let buf = Arc::new(AtomicUsize::new(0));
        let mgr = PortForwardManager::new(
            dir.clone(),
            tx,
            buf,
            ManagerOptions {
                disable_direct_tcp: true,
                disable_direct_udp: true,
                ..Default::default()
            },
        )
        .unwrap();

        let cap = B64URL.encode([0x77u8; 32]);
        let tid = "pf_close_after_eof_1";
        mgr.handle_inbound_message(&json!({
            "type": msg::PREPARE,
            "tunnelId": tid,
            "role": "target",
            "capability": cap,
            "selfServerId": "srv-t",
            "peerServerId": "srv-l",
            "targetHost": "127.0.0.1",
            "targetPort": 22,
            "transport": "relay",
            "iceServers": [],
            "ttlMs": 60_000
        }))
        .await;
        let ready = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("ready timeout")
            .unwrap();
        assert_eq!(ready["type"], msg::READY, "unexpected ready msg: {ready:?}");

        // Carrier closes locally first (like DirectTCP FIN before router CLOSE arrives).
        mgr.close_tunnel(tid, "tcp_peer_ended", true, None);
        let local_close = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("local_close timeout")
            .unwrap();
        assert_eq!(local_close["type"], msg::CLOSE);
        assert_eq!(local_close["reason"], "tcp_peer_ended");
        assert_eq!(mgr.active_tunnel_count(), 0);

        // Mismatched role must NOT emit close_ack.
        mgr.handle_inbound_message(&json!({
            "type": msg::CLOSE,
            "tunnelId": tid,
            "reason": "user_closed",
            "role": "listen"
        }))
        .await;
        assert!(rx.try_recv().is_err(), "mismatched role must not emit close_ack");

        // Matching role (and role omitted) MUST emit close_ack with the cached expected role ("target").
        mgr.handle_inbound_message(&json!({
            "type": msg::CLOSE,
            "tunnelId": tid,
            "reason": "user_closed",
            "role": "target"
        }))
        .await;
        let ack_explicit = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("ack_explicit timeout")
            .unwrap();
        assert_eq!(ack_explicit["type"], msg::CLOSE_ACK);
        assert_eq!(ack_explicit["tunnelId"], tid);
        assert_eq!(ack_explicit["role"], "target");

        mgr.handle_inbound_message(&json!({
            "type": msg::CLOSE,
            "tunnelId": tid,
            "reason": "user_closed"
        }))
        .await;
        let ack_inferred = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("ack_inferred timeout")
            .unwrap();
        assert_eq!(ack_inferred["type"], msg::CLOSE_ACK);
        assert_eq!(ack_inferred["tunnelId"], tid);
        assert_eq!(ack_inferred["role"], "target");

        // Unknown tunnel with explicit role still emits close_ack; without role does not.
        mgr.handle_inbound_message(&json!({
            "type": msg::CLOSE,
            "tunnelId": "pf_unknown_tunnel_1",
            "reason": "user_closed"
        }))
        .await;
        assert!(rx.try_recv().is_err());
        mgr.handle_inbound_message(&json!({
            "type": msg::CLOSE,
            "tunnelId": "pf_unknown_tunnel_1",
            "reason": "user_closed",
            "role": "listen"
        }))
        .await;
        let ack_unknown = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("ack_unknown timeout")
            .unwrap();
        assert_eq!(ack_unknown["type"], msg::CLOSE_ACK);
        assert_eq!(ack_unknown["tunnelId"], "pf_unknown_tunnel_1");
        assert_eq!(ack_unknown["role"], "listen");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
