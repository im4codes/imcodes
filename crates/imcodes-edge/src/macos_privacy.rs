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
//!   the console user's `fda-status.json` AND cross-checked against a live coding daemon PID
//!   owned by that console user. `imcodes-edge` MUST NOT treat its own `TCC.db` access as the
//!   coding daemon's FDA state; missing/stale/dead-PID records yield `"unknown"`.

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
pub const MACOS_FDA_PROBE_PATH: &str = "/Library/Application Support/com.apple.TCC/TCC.db";
pub const CONTROLLED_NODE_SKIP_POST_INSTALL_ONBOARDING_ENV: &str =
    "IMCODES_SKIP_POST_INSTALL_ONBOARDING";
pub const IMCODES_HOME_ENV: &str = "IMCODES_HOME";

pub const PENDING_SETUP_PROBE_RETRY_MS: u64 = 4_000;
pub const PENDING_SETUP_PROBE_READY_TTL_MS: u64 = 30_000;

const PERMISSION_READINESS_TIMEOUT: Duration = Duration::from_secs(8);
const PERMISSION_READINESS_MAX_OUTPUT_BYTES: usize = 64 * 1024;
const ONBOARDING_OPEN_TIMEOUT: Duration = Duration::from_secs(10);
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
const MAX_INFO_PLIST_BYTES: u64 = 512 * 1024;

#[cfg(unix)]
use crate::remote_desktop::ipc::{
    verify_macos_responsible_app_identity_with, MacosAquaUserSession, MacosResponsibleAppVerifier,
    RealMacosResponsibleAppVerifier, MACOS_AIDESK_EXECUTABLE, MACOS_AIDESK_RESPONSIBLE_APP_PATH,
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

/// Parses stdout of `aidesk-agent --aidesk-fs-request <req>` (`IMCODES-FS-V1`) into an app FDA
/// state. Only explicit `permission_denied` maps to `Denied`; valid non-error listings map to
/// `Granted`; `permission_unknown` or malformed/unparseable answers map to `Unknown`.
pub fn parse_aidesk_fs_delegate_fda_outcome(stdout: &str) -> MacosPermissionState {
    let normalized = stdout.replace("\r\n", "\n");
    let mut lines = normalized.lines().filter(|l| !l.is_empty());
    let Some(header) = lines.next() else {
        return MacosPermissionState::Unknown;
    };
    if header != "IMCODES-FS-V1" {
        return MacosPermissionState::Unknown;
    }
    let mut saw_realpath = false;
    let mut saw_end = false;
    for line in lines {
        if let Some(reason) = line.strip_prefix("error ") {
            return match reason.trim() {
                "permission_denied" => MacosPermissionState::Denied,
                _ => MacosPermissionState::Unknown,
            };
        }
        if line.starts_with("realpath ") {
            saw_realpath = true;
        } else if line.starts_with("end ") {
            saw_end = true;
        }
    }
    if saw_realpath && saw_end {
        MacosPermissionState::Granted
    } else {
        MacosPermissionState::Unknown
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

fn non_empty_trimmed_env(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn current_epoch_ms() -> u64 {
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
/// background with `4s` retry when incomplete/unavailable and `30s` TTL when all app permissions
/// are granted and the coding daemon is not denied.
pub struct MacosLocalPanelExtrasProvider {
    is_macos: bool,
    state: Arc<Mutex<CachedExtrasState>>,
    probe_fn: ExtrasProbeFn,
    now_ms: NowMsFn,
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
            Arc::new(|| Box::pin(probe_live_macos_panel_extras())),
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
        }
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
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    let mut reset_guard = InFlightResetGuard {
                        state: Arc::clone(&state_ref),
                        committed: false,
                    };
                    let fresh = probe().await;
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

fn is_unlinked_directory(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|m| !m.file_type().is_symlink() && m.is_dir())
        .unwrap_or(false)
}

fn is_unlinked_regular_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|m| !m.file_type().is_symlink() && m.is_file())
        .unwrap_or(false)
}

pub fn default_macos_aidesk_app_candidates() -> [&'static str; 2] {
    [MACOS_AIDESK_RESPONSIBLE_APP_PATH, MACOS_AIDESK_APPLICATION_PATH]
}

#[cfg(target_os = "macos")]
async fn resolve_probe_console_user_session() -> Option<MacosAquaUserSession> {
    use crate::remote_desktop::ipc::{
        resolve_macos_aqua_user_session_with, RealMacosSystemCommandRunner,
    };
    use std::os::unix::fs::MetadataExt;
    let runner = RealMacosSystemCommandRunner;
    let console_uid = std::fs::metadata("/dev/console").ok().map(|m| m.uid());
    resolve_macos_aqua_user_session_with(console_uid, &runner)
        .await
        .ok()
}

#[cfg(target_os = "macos")]
async fn run_verified_aidesk_app_command(
    canonical_app_path: &Path,
    user: &MacosAquaUserSession,
    args: &[&str],
    timeout: Duration,
    max_output_bytes: usize,
) -> Result<String, String> {
    use crate::remote_desktop::ipc::{
        MACOS_ENV_PATH, MACOS_LAUNCHCTL_PATH, MACOS_SUDO_PATH,
    };
    let exec_path = canonical_app_path
        .join("Contents")
        .join("MacOS")
        .join(MACOS_AIDESK_EXECUTABLE);

    let mut cmd = if crate::config::is_effective_root() {
        let mut c = tokio::process::Command::new(MACOS_LAUNCHCTL_PATH);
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
        c.args(&cmd_args);
        c
    } else {
        if unsafe { libc::geteuid() } != user.uid {
            return Err("macos_user_mismatch".to_string());
        }
        let mut c = tokio::process::Command::new(&exec_path);
        c.args(args);
        c
    };

    let output = tokio::time::timeout(
        timeout,
        cmd.stdin(std::process::Stdio::null()).output(),
    )
    .await
    .map_err(|_| "macos_aidesk_cmd_timeout".to_string())?
    .map_err(|e| format!("macos_aidesk_cmd_exec:{e}"))?;

    if !output.status.success() {
        return Err(format!("macos_aidesk_cmd_status:{}", output.status));
    }
    if output.stdout.len() > max_output_bytes || output.stderr.len() > max_output_bytes {
        return Err("macos_aidesk_cmd_output_too_large".to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(unix)]
pub(crate) async fn probe_macos_aidesk_app_permission_readiness_with<
    FVerify,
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
    FVerify: Fn(&Path) -> Result<PathBuf, String>,
    FUser: FnOnce() -> FutUser,
    FutUser: Future<Output = Option<MacosAquaUserSession>>,
    FExec: FnOnce(PathBuf, MacosAquaUserSession) -> FutExec,
    FutExec: Future<Output = Result<String, String>>,
{
    if !is_macos {
        return None;
    }
    let candidate = resolve_installed_macos_aidesk_app_path_with(candidates, is_unlinked_directory)?;
    let canonical_app = verify_app(&candidate).ok()?;
    let user = resolve_user().await?;
    let stdout = exec_app(canonical_app, user).await.ok()?;
    parse_aidesk_permission_readiness_json(&stdout)
}

pub async fn probe_macos_aidesk_app_permission_readiness() -> Option<MacosPermissionReadiness> {
    #[cfg(target_os = "macos")]
    {
        let verifier = RealMacosResponsibleAppVerifier;
        probe_macos_aidesk_app_permission_readiness_with(
            true,
            &default_macos_aidesk_app_candidates(),
            |p| verify_macos_responsible_app_identity_with(p, &verifier),
            resolve_probe_console_user_session,
            |canonical_app, user| async move {
                run_verified_aidesk_app_command(
                    &canonical_app,
                    &user,
                    &["--aidesk-permission-readiness"],
                    PERMISSION_READINESS_TIMEOUT,
                    PERMISSION_READINESS_MAX_OUTPUT_BYTES,
                )
                .await
            },
        )
        .await
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

#[cfg(unix)]
fn verify_macos_app_bundle_for_runtime(
    app_path: &Path,
    verifier: &dyn MacosResponsibleAppVerifier,
) -> Result<PathBuf, String> {
    verify_macos_responsible_app_identity_with(app_path, verifier)
}

fn read_safe_contained_small_utf8(state_dir: &Path, file_name: &str, max_bytes: u64) -> Option<String> {
    if !is_unlinked_directory(state_dir) {
        return None;
    }
    let path = state_dir.join(file_name);
    let lstat = std::fs::symlink_metadata(&path).ok()?;
    if lstat.file_type().is_symlink() || !lstat.is_file() || lstat.len() > max_bytes {
        return None;
    }
    let file = std::fs::File::open(&path).ok()?;
    let opened = file.metadata().ok()?;
    if !opened.is_file() || opened.len() > max_bytes {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if lstat.dev() != opened.dev() || lstat.ino() != opened.ino() {
            return None;
        }
    }
    use std::io::Read;
    let mut buf = String::new();
    file.take(max_bytes + 1).read_to_string(&mut buf).ok()?;
    if buf.len() as u64 > max_bytes {
        return None;
    }
    Some(buf)
}

#[cfg(target_os = "macos")]
fn verify_coding_daemon_pid_on_macos(pid: u32, expected_uid: u32) -> bool {
    if pid == 0 || pid == std::process::id() {
        return false;
    }
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if rc != 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::EPERM) {
            return false;
        }
    }
    let Ok(out) = std::process::Command::new("/bin/ps")
        .args(["-p", &pid.to_string(), "-o", "uid=,command="])
        .stdin(std::process::Stdio::null())
        .output()
    else {
        return false;
    };
    if !out.status.success() {
        return false;
    }
    parse_ps_coding_daemon_match(&String::from_utf8_lossy(&out.stdout), expected_uid)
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

fn is_coding_daemon_command(cmd: &str) -> bool {
    let lower = cmd.to_ascii_lowercase();
    if lower.contains("imcodes-edge") {
        return false;
    }
    lower.contains("imcodes")
        || lower.contains("dist/src/index.js")
        || lower.contains("src/index.ts")
        || lower.contains("daemon-runtime")
}

/// Probes the FULL coding daemon's FDA status (`daemonFullDiskAccess`) from the console user's
/// `fda-status.json`, verifying `record.pid` is alive and belongs to that user's coding daemon.
pub fn probe_macos_daemon_full_disk_access_with<FVerifyPid>(
    is_macos: bool,
    user_state_dir: &Path,
    expected_uid: u32,
    self_pid: u32,
    verify_daemon_pid: FVerifyPid,
) -> MacosPermissionState
where
    FVerifyPid: FnOnce(u32, u32) -> bool,
{
    if !is_macos {
        return MacosPermissionState::Unknown;
    }
    let Some(raw) = read_safe_contained_small_utf8(user_state_dir, MACOS_FDA_STATUS_FILE, MAX_FDA_STATUS_BYTES) else {
        return MacosPermissionState::Unknown;
    };
    let Some((record, daemon_state)) = parse_macos_fda_status_record(&raw) else {
        return MacosPermissionState::Unknown;
    };
    if record.pid == self_pid || !verify_daemon_pid(record.pid, expected_uid) {
        return MacosPermissionState::Unknown;
    }
    daemon_state
}

#[cfg(target_os = "macos")]
async fn probe_macos_daemon_full_disk_access() -> MacosPermissionState {
    let Some(user) = resolve_probe_console_user_session().await else {
        return MacosPermissionState::Unknown;
    };
    let imcodes_home = non_empty_trimmed_env(IMCODES_HOME_ENV);
    let proc_home = non_empty_trimmed_env("HOME").map(PathBuf::from);
    let state_dir = resolve_macos_state_dir_for_home(
        Path::new(&user.home),
        imcodes_home.as_deref(),
        proc_home.as_deref(),
    );
    let uid = user.uid;
    tokio::task::spawn_blocking(move || {
        probe_macos_daemon_full_disk_access_with(
            true,
            &state_dir,
            uid,
            std::process::id(),
            verify_coding_daemon_pid_on_macos,
        )
    })
    .await
    .unwrap_or(MacosPermissionState::Unknown)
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

#[cfg(unix)]
fn sweep_stale_fs_requests(dir: &Path, now_ms: u64) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|s| s.to_str()) != Some("req") {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&p) else {
            continue;
        };
        if !meta.is_file() || meta.file_type().is_symlink() {
            continue;
        }
        let Ok(mtime) = meta.modified() else {
            continue;
        };
        let mtime_ms = mtime
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(now_ms);
        if now_ms.saturating_sub(mtime_ms) > FS_DELEGATE_STALE_REQUEST_MS {
            let _ = std::fs::remove_file(&p);
        }
    }
}

#[cfg(target_os = "macos")]
async fn probe_macos_app_full_disk_access() -> MacosPermissionState {
    let verifier = RealMacosResponsibleAppVerifier;
    let now_ms = current_epoch_ms();
    let mut nonce_bytes = [0u8; 16];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut nonce_bytes);
    let nonce = hex_encode_bytes(&nonce_bytes);
    probe_macos_app_full_disk_access_with(
        true,
        crate::config::is_effective_root(),
        &default_macos_aidesk_app_candidates(),
        |p| verify_macos_app_bundle_for_runtime(p, &verifier),
        resolve_probe_console_user_session,
        Path::new(AIDESK_FS_DELEGATE_RUNTIME_ROOT),
        Path::new(AIDESK_FS_DELEGATE_TRUSTED_CHAIN_START),
        0,
        now_ms,
        &nonce,
        |canonical_app, user, req_arg| async move {
            run_verified_aidesk_app_command(
                &canonical_app,
                &user,
                &[AIDESK_FS_DELEGATE_REQUEST_FLAG, &req_arg],
                FS_DELEGATE_PROBE_TIMEOUT,
                FS_DELEGATE_MAX_OUTPUT_BYTES,
            )
            .await
        },
    )
    .await
}

#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn probe_macos_app_full_disk_access_with<
    FVerify,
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
    FVerify: Fn(&Path) -> Result<PathBuf, String>,
    FUser: FnOnce() -> FutUser,
    FutUser: Future<Output = Option<MacosAquaUserSession>>,
    FExec: FnOnce(PathBuf, MacosAquaUserSession, String) -> FutExec,
    FutExec: Future<Output = Result<String, String>>,
{
    use std::io::Write;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
    if !is_macos || !is_effective_root {
        return MacosPermissionState::Unknown;
    }
    let Some(app_candidate) =
        resolve_installed_macos_aidesk_app_path_with(candidates, is_unlinked_directory)
    else {
        return MacosPermissionState::Unknown;
    };
    let Ok(canonical_app) = verify_app(&app_candidate) else {
        return MacosPermissionState::Unknown;
    };
    let contents_dir = canonical_app.join("Contents");
    let Some(plist) =
        read_safe_contained_small_utf8(&contents_dir, "Info.plist", MAX_INFO_PLIST_BYTES)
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
    for target in [trusted_chain_start, runtime_root, req_dir.as_path()] {
        match std::fs::create_dir(target) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return MacosPermissionState::Unknown,
        }
        let _ = std::fs::set_permissions(target, std::fs::Permissions::from_mode(0o755));
        let Ok(meta) = std::fs::symlink_metadata(target) else {
            return MacosPermissionState::Unknown;
        };
        if !meta.is_dir()
            || meta.file_type().is_symlink()
            || meta.uid() != required_owner_uid
            || (meta.mode() & 0o022) != 0
        {
            return MacosPermissionState::Unknown;
        }
    }

    sweep_stale_fs_requests(&req_dir, now_ms);
    let req_path = req_dir.join(format!("{nonce}.req"));
    let tcc_dir = Path::new(MACOS_FDA_PROBE_PATH)
        .parent()
        .unwrap_or_else(|| Path::new("/Library/Application Support/com.apple.TCC"));
    let path_hex = hex_encode_bytes(tcc_dir.to_string_lossy().as_bytes());
    let body = format!(
        "v=1\nop=list\npath_hex={path_hex}\ncreated_ms={now_ms}\nexpires_ms={}\nnonce={nonce}\n",
        now_ms.saturating_add(FS_DELEGATE_REQUEST_TTL_MS)
    );

    let create_res = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .custom_flags(libc::O_NOFOLLOW)
        .mode(0o644)
        .open(&req_path);
    let Ok(mut file) = create_res else {
        return MacosPermissionState::Unknown;
    };
    let write_ok = file.write_all(body.as_bytes()).is_ok();
    drop(file);
    let _ = std::fs::set_permissions(&req_path, std::fs::Permissions::from_mode(0o644));
    if !write_ok {
        let _ = std::fs::remove_file(&req_path);
        return MacosPermissionState::Unknown;
    }

    let req_arg = req_path.to_string_lossy().into_owned();
    let res = exec_app(canonical_app, user, req_arg).await;
    let _ = std::fs::remove_file(&req_path);
    match res {
        Ok(stdout) => parse_aidesk_fs_delegate_fda_outcome(&stdout),
        Err(_) => MacosPermissionState::Unknown,
    }
}

pub async fn probe_live_macos_panel_extras() -> MacosExtrasProbeSnapshot {
    #[cfg(target_os = "macos")]
    {
        let (worker_permissions, app_full_disk_access, daemon_full_disk_access) = tokio::join!(
            probe_macos_aidesk_app_permission_readiness(),
            probe_macos_app_full_disk_access(),
            probe_macos_daemon_full_disk_access(),
        );
        MacosExtrasProbeSnapshot {
            worker_permissions,
            app_full_disk_access,
            daemon_full_disk_access,
        }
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

fn serialize_in_process_marker_queue() -> &'static Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>> {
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

#[cfg(target_os = "macos")]
pub struct DarwinExlockMarkerGuard {
    file: Option<std::fs::File>,
    pub identity: MarkerIdentity,
}

#[cfg(target_os = "macos")]
impl Drop for DarwinExlockMarkerGuard {
    fn drop(&mut self) {
        self.file.take();
    }
}

#[cfg(target_os = "macos")]
pub fn acquire_darwin_exlock_marker_lock(marker_path: &Path) -> Option<DarwinExlockMarkerGuard> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    if !is_unlinked_regular_file(marker_path) {
        return None;
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_EXLOCK | libc::O_NONBLOCK | libc::O_NOFOLLOW)
        .open(marker_path)
        .ok()?;
    let fd_meta = file.metadata().ok()?;
    let path_meta = std::fs::symlink_metadata(marker_path).ok()?;
    if !fd_meta.is_file()
        || path_meta.file_type().is_symlink()
        || !path_meta.is_file()
        || fd_meta.dev() != path_meta.dev()
        || fd_meta.ino() != path_meta.ino()
    {
        return None;
    }
    Some(DarwinExlockMarkerGuard {
        file: Some(file),
        identity: MarkerIdentity {
            dev: fd_meta.dev(),
            ino: fd_meta.ino(),
        },
    })
}

fn remove_regular_marker_file(marker_path: &Path, expected_identity: Option<MarkerIdentity>) {
    let Ok(meta) = std::fs::symlink_metadata(marker_path) else {
        return;
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return;
    }
    #[cfg(unix)]
    if let Some(expected) = expected_identity {
        use std::os::unix::fs::MetadataExt;
        if meta.dev() != expected.dev || meta.ino() != expected.ino {
            return;
        }
    }
    #[cfg(not(unix))]
    let _ = expected_identity;
    let _ = std::fs::remove_file(marker_path);
}

#[cfg(unix)]
fn write_marker_for_user(
    user_state_dir: &Path,
    marker_path: &Path,
    running_as_root: bool,
    target_uid: u32,
    target_gid: u32,
    use_darwin_exlock: bool,
) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    use std::os::unix::io::AsRawFd;

    let mut created_dir = false;
    match std::fs::create_dir(user_state_dir) {
        Ok(()) => created_dir = true,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(format!("create_dir_failed:{e}")),
    }

    if created_dir {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(user_state_dir, std::fs::Permissions::from_mode(0o700));
        let dir_handle = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(user_state_dir)
            .map_err(|e| format!("open_dir_failed:{e}"))?;
        let dir_meta = dir_handle
            .metadata()
            .map_err(|e| format!("stat_dir_failed:{e}"))?;
        if !dir_meta.is_dir() {
            return Err("invalid_macos_onboarding_state_dir".to_string());
        }
        if running_as_root && target_uid != 0 {
            unsafe {
                let _ = libc::fchown(
                    dir_handle.as_raw_fd(),
                    target_uid as libc::uid_t,
                    target_gid as libc::gid_t,
                );
            }
        }
    } else {
        let existing_dir = std::fs::symlink_metadata(user_state_dir)
            .map_err(|e| format!("lstat_dir_failed:{e}"))?;
        if existing_dir.file_type().is_symlink() || !existing_dir.is_dir() {
            return Err("invalid_macos_onboarding_state_dir".to_string());
        }
    }

    let mut flags = libc::O_NOFOLLOW;
    #[cfg(target_os = "macos")]
    if use_darwin_exlock {
        flags |= libc::O_EXLOCK | libc::O_NONBLOCK;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = use_darwin_exlock;

    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(flags)
        .open(marker_path)
    {
        Ok(mut handle) => {
            let line = format!("{}\n", current_epoch_ms());
            handle
                .write_all(line.as_bytes())
                .map_err(|e| format!("write_marker_failed:{e}"))?;
            if running_as_root && target_uid != 0 {
                let fd = handle.as_raw_fd();
                unsafe {
                    let _ = libc::fchown(
                        fd,
                        target_uid as libc::uid_t,
                        target_gid as libc::gid_t,
                    );
                }
            }
            let _ = handle.metadata().map(|m| (m.dev(), m.ino()));
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            let existing = std::fs::symlink_metadata(marker_path)
                .map_err(|err| format!("lstat_marker_failed:{err}"))?;
            if existing.file_type().is_symlink() || !existing.is_file() {
                return Err("invalid_macos_onboarding_marker".to_string());
            }
            Ok(())
        }
        Err(e) => Err(format!("open_marker_failed:{e}")),
    }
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
    let mut cmd = if crate::config::is_effective_root() {
        let mut c = tokio::process::Command::new(MACOS_LAUNCHCTL_PATH);
        c.args([
            "asuser",
            &user.uid.to_string(),
            MACOS_SUDO_PATH,
            "-n",
            "-u",
            &user.name,
            MACOS_ENV_PATH,
            &format!("HOME={}", user.home),
            &format!("TMPDIR={}", user.temp_dir),
            MACOS_OPEN_PATH,
            "-a",
            &app_arg,
        ]);
        c
    } else {
        if unsafe { libc::geteuid() } != user.uid {
            return Err("macos_user_mismatch".to_string());
        }
        let mut c = tokio::process::Command::new(MACOS_OPEN_PATH);
        c.args(["-a", &app_arg]);
        c
    };

    let output = tokio::time::timeout(
        ONBOARDING_OPEN_TIMEOUT,
        cmd.stdin(std::process::Stdio::null()).output(),
    )
    .await
    .map_err(|_| "macos_onboarding_launch_timeout".to_string())?
    .map_err(|e| format!("macos_onboarding_launch_exec:{e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("macos_onboarding_launch_failed:{}", output.status)
        } else {
            stderr
        });
    }
    Ok(())
}

pub trait MarkerLockReleaser: Send {
    fn identity(&self) -> Option<MarkerIdentity>;
}

#[cfg(target_os = "macos")]
impl MarkerLockReleaser for DarwinExlockMarkerGuard {
    fn identity(&self) -> Option<MarkerIdentity> {
        Some(self.identity)
    }
}

#[cfg(unix)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn consume_queued_macos_permission_onboarding_with<
    FVerify,
    FUser,
    FutUser,
    FAcquireLock,
    FLaunch,
    FutLaunch,
>(
    is_macos: bool,
    imcodes_home_env: Option<&str>,
    candidates: &[&str],
    verify_app: FVerify,
    resolve_user: FUser,
    user_state_dir_override: Option<PathBuf>,
    acquire_lock: FAcquireLock,
    launch_user_app: FLaunch,
) -> bool
where
    FVerify: Fn(&Path) -> Result<PathBuf, String>,
    FUser: FnOnce() -> FutUser,
    FutUser: Future<Output = Option<MacosAquaUserSession>>,
    FAcquireLock: FnOnce(&Path) -> Option<Box<dyn MarkerLockReleaser>>,
    FLaunch: FnOnce(MacosAquaUserSession, PathBuf) -> FutLaunch,
    FutLaunch: Future<Output = Result<(), String>>,
{
    if !is_macos || imcodes_home_env.is_some_and(|s| !s.trim().is_empty()) {
        return false;
    }
    let Some(app_candidate) =
        resolve_installed_macos_aidesk_app_path_with(candidates, is_unlinked_directory)
    else {
        return false;
    };
    let Ok(canonical_app) = verify_app(&app_candidate) else {
        return false;
    };
    let Some(user) = resolve_user().await else {
        return false;
    };
    let user_state_dir =
        user_state_dir_override.unwrap_or_else(|| PathBuf::from(&user.home).join(".imcodes"));
    if !is_unlinked_directory(&user_state_dir) {
        return false;
    }
    let marker_path = user_state_dir.join(MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
    let in_proc_mutex = in_process_marker_mutex(&marker_path);
    let _in_proc_guard = in_proc_mutex.lock().await;
    let Some(lock_guard) = acquire_lock(&marker_path) else {
        return false;
    };
    if launch_user_app(user, canonical_app).await.is_err() {
        drop(lock_guard);
        return false;
    }
    remove_regular_marker_file(&marker_path, lock_guard.identity());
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
        let verifier = RealMacosResponsibleAppVerifier;
        consume_queued_macos_permission_onboarding_with(
            true,
            imcodes_home.as_deref(),
            &default_macos_aidesk_app_candidates(),
            |p| verify_macos_app_bundle_for_runtime(p, &verifier),
            resolve_probe_console_user_session,
            None,
            |p| {
                acquire_darwin_exlock_marker_lock(p)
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
    FUser,
    FutUser,
    FAcquireLock,
    FLaunch,
    FutLaunch,
>(
    is_macos: bool,
    headless_profile: bool,
    imcodes_home_env: Option<&str>,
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
    FVerify: Fn(&Path) -> Result<PathBuf, String>,
    FUser: FnOnce() -> FutUser,
    FutUser: Future<Output = Option<MacosAquaUserSession>>,
    FAcquireLock: FnOnce(&Path) -> Option<Box<dyn MarkerLockReleaser>>,
    FLaunch: FnOnce(MacosAquaUserSession, PathBuf) -> FutLaunch,
    FutLaunch: Future<Output = Result<(), String>>,
{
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
    let marker_path = user_state_dir.join(MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
    if write_marker_for_user(
        &user_state_dir,
        &marker_path,
        running_as_root,
        user.uid,
        user.gid,
        use_darwin_exlock,
    )
    .is_err()
    {
        return OnboardingOutcome::Skipped;
    }

    let Some(app_candidate) =
        resolve_installed_macos_aidesk_app_path_with(candidates, is_unlinked_directory)
    else {
        return OnboardingOutcome::Queued;
    };
    if verify_app(&app_candidate).is_err() {
        return OnboardingOutcome::Queued;
    }

    let launched = consume_queued_macos_permission_onboarding_with(
        true,
        imcodes_home_env,
        candidates,
        verify_app,
        || async { Some(user) },
        Some(user_state_dir),
        acquire_lock,
        launch_user_app,
    )
    .await;

    if launched || !is_unlinked_regular_file(&marker_path) {
        OnboardingOutcome::Launched
    } else {
        OnboardingOutcome::Queued
    }
}

pub async fn open_or_queue_macos_permission_onboarding_for_console_user(
    headless_profile: bool,
) -> OnboardingOutcome {
    #[cfg(target_os = "macos")]
    {
        let imcodes_home = non_empty_trimmed_env(IMCODES_HOME_ENV);
        let running_as_root = crate::config::is_effective_root();
        let verifier = RealMacosResponsibleAppVerifier;
        open_or_queue_macos_permission_onboarding_for_console_user_with(
            true,
            headless_profile,
            imcodes_home.as_deref(),
            running_as_root,
            true,
            &default_macos_aidesk_app_candidates(),
            |p| verify_macos_app_bundle_for_runtime(p, &verifier),
            resolve_probe_console_user_session,
            None,
            |p| {
                acquire_darwin_exlock_marker_lock(p)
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

/// Evaluates the standalone post-install onboarding gate and invokes `open_or_queue` only when
/// all platform/scope/disposition invariants allow it.
pub async fn trigger_standalone_controlled_node_post_install_onboarding_with<FOpen, FutOpen>(
    installer_launch: bool,
    disposition: InstallDisposition,
    is_macos: bool,
    headless_profile: bool,
    imcodes_home_env: Option<&str>,
    skip_onboarding_env: Option<&str>,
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
    open_or_queue().await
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

        let verified = build_local_panel_extras(
            true,
            Some(MacosPermissionReadiness {
                screen_recording: true,
                accessibility: false,
            }),
            MacosPermissionState::Granted,
            MacosPermissionState::Denied,
        );
        let vperms = verified.permissions.unwrap();
        assert_eq!(vperms.get("screenRecording").map(String::as_str), Some("granted"));
        assert_eq!(vperms.get("accessibility").map(String::as_str), Some("denied"));
        assert_eq!(vperms.get("fullDiskAccess").map(String::as_str), Some("granted"));
        assert_eq!(verified.daemon_full_disk_access.as_deref(), Some("denied"));
    }

    #[test]
    fn readiness_and_fda_parsers_validate_strictly() {
        assert_eq!(
            parse_aidesk_permission_readiness_json(r#"{"screenRecording":true,"accessibility":false}"#),
            Some(MacosPermissionReadiness {
                screen_recording: true,
                accessibility: false,
            })
        );
        assert_eq!(parse_aidesk_permission_readiness_json(r#"{"screenRecording":"yes","accessibility":true}"#), None);
        assert_eq!(parse_aidesk_permission_readiness_json("not json"), None);

        assert_eq!(
            parse_aidesk_fs_delegate_fda_outcome("IMCODES-FS-V1\nrealpath 2f\nentry d 61\nend 1 0\n"),
            MacosPermissionState::Granted
        );
        assert_eq!(
            parse_aidesk_fs_delegate_fda_outcome("IMCODES-FS-V1\nerror permission_denied\n"),
            MacosPermissionState::Denied
        );
        assert_eq!(
            parse_aidesk_fs_delegate_fda_outcome("IMCODES-FS-V1\nerror permission_unknown\n"),
            MacosPermissionState::Unknown
        );
        assert_eq!(
            parse_aidesk_fs_delegate_fda_outcome("garbage"),
            MacosPermissionState::Unknown
        );

        assert!(plist_supports_fs_delegate_list(
            "<plist><dict><key>AideskFsDelegateVersion</key><integer>1</integer><key>AideskFsDelegateOps</key><string>list list_meta</string></dict></plist>"
        ));
        assert!(!plist_supports_fs_delegate_list(
            "<plist><dict><key>AideskFsDelegateVersion</key><integer>2</integer><key>AideskFsDelegateOps</key><string>list</string></dict></plist>"
        ));
        assert!(!plist_supports_fs_delegate_list("<plist><dict></dict></plist>"));
    }

    #[test]
    fn daemon_fda_requires_valid_record_and_live_coding_daemon_pid() {
        let root = std::env::temp_dir().join(format!("imcodes_fda_test_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();

        assert_eq!(
            probe_macos_daemon_full_disk_access_with(true, &root, 501, 9999, |_, _| true),
            MacosPermissionState::Unknown
        );

        let fda_path = root.join(MACOS_FDA_STATUS_FILE);
        std::fs::write(
            &fda_path,
            r#"{"version":1,"checkedAtMs":1000,"pid":4242,"nodePath":"/usr/local/bin/node","nodeKind":"system_package","daemon":"granted","pane":"granted"}"#,
        )
        .unwrap();

        // Live matching coding daemon PID -> Granted
        assert_eq!(
            probe_macos_daemon_full_disk_access_with(true, &root, 501, 9999, |pid, uid| {
                pid == 4242 && uid == 501
            }),
            MacosPermissionState::Granted
        );
        // Dead / mismatched daemon PID -> Unknown
        assert_eq!(
            probe_macos_daemon_full_disk_access_with(true, &root, 501, 9999, |_, _| false),
            MacosPermissionState::Unknown
        );
        // Self PID rejected even if verify callback would allow it
        assert_eq!(
            probe_macos_daemon_full_disk_access_with(true, &root, 501, 4242, |_, _| true),
            MacosPermissionState::Unknown
        );

        assert!(parse_ps_coding_daemon_match("  501 /usr/local/bin/node /Users/a/.nvm/versions/imcodes/dist/src/index.js", 501));
        assert!(!parse_ps_coding_daemon_match("  501 /usr/local/bin/imcodes-edge --daemon", 501));
        assert!(!parse_ps_coding_daemon_match("  502 /usr/local/bin/imcodes", 501));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn extras_provider_is_nonblocking_and_respects_4s_retry_and_30s_ready_ttl() {
        let now = Arc::new(AtomicU64::new(1_000));
        let calls = Arc::new(AtomicUsize::new(0));
        let return_ready = Arc::new(std::sync::atomic::AtomicBool::new(false));

        let provider = MacosLocalPanelExtrasProvider::with_probe(
            true,
            {
                let calls = Arc::clone(&calls);
                let return_ready = Arc::clone(&return_ready);
                Arc::new(move || {
                    let calls = Arc::clone(&calls);
                    let return_ready = Arc::clone(&return_ready);
                    Box::pin(async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(60)).await;
                        if return_ready.load(Ordering::SeqCst) {
                            MacosExtrasProbeSnapshot {
                                worker_permissions: Some(MacosPermissionReadiness {
                                    screen_recording: true,
                                    accessibility: true,
                                }),
                                app_full_disk_access: MacosPermissionState::Granted,
                                daemon_full_disk_access: MacosPermissionState::Granted,
                            }
                        } else {
                            MacosExtrasProbeSnapshot {
                                worker_permissions: Some(MacosPermissionReadiness {
                                    screen_recording: false,
                                    accessibility: true,
                                }),
                                app_full_disk_access: MacosPermissionState::Denied,
                                daemon_full_disk_access: MacosPermissionState::Unknown,
                            }
                        }
                    })
                })
            },
            {
                let now = Arc::clone(&now);
                Arc::new(move || now.load(Ordering::SeqCst))
            },
        );

        let t0 = std::time::Instant::now();
        let initial = provider.snapshot_and_maybe_refresh();
        assert!(t0.elapsed() < Duration::from_millis(40), "must not block /api/state");
        assert_eq!(
            initial.permissions.as_ref().unwrap().get("screenRecording").map(String::as_str),
            Some("unknown")
        );

        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Within 4s retry window -> uses cache without triggering another probe.
        now.store(3_000, Ordering::SeqCst);
        let cached = provider.snapshot_and_maybe_refresh();
        assert_eq!(
            cached.permissions.as_ref().unwrap().get("fullDiskAccess").map(String::as_str),
            Some("denied")
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Past 4s retry window -> refreshes in background to ready state.
        return_ready.store(true, Ordering::SeqCst);
        now.store(5_500, Ordering::SeqCst);
        let _ = provider.snapshot_and_maybe_refresh();
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        let ready = provider.snapshot_and_maybe_refresh();
        assert_eq!(
            ready.permissions.as_ref().unwrap().get("fullDiskAccess").map(String::as_str),
            Some("granted")
        );

        // Ready state enforces 30s TTL: 15s later still cached (no new call); 31s later refreshes.
        now.store(20_500, Ordering::SeqCst);
        let _ = provider.snapshot_and_maybe_refresh();
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        now.store(36_000, Ordering::SeqCst);
        let _ = provider.snapshot_and_maybe_refresh();
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 3);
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
    #[tokio::test]
    async fn readiness_probe_refuses_unverified_and_symlinked_bundle() {
        let dir = std::env::temp_dir().join(format!("imcodes_app_verify_{}", Uuid::new_v4()));
        let app = dir.join("aiDesk.to by IM.codes.app");
        let real_bin_dir = app.join("Contents").join("MacOS");
        std::fs::create_dir_all(&real_bin_dir).unwrap();
        let exec = real_bin_dir.join(MACOS_AIDESK_EXECUTABLE);
        std::fs::write(&exec, b"#!/bin/sh\n").unwrap();

        let sym_app = dir.join("symlink.app");
        std::os::unix::fs::symlink(&app, &sym_app).unwrap();

        let exec_calls = Arc::new(AtomicUsize::new(0));
        // Symlink app directory refused before verification or execution
        let sym_res = probe_macos_aidesk_app_permission_readiness_with(
            true,
            &[sym_app.to_string_lossy().as_ref()],
            |p| verify_macos_responsible_app_identity_with(p, &DummyVerifier(Ok(()))),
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

        // Unsigned/rejected bundle refused without execution
        let unsigned_res = probe_macos_aidesk_app_permission_readiness_with(
            true,
            &[app.to_string_lossy().as_ref()],
            |p| {
                verify_macos_responsible_app_identity_with(
                    p,
                    &DummyVerifier(Err("codesign_failed".to_string())),
                )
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

        // Verified bundle executes cleanly and parses readiness
        let ok_res = probe_macos_aidesk_app_permission_readiness_with(
            true,
            &[app.to_string_lossy().as_ref()],
            |p| verify_macos_responsible_app_identity_with(p, &DummyVerifier(Ok(()))),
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
    struct DummyVerifier(Result<(), String>);

    #[cfg(unix)]
    impl MacosResponsibleAppVerifier for DummyVerifier {
        fn verify_app(&self, _: &Path, _: &str, _: &str, _: &str) -> Result<(), String> {
            self.0.clone()
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn post_install_trigger_guards_and_symlink_rejection() {
        let calls = Arc::new(AtomicUsize::new(0));
        // Skipped for PendingSetup, non-macOS, headless, IMCODES_HOME, and IMCODES_SKIP_POST_INSTALL_ONBOARDING=1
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

        let triggered = trigger_standalone_controlled_node_post_install_onboarding_with(
            true,
            InstallDisposition::HandoffComplete,
            true,
            false,
            None,
            None,
            {
                let calls = Arc::clone(&calls);
                move || async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    OnboardingOutcome::Queued
                }
            },
        )
        .await;
        assert_eq!(triggered, OnboardingOutcome::Queued);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        let triggered_runtime = trigger_standalone_controlled_node_post_install_onboarding_with(
            true,
            InstallDisposition::RunRuntime,
            true,
            false,
            None,
            None,
            {
                let calls = Arc::clone(&calls);
                move || async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    OnboardingOutcome::Launched
                }
            },
        )
        .await;
        assert_eq!(triggered_runtime, OnboardingOutcome::Launched);
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // Symlinked marker file in user_state_dir is rejected cleanly without touching symlink target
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
            false,
            cfg!(target_os = "macos"),
            &[],
            |p| Ok(p.to_path_buf()),
            || async { Some(fake_user(&dir)) },
            Some(state_dir.clone()),
            |_| None,
            |_, _| async { Ok(()) },
        )
        .await;
        assert_eq!(res, OnboardingOutcome::Skipped);
        assert_eq!(std::fs::read(&victim).unwrap(), b"keep");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn darwin_exlock_serializes_concurrent_consumers_and_preserves_marker_on_failure() {
        let dir = std::env::temp_dir().join(format!("imcodes_exlock_test_{}", Uuid::new_v4()));
        let state_dir = dir.join(".imcodes");
        let app = dir.join("aiDesk.to by IM.codes.app");
        std::fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        std::fs::write(app.join("Contents/MacOS").join(MACOS_AIDESK_EXECUTABLE), b"stub").unwrap();
        std::fs::create_dir_all(&state_dir).unwrap();
        let marker = state_dir.join(MACOS_PERMISSION_ONBOARDING_PENDING_FILE);

        // Step 1: Queue marker without app (no candidates) -> Queued
        let queued = open_or_queue_macos_permission_onboarding_for_console_user_with(
            true,
            false,
            None,
            false,
            true,
            &[],
            |p| verify_macos_responsible_app_identity_with(p, &DummyVerifier(Ok(()))),
            || async { Some(fake_user(&dir)) },
            Some(state_dir.clone()),
            |p| acquire_darwin_exlock_marker_lock(p).map(|g| Box::new(g) as Box<dyn MarkerLockReleaser>),
            |_, _| async { Ok(()) },
        )
        .await;
        assert_eq!(queued, OnboardingOutcome::Queued);
        assert!(marker.exists());

        // Step 2: Unsigned bundle refuses launch & keeps marker queued
        let failed_verify = consume_queued_macos_permission_onboarding_with(
            true,
            None,
            &[app.to_string_lossy().as_ref()],
            |p| verify_macos_responsible_app_identity_with(p, &DummyVerifier(Err("bad_sig".into()))),
            || async { Some(fake_user(&dir)) },
            Some(state_dir.clone()),
            |p| acquire_darwin_exlock_marker_lock(p).map(|g| Box::new(g) as Box<dyn MarkerLockReleaser>),
            |_, _| async { Ok(()) },
        )
        .await;
        assert!(!failed_verify);
        assert!(marker.exists());

        // Step 3: Failing launch preserves marker & releases Darwin O_EXLOCK for immediate recovery
        let failed_launch = consume_queued_macos_permission_onboarding_with(
            true,
            None,
            &[app.to_string_lossy().as_ref()],
            |p| verify_macos_responsible_app_identity_with(p, &DummyVerifier(Ok(()))),
            || async { Some(fake_user(&dir)) },
            Some(state_dir.clone()),
            |p| acquire_darwin_exlock_marker_lock(p).map(|g| Box::new(g) as Box<dyn MarkerLockReleaser>),
            |_, _| async { Err("transient_open_fail".into()) },
        )
        .await;
        assert!(!failed_launch);
        assert!(marker.exists());

        // Step 4: Two concurrent consumers race on the same marker -> only 1 launches, marker removed
        let launches = Arc::new(AtomicUsize::new(0));
        let app_str = app.to_string_lossy().into_owned();
        let app_refs = [app_str.as_str()];
        let (r1, r2) = tokio::join!(
            consume_queued_macos_permission_onboarding_with(
                true,
                None,
                &app_refs,
                |p| verify_macos_responsible_app_identity_with(p, &DummyVerifier(Ok(()))),
                || async { Some(fake_user(&dir)) },
                Some(state_dir.clone()),
                |p| acquire_darwin_exlock_marker_lock(p).map(|g| Box::new(g) as Box<dyn MarkerLockReleaser>),
                {
                    let launches = Arc::clone(&launches);
                    move |_, _| async move {
                        launches.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(60)).await;
                        Ok(())
                    }
                },
            ),
            consume_queued_macos_permission_onboarding_with(
                true,
                None,
                &app_refs,
                |p| verify_macos_responsible_app_identity_with(p, &DummyVerifier(Ok(()))),
                || async { Some(fake_user(&dir)) },
                Some(state_dir.clone()),
                |p| acquire_darwin_exlock_marker_lock(p).map(|g| Box::new(g) as Box<dyn MarkerLockReleaser>),
                {
                    let launches = Arc::clone(&launches);
                    move |_, _| async move {
                        launches.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(60)).await;
                        Ok(())
                    }
                },
            ),
        );
        assert_eq!(launches.load(Ordering::SeqCst), 1);
        assert_ne!(r1, r2);
        assert!(!marker.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn app_fda_probe_maps_fs_delegate_outcomes_and_fails_closed_when_unverified() {
        let dir = std::env::temp_dir().join(format!("imcodes_app_fda_{}", Uuid::new_v4()));
        let app = dir.join("aiDesk.to by IM.codes.app");
        std::fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        std::fs::write(app.join("Contents/MacOS").join(MACOS_AIDESK_EXECUTABLE), b"stub").unwrap();
        std::fs::write(
            app.join("Contents/Info.plist"),
            "<plist><dict><key>AideskFsDelegateVersion</key><integer>1</integer><key>AideskFsDelegateOps</key><string>list list_meta</string></dict></plist>",
        )
        .unwrap();
        let chain_start = dir.join("run-root");
        let runtime_root = chain_start.join("fs-delegate");
        let owner_uid = unsafe { libc::getuid() };
        let app_str = app.to_string_lossy().into_owned();
        let app_refs = [app_str.as_str()];

        // Non-root skips probe cleanly -> Unknown without spawning
        let non_root = probe_macos_app_full_disk_access_with(
            true,
            false,
            &app_refs,
            |p| verify_macos_responsible_app_identity_with(p, &DummyVerifier(Ok(()))),
            || async { Some(fake_user(&dir)) },
            &runtime_root,
            &chain_start,
            owner_uid,
            10_000,
            "n1",
            |_, _, _| async { Ok("IMCODES-FS-V1\nrealpath 2f\nend 0 0\n".into()) },
        )
        .await;
        assert_eq!(non_root, MacosPermissionState::Unknown);

        // Verified -> Granted, permission_denied -> Denied, permission_unknown -> Unknown, unsigned -> Unknown
        let granted = probe_macos_app_full_disk_access_with(
            true,
            true,
            &app_refs,
            |p| verify_macos_responsible_app_identity_with(p, &DummyVerifier(Ok(()))),
            || async { Some(fake_user(&dir)) },
            &runtime_root,
            &chain_start,
            owner_uid,
            10_000,
            "n2",
            |_, _, req| async move {
                assert!(std::fs::read_to_string(&req).unwrap().contains("op=list"));
                Ok("IMCODES-FS-V1\nrealpath 2f\nend 0 0\n".into())
            },
        )
        .await;
        assert_eq!(granted, MacosPermissionState::Granted);

        let denied = probe_macos_app_full_disk_access_with(
            true,
            true,
            &app_refs,
            |p| verify_macos_responsible_app_identity_with(p, &DummyVerifier(Ok(()))),
            || async { Some(fake_user(&dir)) },
            &runtime_root,
            &chain_start,
            owner_uid,
            10_000,
            "n3",
            |_, _, _| async { Ok("IMCODES-FS-V1\nerror permission_denied\n".into()) },
        )
        .await;
        assert_eq!(denied, MacosPermissionState::Denied);

        let unknown = probe_macos_app_full_disk_access_with(
            true,
            true,
            &app_refs,
            |p| verify_macos_responsible_app_identity_with(p, &DummyVerifier(Ok(()))),
            || async { Some(fake_user(&dir)) },
            &runtime_root,
            &chain_start,
            owner_uid,
            10_000,
            "n4",
            |_, _, _| async { Ok("IMCODES-FS-V1\nerror permission_unknown\n".into()) },
        )
        .await;
        assert_eq!(unknown, MacosPermissionState::Unknown);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
