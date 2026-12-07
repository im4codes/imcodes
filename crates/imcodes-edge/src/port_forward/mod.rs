pub mod crypto;
pub mod manager;
pub mod mux;
pub mod p2p;
pub mod relay;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::net::IpAddr;

pub const PORT_FORWARD_MUX_VERSION: u8 = 1;
pub const PORT_FORWARD_MUX_HEADER_BYTES: usize = 10;

pub const MAX_TUNNELS_PER_NODE: usize = 16;
pub const MAX_CONCURRENT_STREAMS_PER_TUNNEL: usize = 64;
pub const MIN_TTL_SECONDS: u64 = 30;
pub const MAX_TTL_SECONDS: u64 = 86_400;

pub const STREAM_WINDOW_BYTES: usize = 256 * 1024;
pub const STREAM_WINDOW_REFILL_THRESHOLD_BYTES: usize = 128 * 1024;
pub const MAX_DATA_CHUNK_BYTES: usize = 32 * 1024;
pub const MAX_STREAM_RECV_BUFFER_BYTES: usize = 512 * 1024;
#[allow(dead_code)]
pub const MAX_UDP_PAYLOAD_BYTES: usize = 1200;
pub const MAX_UDP_CHUNK_BYTES: usize = 1080;

pub const UDP_HEARTBEAT_INTERVAL_MS: u64 = 15_000;
pub const UDP_DEAD_LINK_TIMEOUT_MS: u64 = 45_000;
pub const UDP_PUNCH_INTERVAL_MS: u64 = 150;
pub const UDP_PUNCH_TIMEOUT_MS: u64 = 3_000;
pub const STUN_PROBE_TIMEOUT_MS: u64 = 1_500;
pub const DIRECT_TCP_CONNECT_TIMEOUT_MS: u64 = 1_200;
pub const DIRECT_TCP_PREFERENCE_WAIT_MS: u64 = 200;
pub const DIRECT_TCP_TARGET_DIAL_DELAY_MS: u64 = 60;
pub const HANDSHAKE_TIMEOUT_MS: u64 = 5_000;
pub const HANDSHAKE_LINE_MAX_BYTES: usize = 2 * 1024;
pub const MAX_CANDIDATES: usize = 24;
pub const MAX_HOST_LENGTH: usize = 253;
pub const FRAME_AUTH_TAG_BYTES: usize = 16;
#[allow(dead_code)]
pub const MAX_TCP_ENCRYPTED_FRAME_BYTES: usize = 64 * 1024;
pub const MAX_RELAY_FRAME_B64_BYTES: usize = 128 * 1024;
pub const CARRIER_HIGH_WATER_BYTES: usize = 1024 * 1024;
pub const CARRIER_HARD_CAP_BYTES: usize = 8 * 1024 * 1024;
#[allow(dead_code)]
pub const UDP_HIGH_WATER_PACKETS: usize = 256;
#[allow(dead_code)]
pub const UDP_LOW_WATER_PACKETS: usize = 128;
#[allow(dead_code)]
pub const UDP_HARD_CAP_PACKETS: usize = 1024;
pub const RELAY_WS_HIGH_WATER_BYTES: usize = 2 * 1024 * 1024;
pub const RELAY_WS_LOW_WATER_BYTES: usize = 512 * 1024;
pub const RELAY_WS_HARD_CAP_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_PRECONNECT_TCP_SOCKETS: usize = 32;
pub const LISTEN_HOST: &str = "127.0.0.1";

pub mod msg {
    pub const PREPARE: &str = "port_forward.prepare";
    pub const READY: &str = "port_forward.ready";
    pub const CONNECT: &str = "port_forward.connect";
    pub const TARGET_READY: &str = "port_forward.target_ready";
    pub const ESTABLISHED: &str = "port_forward.established";
    pub const CLOSE: &str = "port_forward.close";
    pub const CLOSE_ACK: &str = "port_forward.close_ack";
    pub const ERROR: &str = "port_forward.error";
    pub const RELAY_FRAME: &str = "port_forward.relay_frame";
    pub const RELAY_BACKPRESSURE: &str = "port_forward.relay_backpressure";
    pub const STATS: &str = "port_forward.stats";
}

pub mod errors {
    pub const INVALID_REQUEST: &str = "invalid_request";
    pub const SCOPED_AUTH: &str = "scoped_auth";
    pub const LISTEN_PORT_IN_USE: &str = "listen_port_in_use";
    pub const LIMIT_EXCEEDED: &str = "tunnel_limit_exceeded";
    pub const P2P_FAILED: &str = "p2p_failed";
    pub const TIMEOUT: &str = "timeout";
    pub const INTERNAL_ERROR: &str = "internal_error";
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PortForwardRole {
    Listen,
    Target,
}

impl PortForwardRole {
    pub fn as_str(self) -> &'static str {
        match self {
            PortForwardRole::Listen => "listen",
            PortForwardRole::Target => "target",
        }
    }

    pub fn peer(self) -> Self {
        match self {
            PortForwardRole::Listen => PortForwardRole::Target,
            PortForwardRole::Target => PortForwardRole::Listen,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PortForwardTransport {
    DirectTcp,
    DirectUdpP2p,
    Relay,
}

impl PortForwardTransport {
    pub fn as_str(self) -> &'static str {
        match self {
            PortForwardTransport::DirectTcp => "direct_tcp",
            PortForwardTransport::DirectUdpP2p => "direct_udp_p2p",
            PortForwardTransport::Relay => "relay",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PortForwardTransportPref {
    Auto,
    P2pOnly,
    Relay,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortForwardCandidate {
    pub host: String,
    pub port: u16,
    pub transport: String, // "tcp" | "udp"
    pub kind: String,      // "host" | "srflx"
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum IceUrls {
    Single(String),
    Many(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum IceServerConfig {
    Url(String),
    Obj {
        urls: IceUrls,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        username: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        credential: Option<String>,
    },
}

#[derive(Debug, Clone)]
pub struct PrepareMessage {
    pub tunnel_id: String,
    pub role: PortForwardRole,
    pub capability: String,
    pub self_server_id: String,
    pub peer_server_id: String,
    pub listen_port: Option<u16>,
    pub target_host: Option<String>,
    pub target_port: Option<u16>,
    pub transport: PortForwardTransportPref,
    pub ice_servers: Vec<IceServerConfig>,
    pub ttl_ms: u64,
}

#[derive(Debug, Clone)]
pub struct ConnectMessage {
    pub tunnel_id: String,
    pub role: PortForwardRole,
    pub peer_candidates: Vec<PortForwardCandidate>,
    pub peer_public_key: String,
    pub peer_key_proof: String,
    pub peer_identity_public_key: String,
    pub peer_identity_signature: String,
    pub transport: PortForwardTransportPref,
}

#[derive(Debug, Clone)]
pub enum InboundWireMessage {
    Prepare(PrepareMessage),
    Connect(ConnectMessage),
    Close {
        tunnel_id: String,
        reason: Option<String>,
        role: Option<PortForwardRole>,
    },
    RelayFrame {
        tunnel_id: String,
        data: String,
    },
    RelayBackpressure {
        tunnel_id: String,
        paused: bool,
    },
    Other,
}

pub fn is_valid_tunnel_id(s: &str) -> bool {
    (16..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_valid_capability(s: &str) -> bool {
    s.len() == 43
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_valid_server_id(s: &str) -> bool {
    (2..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn is_b64url_range(s: &str, min_len: usize, max_len: usize) -> bool {
    (min_len..=max_len).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_valid_hostname_label(label: &str) -> bool {
    if label.is_empty() || label.len() > 63 {
        return false;
    }
    let bytes = label.as_bytes();
    bytes[0].is_ascii_alphanumeric()
        && bytes[bytes.len() - 1].is_ascii_alphanumeric()
        && bytes.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'-')
}

pub fn validate_port_forward_host(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_HOST_LENGTH {
        return None;
    }
    if trimmed
        .bytes()
        .any(|b| b.is_ascii_whitespace() || b < 0x20 || b == 0x7f)
    {
        return None;
    }
    let unbracketed = if trimmed.starts_with('[') && trimmed.ends_with(']') {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    };
    if unbracketed.parse::<IpAddr>().is_ok() {
        return Some(unbracketed.to_string());
    }
    if trimmed.contains("..") {
        return None;
    }
    let no_trailing = trimmed.strip_suffix('.').unwrap_or(trimmed);
    if no_trailing.is_empty() || !no_trailing.split('.').all(is_valid_hostname_label) {
        return None;
    }
    Some(trimmed.to_string())
}

fn validate_port_u16(val: &Value, allow_zero: bool) -> Option<u16> {
    let n = val.as_u64()?;
    let min = if allow_zero { 0 } else { 1 };
    if n >= min && n <= 65_535 {
        Some(n as u16)
    } else {
        None
    }
}

fn parse_role(val: Option<&Value>) -> Option<PortForwardRole> {
    match val?.as_str()? {
        "listen" => Some(PortForwardRole::Listen),
        "target" => Some(PortForwardRole::Target),
        _ => None,
    }
}

fn parse_transport_pref(val: Option<&Value>) -> Option<PortForwardTransportPref> {
    match val?.as_str()? {
        "auto" => Some(PortForwardTransportPref::Auto),
        "p2p_only" => Some(PortForwardTransportPref::P2pOnly),
        "relay" => Some(PortForwardTransportPref::Relay),
        _ => None,
    }
}

fn has_allowed_keys(
    obj: &serde_json::Map<String, Value>,
    required: &[&str],
    optional: &[&str],
) -> bool {
    let mut allowed: HashSet<&str> = HashSet::new();
    for k in required {
        if !obj.contains_key(*k) {
            return false;
        }
        allowed.insert(k);
    }
    for k in optional {
        allowed.insert(k);
    }
    obj.keys().all(|k| allowed.contains(k.as_str()))
}

fn validate_candidate_value(raw: &Value) -> Option<PortForwardCandidate> {
    let obj = raw.as_object()?;
    if !has_allowed_keys(obj, &["host", "port", "transport", "kind"], &[]) {
        return None;
    }
    let host = validate_port_forward_host(obj.get("host")?.as_str()?)?;
    if host == "0.0.0.0" || host == "::" {
        return None;
    }
    let port = validate_port_u16(obj.get("port")?, false)?;
    let transport = match obj.get("transport")?.as_str()? {
        "tcp" => "tcp",
        "udp" => "udp",
        _ => return None,
    };
    let kind = match obj.get("kind")?.as_str()? {
        "host" => "host",
        "srflx" => "srflx",
        _ => return None,
    };
    Some(PortForwardCandidate {
        host,
        port,
        transport: transport.to_string(),
        kind: kind.to_string(),
    })
}

use crate::remote_desktop::{
    REMOTE_DESKTOP_LIMIT_ICE_SERVER_CREDENTIAL_BYTES, REMOTE_DESKTOP_LIMIT_ICE_SERVER_URL_BYTES,
    REMOTE_DESKTOP_LIMIT_ICE_SERVER_USERNAME_BYTES,
};

fn validate_ice_server_value(raw: &Value) -> Option<IceServerConfig> {
    if let Some(s) = raw.as_str() {
        if !s.is_empty() && s.len() <= REMOTE_DESKTOP_LIMIT_ICE_SERVER_URL_BYTES {
            return Some(IceServerConfig::Url(s.to_string()));
        }
        return None;
    }
    let obj = raw.as_object()?;
    if !has_allowed_keys(obj, &["urls"], &["username", "credential"]) {
        return None;
    }
    let urls = match obj.get("urls")? {
        Value::String(s)
            if !s.is_empty() && s.len() <= REMOTE_DESKTOP_LIMIT_ICE_SERVER_URL_BYTES =>
        {
            vec![s.clone()]
        }
        Value::Array(arr) => {
            if arr.is_empty() {
                return None;
            }
            let mut valid = Vec::with_capacity(arr.len());
            for v in arr {
                let s = v.as_str()?;
                if s.is_empty() || s.len() > REMOTE_DESKTOP_LIMIT_ICE_SERVER_URL_BYTES {
                    return None;
                }
                valid.push(s.to_string());
            }
            valid
        }
        _ => return None,
    };
    let username = match obj.get("username") {
        None => None,
        Some(v) => {
            let s = v.as_str()?;
            if s.len() > REMOTE_DESKTOP_LIMIT_ICE_SERVER_USERNAME_BYTES {
                return None;
            }
            Some(s.to_string())
        }
    };
    let credential = match obj.get("credential") {
        None => None,
        Some(v) => {
            let s = v.as_str()?;
            if s.len() > REMOTE_DESKTOP_LIMIT_ICE_SERVER_CREDENTIAL_BYTES {
                return None;
            }
            Some(s.to_string())
        }
    };
    Some(IceServerConfig::Obj {
        urls: IceUrls::Many(urls),
        username,
        credential,
    })
}

pub fn validate_inbound_wire_message(raw: &Value) -> Result<InboundWireMessage, &'static str> {
    let orig_obj = raw.as_object().ok_or("invalid_object")?;
    let msg_type = orig_obj
        .get("type")
        .and_then(|v| v.as_str())
        .ok_or("invalid_type")?;
    let tunnel_id = orig_obj
        .get("tunnelId")
        .and_then(|v| v.as_str())
        .ok_or("invalid_tunnel_id")?;
    if !is_valid_tunnel_id(tunnel_id) {
        return Err("invalid_tunnel_id");
    }

    // Strip optional top-level `seq` like shared/port-forward.ts
    let mut obj_owned = orig_obj.clone();
    if let Some(seq_val) = obj_owned.remove("seq") {
        if !seq_val.is_null() {
            match seq_val.as_u64() {
                Some(_) => {}
                None => return Err("invalid_seq"),
            }
        }
    }
    let obj = &obj_owned;

    match msg_type {
        msg::PREPARE => {
            if !has_allowed_keys(
                obj,
                &[
                    "type",
                    "tunnelId",
                    "role",
                    "capability",
                    "selfServerId",
                    "peerServerId",
                    "transport",
                    "iceServers",
                    "ttlMs",
                ],
                &["listenHost", "listenPort", "targetHost", "targetPort"],
            ) {
                return Err("invalid_keys");
            }
            let role = parse_role(obj.get("role")).ok_or("invalid_role")?;
            let capability = obj
                .get("capability")
                .and_then(|v| v.as_str())
                .filter(|s| is_valid_capability(s))
                .ok_or("invalid_capability")?
                .to_string();
            let self_server_id = obj
                .get("selfServerId")
                .and_then(|v| v.as_str())
                .filter(|s| is_valid_server_id(s))
                .ok_or("invalid_endpoint_server_id")?
                .to_string();
            let peer_server_id = obj
                .get("peerServerId")
                .and_then(|v| v.as_str())
                .filter(|s| is_valid_server_id(s))
                .ok_or("invalid_endpoint_server_id")?
                .to_string();
            if self_server_id == peer_server_id {
                return Err("invalid_endpoint_server_id");
            }
            let transport = parse_transport_pref(obj.get("transport")).ok_or("invalid_transport")?;
            let raw_ice = obj
                .get("iceServers")
                .and_then(|v| v.as_array())
                .ok_or("invalid_ice_servers")?;
            if raw_ice.len() > 16 {
                return Err("invalid_ice_servers");
            }
            let mut ice_servers = Vec::with_capacity(raw_ice.len());
            for entry in raw_ice {
                ice_servers.push(validate_ice_server_value(entry).ok_or("invalid_ice_server")?);
            }
            let ttl_ms = obj
                .get("ttlMs")
                .and_then(|v| v.as_u64())
                .filter(|&ms| {
                    ms >= MIN_TTL_SECONDS * 1000 && ms <= MAX_TTL_SECONDS * 1000
                })
                .ok_or("invalid_ttl_ms")?;

            match role {
                PortForwardRole::Listen => {
                    if obj.get("listenHost").and_then(|v| v.as_str()) != Some(LISTEN_HOST) {
                        return Err("invalid_listen_host");
                    }
                    let listen_port = obj
                        .get("listenPort")
                        .and_then(|v| validate_port_u16(v, true))
                        .ok_or("invalid_listen_port")?;
                    if obj.contains_key("targetHost") || obj.contains_key("targetPort") {
                        return Err("unexpected_target_fields");
                    }
                    Ok(InboundWireMessage::Prepare(PrepareMessage {
                        tunnel_id: tunnel_id.to_string(),
                        role,
                        capability,
                        self_server_id,
                        peer_server_id,
                        listen_port: Some(listen_port),
                        target_host: None,
                        target_port: None,
                        transport,
                        ice_servers,
                        ttl_ms,
                    }))
                }
                PortForwardRole::Target => {
                    let target_host = obj
                        .get("targetHost")
                        .and_then(|v| v.as_str())
                        .and_then(validate_port_forward_host)
                        .ok_or("invalid_target_endpoint")?;
                    let target_port = obj
                        .get("targetPort")
                        .and_then(|v| validate_port_u16(v, false))
                        .ok_or("invalid_target_endpoint")?;
                    if obj.contains_key("listenHost") || obj.contains_key("listenPort") {
                        return Err("unexpected_listen_fields");
                    }
                    Ok(InboundWireMessage::Prepare(PrepareMessage {
                        tunnel_id: tunnel_id.to_string(),
                        role,
                        capability,
                        self_server_id,
                        peer_server_id,
                        listen_port: None,
                        target_host: Some(target_host),
                        target_port: Some(target_port),
                        transport,
                        ice_servers,
                        ttl_ms,
                    }))
                }
            }
        }
        msg::CONNECT => {
            if !has_allowed_keys(
                obj,
                &[
                    "type",
                    "tunnelId",
                    "role",
                    "peerCandidates",
                    "peerPublicKey",
                    "peerKeyProof",
                    "peerIdentityPublicKey",
                    "peerIdentitySignature",
                    "transport",
                ],
                &[],
            ) {
                return Err("invalid_keys");
            }
            let role = parse_role(obj.get("role")).ok_or("invalid_role")?;
            let peer_public_key = obj
                .get("peerPublicKey")
                .and_then(|v| v.as_str())
                .filter(|s| is_b64url_range(s, 40, 128))
                .ok_or("invalid_peer_public_key")?
                .to_string();
            let peer_key_proof = obj
                .get("peerKeyProof")
                .and_then(|v| v.as_str())
                .filter(|s| is_b64url_range(s, 32, 64))
                .ok_or("invalid_peer_key_proof")?
                .to_string();
            let peer_identity_public_key = obj
                .get("peerIdentityPublicKey")
                .and_then(|v| v.as_str())
                .filter(|s| is_b64url_range(s, 32, 128))
                .ok_or("invalid_peer_identity_public_key")?
                .to_string();
            let peer_identity_signature = obj
                .get("peerIdentitySignature")
                .and_then(|v| v.as_str())
                .filter(|s| is_b64url_range(s, 64, 256))
                .ok_or("invalid_peer_identity_signature")?
                .to_string();
            let transport = parse_transport_pref(obj.get("transport")).ok_or("invalid_transport")?;
            let raw_cands = obj
                .get("peerCandidates")
                .and_then(|v| v.as_array())
                .ok_or("invalid_candidates")?;
            if raw_cands.len() > MAX_CANDIDATES {
                return Err("invalid_candidates");
            }
            let mut peer_candidates = Vec::with_capacity(raw_cands.len());
            for c in raw_cands {
                peer_candidates.push(validate_candidate_value(c).ok_or("invalid_candidate")?);
            }
            Ok(InboundWireMessage::Connect(ConnectMessage {
                tunnel_id: tunnel_id.to_string(),
                role,
                peer_candidates,
                peer_public_key,
                peer_key_proof,
                peer_identity_public_key,
                peer_identity_signature,
                transport,
            }))
        }
        msg::CLOSE => {
            if !has_allowed_keys(obj, &["type", "tunnelId"], &["reason", "role"]) {
                return Err("invalid_keys");
            }
            let reason = match obj.get("reason") {
                None => None,
                Some(v) => {
                    let s = v.as_str().ok_or("invalid_reason")?;
                    if s.len() > 128 {
                        return Err("invalid_reason");
                    }
                    Some(s.to_string())
                }
            };
            let role = match obj.get("role") {
                None => None,
                Some(v) => Some(parse_role(Some(v)).ok_or("invalid_role")?),
            };
            Ok(InboundWireMessage::Close {
                tunnel_id: tunnel_id.to_string(),
                reason,
                role,
            })
        }
        msg::RELAY_FRAME => {
            if !has_allowed_keys(obj, &["type", "tunnelId", "data"], &[]) {
                return Err("invalid_keys");
            }
            let data = obj
                .get("data")
                .and_then(|v| v.as_str())
                .ok_or("invalid_relay_data")?;
            if data.is_empty()
                || data.len() > MAX_RELAY_FRAME_B64_BYTES
                || !data
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'_' | b'-'))
            {
                return Err("invalid_relay_data");
            }
            Ok(InboundWireMessage::RelayFrame {
                tunnel_id: tunnel_id.to_string(),
                data: data.to_string(),
            })
        }
        msg::RELAY_BACKPRESSURE => {
            if !has_allowed_keys(obj, &["type", "tunnelId", "paused"], &[]) {
                return Err("invalid_keys");
            }
            let paused = obj
                .get("paused")
                .and_then(|v| v.as_bool())
                .ok_or("invalid_paused")?;
            Ok(InboundWireMessage::RelayBackpressure {
                tunnel_id: tunnel_id.to_string(),
                paused,
            })
        }
        msg::READY | msg::TARGET_READY | msg::ESTABLISHED | msg::CLOSE_ACK | msg::ERROR | msg::STATS => {
            Ok(InboundWireMessage::Other)
        }
        _ => Err("invalid_type"),
    }
}

pub fn is_private_routable_ipv4(host: &str) -> bool {
    let Ok(ip) = host.parse::<std::net::Ipv4Addr>() else {
        return false;
    };
    let [a, b, _, _] = ip.octets();
    a == 10
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 100 && (64..=127).contains(&b))
}

pub fn deduplicate_candidates(
    candidates: Vec<PortForwardCandidate>,
    max_items: usize,
) -> Vec<PortForwardCandidate> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(candidates.len().min(max_items));
    for c in candidates {
        let key = format!("{}:{}:{}:{}", c.transport, c.kind, c.host, c.port);
        if seen.insert(key) {
            out.push(c);
            if out.len() >= max_items {
                break;
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validate_ice_server_value_accepts_2048_url_and_512_credential() {
        let max_url = format!("turns:{}", "x".repeat(2048 - 6));
        let obj = json!({
            "urls": ["stun:stun.cloudflare.com:3478", max_url],
            "username": "u".repeat(256),
            "credential": "c".repeat(512),
        });
        assert!(validate_ice_server_value(&json!(max_url)).is_some());
        assert!(validate_ice_server_value(&obj).is_some());

        let too_long_url = format!("turns:{}", "x".repeat(2049 - 6));
        assert!(validate_ice_server_value(&json!(too_long_url)).is_none());
        let mixed_array_with_oversize = json!({
            "urls": ["stun:stun.cloudflare.com:3478", too_long_url],
            "username": "u",
            "credential": "c",
        });
        assert!(validate_ice_server_value(&mixed_array_with_oversize).is_none());
        assert!(validate_ice_server_value(&json!({ "urls": ["stun:ok.example:3478", ""] })).is_none());
        assert!(validate_ice_server_value(&json!({ "urls": ["stun:ok.example:3478", 123] })).is_none());
        let too_long_cred = json!({
            "urls": ["turn:t.example.com:3478"],
            "username": "u",
            "credential": "c".repeat(513),
        });
        assert!(validate_ice_server_value(&too_long_cred).is_none());
    }
}
