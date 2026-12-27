use crate::computer_use::{
    ComputerUseManager, COMPUTER_USE_MSG, COMPUTER_USE_UI_TREE_BLOCKLIST_CAPABILITY,
};
use crate::config::{now_epoch_ms, runtime_arch, ABI_PROFILE_EDGE, DAEMON_VERSION, EdgeConfig};
use crate::enrollment::{
    is_valid_node_id, normalize_server_origin, persist_credential_and_identity,
    persist_server_endpoints, ControlledNodeCredential,
};
use crate::exec::MachineExecWorker;
use crate::extension::{
    is_valid_extension_capability, CompositeRemoteDesktopBridge, EdgeExtension,
    EdgeExtensionContext, NoopEdgeExtension, RemoteDesktopBridge,
};
use crate::external_mcp::{ExternalMcpManager, EXTERNAL_MCP_INVOKE_MSG};
use crate::file_transfer::{handle_file_message, FileTransferState};
use crate::kvm::KvmPlugin;
use crate::local_panel::ServerConnectionWarning;
use crate::port_forward::manager::{ManagerOptions, PortForwardManager};
use crate::remote_desktop::{
    CONTROLLED_NODE_WORKER_SHA256_FIELD, CONTROLLED_NODE_WORKER_VERSION_FIELD,
};
use crate::service::{write_health_lease, write_liveness_lease};
use crate::terminal::{
    MachineTerminalManager, MeteredTerminalFrame, MACHINE_TERMINAL_CAPABILITY,
    MACHINE_TERMINAL_REATTACH_CAPABILITY,
};
use crate::upgrade::UpgradeCoordinator;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::sync::{mpsc, watch, Mutex};
use tokio::time::{Duration, Instant};
use tokio_tungstenite::tungstenite::protocol::Message;
use url::Url;

pub const HEARTBEAT_INTERVAL_MS: u64 = 5_000;
pub const SILENCE_TIMEOUT_MS: u64 = 30_000;
pub const WS_SEND_TIMEOUT_MS: u64 = SILENCE_TIMEOUT_MS;
pub const WS_CONNECT_TIMEOUT_MS: u64 = 20_000;
pub const INITIAL_BACKOFF_MS: u64 = 500;
pub const MAX_BACKOFF_MS: u64 = 30_000;
pub const HTTP_429_MIN_BACKOFF_MS: u64 = 12_000;
pub const HTTP_429_MAX_BACKOFF_MS: u64 = 60_000;
const SUPERSEDED_EXE_CHECK_INTERVAL: Duration = Duration::from_secs(30);
pub const MAX_AUTH_CAPABILITIES: usize = 32;

pub const SERVER_CONN_REASON_TCP_TIMEOUT: &str = "tcp_timeout";
pub const SERVER_CONN_REASON_REFUSED: &str = "refused";
pub const SERVER_CONN_REASON_DNS: &str = "dns";
pub const SERVER_CONN_REASON_TLS: &str = "tls";
pub const SERVER_CONN_REASON_RESET: &str = "reset";
pub const SERVER_CONN_REASON_REJECTED: &str = "rejected";
pub const SERVER_CONN_REASON_OTHER: &str = "other";

/// Extract sanitized `host[:port]` target from a configured server URL, never
/// exposing credentials, paths, query strings, tokens, or WHATWG-repaired host fragments.
pub fn sanitize_server_connection_target(raw_url: &str) -> String {
    let trimmed = raw_url.trim();
    if trimmed.is_empty()
        || trimmed
            .bytes()
            .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return "unknown".to_string();
    }
    let Some(scheme_end) = trimmed.find("://") else {
        return "unknown".to_string();
    };
    let scheme = &trimmed[..scheme_end];
    if !matches!(
        scheme.to_ascii_lowercase().as_str(),
        "http" | "https" | "ws" | "wss"
    ) {
        return "unknown".to_string();
    }
    let after_slashes = &trimmed[scheme_end + 3..];
    if after_slashes.is_empty() || after_slashes.starts_with('/') || after_slashes.starts_with('\\') {
        return "unknown".to_string();
    }
    let auth_end = after_slashes
        .find(['/', '?', '#'])
        .unwrap_or(after_slashes.len());
    let raw_authority = &after_slashes[..auth_end];
    // Reject backslashes, multiple `@`, percent-escapes, or empty authority components
    // so WHATWG URL auto-repair cannot promote path or userinfo tokens into a host.
    if raw_authority.is_empty()
        || raw_authority.contains('\\')
        || raw_authority.matches('@').count() > 1
    {
        return "unknown".to_string();
    }
    let raw_hostport = match raw_authority.rsplit_once('@') {
        Some((_, hp)) => hp,
        None => raw_authority,
    };
    if raw_hostport.is_empty() {
        return "unknown".to_string();
    }
    if raw_hostport.starts_with('[') {
        let Some(close_bracket) = raw_hostport.find(']') else {
            return "unknown".to_string();
        };
        let rest = &raw_hostport[close_bracket + 1..];
        if !rest.is_empty() {
            let Some(port_str) = rest.strip_prefix(':') else {
                return "unknown".to_string();
            };
            if port_str.is_empty()
                || port_str.len() > 5
                || !port_str.bytes().all(|b| b.is_ascii_digit())
            {
                return "unknown".to_string();
            }
        }
    } else {
        if raw_hostport.contains('%') {
            return "unknown".to_string();
        }
        if let Some((h, port_str)) = raw_hostport.split_once(':') {
            if h.is_empty()
                || port_str.is_empty()
                || port_str.len() > 5
                || !port_str.bytes().all(|b| b.is_ascii_digit())
            {
                return "unknown".to_string();
            }
        }
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return "unknown".to_string();
    };
    let Some(host) = parsed.host_str() else {
        return "unknown".to_string();
    };
    if host.is_empty()
        || host.len() > 253
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'[' | b']'))
    {
        return "unknown".to_string();
    }
    match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    }
}

fn io_error_is_tls(io_err: &std::io::Error) -> bool {
    let mut cur: Option<&dyn std::error::Error> =
        io_err.get_ref().map(|e| e as &dyn std::error::Error);
    while let Some(err) = cur {
        if err.is::<rustls::Error>() || err.is::<tokio_tungstenite::tungstenite::error::TlsError>() {
            return true;
        }
        cur = err.source();
    }
    if matches!(
        io_err.kind(),
        std::io::ErrorKind::TimedOut
            | std::io::ErrorKind::ConnectionRefused
            | std::io::ErrorKind::ConnectionReset
            | std::io::ErrorKind::ConnectionAborted
            | std::io::ErrorKind::BrokenPipe
            | std::io::ErrorKind::UnexpectedEof
    ) {
        return false;
    }
    let msg = io_err.to_string().to_ascii_lowercase();
    msg.contains("invalid peer certificate")
        || msg.contains("unknown issuer")
        || msg.contains("self-signed")
        || msg.contains("self signed")
        || msg.contains("certificate")
        || msg.contains("rustls")
        || msg.contains("tls error")
        || msg.contains("native-tls")
}

fn io_error_is_dns(io_err: &std::io::Error) -> bool {
    let msg = io_err.to_string().to_ascii_lowercase();
    msg.contains("failed to lookup address information")
        || msg.contains("nodename nor servname")
        || msg.contains("name or service not known")
        || msg.contains("temporary failure in name resolution")
        || msg.contains("no address associated with hostname")
        || msg.contains("no such host is known")
        || msg.contains("non-recoverable failure in name resolution")
        || msg.contains("dns lookup")
}

pub fn classify_io_connect_error(io_err: &std::io::Error) -> &'static str {
    if io_error_is_tls(io_err) {
        return SERVER_CONN_REASON_TLS;
    }
    match io_err.kind() {
        std::io::ErrorKind::TimedOut => SERVER_CONN_REASON_TCP_TIMEOUT,
        std::io::ErrorKind::ConnectionRefused => SERVER_CONN_REASON_REFUSED,
        std::io::ErrorKind::ConnectionReset
        | std::io::ErrorKind::ConnectionAborted
        | std::io::ErrorKind::BrokenPipe
        | std::io::ErrorKind::UnexpectedEof => SERVER_CONN_REASON_RESET,
        _ if io_error_is_dns(io_err) => SERVER_CONN_REASON_DNS,
        _ => SERVER_CONN_REASON_OTHER,
    }
}

pub fn classify_ws_connect_error(err: &tokio_tungstenite::tungstenite::Error) -> &'static str {
    use tokio_tungstenite::tungstenite::{error::ProtocolError, Error};
    match err {
        Error::Tls(_) => SERVER_CONN_REASON_TLS,
        Error::Http(resp) => {
            let code = resp.status().as_u16();
            if code == 401 || code == 403 {
                SERVER_CONN_REASON_REJECTED
            } else {
                SERVER_CONN_REASON_OTHER
            }
        }
        Error::Io(io_err) => classify_io_connect_error(io_err),
        Error::Protocol(
            ProtocolError::ResetWithoutClosingHandshake | ProtocolError::HandshakeIncomplete,
        )
        | Error::ConnectionClosed
        | Error::AlreadyClosed => SERVER_CONN_REASON_RESET,
        _ => SERVER_CONN_REASON_OTHER,
    }
}

pub fn classify_ws_connect_timeout() -> &'static str {
    SERVER_CONN_REASON_TCP_TIMEOUT
}

fn publish_server_connection_warning(
    tx: Option<&watch::Sender<Option<ServerConnectionWarning>>>,
    target: &str,
    reason: &str,
) {
    if let Some(tx) = tx {
        let next = Some(ServerConnectionWarning {
            target: target.to_string(),
            reason: reason.to_string(),
        });
        tx.send_if_modified(|cur| {
            if *cur == next {
                false
            } else {
                *cur = next;
                true
            }
        });
    }
}

fn clear_server_connection_warning(
    tx: Option<&watch::Sender<Option<ServerConnectionWarning>>>,
) {
    if let Some(tx) = tx {
        tx.send_if_modified(|cur| {
            if cur.is_none() {
                false
            } else {
                *cur = None;
                true
            }
        });
    }
}

pub fn parse_retry_after_ms(raw: Option<&str>) -> Option<u64> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let secs = trimmed.parse::<u64>().ok()?;
    Some(secs.saturating_mul(1_000))
}

fn extract_ws_rate_limit(err: &tokio_tungstenite::tungstenite::Error) -> (bool, Option<u64>) {
    if let tokio_tungstenite::tungstenite::Error::Http(resp) = err {
        if resp.status().as_u16() == 429 {
            let retry_after = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok());
            return (true, parse_retry_after_ms(retry_after));
        }
    }
    (false, None)
}

pub fn compute_ws_connect_failure_backoff(
    current_backoff_ms: u64,
    is_rate_limited_429: bool,
    retry_after_ms: Option<u64>,
    jitter_pct: u64,
) -> (u64, u64) {
    let jitter_pct = jitter_pct.clamp(75, 125);
    if is_rate_limited_429 {
        let client_backoff = current_backoff_ms.clamp(HTTP_429_MIN_BACKOFF_MS, HTTP_429_MAX_BACKOFF_MS);
        let floor = HTTP_429_MIN_BACKOFF_MS.max(retry_after_ms.unwrap_or(0));
        let base_wait = client_backoff.max(floor);
        let sleep_ms = ((base_wait * jitter_pct) / 100).max(floor);
        let next_backoff = base_wait
            .saturating_mul(2)
            .clamp(HTTP_429_MIN_BACKOFF_MS, HTTP_429_MAX_BACKOFF_MS);
        return (sleep_ms, next_backoff);
    }
    let sleep_ms = (current_backoff_ms * jitter_pct) / 100;
    let next_backoff = current_backoff_ms.saturating_mul(2).min(MAX_BACKOFF_MS);
    (sleep_ms, next_backoff)
}

pub fn should_exit_superseded_exe_with<F>(
    is_probe: bool,
    upgrade_in_flight: bool,
    check_exe: F,
) -> bool
where
    F: FnOnce() -> bool,
{
    !is_probe && !upgrade_in_flight && check_exe()
}

fn should_exit_superseded_exe(upgrader: &UpgradeCoordinator) -> bool {
    should_exit_superseded_exe_with(
        crate::service::is_upgrade_probe_process(),
        upgrader.is_in_flight(),
        crate::instance_lock::current_exe_is_superseded,
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectionExitReason {
    Shutdown,
    PermanentClose { code: u16, reason: &'static str },
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct SessionAuthState {
    pub authenticated: bool,
    pub confirmed_server_id: Option<String>,
    pub confirmed_node_id: Option<String>,
    pub confirmed_abi_profile: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InboundDecision {
    Continue,
    Reconnect,
}

pub fn is_privileged_command(msg_type: &str) -> bool {
    if msg_type == crate::remote_desktop::REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT
        || msg_type == crate::remote_desktop::REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE
    {
        return false;
    }
    msg_type == "machine.exec"
        || msg_type == "machine.exec_list"
        || msg_type == "machine.exec_stop"
        || msg_type == "daemon.upgrade"
        || msg_type == "daemon.upgrade_blocked_ack"
        || msg_type == "daemon.claim_updated"
        || msg_type == "controlled_node.worker_refresh_request"
        || msg_type == crate::remote_desktop::CONTROLLED_NODE_AUTO_UNLOCK_MSG
        || msg_type == COMPUTER_USE_MSG
        || msg_type == EXTERNAL_MCP_INVOKE_MSG
        || msg_type.starts_with("machine.terminal.")
        || msg_type.starts_with("file.")
        || msg_type.starts_with("remote_desktop.")
        || msg_type.starts_with("port_forward.")
        || msg_type.starts_with("kvm.")
}

#[allow(clippy::too_many_arguments)]
async fn revoke_authority_for_bad_ack(
    reason: &str,
    session: &mut SessionAuthState,
    auth_tx: &watch::Sender<bool>,
    exec_worker: &MachineExecWorker,
    terminal_manager: Option<&MachineTerminalManager>,
    pf_manager: &PortForwardManager,
    bridge: &Arc<dyn RemoteDesktopBridge>,
    computer_use: Option<&Arc<ComputerUseManager>>,
    kvm_plugin: Option<&Arc<KvmPlugin>>,
    external_mcp: Option<&Arc<ExternalMcpManager>>,
) -> InboundDecision {
    eprintln!("imcodes-edge: {reason}");
    let _ = auth_tx.send(false);
    *session = SessionAuthState::default();
    exec_worker.cancel_all().await;
    if let Some(cu) = computer_use {
        cu.cancel_all().await;
    }
    if let Some(ext_mcp) = external_mcp {
        ext_mcp.cancel_all().await;
    }
    if let Some(tm) = terminal_manager {
        tm.close_all("authority_revoked").await;
    }
    pf_manager.close_all("auth_revoked").await;
    bridge.on_auth_revoked();
    if let Some(kvm) = kvm_plugin {
        kvm.on_disconnected().await;
    }
    InboundDecision::Reconnect
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_inbound_text_frame(
    txt: &str,
    session: &mut SessionAuthState,
    auth_tx: &watch::Sender<bool>,
    auth_rx: &watch::Receiver<bool>,
    cred_shared: &Arc<Mutex<ControlledNodeCredential>>,
    cfg: &EdgeConfig,
    exec_worker: &MachineExecWorker,
    file_state: &Arc<FileTransferState>,
    pf_manager: &Arc<PortForwardManager>,
    upgrader: &UpgradeCoordinator,
    bridge: &Arc<dyn RemoteDesktopBridge>,
    out_tx: &mpsc::UnboundedSender<Value>,
    shutdown_tx: &watch::Sender<bool>,
) -> InboundDecision {
    handle_inbound_text_frame_with_cred_watch(
        txt,
        session,
        auth_tx,
        auth_rx,
        cred_shared,
        cfg,
        exec_worker,
        file_state,
        pf_manager,
        upgrader,
        bridge,
        out_tx,
        shutdown_tx,
        crate::service::is_upgrade_probe_process(),
        None,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn handle_inbound_text_frame_with_probe_mode(
    txt: &str,
    session: &mut SessionAuthState,
    auth_tx: &watch::Sender<bool>,
    auth_rx: &watch::Receiver<bool>,
    cred_shared: &Arc<Mutex<ControlledNodeCredential>>,
    cfg: &EdgeConfig,
    exec_worker: &MachineExecWorker,
    file_state: &Arc<FileTransferState>,
    pf_manager: &Arc<PortForwardManager>,
    upgrader: &UpgradeCoordinator,
    bridge: &Arc<dyn RemoteDesktopBridge>,
    out_tx: &mpsc::UnboundedSender<Value>,
    shutdown_tx: &watch::Sender<bool>,
    is_upgrade_probe: bool,
) -> InboundDecision {
    handle_inbound_text_frame_with_cred_watch(
        txt,
        session,
        auth_tx,
        auth_rx,
        cred_shared,
        cfg,
        exec_worker,
        file_state,
        pf_manager,
        upgrader,
        bridge,
        out_tx,
        shutdown_tx,
        is_upgrade_probe,
        None,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn handle_inbound_text_frame_with_cred_watch(
    txt: &str,
    session: &mut SessionAuthState,
    auth_tx: &watch::Sender<bool>,
    auth_rx: &watch::Receiver<bool>,
    cred_shared: &Arc<Mutex<ControlledNodeCredential>>,
    cfg: &EdgeConfig,
    exec_worker: &MachineExecWorker,
    file_state: &Arc<FileTransferState>,
    pf_manager: &Arc<PortForwardManager>,
    upgrader: &UpgradeCoordinator,
    bridge: &Arc<dyn RemoteDesktopBridge>,
    out_tx: &mpsc::UnboundedSender<Value>,
    shutdown_tx: &watch::Sender<bool>,
    is_upgrade_probe: bool,
    cred_watch_tx: Option<&watch::Sender<ControlledNodeCredential>>,
    terminal_manager: Option<&MachineTerminalManager>,
) -> InboundDecision {
    handle_inbound_text_frame_with_managers(
        txt,
        session,
        auth_tx,
        auth_rx,
        cred_shared,
        cfg,
        exec_worker,
        file_state,
        pf_manager,
        upgrader,
        bridge,
        out_tx,
        shutdown_tx,
        is_upgrade_probe,
        cred_watch_tx,
        terminal_manager,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn handle_inbound_text_frame_with_managers(
    txt: &str,
    session: &mut SessionAuthState,
    auth_tx: &watch::Sender<bool>,
    auth_rx: &watch::Receiver<bool>,
    cred_shared: &Arc<Mutex<ControlledNodeCredential>>,
    cfg: &EdgeConfig,
    exec_worker: &MachineExecWorker,
    file_state: &Arc<FileTransferState>,
    pf_manager: &Arc<PortForwardManager>,
    upgrader: &UpgradeCoordinator,
    bridge: &Arc<dyn RemoteDesktopBridge>,
    out_tx: &mpsc::UnboundedSender<Value>,
    shutdown_tx: &watch::Sender<bool>,
    is_upgrade_probe: bool,
    cred_watch_tx: Option<&watch::Sender<ControlledNodeCredential>>,
    terminal_manager: Option<&MachineTerminalManager>,
    computer_use: Option<&Arc<ComputerUseManager>>,
) -> InboundDecision {
    handle_inbound_text_frame_with_managers_and_kvm(
        txt,
        session,
        auth_tx,
        auth_rx,
        cred_shared,
        cfg,
        exec_worker,
        file_state,
        pf_manager,
        upgrader,
        bridge,
        out_tx,
        shutdown_tx,
        is_upgrade_probe,
        cred_watch_tx,
        terminal_manager,
        computer_use,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_inbound_text_frame_with_extension(
    txt: &str,
    session: &mut SessionAuthState,
    auth_tx: &watch::Sender<bool>,
    auth_rx: &watch::Receiver<bool>,
    cred_shared: &Arc<Mutex<ControlledNodeCredential>>,
    cfg: &EdgeConfig,
    exec_worker: &MachineExecWorker,
    file_state: &Arc<FileTransferState>,
    pf_manager: &Arc<PortForwardManager>,
    upgrader: &UpgradeCoordinator,
    bridge: &Arc<dyn RemoteDesktopBridge>,
    out_tx: &mpsc::UnboundedSender<Value>,
    shutdown_tx: &watch::Sender<bool>,
    edge_ext: &Arc<dyn EdgeExtension>,
) -> InboundDecision {
    handle_inbound_text_frame_with_managers_and_kvm_and_ext(
        txt,
        session,
        auth_tx,
        auth_rx,
        cred_shared,
        cfg,
        exec_worker,
        file_state,
        pf_manager,
        upgrader,
        bridge,
        out_tx,
        shutdown_tx,
        crate::service::is_upgrade_probe_process(),
        None,
        None,
        None,
        None,
        Some(edge_ext),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn handle_inbound_text_frame_with_managers_and_kvm(
    txt: &str,
    session: &mut SessionAuthState,
    auth_tx: &watch::Sender<bool>,
    auth_rx: &watch::Receiver<bool>,
    cred_shared: &Arc<Mutex<ControlledNodeCredential>>,
    cfg: &EdgeConfig,
    exec_worker: &MachineExecWorker,
    file_state: &Arc<FileTransferState>,
    pf_manager: &Arc<PortForwardManager>,
    upgrader: &UpgradeCoordinator,
    bridge: &Arc<dyn RemoteDesktopBridge>,
    out_tx: &mpsc::UnboundedSender<Value>,
    shutdown_tx: &watch::Sender<bool>,
    is_upgrade_probe: bool,
    cred_watch_tx: Option<&watch::Sender<ControlledNodeCredential>>,
    terminal_manager: Option<&MachineTerminalManager>,
    computer_use: Option<&Arc<ComputerUseManager>>,
    kvm_plugin: Option<&Arc<KvmPlugin>>,
) -> InboundDecision {
    handle_inbound_text_frame_with_managers_and_kvm_and_ext(
        txt,
        session,
        auth_tx,
        auth_rx,
        cred_shared,
        cfg,
        exec_worker,
        file_state,
        pf_manager,
        upgrader,
        bridge,
        out_tx,
        shutdown_tx,
        is_upgrade_probe,
        cred_watch_tx,
        terminal_manager,
        computer_use,
        kvm_plugin,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn handle_inbound_text_frame_with_managers_and_kvm_and_ext(
    txt: &str,
    session: &mut SessionAuthState,
    auth_tx: &watch::Sender<bool>,
    auth_rx: &watch::Receiver<bool>,
    cred_shared: &Arc<Mutex<ControlledNodeCredential>>,
    cfg: &EdgeConfig,
    exec_worker: &MachineExecWorker,
    file_state: &Arc<FileTransferState>,
    pf_manager: &Arc<PortForwardManager>,
    upgrader: &UpgradeCoordinator,
    bridge: &Arc<dyn RemoteDesktopBridge>,
    out_tx: &mpsc::UnboundedSender<Value>,
    shutdown_tx: &watch::Sender<bool>,
    is_upgrade_probe: bool,
    cred_watch_tx: Option<&watch::Sender<ControlledNodeCredential>>,
    terminal_manager: Option<&MachineTerminalManager>,
    computer_use: Option<&Arc<ComputerUseManager>>,
    kvm_plugin: Option<&Arc<KvmPlugin>>,
    edge_ext: Option<&Arc<dyn EdgeExtension>>,
) -> InboundDecision {
    handle_inbound_text_frame_with_managers_and_kvm_and_ext_and_mcp(
        txt,
        session,
        auth_tx,
        auth_rx,
        cred_shared,
        cfg,
        exec_worker,
        file_state,
        pf_manager,
        upgrader,
        bridge,
        out_tx,
        shutdown_tx,
        is_upgrade_probe,
        cred_watch_tx,
        terminal_manager,
        computer_use,
        kvm_plugin,
        edge_ext,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn handle_inbound_text_frame_with_managers_and_kvm_and_ext_and_mcp(
    txt: &str,
    session: &mut SessionAuthState,
    auth_tx: &watch::Sender<bool>,
    auth_rx: &watch::Receiver<bool>,
    cred_shared: &Arc<Mutex<ControlledNodeCredential>>,
    cfg: &EdgeConfig,
    exec_worker: &MachineExecWorker,
    file_state: &Arc<FileTransferState>,
    pf_manager: &Arc<PortForwardManager>,
    upgrader: &UpgradeCoordinator,
    bridge: &Arc<dyn RemoteDesktopBridge>,
    out_tx: &mpsc::UnboundedSender<Value>,
    shutdown_tx: &watch::Sender<bool>,
    is_upgrade_probe: bool,
    cred_watch_tx: Option<&watch::Sender<ControlledNodeCredential>>,
    terminal_manager: Option<&MachineTerminalManager>,
    computer_use: Option<&Arc<ComputerUseManager>>,
    kvm_plugin: Option<&Arc<KvmPlugin>>,
    edge_ext: Option<&Arc<dyn EdgeExtension>>,
    external_mcp: Option<&Arc<ExternalMcpManager>>,
) -> InboundDecision {
    let parsed: Value = match serde_json::from_str(txt) {
        Ok(v) => v,
        Err(_) => return InboundDecision::Continue,
    };
    let msg_type = match parsed.get("type").and_then(|v| v.as_str()) {
        Some(t) => t,
        None => return InboundDecision::Continue,
    };

    if msg_type == "heartbeat_ack" {
        let cred_snapshot = cred_shared.lock().await.clone();
        let abi = parsed.get("abiProfile").and_then(|v| v.as_str());
        let ack_srv = parsed.get("serverId").and_then(|v| v.as_str());
        let ack_node = parsed.get("nodeId").and_then(|v| v.as_str());

        if abi != Some(ABI_PROFILE_EDGE) {
            return revoke_authority_for_bad_ack(
                "heartbeat_ack missing or mismatched abiProfile",
                session,
                auth_tx,
                exec_worker,
                terminal_manager,
                pf_manager,
                bridge,
                computer_use,
                kvm_plugin,
                external_mcp,
            )
            .await;
        }
        if ack_srv != Some(cred_snapshot.server_id.as_str())
            || session
                .confirmed_server_id
                .as_deref()
                .is_some_and(|prev| prev != cred_snapshot.server_id)
        {
            return revoke_authority_for_bad_ack(
                "heartbeat_ack missing or mismatched serverId",
                session,
                auth_tx,
                exec_worker,
                terminal_manager,
                pf_manager,
                bridge,
                computer_use,
                kvm_plugin,
                external_mcp,
            )
            .await;
        }
        let valid_node = match ack_node {
            Some(nid) if is_valid_node_id(nid) => nid,
            _ => {
                return revoke_authority_for_bad_ack(
                    "heartbeat_ack missing or invalid nodeId",
                    session,
                    auth_tx,
                    exec_worker,
                    terminal_manager,
                    pf_manager,
                    bridge,
                    computer_use,
                    kvm_plugin,
                    external_mcp,
                )
                .await;
            }
        };
        if cred_snapshot
            .node_id
            .as_deref()
            .is_some_and(|existing| existing != valid_node)
            || session
                .confirmed_node_id
                .as_deref()
                .is_some_and(|prev| prev != valid_node)
        {
            return revoke_authority_for_bad_ack(
                "heartbeat_ack nodeId conflict",
                session,
                auth_tx,
                exec_worker,
                terminal_manager,
                pf_manager,
                bridge,
                computer_use,
                kvm_plugin,
                external_mcp,
            )
            .await;
        }
        if cred_snapshot.node_id.is_none() {
            let updated_cred = {
                let mut guard = cred_shared.lock().await;
                guard.node_id = Some(valid_node.to_string());
                let _ = persist_credential_and_identity(cfg, &guard);
                guard.clone()
            };
            if let Some(tx) = cred_watch_tx {
                let _ = tx.send(updated_cred);
            }
        }
        if let Some(urls_arr) = parsed.get("serverUrls").and_then(|v| v.as_array()) {
            let urls: Vec<String> = urls_arr
                .iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect();
            let _ = persist_server_endpoints(cfg, &urls);
        }

        let already_authenticated = session.authenticated && *auth_rx.borrow();
        session.authenticated = true;
        session.confirmed_server_id = Some(cred_snapshot.server_id.clone());
        session.confirmed_node_id = Some(valid_node.to_string());
        session.confirmed_abi_profile = Some(ABI_PROFILE_EDGE.to_string());
        if !*auth_rx.borrow() {
            let _ = auth_tx.send(true);
        }

        let _ = write_health_lease(cfg);
        let _ = write_liveness_lease(cfg);
        if !already_authenticated {
            bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
            if let Some(kvm) = kvm_plugin {
                kvm.on_authenticated(out_tx.clone(), auth_rx.clone());
            }
            if !is_upgrade_probe {
                if let Some(ext) = edge_ext {
                    ext.on_authenticated(EdgeExtensionContext {
                        config: cfg.clone(),
                        server_url: cred_snapshot.server_url,
                        server_id: cred_snapshot.server_id,
                        node_id: Some(valid_node.to_string()),
                        out_tx: out_tx.clone(),
                        auth_rx: auth_rx.clone(),
                        shutdown_rx: shutdown_tx.subscribe(),
                    });
                }
                upgrader.replay_unacked_result_on_connect(out_tx, auth_rx);
            }
        }
        if !is_upgrade_probe {
            upgrader
                .retry_deferred_if_ready(out_tx.clone(), shutdown_tx.clone(), auth_rx.clone())
                .await;
        }
        return InboundDecision::Continue;
    }

    if is_privileged_command(msg_type) && (!session.authenticated || !*auth_rx.borrow()) {
        eprintln!("imcodes-edge: rejected unauthenticated privileged message type={msg_type}");
        return InboundDecision::Continue;
    }

    if false {

    } else if msg_type == COMPUTER_USE_MSG {
        if let Some(cu) = computer_use {
            cu.dispatch(parsed, out_tx.clone(), auth_rx.clone()).await;
        } else {
            let fallback = Arc::new(ComputerUseManager::new());
            fallback
                .dispatch(parsed, out_tx.clone(), auth_rx.clone())
                .await;
        }
    } else if msg_type == EXTERNAL_MCP_INVOKE_MSG {
        if let Some(ext_mcp) = external_mcp {
            ext_mcp
                .dispatch(parsed, out_tx.clone(), auth_rx.clone())
                .await;
        }
    } else if msg_type == "machine.exec" {
        exec_worker
            .dispatch(parsed, out_tx.clone(), auth_rx.clone())
            .await;
    } else if msg_type == "machine.exec_list" {
        let worker = exec_worker.clone();
        let tx = out_tx.clone();
        let auth = auth_rx.clone();
        tokio::spawn(async move {
            worker.handle_list(parsed, tx, auth).await;
        });
    } else if msg_type == "machine.exec_stop" {
        let worker = exec_worker.clone();
        let tx = out_tx.clone();
        let auth = auth_rx.clone();
        tokio::spawn(async move {
            worker.handle_stop(parsed, tx, auth).await;
        });
    } else if msg_type.starts_with("machine.terminal.") {
        if let Some(tm) = terminal_manager {
            let owned_type = msg_type.to_string();
            tm.dispatch(&owned_type, parsed, out_tx.clone(), auth_rx.clone())
                .await;
        }
    } else if msg_type.starts_with("file.") {
        handle_file_message(file_state.clone(), parsed, out_tx.clone(), auth_rx.clone()).await;
    } else if msg_type.starts_with("port_forward.") {
        pf_manager.handle_inbound_message(&parsed).await;
    } else if msg_type == "daemon.upgrade" {
        if !is_upgrade_probe {
            upgrader
                .handle_command(&parsed, out_tx.clone(), shutdown_tx.clone(), auth_rx.clone())
                .await;
        }
    } else if msg_type == "daemon.upgrade_blocked_ack" {
        if !is_upgrade_probe {
            upgrader.mark_upgrade_blocked_acknowledged(&parsed);
        }
    } else if msg_type == "daemon.claim_updated" {
        let payload_server_id = parsed.get("serverId").and_then(|v| v.as_str());
        let next_state = match parsed.get("claimState").and_then(|v| v.as_str()) {
            Some("unclaimed") => "unclaimed",
            _ => "claimed",
        };
        let payload_server_name = parsed
            .get("serverName")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let payload_node_id = parsed
            .get("nodeId")
            .and_then(|v| v.as_str())
            .filter(|s| is_valid_node_id(s));

        let matched_ids = {
            let guard = cred_shared.lock().await;
            if let Some(sid) = payload_server_id {
                if sid != guard.server_id {
                    return InboundDecision::Continue;
                }
            }
            if let (Some(existing), Some(incoming)) = (guard.node_id.as_deref(), payload_node_id) {
                if existing != incoming {
                    return InboundDecision::Continue;
                }
            }
            (
                guard.server_id.clone(),
                guard.node_id.clone().or_else(|| payload_node_id.map(str::to_string)),
            )
        };
        let persisted = crate::enrollment::update_claimed_credential_under_lock(
            cfg,
            &matched_ids.0,
            matched_ids.1.as_deref(),
            next_state,
            payload_server_name.as_deref(),
        )
        .await;
        let updated = match persisted {
            Ok(disk_cred) => {
                let mut guard = cred_shared.lock().await;
                if guard.server_id == matched_ids.0 {
                    guard.claim_state = disk_cred.claim_state.clone();
                    guard.node_id = disk_cred.node_id.clone();
                    guard.display_name = disk_cred.display_name.clone();
                    Some(guard.clone())
                } else {
                    None
                }
            }
            Err(_) => None,
        };
        if let (Some(tx), Some(cred)) = (cred_watch_tx, updated) {
            let _ = tx.send(cred);
        }
    } else if msg_type.starts_with("kvm.") {
        if let Some(kvm) = kvm_plugin {
            let _ = kvm.dispatch_command(msg_type, &parsed, out_tx, auth_rx);
        }
    } else if !bridge.dispatch_command(msg_type, &parsed, out_tx, auth_rx)
        && session.authenticated
        && *auth_rx.borrow()
        && !is_upgrade_probe
    {
        if let Some(ext) = edge_ext {
            let _ = ext.dispatch_message(msg_type, &parsed, out_tx, auth_rx);
        }
    }
    InboundDecision::Continue
}

pub fn build_ws_url(server_url: &str, server_id: &str) -> Result<String, String> {
    let origin = normalize_server_origin(server_url)?;
    let parsed = Url::parse(&origin).map_err(|e| format!("invalid_ws_origin:{e}"))?;
    let ws_scheme = match parsed.scheme() {
        "https" => "wss",
        "http" => "ws",
        other => return Err(format!("unsupported_ws_scheme:{other}")),
    };
    let host = parsed.host_str().ok_or("missing_ws_host")?;
    let host_fmt = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    let port_part = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
    Ok(format!("{ws_scheme}://{host_fmt}{port_part}/api/server/{server_id}/ws"))
}

pub fn build_advertised_capabilities_for_with_extension(
    bridge: &dyn RemoteDesktopBridge,
    posix_edge_supported: bool,
    kvm_plugin: Option<&KvmPlugin>,
    edge_ext: Option<&dyn EdgeExtension>,
) -> Vec<String> {
    let mut caps = vec![
        "controlled-node.safe-self-upgrade.v2".to_string(),
        MACHINE_TERMINAL_CAPABILITY.to_string(),
        MACHINE_TERMINAL_REATTACH_CAPABILITY.to_string(),
        COMPUTER_USE_UI_TREE_BLOCKLIST_CAPABILITY.to_string(),
    ];
    if posix_edge_supported {
        caps.extend([
            "file.transfer.upload_fetch.v1".to_string(),
            "file.transfer.download_stream.v1".to_string(),
            "file.transfer.path_handle.v1".to_string(),
            "file.transfer.directory.v1".to_string(),
            "file.transfer.directory.query.v1".to_string(),
            "file.transfer.machine_direct.v1".to_string(),
            "file.transfer.machine_direct_fetch.v1".to_string(),
        ]);
    }
    for extra in bridge.capabilities() {
        if !caps.contains(&extra) && caps.len() < MAX_AUTH_CAPABILITIES {
            caps.push(extra);
        }
    }
    if let Some(kvm) = kvm_plugin {
        for extra in kvm.capabilities() {
            if !caps.contains(&extra) && caps.len() < MAX_AUTH_CAPABILITIES {
                caps.push(extra);
            }
        }
    }
    if let Some(ext) = edge_ext {
        for extra in ext.extra_capabilities() {
            if is_valid_extension_capability(&extra)
                && !caps.contains(&extra)
                && caps.len() < MAX_AUTH_CAPABILITIES
            {
                caps.push(extra);
            }
        }
    }
    caps
}

pub fn build_advertised_capabilities_for_with_kvm(
    bridge: &dyn RemoteDesktopBridge,
    posix_edge_supported: bool,
    kvm_plugin: Option<&KvmPlugin>,
) -> Vec<String> {
    build_advertised_capabilities_for_with_extension(
        bridge,
        posix_edge_supported,
        kvm_plugin,
        None,
    )
}

pub fn build_advertised_capabilities_for(
    bridge: &dyn RemoteDesktopBridge,
    posix_edge_supported: bool,
) -> Vec<String> {
    build_advertised_capabilities_for_with_kvm(bridge, posix_edge_supported, None)
}

pub fn build_advertised_capabilities_with_kvm_and_extension(
    bridge: &dyn RemoteDesktopBridge,
    kvm_plugin: Option<&KvmPlugin>,
    edge_ext: Option<&dyn EdgeExtension>,
) -> Vec<String> {
    build_advertised_capabilities_for_with_extension(
        bridge,
        cfg!(any(
            target_os = "windows",
            target_os = "macos",
            target_os = "linux"
        )),
        kvm_plugin,
        edge_ext,
    )
}

pub fn build_advertised_capabilities_with_extension(
    bridge: &dyn RemoteDesktopBridge,
    edge_ext: &dyn EdgeExtension,
) -> Vec<String> {
    build_advertised_capabilities_with_kvm_and_extension(bridge, None, Some(edge_ext))
}

pub fn build_advertised_capabilities_with_kvm(
    bridge: &dyn RemoteDesktopBridge,
    kvm_plugin: Option<&KvmPlugin>,
) -> Vec<String> {
    build_advertised_capabilities_with_kvm_and_extension(bridge, kvm_plugin, None)
}

pub fn build_advertised_capabilities(bridge: &dyn RemoteDesktopBridge) -> Vec<String> {
    build_advertised_capabilities_with_kvm(bridge, None)
}

fn insert_worker_telemetry(frame: &mut Value, bridge: &dyn RemoteDesktopBridge) {
    let (version, sha256) = bridge.installed_worker_telemetry();
    if let Some(obj) = frame.as_object_mut() {
        if let Some(ver) = version.filter(|v| !v.is_empty()) {
            obj.insert(CONTROLLED_NODE_WORKER_VERSION_FIELD.to_string(), json!(ver));
        }
        if let Some(sha) = sha256.filter(|s| !s.is_empty()) {
            obj.insert(CONTROLLED_NODE_WORKER_SHA256_FIELD.to_string(), json!(sha));
        }
    }
}

pub fn build_auth_frame_with_kvm_and_extension(
    cred: &ControlledNodeCredential,
    bridge: &dyn RemoteDesktopBridge,
    kvm_plugin: Option<&KvmPlugin>,
    edge_ext: Option<&dyn EdgeExtension>,
) -> Value {
    let mut frame = json!({
        "type": "auth",
        "serverId": cred.server_id,
        "token": cred.token,
        "daemonVersion": DAEMON_VERSION,
        "abiProfile": ABI_PROFILE_EDGE,
        "runtimeArch": runtime_arch(),
        "capabilities": build_advertised_capabilities_with_kvm_and_extension(bridge, kvm_plugin, edge_ext),
    });
    insert_worker_telemetry(&mut frame, bridge);
    frame
}

pub fn build_auth_frame_with_extension(
    cred: &ControlledNodeCredential,
    bridge: &dyn RemoteDesktopBridge,
    edge_ext: &dyn EdgeExtension,
) -> Value {
    build_auth_frame_with_kvm_and_extension(cred, bridge, None, Some(edge_ext))
}

pub fn build_auth_frame_with_kvm(
    cred: &ControlledNodeCredential,
    bridge: &dyn RemoteDesktopBridge,
    kvm_plugin: Option<&KvmPlugin>,
) -> Value {
    build_auth_frame_with_kvm_and_extension(cred, bridge, kvm_plugin, None)
}

pub fn build_auth_frame(cred: &ControlledNodeCredential, bridge: &dyn RemoteDesktopBridge) -> Value {
    build_auth_frame_with_kvm(cred, bridge, None)
}

pub fn build_heartbeat_frame() -> Value {
    json!({
        "type": "heartbeat",
        "daemonVersion": DAEMON_VERSION,
        "sentAt": now_epoch_ms(),
    })
}

pub fn build_heartbeat_frame_for(bridge: &dyn RemoteDesktopBridge) -> Value {
    let mut frame = build_heartbeat_frame();
    insert_worker_telemetry(&mut frame, bridge);
    frame
}

pub async fn run_ws_loop(
    cfg: EdgeConfig,
    initial_cred: ControlledNodeCredential,
    bridge: Arc<dyn RemoteDesktopBridge>,
    shutdown_rx: watch::Receiver<bool>,
    shutdown_tx: watch::Sender<bool>,
) -> ConnectionExitReason {
    run_ws_loop_with_state(
        cfg,
        Arc::new(Mutex::new(initial_cred)),
        bridge,
        shutdown_rx,
        shutdown_tx,
        None,
        None,
    )
    .await
}

pub async fn run_ws_loop_with_state(
    cfg: EdgeConfig,
    cred_shared: Arc<Mutex<ControlledNodeCredential>>,
    bridge: Arc<dyn RemoteDesktopBridge>,
    shutdown_rx: watch::Receiver<bool>,
    shutdown_tx: watch::Sender<bool>,
    cred_watch_tx: Option<watch::Sender<ControlledNodeCredential>>,
    ws_state_tx: Option<watch::Sender<String>>,
) -> ConnectionExitReason {
    run_ws_loop_with_heartbeat(
        cfg,
        cred_shared,
        bridge,
        shutdown_rx,
        shutdown_tx,
        cred_watch_tx,
        ws_state_tx,
        None,
        HEARTBEAT_INTERVAL_MS,
        None,
    )
    .await
}

#[allow(dead_code, clippy::too_many_arguments)]
pub async fn run_ws_loop_with_state_and_lock(
    cfg: EdgeConfig,
    cred_shared: Arc<Mutex<ControlledNodeCredential>>,
    bridge: Arc<dyn RemoteDesktopBridge>,
    shutdown_rx: watch::Receiver<bool>,
    shutdown_tx: watch::Sender<bool>,
    cred_watch_tx: Option<watch::Sender<ControlledNodeCredential>>,
    ws_state_tx: Option<watch::Sender<String>>,
    instance_lock: Option<crate::instance_lock::InstanceLockHandle>,
) -> ConnectionExitReason {
    run_ws_loop_with_heartbeat(
        cfg,
        cred_shared,
        bridge,
        shutdown_rx,
        shutdown_tx,
        cred_watch_tx,
        ws_state_tx,
        None,
        HEARTBEAT_INTERVAL_MS,
        instance_lock,
    )
    .await
}

#[allow(dead_code, clippy::too_many_arguments)]
pub async fn run_ws_loop_with_state_lock_and_warning(
    cfg: EdgeConfig,
    cred_shared: Arc<Mutex<ControlledNodeCredential>>,
    bridge: Arc<dyn RemoteDesktopBridge>,
    shutdown_rx: watch::Receiver<bool>,
    shutdown_tx: watch::Sender<bool>,
    cred_watch_tx: Option<watch::Sender<ControlledNodeCredential>>,
    ws_state_tx: Option<watch::Sender<String>>,
    server_conn_tx: Option<watch::Sender<Option<ServerConnectionWarning>>>,
    instance_lock: Option<crate::instance_lock::InstanceLockHandle>,
) -> ConnectionExitReason {
    run_ws_loop_with_state_lock_warning_and_a11y(
        cfg,
        cred_shared,
        bridge,
        shutdown_rx,
        shutdown_tx,
        cred_watch_tx,
        ws_state_tx,
        server_conn_tx,
        instance_lock,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn run_ws_loop_with_state_lock_warning_and_a11y(
    cfg: EdgeConfig,
    cred_shared: Arc<Mutex<ControlledNodeCredential>>,
    bridge: Arc<dyn RemoteDesktopBridge>,
    shutdown_rx: watch::Receiver<bool>,
    shutdown_tx: watch::Sender<bool>,
    cred_watch_tx: Option<watch::Sender<ControlledNodeCredential>>,
    ws_state_tx: Option<watch::Sender<String>>,
    server_conn_tx: Option<watch::Sender<Option<ServerConnectionWarning>>>,
    instance_lock: Option<crate::instance_lock::InstanceLockHandle>,
    linux_a11y_coord: Option<Arc<crate::remote_desktop::linux_desktop::LinuxDesktopA11yCoordination>>,
) -> ConnectionExitReason {
    run_ws_loop_with_state_lock_warning_a11y_and_extension(
        cfg,
        cred_shared,
        bridge,
        shutdown_rx,
        shutdown_tx,
        cred_watch_tx,
        ws_state_tx,
        server_conn_tx,
        instance_lock,
        linux_a11y_coord,
        Arc::new(NoopEdgeExtension),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn run_ws_loop_with_state_lock_warning_a11y_and_extension(
    cfg: EdgeConfig,
    cred_shared: Arc<Mutex<ControlledNodeCredential>>,
    bridge: Arc<dyn RemoteDesktopBridge>,
    shutdown_rx: watch::Receiver<bool>,
    shutdown_tx: watch::Sender<bool>,
    cred_watch_tx: Option<watch::Sender<ControlledNodeCredential>>,
    ws_state_tx: Option<watch::Sender<String>>,
    server_conn_tx: Option<watch::Sender<Option<ServerConnectionWarning>>>,
    instance_lock: Option<crate::instance_lock::InstanceLockHandle>,
    linux_a11y_coord: Option<Arc<crate::remote_desktop::linux_desktop::LinuxDesktopA11yCoordination>>,
    edge_ext: Arc<dyn EdgeExtension>,
) -> ConnectionExitReason {
    run_ws_loop_with_heartbeat_and_a11y(
        cfg,
        cred_shared,
        bridge,
        shutdown_rx,
        shutdown_tx,
        cred_watch_tx,
        ws_state_tx,
        server_conn_tx,
        HEARTBEAT_INTERVAL_MS,
        instance_lock,
        linux_a11y_coord,
        edge_ext,
    )
    .await
}

async fn wait_for_shutdown(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow_and_update() {
            return;
        }
        if rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

async fn sleep_or_shutdown(rx: &mut watch::Receiver<bool>, dur: Duration) -> bool {
    if *rx.borrow_and_update() {
        return true;
    }
    tokio::select! {
        _ = tokio::time::sleep(dur) => *rx.borrow_and_update(),
        _ = wait_for_shutdown(rx) => true,
    }
}

fn cred_target_tuple(cred: &ControlledNodeCredential) -> (String, String, String) {
    (
        cred.server_id.clone(),
        cred.server_url.clone(),
        cred.token.clone(),
    )
}

fn cred_target_changed(
    rx: Option<&watch::Receiver<ControlledNodeCredential>>,
    current: &(String, String, String),
) -> bool {
    rx.is_some_and(|r| {
        let b = r.borrow();
        (&b.server_id, &b.server_url, &b.token) != (&current.0, &current.1, &current.2)
    })
}

async fn wait_cred_target_change(
    mut rx: Option<&mut watch::Receiver<ControlledNodeCredential>>,
    current: &(String, String, String),
) {
    loop {
        let Some(r) = rx.as_deref_mut() else {
            std::future::pending::<()>().await;
            return;
        };
        {
            let b = r.borrow_and_update();
            if (&b.server_id, &b.server_url, &b.token) != (&current.0, &current.1, &current.2) {
                return;
            }
        }
        if r.changed().await.is_err() {
            std::future::pending::<()>().await;
            return;
        }
    }
}

enum SleepWake {
    Timeout,
    Shutdown,
    CredChanged,
}

async fn sleep_or_shutdown_or_cred_change(
    shutdown_rx: &mut watch::Receiver<bool>,
    cred_rx: Option<&mut watch::Receiver<ControlledNodeCredential>>,
    current_target: &(String, String, String),
    dur: Duration,
) -> SleepWake {
    if *shutdown_rx.borrow_and_update() {
        return SleepWake::Shutdown;
    }
    if cred_target_changed(cred_rx.as_deref(), current_target) {
        return SleepWake::CredChanged;
    }
    tokio::select! {
        _ = tokio::time::sleep(dur) => {
            if *shutdown_rx.borrow_and_update() {
                SleepWake::Shutdown
            } else {
                SleepWake::Timeout
            }
        }
        _ = wait_for_shutdown(shutdown_rx) => SleepWake::Shutdown,
        _ = wait_cred_target_change(cred_rx, current_target) => SleepWake::CredChanged,
    }
}

async fn close_all_terminals_checked(tm: &MachineTerminalManager, reason: &str) {
    let remaining = tm.close_all(reason).await;
    if remaining > 0 {
        eprintln!(
            "imcodes-edge: {remaining} terminal session(s) remained unfinished after close_all({reason})"
        );
    }
}

async fn finish_shutdown(
    bridge: &Arc<dyn RemoteDesktopBridge>,
    exec_worker: &MachineExecWorker,
    computer_use: &Arc<ComputerUseManager>,
    terminal_manager: &MachineTerminalManager,
    upgrader: &UpgradeCoordinator,
    kvm_plugin: &Arc<KvmPlugin>,
) -> ConnectionExitReason {
    bridge.shutdown();
    kvm_plugin.shutdown().await;
    exec_worker.cancel_all().await;
    computer_use.cancel_all().await;
    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        close_all_terminals_checked(terminal_manager, "shutdown"),
    )
    .await;
    terminal_manager.clear_metered_sink();
    // Never truncate an in-flight upgrade commit/rollback on ordinary SIGTERM/ctrl-C;
    // successful handoff clears `in_flight` right after signaling shutdown and spawns its
    // own 3s OS exit watchdog.
    upgrader.wait_idle().await;
    ConnectionExitReason::Shutdown
}

enum WriterStopReason {
    Closed,
    SendError,
    WriteTimeout,
}

enum ConnectedLoopOutcome {
    Shutdown,
    Disconnected {
        permanent_close: Option<ConnectionExitReason>,
        authority_revoked: bool,
        failure_reason: Option<&'static str>,
        credential_changed: bool,
    },
}

#[allow(clippy::too_many_arguments)]
async fn run_connected_ws_loop<S, R, SE, RE>(
    mut ws_sink: S,
    mut ws_read: R,
    cfg: &EdgeConfig,
    cred_shared: &Arc<Mutex<ControlledNodeCredential>>,
    bridge: &Arc<dyn RemoteDesktopBridge>,
    exec_worker: &MachineExecWorker,
    computer_use: &Arc<ComputerUseManager>,
    terminal_manager: &Arc<MachineTerminalManager>,
    file_state: &Arc<FileTransferState>,
    pf_manager: &Arc<PortForwardManager>,
    upgrader: &UpgradeCoordinator,
    kvm_plugin: &Arc<KvmPlugin>,
    edge_ext: &Arc<dyn EdgeExtension>,
    external_mcp: &Arc<ExternalMcpManager>,
    shutdown_rx: &mut watch::Receiver<bool>,
    shutdown_tx: &watch::Sender<bool>,
    cred_watch_tx: Option<&watch::Sender<ControlledNodeCredential>>,
    initial_cred_target: (String, String, String),
    mut cred_target_rx: Option<watch::Receiver<ControlledNodeCredential>>,
    ws_state_tx: Option<&watch::Sender<String>>,
    server_conn_tx: Option<&watch::Sender<Option<ServerConnectionWarning>>>,
    auth_tx: &watch::Sender<bool>,
    auth_rx: &watch::Receiver<bool>,
    out_tx: &mpsc::UnboundedSender<Value>,
    mut out_rx: mpsc::UnboundedReceiver<Value>,
    pty_out_tx: &mpsc::UnboundedSender<MeteredTerminalFrame>,
    mut pty_out_rx: mpsc::UnboundedReceiver<MeteredTerminalFrame>,
    ws_buffered_bytes: &Arc<AtomicUsize>,
    sent_caps: &[String],
    heartbeat_interval_ms: u64,
    ws_write_timeout: Duration,
    backoff_ms: &mut u64,
) -> ConnectedLoopOutcome
where
    S: Sink<Message, Error = SE> + Unpin + Send + 'static,
    R: Stream<Item = Result<Message, RE>> + Unpin + Send,
    SE: Send + 'static,
    RE: 'static,
{
    let mut hb_interval = tokio::time::interval_at(
        Instant::now() + Duration::from_millis(heartbeat_interval_ms),
        Duration::from_millis(heartbeat_interval_ms),
    );
    hb_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_inbound = Instant::now();
    let mut last_superseded_check = Instant::now();
    let mut session_auth = SessionAuthState::default();
    let mut permanent_close: Option<ConnectionExitReason> = None;
    let mut authority_revoked = false;
    let mut failure_reason: Option<&'static str> = None;
    let mut credential_target_changed = false;
    let mut cap_watch = bridge.capability_watch();
    let mut kvm_cap_watch = kvm_plugin.capability_watch();
    let mut fence_watch = bridge.upgrade_fence_watch();
    let kvm_frame_queue = Arc::new(crate::kvm::video::BoundedDropOldestFrameQueue::new(
        crate::kvm::KVM_LIMIT_MAX_STREAM_QUEUE_FRAMES,
    ));
    kvm_plugin.bind_frame_queue(Arc::clone(&kvm_frame_queue));

    // Dedicated single-writer task so stalled socket writes (TCP backpressure)
    // never block inbound control polling (close, heartbeat silence detection, shutdown).
    let (ctrl_ws_tx, mut ctrl_ws_rx) = mpsc::channel::<Message>(64);
    let (writer_shutdown_tx, mut writer_shutdown_rx) = watch::channel(false);
    let (writer_done_tx, mut writer_done_rx) = tokio::sync::oneshot::channel::<WriterStopReason>();

    let ws_buffered_bytes_writer = Arc::clone(ws_buffered_bytes);
    let pf_manager_writer = Arc::clone(pf_manager);
    let terminal_manager_writer = Arc::clone(terminal_manager);
    let auth_rx_writer = auth_rx.clone();
    let kvm_frame_queue_writer = Arc::clone(&kvm_frame_queue);
    let kvm_plugin_writer = Arc::clone(kvm_plugin);

    let mut writer_handle = tokio::spawn(async move {
        let mut stop_reason = WriterStopReason::Closed;
        loop {
            if *writer_shutdown_rx.borrow() {
                let _ = tokio::time::timeout(Duration::from_millis(750), ws_sink.close()).await;
                break;
            }
            let next_item: Option<(Message, Option<MeteredTerminalFrame>)> = tokio::select! {
                biased;
                changed = writer_shutdown_rx.changed() => {
                    if changed.is_ok() && *writer_shutdown_rx.borrow() {
                        let _ = tokio::time::timeout(Duration::from_millis(750), ws_sink.close()).await;
                        break;
                    }
                    None
                }
                ctrl_msg = ctrl_ws_rx.recv() => match ctrl_msg {
                    Some(msg) => Some((msg, None)),
                    None => break,
                },
                outbound = out_rx.recv() => match outbound {
                    Some(val) => {
                        let is_relay = val.get("type").and_then(|v| v.as_str()) == Some("port_forward.relay_frame");
                        let text = val.to_string();
                        let text_len = text.len();
                        if is_relay {
                            let _ = ws_buffered_bytes_writer.fetch_update(
                                Ordering::AcqRel,
                                Ordering::Acquire,
                                |cur| Some(cur.saturating_sub(text_len)),
                            );
                            pf_manager_writer.notify_ws_flushed();
                            terminal_manager_writer.notify_ws_flushed();
                        }
                        if !*auth_rx_writer.borrow() {
                            None
                        } else {
                            Some((Message::Text(text.into()), None))
                        }
                    }
                    None => break,
                },
                term_outbound = pty_out_rx.recv() => match term_outbound {
                    Some(frame) => {
                        if !*auth_rx_writer.borrow() {
                            None
                        } else if frame
                            .output_session_gen()
                            .is_some_and(|session_gen| {
                                terminal_manager_writer.is_session_output_suppressed(session_gen)
                            })
                        {
                            None
                        } else {
                            let text = frame.payload.to_string();
                            Some((Message::Text(text.into()), Some(frame)))
                        }
                    }
                    None => break,
                },
                kvm_frame = kvm_frame_queue_writer.pop() => match kvm_frame {
                    Some(frame) => {
                        if !*auth_rx_writer.borrow() || !kvm_plugin_writer.has_active_viewers() {
                            None
                        } else {
                            let text = frame.into_ws_value().to_string();
                            Some((Message::Text(text.into()), None))
                        }
                    }
                    None => break,
                },
            };

            let Some((msg, _permit_guard)) = next_item else {
                continue;
            };
            match tokio::time::timeout(ws_write_timeout, ws_sink.send(msg)).await {
                Ok(Ok(())) => {}
                Ok(Err(_)) => {
                    stop_reason = WriterStopReason::SendError;
                    break;
                }
                Err(_) => {
                    eprintln!("imcodes-edge: ws write timeout, reconnecting");
                    let _ = tokio::time::timeout(Duration::from_millis(250), ws_sink.close()).await;
                    stop_reason = WriterStopReason::WriteTimeout;
                    break;
                }
            }
        }
        let _ = writer_done_tx.send(stop_reason);
    });

    let mut is_shutdown = false;
    loop {
        if *shutdown_rx.borrow() {
            let _ = auth_tx.send(false);
            bridge.on_disconnected();
            is_shutdown = true;
            break;
        }
        if cred_target_changed(cred_target_rx.as_ref(), &initial_cred_target)
            || cred_target_tuple(&*cred_shared.lock().await) != initial_cred_target
        {
            eprintln!("imcodes-edge: credential target changed before loop, reconnecting WS client");
            credential_target_changed = true;
            let _ = auth_tx.send(false);
            break;
        }
        tokio::select! {
            biased;
            changed = shutdown_rx.changed() => {
                if changed.is_ok() && *shutdown_rx.borrow() {
                    let _ = auth_tx.send(false);
                    bridge.on_disconnected();
                    is_shutdown = true;
                    break;
                }
            }
            writer_res = &mut writer_done_rx => {
                if !session_auth.authenticated {
                    failure_reason = Some(match writer_res {
                        Ok(WriterStopReason::WriteTimeout) => SERVER_CONN_REASON_TCP_TIMEOUT,
                        _ => SERVER_CONN_REASON_RESET,
                    });
                }
                let _ = auth_tx.send(false);
                break;
            }
            cap_changed = async {
                match cap_watch.as_mut() {
                    Some(rx) => rx.changed().await.is_ok(),
                    None => std::future::pending::<bool>().await,
                }
            } => {
                if cap_changed
                    && *auth_rx.borrow()
                    && !bridge.is_upgrade_blocked()
                    && build_advertised_capabilities_with_kvm(bridge.as_ref(), Some(kvm_plugin.as_ref())) != sent_caps
                {
                    eprintln!("imcodes-edge: capabilities changed, reconnecting to republish auth frame");
                    let _ = auth_tx.send(false);
                    break;
                }
            }
            kvm_cap_changed = kvm_cap_watch.changed() => {
                if kvm_cap_changed.is_ok()
                    && *auth_rx.borrow()
                    && !bridge.is_upgrade_blocked()
                {
                    let new_caps = build_advertised_capabilities_with_kvm(bridge.as_ref(), Some(kvm_plugin.as_ref()));
                    if new_caps != sent_caps {
                        let kvm_caps: Vec<&str> = new_caps
                            .iter()
                            .map(String::as_str)
                            .filter(|c| c.starts_with("kvm.") || c.starts_with("remote.desktop."))
                            .collect();
                        eprintln!(
                            "imcodes-edge: kvm capabilities changed ({:?}), reconnecting to republish auth frame",
                            kvm_caps
                        );
                        let _ = auth_tx.send(false);
                        break;
                    }
                }
            }
            fence_changed = async {
                match fence_watch.as_mut() {
                    Some(rx) => rx.changed().await.is_ok(),
                    None => std::future::pending::<bool>().await,
                }
            } => {
                if fence_changed && *auth_rx.borrow() {
                    upgrader
                        .retry_deferred_if_ready(out_tx.clone(), shutdown_tx.clone(), auth_rx.clone())
                        .await;
                    if !bridge.is_upgrade_blocked()
                        && build_advertised_capabilities_with_kvm(bridge.as_ref(), Some(kvm_plugin.as_ref())) != sent_caps
                    {
                        eprintln!("imcodes-edge: capabilities changed after fence release, reconnecting");
                        let _ = auth_tx.send(false);
                        break;
                    }
                }
            }
            _ = wait_cred_target_change(cred_target_rx.as_mut(), &initial_cred_target) => {
                eprintln!("imcodes-edge: credential target changed, reconnecting WS client");
                credential_target_changed = true;
                let _ = auth_tx.send(false);
                break;
            }
            _ = hb_interval.tick() => {
                let _ = write_liveness_lease(cfg);
                if last_superseded_check.elapsed() >= SUPERSEDED_EXE_CHECK_INTERVAL {
                    last_superseded_check = Instant::now();
                    if should_exit_superseded_exe(upgrader) {
                        eprintln!(
                            "imcodes-edge: current executable is superseded (.upgrade-old / deleted); yielding WS connection"
                        );
                        let _ = auth_tx.send(false);
                        let _ = shutdown_tx.send(true);
                        is_shutdown = true;
                        break;
                    }
                }
                if last_inbound.elapsed() > Duration::from_millis(SILENCE_TIMEOUT_MS) {
                    eprintln!("imcodes-edge: ws silence timeout, reconnecting");
                    if !session_auth.authenticated {
                        failure_reason = Some(SERVER_CONN_REASON_OTHER);
                    }
                    let _ = auth_tx.send(false);
                    break;
                }
                let hb = build_heartbeat_frame_for(bridge.as_ref());
                let _ = ctrl_ws_tx.try_send(Message::Text(hb.to_string().into()));
            }
            inbound = ws_read.next() => {
                match inbound {
                    Some(Ok(Message::Text(txt))) => {
                        last_inbound = Instant::now();
                        let was_auth = session_auth.authenticated;
                        let decision = handle_inbound_text_frame_with_managers_and_kvm_and_ext_and_mcp(
                            &txt,
                            &mut session_auth,
                            auth_tx,
                            auth_rx,
                            cred_shared,
                            cfg,
                            exec_worker,
                            file_state,
                            pf_manager,
                            upgrader,
                            bridge,
                            out_tx,
                            shutdown_tx,
                            crate::service::is_upgrade_probe_process(),
                            cred_watch_tx,
                            Some(terminal_manager.as_ref()),
                            Some(computer_use),
                            Some(kvm_plugin),
                            Some(edge_ext),
                            Some(external_mcp),
                        )
                        .await;
                        if !was_auth && session_auth.authenticated {
                            *backoff_ms = INITIAL_BACKOFF_MS;
                            terminal_manager
                                .on_ws_authenticated(
                                    out_tx.clone(),
                                    pty_out_tx.clone(),
                                    Arc::clone(ws_buffered_bytes),
                                    auth_rx.clone(),
                                )
                                .await;
                            if !crate::service::is_upgrade_probe_process() {
                                external_mcp
                                    .on_authenticated(
                                        out_tx.clone(),
                                        auth_rx.clone(),
                                        shutdown_tx.subscribe(),
                                    )
                                    .await;
                            }
                            if let Some(tx) = ws_state_tx {
                                let _ = tx.send("connected".to_string());
                            }
                            clear_server_connection_warning(server_conn_tx);
                        }
                        if decision == InboundDecision::Reconnect {
                            authority_revoked = true;
                            failure_reason = Some(SERVER_CONN_REASON_REJECTED);
                            let _ = auth_tx.send(false);
                            break;
                        }
                    }
                    Some(Ok(Message::Ping(p))) => {
                        last_inbound = Instant::now();
                        let _ = ctrl_ws_tx.try_send(Message::Pong(p));
                    }
                    Some(Ok(Message::Close(frame))) => {
                        let _ = auth_tx.send(false);
                        let mut close_code: Option<u16> = None;
                        if let Some(cf) = frame {
                            let code = u16::from(cf.code);
                            close_code = Some(code);
                            if code == 4002 {
                                permanent_close = Some(ConnectionExitReason::PermanentClose {
                                    code,
                                    reason: "capabilities_rejected",
                                });
                            } else if code == 4003 {
                                permanent_close = Some(ConnectionExitReason::PermanentClose {
                                    code,
                                    reason: "credential_revoked",
                                });
                            }
                        }
                        if matches!(close_code, Some(4001 | 4002 | 4003)) {
                            failure_reason = Some(SERVER_CONN_REASON_REJECTED);
                        } else if !session_auth.authenticated {
                            failure_reason = Some(SERVER_CONN_REASON_RESET);
                        }
                        break;
                    }
                    Some(Err(err)) => {
                        if !session_auth.authenticated {
                            let classified = (&err as &dyn std::any::Any)
                                .downcast_ref::<tokio_tungstenite::tungstenite::Error>()
                                .map(classify_ws_connect_error)
                                .unwrap_or(SERVER_CONN_REASON_RESET);
                            failure_reason = Some(classified);
                        }
                        let _ = auth_tx.send(false);
                        break;
                    }
                    None => {
                        if !session_auth.authenticated {
                            failure_reason = Some(SERVER_CONN_REASON_RESET);
                        }
                        let _ = auth_tx.send(false);
                        break;
                    }
                    _ => {}
                }
            }
        }
    }

    kvm_frame_queue.close();
    external_mcp.cancel_all().await;
    let _ = writer_shutdown_tx.send(true);
    if tokio::time::timeout(Duration::from_millis(750), &mut writer_handle)
        .await
        .is_err()
    {
        writer_handle.abort();
        let _ = writer_handle.await;
    }

    if is_shutdown {
        ConnectedLoopOutcome::Shutdown
    } else {
        ConnectedLoopOutcome::Disconnected {
            permanent_close,
            authority_revoked,
            failure_reason,
            credential_changed: credential_target_changed,
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_ws_loop_with_heartbeat(
    cfg: EdgeConfig,
    cred_shared: Arc<Mutex<ControlledNodeCredential>>,
    bridge: Arc<dyn RemoteDesktopBridge>,
    shutdown_rx: watch::Receiver<bool>,
    shutdown_tx: watch::Sender<bool>,
    cred_watch_tx: Option<watch::Sender<ControlledNodeCredential>>,
    ws_state_tx: Option<watch::Sender<String>>,
    server_conn_tx: Option<watch::Sender<Option<ServerConnectionWarning>>>,
    heartbeat_interval_ms: u64,
    instance_lock: Option<crate::instance_lock::InstanceLockHandle>,
) -> ConnectionExitReason {
    run_ws_loop_with_heartbeat_and_a11y(
        cfg,
        cred_shared,
        bridge,
        shutdown_rx,
        shutdown_tx,
        cred_watch_tx,
        ws_state_tx,
        server_conn_tx,
        heartbeat_interval_ms,
        instance_lock,
        None,
        Arc::new(NoopEdgeExtension),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn run_ws_loop_with_heartbeat_and_a11y(
    cfg: EdgeConfig,
    cred_shared: Arc<Mutex<ControlledNodeCredential>>,
    bridge: Arc<dyn RemoteDesktopBridge>,
    mut shutdown_rx: watch::Receiver<bool>,
    shutdown_tx: watch::Sender<bool>,
    cred_watch_tx: Option<watch::Sender<ControlledNodeCredential>>,
    ws_state_tx: Option<watch::Sender<String>>,
    server_conn_tx: Option<watch::Sender<Option<ServerConnectionWarning>>>,
    heartbeat_interval_ms: u64,
    instance_lock: Option<crate::instance_lock::InstanceLockHandle>,
    linux_a11y_coord: Option<Arc<crate::remote_desktop::linux_desktop::LinuxDesktopA11yCoordination>>,
    edge_ext: Arc<dyn EdgeExtension>,
) -> ConnectionExitReason {
    #[allow(deprecated)] // ring avoids aws-lc-rs CMake/NASM build requirements across musl/Windows targets
    let _ = rustls::crypto::ring::default_provider().install_default();

    let bridge: Arc<dyn RemoteDesktopBridge> =
        Arc::new(CompositeRemoteDesktopBridge::new(bridge, Arc::clone(&edge_ext)));

    let initial_cred = cred_shared.lock().await.clone();
    let exec_worker = MachineExecWorker::with_bound_user(initial_cred.bound_user.clone());
    let kvm_plugin = Arc::new(KvmPlugin::from_state_dir(Some(cfg.state_dir.clone())));
    kvm_plugin.probe_if_explicitly_configured().await;
    bridge.attach_kvm_plugin(Arc::clone(&kvm_plugin));
    let mut cu_mgr =
        ComputerUseManager::with_provisioning(cfg.state_dir.clone(), cred_shared.clone())
            .with_remote_desktop_bridge(Arc::clone(&bridge))
            .with_kvm_plugin(Arc::clone(&kvm_plugin));
    if let Some(coord) = linux_a11y_coord {
        cu_mgr = cu_mgr.with_linux_a11y_coordination(coord);
    }
    let computer_use = Arc::new(cu_mgr);
    let external_mcp = Arc::new(ExternalMcpManager::new());
    let terminal_manager = Arc::new(MachineTerminalManager::with_bound_user(
        initial_cred.bound_user.clone(),
    ));
    let mut file_state = Arc::new(
        FileTransferState::new(
            initial_cred.server_id.clone(),
            initial_cred.server_url.clone(),
            cfg.clone(),
        )
        .with_bound_user(initial_cred.bound_user.clone()),
    );
    let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone())
        .with_instance_lock(instance_lock);

    let mut backoff_ms = INITIAL_BACKOFF_MS;

    loop {
        if *shutdown_rx.borrow() {
            return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin).await;
        }
        if should_exit_superseded_exe(&upgrader) {
            eprintln!(
                "imcodes-edge: current executable is superseded (.upgrade-old / deleted); exiting WS loop"
            );
            return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin).await;
        }
        if let Some(ref tx) = ws_state_tx {
            let _ = tx.send("connecting".to_string());
        }

        let mut dial_cred_rx = cred_watch_tx.as_ref().map(|tx| tx.subscribe());
        let cred_snapshot = cred_shared.lock().await.clone();
        let dial_cred_target = cred_target_tuple(&cred_snapshot);
        if file_state.server_id != cred_snapshot.server_id
            || file_state.server_url != cred_snapshot.server_url
            || file_state.bound_user != cred_snapshot.bound_user
        {
            file_state = Arc::new(
                FileTransferState::new(
                    cred_snapshot.server_id.clone(),
                    cred_snapshot.server_url.clone(),
                    cfg.clone(),
                )
                .with_bound_user(cred_snapshot.bound_user.clone()),
            );
        }
        let conn_target = sanitize_server_connection_target(&cred_snapshot.server_url);
        let ws_url = match build_ws_url(&cred_snapshot.server_url, &cred_snapshot.server_id) {
            Ok(u) => u,
            Err(err) => {
                eprintln!("imcodes-edge: invalid ws url: {err}");
                if !*shutdown_rx.borrow() {
                    publish_server_connection_warning(
                        server_conn_tx.as_ref(),
                        &conn_target,
                        SERVER_CONN_REASON_OTHER,
                    );
                }
                match sleep_or_shutdown_or_cred_change(
                    &mut shutdown_rx,
                    dial_cred_rx.as_mut(),
                    &dial_cred_target,
                    Duration::from_millis(backoff_ms),
                )
                .await
                {
                    SleepWake::Shutdown => {
                        return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin)
                            .await;
                    }
                    SleepWake::CredChanged => {
                        backoff_ms = INITIAL_BACKOFF_MS;
                        continue;
                    }
                    SleepWake::Timeout => {}
                }
                backoff_ms = (backoff_ms * 2).min(MAX_BACKOFF_MS);
                continue;
            }
        };

        let _ = write_liveness_lease(&cfg);

        enum DialStepOutcome<T> {
            Ready(T),
            Shutdown,
            CredChanged,
        }

        let connect_res = tokio::select! {
            res = tokio::time::timeout(
                Duration::from_millis(WS_CONNECT_TIMEOUT_MS),
                tokio_tungstenite::connect_async(&ws_url),
            ) => DialStepOutcome::Ready(res),
            _ = wait_for_shutdown(&mut shutdown_rx) => DialStepOutcome::Shutdown,
            _ = wait_cred_target_change(dial_cred_rx.as_mut(), &dial_cred_target) => DialStepOutcome::CredChanged,
        };

        match connect_res {
            DialStepOutcome::Shutdown => {
                return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin).await;
            }
            DialStepOutcome::CredChanged => {
                eprintln!("imcodes-edge: credential target changed during WS connect, restarting dial");
                backoff_ms = INITIAL_BACKOFF_MS;
                continue;
            }
            DialStepOutcome::Ready(Ok(Ok((ws_stream, _)))) => {
                let (mut ws_sink, ws_read) = ws_stream.split();
                let (out_tx, out_rx) = mpsc::unbounded_channel::<Value>();
                let (pty_out_tx, pty_out_rx) = mpsc::unbounded_channel::<MeteredTerminalFrame>();
                let (auth_tx, auth_rx) = watch::channel(false);
                let ws_buffered_bytes = Arc::new(AtomicUsize::new(0));
                let pf_manager = Arc::new(match PortForwardManager::new(
                    cfg.state_dir.clone(),
                    out_tx.clone(),
                    Arc::clone(&ws_buffered_bytes),
                    ManagerOptions::default(),
                ) {
                    Ok(m) => m,
                    Err(e) => {
                        eprintln!("imcodes-edge: failed to initialize port-forward manager: {e}");
                        match sleep_or_shutdown_or_cred_change(
                            &mut shutdown_rx,
                            dial_cred_rx.as_mut(),
                            &dial_cred_target,
                            Duration::from_millis(backoff_ms),
                        )
                        .await
                        {
                            SleepWake::Shutdown => {
                                return finish_shutdown(
                                    &bridge,
                                    &exec_worker,
                                    &computer_use,
                                    &terminal_manager,
                                    &upgrader,
                                    &kvm_plugin,
                                )
                                .await;
                            }
                            SleepWake::CredChanged => {
                                backoff_ms = INITIAL_BACKOFF_MS;
                                continue;
                            }
                            SleepWake::Timeout => {}
                        }
                        backoff_ms = (backoff_ms * 2).min(MAX_BACKOFF_MS);
                        continue;
                    }
                });
                let sent_caps = build_advertised_capabilities_with_kvm(bridge.as_ref(), Some(kvm_plugin.as_ref()));
                let kvm_caps: Vec<&str> = sent_caps
                    .iter()
                    .map(String::as_str)
                    .filter(|c| c.starts_with("kvm.") || c.starts_with("remote.desktop."))
                    .collect();
                if !kvm_caps.is_empty() {
                    eprintln!("imcodes-edge: publishing auth frame with kvm capabilities: {:?}", kvm_caps);
                }
                let auth_frame = build_auth_frame_with_kvm(&cred_snapshot, bridge.as_ref(), Some(kvm_plugin.as_ref()));
                let auth_send_res = tokio::select! {
                    res = ws_sink.send(Message::Text(auth_frame.to_string().into())) => DialStepOutcome::Ready(res),
                    _ = wait_for_shutdown(&mut shutdown_rx) => DialStepOutcome::Shutdown,
                    _ = wait_cred_target_change(dial_cred_rx.as_mut(), &dial_cred_target) => DialStepOutcome::CredChanged,
                };
                match auth_send_res {
                    DialStepOutcome::Shutdown => {
                        let _ = auth_tx.send(false);
                        bridge.on_disconnected();
                        pf_manager.close_all("shutdown").await;
                        return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin)
                            .await;
                    }
                    DialStepOutcome::CredChanged => {
                        let _ = auth_tx.send(false);
                        bridge.on_disconnected();
                        pf_manager.close_all("cred_changed").await;
                        backoff_ms = INITIAL_BACKOFF_MS;
                        continue;
                    }
                    DialStepOutcome::Ready(Err(err)) => {
                        let _ = auth_tx.send(false);
                        if !*shutdown_rx.borrow() {
                            publish_server_connection_warning(
                                server_conn_tx.as_ref(),
                                &conn_target,
                                classify_ws_connect_error(&err),
                            );
                        }
                        bridge.on_disconnected();
                        exec_worker.cancel_all().await;
                        terminal_manager.detach_transport("ws_disconnected").await;
                        pf_manager.close_all("ws_disconnected").await;
                        match sleep_or_shutdown_or_cred_change(
                            &mut shutdown_rx,
                            dial_cred_rx.as_mut(),
                            &dial_cred_target,
                            Duration::from_millis(backoff_ms),
                        )
                        .await
                        {
                            SleepWake::Shutdown => {
                                return finish_shutdown(
                                    &bridge,
                                    &exec_worker,
                                    &computer_use,
                                    &terminal_manager,
                                    &upgrader,
                                    &kvm_plugin,
                                )
                                .await;
                            }
                            SleepWake::CredChanged => {
                                backoff_ms = INITIAL_BACKOFF_MS;
                                continue;
                            }
                            SleepWake::Timeout => {}
                        }
                        backoff_ms = (backoff_ms * 2).min(MAX_BACKOFF_MS);
                        continue;
                    }
                    DialStepOutcome::Ready(Ok(())) => {}
                }

                // Send initial heartbeat immediately after auth so server can issue
                // heartbeat_ack without a 5-second unauthenticated startup window.
                let _ = write_liveness_lease(&cfg);
                let hb_send_res = tokio::select! {
                    res = ws_sink.send(Message::Text(build_heartbeat_frame_for(bridge.as_ref()).to_string().into())) => DialStepOutcome::Ready(res),
                    _ = wait_for_shutdown(&mut shutdown_rx) => DialStepOutcome::Shutdown,
                    _ = wait_cred_target_change(dial_cred_rx.as_mut(), &dial_cred_target) => DialStepOutcome::CredChanged,
                };
                match hb_send_res {
                    DialStepOutcome::Shutdown => {
                        let _ = auth_tx.send(false);
                        bridge.on_disconnected();
                        pf_manager.close_all("shutdown").await;
                        return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin)
                            .await;
                    }
                    DialStepOutcome::CredChanged => {
                        let _ = auth_tx.send(false);
                        bridge.on_disconnected();
                        pf_manager.close_all("cred_changed").await;
                        backoff_ms = INITIAL_BACKOFF_MS;
                        continue;
                    }
                    DialStepOutcome::Ready(Err(err)) => {
                        let _ = auth_tx.send(false);
                        if !*shutdown_rx.borrow() {
                            publish_server_connection_warning(
                                server_conn_tx.as_ref(),
                                &conn_target,
                                classify_ws_connect_error(&err),
                            );
                        }
                        bridge.on_disconnected();
                        exec_worker.cancel_all().await;
                        terminal_manager.detach_transport("ws_disconnected").await;
                        pf_manager.close_all("ws_disconnected").await;
                        match sleep_or_shutdown_or_cred_change(
                            &mut shutdown_rx,
                            dial_cred_rx.as_mut(),
                            &dial_cred_target,
                            Duration::from_millis(backoff_ms),
                        )
                        .await
                        {
                            SleepWake::Shutdown => {
                                return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin).await;
                            }
                            SleepWake::CredChanged => {
                                backoff_ms = INITIAL_BACKOFF_MS;
                                continue;
                            }
                            SleepWake::Timeout => {}
                        }
                        backoff_ms = (backoff_ms * 2).min(MAX_BACKOFF_MS);
                        continue;
                    }
                    DialStepOutcome::Ready(Ok(())) => {}
                }

                if cred_target_changed(dial_cred_rx.as_ref(), &dial_cred_target)
                    || cred_target_tuple(&*cred_shared.lock().await) != dial_cred_target
                {
                    let _ = auth_tx.send(false);
                    bridge.on_disconnected();
                    pf_manager.close_all("cred_changed").await;
                    backoff_ms = INITIAL_BACKOFF_MS;
                    continue;
                }

                let (permanent_close, authority_revoked, failure_reason, credential_changed) = match run_connected_ws_loop(
                    ws_sink,
                    ws_read,
                    &cfg,
                    &cred_shared,
                    &bridge,
                    &exec_worker,
                    &computer_use,
                    &terminal_manager,
                    &file_state,
                    &pf_manager,
                    &upgrader,
                    &kvm_plugin,
                    &edge_ext,
                    &external_mcp,
                    &mut shutdown_rx,
                    &shutdown_tx,
                    cred_watch_tx.as_ref(),
                    dial_cred_target.clone(),
                    dial_cred_rx.clone(),
                    ws_state_tx.as_ref(),
                    server_conn_tx.as_ref(),
                    &auth_tx,
                    &auth_rx,
                    &out_tx,
                    out_rx,
                    &pty_out_tx,
                    pty_out_rx,
                    &ws_buffered_bytes,
                    &sent_caps,
                    heartbeat_interval_ms,
                    Duration::from_millis(WS_SEND_TIMEOUT_MS),
                    &mut backoff_ms,
                )
                .await
                {
                    ConnectedLoopOutcome::Shutdown => {
                        pf_manager.close_all("shutdown").await;
                        return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin)
                            .await;
                    }
                    ConnectedLoopOutcome::Disconnected {
                        permanent_close,
                        authority_revoked,
                        failure_reason,
                        credential_changed,
                    } => (permanent_close, authority_revoked, failure_reason, credential_changed),
                };

                let _ = auth_tx.send(false);
                kvm_plugin.on_disconnected().await;
                if let Some(ref tx) = ws_state_tx {
                    let _ = tx.send("disconnected".to_string());
                }
                if !*shutdown_rx.borrow() {
                    if let Some(reason) = failure_reason {
                        publish_server_connection_warning(
                            server_conn_tx.as_ref(),
                            &conn_target,
                            reason,
                        );
                    }
                }
                if permanent_close.is_some() {
                    bridge.on_auth_revoked();
                    computer_use.cancel_all().await;
                    close_all_terminals_checked(&terminal_manager, "authority_revoked").await;
                    terminal_manager.clear_metered_sink();
                } else if authority_revoked {
                    computer_use.cancel_all().await;
                    close_all_terminals_checked(&terminal_manager, "authority_revoked").await;
                    terminal_manager.clear_metered_sink();
                } else {
                    bridge.on_disconnected();
                    terminal_manager.detach_transport("ws_disconnected").await;
                }
                exec_worker.cancel_all().await;
                pf_manager.close_all("ws_disconnected").await;
                if *shutdown_rx.borrow() {
                    return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin)
                        .await;
                }
                if let Some(exit) = permanent_close {
                    bridge.shutdown();
                    kvm_plugin.shutdown().await;
                    return exit;
                }
                if credential_changed {
                    backoff_ms = INITIAL_BACKOFF_MS;
                    continue;
                }
            }
            DialStepOutcome::Ready(Err(_)) => {
                if should_exit_superseded_exe(&upgrader) {
                    eprintln!(
                        "imcodes-edge: current executable is superseded (.upgrade-old / deleted) on ws connect timeout; exiting WS loop"
                    );
                    return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin)
                        .await;
                }
                if !*shutdown_rx.borrow() {
                    publish_server_connection_warning(
                        server_conn_tx.as_ref(),
                        &conn_target,
                        classify_ws_connect_timeout(),
                    );
                }
                let nanos = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .subsec_nanos();
                let jitter_pct = 75 + (nanos % 51) as u64;
                let (sleep_ms, next_backoff) =
                    compute_ws_connect_failure_backoff(backoff_ms, false, None, jitter_pct);
                eprintln!(
                    "imcodes-edge: ws connect timed out after {}ms",
                    WS_CONNECT_TIMEOUT_MS
                );
                match sleep_or_shutdown_or_cred_change(
                    &mut shutdown_rx,
                    dial_cred_rx.as_mut(),
                    &dial_cred_target,
                    Duration::from_millis(sleep_ms),
                )
                .await
                {
                    SleepWake::Shutdown => {
                        return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin)
                            .await;
                    }
                    SleepWake::CredChanged => {
                        backoff_ms = INITIAL_BACKOFF_MS;
                        continue;
                    }
                    SleepWake::Timeout => {}
                }
                backoff_ms = next_backoff;
                continue;
            }
            DialStepOutcome::Ready(Ok(Err(err))) => {
                if should_exit_superseded_exe(&upgrader) {
                    eprintln!(
                        "imcodes-edge: current executable is superseded (.upgrade-old / deleted) on ws connect failure; exiting WS loop"
                    );
                    return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin)
                        .await;
                }
                if !*shutdown_rx.borrow() {
                    publish_server_connection_warning(
                        server_conn_tx.as_ref(),
                        &conn_target,
                        classify_ws_connect_error(&err),
                    );
                }
                let (is_429, retry_after_ms) = extract_ws_rate_limit(&err);
                let nanos = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .subsec_nanos();
                let jitter_pct = 75 + (nanos % 51) as u64;
                let (sleep_ms, next_backoff) = compute_ws_connect_failure_backoff(
                    backoff_ms,
                    is_429,
                    retry_after_ms,
                    jitter_pct,
                );
                if is_429 {
                    eprintln!(
                        "imcodes-edge: ws connect rate-limited (HTTP 429), cooling down {}ms: {err}",
                        sleep_ms
                    );
                } else {
                    eprintln!("imcodes-edge: ws connect failed: {err}");
                }
                match sleep_or_shutdown_or_cred_change(
                    &mut shutdown_rx,
                    dial_cred_rx.as_mut(),
                    &dial_cred_target,
                    Duration::from_millis(sleep_ms),
                )
                .await
                {
                    SleepWake::Shutdown => {
                        return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin)
                            .await;
                    }
                    SleepWake::CredChanged => {
                        backoff_ms = INITIAL_BACKOFF_MS;
                        continue;
                    }
                    SleepWake::Timeout => {}
                }
                backoff_ms = next_backoff;
                continue;
            }
        }

        // Jittered exponential backoff (0.75..1.25 factor via epoch nanos)
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .subsec_nanos();
        let jitter_pct = 75 + (nanos % 51) as u64;
        let (sleep_ms, next_backoff) =
            compute_ws_connect_failure_backoff(backoff_ms, false, None, jitter_pct);
        match sleep_or_shutdown_or_cred_change(
            &mut shutdown_rx,
            dial_cred_rx.as_mut(),
            &dial_cred_target,
            Duration::from_millis(sleep_ms),
        )
        .await
        {
            SleepWake::Shutdown => {
                return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin).await;
            }
            SleepWake::CredChanged => {
                backoff_ms = INITIAL_BACKOFF_MS;
                continue;
            }
            SleepWake::Timeout => {}
        }
        backoff_ms = next_backoff;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::extension::NoopRemoteDesktopBridge;

    #[test]
    fn builds_ws_url_and_bounded_auth_frame() {
        assert_eq!(
            build_ws_url("https://im.example.com/", "srv_1").unwrap(),
            "wss://im.example.com/api/server/srv_1/ws"
        );
        assert_eq!(
            build_ws_url("http://127.0.0.1:3000", "srv_2").unwrap(),
            "ws://127.0.0.1:3000/api/server/srv_2/ws"
        );

        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".into(),
            server_url: "https://im.example.com".into(),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let auth = build_auth_frame(&cred, &NoopRemoteDesktopBridge);
        assert_eq!(auth["type"], "auth");
        assert_eq!(auth["abiProfile"], "edge");
        let caps = auth["capabilities"].as_array().unwrap();
        assert!(caps.len() <= MAX_AUTH_CAPABILITIES);
        assert!(caps.iter().any(|c| c == "controlled-node.safe-self-upgrade.v2"));
        #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
        {
            for cap in [
                "file.transfer.upload_fetch.v1",
                "file.transfer.download_stream.v1",
                "file.transfer.path_handle.v1",
                "file.transfer.directory.v1",
                "file.transfer.directory.query.v1",
                "file.transfer.machine_direct.v1",
                "file.transfer.machine_direct_fetch.v1",
            ] {
                assert!(
                    caps.iter().any(|c| c == cap),
                    "expected advertised capability {cap}"
                );
            }
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
        assert!(!caps.iter().any(|c| c.as_str().is_some_and(|s| s.starts_with("file.transfer."))));

        let non_posix_caps = build_advertised_capabilities_for(&NoopRemoteDesktopBridge, false);
        assert_eq!(
            non_posix_caps,
            vec![
                "controlled-node.safe-self-upgrade.v2",
                MACHINE_TERMINAL_CAPABILITY,
                MACHINE_TERMINAL_REATTACH_CAPABILITY,
                COMPUTER_USE_UI_TREE_BLOCKLIST_CAPABILITY,
            ]
        );
        assert!(
            !non_posix_caps.iter().any(|c| c.starts_with("file.transfer.")),
            "non-POSIX auth must not advertise unimplemented file capabilities"
        );

        let posix_caps = build_advertised_capabilities_for(&NoopRemoteDesktopBridge, true);
        assert!(posix_caps.contains(&"controlled-node.safe-self-upgrade.v2".to_string()));
        assert!(posix_caps.contains(&MACHINE_TERMINAL_CAPABILITY.to_string()));
        assert!(posix_caps.contains(&MACHINE_TERMINAL_REATTACH_CAPABILITY.to_string()));
        assert!(posix_caps.contains(&COMPUTER_USE_UI_TREE_BLOCKLIST_CAPABILITY.to_string()));
        assert!(posix_caps.contains(&"file.transfer.upload_fetch.v1".to_string()));
        assert!(posix_caps.contains(&"file.transfer.download_stream.v1".to_string()));
        assert!(posix_caps.contains(&"file.transfer.path_handle.v1".to_string()));
        assert!(posix_caps.contains(&"file.transfer.directory.v1".to_string()));
        assert!(posix_caps.contains(&"file.transfer.directory.query.v1".to_string()));
        assert!(posix_caps.contains(&"file.transfer.machine_direct.v1".to_string()));
        assert!(posix_caps.contains(&"file.transfer.machine_direct_fetch.v1".to_string()));
        assert_eq!(posix_caps.len(), 11);

        let noop_obj = auth.as_object().unwrap();
        assert!(!noop_obj.contains_key(CONTROLLED_NODE_WORKER_VERSION_FIELD));
        assert!(!noop_obj.contains_key(CONTROLLED_NODE_WORKER_SHA256_FIELD));
        let noop_hb = build_heartbeat_frame_for(&NoopRemoteDesktopBridge);
        let noop_hb_obj = noop_hb.as_object().unwrap();
        assert!(!noop_hb_obj.contains_key(CONTROLLED_NODE_WORKER_VERSION_FIELD));
        assert!(!noop_hb_obj.contains_key(CONTROLLED_NODE_WORKER_SHA256_FIELD));
    }

    struct WorkerTelemetryBridge {
        telemetry: std::sync::Mutex<(Option<String>, Option<String>)>,
    }

    impl RemoteDesktopBridge for WorkerTelemetryBridge {
        fn installed_worker_telemetry(&self) -> (Option<String>, Option<String>) {
            self.telemetry.lock().unwrap().clone()
        }
    }

    #[test]
    fn auth_and_heartbeat_frames_include_live_worker_telemetry() {
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_tel".into(),
            server_url: "https://im.example.com".into(),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let sha_v1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let sha_v2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let bridge = WorkerTelemetryBridge {
            telemetry: std::sync::Mutex::new((
                Some("2026.12.1-dev.1".into()),
                Some(sha_v1.into()),
            )),
        };

        let auth = build_auth_frame(&cred, &bridge);
        assert_eq!(auth[CONTROLLED_NODE_WORKER_VERSION_FIELD], "2026.12.1-dev.1");
        assert_eq!(auth[CONTROLLED_NODE_WORKER_SHA256_FIELD], sha_v1);

        let hb1 = build_heartbeat_frame_for(&bridge);
        assert_eq!(hb1[CONTROLLED_NODE_WORKER_VERSION_FIELD], "2026.12.1-dev.1");
        assert_eq!(hb1[CONTROLLED_NODE_WORKER_SHA256_FIELD], sha_v1);

        *bridge.telemetry.lock().unwrap() = (Some("2026.12.2-dev.2".into()), Some(sha_v2.into()));
        let hb2 = build_heartbeat_frame_for(&bridge);
        assert_eq!(hb2[CONTROLLED_NODE_WORKER_VERSION_FIELD], "2026.12.2-dev.2");
        assert_eq!(hb2[CONTROLLED_NODE_WORKER_SHA256_FIELD], sha_v2);
    }

    #[tokio::test]
    async fn rejects_all_privileged_messages_until_strict_heartbeat_ack() {
        let dir = std::env::temp_dir().join(format!("imcodes_ws_auth_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".into(),
            server_url: "https://im.example.com".into(),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cred_shared = Arc::new(Mutex::new(cred.clone()));
        let exec_worker = MachineExecWorker::new();
        let file_state = Arc::new(FileTransferState::new("srv_1".into(), "https://im.example.com".into(), cfg.clone()));
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let pf_manager = PortForwardManager::new(
            cfg.state_dir.clone(),
            out_tx.clone(),
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions::default(),
        )
        .unwrap();
        let (shutdown_tx, _rx) = watch::channel(false);
        let (auth_tx, auth_rx) = watch::channel(false);
        let mut session = SessionAuthState::default();

        // Pre-auth privileged messages must produce zero side effects
        for payload in [
            json!({ "type": "machine.exec", "correlationId": "unauth-1", "shell": "sh", "command": "echo hi" }),
            json!({ "type": "machine.exec_list", "correlationId": "unauth-list-1" }),
            json!({ "type": "machine.exec_stop", "correlationId": "unauth-stop-1", "all": true }),
            json!({ "type": "machine.terminal.open", "terminalId": "term-unauth-1", "cols": 80, "rows": 24 }),
            json!({ "type": "file.directory_list", "requestId": "req-unauth", "path": dir.to_string_lossy() }),
            json!({ "type": "daemon.upgrade", "targetVersion": "9.9.9" }),
            json!({ "type": "remote_desktop.prepare", "sessionId": "rd-1" }),
            json!({ "type": "controlled_node.worker_refresh_request", "attemptId": "refresh-unauth-1" }),
            json!({ "type": "port_forward.prepare", "tunnelId": "tun-unauth-12345678", "role": "listen" }),
        ] {
            let dec = handle_inbound_text_frame(
                &payload.to_string(),
                &mut session,
                &auth_tx,
                &auth_rx,
                &cred_shared,
                &cfg,
                &exec_worker,
                &file_state,
                &pf_manager,
                &upgrader,
                &bridge,
                &out_tx,
                &shutdown_tx,
            )
            .await;
            assert_eq!(dec, InboundDecision::Continue);
            assert!(!session.authenticated);
            assert!(!*auth_rx.borrow());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(out_rx.try_recv().is_err());

        // Incomplete / mismatched heartbeat_ack must reject and reconnect
        for bad_ack in [
            json!({ "type": "heartbeat_ack", "serverId": "srv_1", "nodeId": "1234567890" }), // missing abiProfile
            json!({ "type": "heartbeat_ack", "abiProfile": "edge", "nodeId": "1234567890" }), // missing serverId
            json!({ "type": "heartbeat_ack", "abiProfile": "edge", "serverId": "srv_1" }), // missing nodeId
            json!({ "type": "heartbeat_ack", "abiProfile": "modern", "serverId": "srv_1", "nodeId": "1234567890" }),
            json!({ "type": "heartbeat_ack", "abiProfile": "edge", "serverId": "srv_other", "nodeId": "1234567890" }),
            json!({ "type": "heartbeat_ack", "abiProfile": "edge", "serverId": "srv_1", "nodeId": "9999999999" }),
        ] {
            let dec = handle_inbound_text_frame(
                &bad_ack.to_string(),
                &mut session,
                &auth_tx,
                &auth_rx,
                &cred_shared,
                &cfg,
                &exec_worker,
                &file_state,
                &pf_manager,
                &upgrader,
                &bridge,
                &out_tx,
                &shutdown_tx,
            )
            .await;
            assert_eq!(dec, InboundDecision::Reconnect);
            assert!(!session.authenticated);
            assert!(!*auth_rx.borrow());
        }

        // Valid heartbeat_ack authenticates session and unlocks commands
        let valid_ack = json!({
            "type": "heartbeat_ack",
            "abiProfile": "edge",
            "serverId": "srv_1",
            "nodeId": "1234567890"
        });
        let dec = handle_inbound_text_frame(
            &valid_ack.to_string(),
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
        )
        .await;
        assert_eq!(dec, InboundDecision::Continue);
        assert!(session.authenticated);
        assert!(*auth_rx.borrow());

        let dir_req = json!({ "type": "file.directory_list", "requestId": "req-auth", "path": dir.to_string_lossy() });
        handle_inbound_text_frame(
            &dir_req.to_string(),
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
        )
        .await;
        let reply = out_rx.recv().await.unwrap();
        #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
        assert_eq!(reply["type"], "file.directory_list_done");
        #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
        {
            assert_eq!(reply["type"], "file.directory_list_error");
            assert_eq!(reply["error"], "unsupported_platform");
        }

        // Later bad heartbeat_ack revokes authenticated state and flips auth_rx false
        let revoked_ack = json!({
            "type": "heartbeat_ack",
            "abiProfile": "edge",
            "serverId": "srv_hijacked",
            "nodeId": "1234567890"
        });
        let dec2 = handle_inbound_text_frame(
            &revoked_ack.to_string(),
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
        )
        .await;
        assert_eq!(dec2, InboundDecision::Reconnect);
        assert!(!session.authenticated);
        assert!(!*auth_rx.borrow());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn enforces_max_auth_capabilities_cap_of_32_and_privileged_refresh_command() {
        struct DupAndManyCapsBridge;
        impl RemoteDesktopBridge for DupAndManyCapsBridge {
            fn capabilities(&self) -> Vec<String> {
                let mut v = vec![
                    "controlled-node.safe-self-upgrade.v2".to_string(),
                    "remote.desktop.dup".to_string(),
                    "remote.desktop.dup".to_string(),
                ];
                v.extend((0..40).map(|i| format!("remote.desktop.cap.{i}")));
                v
            }
        }
        assert!(is_privileged_command("controlled_node.worker_refresh_request"));
        for posix in [true, false] {
            let caps = build_advertised_capabilities_for(&DupAndManyCapsBridge, posix);
            assert_eq!(caps.len(), MAX_AUTH_CAPABILITIES);
            let unique: std::collections::HashSet<&str> = caps.iter().map(|s| s.as_str()).collect();
            assert_eq!(unique.len(), caps.len(), "capabilities must be deduplicated");
            assert!(caps.iter().any(|c| c == "controlled-node.safe-self-upgrade.v2"));
            assert_eq!(caps.iter().filter(|c| *c == "remote.desktop.dup").count(), 1);
        }
    }

    #[tokio::test]
    async fn heartbeat_ack_distinguishes_routine_refresh_from_identity_revocation() {
        #[derive(Default)]
        struct SpyBridge {
            auth_calls: AtomicUsize,
            disconnect_calls: AtomicUsize,
            revoke_calls: AtomicUsize,
            dispatch_calls: AtomicUsize,
        }
        impl RemoteDesktopBridge for SpyBridge {
            fn on_authenticated(
                &self,
                _out_tx: mpsc::UnboundedSender<Value>,
                _auth_rx: watch::Receiver<bool>,
            ) {
                self.auth_calls.fetch_add(1, Ordering::AcqRel);
            }
            fn on_disconnected(&self) {
                self.disconnect_calls.fetch_add(1, Ordering::AcqRel);
            }
            fn on_auth_revoked(&self) {
                self.revoke_calls.fetch_add(1, Ordering::AcqRel);
            }
            fn dispatch_command(
                &self,
                msg_type: &str,
                _payload: &Value,
                _out_tx: &mpsc::UnboundedSender<Value>,
                _auth_rx: &watch::Receiver<bool>,
            ) -> bool {
                self.dispatch_calls.fetch_add(1, Ordering::AcqRel);
                msg_type.starts_with("remote_desktop.")
            }
        }

        let dir = std::env::temp_dir().join(format!("imcodes_ws_hb_gen_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".into(),
            server_url: "https://im.example.com".into(),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cred_shared = Arc::new(Mutex::new(cred));
        let exec_worker = MachineExecWorker::new();
        let file_state = Arc::new(FileTransferState::new(
            "srv_1".into(),
            "https://im.example.com".into(),
            cfg.clone(),
        ));
        let (out_tx, _out_rx) = mpsc::unbounded_channel();
        let pf_manager = PortForwardManager::new(
            cfg.state_dir.clone(),
            out_tx.clone(),
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions::default(),
        )
        .unwrap();
        let (shutdown_tx, _rx) = watch::channel(false);

        let spy = Arc::new(SpyBridge::default());
        let bridge: Arc<dyn RemoteDesktopBridge> = spy.clone();
        let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());

        let (auth_tx, auth_rx) = watch::channel(false);
        let mut session = SessionAuthState::default();
        let valid_ack = json!({
            "type": "heartbeat_ack",
            "abiProfile": "edge",
            "serverId": "srv_1",
            "nodeId": "1234567890"
        })
        .to_string();

        // First valid ack establishes authentication generation.
        assert_eq!(
            handle_inbound_text_frame(
                &valid_ack,
                &mut session,
                &auth_tx,
                &auth_rx,
                &cred_shared,
                &cfg,
                &exec_worker,
                &file_state,
                &pf_manager,
                &upgrader,
                &bridge,
                &out_tx,
                &shutdown_tx,
            )
            .await,
            InboundDecision::Continue
        );
        assert_eq!(spy.auth_calls.load(Ordering::Acquire), 1);

        // Repeated routine heartbeat_ack refreshes confirm same state without re-rotating generation.
        for _ in 0..3 {
            assert_eq!(
                handle_inbound_text_frame(
                    &valid_ack,
                    &mut session,
                    &auth_tx,
                    &auth_rx,
                    &cred_shared,
                    &cfg,
                    &exec_worker,
                    &file_state,
                    &pf_manager,
                    &upgrader,
                    &bridge,
                    &out_tx,
                    &shutdown_tx,
                )
                .await,
                InboundDecision::Continue
            );
            assert!(session.authenticated);
            assert!(*auth_rx.borrow());
        }
        assert_eq!(
            spy.auth_calls.load(Ordering::Acquire),
            1,
            "routine heartbeat_ack refresh must not trigger new auth generation"
        );
        assert_eq!(spy.revoke_calls.load(Ordering::Acquire), 0);
        assert_eq!(spy.disconnect_calls.load(Ordering::Acquire), 0);

        // Every invalid identity acknowledgement (including invalid/conflicting nodeId)
        // must route to on_auth_revoked, never on_disconnected, and block subsequent commands.
        for (idx, bad_ack) in [
            json!({ "type": "heartbeat_ack", "abiProfile": "edge", "serverId": "srv_1" }),
            json!({ "type": "heartbeat_ack", "abiProfile": "edge", "serverId": "srv_1", "nodeId": "bad-id!" }),
            json!({ "type": "heartbeat_ack", "abiProfile": "edge", "serverId": "srv_1", "nodeId": "9999999999" }),
            json!({ "type": "heartbeat_ack", "abiProfile": "edge", "serverId": "srv_other", "nodeId": "1234567890" }),
            json!({ "type": "heartbeat_ack", "abiProfile": "modern", "serverId": "srv_1", "nodeId": "1234567890" }),
        ]
        .into_iter()
        .enumerate()
        {
            // Re-establish authenticated session before testing each invalid ack variant.
            let (tx_i, rx_i) = watch::channel(false);
            let mut sess_i = SessionAuthState::default();
            assert_eq!(
                handle_inbound_text_frame(
                    &valid_ack,
                    &mut sess_i,
                    &tx_i,
                    &rx_i,
                    &cred_shared,
                    &cfg,
                    &exec_worker,
                    &file_state,
                    &pf_manager,
                    &upgrader,
                    &bridge,
                    &out_tx,
                    &shutdown_tx,
                )
                .await,
                InboundDecision::Continue
            );
            let revokes_before = spy.revoke_calls.load(Ordering::Acquire);
            let dec = handle_inbound_text_frame(
                &bad_ack.to_string(),
                &mut sess_i,
                &tx_i,
                &rx_i,
                &cred_shared,
                &cfg,
                &exec_worker,
                &file_state,
                &pf_manager,
                &upgrader,
                &bridge,
                &out_tx,
                &shutdown_tx,
            )
            .await;
            assert_eq!(dec, InboundDecision::Reconnect, "case {idx} must reconnect");
            assert!(!sess_i.authenticated);
            assert!(!*rx_i.borrow());
            assert_eq!(
                spy.revoke_calls.load(Ordering::Acquire),
                revokes_before + 1,
                "case {idx} must call on_auth_revoked"
            );
            assert_eq!(
                spy.disconnect_calls.load(Ordering::Acquire),
                0,
                "case {idx} must not downgrade invalid identity to disconnect grace"
            );

            // Subsequent privileged RD traffic after revocation must be dropped with zero dispatch.
            let dispatches_before = spy.dispatch_calls.load(Ordering::Acquire);
            let rd_req = json!({ "type": "remote_desktop.prepare", "sessionId": "s_rev" }).to_string();
            assert_eq!(
                handle_inbound_text_frame(
                    &rd_req,
                    &mut sess_i,
                    &tx_i,
                    &rx_i,
                    &cred_shared,
                    &cfg,
                    &exec_worker,
                    &file_state,
                    &pf_manager,
                    &upgrader,
                    &bridge,
                    &out_tx,
                    &shutdown_tx,
                )
                .await,
                InboundDecision::Continue
            );
            assert_eq!(spy.dispatch_calls.load(Ordering::Acquire), dispatches_before);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn heartbeat_ack_replays_unacked_upgrade_failure_once_and_clears_on_ack() {
        struct NullBridge;
        impl RemoteDesktopBridge for NullBridge {}

        let dir = std::env::temp_dir().join(format!("imcodes_ws_upg_replay_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".into(),
            server_url: "https://im.example.com".into(),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cred_shared = Arc::new(Mutex::new(cred.clone()));
        let rec = crate::upgrade::UpgradeResultRecord {
            version: "9.9.9".into(),
            ok: false,
            rolled_back: true,
            acknowledged: false,
            failure_id: Some("fid_ws_1".into()),
            reason: Some("version_probe_failed".into()),
            updated_at: 1_700_000_000_000,
        };
        crate::enrollment::atomic_write_json(&cfg.upgrade_result_path(), &rec).unwrap();

        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NullBridge);
        let exec_worker = MachineExecWorker::new();
        let file_state = Arc::new(FileTransferState::new(
            "srv_1".into(),
            "https://im.example.com".into(),
            cfg.clone(),
        ));
        let pf_manager = PortForwardManager::new(
            cfg.state_dir.clone(),
            out_tx.clone(),
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions::default(),
        )
        .unwrap();
        let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
        let mut session = SessionAuthState::default();
        let (auth_tx, auth_rx) = watch::channel(false);
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);

        let hb_ack = json!({
            "type": "heartbeat_ack",
            "serverId": cred.server_id,
            "nodeId": cred.node_id,
            "abiProfile": "edge"
        })
        .to_string();

        // First heartbeat_ack (initial auth) replays the unacked failure once.
        assert_eq!(
            handle_inbound_text_frame(
                &hb_ack,
                &mut session,
                &auth_tx,
                &auth_rx,
                &cred_shared,
                &cfg,
                &exec_worker,
                &file_state,
                &pf_manager,
                &upgrader,
                &bridge,
                &out_tx,
                &shutdown_tx,
            )
            .await,
            InboundDecision::Continue
        );
        let replayed = out_rx.try_recv().unwrap();
        assert_eq!(replayed["type"], "daemon.upgrade_blocked");
        assert_eq!(replayed["reason"], "version_probe_failed");
        assert_eq!(replayed["targetVersion"], "9.9.9");

        // Second heartbeat_ack on same connection does NOT re-spam.
        assert_eq!(
            handle_inbound_text_frame(
                &hb_ack,
                &mut session,
                &auth_tx,
                &auth_rx,
                &cred_shared,
                &cfg,
                &exec_worker,
                &file_state,
                &pf_manager,
                &upgrader,
                &bridge,
                &out_tx,
                &shutdown_tx,
            )
            .await,
            InboundDecision::Continue
        );
        assert!(out_rx.try_recv().is_err());

        // Server ACK marks the failure acknowledged so reconnect stays silent.
        let ack_frame = json!({
            "type": "daemon.upgrade_blocked_ack",
            "disposition": "accepted"
        })
        .to_string();
        assert_eq!(
            handle_inbound_text_frame(
                &ack_frame,
                &mut session,
                &auth_tx,
                &auth_rx,
                &cred_shared,
                &cfg,
                &exec_worker,
                &file_state,
                &pf_manager,
                &upgrader,
                &bridge,
                &out_tx,
                &shutdown_tx,
            )
            .await,
            InboundDecision::Continue
        );
        let updated: crate::upgrade::UpgradeResultRecord =
            serde_json::from_str(&std::fs::read_to_string(cfg.upgrade_result_path()).unwrap()).unwrap();
        assert!(updated.acknowledged);

        let mut session2 = SessionAuthState::default();
        let (auth_tx2, auth_rx2) = watch::channel(false);
        assert_eq!(
            handle_inbound_text_frame(
                &hb_ack,
                &mut session2,
                &auth_tx2,
                &auth_rx2,
                &cred_shared,
                &cfg,
                &exec_worker,
                &file_state,
                &pf_manager,
                &upgrader,
                &bridge,
                &out_tx,
                &shutdown_tx,
            )
            .await,
            InboundDecision::Continue
        );
        assert!(out_rx.try_recv().is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn upgrade_probe_process_skips_replay_ack_and_upgrade_commands() {
        struct NullBridge;
        impl RemoteDesktopBridge for NullBridge {}

        let dir = std::env::temp_dir().join(format!("imcodes_ws_probe_iso_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: Some(dir.join("edge-bin")),
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".into(),
            server_url: "https://im.example.com".into(),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cred_shared = Arc::new(Mutex::new(cred.clone()));
        let rec = crate::upgrade::UpgradeResultRecord {
            version: "9.9.9".into(),
            ok: false,
            rolled_back: true,
            acknowledged: false,
            failure_id: Some("fid_parent".into()),
            reason: Some("version_probe_failed".into()),
            updated_at: 1_700_000_000_000,
        };
        crate::enrollment::atomic_write_json(&cfg.upgrade_result_path(), &rec).unwrap();

        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NullBridge);
        let exec_worker = MachineExecWorker::new();
        let file_state = Arc::new(FileTransferState::new(
            "srv_1".into(),
            "https://im.example.com".into(),
            cfg.clone(),
        ));
        let pf_manager = PortForwardManager::new(
            cfg.state_dir.clone(),
            out_tx.clone(),
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions::default(),
        )
        .unwrap();
        let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
        let mut probe_session = SessionAuthState::default();
        let (auth_tx, auth_rx) = watch::channel(false);
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);

        let hb_ack = json!({
            "type": "heartbeat_ack",
            "serverId": cred.server_id,
            "nodeId": cred.node_id,
            "abiProfile": "edge"
        })
        .to_string();
        let ack_frame = json!({
            "type": "daemon.upgrade_blocked_ack",
            "disposition": "accepted"
        })
        .to_string();
        let cmd_frame = json!({
            "type": "daemon.upgrade",
            "targetVersion": "9.9.9"
        })
        .to_string();

        for frame in [&hb_ack, &ack_frame, &cmd_frame] {
            assert_eq!(
                handle_inbound_text_frame_with_probe_mode(
                    frame,
                    &mut probe_session,
                    &auth_tx,
                    &auth_rx,
                    &cred_shared,
                    &cfg,
                    &exec_worker,
                    &file_state,
                    &pf_manager,
                    &upgrader,
                    &bridge,
                    &out_tx,
                    &shutdown_tx,
                    true,
                )
                .await,
                InboundDecision::Continue
            );
        }

        // Probe must emit nothing and leave parent's unacked failure untouched.
        assert!(out_rx.try_recv().is_err());
        let untouched: crate::upgrade::UpgradeResultRecord =
            serde_json::from_str(&std::fs::read_to_string(cfg.upgrade_result_path()).unwrap()).unwrap();
        assert!(!untouched.acknowledged);
        assert_eq!(untouched.failure_id.as_deref(), Some("fid_parent"));

        // Non-probe MainPID replays cleanly!
        let mut main_session = SessionAuthState::default();
        let (m_auth_tx, m_auth_rx) = watch::channel(false);
        handle_inbound_text_frame_with_probe_mode(
            &hb_ack,
            &mut main_session,
            &m_auth_tx,
            &m_auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
        )
        .await;
        let replayed = out_rx.try_recv().unwrap();
        assert_eq!(replayed["type"], "daemon.upgrade_blocked");
        assert_eq!(replayed["reason"], "version_probe_failed");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn node_context_notifications_are_accepted_pre_and_post_auth_and_caps_stay_within_limit() {
        use crate::remote_desktop::artifact::{
            linux_verified_capabilities, macos_verified_capabilities, windows_verified_capabilities,
        };
        use crate::remote_desktop::{
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT, REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE,
        };

        assert!(!is_privileged_command(REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT));
        assert!(!is_privileged_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE
        ));
        assert!(is_privileged_command("remote_desktop.prepare"));

        let dir = std::env::temp_dir().join(format!("ws_node_ctx_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: dir.join("credential.json"),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_ctx".into(),
            server_url: "https://imcodes.test".into(),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: ABI_PROFILE_EDGE.into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cred_shared = Arc::new(Mutex::new(cred.clone()));
        let exec_worker = MachineExecWorker::new();
        let file_state = Arc::new(FileTransferState::new(
            cred.server_id.clone(),
            cred.server_url.clone(),
            cfg.clone(),
        ));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let pf_manager = PortForwardManager::new(
            cfg.state_dir.clone(),
            out_tx.clone(),
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions::default(),
        )
        .unwrap();
        let bridge: Arc<dyn RemoteDesktopBridge> =
            Arc::new(crate::remote_desktop::bridge::EdgeRemoteDesktopBridge::new(
                cfg.clone(),
                cred_shared.clone(),
            ));
        let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
        let mut session = SessionAuthState::default();
        let (auth_tx, auth_rx) = watch::channel(false);
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);

        let current_frame = json!({
            "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            "hostId": "host_canonical_1",
            "daemonGeneration": 1
        })
        .to_string();
        let unavail_frame = json!({
            "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE,
            "daemonGeneration": 1
        })
        .to_string();
        let hb_ack = json!({
            "type": "heartbeat_ack",
            "serverId": cred.server_id,
            "nodeId": cred.node_id,
            "abiProfile": "edge"
        })
        .to_string();

        // Pre-auth notifications succeed with no error/reconnect/outbound noise
        for frame in [&current_frame, &unavail_frame] {
            assert_eq!(
                handle_inbound_text_frame_with_probe_mode(
                    frame,
                    &mut session,
                    &auth_tx,
                    &auth_rx,
                    &cred_shared,
                    &cfg,
                    &exec_worker,
                    &file_state,
                    &pf_manager,
                    &upgrader,
                    &bridge,
                    &out_tx,
                    &shutdown_tx,
                    false,
                )
                .await,
                InboundDecision::Continue
            );
            assert!(out_rx.try_recv().is_err());
        }

        // Authenticate via heartbeat_ack, then re-verify post-auth delivery
        assert_eq!(
            handle_inbound_text_frame_with_probe_mode(
                &hb_ack,
                &mut session,
                &auth_tx,
                &auth_rx,
                &cred_shared,
                &cfg,
                &exec_worker,
                &file_state,
                &pf_manager,
                &upgrader,
                &bridge,
                &out_tx,
                &shutdown_tx,
                false,
            )
            .await,
            InboundDecision::Continue
        );
        for (idx, frame) in [&current_frame, &unavail_frame].into_iter().enumerate() {
            assert_eq!(
                handle_inbound_text_frame_with_probe_mode(
                    frame,
                    &mut session,
                    &auth_tx,
                    &auth_rx,
                    &cred_shared,
                    &cfg,
                    &exec_worker,
                    &file_state,
                    &pf_manager,
                    &upgrader,
                    &bridge,
                    &out_tx,
                    &shutdown_tx,
                    false,
                )
                .await,
                InboundDecision::Continue
            );
            if idx == 0 {
                let query_msg = out_rx
                    .try_recv()
                    .expect("current node_context triggers local_password.query");
                assert_eq!(
                    query_msg["type"],
                    crate::remote_desktop::REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY
                );
            }
            assert!(out_rx.try_recv().is_err());
        }

        // Verify total auth capabilities for each platform stay <= MAX_AUTH_CAPABILITIES (32)
        struct StaticCapsBridge(Vec<String>);
        impl RemoteDesktopBridge for StaticCapsBridge {
            fn capabilities(&self) -> Vec<String> {
                self.0.clone()
            }
        }
        for (file_transfer_supported, rd_caps) in [
            (true, windows_verified_capabilities()),
            (true, macos_verified_capabilities()),
            (true, linux_verified_capabilities()),
        ] {
            let full = build_advertised_capabilities_for(&StaticCapsBridge(rd_caps), file_transfer_supported);
            assert!(
                full.len() <= MAX_AUTH_CAPABILITIES,
                "capability count {} exceeds {MAX_AUTH_CAPABILITIES}",
                full.len()
            );
            assert!(
                full.iter().any(|c| c == "file.transfer.upload_fetch.v1"),
                "expected file.transfer.upload_fetch.v1 to be advertised"
            );
            assert!(
                full.iter().any(|c| c == COMPUTER_USE_UI_TREE_BLOCKLIST_CAPABILITY),
                "expected {COMPUTER_USE_UI_TREE_BLOCKLIST_CAPABILITY} to be advertised"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn run_ws_loop_sends_initial_heartbeat_immediately_and_resets_on_reconnect() {
        #[derive(Default)]
        struct LoopSpyBridge {
            auth_calls: AtomicUsize,
            dispatch_calls: AtomicUsize,
        }
        impl RemoteDesktopBridge for LoopSpyBridge {
            fn on_authenticated(
                &self,
                _out_tx: mpsc::UnboundedSender<Value>,
                _auth_rx: watch::Receiver<bool>,
            ) {
                self.auth_calls.fetch_add(1, Ordering::AcqRel);
            }
            fn dispatch_command(
                &self,
                msg_type: &str,
                _payload: &Value,
                _out_tx: &mpsc::UnboundedSender<Value>,
                _auth_rx: &watch::Receiver<bool>,
            ) -> bool {
                self.dispatch_calls.fetch_add(1, Ordering::AcqRel);
                msg_type.starts_with("remote_desktop.")
            }
        }

        let dir = std::env::temp_dir().join(format!("imcodes_ws_init_hb_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".into(),
            server_url: format!("http://{addr}"),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: ABI_PROFILE_EDGE.into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let spy = Arc::new(LoopSpyBridge::default());
        let bridge: Arc<dyn RemoteDesktopBridge> = spy.clone();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let loop_handle = tokio::spawn(run_ws_loop(cfg, cred, bridge, shutdown_rx, shutdown_tx.clone()));

        let privileged_probe = json!({
            "type": "remote_desktop.stop",
            "requestId": "req_1",
            "sessionId": "sid_1",
            "capability": "a".repeat(43),
        })
        .to_string();
        let hb_ack = json!({
            "type": "heartbeat_ack",
            "abiProfile": ABI_PROFILE_EDGE,
            "serverId": "srv_1",
            "nodeId": "1234567890",
        })
        .to_string();

        // Connection 1: auth -> immediate heartbeat (<500ms), privileged blocked pre-ack, dispatched post-ack
        let (tcp1, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
            .await
            .expect("accept conn 1")
            .unwrap();
        let mut ws1 = tokio_tungstenite::accept_async(tcp1).await.unwrap();
        let auth1_txt = tokio::time::timeout(Duration::from_secs(1), ws1.next())
            .await
            .expect("auth 1 timeout")
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap();
        let auth1: Value = serde_json::from_str(&auth1_txt).unwrap();
        assert_eq!(auth1["type"], "auth");

        let hb_start = Instant::now();
        let hb1_txt = tokio::time::timeout(Duration::from_millis(500), ws1.next())
            .await
            .expect("initial heartbeat must arrive immediately (<500ms), not after 5s")
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap();
        assert!(hb_start.elapsed() < Duration::from_millis(500));
        let hb1: Value = serde_json::from_str(&hb1_txt).unwrap();
        assert_eq!(hb1["type"], "heartbeat");
        assert_eq!(hb1["daemonVersion"], DAEMON_VERSION);
        assert!(hb1["sentAt"].as_u64().is_some_and(|n| n > 0));

        // Pre-ack privileged message is dropped before heartbeat_ack
        ws1.send(Message::Text(privileged_probe.clone().into())).await.unwrap();
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(spy.dispatch_calls.load(Ordering::Acquire), 0);

        // Send heartbeat_ack then post-ack privileged command
        ws1.send(Message::Text(hb_ack.clone().into())).await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            while spy.auth_calls.load(Ordering::Acquire) < 1 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("on_authenticated should fire after heartbeat_ack");

        ws1.send(Message::Text(privileged_probe.clone().into())).await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            while spy.dispatch_calls.load(Ordering::Acquire) < 1 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("post-ack privileged command should dispatch");

        // Close conn 1 to trigger reconnect
        let _ = ws1.close(None).await;
        drop(ws1);

        // Connection 2: auth state resets (pre-ack blocked again) and immediate heartbeat fires again
        let (tcp2, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
            .await
            .expect("accept conn 2")
            .unwrap();
        let mut ws2 = tokio_tungstenite::accept_async(tcp2).await.unwrap();
        let auth2: Value = serde_json::from_str(
            &tokio::time::timeout(Duration::from_secs(1), ws2.next())
                .await
                .expect("auth 2 timeout")
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(auth2["type"], "auth");

        let hb2: Value = serde_json::from_str(
            &tokio::time::timeout(Duration::from_millis(500), ws2.next())
                .await
                .expect("reconnect initial heartbeat must arrive immediately (<500ms)")
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(hb2["type"], "heartbeat");

        // Reconnect must start unauthenticated until new heartbeat_ack arrives
        ws2.send(Message::Text(privileged_probe.clone().into())).await.unwrap();
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(spy.dispatch_calls.load(Ordering::Acquire), 1);

        ws2.send(Message::Text(hb_ack.into())).await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            while spy.auth_calls.load(Ordering::Acquire) < 2 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("reconnect on_authenticated should fire");

        let _ = shutdown_tx.send(true);
        let exit = tokio::time::timeout(Duration::from_secs(3), loop_handle)
            .await
            .expect("shutdown join timeout")
            .unwrap();
        assert_eq!(exit, ConnectionExitReason::Shutdown);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn heartbeat_ack_adopts_missing_node_id_and_notifies_cred_watch() {
        let dir = std::env::temp_dir().join(format!("imcodes-ws-adopt-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_internal_1".into(),
            server_url: "https://im.example.test".into(),
            node_id: None,
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cred_shared = Arc::new(Mutex::new(cred.clone()));
        let (cred_watch_tx, cred_watch_rx) = watch::channel(cred.clone());
        let exec_worker = MachineExecWorker::new();
        let file_state = Arc::new(FileTransferState::new(
            cred.server_id.clone(),
            cred.server_url.clone(),
            cfg.clone(),
        ));
        let (out_tx, _out_rx) = mpsc::unbounded_channel();
        let pf_manager = Arc::new(
            PortForwardManager::new(
                cfg.state_dir.clone(),
                out_tx.clone(),
                Arc::new(AtomicUsize::new(0)),
                ManagerOptions::default(),
            )
            .unwrap(),
        );
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
        let (auth_tx, auth_rx) = watch::channel(false);
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        let mut session = SessionAuthState::default();

        let ack = json!({
            "type": "heartbeat_ack",
            "abiProfile": ABI_PROFILE_EDGE,
            "serverId": "srv_internal_1",
            "nodeId": "5287571491",
            "daemonVersion": DAEMON_VERSION,
        })
        .to_string();

        let decision = handle_inbound_text_frame_with_cred_watch(
            &ack,
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
            Some(&cred_watch_tx),
            None,
        )
        .await;
        assert_eq!(decision, InboundDecision::Continue);
        assert_eq!(
            cred_watch_rx.borrow().node_id.as_deref(),
            Some("5287571491")
        );
        assert_eq!(
            cred_shared.lock().await.node_id.as_deref(),
            Some("5287571491")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn revoking_auth_closes_active_terminals() {
        assert!(is_privileged_command("machine.terminal.open"));
        assert!(is_privileged_command("machine.terminal.input"));
        assert!(is_privileged_command("machine.terminal.resize"));
        assert!(is_privileged_command("machine.terminal.close"));

        let dir = std::env::temp_dir().join(format!("imcodes_ws_term_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_term_1".into(),
            server_url: "https://im.example.com".into(),
            node_id: Some("5287571492".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cred_shared = Arc::new(Mutex::new(cred));
        let exec_worker = MachineExecWorker::new();
        let terminal_manager = MachineTerminalManager::new();
        let file_state = Arc::new(FileTransferState::new(
            "srv_term_1".into(),
            "https://im.example.com".into(),
            cfg.clone(),
        ));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let pf_manager = Arc::new(
            PortForwardManager::new(
                cfg.state_dir.clone(),
                out_tx.clone(),
                Arc::new(AtomicUsize::new(0)),
                ManagerOptions::default(),
            )
            .unwrap(),
        );
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
        let (auth_tx, auth_rx) = watch::channel(false);
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        let mut session = SessionAuthState::default();

        let ack = json!({
            "type": "heartbeat_ack",
            "abiProfile": ABI_PROFILE_EDGE,
            "serverId": "srv_term_1",
            "nodeId": "5287571492",
            "daemonVersion": DAEMON_VERSION,
        })
        .to_string();
        assert_eq!(
            handle_inbound_text_frame_with_cred_watch(
                &ack,
                &mut session,
                &auth_tx,
                &auth_rx,
                &cred_shared,
                &cfg,
                &exec_worker,
                &file_state,
                &pf_manager,
                &upgrader,
                &bridge,
                &out_tx,
                &shutdown_tx,
                false,
                None,
                Some(&terminal_manager),
            )
            .await,
            InboundDecision::Continue
        );
        assert!(session.authenticated && *auth_rx.borrow());

        let open_msg = json!({
            "type": "machine.terminal.open",
            "terminalId": "ws-term-1",
            "cols": 80,
            "rows": 24,
            "shell": "sh",
        })
        .to_string();
        assert_eq!(
            handle_inbound_text_frame_with_cred_watch(
                &open_msg,
                &mut session,
                &auth_tx,
                &auth_rx,
                &cred_shared,
                &cfg,
                &exec_worker,
                &file_state,
                &pf_manager,
                &upgrader,
                &bridge,
                &out_tx,
                &shutdown_tx,
                false,
                None,
                Some(&terminal_manager),
            )
            .await,
            InboundDecision::Continue
        );

        let opened = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let v = out_rx.recv().await.unwrap();
                if v["type"] == "machine.terminal.opened" {
                    return v;
                }
            }
        })
        .await
        .expect("expected machine.terminal.opened");
        assert_eq!(opened["terminalId"], "ws-term-1");
        assert_eq!(terminal_manager.active_count().await, 1);

        let bad_ack = json!({
            "type": "heartbeat_ack",
            "abiProfile": ABI_PROFILE_EDGE,
            "serverId": "srv_wrong",
            "nodeId": "5287571492",
        })
        .to_string();
        assert_eq!(
            handle_inbound_text_frame_with_cred_watch(
                &bad_ack,
                &mut session,
                &auth_tx,
                &auth_rx,
                &cred_shared,
                &cfg,
                &exec_worker,
                &file_state,
                &pf_manager,
                &upgrader,
                &bridge,
                &out_tx,
                &shutdown_tx,
                false,
                None,
                Some(&terminal_manager),
            )
            .await,
            InboundDecision::Reconnect
        );
        assert!(!*auth_rx.borrow());
        for _ in 0..50 {
            if terminal_manager.active_count().await == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(terminal_manager.active_count().await, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_ws_loop_schedules_heartbeat_and_inbound_control_under_continuous_pty_output() {
        use tokio::net::TcpListener;

        let dir = std::env::temp_dir().join(format!("imcodes-ws-sched-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_sched_1".into(),
            server_url: format!("http://{addr}"),
            node_id: Some("5287571499".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cred_shared = Arc::new(Mutex::new(cred));
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let loop_handle = tokio::spawn(run_ws_loop_with_heartbeat(
            cfg,
            cred_shared,
            bridge,
            shutdown_rx,
            shutdown_tx.clone(),
            None,
            None,
            None,
            80,
            None,
        ));

        let (tcp, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
            .await
            .expect("accept")
            .unwrap();
        let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();

        // Drain initial auth + immediate heartbeat
        let _auth = ws.next().await.unwrap().unwrap();
        let _hb0 = ws.next().await.unwrap().unwrap();

        let ack = json!({
            "type": "heartbeat_ack",
            "abiProfile": ABI_PROFILE_EDGE,
            "serverId": "srv_sched_1",
            "nodeId": "5287571499",
            "daemonVersion": DAEMON_VERSION,
        })
        .to_string();
        ws.send(Message::Text(ack.into())).await.unwrap();

        // Open a continuous noisy PTY session
        let open = json!({
            "type": "machine.terminal.open",
            "terminalId": "sched-term-1",
            "cols": 80,
            "rows": 24,
            "shell": "sh",
        })
        .to_string();
        ws.send(Message::Text(open.into())).await.unwrap();

        // Verify `opened` arrives BEFORE any `output`
        let opened_msg: Value = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "machine.terminal.opened" {
                    return v;
                }
                assert_ne!(
                    v["type"], "machine.terminal.output",
                    "output must never overtake opened"
                );
            }
        })
        .await
        .expect("opened frame");
        assert_eq!(opened_msg["terminalId"], "sched-term-1");

        // Start a fast continuous output loop in the PTY
        use base64::Engine as _;
        let flood = base64::engine::general_purpose::STANDARD.encode(
            b"while :; do printf '0123456789abcdef0123456789abcdef\\n'; done\n",
        );
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.input",
                "terminalId": "sched-term-1",
                "data": flood,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        // Wait until we observe real PTY output frames AND at least one periodic heartbeat during flood
        let mut saw_output = 0usize;
        let mut saw_heartbeat = false;
        tokio::time::timeout(Duration::from_secs(3), async {
            while saw_output < 5 || !saw_heartbeat {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "machine.terminal.output" && v["terminalId"] == "sched-term-1" {
                    saw_output += 1;
                } else if v["type"] == "heartbeat" {
                    saw_heartbeat = true;
                }
            }
        })
        .await
        .expect("periodic heartbeat and PTY output must both make progress without starvation");

        // Send inbound `machine.terminal.close` AND `machine.exec` while flood is ongoing -> both must make prompt progress
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.close",
                "terminalId": "sched-term-1",
                "reason": "sched_close",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        let exit_msg: Value = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "machine.terminal.exit" && v["terminalId"] == "sched-term-1" {
                    return v;
                }
            }
        })
        .await
        .expect("inbound close must stop flooding PTY cleanly and emit exit");
        assert_eq!(exit_msg["reason"], "sched_close");

        let _ = shutdown_tx.send(true);
        let exit = tokio::time::timeout(Duration::from_secs(3), loop_handle)
            .await
            .expect("shutdown join timeout")
            .unwrap();
        assert_eq!(exit, ConnectionExitReason::Shutdown);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_ws_loop_closes_saturated_flooding_pty_promptly_and_allows_reopen() {
        use base64::Engine as _;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let dir = std::env::temp_dir().join(format!(
            "imcodes_ws_sat_close_e2e_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_sat_1".into(),
            server_url: format!("http://{addr}"),
            node_id: Some("5287571499".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cred_shared = Arc::new(Mutex::new(cred));
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let loop_handle = tokio::spawn(run_ws_loop_with_heartbeat(
            cfg,
            cred_shared,
            bridge,
            shutdown_rx,
            shutdown_tx.clone(),
            None,
            None,
            None,
            80,
            None,
        ));

        let (tcp, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
            .await
            .expect("accept")
            .unwrap();
        let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
        let _auth = ws.next().await.unwrap().unwrap();
        let _hb0 = ws.next().await.unwrap().unwrap();
        ws.send(Message::Text(
            json!({
                "type": "heartbeat_ack",
                "abiProfile": ABI_PROFILE_EDGE,
                "serverId": "srv_sat_1",
                "nodeId": "5287571499",
                "daemonVersion": DAEMON_VERSION,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.open",
                "terminalId": "sched-term-sat-1",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "machine.terminal.opened" {
                    break;
                }
            }
        })
        .await
        .expect("opened frame");

        // Saturate outbound PTY queue while pausing WebSocket reads before closing.
        let flood = base64::engine::general_purpose::STANDARD.encode(
            b"while :; do printf '0123456789abcdef0123456789abcdef\\n'; done\n",
        );
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.input",
                "terminalId": "sched-term-sat-1",
                "data": flood,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        tokio::time::sleep(Duration::from_millis(350)).await;

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.close",
                "terminalId": "sched-term-sat-1",
                "reason": "sat_close",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        let exit_msg: Value = tokio::time::timeout(Duration::from_millis(1500), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "machine.terminal.exit" && v["terminalId"] == "sched-term-sat-1" {
                    return v;
                }
            }
        })
        .await
        .expect("close must emit exit promptly even after flood backlog saturation");
        assert_eq!(exit_msg["reason"], "sat_close");

        // Reopen the exact same terminalId and ensure fresh session output is NOT suppressed.
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.open",
                "terminalId": "sched-term-sat-1",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "machine.terminal.opened" && v["terminalId"] == "sched-term-sat-1" {
                    break;
                }
            }
        })
        .await
        .expect("reopen opened frame");

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.input",
                "terminalId": "sched-term-sat-1",
                "data": base64::engine::general_purpose::STANDARD.encode(b"printf 'REOPEN_OK_42\\n'\n"),
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        let mut seen = String::new();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "machine.terminal.output" && v["terminalId"] == "sched-term-sat-1" {
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(v["data"].as_str().unwrap())
                        .unwrap();
                    seen.push_str(&String::from_utf8_lossy(&bytes));
                    if seen.contains("REOPEN_OK_42") {
                        break;
                    }
                }
            }
        })
        .await
        .expect("reopened terminal must still emit output");

        let _ = shutdown_tx.send(true);
        let exit = tokio::time::timeout(Duration::from_secs(3), loop_handle)
            .await
            .expect("shutdown join timeout")
            .unwrap();
        assert_eq!(exit, ConnectionExitReason::Shutdown);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_ws_loop_preserves_resumable_pty_across_real_ws_disconnect_and_reattach() {
        use base64::Engine as _;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let dir = std::env::temp_dir().join(format!(
            "imcodes_ws_reattach_e2e_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let work_cwd = dir.join("work_dir");
        std::fs::create_dir_all(&work_cwd).unwrap();
        let work_cwd_canon = std::fs::canonicalize(&work_cwd).unwrap();

        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_reattach_1".to_string(),
            server_url: format!("http://{addr}"),
            token: "tok_reattach_1".to_string(),
            node_id: Some("5287571499".to_string()),
            install_id: "inst_reattach".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cred_shared = Arc::new(Mutex::new(cred));
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let loop_handle = tokio::spawn(run_ws_loop_with_heartbeat(
            cfg,
            cred_shared,
            bridge,
            shutdown_rx,
            shutdown_tx.clone(),
            None,
            None,
            None,
            80,
            None,
        ));

        // Connection 1
        let (tcp1, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
            .await
            .expect("accept conn 1")
            .unwrap();
        let mut ws1 = tokio_tungstenite::accept_async(tcp1).await.unwrap();
        let auth1: Value = serde_json::from_str(&ws1.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        let caps1 = auth1["capabilities"].as_array().unwrap();
        assert!(caps1.iter().any(|c| c == MACHINE_TERMINAL_REATTACH_CAPABILITY));
        let _hb1 = ws1.next().await.unwrap().unwrap();

        ws1.send(Message::Text(
            json!({
                "type": "heartbeat_ack",
                "abiProfile": ABI_PROFILE_EDGE,
                "serverId": "srv_reattach_1",
                "nodeId": "5287571499",
                "daemonVersion": DAEMON_VERSION,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        ws1.send(Message::Text(
            json!({
                "type": "machine.terminal.open",
                "terminalId": "trm_e2e_1",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
                "resumable": true,
                "ownerId": "usr_owner_1",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        let opened1 = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let v: Value = serde_json::from_str(&ws1.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
                if v["type"] == "machine.terminal.opened" {
                    return v;
                }
            }
        })
        .await
        .expect("opened1");
        let shell_pid = opened1["pid"].as_u64().unwrap();

        let setup_cmd = format!(
            "cd '{}'\nprintf 'PID1=%s\\n' \"$$\"\n(sleep 0.25; printf 'WHILE_OFFLINE_ALIVE\\n') &\n",
            work_cwd_canon.display()
        );
        ws1.send(Message::Text(
            json!({
                "type": "machine.terminal.input",
                "terminalId": "trm_e2e_1",
                "data": base64::engine::general_purpose::STANDARD.encode(setup_cmd.as_bytes()),
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        let mut max_seq = 0u64;
        let mut seen1 = String::new();
        tokio::time::timeout(Duration::from_secs(3), async {
            while !seen1.contains(&format!("PID1={shell_pid}")) {
                let v: Value = serde_json::from_str(&ws1.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
                if v["type"] == "machine.terminal.output" {
                    max_seq = max_seq.max(v["seq"].as_u64().unwrap());
                    seen1.push_str(&String::from_utf8_lossy(
                        &base64::engine::general_purpose::STANDARD
                            .decode(v["data"].as_str().unwrap())
                            .unwrap(),
                    ));
                }
            }
        })
        .await
        .expect("initial shell output");

        // Abruptly sever WS connection 1
        drop(ws1);

        // Accept Connection 2 and verify NO buffered terminal frames leak before heartbeat_ack
        let (tcp2, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
            .await
            .expect("accept conn 2")
            .unwrap();
        let mut ws2 = tokio_tungstenite::accept_async(tcp2).await.unwrap();
        let auth2: Value = serde_json::from_str(&ws2.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(auth2["type"], "auth");
        let hb2: Value = serde_json::from_str(&ws2.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(hb2["type"], "heartbeat");

        // Wait briefly while still unauthenticated to assert zero pre-auth terminal frames
        let pre_auth_deadline = tokio::time::Instant::now() + Duration::from_millis(300);
        loop {
            let remaining = pre_auth_deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            match tokio::time::timeout(remaining, ws2.next()).await {
                Err(_) => break,
                Ok(Some(Ok(Message::Text(txt)))) => {
                    let v: Value = serde_json::from_str(&txt).unwrap();
                    assert_eq!(
                        v["type"], "heartbeat",
                        "no buffered terminal frames may be emitted before heartbeat_ack; got: {v}"
                    );
                }
                Ok(other) => {
                    panic!("unexpected pre-auth frame on ws2 before heartbeat_ack: {other:?}");
                }
            }
        }

        ws2.send(Message::Text(
            json!({
                "type": "heartbeat_ack",
                "abiProfile": ABI_PROFILE_EDGE,
                "serverId": "srv_reattach_1",
                "nodeId": "5287571499",
                "daemonVersion": DAEMON_VERSION,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        let sync = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let v: Value = serde_json::from_str(&ws2.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
                if v["type"] == "machine.terminal.sync" {
                    return v;
                }
            }
        })
        .await
        .expect("machine.terminal.sync on reconnect");
        assert_eq!(sync["sessions"][0]["terminalId"], "trm_e2e_1");

        // Reattach and verify missed offline output + same shell PID & cwd + interactive input
        ws2.send(Message::Text(
            json!({
                "type": "machine.terminal.attach",
                "terminalId": "trm_e2e_1",
                "ownerId": "usr_owner_1",
                "cols": 80,
                "rows": 24,
                "afterSeq": max_seq,
                "requestId": "req_reattach_2",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        ws2.send(Message::Text(
            json!({
                "type": "machine.terminal.input",
                "terminalId": "trm_e2e_1",
                "data": base64::engine::general_purpose::STANDARD.encode(
                    b"printf 'AFTER=%s:%s\\n' \"$$\" \"$(pwd)\"\n",
                ),
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        let mut seen2 = String::new();
        tokio::time::timeout(Duration::from_secs(3), async {
            let expected_after = format!("AFTER={shell_pid}:{}", work_cwd_canon.display());
            while !seen2.contains("WHILE_OFFLINE_ALIVE") || !seen2.contains(&expected_after) {
                let v: Value = serde_json::from_str(&ws2.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
                if v["type"] == "machine.terminal.output" {
                    let s = v["seq"].as_u64().unwrap();
                    assert!(s > max_seq);
                    max_seq = s;
                    seen2.push_str(&String::from_utf8_lossy(
                        &base64::engine::general_purpose::STANDARD
                            .decode(v["data"].as_str().unwrap())
                            .unwrap(),
                    ));
                }
            }
        })
        .await
        .expect("missed output and post-reattach command");

        ws2.send(Message::Text(
            json!({
                "type": "machine.terminal.close",
                "terminalId": "trm_e2e_1",
                "reason": "e2e_done",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        let _ = shutdown_tx.send(true);
        let exit = tokio::time::timeout(Duration::from_secs(3), loop_handle)
            .await
            .expect("shutdown join timeout")
            .unwrap();
        assert_eq!(exit, ConnectionExitReason::Shutdown);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn shutdown_exits_promptly_during_reconnect_backoff() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let unused_addr = listener.local_addr().unwrap();
        drop(listener);

        let dir = std::env::temp_dir().join(format!(
            "imcodes_ws_backoff_shut_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_shut".into(),
            server_url: format!("http://{unused_addr}"),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let loop_handle = tokio::spawn(run_ws_loop(
            cfg,
            cred,
            bridge,
            shutdown_rx,
            shutdown_tx.clone(),
        ));

        tokio::time::sleep(Duration::from_millis(80)).await;
        let _ = shutdown_tx.send(true);
        let exit = tokio::time::timeout(Duration::from_secs(1), loop_handle)
            .await
            .expect("run_ws_loop must exit promptly on shutdown during backoff")
            .unwrap();
        assert_eq!(exit, ConnectionExitReason::Shutdown);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn ordinary_shutdown_waits_for_in_flight_upgrade_rollback_before_exiting() {
        use std::os::unix::fs::PermissionsExt;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let dir = std::env::temp_dir().join(format!(
            "imcodes_ws_shut_rollback_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();

        let target_exe = dir.join("imcodes-edge-linux");
        let original_bytes = b"#!/bin/sh\necho 0.0.1\n";
        std::fs::write(&target_exe, original_bytes).unwrap();
        std::fs::set_permissions(&target_exe, std::fs::Permissions::from_mode(0o755)).unwrap();

        let spawned_flag = dir.join("spawned.flag");
        let ver = "2026.12.8888";
        let replacement_script = format!(
            "#!/bin/sh\n\
if [ \"$1\" = \"--version\" ]; then\n\
  echo {ver}\n\
  exit 0\n\
fi\n\
touch \"{}\"\n\
sleep 3\n\
exit 1\n",
            spawned_flag.display()
        )
        .into_bytes();
        let replacement_sha = crate::enrollment::sha256_hex(&replacement_script);
        let replacement_len = replacement_script.len();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let srv_payload = replacement_script.clone();
        let srv_task = tokio::spawn(async move {
            let mut ws_guard = None;
            for _ in 0..4 {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut peek_buf = [0u8; 32];
                let n = stream.peek(&mut peek_buf).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&peek_buf[..n]);
                if head.starts_with("GET /api/enroll/") {
                    let mut req_buf = vec![0u8; 4096];
                    let _ = stream.read(&mut req_buf).await;
                    let resp_head = format!(
                        "HTTP/1.1 200 OK\r\n\
x-imcodes-node-artifact-abi-profile: {ABI_PROFILE_EDGE}\r\n\
x-imcodes-node-artifact-sha256: {replacement_sha}\r\n\
x-imcodes-node-artifact-filename: imcodes-edge-linux\r\n\
x-imcodes-node-artifact-version: {ver}\r\n\
x-imcodes-node-artifact-size-bytes: {replacement_len}\r\n\
Content-Length: {replacement_len}\r\n\
Connection: close\r\n\r\n"
                    );
                    let _ = stream.write_all(resp_head.as_bytes()).await;
                    let _ = stream.write_all(&srv_payload).await;
                    let _ = stream.flush().await;
                    let _ = stream.shutdown().await;
                } else {
                    let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                    let _auth = ws.next().await;
                    let _hb = ws.next().await;
                    ws.send(Message::Text(
                        json!({
                            "type": "heartbeat_ack",
                            "abiProfile": ABI_PROFILE_EDGE,
                            "serverId": "srv_rb",
                            "nodeId": "1234567890",
                        })
                        .to_string()
                        .into(),
                    ))
                    .await
                    .unwrap();
                    ws.send(Message::Text(
                        json!({
                            "type": "daemon.upgrade",
                            "targetVersion": ver,
                        })
                        .to_string()
                        .into(),
                    ))
                    .await
                    .unwrap();
                    ws_guard = Some(ws);
                }
            }
            drop(ws_guard);
        });

        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: Some(target_exe.clone()),
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_rb".into(),
            server_url: format!("http://{addr}"),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: ABI_PROFILE_EDGE.into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let mut loop_handle = tokio::spawn(run_ws_loop(
            cfg.clone(),
            cred,
            bridge,
            shutdown_rx,
            shutdown_tx.clone(),
        ));

        // Wait until the replacement script has actually launched (meaning backup + overwrite +
        // --version probe completed and health-lease verification is active).
        let wait_flag_deadline = Instant::now() + Duration::from_secs(5);
        while !spawned_flag.exists() {
            assert!(
                Instant::now() < wait_flag_deadline,
                "replacement binary never entered health verification"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(
            dir.join("imcodes-edge-linux.upgrade-old").exists(),
            "backup must exist while health verification is in flight"
        );

        // Fire an ordinary SIGTERM/ctrl-C shutdown mid-transaction: must NOT truncate rollback
        // at 2s while the unhealthy replacement (sleeping 3s) is still being verified.
        let _ = shutdown_tx.send(true);
        assert!(
            tokio::time::timeout(Duration::from_millis(2200), &mut loop_handle)
                .await
                .is_err(),
            "ordinary shutdown must not return before in-flight upgrade rollback finishes"
        );

        let exit = tokio::time::timeout(Duration::from_secs(5), loop_handle)
            .await
            .expect("run_ws_loop must exit after rollback finishes")
            .unwrap();
        assert_eq!(exit, ConnectionExitReason::Shutdown);

        assert_eq!(
            std::fs::read(&target_exe).unwrap(),
            original_bytes,
            "original binary must be restored from .upgrade-old before shutdown exits"
        );
        assert!(
            !dir.join("imcodes-edge-linux.upgrade-old").exists(),
            "backup file should have been moved back to target_exe"
        );
        let rec: crate::upgrade::UpgradeResultRecord = serde_json::from_str(
            &std::fs::read_to_string(cfg.upgrade_result_path()).unwrap(),
        )
        .unwrap();
        assert!(!rec.ok);
        assert!(rec.rolled_back);
        assert_eq!(
            rec.reason.as_deref(),
            Some("replacement_exited_before_healthy")
        );

        srv_task.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    struct WritePauseGate {
        paused: std::sync::atomic::AtomicBool,
        in_flush_wait: Arc<tokio::sync::Notify>,
        waker: std::sync::Mutex<Option<std::task::Waker>>,
    }

    #[cfg(unix)]
    impl WritePauseGate {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                paused: std::sync::atomic::AtomicBool::new(false),
                in_flush_wait: Arc::new(tokio::sync::Notify::new()),
                waker: std::sync::Mutex::new(None),
            })
        }

        fn pause(&self) {
            self.paused.store(true, std::sync::atomic::Ordering::Release);
        }

        fn resume(&self) {
            self.paused.store(false, std::sync::atomic::Ordering::Release);
            if let Some(w) = self.waker.lock().unwrap().take() {
                w.wake();
            }
        }

        fn is_paused(&self) -> bool {
            self.paused.load(std::sync::atomic::Ordering::Acquire)
        }
    }

    #[cfg(unix)]
    struct PausableWsSink<S> {
        inner: S,
        gate: Arc<WritePauseGate>,
        pause_current_flush: bool,
    }

    #[cfg(unix)]
    impl<S> PausableWsSink<S> {
        fn new(inner: S, gate: Arc<WritePauseGate>) -> Self {
            Self {
                inner,
                gate,
                pause_current_flush: false,
            }
        }
    }

    #[cfg(unix)]
    impl<S> futures_util::Sink<Message> for PausableWsSink<S>
    where
        S: futures_util::Sink<Message> + Unpin,
    {
        type Error = S::Error;

        fn poll_ready(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::pin::Pin::new(&mut self.inner).poll_ready(cx)
        }

        fn start_send(mut self: std::pin::Pin<&mut Self>, item: Message) -> Result<(), Self::Error> {
            let is_pausable_data = match &item {
                Message::Text(txt) => {
                    txt.contains("\"machine.terminal.output\"")
                        || txt.contains("\"kvm.frame\"")
                }
                _ => false,
            };
            self.pause_current_flush = is_pausable_data && self.gate.is_paused();
            std::pin::Pin::new(&mut self.inner).start_send(item)
        }

        fn poll_flush(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            if self.pause_current_flush && self.gate.is_paused() {
                *self.gate.waker.lock().unwrap() = Some(cx.waker().clone());
                if self.gate.is_paused() {
                    self.gate.in_flush_wait.notify_waiters();
                    return std::task::Poll::Pending;
                }
            }
            self.pause_current_flush = false;
            std::pin::Pin::new(&mut self.inner).poll_flush(cx)
        }

        fn poll_close(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::pin::Pin::new(&mut self.inner).poll_close(cx)
        }
    }

    #[cfg(unix)]
    async fn spawn_pausable_ws_loop(
        ws_write_timeout: Duration,
    ) -> (
        tokio::task::JoinHandle<ConnectedLoopOutcome>,
        tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
        Arc<WritePauseGate>,
        Arc<MachineTerminalManager>,
        watch::Sender<bool>,
        std::path::PathBuf,
    ) {
        let kvm = Arc::new(KvmPlugin::from_config(
            crate::kvm::driver::KvmConfig::with_explicit_url("http://127.0.0.1:0"),
        ));
        spawn_pausable_ws_loop_with_kvm(ws_write_timeout, kvm).await
    }

    #[cfg(unix)]
    async fn spawn_pausable_ws_loop_with_kvm(
        ws_write_timeout: Duration,
        kvm_for_task: Arc<KvmPlugin>,
    ) -> (
        tokio::task::JoinHandle<ConnectedLoopOutcome>,
        tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
        Arc<WritePauseGate>,
        Arc<MachineTerminalManager>,
        watch::Sender<bool>,
        std::path::PathBuf,
    ) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let dir = std::env::temp_dir().join(format!(
            "imcodes_ws_pausable_sink_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_pausable_1".into(),
            server_url: format!("http://{addr}"),
            node_id: Some("5287571499".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cred_shared = Arc::new(Mutex::new(cred.clone()));
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let exec_worker = MachineExecWorker::new();
        let terminal_manager = Arc::new(MachineTerminalManager::with_bound_user(
            cred.bound_user.clone(),
        ));
        let file_state = Arc::new(FileTransferState::new(
            cred.server_id.clone(),
            cred.server_url.clone(),
            cfg.clone(),
        ));
        let (out_tx, out_rx) = mpsc::unbounded_channel::<Value>();
        let (pty_out_tx, pty_out_rx) = mpsc::unbounded_channel::<MeteredTerminalFrame>();
        let ws_buffered_bytes = Arc::new(AtomicUsize::new(0));
        let pf_manager = Arc::new(
            PortForwardManager::new(
                cfg.state_dir.clone(),
                out_tx.clone(),
                Arc::clone(&ws_buffered_bytes),
                ManagerOptions::default(),
            )
            .unwrap(),
        );
        let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let (auth_tx, auth_rx) = watch::channel(false);
        let sent_caps = if kvm_for_task.is_kvm_enabled() {
            build_advertised_capabilities_with_kvm(bridge.as_ref(), Some(kvm_for_task.as_ref()))
        } else {
            build_advertised_capabilities(bridge.as_ref())
        };

        let connect_fut = tokio_tungstenite::connect_async(format!("ws://{addr}"));
        let accept_fut = async {
            let (tcp, _) = listener.accept().await.unwrap();
            tokio_tungstenite::accept_async(tcp).await.unwrap()
        };
        let (client_res, mut srv_ws) = tokio::join!(connect_fut, accept_fut);
        let (client_ws, _) = client_res.unwrap();

        let (ws_sink, ws_read) = client_ws.split();
        let gate = WritePauseGate::new();
        let pausable_sink = PausableWsSink::new(ws_sink, Arc::clone(&gate));

        srv_ws
            .send(Message::Text(
                json!({
                    "type": "heartbeat_ack",
                    "abiProfile": ABI_PROFILE_EDGE,
                    "serverId": "srv_pausable_1",
                    "nodeId": "5287571499",
                    "daemonVersion": DAEMON_VERSION,
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();

        let tm_for_task = Arc::clone(&terminal_manager);
        let cu_for_task = Arc::new(ComputerUseManager::new());
        let ext_for_task: Arc<dyn EdgeExtension> = Arc::new(NoopEdgeExtension);
        let ext_mcp_for_task = Arc::new(ExternalMcpManager::with_dir_override(Some(
            std::path::PathBuf::new(),
        )));
        let shutdown_tx_for_task = shutdown_tx.clone();
        let loop_handle = tokio::spawn(async move {
            let mut backoff_ms = INITIAL_BACKOFF_MS;
            let outcome = run_connected_ws_loop(
                pausable_sink,
                ws_read,
                &cfg,
                &cred_shared,
                &bridge,
                &exec_worker,
                &cu_for_task,
                &tm_for_task,
                &file_state,
                &pf_manager,
                &upgrader,
                &kvm_for_task,
                &ext_for_task,
                &ext_mcp_for_task,
                &mut shutdown_rx,
                &shutdown_tx_for_task,
                None,
                (
                    "srv_pausable_1".to_string(),
                    format!("http://{addr}"),
                    "tok".to_string(),
                ),
                None,
                None,
                None,
                &auth_tx,
                &auth_rx,
                &out_tx,
                out_rx,
                &pty_out_tx,
                pty_out_rx,
                &ws_buffered_bytes,
                &sent_caps,
                HEARTBEAT_INTERVAL_MS,
                ws_write_timeout,
                &mut backoff_ms,
            )
            .await;
            let _ = tm_for_task.close_all("test_cleanup").await;
            exec_worker.cancel_all().await;
            pf_manager.close_all("test_cleanup").await;
            outcome
        });

        (loop_handle, srv_ws, gate, terminal_manager, shutdown_tx, dir)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ws_writer_bounds_kvm_frames_under_paused_sink_drops_old_and_clears_on_stop() {
        use crate::kvm::driver::{KvmCapturedFrame, KvmDriver, KvmHidCommand, KvmMsdRequest, KvmProbeResult};
        use futures_util::future::BoxFuture;

        struct BurstKvmDriver;
        impl KvmDriver for BurstKvmDriver {
            fn driver_id(&self) -> &'static str { "burst_ws" }
            fn backend_id(&self) -> String { "kvmd".to_string() }
            fn has_explicit_configuration(&self) -> bool { true }
            fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
                Box::pin(async {
                    KvmProbeResult {
                        available: true,
                        backend: Some("kvmd".to_string()),
                        video_mjpeg: true,
                        ..Default::default()
                    }
                })
            }
            fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, crate::kvm::KvmError>> {
                Box::pin(async { Err(crate::kvm::KvmError::new("streamer_unavailable", "no snap")) })
            }
            fn start_stream(
                &self,
                frame_tx: mpsc::Sender<Result<KvmCapturedFrame, crate::kvm::KvmError>>,
                mut stop_rx: watch::Receiver<bool>,
            ) -> BoxFuture<'_, Result<(), crate::kvm::KvmError>> {
                Box::pin(async move {
                    for i in 0..24u8 {
                        if *stop_rx.borrow() {
                            break;
                        }
                        let mut bytes = vec![0xFF, 0xD8, 0xFF, 0xE0, i, 0xFF, 0xD9];
                        bytes.extend(vec![i; 64]);
                        if frame_tx.send(Ok(KvmCapturedFrame { jpeg_bytes: bytes, width: Some(640), height: Some(480) })).await.is_err() {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(38)).await;
                    }
                    let _ = stop_rx.changed().await;
                    Ok(())
                })
            }
            fn send_hid(&self, _cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), crate::kvm::KvmError>> { Box::pin(async { Ok(()) }) }
            fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, crate::kvm::KvmError>> { Box::pin(async { Ok(json!({})) }) }
            fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, crate::kvm::KvmError>> { Box::pin(async { Ok(json!({})) }) }
        }

        let kvm = Arc::new(KvmPlugin::from_driver(Arc::new(BurstKvmDriver)));
        assert!(kvm.probe_capabilities().await.available);
        let (loop_handle, mut ws, gate, _tm, shutdown_tx, dir) =
            spawn_pausable_ws_loop_with_kvm(Duration::from_millis(5_000), Arc::clone(&kvm)).await;
        struct ShutdownOnDrop(watch::Sender<bool>);
        impl Drop for ShutdownOnDrop {
            fn drop(&mut self) {
                let _ = self.0.send(true);
            }
        }
        let _shutdown_guard = ShutdownOnDrop(shutdown_tx.clone());

        // Drain initial kvm.state idle
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == crate::kvm::KVM_MSG_STATE {
                    break;
                }
            }
        })
        .await
        .expect("initial idle kvm.state");

        gate.pause();
        ws.send(Message::Text(
            json!({ "type": crate::kvm::KVM_MSG_START, "viewerId": "ws-v1", "requestId": "ws-start-1", "fps": 30 })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(3), async {
            while kvm.dropped_frames_count() == 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("paused WS writer must trigger bounded drop-oldest frame drops");
        let q = kvm.frame_queue();
        assert!(q.len() <= crate::kvm::KVM_LIMIT_MAX_STREAM_QUEUE_FRAMES);
        assert!(kvm.dropped_frames_count() > 0);

        gate.resume();
        let mut seqs = Vec::new();
        tokio::time::timeout(Duration::from_secs(3), async {
            while seqs.len() < 2 {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == crate::kvm::KVM_MSG_FRAME {
                    seqs.push(v["seq"].as_u64().unwrap());
                }
            }
        })
        .await
        .expect("resumed kvm.frame");
        assert!(seqs[1] > seqs[0]);
        assert!(seqs[1] > 2, "expected seq jump from dropped older frames: {seqs:?}");

        ws.send(Message::Text(
            json!({ "type": crate::kvm::KVM_MSG_STOP, "viewerId": "ws-v1", "requestId": "ws-stop-1" })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == crate::kvm::KVM_MSG_STATE && v["state"] == crate::kvm::KVM_STREAM_STATE_STOPPED {
                    break;
                }
            }
        })
        .await
        .expect("stopped kvm.state");

        tokio::time::sleep(Duration::from_millis(80)).await;
        while let Ok(Some(Ok(msg))) = tokio::time::timeout(Duration::from_millis(30), ws.next()).await {
            if let Ok(txt) = msg.into_text() {
                if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                    assert_ne!(v["type"], json!(crate::kvm::KVM_MSG_FRAME), "frame emitted after stop: {v}");
                }
            }
        }

        let _ = shutdown_tx.send(true);
        let _ = loop_handle.await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ws_writer_decouples_inbound_close_from_stalled_pty_write_and_resumes_exit_and_reopen() {
        use base64::Engine as _;

        let (loop_handle, mut ws, gate, terminal_manager, shutdown_tx, dir) =
            spawn_pausable_ws_loop(Duration::from_millis(WS_SEND_TIMEOUT_MS)).await;
        struct ShutdownOnDrop(watch::Sender<bool>);
        impl Drop for ShutdownOnDrop {
            fn drop(&mut self) {
                let _ = self.0.send(true);
            }
        }
        let _shutdown_guard = ShutdownOnDrop(shutdown_tx.clone());

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.open",
                "terminalId": "stalled-term-1",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "machine.terminal.opened" && v["terminalId"] == "stalled-term-1" {
                    break;
                }
            }
        })
        .await
        .expect("opened frame");

        // Suspend outbound WS flush on the first PTY output frame so ws_sink.send hangs in Poll::Pending.
        gate.pause();
        let notified = gate.in_flush_wait.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let flood = base64::engine::general_purpose::STANDARD.encode(
            b"while :; do printf '0123456789abcdef0123456789abcdef\\n'; done\n",
        );
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.input",
                "terminalId": "stalled-term-1",
                "data": flood,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(3), notified)
            .await
            .expect("ws_writer must enter stalled poll_flush on PTY output");
        assert!(gate.is_paused());

        // While ws_sink.send is STILL suspended in Poll::Pending, inbound close must be read and
        // processed immediately by the control loop (session torn down internally before resume).
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.close",
                "terminalId": "stalled-term-1",
                "reason": "stalled_close",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if terminal_manager.active_count().await == 0
                    && terminal_manager.unfinished_task_count().await == 0
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("terminal close must complete internally while ws_sink.send is stalled");
        assert!(
            gate.is_paused(),
            "terminal must finish closing BEFORE socket flush resumes"
        );

        // Also confirm Ping/Pong & inbound loop remain responsive while paused.
        gate.resume();

        // In-flight frame completes cleanly as valid JSON, then prioritized exit frame arrives promptly.
        let mut saw_valid_in_flight_output = false;
        let exit_msg: Value = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt)
                    .expect("in-flight frame must flush complete valid JSON");
                if v["type"] == "machine.terminal.output" && v["terminalId"] == "stalled-term-1" {
                    saw_valid_in_flight_output = true;
                }
                if v["type"] == "machine.terminal.exit" && v["terminalId"] == "stalled-term-1" {
                    return v;
                }
            }
        })
        .await
        .expect("resumed transport must flush complete in-flight frame and deliver exit");
        assert!(saw_valid_in_flight_output);
        assert_eq!(exit_msg["reason"], "stalled_close");

        // Reopen the exact same terminalId and confirm fresh output is NOT suppressed.
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.open",
                "terminalId": "stalled-term-1",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "machine.terminal.opened" && v["terminalId"] == "stalled-term-1" {
                    break;
                }
            }
        })
        .await
        .expect("reopen opened frame");

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.input",
                "terminalId": "stalled-term-1",
                "data": base64::engine::general_purpose::STANDARD.encode(b"printf 'STALLED_REOPEN_OK_77\\n'\n"),
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        let mut reopened_out = String::new();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "machine.terminal.output" && v["terminalId"] == "stalled-term-1" {
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(v["data"].as_str().unwrap())
                        .unwrap();
                    reopened_out.push_str(&String::from_utf8_lossy(&bytes));
                    if reopened_out.contains("STALLED_REOPEN_OK_77") {
                        break;
                    }
                }
            }
        })
        .await
        .expect("reopened terminal must emit output after stalled close");

        let _ = shutdown_tx.send(true);
        let outcome = tokio::time::timeout(Duration::from_secs(3), loop_handle)
            .await
            .expect("shutdown join timeout")
            .unwrap();
        assert!(matches!(outcome, ConnectedLoopOutcome::Shutdown));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ws_writer_breaks_stalled_socket_after_write_timeout() {
        use base64::Engine as _;

        let (loop_handle, mut ws, gate, _terminal_manager, _shutdown_tx, dir) =
            spawn_pausable_ws_loop(Duration::from_millis(120)).await;

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.open",
                "terminalId": "wedged-term-1",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "machine.terminal.opened" && v["terminalId"] == "wedged-term-1" {
                    break;
                }
            }
        })
        .await
        .expect("opened frame");

        gate.pause();
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.input",
                "terminalId": "wedged-term-1",
                "data": base64::engine::general_purpose::STANDARD.encode(b"printf 'WEDGED_FRAME\\n'\n"),
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        let outcome = tokio::time::timeout(Duration::from_secs(2), loop_handle)
            .await
            .expect("stalled ws_writer must break connection once write timeout expires")
            .unwrap();
        assert!(matches!(outcome, ConnectedLoopOutcome::Disconnected { .. }));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ws_writer_natural_child_exit_preserves_trailing_output_before_exit() {
        use base64::Engine as _;

        let (loop_handle, mut ws, gate, terminal_manager, shutdown_tx, dir) =
            spawn_pausable_ws_loop(Duration::from_millis(WS_SEND_TIMEOUT_MS)).await;
        struct ShutdownOnDrop(watch::Sender<bool>);
        impl Drop for ShutdownOnDrop {
            fn drop(&mut self) {
                let _ = self.0.send(true);
            }
        }
        let _shutdown_guard = ShutdownOnDrop(shutdown_tx.clone());

        gate.pause();
        let first_output_paused = gate.in_flush_wait.notified();
        tokio::pin!(first_output_paused);
        first_output_paused.as_mut().enable();
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.open",
                "terminalId": "natural-exit-1",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "machine.terminal.opened" && v["terminalId"] == "natural-exit-1" {
                    break;
                }
            }
        })
        .await
        .expect("opened frame");

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.input",
                "terminalId": "natural-exit-1",
                "data": base64::engine::general_purpose::STANDARD.encode(
                    b"printf 'TAIL_FIRST\\nTAIL_SECOND\\n'; exit 0\n"
                ),
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(3), first_output_paused)
            .await
            .expect("first output frame should enter paused ws_sink");
        // Wait for ChildExited to finish draining trailing output and close internally
        // while outbound output flush is still paused.
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if terminal_manager.active_count().await == 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("natural child exit must finish internally");

        gate.resume();

        let mut collected = String::new();
        let exit_msg: Value = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["terminalId"] == "natural-exit-1" {
                    if v["type"] == "machine.terminal.output" {
                        let bytes = base64::engine::general_purpose::STANDARD
                            .decode(v["data"].as_str().unwrap())
                            .unwrap();
                        collected.push_str(&String::from_utf8_lossy(&bytes));
                    } else if v["type"] == "machine.terminal.exit" {
                        return v;
                    }
                }
            }
        })
        .await
        .expect("natural exit must flush trailing output and exit");
        assert_eq!(exit_msg["exitCode"], 0);
        assert!(
            collected.contains("TAIL_FIRST") && collected.contains("TAIL_SECOND"),
            "trailing output must arrive strictly before natural exit: {collected:?}"
        );

        let _ = shutdown_tx.send(true);
        let outcome = tokio::time::timeout(Duration::from_secs(3), loop_handle)
            .await
            .expect("shutdown join timeout")
            .unwrap();
        assert!(matches!(outcome, ConnectedLoopOutcome::Shutdown));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ws_writer_discards_queued_opened_on_early_close_and_allows_reopen() {
        use base64::Engine as _;

        let (loop_handle, mut ws, gate, terminal_manager, shutdown_tx, dir) =
            spawn_pausable_ws_loop(Duration::from_millis(WS_SEND_TIMEOUT_MS)).await;
        struct ShutdownOnDrop(watch::Sender<bool>);
        impl Drop for ShutdownOnDrop {
            fn drop(&mut self) {
                let _ = self.0.send(true);
            }
        }
        let _shutdown_guard = ShutdownOnDrop(shutdown_tx.clone());

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.open",
                "terminalId": "blocker-1",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "machine.terminal.opened" && v["terminalId"] == "blocker-1" {
                    break;
                }
            }
        })
        .await
        .expect("blocker-1 opened");

        gate.pause();
        let notified = gate.in_flush_wait.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let flood = base64::engine::general_purpose::STANDARD.encode(
            b"while :; do printf 'BLOCKER_FLOOD_LINE_0123456789\\n'; done\n",
        );
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.input",
                "terminalId": "blocker-1",
                "data": flood,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), notified)
            .await
            .expect("ws_writer paused in blocker-1 output flush");

        // Open early-close-1 while ws_writer is suspended -> its OPENED sits undelivered in pty_out_rx.
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.open",
                "terminalId": "early-close-1",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if terminal_manager.is_session_active("early-close-1").await {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("early-close-1 must reach Active (queueing OPENED) while ws_writer is stalled");

        // Close early-close-1 BEFORE its OPENED could ever be dequeued by ws_writer.
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.close",
                "terminalId": "early-close-1",
                "reason": "closed_before_opened",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if terminal_manager.active_count().await == 1 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("early-close-1 must finish closing while ws_writer is stalled");

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.close",
                "terminalId": "blocker-1",
                "reason": "done_blocking",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if terminal_manager.active_count().await == 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("blocker-1 closed");

        // Open a sentinel on pty_out_rx before resuming so observing sentinel OPENED guarantees
        // pty_out_rx drained strictly past any queued frames from early-close-1.
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.open",
                "terminalId": "sentinel-probe-1",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if terminal_manager.is_session_active("sentinel-probe-1").await {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("sentinel opened");

        gate.resume();

        let mut early_opened_count = 0usize;
        let mut early_exit_reason: Option<String> = None;
        let mut saw_sentinel_opened = false;
        tokio::time::timeout(Duration::from_secs(3), async {
            while !saw_sentinel_opened || early_exit_reason.is_none() {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["terminalId"] == "early-close-1" {
                    if v["type"] == "machine.terminal.opened" {
                        early_opened_count += 1;
                    } else if v["type"] == "machine.terminal.exit" {
                        early_exit_reason = v["reason"].as_str().map(|s| s.to_string());
                    }
                } else if v["terminalId"] == "sentinel-probe-1"
                    && v["type"] == "machine.terminal.opened"
                {
                    saw_sentinel_opened = true;
                }
            }
        })
        .await
        .expect("early-close-1 exit and sentinel opened must arrive");

        assert_eq!(early_exit_reason.as_deref(), Some("closed_before_opened"));
        assert_eq!(
            early_opened_count, 0,
            "undelivered OPENED from closed session must be discarded and never appear after EXIT"
        );

        // Close sentinel cleanly.
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.close",
                "terminalId": "sentinel-probe-1",
                "reason": "cleanup",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        // Reopen exact same terminalId and confirm fresh OPENED + output succeed.
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.open",
                "terminalId": "early-close-1",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["terminalId"] == "early-close-1" && v["type"] == "machine.terminal.opened" {
                    break;
                }
            }
        })
        .await
        .expect("reopened early-close-1 must emit fresh OPENED");

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.input",
                "terminalId": "early-close-1",
                "data": base64::engine::general_purpose::STANDARD.encode(b"printf 'REOPEN_EARLY_OK_99\\n'\n"),
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        let mut reopened_out = String::new();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["terminalId"] == "early-close-1" && v["type"] == "machine.terminal.output" {
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(v["data"].as_str().unwrap())
                        .unwrap();
                    reopened_out.push_str(&String::from_utf8_lossy(&bytes));
                    if reopened_out.contains("REOPEN_EARLY_OK_99") {
                        break;
                    }
                }
            }
        })
        .await
        .expect("reopened early-close-1 must deliver output");

        let _ = shutdown_tx.send(true);
        let outcome = tokio::time::timeout(Duration::from_secs(3), loop_handle)
            .await
            .expect("shutdown join timeout")
            .unwrap();
        assert!(matches!(outcome, ConnectedLoopOutcome::Shutdown));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ws_writer_discards_queued_resumed_opened_on_close_after_reattach() {
        use base64::Engine as _;

        let (loop_handle, mut ws, gate, terminal_manager, shutdown_tx, dir) =
            spawn_pausable_ws_loop(Duration::from_millis(WS_SEND_TIMEOUT_MS)).await;
        struct ShutdownOnDrop(watch::Sender<bool>);
        impl Drop for ShutdownOnDrop {
            fn drop(&mut self) {
                let _ = self.0.send(true);
            }
        }
        let _shutdown_guard = ShutdownOnDrop(shutdown_tx.clone());

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.open",
                "terminalId": "resumable-early-1",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
                "resumable": true,
                "ownerId": "u1",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["terminalId"] == "resumable-early-1" && v["type"] == "machine.terminal.opened" {
                    break;
                }
            }
        })
        .await
        .expect("initial resumable opened");

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.detach",
                "terminalId": "resumable-early-1",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if !terminal_manager.is_resumable_attached("resumable-early-1").await {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("resumable-early-1 detached");

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.open",
                "terminalId": "blocker-2",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["terminalId"] == "blocker-2" && v["type"] == "machine.terminal.opened" {
                    break;
                }
            }
        })
        .await
        .expect("blocker-2 opened");

        gate.pause();
        let notified = gate.in_flush_wait.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let flood = base64::engine::general_purpose::STANDARD.encode(
            b"while :; do printf 'BLOCKER2_FLOOD_0123456789\\n'; done\n",
        );
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.input",
                "terminalId": "blocker-2",
                "data": flood,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), notified)
            .await
            .expect("ws_writer paused on blocker-2 output");

        // Reattach resumable-early-1 while ws_writer is suspended -> resumed OPENED sits in pty_out_rx.
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.attach",
                "terminalId": "resumable-early-1",
                "cols": 80,
                "rows": 24,
                "ownerId": "u1",
                "afterSeq": 0,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if terminal_manager.is_resumable_attached("resumable-early-1").await {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("resumable-early-1 reattached while stalled");

        // Explicit close before resumed OPENED is dequeued.
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.close",
                "terminalId": "resumable-early-1",
                "reason": "closed_before_attach_opened",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if terminal_manager.active_count().await == 1 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("resumable-early-1 closed while stalled");

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.close",
                "terminalId": "blocker-2",
                "reason": "done_blocking",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if terminal_manager.active_count().await == 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("blocker-2 closed");

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.open",
                "terminalId": "sentinel-probe-2",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if terminal_manager.is_session_active("sentinel-probe-2").await {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("sentinel-probe-2 opened");

        gate.resume();

        let mut resumed_opened_count = 0usize;
        let mut resumable_exit_reason: Option<String> = None;
        let mut saw_sentinel_opened = false;
        tokio::time::timeout(Duration::from_secs(3), async {
            while !saw_sentinel_opened || resumable_exit_reason.is_none() {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["terminalId"] == "resumable-early-1" {
                    if v["type"] == "machine.terminal.opened" {
                        resumed_opened_count += 1;
                    } else if v["type"] == "machine.terminal.exit" {
                        resumable_exit_reason = v["reason"].as_str().map(|s| s.to_string());
                    }
                } else if v["terminalId"] == "sentinel-probe-2"
                    && v["type"] == "machine.terminal.opened"
                {
                    saw_sentinel_opened = true;
                }
            }
        })
        .await
        .expect("resumable-early-1 exit and sentinel-probe-2 opened must arrive");

        assert_eq!(
            resumable_exit_reason.as_deref(),
            Some("closed_before_attach_opened")
        );
        assert_eq!(
            resumed_opened_count, 0,
            "undelivered resumed OPENED must be discarded after close and never appear after EXIT"
        );

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.close",
                "terminalId": "sentinel-probe-2",
                "reason": "cleanup",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        // Reopen the exact same terminalId and confirm fresh OPENED + output succeed.
        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.open",
                "terminalId": "resumable-early-1",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
                "resumable": true,
                "ownerId": "u1",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["terminalId"] == "resumable-early-1" && v["type"] == "machine.terminal.opened" {
                    break;
                }
            }
        })
        .await
        .expect("reopened resumable-early-1 must emit fresh OPENED");

        ws.send(Message::Text(
            json!({
                "type": "machine.terminal.input",
                "terminalId": "resumable-early-1",
                "data": base64::engine::general_purpose::STANDARD.encode(b"printf 'REATTACH_REOPEN_OK_55\\n'\n"),
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        let mut reopened_out = String::new();
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["terminalId"] == "resumable-early-1"
                    && v["type"] == "machine.terminal.output"
                {
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(v["data"].as_str().unwrap())
                        .unwrap();
                    reopened_out.push_str(&String::from_utf8_lossy(&bytes));
                    if reopened_out.contains("REATTACH_REOPEN_OK_55") {
                        break;
                    }
                }
            }
        })
        .await
        .expect("reopened resumable-early-1 must deliver output");

        let _ = shutdown_tx.send(true);
        let outcome = tokio::time::timeout(Duration::from_secs(3), loop_handle)
            .await
            .expect("shutdown join timeout")
            .unwrap();
        assert!(matches!(outcome, ConnectedLoopOutcome::Shutdown));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn authenticated_exec_list_and_stop_frames_dispatch_and_reply() {
        let dir = std::env::temp_dir().join(format!("imcodes_ws_exec_ctl_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_ctl".into(),
            server_url: "https://im.example.com".into(),
            node_id: Some("1234567890".into()),
            token: "tok_ctl".into(),
            install_id: "inst_ctl".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cred_shared = Arc::new(Mutex::new(cred));
        let exec_worker = MachineExecWorker::new();
        let file_state = Arc::new(FileTransferState::new(
            "srv_ctl".into(),
            "https://im.example.com".into(),
            cfg.clone(),
        ));
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let pf_manager = PortForwardManager::new(
            cfg.state_dir.clone(),
            out_tx.clone(),
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions::default(),
        )
        .unwrap();
        let (shutdown_tx, _) = watch::channel(false);
        let (auth_tx, auth_rx) = watch::channel(true);
        let mut session = SessionAuthState {
            authenticated: true,
            confirmed_server_id: Some("srv_ctl".into()),
            confirmed_node_id: Some("1234567890".into()),
            confirmed_abi_profile: Some("edge".into()),
        };

        for frame in [
            json!({ "type": "machine.exec_list", "correlationId": "ws-list-1" }),
            json!({ "type": "machine.exec_stop", "correlationId": "ws-stop-1", "workload": "missing-id" }),
        ] {
            let dec = handle_inbound_text_frame(
                &frame.to_string(),
                &mut session,
                &auth_tx,
                &auth_rx,
                &cred_shared,
                &cfg,
                &exec_worker,
                &file_state,
                &pf_manager,
                &upgrader,
                &bridge,
                &out_tx,
                &shutdown_tx,
            )
            .await;
            assert_eq!(dec, InboundDecision::Continue);
        }

        let mut seen = Vec::new();
        for _ in 0..2 {
            let msg = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
                .await
                .expect("ws exec control reply")
                .unwrap();
            seen.push((msg["type"].as_str().unwrap().to_string(), msg["correlationId"].as_str().unwrap().to_string(), msg["ok"].as_bool().unwrap()));
        }
        assert!(seen.contains(&("machine.exec_list_result".into(), "ws-list-1".into(), true)));
        assert!(seen.contains(&("machine.exec_stop_result".into(), "ws-stop-1".into(), true)));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn slow_exec_admission_probe_does_not_block_list_or_stop_on_same_connection() {
        let dir = std::env::temp_dir().join(format!("imcodes_ws_exec_slow_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_slow".into(),
            server_url: "https://im.example.com".into(),
            node_id: Some("1234567890".into()),
            token: "tok_slow".into(),
            install_id: "inst_slow".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cred_shared = Arc::new(Mutex::new(cred));
        let (probe_entered_tx, _probe_entered_rx) = watch::channel(false);
        let exec_worker =
            MachineExecWorker::with_probe_delay_for_test(Duration::from_millis(600), probe_entered_tx);
        let file_state = Arc::new(FileTransferState::new(
            "srv_slow".into(),
            "https://im.example.com".into(),
            cfg.clone(),
        ));
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let pf_manager = PortForwardManager::new(
            cfg.state_dir.clone(),
            out_tx.clone(),
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions::default(),
        )
        .unwrap();
        let (shutdown_tx, _) = watch::channel(false);
        let (auth_tx, auth_rx) = watch::channel(true);
        let mut session = SessionAuthState {
            authenticated: true,
            confirmed_server_id: Some("srv_slow".into()),
            confirmed_node_id: Some("1234567890".into()),
            confirmed_abi_profile: Some("edge".into()),
        };

        let start = std::time::Instant::now();
        for frame in [
            json!({ "type": "machine.exec", "correlationId": "ws-slow-1", "shell": if cfg!(windows) { "cmd" } else { "sh" }, "command": "echo SECRET_WS_1", "timeoutMs": 5000 }),
            json!({ "type": "machine.exec", "correlationId": "ws-slow-2", "shell": if cfg!(windows) { "cmd" } else { "sh" }, "command": "echo SECRET_WS_2", "timeoutMs": 5000 }),
            json!({ "type": "machine.exec_list", "correlationId": "ws-list-fast" }),
            json!({ "type": "machine.exec_stop", "correlationId": "ws-stop-fast", "all": true }),
        ] {
            let dec = handle_inbound_text_frame(
                &frame.to_string(),
                &mut session,
                &auth_tx,
                &auth_rx,
                &cred_shared,
                &cfg,
                &exec_worker,
                &file_state,
                &pf_manager,
                &upgrader,
                &bridge,
                &out_tx,
                &shutdown_tx,
            )
            .await;
            assert_eq!(dec, InboundDecision::Continue);
        }
        // All 4 WS frames dispatched without waiting for the 2 * 600ms = 1200ms admission probes!
        assert!(start.elapsed() < Duration::from_millis(150), "WS loop blocked for {:?}", start.elapsed());

        let mut got_list = false;
        let mut got_stop = false;
        while !(got_list && got_stop) {
            let msg = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
                .await
                .expect("slow probe ws control timeout")
                .unwrap();
            if msg["type"] == "machine.exec_list_result" && msg["correlationId"] == "ws-list-fast" {
                assert_eq!(msg["ok"], true);
                let s = msg.to_string();
                assert!(!s.contains("SECRET_WS_"), "leaked secret in ws list: {s}");
                got_list = true;
            } else if msg["type"] == "machine.exec_stop_result" && msg["correlationId"] == "ws-stop-fast" {
                assert_eq!(msg["ok"], true);
                got_stop = true;
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn http_429_enforces_cooldown_backoff_and_respects_retry_after() {
        // Without 429: normal 500ms exponential backoff up to MAX_BACKOFF_MS (30s).
        assert_eq!(
            compute_ws_connect_failure_backoff(INITIAL_BACKOFF_MS, false, None, 100),
            (500, 1_000)
        );

        // With 429 and no Retry-After: floor is >= 12_000ms even at minimum 75% jitter,
        // and next_backoff doubles toward 60_000ms.
        let (sleep_min, next_1) =
            compute_ws_connect_failure_backoff(INITIAL_BACKOFF_MS, true, None, 75);
        assert!(sleep_min >= HTTP_429_MIN_BACKOFF_MS);
        assert_eq!(next_1, 24_000);

        let (sleep_max_jitter, _) =
            compute_ws_connect_failure_backoff(INITIAL_BACKOFF_MS, true, None, 125);
        assert_eq!(sleep_max_jitter, 15_000);

        // With 429 and Retry-After: respects Retry-After seconds even above 60s client cap.
        assert_eq!(parse_retry_after_ms(Some("25")), Some(25_000));
        assert_eq!(parse_retry_after_ms(Some("120")), Some(120_000));
        assert_eq!(parse_retry_after_ms(Some("not-a-number")), None);

        let (sleep_ra, next_ra) =
            compute_ws_connect_failure_backoff(INITIAL_BACKOFF_MS, true, Some(25_000), 75);
        assert_eq!(sleep_ra, 25_000);
        assert_eq!(next_ra, 50_000);

        // Long server Retry-After (e.g. 120s) is honored in full (>= 120_000ms), while
        // client-computed next_backoff remains capped at 60_000ms for future unheadered 429s.
        let (sleep_long_min, next_long) =
            compute_ws_connect_failure_backoff(INITIAL_BACKOFF_MS, true, Some(120_000), 75);
        assert_eq!(sleep_long_min, 120_000);
        assert_eq!(next_long, HTTP_429_MAX_BACKOFF_MS);

        let (sleep_long_max, _) =
            compute_ws_connect_failure_backoff(INITIAL_BACKOFF_MS, true, Some(120_000), 125);
        assert_eq!(sleep_long_max, 150_000);

        // Scales up cleanly to 60s cap when no Retry-After is present.
        let (sleep_cap, next_cap) =
            compute_ws_connect_failure_backoff(50_000, true, None, 125);
        assert_eq!(sleep_cap, 62_500);
        assert_eq!(next_cap, HTTP_429_MAX_BACKOFF_MS);

        // tungstenite Error::Http(429) extraction
        let resp_429 = tokio_tungstenite::tungstenite::http::Response::builder()
            .status(429)
            .header("retry-after", "19")
            .body(None)
            .unwrap();
        let err_429 = tokio_tungstenite::tungstenite::Error::Http(resp_429);
        assert_eq!(extract_ws_rate_limit(&err_429), (true, Some(19_000)));

        let resp_503 = tokio_tungstenite::tungstenite::http::Response::builder()
            .status(503)
            .body(None)
            .unwrap();
        let err_503 = tokio_tungstenite::tungstenite::Error::Http(resp_503);
        assert_eq!(extract_ws_rate_limit(&err_503), (false, None));
    }

    #[test]
    fn superseded_exe_guard_skips_probe_and_in_flight_upgrades() {
        assert!(should_exit_superseded_exe_with(false, false, || true));
        assert!(!should_exit_superseded_exe_with(false, false, || false));
        assert!(!should_exit_superseded_exe_with(true, false, || true));
        assert!(!should_exit_superseded_exe_with(false, true, || true));
    }

    #[tokio::test]
    async fn daemon_claim_updated_transitions_unclaimed_cred_without_dropping_ws_or_changing_node_id() {
        let dir = std::env::temp_dir().join(format!("imcodes_ws_claim_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_anon_claim".into(),
            server_url: "https://im.example.com".into(),
            node_id: Some("1234567890".into()),
            token: "tok_anon".into(),
            install_id: "inst_anon".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: Some("Before Name".into()),
            enrolled_at: None,
            bound_user: None,
            claim_state: Some("unclaimed".into()),
        };
        persist_credential_and_identity(&cfg, &cred).unwrap();
        let cred_shared = Arc::new(Mutex::new(cred.clone()));
        let (cred_watch_tx, cred_watch_rx) = watch::channel(cred);
        let exec_worker = MachineExecWorker::new();
        let file_state = Arc::new(FileTransferState::new(
            "srv_anon_claim".into(),
            "https://im.example.com".into(),
            cfg.clone(),
        ));
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
        let (out_tx, _out_rx) = mpsc::unbounded_channel();
        let pf_manager = PortForwardManager::new(
            cfg.state_dir.clone(),
            out_tx.clone(),
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions::default(),
        )
        .unwrap();
        let (shutdown_tx, _) = watch::channel(false);
        let (auth_tx, auth_rx) = watch::channel(false);
        let mut session = SessionAuthState::default();

        let claim_frame = json!({
            "type": "daemon.claim_updated",
            "claimState": "claimed",
            "serverId": "srv_anon_claim",
            "nodeId": "1234567890",
            "serverName": "Claimed Workstation"
        })
        .to_string();

        // Unauthenticated frame must be ignored.
        let dec_unauth = handle_inbound_text_frame_with_cred_watch(
            &claim_frame,
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
            Some(&cred_watch_tx),
            None,
        )
        .await;
        assert_eq!(dec_unauth, InboundDecision::Continue);
        assert!(cred_shared.lock().await.is_unclaimed());

        // Authenticated frame updates memory, disk credential.json, and cred_watch_tx cleanly.
        session.authenticated = true;
        let _ = auth_tx.send(true);
        let dec_auth = handle_inbound_text_frame_with_cred_watch(
            &claim_frame,
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
            Some(&cred_watch_tx),
            None,
        )
        .await;
        assert_eq!(dec_auth, InboundDecision::Continue);
        assert!(!cred_shared.lock().await.is_unclaimed());
        assert_eq!(
            cred_shared.lock().await.node_id.as_deref(),
            Some("1234567890")
        );
        assert_eq!(
            cred_shared.lock().await.display_name.as_deref(),
            Some("Claimed Workstation")
        );
        assert!(!cred_watch_rx.borrow().is_unclaimed());
        let on_disk = crate::enrollment::load_credential(&cfg.credential_path).unwrap();
        assert!(!on_disk.is_unclaimed());
        assert_eq!(on_disk.node_id.as_deref(), Some("1234567890"));
        assert_eq!(on_disk.display_name.as_deref(), Some("Claimed Workstation"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn computer_use_is_privileged_dispatches_async_and_cancels_on_auth_revocation() {
        assert!(is_privileged_command(COMPUTER_USE_MSG));

        let dir = std::env::temp_dir().join(format!("imcodes_cu_ws_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_cu_ws".into(),
            server_url: "https://example.invalid".into(),
            node_id: Some("1234567890".into()),
            token: "tok_cu_ws".into(),
            install_id: "inst_cu_ws".into(),
            abi_profile: ABI_PROFILE_EDGE.into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: Some("claimed".into()),
        };
        let cred_shared = Arc::new(Mutex::new(cred));
        let exec_worker = MachineExecWorker::new();
        let computer_use = Arc::new(ComputerUseManager::new());
        let file_state = Arc::new(FileTransferState::new(
            "srv_cu_ws".into(),
            "https://example.invalid".into(),
            cfg.clone(),
        ));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let ws_buf = Arc::new(AtomicUsize::new(0));
        let pf_manager = Arc::new(
            PortForwardManager::new(
                dir.clone(),
                out_tx.clone(),
                ws_buf,
                ManagerOptions::default(),
            )
            .unwrap(),
        );
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        let (auth_tx, auth_rx) = watch::channel(false);
        let mut session = SessionAuthState::default();

        // 1. Unauthenticated computer.use MUST be rejected
        let shell_frame = json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr_ws_cu_01",
            "tool": "shell_session1",
            "arguments": { "command": "echo ws_cu_ok" },
            "timeoutMs": 5000,
        })
        .to_string();
        let dec = handle_inbound_text_frame_with_managers(
            &shell_frame,
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
            None,
            None,
            Some(&computer_use),
        )
        .await;
        assert_eq!(dec, InboundDecision::Continue);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(out_rx.try_recv().is_err(), "unauthenticated computer.use must not execute");

        // 2. Authenticated computer.use dispatches asynchronously and emits computer.use_result
        session.authenticated = true;
        let _ = auth_tx.send(true);
        let dec2 = handle_inbound_text_frame_with_managers(
            &shell_frame,
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
            None,
            None,
            Some(&computer_use),
        )
        .await;
        assert_eq!(dec2, InboundDecision::Continue);
        let reply = tokio::time::timeout(Duration::from_secs(5), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply["type"], crate::computer_use::COMPUTER_USE_RESULT_MSG);
        assert_eq!(reply["correlationId"], "corr_ws_cu_01");
        assert_eq!(reply["ok"], true, "{reply}");

        // 3. Long-running shell_session1 is cancelled cleanly when heartbeat_ack revokes authority
        let long_frame = json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr_ws_cu_revoke",
            "tool": "shell_session1",
            "arguments": { "command": "sleep 10" },
            "timeoutMs": 15000,
        })
        .to_string();
        let _ = handle_inbound_text_frame_with_managers(
            &long_frame,
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
            None,
            None,
            Some(&computer_use),
        )
        .await;
        let bad_ack = json!({
            "type": "heartbeat_ack",
            "abiProfile": "wrong",
            "serverId": "srv_cu_ws",
            "nodeId": "1234567890",
        })
        .to_string();
        let revoke_dec = handle_inbound_text_frame_with_managers(
            &bad_ack,
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
            None,
            None,
            Some(&computer_use),
        )
        .await;
        assert_eq!(revoke_dec, InboundDecision::Reconnect);
        assert!(!*auth_rx.borrow());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitize_server_connection_target_strips_secrets_paths_and_queries() {
        assert_eq!(
            sanitize_server_connection_target("https://im.example.com"),
            "im.example.com"
        );
        assert_eq!(
            sanitize_server_connection_target("https://im.example.com:8443/api/server/s1/ws?token=sec123#frag"),
            "im.example.com:8443"
        );
        assert_eq!(
            sanitize_server_connection_target("http://user:supersecret@127.0.0.1:3000/secret?k=v"),
            "127.0.0.1:3000"
        );
        assert_eq!(
            sanitize_server_connection_target("http://[::1]:3000/api?token=sec"),
            "[::1]:3000"
        );
        assert_eq!(
            sanitize_server_connection_target("https://user:secret@[2001:db8::1]/ws"),
            "[2001:db8::1]"
        );
        assert_eq!(
            sanitize_server_connection_target("wss://edge.example.com:443/ws?apiKey=abc"),
            "edge.example.com"
        );
        // Malformed URLs that WHATWG Url::parse would otherwise auto-repair by
        // promoting path/userinfo tokens into host_str must fail closed to "unknown".
        for malformed in [
            "https:///SENSITIVEpathToken/api?query=other",
            "https://SENSITIVEtoken\\@host.example/api",
            "https:/SENSITIVEpathToken/api",
            "https:SENSITIVEpathToken",
            "https://host\t.example/api",
            "https://user\npass@host.example/api",
            "https://SENSITIVEtoken@/api",
            "https://secret@:8080/api",
            "https://secret@SENSITIVE@host.example/api",
            "https://host.example:/api",
            "not-a-valid-url",
            "ftp://im.example.com/file",
            "   ",
        ] {
            assert_eq!(
                sanitize_server_connection_target(malformed),
                "unknown",
                "malformed URL should not leak host/token: {malformed:?}"
            );
        }
    }

    #[tokio::test]
    async fn classify_ws_connect_errors_maps_all_failure_reasons() {
        use tokio_tungstenite::tungstenite::{
            error::{ProtocolError, TlsError},
            http::Response,
            Error,
        };

        let elapsed = tokio::time::timeout(
            Duration::from_millis(2),
            std::future::pending::<()>(),
        )
        .await;
        assert!(elapsed.is_err());
        assert_eq!(classify_ws_connect_timeout(), SERVER_CONN_REASON_TCP_TIMEOUT);

        assert_eq!(
            classify_ws_connect_error(&Error::Io(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "timed out",
            ))),
            SERVER_CONN_REASON_TCP_TIMEOUT
        );
        assert_eq!(
            classify_ws_connect_error(&Error::Io(std::io::Error::new(
                std::io::ErrorKind::ConnectionRefused,
                "connection refused",
            ))),
            SERVER_CONN_REASON_REFUSED
        );
        assert_eq!(
            classify_ws_connect_error(&Error::Io(std::io::Error::other(
                "failed to lookup address information: nodename nor servname provided, or not known",
            ))),
            SERVER_CONN_REASON_DNS
        );
        assert_eq!(
            classify_ws_connect_error(&Error::Io(std::io::Error::other(
                "failed to lookup address information: Temporary failure in name resolution",
            ))),
            SERVER_CONN_REASON_DNS
        );
        assert_eq!(
            classify_ws_connect_error(&Error::Tls(TlsError::InvalidDnsName)),
            SERVER_CONN_REASON_TLS
        );
        assert_eq!(
            classify_ws_connect_error(&Error::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                rustls::Error::InvalidCertificate(rustls::CertificateError::UnknownIssuer),
            ))),
            SERVER_CONN_REASON_TLS
        );
        for kind in [
            std::io::ErrorKind::ConnectionReset,
            std::io::ErrorKind::BrokenPipe,
            std::io::ErrorKind::UnexpectedEof,
        ] {
            assert_eq!(
                classify_ws_connect_error(&Error::Io(std::io::Error::new(kind, "reset"))),
                SERVER_CONN_REASON_RESET
            );
        }
        assert_eq!(
            classify_ws_connect_error(&Error::Protocol(ProtocolError::ResetWithoutClosingHandshake)),
            SERVER_CONN_REASON_RESET
        );
        assert_eq!(
            classify_ws_connect_error(&Error::Protocol(ProtocolError::HandshakeIncomplete)),
            SERVER_CONN_REASON_RESET
        );
        for status in [401u16, 403u16] {
            let resp = Response::builder().status(status).body(None).unwrap();
            assert_eq!(
                classify_ws_connect_error(&Error::Http(resp)),
                SERVER_CONN_REASON_REJECTED
            );
        }
        let resp_502 = Response::builder().status(502).body(None).unwrap();
        assert_eq!(
            classify_ws_connect_error(&Error::Http(resp_502)),
            SERVER_CONN_REASON_OTHER
        );
        assert_eq!(
            classify_ws_connect_error(&Error::Io(std::io::Error::other("unexpected misc error"))),
            SERVER_CONN_REASON_OTHER
        );
    }

    #[tokio::test]
    async fn run_ws_loop_publishes_refused_and_ignores_shutdown_warning() {
        let dir = std::env::temp_dir().join(format!(
            "imcodes-ws-refused-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let closed_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = closed_listener.local_addr().unwrap().port();
        drop(closed_listener);

        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_refused_1".into(),
            server_url: format!("http://127.0.0.1:{port}/ignored?token=topsecret"),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cred_shared = Arc::new(Mutex::new(cred));
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (server_conn_tx, mut server_conn_rx) = watch::channel(None);

        let loop_handle = tokio::spawn(run_ws_loop_with_state_lock_and_warning(
            cfg,
            cred_shared,
            bridge,
            shutdown_rx,
            shutdown_tx.clone(),
            None,
            None,
            Some(server_conn_tx),
            None,
        ));

        tokio::time::timeout(Duration::from_secs(3), server_conn_rx.changed())
            .await
            .expect("refused warning notification")
            .unwrap();
        let warn = server_conn_rx.borrow().clone().expect("warning present");
        assert_eq!(warn.target, format!("127.0.0.1:{port}"));
        assert_eq!(warn.reason, SERVER_CONN_REASON_REFUSED);

        let _ = shutdown_tx.send(true);
        let exit = tokio::time::timeout(Duration::from_secs(3), loop_handle)
            .await
            .expect("shutdown join timeout")
            .unwrap();
        assert_eq!(exit, ConnectionExitReason::Shutdown);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn run_ws_loop_transitions_rejected_reset_to_none_on_auth_ack_and_clean_shutdown() {
        use tokio::io::AsyncWriteExt;

        let dir = std::env::temp_dir().join(format!(
            "imcodes-ws-conn-status-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_conn_status_1".into(),
            server_url: format!("http://{addr}/path?tok=1"),
            node_id: Some("5287571492".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cred_shared = Arc::new(Mutex::new(cred));
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (ws_state_tx, mut ws_state_rx) = watch::channel("connecting".to_string());
        let (server_conn_tx, mut server_conn_rx) = watch::channel(None);

        let loop_handle = tokio::spawn(run_ws_loop_with_state_lock_and_warning(
            cfg,
            cred_shared,
            bridge,
            shutdown_rx,
            shutdown_tx.clone(),
            None,
            Some(ws_state_tx),
            Some(server_conn_tx),
            None,
        ));

        // 1. First connection: HTTP 401 -> rejected
        use tokio::io::AsyncReadExt;
        let (mut tcp1, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
            .await
            .expect("accept 1")
            .unwrap();
        // Drain client's HTTP Upgrade request headers before responding and shutting down,
        // so Windows Winsock does not reset the connection (WSAECONNABORTED / 10053)
        // on unread receive-buffer data before the client reads the 401 response.
        let mut req_buf = Vec::new();
        let mut chunk = [0u8; 1024];
        let _ = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match tcp1.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        req_buf.extend_from_slice(&chunk[..n]);
                        if req_buf.windows(4).any(|w| w == b"\r\n\r\n") || req_buf.len() >= 8192 {
                            break;
                        }
                    }
                }
            }
        })
        .await;
        tcp1.write_all(b"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
            .await
            .unwrap();
        tcp1.flush().await.unwrap();
        let _ = tcp1.shutdown().await;
        drop(tcp1);

        tokio::time::timeout(Duration::from_secs(5), async {
            while server_conn_rx.borrow().as_ref().map(|w| w.reason.as_str()) != Some(SERVER_CONN_REASON_REJECTED) {
                server_conn_rx.changed().await.unwrap();
            }
        })
        .await
        .expect("observed rejected warning");
        assert_eq!(
            server_conn_rx.borrow().as_ref().unwrap().target,
            addr.to_string()
        );

        // 2. Second connection: drop TCP before handshake -> reset
        let (tcp2, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
            .await
            .expect("accept 2")
            .unwrap();
        drop(tcp2);

        tokio::time::timeout(Duration::from_secs(3), async {
            while server_conn_rx.borrow().as_ref().map(|w| w.reason.as_str()) != Some(SERVER_CONN_REASON_RESET) {
                server_conn_rx.changed().await.unwrap();
            }
        })
        .await
        .expect("observed reset warning");

        // 3. Third connection: valid WS + heartbeat_ack clears warning to None
        let (tcp3, _) = tokio::time::timeout(Duration::from_secs(4), listener.accept())
            .await
            .expect("accept 3")
            .unwrap();
        let mut ws = tokio_tungstenite::accept_async(tcp3).await.unwrap();
        let _auth = ws.next().await.unwrap().unwrap();
        let _hb = ws.next().await.unwrap().unwrap();
        ws.send(Message::Text(
            json!({
                "type": "heartbeat_ack",
                "abiProfile": ABI_PROFILE_EDGE,
                "serverId": "srv_conn_status_1",
                "nodeId": "5287571492",
                "daemonVersion": DAEMON_VERSION,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        tokio::time::timeout(Duration::from_secs(3), async {
            while server_conn_rx.borrow().is_some() || *ws_state_rx.borrow() != "connected" {
                tokio::select! {
                    _ = server_conn_rx.changed() => {}
                    _ = ws_state_rx.changed() => {}
                }
            }
        })
        .await
        .expect("warning cleared after authenticated ack");
        assert_eq!(server_conn_rx.borrow().clone(), None);

        // 4. Normal shutdown clears/keeps None without flashing a failure warning
        let _ = shutdown_tx.send(true);
        let exit = tokio::time::timeout(Duration::from_secs(3), loop_handle)
            .await
            .expect("shutdown join timeout")
            .unwrap();
        assert_eq!(exit, ConnectionExitReason::Shutdown);
        assert_eq!(server_conn_rx.borrow().clone(), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn cred_change_during_handshake_aborts_old_dial_and_rebuilds_file_transfer_for_new_server() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let dir = std::env::temp_dir().join(format!("imcodes_ws_rebind_hs_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };

        let listener_old = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr_old = listener_old.local_addr().unwrap();
        let listener_new = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr_new = listener_new.local_addr().unwrap();

        let old_cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_old_hs".into(),
            server_url: format!("http://{addr_old}"),
            node_id: Some("5287571492".into()),
            token: "tok_old_hs".into(),
            install_id: "inst_old".into(),
            abi_profile: ABI_PROFILE_EDGE.into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: Some("alice".into()),
            claim_state: Some("claimed".into()),
        };
        let new_cred = ControlledNodeCredential {
            server_id: "srv_new_hs".into(),
            server_url: format!("http://{addr_new}"),
            token: "tok_new_hs".into(),
            install_id: "inst_new".into(),
            ..old_cred.clone()
        };

        let cred_shared = Arc::new(Mutex::new(old_cred.clone()));
        let (cred_tx, _cred_rx) = watch::channel(old_cred.clone());
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (ws_state_tx, mut ws_state_rx) = watch::channel("disconnected".to_string());

        let loop_handle = tokio::spawn(run_ws_loop_with_heartbeat(
            cfg.clone(),
            Arc::clone(&cred_shared),
            bridge,
            shutdown_rx,
            shutdown_tx.clone(),
            Some(cred_tx.clone()),
            Some(ws_state_tx),
            None,
            60_000,
            None,
        ));

        // 1. Accept TCP connection on old server and hold during WS handshake before sending 101.
        let (mut tcp_old, _) = tokio::time::timeout(Duration::from_secs(3), listener_old.accept())
            .await
            .expect("accept old handshake")
            .unwrap();
        let mut req_buf = vec![0u8; 512];
        let _ = tokio::time::timeout(Duration::from_secs(2), tcp_old.read(&mut req_buf)).await;

        // While old handshake is still mid-flight, switch credentials to the new server.
        {
            let mut g = cred_shared.lock().await;
            *g = new_cred.clone();
        }
        let _ = cred_tx.send(new_cred.clone());

        // 2. Client must drop the unfinished old handshake and immediately dial & auth to the new server.
        let (tcp_new, _) = tokio::time::timeout(Duration::from_secs(3), listener_new.accept())
            .await
            .expect("accept new server after mid-handshake switch")
            .unwrap();
        let mut ws_new = tokio_tungstenite::accept_async(tcp_new).await.unwrap();
        let auth_msg = ws_new.next().await.unwrap().unwrap();
        let auth_json: Value = serde_json::from_str(auth_msg.to_text().unwrap()).unwrap();
        assert_eq!(auth_json["type"], "auth");
        assert_eq!(auth_json["token"], "tok_new_hs");

        let _hb = ws_new.next().await.unwrap().unwrap();
        ws_new
            .send(Message::Text(
                json!({
                    "type": "heartbeat_ack",
                    "abiProfile": ABI_PROFILE_EDGE,
                    "serverId": "srv_new_hs",
                    "nodeId": "5287571492",
                    "daemonVersion": DAEMON_VERSION,
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();

        tokio::time::timeout(Duration::from_secs(3), async {
            while *ws_state_rx.borrow() != "connected" {
                ws_state_rx.changed().await.unwrap();
            }
        })
        .await
        .expect("connected to new server");

        // 3. Rebuilt FileTransferState must reject old server downloadUrl origin and accept new server origin.
        ws_new
            .send(Message::Text(
                json!({
                    "type": "file.upload_fetch",
                    "uploadId": "up_old_origin",
                    "downloadUrl": format!("http://{addr_old}/api/file-transfer/download/old"),
                    "size": 10,
                    "sessionName": "s1",
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();

        let err_msg = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Some(Ok(Message::Text(txt))) = ws_new.next().await {
                    let v: Value = serde_json::from_str(&txt).unwrap();
                    if v["type"] == "file.upload_error" && v["uploadId"] == "up_old_origin" {
                        return v;
                    }
                }
            }
        })
        .await
        .expect("expected disallowed_origin for old server URL");
        assert_eq!(err_msg["message"], "disallowed_origin");

        // Send upload targeting new server origin -> passes origin validation and hits listener_new's second TCP socket.
        let new_file_http_accept = tokio::spawn(async move {
            let (mut sock, _) = tokio::time::timeout(Duration::from_secs(3), listener_new.accept())
                .await
                .expect("accept file transfer HTTP download on new server")
                .unwrap();
            let mut buf = [0u8; 1024];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello")
                .await;
            req
        });

        ws_new
            .send(Message::Text(
                json!({
                    "type": "file.upload_fetch",
                    "uploadId": "up_new_origin",
                    "downloadUrl": format!("http://{addr_new}/api/file-transfer/download/new"),
                    "size": 5,
                    "sessionName": "s1",
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();

        let seen_http_req = new_file_http_accept.await.unwrap();
        assert!(seen_http_req.contains("/api/file-transfer/download/new"));

        drop(tcp_old);
        let _ = shutdown_tx.send(true);
        let exit = tokio::time::timeout(Duration::from_secs(3), loop_handle)
            .await
            .expect("shutdown join timeout")
            .unwrap();
        assert_eq!(exit, ConnectionExitReason::Shutdown);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn edge_extension_capabilities_lifecycle_and_auth_gated_dispatch() {
        use std::sync::atomic::AtomicUsize;

        struct RecordingExtension {
            caps: Vec<String>,
            auth_contexts: std::sync::Mutex<Vec<(String, String, Option<String>, bool)>>,
            dispatched: std::sync::Mutex<Vec<(String, Value)>>,
            disconnects: AtomicUsize,
            revocations: AtomicUsize,
            shutdowns: AtomicUsize,
            blocked: std::sync::atomic::AtomicBool,
        }

        impl EdgeExtension for RecordingExtension {
            fn extra_capabilities(&self) -> Vec<String> {
                self.caps.clone()
            }

            fn on_authenticated(&self, ctx: EdgeExtensionContext) {
                self.auth_contexts.lock().unwrap().push((
                    ctx.server_url,
                    ctx.server_id,
                    ctx.node_id,
                    *ctx.auth_rx.borrow(),
                ));
                let _ = ctx.out_tx.send(json!({ "type": "ext.ready" }));
            }

            fn on_disconnected(&self) {
                self.disconnects.fetch_add(1, Ordering::SeqCst);
            }

            fn on_auth_revoked(&self) {
                self.revocations.fetch_add(1, Ordering::SeqCst);
            }

            fn dispatch_message(
                &self,
                msg_type: &str,
                payload: &Value,
                out_tx: &mpsc::UnboundedSender<Value>,
                auth_rx: &watch::Receiver<bool>,
            ) -> bool {
                assert!(*auth_rx.borrow());
                self.dispatched
                    .lock()
                    .unwrap()
                    .push((msg_type.to_string(), payload.clone()));
                let _ = out_tx.send(json!({ "type": "ext.ack", "for": msg_type }));
                true
            }

            fn is_upgrade_blocked(&self) -> bool {
                self.blocked.load(Ordering::SeqCst)
            }

            fn shutdown(&self) {
                self.shutdowns.fetch_add(1, Ordering::SeqCst);
            }
        }

        let dir = std::env::temp_dir().join(format!("imcodes-ext-ws-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: dir.join("cred.json"),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_ext".into(),
            server_url: "https://im.example.com".into(),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        };
        let cred_shared = Arc::new(Mutex::new(cred.clone()));
        let ext = Arc::new(RecordingExtension {
            caps: vec![
                "".into(),
                "bad cap".into(),
                "ext.feature.v1".into(),
                "ext.feature.v1".into(),
                "ext.feature.v2".into(),
            ],
            auth_contexts: std::sync::Mutex::new(Vec::new()),
            dispatched: std::sync::Mutex::new(Vec::new()),
            disconnects: AtomicUsize::new(0),
            revocations: AtomicUsize::new(0),
            shutdowns: AtomicUsize::new(0),
            blocked: std::sync::atomic::AtomicBool::new(true),
        });
        let ext_dyn: Arc<dyn EdgeExtension> = ext.clone();
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(CompositeRemoteDesktopBridge::new(
            Arc::new(NoopRemoteDesktopBridge),
            Arc::clone(&ext_dyn),
        ));

        let auth_frame = build_auth_frame_with_extension(&cred, bridge.as_ref(), ext_dyn.as_ref());
        let caps: Vec<String> = serde_json::from_value(auth_frame["capabilities"].clone()).unwrap();
        assert!(caps.len() <= MAX_AUTH_CAPABILITIES);
        assert_eq!(caps.iter().filter(|c| *c == "ext.feature.v1").count(), 1);
        assert!(caps.contains(&"ext.feature.v2".to_string()));
        assert!(!caps.contains(&"".to_string()));
        assert!(!caps.contains(&"bad cap".to_string()));

        // Enforce MAX_AUTH_CAPABILITIES cap even when extension returns many entries.
        let many_ext = Arc::new(RecordingExtension {
            caps: (0..64).map(|i| format!("ext.cap.{i}")).collect(),
            auth_contexts: std::sync::Mutex::new(Vec::new()),
            dispatched: std::sync::Mutex::new(Vec::new()),
            disconnects: AtomicUsize::new(0),
            revocations: AtomicUsize::new(0),
            shutdowns: AtomicUsize::new(0),
            blocked: std::sync::atomic::AtomicBool::new(false),
        });
        let capped = build_advertised_capabilities_with_extension(&NoopRemoteDesktopBridge, many_ext.as_ref());
        assert_eq!(capped.len(), MAX_AUTH_CAPABILITIES);

        let exec_worker = MachineExecWorker::new();
        let file_state = Arc::new(FileTransferState::new(
            cred.server_id.clone(),
            cred.server_url.clone(),
            cfg.clone(),
        ));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let pf_manager = Arc::new(
            PortForwardManager::new(
                dir.clone(),
                out_tx.clone(),
                Arc::new(AtomicUsize::new(0)),
                ManagerOptions::default(),
            )
            .unwrap(),
        );
        let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
        let (auth_tx, auth_rx) = watch::channel(false);
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        let mut session = SessionAuthState::default();

        // Pre-auth custom extension messages must be ignored.
        let pre_auth = handle_inbound_text_frame_with_managers_and_kvm_and_ext(
            r#"{"type":"ext.ping","seq":1}"#,
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
            None,
            None,
            None,
            None,
            Some(&ext_dyn),
        )
        .await;
        assert_eq!(pre_auth, InboundDecision::Continue);
        assert!(ext.dispatched.lock().unwrap().is_empty());

        // Upgrade probe heartbeat_ack must NOT fire ext.on_authenticated or dispatch_message.
        let mut probe_session = SessionAuthState::default();
        let (probe_auth_tx, probe_auth_rx) = watch::channel(false);
        let ack_json = r#"{"type":"heartbeat_ack","abiProfile":"edge","serverId":"srv_ext","nodeId":"1234567890"}"#;
        handle_inbound_text_frame_with_managers_and_kvm_and_ext(
            ack_json,
            &mut probe_session,
            &probe_auth_tx,
            &probe_auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            true,
            None,
            None,
            None,
            None,
            Some(&ext_dyn),
        )
        .await;
        assert!(ext.auth_contexts.lock().unwrap().is_empty());
        handle_inbound_text_frame_with_managers_and_kvm_and_ext(
            r#"{"type":"ext.ping","seq":2}"#,
            &mut probe_session,
            &probe_auth_tx,
            &probe_auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            true,
            None,
            None,
            None,
            None,
            Some(&ext_dyn),
        )
        .await;
        assert!(ext.dispatched.lock().unwrap().is_empty());

        // Real heartbeat_ack triggers on_authenticated once (duplicate ack does not re-fire).
        handle_inbound_text_frame_with_managers_and_kvm_and_ext(
            ack_json,
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
            None,
            None,
            None,
            None,
            Some(&ext_dyn),
        )
        .await;
        handle_inbound_text_frame_with_managers_and_kvm_and_ext(
            ack_json,
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
            None,
            None,
            None,
            None,
            Some(&ext_dyn),
        )
        .await;
        {
            let contexts = ext.auth_contexts.lock().unwrap();
            assert_eq!(contexts.len(), 1);
            assert_eq!(
                contexts[0],
                (
                    "https://im.example.com".to_string(),
                    "srv_ext".to_string(),
                    Some("1234567890".to_string()),
                    true,
                )
            );
        }
        assert_eq!(out_rx.recv().await.unwrap()["type"], "ext.ready");

        // Post-auth custom extension message is dispatched.
        handle_inbound_text_frame_with_managers_and_kvm_and_ext(
            r#"{"type":"ext.ping","seq":3}"#,
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
            None,
            None,
            None,
            None,
            Some(&ext_dyn),
        )
        .await;
        assert_eq!(ext.dispatched.lock().unwrap().len(), 1);
        assert_eq!(ext.dispatched.lock().unwrap()[0].0, "ext.ping");
        assert_eq!(out_rx.recv().await.unwrap()["type"], "ext.ack");

        // Upgrade fence, disconnect/revocation, and shutdown propagate via CompositeRemoteDesktopBridge.
        assert!(!bridge.try_begin_node_upgrade_commit());
        ext.blocked.store(false, Ordering::SeqCst);
        assert!(bridge.try_begin_node_upgrade_commit());
        bridge.end_node_upgrade_commit();

        // Bad heartbeat_ack revokes authority and calls ext.on_auth_revoked().
        let rev = handle_inbound_text_frame_with_managers_and_kvm_and_ext(
            r#"{"type":"heartbeat_ack","abiProfile":"wrong","serverId":"srv_ext","nodeId":"1234567890"}"#,
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
            None,
            None,
            None,
            None,
            Some(&ext_dyn),
        )
        .await;
        assert_eq!(rev, InboundDecision::Reconnect);
        assert_eq!(ext.revocations.load(Ordering::SeqCst), 1);

        bridge.on_disconnected();
        assert_eq!(ext.disconnects.load(Ordering::SeqCst), 1);
        bridge.shutdown();
        assert_eq!(ext.shutdowns.load(Ordering::SeqCst), 1);

        // NoopEdgeExtension silently preserves default behavior.
        let noop_ext: Arc<dyn EdgeExtension> = Arc::new(NoopEdgeExtension);
        assert_eq!(
            build_advertised_capabilities_with_extension(&NoopRemoteDesktopBridge, noop_ext.as_ref()),
            build_advertised_capabilities(&NoopRemoteDesktopBridge)
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn external_mcp_invoke_is_privileged_dispatches_and_cancels_on_revocation() {
        assert!(is_privileged_command(EXTERNAL_MCP_INVOKE_MSG));
        #[cfg(unix)]
        let dir = crate::external_mcp::short_unix_socket_test_dir("ws");
        #[cfg(not(unix))]
        let dir = {
            let p = std::env::temp_dir().join(format!("imcodes_ext_mcp_ws_{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&p).unwrap();
            p
        };
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_ext_mcp".into(),
            server_url: "https://example.invalid".into(),
            node_id: Some("1234567890".into()),
            token: "tok_ext_mcp".into(),
            install_id: "inst_ext_mcp".into(),
            abi_profile: ABI_PROFILE_EDGE.into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: Some("claimed".into()),
        };
        let cred_shared = Arc::new(Mutex::new(cred));
        let exec_worker = MachineExecWorker::new();
        let file_state = Arc::new(FileTransferState::new(
            "srv_ext_mcp".into(),
            "https://example.invalid".into(),
            cfg.clone(),
        ));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let pf_manager = Arc::new(
            PortForwardManager::new(
                dir.clone(),
                out_tx.clone(),
                Arc::new(AtomicUsize::new(0)),
                ManagerOptions::default(),
            )
            .unwrap(),
        );
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
        let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        let (auth_tx, auth_rx) = watch::channel(false);
        let mut session = SessionAuthState::default();
        let external_mcp = Arc::new(ExternalMcpManager::with_dir_override(Some(dir.clone())));

        let invoke_frame = json!({
            "type": EXTERNAL_MCP_INVOKE_MSG,
            "version": 1,
            "correlationId": "corr_ws_ext_01",
            "sourceId": "ws-test-src",
            "toolName": "ping_tool",
            "arguments": {},
        })
        .to_string();

        // 1. Pre-auth invoke MUST be rejected without emitting any reply
        let pre = handle_inbound_text_frame_with_managers_and_kvm_and_ext_and_mcp(
            &invoke_frame,
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
            None,
            None,
            None,
            None,
            None,
            Some(&external_mcp),
        )
        .await;
        assert_eq!(pre, InboundDecision::Continue);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(out_rx.try_recv().is_err(), "pre-auth external_mcp.invoke must emit nothing");

        // 2. Real heartbeat_ack transitions watch from false -> true WITHOUT consuming auth_rx
        let ack_frame = json!({
            "type": "heartbeat_ack",
            "abiProfile": ABI_PROFILE_EDGE,
            "serverId": "srv_ext_mcp",
            "nodeId": "1234567890",
        })
        .to_string();
        let ack_dec = handle_inbound_text_frame_with_managers_and_kvm_and_ext_and_mcp(
            &ack_frame,
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
            None,
            None,
            None,
            None,
            None,
            Some(&external_mcp),
        )
        .await;
        assert_eq!(ack_dec, InboundDecision::Continue);
        assert!(session.authenticated && *auth_rx.borrow());

        // 3. Unknown source emits v1 string `error` (never an object)
        let post = handle_inbound_text_frame_with_managers_and_kvm_and_ext_and_mcp(
            &invoke_frame,
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
            None,
            None,
            None,
            None,
            None,
            Some(&external_mcp),
        )
        .await;
        assert_eq!(post, InboundDecision::Continue);
        let reply = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply["type"], crate::external_mcp::EXTERNAL_MCP_RESULT_MSG);
        assert_eq!(reply["correlationId"], "corr_ws_ext_01");
        assert_eq!(reply["ok"], false);
        assert!(reply["error"].as_str().is_some_and(|s| s.starts_with("unknown_source")), "{reply}");

        // 4. On Unix, invoke against a real mock UDS provider right after real heartbeat_ack succeeds!
        #[cfg(unix)]
        {
            use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
            use tokio::net::UnixListener;

            let sock_path = crate::external_mcp::derive_unix_socket_path(&dir, "ws-live-src").unwrap();
            let listener = UnixListener::bind(&sock_path).unwrap();
            let server_task = tokio::spawn(async move {
                loop {
                    let Ok((stream, _)) = listener.accept().await else {
                        break;
                    };
                    tokio::spawn(async move {
                        let (r, mut w) = stream.into_split();
                        let mut br = BufReader::new(r);
                        let mut line = String::new();
                        if br.read_line(&mut line).await.unwrap_or(0) == 0 {
                            return;
                        }
                        let req: Value = serde_json::from_str(&line).unwrap();
                        let id = req["id"].as_str().unwrap_or("");
                        let resp = if req["method"] == "tools/list" {
                            json!({
                                "version": 1, "id": id, "ok": true,
                                "result": {
                                    "tools": [{
                                        "name": "ping_tool",
                                        "description": "Live ping",
                                        "inputSchema": { "type": "object" },
                                        "accessClass": "view"
                                    }]
                                }
                            })
                        } else {
                            json!({
                                "version": 1, "id": id, "ok": true,
                                "result": { "content": [{ "type": "text", "text": "ws-ok" }] }
                            })
                        };
                        let mut bytes = serde_json::to_vec(&resp).unwrap();
                        bytes.push(b'\n');
                        let _ = w.write_all(&bytes).await;
                        let _ = w.flush().await;
                    });
                }
            });
            let desc_path = dir.join("ws-live-src.json");
            std::fs::write(
                &desc_path,
                serde_json::to_vec(&json!({
                    "version": 1,
                    "sourceId": "ws-live-src",
                    "pid": std::process::id(),
                    "groupId": "ws_group",
                    "groupSummary": "WS live test",
                }))
                .unwrap(),
            )
            .unwrap();

            let cat = external_mcp.refresh_and_emit(&out_tx, &auth_rx).await.unwrap();
            assert_eq!(cat["type"], crate::external_mcp::EXTERNAL_MCP_CATALOG_MSG);
            let _ = out_rx.recv().await.unwrap();

            let live_invoke = json!({
                "type": EXTERNAL_MCP_INVOKE_MSG,
                "version": 1,
                "correlationId": "corr_ws_ext_live",
                "sourceId": "ws-live-src",
                "toolName": "ping_tool",
                "arguments": {},
            })
            .to_string();
            let live_dec = handle_inbound_text_frame_with_managers_and_kvm_and_ext_and_mcp(
                &live_invoke,
                &mut session,
                &auth_tx,
                &auth_rx,
                &cred_shared,
                &cfg,
                &exec_worker,
                &file_state,
                &pf_manager,
                &upgrader,
                &bridge,
                &out_tx,
                &shutdown_tx,
                false,
                None,
                None,
                None,
                None,
                None,
                Some(&external_mcp),
            )
            .await;
            assert_eq!(live_dec, InboundDecision::Continue);
            let live_reply = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(live_reply["ok"], true, "{live_reply}");
            assert_eq!(live_reply["correlationId"], "corr_ws_ext_live");
            assert_eq!(live_reply["result"]["content"][0]["text"], "ws-ok");
            server_task.abort();
        }

        // 5. Bad heartbeat_ack revokes authority and cancels external_mcp watcher
        external_mcp
            .on_authenticated(out_tx.clone(), auth_rx.clone(), shutdown_tx.subscribe())
            .await;
        let rev = handle_inbound_text_frame_with_managers_and_kvm_and_ext_and_mcp(
            r#"{"type":"heartbeat_ack","abiProfile":"wrong","serverId":"srv_ext_mcp","nodeId":"1234567890"}"#,
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
            false,
            None,
            None,
            None,
            None,
            None,
            Some(&external_mcp),
        )
        .await;
        assert_eq!(rev, InboundDecision::Reconnect);
        assert!(!*auth_rx.borrow());

        // Capabilities are completely untouched (no MAX_AUTH_CAPABILITIES slot consumed)
        assert!(build_advertised_capabilities(&NoopRemoteDesktopBridge).len() <= MAX_AUTH_CAPABILITIES);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
