use crate::config::{EdgeConfig, DAEMON_VERSION};
use crate::enrollment::{
    create_qr_auth_session, is_valid_node_id, persist_credential_and_identity,
    poll_qr_auth_session, ControlledNodeCredential, QR_AUTH_MODE_CLAIM_ONLY,
};
use crate::extension::RemoteDesktopBridge;
#[cfg(not(target_os = "macos"))]
use crate::macos_privacy::is_coding_daemon_command;
use crate::macos_privacy::{
    current_epoch_ms, non_empty_trimmed_env, read_candidate_coding_daemon_pids,
    read_safe_contained_small_utf8_for_owner, MacosLocalPanelExtrasProvider,
};
use crate::remote_desktop::{
    constant_time_eq, is_valid_consent_decision, is_valid_local_password_policy, is_valid_rd_id,
    sanitize_known_consent_error, sanitize_known_local_password_error,
    validate_local_password_secret, LocalPanelConnection, LocalPanelConsentRequest,
    LocalPanelPasswordState, LocalTrafficHistory,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use futures_util::future::BoxFuture;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, VecDeque};
use std::io::{Read, Seek, SeekFrom};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, Mutex};
use tokio::task::JoinHandle;
use tokio::time::{Duration, Instant};

pub const LOCAL_PANEL_HOST: &str = "127.0.0.1";
pub const LOCAL_PANEL_PORT: u16 = 43751;
pub const LOCAL_PANEL_ROOT_PATH: &str = "/";
pub const LOCAL_PANEL_STATE_PATH: &str = "/api/state";
pub const LOCAL_PANEL_DAEMON_LOGS_PATH: &str = "/api/daemon/logs";
pub const LOCAL_PANEL_DAEMON_ACTION_PATH: &str = "/api/daemon/action";
pub const LOCAL_PANEL_ACTION_PATH: &str = "/api/action";
pub const LOCAL_PANEL_OPEN_WINDOW_PATH: &str = "/open-window";
pub const LOCAL_PANEL_OPEN_EXTERNAL_PATH: &str = "/open-external";
pub const LOCAL_PANEL_OPEN_SETTINGS_PATH: &str = "/open-settings";
pub const LOCAL_PANEL_COOKIE_NAME: &str = "aidesk-local-session";
pub const LOCAL_PANEL_CSRF_HEADER: &str = "x-aidesk-csrf";
pub const LOCAL_PANEL_OPEN_WINDOW_HEADER: &str = "x-aidesk-open-window";

pub const MAX_BODY_BYTES: usize = 4096;
pub const MAX_HEADER_BYTES: usize = 16 * 1024;
pub const MAX_PANEL_SESSIONS: usize = 8;
pub const PANEL_SESSION_TTL: Duration = Duration::from_secs(8 * 60 * 60);
pub const OPEN_ANSWER_BUDGET: Duration = Duration::from_millis(8_000);
pub const DAEMON_LOGS_MAX_CHARS: usize = 65_536;
pub const REQUEST_IO_TIMEOUT: Duration = Duration::from_secs(10);

pub const CSP_HEADER_VALUE: &str = "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";

const LOCAL_PANEL_TEMPLATE_HTML: &str = include_str!("local_panel_template.html");
const PLACEHOLDER_PUBLIC_NODE_ID: &str = "__EDGE_PUBLIC_NODE_ID__";
const PLACEHOLDER_MANAGE_URL: &str = "__EDGE_MANAGE_URL__";
const PLACEHOLDER_SHARE_URL: &str = "__EDGE_SHARE_URL__";
const PLACEHOLDER_CSRF: &str = "__EDGE_CSRF__";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExternalTarget {
    Manage,
    Share,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettingsPane {
    ScreenRecording,
    Accessibility,
    FullDiskAccess,
}

#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenError {
    NotImplemented,
    Failed(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalDaemonLogs {
    pub text: String,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServerConnectionWarning {
    pub target: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalPanelState {
    pub public_node_id: String,
    pub paused: bool,
    pub connections: Vec<LocalPanelConnection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub traffic: Option<LocalTrafficHistory>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permissions: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub daemon_full_disk_access: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_connection: Option<ServerConnectionWarning>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub daemon: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_consents: Vec<LocalPanelConsentRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_password: Option<LocalPanelPasswordState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qr_claim: Option<LocalPanelQrClaimState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manage_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_proximity_unlock: Option<crate::local_proximity_unlock::LocalProximityUnlockState>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalPanelQrClaimState {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qr_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qr_size: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qr_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub trait LocalPanelCallbacks: Send + Sync {
    fn public_node_id(&self) -> Option<String>;
    fn server_url(&self) -> String;
    fn status(&self) -> BoxFuture<'_, LocalPanelState>;
    fn set_paused(&self, paused: bool) -> BoxFuture<'_, Result<(), String>>;
    fn stop_all(&self) -> BoxFuture<'_, Result<(), String>>;
    fn disconnect(&self, id: &str) -> BoxFuture<'_, Result<bool, String>>;

    fn open_window(&self) -> BoxFuture<'_, Result<(), OpenError>> {
        Box::pin(async { Err(OpenError::NotImplemented) })
    }

    fn open_external(&self, _target: ExternalTarget) -> BoxFuture<'_, Result<(), OpenError>> {
        Box::pin(async { Err(OpenError::NotImplemented) })
    }

    fn open_settings(&self, _pane: SettingsPane) -> BoxFuture<'_, Result<(), OpenError>> {
        Box::pin(async { Err(OpenError::NotImplemented) })
    }

    fn daemon_logs(&self) -> BoxFuture<'_, Result<LocalDaemonLogs, OpenError>> {
        Box::pin(async { Err(OpenError::NotImplemented) })
    }

    fn daemon_action(
        &self,
        _action: &str,
        _bind_url: Option<&str>,
    ) -> BoxFuture<'_, Result<(), OpenError>> {
        Box::pin(async { Err(OpenError::NotImplemented) })
    }

    fn respond_local_consent(
        &self,
        _approval_id: &str,
        _decision: &str,
    ) -> BoxFuture<'_, Result<bool, String>> {
        Box::pin(async { Err("unsupported_in_edge_build".to_string()) })
    }

    fn set_local_password(
        &self,
        _password: String,
        _policy: String,
    ) -> BoxFuture<'_, Result<LocalPanelPasswordState, String>> {
        Box::pin(async { Err("unsupported_in_edge_build".to_string()) })
    }

    fn clear_local_password(&self) -> BoxFuture<'_, Result<LocalPanelPasswordState, String>> {
        Box::pin(async { Err("unsupported_in_edge_build".to_string()) })
    }

    fn reveal_local_password(&self) -> BoxFuture<'_, Result<(String, Option<u64>), String>> {
        Box::pin(async { Err("unsupported_in_edge_build".to_string()) })
    }

    fn start_qr_claim(&self) -> BoxFuture<'_, Result<LocalPanelQrClaimState, String>> {
        Box::pin(async { Err("unsupported_in_edge_build".to_string()) })
    }

    fn cancel_qr_claim(&self) -> BoxFuture<'_, Result<LocalPanelQrClaimState, String>> {
        Box::pin(async { Err("unsupported_in_edge_build".to_string()) })
    }

    fn open_rebind_portal(&self, _server_url: &str) -> BoxFuture<'_, Result<String, String>> {
        Box::pin(async { Err("unsupported_in_edge_build".to_string()) })
    }

    fn has_active_control(&self) -> BoxFuture<'_, bool> {
        Box::pin(async move { snapshot_has_active_control(&self.status().await) })
    }

    fn local_proximity_unlock_state(
        &self,
    ) -> BoxFuture<'_, Option<crate::local_proximity_unlock::LocalProximityUnlockState>> {
        Box::pin(async { None })
    }

    fn set_local_proximity_unlock(
        &self,
        _enabled: bool,
        _authorization_grant: Option<String>,
    ) -> BoxFuture<'_, Result<crate::local_proximity_unlock::LocalProximityUnlockEnableResult, String>>
    {
        Box::pin(async { Err("unsupported_in_edge_build".to_string()) })
    }

    fn trigger_local_proximity_unlock(
        &self,
        _token: Option<String>,
    ) -> BoxFuture<'_, Result<crate::local_proximity_unlock::LocalProximityUnlockTriggerResult, String>>
    {
        Box::pin(async { Err("unsupported_in_edge_build".to_string()) })
    }
}

#[derive(Debug, Clone)]
struct EdgeQrClaimRuntime {
    status: String,
    session_id: Option<String>,
    qr_url: Option<String>,
    qr_size: Option<usize>,
    qr_path: Option<String>,
    expires_at: Option<u64>,
    error: Option<String>,
}

impl Default for EdgeQrClaimRuntime {
    fn default() -> Self {
        Self {
            status: "idle".to_string(),
            session_id: None,
            qr_url: None,
            qr_size: None,
            qr_path: None,
            expires_at: None,
            error: None,
        }
    }
}

impl EdgeQrClaimRuntime {
    fn to_public(&self) -> LocalPanelQrClaimState {
        LocalPanelQrClaimState {
            status: self.status.clone(),
            qr_url: self.qr_url.clone(),
            qr_size: self.qr_size,
            qr_path: self.qr_path.clone(),
            expires_at: self.expires_at,
            error: self.error.clone(),
        }
    }
}

const MAX_SERVER_JSON_BYTES: u64 = 64 * 1024;
const MAX_DAEMON_RUNTIME_JSON_BYTES: u64 = 512 * 1024;
const MAX_PACKAGE_JSON_BYTES: u64 = 128 * 1024;
const CODING_DAEMON_CACHE_TTL_MS: u64 = 3_000;
const CODING_DAEMON_INSPECT_BUDGET: Duration = Duration::from_millis(800);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DaemonPidVerifyOutcome {
    Running,
    NotRunning,
    Unknown,
}

#[derive(Debug, Clone)]
pub(crate) struct CodingDaemonInspectContext {
    pub user_state_dir: Option<PathBuf>,
    pub user_name: Option<String>,
    pub expected_uid: Option<u32>,
    pub user_home: Option<PathBuf>,
    pub bundle_dirs: Option<Vec<PathBuf>>,
    pub cli_candidates: Option<Vec<PathBuf>>,
    pub self_pid: u32,
}

#[derive(Debug, Clone)]
struct DiscoveredDaemonRuntime {
    source: &'static str,
    version: Option<String>,
}

fn sanitize_daemon_version(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() || trimmed.len() > 64 || trimmed.chars().any(|c| c.is_control()) {
        return None;
    }
    Some(trimmed.to_string())
}

fn read_json_version_field(
    dir: &Path,
    file_name: &str,
    accept_package_version: bool,
    require_imcodes_name: bool,
) -> Option<String> {
    let raw = read_safe_contained_small_utf8_for_owner(dir, file_name, None, MAX_PACKAGE_JSON_BYTES)?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    if require_imcodes_name && val.get("name").and_then(|v| v.as_str()) != Some("imcodes") {
        return None;
    }
    let raw_ver = if accept_package_version {
        val.get("packageVersion")
            .or_else(|| val.get("version"))
            .and_then(|v| v.as_str())
    } else {
        val.get("version").and_then(|v| v.as_str())
    };
    sanitize_daemon_version(raw_ver)
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn read_manifest_version(resolved_bundle_dir: &Path) -> Option<String> {
    let mut dirs: Vec<&Path> = vec![resolved_bundle_dir];
    if let Some(parent) = resolved_bundle_dir.parent() {
        dirs.push(parent);
        if let Some(grand) = parent.parent() {
            dirs.push(grand);
        }
    }
    for dir in dirs {
        if let Some(ver) =
            read_json_version_field(dir, "daemon-runtime.manifest.json", true, false)
        {
            return Some(ver);
        }
    }
    None
}

fn find_imcodes_version_from_path(entry_path: &Path) -> Option<String> {
    let resolved = std::fs::canonicalize(entry_path).ok()?;
    let mut dir = if std::fs::metadata(&resolved).map(|m| m.is_dir()).unwrap_or(false) {
        resolved
    } else {
        resolved.parent()?.to_path_buf()
    };
    for _ in 0..4 {
        if let Some(ver) = read_json_version_field(&dir, "package.json", false, true) {
            return Some(ver);
        }
        for nm_rel in [
            dir.join("lib").join("node_modules").join("imcodes"),
            dir.join("node_modules").join("imcodes"),
        ] {
            if let Ok(resolved_nm) = std::fs::canonicalize(&nm_rel) {
                if std::fs::metadata(&resolved_nm)
                    .map(|m| m.is_dir())
                    .unwrap_or(false)
                {
                    if let Some(ver) =
                        read_json_version_field(&resolved_nm, "package.json", false, true)
                    {
                        return Some(ver);
                    }
                }
            }
        }
        let Some(parent) = dir.parent() else {
            break;
        };
        dir = parent.to_path_buf();
    }
    None
}

fn parse_valid_http_host_origin(raw_url: &str) -> Option<(String, String)> {
    let parsed = url::Url::parse(raw_url.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }
    let host_name = parsed.host_str()?;
    let host = match parsed.port() {
        Some(port) => format!("{host_name}:{port}"),
        None => host_name.to_string(),
    };
    let origin = parsed.origin().ascii_serialization();
    Some((host, origin))
}

fn read_daemon_server_credentials(
    state_dir: &Path,
    expected_uid: Option<u32>,
) -> Option<(String, String)> {
    let raw = read_safe_contained_small_utf8_for_owner(
        state_dir,
        "server.json",
        expected_uid,
        MAX_SERVER_JSON_BYTES,
    )?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let server_id = val
        .get("serverId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let _ = server_id;
    let worker_url = val
        .get("workerUrl")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    parse_valid_http_host_origin(worker_url)
}

#[derive(Debug, Default)]
struct ParsedDaemonRuntimeSnapshot {
    version: Option<String>,
    connection_state: Option<String>,
    last_error: Option<String>,
}

fn read_daemon_runtime_snapshot(
    state_dir: &Path,
    expected_uid: Option<u32>,
) -> ParsedDaemonRuntimeSnapshot {
    let Some(raw) = read_safe_contained_small_utf8_for_owner(
        state_dir,
        crate::macos_privacy::MACOS_DAEMON_RUNTIME_FILE,
        expected_uid,
        MAX_DAEMON_RUNTIME_JSON_BYTES,
    ) else {
        return ParsedDaemonRuntimeSnapshot::default();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return ParsedDaemonRuntimeSnapshot::default();
    };
    let version = sanitize_daemon_version(val.get("version").and_then(|v| v.as_str()));
    let link = val.get("serverLink").and_then(|v| v.as_object());
    let connection_state = link
        .and_then(|m| m.get("state"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| matches!(*s, "connected" | "connecting" | "disconnected"))
        .map(str::to_string);
    let last_error = link
        .and_then(|m| m.get("lastError"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| redact_remote_desktop_local_secrets(s, false));
    ParsedDaemonRuntimeSnapshot {
        version,
        connection_state,
        last_error,
    }
}

fn discover_coding_daemon_runtime(ctx: &CodingDaemonInspectContext) -> Option<DiscoveredDaemonRuntime> {
    let mut bundle_roots: Vec<PathBuf> = Vec::new();
    if let Some(ref explicit) = ctx.bundle_dirs {
        bundle_roots.extend(explicit.iter().cloned());
    } else {
        if let Some(dir) = non_empty_trimmed_env("IMCODES_DAEMON_RUNTIME_DIR") {
            bundle_roots.push(PathBuf::from(dir));
        }
        if let Some(ref state_dir) = ctx.user_state_dir {
            bundle_roots.push(state_dir.join("daemon-runtime"));
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(exe_dir) = exe.parent() {
                bundle_roots.push(exe_dir.join("daemon-runtime"));
                if let Some(parent) = exe_dir.parent() {
                    bundle_roots.push(parent.join("daemon-runtime"));
                    if let Some(grand) = parent.parent() {
                        bundle_roots.push(grand.join("daemon-runtime"));
                    }
                }
            }
        }
        #[cfg(target_os = "macos")]
        bundle_roots.push(PathBuf::from("/Library/Application Support/imcodes/daemon-runtime"));
        #[cfg(target_os = "linux")]
        bundle_roots.push(PathBuf::from("/opt/imcodes/daemon-runtime"));
        #[cfg(target_os = "windows")]
        {
            let pf = non_empty_trimmed_env("ProgramFiles")
                .unwrap_or_else(|| r"C:\Program Files".to_string());
            bundle_roots.push(PathBuf::from(pf).join("IM.codes").join("daemon-runtime"));
        }
    }

    for root in bundle_roots {
        for candidate in [root.join("current"), root] {
            let Ok(resolved_candidate) = std::fs::canonicalize(&candidate) else {
                continue;
            };
            if !std::fs::metadata(&resolved_candidate)
                .map(|m| m.is_dir())
                .unwrap_or(false)
            {
                continue;
            }
            let node_bin = if cfg!(target_os = "windows") {
                resolved_candidate.join("node.exe")
            } else {
                resolved_candidate.join("bin").join("node")
            };
            let pkg_dir = resolved_candidate.join("package");
            let entry = pkg_dir.join("dist").join("src").join("index.js");
            if is_executable_file(&node_bin)
                && std::fs::metadata(&entry)
                    .map(|m| m.is_file())
                    .unwrap_or(false)
            {
                let version = read_json_version_field(&pkg_dir, "package.json", false, false)
                    .or_else(|| read_manifest_version(&resolved_candidate));
                return Some(DiscoveredDaemonRuntime {
                    source: "bundle",
                    version,
                });
            }
        }
    }

    let mut cli_paths: Vec<PathBuf> = Vec::new();
    if let Some(ref explicit) = ctx.cli_candidates {
        cli_paths.extend(explicit.iter().cloned());
    } else {
        if let Some(ref home) = ctx.user_home {
            #[cfg(not(target_os = "windows"))]
            {
                cli_paths.push(home.join(".local").join("bin").join("imcodes"));
                cli_paths.push(home.join(".npm-global").join("bin").join("imcodes"));
                cli_paths.push(home.join("bin").join("imcodes"));
                let nvm_dir = home.join(".nvm").join("versions").join("node");
                if let Ok(entries) = std::fs::read_dir(&nvm_dir) {
                    let mut versions: Vec<String> = entries
                        .flatten()
                        .take(64)
                        .filter_map(|e| e.file_name().into_string().ok())
                        .collect();
                    versions.sort();
                    versions.reverse();
                    for ver in versions {
                        cli_paths.push(nvm_dir.join(ver).join("bin").join("imcodes"));
                    }
                }
            }
            #[cfg(target_os = "windows")]
            {
                let roaming = home.join("AppData").join("Roaming").join("npm");
                cli_paths.push(roaming.join("imcodes.exe"));
                cli_paths.push(roaming.join("imcodes.cmd"));
            }
        }
        #[cfg(target_os = "macos")]
        cli_paths.push(PathBuf::from("/opt/homebrew/bin/imcodes"));
        #[cfg(not(target_os = "windows"))]
        {
            cli_paths.push(PathBuf::from("/usr/local/bin/imcodes"));
            cli_paths.push(PathBuf::from("/usr/bin/imcodes"));
        }
    }

    for cli in cli_paths {
        if is_executable_file(&cli) {
            let version = find_imcodes_version_from_path(&cli);
            return Some(DiscoveredDaemonRuntime {
                source: "cli",
                version,
            });
        }
    }

    None
}

#[cfg(target_os = "linux")]
fn is_coding_daemon_pid_on_linux(pid: u32, expected_uid: Option<u32>) -> DaemonPidVerifyOutcome {
    use std::os::unix::fs::MetadataExt;
    if pid == 0 || pid == std::process::id() || !crate::macos_privacy::is_pid_alive(pid) {
        return DaemonPidVerifyOutcome::NotRunning;
    }
    let proc_dir = PathBuf::from(format!("/proc/{pid}"));
    let Ok(meta) = std::fs::symlink_metadata(&proc_dir) else {
        return DaemonPidVerifyOutcome::NotRunning;
    };
    if let Some(uid) = expected_uid {
        if meta.uid() != uid {
            return DaemonPidVerifyOutcome::NotRunning;
        }
    }
    let Ok(raw_cmd) = std::fs::read(proc_dir.join("cmdline")) else {
        return DaemonPidVerifyOutcome::Unknown;
    };
    let cmd = String::from_utf8_lossy(&raw_cmd).replace('\0', " ");
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return DaemonPidVerifyOutcome::Unknown;
    }
    if is_coding_daemon_command(trimmed) {
        DaemonPidVerifyOutcome::Running
    } else {
        DaemonPidVerifyOutcome::NotRunning
    }
}

#[cfg(target_os = "windows")]
async fn verify_coding_daemon_pid_on_windows(pid: u32) -> DaemonPidVerifyOutcome {
    if pid == 0 || pid == std::process::id() {
        return DaemonPidVerifyOutcome::NotRunning;
    }
    let ps_script = format!(
        "$p = Get-CimInstance Win32_Process -Filter 'ProcessId={pid}' -ErrorAction SilentlyContinue; \
         if (-not $p) {{ exit 0 }}; \
         Write-Output ($p.CommandLine -as [string])"
    );
    let mut cmd = tokio::process::Command::new("powershell");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        &ps_script,
    ])
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::piped())
    .stderr(std::process::Stdio::null())
    .kill_on_drop(true);
    let Ok(Ok(output)) = tokio::time::timeout(Duration::from_secs(2), cmd.output()).await else {
        return DaemonPidVerifyOutcome::Unknown;
    };
    if !output.status.success() {
        return DaemonPidVerifyOutcome::Unknown;
    }
    let line = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if line.is_empty() {
        return DaemonPidVerifyOutcome::NotRunning;
    }
    let norm = line.replace('\\', "/");
    if is_coding_daemon_command(&norm) {
        DaemonPidVerifyOutcome::Running
    } else {
        DaemonPidVerifyOutcome::NotRunning
    }
}

async fn verify_coding_daemon_pid_live(pid: u32, expected_uid: Option<u32>) -> DaemonPidVerifyOutcome {
    if pid == 0 || pid == std::process::id() {
        return DaemonPidVerifyOutcome::NotRunning;
    }
    #[cfg(target_os = "macos")]
    {
        if !crate::macos_privacy::is_pid_alive(pid) {
            return DaemonPidVerifyOutcome::NotRunning;
        }
        let Some(uid) = expected_uid else {
            return DaemonPidVerifyOutcome::Unknown;
        };
        if crate::macos_privacy::verify_coding_daemon_pid_on_macos(pid, uid).await {
            DaemonPidVerifyOutcome::Running
        } else {
            DaemonPidVerifyOutcome::NotRunning
        }
    }
    #[cfg(target_os = "linux")]
    {
        is_coding_daemon_pid_on_linux(pid, expected_uid)
    }
    #[cfg(target_os = "windows")]
    {
        let _ = expected_uid;
        verify_coding_daemon_pid_on_windows(pid).await
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = expected_uid;
        DaemonPidVerifyOutcome::Unknown
    }
}

pub(crate) async fn inspect_coding_daemon_status_with<FVerify, FutVerify>(
    ctx: CodingDaemonInspectContext,
    verify_pid: FVerify,
) -> Value
where
    FVerify: Fn(u32, Option<u32>) -> FutVerify,
    FutVerify: std::future::Future<Output = DaemonPidVerifyOutcome>,
{
    let Some(ref state_dir) = ctx.user_state_dir else {
        return json!({
            "available": false,
            "installed": false,
            "bound": false,
            "running": false,
            "connectionState": "unknown",
            "autostart": "unavailable",
            "runtimeSource": "none",
            "reason": "no_active_user",
            "canControl": false,
            "canBind": false,
            "canViewLogs": false,
        });
    };

    let server_creds = read_daemon_server_credentials(state_dir, ctx.expected_uid);
    let bound = server_creds.is_some();
    let runtime_snap = read_daemon_runtime_snapshot(state_dir, ctx.expected_uid);
    let candidate_pids = read_candidate_coding_daemon_pids(state_dir, ctx.expected_uid);

    let mut verified_pid: Option<u32> = None;
    let mut saw_unknown = false;
    for pid in candidate_pids {
        if pid == 0 || pid == ctx.self_pid {
            continue;
        }
        match verify_pid(pid, ctx.expected_uid).await {
            DaemonPidVerifyOutcome::Running => {
                verified_pid = Some(pid);
                break;
            }
            DaemonPidVerifyOutcome::Unknown => {
                saw_unknown = true;
            }
            DaemonPidVerifyOutcome::NotRunning => {}
        }
    }

    let running = verified_pid.is_some();
    let discovered = discover_coding_daemon_runtime(&ctx);
    let installed = discovered.is_some() || running;
    let runtime_source = discovered
        .as_ref()
        .map(|d| d.source)
        .unwrap_or(if running { "cli" } else { "none" });
    let version = if installed {
        discovered
            .and_then(|d| d.version)
            .or(runtime_snap.version)
    } else {
        None
    };

    let connection_state = if running {
        runtime_snap
            .connection_state
            .as_deref()
            .unwrap_or("unknown")
    } else if saw_unknown {
        "unknown"
    } else {
        "disconnected"
    };

    let mut daemon = json!({
        "available": installed && bound,
        "installed": installed,
        "bound": bound,
        "running": running,
        "connectionState": connection_state,
        "autostart": "unavailable",
        "runtimeSource": runtime_source,
        "canControl": false,
        "canBind": false,
        "canViewLogs": true,
    });
    if let Value::Object(ref mut map) = daemon {
        if let Some(pid) = verified_pid {
            map.insert("pid".into(), Value::Number(pid.into()));
        }
        if let Some(ver) = version {
            map.insert("version".into(), Value::String(ver));
        }
        if let Some((host, origin)) = server_creds {
            map.insert("serverHost".into(), Value::String(host));
            map.insert("serverOrigin".into(), Value::String(origin));
        }
        if let Some(user_name) = ctx.user_name.filter(|s| !s.trim().is_empty()) {
            map.insert("userName".into(), Value::String(user_name));
        }
        if let Some(err) = runtime_snap.last_error {
            map.insert("lastError".into(), Value::String(err));
        }
        if !installed {
            map.insert("reason".into(), Value::String("not_installed".into()));
        } else if !bound {
            map.insert("reason".into(), Value::String("not_bound".into()));
        }
    }
    daemon
}

type CodingDaemonProbeFn = Arc<dyn Fn() -> BoxFuture<'static, Value> + Send + Sync>;

struct CachedCodingDaemonState {
    checked_at_ms: Option<u64>,
    value: Value,
}

pub struct CodingDaemonStatusProvider {
    state: Arc<Mutex<CachedCodingDaemonState>>,
    probe_fn: CodingDaemonProbeFn,
}

impl CodingDaemonStatusProvider {
    pub fn production(edge_state_dir: PathBuf) -> Self {
        Self::with_probe(Arc::new(move || {
            let edge_state_dir = edge_state_dir.clone();
            Box::pin(async move {
                let ctx = resolve_production_coding_daemon_context(&edge_state_dir).await;
                inspect_coding_daemon_status_with(ctx, verify_coding_daemon_pid_live).await
            })
        }))
    }

    pub fn with_probe(probe_fn: CodingDaemonProbeFn) -> Self {
        Self {
            state: Arc::new(Mutex::new(CachedCodingDaemonState {
                checked_at_ms: None,
                value: json!({
                    "available": false,
                    "installed": false,
                    "bound": false,
                    "running": false,
                    "connectionState": "unknown",
                    "autostart": "unavailable",
                    "runtimeSource": "none",
                    "canControl": false,
                    "canBind": false,
                    "canViewLogs": true,
                }),
            })),
            probe_fn,
        }
    }

    pub async fn status(&self) -> Value {
        let now = current_epoch_ms();
        {
            let guard = self.state.lock().await;
            if let Some(checked) = guard.checked_at_ms {
                if now.saturating_sub(checked) < CODING_DAEMON_CACHE_TTL_MS {
                    return guard.value.clone();
                }
            }
        }
        let fresh = tokio::time::timeout(CODING_DAEMON_INSPECT_BUDGET, (self.probe_fn)()).await;
        let mut guard = self.state.lock().await;
        if let Ok(val) = fresh {
            guard.value = val;
            guard.checked_at_ms = Some(current_epoch_ms());
        } else if guard.checked_at_ms.is_none() {
            guard.checked_at_ms = Some(current_epoch_ms());
        }
        guard.value.clone()
    }
}

async fn resolve_production_coding_daemon_context(
    _edge_state_dir: &Path,
) -> CodingDaemonInspectContext {
    let imcodes_home = non_empty_trimmed_env(crate::macos_privacy::IMCODES_HOME_ENV);
    #[cfg(target_os = "macos")]
    {
        if let Some(raw) = imcodes_home {
            let state_dir = PathBuf::from(&raw);
            let user_home = state_dir.parent().map(Path::to_path_buf);
            return CodingDaemonInspectContext {
                user_state_dir: Some(state_dir),
                user_name: non_empty_trimmed_env("USER"),
                expected_uid: Some(unsafe { libc::geteuid() }),
                user_home,
                bundle_dirs: None,
                cli_candidates: None,
                self_pid: std::process::id(),
            };
        }
        let Some(user) = crate::macos_privacy::resolve_probe_console_user_session().await else {
            return CodingDaemonInspectContext {
                user_state_dir: None,
                user_name: None,
                expected_uid: None,
                user_home: None,
                bundle_dirs: None,
                cli_candidates: None,
                self_pid: std::process::id(),
            };
        };
        let proc_home = non_empty_trimmed_env("HOME").map(PathBuf::from);
        let state_dir = crate::macos_privacy::resolve_macos_state_dir_for_home(
            Path::new(&user.home),
            None,
            proc_home.as_deref(),
        );
        CodingDaemonInspectContext {
            user_state_dir: Some(state_dir),
            user_name: Some(user.name),
            expected_uid: Some(user.uid),
            user_home: Some(PathBuf::from(user.home)),
            bundle_dirs: None,
            cli_candidates: None,
            self_pid: std::process::id(),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let user_state_dir = imcodes_home
            .map(PathBuf::from)
            .unwrap_or_else(|| _edge_state_dir.to_path_buf());
        let user_home = non_empty_trimmed_env("HOME")
            .or_else(|| non_empty_trimmed_env("USERPROFILE"))
            .map(PathBuf::from)
            .or_else(|| user_state_dir.parent().map(Path::to_path_buf));
        let user_name = non_empty_trimmed_env("USER").or_else(|| non_empty_trimmed_env("USERNAME"));
        #[cfg(unix)]
        let expected_uid = Some(unsafe { libc::geteuid() });
        #[cfg(not(unix))]
        let expected_uid = None;
        CodingDaemonInspectContext {
            user_state_dir: Some(user_state_dir),
            user_name,
            expected_uid,
            user_home,
            bundle_dirs: None,
            cli_candidates: None,
            self_pid: std::process::id(),
        }
    }
}

#[derive(Clone)]
struct EdgeCredSync {
    cfg: EdgeConfig,
    cred_shared: Arc<Mutex<ControlledNodeCredential>>,
    cred_watch_tx: watch::Sender<ControlledNodeCredential>,
}

pub struct EdgeLocalPanelCallbacks {
    state_dir: PathBuf,
    cred_rx: watch::Receiver<ControlledNodeCredential>,
    bridge: Arc<dyn RemoteDesktopBridge>,
    ws_state_rx: watch::Receiver<String>,
    server_conn_rx: Option<watch::Receiver<Option<ServerConnectionWarning>>>,
    qr_claim: Arc<Mutex<EdgeQrClaimRuntime>>,
    cred_sync: Option<EdgeCredSync>,
    qr_poll_interval: Duration,
    macos_extras: Arc<MacosLocalPanelExtrasProvider>,
    coding_daemon: Arc<CodingDaemonStatusProvider>,
    proximity_unlock: Option<Arc<crate::local_proximity_unlock::LocalProximityUnlockService>>,
    #[cfg(test)]
    open_rebind_portal_hook: Option<
        Arc<dyn Fn(String) -> BoxFuture<'static, Result<(), String>> + Send + Sync>,
    >,
}

impl EdgeLocalPanelCallbacks {
    pub fn new(
        state_dir: PathBuf,
        cred_rx: watch::Receiver<ControlledNodeCredential>,
        bridge: Arc<dyn RemoteDesktopBridge>,
        ws_state_rx: watch::Receiver<String>,
    ) -> Self {
        let coding_daemon = Arc::new(CodingDaemonStatusProvider::production(state_dir.clone()));
        Self {
            state_dir,
            cred_rx,
            bridge,
            ws_state_rx,
            server_conn_rx: None,
            qr_claim: Arc::new(Mutex::new(EdgeQrClaimRuntime::default())),
            cred_sync: None,
            qr_poll_interval: Duration::from_secs(2),
            macos_extras: Arc::new(MacosLocalPanelExtrasProvider::production()),
            coding_daemon,
            proximity_unlock: None,
            #[cfg(test)]
            open_rebind_portal_hook: None,
        }
    }

    pub fn with_server_connection_rx(
        mut self,
        server_conn_rx: watch::Receiver<Option<ServerConnectionWarning>>,
    ) -> Self {
        self.server_conn_rx = Some(server_conn_rx);
        self
    }

    #[cfg(test)]
    pub fn with_macos_extras_provider(
        mut self,
        provider: Arc<MacosLocalPanelExtrasProvider>,
    ) -> Self {
        self.macos_extras = provider;
        self
    }

    #[cfg(test)]
    pub fn with_coding_daemon_provider(
        mut self,
        provider: Arc<CodingDaemonStatusProvider>,
    ) -> Self {
        self.coding_daemon = provider;
        self
    }

    pub fn with_cred_sync(
        mut self,
        cfg: EdgeConfig,
        cred_shared: Arc<Mutex<ControlledNodeCredential>>,
        cred_watch_tx: watch::Sender<ControlledNodeCredential>,
    ) -> Self {
        self.cred_sync = Some(EdgeCredSync {
            cfg,
            cred_shared,
            cred_watch_tx,
        });
        self
    }

    #[cfg(test)]
    pub fn with_qr_poll_interval(mut self, interval: Duration) -> Self {
        self.qr_poll_interval = interval;
        self
    }

    pub fn with_computer_use(
        mut self,
        computer_use: Arc<crate::computer_use::ComputerUseManager>,
    ) -> Self {
        let bridge = Arc::clone(&self.bridge);
        let probe: crate::local_proximity_unlock::RemoteControlActiveProbe = Arc::new(move || {
            let bridge = Arc::clone(&bridge);
            Box::pin(async move {
                let snap = bridge.local_status_snapshot().await;
                snap.connections.iter().any(|c| c.mode == "control")
                    || snap
                        .local_password
                        .as_ref()
                        .is_some_and(|lp| lp.remote_control_locked)
            })
        });
        let bridge_for_commit = Arc::clone(&self.bridge);
        self.proximity_unlock = Some(Arc::new(
            crate::local_proximity_unlock::LocalProximityUnlockService::new(
                self.state_dir.clone(),
                computer_use,
            )
            .with_remote_control_probe(probe)
            .with_remote_desktop_bridge(bridge_for_commit),
        ));
        self
    }

    #[cfg(test)]
    pub fn with_proximity_unlock_service(
        mut self,
        service: Arc<crate::local_proximity_unlock::LocalProximityUnlockService>,
    ) -> Self {
        self.proximity_unlock = Some(service);
        self
    }

    #[cfg(test)]
    pub fn with_open_rebind_portal_hook<F>(mut self, hook: F) -> Self
    where
        F: Fn(String) -> BoxFuture<'static, Result<(), String>> + Send + Sync + 'static,
    {
        self.open_rebind_portal_hook = Some(Arc::new(hook));
        self
    }
}

impl LocalPanelCallbacks for EdgeLocalPanelCallbacks {
    fn public_node_id(&self) -> Option<String> {
        self.cred_rx
            .borrow()
            .node_id
            .as_deref()
            .filter(|id| is_valid_node_id(id))
            .map(str::to_string)
    }

    fn server_url(&self) -> String {
        self.cred_rx.borrow().server_url.clone()
    }

    fn status(&self) -> BoxFuture<'_, LocalPanelState> {
        let cred = self.cred_rx.borrow().clone();
        let public_node_id = cred
            .node_id
            .as_deref()
            .filter(|id| is_valid_node_id(id))
            .unwrap_or("")
            .to_string();
        let _ws_conn_state = self.ws_state_rx.borrow();
        let server_connection = self
            .server_conn_rx
            .as_ref()
            .and_then(|rx| rx.borrow().clone());
        let bridge = Arc::clone(&self.bridge);
        let qr_claim = Arc::clone(&self.qr_claim);
        let macos_extras = Arc::clone(&self.macos_extras);
        let coding_daemon = Arc::clone(&self.coding_daemon);
        let proximity_unlock = self.proximity_unlock.clone();
        Box::pin(async move {
            bridge.record_local_ui_poll();
            let extras = macos_extras.snapshot_and_maybe_refresh();
            let snap = bridge.local_status_snapshot().await;
            let daemon = coding_daemon.status().await;
            let claim_state = Some(cred.normalized_claim_state().to_string());
            let server_url = Some(cred.server_url.clone());
            let manage_url = Some(remote_desktop_management_url(
                &cred.server_url,
                &public_node_id,
                "manage",
            ))
            .filter(|s| !s.is_empty());
            let share_url = Some(remote_desktop_management_url(
                &cred.server_url,
                &public_node_id,
                "share",
            ))
            .filter(|s| !s.is_empty());
            let qr_claim_state = {
                let mut guard = qr_claim.lock().await;
                if !cred.is_unclaimed() {
                    if guard.status == "pending" {
                        guard.status = "confirmed".to_string();
                    }
                    guard.session_id = None;
                    guard.qr_url = None;
                    guard.qr_size = None;
                    guard.qr_path = None;
                    guard.expires_at = None;
                    guard.error = None;
                    if guard.status == "confirmed" {
                        Some(guard.to_public())
                    } else {
                        None
                    }
                } else if !snap.connections.is_empty() || guard.status == "idle" {
                    None
                } else {
                    Some(guard.to_public())
                }
            };
            let local_proximity_unlock = proximity_unlock.map(|svc| svc.snapshot());
            LocalPanelState {
                public_node_id,
                paused: snap.paused,
                connections: snap.connections,
                traffic: Some(snap.traffic),
                device_name: detect_device_name(),
                version: Some(DAEMON_VERSION.to_string()),
                permissions: extras.permissions,
                daemon_full_disk_access: extras.daemon_full_disk_access,
                server_connection,
                daemon: Some(daemon),
                pending_consents: snap.pending_consents,
                local_password: snap.local_password,
                claim_state,
                qr_claim: qr_claim_state,
                server_url,
                manage_url,
                share_url,
                local_proximity_unlock,
            }
        })
    }

    fn set_paused(&self, paused: bool) -> BoxFuture<'_, Result<(), String>> {
        let bridge = Arc::clone(&self.bridge);
        Box::pin(async move { bridge.set_local_access_paused(paused).await })
    }

    fn stop_all(&self) -> BoxFuture<'_, Result<(), String>> {
        let bridge = Arc::clone(&self.bridge);
        Box::pin(async move { bridge.stop_all_local_sessions().await })
    }

    fn disconnect(&self, id: &str) -> BoxFuture<'_, Result<bool, String>> {
        let bridge = Arc::clone(&self.bridge);
        let id = id.to_string();
        Box::pin(async move { bridge.disconnect_local_session(&id).await })
    }

    fn respond_local_consent(
        &self,
        approval_id: &str,
        decision: &str,
    ) -> BoxFuture<'_, Result<bool, String>> {
        let bridge = Arc::clone(&self.bridge);
        let approval_id = approval_id.to_string();
        let decision = decision.to_string();
        Box::pin(async move { bridge.respond_local_consent(&approval_id, &decision).await })
    }

    fn set_local_password(
        &self,
        password: String,
        policy: String,
    ) -> BoxFuture<'_, Result<LocalPanelPasswordState, String>> {
        let bridge = Arc::clone(&self.bridge);
        Box::pin(async move { bridge.set_local_password(password, policy).await })
    }

    fn clear_local_password(&self) -> BoxFuture<'_, Result<LocalPanelPasswordState, String>> {
        let bridge = Arc::clone(&self.bridge);
        Box::pin(async move { bridge.clear_local_password().await })
    }

    fn reveal_local_password(&self) -> BoxFuture<'_, Result<(String, Option<u64>), String>> {
        let bridge = Arc::clone(&self.bridge);
        Box::pin(async move { bridge.reveal_local_password().await })
    }

    fn daemon_logs(&self) -> BoxFuture<'_, Result<LocalDaemonLogs, OpenError>> {
        let state_dir = self.state_dir.clone();
        Box::pin(async move { read_bounded_tail_log(&state_dir) })
    }

    fn open_window(&self) -> BoxFuture<'_, Result<(), OpenError>> {
        let state_dir = self.state_dir.clone();
        Box::pin(async move {
            crate::local_panel_window::open_local_panel_window_for_server(&state_dir)
                .await
                .map(|_| ())
                .map_err(OpenError::Failed)
        })
    }

    fn start_qr_claim(&self) -> BoxFuture<'_, Result<LocalPanelQrClaimState, String>> {
        let cred = self.cred_rx.borrow().clone();
        let bridge = Arc::clone(&self.bridge);
        let qr_claim = Arc::clone(&self.qr_claim);
        let mut cred_rx = self.cred_rx.clone();
        let cred_sync = self.cred_sync.clone();
        let poll_interval = self.qr_poll_interval;
        Box::pin(async move {
            if !cred.is_unclaimed() {
                let mut guard = qr_claim.lock().await;
                *guard = EdgeQrClaimRuntime {
                    status: "confirmed".to_string(),
                    ..EdgeQrClaimRuntime::default()
                };
                return Err("already_claimed".to_string());
            }
            if !bridge.local_status_snapshot().await.connections.is_empty() {
                return Err("qr_claim_blocked_during_remote_session".to_string());
            }

            let created = create_qr_auth_session(&cred, QR_AUTH_MODE_CLAIM_ONLY)
                .await
                .map_err(|e| sanitize_known_qr_claim_error(&e).to_string())?;
            let svg = crate::qr::encode_qr_svg_geometry(&created.qr_url, 2)
                .map_err(|_| "qr_encode_failed".to_string())?;

            let public = {
                let mut guard = qr_claim.lock().await;
                *guard = EdgeQrClaimRuntime {
                    status: "pending".to_string(),
                    session_id: Some(created.session_id.clone()),
                    qr_url: Some(created.qr_url.clone()),
                    qr_size: Some(svg.view_box_size),
                    qr_path: Some(svg.path.clone()),
                    expires_at: Some(created.expires_at),
                    error: None,
                };
                guard.to_public()
            };

            let qr_claim_weak = Arc::downgrade(&qr_claim);
            let session_id = created.session_id;
            let poll_secret = created.poll_secret;
            let server_url = cred.server_url.clone();
            let expected_server_id = cred.server_id.clone();
            let expected_node_id = cred.node_id.clone();
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        changed = cred_rx.changed() => {
                            if changed.is_err() {
                                break;
                            }
                            if !cred_rx.borrow().is_unclaimed() {
                                if let Some(lock) = qr_claim_weak.upgrade() {
                                    let mut guard = lock.lock().await;
                                    if guard.session_id.as_deref() == Some(session_id.as_str()) {
                                        guard.status = "confirmed".to_string();
                                        guard.session_id = None;
                                        guard.qr_url = None;
                                        guard.qr_size = None;
                                        guard.qr_path = None;
                                        guard.expires_at = None;
                                        guard.error = None;
                                    }
                                }
                                break;
                            }
                        }
                        _ = tokio::time::sleep(poll_interval) => {}
                    }

                    let Some(lock) = qr_claim_weak.upgrade() else {
                        break;
                    };
                    let still_active = {
                        let guard = lock.lock().await;
                        guard.status == "pending"
                            && guard.session_id.as_deref() == Some(session_id.as_str())
                    };
                    if !still_active {
                        break;
                    }

                    match poll_qr_auth_session(&server_url, &session_id, &poll_secret).await {
                        Ok(poll) => match poll.status.as_str() {
                            "pending" => continue,
                            "confirmed" => {
                                let mut disk_changed = false;
                                if let Some(ref sync) = cred_sync {
                                    match crate::enrollment::update_claimed_credential_under_lock(
                                        &sync.cfg,
                                        &expected_server_id,
                                        expected_node_id.as_deref(),
                                        "claimed",
                                        None,
                                    )
                                    .await
                                    {
                                        Ok(disk_cred) => {
                                            let updated = {
                                                let mut cguard = sync.cred_shared.lock().await;
                                                if cguard.server_id == expected_server_id {
                                                    cguard.claim_state = disk_cred.claim_state.clone();
                                                    cguard.node_id = disk_cred.node_id.clone();
                                                    Some(cguard.clone())
                                                } else {
                                                    None
                                                }
                                            };
                                            if let Some(updated) = updated {
                                                let _ = sync.cred_watch_tx.send(updated);
                                            }
                                        }
                                        Err(_) => {
                                            disk_changed = true;
                                        }
                                    }
                                }
                                let mut guard = lock.lock().await;
                                if guard.session_id.as_deref() == Some(session_id.as_str()) {
                                    if disk_changed {
                                        guard.status = "error".to_string();
                                        guard.error = Some("qr_auth_credential_changed".to_string());
                                    } else {
                                        guard.status = "confirmed".to_string();
                                        guard.error = None;
                                    }
                                    guard.session_id = None;
                                    guard.qr_url = None;
                                    guard.qr_size = None;
                                    guard.qr_path = None;
                                    guard.expires_at = None;
                                }
                                break;
                            }
                            other => {
                                let final_status = if other == "cancelled" {
                                    "cancelled"
                                } else {
                                    "expired"
                                };
                                let mut guard = lock.lock().await;
                                if guard.session_id.as_deref() == Some(session_id.as_str()) {
                                    guard.status = final_status.to_string();
                                    guard.session_id = None;
                                    guard.qr_url = None;
                                    guard.qr_size = None;
                                    guard.qr_path = None;
                                    guard.error = None;
                                }
                                break;
                            }
                        },
                        Err(err) => {
                            let safe = sanitize_known_qr_claim_error(&err).to_string();
                            let mut guard = lock.lock().await;
                            if guard.session_id.as_deref() == Some(session_id.as_str()) {
                                guard.error = Some(safe);
                            }
                        }
                    }
                }
            });

            Ok(public)
        })
    }

    fn cancel_qr_claim(&self) -> BoxFuture<'_, Result<LocalPanelQrClaimState, String>> {
        let qr_claim = Arc::clone(&self.qr_claim);
        Box::pin(async move {
            let mut guard = qr_claim.lock().await;
            *guard = EdgeQrClaimRuntime {
                status: "cancelled".to_string(),
                ..EdgeQrClaimRuntime::default()
            };
            Ok(guard.to_public())
        })
    }

    fn open_rebind_portal(&self, server_url: &str) -> BoxFuture<'_, Result<String, String>> {
        let raw_url = server_url.to_string();
        let bridge = Arc::clone(&self.bridge);
        let has_cred_sync = self.cred_sync.is_some();
        #[cfg(test)]
        let test_hook = self.open_rebind_portal_hook.clone();
        Box::pin(async move {
            let origin = crate::enrollment::normalize_server_origin(&raw_url)
                .map_err(|_| "invalid_server_url".to_string())?;
            let snap = bridge.local_status_snapshot().await;
            if !snap.connections.is_empty() {
                return Err("remote_control_locked".to_string());
            }
            if !has_cred_sync {
                return Err("unsupported_in_edge_build".to_string());
            }
            #[cfg(test)]
            if let Some(ref hook) = test_hook {
                hook(origin.clone())
                    .await
                    .map_err(|_| "open_rebind_portal_failed".to_string())?;
                return Ok(origin);
            }
            crate::local_panel_window::open_default_desktop_browser(&origin)
                .await
                .map(|()| origin)
                .map_err(|_| "open_rebind_portal_failed".to_string())
        })
    }

    fn open_external(&self, target: ExternalTarget) -> BoxFuture<'_, Result<(), OpenError>> {
        let cred = self.cred_rx.borrow().clone();
        Box::pin(async move {
            let Some(public_node_id) = cred
                .node_id
                .as_deref()
                .filter(|id| is_valid_node_id(id))
            else {
                return Err(OpenError::Failed("public_node_id_unavailable".to_string()));
            };
            let action = match target {
                ExternalTarget::Manage => "manage",
                ExternalTarget::Share => "share",
            };
            let url = remote_desktop_management_url(&cred.server_url, public_node_id, action);
            if url.is_empty() {
                return Err(OpenError::Failed("management_url_unavailable".to_string()));
            }
            crate::local_panel_window::open_default_desktop_browser(&url)
                .await
                .map_err(OpenError::Failed)
        })
    }

    fn has_active_control(&self) -> BoxFuture<'_, bool> {
        let bridge = Arc::clone(&self.bridge);
        Box::pin(async move {
            let snap = bridge.local_status_snapshot().await;
            snap.connections.iter().any(|c| c.mode == "control")
                || snap
                    .local_password
                    .as_ref()
                    .is_some_and(|lp| lp.remote_control_locked)
        })
    }

    fn local_proximity_unlock_state(
        &self,
    ) -> BoxFuture<'_, Option<crate::local_proximity_unlock::LocalProximityUnlockState>> {
        let svc = self.proximity_unlock.clone();
        Box::pin(async move { svc.map(|s| s.snapshot()) })
    }

    fn set_local_proximity_unlock(
        &self,
        enabled: bool,
        authorization_grant: Option<String>,
    ) -> BoxFuture<'_, Result<crate::local_proximity_unlock::LocalProximityUnlockEnableResult, String>>
    {
        let svc = self.proximity_unlock.clone();
        Box::pin(async move {
            let Some(s) = svc else {
                return Err("unsupported_in_edge_build".to_string());
            };
            s.set_enabled(enabled, authorization_grant.as_deref()).await
        })
    }

    fn trigger_local_proximity_unlock(
        &self,
        token: Option<String>,
    ) -> BoxFuture<'_, Result<crate::local_proximity_unlock::LocalProximityUnlockTriggerResult, String>>
    {
        let svc = self.proximity_unlock.clone();
        Box::pin(async move {
            let Some(s) = svc else {
                return Err("unsupported_in_edge_build".to_string());
            };
            s.trigger_unlock(token.as_deref()).await
        })
    }

    fn open_settings(&self, pane: SettingsPane) -> BoxFuture<'_, Result<(), OpenError>> {
        #[cfg(target_os = "macos")]
        {
            Box::pin(async move {
                crate::local_panel_window::open_macos_privacy_pane(pane)
                    .await
                    .map_err(OpenError::Failed)
            })
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = pane;
            Box::pin(async { Err(OpenError::NotImplemented) })
        }
    }

    fn daemon_action(
        &self,
        action: &str,
        _bind_url: Option<&str>,
    ) -> BoxFuture<'_, Result<(), OpenError>> {
        // Pure-Rust imcodes-edge has no bundled Node.js Coding Daemon (`canControl: false`, `canBind: false`).
        // Fail closed cleanly with NotImplemented (501) matching `remote-desktop-local-panel.ts`.
        let _ = action;
        Box::pin(async { Err(OpenError::NotImplemented) })
    }
}

fn open_safe_contained_regular_file(
    state_dir: &Path,
    parts: &[&str],
) -> Option<(std::fs::File, u64)> {
    let mut cur = state_dir.to_path_buf();
    for (idx, part) in parts.iter().enumerate() {
        cur.push(part);
        let meta = std::fs::symlink_metadata(&cur).ok()?;
        if meta.file_type().is_symlink() {
            return None;
        }
        let is_last = idx + 1 == parts.len();
        if is_last {
            if !meta.is_file() {
                return None;
            }
            let file = std::fs::File::open(&cur).ok()?;
            let opened_meta = file.metadata().ok()?;
            if !opened_meta.is_file() {
                return None;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if meta.dev() != opened_meta.dev() || meta.ino() != opened_meta.ino() {
                    return None;
                }
            }
            return Some((file, opened_meta.len()));
        } else if !meta.is_dir() {
            return None;
        }
    }
    None
}

fn read_single_bounded_log(
    state_dir: &Path,
    parts: &[&str],
    max_bytes: usize,
) -> Option<(String, bool, bool)> {
    let (mut file, total_bytes) = open_safe_contained_regular_file(state_dir, parts)?;
    if total_bytes == 0 {
        return Some((String::new(), false, true));
    }
    let max_u64 = max_bytes as u64;
    let truncated = total_bytes > max_u64;
    let read_bytes = total_bytes.min(max_u64) as usize;
    let start_offset = total_bytes.saturating_sub(read_bytes as u64);
    file.seek(SeekFrom::Start(start_offset)).ok()?;
    let mut buf = Vec::with_capacity(read_bytes);
    let mut remaining = read_bytes;
    let mut chunk = [0u8; 8192];
    while remaining > 0 {
        let to_read = remaining.min(chunk.len());
        match file.read(&mut chunk[..to_read]) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                remaining -= n;
            }
            Err(_) => break,
        }
    }
    let raw = String::from_utf8_lossy(&buf);
    let slice = if truncated {
        // Conservatively drop any incomplete leading line (or partial record with no newline
        // inside the window) so truncated prefixes cannot bypass line/key redaction.
        match raw.find('\n') {
            Some(pos) if pos + 1 < raw.len() => &raw[pos + 1..],
            _ => return Some((String::new(), true, false)),
        }
    } else {
        raw.as_ref()
    };
    Some((
        redact_remote_desktop_local_secrets(slice, true),
        truncated,
        false,
    ))
}

fn read_bounded_tail_log(state_dir: &Path) -> Result<LocalDaemonLogs, OpenError> {
    const CANDIDATES: &[(&[&str], &str)] = &[
        (&["logs", "edge-node.log"], "logs/edge-node.log"),
        (&["edge-node.log"], "edge-node.log"),
        (&["edge-node.err.log"], "edge-node.err.log"),
        (&["logs", "daemon.log"], "logs/daemon.log"),
        (&["daemon.log"], "daemon.log"),
    ];

    let mut first_empty_label: Option<String> = None;
    let mut non_empty: Vec<(&str, String, bool)> = Vec::new();
    for (parts, label) in CANDIDATES {
        let Some((text, truncated, is_empty_file)) =
            read_single_bounded_log(state_dir, parts, DAEMON_LOGS_MAX_CHARS)
        else {
            continue;
        };
        if is_empty_file {
            if first_empty_label.is_none() {
                first_empty_label = Some((*label).to_string());
            }
            continue;
        }
        non_empty.push((*label, text, truncated));
    }

    if non_empty.is_empty() {
        return Ok(LocalDaemonLogs {
            text: String::new(),
            truncated: false,
            source: first_empty_label,
        });
    }

    if non_empty.len() == 1 {
        let (label, text, truncated) = non_empty.into_iter().next().unwrap();
        let over_limit = text.chars().count() > DAEMON_LOGS_MAX_CHARS;
        return Ok(LocalDaemonLogs {
            text: truncate_tail_chars(&text, DAEMON_LOGS_MAX_CHARS),
            truncated: truncated || over_limit,
            source: Some(label.to_string()),
        });
    }

    let mut sources = Vec::with_capacity(non_empty.len());
    let mut combined = String::new();
    let mut any_truncated = false;
    for (idx, (label, text, truncated)) in non_empty.into_iter().enumerate() {
        sources.push(label);
        any_truncated |= truncated;
        if idx > 0 {
            combined.push('\n');
        }
        combined.push_str("=== ");
        combined.push_str(label);
        combined.push_str(" ===\n");
        combined.push_str(&text);
    }
    let over_limit = combined.chars().count() > DAEMON_LOGS_MAX_CHARS;
    let bounded = if over_limit {
        let tail = truncate_tail_chars(&combined, DAEMON_LOGS_MAX_CHARS);
        match tail.find('\n') {
            Some(pos) if pos + 1 < tail.len() => tail[pos + 1..].to_string(),
            _ => String::new(),
        }
    } else {
        combined
    };
    Ok(LocalDaemonLogs {
        text: bounded,
        truncated: any_truncated || over_limit,
        source: Some(sources.join(", ")),
    })
}

#[derive(Clone)]
struct PanelSession {
    id: String,
    csrf: String,
    created_at: Instant,
}

type SharedOpenWindowRx = watch::Receiver<Option<Result<(), OpenError>>>;

struct PanelServerState {
    expected_host: String,
    expected_origin: String,
    callbacks: Arc<dyn LocalPanelCallbacks>,
    sessions: StdMutex<VecDeque<PanelSession>>,
    open_window_inflight: Mutex<Option<SharedOpenWindowRx>>,
    open_answer_budget: Duration,
}

pub struct LocalPanelServer {
    addr: SocketAddr,
    stop_tx: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
}

impl LocalPanelServer {
    pub fn local_addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn url(&self) -> String {
        format!("http://{LOCAL_PANEL_HOST}:{}/", self.addr.port())
    }

    pub async fn shutdown(mut self) {
        let _ = self.stop_tx.send(true);
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for LocalPanelServer {
    fn drop(&mut self) {
        let _ = self.stop_tx.send(true);
    }
}

pub async fn start_local_panel(
    bind_addr: SocketAddr,
    callbacks: Arc<dyn LocalPanelCallbacks>,
    shutdown_rx: watch::Receiver<bool>,
) -> Result<LocalPanelServer, std::io::Error> {
    start_local_panel_with_budget(bind_addr, callbacks, shutdown_rx, OPEN_ANSWER_BUDGET).await
}

pub async fn start_local_panel_with_budget(
    bind_addr: SocketAddr,
    callbacks: Arc<dyn LocalPanelCallbacks>,
    mut external_shutdown_rx: watch::Receiver<bool>,
    open_answer_budget: Duration,
) -> Result<LocalPanelServer, std::io::Error> {
    let listener = TcpListener::bind(bind_addr).await?;
    let local_addr = listener.local_addr()?;
    let expected_host = format!("{LOCAL_PANEL_HOST}:{}", local_addr.port());
    let expected_origin = format!("http://{expected_host}");
    let state = Arc::new(PanelServerState {
        expected_host,
        expected_origin,
        callbacks,
        sessions: StdMutex::new(VecDeque::with_capacity(MAX_PANEL_SESSIONS)),
        open_window_inflight: Mutex::new(None),
        open_answer_budget,
    });

    let (stop_tx, mut internal_stop_rx) = watch::channel(false);
    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = internal_stop_rx.changed() => {
                    if *internal_stop_rx.borrow() {
                        break;
                    }
                }
                res = external_shutdown_rx.changed() => {
                    if res.is_err() || *external_shutdown_rx.borrow() {
                        break;
                    }
                }
                accept_res = listener.accept() => {
                    let Ok((stream, _peer)) = accept_res else {
                        break;
                    };
                    let conn_state = Arc::clone(&state);
                    tokio::spawn(async move {
                        handle_connection(stream, conn_state).await;
                    });
                }
            }
        }
    });

    Ok(LocalPanelServer {
        addr: local_addr,
        stop_tx,
        task: Some(task),
    })
}

pub fn remote_desktop_management_url(
    server_url: &str,
    public_node_id: &str,
    action: &str,
) -> String {
    let Ok(mut parsed) = url::Url::parse(server_url) else {
        return String::new();
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return String::new();
    }
    let existing: Vec<(String, String)> = parsed
        .query_pairs()
        .filter(|(k, _)| k != "aideskNode" && k != "aideskAction")
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    {
        let mut pairs = parsed.query_pairs_mut();
        pairs.clear();
        for (k, v) in existing {
            pairs.append_pair(&k, &v);
        }
        pairs.append_pair("aideskNode", public_node_id);
        pairs.append_pair("aideskAction", action);
    }
    parsed.to_string()
}

pub fn json_string_inner_escaped(raw: &str) -> String {
    let serialized = serde_json::to_string(raw).unwrap_or_else(|_| "\"\"".to_string());
    let inner = &serialized[1..serialized.len().saturating_sub(1)];
    let mut out = String::with_capacity(inner.len());
    for ch in inner.chars() {
        match ch {
            '<' => out.push_str("\\u003c"),
            '>' => out.push_str("\\u003e"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn render_local_panel_html(public_node_id: &str, server_url: &str, csrf: &str) -> String {
    let manage_url = remote_desktop_management_url(server_url, public_node_id, "manage");
    let share_url = remote_desktop_management_url(server_url, public_node_id, "share");
    LOCAL_PANEL_TEMPLATE_HTML
        .replace(PLACEHOLDER_PUBLIC_NODE_ID, &json_string_inner_escaped(public_node_id))
        .replace(PLACEHOLDER_MANAGE_URL, &json_string_inner_escaped(&manage_url))
        .replace(PLACEHOLDER_SHARE_URL, &json_string_inner_escaped(&share_url))
        .replace(PLACEHOLDER_CSRF, &json_string_inner_escaped(csrf))
}

/// Redacts secrets, tokens, bearer headers, and /bind/ links before surfacing logs or errors.
pub fn redact_remote_desktop_local_secrets(input: &str, preserve_newlines: bool) -> String {
    let stripped = strip_ansi_and_control(input, preserve_newlines);
    let step1 = redact_bind_paths(&stripped);
    let step2 = redact_bearer_and_auth(&step1);
    redact_secret_kv_pairs(&step2)
}

fn strip_ansi_and_control(input: &str, preserve_newlines: bool) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b && i + 1 < bytes.len() {
            if bytes[i + 1] == b'[' {
                i += 2;
                while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                    i += 1;
                }
                if i < bytes.len() {
                    i += 1;
                }
                continue;
            }
            if bytes[i + 1] == b']' {
                i += 2;
                while i < bytes.len() {
                    if bytes[i] == 0x07 {
                        i += 1;
                        break;
                    }
                    if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        let ch_len = ch.len_utf8();
        match ch {
            '\r' => {
                if !preserve_newlines {
                    out.push(' ');
                }
            }
            '\n' => {
                if preserve_newlines {
                    out.push('\n');
                } else {
                    out.push(' ');
                }
            }
            '\t' => out.push(' '),
            c if (c as u32) < 0x20 || (c as u32) == 0x7f => {}
            c => out.push(c),
        }
        i += ch_len;
    }
    out
}

fn redact_bind_paths(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find("/bind/") {
        out.push_str(&rest[..pos]);
        out.push_str("/bind/[REDACTED]");
        let after = &rest[pos + "/bind/".len()..];
        let end = after
            .find(|c: char| {
                c.is_whitespace() || matches!(c, '"' | '\'' | ',' | ')' | ']' | '}' | ';' | '?' | '#')
            })
            .unwrap_or(after.len());
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

fn redact_bearer_and_auth(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut idx = 0;
    while idx < input.len() {
        let rest_lower = &lower[idx..];
        if rest_lower.starts_with("bearer ") {
            out.push_str("Bearer [REDACTED]");
            idx += "bearer ".len();
            while idx < input.len() {
                let ch = input[idx..].chars().next().unwrap();
                if ch.is_whitespace() || matches!(ch, '"' | '\'' | ',' | ';' | ')' | '}' | ']') {
                    break;
                }
                idx += ch.len_utf8();
            }
            continue;
        }
        if rest_lower.starts_with("authorization:") || rest_lower.starts_with("authorization=") {
            out.push_str("Authorization: [REDACTED]");
            idx += "authorization:".len();
            while idx < input.len() && input.as_bytes()[idx] == b' ' {
                idx += 1;
            }
            let after_ws = &lower[idx..];
            if after_ws.starts_with("bearer ") || after_ws.starts_with("basic ") {
                let sp = after_ws.find(' ').unwrap();
                idx += sp + 1;
                while idx < input.len() && input.as_bytes()[idx] == b' ' {
                    idx += 1;
                }
            }
            while idx < input.len() {
                let ch = input[idx..].chars().next().unwrap();
                if ch.is_whitespace() || matches!(ch, '"' | '\'' | ',' | ';' | ')' | '}' | ']') {
                    break;
                }
                idx += ch.len_utf8();
            }
            continue;
        }
        let ch = input[idx..].chars().next().unwrap();
        out.push(ch);
        idx += ch.len_utf8();
    }
    out
}

fn is_secret_key_name(key_lower: &str) -> bool {
    matches!(
        key_lower,
        "token"
            | "api_key"
            | "apikey"
            | "secret"
            | "bind_key"
            | "bindkey"
            | "access_token"
            | "accesstoken"
            | "refresh_token"
            | "refreshtoken"
            | "auth_token"
            | "authtoken"
            | "worker_token"
            | "workertoken"
            | "client_secret"
            | "clientsecret"
            | "password"
            | "passwd"
    )
}

fn redact_secret_kv_pairs(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        let ch = input[i..].chars().next().unwrap();
        if ch.is_ascii_alphabetic() {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let key = &input[start..i];
            let key_lower = key.to_ascii_lowercase();
            if is_secret_key_name(&key_lower) {
                let prev_ok = start == 0
                    || !(bytes[start - 1].is_ascii_alphanumeric() || bytes[start - 1] == b'_');
                if prev_ok {
                    let mut j = i;
                    let mut closing_quote = None;
                    if j < bytes.len() && (bytes[j] == b'"' || bytes[j] == b'\'') && start > 0 && bytes[start - 1] == bytes[j] {
                        closing_quote = Some(bytes[j]);
                        j += 1;
                    }
                    while j < bytes.len() && bytes[j] == b' ' {
                        j += 1;
                    }
                    if j < bytes.len() && (bytes[j] == b'=' || bytes[j] == b':') {
                        let sep = bytes[j];
                        j += 1;
                        while j < bytes.len() && bytes[j] == b' ' {
                            j += 1;
                        }
                        if j < bytes.len() && (bytes[j] == b'"' || bytes[j] == b'\'') {
                            let vq = bytes[j];
                            j += 1;
                            while j < bytes.len() && bytes[j] != vq && bytes[j] != b'\n' {
                                if bytes[j] == b'\\' && j + 1 < bytes.len() {
                                    j += 2;
                                } else {
                                    j += 1;
                                }
                            }
                            if j < bytes.len() && bytes[j] == vq {
                                j += 1;
                            }
                            out.push_str(key);
                            if let Some(q) = closing_quote {
                                out.push(q as char);
                            }
                            out.push(sep as char);
                            if sep == b':' {
                                out.push(' ');
                            }
                            out.push(vq as char);
                            out.push_str("[REDACTED]");
                            out.push(vq as char);
                            i = j;
                            continue;
                        } else if j < bytes.len() && !matches!(bytes[j], b'\n' | b',' | b'}' | b']') {
                            while j < bytes.len() {
                                let vc = input[j..].chars().next().unwrap();
                                if vc.is_whitespace() || matches!(vc, ',' | ';' | ')' | '}' | ']' | '&') {
                                    break;
                                }
                                j += vc.len_utf8();
                            }
                            out.push_str(key);
                            if let Some(q) = closing_quote {
                                out.push(q as char);
                            }
                            out.push(sep as char);
                            if sep == b':' {
                                out.push(' ');
                            }
                            out.push_str("[REDACTED]");
                            i = j;
                            continue;
                        }
                    }
                }
            }
            out.push_str(key);
            continue;
        }
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn sanitize_device_name(raw: Option<String>) -> Option<String> {
    let raw = raw?;
    let cleaned: String = raw
        .chars()
        .filter(|&c| !c.is_control())
        .take(120)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn detect_device_name() -> Option<String> {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
        if rc == 0 {
            let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            if let Ok(name) = std::str::from_utf8(&buf[..end]) {
                return sanitize_device_name(Some(name.to_string()));
            }
        }
    }
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .and_then(|s| sanitize_device_name(Some(s)))
}

fn random_token_b64url() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn issue_panel_session(state: &PanelServerState) -> PanelSession {
    let now = Instant::now();
    let session = PanelSession {
        id: random_token_b64url(),
        csrf: random_token_b64url(),
        created_at: now,
    };
    let mut guard = state.sessions.lock().unwrap();
    guard.retain(|s| now.saturating_duration_since(s.created_at) < PANEL_SESSION_TTL);
    while guard.len() >= MAX_PANEL_SESSIONS {
        guard.pop_front();
    }
    guard.push_back(session.clone());
    session
}

fn validate_panel_session(state: &PanelServerState, cookie_header: Option<&str>) -> Option<PanelSession> {
    let cookie_raw = cookie_header?;
    let mut token = None;
    for part in cookie_raw.split(';') {
        let trimmed = part.trim();
        if let Some((name, val)) = trimmed.split_once('=') {
            if name.trim() == LOCAL_PANEL_COOKIE_NAME {
                token = Some(val.trim());
                break;
            }
        }
    }
    let token = token?;
    if token.is_empty() {
        return None;
    }
    let now = Instant::now();
    let mut guard = state.sessions.lock().unwrap();
    guard.retain(|s| now.saturating_duration_since(s.created_at) < PANEL_SESSION_TTL);
    guard
        .iter()
        .find(|s| constant_time_eq(s.id.as_bytes(), token.as_bytes()))
        .cloned()
}

struct ParsedHttpRequest {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl ParsedHttpRequest {
    fn header_values(&self, name: &str) -> Vec<&str> {
        let target = name.to_ascii_lowercase();
        self.headers
            .iter()
            .filter_map(|(k, v)| (k == &target).then_some(v.as_str()))
            .collect()
    }

    fn single_header(&self, name: &str) -> Option<&str> {
        let vals = self.header_values(name);
        if vals.len() == 1 {
            Some(vals[0])
        } else {
            None
        }
    }

    fn has_header(&self, name: &str) -> bool {
        !self.header_values(name).is_empty()
    }
}

enum ReadRequestOutcome {
    Ok(ParsedHttpRequest),
    BodyTooLarge(ParsedHttpRequest),
    Invalid,
}

async fn read_http_request(stream: &mut TcpStream) -> Option<ReadRequestOutcome> {
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 1024];
    let header_end = loop {
        if let Some(pos) = find_header_end(&buf) {
            break pos;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return Some(ReadRequestOutcome::Invalid);
        }
        let n = match tokio::time::timeout(REQUEST_IO_TIMEOUT, stream.read(&mut chunk)).await {
            Ok(Ok(n)) => n,
            _ => return None,
        };
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > MAX_HEADER_BYTES {
            return Some(ReadRequestOutcome::Invalid);
        }
    };

    let header_str = match std::str::from_utf8(&buf[..header_end]) {
        Ok(s) => s,
        Err(_) => return Some(ReadRequestOutcome::Invalid),
    };
    let mut lines = header_str.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split(' ');
    let method = parts.next()?.to_string();
    let target = parts.next()?;
    let version = parts.next()?;
    if parts.next().is_some() || !version.starts_with("HTTP/1.") {
        return Some(ReadRequestOutcome::Invalid);
    }
    let path = target.split('?').next().unwrap_or("/").to_string();
    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, value)) = line.split_once(':') else {
            return Some(ReadRequestOutcome::Invalid);
        };
        headers.push((name.trim().to_ascii_lowercase(), value.trim().to_string()));
    }

    if headers
        .iter()
        .any(|(k, v)| k == "transfer-encoding" && v.to_ascii_lowercase().contains("chunked"))
    {
        return Some(ReadRequestOutcome::Invalid);
    }

    let content_lengths: Vec<&str> = headers
        .iter()
        .filter_map(|(k, v)| (k == "content-length").then_some(v.as_str()))
        .collect();
    let content_len = if content_lengths.is_empty() {
        0usize
    } else if content_lengths.len() == 1 {
        match content_lengths[0].parse::<usize>() {
            Ok(n) => n,
            Err(_) => return Some(ReadRequestOutcome::Invalid),
        }
    } else {
        return Some(ReadRequestOutcome::Invalid);
    };

    let already = &buf[header_end + 4..];
    if content_len > MAX_BODY_BYTES {
        return Some(ReadRequestOutcome::BodyTooLarge(ParsedHttpRequest {
            method,
            path,
            headers,
            body: Vec::new(),
        }));
    }

    let mut body = Vec::with_capacity(content_len);
    let copy_len = already.len().min(content_len);
    body.extend_from_slice(&already[..copy_len]);
    while body.len() < content_len {
        let n = match tokio::time::timeout(REQUEST_IO_TIMEOUT, stream.read(&mut chunk)).await {
            Ok(Ok(n)) => n,
            _ => return None,
        };
        if n == 0 {
            return None;
        }
        let rem = content_len - body.len();
        body.extend_from_slice(&chunk[..n.min(rem)]);
    }

    Some(ReadRequestOutcome::Ok(ParsedHttpRequest {
        method,
        path,
        headers,
        body,
    }))
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn status_reason(code: u16) -> &'static str {
    match code {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        413 => "Payload Too Large",
        421 => "Misdirected Request",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Error",
    }
}

async fn write_response(
    stream: &mut TcpStream,
    code: u16,
    content_type: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) {
    let mut head = format!(
        "HTTP/1.1 {code} {}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Referrer-Policy: no-referrer\r\n\
         Cross-Origin-Resource-Policy: same-origin\r\n\
         Content-Security-Policy: {CSP_HEADER_VALUE}\r\n\
         Connection: close\r\n",
        status_reason(code),
        body.len()
    );
    for (k, v) in extra_headers {
        head.push_str(k);
        head.push_str(": ");
        head.push_str(v);
        head.push_str("\r\n");
    }
    head.push_str("\r\n");
    let _ = tokio::time::timeout(REQUEST_IO_TIMEOUT, stream.write_all(head.as_bytes())).await;
    if !body.is_empty() {
        let _ = tokio::time::timeout(REQUEST_IO_TIMEOUT, stream.write_all(body)).await;
    }
    let _ = stream.shutdown().await;
}

async fn reply_text(stream: &mut TcpStream, code: u16, body: &str) {
    write_response(
        stream,
        code,
        "text/plain; charset=utf-8",
        &[],
        body.as_bytes(),
    )
    .await;
}

async fn reply_json(stream: &mut TcpStream, code: u16, val: &Value) {
    let bytes = serde_json::to_vec(val).unwrap_or_else(|_| b"{}".to_vec());
    write_response(
        stream,
        code,
        "application/json; charset=utf-8",
        &[],
        &bytes,
    )
    .await;
}

async fn handle_connection(mut stream: TcpStream, state: Arc<PanelServerState>) {
    let (req, body_too_large) = match read_http_request(&mut stream).await {
        Some(ReadRequestOutcome::Ok(r)) => (r, false),
        Some(ReadRequestOutcome::BodyTooLarge(r)) => (r, true),
        Some(ReadRequestOutcome::Invalid) | None => {
            reply_text(&mut stream, 400, "bad_request").await;
            return;
        }
    };

    // Strict loopback Host header gate first on every request.
    if req.single_header("host") != Some(state.expected_host.as_str()) {
        reply_text(&mut stream, 421, "misdirected").await;
        return;
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum RouteKind {
        Root,
        OpenWindow,
        State,
        DaemonLogs,
        DaemonAction,
        Action,
        OpenExternal,
        OpenSettings,
    }

    let route = match (req.method.as_str(), req.path.as_str()) {
        ("GET", LOCAL_PANEL_ROOT_PATH) => RouteKind::Root,
        ("POST", LOCAL_PANEL_OPEN_WINDOW_PATH) => RouteKind::OpenWindow,
        ("GET", LOCAL_PANEL_STATE_PATH) => RouteKind::State,
        ("GET", LOCAL_PANEL_DAEMON_LOGS_PATH) => RouteKind::DaemonLogs,
        ("POST", LOCAL_PANEL_DAEMON_ACTION_PATH) => RouteKind::DaemonAction,
        ("POST", LOCAL_PANEL_ACTION_PATH) => RouteKind::Action,
        ("POST", LOCAL_PANEL_OPEN_EXTERNAL_PATH) => RouteKind::OpenExternal,
        ("POST", LOCAL_PANEL_OPEN_SETTINGS_PATH) => RouteKind::OpenSettings,
        _ => {
            if body_too_large {
                reply_text(&mut stream, 413, "payload_too_large").await;
            } else {
                reply_text(&mut stream, 404, "not_found").await;
            }
            return;
        }
    };

    // Route-level auth/Origin/CSRF checks before executing any route or checking body size,
    // preserving Host/401/403 precedence while still enforcing body size before any handler runs.
    let session = match route {
        RouteKind::Root => None,
        RouteKind::OpenWindow => {
            if req.has_header("origin")
                || req.single_header(LOCAL_PANEL_OPEN_WINDOW_HEADER) != Some("1")
            {
                reply_text(&mut stream, 403, "forbidden").await;
                return;
            }
            None
        }
        RouteKind::State | RouteKind::DaemonLogs => {
            let Some(session) = validate_panel_session(&state, req.single_header("cookie")) else {
                reply_text(&mut stream, 401, "unauthorized").await;
                return;
            };
            Some(session)
        }
        RouteKind::DaemonAction
        | RouteKind::Action
        | RouteKind::OpenExternal
        | RouteKind::OpenSettings => {
            let Some(session) = validate_panel_session(&state, req.single_header("cookie")) else {
                reply_text(&mut stream, 401, "unauthorized").await;
                return;
            };
            let origin_ok = req.single_header("origin") == Some(state.expected_origin.as_str());
            let csrf_ok = req
                .single_header(LOCAL_PANEL_CSRF_HEADER)
                .is_some_and(|hdr| constant_time_eq(session.csrf.as_bytes(), hdr.as_bytes()));
            if !origin_ok || !csrf_ok {
                reply_text(&mut stream, 403, "forbidden").await;
                return;
            }
            Some(session)
        }
    };
    let _ = session;

    // Unified global request body limit across every route before route execution.
    if body_too_large {
        reply_text(&mut stream, 413, "payload_too_large").await;
        return;
    }

    match route {
        RouteKind::Root => {
            let Some(public_node_id) = state.callbacks.public_node_id() else {
                reply_text(&mut stream, 503, "not_ready").await;
                return;
            };
            let session = issue_panel_session(&state);
            let server_url = state.callbacks.server_url();
            let html = render_local_panel_html(&public_node_id, &server_url, &session.csrf);
            let set_cookie = format!(
                "{LOCAL_PANEL_COOKIE_NAME}={}; HttpOnly; SameSite=Strict; Path=/",
                session.id
            );
            write_response(
                &mut stream,
                200,
                "text/html; charset=utf-8",
                &[("Set-Cookie", &set_cookie)],
                html.as_bytes(),
            )
            .await;
            return;
        }
        RouteKind::OpenWindow => {
            handle_open_window(&mut stream, &state).await;
            return;
        }
        RouteKind::State => {
            let Some(public_node_id) = state.callbacks.public_node_id() else {
                reply_text(&mut stream, 503, "not_ready").await;
                return;
            };
            let mut snapshot = state.callbacks.status().await;
            snapshot.public_node_id = public_node_id;
            let locked = snapshot_has_active_control(&snapshot);
            if let Some(ref mut lpw) = snapshot.local_password {
                if lpw.enabled
                    && lpw
                        .expires_at
                        .is_some_and(|exp| exp <= crate::config::now_epoch_ms())
                {
                    lpw.enabled = false;
                    lpw.has_stored_password = false;
                }
                if locked {
                    lpw.remote_control_locked = true;
                    lpw.has_stored_password = false;
                }
                lpw.last_error = lpw
                    .last_error
                    .as_deref()
                    .map(|e| sanitize_known_local_password_error(e).to_string());
            }
            if snapshot.local_proximity_unlock.is_none() {
                snapshot.local_proximity_unlock =
                    state.callbacks.local_proximity_unlock_state().await;
            }
            let val = serde_json::to_value(&snapshot).unwrap_or_else(|_| json!({}));
            reply_json(&mut stream, 200, &val).await;
            return;
        }
        RouteKind::DaemonLogs => {
            match state.callbacks.daemon_logs().await {
                Err(OpenError::NotImplemented) => {
                    reply_text(&mut stream, 501, "not_implemented").await
                }
                Err(OpenError::Failed(_)) => reply_text(&mut stream, 500, "logs_failed").await,
                Ok(logs) => {
                    let sanitized = redact_remote_desktop_local_secrets(&logs.text, true);
                    let text = truncate_tail_chars(&sanitized, DAEMON_LOGS_MAX_CHARS);
                    let resp = LocalDaemonLogs {
                        text,
                        truncated: logs.truncated
                            || sanitized.chars().count() > DAEMON_LOGS_MAX_CHARS,
                        source: logs
                            .source
                            .map(|s| redact_remote_desktop_local_secrets(&s, false)),
                    };
                    let val = serde_json::to_value(&resp).unwrap_or_else(|_| json!({}));
                    reply_json(&mut stream, 200, &val).await;
                }
            }
            return;
        }
        RouteKind::DaemonAction
        | RouteKind::Action
        | RouteKind::OpenExternal
        | RouteKind::OpenSettings => {}
    }

    let body_json: Option<Value> = serde_json::from_slice(&req.body).ok();

    if req.path == LOCAL_PANEL_OPEN_EXTERNAL_PATH {
        let target = match body_json
            .as_ref()
            .and_then(|v| v.get("target"))
            .and_then(|v| v.as_str())
        {
            Some("manage") => ExternalTarget::Manage,
            Some("share") => ExternalTarget::Share,
            _ => {
                reply_text(&mut stream, 400, "invalid_target").await;
                return;
            }
        };
        match state.callbacks.open_external(target).await {
            Ok(()) => reply_json(&mut stream, 200, &json!({ "ok": true })).await,
            Err(OpenError::NotImplemented) => reply_text(&mut stream, 501, "not_implemented").await,
            Err(OpenError::Failed(err)) => {
                eprintln!("imcodes-edge: open_external failed: {err}");
                reply_text(&mut stream, 502, "open_failed").await
            }
        }
        return;
    }

    if req.path == LOCAL_PANEL_OPEN_SETTINGS_PATH {
        let pane = match body_json
            .as_ref()
            .and_then(|v| v.get("target"))
            .and_then(|v| v.as_str())
        {
            Some("screenRecording") => SettingsPane::ScreenRecording,
            Some("accessibility") => SettingsPane::Accessibility,
            Some("fullDiskAccess") => SettingsPane::FullDiskAccess,
            _ => {
                reply_text(&mut stream, 400, "invalid_target").await;
                return;
            }
        };
        match state.callbacks.open_settings(pane).await {
            Ok(()) => reply_json(&mut stream, 200, &json!({ "ok": true })).await,
            Err(OpenError::NotImplemented) => reply_text(&mut stream, 501, "not_implemented").await,
            Err(OpenError::Failed(err)) => {
                eprintln!("imcodes-edge: open_settings failed: {err}");
                reply_text(&mut stream, 502, "open_failed").await
            }
        }
        return;
    }

    // POST /api/action or POST /api/daemon/action
    let Some(obj) = body_json.as_ref().and_then(|v| v.as_object()) else {
        reply_text(&mut stream, 400, "invalid_action").await;
        return;
    };
    let action = obj.get("action").and_then(|v| v.as_str()).unwrap_or("");
    if route == RouteKind::DaemonAction
        && !matches!(
            action,
            "daemon_start"
                | "daemon_stop"
                | "daemon_restart"
                | "daemon_enable_autostart"
                | "daemon_disable_autostart"
                | "daemon_bind"
        )
    {
        reply_text(&mut stream, 400, "invalid_action").await;
        return;
    }
    match action {
        "pause" => {
            if state.callbacks.has_active_control().await {
                reply_json(
                    &mut stream,
                    409,
                    &json!({ "ok": false, "error": "remote_control_locked" }),
                )
                .await;
                return;
            }
            match state.callbacks.set_paused(true).await {
                Ok(()) => reply_json(&mut stream, 200, &json!({ "ok": true })).await,
                Err(err) if err == "remote_control_locked" => {
                    reply_json(
                        &mut stream,
                        409,
                        &json!({ "ok": false, "error": "remote_control_locked" }),
                    )
                    .await
                }
                Err(_) => reply_text(&mut stream, 500, "action_failed").await,
            }
        }
        "resume" => match state.callbacks.set_paused(false).await {
            Ok(()) => reply_json(&mut stream, 200, &json!({ "ok": true })).await,
            Err(_) => reply_text(&mut stream, 500, "action_failed").await,
        },
        "stop_all" => match state.callbacks.stop_all().await {
            Ok(()) => reply_json(&mut stream, 200, &json!({ "ok": true })).await,
            Err(_) => reply_text(&mut stream, 500, "action_failed").await,
        },
        "disconnect" => {
            let Some(id) = obj
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty() && s.len() <= 128)
            else {
                reply_text(&mut stream, 400, "invalid_action").await;
                return;
            };
            match state.callbacks.disconnect(id).await {
                Ok(true) => reply_json(&mut stream, 200, &json!({ "ok": true })).await,
                Ok(false) => reply_text(&mut stream, 404, "not_found").await,
                Err(_) => reply_text(&mut stream, 500, "action_failed").await,
            }
        }
        "daemon_start"
        | "daemon_stop"
        | "daemon_restart"
        | "daemon_enable_autostart"
        | "daemon_disable_autostart"
        | "daemon_bind" => {
            let bind_url = obj.get("bindUrl").and_then(|v| v.as_str());
            match state.callbacks.daemon_action(action, bind_url).await {
                Ok(()) => reply_json(&mut stream, 200, &json!({ "ok": true })).await,
                Err(OpenError::NotImplemented) => {
                    reply_text(&mut stream, 501, "not_implemented").await
                }
                Err(OpenError::Failed(err)) => {
                    let safe = redact_remote_desktop_local_secrets(&err, false)
                        .chars()
                        .take(120)
                        .collect::<String>();
                    let msg = if safe.is_empty() {
                        "action_failed".to_string()
                    } else {
                        safe
                    };
                    reply_json(&mut stream, 500, &json!({ "ok": false, "error": msg })).await;
                }
            }
        }
        "consent_decision" => {
            let Some(approval_id) = obj
                .get("approvalId")
                .and_then(|v| v.as_str())
                .filter(|s| is_valid_rd_id(s))
            else {
                reply_text(&mut stream, 400, "invalid_action").await;
                return;
            };
            let Some(decision) = obj
                .get("decision")
                .and_then(|v| v.as_str())
                .filter(|s| is_valid_consent_decision(s))
            else {
                reply_text(&mut stream, 400, "invalid_action").await;
                return;
            };
            match state
                .callbacks
                .respond_local_consent(approval_id, decision)
                .await
            {
                Ok(true) => reply_json(&mut stream, 200, &json!({ "ok": true })).await,
                Ok(false) => reply_text(&mut stream, 404, "not_found").await,
                Err(err) => {
                    let safe = sanitize_known_consent_error(&err);
                    let status = match safe {
                        "consent_expired" | "daemon_generation_changed" | "access_paused"
                        | "offline" => 409,
                        "unsupported_in_edge_build" => 501,
                        _ => 500,
                    };
                    reply_json(&mut stream, status, &json!({ "ok": false, "error": safe })).await;
                }
            }
        }
        "local_password_set" => {
            if state.callbacks.has_active_control().await {
                reply_json(
                    &mut stream,
                    409,
                    &json!({ "ok": false, "error": "remote_control_locked" }),
                )
                .await;
                return;
            }
            let Some(password) = obj.get("password").and_then(|v| v.as_str()) else {
                reply_json(
                    &mut stream,
                    400,
                    &json!({ "ok": false, "error": "password_too_short" }),
                )
                .await;
                return;
            };
            if let Err(err) = validate_local_password_secret(password) {
                reply_json(&mut stream, 400, &json!({ "ok": false, "error": err })).await;
                return;
            }
            let Some(policy) = obj
                .get("policy")
                .and_then(|v| v.as_str())
                .filter(|s| is_valid_local_password_policy(s))
            else {
                reply_json(
                    &mut stream,
                    400,
                    &json!({ "ok": false, "error": "invalid_policy" }),
                )
                .await;
                return;
            };
            match state
                .callbacks
                .set_local_password(password.to_string(), policy.to_string())
                .await
            {
                Ok(lpw) => {
                    reply_json(
                        &mut stream,
                        200,
                        &json!({ "ok": true, "localPassword": lpw }),
                    )
                    .await;
                }
                Err(err) => {
                    let safe = sanitize_known_local_password_error(&err);
                    let status = local_password_error_http_status(safe);
                    reply_json(&mut stream, status, &json!({ "ok": false, "error": safe })).await;
                }
            }
        }
        "local_password_clear" => {
            if state.callbacks.has_active_control().await {
                reply_json(
                    &mut stream,
                    409,
                    &json!({ "ok": false, "error": "remote_control_locked" }),
                )
                .await;
                return;
            }
            match state.callbacks.clear_local_password().await {
                Ok(lpw) => {
                    reply_json(
                        &mut stream,
                        200,
                        &json!({ "ok": true, "localPassword": lpw }),
                    )
                    .await;
                }
                Err(err) => {
                    let safe = sanitize_known_local_password_error(&err);
                    let status = local_password_error_http_status(safe);
                    reply_json(&mut stream, status, &json!({ "ok": false, "error": safe })).await;
                }
            }
        }
        "local_password_reveal" => {
            if state.callbacks.has_active_control().await {
                reply_json(
                    &mut stream,
                    409,
                    &json!({ "ok": false, "error": "remote_control_locked" }),
                )
                .await;
                return;
            }
            match state.callbacks.reveal_local_password().await {
                Ok((password, generation)) => {
                    let mut resp = json!({ "ok": true, "password": password });
                    if let Some(gen) = generation {
                        resp["generation"] = json!(gen);
                    }
                    reply_json(&mut stream, 200, &resp).await;
                }
                Err(err) => {
                    let safe = sanitize_known_local_password_error(&err);
                    let status = local_password_error_http_status(safe);
                    reply_json(&mut stream, status, &json!({ "ok": false, "error": safe })).await;
                }
            }
        }
        "qr_claim_start" | "qr_claim_refresh" => match state.callbacks.start_qr_claim().await {
            Ok(qr) => {
                reply_json(&mut stream, 200, &json!({ "ok": true, "qrClaim": qr })).await;
            }
            Err(err) => {
                let safe = sanitize_known_qr_claim_error(&err);
                let status = match safe {
                    "already_claimed" | "qr_claim_blocked_during_remote_session" => 409,
                    "qr_rate_limited" => 429,
                    "unsupported_in_edge_build" => 501,
                    _ => 502,
                };
                reply_json(&mut stream, status, &json!({ "ok": false, "error": safe })).await;
            }
        },
        "qr_claim_cancel" => match state.callbacks.cancel_qr_claim().await {
            Ok(qr) => {
                reply_json(&mut stream, 200, &json!({ "ok": true, "qrClaim": qr })).await;
            }
            Err(err) => {
                let safe = sanitize_known_qr_claim_error(&err);
                let status = if safe == "unsupported_in_edge_build" {
                    501
                } else {
                    500
                };
                reply_json(&mut stream, status, &json!({ "ok": false, "error": safe })).await;
            }
        },
        "open_rebind_portal" => {
            if state.callbacks.has_active_control().await {
                reply_json(
                    &mut stream,
                    409,
                    &json!({ "ok": false, "error": "remote_control_locked" }),
                )
                .await;
                return;
            }
            let Some(server_url) = obj.get("serverUrl").and_then(|v| v.as_str()) else {
                reply_json(
                    &mut stream,
                    400,
                    &json!({ "ok": false, "error": "invalid_server_url" }),
                )
                .await;
                return;
            };
            match state.callbacks.open_rebind_portal(server_url).await {
                Ok(url) => reply_json(&mut stream, 200, &json!({ "ok": true, "url": url })).await,
                Err(err) => {
                    let safe = match err.as_str() {
                        "invalid_server_url" => "invalid_server_url",
                        "remote_control_locked" => "remote_control_locked",
                        "unsupported_in_edge_build" => "unsupported_in_edge_build",
                        _ => "open_rebind_portal_failed",
                    };
                    let status = match safe {
                        "invalid_server_url" => 400,
                        "remote_control_locked" => 409,
                        "unsupported_in_edge_build" => 501,
                        _ => 502,
                    };
                    reply_json(&mut stream, status, &json!({ "ok": false, "error": safe })).await;
                }
            }
        }
        "set_local_proximity_unlock" => {
            if state.callbacks.has_active_control().await {
                reply_json(
                    &mut stream,
                    409,
                    &json!({ "ok": false, "error": "remote_control_locked" }),
                )
                .await;
                return;
            }
            let Some(enabled) = obj.get("enabled").and_then(|v| v.as_bool()) else {
                reply_json(
                    &mut stream,
                    400,
                    &json!({ "ok": false, "error": "invalid_enabled" }),
                )
                .await;
                return;
            };
            let authorization_grant = obj
                .get("authorizationGrant")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            match state
                .callbacks
                .set_local_proximity_unlock(enabled, authorization_grant)
                .await
            {
                Ok(res) => {
                    let mut resp = json!({ "ok": true, "enabled": res.enabled });
                    if let Some(token) = res.token {
                        resp["token"] = json!(token);
                    }
                    reply_json(&mut stream, 200, &resp).await;
                }
                Err(err) => {
                    let safe = crate::local_proximity_unlock::sanitize_proximity_unlock_error(&err);
                    let status =
                        crate::local_proximity_unlock::proximity_unlock_error_http_status(safe);
                    reply_json(&mut stream, status, &json!({ "ok": false, "error": safe })).await;
                }
            }
        }
        "proximity_unlock" => {
            if state.callbacks.has_active_control().await {
                reply_json(
                    &mut stream,
                    409,
                    &json!({ "ok": false, "error": "remote_control_locked" }),
                )
                .await;
                return;
            }
            let token = obj
                .get("token")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            match state.callbacks.trigger_local_proximity_unlock(token).await {
                Ok(res) => {
                    reply_json(&mut stream, 200, &json!({ "ok": true, "status": res.status }))
                        .await;
                }
                Err(err) => {
                    let safe = crate::local_proximity_unlock::sanitize_proximity_unlock_error(&err);
                    let status =
                        crate::local_proximity_unlock::proximity_unlock_error_http_status(safe);
                    reply_json(&mut stream, status, &json!({ "ok": false, "error": safe })).await;
                }
            }
        }
        _ => reply_text(&mut stream, 400, "invalid_action").await,
    }
}

fn sanitize_known_qr_claim_error(err: &str) -> &'static str {
    let lower = err.to_ascii_lowercase();
    if lower.contains("qr_claim_blocked_during_remote_session") {
        "qr_claim_blocked_during_remote_session"
    } else if lower.contains("already_claimed") || lower.contains("device_already_claimed") {
        "already_claimed"
    } else if lower.contains("429") || lower.contains("rate_limited") {
        "qr_rate_limited"
    } else if lower.contains("401") || lower.contains("unauthorized") {
        "unauthorized"
    } else if lower.contains("unsupported_in_edge_build") {
        "unsupported_in_edge_build"
    } else if lower.contains("timeout") {
        "timeout"
    } else {
        "qr_claim_failed"
    }
}

fn snapshot_has_active_control(snap: &LocalPanelState) -> bool {
    snap.connections.iter().any(|c| c.mode == "control")
        || snap
            .local_password
            .as_ref()
            .is_some_and(|lp| lp.remote_control_locked)
}

fn local_password_error_http_status(err: &str) -> u16 {
    match err {
        "password_too_short" | "password_too_long" | "password_invalid_chars"
        | "invalid_policy" | "too_weak" => 400,
        "not_found" => 404,
        "remote_control_locked" => 409,
        "offline" | "not_ready" | "disconnected" | "unavailable" => 503,
        "timeout" => 504,
        "unsupported_in_edge_build" => 501,
        _ => 500,
    }
}

async fn handle_open_window(stream: &mut TcpStream, state: &Arc<PanelServerState>) {
    let mut rx = {
        let mut guard = state.open_window_inflight.lock().await;
        if let Some(existing_rx) = guard.as_ref() {
            existing_rx.clone()
        } else {
            let (tx, rx) = watch::channel(None);
            *guard = Some(rx.clone());
            let st = Arc::clone(state);
            tokio::spawn(async move {
                let res = st.callbacks.open_window().await;
                let _ = tx.send(Some(res));
                let mut g = st.open_window_inflight.lock().await;
                *g = None;
            });
            rx
        }
    };

    let initial_res = { rx.borrow().clone() };
    if let Some(res) = initial_res {
        reply_open_window_result(stream, res).await;
        return;
    }

    match tokio::time::timeout(state.open_answer_budget, async {
        loop {
            let current = { rx.borrow().clone() };
            if let Some(res) = current {
                return Some(res);
            }
            if rx.changed().await.is_err() {
                let final_res = { rx.borrow().clone() };
                return final_res;
            }
        }
    })
    .await
    {
        Ok(Some(res)) => reply_open_window_result(stream, res).await,
        Ok(None) => reply_text(stream, 502, "open_failed").await,
        Err(_elapsed) => {
            reply_json(stream, 200, &json!({ "ok": true, "reason": "in_progress" })).await;
        }
    }
}

async fn reply_open_window_result(stream: &mut TcpStream, res: Result<(), OpenError>) {
    match res {
        Ok(()) => reply_json(stream, 200, &json!({ "ok": true })).await,
        Err(OpenError::NotImplemented) => reply_text(stream, 501, "not_implemented").await,
        Err(OpenError::Failed(_)) => reply_text(stream, 502, "open_failed").await,
    }
}

fn truncate_tail_chars(input: &str, max_chars: usize) -> String {
    let total = input.chars().count();
    if total <= max_chars {
        return input.to_string();
    }
    input.chars().skip(total - max_chars).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote_desktop::{LocalTrafficBytes, LocalTrafficRecord};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    struct TestCallbacks {
        public_id: String,
        server_url: String,
        paused: Arc<AtomicBool>,
        stop_all_calls: Arc<AtomicUsize>,
        open_window_calls: Arc<AtomicUsize>,
        open_window_delay: Duration,
        open_window_result: Result<(), OpenError>,
        open_external_result: Result<(), OpenError>,
        open_settings_result: Result<(), OpenError>,
        logs_result: Option<Result<LocalDaemonLogs, OpenError>>,
    }

    impl Default for TestCallbacks {
        fn default() -> Self {
            Self {
                public_id: "node_pub_1".to_string(),
                server_url: "https://im.example.test/".to_string(),
                paused: Arc::new(AtomicBool::new(false)),
                stop_all_calls: Arc::new(AtomicUsize::new(0)),
                open_window_calls: Arc::new(AtomicUsize::new(0)),
                open_window_delay: Duration::ZERO,
                open_window_result: Ok(()),
                open_external_result: Err(OpenError::NotImplemented),
                open_settings_result: Err(OpenError::NotImplemented),
                logs_result: None,
            }
        }
    }

    impl LocalPanelCallbacks for TestCallbacks {
        fn public_node_id(&self) -> Option<String> {
            Some(self.public_id.clone())
        }

        fn server_url(&self) -> String {
            self.server_url.clone()
        }

        fn status(&self) -> BoxFuture<'_, LocalPanelState> {
            let pid = self.public_id.clone();
            let paused = self.paused.load(Ordering::Acquire);
            Box::pin(async move {
                LocalPanelState {
                    public_node_id: pid,
                    paused,
                    connections: vec![LocalPanelConnection {
                        id: "conn_pub_1".to_string(),
                        label: "#1".to_string(),
                        connected_at: 1_700_000_000_000,
                        mode: "view".to_string(),
                        traffic: Some(LocalTrafficBytes {
                            bytes_sent: 100,
                            bytes_received: 200,
                        }),
                    }],
                    traffic: Some(LocalTrafficHistory {
                        total: LocalTrafficBytes {
                            bytes_sent: 100,
                            bytes_received: 200,
                        },
                        connections: vec![LocalTrafficRecord {
                            id: "conn_pub_1".to_string(),
                            label: "#1".to_string(),
                            connected_at: 1_700_000_000_000,
                            ended_at: None,
                            bytes_sent: 100,
                            bytes_received: 200,
                            measured: true,
                        }],
                        persistence_error: None,
                    }),
                    device_name: Some("dev-box".to_string()),
                    version: Some("0.1.0".to_string()),
                    permissions: None,
                    daemon_full_disk_access: None,
                    server_connection: None,
                    daemon: None,
                    pending_consents: Vec::new(),
                    local_password: None,
                    claim_state: None,
                    qr_claim: None,
                    server_url: None,
                    manage_url: None,
                    share_url: None,
                    local_proximity_unlock: None,
                }
            })
        }

        fn set_paused(&self, paused: bool) -> BoxFuture<'_, Result<(), String>> {
            let p = Arc::clone(&self.paused);
            Box::pin(async move {
                p.store(paused, Ordering::Release);
                Ok(())
            })
        }

        fn stop_all(&self) -> BoxFuture<'_, Result<(), String>> {
            let calls = Arc::clone(&self.stop_all_calls);
            Box::pin(async move {
                calls.fetch_add(1, Ordering::AcqRel);
                Ok(())
            })
        }

        fn disconnect(&self, id: &str) -> BoxFuture<'_, Result<bool, String>> {
            let found = id == "conn_pub_1";
            Box::pin(async move { Ok(found) })
        }

        fn open_window(&self) -> BoxFuture<'_, Result<(), OpenError>> {
            let calls = Arc::clone(&self.open_window_calls);
            let delay = self.open_window_delay;
            let res = self.open_window_result.clone();
            Box::pin(async move {
                calls.fetch_add(1, Ordering::AcqRel);
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                res
            })
        }

        fn open_external(&self, _target: ExternalTarget) -> BoxFuture<'_, Result<(), OpenError>> {
            let res = self.open_external_result.clone();
            Box::pin(async move { res })
        }

        fn open_settings(&self, _pane: SettingsPane) -> BoxFuture<'_, Result<(), OpenError>> {
            let res = self.open_settings_result.clone();
            Box::pin(async move { res })
        }

        fn daemon_logs(&self) -> BoxFuture<'_, Result<LocalDaemonLogs, OpenError>> {
            let res = self
                .logs_result
                .clone()
                .unwrap_or(Err(OpenError::NotImplemented));
            Box::pin(async move { res })
        }
    }

    async fn send_raw_http(addr: SocketAddr, req_str: &str) -> (u16, Vec<(String, String)>, String) {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream.write_all(req_str.as_bytes()).await.unwrap();
        stream.shutdown().await.unwrap();
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).await.unwrap();
        let txt = String::from_utf8_lossy(&raw).to_string();
        let (head, body) = txt.split_once("\r\n\r\n").unwrap();
        let mut lines = head.split("\r\n");
        let status_line = lines.next().unwrap();
        let code: u16 = status_line.split_whitespace().nth(1).unwrap().parse().unwrap();
        let headers = lines
            .filter_map(|l| {
                l.split_once(':')
                    .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
            })
            .collect();
        (code, headers, body.to_string())
    }

    fn extract_cookie_and_csrf(headers: &[(String, String)], body: &str) -> (String, String) {
        let set_cookie = headers
            .iter()
            .find(|(k, _)| k == "set-cookie")
            .unwrap()
            .1
            .clone();
        assert!(set_cookie.contains("HttpOnly"));
        assert!(set_cookie.contains("SameSite=Strict"));
        let cookie_kv = set_cookie.split(';').next().unwrap().to_string();
        let marker = "\"csrf\":\"";
        let start = body.find(marker).unwrap() + marker.len();
        let end = start + body[start..].find('"').unwrap();
        (cookie_kv, body[start..end].to_string())
    }

    #[tokio::test]
    async fn gates_host_cookie_origin_csrf_and_routes() {
        let (_tx, rx) = watch::channel(false);
        let cb = Arc::new(TestCallbacks::default());
        let server = start_local_panel(SocketAddr::from(([127, 0, 0, 1], 0)), cb.clone(), rx)
            .await
            .unwrap();
        let addr = server.local_addr();
        let host = format!("127.0.0.1:{}", addr.port());

        // 1. Host mismatch -> 421 misdirected
        let (code, _, body) = send_raw_http(
            addr,
            "GET / HTTP/1.1\r\nHost: evil.test:43751\r\n\r\n",
        )
        .await;
        assert_eq!(code, 421);
        assert_eq!(body, "misdirected");

        // 2. GET / mints cookie, CSRF, security headers, and escapes bootstrap
        let (code, hdrs, html) = send_raw_http(
            addr,
            &format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        assert!(hdrs.iter().any(|(k, v)| k == "content-security-policy" && v == CSP_HEADER_VALUE));
        assert!(hdrs.iter().any(|(k, v)| k == "cache-control" && v == "no-store"));
        assert!(hdrs.iter().any(|(k, v)| k == "x-content-type-options" && v == "nosniff"));
        assert!(hdrs.iter().any(|(k, v)| k == "referrer-policy" && v == "no-referrer"));
        assert!(hdrs.iter().any(|(k, v)| k == "cross-origin-resource-policy" && v == "same-origin"));
        assert!(!html.contains("__EDGE_CSRF__"));
        assert!(html.contains("aideskNode=node_pub_1"));
        let (cookie, csrf) = extract_cookie_and_csrf(&hdrs, &html);

        // 3. Unauthenticated /api/state -> 401
        let (code, _, body) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 401);
        assert_eq!(body, "unauthorized");

        // 4. Authenticated /api/state -> 200 JSON
        let (code, _, state_body) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let parsed: Value = serde_json::from_str(&state_body).unwrap();
        assert_eq!(parsed["publicNodeId"], "node_pub_1");
        assert_eq!(parsed["paused"], false);
        assert_eq!(parsed["connections"][0]["id"], "conn_pub_1");

        // 5. Wrong Origin or wrong CSRF -> 403
        let act_payload = r#"{"action":"pause"}"#;
        let (code, _, _) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: https://evil.test\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{act_payload}",
                act_payload.len()
            ),
        )
        .await;
        assert_eq!(code, 403);
        let (code, _, _) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: wrong_csrf\r\nContent-Length: {}\r\n\r\n{act_payload}",
                act_payload.len()
            ),
        )
        .await;
        assert_eq!(code, 403);

        // 6. Valid pause / disconnect / resume / stop_all
        let (code, _, body) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{act_payload}",
                act_payload.len()
            ),
        )
        .await;
        assert_eq!(code, 200);
        assert_eq!(body, r#"{"ok":true}"#);
        assert!(cb.paused.load(Ordering::Acquire));

        let disc_unknown = r#"{"action":"disconnect","id":"missing"}"#;
        let (code, _, _) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{disc_unknown}",
                disc_unknown.len()
            ),
        )
        .await;
        assert_eq!(code, 404);

        let disc_ok = r#"{"action":"disconnect","id":"conn_pub_1"}"#;
        let (code, _, _) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{disc_ok}",
                disc_ok.len()
            ),
        )
        .await;
        assert_eq!(code, 200);

        let stop_all = r#"{"action":"stop_all"}"#;
        let (code, _, _) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{stop_all}",
                stop_all.len()
            ),
        )
        .await;
        assert_eq!(code, 200);
        assert_eq!(cb.stop_all_calls.load(Ordering::Acquire), 1);

        // 7. Unimplemented /open-external, /open-settings, /api/daemon/logs -> 501
        let ext_ok = r#"{"target":"share"}"#;
        let (code, _, _) = send_raw_http(
            addr,
            &format!(
                "POST /open-external HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{ext_ok}",
                ext_ok.len()
            ),
        )
        .await;
        assert_eq!(code, 501);

        let set_ok = r#"{"target":"accessibility"}"#;
        let (code, _, _) = send_raw_http(
            addr,
            &format!(
                "POST /open-settings HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{set_ok}",
                set_ok.len()
            ),
        )
        .await;
        assert_eq!(code, 501);

        let (code, _, _) = send_raw_http(
            addr,
            &format!("GET /api/daemon/logs HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 501);

        server.shutdown().await;
    }

    #[tokio::test]
    async fn open_window_gates_coalesces_and_respects_answer_budget() {
        let (_tx, rx) = watch::channel(false);
        let cb = Arc::new(TestCallbacks {
            open_window_delay: Duration::from_millis(80),
            ..TestCallbacks::default()
        });
        let server = start_local_panel_with_budget(
            SocketAddr::from(([127, 0, 0, 1], 0)),
            cb.clone(),
            rx,
            Duration::from_millis(30),
        )
        .await
        .unwrap();
        let addr = server.local_addr();
        let host = format!("127.0.0.1:{}", addr.port());

        // Browser Origin forbidden even with custom header
        let (code, _, _) = send_raw_http(
            addr,
            &format!(
                "POST /open-window HTTP/1.1\r\nHost: {host}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_OPEN_WINDOW_HEADER}: 1\r\nContent-Length: 0\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(code, 403);

        // Two concurrent calls coalesce into 1 open_window() invocation and return in_progress after 30ms
        let req1 = format!(
            "POST /open-window HTTP/1.1\r\nHost: {host}\r\n{LOCAL_PANEL_OPEN_WINDOW_HEADER}: 1\r\nContent-Length: 0\r\n\r\n"
        );
        let req2 = req1.clone();
        let (r1, r2) = tokio::join!(send_raw_http(addr, &req1), send_raw_http(addr, &req2));
        assert_eq!(r1.0, 200);
        assert_eq!(r2.0, 200);
        assert!(r1.2.contains("in_progress"));
        assert!(r2.2.contains("in_progress"));
        assert_eq!(cb.open_window_calls.load(Ordering::Acquire), 1);

        server.shutdown().await;
    }

    #[tokio::test]
    async fn session_cache_evicts_oldest_above_max_sessions() {
        let (_tx, rx) = watch::channel(false);
        let cb = Arc::new(TestCallbacks::default());
        let server = start_local_panel(SocketAddr::from(([127, 0, 0, 1], 0)), cb, rx)
            .await
            .unwrap();
        let addr = server.local_addr();
        let host = format!("127.0.0.1:{}", addr.port());

        let mut cookies = Vec::new();
        for _ in 0..=MAX_PANEL_SESSIONS {
            let (code, hdrs, html) = send_raw_http(
                addr,
                &format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n"),
            )
            .await;
            assert_eq!(code, 200);
            let (cookie, _) = extract_cookie_and_csrf(&hdrs, &html);
            cookies.push(cookie);
        }

        // First cookie evicted -> 401
        let (code, _, _) = send_raw_http(
            addr,
            &format!(
                "GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {}\r\n\r\n",
                cookies[0]
            ),
        )
        .await;
        assert_eq!(code, 401);

        // Latest cookie valid -> 200
        let (code, _, _) = send_raw_http(
            addr,
            &format!(
                "GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {}\r\n\r\n",
                cookies.last().unwrap()
            ),
        )
        .await;
        assert_eq!(code, 200);

        server.shutdown().await;
    }

    #[test]
    fn escapes_bootstrap_json_and_redacts_secrets() {
        let html = render_local_panel_html(
            "</script><script>alert(1)",
            "https://im.example.test/?foo=bar",
            "csrf\"\\\u{2028}ok",
        );
        assert!(!html.contains("</script><script>alert(1)"));
        assert!(html.contains("\\u003c/script\\u003e\\u003cscript\\u003ealert(1)"));
        assert!(html.contains("csrf\\\"\\\\\\u2028ok"));
        assert!(html.contains("aideskAction=manage"));
        assert!(html.contains("aideskAction=share"));

        assert_eq!(remote_desktop_management_url("javascript:alert(1)", "n1", "manage"), "");

        let dirty = "\x1b[31merror\x1b[0m https://im.codes/bind/secret_bind_key Bearer tok12345 {\"apiKey\":\"mysecret\",\"token\": \"abc\"} password=hunter2";
        let clean = redact_remote_desktop_local_secrets(dirty, false);
        assert!(!clean.contains("secret_bind_key"));
        assert!(!clean.contains("tok12345"));
        assert!(!clean.contains("mysecret"));
        assert!(!clean.contains("hunter2"));
        assert!(!clean.contains('\x1b'));
        assert!(clean.contains("/bind/[REDACTED]"));
        assert!(clean.contains("Bearer [REDACTED]"));
    }

    #[tokio::test]
    async fn edge_callbacks_and_error_redaction_work_end_to_end() {
        let dir = std::env::temp_dir().join(format!("imcodes-edge-panel-e2e-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = crate::config::EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred_missing_node = ControlledNodeCredential {
            version: 2,
            server_id: "srv_internal_secret_id".into(),
            server_url: "https://im.example.test/".into(),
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
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(
            crate::remote_desktop::bridge::EdgeRemoteDesktopBridge::new(
                cfg,
                Arc::new(Mutex::new(cred_missing_node.clone())),
            ),
        );
        let (cred_tx, cred_rx) = watch::channel(cred_missing_node.clone());
        let (ws_tx, ws_rx) = watch::channel("connecting".to_string());
        let daemon_state_dir = dir.join("coding-daemon-state");
        std::fs::create_dir_all(&daemon_state_dir).unwrap();
        let daemon_provider = Arc::new(CodingDaemonStatusProvider::with_probe(Arc::new(move || {
            let daemon_state_dir = daemon_state_dir.clone();
            Box::pin(async move {
                // Isolate this test from any real host IM.codes Daemon / ~/.imcodes state.
                let ctx = CodingDaemonInspectContext {
                    user_state_dir: Some(daemon_state_dir),
                    user_name: None,
                    expected_uid: None,
                    user_home: None,
                    bundle_dirs: Some(vec![]),
                    cli_candidates: Some(vec![]),
                    self_pid: std::process::id(),
                };
                inspect_coding_daemon_status_with(ctx, verify_coding_daemon_pid_live).await
            })
        })));
        let callbacks = Arc::new(
            EdgeLocalPanelCallbacks::new(
                dir.clone(),
                cred_rx,
                bridge.clone(),
                ws_rx,
            )
            .with_coding_daemon_provider(daemon_provider),
        );
        let (_tx, rx) = watch::channel(false);
        let server = start_local_panel(SocketAddr::from(([127, 0, 0, 1], 0)), callbacks, rx)
            .await
            .unwrap();
        let addr = server.local_addr();
        let host = format!("127.0.0.1:{}", addr.port());

        // Missing public node_id stays unready (503) and never substitutes server_id
        let (code, _, body) = send_raw_http(
            addr,
            &format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 503);
        assert_eq!(body, "not_ready");

        // Adopting public node_id after WS auth makes panel ready with public node_id (not server_id)
        let mut cred_adopted = cred_missing_node.clone();
        cred_adopted.node_id = Some("5287571491".into());
        let _ = cred_tx.send(cred_adopted);
        let _ = ws_tx.send("connected".to_string());

        let (code, hdrs, html) = send_raw_http(
            addr,
            &format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        assert!(html.contains("\"publicNodeId\":\"5287571491\""));
        assert!(html.contains("aideskNode=5287571491&aideskAction=manage"));
        assert!(html.contains("aideskNode=5287571491&aideskAction=share"));
        assert!(!html.contains("srv_internal_secret_id"));
        let (cookie, csrf) = extract_cookie_and_csrf(&hdrs, &html);

        // /api/state reflects public nodeId + daemon.canViewLogs and NEVER fabricates Edge's PID/version for Coding Daemon
        let (code, _, state_body) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let state_json: Value = serde_json::from_str(&state_body).unwrap();
        assert_eq!(state_json["publicNodeId"], "5287571491");
        assert_eq!(state_json["daemon"]["canViewLogs"], true);
        assert_eq!(state_json["daemon"]["running"], false);
        assert!(state_json["daemon"].get("pid").is_none());
        assert_ne!(
            state_json["daemon"].get("version").and_then(|v| v.as_str()),
            Some(DAEMON_VERSION)
        );
        assert_eq!(state_json["daemon"]["connectionState"], "disconnected");

        // Production GET /api/daemon/logs: missing log -> empty text
        let (code, _, empty_logs) = send_raw_http(
            addr,
            &format!("GET /api/daemon/logs HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let empty_json: Value = serde_json::from_str(&empty_logs).unwrap();
        assert_eq!(empty_json["text"], "");
        assert_eq!(empty_json["truncated"], false);

        // Symlink log file is ignored safely; normal regular log is redacted
        let log_path = dir.join("edge-node.log");
        #[cfg(unix)]
        {
            let outside = dir.join("outside.txt");
            std::fs::write(&outside, b"should_never_be_read\n").unwrap();
            std::os::unix::fs::symlink(&outside, &log_path).unwrap();
            let (code, _, sym_logs) = send_raw_http(
                addr,
                &format!("GET /api/daemon/logs HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
            )
            .await;
            assert_eq!(code, 200);
            assert!(!sym_logs.contains("should_never_be_read"));
            let _ = std::fs::remove_file(&log_path);
        }

        std::fs::write(
            &log_path,
            b"boot ok\nconnect https://im.codes/bind/secret_bind Bearer tok_abc123\n",
        )
        .unwrap();
        let (code, _, norm_logs) = send_raw_http(
            addr,
            &format!("GET /api/daemon/logs HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let norm_json: Value = serde_json::from_str(&norm_logs).unwrap();
        assert_eq!(norm_json["truncated"], false);
        assert_eq!(norm_json["source"], "edge-node.log");
        let norm_text = norm_json["text"].as_str().unwrap();
        assert!(!norm_text.contains("secret_bind"));
        assert!(!norm_text.contains("tok_abc123"));
        assert!(norm_text.contains("/bind/[REDACTED]"));
        assert!(norm_text.contains("Bearer [REDACTED]"));

        // Oversized log (>65536 bytes) with complete lines returns bounded tail with truncated=true and clean line start
        let mut large_log = "first-line-should-be-dropped-before-tail\n".to_string();
        large_log.push_str(&"A".repeat(DAEMON_LOGS_MAX_CHARS + 512));
        large_log.push_str("\ntail line password=secret_pw_99\n");
        std::fs::write(&log_path, large_log.as_bytes()).unwrap();
        let (code, _, trunc_logs) = send_raw_http(
            addr,
            &format!("GET /api/daemon/logs HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let trunc_json: Value = serde_json::from_str(&trunc_logs).unwrap();
        assert_eq!(trunc_json["truncated"], true);
        let trunc_text = trunc_json["text"].as_str().unwrap();
        assert!(!trunc_text.contains("first-line-should-be-dropped"));
        assert!(!trunc_text.contains("secret_pw_99"));
        assert!(trunc_text.contains("tail line"));
        assert!(trunc_text.len() <= DAEMON_LOGS_MAX_CHARS);

        // Truncated log without any newline boundary (so prefix could cut inside a secret key)
        // must conservatively drop the incomplete record instead of returning raw partial bytes.
        let mut single_line = "B".repeat(DAEMON_LOGS_MAX_CHARS + 256);
        single_line.push_str("Bearer partial_unredacted_secret");
        std::fs::write(&log_path, single_line.as_bytes()).unwrap();
        let (code, _, single_line_logs) = send_raw_http(
            addr,
            &format!("GET /api/daemon/logs HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let single_json: Value = serde_json::from_str(&single_line_logs).unwrap();
        assert_eq!(single_json["truncated"], true);
        assert_eq!(single_json["text"], "");

        // Empty stdout (edge-node.log) must not mask non-empty stderr (edge-node.err.log),
        // and coexisting non-empty stdout + stderr logs are both surfaced cleanly.
        let err_log_path = dir.join("edge-node.err.log");
        std::fs::write(&log_path, b"").unwrap();
        std::fs::write(&err_log_path, b"stderr diagnostic Bearer err_secret_1\n").unwrap();
        let (code, _, err_only_logs) = send_raw_http(
            addr,
            &format!("GET /api/daemon/logs HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let err_only_json: Value = serde_json::from_str(&err_only_logs).unwrap();
        assert_eq!(err_only_json["source"], "edge-node.err.log");
        let err_only_text = err_only_json["text"].as_str().unwrap();
        assert!(err_only_text.contains("stderr diagnostic"));
        assert!(!err_only_text.contains("err_secret_1"));

        std::fs::write(&log_path, b"stdout line token=stdout_tok_1\n").unwrap();
        let (code, _, both_logs) = send_raw_http(
            addr,
            &format!("GET /api/daemon/logs HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let both_json: Value = serde_json::from_str(&both_logs).unwrap();
        let both_text = both_json["text"].as_str().unwrap();
        assert!(both_text.contains("stdout line"));
        assert!(both_text.contains("stderr diagnostic"));
        assert!(!both_text.contains("stdout_tok_1"));
        assert!(!both_text.contains("err_secret_1"));

        // Pause via HTTP updates persisted EdgeRemoteDesktopBridge capabilities
        let pause_body = r#"{"action":"pause"}"#;
        let (code, _, _) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{pause_body}",
                pause_body.len()
            ),
        )
        .await;
        assert_eq!(code, 200);
        assert!(bridge
            .capabilities()
            .contains(&crate::remote_desktop::REMOTE_DESKTOP_ACCESS_PAUSED_CAPABILITY.to_string()));

        server.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);

        // OpenError::Failed -> 502 open_failed & redacted logs
        let (_tx2, rx2) = watch::channel(false);
        let cb2 = Arc::new(TestCallbacks {
            open_external_result: Err(OpenError::Failed("fail".into())),
            open_settings_result: Err(OpenError::Failed("fail".into())),
            logs_result: Some(Ok(LocalDaemonLogs {
                text: "line1 Bearer supersecret_tok".into(),
                truncated: false,
                source: Some("/bind/my_bind_secret".into()),
            })),
            ..TestCallbacks::default()
        });
        let srv2 = start_local_panel(SocketAddr::from(([127, 0, 0, 1], 0)), cb2, rx2)
            .await
            .unwrap();
        let addr2 = srv2.local_addr();
        let host2 = format!("127.0.0.1:{}", addr2.port());
        let (_, hdrs2, html2) = send_raw_http(
            addr2,
            &format!("GET / HTTP/1.1\r\nHost: {host2}\r\n\r\n"),
        )
        .await;
        let (cookie2, csrf2) = extract_cookie_and_csrf(&hdrs2, &html2);

        let (code, _, log_body) = send_raw_http(
            addr2,
            &format!("GET /api/daemon/logs HTTP/1.1\r\nHost: {host2}\r\nCookie: {cookie2}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        assert!(!log_body.contains("supersecret_tok"));
        assert!(!log_body.contains("my_bind_secret"));
        assert!(log_body.contains("Bearer [REDACTED]"));

        let ext = r#"{"target":"manage"}"#;
        let (code, _, _) = send_raw_http(
            addr2,
            &format!(
                "POST /open-external HTTP/1.1\r\nHost: {host2}\r\nCookie: {cookie2}\r\nOrigin: http://{host2}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf2}\r\nContent-Length: {}\r\n\r\n{ext}",
                ext.len()
            ),
        )
        .await;
        assert_eq!(code, 502);

        let set = r#"{"target":"screenRecording"}"#;
        let (code, _, _) = send_raw_http(
            addr2,
            &format!(
                "POST /open-settings HTTP/1.1\r\nHost: {host2}\r\nCookie: {cookie2}\r\nOrigin: http://{host2}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf2}\r\nContent-Length: {}\r\n\r\n{set}",
                set.len()
            ),
        )
        .await;
        assert_eq!(code, 502);

        srv2.shutdown().await;
    }

    #[tokio::test]
    async fn global_body_limit_rejects_oversized_requests_across_all_routes_preserving_auth_precedence() {
        let (_tx, rx) = watch::channel(false);
        let cb = Arc::new(TestCallbacks::default());
        let server = start_local_panel(SocketAddr::from(([127, 0, 0, 1], 0)), cb.clone(), rx)
            .await
            .unwrap();
        let addr = server.local_addr();
        let host = format!("127.0.0.1:{}", addr.port());

        let (code, hdrs, html) = send_raw_http(
            addr,
            &format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let (cookie, csrf) = extract_cookie_and_csrf(&hdrs, &html);

        let huge_len = MAX_BODY_BYTES + 1;
        let cases: Vec<(&str, String)> = vec![
            (
                "GET /",
                format!("GET / HTTP/1.1\r\nHost: {host}\r\nContent-Length: {huge_len}\r\n\r\n"),
            ),
            (
                "POST /open-window",
                format!(
                    "POST /open-window HTTP/1.1\r\nHost: {host}\r\n{LOCAL_PANEL_OPEN_WINDOW_HEADER}: 1\r\nContent-Length: {huge_len}\r\n\r\n"
                ),
            ),
            (
                "GET /api/state",
                format!(
                    "GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nContent-Length: {huge_len}\r\n\r\n"
                ),
            ),
            (
                "GET /api/daemon/logs",
                format!(
                    "GET /api/daemon/logs HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nContent-Length: {huge_len}\r\n\r\n"
                ),
            ),
            (
                "POST /api/action",
                format!(
                    "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {huge_len}\r\n\r\n"
                ),
            ),
            (
                "POST /api/daemon/action",
                format!(
                    "POST /api/daemon/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {huge_len}\r\n\r\n"
                ),
            ),
            (
                "POST /open-external",
                format!(
                    "POST /open-external HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {huge_len}\r\n\r\n"
                ),
            ),
            (
                "POST /open-settings",
                format!(
                    "POST /open-settings HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {huge_len}\r\n\r\n"
                ),
            ),
        ];
        for (label, req) in cases {
            let (code, _, body) = send_raw_http(addr, &req).await;
            assert_eq!(code, 413, "route {label} must reject oversized body with 413");
            assert_eq!(body, "payload_too_large");
        }
        assert_eq!(cb.open_window_calls.load(Ordering::Acquire), 0);
        assert_eq!(cb.stop_all_calls.load(Ordering::Acquire), 0);

        // Preserve Host (421), cookie (401), and CSRF/Origin (403) precedence even when oversized
        let (code, _, _) = send_raw_http(
            addr,
            &format!("GET / HTTP/1.1\r\nHost: evil.test:43751\r\nContent-Length: {huge_len}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 421);

        let (code, _, _) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nContent-Length: {huge_len}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 401);

        let (code, _, _) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: bad_csrf\r\nContent-Length: {huge_len}\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(code, 403);

        server.shutdown().await;
    }

    #[tokio::test]
    async fn daemon_action_routes_work_with_csrf_validation_and_redaction() {
        struct DaemonCallbacks;
        impl LocalPanelCallbacks for DaemonCallbacks {
            fn public_node_id(&self) -> Option<String> {
                Some("1234567890".into())
            }
            fn server_url(&self) -> String {
                "https://im.example.test/".into()
            }
            fn status(&self) -> BoxFuture<'_, LocalPanelState> {
                Box::pin(async {
                    LocalPanelState {
                        public_node_id: "1234567890".into(),
                        paused: false,
                        connections: vec![],
                        traffic: None,
                        device_name: None,
                        version: None,
                        permissions: None,
                        daemon_full_disk_access: None,
                        server_connection: None,
                        daemon: None,
                        pending_consents: Vec::new(),
                        local_password: None,
                        claim_state: None,
                        qr_claim: None,
                        server_url: None,
                        manage_url: None,
                        share_url: None,
                        local_proximity_unlock: None,
                    }
                })
            }
            fn set_paused(&self, _paused: bool) -> BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn stop_all(&self) -> BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn disconnect(&self, _id: &str) -> BoxFuture<'_, Result<bool, String>> {
                Box::pin(async { Ok(false) })
            }
            fn daemon_action(
                &self,
                action: &str,
                bind_url: Option<&str>,
            ) -> BoxFuture<'_, Result<(), OpenError>> {
                let action = action.to_string();
                let bind = bind_url.map(str::to_string);
                Box::pin(async move {
                    if action == "daemon_restart" {
                        Ok(())
                    } else if action == "daemon_bind" {
                        Err(OpenError::Failed(format!(
                            "failed https://im.example/bind/{}",
                            bind.as_deref().unwrap_or("tok")
                        )))
                    } else {
                        Err(OpenError::NotImplemented)
                    }
                })
            }
        }

        let (_tx, rx) = watch::channel(false);
        let server = start_local_panel(
            SocketAddr::from(([127, 0, 0, 1], 0)),
            Arc::new(DaemonCallbacks),
            rx,
        )
        .await
        .unwrap();
        let addr = server.local_addr();
        let host = format!("127.0.0.1:{}", addr.port());

        let (_, hdrs, html) = send_raw_http(
            addr,
            &format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        )
        .await;
        let (cookie, csrf) = extract_cookie_and_csrf(&hdrs, &html);

        // /api/daemon/action rejects non-daemon actions like "pause"
        let non_daemon = r#"{"action":"pause"}"#;
        let (code, _, _) = send_raw_http(
            addr,
            &format!(
                "POST /api/daemon/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{non_daemon}",
                non_daemon.len()
            ),
        )
        .await;
        assert_eq!(code, 400);

        // Valid daemon_restart -> 200 ok
        let ok_body = r#"{"action":"daemon_restart"}"#;
        let (code, _, body) = send_raw_http(
            addr,
            &format!(
                "POST /api/daemon/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{ok_body}",
                ok_body.len()
            ),
        )
        .await;
        assert_eq!(code, 200);
        assert_eq!(body, r#"{"ok":true}"#);

        // Failed daemon_bind redacts /bind/ secret
        let fail_body = r#"{"action":"daemon_bind","bindUrl":"secret_bind_99"}"#;
        let (code, _, body) = send_raw_http(
            addr,
            &format!(
                "POST /api/daemon/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{fail_body}",
                fail_body.len()
            ),
        )
        .await;
        assert_eq!(code, 500);
        assert!(!body.contains("secret_bind_99"));
        assert!(body.contains("/bind/[REDACTED]"));

        server.shutdown().await;
    }

    #[tokio::test]
    async fn consent_and_local_password_actions_enforce_csrf_and_redact_secrets() {
        struct AuthPwCallbacks {
            consent_result: StdMutex<Result<bool, String>>,
        }
        impl LocalPanelCallbacks for AuthPwCallbacks {
            fn public_node_id(&self) -> Option<String> {
                Some("1234567890".into())
            }
            fn server_url(&self) -> String {
                "https://im.example.test/".into()
            }
            fn status(&self) -> BoxFuture<'_, LocalPanelState> {
                Box::pin(async {
                    LocalPanelState {
                        public_node_id: "1234567890".into(),
                        paused: false,
                        connections: vec![],
                        traffic: None,
                        device_name: None,
                        version: None,
                        permissions: None,
                        daemon_full_disk_access: None,
                        server_connection: None,
                        daemon: None,
                        pending_consents: vec![LocalPanelConsentRequest {
                            approval_id: "appr_ui_1".into(),
                            requester_label: "Carol".into(),
                            mode: "control".into(),
                            created_at: 1_700_000_000_000,
                            deadline_at: 1_700_000_030_000,
                            remaining_ms: 30_000,
                        }],
                        local_password: Some(LocalPanelPasswordState {
                            enabled: true,
                            policy: Some("once".into()),
                            expires_at: None,
                            generation: Some(1),
                            claimed: Some(false),
                            last_error: Some("raw unkeyed secret PlaintextSecret99 rejected".into()),
                            busy: false,
                            has_stored_password: false,
                            remote_control_locked: false,
                        }),
                        claim_state: None,
                        qr_claim: None,
                        server_url: None,
                        manage_url: None,
                        share_url: None,
                        local_proximity_unlock: None,
                    }
                })
            }
            fn set_paused(&self, _paused: bool) -> BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn stop_all(&self) -> BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn disconnect(&self, _id: &str) -> BoxFuture<'_, Result<bool, String>> {
                Box::pin(async { Ok(false) })
            }
            fn respond_local_consent(
                &self,
                _approval_id: &str,
                _decision: &str,
            ) -> BoxFuture<'_, Result<bool, String>> {
                let res = self.consent_result.lock().unwrap().clone();
                Box::pin(async move { res })
            }
            fn set_local_password(
                &self,
                password: String,
                policy: String,
            ) -> BoxFuture<'_, Result<LocalPanelPasswordState, String>> {
                Box::pin(async move {
                    if password.contains("LeakErr") {
                        return Err(format!("bad password={password}"));
                    }
                    Ok(LocalPanelPasswordState {
                        enabled: true,
                        policy: Some(policy),
                        expires_at: None,
                        generation: Some(2),
                        claimed: Some(false),
                        last_error: None,
                        busy: false,
                        has_stored_password: true,
                        remote_control_locked: false,
                    })
                })
            }
            fn clear_local_password(
                &self,
            ) -> BoxFuture<'_, Result<LocalPanelPasswordState, String>> {
                Box::pin(async {
                    Ok(LocalPanelPasswordState {
                        enabled: false,
                        ..Default::default()
                    })
                })
            }
        }

        let callbacks = Arc::new(AuthPwCallbacks {
            consent_result: StdMutex::new(Ok(true)),
        });
        let (_tx, rx) = watch::channel(false);
        let server = start_local_panel(
            SocketAddr::from(([127, 0, 0, 1], 0)),
            callbacks.clone(),
            rx,
        )
        .await
        .unwrap();
        let addr = server.local_addr();
        let host = format!("127.0.0.1:{}", addr.port());

        let (_, hdrs, html) = send_raw_http(
            addr,
            &format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        )
        .await;
        let (cookie, csrf) = extract_cookie_and_csrf(&hdrs, &html);

        // /api/state exposes consent metadata and maps unknown password errors to fixed code without secrets
        let (code, _, state_body) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        assert!(state_body.contains("\"approvalId\":\"appr_ui_1\""));
        assert!(state_body.contains("\"localPassword\""));
        assert!(!state_body.contains("\"password\""));
        assert!(!state_body.contains("PlaintextSecret99"));
        assert!(state_body.contains("\"lastError\":\"local_password_failed\""));

        // Missing CSRF on local_password_set -> 403
        let set_ok = r#"{"action":"local_password_set","password":"ValidSecret1234","policy":"1h"}"#;
        let (code, _, _) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\nContent-Length: {}\r\n\r\n{set_ok}",
                set_ok.len()
            ),
        )
        .await;
        assert_eq!(code, 403);

        // Short password rejected with 400
        let short_pw = r#"{"action":"local_password_set","password":"short","policy":"once"}"#;
        let (code, _, body) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{short_pw}",
                short_pw.len()
            ),
        )
        .await;
        assert_eq!(code, 400);
        assert!(body.contains("password_too_short"));

        // Valid set -> 200 without echoing password
        let (code, _, body) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{set_ok}",
                set_ok.len()
            ),
        )
        .await;
        assert_eq!(code, 200);
        assert!(!body.contains("ValidSecret1234"));
        assert!(body.contains("\"policy\":\"1h\""));

        // Non-alphanumeric password rejected with 400 password_invalid_chars
        let bad_chars_pw = r#"{"action":"local_password_set","password":"Invalid_Secret_123","policy":"once"}"#;
        let (code, _, body) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{bad_chars_pw}",
                bad_chars_pw.len()
            ),
        )
        .await;
        assert_eq!(code, 400);
        assert!(body.contains("password_invalid_chars"));

        // Error maps unkeyed/secret server strings strictly to fixed allowlist error code
        let leak_pw = r#"{"action":"local_password_set","password":"LeakErrSecret99","policy":"once"}"#;
        let (code, _, body) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{leak_pw}",
                leak_pw.len()
            ),
        )
        .await;
        assert_eq!(code, 500);
        assert!(!body.contains("LeakErrSecret99"));
        assert!(body.contains("\"error\":\"local_password_failed\""));

        // Valid clear -> 200
        let clr = r#"{"action":"local_password_clear"}"#;
        let (code, _, body) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{clr}",
                clr.len()
            ),
        )
        .await;
        assert_eq!(code, 200);
        assert!(body.contains("\"enabled\":false"));

        // Valid consent decision -> 200, then expired -> 409
        let dec = r#"{"action":"consent_decision","approvalId":"appr_ui_1","decision":"approved"}"#;
        let (code, _, _) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{dec}",
                dec.len()
            ),
        )
        .await;
        assert_eq!(code, 200);

        *callbacks.consent_result.lock().unwrap() = Err("consent_expired".into());
        let (code, _, body) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{dec}",
                dec.len()
            ),
        )
        .await;
        assert_eq!(code, 409);
        assert!(body.contains("consent_expired"));

        server.shutdown().await;
    }

    #[tokio::test]
    async fn edge_local_panel_exposes_unclaimed_state_and_sanitized_qr_claim_flow() {
        use tokio::net::TcpListener as AsyncTcpListener;

        let dir = std::env::temp_dir().join(format!("imcodes_panel_qr_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };

        let listener = AsyncTcpListener::bind("127.0.0.1:0").await.unwrap();
        let srv_addr = listener.local_addr().unwrap();
        let origin = format!("http://127.0.0.1:{}", srv_addr.port());
        let origin_c = origin.clone();

        let mock_srv = tokio::spawn(async move {
            for idx in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let (status, body) = if idx == 0 {
                    assert!(req.starts_with("POST /api/qr-auth/create "), "{req}");
                    (
                        "201 Created",
                        json!({
                            "sessionId": "qr_panel_sess_1234567890",
                            "qrSecret": "qr_panel_sec_abcdefghijklmnop",
                            "pollSecret": "POLL_SECRET_MUST_NEVER_LEAK_TO_BROWSER",
                            "qrUrl": format!("{origin_c}/qr-auth?s=qr_panel_sess_1234567890&k=qr_panel_sec_abcdefghijklmnop"),
                            "qrDeepLink": "imcodes://qr-auth?s=qr_panel_sess_1234567890&k=qr_panel_sec_abcdefghijklmnop",
                            "expiresAt": 9999999999999u64,
                            "mode": "claim_only",
                        }),
                    )
                } else {
                    assert!(req.starts_with("POST /api/qr-auth/poll "), "{req}");
                    (
                        "200 OK",
                        json!({
                            "ok": true,
                            "status": "confirmed",
                            "claimed": true,
                            "serverId": "srv_panel_unclaimed",
                            "nodeId": "4567890123",
                            "teamId": "team_panel",
                        }),
                    )
                };
                let body_str = serde_json::to_string(&body).unwrap();
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body_str.len(),
                    body_str
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_panel_unclaimed".into(),
            server_url: origin,
            node_id: Some("4567890123".into()),
            token: "DAEMON_TOKEN_MUST_NEVER_LEAK".into(),
            install_id: "inst_panel".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: Some("unclaimed".into()),
        };
        persist_credential_and_identity(&cfg, &cred).unwrap();
        let cred_shared = Arc::new(Mutex::new(cred.clone()));
        let (cred_tx, cred_rx) = watch::channel(cred);
        let (_ws_tx, ws_rx) = watch::channel("connected".to_string());
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(
            crate::remote_desktop::bridge::EdgeRemoteDesktopBridge::new(
                cfg.clone(),
                Arc::clone(&cred_shared),
            ),
        );
        let callbacks = Arc::new(
            EdgeLocalPanelCallbacks::new(dir.clone(), cred_rx.clone(), bridge, ws_rx)
                .with_cred_sync(cfg.clone(), Arc::clone(&cred_shared), cred_tx)
                .with_qr_poll_interval(Duration::from_millis(15)),
        );
        let (_stop_tx, stop_rx) = watch::channel(false);
        let server = start_local_panel(SocketAddr::from(([127, 0, 0, 1], 0)), callbacks, stop_rx)
            .await
            .unwrap();
        let addr = server.local_addr();
        let host = format!("127.0.0.1:{}", addr.port());

        let (code, hdrs, html) = send_raw_http(
            addr,
            &format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let (cookie, csrf) = extract_cookie_and_csrf(&hdrs, &html);

        // Initial state reports claimState = unclaimed
        let (code, _, state_body) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        assert!(state_body.contains("\"claimState\":\"unclaimed\""), "{state_body}");

        // Start QR claim -> creates session & returns SVG geometry without leaking pollSecret or daemon token
        let start_req = r#"{"action":"qr_claim_start"}"#;
        let (code, _, start_body) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{start_req}",
                start_req.len()
            ),
        )
        .await;
        assert_eq!(code, 200, "{start_body}");
        assert!(start_body.contains("\"status\":\"pending\""), "{start_body}");
        assert!(start_body.contains("\"qrPath\":\"M"), "{start_body}");
        assert!(!start_body.contains("POLL_SECRET_MUST_NEVER_LEAK_TO_BROWSER"));
        assert!(!start_body.contains("DAEMON_TOKEN_MUST_NEVER_LEAK"));
        assert!(!start_body.contains("pollSecret"));

        // Wait briefly for poll -> confirmed -> credential & /api/state reflect claimed!
        let mut claimed_seen = false;
        for _ in 0..30 {
            tokio::time::sleep(Duration::from_millis(20)).await;
            let (code, _, body) = send_raw_http(
                addr,
                &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
            )
            .await;
            assert_eq!(code, 200);
            if body.contains("\"claimState\":\"claimed\"") {
                claimed_seen = true;
                assert!(!body.contains("POLL_SECRET_MUST_NEVER_LEAK_TO_BROWSER"));
                assert!(!body.contains("DAEMON_TOKEN_MUST_NEVER_LEAK"));
                break;
            }
        }
        assert!(claimed_seen, "claimState never transitioned to claimed");
        assert!(!crate::enrollment::load_credential(&cfg.credential_path).unwrap().is_unclaimed());

        mock_srv.await.unwrap();
        server.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn unclaimed_panel_hides_qr_and_blocks_start_during_active_remote_connection() {
        struct ToggleConnBridge(StdMutex<Vec<LocalPanelConnection>>);
        impl RemoteDesktopBridge for ToggleConnBridge {
            fn handle_command(&self, _msg_type: &str, _payload: &Value) -> Option<Value> {
                None
            }
            fn local_status_snapshot(
                &self,
            ) -> BoxFuture<'_, crate::extension::LocalRemoteDesktopStatusSnapshot> {
                let conns = self.0.lock().unwrap().clone();
                Box::pin(async move {
                    crate::extension::LocalRemoteDesktopStatusSnapshot {
                        connections: conns,
                        ..Default::default()
                    }
                })
            }
        }

        let dir = std::env::temp_dir().join(format!("imcodes_panel_qr_conn_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_conn_block".into(),
            server_url: "https://app.im.codes".into(),
            node_id: Some("4567890124".into()),
            token: "TOKEN_123".into(),
            install_id: "inst_cb".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: Some("unclaimed".into()),
        };
        let (_cred_tx, cred_rx) = watch::channel(cred);
        let (_ws_tx, ws_rx) = watch::channel("connected".to_string());
        let bridge = Arc::new(ToggleConnBridge(StdMutex::new(vec![LocalPanelConnection {
            id: "rd_1".into(),
            label: "Guest".into(),
            connected_at: 1,
            mode: "control".into(),
            traffic: None,
        }])));
        let callbacks = Arc::new(EdgeLocalPanelCallbacks::new(
            dir.clone(),
            cred_rx,
            bridge.clone(),
            ws_rx,
        ));
        {
            let mut guard = callbacks.qr_claim.lock().await;
            *guard = EdgeQrClaimRuntime {
                status: "pending".to_string(),
                qr_url: Some("https://app.im.codes/qr-auth?s=s1&t=t1".to_string()),
                qr_size: Some(33),
                qr_path: Some("M0 0h1v1H0z".to_string()),
                ..EdgeQrClaimRuntime::default()
            };
        }
        let (_stop_tx, stop_rx) = watch::channel(false);
        let server = start_local_panel(SocketAddr::from(([127, 0, 0, 1], 0)), callbacks, stop_rx)
            .await
            .unwrap();
        let addr = server.local_addr();
        let host = format!("127.0.0.1:{}", addr.port());

        let (code, hdrs, html) = send_raw_http(addr, &format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n")).await;
        assert_eq!(code, 200);
        let (cookie, csrf) = extract_cookie_and_csrf(&hdrs, &html);

        let (code, _, state_body) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        assert!(!state_body.contains("\"qrClaim\""), "{state_body}");

        for action in ["qr_claim_start", "qr_claim_refresh"] {
            let req = format!(r#"{{"action":"{action}"}}"#);
            let (code, _, body) = send_raw_http(
                addr,
                &format!(
                    "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{req}",
                    req.len()
                ),
            )
            .await;
            assert_eq!(code, 409, "{body}");
            assert!(body.contains("qr_claim_blocked_during_remote_session"), "{body}");
        }

        bridge.0.lock().unwrap().clear();
        let (code, _, state_after) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        assert!(state_after.contains("\"qrClaim\""), "{state_after}");

        server.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_panel_reveal_and_remote_control_lock_http_contracts() {
        struct LockPwCallbacks {
            conns: StdMutex<Vec<LocalPanelConnection>>,
            paused: AtomicBool,
            stop_all_called: AtomicBool,
        }
        impl LocalPanelCallbacks for LockPwCallbacks {
            fn public_node_id(&self) -> Option<String> {
                Some("1234567890".into())
            }
            fn server_url(&self) -> String {
                "https://im.example.test/".into()
            }
            fn status(&self) -> BoxFuture<'_, LocalPanelState> {
                let conns = self.conns.lock().unwrap().clone();
                let paused = self.paused.load(std::sync::atomic::Ordering::Acquire);
                let ctrl = conns.iter().any(|c| c.mode == "control");
                Box::pin(async move {
                    LocalPanelState {
                        public_node_id: "1234567890".into(),
                        paused,
                        connections: conns,
                        traffic: None,
                        device_name: None,
                        version: None,
                        permissions: None,
                        daemon_full_disk_access: None,
                        server_connection: None,
                        daemon: None,
                        pending_consents: Vec::new(),
                        local_password: Some(LocalPanelPasswordState {
                            enabled: true,
                            policy: Some("permanent".into()),
                            expires_at: None,
                            generation: Some(4),
                            claimed: Some(false),
                            last_error: None,
                            busy: false,
                            has_stored_password: true,
                            remote_control_locked: ctrl,
                        }),
                        claim_state: None,
                        qr_claim: None,
                        server_url: None,
                        manage_url: None,
                        share_url: None,
                        local_proximity_unlock: None,
                    }
                })
            }
            fn set_paused(&self, paused: bool) -> BoxFuture<'_, Result<(), String>> {
                self.paused.store(paused, std::sync::atomic::Ordering::Release);
                Box::pin(async { Ok(()) })
            }
            fn stop_all(&self) -> BoxFuture<'_, Result<(), String>> {
                self.stop_all_called
                    .store(true, std::sync::atomic::Ordering::Release);
                self.conns.lock().unwrap().clear();
                Box::pin(async { Ok(()) })
            }
            fn disconnect(&self, id: &str) -> BoxFuture<'_, Result<bool, String>> {
                let mut conns = self.conns.lock().unwrap();
                let before = conns.len();
                conns.retain(|c| c.id != id);
                let removed = conns.len() != before;
                Box::pin(async move { Ok(removed) })
            }
            fn set_local_password(
                &self,
                _password: String,
                policy: String,
            ) -> BoxFuture<'_, Result<LocalPanelPasswordState, String>> {
                Box::pin(async move {
                    Ok(LocalPanelPasswordState {
                        enabled: true,
                        policy: Some(policy),
                        generation: Some(5),
                        has_stored_password: true,
                        ..Default::default()
                    })
                })
            }
            fn clear_local_password(&self) -> BoxFuture<'_, Result<LocalPanelPasswordState, String>> {
                Box::pin(async { Ok(LocalPanelPasswordState::default()) })
            }
            fn reveal_local_password(&self) -> BoxFuture<'_, Result<(String, Option<u64>), String>> {
                Box::pin(async { Ok(("StoredDefault99".to_string(), Some(4))) })
            }
        }

        let callbacks = Arc::new(LockPwCallbacks {
            conns: StdMutex::new(vec![LocalPanelConnection {
                id: "conn_view".into(),
                label: "#1".into(),
                connected_at: 1,
                mode: "view".into(),
                traffic: None,
            }]),
            paused: AtomicBool::new(false),
            stop_all_called: AtomicBool::new(false),
        });
        let (_tx, rx) = watch::channel(false);
        let server = start_local_panel(
            SocketAddr::from(([127, 0, 0, 1], 0)),
            callbacks.clone(),
            rx,
        )
        .await
        .unwrap();
        let addr = server.local_addr();
        let host = format!("127.0.0.1:{}", addr.port());
        let (_, hdrs, html) =
            send_raw_http(addr, &format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n")).await;
        let (cookie, csrf) = extract_cookie_and_csrf(&hdrs, &html);

        // View-only connection allows reveal & pause, and /api/state never contains plaintext password
        let (code, _, state_view) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        assert!(state_view.contains("\"hasStoredPassword\":true"));
        assert!(state_view.contains("\"remoteControlLocked\":false"));
        assert!(!state_view.contains("StoredDefault99"));
        assert!(!state_view.contains("\"password\""));

        let reveal_req = r#"{"action":"local_password_reveal"}"#;
        let (code, _, body) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{reveal_req}",
                reveal_req.len()
            ),
        )
        .await;
        assert_eq!(code, 200);
        assert!(body.contains("StoredDefault99"));
        assert!(body.contains("\"generation\":4"));

        // Switch to active control connection -> pause + all password actions return 409 remote_control_locked
        *callbacks.conns.lock().unwrap() = vec![LocalPanelConnection {
            id: "conn_ctrl".into(),
            label: "#2".into(),
            connected_at: 2,
            mode: "control".into(),
            traffic: None,
        }];
        let (code, _, state_ctrl) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        assert!(state_ctrl.contains("\"remoteControlLocked\":true"), "{state_ctrl}");
        assert!(state_ctrl.contains("\"hasStoredPassword\":false"), "{state_ctrl}");
        assert!(!state_ctrl.contains("StoredDefault99"), "{state_ctrl}");
        for req in [
            r#"{"action":"pause"}"#,
            r#"{"action":"local_password_set","password":"NewAlphaPass12","policy":"once"}"#,
            r#"{"action":"local_password_clear"}"#,
            r#"{"action":"local_password_reveal"}"#,
        ] {
            let (code, _, body) = send_raw_http(
                addr,
                &format!(
                    "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{req}",
                    req.len()
                ),
            )
            .await;
            assert_eq!(code, 409, "req={req} body={body}");
            assert!(body.contains("\"remote_control_locked\""), "req={req} body={body}");
        }
        assert!(!callbacks.paused.load(std::sync::atomic::Ordering::Acquire));

        // stop_all / resume still work during active control connection
        let stop_req = r#"{"action":"stop_all"}"#;
        let (code, _, _) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{stop_req}",
                stop_req.len()
            ),
        )
        .await;
        assert_eq!(code, 200);
        assert!(callbacks.stop_all_called.load(std::sync::atomic::Ordering::Acquire));

        server.shutdown().await;
    }

    #[tokio::test]
    async fn local_panel_api_state_emits_and_clears_server_connection_warning() {
        let dir = std::env::temp_dir().join(format!(
            "imcodes-lp-conn-warn-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = crate::config::EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = crate::enrollment::ControlledNodeCredential {
            version: 2,
            server_id: "srv_lp_conn_1".into(),
            server_url: "https://im.example.com:8443/path?tok=sec".into(),
            node_id: Some("5287571493".into()),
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
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(
            crate::remote_desktop::bridge::EdgeRemoteDesktopBridge::new(
                cfg,
                Arc::new(Mutex::new(cred.clone())),
            ),
        );
        let (_cred_tx, cred_rx) = watch::channel(cred);
        let (_ws_tx, ws_rx) = watch::channel("connecting".to_string());
        let (server_conn_tx, server_conn_rx) = watch::channel(None);
        let callbacks = Arc::new(
            EdgeLocalPanelCallbacks::new(dir.clone(), cred_rx, bridge, ws_rx)
                .with_server_connection_rx(server_conn_rx),
        );
        let (_shutdown_tx, shutdown_rx) = watch::channel(false);
        let server = start_local_panel(SocketAddr::from(([127, 0, 0, 1], 0)), callbacks, shutdown_rx)
            .await
            .unwrap();
        let addr = server.local_addr();
        let host = format!("127.0.0.1:{}", addr.port());

        let (code, hdrs, html) = send_raw_http(
            addr,
            &format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let (cookie, _) = extract_cookie_and_csrf(&hdrs, &html);

        // Connected/unset -> /api/state omits serverConnection
        let (code, _, state_none) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let parsed_none: serde_json::Value = serde_json::from_str(&state_none).unwrap();
        assert!(parsed_none.get("serverConnection").is_none(), "{state_none}");

        // Warning published -> /api/state emits serverConnection: { target, reason }
        let _ = server_conn_tx.send(Some(ServerConnectionWarning {
            target: "im.example.com:8443".into(),
            reason: "tls".into(),
        }));
        let (code, _, state_warn) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let parsed_warn: serde_json::Value = serde_json::from_str(&state_warn).unwrap();
        assert_eq!(parsed_warn["serverConnection"]["target"], "im.example.com:8443");
        assert_eq!(parsed_warn["serverConnection"]["reason"], "tls");

        // Cleared -> /api/state omits serverConnection again
        let _ = server_conn_tx.send(None);
        let (code, _, state_cleared) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let parsed_cleared: serde_json::Value = serde_json::from_str(&state_cleared).unwrap();
        assert!(parsed_cleared.get("serverConnection").is_none(), "{state_cleared}");

        server.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn api_state_populates_macos_permissions_without_blocking_and_omits_off_macos() {
        use crate::extension::{LocalRemoteDesktopStatusSnapshot, RemoteDesktopBridge};
        use crate::macos_privacy::{
            MacosExtrasProbeSnapshot, MacosPermissionReadiness, MacosPermissionState,
        };
        use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};

        struct DummyBridge;
        impl RemoteDesktopBridge for DummyBridge {
            fn local_status_snapshot(&self) -> BoxFuture<'_, LocalRemoteDesktopStatusSnapshot> {
                Box::pin(async { LocalRemoteDesktopStatusSnapshot::default() })
            }
        }

        let dir = std::env::temp_dir().join(format!("imcodes_panel_perms_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".into(),
            server_url: "https://im.example.test".into(),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: Some(1),
            bound_user: None,
            claim_state: Some("unclaimed".into()),
        };
        let (_cred_tx, cred_rx) = watch::channel(cred);
        let (_ws_tx, ws_rx) = watch::channel("connected".to_string());
        let clock = Arc::new(AtomicU64::new(100));

        // 1. Slow probe on macOS: initial /api/state returns immediately with unknown permissions.
        let probe_entered = Arc::new(tokio::sync::Notify::new());
        let probe_release = Arc::new(tokio::sync::Notify::new());
        let mac_provider = Arc::new(MacosLocalPanelExtrasProvider::with_probe(
            true,
            {
                let probe_entered = Arc::clone(&probe_entered);
                let probe_release = Arc::clone(&probe_release);
                Arc::new(move || {
                    let probe_entered = Arc::clone(&probe_entered);
                    let probe_release = Arc::clone(&probe_release);
                    Box::pin(async move {
                        probe_entered.notify_one();
                        probe_release.notified().await;
                        MacosExtrasProbeSnapshot {
                            worker_permissions: Some(MacosPermissionReadiness {
                                screen_recording: true,
                                accessibility: false,
                            }),
                            app_full_disk_access: MacosPermissionState::Granted,
                            daemon_full_disk_access: MacosPermissionState::Denied,
                        }
                    })
                })
            },
            {
                let clock = Arc::clone(&clock);
                Arc::new(move || clock.load(AtomicOrdering::SeqCst))
            },
        ));
        let callbacks = Arc::new(
            EdgeLocalPanelCallbacks::new(
                dir.clone(),
                cred_rx.clone(),
                Arc::new(DummyBridge),
                ws_rx.clone(),
            )
            .with_macos_extras_provider(mac_provider),
        );
        let (_tx, rx) = watch::channel(false);
        let server = start_local_panel(SocketAddr::from(([127, 0, 0, 1], 0)), callbacks, rx)
            .await
            .unwrap();
        let addr = server.local_addr();
        let host = format!("127.0.0.1:{}", addr.port());
        let (_, hdrs, html) = send_raw_http(
            addr,
            &format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        )
        .await;
        let (cookie, _) = extract_cookie_and_csrf(&hdrs, &html);

        let started = std::time::Instant::now();
        let (code, _, initial_body) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(code, 200);
        let initial_json: Value = serde_json::from_str(&initial_body).unwrap();
        assert_eq!(initial_json["claimState"], "unclaimed");
        assert_eq!(initial_json["permissions"]["screenRecording"], "unknown");
        assert_eq!(initial_json["permissions"]["accessibility"], "unknown");
        assert_eq!(initial_json["permissions"]["fullDiskAccess"], "unknown");
        assert_eq!(initial_json["daemonFullDiskAccess"], "unknown");

        // Probe is still blocked on probe_release, proving /api/state did not wait for it.
        tokio::time::timeout(Duration::from_secs(2), probe_entered.notified())
            .await
            .expect("probe should have started");
        probe_release.notify_one();

        let poll_deadline = std::time::Instant::now() + Duration::from_secs(2);
        let updated_json = loop {
            let (code, _, updated_body) = send_raw_http(
                addr,
                &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
            )
            .await;
            assert_eq!(code, 200);
            let json: Value = serde_json::from_str(&updated_body).unwrap();
            if json["permissions"]["screenRecording"] == "granted"
                || std::time::Instant::now() >= poll_deadline
            {
                break json;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        assert_eq!(updated_json["permissions"]["screenRecording"], "granted");
        assert_eq!(updated_json["permissions"]["accessibility"], "denied");
        assert_eq!(updated_json["permissions"]["fullDiskAccess"], "granted");
        assert_eq!(updated_json["daemonFullDiskAccess"], "denied");
        server.shutdown().await;

        // 2. Non-macOS omits permissions and daemonFullDiskAccess completely in JSON.
        let non_mac_callbacks = Arc::new(
            EdgeLocalPanelCallbacks::new(dir.clone(), cred_rx, Arc::new(DummyBridge), ws_rx)
                .with_macos_extras_provider(Arc::new(
                    MacosLocalPanelExtrasProvider::disabled_for_test(false),
                )),
        );
        let (_tx2, rx2) = watch::channel(false);
        let srv2 = start_local_panel(SocketAddr::from(([127, 0, 0, 1], 0)), non_mac_callbacks, rx2)
            .await
            .unwrap();
        let addr2 = srv2.local_addr();
        let host2 = format!("127.0.0.1:{}", addr2.port());
        let (_, hdrs2, html2) = send_raw_http(
            addr2,
            &format!("GET / HTTP/1.1\r\nHost: {host2}\r\n\r\n"),
        )
        .await;
        let (cookie2, _) = extract_cookie_and_csrf(&hdrs2, &html2);
        let (code2, _, body2) = send_raw_http(
            addr2,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host2}\r\nCookie: {cookie2}\r\n\r\n"),
        )
        .await;
        assert_eq!(code2, 200);
        let json2: Value = serde_json::from_str(&body2).unwrap();
        assert!(json2.get("permissions").is_none(), "{body2}");
        assert!(json2.get("daemonFullDiskAccess").is_none(), "{body2}");
        srv2.shutdown().await;

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn coding_daemon_inspection_reports_real_user_daemon_and_never_edge_pid_or_version() {
        #[cfg(unix)]
        let test_uid = unsafe { libc::geteuid() };
        #[cfg(not(unix))]
        let test_uid = 501u32;

        let dir = std::env::temp_dir().join(format!("imcodes_panel_daemon_{}", uuid::Uuid::new_v4()));
        let state_dir = dir.join("user-state");
        let bundle_dir = dir.join("bundle");
        let pkg_dir = bundle_dir.join("package");
        let node_bin = if cfg!(target_os = "windows") {
            bundle_dir.join("node.exe")
        } else {
            bundle_dir.join("bin").join("node")
        };
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(node_bin.parent().unwrap()).unwrap();
        std::fs::create_dir_all(pkg_dir.join("dist").join("src")).unwrap();
        std::fs::write(&node_bin, b"node").unwrap();
        std::fs::write(pkg_dir.join("dist").join("src").join("index.js"), b"entry").unwrap();
        std::fs::write(pkg_dir.join("package.json"), r#"{"name":"imcodes","version":"9.9.9-user-daemon"}"#).unwrap();

        std::fs::write(
            state_dir.join("server.json"),
            r#"{"serverId":"srv_user","workerUrl":"https://daemon.example.test:8443"}"#,
        )
        .unwrap();
        std::fs::write(state_dir.join("daemon.pid"), "46543\n").unwrap();
        std::fs::write(
            state_dir.join("daemon-runtime.json"),
            r#"{"pid":46543,"version":"9.9.9-user-daemon","serverLink":{"state":"connected","workerUrl":"https://daemon.example.test:8443"}}"#,
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&node_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
            // Verify standard Linux `umask 002` user-private group permissions (0o775 / 0o664) work cleanly.
            std::fs::set_permissions(&state_dir, std::fs::Permissions::from_mode(0o775)).unwrap();
            for f in ["server.json", "daemon.pid", "daemon-runtime.json"] {
                std::fs::set_permissions(state_dir.join(f), std::fs::Permissions::from_mode(0o664))
                    .unwrap();
            }
        }

        let running_daemon = inspect_coding_daemon_status_with(
            CodingDaemonInspectContext {
                user_state_dir: Some(state_dir.clone()),
                user_name: Some("k".to_string()),
                expected_uid: Some(test_uid),
                user_home: Some(dir.clone()),
                bundle_dirs: Some(vec![bundle_dir.clone()]),
                cli_candidates: Some(vec![]),
                self_pid: std::process::id(),
            },
            move |pid, uid| async move {
                if pid == 46543 && uid == Some(test_uid) {
                    DaemonPidVerifyOutcome::Running
                } else {
                    DaemonPidVerifyOutcome::NotRunning
                }
            },
        )
        .await;
        assert_eq!(running_daemon["running"], true);
        assert_eq!(running_daemon["installed"], true);
        assert_eq!(running_daemon["bound"], true);
        assert_eq!(running_daemon["available"], true);
        assert_eq!(running_daemon["runtimeSource"], "bundle");
        assert_eq!(running_daemon["version"], "9.9.9-user-daemon");
        assert_eq!(running_daemon["pid"], 46543);
        assert_eq!(running_daemon["serverHost"], "daemon.example.test:8443");
        assert_eq!(running_daemon["serverOrigin"], "https://daemon.example.test:8443");
        assert_eq!(running_daemon["connectionState"], "connected");
        assert_eq!(running_daemon["userName"], "k");
        assert_ne!(running_daemon["pid"], json!(std::process::id()));
        assert_ne!(running_daemon["version"], DAEMON_VERSION);

        // Verify /api/state serves the CodingDaemonStatusProvider payload via HTTP
        let cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_edge".into(),
            server_url: "https://edge.example.test".into(),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: Some(1),
            bound_user: None,
            claim_state: Some("claimed".into()),
        };
        let (_cred_tx, cred_rx) = watch::channel(cred);
        let (_ws_tx, ws_rx) = watch::channel("connected".to_string());
        let expected_daemon = running_daemon.clone();
        let daemon_provider = Arc::new(CodingDaemonStatusProvider::with_probe(Arc::new(move || {
            let v = expected_daemon.clone();
            Box::pin(async move { v })
        })));
        struct StaticBridge;
        impl RemoteDesktopBridge for StaticBridge {}
        let panel_callbacks = Arc::new(
            EdgeLocalPanelCallbacks::new(
                dir.clone(),
                cred_rx,
                Arc::new(StaticBridge),
                ws_rx,
            )
            .with_macos_extras_provider(Arc::new(MacosLocalPanelExtrasProvider::disabled_for_test(false)))
            .with_coding_daemon_provider(daemon_provider),
        );
        let (_tx, rx) = watch::channel(false);
        let srv = start_local_panel(SocketAddr::from(([127, 0, 0, 1], 0)), panel_callbacks, rx)
            .await
            .unwrap();
        let addr = srv.local_addr();
        let host = format!("127.0.0.1:{}", addr.port());
        let (_, hdrs, html) = send_raw_http(addr, &format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n")).await;
        let (cookie, _) = extract_cookie_and_csrf(&hdrs, &html);
        let (code, _, body) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let api_json: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(api_json["daemon"]["pid"], 46543);
        assert_eq!(api_json["daemon"]["version"], "9.9.9-user-daemon");
        assert_eq!(api_json["daemon"]["serverHost"], "daemon.example.test:8443");
        srv.shutdown().await;

        // Self PID or dead PID -> running: false, pid omitted, connectionState: disconnected
        let dead_daemon = inspect_coding_daemon_status_with(
            CodingDaemonInspectContext {
                user_state_dir: Some(state_dir.clone()),
                user_name: Some("k".to_string()),
                expected_uid: Some(test_uid),
                user_home: Some(dir.clone()),
                bundle_dirs: Some(vec![bundle_dir.clone()]),
                cli_candidates: Some(vec![]),
                self_pid: 46543,
            },
            |_, _| async { DaemonPidVerifyOutcome::Running },
        )
        .await;
        assert_eq!(dead_daemon["running"], false);
        assert!(dead_daemon.get("pid").is_none());
        assert_eq!(dead_daemon["connectionState"], "disconnected");

        // No active console user -> reason: no_active_user
        let no_user = inspect_coding_daemon_status_with(
            CodingDaemonInspectContext {
                user_state_dir: None,
                user_name: None,
                expected_uid: None,
                user_home: None,
                bundle_dirs: Some(vec![]),
                cli_candidates: Some(vec![]),
                self_pid: std::process::id(),
            },
            |_, _| async { DaemonPidVerifyOutcome::NotRunning },
        )
        .await;
        assert_eq!(no_user["reason"], "no_active_user");
        assert_eq!(no_user["running"], false);
        assert_eq!(no_user["canViewLogs"], false);

        // Symlinked npm/Homebrew CLI + ~/.nvm install + daemon-runtime/current symlink with packageVersion
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            // (a) Stopped symlinked CLI install (`npm install -g` / Homebrew layout): must report
            // installed: true, runtimeSource: "cli", running: false, populated version, no not_installed.
            let prefix = dir.join("homebrew");
            let cli_pkg = prefix.join("lib").join("node_modules").join("imcodes");
            let cli_target = cli_pkg.join("dist").join("src").join("index.js");
            let cli_bin = prefix.join("bin").join("imcodes");
            std::fs::create_dir_all(cli_target.parent().unwrap()).unwrap();
            std::fs::create_dir_all(cli_bin.parent().unwrap()).unwrap();
            std::fs::write(&cli_target, b"#!/usr/bin/env node\n").unwrap();
            std::fs::set_permissions(&cli_target, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::write(
                cli_pkg.join("package.json"),
                r#"{"name":"imcodes","version":"0.1.99-cli"}"#,
            )
            .unwrap();
            std::os::unix::fs::symlink(
                Path::new("..").join("lib").join("node_modules").join("imcodes").join("dist").join("src").join("index.js"),
                &cli_bin,
            )
            .unwrap();

            let stopped_state = dir.join("stopped-cli-state");
            std::fs::create_dir_all(&stopped_state).unwrap();
            std::fs::set_permissions(&stopped_state, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::write(
                stopped_state.join("server.json"),
                r#"{"serverId":"srv_cli","workerUrl":"https://cli.example.test"}"#,
            )
            .unwrap();
            std::fs::set_permissions(
                stopped_state.join("server.json"),
                std::fs::Permissions::from_mode(0o600),
            )
            .unwrap();

            let cli_res = inspect_coding_daemon_status_with(
                CodingDaemonInspectContext {
                    user_state_dir: Some(stopped_state.clone()),
                    user_name: Some("k".to_string()),
                    expected_uid: Some(test_uid),
                    user_home: Some(dir.clone()),
                    bundle_dirs: Some(vec![]),
                    cli_candidates: Some(vec![cli_bin.clone()]),
                    self_pid: std::process::id(),
                },
                |_, _| async { DaemonPidVerifyOutcome::NotRunning },
            )
            .await;
            assert_eq!(cli_res["installed"], true);
            assert_eq!(cli_res["running"], false);
            assert_eq!(cli_res["runtimeSource"], "cli");
            assert_eq!(cli_res["version"], "0.1.99-cli");
            assert!(cli_res.get("reason").is_none());

            // Also verify `~/.nvm/versions/node/*/bin/imcodes` auto-discovery when cli_candidates is None
            let nvm_home = dir.join("nvm-home");
            let nvm_bin_dir = nvm_home.join(".nvm").join("versions").join("node").join("v22.2.0").join("bin");
            let nvm_pkg = nvm_home.join(".nvm").join("versions").join("node").join("v22.2.0").join("lib").join("node_modules").join("imcodes");
            std::fs::create_dir_all(&nvm_bin_dir).unwrap();
            std::fs::create_dir_all(nvm_pkg.join("bin")).unwrap();
            std::fs::write(nvm_pkg.join("bin").join("imcodes.js"), b"#!/usr/bin/env node\n").unwrap();
            std::fs::set_permissions(
                nvm_pkg.join("bin").join("imcodes.js"),
                std::fs::Permissions::from_mode(0o755),
            )
            .unwrap();
            std::fs::write(
                nvm_pkg.join("package.json"),
                r#"{"name":"imcodes","version":"0.1.77-nvm"}"#,
            )
            .unwrap();
            std::os::unix::fs::symlink(
                Path::new("..").join("lib").join("node_modules").join("imcodes").join("bin").join("imcodes.js"),
                nvm_bin_dir.join("imcodes"),
            )
            .unwrap();
            let nvm_res = inspect_coding_daemon_status_with(
                CodingDaemonInspectContext {
                    user_state_dir: Some(stopped_state.clone()),
                    user_name: Some("k".to_string()),
                    expected_uid: Some(test_uid),
                    user_home: Some(nvm_home),
                    bundle_dirs: Some(vec![]),
                    cli_candidates: None,
                    self_pid: std::process::id(),
                },
                |_, _| async { DaemonPidVerifyOutcome::NotRunning },
            )
            .await;
            assert_eq!(nvm_res["installed"], true);
            assert_eq!(nvm_res["runtimeSource"], "cli");
            assert_eq!(nvm_res["version"], "0.1.77-nvm");

            // (b) `daemon-runtime/current` symlink pointing to versioned directory with
            // `daemon-runtime.manifest.json` using `packageVersion` (and no package/package.json).
            let dr_root = dir.join("daemon-runtime");
            let dr_ver = dr_root.join("0.1.88");
            std::fs::create_dir_all(dr_ver.join("bin")).unwrap();
            std::fs::create_dir_all(dr_ver.join("package").join("dist").join("src")).unwrap();
            std::fs::write(dr_ver.join("bin").join("node"), b"node").unwrap();
            std::fs::set_permissions(
                dr_ver.join("bin").join("node"),
                std::fs::Permissions::from_mode(0o755),
            )
            .unwrap();
            std::fs::write(
                dr_ver.join("package").join("dist").join("src").join("index.js"),
                b"entry",
            )
            .unwrap();
            std::fs::write(
                dr_ver.join("daemon-runtime.manifest.json"),
                r#"{"packageVersion":"0.1.88-manifest"}"#,
            )
            .unwrap();
            std::os::unix::fs::symlink(&dr_ver, dr_root.join("current")).unwrap();
            let dr_res = inspect_coding_daemon_status_with(
                CodingDaemonInspectContext {
                    user_state_dir: Some(stopped_state),
                    user_name: Some("k".to_string()),
                    expected_uid: Some(test_uid),
                    user_home: Some(dir.clone()),
                    bundle_dirs: Some(vec![dr_root]),
                    cli_candidates: Some(vec![]),
                    self_pid: std::process::id(),
                },
                |_, _| async { DaemonPidVerifyOutcome::NotRunning },
            )
            .await;
            assert_eq!(dr_res["installed"], true);
            assert_eq!(dr_res["runtimeSource"], "bundle");
            assert_eq!(dr_res["version"], "0.1.88-manifest");
        }

        // Security boundary: wrong-UID ownership, world-writable (0o666) files, world-writable dir (0o777),
        // and symlinks on daemon-runtime.json / server.json / daemon.pid are ALL rejected.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            // Wrong UID -> rejected cleanly
            let wrong_uid = inspect_coding_daemon_status_with(
                CodingDaemonInspectContext {
                    user_state_dir: Some(state_dir.clone()),
                    user_name: Some("k".to_string()),
                    expected_uid: Some(test_uid.wrapping_add(1)),
                    user_home: Some(dir.clone()),
                    bundle_dirs: Some(vec![]),
                    cli_candidates: Some(vec![]),
                    self_pid: std::process::id(),
                },
                |_, _| async { DaemonPidVerifyOutcome::Running },
            )
            .await;
            assert_eq!(wrong_uid["bound"], false);
            assert_eq!(wrong_uid["running"], false);
            assert!(wrong_uid.get("serverHost").is_none());
            assert!(wrong_uid.get("version").is_none());
            assert!(wrong_uid.get("pid").is_none());

            // World-writable files (0o666) -> rejected cleanly
            for f in ["server.json", "daemon-runtime.json", "daemon.pid"] {
                std::fs::set_permissions(state_dir.join(f), std::fs::Permissions::from_mode(0o666))
                    .unwrap();
            }
            let ww_files = inspect_coding_daemon_status_with(
                CodingDaemonInspectContext {
                    user_state_dir: Some(state_dir.clone()),
                    user_name: Some("k".to_string()),
                    expected_uid: Some(test_uid),
                    user_home: Some(dir.clone()),
                    bundle_dirs: Some(vec![]),
                    cli_candidates: Some(vec![]),
                    self_pid: std::process::id(),
                },
                |_, _| async { DaemonPidVerifyOutcome::Running },
            )
            .await;
            assert_eq!(ww_files["bound"], false);
            assert_eq!(ww_files["running"], false);
            assert!(ww_files.get("serverHost").is_none());
            assert!(ww_files.get("version").is_none());
            assert!(ww_files.get("pid").is_none());

            // Restore 0o600 files but make state_dir world-writable (0o777) -> rejected cleanly
            for f in ["server.json", "daemon-runtime.json", "daemon.pid"] {
                std::fs::set_permissions(state_dir.join(f), std::fs::Permissions::from_mode(0o600))
                    .unwrap();
            }
            std::fs::set_permissions(&state_dir, std::fs::Permissions::from_mode(0o777)).unwrap();
            let ww_dir = inspect_coding_daemon_status_with(
                CodingDaemonInspectContext {
                    user_state_dir: Some(state_dir.clone()),
                    user_name: Some("k".to_string()),
                    expected_uid: Some(test_uid),
                    user_home: Some(dir.clone()),
                    bundle_dirs: Some(vec![]),
                    cli_candidates: Some(vec![]),
                    self_pid: std::process::id(),
                },
                |_, _| async { DaemonPidVerifyOutcome::Running },
            )
            .await;
            assert_eq!(ww_dir["bound"], false);
            assert_eq!(ww_dir["running"], false);
            assert!(ww_dir.get("pid").is_none());
            std::fs::set_permissions(&state_dir, std::fs::Permissions::from_mode(0o755)).unwrap();

            // Symlinked daemon-runtime.json / server.json -> rejected safely
            std::fs::remove_file(state_dir.join("server.json")).unwrap();
            std::fs::remove_file(state_dir.join("daemon-runtime.json")).unwrap();
            let outside = dir.join("outside.json");
            std::fs::write(&outside, r#"{"serverId":"x","workerUrl":"https://evil.test","version":"8.8.8","serverLink":{"state":"connected","lastError":"secret"}}"#).unwrap();
            std::os::unix::fs::symlink(&outside, state_dir.join("server.json")).unwrap();
            std::os::unix::fs::symlink(&outside, state_dir.join("daemon-runtime.json")).unwrap();
            let sym_checked = inspect_coding_daemon_status_with(
                CodingDaemonInspectContext {
                    user_state_dir: Some(state_dir.clone()),
                    user_name: Some("k".to_string()),
                    expected_uid: Some(test_uid),
                    user_home: Some(dir.clone()),
                    bundle_dirs: Some(vec![]),
                    cli_candidates: Some(vec![]),
                    self_pid: std::process::id(),
                },
                |_, _| async { DaemonPidVerifyOutcome::NotRunning },
            )
            .await;
            assert_eq!(sym_checked["bound"], false);
            assert!(sym_checked.get("serverHost").is_none());
            assert!(sym_checked.get("version").is_none());
            assert!(sym_checked.get("lastError").is_none());
        }

        // Empty uninstalled host reports installed: false, running: false, never Edge's PID/version
        let empty_dir = dir.join("empty-state");
        std::fs::create_dir_all(&empty_dir).unwrap();
        let uninstalled = inspect_coding_daemon_status_with(
            CodingDaemonInspectContext {
                user_state_dir: Some(empty_dir),
                user_name: Some("k".to_string()),
                expected_uid: Some(test_uid),
                user_home: Some(dir.clone()),
                bundle_dirs: Some(vec![]),
                cli_candidates: Some(vec![]),
                self_pid: std::process::id(),
            },
            |_, _| async { DaemonPidVerifyOutcome::NotRunning },
        )
        .await;
        assert_eq!(uninstalled["installed"], false);
        assert_eq!(uninstalled["running"], false);
        assert_eq!(uninstalled["reason"], "not_installed");
        assert!(uninstalled.get("pid").is_none());
        assert!(uninstalled.get("version").is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn edge_local_panel_exposes_server_url_and_guides_rebind_without_writing_credentials() {
        let dir = std::env::temp_dir().join(format!(
            "imcodes_panel_switch_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = crate::config::EdgeConfig {
            credential_path: crate::config::default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let initial_cred = ControlledNodeCredential {
            version: 2,
            server_id: "srv_default_old".into(),
            server_url: "https://app.im.codes".into(),
            node_id: Some("1122334455".into()),
            token: "old-secret-tok".into(),
            install_id: "inst_old".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: Some("Edge Node".into()),
            enrolled_at: None,
            bound_user: Some("k".into()),
            claim_state: Some("unclaimed".into()),
        };
        persist_credential_and_identity(&cfg, &initial_cred).unwrap();

        let cred_shared = Arc::new(Mutex::new(initial_cred.clone()));
        let (cred_tx, cred_rx) = watch::channel(initial_cred);
        let (_ws_tx, ws_rx) = watch::channel("connected".to_string());
        let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(
            crate::remote_desktop::bridge::EdgeRemoteDesktopBridge::new(
                cfg.clone(),
                Arc::clone(&cred_shared),
            ),
        );
        let opened_urls: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let opened_urls_hook = Arc::clone(&opened_urls);
        let callbacks = Arc::new(
            EdgeLocalPanelCallbacks::new(dir.clone(), cred_rx.clone(), bridge, ws_rx)
                .with_cred_sync(cfg.clone(), Arc::clone(&cred_shared), cred_tx)
                .with_open_rebind_portal_hook(move |origin| {
                    let opened_urls_hook = Arc::clone(&opened_urls_hook);
                    Box::pin(async move {
                        opened_urls_hook.lock().await.push(origin);
                        Ok(())
                    })
                }),
        );

        let (_stop_tx, stop_rx) = watch::channel(false);
        let server = start_local_panel(
            SocketAddr::from(([127, 0, 0, 1], 0)),
            callbacks,
            stop_rx,
        )
        .await
        .unwrap();
        let addr = server.local_addr();
        let host = format!("127.0.0.1:{}", addr.port());

        let (code, hdrs, html) = send_raw_http(
            addr,
            &format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        assert!(html.contains("settingsServerForm"));
        assert!(html.contains("claimSwitchServerBtn"));
        let (cookie, csrf) = extract_cookie_and_csrf(&hdrs, &html);

        let (code, _, state_before) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let state_before_json: Value = serde_json::from_str(&state_before).unwrap();
        assert_eq!(state_before_json["serverUrl"], "https://app.im.codes");

        // Direct credential-overwrite action must remain closed.
        let legacy_direct = r#"{"action":"switch_server","serverUrl":"https://custom.imcodes.example"}"#;
        let (code, _, legacy_body) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{legacy_direct}",
                legacy_direct.len()
            ),
        )
        .await;
        assert_eq!(code, 400);
        assert!(legacy_body.contains("invalid_action"));
        assert!(opened_urls.lock().await.is_empty());

        // Invalid URL -> 400
        let bad_req = r#"{"action":"open_rebind_portal","serverUrl":"ftp://invalid"}"#;
        let (code, _, bad_body) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{bad_req}",
                bad_req.len()
            ),
        )
        .await;
        assert_eq!(code, 400);
        assert!(bad_body.contains("invalid_server_url"));
        assert!(opened_urls.lock().await.is_empty());

        // Valid target server -> opens authorized rebind entry in browser WITHOUT mutating disk or in-memory credentials.
        let ok_req = r#"{"action":"open_rebind_portal","serverUrl":"https://custom.imcodes.example/path"}"#;
        let (code, _, ok_body) = send_raw_http(
            addr,
            &format!(
                "POST /api/action HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{ok_req}",
                ok_req.len()
            ),
        )
        .await;
        assert_eq!(code, 200, "{ok_body}");
        assert_eq!(*opened_urls.lock().await, vec!["https://custom.imcodes.example"]);

        let (code, _, state_after) = send_raw_http(
            addr,
            &format!("GET /api/state HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let state_after_json: Value = serde_json::from_str(&state_after).unwrap();
        assert_eq!(state_after_json["serverUrl"], "https://app.im.codes");
        assert_eq!(state_after_json["publicNodeId"], "1122334455");
        assert_eq!(cred_rx.borrow().server_url, "https://app.im.codes");

        let disk_cred = crate::enrollment::load_credential(&cfg.credential_path).unwrap();
        assert_eq!(disk_cred.server_id, "srv_default_old");
        assert_eq!(disk_cred.server_url, "https://app.im.codes");
        let disk_pub: Value = serde_json::from_slice(&std::fs::read(cfg.public_identity_path()).unwrap()).unwrap();
        assert_eq!(disk_pub["nodeId"], "1122334455");
        assert_eq!(disk_pub["serverUrl"], "https://app.im.codes");

        server.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn open_settings_returns_502_open_failed_when_callback_fails() {
        let callbacks = Arc::new(TestCallbacks {
            open_settings_result: Err(OpenError::Failed("macos_no_active_aqua_user".to_string())),
            ..Default::default()
        });
        let (_stop_tx, stop_rx) = watch::channel(false);
        let server = start_local_panel(
            SocketAddr::from(([127, 0, 0, 1], 0)),
            callbacks,
            stop_rx,
        )
        .await
        .unwrap();
        let addr = server.local_addr();
        let host = format!("127.0.0.1:{}", addr.port());
        let (code, hdrs, html) = send_raw_http(
            addr,
            &format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n"),
        )
        .await;
        assert_eq!(code, 200);
        let (cookie, csrf) = extract_cookie_and_csrf(&hdrs, &html);

        let body = r#"{"target":"accessibility"}"#;
        let (code, _, resp_body) = send_raw_http(
            addr,
            &format!(
                "POST {LOCAL_PANEL_OPEN_SETTINGS_PATH} HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nOrigin: http://{host}\r\n{LOCAL_PANEL_CSRF_HEADER}: {csrf}\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            ),
        )
        .await;
        assert_eq!(code, 502);
        assert_eq!(resp_body, "open_failed");
        server.shutdown().await;
    }
}
