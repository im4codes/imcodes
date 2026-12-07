pub mod artifact;
pub mod bridge;
pub mod ipc;

use serde_json::Value;
use std::collections::HashSet;
use std::path::Path;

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

pub const CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST: &str =
    "controlled_node.worker_refresh_request";
pub const CONTROLLED_NODE_WORKER_REFRESH_MSG_STATUS: &str =
    "controlled_node.worker_refresh_status";

pub const REMOTE_DESKTOP_WORKER_HELLO_TYPE: &str = "remote_desktop.worker_hello";
pub const REMOTE_DESKTOP_WORKER_CRASH_TYPE: &str = "remote_desktop.worker_crash";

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
pub const REMOTE_DESKTOP_LIMIT_MAX_RECONNECT_ATTEMPTS: u64 = 4;
pub const REMOTE_DESKTOP_LIMIT_MAX_PER_MACHINE: u64 = 4;
pub const REMOTE_DESKTOP_LIMIT_MIN_BITRATE_CAP_BPS: u64 = 250_000;
pub const REMOTE_DESKTOP_LIMIT_MAX_BITRATE_CAP_BPS: u64 = 20_000_000;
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

fn is_valid_ice_server_entry(val: &Value) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    let urls_ok = match obj.get("urls") {
        Some(Value::String(s)) => !s.is_empty() && s.len() <= 512,
        Some(Value::Array(arr)) => {
            !arr.is_empty()
                && arr.len() <= 8
                && arr
                    .iter()
                    .all(|u| u.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 512))
        }
        _ => false,
    };
    urls_ok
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
                if !matches!(route.as_str(), Some("direct_p2p" | "relay")) {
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
