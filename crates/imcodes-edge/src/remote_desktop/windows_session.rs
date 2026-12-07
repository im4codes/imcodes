//! Windows Session 0 -> Active Interactive User Desktop launcher (`winsta0\default`).
//!
//! When `imcodes-edge` runs as a `LocalSystem` service inside Session 0, child
//! processes inherit Session 0 where no interactive desktop exists (`protected_desktop`).
//! Under the `ordinary_desktop` security boundary, this module resolves ONLY an
//! authorized `WTSActive` interactive user session (`SessionId > 0`), obtains the
//! user's token (or its linked elevated token when present), grants connect
//! permission on the Named Pipe strictly to `SYSTEM`, `Administrators`, and that
//! exact user's SID via a protected DACL, and launches `imcodes-remote-desktop-worker.exe`
//! on `winsta0\default`.
//!
//! Disconnected sessions (`tscon`), `winsta0\Winlogon`, `--secure-console`, and
//! `LocalSystem` desktop injection are intentionally excluded: when no active
//! interactive user session exists, launch fails closed with
//! `no_interactive_user_session`. Outside Session 0 (`ProcessIdToSessionId != 0`),
//! callers fall back to `tokio::process::Command`.

#![cfg_attr(not(windows), allow(dead_code))]

use std::path::Path;

pub const ACTIVE_USER_DESKTOP: &str = r"winsta0\default";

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
pub struct ActiveUserSessionTarget {
    pub session_id: u32,
}

impl ActiveUserSessionTarget {
    pub fn desktop(self) -> &'static str {
        ACTIVE_USER_DESKTOP
    }
}

/// Pure, cross-platform ordinary interactive user session selector (`ordinary_desktop`):
/// - Only `SessionId > 0`, `WTSActive`, and `has_user_token == true` qualify.
/// - Disconnected, Session 0, or tokenless sessions never match (`no_interactive_user_session`).
/// - If multiple active user sessions exist, `active_console_session_id` disambiguates;
///   otherwise fails closed with `ambiguous_interactive_user_sessions`.
pub fn select_active_interactive_user_session(
    sessions: &[WtsSessionCandidate],
    active_console_session_id: u32,
) -> Result<ActiveUserSessionTarget, String> {
    let valid_console = active_console_session_id != 0 && active_console_session_id != 0xFFFF_FFFF;
    let mut active_ids: Vec<u32> = Vec::new();

    for s in sessions {
        if s.session_id == 0 || !s.has_user_token || s.state != WtsSessionState::Active {
            continue;
        }
        if !active_ids.contains(&s.session_id) {
            active_ids.push(s.session_id);
        }
    }

    if active_ids.is_empty() {
        return Err("no_interactive_user_session".to_string());
    }

    if valid_console && active_ids.contains(&active_console_session_id) {
        return Ok(ActiveUserSessionTarget {
            session_id: active_console_session_id,
        });
    }

    if active_ids.len() == 1 {
        return Ok(ActiveUserSessionTarget {
            session_id: active_ids[0],
        });
    }

    Err("ambiguous_interactive_user_sessions".to_string())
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
    // Reject well-known broad/service SIDs and local built-in groups (requires concrete account SID).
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

pub fn build_worker_command_line(worker_exe: &Path, pipe_path: &str, nonce: &str) -> String {
    let exe_str = worker_exe.to_string_lossy();
    format!(
        "{} --pipe {} --nonce {}",
        quote_windows_arg(&exe_str),
        quote_windows_arg(pipe_path),
        quote_windows_arg(nonce),
    )
}

#[cfg(windows)]
mod win32 {
    use super::{
        build_pipe_security_sddl, build_worker_command_line, select_active_interactive_user_session,
        ActiveUserSessionTarget, WtsSessionCandidate, WtsSessionState,
    };
    use std::ffi::c_void;
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr;
    use std::sync::Arc;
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
    const TOKEN_ELEVATION_TYPE_CLASS: i32 = 18;
    const TOKEN_LINKED_TOKEN_CLASS: i32 = 19;
    const TOKEN_ELEVATION_TYPE_LIMITED: u32 = 3;
    const CREATE_UNICODE_ENVIRONMENT: DWORD = 0x0000_0400;
    const CREATE_NO_WINDOW: DWORD = 0x0800_0000;
    const STARTF_USESHOWWINDOW: DWORD = 0x0000_0001;
    const SW_HIDE: WORD = 0;
    const INFINITE: DWORD = 0xFFFF_FFFF;
    const LOGON_WITH_PROFILE: DWORD = 0x0000_0001;
    const ERROR_PRIVILEGE_NOT_HELD: i32 = 1314;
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
    struct PROCESS_INFORMATION {
        hProcess: HANDLE,
        hThread: HANDLE,
        dwProcessId: DWORD,
        dwThreadId: DWORD,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcessId() -> DWORD;
        fn CloseHandle(hObject: HANDLE) -> BOOL;
        fn LocalFree(hMem: HLOCAL) -> HLOCAL;
        fn ProcessIdToSessionId(dwProcessId: DWORD, pSessionId: *mut DWORD) -> BOOL;
        fn WTSGetActiveConsoleSessionId() -> DWORD;
        fn WaitForSingleObject(hHandle: HANDLE, dwMilliseconds: DWORD) -> DWORD;
        fn TerminateProcess(hProcess: HANDLE, uExitCode: u32) -> BOOL;
    }

    #[link(name = "advapi32")]
    extern "system" {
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
        fn CreateProcessWithTokenW(
            hToken: HANDLE,
            dwLogonFlags: DWORD,
            lpApplicationName: LPCWSTR,
            lpCommandLine: LPWSTR,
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
    pub struct ActiveUserWorkerProcess {
        process_handle: Arc<OwnedHandle>,
        pid: u32,
    }

    impl ActiveUserWorkerProcess {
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

    /// Resolved active interactive user identity and duplicated Primary token ready to
    /// protect a Named Pipe and spawn `imcodes-remote-desktop-worker.exe` on `winsta0\default`.
    pub struct PreparedActiveUserLaunch {
        primary_token: OwnedHandle,
        user_sid: String,
        target: ActiveUserSessionTarget,
    }

    impl PreparedActiveUserLaunch {
        pub fn create_secured_named_pipe(&self, pipe_path: &str) -> Result<NamedPipeServer, String> {
            let sddl = build_pipe_security_sddl(&self.user_sid)?;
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

        pub fn spawn_worker(
            self,
            worker_exe: &Path,
            pipe_path: &str,
            nonce: &str,
        ) -> Result<ActiveUserWorkerProcess, String> {
            let mut raw_env: LPVOID = ptr::null_mut();
            let env_ok = unsafe { CreateEnvironmentBlock(&mut raw_env, self.primary_token.as_raw(), 0) };
            let env_guard = if env_ok != 0 && !raw_env.is_null() {
                EnvBlockGuard(raw_env)
            } else {
                EnvBlockGuard(ptr::null_mut())
            };

            let mut desktop_wide = to_wide_null(self.target.desktop());
            let app_wide: Vec<u16> = worker_exe
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let cmd_str = build_worker_command_line(worker_exe, pipe_path, nonce);
            // CreateProcessAsUserW / CreateProcessWithTokenW require mutable UTF-16 lpCommandLine.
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
                let err = io::Error::last_os_error();
                if err.raw_os_error() == Some(ERROR_PRIVILEGE_NOT_HELD) {
                    let mut cmd_wide_retry = to_wide_null(&cmd_str);
                    let fallback_ok = unsafe {
                        CreateProcessWithTokenW(
                            self.primary_token.as_raw(),
                            LOGON_WITH_PROFILE,
                            app_wide.as_ptr(),
                            cmd_wide_retry.as_mut_ptr(),
                            creation_flags,
                            env_guard.0,
                            ptr::null(),
                            &mut si,
                            &mut pi,
                        )
                    };
                    if fallback_ok == 0 {
                        return Err(format!(
                            "create_process_with_token_failed:{}",
                            io::Error::last_os_error()
                        ));
                    }
                } else {
                    return Err(format!("create_process_as_user_failed:{err}"));
                }
            }

            let _thread_guard = OwnedHandle::from_raw(pi.hThread);
            let process_guard = OwnedHandle::from_raw(pi.hProcess)
                .ok_or_else(|| "create_process_as_user_null_process_handle".to_string())?;

            Ok(ActiveUserWorkerProcess {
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

    fn resolve_active_user_target() -> Result<ActiveUserSessionTarget, String> {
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
                has_user_token: entry.SessionId > 0
                    && entry.State == 0
                    && has_user_token(entry.SessionId),
            })
            .collect();

        let active_console_sid = unsafe { WTSGetActiveConsoleSessionId() };
        select_active_interactive_user_session(&candidates, active_console_sid)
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
        // First pointer-sized field of TOKEN_USER is PSID (`User.Sid`).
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

    fn resolve_linked_elevated_token(user_token: &OwnedHandle) -> Option<OwnedHandle> {
        let mut elevation_type: DWORD = 0;
        let mut returned: DWORD = 0;
        let ok = unsafe {
            GetTokenInformation(
                user_token.as_raw(),
                TOKEN_ELEVATION_TYPE_CLASS,
                (&mut elevation_type as *mut DWORD).cast::<c_void>(),
                std::mem::size_of::<DWORD>() as DWORD,
                &mut returned,
            )
        };
        if ok == 0 || elevation_type != TOKEN_ELEVATION_TYPE_LIMITED {
            return None;
        }
        let mut raw_linked: HANDLE = ptr::null_mut();
        let ok = unsafe {
            GetTokenInformation(
                user_token.as_raw(),
                TOKEN_LINKED_TOKEN_CLASS,
                (&mut raw_linked as *mut HANDLE).cast::<c_void>(),
                std::mem::size_of::<HANDLE>() as DWORD,
                &mut returned,
            )
        };
        if ok == 0 {
            return None;
        }
        OwnedHandle::from_raw(raw_linked)
    }

    /// Resolves the authorized active interactive user session (`winsta0\default`) when
    /// running inside Windows Session 0 (`LocalSystem` service). Returns `Ok(None)` when
    /// running outside Session 0 so callers fall back to `tokio::process::Command`.
    pub fn prepare_active_user_launch() -> Result<Option<PreparedActiveUserLaunch>, String> {
        if current_process_session_id()? != 0 {
            return Ok(None);
        }

        let target = resolve_active_user_target()?;
        let mut raw_user_token: HANDLE = ptr::null_mut();
        let ok = unsafe { WTSQueryUserToken(target.session_id, &mut raw_user_token) };
        if ok == 0 {
            return Err(format!(
                "wts_query_user_token_failed:{}",
                io::Error::last_os_error()
            ));
        }
        let user_token = OwnedHandle::from_raw(raw_user_token)
            .ok_or_else(|| "wts_query_user_token_null_handle".to_string())?;

        let user_sid = extract_token_user_sid(&user_token)?;
        // Validate SID upfront before creating pipe or spawning anything.
        let _ = build_pipe_security_sddl(&user_sid)?;

        let linked_token = resolve_linked_elevated_token(&user_token);
        let source_token = linked_token.as_ref().unwrap_or(&user_token);

        let mut raw_primary: HANDLE = ptr::null_mut();
        let ok = unsafe {
            DuplicateTokenEx(
                source_token.as_raw(),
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
            .ok_or_else(|| "duplicate_user_token_null_handle".to_string())?;

        Ok(Some(PreparedActiveUserLaunch {
            primary_token,
            user_sid,
            target,
        }))
    }
}

#[cfg(windows)]
pub(crate) use win32::prepare_active_user_launch;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_authorized_active_user_session_succeeds_and_fails_closed_otherwise() {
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
        let target = select_active_interactive_user_session(&sessions, 1)
            .expect("active user session 1 should be selected");
        assert_eq!(target, ActiveUserSessionTarget { session_id: 1 });
        assert_eq!(target.desktop(), r"winsta0\default");

        // Multi-active disambiguates via active_console_session_id, or fails closed when ambiguous.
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
            select_active_interactive_user_session(&multi_active, 3).unwrap(),
            ActiveUserSessionTarget { session_id: 3 }
        );
        assert_eq!(
            select_active_interactive_user_session(&multi_active, 0xFFFF_FFFF).unwrap_err(),
            "ambiguous_interactive_user_sessions"
        );
    }

    #[test]
    fn fails_closed_for_disconnected_session0_tokenless_or_empty_sessions() {
        // Disconnected user session must NOT be reconnected via tscon; must fail closed.
        let disconnected_only = vec![WtsSessionCandidate {
            session_id: 1,
            state: WtsSessionState::Disconnected,
            has_user_token: true,
        }];
        assert_eq!(
            select_active_interactive_user_session(&disconnected_only, 1).unwrap_err(),
            "no_interactive_user_session"
        );

        // Lock screen / active console without user token or Session 0 only must NOT launch Winlogon.
        let no_interactive_user = vec![
            WtsSessionCandidate {
                session_id: 0,
                state: WtsSessionState::Active,
                has_user_token: true,
            },
            WtsSessionCandidate {
                session_id: 1,
                state: WtsSessionState::Connected,
                has_user_token: true,
            },
            WtsSessionCandidate {
                session_id: 2,
                state: WtsSessionState::Active,
                has_user_token: false,
            },
        ];
        assert_eq!(
            select_active_interactive_user_session(&no_interactive_user, 1).unwrap_err(),
            "no_interactive_user_session"
        );
        assert_eq!(
            select_active_interactive_user_session(&[], 0xFFFF_FFFF).unwrap_err(),
            "no_interactive_user_session"
        );
        assert_eq!(
            select_active_interactive_user_session(&[], 0).unwrap_err(),
            "no_interactive_user_session"
        );
    }

    #[test]
    fn pipe_sddl_isolates_strictly_to_expected_user_and_rejects_broad_or_malformed_sids() {
        let user_sid = "S-1-5-21-1000000000-2000000000-3000000000-1001";
        let other_sid = "S-1-5-21-1000000000-2000000000-3000000000-1002";

        let sddl = build_pipe_security_sddl(user_sid).expect("concrete user SID should pass");
        assert_eq!(
            sddl,
            "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;S-1-5-21-1000000000-2000000000-3000000000-1001)"
        );
        assert!(!sddl.contains("S-1-5-11"));
        assert!(!sddl.contains(";WD)"));
        assert!(is_authorized_pipe_principal(user_sid, user_sid));
        assert!(!is_authorized_pipe_principal(user_sid, other_sid));

        // Broad groups, service accounts, and malformed injection strings must fail closed.
        for rejected in [
            "",
            "S-1-5-11",
            "S-1-1-0",
            "S-1-5-4",
            "S-1-5-18",
            "S-1-5-19",
            "S-1-5-20",
            "S-1-5-32-545",
            "S-1-5-21-1-2-3)(A;;GA;;;WD",
            "S-1-5-21--1001",
        ] {
            assert!(
                build_pipe_security_sddl(rejected).is_err(),
                "expected SID `{rejected}` to be rejected"
            );
            assert!(!is_authorized_pipe_principal(user_sid, rejected));
        }
    }

    #[test]
    fn quotes_windows_worker_command_line_without_secure_console() {
        let exe = Path::new(r"C:\Program Files\IM.codes\imcodes-remote-desktop-worker.exe");
        let pipe = r"\\.\pipe\imcodes-rd-1234";
        let cmd = build_worker_command_line(exe, pipe, "abc_123");
        assert_eq!(
            cmd,
            r#""C:\Program Files\IM.codes\imcodes-remote-desktop-worker.exe" --pipe \\.\pipe\imcodes-rd-1234 --nonce abc_123"#
        );
        assert!(!cmd.contains("--secure-console"));
        assert_eq!(quote_windows_arg(r"a b\"), r#""a b\\""#);
        assert_eq!(quote_windows_arg(r#"x"y"#), r#""x\"y""#);
        assert_eq!(quote_windows_arg(""), r#""""#);
    }
}
