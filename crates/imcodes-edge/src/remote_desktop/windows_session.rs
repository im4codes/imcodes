//! Windows Session 0 -> Console Session launcher for `imcodes-remote-desktop-worker.exe`.
//!
//! When `imcodes-edge` runs as a `LocalSystem` Windows service inside Session 0,
//! child processes inherit Session 0 by default, where no interactive input
//! desktop exists (`protected_desktop`). This module resolves the active console
//! session (or reconnects a unique disconnected user session via `tscon.exe`)
//! and launches the worker on `winsta0\default` (or `winsta0\Winlogon` with
//! `--secure-console`) using Win32 `CreateProcessAsUserW`.
//!
//! When already running inside a non-Session-0 user session (e.g. unit tests
//! or interactive console runs), [`spawn_worker_in_console_session`] returns
//! `Ok(None)` so the caller falls back to `tokio::process::Command`.

#![cfg_attr(not(windows), allow(dead_code))]

use std::path::Path;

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
pub enum ConsoleSessionTarget {
    ActiveUser { session_id: u32 },
    ReconnectDisconnected { session_id: u32 },
    SecureConsole { session_id: u32 },
}

impl ConsoleSessionTarget {
    pub fn session_id(self) -> u32 {
        match self {
            Self::ActiveUser { session_id }
            | Self::ReconnectDisconnected { session_id }
            | Self::SecureConsole { session_id } => session_id,
        }
    }

    pub fn secure_console(self) -> bool {
        matches!(self, Self::SecureConsole { .. })
    }

    pub fn desktop(self) -> &'static str {
        if self.secure_console() {
            r"winsta0\Winlogon"
        } else {
            r"winsta0\default"
        }
    }

    pub fn needs_tscon_reconnect(self) -> bool {
        matches!(self, Self::ReconnectDisconnected { .. })
    }
}

/// Pure, cross-platform console-session selection rule mirroring
/// `src/node/windows-user-session.ts` (`allowSecureDesktopFallback` path):
/// 1. Active user session (`session_id > 0`, `WTSActive`, valid user token),
///    preferring `active_console_session_id` if multiple active sessions exist.
/// 2. Otherwise unique disconnected user session (`WTSDisconnected`) to reconnect via `tscon`.
/// 3. Otherwise `WTSGetActiveConsoleSessionId()` with `--secure-console` on `winsta0\Winlogon`.
pub fn select_console_session(
    sessions: &[WtsSessionCandidate],
    active_console_session_id: u32,
) -> Result<ConsoleSessionTarget, String> {
    let valid_console = active_console_session_id != 0 && active_console_session_id != 0xFFFF_FFFF;

    let mut active_ids: Vec<u32> = Vec::new();
    let mut disconnected_ids: Vec<u32> = Vec::new();

    for s in sessions {
        if s.session_id == 0 || !s.has_user_token {
            continue;
        }
        match s.state {
            WtsSessionState::Active => {
                if !active_ids.contains(&s.session_id) {
                    active_ids.push(s.session_id);
                }
            }
            WtsSessionState::Disconnected => {
                if !disconnected_ids.contains(&s.session_id) {
                    disconnected_ids.push(s.session_id);
                }
            }
            WtsSessionState::Connected | WtsSessionState::Other(_) => {}
        }
    }

    if !active_ids.is_empty() {
        if valid_console && active_ids.contains(&active_console_session_id) {
            return Ok(ConsoleSessionTarget::ActiveUser {
                session_id: active_console_session_id,
            });
        }
        if active_ids.len() == 1 {
            return Ok(ConsoleSessionTarget::ActiveUser {
                session_id: active_ids[0],
            });
        }
        return Err("ambiguous_active_user_sessions".to_string());
    }

    if disconnected_ids.len() > 1 {
        return Err("ambiguous_disconnected_user_sessions".to_string());
    }
    if let Some(&sid) = disconnected_ids.first() {
        return Ok(ConsoleSessionTarget::ReconnectDisconnected { session_id: sid });
    }

    if !valid_console {
        return Err("no_active_console_session".to_string());
    }

    Ok(ConsoleSessionTarget::SecureConsole {
        session_id: active_console_session_id,
    })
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
    let mut cmd = format!(
        "{} --pipe {} --nonce {}",
        quote_windows_arg(&exe_str),
        quote_windows_arg(pipe_path),
        quote_windows_arg(nonce),
    );
    if secure_console {
        cmd.push_str(" --secure-console");
    }
    cmd
}

#[cfg(windows)]
mod win32 {
    use super::{
        build_worker_command_line, select_console_session, ConsoleSessionTarget,
        WtsSessionCandidate, WtsSessionState,
    };
    use std::ffi::c_void;
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::process::Stdio;
    use std::ptr;
    use std::sync::Arc;
    use std::time::Duration;

    type BOOL = i32;
    type DWORD = u32;
    type WORD = u16;
    type HANDLE = *mut c_void;
    type LPVOID = *mut c_void;
    type LPWSTR = *mut u16;
    type LPCWSTR = *const u16;
    type PVOID = *mut c_void;

    const TOKEN_ALL_ACCESS: DWORD = 0x000F_01FF;
    const SECURITY_IMPERSONATION: i32 = 2;
    const TOKEN_PRIMARY: i32 = 1;
    const TOKEN_SESSION_ID: i32 = 12;
    const CREATE_UNICODE_ENVIRONMENT: DWORD = 0x0000_0400;
    const CREATE_NO_WINDOW: DWORD = 0x0800_0000;
    const STARTF_USESHOWWINDOW: DWORD = 0x0000_0001;
    const SW_HIDE: WORD = 0;
    const INFINITE: DWORD = 0xFFFF_FFFF;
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
        fn ProcessIdToSessionId(dwProcessId: DWORD, pSessionId: *mut DWORD) -> BOOL;
        fn WTSGetActiveConsoleSessionId() -> DWORD;
        fn WaitForSingleObject(hHandle: HANDLE, dwMilliseconds: DWORD) -> DWORD;
        fn TerminateProcess(hProcess: HANDLE, uExitCode: u32) -> BOOL;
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
        fn SetTokenInformation(
            TokenHandle: HANDLE,
            TokenInformationClass: i32,
            TokenInformation: *const c_void,
            TokenInformationLength: DWORD,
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

    /// RAII wrapper around a Win32 `HANDLE` stored as `usize` so process handles
    /// can safely cross `.await` / `spawn_blocking` boundaries.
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

    struct WtsMemoryGuard(*mut WTS_SESSION_INFOW);

    impl Drop for WtsMemoryGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    WTSFreeMemory(self.0 as PVOID);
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
    pub struct ConsoleWorkerProcess {
        process_handle: Arc<OwnedHandle>,
        pid: u32,
    }

    impl ConsoleWorkerProcess {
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

    fn resolve_console_target() -> Result<ConsoleSessionTarget, String> {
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
        let _mem_guard = WtsMemoryGuard(sessions_ptr);

        let raw_sessions = if count == 0 || sessions_ptr.is_null() {
            &[][..]
        } else {
            unsafe { std::slice::from_raw_parts(sessions_ptr, count as usize) }
        };

        let candidates: Vec<WtsSessionCandidate> = raw_sessions
            .iter()
            .map(|entry| WtsSessionCandidate {
                session_id: entry.SessionId,
                state: WtsSessionState::from_raw(entry.State),
                has_user_token: entry.SessionId > 0 && has_user_token(entry.SessionId),
            })
            .collect();

        let active_console_sid = unsafe { WTSGetActiveConsoleSessionId() };
        select_console_session(&candidates, active_console_sid)
    }

    async fn reconnect_disconnected_session_to_console(session_id: u32) -> Result<(), String> {
        let sys_root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        let tscon_exe = sys_root.join("System32").join("tscon.exe");

        let mut cmd = tokio::process::Command::new(&tscon_exe);
        cmd.args([session_id.to_string().as_str(), "/dest:console"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("tscon_spawn_failed:{e}"))?;
        match tokio::time::timeout(Duration::from_secs(15), child.wait()).await {
            Ok(Ok(status)) if status.success() => Ok(()),
            Ok(Ok(status)) => Err(format!("tscon_failed:exit_{}", status.code().unwrap_or(-1))),
            Ok(Err(e)) => Err(format!("tscon_wait_failed:{e}")),
            Err(_) => {
                let _ = child.start_kill();
                let _ = child.wait().await;
                Err("tscon_timeout".to_string())
            }
        }
    }

    fn launch_in_target_session(
        worker_exe: &Path,
        pipe_path: &str,
        nonce: &str,
        target: ConsoleSessionTarget,
    ) -> Result<ConsoleWorkerProcess, String> {
        let session_id = target.session_id();
        if session_id == 0 || session_id == 0xFFFF_FFFF {
            return Err("invalid_target_console_session".to_string());
        }

        let mut raw_token: HANDLE = ptr::null_mut();
        let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, &mut raw_token) };
        if ok == 0 {
            return Err(format!(
                "open_process_token_failed:{}",
                io::Error::last_os_error()
            ));
        }
        let token = OwnedHandle::from_raw(raw_token)
            .ok_or_else(|| "open_process_token_null_handle".to_string())?;

        let mut raw_primary: HANDLE = ptr::null_mut();
        let ok = unsafe {
            DuplicateTokenEx(
                token.as_raw(),
                TOKEN_ALL_ACCESS,
                ptr::null(),
                SECURITY_IMPERSONATION,
                TOKEN_PRIMARY,
                &mut raw_primary,
            )
        };
        if ok == 0 {
            return Err(format!(
                "duplicate_token_ex_failed:{}",
                io::Error::last_os_error()
            ));
        }
        let primary = OwnedHandle::from_raw(raw_primary)
            .ok_or_else(|| "duplicate_token_ex_null_handle".to_string())?;

        let sid_dword: DWORD = session_id;
        let ok = unsafe {
            SetTokenInformation(
                primary.as_raw(),
                TOKEN_SESSION_ID,
                (&sid_dword as *const DWORD).cast::<c_void>(),
                std::mem::size_of::<DWORD>() as DWORD,
            )
        };
        if ok == 0 {
            return Err(format!(
                "set_token_session_id_failed:{}",
                io::Error::last_os_error()
            ));
        }

        let mut raw_env: LPVOID = ptr::null_mut();
        let env_ok = unsafe { CreateEnvironmentBlock(&mut raw_env, primary.as_raw(), 0) };
        let env_guard = if env_ok != 0 && !raw_env.is_null() {
            EnvBlockGuard(raw_env)
        } else {
            EnvBlockGuard(ptr::null_mut())
        };

        let mut desktop_wide = to_wide_null(target.desktop());
        let app_wide: Vec<u16> = worker_exe
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let cmd_str =
            build_worker_command_line(worker_exe, pipe_path, nonce, target.secure_console());
        // CreateProcessAsUserW requires a mutable null-terminated UTF-16 buffer for lpCommandLine.
        let mut cmd_wide = to_wide_null(&cmd_str);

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
        let mut pi = PROCESS_INFORMATION {
            hProcess: ptr::null_mut(),
            hThread: ptr::null_mut(),
            dwProcessId: 0,
            dwThreadId: 0,
        };

        let mut creation_flags = CREATE_NO_WINDOW;
        if !env_guard.0.is_null() {
            creation_flags |= CREATE_UNICODE_ENVIRONMENT;
        }

        let ok = unsafe {
            CreateProcessAsUserW(
                primary.as_raw(),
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

        Ok(ConsoleWorkerProcess {
            process_handle: Arc::new(process_guard),
            pid: pi.dwProcessId,
        })
    }

    /// Launches `worker_exe` inside the active console desktop session when the
    /// current process is running in Windows Session 0 (`LocalSystem` service).
    /// Returns `Ok(None)` when running outside Session 0 so callers use normal
    /// `tokio::process::Command::spawn`.
    pub async fn spawn_worker_in_console_session(
        worker_exe: &Path,
        pipe_path: &str,
        nonce: &str,
    ) -> Result<Option<ConsoleWorkerProcess>, String> {
        if current_process_session_id()? != 0 {
            return Ok(None);
        }

        let target = resolve_console_target()?;
        if target.needs_tscon_reconnect() {
            reconnect_disconnected_session_to_console(target.session_id()).await?;
        }
        let proc = launch_in_target_session(worker_exe, pipe_path, nonce, target)?;
        Ok(Some(proc))
    }
}

#[cfg(windows)]
pub(crate) use win32::{spawn_worker_in_console_session, ConsoleWorkerProcess};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_active_user_session_over_disconnected_and_matches_console() {
        let sessions = vec![
            WtsSessionCandidate {
                session_id: 0,
                state: WtsSessionState::Disconnected,
                has_user_token: false,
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
        let selected = select_console_session(&sessions, 1).expect("should select active session");
        assert_eq!(selected, ConsoleSessionTarget::ActiveUser { session_id: 1 });
        assert!(!selected.secure_console());
        assert!(!selected.needs_tscon_reconnect());
        assert_eq!(selected.desktop(), r"winsta0\default");

        // Multi-active prefers matching active_console_session_id, otherwise errors on ambiguity.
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
            select_console_session(&multi_active, 3).unwrap(),
            ConsoleSessionTarget::ActiveUser { session_id: 3 }
        );
        assert_eq!(
            select_console_session(&multi_active, 0xFFFF_FFFF).unwrap_err(),
            "ambiguous_active_user_sessions"
        );
    }

    #[test]
    fn selects_unique_disconnected_session_and_rejects_ambiguous_disconnected() {
        let unique = vec![
            WtsSessionCandidate {
                session_id: 0,
                state: WtsSessionState::Active,
                has_user_token: true, // session 0 ignored
            },
            WtsSessionCandidate {
                session_id: 2,
                state: WtsSessionState::Disconnected,
                has_user_token: true,
            },
            WtsSessionCandidate {
                session_id: 3,
                state: WtsSessionState::Active,
                has_user_token: false, // no user token (e.g. LogonUI) ignored
            },
        ];
        let selected = select_console_session(&unique, 1).expect("should pick unique disconnected");
        assert_eq!(
            selected,
            ConsoleSessionTarget::ReconnectDisconnected { session_id: 2 }
        );
        assert!(selected.needs_tscon_reconnect());
        assert!(!selected.secure_console());
        assert_eq!(selected.desktop(), r"winsta0\default");

        let ambiguous = vec![
            WtsSessionCandidate {
                session_id: 2,
                state: WtsSessionState::Disconnected,
                has_user_token: true,
            },
            WtsSessionCandidate {
                session_id: 4,
                state: WtsSessionState::Disconnected,
                has_user_token: true,
            },
        ];
        assert_eq!(
            select_console_session(&ambiguous, 1).unwrap_err(),
            "ambiguous_disconnected_user_sessions"
        );
    }

    #[test]
    fn falls_back_to_secure_console_or_errors_when_console_session_invalid() {
        let no_user_sessions = vec![
            WtsSessionCandidate {
                session_id: 0,
                state: WtsSessionState::Disconnected,
                has_user_token: false,
            },
            WtsSessionCandidate {
                session_id: 1,
                state: WtsSessionState::Connected,
                has_user_token: false,
            },
        ];
        let target = select_console_session(&no_user_sessions, 1).expect("should use winlogon");
        assert_eq!(target, ConsoleSessionTarget::SecureConsole { session_id: 1 });
        assert!(target.secure_console());
        assert!(!target.needs_tscon_reconnect());
        assert_eq!(target.desktop(), r"winsta0\Winlogon");

        assert_eq!(
            select_console_session(&no_user_sessions, 0).unwrap_err(),
            "no_active_console_session"
        );
        assert_eq!(
            select_console_session(&no_user_sessions, 0xFFFF_FFFF).unwrap_err(),
            "no_active_console_session"
        );
    }

    #[test]
    fn quotes_windows_worker_command_line_safely() {
        let exe = Path::new(r"C:\Program Files\IM.codes\imcodes-remote-desktop-worker.exe");
        let pipe = r"\\.\pipe\imcodes-rd-1234";
        let cmd = build_worker_command_line(exe, pipe, "abc_123", false);
        assert_eq!(
            cmd,
            r#""C:\Program Files\IM.codes\imcodes-remote-desktop-worker.exe" --pipe \\.\pipe\imcodes-rd-1234 --nonce abc_123"#
        );

        let secure_cmd = build_worker_command_line(exe, pipe, "abc_123", true);
        assert!(secure_cmd.ends_with(" --secure-console"));
        assert_eq!(quote_windows_arg(r"a b\"), r#""a b\\""#);
        assert_eq!(quote_windows_arg(r#"x"y"#), r#""x\"y""#);
        assert_eq!(quote_windows_arg(""), r#""""#);
    }
}
