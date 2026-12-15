//! Automatic macOS `aiDesk.to by IM.codes.app` menu-bar app refresh.
//!
//! Mirrors `shared/aidesk-app-refresh.ts` and `src/node/macos-aidesk-app-refresh.ts`:
//! detects when an already-running `aidesk-agent` menu-bar process belongs to an older
//! `CFBundleVersion` than the bundle installed on disk, politely terminates it with `SIGTERM`
//! (never `SIGKILL`, never while remote-desktop connections are active, never touching
//! LaunchAgent/worker/FS-delegate processes), relaunches it in the console user's Aqua session,
//! and consumes any queued `macos-permission-onboarding.pending` marker via `crate::macos_privacy`.

use crate::config::EdgeConfig;
use crate::extension::{RemoteDesktopBridge, TryRunIdleError};
use serde::{Deserialize, Serialize};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use tokio::sync::watch;
use tokio::task::JoinHandle;

pub const AIDESK_REFRESH_INITIAL_DELAY_MS: u64 = 45_000;
pub const AIDESK_REFRESH_PENDING_INTERVAL_MS: u64 = 5 * 60 * 1000;
pub const AIDESK_REFRESH_SETTLED_INTERVAL_MS: u64 = 60 * 60 * 1000;
pub const AIDESK_REFRESH_MAX_ATTEMPTS_PER_VERSION: u32 = 3;
pub const AIDESK_REFRESH_MIN_ATTEMPT_SPACING_MS: u64 = 10 * 60 * 1000;
pub const AIDESK_REFRESH_TERMINATE_WAIT_MS: u64 = 5_000;
pub const AIDESK_REFRESH_SHUTDOWN_FINALIZE_WAIT_MS: u64 = 1_000;
pub const AIDESK_REFRESH_TERMINATE_POLL_MS: u64 = 250;
pub const AIDESK_APP_REFRESH_STATE_FILE: &str = "aidesk-app-refresh.json";
pub const AIDESK_HELPER_SYNC_STATE_FILE: &str = "aidesk-helper-sync.json";
pub const AIDESK_HELPER_SYNC_SETTLED_INTERVAL_MS: u64 = 6 * 60 * 60 * 1000;
pub const AIDESK_HELPER_SYNC_RETRY_BASE_MS: u64 = 60 * 1000;
pub const AIDESK_HELPER_SYNC_RETRY_MAX_MS: u64 = 60 * 60 * 1000;
pub const LEGACY_OCU_APP_AGENT_FLAG: &str = "__open-computer-use-app-agent";
pub const LEGACY_OCU_SOCKET_FILE_PREFIX: &str = "open-computer-use-agent";
pub const LEGACY_OCU_RECLAIM_WAIT_MS: u64 = 2_000;
pub const LEGACY_OCU_RECLAIM_POLL_MS: u64 = 100;
pub const LEGACY_OCU_RECLAIM_DEBOUNCE_MS: u64 = 30_000;
const QUIET_LOG_TICKS: u32 = 12;

const LEGACY_OCU_EXECUTABLE_PATHS: [&str; 2] = [
    "/Library/Application Support/imcodes-node-computer-use/Open Computer Use.app/Contents/MacOS/OpenComputerUse",
    "/Library/Application Support/imcodes-node-computer-use/Open Computer Use.app/Contents/MacOS/OpenComputerUseLegacy",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AideskAppRefreshReason {
    Restarted,
    Current,
    NotRunning,
    NoAppInstalled,
    NoUserSession,
    VersionUnknown,
    ActiveSession,
    RetryWait,
    CapReached,
    TerminateTimeout,
    LaunchFailed,
    UnsupportedPlatform,
    Shutdown,
    Error,
}

impl AideskAppRefreshReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Restarted => "restarted",
            Self::Current => "current",
            Self::NotRunning => "not_running",
            Self::NoAppInstalled => "no_app_installed",
            Self::NoUserSession => "no_user_session",
            Self::VersionUnknown => "version_unknown",
            Self::ActiveSession => "active_session",
            Self::RetryWait => "retry_wait",
            Self::CapReached => "cap_reached",
            Self::TerminateTimeout => "terminate_timeout",
            Self::LaunchFailed => "launch_failed",
            Self::UnsupportedPlatform => "unsupported_platform",
            Self::Shutdown => "shutdown",
            Self::Error => "error",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AideskAppProcess {
    pub pid: u32,
    pub args: Vec<String>,
}

fn is_launchservices_psn_arg(arg: &str) -> bool {
    let Some(rest) = arg.strip_prefix("-psn_") else {
        return false;
    };
    let Some((a, b)) = rest.split_once('_') else {
        return false;
    };
    !a.is_empty()
        && !b.is_empty()
        && a.bytes().all(|c| c.is_ascii_digit())
        && b.bytes().all(|c| c.is_ascii_digit())
}

fn is_menu_bar_arg(arg: &str) -> bool {
    arg == "--aidesk-background" || arg == "--aidesk-open-panel" || is_launchservices_psn_arg(arg)
}

/// Parses `ps -axo pid=,uid=,command=` output and returns only menu-bar `aidesk-agent`
/// processes running under `uid` with Dock/Finder (`no args`), `--aidesk-background`,
/// `--aidesk-open-panel`, or a LaunchServices `-psn_<d>_<d>` serial argument.
pub fn parse_aidesk_menu_bar_processes(
    ps_output: &str,
    executable_path: &str,
    uid: u32,
) -> Vec<AideskAppProcess> {
    if executable_path.is_empty() {
        return Vec::new();
    }
    let mut found = Vec::new();
    for line in ps_output.lines() {
        let trimmed = line.trim_start();
        let Some(pid_end) = trimmed.find(char::is_whitespace) else {
            continue;
        };
        let Ok(pid) = trimmed[..pid_end].parse::<u32>() else {
            continue;
        };
        if pid == 0 {
            continue;
        }
        let after_pid = trimmed[pid_end..].trim_start();
        let Some(uid_end) = after_pid.find(char::is_whitespace) else {
            continue;
        };
        let Ok(line_uid) = after_pid[..uid_end].parse::<u32>() else {
            continue;
        };
        if line_uid != uid {
            continue;
        }
        let command = after_pid[uid_end..].trim_start().trim_end();
        if !command.starts_with(executable_path) {
            continue;
        }
        let rest = &command[executable_path.len()..];
        if !rest.is_empty() && !rest.starts_with(' ') {
            continue;
        }
        let args: Vec<String> = if rest.trim().is_empty() {
            Vec::new()
        } else {
            rest.split_whitespace().map(str::to_string).collect()
        };
        if !args.iter().all(|a| is_menu_bar_arg(a)) {
            continue;
        }
        found.push(AideskAppProcess { pid, args });
    }
    found
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegacyOcuAgentProcess {
    pub pid: u32,
    pub executable_path: String,
    pub socket_path: Option<PathBuf>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReclaimLegacyOcuOutcome {
    pub matched: usize,
    pub terminated: usize,
    pub timed_out: usize,
    pub sockets_removed: usize,
}

fn find_standalone_arg_end(haystack: &str, flag: &str) -> Option<usize> {
    let mut start = 0;
    while let Some(rel) = haystack[start..].find(flag) {
        let idx = start + rel;
        let end = idx + flag.len();
        let before_ok = idx == 0
            || haystack[..idx]
                .chars()
                .next_back()
                .is_some_and(char::is_whitespace);
        let after_ok = end == haystack.len()
            || haystack[end..]
                .chars()
                .next()
                .is_some_and(char::is_whitespace);
        if before_ok && after_ok {
            return Some(end);
        }
        start = end;
    }
    None
}

fn extract_legacy_ocu_socket_arg(after_flag: &str) -> Option<PathBuf> {
    let rest = after_flag.trim_start();
    if rest.is_empty() || rest.starts_with('-') {
        return None;
    }
    if rest.starts_with('/') {
        let mut search_from = 0;
        while let Some(rel) = rest[search_from..].find(".sock") {
            let end = search_from + rel + ".sock".len();
            if end == rest.len()
                || rest[end..]
                    .chars()
                    .next()
                    .is_some_and(char::is_whitespace)
            {
                return Some(PathBuf::from(&rest[..end]));
            }
            search_from = end;
        }
    }
    rest.split_whitespace().next().map(PathBuf::from)
}

/// Parses `ps -axo pid=,uid=,command=` output and returns ONLY standalone legacy
/// `/Library/Application Support/imcodes-node-computer-use/Open Computer Use.app/...`
/// processes carrying `__open-computer-use-app-agent` under `uid`.
/// Never matches `aiDesk.to by IM.codes.app` processes or any other UID/path.
pub fn parse_legacy_ocu_app_agent_processes(
    ps_output: &str,
    uid: u32,
) -> Vec<LegacyOcuAgentProcess> {
    let mut found = Vec::new();
    for line in ps_output.lines() {
        let trimmed = line.trim_start();
        let Some(pid_end) = trimmed.find(char::is_whitespace) else {
            continue;
        };
        let Ok(pid) = trimmed[..pid_end].parse::<u32>() else {
            continue;
        };
        if pid == 0 {
            continue;
        }
        let after_pid = trimmed[pid_end..].trim_start();
        let Some(uid_end) = after_pid.find(char::is_whitespace) else {
            continue;
        };
        let Ok(line_uid) = after_pid[..uid_end].parse::<u32>() else {
            continue;
        };
        if line_uid != uid {
            continue;
        }
        let command = after_pid[uid_end..].trim_start().trim_end();
        let Some(matched_prefix) = LEGACY_OCU_EXECUTABLE_PATHS
            .iter()
            .copied()
            .find(|prefix| command.starts_with(prefix))
        else {
            continue;
        };
        let rest = &command[matched_prefix.len()..];
        if !rest.chars().next().is_some_and(char::is_whitespace) {
            continue;
        }
        let Some(flag_end) = find_standalone_arg_end(rest, LEGACY_OCU_APP_AGENT_FLAG) else {
            continue;
        };
        let socket_path = extract_legacy_ocu_socket_arg(&rest[flag_end..]);
        found.push(LegacyOcuAgentProcess {
            pid,
            executable_path: matched_prefix.to_string(),
            socket_path,
        });
    }
    found
}

/// Validates that `path` is a safe per-user macOS temporary Unix socket path under
/// `/var/folders/.../T/open-computer-use-agent*.sock` without traversal components.
pub fn is_safe_legacy_ocu_socket_path(path: &Path) -> bool {
    use std::path::Component;

    let Some(raw) = path.to_str() else {
        return false;
    };
    if raw.contains('\0') || !path.is_absolute() {
        return false;
    }
    let components: Vec<Component<'_>> = path.components().collect();
    // Require at least `/var/folders/<bucket>/T/open-computer-use-agent*.sock`.
    if components.len() < 6 {
        return false;
    }
    if components.iter().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return false;
    }
    if components[0] != Component::RootDir
        || components[1] != Component::Normal(std::ffi::OsStr::new("var"))
        || components[2] != Component::Normal(std::ffi::OsStr::new("folders"))
    {
        return false;
    }
    let parent_idx = components.len() - 2;
    if components[parent_idx] != Component::Normal(std::ffi::OsStr::new("T")) {
        return false;
    }
    for comp in &components[3..parent_idx] {
        let Component::Normal(seg) = comp else {
            return false;
        };
        if seg.is_empty() {
            return false;
        }
    }
    let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    !file_name.is_empty()
        && !file_name.contains('/')
        && file_name.starts_with(LEGACY_OCU_SOCKET_FILE_PREFIX)
        && file_name.ends_with(".sock")
}

#[cfg(unix)]
fn unlink_legacy_socket_verified_in_allowed_roots(
    path: &Path,
    expected_uid: u32,
    allowed_canonical_roots: &[&Path],
) -> Result<bool, String> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};

    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("legacy_ocu_socket_stat:{e}")),
    };
    if meta.file_type().is_symlink() {
        return Err("legacy_ocu_socket_symlink_rejected".to_string());
    }
    if !meta.file_type().is_socket() {
        return Err("legacy_ocu_socket_not_unix_socket".to_string());
    }
    if meta.uid() != expected_uid {
        return Err("legacy_ocu_socket_uid_mismatch".to_string());
    }
    let Some(parent) = path.parent() else {
        return Err("legacy_ocu_socket_missing_parent".to_string());
    };
    let parent_meta = std::fs::symlink_metadata(parent)
        .map_err(|e| format!("legacy_ocu_socket_parent_stat:{e}"))?;
    if parent_meta.file_type().is_symlink() || !parent_meta.is_dir() {
        return Err("legacy_ocu_socket_parent_untrusted".to_string());
    }
    let canon_parent = std::fs::canonicalize(parent)
        .map_err(|e| format!("legacy_ocu_socket_parent_canonicalize:{e}"))?;
    if canon_parent.file_name().and_then(|n| n.to_str()) != Some("T")
        || !allowed_canonical_roots
            .iter()
            .any(|root| canon_parent.starts_with(root))
    {
        return Err("legacy_ocu_socket_parent_escaped_root".to_string());
    }
    match std::fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("legacy_ocu_socket_unlink:{e}")),
    }
}

pub fn unlink_safe_legacy_ocu_socket(path: &Path, expected_uid: u32) -> Result<bool, String> {
    if !is_safe_legacy_ocu_socket_path(path) {
        return Err("legacy_ocu_socket_unsafe_path".to_string());
    }
    #[cfg(unix)]
    {
        unlink_legacy_socket_verified_in_allowed_roots(
            path,
            expected_uid,
            &[Path::new("/private/var/folders"), Path::new("/var/folders")],
        )
    }
    #[cfg(not(unix))]
    {
        let _ = expected_uid;
        Ok(false)
    }
}

pub async fn reclaim_legacy_ocu_app_agent_from_ps_with<
    FTerm,
    FAlive,
    FSleep,
    FSleepFut,
    FUnlink,
>(
    ps_output: &str,
    uid: u32,
    max_wait_ms: u64,
    poll_ms: u64,
    mut terminate_fn: FTerm,
    mut is_alive_fn: FAlive,
    mut sleep_fn: FSleep,
    mut unlink_fn: FUnlink,
) -> ReclaimLegacyOcuOutcome
where
    FTerm: FnMut(u32) -> Result<(), String>,
    FAlive: FnMut(u32) -> bool,
    FSleep: FnMut(u64) -> FSleepFut,
    FSleepFut: Future<Output = ()>,
    FUnlink: FnMut(&Path, u32) -> Result<bool, String>,
{
    let targets = parse_legacy_ocu_app_agent_processes(ps_output, uid);
    if targets.is_empty() {
        return ReclaimLegacyOcuOutcome::default();
    }

    let mut outcome = ReclaimLegacyOcuOutcome {
        matched: targets.len(),
        ..ReclaimLegacyOcuOutcome::default()
    };

    let mut pending = Vec::with_capacity(targets.len());
    for proc in targets {
        match terminate_fn(proc.pid) {
            Ok(()) => pending.push(proc),
            Err(err) => {
                if !is_alive_fn(proc.pid) {
                    outcome.terminated += 1;
                    if let Some(sock) = proc.socket_path.as_deref() {
                        match unlink_fn(sock, uid) {
                            Ok(true) => outcome.sockets_removed += 1,
                            Ok(false) => {}
                            Err(uerr) => eprintln!(
                                "imcodes-edge: legacy_ocu_reclaim socket_skip uid={uid} pid={} path={} err={uerr}",
                                proc.pid,
                                sock.display()
                            ),
                        }
                    }
                } else {
                    outcome.timed_out += 1;
                    eprintln!(
                        "imcodes-edge: legacy_ocu_reclaim sigterm_failed uid={uid} pid={} err={err}",
                        proc.pid
                    );
                }
            }
        }
    }

    if !pending.is_empty() && max_wait_ms > 0 {
        let step_ms = poll_ms.max(1);
        let mut waited_ms: u64 = 0;
        while waited_ms < max_wait_ms && pending.iter().any(|p| is_alive_fn(p.pid)) {
            let next_sleep = step_ms.min(max_wait_ms - waited_ms);
            sleep_fn(next_sleep).await;
            waited_ms = waited_ms.saturating_add(next_sleep);
        }
    }

    for proc in pending {
        if is_alive_fn(proc.pid) {
            outcome.timed_out += 1;
            eprintln!(
                "imcodes-edge: legacy_ocu_reclaim timeout uid={uid} pid={} wait_ms={max_wait_ms}",
                proc.pid
            );
            continue;
        }
        outcome.terminated += 1;
        if let Some(sock) = proc.socket_path.as_deref() {
            match unlink_fn(sock, uid) {
                Ok(true) => outcome.sockets_removed += 1,
                Ok(false) => {}
                Err(err) => eprintln!(
                    "imcodes-edge: legacy_ocu_reclaim socket_skip uid={uid} pid={} path={} err={err}",
                    proc.pid,
                    sock.display()
                ),
            }
        }
    }

    outcome
}

/// Extracts the running bundle version from `lsappinfo info -only version -app pid:<pid>`
/// output. Handles both `"CFBundleVersion"="<value>"` (and unquoted `CFBundleVersion=...`) as
/// well as real macOS `lsappinfo` output that renders `Version="<value>"`, while ignoring
/// non-bundle version phrases such as `Runtime Version="..."` or `Sealed Resources version="..."`.
pub fn parse_lsappinfo_cf_bundle_version(stdout: &str) -> Option<String> {
    fn extract_quoted_value(after_key: &str) -> Option<String> {
        let rest = after_key.trim_start();
        let rest = rest.strip_prefix('=')?.trim_start();
        let rest = rest.strip_prefix('"')?;
        let end = rest.find('"')?;
        let ver = rest[..end].trim();
        if ver.is_empty() {
            None
        } else {
            Some(ver.to_string())
        }
    }

    for key in ["\"CFBundleVersion\"", "CFBundleVersion"] {
        let mut search_from = 0;
        while let Some(rel) = stdout[search_from..].find(key) {
            let idx = search_from + rel;
            let boundary_ok = idx == 0
                || stdout[..idx]
                    .chars()
                    .next_back()
                    .is_some_and(|c| c.is_whitespace() || c == ',' || c == ';');
            if boundary_ok {
                if let Some(ver) = extract_quoted_value(&stdout[idx + key.len()..]) {
                    return Some(ver);
                }
            }
            search_from = idx + key.len();
        }
    }

    let mut search_from = 0;
    while let Some(rel) = stdout[search_from..].find("Version=") {
        let idx = search_from + rel;
        let boundary_ok = idx == 0
            || stdout[..idx]
                .chars()
                .next_back()
                .is_some_and(char::is_whitespace);
        if boundary_ok {
            let prev_word = stdout[..idx]
                .split_whitespace()
                .next_back()
                .unwrap_or("");
            if !prev_word.eq_ignore_ascii_case("runtime")
                && !prev_word.eq_ignore_ascii_case("resources")
            {
                if let Some(ver) = extract_quoted_value(&stdout[idx + "Version".len()..]) {
                    return Some(ver);
                }
            }
        }
        search_from = idx + "Version=".len();
    }

    None
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AideskAppRefreshState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default)]
    pub attempts: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_attempt_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AideskProcessVersion {
    pub pid: u32,
    pub running_version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AideskAppRefreshInput<'a> {
    pub installed_version: Option<&'a str>,
    pub processes: &'a [AideskProcessVersion],
    pub active_connections: usize,
    pub state: &'a AideskAppRefreshState,
    pub now_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AideskAppRefreshDecision {
    None {
        reason: AideskAppRefreshReason,
    },
    Defer {
        reason: AideskAppRefreshReason,
        pids: Vec<u32>,
    },
    Restart {
        pid: u32,
        from: String,
        to: String,
    },
}

impl AideskAppRefreshDecision {
    pub fn action_str(&self) -> &'static str {
        match self {
            Self::None { .. } => "none",
            Self::Defer { .. } => "defer",
            Self::Restart { .. } => "restart",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AideskAppRefreshResult {
    pub decision: AideskAppRefreshDecision,
    pub outcome: AideskAppRefreshReason,
}

/// Fail-safe refresh decision matching `decideAideskAppRefresh` in `shared/aidesk-app-refresh.ts`.
pub fn decide_aidesk_app_refresh(input: &AideskAppRefreshInput<'_>) -> AideskAppRefreshDecision {
    let Some(installed_version) = input
        .installed_version
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return AideskAppRefreshDecision::None {
            reason: AideskAppRefreshReason::NoAppInstalled,
        };
    };
    if input.processes.is_empty() {
        return AideskAppRefreshDecision::None {
            reason: AideskAppRefreshReason::NotRunning,
        };
    }
    if input.processes.iter().any(|p| p.running_version.is_none()) {
        return AideskAppRefreshDecision::None {
            reason: AideskAppRefreshReason::VersionUnknown,
        };
    }
    let stale: Vec<&AideskProcessVersion> = input
        .processes
        .iter()
        .filter(|p| p.running_version.as_deref() != Some(installed_version))
        .collect();
    if stale.is_empty() {
        return AideskAppRefreshDecision::None {
            reason: AideskAppRefreshReason::Current,
        };
    }
    let pids: Vec<u32> = stale.iter().map(|p| p.pid).collect();
    let same_version = input.state.version.as_deref() == Some(installed_version);
    if same_version && input.state.attempts >= AIDESK_REFRESH_MAX_ATTEMPTS_PER_VERSION {
        return AideskAppRefreshDecision::Defer {
            reason: AideskAppRefreshReason::CapReached,
            pids,
        };
    }
    if input.active_connections > 0 {
        return AideskAppRefreshDecision::Defer {
            reason: AideskAppRefreshReason::ActiveSession,
            pids,
        };
    }
    if same_version {
        if let Some(last_attempt) = input.state.last_attempt_at_ms {
            if input.now_ms.saturating_sub(last_attempt) < AIDESK_REFRESH_MIN_ATTEMPT_SPACING_MS {
                return AideskAppRefreshDecision::Defer {
                    reason: AideskAppRefreshReason::RetryWait,
                    pids,
                };
            }
        }
    }
    let first = stale[0];
    AideskAppRefreshDecision::Restart {
        pid: first.pid,
        from: first.running_version.clone().unwrap_or_default(),
        to: installed_version.to_string(),
    }
}

/// Computes the next persisted attempt state (recorded before terminating the stale app).
pub fn record_aidesk_app_refresh_attempt(
    state: &AideskAppRefreshState,
    version: &str,
    now_ms: u64,
) -> AideskAppRefreshState {
    let prev_attempts = if state.version.as_deref() == Some(version) {
        state.attempts
    } else {
        0
    };
    AideskAppRefreshState {
        version: Some(version.to_string()),
        attempts: prev_attempts.saturating_add(1),
        last_attempt_at_ms: Some(now_ms),
    }
}

/// Computes the sleep interval until the next periodic refresh check.
pub fn next_aidesk_app_refresh_delay_ms(
    decision: &AideskAppRefreshDecision,
    outcome: AideskAppRefreshReason,
) -> u64 {
    let pending = matches!(
        decision,
        AideskAppRefreshDecision::Restart { .. } | AideskAppRefreshDecision::Defer { .. }
    ) || matches!(
        outcome,
        AideskAppRefreshReason::TerminateTimeout | AideskAppRefreshReason::LaunchFailed
    );
    let capped = matches!(
        decision,
        AideskAppRefreshDecision::Defer {
            reason: AideskAppRefreshReason::CapReached,
            ..
        }
    );
    if pending && !capped {
        AIDESK_REFRESH_PENDING_INTERVAL_MS
    } else {
        AIDESK_REFRESH_SETTLED_INTERVAL_MS
    }
}

/// Resolves the refresh state file path alongside `cfg.credential_path.parent()` when
/// present and non-empty, falling back to `cfg.state_dir` otherwise.
pub fn resolve_aidesk_app_refresh_state_path(cfg: &EdgeConfig) -> PathBuf {
    cfg.credential_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(&cfg.state_dir)
        .join(AIDESK_APP_REFRESH_STATE_FILE)
}

fn read_json_state_file<T: serde::de::DeserializeOwned + Default>(path: &Path) -> T {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return T::default();
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return T::default();
    }
    let Ok(raw) = std::fs::read_to_string(path) else {
        return T::default();
    };
    serde_json::from_str::<T>(&raw).unwrap_or_default()
}

fn write_json_state_file<T: Serialize>(path: &Path, state: &T, tmp_prefix: &str) -> Result<(), String> {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(format!("{tmp_prefix}_symlink_forbidden"));
        }
    }
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| format!("{tmp_prefix}_missing_parent"))?;
    std::fs::create_dir_all(parent).map_err(|e| format!("{tmp_prefix}_mkdir:{e}"))?;
    let serialized = serde_json::to_string(state).map_err(|e| format!("{tmp_prefix}_json:{e}"))?;
    let temp = parent.join(format!(
        "{tmp_prefix}.{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let write_res = (|| -> Result<(), String> {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts
            .open(&temp)
            .map_err(|e| format!("{tmp_prefix}_tmp_open:{e}"))?;
        f.write_all(format!("{serialized}\n").as_bytes())
            .map_err(|e| format!("{tmp_prefix}_tmp_write:{e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600));
        }
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&temp);
        return Err(err);
    }
    std::fs::rename(&temp, path).map_err(|e| {
        let _ = std::fs::remove_file(&temp);
        format!("{tmp_prefix}_rename:{e}")
    })?;
    Ok(())
}

pub fn read_aidesk_app_refresh_state(path: &Path) -> AideskAppRefreshState {
    read_json_state_file(path)
}

pub fn write_aidesk_app_refresh_state(
    path: &Path,
    state: &AideskAppRefreshState,
) -> Result<(), String> {
    write_json_state_file(path, state, AIDESK_APP_REFRESH_STATE_FILE)
}

/// Persisted throttling/backoff state for edge background syncing of `open-computer-use.app.zip`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AideskHelperSyncState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_checked_daemon_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_attempt_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_success_at_ms: Option<u64>,
    #[serde(default)]
    pub consecutive_failures: u32,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn resolve_aidesk_helper_sync_state_path(cfg: &EdgeConfig) -> PathBuf {
    cfg.credential_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(&cfg.state_dir)
        .join(AIDESK_HELPER_SYNC_STATE_FILE)
}

pub fn read_aidesk_helper_sync_state(path: &Path) -> AideskHelperSyncState {
    read_json_state_file(path)
}

pub fn write_aidesk_helper_sync_state(
    path: &Path,
    state: &AideskHelperSyncState,
) -> Result<(), String> {
    write_json_state_file(path, state, AIDESK_HELPER_SYNC_STATE_FILE)
}

/// Decides whether the edge background loop should fetch/verify the latest remote
/// `open-computer-use.app.zip` artifact now. Immediately fires once when `daemon_version`
/// advances (e.g., right after an `imcodes-node` upgrade), backs off exponentially on network
/// errors, and otherwise re-checks at `AIDESK_HELPER_SYNC_SETTLED_INTERVAL_MS`.
pub fn should_attempt_remote_aidesk_helper_sync(
    state: &AideskHelperSyncState,
    daemon_version: &str,
    installed_version: Option<&str>,
    now_ms: u64,
) -> bool {
    let target_ver = daemon_version.trim();
    if target_ver.is_empty() {
        return false;
    }
    if state.last_checked_daemon_version.as_deref() != Some(target_ver) {
        return true;
    }
    let Some(last_attempt) = state.last_attempt_at_ms else {
        return true;
    };
    let elapsed = now_ms.saturating_sub(last_attempt);
    if state.consecutive_failures > 0 {
        let shift = state.consecutive_failures.saturating_sub(1).min(6);
        let backoff = AIDESK_HELPER_SYNC_RETRY_BASE_MS
            .saturating_mul(1u64 << shift)
            .min(AIDESK_HELPER_SYNC_RETRY_MAX_MS);
        return elapsed >= backoff;
    }
    if installed_version.is_none() {
        return elapsed >= AIDESK_HELPER_SYNC_RETRY_BASE_MS;
    }
    elapsed >= AIDESK_HELPER_SYNC_SETTLED_INTERVAL_MS
}

pub fn record_aidesk_helper_sync_attempt(
    prev: &AideskHelperSyncState,
    daemon_version: &str,
    now_ms: u64,
    succeeded: bool,
) -> AideskHelperSyncState {
    let target_ver = daemon_version.trim().to_string();
    let same_ver = prev.last_checked_daemon_version.as_deref() == Some(target_ver.as_str());
    let next_failures = if succeeded {
        0
    } else if same_ver {
        prev.consecutive_failures.saturating_add(1)
    } else {
        1
    };
    AideskHelperSyncState {
        last_checked_daemon_version: Some(target_ver),
        last_attempt_at_ms: Some(now_ms),
        last_success_at_ms: if succeeded {
            Some(now_ms)
        } else {
            prev.last_success_at_ms
        },
        consecutive_failures: next_failures,
    }
}

/// Selects the newest valid staged `open-computer-use.app.zip` archive under `state_dir`,
/// supporting both `<state_dir>/computer-use-helper/darwin-universal/open-computer-use.app.zip`
/// and the legacy flat `<state_dir>/computer-use-helper/open-computer-use.app.zip` layout.
pub fn select_macos_aidesk_archive_path(state_dir: &Path) -> Option<PathBuf> {
    let helper_dir = state_dir.join("computer-use-helper");
    let candidates = [
        helper_dir
            .join("darwin-universal")
            .join("open-computer-use.app.zip"),
        helper_dir.join("open-computer-use.app.zip"),
    ];
    let mut best: Option<(PathBuf, std::time::SystemTime)> = None;
    for path in candidates {
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let modified = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
        let take = match &best {
            None => true,
            Some((_, best_mtime)) => modified > *best_mtime,
        };
        if take {
            best = Some((path, modified));
        }
    }
    best.map(|(p, _)| p)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MacosConsoleUser {
    pub uid: u32,
    pub name: String,
    pub home: String,
    pub temp_dir: String,
}

pub type RefreshBoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Dependency hooks for `refresh_macos_aidesk_app_with` enabling full unit-test injection.
pub trait AideskAppRefreshHooks: Send + Sync {
    fn is_macos(&self) -> bool;
    fn app_path(&self) -> PathBuf;
    fn now_ms(&self) -> u64;
    fn terminate_wait_ms(&self) -> u64 {
        AIDESK_REFRESH_TERMINATE_WAIT_MS
    }
    fn shutdown_finalize_wait_ms(&self) -> u64 {
        AIDESK_REFRESH_SHUTDOWN_FINALIZE_WAIT_MS
    }
    fn terminate_poll_ms(&self) -> u64 {
        AIDESK_REFRESH_TERMINATE_POLL_MS
    }
    /// Stages any newer remote bundle archive into local state without modifying the installed app.
    fn stage_pending_archive(&self) -> RefreshBoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
    /// Returns `Ok(true)` when a bundle archive was newly installed/updated on disk.
    fn ensure_installed(&self) -> RefreshBoxFuture<'_, Result<bool, String>>;
    fn resolve_user(&self) -> RefreshBoxFuture<'_, Option<MacosConsoleUser>>;
    fn read_installed_version<'a>(&'a self, app_path: &'a Path) -> RefreshBoxFuture<'a, Option<String>>;
    fn list_processes(&self) -> RefreshBoxFuture<'_, Result<String, String>>;
    fn read_running_version<'a>(
        &'a self,
        user: &'a MacosConsoleUser,
        pid: u32,
    ) -> RefreshBoxFuture<'a, Option<String>>;
    fn active_connections(&self) -> RefreshBoxFuture<'_, usize>;
    fn read_state(&self) -> AideskAppRefreshState;
    fn write_state(&self, state: &AideskAppRefreshState) -> Result<(), String>;
    fn terminate(&self, pid: u32) -> Result<(), String>;
    /// Atomically verifies zero active/pending remote-desktop sessions and sends `SIGTERM`
    /// synchronously within the same critical section, checking `shutdown_rx` before signaling.
    fn try_terminate_if_idle(
        &self,
        pid: u32,
        shutdown_rx: Option<watch::Receiver<bool>>,
    ) -> RefreshBoxFuture<'_, Result<(), TryRunIdleError>> {
        Box::pin(async move {
            if is_shutdown(shutdown_rx.as_ref()) {
                return Err(TryRunIdleError::Cancelled);
            }
            if self.active_connections().await > 0 {
                return Err(TryRunIdleError::ActiveSession);
            }
            if is_shutdown(shutdown_rx.as_ref()) {
                return Err(TryRunIdleError::Cancelled);
            }
            self.terminate(pid).map_err(TryRunIdleError::ActionFailed)
        })
    }
    fn is_alive(&self, pid: u32) -> bool;
    fn sleep(&self, ms: u64) -> RefreshBoxFuture<'_, ()>;
    fn launch<'a>(
        &'a self,
        user: &'a MacosConsoleUser,
        app_path: &'a Path,
    ) -> RefreshBoxFuture<'a, Result<(), String>>;
    fn consume_pending_onboarding<'a>(&'a self, app_path: &'a Path) -> RefreshBoxFuture<'a, bool>;
    fn reclaim_legacy_ocu_agents<'a>(
        &'a self,
        _user: &'a MacosConsoleUser,
        _ps_output: &'a str,
    ) -> RefreshBoxFuture<'a, ()> {
        Box::pin(async {})
    }
}

fn is_shutdown(shutdown_rx: Option<&watch::Receiver<bool>>) -> bool {
    shutdown_rx.is_some_and(|rx| *rx.borrow())
}

async fn wait_for_shutdown_signal(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow_and_update() {
            return;
        }
        if rx.changed().await.is_err() {
            return;
        }
    }
}

async fn await_or_shutdown<T>(
    shutdown_rx: Option<&mut watch::Receiver<bool>>,
    fut: impl Future<Output = T>,
) -> Option<T> {
    match shutdown_rx {
        None => Some(fut.await),
        Some(rx) => {
            if *rx.borrow() {
                return None;
            }
            tokio::select! {
                biased;
                _ = wait_for_shutdown_signal(rx) => None,
                val = fut => Some(val),
            }
        }
    }
}

fn shutdown_refresh_result() -> AideskAppRefreshResult {
    AideskAppRefreshResult {
        decision: AideskAppRefreshDecision::None {
            reason: AideskAppRefreshReason::Shutdown,
        },
        outcome: AideskAppRefreshReason::Shutdown,
    }
}

/// Runs one fail-safe macOS menu-bar app refresh check using the provided hooks.
pub async fn refresh_macos_aidesk_app_with(
    hooks: &dyn AideskAppRefreshHooks,
    mut shutdown_rx: Option<&mut watch::Receiver<bool>>,
) -> AideskAppRefreshResult {
    if !hooks.is_macos() {
        return AideskAppRefreshResult {
            decision: AideskAppRefreshDecision::None {
                reason: AideskAppRefreshReason::UnsupportedPlatform,
            },
            outcome: AideskAppRefreshReason::UnsupportedPlatform,
        };
    }

    if is_shutdown(shutdown_rx.as_deref()) {
        return shutdown_refresh_result();
    }

    // Idle gate #1: never download, extract, or modify the app bundle while a remote-desktop
    // session is active.
    let Some(pre_stage_active) =
        await_or_shutdown(shutdown_rx.as_deref_mut(), hooks.active_connections()).await
    else {
        return shutdown_refresh_result();
    };
    if pre_stage_active > 0 {
        return AideskAppRefreshResult {
            decision: AideskAppRefreshDecision::Defer {
                reason: AideskAppRefreshReason::ActiveSession,
                pids: Vec::new(),
            },
            outcome: AideskAppRefreshReason::ActiveSession,
        };
    }

    // Download/stage only (writes to state_dir staging path without swapping the app bundle).
    if let Err(err) = hooks.stage_pending_archive().await {
        eprintln!("imcodes-edge: aidesk helper stage failed: {err}");
    }
    if is_shutdown(shutdown_rx.as_deref()) {
        return shutdown_refresh_result();
    }

    // Idle gate #2: if a session connected while staging/downloading was in flight, keep the
    // staged archive pending on disk and defer bundle publication until idle.
    let Some(post_stage_active) =
        await_or_shutdown(shutdown_rx.as_deref_mut(), hooks.active_connections()).await
    else {
        return shutdown_refresh_result();
    };
    if post_stage_active > 0 {
        return AideskAppRefreshResult {
            decision: AideskAppRefreshDecision::Defer {
                reason: AideskAppRefreshReason::ActiveSession,
                pids: Vec::new(),
            },
            outcome: AideskAppRefreshReason::ActiveSession,
        };
    }

    // Never cancel bundle archive installation mid-directory-swap; once finished, immediately
    // check shutdown before issuing any refresh/onboarding side effects.
    let newly_installed = match hooks.ensure_installed().await {
        Ok(changed) => changed,
        Err(err) if err == "active_session_deferred" => {
            return AideskAppRefreshResult {
                decision: AideskAppRefreshDecision::Defer {
                    reason: AideskAppRefreshReason::ActiveSession,
                    pids: Vec::new(),
                },
                outcome: AideskAppRefreshReason::ActiveSession,
            };
        }
        Err(_) => false,
    };
    if is_shutdown(shutdown_rx.as_deref()) {
        return shutdown_refresh_result();
    }
    if newly_installed {
        let install_app_path = hooks.app_path();
        if await_or_shutdown(
            shutdown_rx.as_deref_mut(),
            hooks.consume_pending_onboarding(&install_app_path),
        )
        .await
        .is_none()
            || is_shutdown(shutdown_rx.as_deref())
        {
            return shutdown_refresh_result();
        }
    }

    let Some(user_opt) =
        await_or_shutdown(shutdown_rx.as_deref_mut(), hooks.resolve_user()).await
    else {
        return shutdown_refresh_result();
    };
    let Some(user) = user_opt else {
        return AideskAppRefreshResult {
            decision: AideskAppRefreshDecision::None {
                reason: AideskAppRefreshReason::NoUserSession,
            },
            outcome: AideskAppRefreshReason::NoUserSession,
        };
    };

    let app_path = hooks.app_path();
    let Some(installed_version) = await_or_shutdown(
        shutdown_rx.as_deref_mut(),
        hooks.read_installed_version(&app_path),
    )
    .await
    else {
        return shutdown_refresh_result();
    };
    let Some(ps_res) =
        await_or_shutdown(shutdown_rx.as_deref_mut(), hooks.list_processes()).await
    else {
        return shutdown_refresh_result();
    };
    let ps_output = match ps_res {
        Ok(out) => out,
        Err(err) => {
            eprintln!("imcodes-edge: aidesk app refresh ps failed: {err}");
            return AideskAppRefreshResult {
                decision: AideskAppRefreshDecision::None {
                    reason: AideskAppRefreshReason::Error,
                },
                outcome: AideskAppRefreshReason::Error,
            };
        }
    };

    if installed_version.is_some()
        && app_path.file_name().and_then(|n| n.to_str())
            == Some(crate::computer_use::MACOS_AIDESK_APP_NAME)
    {
        if await_or_shutdown(
            shutdown_rx.as_deref_mut(),
            hooks.reclaim_legacy_ocu_agents(&user, &ps_output),
        )
        .await
        .is_none()
            || is_shutdown(shutdown_rx.as_deref())
        {
            return shutdown_refresh_result();
        }
    }

    let executable_path = app_path
        .join("Contents")
        .join("MacOS")
        .join(crate::remote_desktop::ipc::MACOS_AIDESK_EXECUTABLE);
    let executable_str = executable_path.to_string_lossy();
    let menu_bar = parse_aidesk_menu_bar_processes(&ps_output, &executable_str, user.uid);

    let mut processes = Vec::with_capacity(menu_bar.len());
    for entry in menu_bar {
        let Some(running_version) = await_or_shutdown(
            shutdown_rx.as_deref_mut(),
            hooks.read_running_version(&user, entry.pid),
        )
        .await
        else {
            return shutdown_refresh_result();
        };
        processes.push(AideskProcessVersion {
            pid: entry.pid,
            running_version,
        });
    }

    let Some(active_connections) =
        await_or_shutdown(shutdown_rx.as_deref_mut(), hooks.active_connections()).await
    else {
        return shutdown_refresh_result();
    };
    let state = hooks.read_state();
    let now_ms = hooks.now_ms();
    let decision = decide_aidesk_app_refresh(&AideskAppRefreshInput {
        installed_version: installed_version.as_deref(),
        processes: &processes,
        active_connections,
        state: &state,
        now_ms,
    });

    match &decision {
        AideskAppRefreshDecision::None { reason }
        | AideskAppRefreshDecision::Defer { reason, .. } => {
            if !newly_installed
                && installed_version.is_some()
                && *reason != AideskAppRefreshReason::ActiveSession
                && !is_shutdown(shutdown_rx.as_deref())
            {
                let _ = await_or_shutdown(
                    shutdown_rx.as_deref_mut(),
                    hooks.consume_pending_onboarding(&app_path),
                )
                .await;
                if is_shutdown(shutdown_rx.as_deref()) {
                    return shutdown_refresh_result();
                }
            }
            AideskAppRefreshResult {
                decision: decision.clone(),
                outcome: *reason,
            }
        }
        AideskAppRefreshDecision::Restart { pid, to, .. } => {
            // Re-verify right before commit that the exact PID is still a whitelisted menu-bar
            // process for `user.uid` (e.g. did not exit or get reused by a worker/LaunchAgent).
            let Some(fresh_ps_res) =
                await_or_shutdown(shutdown_rx.as_deref_mut(), hooks.list_processes()).await
            else {
                return shutdown_refresh_result();
            };
            let fresh_ps = match fresh_ps_res {
                Ok(out) => out,
                Err(err) => {
                    eprintln!("imcodes-edge: aidesk app refresh re-verify ps failed: {err}");
                    return AideskAppRefreshResult {
                        decision: AideskAppRefreshDecision::Defer {
                            reason: AideskAppRefreshReason::Error,
                            pids: vec![*pid],
                        },
                        outcome: AideskAppRefreshReason::Error,
                    };
                }
            };
            let still_menu_bar =
                parse_aidesk_menu_bar_processes(&fresh_ps, &executable_str, user.uid)
                    .into_iter()
                    .any(|p| p.pid == *pid);
            if !still_menu_bar {
                return AideskAppRefreshResult {
                    decision: AideskAppRefreshDecision::None {
                        reason: AideskAppRefreshReason::NotRunning,
                    },
                    outcome: AideskAppRefreshReason::NotRunning,
                };
            }
            let Some(fresh_ver) = await_or_shutdown(
                shutdown_rx.as_deref_mut(),
                hooks.read_running_version(&user, *pid),
            )
            .await
            else {
                return shutdown_refresh_result();
            };
            let Some(fresh_ver) = fresh_ver else {
                return AideskAppRefreshResult {
                    decision: AideskAppRefreshDecision::None {
                        reason: AideskAppRefreshReason::VersionUnknown,
                    },
                    outcome: AideskAppRefreshReason::VersionUnknown,
                };
            };
            if fresh_ver == *to {
                return AideskAppRefreshResult {
                    decision: AideskAppRefreshDecision::None {
                        reason: AideskAppRefreshReason::Current,
                    },
                    outcome: AideskAppRefreshReason::Current,
                };
            }

            if is_shutdown(shutdown_rx.as_deref()) {
                return shutdown_refresh_result();
            }

            // Persist BEFORE attempting SIGTERM; fail closed if persistence fails so a read-only
            // or hijacked state path can never cause unbounded restart loops.
            let next_state = record_aidesk_app_refresh_attempt(&state, to, hooks.now_ms());
            if let Err(err) = hooks.write_state(&next_state) {
                eprintln!("imcodes-edge: aidesk app refresh state write failed: {err}");
                return AideskAppRefreshResult {
                    decision: AideskAppRefreshDecision::Defer {
                        reason: AideskAppRefreshReason::Error,
                        pids: vec![*pid],
                    },
                    outcome: AideskAppRefreshReason::Error,
                };
            }

            if is_shutdown(shutdown_rx.as_deref()) {
                let _ = hooks.write_state(&state);
                return shutdown_refresh_result();
            }

            let shutdown_for_closure = shutdown_rx.as_deref().cloned();
            let term_res = await_or_shutdown(
                shutdown_rx.as_deref_mut(),
                hooks.try_terminate_if_idle(*pid, shutdown_for_closure),
            )
            .await;
            match term_res {
                None | Some(Err(TryRunIdleError::Cancelled)) => {
                    let _ = hooks.write_state(&state);
                    return shutdown_refresh_result();
                }
                Some(Err(TryRunIdleError::ActiveSession)) => {
                    // Revert uncommitted attempt so an active connection never burns retry quota.
                    let _ = hooks.write_state(&state);
                    let defer = AideskAppRefreshDecision::Defer {
                        reason: AideskAppRefreshReason::ActiveSession,
                        pids: vec![*pid],
                    };
                    return AideskAppRefreshResult {
                        decision: defer,
                        outcome: AideskAppRefreshReason::ActiveSession,
                    };
                }
                Some(Err(TryRunIdleError::ActionFailed(err))) => {
                    eprintln!("imcodes-edge: aidesk app refresh SIGTERM pid={pid} failed: {err}");
                    return AideskAppRefreshResult {
                        decision: AideskAppRefreshDecision::None {
                            reason: AideskAppRefreshReason::Error,
                        },
                        outcome: AideskAppRefreshReason::Error,
                    };
                }
                Some(Ok(())) => {}
            }

            // SIGTERM has now been sent: finish within bounded wait (and shortened finalize grace if
            // shutdown arrives during wait) so shutdown does not misreport TerminateTimeout.
            let mut shutdown_during_wait = is_shutdown(shutdown_rx.as_deref());
            let mut deadline_ms = hooks.now_ms().saturating_add(hooks.terminate_wait_ms());
            if shutdown_during_wait {
                deadline_ms = deadline_ms.min(
                    hooks
                        .now_ms()
                        .saturating_add(hooks.shutdown_finalize_wait_ms()),
                );
            }
            let poll_ms = hooks.terminate_poll_ms().max(1);
            while hooks.is_alive(*pid) && hooks.now_ms() < deadline_ms {
                if !shutdown_during_wait {
                    if let Some(rx) = shutdown_rx.as_deref_mut() {
                        if *rx.borrow() {
                            shutdown_during_wait = true;
                            deadline_ms = deadline_ms.min(
                                hooks
                                    .now_ms()
                                    .saturating_add(hooks.shutdown_finalize_wait_ms()),
                            );
                            continue;
                        }
                        tokio::select! {
                            biased;
                            _ = wait_for_shutdown_signal(rx) => {
                                shutdown_during_wait = true;
                                deadline_ms = deadline_ms.min(
                                    hooks
                                        .now_ms()
                                        .saturating_add(hooks.shutdown_finalize_wait_ms()),
                                );
                            }
                            _ = hooks.sleep(poll_ms) => {}
                        }
                    } else {
                        hooks.sleep(poll_ms).await;
                    }
                } else {
                    hooks.sleep(poll_ms).await;
                }
            }
            if hooks.is_alive(*pid) {
                if shutdown_during_wait {
                    return shutdown_refresh_result();
                }
                // Never escalate to SIGKILL: wait cleanly until the next cycle or cap.
                return AideskAppRefreshResult {
                    decision: decision.clone(),
                    outcome: AideskAppRefreshReason::TerminateTimeout,
                };
            }
            if let Err(err) = hooks.launch(&user, &app_path).await {
                eprintln!("imcodes-edge: aidesk app refresh launch failed: {err}");
                return AideskAppRefreshResult {
                    decision: decision.clone(),
                    outcome: AideskAppRefreshReason::LaunchFailed,
                };
            }
            let _ = hooks.consume_pending_onboarding(&app_path).await;
            AideskAppRefreshResult {
                decision: decision.clone(),
                outcome: AideskAppRefreshReason::Restarted,
            }
        }
    }
}

fn bridge_try_terminate_if_idle<'a, F>(
    bridge: &'a Arc<dyn RemoteDesktopBridge>,
    pid: u32,
    shutdown_rx: Option<watch::Receiver<bool>>,
    terminate_fn: F,
) -> RefreshBoxFuture<'a, Result<(), TryRunIdleError>>
where
    F: FnOnce(u32) -> Result<(), String> + Send + 'static,
{
    Box::pin(async move {
        bridge
            .try_run_when_idle_sync(Box::new(move || {
                if is_shutdown(shutdown_rx.as_ref()) {
                    return Err(TryRunIdleError::Cancelled);
                }
                terminate_fn(pid).map_err(TryRunIdleError::ActionFailed)
            }))
            .await
    })
}

#[cfg(target_os = "macos")]
mod macos_real {
    use super::*;
    use crate::config::now_epoch_ms;
    use crate::macos_privacy::{
        consume_queued_macos_permission_onboarding, default_macos_aidesk_app_candidates,
        resolve_installed_macos_aidesk_app_path_with,
    };
    use crate::remote_desktop::ipc::{
        resolve_macos_aqua_user_session_with, RealMacosSystemCommandRunner,
        MACOS_AIDESK_RESPONSIBLE_APP_PATH, MACOS_ENV_PATH, MACOS_LAUNCHCTL_PATH, MACOS_OPEN_PATH,
        MACOS_SUDO_PATH,
    };
    use std::os::unix::fs::MetadataExt;
    use tokio::io::AsyncReadExt;
    use tokio::sync::Mutex;
    use tokio::time::Duration;

    const CMD_TIMEOUT: Duration = Duration::from_secs(10);
    const MAX_CMD_OUTPUT_BYTES: usize = 8 * 1024 * 1024;

    async fn exec_text_bounded(program: &str, args: &[String]) -> Result<String, String> {
        let mut cmd = tokio::process::Command::new(program);
        cmd.args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("spawn_{program}:{e}"))?;
        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        let res = tokio::time::timeout(CMD_TIMEOUT, async move {
            let mut out_buf = Vec::new();
            let mut err_buf = Vec::new();
            if let Some(s) = stdout_pipe {
                let mut limited = s.take(MAX_CMD_OUTPUT_BYTES as u64);
                let _ = limited.read_to_end(&mut out_buf).await;
            }
            if let Some(s) = stderr_pipe {
                let mut limited = s.take((64 * 1024) as u64);
                let _ = limited.read_to_end(&mut err_buf).await;
            }
            let status = child
                .wait()
                .await
                .map_err(|e| format!("wait_{program}:{e}"))?;
            if !status.success() {
                return Err(format!(
                    "exit_{program}:{}:{}",
                    status,
                    String::from_utf8_lossy(&err_buf).trim()
                ));
            }
            Ok(String::from_utf8_lossy(&out_buf).into_owned())
        })
        .await;
        match res {
            Ok(inner) => inner,
            Err(_) => Err(format!("timeout_{program}")),
        }
    }

    pub struct RealMacosAideskRefreshHooks {
        pub cfg: EdgeConfig,
        pub bridge: Arc<dyn RemoteDesktopBridge>,
        pub installed_archive_key: Mutex<Option<(u64, u128, u64)>>,
    }

    impl RealMacosAideskRefreshHooks {
        fn resolve_app_path() -> PathBuf {
            resolve_installed_macos_aidesk_app_path_with(
                &default_macos_aidesk_app_candidates(),
                |p| {
                    std::fs::symlink_metadata(p)
                        .map(|m| !m.file_type().is_symlink() && m.is_dir())
                        .unwrap_or(false)
                },
            )
            .unwrap_or_else(|| PathBuf::from(MACOS_AIDESK_RESPONSIBLE_APP_PATH))
        }

        async fn read_plist_bundle_version(app_path: &Path) -> Option<String> {
            let app_meta = std::fs::symlink_metadata(app_path).ok()?;
            if app_meta.file_type().is_symlink() || !app_meta.is_dir() {
                return None;
            }
            let plist = app_path.join("Contents").join("Info.plist");
            let plist_meta = std::fs::symlink_metadata(&plist).ok()?;
            if plist_meta.file_type().is_symlink() || !plist_meta.is_file() {
                return None;
            }
            let out = exec_text_bounded(
                "/usr/bin/plutil",
                &[
                    "-extract".to_string(),
                    "CFBundleVersion".to_string(),
                    "raw".to_string(),
                    "-o".to_string(),
                    "-".to_string(),
                    plist.to_string_lossy().into_owned(),
                ],
            )
            .await
            .ok()?;
            let trimmed = out.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }

        fn archive_cache_key(path: &Path) -> Option<(u64, u128, u64)> {
            use std::os::unix::fs::MetadataExt;
            let meta = std::fs::symlink_metadata(path).ok()?;
            if meta.file_type().is_symlink() || !meta.is_file() {
                return None;
            }
            let mtime_nanos = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            Some((meta.len(), mtime_nanos, meta.ino()))
        }
    }

    fn terminate_macos_pid(pid: u32) -> Result<(), String> {
        let pid_t = libc::pid_t::try_from(pid)
            .ok()
            .filter(|&p| p > 0)
            .ok_or_else(|| "invalid_pid".to_string())?;
        let rc = unsafe { libc::kill(pid_t, libc::SIGTERM) };
        if rc == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error().to_string())
        }
    }

    impl AideskAppRefreshHooks for RealMacosAideskRefreshHooks {
        fn is_macos(&self) -> bool {
            true
        }

        fn app_path(&self) -> PathBuf {
            Self::resolve_app_path()
        }

        fn now_ms(&self) -> u64 {
            now_epoch_ms()
        }

        fn stage_pending_archive(&self) -> RefreshBoxFuture<'_, Result<(), String>> {
            Box::pin(async move {
                let app_path = Self::resolve_app_path();
                let installed_ver = Self::read_plist_bundle_version(&app_path).await;
                let sync_path = resolve_aidesk_helper_sync_state_path(&self.cfg);
                let sync_state = read_aidesk_helper_sync_state(&sync_path);
                let now_ms = now_epoch_ms();
                let Ok(cred) = crate::enrollment::load_credential(&self.cfg.credential_path) else {
                    return Ok(());
                };
                if !should_attempt_remote_aidesk_helper_sync(
                    &sync_state,
                    crate::config::DAEMON_VERSION,
                    installed_ver.as_deref(),
                    now_ms,
                ) {
                    return Ok(());
                }
                let remote_res = crate::computer_use::stage_macos_computer_use_helper_archive(
                    &self.cfg.state_dir,
                    &cred,
                )
                .await;
                let next_sync = record_aidesk_helper_sync_attempt(
                    &sync_state,
                    crate::config::DAEMON_VERSION,
                    now_ms,
                    remote_res.is_ok(),
                );
                let _ = write_aidesk_helper_sync_state(&sync_path, &next_sync);
                remote_res.map(|_| ())
            })
        }

        fn ensure_installed(&self) -> RefreshBoxFuture<'_, Result<bool, String>> {
            Box::pin(async move {
                use sha2::{Digest, Sha256};

                let Some(archive_path) = select_macos_aidesk_archive_path(&self.cfg.state_dir) else {
                    return Ok(false);
                };
                let Some(key) = Self::archive_cache_key(&archive_path) else {
                    return Ok(false);
                };
                if *self.installed_archive_key.lock().await == Some(key) {
                    return Ok(false);
                }
                if !self.bridge.local_status_snapshot().await.connections.is_empty() {
                    return Err("active_session_deferred".to_string());
                }
                let bytes = tokio::fs::read(&archive_path)
                    .await
                    .map_err(|e| format!("read_staged_aidesk_archive:{e}"))?;
                let digest = hex::encode(Sha256::digest(&bytes));
                let install_root = Path::new(MACOS_AIDESK_RESPONSIBLE_APP_PATH)
                    .parent()
                    .unwrap_or_else(|| Path::new("/Library/Application Support/aidesk"));
                crate::computer_use::install_macos_aidesk_app_from_archive_when_idle(
                    &archive_path,
                    &digest,
                    install_root,
                    Some(self.bridge.as_ref()),
                )
                .await?;
                *self.installed_archive_key.lock().await = Some(key);
                Ok(true)
            })
        }

        fn resolve_user(&self) -> RefreshBoxFuture<'_, Option<MacosConsoleUser>> {
            Box::pin(async move {
                let runner = RealMacosSystemCommandRunner;
                let console_uid = std::fs::metadata("/dev/console").ok().map(|m| m.uid());
                let user = resolve_macos_aqua_user_session_with(console_uid, &runner)
                    .await
                    .ok()?;
                Some(MacosConsoleUser {
                    uid: user.uid,
                    name: user.name,
                    home: user.home,
                    temp_dir: user.temp_dir,
                })
            })
        }

        fn read_installed_version<'a>(
            &'a self,
            app_path: &'a Path,
        ) -> RefreshBoxFuture<'a, Option<String>> {
            Box::pin(async move { Self::read_plist_bundle_version(app_path).await })
        }

        fn list_processes(&self) -> RefreshBoxFuture<'_, Result<String, String>> {
            Box::pin(async move {
                exec_text_bounded(
                    "/bin/ps",
                    &["-axo".to_string(), "pid=,uid=,command=".to_string()],
                )
                .await
            })
        }

        fn read_running_version<'a>(
            &'a self,
            user: &'a MacosConsoleUser,
            pid: u32,
        ) -> RefreshBoxFuture<'a, Option<String>> {
            Box::pin(async move {
                let (program, args) = if crate::config::is_effective_root() {
                    (
                        MACOS_LAUNCHCTL_PATH,
                        vec![
                            "asuser".to_string(),
                            user.uid.to_string(),
                            "/usr/bin/lsappinfo".to_string(),
                            "info".to_string(),
                            "-only".to_string(),
                            "version".to_string(),
                            "-app".to_string(),
                            format!("pid:{pid}"),
                        ],
                    )
                } else {
                    if unsafe { libc::geteuid() } != user.uid {
                        return None;
                    }
                    (
                        "/usr/bin/lsappinfo",
                        vec![
                            "info".to_string(),
                            "-only".to_string(),
                            "version".to_string(),
                            "-app".to_string(),
                            format!("pid:{pid}"),
                        ],
                    )
                };
                let out = exec_text_bounded(program, &args).await.ok()?;
                parse_lsappinfo_cf_bundle_version(&out)
            })
        }

        fn active_connections(&self) -> RefreshBoxFuture<'_, usize> {
            Box::pin(async move { self.bridge.local_status_snapshot().await.connections.len() })
        }

        fn read_state(&self) -> AideskAppRefreshState {
            let path = resolve_aidesk_app_refresh_state_path(&self.cfg);
            read_aidesk_app_refresh_state(&path)
        }

        fn write_state(&self, state: &AideskAppRefreshState) -> Result<(), String> {
            let path = resolve_aidesk_app_refresh_state_path(&self.cfg);
            write_aidesk_app_refresh_state(&path, state)
        }

        fn terminate(&self, pid: u32) -> Result<(), String> {
            terminate_macos_pid(pid)
        }

        fn try_terminate_if_idle(
            &self,
            pid: u32,
            shutdown_rx: Option<watch::Receiver<bool>>,
        ) -> RefreshBoxFuture<'_, Result<(), TryRunIdleError>> {
            bridge_try_terminate_if_idle(&self.bridge, pid, shutdown_rx, terminate_macos_pid)
        }

        fn is_alive(&self, pid: u32) -> bool {
            let Some(pid_t) = libc::pid_t::try_from(pid).ok().filter(|&p| p > 0) else {
                return false;
            };
            let rc = unsafe { libc::kill(pid_t, 0) };
            if rc == 0 {
                return true;
            }
            std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
        }

        fn sleep(&self, ms: u64) -> RefreshBoxFuture<'_, ()> {
            Box::pin(async move {
                tokio::time::sleep(Duration::from_millis(ms)).await;
            })
        }

        fn launch<'a>(
            &'a self,
            user: &'a MacosConsoleUser,
            app_path: &'a Path,
        ) -> RefreshBoxFuture<'a, Result<(), String>> {
            Box::pin(async move {
                let meta = std::fs::symlink_metadata(app_path)
                    .map_err(|e| format!("app_stat:{e}"))?;
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err("app_path_untrusted".to_string());
                }
                let app_arg = app_path.to_string_lossy().into_owned();
                let (program, args) = if crate::config::is_effective_root() {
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
                            "-g".to_string(),
                            "-n".to_string(),
                            app_arg,
                            "--args".to_string(),
                            "--aidesk-background".to_string(),
                        ],
                    )
                } else {
                    if unsafe { libc::geteuid() } != user.uid {
                        return Err("macos_user_mismatch".to_string());
                    }
                    (
                        MACOS_OPEN_PATH,
                        vec![
                            "-g".to_string(),
                            "-n".to_string(),
                            app_arg,
                            "--args".to_string(),
                            "--aidesk-background".to_string(),
                        ],
                    )
                };
                exec_text_bounded(program, &args).await.map(|_| ())
            })
        }

        fn consume_pending_onboarding<'a>(&'a self, _app_path: &'a Path) -> RefreshBoxFuture<'a, bool> {
            Box::pin(async move { consume_queued_macos_permission_onboarding().await })
        }

        fn reclaim_legacy_ocu_agents<'a>(
            &'a self,
            user: &'a MacosConsoleUser,
            ps_output: &'a str,
        ) -> RefreshBoxFuture<'a, ()> {
            let uid = user.uid;
            Box::pin(async move {
                let _ = reclaim_legacy_ocu_app_agent_from_ps(ps_output, uid).await;
            })
        }
    }

    static LEGACY_RECLAIM_LOCK: std::sync::OnceLock<
        tokio::sync::Mutex<std::collections::HashMap<u32, std::time::Instant>>,
    > = std::sync::OnceLock::new();

    fn reclaim_lock() -> &'static tokio::sync::Mutex<std::collections::HashMap<u32, std::time::Instant>> {
        LEGACY_RECLAIM_LOCK.get_or_init(|| tokio::sync::Mutex::new(std::collections::HashMap::new()))
    }

    fn is_macos_pid_alive(pid: u32) -> bool {
        let Some(pid_t) = libc::pid_t::try_from(pid).ok().filter(|&p| p > 0) else {
            return false;
        };
        let rc = unsafe { libc::kill(pid_t, 0) };
        if rc == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }

    async fn run_reclaim_on_ps(ps_output: &str, uid: u32) -> ReclaimLegacyOcuOutcome {
        reclaim_legacy_ocu_app_agent_from_ps_with(
            ps_output,
            uid,
            LEGACY_OCU_RECLAIM_WAIT_MS,
            LEGACY_OCU_RECLAIM_POLL_MS,
            terminate_macos_pid,
            is_macos_pid_alive,
            |ms| tokio::time::sleep(Duration::from_millis(ms)),
            unlink_safe_legacy_ocu_socket,
        )
        .await
    }

    pub async fn reclaim_legacy_ocu_app_agent_from_ps(
        ps_output: &str,
        uid: u32,
    ) -> ReclaimLegacyOcuOutcome {
        if parse_legacy_ocu_app_agent_processes(ps_output, uid).is_empty() {
            return ReclaimLegacyOcuOutcome::default();
        }
        let mut guard = reclaim_lock().lock().await;
        let outcome = run_reclaim_on_ps(ps_output, uid).await;
        if outcome.matched > 0 {
            eprintln!(
                "imcodes-edge: legacy_ocu_reclaim source=refresh uid={uid} matched={} terminated={} timed_out={} sockets_removed={}",
                outcome.matched,
                outcome.terminated,
                outcome.timed_out,
                outcome.sockets_removed
            );
        }
        if outcome.timed_out == 0 {
            guard.insert(uid, std::time::Instant::now());
        }
        outcome
    }

    pub async fn reclaim_legacy_ocu_app_agent_if_needed(uid: u32) -> ReclaimLegacyOcuOutcome {
        let mut guard = reclaim_lock().lock().await;
        let now = std::time::Instant::now();
        if guard
            .get(&uid)
            .is_some_and(|prev| now.saturating_duration_since(*prev) < Duration::from_millis(LEGACY_OCU_RECLAIM_DEBOUNCE_MS))
        {
            return ReclaimLegacyOcuOutcome::default();
        }
        let ps_output = match exec_text_bounded(
            "/bin/ps",
            &["-axo".to_string(), "pid=,uid=,command=".to_string()],
        )
        .await
        {
            Ok(out) => out,
            Err(err) => {
                eprintln!("imcodes-edge: legacy_ocu_reclaim ps_failed uid={uid} err={err}");
                return ReclaimLegacyOcuOutcome::default();
            }
        };
        let outcome = run_reclaim_on_ps(&ps_output, uid).await;
        if outcome.matched > 0 {
            eprintln!(
                "imcodes-edge: legacy_ocu_reclaim source=ocu_spawn uid={uid} matched={} terminated={} timed_out={} sockets_removed={}",
                outcome.matched,
                outcome.terminated,
                outcome.timed_out,
                outcome.sockets_removed
            );
        }
        if outcome.timed_out == 0 {
            guard.insert(uid, std::time::Instant::now());
        }
        outcome
    }
}

#[cfg(target_os = "macos")]
pub async fn reclaim_legacy_ocu_app_agent_if_needed(uid: u32) -> ReclaimLegacyOcuOutcome {
    macos_real::reclaim_legacy_ocu_app_agent_if_needed(uid).await
}

#[cfg(not(target_os = "macos"))]
#[allow(dead_code)]
pub async fn reclaim_legacy_ocu_app_agent_if_needed(_uid: u32) -> ReclaimLegacyOcuOutcome {
    ReclaimLegacyOcuOutcome::default()
}

pub fn should_spawn_macos_aidesk_app_refresh(
    is_macos: bool,
    imcodes_home_env: Option<&str>,
) -> bool {
    crate::macos_privacy::is_live_macos_privacy_probe_allowed(is_macos, imcodes_home_env)
}

async fn sleep_or_shutdown(
    hooks: &dyn AideskAppRefreshHooks,
    rx: &mut watch::Receiver<bool>,
    ms: u64,
) -> bool {
    if *rx.borrow() {
        return true;
    }
    tokio::select! {
        changed = rx.changed() => {
            changed.is_err() || *rx.borrow()
        }
        _ = hooks.sleep(ms) => {
            *rx.borrow()
        }
    }
}

async fn run_refresh_scheduler_loop(
    hooks: Arc<dyn AideskAppRefreshHooks>,
    mut shutdown_rx: watch::Receiver<bool>,
    initial_delay_ms: u64,
) {
    if sleep_or_shutdown(hooks.as_ref(), &mut shutdown_rx, initial_delay_ms).await {
        return;
    }

    let mut last_logged = String::new();
    let mut quiet_ticks: u32 = 0;

    loop {
        if *shutdown_rx.borrow() {
            return;
        }
        let result = refresh_macos_aidesk_app_with(hooks.as_ref(), Some(&mut shutdown_rx)).await;
        if *shutdown_rx.borrow() {
            return;
        }
        let summary = format!(
            "{}:{}",
            result.decision.action_str(),
            result.outcome.as_str()
        );
        quiet_ticks = quiet_ticks.saturating_add(1);
        if summary != last_logged
            || (!matches!(result.decision, AideskAppRefreshDecision::None { .. })
                && quiet_ticks >= QUIET_LOG_TICKS)
        {
            match &result.decision {
                AideskAppRefreshDecision::Restart { pid, from, to } => eprintln!(
                    "imcodes-edge: aidesk app refresh action=restart reason={} pid={} from={} to={}",
                    result.outcome.as_str(),
                    pid,
                    from,
                    to
                ),
                AideskAppRefreshDecision::Defer { pids, .. } => eprintln!(
                    "imcodes-edge: aidesk app refresh action=defer reason={} pids={:?}",
                    result.outcome.as_str(),
                    pids
                ),
                AideskAppRefreshDecision::None { .. } => eprintln!(
                    "imcodes-edge: aidesk app refresh action=none reason={}",
                    result.outcome.as_str()
                ),
            }
            last_logged = summary;
            quiet_ticks = 0;
        }
        let delay_ms = next_aidesk_app_refresh_delay_ms(&result.decision, result.outcome);
        if sleep_or_shutdown(hooks.as_ref(), &mut shutdown_rx, delay_ms).await {
            return;
        }
    }
}

/// Spawns the background macOS menu-bar app refresh scheduler when running on macOS
/// without an `IMCODES_HOME` isolation override. Returns `None` on non-macOS hosts
/// or when `IMCODES_HOME` is set.
pub fn spawn_macos_aidesk_app_refresh_task(
    cfg: EdgeConfig,
    bridge: Arc<dyn RemoteDesktopBridge>,
    shutdown_rx: watch::Receiver<bool>,
) -> Option<JoinHandle<()>> {
    let imcodes_home = std::env::var(crate::macos_privacy::IMCODES_HOME_ENV).ok();
    if !should_spawn_macos_aidesk_app_refresh(cfg!(target_os = "macos"), imcodes_home.as_deref()) {
        return None;
    }
    #[cfg(target_os = "macos")]
    {
        let hooks: Arc<dyn AideskAppRefreshHooks> =
            Arc::new(macos_real::RealMacosAideskRefreshHooks {
                cfg,
                bridge,
                installed_archive_key: tokio::sync::Mutex::new(None),
            });
        Some(tokio::spawn(run_refresh_scheduler_loop(
            hooks,
            shutdown_rx,
            AIDESK_REFRESH_INITIAL_DELAY_MS,
        )))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (cfg, bridge, shutdown_rx);
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
    use std::sync::Mutex as StdMutex;
    use tokio::time::Duration;
    use uuid::Uuid;

    const TEST_APP_PATH: &str = "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app";
    const TEST_EXE_PATH: &str =
        "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent";

    fn test_exe_path() -> String {
        PathBuf::from(TEST_APP_PATH)
            .join("Contents")
            .join("MacOS")
            .join(crate::remote_desktop::ipc::MACOS_AIDESK_EXECUTABLE)
            .to_string_lossy()
            .into_owned()
    }

    #[test]
    fn parse_aidesk_menu_bar_processes_matches_only_user_menu_bar_instances() {
        let ps = format!(
            "\
  101   501 {TEST_EXE_PATH}\r\n\
  102   501 {TEST_EXE_PATH} --aidesk-background\n\
  103   501 {TEST_EXE_PATH} --aidesk-background --aidesk-open-panel\n\
  104   501 {TEST_EXE_PATH} -psn_0_987654\n\
  201     0 {TEST_EXE_PATH} --aidesk-background\n\
  202   501 {TEST_EXE_PATH} --aidesk-component-dir=/Library/Application Support/imcodes/c --macos-remote-desktop-launch-agent\n\
  203   501 {TEST_EXE_PATH} --aidesk-component-dir=/tmp/rd\n\
  204   501 {TEST_EXE_PATH} --aidesk-fs-request /tmp/req\n\
  205   501 {TEST_EXE_PATH}-helper\n\
  206   501 {TEST_EXE_PATH} --aidesk-background --unknown-flag\n\
  207   502 {TEST_EXE_PATH}\n"
        );
        let parsed = parse_aidesk_menu_bar_processes(&ps, TEST_EXE_PATH, 501);
        assert_eq!(
            parsed,
            vec![
                AideskAppProcess {
                    pid: 101,
                    args: vec![]
                },
                AideskAppProcess {
                    pid: 102,
                    args: vec!["--aidesk-background".to_string()]
                },
                AideskAppProcess {
                    pid: 103,
                    args: vec![
                        "--aidesk-background".to_string(),
                        "--aidesk-open-panel".to_string()
                    ]
                },
                AideskAppProcess {
                    pid: 104,
                    args: vec!["-psn_0_987654".to_string()]
                },
            ]
        );
    }

    #[test]
    fn parse_lsappinfo_cf_bundle_version_handles_expected_formats() {
        assert_eq!(
            parse_lsappinfo_cf_bundle_version("\"CFBundleVersion\"=\"245\"\n"),
            Some("245".to_string())
        );
        assert_eq!(
            parse_lsappinfo_cf_bundle_version("\"CFBundleVersion\" = \"1.2.3\""),
            Some("1.2.3".to_string())
        );
        assert_eq!(
            parse_lsappinfo_cf_bundle_version("\"CFBundleVersion\"=\"\""),
            None
        );
        assert_eq!(parse_lsappinfo_cf_bundle_version("no version here"), None);
    }

    #[test]
    fn decide_aidesk_app_refresh_enforces_all_safety_and_rate_limit_rules() {
        let state_empty = AideskAppRefreshState::default();
        assert_eq!(
            decide_aidesk_app_refresh(&AideskAppRefreshInput {
                installed_version: None,
                processes: &[],
                active_connections: 0,
                state: &state_empty,
                now_ms: 10_000,
            }),
            AideskAppRefreshDecision::None {
                reason: AideskAppRefreshReason::NoAppInstalled
            }
        );

        assert_eq!(
            decide_aidesk_app_refresh(&AideskAppRefreshInput {
                installed_version: Some("200"),
                processes: &[],
                active_connections: 0,
                state: &state_empty,
                now_ms: 10_000,
            }),
            AideskAppRefreshDecision::None {
                reason: AideskAppRefreshReason::NotRunning
            }
        );

        let unknown_procs = vec![
            AideskProcessVersion {
                pid: 10,
                running_version: Some("100".to_string()),
            },
            AideskProcessVersion {
                pid: 11,
                running_version: None,
            },
        ];
        assert_eq!(
            decide_aidesk_app_refresh(&AideskAppRefreshInput {
                installed_version: Some("200"),
                processes: &unknown_procs,
                active_connections: 0,
                state: &state_empty,
                now_ms: 10_000,
            }),
            AideskAppRefreshDecision::None {
                reason: AideskAppRefreshReason::VersionUnknown
            }
        );

        let current_procs = vec![AideskProcessVersion {
            pid: 10,
            running_version: Some("200".to_string()),
        }];
        assert_eq!(
            decide_aidesk_app_refresh(&AideskAppRefreshInput {
                installed_version: Some("200"),
                processes: &current_procs,
                active_connections: 0,
                state: &state_empty,
                now_ms: 10_000,
            }),
            AideskAppRefreshDecision::None {
                reason: AideskAppRefreshReason::Current
            }
        );

        let stale_procs = vec![
            AideskProcessVersion {
                pid: 21,
                running_version: Some("190".to_string()),
            },
            AideskProcessVersion {
                pid: 22,
                running_version: Some("200".to_string()),
            },
        ];
        assert_eq!(
            decide_aidesk_app_refresh(&AideskAppRefreshInput {
                installed_version: Some("200"),
                processes: &stale_procs,
                active_connections: 1,
                state: &state_empty,
                now_ms: 10_000,
            }),
            AideskAppRefreshDecision::Defer {
                reason: AideskAppRefreshReason::ActiveSession,
                pids: vec![21],
            }
        );

        let recent_attempt = AideskAppRefreshState {
            version: Some("200".to_string()),
            attempts: 1,
            last_attempt_at_ms: Some(1_000_000),
        };
        assert_eq!(
            decide_aidesk_app_refresh(&AideskAppRefreshInput {
                installed_version: Some("200"),
                processes: &stale_procs,
                active_connections: 0,
                state: &recent_attempt,
                now_ms: 1_000_000 + AIDESK_REFRESH_MIN_ATTEMPT_SPACING_MS - 1,
            }),
            AideskAppRefreshDecision::Defer {
                reason: AideskAppRefreshReason::RetryWait,
                pids: vec![21],
            }
        );

        let capped_state = AideskAppRefreshState {
            version: Some("200".to_string()),
            attempts: AIDESK_REFRESH_MAX_ATTEMPTS_PER_VERSION,
            last_attempt_at_ms: Some(0),
        };
        assert_eq!(
            decide_aidesk_app_refresh(&AideskAppRefreshInput {
                installed_version: Some("200"),
                processes: &stale_procs,
                active_connections: 0,
                state: &capped_state,
                now_ms: AIDESK_REFRESH_MIN_ATTEMPT_SPACING_MS + 1,
            }),
            AideskAppRefreshDecision::Defer {
                reason: AideskAppRefreshReason::CapReached,
                pids: vec![21],
            }
        );

        // New installed version resets attempt tracking
        let next_version_decision = decide_aidesk_app_refresh(&AideskAppRefreshInput {
            installed_version: Some("201"),
            processes: &stale_procs,
            active_connections: 0,
            state: &capped_state,
            now_ms: 1_000,
        });
        assert_eq!(
            next_version_decision,
            AideskAppRefreshDecision::Restart {
                pid: 21,
                from: "190".to_string(),
                to: "201".to_string(),
            }
        );
        let recorded = record_aidesk_app_refresh_attempt(&capped_state, "201", 1_000);
        assert_eq!(recorded.attempts, 1);
        assert_eq!(recorded.version.as_deref(), Some("201"));

        assert_eq!(
            next_aidesk_app_refresh_delay_ms(
                &AideskAppRefreshDecision::Defer {
                    reason: AideskAppRefreshReason::ActiveSession,
                    pids: vec![21],
                },
                AideskAppRefreshReason::ActiveSession
            ),
            AIDESK_REFRESH_PENDING_INTERVAL_MS
        );
        assert_eq!(
            next_aidesk_app_refresh_delay_ms(
                &AideskAppRefreshDecision::Defer {
                    reason: AideskAppRefreshReason::CapReached,
                    pids: vec![21],
                },
                AideskAppRefreshReason::CapReached
            ),
            AIDESK_REFRESH_SETTLED_INTERVAL_MS
        );
        assert_eq!(
            next_aidesk_app_refresh_delay_ms(
                &AideskAppRefreshDecision::None {
                    reason: AideskAppRefreshReason::Current
                },
                AideskAppRefreshReason::Current
            ),
            AIDESK_REFRESH_SETTLED_INTERVAL_MS
        );
        assert_eq!(
            next_aidesk_app_refresh_delay_ms(
                &AideskAppRefreshDecision::Restart {
                    pid: 21,
                    from: "190".to_string(),
                    to: "201".to_string(),
                },
                AideskAppRefreshReason::TerminateTimeout
            ),
            AIDESK_REFRESH_PENDING_INTERVAL_MS
        );
    }

    #[test]
    fn state_persistence_roundtrip_camel_case_dual_paths_and_rejects_symlinks() {
        let root = std::env::temp_dir().join(format!("imcodes_refresh_state_{}", Uuid::new_v4()));
        let state_dir = root.join("state");
        let cred_dir = root.join("creds");
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(&cred_dir).unwrap();

        let dual_cfg = EdgeConfig {
            credential_path: cred_dir.join("credential.json"),
            state_dir: state_dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        assert_eq!(
            resolve_aidesk_app_refresh_state_path(&dual_cfg),
            cred_dir.join(AIDESK_APP_REFRESH_STATE_FILE)
        );
        let fallback_cfg = EdgeConfig {
            credential_path: PathBuf::from("credential.json"),
            state_dir: state_dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        assert_eq!(
            resolve_aidesk_app_refresh_state_path(&fallback_cfg),
            state_dir.join(AIDESK_APP_REFRESH_STATE_FILE)
        );

        let path = resolve_aidesk_app_refresh_state_path(&dual_cfg);
        assert_eq!(read_aidesk_app_refresh_state(&path), AideskAppRefreshState::default());

        let st = AideskAppRefreshState {
            version: Some("300".to_string()),
            attempts: 2,
            last_attempt_at_ms: Some(1_700_000_000_123),
        };
        write_aidesk_app_refresh_state(&path, &st).unwrap();
        let raw = std::fs::read_to_string(&path).unwrap();
        assert!(raw.contains("\"lastAttemptAtMs\":1700000000123"), "{raw}");
        assert_eq!(read_aidesk_app_refresh_state(&path), st);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
            let sym = cred_dir.join("sym-state.json");
            std::os::unix::fs::symlink(&path, &sym).unwrap();
            assert_eq!(
                read_aidesk_app_refresh_state(&sym),
                AideskAppRefreshState::default()
            );
            assert!(write_aidesk_app_refresh_state(&sym, &st).is_err());
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    struct MockRefreshHooks {
        is_macos: bool,
        stage_calls: AtomicUsize,
        ensure_calls: AtomicUsize,
        activate_during_stage: AtomicBool,
        activate_during_ensure: AtomicBool,
        stage_creates_pending: AtomicBool,
        pending_staged: AtomicBool,
        promote_installed_on_ensure: StdMutex<Option<String>>,
        ensure_installed_result: Result<bool, String>,
        installed_version: StdMutex<Option<String>>,
        ps_outputs: StdMutex<Vec<Result<String, String>>>,
        fallback_ps: String,
        running_versions: StdMutex<Vec<(u32, Option<String>)>>,
        active_connections: AtomicUsize,
        activate_on_write: AtomicBool,
        fail_write_state: AtomicBool,
        terminate_fails: AtomicBool,
        write_notified_tx: StdMutex<Option<watch::Sender<bool>>>,
        bridge_override: Option<Arc<dyn RemoteDesktopBridge>>,
        shutdown_on_ensure: StdMutex<Option<watch::Sender<bool>>>,
        shutdown_on_version_probe: StdMutex<Option<watch::Sender<bool>>>,
        shutdown_on_alive_poll: StdMutex<Option<(usize, watch::Sender<bool>)>>,
        state: StdMutex<AideskAppRefreshState>,
        now_ms: AtomicU64,
        alive_until_poll: AtomicUsize,
        alive_polls: AtomicUsize,
        launch_fails: AtomicBool,
        terminated_pids: StdMutex<Vec<u32>>,
        launched_count: AtomicUsize,
        consumed_count: AtomicUsize,
    }

    impl MockRefreshHooks {
        fn new(installed_version: Option<&str>, running_ver: Option<&str>) -> Self {
            Self {
                is_macos: true,
                stage_calls: AtomicUsize::new(0),
                ensure_calls: AtomicUsize::new(0),
                activate_during_stage: AtomicBool::new(false),
                activate_during_ensure: AtomicBool::new(false),
                stage_creates_pending: AtomicBool::new(false),
                pending_staged: AtomicBool::new(false),
                promote_installed_on_ensure: StdMutex::new(None),
                ensure_installed_result: Ok(false),
                installed_version: StdMutex::new(installed_version.map(str::to_string)),
                ps_outputs: StdMutex::new(Vec::new()),
                fallback_ps: format!("  515   501 {} --aidesk-background\n", test_exe_path()),
                running_versions: StdMutex::new(vec![(515, running_ver.map(str::to_string))]),
                active_connections: AtomicUsize::new(0),
                activate_on_write: AtomicBool::new(false),
                fail_write_state: AtomicBool::new(false),
                terminate_fails: AtomicBool::new(false),
                write_notified_tx: StdMutex::new(None),
                bridge_override: None,
                shutdown_on_ensure: StdMutex::new(None),
                shutdown_on_version_probe: StdMutex::new(None),
                shutdown_on_alive_poll: StdMutex::new(None),
                state: StdMutex::new(AideskAppRefreshState::default()),
                now_ms: AtomicU64::new(10_000_000),
                alive_until_poll: AtomicUsize::new(1),
                alive_polls: AtomicUsize::new(0),
                launch_fails: AtomicBool::new(false),
                terminated_pids: StdMutex::new(Vec::new()),
                launched_count: AtomicUsize::new(0),
                consumed_count: AtomicUsize::new(0),
            }
        }
    }

    impl AideskAppRefreshHooks for MockRefreshHooks {
        fn is_macos(&self) -> bool {
            self.is_macos
        }
        fn app_path(&self) -> PathBuf {
            PathBuf::from(TEST_APP_PATH)
        }
        fn now_ms(&self) -> u64 {
            self.now_ms.load(Ordering::Acquire)
        }
        fn terminate_wait_ms(&self) -> u64 {
            1_000
        }
        fn shutdown_finalize_wait_ms(&self) -> u64 {
            500
        }
        fn terminate_poll_ms(&self) -> u64 {
            250
        }
        fn stage_pending_archive(&self) -> RefreshBoxFuture<'_, Result<(), String>> {
            Box::pin(async move {
                self.stage_calls.fetch_add(1, Ordering::AcqRel);
                if self.stage_creates_pending.load(Ordering::Acquire) {
                    self.pending_staged.store(true, Ordering::Release);
                }
                if self.activate_during_stage.swap(false, Ordering::AcqRel) {
                    self.active_connections.store(1, Ordering::Release);
                }
                Ok(())
            })
        }
        fn ensure_installed(&self) -> RefreshBoxFuture<'_, Result<bool, String>> {
            Box::pin(async move {
                self.ensure_calls.fetch_add(1, Ordering::AcqRel);
                let tx = { self.shutdown_on_ensure.lock().unwrap().take() };
                if let Some(tx) = tx {
                    let _ = tx.send(true);
                    tokio::task::yield_now().await;
                }
                if self.activate_during_ensure.swap(false, Ordering::AcqRel) {
                    self.active_connections.store(1, Ordering::Release);
                    return Err("active_session_deferred".to_string());
                }
                if self.ensure_installed_result.is_ok() {
                    if let Some(next_ver) = self.promote_installed_on_ensure.lock().unwrap().take() {
                        *self.installed_version.lock().unwrap() = Some(next_ver);
                        self.pending_staged.store(false, Ordering::Release);
                        return Ok(true);
                    }
                    if self.pending_staged.swap(false, Ordering::AcqRel) {
                        return Ok(true);
                    }
                }
                self.ensure_installed_result.clone()
            })
        }
        fn resolve_user(&self) -> RefreshBoxFuture<'_, Option<MacosConsoleUser>> {
            Box::pin(async {
                Some(MacosConsoleUser {
                    uid: 501,
                    name: "tester".to_string(),
                    home: "/Users/tester".to_string(),
                    temp_dir: "/tmp".to_string(),
                })
            })
        }
        fn read_installed_version<'a>(
            &'a self,
            _app_path: &'a Path,
        ) -> RefreshBoxFuture<'a, Option<String>> {
            Box::pin(async move {
                let tx = { self.shutdown_on_version_probe.lock().unwrap().take() };
                if let Some(tx) = tx {
                    let _ = tx.send(true);
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                self.installed_version.lock().unwrap().clone()
            })
        }
        fn list_processes(&self) -> RefreshBoxFuture<'_, Result<String, String>> {
            Box::pin(async move {
                let mut q = self.ps_outputs.lock().unwrap();
                if q.is_empty() {
                    Ok(self.fallback_ps.clone())
                } else {
                    q.remove(0)
                }
            })
        }
        fn read_running_version<'a>(
            &'a self,
            _user: &'a MacosConsoleUser,
            pid: u32,
        ) -> RefreshBoxFuture<'a, Option<String>> {
            Box::pin(async move {
                self.running_versions
                    .lock()
                    .unwrap()
                    .iter()
                    .find(|(p, _)| *p == pid)
                    .and_then(|(_, v)| v.clone())
            })
        }
        fn active_connections(&self) -> RefreshBoxFuture<'_, usize> {
            Box::pin(async { self.active_connections.load(Ordering::Acquire) })
        }
        fn read_state(&self) -> AideskAppRefreshState {
            self.state.lock().unwrap().clone()
        }
        fn write_state(&self, state: &AideskAppRefreshState) -> Result<(), String> {
            if self.fail_write_state.load(Ordering::Acquire) {
                return Err("read_only_fs".to_string());
            }
            *self.state.lock().unwrap() = state.clone();
            if let Some(tx) = self.write_notified_tx.lock().unwrap().as_ref() {
                let _ = tx.send(state.attempts > 0);
            }
            if self.activate_on_write.load(Ordering::Acquire) {
                self.active_connections.store(1, Ordering::Release);
            }
            Ok(())
        }
        fn terminate(&self, pid: u32) -> Result<(), String> {
            if self.terminate_fails.load(Ordering::Acquire) {
                return Err("eperm_kill_failed".to_string());
            }
            self.terminated_pids.lock().unwrap().push(pid);
            Ok(())
        }
        fn try_terminate_if_idle(
            &self,
            pid: u32,
            shutdown_rx: Option<watch::Receiver<bool>>,
        ) -> RefreshBoxFuture<'_, Result<(), TryRunIdleError>> {
            if let Some(bridge) = self.bridge_override.as_ref() {
                let terminated_pids = &self.terminated_pids;
                let terminate_fails = self.terminate_fails.load(Ordering::Acquire);
                return Box::pin(async move {
                    bridge
                        .try_run_when_idle_sync(Box::new(move || {
                            if is_shutdown(shutdown_rx.as_ref()) {
                                return Err(TryRunIdleError::Cancelled);
                            }
                            if terminate_fails {
                                Err(TryRunIdleError::ActionFailed("eperm_kill_failed".to_string()))
                            } else {
                                Ok(())
                            }
                        }))
                        .await
                        .map(|()| {
                            terminated_pids.lock().unwrap().push(pid);
                        })
                });
            }
            Box::pin(async move {
                if is_shutdown(shutdown_rx.as_ref()) {
                    return Err(TryRunIdleError::Cancelled);
                }
                if self.active_connections().await > 0 {
                    return Err(TryRunIdleError::ActiveSession);
                }
                if is_shutdown(shutdown_rx.as_ref()) {
                    return Err(TryRunIdleError::Cancelled);
                }
                self.terminate(pid).map_err(TryRunIdleError::ActionFailed)
            })
        }
        fn is_alive(&self, _pid: u32) -> bool {
            let n = self.alive_polls.fetch_add(1, Ordering::AcqRel);
            let mut hook = self.shutdown_on_alive_poll.lock().unwrap();
            if let Some((trigger_n, _)) = hook.as_ref() {
                if n == *trigger_n {
                    if let Some((_, tx)) = hook.take() {
                        let _ = tx.send(true);
                    }
                }
            }
            n < self.alive_until_poll.load(Ordering::Acquire)
        }
        fn sleep(&self, ms: u64) -> RefreshBoxFuture<'_, ()> {
            self.now_ms.fetch_add(ms, Ordering::AcqRel);
            Box::pin(async {})
        }
        fn launch<'a>(
            &'a self,
            _user: &'a MacosConsoleUser,
            _app_path: &'a Path,
        ) -> RefreshBoxFuture<'a, Result<(), String>> {
            Box::pin(async move {
                if self.launch_fails.load(Ordering::Acquire) {
                    Err("launch_err".to_string())
                } else {
                    self.launched_count.fetch_add(1, Ordering::AcqRel);
                    Ok(())
                }
            })
        }
        fn consume_pending_onboarding<'a>(&'a self, _app_path: &'a Path) -> RefreshBoxFuture<'a, bool> {
            self.consumed_count.fetch_add(1, Ordering::AcqRel);
            Box::pin(async { true })
        }
    }

    #[tokio::test]
    async fn refresh_macos_aidesk_app_lifecycle_active_timeout_launch_and_onboarding() {
        // 1. Non-macOS returns UnsupportedPlatform with no side effects
        let mut non_mac = MockRefreshHooks::new(Some("200"), Some("100"));
        non_mac.is_macos = false;
        let res = refresh_macos_aidesk_app_with(&non_mac, None).await;
        assert_eq!(res.outcome, AideskAppRefreshReason::UnsupportedPlatform);
        assert_eq!(non_mac.consumed_count.load(Ordering::Acquire), 0);

        // 2. Active remote-desktop session defers and does NOT kill or consume onboarding
        let active = MockRefreshHooks::new(Some("200"), Some("100"));
        active.active_connections.store(1, Ordering::Release);
        let res = refresh_macos_aidesk_app_with(&active, None).await;
        assert_eq!(res.outcome, AideskAppRefreshReason::ActiveSession);
        assert!(active.terminated_pids.lock().unwrap().is_empty());
        assert_eq!(active.launched_count.load(Ordering::Acquire), 0);
        assert_eq!(active.consumed_count.load(Ordering::Acquire), 0);

        // 3. Stale running version with 0 connections -> polite SIGTERM, waits for exit, relaunches, consumes onboarding
        let stale = MockRefreshHooks::new(Some("200"), Some("100"));
        let res = refresh_macos_aidesk_app_with(&stale, None).await;
        assert_eq!(res.outcome, AideskAppRefreshReason::Restarted);
        assert_eq!(
            res.decision,
            AideskAppRefreshDecision::Restart {
                pid: 515,
                from: "100".to_string(),
                to: "200".to_string(),
            }
        );
        assert_eq!(*stale.terminated_pids.lock().unwrap(), vec![515]);
        assert_eq!(stale.launched_count.load(Ordering::Acquire), 1);
        assert_eq!(stale.consumed_count.load(Ordering::Acquire), 1);
        assert_eq!(stale.read_state().attempts, 1);

        // 4. Process refuses SIGTERM beyond deadline -> TerminateTimeout, never relaunches, never SIGKILL
        let stuck = MockRefreshHooks::new(Some("200"), Some("100"));
        stuck.alive_until_poll.store(100, Ordering::Release);
        let res = refresh_macos_aidesk_app_with(&stuck, None).await;
        assert_eq!(res.outcome, AideskAppRefreshReason::TerminateTimeout);
        assert_eq!(*stuck.terminated_pids.lock().unwrap(), vec![515]);
        assert_eq!(stuck.launched_count.load(Ordering::Acquire), 0);
        assert_eq!(stuck.consumed_count.load(Ordering::Acquire), 0);
        assert_eq!(stuck.read_state().attempts, 1);

        // 5. Launch failure -> LaunchFailed, skips onboarding
        let launch_err = MockRefreshHooks::new(Some("200"), Some("100"));
        launch_err.launch_fails.store(true, Ordering::Release);
        let res = refresh_macos_aidesk_app_with(&launch_err, None).await;
        assert_eq!(res.outcome, AideskAppRefreshReason::LaunchFailed);
        assert_eq!(launch_err.consumed_count.load(Ordering::Acquire), 0);

        // 6. Current version -> None/Current, still consumes queued onboarding
        let current = MockRefreshHooks::new(Some("200"), Some("200"));
        let res = refresh_macos_aidesk_app_with(&current, None).await;
        assert_eq!(res.outcome, AideskAppRefreshReason::Current);
        assert_eq!(current.consumed_count.load(Ordering::Acquire), 1);
    }

    #[tokio::test]
    async fn refresh_counterexamples_race_reverify_shutdown_persistence_and_install_onboarding() {
        // P0 #1a: Connection arrives during write_state before critical-section SIGTERM -> defers ActiveSession & reverts quota
        let raced_session = MockRefreshHooks::new(Some("200"), Some("100"));
        raced_session.activate_on_write.store(true, Ordering::Release);
        let res = refresh_macos_aidesk_app_with(&raced_session, None).await;
        assert_eq!(res.outcome, AideskAppRefreshReason::ActiveSession);
        assert!(raced_session.terminated_pids.lock().unwrap().is_empty());
        assert_eq!(raced_session.launched_count.load(Ordering::Acquire), 0);
        assert_eq!(raced_session.read_state().attempts, 0);
        assert_eq!(raced_session.read_state().last_attempt_at_ms, None);

        // P0 #1b: Target PID becomes a remote-desktop worker between initial scan and pre-signal re-verification -> NotRunning
        let mutated_pid = MockRefreshHooks::new(Some("200"), Some("100"));
        let exe = test_exe_path();
        *mutated_pid.ps_outputs.lock().unwrap() = vec![
            Ok(format!("  515   501 {exe} --aidesk-background\n")),
            Ok(format!(
                "  515   501 {exe} --aidesk-component-dir=/tmp/rd\n"
            )),
        ];
        let res = refresh_macos_aidesk_app_with(&mutated_pid, None).await;
        assert_eq!(res.outcome, AideskAppRefreshReason::NotRunning);
        assert!(mutated_pid.terminated_pids.lock().unwrap().is_empty());
        assert_eq!(mutated_pid.launched_count.load(Ordering::Acquire), 0);
        assert_eq!(mutated_pid.read_state().attempts, 0);

        // P0 #2a: Shutdown arriving during ensure_installed cancels before onboarding/state/SIGTERM/launch
        let shutdown_ensure = MockRefreshHooks::new(Some("200"), Some("100"));
        let (tx1, mut rx1) = watch::channel(false);
        *shutdown_ensure.shutdown_on_ensure.lock().unwrap() = Some(tx1);
        let res = refresh_macos_aidesk_app_with(&shutdown_ensure, Some(&mut rx1)).await;
        assert_eq!(res.outcome, AideskAppRefreshReason::Shutdown);
        assert!(shutdown_ensure.terminated_pids.lock().unwrap().is_empty());
        assert_eq!(shutdown_ensure.launched_count.load(Ordering::Acquire), 0);
        assert_eq!(shutdown_ensure.consumed_count.load(Ordering::Acquire), 0);
        assert_eq!(shutdown_ensure.read_state().attempts, 0);

        // P0 #2b: Shutdown arriving during probe cancels immediately without state/signal/launch
        let shutdown_probe = MockRefreshHooks::new(Some("200"), Some("100"));
        let (tx2, mut rx2) = watch::channel(false);
        *shutdown_probe.shutdown_on_version_probe.lock().unwrap() = Some(tx2);
        let res = refresh_macos_aidesk_app_with(&shutdown_probe, Some(&mut rx2)).await;
        assert_eq!(res.outcome, AideskAppRefreshReason::Shutdown);
        assert!(shutdown_probe.terminated_pids.lock().unwrap().is_empty());
        assert_eq!(shutdown_probe.launched_count.load(Ordering::Acquire), 0);
        assert_eq!(shutdown_probe.read_state().attempts, 0);

        // P0 #2c: Shutdown arriving post-SIGTERM while stuck process stays alive -> bounded Shutdown (not TerminateTimeout)
        let shutdown_wait_stuck = MockRefreshHooks::new(Some("200"), Some("100"));
        shutdown_wait_stuck.alive_until_poll.store(100, Ordering::Release);
        let (tx3, mut rx3) = watch::channel(false);
        *shutdown_wait_stuck.shutdown_on_alive_poll.lock().unwrap() = Some((0, tx3));
        let res = refresh_macos_aidesk_app_with(&shutdown_wait_stuck, Some(&mut rx3)).await;
        assert_eq!(res.outcome, AideskAppRefreshReason::Shutdown);
        assert_eq!(*shutdown_wait_stuck.terminated_pids.lock().unwrap(), vec![515]);
        assert_eq!(shutdown_wait_stuck.launched_count.load(Ordering::Acquire), 0);

        // P0 #2d: Shutdown arriving post-SIGTERM when process exits within bounded grace -> completes relaunch cleanly
        let shutdown_wait_exits = MockRefreshHooks::new(Some("200"), Some("100"));
        shutdown_wait_exits.alive_until_poll.store(1, Ordering::Release);
        let (tx4, mut rx4) = watch::channel(false);
        *shutdown_wait_exits.shutdown_on_alive_poll.lock().unwrap() = Some((0, tx4));
        let res = refresh_macos_aidesk_app_with(&shutdown_wait_exits, Some(&mut rx4)).await;
        assert_eq!(res.outcome, AideskAppRefreshReason::Restarted);
        assert_eq!(shutdown_wait_exits.launched_count.load(Ordering::Acquire), 1);

        // P0 #3: Persistence failure blocks SIGTERM & launch across repeated 5-min ticks, then recovers cleanly
        let persist_fail = MockRefreshHooks::new(Some("200"), Some("100"));
        persist_fail.fail_write_state.store(true, Ordering::Release);
        for _ in 0..4 {
            persist_fail
                .now_ms
                .fetch_add(AIDESK_REFRESH_PENDING_INTERVAL_MS, Ordering::AcqRel);
            let res = refresh_macos_aidesk_app_with(&persist_fail, None).await;
            assert_eq!(res.outcome, AideskAppRefreshReason::Error);
            assert!(persist_fail.terminated_pids.lock().unwrap().is_empty());
            assert_eq!(persist_fail.launched_count.load(Ordering::Acquire), 0);
            assert_eq!(persist_fail.read_state().attempts, 0);
        }
        persist_fail.fail_write_state.store(false, Ordering::Release);
        persist_fail.alive_until_poll.store(100, Ordering::Release);
        for expected_attempt in 1..=AIDESK_REFRESH_MAX_ATTEMPTS_PER_VERSION {
            persist_fail
                .now_ms
                .fetch_add(AIDESK_REFRESH_MIN_ATTEMPT_SPACING_MS, Ordering::AcqRel);
            let res = refresh_macos_aidesk_app_with(&persist_fail, None).await;
            assert_eq!(res.outcome, AideskAppRefreshReason::TerminateTimeout);
            assert_eq!(persist_fail.read_state().attempts, expected_attempt);
        }
        persist_fail
            .now_ms
            .fetch_add(AIDESK_REFRESH_MIN_ATTEMPT_SPACING_MS, Ordering::AcqRel);
        let capped_res = refresh_macos_aidesk_app_with(&persist_fail, None).await;
        assert_eq!(capped_res.outcome, AideskAppRefreshReason::CapReached);
        assert_eq!(persist_fail.terminated_pids.lock().unwrap().len(), 3);

        // P0 #4: Newly installed archive consumes onboarding immediately even if ps fails later;
        // unchanged install + ps fail does NOT spuriously consume onboarding.
        let mut new_install_ps_fail = MockRefreshHooks::new(Some("200"), Some("200"));
        new_install_ps_fail.ensure_installed_result = Ok(true);
        *new_install_ps_fail.ps_outputs.lock().unwrap() = vec![Err("ps_failed".to_string())];
        let res = refresh_macos_aidesk_app_with(&new_install_ps_fail, None).await;
        assert_eq!(res.outcome, AideskAppRefreshReason::Error);
        assert_eq!(new_install_ps_fail.consumed_count.load(Ordering::Acquire), 1);

        let no_install_ps_fail = MockRefreshHooks::new(Some("200"), Some("200"));
        *no_install_ps_fail.ps_outputs.lock().unwrap() = vec![Err("ps_failed".to_string())];
        let res = refresh_macos_aidesk_app_with(&no_install_ps_fail, None).await;
        assert_eq!(res.outcome, AideskAppRefreshReason::Error);
        assert_eq!(no_install_ps_fail.consumed_count.load(Ordering::Acquire), 0);

        // ActionFailed (kill error) stops cleanly with Error without entering post-SIGTERM wait or launch
        let kill_fail = MockRefreshHooks::new(Some("200"), Some("100"));
        kill_fail.terminate_fails.store(true, Ordering::Release);
        let res = refresh_macos_aidesk_app_with(&kill_fail, None).await;
        assert_eq!(res.outcome, AideskAppRefreshReason::Error);
        assert!(kill_fail.terminated_pids.lock().unwrap().is_empty());
        assert_eq!(kill_fail.launched_count.load(Ordering::Acquire), 0);
        assert_eq!(kill_fail.consumed_count.load(Ordering::Acquire), 0);
    }

    #[tokio::test]
    async fn refresh_cancels_when_shutdown_arrives_while_waiting_for_real_bridge_lock() {
        let dir = std::env::temp_dir().join(format!(
            "imcodes-edge-refresh-lock-shutdown-{}",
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
        let cred = Arc::new(tokio::sync::Mutex::new(
            crate::enrollment::ControlledNodeCredential {
                version: 2,
                server_id: "srv_lock".into(),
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
            },
        ));
        let real_bridge = crate::remote_desktop::bridge::EdgeRemoteDesktopBridge::new(cfg, cred);
        let bridge_trait: Arc<dyn RemoteDesktopBridge> = Arc::new(real_bridge.clone());

        // 1. Hold real EdgeRemoteDesktopBridge core lock until shutdown fires while waiting.
        let core_guard = real_bridge.lock_core_for_test().await;
        let (write_tx, mut write_rx) = watch::channel(false);
        let mut hooks = MockRefreshHooks::new(Some("200"), Some("100"));
        *hooks.write_notified_tx.lock().unwrap() = Some(write_tx);
        hooks.bridge_override = Some(Arc::clone(&bridge_trait));
        let hooks = Arc::new(hooks);
        let hooks_task = Arc::clone(&hooks);

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let refresh_handle = tokio::spawn(async move {
            refresh_macos_aidesk_app_with(hooks_task.as_ref(), Some(&mut shutdown_rx)).await
        });

        // Wait until write_state committed attempt=1 just before entering try_terminate_if_idle.
        tokio::time::timeout(Duration::from_secs(2), async {
            while !*write_rx.borrow_and_update() {
                write_rx.changed().await.unwrap();
            }
        })
        .await
        .expect("refresh should reach pre-signal write_state");
        tokio::task::yield_now().await;
        assert!(hooks.terminated_pids.lock().unwrap().is_empty());

        // Signal shutdown while lock is still held, give select! a tick, then release the lock.
        let _ = shutdown_tx.send(true);
        tokio::time::sleep(Duration::from_millis(20)).await;
        drop(core_guard);

        let res = tokio::time::timeout(Duration::from_secs(2), refresh_handle)
            .await
            .expect("refresh must exit promptly on shutdown while blocked on bridge lock")
            .unwrap();
        assert_eq!(res.outcome, AideskAppRefreshReason::Shutdown);
        assert!(hooks.terminated_pids.lock().unwrap().is_empty());
        assert_eq!(hooks.launched_count.load(Ordering::Acquire), 0);
        assert_eq!(hooks.consumed_count.load(Ordering::Acquire), 0);
        assert_eq!(hooks.read_state().attempts, 0);
        assert_eq!(hooks.read_state().last_attempt_at_ms, None);

        // 2. Also verify the in-closure shutdown_rx check after acquiring the real bridge lock.
        let core_guard2 = real_bridge.lock_core_for_test().await;
        let (tx2, rx2) = watch::channel(false);
        let signaled = Arc::new(AtomicBool::new(false));
        let signaled_c = Arc::clone(&signaled);
        let bridge_waiter = Arc::clone(&bridge_trait);
        let closure_handle = tokio::spawn(async move {
            bridge_try_terminate_if_idle(&bridge_waiter, 515, Some(rx2), move |_pid| {
                signaled_c.store(true, Ordering::Release);
                Ok(())
            })
            .await
        });
        tokio::time::sleep(Duration::from_millis(10)).await;
        let _ = tx2.send(true);
        drop(core_guard2);
        let closure_res = closure_handle.await.unwrap();
        assert_eq!(closure_res, Err(TryRunIdleError::Cancelled));
        assert!(!signaled.load(Ordering::Acquire));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn live_refresh_is_disabled_off_macos_or_under_imcodes_home_isolation() {
        assert!(should_spawn_macos_aidesk_app_refresh(true, None));
        assert!(should_spawn_macos_aidesk_app_refresh(true, Some("  ")));
        assert!(!should_spawn_macos_aidesk_app_refresh(true, Some("/tmp/test-home")));
        assert!(!should_spawn_macos_aidesk_app_refresh(false, None));
    }

    #[tokio::test]
    async fn refresh_scheduler_loop_exits_promptly_on_shutdown() {
        let hooks = Arc::new(MockRefreshHooks::new(Some("200"), Some("200")));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let handle = tokio::spawn(run_refresh_scheduler_loop(
            hooks,
            shutdown_rx,
            60_000,
        ));
        let _ = shutdown_tx.send(true);
        tokio::time::timeout(Duration::from_secs(2), handle)
            .await
            .expect("scheduler loop must cancel promptly on shutdown_rx")
            .unwrap();
    }

    #[test]
    fn parse_lsappinfo_handles_version_key_and_rejects_non_bundle_versions() {
        // Verbatim output observed from `lsappinfo info -only version -app pid:98060` on mini-2 (mac)
        let mini2_out =
            r#" !cgsConnection !signalled type=[ NULL ]  flavor=[ NULL ]  Version="2026.11.8013-dev.7238" Arch=!!none "#;
        assert_eq!(
            parse_lsappinfo_cf_bundle_version(mini2_out).as_deref(),
            Some("2026.11.8013-dev.7238")
        );
        assert_eq!(
            parse_lsappinfo_cf_bundle_version(r#""CFBundleVersion"="2026.12.9000""#).as_deref(),
            Some("2026.12.9000")
        );
        assert_eq!(
            parse_lsappinfo_cf_bundle_version(r#"CFBundleVersion="2026.12.9001""#).as_deref(),
            Some("2026.12.9001")
        );
        assert_eq!(
            parse_lsappinfo_cf_bundle_version(
                r#"Runtime Version="17.0" Sealed Resources version="2""#
            ),
            None
        );
        assert_eq!(parse_lsappinfo_cf_bundle_version(r#"Version="""#), None);
    }

    fn temp_test_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "imcodes-aidesk-refresh-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn select_archive_supports_darwin_universal_and_legacy_flat_paths_without_symlinks() {
        let dir = temp_test_dir("select-archive");
        let helper = dir.join("computer-use-helper");
        let arch = helper.join("darwin-universal");
        std::fs::create_dir_all(&arch).unwrap();

        // Only legacy flat zip present -> selected
        let flat = helper.join("open-computer-use.app.zip");
        std::fs::write(&flat, b"flat").unwrap();
        assert_eq!(select_macos_aidesk_archive_path(&dir).as_deref(), Some(flat.as_path()));

        // Sleep briefly or write newer darwin-universal zip -> newer mtime wins
        std::thread::sleep(Duration::from_millis(20));
        let universal = arch.join("open-computer-use.app.zip");
        std::fs::write(&universal, b"universal").unwrap();
        assert_eq!(
            select_macos_aidesk_archive_path(&dir).as_deref(),
            Some(universal.as_path())
        );

        // Symlinked archive is never selected
        std::fs::remove_file(&universal).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&flat, &universal).unwrap();
            assert_eq!(select_macos_aidesk_archive_path(&dir).as_deref(), Some(flat.as_path()));
            std::fs::remove_file(&universal).unwrap();
        }
        std::fs::remove_file(&flat).unwrap();
        assert_eq!(select_macos_aidesk_archive_path(&dir), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn remote_aidesk_helper_sync_triggers_on_daemon_upgrade_and_throttles_retries() {
        let dir = temp_test_dir("helper-sync-state");
        let mut state = AideskHelperSyncState::default();
        assert!(should_attempt_remote_aidesk_helper_sync(
            &state,
            "2026.12.9674-dev.8168",
            Some("2026.12.8701-dev.7660"),
            1_000_000,
        ));

        // Failure triggers backoff
        state = record_aidesk_helper_sync_attempt(&state, "2026.12.9674-dev.8168", 1_000_000, false);
        assert_eq!(state.consecutive_failures, 1);
        assert!(!should_attempt_remote_aidesk_helper_sync(
            &state,
            "2026.12.9674-dev.8168",
            Some("2026.12.8701-dev.7660"),
            1_000_000 + AIDESK_HELPER_SYNC_RETRY_BASE_MS - 1,
        ));
        assert!(should_attempt_remote_aidesk_helper_sync(
            &state,
            "2026.12.9674-dev.8168",
            Some("2026.12.8701-dev.7660"),
            1_000_000 + AIDESK_HELPER_SYNC_RETRY_BASE_MS,
        ));

        // Success settles until AIDESK_HELPER_SYNC_SETTLED_INTERVAL_MS
        state = record_aidesk_helper_sync_attempt(&state, "2026.12.9674-dev.8168", 1_100_000, true);
        assert_eq!(state.consecutive_failures, 0);
        assert!(!should_attempt_remote_aidesk_helper_sync(
            &state,
            "2026.12.9674-dev.8168",
            Some("2026.12.9674-dev.8168"),
            1_100_000 + AIDESK_HELPER_SYNC_SETTLED_INTERVAL_MS - 1,
        ));
        assert!(should_attempt_remote_aidesk_helper_sync(
            &state,
            "2026.12.9674-dev.8168",
            Some("2026.12.9674-dev.8168"),
            1_100_000 + AIDESK_HELPER_SYNC_SETTLED_INTERVAL_MS,
        ));

        // New daemon version immediately resets throttle and triggers a sync check
        assert!(should_attempt_remote_aidesk_helper_sync(
            &state,
            "2026.12.9700-dev.8200",
            Some("2026.12.9674-dev.8168"),
            1_105_000,
        ));

        // Persist + reload roundtrip
        let path = dir.join(AIDESK_HELPER_SYNC_STATE_FILE);
        write_aidesk_helper_sync_state(&path, &state).unwrap();
        assert_eq!(read_aidesk_helper_sync_state(&path), state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn refresh_defers_download_and_install_while_busy_then_installs_and_restarts_once_idle() {
        // 1. Active session at tick start -> skips both staging download and bundle install
        let busy_start = MockRefreshHooks::new(Some("100"), Some("100"));
        busy_start.active_connections.store(1, Ordering::Release);
        let res1 = refresh_macos_aidesk_app_with(&busy_start, None).await;
        assert_eq!(res1.outcome, AideskAppRefreshReason::ActiveSession);
        assert_eq!(busy_start.stage_calls.load(Ordering::Acquire), 0);
        assert_eq!(busy_start.ensure_calls.load(Ordering::Acquire), 0);
        assert!(busy_start.terminated_pids.lock().unwrap().is_empty());

        // 2. Idle at start, but session becomes active mid-download -> staging completes, bundle
        // install is NOT invoked, pending staged state is preserved; once idle returns on next
        // tick, pending archive installs, updates installed version, consumes onboarding & restarts.
        let mid_busy = MockRefreshHooks::new(Some("100"), Some("100"));
        mid_busy.stage_creates_pending.store(true, Ordering::Release);
        mid_busy.activate_during_stage.store(true, Ordering::Release);
        *mid_busy.promote_installed_on_ensure.lock().unwrap() = Some("200".to_string());
        let res2 = refresh_macos_aidesk_app_with(&mid_busy, None).await;
        assert_eq!(res2.outcome, AideskAppRefreshReason::ActiveSession);
        assert_eq!(mid_busy.stage_calls.load(Ordering::Acquire), 1);
        assert_eq!(mid_busy.ensure_calls.load(Ordering::Acquire), 0);
        assert!(mid_busy.pending_staged.load(Ordering::Acquire));
        assert_eq!(mid_busy.consumed_count.load(Ordering::Acquire), 0);
        assert!(mid_busy.terminated_pids.lock().unwrap().is_empty());

        // Session disconnects -> next tick publishes pending archive and restarts stale PID
        mid_busy.active_connections.store(0, Ordering::Release);
        let res3 = refresh_macos_aidesk_app_with(&mid_busy, None).await;
        assert_eq!(res3.outcome, AideskAppRefreshReason::Restarted);
        assert_eq!(
            res3.decision,
            AideskAppRefreshDecision::Restart {
                pid: 515,
                from: "100".to_string(),
                to: "200".to_string(),
            }
        );
        assert_eq!(mid_busy.ensure_calls.load(Ordering::Acquire), 1);
        assert!(!mid_busy.pending_staged.load(Ordering::Acquire));
        assert_eq!(mid_busy.consumed_count.load(Ordering::Acquire), 2);
        assert_eq!(*mid_busy.terminated_pids.lock().unwrap(), vec![515]);
        assert_eq!(mid_busy.launched_count.load(Ordering::Acquire), 1);

        // 3. ensure_installed unpacking races with incoming active session before publish ->
        // preserves pending archive, does not change installed version, defers ActiveSession,
        // then installs & restarts once idle returns.
        let unpack_race = MockRefreshHooks::new(Some("100"), Some("100"));
        unpack_race.pending_staged.store(true, Ordering::Release);
        unpack_race.activate_during_ensure.store(true, Ordering::Release);
        *unpack_race.promote_installed_on_ensure.lock().unwrap() = Some("200".to_string());
        let res4 = refresh_macos_aidesk_app_with(&unpack_race, None).await;
        assert_eq!(res4.outcome, AideskAppRefreshReason::ActiveSession);
        assert!(unpack_race.pending_staged.load(Ordering::Acquire));
        assert_eq!(unpack_race.installed_version.lock().unwrap().as_deref(), Some("100"));
        assert_eq!(unpack_race.consumed_count.load(Ordering::Acquire), 0);
        assert!(unpack_race.terminated_pids.lock().unwrap().is_empty());

        unpack_race.active_connections.store(0, Ordering::Release);
        let res5 = refresh_macos_aidesk_app_with(&unpack_race, None).await;
        assert_eq!(res5.outcome, AideskAppRefreshReason::Restarted);
        assert_eq!(
            res5.decision,
            AideskAppRefreshDecision::Restart {
                pid: 515,
                from: "100".to_string(),
                to: "200".to_string(),
            }
        );
        assert!(!unpack_race.pending_staged.load(Ordering::Acquire));
        assert_eq!(unpack_race.launched_count.load(Ordering::Acquire), 1);

        // 4. ensure_installed returning active_session_deferred defers cleanly without onboarding/kill
        let mut ensure_busy = MockRefreshHooks::new(Some("200"), Some("100"));
        ensure_busy.ensure_installed_result = Err("active_session_deferred".to_string());
        let res6 = refresh_macos_aidesk_app_with(&ensure_busy, None).await;
        assert_eq!(res6.outcome, AideskAppRefreshReason::ActiveSession);
        assert_eq!(ensure_busy.consumed_count.load(Ordering::Acquire), 0);
        assert!(ensure_busy.terminated_pids.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn publish_extracted_app_defers_via_real_bridge_when_busy_after_unpack_then_publishes_idle() {
        let dir = temp_test_dir("publish-idle-gate");
        let state_dir = dir.join("state");
        let cred_dir = dir.join("cred");
        let install_root = dir.join("aidesk");
        let extract_root = dir.join("extract");
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(&cred_dir).unwrap();
        std::fs::create_dir_all(&install_root).unwrap();
        std::fs::create_dir_all(&extract_root).unwrap();

        let app_name = crate::computer_use::MACOS_AIDESK_APP_NAME;
        let dest_app = install_root.join(app_name);
        std::fs::create_dir_all(&dest_app).unwrap();
        std::fs::write(dest_app.join("version.txt"), b"v1-running").unwrap();
        let digest_path = install_root.join(crate::computer_use::OCU_SOURCE_DIGEST_FILENAME);
        let old_sha = "1".repeat(64);
        let new_sha = "2".repeat(64);
        crate::computer_use::write_sha256_marker(&digest_path, &old_sha).unwrap();

        // Simulate unpack completing outside lock into extract_root
        let extracted_app = extract_root.join(app_name);
        std::fs::create_dir_all(&extracted_app).unwrap();
        std::fs::write(extracted_app.join("version.txt"), b"v2-upgraded").unwrap();

        let cfg = EdgeConfig {
            credential_path: cred_dir.join("credential.json"),
            state_dir,
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let cred = Arc::new(tokio::sync::Mutex::new(
            crate::enrollment::ControlledNodeCredential {
                version: 2,
                server_id: "srv_pub".into(),
                server_url: "https://example.test".into(),
                node_id: Some("1234567890".into()),
                token: "tok-pub".into(),
                install_id: "inst".into(),
                abi_profile: "edge".into(),
                node_role: "controlled".into(),
                ref_name: None,
                display_name: None,
                enrolled_at: None,
                bound_user: None,
                claim_state: None,
            },
        ));
        let real_bridge = crate::remote_desktop::bridge::EdgeRemoteDesktopBridge::new(cfg, cred);
        let bridge_trait: Arc<dyn RemoteDesktopBridge> = Arc::new(real_bridge.clone());

        // Session enters prepare/active right after unpack finishes, before publish swap runs!
        real_bridge.set_prepare_count_for_test("sess-mid-unpack", 1);
        let busy_res = crate::computer_use::publish_extracted_app_when_idle(
            &extracted_app,
            app_name,
            &install_root,
            &digest_path,
            &new_sha,
            Some(bridge_trait.as_ref()),
            |_dest| true,
        )
        .await;
        assert_eq!(busy_res, Err("active_session_deferred".to_string()));
        assert_eq!(std::fs::read(dest_app.join("version.txt")).unwrap(), b"v1-running");
        assert!(extracted_app.exists(), "staged extracted tree kept intact while busy");
        assert_eq!(
            crate::computer_use::read_sha256_marker(&digest_path).as_deref(),
            Some(old_sha.as_str())
        );

        // Once session disconnects/clears prepare reservation, retry publishes atomically
        real_bridge.set_prepare_count_for_test("sess-mid-unpack", 0);
        let idle_res = crate::computer_use::publish_extracted_app_when_idle(
            &extracted_app,
            app_name,
            &install_root,
            &digest_path,
            &new_sha,
            Some(bridge_trait.as_ref()),
            |dest| dest.join("version.txt").is_file(),
        )
        .await;
        assert_eq!(idle_res, Ok(dest_app.clone()));
        assert_eq!(std::fs::read(dest_app.join("version.txt")).unwrap(), b"v2-upgraded");
        assert_eq!(
            crate::computer_use::read_sha256_marker(&digest_path).as_deref(),
            Some(new_sha.as_str())
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_legacy_ocu_app_agent_processes_isolates_uid_path_and_flag() {
        let legacy_exe = "/Library/Application Support/imcodes-node-computer-use/Open Computer Use.app/Contents/MacOS/OpenComputerUse";
        let legacy_alt = "/Library/Application Support/imcodes-node-computer-use/Open Computer Use.app/Contents/MacOS/OpenComputerUseLegacy";
        let aidesk_exe = "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent";
        let aidesk_helper = "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/Helpers/OpenComputerUse";
        let ps = format!(
            "\
  46135   501 {legacy_exe} __open-computer-use-app-agent /var/folders/zz/zyx123/T/open-computer-use-agent.sock\n\
  46136   501 {legacy_alt} -psn_0_12 __open-computer-use-app-agent /var/folders/ab/cd/T/open-computer-use-agent-2.sock --extra\n\
  46137   501 {legacy_exe} __open-computer-use-app-agent\n\
  46138   501 {legacy_exe} __open-computer-use-app-agent /var/folders/zz/my dir/T/open-computer-use-agent.sock\n\
  46139   502 {legacy_exe} __open-computer-use-app-agent /var/folders/zz/other/T/open-computer-use-agent.sock\n\
  46140   501 {legacy_exe} mcp\n\
  46141   501 {legacy_exe} __open-computer-use-app-agent-v2 /var/folders/zz/bad/T/open-computer-use-agent.sock\n\
  46142   501 {legacy_exe}Evil __open-computer-use-app-agent /var/folders/zz/bad2/T/open-computer-use-agent.sock\n\
  46143   501 {aidesk_exe} mcp\n\
  46144   501 {aidesk_helper} __open-computer-use-app-agent /var/folders/zz/aidesk/T/open-computer-use-agent.sock\n"
        );
        let parsed = parse_legacy_ocu_app_agent_processes(&ps, 501);
        assert_eq!(
            parsed,
            vec![
                LegacyOcuAgentProcess {
                    pid: 46135,
                    executable_path: legacy_exe.to_string(),
                    socket_path: Some(PathBuf::from(
                        "/var/folders/zz/zyx123/T/open-computer-use-agent.sock"
                    )),
                },
                LegacyOcuAgentProcess {
                    pid: 46136,
                    executable_path: legacy_alt.to_string(),
                    socket_path: Some(PathBuf::from(
                        "/var/folders/ab/cd/T/open-computer-use-agent-2.sock"
                    )),
                },
                LegacyOcuAgentProcess {
                    pid: 46137,
                    executable_path: legacy_exe.to_string(),
                    socket_path: None,
                },
                LegacyOcuAgentProcess {
                    pid: 46138,
                    executable_path: legacy_exe.to_string(),
                    socket_path: Some(PathBuf::from(
                        "/var/folders/zz/my dir/T/open-computer-use-agent.sock"
                    )),
                },
            ]
        );
    }

    #[test]
    fn is_safe_legacy_ocu_socket_path_enforces_tmpdir_prefix_and_rejects_traversal() {
        assert!(is_safe_legacy_ocu_socket_path(Path::new(
            "/var/folders/zz/zyxvpxvq6csfxvn/T/open-computer-use-agent.sock"
        )));
        assert!(is_safe_legacy_ocu_socket_path(Path::new(
            "/var/folders/zz/zyx/T/open-computer-use-agent-123.sock"
        )));

        // Reject traversal, relative paths, outside /var/folders/.../T, wrong prefix/suffix, and NUL
        assert!(!is_safe_legacy_ocu_socket_path(Path::new(
            "/var/folders/zz/../etc/T/open-computer-use-agent.sock"
        )));
        assert!(!is_safe_legacy_ocu_socket_path(Path::new(
            "/var/folders/zz/./T/open-computer-use-agent.sock"
        )));
        assert!(!is_safe_legacy_ocu_socket_path(Path::new(
            "var/folders/zz/yy/T/open-computer-use-agent.sock"
        )));
        assert!(!is_safe_legacy_ocu_socket_path(Path::new(
            "/tmp/open-computer-use-agent.sock"
        )));
        assert!(!is_safe_legacy_ocu_socket_path(Path::new(
            "/var/folders/zz/yy/open-computer-use-agent.sock"
        )));
        assert!(!is_safe_legacy_ocu_socket_path(Path::new(
            "/var/folders/zz/yy/T/other-agent.sock"
        )));
        assert!(!is_safe_legacy_ocu_socket_path(Path::new(
            "/var/folders/zz/yy/T/open-computer-use-agent.txt"
        )));
        assert!(!is_safe_legacy_ocu_socket_path(Path::new(
            "/var/folders/zz/yy/T/open-computer-use-agent\0.sock"
        )));
    }

    #[cfg(unix)]
    #[test]
    fn unlink_legacy_socket_verified_only_removes_owned_unix_sockets_not_symlinks_or_files() {
        use std::os::unix::fs::MetadataExt;
        use std::os::unix::net::UnixListener;

        let dir = std::env::temp_dir().join(format!("imcodes-legacy-sock-{}", Uuid::new_v4()));
        let bucket_t = dir.join("folders").join("zz").join("yy").join("T");
        std::fs::create_dir_all(&bucket_t).unwrap();
        let uid = std::fs::metadata(&bucket_t).unwrap().uid();
        let allowed_root = std::fs::canonicalize(dir.join("folders")).unwrap();

        // 1. Lexical safe-path guard rejects paths outside /var/folders/.../T
        let non_var_sock = bucket_t.join("open-computer-use-agent.sock");
        let listener = UnixListener::bind(&non_var_sock).unwrap();
        drop(listener);
        assert_eq!(
            unlink_safe_legacy_ocu_socket(&non_var_sock, uid).unwrap_err(),
            "legacy_ocu_socket_unsafe_path"
        );
        assert!(non_var_sock.exists());

        // 2. Real Unix socket inside allowed canonical root IS removed cleanly
        assert_eq!(
            unlink_legacy_socket_verified_in_allowed_roots(&non_var_sock, uid, &[&allowed_root]),
            Ok(true)
        );
        assert!(!non_var_sock.exists());

        // 3. Regular file must NEVER be deleted
        let regular_file = bucket_t.join("open-computer-use-agent-reg.sock");
        std::fs::write(&regular_file, b"keep-me").unwrap();
        assert_eq!(
            unlink_legacy_socket_verified_in_allowed_roots(&regular_file, uid, &[&allowed_root]),
            Err("legacy_ocu_socket_not_unix_socket".to_string())
        );
        assert!(regular_file.exists());

        // 4. Symlink pointing to a file or socket must NEVER be deleted
        let symlink_path = bucket_t.join("open-computer-use-agent-link.sock");
        std::os::unix::fs::symlink(&regular_file, &symlink_path).unwrap();
        assert_eq!(
            unlink_legacy_socket_verified_in_allowed_roots(&symlink_path, uid, &[&allowed_root]),
            Err("legacy_ocu_socket_symlink_rejected".to_string())
        );
        assert!(regular_file.exists());
        assert!(std::fs::symlink_metadata(&symlink_path).is_ok());

        // 5. Wrong UID must be rejected without deleting socket
        let uid_sock = bucket_t.join("open-computer-use-agent-uid.sock");
        let _l2 = UnixListener::bind(&uid_sock).unwrap();
        assert_eq!(
            unlink_legacy_socket_verified_in_allowed_roots(
                &uid_sock,
                uid.wrapping_add(1),
                &[&allowed_root]
            ),
            Err("legacy_ocu_socket_uid_mismatch".to_string())
        );
        assert!(uid_sock.exists());

        // 6. Symlinked T directory escaping allowed root must be rejected
        let escaped_dir = dir.join("escaped");
        std::fs::create_dir_all(&escaped_dir).unwrap();
        let sym_t_parent = dir.join("folders").join("zz").join("symbucket");
        std::fs::create_dir_all(&sym_t_parent).unwrap();
        let sym_t = sym_t_parent.join("T");
        std::os::unix::fs::symlink(&escaped_dir, &sym_t).unwrap();
        let escaped_sock = sym_t.join("open-computer-use-agent.sock");
        let _l3 = UnixListener::bind(&escaped_sock).unwrap();
        assert_eq!(
            unlink_legacy_socket_verified_in_allowed_roots(&escaped_sock, uid, &[&allowed_root]),
            Err("legacy_ocu_socket_parent_untrusted".to_string())
        );
        assert!(escaped_sock.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn reclaim_legacy_ocu_app_agent_from_ps_with_terminates_unlinks_and_bounds_timeouts() {
        let legacy_exe = "/Library/Application Support/imcodes-node-computer-use/Open Computer Use.app/Contents/MacOS/OpenComputerUse";
        let sock_ok = "/var/folders/zz/zyx/T/open-computer-use-agent.sock";
        let sock_stuck = "/var/folders/zz/stuck/T/open-computer-use-agent.sock";

        // 1. Clean exit removes stale socket
        let ps_clean = format!("  4101   501 {legacy_exe} __open-computer-use-app-agent {sock_ok}\n");
        let term_calls = StdMutex::new(Vec::<u32>::new());
        let unlink_calls = StdMutex::new(Vec::<(PathBuf, u32)>::new());
        let alive_polls = AtomicUsize::new(0);
        let outcome = reclaim_legacy_ocu_app_agent_from_ps_with(
            &ps_clean,
            501,
            2_000,
            100,
            |pid| {
                term_calls.lock().unwrap().push(pid);
                Ok(())
            },
            |_| alive_polls.fetch_add(1, Ordering::AcqRel) < 2,
            |_| async {},
            |path, uid| {
                unlink_calls.lock().unwrap().push((path.to_path_buf(), uid));
                Ok(true)
            },
        )
        .await;
        assert_eq!(
            outcome,
            ReclaimLegacyOcuOutcome {
                matched: 1,
                terminated: 1,
                timed_out: 0,
                sockets_removed: 1,
            }
        );
        assert_eq!(*term_calls.lock().unwrap(), vec![4101]);
        assert_eq!(
            *unlink_calls.lock().unwrap(),
            vec![(PathBuf::from(sock_ok), 501)]
        );

        // 2. Stuck process bounds wait at 2_000ms and never deletes live socket
        let ps_stuck = format!("  4102   501 {legacy_exe} __open-computer-use-app-agent {sock_stuck}\n");
        let sleep_total_ms = AtomicU64::new(0);
        let stuck_unlinks = StdMutex::new(Vec::<PathBuf>::new());
        let stuck_outcome = reclaim_legacy_ocu_app_agent_from_ps_with(
            &ps_stuck,
            501,
            2_000,
            500,
            |_| Ok(()),
            |_| true,
            |ms| {
                sleep_total_ms.fetch_add(ms, Ordering::AcqRel);
                async {}
            },
            |path, _| {
                stuck_unlinks.lock().unwrap().push(path.to_path_buf());
                Ok(true)
            },
        )
        .await;
        assert_eq!(
            stuck_outcome,
            ReclaimLegacyOcuOutcome {
                matched: 1,
                terminated: 0,
                timed_out: 1,
                sockets_removed: 0,
            }
        );
        assert_eq!(sleep_total_ms.load(Ordering::Acquire), 2_000);
        assert!(stuck_unlinks.lock().unwrap().is_empty());

        // 3. No matching legacy processes returns immediately with zero syscalls/sleeps
        let ps_clean_only = "  515   501 /Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent mcp\n";
        let no_sleeps = AtomicU64::new(0);
        let noop_outcome = reclaim_legacy_ocu_app_agent_from_ps_with(
            ps_clean_only,
            501,
            2_000,
            100,
            |_| unreachable!("must not terminate"),
            |_| unreachable!("must not poll"),
            |ms| {
                no_sleeps.fetch_add(ms, Ordering::AcqRel);
                async {}
            },
            |_, _| unreachable!("must not unlink"),
        )
        .await;
        assert_eq!(noop_outcome, ReclaimLegacyOcuOutcome::default());
        assert_eq!(no_sleeps.load(Ordering::Acquire), 0);
    }

    struct ReclaimTrackingHooks {
        inner: MockRefreshHooks,
        app_path_override: PathBuf,
        reclaim_calls: StdMutex<Vec<(u32, String)>>,
    }

    impl AideskAppRefreshHooks for ReclaimTrackingHooks {
        fn is_macos(&self) -> bool {
            self.inner.is_macos()
        }
        fn app_path(&self) -> PathBuf {
            self.app_path_override.clone()
        }
        fn now_ms(&self) -> u64 {
            self.inner.now_ms()
        }
        fn stage_pending_archive(&self) -> RefreshBoxFuture<'_, Result<(), String>> {
            self.inner.stage_pending_archive()
        }
        fn ensure_installed(&self) -> RefreshBoxFuture<'_, Result<bool, String>> {
            self.inner.ensure_installed()
        }
        fn resolve_user(&self) -> RefreshBoxFuture<'_, Option<MacosConsoleUser>> {
            self.inner.resolve_user()
        }
        fn read_installed_version<'a>(
            &'a self,
            app_path: &'a Path,
        ) -> RefreshBoxFuture<'a, Option<String>> {
            self.inner.read_installed_version(app_path)
        }
        fn list_processes(&self) -> RefreshBoxFuture<'_, Result<String, String>> {
            self.inner.list_processes()
        }
        fn read_running_version<'a>(
            &'a self,
            user: &'a MacosConsoleUser,
            pid: u32,
        ) -> RefreshBoxFuture<'a, Option<String>> {
            self.inner.read_running_version(user, pid)
        }
        fn active_connections(&self) -> RefreshBoxFuture<'_, usize> {
            self.inner.active_connections()
        }
        fn read_state(&self) -> AideskAppRefreshState {
            self.inner.read_state()
        }
        fn write_state(&self, state: &AideskAppRefreshState) -> Result<(), String> {
            self.inner.write_state(state)
        }
        fn terminate(&self, pid: u32) -> Result<(), String> {
            self.inner.terminate(pid)
        }
        fn try_terminate_if_idle(
            &self,
            pid: u32,
            shutdown_rx: Option<watch::Receiver<bool>>,
        ) -> RefreshBoxFuture<'_, Result<(), TryRunIdleError>> {
            self.inner.try_terminate_if_idle(pid, shutdown_rx)
        }
        fn is_alive(&self, pid: u32) -> bool {
            self.inner.is_alive(pid)
        }
        fn sleep(&self, ms: u64) -> RefreshBoxFuture<'_, ()> {
            self.inner.sleep(ms)
        }
        fn launch<'a>(
            &'a self,
            user: &'a MacosConsoleUser,
            app_path: &'a Path,
        ) -> RefreshBoxFuture<'a, Result<(), String>> {
            self.inner.launch(user, app_path)
        }
        fn consume_pending_onboarding<'a>(
            &'a self,
            app_path: &'a Path,
        ) -> RefreshBoxFuture<'a, bool> {
            self.inner.consume_pending_onboarding(app_path)
        }
        fn reclaim_legacy_ocu_agents<'a>(
            &'a self,
            user: &'a MacosConsoleUser,
            ps_output: &'a str,
        ) -> RefreshBoxFuture<'a, ()> {
            let uid = user.uid;
            let ps = ps_output.to_string();
            Box::pin(async move {
                self.reclaim_calls.lock().unwrap().push((uid, ps));
            })
        }
    }

    #[tokio::test]
    async fn refresh_macos_aidesk_app_reclaims_legacy_ocu_only_when_aidesk_is_installed() {
        let installed_hooks = ReclaimTrackingHooks {
            inner: MockRefreshHooks::new(Some("200"), Some("200")),
            app_path_override: PathBuf::from(TEST_APP_PATH),
            reclaim_calls: StdMutex::new(Vec::new()),
        };
        let res = refresh_macos_aidesk_app_with(&installed_hooks, None).await;
        assert_eq!(res.outcome, AideskAppRefreshReason::Current);
        assert_eq!(installed_hooks.reclaim_calls.lock().unwrap().len(), 1);
        assert_eq!(installed_hooks.reclaim_calls.lock().unwrap()[0].0, 501);

        // When aiDesk.to is NOT installed (or running legacy Open Computer Use.app), do NOT reclaim
        let not_installed_hooks = ReclaimTrackingHooks {
            inner: MockRefreshHooks::new(None, None),
            app_path_override: PathBuf::from(TEST_APP_PATH),
            reclaim_calls: StdMutex::new(Vec::new()),
        };
        let res_missing = refresh_macos_aidesk_app_with(&not_installed_hooks, None).await;
        assert_eq!(res_missing.outcome, AideskAppRefreshReason::NoAppInstalled);
        assert!(not_installed_hooks.reclaim_calls.lock().unwrap().is_empty());

        let legacy_bundle_hooks = ReclaimTrackingHooks {
            inner: MockRefreshHooks::new(Some("200"), None),
            app_path_override: PathBuf::from(
                "/Library/Application Support/imcodes-node-computer-use/Open Computer Use.app",
            ),
            reclaim_calls: StdMutex::new(Vec::new()),
        };
        let _ = refresh_macos_aidesk_app_with(&legacy_bundle_hooks, None).await;
        assert!(legacy_bundle_hooks.reclaim_calls.lock().unwrap().is_empty());
    }
}
