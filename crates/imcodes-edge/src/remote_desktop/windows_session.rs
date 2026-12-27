//! Windows Session 0 -> Console Session `LocalSystem` (`S-1-5-18`) launcher.
//!
//! When `imcodes-edge` runs as a `LocalSystem` service inside Session 0, it
//! resolves the target interactive console session using the same priority as
//! `StartSystemInSession` in `src/node/windows-user-session.ts`:
//! 1. Active interactive user session (`WTSActive` with user token, preferring
//!    `WTSGetActiveConsoleSessionId`), or connected/console session with user token,
//!    launched on `winsta0\default`.
//! 2. Single disconnected user session (`WTSDisconnected` with user token),
//!    reconnected to the console via `tscon.exe <sid> /dest:console` and launched
//!    on `winsta0\default`.
//! 3. Fallback to `WTSGetActiveConsoleSessionId` on `winsta0\Winlogon` with
//!    `--secure-console` when no interactive/disconnected user session exists.
//!
//! The worker runs as duplicated `LocalSystem` (`S-1-5-18`) with `TokenSessionId`
//! bound to the resolved console session so a single worker can inject input across
//! elevated/UAC/firewall windows and follow `Default` <-> `Winlogon` desktop
//! transitions cleanly. The Named Pipe server uses a strict protected DACL
//! granting access only to `SYSTEM` (`SY`) and `Administrators` (`BA`). Outside
//! Session 0 (`ProcessIdToSessionId != 0`), callers fall back to `tokio::process::Command`.

#![cfg_attr(not(windows), allow(dead_code))]

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const ACTIVE_USER_DESKTOP: &str = r"winsta0\default";
pub const WINLOGON_DESKTOP: &str = r"winsta0\Winlogon";
pub const LOCAL_SYSTEM_SID: &str = "S-1-5-18";
pub const SYSTEM_PIPE_SECURITY_SDDL: &str = "D:P(A;;GA;;;SY)(A;;GA;;;BA)";
pub const WINDOWS_RD_FIREWALL_RULE_NAME: &str = "imcodes-remote-desktop-worker";
pub const WINDOWS_RD_FIREWALL_RULE_DESCRIPTION: &str = "IM.codes Remote Desktop Worker";
pub const WINDOWS_RD_FIREWALL_TIMEOUT: Duration = Duration::from_secs(8);
pub const WORKER_LOG_FILENAME: &str = "remote-desktop-worker.log";
pub const WORKER_LOG_MAX_BYTES: u64 = super::EDGE_DIAG_LOG_MAX_BYTES;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WtsSessionState {
    Active,
    Connected,
    Disconnected,
    Other(u32),
}

impl WtsSessionState {
    pub fn from_raw(raw: u32) -> Self {
        match raw {
            0 => Self::Active,
            1 => Self::Connected,
            4 => Self::Disconnected,
            other => Self::Other(other),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WtsSessionCandidate {
    pub session_id: u32,
    pub state: WtsSessionState,
    pub has_user_token: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConsoleSessionPlan {
    /// Interactive or console-attached session: launch `LocalSystem` on `winsta0\default`.
    InteractiveDefault { session_id: u32 },
    /// Disconnected single-user session: run `tscon <sid> /dest:console`, then launch on `winsta0\default`.
    ReconnectDisconnectedToDefault { session_id: u32 },
    /// No interactive or disconnected user session: launch on `winsta0\Winlogon` with `--secure-console`.
    SecureConsoleWinlogon { session_id: u32 },
}

impl ConsoleSessionPlan {
    pub fn session_id(self) -> u32 {
        match self {
            Self::InteractiveDefault { session_id }
            | Self::ReconnectDisconnectedToDefault { session_id }
            | Self::SecureConsoleWinlogon { session_id } => session_id,
        }
    }

    pub fn desktop(self) -> &'static str {
        match self {
            Self::InteractiveDefault { .. } | Self::ReconnectDisconnectedToDefault { .. } => {
                ACTIVE_USER_DESKTOP
            }
            Self::SecureConsoleWinlogon { .. } => WINLOGON_DESKTOP,
        }
    }

    pub fn secure_console(self) -> bool {
        matches!(self, Self::SecureConsoleWinlogon { .. })
    }

    pub fn requires_tscon_reconnect(self) -> bool {
        matches!(self, Self::ReconnectDisconnectedToDefault { .. })
    }
}

fn is_valid_session_id(sid: u32) -> bool {
    sid > 0 && sid != 0xFFFF_FFFF
}

/// Pure, cross-platform Windows console session planner matching
/// `src/node/windows-user-session.ts` (`TryInteractiveSessionId` ->
/// `TryDisconnectedUserSessionId` -> `WTSGetActiveConsoleSessionId` Winlogon fallback).
pub fn select_console_session_plan(
    sessions: &[WtsSessionCandidate],
    active_console_session_id: u32,
) -> Result<ConsoleSessionPlan, String> {
    let valid_console = is_valid_session_id(active_console_session_id);
    let mut active_candidate: Option<u32> = None;
    let mut active_ambiguous = false;
    let mut console_candidate: Option<u32> = None;

    for &s in sessions {
        if s.session_id == 0 || !s.has_user_token {
            continue;
        }
        if valid_console
            && s.session_id == active_console_session_id
            && s.state == WtsSessionState::Active
        {
            return Ok(ConsoleSessionPlan::InteractiveDefault {
                session_id: s.session_id,
            });
        }
        if s.state == WtsSessionState::Active {
            match active_candidate {
                Some(prev) if prev != s.session_id => active_ambiguous = true,
                None => active_candidate = Some(s.session_id),
                _ => {}
            }
        }
        if valid_console
            && s.session_id == active_console_session_id
            && matches!(
                s.state,
                WtsSessionState::Connected | WtsSessionState::Disconnected
            )
            && console_candidate.is_none()
        {
            console_candidate = Some(s.session_id);
        }
    }

    if active_ambiguous {
        return Err("ambiguous_active_user_sessions".to_string());
    }
    if let Some(sid) = active_candidate {
        return Ok(ConsoleSessionPlan::InteractiveDefault { session_id: sid });
    }
    if let Some(sid) = console_candidate {
        return Ok(ConsoleSessionPlan::InteractiveDefault { session_id: sid });
    }

    let mut disconnected_candidate: Option<u32> = None;
    for &s in sessions {
        if s.session_id == 0 || s.state != WtsSessionState::Disconnected || !s.has_user_token {
            continue;
        }
        if let Some(prev) = disconnected_candidate {
            if prev != s.session_id {
                return Err("ambiguous_disconnected_user_sessions".to_string());
            }
        } else {
            disconnected_candidate = Some(s.session_id);
        }
    }
    if let Some(sid) = disconnected_candidate {
        return Ok(ConsoleSessionPlan::ReconnectDisconnectedToDefault { session_id: sid });
    }

    if valid_console {
        return Ok(ConsoleSessionPlan::SecureConsoleWinlogon {
            session_id: active_console_session_id,
        });
    }

    Err("no_target_desktop_session".to_string())
}

/// Evaluates whether `caller_sid` is permitted to connect when the RD worker
/// runs as `LocalSystem` under `SYSTEM_PIPE_SECURITY_SDDL` (`SY` + `BA` only).
#[allow(dead_code)]
pub fn is_authorized_system_pipe_principal(caller_sid: &str) -> bool {
    caller_sid == LOCAL_SYSTEM_SID || caller_sid == "S-1-5-32-544"
}

pub fn worker_log_path(state_dir: &Path) -> PathBuf {
    state_dir.join("logs").join(WORKER_LOG_FILENAME)
}

/// Appends one bounded JSONL diagnostic event from the host daemon directly into
/// `<state_dir>\logs\remote-desktop-worker.log` without inheriting any cross-session
/// file handles into the child worker process.
pub fn append_worker_diagnostic_event(state_dir: &Path, event: &str, details: serde_json::Value) {
    let log_path = worker_log_path(state_dir);
    super::append_rotated_jsonl_event(&log_path, event, details);
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FirewallRuleSnapshot {
    pub name: String,
    pub display_name: String,
    pub description: String,
    pub program: Option<String>,
    pub direction_inbound: bool,
    pub action_allow: bool,
    pub enabled: bool,
    pub profile_any: bool,
    pub protocol_any: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FirewallPlan {
    pub remove_rule_names: Vec<String>,
    pub ensure_allow_rule: bool,
    pub allow_rule_name: String,
    pub blocking_admin_conflicts: Vec<String>,
}

pub fn normalize_windows_exe_path(path: &str) -> String {
    let trimmed = path.trim().trim_matches('"');
    let replaced = trimmed.replace('/', "\\");
    if replaced.len() > 3 && replaced.ends_with('\\') {
        replaced.trim_end_matches('\\').to_string()
    } else {
        replaced
    }
}

pub fn is_query_user_rule_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with("tcp query user{") || lower.starts_with("udp query user{")
}

pub fn is_imcodes_managed_rule_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower == WINDOWS_RD_FIREWALL_RULE_NAME {
        return true;
    }
    if let Some(suffix) = lower.strip_prefix("imcodes-remote-desktop-worker-") {
        return suffix.len() == 8 && suffix.bytes().all(|b| b.is_ascii_hexdigit());
    }
    false
}

fn fnv1a_32_hex(input: &str) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for b in input.to_ascii_lowercase().as_bytes() {
        hash ^= *b as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("{hash:08x}")
}

/// Path-scoped Windows Defender Firewall reconciliation planner:
/// - Never selects or removes rules whose `program` differs from `target_exe`
///   (even if `name` or `display_name` collides with `imcodes-remote-desktop-worker`).
/// - Removes only (a) Windows auto-generated `Query User` rules (`TCP/UDP Query User{...}`)
///   and (b) IM.codes' own stale/misconfigured managed rules matching `target_exe`.
/// - Preserves any custom non-`Query User` administrator deny rule matching `target_exe`
///   and records it in `blocking_admin_conflicts` without overriding it.
pub fn plan_windows_firewall_reconcile(
    rules: &[FirewallRuleSnapshot],
    target_exe: &str,
) -> FirewallPlan {
    let norm_target = normalize_windows_exe_path(target_exe);
    let mut remove_rule_names = Vec::new();
    let mut blocking_admin_conflicts = Vec::new();
    let mut has_valid_managed_allow = false;
    let mut other_exe_owns_base_name = false;

    for rule in rules {
        let same_exe = rule
            .program
            .as_deref()
            .map(|p| normalize_windows_exe_path(p).eq_ignore_ascii_case(&norm_target))
            .unwrap_or(false);

        if !same_exe {
            if rule.name.eq_ignore_ascii_case(WINDOWS_RD_FIREWALL_RULE_NAME) {
                other_exe_owns_base_name = true;
            }
            continue;
        }

        if is_query_user_rule_name(&rule.name) {
            remove_rule_names.push(rule.name.clone());
            continue;
        }

        let is_managed = is_imcodes_managed_rule_name(&rule.name)
            && (rule.action_allow || rule.description == WINDOWS_RD_FIREWALL_RULE_DESCRIPTION);
        if is_managed {
            let exact_allow = rule.direction_inbound
                && rule.action_allow
                && rule.enabled
                && rule.profile_any
                && rule.protocol_any;
            if exact_allow && !has_valid_managed_allow {
                has_valid_managed_allow = true;
            } else {
                remove_rule_names.push(rule.name.clone());
            }
            continue;
        }

        if !rule.action_allow && rule.direction_inbound && rule.enabled {
            let conflict_id = if !rule.name.is_empty() {
                rule.name.clone()
            } else {
                rule.display_name.clone()
            };
            blocking_admin_conflicts.push(conflict_id);
        }
    }

    let allow_rule_name = if other_exe_owns_base_name {
        format!(
            "{WINDOWS_RD_FIREWALL_RULE_NAME}-{}",
            fnv1a_32_hex(&norm_target)
        )
    } else {
        WINDOWS_RD_FIREWALL_RULE_NAME.to_string()
    };

    let ensure_allow_rule = !has_valid_managed_allow && blocking_admin_conflicts.is_empty();

    FirewallPlan {
        remove_rule_names,
        ensure_allow_rule,
        allow_rule_name,
        blocking_admin_conflicts,
    }
}

/// Static PowerShell script used by `ensure_windows_rd_firewall_allowed`.
/// Receives the target binary path via `IMCODES_FW_EXE` env var (no string interpolation).
/// Never removes rules by shared display name across different programs and preserves any
/// explicit non-`Query User` administrator deny rules while logging conflicts.
pub fn build_windows_firewall_ensure_script() -> &'static str {
    r#"$ErrorActionPreference = 'SilentlyContinue'
$exeRaw = $env:IMCODES_FW_EXE
if ([string]::IsNullOrWhiteSpace($exeRaw)) { exit 0 }
$exe = [System.IO.Path]::GetFullPath($exeRaw).Trim().Trim('"').TrimEnd('\')
$ruleName = 'imcodes-remote-desktop-worker'
$ruleDesc = 'IM.codes Remote Desktop Worker'

try {
  Get-CimInstance Win32_Process -Filter "Name='rundll32.exe'" | ForEach-Object {
    $cl = $_.CommandLine
    if ($cl -and ($cl -imatch 'FirewallControlPanel\.dll') -and ($cl -imatch 'imcodes-remote-desktop-worker')) {
      Stop-Process -Id $_.ProcessId -Force
    }
  }
} catch {}

try {
  Import-Module NetSecurity -ErrorAction Stop
  $filters = @(Get-NetFirewallApplicationFilter -ErrorAction Stop)
  $sameExeIds = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $otherExeOwnsBaseName = $false
  foreach ($f in $filters) {
    $p = $f.Program
    if (-not $p) { continue }
    $np = [System.Environment]::ExpandEnvironmentVariables($p).Trim().Trim('"')
    try { $np = [System.IO.Path]::GetFullPath($np).TrimEnd('\') } catch {}
    $id = [string]$f.InstanceID
    if ([string]::Equals($np, $exe, [System.StringComparison]::OrdinalIgnoreCase)) {
      [void]$sameExeIds.Add($id)
    } elseif ([string]::Equals($id, $ruleName, [System.StringComparison]::OrdinalIgnoreCase)) {
      $otherExeOwnsBaseName = $true
    }
  }

  $hasValidAllow = $false
  $hasAdminConflict = $false
  $removeIds = New-Object 'System.Collections.Generic.List[string]'

  foreach ($id in $sameExeIds) {
    $r = Get-NetFirewallRule -Name $id -ErrorAction SilentlyContinue
    if (-not $r) { continue }
    $isQueryUser = ($r.Name -imatch '^(TCP|UDP) Query User\{')
    $isManaged = ($r.Name -imatch '^imcodes-remote-desktop-worker(-[0-9a-f]{8})?$') -and ($r.Action -eq 'Allow' -or [string]::Equals($r.Description, $ruleDesc, [System.StringComparison]::Ordinal))
    if ($isQueryUser) {
      $removeIds.Add($r.Name)
    } elseif ($isManaged) {
      $pf = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $r -ErrorAction SilentlyContinue
      $protoAny = ($null -ne $pf -and [string]::Equals([string]$pf.Protocol, 'Any', [System.StringComparison]::OrdinalIgnoreCase))
      $profileStr = [string]$r.Profile
      $profileAny = ($profileStr -imatch 'Any') -or (($profileStr -imatch 'Domain') -and ($profileStr -imatch 'Private') -and ($profileStr -imatch 'Public'))
      $exact = ($r.Direction -eq 'Inbound') -and ($r.Action -eq 'Allow') -and ($r.Enabled -eq 'True') -and $profileAny -and $protoAny
      if ($exact -and (-not $hasValidAllow)) {
        $hasValidAllow = $true
      } else {
        $removeIds.Add($r.Name)
      }
    } elseif (($r.Action -eq 'Block') -and ($r.Direction -eq 'Inbound') -and ($r.Enabled -eq 'True')) {
      $hasAdminConflict = $true
      [Console]::Error.WriteLine(('IMCODES_FW_CONFLICT:' + $r.Name))
    }
  }

  foreach ($rid in $removeIds) {
    Remove-NetFirewallRule -Name $rid -ErrorAction SilentlyContinue
  }

  if ((-not $hasValidAllow) -and (-not $hasAdminConflict)) {
    $targetRuleName = if ($otherExeOwnsBaseName) {
      $sha = [System.Security.Cryptography.SHA256]::Create()
      $bytes = [System.Text.Encoding]::UTF8.GetBytes($exe.ToLowerInvariant())
      $hash = ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') }) -join ''
      $ruleName + '-' + $hash.Substring(0, 8)
    } else {
      $ruleName
    }
    New-NetFirewallRule -Name $targetRuleName -DisplayName $ruleName -Description $ruleDesc -Direction Inbound -Action Allow -Profile Any -Protocol Any -Program $exe -Enabled True -ErrorAction Stop | Out-Null
  }
} catch {
  [Console]::Error.WriteLine(('IMCODES_FW_ERROR:' + $_.Exception.Message))
}
exit 0"#
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RdFirewallEnsureState {
    InFlight,
    Verified,
}

pub(crate) struct RdFirewallEnsureCache {
    states: std::sync::Mutex<std::collections::HashMap<PathBuf, RdFirewallEnsureState>>,
}

impl RdFirewallEnsureCache {
    pub(crate) fn new() -> Self {
        Self {
            states: std::sync::Mutex::new(std::collections::HashMap::new()),
        }
    }

    pub(crate) fn begin<'a>(&'a self, worker_exe: &Path) -> Option<RdFirewallEnsureGuard<'a>> {
        if worker_exe.as_os_str().is_empty() {
            return None;
        }
        let key = worker_exe.to_path_buf();
        let mut guard = self.states.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(
            guard.get(&key),
            Some(RdFirewallEnsureState::InFlight | RdFirewallEnsureState::Verified)
        ) {
            return None;
        }
        guard.insert(key.clone(), RdFirewallEnsureState::InFlight);
        Some(RdFirewallEnsureGuard {
            cache: self,
            key,
            settled: false,
        })
    }

    #[cfg(test)]
    pub(crate) fn state(&self, worker_exe: &Path) -> Option<RdFirewallEnsureState> {
        let guard = self.states.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(worker_exe).copied()
    }
}

pub(crate) struct RdFirewallEnsureGuard<'a> {
    cache: &'a RdFirewallEnsureCache,
    key: PathBuf,
    settled: bool,
}

impl<'a> RdFirewallEnsureGuard<'a> {
    pub(crate) fn complete(mut self, succeeded: bool) {
        let mut guard = self.cache.states.lock().unwrap_or_else(|e| e.into_inner());
        if succeeded {
            guard.insert(self.key.clone(), RdFirewallEnsureState::Verified);
        } else {
            guard.remove(&self.key);
        }
        self.settled = true;
    }
}

impl Drop for RdFirewallEnsureGuard<'_> {
    fn drop(&mut self) {
        if !self.settled {
            let mut guard = self.cache.states.lock().unwrap_or_else(|e| e.into_inner());
            if matches!(guard.get(&self.key), Some(RdFirewallEnsureState::InFlight)) {
                guard.remove(&self.key);
            }
        }
    }
}

#[allow(dead_code)]
pub(crate) async fn ensure_windows_rd_firewall_allowed_with<F, Fut>(
    cache: &'static RdFirewallEnsureCache,
    worker_exe: &Path,
    runner: F,
) -> Option<tokio::task::JoinHandle<()>>
where
    F: FnOnce(PathBuf) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = bool> + Send + 'static,
{
    let guard = cache.begin(worker_exe)?;
    let exe = worker_exe.to_path_buf();
    Some(tokio::spawn(async move {
        let succeeded = runner(exe).await;
        guard.complete(succeeded);
    }))
}

#[cfg(windows)]
fn rd_firewall_ensure_cache() -> &'static RdFirewallEnsureCache {
    static CACHE: std::sync::OnceLock<RdFirewallEnsureCache> = std::sync::OnceLock::new();
    CACHE.get_or_init(RdFirewallEnsureCache::new)
}

#[cfg(windows)]
pub fn ensure_windows_rd_firewall_allowed_background(worker_exe: &Path) {
    let Some(guard) = rd_firewall_ensure_cache().begin(worker_exe) else {
        return;
    };
    let exe = worker_exe.to_path_buf();
    tokio::spawn(async move {
        let succeeded = ensure_windows_rd_firewall_allowed_impl(&exe).await;
        guard.complete(succeeded);
    });
}

#[cfg(windows)]
pub async fn ensure_windows_rd_firewall_allowed(worker_exe: &Path) {
    let _ = ensure_windows_rd_firewall_allowed_impl(worker_exe).await;
}

#[allow(dead_code)]
pub(crate) fn parse_windows_firewall_output_verified(success: bool, stderr: &str) -> bool {
    if !success {
        return false;
    }
    !stderr
        .lines()
        .map(str::trim)
        .any(|line| line.starts_with("IMCODES_FW_ERROR:") || line.starts_with("IMCODES_FW_CONFLICT:"))
}

#[cfg(windows)]
async fn ensure_windows_rd_firewall_allowed_impl(worker_exe: &Path) -> bool {
    if worker_exe.as_os_str().is_empty() {
        return false;
    }
    let ps_path = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    let exe_program = if ps_path.is_file() {
        ps_path
    } else {
        PathBuf::from("powershell.exe")
    };
    let mut cmd = tokio::process::Command::new(exe_program);
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        build_windows_firewall_ensure_script(),
    ])
    .env("IMCODES_FW_EXE", worker_exe.as_os_str())
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::null())
    .stderr(std::process::Stdio::piped())
    .kill_on_drop(true)
    .creation_flags(0x0800_0000);

    match tokio::time::timeout(WINDOWS_RD_FIREWALL_TIMEOUT, cmd.output()).await {
        Ok(Ok(out)) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            for line in stderr.lines().map(str::trim).filter(|l| !l.is_empty()) {
                if line.starts_with("IMCODES_FW_CONFLICT:") || line.starts_with("IMCODES_FW_ERROR:") {
                    eprintln!(
                        "[imcodes-edge][rd-firewall] {line} worker={}",
                        worker_exe.display()
                    );
                }
            }
            if !out.status.success() {
                eprintln!(
                    "[imcodes-edge][rd-firewall] non-fatal exit code={:?} worker={}",
                    out.status.code(),
                    worker_exe.display()
                );
            }
            parse_windows_firewall_output_verified(out.status.success(), &stderr)
        }
        Ok(Err(err)) => {
            eprintln!(
                "[imcodes-edge][rd-firewall] non-fatal spawn error={err} worker={}",
                worker_exe.display()
            );
            false
        }
        Err(_) => {
            eprintln!(
                "[imcodes-edge][rd-firewall] non-fatal timeout worker={}",
                worker_exe.display()
            );
            false
        }
    }
}

/// Validates that `user_sid` is a concrete Windows user account SID safe for SDDL
/// embedding and rejects wildcard/group/service SIDs (`S-1-1-0`, `S-1-5-11`,
/// `S-1-5-4`, `S-1-5-18`, `S-1-5-19`, `S-1-5-20`, `S-1-5-32-*`) as well as
/// malformed/injection strings.
pub fn validate_user_sid_for_sddl(user_sid: &str) -> Result<&str, String> {
    if !user_sid.starts_with("S-1-") {
        return Err("invalid_user_sid_prefix".to_string());
    }
    let rest = &user_sid["S-1-".len()..];
    if rest.is_empty() {
        return Err("invalid_user_sid_empty".to_string());
    }
    let parts: Vec<&str> = rest.split('-').collect();
    if parts
        .iter()
        .any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()))
    {
        return Err("invalid_user_sid_characters".to_string());
    }
    if parts.len() < 4 || parts[0] == "32" {
        return Err("disallowed_non_user_sid".to_string());
    }
    if user_sid == "S-1-5-11"
        || user_sid == "S-1-1-0"
        || user_sid == "S-1-5-4"
        || user_sid == "S-1-5-18"
        || user_sid == "S-1-5-19"
        || user_sid == "S-1-5-20"
        || user_sid.starts_with("S-1-5-32-")
    {
        return Err("disallowed_broad_or_service_sid".to_string());
    }
    Ok(user_sid)
}

/// Builds a protected Named Pipe DACL (`D:P`) granting Full access to SYSTEM (`SY`)
/// and Builtin Administrators (`BA`) and Read+Write (`GRGW`) strictly to the resolved
/// active interactive user SID (`user_sid`). Never grants access to `*S-1-5-11` or `WD`.
pub fn build_pipe_security_sddl(user_sid: &str) -> Result<String, String> {
    let valid_sid = validate_user_sid_for_sddl(user_sid)?;
    Ok(format!(
        "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;{valid_sid})"
    ))
}

/// Builds a protected file DACL (`D:P`) granting Full access to SYSTEM (`SY`),
/// Builtin Administrators (`BA`), and strictly the current process user SID
/// (when not already `LOCAL_SYSTEM_SID`). Blocks inherited parent ACLs from creation.
pub fn build_restricted_file_security_sddl(user_sid: &str) -> Result<String, String> {
    if user_sid == LOCAL_SYSTEM_SID {
        return Ok(SYSTEM_PIPE_SECURITY_SDDL.to_string());
    }
    let valid_sid = validate_user_sid_for_sddl(user_sid)?;
    Ok(format!("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{valid_sid})"))
}

/// Evaluates whether `candidate_sid` is authorized to connect to a pipe protected for
/// `expected_user_sid` (used by isolated fixture tests and pre-handshake checks).
#[allow(dead_code)]
pub fn is_authorized_pipe_principal(expected_user_sid: &str, candidate_sid: &str) -> bool {
    validate_user_sid_for_sddl(expected_user_sid).is_ok()
        && validate_user_sid_for_sddl(candidate_sid).is_ok()
        && expected_user_sid == candidate_sid
}

/// Quotes one argument according to Windows `CommandLineToArgvW` rules.
pub fn quote_windows_arg(arg: &str) -> String {
    let needs_quotes =
        arg.is_empty() || arg.bytes().any(|b| b == b' ' || b == b'\t' || b == b'"');
    if !needs_quotes {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

pub const CU_SESSION_PROXY_FLAG: &str = "--cu-session-proxy";
pub const CU_SESSION_NONCE_ENV: &str = "IMCODES_CU_SESSION_NONCE";

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CuSessionProxySpec {
    pub nonce: String,
    pub executable: String,
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_args_suffix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_dir: Option<String>,
    #[serde(default)]
    pub extra_env: Vec<(String, String)>,
    pub hidden: bool,
    pub stdout_pipe: String,
    pub stderr_pipe: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stdin_pipe: Option<String>,
}

pub async fn write_cu_proxy_spec<W: tokio::io::AsyncWrite + Unpin>(
    writer: &mut W,
    spec: &CuSessionProxySpec,
    deadline: std::time::Instant,
) -> Result<(), String> {
    use tokio::io::AsyncWriteExt;
    if std::time::Instant::now() >= deadline {
        return Err("active_user_session_pipe_write_timeout".to_string());
    }
    let mut spec_line =
        serde_json::to_string(spec).map_err(|e| format!("cu_proxy_spec_serialize:{e}"))?;
    spec_line.push('\n');
    let write_fut = async {
        writer.write_all(spec_line.as_bytes()).await?;
        writer.flush().await
    };
    tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), write_fut)
        .await
        .map_err(|_| "active_user_session_pipe_write_timeout".to_string())?
        .map_err(|e| format!("active_user_session_pipe_write_failed:{e}"))
}

pub async fn read_cu_proxy_ctl_ready<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    deadline: std::time::Instant,
) -> Result<(), String> {
    use tokio::io::AsyncBufReadExt;
    if std::time::Instant::now() >= deadline {
        return Err("active_user_session_ready_timeout".to_string());
    }
    let mut ack_line = String::new();
    let read_res = tokio::time::timeout_at(
        tokio::time::Instant::from_std(deadline),
        reader.read_line(&mut ack_line),
    )
    .await
    .map_err(|_| "active_user_session_ready_timeout".to_string())?
    .map_err(|e| format!("active_user_session_ready_failed:{e}"))?;
    if read_res == 0 {
        return Err("active_user_session_proxy_exited_early".to_string());
    }
    let ack: serde_json::Value = serde_json::from_str(ack_line.trim())
        .map_err(|_| "active_user_session_bad_ready_ack".to_string())?;
    if ack.get("ready").and_then(|v| v.as_bool()) != Some(true) {
        let err = ack
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("active_user_session_spawn_failed");
        return Err(err.to_string());
    }
    Ok(())
}

pub async fn read_cu_proxy_exit_frame<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    deadline: std::time::Instant,
) -> Result<i32, (String, bool)> {
    use tokio::io::AsyncBufReadExt;
    if std::time::Instant::now() >= deadline {
        return Err(("shell_session1_timeout".to_string(), true));
    }
    let mut exit_line = String::new();
    let read_res = tokio::time::timeout_at(
        tokio::time::Instant::from_std(deadline),
        reader.read_line(&mut exit_line),
    )
    .await
    .map_err(|_| ("shell_session1_timeout".to_string(), true))?
    .map_err(|e| (format!("active_user_session_exit_read_failed:{e}"), false))?;
    if read_res == 0 {
        return Err(("active_user_session_proxy_exited_early".to_string(), false));
    }
    let val: serde_json::Value = serde_json::from_str(exit_line.trim())
        .map_err(|_| ("active_user_session_bad_exit_frame".to_string(), false))?;
    if let Some(code) = val.get("exitCode").and_then(|c| c.as_i64()) {
        return Ok(code as i32);
    }
    if let Some(err) = val
        .get("error")
        .and_then(|e| e.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Err((err.to_string(), false));
    }
    Err(("active_user_session_missing_exit_code".to_string(), false))
}

pub fn build_windows_command_line(executable: &Path, args: &[String]) -> String {
    let mut parts = Vec::with_capacity(1 + args.len());
    parts.push(quote_windows_arg(&executable.to_string_lossy()));
    for arg in args {
        parts.push(quote_windows_arg(arg));
    }
    parts.join(" ")
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn normalize_windows_cmp_path(path: &Path) -> String {
    let s = path.to_string_lossy();
    let stripped = s.strip_prefix(r"\\?\").unwrap_or(&s);
    stripped.replace('/', "\\").to_ascii_lowercase()
}

/// Only an exact normalized path match against `expected_exe_path` qualifies as the target sidecar binary
/// (never a directory prefix or sibling executable in the same directory).
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn is_exact_sidecar_image_path(candidate_image_path: &str, expected_exe_path: &Path) -> bool {
    let expected = normalize_windows_cmp_path(expected_exe_path);
    if expected.is_empty() {
        return false;
    }
    normalize_windows_cmp_path(Path::new(candidate_image_path)) == expected
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) trait VerifiedHostProcess {
    fn is_still_running(&self) -> bool;
    fn terminate_and_wait(&self) -> bool;
}

/// Stops only pre-verified process handles (where the image path was checked on the same open process handle).
/// Once graceful `--quit` runs, handles whose process instance already exited return `is_still_running() == false`
/// and are never terminated even if their numeric PID was reused by the OS.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn stop_verified_host_processes_with<P, FOpen, FQuit, FSleep>(
    mut open_verified: FOpen,
    mut try_graceful_quit: FQuit,
    mut sleep_step: FSleep,
    quit_poll_steps: usize,
    quit_poll_interval: std::time::Duration,
) -> usize
where
    P: VerifiedHostProcess,
    FOpen: FnMut() -> Vec<P>,
    FQuit: FnMut() -> bool,
    FSleep: FnMut(std::time::Duration),
{
    let handles = open_verified();
    if handles.is_empty() {
        return 0;
    }
    if try_graceful_quit() {
        for _ in 0..quit_poll_steps {
            if !handles.iter().any(VerifiedHostProcess::is_still_running) {
                return 0;
            }
            sleep_step(quit_poll_interval);
        }
    }
    let mut terminated = 0usize;
    for proc_handle in handles {
        if proc_handle.is_still_running() && proc_handle.terminate_and_wait() {
            terminated += 1;
        }
    }
    terminated
}

pub fn build_worker_command_line(
    worker_exe: &Path,
    pipe_path: &str,
    nonce: &str,
    secure_console: bool,
) -> String {
    let exe_str = worker_exe.to_string_lossy();
    if secure_console {
        format!(
            "{} --pipe {} --nonce {} --secure-console",
            quote_windows_arg(&exe_str),
            quote_windows_arg(pipe_path),
            quote_windows_arg(nonce),
        )
    } else {
        format!(
            "{} --pipe {} --nonce {}",
            quote_windows_arg(&exe_str),
            quote_windows_arg(pipe_path),
            quote_windows_arg(nonce),
        )
    }
}

#[cfg(windows)]
mod win32 {
    use super::{
        build_pipe_security_sddl, build_windows_command_line, build_worker_command_line,
        select_console_session_plan, validate_user_sid_for_sddl,
        ConsoleSessionPlan, CuSessionProxySpec, WtsSessionCandidate, WtsSessionState,
        CU_SESSION_NONCE_ENV, CU_SESSION_PROXY_FLAG, LOCAL_SYSTEM_SID, SYSTEM_PIPE_SECURITY_SDDL,
    };
    use std::ffi::c_void;
    use std::io::{self, BufRead, Write};
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::ptr;
    use std::sync::Arc;
    use std::time::{Duration, Instant};
    use tokio::io::BufReader as AsyncBufReader;
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
    use uuid::Uuid;

    type BOOL = i32;
    type DWORD = u32;
    type WORD = u16;
    type HANDLE = *mut c_void;
    type LPVOID = *mut c_void;
    type HLOCAL = *mut c_void;
    type LPWSTR = *mut u16;
    type LPCWSTR = *const u16;
    type PVOID = *mut c_void;

    const TOKEN_ALL_ACCESS: DWORD = 0x000F_01FF;
    const TOKEN_QUERY: DWORD = 0x0008;
    const SECURITY_IMPERSONATION: i32 = 2;
    const TOKEN_PRIMARY: i32 = 1;
    const TOKEN_USER_CLASS: i32 = 1;
    const TOKEN_SESSION_ID_CLASS: i32 = 12;
    const CREATE_UNICODE_ENVIRONMENT: DWORD = 0x0000_0400;
    const CREATE_SUSPENDED: DWORD = 0x0000_0004;
    const CREATE_NO_WINDOW: DWORD = 0x0800_0000;
    const EXTENDED_STARTUPINFO_PRESENT: DWORD = 0x0008_0000;
    const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
    const STARTF_USESHOWWINDOW: DWORD = 0x0000_0001;
    const STARTF_USESTDHANDLES: DWORD = 0x0000_0100;
    const SW_HIDE: WORD = 0;
    const SW_SHOWNORMAL: WORD = 1;
    const INFINITE: DWORD = 0xFFFF_FFFF;
    const WAIT_OBJECT_0_CODE: DWORD = 0;
    const WAIT_TIMEOUT: DWORD = 0x0000_0102;
    const SDDL_REVISION_1: DWORD = 1;
    const WTS_CURRENT_SERVER_HANDLE: HANDLE = ptr::null_mut();
    const WTS_SESSION_INFO_EX_CLASS: i32 = 25;
    const WTS_SESSIONSTATE_LOCK: i32 = 0;
    const WTS_SESSIONSTATE_UNLOCK: i32 = 1;
    const GENERIC_READ: DWORD = 0x8000_0000;
    const GENERIC_WRITE: DWORD = 0x4000_0000;
    const FILE_SHARE_READ: DWORD = 0x0000_0001;
    const FILE_SHARE_WRITE: DWORD = 0x0000_0002;
    const OPEN_EXISTING: DWORD = 3;
    const CREATE_NEW: DWORD = 1;
    const FILE_ATTRIBUTE_NORMAL: DWORD = 0x0000_0080;
    const TH32CS_SNAPPROCESS: DWORD = 0x0000_0002;
    const SYNCHRONIZE: DWORD = 0x0010_0000;
    const PROCESS_TERMINATE: DWORD = 0x0001;
    const PROCESS_QUERY_LIMITED_INFORMATION: DWORD = 0x1000;
    const INVALID_HANDLE_VALUE: HANDLE = (-1isize) as HANDLE;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: DWORD = 0x0000_2000;
    #[cfg(test)]
    const CU_SESSION_PROXY_TEST_PIPE_ENV: &str = "IMCODES_CU_SESSION_PROXY_TEST_PIPE";

    #[repr(C)]
    #[allow(non_snake_case)]
    struct WTS_SESSION_INFOW {
        SessionId: DWORD,
        pWinStationName: LPWSTR,
        State: u32,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct WTSINFOEX_LEVEL1_W {
        SessionId: DWORD,
        SessionState: i32,
        SessionFlags: i32,
        WinStationName: [u16; 33],
        UserName: [u16; 21],
        DomainName: [u16; 18],
        LogonTime: i64,
        ConnectTime: i64,
        DisconnectTime: i64,
        LastInputTime: i64,
        CurrentTime: i64,
        IncomingBytes: DWORD,
        OutgoingBytes: DWORD,
        IncomingFrames: DWORD,
        OutgoingFrames: DWORD,
        IncomingCompressedBytes: DWORD,
        OutgoingCompressedBytes: DWORD,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct WTSINFOEXW {
        Level: DWORD,
        Data: WTSINFOEX_LEVEL1_W,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct SECURITY_ATTRIBUTES {
        nLength: DWORD,
        lpSecurityDescriptor: LPVOID,
        bInheritHandle: BOOL,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct STARTUPINFOW {
        cb: DWORD,
        lpReserved: LPWSTR,
        lpDesktop: LPWSTR,
        lpTitle: LPWSTR,
        dwX: DWORD,
        dwY: DWORD,
        dwXSize: DWORD,
        dwYSize: DWORD,
        dwXCountChars: DWORD,
        dwYCountChars: DWORD,
        dwFillAttribute: DWORD,
        dwFlags: DWORD,
        wShowWindow: WORD,
        cbReserved2: WORD,
        lpReserved2: *mut u8,
        hStdInput: HANDLE,
        hStdOutput: HANDLE,
        hStdError: HANDLE,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct STARTUPINFOEXW {
        StartupInfo: STARTUPINFOW,
        lpAttributeList: LPVOID,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct PROCESS_INFORMATION {
        hProcess: HANDLE,
        hThread: HANDLE,
        dwProcessId: DWORD,
        dwThreadId: DWORD,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        PerProcessUserTimeLimit: i64,
        PerJobUserTimeLimit: i64,
        LimitFlags: DWORD,
        MinimumWorkingSetSize: usize,
        MaximumWorkingSetSize: usize,
        ActiveProcessLimit: DWORD,
        Affinity: usize,
        PriorityClass: DWORD,
        SchedulingClass: DWORD,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct IO_COUNTERS {
        ReadOperationCount: u64,
        WriteOperationCount: u64,
        OtherOperationCount: u64,
        ReadTransferCount: u64,
        WriteTransferCount: u64,
        OtherTransferCount: u64,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION,
        IoInfo: IO_COUNTERS,
        ProcessMemoryLimit: usize,
        JobMemoryLimit: usize,
        PeakProcessMemoryUsed: usize,
        PeakJobMemoryUsed: usize,
    }

    #[repr(C)]
    #[allow(non_snake_case)]
    struct PROCESSENTRY32W {
        dwSize: DWORD,
        cntUsage: DWORD,
        th32ProcessID: DWORD,
        th32DefaultHeapID: usize,
        th32ModuleID: DWORD,
        cntThreads: DWORD,
        th32ParentProcessID: DWORD,
        pcPriClassBase: i32,
        dwFlags: DWORD,
        szExeFile: [u16; 260],
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> HANDLE;
        fn GetCurrentProcessId() -> DWORD;
        fn GetProcessId(Process: HANDLE) -> DWORD;
        fn CloseHandle(hObject: HANDLE) -> BOOL;
        fn LocalFree(hMem: HLOCAL) -> HLOCAL;
        fn ProcessIdToSessionId(dwProcessId: DWORD, pSessionId: *mut DWORD) -> BOOL;
        fn WTSGetActiveConsoleSessionId() -> DWORD;
        fn WaitForSingleObject(hHandle: HANDLE, dwMilliseconds: DWORD) -> DWORD;
        fn TerminateProcess(hProcess: HANDLE, uExitCode: u32) -> BOOL;
        fn GetExitCodeProcess(hProcess: HANDLE, lpExitCode: *mut DWORD) -> BOOL;
        // Matches Win32 CreateFileW ABI; external_mcp.rs passes *const c_void (always null).
        #[allow(clashing_extern_declarations)]
        fn CreateFileW(
            lpFileName: LPCWSTR,
            dwDesiredAccess: DWORD,
            dwShareMode: DWORD,
            lpSecurityAttributes: *const SECURITY_ATTRIBUTES,
            dwCreationDisposition: DWORD,
            dwFlagsAndAttributes: DWORD,
            hTemplateFile: HANDLE,
        ) -> HANDLE;
        fn GetNamedPipeClientProcessId(Pipe: HANDLE, ClientProcessId: *mut DWORD) -> BOOL;
        fn PeekNamedPipe(
            hNamedPipe: HANDLE,
            lpBuffer: LPVOID,
            nBufferSize: DWORD,
            lpBytesRead: *mut DWORD,
            lpTotalBytesAvail: *mut DWORD,
            lpBytesLeftThisMessage: *mut DWORD,
        ) -> BOOL;
        fn CreateJobObjectW(lpJobAttributes: *const SECURITY_ATTRIBUTES, lpName: LPCWSTR) -> HANDLE;
        fn SetInformationJobObject(
            hJob: HANDLE,
            JobObjectInformationClass: i32,
            lpJobObjectInfo: *const c_void,
            cbJobObjectInfoLength: DWORD,
        ) -> BOOL;
        fn AssignProcessToJobObject(hJob: HANDLE, hProcess: HANDLE) -> BOOL;
        fn TerminateJobObject(hJob: HANDLE, uExitCode: u32) -> BOOL;
        fn ResumeThread(hThread: HANDLE) -> DWORD;
        fn InitializeProcThreadAttributeList(
            lp_attribute_list: *mut c_void,
            dw_attribute_count: DWORD,
            dw_flags: DWORD,
            lp_size: *mut usize,
        ) -> BOOL;
        fn UpdateProcThreadAttribute(
            lp_attribute_list: *mut c_void,
            dw_flags: DWORD,
            attribute: usize,
            lp_value: *const c_void,
            cb_size: usize,
            lp_previous_value: *mut c_void,
            lp_return_size: *mut usize,
        ) -> BOOL;
        fn DeleteProcThreadAttributeList(lp_attribute_list: *mut c_void);
        fn OpenProcess(
            dwDesiredAccess: DWORD,
            bInheritHandle: BOOL,
            dwProcessId: DWORD,
        ) -> HANDLE;
        fn CreateToolhelp32Snapshot(dwFlags: DWORD, th32ProcessID: DWORD) -> HANDLE;
        fn Process32FirstW(hSnapshot: HANDLE, lppe: *mut PROCESSENTRY32W) -> BOOL;
        fn Process32NextW(hSnapshot: HANDLE, lppe: *mut PROCESSENTRY32W) -> BOOL;
        fn QueryFullProcessImageNameW(
            hProcess: HANDLE,
            dwFlags: DWORD,
            lpExeName: LPWSTR,
            lpdwSize: *mut DWORD,
        ) -> BOOL;
        fn CreateProcessW(
            lpApplicationName: LPCWSTR,
            lpCommandLine: LPWSTR,
            lpProcessAttributes: *const c_void,
            lpThreadAttributes: *const c_void,
            bInheritHandles: BOOL,
            dwCreationFlags: DWORD,
            lpEnvironment: LPVOID,
            lpCurrentDirectory: LPCWSTR,
            lpStartupInfo: *mut STARTUPINFOW,
            lpProcessInformation: *mut PROCESS_INFORMATION,
        ) -> BOOL;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(
            ProcessHandle: HANDLE,
            DesiredAccess: DWORD,
            TokenHandle: *mut HANDLE,
        ) -> BOOL;
        fn DuplicateTokenEx(
            hExistingToken: HANDLE,
            dwDesiredAccess: DWORD,
            lpTokenAttributes: *const c_void,
            ImpersonationLevel: i32,
            TokenType: i32,
            phNewToken: *mut HANDLE,
        ) -> BOOL;
        fn GetTokenInformation(
            TokenHandle: HANDLE,
            TokenInformationClass: i32,
            TokenInformation: LPVOID,
            TokenInformationLength: DWORD,
            ReturnLength: *mut DWORD,
        ) -> BOOL;
        fn SetTokenInformation(
            TokenHandle: HANDLE,
            TokenInformationClass: i32,
            TokenInformation: *const c_void,
            TokenInformationLength: DWORD,
        ) -> BOOL;
        fn ConvertSidToStringSidW(Sid: *const c_void, StringSid: *mut LPWSTR) -> BOOL;
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            StringSecurityDescriptor: LPCWSTR,
            StringSDRevision: DWORD,
            SecurityDescriptor: *mut LPVOID,
            SecurityDescriptorSize: *mut DWORD,
        ) -> BOOL;
        fn CreateProcessAsUserW(
            hToken: HANDLE,
            lpApplicationName: LPCWSTR,
            lpCommandLine: LPWSTR,
            lpProcessAttributes: *const c_void,
            lpThreadAttributes: *const c_void,
            bInheritHandles: BOOL,
            dwCreationFlags: DWORD,
            lpEnvironment: LPVOID,
            lpCurrentDirectory: LPCWSTR,
            lpStartupInfo: *mut STARTUPINFOW,
            lpProcessInformation: *mut PROCESS_INFORMATION,
        ) -> BOOL;
    }

    #[link(name = "wtsapi32")]
    extern "system" {
        fn WTSEnumerateSessionsW(
            hServer: HANDLE,
            Reserved: DWORD,
            Version: DWORD,
            ppSessionInfo: *mut *mut WTS_SESSION_INFOW,
            pCount: *mut DWORD,
        ) -> BOOL;
        fn WTSFreeMemory(pMemory: PVOID);
        fn WTSQueryUserToken(SessionId: DWORD, phToken: *mut HANDLE) -> BOOL;
        fn WTSQuerySessionInformationW(
            hServer: HANDLE,
            SessionId: DWORD,
            WTSInfoClass: i32,
            ppBuffer: *mut LPWSTR,
            pBytesReturned: *mut DWORD,
        ) -> BOOL;
    }

    #[link(name = "userenv")]
    extern "system" {
        fn CreateEnvironmentBlock(
            lpEnvironment: *mut LPVOID,
            hToken: HANDLE,
            bInherit: BOOL,
        ) -> BOOL;
        fn DestroyEnvironmentBlock(lpEnvironment: LPVOID) -> BOOL;
    }

    /// RAII wrapper around a Win32 `HANDLE` stored as `usize` so handles can safely
    /// cross async / `spawn_blocking` boundaries and always close on drop.
    pub struct OwnedHandle(usize);

    impl OwnedHandle {
        fn from_raw(handle: HANDLE) -> Option<Self> {
            if handle.is_null() {
                None
            } else {
                Some(Self(handle as usize))
            }
        }

        fn as_raw(&self) -> HANDLE {
            self.0 as HANDLE
        }

        pub fn terminate(&self) {
            if self.0 != 0 {
                unsafe {
                    let _ = TerminateProcess(self.as_raw(), 1);
                }
            }
        }

        pub fn try_wait_exit(&self) -> Option<i32> {
            self.wait_exit_timeout(0)
        }

        pub fn wait_exit(&self) -> Option<i32> {
            self.wait_exit_timeout(INFINITE)
        }

        pub fn wait_exit_timeout(&self, timeout_ms: u32) -> Option<i32> {
            if self.0 == 0 {
                return Some(1);
            }
            let rc = unsafe { WaitForSingleObject(self.as_raw(), timeout_ms) };
            if rc != 0 {
                return None;
            }
            let mut code: DWORD = 1;
            let got = unsafe { GetExitCodeProcess(self.as_raw(), &mut code) };
            if got != 0 {
                Some(code as i32)
            } else {
                Some(1)
            }
        }

        pub fn pid(&self) -> Option<u32> {
            if self.0 == 0 {
                return None;
            }
            let id = unsafe { GetProcessId(self.as_raw()) };
            (id != 0).then_some(id)
        }
    }

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if self.0 != 0 {
                unsafe {
                    let _ = CloseHandle(self.0 as HANDLE);
                }
            }
        }
    }

    struct LocalAllocGuard(HLOCAL);

    impl Drop for LocalAllocGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = LocalFree(self.0);
                }
            }
        }
    }

    struct WtsMemoryGuard(PVOID);

    impl Drop for WtsMemoryGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    WTSFreeMemory(self.0);
                }
            }
        }
    }

    struct EnvBlockGuard(LPVOID);

    impl Drop for EnvBlockGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = DestroyEnvironmentBlock(self.0);
                }
            }
        }
    }

    #[derive(Clone)]
    pub struct SystemSessionWorkerProcess {
        process_handle: Arc<OwnedHandle>,
        pid: u32,
    }

    impl SystemSessionWorkerProcess {
        pub fn pid(&self) -> u32 {
            self.pid
        }

        pub fn wait_exit(&self) {
            unsafe {
                let _ = WaitForSingleObject(self.process_handle.as_raw(), INFINITE);
            }
        }

        pub fn terminate(&self) {
            unsafe {
                let _ = TerminateProcess(self.process_handle.as_raw(), 1);
            }
        }

        pub fn wait_exit_timeout(&self, timeout_ms: u32) -> Result<Option<i32>, String> {
            let wait = unsafe { WaitForSingleObject(self.process_handle.as_raw(), timeout_ms) };
            if wait == WAIT_OBJECT_0_CODE {
                let mut code: DWORD = 1;
                let ok = unsafe { GetExitCodeProcess(self.process_handle.as_raw(), &mut code) };
                if ok == 0 {
                    return Err(format!(
                        "get_exit_code_failed:{}",
                        io::Error::last_os_error()
                    ));
                }
                Ok(Some(code as i32))
            } else if wait == WAIT_TIMEOUT {
                Ok(None)
            } else {
                Err(format!(
                    "wait_worker_failed:{}",
                    io::Error::last_os_error()
                ))
            }
        }
    }

    /// Resolved console-session `LocalSystem` primary token (`TokenSessionId` set)
    /// ready to protect the Named Pipe (`SY` + `BA`) and spawn
    /// `imcodes-remote-desktop-worker.exe` on `winsta0\default` or `winsta0\Winlogon`.
    pub struct PreparedSystemSessionLaunch {
        primary_token: OwnedHandle,
        plan: ConsoleSessionPlan,
    }

    impl PreparedSystemSessionLaunch {
        pub fn plan(&self) -> ConsoleSessionPlan {
            self.plan
        }

        pub fn create_secured_named_pipe(&self, pipe_path: &str) -> Result<NamedPipeServer, String> {
            let sddl_wide = to_wide_null(SYSTEM_PIPE_SECURITY_SDDL);
            let mut sd_ptr: LPVOID = ptr::null_mut();
            let ok = unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl_wide.as_ptr(),
                    SDDL_REVISION_1,
                    &mut sd_ptr,
                    ptr::null_mut(),
                )
            };
            if ok == 0 || sd_ptr.is_null() {
                return Err(format!(
                    "pipe_security_descriptor_failed:{}",
                    io::Error::last_os_error()
                ));
            }
            let _sd_guard = LocalAllocGuard(sd_ptr);
            let mut sa = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as DWORD,
                lpSecurityDescriptor: sd_ptr,
                bInheritHandle: 0,
            };
            unsafe {
                ServerOptions::new()
                    .first_pipe_instance(true)
                    .reject_remote_clients(true)
                    .create_with_security_attributes_raw(
                        pipe_path,
                        (&mut sa as *mut SECURITY_ATTRIBUTES).cast::<c_void>(),
                    )
            }
            .map_err(|e| format!("named_pipe_create:{e}"))
        }

        /// Spawns the console-session worker using `CreateProcessAsUserW` with
        /// `bInheritHandles = 0` (`FALSE`) as required by Windows across WTS sessions.
        pub fn spawn_worker(
            self,
            worker_exe: &Path,
            pipe_path: &str,
            nonce: &str,
        ) -> Result<SystemSessionWorkerProcess, String> {
            let cmd_str =
                build_worker_command_line(worker_exe, pipe_path, nonce, self.plan.secure_console());
            self.spawn_command_line(worker_exe, &cmd_str)
        }

        pub fn spawn_unlock_flag(
            self,
            worker_exe: &Path,
            flag: &str,
        ) -> Result<SystemSessionWorkerProcess, String> {
            let cmd_str = build_windows_command_line(worker_exe, &[flag.to_string()]);
            self.spawn_command_line(worker_exe, &cmd_str)
        }

        fn spawn_command_line(
            self,
            worker_exe: &Path,
            cmd_str: &str,
        ) -> Result<SystemSessionWorkerProcess, String> {
            let mut raw_env: LPVOID = ptr::null_mut();
            let env_ok =
                unsafe { CreateEnvironmentBlock(&mut raw_env, self.primary_token.as_raw(), 0) };
            let env_guard = if env_ok != 0 && !raw_env.is_null() {
                EnvBlockGuard(raw_env)
            } else {
                EnvBlockGuard(ptr::null_mut())
            };

            let mut desktop_wide = to_wide_null(self.plan.desktop());
            let app_wide: Vec<u16> = worker_exe
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            // CreateProcessAsUserW requires mutable UTF-16 lpCommandLine.
            let mut cmd_wide = to_wide_null(cmd_str);

            let mut si = STARTUPINFOW {
                cb: std::mem::size_of::<STARTUPINFOW>() as DWORD,
                lpReserved: ptr::null_mut(),
                lpDesktop: desktop_wide.as_mut_ptr(),
                lpTitle: ptr::null_mut(),
                dwX: 0,
                dwY: 0,
                dwXSize: 0,
                dwYSize: 0,
                dwXCountChars: 0,
                dwYCountChars: 0,
                dwFillAttribute: 0,
                dwFlags: STARTF_USESHOWWINDOW,
                wShowWindow: SW_HIDE,
                cbReserved2: 0,
                lpReserved2: ptr::null_mut(),
                hStdInput: ptr::null_mut(),
                hStdOutput: ptr::null_mut(),
                hStdError: ptr::null_mut(),
            };

            let mut creation_flags = crate::remote_desktop::WINDOWS_RD_WORKER_CREATION_FLAGS;
            if !env_guard.0.is_null() {
                creation_flags |= CREATE_UNICODE_ENVIRONMENT;
            }

            let mut pi = PROCESS_INFORMATION {
                hProcess: ptr::null_mut(),
                hThread: ptr::null_mut(),
                dwProcessId: 0,
                dwThreadId: 0,
            };

            // Microsoft CreateProcessAsUserW docs require bInheritHandles == FALSE across sessions.
            let ok = unsafe {
                CreateProcessAsUserW(
                    self.primary_token.as_raw(),
                    app_wide.as_ptr(),
                    cmd_wide.as_mut_ptr(),
                    ptr::null(),
                    ptr::null(),
                    0,
                    creation_flags,
                    env_guard.0,
                    ptr::null(),
                    &mut si,
                    &mut pi,
                )
            };
            if ok == 0 {
                return Err(format!(
                    "create_process_as_user_failed:{}",
                    io::Error::last_os_error()
                ));
            }

            let _thread_guard = OwnedHandle::from_raw(pi.hThread);
            let process_guard = OwnedHandle::from_raw(pi.hProcess)
                .ok_or_else(|| "create_process_as_user_null_process_handle".to_string())?;

            Ok(SystemSessionWorkerProcess {
                process_handle: Arc::new(process_guard),
                pid: pi.dwProcessId,
            })
        }
    }

    pub(crate) unsafe fn create_process_as_user_raw(
        h_token: HANDLE,
        lp_application_name: *const u16,
        lp_command_line: *mut u16,
        b_inherit_handles: BOOL,
        dw_creation_flags: DWORD,
        lp_environment: *const c_void,
        lp_current_directory: *const u16,
        lp_startup_info: *mut c_void,
    ) -> Result<(HANDLE, HANDLE, DWORD), io::Error> {
        let mut pi = PROCESS_INFORMATION {
            hProcess: ptr::null_mut(),
            hThread: ptr::null_mut(),
            dwProcessId: 0,
            dwThreadId: 0,
        };
        if CreateProcessAsUserW(
            h_token,
            lp_application_name,
            lp_command_line,
            ptr::null(),
            ptr::null(),
            b_inherit_handles,
            dw_creation_flags,
            lp_environment as LPVOID,
            lp_current_directory,
            lp_startup_info.cast::<STARTUPINFOW>(),
            &mut pi,
        ) == 0
        {
            Err(io::Error::last_os_error())
        } else {
            Ok((pi.hProcess, pi.hThread, pi.dwProcessId))
        }
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub(crate) fn current_process_session_id() -> Result<u32, String> {
        let mut sid: DWORD = 0;
        let ok = unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut sid) };
        if ok == 0 {
            return Err(format!(
                "process_id_to_session_id_failed:{}",
                io::Error::last_os_error()
            ));
        }
        Ok(sid)
    }

    fn has_user_token(session_id: u32) -> bool {
        let mut token: HANDLE = ptr::null_mut();
        let ok = unsafe { WTSQueryUserToken(session_id, &mut token) };
        if ok == 0 {
            return false;
        }
        let _guard = OwnedHandle::from_raw(token);
        true
    }

    fn resolve_console_session_plan() -> Result<ConsoleSessionPlan, String> {
        let mut sessions_ptr: *mut WTS_SESSION_INFOW = ptr::null_mut();
        let mut count: DWORD = 0;
        let ok = unsafe {
            WTSEnumerateSessionsW(
                WTS_CURRENT_SERVER_HANDLE,
                0,
                1,
                &mut sessions_ptr,
                &mut count,
            )
        };
        if ok == 0 {
            return Err(format!(
                "wts_enumerate_sessions_failed:{}",
                io::Error::last_os_error()
            ));
        }
        let _mem_guard = WtsMemoryGuard(sessions_ptr.cast::<c_void>());

        let raw_sessions = if count == 0 || sessions_ptr.is_null() {
            &[][..]
        } else {
            unsafe { std::slice::from_raw_parts(sessions_ptr, count as usize) }
        };

        let candidates: Vec<WtsSessionCandidate> = raw_sessions
            .iter()
            .map(|entry| {
                let state = WtsSessionState::from_raw(entry.State);
                let has_token = entry.SessionId > 0
                    && matches!(
                        state,
                        WtsSessionState::Active
                            | WtsSessionState::Connected
                            | WtsSessionState::Disconnected
                    )
                    && has_user_token(entry.SessionId);
                WtsSessionCandidate {
                    session_id: entry.SessionId,
                    state,
                    has_user_token: has_token,
                }
            })
            .collect();

        let active_console_sid = unsafe { WTSGetActiveConsoleSessionId() };
        select_console_session_plan(&candidates, active_console_sid)
    }

    fn reconnect_session_to_console(session_id: u32) -> Result<(), String> {
        let tscon_path = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
            .join("System32")
            .join("tscon.exe");
        let tscon_program = if tscon_path.is_file() {
            tscon_path
        } else {
            PathBuf::from("tscon.exe")
        };
        let mut child = std::process::Command::new(tscon_program)
            .args([session_id.to_string(), "/dest:console".to_string()])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("failed_to_start_session_reconnect:{e}"))?;

        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    if status.success() {
                        return Ok(());
                    }
                    return Err(format!(
                        "failed_to_reconnect_disconnected_user_session:{:?}",
                        status.code()
                    ));
                }
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err("session_reconnect_timed_out".to_string());
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(err) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("session_reconnect_wait_failed:{err}"));
                }
            }
        }
    }

    fn extract_token_user_sid(token: &OwnedHandle) -> Result<String, String> {
        let mut needed: DWORD = 0;
        unsafe {
            let _ = GetTokenInformation(
                token.as_raw(),
                TOKEN_USER_CLASS,
                ptr::null_mut(),
                0,
                &mut needed,
            );
        }
        if needed < std::mem::size_of::<HANDLE>() as DWORD {
            return Err(format!(
                "get_token_user_size_failed:{}",
                io::Error::last_os_error()
            ));
        }
        let mut buf = vec![0u8; needed as usize];
        let mut returned: DWORD = 0;
        let ok = unsafe {
            GetTokenInformation(
                token.as_raw(),
                TOKEN_USER_CLASS,
                buf.as_mut_ptr().cast::<c_void>(),
                needed,
                &mut returned,
            )
        };
        if ok == 0 {
            return Err(format!(
                "get_token_user_failed:{}",
                io::Error::last_os_error()
            ));
        }
        let sid_ptr = unsafe { ptr::read_unaligned(buf.as_ptr().cast::<*const c_void>()) };
        if sid_ptr.is_null() {
            return Err("token_user_null_sid".to_string());
        }

        let mut wide_sid: LPWSTR = ptr::null_mut();
        let ok = unsafe { ConvertSidToStringSidW(sid_ptr, &mut wide_sid) };
        if ok == 0 || wide_sid.is_null() {
            return Err(format!(
                "convert_sid_to_string_failed:{}",
                io::Error::last_os_error()
            ));
        }
        let _sid_guard = LocalAllocGuard(wide_sid.cast::<c_void>());

        let mut len = 0usize;
        unsafe {
            while *wide_sid.add(len) != 0 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(wide_sid, len);
            String::from_utf16(slice).map_err(|_| "invalid_utf16_user_sid".to_string())
        }
    }

    /// Prepares a `LocalSystem` (`S-1-5-18`) primary token bound via `TokenSessionId`
    /// to the resolved target console session (`StartSystemInSession` contract).
    /// Returns `Ok(None)` outside Session 0 so callers fall back to `tokio::process::Command`.
    pub fn prepare_system_session_launch() -> Result<Option<PreparedSystemSessionLaunch>, String> {
        if current_process_session_id()? != 0 {
            return Ok(None);
        }

        let mut raw_proc_token: HANDLE = ptr::null_mut();
        let ok = unsafe {
            OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, &mut raw_proc_token)
        };
        if ok == 0 {
            return Err(format!(
                "open_process_token_failed:{}",
                io::Error::last_os_error()
            ));
        }
        let proc_token = OwnedHandle::from_raw(raw_proc_token)
            .ok_or_else(|| "open_process_token_null_handle".to_string())?;

        let proc_sid = extract_token_user_sid(&proc_token)?;
        if proc_sid != LOCAL_SYSTEM_SID {
            return Err("console_session_worker_requires_localsystem".to_string());
        }

        let plan = resolve_console_session_plan()?;
        if plan.requires_tscon_reconnect() {
            reconnect_session_to_console(plan.session_id())?;
        }

        let mut raw_primary: HANDLE = ptr::null_mut();
        let ok = unsafe {
            DuplicateTokenEx(
                proc_token.as_raw(),
                TOKEN_ALL_ACCESS,
                ptr::null(),
                SECURITY_IMPERSONATION,
                TOKEN_PRIMARY,
                &mut raw_primary,
            )
        };
        if ok == 0 {
            return Err(format!(
                "duplicate_system_token_failed:{}",
                io::Error::last_os_error()
            ));
        }
        let primary_token = OwnedHandle::from_raw(raw_primary)
            .ok_or_else(|| "duplicate_system_token_null_handle".to_string())?;

        let target_sid = plan.session_id();
        let ok = unsafe {
            SetTokenInformation(
                primary_token.as_raw(),
                TOKEN_SESSION_ID_CLASS,
                (&target_sid as *const u32).cast::<c_void>(),
                std::mem::size_of::<u32>() as DWORD,
            )
        };
        if ok == 0 {
            return Err(format!(
                "set_token_session_id_failed:{}",
                io::Error::last_os_error()
            ));
        }

        Ok(Some(PreparedSystemSessionLaunch {
            primary_token,
            plan,
        }))
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum WindowsHostLaunchOutcome {
        Started,
        RuntimeMissing,
        Exited(i32),
    }

    pub fn is_service_process() -> bool {
        if matches!(current_process_session_id(), Ok(0)) {
            return true;
        }
        std::env::var("USERNAME")
            .ok()
            .map(|u| {
                let upper = u.trim().to_ascii_uppercase();
                upper == "SYSTEM" || upper.ends_with('$')
            })
            .unwrap_or(false)
    }

    /// Resolves an active interactive desktop session ID (`WTSActive` preferring
    /// `WTSGetActiveConsoleSessionId`, or `WTSConnected` with user token).
    pub fn resolve_active_desktop_user_session_id() -> Option<u32> {
        let mut sessions_ptr: *mut WTS_SESSION_INFOW = ptr::null_mut();
        let mut count: DWORD = 0;
        let ok = unsafe {
            WTSEnumerateSessionsW(
                WTS_CURRENT_SERVER_HANDLE,
                0,
                1,
                &mut sessions_ptr,
                &mut count,
            )
        };
        if ok == 0 {
            return None;
        }
        let _mem_guard = WtsMemoryGuard(sessions_ptr.cast::<c_void>());
        let raw_sessions = if count == 0 || sessions_ptr.is_null() {
            &[][..]
        } else {
            unsafe { std::slice::from_raw_parts(sessions_ptr, count as usize) }
        };
        let active_console = unsafe { WTSGetActiveConsoleSessionId() };

        // Prefer active console session if it is active with a user token.
        for entry in raw_sessions {
            if entry.SessionId == active_console
                && entry.SessionId > 0
                && WtsSessionState::from_raw(entry.State) == WtsSessionState::Active
                && has_user_token(entry.SessionId)
            {
                return Some(entry.SessionId);
            }
        }
        for entry in raw_sessions {
            if entry.SessionId > 0
                && matches!(
                    WtsSessionState::from_raw(entry.State),
                    WtsSessionState::Active | WtsSessionState::Connected
                )
                && has_user_token(entry.SessionId)
            {
                return Some(entry.SessionId);
            }
        }
        None
    }

    pub fn has_active_desktop_user_session() -> bool {
        if !is_service_process() {
            return true;
        }
        resolve_active_desktop_user_session_id().is_some()
    }

    fn prepare_primary_token_for_session(session_id: u32) -> Result<(OwnedHandle, String), String> {
        let mut raw_user: HANDLE = ptr::null_mut();
        let ok = unsafe { WTSQueryUserToken(session_id, &mut raw_user) };
        if ok == 0 {
            return Err(format!(
                "wts_query_user_token_failed:{}",
                io::Error::last_os_error()
            ));
        }
        let user_token = OwnedHandle::from_raw(raw_user)
            .ok_or_else(|| "wts_query_user_token_null".to_string())?;
        let mut raw_primary: HANDLE = ptr::null_mut();
        let ok = unsafe {
            DuplicateTokenEx(
                user_token.as_raw(),
                TOKEN_ALL_ACCESS,
                ptr::null(),
                SECURITY_IMPERSONATION,
                TOKEN_PRIMARY,
                &mut raw_primary,
            )
        };
        if ok == 0 {
            return Err(format!(
                "duplicate_user_token_failed:{}",
                io::Error::last_os_error()
            ));
        }
        let primary_token = OwnedHandle::from_raw(raw_primary)
            .ok_or_else(|| "duplicate_user_token_null".to_string())?;
        let user_sid = extract_token_user_sid(&primary_token)?;
        validate_user_sid_for_sddl(&user_sid)?;
        Ok((primary_token, user_sid))
    }

    fn prepare_active_user_primary_token() -> Result<(OwnedHandle, String), String> {
        let session_id = resolve_active_desktop_user_session_id()
            .ok_or_else(|| "no_active_windows_user_session".to_string())?;
        prepare_primary_token_for_session(session_id)
    }

    pub struct ActiveUserProcessGuard {
        process: OwnedHandle,
        job: Option<OwnedHandle>,
    }

    impl ActiveUserProcessGuard {
        pub fn wrap(process: OwnedHandle) -> Self {
            let job = create_kill_on_close_job_for_process(&process);
            Self { process, job }
        }

        pub fn terminate(&self) {
            if let Some(ref job) = self.job {
                unsafe {
                    let _ = TerminateJobObject(job.as_raw(), 1);
                }
            }
            self.process.terminate();
        }

        pub fn try_wait_exit(&self) -> Option<i32> {
            self.process.try_wait_exit()
        }

        #[allow(dead_code)]
        pub fn wait_exit(&self) -> Option<i32> {
            self.process.wait_exit()
        }

        pub fn wait_exit_timeout(&self, timeout_ms: u32) -> Option<i32> {
            self.process.wait_exit_timeout(timeout_ms)
        }

        pub fn pid(&self) -> Option<u32> {
            self.process.pid()
        }
    }

    impl Drop for ActiveUserProcessGuard {
        fn drop(&mut self) {
            self.terminate();
        }
    }

    struct ProcThreadAttrListGuard {
        _buf: Vec<u64>,
        ptr: LPVOID,
        initialized: bool,
    }

    impl ProcThreadAttrListGuard {
        fn new_for_handle_list(handles: &[HANDLE]) -> Result<Self, String> {
            let mut size: usize = 0;
            unsafe {
                InitializeProcThreadAttributeList(ptr::null_mut(), 1, 0, &mut size);
            }
            if size == 0 {
                return Err(format!(
                    "init_proc_thread_attr_size_failed:{}",
                    io::Error::last_os_error()
                ));
            }
            let mut buf = vec![0u64; size.div_ceil(std::mem::size_of::<u64>())];
            let ptr = buf.as_mut_ptr().cast::<c_void>();
            if unsafe { InitializeProcThreadAttributeList(ptr, 1, 0, &mut size) } == 0 {
                return Err(format!(
                    "init_proc_thread_attr_list_failed:{}",
                    io::Error::last_os_error()
                ));
            }
            let guard = Self {
                _buf: buf,
                ptr,
                initialized: true,
            };
            if unsafe {
                UpdateProcThreadAttribute(
                    guard.ptr,
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                    handles.as_ptr().cast::<c_void>(),
                    std::mem::size_of_val(handles),
                    ptr::null_mut(),
                    ptr::null_mut(),
                )
            } == 0
            {
                return Err(format!(
                    "update_proc_thread_attr_list_failed:{}",
                    io::Error::last_os_error()
                ));
            }
            Ok(guard)
        }
    }

    impl Drop for ProcThreadAttrListGuard {
        fn drop(&mut self) {
            if self.initialized && !self.ptr.is_null() {
                unsafe {
                    DeleteProcThreadAttributeList(self.ptr);
                }
                self.initialized = false;
            }
        }
    }

    fn create_empty_kill_on_close_job() -> Result<OwnedHandle, String> {
        let job_raw = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        let job = OwnedHandle::from_raw(job_raw)
            .ok_or_else(|| format!("create_job_object_failed:{}", io::Error::last_os_error()))?;
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = unsafe {
            SetInformationJobObject(
                job.as_raw(),
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast::<c_void>(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as DWORD,
            )
        };
        if ok == 0 {
            return Err(format!(
                "set_job_object_info_failed:{}",
                io::Error::last_os_error()
            ));
        }
        Ok(job)
    }

    fn create_kill_on_close_job_for_raw_handle(proc_raw: HANDLE) -> Option<OwnedHandle> {
        if proc_raw.is_null() {
            return None;
        }
        let job = create_empty_kill_on_close_job().ok()?;
        if unsafe { AssignProcessToJobObject(job.as_raw(), proc_raw) } == 0 {
            return None;
        }
        Some(job)
    }

    fn create_kill_on_close_job_for_process(proc_handle: &OwnedHandle) -> Option<OwnedHandle> {
        create_kill_on_close_job_for_raw_handle(proc_handle.as_raw())
    }

    fn current_process_user_sid() -> Result<String, String> {
        let mut raw_proc_token: HANDLE = ptr::null_mut();
        let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw_proc_token) };
        if ok == 0 {
            return Err(format!(
                "open_process_token_failed:{}",
                io::Error::last_os_error()
            ));
        }
        let proc_token = OwnedHandle::from_raw(raw_proc_token)
            .ok_or_else(|| "open_process_token_null_handle".to_string())?;
        let user_sid = extract_token_user_sid(&proc_token)?;
        validate_user_sid_for_sddl(&user_sid)?;
        Ok(user_sid)
    }

    fn open_nul_sync(desired_access: DWORD, inheritable: bool) -> Result<std::fs::File, String> {
        let wide = to_wide_null("NUL");
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as DWORD,
            lpSecurityDescriptor: ptr::null_mut(),
            bInheritHandle: if inheritable { 1 } else { 0 },
        };
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                desired_access,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                &sa,
                OPEN_EXISTING,
                0,
                ptr::null_mut(),
            )
        };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(format!("open_nul_failed:{}", io::Error::last_os_error()));
        }
        Ok(unsafe { std::fs::File::from_raw_handle(handle as std::os::windows::io::RawHandle) })
    }

    /// Runs inside the per-invocation proxy process: spawns `executable` suspended,
    /// restricts handle inheritance strictly to `[stdin, stdout, stderr]` via
    /// `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`, assigns a `KILL_ON_JOB_CLOSE` Job Object
    /// BEFORE `ResumeThread`, and drops the proxy's client handle copies immediately.
    #[allow(clippy::too_many_arguments)]
    fn create_suspended_process_in_job(
        executable: &Path,
        args: &[String],
        raw_args_suffix: Option<&str>,
        working_dir: Option<&Path>,
        hidden: bool,
        extra_env: &[(&str, &str)],
        stdin_file: std::fs::File,
        stdout_file: std::fs::File,
        stderr_file: std::fs::File,
    ) -> Result<(ActiveUserProcessGuard, OwnedHandle), String> {
        let job = create_empty_kill_on_close_job()?;
        let mut command_line = build_windows_command_line(executable, args);
        if let Some(suffix) = raw_args_suffix {
            if !suffix.is_empty() {
                command_line.push(' ');
                command_line.push_str(suffix);
            }
        }
        let app_wide = (executable.is_absolute() || executable.components().count() > 1)
            .then(|| to_wide_null(&executable.to_string_lossy()));
        let mut cmd_wide = to_wide_null(&command_line);
        let work_dir_wide = working_dir
            .filter(|p| !p.as_os_str().is_empty())
            .map(|p| to_wide_null(&p.to_string_lossy()));
        let custom_env_wide = build_unicode_env_block(ptr::null_mut(), extra_env);
        let env_ptr = custom_env_wide
            .as_ref()
            .map_or(ptr::null_mut(), |w| w.as_ptr() as LPVOID);

        let mut flags = CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT;
        if hidden {
            flags |= CREATE_NO_WINDOW;
        }
        if !env_ptr.is_null() {
            flags |= CREATE_UNICODE_ENVIRONMENT;
        }

        let handles = [
            stdin_file.as_raw_handle() as HANDLE,
            stdout_file.as_raw_handle() as HANDLE,
            stderr_file.as_raw_handle() as HANDLE,
        ];
        let attr_guard = ProcThreadAttrListGuard::new_for_handle_list(&handles)?;

        let mut si_ex = STARTUPINFOEXW {
            StartupInfo: STARTUPINFOW {
                cb: std::mem::size_of::<STARTUPINFOEXW>() as DWORD,
                lpReserved: ptr::null_mut(),
                lpDesktop: ptr::null_mut(),
                lpTitle: ptr::null_mut(),
                dwX: 0,
                dwY: 0,
                dwXSize: 0,
                dwYSize: 0,
                dwXCountChars: 0,
                dwYCountChars: 0,
                dwFillAttribute: 0,
                dwFlags: STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW,
                wShowWindow: if hidden { SW_HIDE } else { SW_SHOWNORMAL },
                cbReserved2: 0,
                lpReserved2: ptr::null_mut(),
                hStdInput: handles[0],
                hStdOutput: handles[1],
                hStdError: handles[2],
            },
            lpAttributeList: attr_guard.ptr,
        };
        let mut pi = PROCESS_INFORMATION {
            hProcess: ptr::null_mut(),
            hThread: ptr::null_mut(),
            dwProcessId: 0,
            dwThreadId: 0,
        };

        let ok = unsafe {
            CreateProcessW(
                app_wide.as_ref().map_or(ptr::null(), |v| v.as_ptr()),
                cmd_wide.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                1,
                flags,
                env_ptr,
                work_dir_wide.as_ref().map_or(ptr::null(), |v| v.as_ptr()),
                (&mut si_ex as *mut STARTUPINFOEXW).cast::<STARTUPINFOW>(),
                &mut pi,
            )
        };
        drop(attr_guard);
        drop(stdin_file);
        drop(stdout_file);
        drop(stderr_file);
        if ok == 0 {
            return Err(format!("spawn_failed:{}", io::Error::last_os_error()));
        }
        let thread_guard = OwnedHandle::from_raw(pi.hThread)
            .ok_or_else(|| "create_process_null_thread_handle".to_string())?;
        let proc_guard = OwnedHandle::from_raw(pi.hProcess)
            .ok_or_else(|| "create_process_null_process_handle".to_string())?;

        if unsafe { AssignProcessToJobObject(job.as_raw(), proc_guard.as_raw()) } == 0 {
            let err = io::Error::last_os_error();
            proc_guard.terminate();
            return Err(format!("assign_job_object_failed:{err}"));
        }

        let guard = ActiveUserProcessGuard {
            process: proc_guard,
            job: Some(job),
        };
        Ok((guard, thread_guard))
    }

    #[cfg(test)]
    pub fn is_pid_alive(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        let raw = unsafe { OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        let Some(handle) = OwnedHandle::from_raw(raw) else {
            return false;
        };
        if unsafe { WaitForSingleObject(handle.as_raw(), 50) } == 0 {
            return false;
        }
        let mut code: DWORD = 0;
        let got = unsafe { GetExitCodeProcess(handle.as_raw(), &mut code) };
        const STILL_ACTIVE: DWORD = 259;
        got != 0 && code == STILL_ACTIVE
    }

    pub fn active_desktop_user_sid() -> Result<String, String> {
        let (_token, user_sid) = prepare_active_user_primary_token()?;
        Ok(user_sid)
    }

    pub struct ActiveUserPipedProcess {
        pub process: ActiveUserProcessGuard,
        pub ctl: AsyncBufReader<NamedPipeServer>,
        pub stdin: Option<NamedPipeServer>,
        pub stdout: NamedPipeServer,
        pub stderr: NamedPipeServer,
    }

    fn build_unicode_env_block(
        raw_base_env: LPVOID,
        extra_env: &[(&str, &str)],
    ) -> Option<Vec<u16>> {
        if extra_env.is_empty() {
            return None;
        }
        let mut entries: Vec<(String, String)> = Vec::new();
        if !raw_base_env.is_null() {
            let ptr = raw_base_env as *const u16;
            let mut offset = 0usize;
            const MAX_U16: usize = 128 * 1024;
            while offset < MAX_U16 {
                let first = unsafe { *ptr.add(offset) };
                if first == 0 {
                    break;
                }
                let mut end = offset + 1;
                while end < MAX_U16 && unsafe { *ptr.add(end) } != 0 {
                    end += 1;
                }
                let slice = unsafe { std::slice::from_raw_parts(ptr.add(offset), end - offset) };
                let s = String::from_utf16_lossy(slice);
                if let Some((k, v)) = s.split_once('=') {
                    if !k.is_empty() {
                        entries.push((k.to_string(), v.to_string()));
                    }
                }
                offset = end + 1;
            }
        } else {
            for (k, v) in std::env::vars_os() {
                let ks = k.to_string_lossy().into_owned();
                if !ks.is_empty() {
                    entries.push((ks, v.to_string_lossy().into_owned()));
                }
            }
        }
        for (ek, ev) in extra_env {
            if let Some(pos) = entries.iter().position(|(k, _)| k.eq_ignore_ascii_case(ek)) {
                entries[pos].1 = (*ev).to_string();
            } else {
                entries.push(((*ek).to_string(), (*ev).to_string()));
            }
        }
        let mut wide = Vec::new();
        for (k, v) in entries {
            let line = format!("{k}={v}");
            wide.extend(line.encode_utf16());
            wide.push(0);
        }
        wide.push(0);
        Some(wide)
    }

    fn create_user_acl_named_pipe(pipe_path: &str, user_sid: &str) -> Result<NamedPipeServer, String> {
        let sddl = build_pipe_security_sddl(user_sid)?;
        let sddl_wide = to_wide_null(&sddl);
        let mut sd_ptr: LPVOID = ptr::null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl_wide.as_ptr(),
                SDDL_REVISION_1,
                &mut sd_ptr,
                ptr::null_mut(),
            )
        };
        if ok == 0 || sd_ptr.is_null() {
            return Err(format!(
                "pipe_security_descriptor_failed:{}",
                io::Error::last_os_error()
            ));
        }
        let _sd_guard = LocalAllocGuard(sd_ptr);
        let mut sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as DWORD,
            lpSecurityDescriptor: sd_ptr,
            bInheritHandle: 0,
        };
        unsafe {
            ServerOptions::new()
                .first_pipe_instance(true)
                .reject_remote_clients(true)
                .create_with_security_attributes_raw(
                    pipe_path,
                    (&mut sa as *mut SECURITY_ATTRIBUTES).cast::<c_void>(),
                )
        }
        .map_err(|e| format!("named_pipe_create:{e}"))
    }

    async fn connect_pipe_for_pid(
        srv: &NamedPipeServer,
        expected_pid: u32,
        deadline: Instant,
    ) -> Result<(), String> {
        if Instant::now() >= deadline {
            return Err("active_user_session_pipe_connect_timeout".to_string());
        }
        tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), srv.connect())
            .await
            .map_err(|_| "active_user_session_pipe_connect_timeout".to_string())?
            .map_err(|e| format!("active_user_session_pipe_connect_failed:{e}"))?;
        let mut client_pid: DWORD = 0;
        let ok = unsafe {
            GetNamedPipeClientProcessId(srv.as_raw_handle() as HANDLE, &mut client_pid)
        };
        if ok == 0 || client_pid != expected_pid {
            return Err("active_user_session_pipe_pid_mismatch".to_string());
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn finish_proxy_pipe_handshake(
        guard: ActiveUserProcessGuard,
        child_pid: u32,
        mut ctl_srv: NamedPipeServer,
        out_srv: NamedPipeServer,
        err_srv: NamedPipeServer,
        in_srv: Option<NamedPipeServer>,
        out_pipe: String,
        err_pipe: String,
        in_pipe: Option<String>,
        nonce: String,
        executable: &Path,
        args: &[String],
        raw_args_suffix: Option<&str>,
        working_dir: Option<&Path>,
        hidden: bool,
        extra_env: &[(&str, &str)],
        deadline: Instant,
    ) -> Result<ActiveUserPipedProcess, String> {
        let setup_res = async {
            if Instant::now() >= deadline {
                return Err("active_user_session_pipe_connect_timeout".to_string());
            }
            connect_pipe_for_pid(&ctl_srv, child_pid, deadline).await?;
            let spec = CuSessionProxySpec {
                nonce,
                executable: executable.to_string_lossy().into_owned(),
                args: args.to_vec(),
                raw_args_suffix: raw_args_suffix.map(ToString::to_string),
                working_dir: working_dir.map(|p| p.to_string_lossy().into_owned()),
                extra_env: extra_env
                    .iter()
                    .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
                    .collect(),
                hidden,
                stdout_pipe: out_pipe,
                stderr_pipe: err_pipe,
                stdin_pipe: in_pipe,
            };
            super::write_cu_proxy_spec(&mut ctl_srv, &spec, deadline).await?;

            connect_pipe_for_pid(&out_srv, child_pid, deadline).await?;
            connect_pipe_for_pid(&err_srv, child_pid, deadline).await?;
            if let Some(ref in_s) = in_srv {
                connect_pipe_for_pid(in_s, child_pid, deadline).await?;
            }

            let mut ctl_reader = AsyncBufReader::new(ctl_srv);
            super::read_cu_proxy_ctl_ready(&mut ctl_reader, deadline).await?;
            Ok::<AsyncBufReader<NamedPipeServer>, String>(ctl_reader)
        }
        .await;

        let ctl_reader = match setup_res {
            Ok(r) => r,
            Err(err) => {
                guard.terminate();
                return Err(err);
            }
        };

        Ok(ActiveUserPipedProcess {
            process: guard,
            ctl: ctl_reader,
            stdin: in_srv,
            stdout: out_srv,
            stderr: err_srv,
        })
    }

    /// Spawns `executable` inside the current non-service Windows user session via
    /// an ACL-restricted Named Pipe + isolated per-invocation proxy (`bInheritHandles = FALSE`),
    /// so no inheritable handles exist in the parent daemon process and `run_cu_session_proxy_cli`
    /// restricts child inheritance strictly to `[stdin, stdout, stderr]` inside a Job Object.
    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_piped_in_current_session(
        executable: &Path,
        args: &[String],
        raw_args_suffix: Option<&str>,
        working_dir: Option<&Path>,
        hidden: bool,
        pipe_stdin: bool,
        extra_env: &[(&str, &str)],
        deadline: Instant,
    ) -> Result<ActiveUserPipedProcess, String> {
        if Instant::now() >= deadline {
            return Err("active_user_session_pipe_connect_timeout".to_string());
        }
        let user_sid = current_process_user_sid()?;
        let self_exe = std::env::current_exe()
            .map_err(|e| format!("cu_session_proxy_current_exe:{e}"))?;
        let uid_str = Uuid::new_v4().simple().to_string();
        let nonce = Uuid::new_v4().simple().to_string();
        let ctl_pipe = format!(r"\\.\pipe\imcodes-cu-{uid_str}-ctl");
        let out_pipe = format!(r"\\.\pipe\imcodes-cu-{uid_str}-out");
        let err_pipe = format!(r"\\.\pipe\imcodes-cu-{uid_str}-err");
        let in_pipe = pipe_stdin.then(|| format!(r"\\.\pipe\imcodes-cu-{uid_str}-in"));

        let ctl_srv = create_user_acl_named_pipe(&ctl_pipe, &user_sid)?;
        let out_srv = create_user_acl_named_pipe(&out_pipe, &user_sid)?;
        let err_srv = create_user_acl_named_pipe(&err_pipe, &user_sid)?;
        let in_srv = match in_pipe.as_deref() {
            Some(p) => Some(create_user_acl_named_pipe(p, &user_sid)?),
            None => None,
        };

        let (guard, child_pid) = {
            let job = create_empty_kill_on_close_job()?;
            #[cfg(test)]
            let proxy_args = vec![
                "--exact".to_string(),
                "remote_desktop::windows_session::tests::cu_session_proxy_test_runner".to_string(),
                "--nocapture".to_string(),
            ];
            #[cfg(not(test))]
            let proxy_args = vec![
                CU_SESSION_PROXY_FLAG.to_string(),
                "--pipe".to_string(),
                ctl_pipe.clone(),
            ];
            let command_line = build_windows_command_line(&self_exe, &proxy_args);
            #[cfg(test)]
            let proxy_env = [
                (CU_SESSION_NONCE_ENV, nonce.as_str()),
                (CU_SESSION_PROXY_TEST_PIPE_ENV, ctl_pipe.as_str()),
            ];
            #[cfg(not(test))]
            let proxy_env = [(CU_SESSION_NONCE_ENV, nonce.as_str())];
            let custom_env_wide = build_unicode_env_block(ptr::null_mut(), &proxy_env);
            let env_ptr = custom_env_wide
                .as_ref()
                .map_or(ptr::null_mut(), |w| w.as_ptr() as LPVOID);

            let app_wide = to_wide_null(&self_exe.to_string_lossy());
            let mut cmd_wide = to_wide_null(&command_line);
            let work_dir_wide = self_exe
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .map(|p| to_wide_null(&p.to_string_lossy()));

            let mut si = STARTUPINFOW {
                cb: std::mem::size_of::<STARTUPINFOW>() as DWORD,
                lpReserved: ptr::null_mut(),
                lpDesktop: ptr::null_mut(),
                lpTitle: ptr::null_mut(),
                dwX: 0,
                dwY: 0,
                dwXSize: 0,
                dwYSize: 0,
                dwXCountChars: 0,
                dwYCountChars: 0,
                dwFillAttribute: 0,
                dwFlags: STARTF_USESHOWWINDOW,
                wShowWindow: SW_HIDE,
                cbReserved2: 0,
                lpReserved2: ptr::null_mut(),
                hStdInput: ptr::null_mut(),
                hStdOutput: ptr::null_mut(),
                hStdError: ptr::null_mut(),
            };
            let mut flags = CREATE_NO_WINDOW | CREATE_SUSPENDED;
            if !env_ptr.is_null() {
                flags |= CREATE_UNICODE_ENVIRONMENT;
            }
            let mut pi = PROCESS_INFORMATION {
                hProcess: ptr::null_mut(),
                hThread: ptr::null_mut(),
                dwProcessId: 0,
                dwThreadId: 0,
            };
            // Parent spawns isolated proxy strictly with bInheritHandles = 0 (FALSE).
            let ok = unsafe {
                CreateProcessW(
                    app_wide.as_ptr(),
                    cmd_wide.as_mut_ptr(),
                    ptr::null(),
                    ptr::null(),
                    0,
                    flags,
                    env_ptr,
                    work_dir_wide.as_ref().map_or(ptr::null(), |v| v.as_ptr()),
                    &mut si,
                    &mut pi,
                )
            };
            if ok == 0 {
                return Err(format!(
                    "create_current_proxy_failed:{}",
                    io::Error::last_os_error()
                ));
            }
            let thread_guard = OwnedHandle::from_raw(pi.hThread)
                .ok_or_else(|| "create_current_proxy_null_thread".to_string())?;
            let proc_guard = OwnedHandle::from_raw(pi.hProcess)
                .ok_or_else(|| "create_current_proxy_null_handle".to_string())?;
            if unsafe { AssignProcessToJobObject(job.as_raw(), proc_guard.as_raw()) } == 0 {
                let err = io::Error::last_os_error();
                proc_guard.terminate();
                return Err(format!("assign_proxy_job_failed:{err}"));
            }
            let guard = ActiveUserProcessGuard {
                process: proc_guard,
                job: Some(job),
            };
            if unsafe { ResumeThread(thread_guard.as_raw()) } == u32::MAX {
                let err = io::Error::last_os_error();
                guard.terminate();
                return Err(format!("resume_proxy_thread_failed:{err}"));
            }
            (guard, pi.dwProcessId)
        };

        finish_proxy_pipe_handshake(
            guard,
            child_pid,
            ctl_srv,
            out_srv,
            err_srv,
            in_srv,
            out_pipe,
            err_pipe,
            in_pipe,
            nonce,
            executable,
            args,
            raw_args_suffix,
            working_dir,
            hidden,
            extra_env,
            deadline,
        )
        .await
    }

    /// Spawns `executable` inside the resolved active interactive desktop user session
    /// using an ACL-protected Named Pipe + same-session proxy (`bInheritHandles = FALSE`
    /// across Session 0 -> Session N, matching Win32 cross-session rules).
    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_piped_in_active_user_session(
        executable: &Path,
        args: &[String],
        raw_args_suffix: Option<&str>,
        working_dir: Option<&Path>,
        hidden: bool,
        pipe_stdin: bool,
        extra_env: &[(&str, &str)],
        deadline: Instant,
    ) -> Result<ActiveUserPipedProcess, String> {
        if Instant::now() >= deadline {
            return Err("active_user_session_pipe_connect_timeout".to_string());
        }
        let (primary_token, user_sid) = prepare_active_user_primary_token()?;
        spawn_piped_with_user_token(
            primary_token,
            user_sid,
            executable,
            args,
            raw_args_suffix,
            working_dir,
            hidden,
            pipe_stdin,
            extra_env,
            deadline,
        )
        .await
    }

    /// Spawns `executable` inside an explicit interactive desktop `session_id`
    /// using an ACL-protected Named Pipe + same-session proxy.
    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_piped_in_session(
        session_id: u32,
        executable: &Path,
        args: &[String],
        raw_args_suffix: Option<&str>,
        working_dir: Option<&Path>,
        hidden: bool,
        pipe_stdin: bool,
        extra_env: &[(&str, &str)],
        deadline: Instant,
    ) -> Result<ActiveUserPipedProcess, String> {
        if Instant::now() >= deadline {
            return Err("active_user_session_pipe_connect_timeout".to_string());
        }
        let (primary_token, user_sid) = prepare_primary_token_for_session(session_id)?;
        spawn_piped_with_user_token(
            primary_token,
            user_sid,
            executable,
            args,
            raw_args_suffix,
            working_dir,
            hidden,
            pipe_stdin,
            extra_env,
            deadline,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn spawn_piped_with_user_token(
        primary_token: OwnedHandle,
        user_sid: String,
        executable: &Path,
        args: &[String],
        raw_args_suffix: Option<&str>,
        working_dir: Option<&Path>,
        hidden: bool,
        pipe_stdin: bool,
        extra_env: &[(&str, &str)],
        deadline: Instant,
    ) -> Result<ActiveUserPipedProcess, String> {
        let self_exe = std::env::current_exe()
            .map_err(|e| format!("cu_session_proxy_current_exe:{e}"))?;
        let uid_str = Uuid::new_v4().simple().to_string();
        let nonce = Uuid::new_v4().simple().to_string();
        let ctl_pipe = format!(r"\\.\pipe\imcodes-cu-{uid_str}-ctl");
        let out_pipe = format!(r"\\.\pipe\imcodes-cu-{uid_str}-out");
        let err_pipe = format!(r"\\.\pipe\imcodes-cu-{uid_str}-err");
        let in_pipe = pipe_stdin.then(|| format!(r"\\.\pipe\imcodes-cu-{uid_str}-in"));

        let ctl_srv = create_user_acl_named_pipe(&ctl_pipe, &user_sid)?;
        let out_srv = create_user_acl_named_pipe(&out_pipe, &user_sid)?;
        let err_srv = create_user_acl_named_pipe(&err_pipe, &user_sid)?;
        let in_srv = match in_pipe.as_deref() {
            Some(p) => Some(create_user_acl_named_pipe(p, &user_sid)?),
            None => None,
        };

        let (guard, child_pid) = {
            let mut raw_env: LPVOID = ptr::null_mut();
            let env_ok = unsafe { CreateEnvironmentBlock(&mut raw_env, primary_token.as_raw(), 0) };
            let env_guard = if env_ok != 0 && !raw_env.is_null() {
                EnvBlockGuard(raw_env)
            } else {
                EnvBlockGuard(ptr::null_mut())
            };
            let proxy_env = [(CU_SESSION_NONCE_ENV, nonce.as_str())];
            let custom_env_wide = build_unicode_env_block(env_guard.0, &proxy_env);
            let env_ptr = if let Some(ref wide) = custom_env_wide {
                wide.as_ptr() as LPVOID
            } else {
                env_guard.0
            };

            let proxy_args = vec![
                CU_SESSION_PROXY_FLAG.to_string(),
                "--pipe".to_string(),
                ctl_pipe.clone(),
            ];
            let command_line = build_windows_command_line(&self_exe, &proxy_args);

            let mut desktop_wide = to_wide_null(r"winsta0\default");
            let app_wide = to_wide_null(&self_exe.to_string_lossy());
            let mut cmd_wide = to_wide_null(&command_line);
            let work_dir_wide = self_exe
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .map(|p| to_wide_null(&p.to_string_lossy()));

            let mut si = STARTUPINFOW {
                cb: std::mem::size_of::<STARTUPINFOW>() as DWORD,
                lpReserved: ptr::null_mut(),
                lpDesktop: desktop_wide.as_mut_ptr(),
                lpTitle: ptr::null_mut(),
                dwX: 0,
                dwY: 0,
                dwXSize: 0,
                dwYSize: 0,
                dwXCountChars: 0,
                dwYCountChars: 0,
                dwFillAttribute: 0,
                dwFlags: STARTF_USESHOWWINDOW,
                wShowWindow: SW_HIDE,
                cbReserved2: 0,
                lpReserved2: ptr::null_mut(),
                hStdInput: ptr::null_mut(),
                hStdOutput: ptr::null_mut(),
                hStdError: ptr::null_mut(),
            };
            let mut flags = CREATE_NO_WINDOW;
            if !env_ptr.is_null() {
                flags |= CREATE_UNICODE_ENVIRONMENT;
            }
            let mut pi = PROCESS_INFORMATION {
                hProcess: ptr::null_mut(),
                hThread: ptr::null_mut(),
                dwProcessId: 0,
                dwThreadId: 0,
            };
            // Cross-session CreateProcessAsUserW strictly uses bInheritHandles = 0 (FALSE).
            let ok = unsafe {
                CreateProcessAsUserW(
                    primary_token.as_raw(),
                    app_wide.as_ptr(),
                    cmd_wide.as_mut_ptr(),
                    ptr::null(),
                    ptr::null(),
                    0,
                    flags,
                    env_ptr,
                    work_dir_wide.as_ref().map_or(ptr::null(), |v| v.as_ptr()),
                    &mut si,
                    &mut pi,
                )
            };
            if ok == 0 {
                return Err(format!(
                    "create_user_process_failed:{}",
                    io::Error::last_os_error()
                ));
            }
            let _thread_guard = OwnedHandle::from_raw(pi.hThread);
            let proc_guard = OwnedHandle::from_raw(pi.hProcess)
                .ok_or_else(|| "create_user_process_null_handle".to_string())?;
            (ActiveUserProcessGuard::wrap(proc_guard), pi.dwProcessId)
        };
        drop(primary_token);

        finish_proxy_pipe_handshake(
            guard,
            child_pid,
            ctl_srv,
            out_srv,
            err_srv,
            in_srv,
            out_pipe,
            err_pipe,
            in_pipe,
            nonce,
            executable,
            args,
            raw_args_suffix,
            working_dir,
            hidden,
            extra_env,
            deadline,
        )
        .await
    }

    fn open_pipe_client_sync(
        pipe_path: &str,
        desired_access: DWORD,
        inheritable: bool,
    ) -> Result<std::fs::File, String> {
        let wide = to_wide_null(pipe_path);
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as DWORD,
            lpSecurityDescriptor: ptr::null_mut(),
            bInheritHandle: if inheritable { 1 } else { 0 },
        };
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                desired_access,
                0,
                &sa,
                OPEN_EXISTING,
                0,
                ptr::null_mut(),
            )
        };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(format!("open_pipe_client_failed:{}", io::Error::last_os_error()));
        }
        Ok(unsafe { std::fs::File::from_raw_handle(handle as std::os::windows::io::RawHandle) })
    }

    /// Runs inside the active interactive user session (same session as the target process)
    /// so `CreateProcessW(..., bInheritHandles = TRUE)` inherits the opened Named Pipe handles cleanly.
    pub fn run_cu_session_proxy_cli(pipe_path: &str) -> i32 {
        let expected_nonce = std::env::var(CU_SESSION_NONCE_ENV).unwrap_or_default();
        if expected_nonce.is_empty() {
            return 2;
        }
        let Ok(ctl_file) = open_pipe_client_sync(pipe_path, GENERIC_READ | GENERIC_WRITE, false)
        else {
            return 3;
        };
        let ctl_raw_handle = ctl_file.as_raw_handle() as HANDLE;
        let mut ctl_writer = match ctl_file.try_clone() {
            Ok(f) => f,
            Err(_) => return 3,
        };
        let mut ctl_reader = io::BufReader::new(ctl_file);
        let mut spec_line = String::new();
        if ctl_reader.read_line(&mut spec_line).unwrap_or(0) == 0 {
            return 4;
        }
        let Ok(spec) = serde_json::from_str::<CuSessionProxySpec>(spec_line.trim()) else {
            return 4;
        };
        if spec.nonce != expected_nonce {
            return 5;
        }
        std::env::remove_var(CU_SESSION_NONCE_ENV);
        #[cfg(test)]
        std::env::remove_var(CU_SESSION_PROXY_TEST_PIPE_ENV);

        let send_error = |writer: &mut std::fs::File, msg: &str| {
            let line = serde_json::json!({ "ready": false, "error": msg }).to_string();
            let _ = writeln!(writer, "{line}");
            let _ = writer.flush();
        };

        let stdout_file = match open_pipe_client_sync(&spec.stdout_pipe, GENERIC_WRITE, true) {
            Ok(f) => f,
            Err(e) => {
                send_error(&mut ctl_writer, &e);
                return 6;
            }
        };
        let stderr_file = match open_pipe_client_sync(&spec.stderr_pipe, GENERIC_WRITE, true) {
            Ok(f) => f,
            Err(e) => {
                send_error(&mut ctl_writer, &e);
                return 6;
            }
        };
        let stdin_file = match spec.stdin_pipe.as_deref() {
            Some(p) => match open_pipe_client_sync(p, GENERIC_READ, true) {
                Ok(f) => f,
                Err(e) => {
                    send_error(&mut ctl_writer, &e);
                    return 6;
                }
            },
            None => match open_nul_sync(GENERIC_READ, true) {
                Ok(f) => f,
                Err(e) => {
                    send_error(&mut ctl_writer, &e);
                    return 6;
                }
            },
        };

        let working_dir = spec
            .working_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(Path::new);
        let extra_refs: Vec<(&str, &str)> = spec
            .extra_env
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();

        let (proc_guard, thread_guard) = match create_suspended_process_in_job(
            Path::new(&spec.executable),
            &spec.args,
            spec.raw_args_suffix.as_deref(),
            working_dir,
            spec.hidden,
            &extra_refs,
            stdin_file,
            stdout_file,
            stderr_file,
        ) {
            Ok(pair) => pair,
            Err(e) => {
                send_error(&mut ctl_writer, &e);
                return 7;
            }
        };
        if unsafe { ResumeThread(thread_guard.as_raw()) } == u32::MAX {
            let err = io::Error::last_os_error();
            proc_guard.terminate();
            send_error(&mut ctl_writer, &format!("resume_thread_failed:{err}"));
            return 7;
        }

        let _ = writeln!(ctl_writer, r#"{{"ready":true}}"#);
        let _ = ctl_writer.flush();

        let exit_res: Result<Option<i32>, &'static str> = loop {
            let ctl_alive = unsafe {
                PeekNamedPipe(
                    ctl_raw_handle,
                    ptr::null_mut(),
                    0,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                ) != 0
            };
            if !ctl_alive {
                proc_guard.terminate();
                let _ = proc_guard.wait_exit();
                break Err("active_user_session_ctl_disconnected");
            }
            match proc_guard.try_wait_exit() {
                Some(code) => break Ok(Some(code)),
                None => std::thread::sleep(Duration::from_millis(25)),
            }
        };
        let exit_payload = match exit_res {
            Ok(Some(code)) => serde_json::json!({ "exitCode": code }),
            Ok(None) => serde_json::json!({
                "exitCode": serde_json::Value::Null,
                "error": "active_user_session_missing_exit_code"
            }),
            Err(err) => serde_json::json!({
                "exitCode": serde_json::Value::Null,
                "error": err
            }),
        };
        let _ = writeln!(ctl_writer, "{exit_payload}");
        let _ = ctl_writer.flush();
        0
    }

    fn spawn_in_user_session_raw(
        session_id: u32,
        executable: &Path,
        command_line: &str,
        hidden: bool,
    ) -> Result<(OwnedHandle, String), String> {
        let (primary_token, user_sid) = prepare_primary_token_for_session(session_id)?;
        let mut raw_env: LPVOID = ptr::null_mut();
        let env_ok = unsafe { CreateEnvironmentBlock(&mut raw_env, primary_token.as_raw(), 0) };
        let env_guard = if env_ok != 0 && !raw_env.is_null() {
            EnvBlockGuard(raw_env)
        } else {
            EnvBlockGuard(ptr::null_mut())
        };
        let mut desktop_wide = to_wide_null(r"winsta0\default");
        let app_wide = to_wide_null(&executable.to_string_lossy());
        let mut cmd_wide = to_wide_null(command_line);
        let work_dir_wide = executable
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .map(|p| to_wide_null(&p.to_string_lossy()));

        let mut si = STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOW>() as DWORD,
            lpReserved: ptr::null_mut(),
            lpDesktop: desktop_wide.as_mut_ptr(),
            lpTitle: ptr::null_mut(),
            dwX: 0,
            dwY: 0,
            dwXSize: 0,
            dwYSize: 0,
            dwXCountChars: 0,
            dwYCountChars: 0,
            dwFillAttribute: 0,
            dwFlags: STARTF_USESHOWWINDOW,
            wShowWindow: if hidden { SW_HIDE } else { SW_SHOWNORMAL },
            cbReserved2: 0,
            lpReserved2: ptr::null_mut(),
            hStdInput: ptr::null_mut(),
            hStdOutput: ptr::null_mut(),
            hStdError: ptr::null_mut(),
        };
        let mut flags = if hidden { CREATE_NO_WINDOW } else { 0 };
        if !env_guard.0.is_null() {
            flags |= CREATE_UNICODE_ENVIRONMENT;
        }
        let mut pi = PROCESS_INFORMATION {
            hProcess: ptr::null_mut(),
            hThread: ptr::null_mut(),
            dwProcessId: 0,
            dwThreadId: 0,
        };
        let ok = unsafe {
            CreateProcessAsUserW(
                primary_token.as_raw(),
                app_wide.as_ptr(),
                cmd_wide.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                0,
                flags,
                env_guard.0,
                work_dir_wide.as_ref().map_or(ptr::null(), |v| v.as_ptr()),
                &mut si,
                &mut pi,
            )
        };
        if ok == 0 {
            return Err(format!(
                "create_user_process_failed:{}",
                io::Error::last_os_error()
            ));
        }
        let _thread_guard = OwnedHandle::from_raw(pi.hThread);
        let proc_guard = OwnedHandle::from_raw(pi.hProcess)
            .ok_or_else(|| "create_user_process_null_handle".to_string())?;
        Ok((proc_guard, user_sid))
    }

    fn spawn_in_active_user_session_raw(
        executable: &Path,
        command_line: &str,
        hidden: bool,
    ) -> Result<(OwnedHandle, String), String> {
        let session_id = resolve_active_desktop_user_session_id()
            .ok_or_else(|| "no_active_windows_user_session".to_string())?;
        spawn_in_user_session_raw(session_id, executable, command_line, hidden)
    }

    pub fn spawn_in_active_user_session(
        executable: &Path,
        command_line: &str,
        hidden: bool,
    ) -> Result<(ActiveUserProcessGuard, String), String> {
        let (proc_guard, user_sid) =
            spawn_in_active_user_session_raw(executable, command_line, hidden)?;
        Ok((ActiveUserProcessGuard::wrap(proc_guard), user_sid))
    }

    pub fn launch_windows_user_host(
        exe_path: &Path,
        watch_ms: u64,
        exit_runtime_missing: i32,
    ) -> Result<WindowsHostLaunchOutcome, String> {
        launch_windows_user_host_with_args(exe_path, &[], watch_ms, exit_runtime_missing)
    }

    #[allow(dead_code)]
    pub fn launch_windows_user_host_with_args(
        exe_path: &Path,
        args: &[&str],
        watch_ms: u64,
        exit_runtime_missing: i32,
    ) -> Result<WindowsHostLaunchOutcome, String> {
        launch_windows_user_host_for_session(None, exe_path, args, watch_ms, exit_runtime_missing)
            .map(|(_, outcome)| outcome)
    }

    /// Launches `exe_path` into the exact pinned `session_id` (or resolves active desktop session once if `None`)
    /// and returns `(actual_target_session_id, outcome)` so callers never attribute a launch to a stale session.
    pub fn launch_windows_user_host_for_session(
        session_id: Option<u32>,
        exe_path: &Path,
        args: &[&str],
        watch_ms: u64,
        exit_runtime_missing: i32,
    ) -> Result<(u32, WindowsHostLaunchOutcome), String> {
        if is_service_process() {
            let target_sid = session_id
                .or_else(resolve_active_desktop_user_session_id)
                .ok_or_else(|| "no_active_windows_user_session".to_string())?;
            let arg_strings: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
            let cmd_line = build_windows_command_line(exe_path, &arg_strings);
            let (proc_guard, _) = spawn_in_user_session_raw(target_sid, exe_path, &cmd_line, false)?;
            let wait_rc = unsafe { WaitForSingleObject(proc_guard.as_raw(), watch_ms as DWORD) };
            if wait_rc == WAIT_TIMEOUT {
                return Ok((target_sid, WindowsHostLaunchOutcome::Started));
            }
            let mut code: DWORD = 0;
            let got = unsafe { GetExitCodeProcess(proc_guard.as_raw(), &mut code) };
            if got != 0 && code == 0 {
                return Ok((target_sid, WindowsHostLaunchOutcome::Started));
            }
            let signed = code as i32;
            if signed == exit_runtime_missing {
                return Ok((target_sid, WindowsHostLaunchOutcome::RuntimeMissing));
            }
            return Ok((target_sid, WindowsHostLaunchOutcome::Exited(signed)));
        }

        let target_sid = session_id.unwrap_or_else(|| current_process_session_id().unwrap_or(0));
        let mut child = std::process::Command::new(exe_path)
            .args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| format!("spawn_host_failed:{e}"))?;
        let deadline = Instant::now() + Duration::from_millis(watch_ms);
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    let code = status.code().unwrap_or(1);
                    if code == 0 {
                        return Ok((target_sid, WindowsHostLaunchOutcome::Started));
                    }
                    if code == exit_runtime_missing {
                        return Ok((target_sid, WindowsHostLaunchOutcome::RuntimeMissing));
                    }
                    return Ok((target_sid, WindowsHostLaunchOutcome::Exited(code)));
                }
                Ok(None) => {
                    if Instant::now() >= deadline {
                        return Ok((target_sid, WindowsHostLaunchOutcome::Started));
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(e) => return Err(format!("wait_host_failed:{e}")),
            }
        }
    }

    fn query_process_image_path(proc_handle: HANDLE) -> Option<String> {
        let mut buf = vec![0u16; 1024];
        let mut len: DWORD = buf.len() as DWORD;
        let ok = unsafe { QueryFullProcessImageNameW(proc_handle, 0, buf.as_mut_ptr(), &mut len) };
        if ok == 0 || len == 0 {
            return None;
        }
        Some(String::from_utf16_lossy(&buf[..len as usize]))
    }

    struct VerifiedWin32SidecarProcess {
        handle: OwnedHandle,
    }

    impl super::VerifiedHostProcess for VerifiedWin32SidecarProcess {
        fn is_still_running(&self) -> bool {
            unsafe { WaitForSingleObject(self.handle.as_raw(), 0) == WAIT_TIMEOUT }
        }

        fn terminate_and_wait(&self) -> bool {
            if unsafe { TerminateProcess(self.handle.as_raw(), 0) } != 0 {
                unsafe {
                    let _ = WaitForSingleObject(self.handle.as_raw(), 1500);
                }
                return true;
            }
            false
        }
    }

    fn open_verified_sidecar_handles(expected_exe: &Path) -> Vec<VerifiedWin32SidecarProcess> {
        let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snap.is_null() || snap == INVALID_HANDLE_VALUE {
            return Vec::new();
        }
        let _snap_guard = OwnedHandle::from_raw(snap);
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as DWORD,
            cntUsage: 0,
            th32ProcessID: 0,
            th32DefaultHeapID: 0,
            th32ModuleID: 0,
            cntThreads: 0,
            th32ParentProcessID: 0,
            pcPriClassBase: 0,
            dwFlags: 0,
            szExeFile: [0; 260],
        };
        let mut verified = Vec::new();
        let self_pid = unsafe { GetCurrentProcessId() };
        if unsafe { Process32FirstW(snap, &mut entry) } == 0 {
            return verified;
        }
        loop {
            if entry.th32ProcessID > 0 && entry.th32ProcessID != self_pid {
                // Open once with query+terminate+wait access and verify the image path on THAT SAME HANDLE
                // so a subsequent PID reuse can never redirect termination to an unrelated process.
                let h = unsafe {
                    OpenProcess(
                        PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE,
                        0,
                        entry.th32ProcessID,
                    )
                };
                if !h.is_null() {
                    let handle = match OwnedHandle::from_raw(h) {
                        Some(guard) => guard,
                        None => continue,
                    };
                    if let Some(img) = query_process_image_path(handle.as_raw()) {
                        if super::is_exact_sidecar_image_path(&img, expected_exe) {
                            verified.push(VerifiedWin32SidecarProcess { handle });
                        }
                    }
                }
            }
            if unsafe { Process32NextW(snap, &mut entry) } == 0 {
                break;
            }
        }
        verified
    }

    /// Stops only running instances of the exact `exe_path` sidecar binary (`aidesk-local-ui.exe`).
    /// Keeps verified process handles open across graceful `--quit` and termination to prevent PID-reuse races.
    pub fn stop_windows_host_processes_for_exe(
        exe_path: &Path,
        quit_flag: &str,
        exit_runtime_missing: i32,
    ) -> usize {
        super::stop_verified_host_processes_with(
            || open_verified_sidecar_handles(exe_path),
            || {
                if exe_path.is_file() && has_active_desktop_user_session() {
                    let _ = launch_windows_user_host_for_session(
                        None,
                        exe_path,
                        &[quit_flag],
                        800,
                        exit_runtime_missing,
                    );
                    true
                } else {
                    false
                }
            },
            std::thread::sleep,
            12,
            Duration::from_millis(100),
        )
    }

    pub fn create_restricted_temp_file(path: &Path) -> Result<std::fs::File, String> {
        let mut token_raw: HANDLE = ptr::null_mut();
        let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token_raw) };
        if ok == 0 || token_raw.is_null() {
            return Err(format!(
                "open_process_token_failed:{}",
                io::Error::last_os_error()
            ));
        }
        let token = unsafe {
            OwnedHandle::from_raw(token_raw)
                .ok_or_else(|| "open_process_token_invalid_handle".to_string())?
        };
        let user_sid = extract_token_user_sid(&token)?;
        let sddl = super::build_restricted_file_security_sddl(&user_sid)?;
        let sddl_wide = to_wide_null(&sddl);
        let mut sd_ptr: LPVOID = ptr::null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl_wide.as_ptr(),
                SDDL_REVISION_1,
                &mut sd_ptr,
                ptr::null_mut(),
            )
        };
        if ok == 0 || sd_ptr.is_null() {
            return Err(format!(
                "file_security_descriptor_failed:{}",
                io::Error::last_os_error()
            ));
        }
        let _sd_guard = LocalAllocGuard(sd_ptr);
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as DWORD,
            lpSecurityDescriptor: sd_ptr,
            bInheritHandle: 0,
        };
        use std::os::windows::ffi::OsStrExt;
        let wide_path: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let handle = unsafe {
            CreateFileW(
                wide_path.as_ptr(),
                GENERIC_WRITE,
                0,
                &sa,
                CREATE_NEW,
                FILE_ATTRIBUTE_NORMAL,
                ptr::null_mut(),
            )
        };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(format!(
                "create_restricted_file_failed:{}",
                io::Error::last_os_error()
            ));
        }
        Ok(unsafe { std::fs::File::from_raw_handle(handle as std::os::windows::io::RawHandle) })
    }

    pub fn grant_path_access_to_user_sid(path: &Path, user_sid: &str) -> Result<(), String> {
        let valid_sid = validate_user_sid_for_sddl(user_sid)?;
        let sys_root = std::env::var("SystemRoot")
            .or_else(|_| std::env::var("WINDIR"))
            .unwrap_or_else(|_| r"C:\Windows".to_string());
        let icacls = PathBuf::from(sys_root).join("System32").join("icacls.exe");
        let sid_grant = format!("*{valid_sid}:F");
        let status = std::process::Command::new(icacls)
            .arg(path)
            .args([
                "/inheritance:r",
                "/grant:r",
                "*S-1-5-18:F",
                "/grant:r",
                "*S-1-5-32-544:F",
                "/grant:r",
                &sid_grant,
                "/Q",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| format!("icacls_spawn:{e}"))?;
        if !status.success() {
            return Err(format!("icacls_failed:{}", status));
        }
        Ok(())
    }

    pub fn query_session_locked_state(session_id: u32) -> Option<bool> {
        let mut raw_ptr: LPWSTR = ptr::null_mut();
        let mut bytes: DWORD = 0;
        let ok = unsafe {
            WTSQuerySessionInformationW(
                WTS_CURRENT_SERVER_HANDLE,
                session_id,
                WTS_SESSION_INFO_EX_CLASS,
                &mut raw_ptr,
                &mut bytes,
            )
        };
        if ok == 0 || raw_ptr.is_null() {
            return None;
        }
        let _guard = WtsMemoryGuard(raw_ptr.cast::<c_void>());
        if (bytes as usize) < std::mem::size_of::<WTSINFOEXW>() {
            return None;
        }
        let info = unsafe { &*(raw_ptr.cast::<WTSINFOEXW>()) };
        if info.Level != 1 {
            return None;
        }
        match info.Data.SessionFlags {
            WTS_SESSIONSTATE_LOCK => Some(true),
            WTS_SESSIONSTATE_UNLOCK => Some(false),
            _ => None,
        }
    }

    pub fn query_console_session_locked() -> Result<Option<bool>, String> {
        let sid = match resolve_console_session_plan() {
            Ok(plan) => plan.session_id(),
            Err(_) => {
                let active = unsafe { WTSGetActiveConsoleSessionId() };
                if !super::is_valid_session_id(active) {
                    return Ok(None);
                }
                active
            }
        };
        Ok(query_session_locked_state(sid))
    }

    impl super::UnlockBlockingProcess for SystemSessionWorkerProcess {
        fn terminate(&self) {
            SystemSessionWorkerProcess::terminate(self);
        }

        fn wait_exit_timeout(&self, timeout_ms: u32) -> Result<Option<i32>, String> {
            SystemSessionWorkerProcess::wait_exit_timeout(self, timeout_ms)
        }
    }

    impl super::UnlockPreparedSession for PreparedSystemSessionLaunch {
        fn spawn_worker(
            self: Box<Self>,
            exe: &Path,
            flag: &str,
        ) -> Result<Arc<dyn super::UnlockBlockingProcess>, String> {
            let proc_handle = (*self).spawn_unlock_flag(exe, flag)?;
            Ok(Arc::new(proc_handle))
        }
    }

    struct Win32UnlockLaunchDriver;

    impl super::UnlockLaunchDriver for Win32UnlockLaunchDriver {
        fn prepare(&self) -> Result<Option<Box<dyn super::UnlockPreparedSession>>, String> {
            match prepare_system_session_launch()? {
                Some(prep) => Ok(Some(Box::new(prep) as Box<dyn super::UnlockPreparedSession>)),
                None => Ok(None),
            }
        }

        fn spawn_fallback(
            &self,
            exe: &Path,
            flag: &str,
        ) -> Result<Box<dyn super::UnlockAsyncChild>, String> {
            let mut cmd = tokio::process::Command::new(exe);
            cmd.arg(flag)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .kill_on_drop(true)
                .creation_flags(CREATE_NO_WINDOW);
            let child = cmd
                .spawn()
                .map_err(|e| format!("unlock_worker_spawn_failed:{e}"))?;
            Ok(Box::new(child))
        }
    }

    pub async fn run_windows_unlock_worker_flag(
        worker_exe: &Path,
        flag: &str,
        deadline: std::time::Instant,
        cancel_rx: &mut tokio::sync::watch::Receiver<u64>,
    ) -> super::WindowsUnlockRunResult {
        super::run_windows_unlock_driver(
            Arc::new(Win32UnlockLaunchDriver),
            worker_exe,
            flag,
            deadline,
            cancel_rx,
            Duration::from_secs(3),
        )
        .await
    }
}

#[cfg(windows)]
#[allow(unused_imports)]
pub(crate) use win32::{
    active_desktop_user_sid, create_process_as_user_raw, create_restricted_temp_file,
    current_process_session_id, grant_path_access_to_user_sid, has_active_desktop_user_session,
    is_service_process, launch_windows_user_host, launch_windows_user_host_for_session,
    launch_windows_user_host_with_args, prepare_system_session_launch,
    query_console_session_locked, resolve_active_desktop_user_session_id, run_cu_session_proxy_cli,
    run_windows_unlock_worker_flag, spawn_in_active_user_session,
    spawn_piped_in_active_user_session, spawn_piped_in_current_session, spawn_piped_in_session,
    stop_windows_host_processes_for_exe, ActiveUserPipedProcess, ActiveUserProcessGuard,
    OwnedHandle, WindowsHostLaunchOutcome,
};
#[cfg(all(windows, test))]
pub(crate) use win32::is_pid_alive;

#[cfg(any(windows, test))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WindowsUnlockRunOutcome {
    Exited(i32),
    NotLaunched(String),
    FailedAfterLaunch(String),
    TimedOutAfterLaunch,
    CancelledAfterLaunch,
}

#[cfg(any(windows, test))]
pub struct WindowsUnlockRunResult {
    pub outcome: WindowsUnlockRunOutcome,
    pub reaper: Option<tokio::task::JoinHandle<()>>,
}

#[cfg(any(windows, test))]
pub(crate) trait UnlockBlockingProcess: Send + Sync + 'static {
    fn terminate(&self);
    fn wait_exit_timeout(&self, timeout_ms: u32) -> Result<Option<i32>, String>;
}

#[cfg(any(windows, test))]
pub(crate) trait UnlockPreparedSession: Send + 'static {
    fn spawn_worker(
        self: Box<Self>,
        exe: &Path,
        flag: &str,
    ) -> Result<std::sync::Arc<dyn UnlockBlockingProcess>, String>;
}

#[cfg(any(windows, test))]
pub(crate) trait UnlockAsyncChild: Send + 'static {
    fn start_kill(&mut self);
    fn wait<'a>(
        &'a mut self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<i32, String>> + Send + 'a>>;
}

#[cfg(any(windows, test))]
impl UnlockAsyncChild for tokio::process::Child {
    fn start_kill(&mut self) {
        let _ = tokio::process::Child::start_kill(self);
    }

    fn wait<'a>(
        &'a mut self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<i32, String>> + Send + 'a>> {
        Box::pin(async move {
            tokio::process::Child::wait(self)
                .await
                .map(|s| s.code().unwrap_or(1))
                .map_err(|e| format!("unlock_worker_wait_failed:{e}"))
        })
    }
}

#[cfg(any(windows, test))]
pub(crate) trait UnlockLaunchDriver: Send + Sync + 'static {
    fn prepare(&self) -> Result<Option<Box<dyn UnlockPreparedSession>>, String>;
    fn spawn_fallback(
        &self,
        exe: &Path,
        flag: &str,
    ) -> Result<Box<dyn UnlockAsyncChild>, String>;
}

#[cfg(any(windows, test))]
async fn wait_unlock_cancel_changed(cancel_rx: &mut tokio::sync::watch::Receiver<u64>) {
    if cancel_rx.has_changed().unwrap_or(false) {
        return;
    }
    if cancel_rx.changed().await.is_err() {
        std::future::pending::<()>().await;
    }
}

#[cfg(any(windows, test))]
async fn reap_async_child_or_handoff(
    mut child: Box<dyn UnlockAsyncChild>,
    reap_grace: Duration,
) -> Option<tokio::task::JoinHandle<()>> {
    child.start_kill();
    if !reap_grace.is_zero() {
        if let Ok(Ok(_)) = tokio::time::timeout(reap_grace, child.wait()).await {
            return None;
        }
    }
    Some(tokio::spawn(async move {
        loop {
            child.start_kill();
            if child.wait().await.is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }))
}

#[cfg(any(windows, test))]
fn spawn_blocking_process_reaper(
    proc_handle: std::sync::Arc<dyn UnlockBlockingProcess>,
    slot: std::sync::Arc<std::sync::Mutex<Option<std::sync::Arc<dyn UnlockBlockingProcess>>>>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let _ = tokio::task::spawn_blocking(move || loop {
            proc_handle.terminate();
            let t0 = std::time::Instant::now();
            match proc_handle.wait_exit_timeout(200) {
                Ok(Some(_)) => {
                    *slot.lock().unwrap() = None;
                    break;
                }
                Ok(None) => {
                    if t0.elapsed() < Duration::from_millis(10) {
                        std::thread::sleep(Duration::from_millis(15));
                    }
                }
                Err(_) => {
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        })
        .await;
    })
}

#[cfg(any(windows, test))]
pub(crate) async fn run_windows_unlock_driver(
    driver: std::sync::Arc<dyn UnlockLaunchDriver>,
    worker_exe: &Path,
    flag: &str,
    deadline: std::time::Instant,
    cancel_rx: &mut tokio::sync::watch::Receiver<u64>,
    reap_grace: Duration,
) -> WindowsUnlockRunResult {
    use std::sync::{Arc, Mutex as StdMutex};

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum LaunchStage {
        NotLaunched,
        Launching,
        Launched,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum AbortKind {
        None,
        Cancelled,
        TimedOut,
    }

    struct LaunchGate {
        abort_kind: AbortKind,
        stage: LaunchStage,
    }

    enum BlockingRunResult {
        Done(WindowsUnlockRunOutcome),
        NeedsReap {
            proc_handle: Arc<dyn UnlockBlockingProcess>,
            outcome: WindowsUnlockRunOutcome,
        },
    }

    if cancel_rx.has_changed().unwrap_or(false) {
        return WindowsUnlockRunResult {
            outcome: WindowsUnlockRunOutcome::NotLaunched("authority_revoked".to_string()),
            reaper: None,
        };
    }
    if std::time::Instant::now() >= deadline {
        return WindowsUnlockRunResult {
            outcome: WindowsUnlockRunOutcome::NotLaunched("unlock_timeout".to_string()),
            reaper: None,
        };
    }

    let prep_gate = Arc::new(StdMutex::new(LaunchGate {
        abort_kind: AbortKind::None,
        stage: LaunchStage::NotLaunched,
    }));
    let prep_gate_blocking = Arc::clone(&prep_gate);
    let driver_for_prepare = Arc::clone(&driver);
    let mut prepare_handle = tokio::task::spawn_blocking(move || {
        if prep_gate_blocking.lock().unwrap().abort_kind != AbortKind::None {
            return Ok(None);
        }
        driver_for_prepare.prepare()
    });

    let prepare_res = tokio::select! {
        _ = wait_unlock_cancel_changed(cancel_rx) => {
            prep_gate.lock().unwrap().abort_kind = AbortKind::Cancelled;
            let reaper = match tokio::time::timeout(reap_grace, &mut prepare_handle).await {
                Ok(_) => None,
                Err(_) => Some(tokio::spawn(async move {
                    let _ = prepare_handle.await;
                })),
            };
            return WindowsUnlockRunResult {
                outcome: WindowsUnlockRunOutcome::NotLaunched("authority_revoked".to_string()),
                reaper,
            };
        }
        _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
            prep_gate.lock().unwrap().abort_kind = AbortKind::TimedOut;
            let reaper = match tokio::time::timeout(reap_grace, &mut prepare_handle).await {
                Ok(_) => None,
                Err(_) => Some(tokio::spawn(async move {
                    let _ = prepare_handle.await;
                })),
            };
            return WindowsUnlockRunResult {
                outcome: WindowsUnlockRunOutcome::NotLaunched("unlock_timeout".to_string()),
                reaper,
            };
        }
        res = &mut prepare_handle => match res {
            Ok(Ok(prepared)) => prepared,
            Ok(Err(e)) => {
                return WindowsUnlockRunResult {
                    outcome: WindowsUnlockRunOutcome::NotLaunched(e),
                    reaper: None,
                };
            }
            Err(e) => {
                return WindowsUnlockRunResult {
                    outcome: WindowsUnlockRunOutcome::NotLaunched(format!(
                        "unlock_prepare_join_failed:{e}"
                    )),
                    reaper: None,
                };
            }
        }
    };

    if let Some(prepared) = prepare_res {
        if cancel_rx.has_changed().unwrap_or(false) {
            return WindowsUnlockRunResult {
                outcome: WindowsUnlockRunOutcome::NotLaunched("authority_revoked".to_string()),
                reaper: None,
            };
        }
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            return WindowsUnlockRunResult {
                outcome: WindowsUnlockRunOutcome::NotLaunched("unlock_timeout".to_string()),
                reaper: None,
            };
        }

        let timeout_ms = remaining.as_millis().clamp(1, u32::MAX as u128) as u32;
        let exe_for_blocking = worker_exe.to_path_buf();
        let flag_for_blocking = flag.to_string();
        let gate = Arc::new(StdMutex::new(LaunchGate {
            abort_kind: AbortKind::None,
            stage: LaunchStage::NotLaunched,
        }));
        let active_proc: Arc<StdMutex<Option<Arc<dyn UnlockBlockingProcess>>>> =
            Arc::new(StdMutex::new(None));
        let blocking_gate = Arc::clone(&gate);
        let blocking_proc = Arc::clone(&active_proc);
        let inline_check_ms = reap_grace.min(Duration::from_millis(50)).as_millis() as u32;

        let mut join_handle = tokio::task::spawn_blocking(move || -> BlockingRunResult {
            {
                let mut g = blocking_gate.lock().unwrap();
                match g.abort_kind {
                    AbortKind::Cancelled => {
                        return BlockingRunResult::Done(WindowsUnlockRunOutcome::NotLaunched(
                            "authority_revoked".to_string(),
                        ));
                    }
                    AbortKind::TimedOut => {
                        return BlockingRunResult::Done(WindowsUnlockRunOutcome::NotLaunched(
                            "unlock_timeout".to_string(),
                        ));
                    }
                    AbortKind::None => {
                        g.stage = LaunchStage::Launching;
                    }
                }
            }

            let proc_handle = match prepared.spawn_worker(&exe_for_blocking, &flag_for_blocking) {
                Ok(p) => p,
                Err(e) => {
                    blocking_gate.lock().unwrap().stage = LaunchStage::NotLaunched;
                    return BlockingRunResult::Done(WindowsUnlockRunOutcome::NotLaunched(e));
                }
            };

            *blocking_proc.lock().unwrap() = Some(Arc::clone(&proc_handle));
            let abort_now = {
                let mut g = blocking_gate.lock().unwrap();
                g.stage = LaunchStage::Launched;
                g.abort_kind
            };
            if abort_now != AbortKind::None {
                proc_handle.terminate();
            }

            match proc_handle.wait_exit_timeout(timeout_ms) {
                Ok(Some(code)) => {
                    *blocking_proc.lock().unwrap() = None;
                    let outcome = match blocking_gate.lock().unwrap().abort_kind {
                        AbortKind::None => WindowsUnlockRunOutcome::Exited(code),
                        AbortKind::Cancelled => WindowsUnlockRunOutcome::CancelledAfterLaunch,
                        AbortKind::TimedOut => WindowsUnlockRunOutcome::TimedOutAfterLaunch,
                    };
                    BlockingRunResult::Done(outcome)
                }
                Ok(None) => {
                    proc_handle.terminate();
                    let abort_kind = blocking_gate.lock().unwrap().abort_kind;
                    let outcome = match abort_kind {
                        AbortKind::Cancelled => WindowsUnlockRunOutcome::CancelledAfterLaunch,
                        AbortKind::TimedOut | AbortKind::None => {
                            WindowsUnlockRunOutcome::TimedOutAfterLaunch
                        }
                    };
                    if inline_check_ms > 0 {
                        if let Ok(Some(_)) = proc_handle.wait_exit_timeout(inline_check_ms) {
                            *blocking_proc.lock().unwrap() = None;
                            return BlockingRunResult::Done(outcome);
                        }
                    }
                    BlockingRunResult::NeedsReap {
                        proc_handle,
                        outcome,
                    }
                }
                Err(e) => {
                    proc_handle.terminate();
                    let abort_kind = blocking_gate.lock().unwrap().abort_kind;
                    let outcome = match abort_kind {
                        AbortKind::Cancelled => WindowsUnlockRunOutcome::CancelledAfterLaunch,
                        AbortKind::TimedOut => WindowsUnlockRunOutcome::TimedOutAfterLaunch,
                        AbortKind::None => WindowsUnlockRunOutcome::FailedAfterLaunch(e),
                    };
                    if inline_check_ms > 0 {
                        if let Ok(Some(_)) = proc_handle.wait_exit_timeout(inline_check_ms) {
                            *blocking_proc.lock().unwrap() = None;
                            return BlockingRunResult::Done(outcome);
                        }
                    }
                    BlockingRunResult::NeedsReap {
                        proc_handle,
                        outcome,
                    }
                }
            }
        });

        fn finalize_joined(
            res: Result<BlockingRunResult, tokio::task::JoinError>,
            gate: &Arc<StdMutex<LaunchGate>>,
            active_proc: &Arc<StdMutex<Option<Arc<dyn UnlockBlockingProcess>>>>,
            fallback_abort: AbortKind,
        ) -> WindowsUnlockRunResult {
            match res {
                Ok(BlockingRunResult::Done(outcome)) => WindowsUnlockRunResult {
                    outcome,
                    reaper: None,
                },
                Ok(BlockingRunResult::NeedsReap {
                    proc_handle,
                    outcome,
                }) => WindowsUnlockRunResult {
                    outcome,
                    reaper: Some(spawn_blocking_process_reaper(
                        proc_handle,
                        Arc::clone(active_proc),
                    )),
                },
                Err(e) => {
                    let stage = gate.lock().unwrap().stage;
                    let remaining_proc = active_proc.lock().unwrap().clone();
                    if stage == LaunchStage::NotLaunched && remaining_proc.is_none() {
                        WindowsUnlockRunResult {
                            outcome: WindowsUnlockRunOutcome::NotLaunched(format!(
                                "unlock_worker_join_failed:{e}"
                            )),
                            reaper: None,
                        }
                    } else {
                        let reaper = remaining_proc.map(|p| {
                            spawn_blocking_process_reaper(p, Arc::clone(active_proc))
                        });
                        let outcome = match fallback_abort {
                            AbortKind::Cancelled => WindowsUnlockRunOutcome::CancelledAfterLaunch,
                            AbortKind::TimedOut => WindowsUnlockRunOutcome::TimedOutAfterLaunch,
                            AbortKind::None => WindowsUnlockRunOutcome::FailedAfterLaunch(format!(
                                "unlock_worker_join_failed:{e}"
                            )),
                        };
                        WindowsUnlockRunResult { outcome, reaper }
                    }
                }
            }
        }

        async fn abort_driver_and_wait(
            abort_kind: AbortKind,
            mut join_handle: tokio::task::JoinHandle<BlockingRunResult>,
            gate: Arc<StdMutex<LaunchGate>>,
            active_proc: Arc<StdMutex<Option<Arc<dyn UnlockBlockingProcess>>>>,
            reap_grace: Duration,
        ) -> WindowsUnlockRunResult {
            let stage_at_abort = {
                let mut g = gate.lock().unwrap();
                g.abort_kind = abort_kind;
                g.stage
            };
            let proc_to_terminate = active_proc.lock().unwrap().as_ref().cloned();
            if let Some(proc_handle) = proc_to_terminate {
                proc_handle.terminate();
            }
            match tokio::time::timeout(reap_grace, &mut join_handle).await {
                Ok(res) => finalize_joined(res, &gate, &active_proc, abort_kind),
                Err(_) => {
                    let stage_now = gate.lock().unwrap().stage;
                    let outcome = if stage_now == LaunchStage::NotLaunched
                        && stage_at_abort == LaunchStage::NotLaunched
                        && active_proc.lock().unwrap().is_none()
                    {
                        match abort_kind {
                            AbortKind::Cancelled => {
                                WindowsUnlockRunOutcome::NotLaunched("authority_revoked".to_string())
                            }
                            AbortKind::TimedOut | AbortKind::None => {
                                WindowsUnlockRunOutcome::NotLaunched("unlock_timeout".to_string())
                            }
                        }
                    } else {
                        match abort_kind {
                            AbortKind::Cancelled => WindowsUnlockRunOutcome::CancelledAfterLaunch,
                            AbortKind::TimedOut | AbortKind::None => {
                                WindowsUnlockRunOutcome::TimedOutAfterLaunch
                            }
                        }
                    };
                    let active_proc_reap = Arc::clone(&active_proc);
                    let reaper = tokio::spawn(async move {
                        let joined = join_handle.await;
                        match joined {
                            Ok(BlockingRunResult::NeedsReap { proc_handle, .. }) => {
                                let _ = spawn_blocking_process_reaper(proc_handle, active_proc_reap)
                                    .await;
                            }
                            Ok(BlockingRunResult::Done(_)) => {}
                            Err(_) => {
                                let remaining_proc = active_proc_reap.lock().unwrap().clone();
                                if let Some(p) = remaining_proc {
                                    let _ = spawn_blocking_process_reaper(p, active_proc_reap)
                                        .await;
                                }
                            }
                        }
                    });
                    WindowsUnlockRunResult {
                        outcome,
                        reaper: Some(reaper),
                    }
                }
            }
        }

        return tokio::select! {
            _ = wait_unlock_cancel_changed(cancel_rx) => {
                abort_driver_and_wait(
                    AbortKind::Cancelled,
                    join_handle,
                    Arc::clone(&gate),
                    Arc::clone(&active_proc),
                    reap_grace,
                ).await
            }
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
                abort_driver_and_wait(
                    AbortKind::TimedOut,
                    join_handle,
                    Arc::clone(&gate),
                    Arc::clone(&active_proc),
                    reap_grace,
                ).await
            }
            res = &mut join_handle => {
                finalize_joined(res, &gate, &active_proc, AbortKind::None)
            }
        };
    }

    if cancel_rx.has_changed().unwrap_or(false) {
        return WindowsUnlockRunResult {
            outcome: WindowsUnlockRunOutcome::NotLaunched("authority_revoked".to_string()),
            reaper: None,
        };
    }
    if std::time::Instant::now() >= deadline {
        return WindowsUnlockRunResult {
            outcome: WindowsUnlockRunOutcome::NotLaunched("unlock_timeout".to_string()),
            reaper: None,
        };
    }

    let mut child = match driver.spawn_fallback(worker_exe, flag) {
        Ok(c) => c,
        Err(e) => {
            return WindowsUnlockRunResult {
                outcome: WindowsUnlockRunOutcome::NotLaunched(e),
                reaper: None,
            };
        }
    };

    tokio::select! {
        _ = wait_unlock_cancel_changed(cancel_rx) => {
            let reaper = reap_async_child_or_handoff(child, reap_grace).await;
            WindowsUnlockRunResult {
                outcome: WindowsUnlockRunOutcome::CancelledAfterLaunch,
                reaper,
            }
        }
        _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
            let reaper = reap_async_child_or_handoff(child, reap_grace).await;
            WindowsUnlockRunResult {
                outcome: WindowsUnlockRunOutcome::TimedOutAfterLaunch,
                reaper,
            }
        }
        wait_res = child.wait() => {
            match wait_res {
                Ok(code) => WindowsUnlockRunResult {
                    outcome: WindowsUnlockRunOutcome::Exited(code),
                    reaper: None,
                },
                Err(e) => {
                    let reaper = reap_async_child_or_handoff(child, reap_grace).await;
                    WindowsUnlockRunResult {
                        outcome: WindowsUnlockRunOutcome::FailedAfterLaunch(e),
                        reaper,
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn resolves_console_session_plan_matching_start_system_in_session_contract() {
        // 1. Active user session matching active console is chosen directly on winsta0\default.
        let sessions = vec![
            WtsSessionCandidate {
                session_id: 0,
                state: WtsSessionState::Active,
                has_user_token: true,
            },
            WtsSessionCandidate {
                session_id: 2,
                state: WtsSessionState::Disconnected,
                has_user_token: true,
            },
            WtsSessionCandidate {
                session_id: 1,
                state: WtsSessionState::Active,
                has_user_token: true,
            },
        ];
        let plan = select_console_session_plan(&sessions, 1).expect("active session 1");
        assert_eq!(plan, ConsoleSessionPlan::InteractiveDefault { session_id: 1 });
        assert_eq!(plan.desktop(), ACTIVE_USER_DESKTOP);
        assert!(!plan.secure_console());
        assert!(!plan.requires_tscon_reconnect());

        // 2. Single active user session works even when active_console_session_id differs or is locked.
        let single_active = vec![WtsSessionCandidate {
            session_id: 3,
            state: WtsSessionState::Active,
            has_user_token: true,
        }];
        let plan2 = select_console_session_plan(&single_active, 0xFFFF_FFFF)
            .expect("single active session allowed");
        assert_eq!(plan2, ConsoleSessionPlan::InteractiveDefault { session_id: 3 });

        // 3. Multiple active user sessions with invalid/non-matching console ID fail ambiguously.
        let multi_active = vec![
            WtsSessionCandidate {
                session_id: 1,
                state: WtsSessionState::Active,
                has_user_token: true,
            },
            WtsSessionCandidate {
                session_id: 3,
                state: WtsSessionState::Active,
                has_user_token: true,
            },
        ];
        assert_eq!(
            select_console_session_plan(&multi_active, 0xFFFF_FFFF).unwrap_err(),
            "ambiguous_active_user_sessions"
        );
        assert_eq!(
            select_console_session_plan(&multi_active, 3).unwrap(),
            ConsoleSessionPlan::InteractiveDefault { session_id: 3 }
        );

        // 4. Connected console candidate with user token runs on winsta0\default without tscon.
        let connected_console = vec![WtsSessionCandidate {
            session_id: 2,
            state: WtsSessionState::Connected,
            has_user_token: true,
        }];
        let plan_conn = select_console_session_plan(&connected_console, 2).unwrap();
        assert_eq!(
            plan_conn,
            ConsoleSessionPlan::InteractiveDefault { session_id: 2 }
        );
        assert!(!plan_conn.requires_tscon_reconnect());

        // 5. Disconnected single user session (e.g. after mstsc) selects tscon reconnect to console.
        let disconnected_non_console = vec![WtsSessionCandidate {
            session_id: 4,
            state: WtsSessionState::Disconnected,
            has_user_token: true,
        }];
        let plan_disc = select_console_session_plan(&disconnected_non_console, 1).unwrap();
        assert_eq!(
            plan_disc,
            ConsoleSessionPlan::ReconnectDisconnectedToDefault { session_id: 4 }
        );
        assert_eq!(plan_disc.desktop(), ACTIVE_USER_DESKTOP);
        assert!(!plan_disc.secure_console());
        assert!(plan_disc.requires_tscon_reconnect());

        // Multiple disconnected user sessions fail closed so we never hijack another user's desktop.
        let multi_disc = vec![
            WtsSessionCandidate {
                session_id: 4,
                state: WtsSessionState::Disconnected,
                has_user_token: true,
            },
            WtsSessionCandidate {
                session_id: 5,
                state: WtsSessionState::Disconnected,
                has_user_token: true,
            },
        ];
        assert_eq!(
            select_console_session_plan(&multi_disc, 1).unwrap_err(),
            "ambiguous_disconnected_user_sessions"
        );

        // 6. Lock/sign-in screen with no authenticated user session falls back to Winlogon + --secure-console.
        let winlogon_only = vec![WtsSessionCandidate {
            session_id: 1,
            state: WtsSessionState::Connected,
            has_user_token: false,
        }];
        let plan_wl = select_console_session_plan(&winlogon_only, 1).unwrap();
        assert_eq!(
            plan_wl,
            ConsoleSessionPlan::SecureConsoleWinlogon { session_id: 1 }
        );
        assert_eq!(plan_wl.desktop(), WINLOGON_DESKTOP);
        assert!(plan_wl.secure_console());
        assert!(!plan_wl.requires_tscon_reconnect());

        // 7. Invalid console ID and no candidates fails cleanly.
        assert_eq!(
            select_console_session_plan(&[], 0).unwrap_err(),
            "no_target_desktop_session"
        );
        assert_eq!(
            select_console_session_plan(&[], 0xFFFF_FFFF).unwrap_err(),
            "no_target_desktop_session"
        );
    }

    #[test]
    fn system_pipe_sddl_grants_strictly_system_and_admins_and_rejects_ordinary_users() {
        assert_eq!(SYSTEM_PIPE_SECURITY_SDDL, "D:P(A;;GA;;;SY)(A;;GA;;;BA)");
        assert!(is_authorized_system_pipe_principal("S-1-5-18"));
        assert!(is_authorized_system_pipe_principal("S-1-5-32-544"));
        for rejected in [
            "S-1-5-21-1000000000-2000000000-3000000000-1001",
            "S-1-5-11",
            "S-1-1-0",
            "S-1-5-19",
            "S-1-5-20",
            "",
        ] {
            assert!(!is_authorized_system_pipe_principal(rejected));
        }

        let user_sid = "S-1-5-21-1000000000-2000000000-3000000000-1001";
        let other_sid = "S-1-5-21-1000000000-2000000000-3000000000-1002";
        let sddl = build_pipe_security_sddl(user_sid).expect("concrete user SID should pass");
        assert!(sddl.starts_with(SYSTEM_PIPE_SECURITY_SDDL));
        assert!(is_authorized_pipe_principal(user_sid, user_sid));
        assert!(!is_authorized_pipe_principal(user_sid, other_sid));

        let file_sddl_user = build_restricted_file_security_sddl(user_sid).expect("user file SDDL");
        assert_eq!(
            file_sddl_user,
            format!("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{user_sid})")
        );
        let file_sddl_sys = build_restricted_file_security_sddl(LOCAL_SYSTEM_SID).expect("SYSTEM file SDDL");
        assert_eq!(file_sddl_sys, SYSTEM_PIPE_SECURITY_SDDL);
        assert!(build_restricted_file_security_sddl("S-1-1-0").is_err());
        assert!(build_restricted_file_security_sddl("S-1-5-11").is_err());
    }

    #[test]
    fn quotes_windows_worker_command_line_with_optional_secure_console() {
        let exe = Path::new(r"C:\Program Files\IM.codes\imcodes-remote-desktop-worker.exe");
        let pipe = r"\\.\pipe\imcodes-rd-1234";
        let cmd_default = build_worker_command_line(exe, pipe, "abc_123", false);
        assert_eq!(
            cmd_default,
            r#""C:\Program Files\IM.codes\imcodes-remote-desktop-worker.exe" --pipe \\.\pipe\imcodes-rd-1234 --nonce abc_123"#
        );
        assert!(!cmd_default.contains("--secure-console"));

        let cmd_secure = build_worker_command_line(exe, pipe, "abc_123", true);
        assert_eq!(
            cmd_secure,
            r#""C:\Program Files\IM.codes\imcodes-remote-desktop-worker.exe" --pipe \\.\pipe\imcodes-rd-1234 --nonce abc_123 --secure-console"#
        );
        assert_eq!(quote_windows_arg(r"a b\"), r#""a b\\""#);
        assert_eq!(quote_windows_arg(r#"x"y"#), r#""x\"y""#);
        assert_eq!(quote_windows_arg(""), r#""""#);
    }

    #[test]
    fn firewall_planner_preserves_custom_admin_deny_and_same_name_other_program_rules() {
        let target_exe = r"C:\ProgramData\imcodes-node\remote-desktop-worker\win32-x64\imcodes-remote-desktop-worker.exe";
        let unrelated_exe = r"D:\CorpTools\imcodes-remote-desktop-worker.exe";

        // Case 1: Simulated table with:
        // - Windows auto-generated Query User Block rules for our exact exe -> MUST remove
        // - Unrelated program sharing the exact DisplayName AND Name -> MUST preserve untouched
        // - Stale IM.codes rule on different profile -> MUST refresh via scoped path rule
        let rules_with_query_user = vec![
            FirewallRuleSnapshot {
                name: format!("TCP Query User{{11111111-2222-3333-4444-555555555555}}{target_exe}"),
                display_name: "imcodes-remote-desktop-worker".to_string(),
                description: String::new(),
                program: Some(target_exe.to_string()),
                direction_inbound: true,
                action_allow: false,
                enabled: true,
                profile_any: false,
                protocol_any: false,
            },
            FirewallRuleSnapshot {
                name: format!("UDP Query User{{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}}{target_exe}"),
                display_name: "imcodes-remote-desktop-worker".to_string(),
                description: String::new(),
                program: Some(target_exe.to_string()),
                direction_inbound: true,
                action_allow: false,
                enabled: true,
                profile_any: false,
                protocol_any: false,
            },
            FirewallRuleSnapshot {
                name: "imcodes-remote-desktop-worker".to_string(),
                display_name: "imcodes-remote-desktop-worker".to_string(),
                description: "Corp app".to_string(),
                program: Some(unrelated_exe.to_string()),
                direction_inbound: true,
                action_allow: false,
                enabled: true,
                profile_any: true,
                protocol_any: true,
            },
        ];
        let plan1 = plan_windows_firewall_reconcile(&rules_with_query_user, target_exe);
        assert_eq!(plan1.remove_rule_names.len(), 2);
        assert!(plan1.remove_rule_names[0].starts_with("TCP Query User{"));
        assert!(plan1.remove_rule_names[1].starts_with("UDP Query User{"));
        assert!(plan1
            .remove_rule_names
            .iter()
            .all(|n| n != "imcodes-remote-desktop-worker"));
        assert!(plan1.ensure_allow_rule);
        assert!(plan1.allow_rule_name.starts_with("imcodes-remote-desktop-worker-"));
        assert!(plan1.blocking_admin_conflicts.is_empty());

        // Case 2: Explicit administrator custom deny rule on exact target_exe (NOT Query User)
        // MUST be preserved untouched and reported in blocking_admin_conflicts; no Allow rule forced.
        let rules_with_admin_deny = vec![FirewallRuleSnapshot {
            name: "CorpPolicy_BlockRemoteDesktop".to_string(),
            display_name: "Block IM.codes RD".to_string(),
            description: "IT policy".to_string(),
            program: Some(target_exe.to_string()),
            direction_inbound: true,
            action_allow: false,
            enabled: true,
            profile_any: true,
            protocol_any: true,
        }];
        let plan2 = plan_windows_firewall_reconcile(&rules_with_admin_deny, target_exe);
        assert!(plan2.remove_rule_names.is_empty());
        assert!(!plan2.ensure_allow_rule);
        assert_eq!(
            plan2.blocking_admin_conflicts,
            vec!["CorpPolicy_BlockRemoteDesktop".to_string()]
        );

        // Case 3: Idempotent steady-state when clean Inbound Allow already exists -> no-op.
        let clean_rules = vec![FirewallRuleSnapshot {
            name: "imcodes-remote-desktop-worker".to_string(),
            display_name: "imcodes-remote-desktop-worker".to_string(),
            description: WINDOWS_RD_FIREWALL_RULE_DESCRIPTION.to_string(),
            program: Some(target_exe.to_ascii_lowercase()),
            direction_inbound: true,
            action_allow: true,
            enabled: true,
            profile_any: true,
            protocol_any: true,
        }];
        let plan3 = plan_windows_firewall_reconcile(&clean_rules, target_exe);
        assert!(plan3.remove_rule_names.is_empty());
        assert!(!plan3.ensure_allow_rule);
        assert!(plan3.blocking_admin_conflicts.is_empty());

        // Case 4: Verify generated PowerShell script enforces the same invariants cleanly.
        let script = build_windows_firewall_ensure_script();
        assert!(script.contains("$env:IMCODES_FW_EXE"));
        assert!(script.contains("^(TCP|UDP) Query User\\{"));
        assert!(script.contains("Get-NetFirewallApplicationFilter"));
        assert!(script.contains("Remove-NetFirewallRule -Name $rid"));
        assert!(script.contains("IMCODES_FW_CONFLICT:"));
        assert!(script.contains("FirewallControlPanel\\.dll"));
        assert!(!script.contains("FwPolicy2"));
    }

    #[test]
    fn worker_log_helper_creates_appends_rotates_and_records_host_jsonl_events() {
        let dir = std::env::temp_dir().join(format!("rd_win_log_{}", Uuid::new_v4()));
        let log_path = worker_log_path(&dir);
        assert_eq!(
            log_path,
            dir.join("logs").join("remote-desktop-worker.log")
        );

        append_worker_diagnostic_event(
            &dir,
            "spawn_verified",
            serde_json::json!({ "pid": 4242, "desktop": r"winsta0\default" }),
        );
        append_worker_diagnostic_event(
            &dir,
            "handshake_ready",
            serde_json::json!({ "pid": 4242 }),
        );
        let contents = fs::read_to_string(&log_path).unwrap();
        let lines: Vec<serde_json::Value> = contents
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["event"], "spawn_verified");
        assert_eq!(lines[0]["pid"], 4242);
        assert_eq!(lines[1]["event"], "handshake_ready");

        // Exceed 1 MiB threshold -> next append rotates cleanly to .log.1 BEFORE writing
        fs::write(&log_path, vec![b'x'; (WORKER_LOG_MAX_BYTES as usize) - 10]).unwrap();
        append_worker_diagnostic_event(
            &dir,
            "post_rotate",
            serde_json::json!({ "pid": 4242 }),
        );
        assert!(log_path.with_extension("log.1").is_file());
        let active = fs::read_to_string(&log_path).unwrap();
        assert!(active.contains("post_rotate"));
        assert!(fs::metadata(&log_path).unwrap().len() <= WORKER_LOG_MAX_BYTES);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cu_session_proxy_spec_roundtrips_json_with_pipe_acl_constants() {
        let spec = CuSessionProxySpec {
            nonce: "nonce-123".to_string(),
            executable: r"C:\Windows\System32\cmd.exe".to_string(),
            args: vec!["/c".to_string(), "echo hi".to_string()],
            raw_args_suffix: Some(r#"/s /c "echo hi""#.to_string()),
            working_dir: Some(r"C:\Users\alice".to_string()),
            extra_env: vec![("FOO".to_string(), "bar".to_string())],
            hidden: true,
            stdout_pipe: r"\\.\pipe\imcodes-cu-out".to_string(),
            stderr_pipe: r"\\.\pipe\imcodes-cu-err".to_string(),
            stdin_pipe: Some(r"\\.\pipe\imcodes-cu-in".to_string()),
        };
        let wire = serde_json::to_string(&spec).unwrap();
        let parsed: CuSessionProxySpec = serde_json::from_str(&wire).unwrap();
        assert_eq!(parsed, spec);
        assert_eq!(CU_SESSION_PROXY_FLAG, "--cu-session-proxy");
        assert_eq!(CU_SESSION_NONCE_ENV, "IMCODES_CU_SESSION_NONCE");
        let sddl = build_pipe_security_sddl("S-1-5-21-1000-2000-3000-1001").unwrap();
        assert!(sddl.contains("S-1-5-21-1000-2000-3000-1001"));
    }

    #[tokio::test]
    async fn cu_proxy_shared_ctl_reader_preserves_coalesced_ready_and_exit_frame_and_rejects_early_eof() {
        use tokio::io::{AsyncWriteExt, BufReader};

        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        // 1. Short command coalescing `ready` + `exitCode` into a single pipe chunk MUST retain exitCode.
        let (client_rw, mut proxy_rw) = tokio::io::duplex(4096);
        proxy_rw
            .write_all(b"{\"ready\":true}\n{\"exitCode\":7}\n")
            .await
            .unwrap();
        drop(proxy_rw);
        let mut reader = BufReader::new(client_rw);
        read_cu_proxy_ctl_ready(&mut reader, deadline).await.unwrap();
        let code = read_cu_proxy_exit_frame(&mut reader, deadline).await.unwrap();
        assert_eq!(code, 7);

        // 2. Early EOF without exit frame MUST fail closed rather than returning None / ok.
        let (client_eof, mut proxy_eof) = tokio::io::duplex(4096);
        proxy_eof.write_all(b"{\"ready\":true}\n").await.unwrap();
        drop(proxy_eof);
        let mut eof_reader = BufReader::new(client_eof);
        read_cu_proxy_ctl_ready(&mut eof_reader, deadline).await.unwrap();
        let err = read_cu_proxy_exit_frame(&mut eof_reader, deadline).await.unwrap_err();
        assert_eq!(err.0, "active_user_session_proxy_exited_early");
        assert!(!err.1);

        // 3. Malformed exit frame MUST fail closed.
        let (client_bad, mut proxy_bad) = tokio::io::duplex(4096);
        proxy_bad
            .write_all(b"{\"ready\":true}\nnot-json\n")
            .await
            .unwrap();
        drop(proxy_bad);
        let mut bad_reader = BufReader::new(client_bad);
        read_cu_proxy_ctl_ready(&mut bad_reader, deadline).await.unwrap();
        let bad_err = read_cu_proxy_exit_frame(&mut bad_reader, deadline).await.unwrap_err();
        assert_eq!(bad_err.0, "active_user_session_bad_exit_frame");
        assert!(!bad_err.1);
    }

    #[cfg(windows)]
    #[test]
    fn cu_session_proxy_test_runner() {
        if let Ok(pipe) = std::env::var("IMCODES_CU_SESSION_PROXY_TEST_PIPE") {
            let code = super::run_cu_session_proxy_cli(&pipe);
            std::process::exit(code);
        }
    }

    #[tokio::test]
    async fn cu_proxy_handshake_shares_absolute_deadline_and_rejects_expired_spec_send() {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

        let sample_spec = CuSessionProxySpec {
            nonce: "nonce_123".to_string(),
            executable: "cmd.exe".to_string(),
            args: vec!["/c".to_string(), "echo".to_string()],
            raw_args_suffix: None,
            working_dir: None,
            extra_env: Vec::new(),
            hidden: true,
            stdout_pipe: r"\\.\pipe\out".to_string(),
            stderr_pipe: r"\\.\pipe\err".to_string(),
            stdin_pipe: None,
        };

        // 1. Expired deadline must fail immediately before writing spec bytes.
        let (mut expired_client, mut expired_peer) = tokio::io::duplex(4096);
        let expired_deadline = std::time::Instant::now() - std::time::Duration::from_millis(5);
        let expired_err = write_cu_proxy_spec(&mut expired_client, &sample_spec, expired_deadline)
            .await
            .unwrap_err();
        assert_eq!(expired_err, "active_user_session_pipe_write_timeout");
        drop(expired_client);
        let mut drained = Vec::new();
        expired_peer.read_to_end(&mut drained).await.unwrap();
        assert!(
            drained.is_empty(),
            "expired deadline must not write proxy spec bytes: {drained:?}"
        );

        // 2. Budget consumed during early startup reduces handshake budget (no deadline reset).
        let (mut client_rw, proxy_rw) = tokio::io::duplex(4096);
        let t0 = std::time::Instant::now();
        let shared_deadline = t0 + std::time::Duration::from_millis(250);
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;

        let proxy_task = tokio::spawn(async move {
            let mut pr = BufReader::new(proxy_rw);
            let mut line = String::new();
            pr.read_line(&mut line).await.unwrap();
            // Simulate slow handshake exceeding remaining ~100ms budget, though < 250ms standalone.
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            let _ = pr.into_inner().write_all(b"{\"ready\":true}\n").await;
        });

        write_cu_proxy_spec(&mut client_rw, &sample_spec, shared_deadline)
            .await
            .expect("spec write within remaining ~100ms budget should succeed");
        let mut client_reader = BufReader::new(client_rw);
        let ready_err = read_cu_proxy_ctl_ready(&mut client_reader, shared_deadline)
            .await
            .unwrap_err();
        assert_eq!(ready_err, "active_user_session_ready_timeout");
        let elapsed = t0.elapsed();
        assert!(
            elapsed < std::time::Duration::from_millis(330),
            "handshake reset deadline instead of honoring shared budget: {elapsed:?}"
        );
        drop(client_reader);
        let _ = proxy_task.await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn spawn_piped_in_current_session_enforces_consumed_deadline_and_cleans_up_proxy() {
        // 1. Pre-consumed deadline fails immediately before launching proxy.
        let expired_deadline = std::time::Instant::now() - std::time::Duration::from_millis(5);
        let exe = Path::new(r"C:\Windows\System32\cmd.exe");
        let args = vec!["/c".to_string(), "echo".to_string(), "hi".to_string()];
        let err = match spawn_piped_in_current_session(
            exe,
            &args,
            None,
            None,
            true,
            false,
            &[],
            expired_deadline,
        )
        .await
        {
            Ok(_) => panic!("expired deadline must fail before spawning proxy"),
            Err(e) => e,
        };
        assert_eq!(err, "active_user_session_pipe_connect_timeout");

        // 2. Tight remaining budget does not get reset by proxy startup/handshake.
        let t0 = std::time::Instant::now();
        let tight_deadline = t0 + std::time::Duration::from_millis(180);
        tokio::time::sleep(std::time::Duration::from_millis(165)).await;
        let tight_res = spawn_piped_in_current_session(
            exe,
            &args,
            None,
            None,
            true,
            false,
            &[],
            tight_deadline,
        )
        .await;
        assert!(
            t0.elapsed() < std::time::Duration::from_millis(260),
            "spawn_piped_in_current_session exceeded original deadline: {:?}",
            t0.elapsed()
        );
        drop(tight_res);
    }

    #[cfg(windows)]
    #[test]
    fn create_restricted_temp_file_applies_protected_dacl_before_writing_bytes() {
        let dir = std::env::temp_dir().join(format!("rd_win_acl_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let tmp_path = dir.join("local_password_state.json.tmp");
        let mut file = create_restricted_temp_file(&tmp_path).expect("create restricted temp file");
        std::io::Write::write_all(&mut file, b"{\"hosts\":{}}").unwrap();
        drop(file);

        // Creating the same path a second time must fail with AlreadyExists (CREATE_NEW).
        assert!(create_restricted_temp_file(&tmp_path).is_err());

        let out = std::process::Command::new("icacls")
            .arg(&tmp_path)
            .output()
            .expect("run icacls");
        assert!(out.status.success());
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(stdout.contains("NT AUTHORITY\\SYSTEM"), "{stdout}");
        assert!(stdout.contains("BUILTIN\\Administrators"), "{stdout}");
        assert!(!stdout.contains("Everyone"), "{stdout}");
        assert!(!stdout.contains("Authenticated Users"), "{stdout}");
        assert!(!stdout.contains("BUILTIN\\Users"), "{stdout}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn rd_firewall_ensure_cache_coalesces_inflight_retries_after_failure_and_caches_verified() {
        static TEST_CACHE: std::sync::OnceLock<RdFirewallEnsureCache> =
            std::sync::OnceLock::new();
        let cache = TEST_CACHE.get_or_init(RdFirewallEnsureCache::new);

        assert!(cache.begin(Path::new("")).is_none());

        let exe_a = Path::new(r"C:\ProgramData\IM.codes\rd\imcodes-remote-desktop-worker.exe");
        let exe_b = Path::new(r"C:\ProgramData\IM.codes\rd-v2\imcodes-remote-desktop-worker.exe");

        // 1. Concurrent callers for the same path coalesce while InFlight, and failure clears state for retry.
        let started = std::sync::Arc::new(tokio::sync::Notify::new());
        let gate = std::sync::Arc::new(tokio::sync::Notify::new());
        let runs = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));

        let started_bg = std::sync::Arc::clone(&started);
        let gate_bg = std::sync::Arc::clone(&gate);
        let runs_bg = std::sync::Arc::clone(&runs);
        let handle = ensure_windows_rd_firewall_allowed_with(cache, exe_a, move |_| async move {
            runs_bg.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            started_bg.notify_one();
            gate_bg.notified().await;
            false // Simulate timeout / PowerShell failure.
        })
        .await
        .expect("first call spawns");
        started.notified().await;
        assert_eq!(cache.state(exe_a), Some(RdFirewallEnsureState::InFlight));

        // Second concurrent connection coalesces without launching a duplicate PowerShell.
        let second = ensure_windows_rd_firewall_allowed_with(cache, exe_a, |_| async { true }).await;
        assert!(second.is_none());
        assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Distinct path runs independently.
        let handle_b = ensure_windows_rd_firewall_allowed_with(cache, exe_b, |_| async { true })
            .await
            .expect("distinct exe_b spawns");
        handle_b.await.unwrap();
        assert_eq!(cache.state(exe_b), Some(RdFirewallEnsureState::Verified));

        // Complete exe_a as failed -> entry cleared so subsequent connection retries.
        gate.notify_one();
        handle.await.unwrap();
        assert_eq!(cache.state(exe_a), None);

        // 2. Retry succeeds -> becomes Verified and subsequent calls skip re-running.
        let retry_handle = ensure_windows_rd_firewall_allowed_with(cache, exe_a, |_| async { true })
            .await
            .expect("failed exe_a must retry on next connection");
        retry_handle.await.unwrap();
        assert_eq!(cache.state(exe_a), Some(RdFirewallEnsureState::Verified));

        let cached_skip = ensure_windows_rd_firewall_allowed_with(cache, exe_a, |_| async { true }).await;
        assert!(cached_skip.is_none());

        // 3. Admin-block conflict (exit 0 with IMCODES_FW_CONFLICT) must remain retryable (!Verified)
        // so once an admin lifts the conflicting block, a subsequent connection can add Allow.
        assert!(!parse_windows_firewall_output_verified(
            true,
            "IMCODES_FW_CONFLICT:existing_admin_block_rule\n"
        ));
        assert!(!parse_windows_firewall_output_verified(
            true,
            "IMCODES_FW_ERROR:access_denied\n"
        ));
        assert!(!parse_windows_firewall_output_verified(false, ""));
        assert!(parse_windows_firewall_output_verified(true, ""));

        let exe_conflict = Path::new(r"C:\ProgramData\IM.codes\rd-conflict\imcodes-remote-desktop-worker.exe");
        let conflict_handle = ensure_windows_rd_firewall_allowed_with(cache, exe_conflict, |_| async {
            parse_windows_firewall_output_verified(
                true,
                "IMCODES_FW_CONFLICT:existing_admin_block_rule\n",
            )
        })
        .await
        .expect("conflict check spawns");
        conflict_handle.await.unwrap();
        assert_eq!(cache.state(exe_conflict), None);

        let cleared_handle = ensure_windows_rd_firewall_allowed_with(cache, exe_conflict, |_| async {
            parse_windows_firewall_output_verified(true, "")
        })
        .await
        .expect("subsequent connection retries after conflict");
        cleared_handle.await.unwrap();
        assert_eq!(cache.state(exe_conflict), Some(RdFirewallEnsureState::Verified));

        // 4. Dropped InFlight guard (e.g., cancelled task) clears InFlight state cleanly.
        let exe_c = Path::new(r"C:\ProgramData\IM.codes\rd-v3\imcodes-remote-desktop-worker.exe");
        {
            let guard = cache.begin(exe_c).expect("exe_c begins");
            assert_eq!(cache.state(exe_c), Some(RdFirewallEnsureState::InFlight));
            drop(guard);
        }
        assert_eq!(cache.state(exe_c), None);
    }

    #[test]
    fn exact_sidecar_image_matching_and_handle_termination_resist_siblings_and_pid_reuse() {
        let expected = Path::new(r"C:\ProgramData\IM.codes\aidesk-local-ui\win32-x64\aidesk-local-ui.exe");
        // Exact match across slash direction, casing, and \\?\ extended prefix.
        assert!(is_exact_sidecar_image_path(
            r"\\?\c:\programdata\im.codes\aidesk-local-ui\win32-x64\AIDESK-LOCAL-UI.EXE",
            expected
        ));
        assert!(is_exact_sidecar_image_path(
            "C:/ProgramData/IM.codes/aidesk-local-ui/win32-x64/aidesk-local-ui.exe",
            expected
        ));
        // Reject sibling executable in the exact same install directory and backup/lookalike names.
        assert!(!is_exact_sidecar_image_path(
            r"C:\ProgramData\IM.codes\aidesk-local-ui\win32-x64\unrelated-helper.exe",
            expected
        ));
        assert!(!is_exact_sidecar_image_path(
            r"C:\ProgramData\IM.codes\aidesk-local-ui\win32-x64\aidesk-local-ui.exe.bak",
            expected
        ));
        assert!(!is_exact_sidecar_image_path(
            r"C:\Other\aidesk-local-ui.exe",
            expected
        ));

        // Handle-bound stop simulation:
        // Handle 1 exited right after --quit (and even if PID 4242 were reused by notepad.exe,
        // the open kernel handle tracks the exited sidecar instance and MUST NOT terminate anything).
        // Handle 2 refused --quit and stays running -> terminated via its verified handle.
        use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
        struct FakeHandle {
            running: AtomicBool,
            terminated: AtomicBool,
        }
        impl VerifiedHostProcess for &FakeHandle {
            fn is_still_running(&self) -> bool {
                self.running.load(AtomicOrdering::SeqCst)
            }
            fn terminate_and_wait(&self) -> bool {
                self.terminated.store(true, AtomicOrdering::SeqCst);
                self.running.store(false, AtomicOrdering::SeqCst);
                true
            }
        }

        let exited_on_quit = FakeHandle {
            running: AtomicBool::new(true),
            terminated: AtomicBool::new(false),
        };
        let stubborn = FakeHandle {
            running: AtomicBool::new(true),
            terminated: AtomicBool::new(false),
        };
        let mut quit_called = false;
        let terminated_count = stop_verified_host_processes_with(
            || vec![&exited_on_quit, &stubborn],
            || {
                quit_called = true;
                // Sidecar 1 exits gracefully on --quit; OS could now reuse its numeric PID for another process,
                // which must never be touched because we hold Handle 1 directly.
                exited_on_quit.running.store(false, AtomicOrdering::SeqCst);
                true
            },
            |_| {},
            3,
            std::time::Duration::from_millis(1),
        );
        assert!(quit_called);
        assert_eq!(terminated_count, 1);
        assert!(!exited_on_quit.terminated.load(AtomicOrdering::SeqCst));
        assert!(stubborn.terminated.load(AtomicOrdering::SeqCst));
    }
}
