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

use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const ACTIVE_USER_DESKTOP: &str = r"winsta0\default";
pub const WINLOGON_DESKTOP: &str = r"winsta0\Winlogon";
pub const LOCAL_SYSTEM_SID: &str = "S-1-5-18";
pub const SYSTEM_PIPE_SECURITY_SDDL: &str = "D:P(A;;GA;;;SY)(A;;GA;;;BA)";
#[allow(dead_code)]
pub const WINDOWS_RD_FIREWALL_RULE_NAME: &str = "imcodes-remote-desktop-worker";
pub const WINDOWS_RD_FIREWALL_TIMEOUT: Duration = Duration::from_secs(8);
pub const WORKER_LOG_FILENAME: &str = "remote-desktop-worker.log";
pub const WORKER_LOG_MAX_BYTES: u64 = 1024 * 1024;
const WORKER_LOG_MAX_BACKUPS: usize = 2;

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

fn rotate_worker_log_if_oversized(log_path: &Path) {
    let Ok(meta) = fs::metadata(log_path) else {
        return;
    };
    if meta.len() < WORKER_LOG_MAX_BYTES {
        return;
    }
    for idx in (1..=WORKER_LOG_MAX_BACKUPS).rev() {
        let dst = log_path.with_extension(format!("log.{idx}"));
        let src = if idx == 1 {
            log_path.to_path_buf()
        } else {
            log_path.with_extension(format!("log.{}", idx - 1))
        };
        if src.exists() {
            let _ = fs::remove_file(&dst);
            let _ = fs::rename(&src, &dst);
        }
    }
}

/// Opens `<state_dir>\logs\remote-desktop-worker.log` for append with Windows
/// `FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE` (`0x7`) so log
/// rotation and self-upgrade file operations are never blocked.
pub fn open_worker_log_file_for_stdio(log_path: &Path) -> Result<File, String> {
    if let Some(parent) = log_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("worker_log_mkdir:{e}"))?;
    }
    rotate_worker_log_if_oversized(log_path);
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_ALL: u32 = 0x0000_0001 | 0x0000_0002 | 0x0000_0004;
        opts.share_mode(FILE_SHARE_ALL);
    }
    opts.open(log_path)
        .map_err(|e| format!("worker_log_open:{e}"))
}

/// Static PowerShell script used by `ensure_windows_rd_firewall_allowed`.
/// Receives the target binary path via `IMCODES_FW_EXE` env var (no string interpolation).
pub fn build_windows_firewall_ensure_script() -> &'static str {
    r#"$ErrorActionPreference = 'SilentlyContinue'
$exeRaw = $env:IMCODES_FW_EXE
if ([string]::IsNullOrWhiteSpace($exeRaw)) { exit 0 }
$exe = [System.IO.Path]::GetFullPath($exeRaw).TrimEnd('\')
$ruleName = 'imcodes-remote-desktop-worker'

try {
  Get-CimInstance Win32_Process -Filter "Name='rundll32.exe'" | ForEach-Object {
    $cl = $_.CommandLine
    if ($cl -and ($cl -imatch 'FirewallControlPanel\.dll') -and ($cl -imatch 'imcodes-remote-desktop-worker')) {
      Stop-Process -Id $_.ProcessId -Force
    }
  }
} catch {}

try {
  $fw = New-Object -ComObject HNetCfg.FwPolicy2
  $rules = @($fw.Rules)
  $matchingAllow = 0
  $needsCleanup = $false
  foreach ($r in $rules) {
    $app = $r.ApplicationName
    if (-not $app) { continue }
    $normApp = [System.Environment]::ExpandEnvironmentVariables($app).Trim().Trim('"')
    try { $normApp = [System.IO.Path]::GetFullPath($normApp).TrimEnd('\') } catch {}
    $sameExe = [string]::Equals($normApp, $exe, [System.StringComparison]::OrdinalIgnoreCase)
    $sameName = [string]::Equals($r.Name, $ruleName, [System.StringComparison]::OrdinalIgnoreCase)
    if ($sameExe -and $r.Action -eq 0) {
      $needsCleanup = $true
    } elseif ($sameName) {
      if ($sameExe -and $r.Direction -eq 1 -and $r.Action -eq 1 -and $r.Enabled -and (($r.Profiles -band 7) -eq 7) -and $r.Protocol -eq 256) {
        $matchingAllow++
      } else {
        $needsCleanup = $true
      }
    }
  }
  if (-not $needsCleanup -and $matchingAllow -eq 1) {
    exit 0
  }
  $namesToRemove = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($r in $rules) {
    $app = $r.ApplicationName
    $sameExe = $false
    if ($app) {
      $normApp = [System.Environment]::ExpandEnvironmentVariables($app).Trim().Trim('"')
      try { $normApp = [System.IO.Path]::GetFullPath($normApp).TrimEnd('\') } catch {}
      $sameExe = [string]::Equals($normApp, $exe, [System.StringComparison]::OrdinalIgnoreCase)
    }
    $sameName = [string]::Equals($r.Name, $ruleName, [System.StringComparison]::OrdinalIgnoreCase)
    if (($sameExe -and $r.Action -eq 0) -or $sameName) {
      [void]$namesToRemove.Add($r.Name)
    }
  }
  foreach ($n in $namesToRemove) {
    for ($i = 0; $i -lt 32; $i++) {
      $still = @($fw.Rules | Where-Object { [string]::Equals($_.Name, $n, [System.StringComparison]::OrdinalIgnoreCase) })
      if ($still.Count -eq 0) { break }
      $fw.Rules.Remove($n)
    }
  }
  $rule = New-Object -ComObject HNetCfg.FWRule
  $rule.Name = $ruleName
  $rule.ApplicationName = $exe
  $rule.Direction = 1
  $rule.Action = 1
  $rule.Protocol = 256
  $rule.Profiles = 0x7fffffff
  $rule.Enabled = $true
  $fw.Rules.Add($rule)
} catch {}
exit 0"#
}

#[cfg(windows)]
pub async fn ensure_windows_rd_firewall_allowed(worker_exe: &Path) {
    if worker_exe.as_os_str().is_empty() {
        return;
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
    .stderr(std::process::Stdio::null())
    .kill_on_drop(true)
    .creation_flags(0x0800_0000);

    match tokio::time::timeout(WINDOWS_RD_FIREWALL_TIMEOUT, cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => {}
        Ok(Ok(out)) => {
            eprintln!(
                "[imcodes-edge][rd-firewall] non-fatal exit code={:?} worker={}",
                out.status.code(),
                worker_exe.display()
            );
        }
        Ok(Err(err)) => {
            eprintln!(
                "[imcodes-edge][rd-firewall] non-fatal spawn error={err} worker={}",
                worker_exe.display()
            );
        }
        Err(_) => {
            eprintln!(
                "[imcodes-edge][rd-firewall] non-fatal timeout worker={}",
                worker_exe.display()
            );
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
        build_worker_command_line, open_worker_log_file_for_stdio, select_console_session_plan,
        ConsoleSessionPlan, WtsSessionCandidate, WtsSessionState, LOCAL_SYSTEM_SID,
        SYSTEM_PIPE_SECURITY_SDDL,
    };
    use std::ffi::c_void;
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::ptr;
    use std::sync::Arc;
    use std::time::{Duration, Instant};
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};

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
    const SECURITY_IMPERSONATION: i32 = 2;
    const TOKEN_PRIMARY: i32 = 1;
    const TOKEN_USER_CLASS: i32 = 1;
    const TOKEN_SESSION_ID_CLASS: i32 = 12;
    const CREATE_UNICODE_ENVIRONMENT: DWORD = 0x0000_0400;
    const CREATE_NO_WINDOW: DWORD = 0x0800_0000;
    const EXTENDED_STARTUPINFO_PRESENT: DWORD = 0x0008_0000;
    const STARTF_USESHOWWINDOW: DWORD = 0x0000_0001;
    const STARTF_USESTDHANDLES: DWORD = 0x0000_0100;
    const SW_HIDE: WORD = 0;
    const HANDLE_FLAG_INHERIT: DWORD = 0x0000_0001;
    const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
    const INFINITE: DWORD = 0xFFFF_FFFF;
    const SDDL_REVISION_1: DWORD = 1;
    const WTS_CURRENT_SERVER_HANDLE: HANDLE = ptr::null_mut();

    #[repr(C)]
    #[allow(non_snake_case)]
    struct WTS_SESSION_INFOW {
        SessionId: DWORD,
        pWinStationName: LPWSTR,
        State: u32,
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

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> HANDLE;
        fn GetCurrentProcessId() -> DWORD;
        fn CloseHandle(hObject: HANDLE) -> BOOL;
        fn LocalFree(hMem: HLOCAL) -> HLOCAL;
        fn ProcessIdToSessionId(dwProcessId: DWORD, pSessionId: *mut DWORD) -> BOOL;
        fn WTSGetActiveConsoleSessionId() -> DWORD;
        fn WaitForSingleObject(hHandle: HANDLE, dwMilliseconds: DWORD) -> DWORD;
        fn TerminateProcess(hProcess: HANDLE, uExitCode: u32) -> BOOL;
        fn SetHandleInformation(hObject: HANDLE, dwMask: DWORD, dwFlags: DWORD) -> BOOL;
        fn InitializeProcThreadAttributeList(
            lpAttributeList: LPVOID,
            dwAttributeCount: DWORD,
            dwFlags: DWORD,
            lpSize: *mut usize,
        ) -> BOOL;
        fn UpdateProcThreadAttribute(
            lpAttributeList: LPVOID,
            dwFlags: DWORD,
            Attribute: usize,
            lpValue: *const c_void,
            cbSize: usize,
            lpPreviousValue: LPVOID,
            lpReturnSize: *mut usize,
        ) -> BOOL;
        fn DeleteProcThreadAttributeList(lpAttributeList: LPVOID);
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
    struct OwnedHandle(usize);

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

    struct ProcThreadAttrListGuard {
        buf: Vec<u8>,
        initialized: bool,
    }

    impl ProcThreadAttrListGuard {
        fn for_single_handle(handle: HANDLE) -> Result<(Self, *mut HANDLE), String> {
            let mut size: usize = 0;
            unsafe {
                let _ = InitializeProcThreadAttributeList(ptr::null_mut(), 1, 0, &mut size);
            }
            if size == 0 {
                return Err(format!(
                    "init_proc_thread_attr_size_failed:{}",
                    io::Error::last_os_error()
                ));
            }
            let mut guard = Self {
                buf: vec![0u8; size],
                initialized: false,
            };
            let ok = unsafe {
                InitializeProcThreadAttributeList(
                    guard.buf.as_mut_ptr().cast::<c_void>(),
                    1,
                    0,
                    &mut size,
                )
            };
            if ok == 0 {
                return Err(format!(
                    "init_proc_thread_attr_failed:{}",
                    io::Error::last_os_error()
                ));
            }
            guard.initialized = true;
            let boxed_handle = Box::new(handle);
            let ok = unsafe {
                UpdateProcThreadAttribute(
                    guard.buf.as_mut_ptr().cast::<c_void>(),
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                    (&*boxed_handle as *const HANDLE).cast::<c_void>(),
                    std::mem::size_of::<HANDLE>(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                )
            };
            if ok == 0 {
                return Err(format!(
                    "update_proc_thread_attr_failed:{}",
                    io::Error::last_os_error()
                ));
            }
            Ok((guard, Box::into_raw(boxed_handle)))
        }

        fn as_ptr(&mut self) -> LPVOID {
            self.buf.as_mut_ptr().cast::<c_void>()
        }
    }

    impl Drop for ProcThreadAttrListGuard {
        fn drop(&mut self) {
            if self.initialized {
                unsafe {
                    DeleteProcThreadAttributeList(self.buf.as_mut_ptr().cast::<c_void>());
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
    }

    /// Resolved console-session `LocalSystem` primary token (`TokenSessionId` set)
    /// ready to protect the Named Pipe (`SY` + `BA`) and spawn
    /// `imcodes-remote-desktop-worker.exe` on `winsta0\default` or `winsta0\Winlogon`.
    pub struct PreparedSystemSessionLaunch {
        primary_token: OwnedHandle,
        plan: ConsoleSessionPlan,
    }

    impl PreparedSystemSessionLaunch {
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

        pub fn spawn_worker(
            self,
            worker_exe: &Path,
            pipe_path: &str,
            nonce: &str,
            log_path: Option<&Path>,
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
            let cmd_str =
                build_worker_command_line(worker_exe, pipe_path, nonce, self.plan.secure_console());
            // CreateProcessAsUserW requires mutable UTF-16 lpCommandLine.
            let mut cmd_wide = to_wide_null(&cmd_str);

            let log_file = log_path.and_then(|p| match open_worker_log_file_for_stdio(p) {
                Ok(file) => Some(file),
                Err(err) => {
                    eprintln!(
                        "[imcodes-edge][rd-worker-log] non-fatal open error={err} path={}",
                        p.display()
                    );
                    None
                }
            });

            let mut attr_setup: Option<(ProcThreadAttrListGuard, *mut HANDLE, HANDLE)> = None;
            if let Some(ref file) = log_file {
                let raw_handle = file.as_raw_handle().cast::<c_void>();
                let inherit_ok = unsafe {
                    SetHandleInformation(raw_handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)
                };
                if inherit_ok != 0 {
                    match ProcThreadAttrListGuard::for_single_handle(raw_handle) {
                        Ok((guard, boxed_ptr)) => {
                            attr_setup = Some((guard, boxed_ptr, raw_handle));
                        }
                        Err(err) => {
                            eprintln!(
                                "[imcodes-edge][rd-worker-log] non-fatal attr error={err}"
                            );
                        }
                    }
                }
            }

            let mut si_ex = STARTUPINFOEXW {
                StartupInfo: STARTUPINFOW {
                    cb: if attr_setup.is_some() {
                        std::mem::size_of::<STARTUPINFOEXW>() as DWORD
                    } else {
                        std::mem::size_of::<STARTUPINFOW>() as DWORD
                    },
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
                    dwFlags: if attr_setup.is_some() {
                        STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES
                    } else {
                        STARTF_USESHOWWINDOW
                    },
                    wShowWindow: SW_HIDE,
                    cbReserved2: 0,
                    lpReserved2: ptr::null_mut(),
                    hStdInput: ptr::null_mut(),
                    hStdOutput: attr_setup.as_ref().map(|x| x.2).unwrap_or(ptr::null_mut()),
                    hStdError: attr_setup.as_ref().map(|x| x.2).unwrap_or(ptr::null_mut()),
                },
                lpAttributeList: ptr::null_mut(),
            };

            let mut creation_flags = CREATE_NO_WINDOW;
            if !env_guard.0.is_null() {
                creation_flags |= CREATE_UNICODE_ENVIRONMENT;
            }
            let b_inherit: BOOL = if let Some((ref mut guard, _, _)) = attr_setup {
                si_ex.lpAttributeList = guard.as_ptr();
                creation_flags |= EXTENDED_STARTUPINFO_PRESENT;
                1
            } else {
                0
            };

            let mut pi = PROCESS_INFORMATION {
                hProcess: ptr::null_mut(),
                hThread: ptr::null_mut(),
                dwProcessId: 0,
                dwThreadId: 0,
            };

            let ok = unsafe {
                CreateProcessAsUserW(
                    self.primary_token.as_raw(),
                    app_wide.as_ptr(),
                    cmd_wide.as_mut_ptr(),
                    ptr::null(),
                    ptr::null(),
                    b_inherit,
                    creation_flags,
                    env_guard.0,
                    ptr::null(),
                    (&mut si_ex as *mut STARTUPINFOEXW).cast::<STARTUPINFOW>(),
                    &mut pi,
                )
            };
            let spawn_err = if ok == 0 {
                Some(io::Error::last_os_error())
            } else {
                None
            };

            if let Some((guard, boxed_ptr, _)) = attr_setup {
                drop(guard);
                unsafe {
                    drop(Box::from_raw(boxed_ptr));
                }
            }
            drop(log_file);

            if let Some(err) = spawn_err {
                return Err(format!("create_process_as_user_failed:{err}"));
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

    fn to_wide_null(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn current_process_session_id() -> Result<u32, String> {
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
}

#[cfg(windows)]
pub(crate) use win32::prepare_system_session_launch;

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
    fn firewall_script_cleans_block_rules_popup_and_uses_env_var_idempotently() {
        let script = build_windows_firewall_ensure_script();
        assert!(script.contains("$env:IMCODES_FW_EXE"));
        assert!(script.contains("HNetCfg.FwPolicy2"));
        assert!(script.contains("HNetCfg.FWRule"));
        assert!(script.contains("FirewallControlPanel\\.dll"));
        assert!(script.contains("imcodes-remote-desktop-worker"));
        assert!(script.contains("$rule.Profiles = 0x7fffffff"));
        assert!(script.contains("if (-not $needsCleanup -and $matchingAllow -eq 1)"));
    }

    #[test]
    fn worker_log_helper_creates_appends_and_rotates_under_state_dir() {
        let dir = std::env::temp_dir().join(format!("rd_win_log_{}", Uuid::new_v4()));
        let log_path = worker_log_path(&dir);
        assert_eq!(
            log_path,
            dir.join("logs").join("remote-desktop-worker.log")
        );

        {
            use std::io::Write;
            let mut f = open_worker_log_file_for_stdio(&log_path).expect("create log file");
            writeln!(f, "line1").unwrap();
        }
        {
            use std::io::Write;
            let mut f = open_worker_log_file_for_stdio(&log_path).expect("append log file");
            writeln!(f, "line2").unwrap();
        }
        let contents = fs::read_to_string(&log_path).unwrap();
        assert_eq!(contents, "line1\nline2\n");

        // Exceed 1 MiB threshold -> next open rotates cleanly to .log.1
        fs::write(&log_path, vec![b'x'; (WORKER_LOG_MAX_BYTES as usize) + 16]).unwrap();
        {
            use std::io::Write;
            let mut f = open_worker_log_file_for_stdio(&log_path).expect("rotate log file");
            writeln!(f, "after_rotate").unwrap();
        }
        assert!(log_path.with_extension("log.1").is_file());
        assert_eq!(fs::read_to_string(&log_path).unwrap(), "after_rotate\n");

        let _ = fs::remove_dir_all(&dir);
    }
}
