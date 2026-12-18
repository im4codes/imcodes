use crate::config::now_epoch_ms;
use crate::port_forward::crypto::{
    constant_time_bytes_eq, constant_time_str_eq, decrypt_aes_gcm, derive_e2e_transport_keys,
    encrypt_aes_gcm, hmac_sha256_b64url, mix_tcp_socket_key, CounterReplayWindow,
    E2eIdentityContext, E2eTransportKeys,
};
use crate::port_forward::mux::{MuxAccumulator, MuxFrame, PortForwardCarrier};
use crate::port_forward::{
    deduplicate_candidates, is_private_routable_ipv4, PortForwardCandidate, PortForwardRole,
    PortForwardTransport, CARRIER_HARD_CAP_BYTES, CARRIER_HIGH_WATER_BYTES,
    HANDSHAKE_LINE_MAX_BYTES, MAX_CANDIDATES, MAX_UDP_CHUNK_BYTES, STUN_PROBE_TIMEOUT_MS,
    UDP_DEAD_LINK_TIMEOUT_MS, UDP_HEARTBEAT_INTERVAL_MS, UDP_PUNCH_INTERVAL_MS,
    UDP_PUNCH_TIMEOUT_MS,
};
use hmac::{Hmac, Mac};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::Deserialize;
use serde_json::json;
use sha2::Sha256;
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::OwnedReadHalf;
use tokio::net::{lookup_host, TcpStream, UdpSocket};
use tokio::sync::mpsc;
use tokio::time::Duration;

type HmacSha256 = Hmac<Sha256>;

pub const UDP_P2P_MAGIC: u8 = 0x50;
pub const UDP_PKT_PUNCH_REQ: u8 = 0x01;
pub const UDP_PKT_PUNCH_ACK: u8 = 0x02;
pub const UDP_PKT_ARQ_DATA: u8 = 0x03;
pub const UDP_PKT_ARQ_ACK: u8 = 0x04;
pub const UDP_PKT_ARQ_PING: u8 = 0x05;
pub const UDP_PKT_ARQ_CLOSE: u8 = 0x06;

pub const UDP_DIR_L2T: u32 = 0x4c54_0001;
pub const UDP_DIR_T2L: u32 = 0x544c_0002;

pub const TCP_DIR_L2T: u32 = 0x5443_4c54;
pub const TCP_DIR_T2L: u32 = 0x5443_544c;
pub const TCP_INNER_MUX: u8 = 0x01;
pub const TCP_INNER_CHOSEN: u8 = 0xfe;

const CARRIER_LOW_WATER_BYTES: usize = CARRIER_HIGH_WATER_BYTES / 4;
const SEND_WINDOW_PKTS: usize = 64;
const RECV_WINDOW_PKTS: usize = 64;
const ARQ_INITIAL_RTO_MS: u64 = 120;
const ARQ_MIN_RTO_MS: u64 = 60;
const ARQ_MAX_RTO_MS: u64 = 1500;
const ARQ_MAX_RETRANSMITS: u32 = 12;
const ARQ_ACK_DELAY_MS: u64 = 20;

const STUN_BINDING_REQUEST: u16 = 0x0001;
const STUN_BINDING_RESPONSE: u16 = 0x0101;
const STUN_MAGIC_COOKIE: u32 = 0x2112_a442;
const STUN_ATTR_MAPPED_ADDRESS: u16 = 0x0001;
const STUN_ATTR_XOR_MAPPED_ADDRESS: u16 = 0x0020;

pub type FrameHandler = Arc<dyn Fn(Vec<MuxFrame>) + Send + Sync>;
pub type CloseHandler = Arc<dyn Fn(&str) + Send + Sync>;
pub type DrainHandler = Arc<dyn Fn() + Send + Sync>;
pub type TargetChosenHandler = Arc<dyn Fn() + Send + Sync>;

fn fill_random(dst: &mut [u8]) {
    OsRng.fill_bytes(dst);
}

fn compute_hmac16(key: &[u8], body: &[u8]) -> [u8; 16] {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("hmac accepts any key len");
    mac.update(body);
    let full = mac.finalize().into_bytes();
    let mut out = [0u8; 16];
    out.copy_from_slice(&full[..16]);
    out
}

fn env_override_interface_addrs() -> Option<Vec<String>> {
    let raw = std::env::var("IMCODES_PORT_FORWARD_INTERFACE_ADDRS").ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for part in trimmed.split(',') {
        let p = part.trim();
        if let Ok(ip) = p.parse::<Ipv4Addr>() {
            if !ip.is_unspecified() && seen.insert(ip.to_string()) {
                out.push(ip.to_string());
            }
        }
    }
    Some(out)
}

pub fn collect_interface_addresses() -> Vec<String> {
    if let Some(override_addrs) = env_override_interface_addrs() {
        return override_addrs;
    }
    #[cfg(unix)]
    {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
        // Safety: standard POSIX getifaddrs / freeifaddrs traversal.
        unsafe {
            if libc::getifaddrs(&mut ifap) == 0 && !ifap.is_null() {
                let mut cur = ifap;
                while !cur.is_null() {
                    let ifa = &*cur;
                    if !ifa.ifa_addr.is_null()
                        && (ifa.ifa_flags as i32 & libc::IFF_LOOPBACK) == 0
                        && (*ifa.ifa_addr).sa_family as i32 == libc::AF_INET
                    {
                        let sin = &*(ifa.ifa_addr as *const libc::sockaddr_in);
                        let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                        if !ip.is_loopback()
                            && !ip.is_link_local()
                            && !ip.is_unspecified()
                            && !ip.is_multicast()
                        {
                            let s = ip.to_string();
                            if seen.insert(s.clone()) {
                                out.push(s);
                            }
                        }
                    }
                    cur = ifa.ifa_next;
                }
                libc::freeifaddrs(ifap);
            }
        }
        return out;
    }
    #[cfg(not(unix))]
    {
        let mut out = Vec::new();
        if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
            if sock.connect("8.8.8.8:80").is_ok() {
                if let Ok(SocketAddr::V4(v4)) = sock.local_addr() {
                    let ip = *v4.ip();
                    if !ip.is_loopback() && !ip.is_link_local() && !ip.is_unspecified() {
                        out.push(ip.to_string());
                    }
                }
            }
        }
        out
    }
}

pub fn build_host_candidates(
    addrs: &[String],
    tcp_port: Option<u16>,
    udp_port: Option<u16>,
) -> Vec<PortForwardCandidate> {
    let mut out = Vec::new();
    for host in addrs {
        if let Some(port) = tcp_port {
            out.push(PortForwardCandidate {
                host: host.clone(),
                port,
                transport: "tcp".to_string(),
                kind: "host".to_string(),
            });
        }
        if let Some(port) = udp_port {
            out.push(PortForwardCandidate {
                host: host.clone(),
                port,
                transport: "udp".to_string(),
                kind: "host".to_string(),
            });
        }
    }
    deduplicate_candidates(out, MAX_CANDIDATES)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedStunUrl {
    pub host: String,
    pub port: u16,
}

pub fn parse_stun_url(raw: &str) -> Option<ParsedStunUrl> {
    let trimmed = raw.trim();
    let rest = if let Some(r) = trimmed.strip_prefix("stun://") {
        r
    } else if let Some(r) = trimmed.strip_prefix("stun:") {
        r
    } else {
        return None;
    };
    let authority = rest.split(['/', '?']).next()?.trim();
    if authority.is_empty() {
        return None;
    }
    if let Some(bracket_end) = authority.strip_prefix('[') {
        let idx = bracket_end.find(']')?;
        let host = bracket_end[..idx].trim();
        let tail = &bracket_end[idx + 1..];
        let port = if tail.is_empty() {
            3478
        } else if let Some(p) = tail.strip_prefix(':') {
            p.parse::<u16>().ok()?
        } else {
            return None;
        };
        if host.is_empty() || port == 0 {
            return None;
        }
        return Some(ParsedStunUrl {
            host: host.to_string(),
            port,
        });
    }
    if let Some((host, port_str)) = authority.rsplit_once(':') {
        if host.contains(':') || host.is_empty() {
            return None;
        }
        let port = port_str.parse::<u16>().ok()?;
        if port == 0 {
            return None;
        }
        return Some(ParsedStunUrl {
            host: host.to_string(),
            port,
        });
    }
    Some(ParsedStunUrl {
        host: authority.to_string(),
        port: 3478,
    })
}

pub fn build_stun_binding_request(tx_id: &[u8; 12]) -> [u8; 20] {
    let mut pkt = [0u8; 20];
    pkt[0..2].copy_from_slice(&STUN_BINDING_REQUEST.to_be_bytes());
    pkt[2..4].copy_from_slice(&0u16.to_be_bytes());
    pkt[4..8].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    pkt[8..20].copy_from_slice(tx_id);
    pkt
}

pub fn parse_stun_binding_response(packet: &[u8], expected_tx_id: &[u8; 12]) -> Option<SocketAddr> {
    if packet.len() < 20 {
        return None;
    }
    let msg_type = u16::from_be_bytes([packet[0], packet[1]]);
    let msg_len = u16::from_be_bytes([packet[2], packet[3]]) as usize;
    let cookie = u32::from_be_bytes([packet[4], packet[5], packet[6], packet[7]]);
    if msg_type != STUN_BINDING_RESPONSE
        || cookie != STUN_MAGIC_COOKIE
        || &packet[8..20] != expected_tx_id
        || 20 + msg_len > packet.len()
    {
        return None;
    }
    let attrs = &packet[20..20 + msg_len];
    let mut offset = 0usize;
    let mut mapped_fallback: Option<SocketAddr> = None;
    while offset + 4 <= attrs.len() {
        let attr_type = u16::from_be_bytes([attrs[offset], attrs[offset + 1]]);
        let attr_len = u16::from_be_bytes([attrs[offset + 2], attrs[offset + 3]]) as usize;
        let val_start = offset + 4;
        if val_start + attr_len > attrs.len() {
            break;
        }
        let val = &attrs[val_start..val_start + attr_len];
        if attr_type == STUN_ATTR_XOR_MAPPED_ADDRESS && val.len() >= 8 && val[1] == 0x01 {
            let x_port = u16::from_be_bytes([val[2], val[3]]) ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
            let cookie_bytes = STUN_MAGIC_COOKIE.to_be_bytes();
            let ip = Ipv4Addr::new(
                val[4] ^ cookie_bytes[0],
                val[5] ^ cookie_bytes[1],
                val[6] ^ cookie_bytes[2],
                val[7] ^ cookie_bytes[3],
            );
            if x_port > 0 {
                return Some(SocketAddr::V4(SocketAddrV4::new(ip, x_port)));
            }
        } else if attr_type == STUN_ATTR_MAPPED_ADDRESS && val.len() >= 8 && val[1] == 0x01 {
            let port = u16::from_be_bytes([val[2], val[3]]);
            let ip = Ipv4Addr::new(val[4], val[5], val[6], val[7]);
            if port > 0 && mapped_fallback.is_none() {
                mapped_fallback = Some(SocketAddr::V4(SocketAddrV4::new(ip, port)));
            }
        }
        let padded = (attr_len + 3) & !3;
        offset = val_start + padded;
    }
    mapped_fallback
}

pub async fn discover_stun_candidates(
    socket: &UdpSocket,
    stun_urls: &[String],
    timeout_ms: u64,
) -> Vec<PortForwardCandidate> {
    let mut discovered = Vec::new();
    let probe_ms = if timeout_ms > 0 {
        timeout_ms
    } else {
        STUN_PROBE_TIMEOUT_MS
    };
    for url in stun_urls {
        let Some(parsed) = parse_stun_url(url) else {
            continue;
        };
        let Ok(mut addrs) = lookup_host((parsed.host.as_str(), parsed.port)).await else {
            continue;
        };
        let Some(target_addr) = addrs.find(|a| a.is_ipv4()) else {
            continue;
        };
        let mut tx_id = [0u8; 12];
        fill_random(&mut tx_id);
        let req = build_stun_binding_request(&tx_id);
        if socket.send_to(&req, target_addr).await.is_err() {
            continue;
        }
        let deadline = tokio::time::Instant::now() + Duration::from_millis(probe_ms);
        let mut buf = [0u8; 1500];
        loop {
            let now = tokio::time::Instant::now();
            if now >= deadline {
                break;
            }
            let wait = deadline - now;
            match tokio::time::timeout(wait, socket.recv_from(&mut buf)).await {
                Ok(Ok((n, _from))) => {
                    if let Some(SocketAddr::V4(v4)) = parse_stun_binding_response(&buf[..n], &tx_id) {
                        discovered.push(PortForwardCandidate {
                            host: v4.ip().to_string(),
                            port: v4.port(),
                            transport: "udp".to_string(),
                            kind: "srflx".to_string(),
                        });
                        break;
                    }
                }
                _ => break,
            }
        }
    }
    deduplicate_candidates(discovered, MAX_CANDIDATES)
}

fn role_byte(role: PortForwardRole) -> u8 {
    match role {
        PortForwardRole::Listen => b'L',
        PortForwardRole::Target => b'T',
    }
}

fn encode_punch_req(
    admission_key: &[u8; 32],
    role: PortForwardRole,
    nonce: &[u8; 16],
    ts_ms: u64,
) -> Vec<u8> {
    let mut pkt = Vec::with_capacity(43);
    pkt.push(UDP_P2P_MAGIC);
    pkt.push(UDP_PKT_PUNCH_REQ);
    pkt.push(role_byte(role));
    pkt.extend_from_slice(nonce);
    pkt.extend_from_slice(&ts_ms.to_be_bytes());
    let mac = compute_hmac16(admission_key, &pkt);
    pkt.extend_from_slice(&mac);
    pkt
}

fn encode_punch_ack(
    admission_key: &[u8; 32],
    role: PortForwardRole,
    peer_nonce: &[u8; 16],
    own_nonce: &[u8; 16],
) -> Vec<u8> {
    let mut pkt = Vec::with_capacity(51);
    pkt.push(UDP_P2P_MAGIC);
    pkt.push(UDP_PKT_PUNCH_ACK);
    pkt.push(role_byte(role));
    pkt.extend_from_slice(peer_nonce);
    pkt.extend_from_slice(own_nonce);
    let mac = compute_hmac16(admission_key, &pkt);
    pkt.extend_from_slice(&mac);
    pkt
}

#[derive(Debug)]
enum ParsedPunchPacket {
    Req { nonce: [u8; 16] },
    Ack { peer_nonce: [u8; 16] },
}

fn decode_punch_packet(
    pkt: &[u8],
    admission_key: &[u8; 32],
    expected_peer_role: PortForwardRole,
) -> Option<ParsedPunchPacket> {
    if pkt.len() < 3 || pkt[0] != UDP_P2P_MAGIC || pkt[2] != role_byte(expected_peer_role) {
        return None;
    }
    match pkt[1] {
        UDP_PKT_PUNCH_REQ if pkt.len() == 43 => {
            let mac = compute_hmac16(admission_key, &pkt[..27]);
            if !constant_time_bytes_eq(&mac, &pkt[27..43]) {
                return None;
            }
            let ts = u64::from_be_bytes(pkt[19..27].try_into().ok()?);
            let now = now_epoch_ms();
            if now.abs_diff(ts) > 60_000 {
                return None;
            }
            let nonce: [u8; 16] = pkt[3..19].try_into().ok()?;
            Some(ParsedPunchPacket::Req { nonce })
        }
        UDP_PKT_PUNCH_ACK if pkt.len() == 51 => {
            let mac = compute_hmac16(admission_key, &pkt[..35]);
            if !constant_time_bytes_eq(&mac, &pkt[35..51]) {
                return None;
            }
            let peer_nonce: [u8; 16] = pkt[3..19].try_into().ok()?;
            Some(ParsedPunchPacket::Ack { peer_nonce })
        }
        _ => None,
    }
}

pub async fn run_udp_hole_punch(
    socket: &Arc<UdpSocket>,
    tunnel_id: &str,
    role: PortForwardRole,
    admission_key: [u8; 32],
    arq_keys: Option<&E2eTransportKeys>,
    candidates: Vec<PortForwardCandidate>,
    timeout_ms: u64,
    mut cancel_rx: tokio::sync::watch::Receiver<bool>,
) -> Option<(SocketAddr, Vec<Vec<u8>>)> {
    let mut targets: Vec<SocketAddr> = Vec::new();
    let mut seen = HashSet::new();
    let mut has_private_candidate = false;
    for c in candidates {
        if c.transport != "udp" {
            continue;
        }
        if is_private_routable_ipv4(&c.host) {
            has_private_candidate = true;
        }
        if let Ok(ip) = c.host.parse::<IpAddr>() {
            let sa = SocketAddr::new(ip, c.port);
            if seen.insert(sa) {
                targets.push(sa);
            }
        }
    }
    if targets.is_empty() {
        return None;
    }

    let expected_peer_role = role.peer();
    let mut own_nonce = [0u8; 16];
    fill_random(&mut own_nonce);
    let mut buffered_arq: Vec<Vec<u8>> = Vec::new();

    let total_ms = if timeout_ms > 0 {
        timeout_ms
    } else {
        UDP_PUNCH_TIMEOUT_MS
    };
    let deadline = tokio::time::Instant::now() + Duration::from_millis(total_ms);
    let mut retry_tick = tokio::time::interval(Duration::from_millis(UDP_PUNCH_INTERVAL_MS));
    let mut buf = [0u8; 2048];
    let mut sent_ack = false;
    let mut received_ack = false;
    let mut ack_addr: Option<SocketAddr> = None;
    let mut confirmed_addr: Option<SocketAddr> = None;
    let mut lan_pref_deadline: Option<tokio::time::Instant> = None;

    loop {
        if *cancel_rx.borrow() {
            return None;
        }
        let now = tokio::time::Instant::now();
        if let Some(lan_dl) = lan_pref_deadline {
            if now >= lan_dl {
                return confirmed_addr.map(|a| (a, buffered_arq));
            }
        }
        if now >= deadline {
            return confirmed_addr.map(|a| (a, buffered_arq));
        }
        let next_wait = lan_pref_deadline.unwrap_or(deadline).min(deadline) - now;

        tokio::select! {
            _ = cancel_rx.changed() => return None,
            _ = tokio::time::sleep(next_wait) => {
                if let Some(a) = confirmed_addr {
                    return Some((a, buffered_arq));
                }
                return None;
            }
            _ = retry_tick.tick() => {
                let req = encode_punch_req(&admission_key, role, &own_nonce, now_epoch_ms());
                for addr in &targets {
                    let _ = socket.send_to(&req, *addr).await;
                }
            }
            res = socket.recv_from(&mut buf) => {
                let Ok((n, from)) = res else {
                    continue;
                };
                let pkt = &buf[..n];
                if let Some(parsed) = decode_punch_packet(pkt, &admission_key, expected_peer_role) {
                    if !targets.contains(&from) {
                        targets.push(from);
                    }
                    match parsed {
                        ParsedPunchPacket::Req { nonce } => {
                            let ack = encode_punch_ack(&admission_key, role, &nonce, &own_nonce);
                            let _ = socket.send_to(&ack, from).await;
                            sent_ack = true;
                            if received_ack {
                                let chosen = ack_addr.unwrap_or(from);
                                let ip_str = chosen.ip().to_string();
                                if is_private_routable_ipv4(&ip_str) || !has_private_candidate {
                                    return Some((chosen, buffered_arq));
                                }
                                confirmed_addr.get_or_insert(chosen);
                                if lan_pref_deadline.is_none() {
                                    lan_pref_deadline = Some(tokio::time::Instant::now() + Duration::from_millis(40));
                                }
                            }
                        }
                        ParsedPunchPacket::Ack { peer_nonce } => {
                            if peer_nonce == own_nonce {
                                received_ack = true;
                                ack_addr = Some(from);
                                if sent_ack {
                                    let ip_str = from.ip().to_string();
                                    if is_private_routable_ipv4(&ip_str) || !has_private_candidate {
                                        return Some((from, buffered_arq));
                                    }
                                    confirmed_addr.get_or_insert(from);
                                    if lan_pref_deadline.is_none() {
                                        lan_pref_deadline = Some(tokio::time::Instant::now() + Duration::from_millis(40));
                                    }
                                }
                            }
                        }
                    }
                } else if let Some(keys) = arq_keys {
                    if ReliableUdpTransport::try_decrypt_initial_arq_packet(tunnel_id, role, keys, pkt) {
                        buffered_arq.push(pkt.to_vec());
                        return Some((from, buffered_arq));
                    }
                }
            }
        }
    }
}

struct SentPacket {
    seq: u32,
    chunk: Vec<u8>,
    last_sent_at: Instant,
    retransmits: u32,
    rto_ms: u64,
}

struct ArqState {
    next_send_seq: u32,
    recv_base: u32,
    recv_ooo: BTreeMap<u32, Vec<u8>>,
    unacked: BTreeMap<u32, SentPacket>,
    send_queue: VecDeque<Vec<u8>>,
    ack_dirty: bool,
    last_rx_at: Instant,
    srtt_ms: f64,
    rttvar_ms: f64,
    rto_ms: u64,
    replay: CounterReplayWindow,
    mux_acc: MuxAccumulator,
    paused: bool,
}

impl ArqState {
    fn new() -> Self {
        Self {
            next_send_seq: 0,
            recv_base: 0,
            recv_ooo: BTreeMap::new(),
            unacked: BTreeMap::new(),
            send_queue: VecDeque::new(),
            ack_dirty: false,
            last_rx_at: Instant::now(),
            srtt_ms: ARQ_INITIAL_RTO_MS as f64,
            rttvar_ms: (ARQ_INITIAL_RTO_MS / 2) as f64,
            rto_ms: ARQ_INITIAL_RTO_MS,
            replay: CounterReplayWindow::default(),
            mux_acc: MuxAccumulator::default(),
            paused: false,
        }
    }

    fn ack_seq(&self) -> u32 {
        self.recv_base
    }

    fn sack_mask(&self) -> u32 {
        let mut mask = 0u32;
        for i in 0..32u32 {
            if self.recv_ooo.contains_key(&self.recv_base.wrapping_add(1 + i)) {
                mask |= 1u32 << i;
            }
        }
        mask
    }

    fn update_rtt(&mut self, sample_ms: u64) {
        let r = sample_ms as f64;
        self.rttvar_ms = 0.75 * self.rttvar_ms + 0.25 * (self.srtt_ms - r).abs();
        self.srtt_ms = 0.875 * self.srtt_ms + 0.125 * r;
        let calc = (self.srtt_ms + 4.0 * self.rttvar_ms.max(10.0)).round() as u64;
        self.rto_ms = calc.clamp(ARQ_MIN_RTO_MS, ARQ_MAX_RTO_MS);
    }
}

pub struct ReliableUdpTransport {
    tunnel_id: String,
    role: PortForwardRole,
    keys: E2eTransportKeys,
    socket: Arc<UdpSocket>,
    remote_addr: Mutex<SocketAddr>,
    tx_counter: AtomicU64,
    closed: AtomicBool,
    state: Mutex<ArqState>,
    flush_notify: tokio::sync::Notify,
    abort_tx: tokio::sync::watch::Sender<bool>,
    on_frames: Mutex<Option<FrameHandler>>,
    on_close: Mutex<Option<CloseHandler>>,
    on_drain: Mutex<Option<DrainHandler>>,
}

impl ReliableUdpTransport {
    pub fn try_decrypt_initial_arq_packet(
        tunnel_id: &str,
        role: PortForwardRole,
        keys: &E2eTransportKeys,
        raw: &[u8],
    ) -> bool {
        if raw.len() <= 10 + 16 || raw[0] != UDP_P2P_MAGIC {
            return false;
        }
        let pkt_type = raw[1];
        if !(UDP_PKT_ARQ_DATA..=UDP_PKT_ARQ_PING).contains(&pkt_type) {
            return false;
        }
        let counter = u64::from_be_bytes(raw[2..10].try_into().unwrap());
        if counter == 0 {
            return false;
        }
        let (dir_tag, key) = match role {
            PortForwardRole::Listen => (UDP_DIR_T2L, &keys.target_to_listen_key),
            PortForwardRole::Target => (UDP_DIR_L2T, &keys.listen_to_target_key),
        };
        let aad = format!("{}:{}:{}", tunnel_id, pkt_type, counter);
        decrypt_aes_gcm(key, dir_tag, counter, aad.as_bytes(), &raw[10..]).is_some()
    }

    pub fn new(
        tunnel_id: String,
        role: PortForwardRole,
        keys: E2eTransportKeys,
        socket: Arc<UdpSocket>,
        remote_addr: SocketAddr,
        on_frames: FrameHandler,
        on_close: CloseHandler,
        on_drain: DrainHandler,
    ) -> Arc<Self> {
        let (abort_tx, abort_rx) = tokio::sync::watch::channel(false);
        let me = Arc::new(Self {
            tunnel_id,
            role,
            keys,
            socket,
            remote_addr: Mutex::new(remote_addr),
            tx_counter: AtomicU64::new(1),
            closed: AtomicBool::new(false),
            state: Mutex::new(ArqState::new()),
            flush_notify: tokio::sync::Notify::new(),
            abort_tx,
            on_frames: Mutex::new(Some(on_frames)),
            on_close: Mutex::new(Some(on_close)),
            on_drain: Mutex::new(Some(on_drain)),
        });

        me.spawn_loops(abort_rx);
        me
    }

    pub fn check_dead_link_or_ping(&self, dead_link_timeout_ms: u64) -> bool {
        let (dead, ack_seq, sack_mask) = {
            let st = self.state.lock().unwrap();
            let dead = Instant::now().duration_since(st.last_rx_at).as_millis() as u64
                >= dead_link_timeout_ms;
            (dead, st.ack_seq(), st.sack_mask())
        };
        if dead {
            self.close("udp_dead_link");
            return true;
        }
        let mut inner = Vec::with_capacity(16);
        inner.extend_from_slice(&ack_seq.to_be_bytes());
        inner.extend_from_slice(&sack_mask.to_be_bytes());
        inner.extend_from_slice(&now_epoch_ms().to_be_bytes());
        self.send_arq_packet(UDP_PKT_ARQ_PING, &inner);
        false
    }

    pub fn deliver_initial_packets(self: &Arc<Self>, initial_packets: Vec<Vec<u8>>) {
        for pkt in initial_packets {
            if let Some(reason) = self.process_inbound_datagram(&pkt, None) {
                self.close(reason);
                return;
            }
        }
    }

    fn send_arq_packet(&self, pkt_type: u8, inner: &[u8]) {
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        let counter = self.tx_counter.fetch_add(1, Ordering::AcqRel);
        let (dir_tag, key) = match self.role {
            PortForwardRole::Listen => (UDP_DIR_L2T, &self.keys.listen_to_target_key),
            PortForwardRole::Target => (UDP_DIR_T2L, &self.keys.target_to_listen_key),
        };
        let aad = format!("{}:{}:{}", self.tunnel_id, pkt_type, counter);
        let Ok(encrypted) = encrypt_aes_gcm(key, dir_tag, counter, aad.as_bytes(), inner) else {
            return;
        };
        let mut out = Vec::with_capacity(10 + encrypted.len());
        out.push(UDP_P2P_MAGIC);
        out.push(pkt_type);
        out.extend_from_slice(&counter.to_be_bytes());
        out.extend_from_slice(&encrypted);
        let addr = *self.remote_addr.lock().unwrap();
        let sock = Arc::clone(&self.socket);
        tokio::spawn(async move {
            let _ = sock.send_to(&out, addr).await;
        });
    }

    fn flush_send_window(&self) {
        let mut to_send: Vec<(u32, u32, u32, Vec<u8>)> = Vec::new();
        let mut fire_drain = false;
        {
            let mut st = self.state.lock().unwrap();
            let ack_seq = st.ack_seq();
            let sack_mask = st.sack_mask();
            while st.unacked.len() < SEND_WINDOW_PKTS {
                let Some(chunk) = st.send_queue.pop_front() else {
                    break;
                };
                let seq = st.next_send_seq;
                st.next_send_seq += 1;
                let rto_ms = st.rto_ms;
                st.unacked.insert(
                    seq,
                    SentPacket {
                        seq,
                        chunk: chunk.clone(),
                        last_sent_at: Instant::now(),
                        retransmits: 0,
                        rto_ms,
                    },
                );
                to_send.push((seq, ack_seq, sack_mask, chunk));
            }
            if st.paused && st.send_queue.is_empty() && st.unacked.len() < SEND_WINDOW_PKTS {
                st.paused = false;
                fire_drain = true;
            }
        }
        for (seq, ack_seq, sack_mask, chunk) in to_send {
            self.send_data_datagram(seq, ack_seq, sack_mask, &chunk);
        }
        if fire_drain {
            let cb = self.on_drain.lock().unwrap().as_ref().cloned();
            if let Some(cb) = cb {
                cb();
            }
        }
    }

    fn send_data_datagram(&self, seq: u32, ack_seq: u32, sack_mask: u32, chunk: &[u8]) {
        let mut inner = Vec::with_capacity(12 + chunk.len());
        inner.extend_from_slice(&seq.to_be_bytes());
        inner.extend_from_slice(&ack_seq.to_be_bytes());
        inner.extend_from_slice(&sack_mask.to_be_bytes());
        inner.extend_from_slice(chunk);
        self.send_arq_packet(UDP_PKT_ARQ_DATA, &inner);
    }

    fn send_ack_datagram(&self, ack_seq: u32, sack_mask: u32) {
        let mut inner = Vec::with_capacity(10);
        inner.extend_from_slice(&ack_seq.to_be_bytes());
        inner.extend_from_slice(&sack_mask.to_be_bytes());
        inner.extend_from_slice(&(RECV_WINDOW_PKTS as u16).to_be_bytes());
        self.send_arq_packet(UDP_PKT_ARQ_ACK, &inner);
    }

    fn apply_ack(&self, ack_seq: u32, sack_mask: u32) -> bool {
        let mut st = self.state.lock().unwrap();
        let now = Instant::now();
        let keys_to_ack: Vec<u32> = st
            .unacked
            .keys()
            .copied()
            .filter(|&seq| {
                let rel = seq.wrapping_sub(ack_seq) as i32;
                if rel < 0 {
                    return true;
                }
                let diff = rel as u32;
                (1..=32).contains(&diff) && ((sack_mask >> (diff - 1)) & 1) == 1
            })
            .collect();
        for seq in keys_to_ack {
            if let Some(pkt) = st.unacked.remove(&seq) {
                if pkt.retransmits == 0 {
                    st.update_rtt(now.duration_since(pkt.last_sent_at).as_millis() as u64);
                }
            }
        }
        if st.paused && st.unacked.len() + st.send_queue.len() < SEND_WINDOW_PKTS {
            st.paused = false;
            return true;
        }
        false
    }

    fn process_inbound_datagram(&self, pkt: &[u8], from: Option<SocketAddr>) -> Option<&'static str> {
        if pkt.len() <= 10 + 16 || pkt[0] != UDP_P2P_MAGIC {
            return None;
        }
        let pkt_type = pkt[1];
        if !(UDP_PKT_ARQ_DATA..=UDP_PKT_ARQ_CLOSE).contains(&pkt_type) {
            return None;
        }
        let counter = u64::from_be_bytes(pkt[2..10].try_into().ok()?);
        {
            let st = self.state.lock().unwrap();
            if !st.replay.accept(counter) {
                return None;
            }
        }
        let (dir_tag, key) = match self.role {
            PortForwardRole::Listen => (UDP_DIR_T2L, &self.keys.target_to_listen_key),
            PortForwardRole::Target => (UDP_DIR_L2T, &self.keys.listen_to_target_key),
        };
        let aad = format!("{}:{}:{}", self.tunnel_id, pkt_type, counter);
        let plain = decrypt_aes_gcm(key, dir_tag, counter, aad.as_bytes(), &pkt[10..])?;

        let mut decoded_frames = Vec::new();
        let mut drained = false;
        let mut immediate_ack: Option<(u32, u32)> = None;
        let mut close_reason: Option<&'static str> = None;

        {
            let mut st = self.state.lock().unwrap();
            if !st.replay.accept(counter) {
                return None;
            }
            st.replay.mark_seen(counter);
            st.last_rx_at = Instant::now();
            if let Some(addr) = from {
                *self.remote_addr.lock().unwrap() = addr;
            }
            match pkt_type {
                UDP_PKT_ARQ_DATA => {
                    if plain.len() < 12 {
                        return None;
                    }
                    let seq = u32::from_be_bytes(plain[0..4].try_into().unwrap());
                    let ack_seq = u32::from_be_bytes(plain[4..8].try_into().unwrap());
                    let sack_mask = u32::from_be_bytes(plain[8..12].try_into().unwrap());
                    let chunk = plain[12..].to_vec();

                    drop(st);
                    drained = self.apply_ack(ack_seq, sack_mask);
                    st = self.state.lock().unwrap();

                    let rel = seq.wrapping_sub(st.recv_base) as i32;
                    if rel < 0 || rel >= RECV_WINDOW_PKTS as i32 {
                        immediate_ack = Some((st.ack_seq(), st.sack_mask()));
                    } else if seq == st.recv_base {
                        if let Ok(mut frames) = st.mux_acc.push(&chunk) {
                            decoded_frames.append(&mut frames);
                        } else {
                            close_reason = Some("udp_mux_parse_error");
                        }
                        if close_reason.is_none() {
                            st.recv_base = st.recv_base.wrapping_add(1);
                            loop {
                                let next_seq = st.recv_base;
                                let Some(next_chunk) = st.recv_ooo.remove(&next_seq) else {
                                    break;
                                };
                                if let Ok(mut frames) = st.mux_acc.push(&next_chunk) {
                                    decoded_frames.append(&mut frames);
                                } else {
                                    close_reason = Some("udp_mux_parse_error");
                                    break;
                                }
                                st.recv_base = st.recv_base.wrapping_add(1);
                            }
                        }
                        if (st.recv_base % 4) == 0 {
                            st.ack_dirty = false;
                            immediate_ack = Some((st.ack_seq(), st.sack_mask()));
                        } else {
                            st.ack_dirty = true;
                        }
                    } else {
                        st.recv_ooo.entry(seq).or_insert(chunk);
                        st.ack_dirty = false;
                        immediate_ack = Some((st.ack_seq(), st.sack_mask()));
                    }
                }
                UDP_PKT_ARQ_ACK => {
                    if plain.len() < 10 {
                        return None;
                    }
                    let ack_seq = u32::from_be_bytes(plain[0..4].try_into().unwrap());
                    let sack_mask = u32::from_be_bytes(plain[4..8].try_into().unwrap());
                    drop(st);
                    drained = self.apply_ack(ack_seq, sack_mask);
                }
                UDP_PKT_ARQ_PING => {
                    if plain.len() < 16 {
                        return None;
                    }
                    let ack_seq = u32::from_be_bytes(plain[0..4].try_into().unwrap());
                    let sack_mask = u32::from_be_bytes(plain[4..8].try_into().unwrap());
                    drop(st);
                    drained = self.apply_ack(ack_seq, sack_mask);
                    let st2 = self.state.lock().unwrap();
                    immediate_ack = Some((st2.ack_seq(), st2.sack_mask()));
                }
                UDP_PKT_ARQ_CLOSE => {
                    close_reason = Some("udp_peer_closed");
                }
                _ => {}
            }
        }

        if let Some((ack_seq, sack_mask)) = immediate_ack {
            self.send_ack_datagram(ack_seq, sack_mask);
        }
        if !decoded_frames.is_empty() {
            let cb = self.on_frames.lock().unwrap().as_ref().cloned();
            if let Some(cb) = cb {
                cb(decoded_frames);
            }
        }
        self.flush_send_window();
        if drained {
            let cb = self.on_drain.lock().unwrap().as_ref().cloned();
            if let Some(cb) = cb {
                cb();
            }
        }
        close_reason
    }

    fn spawn_loops(self: &Arc<Self>, mut abort_rx: tokio::sync::watch::Receiver<bool>) {
        let me_rx = Arc::clone(self);
        let mut abort_recv = abort_rx.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            loop {
                let res = tokio::select! {
                    r = me_rx.socket.recv_from(&mut buf) => r,
                    _ = abort_recv.changed() => break,
                };
                let Ok((n, from)) = res else {
                    break;
                };
                if let Some(reason) = me_rx.process_inbound_datagram(&buf[..n], Some(from)) {
                    me_rx.close(reason);
                    break;
                }
            }
        });

        let me_tx = Arc::clone(self);
        tokio::spawn(async move {
            let mut ack_tick = tokio::time::interval(Duration::from_millis(ARQ_ACK_DELAY_MS));
            let mut rto_tick = tokio::time::interval(Duration::from_millis(ARQ_MIN_RTO_MS / 2));
            let mut ka_tick = tokio::time::interval(Duration::from_millis(UDP_HEARTBEAT_INTERVAL_MS));
            loop {
                tokio::select! {
                    _ = abort_rx.changed() => break,
                    _ = me_tx.flush_notify.notified() => {
                        me_tx.flush_send_window();
                    }
                    _ = ack_tick.tick() => {
                        let ack_opt = {
                            let mut st = me_tx.state.lock().unwrap();
                            if st.ack_dirty {
                                st.ack_dirty = false;
                                Some((st.ack_seq(), st.sack_mask()))
                            } else {
                                None
                            }
                        };
                        if let Some((ack_seq, sack_mask)) = ack_opt {
                            me_tx.send_ack_datagram(ack_seq, sack_mask);
                        }
                    }
                    _ = rto_tick.tick() => {
                        let mut expired = false;
                        let mut retransmit_list: Vec<(u32, u32, u32, Vec<u8>)> = Vec::new();
                        {
                            let mut st = me_tx.state.lock().unwrap();
                            let ack_seq = st.ack_seq();
                            let sack_mask = st.sack_mask();
                            let now = Instant::now();
                            for pkt in st.unacked.values_mut() {
                                if now.duration_since(pkt.last_sent_at).as_millis() as u64 >= pkt.rto_ms {
                                    if pkt.retransmits >= ARQ_MAX_RETRANSMITS {
                                        expired = true;
                                        break;
                                    }
                                    pkt.retransmits += 1;
                                    pkt.last_sent_at = now;
                                    pkt.rto_ms = (pkt.rto_ms * 2).min(ARQ_MAX_RTO_MS);
                                    retransmit_list.push((pkt.seq, ack_seq, sack_mask, pkt.chunk.clone()));
                                }
                            }
                        }
                        if expired {
                            me_tx.close("udp_max_retransmits");
                            break;
                        }
                        for (seq, ack_seq, sack_mask, chunk) in retransmit_list {
                            me_tx.send_data_datagram(seq, ack_seq, sack_mask, &chunk);
                        }
                    }
                    _ = ka_tick.tick() => {
                        if me_tx.check_dead_link_or_ping(UDP_DEAD_LINK_TIMEOUT_MS) {
                            break;
                        }
                    }
                }
            }
        });
    }
}

impl PortForwardCarrier for ReliableUdpTransport {
    fn mode(&self) -> PortForwardTransport {
        PortForwardTransport::DirectUdpP2p
    }

    fn send_mux_frame(&self, frame: Vec<u8>) -> bool {
        if self.closed.load(Ordering::Acquire) {
            return false;
        }
        {
            let mut st = self.state.lock().unwrap();
            for chunk in frame.chunks(MAX_UDP_CHUNK_BYTES) {
                st.send_queue.push_back(chunk.to_vec());
            }
            if frame.is_empty() {
                st.send_queue.push_back(Vec::new());
            }
            if st.unacked.len() + st.send_queue.len() >= SEND_WINDOW_PKTS {
                st.paused = true;
            }
        }
        self.flush_send_window();
        self.flush_notify.notify_one();
        self.is_writable()
    }

    fn is_writable(&self) -> bool {
        if self.closed.load(Ordering::Acquire) {
            return false;
        }
        let st = self.state.lock().unwrap();
        !st.paused && st.unacked.len() + st.send_queue.len() < SEND_WINDOW_PKTS
    }

    fn close(&self, reason: &str) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        let (ack_seq, sack_mask) = {
            let st = self.state.lock().unwrap();
            (st.ack_seq(), st.sack_mask())
        };
        let counter = self.tx_counter.fetch_add(1, Ordering::AcqRel);
        let (dir_tag, key) = match self.role {
            PortForwardRole::Listen => (UDP_DIR_L2T, &self.keys.listen_to_target_key),
            PortForwardRole::Target => (UDP_DIR_T2L, &self.keys.target_to_listen_key),
        };
        let aad = format!("{}:{}:{}", self.tunnel_id, UDP_PKT_ARQ_CLOSE, counter);
        let mut inner = Vec::with_capacity(16);
        inner.extend_from_slice(&ack_seq.to_be_bytes());
        inner.extend_from_slice(&sack_mask.to_be_bytes());
        inner.extend_from_slice(&now_epoch_ms().to_be_bytes());
        if let Ok(encrypted) = encrypt_aes_gcm(key, dir_tag, counter, aad.as_bytes(), &inner) {
            let mut out = Vec::with_capacity(10 + encrypted.len());
            out.push(UDP_P2P_MAGIC);
            out.push(UDP_PKT_ARQ_CLOSE);
            out.extend_from_slice(&counter.to_be_bytes());
            out.extend_from_slice(&encrypted);
            let sock = Arc::clone(&self.socket);
            let addr = *self.remote_addr.lock().unwrap();
            tokio::spawn(async move {
                let _ = sock.send_to(&out, addr).await;
            });
        }

        let _ = self.abort_tx.send(true);
        let cb = self.on_close.lock().unwrap().take();
        if let Some(cb) = cb {
            cb(reason);
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TcpHelloMsg {
    kind: String,
    tunnel_id: String,
    role: PortForwardRole,
    nonce: String,
    proof: String,
}

async fn read_bounded_line(
    stream: &mut TcpStream,
    max_bytes: usize,
) -> Result<(String, Vec<u8>), &'static str> {
    let mut buf = Vec::with_capacity(256);
    let mut tmp = [0u8; 512];
    loop {
        let n = stream.read(&mut tmp).await.map_err(|_| "tcp_read_failed")?;
        if n == 0 {
            return Err("tcp_eof_during_handshake");
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(nl_pos) = buf.iter().position(|&b| b == b'\n') {
            if nl_pos > max_bytes {
                return Err("tcp_handshake_line_too_long");
            }
            let line = String::from_utf8(buf[..nl_pos].to_vec())
                .map_err(|_| "tcp_handshake_invalid_utf8")?;
            let leftover = buf[nl_pos + 1..].to_vec();
            return Ok((line, leftover));
        }
        if buf.len() > max_bytes {
            return Err("tcp_handshake_line_too_long");
        }
    }
}

pub struct AuthenticatedTcpSocket {
    pub stream: TcpStream,
    pub transport_keys: E2eTransportKeys,
    pub send_key: [u8; 32],
    pub recv_key: [u8; 32],
    pub send_dir_tag: u32,
    pub recv_dir_tag: u32,
    pub initial_bytes: Vec<u8>,
}

pub struct TcpAuthParams<'a> {
    pub tunnel_id: &'a str,
    pub role: PortForwardRole,
    pub self_server_id: &'a str,
    pub peer_server_id: &'a str,
    pub capability: &'a str,
    pub admission_key: &'a [u8; 32],
    pub ecdh_secret: &'a [u8; 32],
    pub listen_public_key: &'a str,
    pub target_public_key: &'a str,
    #[allow(dead_code)]
    pub listen_identity_public_key: &'a str,
    #[allow(dead_code)]
    pub target_identity_public_key: &'a str,
    pub is_initiator: bool,
    pub handshake_ms: u64,
}

pub async fn authenticate_tcp_socket(
    mut stream: TcpStream,
    params: TcpAuthParams<'_>,
) -> Result<AuthenticatedTcpSocket, &'static str> {
    let _ = stream.set_nodelay(true);
    let expected_peer_role = params.role.peer();

    let res = tokio::time::timeout(Duration::from_millis(params.handshake_ms), async {
        let mut r1 = [0u8; 16];
        fill_random(&mut r1);
        let nonce_local = hex::encode(r1);
        if params.is_initiator {
            let proof1 = hmac_sha256_b64url(
                params.admission_key,
                &format!(
                    "pf-tcp-hello1:{}:{}:{}:{}:{}",
                    params.tunnel_id,
                    params.role.as_str(),
                    params.self_server_id,
                    params.peer_server_id,
                    nonce_local
                ),
            );
            let hello1 = json!({
                "kind": "hello1",
                "tunnelId": params.tunnel_id,
                "role": params.role.as_str(),
                "nonce": nonce_local,
                "proof": proof1,
            });
            let mut line = hello1.to_string();
            line.push('\n');
            stream
                .write_all(line.as_bytes())
                .await
                .map_err(|_| "tcp_write_failed")?;
            let (line2, leftover) =
                read_bounded_line(&mut stream, HANDSHAKE_LINE_MAX_BYTES).await?;
            let msg2: TcpHelloMsg =
                serde_json::from_str(line2.trim()).map_err(|_| "tcp_auth_failed")?;
            if msg2.kind != "hello2"
                || msg2.tunnel_id != params.tunnel_id
                || msg2.role != expected_peer_role
                || msg2.nonce.is_empty()
            {
                return Err("tcp_auth_failed");
            }
            let expected_proof2 = hmac_sha256_b64url(
                params.admission_key,
                &format!(
                    "pf-tcp-hello2:{}:{}:{}:{}:{}:{}",
                    params.tunnel_id,
                    expected_peer_role.as_str(),
                    params.peer_server_id,
                    params.self_server_id,
                    nonce_local,
                    msg2.nonce
                ),
            );
            if !constant_time_str_eq(&expected_proof2, &msg2.proof) {
                return Err("tcp_auth_failed");
            }
            Ok((nonce_local, msg2.nonce, leftover))
        } else {
            let (line1, leftover) =
                read_bounded_line(&mut stream, HANDSHAKE_LINE_MAX_BYTES).await?;
            let msg1: TcpHelloMsg =
                serde_json::from_str(line1.trim()).map_err(|_| "tcp_auth_failed")?;
            if msg1.kind != "hello1"
                || msg1.tunnel_id != params.tunnel_id
                || msg1.role != expected_peer_role
                || msg1.nonce.is_empty()
            {
                return Err("tcp_auth_failed");
            }
            let expected_proof1 = hmac_sha256_b64url(
                params.admission_key,
                &format!(
                    "pf-tcp-hello1:{}:{}:{}:{}:{}",
                    params.tunnel_id,
                    expected_peer_role.as_str(),
                    params.peer_server_id,
                    params.self_server_id,
                    msg1.nonce
                ),
            );
            if !constant_time_str_eq(&expected_proof1, &msg1.proof) {
                return Err("tcp_auth_failed");
            }
            let proof2 = hmac_sha256_b64url(
                params.admission_key,
                &format!(
                    "pf-tcp-hello2:{}:{}:{}:{}:{}:{}",
                    params.tunnel_id,
                    params.role.as_str(),
                    params.self_server_id,
                    params.peer_server_id,
                    msg1.nonce,
                    nonce_local
                ),
            );
            let hello2 = json!({
                "kind": "hello2",
                "tunnelId": params.tunnel_id,
                "role": params.role.as_str(),
                "nonce": nonce_local,
                "proof": proof2,
            });
            let mut line = hello2.to_string();
            line.push('\n');
            stream
                .write_all(line.as_bytes())
                .await
                .map_err(|_| "tcp_write_failed")?;
            Ok((msg1.nonce, nonce_local, leftover))
        }
    })
    .await
    .map_err(|_| "tcp_handshake_timeout")??;

    let (nonce1, nonce2, initial_bytes) = res;
    let session_salt = format!("{}:{}", nonce1, nonce2);
    let (listen_server_id, target_server_id) = match params.role {
        PortForwardRole::Listen => (params.self_server_id, params.peer_server_id),
        PortForwardRole::Target => (params.peer_server_id, params.self_server_id),
    };
    let ctx = E2eIdentityContext {
        tunnel_id: params.tunnel_id.to_string(),
        listen_server_id: listen_server_id.to_string(),
        target_server_id: target_server_id.to_string(),
        listen_public_key: params.listen_public_key.to_string(),
        target_public_key: params.target_public_key.to_string(),
        listen_identity_public_key: String::new(),
        target_identity_public_key: String::new(),
        transport_mode: PortForwardTransport::DirectTcp,
    };
    let transport_keys =
        derive_e2e_transport_keys(params.ecdh_secret, params.capability, &ctx, &session_salt)?;
    let (send_key, recv_key, send_dir_tag, recv_dir_tag) = match params.role {
        PortForwardRole::Listen => (
            mix_tcp_socket_key(&transport_keys.listen_to_target_key, &session_salt, "l2t")?,
            mix_tcp_socket_key(&transport_keys.target_to_listen_key, &session_salt, "t2l")?,
            TCP_DIR_L2T,
            TCP_DIR_T2L,
        ),
        PortForwardRole::Target => (
            mix_tcp_socket_key(&transport_keys.target_to_listen_key, &session_salt, "t2l")?,
            mix_tcp_socket_key(&transport_keys.listen_to_target_key, &session_salt, "l2t")?,
            TCP_DIR_T2L,
            TCP_DIR_L2T,
        ),
    };

    Ok(AuthenticatedTcpSocket {
        stream,
        transport_keys,
        send_key,
        recv_key,
        send_dir_tag,
        recv_dir_tag,
        initial_bytes,
    })
}

pub struct DirectTcpTransport {
    tunnel_id: String,
    role: PortForwardRole,
    send_key: [u8; 32],
    recv_key: [u8; 32],
    send_dir_tag: u32,
    recv_dir_tag: u32,
    tx_counter: Mutex<u64>,
    closed: AtomicBool,
    chosen_confirmed: AtomicBool,
    queued_bytes: Arc<AtomicUsize>,
    write_paused: AtomicBool,
    write_tx: mpsc::UnboundedSender<Vec<u8>>,
    abort_tx: tokio::sync::watch::Sender<bool>,
    pending_reader: Mutex<Option<(OwnedReadHalf, Vec<u8>)>>,
    on_frames: Mutex<Option<FrameHandler>>,
    on_close: Mutex<Option<CloseHandler>>,
    on_drain: Mutex<Option<DrainHandler>>,
    on_target_chosen: Mutex<Option<TargetChosenHandler>>,
}

impl DirectTcpTransport {
    pub fn new(
        auth: AuthenticatedTcpSocket,
        tunnel_id: String,
        role: PortForwardRole,
    ) -> Arc<Self> {
        let (read_half, mut write_half) = auth.stream.into_split();
        let (write_tx, mut write_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (abort_tx, abort_rx) = tokio::sync::watch::channel(false);
        let queued_bytes = Arc::new(AtomicUsize::new(0));

        let me = Arc::new(Self {
            tunnel_id,
            role,
            send_key: auth.send_key,
            recv_key: auth.recv_key,
            send_dir_tag: auth.send_dir_tag,
            recv_dir_tag: auth.recv_dir_tag,
            tx_counter: Mutex::new(1),
            closed: AtomicBool::new(false),
            chosen_confirmed: AtomicBool::new(role == PortForwardRole::Listen),
            queued_bytes: Arc::clone(&queued_bytes),
            write_paused: AtomicBool::new(false),
            write_tx,
            abort_tx,
            pending_reader: Mutex::new(Some((read_half, auth.initial_bytes))),
            on_frames: Mutex::new(None),
            on_close: Mutex::new(None),
            on_drain: Mutex::new(None),
            on_target_chosen: Mutex::new(None),
        });

        let me_w = Arc::clone(&me);
        let mut abort_w = abort_rx;
        tokio::spawn(async move {
            loop {
                let pkt = tokio::select! {
                    p = write_rx.recv() => p,
                    _ = abort_w.changed() => break,
                };
                let Some(pkt) = pkt else { break };
                let len = pkt.len();
                let res = tokio::select! {
                    r = write_half.write_all(&pkt) => r,
                    _ = abort_w.changed() => break,
                };
                me_w.queued_bytes.fetch_sub(len, Ordering::AcqRel);
                if res.is_err() {
                    me_w.close("tcp_socket_error");
                    break;
                }
                if me_w.write_paused.load(Ordering::Acquire)
                    && me_w.queued_bytes.load(Ordering::Acquire) <= CARRIER_LOW_WATER_BYTES
                {
                    me_w.write_paused.store(false, Ordering::Release);
                    let cb = me_w.on_drain.lock().unwrap().as_ref().cloned();
                    if let Some(cb) = cb {
                        cb();
                    }
                }
            }
        });

        me
    }

    pub fn start_listen_chosen(&self) {
        if self.role == PortForwardRole::Listen && !self.closed.load(Ordering::Acquire) {
            let _ = self.send_encrypted_inner(&[TCP_INNER_CHOSEN]);
        }
    }

    pub fn set_handlers(
        self: &Arc<Self>,
        on_frames: FrameHandler,
        on_close: CloseHandler,
        on_drain: DrainHandler,
        on_target_chosen: Option<TargetChosenHandler>,
    ) {
        *self.on_frames.lock().unwrap() = Some(on_frames);
        *self.on_close.lock().unwrap() = Some(on_close);
        *self.on_drain.lock().unwrap() = Some(on_drain);
        if let Some(cb) = on_target_chosen {
            *self.on_target_chosen.lock().unwrap() = Some(cb);
        }
        let pending = self.pending_reader.lock().unwrap().take();
        if let Some((read_half, initial)) = pending {
            let me_r = Arc::clone(self);
            let mut abort_rx = self.abort_tx.subscribe();
            tokio::spawn(async move {
                me_r.run_read_loop(read_half, initial, &mut abort_rx).await;
            });
        }
    }

    fn send_encrypted_inner(&self, inner: &[u8]) -> bool {
        let send_res = {
            let mut tx_guard = self.tx_counter.lock().unwrap();
            let counter = *tx_guard;
            *tx_guard += 1;
            let aad = format!("{}:tcp:{}", self.tunnel_id, counter);
            let Ok(cipher) = encrypt_aes_gcm(
                &self.send_key,
                self.send_dir_tag,
                counter,
                aad.as_bytes(),
                inner,
            ) else {
                return false;
            };
            let len = cipher.len() as u32;
            let mut out = Vec::with_capacity(4 + cipher.len());
            out.extend_from_slice(&len.to_be_bytes());
            out.extend_from_slice(&cipher);
            let pkt_len = out.len();
            self.queued_bytes.fetch_add(pkt_len, Ordering::AcqRel);
            if self.write_tx.send(out).is_err() {
                self.queued_bytes.fetch_sub(pkt_len, Ordering::AcqRel);
                Err(())
            } else {
                Ok(())
            }
        };
        if send_res.is_err() {
            self.close("tcp_socket_closed");
            return false;
        }
        if self.queued_bytes.load(Ordering::Acquire) >= CARRIER_HIGH_WATER_BYTES {
            self.write_paused.store(true, Ordering::Release);
            return false;
        }
        true
    }

    async fn run_read_loop(
        self: &Arc<Self>,
        mut read_half: OwnedReadHalf,
        initial_bytes: Vec<u8>,
        abort_rx: &mut tokio::sync::watch::Receiver<bool>,
    ) {
        let mut buf = initial_bytes;
        let mut rx_counter: u64 = 1;
        let mut mux_acc = MuxAccumulator::default();
        let mut tmp = [0u8; 32 * 1024];

        loop {
            while buf.len() >= 4 {
                let frame_len = u32::from_be_bytes(buf[0..4].try_into().unwrap()) as usize;
                if frame_len <= 16 || frame_len > 256 * 1024 {
                    self.close("tcp_invalid_frame_len");
                    return;
                }
                if buf.len() < 4 + frame_len {
                    break;
                }
                let cipher: Vec<u8> = buf.drain(..4 + frame_len).skip(4).collect();
                let counter = rx_counter;
                rx_counter += 1;
                let aad = format!("{}:tcp:{}", self.tunnel_id, counter);
                let Some(plain) = decrypt_aes_gcm(
                    &self.recv_key,
                    self.recv_dir_tag,
                    counter,
                    aad.as_bytes(),
                    &cipher,
                ) else {
                    self.close("tcp_decrypt_failed");
                    return;
                };
                if plain.is_empty() {
                    self.close("tcp_empty_inner");
                    return;
                }
                match plain[0] {
                    TCP_INNER_CHOSEN => {
                        if self.role == PortForwardRole::Target
                            && !self.chosen_confirmed.swap(true, Ordering::AcqRel)
                        {
                            let cb = self.on_target_chosen.lock().unwrap().take();
                            if let Some(cb) = cb {
                                cb();
                            }
                        }
                    }
                    TCP_INNER_MUX => {
                        if self.role == PortForwardRole::Target
                            && !self.chosen_confirmed.load(Ordering::Acquire)
                        {
                            self.close("tcp_unconfirmed_mux");
                            return;
                        }
                        match mux_acc.push(&plain[1..]) {
                            Ok(frames) => {
                                if !frames.is_empty() {
                                    if let Some(cb) =
                                        self.on_frames.lock().unwrap().as_ref().cloned()
                                    {
                                        cb(frames);
                                    }
                                }
                            }
                            Err(_) => {
                                self.close("tcp_mux_parse_error");
                                return;
                            }
                        }
                    }
                    _ => {
                        self.close("tcp_unknown_inner_type");
                        return;
                    }
                }
            }

            let n = tokio::select! {
                r = read_half.read(&mut tmp) => match r {
                    Ok(n) => n,
                    Err(_) => {
                        self.close("tcp_socket_error");
                        return;
                    }
                },
                _ = abort_rx.changed() => return,
            };
            if n == 0 {
                self.close("tcp_peer_ended");
                return;
            }
            buf.extend_from_slice(&tmp[..n]);
        }
    }
}

impl PortForwardCarrier for DirectTcpTransport {
    fn mode(&self) -> PortForwardTransport {
        PortForwardTransport::DirectTcp
    }

    fn send_mux_frame(&self, frame: Vec<u8>) -> bool {
        if self.closed.load(Ordering::Acquire) {
            return false;
        }
        if self.queued_bytes.load(Ordering::Acquire) >= CARRIER_HARD_CAP_BYTES {
            self.close("tcp_send_buffer_overflow");
            return false;
        }
        let mut inner = Vec::with_capacity(1 + frame.len());
        inner.push(TCP_INNER_MUX);
        inner.extend_from_slice(&frame);
        self.send_encrypted_inner(&inner)
    }

    fn is_writable(&self) -> bool {
        !self.closed.load(Ordering::Acquire)
            && !self.write_paused.load(Ordering::Acquire)
            && self.queued_bytes.load(Ordering::Acquire) < CARRIER_HIGH_WATER_BYTES
    }

    fn close(&self, reason: &str) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        let _ = self.abort_tx.send(true);
        let cb = self.on_close.lock().unwrap().take();
        if let Some(cb) = cb {
            cb(reason);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::port_forward::crypto::{
        compute_ecdh_shared_secret, derive_admission_mac_key, generate_ephemeral_ecdh_keypair,
    };
    use crate::port_forward::mux::{encode_mux_frame, MuxFrameType};
    use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64URL;
    use base64::Engine;
    use tokio::net::TcpListener;

    #[test]
    fn stun_request_response_roundtrip() {
        assert_eq!(
            parse_stun_url("stun:stun.example.com"),
            Some(ParsedStunUrl {
                host: "stun.example.com".to_string(),
                port: 3478,
            })
        );
        assert_eq!(parse_stun_url("turns:foo:3478"), None);

        let tx_id = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
        let req = build_stun_binding_request(&tx_id);
        assert_eq!(req.len(), 20);

        let xor_port = 54321u16 ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
        let cookie_b = STUN_MAGIC_COOKIE.to_be_bytes();
        let ip = [203u8, 0, 113, 42];
        let mut resp = Vec::new();
        resp.extend_from_slice(&STUN_BINDING_RESPONSE.to_be_bytes());
        resp.extend_from_slice(&12u16.to_be_bytes());
        resp.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        resp.extend_from_slice(&tx_id);
        resp.extend_from_slice(&STUN_ATTR_XOR_MAPPED_ADDRESS.to_be_bytes());
        resp.extend_from_slice(&8u16.to_be_bytes());
        resp.push(0);
        resp.push(0x01);
        resp.extend_from_slice(&xor_port.to_be_bytes());
        for i in 0..4 {
            resp.push(ip[i] ^ cookie_b[i]);
        }

        let parsed = parse_stun_binding_response(&resp, &tx_id).unwrap();
        assert_eq!(parsed, "203.0.113.42:54321".parse::<std::net::SocketAddr>().unwrap());
    }

    #[tokio::test]
    async fn udp_hole_punch_and_reliable_arq_loopback() {
        let sock_a = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let sock_b = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let addr_a = sock_a.local_addr().unwrap();
        let addr_b = sock_b.local_addr().unwrap();

        let a = generate_ephemeral_ecdh_keypair();
        let b = generate_ephemeral_ecdh_keypair();
        let ecdh = compute_ecdh_shared_secret(&a.secret, &b.public_key_b64).unwrap();
        let cap = B64URL.encode([3u8; 32]);
        let admission = derive_admission_mac_key(&cap, "tun-udp-1234567890").unwrap();
        let ctx = E2eIdentityContext {
            tunnel_id: "tun-udp-1234567890".to_string(),
            listen_server_id: "l1".to_string(),
            target_server_id: "t1".to_string(),
            listen_public_key: a.public_key_b64,
            target_public_key: b.public_key_b64,
            listen_identity_public_key: "id1".to_string(),
            target_identity_public_key: "id2".to_string(),
            transport_mode: PortForwardTransport::DirectUdpP2p,
        };
        let keys = derive_e2e_transport_keys(&ecdh, &cap, &ctx, "").unwrap();

        let (_ca_tx, ca_rx) = tokio::sync::watch::channel(false);
        let (_cb_tx, cb_rx) = tokio::sync::watch::channel(false);

        let cand_b = vec![PortForwardCandidate {
            host: addr_b.ip().to_string(),
            port: addr_b.port(),
            transport: "udp".to_string(),
            kind: "host".to_string(),
        }];
        let cand_a = vec![PortForwardCandidate {
            host: addr_a.ip().to_string(),
            port: addr_a.port(),
            transport: "udp".to_string(),
            kind: "host".to_string(),
        }];

        let (res_a, res_b) = tokio::join!(
            run_udp_hole_punch(
                &sock_a,
                "tun-udp-1234567890",
                PortForwardRole::Listen,
                admission,
                Some(&keys),
                cand_b,
                2000,
                ca_rx,
            ),
            run_udp_hole_punch(
                &sock_b,
                "tun-udp-1234567890",
                PortForwardRole::Target,
                admission,
                Some(&keys),
                cand_a,
                2000,
                cb_rx,
            ),
        );
        let (peer_for_a, init_a) = res_a.expect("listen punch failed");
        let (peer_for_b, init_b) = res_b.expect("target punch failed");

        let (done_tx, mut done_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let t_a = ReliableUdpTransport::new(
            "tun-udp-1234567890".to_string(),
            PortForwardRole::Listen,
            keys.clone(),
            sock_a,
            peer_for_a,
            Arc::new(|_| {}),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        );
        t_a.deliver_initial_packets(init_a);
        let t_b = ReliableUdpTransport::new(
            "tun-udp-1234567890".to_string(),
            PortForwardRole::Target,
            keys,
            sock_b,
            peer_for_b,
            Arc::new(move |frames| {
                for f in frames {
                    let _ = done_tx.send(f.payload);
                }
            }),
            Arc::new(|_| {}),
            Arc::new(|| {}),
        );
        t_b.deliver_initial_packets(init_b);

        let frame = encode_mux_frame(MuxFrameType::Data, 1, b"udp-p2p-hello").unwrap();
        t_a.send_mux_frame(frame);
        let got = tokio::time::timeout(Duration::from_secs(2), done_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got, b"udp-p2p-hello");
        t_a.close("test_done");
    }

    #[tokio::test]
    async fn direct_tcp_handshake_and_mux_roundtrip() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let a = generate_ephemeral_ecdh_keypair();
        let b = generate_ephemeral_ecdh_keypair();
        let ecdh = compute_ecdh_shared_secret(&a.secret, &b.public_key_b64).unwrap();
        let cap = B64URL.encode([5u8; 32]);
        let admission = derive_admission_mac_key(&cap, "tun-tcp-1234567890").unwrap();

        let (acc_res, con_res) = tokio::join!(listener.accept(), TcpStream::connect(addr));
        let (srv_s, _) = acc_res.unwrap();
        let cli_s = con_res.unwrap();

        let (auth_l, auth_t) = tokio::join!(
            authenticate_tcp_socket(
                cli_s,
                TcpAuthParams {
                    tunnel_id: "tun-tcp-1234567890",
                    role: PortForwardRole::Listen,
                    self_server_id: "l1",
                    peer_server_id: "t1",
                    capability: &cap,
                    admission_key: &admission,
                    ecdh_secret: &ecdh,
                    listen_public_key: &a.public_key_b64,
                    target_public_key: &b.public_key_b64,
                    listen_identity_public_key: "id1",
                    target_identity_public_key: "id2",
                    is_initiator: true,
                    handshake_ms: 3000,
                }
            ),
            authenticate_tcp_socket(
                srv_s,
                TcpAuthParams {
                    tunnel_id: "tun-tcp-1234567890",
                    role: PortForwardRole::Target,
                    self_server_id: "t1",
                    peer_server_id: "l1",
                    capability: &cap,
                    admission_key: &admission,
                    ecdh_secret: &ecdh,
                    listen_public_key: &a.public_key_b64,
                    target_public_key: &b.public_key_b64,
                    listen_identity_public_key: "id1",
                    target_identity_public_key: "id2",
                    is_initiator: false,
                    handshake_ms: 3000,
                }
            )
        );
        let tcp_l = DirectTcpTransport::new(
            auth_l.unwrap(),
            "tun-tcp-1234567890".to_string(),
            PortForwardRole::Listen,
        );
        let tcp_t = DirectTcpTransport::new(
            auth_t.unwrap(),
            "tun-tcp-1234567890".to_string(),
            PortForwardRole::Target,
        );

        let (chosen_tx, mut chosen_rx) = mpsc::unbounded_channel();
        let (got_tx, mut got_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        tcp_t.set_handlers(
            Arc::new(move |frames| {
                for f in frames {
                    let _ = got_tx.send(f.payload);
                }
            }),
            Arc::new(|_| {}),
            Arc::new(|| {}),
            Some(Arc::new(move || {
                let _ = chosen_tx.send(());
            })),
        );
        tcp_l.start_listen_chosen();
        tcp_l.send_mux_frame(encode_mux_frame(MuxFrameType::Ping, 0, b"tcp-hi").unwrap());

        tokio::time::timeout(Duration::from_secs(2), chosen_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let payload = tokio::time::timeout(Duration::from_secs(2), got_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(payload, b"tcp-hi");
    }

    #[tokio::test]
    async fn arq_dead_link_timeout_closes_transport() {
        let sock = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let peer_addr: SocketAddr = "127.0.0.1:9".parse().unwrap();
        let a = generate_ephemeral_ecdh_keypair();
        let b = generate_ephemeral_ecdh_keypair();
        let ecdh = compute_ecdh_shared_secret(&a.secret, &b.public_key_b64).unwrap();
        let cap = B64URL.encode([4u8; 32]);
        let ctx = E2eIdentityContext {
            tunnel_id: "tun-deadlink-123456".to_string(),
            listen_server_id: "l1".to_string(),
            target_server_id: "t1".to_string(),
            listen_public_key: a.public_key_b64,
            target_public_key: b.public_key_b64,
            listen_identity_public_key: "id1".to_string(),
            target_identity_public_key: "id2".to_string(),
            transport_mode: PortForwardTransport::DirectUdpP2p,
        };
        let keys = derive_e2e_transport_keys(&ecdh, &cap, &ctx, "").unwrap();
        let closed_reason = Arc::new(Mutex::new(None::<String>));
        let cr = Arc::clone(&closed_reason);
        let tr = ReliableUdpTransport::new(
            "tun-deadlink-123456".to_string(),
            PortForwardRole::Listen,
            keys,
            sock,
            peer_addr,
            Arc::new(|_| {}),
            Arc::new(move |r| *cr.lock().unwrap() = Some(r.to_string())),
            Arc::new(|| {}),
        );
        assert!(!tr.check_dead_link_or_ping(60_000));
        assert!(closed_reason.lock().unwrap().is_none());
        tokio::time::sleep(Duration::from_millis(25)).await;
        assert!(tr.check_dead_link_or_ping(10));
        assert_eq!(closed_reason.lock().unwrap().as_deref(), Some("udp_dead_link"));
    }
}
