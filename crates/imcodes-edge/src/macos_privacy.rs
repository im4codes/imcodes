//! macOS live TCC permission probes, cached local-panel extras, and sequential post-install
//! onboarding (`aiDesk.to by IM.codes.app`).
//!
//! Two distinct Full Disk Access identities are kept strictly separate:
//! - `permissions.fullDiskAccess`: belongs to the signed `aiDesk.to by IM.codes.app` bundle,
//!   checked via verified app preflight (`aidesk-agent --aidesk-fs-request` on
//!   `/Library/Application Support/com.apple.TCC`) when running as root with a signed bundle
//!   advertising `AideskFsDelegateVersion` (`1`) + `list`; falls back to `"unknown"` when
//!   unavailable, unsigned, non-root, or unverified.
//! - `daemonFullDiskAccess`: belongs to the user-session FULL coding daemon (`node`), read from
//!   the console user's `fda-status.json` AND cross-checked against an active candidate PID from
//!   `daemon.pid` / `daemon-runtime.json` verified as a live coding daemon owned by that console
//!   user. `imcodes-edge` MUST NOT treat its own `TCC.db` access as the coding daemon's FDA state;
//!   missing/stale/dead-PID/mismatched records yield `"unknown"`.

use serde::Deserialize;
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const MACOS_AIDESK_APPLICATION_PATH: &str = "/Applications/aiDesk.to by IM.codes.app";
pub const MACOS_PERMISSION_ONBOARDING_PENDING_FILE: &str = "macos-permission-onboarding.pending";
pub const MACOS_FDA_STATUS_FILE: &str = "fda-status.json";
pub const MACOS_DAEMON_PID_FILE: &str = "daemon.pid";
pub const MACOS_DAEMON_RUNTIME_FILE: &str = "daemon-runtime.json";
pub const MACOS_AIDESK_UI_READINESS_FILE: &str = "permission-readiness.json";
pub const MACOS_FDA_PROBE_PATH: &str = "/Library/Application Support/com.apple.TCC/TCC.db";
pub const CONTROLLED_NODE_SKIP_POST_INSTALL_ONBOARDING_ENV: &str =
    "IMCODES_SKIP_POST_INSTALL_ONBOARDING";
pub const IMCODES_HOME_ENV: &str = "IMCODES_HOME";

pub const PENDING_SETUP_PROBE_RETRY_MS: u64 = 4_000;
pub const PENDING_SETUP_PROBE_READY_TTL_MS: u64 = 30_000;

const PERMISSION_READINESS_TIMEOUT: Duration = Duration::from_secs(8);
const PERMISSION_READINESS_MAX_OUTPUT_BYTES: usize = 64 * 1024;
const SIGNATURE_CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const SIGNATURE_CHECK_MAX_OUTPUT_BYTES: usize = 16 * 1024;
const PS_CHECK_TIMEOUT: Duration = Duration::from_secs(2);
const PS_CHECK_MAX_OUTPUT_BYTES: usize = 16 * 1024;
const ONBOARDING_OPEN_TIMEOUT: Duration = Duration::from_secs(10);
const ONBOARDING_INSTALL_BUDGET: Duration = Duration::from_secs(12);
const PROBE_REFRESH_BUDGET: Duration = Duration::from_secs(20);
const FS_DELEGATE_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const FS_DELEGATE_MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const FS_DELEGATE_REQUEST_TTL_MS: u64 = 10_000;
const FS_DELEGATE_STALE_REQUEST_MS: u64 = 60_000;
const AIDESK_FS_DELEGATE_INFO_PLIST_VERSION_KEY: &str = "AideskFsDelegateVersion";
const AIDESK_FS_DELEGATE_INFO_PLIST_OPS_KEY: &str = "AideskFsDelegateOps";
const AIDESK_FS_DELEGATE_REQUEST_FLAG: &str = "--aidesk-fs-request";
const AIDESK_FS_DELEGATE_TRUSTED_CHAIN_START: &str = "/private/var/run/imcodes-node";
const AIDESK_FS_DELEGATE_RUNTIME_ROOT: &str = "/private/var/run/imcodes-node/fs-delegate";
const MAX_FDA_STATUS_BYTES: u64 = 64 * 1024;
const MAX_UI_READINESS_BYTES: u64 = 4 * 1024;
const UI_READINESS_MAX_AGE_MS: u64 = 90_000;
const UI_READINESS_MAX_FUTURE_SKEW_MS: u64 = 5_000;
const MAX_DAEMON_PID_BYTES: u64 = 1024;
const MAX_DAEMON_RUNTIME_BYTES: u64 = 512 * 1024;
const MAX_INFO_PLIST_BYTES: u64 = 512 * 1024;

#[cfg(unix)]
use crate::remote_desktop::ipc::{
    MacosAquaUserSession, MACOS_AIDESK_BUNDLE_ID, MACOS_AIDESK_EXECUTABLE,
    MACOS_AIDESK_RESPONSIBLE_APP_PATH,
};

#[cfg(not(unix))]
pub const MACOS_AIDESK_RESPONSIBLE_APP_PATH: &str =
    "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MacosPermissionState {
    Granted,
    Denied,
    Unknown,
}

impl MacosPermissionState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Granted => "granted",
            Self::Denied => "denied",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MacosPermissionReadiness {
    pub screen_recording: bool,
    pub accessibility: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MacosUiPermissionReadiness {
    pub worker_permissions: MacosPermissionReadiness,
    pub app_full_disk_access: MacosPermissionState,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct MacosLocalPanelExtras {
    pub permissions: Option<BTreeMap<String, String>>,
    pub daemon_full_disk_access: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MacosExtrasProbeSnapshot {
    pub worker_permissions: Option<MacosPermissionReadiness>,
    pub app_full_disk_access: MacosPermissionState,
    pub daemon_full_disk_access: MacosPermissionState,
}

impl Default for MacosExtrasProbeSnapshot {
    fn default() -> Self {
        Self {
            worker_permissions: None,
            app_full_disk_access: MacosPermissionState::Unknown,
            daemon_full_disk_access: MacosPermissionState::Unknown,
        }
    }
}

/// Returns `true` when live macOS TCC probing is enabled (macOS host and NOT scoped via
/// non-empty `IMCODES_HOME`).
pub fn is_live_macos_privacy_probe_allowed(is_macos: bool, imcodes_home_env: Option<&str>) -> bool {
    is_macos && imcodes_home_env.map(str::trim).filter(|s| !s.is_empty()).is_none()
}

/// Builds `permissions` and `daemonFullDiskAccess` matching `buildLocalPanelExtras` in
/// `src/node/local-panel-extras.ts`.
///
/// Explicit `None` readiness keeps `screenRecording` and `accessibility` as `"unknown"` and
/// never infers grant/denial from other worker state. Off macOS returns `None` for both fields.
pub fn build_local_panel_extras(
    is_macos: bool,
    readiness: Option<MacosPermissionReadiness>,
    app_full_disk_access: MacosPermissionState,
    daemon_full_disk_access: MacosPermissionState,
) -> MacosLocalPanelExtras {
    if !is_macos {
        return MacosLocalPanelExtras {
            permissions: None,
            daemon_full_disk_access: None,
        };
    }
    let screen_recording = match readiness {
        Some(r) if r.screen_recording => MacosPermissionState::Granted,
        Some(_) => MacosPermissionState::Denied,
        None => MacosPermissionState::Unknown,
    };
    let accessibility = match readiness {
        Some(r) if r.accessibility => MacosPermissionState::Granted,
        Some(_) => MacosPermissionState::Denied,
        None => MacosPermissionState::Unknown,
    };
    let mut permissions = BTreeMap::new();
    permissions.insert(
        "screenRecording".to_string(),
        screen_recording.as_str().to_string(),
    );
    permissions.insert(
        "accessibility".to_string(),
        accessibility.as_str().to_string(),
    );
    permissions.insert(
        "fullDiskAccess".to_string(),
        app_full_disk_access.as_str().to_string(),
    );
    MacosLocalPanelExtras {
        permissions: Some(permissions),
        daemon_full_disk_access: Some(daemon_full_disk_access.as_str().to_string()),
    }
}

/// Parses JSON emitted by `aidesk-agent --aidesk-permission-readiness`.
pub fn parse_aidesk_permission_readiness_json(raw: &str) -> Option<MacosPermissionReadiness> {
    let val: serde_json::Value = serde_json::from_str(raw.trim()).ok()?;
    let obj = val.as_object()?;
    let screen_recording = obj.get("screenRecording")?.as_bool()?;
    let accessibility = obj.get("accessibility")?.as_bool()?;
    Some(MacosPermissionReadiness {
        screen_recording,
        accessibility,
    })
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MacosFdaStatusRecord {
    pub version: u64,
    pub checked_at_ms: f64,
    pub pid: u32,
    pub node_path: String,
    pub node_kind: String,
    pub daemon: String,
    pub pane: String,
}

/// Validates and parses the user's `fda-status.json` written by the FULL coding daemon.
pub fn parse_macos_fda_status_record(raw: &str) -> Option<(MacosFdaStatusRecord, MacosPermissionState)> {
    let rec: MacosFdaStatusRecord = serde_json::from_str(raw).ok()?;
    if rec.version != 1
        || !rec.checked_at_ms.is_finite()
        || rec.pid == 0
        || rec.node_path.is_empty()
        || !matches!(
            rec.node_kind.as_str(),
            "homebrew" | "version_manager" | "system_package" | "other"
        )
        || !matches!(
            rec.pane.as_str(),
            "granted" | "denied" | "no_server" | "unknown"
        )
    {
        return None;
    }
    let daemon_state = match rec.daemon.as_str() {
        "granted" => MacosPermissionState::Granted,
        "denied" => MacosPermissionState::Denied,
        "unknown" => MacosPermissionState::Unknown,
        _ => return None,
    };
    Some((rec, daemon_state))
}

/// Checks whether an XML `Info.plist` advertises the FS delegate `list` op for `protocolVersion == 1`.
pub fn plist_supports_fs_delegate_list(plist: &str) -> bool {
    let Some(ver) = extract_plist_integer(plist, AIDESK_FS_DELEGATE_INFO_PLIST_VERSION_KEY) else {
        return false;
    };
    if ver != 1 {
        return false;
    }
    let Some(ops) = extract_plist_string(plist, AIDESK_FS_DELEGATE_INFO_PLIST_OPS_KEY) else {
        return false;
    };
    ops.split_whitespace().any(|op| op == "list")
}

fn extract_plist_integer(plist: &str, key: &str) -> Option<u64> {
    let needle = format!("<key>{key}</key>");
    let start = plist.find(&needle)? + needle.len();
    let rest = plist[start..].trim_start();
    let after_open = rest.strip_prefix("<integer>")?;
    let end = after_open.find("</integer>")?;
    let digits = after_open[..end].trim();
    if digits.is_empty() || digits.len() > 4 {
        return None;
    }
    digits.parse::<u64>().ok()
}

fn extract_plist_string<'a>(plist: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("<key>{key}</key>");
    let start = plist.find(&needle)? + needle.len();
    let rest = plist[start..].trim_start();
    let after_open = rest.strip_prefix("<string>")?;
    let end = after_open.find("</string>")?;
    let val = after_open[..end].trim();
    if val.is_empty() || val.len() > 64 {
        return None;
    }
    Some(val)
}

fn hex_decode_utf8(hex: &str) -> Option<String> {
    if hex.is_empty() || hex.len() % 2 != 0 {
        return None;
    }
    if !hex
        .bytes()
        .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    let bytes = hex.as_bytes();
    for pair in bytes.chunks_exact(2) {
        let hi = (pair[0] as char).to_digit(16)? as u8;
        let lo = (pair[1] as char).to_digit(16)? as u8;
        out.push((hi << 4) | lo);
    }
    String::from_utf8(out).ok()
}

fn is_valid_reason_token(reason: &str) -> bool {
    !reason.is_empty()
        && reason.len() <= 64
        && reason
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_'))
}

fn is_valid_meta_field(token: &str) -> bool {
    token == "-"
        || (!token.is_empty() && token.len() <= 16 && token.bytes().all(|b| b.is_ascii_digit()))
}

/// Strictly parses stdout of `aidesk-agent --aidesk-fs-request <req>` (`IMCODES-FS-V1`) matching
/// `parseMacosFsDelegateAnswer` in `shared/macos-fs-delegate.ts:174-213`.
///
/// Only well-formed `error permission_denied` maps to `Denied`; well-formed `realpath` + `entries`
/// matching `end <count> <0|1>` maps to `Granted`; `permission_unknown` or ANY invalid framing,
/// malformed hex, mismatched entry count, extra lines after `end`, or `\r` maps to `Unknown`.
pub fn parse_aidesk_fs_delegate_fda_outcome(stdout: &str) -> MacosPermissionState {
    if stdout.contains('\r') {
        return MacosPermissionState::Unknown;
    }
    let mut lines: Vec<&str> = stdout.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    if lines.first().copied() != Some("IMCODES-FS-V1") {
        return MacosPermissionState::Unknown;
    }
    if lines.len() == 2 {
        if let Some(reason) = lines[1].strip_prefix("error ") {
            if !is_valid_reason_token(reason) {
                return MacosPermissionState::Unknown;
            }
            return match reason {
                "permission_denied" => MacosPermissionState::Denied,
                _ => MacosPermissionState::Unknown,
            };
        }
    }

    let mut real_path: Option<String> = None;
    let mut entry_count: usize = 0;
    let mut meta_mode: Option<bool> = None;
    let mut end_count: Option<usize> = None;

    for &line in &lines[1..] {
        if end_count.is_some() {
            return MacosPermissionState::Unknown;
        }
        if let Some(hex_path) = line.strip_prefix("realpath ") {
            if real_path.is_some() {
                return MacosPermissionState::Unknown;
            }
            let Some(decoded) = hex_decode_utf8(hex_path) else {
                return MacosPermissionState::Unknown;
            };
            if decoded.is_empty() || decoded.contains('\0') {
                return MacosPermissionState::Unknown;
            }
            real_path = Some(decoded);
        } else if let Some(rest) = line.strip_prefix("entry ") {
            let parts: Vec<&str> = rest.split(' ').collect();
            if parts.len() != 2 && parts.len() != 5 {
                return MacosPermissionState::Unknown;
            }
            if !matches!(parts[0], "d" | "f" | "o") {
                return MacosPermissionState::Unknown;
            }
            let Some(name) = hex_decode_utf8(parts[1]) else {
                return MacosPermissionState::Unknown;
            };
            if name.is_empty() || name.contains('/') || name.contains('\0') {
                return MacosPermissionState::Unknown;
            }
            let has_meta = parts.len() == 5;
            if has_meta && (!is_valid_meta_field(parts[2]) || !is_valid_meta_field(parts[3]) || !is_valid_meta_field(parts[4])) {
                return MacosPermissionState::Unknown;
            }
            if let Some(prev_mode) = meta_mode {
                if prev_mode != has_meta {
                    return MacosPermissionState::Unknown;
                }
            } else {
                meta_mode = Some(has_meta);
            }
            entry_count += 1;
        } else if let Some(rest) = line.strip_prefix("end ") {
            let parts: Vec<&str> = rest.split(' ').collect();
            if parts.len() != 2 {
                return MacosPermissionState::Unknown;
            }
            if parts[0].is_empty()
                || parts[0].len() > 9
                || !parts[0].bytes().all(|b| b.is_ascii_digit())
            {
                return MacosPermissionState::Unknown;
            }
            if !matches!(parts[1], "0" | "1") {
                return MacosPermissionState::Unknown;
            }
            let Ok(parsed_count) = parts[0].parse::<usize>() else {
                return MacosPermissionState::Unknown;
            };
            end_count = Some(parsed_count);
        } else {
            return MacosPermissionState::Unknown;
        }
    }

    match (real_path, end_count) {
        (Some(_), Some(cnt)) if cnt == entry_count => MacosPermissionState::Granted,
        _ => MacosPermissionState::Unknown,
    }
}

/// Resolves the target user's state dir matching `imcodesStateDirForHome(home, env)`.
pub fn resolve_macos_state_dir_for_home(
    home: &Path,
    imcodes_home_env: Option<&str>,
    process_home: Option<&Path>,
) -> PathBuf {
    if let Some(raw) = imcodes_home_env.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(proc_home) = process_home {
            if home == proc_home {
                return PathBuf::from(raw);
            }
        }
    }
    home.join(".imcodes")
}

pub(crate) fn non_empty_trimmed_env(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub(crate) fn current_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone)]
struct CachedExtrasState {
    checked_at_ms: Option<u64>,
    in_flight: bool,
    snapshot: MacosExtrasProbeSnapshot,
}

type ExtrasProbeFn =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = MacosExtrasProbeSnapshot> + Send>> + Send + Sync>;
type NowMsFn = Arc<dyn Fn() -> u64 + Send + Sync>;

/// Non-blocking cached provider for macOS local-panel permission extras.
///
/// `/api/state` calls `snapshot_and_maybe_refresh()` synchronously so HTTP handlers never wait on
/// subprocess probes (`launchctl` / `codesign` / `aidesk-agent` / `ps`). Refreshes run in the
/// background with a bounded timeout (`PROBE_REFRESH_BUDGET`), `4s` retry when incomplete or
/// unavailable, and `30s` TTL when all app permissions are granted and the coding daemon is not
/// denied.
pub struct MacosLocalPanelExtrasProvider {
    is_macos: bool,
    state: Arc<Mutex<CachedExtrasState>>,
    probe_fn: ExtrasProbeFn,
    now_ms: NowMsFn,
    refresh_budget: Duration,
}

struct InFlightResetGuard {
    state: Arc<Mutex<CachedExtrasState>>,
    committed: bool,
}

impl Drop for InFlightResetGuard {
    fn drop(&mut self) {
        if !self.committed {
            if let Ok(mut guard) = self.state.lock() {
                guard.in_flight = false;
            }
        }
    }
}

impl MacosLocalPanelExtrasProvider {
    pub fn production() -> Self {
        Self::with_probe(
            cfg!(target_os = "macos"),
            Arc::new(|| {
                let imcodes_home = non_empty_trimmed_env(IMCODES_HOME_ENV);
                Box::pin(probe_live_macos_panel_extras_with_scope(imcodes_home))
            }),
            Arc::new(current_epoch_ms),
        )
    }

    #[cfg(test)]
    pub fn disabled_for_test(is_macos: bool) -> Self {
        Self::with_probe(
            is_macos,
            Arc::new(|| Box::pin(async { MacosExtrasProbeSnapshot::default() })),
            Arc::new(current_epoch_ms),
        )
    }

    pub fn with_probe(is_macos: bool, probe_fn: ExtrasProbeFn, now_ms: NowMsFn) -> Self {
        Self {
            is_macos,
            state: Arc::new(Mutex::new(CachedExtrasState {
                checked_at_ms: None,
                in_flight: false,
                snapshot: MacosExtrasProbeSnapshot::default(),
            })),
            probe_fn,
            now_ms,
            refresh_budget: PROBE_REFRESH_BUDGET,
        }
    }

    #[cfg(test)]
    pub fn with_probe_budget(
        is_macos: bool,
        probe_fn: ExtrasProbeFn,
        now_ms: NowMsFn,
        refresh_budget: Duration,
    ) -> Self {
        let mut s = Self::with_probe(is_macos, probe_fn, now_ms);
        s.refresh_budget = refresh_budget;
        s
    }

    pub fn snapshot_and_maybe_refresh(&self) -> MacosLocalPanelExtras {
        if !self.is_macos {
            return build_local_panel_extras(
                false,
                None,
                MacosPermissionState::Unknown,
                MacosPermissionState::Unknown,
            );
        }

        let now = (self.now_ms)();
        let (snapshot, should_spawn) = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let snap = guard.snapshot;
            let ttl = if snap
                .worker_permissions
                .is_some_and(|r| r.screen_recording && r.accessibility)
                && snap.app_full_disk_access == MacosPermissionState::Granted
                && snap.daemon_full_disk_access != MacosPermissionState::Denied
            {
                PENDING_SETUP_PROBE_READY_TTL_MS
            } else {
                PENDING_SETUP_PROBE_RETRY_MS
            };
            let expired = match guard.checked_at_ms {
                None => true,
                Some(checked) => now.saturating_sub(checked) >= ttl,
            };
            let spawn_now = expired && !guard.in_flight;
            if spawn_now {
                guard.in_flight = true;
            }
            (snap, spawn_now)
        };

        if should_spawn {
            let state_ref = Arc::clone(&self.state);
            let probe = Arc::clone(&self.probe_fn);
            let now_fn = Arc::clone(&self.now_ms);
            let budget = self.refresh_budget;
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    let mut reset_guard = InFlightResetGuard {
                        state: Arc::clone(&state_ref),
                        committed: false,
                    };
                    let fresh = tokio::time::timeout(budget, probe())
                        .await
                        .unwrap_or_default();
                    let completed_at = now_fn();
                    if let Ok(mut guard) = state_ref.lock() {
                        guard.snapshot = fresh;
                        guard.checked_at_ms = Some(completed_at);
                        guard.in_flight = false;
                        reset_guard.committed = true;
                    }
                });
            } else if let Ok(mut guard) = self.state.lock() {
                guard.in_flight = false;
            }
        }

        build_local_panel_extras(
            true,
            snapshot.worker_permissions,
            snapshot.app_full_disk_access,
            snapshot.daemon_full_disk_access,
        )
    }
}

pub fn resolve_installed_macos_aidesk_app_path_with<F>(
    candidates: &[&str],
    is_unlinked_dir: F,
) -> Option<PathBuf>
where
    F: Fn(&Path) -> bool,
{
    for candidate in candidates {
        let p = Path::new(candidate);
        if is_unlinked_dir(p) {
            return Some(p.to_path_buf());
        }
    }
    None
}

pub(crate) fn is_unlinked_directory(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|m| !m.file_type().is_symlink() && m.is_dir())
        .unwrap_or(false)
}

pub fn default_macos_aidesk_app_candidates() -> [&'static str; 2] {
    [MACOS_AIDESK_RESPONSIBLE_APP_PATH, MACOS_AIDESK_APPLICATION_PATH]
}

/// Runs an external command asynchronously with `.kill_on_drop(true)` and an explicit bounded
/// timeout, killing and reaping the child immediately on timeout so no worker thread blocks and
/// no timed-out process survives as an orphan.
#[cfg(unix)]
pub(crate) async fn run_bounded_async_command(
    program: &str,
    args: &[String],
    timeout: Duration,
    max_output_bytes: usize,
) -> Result<(String, String), String> {
    use tokio::io::AsyncReadExt;
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("cmd_spawn_failed:{program}:{e}"))?;

    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let read_stdout = async {
        let mut buf = Vec::new();
        if let Some(ref mut pipe) = stdout_pipe {
            let mut chunk = pipe.take((max_output_bytes + 1) as u64);
            let _ = chunk.read_to_end(&mut buf).await;
        }
        buf
    };
    let read_stderr = async {
        let mut buf = Vec::new();
        if let Some(ref mut pipe) = stderr_pipe {
            let mut chunk = pipe.take((max_output_bytes + 1) as u64);
            let _ = chunk.read_to_end(&mut buf).await;
        }
        buf
    };

    let wait_and_read = async {
        let (out_bytes, err_bytes, status) = tokio::join!(read_stdout, read_stderr, child.wait());
        (out_bytes, err_bytes, status)
    };

    let (out_bytes, err_bytes, status_res) = match tokio::time::timeout(timeout, wait_and_read).await
    {
        Ok(res) => res,
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(format!("cmd_timeout:{program}"));
        }
    };

    let status = status_res.map_err(|e| format!("cmd_wait_failed:{program}:{e}"))?;
    if out_bytes.len() > max_output_bytes || err_bytes.len() > max_output_bytes {
        return Err(format!("cmd_output_too_large:{program}"));
    }
    let stdout = String::from_utf8_lossy(&out_bytes).into_owned();
    let stderr = String::from_utf8_lossy(&err_bytes).into_owned();
    if !status.success() {
        let msg = stderr.trim();
        return Err(if msg.is_empty() {
            format!("cmd_status:{program}:{status}")
        } else {
            format!("cmd_failed:{program}:{msg}")
        });
    }
    Ok((stdout, stderr))
}

#[cfg(target_os = "macos")]
pub(crate) async fn resolve_probe_console_user_session() -> Option<MacosAquaUserSession> {
    use crate::remote_desktop::ipc::{
        resolve_macos_aqua_user_session_for_ui_or_probe_with, RealMacosSystemCommandRunner,
    };
    use std::os::unix::fs::MetadataExt;
    let runner = RealMacosSystemCommandRunner;
    let console_uid = std::fs::metadata("/dev/console").ok().map(|m| m.uid());
    resolve_macos_aqua_user_session_for_ui_or_probe_with(console_uid, &runner)
        .await
        .ok()
}

#[cfg(unix)]
async fn validate_macos_app_bundle_paths_async(app_path: PathBuf) -> Result<PathBuf, String> {
    tokio::task::spawn_blocking(move || {
        let meta = match std::fs::symlink_metadata(&app_path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Err("macos_remote_desktop_responsible_app_unavailable".to_string());
            }
            Err(_) => {
                return Err("macos_remote_desktop_responsible_app_untrusted".to_string());
            }
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
            return Err("macos_remote_desktop_responsible_app_untrusted".to_string());
        }
        let canonical_app = std::fs::canonicalize(&app_path)
            .map_err(|_| "macos_remote_desktop_responsible_app_unavailable".to_string())?;
        let exec_path = canonical_app
            .join("Contents")
            .join("MacOS")
            .join(MACOS_AIDESK_EXECUTABLE);
        let exec_meta = std::fs::symlink_metadata(&exec_path)
            .map_err(|_| "macos_remote_desktop_responsible_app_unavailable".to_string())?;
        if exec_meta.file_type().is_symlink() || !exec_meta.file_type().is_file() {
            return Err("macos_remote_desktop_responsible_app_untrusted".to_string());
        }
        let resolved_exec = std::fs::canonicalize(&exec_path)
            .map_err(|_| "macos_remote_desktop_responsible_app_untrusted".to_string())?;
        if !resolved_exec.starts_with(canonical_app.join("Contents").join("MacOS"))
            || resolved_exec != exec_path
        {
            return Err("macos_remote_desktop_responsible_app_untrusted".to_string());
        }
        Ok(canonical_app)
    })
    .await
    .map_err(|e| format!("verify_join_err:{e}"))?
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) trait AsyncMacosAppVerifier: Send + Sync {
    fn verify_codesign<'a>(
        &'a self,
        canonical_app_path: &'a Path,
        expected_team_id: &'a str,
        expected_designated_requirement: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>>;
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy)]
struct RealAsyncMacosAppVerifier;

#[cfg(target_os = "macos")]
impl AsyncMacosAppVerifier for RealAsyncMacosAppVerifier {
    fn verify_codesign<'a>(
        &'a self,
        canonical_app_path: &'a Path,
        expected_team_id: &'a str,
        expected_designated_requirement: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>> {
        Box::pin(async move {
            let app_str = canonical_app_path.to_string_lossy().into_owned();
            let req_flag = format!("-R={expected_designated_requirement}");
            run_bounded_async_command(
                "/usr/bin/codesign",
                &[
                    "--verify".to_string(),
                    "--deep".to_string(),
                    "--strict".to_string(),
                    req_flag,
                    app_str.clone(),
                ],
                SIGNATURE_CHECK_TIMEOUT,
                SIGNATURE_CHECK_MAX_OUTPUT_BYTES,
            )
            .await
            .map_err(|_| "macos_remote_desktop_responsible_app_identity_mismatch".to_string())?;

            let (dv_stdout, dv_stderr) = run_bounded_async_command(
                "/usr/bin/codesign",
                &["-dvv".to_string(), app_str],
                SIGNATURE_CHECK_TIMEOUT,
                SIGNATURE_CHECK_MAX_OUTPUT_BYTES,
            )
            .await
            .map_err(|_| "macos_remote_desktop_responsible_app_identity_mismatch".to_string())?;

            let expected_team_line = format!("TeamIdentifier={expected_team_id}");
            if !dv_stdout
                .lines()
                .chain(dv_stderr.lines())
                .any(|l| l.trim() == expected_team_line)
            {
                return Err("macos_remote_desktop_responsible_app_team_mismatch".to_string());
            }
            Ok(())
        })
    }
}

#[cfg(unix)]
async fn verify_macos_app_bundle_async(
    app_path: &Path,
    verifier: &dyn AsyncMacosAppVerifier,
) -> Result<PathBuf, String> {
    let canonical_app = validate_macos_app_bundle_paths_async(app_path.to_path_buf()).await?;
    let team_id = crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID;
    let expected_req = crate::remote_desktop::artifact::apple_designated_requirement(
        MACOS_AIDESK_BUNDLE_ID,
        team_id,
    );
    verifier
        .verify_codesign(&canonical_app, team_id, &expected_req)
        .await?;
    Ok(canonical_app)
}

#[cfg(target_os = "macos")]
async fn run_verified_aidesk_app_command(
    canonical_app_path: &Path,
    user: &MacosAquaUserSession,
    args: &[&str],
    timeout: Duration,
    max_output_bytes: usize,
) -> Result<String, String> {
    use crate::remote_desktop::ipc::{MACOS_ENV_PATH, MACOS_LAUNCHCTL_PATH, MACOS_SUDO_PATH};
    let exec_path = canonical_app_path
        .join("Contents")
        .join("MacOS")
        .join(MACOS_AIDESK_EXECUTABLE);

    let (program, cmd_args) = if crate::config::is_effective_root() {
        let mut cmd_args = vec![
            "asuser".to_string(),
            user.uid.to_string(),
            MACOS_SUDO_PATH.to_string(),
            "-n".to_string(),
            "-u".to_string(),
            user.name.clone(),
            MACOS_ENV_PATH.to_string(),
            format!("HOME={}", user.home),
            format!("TMPDIR={}", user.temp_dir),
            exec_path.to_string_lossy().into_owned(),
        ];
        for arg in args {
            cmd_args.push((*arg).to_string());
        }
        (MACOS_LAUNCHCTL_PATH, cmd_args)
    } else {
        if unsafe { libc::geteuid() } != user.uid {
            return Err("macos_user_mismatch".to_string());
        }
        let cmd_args = args.iter().map(|s| (*s).to_string()).collect();
        (exec_path.to_str().ok_or("invalid_exec_path")?, cmd_args)
    };

    let (stdout, _stderr) =
        run_bounded_async_command(program, &cmd_args, timeout, max_output_bytes).await?;
    Ok(stdout)
}

#[cfg(unix)]
pub(crate) async fn probe_macos_aidesk_app_permission_readiness_with<
    FVerify,
    FutVerify,
    FUser,
    FutUser,
    FExec,
    FutExec,
>(
    is_macos: bool,
    candidates: &[&str],
    verify_app: FVerify,
    resolve_user: FUser,
    exec_app: FExec,
) -> Option<MacosPermissionReadiness>
where
    FVerify: FnOnce(PathBuf) -> FutVerify,
    FutVerify: Future<Output = Result<PathBuf, String>>,
    FUser: FnOnce() -> FutUser,
    FutUser: Future<Output = Option<MacosAquaUserSession>>,
    FExec: FnOnce(PathBuf, MacosAquaUserSession) -> FutExec,
    FutExec: Future<Output = Result<String, String>>,
{
    if !is_macos {
        return None;
    }
    let candidate = resolve_installed_macos_aidesk_app_path_with(candidates, is_unlinked_directory)?;
    let canonical_app = verify_app(candidate).await.ok()?;
    let user = resolve_user().await?;
    let stdout = exec_app(canonical_app, user).await.ok()?;
    parse_aidesk_permission_readiness_json(&stdout)
}

#[cfg(target_os = "macos")]
fn log_macos_privacy_probe_diagnostic_once(slot: &'static std::sync::Mutex<Option<String>>, key: &str) {
    if let Ok(mut guard) = slot.lock() {
        if guard.as_deref() != Some(key) {
            eprintln!("imcodes-edge: macos privacy probe diagnostic: {key}");
            *guard = Some(key.to_string());
        }
    }
}

#[cfg(target_os = "macos")]
async fn probe_macos_aidesk_app_permission_readiness_for_user(
    user: &MacosAquaUserSession,
) -> Option<MacosPermissionReadiness> {
    static LAST_DIAG: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
    let verifier = RealAsyncMacosAppVerifier;
    let Some(candidate) = resolve_installed_macos_aidesk_app_path_with(
        &default_macos_aidesk_app_candidates(),
        is_unlinked_directory,
    ) else {
        log_macos_privacy_probe_diagnostic_once(&LAST_DIAG, "readiness:app_not_found");
        return None;
    };
    let canonical_app = match verify_macos_app_bundle_async(&candidate, &verifier).await {
        Ok(path) => path,
        Err(err) => {
            log_macos_privacy_probe_diagnostic_once(&LAST_DIAG, &format!("readiness:verify:{err}"));
            return None;
        }
    };
    let stdout = match run_verified_aidesk_app_command(
        &canonical_app,
        user,
        &["--aidesk-permission-readiness"],
        PERMISSION_READINESS_TIMEOUT,
        PERMISSION_READINESS_MAX_OUTPUT_BYTES,
    )
    .await
    {
        Ok(out) => out,
        Err(err) => {
            log_macos_privacy_probe_diagnostic_once(&LAST_DIAG, &format!("readiness:exec:{err}"));
            return None;
        }
    };
    let parsed = parse_aidesk_permission_readiness_json(&stdout);
    if parsed.is_none() {
        log_macos_privacy_probe_diagnostic_once(&LAST_DIAG, "readiness:unparseable_output");
    } else if let Ok(mut guard) = LAST_DIAG.lock() {
        *guard = None;
    }
    parsed
}

fn read_safe_contained_small_utf8_with_policy(
    dir: &Path,
    file_name: &str,
    expected_uid: Option<u32>,
    reject_mode_bits: u32,
    max_bytes: u64,
) -> Option<String> {
    if file_name.is_empty()
        || file_name == "."
        || file_name == ".."
        || file_name.contains('/')
        || file_name.contains('\\')
    {
        return None;
    }
    #[cfg(unix)]
    {
        use std::io::Read;
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        use std::os::unix::io::FromRawFd;

        let dir_meta = std::fs::symlink_metadata(dir).ok()?;
        if dir_meta.file_type().is_symlink()
            || !dir_meta.is_dir()
            || (dir_meta.permissions().mode() & reject_mode_bits) != 0
        {
            return None;
        }
        if let Some(uid) = expected_uid {
            if dir_meta.uid() != uid {
                return None;
            }
        }
        let leaf = dir.join(file_name);
        let lstat = std::fs::symlink_metadata(&leaf).ok()?;
        if lstat.file_type().is_symlink()
            || !lstat.is_file()
            || lstat.len() > max_bytes
            || (lstat.permissions().mode() & reject_mode_bits) != 0
        {
            return None;
        }
        if let Some(uid) = expected_uid {
            if lstat.uid() != uid {
                return None;
            }
        }
        let c_leaf = std::ffi::CString::new(leaf.to_str()?).ok()?;
        let raw_fd = unsafe {
            libc::open(
                c_leaf.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
            )
        };
        if raw_fd < 0 {
            return None;
        }
        let file = unsafe { std::fs::File::from_raw_fd(raw_fd) };
        let opened = file.metadata().ok()?;
        if !opened.is_file()
            || opened.len() > max_bytes
            || opened.dev() != lstat.dev()
            || opened.ino() != lstat.ino()
            || (opened.permissions().mode() & reject_mode_bits) != 0
        {
            return None;
        }
        if let Some(uid) = expected_uid {
            if opened.uid() != uid {
                return None;
            }
        }
        let mut buf = String::new();
        file.take(max_bytes + 1).read_to_string(&mut buf).ok()?;
        if buf.len() as u64 > max_bytes {
            return None;
        }
        Some(buf)
    }
    #[cfg(not(unix))]
    {
        let _ = (expected_uid, reject_mode_bits);
        if !is_unlinked_directory(dir) {
            return None;
        }
        let leaf = dir.join(file_name);
        let lstat = std::fs::symlink_metadata(&leaf).ok()?;
        if lstat.file_type().is_symlink() || !lstat.is_file() || lstat.len() > max_bytes {
            return None;
        }
        let file = std::fs::File::open(&leaf).ok()?;
        let opened = file.metadata().ok()?;
        if !opened.is_file() || opened.len() > max_bytes {
            return None;
        }
        use std::io::Read;
        let mut buf = String::new();
        file.take(max_bytes + 1).read_to_string(&mut buf).ok()?;
        if buf.len() as u64 > max_bytes {
            return None;
        }
        Some(buf)
    }
}

pub(crate) fn read_safe_contained_small_utf8_for_owner(
    state_dir: &Path,
    file_name: &str,
    expected_uid: Option<u32>,
    max_bytes: u64,
) -> Option<String> {
    read_safe_contained_small_utf8_with_policy(state_dir, file_name, expected_uid, 0o002, max_bytes)
}

#[cfg(unix)]
pub(crate) fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if rc == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// Reads candidate live coding-daemon PIDs from `<user_state_dir>/daemon.pid` and
/// `<user_state_dir>/daemon-runtime.json`, matching `local-daemon-control.ts:1478-1485`.
pub fn read_candidate_coding_daemon_pids(
    user_state_dir: &Path,
    expected_uid: Option<u32>,
) -> Vec<u32> {
    let mut pids = Vec::new();
    if let Some(raw_pid) = read_safe_contained_small_utf8_for_owner(
        user_state_dir,
        MACOS_DAEMON_PID_FILE,
        expected_uid,
        MAX_DAEMON_PID_BYTES,
    ) {
        if let Ok(pid) = raw_pid.trim().parse::<u32>() {
            if pid > 0 {
                pids.push(pid);
            }
        }
    }
    if let Some(raw_rt) = read_safe_contained_small_utf8_for_owner(
        user_state_dir,
        MACOS_DAEMON_RUNTIME_FILE,
        expected_uid,
        MAX_DAEMON_RUNTIME_BYTES,
    ) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw_rt) {
            if let Some(pid_u64) = val.get("pid").and_then(|v| v.as_u64()) {
                if let Ok(pid) = u32::try_from(pid_u64) {
                    if pid > 0 && !pids.contains(&pid) {
                        pids.push(pid);
                    }
                }
            }
        }
    }
    pids
}

pub fn parse_ps_coding_daemon_match(ps_stdout: &str, expected_uid: u32) -> bool {
    let trimmed = ps_stdout.trim();
    if trimmed.is_empty() {
        return false;
    }
    let mut parts = trimmed.splitn(2, char::is_whitespace);
    let Some(uid_raw) = parts.next() else {
        return false;
    };
    let Ok(proc_uid) = uid_raw.trim().parse::<u32>() else {
        return false;
    };
    if proc_uid != expected_uid {
        return false;
    }
    let Some(cmd) = parts.next().map(str::trim) else {
        return false;
    };
    is_coding_daemon_command(cmd)
}

fn basename_lower(path: &str) -> String {
    path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase()
}

fn is_node_runtime_basename(base: &str) -> bool {
    if matches!(base, "nodejs" | "bun" | "tsx") {
        return true;
    }
    match base.strip_prefix("node") {
        Some("") => true,
        Some(rest) => {
            rest.starts_with(|c: char| c.is_ascii_digit() || c == '.')
                || ((rest.starts_with('-') || rest.starts_with('_'))
                    && rest[1..].starts_with(|c: char| c.is_ascii_digit() || c == 'v'))
        }
        None => false,
    }
}

fn has_arg_separator(prefix: &str) -> bool {
    let bytes = prefix.as_bytes();
    for i in 1..bytes.len().saturating_sub(1) {
        if bytes[i].is_ascii_whitespace() && matches!(bytes[i + 1], b'-' | b'/') {
            return true;
        }
    }
    false
}

/// Extracts arg 0 (supports executable paths containing spaces by scanning token boundaries
/// before any ` -` flag or ` /` separate path argument).
fn extract_cmd_exe(cmd: &str) -> Option<&str> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    for i in 1..=bytes.len() {
        let at_boundary = i == bytes.len() || bytes[i].is_ascii_whitespace();
        if !at_boundary {
            continue;
        }
        let cand = &trimmed[..i];
        if has_arg_separator(cand) {
            break;
        }
        let base = basename_lower(cand);
        if is_node_runtime_basename(&base)
            || matches!(base.as_str(), "imcodes" | "daemon-runtime" | "imcodes-edge")
        {
            return Some(cand);
        }
    }
    None
}

fn is_daemon_role_args(rest: &str) -> bool {
    let mut positional: Vec<String> = Vec::new();
    for raw in rest.split_whitespace() {
        let lower = raw.to_ascii_lowercase();
        if lower.starts_with('-') {
            if matches!(lower.as_str(), "-h" | "--help" | "-v" | "--version") {
                return false;
            }
            continue;
        }
        positional.push(lower);
    }
    match positional.as_slice() {
        [] => true,
        [cmd] => matches!(cmd.as_str(), "start" | "daemon"),
        _ => false,
    }
}

/// Strictly inspects the executable + script entrypoint + subcommand arguments of a `ps` command
/// line against `shared/macos-daemon-launch.ts` (`bin/imcodes-launch.mjs start --foreground` and
/// supported direct entrypoints), excluding `memory mcp` / non-daemon CLI invocations and
/// `imcodes-edge` even if a PID was recycled.
pub(crate) fn is_coding_daemon_command(cmd: &str) -> bool {
    let trimmed = cmd.trim();
    let Some(exe) = extract_cmd_exe(trimmed) else {
        return false;
    };
    let exe_lower = basename_lower(exe);
    if exe_lower == "imcodes-edge" {
        return false;
    }

    // 1. Direct binary invocation (`imcodes` or `daemon-runtime`, optional spaces in install path).
    if matches!(exe_lower.as_str(), "imcodes" | "daemon-runtime") {
        let rest = &trimmed[exe.len()..];
        return is_daemon_role_args(rest);
    }

    // 2. Node/runtime invocation running `bin/imcodes-launch.mjs` bootstrap or direct daemon entry.
    if !is_node_runtime_basename(&exe_lower) {
        return false;
    }

    let after_exe = &trimmed[exe.len()..];
    let after_exe_lower = after_exe.to_ascii_lowercase();
    const ENTRY_SUFFIXES: [&str; 8] = [
        "bin/imcodes-launch.mjs",
        "dist/src/index.js",
        "src/index.ts",
        "bin/imcodes.js",
        "bin/imcodes",
        "daemon-runtime.mjs",
        "daemon-runtime.js",
        "daemon-runtime",
    ];

    for suffix in ENTRY_SUFFIXES {
        let mut search_from = 0usize;
        while let Some(rel) = after_exe_lower[search_from..].find(suffix) {
            let idx = search_from + rel;
            let end = idx + suffix.len();
            let left_ok = idx == 0
                || matches!(after_exe_lower.as_bytes()[idx - 1], b'/' | b' ' | b'\t');
            let right_ok =
                end == after_exe_lower.len() || after_exe_lower.as_bytes()[end].is_ascii_whitespace();
            if left_ok && right_ok {
                let script_context = &after_exe_lower[..end];
                if !script_context.contains("memory-mcp")
                    && !script_context.contains("mcp-server")
                    && !script_context.contains(".log")
                {
                    let rest = &after_exe[end..];
                    return is_daemon_role_args(rest);
                }
            }
            search_from = end;
        }
    }

    false
}

#[cfg(target_os = "macos")]
pub(crate) async fn verify_coding_daemon_pid_on_macos(pid: u32, expected_uid: u32) -> bool {
    if pid == 0 || pid == std::process::id() || !is_pid_alive(pid) {
        return false;
    }
    let Ok((stdout, _stderr)) = run_bounded_async_command(
        "/bin/ps",
        &[
            "-p".to_string(),
            pid.to_string(),
            "-o".to_string(),
            "uid=,command=".to_string(),
        ],
        PS_CHECK_TIMEOUT,
        PS_CHECK_MAX_OUTPUT_BYTES,
    )
    .await
    else {
        return false;
    };
    parse_ps_coding_daemon_match(&stdout, expected_uid)
}

/// Probes the FULL coding daemon's FDA status (`daemonFullDiskAccess`) from the console user's
/// `fda-status.json`, cross-checking `record.pid` against the verified running coding daemon PID
/// resolved from `daemon.pid` / `daemon-runtime.json`.
pub async fn probe_macos_daemon_full_disk_access_with<FVerifyPid, FutVerify>(
    is_macos: bool,
    user_state_dir: &Path,
    expected_uid: u32,
    self_pid: u32,
    verify_daemon_pid: FVerifyPid,
) -> MacosPermissionState
where
    FVerifyPid: Fn(u32, u32) -> FutVerify,
    FutVerify: Future<Output = bool>,
{
    if !is_macos {
        return MacosPermissionState::Unknown;
    }
    let Some(raw) = read_safe_contained_small_utf8_for_owner(
        user_state_dir,
        MACOS_FDA_STATUS_FILE,
        Some(expected_uid),
        MAX_FDA_STATUS_BYTES,
    ) else {
        return MacosPermissionState::Unknown;
    };
    let Some((record, daemon_state)) = parse_macos_fda_status_record(&raw) else {
        return MacosPermissionState::Unknown;
    };
    let candidate_pids = read_candidate_coding_daemon_pids(user_state_dir, Some(expected_uid));
    let mut verified_running_pid: Option<u32> = None;
    for candidate_pid in candidate_pids {
        if candidate_pid != self_pid && verify_daemon_pid(candidate_pid, expected_uid).await {
            verified_running_pid = Some(candidate_pid);
            break;
        }
    }
    match verified_running_pid {
        Some(active_pid) if active_pid == record.pid => daemon_state,
        _ => MacosPermissionState::Unknown,
    }
}

#[cfg(target_os = "macos")]
async fn probe_macos_daemon_full_disk_access_for_user(
    user: &MacosAquaUserSession,
) -> MacosPermissionState {
    let imcodes_home = non_empty_trimmed_env(IMCODES_HOME_ENV);
    let proc_home = non_empty_trimmed_env("HOME").map(PathBuf::from);
    let state_dir = resolve_macos_state_dir_for_home(
        Path::new(&user.home),
        imcodes_home.as_deref(),
        proc_home.as_deref(),
    );
    let uid = user.uid;
    probe_macos_daemon_full_disk_access_with(
        true,
        &state_dir,
        uid,
        std::process::id(),
        verify_coding_daemon_pid_on_macos,
    )
    .await
}

#[cfg(unix)]
fn hex_encode_bytes(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Safely creates (with explicit `mode`) or opens an existing directory using `O_RDONLY | O_DIRECTORY | O_NOFOLLOW`
/// without EVER modifying permissions/ownership of pre-existing paths or following symlinks.
/// Permission/ownership adjustment via `fchmod` / `fchown` occurs strictly on newly created directories.
#[cfg(unix)]
fn open_or_create_unlinked_dir_fd(
    dir: &Path,
    mode: u32,
    new_owner: Option<(u32, u32)>,
) -> Result<std::fs::File, String> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    use std::os::unix::io::AsRawFd;

    let mut created = false;
    match std::fs::DirBuilder::new().mode(mode).create(dir) {
        Ok(()) => created = true,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(format!("create_dir_failed:{e}")),
    }

    let handle = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(dir)
        .map_err(|e| format!("open_dir_nofollow_failed:{e}"))?;
    let meta = handle
        .metadata()
        .map_err(|e| format!("fstat_dir_failed:{e}"))?;
    if !meta.is_dir() {
        return Err("not_a_directory".to_string());
    }

    if created {
        let fd = handle.as_raw_fd();
        unsafe {
            let _ = libc::fchmod(fd, mode as libc::mode_t);
        }
        if let Some((uid, gid)) = new_owner {
            if uid != 0 {
                unsafe {
                    let _ = libc::fchown(fd, uid as libc::uid_t, gid as libc::gid_t);
                }
            }
        }
    }
    Ok(handle)
}

#[cfg(unix)]
fn sweep_stale_fs_requests_in_dir_fd(dir_fd: libc::c_int, dir: &Path, now_ms: u64) {
    use std::ffi::CString;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if !name_str.ends_with(".req") {
            continue;
        }
        let Ok(c_name) = CString::new(name_str) else {
            continue;
        };
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::fstatat(
                dir_fd,
                c_name.as_ptr(),
                &mut st as *mut libc::stat,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if rc != 0 || (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
            continue;
        }
        let mtime_ms = (st.st_mtime as u64).saturating_mul(1000);
        if now_ms.saturating_sub(mtime_ms) > FS_DELEGATE_STALE_REQUEST_MS {
            unsafe {
                let _ = libc::unlinkat(dir_fd, c_name.as_ptr(), 0);
            }
        }
    }
}

#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn probe_macos_app_full_disk_access_with<
    FVerify,
    FutVerify,
    FUser,
    FutUser,
    FExec,
    FutExec,
>(
    is_macos: bool,
    is_effective_root: bool,
    candidates: &[&str],
    verify_app: FVerify,
    resolve_user: FUser,
    runtime_root: &Path,
    trusted_chain_start: &Path,
    required_owner_uid: u32,
    now_ms: u64,
    nonce: &str,
    exec_app: FExec,
) -> MacosPermissionState
where
    FVerify: FnOnce(PathBuf) -> FutVerify,
    FutVerify: Future<Output = Result<PathBuf, String>>,
    FUser: FnOnce() -> FutUser,
    FutUser: Future<Output = Option<MacosAquaUserSession>>,
    FExec: FnOnce(PathBuf, MacosAquaUserSession, String) -> FutExec,
    FutExec: Future<Output = Result<String, String>>,
{
    use std::ffi::CString;
    use std::io::Write;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::os::unix::io::{AsRawFd, FromRawFd};

    if !is_macos || !is_effective_root {
        return MacosPermissionState::Unknown;
    }
    let Some(app_candidate) =
        resolve_installed_macos_aidesk_app_path_with(candidates, is_unlinked_directory)
    else {
        return MacosPermissionState::Unknown;
    };
    let Ok(canonical_app) = verify_app(app_candidate).await else {
        return MacosPermissionState::Unknown;
    };
    let contents_dir = canonical_app.join("Contents");
    let Some(plist) =
        read_safe_contained_small_utf8_for_owner(&contents_dir, "Info.plist", None, MAX_INFO_PLIST_BYTES)
    else {
        return MacosPermissionState::Unknown;
    };
    if !plist_supports_fs_delegate_list(&plist) {
        return MacosPermissionState::Unknown;
    }
    let Some(user) = resolve_user().await else {
        return MacosPermissionState::Unknown;
    };

    let req_dir = runtime_root.join(user.uid.to_string());
    let mut req_dir_file: Option<std::fs::File> = None;
    for target in [trusted_chain_start, runtime_root, req_dir.as_path()] {
        let Ok(file) = open_or_create_unlinked_dir_fd(target, 0o755, None) else {
            return MacosPermissionState::Unknown;
        };
        let Ok(meta) = file.metadata() else {
            return MacosPermissionState::Unknown;
        };
        if !meta.is_dir()
            || meta.uid() != required_owner_uid
            || (meta.permissions().mode() & 0o022) != 0
        {
            return MacosPermissionState::Unknown;
        }
        req_dir_file = Some(file);
    }
    let Some(req_dir_handle) = req_dir_file else {
        return MacosPermissionState::Unknown;
    };
    let dir_fd = req_dir_handle.as_raw_fd();

    sweep_stale_fs_requests_in_dir_fd(dir_fd, &req_dir, now_ms);
    let req_name = format!("{nonce}.req");
    let Ok(c_req_name) = CString::new(req_name.as_str()) else {
        return MacosPermissionState::Unknown;
    };
    let tcc_dir = Path::new(MACOS_FDA_PROBE_PATH)
        .parent()
        .unwrap_or_else(|| Path::new("/Library/Application Support/com.apple.TCC"));
    let path_hex = hex_encode_bytes(tcc_dir.to_string_lossy().as_bytes());
    let body = format!(
        "v=1\nop=list\npath_hex={path_hex}\ncreated_ms={now_ms}\nexpires_ms={}\nnonce={nonce}\n",
        now_ms.saturating_add(FS_DELEGATE_REQUEST_TTL_MS)
    );

    let raw_fd = unsafe {
        libc::openat(
            dir_fd,
            c_req_name.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o644 as libc::c_uint,
        )
    };
    if raw_fd < 0 {
        return MacosPermissionState::Unknown;
    }
    let mut req_file = unsafe { std::fs::File::from_raw_fd(raw_fd) };
    unsafe {
        let _ = libc::fchmod(req_file.as_raw_fd(), 0o644);
    }
    let write_ok = req_file.write_all(body.as_bytes()).is_ok();
    drop(req_file);
    if !write_ok {
        unsafe {
            let _ = libc::unlinkat(dir_fd, c_req_name.as_ptr(), 0);
        }
        return MacosPermissionState::Unknown;
    }

    let req_arg = req_dir.join(&req_name).to_string_lossy().into_owned();
    let res = exec_app(canonical_app, user, req_arg).await;
    unsafe {
        let _ = libc::unlinkat(dir_fd, c_req_name.as_ptr(), 0);
    }
    drop(req_dir_handle);

    match res {
        Ok(stdout) => parse_aidesk_fs_delegate_fda_outcome(&stdout),
        Err(_) => MacosPermissionState::Unknown,
    }
}

#[cfg(target_os = "macos")]
async fn probe_macos_app_full_disk_access_for_user(
    user: &MacosAquaUserSession,
) -> MacosPermissionState {
    static LAST_FDA_DIAG: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
    let verifier = RealAsyncMacosAppVerifier;
    let now_ms = current_epoch_ms();
    let mut nonce_bytes = [0u8; 16];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut nonce_bytes);
    let nonce = hex_encode_bytes(&nonce_bytes);
    let user_clone = user.clone();
    let state = probe_macos_app_full_disk_access_with(
        true,
        crate::config::is_effective_root(),
        &default_macos_aidesk_app_candidates(),
        |p| async move { verify_macos_app_bundle_async(&p, &verifier).await },
        move || async move { Some(user_clone) },
        Path::new(AIDESK_FS_DELEGATE_RUNTIME_ROOT),
        Path::new(AIDESK_FS_DELEGATE_TRUSTED_CHAIN_START),
        0,
        now_ms,
        &nonce,
        |canonical_app, u, req_arg| async move {
            let res = run_verified_aidesk_app_command(
                &canonical_app,
                &u,
                &[AIDESK_FS_DELEGATE_REQUEST_FLAG, &req_arg],
                FS_DELEGATE_PROBE_TIMEOUT,
                FS_DELEGATE_MAX_OUTPUT_BYTES,
            )
            .await;
            if let Err(ref err) = res {
                log_macos_privacy_probe_diagnostic_once(&LAST_FDA_DIAG, &format!("fda:exec:{err}"));
            }
            res
        },
    )
    .await;
    if state == MacosPermissionState::Unknown {
        log_macos_privacy_probe_diagnostic_once(&LAST_FDA_DIAG, "fda:unknown");
    } else if let Ok(mut guard) = LAST_FDA_DIAG.lock() {
        *guard = None;
    }
    state
}

/// Parses and validates `permission-readiness.json` written by the LaunchServices-responsible
/// `aiDesk.to by IM.codes.app` UI process.
pub fn parse_macos_aidesk_ui_permission_readiness_record(
    raw: &str,
) -> Option<(u32, u64, MacosUiPermissionReadiness)> {
    let val: serde_json::Value = serde_json::from_str(raw.trim()).ok()?;
    let obj = val.as_object()?;
    if obj.get("version")?.as_u64()? != 1 {
        return None;
    }
    let pid_u64 = obj.get("pid")?.as_u64()?;
    let pid = u32::try_from(pid_u64).ok().filter(|&p| p > 0)?;
    let checked_f64 = obj.get("checkedAtMs")?.as_f64()?;
    if !checked_f64.is_finite() || checked_f64 < 0.0 || checked_f64 > (u64::MAX as f64) {
        return None;
    }
    let checked_at_ms = checked_f64.round() as u64;
    let screen_recording = obj.get("screenRecording")?.as_bool()?;
    let accessibility = obj.get("accessibility")?.as_bool()?;
    let app_full_disk_access = match obj.get("fullDiskAccess").and_then(|v| v.as_str()) {
        Some("granted") => MacosPermissionState::Granted,
        Some("denied") => MacosPermissionState::Denied,
        Some("unknown") | None => MacosPermissionState::Unknown,
        Some(_) => return None,
    };
    Some((
        pid,
        checked_at_ms,
        MacosUiPermissionReadiness {
            worker_permissions: MacosPermissionReadiness {
                screen_recording,
                accessibility,
            },
            app_full_disk_access,
        },
    ))
}

/// Strictly verifies a `ps -p <pid> -o uid=,command=` line belongs to `expected_uid` and runs
/// the verified canonical `aidesk-agent` executable in its LaunchServices UI role (never a root
/// helper or headless `--aidesk-permission-readiness` / `--aidesk-fs-request` subprocess).
pub fn parse_ps_aidesk_ui_process_match(
    ps_stdout: &str,
    expected_uid: u32,
    canonical_app_exec: &Path,
) -> bool {
    let trimmed = ps_stdout.trim();
    if trimmed.is_empty() {
        return false;
    }
    let mut parts = trimmed.splitn(2, char::is_whitespace);
    let Some(proc_uid) = parts.next().and_then(|s| s.trim().parse::<u32>().ok()) else {
        return false;
    };
    if proc_uid != expected_uid {
        return false;
    }
    let Some(cmd) = parts.next().map(str::trim) else {
        return false;
    };
    let Some(exec_str) = canonical_app_exec.to_str() else {
        return false;
    };
    let Some(after_exec) = cmd.strip_prefix(exec_str) else {
        return false;
    };
    if !after_exec.is_empty() && !after_exec.starts_with(char::is_whitespace) {
        return false;
    }
    for token in after_exec.split_whitespace() {
        let is_ui_flag = matches!(
            token,
            "--aidesk-background" | "--aidesk-open-panel" | "--aidesk-onboarding"
        ) || (token.starts_with("-psn_") && token.len() > 5);
        if !is_ui_flag {
            return false;
        }
    }
    true
}

#[cfg(unix)]
fn read_safe_user_owned_small_utf8(
    base_dir: &Path,
    subdirs: &[&str],
    file_name: &str,
    expected_uid: Option<u32>,
    max_bytes: u64,
) -> Option<String> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let base_meta = std::fs::symlink_metadata(base_dir).ok()?;
    if base_meta.file_type().is_symlink() || !base_meta.is_dir() {
        return None;
    }
    let mut cur = base_dir.to_path_buf();
    for dir in subdirs {
        cur.push(dir);
        let meta = std::fs::symlink_metadata(&cur).ok()?;
        if meta.file_type().is_symlink() || !meta.is_dir() || (meta.permissions().mode() & 0o022) != 0
        {
            return None;
        }
        if let Some(uid) = expected_uid {
            if meta.uid() != uid {
                return None;
            }
        }
    }
    read_safe_contained_small_utf8_with_policy(&cur, file_name, expected_uid, 0o022, max_bytes)
}

#[cfg(unix)]
pub(crate) async fn probe_macos_aidesk_ui_permission_readiness_with<
    FVerify,
    FutVerify,
    FVerifyPid,
    FutVerifyPid,
>(
    is_macos: bool,
    user_home: &Path,
    expected_uid: u32,
    enforce_owner_uid: bool,
    self_pid: u32,
    now_ms: u64,
    candidates: &[&str],
    verify_app: FVerify,
    verify_ui_pid: FVerifyPid,
) -> Option<MacosUiPermissionReadiness>
where
    FVerify: Fn(PathBuf) -> FutVerify,
    FutVerify: Future<Output = Result<PathBuf, String>>,
    FVerifyPid: Fn(u32, u32, PathBuf) -> FutVerifyPid,
    FutVerifyPid: Future<Output = bool>,
{
    if !is_macos {
        return None;
    }
    let owner_check = enforce_owner_uid.then_some(expected_uid);
    let bundle_dir_name = crate::remote_desktop::ipc::MACOS_AIDESK_BUNDLE_ID;
    let raw = read_safe_user_owned_small_utf8(
        user_home,
        &["Library", "Application Support", bundle_dir_name],
        MACOS_AIDESK_UI_READINESS_FILE,
        owner_check,
        MAX_UI_READINESS_BYTES,
    )?;
    let (pid, checked_at_ms, parsed) = parse_macos_aidesk_ui_permission_readiness_record(&raw)?;
    if pid == self_pid
        || checked_at_ms > now_ms.saturating_add(UI_READINESS_MAX_FUTURE_SKEW_MS)
        || now_ms.saturating_sub(checked_at_ms) > UI_READINESS_MAX_AGE_MS
    {
        return None;
    }
    for raw_candidate in candidates {
        let candidate = PathBuf::from(raw_candidate);
        if !is_unlinked_directory(&candidate) {
            continue;
        }
        let Ok(canonical_app) = verify_app(candidate).await else {
            continue;
        };
        let canonical_exec = canonical_app
            .join("Contents")
            .join("MacOS")
            .join(MACOS_AIDESK_EXECUTABLE);
        if verify_ui_pid(pid, expected_uid, canonical_exec).await {
            return Some(parsed);
        }
    }
    None
}

#[cfg(target_os = "macos")]
async fn verify_aidesk_ui_pid_on_macos(
    pid: u32,
    expected_uid: u32,
    canonical_exec: PathBuf,
) -> bool {
    if pid == 0 || pid == std::process::id() || !is_pid_alive(pid) {
        return false;
    }
    let Ok((stdout, _stderr)) = run_bounded_async_command(
        "/bin/ps",
        &[
            "-p".to_string(),
            pid.to_string(),
            "-o".to_string(),
            "uid=,command=".to_string(),
        ],
        PS_CHECK_TIMEOUT,
        PS_CHECK_MAX_OUTPUT_BYTES,
    )
    .await
    else {
        return false;
    };
    parse_ps_aidesk_ui_process_match(&stdout, expected_uid, &canonical_exec)
}

#[cfg(target_os = "macos")]
async fn probe_macos_aidesk_ui_permission_readiness_for_user(
    user: &MacosAquaUserSession,
) -> Option<MacosUiPermissionReadiness> {
    let uid = user.uid;
    probe_macos_aidesk_ui_permission_readiness_with(
        true,
        Path::new(&user.home),
        uid,
        true,
        std::process::id(),
        current_epoch_ms(),
        &default_macos_aidesk_app_candidates(),
        |p| async move { verify_macos_app_bundle_async(&p, &RealAsyncMacosAppVerifier).await },
        verify_aidesk_ui_pid_on_macos,
    )
    .await
}

pub(crate) fn resolve_macos_extras_from_probes(
    is_effective_root: bool,
    ui_readiness: Option<MacosUiPermissionReadiness>,
    fallback_readiness: Option<MacosPermissionReadiness>,
    fallback_app_fda: MacosPermissionState,
    daemon_full_disk_access: MacosPermissionState,
) -> MacosExtrasProbeSnapshot {
    if let Some(ui) = ui_readiness {
        let app_full_disk_access = if ui.app_full_disk_access != MacosPermissionState::Unknown {
            ui.app_full_disk_access
        } else if !is_effective_root {
            fallback_app_fda
        } else {
            MacosPermissionState::Unknown
        };
        return MacosExtrasProbeSnapshot {
            worker_permissions: Some(ui.worker_permissions),
            app_full_disk_access,
            daemon_full_disk_access,
        };
    }
    if is_effective_root {
        return MacosExtrasProbeSnapshot {
            worker_permissions: None,
            app_full_disk_access: MacosPermissionState::Unknown,
            daemon_full_disk_access,
        };
    }
    MacosExtrasProbeSnapshot {
        worker_permissions: fallback_readiness,
        app_full_disk_access: fallback_app_fda,
        daemon_full_disk_access,
    }
}

pub async fn probe_live_macos_panel_extras_with_scope(
    imcodes_home_env: Option<String>,
) -> MacosExtrasProbeSnapshot {
    if !is_live_macos_privacy_probe_allowed(cfg!(target_os = "macos"), imcodes_home_env.as_deref()) {
        return MacosExtrasProbeSnapshot::default();
    }
    #[cfg(target_os = "macos")]
    {
        let Some(user) = resolve_probe_console_user_session().await else {
            return MacosExtrasProbeSnapshot::default();
        };
        let is_root = crate::config::is_effective_root();
        let (ui_readiness, daemon_full_disk_access) = tokio::join!(
            probe_macos_aidesk_ui_permission_readiness_for_user(&user),
            probe_macos_daemon_full_disk_access_for_user(&user),
        );
        let need_fallback_readiness = ui_readiness.is_none() && !is_root;
        let need_fallback_fda = !is_root
            && ui_readiness
                .map(|ui| ui.app_full_disk_access == MacosPermissionState::Unknown)
                .unwrap_or(true);
        let (fallback_readiness, fallback_fda) = tokio::join!(
            async {
                if need_fallback_readiness {
                    probe_macos_aidesk_app_permission_readiness_for_user(&user).await
                } else {
                    None
                }
            },
            async {
                if need_fallback_fda {
                    probe_macos_app_full_disk_access_for_user(&user).await
                } else {
                    MacosPermissionState::Unknown
                }
            },
        );
        resolve_macos_extras_from_probes(
            is_root,
            ui_readiness,
            fallback_readiness,
            fallback_fda,
            daemon_full_disk_access,
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        MacosExtrasProbeSnapshot::default()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OnboardingOutcome {
    Launched,
    Queued,
    Skipped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MarkerIdentity {
    pub dev: u64,
    pub ino: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)]
pub enum InstallDisposition {
    HandoffComplete,
    PendingSetup,
    RunRuntime,
}

fn serialize_in_process_marker_queue(
) -> &'static Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>> {
    static MAP: OnceLock<Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn in_process_marker_mutex(marker_path: &Path) -> Arc<tokio::sync::Mutex<()>> {
    let mut map = serialize_in_process_marker_queue()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    Arc::clone(
        map.entry(marker_path.to_path_buf())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
    )
}

#[cfg(unix)]
pub struct DarwinExlockMarkerGuard {
    file: Option<std::fs::File>,
    pub identity: MarkerIdentity,
}

#[cfg(unix)]
impl Drop for DarwinExlockMarkerGuard {
    fn drop(&mut self) {
        self.file.take();
    }
}

#[cfg(unix)]
pub trait MarkerLockReleaser: Send {
    fn identity(&self) -> Option<MarkerIdentity>;
}

#[cfg(unix)]
impl MarkerLockReleaser for DarwinExlockMarkerGuard {
    fn identity(&self) -> Option<MarkerIdentity> {
        Some(self.identity)
    }
}

#[cfg(unix)]
fn fstatat_regular_file_identity(
    dir_fd: libc::c_int,
    c_name: &std::ffi::CStr,
) -> Option<MarkerIdentity> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        libc::fstatat(
            dir_fd,
            c_name.as_ptr(),
            &mut st as *mut libc::stat,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if rc != 0 || (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
        return None;
    }
    Some(MarkerIdentity {
        dev: st.st_dev as u64,
        ino: st.st_ino as u64,
    })
}

/// Acquires Darwin `O_EXLOCK | O_NONBLOCK | O_NOFOLLOW` relative to a pinned, non-symlink state
/// directory file descriptor (`openat`) and verifies `(dev, ino)` against `fstatat(AT_SYMLINK_NOFOLLOW)`.
#[cfg(target_os = "macos")]
pub fn acquire_darwin_exlock_marker_lock_in_dir_fd(
    dir_fd: libc::c_int,
    marker_name: &std::ffi::CStr,
) -> Option<DarwinExlockMarkerGuard> {
    use std::os::unix::fs::MetadataExt;
    use std::os::unix::io::FromRawFd;

    let path_id = fstatat_regular_file_identity(dir_fd, marker_name)?;
    let raw_fd = unsafe {
        libc::openat(
            dir_fd,
            marker_name.as_ptr(),
            libc::O_RDONLY
                | libc::O_EXLOCK
                | libc::O_NONBLOCK
                | libc::O_NOFOLLOW
                | libc::O_CLOEXEC,
        )
    };
    if raw_fd < 0 {
        return None;
    }
    let file = unsafe { std::fs::File::from_raw_fd(raw_fd) };
    let Ok(fd_meta) = file.metadata() else {
        return None;
    };
    if !fd_meta.is_file() || fd_meta.dev() != path_id.dev || fd_meta.ino() != path_id.ino {
        return None;
    }
    let Some(path_id_after) = fstatat_regular_file_identity(dir_fd, marker_name) else {
        return None;
    };
    if path_id_after != path_id {
        return None;
    }
    Some(DarwinExlockMarkerGuard {
        file: Some(file),
        identity: path_id,
    })
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn acquire_darwin_exlock_marker_lock_in_dir_fd(
    _dir_fd: libc::c_int,
    _marker_name: &std::ffi::CStr,
) -> Option<DarwinExlockMarkerGuard> {
    None
}

#[cfg(unix)]
fn unlinkat_verified_marker(
    dir_fd: libc::c_int,
    dir_path: &Path,
    expected_dir_id: MarkerIdentity,
    marker_name: &std::ffi::CStr,
    expected_marker_id: Option<MarkerIdentity>,
) {
    use std::os::unix::fs::MetadataExt;
    let Ok(cur_dir) = std::fs::symlink_metadata(dir_path) else {
        return;
    };
    if cur_dir.file_type().is_symlink()
        || !cur_dir.is_dir()
        || cur_dir.dev() != expected_dir_id.dev
        || cur_dir.ino() != expected_dir_id.ino
    {
        return;
    }
    let Some(cur_file_id) = fstatat_regular_file_identity(dir_fd, marker_name) else {
        return;
    };
    if let Some(exp) = expected_marker_id {
        if cur_file_id != exp {
            return;
        }
    }
    unsafe {
        let _ = libc::unlinkat(dir_fd, marker_name.as_ptr(), 0);
    }
}

#[cfg(unix)]
fn write_marker_for_user(
    user_state_dir: &Path,
    running_as_root: bool,
    target_uid: u32,
    target_gid: u32,
    use_darwin_exlock: bool,
) -> Result<(std::fs::File, MarkerIdentity), String> {
    use std::ffi::CString;
    use std::io::Write;
    use std::os::unix::fs::MetadataExt;
    use std::os::unix::io::{AsRawFd, FromRawFd};

    let owner = running_as_root.then_some((target_uid, target_gid));
    let dir_handle = open_or_create_unlinked_dir_fd(user_state_dir, 0o700, owner)?;
    let dir_meta = dir_handle
        .metadata()
        .map_err(|e| format!("stat_dir_failed:{e}"))?;
    let dir_id = MarkerIdentity {
        dev: dir_meta.dev(),
        ino: dir_meta.ino(),
    };
    let dir_fd = dir_handle.as_raw_fd();
    let c_name = CString::new(MACOS_PERMISSION_ONBOARDING_PENDING_FILE)
        .map_err(|_| "invalid_marker_name".to_string())?;

    let mut flags = libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    #[cfg(target_os = "macos")]
    if use_darwin_exlock {
        flags |= libc::O_EXLOCK | libc::O_NONBLOCK;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = use_darwin_exlock;

    let raw_fd = unsafe { libc::openat(dir_fd, c_name.as_ptr(), flags, 0o600 as libc::c_uint) };
    if raw_fd >= 0 {
        let mut handle = unsafe { std::fs::File::from_raw_fd(raw_fd) };
        let fd = handle.as_raw_fd();
        unsafe {
            let _ = libc::fchmod(fd, 0o600);
        }
        let line = format!("{}\n", current_epoch_ms());
        handle
            .write_all(line.as_bytes())
            .map_err(|e| format!("write_marker_failed:{e}"))?;
        if running_as_root && target_uid != 0 {
            unsafe {
                let _ = libc::fchown(fd, target_uid as libc::uid_t, target_gid as libc::gid_t);
            }
        }
        return Ok((dir_handle, dir_id));
    }

    let err = std::io::Error::last_os_error();
    if err.kind() == std::io::ErrorKind::AlreadyExists {
        if fstatat_regular_file_identity(dir_fd, &c_name).is_none() {
            return Err("invalid_macos_onboarding_marker".to_string());
        }
        return Ok((dir_handle, dir_id));
    }
    Err(format!("open_marker_failed:{err}"))
}

#[cfg(target_os = "macos")]
async fn launch_macos_user_app_checked(
    user: &MacosAquaUserSession,
    canonical_app_path: &Path,
) -> Result<(), String> {
    use crate::remote_desktop::ipc::{
        MACOS_ENV_PATH, MACOS_LAUNCHCTL_PATH, MACOS_OPEN_PATH, MACOS_SUDO_PATH,
    };
    let app_arg = canonical_app_path.to_string_lossy().into_owned();
    let (program, cmd_args) = if crate::config::is_effective_root() {
        (
            MACOS_LAUNCHCTL_PATH,
            vec![
                "asuser".to_string(),
                user.uid.to_string(),
                MACOS_SUDO_PATH.to_string(),
                "-n".to_string(),
                "-u".to_string(),
                user.name.clone(),
                MACOS_ENV_PATH.to_string(),
                format!("HOME={}", user.home),
                format!("TMPDIR={}", user.temp_dir),
                MACOS_OPEN_PATH.to_string(),
                "-a".to_string(),
                app_arg,
            ],
        )
    } else {
        if unsafe { libc::geteuid() } != user.uid {
            return Err("macos_user_mismatch".to_string());
        }
        (MACOS_OPEN_PATH, vec!["-a".to_string(), app_arg])
    };

    let (_stdout, _stderr) =
        run_bounded_async_command(program, &cmd_args, ONBOARDING_OPEN_TIMEOUT, 64 * 1024).await?;
    Ok(())
}

/// Shared gating logic deciding whether an installation or startup path may consume queued
/// onboarding intents (`macos-permission-onboarding.pending`).
pub fn should_consume_queued_onboarding(
    is_macos: bool,
    imcodes_home_env: Option<&str>,
    skip_onboarding_env: Option<&str>,
) -> bool {
    is_macos
        && imcodes_home_env
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_none()
        && skip_onboarding_env.map(str::trim) != Some("1")
}

#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn consume_queued_macos_permission_onboarding_with<
    FVerify,
    FutVerify,
    FUser,
    FutUser,
    FAcquireLock,
    FLaunch,
    FutLaunch,
>(
    is_macos: bool,
    imcodes_home_env: Option<&str>,
    skip_onboarding_env: Option<&str>,
    candidates: &[&str],
    verify_app: FVerify,
    resolve_user: FUser,
    user_state_dir_override: Option<PathBuf>,
    acquire_lock: FAcquireLock,
    launch_user_app: FLaunch,
) -> bool
where
    FVerify: FnOnce(PathBuf) -> FutVerify,
    FutVerify: Future<Output = Result<PathBuf, String>>,
    FUser: FnOnce() -> FutUser,
    FutUser: Future<Output = Option<MacosAquaUserSession>>,
    FAcquireLock: FnOnce(libc::c_int, &std::ffi::CStr) -> Option<Box<dyn MarkerLockReleaser>>,
    FLaunch: FnOnce(MacosAquaUserSession, PathBuf) -> FutLaunch,
    FutLaunch: Future<Output = Result<(), String>>,
{
    use std::ffi::CString;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    use std::os::unix::io::AsRawFd;

    if !should_consume_queued_onboarding(is_macos, imcodes_home_env, skip_onboarding_env) {
        return false;
    }
    let Some(app_candidate) =
        resolve_installed_macos_aidesk_app_path_with(candidates, is_unlinked_directory)
    else {
        return false;
    };
    let Ok(canonical_app) = verify_app(app_candidate).await else {
        return false;
    };
    let Some(user) = resolve_user().await else {
        return false;
    };
    let user_state_dir =
        user_state_dir_override.unwrap_or_else(|| PathBuf::from(&user.home).join(".imcodes"));
    let marker_path = user_state_dir.join(MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
    let Ok(c_name) = CString::new(MACOS_PERMISSION_ONBOARDING_PENDING_FILE) else {
        return false;
    };

    let in_proc_mutex = in_process_marker_mutex(&marker_path);
    let _in_proc_guard = in_proc_mutex.lock().await;

    // Open and pin the verified non-symlink state directory AFTER acquiring the mutex so
    // replacement of path components before/during wait cannot hijack unlinkat/openat.
    let Ok(dir_handle) = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(&user_state_dir)
    else {
        return false;
    };
    let Ok(dir_meta) = dir_handle.metadata() else {
        return false;
    };
    if !dir_meta.is_dir() {
        return false;
    }
    let dir_id = MarkerIdentity {
        dev: dir_meta.dev(),
        ino: dir_meta.ino(),
    };
    let Ok(lstat_dir) = std::fs::symlink_metadata(&user_state_dir) else {
        return false;
    };
    if lstat_dir.file_type().is_symlink()
        || !lstat_dir.is_dir()
        || lstat_dir.dev() != dir_id.dev
        || lstat_dir.ino() != dir_id.ino
    {
        return false;
    }

    let dir_fd = dir_handle.as_raw_fd();
    let Some(lock_guard) = acquire_lock(dir_fd, &c_name) else {
        return false;
    };

    if launch_user_app(user, canonical_app).await.is_err() {
        drop(lock_guard);
        return false;
    }
    unlinkat_verified_marker(dir_fd, &user_state_dir, dir_id, &c_name, lock_guard.identity());
    drop(lock_guard);
    true
}

/// Consumes a queued `macos-permission-onboarding.pending` marker once a verified
/// `aiDesk.to by IM.codes.app` bundle exists on disk and launches onboarding in the active Aqua
/// console user's session under Darwin `O_EXLOCK`. Exported cleanly for `macos_aidesk_refresh`.
pub async fn consume_queued_macos_permission_onboarding() -> bool {
    #[cfg(target_os = "macos")]
    {
        let imcodes_home = non_empty_trimmed_env(IMCODES_HOME_ENV);
        let skip_env = non_empty_trimmed_env(CONTROLLED_NODE_SKIP_POST_INSTALL_ONBOARDING_ENV);
        let verifier = RealAsyncMacosAppVerifier;
        consume_queued_macos_permission_onboarding_with(
            true,
            imcodes_home.as_deref(),
            skip_env.as_deref(),
            &default_macos_aidesk_app_candidates(),
            |p| async move { verify_macos_app_bundle_async(&p, &verifier).await },
            resolve_probe_console_user_session,
            None,
            |dir_fd, c_name| {
                acquire_darwin_exlock_marker_lock_in_dir_fd(dir_fd, c_name)
                    .map(|g| Box::new(g) as Box<dyn MarkerLockReleaser>)
            },
            |user, canonical_app| async move {
                launch_macos_user_app_checked(&user, &canonical_app).await
            },
        )
        .await
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn open_or_queue_macos_permission_onboarding_for_console_user_with<
    FVerify,
    FutVerify,
    FUser,
    FutUser,
    FAcquireLock,
    FLaunch,
    FutLaunch,
>(
    is_macos: bool,
    headless_profile: bool,
    imcodes_home_env: Option<&str>,
    skip_onboarding_env: Option<&str>,
    running_as_root: bool,
    use_darwin_exlock: bool,
    candidates: &[&str],
    verify_app: FVerify,
    resolve_user: FUser,
    user_state_dir_override: Option<PathBuf>,
    acquire_lock: FAcquireLock,
    launch_user_app: FLaunch,
) -> OnboardingOutcome
where
    FVerify: FnOnce(PathBuf) -> FutVerify,
    FutVerify: Future<Output = Result<PathBuf, String>>,
    FUser: FnOnce() -> FutUser,
    FutUser: Future<Output = Option<MacosAquaUserSession>>,
    FAcquireLock: FnOnce(libc::c_int, &std::ffi::CStr) -> Option<Box<dyn MarkerLockReleaser>>,
    FLaunch: FnOnce(MacosAquaUserSession, PathBuf) -> FutLaunch,
    FutLaunch: Future<Output = Result<(), String>>,
{
    use std::ffi::CString;
    use std::os::unix::io::AsRawFd;

    if !is_macos
        || headless_profile
        || imcodes_home_env.is_some_and(|s| !s.trim().is_empty())
    {
        return OnboardingOutcome::Skipped;
    }
    let Some(user) = resolve_user().await else {
        return OnboardingOutcome::Skipped;
    };
    let user_state_dir =
        user_state_dir_override.unwrap_or_else(|| PathBuf::from(&user.home).join(".imcodes"));
    let Ok((dir_handle, _dir_id)) = write_marker_for_user(
        &user_state_dir,
        running_as_root,
        user.uid,
        user.gid,
        use_darwin_exlock,
    ) else {
        return OnboardingOutcome::Skipped;
    };

    let Some(app_candidate) =
        resolve_installed_macos_aidesk_app_path_with(candidates, is_unlinked_directory)
    else {
        return OnboardingOutcome::Queued;
    };
    // Verify the bundle ONCE, then consume directly with that verified canonical path.
    let Ok(canonical_app) = verify_app(app_candidate).await else {
        return OnboardingOutcome::Queued;
    };
    let canon_str = canonical_app.to_string_lossy().into_owned();
    let verified_cands = [canon_str.as_str()];
    let launched = consume_queued_macos_permission_onboarding_with(
        true,
        imcodes_home_env,
        skip_onboarding_env,
        &verified_cands,
        |p| async move { Ok(p) },
        || async { Some(user) },
        Some(user_state_dir.clone()),
        acquire_lock,
        launch_user_app,
    )
    .await;

    if launched {
        return OnboardingOutcome::Launched;
    }
    let marker_still_present = CString::new(MACOS_PERMISSION_ONBOARDING_PENDING_FILE)
        .ok()
        .and_then(|c| fstatat_regular_file_identity(dir_handle.as_raw_fd(), &c))
        .is_some();
    if marker_still_present {
        OnboardingOutcome::Queued
    } else {
        OnboardingOutcome::Launched
    }
}

pub async fn open_or_queue_macos_permission_onboarding_for_console_user(
    headless_profile: bool,
) -> OnboardingOutcome {
    #[cfg(target_os = "macos")]
    {
        let imcodes_home = non_empty_trimmed_env(IMCODES_HOME_ENV);
        let skip_env = non_empty_trimmed_env(CONTROLLED_NODE_SKIP_POST_INSTALL_ONBOARDING_ENV);
        let running_as_root = crate::config::is_effective_root();
        let verifier = RealAsyncMacosAppVerifier;
        open_or_queue_macos_permission_onboarding_for_console_user_with(
            true,
            headless_profile,
            imcodes_home.as_deref(),
            skip_env.as_deref(),
            running_as_root,
            true,
            &default_macos_aidesk_app_candidates(),
            |p| async move { verify_macos_app_bundle_async(&p, &verifier).await },
            resolve_probe_console_user_session,
            None,
            |dir_fd, c_name| {
                acquire_darwin_exlock_marker_lock_in_dir_fd(dir_fd, c_name)
                    .map(|g| Box::new(g) as Box<dyn MarkerLockReleaser>)
            },
            |user, canonical_app| async move {
                launch_macos_user_app_checked(&user, &canonical_app).await
            },
        )
        .await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = headless_profile;
        OnboardingOutcome::Skipped
    }
}

/// Evaluates the standalone post-install onboarding gate and invokes `open_or_queue` under a
/// strict total budget so slow verification/open calls never wedge installer completion.
pub async fn trigger_standalone_controlled_node_post_install_onboarding_with<FOpen, FutOpen>(
    installer_launch: bool,
    disposition: InstallDisposition,
    is_macos: bool,
    headless_profile: bool,
    imcodes_home_env: Option<&str>,
    skip_onboarding_env: Option<&str>,
    budget: Duration,
    open_or_queue: FOpen,
) -> OnboardingOutcome
where
    FOpen: FnOnce() -> FutOpen,
    FutOpen: Future<Output = OnboardingOutcome>,
{
    if !installer_launch || disposition == InstallDisposition::PendingSetup {
        return OnboardingOutcome::Skipped;
    }
    if !is_macos || headless_profile {
        return OnboardingOutcome::Skipped;
    }
    if imcodes_home_env.is_some_and(|s| !s.trim().is_empty())
        || skip_onboarding_env.is_some_and(|s| s.trim() == "1")
    {
        return OnboardingOutcome::Skipped;
    }
    match tokio::time::timeout(budget, open_or_queue()).await {
        Ok(outcome) => outcome,
        Err(_) => OnboardingOutcome::Queued,
    }
}

pub async fn trigger_standalone_controlled_node_post_install_onboarding(
    installer_launch: bool,
    disposition: InstallDisposition,
    headless_profile: bool,
) -> OnboardingOutcome {
    let imcodes_home = non_empty_trimmed_env(IMCODES_HOME_ENV);
    let skip_env = non_empty_trimmed_env(CONTROLLED_NODE_SKIP_POST_INSTALL_ONBOARDING_ENV);
    trigger_standalone_controlled_node_post_install_onboarding_with(
        installer_launch,
        disposition,
        cfg!(target_os = "macos"),
        headless_profile,
        imcodes_home.as_deref(),
        skip_env.as_deref(),
        ONBOARDING_INSTALL_BUDGET,
        || open_or_queue_macos_permission_onboarding_for_console_user(headless_profile),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
    use uuid::Uuid;

    #[test]
    fn build_local_panel_extras_keeps_explicit_none_readiness_as_unknown_and_omits_non_macos() {
        let non_mac = build_local_panel_extras(
            false,
            Some(MacosPermissionReadiness {
                screen_recording: true,
                accessibility: true,
            }),
            MacosPermissionState::Granted,
            MacosPermissionState::Granted,
        );
        assert_eq!(non_mac.permissions, None);
        assert_eq!(non_mac.daemon_full_disk_access, None);

        let none_readiness = build_local_panel_extras(
            true,
            None,
            MacosPermissionState::Denied,
            MacosPermissionState::Unknown,
        );
        let perms = none_readiness.permissions.expect("macOS populates permissions");
        assert_eq!(perms.get("screenRecording").map(String::as_str), Some("unknown"));
        assert_eq!(perms.get("accessibility").map(String::as_str), Some("unknown"));
        assert_eq!(perms.get("fullDiskAccess").map(String::as_str), Some("denied"));
        assert_eq!(none_readiness.daemon_full_disk_access.as_deref(), Some("unknown"));
    }

    #[tokio::test]
    async fn scoped_imcodes_home_never_triggers_real_probes_or_touches_user_home() {
        assert!(!is_live_macos_privacy_probe_allowed(true, Some("/tmp/scoped-home")));
        assert!(!is_live_macos_privacy_probe_allowed(true, Some("  /tmp/scoped  ")));
        assert!(!is_live_macos_privacy_probe_allowed(false, None));
        assert!(is_live_macos_privacy_probe_allowed(true, None));
        assert!(is_live_macos_privacy_probe_allowed(true, Some("   ")));

        // Even when root's HOME differs from console user HOME, scoped probe skips cleanly
        // with zero console-user resolution or real bundle probes.
        let snap = probe_live_macos_panel_extras_with_scope(Some("/tmp/scoped-edge".to_string())).await;
        assert_eq!(snap, MacosExtrasProbeSnapshot::default());

        let now = Arc::new(AtomicU64::new(1_000));
        let probe_calls = Arc::new(AtomicUsize::new(0));
        let provider = MacosLocalPanelExtrasProvider::with_probe(
            true,
            {
                let probe_calls = Arc::clone(&probe_calls);
                let scoped = Some("/tmp/scoped-edge".to_string());
                Arc::new(move || {
                    let probe_calls = Arc::clone(&probe_calls);
                    let scoped = scoped.clone();
                    Box::pin(async move {
                        if !is_live_macos_privacy_probe_allowed(true, scoped.as_deref()) {
                            return MacosExtrasProbeSnapshot::default();
                        }
                        probe_calls.fetch_add(1, Ordering::SeqCst);
                        MacosExtrasProbeSnapshot::default()
                    })
                })
            },
            {
                let now = Arc::clone(&now);
                Arc::new(move || now.load(Ordering::SeqCst))
            },
        );
        let first = provider.snapshot_and_maybe_refresh();
        assert_eq!(first.permissions.as_ref().unwrap()["fullDiskAccess"], "unknown");
        now.store(10_000, Ordering::SeqCst);
        let _ = provider.snapshot_and_maybe_refresh();
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(probe_calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn readiness_and_strict_fs_delegate_answer_parsing_rejects_malformed_frames() {
        assert_eq!(
            parse_aidesk_permission_readiness_json(r#"{"screenRecording":true,"accessibility":false}"#),
            Some(MacosPermissionReadiness {
                screen_recording: true,
                accessibility: false,
            })
        );
        assert_eq!(
            parse_aidesk_permission_readiness_json(r#"{"screenRecording":"yes","accessibility":true}"#),
            None
        );

        // Valid listing with matching count
        assert_eq!(
            parse_aidesk_fs_delegate_fda_outcome("IMCODES-FS-V1\nrealpath 2f\nentry d 61\nend 1 0\n"),
            MacosPermissionState::Granted
        );
        // Valid listing with metadata
        assert_eq!(
            parse_aidesk_fs_delegate_fda_outcome("IMCODES-FS-V1\nrealpath 2f\nentry f 61 12 1000 -\nend 1 0\n"),
            MacosPermissionState::Granted
        );
        // Valid denial vs permission_unknown
        assert_eq!(
            parse_aidesk_fs_delegate_fda_outcome("IMCODES-FS-V1\nerror permission_denied\n"),
            MacosPermissionState::Denied
        );
        assert_eq!(
            parse_aidesk_fs_delegate_fda_outcome("IMCODES-FS-V1\nerror permission_unknown\n"),
            MacosPermissionState::Unknown
        );

        // Adversarial / malformed frames audited in P0-3 -> MUST stay Unknown:
        // 1. end count 1 with 0 entries
        assert_eq!(
            parse_aidesk_fs_delegate_fda_outcome("IMCODES-FS-V1\nrealpath 2f\nend 1 0\n"),
            MacosPermissionState::Unknown
        );
        // 2. invalid hex
        assert_eq!(
            parse_aidesk_fs_delegate_fda_outcome("IMCODES-FS-V1\nrealpath zz\nend 0 0\n"),
            MacosPermissionState::Unknown
        );
        // 3. invalid end syntax
        assert_eq!(
            parse_aidesk_fs_delegate_fda_outcome("IMCODES-FS-V1\nrealpath 2f\nend x\n"),
            MacosPermissionState::Unknown
        );
        // 4. extra line after end
        assert_eq!(
            parse_aidesk_fs_delegate_fda_outcome("IMCODES-FS-V1\nrealpath 2f\nentry d 61\nend 1 0\nextra\n"),
            MacosPermissionState::Unknown
        );
        // 5. entry name containing '/'
        assert_eq!(
            parse_aidesk_fs_delegate_fda_outcome("IMCODES-FS-V1\nrealpath 2f\nentry d 612f62\nend 1 0\n"),
            MacosPermissionState::Unknown
        );
        // 6. mixed metadata and non-metadata entries
        assert_eq!(
            parse_aidesk_fs_delegate_fda_outcome("IMCODES-FS-V1\nrealpath 2f\nentry d 61 1 2 3\nentry f 62\nend 2 0\n"),
            MacosPermissionState::Unknown
        );
    }

    #[tokio::test]
    async fn daemon_fda_requires_matching_active_daemon_pid_and_strict_process_command() {
        // Strict ps matching counterexamples (P0-3 / Round 2 P0):
        // - Default macOS LaunchAgent bootstrap (`bin/imcodes-launch.mjs start --foreground`)
        // - Direct daemon entry (`dist/src/index.js start --foreground`, bare `dist/src/index.js`, `imcodes --daemon`)
        // - Spaces in runtime/package install paths
        // - Excluded `memory mcp` invocations (`dist/src/index.js memory mcp`, `imcodes memory mcp`),
        //   `memory-mcp/index.js`, `imcodes-edge`, `tail`, `cat`, `/usr/bin/env`, wrong UID.
        let ps_bootstrap =
            "  501 /usr/local/bin/node /Users/a/.nvm/versions/imcodes/bin/imcodes-launch.mjs start --foreground";
        let ps_bootstrap_spaces =
            "  501 /Users/a/Application Support/nodejs/bin/node --max-old-space-size=4096 /Users/a/Application Support/imcodes/bin/imcodes-launch.mjs start --foreground";
        let ps_direct_start =
            "  501 /usr/local/bin/node /Users/a/.nvm/versions/imcodes/dist/src/index.js start --foreground";
        let ps_direct_bare =
            "  501 /usr/local/bin/node /Users/a/.nvm/versions/imcodes/dist/src/index.js";
        let ps_imcodes_daemon = "  501 /usr/local/bin/imcodes --daemon";
        let ps_imcodes_start_spaces =
            "  501 /Users/a/Application Support/bin/imcodes start --foreground";
        let ps_index_memory_mcp =
            "  501 /usr/local/bin/node /Users/a/.nvm/versions/imcodes/dist/src/index.js memory mcp";
        let ps_index_memory_mcp_spaces =
            "  501 /Users/a/Application Support/node /Users/a/Application Support/imcodes/dist/src/index.js memory mcp";
        let ps_imcodes_memory_mcp = "  501 /usr/local/bin/imcodes memory mcp";
        let ps_legacy_memory_mcp =
            "  501 /usr/local/bin/node /Users/a/repo/dist/memory-mcp/index.js";
        let ps_edge = "  501 /usr/local/bin/imcodes-edge --headless";
        let ps_tail = "  501 /usr/bin/tail -f /Users/a/.imcodes/daemon.log";
        let ps_cat =
            "  501 /usr/bin/cat /Users/a/.nvm/versions/imcodes/bin/imcodes-launch.mjs start --foreground";
        let ps_env =
            "  501 /usr/bin/env node /Users/a/.nvm/versions/imcodes/bin/imcodes-launch.mjs start --foreground";
        let ps_wrong_uid =
            "  502 /usr/local/bin/node /Users/a/.nvm/versions/imcodes/bin/imcodes-launch.mjs start --foreground";

        assert!(parse_ps_coding_daemon_match(ps_bootstrap, 501));
        assert!(parse_ps_coding_daemon_match(ps_bootstrap_spaces, 501));
        assert!(parse_ps_coding_daemon_match(ps_direct_start, 501));
        assert!(parse_ps_coding_daemon_match(ps_direct_bare, 501));
        assert!(parse_ps_coding_daemon_match(ps_imcodes_daemon, 501));
        assert!(parse_ps_coding_daemon_match(ps_imcodes_start_spaces, 501));

        assert!(!parse_ps_coding_daemon_match(ps_index_memory_mcp, 501));
        assert!(!parse_ps_coding_daemon_match(ps_index_memory_mcp_spaces, 501));
        assert!(!parse_ps_coding_daemon_match(ps_imcodes_memory_mcp, 501));
        assert!(!parse_ps_coding_daemon_match(ps_legacy_memory_mcp, 501));
        assert!(!parse_ps_coding_daemon_match(ps_edge, 501));
        assert!(!parse_ps_coding_daemon_match(ps_tail, 501));
        assert!(!parse_ps_coding_daemon_match(ps_cat, 501));
        assert!(!parse_ps_coding_daemon_match(ps_env, 501));
        assert!(!parse_ps_coding_daemon_match(ps_wrong_uid, 501));

        let root = std::env::temp_dir().join(format!("imcodes_fda_test_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        #[cfg(unix)]
        let test_uid = unsafe { libc::geteuid() };
        #[cfg(not(unix))]
        let test_uid = 501;
        let ps_bootstrap_test = format!(
            "  {test_uid} /usr/local/bin/node /Users/a/.nvm/versions/imcodes/bin/imcodes-launch.mjs start --foreground"
        );
        let ps_direct_start_test = format!(
            "  {test_uid} /usr/local/bin/node /Users/a/.nvm/versions/imcodes/dist/src/index.js start --foreground"
        );
        let ps_index_memory_mcp_test = format!(
            "  {test_uid} /usr/local/bin/node /Users/a/.nvm/versions/imcodes/dist/src/index.js memory mcp"
        );
        let ps_imcodes_memory_mcp_test = format!("  {test_uid} /usr/local/bin/imcodes memory mcp");

        std::fs::write(
            root.join(MACOS_FDA_STATUS_FILE),
            r#"{"version":1,"checkedAtMs":1000,"pid":4242,"nodePath":"/usr/local/bin/node","nodeKind":"system_package","daemon":"granted","pane":"granted"}"#,
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::set_permissions(
                root.join(MACOS_FDA_STATUS_FILE),
                std::fs::Permissions::from_mode(0o644),
            )
            .unwrap();
        }

        // Missing daemon.pid / daemon-runtime.json -> cannot confirm PID -> Unknown
        assert_eq!(
            probe_macos_daemon_full_disk_access_with(true, &root, test_uid, 9999, |_, _| async { true })
                .await,
            MacosPermissionState::Unknown
        );

        // Stale daemon.pid != record.pid (4242 vs 5555) -> Unknown (reused PID defense)
        std::fs::write(root.join(MACOS_DAEMON_PID_FILE), "5555\n").unwrap();
        assert_eq!(
            probe_macos_daemon_full_disk_access_with(true, &root, test_uid, 9999, |_, _| async { true })
                .await,
            MacosPermissionState::Unknown
        );

        // Active daemon.pid == record.pid (4242) with default LaunchAgent bootstrap ps -> Granted
        std::fs::write(root.join(MACOS_DAEMON_PID_FILE), "4242\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(
                root.join(MACOS_DAEMON_PID_FILE),
                std::fs::Permissions::from_mode(0o644),
            )
            .unwrap();
        }
        assert_eq!(
            probe_macos_daemon_full_disk_access_with(true, &root, test_uid, 9999, {
                let ps_bootstrap_test = ps_bootstrap_test.clone();
                move |pid, uid| {
                    let ps_bootstrap_test = ps_bootstrap_test.clone();
                    async move { pid == 4242 && parse_ps_coding_daemon_match(&ps_bootstrap_test, uid) }
                }
            })
            .await,
            MacosPermissionState::Granted
        );

        // Active daemon.pid == record.pid (4242) with direct entry ps -> Granted
        assert_eq!(
            probe_macos_daemon_full_disk_access_with(true, &root, test_uid, 9999, {
                let ps_direct_start_test = ps_direct_start_test.clone();
                move |pid, uid| {
                    let ps_direct_start_test = ps_direct_start_test.clone();
                    async move {
                        pid == 4242 && parse_ps_coding_daemon_match(&ps_direct_start_test, uid)
                    }
                }
            })
            .await,
            MacosPermissionState::Granted
        );

        // PID 4242 reused by `dist/src/index.js memory mcp` or `imcodes memory mcp` -> Unknown!
        assert_eq!(
            probe_macos_daemon_full_disk_access_with(true, &root, test_uid, 9999, {
                let ps_index_memory_mcp_test = ps_index_memory_mcp_test.clone();
                move |pid, uid| {
                    let ps_index_memory_mcp_test = ps_index_memory_mcp_test.clone();
                    async move {
                        pid == 4242 && parse_ps_coding_daemon_match(&ps_index_memory_mcp_test, uid)
                    }
                }
            })
            .await,
            MacosPermissionState::Unknown
        );
        assert_eq!(
            probe_macos_daemon_full_disk_access_with(true, &root, test_uid, 9999, {
                let ps_imcodes_memory_mcp_test = ps_imcodes_memory_mcp_test.clone();
                move |pid, uid| {
                    let ps_imcodes_memory_mcp_test = ps_imcodes_memory_mcp_test.clone();
                    async move {
                        pid == 4242 && parse_ps_coding_daemon_match(&ps_imcodes_memory_mcp_test, uid)
                    }
                }
            })
            .await,
            MacosPermissionState::Unknown
        );

        // Wrong owner UID or world-writable status file -> rejected -> Unknown
        #[cfg(unix)]
        {
            assert_eq!(
                probe_macos_daemon_full_disk_access_with(
                    true,
                    &root,
                    test_uid.wrapping_add(1),
                    9999,
                    |_, _| async { true }
                )
                .await,
                MacosPermissionState::Unknown
            );
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(
                root.join(MACOS_FDA_STATUS_FILE),
                std::fs::Permissions::from_mode(0o666),
            )
            .unwrap();
            assert_eq!(
                probe_macos_daemon_full_disk_access_with(true, &root, test_uid, 9999, |_, _| async {
                    true
                })
                .await,
                MacosPermissionState::Unknown
            );
            std::fs::set_permissions(
                root.join(MACOS_FDA_STATUS_FILE),
                std::fs::Permissions::from_mode(0o644),
            )
            .unwrap();
        }

        // Dead/mismatched verified command -> Unknown
        assert_eq!(
            probe_macos_daemon_full_disk_access_with(true, &root, test_uid, 9999, |_, _| async {
                false
            })
            .await,
            MacosPermissionState::Unknown
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn single_threaded_runtime_never_blocks_and_recovers_after_probe_timeout() {
        let now = Arc::new(AtomicU64::new(1_000));
        let calls = Arc::new(AtomicUsize::new(0));

        // 1st call stays pending until the 80ms budget cancels it, resets in_flight, and returns Unknown without blocking;
        // 2nd call past 4s retry window succeeds with Granted.
        let provider = Arc::new(MacosLocalPanelExtrasProvider::with_probe_budget(
            true,
            {
                let calls = Arc::clone(&calls);
                Arc::new(move || {
                    let calls = Arc::clone(&calls);
                    Box::pin(async move {
                        let attempt = calls.fetch_add(1, Ordering::SeqCst) + 1;
                        if attempt == 1 {
                            std::future::pending::<()>().await;
                        }
                        MacosExtrasProbeSnapshot {
                            worker_permissions: Some(MacosPermissionReadiness {
                                screen_recording: true,
                                accessibility: true,
                            }),
                            app_full_disk_access: MacosPermissionState::Granted,
                            daemon_full_disk_access: MacosPermissionState::Granted,
                        }
                    })
                })
            },
            {
                let now = Arc::clone(&now);
                Arc::new(move || now.load(Ordering::SeqCst))
            },
            Duration::from_millis(80),
        ));

        let first = provider.snapshot_and_maybe_refresh();
        // Before yielding to the single-threaded runtime, the spawned probe has not run yet,
        // in_flight is true, and no result has been committed — proving synchronous non-blocking return.
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        {
            let guard = provider.state.lock().unwrap();
            assert!(guard.in_flight);
            assert!(guard.checked_at_ms.is_none());
        }
        assert_eq!(first.permissions.as_ref().unwrap()["screenRecording"], "unknown");

        // Let the spawned task start and hit the 80ms budget, then verify in_flight is reset.
        tokio::task::yield_now().await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        for _ in 0..50 {
            if !provider.state.lock().unwrap().in_flight {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        {
            let guard = provider.state.lock().unwrap();
            assert!(!guard.in_flight, "in_flight should reset after probe timeout");
            assert_eq!(guard.checked_at_ms, Some(1_000));
        }

        // Retry past 4s cooldown succeeds cleanly because in_flight was reset on timeout!
        now.store(6_000, Ordering::SeqCst);
        let _ = provider.snapshot_and_maybe_refresh();
        for _ in 0..32 {
            tokio::task::yield_now().await;
            if calls.load(Ordering::SeqCst) == 2 && !provider.state.lock().unwrap().in_flight {
                break;
            }
        }
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        let ready = provider.snapshot_and_maybe_refresh();
        assert_eq!(ready.permissions.as_ref().unwrap()["screenRecording"], "granted");
        assert_eq!(ready.permissions.as_ref().unwrap()["fullDiskAccess"], "granted");

        // Ready state enforces 30s TTL
        now.store(20_000, Ordering::SeqCst);
        let _ = provider.snapshot_and_maybe_refresh();
        tokio::task::yield_now().await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        now.store(38_000, Ordering::SeqCst);
        let _ = provider.snapshot_and_maybe_refresh();
        for _ in 0..32 {
            tokio::task::yield_now().await;
            if calls.load(Ordering::SeqCst) == 3 && !provider.state.lock().unwrap().in_flight {
                break;
            }
        }
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_bounded_async_command_kills_timed_out_child_process() {
        let dir = std::env::temp_dir().join(format!("imcodes_cmd_kill_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let pid_file = dir.join("child.pid");
        let script = format!("echo $$ > '{}'; exec /bin/sleep 30", pid_file.display());
        let res = run_bounded_async_command(
            "/bin/sh",
            &["-c".into(), script],
            Duration::from_millis(120),
            8192,
        )
        .await;
        assert!(res.is_err());
        if let Ok(raw_pid) = std::fs::read_to_string(&pid_file) {
            if let Ok(pid) = raw_pid.trim().parse::<u32>() {
                tokio::time::sleep(Duration::from_millis(30)).await;
                assert!(!is_pid_alive(pid), "timed-out child {pid} must be reaped");
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    fn fake_user(home: &Path) -> MacosAquaUserSession {
        MacosAquaUserSession {
            name: "alice".to_string(),
            uid: unsafe { libc::getuid() },
            gid: unsafe { libc::getgid() },
            home: home.to_string_lossy().into_owned(),
            temp_dir: std::env::temp_dir().to_string_lossy().into_owned(),
            audit_session_id: 1001,
        }
    }

    #[cfg(unix)]
    struct DummyAsyncVerifier(Result<(), String>);

    #[cfg(unix)]
    impl AsyncMacosAppVerifier for DummyAsyncVerifier {
        fn verify_codesign<'a>(
            &'a self,
            _: &'a Path,
            _: &'a str,
            _: &'a str,
        ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>> {
            let r = self.0.clone();
            Box::pin(async move { r })
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn readiness_probe_refuses_unverified_and_symlinked_bundle() {
        let dir = std::env::temp_dir().join(format!("imcodes_app_verify_{}", Uuid::new_v4()));
        let app = dir.join("aiDesk.to by IM.codes.app");
        let real_bin_dir = app.join("Contents").join("MacOS");
        std::fs::create_dir_all(&real_bin_dir).unwrap();
        std::fs::write(real_bin_dir.join(MACOS_AIDESK_EXECUTABLE), b"#!/bin/sh\n").unwrap();

        let sym_app = dir.join("symlink.app");
        std::os::unix::fs::symlink(&app, &sym_app).unwrap();

        let exec_calls = Arc::new(AtomicUsize::new(0));
        let sym_res = probe_macos_aidesk_app_permission_readiness_with(
            true,
            &[sym_app.to_string_lossy().as_ref()],
            |p| async move { verify_macos_app_bundle_async(&p, &DummyAsyncVerifier(Ok(()))).await },
            || async { Some(fake_user(&dir)) },
            {
                let exec_calls = Arc::clone(&exec_calls);
                move |_, _| async move {
                    exec_calls.fetch_add(1, Ordering::SeqCst);
                    Ok(r#"{"screenRecording":true,"accessibility":true}"#.to_string())
                }
            },
        )
        .await;
        assert_eq!(sym_res, None);
        assert_eq!(exec_calls.load(Ordering::SeqCst), 0);

        let unsigned_res = probe_macos_aidesk_app_permission_readiness_with(
            true,
            &[app.to_string_lossy().as_ref()],
            |p| async move {
                verify_macos_app_bundle_async(&p, &DummyAsyncVerifier(Err("codesign_failed".into()))).await
            },
            || async { Some(fake_user(&dir)) },
            {
                let exec_calls = Arc::clone(&exec_calls);
                move |_, _| async move {
                    exec_calls.fetch_add(1, Ordering::SeqCst);
                    Ok(r#"{"screenRecording":true,"accessibility":true}"#.to_string())
                }
            },
        )
        .await;
        assert_eq!(unsigned_res, None);
        assert_eq!(exec_calls.load(Ordering::SeqCst), 0);

        let ok_res = probe_macos_aidesk_app_permission_readiness_with(
            true,
            &[app.to_string_lossy().as_ref()],
            |p| async move { verify_macos_app_bundle_async(&p, &DummyAsyncVerifier(Ok(()))).await },
            || async { Some(fake_user(&dir)) },
            {
                let exec_calls = Arc::clone(&exec_calls);
                move |_, _| async move {
                    exec_calls.fetch_add(1, Ordering::SeqCst);
                    Ok(r#"{"screenRecording":true,"accessibility":false}"#.to_string())
                }
            },
        )
        .await;
        assert_eq!(
            ok_res,
            Some(MacosPermissionReadiness {
                screen_recording: true,
                accessibility: false,
            })
        );
        assert_eq!(exec_calls.load(Ordering::SeqCst), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn pre_existing_symlink_target_permissions_and_replaced_state_dir_are_untouched() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("imcodes_sym_perm_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let target_dir = dir.join("victim-target-dir");
        std::fs::create_dir_all(&target_dir).unwrap();
        std::fs::set_permissions(&target_dir, std::fs::Permissions::from_mode(0o700)).unwrap();

        let sym_chain = dir.join("sym-chain");
        std::os::unix::fs::symlink(&target_dir, &sym_chain).unwrap();

        let app = dir.join("aiDesk.to by IM.codes.app");
        std::fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        std::fs::write(app.join("Contents/MacOS").join(MACOS_AIDESK_EXECUTABLE), b"stub").unwrap();
        std::fs::write(
            app.join("Contents/Info.plist"),
            "<plist><dict><key>AideskFsDelegateVersion</key><integer>1</integer><key>AideskFsDelegateOps</key><string>list</string></dict></plist>",
        )
        .unwrap();

        let app_str = app.to_string_lossy().into_owned();
        let app_refs = [app_str.as_str()];
        let uid = unsafe { libc::getuid() };

        // Symlinked chain root MUST fail closed AND MUST NOT chmod target_dir from 0o700 to 0o755!
        let fda_res = probe_macos_app_full_disk_access_with(
            true,
            true,
            &app_refs,
            |p| async move { verify_macos_app_bundle_async(&p, &DummyAsyncVerifier(Ok(()))).await },
            || async { Some(fake_user(&dir)) },
            &sym_chain.join("fs-delegate"),
            &sym_chain,
            uid,
            10_000,
            "n_sym",
            |_, _, _| async { Ok("IMCODES-FS-V1\nrealpath 2f\nend 0 0\n".into()) },
        )
        .await;
        assert_eq!(fda_res, MacosPermissionState::Unknown);
        assert_eq!(
            std::fs::metadata(&target_dir).unwrap().permissions().mode() & 0o777,
            0o700,
            "existing symlink target directory permissions MUST NOT be modified"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn post_install_trigger_guards_and_symlink_rejection() {
        let calls = Arc::new(AtomicUsize::new(0));
        for (inst, disp, mac, headless, home, skip) in [
            (false, InstallDisposition::HandoffComplete, true, false, None, None),
            (true, InstallDisposition::PendingSetup, true, false, None, None),
            (true, InstallDisposition::HandoffComplete, false, false, None, None),
            (true, InstallDisposition::HandoffComplete, true, true, None, None),
            (true, InstallDisposition::HandoffComplete, true, false, Some("/tmp/scoped"), None),
            (true, InstallDisposition::HandoffComplete, true, false, None, Some("1")),
        ] {
            let outcome = trigger_standalone_controlled_node_post_install_onboarding_with(
                inst,
                disp,
                mac,
                headless,
                home,
                skip,
                Duration::from_secs(2),
                {
                    let calls = Arc::clone(&calls);
                    move || async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        OnboardingOutcome::Launched
                    }
                },
            )
            .await;
            assert_eq!(outcome, OnboardingOutcome::Skipped);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        // Slow launch budget returns Queued instead of hanging install
        let timed_out = trigger_standalone_controlled_node_post_install_onboarding_with(
            true,
            InstallDisposition::RunRuntime,
            true,
            false,
            None,
            None,
            Duration::from_millis(40),
            || async {
                tokio::time::sleep(Duration::from_millis(200)).await;
                OnboardingOutcome::Launched
            },
        )
        .await;
        assert_eq!(timed_out, OnboardingOutcome::Queued);

        // Shared consume gate skips IMCODES_SKIP_POST_INSTALL_ONBOARDING=1 & IMCODES_HOME, allows LaunchDaemon
        assert!(!should_consume_queued_onboarding(true, Some("/tmp/scoped"), None));
        assert!(!should_consume_queued_onboarding(true, None, Some("1")));
        assert!(!should_consume_queued_onboarding(false, None, None));
        assert!(should_consume_queued_onboarding(true, None, None));

        // Symlinked marker file rejected cleanly
        let dir = std::env::temp_dir().join(format!("imcodes_onboard_sym_{}", Uuid::new_v4()));
        let state_dir = dir.join(".imcodes");
        std::fs::create_dir_all(&state_dir).unwrap();
        let victim = dir.join("victim.txt");
        std::fs::write(&victim, b"keep").unwrap();
        std::os::unix::fs::symlink(&victim, state_dir.join(MACOS_PERMISSION_ONBOARDING_PENDING_FILE)).unwrap();

        let res = open_or_queue_macos_permission_onboarding_for_console_user_with(
            true,
            false,
            None,
            None,
            false,
            cfg!(target_os = "macos"),
            &[],
            |p| async move { Ok(p) },
            || async { Some(fake_user(&dir)) },
            Some(state_dir.clone()),
            |_, _| None,
            |_, _| async { Ok(()) },
        )
        .await;
        assert_eq!(res, OnboardingOutcome::Skipped);
        assert_eq!(std::fs::read(&victim).unwrap(), b"keep");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore]
    fn darwin_exlock_cross_process_holder_helper_ignored() {
        use std::ffi::CString;
        use std::os::unix::fs::OpenOptionsExt;
        use std::os::unix::io::AsRawFd;

        let state_dir = PathBuf::from(std::env::var("IMCODES_TEST_EXLOCK_STATE_DIR").unwrap());
        let ready_file = PathBuf::from(std::env::var("IMCODES_TEST_EXLOCK_READY_FILE").unwrap());
        let hold_ms: u64 = std::env::var("IMCODES_TEST_EXLOCK_HOLD_MS")
            .unwrap()
            .parse()
            .unwrap();
        let dir_handle = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(&state_dir)
            .unwrap();
        let c_name = CString::new(MACOS_PERMISSION_ONBOARDING_PENDING_FILE).unwrap();
        let guard = acquire_darwin_exlock_marker_lock_in_dir_fd(dir_handle.as_raw_fd(), &c_name)
            .expect("child helper must acquire Darwin O_EXLOCK");
        std::fs::write(&ready_file, b"LOCKED\n").unwrap();
        std::thread::sleep(Duration::from_millis(hold_ms));
        drop(guard);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn darwin_exlock_blocks_cross_process_competitor_and_recovers_after_sigkill() {
        let dir = std::env::temp_dir().join(format!("imcodes_exlock_proc_{}", Uuid::new_v4()));
        let state_dir = dir.join(".imcodes");
        let app = dir.join("aiDesk.to by IM.codes.app");
        std::fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        std::fs::write(app.join("Contents/MacOS").join(MACOS_AIDESK_EXECUTABLE), b"stub").unwrap();
        std::fs::create_dir_all(&state_dir).unwrap();
        let marker = state_dir.join(MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
        let ready_file_1 = dir.join("ready_1");
        let ready_file_2 = dir.join("ready_2");
        let app_str = app.to_string_lossy().into_owned();
        let app_refs = [app_str.as_str()];

        let wait_ready = |path: &Path| {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while std::time::Instant::now() < deadline {
                if std::fs::read_to_string(path).ok().as_deref() == Some("LOCKED\n") {
                    return;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            panic!("timed out waiting for helper lock ready file: {}", path.display());
        };

        // 1. Cross-process lock contention while child holds Darwin O_EXLOCK cleanly then exits.
        std::fs::write(&marker, b"1000\n").unwrap();
        let current_exe = std::env::current_exe().unwrap();
        let mut child = std::process::Command::new(&current_exe)
            .args([
                "--exact",
                "macos_privacy::tests::darwin_exlock_cross_process_holder_helper_ignored",
                "--ignored",
            ])
            .env("IMCODES_TEST_EXLOCK_STATE_DIR", &state_dir)
            .env("IMCODES_TEST_EXLOCK_READY_FILE", &ready_file_1)
            .env("IMCODES_TEST_EXLOCK_HOLD_MS", "250")
            .spawn()
            .unwrap();
        wait_ready(&ready_file_1);

        // While separate OS child process holds O_EXLOCK, parent consume MUST fail cleanly & leave marker intact.
        let launches = Arc::new(AtomicUsize::new(0));
        let contended = consume_queued_macos_permission_onboarding_with(
            true,
            None,
            None,
            &app_refs,
            |p| async move { verify_macos_app_bundle_async(&p, &DummyAsyncVerifier(Ok(()))).await },
            || async { Some(fake_user(&dir)) },
            Some(state_dir.clone()),
            |dir_fd, c_name| {
                acquire_darwin_exlock_marker_lock_in_dir_fd(dir_fd, c_name)
                    .map(|g| Box::new(g) as Box<dyn MarkerLockReleaser>)
            },
            {
                let launches = Arc::clone(&launches);
                move |_, _| async move {
                    launches.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                }
            },
        )
        .await;
        assert!(!contended);
        assert_eq!(launches.load(Ordering::SeqCst), 0);
        assert!(marker.exists());

        assert!(child.wait().unwrap().success());

        // 2. Crash recovery: child acquires O_EXLOCK, gets SIGKILLed abruptly -> kernel releases O_EXLOCK!
        let mut kill_child = std::process::Command::new(&current_exe)
            .args([
                "--exact",
                "macos_privacy::tests::darwin_exlock_cross_process_holder_helper_ignored",
                "--ignored",
            ])
            .env("IMCODES_TEST_EXLOCK_STATE_DIR", &state_dir)
            .env("IMCODES_TEST_EXLOCK_READY_FILE", &ready_file_2)
            .env("IMCODES_TEST_EXLOCK_HOLD_MS", "30000")
            .spawn()
            .unwrap();
        wait_ready(&ready_file_2);
        unsafe {
            libc::kill(kill_child.id() as libc::pid_t, libc::SIGKILL);
        }
        let _ = kill_child.wait();

        // Immediate recovery after SIGKILL launches ONCE and unlinks marker.
        let recovered = consume_queued_macos_permission_onboarding_with(
            true,
            None,
            None,
            &app_refs,
            |p| async move { verify_macos_app_bundle_async(&p, &DummyAsyncVerifier(Ok(()))).await },
            || async { Some(fake_user(&dir)) },
            Some(state_dir.clone()),
            |dir_fd, c_name| {
                acquire_darwin_exlock_marker_lock_in_dir_fd(dir_fd, c_name)
                    .map(|g| Box::new(g) as Box<dyn MarkerLockReleaser>)
            },
            {
                let launches = Arc::clone(&launches);
                move |_, _| async move {
                    launches.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                }
            },
        )
        .await;
        assert!(recovered);
        assert_eq!(launches.load(Ordering::SeqCst), 1);
        assert!(!marker.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn app_fda_probe_maps_fs_delegate_outcomes_and_fails_closed_when_unverified() {
        let dir = std::env::temp_dir().join(format!("imcodes_app_fda_{}", Uuid::new_v4()));
        let runtime_root = dir.join("fs-requests");
        let app = dir.join("aiDesk.to by IM.codes.app");
        std::fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        std::fs::write(app.join("Contents/MacOS").join(MACOS_AIDESK_EXECUTABLE), b"stub").unwrap();
        std::fs::write(
            app.join("Contents/Info.plist"),
            "<dict><key>AideskFsDelegateVersion</key><integer>1</integer><key>AideskFsDelegateOps</key><string>list</string></dict>",
        )
        .unwrap();
        std::fs::create_dir_all(&runtime_root).unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755));
            let _ = std::fs::set_permissions(&runtime_root, std::fs::Permissions::from_mode(0o755));
        }
        let uid = unsafe { libc::geteuid() };
        let app_str = app.to_string_lossy().into_owned();
        let app_refs = [app_str.as_str()];

        let granted_frame = "IMCODES-FS-V1\nrealpath 2f\nentry f 5443432e6462\nend 1 0\n";
        let denied_frame = "IMCODES-FS-V1\nerror permission_denied\n";

        let granted = probe_macos_app_full_disk_access_with(
            true,
            true,
            &app_refs,
            |p| async move { verify_macos_app_bundle_async(&p, &DummyAsyncVerifier(Ok(()))).await },
            || async { Some(fake_user(&dir)) },
            &runtime_root,
            &dir,
            uid,
            1_700_000_000_000,
            "nonce_ok",
            |_app, _user, req_arg| async move {
                assert!(Path::new(&req_arg).exists());
                Ok(granted_frame.to_string())
            },
        )
        .await;
        assert_eq!(granted, MacosPermissionState::Granted);
        assert!(!runtime_root.join(format!("{}/nonce_ok.req", fake_user(&dir).uid)).exists());

        let denied = probe_macos_app_full_disk_access_with(
            true,
            true,
            &app_refs,
            |p| async move { verify_macos_app_bundle_async(&p, &DummyAsyncVerifier(Ok(()))).await },
            || async { Some(fake_user(&dir)) },
            &runtime_root,
            &dir,
            uid,
            1_700_000_000_000,
            "nonce_denied",
            |_app, _user, _req_arg| async move { Ok(denied_frame.to_string()) },
        )
        .await;
        assert_eq!(denied, MacosPermissionState::Denied);

        let unverified = probe_macos_app_full_disk_access_with(
            true,
            true,
            &app_refs,
            |p| async move { verify_macos_app_bundle_async(&p, &DummyAsyncVerifier(Err("bad sig".into()))).await },
            || async { Some(fake_user(&dir)) },
            &runtime_root,
            &dir,
            uid,
            1_700_000_000_000,
            "nonce_unverified",
            |_app, _user, _req_arg| async move { Ok(granted_frame.to_string()) },
        )
        .await;
        assert_eq!(unverified, MacosPermissionState::Unknown);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ui_permission_readiness_verifies_bundle_freshness_ownership_and_live_ui_process() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("imcodes_ui_readiness_{}", Uuid::new_v4()));
        let user_home = dir.join("user-home");
        let app = dir.join("aiDesk.to by IM.codes.app");
        let app_exec = app.join("Contents").join("MacOS").join(MACOS_AIDESK_EXECUTABLE);
        let ui_support_dir = user_home
            .join("Library")
            .join("Application Support")
            .join(crate::remote_desktop::ipc::MACOS_AIDESK_BUNDLE_ID);
        std::fs::create_dir_all(app_exec.parent().unwrap()).unwrap();
        std::fs::write(&app_exec, b"stub").unwrap();
        std::fs::create_dir_all(&ui_support_dir).unwrap();
        for p in [
            &user_home,
            &user_home.join("Library"),
            &user_home.join("Library/Application Support"),
            &ui_support_dir,
        ] {
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o700)).unwrap();
        }

        let exec_str = app_exec.to_string_lossy().into_owned();
        assert!(parse_ps_aidesk_ui_process_match(
            &format!("  501 {exec_str} --aidesk-background"),
            501,
            &app_exec
        ));
        assert!(parse_ps_aidesk_ui_process_match(
            &format!("  501 {exec_str} --aidesk-background --aidesk-open-panel"),
            501,
            &app_exec
        ));
        assert!(parse_ps_aidesk_ui_process_match(
            &format!("  501 {exec_str} -psn_0_12345"),
            501,
            &app_exec
        ));
        assert!(!parse_ps_aidesk_ui_process_match(
            &format!("  501 {exec_str} --aidesk-permission-readiness"),
            501,
            &app_exec
        ));
        assert!(!parse_ps_aidesk_ui_process_match(
            &format!("  501 {exec_str} --aidesk-fs-request /tmp/req"),
            501,
            &app_exec
        ));
        assert!(!parse_ps_aidesk_ui_process_match(
            &format!("  502 {exec_str} --aidesk-background"),
            501,
            &app_exec
        ));

        let readiness_path = ui_support_dir.join(MACOS_AIDESK_UI_READINESS_FILE);
        std::fs::write(
            &readiness_path,
            r#"{"version":1,"pid":45261,"checkedAtMs":100000,"screenRecording":true,"accessibility":true,"fullDiskAccess":"granted"}"#,
        )
        .unwrap();
        std::fs::set_permissions(&readiness_path, std::fs::Permissions::from_mode(0o600)).unwrap();

        let uid = unsafe { libc::geteuid() };
        let app_str = app.to_string_lossy().into_owned();
        let app_refs = [app_str.as_str()];

        // Valid fresh UI readiness with live verified to.aidesk.app process -> all Granted
        let ok = probe_macos_aidesk_ui_permission_readiness_with(
            true,
            &user_home,
            uid,
            true,
            99999,
            110_000,
            &app_refs,
            |p| async move { verify_macos_app_bundle_async(&p, &DummyAsyncVerifier(Ok(()))).await },
            move |pid, got_uid, exec| async move {
                pid == 45261
                    && got_uid == uid
                    && parse_ps_aidesk_ui_process_match(
                        &format!("  {uid} {} --aidesk-background", exec.display()),
                        uid,
                        &exec,
                    )
            },
        )
        .await;
        assert_eq!(
            ok,
            Some(MacosUiPermissionReadiness {
                worker_permissions: MacosPermissionReadiness {
                    screen_recording: true,
                    accessibility: true,
                },
                app_full_disk_access: MacosPermissionState::Granted,
            })
        );

        // Stale readiness (> 90s) is rejected cleanly
        let stale = probe_macos_aidesk_ui_permission_readiness_with(
            true,
            &user_home,
            uid,
            true,
            99999,
            250_000,
            &app_refs,
            |p| async move { verify_macos_app_bundle_async(&p, &DummyAsyncVerifier(Ok(()))).await },
            |_, _, _| async { true },
        )
        .await;
        assert_eq!(stale, None);

        // Dead or mismatched process PID is rejected cleanly
        let wrong_proc = probe_macos_aidesk_ui_permission_readiness_with(
            true,
            &user_home,
            uid,
            true,
            99999,
            110_000,
            &app_refs,
            |p| async move { verify_macos_app_bundle_async(&p, &DummyAsyncVerifier(Ok(()))).await },
            |_, _, _| async { false },
        )
        .await;
        assert_eq!(wrong_proc, None);

        // World-writable readiness file is rejected cleanly
        std::fs::set_permissions(&readiness_path, std::fs::Permissions::from_mode(0o666)).unwrap();
        let writable = probe_macos_aidesk_ui_permission_readiness_with(
            true,
            &user_home,
            uid,
            true,
            99999,
            110_000,
            &app_refs,
            |p| async move { verify_macos_app_bundle_async(&p, &DummyAsyncVerifier(Ok(()))).await },
            |_, _, _| async { true },
        )
        .await;
        assert_eq!(writable, None);

        // Symlinked readiness file is rejected cleanly
        std::fs::remove_file(&readiness_path).unwrap();
        let target = dir.join("spoof.json");
        std::fs::write(
            &target,
            r#"{"version":1,"pid":45261,"checkedAtMs":100000,"screenRecording":true,"accessibility":true,"fullDiskAccess":"granted"}"#,
        )
        .unwrap();
        std::os::unix::fs::symlink(&target, &readiness_path).unwrap();
        let sym = probe_macos_aidesk_ui_permission_readiness_with(
            true,
            &user_home,
            uid,
            true,
            99999,
            110_000,
            &app_refs,
            |p| async move { verify_macos_app_bundle_async(&p, &DummyAsyncVerifier(Ok(()))).await },
            |_, _, _| async { true },
        )
        .await;
        assert_eq!(sym, None);

        // Dual-install causal counterexample: both candidates[0] and candidates[1] exist on disk,
        // live to.aidesk.app UI process is running from candidates[1] -> must succeed via candidate[1].
        std::fs::remove_file(&readiness_path).unwrap();
        std::fs::write(
            &readiness_path,
            r#"{"version":1,"pid":45261,"checkedAtMs":100000,"screenRecording":true,"accessibility":true,"fullDiskAccess":"granted"}"#,
        )
        .unwrap();
        std::fs::set_permissions(&readiness_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let app2 = dir.join("Applications").join("aiDesk.to by IM.codes.app");
        let exec2 = app2.join("Contents").join("MacOS").join(MACOS_AIDESK_EXECUTABLE);
        std::fs::create_dir_all(exec2.parent().unwrap()).unwrap();
        std::fs::write(&exec2, b"bin").unwrap();
        let app2_str = app2.to_string_lossy().into_owned();
        let both_candidates = [app_str.as_str(), app2_str.as_str()];
        let canonical_app2 = std::fs::canonicalize(&app2).unwrap();
        let dual_ok = probe_macos_aidesk_ui_permission_readiness_with(
            true,
            &user_home,
            uid,
            true,
            99999,
            110_000,
            &both_candidates,
            |p| async move { verify_macos_app_bundle_async(&p, &DummyAsyncVerifier(Ok(()))).await },
            move |pid, got_uid, exec| {
                let canonical_app2 = canonical_app2.clone();
                async move {
                    let exec2_cand = canonical_app2
                        .join("Contents")
                        .join("MacOS")
                        .join(MACOS_AIDESK_EXECUTABLE);
                    pid == 45261
                        && got_uid == uid
                        && parse_ps_aidesk_ui_process_match(
                            &format!("  {uid} {} --aidesk-background", exec2_cand.display()),
                            uid,
                            &exec,
                        )
                }
            },
        )
        .await;
        assert_eq!(
            dual_ok,
            Some(MacosUiPermissionReadiness {
                worker_permissions: MacosPermissionReadiness {
                    screen_recording: true,
                    accessibility: true,
                },
                app_full_disk_access: MacosPermissionState::Granted,
            })
        );

        // Compile/borrow-check guard for `Fn` capture & multi-call reuse on non-macOS hosts:
        // capturing a Copy unit verifier into the `Fn` closure across two candidates must work.
        #[derive(Clone, Copy)]
        struct CopyDummyVerifier;
        impl AsyncMacosAppVerifier for CopyDummyVerifier {
            fn verify_codesign<'a>(
                &'a self,
                _canonical_app_path: &'a Path,
                _expected_team_id: &'a str,
                _expected_designated_requirement: &'a str,
            ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>> {
                Box::pin(async { Ok(()) })
            }
        }
        let copy_verifier = CopyDummyVerifier;
        let canonical_app2_for_copy = std::fs::canonicalize(&app2).unwrap();
        let copy_dual_ok = probe_macos_aidesk_ui_permission_readiness_with(
            true,
            &user_home,
            uid,
            true,
            99999,
            110_000,
            &both_candidates,
            move |p| {
                let v = copy_verifier;
                async move { verify_macos_app_bundle_async(&p, &v).await }
            },
            move |pid, got_uid, exec| {
                let canonical_app2 = canonical_app2_for_copy.clone();
                async move {
                    let exec2_cand = canonical_app2
                        .join("Contents")
                        .join("MacOS")
                        .join(MACOS_AIDESK_EXECUTABLE);
                    pid == 45261
                        && got_uid == uid
                        && parse_ps_aidesk_ui_process_match(
                            &format!("  {uid} {} --aidesk-background", exec2_cand.display()),
                            uid,
                            &exec,
                        )
                }
            },
        )
        .await;
        assert_eq!(copy_dual_ok, dual_ok);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn root_probe_resolution_prefers_ui_readiness_and_avoids_false_denial_when_missing() {
        let ui_ready = MacosUiPermissionReadiness {
            worker_permissions: MacosPermissionReadiness {
                screen_recording: true,
                accessibility: true,
            },
            app_full_disk_access: MacosPermissionState::Granted,
        };
        let resolved_ui = resolve_macos_extras_from_probes(
            true,
            Some(ui_ready),
            Some(MacosPermissionReadiness {
                screen_recording: false,
                accessibility: false,
            }),
            MacosPermissionState::Denied,
            MacosPermissionState::Granted,
        );
        assert_eq!(resolved_ui.worker_permissions, Some(ui_ready.worker_permissions));
        assert_eq!(resolved_ui.app_full_disk_access, MacosPermissionState::Granted);

        let root_without_ui = resolve_macos_extras_from_probes(
            true,
            None,
            Some(MacosPermissionReadiness {
                screen_recording: false,
                accessibility: false,
            }),
            MacosPermissionState::Denied,
            MacosPermissionState::Unknown,
        );
        assert_eq!(root_without_ui.worker_permissions, None);
        assert_eq!(root_without_ui.app_full_disk_access, MacosPermissionState::Unknown);

        let non_root_fallback = resolve_macos_extras_from_probes(
            false,
            None,
            Some(MacosPermissionReadiness {
                screen_recording: true,
                accessibility: false,
            }),
            MacosPermissionState::Denied,
            MacosPermissionState::Granted,
        );
        assert_eq!(
            non_root_fallback.worker_permissions,
            Some(MacosPermissionReadiness {
                screen_recording: true,
                accessibility: false,
            })
        );
        assert_eq!(non_root_fallback.app_full_disk_access, MacosPermissionState::Denied);
    }
}
