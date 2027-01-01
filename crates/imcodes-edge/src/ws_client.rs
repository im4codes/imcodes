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
use crate::live_control_p2p::{LiveControlP2pManager, LIVE_CONTROL_P2P_CAPABILITY, MSG_PREFIX as LIVE_CONTROL_P2P_MSG_PREFIX};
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
        || msg_type.starts_with(LIVE_CONTROL_P2P_MSG_PREFIX)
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
        LIVE_CONTROL_P2P_CAPABILITY.to_string(),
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
        None,
    )
    .await
}

pub(crate) struct SharedRuntimeMedia {
    pub(crate) bridge: Arc<dyn RemoteDesktopBridge>,
    pub(crate) kvm_plugin: Arc<KvmPlugin>,
    pub(crate) computer_use: Arc<ComputerUseManager>,
    pub(crate) edge_ext: Arc<dyn EdgeExtension>,
}

pub(crate) fn build_shared_runtime_media(
    cfg: &EdgeConfig,
    cred_shared: Arc<Mutex<ControlledNodeCredential>>,
    bridge: Arc<dyn RemoteDesktopBridge>,
    linux_a11y_coord: Option<Arc<crate::remote_desktop::linux_desktop::LinuxDesktopA11yCoordination>>,
    edge_ext: Arc<dyn EdgeExtension>,
) -> SharedRuntimeMedia {
    let bridge: Arc<dyn RemoteDesktopBridge> =
        Arc::new(CompositeRemoteDesktopBridge::new(bridge, Arc::clone(&edge_ext)));
    let kvm_plugin = Arc::new(KvmPlugin::from_state_dir(Some(cfg.state_dir.clone())));
    let mut cu_mgr = ComputerUseManager::with_provisioning(cfg.state_dir.clone(), cred_shared)
        .with_remote_desktop_bridge(Arc::clone(&bridge))
        .with_kvm_plugin(Arc::clone(&kvm_plugin));
    if let Some(coord) = linux_a11y_coord {
        cu_mgr = cu_mgr.with_linux_a11y_coordination(coord);
    }
    SharedRuntimeMedia {
        bridge,
        kvm_plugin,
        computer_use: Arc::new(cu_mgr),
        edge_ext,
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_ws_loop_with_shared_media(
    cfg: EdgeConfig,
    cred_shared: Arc<Mutex<ControlledNodeCredential>>,
    shared_media: SharedRuntimeMedia,
    shutdown_rx: watch::Receiver<bool>,
    shutdown_tx: watch::Sender<bool>,
    cred_watch_tx: Option<watch::Sender<ControlledNodeCredential>>,
    ws_state_tx: Option<watch::Sender<String>>,
    server_conn_tx: Option<watch::Sender<Option<ServerConnectionWarning>>>,
    instance_lock: Option<crate::instance_lock::InstanceLockHandle>,
) -> ConnectionExitReason {
    let bridge = Arc::clone(&shared_media.bridge);
    let edge_ext = Arc::clone(&shared_media.edge_ext);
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
        None,
        edge_ext,
        Some(shared_media),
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
    live_control_p2p: &Arc<LiveControlP2pManager>,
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
                            live_control_p2p.set_outbound(out_tx.clone()).await;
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
                        if session_auth.authenticated
                            && *auth_rx.borrow()
                            && txt.contains(LIVE_CONTROL_P2P_MSG_PREFIX)
                        {
                            if let Ok(parsed) = serde_json::from_str::<Value>(&txt) {
                                live_control_p2p.handle_inbound_message(&parsed, out_tx).await;
                            }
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
        None,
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
    shared_media: Option<SharedRuntimeMedia>,
) -> ConnectionExitReason {
    #[allow(deprecated)] // ring avoids aws-lc-rs CMake/NASM build requirements across musl/Windows targets
    let _ = rustls::crypto::ring::default_provider().install_default();

    let media = shared_media.unwrap_or_else(|| {
        build_shared_runtime_media(
            &cfg,
            Arc::clone(&cred_shared),
            bridge,
            linux_a11y_coord,
            Arc::clone(&edge_ext),
        )
    });
    let bridge = media.bridge;
    let kvm_plugin = media.kvm_plugin;
    let computer_use = media.computer_use;

    let initial_cred = cred_shared.lock().await.clone();
    let exec_worker = MachineExecWorker::with_bound_user(initial_cred.bound_user.clone());
    kvm_plugin.probe_if_explicitly_configured().await;
    bridge.attach_kvm_plugin(Arc::clone(&kvm_plugin));
    let external_mcp = Arc::new(ExternalMcpManager::new());
    let live_control_p2p = Arc::new(LiveControlP2pManager::new());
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
                        live_control_p2p.close_all("shutdown").await;
                        return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin)
                            .await;
                    }
                    DialStepOutcome::CredChanged => {
                        let _ = auth_tx.send(false);
                        bridge.on_disconnected();
                        pf_manager.close_all("cred_changed").await;
                        live_control_p2p.close_all("cred_changed").await;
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
                        live_control_p2p.close_all("shutdown").await;
                        return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin)
                            .await;
                    }
                    DialStepOutcome::CredChanged => {
                        let _ = auth_tx.send(false);
                        bridge.on_disconnected();
                        pf_manager.close_all("cred_changed").await;
                        live_control_p2p.close_all("cred_changed").await;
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
                    &live_control_p2p,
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
                        live_control_p2p.close_all("shutdown").await;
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
                    live_control_p2p.close_all("authority_revoked").await;
                    close_all_terminals_checked(&terminal_manager, "authority_revoked").await;
                    terminal_manager.clear_metered_sink();
                } else if authority_revoked {
                    computer_use.cancel_all().await;
                    live_control_p2p.close_all("authority_revoked").await;
                    close_all_terminals_checked(&terminal_manager, "authority_revoked").await;
                    terminal_manager.clear_metered_sink();
                } else {
                    bridge.on_disconnected();
                    live_control_p2p.close_pending("ws_disconnected").await;
                    terminal_manager.detach_transport("ws_disconnected").await;
                }
                exec_worker.cancel_all().await;
                pf_manager.close_all("ws_disconnected").await;
                if *shutdown_rx.borrow() {
                    live_control_p2p.close_all("shutdown").await;
                    return finish_shutdown(&bridge, &exec_worker, &computer_use, &terminal_manager, &upgrader, &kvm_plugin)
                        .await;
                }
                if let Some(exit) = permanent_close {
                    bridge.shutdown();
                    kvm_plugin.shutdown().await;
                    return exit;
                }
                if credential_changed {
                    live_control_p2p.close_all("cred_changed").await;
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
#[path = "tests/ws_client/mod.rs"]
mod tests;
