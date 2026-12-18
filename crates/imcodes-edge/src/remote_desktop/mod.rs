pub mod artifact;
pub mod bridge;
pub mod ipc;
pub mod linux_desktop;
pub(crate) mod windows_session;

use serde_json::Value;
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::io::AsyncReadExt;

pub const REMOTE_DESKTOP_PROTOCOL_VERSION: u64 = 2;
pub const REMOTE_DESKTOP_WORKER_IPC_VERSION: u64 = 1;

pub const REMOTE_DESKTOP_CAPABILITY: &str = "remote.desktop.windows.h264.v2";
pub const REMOTE_DESKTOP_SESSION_CAPABILITY: &str = "remote.desktop.session.v3";

#[allow(dead_code)]
pub const REMOTE_DESKTOP_PLATFORM_WIN: &str = "remote.desktop.platform.windows.v1";
#[allow(dead_code)]
pub const REMOTE_DESKTOP_PLATFORM_MAC: &str = "remote.desktop.platform.macos.v1";
#[allow(dead_code)]
pub const REMOTE_DESKTOP_PLATFORM_LINUX: &str = "remote.desktop.platform.linux.v1";

#[allow(dead_code)]
pub const REMOTE_DESKTOP_CAPTURE_WIN_DXGI: &str = "remote.desktop.capture.windows.dxgi.v1";
#[allow(dead_code)]
pub const REMOTE_DESKTOP_CAPTURE_MAC_SCK: &str =
    "remote.desktop.capture.macos.screencapturekit.v1";
#[allow(dead_code)]
pub const REMOTE_DESKTOP_CAPTURE_LINUX_X11: &str = "remote.desktop.capture.linux.x11.v1";
pub const REMOTE_DESKTOP_CAPTURE_KVM: &str = "remote.desktop.capture.kvm.v1";

pub const REMOTE_DESKTOP_ENCODER_H264: &str = "remote.desktop.encoder.h264.v1";
pub const REMOTE_DESKTOP_EXPLICIT_CLIPBOARD_CAPABILITY: &str =
    "remote.desktop.clipboard.explicit.v1";
#[allow(dead_code)]
pub const REMOTE_DESKTOP_DISPLAY_CONTROL_CAPABILITY: &str = "remote.desktop.display.control.v1";

pub const REMOTE_DESKTOP_ADAPTER_LOCAL_CONSENT: &str = "remote.desktop.consent.local.v1";
pub const REMOTE_DESKTOP_ADAPTER_CAPTURE_PRIVACY: &str = "remote.desktop.privacy.capture.v1";
pub const REMOTE_DESKTOP_ADAPTER_INPUT: &str = "remote.desktop.input.v1";
pub const REMOTE_DESKTOP_ADAPTER_LOCK_SCREEN: &str = "remote.desktop.lock_screen.v1";
pub const REMOTE_DESKTOP_ADAPTER_CANONICAL_BRANDING: &str = "remote.desktop.branding.canonical.v1";
pub const REMOTE_DESKTOP_ADAPTER_LOCAL_DISCLOSURE: &str = "remote.desktop.disclosure.local.v1";
#[allow(dead_code)]
pub const REMOTE_DESKTOP_ADAPTER_SIGNED_SHELL: &str = "remote.desktop.shell.signed.v1";
pub const REMOTE_DESKTOP_RELAY_CAP_CAPABILITY: &str = "relay.bitrate-cap.v1";

pub const REMOTE_DESKTOP_INSTALLABLE_CAPABILITY: &str = "remote.desktop.windows.installable.v1";
pub const REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY: &str = "remote.desktop.macos.installable.v1";
#[allow(dead_code)]
pub const REMOTE_DESKTOP_CONFIGURING_CAPABILITY: &str = "remote.desktop.configuring.v1";
pub const CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY: &str = "remote.desktop.worker.refresh.v1";
pub const REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY: &str = "remote.desktop.auto_unlock.v1";
pub const REMOTE_DESKTOP_ACCESS_PAUSED_CAPABILITY: &str = "remote.desktop.access_paused.v1";
pub const REMOTE_DESKTOP_ACCESS_STATE_FILE: &str = "remote-desktop-access.json";
pub const REMOTE_DESKTOP_LOCAL_ACCESS_STATE_MSG: &str = "local_access_state";
pub const REMOTE_DESKTOP_TRAFFIC_WORKER_MSG: &str = "remote_desktop.traffic";
pub const REMOTE_DESKTOP_TRAFFIC_HISTORY_LIMIT: usize = 200;
pub const REMOTE_DESKTOP_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

pub const REMOTE_DESKTOP_MSG_PREPARE: &str = "remote_desktop.prepare";
pub const REMOTE_DESKTOP_MSG_OFFER: &str = "remote_desktop.offer";
pub const REMOTE_DESKTOP_MSG_ANSWER: &str = "remote_desktop.answer";
pub const REMOTE_DESKTOP_MSG_ICE: &str = "remote_desktop.ice";
pub const REMOTE_DESKTOP_MSG_LEASE: &str = "remote_desktop.lease";
#[allow(dead_code)]
pub const REMOTE_DESKTOP_MSG_MODE_SET: &str = "remote_desktop.mode_set";
pub const REMOTE_DESKTOP_MSG_MODE_STATE: &str = "remote_desktop.mode_state";
pub const REMOTE_DESKTOP_MSG_CANCEL: &str = "remote_desktop.cancel";
pub const REMOTE_DESKTOP_MSG_STOP: &str = "remote_desktop.stop";
pub const REMOTE_DESKTOP_MSG_STATUS: &str = "remote_desktop.status";
pub const REMOTE_DESKTOP_MSG_RENEGOTIATE: &str = "remote_desktop.renegotiate";
pub const REMOTE_DESKTOP_MSG_TERMINAL: &str = "remote_desktop.terminal";

pub const REMOTE_DESKTOP_INSTALL_MSG_REQUEST: &str = "remote_desktop.worker_install";
pub const REMOTE_DESKTOP_INSTALL_MSG_STATE: &str = "remote_desktop.worker_install_state";
pub const REMOTE_DESKTOP_PERMISSION_MSG_REQUEST: &str = "remote_desktop.permission_request";
pub const REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT: &str = "remote_desktop.node_context.current";
pub const REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE: &str =
    "remote_desktop.node_context.unavailable";

pub const REMOTE_DESKTOP_CONSENT_MSG_REQUEST: &str = "remote_desktop.consent.request";
pub const REMOTE_DESKTOP_CONSENT_MSG_RESULT: &str = "remote_desktop.consent.result";
pub const REMOTE_DESKTOP_CONSENT_MSG_CANCEL: &str = "remote_desktop.consent.cancel";
pub const REMOTE_DESKTOP_CONSENT_REQUESTER_LABEL_BYTES: usize = 128;

pub const REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_SET: &str = "remote_desktop.local_password.set";
pub const REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_CLEAR: &str = "remote_desktop.local_password.clear";
pub const REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY: &str = "remote_desktop.local_password.query";
pub const REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE: &str = "remote_desktop.local_password.state";
pub const REMOTE_DESKTOP_LOCAL_PASSWORD_MIN_BYTES: usize = 8;
pub const REMOTE_DESKTOP_LOCAL_PASSWORD_MAX_BYTES: usize = 32;
pub const REMOTE_DESKTOP_LOCAL_PASSWORD_LEGACY_MAX_BYTES: usize = 256;

pub const CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST: &str =
    "controlled_node.worker_refresh_request";
pub const CONTROLLED_NODE_WORKER_REFRESH_MSG_STATUS: &str =
    "controlled_node.worker_refresh_status";
pub const CONTROLLED_NODE_WORKER_VERSION_FIELD: &str = "remoteDesktopWorkerVersion";
pub const CONTROLLED_NODE_WORKER_SHA256_FIELD: &str = "remoteDesktopWorkerSha256";
pub const CONTROLLED_NODE_AUTO_UNLOCK_MSG: &str = "controlled_node.auto_unlock";
pub const CONTROLLED_NODE_AUTO_UNLOCK_RESULT_MSG: &str = "controlled_node.auto_unlock_result";
pub const CONTROLLED_NODE_AUTO_UNLOCK_ERROR_UNSUPPORTED: &str = "unsupported_platform";
#[allow(dead_code)]
pub const CONTROLLED_NODE_AUTO_UNLOCK_ERROR_STORE_FAILED: &str = "store_failed";
pub const CONTROLLED_NODE_AUTO_UNLOCK_MAX_SECRET_CHARS: usize = 256;
pub const CONTROLLED_NODE_AUTO_UNLOCK_MAX_REQUEST_ID_CHARS: usize = 128;

pub const REMOTE_DESKTOP_WORKER_HELLO_TYPE: &str = "remote_desktop.worker_hello";
pub const REMOTE_DESKTOP_WORKER_CRASH_TYPE: &str = "remote_desktop.worker_crash";
pub const REMOTE_DESKTOP_WORKER_DIAG_TYPE: &str = "remote_desktop.worker_diag";

#[allow(dead_code)]
pub const WINDOWS_RD_WORKER_CREATION_FLAGS: u32 = 0x0800_8000;
#[allow(dead_code)]
pub const WINDOWS_CU_COMPRESS_CREATION_FLAGS: u32 = 0x0800_4000;
#[allow(dead_code)]
pub const COMPUTER_USE_LOG_FILENAME: &str = "computer-use.log";
pub const EDGE_DIAG_LOG_MAX_BYTES: u64 = 1024 * 1024;
pub const EDGE_DIAG_LOG_MAX_BACKUPS: usize = 2;

#[allow(dead_code)]
pub const REMOTE_DESKTOP_TERMINAL_STOPPED_BY_CONTROLLER: &str = "stopped_by_controller";
pub const REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE: &str = "capability_unavailable";
pub const REMOTE_DESKTOP_TERMINAL_AUTHORITY_REVOKED: &str = "authority_revoked";
pub const REMOTE_DESKTOP_TERMINAL_WORKER_FAILED: &str = "worker_failed";
pub const REMOTE_DESKTOP_TERMINAL_PROTOCOL_ERROR: &str = "protocol_error";
pub const REMOTE_DESKTOP_TERMINAL_BROWSER_DISCONNECTED: &str = "browser_disconnected";
pub const REMOTE_DESKTOP_TERMINAL_DAEMON_REPLACED: &str = "daemon_replaced";

#[allow(dead_code)]
pub const REMOTE_DESKTOP_INSTALL_STATE_MISSING: &str = "missing";
pub const REMOTE_DESKTOP_INSTALL_STATE_DOWNLOADING: &str = "downloading";
pub const REMOTE_DESKTOP_INSTALL_STATE_INSTALLED: &str = "installed";
pub const REMOTE_DESKTOP_INSTALL_STATE_FAILED: &str = "failed";

pub const REMOTE_DESKTOP_INSTALL_ERROR_UNSUPPORTED_PLATFORM: &str = "unsupported_platform";
pub const REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED: &str = "download_failed";
pub const REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED: &str = "verification_failed";
pub const REMOTE_DESKTOP_INSTALL_ERROR_NOT_AVAILABLE: &str = "not_available";

pub const WORKER_REFRESH_PHASE_STARTED: &str = "started";
pub const WORKER_REFRESH_PHASE_SUCCEEDED: &str = "succeeded";
pub const WORKER_REFRESH_PHASE_FAILED: &str = "failed";
pub const WORKER_REFRESH_PHASE_DEFERRED: &str = "deferred";

pub const REMOTE_DESKTOP_LIMIT_ID_BYTES: usize = 128;
pub const REMOTE_DESKTOP_LIMIT_CAPABILITY_LEN: usize = 43;
pub const REMOTE_DESKTOP_LIMIT_SDP_BYTES: usize = 256 * 1024;
pub const REMOTE_DESKTOP_LIMIT_ICE_CANDIDATE_BYTES: usize = 16 * 1024;
pub const REMOTE_DESKTOP_LIMIT_ICE_MID_BYTES: usize = 256;
pub const REMOTE_DESKTOP_LIMIT_ERROR_DETAIL_BYTES: usize = 512;
pub const REMOTE_DESKTOP_LIMIT_DISPLAY_ID_BYTES: usize = 256;
pub const REMOTE_DESKTOP_LIMIT_ICE_SERVER_ENTRIES: usize = 8;
pub const REMOTE_DESKTOP_LIMIT_ICE_SERVER_URL_BYTES: usize = 2048;
pub const REMOTE_DESKTOP_LIMIT_ICE_SERVER_URLS_PER_ENTRY: usize = 8;
pub const REMOTE_DESKTOP_LIMIT_ICE_SERVER_USERNAME_BYTES: usize = 256;
pub const REMOTE_DESKTOP_LIMIT_ICE_SERVER_CREDENTIAL_BYTES: usize = 512;
pub const REMOTE_DESKTOP_LIMIT_MAX_RECONNECT_ATTEMPTS: u64 = 4;
pub const REMOTE_DESKTOP_LIMIT_MAX_PER_MACHINE: u64 = 4;
pub const REMOTE_DESKTOP_LIMIT_MIN_BITRATE_CAP_BPS: u64 = 350_000;
pub const REMOTE_DESKTOP_LIMIT_MAX_BITRATE_CAP_BPS: u64 = 80_000_000;
#[allow(dead_code)]
pub const REMOTE_DESKTOP_LIMIT_CLOCK_SKEW_TOLERANCE_MS: u64 = 15_000;

pub const REMOTE_DESKTOP_WORKER_SIDECAR_DIR: &str = "remote-desktop-worker";
pub const REMOTE_DESKTOP_WIN_WORKER_FILENAME: &str = "imcodes-remote-desktop-worker.exe";
pub const REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX: &str = ".manifest.json";
pub const REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME: &str = "imcodes-virtual-display.zip";
pub const REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME: &str =
    "imcodes-virtual-display.manifest.json";
pub const REMOTE_DESKTOP_LINUX_WORKER_FILENAME: &str = "imcodes-linux-remote-desktop-worker";
pub const REMOTE_DESKTOP_LINUX_PLATFORM_DIR: &str = "linux-x64";

pub fn is_remote_desktop_feature_enabled() -> bool {
    match std::env::var("IMCODES_REMOTE_DESKTOP_ENABLED") {
        Ok(val) => !matches!(
            val.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "no" | "off"
        ),
        Err(_) => true,
    }
}

pub fn is_valid_rd_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= REMOTE_DESKTOP_LIMIT_ID_BYTES
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_valid_rd_capability(value: &str) -> bool {
    value.len() == REMOTE_DESKTOP_LIMIT_CAPABILITY_LEN
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_valid_sha256_lower(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn computer_use_log_path(state_dir: &Path) -> PathBuf {
    state_dir.join("logs").join(COMPUTER_USE_LOG_FILENAME)
}

fn contains_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    haystack
        .as_bytes()
        .windows(needle.len())
        .any(|w| w.eq_ignore_ascii_case(needle.as_bytes()))
}

fn redact_token_after_marker(text: &str, marker: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let marker_bytes = marker.as_bytes();
    let mut idx = 0usize;
    while idx < bytes.len() {
        if idx + marker_bytes.len() <= bytes.len()
            && bytes[idx..idx + marker_bytes.len()].eq_ignore_ascii_case(marker_bytes)
        {
            out.push_str(&text[idx..idx + marker_bytes.len()]);
            idx += marker_bytes.len();
            while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
                out.push(bytes[idx] as char);
                idx += 1;
            }
            out.push_str("[REDACTED]");
            let consume_token = |pos: &mut usize| {
                while *pos < bytes.len() {
                    let b = bytes[*pos];
                    if b.is_ascii_whitespace()
                        || matches!(b, b';' | b',' | b'"' | b'\'' | b')' | b']' | b'}')
                    {
                        break;
                    }
                    *pos += 1;
                }
            };
            consume_token(&mut idx);
            // SDP `a=fingerprint:<alg> <hex>` carries a two-token hash + hex pair.
            if marker.eq_ignore_ascii_case("a=fingerprint:")
                && idx < bytes.len()
                && bytes[idx] == b' '
            {
                idx += 1;
                consume_token(&mut idx);
            }
        } else if let Some(ch) = text[idx..].chars().next() {
            out.push(ch);
            idx += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

/// Scrubs control characters, newlines, bearer tokens, SDP fingerprints/ICE secrets,
/// and credential/token values, then bounds the UTF-8 byte length cleanly.
pub fn sanitize_diag_text(raw: &str, max_bytes: usize) -> String {
    if raw.is_empty() || max_bytes == 0 {
        return String::new();
    }
    let mut cleaned = String::with_capacity(raw.len().min(max_bytes * 2));
    for ch in raw.chars() {
        if ch == '\r' || ch == '\n' || ch == '\t' {
            if !cleaned.ends_with(' ') {
                cleaned.push(' ');
            }
        } else if !ch.is_control() {
            cleaned.push(ch);
        }
    }
    for marker in [
        "Bearer ",
        "a=fingerprint:",
        "a=ice-pwd:",
        "a=ice-ufrag:",
        "capability=",
        "credential=",
        "password=",
        "secret=",
        "token=",
        "nonce=",
    ] {
        if contains_ignore_ascii_case(&cleaned, marker) {
            cleaned = redact_token_after_marker(&cleaned, marker);
        }
    }
    let trimmed = cleaned.trim();
    if trimmed.len() <= max_bytes {
        return trimmed.to_string();
    }
    let mut end = max_bytes.saturating_sub(3);
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...", &trimmed[..end])
}

/// Extracts a safe `key=value` entry from allowlisted diagnostic detail strings.
pub fn extract_diag_kv(detail: &str, key: &str) -> Option<String> {
    let sanitized = sanitize_allowlisted_terminal_detail(detail)?;
    for segment in sanitized.split(';') {
        let seg = segment.trim();
        if let Some((k, v)) = seg.split_once('=') {
            if k.trim() == key {
                let val = v.trim();
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiagErrorSummary {
    pub category: &'static str,
    pub code: Option<String>,
    pub byte_len: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BoundedStderrSummary {
    pub category: &'static str,
    pub code: Option<String>,
    pub byte_len: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiagPipeTarget {
    Worker,
    ComputerUse,
}

fn is_strict_diag_machine_code(token: &str) -> bool {
    const ALLOWED_MACHINE_PREFIXES: &[&str] = &[
        "invalid_tool",
        "invalid_arguments",
        "invalid_request",
        "invalid_json",
        "authority_revoked",
        "open_computer_use_helper_unavailable",
        "open_computer_use_mcp_stdin_missing",
        "open_computer_use_mcp_stdout_missing",
        "open_computer_use_mcp_exited",
        "open_computer_use_mcp_timeout",
        "open_computer_use_spawn_failed",
        "named_pipe_connect_timeout",
        "named_pipe_handshake_dropped",
        "named_pipe_create",
        "named_pipe_connect",
        "windows_worker_spawn",
        "prepare_system_session_launch",
        "spawn_system_worker",
        "spawn_same_session_fallback",
        "worker_recycled",
        "worker_failed",
        "idle_dirty",
        "access_paused",
        "timeout",
        "broken_pipe",
        "eof",
        "stallms",
        "hresult",
    ];
    const ALLOWED_SUBCODES: &[&str] = &[
        "initialize",
        "tools_call",
        "tools/call",
        "spawn",
        "connect",
        "handshake",
        "timeout",
        "eof",
    ];
    let (prefix, subcode) = match token.split_once(':') {
        Some((p, s)) => (p, Some(s)),
        None => (token, None),
    };
    if !ALLOWED_MACHINE_PREFIXES.contains(&prefix) {
        return false;
    }
    match (prefix, subcode) {
        (_, None) => true,
        ("stallms", Some(digits)) => {
            !digits.is_empty() && digits.len() <= 16 && digits.bytes().all(|b| b.is_ascii_digit())
        }
        ("hresult", Some(hex)) => {
            hex.starts_with("0x")
                && hex.len() > 2
                && hex.len() <= 18
                && hex[2..].bytes().all(|b| b.is_ascii_hexdigit())
        }
        (_, Some(sub)) => ALLOWED_SUBCODES.contains(&sub),
    }
}

fn contains_sensitive_or_structured_marker(lower: &str) -> (&'static str, bool) {
    if lower.contains("data:image/")
        || lower.contains(";base64,")
        || lower.contains("ivborw0kggo")
        || lower.contains("/9j/4aaqskzjrg")
    {
        return ("image_payload_suppressed", true);
    }
    if lower.contains("bearer ")
        || lower.contains("eyj")
        || lower.contains("sk-")
        || lower.contains("a=fingerprint:")
        || lower.contains("a=ice-pwd:")
        || lower.contains("a=ice-ufrag:")
        || lower.contains("capability=")
        || lower.contains("credential=")
        || lower.contains("password=")
        || lower.contains("secret=")
        || lower.contains("token=")
        || lower.contains("nonce=")
        || lower.contains("api_key")
        || lower.contains("apikey")
    {
        return ("auth_or_token_redacted", true);
    }
    let trimmed = lower.trim_start();
    if trimmed.starts_with('{') || trimmed.starts_with('[') || lower.contains("\":\"") {
        return ("json_payload_suppressed", true);
    }
    ("", false)
}

/// Maps any raw error string strictly to an allowlisted category + optional allowlisted machine code.
/// Unknown free-form text, JSON payloads, images, clipboard content, and credentials are dropped.
pub fn summarize_diag_error(raw: &str) -> DiagErrorSummary {
    let byte_len = raw.len();
    let lower = raw.to_ascii_lowercase();
    let (sensitive_cat, sensitive_hit) = contains_sensitive_or_structured_marker(&lower);
    let category = if sensitive_hit {
        sensitive_cat
    } else if lower.contains("authority_revoked") {
        "authority_revoked"
    } else if lower.contains("timeout") || lower.contains("timed_out") || lower.contains("timed out") {
        "timeout"
    } else if lower.contains("exited")
        || lower.contains("broken pipe")
        || lower.contains("broken_pipe")
        || lower.contains("eof")
    {
        "helper_exited"
    } else if lower.contains("spawn") {
        "spawn_failed"
    } else if lower.contains("named_pipe") || lower.contains("pipe") {
        "pipe_io"
    } else if lower.contains("permission")
        || lower.contains("access denied")
        || lower.contains("access_denied")
        || lower.contains("unauthorized")
        || lower.contains("eacces")
        || lower.contains("eperm")
    {
        "permission_denied"
    } else if lower.contains("not_found")
        || lower.contains("not found")
        || lower.contains("unavailable")
        || lower.contains("enoent")
        || lower.contains("missing")
    {
        "target_not_found"
    } else if lower.contains("invalid_") || lower.contains("bad_") || lower.contains("malformed") {
        "invalid_request"
    } else if lower.contains("protocol") || lower.contains("jsonrpc") || lower.contains("mcp") {
        "protocol_error"
    } else {
        "internal_error"
    };

    let code = if sensitive_hit {
        None
    } else {
        let head = lower
            .trim()
            .split(|c: char| c.is_whitespace() || matches!(c, '=' | '{' | '[' | '"' | '\'' | '\\' | '?' | '&'))
            .next()
            .unwrap_or("")
            .trim_end_matches(':');
        if is_strict_diag_machine_code(head) {
            Some(head.to_string())
        } else {
            let prefix_only = head.split(':').next().unwrap_or("");
            if is_strict_diag_machine_code(prefix_only) {
                Some(prefix_only.to_string())
            } else {
                None
            }
        }
    };

    DiagErrorSummary {
        category,
        code,
        byte_len,
    }
}

fn extract_hex_hresult(lower: &str) -> Option<String> {
    let bytes = lower.as_bytes();
    let mut i = 0usize;
    while i + 3 <= bytes.len() {
        if bytes[i] == b'0' && bytes[i + 1] == b'x' {
            let start = i;
            let mut end = i + 2;
            while end < bytes.len() && bytes[end].is_ascii_hexdigit() && (end - start) <= 18 {
                end += 1;
            }
            if end > i + 2 && (end == bytes.len() || !bytes[end].is_ascii_alphanumeric()) {
                return Some(lower[start..end].to_string());
            }
        }
        i += 1;
    }
    None
}

/// Classifies one bounded raw stderr/stdout chunk strictly into static category/code metadata.
/// Never retains or returns arbitrary stderr text.
pub fn classify_bounded_stderr_chunk(raw_line: &[u8], truncated: bool) -> BoundedStderrSummary {
    let byte_len = raw_line.len();
    let lossy = String::from_utf8_lossy(raw_line);
    let lower = lossy.to_ascii_lowercase();
    let (sensitive_cat, sensitive_hit) = contains_sensitive_or_structured_marker(&lower);
    let category = if sensitive_hit {
        sensitive_cat
    } else if lower.contains("dxgi") || lower.contains("duplication") || lower.contains("desktop") {
        "dxgi_capture"
    } else if lower.contains("mf_h264") || lower.contains("mft") || lower.contains("encoder") || lower.contains("codec") {
        "mf_encoder"
    } else if lower.contains("ice") || lower.contains("stun") || lower.contains("turn") || lower.contains("webrtc") {
        "webrtc_ice"
    } else if lower.contains("uia") || lower.contains("accessibility") || lower.contains("automation") {
        "uia_tree"
    } else if lower.contains("cdp") || lower.contains("playwright") || lower.contains("chromium") || lower.contains("browser") {
        "cdp_browser"
    } else if lower.contains("timeout") || lower.contains("timed out") || lower.contains("timed_out") {
        "timeout"
    } else if lower.contains("permission") || lower.contains("access denied") || lower.contains("unauthorized") {
        "permission_denied"
    } else if lower.contains("pipe") || lower.contains("broken_pipe") || lower.contains("eof") {
        "pipe_io"
    } else if lower.contains("panic") || lower.contains("fatal") || lower.contains("abort") || lower.contains("segfault") {
        "panic_or_fatal"
    } else if lower.contains("error") || lower.contains("failed") || lower.contains("err:") {
        "helper_error"
    } else if lower.contains("warn") {
        "helper_warning"
    } else {
        "helper_stderr"
    };
    let code = if sensitive_hit {
        None
    } else if let Some(hr) = extract_hex_hresult(&lower) {
        Some(format!("hresult:{hr}"))
    } else {
        summarize_diag_error(&lower).code
    };
    BoundedStderrSummary {
        category,
        code,
        byte_len,
        truncated,
    }
}

fn is_safe_diag_token(s: &str, max_len: usize, allow_colon_slash: bool) -> bool {
    !s.is_empty()
        && s.len() <= max_len
        && s.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(b, b'_' | b'-' | b'.')
                || (allow_colon_slash && matches!(b, b':' | b'\\' | b',' | b'='))
        })
}

/// Parses and rebuilds semicolon-delimited diagnostic detail strictly from allowlisted keys and
/// validated values, dropping any unknown keys or arbitrary text.
pub fn sanitize_allowlisted_terminal_detail(raw: &str) -> Option<String> {
    let scrubbed = sanitize_diag_text(raw, REMOTE_DESKTOP_LIMIT_ERROR_DETAIL_BYTES);
    if scrubbed.is_empty() {
        return None;
    }
    let mut parts: Vec<String> = Vec::new();
    for segment in scrubbed.split(';') {
        let seg = segment.trim();
        if seg.is_empty() {
            continue;
        }
        let Some((k_raw, v_raw)) = seg.split_once('=') else {
            continue;
        };
        let k = k_raw.trim();
        let v = v_raw.trim();
        if v.is_empty() {
            continue;
        }
        let formatted = match k {
            "subReason" | "wire" | "peer" | "ice" | "iceGather" | "path" | "capture" => {
                if is_safe_diag_token(v, 32, false) {
                    format!("{k}={v}")
                } else {
                    continue;
                }
            }
            "src" => {
                if is_safe_diag_token(v, 48, false) {
                    format!("{k}={v}")
                } else {
                    continue;
                }
            }
            "frames" | "bytes" | "stallMs" | "resets" | "fails" => {
                if v.len() <= 24 && v.bytes().all(|b| b.is_ascii_digit()) {
                    format!("{k}={v}")
                } else {
                    continue;
                }
            }
            "hr" => {
                if v.starts_with("0x")
                    && v.len() > 2
                    && v.len() <= 18
                    && v[2..].bytes().all(|b| b.is_ascii_hexdigit())
                {
                    format!("hr={v}")
                } else {
                    continue;
                }
            }
            "ch" => {
                if v == "none"
                    || (v.len() <= 128
                        && v.split(',').all(|entry| {
                            entry.split_once('=').is_some_and(|(ch_k, ch_v)| {
                                matches!(
                                    ch_k,
                                    "control"
                                        | "keyboard"
                                        | "pointer"
                                        | "imcodes-rd-control"
                                        | "imcodes-rd-keyboard"
                                        | "imcodes-rd-pointer"
                                ) && matches!(
                                    ch_v,
                                    "connecting" | "open" | "closing" | "closed" | "unknown" | "null"
                                )
                            })
                        }))
                {
                    format!("ch={v}")
                } else {
                    continue;
                }
            }
            "enc" => {
                if is_safe_diag_token(v, 48, true) && !v.contains('\\') && !v.contains('=') {
                    format!("enc={v}")
                } else {
                    continue;
                }
            }
            "cap" => {
                if v == "none" {
                    "cap=none".to_string()
                } else if let Some(rest) = v.strip_prefix("capture=") {
                    if is_safe_diag_token(rest, 24, false) {
                        format!("cap=capture={rest}")
                    } else {
                        continue;
                    }
                } else if (v.starts_with("dxgi(") || v.starts_with("gdi("))
                    && v.ends_with(')')
                    && v.len() <= 96
                    && v.bytes().all(|b| {
                        b.is_ascii_alphanumeric()
                            || matches!(b, b'(' | b')' | b',' | b'=' | b':' | b'_' | b'-')
                    })
                {
                    format!("cap={v}")
                } else {
                    continue;
                }
            }
            "err" => {
                let err_summary = summarize_diag_error(v);
                if let Some(code) = err_summary.code {
                    format!("err={code}")
                } else {
                    format!("err={}", err_summary.category)
                }
            }
            _ => continue,
        };
        parts.push(formatted);
    }
    if parts.is_empty() {
        None
    } else {
        Some(sanitize_diag_text(
            &parts.join(";"),
            REMOTE_DESKTOP_LIMIT_ERROR_DETAIL_BYTES,
        ))
    }
}

static DIAG_LOG_WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn diag_log_lock() -> std::sync::MutexGuard<'static, ()> {
    DIAG_LOG_WRITE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn rotate_log_files_locked(log_path: &Path) -> Result<(), String> {
    for idx in (1..=EDGE_DIAG_LOG_MAX_BACKUPS).rev() {
        let dst = log_path.with_extension(format!("log.{idx}"));
        let src = if idx == 1 {
            log_path.to_path_buf()
        } else {
            log_path.with_extension(format!("log.{}", idx - 1))
        };
        if src.exists() {
            if dst.exists() {
                fs::remove_file(&dst).map_err(|e| format!("diag_log_remove:{e}"))?;
            }
            fs::rename(&src, &dst).map_err(|e| format!("diag_log_rename:{e}"))?;
        }
    }
    Ok(())
}

fn insert_allowlisted_diag_field(obj: &mut serde_json::Map<String, Value>, k: &str, v: Value) {
    match k {
        "detail" => {
            if let Some(s) = v.as_str() {
                if let Some(safe) = sanitize_allowlisted_terminal_detail(s) {
                    obj.insert("detail".to_string(), Value::String(safe));
                }
            }
        }
        "error" => {
            if let Some(s) = v.as_str() {
                let summary = summarize_diag_error(s);
                obj.entry("errorCategory".to_string())
                    .or_insert_with(|| Value::String(summary.category.to_string()));
                if let Some(code) = summary.code {
                    obj.entry("errorCode".to_string())
                        .or_insert_with(|| Value::String(code));
                }
                obj.entry("errorByteLen".to_string())
                    .or_insert_with(|| serde_json::json!(summary.byte_len));
            }
        }
        "connectionGeneration" | "workerPid" | "pid" | "exitCode" | "signal" | "uptimeMs"
        | "closeDurationMs" | "stallMs" | "sourceFrames" | "outboundBytes" | "cohortEpoch"
        | "durationMs" | "errorByteLen" | "byteLen" | "overflowLines" | "overflowBytes"
        | "resets" | "fails" => {
            if v.is_number() || v.is_null() {
                obj.insert(k.to_string(), v);
            }
        }
        "secureConsole" | "forcedKill" | "waitTimedOut" | "alreadyExited" | "cancelled" | "ok"
        | "truncated" | "timedOut" | "wasHardware" | "fallbackRequested"
        | "switchedToSoftware" => {
            if v.is_boolean() || v.is_null() {
                obj.insert(k.to_string(), v);
            }
        }
        "mode" | "sessionId" | "stdio" | "closeReason" | "clientId" | "stage" | "reason"
        | "terminalReason" | "subReason" | "source" | "workerEvent" | "peerState" | "iceState"
        | "iceGatheringState" | "channel" | "state" | "path" | "preset" | "action" | "tool"
        | "correlationId" | "ownerKey" | "direction" | "msgType" | "exceptionCode" | "module"
        | "moduleOffset" | "errorCategory" | "errorCode" | "category" | "stream" | "hresult"
        | "wireReason" | "fallbackState" => {
            if let Some(s) = v.as_str() {
                if is_safe_diag_token(s, 128, true) && !s.contains('\\') && !s.contains('=') {
                    obj.insert(k.to_string(), Value::String(s.to_string()));
                } else {
                    let clean = sanitize_diag_text(s, 128);
                    if !clean.is_empty() && is_safe_diag_token(&clean, 128, false) {
                        obj.insert(k.to_string(), Value::String(clean));
                    }
                }
            }
        }
        "desktop" => {
            if let Some(s) = v.as_str() {
                if matches!(s, r"winsta0\default" | r"winsta0\Winlogon")
                    || is_safe_diag_token(s, 64, false)
                {
                    obj.insert("desktop".to_string(), Value::String(s.to_string()));
                }
            }
        }
        "binary" => {
            if let Some(s) = v.as_str() {
                let basename = Path::new(s)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(s);
                if is_safe_diag_token(basename, 64, false) {
                    obj.insert("binary".to_string(), Value::String(basename.to_string()));
                }
            }
        }
        _ => {}
    }
}

pub fn append_bounded_jsonl_event_with_limit(
    log_path: &Path,
    event: &str,
    details: Value,
    max_bytes: u64,
) -> bool {
    if max_bytes == 0 {
        return false;
    }
    let ts_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let safe_event = sanitize_diag_text(event, 128);
    let event_name = if is_safe_diag_token(&safe_event, 64, false) {
        safe_event
    } else {
        "diag_event".to_string()
    };
    let mut obj = serde_json::Map::new();
    obj.insert("version".to_string(), serde_json::json!(1));
    obj.insert("timestampMs".to_string(), serde_json::json!(ts_ms));
    obj.insert("event".to_string(), Value::String(event_name));
    if let Value::Object(extra) = details {
        for (k, v) in extra {
            if matches!(k.as_str(), "version" | "timestampMs" | "event") {
                continue;
            }
            insert_allowlisted_diag_field(&mut obj, &k, v);
        }
    }
    let mut encoded = match serde_json::to_string(&Value::Object(obj.clone())) {
        Ok(s) => format!("{s}\n"),
        Err(_) => return false,
    };
    if (encoded.len() as u64) > max_bytes {
        obj.remove("detail");
        encoded = match serde_json::to_string(&Value::Object(obj)) {
            Ok(s) => format!("{s}\n"),
            Err(_) => return false,
        };
        if (encoded.len() as u64) > max_bytes {
            return false;
        }
    }
    let _guard = diag_log_lock();
    if let Some(parent) = log_path.parent() {
        if fs::create_dir_all(parent).is_err() {
            return false;
        }
    }
    let existing_len = match fs::metadata(log_path) {
        Ok(m) => m.len(),
        Err(e) if e.kind() == ErrorKind::NotFound => 0,
        Err(_) => return false,
    };
    let needed = encoded.len() as u64;
    if existing_len > 0 && existing_len.saturating_add(needed) > max_bytes {
        if rotate_log_files_locked(log_path).is_err() {
            return false;
        }
        let post_rotate_len = match fs::metadata(log_path) {
            Ok(m) => m.len(),
            Err(e) if e.kind() == ErrorKind::NotFound => 0,
            Err(_) => return false,
        };
        if post_rotate_len.saturating_add(needed) > max_bytes {
            return false;
        }
    }
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_ALL: u32 = 0x0000_0001 | 0x0000_0002 | 0x0000_0004;
        opts.share_mode(FILE_SHARE_ALL);
    }
    let Ok(mut file) = opts.open(log_path) else {
        return false;
    };
    if file.write_all(encoded.as_bytes()).is_err() {
        return false;
    }
    let _ = file.flush();
    true
}

pub fn append_rotated_jsonl_event(log_path: &Path, event: &str, details: Value) {
    let _ = append_bounded_jsonl_event_with_limit(
        log_path,
        event,
        details,
        EDGE_DIAG_LOG_MAX_BYTES,
    );
}

pub fn append_computer_use_diagnostic_event(state_dir: &Path, event: &str, details: Value) {
    let log_path = computer_use_log_path(state_dir);
    append_rotated_jsonl_event(&log_path, event, details);
}

/// Spawns a bounded fixed-buffer pipe drainer (`[u8; 4096]` chunk reads, 2KB line scan limit)
/// shared between Windows RD worker stdio and OCU helper stderr. Never logs untrusted free text.
pub fn spawn_bounded_diag_pipe_drain<R>(
    mut reader: R,
    state_dir: Option<PathBuf>,
    target: DiagPipeTarget,
    stream: &'static str,
    context_fields: Value,
) -> tokio::task::JoinHandle<()>
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    const MAX_LINE_SCAN_BYTES: usize = 2048;
    tokio::spawn(async move {
        let mut chunk = [0u8; 4096];
        let mut line_buf: Vec<u8> = Vec::with_capacity(256);
        let mut overflowing = false;
        let mut current_line_bytes: usize = 0;
        let mut total_bytes: u64 = 0;
        let mut total_lines: u64 = 0;
        let mut overflow_lines: u64 = 0;
        let mut emitted_events: u64 = 0;

        let emit_record = |event_name: &str, extra_pairs: Vec<(&str, Value)>| {
            let Some(dir) = state_dir.as_deref() else {
                return;
            };
            let mut obj = serde_json::Map::new();
            if let Value::Object(ref ctx) = context_fields {
                for (k, v) in ctx {
                    obj.insert(k.clone(), v.clone());
                }
            }
            obj.insert("stream".to_string(), Value::String(stream.to_string()));
            for (k, v) in extra_pairs {
                obj.insert(k.to_string(), v);
            }
            let payload = Value::Object(obj);
            match target {
                DiagPipeTarget::Worker => {
                    windows_session::append_worker_diagnostic_event(dir, event_name, payload);
                }
                DiagPipeTarget::ComputerUse => {
                    append_computer_use_diagnostic_event(dir, event_name, payload);
                }
            }
        };

        let flush_line = |buf: &mut Vec<u8>,
                          is_overflow: &mut bool,
                          line_bytes: &mut usize,
                          total_lines: &mut u64,
                          overflow_lines: &mut u64,
                          emitted_events: &mut u64| {
            if *line_bytes == 0 {
                buf.clear();
                *is_overflow = false;
                return;
            }
            let summary = classify_bounded_stderr_chunk(buf, *is_overflow);
            let actual_len = *line_bytes;
            *total_lines = total_lines.saturating_add(1);
            if *is_overflow {
                *overflow_lines = overflow_lines.saturating_add(1);
            }
            buf.clear();
            *is_overflow = false;
            *line_bytes = 0;

            *emitted_events = emitted_events.saturating_add(1);
            let line_event = match target {
                DiagPipeTarget::Worker => "worker_stdio",
                DiagPipeTarget::ComputerUse => "ocu_helper_stderr",
            };
            let mut pairs = vec![
                ("category", Value::String(summary.category.to_string())),
                ("byteLen", serde_json::json!(actual_len)),
                ("truncated", serde_json::json!(summary.truncated)),
            ];
            if let Some(code) = summary.code {
                pairs.push(("errorCode", Value::String(code)));
            }
            emit_record(line_event, pairs);
        };

        loop {
            match reader.read(&mut chunk).await {
                Ok(0) => {
                    flush_line(
                        &mut line_buf,
                        &mut overflowing,
                        &mut current_line_bytes,
                        &mut total_lines,
                        &mut overflow_lines,
                        &mut emitted_events,
                    );
                    let eof_event = match target {
                        DiagPipeTarget::Worker => "worker_stdio_eof",
                        DiagPipeTarget::ComputerUse => "ocu_helper_stderr_eof",
                    };
                    emit_record(
                        eof_event,
                        vec![
                            ("byteLen", serde_json::json!(total_bytes)),
                            ("overflowLines", serde_json::json!(overflow_lines)),
                        ],
                    );
                    break;
                }
                Ok(n) => {
                    total_bytes = total_bytes.saturating_add(n as u64);
                    for &b in &chunk[..n] {
                        if b == b'\n' || b == b'\r' {
                            flush_line(
                                &mut line_buf,
                                &mut overflowing,
                                &mut current_line_bytes,
                                &mut total_lines,
                                &mut overflow_lines,
                                &mut emitted_events,
                            );
                        } else {
                            current_line_bytes = current_line_bytes.saturating_add(1);
                            if !overflowing {
                                if line_buf.len() < MAX_LINE_SCAN_BYTES {
                                    line_buf.push(b);
                                } else {
                                    overflowing = true;
                                }
                            }
                        }
                    }
                }
                Err(_) => {
                    flush_line(
                        &mut line_buf,
                        &mut overflowing,
                        &mut current_line_bytes,
                        &mut total_lines,
                        &mut overflow_lines,
                        &mut emitted_events,
                    );
                    break;
                }
            }
        }
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NodeAuthorityContextUpdate {
    Current {
        host_id: String,
        daemon_generation: u64,
    },
    Unavailable {
        daemon_generation: u64,
    },
}

/// Validates `remote_desktop.node_context.current` / `unavailable` frames using the
/// exact key-set and field invariants of `shared/remote-desktop-access.ts`.
pub fn validate_node_authority_context(val: &Value) -> Result<NodeAuthorityContextUpdate, &'static str> {
    let obj = val.as_object().ok_or("invalid_object")?;
    let msg_type = obj.get("type").and_then(|v| v.as_str()).ok_or("missing_type")?;
    match msg_type {
        REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT => {
            if obj.len() != 3 {
                return Err("unexpected_keys");
            }
            let host_id = obj
                .get("hostId")
                .and_then(|v| v.as_str())
                .filter(|s| is_valid_rd_id(s))
                .ok_or("invalid_host_id")?;
            let daemon_generation = obj
                .get("daemonGeneration")
                .and_then(|v| v.as_u64())
                .ok_or("invalid_daemon_generation")?;
            Ok(NodeAuthorityContextUpdate::Current {
                host_id: host_id.to_string(),
                daemon_generation,
            })
        }
        REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE => {
            if obj.len() != 2 {
                return Err("unexpected_keys");
            }
            let daemon_generation = obj
                .get("daemonGeneration")
                .and_then(|v| v.as_u64())
                .ok_or("invalid_daemon_generation")?;
            Ok(NodeAuthorityContextUpdate::Unavailable { daemon_generation })
        }
        _ => Err("unsupported_type"),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ControlledNodeAutoUnlockCommand {
    Set {
        request_id: String,
        secret: String,
    },
    Clear {
        request_id: String,
    },
}

/// Validates `controlled_node.auto_unlock` frames matching `shared/controlled-node-auto-unlock.ts`.
pub fn validate_auto_unlock_command(val: &Value) -> Option<ControlledNodeAutoUnlockCommand> {
    let obj = val.as_object()?;
    if obj.get("type").and_then(|v| v.as_str()) != Some(CONTROLLED_NODE_AUTO_UNLOCK_MSG) {
        return None;
    }
    let request_id = obj.get("requestId").and_then(|v| v.as_str())?;
    if request_id.is_empty()
        || request_id.chars().count() > CONTROLLED_NODE_AUTO_UNLOCK_MAX_REQUEST_ID_CHARS
    {
        return None;
    }
    let action = obj.get("action").and_then(|v| v.as_str())?;
    match action {
        "set" => {
            if obj.len() != 4 {
                return None;
            }
            let secret = obj.get("secret").and_then(|v| v.as_str())?;
            if secret.is_empty()
                || secret.chars().count() > CONTROLLED_NODE_AUTO_UNLOCK_MAX_SECRET_CHARS
            {
                return None;
            }
            Some(ControlledNodeAutoUnlockCommand::Set {
                request_id: request_id.to_string(),
                secret: secret.to_string(),
            })
        }
        "clear" => {
            if obj.len() != 3 || obj.contains_key("secret") {
                return None;
            }
            Some(ControlledNodeAutoUnlockCommand::Clear {
                request_id: request_id.to_string(),
            })
        }
        _ => None,
    }
}

pub fn is_symlink_path(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
}

pub fn has_symlink_component_from(root: &Path, target: &Path) -> bool {
    if is_symlink_path(root) {
        return true;
    }
    if let Ok(rel) = target.strip_prefix(root) {
        let mut cur = root.to_path_buf();
        for comp in rel.components() {
            cur.push(comp);
            if is_symlink_path(&cur) {
                return true;
            }
        }
        false
    } else {
        is_symlink_path(target)
    }
}

fn has_exact_keys(
    obj: &serde_json::Map<String, Value>,
    required: &[&str],
    optional: &[&str],
) -> bool {
    if required.iter().any(|k| !obj.contains_key(*k)) {
        return false;
    }
    let allowed: HashSet<&str> = required.iter().chain(optional.iter()).copied().collect();
    obj.keys().all(|k| allowed.contains(k.as_str()))
}

fn is_bounded_str(val: Option<&Value>, max_bytes: usize) -> bool {
    val.and_then(|v| v.as_str())
        .is_some_and(|s| !s.is_empty() && s.len() <= max_bytes)
}

fn is_access_mode(val: Option<&Value>) -> bool {
    matches!(val.and_then(|v| v.as_str()), Some("view" | "control"))
}

fn is_valid_stop_origin(val: Option<&Value>) -> bool {
    matches!(
        val.and_then(|v| v.as_str()),
        Some(
            "user_close"
                | "panel_unmount"
                | "wall_remove"
                | "wall_close"
                | "workspace_host_close"
                | "workspace_close"
                | "app_sign_out"
                | "app_unmount"
                | "standalone_unmount"
                | "manager_reconnect"
                | "execution_endpoint_change"
                | "guest_unmount"
                | "guest_retry"
                | "start_failure"
        )
    )
}

fn is_valid_terminal_reason(val: Option<&Value>) -> bool {
    matches!(
        val.and_then(|v| v.as_str()),
        Some(
            "stopped_by_controller"
                | "stopped_by_local_user"
                | "capability_unavailable"
                | "unsupported_platform"
                | "authority_revoked"
                | "authority_expired"
                | "lease_expired"
                | "idle_timeout"
                | "execution_disabled"
                | "browser_disconnected"
                | "daemon_replaced"
                | "worker_failed"
                | "headless_display"
                | "media_unavailable"
                | "negotiation_timeout"
                | "peer_failed"
                | "protected_desktop"
                | "session_limit"
                | "protocol_error"
                | "internal_error"
        )
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IceUrlKind {
    Stun,
    Turn,
}

fn parse_ice_url_kind(url: &str) -> Option<IceUrlKind> {
    if url.is_empty()
        || url.len() > REMOTE_DESKTOP_LIMIT_ICE_SERVER_URL_BYTES
        || url.chars().any(char::is_whitespace)
    {
        return None;
    }
    let (scheme, rest) = url.split_once(':')?;
    if rest.is_empty() || rest.starts_with(':') {
        return None;
    }
    if scheme.eq_ignore_ascii_case("stun") || scheme.eq_ignore_ascii_case("stuns") {
        Some(IceUrlKind::Stun)
    } else if scheme.eq_ignore_ascii_case("turn") || scheme.eq_ignore_ascii_case("turns") {
        Some(IceUrlKind::Turn)
    } else {
        None
    }
}

fn is_valid_ice_server_entry(val: &Value) -> bool {
    if let Some(s) = val.as_str() {
        return parse_ice_url_kind(s).is_some();
    }
    let Some(obj) = val.as_object() else {
        return false;
    };
    if !has_exact_keys(obj, &["urls"], &["username", "credential"]) {
        return false;
    }
    let url_strs: Vec<&str> = match obj.get("urls") {
        Some(Value::String(s)) => vec![s.as_str()],
        Some(Value::Array(arr)) => {
            if arr.is_empty() || arr.len() > REMOTE_DESKTOP_LIMIT_ICE_SERVER_URLS_PER_ENTRY {
                return false;
            }
            let Some(strs) = arr.iter().map(|u| u.as_str()).collect::<Option<Vec<_>>>() else {
                return false;
            };
            strs
        }
        _ => return false,
    };
    let mut has_stun = false;
    let mut has_turn = false;
    for url in url_strs {
        match parse_ice_url_kind(url) {
            Some(IceUrlKind::Stun) => has_stun = true,
            Some(IceUrlKind::Turn) => has_turn = true,
            None => return false,
        }
    }
    if has_stun && has_turn {
        return false;
    }
    if has_turn {
        is_bounded_str(
            obj.get("username"),
            REMOTE_DESKTOP_LIMIT_ICE_SERVER_USERNAME_BYTES,
        ) && is_bounded_str(
            obj.get("credential"),
            REMOTE_DESKTOP_LIMIT_ICE_SERVER_CREDENTIAL_BYTES,
        )
    } else {
        !obj.contains_key("username") && !obj.contains_key("credential")
    }
}

fn has_session_correlation(obj: &serde_json::Map<String, Value>) -> bool {
    obj.get("requestId")
        .and_then(|v| v.as_str())
        .is_some_and(is_valid_rd_id)
        && obj
            .get("sessionId")
            .and_then(|v| v.as_str())
            .is_some_and(is_valid_rd_id)
        && obj
            .get("capability")
            .and_then(|v| v.as_str())
            .is_some_and(is_valid_rd_capability)
}

pub(crate) fn sanitize_remote_desktop_log_type(msg_type: &str) -> &'static str {
    match msg_type {
        REMOTE_DESKTOP_MSG_PREPARE => REMOTE_DESKTOP_MSG_PREPARE,
        REMOTE_DESKTOP_MSG_LEASE => REMOTE_DESKTOP_MSG_LEASE,
        REMOTE_DESKTOP_MSG_MODE_STATE => REMOTE_DESKTOP_MSG_MODE_STATE,
        REMOTE_DESKTOP_MSG_MODE_SET => REMOTE_DESKTOP_MSG_MODE_SET,
        REMOTE_DESKTOP_MSG_OFFER => REMOTE_DESKTOP_MSG_OFFER,
        REMOTE_DESKTOP_MSG_ANSWER => REMOTE_DESKTOP_MSG_ANSWER,
        REMOTE_DESKTOP_MSG_ICE => REMOTE_DESKTOP_MSG_ICE,
        REMOTE_DESKTOP_MSG_CANCEL => REMOTE_DESKTOP_MSG_CANCEL,
        REMOTE_DESKTOP_MSG_STOP => REMOTE_DESKTOP_MSG_STOP,
        REMOTE_DESKTOP_MSG_STATUS => REMOTE_DESKTOP_MSG_STATUS,
        REMOTE_DESKTOP_MSG_RENEGOTIATE => REMOTE_DESKTOP_MSG_RENEGOTIATE,
        REMOTE_DESKTOP_MSG_TERMINAL => REMOTE_DESKTOP_MSG_TERMINAL,
        _ => "unknown_remote_desktop",
    }
}

pub(crate) fn format_rejected_remote_desktop_command_log(
    msg_type: &str,
    reason: &'static str,
) -> String {
    format!(
        "imcodes-edge: rejected malformed remote_desktop command type={} reason={reason}",
        sanitize_remote_desktop_log_type(msg_type)
    )
}

/// Normalizes already-validated daemon commands into worker-compatible wire JSON
/// (specifically expanding tolerant `{ "urls": "<str>" }` ICE entries into 1-element arrays
/// required by native worker `ParseIceServers`).
pub(crate) fn normalize_daemon_command_for_worker(mut cmd: Value) -> Value {
    if cmd.get("type").and_then(|v| v.as_str()) != Some(REMOTE_DESKTOP_MSG_PREPARE) {
        return cmd;
    }
    if let Some(entries) = cmd.get_mut("iceServers").and_then(|v| v.as_array_mut()) {
        for entry in entries.iter_mut() {
            if let Some(obj) = entry.as_object_mut() {
                if let Some(Value::String(url)) = obj.get("urls").cloned() {
                    obj.insert("urls".to_string(), Value::Array(vec![Value::String(url)]));
                }
            }
        }
    }
    cmd
}

/// Validates an inbound `remote_desktop.*` daemon command matching `validateRemoteDesktopDaemonCommand`.
pub fn validate_daemon_command(value: &Value) -> Result<(), &'static str> {
    let Some(obj) = value.as_object() else {
        return Err("not_object");
    };
    let Some(msg_type) = obj.get("type").and_then(|v| v.as_str()) else {
        return Err("missing_type");
    };

    match msg_type {
        REMOTE_DESKTOP_MSG_PREPARE => {
            if !has_exact_keys(
                obj,
                &[
                    "type",
                    "requestId",
                    "sessionId",
                    "capability",
                    "expiresAt",
                    "leaseExpiresAt",
                    "daemonGeneration",
                    "mode",
                    "inputEpoch",
                    "iceServers",
                ],
                &["routeGeneration", "reconnectAttempt", "relayBitrateCapBps"],
            ) || !has_session_correlation(obj)
            {
                return Err("prepare_shape");
            }
            let expires_at = obj
                .get("expiresAt")
                .and_then(|v| v.as_u64())
                .filter(|&n| n > 0)
                .ok_or("prepare_expires_at")?;
            let lease_expires_at = obj
                .get("leaseExpiresAt")
                .and_then(|v| v.as_u64())
                .filter(|&n| n > 0 && n <= expires_at)
                .ok_or("prepare_lease_expires_at")?;
            let _ = lease_expires_at;
            if obj
                .get("daemonGeneration")
                .and_then(|v| v.as_u64())
                .is_none_or(|n| n == 0)
            {
                return Err("prepare_generation");
            }
            if !is_access_mode(obj.get("mode")) {
                return Err("prepare_mode");
            }
            let mode = obj.get("mode").and_then(|v| v.as_str()).unwrap_or("");
            let input_epoch = obj
                .get("inputEpoch")
                .and_then(|v| v.as_u64())
                .ok_or("prepare_epoch")?;
            if (mode == "view" && input_epoch != 0) || (mode == "control" && input_epoch == 0) {
                return Err("prepare_epoch_mode_mismatch");
            }
            let Some(ice) = obj.get("iceServers").and_then(|v| v.as_array()) else {
                return Err("prepare_ice_servers");
            };
            if ice.len() > REMOTE_DESKTOP_LIMIT_ICE_SERVER_ENTRIES
                || !ice.iter().all(is_valid_ice_server_entry)
            {
                return Err("prepare_ice_server_entry");
            }
            if let Some(cap) = obj.get("relayBitrateCapBps") {
                let Some(n) = cap.as_u64() else {
                    return Err("prepare_bitrate_cap");
                };
                if !(REMOTE_DESKTOP_LIMIT_MIN_BITRATE_CAP_BPS
                    ..=REMOTE_DESKTOP_LIMIT_MAX_BITRATE_CAP_BPS)
                    .contains(&n)
                {
                    return Err("prepare_bitrate_cap_range");
                }
            }
            if let Some(rg) = obj.get("routeGeneration") {
                if rg.as_u64().is_none() {
                    return Err("prepare_route_gen");
                }
            }
            if let Some(ra) = obj.get("reconnectAttempt") {
                if ra
                    .as_u64()
                    .is_none_or(|n| n > REMOTE_DESKTOP_LIMIT_MAX_RECONNECT_ATTEMPTS)
                {
                    return Err("prepare_reconnect_attempt");
                }
            }
            Ok(())
        }
        REMOTE_DESKTOP_MSG_LEASE => {
            if !has_exact_keys(
                obj,
                &[
                    "type",
                    "requestId",
                    "sessionId",
                    "capability",
                    "leaseExpiresAt",
                    "daemonGeneration",
                    "mode",
                    "inputEpoch",
                ],
                &["routeGeneration"],
            ) || !has_session_correlation(obj)
            {
                return Err("lease_shape");
            }
            if obj
                .get("leaseExpiresAt")
                .and_then(|v| v.as_u64())
                .is_none_or(|n| n == 0)
                || obj
                    .get("daemonGeneration")
                    .and_then(|v| v.as_u64())
                    .is_none_or(|n| n == 0)
                || !is_access_mode(obj.get("mode"))
            {
                return Err("lease_fields");
            }
            let mode = obj.get("mode").and_then(|v| v.as_str()).unwrap_or("");
            let epoch = obj
                .get("inputEpoch")
                .and_then(|v| v.as_u64())
                .ok_or("lease_epoch")?;
            if mode == "control" && epoch == 0 {
                return Err("lease_control_zero_epoch");
            }
            if let Some(rg) = obj.get("routeGeneration") {
                if rg.as_u64().is_none() {
                    return Err("lease_route_gen");
                }
            }
            Ok(())
        }
        REMOTE_DESKTOP_MSG_MODE_STATE => {
            if !has_exact_keys(
                obj,
                &[
                    "type",
                    "requestId",
                    "sessionId",
                    "capability",
                    "mode",
                    "inputEpoch",
                    "reason",
                ],
                &[],
            ) || !has_session_correlation(obj)
                || !is_access_mode(obj.get("mode"))
            {
                return Err("mode_state_shape");
            }
            let mode = obj.get("mode").and_then(|v| v.as_str()).unwrap_or("");
            let epoch = obj
                .get("inputEpoch")
                .and_then(|v| v.as_u64())
                .ok_or("mode_state_epoch")?;
            if mode == "control" && epoch == 0 {
                return Err("mode_state_control_zero_epoch");
            }
            if !matches!(
                obj.get("reason").and_then(|v| v.as_str()),
                Some("initial" | "user_selected" | "authority_lost")
            ) {
                return Err("mode_state_reason");
            }
            Ok(())
        }
        REMOTE_DESKTOP_MSG_OFFER => {
            if !has_exact_keys(
                obj,
                &["type", "requestId", "sessionId", "capability", "sdp"],
                &[],
            ) || !has_session_correlation(obj)
                || !is_bounded_str(obj.get("sdp"), REMOTE_DESKTOP_LIMIT_SDP_BYTES)
            {
                return Err("offer_shape");
            }
            Ok(())
        }
        REMOTE_DESKTOP_MSG_ICE => {
            if !has_exact_keys(
                obj,
                &[
                    "type",
                    "requestId",
                    "sessionId",
                    "capability",
                    "candidate",
                    "mid",
                ],
                &[],
            ) || !has_session_correlation(obj)
                || obj
                    .get("candidate")
                    .and_then(|v| v.as_str())
                    .is_none_or(|c| c.len() > REMOTE_DESKTOP_LIMIT_ICE_CANDIDATE_BYTES)
                || !is_bounded_str(obj.get("mid"), REMOTE_DESKTOP_LIMIT_ICE_MID_BYTES)
            {
                return Err("ice_shape");
            }
            Ok(())
        }
        REMOTE_DESKTOP_MSG_CANCEL => {
            if !has_exact_keys(obj, &["type", "requestId", "sessionId", "capability"], &[])
                || !has_session_correlation(obj)
            {
                return Err("cancel_shape");
            }
            Ok(())
        }
        REMOTE_DESKTOP_MSG_STOP => {
            if (has_exact_keys(obj, &["type", "requestId", "sessionId", "capability"], &[])
                || (has_exact_keys(
                    obj,
                    &[
                        "type",
                        "requestId",
                        "sessionId",
                        "capability",
                        "stopOrigin",
                    ],
                    &["aggregateBytesReceived"],
                ) && is_valid_stop_origin(obj.get("stopOrigin"))
                    && obj
                        .get("aggregateBytesReceived")
                        .is_none_or(|v| v.as_u64().is_some())))
                && has_session_correlation(obj)
            {
                Ok(())
            } else {
                Err("stop_shape")
            }
        }
        _ => Err("unsupported_daemon_command"),
    }
}

/// Validates an outbound worker/daemon `remote_desktop.*` message matching `validateRemoteDesktopDaemonMessage`.
pub fn validate_daemon_message(value: &Value) -> Result<(), &'static str> {
    let Some(obj) = value.as_object() else {
        return Err("not_object");
    };
    let Some(msg_type) = obj.get("type").and_then(|v| v.as_str()) else {
        return Err("missing_type");
    };
    match msg_type {
        REMOTE_DESKTOP_MSG_ANSWER => {
            if !has_exact_keys(
                obj,
                &["type", "requestId", "sessionId", "capability", "sdp"],
                &[],
            ) || !has_session_correlation(obj)
                || !is_bounded_str(obj.get("sdp"), REMOTE_DESKTOP_LIMIT_SDP_BYTES)
            {
                return Err("answer_shape");
            }
            Ok(())
        }
        REMOTE_DESKTOP_MSG_ICE => {
            if !has_exact_keys(
                obj,
                &[
                    "type",
                    "requestId",
                    "sessionId",
                    "capability",
                    "candidate",
                    "mid",
                ],
                &[],
            ) || !has_session_correlation(obj)
                || obj
                    .get("candidate")
                    .and_then(|v| v.as_str())
                    .is_none_or(|c| c.len() > REMOTE_DESKTOP_LIMIT_ICE_CANDIDATE_BYTES)
                || !is_bounded_str(obj.get("mid"), REMOTE_DESKTOP_LIMIT_ICE_MID_BYTES)
            {
                return Err("ice_shape");
            }
            Ok(())
        }
        REMOTE_DESKTOP_MSG_MODE_STATE => validate_daemon_command(value),
        REMOTE_DESKTOP_MSG_STATUS => {
            if !has_exact_keys(
                obj,
                &[
                    "type",
                    "requestId",
                    "sessionId",
                    "capability",
                    "mode",
                    "inputEpoch",
                    "state",
                    "inputEnabled",
                ],
                &[
                    "route",
                    "selectedDisplayId",
                    "layoutRevision",
                    "viewerCount",
                    "controllerCount",
                    "signInScreen",
                    "unlockAvailable",
                    "autoUnlockSucceeded",
                    "inputBlocked",
                    "atomicButtonClick",
                    "qualityPreference",
                    "qualityUltra",
                    "qualityFpsUncapped",
                    "peerConnected",
                    "dataChannelsReady",
                    "mediaStarted",
                    "firstFramePresented",
                ],
            ) || !has_session_correlation(obj)
                || !is_access_mode(obj.get("mode"))
            {
                return Err("status_shape");
            }
            if !matches!(
                obj.get("state").and_then(|v| v.as_str()),
                Some(
                    "authorizing"
                        | "preparing"
                        | "connecting"
                        | "direct"
                        | "relayed"
                        | "switching_display"
                        | "reconnecting"
                        | "stopping"
                        | "stopped"
                        | "failed"
                )
            ) {
                return Err("status_state");
            }
            let mode = obj.get("mode").and_then(|v| v.as_str()).unwrap_or("");
            let epoch = obj
                .get("inputEpoch")
                .and_then(|v| v.as_u64())
                .ok_or("status_epoch")?;
            let input_enabled = obj
                .get("inputEnabled")
                .and_then(|v| v.as_bool())
                .ok_or("status_input_enabled")?;
            if input_enabled && (mode != "control" || epoch == 0) {
                return Err("status_input_enabled_invariant");
            }
            if let Some(route) = obj.get("route") {
                if !matches!(route.as_str(), Some("lan_direct" | "direct" | "relay")) {
                    return Err("status_route");
                }
            }
            if let Some(blocked) = obj.get("inputBlocked") {
                if input_enabled
                    || !matches!(
                        blocked.as_str(),
                        Some(
                            "no_control"
                                | "channels"
                                | "awaiting_frame"
                                | "select_display"
                                | "input_unavailable"
                        )
                    )
                {
                    return Err("status_input_blocked");
                }
            }
            let has_disp = obj.contains_key("selectedDisplayId");
            let has_rev = obj.contains_key("layoutRevision");
            if has_disp != has_rev {
                return Err("status_display_pair");
            }
            if has_disp
                && (!is_bounded_str(
                    obj.get("selectedDisplayId"),
                    REMOTE_DESKTOP_LIMIT_DISPLAY_ID_BYTES,
                ) || obj
                    .get("layoutRevision")
                    .and_then(|v| v.as_u64())
                    .is_none_or(|n| n == 0))
            {
                return Err("status_display_fields");
            }
            if let Some(vc) = obj.get("viewerCount") {
                if vc
                    .as_u64()
                    .is_none_or(|n| n > REMOTE_DESKTOP_LIMIT_MAX_PER_MACHINE)
                {
                    return Err("status_viewer_count");
                }
            }
            if let Some(cc) = obj.get("controllerCount") {
                if cc
                    .as_u64()
                    .is_none_or(|n| n > REMOTE_DESKTOP_LIMIT_MAX_PER_MACHINE)
                {
                    return Err("status_controller_count");
                }
            }
            if let (Some(vc), Some(cc)) = (
                obj.get("viewerCount").and_then(|v| v.as_u64()),
                obj.get("controllerCount").and_then(|v| v.as_u64()),
            ) {
                if cc > vc {
                    return Err("status_controller_exceeds_viewer");
                }
            }
            for bool_field in [
                "signInScreen",
                "unlockAvailable",
                "atomicButtonClick",
                "qualityPreference",
                "qualityUltra",
                "qualityFpsUncapped",
                "peerConnected",
                "dataChannelsReady",
                "mediaStarted",
                "firstFramePresented",
            ] {
                if let Some(val) = obj.get(bool_field) {
                    if !val.is_boolean() {
                        return Err("status_bool_field");
                    }
                }
            }
            if let Some(val) = obj.get("autoUnlockSucceeded") {
                if val.as_bool() != Some(true) {
                    return Err("status_auto_unlock_succeeded");
                }
            }
            Ok(())
        }
        REMOTE_DESKTOP_MSG_RENEGOTIATE => {
            if !has_exact_keys(obj, &["type", "requestId", "sessionId", "capability"], &[])
                || !has_session_correlation(obj)
            {
                return Err("renegotiate_shape");
            }
            Ok(())
        }
        REMOTE_DESKTOP_MSG_TERMINAL => {
            if !has_exact_keys(
                obj,
                &["type", "requestId", "sessionId", "capability", "reason"],
                &["detail"],
            ) || !has_session_correlation(obj)
                || !is_valid_terminal_reason(obj.get("reason"))
            {
                return Err("terminal_shape");
            }
            if let Some(detail) = obj.get("detail") {
                if !detail
                    .as_str()
                    .is_some_and(|s| !s.is_empty() && s.len() <= REMOTE_DESKTOP_LIMIT_ERROR_DETAIL_BYTES)
                {
                    return Err("terminal_detail");
                }
            }
            Ok(())
        }
        _ => Err("unsupported_daemon_message"),
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalTrafficBytes {
    pub bytes_sent: u64,
    pub bytes_received: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalTrafficRecord {
    pub id: String,
    pub label: String,
    pub connected_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<u64>,
    pub bytes_sent: u64,
    pub bytes_received: u64,
    pub measured: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalTrafficHistory {
    pub total: LocalTrafficBytes,
    pub connections: Vec<LocalTrafficRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub persistence_error: Option<bool>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalPanelConnection {
    pub id: String,
    pub label: String,
    pub connected_at: u64,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub traffic: Option<LocalTrafficBytes>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalPanelConsentRequest {
    pub approval_id: String,
    pub requester_label: String,
    pub mode: String,
    pub created_at: u64,
    pub deadline_at: u64,
    pub remaining_ms: u64,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalPanelPasswordState {
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub policy: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub claimed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default)]
    pub busy: bool,
    #[serde(default)]
    pub has_stored_password: bool,
    #[serde(default)]
    pub remote_control_locked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedConsentRequest {
    pub approval_id: String,
    pub host_id: String,
    pub mode: String,
    pub requester_label: String,
    pub created_at: u64,
    pub deadline_at: u64,
    pub daemon_generation: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedConsentCancel {
    pub approval_id: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedLocalPasswordState {
    pub request_id: Option<String>,
    pub ok: bool,
    pub error: Option<String>,
    pub host_id: Option<String>,
    pub daemon_generation: u64,
    pub enabled: bool,
    pub policy: Option<String>,
    pub expires_at: Option<u64>,
    pub generation: Option<u64>,
    pub claimed: Option<bool>,
}

pub fn is_valid_consent_decision(decision: &str) -> bool {
    matches!(decision, "approved" | "denied")
}

pub fn is_valid_local_password_policy(policy: &str) -> bool {
    matches!(policy, "once" | "1h" | "1d" | "permanent")
}

pub fn sanitize_known_local_password_error(err: &str) -> &'static str {
    match err {
        "password_too_short" => "password_too_short",
        "password_too_long" => "password_too_long",
        "password_invalid_chars" => "password_invalid_chars",
        "invalid_policy" => "invalid_policy",
        "not_ready" => "not_ready",
        "offline" => "offline",
        "disconnected" => "disconnected",
        "auth_revoked" => "auth_revoked",
        "reauthenticated" => "reauthenticated",
        "timeout" => "timeout",
        "host_mismatch" => "host_mismatch",
        "daemon_generation_changed" => "daemon_generation_changed",
        "rate_limited" => "rate_limited",
        "unsupported" => "unsupported",
        "unsupported_in_edge_build" => "unsupported_in_edge_build",
        "remote_control_locked" => "remote_control_locked",
        "already_configured" => "already_configured",
        "stale_generation" => "stale_generation",
        "not_found" => "not_found",
        "too_weak" => "too_weak",
        "unavailable" => "unavailable",
        "local_password_failed" => "local_password_failed",
        _ => "local_password_failed",
    }
}

pub fn sanitize_known_consent_error(err: &str) -> &'static str {
    match err {
        "invalid_approval_id" => "invalid_approval_id",
        "invalid_decision" => "invalid_decision",
        "access_paused" => "access_paused",
        "consent_expired" => "consent_expired",
        "daemon_generation_changed" => "daemon_generation_changed",
        "offline" => "offline",
        "unsupported_in_edge_build" => "unsupported_in_edge_build",
        _ => "action_failed",
    }
}

fn validate_local_password_secret_with_max(
    password: &str,
    max_bytes: usize,
) -> Result<(), &'static str> {
    let len = password.chars().count();
    if len < REMOTE_DESKTOP_LOCAL_PASSWORD_MIN_BYTES {
        return Err("password_too_short");
    }
    if len > max_bytes {
        return Err("password_too_long");
    }
    if !password.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("password_invalid_chars");
    }
    Ok(())
}

pub fn validate_local_password_secret(password: &str) -> Result<(), &'static str> {
    validate_local_password_secret_with_max(password, REMOTE_DESKTOP_LOCAL_PASSWORD_MAX_BYTES)
}

pub fn validate_legacy_or_current_local_password_secret(
    password: &str,
) -> Result<(), &'static str> {
    validate_local_password_secret_with_max(
        password,
        REMOTE_DESKTOP_LOCAL_PASSWORD_LEGACY_MAX_BYTES,
    )
}

pub fn validate_consent_request(value: &Value) -> Result<ValidatedConsentRequest, &'static str> {
    let obj = value.as_object().ok_or("consent_object")?;
    if !has_exact_keys(
        obj,
        &[
            "type",
            "approvalId",
            "hostId",
            "mode",
            "requesterLabel",
            "createdAt",
            "deadlineAt",
            "daemonGeneration",
        ],
        &[],
    ) {
        return Err("consent_shape");
    }
    if obj.get("type").and_then(|v| v.as_str()) != Some(REMOTE_DESKTOP_CONSENT_MSG_REQUEST) {
        return Err("consent_type");
    }
    let approval_id = obj
        .get("approvalId")
        .and_then(|v| v.as_str())
        .filter(|s| is_valid_rd_id(s))
        .ok_or("consent_approval_id")?;
    let host_id = obj
        .get("hostId")
        .and_then(|v| v.as_str())
        .filter(|s| is_valid_rd_id(s))
        .ok_or("consent_host_id")?;
    if !is_access_mode(obj.get("mode")) {
        return Err("consent_mode");
    }
    let mode = obj.get("mode").and_then(|v| v.as_str()).unwrap_or("");
    let requester_label = obj
        .get("requesterLabel")
        .and_then(|v| v.as_str())
        .filter(|s| {
            !s.trim().is_empty()
                && s.len() <= REMOTE_DESKTOP_CONSENT_REQUESTER_LABEL_BYTES
                && !s.chars().any(char::is_control)
        })
        .ok_or("consent_requester_label")?;
    let created_at = obj
        .get("createdAt")
        .and_then(|v| v.as_u64())
        .filter(|&n| n > 0 && n <= REMOTE_DESKTOP_MAX_SAFE_INTEGER)
        .ok_or("consent_created_at")?;
    let deadline_at = obj
        .get("deadlineAt")
        .and_then(|v| v.as_u64())
        .filter(|&n| n > created_at && n <= REMOTE_DESKTOP_MAX_SAFE_INTEGER)
        .ok_or("consent_deadline_at")?;
    let daemon_generation = obj
        .get("daemonGeneration")
        .and_then(|v| v.as_u64())
        .filter(|&n| n > 0 && n <= REMOTE_DESKTOP_MAX_SAFE_INTEGER)
        .ok_or("consent_daemon_generation")?;
    Ok(ValidatedConsentRequest {
        approval_id: approval_id.to_string(),
        host_id: host_id.to_string(),
        mode: mode.to_string(),
        requester_label: requester_label.to_string(),
        created_at,
        deadline_at,
        daemon_generation,
    })
}

pub fn validate_consent_cancel(value: &Value) -> Result<ValidatedConsentCancel, &'static str> {
    let obj = value.as_object().ok_or("consent_cancel_object")?;
    if !has_exact_keys(obj, &["type", "approvalId", "reason"], &[]) {
        return Err("consent_cancel_shape");
    }
    if obj.get("type").and_then(|v| v.as_str()) != Some(REMOTE_DESKTOP_CONSENT_MSG_CANCEL) {
        return Err("consent_cancel_type");
    }
    let approval_id = obj
        .get("approvalId")
        .and_then(|v| v.as_str())
        .filter(|s| is_valid_rd_id(s))
        .ok_or("consent_cancel_approval_id")?;
    let reason = obj
        .get("reason")
        .and_then(|v| v.as_str())
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 64
                && s.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
        })
        .ok_or("consent_cancel_reason")?;
    Ok(ValidatedConsentCancel {
        approval_id: approval_id.to_string(),
        reason: reason.to_string(),
    })
}

fn opt_non_null_field<'a>(
    obj: &'a serde_json::Map<String, Value>,
    key: &str,
) -> Option<&'a Value> {
    match obj.get(key) {
        None | Some(Value::Null) => None,
        Some(v) => Some(v),
    }
}

pub fn validate_local_password_state(
    value: &Value,
) -> Result<ValidatedLocalPasswordState, &'static str> {
    let obj = value.as_object().ok_or("local_password_state_object")?;
    if !has_exact_keys(
        obj,
        &["type", "ok", "daemonGeneration", "enabled"],
        &[
            "requestId",
            "error",
            "hostId",
            "policy",
            "expiresAt",
            "generation",
            "claimed",
        ],
    ) {
        return Err("local_password_state_shape");
    }
    if obj.get("type").and_then(|v| v.as_str()) != Some(REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE) {
        return Err("local_password_state_type");
    }
    let request_id = match opt_non_null_field(obj, "requestId") {
        None => None,
        Some(v) => Some(
            v.as_str()
                .filter(|s| is_valid_rd_id(s))
                .ok_or("local_password_state_request_id")?
                .to_string(),
        ),
    };
    let ok = obj
        .get("ok")
        .and_then(|v| v.as_bool())
        .ok_or("local_password_state_ok")?;
    let error = match opt_non_null_field(obj, "error") {
        None => None,
        Some(v) => Some(
            v.as_str()
                .map(|s| sanitize_known_local_password_error(s).to_string())
                .ok_or("local_password_state_error")?,
        ),
    };
    let host_id = match opt_non_null_field(obj, "hostId") {
        None => None,
        Some(v) => Some(
            v.as_str()
                .filter(|s| is_valid_rd_id(s))
                .ok_or("local_password_state_host_id")?
                .to_string(),
        ),
    };
    let daemon_generation = obj
        .get("daemonGeneration")
        .and_then(|v| v.as_u64())
        .filter(|&n| n > 0 && n <= REMOTE_DESKTOP_MAX_SAFE_INTEGER)
        .ok_or("local_password_state_daemon_generation")?;
    let enabled = obj
        .get("enabled")
        .and_then(|v| v.as_bool())
        .ok_or("local_password_state_enabled")?;
    let policy = match opt_non_null_field(obj, "policy") {
        None => None,
        Some(v) => Some(
            v.as_str()
                .filter(|s| is_valid_local_password_policy(s))
                .ok_or("local_password_state_policy")?
                .to_string(),
        ),
    };
    let expires_at = match opt_non_null_field(obj, "expiresAt") {
        None => None,
        Some(v) => Some(
            v.as_u64()
                .filter(|&n| n > 0 && n <= REMOTE_DESKTOP_MAX_SAFE_INTEGER)
                .ok_or("local_password_state_expires_at")?,
        ),
    };
    let generation = match opt_non_null_field(obj, "generation") {
        None => None,
        Some(v) => Some(
            v.as_u64()
                .filter(|&n| n <= REMOTE_DESKTOP_MAX_SAFE_INTEGER)
                .ok_or("local_password_state_generation")?,
        ),
    };
    let claimed = match opt_non_null_field(obj, "claimed") {
        None => None,
        Some(v) => Some(v.as_bool().ok_or("local_password_state_claimed")?),
    };
    Ok(ValidatedLocalPasswordState {
        request_id,
        ok,
        error,
        host_id,
        daemon_generation,
        enabled,
        policy,
        expires_at,
        generation,
        claimed,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedWorkerTraffic {
    pub request_id: String,
    pub session_id: String,
    pub capability: String,
    pub transport_id: String,
    pub bytes_sent: u64,
    pub bytes_received: u64,
}

pub fn add_traffic_bytes(left: u64, right: u64) -> u64 {
    left.saturating_add(right).min(REMOTE_DESKTOP_MAX_SAFE_INTEGER)
}

/// Validates local worker traffic telemetry matching `shared/remote-desktop-traffic.ts`.
pub fn validate_worker_traffic(value: &Value) -> Result<ValidatedWorkerTraffic, &'static str> {
    let obj = value.as_object().ok_or("traffic_object")?;
    if !has_exact_keys(
        obj,
        &[
            "type",
            "requestId",
            "sessionId",
            "capability",
            "transportId",
            "bytesSent",
            "bytesReceived",
        ],
        &[],
    ) || !has_session_correlation(obj)
    {
        return Err("traffic_shape");
    }
    if obj.get("type").and_then(|v| v.as_str()) != Some(REMOTE_DESKTOP_TRAFFIC_WORKER_MSG) {
        return Err("traffic_type");
    }
    let transport_id = obj
        .get("transportId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty() && s.len() <= 256)
        .ok_or("traffic_transport_id")?;
    let bytes_sent = obj
        .get("bytesSent")
        .and_then(|v| v.as_u64())
        .filter(|&n| n <= REMOTE_DESKTOP_MAX_SAFE_INTEGER)
        .ok_or("traffic_bytes_sent")?;
    let bytes_received = obj
        .get("bytesReceived")
        .and_then(|v| v.as_u64())
        .filter(|&n| n <= REMOTE_DESKTOP_MAX_SAFE_INTEGER)
        .ok_or("traffic_bytes_received")?;
    Ok(ValidatedWorkerTraffic {
        request_id: obj["requestId"].as_str().unwrap_or("").to_string(),
        session_id: obj["sessionId"].as_str().unwrap_or("").to_string(),
        capability: obj["capability"].as_str().unwrap_or("").to_string(),
        transport_id: transport_id.to_string(),
        bytes_sent,
        bytes_received,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_prepare(ice_servers: Value) -> Value {
        json!({
            "type": REMOTE_DESKTOP_MSG_PREPARE,
            "requestId": "req_ice_1",
            "sessionId": "sid_ice_1",
            "capability": "a".repeat(REMOTE_DESKTOP_LIMIT_CAPABILITY_LEN),
            "expiresAt": 9_999_999_999_999u64,
            "leaseExpiresAt": 9_999_999_999_999u64,
            "daemonGeneration": 1,
            "mode": "control",
            "inputEpoch": 1,
            "iceServers": ice_servers,
        })
    }

    #[test]
    fn validate_daemon_command_accepts_server_string_stun_and_turn_ice_servers() {
        let max_turn_url = format!("turns:{}", "a".repeat(2048 - 6));
        assert_eq!(max_turn_url.len(), 2048);
        let payload = sample_prepare(json!([
            "stun:stun.cloudflare.com:3478",
            "stuns:stun.example.com:5349",
            {
                "urls": ["turn:turn.example.com:3478?transport=udp", max_turn_url],
                "username": "u".repeat(256),
                "credential": "c".repeat(512),
            },
            {
                "urls": "stun:stun-single.example.com:3478",
            }
        ]));
        assert_eq!(validate_daemon_command(&payload), Ok(()));
    }

    #[test]
    fn validate_daemon_command_accepts_extended_relay_bitrate_cap_up_to_80mbps() {
        for valid_cap in [350_000u64, 15_000_000, 30_000_000, 80_000_000] {
            let mut payload = sample_prepare(json!(["stun:stun.cloudflare.com:3478"]));
            payload["relayBitrateCapBps"] = json!(valid_cap);
            assert_eq!(
                validate_daemon_command(&payload),
                Ok(()),
                "expected relayBitrateCapBps={valid_cap} to be accepted"
            );
        }
        for invalid_cap in [250_000u64, 349_999, 80_000_001] {
            let mut payload = sample_prepare(json!(["stun:stun.cloudflare.com:3478"]));
            payload["relayBitrateCapBps"] = json!(invalid_cap);
            assert_eq!(
                validate_daemon_command(&payload),
                Err("prepare_bitrate_cap_range"),
                "expected relayBitrateCapBps={invalid_cap} to be rejected"
            );
        }
    }

    #[test]
    fn validate_daemon_command_rejects_malformed_ice_server_boundaries() {
        let oversized_url = format!("stun:{}", "a".repeat(2049 - 5));
        assert_eq!(oversized_url.len(), 2049);
        let invalid_cases = vec![
            json!(["stun:stun.example.com:3478 "]),
            json!(["stun:stun.example.com\n:3478"]),
            json!(["stun:"]),
            json!(["stun::3478"]),
            json!(["http:stun.example.com:3478"]),
            json!([oversized_url]),
            json!([{ "urls": [] }]),
            json!([{ "urls": ["stun:a.example:3478"], "extra": 1 }]),
            json!([{ "urls": ["stun:a.example:3478"], "username": "u", "credential": "c" }]),
            json!([{ "urls": ["stun:a.example:3478"], "username": Value::Null }]),
            json!([{ "urls": ["turn:b.example:3478"], "username": "u" }]),
            json!([{ "urls": ["turn:b.example:3478"], "username": "", "credential": "c" }]),
            json!([{ "urls": ["turn:b.example:3478"], "username": "u".repeat(257), "credential": "c" }]),
            json!([{ "urls": ["turn:b.example:3478"], "username": "u", "credential": "c".repeat(513) }]),
            json!([{ "urls": ["stun:a.example:3478", "turn:b.example:3478"], "username": "u", "credential": "c" }]),
            json!((0..9).map(|i| format!("stun:s{i}.example.com:3478")).collect::<Vec<_>>()),
        ];

        for bad_ice in invalid_cases {
            let payload = sample_prepare(bad_ice.clone());
            assert_eq!(
                validate_daemon_command(&payload),
                Err("prepare_ice_server_entry"),
                "expected rejection for {bad_ice}"
            );
        }
    }

    #[test]
    fn normalize_and_log_helpers_preserve_contract_and_redact_unknown_types() {
        let cmd = sample_prepare(json!([
            "stun:stun.cloudflare.com:3478",
            { "urls": "stun:single.example.com:3478" },
            { "urls": ["turn:t.example.com:3478"], "username": "u", "credential": "c" },
        ]));
        let normalized = normalize_daemon_command_for_worker(cmd);
        assert_eq!(normalized["iceServers"][0], json!("stun:stun.cloudflare.com:3478"));
        assert_eq!(normalized["iceServers"][1]["urls"], json!(["stun:single.example.com:3478"]));
        assert_eq!(normalized["iceServers"][2]["urls"], json!(["turn:t.example.com:3478"]));

        assert_eq!(
            format_rejected_remote_desktop_command_log("remote_desktop.prepare", "prepare_ice_server_entry"),
            "imcodes-edge: rejected malformed remote_desktop command type=remote_desktop.prepare reason=prepare_ice_server_entry"
        );
        let secret_log = format_rejected_remote_desktop_command_log(
            "remote_desktop.secret_cap_leak_tok_123",
            "unsupported_daemon_command",
        );
        assert_eq!(
            secret_log,
            "imcodes-edge: rejected malformed remote_desktop command type=unknown_remote_desktop reason=unsupported_daemon_command"
        );
        assert!(!secret_log.contains("secret_cap_leak"));
    }

    fn sample_status_base() -> Value {
        json!({
            "type": REMOTE_DESKTOP_MSG_STATUS,
            "requestId": "req_status_1",
            "sessionId": "sid_status_1",
            "capability": "a".repeat(REMOTE_DESKTOP_LIMIT_CAPABILITY_LEN),
            "mode": "control",
            "inputEpoch": 1,
            "state": "direct",
            "inputEnabled": true,
        })
    }

    #[test]
    fn validate_daemon_message_accepts_realistic_windows_macos_and_linux_status_routes() {
        for route in ["lan_direct", "direct", "relay"] {
            let state = if route == "relay" { "relayed" } else { "direct" };
            let win_payload = json!({
                "type": REMOTE_DESKTOP_MSG_STATUS,
                "requestId": "req_win_1",
                "sessionId": "sid_win_1",
                "capability": "a".repeat(REMOTE_DESKTOP_LIMIT_CAPABILITY_LEN),
                "mode": "control",
                "inputEpoch": 2,
                "state": state,
                "route": route,
                "peerConnected": true,
                "dataChannelsReady": true,
                "mediaStarted": true,
                "firstFramePresented": true,
                "selectedDisplayId": "\\\\.\\DISPLAY1",
                "layoutRevision": 3,
                "inputEnabled": true,
                "atomicButtonClick": true,
                "qualityPreference": true,
                "qualityUltra": true,
                "qualityFpsUncapped": true,
                "signInScreen": true,
                "unlockAvailable": true,
                "autoUnlockSucceeded": true,
            });
            assert_eq!(
                validate_daemon_message(&win_payload),
                Ok(()),
                "windows payload with route={route} should be accepted"
            );

            let mac_payload = json!({
                "type": REMOTE_DESKTOP_MSG_STATUS,
                "requestId": "req_mac_1",
                "sessionId": "sid_mac_1",
                "capability": "a".repeat(REMOTE_DESKTOP_LIMIT_CAPABILITY_LEN),
                "mode": "control",
                "inputEpoch": 1,
                "state": state,
                "route": route,
                "signInScreen": false,
                "unlockAvailable": false,
                "peerConnected": true,
                "dataChannelsReady": true,
                "mediaStarted": true,
                "firstFramePresented": true,
                "inputEnabled": true,
                "atomicButtonClick": true,
                "qualityPreference": true,
                "qualityUltra": true,
                "qualityFpsUncapped": true,
                "viewerCount": 1,
                "controllerCount": 1,
                "selectedDisplayId": "69733248",
                "layoutRevision": 1,
                "autoUnlockSucceeded": true,
            });
            assert_eq!(
                validate_daemon_message(&mac_payload),
                Ok(()),
                "macos payload with route={route} should be accepted"
            );
        }

        // Linux worker omits `route` completely.
        let linux_payload = json!({
            "type": REMOTE_DESKTOP_MSG_STATUS,
            "requestId": "req_lin_1",
            "sessionId": "sid_lin_1",
            "capability": "a".repeat(REMOTE_DESKTOP_LIMIT_CAPABILITY_LEN),
            "mode": "control",
            "inputEpoch": 1,
            "state": "direct",
            "peerConnected": true,
            "dataChannelsReady": true,
            "qualityPreference": true,
            "qualityUltra": true,
            "qualityFpsUncapped": true,
            "mediaStarted": true,
            "firstFramePresented": true,
            "inputEnabled": true,
            "selectedDisplayId": "0",
            "layoutRevision": 1,
        });
        assert_eq!(validate_daemon_message(&linux_payload), Ok(()));

        // Realistic view / inputBlocked payload with `route: "direct"`.
        let blocked_view_payload = json!({
            "type": REMOTE_DESKTOP_MSG_STATUS,
            "requestId": "req_view_1",
            "sessionId": "sid_view_1",
            "capability": "a".repeat(REMOTE_DESKTOP_LIMIT_CAPABILITY_LEN),
            "mode": "view",
            "inputEpoch": 0,
            "state": "direct",
            "route": "direct",
            "peerConnected": true,
            "dataChannelsReady": true,
            "mediaStarted": true,
            "firstFramePresented": true,
            "viewerCount": 1,
            "controllerCount": 0,
            "inputEnabled": false,
            "inputBlocked": "no_control",
        });
        assert_eq!(validate_daemon_message(&blocked_view_payload), Ok(()));
    }

    #[test]
    fn validate_daemon_message_rejects_invalid_routes_and_preserves_status_invariants() {
        for bad_route in [json!("direct_p2p"), json!(""), json!("unknown"), json!(123), Value::Null] {
            let mut payload = sample_status_base();
            payload["route"] = bad_route.clone();
            assert_eq!(
                validate_daemon_message(&payload),
                Err("status_route"),
                "expected status_route rejection for {bad_route}"
            );
        }

        let mut view_input = sample_status_base();
        view_input["mode"] = json!("view");
        assert_eq!(
            validate_daemon_message(&view_input),
            Err("status_input_enabled_invariant")
        );

        let mut zero_epoch = sample_status_base();
        zero_epoch["inputEpoch"] = json!(0);
        assert_eq!(
            validate_daemon_message(&zero_epoch),
            Err("status_input_enabled_invariant")
        );

        let mut blocked_with_input = sample_status_base();
        blocked_with_input["inputBlocked"] = json!("awaiting_frame");
        assert_eq!(
            validate_daemon_message(&blocked_with_input),
            Err("status_input_blocked")
        );

        let mut bad_counts = sample_status_base();
        bad_counts["viewerCount"] = json!(1);
        bad_counts["controllerCount"] = json!(2);
        assert_eq!(
            validate_daemon_message(&bad_counts),
            Err("status_controller_exceeds_viewer")
        );

        let mut half_display = sample_status_base();
        half_display["selectedDisplayId"] = json!("display-1");
        assert_eq!(
            validate_daemon_message(&half_display),
            Err("status_display_pair")
        );

        let mut bad_uncapped = sample_status_base();
        bad_uncapped["qualityFpsUncapped"] = json!("yes");
        assert_eq!(
            validate_daemon_message(&bad_uncapped),
            Err("status_bool_field")
        );
    }

    #[test]
    fn consent_and_local_password_validators_enforce_wire_contracts() {
        let valid_req = json!({
            "type": REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
            "approvalId": "appr_1",
            "hostId": "host_alpha",
            "mode": "control",
            "requesterLabel": "Alice (MacBook)",
            "createdAt": 1_700_000_000_000u64,
            "deadlineAt": 1_700_000_060_000u64,
            "daemonGeneration": 7,
        });
        let parsed = validate_consent_request(&valid_req).expect("valid consent request");
        assert_eq!(parsed.approval_id, "appr_1");
        assert_eq!(parsed.mode, "control");

        let mut bad_deadline = valid_req.clone();
        bad_deadline["deadlineAt"] = json!(1_700_000_000_000u64);
        assert_eq!(validate_consent_request(&bad_deadline), Err("consent_deadline_at"));

        let mut bad_mode = valid_req.clone();
        bad_mode["mode"] = json!("admin");
        assert_eq!(validate_consent_request(&bad_mode), Err("consent_mode"));

        let mut extra_key = valid_req.clone();
        extra_key["extra"] = json!(1);
        assert_eq!(validate_consent_request(&extra_key), Err("consent_shape"));

        assert!(validate_consent_cancel(&json!({
            "type": REMOTE_DESKTOP_CONSENT_MSG_CANCEL,
            "approvalId": "appr_1",
            "reason": "timeout",
        }))
        .is_ok());

        assert_eq!(validate_local_password_secret("7bytesa"), Err("password_too_short"));
        assert!(validate_local_password_secret("8bytesab").is_ok());
        assert!(validate_local_password_secret(&"a".repeat(32)).is_ok());
        assert_eq!(
            validate_local_password_secret(&"a".repeat(33)),
            Err("password_too_long")
        );
        assert!(validate_legacy_or_current_local_password_secret(&"a".repeat(33)).is_ok());
        assert!(validate_legacy_or_current_local_password_secret(&"a".repeat(256)).is_ok());
        assert_eq!(
            validate_legacy_or_current_local_password_secret(&"a".repeat(257)),
            Err("password_too_long")
        );
        assert_eq!(
            validate_legacy_or_current_local_password_secret("12bytes_abcd"),
            Err("password_invalid_chars")
        );
        assert_eq!(
            validate_local_password_secret("8bytes_a"),
            Err("password_invalid_chars")
        );
        assert_eq!(
            validate_local_password_secret("StrongPass!12"),
            Err("password_invalid_chars")
        );
        assert_eq!(
            validate_local_password_secret("valid_pass_\n_ctrl"),
            Err("password_invalid_chars")
        );

        let null_opt_state = json!({
            "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            "requestId": null,
            "ok": true,
            "error": null,
            "hostId": "host_alpha",
            "daemonGeneration": 3,
            "enabled": false,
            "policy": null,
            "expiresAt": null,
            "generation": 2,
            "claimed": false,
        });
        let parsed_state = validate_local_password_state(&null_opt_state).expect("valid state");
        assert!(parsed_state.ok);
        assert!(!parsed_state.enabled);
        assert!(parsed_state.policy.is_none());
    }

    #[tokio::test]
    async fn diag_logging_enforces_allowlist_prerotation_concurrency_and_fail_closed_rotation() {
        let dir = std::env::temp_dir().join(format!("rd_diag_bounds_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let log_path = dir.join("logs").join("bound-test.log");

        // 1. Concurrent multi-thread writes under a tight cap (512 bytes) never exceed max_bytes
        // and never produce .log.3 backups.
        let cap = 512u64;
        let mut handles = Vec::new();
        for t in 0..4u64 {
            let p = log_path.clone();
            handles.push(std::thread::spawn(move || {
                for i in 0..12u64 {
                    assert!(append_bounded_jsonl_event_with_limit(
                        &p,
                        "concurrent_diag",
                        serde_json::json!({
                            "connectionGeneration": t * 100 + i,
                            "detail": "subReason=media_stalled;src=transport.media_stall;ch=control=open,keyboard=open",
                            "line": "FREE_TEXT_SHOULD_BE_DROPPED",
                            "error": r#"worker_failed: {"text":"CLIPBOARD_JSON_SECRET"} data:image/png;base64,iVBORw0KGgo"#,
                        }),
                        cap,
                    ));
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        assert!(log_path.is_file());
        assert!(log_path.with_extension("log.1").is_file());
        assert!(log_path.with_extension("log.2").is_file());
        assert!(!log_path.with_extension("log.3").exists());
        for candidate in [
            log_path.clone(),
            log_path.with_extension("log.1"),
            log_path.with_extension("log.2"),
        ] {
            let meta = fs::metadata(&candidate).unwrap();
            assert!(
                meta.len() <= cap,
                "{} exceeded cap {} (len={})",
                candidate.display(),
                cap,
                meta.len()
            );
            let txt = fs::read_to_string(&candidate).unwrap();
            for line in txt.lines() {
                let parsed: Value = serde_json::from_str(line).expect("valid JSONL line");
                assert_eq!(parsed["event"], "concurrent_diag");
            }
            assert!(!txt.contains("FREE_TEXT_SHOULD_BE_DROPPED"));
            assert!(!txt.contains("CLIPBOARD_JSON_SECRET"));
            assert!(!txt.contains("iVBORw0KGgo"));
        }

        // 2. Rotation failure MUST fail closed (refuse to append beyond cap).
        let fail_dir = dir.join("fail_rotate");
        fs::create_dir_all(&fail_dir).unwrap();
        let fail_log = fail_dir.join("locked.log");
        // Make locked.log close to cap so next write needs rotation, and place non-empty dirs at
        // locked.log.1 and locked.log.2 so idx=2 remove_file(locked.log.2) fails across Unix and Windows.
        assert!(append_bounded_jsonl_event_with_limit(
            &fail_log,
            "first_entry",
            serde_json::json!({ "pid": 1 }),
            140,
        ));
        let len_before = fs::metadata(&fail_log).unwrap().len();
        for ext in ["log.1", "log.2"] {
            let blocking_dir = fail_log.with_extension(ext);
            fs::create_dir_all(blocking_dir.join("nested")).unwrap();
            fs::write(blocking_dir.join("nested").join("keep"), b"x").unwrap();
        }

        let wrote = append_bounded_jsonl_event_with_limit(
            &fail_log,
            "second_entry",
            serde_json::json!({ "pid": 2, "detail": "subReason=media_stalled;src=transport.media_stall" }),
            140,
        );
        assert!(!wrote, "append must fail closed when rotation fails");
        assert_eq!(fs::metadata(&fail_log).unwrap().len(), len_before);

        // 3. Shared bounded pipe drain handles >128KB without newlines safely.
        let (rx, mut tx) = tokio::io::duplex(4096);
        let pipe_dir = dir.join("pipe_cap");
        let drain = spawn_bounded_diag_pipe_drain(
            rx,
            Some(pipe_dir.clone()),
            DiagPipeTarget::Worker,
            "stderr",
            serde_json::json!({ "connectionGeneration": 7 }),
        );
        tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            let chunk = vec![b'Z'; 16 * 1024];
            for _ in 0..8 {
                tx.write_all(&chunk).await.unwrap();
            }
        });
        drain.await.unwrap();
        let pipe_log = fs::read_to_string(windows_session::worker_log_path(&pipe_dir)).unwrap();
        assert!(pipe_log.contains("worker_stdio"));
        assert!(pipe_log.contains("\"truncated\":true"));
        assert!(pipe_log.contains("\"overflowLines\":1"));
        assert!(!pipe_log.contains("ZZZZZZZZ"));

        let _ = fs::remove_dir_all(&dir);
    }
}
