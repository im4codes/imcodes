use std::fs;
use std::path::PathBuf;

fn extract_section<'a>(json: &'a str, section: &str) -> &'a str {
    let needle = format!("\"{section}\"");
    let pos = json
        .find(&needle)
        .unwrap_or_else(|| panic!("missing section {section} in live-control-p2p-protocol.json"));
    let rest = &json[pos + needle.len()..];
    let open = rest.find('{').expect("missing opening brace");
    let body = &rest[open..];
    let close = body.find('}').expect("missing closing brace");
    &body[..=close]
}

fn extract_str(json: &str, key: &str) -> String {
    let needle = format!("\"{key}\"");
    let pos = json
        .find(&needle)
        .unwrap_or_else(|| panic!("missing key {key} in live-control-p2p-protocol.json"));
    let rest = &json[pos + needle.len()..];
    let colon = rest.find(':').expect("missing colon");
    let after_colon = rest[colon + 1..].trim_start();
    assert!(
        after_colon.starts_with('"'),
        "expected string value for key {key}"
    );
    let bytes = after_colon.as_bytes();
    let mut i = 1;
    let mut out = String::new();
    while i < bytes.len() {
        let ch = bytes[i] as char;
        if ch == '\\' {
            i += 1;
            out.push(bytes[i] as char);
        } else if ch == '"' {
            return out;
        } else {
            out.push(ch);
        }
        i += 1;
    }
    panic!("unterminated string for key {key}");
}

fn extract_u64(json: &str, key: &str) -> u64 {
    let needle = format!("\"{key}\"");
    let pos = json
        .find(&needle)
        .unwrap_or_else(|| panic!("missing key {key} in live-control-p2p-protocol.json"));
    let rest = &json[pos + needle.len()..];
    let colon = rest.find(':').expect("missing colon");
    let after_colon = rest[colon + 1..].trim_start();
    let digits: String = after_colon
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits
        .parse::<u64>()
        .unwrap_or_else(|_| panic!("expected integer value for key {key}"))
}

fn generate_live_control_p2p_protocol() {
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let spec_path = manifest_dir
        .join("..")
        .join("..")
        .join("shared")
        .join("live-control-p2p-protocol.json");
    println!("cargo:rerun-if-changed={}", spec_path.display());
    let json = fs::read_to_string(&spec_path)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", spec_path.display()));
    let frame_types = extract_section(&json, "frameTypes");
    let messages = extract_section(&json, "messages");
    let errors = extract_section(&json, "errors");
    let statuses = extract_section(&json, "statuses");

    let out_dir = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let dst = out_dir.join("live_control_p2p_protocol.rs");
    let generated = format!(
        r#"// Auto-generated from shared/live-control-p2p-protocol.json by build.rs. Do not edit manually.
pub const LIVE_CONTROL_P2P_CAPABILITY: &str = {capability:?};
pub const LIVE_CONTROL_P2P_CHANNEL: &str = {channel:?};
pub const LIVE_CONTROL_P2P_DEFAULT_PORT: u16 = {default_port};
pub const LIVE_CONTROL_P2P_DEFAULT_WS_PATH: &str = {default_ws_path:?};
pub const LIVE_CONTROL_P2P_MIN_PORT: u16 = {min_port};
pub const LIVE_CONTROL_P2P_MAX_WS_PATH_CHARS: usize = {max_ws_path_chars};
pub const LIVE_CONTROL_P2P_MAX_SUBPROTOCOL_CHARS: usize = {max_subprotocol_chars};
pub const LIVE_CONTROL_P2P_FRAME_VERSION: u8 = {frame_version};
pub const LIVE_CONTROL_P2P_FRAME_HEADER_BYTES: usize = {frame_header_bytes};
pub const LIVE_CONTROL_P2P_MAX_CHUNK_BYTES: usize = {max_chunk_bytes};
pub const LIVE_CONTROL_P2P_MAX_PAYLOAD_BYTES: usize = LIVE_CONTROL_P2P_MAX_CHUNK_BYTES - LIVE_CONTROL_P2P_FRAME_HEADER_BYTES;
pub const LIVE_CONTROL_P2P_MAX_MESSAGE_BYTES: usize = {max_message_bytes};
pub const LIVE_CONTROL_P2P_REASSEMBLY_TTL: Duration = Duration::from_millis({reassembly_ttl_ms});
pub const LIVE_CONTROL_P2P_MAX_CONCURRENT_MESSAGES: usize = {max_concurrent_messages};
pub const LIVE_CONTROL_P2P_DISCONNECT_GRACE: Duration = Duration::from_millis({disconnect_grace_ms});
pub const LIVE_CONTROL_P2P_HANDSHAKE_TIMEOUT: Duration = Duration::from_millis({handshake_timeout_ms});
pub const UPSTREAM_CONNECT_TIMEOUT: Duration = Duration::from_millis({upstream_connect_timeout_ms});
pub const MAX_PENDING_OUTBOUND_FRAMES: usize = {max_pending_outbound_frames};
pub const MAX_PENDING_OUTBOUND_BYTES: usize = {max_pending_outbound_bytes};
pub const FRAME_TEXT: u8 = {frame_text};
pub const FRAME_RESET_UPSTREAM: u8 = {frame_reset_upstream};
pub const FRAME_PING: u8 = {frame_ping};
pub const FRAME_PONG: u8 = {frame_pong};
pub const FRAME_UPSTREAM_CLOSED: u8 = {frame_upstream_closed};
pub const FRAME_UPSTREAM_READY: u8 = {frame_upstream_ready};
pub const MSG_PREFIX: &str = {msg_prefix:?};
pub const MSG_PREPARE: &str = {msg_prepare:?};
pub const MSG_OFFER: &str = {msg_offer:?};
pub const MSG_ANSWER: &str = {msg_answer:?};
pub const MSG_ICE: &str = {msg_ice:?};
pub const MSG_STOP: &str = {msg_stop:?};
pub const MSG_STATUS: &str = {msg_status:?};
pub const MSG_ERROR: &str = {msg_error:?};
pub const ERR_PROVIDER_BUSY: &str = {err_provider_busy:?};
pub const ERR_UPSTREAM_CONNECT_FAILED: &str = {err_upstream_connect_failed:?};
pub const ERR_P2P_CONNECT_FAILED: &str = {err_p2p_connect_failed:?};
pub const ERR_INVALID_REQUEST: &str = {err_invalid_request:?};
pub const ERR_HANDSHAKE_TIMEOUT: &str = {err_handshake_timeout:?};
pub const STATUS_PREPARING: &str = {status_preparing:?};
pub const STATUS_READY: &str = {status_ready:?};
pub const STATUS_UPSTREAM_CONNECTED: &str = {status_upstream_connected:?};
pub const STATUS_UPSTREAM_CLOSED: &str = {status_upstream_closed:?};
pub const STATUS_CLOSED: &str = {status_closed:?};
"#,
        capability = extract_str(&json, "capability"),
        channel = extract_str(&json, "channel"),
        default_port = extract_u64(&json, "defaultPort"),
        default_ws_path = extract_str(&json, "defaultWsPath"),
        min_port = extract_u64(&json, "minPort"),
        max_ws_path_chars = extract_u64(&json, "maxWsPathChars"),
        max_subprotocol_chars = extract_u64(&json, "maxSubprotocolChars"),
        frame_version = extract_u64(&json, "frameVersion"),
        frame_header_bytes = extract_u64(&json, "frameHeaderBytes"),
        max_chunk_bytes = extract_u64(&json, "maxChunkBytes"),
        max_message_bytes = extract_u64(&json, "maxMessageBytes"),
        reassembly_ttl_ms = extract_u64(&json, "reassemblyTtlMs"),
        max_concurrent_messages = extract_u64(&json, "maxConcurrentMessages"),
        disconnect_grace_ms = extract_u64(&json, "disconnectGraceMs"),
        handshake_timeout_ms = extract_u64(&json, "handshakeTimeoutMs"),
        upstream_connect_timeout_ms = extract_u64(&json, "upstreamConnectTimeoutMs"),
        max_pending_outbound_frames = extract_u64(&json, "maxPendingOutboundFrames"),
        max_pending_outbound_bytes = extract_u64(&json, "maxPendingOutboundBytes"),
        frame_text = extract_u64(frame_types, "TEXT"),
        frame_reset_upstream = extract_u64(frame_types, "RESET_UPSTREAM"),
        frame_ping = extract_u64(frame_types, "PING"),
        frame_pong = extract_u64(frame_types, "PONG"),
        frame_upstream_closed = extract_u64(frame_types, "UPSTREAM_CLOSED"),
        frame_upstream_ready = extract_u64(frame_types, "UPSTREAM_READY"),
        msg_prefix = extract_str(&json, "msgPrefix"),
        msg_prepare = extract_str(messages, "PREPARE"),
        msg_offer = extract_str(messages, "OFFER"),
        msg_answer = extract_str(messages, "ANSWER"),
        msg_ice = extract_str(messages, "ICE"),
        msg_stop = extract_str(messages, "STOP"),
        msg_status = extract_str(messages, "STATUS"),
        msg_error = extract_str(messages, "ERROR"),
        err_provider_busy = extract_str(errors, "PROVIDER_BUSY"),
        err_upstream_connect_failed = extract_str(errors, "UPSTREAM_CONNECT_FAILED"),
        err_p2p_connect_failed = extract_str(errors, "P2P_CONNECT_FAILED"),
        err_invalid_request = extract_str(errors, "INVALID_REQUEST"),
        err_handshake_timeout = extract_str(errors, "HANDSHAKE_TIMEOUT"),
        status_preparing = extract_str(statuses, "PREPARING"),
        status_ready = extract_str(statuses, "READY"),
        status_upstream_connected = extract_str(statuses, "UPSTREAM_CONNECTED"),
        status_upstream_closed = extract_str(statuses, "UPSTREAM_CLOSED"),
        status_closed = extract_str(statuses, "CLOSED"),
    );
    fs::write(&dst, generated)
        .unwrap_or_else(|e| panic!("failed to write {}: {e}", dst.display()));
}

fn main() {
    println!("cargo:rerun-if-env-changed=IMCODES_BUILD_VERSION");
    let pkg_ver = std::env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.1.2".to_string());
    let resolved = match std::env::var("IMCODES_BUILD_VERSION") {
        Ok(raw) => {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                pkg_ver
            } else {
                // Enforce semver-like controlled-node build version format
                let ok = trimmed
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
                    && trimmed.contains('.');
                if !ok {
                    panic!("Invalid IMCODES_BUILD_VERSION: {trimmed}");
                }
                trimmed
            }
        }
        Err(_) => pkg_ver,
    };
    println!("cargo:rustc-env=IMCODES_EDGE_VERSION={resolved}");
    generate_live_control_p2p_protocol();
}
