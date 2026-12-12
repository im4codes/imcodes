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
#[cfg(unix)]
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
        || lower.starts_with("imcodes-node.")
        || lower.starts_with("imcodes-edge.")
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
                || trimmed.starts_with(&format!("{self_base}{CONTROLLED_NODE_UPGRADE_BACKUP_SUFFIX}")))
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
        if idx == 1 && arg == "install" {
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

/// Evaluates whether a candidate process described by `(exe_path, cmdline_args, has_upgrade_probe,
/// default_state_for_proc)` is a matching `imcodes-node`/`imcodes-edge` daemon using the same
/// `state_dir` or `credential_path` as `self_cfg`.
#[cfg_attr(not(unix), allow(dead_code))]
pub fn matches_edge_daemon_sibling(
    exe_path: &Path,
    cmdline_args: &[String],
    has_upgrade_probe: bool,
    default_state_for_proc: Option<&Path>,
    self_cfg: &EdgeConfig,
    self_exe_name: Option<&str>,
) -> bool {
    if has_upgrade_probe {
        return false;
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

    let explicit_state = parse_flag_value(cmdline_args, "--state-dir");
    let explicit_cred = parse_flag_value(cmdline_args, "--credential");
    let (target_state, target_cred) = match (explicit_state, explicit_cred) {
        (None, None) => {
            let Some(def_state) = default_state_for_proc else {
                return false;
            };
            resolve_default_edge_paths_with(None, None, def_state, &legacy_ts_state_dir())
        }
        (s, c) => resolve_default_edge_paths_with(
            s,
            c,
            default_state_for_proc.unwrap_or(&self_cfg.state_dir),
            &legacy_ts_state_dir(),
        ),
    };

    let norm_self_state = normalize_path_for_compare(&self_cfg.state_dir);
    let norm_self_cred = normalize_path_for_compare(&self_cfg.credential_path);
    normalize_path_for_compare(&target_state) == norm_self_state
        || normalize_path_for_compare(&target_cred) == norm_self_cred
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
    #[allow(dead_code)]
    pub fn from_guard(guard: InstanceLockGuard) -> Self {
        Self {
            inner: Arc::new(Mutex::new(Some(guard))),
        }
    }

    pub fn release(&self) {
        let mut slot = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        *slot = None;
    }

    #[allow(dead_code)]
    pub fn reacquire_best_effort(&self, cfg: &EdgeConfig, current_exe: &Path) {
        let mut slot = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_some() {
            return;
        }
        let lock_path = cfg.state_dir.join(EDGE_DAEMON_LOCK_FILE);
        if let Ok(mut guard) = InstanceLockGuard::try_acquire_os(&lock_path) {
            let rec = InstanceLockRecord {
                pid: std::process::id(),
                exe: current_exe.to_string_lossy().into_owned(),
                started_at: now_epoch_ms(),
            };
            let _ = guard.write_record(&rec);
            *slot = Some(guard);
        }
    }
}

pub fn read_instance_lock_record(lock_path: &Path) -> Option<InstanceLockRecord> {
    let raw = fs::read_to_string(lock_path).ok()?;
    serde_json::from_str::<InstanceLockRecord>(raw.trim()).ok()
}

#[cfg(unix)]
fn is_pid_alive_non_zombie(pid: u32) -> bool {
    if pid <= 1 {
        return false;
    }
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if rc != 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ESRCH) {
            return false;
        }
    }
    #[cfg(target_os = "linux")]
    if let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) {
        if let Some(after_comm) = stat.rsplit_once(')').map(|(_, rest)| rest.trim_start()) {
            if after_comm.starts_with('Z') {
                return false;
            }
        }
    }
    true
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
fn proc_pid_default_state_dir(pid: u32) -> Option<PathBuf> {
    let uid = proc_pid_uid(pid)?;
    if uid == 0 {
        return Some(PathBuf::from("/etc/imcodes/node"));
    }
    let env = proc_pid_environ_entries(pid)?;
    for entry in env {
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
) -> Option<PathBuf> {
    if pid <= 1 || pid == std::process::id() {
        return None;
    }
    let exe = fs::read_link(format!("/proc/{pid}/exe")).ok()?;
    let cmdline = proc_pid_cmdline(pid)?;
    let env_entries = proc_pid_environ_entries(pid);
    let has_probe = env_entries
        .as_ref()
        .is_some_and(|vars| vars.iter().any(|v| v == "IMCODES_EDGE_UPGRADE_PROBE=1"));
    let default_state = proc_pid_default_state_dir(pid);
    if matches_edge_daemon_sibling(
        &exe,
        &cmdline,
        has_probe,
        default_state.as_deref(),
        self_cfg,
        self_exe_name,
    ) {
        Some(exe)
    } else {
        None
    }
}

#[cfg(target_os = "linux")]
fn list_matching_linux_sibling_pids(
    self_cfg: &EdgeConfig,
    self_exe: &Path,
) -> Vec<(u32, PathBuf)> {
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
        if let Some(exe) = verify_linux_daemon_sibling(pid, self_cfg, self_exe_name) {
            out.push((pid, exe));
        }
    }
    out
}

#[cfg(unix)]
fn terminate_pid_verified(pid: u32, reason: &str, exe_label: &str) {
    if pid <= 1 || pid == std::process::id() || !is_pid_alive_non_zombie(pid) {
        return;
    }
    eprintln!("imcodes-edge: terminating {reason} pid={pid} exe={exe_label}");
    unsafe {
        libc::kill(pid as libc::pid_t, libc::SIGTERM);
    }
    let deadline = Instant::now() + SIBLING_TERM_WAIT;
    while Instant::now() < deadline {
        if !is_pid_alive_non_zombie(pid) {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    if is_pid_alive_non_zombie(pid) {
        eprintln!("imcodes-edge: force-killing unresponsive {reason} pid={pid}");
        unsafe {
            libc::kill(pid as libc::pid_t, libc::SIGKILL);
        }
        let kill_deadline = Instant::now() + Duration::from_millis(500);
        while Instant::now() < kill_deadline {
            if !is_pid_alive_non_zombie(pid) {
                return;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }
}

#[cfg(target_os = "linux")]
fn cleanup_stale_linux_siblings_after_lock(cfg: &EdgeConfig, current_exe: &Path) {
    let ppid = unsafe { libc::getppid() as u32 };
    let self_exe_name = current_exe
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_string());
    let mut deferred_ppid: Option<u32> = None;

    for (pid, exe) in list_matching_linux_sibling_pids(cfg, current_exe) {
        if pid == ppid {
            // During a non-systemd upgrade handoff from an older daemon without lock support,
            // our parent briefly stays alive to write last-upgrade-result.json and exit.
            deferred_ppid = Some(pid);
            continue;
        }
        terminate_pid_verified(pid, "stale sibling daemon", &exe.to_string_lossy());
    }

    if let Some(old_ppid) = deferred_ppid {
        let cfg_clone = cfg.clone();
        let _ = std::thread::Builder::new()
            .name("imcodes-ppid-reaper".to_string())
            .spawn(move || {
                std::thread::sleep(PPID_EXIT_GRACE);
                if let Some(exe) =
                    verify_linux_daemon_sibling(old_ppid, &cfg_clone, self_exe_name.as_deref())
                {
                    terminate_pid_verified(
                        old_ppid,
                        "lingering upgrade parent daemon",
                        &exe.to_string_lossy(),
                    );
                }
            });
    }
}

/// Pure lock acquisition decision loop used by both production OS locks and deterministic
/// unit tests (same-PID `.exec()` handoff, upgrade handoff retry, superseded holder eviction).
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
) -> Result<bool, InstanceLockConflict>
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
            AcquireLockOutcome::Acquired => return Ok(true),
            AcquireLockOutcome::Error(_) => return Ok(false),
            AcquireLockOutcome::WouldBlock => {}
        }

        let holder = read_holder();
        if let Some(ref rec) = holder {
            if rec.pid == self_pid {
                // Same-PID `.exec()` handoff: treat existing self-owned lock as re-entrant.
                return Ok(true);
            }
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

        if Instant::now() >= deadline {
            return Err(InstanceLockConflict { holder });
        }
        std::thread::sleep(retry_poll);
    }
}

/// Acquires the single-instance lock for `cfg.state_dir` and cleans up any stale or
/// `.upgrade-old (deleted)` sibling daemons sharing the same `state_dir`.
pub fn acquire_daemon_instance_lock(
    cfg: &EdgeConfig,
    current_exe: &Path,
) -> Result<InstanceLockHandle, InstanceLockConflict> {
    let _ = fs::create_dir_all(&cfg.state_dir);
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

    let ok = acquire_lock_loop_with(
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
                if let Some(exe) = verify_linux_daemon_sibling(holder.pid, cfg, self_exe_name) {
                    terminate_pid_verified(
                        holder.pid,
                        "superseded lock-holding daemon",
                        &exe.to_string_lossy(),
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

    if !ok {
        eprintln!(
            "imcodes-edge: warning: failed to acquire lock file {}, continuing",
            lock_path.display()
        );
        return Ok(InstanceLockHandle {
            inner: Arc::new(Mutex::new(None)),
        });
    }

    if let Some(ref mut guard) = acquired_guard {
        let record = InstanceLockRecord {
            pid: self_pid,
            exe: current_exe.to_string_lossy().into_owned(),
            started_at: now_epoch_ms(),
        };
        let _ = guard.write_record(&record);
    }

    #[cfg(target_os = "linux")]
    if !is_superseded_exe_path(current_exe) {
        cleanup_stale_linux_siblings_after_lock(cfg, current_exe);
    }

    Ok(InstanceLockHandle {
        inner: Arc::new(Mutex::new(acquired_guard)),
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
    fn same_pid_exec_handoff_reenters_lock_cleanly() {
        let mut attempts = 0usize;
        let res = acquire_lock_loop_with(
            4242,
            Path::new("/usr/local/bin/imcodes-node"),
            Duration::from_millis(200),
            Duration::from_millis(10),
            || {
                attempts += 1;
                AcquireLockOutcome::WouldBlock
            },
            || {
                Some(InstanceLockRecord {
                    pid: 4242,
                    exe: "/usr/local/bin/imcodes-node".into(),
                    started_at: 1000,
                })
            },
            || true,
            |_| unreachable!("same-PID .exec() handoff must not terminate itself"),
        );
        assert_eq!(res, Ok(true));
        assert_eq!(attempts, 1);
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
        assert_eq!(res, Ok(true));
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
                holder: Some(InstanceLockRecord { pid: 6000, .. })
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
        assert_eq!(res, Ok(true));
        assert_eq!(*evicted.borrow(), vec![7001]);
        assert_eq!(attempts, 2);
    }

    #[test]
    fn sibling_matching_strictly_isolates_state_dir_probes_and_unrelated_processes() {
        let dir_a = std::env::temp_dir().join(format!("imcodes_lock_a_{}", Uuid::new_v4()));
        let dir_b = std::env::temp_dir().join(format!("imcodes_lock_b_{}", Uuid::new_v4()));
        let _ = fs::create_dir_all(&dir_a);
        let _ = fs::create_dir_all(&dir_b);
        let cfg_a = test_cfg(&dir_a);
        let dir_a_str = dir_a.to_string_lossy().to_string();
        let dir_b_str = dir_b.to_string_lossy().to_string();
        let cred_a_str = cfg_a.credential_path.to_string_lossy().to_string();

        // Matching .upgrade-old (deleted) daemon for same --state-dir
        assert!(matches_edge_daemon_sibling(
            Path::new("/usr/local/bin/imcodes-node.upgrade-old (deleted)"),
            &[
                "/usr/local/bin/imcodes-node".into(),
                "--headless".into(),
                "--state-dir".into(),
                dir_a_str.clone(),
            ],
            false,
            None,
            &cfg_a,
            Some("imcodes-node"),
        ));

        // Matching via --credential even without --state-dir
        assert!(matches_edge_daemon_sibling(
            Path::new("/usr/local/bin/imcodes-edge"),
            &[
                "/usr/local/bin/imcodes-edge".into(),
                format!("--credential={cred_a_str}"),
            ],
            false,
            None,
            &cfg_a,
            Some("imcodes-edge"),
        ));

        // Different --state-dir MUST NOT match
        assert!(!matches_edge_daemon_sibling(
            Path::new("/usr/local/bin/imcodes-node"),
            &[
                "/usr/local/bin/imcodes-node".into(),
                "--state-dir".into(),
                dir_b_str,
            ],
            false,
            None,
            &cfg_a,
            Some("imcodes-node"),
        ));

        // Upgrade probe MUST NOT match
        assert!(!matches_edge_daemon_sibling(
            Path::new("/usr/local/bin/imcodes-node"),
            &[
                "/usr/local/bin/imcodes-node".into(),
                "--state-dir".into(),
                dir_a_str.clone(),
            ],
            true,
            None,
            &cfg_a,
            Some("imcodes-node"),
        ));

        // Install / utility invocations MUST NOT match
        assert!(!matches_edge_daemon_sibling(
            Path::new("/usr/local/bin/imcodes-node"),
            &[
                "/usr/local/bin/imcodes-node".into(),
                "--install".into(),
                "--state-dir".into(),
                dir_a_str.clone(),
            ],
            false,
            None,
            &cfg_a,
            Some("imcodes-node"),
        ));

        // Unrelated shell / PTY / worker processes MUST NOT match even with state_dir in args
        assert!(!matches_edge_daemon_sibling(
            Path::new("/bin/bash"),
            &["/bin/bash".into(), "-c".into(), dir_a_str],
            false,
            None,
            &cfg_a,
            Some("imcodes-node"),
        ));

        let _ = fs::remove_dir_all(&dir_a);
        let _ = fs::remove_dir_all(&dir_b);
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
