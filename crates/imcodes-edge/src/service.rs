use crate::config::{
    current_pid, macos_app_bundle_root_for_executable, macos_node_app_config, now_epoch_ms,
    EdgeConfig, CONTROLLED_NODE_HEALTH_LEASE_FILE, CONTROLLED_NODE_LIVENESS_LEASE_FILE,
    SERVICE_MACOS_LABEL, SERVICE_WINDOWS_TASK,
};
#[allow(unused_imports)]
use crate::config::{LEGACY_SERVICE_LINUX_UNIT, SERVICE_LINUX_UNIT};
use crate::enrollment::atomic_write_compact_json;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LeaseRecord {
    pub version: u32,
    pub pid: u32,
    pub updated_at: u64,
}

pub fn write_health_lease(cfg: &EdgeConfig) -> Result<(), String> {
    let record = LeaseRecord {
        version: 1,
        pid: current_pid(),
        updated_at: now_epoch_ms(),
    };
    atomic_write_compact_json(&cfg.health_lease_path(), &record)
}

pub fn write_liveness_lease(cfg: &EdgeConfig) -> Result<(), String> {
    let record = LeaseRecord {
        version: 1,
        pid: current_pid(),
        updated_at: now_epoch_ms(),
    };
    atomic_write_compact_json(&cfg.liveness_lease_path(), &record)
}

#[allow(dead_code)]
pub fn render_linux_systemd_unit(bin_path: &Path, credential_path: &Path, state_dir: &Path) -> String {
    let bin = bin_path.display();
    let cred = credential_path.display();
    let state = state_dir.display();
    format!(
        "[Unit]\n\
Description=IM.codes Agent\n\
After=network-online.target\n\
Wants=network-online.target\n\
\n\
[Service]\n\
Type=simple\n\
ExecStart={bin} --headless --credential {cred} --state-dir {state}\n\
Restart=always\n\
RestartSec=5\n\
WatchdogSec=180\n\
NotifyAccess=all\n\
KillMode=process\n\
MemoryAccounting=yes\n\
MemoryMax=2G\n\
TasksMax=2048\n\
OOMPolicy=continue\n\
\n\
[Install]\n\
WantedBy=multi-user.target\n"
    )
}

#[cfg(target_os = "linux")]
pub fn send_systemd_notify_to(socket: &str, payload: &str) -> Result<(), String> {
    use std::os::linux::net::SocketAddrExt;
    use std::os::unix::net::{SocketAddr, UnixDatagram};
    let trimmed = socket.trim();
    if trimmed.is_empty() {
        return Err("empty_notify_socket".to_string());
    }
    let sock = UnixDatagram::unbound().map_err(|e| format!("sd_notify_socket:{e}"))?;
    let addr = if let Some(abstract_name) = trimmed.strip_prefix('@') {
        SocketAddr::from_abstract_name(abstract_name.as_bytes())
            .map_err(|e| format!("sd_notify_abstract:{e}"))?
    } else {
        SocketAddr::from_pathname(Path::new(trimmed))
            .map_err(|e| format!("sd_notify_path:{e}"))?
    };
    sock.send_to_addr(payload.as_bytes(), &addr)
        .map_err(|e| format!("sd_notify_send:{e}"))?;
    Ok(())
}

#[cfg(not(target_os = "linux"))]
#[allow(dead_code)]
pub fn send_systemd_notify_to(_socket: &str, _payload: &str) -> Result<(), String> {
    Ok(())
}

pub const ENV_UPGRADE_PROBE: &str = "IMCODES_EDGE_UPGRADE_PROBE";

pub fn is_upgrade_probe_process() -> bool {
    std::env::var_os(ENV_UPGRADE_PROBE).is_some_and(|v| v == "1")
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn parse_systemd_unit_from_cgroup(cgroup_content: &str) -> Option<(String, bool)> {
    for line in cgroup_content.lines() {
        let Some((_, path)) = line.rsplit_once(':') else {
            continue;
        };
        let service_seg = path
            .split('/')
            .rev()
            .find(|seg| seg.ends_with(".service"))?;
        let is_user = path.contains("/user.slice/") || path.contains("/user@");
        return Some((service_seg.to_string(), is_user));
    }
    None
}

#[cfg(target_os = "linux")]
const SYSTEMD_SCOPE_PROBE_TIMEOUT: Duration = Duration::from_millis(1000);

#[cfg(target_os = "linux")]
#[derive(Debug, PartialEq, Eq)]
enum SystemdCommandOutput {
    Ok(Vec<u8>),
    Failed,
    TimedOut,
}

#[cfg(target_os = "linux")]
fn run_command_stdout_with_timeout(
    cmd: &mut std::process::Command,
    timeout: Duration,
) -> SystemdCommandOutput {
    use std::io::Read;
    use std::time::Instant;

    if timeout.is_zero() {
        return SystemdCommandOutput::TimedOut;
    }
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return SystemdCommandOutput::Failed,
    };
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return SystemdCommandOutput::Failed;
                }
                let mut buf = Vec::new();
                if let Some(mut stdout) = child.stdout.take() {
                    let _ = stdout.read_to_end(&mut buf);
                }
                return SystemdCommandOutput::Ok(buf);
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return SystemdCommandOutput::TimedOut;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return SystemdCommandOutput::Failed;
            }
        }
    }
}

#[cfg(unix)]
fn parse_systemctl_show_property(stdout: &[u8], prop: &str) -> String {
    let prefix = format!("{prop}=");
    let text = String::from_utf8_lossy(stdout);
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(val) = trimmed.strip_prefix(&prefix) {
            return val.trim().to_string();
        }
        return trimmed.to_string();
    }
    String::new()
}

#[cfg(target_os = "linux")]
fn current_systemd_main_pid_unit_with(
    systemctl_bin: &Path,
    cgroup_unit: Option<(String, bool)>,
    has_invocation: bool,
    has_notify_or_watchdog: bool,
    is_root: bool,
    expected_pid: u32,
    timeout: Duration,
) -> Option<(String, bool)> {
    // systemd < 232 (e.g. CentOS 7 systemd 219) does not set INVOCATION_ID,
    // so accept cgroup unit or NOTIFY_SOCKET/WATCHDOG_USEC and verify MainPID below.
    if !has_invocation && cgroup_unit.is_none() && !has_notify_or_watchdog {
        return None;
    }
    let (unit_name, is_user) = match cgroup_unit {
        Some((u, user)) => (u, user),
        None if has_notify_or_watchdog => (SERVICE_LINUX_UNIT.to_string(), !is_root),
        None => return None,
    };

    let mut cmd = std::process::Command::new(systemctl_bin);
    if is_user {
        cmd.arg("--user");
    }
    cmd.args(["show", "-p", "MainPID", &unit_name]);
    let stdout = match run_command_stdout_with_timeout(&mut cmd, timeout) {
        SystemdCommandOutput::Ok(buf) => buf,
        SystemdCommandOutput::Failed | SystemdCommandOutput::TimedOut => return None,
    };
    let main_pid = parse_systemctl_show_property(&stdout, "MainPID")
        .parse::<u32>()
        .ok()?;
    if main_pid != 0 && main_pid == expected_pid {
        Some((unit_name, is_user))
    } else {
        None
    }
}

#[cfg(target_os = "linux")]
fn current_systemd_main_pid_unit_with_timeout(timeout: Duration) -> Option<(String, bool)> {
    if is_upgrade_probe_process() {
        return None;
    }
    let has_invocation = std::env::var_os("INVOCATION_ID")
        .map(|v| !v.is_empty())
        .unwrap_or(false);
    let has_notify = std::env::var_os("NOTIFY_SOCKET")
        .map(|v| !v.is_empty())
        .unwrap_or(false);
    let has_watchdog = std::env::var_os("WATCHDOG_USEC")
        .map(|v| !v.is_empty())
        .unwrap_or(false);
    let cgroup_unit = fs::read_to_string("/proc/self/cgroup")
        .ok()
        .and_then(|s| parse_systemd_unit_from_cgroup(&s));
    current_systemd_main_pid_unit_with(
        Path::new("systemctl"),
        cgroup_unit,
        has_invocation,
        has_notify || has_watchdog,
        crate::config::is_effective_root(),
        current_pid(),
        timeout,
    )
}

#[cfg(target_os = "linux")]
pub fn current_systemd_main_pid_unit() -> Option<(String, bool)> {
    current_systemd_main_pid_unit_with_timeout(SYSTEMD_SCOPE_PROBE_TIMEOUT)
}

pub fn notify_systemd_state(payload: &str) {
    #[cfg(target_os = "linux")]
    {
        if current_systemd_main_pid_unit().is_none() {
            return;
        }
        if let Some(sock) = std::env::var_os("NOTIFY_SOCKET") {
            let sock_str = sock.to_string_lossy();
            if !sock_str.trim().is_empty() {
                let _ = send_systemd_notify_to(&sock_str, payload);
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = payload;
}

pub fn notify_systemd_ready() {
    notify_systemd_state("READY=1");
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn compute_watchdog_interval(watchdog_usec: &str) -> Option<Duration> {
    let usec = watchdog_usec.trim().parse::<u64>().ok()?;
    if usec == 0 {
        return None;
    }
    let half = (usec / 2).clamp(1_000_000, 60_000_000);
    Some(Duration::from_micros(half))
}

pub fn spawn_linux_systemd_watchdog(mut shutdown_rx: tokio::sync::watch::Receiver<bool>) {
    #[cfg(target_os = "linux")]
    {
        if current_systemd_main_pid_unit().is_none() {
            return;
        }
        let notify_sock = std::env::var("NOTIFY_SOCKET")
            .ok()
            .filter(|s| !s.trim().is_empty());
        let watchdog_interval = std::env::var("WATCHDOG_USEC")
            .ok()
            .and_then(|v| compute_watchdog_interval(&v));
        if notify_sock.is_none() || watchdog_interval.is_none() {
            return;
        }
        let interval = watchdog_interval.unwrap();
        notify_systemd_state("WATCHDOG=1");
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    _ = tokio::time::sleep(interval) => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                        notify_systemd_state("WATCHDOG=1");
                    }
                }
            }
        });
    }
    #[cfg(not(target_os = "linux"))]
    let _ = &mut shutdown_rx;
}

pub const SELF_RSS_MAX_PERCENT: u64 = 30;
pub const SELF_RSS_MAX_CAP_BYTES: u64 = 2 * 1024 * 1024 * 1024;
pub const SELF_RSS_CONSECUTIVE_BREACH_THRESHOLD: u8 = 2;
pub const SELF_RSS_CHECK_INTERVAL: Duration = Duration::from_secs(30);
pub const SELF_RSS_EXIT_CODE: i32 = 42;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SelfRssCheckDecision {
    Ok,
    WarnBreach {
        consecutive: u8,
        rss_bytes: u64,
        limit_bytes: u64,
    },
    RestartRequired {
        consecutive: u8,
        rss_bytes: u64,
        limit_bytes: u64,
    },
}

pub fn compute_self_rss_limit_bytes(host_total_ram_bytes: u64) -> Option<u64> {
    if host_total_ram_bytes == 0 {
        return None;
    }
    let pct_bytes = ((host_total_ram_bytes as u128 * SELF_RSS_MAX_PERCENT as u128) / 100)
        .min(u64::MAX as u128) as u64;
    let limit = pct_bytes.min(SELF_RSS_MAX_CAP_BYTES);
    (limit > 0).then_some(limit)
}

#[derive(Debug, Default)]
pub struct SelfRssGuardState {
    consecutive_breaches: u8,
}

impl SelfRssGuardState {
    pub fn new() -> Self {
        Self {
            consecutive_breaches: 0,
        }
    }

    pub fn consecutive_breaches(&self) -> u8 {
        self.consecutive_breaches
    }

    pub fn evaluate(
        &mut self,
        rss_bytes: Option<u64>,
        host_total_ram_bytes: Option<u64>,
    ) -> SelfRssCheckDecision {
        let (Some(rss), Some(total_ram)) = (rss_bytes, host_total_ram_bytes) else {
            self.consecutive_breaches = 0;
            return SelfRssCheckDecision::Ok;
        };
        let Some(limit) = compute_self_rss_limit_bytes(total_ram) else {
            self.consecutive_breaches = 0;
            return SelfRssCheckDecision::Ok;
        };
        if rss > limit {
            self.consecutive_breaches = self.consecutive_breaches.saturating_add(1);
            if self.consecutive_breaches >= SELF_RSS_CONSECUTIVE_BREACH_THRESHOLD {
                SelfRssCheckDecision::RestartRequired {
                    consecutive: self.consecutive_breaches,
                    rss_bytes: rss,
                    limit_bytes: limit,
                }
            } else {
                SelfRssCheckDecision::WarnBreach {
                    consecutive: self.consecutive_breaches,
                    rss_bytes: rss,
                    limit_bytes: limit,
                }
            }
        } else {
            self.consecutive_breaches = 0;
            SelfRssCheckDecision::Ok
        }
    }
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn parse_proc_statm_resident_bytes(content: &str, page_size: u64) -> Option<u64> {
    if page_size == 0 {
        return None;
    }
    let resident_pages: u64 = content.split_whitespace().nth(1)?.parse().ok()?;
    resident_pages.checked_mul(page_size)
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn parse_proc_meminfo_total_bytes(content: &str) -> Option<u64> {
    for line in content.lines() {
        let Some(rest) = line.strip_prefix("MemTotal:") else {
            continue;
        };
        let kb: u64 = rest.split_whitespace().next()?.parse().ok()?;
        return kb.checked_mul(1024).filter(|&b| b > 0);
    }
    None
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn parse_proc_meminfo_available_bytes(content: &str) -> Option<u64> {
    let mut mem_free: Option<u64> = None;
    for line in content.lines() {
        if let Some(rest) = line.strip_prefix("MemAvailable:") {
            if let Some(kb) = rest.split_whitespace().next().and_then(|v| v.parse::<u64>().ok()) {
                return kb.checked_mul(1024);
            }
        } else if mem_free.is_none() {
            if let Some(rest) = line.strip_prefix("MemFree:") {
                if let Some(kb) = rest.split_whitespace().next().and_then(|v| v.parse::<u64>().ok()) {
                    mem_free = kb.checked_mul(1024);
                }
            }
        }
    }
    mem_free
}

#[cfg(target_os = "linux")]
pub fn read_pid_rss_bytes(pid: u32) -> Option<u64> {
    let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    if page_size <= 0 {
        return None;
    }
    let statm = fs::read_to_string(format!("/proc/{pid}/statm")).ok()?;
    parse_proc_statm_resident_bytes(&statm, page_size as u64)
}

#[cfg(not(target_os = "linux"))]
#[allow(dead_code)]
pub fn read_pid_rss_bytes(_pid: u32) -> Option<u64> {
    None
}

#[cfg(target_os = "linux")]
pub fn read_self_rss_bytes() -> Option<u64> {
    let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    if page_size <= 0 {
        return None;
    }
    let statm = fs::read_to_string("/proc/self/statm").ok()?;
    parse_proc_statm_resident_bytes(&statm, page_size as u64)
}

#[cfg(target_os = "linux")]
pub fn read_host_total_ram_bytes() -> Option<u64> {
    let meminfo = fs::read_to_string("/proc/meminfo").ok()?;
    parse_proc_meminfo_total_bytes(&meminfo)
}

#[cfg(target_os = "linux")]
pub fn read_host_available_ram_bytes() -> Option<u64> {
    let meminfo = fs::read_to_string("/proc/meminfo").ok()?;
    parse_proc_meminfo_available_bytes(&meminfo)
}

#[cfg(target_os = "macos")]
#[allow(deprecated)]
pub fn read_self_rss_bytes() -> Option<u64> {
    let mut info: libc::mach_task_basic_info = unsafe { std::mem::zeroed() };
    let mut count = libc::MACH_TASK_BASIC_INFO_COUNT;
    let kr = unsafe {
        libc::task_info(
            libc::mach_task_self(),
            libc::MACH_TASK_BASIC_INFO,
            (&mut info as *mut libc::mach_task_basic_info).cast::<libc::integer_t>(),
            &mut count,
        )
    };
    if kr == libc::KERN_SUCCESS {
        let rss = unsafe { std::ptr::addr_of!(info.resident_size).read_unaligned() };
        Some(rss)
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
pub fn read_host_total_ram_bytes() -> Option<u64> {
    let mut memsize: u64 = 0;
    let mut len = std::mem::size_of::<u64>();
    let ret = unsafe {
        libc::sysctlbyname(
            c"hw.memsize".as_ptr(),
            (&mut memsize as *mut u64).cast::<libc::c_void>(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    if ret == 0 && len == std::mem::size_of::<u64>() && memsize > 0 {
        Some(memsize)
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
pub fn read_self_rss_bytes() -> Option<u64> {
    use std::ffi::c_void;
    #[repr(C)]
    struct ProcessMemoryCounters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> *mut c_void;
        fn K32GetProcessMemoryInfo(
            process: *mut c_void,
            ppsmem_counters: *mut ProcessMemoryCounters,
            cb: u32,
        ) -> i32;
    }
    let mut counters: ProcessMemoryCounters = unsafe { std::mem::zeroed() };
    let cb = std::mem::size_of::<ProcessMemoryCounters>() as u32;
    counters.cb = cb;
    let ok = unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, cb) };
    if ok != 0 {
        Some(counters.working_set_size as u64)
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
pub fn read_host_available_ram_bytes() -> Option<u64> {
    None
}

#[cfg(target_os = "windows")]
fn read_windows_memory_status() -> Option<(u64, u64)> {
    #[repr(C)]
    struct MemoryStatusEx {
        dw_length: u32,
        dw_memory_load: u32,
        ull_total_phys: u64,
        ull_avail_phys: u64,
        ull_total_page_file: u64,
        ull_avail_page_file: u64,
        ull_total_virtual: u64,
        ull_avail_virtual: u64,
        ull_avail_extended_virtual: u64,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
    }
    let mut status: MemoryStatusEx = unsafe { std::mem::zeroed() };
    status.dw_length = std::mem::size_of::<MemoryStatusEx>() as u32;
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
    if ok != 0 && status.ull_total_phys > 0 {
        Some((status.ull_total_phys, status.ull_avail_phys))
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
pub fn read_host_total_ram_bytes() -> Option<u64> {
    read_windows_memory_status().map(|(total, _)| total)
}

#[cfg(target_os = "windows")]
pub fn read_host_available_ram_bytes() -> Option<u64> {
    read_windows_memory_status().map(|(_, avail)| avail)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
pub fn read_self_rss_bytes() -> Option<u64> {
    None
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
pub fn read_host_total_ram_bytes() -> Option<u64> {
    None
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
pub fn read_host_available_ram_bytes() -> Option<u64> {
    None
}

/// Periodically checks ONLY the `imcodes-edge` daemon's own RSS against
/// `min(2 GiB, 30% of host RAM)`. Two consecutive breaches exit cleanly with
/// `SELF_RSS_EXIT_CODE` so the service manager restarts the daemon without throttling or
/// killing isolated user child workloads.
pub fn spawn_self_rss_watchdog(mut shutdown_rx: tokio::sync::watch::Receiver<bool>) {
    tokio::spawn(async move {
        let mut guard = SelfRssGuardState::new();
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = tokio::time::sleep(SELF_RSS_CHECK_INTERVAL) => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                    match guard.evaluate(read_self_rss_bytes(), read_host_total_ram_bytes()) {
                        SelfRssCheckDecision::Ok => {}
                        SelfRssCheckDecision::WarnBreach { consecutive, rss_bytes, limit_bytes } => {
                            eprintln!(
                                "imcodes-edge: warning: self RSS {} MiB exceeds min(2 GiB, 30%) threshold ({} MiB) (breach {}/{})",
                                rss_bytes / (1024 * 1024),
                                limit_bytes / (1024 * 1024),
                                consecutive,
                                SELF_RSS_CONSECUTIVE_BREACH_THRESHOLD,
                            );
                        }
                        SelfRssCheckDecision::RestartRequired { consecutive, rss_bytes, limit_bytes } => {
                            eprintln!(
                                "imcodes-edge: self RSS {} MiB exceeded min(2 GiB, 30%) threshold ({} MiB) for {} consecutive checks — exiting for service restart",
                                rss_bytes / (1024 * 1024),
                                limit_bytes / (1024 * 1024),
                                consecutive,
                            );
                            std::process::exit(SELF_RSS_EXIT_CODE);
                        }
                    }
                }
            }
        }
    });
}

pub fn is_running_under_linux_systemd() -> bool {
    #[cfg(target_os = "linux")]
    {
        current_systemd_main_pid_unit().is_some()
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SystemdTransientScopeConfig {
    pub is_user: bool,
    pub expand_environment_no: bool,
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub exec_properties: ExecScopeProperties,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub enum ExecScopeProperties {
    AccountingAndSlice,
    SliceOnly,
    AccountingOnly,
    ScopeOnly,
}

impl ExecScopeProperties {
    fn uses_slice(self) -> bool {
        matches!(self, Self::AccountingAndSlice | Self::SliceOnly)
    }

    fn memory_accounting(self) -> bool {
        matches!(self, Self::AccountingAndSlice | Self::AccountingOnly)
    }
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub const ENV_DISABLE_SYSTEMD_SCOPE: &str = "IMCODES_EDGE_DISABLE_SYSTEMD_SCOPE";
pub const EXEC_SYSTEMD_SLICE: &str = "imcodes-exec.slice";
pub const EXEC_SCOPE_PREFIX: &str = "imcodes-exec-";
pub const MAX_LIVE_EXEC_SCOPES: usize = 16;

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn format_exec_scope_unit_name(id: &str) -> String {
    let mut sanitized = String::with_capacity(id.len().min(96));
    let mut changed = false;
    for ch in id.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            if sanitized.len() < 96 {
                sanitized.push(ch);
            } else {
                changed = true;
            }
        } else {
            changed = true;
            if sanitized.len() < 96 {
                sanitized.push('_');
            }
        }
    }
    if sanitized.is_empty() {
        sanitized.push_str("anon");
        changed = true;
    }
    if changed {
        // Append deterministic 8-hex FNV-1a suffix so truncated/sanitized IDs never collide.
        let mut hash: u32 = 0x811c_9dc5;
        for b in id.as_bytes() {
            hash ^= u32::from(*b);
            hash = hash.wrapping_mul(0x0100_0193);
        }
        format!("{EXEC_SCOPE_PREFIX}{sanitized}-{hash:08x}.scope")
    } else {
        format!("{EXEC_SCOPE_PREFIX}{sanitized}.scope")
    }
}

pub fn is_valid_exec_scope_unit_name(unit: &str) -> bool {
    let Some(rest) = unit.strip_prefix(EXEC_SCOPE_PREFIX) else {
        return false;
    };
    let Some(stem) = rest.strip_suffix(".scope") else {
        return false;
    };
    !stem.is_empty()
        && unit.len() <= 128
        && !unit.contains("..")
        && !unit.contains('/')
        && stem
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn exec_scope_memory_properties(properties: ExecScopeProperties) -> Vec<String> {
    let mut args = Vec::new();
    if properties.memory_accounting() {
        args.push("MemoryAccounting=yes".to_string());
    }
    args
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn exec_scope_extra_args(unit_name: &str, properties: ExecScopeProperties) -> Vec<String> {
    let mut args = vec![format!("--unit={unit_name}")];
    if properties.uses_slice() {
        args.push(format!("--slice={EXEC_SYSTEMD_SLICE}"));
    }
    args.push("--description=imcodes-exec".to_string());
    for property in exec_scope_memory_properties(properties) {
        args.push("-p".to_string());
        args.push(property);
    }
    args
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveSystemdExecScope {
    pub unit: String,
    pub active_state: String,
    pub main_pid: Option<u32>,
    pub memory_bytes: Option<u64>,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecSystemdSnapshot {
    pub probe_ok: bool,
    pub slice_memory_bytes: Option<u64>,
    pub live_scopes: Vec<LiveSystemdExecScope>,
}

impl Default for ExecSystemdSnapshot {
    fn default() -> Self {
        Self {
            probe_ok: true,
            slice_memory_bytes: None,
            live_scopes: Vec::new(),
        }
    }
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn parse_systemd_memory_current(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "[not set]" || trimmed.eq_ignore_ascii_case("infinity") {
        return None;
    }
    trimmed.parse::<u64>().ok()
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn parse_systemctl_live_exec_scopes(output: &str) -> Vec<(String, String, String)> {
    let mut out = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(unit) = parts.next() else {
            continue;
        };
        if !is_valid_exec_scope_unit_name(unit) {
            continue;
        }
        let _load = parts.next();
        let active = parts.next().unwrap_or("active").to_string();
        let _sub = parts.next();
        let desc = parts.collect::<Vec<_>>().join(" ");
        out.push((unit.to_string(), active, desc));
    }
    out
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn parse_systemctl_show_properties(
    output: &str,
) -> Vec<std::collections::HashMap<String, String>> {
    let mut records = Vec::new();
    let mut current = std::collections::HashMap::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            if !current.is_empty() {
                records.push(std::mem::take(&mut current));
            }
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            current.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    if !current.is_empty() {
        records.push(current);
    }
    records
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn systemd_transient_scope_args(cfg: &SystemdTransientScopeConfig) -> Vec<String> {
    let mut args = Vec::with_capacity(5);
    if cfg.is_user {
        args.push("--user".to_string());
    }
    args.extend([
        "--scope".to_string(),
        "--quiet".to_string(),
        "--collect".to_string(),
    ]);
    if cfg.expand_environment_no {
        args.push("--expand-environment=no".to_string());
    }
    args
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn trusted_systemd_run_path() -> &'static str {
    for candidate in ["/usr/bin/systemd-run", "/bin/systemd-run"] {
        if std::path::Path::new(candidate).is_file() {
            return candidate;
        }
    }
    "/usr/bin/systemd-run"
}

/// Wraps `(program, args)` in `<trusted-systemd-run> [--user] --scope --quiet --collect [--expand-environment=no] [extra...] -- <program> <args...>`
/// so Linux child workloads run in an independent transient `.scope` outside the daemon cgroup
/// without `systemd-run` pre-expanding `${VAR}` placeholders in shell commands/args.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn wrap_command_with_systemd_scope(
    scope: Option<&SystemdTransientScopeConfig>,
    program: &str,
    args: &[String],
    extra_scope_args: &[String],
) -> (String, Vec<String>) {
    let Some(cfg) = scope else {
        return (program.to_string(), args.to_vec());
    };
    let mut out_args = systemd_transient_scope_args(cfg);
    out_args.extend(extra_scope_args.iter().cloned());
    out_args.push("--".to_string());
    out_args.push(program.to_string());
    out_args.extend(args.iter().cloned());
    (trusted_systemd_run_path().to_string(), out_args)
}

#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnixSystemdScopeSpec {
    pub extra_scope_args: Vec<String>,
    pub delegate_priv_drop: bool,
    pub wrapper_cwd: Option<String>,
}

#[cfg(unix)]
pub const UNIX_CWD_WRAPPER_SCRIPT: &str = "cd -- \"$1\" || exit 125; shift; exec \"$@\"";

/// Wraps `(program, args)` in `/bin/sh -c 'cd -- "$1" || exit 125; shift; exec "$@"' sh <cwd> <program> <args...>`
/// so working directory changes happen after systemd privilege drop without `--working-directory`
/// and without shell-escaping `<cwd>` (safe for spaces, quotes, `$VAR`, leading `-`, and unicode).
#[cfg(unix)]
pub fn wrap_unix_command_with_cwd(
    program: &str,
    args: &[String],
    cwd: &str,
) -> (String, Vec<String>) {
    let mut out = Vec::with_capacity(args.len() + 5);
    out.push("-c".to_string());
    out.push(UNIX_CWD_WRAPPER_SCRIPT.to_string());
    out.push("sh".to_string());
    out.push(cwd.to_string());
    out.push(program.to_string());
    out.extend(args.iter().cloned());
    (
        crate::user_context::trusted_unix_shell_path("sh").to_string(),
        out,
    )
}

/// Shared Unix systemd transient-scope privilege-drop and cwd preparation for `exec` and `terminal`.
#[cfg(unix)]
pub fn prepare_unix_systemd_scope_with_cwd_support(
    target_user: Option<&crate::user_context::UnixTargetUser>,
    resolved_cwd: Option<&str>,
    scope: Option<&SystemdTransientScopeConfig>,
    supports_working_directory: bool,
) -> UnixSystemdScopeSpec {
    let mut extra_scope_args = Vec::new();
    let mut wrapper_cwd = None;
    let delegate_priv_drop = match (target_user, scope) {
        (Some(user), Some(cfg)) if !cfg.is_user => {
            let uid_target = if user.username.is_empty() {
                user.uid.to_string()
            } else {
                user.username.clone()
            };
            extra_scope_args.push(format!("--uid={uid_target}"));
            extra_scope_args.push(format!("--gid={}", user.gid));
            if let Some(dir) = resolved_cwd {
                if supports_working_directory {
                    extra_scope_args.push(format!("--working-directory={dir}"));
                } else {
                    wrapper_cwd = Some(dir.to_string());
                }
            }
            true
        }
        _ => false,
    };
    UnixSystemdScopeSpec {
        extra_scope_args,
        delegate_priv_drop,
        wrapper_cwd,
    }
}

#[cfg(unix)]
pub fn compose_unix_delegated_child_command(
    program: &str,
    args: &[String],
    delegate_priv_drop: bool,
    wrapper_cwd: Option<&str>,
    runtime_plan: Option<&crate::user_context::UnixRuntimeEnvPlan>,
    extra_env: &[(String, String)],
) -> (String, Vec<String>) {
    if !delegate_priv_drop {
        return (program.to_string(), args.to_vec());
    }
    let (cwd_prog, cwd_args) = match wrapper_cwd {
        Some(dir) => wrap_unix_command_with_cwd(program, args, dir),
        None => (program.to_string(), args.to_vec()),
    };
    match runtime_plan {
        Some(plan) => crate::user_context::wrap_command_with_child_env(
            &cwd_prog,
            &cwd_args,
            &plan.env,
            extra_env,
            &plan.env_remove,
        ),
        None => (cwd_prog, cwd_args),
    }
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn parse_systemd_run_supports_working_directory(help_output: &str) -> bool {
    help_output.lines().any(|line| {
        line.split(|c: char| c.is_whitespace() || c == '=' || c == ',')
            .any(|tok| tok == "--working-directory")
    })
}

#[cfg(target_os = "linux")]
static SYSTEMD_RUN_SUPPORTS_WORKING_DIRECTORY: std::sync::OnceLock<bool> =
    std::sync::OnceLock::new();

#[cfg(target_os = "linux")]
pub(crate) fn probe_systemd_run_supports_working_directory_with(
    systemd_run_bin: &Path,
    timeout: Duration,
) -> bool {
    let mut cmd = std::process::Command::new(systemd_run_bin);
    cmd.arg("--help");
    match run_command_stdout_with_timeout(&mut cmd, timeout) {
        SystemdCommandOutput::Ok(stdout) => {
            let text = String::from_utf8_lossy(&stdout);
            parse_systemd_run_supports_working_directory(&text)
        }
        SystemdCommandOutput::Failed | SystemdCommandOutput::TimedOut => false,
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn cached_systemd_run_supports_working_directory_with(
    cache: &std::sync::OnceLock<bool>,
    systemd_run_bin: &Path,
    timeout: Duration,
) -> bool {
    *cache.get_or_init(|| probe_systemd_run_supports_working_directory_with(systemd_run_bin, timeout))
}

#[cfg(target_os = "linux")]
pub fn systemd_run_supports_working_directory() -> bool {
    cached_systemd_run_supports_working_directory_with(
        &SYSTEMD_RUN_SUPPORTS_WORKING_DIRECTORY,
        Path::new(trusted_systemd_run_path()),
        SYSTEMD_SCOPE_PROBE_TIMEOUT,
    )
}

#[cfg(not(target_os = "linux"))]
#[allow(dead_code)]
pub fn systemd_run_supports_working_directory() -> bool {
    false
}

#[cfg(target_os = "linux")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SystemdProbeOutcome {
    Matched,
    MismatchOrFailed,
    TimedOut,
}

#[cfg(target_os = "linux")]
const SYSTEMD_SCOPE_PROBE_ENV_KEY: &str = "IMCODES_SCOPE_PROBE_SENTINEL";
#[cfg(target_os = "linux")]
const SYSTEMD_SCOPE_PROBE_LITERAL: &str = "${IMCODES_SCOPE_PROBE_SENTINEL}";

#[cfg(target_os = "linux")]
fn run_probe_command_with_timeout(
    cmd: &mut std::process::Command,
    timeout: Duration,
    expected_stdout: &[u8],
) -> SystemdProbeOutcome {
    match run_command_stdout_with_timeout(cmd, timeout) {
        SystemdCommandOutput::Ok(buf) if buf == expected_stdout => SystemdProbeOutcome::Matched,
        SystemdCommandOutput::Ok(_) | SystemdCommandOutput::Failed => {
            SystemdProbeOutcome::MismatchOrFailed
        }
        SystemdCommandOutput::TimedOut => SystemdProbeOutcome::TimedOut,
    }
}

#[cfg(target_os = "linux")]
fn probe_systemd_scope_variant(
    systemd_run_bin: &Path,
    cfg: &SystemdTransientScopeConfig,
    extra_args: &[String],
    budget: Duration,
) -> SystemdProbeOutcome {
    let mut cmd = std::process::Command::new(systemd_run_bin);
    cmd.args(systemd_transient_scope_args(cfg))
        .args(extra_args)
        .args([
            "--",
            "/bin/sh",
            "-c",
            "printf %s \"$1\"",
            "_",
            SYSTEMD_SCOPE_PROBE_LITERAL,
        ])
        .env(SYSTEMD_SCOPE_PROBE_ENV_KEY, "EXPANDED");
    run_probe_command_with_timeout(&mut cmd, budget, SYSTEMD_SCOPE_PROBE_LITERAL.as_bytes())
}

#[cfg(target_os = "linux")]
fn init_systemd_transient_scope_with<U, F>(
    disable_env: bool,
    total_budget: Duration,
    unit_lookup: U,
    mut probe_variant: F,
) -> Option<SystemdTransientScopeConfig>
where
    U: FnOnce(Duration) -> Option<(String, bool)>,
    F: FnMut(bool, bool, Duration) -> SystemdProbeOutcome,
{
    use std::time::Instant;

    if disable_env {
        return None;
    }
    let deadline = Instant::now() + total_budget;
    let unit_info = unit_lookup(total_budget);
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return None;
    }
    let (_unit_name, is_user) = unit_info?;
    match probe_variant(is_user, true, remaining) {
        SystemdProbeOutcome::Matched => Some(SystemdTransientScopeConfig {
            is_user,
            expand_environment_no: true,
            exec_properties: ExecScopeProperties::AccountingAndSlice,
        }),
        SystemdProbeOutcome::TimedOut => None,
        SystemdProbeOutcome::MismatchOrFailed => {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return None;
            }
            match probe_variant(is_user, false, remaining) {
                SystemdProbeOutcome::Matched => Some(SystemdTransientScopeConfig {
                    is_user,
                    expand_environment_no: false,
                    exec_properties: ExecScopeProperties::AccountingAndSlice,
                }),
                SystemdProbeOutcome::MismatchOrFailed | SystemdProbeOutcome::TimedOut => None,
            }
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
pub(crate) fn probe_systemd_transient_scope_with_systemctl_for_test(
    systemctl_bin: &Path,
    total_budget: Duration,
) -> Option<SystemdTransientScopeConfig> {
    init_systemd_transient_scope_with(
        false,
        total_budget,
        |budget| {
            current_systemd_main_pid_unit_with(
                systemctl_bin,
                Some(("edge-ctl.service".to_string(), true)),
                true,
                true,
                false,
                current_pid(),
                budget,
            )
        },
        |_, _, _| unreachable!("systemd-run must not run after systemctl discovery fails/times out"),
    )
}

#[cfg(target_os = "linux")]
static SYSTEMD_TRANSIENT_SCOPE_CONFIG: std::sync::OnceLock<Option<SystemdTransientScopeConfig>> =
    std::sync::OnceLock::new();

#[cfg(target_os = "linux")]
pub fn systemd_transient_scope_config() -> Option<&'static SystemdTransientScopeConfig> {
    SYSTEMD_TRANSIENT_SCOPE_CONFIG
        .get_or_init(|| {
            let disable = std::env::var_os(ENV_DISABLE_SYSTEMD_SCOPE)
                .is_some_and(|v| v == "1");
            init_systemd_transient_scope_with(
                disable,
                SYSTEMD_SCOPE_PROBE_TIMEOUT,
                current_systemd_main_pid_unit_with_timeout,
                |is_user, expand_environment_no, remaining| {
                    let cfg = SystemdTransientScopeConfig {
                        is_user,
                        expand_environment_no,
                        exec_properties: ExecScopeProperties::AccountingAndSlice,
                    };
                    probe_systemd_scope_variant(Path::new(trusted_systemd_run_path()), &cfg, &[], remaining)
                },
            )
        })
        .as_ref()
}

#[cfg(target_os = "linux")]
static EXEC_SYSTEMD_SCOPE_CONFIG: std::sync::OnceLock<Option<SystemdTransientScopeConfig>> =
    std::sync::OnceLock::new();

/// Cache both successful degradation and disabled scopes. Only harmless probe
/// payloads are retried; a user command is never retried after a spawn failure.
#[cfg(target_os = "linux")]
pub(crate) fn cached_exec_systemd_scope_config_with<'a>(
    cache: &'a std::sync::OnceLock<Option<SystemdTransientScopeConfig>>,
    systemd_run_bin: &Path,
    total_budget: Duration,
    base_scope: impl FnOnce() -> Option<SystemdTransientScopeConfig>,
) -> Option<&'a SystemdTransientScopeConfig> {
    cache
        .get_or_init(|| {
            if total_budget.is_zero() {
                return None;
            }
            let deadline = std::time::Instant::now() + total_budget;
            let mut cfg = base_scope()?;
            let unit = format!(
                "imcodes-scope-probe-{}.scope",
                uuid::Uuid::new_v4().simple()
            );
            for properties in [
                ExecScopeProperties::AccountingAndSlice,
                ExecScopeProperties::SliceOnly,
                ExecScopeProperties::AccountingOnly,
                ExecScopeProperties::ScopeOnly,
            ] {
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                if remaining.is_zero() {
                    return None;
                }
                cfg.exec_properties = properties;
                let extra_args = exec_scope_extra_args(&unit, properties);
                match probe_systemd_scope_variant(systemd_run_bin, &cfg, &extra_args, remaining) {
                    SystemdProbeOutcome::Matched => return Some(cfg),
                    SystemdProbeOutcome::TimedOut => return None,
                    SystemdProbeOutcome::MismatchOrFailed => {}
                }
            }
            None
        })
        .as_ref()
}

#[cfg(target_os = "linux")]
pub fn exec_systemd_scope_config() -> Option<&'static SystemdTransientScopeConfig> {
    cached_exec_systemd_scope_config_with(
        &EXEC_SYSTEMD_SCOPE_CONFIG,
        Path::new(trusted_systemd_run_path()),
        SYSTEMD_SCOPE_PROBE_TIMEOUT,
        || systemd_transient_scope_config().cloned(),
    )
}

#[cfg(not(target_os = "linux"))]
#[allow(dead_code)]
pub fn exec_systemd_scope_config() -> Option<&'static SystemdTransientScopeConfig> {
    None
}

#[cfg(target_os = "linux")]
const EXEC_SLICE_UPDATE_TIMEOUT: Duration = Duration::from_secs(2);

#[cfg(target_os = "linux")]
static EXEC_SLICE_LIMITS_APPLIED: std::sync::Once = std::sync::Once::new();

#[cfg(target_os = "linux")]
pub fn ensure_exec_systemd_slice_limits(cfg: &SystemdTransientScopeConfig) {
    EXEC_SLICE_LIMITS_APPLIED.call_once(|| {
        apply_exec_systemd_slice_limits_with(cfg, Path::new("systemctl"), EXEC_SLICE_UPDATE_TIMEOUT);
    });
}

#[cfg(target_os = "linux")]
fn systemd_memory_max_is_finite(stdout: &[u8]) -> bool {
    let value = parse_systemctl_show_property(stdout, "MemoryMax");
    if let Some(percent) = value.strip_suffix('%') {
        return percent.parse::<u64>().is_ok_and(|n| n <= 100);
    }
    value.parse::<u64>().is_ok_and(|n| n != u64::MAX)
}

#[cfg(target_os = "linux")]
fn apply_exec_systemd_slice_limits_with(
    cfg: &SystemdTransientScopeConfig,
    systemctl_bin: &Path,
    timeout: Duration,
) {
    let mut query = std::process::Command::new(systemctl_bin);
    if cfg.is_user {
        query.arg("--user");
    }
    // Read the property itself instead of guessing a systemd version. Older
    // managers without MemoryMax return no finite value, so never receive it.
    query.args(["show", "-p", "MemoryMax", EXEC_SYSTEMD_SLICE]);
    let clear_old_cap = match run_command_stdout_with_timeout(&mut query, timeout) {
        SystemdCommandOutput::Ok(buf) => systemd_memory_max_is_finite(&buf),
        _ => false,
    };
    let mut properties = if cfg.exec_properties.uses_slice() {
        exec_scope_memory_properties(cfg.exec_properties)
    } else {
        Vec::new()
    };
    if clear_old_cap {
        // Only lift an existing cap installed by an earlier edge version.
        properties.push("MemoryMax=infinity".to_string());
    }
    if properties.is_empty() {
        return;
    }
    for runtime in [true, false] {
        let mut cmd = std::process::Command::new(systemctl_bin);
        if cfg.is_user {
            cmd.arg("--user");
        }
        cmd.arg("set-property");
        if runtime {
            cmd.arg("--runtime");
        }
        cmd.arg(EXEC_SYSTEMD_SLICE).args(&properties);
        if !matches!(
            run_command_stdout_with_timeout(&mut cmd, timeout),
            SystemdCommandOutput::Failed
        ) {
            break;
        }
    }
}

#[cfg(target_os = "linux")]
pub async fn ensure_exec_systemd_slice_limits_async(cfg: &SystemdTransientScopeConfig) {
    if EXEC_SLICE_LIMITS_APPLIED.is_completed() {
        return;
    }
    let cfg_cloned = cfg.clone();
    let _ = tokio::task::spawn_blocking(move || ensure_exec_systemd_slice_limits(&cfg_cloned)).await;
}

#[cfg(not(target_os = "linux"))]
#[allow(dead_code)]
pub async fn ensure_exec_systemd_slice_limits_async(_cfg: &SystemdTransientScopeConfig) {}

#[cfg(target_os = "linux")]
pub fn stop_exec_systemd_scope(cfg: &SystemdTransientScopeConfig, unit_name: &str) -> bool {
    if !is_valid_exec_scope_unit_name(unit_name) {
        return false;
    }
    let mut kill_cmd = std::process::Command::new("systemctl");
    if cfg.is_user {
        kill_cmd.arg("--user");
    }
    kill_cmd.args([
        "kill",
        "--kill-whom=all",
        "--signal=SIGKILL",
        unit_name,
    ]);
    let _kill_res = run_command_stdout_with_timeout(&mut kill_cmd, Duration::from_secs(3));

    let mut stop_cmd = std::process::Command::new("systemctl");
    if cfg.is_user {
        stop_cmd.arg("--user");
    }
    stop_cmd.args(["stop", unit_name]);
    let stop_res = run_command_stdout_with_timeout(&mut stop_cmd, Duration::from_secs(2));

    let mut reset_cmd = std::process::Command::new("systemctl");
    if cfg.is_user {
        reset_cmd.arg("--user");
    }
    reset_cmd.args(["reset-failed", unit_name]);
    let _ = run_command_stdout_with_timeout(&mut reset_cmd, Duration::from_secs(1));

    // Confirm the unit is actually gone from active/activating/deactivating scopes.
    let mut verify_cmd = std::process::Command::new("systemctl");
    if cfg.is_user {
        verify_cmd.arg("--user");
    }
    verify_cmd.args([
        "list-units",
        "--type=scope",
        "--state=active,activating,reloading,deactivating",
        "--no-legend",
        "--plain",
        unit_name,
    ]);
    match run_command_stdout_with_timeout(&mut verify_cmd, Duration::from_secs(1)) {
        SystemdCommandOutput::Ok(buf) => {
            let live = parse_systemctl_live_exec_scopes(&String::from_utf8_lossy(&buf));
            !live.iter().any(|(u, _, _)| u == unit_name)
        }
        // If verification itself fails/times out, fail closed so callers can retry.
        SystemdCommandOutput::Failed | SystemdCommandOutput::TimedOut => {
            let _ = stop_res;
            false
        }
    }
}

#[cfg(target_os = "linux")]
pub async fn stop_exec_systemd_scope_async(
    cfg: &SystemdTransientScopeConfig,
    unit_name: &str,
) -> bool {
    let cfg_cloned = cfg.clone();
    let unit = unit_name.to_string();
    tokio::task::spawn_blocking(move || stop_exec_systemd_scope(&cfg_cloned, &unit))
        .await
        .unwrap_or(false)
}

#[cfg(not(target_os = "linux"))]
#[allow(dead_code)]
pub async fn stop_exec_systemd_scope_async(
    _cfg: &SystemdTransientScopeConfig,
    _unit_name: &str,
) -> bool {
    false
}

#[cfg(target_os = "linux")]
pub fn query_exec_systemd_state(cfg: &SystemdTransientScopeConfig) -> ExecSystemdSnapshot {
    let mut snapshot = ExecSystemdSnapshot {
        probe_ok: false,
        slice_memory_bytes: None,
        live_scopes: Vec::new(),
    };
    let mut slice_cmd = std::process::Command::new("systemctl");
    if cfg.is_user {
        slice_cmd.arg("--user");
    }
    slice_cmd.args(["show", "-p", "MemoryCurrent", "--value", EXEC_SYSTEMD_SLICE]);
    if let SystemdCommandOutput::Ok(buf) =
        run_command_stdout_with_timeout(&mut slice_cmd, Duration::from_secs(2))
    {
        snapshot.slice_memory_bytes =
            parse_systemd_memory_current(&String::from_utf8_lossy(&buf));
    }

    let mut list_cmd = std::process::Command::new("systemctl");
    if cfg.is_user {
        list_cmd.arg("--user");
    }
    list_cmd.args([
        "list-units",
        "--type=scope",
        "--state=active,activating,reloading,deactivating",
        "--no-legend",
        "--plain",
        "imcodes-exec-*.scope",
    ]);
    let Ok(list_out) = (match run_command_stdout_with_timeout(&mut list_cmd, Duration::from_secs(2)) {
        SystemdCommandOutput::Ok(buf) => Ok(buf),
        _ => Err(()),
    }) else {
        return snapshot;
    };
    snapshot.probe_ok = true;

    let listed = parse_systemctl_live_exec_scopes(&String::from_utf8_lossy(&list_out));
    if listed.is_empty() {
        return snapshot;
    }

    let mut props_by_unit: std::collections::HashMap<
        String,
        std::collections::HashMap<String, String>,
    > = std::collections::HashMap::new();
    let mut show_cmd = std::process::Command::new("systemctl");
    if cfg.is_user {
        show_cmd.arg("--user");
    }
    show_cmd.args(["show", "-p", "Id,MemoryCurrent,MainPID,ActiveState"]);
    for (unit, _, _) in &listed {
        show_cmd.arg(unit);
    }
    if let SystemdCommandOutput::Ok(buf) =
        run_command_stdout_with_timeout(&mut show_cmd, Duration::from_secs(2))
    {
        for rec in parse_systemctl_show_properties(&String::from_utf8_lossy(&buf)) {
            if let Some(id) = rec.get("Id") {
                props_by_unit.insert(id.clone(), rec);
            }
        }
    }

    for (unit, active_state, description) in listed {
        let props = props_by_unit.get(&unit);
        let memory_bytes = props
            .and_then(|p| p.get("MemoryCurrent"))
            .and_then(|v| parse_systemd_memory_current(v));
        let main_pid = props
            .and_then(|p| p.get("MainPID"))
            .and_then(|v| v.parse::<u32>().ok())
            .filter(|&pid| pid > 0);
        let state = props
            .and_then(|p| p.get("ActiveState"))
            .cloned()
            .unwrap_or(active_state);
        snapshot.live_scopes.push(LiveSystemdExecScope {
            unit,
            active_state: state,
            main_pid,
            memory_bytes,
            description,
        });
    }
    snapshot
}

#[cfg(target_os = "linux")]
pub async fn query_exec_systemd_state_async(
    cfg: Option<&SystemdTransientScopeConfig>,
) -> ExecSystemdSnapshot {
    let Some(cfg) = cfg else {
        return ExecSystemdSnapshot::default();
    };
    let cfg_cloned = cfg.clone();
    tokio::task::spawn_blocking(move || query_exec_systemd_state(&cfg_cloned))
        .await
        .unwrap_or_default()
}

#[cfg(not(target_os = "linux"))]
#[allow(dead_code)]
pub async fn query_exec_systemd_state_async(
    _cfg: Option<&SystemdTransientScopeConfig>,
) -> ExecSystemdSnapshot {
    ExecSystemdSnapshot::default()
}

#[cfg(target_os = "linux")]
pub async fn exec_systemd_scope_config_async() -> Option<&'static SystemdTransientScopeConfig> {
    if let Some(cached) = EXEC_SYSTEMD_SCOPE_CONFIG.get() {
        return cached.as_ref();
    }
    tokio::task::spawn_blocking(exec_systemd_scope_config)
        .await
        .ok()
        .flatten()
}

#[cfg(not(target_os = "linux"))]
#[allow(dead_code)]
pub fn systemd_transient_scope_config() -> Option<&'static SystemdTransientScopeConfig> {
    None
}

#[cfg(not(target_os = "linux"))]
#[allow(dead_code)]
pub async fn exec_systemd_scope_config_async() -> Option<&'static SystemdTransientScopeConfig> {
    None
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const SYSTEMD_HARDENING_DEFAULTS: &[(&str, &str)] = &[
    ("MemoryAccounting", "MemoryAccounting=yes"),
    ("MemoryMax", "MemoryMax=2G"),
    ("TasksMax", "TasksMax=2048"),
    ("OOMPolicy", "OOMPolicy=continue"),
];

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn is_edge_owned_systemd_unit(unit_content: &str) -> bool {
    let mut section = "";
    for line in unit_content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            section = trimmed;
            continue;
        }
        if let Some((key, val)) = trimmed.split_once('=') {
            let k = key.trim();
            let v = val.trim();
            if section.eq_ignore_ascii_case("[Unit]")
                && k.eq_ignore_ascii_case("Description")
                && (v == "IM.codes Edge Controlled Node" || v == "IM.codes Agent")
            {
                return true;
            }
            if section.eq_ignore_ascii_case("[Service]") && k.eq_ignore_ascii_case("ExecStart") {
                if v.contains("imcodes-edge")
                    || (v.contains("--headless")
                        && v.contains("--credential")
                        && v.contains("--state-dir"))
                {
                    return true;
                }
            }
        }
    }
    false
}

/// Inserts or updates `KillMode=process` and default cgroup memory/task hardening directives
/// inside an existing IM.codes edge `[Service]` section without overwriting operator-customized
/// hardening values.
/// Returns `None` if no change is needed or the file does not appear to be an `imcodes-edge` unit.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn patch_systemd_unit_kill_mode_process(unit_content: &str) -> Option<String> {
    patch_systemd_unit_with_ownership(unit_content, false)
}

/// Hardens a systemd unit whose running `MainPID` was already verified to be this `imcodes-edge`
/// process (`current_systemd_main_pid_unit()`), even when `ExecStart` or `Description` was
/// customized by the operator (e.g. `/usr/local/libexec/edge-ctl`).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn patch_verified_owned_systemd_unit(unit_content: &str) -> Option<String> {
    patch_systemd_unit_with_ownership(unit_content, true)
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn patch_systemd_unit_with_ownership(unit_content: &str, verified_owned: bool) -> Option<String> {
    if !verified_owned && !is_edge_owned_systemd_unit(unit_content) {
        return None;
    }
    let mut lines: Vec<String> = unit_content.lines().map(|l| l.to_string()).collect();
    let mut in_service = false;
    let mut service_seen = false;
    let mut service_end_idx = None;
    let mut kill_mode_idx = None;
    let mut kill_mode_is_process = false;
    let mut seen_hardening = [false; 4];
    let mut remove_indices: std::collections::BTreeSet<usize> = std::collections::BTreeSet::new();
    let mut replacements: Vec<(usize, String)> = Vec::new();
    let mut changed = false;

    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            if in_service {
                service_end_idx = Some(idx);
                break;
            }
            if trimmed.eq_ignore_ascii_case("[Service]") {
                in_service = true;
                service_seen = true;
            }
            continue;
        }
        if in_service {
            if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
                continue;
            }
            if let Some((key, val)) = trimmed.split_once('=') {
                let k = key.trim();
                let v = val.trim();
                if k.eq_ignore_ascii_case("KillMode") {
                    kill_mode_idx = Some(idx);
                    kill_mode_is_process = v.eq_ignore_ascii_case("process");
                } else if k.eq_ignore_ascii_case("MemoryHigh") && v.eq_ignore_ascii_case("1G") {
                    remove_indices.insert(idx);
                    changed = true;
                } else {
                    for (slot, (directive_key, _)) in SYSTEMD_HARDENING_DEFAULTS.iter().enumerate() {
                        if k.eq_ignore_ascii_case(directive_key) {
                            seen_hardening[slot] = true;
                            if k.eq_ignore_ascii_case("TasksMax") && v == "512" {
                                replacements.push((idx, "TasksMax=2048".to_string()));
                                changed = true;
                            }
                        }
                    }
                }
            }
        }
    }

    for (idx, replacement) in replacements {
        lines[idx] = replacement;
    }

    if !service_seen {
        return None;
    }

    let missing_hardening: Vec<String> = SYSTEMD_HARDENING_DEFAULTS
        .iter()
        .enumerate()
        .filter_map(|(slot, (_, line))| (!seen_hardening[slot]).then(|| (*line).to_string()))
        .collect();

    if !changed && kill_mode_is_process && missing_hardening.is_empty() {
        return None;
    }

    let mut insertions: Vec<String> = Vec::new();
    if let Some(idx) = kill_mode_idx {
        if !kill_mode_is_process {
            lines[idx] = "KillMode=process".to_string();
        }
    } else {
        insertions.push("KillMode=process".to_string());
    }
    insertions.extend(missing_hardening);

    if !insertions.is_empty() {
        let insert_at = service_end_idx.unwrap_or(lines.len());
        let mut back = insert_at;
        while back > 0 && lines[back - 1].trim().is_empty() {
            back -= 1;
        }
        lines.splice(back..back, insertions);
    }

    // All indices in remove_indices precede `back`, so removing in reverse order
    // after splicing keeps every insertion untouched.
    for idx in remove_indices.into_iter().rev() {
        lines.remove(idx);
    }

    let mut out = lines.join("\n");
    if unit_content.ends_with('\n') || !out.ends_with('\n') {
        out.push('\n');
    }
    Some(out)
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn resolve_systemd_unit_fragment_path(
    unit_name: &str,
    is_user: bool,
    systemctl_bin: &Path,
) -> Result<PathBuf, String> {
    let mut cmd = std::process::Command::new(systemctl_bin);
    if is_user {
        cmd.arg("--user");
    }
    cmd.args(["show", "-p", "FragmentPath", unit_name])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    let out = cmd
        .output()
        .map_err(|e| format!("systemctl_show_fragment_path:{e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!(
            "systemctl_show_fragment_path_failed:{}:{stderr}",
            out.status
        ));
    }
    let raw = parse_systemctl_show_property(&out.stdout, "FragmentPath");
    if raw.is_empty() || raw == "/dev/null" {
        return Err("missing_fragment_path".to_string());
    }
    let path = PathBuf::from(&raw);
    if !path.is_absolute() {
        return Err(format!("non_absolute_fragment_path:{raw}"));
    }
    Ok(path)
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn ensure_linux_systemd_unit_hardened_for_verified_unit(
    unit_name: &str,
    is_user: bool,
    systemctl_bin: &Path,
) -> Result<bool, String> {
    let path = resolve_systemd_unit_fragment_path(unit_name, is_user, systemctl_bin)?;
    let content = fs::read_to_string(&path)
        .map_err(|e| format!("read_fragment_path:{}:{e}", path.display()))?;
    let Some(updated) = patch_verified_owned_systemd_unit(&content) else {
        return Ok(false);
    };
    crate::enrollment::atomic_write_bytes(&path, updated.as_bytes(), false)
        .map_err(|e| format!("write_fragment_path:{}:{e}", path.display()))?;
    run_systemctl_cmd(systemctl_bin, is_user, &["daemon-reload"])?;
    Ok(true)
}

#[cfg(target_os = "linux")]
pub fn ensure_linux_systemd_kill_mode_process() {
    let Some((unit_name, is_user)) = current_systemd_main_pid_unit() else {
        return;
    };
    if let Err(reason) = ensure_linux_systemd_unit_hardened_for_verified_unit(
        &unit_name,
        is_user,
        Path::new("systemctl"),
    ) {
        eprintln!(
            "imcodes-edge: skipping runtime systemd hardening for {unit_name}: {reason}"
        );
    }
}

#[cfg(not(target_os = "linux"))]
#[allow(dead_code)]
pub fn ensure_linux_systemd_kill_mode_process() {}

pub fn render_macos_node_app_info_plist(version: &str) -> String {
    let app_cfg = macos_node_app_config();
    let id = xml_escape(&app_cfg.bundle_identifier);
    let name = xml_escape(&app_cfg.bundle_name);
    let display = xml_escape(&app_cfg.display_name);
    let exe = xml_escape(&app_cfg.executable_name);
    let ver = xml_escape(version.trim());
    let min_os = xml_escape(&app_cfg.minimum_system_version);
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
  <key>CFBundleIdentifier</key>\n\
  <string>{id}</string>\n\
  <key>CFBundleName</key>\n\
  <string>{name}</string>\n\
  <key>CFBundleDisplayName</key>\n\
  <string>{display}</string>\n\
  <key>CFBundleExecutable</key>\n\
  <string>{exe}</string>\n\
  <key>CFBundlePackageType</key>\n\
  <string>APPL</string>\n\
  <key>LSUIElement</key>\n\
  <true/>\n\
  <key>CFBundleShortVersionString</key>\n\
  <string>{ver}</string>\n\
  <key>CFBundleVersion</key>\n\
  <string>{ver}</string>\n\
  <key>LSMinimumSystemVersion</key>\n\
  <string>{min_os}</string>\n\
</dict>\n\
</plist>\n"
    )
}

pub fn render_macos_watchdog_launch_daemon_plist(bin_path: &Path, state_dir: &Path) -> String {
    let bin = xml_escape(&bin_path.display().to_string());
    let state = xml_escape(&state_dir.display().to_string());
    let stdout_log = xml_escape(
        &state_dir
            .join("edge-node-watchdog.out.log")
            .display()
            .to_string(),
    );
    let stderr_log = xml_escape(
        &state_dir
            .join("edge-node-watchdog.err.log")
            .display()
            .to_string(),
    );
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
  <key>Label</key>\n\
  <string>{SERVICE_MACOS_LABEL}.watchdog</string>\n\
  <key>ProgramArguments</key>\n\
  <array>\n\
    <string>{bin}</string>\n\
    <string>--health-watchdog</string>\n\
    <string>--state-dir</string>\n\
    <string>{state}</string>\n\
  </array>\n\
  <key>RunAtLoad</key>\n\
  <true/>\n\
  <key>StartInterval</key>\n\
  <integer>60</integer>\n\
  <key>ProcessType</key>\n\
  <string>Background</string>\n\
  <key>StandardOutPath</key>\n\
  <string>{stdout_log}</string>\n\
  <key>StandardErrorPath</key>\n\
  <string>{stderr_log}</string>\n\
</dict>\n\
</plist>\n"
    )
}

#[cfg(unix)]
fn copy_dir_recursive_no_follow(src: &Path, dst: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let meta = fs::symlink_metadata(src).map_err(|e| format!("stat_src_dir:{e}"))?;
    if meta.file_type().is_symlink() {
        return Err("refusing_symlink_in_bundle".to_string());
    }
    if meta.is_dir() {
        fs::create_dir_all(dst).map_err(|e| format!("mkdir_dst_dir:{e}"))?;
        let entries = fs::read_dir(src).map_err(|e| format!("read_dir:{e}"))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("read_dir_entry:{e}"))?;
            copy_dir_recursive_no_follow(&entry.path(), &dst.join(entry.file_name()))?;
        }
        return Ok(());
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir_parent:{e}"))?;
    }
    fs::copy(src, dst).map_err(|e| format!("copy_file:{e}"))?;
    let mode = meta.permissions().mode() & 0o777;
    fs::set_permissions(dst, fs::Permissions::from_mode(mode))
        .map_err(|e| format!("chmod_file:{e}"))?;
    Ok(())
}

/// Installs `target_bin` cleanly: when `target_bin` is inside `<Bundle>.app/Contents/MacOS/<exe>`,
/// stages an entire `.app` bundle (preserving an existing sealed `.app` bundle if `src_exe` lives inside one,
/// or assembling `Contents/Info.plist` + ad-hoc signing if `src_exe` is a standalone bare binary).
#[allow(dead_code)]
pub fn install_macos_node_app_bundle(
    src_exe: &Path,
    target_bin: &Path,
    version: &str,
) -> Result<(), String> {
    let Some(target_bundle) = macos_app_bundle_root_for_executable(target_bin) else {
        return crate::enrollment::copy_clean_executable(src_exe, target_bin);
    };
    let parent_dir = target_bundle
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "missing_target_bundle_parent".to_string())?;
    fs::create_dir_all(parent_dir).map_err(|e| format!("mkdir_bundle_parent:{e}"))?;

    let stage_bundle = parent_dir.join(format!(
        ".{}.stage.{}",
        target_bundle
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("IM.codes Node.app"),
        uuid::Uuid::new_v4()
    ));
    let cleanup_stage = |p: &Path| {
        let _ = fs::remove_dir_all(p);
    };

    let res: Result<(), String> = (|| {
        if let Some(src_bundle) = macos_app_bundle_root_for_executable(src_exe) {
            if src_bundle == target_bundle {
                return Ok(());
            }
            #[cfg(target_os = "macos")]
            {
                if Path::new("/usr/bin/ditto").is_file() {
                    let status = std::process::Command::new("/usr/bin/ditto")
                        .arg(&src_bundle)
                        .arg(&stage_bundle)
                        .status()
                        .map_err(|e| format!("ditto_bundle:{e}"))?;
                    if !status.success() {
                        return Err(format!("ditto_bundle_failed:{status}"));
                    }
                } else {
                    #[cfg(unix)]
                    copy_dir_recursive_no_follow(&src_bundle, &stage_bundle)?;
                }
            }
            #[cfg(all(unix, not(target_os = "macos")))]
            {
                copy_dir_recursive_no_follow(&src_bundle, &stage_bundle)?;
            }
        } else {
            let contents = stage_bundle.join("Contents");
            let macos_dir = contents.join("MacOS");
            fs::create_dir_all(&macos_dir).map_err(|e| format!("mkdir_app_macos:{e}"))?;
            let exe_name = target_bin
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&macos_node_app_config().executable_name);
            let staged_exe = macos_dir.join(exe_name);
            crate::enrollment::copy_clean_executable(src_exe, &staged_exe)?;
            fs::write(
                contents.join("Info.plist"),
                render_macos_node_app_info_plist(version),
            )
            .map_err(|e| format!("write_app_info_plist:{e}"))?;

            #[cfg(target_os = "macos")]
            if Path::new("/usr/bin/codesign").is_file() {
                let sign_exe = std::process::Command::new("/usr/bin/codesign")
                    .args(["--force", "--sign", "-"])
                    .arg(&staged_exe)
                    .status()
                    .map_err(|e| format!("codesign_exe:{e}"))?;
                if !sign_exe.success() {
                    return Err(format!("codesign_exe_failed:{sign_exe}"));
                }
                let sign_app = std::process::Command::new("/usr/bin/codesign")
                    .args(["--force", "--sign", "-"])
                    .arg(&stage_bundle)
                    .status()
                    .map_err(|e| format!("codesign_app:{e}"))?;
                if !sign_app.success() {
                    return Err(format!("codesign_app_failed:{sign_app}"));
                }
                let verify = std::process::Command::new("/usr/bin/codesign")
                    .args(["--verify", "--deep", "--strict"])
                    .arg(&stage_bundle)
                    .status()
                    .map_err(|e| format!("codesign_verify:{e}"))?;
                if !verify.success() {
                    return Err(format!("codesign_verify_failed:{verify}"));
                }
            }
        }

        let backup_bundle = parent_dir.join(format!(
            ".{}.replace-old.{}",
            target_bundle
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("IM.codes Node.app"),
            uuid::Uuid::new_v4()
        ));
        let had_existing = fs::symlink_metadata(&target_bundle).is_ok();
        if had_existing {
            fs::rename(&target_bundle, &backup_bundle)
                .map_err(|e| format!("backup_existing_bundle:{e}"))?;
        }
        if let Err(e) = fs::rename(&stage_bundle, &target_bundle) {
            if had_existing {
                let _ = fs::rename(&backup_bundle, &target_bundle);
            }
            return Err(format!("swap_app_bundle:{e}"));
        }
        if had_existing {
            let _ = fs::remove_dir_all(&backup_bundle);
        }
        Ok(())
    })();

    if res.is_err() {
        cleanup_stage(&stage_bundle);
    }
    res
}

pub fn render_macos_launch_daemon_plist(
    bin_path: &Path,
    credential_path: &Path,
    state_dir: &Path,
) -> String {
    let bin = xml_escape(&bin_path.display().to_string());
    let cred = xml_escape(&credential_path.display().to_string());
    let state = xml_escape(&state_dir.display().to_string());
    let stdout_log = xml_escape(&state_dir.join("edge-node.log").display().to_string());
    let stderr_log = xml_escape(&state_dir.join("edge-node.err.log").display().to_string());
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
  <key>Label</key>\n\
  <string>{SERVICE_MACOS_LABEL}</string>\n\
  <key>ProgramArguments</key>\n\
  <array>\n\
    <string>{bin}</string>\n\
    <string>--headless</string>\n\
    <string>--credential</string>\n\
    <string>{cred}</string>\n\
    <string>--state-dir</string>\n\
    <string>{state}</string>\n\
  </array>\n\
  <key>RunAtLoad</key>\n\
  <true/>\n\
  <key>KeepAlive</key>\n\
  <true/>\n\
  <key>StandardOutPath</key>\n\
  <string>{stdout_log}</string>\n\
  <key>StandardErrorPath</key>\n\
  <string>{stderr_log}</string>\n\
</dict>\n\
</plist>\n"
    )
}

#[allow(dead_code)]
pub fn render_windows_scheduled_task_xml(
    bin_path: &Path,
    credential_path: &Path,
    state_dir: &Path,
) -> String {
    let bin = xml_escape(&bin_path.display().to_string());
    let args = xml_escape(&format!(
        "--headless --credential \"{}\" --state-dir \"{}\"",
        credential_path.display(),
        state_dir.display()
    ));
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-16\"?>\r\n\
<Task version=\"1.2\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">\r\n\
  <RegistrationInfo>\r\n\
    <URI>\\{SERVICE_WINDOWS_TASK}</URI>\r\n\
  </RegistrationInfo>\r\n\
  <Triggers>\r\n\
    <BootTrigger>\r\n\
      <Enabled>true</Enabled>\r\n\
    </BootTrigger>\r\n\
  </Triggers>\r\n\
  <Principals>\r\n\
    <Principal id=\"Author\">\r\n\
      <UserId>S-1-5-18</UserId>\r\n\
      <RunLevel>HighestAvailable</RunLevel>\r\n\
    </Principal>\r\n\
  </Principals>\r\n\
  <Settings>\r\n\
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\r\n\
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\r\n\
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\r\n\
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\r\n\
    <RestartOnFailure>\r\n\
      <Interval>PT1M</Interval>\r\n\
      <Count>999</Count>\r\n\
    </RestartOnFailure>\r\n\
    <Enabled>true</Enabled>\r\n\
  </Settings>\r\n\
  <Actions Context=\"Author\">\r\n\
    <Exec>\r\n\
      <Command>{bin}</Command>\r\n\
      <Arguments>{args}</Arguments>\r\n\
    </Exec>\r\n\
  </Actions>\r\n\
</Task>\r\n"
    )
}

#[allow(dead_code)]
pub fn encode_utf16le_bom(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(2 + text.len() * 2);
    out.push(0xFF);
    out.push(0xFE);
    for unit in text.encode_utf16() {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out
}

fn xml_escape(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const CONTROLLED_NODE_HEALTH_WATCHDOG_STATE_FILE: &str = "health-watchdog-state.json";
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const CONTROLLED_NODE_HEALTH_STALE_MS: u64 = 180_000;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const CONTROLLED_NODE_HEALTH_CONFIRM_MS: u64 = 45_000;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const CONTROLLED_NODE_HEALTH_RESUME_GAP_MS: u64 = 120_000;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const CONTROLLED_NODE_HEALTH_FUTURE_TOLERANCE_MS: i128 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub enum WatchdogHealthReason {
    Healthy,
    LeaseMissing,
    LeaseInvalid,
    LeaseFuture,
    LeasePidMissing,
    LeaseStale,
}

impl WatchdogHealthReason {
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Healthy => "healthy",
            Self::LeaseMissing => "lease_missing",
            Self::LeaseInvalid => "lease_invalid",
            Self::LeaseFuture => "lease_future",
            Self::LeasePidMissing => "lease_pid_missing",
            Self::LeaseStale => "lease_stale",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub struct MacosWatchdogResult {
    pub healthy: bool,
    pub restarted: bool,
    pub reason: WatchdogHealthReason,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
struct WatchdogStateFile {
    version: u32,
    failure_since: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    observed_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pid: Option<u32>,
    reason: String,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
enum LeaseReading {
    Missing,
    Invalid,
    Lease(LeaseRecord),
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn read_lease_file(path: &Path) -> LeaseReading {
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return LeaseReading::Missing,
        Err(_) => return LeaseReading::Invalid,
    };
    match serde_json::from_slice::<LeaseRecord>(&bytes) {
        Ok(rec) if rec.version == 1 && rec.pid > 0 => LeaseReading::Lease(rec),
        _ => LeaseReading::Invalid,
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn read_watchdog_state(path: &Path) -> Option<WatchdogStateFile> {
    let bytes = fs::read(path).ok()?;
    let st = serde_json::from_slice::<WatchdogStateFile>(&bytes).ok()?;
    if st.version == 1 {
        Some(st)
    } else {
        None
    }
}

#[cfg(unix)]
#[allow(dead_code)]
fn unix_process_exists(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if rc == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(not(unix))]
#[allow(dead_code)]
fn unix_process_exists(_pid: u32) -> bool {
    false
}

/// Evaluates `liveness-lease.json` and `health-lease.json` using the exact confirmation,
/// clock-discontinuity, and stale thresholds of `src/node/health-lease.ts`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn evaluate_macos_health_watchdog_with<P, R>(
    state_dir: &Path,
    now_ms: u64,
    stale_ms: u64,
    confirm_ms: u64,
    resume_gap_ms: u64,
    mut process_exists: P,
    mut restart_service: R,
) -> Result<MacosWatchdogResult, String>
where
    P: FnMut(u32) -> bool,
    R: FnMut() -> Result<(), String>,
{
    let state_path = state_dir.join(CONTROLLED_NODE_HEALTH_WATCHDOG_STATE_FILE);
    let readings = [
        read_lease_file(&state_dir.join(CONTROLLED_NODE_LIVENESS_LEASE_FILE)),
        read_lease_file(&state_dir.join(CONTROLLED_NODE_HEALTH_LEASE_FILE)),
    ];

    struct Judged<'a> {
        reading: &'a LeaseReading,
        age_ms: i128,
        pid_alive: bool,
    }

    let judged: Vec<Judged<'_>> = readings
        .iter()
        .map(|reading| match reading {
            LeaseReading::Lease(lease) => Judged {
                reading,
                age_ms: i128::from(now_ms) - i128::from(lease.updated_at),
                pid_alive: process_exists(lease.pid),
            },
            _ => Judged {
                reading,
                age_ms: i128::MAX,
                pid_alive: false,
            },
        })
        .collect();

    if judged.iter().any(|entry| {
        matches!(entry.reading, LeaseReading::Lease(_))
            && entry.pid_alive
            && entry.age_ms >= -CONTROLLED_NODE_HEALTH_FUTURE_TOLERANCE_MS
            && entry.age_ms <= i128::from(stale_ms)
    }) {
        let _ = fs::remove_file(&state_path);
        return Ok(MacosWatchdogResult {
            healthy: true,
            restarted: false,
            reason: WatchdogHealthReason::Healthy,
        });
    }

    let primary = judged
        .iter()
        .find(|e| matches!(e.reading, LeaseReading::Lease(_)))
        .or_else(|| judged.iter().find(|e| matches!(e.reading, LeaseReading::Invalid)));

    let mut reason = WatchdogHealthReason::LeaseMissing;
    let mut pid_alive = false;
    let mut observed_pid: Option<u32> = None;

    if let Some(entry) = primary {
        match entry.reading {
            LeaseReading::Invalid => reason = WatchdogHealthReason::LeaseInvalid,
            LeaseReading::Lease(lease) => {
                pid_alive = entry.pid_alive;
                observed_pid = Some(lease.pid);
                if entry.age_ms < -CONTROLLED_NODE_HEALTH_FUTURE_TOLERANCE_MS {
                    reason = WatchdogHealthReason::LeaseFuture;
                } else if !entry.pid_alive {
                    reason = WatchdogHealthReason::LeasePidMissing;
                } else {
                    reason = WatchdogHealthReason::LeaseStale;
                }
            }
            LeaseReading::Missing => {}
        }
    }

    let previous_state = read_watchdog_state(&state_path);
    let mut failure_since = previous_state
        .as_ref()
        .map_or(now_ms, |prev| prev.failure_since.min(now_ms));

    let stale_live_process =
        reason == WatchdogHealthReason::LeaseStale && pid_alive && observed_pid.is_some();
    let mut decisive_stale_process = false;
    let mut clock_discontinuity = false;

    if stale_live_process {
        let obs_gap_ms = previous_state
            .as_ref()
            .and_then(|p| p.observed_at)
            .map(|prev_obs| i128::from(now_ms) - i128::from(prev_obs));
        clock_discontinuity = obs_gap_ms.is_some_and(|gap| {
            gap < -CONTROLLED_NODE_HEALTH_FUTURE_TOLERANCE_MS || gap > i128::from(resume_gap_ms)
        });
        if clock_discontinuity {
            failure_since = now_ms;
        } else if let (Some(prev), Some(gap), Some(cur_pid)) =
            (previous_state.as_ref(), obs_gap_ms, observed_pid)
        {
            if prev.reason == WatchdogHealthReason::LeaseStale.as_str()
                && prev.pid == Some(cur_pid)
                && gap >= i128::from(confirm_ms)
            {
                decisive_stale_process = true;
            }
        }
    }

    let should_restart = decisive_stale_process
        || (!clock_discontinuity && now_ms.saturating_sub(failure_since) >= stale_ms);

    let next_state = WatchdogStateFile {
        version: 1,
        failure_since,
        observed_at: Some(now_ms),
        pid: observed_pid,
        reason: reason.as_str().to_string(),
    };
    atomic_write_compact_json(&state_path, &next_state)?;

    if !should_restart {
        return Ok(MacosWatchdogResult {
            healthy: false,
            restarted: false,
            reason,
        });
    }

    restart_service()?;
    let _ = fs::remove_file(&state_path);
    Ok(MacosWatchdogResult {
        healthy: false,
        restarted: true,
        reason,
    })
}

#[cfg(target_os = "macos")]
pub fn run_macos_health_watchdog(state_dir: &Path) -> Result<MacosWatchdogResult, String> {
    let target = format!("system/{SERVICE_MACOS_LABEL}");
    evaluate_macos_health_watchdog_with(
        state_dir,
        now_epoch_ms(),
        CONTROLLED_NODE_HEALTH_STALE_MS,
        CONTROLLED_NODE_HEALTH_CONFIRM_MS,
        CONTROLLED_NODE_HEALTH_RESUME_GAP_MS,
        unix_process_exists,
        || {
            let output = std::process::Command::new("/bin/launchctl")
                .args(["kickstart", "-k", &target])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::piped())
                .output()
                .map_err(|e| format!("launchctl_kickstart_exec:{e}"))?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                return Err(format!(
                    "launchctl_kickstart_failed:{}:{stderr}",
                    output.status
                ));
            }
            Ok(())
        },
    )
}

#[cfg_attr(not(unix), allow(dead_code))]
#[cfg_attr(all(unix, target_os = "macos"), allow(dead_code))]
fn run_systemctl_cmd(systemctl_bin: &Path, is_user: bool, args: &[&str]) -> Result<(), String> {
    let mut cmd = std::process::Command::new(systemctl_bin);
    if is_user {
        cmd.arg("--user");
    }
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    let output = cmd
        .output()
        .map_err(|e| format!("systemctl_{}:{e}", args.join("_")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(format!(
            "systemctl_{}_failed:{}:{}",
            args.join("_"),
            output.status,
            stderr
        ));
    }
    Ok(())
}

#[cfg_attr(not(all(not(target_os = "windows"), not(target_os = "macos"))), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct SystemdUnitState {
    enabled: bool,
    active: bool,
}

#[cfg_attr(not(all(not(target_os = "windows"), not(target_os = "macos"))), allow(dead_code))]
fn query_systemd_unit_flag(
    systemctl_bin: &Path,
    is_user: bool,
    subcommand: &str,
    unit: &str,
) -> Result<bool, String> {
    let mut cmd = std::process::Command::new(systemctl_bin);
    if is_user {
        cmd.arg("--user");
    }
    cmd.args([subcommand, unit])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let output = cmd
        .output()
        .map_err(|e| format!("systemctl_{subcommand}_{unit}:{e}"))?;
    if !output.status.success() {
        return Ok(false);
    }
    let state = String::from_utf8_lossy(&output.stdout)
        .trim()
        .to_ascii_lowercase();
    Ok(!matches!(
        state.as_str(),
        "disabled" | "masked" | "masked-runtime" | "inactive" | "failed" | "not-found"
    ))
}

#[cfg_attr(not(all(not(target_os = "windows"), not(target_os = "macos"))), allow(dead_code))]
fn query_systemd_unit_state(
    systemctl_bin: &Path,
    is_user: bool,
    unit: &str,
) -> Result<SystemdUnitState, String> {
    Ok(SystemdUnitState {
        enabled: query_systemd_unit_flag(systemctl_bin, is_user, "is-enabled", unit)?,
        active: query_systemd_unit_flag(systemctl_bin, is_user, "is-active", unit)?,
    })
}

#[cfg_attr(not(all(not(target_os = "windows"), not(target_os = "macos"))), allow(dead_code))]
fn restore_systemd_unit_state(
    systemctl_bin: &Path,
    is_user: bool,
    unit: &str,
    target: SystemdUnitState,
) -> Result<(), String> {
    match (target.enabled, target.active) {
        (true, true) => run_systemctl_cmd(systemctl_bin, is_user, &["enable", "--now", unit]),
        (true, false) => {
            if query_systemd_unit_flag(systemctl_bin, is_user, "is-active", unit)? {
                run_systemctl_cmd(systemctl_bin, is_user, &["stop", unit])?;
            }
            run_systemctl_cmd(systemctl_bin, is_user, &["enable", unit])
        }
        (false, true) => {
            if query_systemd_unit_flag(systemctl_bin, is_user, "is-enabled", unit)? {
                run_systemctl_cmd(systemctl_bin, is_user, &["disable", unit])?;
            }
            run_systemctl_cmd(systemctl_bin, is_user, &["start", unit])
        }
        (false, false) => run_systemctl_cmd(systemctl_bin, is_user, &["disable", "--now", unit]),
    }
}

#[cfg_attr(not(all(not(target_os = "windows"), not(target_os = "macos"))), allow(dead_code))]
fn fail_with_rollback(primary: String, rollback_errors: Vec<String>) -> String {
    if rollback_errors.is_empty() {
        primary
    } else {
        format!("{primary}; rollback_errors: {}", rollback_errors.join("; "))
    }
}

#[allow(clippy::too_many_arguments)]
#[cfg_attr(not(all(not(target_os = "windows"), not(target_os = "macos"))), allow(dead_code))]
fn rollback_linux_service_migration(
    unit_path: &Path,
    legacy_path: &Path,
    prev_unit: Option<&[u8]>,
    prev_new_state: SystemdUnitState,
    new_activation_attempted: bool,
    legacy_backup: Option<&[u8]>,
    prev_legacy_state: Option<SystemdUnitState>,
    is_user: bool,
    systemctl_bin: &Path,
) -> Vec<String> {
    let mut errors = Vec::new();
    if new_activation_attempted && prev_unit.is_none() {
        if let Err(e) =
            restore_systemd_unit_state(systemctl_bin, is_user, SERVICE_LINUX_UNIT, prev_new_state)
        {
            errors.push(format!("rollback_new_state:{e}"));
        }
    }

    match prev_unit {
        Some(bytes) => {
            if let Err(e) = fs::write(unit_path, bytes) {
                errors.push(format!("restore_unit_file:{e}"));
            }
        }
        None => {
            if let Err(e) = fs::remove_file(unit_path) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    errors.push(format!("remove_unit_file:{e}"));
                }
            }
        }
    }

    if let Some(legacy_bytes) = legacy_backup {
        if let Err(e) = fs::write(legacy_path, legacy_bytes) {
            errors.push(format!("restore_legacy_file:{e}"));
        }
    }

    if let Err(e) = run_systemctl_cmd(systemctl_bin, is_user, &["daemon-reload"]) {
        errors.push(format!("rollback_daemon_reload:{e}"));
    }

    if new_activation_attempted && prev_unit.is_some() {
        if let Err(e) =
            restore_systemd_unit_state(systemctl_bin, is_user, SERVICE_LINUX_UNIT, prev_new_state)
        {
            errors.push(format!("rollback_new_state:{e}"));
        }
    }

    if let (Some(_), Some(legacy_state)) = (legacy_backup, prev_legacy_state) {
        if let Err(e) = restore_systemd_unit_state(
            systemctl_bin,
            is_user,
            LEGACY_SERVICE_LINUX_UNIT,
            legacy_state,
        ) {
            errors.push(format!("rollback_legacy_state:{e}"));
        }
    }
    errors
}

#[cfg_attr(not(all(not(target_os = "windows"), not(target_os = "macos"))), allow(dead_code))]
fn install_linux_service_unit_with(
    cfg: &EdgeConfig,
    bin_path: &Path,
    service_dir_override: Option<&Path>,
    register_with_os: bool,
    is_user: bool,
    systemctl_bin: &Path,
) -> Result<PathBuf, String> {
    let dir = service_dir_override.map(PathBuf::from).unwrap_or_else(|| {
        if !is_user {
            PathBuf::from("/etc/systemd/system")
        } else if let Some(home) = std::env::var_os("HOME") {
            PathBuf::from(home)
                .join(".config")
                .join("systemd")
                .join("user")
        } else {
            cfg.state_dir.clone()
        }
    });
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir_service:{e}"))?;
    let unit_path = dir.join(SERVICE_LINUX_UNIT);
    let legacy_path = dir.join(LEGACY_SERVICE_LINUX_UNIT);
    let unit = render_linux_systemd_unit(bin_path, &cfg.credential_path, &cfg.state_dir);

    if !register_with_os {
        fs::write(&unit_path, &unit).map_err(|e| format!("write_systemd:{e}"))?;
        return Ok(unit_path);
    }

    let prev_unit = fs::read(&unit_path).ok();
    let legacy_backup = fs::read(&legacy_path).ok().filter(|bytes| {
        let text = String::from_utf8_lossy(bytes);
        is_edge_owned_systemd_unit(&text)
    });
    let prev_new_state = if prev_unit.is_some() {
        query_systemd_unit_state(systemctl_bin, is_user, SERVICE_LINUX_UNIT)?
    } else {
        SystemdUnitState::default()
    };
    let prev_legacy_state = if legacy_backup.is_some() {
        Some(query_systemd_unit_state(
            systemctl_bin,
            is_user,
            LEGACY_SERVICE_LINUX_UNIT,
        )?)
    } else {
        None
    };

    if let Some(legacy_state) = prev_legacy_state {
        if let Err(e) = run_systemctl_cmd(
            systemctl_bin,
            is_user,
            &["disable", "--now", LEGACY_SERVICE_LINUX_UNIT],
        ) {
            let mut rollback_errors = Vec::new();
            if let Err(comp_err) = restore_systemd_unit_state(
                systemctl_bin,
                is_user,
                LEGACY_SERVICE_LINUX_UNIT,
                legacy_state,
            ) {
                rollback_errors.push(format!("rollback_legacy_state:{comp_err}"));
            }
            return Err(fail_with_rollback(e, rollback_errors));
        }
        if let Err(e) = fs::remove_file(&legacy_path) {
            let mut rollback_errors = Vec::new();
            if let Err(comp_err) = restore_systemd_unit_state(
                systemctl_bin,
                is_user,
                LEGACY_SERVICE_LINUX_UNIT,
                legacy_state,
            ) {
                rollback_errors.push(format!("rollback_legacy_state:{comp_err}"));
            }
            return Err(fail_with_rollback(
                format!("remove_legacy_systemd:{e}"),
                rollback_errors,
            ));
        }
    }

    if let Err(e) = fs::write(&unit_path, &unit) {
        let rollback_errors = rollback_linux_service_migration(
            &unit_path,
            &legacy_path,
            prev_unit.as_deref(),
            prev_new_state,
            false,
            legacy_backup.as_deref(),
            prev_legacy_state,
            is_user,
            systemctl_bin,
        );
        return Err(fail_with_rollback(
            format!("write_systemd:{e}"),
            rollback_errors,
        ));
    }

    if let Err(e) = run_systemctl_cmd(systemctl_bin, is_user, &["daemon-reload"]) {
        let rollback_errors = rollback_linux_service_migration(
            &unit_path,
            &legacy_path,
            prev_unit.as_deref(),
            prev_new_state,
            false,
            legacy_backup.as_deref(),
            prev_legacy_state,
            is_user,
            systemctl_bin,
        );
        return Err(fail_with_rollback(e, rollback_errors));
    }

    if let Err(e) = run_systemctl_cmd(
        systemctl_bin,
        is_user,
        &["enable", "--now", SERVICE_LINUX_UNIT],
    ) {
        let rollback_errors = rollback_linux_service_migration(
            &unit_path,
            &legacy_path,
            prev_unit.as_deref(),
            prev_new_state,
            true,
            legacy_backup.as_deref(),
            prev_legacy_state,
            is_user,
            systemctl_bin,
        );
        return Err(fail_with_rollback(e, rollback_errors));
    }

    if prev_new_state.active {
        if let Err(e) = run_systemctl_cmd(systemctl_bin, is_user, &["restart", SERVICE_LINUX_UNIT]) {
            let rollback_errors = rollback_linux_service_migration(
                &unit_path,
                &legacy_path,
                prev_unit.as_deref(),
                prev_new_state,
                true,
                legacy_backup.as_deref(),
                prev_legacy_state,
                is_user,
                systemctl_bin,
            );
            return Err(fail_with_rollback(e, rollback_errors));
        }
    }

    Ok(unit_path)
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn should_skip_macos_self_bootout(
    current_pid: u32,
    launchctl_print_output: Option<&str>,
) -> bool {
    current_pid > 0
        && launchctl_print_output.and_then(crate::upgrade::parse_launchctl_print_pid)
            == Some(current_pid)
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn install_macos_service_launchd_with(
    plist_path: &Path,
    watchdog_plist_path: &Path,
    is_root: bool,
    write_watchdog: bool,
    current_pid: u32,
    run_launchctl_print: &dyn Fn(&str) -> Option<String>,
    run_launchctl: &dyn Fn(&[&str]),
) {
    if !is_root {
        let plist_str = plist_path.to_string_lossy();
        run_launchctl(&["unload", plist_str.as_ref()]);
        run_launchctl(&["load", "-w", plist_str.as_ref()]);
        return;
    }

    let main_target = format!("system/{SERVICE_MACOS_LABEL}");
    let main_print = run_launchctl_print(&main_target);
    if should_skip_macos_self_bootout(current_pid, main_print.as_deref()) {
        eprintln!(
            "imcodes-edge: skipping synchronous launchctl bootout/kickstart for active self-managed service {main_target} (pid={current_pid})"
        );
    } else {
        let plist_str = plist_path.to_string_lossy();
        run_launchctl(&["bootout", &main_target]);
        run_launchctl(&["bootstrap", "system", plist_str.as_ref()]);
        run_launchctl(&["kickstart", "-k", &main_target]);
    }

    if write_watchdog {
        let watchdog_label = format!("{SERVICE_MACOS_LABEL}.watchdog");
        let wd_target = format!("system/{watchdog_label}");
        let wd_plist_str = watchdog_plist_path.to_string_lossy();
        run_launchctl(&["bootout", &wd_target]);
        run_launchctl(&["bootstrap", "system", wd_plist_str.as_ref()]);
        run_launchctl(&["kickstart", "-k", &wd_target]);
    }
}

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WindowsTaskQueryState {
    NotFound,
    Stopped,
    Queued,
    Running,
}

#[allow(dead_code)]
pub(crate) fn parse_windows_task_query_output(
    stdout: &str,
    stderr: &str,
    success: bool,
) -> Result<WindowsTaskQueryState, String> {
    if !success {
        let msg = stderr.trim();
        let detail = if msg.is_empty() { stdout.trim() } else { msg };
        return Err(if detail.is_empty() {
            "windows_task_query_failed".to_string()
        } else {
            format!("windows_task_query_failed:{detail}")
        });
    }
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed == "NOT_FOUND" {
            return Ok(WindowsTaskQueryState::NotFound);
        }
        if let Some(raw_state) = trimmed.strip_prefix("STATE=") {
            return match raw_state.trim().parse::<u32>() {
                // Task Scheduler TASK_STATE enum:
                // 1 = Disabled, 2 = Queued, 3 = Ready, 4 = Running
                Ok(4) => Ok(WindowsTaskQueryState::Running),
                Ok(2) => Ok(WindowsTaskQueryState::Queued),
                Ok(3) | Ok(1) => Ok(WindowsTaskQueryState::Stopped),
                _ => Err(format!("windows_task_unknown_state:{}", raw_state.trim())),
            };
        }
    }
    Err("windows_task_unexpected_output".to_string())
}

#[allow(dead_code)]
pub(crate) fn parse_windows_task_xml_output(
    stdout: &str,
    stderr: &str,
    success: bool,
) -> Result<Option<String>, String> {
    if !success {
        let msg = stderr.trim();
        let detail = if msg.is_empty() { stdout.trim() } else { msg };
        return Err(if detail.is_empty() {
            "windows_task_xml_query_failed".to_string()
        } else {
            format!("windows_task_xml_query_failed:{detail}")
        });
    }
    let trimmed = stdout.trim();
    if trimmed == "NOT_FOUND" {
        return Ok(None);
    }
    if let Some(rest) = trimmed.strip_prefix("XML=") {
        let xml_body = rest.trim();
        if xml_body.starts_with('<') {
            return Ok(Some(xml_body.to_string()));
        }
    }
    Err("windows_task_xml_unexpected_output".to_string())
}

#[cfg(target_os = "windows")]
fn run_windows_schedule_powershell(
    task_name: &str,
    script: &str,
    exec_err_prefix: &str,
) -> Result<std::process::Output, String> {
    let win_dir = std::env::var("WINDIR").unwrap_or_else(|_| r"C:\Windows".to_string());
    let powershell_exe = PathBuf::from(&win_dir)
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    std::process::Command::new(&powershell_exe)
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("IMCODES_WINDOWS_TASK_NAME", task_name)
        .output()
        .map_err(|e| format!("{exec_err_prefix}:{e}"))
}

#[cfg(target_os = "windows")]
fn run_schtasks_checked(args: &[&str], err_prefix: &str) -> Result<(), String> {
    let out = std::process::Command::new("schtasks")
        .args(args)
        .output()
        .map_err(|e| format!("{err_prefix}:{e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if stderr.is_empty() {
            format!("{err_prefix}:{}", out.status)
        } else {
            format!("{err_prefix}:{}:{stderr}", out.status)
        })
    }
}

#[cfg(target_os = "windows")]
fn query_windows_task_state_via_com(task_name: &str) -> Result<WindowsTaskQueryState, String> {
    let script = r#"
$ErrorActionPreference = 'Stop'
try {
  $svc = New-Object -ComObject Schedule.Service
  $svc.Connect()
  $taskName = [string]$env:IMCODES_WINDOWS_TASK_NAME
  $task = $svc.GetFolder('\').GetTask($taskName.TrimStart('\'))
  Write-Output ('STATE=' + [int]$task.State)
} catch {
  $hr = $_.Exception.HResult
  if (-not $hr -and $_.Exception.InnerException) { $hr = $_.Exception.InnerException.HResult }
  if ($hr -eq -2147024894) {
    Write-Output 'NOT_FOUND'
    exit 0
  }
  $msg = $_.Exception.Message
  if (-not $msg) { $msg = 'schedule_query_error' }
  [Console]::Error.WriteLine($msg)
  exit 1
}
"#;
    let out = run_windows_schedule_powershell(task_name, script, "windows_task_query_exec")?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    parse_windows_task_query_output(&stdout, &stderr, out.status.success())
}

#[cfg(target_os = "windows")]
fn query_windows_task_xml_via_com(task_name: &str) -> Result<Option<String>, String> {
    let script = r#"
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  $svc = New-Object -ComObject Schedule.Service
  $svc.Connect()
  $taskName = [string]$env:IMCODES_WINDOWS_TASK_NAME
  $task = $svc.GetFolder('\').GetTask($taskName.TrimStart('\'))
  $xml = [string]$task.Xml
  if (-not $xml -or -not $xml.TrimStart().StartsWith('<')) {
    [Console]::Error.WriteLine('empty_task_xml')
    exit 1
  }
  Write-Output ('XML=' + $xml)
} catch {
  $hr = $_.Exception.HResult
  if (-not $hr -and $_.Exception.InnerException) { $hr = $_.Exception.InnerException.HResult }
  if ($hr -eq -2147024894) {
    Write-Output 'NOT_FOUND'
    exit 0
  }
  $msg = $_.Exception.Message
  if (-not $msg) { $msg = 'schedule_xml_query_error' }
  [Console]::Error.WriteLine($msg)
  exit 1
}
"#;
    let out = run_windows_schedule_powershell(task_name, script, "windows_task_xml_query_exec")?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    parse_windows_task_xml_output(&stdout, &stderr, out.status.success())
}

#[allow(dead_code)]
pub(crate) fn stop_windows_service_before_install_with<FQuery, FEnd, FSleep>(
    query_fn: &mut FQuery,
    end_fn: &mut FEnd,
    sleep_fn: &mut FSleep,
    max_polls: usize,
) -> Result<bool, String>
where
    FQuery: FnMut() -> Result<WindowsTaskQueryState, String>,
    FEnd: FnMut() -> Result<(), String>,
    FSleep: FnMut(),
{
    match query_fn()? {
        WindowsTaskQueryState::NotFound | WindowsTaskQueryState::Stopped => return Ok(false),
        WindowsTaskQueryState::Queued | WindowsTaskQueryState::Running => {}
    }

    if let Err(err) = end_fn() {
        // Re-check once in case the task exited right as /End ran.
        match query_fn()? {
            WindowsTaskQueryState::NotFound | WindowsTaskQueryState::Stopped => return Ok(true),
            WindowsTaskQueryState::Queued | WindowsTaskQueryState::Running => {
                return Err(format!("service_stop_failed:{err}"));
            }
        }
    }

    for _ in 0..max_polls {
        match query_fn()? {
            WindowsTaskQueryState::NotFound | WindowsTaskQueryState::Stopped => return Ok(true),
            WindowsTaskQueryState::Queued | WindowsTaskQueryState::Running => sleep_fn(),
        }
    }

    match query_fn()? {
        WindowsTaskQueryState::NotFound | WindowsTaskQueryState::Stopped => Ok(true),
        WindowsTaskQueryState::Queued | WindowsTaskQueryState::Running => {
            Err("service_stop_timeout".to_string())
        }
    }
}

#[allow(dead_code)]
pub(crate) fn rollback_windows_task_xml_with<FRestore, FDelete>(
    dir: &Path,
    prev_task_xml: Option<&str>,
    restore_fn: &mut FRestore,
    delete_fn: &mut FDelete,
) -> Result<(), String>
where
    FRestore: FnMut(&Path) -> Result<(), String>,
    FDelete: FnMut() -> Result<(), String>,
{
    if let Some(prev_xml) = prev_task_xml {
        let prev_path = dir.join(format!("{SERVICE_WINDOWS_TASK}.prev.xml"));
        fs::write(&prev_path, encode_utf16le_bom(prev_xml))
            .map_err(|e| format!("write_prev_task_xml:{e}"))?;
        if let Err(e) = restore_fn(&prev_path) {
            return Err(format!(
                "schtasks_restore_failed:{e} (snapshot preserved at {})",
                prev_path.display()
            ));
        }
        let _ = fs::remove_file(&prev_path);
        Ok(())
    } else {
        delete_fn()
    }
}

#[allow(dead_code)]
pub(crate) fn restore_windows_service_with<FRun, FQuery, FSleep>(
    run_fn: &mut FRun,
    query_fn: &mut FQuery,
    sleep_fn: &mut FSleep,
    start_confirm_polls: usize,
) -> Result<(), String>
where
    FRun: FnMut() -> Result<(), String>,
    FQuery: FnMut() -> Result<WindowsTaskQueryState, String>,
    FSleep: FnMut(),
{
    run_fn()?;
    for idx in 0..=start_confirm_polls {
        match query_fn()? {
            WindowsTaskQueryState::Running => return Ok(()),
            WindowsTaskQueryState::Queued
            | WindowsTaskQueryState::Stopped
            | WindowsTaskQueryState::NotFound => {
                if idx < start_confirm_polls {
                    sleep_fn();
                }
            }
        }
    }
    Err("schtasks_restore_start_unconfirmed".to_string())
}

#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn install_windows_service_with<
    FSnapshot,
    FCreate,
    FStop,
    FRun,
    FQuery,
    FSleep,
    FRollbackXml,
>(
    xml_path: PathBuf,
    register_with_os: bool,
    snapshot_xml_fn: &mut FSnapshot,
    create_fn: &mut FCreate,
    stop_fn: &mut FStop,
    run_fn: &mut FRun,
    query_fn: &mut FQuery,
    sleep_fn: &mut FSleep,
    rollback_xml_fn: &mut FRollbackXml,
    start_confirm_polls: usize,
) -> Result<PathBuf, String>
where
    FSnapshot: FnMut() -> Result<Option<String>, String>,
    FCreate: FnMut() -> Result<(), String>,
    FStop: FnMut() -> Result<bool, String>,
    FRun: FnMut() -> Result<(), String>,
    FQuery: FnMut() -> Result<WindowsTaskQueryState, String>,
    FSleep: FnMut(),
    FRollbackXml: FnMut(Option<&str>) -> Result<(), String>,
{
    if !register_with_os {
        return Ok(xml_path);
    }
    let prev_task_xml = snapshot_xml_fn()?;
    create_fn()?;
    if let Err(err) = (|| -> Result<(), String> {
        stop_fn()?;
        run_fn()?;
        for idx in 0..=start_confirm_polls {
            match query_fn()? {
                WindowsTaskQueryState::Running => return Ok(()),
                WindowsTaskQueryState::Queued
                | WindowsTaskQueryState::Stopped
                | WindowsTaskQueryState::NotFound => {
                    if idx < start_confirm_polls {
                        sleep_fn();
                    }
                }
            }
        }
        Err("schtasks_start_unconfirmed".to_string())
    })() {
        if let Err(rb_err) = rollback_xml_fn(prev_task_xml.as_deref()) {
            return Err(format!("{err}; rollback_failed:{rb_err}"));
        }
        return Err(err);
    }
    Ok(xml_path)
}

/// Stops any running controlled-node service before overwriting its executable binary or
/// credentials on install so locked executables (Windows) can be replaced cleanly.
/// Returns `Ok(true)` if an active service was stopped (so rollback knows to restart it),
/// `Ok(false)` if no running service needed stopping.
pub fn stop_existing_service_before_install(register_with_os: bool) -> Result<bool, String> {
    if !register_with_os {
        return Ok(false);
    }
    #[cfg(target_os = "windows")]
    {
        return stop_windows_service_before_install_with(
            &mut || query_windows_task_state_via_com(SERVICE_WINDOWS_TASK),
            &mut || {
                let out = std::process::Command::new("schtasks")
                    .args(["/End", "/TN", SERVICE_WINDOWS_TASK])
                    .output()
                    .map_err(|e| format!("schtasks_end:{e}"))?;
                if out.status.success() {
                    Ok(())
                } else {
                    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    Err(if stderr.is_empty() {
                        format!("schtasks_end_status:{}", out.status)
                    } else {
                        stderr
                    })
                }
            },
            &mut || std::thread::sleep(std::time::Duration::from_millis(200)),
            40,
        );
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(false)
    }
}

/// Best-effort restoration of a service stopped by `stop_existing_service_before_install`
/// when a subsequent install step fails and rolls back.
pub fn restore_existing_service_on_rollback(
    register_with_os: bool,
    stopped_running_service: bool,
) -> Result<(), String> {
    if !register_with_os || !stopped_running_service {
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        return restore_windows_service_with(
            &mut || run_schtasks_checked(&["/Run", "/TN", SERVICE_WINDOWS_TASK], "schtasks_run_failed"),
            &mut || query_windows_task_state_via_com(SERVICE_WINDOWS_TASK),
            &mut || std::thread::sleep(std::time::Duration::from_millis(150)),
            20,
        );
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(())
    }
}

/// Writes the OS service definition to `service_dir` (or OS default if None). Does not execute
/// privileged system reload commands when `register_with_os == false`.
pub fn install_service_definition(
    cfg: &EdgeConfig,
    bin_path: &Path,
    service_dir_override: Option<&Path>,
    register_with_os: bool,
) -> Result<PathBuf, String> {
    #[cfg(target_os = "windows")]
    {
        let dir = service_dir_override
            .map(PathBuf::from)
            .unwrap_or_else(|| cfg.state_dir.clone());
        fs::create_dir_all(&dir).map_err(|e| format!("mkdir_service:{e}"))?;
        let xml_path = dir.join(format!("{SERVICE_WINDOWS_TASK}.xml"));
        let xml = render_windows_scheduled_task_xml(bin_path, &cfg.credential_path, &cfg.state_dir);
        fs::write(&xml_path, encode_utf16le_bom(&xml)).map_err(|e| format!("write_task_xml:{e}"))?;
        install_windows_service_with(
            xml_path.clone(),
            register_with_os,
            &mut || query_windows_task_xml_via_com(SERVICE_WINDOWS_TASK),
            &mut || {
                run_schtasks_checked(
                    &[
                        "/Create",
                        "/TN",
                        SERVICE_WINDOWS_TASK,
                        "/XML",
                        &xml_path.to_string_lossy(),
                        "/F",
                    ],
                    "schtasks_failed",
                )
            },
            &mut || stop_existing_service_before_install(true),
            &mut || {
                run_schtasks_checked(&["/Run", "/TN", SERVICE_WINDOWS_TASK], "schtasks_run_failed")
            },
            &mut || query_windows_task_state_via_com(SERVICE_WINDOWS_TASK),
            &mut || std::thread::sleep(std::time::Duration::from_millis(150)),
            &mut |prev_task_xml| {
                rollback_windows_task_xml_with(
                    &dir,
                    prev_task_xml,
                    &mut |prev_path| {
                        run_schtasks_checked(
                            &[
                                "/Create",
                                "/TN",
                                SERVICE_WINDOWS_TASK,
                                "/XML",
                                &prev_path.to_string_lossy(),
                                "/F",
                            ],
                            "schtasks_restore_create",
                        )
                    },
                    &mut || {
                        run_schtasks_checked(
                            &["/Delete", "/TN", SERVICE_WINDOWS_TASK, "/F"],
                            "schtasks_delete_failed",
                        )
                    },
                )
            },
            20,
        )
    }

    #[cfg(target_os = "macos")]
    {
        let is_root = crate::config::is_effective_root();
        let dir = service_dir_override.map(PathBuf::from).unwrap_or_else(|| {
            if is_root {
                PathBuf::from("/Library/LaunchDaemons")
            } else if let Some(home) = std::env::var_os("HOME") {
                PathBuf::from(home).join("Library").join("LaunchAgents")
            } else {
                cfg.state_dir.clone()
            }
        });
        fs::create_dir_all(&dir).map_err(|e| format!("mkdir_service:{e}"))?;
        let plist_path = dir.join(format!("{SERVICE_MACOS_LABEL}.plist"));
        let plist = render_macos_launch_daemon_plist(bin_path, &cfg.credential_path, &cfg.state_dir);
        fs::write(&plist_path, plist).map_err(|e| format!("write_plist:{e}"))?;

        let write_watchdog = is_root || service_dir_override.is_some();
        let watchdog_label = format!("{SERVICE_MACOS_LABEL}.watchdog");
        let watchdog_plist_path = dir.join(format!("{watchdog_label}.plist"));
        if write_watchdog {
            let wd_plist = render_macos_watchdog_launch_daemon_plist(bin_path, &cfg.state_dir);
            fs::write(&watchdog_plist_path, wd_plist)
                .map_err(|e| format!("write_watchdog_plist:{e}"))?;
        }

        if register_with_os {
            install_macos_service_launchd_with(
                &plist_path,
                &watchdog_plist_path,
                is_root,
                write_watchdog,
                current_pid(),
                &|target| {
                    std::process::Command::new("/bin/launchctl")
                        .args(["print", target])
                        .output()
                        .ok()
                        .filter(|o| o.status.success())
                        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
                },
                &|args| {
                    let _ = std::process::Command::new("/bin/launchctl")
                        .args(args)
                        .status();
                },
            );
        }
        Ok(plist_path)
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        install_linux_service_unit_with(
            cfg,
            bin_path,
            service_dir_override,
            register_with_os,
            !crate::config::is_effective_root(),
            Path::new("systemctl"),
        )
    }
}

#[cfg(all(test, target_os = "linux"))]
pub(crate) struct MockSystemdRun {
    pub bin: PathBuf,
    dir: PathBuf,
}

#[cfg(all(test, target_os = "linux"))]
impl MockSystemdRun {
    pub fn new(mode: &str) -> Self {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("imcodes_sd219_ctl_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let bin = dir.join(format!("systemd-run-{mode}"));
        fs::write(
            &bin,
            r#"#!/bin/sh
printf '%s\n' CALL >> "$0.log"
is_show=0
is_set=0
for arg in "$@"; do
    printf '%s\n' "$arg" >> "$0.log"
    [ "$arg" = show ] && is_show=1
    [ "$arg" = set-property ] && is_set=1
    case "$0:$arg" in
        *systemd-run-219:--expand-environment=no) exit 1 ;;
        *systemd-run-219:MemoryMax=*) echo 'Unknown assignment MemoryMax=80%.' >&2; exit 1 ;;
        *systemd-run-no-accounting:MemoryAccounting=*) exit 1 ;;
        *systemd-run-no-slice:--slice=*) exit 1 ;;
        *systemd-run-scope-only:--slice=*|*systemd-run-scope-only:MemoryAccounting=*) exit 1 ;;
        *systemd-run-disabled:--unit=*) exit 1 ;;
        *systemd-run-old-runtime:--runtime) exit 1 ;;
    esac
done
if [ "$is_show" = 1 ]; then
    if [ -f "$0.state" ]; then
        printf 'MemoryMax=%s\n' "$(cat "$0.state")"
        exit 0
    fi
    case "$0" in
        *systemd-run-219) exit 0 ;;
        *systemd-run-old-percent|*systemd-run-old-runtime) echo 'MemoryMax=80%' ;;
        *systemd-run-old-bytes) echo 'MemoryMax=134217728' ;;
        *systemd-run-show-timeout) exec /bin/sleep 30 ;;
        *) echo 'MemoryMax=infinity' ;;
    esac
    exit 0
fi
if [ "$is_set" = 1 ]; then
    for arg in "$@"; do
        [ "$arg" = MemoryMax=infinity ] && echo infinity > "$0.state"
    done
    exit 0
fi
case "$0" in *systemd-run-timeout) exec /bin/sleep 30 ;; esac
while [ "$#" -gt 0 ]; do
    if [ "$1" = -- ]; then
        shift
        exec "$@"
    fi
    shift
done
exit 1
"#,
        )
        .unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
        Self { bin, dir }
    }

    pub fn calls(&self) -> Vec<Vec<String>> {
        let mut calls: Vec<Vec<String>> = Vec::new();
        for line in fs::read_to_string(self.bin.with_extension("log"))
            .unwrap_or_default()
            .lines()
        {
            if line == "CALL" {
                calls.push(Vec::new());
            } else if let Some(args) = calls.last_mut() {
                args.push(line.to_string());
            }
        }
        calls
    }

    pub fn config<'a>(
        &self,
        cache: &'a std::sync::OnceLock<Option<SystemdTransientScopeConfig>>,
        budget: Duration,
    ) -> Option<&'a SystemdTransientScopeConfig> {
        cached_exec_systemd_scope_config_with(cache, &self.bin, budget, || {
            init_systemd_transient_scope_with(
                false,
                budget,
                |_| Some(("edge-ctl.service".to_string(), false)),
                |is_user, expand_environment_no, remaining| {
                    let cfg = SystemdTransientScopeConfig {
                        is_user,
                        expand_environment_no,
                        exec_properties: ExecScopeProperties::AccountingAndSlice,
                    };
                    probe_systemd_scope_variant(&self.bin, &cfg, &[], remaining)
                },
            )
        })
    }
}

#[cfg(all(test, target_os = "linux"))]
impl Drop for MockSystemdRun {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::default_credential_path;
    use uuid::Uuid;

    #[test]
    fn renders_all_three_os_service_manifests_faithfully() {
        let bin = PathBuf::from("/opt/imcodes/imcodes-edge");
        let cred = PathBuf::from("/etc/imcodes/node/credential.json");
        let state = PathBuf::from("/etc/imcodes/node");

        let unit = render_linux_systemd_unit(&bin, &cred, &state);
        assert!(unit.contains("Type=simple"));
        assert!(unit.contains("WatchdogSec=180"));
        assert!(unit.contains("NotifyAccess=all"));
        assert!(unit.contains("ExecStart=/opt/imcodes/imcodes-edge --headless --credential /etc/imcodes/node/credential.json"));

        let plist = render_macos_launch_daemon_plist(&bin, &cred, &state);
        assert!(plist.contains(&format!("<string>{SERVICE_MACOS_LABEL}</string>")));
        assert!(plist.contains("<key>RunAtLoad</key>"));

        let xml = render_windows_scheduled_task_xml(
            Path::new(r"C:\ProgramData\IM.codes\imcodes-edge.exe"),
            Path::new(r"C:\ProgramData\IM.codes\node\credential.json"),
            Path::new(r"C:\ProgramData\IM.codes\node"),
        );
        assert!(xml.contains(&format!("\\{SERVICE_WINDOWS_TASK}")));
        let utf16 = encode_utf16le_bom(&xml);
        assert_eq!(&utf16[0..2], &[0xFF, 0xFE]);
    }

    #[test]
    fn writes_atomic_health_and_liveness_leases() {
        let dir = std::env::temp_dir().join(format!("imcodes_lease_test_{}", Uuid::new_v4()));
        let cfg = EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        };
        write_health_lease(&cfg).unwrap();
        write_liveness_lease(&cfg).unwrap();
        let h_raw = fs::read_to_string(cfg.health_lease_path()).unwrap();
        let l_raw = fs::read_to_string(cfg.liveness_lease_path()).unwrap();
        for raw in [&h_raw, &l_raw] {
            assert!(raw.ends_with('\n'));
            let trimmed = raw.trim_end_matches('\n');
            assert!(!trimmed.contains('\n'), "lease must be single-line compact JSON: {raw}");
            assert!(!trimmed.contains(": "), "lease must omit spaces after colons for legacy sed: {raw}");
            assert!(trimmed.contains("\"version\":1"), "missing compact version: {raw}");
            assert!(
                trimmed.contains(&format!("\"pid\":{}", current_pid())),
                "missing compact pid: {raw}"
            );
            assert!(trimmed.contains("\"updatedAt\":"), "missing compact updatedAt: {raw}");
        }
        #[cfg(unix)]
        {
            for path in [cfg.health_lease_path(), cfg.liveness_lease_path()] {
                let p = path.to_string_lossy().to_string();
                let pid_out = std::process::Command::new("sed")
                    .args(["-n", r#"s/.*"pid":\([0-9][0-9]*\).*/\1/p"#, &p])
                    .output()
                    .unwrap();
                assert!(pid_out.status.success());
                assert_eq!(
                    String::from_utf8_lossy(&pid_out.stdout).trim(),
                    current_pid().to_string()
                );
                let at_out = std::process::Command::new("sed")
                    .args(["-n", r#"s/.*"updatedAt":\([0-9][0-9]*\).*/\1/p"#, &p])
                    .output()
                    .unwrap();
                assert!(at_out.status.success());
                assert!(!String::from_utf8_lossy(&at_out.stdout).trim().is_empty());
            }
        }
        let h: serde_json::Value = serde_json::from_str(&h_raw).unwrap();
        let l: serde_json::Value = serde_json::from_str(&l_raw).unwrap();
        assert_eq!(h["version"], 1);
        assert_eq!(l["version"], 1);
        assert_eq!(h["pid"], current_pid());
        assert_eq!(l["pid"], current_pid());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn linux_systemd_unit_includes_kill_mode_process_and_patches_legacy_units() {
        assert_eq!(SERVICE_LINUX_UNIT, "edge-ctl.service");
        assert_eq!(LEGACY_SERVICE_LINUX_UNIT, "imcodes-node.service");
        let unit = render_linux_systemd_unit(
            Path::new("/usr/local/bin/imcodes-edge"),
            Path::new("/var/lib/imcodes/credential.json"),
            Path::new("/var/lib/imcodes"),
        );
        assert!(unit.contains("Description=IM.codes Agent\n"));
        assert!(unit.contains("KillMode=process\n"));
        assert!(unit.contains("MemoryAccounting=yes\n"));
        assert!(!unit.contains("MemoryHigh="));
        assert!(unit.contains("MemoryMax=2G\n"));
        assert!(unit.contains("TasksMax=2048\n"));
        assert!(unit.contains("OOMPolicy=continue\n"));
        assert!(patch_systemd_unit_kill_mode_process(&unit).is_none());

        let legacy = "[Unit]\nDescription=IM.codes Edge Controlled Node\n\n[Service]\nType=simple\nExecStart=/usr/local/bin/imcodes-edge --headless --credential /c --state-dir /s\nRestart=always\nWatchdogSec=180\nNotifyAccess=all\n\n[Install]\nWantedBy=multi-user.target\n";
        let patched = patch_systemd_unit_kill_mode_process(legacy).expect("legacy unit patched");
        assert!(patched.contains("KillMode=process\n"));
        assert!(patched.contains("MemoryAccounting=yes\n"));
        assert!(!patched.contains("MemoryHigh="));
        assert!(patched.contains("MemoryMax=2G\n"));
        assert!(patched.contains("TasksMax=2048\n"));
        assert!(patched.contains("OOMPolicy=continue\n"));
        assert!(patched.contains("\n[Install]\n"));
        assert!(patch_systemd_unit_kill_mode_process(&patched).is_none());

        // Migrates previously auto-injected MemoryHigh=1G / TasksMax=512 while preserving MemoryMax=2G
        // and operator-customized directives.
        let previously_hardened = "[Unit]\nDescription=IM.codes Agent\n\n[Service]\nType=simple\nExecStart=/usr/local/bin/imcodes-edge --headless --credential /c --state-dir /s\nKillMode=process\nMemoryAccounting=yes\nMemoryHigh=1G\nMemoryMax=2G\nTasksMax=512\nOOMPolicy=continue\n\n[Install]\nWantedBy=multi-user.target\n";
        let migrated = patch_systemd_unit_kill_mode_process(previously_hardened)
            .expect("legacy cgroup limits migrated");
        assert!(!migrated.contains("MemoryHigh="));
        assert!(migrated.contains("MemoryMax=2G\n"));
        assert!(migrated.contains("TasksMax=2048\n"));
        assert!(!migrated.contains("TasksMax=512\n"));
        assert!(migrated.contains("MemoryAccounting=yes\n"));
        assert!(migrated.contains("OOMPolicy=continue\n"));
        assert!(patch_systemd_unit_kill_mode_process(&migrated).is_none());

        // Preserves operator-customized hardening overrides on Description=IM.codes Agent units
        let customized = "[Unit]\nDescription=IM.codes Agent\n\n[Service]\nType=simple\nExecStart=/usr/local/bin/imcodes-edge --headless --credential /c --state-dir /s\nKillMode=process\nMemoryHigh=3G\nMemoryMax=4G\nTasksMax=1024\n\n[Install]\nWantedBy=multi-user.target\n";
        let patched_custom =
            patch_systemd_unit_kill_mode_process(customized).expect("missing hardening directives appended");
        assert!(patched_custom.contains("MemoryHigh=3G\n"));
        assert!(patched_custom.contains("MemoryMax=4G\n"));
        assert!(patched_custom.contains("TasksMax=1024\n"));
        assert!(!patched_custom.contains("MemoryMax=2G\n"));
        assert!(!patched_custom.contains("TasksMax=512\n"));
        assert!(patched_custom.contains("MemoryAccounting=yes\n"));
        assert!(patched_custom.contains("OOMPolicy=continue\n"));
        assert!(patch_systemd_unit_kill_mode_process(&patched_custom).is_none());

        assert!(is_edge_owned_systemd_unit(legacy));
        assert!(is_edge_owned_systemd_unit(customized));
        let unrelated = "[Unit]\nDescription=Other\n[Service]\nExecStart=/bin/true\n";
        assert!(!is_edge_owned_systemd_unit(unrelated));
        assert!(patch_systemd_unit_kill_mode_process(unrelated).is_none());
    }

    #[test]
    fn watchdog_interval_uses_half_and_clamps_bounds() {
        assert_eq!(compute_watchdog_interval("0"), None);
        assert_eq!(compute_watchdog_interval("bad"), None);
        assert_eq!(
            compute_watchdog_interval("180000000"),
            Some(Duration::from_secs(60))
        );
        assert_eq!(
            compute_watchdog_interval("30000000"),
            Some(Duration::from_secs(15))
        );
        assert_eq!(
            compute_watchdog_interval("500000"),
            Some(Duration::from_secs(1))
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_sd_notify_sends_ready_and_watchdog_over_unix_datagram() {
        use std::os::unix::net::UnixDatagram;
        let _dir_guard = crate::remote_desktop::ipc::ShortUdsTestDir::new(16);
        let dir = _dir_guard.path();
        let sock_path = dir.join("notify.sock");
        let server = UnixDatagram::bind(&sock_path).unwrap();
        server
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();

        let sock_str = sock_path.to_string_lossy().to_string();
        send_systemd_notify_to(&sock_str, "READY=1").unwrap();
        send_systemd_notify_to(&sock_str, "WATCHDOG=1").unwrap();

        let mut buf = [0u8; 64];
        let n1 = server.recv(&mut buf).unwrap();
        assert_eq!(&buf[..n1], b"READY=1");
        let n2 = server.recv(&mut buf).unwrap();
        assert_eq!(&buf[..n2], b"WATCHDOG=1");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cgroup_parser_extracts_leaf_service_and_scope() {
        assert_eq!(
            parse_systemd_unit_from_cgroup("0::/system.slice/edge-ctl.service\n"),
            Some(("edge-ctl.service".to_string(), false))
        );
        assert_eq!(
            parse_systemd_unit_from_cgroup(
                "0::/user.slice/user-1000.slice/user@1000.service/app.slice/imcodes-node.service\n"
            ),
            Some(("imcodes-node.service".to_string(), true))
        );
        assert_eq!(
            parse_systemd_unit_from_cgroup("0::/user.slice/user-1000.slice/session-1.scope\n"),
            None
        );
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    #[test]
    fn install_service_definition_writes_edge_ctl_unit_without_touching_os_when_disabled() {
        let dir = std::env::temp_dir().join(format!("imcodes_svc_install_{}", Uuid::new_v4()));
        let svc_dir = dir.join("systemd");
        fs::create_dir_all(&svc_dir).unwrap();
        let legacy_path = svc_dir.join(LEGACY_SERVICE_LINUX_UNIT);
        fs::write(&legacy_path, "[Unit]\nDescription=IM.codes Edge Controlled Node\n").unwrap();

        let cfg = EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: Some(PathBuf::from("/usr/local/bin/imcodes-edge")),
            log_level: "info".into(),
            headless: true,
        };
        let installed = install_service_definition(
            &cfg,
            Path::new("/usr/local/bin/imcodes-edge"),
            Some(&svc_dir),
            false,
        )
        .unwrap();
        assert_eq!(installed, svc_dir.join("edge-ctl.service"));
        let content = fs::read_to_string(&installed).unwrap();
        assert!(content.contains("Description=IM.codes Agent\n"));
        assert!(!content.contains("MemoryHigh="));
        assert!(content.contains("MemoryMax=2G\n"));
        assert!(content.contains("TasksMax=2048\n"));
        // register_with_os=false must not invoke systemctl or remove legacy units
        assert!(legacy_path.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    fn write_stateful_mock_systemctl(
        dir: &Path,
        log_path: &Path,
        state_dir: &Path,
    ) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        fs::create_dir_all(state_dir).unwrap();
        let script = dir.join("mock-systemctl");
        let body = format!(
            "#!/bin/sh
printf '%s\\n' \"$*\" >> \"{log}\"
STATE_DIR=\"{state}\"
if [ \"${{1:-}}\" = \"--user\" ]; then
  shift
fi
CMD=\"${{1:-}}\"
shift || true

check_fail() {{
  if [ -f \"$STATE_DIR/fail.$1\" ]; then
    echo \"simulated failure on $1\" >&2
    return 1
  fi
  return 0
}}

case \"$CMD\" in
  daemon-reload)
    check_fail \"daemon-reload\" || exit 1
    exit 0
    ;;
  show)
    unit=\"\"
    for arg in \"$@\"; do
      unit=\"$arg\"
    done
    if [ -f \"$STATE_DIR/$unit.fragment\" ]; then
      cat \"$STATE_DIR/$unit.fragment\"
    fi
    exit 0
    ;;
  is-enabled)
    unit=\"$1\"
    if [ -f \"$STATE_DIR/$unit.enabled\" ]; then
      echo \"enabled\"
      exit 0
    fi
    echo \"disabled\"
    exit 1
    ;;
  is-active)
    unit=\"$1\"
    if [ -f \"$STATE_DIR/$unit.active\" ]; then
      echo \"active\"
      exit 0
    fi
    echo \"inactive\"
    exit 3
    ;;
  disable)
    now=0
    if [ \"${{1:-}}\" = \"--now\" ]; then
      now=1
      shift
    fi
    unit=\"$1\"
    check_fail \"disable:$unit\" || exit 1
    rm -f \"$STATE_DIR/$unit.enabled\"
    if [ \"$now\" -eq 1 ]; then
      check_fail \"stop:$unit\" || exit 1
      rm -f \"$STATE_DIR/$unit.active\"
    fi
    exit 0
    ;;
  stop)
    unit=\"$1\"
    check_fail \"stop:$unit\" || exit 1
    rm -f \"$STATE_DIR/$unit.active\"
    exit 0
    ;;
  enable)
    now=0
    if [ \"${{1:-}}\" = \"--now\" ]; then
      now=1
      shift
    fi
    unit=\"$1\"
    check_fail \"enable:$unit\" || exit 1
    : > \"$STATE_DIR/$unit.enabled\"
    if [ \"$now\" -eq 1 ]; then
      check_fail \"start:$unit\" || exit 1
      : > \"$STATE_DIR/$unit.active\"
    fi
    exit 0
    ;;
  start)
    unit=\"$1\"
    check_fail \"start:$unit\" || exit 1
    : > \"$STATE_DIR/$unit.active\"
    exit 0
    ;;
esac
exit 0
",
            log = log_path.display(),
            state = state_dir.display(),
        );
        fs::write(&script, body).unwrap();
        let mut perms = fs::metadata(&script).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&script, perms).unwrap();
        script
    }

    #[cfg(unix)]
    #[test]
    fn edge_unit_detection_excludes_nodejs_controlled_node_and_accepts_custom_rust_paths() {
        let nodejs_unit = "[Unit]\nDescription=IM.codes controlled node\nAfter=network-online.target\n\n[Service]\nType=simple\nExecStart=/var/lib/imcodes-node/imcodes-node\nRestart=on-failure\n";
        assert!(!is_edge_owned_systemd_unit(nodejs_unit));
        assert!(patch_systemd_unit_kill_mode_process(nodejs_unit).is_none());

        let custom_rust_unit = "[Unit]\nDescription=Custom Agent Label\n\n[Service]\nExecStart=/opt/custom/my-agent --headless --credential /c --state-dir /s\n";
        assert!(is_edge_owned_systemd_unit(custom_rust_unit));
        assert!(patch_systemd_unit_kill_mode_process(custom_rust_unit).is_some());
    }

    #[cfg(unix)]
    #[test]
    fn patch_verified_owned_systemd_unit_hardens_custom_exec_start_and_description() {
        let custom_unit = "[Unit]\nDescription=Custom Edge Ctl Service\nAfter=network-online.target\n\n[Service]\nType=simple\nExecStart=/usr/local/libexec/edge-ctl --config /var/lib/edge-ctl/config.json\nMemoryMax=4G\n\n[Install]\nWantedBy=multi-user.target\n";
        // Strict unverified patcher keeps unrelated/unknown units untouched.
        assert!(patch_systemd_unit_kill_mode_process(custom_unit).is_none());

        // MainPID-verified runtime helper resolves systemd's actual FragmentPath (even outside
        // /etc/systemd/system or XDG dirs), hardens custom ExecStart/Description, & reloads.
        let dir = std::env::temp_dir().join(format!("imcodes_verified_unit_{}", Uuid::new_v4()));
        let non_default_dir = dir.join("usr/lib/systemd/system");
        fs::create_dir_all(&non_default_dir).unwrap();
        let unit_file = non_default_dir.join("custom-edge-ctl.service");
        fs::write(&unit_file, custom_unit).unwrap();

        let state_dir = dir.join("ctl_state");
        let log = dir.join("ctl.log");
        let ctl = write_stateful_mock_systemctl(&dir, &log, &state_dir);
        fs::write(
            state_dir.join("custom-edge-ctl.service.fragment"),
            format!("{}\n", unit_file.display()),
        )
        .unwrap();

        assert!(ensure_linux_systemd_unit_hardened_for_verified_unit(
            "custom-edge-ctl.service",
            false,
            &ctl,
        )
        .unwrap());
        let hardened = fs::read_to_string(&unit_file).unwrap();
        assert!(hardened.contains("KillMode=process\n"));
        assert!(hardened.contains("MemoryAccounting=yes\n"));
        assert!(!hardened.contains("MemoryHigh="));
        assert!(hardened.contains("MemoryMax=4G\n"));
        assert!(!hardened.contains("MemoryMax=2G\n"));
        assert!(hardened.contains("TasksMax=2048\n"));
        assert!(hardened.contains("OOMPolicy=continue\n"));
        let log_text = fs::read_to_string(&log).unwrap();
        assert!(log_text.contains("show -p FragmentPath custom-edge-ctl.service"));
        assert!(!log_text.contains("--value"));
        assert!(log_text.contains("daemon-reload"));

        // Idempotent second call returns Ok(false) without another reload.
        let reload_count_before = log_text.matches("daemon-reload").count();
        assert!(!ensure_linux_systemd_unit_hardened_for_verified_unit(
            "custom-edge-ctl.service",
            false,
            &ctl,
        )
        .unwrap());
        assert_eq!(
            fs::read_to_string(&log)
                .unwrap()
                .matches("daemon-reload")
                .count(),
            reload_count_before
        );

        // Missing FragmentPath fails with an explicit skip reason rather than mutating guessed paths.
        let skip_err = ensure_linux_systemd_unit_hardened_for_verified_unit(
            "missing-fragment.service",
            true,
            &ctl,
        )
        .unwrap_err();
        assert_eq!(skip_err, "missing_fragment_path");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn linux_migration_registers_edge_ctl_preserves_nodejs_and_rolls_back_on_failure() {
        let dir = std::env::temp_dir().join(format!("imcodes_mig_test_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cfg = EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: Some(PathBuf::from("/opt/imcodes/imcodes-edge")),
            log_level: "info".into(),
            headless: true,
        };

        // 1. Existing legacy Node.js imcodes-node.service MUST be preserved untouched.
        let node_svc_dir = dir.join("node_svc");
        fs::create_dir_all(&node_svc_dir).unwrap();
        let node_legacy_path = node_svc_dir.join(LEGACY_SERVICE_LINUX_UNIT);
        let node_legacy_body = "[Unit]\nDescription=IM.codes controlled node\n\n[Service]\nExecStart=/var/lib/imcodes-node/imcodes-node\n";
        fs::write(&node_legacy_path, node_legacy_body).unwrap();
        let node_log = dir.join("node.log");
        let node_state = dir.join("node_state");
        let node_ctl = write_stateful_mock_systemctl(&dir, &node_log, &node_state);
        fs::write(node_state.join("imcodes-node.service.enabled"), "").unwrap();
        fs::write(node_state.join("imcodes-node.service.active"), "").unwrap();
        let res_node = install_linux_service_unit_with(
            &cfg,
            Path::new("/opt/imcodes/imcodes-edge"),
            Some(&node_svc_dir),
            true,
            false,
            &node_ctl,
        )
        .unwrap();
        assert_eq!(res_node, node_svc_dir.join("edge-ctl.service"));
        assert_eq!(fs::read_to_string(&node_legacy_path).unwrap(), node_legacy_body);
        assert!(node_state.join("imcodes-node.service.enabled").exists());
        assert!(node_state.join("imcodes-node.service.active").exists());
        assert!(node_state.join("edge-ctl.service.enabled").exists());
        assert!(node_state.join("edge-ctl.service.active").exists());
        let calls_node = fs::read_to_string(&node_log).unwrap();
        assert!(!calls_node.contains("imcodes-node.service"));
        assert!(calls_node.contains("enable --now edge-ctl.service"));

        // 2. Existing legacy Rust imcodes-node.service migrates cleanly to edge-ctl.service.
        let rust_svc_dir = dir.join("rust_svc");
        fs::create_dir_all(&rust_svc_dir).unwrap();
        let rust_legacy_path = rust_svc_dir.join(LEGACY_SERVICE_LINUX_UNIT);
        let rust_legacy_body = "[Unit]\nDescription=IM.codes Edge Controlled Node\n\n[Service]\nExecStart=/opt/custom/agent --headless --credential /c --state-dir /s\n";
        fs::write(&rust_legacy_path, rust_legacy_body).unwrap();
        let rust_log = dir.join("rust.log");
        let rust_state = dir.join("rust_state");
        let rust_ctl = write_stateful_mock_systemctl(&dir, &rust_log, &rust_state);
        fs::write(rust_state.join("imcodes-node.service.enabled"), "").unwrap();
        fs::write(rust_state.join("imcodes-node.service.active"), "").unwrap();
        install_linux_service_unit_with(
            &cfg,
            Path::new("/opt/imcodes/imcodes-edge"),
            Some(&rust_svc_dir),
            true,
            true,
            &rust_ctl,
        )
        .unwrap();
        assert!(!rust_legacy_path.exists());
        assert!(rust_svc_dir.join("edge-ctl.service").exists());
        assert!(!rust_state.join("imcodes-node.service.enabled").exists());
        assert!(!rust_state.join("imcodes-node.service.active").exists());
        assert!(rust_state.join("edge-ctl.service.enabled").exists());
        assert!(rust_state.join("edge-ctl.service.active").exists());
        let calls_raw = fs::read_to_string(&rust_log).unwrap();
        assert!(calls_raw.contains("--user disable --now imcodes-node.service"));
        assert!(calls_raw.contains("--user daemon-reload"));
        assert!(calls_raw.contains("--user enable --now edge-ctl.service"));

        // 2b. Re-installing while edge-ctl.service is already active MUST restart it to reload new credential.json
        fs::write(&rust_log, "").unwrap();
        install_linux_service_unit_with(
            &cfg,
            Path::new("/opt/imcodes/imcodes-edge"),
            Some(&rust_svc_dir),
            true,
            true,
            &rust_ctl,
        )
        .unwrap();
        let calls_reinstall = fs::read_to_string(&rust_log).unwrap();
        assert!(calls_reinstall.contains("--user enable --now edge-ctl.service"));
        assert!(calls_reinstall.contains("--user restart edge-ctl.service"));

        // 3. Partial failure during `disable --now imcodes-node.service` (disable succeeds, stop fails)
        //    MUST compensate by re-enabling legacy unit and NOT deleting it or starting edge-ctl.service.
        let fail_dis_dir = dir.join("fail_disable");
        fs::create_dir_all(&fail_dis_dir).unwrap();
        let fail_dis_legacy = fail_dis_dir.join(LEGACY_SERVICE_LINUX_UNIT);
        fs::write(&fail_dis_legacy, rust_legacy_body).unwrap();
        let fail_dis_log = dir.join("fail_dis.log");
        let fail_dis_state = dir.join("fail_dis_state");
        let fail_dis_ctl = write_stateful_mock_systemctl(&dir, &fail_dis_log, &fail_dis_state);
        fs::write(fail_dis_state.join("imcodes-node.service.enabled"), "").unwrap();
        fs::write(fail_dis_state.join("imcodes-node.service.active"), "").unwrap();
        fs::write(fail_dis_state.join("fail.stop:imcodes-node.service"), "").unwrap();
        let err_dis = install_linux_service_unit_with(
            &cfg,
            Path::new("/opt/imcodes/imcodes-edge"),
            Some(&fail_dis_dir),
            true,
            false,
            &fail_dis_ctl,
        )
        .unwrap_err();
        assert!(err_dis.contains("systemctl_disable_--now_imcodes-node.service_failed"));
        assert!(fail_dis_legacy.exists());
        assert!(!fail_dis_dir.join("edge-ctl.service").exists());
        assert!(fail_dis_state.join("imcodes-node.service.enabled").exists());
        assert!(fail_dis_state.join("imcodes-node.service.active").exists());
        assert!(!fail_dis_state.join("edge-ctl.service.enabled").exists());
        assert!(!fail_dis_state.join("edge-ctl.service.active").exists());

        // 4. Partial failure during `enable --now edge-ctl.service` (enable succeeds, start fails)
        //    MUST undo edge-ctl enable symlink AND restore legacy unit to its exact prior state (enabled=true, active=false).
        let fail_en_dir = dir.join("fail_enable");
        fs::create_dir_all(&fail_en_dir).unwrap();
        let fail_en_legacy = fail_en_dir.join(LEGACY_SERVICE_LINUX_UNIT);
        fs::write(&fail_en_legacy, rust_legacy_body).unwrap();
        let fail_en_log = dir.join("fail_en.log");
        let fail_en_state = dir.join("fail_en_state");
        let fail_en_ctl = write_stateful_mock_systemctl(&dir, &fail_en_log, &fail_en_state);
        fs::write(fail_en_state.join("imcodes-node.service.enabled"), "").unwrap();
        fs::write(fail_en_state.join("fail.start:edge-ctl.service"), "").unwrap();
        let err_en = install_linux_service_unit_with(
            &cfg,
            Path::new("/opt/imcodes/imcodes-edge"),
            Some(&fail_en_dir),
            true,
            false,
            &fail_en_ctl,
        )
        .unwrap_err();
        assert!(err_en.contains("systemctl_enable_--now_edge-ctl.service_failed"));
        assert!(!fail_en_dir.join("edge-ctl.service").exists());
        assert!(!fail_en_state.join("edge-ctl.service.enabled").exists());
        assert!(!fail_en_state.join("edge-ctl.service.active").exists());
        assert_eq!(fs::read_to_string(&fail_en_legacy).unwrap(), rust_legacy_body);
        assert!(fail_en_state.join("imcodes-node.service.enabled").exists());
        assert!(!fail_en_state.join("imcodes-node.service.active").exists());
        let rollback_calls = fs::read_to_string(&fail_en_log).unwrap();
        assert!(rollback_calls.contains("disable --now edge-ctl.service"));
        assert!(rollback_calls.contains("enable imcodes-node.service"));

        // 5. Rollback compensation failures MUST be surfaced, never swallowed.
        let fail_rb_dir = dir.join("fail_rollback");
        fs::create_dir_all(&fail_rb_dir).unwrap();
        fs::write(fail_rb_dir.join(LEGACY_SERVICE_LINUX_UNIT), rust_legacy_body).unwrap();
        let fail_rb_log = dir.join("fail_rb.log");
        let fail_rb_state = dir.join("fail_rb_state");
        let fail_rb_ctl = write_stateful_mock_systemctl(&dir, &fail_rb_log, &fail_rb_state);
        fs::write(fail_rb_state.join("imcodes-node.service.enabled"), "").unwrap();
        fs::write(fail_rb_state.join("imcodes-node.service.active"), "").unwrap();
        fs::write(fail_rb_state.join("fail.start:edge-ctl.service"), "").unwrap();
        fs::write(fail_rb_state.join("fail.enable:imcodes-node.service"), "").unwrap();
        let err_rb = install_linux_service_unit_with(
            &cfg,
            Path::new("/opt/imcodes/imcodes-edge"),
            Some(&fail_rb_dir),
            true,
            false,
            &fail_rb_ctl,
        )
        .unwrap_err();
        assert!(err_rb.contains("systemctl_enable_--now_edge-ctl.service_failed"));
        assert!(err_rb.contains("rollback_errors:"));
        assert!(err_rb.contains("rollback_legacy_state:"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn macos_health_watchdog_respects_liveness_grace_sleep_jump_and_restart() {
        let dir = std::env::temp_dir().join(format!(
            "imcodes_edge_wd_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let liveness_path = dir.join(CONTROLLED_NODE_LIVENESS_LEASE_FILE);
        let health_path = dir.join(CONTROLLED_NODE_HEALTH_LEASE_FILE);
        let state_path = dir.join(CONTROLLED_NODE_HEALTH_WATCHDOG_STATE_FILE);

        // 1. Fresh liveness-lease with dead/absent health-lease -> healthy + clears watchdog state
        atomic_write_compact_json(&state_path, &serde_json::json!({ "version": 1, "failureSince": 1000, "reason": "lease_missing" })).unwrap();
        atomic_write_compact_json(
            &liveness_path,
            &LeaseRecord {
                version: 1,
                pid: 4242,
                updated_at: 1_000_000,
            },
        )
        .unwrap();
        let mut restarts = 0usize;
        let r1 = evaluate_macos_health_watchdog_with(
            &dir,
            1_030_000,
            CONTROLLED_NODE_HEALTH_STALE_MS,
            CONTROLLED_NODE_HEALTH_CONFIRM_MS,
            CONTROLLED_NODE_HEALTH_RESUME_GAP_MS,
            |pid| pid == 4242,
            || {
                restarts += 1;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(
            r1,
            MacosWatchdogResult {
                healthy: true,
                restarted: false,
                reason: WatchdogHealthReason::Healthy,
            }
        );
        assert_eq!(restarts, 0);
        assert!(!state_path.exists());

        // 2. Live stale PID: first check starts grace window, < confirm_ms keeps waiting, >= confirm_ms restarts
        atomic_write_compact_json(
            &liveness_path,
            &LeaseRecord {
                version: 1,
                pid: 4242,
                updated_at: 1_000_000,
            },
        )
        .unwrap();
        let r2 = evaluate_macos_health_watchdog_with(
            &dir,
            1_200_000, // age 200_000 > 180_000 stale
            CONTROLLED_NODE_HEALTH_STALE_MS,
            CONTROLLED_NODE_HEALTH_CONFIRM_MS,
            CONTROLLED_NODE_HEALTH_RESUME_GAP_MS,
            |pid| pid == 4242,
            || {
                restarts += 1;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(
            r2,
            MacosWatchdogResult {
                healthy: false,
                restarted: false,
                reason: WatchdogHealthReason::LeaseStale,
            }
        );
        assert_eq!(restarts, 0);
        assert!(state_path.exists());

        // Sleep/wake clock jump (> 120_000ms gap since previous observation) resets failure_since instead of restarting
        let r3 = evaluate_macos_health_watchdog_with(
            &dir,
            1_350_000, // obs_gap = 150_000 > 120_000
            CONTROLLED_NODE_HEALTH_STALE_MS,
            CONTROLLED_NODE_HEALTH_CONFIRM_MS,
            CONTROLLED_NODE_HEALTH_RESUME_GAP_MS,
            |pid| pid == 4242,
            || {
                restarts += 1;
                Ok(())
            },
        )
        .unwrap();
        assert!(!r3.restarted);
        assert_eq!(restarts, 0);

        // Next poll after confirm window (50_000ms >= 45_000ms) with normal gap triggers restart & deletes state
        let r4 = evaluate_macos_health_watchdog_with(
            &dir,
            1_400_000, // obs_gap = 50_000 (45_000 <= 50_000 <= 120_000)
            CONTROLLED_NODE_HEALTH_STALE_MS,
            CONTROLLED_NODE_HEALTH_CONFIRM_MS,
            CONTROLLED_NODE_HEALTH_RESUME_GAP_MS,
            |pid| pid == 4242,
            || {
                restarts += 1;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(
            r4,
            MacosWatchdogResult {
                healthy: false,
                restarted: true,
                reason: WatchdogHealthReason::LeaseStale,
            }
        );
        assert_eq!(restarts, 1);
        assert!(!state_path.exists());

        // 3. Health-lease fallback + future timestamp grace
        let _ = fs::remove_file(&liveness_path);
        atomic_write_compact_json(
            &health_path,
            &LeaseRecord {
                version: 1,
                pid: 5151,
                updated_at: 2_000_000,
            },
        )
        .unwrap();
        let r5 = evaluate_macos_health_watchdog_with(
            &dir,
            1_900_000, // age = -100_000 < -60_000 => lease_future
            CONTROLLED_NODE_HEALTH_STALE_MS,
            CONTROLLED_NODE_HEALTH_CONFIRM_MS,
            CONTROLLED_NODE_HEALTH_RESUME_GAP_MS,
            |pid| pid == 5151,
            || {
                restarts += 1;
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(
            r5,
            MacosWatchdogResult {
                healthy: false,
                restarted: false,
                reason: WatchdogHealthReason::LeaseFuture,
            }
        );
        assert_eq!(restarts, 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn exec_scope_capabilities_are_cached_and_never_impose_memory_max() {
        for (mode, expected, expected_calls) in [
            ("modern", Some(ExecScopeProperties::AccountingAndSlice), 2),
            ("219", Some(ExecScopeProperties::AccountingAndSlice), 3),
            ("no-accounting", Some(ExecScopeProperties::SliceOnly), 3),
            ("no-slice", Some(ExecScopeProperties::AccountingOnly), 4),
            ("scope-only", Some(ExecScopeProperties::ScopeOnly), 5),
            ("disabled", None, 5),
        ] {
            let mock = MockSystemdRun::new(mode);
            let cache = std::sync::OnceLock::new();
            let cfg = mock.config(&cache, Duration::from_secs(2));
            assert_eq!(cfg.map(|c| c.exec_properties), expected, "{mode}");
            if let Some(cfg) = cfg {
                assert_eq!(cfg.expand_environment_no, mode != "219", "{mode}");
                let args = exec_scope_extra_args("imcodes-exec-compat.scope", cfg.exec_properties);
                assert!(args.contains(&"--unit=imcodes-exec-compat.scope".to_string()));
                assert!(args.contains(&"--description=imcodes-exec".to_string()));
                assert_eq!(
                    args.iter().any(|a| a.starts_with("--slice=")),
                    cfg.exec_properties.uses_slice()
                );
                assert_eq!(
                    args.iter().any(|a| a == "MemoryAccounting=yes"),
                    cfg.exec_properties.memory_accounting()
                );
            }
            let calls = mock.calls();
            assert_eq!(calls.len(), expected_calls, "{mode}: {calls:?}");
            assert!(calls
                .iter()
                .flatten()
                .all(|arg| !arg.starts_with("MemoryMax=")));
            for unit in calls
                .iter()
                .flatten()
                .filter_map(|arg| arg.strip_prefix("--unit="))
            {
                assert!(
                    !is_valid_exec_scope_unit_name(unit),
                    "probes must not count as live exec workloads"
                );
            }
            for _ in 0..100 {
                let cached = cached_exec_systemd_scope_config_with(
                    &cache,
                    &mock.bin,
                    Duration::from_secs(2),
                    || panic!("cached detection must not repeat discovery"),
                );
                assert_eq!(cached, cfg);
            }
            assert_eq!(mock.calls(), calls, "no per-exec probe subprocesses");
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn exec_scope_capability_cache_serializes_concurrent_initialization() {
        let mock = MockSystemdRun::new("modern");
        let cache = std::sync::OnceLock::new();
        let discoveries = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|threads| {
            for _ in 0..4 {
                threads.spawn(|| {
                    let cfg = cached_exec_systemd_scope_config_with(
                        &cache,
                        &mock.bin,
                        Duration::from_secs(2),
                        || {
                            discoveries.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            Some(SystemdTransientScopeConfig {
                                is_user: true,
                                expand_environment_no: true,
                                exec_properties: ExecScopeProperties::AccountingAndSlice,
                            })
                        },
                    )
                    .unwrap();
                    assert!(cfg.is_user);
                });
            }
        });
        assert_eq!(discoveries.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(mock.calls().len(), 1);
        assert!(mock.calls()[0].contains(&"--user".to_string()));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn exec_scope_probe_timeout_and_disabled_result_are_cached() {
        let mock = MockSystemdRun::new("timeout");
        let cache = std::sync::OnceLock::new();
        let start = std::time::Instant::now();
        assert!(cached_exec_systemd_scope_config_with(
            &cache,
            &mock.bin,
            Duration::from_millis(120),
            || Some(SystemdTransientScopeConfig {
                is_user: false,
                expand_environment_no: true,
                exec_properties: ExecScopeProperties::AccountingAndSlice,
            }),
        )
        .is_none());
        assert!(start.elapsed() < Duration::from_secs(2));
        assert_eq!(
            mock.calls().len(),
            1,
            "timeout must not start another fallback"
        );
        assert!(cached_exec_systemd_scope_config_with(
            &cache,
            &mock.bin,
            Duration::from_secs(1),
            || panic!("disabled is cached"),
        )
        .is_none());
        assert_eq!(mock.calls().len(), 1);

        let zero_cache = std::sync::OnceLock::new();
        assert!(cached_exec_systemd_scope_config_with(
            &zero_cache,
            &mock.bin,
            Duration::ZERO,
            || panic!("zero budget must not discover"),
        )
        .is_none());
        let absent_cache = std::sync::OnceLock::new();
        assert!(cached_exec_systemd_scope_config_with(
            &absent_cache,
            &mock.bin,
            Duration::from_secs(1),
            || None,
        )
        .is_none());
        assert_eq!(mock.calls().len(), 1);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn exec_memory_max_parser_only_accepts_confirmed_finite_values() {
        for finite in [
            "MemoryMax=80%\n",
            "MemoryMax=134217728\n",
            "0",
            "MemoryMax=100%",
        ] {
            assert!(systemd_memory_max_is_finite(finite.as_bytes()), "{finite}");
        }
        for unlimited in [
            "",
            "MemoryMax=",
            "infinity",
            "MemoryMax=infinity\n",
            "max",
            "-1",
            "18446744073709551615",
            "[not set]",
            "unknown property",
            "MemoryMax=101%",
            "MemoryCurrent=123",
        ] {
            assert!(
                !systemd_memory_max_is_finite(unlimited.as_bytes()),
                "{unlimited}"
            );
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn exec_slice_settings_only_account_and_lift_confirmed_legacy_caps() {
        for (mode, properties, clears, expected_calls) in [
            ("modern", ExecScopeProperties::AccountingAndSlice, false, 2),
            ("219", ExecScopeProperties::AccountingAndSlice, false, 2),
            (
                "old-percent",
                ExecScopeProperties::AccountingAndSlice,
                true,
                2,
            ),
            (
                "old-bytes",
                ExecScopeProperties::AccountingAndSlice,
                true,
                2,
            ),
            (
                "old-runtime",
                ExecScopeProperties::AccountingAndSlice,
                true,
                3,
            ),
            ("no-accounting", ExecScopeProperties::SliceOnly, false, 1),
            ("no-slice", ExecScopeProperties::AccountingOnly, false, 1),
            ("scope-only", ExecScopeProperties::ScopeOnly, false, 1),
            ("old-percent", ExecScopeProperties::ScopeOnly, true, 2),
        ] {
            let mock = MockSystemdRun::new(mode);
            let cfg = SystemdTransientScopeConfig {
                is_user: true,
                expand_environment_no: false,
                exec_properties: properties,
            };
            apply_exec_systemd_slice_limits_with(&cfg, &mock.bin, EXEC_SLICE_UPDATE_TIMEOUT);
            let calls = mock.calls();
            assert_eq!(calls.len(), expected_calls, "{mode}: {calls:?}");
            assert!(calls
                .iter()
                .all(|args| args.first().map(String::as_str) == Some("--user")));
            let assignments: Vec<_> = calls
                .iter()
                .flatten()
                .filter(|arg| arg.starts_with("MemoryMax="))
                .collect();
            assert_eq!(!assignments.is_empty(), clears, "{mode}");
            assert!(assignments
                .iter()
                .all(|arg| arg.as_str() == "MemoryMax=infinity"));
            if !properties.uses_slice() || !properties.memory_accounting() {
                assert!(calls
                    .iter()
                    .flatten()
                    .all(|arg| arg != "MemoryAccounting=yes"));
            }
            if clears {
                apply_exec_systemd_slice_limits_with(&cfg, &mock.bin, EXEC_SLICE_UPDATE_TIMEOUT);
                let repeated = mock.calls();
                assert!(
                    repeated[calls.len()..]
                        .iter()
                        .flatten()
                        .all(|arg| !arg.starts_with("MemoryMax=")),
                    "infinity is not a finite cap; retries do not rewrite it"
                );
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn exec_slice_cleanup_query_timeout_is_bounded_and_never_guesses_a_cap() {
        let mock = MockSystemdRun::new("show-timeout");
        let cfg = SystemdTransientScopeConfig {
            is_user: false,
            expand_environment_no: false,
            exec_properties: ExecScopeProperties::ScopeOnly,
        };
        let start = std::time::Instant::now();
        apply_exec_systemd_slice_limits_with(&cfg, &mock.bin, Duration::from_millis(100));
        assert!(start.elapsed() < Duration::from_secs(2));
        assert_eq!(mock.calls().len(), 1);
        assert!(mock
            .calls()
            .iter()
            .flatten()
            .all(|arg| !arg.starts_with("MemoryMax=")));
    }

    #[test]
    fn transient_scope_wrapper_adds_systemd_run_flags_and_preserves_none_fallback() {
        let orig_args = vec!["-c".to_string(), "echo ok".to_string()];
        assert_eq!(
            wrap_command_with_systemd_scope(None, "bash", &orig_args, &[]),
            ("bash".to_string(), orig_args.clone())
        );

        assert_eq!(
            wrap_command_with_systemd_scope(
                Some(&SystemdTransientScopeConfig {
                    is_user: false,
                    expand_environment_no: true,
                    exec_properties: ExecScopeProperties::AccountingAndSlice,
                }),
                "bash",
                &orig_args,
                &[],
            ),
            (
                trusted_systemd_run_path().to_string(),
                vec![
                    "--scope".to_string(),
                    "--quiet".to_string(),
                    "--collect".to_string(),
                    "--expand-environment=no".to_string(),
                    "--".to_string(),
                    "bash".to_string(),
                    "-c".to_string(),
                    "echo ok".to_string(),
                ],
            )
        );

        assert_eq!(
            wrap_command_with_systemd_scope(
                Some(&SystemdTransientScopeConfig {
                    is_user: true,
                    expand_environment_no: false,
                    exec_properties: ExecScopeProperties::AccountingAndSlice,
                }),
                "/bin/sh",
                &orig_args,
                &["--uid=1000".to_string(), "--gid=1000".to_string()],
            ),
            (
                trusted_systemd_run_path().to_string(),
                vec![
                    "--user".to_string(),
                    "--scope".to_string(),
                    "--quiet".to_string(),
                    "--collect".to_string(),
                    "--uid=1000".to_string(),
                    "--gid=1000".to_string(),
                    "--".to_string(),
                    "/bin/sh".to_string(),
                    "-c".to_string(),
                    "echo ok".to_string(),
                ],
            )
        );

        #[cfg(target_os = "linux")]
        {
            assert_eq!(
                init_systemd_transient_scope_with(
                    false,
                    Duration::from_millis(500),
                    |_| None,
                    |_, _, _| unreachable!(),
                ),
                None
            );
            assert_eq!(
                init_systemd_transient_scope_with(
                    true,
                    Duration::from_millis(500),
                    |_| unreachable!(),
                    |_, _, _| unreachable!(),
                ),
                None
            );
            // Modern systemd >= 254 accepts --expand-environment=no and preserves literals.
            assert_eq!(
                init_systemd_transient_scope_with(
                    false,
                    Duration::from_millis(500),
                    |_| Some(("edge-ctl.service".to_string(), true)),
                    |is_user, expand_no, _| {
                        assert!(is_user);
                        assert!(expand_no);
                        SystemdProbeOutcome::Matched
                    },
                ),
                Some(SystemdTransientScopeConfig {
                    is_user: true,
                    expand_environment_no: true,
                    exec_properties: ExecScopeProperties::AccountingAndSlice,
                })
            );
            // Older systemd (<254) rejects --expand-environment=no; falls back only if unflagged invocation preserves literals.
            assert_eq!(
                init_systemd_transient_scope_with(
                    false,
                    Duration::from_millis(500),
                    |_| Some(("edge-ctl.service".to_string(), false)),
                    |is_user, expand_no, _| {
                        assert!(!is_user);
                        if expand_no {
                            SystemdProbeOutcome::MismatchOrFailed
                        } else {
                            SystemdProbeOutcome::Matched
                        }
                    },
                ),
                Some(SystemdTransientScopeConfig {
                    is_user: false,
                    expand_environment_no: false,
                    exec_properties: ExecScopeProperties::AccountingAndSlice,
                })
            );
            // If neither --expand-environment=no nor fallback preserves literals safely, fall back to None.
            assert_eq!(
                init_systemd_transient_scope_with(
                    false,
                    Duration::from_millis(500),
                    |_| Some(("edge-ctl.service".to_string(), false)),
                    |_, _, _| SystemdProbeOutcome::MismatchOrFailed,
                ),
                None
            );
            // A hung probe MUST immediately fail closed with None without waiting on a second attempt.
            let mut calls = 0u8;
            assert_eq!(
                init_systemd_transient_scope_with(
                    false,
                    Duration::from_millis(500),
                    |_| Some(("edge-ctl.service".to_string(), false)),
                    |_, expand_no, _| {
                        calls += 1;
                        assert!(expand_no);
                        SystemdProbeOutcome::TimedOut
                    },
                ),
                None
            );
            assert_eq!(calls, 1);

            // Real hanging child test: bounded deadline kills child cleanly and returns TimedOut quickly.
            let mut slow = std::process::Command::new("/bin/sh");
            slow.args(["-c", "sleep 30"]);
            let started = std::time::Instant::now();
            assert_eq!(
                run_probe_command_with_timeout(&mut slow, Duration::from_millis(120), b""),
                SystemdProbeOutcome::TimedOut
            );
            assert!(started.elapsed() < Duration::from_secs(2));

            // Causal counterexample: hanging `systemctl show` discovery times out within the shared budget,
            // skips `systemd-run`, returns `None`, and causes exec/PTY wrapper to fall back directly.
            use std::os::unix::fs::PermissionsExt;
            let hang_dir = std::env::temp_dir().join(format!("imcodes_hang_ctl_{}", Uuid::new_v4()));
            fs::create_dir_all(&hang_dir).unwrap();
            let hang_ctl = hang_dir.join("mock-hanging-systemctl");
            fs::write(&hang_ctl, "#!/bin/sh\nsleep 30\n").unwrap();
            let mut perms = fs::metadata(&hang_ctl).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&hang_ctl, perms).unwrap();

            let hang_started = std::time::Instant::now();
            let scope_res = init_systemd_transient_scope_with(
                false,
                Duration::from_millis(150),
                |budget| {
                    current_systemd_main_pid_unit_with(
                        &hang_ctl,
                        Some(("edge-ctl.service".to_string(), true)),
                        true,
                        true,
                        false,
                        current_pid(),
                        budget,
                    )
                },
                |_, _, _| unreachable!("systemd-run must not run after systemctl timeout"),
            );
            assert_eq!(scope_res, None);
            assert!(hang_started.elapsed() < Duration::from_secs(2));
            assert_eq!(
                wrap_command_with_systemd_scope(scope_res.as_ref(), "/bin/sh", &orig_args, &[]),
                ("/bin/sh".to_string(), orig_args.clone())
            );
            let _ = fs::remove_dir_all(&hang_dir);
        }
    }

    #[test]
    fn self_rss_guard_evaluates_min_2gb_30pct_threshold_blip_reset_consecutive_and_failsafe() {
        let host_100mb = 100 * 1024 * 1024_u64;
        let expected_100mb_30pct = (host_100mb * 30) / 100;
        let host_2gb = 2 * 1024 * 1024 * 1024_u64;
        let expected_2gb_30pct = (host_2gb * 30) / 100;
        let host_10gb = 10 * 1024 * 1024 * 1024_u64;
        let host_157gb = 157 * 1024 * 1024 * 1024_u64;
        assert_eq!(compute_self_rss_limit_bytes(0), None);
        // Low-RAM host enforces strict 30% limit (no artificial floor above 30%).
        assert_eq!(compute_self_rss_limit_bytes(host_100mb), Some(expected_100mb_30pct));
        assert_eq!(compute_self_rss_limit_bytes(host_2gb), Some(expected_2gb_30pct));
        // Large hosts cap at 2 GiB even when 30% is larger.
        assert_eq!(compute_self_rss_limit_bytes(host_10gb), Some(SELF_RSS_MAX_CAP_BYTES));
        assert_eq!(compute_self_rss_limit_bytes(host_157gb), Some(SELF_RSS_MAX_CAP_BYTES));

        let mut low_guard = SelfRssGuardState::new();
        assert_eq!(
            low_guard.evaluate(Some(expected_100mb_30pct + 1), Some(host_100mb)),
            SelfRssCheckDecision::WarnBreach {
                consecutive: 1,
                rss_bytes: expected_100mb_30pct + 1,
                limit_bytes: expected_100mb_30pct,
            }
        );
        assert_eq!(
            low_guard.evaluate(Some(expected_100mb_30pct + 2), Some(host_100mb)),
            SelfRssCheckDecision::RestartRequired {
                consecutive: 2,
                rss_bytes: expected_100mb_30pct + 2,
                limit_bytes: expected_100mb_30pct,
            }
        );

        let expected_limit = SELF_RSS_MAX_CAP_BYTES;
        let mut guard = SelfRssGuardState::new();
        // Unavailable or zero metrics never trigger restart and reset prior streak.
        assert_eq!(guard.evaluate(None, Some(host_10gb)), SelfRssCheckDecision::Ok);
        assert_eq!(guard.evaluate(Some(expected_limit + 1), None), SelfRssCheckDecision::Ok);
        assert_eq!(guard.evaluate(Some(expected_limit + 1), Some(0)), SelfRssCheckDecision::Ok);

        // At or below limit stays Ok.
        assert_eq!(guard.evaluate(Some(expected_limit), Some(host_10gb)), SelfRssCheckDecision::Ok);
        assert_eq!(guard.consecutive_breaches(), 0);

        // Single spike over limit warns; drop below resets counter.
        assert_eq!(
            guard.evaluate(Some(expected_limit + 1024), Some(host_10gb)),
            SelfRssCheckDecision::WarnBreach {
                consecutive: 1,
                rss_bytes: expected_limit + 1024,
                limit_bytes: expected_limit,
            }
        );
        assert_eq!(guard.consecutive_breaches(), 1);
        assert_eq!(
            guard.evaluate(Some(expected_limit - 1024), Some(host_10gb)),
            SelfRssCheckDecision::Ok
        );
        assert_eq!(guard.consecutive_breaches(), 0);

        // Two consecutive breaches trigger RestartRequired.
        assert_eq!(
            guard.evaluate(Some(expected_limit + 4096), Some(host_10gb)),
            SelfRssCheckDecision::WarnBreach {
                consecutive: 1,
                rss_bytes: expected_limit + 4096,
                limit_bytes: expected_limit,
            }
        );
        assert_eq!(
            guard.evaluate(Some(expected_limit + 8192), Some(host_10gb)),
            SelfRssCheckDecision::RestartRequired {
                consecutive: 2,
                rss_bytes: expected_limit + 8192,
                limit_bytes: expected_limit,
            }
        );
    }

    #[test]
    fn self_rss_and_host_ram_parsers_and_live_host_probe() {
        assert_eq!(
            parse_proc_statm_resident_bytes("10000 2500 1000 10 0 200 0\n", 4096),
            Some(2500 * 4096)
        );
        assert_eq!(parse_proc_statm_resident_bytes("bad", 4096), None);
        assert_eq!(parse_proc_statm_resident_bytes("1 2 3", 0), None);

        assert_eq!(
            parse_proc_meminfo_total_bytes("MemTotal:       16384000 kB\nMemFree: 100 kB\n"),
            Some(16384000 * 1024)
        );
        assert_eq!(parse_proc_meminfo_total_bytes("MemFree: 100 kB\n"), None);
        assert_eq!(parse_proc_meminfo_total_bytes("MemTotal: 0 kB\n"), None);

        let rss = read_self_rss_bytes().expect("live self RSS readable on supported OS");
        let ram = read_host_total_ram_bytes().expect("live host total RAM readable on supported OS");
        assert!(rss > 0);
        assert!(ram > rss);
    }

    #[test]
    fn exec_scope_naming_validation_and_systemd_parsers() {
        assert_eq!(
            format_exec_scope_unit_name("corr-1"),
            "imcodes-exec-corr-1.scope"
        );
        let sanitized_a = format_exec_scope_unit_name("corr/with spaces?a");
        let sanitized_b = format_exec_scope_unit_name("corr/with spaces?b");
        assert!(is_valid_exec_scope_unit_name(&sanitized_a));
        assert!(is_valid_exec_scope_unit_name(&sanitized_b));
        assert_ne!(sanitized_a, sanitized_b);
        let long_a = format_exec_scope_unit_name(&format!("{}a", "x".repeat(120)));
        let long_b = format_exec_scope_unit_name(&format!("{}b", "x".repeat(120)));
        assert!(long_a.len() <= 128 && long_b.len() <= 128);
        assert!(is_valid_exec_scope_unit_name(&long_a));
        assert!(is_valid_exec_scope_unit_name(&long_b));
        assert_ne!(long_a, long_b);

        assert!(is_valid_exec_scope_unit_name("imcodes-exec-abc_123-xyz.scope"));
        assert!(!is_valid_exec_scope_unit_name("imcodes-exec-.scope"));
        assert!(!is_valid_exec_scope_unit_name("imcodes-exec-../evil.scope"));
        assert!(!is_valid_exec_scope_unit_name("imcodes-exec-a/b.scope"));
        assert!(!is_valid_exec_scope_unit_name("imcodes-edge.service"));
        assert!(!is_valid_exec_scope_unit_name("session-1.scope"));

        assert_eq!(
            exec_scope_extra_args("imcodes-exec-abc.scope", ExecScopeProperties::AccountingAndSlice),
            vec![
                "--unit=imcodes-exec-abc.scope",
                "--slice=imcodes-exec.slice",
                "--description=imcodes-exec",
                "-p",
                "MemoryAccounting=yes",
            ]
        );

        assert_eq!(
            parse_proc_meminfo_available_bytes("MemTotal: 1000 kB\nMemFree: 200 kB\nMemAvailable: 512000 kB\n"),
            Some(512000 * 1024)
        );
        assert_eq!(
            parse_proc_meminfo_available_bytes("MemTotal: 1000 kB\nMemFree: 200 kB\n"),
            Some(200 * 1024)
        );

        assert_eq!(parse_systemd_memory_current("1925120\n"), Some(1925120));
        assert_eq!(parse_systemd_memory_current("[not set]"), None);
        assert_eq!(parse_systemd_memory_current("infinity"), None);

        let listed = parse_systemctl_live_exec_scopes(
            "imcodes-exec-job1.scope loaded active running /bin/sh -c sleep 10\n\
             session-1.scope loaded active running Session 1\n\
             imcodes-exec-../bad.scope loaded active running evil\n",
        );
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].0, "imcodes-exec-job1.scope");
        assert_eq!(listed[0].1, "active");
        assert_eq!(listed[0].2, "/bin/sh -c sleep 10");

        let parsed_show = parse_systemctl_show_properties(
            "Id=imcodes-exec-job1.scope\nMainPID=4242\nMemoryCurrent=1048576\nActiveState=active\n\n\
             Id=imcodes-exec-job2.scope\nMainPID=0\nMemoryCurrent=[not set]\nActiveState=active\n",
        );
        assert_eq!(parsed_show.len(), 2);
        assert_eq!(parsed_show[0].get("MainPID").map(String::as_str), Some("4242"));
        assert_eq!(parsed_show[1].get("MemoryCurrent").map(String::as_str), Some("[not set]"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn systemd_219_main_pid_detection_works_without_invocation_id_or_value_flag() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("imcodes_sd219_ctl_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let log_path = dir.join("ctl.log");
        let ctl = dir.join("mock-systemctl-219");
        let self_pid = current_pid();
        let script = format!(
            "#!/bin/sh
printf '%s\\n' \"$*\" >> \"{log}\"
for a in \"$@\"; do
  if [ \"$a\" = \"--value\" ]; then
    echo \"systemctl: unrecognized option '--value'\" >&2
    exit 1
  fi
done
printf 'MainPID=%s\\n' \"{pid}\"
",
            log = log_path.display(),
            pid = self_pid,
        );
        fs::write(&ctl, script).unwrap();
        let mut perms = fs::metadata(&ctl).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&ctl, perms).unwrap();

        // CentOS 7 / systemd 219: no INVOCATION_ID, cgroup + WATCHDOG_USEC/NOTIFY_SOCKET present.
        assert_eq!(
            current_systemd_main_pid_unit_with(
                &ctl,
                Some(("edge-ctl.service".to_string(), false)),
                false,
                true,
                true,
                self_pid,
                Duration::from_millis(500),
            ),
            Some(("edge-ctl.service".to_string(), false))
        );
        // Without cgroup_unit, notify/watchdog alone falls back to edge-ctl.service.
        assert_eq!(
            current_systemd_main_pid_unit_with(
                &ctl,
                None,
                false,
                true,
                true,
                self_pid,
                Duration::from_millis(500),
            ),
            Some(("edge-ctl.service".to_string(), false))
        );
        // Non-MainPID sibling/child inside same unit must still return None.
        assert_eq!(
            current_systemd_main_pid_unit_with(
                &ctl,
                Some(("edge-ctl.service".to_string(), false)),
                false,
                true,
                true,
                self_pid + 99,
                Duration::from_millis(500),
            ),
            None
        );
        // Non-systemd invocation (no INVOCATION_ID, no cgroup, no notify/watchdog) returns None.
        assert_eq!(
            current_systemd_main_pid_unit_with(
                &ctl,
                None,
                false,
                false,
                true,
                self_pid,
                Duration::from_millis(500),
            ),
            None
        );

        let log_text = fs::read_to_string(&log_path).unwrap();
        assert!(log_text.contains("show -p MainPID edge-ctl.service"));
        assert!(!log_text.contains("--value"));

        // FragmentPath parser also handles systemd 219 `FragmentPath=<path>` output.
        assert_eq!(
            parse_systemctl_show_property(b"FragmentPath=/etc/systemd/system/edge-ctl.service\n", "FragmentPath"),
            "/etc/systemd/system/edge-ctl.service"
        );
        assert_eq!(
            parse_systemctl_show_property(b"FragmentPath=\n", "FragmentPath"),
            ""
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn macos_service_install_skips_self_bootout_when_running_as_target_service() {
        assert!(should_skip_macos_self_bootout(
            4164,
            Some("system/cc.imcodes.node = {\n\tpid = 4164\n}\n"),
        ));
        assert!(!should_skip_macos_self_bootout(
            4164,
            Some("system/cc.imcodes.node = {\n\tpid = 9999\n}\n"),
        ));
        assert!(!should_skip_macos_self_bootout(4164, None));
        assert!(!should_skip_macos_self_bootout(0, Some("pid = 0\n")));

        let main_plist = Path::new("/Library/LaunchDaemons/cc.imcodes.node.plist");
        let wd_plist = Path::new("/Library/LaunchDaemons/cc.imcodes.node.watchdog.plist");
        let calls = std::cell::RefCell::new(Vec::<Vec<String>>::new());
        install_macos_service_launchd_with(
            main_plist,
            wd_plist,
            true,
            true,
            4164,
            &|target| {
                if target == "system/cc.imcodes.node" {
                    Some("system/cc.imcodes.node = {\n\tpid = 4164\n}\n".to_string())
                } else {
                    None
                }
            },
            &|args| {
                calls
                    .borrow_mut()
                    .push(args.iter().map(|s| s.to_string()).collect());
            },
        );
        let calls = calls.into_inner();
        // Must NEVER bootout or kickstart -k the active self-managed main daemon, while reloading watchdog.
        assert!(!calls.iter().any(|c| c == &["bootout", "system/cc.imcodes.node"]));
        assert!(!calls
            .iter()
            .any(|c| c == &["kickstart", "-k", "system/cc.imcodes.node"]));
        assert_eq!(
            calls,
            vec![
                vec!["bootout", "system/cc.imcodes.node.watchdog"],
                vec![
                    "bootstrap",
                    "system",
                    "/Library/LaunchDaemons/cc.imcodes.node.watchdog.plist"
                ],
                vec!["kickstart", "-k", "system/cc.imcodes.node.watchdog"],
            ]
        );
    }

    #[test]
    fn macos_service_install_runs_full_reload_for_explicit_external_install() {
        let main_plist = Path::new("/Library/LaunchDaemons/cc.imcodes.node.plist");
        let wd_plist = Path::new("/Library/LaunchDaemons/cc.imcodes.node.watchdog.plist");
        let calls = std::cell::RefCell::new(Vec::<Vec<String>>::new());
        install_macos_service_launchd_with(
            main_plist,
            wd_plist,
            true,
            true,
            5123,
            &|_| Some("system/cc.imcodes.node = {\n\tpid = 4164\n}\n".to_string()),
            &|args| {
                calls
                    .borrow_mut()
                    .push(args.iter().map(|s| s.to_string()).collect());
            },
        );
        let calls = calls.into_inner();
        assert_eq!(
            calls,
            vec![
                vec!["bootout", "system/cc.imcodes.node"],
                vec![
                    "bootstrap",
                    "system",
                    "/Library/LaunchDaemons/cc.imcodes.node.plist"
                ],
                vec!["kickstart", "-k", "system/cc.imcodes.node"],
                vec!["bootout", "system/cc.imcodes.node.watchdog"],
                vec![
                    "bootstrap",
                    "system",
                    "/Library/LaunchDaemons/cc.imcodes.node.watchdog.plist"
                ],
                vec!["kickstart", "-k", "system/cc.imcodes.node.watchdog"],
            ]
        );
    }

    #[test]
    fn windows_stop_service_waits_for_delayed_exit_and_fails_on_timeout() {
        // 1. Missing or already stopped task -> Ok(false), zero /End calls or sleeps.
        let mut end_calls = 0usize;
        let mut sleeps = 0usize;
        assert!(!stop_windows_service_before_install_with(
            &mut || Ok(WindowsTaskQueryState::NotFound),
            &mut || {
                end_calls += 1;
                Ok(())
            },
            &mut || {
                sleeps += 1;
            },
            5,
        )
        .unwrap());
        assert_eq!(end_calls, 0);
        assert_eq!(sleeps, 0);

        assert!(!stop_windows_service_before_install_with(
            &mut || Ok(WindowsTaskQueryState::Stopped),
            &mut || {
                end_calls += 1;
                Ok(())
            },
            &mut || {
                sleeps += 1;
            },
            5,
        )
        .unwrap());
        assert_eq!(end_calls, 0);
        assert_eq!(sleeps, 0);

        // 2. Delayed stop: initial Running + 2 Running polls before Ready -> calls /End and sleeps twice -> Ok(true).
        let mut poll_step = 0usize;
        end_calls = 0;
        sleeps = 0;
        let stopped = stop_windows_service_before_install_with(
            &mut || {
                poll_step += 1;
                if poll_step <= 3 {
                    Ok(WindowsTaskQueryState::Running)
                } else {
                    Ok(WindowsTaskQueryState::Stopped)
                }
            },
            &mut || {
                end_calls += 1;
                Ok(())
            },
            &mut || {
                sleeps += 1;
            },
            5,
        )
        .unwrap();
        assert!(stopped);
        assert_eq!(end_calls, 1);
        assert_eq!(sleeps, 2);

        // 3. Stays Running past max_polls -> returns service_stop_timeout error.
        let err = stop_windows_service_before_install_with(
            &mut || Ok(WindowsTaskQueryState::Running),
            &mut || Ok(()),
            &mut || {},
            3,
        )
        .unwrap_err();
        assert_eq!(err, "service_stop_timeout");

        // 4. Query failures (Access denied / localized error) and poll failures abort instead of treating as NotFound/Stopped.
        let access_err = stop_windows_service_before_install_with(
            &mut || parse_windows_task_query_output("", "Access is denied.", false),
            &mut || Ok(()),
            &mut || {},
            3,
        )
        .unwrap_err();
        assert!(access_err.contains("windows_task_query_failed"));

        let mut poll_fail_step = 0usize;
        let poll_err = stop_windows_service_before_install_with(
            &mut || {
                poll_fail_step += 1;
                if poll_fail_step == 1 {
                    parse_windows_task_query_output("STATE=4\r\n", "", true)
                } else {
                    parse_windows_task_query_output("", "RPC server is unavailable", false)
                }
            },
            &mut || Ok(()),
            &mut || {},
            3,
        )
        .unwrap_err();
        assert!(poll_err.contains("windows_task_query_failed"));

        // Numeric TASK_STATE parsing (locale-independent, works on Chinese/English/any Windows).
        assert_eq!(
            parse_windows_task_query_output("STATE=4\r\n", "", true).unwrap(),
            WindowsTaskQueryState::Running
        );
        assert_eq!(
            parse_windows_task_query_output("STATE=2\r\n", "", true).unwrap(),
            WindowsTaskQueryState::Queued
        );
        assert_eq!(
            parse_windows_task_query_output("STATE=3\r\n", "", true).unwrap(),
            WindowsTaskQueryState::Stopped
        );
        assert_eq!(
            parse_windows_task_query_output("STATE=1\r\n", "", true).unwrap(),
            WindowsTaskQueryState::Stopped
        );
        assert_eq!(
            parse_windows_task_query_output("NOT_FOUND\r\n", "", true).unwrap(),
            WindowsTaskQueryState::NotFound
        );
        assert!(parse_windows_task_query_output("状态: 正在运行\r\n", "", true).is_err());
        assert!(parse_windows_task_query_output("", "ERROR: Access is denied.", false).is_err());

        // Stopping a Queued task calls /End and waits until Stopped.
        let mut q_stop_calls = 0usize;
        let mut q_end_calls = 0usize;
        assert!(stop_windows_service_before_install_with(
            &mut || {
                q_stop_calls += 1;
                if q_stop_calls <= 2 {
                    parse_windows_task_query_output("STATE=2\r\n", "", true)
                } else {
                    parse_windows_task_query_output("STATE=3\r\n", "", true)
                }
            },
            &mut || {
                q_end_calls += 1;
                Ok(())
            },
            &mut || {},
            4,
        )
        .unwrap());
        assert_eq!(q_end_calls, 1);

        // XML snapshot parsing distinguishes NOT_FOUND from COM/access errors and unexpected output.
        assert_eq!(
            parse_windows_task_xml_output("NOT_FOUND\r\n", "", true).unwrap(),
            None
        );
        assert_eq!(
            parse_windows_task_xml_output("XML=<Task version=\"1.2\"></Task>\r\n", "", true)
                .unwrap()
                .as_deref(),
            Some("<Task version=\"1.2\"></Task>")
        );
        assert!(parse_windows_task_xml_output("", "Access is denied.", false)
            .unwrap_err()
            .contains("windows_task_xml_query_failed"));
        assert_eq!(
            parse_windows_task_xml_output("", "", true).unwrap_err(),
            "windows_task_xml_unexpected_output"
        );

        // 5. install_windows_service_with aborts BEFORE /Create when XML snapshot fails.
        let xml_path = PathBuf::from("C:\\ProgramData\\IM.codes\\imcodes-edge-ctl.xml");
        let create_called_on_snap_err = std::cell::Cell::new(false);
        let rollback_called_on_snap_err = std::cell::Cell::new(false);
        let snap_err = install_windows_service_with(
            xml_path.clone(),
            true,
            &mut || parse_windows_task_xml_output("", "COM Access Denied", false),
            &mut || {
                create_called_on_snap_err.set(true);
                Ok(())
            },
            &mut || Ok(false),
            &mut || Ok(()),
            &mut || Ok(WindowsTaskQueryState::Running),
            &mut || {},
            &mut |_| {
                rollback_called_on_snap_err.set(true);
                Ok(())
            },
            2,
        )
        .unwrap_err();
        assert!(snap_err.contains("windows_task_xml_query_failed"));
        assert!(!create_called_on_snap_err.get());
        assert!(!rollback_called_on_snap_err.get());

        // 6. install_windows_service_with confirms actual start (STATE=4 only) and rolls back XML when /Run fails or start is unconfirmed.
        let rolled_back_run_fail = std::cell::Cell::new(false);
        let run_err = install_windows_service_with(
            xml_path.clone(),
            true,
            &mut || Ok(None),
            &mut || Ok(()),
            &mut || Ok(false),
            &mut || Err("schtasks_run_failed:exit status 1:Access denied".into()),
            &mut || Ok(WindowsTaskQueryState::Running),
            &mut || {},
            &mut |_| {
                rolled_back_run_fail.set(true);
                Ok(())
            },
            2,
        )
        .unwrap_err();
        assert!(run_err.contains("schtasks_run_failed"));
        assert!(rolled_back_run_fail.get());

        // Staying Queued (STATE=2) past start_confirm_polls MUST NOT be treated as started — must time out and roll back XML.
        let rolled_back_queued_timeout = std::cell::Cell::new(false);
        let queued_timeout_err = install_windows_service_with(
            xml_path.clone(),
            true,
            &mut || Ok(Some("<Task>old</Task>".to_string())),
            &mut || Ok(()),
            &mut || Ok(false),
            &mut || Ok(()),
            &mut || parse_windows_task_query_output("STATE=2\r\n", "", true),
            &mut || {},
            &mut |prev| {
                assert_eq!(prev, Some("<Task>old</Task>"));
                rolled_back_queued_timeout.set(true);
                Ok(())
            },
            3,
        )
        .unwrap_err();
        assert_eq!(queued_timeout_err, "schtasks_start_unconfirmed");
        assert!(rolled_back_queued_timeout.get());

        // Queued (STATE=2) -> Running (STATE=4) succeeds without rollback.
        let mut q_to_run_step = 0usize;
        let rolled_back_q_to_run = std::cell::Cell::new(false);
        let q_to_run_xml = install_windows_service_with(
            xml_path.clone(),
            true,
            &mut || Ok(Some("<Task>old</Task>".to_string())),
            &mut || Ok(()),
            &mut || Ok(false),
            &mut || Ok(()),
            &mut || {
                q_to_run_step += 1;
                if q_to_run_step < 3 {
                    parse_windows_task_query_output("STATE=2\r\n", "", true)
                } else {
                    parse_windows_task_query_output("STATE=4\r\n", "", true)
                }
            },
            &mut || {},
            &mut |_| {
                rolled_back_q_to_run.set(true);
                Ok(())
            },
            4,
        )
        .unwrap();
        assert_eq!(q_to_run_xml, xml_path);
        assert!(!rolled_back_q_to_run.get());

        let rolled_back_unconfirmed = std::cell::Cell::new(false);
        let unconfirmed_err = install_windows_service_with(
            xml_path.clone(),
            true,
            &mut || Ok(None),
            &mut || Ok(()),
            &mut || Ok(false),
            &mut || Ok(()),
            &mut || Ok(WindowsTaskQueryState::Stopped),
            &mut || {},
            &mut |_| {
                rolled_back_unconfirmed.set(true);
                Ok(())
            },
            2,
        )
        .unwrap_err();
        assert_eq!(unconfirmed_err, "schtasks_start_unconfirmed");
        assert!(rolled_back_unconfirmed.get());

        let mut start_polls = 0usize;
        let rolled_back_ok = std::cell::Cell::new(false);
        let ok_xml = install_windows_service_with(
            xml_path.clone(),
            true,
            &mut || Ok(None),
            &mut || Ok(()),
            &mut || Ok(false),
            &mut || Ok(()),
            &mut || {
                start_polls += 1;
                if start_polls < 2 {
                    Ok(WindowsTaskQueryState::Stopped)
                } else {
                    Ok(WindowsTaskQueryState::Running)
                }
            },
            &mut || {},
            &mut |_| {
                rolled_back_ok.set(true);
                Ok(())
            },
            3,
        )
        .unwrap();
        assert_eq!(ok_xml, xml_path);
        assert!(!rolled_back_ok.get());

        // 7. rollback_windows_task_xml_with preserves .prev.xml on restore failure and surfaces rollback_failed.
        let rb_dir = std::env::temp_dir().join(format!("imcodes_xml_rb_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&rb_dir).unwrap();
        let rb_restore_err = rollback_windows_task_xml_with(
            &rb_dir,
            Some("<Task>precious-old</Task>"),
            &mut |prev_path| {
                assert!(prev_path.exists());
                Err("Access is denied.".to_string())
            },
            &mut || unreachable!("must not delete existing task"),
        )
        .unwrap_err();
        assert!(rb_restore_err.contains("schtasks_restore_failed"));
        assert!(rb_restore_err.contains("snapshot preserved at"));
        let prev_file = rb_dir.join(format!("{SERVICE_WINDOWS_TASK}.prev.xml"));
        assert!(prev_file.exists());

        // Successful restore cleans up .prev.xml; missing prev_task_xml checks /Delete result.
        rollback_windows_task_xml_with(
            &rb_dir,
            Some("<Task>precious-old</Task>"),
            &mut |_| Ok(()),
            &mut || unreachable!(),
        )
        .unwrap();
        assert!(!prev_file.exists());
        let del_err = rollback_windows_task_xml_with(
            &rb_dir,
            None,
            &mut |_| unreachable!(),
            &mut || Err("schtasks_delete_failed:exit status 1".into()),
        )
        .unwrap_err();
        assert!(del_err.contains("schtasks_delete_failed"));
        let _ = fs::remove_dir_all(&rb_dir);

        // 8. restore_windows_service_with checks /Run and requires STATE=4 (Running), propagating failure.
        assert!(restore_windows_service_with(
            &mut || Err("schtasks_run_failed:Access denied".into()),
            &mut || Ok(WindowsTaskQueryState::Running),
            &mut || {},
            2,
        )
        .unwrap_err()
        .contains("schtasks_run_failed"));
        assert_eq!(
            restore_windows_service_with(
                &mut || Ok(()),
                &mut || Ok(WindowsTaskQueryState::Queued),
                &mut || {},
                2,
            )
            .unwrap_err(),
            "schtasks_restore_start_unconfirmed"
        );
        let mut r_polls = 0usize;
        restore_windows_service_with(
            &mut || Ok(()),
            &mut || {
                r_polls += 1;
                if r_polls == 1 {
                    Ok(WindowsTaskQueryState::Queued)
                } else {
                    Ok(WindowsTaskQueryState::Running)
                }
            },
            &mut || {},
            3,
        )
        .unwrap();
    }

    #[test]
    fn parses_systemd_run_working_directory_capability_from_help() {
        let systemd_219_help = "\
systemd-run [OPTIONS...] COMMAND [ARGS...]

Run the specified command in a transient scope or service.

  -h --help               Show this help
     --version            Show package version
     --user               Run as user unit
     --system             Run as system unit
     --scope              Run this as scope rather than service
     --unit=UNIT          Run under the specified unit name
     --description=TEXT   Description for unit
     --slice=SLICE        Run in the specified slice
  -r --remain-after-exit  Leave service around until explicitly stopped
     --send-sighup        Send SIGHUP when terminating
     --service-type=TYPE  Service type
     --uid=USER           Run as system user
     --gid=GROUP          Run as system group
     --nice=NICE          Nice level
     --setenv=NAME=VALUE  Set environment
  -p --property=NAME=VALUE
                          Set unit property
     --quiet              Suppress information messages during parsing
     --pty                Run command on a pseudo-terminal
";
        assert!(!parse_systemd_run_supports_working_directory(
            systemd_219_help
        ));
        assert!(!parse_systemd_run_supports_working_directory(""));
        assert!(!parse_systemd_run_supports_working_directory(
            "  --working-directory-custom=PATH\n"
        ));

        let systemd_255_help = "\
systemd-run [OPTIONS...] COMMAND [ARGS...]

  -h --help                     Show this help
     --working-directory=PATH   Set working directory
     --uid=USER                 Run as system user
";
        assert!(parse_systemd_run_supports_working_directory(
            systemd_255_help
        ));
        assert!(parse_systemd_run_supports_working_directory(
            "     --working-directory   Set working directory\n"
        ));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn probes_and_caches_systemd_run_working_directory_with_fail_closed_fallbacks() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("imcodes_sd_wd_probe_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let write_script = |name: &str, body: &str| -> PathBuf {
            let p = dir.join(name);
            fs::write(
                &p,
                format!("#!/bin/sh\nif [ \"$1\" = \"--warmup\" ]; then exit 0; fi\n{body}\n"),
            )
            .unwrap();
            let mut perms = fs::metadata(&p).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&p, perms).unwrap();
            for _ in 0..10 {
                match std::process::Command::new(&p).arg("--warmup").status() {
                    Ok(st) if st.success() => break,
                    _ => std::thread::sleep(Duration::from_millis(5)),
                }
            }
            p
        };

        // 1. 219-style --help -> false, cached across repeated calls (no per-exec subprocess).
        let log_219 = dir.join("calls_219.log");
        let bin_219 = write_script(
            "sd_219",
            &format!(
                "echo \"$*\" >> '{}'\nprintf '%s\\n' '--uid=USER' '--gid=GROUP'\n",
                log_219.display()
            ),
        );
        let cache_219 = std::sync::OnceLock::new();
        for _ in 0..25 {
            assert!(!cached_systemd_run_supports_working_directory_with(
                &cache_219,
                &bin_219,
                Duration::from_secs(2),
            ));
        }
        assert_eq!(fs::read_to_string(&log_219).unwrap().lines().count(), 1);
        assert_eq!(fs::read_to_string(&log_219).unwrap().trim(), "--help");

        // 2. 2xx-style --help -> true, cached across repeated calls.
        let log_2xx = dir.join("calls_2xx.log");
        let bin_2xx = write_script(
            "sd_2xx",
            &format!(
                "echo \"$*\" >> '{}'\nprintf '%s\\n' '  --working-directory=PATH  Set cwd'\n",
                log_2xx.display()
            ),
        );
        let cache_2xx = std::sync::OnceLock::new();
        for _ in 0..25 {
            assert!(cached_systemd_run_supports_working_directory_with(
                &cache_2xx,
                &bin_2xx,
                Duration::from_secs(2),
            ));
        }
        assert_eq!(fs::read_to_string(&log_2xx).unwrap().lines().count(), 1);

        // 3. Non-zero exit / timeout / missing binary -> safe fallback false.
        let bin_fail = write_script("sd_fail", "printf '%s\\n' '--working-directory=PATH'; exit 1");
        assert!(!probe_systemd_run_supports_working_directory_with(
            &bin_fail,
            Duration::from_secs(2),
        ));

        let bin_slow = write_script("sd_slow", "sleep 2");
        assert!(!probe_systemd_run_supports_working_directory_with(
            &bin_slow,
            Duration::from_millis(80),
        ));

        assert!(!probe_systemd_run_supports_working_directory_with(
            &dir.join("missing_systemd_run"),
            Duration::from_secs(2),
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn shared_unix_scope_helper_handles_old_and_modern_systemd_and_executes_special_cwd() {
        let user = crate::user_context::UnixTargetUser {
            username: "op".to_string(),
            uid: 1000,
            gid: 1000,
            supplementary_gids: vec![1000],
            home_dir: "/home/op".to_string(),
            login_shell: "/bin/sh".to_string(),
        };
        let sys_scope = SystemdTransientScopeConfig {
            is_user: false,
            expand_environment_no: false,
            exec_properties: ExecScopeProperties::AccountingAndSlice,
        };
        let user_scope = SystemdTransientScopeConfig {
            is_user: true,
            expand_environment_no: true,
            exec_properties: ExecScopeProperties::AccountingAndSlice,
        };

        // Modern systemd (>= 227): emits --working-directory and no wrapper_cwd.
        let modern = prepare_unix_systemd_scope_with_cwd_support(
            Some(&user),
            Some("/work dir"),
            Some(&sys_scope),
            true,
        );
        assert!(modern.delegate_priv_drop);
        assert_eq!(
            modern.extra_scope_args,
            vec!["--uid=op", "--gid=1000", "--working-directory=/work dir"]
        );
        assert_eq!(modern.wrapper_cwd, None);

        // Old systemd (219): omits --working-directory, delegates cwd to wrapper_cwd.
        let old = prepare_unix_systemd_scope_with_cwd_support(
            Some(&user),
            Some("/work dir"),
            Some(&sys_scope),
            false,
        );
        assert!(old.delegate_priv_drop);
        assert_eq!(old.extra_scope_args, vec!["--uid=op", "--gid=1000"]);
        assert_eq!(old.wrapper_cwd.as_deref(), Some("/work dir"));

        // --user / scope=None / target_user=None / resolved_cwd=None boundaries.
        assert!(!prepare_unix_systemd_scope_with_cwd_support(
            Some(&user),
            Some("/work dir"),
            Some(&user_scope),
            false,
        )
        .delegate_priv_drop);
        assert!(!prepare_unix_systemd_scope_with_cwd_support(
            Some(&user),
            Some("/work dir"),
            None,
            false,
        )
        .delegate_priv_drop);
        assert!(!prepare_unix_systemd_scope_with_cwd_support(
            None,
            Some("/work dir"),
            Some(&sys_scope),
            false,
        )
        .delegate_priv_drop);
        let no_cwd = prepare_unix_systemd_scope_with_cwd_support(
            Some(&user),
            None,
            Some(&sys_scope),
            false,
        );
        assert!(no_cwd.delegate_priv_drop);
        assert_eq!(no_cwd.extra_scope_args, vec!["--uid=op", "--gid=1000"]);
        assert_eq!(no_cwd.wrapper_cwd, None);

        // Executed /bin/sh wrapper test: spaces, single/double quotes, $VAR, leading `-`, unicode.
        let base_dir = std::env::temp_dir().join(format!("imcodes_cwd_wrap_{}", Uuid::new_v4()));
        let tricky_dir = base_dir.join("-lead 'single' \"double\" $UNEXPANDED 中文");
        fs::create_dir_all(&tricky_dir).unwrap();
        let tricky_str = tricky_dir.to_str().unwrap();

        let (sh_prog, sh_args) = wrap_unix_command_with_cwd(
            "/bin/sh",
            &[
                "-c".to_string(),
                "pwd -P && printf '%s' \"$1\"".to_string(),
                "inner".to_string(),
                "-arg $KEEP".to_string(),
            ],
            tricky_str,
        );
        assert_eq!(sh_prog, crate::user_context::trusted_unix_shell_path("sh"));
        assert_eq!(
            &sh_args[..4],
            ["-c", UNIX_CWD_WRAPPER_SCRIPT, "sh", tricky_str]
        );

        let out = std::process::Command::new(&sh_prog)
            .args(&sh_args)
            .env("UNEXPANDED", "MUTATED")
            .env("KEEP", "MUTATED")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "status={:?}, stderr={}",
            out.status,
            String::from_utf8_lossy(&out.stderr)
        );
        let canonical = fs::canonicalize(&tricky_dir).unwrap();
        let expected_stdout = format!("{}\n-arg $KEEP", canonical.to_string_lossy());
        assert_eq!(String::from_utf8_lossy(&out.stdout), expected_stdout);

        // Invalid/inaccessible directory fails closed (exit 125) and never runs inner command.
        let missing_dir = base_dir.join("does-not-exist");
        let sentinel = base_dir.join("must-not-run");
        let (bad_prog, bad_args) = wrap_unix_command_with_cwd(
            "/bin/sh",
            &[
                "-c".to_string(),
                format!("touch '{}'", sentinel.display()),
            ],
            missing_dir.to_str().unwrap(),
        );
        let bad_out = std::process::Command::new(&bad_prog)
            .args(&bad_args)
            .output()
            .unwrap();
        assert!(!bad_out.status.success());
        assert_eq!(bad_out.status.code(), Some(125));
        assert!(!sentinel.exists(), "inner command must never execute when cd fails");

        let _ = fs::remove_dir_all(&base_dir);
    }
}
