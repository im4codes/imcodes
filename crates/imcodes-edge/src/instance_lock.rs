use crate::config::{
    legacy_ts_state_dir, now_epoch_ms, resolve_default_edge_paths_with, EdgeConfig,
    CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX,
};
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::fs::OpenOptions;
use std::fs::{self, File};
#[cfg(target_os = "linux")]
use std::io::Read;
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const EDGE_DAEMON_LOCK_FILE: &str = "edge-daemon.lock";
const HANDOFF_RETRY_WINDOW: Duration = Duration::from_secs(5);
const HANDOFF_RETRY_POLL: Duration = Duration::from_millis(100);
#[cfg(unix)]
const SIBLING_TERM_WAIT: Duration = Duration::from_millis(1500);
#[cfg(target_os = "linux")]
const PPID_EXIT_GRACE: Duration = Duration::from_secs(6);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstanceLockRecord {
    pub pid: u32,
    pub exe: String,
    pub started_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AcquireLockOutcome {
    Acquired,
    WouldBlock,
    Error(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstanceLockConflict {
    pub holder: Option<InstanceLockRecord>,
    pub error: Option<String>,
}

/// Returns true when an executable path has been superseded on disk (either renamed
/// with `.upgrade-old` or unlinked so `/proc/<pid>/exe` reports ` (deleted)`).
pub fn is_superseded_exe_path(exe: &Path) -> bool {
    let raw = exe.to_string_lossy();
    if raw.contains(" (deleted)") {
        return true;
    }
    exe.file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|name| {
            name.to_ascii_lowercase()
                .contains(CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX)
        })
}

/// Returns true when the current running executable has been superseded on disk.
pub fn current_exe_is_superseded() -> bool {
    std::env::current_exe()
        .map(|p| is_superseded_exe_path(&p))
        .unwrap_or(false)
}

#[cfg_attr(not(unix), allow(dead_code))]
fn is_edge_daemon_exe_name(file_name: &str, self_exe_name: Option<&str>) -> bool {
    let trimmed = file_name.strip_suffix(" (deleted)").unwrap_or(file_name);
    let lower = trimmed.to_ascii_lowercase();
    if lower == "imcodes-node"
        || lower == "imcodes-edge"
        || lower == "imcodes-node-macos"
        || lower == "imcodes-edge-macos"
        || lower.starts_with("imcodes-node.")
        || lower.starts_with("imcodes-edge.")
        || lower.starts_with("imcodes-node-macos.")
        || lower.starts_with("imcodes-edge-macos.")
        || lower == "imcodes-node.exe"
        || lower == "imcodes-edge.exe"
    {
        return true;
    }
    if let Some(self_name) = self_exe_name {
        let self_trimmed = self_name.strip_suffix(" (deleted)").unwrap_or(self_name);
        let self_base = self_trimmed
            .split(CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX)
            .next()
            .unwrap_or(self_trimmed);
        if !self_base.is_empty()
            && (trimmed == self_base
                || trimmed
                    .starts_with(&format!("{self_base}{CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX}")))
        {
            return true;
        }
    }
    false
}

#[cfg_attr(not(unix), allow(dead_code))]
fn parse_flag_value(args: &[String], flag: &str) -> Option<PathBuf> {
    let prefix = format!("{flag}=");
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == flag {
            if let Some(val) = args.get(i + 1) {
                if !val.trim().is_empty() {
                    return Some(PathBuf::from(val));
                }
            }
            i += 2;
            continue;
        }
        if let Some(rest) = arg.strip_prefix(&prefix) {
            if !rest.trim().is_empty() {
                return Some(PathBuf::from(rest));
            }
        }
        i += 1;
    }
    None
}

#[cfg_attr(not(unix), allow(dead_code))]
fn is_non_daemon_cmdline(args: &[String]) -> bool {
    if args.is_empty() {
        return true;
    }
    for (idx, arg) in args.iter().enumerate() {
        if idx == 1 && matches!(arg.as_str(), "install" | "setup-qr" | "port-forward") {
            return true;
        }
        if matches!(
            arg.as_str(),
            "--install"
                | "--version"
                | "-V"
                | "--help"
                | "-h"
                | "--health-watchdog"
                | "--local-panel"
                | "--version-probe"
        ) {
            return true;
        }
    }
    false
}

#[cfg_attr(not(unix), allow(dead_code))]
fn normalize_path_for_compare(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

#[cfg_attr(not(unix), allow(dead_code))]
fn resolve_candidate_flag_path(raw: PathBuf, candidate_cwd: Option<&Path>) -> Option<PathBuf> {
    if raw.is_absolute() {
        Some(raw)
    } else {
        candidate_cwd.map(|cwd| cwd.join(raw))
    }
}

/// Evaluates whether a candidate process described by `(exe_path, cmdline_args,
/// has_upgrade_probe, candidate_cwd, default_state_for_proc)` is a matching
/// `imcodes-node`/`imcodes-edge` daemon using the same `state_dir` as `self_cfg`.
/// Fails closed (`false`) whenever probe status (`has_upgrade_probe: None`), relative flag
/// base directory (`candidate_cwd: None`), or default `state_dir` (`default_state_for_proc: None`)
/// cannot be proven.
#[cfg_attr(not(unix), allow(dead_code))]
pub fn matches_edge_daemon_sibling(
    exe_path: &Path,
    cmdline_args: &[String],
    has_upgrade_probe: Option<bool>,
    candidate_cwd: Option<&Path>,
    default_state_for_proc: Option<&Path>,
    self_cfg: &EdgeConfig,
    self_exe_name: Option<&str>,
) -> bool {
    match has_upgrade_probe {
        // Confirmed NOT an upgrade probe.
        Some(false) => {}
        // Upgrade probe OR unreadable environ -> fail closed.
        Some(true) | None => return false,
    }
    let Some(exe_name) = exe_path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    if !is_edge_daemon_exe_name(exe_name, self_exe_name) {
        return false;
    }
    if is_non_daemon_cmdline(cmdline_args) {
        return false;
    }

    let explicit_state = match parse_flag_value(cmdline_args, "--state-dir") {
        Some(raw) => match resolve_candidate_flag_path(raw, candidate_cwd) {
            Some(p) => Some(p),
            None => return false,
        },
        None => None,
    };
    let explicit_cred = match parse_flag_value(cmdline_args, "--credential") {
        Some(raw) => match resolve_candidate_flag_path(raw, candidate_cwd) {
            Some(p) => Some(p),
            None => return false,
        },
        None => None,
    };

    let target_state = match (explicit_state, explicit_cred) {
        (Some(state), _) => state,
        (None, Some(cred)) => {
            if let Some(parent) = cred.parent().filter(|p| !p.as_os_str().is_empty()) {
                parent.to_path_buf()
            } else {
                let Some(def_state) = default_state_for_proc else {
                    return false;
                };
                def_state.to_path_buf()
            }
        }
        (None, None) => {
            let Some(def_state) = default_state_for_proc else {
                return false;
            };
            resolve_default_edge_paths_with(None, None, def_state, &legacy_ts_state_dir()).0
        }
    };

    normalize_path_for_compare(&target_state) == normalize_path_for_compare(&self_cfg.state_dir)
}

pub struct InstanceLockGuard {
    lock_path: PathBuf,
    #[cfg(unix)]
    file: Option<File>,
    #[cfg(target_os = "windows")]
    file: Option<File>,
}

impl InstanceLockGuard {
    #[cfg(unix)]
    fn try_acquire_os(lock_path: &Path) -> Result<Self, AcquireLockOutcome> {
        use std::os::unix::io::AsRawFd;
        // OpenOptions sets O_CLOEXEC on Unix so exec_linux_systemd_handoff closes the FD in execve().
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(lock_path)
            .map_err(|e| AcquireLockOutcome::Error(format!("open_lock_file:{e}")))?;
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc == 0 {
            return Ok(Self {
                lock_path: lock_path.to_path_buf(),
                file: Some(file),
            });
        }
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::WouldBlock
            || err.raw_os_error() == Some(libc::EWOULDBLOCK)
            || err.raw_os_error() == Some(libc::EAGAIN)
        {
            return Err(AcquireLockOutcome::WouldBlock);
        }
        Err(AcquireLockOutcome::Error(format!("flock_failed:{err}")))
    }

    #[cfg(target_os = "windows")]
    fn try_acquire_os(lock_path: &Path) -> Result<Self, AcquireLockOutcome> {
        use std::ffi::c_void;
        use std::os::windows::ffi::OsStrExt;
        use std::os::windows::io::{AsRawHandle, FromRawHandle, RawHandle};

        #[repr(C)]
        struct Overlapped {
            internal: usize,
            internal_high: usize,
            offset: u32,
            offset_high: u32,
            h_event: *mut c_void,
        }

        #[link(name = "kernel32")]
        extern "system" {
            fn CreateFileW(
                lp_file_name: *const u16,
                dw_desired_access: u32,
                dw_share_mode: u32,
                lp_security_attributes: *const c_void,
                dw_creation_disposition: u32,
                dw_flags_and_attributes: u32,
                h_template_file: *mut c_void,
            ) -> *mut c_void;
            fn LockFileEx(
                h_file: *mut c_void,
                dw_flags: u32,
                dw_reserved: u32,
                n_number_of_bytes_to_lock_low: u32,
                n_number_of_bytes_to_lock_high: u32,
                lp_overlapped: *mut Overlapped,
            ) -> i32;
            fn GetLastError() -> u32;
        }

        const INVALID_HANDLE: isize = -1;
        const GENERIC_READ: u32 = 0x8000_0000;
        const GENERIC_WRITE: u32 = 0x4000_0000;
        const FILE_SHARE_READ: u32 = 0x0000_0001;
        const FILE_SHARE_WRITE: u32 = 0x0000_0002;
        const FILE_SHARE_DELETE: u32 = 0x0000_0004;
        const OPEN_ALWAYS: u32 = 4;
        const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;
        const LOCKFILE_FAIL_IMMEDIATELY: u32 = 0x0000_0001;
        const LOCKFILE_EXCLUSIVE_LOCK: u32 = 0x0000_0002;
        const ERROR_LOCK_VIOLATION: u32 = 33;

        let wide: Vec<u16> = lock_path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                std::ptr::null(),
                OPEN_ALWAYS,
                FILE_ATTRIBUTE_NORMAL,
                std::ptr::null_mut(),
            )
        };
        if handle.is_null() || handle as isize == INVALID_HANDLE {
            let err = std::io::Error::last_os_error();
            return Err(AcquireLockOutcome::Error(format!("create_lock_file:{err}")));
        }
        let file = unsafe { File::from_raw_handle(handle as RawHandle) };
        let mut overlapped = Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0x4000_0000,
            offset_high: 0,
            h_event: std::ptr::null_mut(),
        };
        let locked = unsafe {
            LockFileEx(
                file.as_raw_handle() as *mut c_void,
                LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                0,
                1,
                0,
                &mut overlapped,
            )
        };
        if locked != 0 {
            return Ok(Self {
                lock_path: lock_path.to_path_buf(),
                file: Some(file),
            });
        }
        let code = unsafe { GetLastError() };
        if code == ERROR_LOCK_VIOLATION {
            return Err(AcquireLockOutcome::WouldBlock);
        }
        Err(AcquireLockOutcome::Error(format!(
            "lock_file_ex_failed:{code}"
        )))
    }

    #[cfg(not(any(unix, target_os = "windows")))]
    fn try_acquire_os(lock_path: &Path) -> Result<Self, AcquireLockOutcome> {
        Ok(Self {
            lock_path: lock_path.to_path_buf(),
        })
    }

    fn write_record(&mut self, record: &InstanceLockRecord) -> Result<(), String> {
        let mut json = serde_json::to_string(record).map_err(|e| format!("serialize_lock:{e}"))?;
        json.push('\n');
        #[cfg(any(unix, target_os = "windows"))]
        if let Some(ref mut file) = self.file {
            file.seek(SeekFrom::Start(0))
                .map_err(|e| format!("seek_lock:{e}"))?;
            file.set_len(0).map_err(|e| format!("truncate_lock:{e}"))?;
            file.write_all(json.as_bytes())
                .map_err(|e| format!("write_lock:{e}"))?;
            let _ = file.flush();
            return Ok(());
        }
        fs::write(&self.lock_path, json.as_bytes()).map_err(|e| format!("write_lock_path:{e}"))
    }
}

impl Drop for InstanceLockGuard {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(file) = self.file.take() {
            use std::os::unix::io::AsRawFd;
            unsafe {
                libc::flock(file.as_raw_fd(), libc::LOCK_UN);
            }
        }
        #[cfg(target_os = "windows")]
        if let Some(file) = self.file.take() {
            use std::ffi::c_void;
            use std::os::windows::io::AsRawHandle;

            #[repr(C)]
            struct Overlapped {
                internal: usize,
                internal_high: usize,
                offset: u32,
                offset_high: u32,
                h_event: *mut c_void,
            }

            #[link(name = "kernel32")]
            extern "system" {
                fn UnlockFileEx(
                    h_file: *mut c_void,
                    dw_reserved: u32,
                    n_number_of_bytes_to_unlock_low: u32,
                    n_number_of_bytes_to_unlock_high: u32,
                    lp_overlapped: *mut Overlapped,
                ) -> i32;
            }

            let mut overlapped = Overlapped {
                internal: 0,
                internal_high: 0,
                offset: 0x4000_0000,
                offset_high: 0,
                h_event: std::ptr::null_mut(),
            };
            unsafe {
                UnlockFileEx(
                    file.as_raw_handle() as *mut c_void,
                    0,
                    1,
                    0,
                    &mut overlapped,
                );
            }
        }
    }
}

#[derive(Clone)]
pub struct InstanceLockHandle {
    inner: Arc<Mutex<Option<InstanceLockGuard>>>,
}

impl InstanceLockHandle {
    pub fn release(&self) {
        let mut slot = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        *slot = None;
    }

    pub fn is_locked(&self) -> bool {
        let slot = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        slot.is_some()
    }

    #[allow(dead_code)]
    pub fn reacquire(&self, cfg: &EdgeConfig, current_exe: &Path) -> Result<(), InstanceLockConflict> {
        let mut slot = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_some() {
            return Ok(());
        }
        let fresh = acquire_daemon_instance_lock(cfg, current_exe)?;
        let fresh_guard = fresh
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .ok_or_else(|| InstanceLockConflict {
                holder: None,
                error: Some("reacquire_missing_os_guard".to_string()),
            })?;
        *slot = Some(fresh_guard);
        Ok(())
    }
}

pub fn read_instance_lock_record(lock_path: &Path) -> Option<InstanceLockRecord> {
    let raw = fs::read_to_string(lock_path).ok()?;
    serde_json::from_str::<InstanceLockRecord>(raw.trim()).ok()
}

/// Parses `(state, starttime_ticks)` from `/proc/<pid>/stat` (fields 3 and 22).
/// Handles executable `comm` names containing spaces or parentheses.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn parse_proc_stat_state_and_starttime(stat: &str) -> Option<(char, u64)> {
    let after_comm = stat.rsplit_once(')')?.1.trim_start();
    let mut parts = after_comm.split_whitespace();
    let state = parts.next()?.chars().next()?;
    // Field 3 was `state`; fields 4..=21 are 18 tokens, so field 22 (`starttime`) is `nth(18)`.
    let starttime = parts.nth(18)?.parse::<u64>().ok()?;
    Some((state, starttime))
}

#[cfg(target_os = "linux")]
#[derive(Debug)]
struct VerifiedSiblingTarget {
    pid: u32,
    start_time_ticks: u64,
    exe: PathBuf,
    pidfd: Option<std::os::unix::io::OwnedFd>,
}

#[cfg(target_os = "linux")]
fn try_open_pidfd(pid: u32) -> Option<std::os::unix::io::OwnedFd> {
    use std::os::unix::io::FromRawFd;
    let raw = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0 as libc::c_uint) };
    if raw >= 0 {
        Some(unsafe { std::os::unix::io::OwnedFd::from_raw_fd(raw as std::os::unix::io::RawFd) })
    } else {
        None
    }
}

#[cfg(target_os = "linux")]
fn proc_pid_state_and_starttime(pid: u32) -> Option<(char, u64)> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    parse_proc_stat_state_and_starttime(&stat)
}

#[cfg(target_os = "linux")]
fn proc_pid_uid(pid: u32) -> Option<u32> {
    let status = fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("Uid:") {
            let first = rest.split_whitespace().next()?;
            return first.parse::<u32>().ok();
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn proc_pid_environ_entries(pid: u32) -> Option<Vec<String>> {
    let mut f = fs::File::open(format!("/proc/{pid}/environ")).ok()?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).ok()?;
    Some(
        buf.split(|&b| b == 0)
            .filter(|s| !s.is_empty())
            .map(|s| String::from_utf8_lossy(s).into_owned())
            .collect(),
    )
}

#[cfg(target_os = "linux")]
fn proc_pid_cmdline(pid: u32) -> Option<Vec<String>> {
    let mut f = fs::File::open(format!("/proc/{pid}/cmdline")).ok()?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).ok()?;
    Some(
        buf.split(|&b| b == 0)
            .filter(|s| !s.is_empty())
            .map(|s| String::from_utf8_lossy(s).into_owned())
            .collect(),
    )
}

#[cfg(target_os = "linux")]
fn proc_pid_default_state_dir(pid: u32, env_entries: &[String]) -> Option<PathBuf> {
    let uid = proc_pid_uid(pid)?;
    if uid == 0 {
        return Some(PathBuf::from("/etc/imcodes/node"));
    }
    for entry in env_entries {
        if let Some(home) = entry.strip_prefix("HOME=") {
            if !home.trim().is_empty() {
                return Some(PathBuf::from(home).join(".imcodes").join("node"));
            }
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn verify_linux_daemon_sibling(
    pid: u32,
    self_cfg: &EdgeConfig,
    self_exe_name: Option<&str>,
) -> Option<VerifiedSiblingTarget> {
    if pid <= 1 || pid == std::process::id() {
        return None;
    }
    // Pin pidfd BEFORE reading /proc/<pid> files so a concurrent PID exit/reuse cannot
    // race the fd binding on kernels supporting pidfd_open (>= 5.3).
    let pidfd = try_open_pidfd(pid);
    let (state_before, start_before) = proc_pid_state_and_starttime(pid)?;
    if state_before == 'Z' {
        return None;
    }
    let exe = fs::read_link(format!("/proc/{pid}/exe")).ok()?;
    let cmdline = proc_pid_cmdline(pid)?;
    let env_entries = proc_pid_environ_entries(pid)?;
    let has_probe = Some(
        env_entries
            .iter()
            .any(|v| v == "IMCODES_EDGE_UPGRADE_PROBE=1"),
    );
    let cwd = fs::read_link(format!("/proc/{pid}/cwd")).ok();
    let default_state = proc_pid_default_state_dir(pid, &env_entries);
    if !matches_edge_daemon_sibling(
        &exe,
        &cmdline,
        has_probe,
        cwd.as_deref(),
        default_state.as_deref(),
        self_cfg,
        self_exe_name,
    ) {
        return None;
    }
    // Re-check starttime after reading /proc metadata to close the TOCTOU window on
    // older kernels (e.g. CentOS 7 3.10) without pidfd_open.
    let (state_after, start_after) = proc_pid_state_and_starttime(pid)?;
    if state_after == 'Z' || start_after != start_before {
        return None;
    }
    Some(VerifiedSiblingTarget {
        pid,
        start_time_ticks: start_before,
        exe,
        pidfd,
    })
}

#[cfg(target_os = "linux")]
fn list_matching_linux_sibling_pids(
    self_cfg: &EdgeConfig,
    self_exe: &Path,
) -> Vec<VerifiedSiblingTarget> {
    let self_exe_name = self_exe.file_name().and_then(|s| s.to_str());
    let Ok(entries) = fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Ok(pid) = name.to_string_lossy().parse::<u32>() else {
            continue;
        };
        if let Some(target) = verify_linux_daemon_sibling(pid, self_cfg, self_exe_name) {
            out.push(target);
        }
    }
    out
}

#[cfg(target_os = "linux")]
fn is_verified_target_alive_with_same_identity(target: &VerifiedSiblingTarget) -> bool {
    if target.pid <= 1 || target.pid == std::process::id() {
        return false;
    }
    let Some((state, starttime)) = proc_pid_state_and_starttime(target.pid) else {
        return false;
    };
    if state == 'Z' || starttime != target.start_time_ticks {
        return false;
    }
    let rc = unsafe { libc::kill(target.pid as libc::pid_t, 0) };
    if rc != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
        return false;
    }
    true
}

#[cfg(target_os = "linux")]
fn verify_linux_target_before_signal(
    target: &VerifiedSiblingTarget,
    self_cfg: &EdgeConfig,
    self_exe_name: Option<&str>,
) -> bool {
    let Some(fresh) = verify_linux_daemon_sibling(target.pid, self_cfg, self_exe_name) else {
        return false;
    };
    fresh.start_time_ticks == target.start_time_ticks
}

#[cfg(target_os = "linux")]
fn send_signal_to_verified_target(target: &VerifiedSiblingTarget, sig: i32) -> bool {
    if let Some(ref pidfd) = target.pidfd {
        use std::os::unix::io::AsRawFd;
        let rc = unsafe {
            libc::syscall(
                libc::SYS_pidfd_send_signal,
                pidfd.as_raw_fd(),
                sig as libc::c_int,
                std::ptr::null::<libc::siginfo_t>(),
                0 as libc::c_uint,
            )
        };
        if rc == 0 {
            return true;
        }
        let err = std::io::Error::last_os_error().raw_os_error();
        if err != Some(libc::ENOSYS) {
            return false;
        }
    }
    unsafe { libc::kill(target.pid as libc::pid_t, sig) == 0 }
}

/// Core signal-escalation loop decoupled from OS syscalls so PID-reuse races can be
/// deterministic tested across SIGTERM -> wait -> SIGKILL boundaries.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn terminate_verified_sibling_with<FVerify, FSend, FAlive>(
    pid: u32,
    term_wait: Duration,
    kill_wait: Duration,
    poll_step: Duration,
    mut verify_before_signal: FVerify,
    mut send_signal: FSend,
    mut is_same_process_alive: FAlive,
) -> bool
where
    FVerify: FnMut() -> bool,
    FSend: FnMut(i32) -> bool,
    FAlive: FnMut() -> bool,
{
    if pid <= 1 || !is_same_process_alive() || !verify_before_signal() {
        return false;
    }
    if !send_signal(15) {
        return false;
    }
    let deadline = Instant::now() + term_wait;
    while Instant::now() < deadline {
        if !is_same_process_alive() {
            return true;
        }
        std::thread::sleep(poll_step);
    }
    if is_same_process_alive() {
        // Re-verify exact process identity IMMEDIATELY before escalating to SIGKILL so a
        // reused PID is never killed.
        if !verify_before_signal() {
            return false;
        }
        if !send_signal(9) {
            return false;
        }
        let kill_deadline = Instant::now() + kill_wait;
        while Instant::now() < kill_deadline {
            if !is_same_process_alive() {
                return true;
            }
            std::thread::sleep(poll_step);
        }
    }
    !is_same_process_alive()
}

#[cfg(target_os = "linux")]
fn terminate_verified_linux_sibling(
    target: &VerifiedSiblingTarget,
    reason: &str,
    self_cfg: &EdgeConfig,
    self_exe_name: Option<&str>,
) {
    if !is_verified_target_alive_with_same_identity(target) {
        return;
    }
    eprintln!(
        "imcodes-edge: terminating {reason} pid={} start={} exe={}",
        target.pid,
        target.start_time_ticks,
        target.exe.display()
    );
    let _ = terminate_verified_sibling_with(
        target.pid,
        SIBLING_TERM_WAIT,
        Duration::from_millis(500),
        Duration::from_millis(25),
        || verify_linux_target_before_signal(target, self_cfg, self_exe_name),
        |sig| {
            let sig_code = if sig == 9 { libc::SIGKILL } else { libc::SIGTERM };
            send_signal_to_verified_target(target, sig_code)
        },
        || is_verified_target_alive_with_same_identity(target),
    );
}

#[cfg(target_os = "linux")]
fn cleanup_stale_linux_siblings_after_lock(cfg: &EdgeConfig, current_exe: &Path) {
    let ppid = unsafe { libc::getppid() as u32 };
    let self_exe_name = current_exe
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_string());
    let mut deferred_ppid: Option<VerifiedSiblingTarget> = None;

    for target in list_matching_linux_sibling_pids(cfg, current_exe) {
        if target.pid == ppid {
            // Pin ppid's starttime + pidfd AT STARTUP before waiting for its graceful exit.
            deferred_ppid = Some(target);
            continue;
        }
        terminate_verified_linux_sibling(
            &target,
            "stale sibling daemon",
            cfg,
            self_exe_name.as_deref(),
        );
    }

    if let Some(old_ppid_target) = deferred_ppid {
        let cfg_clone = cfg.clone();
        let _ = std::thread::Builder::new()
            .name("imcodes-ppid-reaper".to_string())
            .spawn(move || {
                std::thread::sleep(PPID_EXIT_GRACE);
                if verify_linux_target_before_signal(
                    &old_ppid_target,
                    &cfg_clone,
                    self_exe_name.as_deref(),
                ) {
                    terminate_verified_linux_sibling(
                        &old_ppid_target,
                        "lingering upgrade parent daemon",
                        &cfg_clone,
                        self_exe_name.as_deref(),
                    );
                }
            });
    }
}

/// Pure lock acquisition decision loop used by both production OS locks and deterministic
/// unit tests (upgrade handoff retry, superseded holder eviction, fail-closed errors).
/// Never returns `Ok(())` without `AcquireLockOutcome::Acquired` actually succeeding.
#[allow(clippy::too_many_arguments)]
pub fn acquire_lock_loop_with<FAcq, FRead, FIsMain, FTerminate>(
    self_pid: u32,
    self_exe: &Path,
    retry_window: Duration,
    retry_poll: Duration,
    mut try_acquire: FAcq,
    mut read_holder: FRead,
    is_systemd_main: FIsMain,
    mut terminate_holder: FTerminate,
) -> Result<(), InstanceLockConflict>
where
    FAcq: FnMut() -> AcquireLockOutcome,
    FRead: FnMut() -> Option<InstanceLockRecord>,
    FIsMain: Fn() -> bool,
    FTerminate: FnMut(&InstanceLockRecord) -> bool,
{
    let deadline = Instant::now() + retry_window;
    let is_main = is_systemd_main();
    let self_superseded = is_superseded_exe_path(self_exe);
    let mut terminated_pids = Vec::new();

    loop {
        match try_acquire() {
            AcquireLockOutcome::Acquired => return Ok(()),
            AcquireLockOutcome::Error(err) => {
                return Err(InstanceLockConflict {
                    holder: read_holder(),
                    error: Some(err),
                });
            }
            AcquireLockOutcome::WouldBlock => {}
        }

        let holder = read_holder();
        if let Some(ref rec) = holder {
            if rec.pid != self_pid {
                let holder_superseded = is_superseded_exe_path(Path::new(&rec.exe));
                if !self_superseded
                    && (is_main || holder_superseded)
                    && !terminated_pids.contains(&rec.pid)
                {
                    terminated_pids.push(rec.pid);
                    if terminate_holder(rec) {
                        continue;
                    }
                }
            }
        }

        if Instant::now() >= deadline {
            let error = holder
                .as_ref()
                .filter(|r| r.pid == self_pid)
                .map(|_| "self_pid_lock_held".to_string());
            return Err(InstanceLockConflict { holder, error });
        }
        std::thread::sleep(retry_poll);
    }
}

/// Acquires the single-instance lock for `cfg.state_dir` and cleans up any stale or
/// `.upgrade-old (deleted)` sibling daemons sharing the same `state_dir`.
/// Fails closed with `Err(InstanceLockConflict)` whenever a real OS lock guard cannot be acquired.
pub fn acquire_daemon_instance_lock(
    cfg: &EdgeConfig,
    current_exe: &Path,
) -> Result<InstanceLockHandle, InstanceLockConflict> {
    if let Err(err) = fs::create_dir_all(&cfg.state_dir) {
        return Err(InstanceLockConflict {
            holder: None,
            error: Some(format!("create_state_dir:{err}")),
        });
    }
    let lock_path = cfg.state_dir.join(EDGE_DAEMON_LOCK_FILE);
    let self_pid = std::process::id();
    let mut acquired_guard: Option<InstanceLockGuard> = None;

    #[cfg(target_os = "linux")]
    let is_systemd_main = || crate::service::current_systemd_main_pid_unit().is_some();
    #[cfg(not(target_os = "linux"))]
    let is_systemd_main = || false;

    let self_exe_name = current_exe.file_name().and_then(|s| s.to_str());
    #[cfg(unix)]
    let ppid = unsafe { libc::getppid() as u32 };

    acquire_lock_loop_with(
        self_pid,
        current_exe,
        HANDOFF_RETRY_WINDOW,
        HANDOFF_RETRY_POLL,
        || match InstanceLockGuard::try_acquire_os(&lock_path) {
            Ok(g) => {
                acquired_guard = Some(g);
                AcquireLockOutcome::Acquired
            }
            Err(outcome) => outcome,
        },
        || read_instance_lock_record(&lock_path),
        is_systemd_main,
        |holder| {
            #[cfg(target_os = "linux")]
            {
                if holder.pid == ppid && !is_systemd_main() {
                    return false;
                }
                if let Some(target) = verify_linux_daemon_sibling(holder.pid, cfg, self_exe_name)
                {
                    terminate_verified_linux_sibling(
                        &target,
                        "superseded lock-holding daemon",
                        cfg,
                        self_exe_name,
                    );
                    return true;
                }
                false
            }
            #[cfg(not(target_os = "linux"))]
            {
                let _ = (holder, self_exe_name);
                #[cfg(unix)]
                let _ = ppid;
                false
            }
        },
    )?;

    let mut guard = acquired_guard.ok_or_else(|| InstanceLockConflict {
        holder: None,
        error: Some("missing_os_lock_guard".to_string()),
    })?;

    let record = InstanceLockRecord {
        pid: self_pid,
        exe: current_exe.to_string_lossy().into_owned(),
        started_at: now_epoch_ms(),
    };
    let _ = guard.write_record(&record);

    #[cfg(target_os = "linux")]
    if !is_superseded_exe_path(current_exe) {
        cleanup_stale_linux_siblings_after_lock(cfg, current_exe);
    }

    Ok(InstanceLockHandle {
        inner: Arc::new(Mutex::new(Some(guard))),
    })
}

/// Acquires an OS-level exclusive lock protecting first-time credential enrollment and updates
/// for `cred_path` so concurrent `imcodes-edge` / `setup-qr` / `install --anonymous` launches
/// cannot register duplicate identities or overwrite each other.
pub async fn acquire_credential_enroll_lock(cred_path: &Path) -> Result<InstanceLockGuard, String> {
    acquire_credential_enroll_lock_with_timeout(cred_path, Duration::from_secs(30)).await
}

pub async fn acquire_credential_enroll_lock_with_timeout(
    cred_path: &Path,
    timeout: Duration,
) -> Result<InstanceLockGuard, String> {
    let lock_dir = cred_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(lock_dir).map_err(|e| format!("create_enroll_lock_dir:{e}"))?;
    let cred_name = cred_path
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("credential.json");
    let lock_path = lock_dir.join(format!(".{cred_name}.enroll.lock"));
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        match InstanceLockGuard::try_acquire_os(&lock_path) {
            Ok(guard) => return Ok(guard),
            Err(AcquireLockOutcome::WouldBlock) => {
                if tokio::time::Instant::now() >= deadline {
                    return Err(format!(
                        "credential_enroll_lock_timeout:{}",
                        lock_path.display()
                    ));
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Err(AcquireLockOutcome::Error(err)) => return Err(err),
            Err(AcquireLockOutcome::Acquired) => {
                return Err("unexpected_enroll_lock_outcome".to_string());
            }
        }
    }
}

#[cfg(test)]
pub(crate) fn try_acquire_test_instance_lock_handle(
    state_dir: &Path,
    retry_window: Duration,
) -> Result<InstanceLockHandle, InstanceLockConflict> {
    fs::create_dir_all(state_dir).map_err(|err| InstanceLockConflict {
        holder: None,
        error: Some(format!("create_state_dir:{err}")),
    })?;
    let lock_path = state_dir.join(EDGE_DAEMON_LOCK_FILE);
    let self_pid = std::process::id();
    let mut acquired_guard: Option<InstanceLockGuard> = None;
    acquire_lock_loop_with(
        self_pid,
        Path::new("imcodes-edge"),
        retry_window,
        Duration::from_millis(10),
        || match InstanceLockGuard::try_acquire_os(&lock_path) {
            Ok(g) => {
                acquired_guard = Some(g);
                AcquireLockOutcome::Acquired
            }
            Err(outcome) => outcome,
        },
        || read_instance_lock_record(&lock_path),
        || false,
        |_| false,
    )?;
    let mut guard = acquired_guard.ok_or_else(|| InstanceLockConflict {
        holder: None,
        error: Some("missing_os_lock_guard".to_string()),
    })?;
    let _ = guard.write_record(&InstanceLockRecord {
        pid: self_pid,
        exe: "imcodes-edge".to_string(),
        started_at: now_epoch_ms(),
    });
    Ok(InstanceLockHandle {
        inner: Arc::new(Mutex::new(Some(guard))),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::default_credential_path;
    use uuid::Uuid;

    fn test_cfg(dir: &Path) -> EdgeConfig {
        EdgeConfig {
            credential_path: default_credential_path(dir),
            state_dir: dir.to_path_buf(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        }
    }

    #[test]
    fn detects_superseded_upgrade_old_and_deleted_executables() {
        assert!(is_superseded_exe_path(Path::new(
            "/usr/local/bin/imcodes-node.upgrade-old"
        )));
        assert!(is_superseded_exe_path(Path::new(
            "/usr/local/bin/imcodes-node.upgrade-old (deleted)"
        )));
        assert!(is_superseded_exe_path(Path::new(
            "/usr/local/bin/imcodes-edge (deleted)"
        )));
        assert!(is_superseded_exe_path(Path::new(
            r"C:\Program Files\IM.codes\imcodes-node.exe.upgrade-old"
        )));
        assert!(!is_superseded_exe_path(Path::new(
            "/usr/local/bin/imcodes-node"
        )));
        assert!(!is_superseded_exe_path(Path::new(
            "/usr/local/bin/imcodes-edge"
        )));
    }

    #[test]
    fn same_pid_cloexec_handoff_reacquires_real_os_lock_and_unacquired_lock_fails_closed() {
        // 1. Real CLOEXEC / same-PID metadata on disk still acquires a real OS lock guard.
        let dir = std::env::temp_dir().join(format!("imcodes_lock_exec_{}", Uuid::new_v4()));
        let cfg = test_cfg(&dir);
        fs::create_dir_all(&cfg.state_dir).unwrap();
        let lock_path = dir.join(EDGE_DAEMON_LOCK_FILE);
        // Simulate pre-execve lock record written by the same PID before execve closed O_CLOEXEC fd.
        fs::write(
            &lock_path,
            format!(
                "{{\"pid\":{},\"exe\":\"/old/path\",\"startedAt\":100}}\n",
                std::process::id()
            ),
        )
        .unwrap();
        let exe = PathBuf::from("/usr/local/bin/imcodes-edge");
        let handle = acquire_daemon_instance_lock(&cfg, &exe).unwrap();
        assert!(handle.is_locked());
        let rec = read_instance_lock_record(&lock_path).unwrap();
        assert_eq!(rec.pid, std::process::id());
        assert_eq!(rec.exe, "/usr/local/bin/imcodes-edge");

        #[cfg(unix)]
        {
            use std::os::unix::io::AsRawFd;
            let slot = handle.inner.lock().unwrap();
            let fd = slot.as_ref().unwrap().file.as_ref().unwrap().as_raw_fd();
            let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
            assert_ne!(flags & libc::FD_CLOEXEC, 0, "lock fd must have FD_CLOEXEC");
        }
        handle.release();

        // 2. If OS lock returns Error (e.g., EACCES/EROFS), startup MUST fail closed (never lockless Ok).
        let err_res = acquire_lock_loop_with(
            4242,
            &exe,
            Duration::from_millis(60),
            Duration::from_millis(10),
            || AcquireLockOutcome::Error("flock_failed:EACCES".into()),
            || None,
            || true,
            |_| unreachable!(),
        );
        assert_eq!(
            err_res,
            Err(InstanceLockConflict {
                holder: None,
                error: Some("flock_failed:EACCES".into()),
            })
        );

        // 3. Even if metadata says self_pid, WouldBlock without real Acquired MUST fail closed
        // and MUST NOT kill self_pid.
        let blocked_self = acquire_lock_loop_with(
            4242,
            &exe,
            Duration::from_millis(45),
            Duration::from_millis(15),
            || AcquireLockOutcome::WouldBlock,
            || {
                Some(InstanceLockRecord {
                    pid: 4242,
                    exe: "/usr/local/bin/imcodes-edge".into(),
                    started_at: 1000,
                })
            },
            || true,
            |_| unreachable!("must not signal self_pid"),
        );
        assert_eq!(
            blocked_self,
            Err(InstanceLockConflict {
                holder: Some(InstanceLockRecord {
                    pid: 4242,
                    exe: "/usr/local/bin/imcodes-edge".into(),
                    started_at: 1000,
                }),
                error: Some("self_pid_lock_held".into()),
            })
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn departing_parent_handoff_retries_briefly_and_acquires_without_deadlock() {
        let mut attempts = 0usize;
        let res = acquire_lock_loop_with(
            5001,
            Path::new("/usr/local/bin/imcodes-edge"),
            Duration::from_millis(400),
            Duration::from_millis(15),
            || {
                attempts += 1;
                if attempts < 3 {
                    AcquireLockOutcome::WouldBlock
                } else {
                    AcquireLockOutcome::Acquired
                }
            },
            || {
                Some(InstanceLockRecord {
                    pid: 5000,
                    exe: "/usr/local/bin/imcodes-edge".into(),
                    started_at: 1000,
                })
            },
            || false,
            |_| unreachable!("healthy departing parent must not be killed by non-MainPID"),
        );
        assert_eq!(res, Ok(()));
        assert_eq!(attempts, 3);
    }

    #[test]
    fn healthy_non_exiting_holder_blocks_duplicate_non_main_daemon() {
        let res = acquire_lock_loop_with(
            6001,
            Path::new("/usr/local/bin/imcodes-edge"),
            Duration::from_millis(60),
            Duration::from_millis(15),
            || AcquireLockOutcome::WouldBlock,
            || {
                Some(InstanceLockRecord {
                    pid: 6000,
                    exe: "/usr/local/bin/imcodes-edge".into(),
                    started_at: 1000,
                })
            },
            || false,
            |_| unreachable!("non-MainPID must not kill healthy lock holder"),
        );
        assert!(matches!(
            res,
            Err(InstanceLockConflict {
                holder: Some(InstanceLockRecord { pid: 6000, .. }),
                error: None,
            })
        ));
    }

    #[test]
    fn systemd_main_or_non_superseded_evicts_superseded_lock_holder() {
        let evicted = std::cell::RefCell::new(Vec::new());
        let mut attempts = 0usize;
        let res = acquire_lock_loop_with(
            7002,
            Path::new("/usr/local/bin/imcodes-node"),
            Duration::from_millis(200),
            Duration::from_millis(10),
            || {
                attempts += 1;
                if evicted.borrow().is_empty() {
                    AcquireLockOutcome::WouldBlock
                } else {
                    AcquireLockOutcome::Acquired
                }
            },
            || {
                Some(InstanceLockRecord {
                    pid: 7001,
                    exe: "/usr/local/bin/imcodes-node.upgrade-old (deleted)".into(),
                    started_at: 1000,
                })
            },
            || false,
            |holder| {
                evicted.borrow_mut().push(holder.pid);
                true
            },
        );
        assert_eq!(res, Ok(()));
        assert_eq!(*evicted.borrow(), vec![7001]);
        assert_eq!(attempts, 2);
    }

    #[test]
    fn sibling_matching_fails_closed_on_unreadable_metadata_and_distinct_state_dirs() {
        let dir_a = std::env::temp_dir().join(format!("imcodes_lock_a_{}", Uuid::new_v4()));
        let dir_b = std::env::temp_dir().join(format!("imcodes_lock_b_{}", Uuid::new_v4()));
        let shared_cred_dir =
            std::env::temp_dir().join(format!("imcodes_lock_cred_{}", Uuid::new_v4()));
        let _ = fs::create_dir_all(&dir_a);
        let _ = fs::create_dir_all(&dir_b);
        let _ = fs::create_dir_all(&shared_cred_dir);
        let shared_cred = shared_cred_dir.join("credential.json");
        let cfg_a = EdgeConfig {
            credential_path: shared_cred.clone(),
            state_dir: dir_a.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        let dir_a_str = dir_a.to_string_lossy().to_string();
        let dir_b_str = dir_b.to_string_lossy().to_string();
        let cred_a_str = shared_cred.to_string_lossy().to_string();

        // Matching .upgrade-old (deleted) daemon for same --state-dir
        assert!(matches_edge_daemon_sibling(
            Path::new("/usr/local/bin/imcodes-node.upgrade-old (deleted)"),
            &[
                "/usr/local/bin/imcodes-node".into(),
                "--headless".into(),
                "--state-dir".into(),
                dir_a_str.clone(),
            ],
            Some(false),
            None,
            None,
            &cfg_a,
            Some("imcodes-node"),
        ));

        // Unreadable environ (None) MUST fail closed (could be upgrade probe).
        assert!(!matches_edge_daemon_sibling(
            Path::new("/usr/local/bin/imcodes-node"),
            &[
                "/usr/local/bin/imcodes-node".into(),
                "--state-dir".into(),
                dir_a_str.clone(),
            ],
            None,
            None,
            None,
            &cfg_a,
            Some("imcodes-node"),
        ));

        // Upgrade probe (Some(true)) MUST NOT match.
        assert!(!matches_edge_daemon_sibling(
            Path::new("/usr/local/bin/imcodes-node"),
            &[
                "/usr/local/bin/imcodes-node".into(),
                "--state-dir".into(),
                dir_a_str.clone(),
            ],
            Some(true),
            None,
            None,
            &cfg_a,
            Some("imcodes-node"),
        ));

        // Independent instance sharing --credential with a DIFFERENT --state-dir MUST NOT match.
        assert!(!matches_edge_daemon_sibling(
            Path::new("/usr/local/bin/imcodes-edge"),
            &[
                "/usr/local/bin/imcodes-edge".into(),
                "--state-dir".into(),
                dir_b_str.clone(),
                "--credential".into(),
                cred_a_str.clone(),
            ],
            Some(false),
            None,
            None,
            &cfg_a,
            Some("imcodes-edge"),
        ));

        // --credential only whose parent dir matches self state_dir matches cleanly.
        let cred_in_a = dir_a.join("credential.json");
        assert!(matches_edge_daemon_sibling(
            Path::new("/usr/local/bin/imcodes-edge"),
            &[
                "/usr/local/bin/imcodes-edge".into(),
                format!("--credential={}", cred_in_a.display()),
            ],
            Some(false),
            None,
            None,
            &cfg_a,
            Some("imcodes-edge"),
        ));

        // Relative --state-dir resolves against candidate_cwd (and fails closed if cwd is None).
        let base_parent = dir_a.parent().unwrap();
        let rel_a = dir_a.file_name().unwrap().to_string_lossy().to_string();
        assert!(matches_edge_daemon_sibling(
            Path::new("/usr/local/bin/imcodes-edge"),
            &[
                "/usr/local/bin/imcodes-edge".into(),
                "--state-dir".into(),
                rel_a.clone(),
            ],
            Some(false),
            Some(base_parent),
            None,
            &cfg_a,
            Some("imcodes-edge"),
        ));
        assert!(!matches_edge_daemon_sibling(
            Path::new("/usr/local/bin/imcodes-edge"),
            &[
                "/usr/local/bin/imcodes-edge".into(),
                "--state-dir".into(),
                rel_a,
            ],
            Some(false),
            None,
            None,
            &cfg_a,
            Some("imcodes-edge"),
        ));

        // Omitted flags with unreadable default_state_for_proc (None) MUST NOT fall back to self_cfg.
        assert!(!matches_edge_daemon_sibling(
            Path::new("/usr/local/bin/imcodes-node"),
            &["/usr/local/bin/imcodes-node".into(), "--headless".into()],
            Some(false),
            None,
            None,
            &cfg_a,
            Some("imcodes-node"),
        ));

        // Unrelated shell / PTY / worker processes MUST NOT match even with state_dir in args.
        assert!(!matches_edge_daemon_sibling(
            Path::new("/bin/bash"),
            &["/bin/bash".into(), "-c".into(), dir_a_str],
            Some(false),
            None,
            None,
            &cfg_a,
            Some("imcodes-node"),
        ));

        let _ = fs::remove_dir_all(&dir_a);
        let _ = fs::remove_dir_all(&dir_b);
        let _ = fs::remove_dir_all(&shared_cred_dir);
    }

    #[test]
    fn stat_starttime_parser_and_pid_reuse_guard_abort_signal_escalation() {
        // 1. Parse /proc/<pid>/stat even when comm contains spaces and parentheses.
        let fake_stat = "1234 (imcodes edge (v2)) S 1 1234 1234 0 -1 4194304 100 0 0 0 10 5 0 0 20 0 4 0 987654321 12345 100";
        assert_eq!(
            parse_proc_stat_state_and_starttime(fake_stat),
            Some(('S', 987654321))
        );

        #[cfg(target_os = "linux")]
        {
            let self_stat = fs::read_to_string("/proc/self/stat").unwrap();
            let (state, st) = parse_proc_stat_state_and_starttime(&self_stat).unwrap();
            assert_ne!(state, 'Z');
            assert!(st > 0);
        }

        // 2. PID reuse counterexample: initial check + SIGTERM succeeds, process identity changes
        // before SIGKILL escalation -> verify_before_signal returns false -> SIGKILL MUST NOT fire.
        let signals = std::cell::RefCell::new(Vec::new());
        let mut verify_calls = 0usize;
        let terminated = terminate_verified_sibling_with(
            9999,
            Duration::from_millis(20),
            Duration::from_millis(20),
            Duration::from_millis(5),
            || {
                verify_calls += 1;
                verify_calls == 1 // false on re-check before SIGKILL (PID reused!)
            },
            |sig| {
                signals.borrow_mut().push(sig);
                true
            },
            || true,
        );
        assert!(!terminated);
        assert_eq!(*signals.borrow(), vec![15]);
        assert_eq!(verify_calls, 2);
    }

    #[test]
    fn os_lock_guard_writes_metadata_and_releases_on_handle_release() {
        let dir = std::env::temp_dir().join(format!("imcodes_lock_real_{}", Uuid::new_v4()));
        let cfg = test_cfg(&dir);
        let exe = PathBuf::from("/usr/local/bin/imcodes-edge");
        let handle = acquire_daemon_instance_lock(&cfg, &exe).unwrap();
        let lock_path = dir.join(EDGE_DAEMON_LOCK_FILE);
        let rec = read_instance_lock_record(&lock_path).unwrap();
        assert_eq!(rec.pid, std::process::id());
        assert_eq!(rec.exe, "/usr/local/bin/imcodes-edge");

        #[cfg(any(unix, target_os = "windows"))]
        assert_eq!(
            InstanceLockGuard::try_acquire_os(&lock_path).err(),
            Some(AcquireLockOutcome::WouldBlock)
        );

        handle.release();
        assert!(InstanceLockGuard::try_acquire_os(&lock_path).is_ok());
        let _ = fs::remove_dir_all(&dir);
    }
}
