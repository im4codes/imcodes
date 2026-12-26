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
StartLimitIntervalSec=0\n\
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
pub const ENV_SKIP_KEEPALIVE_RECONCILE: &str = "IMCODES_EDGE_SKIP_KEEPALIVE_RECONCILE";

pub fn is_upgrade_probe_process() -> bool {
    std::env::var_os(ENV_UPGRADE_PROBE).is_some_and(|v| v == "1")
}

pub fn should_skip_keepalive_reconcile(
    upgrade_probe_env: Option<&str>,
    skip_reconcile_env: Option<&str>,
) -> bool {
    upgrade_probe_env == Some("1") || skip_reconcile_env == Some("1")
}

fn is_keepalive_reconcile_disabled_by_env() -> bool {
    should_skip_keepalive_reconcile(
        std::env::var(ENV_UPGRADE_PROBE).ok().as_deref(),
        std::env::var(ENV_SKIP_KEEPALIVE_RECONCILE).ok().as_deref(),
    )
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
  <key>ThrottleInterval</key>\n\
  <integer>5</integer>\n\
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
    <StartWhenAvailable>true</StartWhenAvailable>\r\n\
    <AllowStartOnDemand>true</AllowStartOnDemand>\r\n\
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\r\n\
    <RestartOnFailure>\r\n\
      <Interval>PT1M</Interval>\r\n\
      <Count>255</Count>\r\n\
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
    if is_keepalive_reconcile_paused_for_upgrade(state_dir) {
        return Ok(MacosWatchdogResult {
            healthy: true,
            restarted: false,
            reason: WatchdogHealthReason::Healthy,
        });
    }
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

// ── Startup / upgrade automatic keepalive backfill ───────────────────────────

#[allow(dead_code)]
pub const LINUX_USER_CRONTAB_WATCHDOG_MARKER: &str = "# imcodes-edge-keepalive";

#[allow(dead_code)]
const LINUX_SERVICE_KEEPALIVE_DEFAULTS: &[(&str, &str)] = &[
    ("Restart", "Restart=always"),
    ("RestartSec", "RestartSec=5"),
    ("WatchdogSec", "WatchdogSec=180"),
    ("OOMPolicy", "OOMPolicy=continue"),
];

/// Patches an edge-owned Linux systemd unit so crash bursts, clean exits, and OOM events
/// never leave the node permanently stopped:
/// - `[Unit]`: ensures a single `StartLimitIntervalSec=0` (deduplicating `StartLimitInterval[Sec]=`).
/// - `[Service]`: ensures single `Restart=always`, `RestartSec=5`, `WatchdogSec=180`,
///   and `OOMPolicy=continue`, preserving `ExecStart` and all operator-customized directives.
///
/// Returns `None` if the unit is not edge-owned, lacks `[Service]`, or is already compliant.
#[allow(dead_code)]
pub fn patch_linux_systemd_unit_keepalive(unit_content: &str) -> Option<String> {
    if !is_edge_owned_systemd_unit(unit_content) {
        return None;
    }
    let normalized = unit_content.replace("\r\n", "\n");
    let mut lines: Vec<String> = normalized.lines().map(|l| l.to_string()).collect();
    let mut section = String::new();
    let mut unit_seen = false;
    let mut unit_end_idx: Option<usize> = None;
    let mut service_seen = false;
    let mut service_end_idx: Option<usize> = None;

    let mut start_limit_indices: Vec<(usize, bool)> = Vec::new();
    let mut service_key_indices: [Vec<(usize, bool)>; 4] = Default::default();

    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            if section.eq_ignore_ascii_case("[Unit]") && unit_end_idx.is_none() {
                unit_end_idx = Some(idx);
            } else if section.eq_ignore_ascii_case("[Service]") && service_end_idx.is_none() {
                service_end_idx = Some(idx);
            }
            section = trimmed.to_string();
            if section.eq_ignore_ascii_case("[Unit]") {
                unit_seen = true;
            } else if section.eq_ignore_ascii_case("[Service]") {
                service_seen = true;
            }
            continue;
        }
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
            continue;
        }
        let Some((key, val)) = trimmed.split_once('=') else {
            continue;
        };
        let k = key.trim();
        let v = val.trim();
        if section.eq_ignore_ascii_case("[Unit]") {
            if k.eq_ignore_ascii_case("StartLimitIntervalSec")
                || k.eq_ignore_ascii_case("StartLimitInterval")
            {
                let is_canonical = k == "StartLimitIntervalSec" && v == "0";
                start_limit_indices.push((idx, is_canonical));
            }
        } else if section.eq_ignore_ascii_case("[Service]") {
            for (slot, (directive_key, canonical_line)) in
                LINUX_SERVICE_KEEPALIVE_DEFAULTS.iter().enumerate()
            {
                if k.eq_ignore_ascii_case(directive_key) {
                    let canonical_val = canonical_line.split_once('=').map(|x| x.1).unwrap_or("");
                    let is_canonical = k == *directive_key && v == canonical_val;
                    service_key_indices[slot].push((idx, is_canonical));
                }
            }
        }
    }
    if section.eq_ignore_ascii_case("[Unit]") && unit_end_idx.is_none() {
        unit_end_idx = Some(lines.len());
    } else if section.eq_ignore_ascii_case("[Service]") && service_end_idx.is_none() {
        service_end_idx = Some(lines.len());
    }

    if !service_seen {
        return None;
    }

    let mut remove_indices = std::collections::BTreeSet::new();
    let mut unit_insertions: Vec<String> = Vec::new();
    let mut service_insertions: Vec<String> = Vec::new();
    let mut changed = false;

    if start_limit_indices.is_empty() {
        unit_insertions.push("StartLimitIntervalSec=0".to_string());
        changed = true;
    } else {
        let keep_idx = start_limit_indices.last().unwrap().0;
        let keep_canonical = start_limit_indices.last().unwrap().1;
        if start_limit_indices.len() > 1 {
            for &(idx, _) in &start_limit_indices[..start_limit_indices.len() - 1] {
                remove_indices.insert(idx);
            }
            changed = true;
        }
        if !keep_canonical {
            lines[keep_idx] = "StartLimitIntervalSec=0".to_string();
            changed = true;
        }
    }

    for (slot, (_, canonical_line)) in LINUX_SERVICE_KEEPALIVE_DEFAULTS.iter().enumerate() {
        let hits = &service_key_indices[slot];
        if hits.is_empty() {
            service_insertions.push((*canonical_line).to_string());
            changed = true;
        } else {
            let &(keep_idx, keep_canonical) = hits.last().unwrap();
            if hits.len() > 1 {
                for &(idx, _) in &hits[..hits.len() - 1] {
                    remove_indices.insert(idx);
                }
                changed = true;
            }
            if !keep_canonical {
                lines[keep_idx] = (*canonical_line).to_string();
                changed = true;
            }
        }
    }

    if !unit_seen {
        changed = true;
    }

    if !changed {
        return None;
    }

    // Apply removals and insertions in descending index order so earlier indices stay valid.
    enum PendingEdit {
        Remove(usize),
        Insert(usize, Vec<String>),
    }
    let mut edits: Vec<PendingEdit> = remove_indices.into_iter().map(PendingEdit::Remove).collect();
    if !service_insertions.is_empty() {
        let mut back = service_end_idx.unwrap_or(lines.len());
        while back > 0 && lines[back - 1].trim().is_empty() {
            back -= 1;
        }
        edits.push(PendingEdit::Insert(back, service_insertions));
    }
    if unit_seen && !unit_insertions.is_empty() {
        let mut back = unit_end_idx.unwrap_or(lines.len());
        while back > 0 && lines[back - 1].trim().is_empty() {
            back -= 1;
        }
        edits.push(PendingEdit::Insert(back, unit_insertions));
    }
    edits.sort_by_key(|e| match e {
        PendingEdit::Remove(i) => (*i, 1u8),
        PendingEdit::Insert(i, _) => (*i, 0u8),
    });
    for edit in edits.into_iter().rev() {
        match edit {
            PendingEdit::Remove(idx) => {
                lines.remove(idx);
            }
            PendingEdit::Insert(idx, items) => {
                lines.splice(idx..idx, items);
            }
        }
    }
    if !unit_seen {
        lines.splice(
            0..0,
            [
                "[Unit]".to_string(),
                "StartLimitIntervalSec=0".to_string(),
                String::new(),
            ],
        );
    }

    let mut out = lines.join("\n");
    if !out.ends_with('\n') {
        out.push('\n');
    }
    Some(out)
}

pub const KEEPALIVE_UPGRADE_PAUSE_FILE: &str = "keepalive-upgrade-pause";
pub const KEEPALIVE_WATCHDOG_RELOAD_PENDING_FILE: &str = "keepalive-watchdog-reload-pending";
pub const WINDOWS_UPGRADE_TRANSACTION_FILE: &str = "upgrade-in-progress.json";
const KEEPALIVE_UPGRADE_PAUSE_MAX_AGE_MS: u64 = 15 * 60 * 1000;
const KEEPALIVE_UPGRADE_MARKER_MAX_AGE_MS: u64 = KEEPALIVE_UPGRADE_PAUSE_MAX_AGE_MS;
const KEEPALIVE_DEFERRED_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_secs(2);
// 480 * 2s = 16 minutes > 15m max pause TTL (KEEPALIVE_UPGRADE_MARKER_MAX_AGE_MS).
const KEEPALIVE_DEFERRED_MAX_POLLS: usize = 480;

/// Waits boundedly for an active upgrade pause marker to clear before running startup backfill.
/// Returns `true` if safe to reconcile now, `false` if skipped due to shutdown or timeout.
#[allow(dead_code)]
fn wait_for_keepalive_pause_clear_with(
    is_paused: &dyn Fn() -> bool,
    is_shutdown: &dyn Fn() -> bool,
    sleep: &dyn Fn(),
    max_polls: usize,
) -> bool {
    for _ in 0..=max_polls {
        if is_shutdown() {
            return false;
        }
        if !is_paused() {
            return true;
        }
        sleep();
    }
    false
}

/// Runs startup keepalive backfill, deferring cleanly while an upgrade transaction holds the
/// pause marker so upgraded nodes automatically backfill once the upgrade finishes without
/// needing an extra restart.
#[allow(dead_code)]
pub fn reconcile_service_keepalive_on_startup_after_upgrade(
    cfg: &EdgeConfig,
    current_exe: &Path,
    shutdown_rx: tokio::sync::watch::Receiver<bool>,
) {
    if is_keepalive_reconcile_disabled_by_env() {
        return;
    }
    if !wait_for_keepalive_pause_clear_with(
        &|| is_keepalive_reconcile_paused_for_upgrade(&cfg.state_dir),
        &|| *shutdown_rx.borrow(),
        &|| std::thread::sleep(KEEPALIVE_DEFERRED_POLL_INTERVAL),
        KEEPALIVE_DEFERRED_MAX_POLLS,
    ) {
        return;
    }
    reconcile_service_keepalive_on_startup(cfg, current_exe);
}

#[allow(dead_code)]
fn is_keepalive_upgrade_pause_active(
    content: &str,
    age_ms: u64,
    pid_alive: impl FnOnce(u32) -> bool,
) -> bool {
    if age_ms >= KEEPALIVE_UPGRADE_PAUSE_MAX_AGE_MS {
        return false;
    }
    if let Some(pid) = content.trim().parse::<u32>().ok().filter(|&p| p > 0) {
        return pid_alive(pid);
    }
    true
}

#[allow(dead_code)]
fn is_regular_file_younger_than(path: &Path, max_age_ms: u64) -> Option<(String, u64)> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let age_ms = meta
        .modified()
        .ok()
        .and_then(|t| std::time::SystemTime::now().duration_since(t).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if age_ms >= max_age_ms {
        return None;
    }
    let content = fs::read_to_string(path).unwrap_or_default();
    Some((content, age_ms))
}

#[allow(dead_code)]
fn has_active_legacy_macos_upgrader_plist(state_dir: &Path, max_age_ms: u64) -> bool {
    let prefix = format!("{SERVICE_MACOS_LABEL}.upgrader.");
    let Ok(entries) = fs::read_dir(state_dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with(&prefix)
            && name_str.ends_with(".plist")
            && is_regular_file_younger_than(&entry.path(), max_age_ms).is_some()
        {
            return true;
        }
    }
    false
}

#[allow(dead_code)]
fn has_active_macos_upgrader_label(launchctl_list_out: &str, main_label: &str) -> bool {
    let prefix = format!("{main_label}.upgrader.");
    launchctl_list_out.lines().any(|line| {
        let mut parts = line.split_whitespace();
        let Some(pid_col) = parts.next() else {
            return false;
        };
        let Some(_status_col) = parts.next() else {
            return false;
        };
        let Some(label_col) = parts.next() else {
            return false;
        };
        let is_running = pid_col.parse::<u32>().is_ok_and(|pid| pid > 0);
        is_running && label_col.starts_with(&prefix)
    })
}

#[allow(dead_code)]
pub fn is_keepalive_reconcile_paused_for_upgrade(state_dir: &Path) -> bool {
    // 1. New explicit pause marker written by upgraded Rust/TS helpers.
    let path = state_dir.join(KEEPALIVE_UPGRADE_PAUSE_FILE);
    if let Some((content, age_ms)) =
        is_regular_file_younger_than(&path, KEEPALIVE_UPGRADE_PAUSE_MAX_AGE_MS)
    {
        let active = is_keepalive_upgrade_pause_active(&content, age_ms, |pid| {
            #[cfg(unix)]
            {
                unix_process_exists(pid)
            }
            #[cfg(not(unix))]
            {
                let _ = pid;
                true
            }
        });
        if active {
            return true;
        }
    }
    // 2. Existing deployed Windows TS/v2 upgrade transaction marker (may carry UTF-8 BOM).
    let win_marker = state_dir.join(WINDOWS_UPGRADE_TRANSACTION_FILE);
    if let Some((raw, _)) =
        is_regular_file_younger_than(&win_marker, KEEPALIVE_UPGRADE_MARKER_MAX_AGE_MS)
    {
        let clean = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
        if serde_json::from_str::<serde_json::Value>(clean).is_ok() {
            return true;
        }
    }
    // 3. Existing deployed upgrade result file while in_progress or rollback_started.
    let result_path = state_dir.join(crate::config::CONTROLLED_NODE_UPGRADE_RESULT_FILE);
    if let Some((raw, _)) =
        is_regular_file_younger_than(&result_path, KEEPALIVE_UPGRADE_PAUSE_MAX_AGE_MS)
    {
        let clean = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(clean) {
            if matches!(
                val.get("status").and_then(|v| v.as_str()),
                Some("in_progress" | "rollback_started")
            ) {
                return true;
            }
        }
    }
    // 4. Existing deployed macOS launchd upgrader helper plist (written before helper starts,
    // removed in imcodes_cleanup) or active launchd job.
    if has_active_legacy_macos_upgrader_plist(state_dir, KEEPALIVE_UPGRADE_MARKER_MAX_AGE_MS) {
        return true;
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("/bin/launchctl")
            .arg("list")
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output()
        {
            if out.status.success()
                && has_active_macos_upgrader_label(
                    &String::from_utf8_lossy(&out.stdout),
                    SERVICE_MACOS_LABEL,
                )
            {
                return true;
            }
        }
    }
    false
}

/// Returns true only when `crontab -l` stderr indicates the user simply has no crontab yet.
#[allow(dead_code)]
fn is_missing_crontab_error(stderr: &str) -> bool {
    stderr.to_ascii_lowercase().contains("no crontab for")
}

/// Idempotently adds or refreshes a marked user crontab entry that recovers a stopped
/// `user@<uid>.service` manager when the user bus is unavailable (best-effort within existing
/// authorization), checks the unit is still enabled/runnable on EVERY tick, and revives ONLY
/// a `failed` user-level systemd unit without overriding intentional `inactive` stops.
#[allow(dead_code)]
pub fn merge_linux_user_crontab_watchdog(
    existing: &str,
    uid: u32,
    unit_name: &str,
) -> Option<String> {
    let env_prefix =
        format!("XDG_RUNTIME_DIR=/run/user/{uid} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{uid}/bus");
    let desired = format!(
        "* * * * * ({env_prefix} systemctl --user show-environment >/dev/null 2>&1 || (loginctl enable-linger {uid} >/dev/null 2>&1 || true; systemctl start user@{uid}.service >/dev/null 2>&1 || true)); {env_prefix} systemctl --user is-enabled --quiet {unit_name} >/dev/null 2>&1 && {env_prefix} systemctl --user is-failed --quiet {unit_name} && {env_prefix} systemctl --user start {unit_name} {LINUX_USER_CRONTAB_WATCHDOG_MARKER}"
    );
    let mut lines: Vec<String> = existing.lines().map(|l| l.to_string()).collect();
    let marker_indices: Vec<usize> = lines
        .iter()
        .enumerate()
        .filter_map(|(i, l)| l.contains(LINUX_USER_CRONTAB_WATCHDOG_MARKER).then_some(i))
        .collect();

    if marker_indices.len() == 1 && lines[marker_indices[0]].trim() == desired {
        return None;
    }

    if marker_indices.is_empty() {
        lines.push(desired);
    } else {
        let keep = *marker_indices.last().unwrap();
        lines[keep] = desired;
        for &idx in marker_indices[..marker_indices.len() - 1].iter().rev() {
            lines.remove(idx);
        }
    }
    let mut out = lines.join("\n");
    out.push('\n');
    Some(out)
}

#[allow(dead_code)]
fn reconcile_linux_user_crontab_with(
    uid: u32,
    unit_name: &str,
    read_cron: &dyn Fn() -> Result<String, String>,
    write_cron: &dyn Fn(&str) -> Result<(), String>,
) -> Result<bool, String> {
    let existing = match read_cron() {
        Ok(content) => content,
        Err(stderr) if is_missing_crontab_error(&stderr) => String::new(),
        Err(err) => return Err(format!("crontab_read_failed:{err}")),
    };
    let Some(next_cron) = merge_linux_user_crontab_watchdog(&existing, uid, unit_name) else {
        return Ok(false);
    };
    write_cron(&next_cron)?;
    Ok(true)
}

#[derive(Debug, Clone)]
struct PlistTopLevelEntry {
    key: String,
    key_start: usize,
    val_start: usize,
    val_end: usize,
}

fn skip_xml_ws(xml: &str, mut pos: usize) -> usize {
    let bytes = xml.as_bytes();
    while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
        pos += 1;
    }
    pos
}

fn skip_xml_element_span(xml: &str, start: usize) -> Option<usize> {
    let bytes = xml.as_bytes();
    if start >= bytes.len() || bytes[start] != b'<' {
        return None;
    }
    if xml[start..].starts_with("<!--") {
        let end = xml[start + 4..].find("-->")?;
        return Some(start + 4 + end + 3);
    }
    // Parse opening tag name.
    let gt = xml[start..].find('>')? + start;
    let tag_inner = xml[start + 1..gt].trim();
    if tag_inner.ends_with('/') {
        return Some(gt + 1);
    }
    let tag_name = tag_inner
        .split_whitespace()
        .next()
        .filter(|n| !n.is_empty() && !n.starts_with('?') && !n.starts_with('!'))?;
    let mut depth = 1usize;
    let mut cursor = gt + 1;
    while cursor < bytes.len() {
        let rel = xml[cursor..].find('<')?;
        let tag_pos = cursor + rel;
        if xml[tag_pos..].starts_with("<!--") {
            let end = xml[tag_pos + 4..].find("-->")?;
            cursor = tag_pos + 4 + end + 3;
            continue;
        }
        let next_gt = xml[tag_pos..].find('>')? + tag_pos;
        let inner = xml[tag_pos + 1..next_gt].trim();
        if let Some(closing) = inner.strip_prefix('/') {
            let closing_name = closing.split_whitespace().next().unwrap_or("");
            if closing_name == tag_name {
                depth -= 1;
                if depth == 0 {
                    return Some(next_gt + 1);
                }
            }
        } else if !inner.ends_with('/') {
            let open_name = inner.split_whitespace().next().unwrap_or("");
            if open_name == tag_name {
                depth += 1;
            }
        }
        cursor = next_gt + 1;
    }
    None
}

fn find_plist_root_dict_span(xml: &str) -> Option<(usize, usize)> {
    let mut pos = 0usize;
    while let Some(rel) = xml[pos..].find('<') {
        let start = pos + rel;
        if xml[start..].starts_with("<?") {
            let end = xml[start + 2..].find("?>")?;
            pos = start + 2 + end + 2;
            continue;
        }
        if xml[start..].starts_with("<!--") {
            let end = xml[start + 4..].find("-->")?;
            pos = start + 4 + end + 3;
            continue;
        }
        if xml[start..].starts_with("<!") {
            let end = xml[start + 2..].find('>')?;
            pos = start + 2 + end + 1;
            continue;
        }
        let gt = xml[start..].find('>')? + start;
        let inner = xml[start + 1..gt].trim();
        if inner == "dict" {
            let end = skip_xml_element_span(xml, start)?;
            let close_start = xml[..end].rfind("</dict>")?;
            return Some((gt + 1, close_start));
        }
        pos = gt + 1;
    }
    None
}

fn parse_plist_top_level_entries(xml: &str) -> Option<(usize, usize, Vec<PlistTopLevelEntry>)> {
    let (body_start, body_end) = find_plist_root_dict_span(xml)?;
    let mut entries = Vec::new();
    let mut pos = body_start;
    while pos < body_end {
        pos = skip_xml_ws(xml, pos);
        if pos >= body_end {
            break;
        }
        if xml[pos..].starts_with("<!--") {
            let end = xml[pos + 4..].find("-->")?;
            pos = pos + 4 + end + 3;
            continue;
        }
        if !xml[pos..].starts_with("<key>") && !xml[pos..].starts_with("<key ") {
            return None;
        }
        let key_gt = xml[pos..].find('>')? + pos;
        let key_close = xml[key_gt + 1..].find("</key>")? + key_gt + 1;
        let key = xml[key_gt + 1..key_close].trim().to_string();
        let after_key = key_close + "</key>".len();
        let mut val_start = skip_xml_ws(xml, after_key);
        while val_start < body_end && xml[val_start..].starts_with("<!--") {
            let end = xml[val_start + 4..].find("-->")?;
            val_start = skip_xml_ws(xml, val_start + 4 + end + 3);
        }
        let val_end = skip_xml_element_span(xml, val_start)?;
        if val_end > body_end {
            return None;
        }
        entries.push(PlistTopLevelEntry {
            key,
            key_start: pos,
            val_start,
            val_end,
        });
        pos = val_end;
    }
    Some((body_start, body_end, entries))
}

fn plist_string_value(raw_val: &str) -> Option<&str> {
    let trimmed = raw_val.trim();
    trimmed
        .strip_prefix("<string>")
        .and_then(|s| s.strip_suffix("</string>"))
        .map(|s| s.trim())
}

fn is_plist_true_value(raw_val: &str) -> bool {
    let trimmed = raw_val.trim();
    trimmed == "<true/>" || trimmed == "<true />"
}

fn is_plist_integer_value(raw_val: &str, expected: &str) -> bool {
    let trimmed = raw_val.trim();
    trimmed
        .strip_prefix("<integer>")
        .and_then(|s| s.strip_suffix("</integer>"))
        .is_some_and(|s| s.trim() == expected)
}

#[allow(dead_code)]
pub fn is_macos_launchd_service_disabled(print_disabled_out: &str, label: &str) -> bool {
    let needle = format!("\"{label}\"");
    for line in print_disabled_out.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix(&needle) {
            let rhs = rest.trim_start();
            if let Some(val) = rhs.strip_prefix("=>") {
                let v = val.trim().trim_end_matches(',').trim();
                return v.eq_ignore_ascii_case("disabled") || v.eq_ignore_ascii_case("true");
            }
        }
    }
    false
}

#[allow(dead_code)]
fn launchctl_print_path_matches(print_out: &str, expected_plist_path: &Path) -> bool {
    let expected = expected_plist_path.to_string_lossy();
    for line in print_out.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("path") {
            let rhs = rest.trim_start();
            if let Some(val) = rhs.strip_prefix('=') {
                return val.trim() == expected.as_ref();
            }
        }
    }
    // If launchd output omits `path =` (e.g. not loaded), don't treat as foreign mismatch.
    true
}

#[allow(dead_code)]
fn xml_unescape(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

#[allow(dead_code)]
fn launchctl_print_matches_watchdog(
    print_out: &str,
    expected_plist: &Path,
    expected_exe: &Path,
    expected_state_dir: &Path,
) -> bool {
    let exp_plist = expected_plist.to_string_lossy();
    let exp_exe = expected_exe.to_string_lossy();
    let exp_state = expected_state_dir.to_string_lossy();
    let mut got_path: Option<String> = None;
    let mut got_program: Option<String> = None;
    let mut got_interval_secs: Option<u64> = None;
    let mut args: Vec<String> = Vec::new();
    let mut in_args = false;
    for raw_line in print_out.lines() {
        let line = raw_line.trim();
        if in_args {
            if line == "}" {
                in_args = false;
            } else if !line.is_empty() {
                args.push(line.to_string());
            }
            continue;
        }
        if let Some(val) = line.strip_prefix("path").and_then(|r| r.trim_start().strip_prefix('=')) {
            got_path = Some(val.trim().to_string());
        } else if let Some(val) = line
            .strip_prefix("program")
            .and_then(|r| r.trim_start().strip_prefix('='))
        {
            got_program = Some(val.trim().to_string());
        } else if let Some(val) = line
            .strip_prefix("run interval")
            .and_then(|r| r.trim_start().strip_prefix('='))
        {
            got_interval_secs = val
                .split_whitespace()
                .next()
                .and_then(|n| n.parse::<u64>().ok());
        } else if line.starts_with("arguments") && line.contains('{') {
            in_args = true;
        }
    }
    let path_ok = got_path.as_deref() == Some(exp_plist.as_ref());
    // When launchd reports an explicit `program =`, require it to match exactly rather than
    // allowing a matching arguments[0] to mask a stale running binary.
    let exe_ok = match got_program.as_deref() {
        Some(prog) => prog == exp_exe.as_ref(),
        None => args.first().map(String::as_str) == Some(exp_exe.as_ref()),
    };
    let interval_ok = got_interval_secs == Some(60);
    let has_watchdog_flag = args.iter().any(|a| a == "--health-watchdog");
    let state_ok = args
        .windows(2)
        .any(|w| w[0] == "--state-dir" && w[1] == exp_state.as_ref());
    path_ok && exe_ok && interval_ok && has_watchdog_flag && state_ok
}

#[allow(dead_code)]
fn extract_macos_plist_program_args(plist_xml: &str) -> Vec<String> {
    let Some((_, _, entries)) = parse_plist_top_level_entries(plist_xml) else {
        return Vec::new();
    };
    let Some(entry) = entries.into_iter().rev().find(|e| e.key == "ProgramArguments") else {
        return Vec::new();
    };
    let raw = &plist_xml[entry.val_start..entry.val_end];
    let mut args = Vec::new();
    let mut pos = 0usize;
    while let Some(rel_start) = raw[pos..].find("<string>") {
        let start = pos + rel_start + "<string>".len();
        let Some(rel_end) = raw[start..].find("</string>") else {
            break;
        };
        let end = start + rel_end;
        args.push(xml_unescape(raw[start..end].trim()));
        pos = end + "</string>".len();
    }
    args
}

#[allow(dead_code)]
fn extract_macos_plist_exe_and_state_dir(
    plist_xml: &str,
    fallback_exe: &Path,
    fallback_state_dir: &Path,
) -> (PathBuf, PathBuf) {
    let args = extract_macos_plist_program_args(plist_xml);
    let exe = args
        .first()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| fallback_exe.to_path_buf());
    let state_dir = args
        .windows(2)
        .find(|w| w[0] == "--state-dir" && !w[1].is_empty())
        .map(|w| PathBuf::from(&w[1]))
        .unwrap_or_else(|| fallback_state_dir.to_path_buf());
    (exe, state_dir)
}

#[allow(dead_code)]
fn patch_macos_plist_top_level_keys(
    plist_xml: &str,
    expected_label: &str,
    targets: &[(&str, String, Box<dyn Fn(&str) -> bool>)],
) -> Option<String> {
    let (_, body_end, entries) = parse_plist_top_level_entries(plist_xml)?;
    let label_ok = entries
        .iter()
        .rev()
        .find(|e| e.key == "Label")
        .and_then(|e| plist_string_value(&plist_xml[e.val_start..e.val_end]))
        .is_some_and(|label| label == expected_label);
    if !label_ok {
        return None;
    }
    if entries
        .iter()
        .rev()
        .find(|e| e.key == "Disabled")
        .is_some_and(|e| is_plist_true_value(&plist_xml[e.val_start..e.val_end]))
    {
        return None;
    }

    let mut replacements: Vec<(usize, usize, String)> = Vec::new();
    let mut insertions: Vec<String> = Vec::new();
    let mut changed = false;

    for (key, desired_val, is_ok) in targets {
        let hits: Vec<&PlistTopLevelEntry> = entries.iter().filter(|e| e.key == *key).collect();
        if hits.is_empty() {
            insertions.push(format!("  <key>{key}</key>\n  {desired_val}\n"));
            changed = true;
        } else {
            let keep = hits.last().unwrap();
            if hits.len() > 1 {
                for dup in &hits[..hits.len() - 1] {
                    let mut remove_start = dup.key_start;
                    while remove_start > 0
                        && matches!(plist_xml.as_bytes()[remove_start - 1], b' ' | b'\t')
                    {
                        remove_start -= 1;
                    }
                    let mut remove_end = dup.val_end;
                    if plist_xml[remove_end..].starts_with('\n') {
                        remove_end += 1;
                    }
                    replacements.push((remove_start, remove_end, String::new()));
                    changed = true;
                }
            }
            if !is_ok(&plist_xml[keep.val_start..keep.val_end]) {
                replacements.push((keep.val_start, keep.val_end, desired_val.clone()));
                changed = true;
            }
        }
    }

    if !changed {
        return None;
    }

    replacements.sort_by_key(|r| r.0);
    let mut out = plist_xml.to_string();
    let insert_at = body_end;
    if !insertions.is_empty() {
        out.insert_str(insert_at, &insertions.concat());
    }
    for (s, e, rep) in replacements.into_iter().rev() {
        out.replace_range(s..e, &rep);
    }
    Some(out)
}

#[allow(dead_code)]
fn patch_macos_watchdog_keepalive(
    plist_xml: &str,
    expected_exe: &Path,
    expected_state_dir: &Path,
) -> Option<String> {
    let watchdog_label = format!("{SERVICE_MACOS_LABEL}.watchdog");
    let exe_esc = xml_escape(&expected_exe.display().to_string());
    let state_esc = xml_escape(&expected_state_dir.display().to_string());
    let desired_args = vec![
        expected_exe.display().to_string(),
        "--health-watchdog".to_string(),
        "--state-dir".to_string(),
        expected_state_dir.display().to_string(),
    ];
    let desired_args_xml = format!(
        "<array>\n    <string>{exe_esc}</string>\n    <string>--health-watchdog</string>\n    <string>--state-dir</string>\n    <string>{state_esc}</string>\n  </array>"
    );
    let args_ok: Box<dyn Fn(&str) -> bool> = Box::new(move |raw: &str| {
        let mut parsed = Vec::new();
        let mut pos = 0usize;
        while let Some(rel_start) = raw[pos..].find("<string>") {
            let start = pos + rel_start + "<string>".len();
            let Some(rel_end) = raw[start..].find("</string>") else {
                return false;
            };
            let end = start + rel_end;
            parsed.push(xml_unescape(raw[start..end].trim()));
            pos = end + "</string>".len();
        }
        parsed == desired_args
    });
    let targets: Vec<(&str, String, Box<dyn Fn(&str) -> bool>)> = vec![
        ("ProgramArguments", desired_args_xml, args_ok),
        (
            "RunAtLoad",
            "<true/>".to_string(),
            Box::new(is_plist_true_value),
        ),
        (
            "StartInterval",
            "<integer>60</integer>".to_string(),
            Box::new(|v| is_plist_integer_value(v, "60")),
        ),
    ];
    patch_macos_plist_top_level_keys(plist_xml, &watchdog_label, &targets)
}

#[allow(dead_code)]
pub fn is_macos_plist_explicitly_disabled(plist_xml: &str) -> bool {
    let Some((_, _, entries)) = parse_plist_top_level_entries(plist_xml) else {
        return false;
    };
    entries
        .iter()
        .rev()
        .find(|e| e.key == "Disabled")
        .is_some_and(|e| is_plist_true_value(&plist_xml[e.val_start..e.val_end]))
}

/// Patches an edge-owned macOS LaunchDaemon/LaunchAgent plist (`SERVICE_MACOS_LABEL`) to ensure
/// `RunAtLoad=true`, `KeepAlive=true`, and `ThrottleInterval=5` at the top level.
///
/// Refuses foreign labels (including `.watchdog`), malformed plists, or explicitly disabled plists.
/// Returns `None` when no edit is needed.
#[allow(dead_code)]
pub fn patch_macos_launch_daemon_keepalive(plist_xml: &str) -> Option<String> {
    let (_, body_end, entries) = parse_plist_top_level_entries(plist_xml)?;
    let label_ok = entries
        .iter()
        .rev()
        .find(|e| e.key == "Label")
        .and_then(|e| plist_string_value(&plist_xml[e.val_start..e.val_end]))
        .is_some_and(|label| label == SERVICE_MACOS_LABEL);
    if !label_ok {
        return None;
    }
    if entries
        .iter()
        .rev()
        .find(|e| e.key == "Disabled")
        .is_some_and(|e| is_plist_true_value(&plist_xml[e.val_start..e.val_end]))
    {
        return None;
    }

    let targets: &[(&str, &str, fn(&str) -> bool)] = &[
        ("RunAtLoad", "<true/>", is_plist_true_value),
        ("KeepAlive", "<true/>", is_plist_true_value),
        ("ThrottleInterval", "<integer>5</integer>", |v| {
            is_plist_integer_value(v, "5")
        }),
    ];

    let mut replacements: Vec<(usize, usize, String)> = Vec::new();
    let mut insertions: Vec<String> = Vec::new();
    let mut changed = false;

    for &(key, desired_val, is_ok) in targets {
        let hits: Vec<&PlistTopLevelEntry> = entries.iter().filter(|e| e.key == key).collect();
        if hits.is_empty() {
            insertions.push(format!("  <key>{key}</key>\n  {desired_val}\n"));
            changed = true;
        } else {
            let keep = hits.last().unwrap();
            if hits.len() > 1 {
                for dup in &hits[..hits.len() - 1] {
                    // Remove duplicate key/value entry including preceding horizontal whitespace.
                    let mut remove_start = dup.key_start;
                    while remove_start > 0
                        && matches!(plist_xml.as_bytes()[remove_start - 1], b' ' | b'\t')
                    {
                        remove_start -= 1;
                    }
                    let mut remove_end = dup.val_end;
                    if plist_xml[remove_end..].starts_with('\n') {
                        remove_end += 1;
                    }
                    replacements.push((remove_start, remove_end, String::new()));
                }
                changed = true;
            }
            let raw_val = &plist_xml[keep.val_start..keep.val_end];
            if !is_ok(raw_val) {
                replacements.push((keep.val_start, keep.val_end, desired_val.to_string()));
                changed = true;
            }
        }
    }

    if !changed {
        return None;
    }

    if !insertions.is_empty() {
        let mut insert_at = body_end;
        while insert_at > 0 && matches!(plist_xml.as_bytes()[insert_at - 1], b' ' | b'\t') {
            insert_at -= 1;
        }
        let prefix = if insert_at > 0 && !plist_xml[..insert_at].ends_with('\n') {
            "\n"
        } else {
            ""
        };
        let block = format!("{prefix}{}", insertions.join(""));
        replacements.push((insert_at, insert_at, block));
    }

    replacements.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    let mut out = plist_xml.to_string();
    for (start, end, rep) in replacements {
        out.replace_range(start..end, &rep);
    }
    Some(out)
}

fn find_xml_tag_block(xml: &str, tag_name: &str) -> Option<(usize, usize)> {
    let open_prefix = format!("<{tag_name}");
    let mut pos = 0usize;
    while let Some(rel) = xml[pos..].find(&open_prefix) {
        let start = pos + rel;
        let after_name = start + open_prefix.len();
        let next_ch = xml[after_name..].chars().next()?;
        if !matches!(next_ch, '>' | '/' | ' ' | '\t' | '\r' | '\n') {
            pos = after_name;
            continue;
        }
        let end = skip_xml_element_span(xml, start)?;
        return Some((start, end));
    }
    None
}

fn extract_xml_tag_inner<'a>(xml: &'a str, tag_name: &str) -> Option<&'a str> {
    let (start, end) = find_xml_tag_block(xml, tag_name)?;
    let block = &xml[start..end];
    let gt = block.find('>')?;
    if block[..gt].trim_end().ends_with('/') {
        return Some("");
    }
    let close_tag = format!("</{tag_name}>");
    let close_pos = block.rfind(&close_tag)?;
    Some(&block[gt + 1..close_pos])
}

const WINDOWS_RESTART_ON_FAILURE_MAX_COUNT: u32 = 255;

#[allow(dead_code)]
fn tokenize_windows_args(args: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut in_token = false;
    let mut in_quotes = false;
    let mut chars = args.chars().peekable();
    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    cur.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                cur.push(c);
            }
            continue;
        }
        if c.is_ascii_whitespace() {
            if in_token {
                tokens.push(std::mem::take(&mut cur));
                in_token = false;
            }
            continue;
        }
        in_token = true;
        if c == '"' {
            in_quotes = true;
        } else {
            cur.push(c);
        }
    }
    if in_token {
        tokens.push(cur);
    }
    tokens
}

#[allow(dead_code)]
fn extract_powershell_file_arg(args: &str) -> Option<String> {
    let tokens = tokenize_windows_args(args);
    let mut i = 0usize;
    while i < tokens.len() {
        let lower = tokens[i].to_ascii_lowercase();
        match lower.as_str() {
            "-file" => {
                let path = tokens.get(i + 1)?;
                return (!path.is_empty()).then(|| path.clone());
            }
            "-noprofile" | "-noninteractive" | "-nologo" | "-sta" | "-mta" => {
                i += 1;
            }
            "-executionpolicy" | "-windowstyle" | "-inputformat" | "-outputformat" => {
                i += 2;
            }
            // Reject -Command, -EncodedCommand, -c, -e, or any unknown flag/positional before -File.
            _ => return None,
        }
    }
    None
}

#[allow(dead_code)]
fn extract_windows_task_command(xml: &str) -> Option<String> {
    let actions_inner = extract_xml_tag_inner(xml, "Actions").unwrap_or(xml);
    extract_xml_tag_inner(actions_inner, "Command")
        .map(|raw| xml_unescape(raw).trim().trim_matches('"').trim().to_string())
        .filter(|s| !s.is_empty())
}

#[allow(dead_code)]
fn extract_windows_task_arguments(xml: &str) -> Option<String> {
    let actions_inner = extract_xml_tag_inner(xml, "Actions").unwrap_or(xml);
    extract_xml_tag_inner(actions_inner, "Arguments").map(xml_unescape)
}

#[allow(dead_code)]
pub fn is_edge_owned_windows_watchdog_task_xml(
    xml: &str,
    expected_script_dir: Option<&str>,
) -> bool {
    let Some(dir) = expected_script_dir.filter(|d| !d.trim().is_empty()) else {
        return false;
    };
    let principal_ok = extract_xml_tag_inner(xml, "UserId")
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("S-1-5-18"))
        && extract_xml_tag_inner(xml, "RunLevel")
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("HighestAvailable"));
    if !principal_ok {
        return false;
    }
    let cmd_ok = extract_windows_task_command(xml).is_some_and(|cmd| {
        let base = windows_basename_str(&cmd).to_ascii_lowercase();
        matches!(base.as_str(), "powershell.exe" | "powershell")
    });
    if !cmd_ok {
        return false;
    }
    let Some(args) = extract_windows_task_arguments(xml) else {
        return false;
    };
    let Some(file_arg) = extract_powershell_file_arg(&args) else {
        return false;
    };
    let normalized = file_arg.trim().replace('/', "\\").to_ascii_lowercase();
    let expected_path = format!(
        "{}\\{}",
        dir.trim_end_matches(|c| c == '\\' || c == '/')
            .replace('/', "\\")
            .to_ascii_lowercase(),
        windows_watchdog_asset().script_name.to_ascii_lowercase()
    );
    normalized == expected_path
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowsWatchdogReconcilePlan {
    Skip,
    EnableOnly,
    WriteScriptOnly,
    EnableAndWriteScript,
    CreateOrRepair,
}

#[allow(dead_code)]
fn has_indefinite_enabled_pt1m_time_trigger(xml: &str) -> bool {
    let Some(triggers_inner) = extract_xml_tag_inner(xml, "Triggers") else {
        return false;
    };
    let mut pos = 0usize;
    while let Some((rel_s, rel_e)) = find_xml_tag_block(&triggers_inner[pos..], "TimeTrigger") {
        let block = &triggers_inner[pos + rel_s..pos + rel_e];
        pos += rel_e;
        let disabled = extract_xml_tag_inner(block, "Enabled").is_some_and(is_xsd_false);
        if disabled {
            continue;
        }
        let has_start = extract_xml_tag_inner(block, "StartBoundary")
            .is_some_and(|v| !v.trim().is_empty());
        let has_end = extract_xml_tag_inner(block, "EndBoundary")
            .is_some_and(|v| !v.trim().is_empty());
        if !has_start || has_end {
            continue;
        }
        let Some(rep) = extract_xml_tag_inner(block, "Repetition") else {
            continue;
        };
        let pt1m = extract_xml_tag_inner(rep, "Interval")
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("PT1M"));
        let has_duration = extract_xml_tag_inner(rep, "Duration")
            .is_some_and(|v| !v.trim().is_empty());
        let stops_at_end = extract_xml_tag_inner(rep, "StopAtDurationEnd")
            .is_some_and(|v| {
                let t = v.trim();
                t.eq_ignore_ascii_case("true") || t == "1"
            });
        if pt1m && !has_duration && !stops_at_end {
            return true;
        }
    }
    false
}

#[allow(dead_code)]
fn has_required_windows_watchdog_settings(xml: &str) -> bool {
    let Some(settings) = extract_xml_tag_inner(xml, "Settings") else {
        return false;
    };
    let ignore_new = extract_xml_tag_inner(settings, "MultipleInstancesPolicy")
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("IgnoreNew"));
    let exec_limit_ok = extract_xml_tag_inner(settings, "ExecutionTimeLimit")
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("PT2M"));
    let args_ok = extract_windows_task_arguments(xml).is_some_and(|args| {
        let tokens = tokenize_windows_args(&args);
        tokens.iter().any(|t| t.eq_ignore_ascii_case("-NoProfile"))
            && tokens.iter().any(|t| t.eq_ignore_ascii_case("-NonInteractive"))
    });
    ignore_new && exec_limit_ok && args_ok
}

#[allow(dead_code)]
fn plan_windows_watchdog_reconcile(
    main_owned: bool,
    wd_xml: Option<&str>,
    script_matches: bool,
    keep_disabled: bool,
    expected_install_dir: Option<&str>,
) -> WindowsWatchdogReconcilePlan {
    if !main_owned || keep_disabled {
        return WindowsWatchdogReconcilePlan::Skip;
    }
    let Some(xml) = wd_xml else {
        return WindowsWatchdogReconcilePlan::CreateOrRepair;
    };
    if !is_edge_owned_windows_watchdog_task_xml(xml, expected_install_dir) {
        return WindowsWatchdogReconcilePlan::Skip;
    }
    let wd_disabled = extract_xml_tag_inner(xml, "Settings")
        .is_some_and(|s| extract_xml_tag_inner(s, "Enabled").is_some_and(is_xsd_false));
    let has_valid_trigger = has_indefinite_enabled_pt1m_time_trigger(xml);
    if !has_valid_trigger || !has_required_windows_watchdog_settings(xml) {
        return WindowsWatchdogReconcilePlan::CreateOrRepair;
    }
    match (wd_disabled, script_matches) {
        (true, false) => WindowsWatchdogReconcilePlan::EnableAndWriteScript,
        (true, true) => WindowsWatchdogReconcilePlan::EnableOnly,
        (false, false) => WindowsWatchdogReconcilePlan::WriteScriptOnly,
        (false, true) => WindowsWatchdogReconcilePlan::Skip,
    }
}

#[allow(dead_code)]
fn normalize_windows_exe_path_for_compare(path: &str) -> String {
    path.trim()
        .trim_matches('"')
        .trim()
        .replace('/', "\\")
        .to_ascii_lowercase()
}

#[allow(dead_code)]
pub fn is_edge_owned_windows_task_for_exe(xml: &str, current_exe: &str) -> bool {
    if !is_edge_owned_windows_task_xml(xml) {
        return false;
    }
    extract_windows_task_command(xml).is_some_and(|cmd| {
        normalize_windows_exe_path_for_compare(&cmd)
            == normalize_windows_exe_path_for_compare(current_exe)
    })
}

#[allow(dead_code)]
fn normalize_windows_dir_for_compare(path: &str) -> String {
    normalize_windows_exe_path_for_compare(path)
        .trim_end_matches('\\')
        .to_string()
}

/// Matches `config.rs::resolve_default_edge_paths_with` and `cli.rs` flag-parsing semantics:
/// the main task XML must match THIS executable AND its effective `(state_dir, credential_path)`
/// (explicit `--state-dir`/`--credential` flags with last-value-wins, else derived default
/// `<state_dir>\credential.json`, else zero-arg defaults) must match THIS node.
#[allow(dead_code)]
pub fn windows_task_matches_runtime_config(
    main_xml: &str,
    current_exe: &str,
    state_dir: &str,
    credential_path: &str,
    zero_arg_default_state: &str,
    zero_arg_default_cred: &str,
) -> bool {
    if !is_edge_owned_windows_task_for_exe(main_xml, current_exe) {
        return false;
    }
    let args_raw = extract_windows_task_arguments(main_xml).unwrap_or_default();
    let tokens = tokenize_windows_args(&args_raw);
    let mut task_state_arg: Option<String> = None;
    let mut task_cred_arg: Option<String> = None;
    let mut i = 0usize;
    while i < tokens.len() {
        let tok = &tokens[i];
        if tok == "--state-dir" {
            let Some(v) = tokens.get(i + 1).filter(|v| !v.trim().is_empty()) else {
                return false;
            };
            task_state_arg = Some(normalize_windows_dir_for_compare(v));
            i += 2;
            continue;
        } else if let Some(v) = tok.strip_prefix("--state-dir=") {
            if v.trim().is_empty() {
                return false;
            }
            task_state_arg = Some(normalize_windows_dir_for_compare(v));
        } else if tok == "--credential" {
            let Some(v) = tokens.get(i + 1).filter(|v| !v.trim().is_empty()) else {
                return false;
            };
            task_cred_arg = Some(normalize_windows_exe_path_for_compare(v));
            i += 2;
            continue;
        } else if let Some(v) = tok.strip_prefix("--credential=") {
            if v.trim().is_empty() {
                return false;
            }
            task_cred_arg = Some(normalize_windows_exe_path_for_compare(v));
        }
        i += 1;
    }
    let expected_state = normalize_windows_dir_for_compare(state_dir);
    let expected_cred = normalize_windows_exe_path_for_compare(credential_path);
    let default_state = normalize_windows_dir_for_compare(zero_arg_default_state);
    let default_cred = normalize_windows_exe_path_for_compare(zero_arg_default_cred);
    let (effective_state, effective_cred) = match (task_state_arg, task_cred_arg) {
        (Some(state), Some(cred)) => (state, cred),
        (Some(state), None) => {
            let cred = normalize_windows_exe_path_for_compare(&windows_join_path(
                &state,
                crate::config::CONTROLLED_NODE_CREDENTIAL_FILE,
            ));
            (state, cred)
        }
        (None, Some(cred)) => {
            let dir = windows_dirname_str(&cred);
            let state = (!dir.is_empty() && dir != ".")
                .then(|| normalize_windows_dir_for_compare(dir))
                .unwrap_or(default_state);
            (state, cred)
        }
        (None, None) => (default_state, default_cred),
    };
    effective_state == expected_state && effective_cred == expected_cred
}

/// Testable Windows startup orchestration:
/// 1. Verifies the main task belongs to THIS exact executable AND effective `(state_dir, credential_path)`.
/// 2. Queries the companion watchdog preserving `Ok(None)` (missing) vs `Err` (abort with 0 writes!).
/// 3. Renders the shared watchdog template from the decoded task `<Command>` and effective
///    `state_dir` (defaulting to the executable's parent directory for single-dir installs).
/// 4. Reconciles the companion watchdog FIRST (write script / create / enable).
/// 5. ONLY once the companion watchdog is verified healthy/active (or explicitly opted out via
///    `watchdog-keep-disabled`) strips legacy `<TimeTrigger>` / patches the main task XML.
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
fn reconcile_windows_keepalive_with(
    current_exe: &str,
    state_dir: &str,
    credential_path: &str,
    zero_arg_default_state: &str,
    zero_arg_default_cred: &str,
    keep_disabled: bool,
    query_task_xml: &dyn Fn(&str) -> Result<Option<String>, String>,
    read_watchdog_script: &dyn Fn() -> Option<String>,
    write_watchdog_script: &dyn Fn(&str) -> Result<(), String>,
    register_watchdog_xml: &dyn Fn(&str) -> Result<(), String>,
    enable_watchdog: &dyn Fn() -> Result<(), String>,
    update_main_xml: &dyn Fn(&str) -> Result<(), String>,
) -> Result<(bool, bool), String> {
    let Some(main_xml) = query_task_xml(SERVICE_WINDOWS_TASK)? else {
        return Ok((false, false));
    };
    if !windows_task_matches_runtime_config(
        &main_xml,
        current_exe,
        state_dir,
        credential_path,
        zero_arg_default_state,
        zero_arg_default_cred,
    ) {
        return Ok((false, false));
    }
    let Some(task_exe) = extract_windows_task_command(&main_xml) else {
        return Ok((false, false));
    };
    let effective_state_dir = (!state_dir.trim().is_empty())
        .then_some(state_dir.trim())
        .or_else(|| {
            let dir = windows_dirname_str(&task_exe);
            (!dir.is_empty() && dir != ".").then_some(dir)
        });
    let expected_script = render_windows_health_watchdog_script(&task_exe, effective_state_dir);
    let mut watchdog_ready = keep_disabled;
    let mut watchdog_updated = false;

    if !keep_disabled {
        // Query failure MUST abort without touching watchdog or stripping main task triggers!
        let wd_xml_opt = query_task_xml(crate::upgrade::WINDOWS_WATCHDOG_TASK)?;
        let script_matches = read_watchdog_script()
            .is_some_and(|existing| existing == expected_script);
        let plan = plan_windows_watchdog_reconcile(
            true,
            wd_xml_opt.as_deref(),
            script_matches,
            keep_disabled,
            effective_state_dir,
        );
        match plan {
            WindowsWatchdogReconcilePlan::Skip => {
                // Only mark ready if an owned watchdog actually exists and is healthy.
                watchdog_ready = wd_xml_opt.as_deref().is_some_and(|wx| {
                    is_edge_owned_windows_watchdog_task_xml(wx, effective_state_dir)
                        && has_indefinite_enabled_pt1m_time_trigger(wx)
                        && has_required_windows_watchdog_settings(wx)
                        && !extract_xml_tag_inner(wx, "Settings").is_some_and(|s| {
                            extract_xml_tag_inner(s, "Enabled").is_some_and(is_xsd_false)
                        })
                        && script_matches
                });
            }
            WindowsWatchdogReconcilePlan::EnableOnly => {
                enable_watchdog()?;
                watchdog_updated = true;
                watchdog_ready = true;
            }
            WindowsWatchdogReconcilePlan::WriteScriptOnly => {
                write_watchdog_script(&expected_script)?;
                watchdog_updated = true;
                watchdog_ready = true;
            }
            WindowsWatchdogReconcilePlan::EnableAndWriteScript => {
                write_watchdog_script(&expected_script)?;
                enable_watchdog()?;
                watchdog_updated = true;
                watchdog_ready = true;
            }
            WindowsWatchdogReconcilePlan::CreateOrRepair => {
                write_watchdog_script(&expected_script)?;
                let dir = effective_state_dir.ok_or_else(|| "missing_state_dir".to_string())?;
                let sp_str = windows_join_path(dir, &windows_watchdog_asset().script_name);
                let wd_xml = render_windows_health_watchdog_task_xml(Path::new(&sp_str));
                register_watchdog_xml(&wd_xml)?;
                watchdog_updated = true;
                watchdog_ready = true;
            }
        }
    }

    let mut main_updated = false;
    if watchdog_ready {
        if let Some(patched) = patch_windows_task_xml_keepalive(&main_xml) {
            update_main_xml(&patched)?;
            main_updated = true;
        }
    }
    Ok((main_updated, watchdog_updated))
}

#[allow(dead_code)]
fn windows_basename_str(path: &str) -> &str {
    let trimmed = path.trim_end_matches(|c| c == '\\' || c == '/');
    trimmed
        .rsplit(|c| c == '\\' || c == '/')
        .next()
        .unwrap_or(trimmed)
}

#[allow(dead_code)]
fn windows_dirname_str(path: &str) -> &str {
    let trimmed = path.trim_end_matches(|c| c == '\\' || c == '/');
    match trimmed.rfind(|c| c == '\\' || c == '/') {
        Some(0) => &trimmed[..1],
        Some(i) => &trimmed[..i],
        None => ".",
    }
}

#[allow(dead_code)]
fn windows_join_path(dir: &str, name: &str) -> String {
    let trimmed = dir.trim_end_matches(|c| c == '\\' || c == '/');
    format!("{trimmed}\\{name}")
}

#[allow(dead_code)]
pub fn render_windows_health_watchdog_task_xml(script_path: &Path) -> String {
    let args = xml_escape(&format!(
        "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"{}\"",
        script_path.display()
    ));
    let ps = r"%WINDIR%\System32\WindowsPowerShell\v1.0\powershell.exe";
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-16\"?>\r\n\
<Task version=\"1.4\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">\r\n\
  <RegistrationInfo><Description>IM.codes controlled node authenticated-health watchdog</Description></RegistrationInfo>\r\n\
  <Triggers>\r\n\
    <TimeTrigger>\r\n\
      <StartBoundary>2025-01-01T00:00:00</StartBoundary>\r\n\
      <Repetition><Interval>PT1M</Interval></Repetition>\r\n\
      <Enabled>true</Enabled>\r\n\
    </TimeTrigger>\r\n\
  </Triggers>\r\n\
  <Principals><Principal id=\"System\"><UserId>S-1-5-18</UserId><RunLevel>HighestAvailable</RunLevel></Principal></Principals>\r\n\
  <Settings>\r\n\
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\r\n\
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\r\n\
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\r\n\
    <StartWhenAvailable>true</StartWhenAvailable>\r\n\
    <AllowStartOnDemand>true</AllowStartOnDemand>\r\n\
    <Enabled>true</Enabled>\r\n\
    <ExecutionTimeLimit>PT2M</ExecutionTimeLimit>\r\n\
    <RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>\r\n\
  </Settings>\r\n\
  <Actions Context=\"System\"><Exec><Command>{ps}</Command><Arguments>{args}</Arguments></Exec></Actions>\r\n\
</Task>\r\n"
    )
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct WindowsWatchdogAsset {
    script_name: String,
    upgrade_marker_max_age_ms: u64,
    stale_seconds: u64,
    minimum_confirm_ms: u64,
    resume_gap_ms: u64,
    reenable_disabled_task: bool,
    template: String,
}

#[allow(dead_code)]
fn windows_watchdog_asset() -> &'static WindowsWatchdogAsset {
    static ASSET: std::sync::OnceLock<WindowsWatchdogAsset> = std::sync::OnceLock::new();
    ASSET.get_or_init(|| {
        serde_json::from_str(include_str!("../../../shared/windows-node-health-watchdog.json"))
            .expect("valid shared/windows-node-health-watchdog.json")
    })
}

/// Renders the canonical Windows companion health watchdog script from
/// `shared/windows-node-health-watchdog.json` (the single source shared with
/// `src/node/installer.ts`). `state_dir` defaults to the executable's parent
/// directory for single-directory installs.
#[allow(dead_code)]
pub fn render_windows_health_watchdog_script(exe_path: &str, state_dir: Option<&str>) -> String {
    let asset = windows_watchdog_asset();
    let ps_quote = |s: &str| format!("'{}'", s.replace('\'', "''"));
    let base_dir = state_dir
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| windows_dirname_str(exe_path));
    let process_name = windows_basename_str(exe_path).replace('\'', "''");
    let lease_path = windows_join_path(base_dir, CONTROLLED_NODE_HEALTH_LEASE_FILE);
    let liveness_path = windows_join_path(base_dir, CONTROLLED_NODE_LIVENESS_LEASE_FILE);
    let state_path = windows_join_path(base_dir, CONTROLLED_NODE_HEALTH_WATCHDOG_STATE_FILE);
    let log_path = windows_join_path(base_dir, "health-watchdog.log");
    let upgrade_marker_path = windows_join_path(base_dir, WINDOWS_UPGRADE_TRANSACTION_FILE);
    let keep_disabled_path = windows_join_path(base_dir, "watchdog-keep-disabled");
    let max_age_s = asset.upgrade_marker_max_age_ms.to_string();
    let stale_s = asset.stale_seconds.to_string();
    let confirm_s = asset.minimum_confirm_ms.to_string();
    let resume_s = asset.resume_gap_ms.to_string();
    let reenable_s = if asset.reenable_disabled_task {
        "$true"
    } else {
        "$false"
    };
    let node_path_q = ps_quote(exe_path);
    let node_task_q = ps_quote(SERVICE_WINDOWS_TASK);
    let lease_q = ps_quote(&lease_path);
    let liveness_q = ps_quote(&liveness_path);
    let state_q = ps_quote(&state_path);
    let log_q = ps_quote(&log_path);
    let upgrade_q = ps_quote(&upgrade_marker_path);
    let keep_disabled_q = ps_quote(&keep_disabled_path);
    let product_q = ps_quote("imcodes-controlled-node-upgrade");
    let prefix_q = ps_quote("imcodes-node-upgrade-*");

    // Single-pass token substitution so paths containing `{{...}}` are never re-expanded.
    let tmpl = asset.template.as_str();
    let mut out = String::with_capacity(tmpl.len() + 512);
    let mut rest = tmpl;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start..];
        let Some(end) = after.find("}}") else {
            out.push_str(after);
            rest = "";
            break;
        };
        let token = &after[..end + 2];
        let value = match token {
            "{{NODE_PATH}}" => node_path_q.as_str(),
            "{{NODE_TASK}}" => node_task_q.as_str(),
            "{{LEASE_PATH}}" => lease_q.as_str(),
            "{{LIVENESS_PATH}}" => liveness_q.as_str(),
            "{{STATE_PATH}}" => state_q.as_str(),
            "{{LOG_PATH}}" => log_q.as_str(),
            "{{UPGRADE_MARKER_PATH}}" => upgrade_q.as_str(),
            "{{KEEP_DISABLED_MARKER_PATH}}" => keep_disabled_q.as_str(),
            "{{UPGRADE_MARKER_MAX_AGE_MS}}" => max_age_s.as_str(),
            "{{STALE_SECONDS}}" => stale_s.as_str(),
            "{{MINIMUM_CONFIRM_MS}}" => confirm_s.as_str(),
            "{{RESUME_GAP_MS}}" => resume_s.as_str(),
            "{{REENABLE_DISABLED_TASK}}" => reenable_s,
            "{{PROCESS_NAME}}" => process_name.as_str(),
            "{{UPGRADE_TX_VERSION}}" => "2",
            "{{UPGRADE_PRODUCT}}" => product_q.as_str(),
            "{{UPGRADE_TASK_PREFIX}}" => prefix_q.as_str(),
            _ => token,
        };
        out.push_str(value);
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    out
}

#[allow(dead_code)]
pub fn is_edge_owned_windows_task_xml(xml: &str) -> bool {
    extract_windows_task_command(xml).is_some_and(|cmd| {
        let base = windows_basename_str(&cmd).to_ascii_lowercase();
        matches!(
            base.as_str(),
            "imcodes-edge.exe" | "imcodes-edge" | "imcodes-node.exe" | "imcodes-node"
        )
    })
}

fn is_xsd_false(val: &str) -> bool {
    let t = val.trim();
    t.eq_ignore_ascii_case("false") || t == "0"
}

fn has_enabled_windows_boot_trigger(triggers_xml: &str) -> bool {
    let mut pos = 0usize;
    while let Some((rel_start, rel_end)) = find_xml_tag_block(&triggers_xml[pos..], "BootTrigger") {
        let block = &triggers_xml[pos + rel_start..pos + rel_end];
        pos += rel_end;
        let disabled = extract_xml_tag_inner(block, "Enabled").is_some_and(is_xsd_false);
        if !disabled {
            return true;
        }
    }
    false
}

fn upsert_windows_settings_tag(settings_block: &str, tag: &str, desired_block: &str) -> (String, bool) {
    if let Some((s, e)) = find_xml_tag_block(settings_block, tag) {
        if settings_block[s..e].trim() == desired_block.trim() {
            return (settings_block.to_string(), false);
        }
        let mut updated = settings_block.to_string();
        updated.replace_range(s..e, desired_block);
        return (updated, true);
    }
    if let Some(close_pos) = settings_block.rfind("</Settings>") {
        let mut updated = settings_block.to_string();
        updated.insert_str(close_pos, &format!("    {desired_block}\r\n  "));
        return (updated, true);
    }
    (settings_block.to_string(), false)
}

fn strip_xml_tag_blocks(input: &str, tag_name: &str) -> (String, bool) {
    let mut out = input.to_string();
    let mut removed = false;
    while let Some((s, e)) = find_xml_tag_block(&out, tag_name) {
        let mut rem_start = s;
        while rem_start > 0 && matches!(out.as_bytes()[rem_start - 1], b' ' | b'\t') {
            rem_start -= 1;
        }
        let mut rem_end = e;
        if out[rem_end..].starts_with("\r\n") {
            rem_end += 2;
        } else if out[rem_end..].starts_with('\n') {
            rem_end += 1;
        }
        out.replace_range(rem_start..rem_end, "");
        removed = true;
    }
    (out, removed)
}

/// Patches an edge-owned Windows Task Scheduler XML in place to align with the two-task
/// architecture (`src/node/installer.ts` — NO `<TimeTrigger>` on the main task!) while
/// preserving `<RegistrationInfo>`, `<Principals>`, and `<Actions>` verbatim:
/// - `<Triggers>`: `<BootTrigger>`, stripping any legacy `<TimeTrigger>`.
/// - `<Settings>`: `<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>`,
///   `<StartWhenAvailable>true</StartWhenAvailable>`, `<AllowStartOnDemand>true</AllowStartOnDemand>`,
///   `<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>`, and `<RestartOnFailure>` (`PT1M`, `1..=255`).
///
/// Refuses foreign tasks and explicitly disabled tasks (`<Settings>...<Enabled>false|0</Enabled>`).
/// Returns `None` when already compliant.
#[allow(dead_code)]
pub fn patch_windows_task_xml_keepalive(xml: &str) -> Option<String> {
    if !is_edge_owned_windows_task_xml(xml) {
        return None;
    }
    let settings_inner = extract_xml_tag_inner(xml, "Settings");
    if settings_inner.is_some_and(|s| extract_xml_tag_inner(s, "Enabled").is_some_and(is_xsd_false))
    {
        return None;
    }

    let mut out = xml.to_string();
    let mut changed = false;

    const BOOT_TRIGGER_XML: &str = "    <BootTrigger>\r\n      <Enabled>true</Enabled>\r\n    </BootTrigger>\r\n";

    if let Some((ts, te)) = find_xml_tag_block(&out, "Triggers") {
        let block = out[ts..te].to_string();
        let inner = extract_xml_tag_inner(&block, "Triggers").unwrap_or("");
        let (stripped_inner, stripped_time) = strip_xml_tag_blocks(inner, "TimeTrigger");
        let need_boot = !has_enabled_windows_boot_trigger(&stripped_inner);
        if stripped_time || need_boot {
            let mut next_inner = if block.trim_end().ends_with("/>") {
                String::new()
            } else {
                stripped_inner
            };
            if !next_inner.is_empty() && !next_inner.ends_with('\n') {
                next_inner.push_str("\r\n");
            }
            if need_boot {
                next_inner.push_str(BOOT_TRIGGER_XML);
            }
            let new_block = format!("<Triggers>\r\n{next_inner}  </Triggers>");
            out.replace_range(ts..te, &new_block);
            changed = true;
        }
    } else if let Some((ins_pos, _)) = find_xml_tag_block(&out, "Principals")
        .or_else(|| find_xml_tag_block(&out, "Settings"))
        .or_else(|| find_xml_tag_block(&out, "Actions"))
    {
        let new_block = format!("<Triggers>\r\n{BOOT_TRIGGER_XML}  </Triggers>\r\n  ");
        out.insert_str(ins_pos, &new_block);
        changed = true;
    }

    if let Some((ss, se)) = find_xml_tag_block(&out, "Settings") {
        let mut settings_block = out[ss..se].to_string();
        let mut settings_changed = false;
        let required_simple: &[(&str, &str)] = &[
            (
                "MultipleInstancesPolicy",
                "<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
            ),
            (
                "StartWhenAvailable",
                "<StartWhenAvailable>true</StartWhenAvailable>",
            ),
            (
                "AllowStartOnDemand",
                "<AllowStartOnDemand>true</AllowStartOnDemand>",
            ),
            (
                "ExecutionTimeLimit",
                "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
            ),
        ];
        for &(tag, desired) in required_simple {
            let existing = extract_xml_tag_inner(&settings_block, tag);
            let desired_val = extract_xml_tag_inner(desired, tag).unwrap_or("");
            if !existing.is_some_and(|v| v.trim() == desired_val) {
                let (next, c) = upsert_windows_settings_tag(&settings_block, tag, desired);
                settings_block = next;
                settings_changed |= c;
            }
        }
        let has_valid_restart = extract_xml_tag_inner(&settings_block, "RestartOnFailure")
            .is_some_and(|r| {
                extract_xml_tag_inner(r, "Interval")
                    .is_some_and(|v| v.trim().eq_ignore_ascii_case("PT1M"))
                    && extract_xml_tag_inner(r, "Count")
                        .and_then(|v| v.trim().parse::<u32>().ok())
                        .is_some_and(|n| (1..=WINDOWS_RESTART_ON_FAILURE_MAX_COUNT).contains(&n))
            });
        if !has_valid_restart {
            let desired_restart = "<RestartOnFailure>\r\n      <Interval>PT1M</Interval>\r\n      <Count>255</Count>\r\n    </RestartOnFailure>";
            let (next, c) = upsert_windows_settings_tag(
                &settings_block,
                "RestartOnFailure",
                desired_restart,
            );
            settings_block = next;
            settings_changed |= c;
        }
        if extract_xml_tag_inner(&settings_block, "Enabled").is_none() {
            let (next, c) = upsert_windows_settings_tag(
                &settings_block,
                "Enabled",
                "<Enabled>true</Enabled>",
            );
            settings_block = next;
            settings_changed |= c;
        }
        if settings_changed {
            out.replace_range(ss..se, &settings_block);
            changed = true;
        }
    } else if let Some((ins_pos, _)) = find_xml_tag_block(&out, "Actions") {
        let new_settings = "<Settings>\r\n    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\r\n    <StartWhenAvailable>true</StartWhenAvailable>\r\n    <AllowStartOnDemand>true</AllowStartOnDemand>\r\n    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\r\n    <RestartOnFailure>\r\n      <Interval>PT1M</Interval>\r\n      <Count>255</Count>\r\n    </RestartOnFailure>\r\n    <Enabled>true</Enabled>\r\n  </Settings>\r\n  ";
        out.insert_str(ins_pos, new_settings);
        changed = true;
    }

    changed.then_some(out)
}

#[allow(dead_code)]
pub fn windows_task_xml_needs_keepalive_backfill(xml: &str) -> bool {
    patch_windows_task_xml_keepalive(xml).is_some()
}

#[allow(dead_code)]
fn atomic_write_text_no_follow(path: &Path, content: &str, mode: u32) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err("refusing_symlink_target".to_string());
        }
    }
    let parent = path
        .parent()
        .ok_or_else(|| "missing_parent_dir".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("mkdir_parent:{e}"))?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("service");
    let tmp_path = parent.join(format!(
        ".{file_name}.{}.{}.tmp",
        current_pid(),
        uuid::Uuid::new_v4().simple()
    ));
    let res = (|| -> Result<(), String> {
        use std::io::Write;
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("create_tmp:{e}"))?;
        f.write_all(content.as_bytes())
            .map_err(|e| format!("write_tmp:{e}"))?;
        f.sync_all().map_err(|e| format!("sync_tmp:{e}"))?;
        drop(f);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(mode));
        }
        #[cfg(not(unix))]
        let _ = mode;
        fs::rename(&tmp_path, path).map_err(|e| format!("rename_tmp:{e}"))?;
        Ok(())
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    res
}

/// Testable helper: patches a single Linux systemd unit file in place (refusing missing,
/// symlinked, disabled/masked, or foreign units) and calls `daemon_reload` ONLY when the file
/// changed OR systemd reports `needs_reload()` (recovering from an earlier failed reload).
#[allow(dead_code)]
fn reconcile_linux_keepalive_file_with(
    unit_path: &Path,
    is_disabled_or_masked: bool,
    needs_reload: &dyn Fn() -> bool,
    daemon_reload: &dyn Fn() -> Result<(), String>,
) -> Result<bool, String> {
    if is_disabled_or_masked {
        return Ok(false);
    }
    let meta = match fs::symlink_metadata(unit_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("stat_unit:{e}")),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Ok(false);
    }
    let content = fs::read_to_string(unit_path).map_err(|e| format!("read_unit:{e}"))?;
    if !is_edge_owned_systemd_unit(&content) {
        return Ok(false);
    }
    let patched = patch_linux_systemd_unit_keepalive(&content);
    let file_changed = patched.is_some();
    if let Some(next) = patched {
        atomic_write_text_no_follow(unit_path, &next, 0o644)?;
    }
    if file_changed || needs_reload() {
        daemon_reload()?;
        return Ok(true);
    }
    Ok(false)
}

/// Testable helper: patches an existing macOS LaunchDaemon/LaunchAgent plist in place WITHOUT
/// calling `bootout`/`kickstart` on the active main service, and when `is_root` is true ensures
/// the companion watchdog plist is owned/patched (preserving custom keys) and loaded in launchd
/// (retrying bootstrap/kickstart when disk matches but watchdog is not loaded).
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
fn reconcile_macos_keepalive_files_with(
    main_plist_path: &Path,
    watchdog_plist_path: &Path,
    fallback_exe: &Path,
    fallback_state_dir: &Path,
    is_root: bool,
    main_externally_disabled_or_foreign: bool,
    watchdog_externally_disabled: bool,
    watchdog_loaded: &dyn Fn() -> bool,
    watchdog_matches_desired: &dyn Fn(&Path, &Path) -> bool,
    reload_watchdog: &dyn Fn(&[&str]) -> Result<(), String>,
) -> Result<(bool, bool), String> {
    if main_externally_disabled_or_foreign {
        return Ok((false, false));
    }
    let main_meta = match fs::symlink_metadata(main_plist_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((false, false)),
        Err(e) => return Err(format!("stat_main_plist:{e}")),
    };
    if main_meta.file_type().is_symlink() || !main_meta.is_file() {
        return Ok((false, false));
    }
    let main_xml =
        fs::read_to_string(main_plist_path).map_err(|e| format!("read_main_plist:{e}"))?;
    let main_owned = parse_plist_top_level_entries(&main_xml)
        .and_then(|(_, _, entries)| {
            entries
                .into_iter()
                .rev()
                .find(|e| e.key == "Label")
                .and_then(|e| {
                    plist_string_value(&main_xml[e.val_start..e.val_end]).map(str::to_string)
                })
        })
        .is_some_and(|label| label == SERVICE_MACOS_LABEL);
    if !main_owned || is_macos_plist_explicitly_disabled(&main_xml) {
        return Ok((false, false));
    }

    let mut main_patched = false;
    if let Some(patched) = patch_macos_launch_daemon_keepalive(&main_xml) {
        atomic_write_text_no_follow(main_plist_path, &patched, 0o644)?;
        main_patched = true;
    }

    let mut watchdog_updated = false;
    if is_root && !watchdog_externally_disabled {
        let wd_existing = match fs::symlink_metadata(watchdog_plist_path) {
            Ok(m) => {
                if m.file_type().is_symlink() || !m.is_file() {
                    return Ok((main_patched, false));
                }
                Some(
                    fs::read_to_string(watchdog_plist_path)
                        .map_err(|e| format!("read_watchdog_plist:{e}"))?,
                )
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(format!("stat_watchdog_plist:{e}")),
        };
        let watchdog_label = format!("{SERVICE_MACOS_LABEL}.watchdog");
        let (wd_exe, wd_state_dir) =
            extract_macos_plist_exe_and_state_dir(&main_xml, fallback_exe, fallback_state_dir);
        let mut wd_file_changed = false;
        if let Some(existing_xml) = wd_existing.as_deref() {
            let wd_owned = parse_plist_top_level_entries(existing_xml)
                .and_then(|(_, _, entries)| {
                    entries
                        .into_iter()
                        .rev()
                        .find(|e| e.key == "Label")
                        .and_then(|e| {
                            plist_string_value(&existing_xml[e.val_start..e.val_end])
                                .map(str::to_string)
                        })
                })
                .is_some_and(|label| label == watchdog_label);
            if !wd_owned || is_macos_plist_explicitly_disabled(existing_xml) {
                return Ok((main_patched, false));
            }
            if let Some(patched_wd) =
                patch_macos_watchdog_keepalive(existing_xml, &wd_exe, &wd_state_dir)
            {
                atomic_write_text_no_follow(watchdog_plist_path, &patched_wd, 0o644)?;
                wd_file_changed = true;
            }
        } else {
            let desired_wd = render_macos_watchdog_launch_daemon_plist(&wd_exe, &wd_state_dir);
            atomic_write_text_no_follow(watchdog_plist_path, &desired_wd, 0o644)?;
            wd_file_changed = true;
        }
        if wd_file_changed || !watchdog_loaded() || !watchdog_matches_desired(&wd_exe, &wd_state_dir)
        {
            let pending_marker = fallback_state_dir.join(KEEPALIVE_WATCHDOG_RELOAD_PENDING_FILE);
            let _ = atomic_write_text_no_follow(&pending_marker, "1", 0o600);
            let wd_target = format!("system/{watchdog_label}");
            let wd_plist_str = watchdog_plist_path.to_string_lossy();
            if watchdog_loaded() {
                if let Err(err) = reload_watchdog(&["bootout", &wd_target]) {
                    if watchdog_loaded() {
                        return Err(format!("watchdog_bootout_failed:{err}"));
                    }
                }
            }
            reload_watchdog(&["bootstrap", "system", wd_plist_str.as_ref()])?;
            reload_watchdog(&["kickstart", "-k", &wd_target])?;
            let _ = fs::remove_file(&pending_marker);
            watchdog_updated = true;
        } else if fallback_state_dir
            .join(KEEPALIVE_WATCHDOG_RELOAD_PENDING_FILE)
            .exists()
        {
            let pending_marker = fallback_state_dir.join(KEEPALIVE_WATCHDOG_RELOAD_PENDING_FILE);
            let wd_target = format!("system/{watchdog_label}");
            let wd_plist_str = watchdog_plist_path.to_string_lossy();
            if watchdog_loaded() {
                if let Err(err) = reload_watchdog(&["bootout", &wd_target]) {
                    if watchdog_loaded() {
                        return Err(format!("watchdog_bootout_failed:{err}"));
                    }
                }
            }
            reload_watchdog(&["bootstrap", "system", wd_plist_str.as_ref()])?;
            reload_watchdog(&["kickstart", "-k", &wd_target])?;
            let _ = fs::remove_file(&pending_marker);
            watchdog_updated = true;
        }
    }

    Ok((main_patched, watchdog_updated))
}

/// Non-disruptively backfills OS keepalive definitions on headless startup/upgrade.
/// Never restarts, boots out, or terminates the running main process.
pub fn reconcile_service_keepalive_on_startup(cfg: &EdgeConfig, current_exe: &Path) {
    if is_keepalive_reconcile_disabled_by_env()
        || is_keepalive_reconcile_paused_for_upgrade(&cfg.state_dir)
    {
        return;
    }
    #[cfg(test)]
    {
        let _ = (cfg, current_exe);
        return;
    }
    #[cfg(not(test))]
    {
        #[cfg(target_os = "linux")]
        {
            let _ = current_exe;
            let is_root = crate::config::is_effective_root();
            let (unit_path, is_user) = if is_root {
                (
                    PathBuf::from("/etc/systemd/system").join(SERVICE_LINUX_UNIT),
                    false,
                )
            } else if let Some(home) = std::env::var_os("HOME") {
                (
                    PathBuf::from(home)
                        .join(".config/systemd/user")
                        .join(SERVICE_LINUX_UNIT),
                    true,
                )
            } else {
                return;
            };
            let _ = cfg;
            let systemctl_base = |args: &[&str]| {
                let mut cmd = std::process::Command::new("systemctl");
                if is_user {
                    cmd.arg("--user");
                }
                cmd.args(args)
                    .stdin(std::process::Stdio::null())
                    .output()
            };
            let is_disabled_or_masked = systemctl_base(&["is-enabled", SERVICE_LINUX_UNIT])
                .ok()
                .is_some_and(|o| {
                    let s = String::from_utf8_lossy(&o.stdout);
                    let state = s.trim();
                    matches!(state, "disabled" | "masked" | "masked-runtime")
                });
            let needs_reload = || {
                systemctl_base(&["show", SERVICE_LINUX_UNIT, "-p", "NeedDaemonReload", "--value"])
                    .ok()
                    .is_some_and(|o| {
                        o.status.success() && String::from_utf8_lossy(&o.stdout).trim() == "yes"
                    })
            };
            match reconcile_linux_keepalive_file_with(
                &unit_path,
                is_disabled_or_masked,
                &needs_reload,
                &|| {
                    let out = systemctl_base(&["daemon-reload"])
                        .map_err(|e| format!("systemctl_daemon_reload:{e}"))?;
                    if !out.status.success() {
                        return Err(format!("systemctl_daemon_reload_status:{}", out.status));
                    }
                    Ok(())
                },
            ) {
                Ok(true) => eprintln!(
                    "imcodes-edge: backfilled keepalive settings in {}",
                    unit_path.display()
                ),
                Ok(false) => {}
                Err(err) => eprintln!(
                    "imcodes-edge: warning: keepalive backfill failed for {}: {err}",
                    unit_path.display()
                ),
            }
            if is_user
                && !is_disabled_or_masked
                && fs::symlink_metadata(&unit_path)
                    .is_ok_and(|m| !m.file_type().is_symlink() && m.is_file())
                && fs::read_to_string(&unit_path)
                    .is_ok_and(|c| is_edge_owned_systemd_unit(&c))
            {
                let uid = unsafe { libc::geteuid() } as u32;
                let linger_ok = std::process::Command::new("loginctl")
                    .args(["show-user", &uid.to_string(), "-p", "Linger"])
                    .output()
                    .ok()
                    .is_some_and(|o| {
                        o.status.success()
                            && String::from_utf8_lossy(&o.stdout).contains("Linger=yes")
                    });
                if !linger_ok {
                    let _ = std::process::Command::new("loginctl")
                        .args(["enable-linger", &uid.to_string()])
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .status();
                }
                if let Err(err) = reconcile_linux_user_crontab_with(
                    uid,
                    SERVICE_LINUX_UNIT,
                    &|| {
                        let out = std::process::Command::new("crontab")
                            .arg("-l")
                            .stdin(std::process::Stdio::null())
                            .output()
                            .map_err(|e| format!("crontab_exec:{e}"))?;
                        if out.status.success() {
                            Ok(String::from_utf8_lossy(&out.stdout).into_owned())
                        } else {
                            Err(String::from_utf8_lossy(&out.stderr).into_owned())
                        }
                    },
                    &|next_cron| {
                        use std::io::Write;
                        let mut child = std::process::Command::new("crontab")
                            .arg("-")
                            .stdin(std::process::Stdio::piped())
                            .stdout(std::process::Stdio::null())
                            .stderr(std::process::Stdio::piped())
                            .spawn()
                            .map_err(|e| format!("crontab_write_exec:{e}"))?;
                        if let Some(mut stdin) = child.stdin.take() {
                            stdin
                                .write_all(next_cron.as_bytes())
                                .map_err(|e| format!("crontab_write_stdin:{e}"))?;
                        }
                        let out = child
                            .wait_with_output()
                            .map_err(|e| format!("crontab_write_wait:{e}"))?;
                        if !out.status.success() {
                            return Err(format!("crontab_write_status:{}", out.status));
                        }
                        Ok(())
                    },
                ) {
                    eprintln!(
                        "imcodes-edge: warning: user crontab keepalive skipped: {err}"
                    );
                }
            }
        }

        #[cfg(target_os = "macos")]
        {
            let is_root = crate::config::is_effective_root();
            let dir = if is_root {
                PathBuf::from("/Library/LaunchDaemons")
            } else if let Some(home) = std::env::var_os("HOME") {
                PathBuf::from(home).join("Library").join("LaunchAgents")
            } else {
                return;
            };
            let main_plist = dir.join(format!("{SERVICE_MACOS_LABEL}.plist"));
            let wd_plist = dir.join(format!("{SERVICE_MACOS_LABEL}.watchdog.plist"));
            let watchdog_label = format!("{SERVICE_MACOS_LABEL}.watchdog");
            let domain = if is_root {
                "system".to_string()
            } else {
                let uid = unsafe { libc::geteuid() } as u32;
                format!("gui/{uid}")
            };
            let disabled_out = std::process::Command::new("/bin/launchctl")
                .args(["print-disabled", &domain])
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
                .unwrap_or_default();
            let main_print = std::process::Command::new("/bin/launchctl")
                .args(["print", &format!("{domain}/{SERVICE_MACOS_LABEL}")])
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
                .unwrap_or_default();
            let main_externally_disabled_or_foreign =
                is_macos_launchd_service_disabled(&disabled_out, SERVICE_MACOS_LABEL)
                    || !launchctl_print_path_matches(&main_print, &main_plist);
            let wd_externally_disabled =
                is_macos_launchd_service_disabled(&disabled_out, &watchdog_label);
            let watchdog_print = || {
                std::process::Command::new("/bin/launchctl")
                    .args(["print", &format!("system/{watchdog_label}")])
                    .stdin(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .output()
                    .ok()
                    .filter(|o| o.status.success())
                    .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
            };
            let watchdog_loaded = || watchdog_print().is_some();
            let watchdog_matches_desired = |exe: &Path, state_dir: &Path| {
                watchdog_print()
                    .is_some_and(|out| launchctl_print_matches_watchdog(&out, &wd_plist, exe, state_dir))
            };
            match reconcile_macos_keepalive_files_with(
                &main_plist,
                &wd_plist,
                current_exe,
                &cfg.state_dir,
                is_root,
                main_externally_disabled_or_foreign,
                wd_externally_disabled,
                &watchdog_loaded,
                &watchdog_matches_desired,
                &|args| {
                    let out = std::process::Command::new("/bin/launchctl")
                        .args(args)
                        .stdin(std::process::Stdio::null())
                        .output()
                        .map_err(|e| format!("launchctl_exec:{e}"))?;
                    if !out.status.success() {
                        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                        return Err(format!("launchctl_status:{}:{stderr}", out.status));
                    }
                    Ok(())
                },
            ) {
                Ok((main_patched, wd_updated)) => {
                    if main_patched {
                        eprintln!(
                            "imcodes-edge: backfilled keepalive settings in {}",
                            main_plist.display()
                        );
                    }
                    if wd_updated {
                        eprintln!(
                            "imcodes-edge: reconciled companion watchdog {}",
                            wd_plist.display()
                        );
                    }
                }
                Err(err) => {
                    eprintln!("imcodes-edge: warning: macOS keepalive backfill failed: {err}");
                }
            }
        }

        #[cfg(target_os = "windows")]
        {
            let current_exe_str = current_exe.to_string_lossy().into_owned();
            let state_dir_str = cfg.state_dir.to_string_lossy().into_owned();
            let cred_str = cfg.credential_path.to_string_lossy().into_owned();
            let (default_state_path, default_cred_path) =
                crate::config::resolve_default_edge_paths(None, None);
            let default_state_str = default_state_path.to_string_lossy().into_owned();
            let default_cred_str = default_cred_path.to_string_lossy().into_owned();
            let script_dir = if !state_dir_str.trim().is_empty() {
                cfg.state_dir.as_path()
            } else {
                current_exe.parent().unwrap_or(cfg.state_dir.as_path())
            };
            let keep_disabled = script_dir.join("watchdog-keep-disabled").exists();
            let script_path = script_dir.join(&windows_watchdog_asset().script_name);
            let res = reconcile_windows_keepalive_with(
                &current_exe_str,
                &state_dir_str,
                &cred_str,
                &default_state_str,
                &default_cred_str,
                keep_disabled,
                &query_windows_task_xml_via_com,
                &|| fs::read_to_string(&script_path).ok(),
                &|script| atomic_write_text_no_follow(&script_path, script, 0o644),
                &|wd_xml| {
                    let tmp_wd_xml = cfg.state_dir.join(format!(
                        ".{}.keepalive.{}.xml",
                        crate::upgrade::WINDOWS_WATCHDOG_TASK,
                        current_pid()
                    ));
                    fs::create_dir_all(&cfg.state_dir).map_err(|e| format!("mkdir_state:{e}"))?;
                    fs::write(&tmp_wd_xml, encode_utf16le_bom(wd_xml))
                        .map_err(|e| format!("write_wd_xml:{e}"))?;
                    let r = run_schtasks_checked(
                        &[
                            "/Create",
                            "/TN",
                            crate::upgrade::WINDOWS_WATCHDOG_TASK,
                            "/XML",
                            &tmp_wd_xml.to_string_lossy(),
                            "/F",
                        ],
                        "schtasks_watchdog_backfill_failed",
                    );
                    let _ = fs::remove_file(&tmp_wd_xml);
                    r
                },
                &|| {
                    run_schtasks_checked(
                        &["/Change", "/TN", crate::upgrade::WINDOWS_WATCHDOG_TASK, "/ENABLE"],
                        "schtasks_watchdog_reenable_failed",
                    )
                },
                &|patched| {
                    let tmp_xml = cfg.state_dir.join(format!(
                        ".{SERVICE_WINDOWS_TASK}.keepalive.{}.xml",
                        current_pid()
                    ));
                    fs::create_dir_all(&cfg.state_dir).map_err(|e| format!("mkdir_state:{e}"))?;
                    fs::write(&tmp_xml, encode_utf16le_bom(patched))
                        .map_err(|e| format!("write_tmp_xml:{e}"))?;
                    let r = run_schtasks_checked(
                        &[
                            "/Create",
                            "/TN",
                            SERVICE_WINDOWS_TASK,
                            "/XML",
                            &tmp_xml.to_string_lossy(),
                            "/F",
                        ],
                        "schtasks_keepalive_backfill_failed",
                    );
                    let _ = fs::remove_file(&tmp_xml);
                    r
                },
            );
            match res {
                Ok((main_updated, wd_updated)) => {
                    if wd_updated {
                        eprintln!(
                            "imcodes-edge: reconciled Windows companion watchdog {}",
                            crate::upgrade::WINDOWS_WATCHDOG_TASK
                        );
                    }
                    if main_updated {
                        eprintln!(
                            "imcodes-edge: backfilled keepalive settings for Windows task {SERVICE_WINDOWS_TASK}"
                        );
                    }
                }
                Err(err) => {
                    eprintln!(
                        "imcodes-edge: warning: Windows keepalive backfill failed: {err}"
                    );
                }
            }
        }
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
        assert!(unit.contains("StartLimitIntervalSec=0"));
        assert!(unit.contains("Type=simple"));
        assert!(unit.contains("Restart=always"));
        assert!(unit.contains("RestartSec=5"));
        assert!(unit.contains("WatchdogSec=180"));
        assert!(unit.contains("NotifyAccess=all"));
        assert!(unit.contains("OOMPolicy=continue"));
        assert!(unit.contains("ExecStart=/opt/imcodes/imcodes-edge --headless --credential /etc/imcodes/node/credential.json"));

        let plist = render_macos_launch_daemon_plist(&bin, &cred, &state);
        assert!(plist.contains(&format!("<string>{SERVICE_MACOS_LABEL}</string>")));
        assert!(plist.contains("<key>RunAtLoad</key>"));
        assert!(plist.contains("<key>KeepAlive</key>"));
        assert!(plist.contains("<key>ThrottleInterval</key>\n<integer>5</integer>"));

        let xml = render_windows_scheduled_task_xml(
            Path::new(r"C:\ProgramData\IM.codes\imcodes-edge.exe"),
            Path::new(r"C:\ProgramData\IM.codes\node\credential.json"),
            Path::new(r"C:\ProgramData\IM.codes\node"),
        );
        assert!(xml.contains(&format!("\\{SERVICE_WINDOWS_TASK}")));
        assert!(xml.contains("<BootTrigger>"));
        assert!(!xml.contains("<TimeTrigger>"));
        assert!(xml.contains("<StartWhenAvailable>true</StartWhenAvailable>"));
        assert!(xml.contains("<AllowStartOnDemand>true</AllowStartOnDemand>"));
        assert!(xml.contains("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>"));
        assert!(xml.contains("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
        assert!(xml.contains("<RestartOnFailure>"));
        assert!(xml.contains("<Count>255</Count>"));
        let utf16 = encode_utf16le_bom(&xml);
        assert_eq!(&utf16[0..2], &[0xFF, 0xFE]);
    }

    #[test]
    fn keepalive_reconcile_env_guard_blocks_probe_and_skip() {
        assert!(should_skip_keepalive_reconcile(Some("1"), None));
        assert!(should_skip_keepalive_reconcile(None, Some("1")));
        assert!(should_skip_keepalive_reconcile(Some("1"), Some("1")));
        assert!(!should_skip_keepalive_reconcile(None, None));
        assert!(!should_skip_keepalive_reconcile(Some("0"), Some("0")));

        // Deferred startup wait runs immediately when unpaused, waits until pause clears,
        // and aborts cleanly on shutdown or timeout.
        assert!(wait_for_keepalive_pause_clear_with(&|| false, &|| false, &|| panic!("no sleep"), 3));
        let polls = std::cell::Cell::new(0usize);
        assert!(wait_for_keepalive_pause_clear_with(
            &|| polls.get() < 2,
            &|| false,
            &|| polls.set(polls.get() + 1),
            5
        ));
        assert_eq!(polls.get(), 2);
        assert!(!wait_for_keepalive_pause_clear_with(&|| true, &|| true, &|| {}, 5));
        assert!(!wait_for_keepalive_pause_clear_with(&|| true, &|| false, &|| {}, 2));
    }

    #[test]
    fn linux_keepalive_patcher_backfills_dedups_and_respects_ownership() {
        let fresh = render_linux_systemd_unit(
            Path::new("/usr/local/bin/imcodes-edge"),
            Path::new("/etc/imcodes/cred.json"),
            Path::new("/var/lib/imcodes"),
        );
        assert!(patch_linux_systemd_unit_keepalive(&fresh).is_none());

        let legacy = "[Unit]\nDescription=IM.codes Agent\nAfter=network-online.target\nStartLimitInterval=10\nStartLimitIntervalSec=30\n\n[Service]\nType=simple\nExecStart=/usr/local/bin/edge-ctl --headless --credential /c --state-dir /s --custom-flag\nRestart=on-failure\nRestart=no\nEnvironment=FOO=bar\n\n[Install]\nWantedBy=multi-user.target\n";
        let patched = patch_linux_systemd_unit_keepalive(legacy).expect("should patch legacy unit");
        assert_eq!(patched.matches("StartLimitIntervalSec=").count(), 1);
        assert!(!patched.contains("StartLimitInterval="));
        assert!(patched.contains("StartLimitIntervalSec=0\n"));
        assert_eq!(patched.matches("Restart=").count(), 1);
        assert!(patched.contains("Restart=always\n"));
        assert!(patched.contains("RestartSec=5\n"));
        assert!(patched.contains("WatchdogSec=180\n"));
        assert!(patched.contains("OOMPolicy=continue\n"));
        assert!(patched.contains("ExecStart=/usr/local/bin/edge-ctl --headless --credential /c --state-dir /s --custom-flag\n"));
        assert!(patched.contains("Environment=FOO=bar\n"));
        assert!(patch_linux_systemd_unit_keepalive(&patched).is_none());

        // Foreign unit untouched.
        let foreign = "[Unit]\nDescription=My Custom Daemon\n\n[Service]\nExecStart=/usr/bin/myapp\nRestart=no\n";
        assert!(patch_linux_systemd_unit_keepalive(foreign).is_none());
    }

    #[test]
    fn linux_user_crontab_watchdog_merge_is_idempotent_and_preserves_entries() {
        let base = "0 3 * * * /usr/bin/backup.sh\n";
        let added = merge_linux_user_crontab_watchdog(base, 1000, SERVICE_LINUX_UNIT)
            .expect("should add watchdog line");
        assert!(added.contains("0 3 * * * /usr/bin/backup.sh\n"));
        assert!(added.contains("systemctl start user@1000.service"));
        assert!(added.contains("systemctl --user show-environment"));
        assert!(added.contains("is-enabled --quiet edge-ctl.service"));
        assert!(added.contains("is-failed --quiet edge-ctl.service"));
        assert!(added.contains(LINUX_USER_CRONTAB_WATCHDOG_MARKER));
        assert!(merge_linux_user_crontab_watchdog(&added, 1000, SERVICE_LINUX_UNIT).is_none());

        let stale = format!(
            "0 3 * * * /usr/bin/backup.sh\n* * * * * old cmd {LINUX_USER_CRONTAB_WATCHDOG_MARKER}\n"
        );
        let refreshed = merge_linux_user_crontab_watchdog(&stale, 1000, SERVICE_LINUX_UNIT)
            .expect("should refresh stale marker line");
        assert_eq!(
            refreshed.matches(LINUX_USER_CRONTAB_WATCHDOG_MARKER).count(),
            1
        );
        assert!(!refreshed.contains("old cmd"));

        // Missing crontab initializes watchdog; real read error MUST NOT overwrite crontab.
        let writes = std::cell::RefCell::new(Vec::<String>::new());
        assert!(reconcile_linux_user_crontab_with(
            1000,
            SERVICE_LINUX_UNIT,
            &|| Err("no crontab for imtest\n".to_string()),
            &|next| {
                writes.borrow_mut().push(next.to_string());
                Ok(())
            },
        )
        .unwrap());
        assert_eq!(writes.borrow().len(), 1);
        let err = reconcile_linux_user_crontab_with(
            1000,
            SERVICE_LINUX_UNIT,
            &|| Err("crontab: permission denied".to_string()),
            &|next| {
                writes.borrow_mut().push(next.to_string());
                Ok(())
            },
        )
        .unwrap_err();
        assert!(err.contains("crontab_read_failed"));
        assert_eq!(writes.borrow().len(), 1);
    }

    #[test]
    fn macos_keepalive_patcher_handles_legacy_foreign_and_disabled_plists() {
        let fresh = render_macos_launch_daemon_plist(
            Path::new("/usr/local/bin/imcodes-edge"),
            Path::new("/Library/Application Support/imcodes-node/cred.json"),
            Path::new("/Library/Application Support/imcodes-node"),
        );
        assert!(patch_macos_launch_daemon_keepalive(&fresh).is_none());

        let legacy = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key>\n  <string>{SERVICE_MACOS_LABEL}</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>/usr/local/bin/imcodes-edge</string>\n  </array>\n  <key>EnvironmentVariables</key>\n  <dict>\n    <key>KEEP_ME</key>\n    <string>yes</string>\n  </dict>\n  <key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>\n  <key>RunAtLoad</key>\n  <false/>\n  <key>ThrottleInterval</key>\n  <integer>30</integer>\n</dict>\n</plist>\n"
        );
        let patched =
            patch_macos_launch_daemon_keepalive(&legacy).expect("should patch legacy plist");
        assert!(patched.contains("<key>RunAtLoad</key>\n  <true/>"));
        assert!(patched.contains("<key>KeepAlive</key>\n  <true/>"));
        assert!(patched.contains("<key>ThrottleInterval</key>\n  <integer>5</integer>"));
        assert!(patched.contains("<key>KEEP_ME</key>\n    <string>yes</string>"));
        assert!(patch_macos_launch_daemon_keepalive(&patched).is_none());

        let disabled = legacy.replace("</dict>\n</plist>", "  <key>Disabled</key>\n  <true/>\n</dict>\n</plist>");
        assert!(is_macos_plist_explicitly_disabled(&disabled));
        assert!(patch_macos_launch_daemon_keepalive(&disabled).is_none());

        assert!(is_macos_launchd_service_disabled(
            &format!("\"{SERVICE_MACOS_LABEL}\" => disabled\n"),
            SERVICE_MACOS_LABEL
        ));
        assert!(!is_macos_launchd_service_disabled(
            &format!("\"{SERVICE_MACOS_LABEL}\" => enabled\n"),
            SERVICE_MACOS_LABEL
        ));
        assert!(launchctl_print_path_matches(
            "system/cc.imcodes.node = {\n\tpath = /Library/LaunchDaemons/cc.imcodes.node.plist\n}",
            Path::new("/Library/LaunchDaemons/cc.imcodes.node.plist")
        ));
        assert!(!launchctl_print_path_matches(
            "system/cc.imcodes.node = {\n\tpath = /tmp/foreign.plist\n}",
            Path::new("/Library/LaunchDaemons/cc.imcodes.node.plist")
        ));

        // Stale StartInterval (300s vs 60s) or mismatched explicit `program =` must trigger reload.
        let wd_plist_path = Path::new("/Library/LaunchDaemons/cc.imcodes.node.watchdog.plist");
        let wd_exe = Path::new("/opt/imcodes/imcodes-edge");
        let wd_state = Path::new("/var/imcodes");
        let good_wd_print = "system/cc.imcodes.node.watchdog = {\n\tpath = /Library/LaunchDaemons/cc.imcodes.node.watchdog.plist\n\tprogram = /opt/imcodes/imcodes-edge\n\trun interval = 60 seconds\n\targuments = {\n\t\t/opt/imcodes/imcodes-edge\n\t\t--health-watchdog\n\t\t--state-dir\n\t\t/var/imcodes\n\t}\n}\n";
        assert!(launchctl_print_matches_watchdog(good_wd_print, wd_plist_path, wd_exe, wd_state));
        let stale_interval_print = good_wd_print.replace("run interval = 60 seconds", "run interval = 300 seconds");
        assert!(!launchctl_print_matches_watchdog(&stale_interval_print, wd_plist_path, wd_exe, wd_state));
        let stale_program_print = good_wd_print.replace("program = /opt/imcodes/imcodes-edge", "program = /old/imcodes-edge");
        assert!(!launchctl_print_matches_watchdog(&stale_program_print, wd_plist_path, wd_exe, wd_state));

        // Watchdog patcher preserves custom keys while enforcing ProgramArguments, RunAtLoad, and StartInterval=60.
        let main_amp = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key>\n  <string>{SERVICE_MACOS_LABEL}</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>/opt/A&amp;B/imcodes-edge</string>\n    <string>--state-dir</string>\n    <string>/var/A&amp;B/state</string>\n  </array>\n</dict>\n</plist>\n"
        );
        let (parsed_exe, parsed_state) = extract_macos_plist_exe_and_state_dir(
            &main_amp,
            Path::new("/fallback/edge"),
            Path::new("/fallback/state"),
        );
        assert_eq!(parsed_exe, PathBuf::from("/opt/A&B/imcodes-edge"));
        assert_eq!(parsed_state, PathBuf::from("/var/A&B/state"));
        let rendered_amp_wd = render_macos_watchdog_launch_daemon_plist(&parsed_exe, &parsed_state);
        assert!(rendered_amp_wd.contains("<string>/opt/A&amp;B/imcodes-edge</string>"));
        assert!(!rendered_amp_wd.contains("&amp;amp;"));
        assert_eq!(
            extract_macos_plist_program_args(&rendered_amp_wd),
            vec![
                "/opt/A&B/imcodes-edge".to_string(),
                "--health-watchdog".to_string(),
                "--state-dir".to_string(),
                "/var/A&B/state".to_string(),
            ]
        );

        let custom_wd = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key>\n  <string>{SERVICE_MACOS_LABEL}.watchdog</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>/stale/old-edge</string>\n    <string>--health-watchdog</string>\n    <string>--state-dir</string>\n    <string>/stale/state</string>\n  </array>\n  <key>EnvironmentVariables</key>\n  <dict><key>CUSTOM</key><string>1</string></dict>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>StartInterval</key>\n  <integer>60</integer>\n</dict>\n</plist>\n"
        );
        let patched_wd =
            patch_macos_watchdog_keepalive(&custom_wd, &parsed_exe, &parsed_state)
                .expect("should repair stale ProgramArguments");
        assert!(patched_wd.contains("<key>CUSTOM</key><string>1</string>"));
        assert!(patched_wd.contains("<string>/opt/A&amp;B/imcodes-edge</string>"));
        assert!(!patched_wd.contains("/stale/old-edge"));
        assert!(patched_wd.contains("<key>RunAtLoad</key>\n  <true/>"));
        assert!(patched_wd.contains("<key>StartInterval</key>\n  <integer>60</integer>"));
        assert!(patch_macos_watchdog_keepalive(&patched_wd, &parsed_exe, &parsed_state).is_none());

        let foreign = fresh.replace(SERVICE_MACOS_LABEL, "com.example.other");
        assert!(patch_macos_launch_daemon_keepalive(&foreign).is_none());

        let watchdog_label = format!("{SERVICE_MACOS_LABEL}.watchdog");
        let watchdog = fresh.replace(SERVICE_MACOS_LABEL, &watchdog_label);
        assert!(patch_macos_launch_daemon_keepalive(&watchdog).is_none());
    }

    #[test]
    fn windows_keepalive_patcher_backfills_preserves_actions_and_rejects_foreign_or_disabled() {
        let fresh = render_windows_scheduled_task_xml(
            Path::new(r"C:\ProgramData\IM.codes\imcodes-edge.exe"),
            Path::new(r"C:\ProgramData\IM.codes\node\credential.json"),
            Path::new(r"C:\ProgramData\IM.codes\node"),
        );
        assert!(!windows_task_xml_needs_keepalive_backfill(&fresh));
        assert!(patch_windows_task_xml_keepalive(&fresh).is_none());

        let legacy = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-16\"?>\r\n<Task version=\"1.2\">\r\n  <RegistrationInfo><URI>\\{SERVICE_WINDOWS_TASK}</URI></RegistrationInfo>\r\n  <Triggers>\r\n    <BootTrigger><Enabled>true</Enabled></BootTrigger>\r\n  </Triggers>\r\n  <Settings>\r\n    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\r\n    <ExecutionTimeLimit>PT72H</ExecutionTimeLimit>\r\n    <Enabled>true</Enabled>\r\n  </Settings>\r\n  <Actions><Exec><Command>C:\\Custom\\imcodes-edge.exe</Command><Arguments>--headless --custom</Arguments></Exec></Actions>\r\n</Task>\r\n"
        );
        assert!(windows_task_xml_needs_keepalive_backfill(&legacy));
        let patched = patch_windows_task_xml_keepalive(&legacy).expect("should patch legacy xml");
        assert!(patched.contains("<BootTrigger>"));
        assert!(!patched.contains("<TimeTrigger>"));
        assert!(patched.contains("<StartWhenAvailable>true</StartWhenAvailable>"));
        assert!(patched.contains("<AllowStartOnDemand>true</AllowStartOnDemand>"));
        assert!(patched.contains("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
        assert!(patched.contains("<RestartOnFailure>"));
        assert!(patched.contains("<Count>255</Count>"));
        assert!(!patched.contains("<Count>999</Count>"));
        assert!(patched.contains("<Command>C:\\Custom\\imcodes-edge.exe</Command>"));
        assert!(patched.contains("<Arguments>--headless --custom</Arguments>"));
        assert!(!windows_task_xml_needs_keepalive_backfill(&patched));

        // Count > 255 is invalid per Windows Task Scheduler schema and must be corrected to 255.
        let bad_count = patched.replace("<Count>255</Count>", "<Count>999</Count>");
        assert!(windows_task_xml_needs_keepalive_backfill(&bad_count));
        let fixed_count = patch_windows_task_xml_keepalive(&bad_count).expect("fix Count>255");
        assert!(fixed_count.contains("<Count>255</Count>"));

        // XSD numeric boolean <Enabled>0</Enabled> must be treated as disabled on Settings and BootTrigger.
        let num_disabled_settings = legacy.replace(
            "<Enabled>true</Enabled>\r\n  </Settings>",
            "<Enabled>0</Enabled>\r\n  </Settings>",
        );
        assert!(!windows_task_xml_needs_keepalive_backfill(&num_disabled_settings));
        assert!(patch_windows_task_xml_keepalive(&num_disabled_settings).is_none());
        let num_disabled_boot = patched.replace(
            "<BootTrigger><Enabled>true</Enabled></BootTrigger>",
            "<BootTrigger><Enabled>0</Enabled></BootTrigger>",
        );
        assert!(windows_task_xml_needs_keepalive_backfill(&num_disabled_boot));

        // Legacy main task whose ONLY defect is a process-level PT1M <TimeTrigger> must have it stripped.
        let only_legacy_time = patched.replace(
            "</Triggers>",
            "    <TimeTrigger>\r\n      <StartBoundary>2026-07-14T11:37:00</StartBoundary>\r\n      <Repetition><Interval>PT1M</Interval></Repetition>\r\n    </TimeTrigger>\r\n  </Triggers>",
        );
        assert!(windows_task_xml_needs_keepalive_backfill(&only_legacy_time));
        let stripped = patch_windows_task_xml_keepalive(&only_legacy_time).expect("strip legacy TimeTrigger");
        assert!(!stripped.contains("<TimeTrigger>"));
        assert!(stripped.contains("<BootTrigger>"));
        assert!(stripped.contains("<Command>C:\\Custom\\imcodes-edge.exe</Command>"));
        assert!(!windows_task_xml_needs_keepalive_backfill(&stripped));

        // Foreign task reusing URI name `imcodes-node` must be rejected.
        let hijacked_uri = legacy.replace(r"C:\Custom\imcodes-edge.exe", r"C:\Evil\other.exe");
        assert!(!is_edge_owned_windows_task_xml(&hijacked_uri));
        assert!(patch_windows_task_xml_keepalive(&hijacked_uri).is_none());

        // Foreign wrapper binary containing `imcodes-edge` as substring must be rejected.
        let substring_bin = legacy.replace(r"C:\Custom\imcodes-edge.exe", r"C:\Evil\imcodes-edge-wrapper.exe");
        assert!(!is_edge_owned_windows_task_xml(&substring_bin));
        assert!(patch_windows_task_xml_keepalive(&substring_bin).is_none());

        let disabled = legacy.replace("<Enabled>true</Enabled>\r\n  </Settings>", "<Enabled>false</Enabled>\r\n  </Settings>");
        assert!(!windows_task_xml_needs_keepalive_backfill(&disabled));
        assert!(patch_windows_task_xml_keepalive(&disabled).is_none());

        let foreign = legacy
            .replace(SERVICE_WINDOWS_TASK, "Some Other Task")
            .replace("imcodes-edge.exe", "other-app.exe");
        assert!(!windows_task_xml_needs_keepalive_backfill(&foreign));
        assert!(patch_windows_task_xml_keepalive(&foreign).is_none());
    }

    #[test]
    fn reconcile_helpers_patch_in_place_without_disrupting_main_and_reject_symlinks() {
        let dir = std::env::temp_dir().join(format!("imcodes_keepalive_reconcile_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        // Linux: first reload fails after disk write; second startup retries via needs_reload; third is idempotent.
        let unit_path = dir.join(SERVICE_LINUX_UNIT);
        let legacy_unit = "[Unit]\nDescription=IM.codes Agent\n\n[Service]\nExecStart=/opt/imcodes-edge --headless --credential /c --state-dir /s\nRestart=on-failure\n";
        fs::write(&unit_path, legacy_unit).unwrap();
        let reloads = std::cell::Cell::new(0usize);
        let err = reconcile_linux_keepalive_file_with(
            &unit_path,
            false,
            &|| false,
            &|| {
                reloads.set(reloads.get() + 1);
                Err("transient_reload_failure".to_string())
            },
        )
        .unwrap_err();
        assert!(err.contains("transient_reload_failure"));
        assert_eq!(reloads.get(), 1);
        // Retry with file already patched on disk, systemd reports NeedDaemonReload=yes.
        assert!(reconcile_linux_keepalive_file_with(
            &unit_path,
            false,
            &|| true,
            &|| {
                reloads.set(reloads.get() + 1);
                Ok(())
            },
        )
        .unwrap());
        assert_eq!(reloads.get(), 2);
        // Now idempotent.
        assert!(!reconcile_linux_keepalive_file_with(
            &unit_path,
            false,
            &|| false,
            &|| {
                reloads.set(reloads.get() + 1);
                Ok(())
            },
        )
        .unwrap());
        assert_eq!(reloads.get(), 2);
        // Explicitly disabled/masked unit skipped even if legacy.
        fs::write(&unit_path, legacy_unit).unwrap();
        assert!(!reconcile_linux_keepalive_file_with(
            &unit_path,
            true,
            &|| true,
            &|| {
                reloads.set(reloads.get() + 1);
                Ok(())
            },
        )
        .unwrap());
        assert_eq!(reloads.get(), 2);

        // macOS: patches main plist without touching launchctl for main, creates/reloads ONLY watchdog,
        // and retries bootstrap when disk matches but watchdog is not loaded.
        let main_plist = dir.join(format!("{SERVICE_MACOS_LABEL}.plist"));
        let wd_plist = dir.join(format!("{SERVICE_MACOS_LABEL}.watchdog.plist"));
        let legacy_plist = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key>\n  <string>{SERVICE_MACOS_LABEL}</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>/usr/local/bin/imcodes-edge</string>\n    <string>--state-dir</string>\n    <string>{}</string>\n  </array>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n</dict>\n</plist>\n",
            dir.display()
        );
        fs::write(&main_plist, &legacy_plist).unwrap();
        let launchctl_calls: std::cell::RefCell<Vec<Vec<String>>> =
            std::cell::RefCell::new(Vec::new());
        let (main_patched, wd_updated) = reconcile_macos_keepalive_files_with(
            &main_plist,
            &wd_plist,
            Path::new("/fallback/imcodes-edge"),
            Path::new("/fallback/state"),
            true,
            false,
            false,
            &|| false,
            &|_exe, _state| false,
            &|args| {
                launchctl_calls
                    .borrow_mut()
                    .push(args.iter().map(|s| s.to_string()).collect());
                Ok(())
            },
        )
        .unwrap();
        assert!(main_patched);
        assert!(wd_updated);
        let wd_written = fs::read_to_string(&wd_plist).unwrap();
        assert!(wd_written.contains("/usr/local/bin/imcodes-edge"));
        assert!(!wd_written.contains("/fallback/imcodes-edge"));
        let calls = launchctl_calls.borrow();
        assert!(calls.iter().all(|args| {
            args.iter().any(|a| a.contains(".watchdog"))
                || (args.first().map(String::as_str) == Some("bootstrap")
                    && args.last().is_some_and(|a| a.contains(".watchdog.plist")))
        }));
        assert!(calls
            .iter()
            .all(|args| !args.iter().any(|a| a == &format!("system/{SERVICE_MACOS_LABEL}"))));
        drop(calls);

        // Retry when watchdog file already matches on disk but bootstrap previously failed (not loaded).
        let retry_err = reconcile_macos_keepalive_files_with(
            &main_plist,
            &wd_plist,
            Path::new("/fallback/imcodes-edge"),
            Path::new("/fallback/state"),
            true,
            false,
            false,
            &|| false,
            &|_exe, _state| false,
            &|args| {
                if args.first() == Some(&"bootstrap") {
                    Err("bootstrap_transient_error".to_string())
                } else {
                    Ok(())
                }
            },
        )
        .unwrap_err();
        assert!(retry_err.contains("bootstrap_transient_error"));

        // Stale loaded watchdog: bootout fails while old job stays loaded -> Err; next run retries and succeeds.
        let bootout_err = reconcile_macos_keepalive_files_with(
            &main_plist,
            &wd_plist,
            Path::new("/fallback/imcodes-edge"),
            Path::new("/fallback/state"),
            true,
            false,
            false,
            &|| true,
            &|_exe, _state| false,
            &|args| {
                if args.first() == Some(&"bootout") {
                    Err("bootout_busy".to_string())
                } else {
                    Ok(())
                }
            },
        )
        .unwrap_err();
        assert!(bootout_err.contains("watchdog_bootout_failed"));
        let retried = reconcile_macos_keepalive_files_with(
            &main_plist,
            &wd_plist,
            Path::new("/fallback/imcodes-edge"),
            Path::new("/fallback/state"),
            true,
            false,
            false,
            &|| true,
            &|_exe, _state| false,
            &|_args| Ok(()),
        )
        .unwrap();
        assert_eq!(retried, (false, true));
        let settled = reconcile_macos_keepalive_files_with(
            &main_plist,
            &wd_plist,
            Path::new("/fallback/imcodes-edge"),
            Path::new("/fallback/state"),
            true,
            false,
            false,
            &|| true,
            &|_exe, _state| true,
            &|_args| panic!("must be idempotent when loaded definition matches"),
        )
        .unwrap();
        assert_eq!(settled, (false, false));

        // Foreign companion watchdog plist must not be overwritten or reloaded.
        let foreign_wd = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key>\n  <string>com.example.other</string>\n</dict>\n</plist>\n";
        fs::write(&wd_plist, foreign_wd).unwrap();
        let foreign_calls = std::cell::Cell::new(0usize);
        let (main_patched2, wd_updated2) = reconcile_macos_keepalive_files_with(
            &main_plist,
            &wd_plist,
            Path::new("/fallback/imcodes-edge"),
            Path::new("/fallback/state"),
            true,
            false,
            false,
            &|| false,
            &|_exe, _state| false,
            &|_args| {
                foreign_calls.set(foreign_calls.get() + 1);
                Ok(())
            },
        )
        .unwrap();
        assert!(!main_patched2);
        assert!(!wd_updated2);
        assert_eq!(foreign_calls.get(), 0);
        assert_eq!(fs::read_to_string(&wd_plist).unwrap(), foreign_wd);

        // Upgrade pause marker active only for live PID within TTL, and also recognizes
        // existing deployed Windows upgrade-in-progress.json (with BOM) and in_progress result files.
        assert!(is_keepalive_upgrade_pause_active("1234", 5_000, |p| p == 1234));
        assert!(is_keepalive_upgrade_pause_active("1234", 11 * 60 * 1000, |p| p == 1234));
        assert!(!is_keepalive_upgrade_pause_active("1234", 5_000, |_| false));
        assert!(!is_keepalive_upgrade_pause_active("1234", 16 * 60 * 1000, |_| true));

        let legacy_dir = dir.join("legacy_pause");
        fs::create_dir_all(&legacy_dir).unwrap();
        assert!(!is_keepalive_reconcile_paused_for_upgrade(&legacy_dir));
        // Deferred wait budget must strictly exceed the longest recognized pause marker TTL (15m).
        assert!(
            KEEPALIVE_DEFERRED_POLL_INTERVAL.as_millis() * (KEEPALIVE_DEFERRED_MAX_POLLS as u128)
                >= KEEPALIVE_UPGRADE_MARKER_MAX_AGE_MS as u128
        );
        // Legacy macOS launchd upgrader plist and launchctl list PID check (reject exited `-`!):
        assert_eq!(KEEPALIVE_UPGRADE_PAUSE_MAX_AGE_MS, KEEPALIVE_UPGRADE_MARKER_MAX_AGE_MS);
        let legacy_mac_plist = legacy_dir.join(format!("{SERVICE_MACOS_LABEL}.upgrader.abc123.plist"));
        fs::write(&legacy_mac_plist, "<plist/>").unwrap();
        assert!(has_active_legacy_macos_upgrader_plist(&legacy_dir, KEEPALIVE_UPGRADE_MARKER_MAX_AGE_MS));
        assert!(is_keepalive_reconcile_paused_for_upgrade(&legacy_dir));
        fs::remove_file(&legacy_mac_plist).unwrap();
        assert!(has_active_macos_upgrader_label("4812\t0\tcc.imcodes.node.upgrader.deadbeef\n", SERVICE_MACOS_LABEL));
        assert!(!has_active_macos_upgrader_label("-\t0\tcc.imcodes.node.upgrader.deadbeef\n", SERVICE_MACOS_LABEL));
        assert!(!has_active_macos_upgrader_label("123\t0\tcom.example.other\n", SERVICE_MACOS_LABEL));
        // Legacy Windows upgrade-in-progress.json (with BOM) and in_progress result files:
        fs::write(
            legacy_dir.join(WINDOWS_UPGRADE_TRANSACTION_FILE),
            "\u{feff}{\"version\":2,\"taskName\":\"imcodes-node-upgrade-abc\"}",
        )
        .unwrap();
        assert!(is_keepalive_reconcile_paused_for_upgrade(&legacy_dir));
        fs::remove_file(legacy_dir.join(WINDOWS_UPGRADE_TRANSACTION_FILE)).unwrap();
        fs::write(
            legacy_dir.join(crate::config::CONTROLLED_NODE_UPGRADE_RESULT_FILE),
            "{\"status\":\"in_progress\"}",
        )
        .unwrap();
        assert!(is_keepalive_reconcile_paused_for_upgrade(&legacy_dir));
        fs::write(
            legacy_dir.join(crate::config::CONTROLLED_NODE_UPGRADE_RESULT_FILE),
            "{\"status\":\"success\"}",
        )
        .unwrap();
        assert!(!is_keepalive_reconcile_paused_for_upgrade(&legacy_dir));

        // Strict Windows watchdog ownership: exact top-level -File path + S-1-5-18 + HighestAvailable required.
        let install_dir = Some(r"C:\imcodes");
        let owned_wd_xml = "<Task><Principals><Principal><UserId>S-1-5-18</UserId><RunLevel>HighestAvailable</RunLevel></Principal></Principals><Triggers><TimeTrigger><StartBoundary>2025-01-01T00:00:00</StartBoundary><Repetition><Interval>PT1M</Interval></Repetition></TimeTrigger></Triggers><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><ExecutionTimeLimit>PT2M</ExecutionTimeLimit><Enabled>true</Enabled></Settings><Actions><Exec><Command>powershell.exe</Command><Arguments>-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"C:\\imcodes\\imcodes-node-health-watchdog.ps1\"</Arguments></Exec></Actions></Task>";
        let quoted_cmd_spoof = "<Task><Principals><Principal><UserId>S-1-5-18</UserId><RunLevel>HighestAvailable</RunLevel></Principal></Principals><Actions><Exec><Command>powershell.exe</Command><Arguments>-Command \"Write-Host -File C:\\imcodes\\imcodes-node-health-watchdog.ps1\"</Arguments></Exec></Actions></Task>";
        let spoofed_wd_xml = "<Task><Principals><Principal><UserId>S-1-5-18</UserId><RunLevel>HighestAvailable</RunLevel></Principal></Principals><Actions><Exec><Command>powershell.exe</Command><Arguments>-File \"C:\\evil\\other.ps1\" -Tag imcodes-node-health-watchdog.ps1</Arguments></Exec></Actions></Task>";
        let wrong_dir_wd_xml = "<Task><Principals><Principal><UserId>S-1-5-18</UserId><RunLevel>HighestAvailable</RunLevel></Principal></Principals><Actions><Exec><Command>powershell.exe</Command><Arguments>-File \"C:\\other\\imcodes-node-health-watchdog.ps1\"</Arguments></Exec></Actions></Task>";
        let low_priv_wd_xml = "<Task><Principals><Principal><UserId>S-1-5-21-1</UserId><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Actions><Exec><Command>powershell.exe</Command><Arguments>-File \"C:\\imcodes\\imcodes-node-health-watchdog.ps1\"</Arguments></Exec></Actions></Task>";
        let spaced_dir = Some(r"C:\Program Files\IM.codes Node");
        let spaced_wd_xml = render_windows_health_watchdog_task_xml(Path::new(r"C:\Program Files\IM.codes Node\imcodes-node-health-watchdog.ps1"));
        assert!(is_edge_owned_windows_watchdog_task_xml(owned_wd_xml, install_dir));
        assert!(is_edge_owned_windows_watchdog_task_xml(&spaced_wd_xml, spaced_dir));
        assert!(!is_edge_owned_windows_watchdog_task_xml(owned_wd_xml, None));
        assert!(!is_edge_owned_windows_watchdog_task_xml(quoted_cmd_spoof, install_dir));
        assert!(!is_edge_owned_windows_watchdog_task_xml(spoofed_wd_xml, install_dir));
        assert!(!is_edge_owned_windows_watchdog_task_xml(wrong_dir_wd_xml, install_dir));
        assert!(!is_edge_owned_windows_watchdog_task_xml(low_priv_wd_xml, install_dir));

        // Companion watchdog backfill planner: missing -> CreateOrRepair; owned+enabled+valid -> Skip;
        // owned+disabled+missing-script -> EnableAndWriteScript; finite Duration -> CreateOrRepair;
        // missing script -> WriteScriptOnly; keep-disabled -> Skip; foreign -> Skip.
        assert_eq!(plan_windows_watchdog_reconcile(true, None, false, false, install_dir), WindowsWatchdogReconcilePlan::CreateOrRepair);
        assert_eq!(plan_windows_watchdog_reconcile(true, Some(owned_wd_xml), true, false, install_dir), WindowsWatchdogReconcilePlan::Skip);
        assert_eq!(plan_windows_watchdog_reconcile(true, Some(owned_wd_xml), false, false, install_dir), WindowsWatchdogReconcilePlan::WriteScriptOnly);
        let disabled_wd_xml = owned_wd_xml.replace("<Enabled>true</Enabled>", "<Enabled>0</Enabled>");
        assert_eq!(plan_windows_watchdog_reconcile(true, Some(&disabled_wd_xml), true, false, install_dir), WindowsWatchdogReconcilePlan::EnableOnly);
        assert_eq!(plan_windows_watchdog_reconcile(true, Some(&disabled_wd_xml), false, false, install_dir), WindowsWatchdogReconcilePlan::EnableAndWriteScript);
        let finite_wd_xml = owned_wd_xml.replace("</Repetition>", "<Duration>PT1H</Duration></Repetition>");
        assert_eq!(plan_windows_watchdog_reconcile(true, Some(&finite_wd_xml), true, false, install_dir), WindowsWatchdogReconcilePlan::CreateOrRepair);
        let expired_wd_xml = owned_wd_xml.replace("</StartBoundary>", "</StartBoundary><EndBoundary>2025-01-02T00:00:00</EndBoundary>");
        assert_eq!(plan_windows_watchdog_reconcile(true, Some(&expired_wd_xml), true, false, install_dir), WindowsWatchdogReconcilePlan::CreateOrRepair);
        let disabled_trigger_wd_xml = owned_wd_xml.replace("</TimeTrigger>", "<Enabled>0</Enabled></TimeTrigger>");
        assert_eq!(plan_windows_watchdog_reconcile(true, Some(&disabled_trigger_wd_xml), true, false, install_dir), WindowsWatchdogReconcilePlan::CreateOrRepair);
        let missing_ignore_new_xml = owned_wd_xml.replace("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>", "");
        assert_eq!(plan_windows_watchdog_reconcile(true, Some(&missing_ignore_new_xml), true, false, install_dir), WindowsWatchdogReconcilePlan::CreateOrRepair);
        let missing_exec_limit_xml = owned_wd_xml.replace("<ExecutionTimeLimit>PT2M</ExecutionTimeLimit>", "");
        assert_eq!(plan_windows_watchdog_reconcile(true, Some(&missing_exec_limit_xml), true, false, install_dir), WindowsWatchdogReconcilePlan::CreateOrRepair);
        let missing_noprofile_xml = owned_wd_xml.replace("-NoProfile ", "");
        assert_eq!(plan_windows_watchdog_reconcile(true, Some(&missing_noprofile_xml), true, false, install_dir), WindowsWatchdogReconcilePlan::CreateOrRepair);
        assert_eq!(plan_windows_watchdog_reconcile(true, Some(&disabled_wd_xml), true, true, install_dir), WindowsWatchdogReconcilePlan::Skip);
        assert_eq!(plan_windows_watchdog_reconcile(true, Some(quoted_cmd_spoof), true, false, install_dir), WindowsWatchdogReconcilePlan::Skip);
        assert_eq!(plan_windows_watchdog_reconcile(false, None, false, false, install_dir), WindowsWatchdogReconcilePlan::Skip);

        // Canonical watchdog script handles wedged live process + excludes --computer-use-helper.
        let canon_script = render_windows_health_watchdog_script(r"C:\imcodes\imcodes-node.exe", None);
        assert!(canon_script.contains("Name='imcodes-node.exe'"));
        assert!(canon_script.contains("$_.CommandLine -notmatch '--computer-use-helper'"));
        assert!(canon_script.contains("Stop-ScheduledTask -TaskName $nodeTask"));
        assert!(canon_script.contains("if ($process) { Stop-Process -Id $process.ProcessId -Force"));
        assert!(canon_script.contains("Start-ScheduledTask -TaskName $nodeTask -ErrorAction Stop"));

        // imcodes-edge.exe with separate state_dir: matches process name + reads leases/markers/script from state_dir.
        let edge_script = render_windows_health_watchdog_script(
            r"C:\bin\imcodes-edge.exe",
            Some(r"C:\state\imcodes-node"),
        );
        assert!(edge_script.contains("Name='imcodes-edge.exe'"));
        assert!(edge_script.contains(r"$nodePath = 'C:\bin\imcodes-edge.exe'"));
        assert!(edge_script.contains(r"$leasePath = 'C:\state\imcodes-node\health-lease.json'"));
        assert!(edge_script.contains(r"$livenessPath = 'C:\state\imcodes-node\liveness-lease.json'"));
        assert!(edge_script.contains(r"$upgradeMarkerPath = 'C:\state\imcodes-node\upgrade-in-progress.json'"));

        // Ordering & COM error safety in reconcile_windows_keepalive_with:
        let def_state = r"C:\imcodes";
        let def_cred = r"C:\imcodes\credential.json";
        let legacy_main_with_time = "<Task><Triggers><BootTrigger><Enabled>true</Enabled></BootTrigger><TimeTrigger><StartBoundary>2025-01-01T00:00:00</StartBoundary><Repetition><Interval>PT1M</Interval></Repetition></TimeTrigger></Triggers><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><StartWhenAvailable>true</StartWhenAvailable><AllowStartOnDemand>true</AllowStartOnDemand><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>255</Count></RestartOnFailure><Enabled>true</Enabled></Settings><Actions><Exec><Command>C:\\imcodes\\imcodes-node.exe</Command></Exec></Actions></Task>";
        let ops = std::cell::RefCell::new(Vec::<&'static str>::new());
        // 1. Companion query error -> 0 writes, 0 schtasks calls, main task untouched!
        let qerr = reconcile_windows_keepalive_with(
            r"C:\imcodes\imcodes-node.exe",
            def_state,
            def_cred,
            def_state,
            def_cred,
            false,
            &|tn| {
                if tn == SERVICE_WINDOWS_TASK {
                    Ok(Some(legacy_main_with_time.to_string()))
                } else {
                    Err("com_unavailable".to_string())
                }
            },
            &|| None,
            &|_| { ops.borrow_mut().push("write_script"); Ok(()) },
            &|_| { ops.borrow_mut().push("reg_wd"); Ok(()) },
            &|| { ops.borrow_mut().push("enable_wd"); Ok(()) },
            &|_| { ops.borrow_mut().push("update_main"); Ok(()) },
        ).unwrap_err();
        assert!(qerr.contains("com_unavailable"));
        assert!(ops.borrow().is_empty());

        // 2. Main task belongs to another install -> 0 writes, 0 schtasks calls!
        ops.borrow_mut().clear();
        let other_res = reconcile_windows_keepalive_with(
            r"C:\other\imcodes-node.exe",
            r"C:\other",
            r"C:\other\credential.json",
            def_state,
            def_cred,
            false,
            &|_| Ok(Some(legacy_main_with_time.to_string())),
            &|| None,
            &|_| { ops.borrow_mut().push("write_script"); Ok(()) },
            &|_| { ops.borrow_mut().push("reg_wd"); Ok(()) },
            &|| { ops.borrow_mut().push("enable_wd"); Ok(()) },
            &|_| { ops.borrow_mut().push("update_main"); Ok(()) },
        ).unwrap();
        assert_eq!(other_res, (false, false));
        assert!(ops.borrow().is_empty());

        // 3. Companion registration fails -> main task legacy <TimeTrigger> NOT stripped!
        ops.borrow_mut().clear();
        let reg_err = reconcile_windows_keepalive_with(
            r"C:\imcodes\imcodes-node.exe",
            def_state,
            def_cred,
            def_state,
            def_cred,
            false,
            &|tn| Ok(if tn == SERVICE_WINDOWS_TASK { Some(legacy_main_with_time.to_string()) } else { None }),
            &|| None,
            &|_| { ops.borrow_mut().push("write_script"); Ok(()) },
            &|_| { ops.borrow_mut().push("reg_wd"); Err("schtasks_create_failed".to_string()) },
            &|| { ops.borrow_mut().push("enable_wd"); Ok(()) },
            &|_| { ops.borrow_mut().push("update_main"); Ok(()) },
        ).unwrap_err();
        assert!(reg_err.contains("schtasks_create_failed"));
        assert_eq!(*ops.borrow(), vec!["write_script", "reg_wd"]);

        // 4. Companion registration succeeds -> THEN legacy <TimeTrigger> is stripped from main!
        ops.borrow_mut().clear();
        let ok_res = reconcile_windows_keepalive_with(
            r"C:\imcodes\imcodes-node.exe",
            def_state,
            def_cred,
            def_state,
            def_cred,
            false,
            &|tn| Ok(if tn == SERVICE_WINDOWS_TASK { Some(legacy_main_with_time.to_string()) } else { None }),
            &|| None,
            &|_| { ops.borrow_mut().push("write_script"); Ok(()) },
            &|_| { ops.borrow_mut().push("reg_wd"); Ok(()) },
            &|| { ops.borrow_mut().push("enable_wd"); Ok(()) },
            &|next_main| {
                assert!(!next_main.contains("<TimeTrigger>"));
                ops.borrow_mut().push("update_main");
                Ok(())
            },
        ).unwrap();
        assert_eq!(ok_res, (true, true));
        assert_eq!(*ops.borrow(), vec!["write_script", "reg_wd", "update_main"]);

        // 5. Drive-letter casing mismatch: script MUST be rendered from task <Command>, not current_exe!
        let lower_cmd_main = legacy_main_with_time
            .replace(r"C:\imcodes\imcodes-node.exe", r"c:\imcodes\imcodes-node.exe");
        let rendered_script = std::cell::RefCell::new(String::new());
        let case_res = reconcile_windows_keepalive_with(
            r"C:\imcodes\imcodes-node.exe",
            def_state,
            def_cred,
            def_state,
            def_cred,
            false,
            &|tn| Ok(if tn == SERVICE_WINDOWS_TASK { Some(lower_cmd_main.clone()) } else { None }),
            &|| None,
            &|sc| { *rendered_script.borrow_mut() = sc.to_string(); Ok(()) },
            &|_| Ok(()),
            &|| Ok(()),
            &|_| Ok(()),
        ).unwrap();
        assert_eq!(case_res, (true, true));
        assert!(rendered_script.borrow().contains(r"$nodePath = 'c:\imcodes\imcodes-node.exe'"));

        // 6. XML-escaped path (C:\A&B\imcodes-edge.exe) + separate state_dir + single XML decode boundary!
        let amp_exe = r"C:\A&B\imcodes-edge.exe";
        let amp_state = r"C:\state\A&B";
        let amp_cred = r"C:\state\A&B\credential.json";
        let literal_entity_state = r"C:\state\A&amp;B";
        let amp_main_xml = render_windows_scheduled_task_xml(
            Path::new(amp_exe),
            Path::new(amp_cred),
            Path::new(amp_state),
        );
        let amp_wd_xml = render_windows_health_watchdog_task_xml(Path::new(&windows_join_path(amp_state, "imcodes-node-health-watchdog.ps1")));
        let literal_entity_wd_xml = render_windows_health_watchdog_task_xml(Path::new(&windows_join_path(literal_entity_state, "imcodes-node-health-watchdog.ps1")));
        assert!(is_edge_owned_windows_task_for_exe(&amp_main_xml, amp_exe));
        assert!(is_edge_owned_windows_watchdog_task_xml(&amp_wd_xml, Some(amp_state)));
        assert!(!is_edge_owned_windows_watchdog_task_xml(&amp_wd_xml, Some(literal_entity_state)));
        assert!(is_edge_owned_windows_watchdog_task_xml(&literal_entity_wd_xml, Some(literal_entity_state)));
        assert!(!is_edge_owned_windows_watchdog_task_xml(&literal_entity_wd_xml, Some(amp_state)));
        let amp_script = std::cell::RefCell::new(String::new());
        let amp_reg_xml = std::cell::RefCell::new(String::new());
        let amp_res = reconcile_windows_keepalive_with(
            amp_exe,
            amp_state,
            amp_cred,
            def_state,
            def_cred,
            false,
            &|tn| Ok(if tn == SERVICE_WINDOWS_TASK { Some(amp_main_xml.clone()) } else { None }),
            &|| None,
            &|sc| { *amp_script.borrow_mut() = sc.to_string(); Ok(()) },
            &|wx| { *amp_reg_xml.borrow_mut() = wx.to_string(); Ok(()) },
            &|| Ok(()),
            &|_| Ok(()),
        ).unwrap();
        assert_eq!(amp_res, (false, true));
        assert!(amp_script.borrow().contains("Name='imcodes-edge.exe'"));
        assert!(amp_script.borrow().contains(r"$nodePath = 'C:\A&B\imcodes-edge.exe'"));
        assert!(amp_script.borrow().contains(r"$leasePath = 'C:\state\A&B\health-lease.json'"));
        assert!(amp_reg_xml.borrow().contains("C:\\state\\A&amp;B\\imcodes-node-health-watchdog.ps1"));

        // 7. Same exe launched with a different state_dir (or cred) when companion is missing -> 0 writes, 0 calls!
        ops.borrow_mut().clear();
        let diff_state_res = reconcile_windows_keepalive_with(
            amp_exe,
            r"C:\state\other",
            r"C:\state\other\credential.json",
            def_state,
            def_cred,
            false,
            &|tn| Ok(if tn == SERVICE_WINDOWS_TASK { Some(amp_main_xml.clone()) } else { None }),
            &|| None,
            &|_| { ops.borrow_mut().push("write_script"); Ok(()) },
            &|_| { ops.borrow_mut().push("reg_wd"); Ok(()) },
            &|| { ops.borrow_mut().push("enable_wd"); Ok(()) },
            &|_| { ops.borrow_mut().push("update_main"); Ok(()) },
        ).unwrap();
        assert_eq!(diff_state_res, (false, false));
        assert!(ops.borrow().is_empty());

        // Zero-arg main task must also reject an alternate --state-dir launch!
        ops.borrow_mut().clear();
        let zero_arg_mismatch = reconcile_windows_keepalive_with(
            r"C:\imcodes\imcodes-node.exe",
            r"C:\state\other",
            r"C:\state\other\credential.json",
            def_state,
            def_cred,
            false,
            &|tn| Ok(if tn == SERVICE_WINDOWS_TASK { Some(legacy_main_with_time.to_string()) } else { None }),
            &|| None,
            &|_| { ops.borrow_mut().push("write_script"); Ok(()) },
            &|_| { ops.borrow_mut().push("reg_wd"); Ok(()) },
            &|| { ops.borrow_mut().push("enable_wd"); Ok(()) },
            &|_| { ops.borrow_mut().push("update_main"); Ok(()) },
        ).unwrap();
        assert_eq!(zero_arg_mismatch, (false, false));
        assert!(ops.borrow().is_empty());

        // 8. Single-flag (--state-dir only / --credential only), repeated flags (last wins), and dangling flag.
        let state_only_xml = format!(
            "<Task><Actions><Exec><Command>{}</Command><Arguments>--headless --state-dir \"C:\\state\\custom\"</Arguments></Exec></Actions></Task>",
            xml_escape(amp_exe)
        );
        assert!(windows_task_matches_runtime_config(
            &state_only_xml,
            amp_exe,
            r"C:\state\custom",
            r"C:\state\custom\credential.json",
            def_state,
            def_cred,
        ));
        assert!(!windows_task_matches_runtime_config(
            &state_only_xml,
            amp_exe,
            r"C:\state\custom",
            def_cred,
            def_state,
            def_cred,
        ));
        ops.borrow_mut().clear();
        let state_only_wrong_cred = reconcile_windows_keepalive_with(
            amp_exe,
            r"C:\state\custom",
            def_cred,
            def_state,
            def_cred,
            false,
            &|tn| Ok(if tn == SERVICE_WINDOWS_TASK { Some(state_only_xml.clone()) } else { None }),
            &|| None,
            &|_| { ops.borrow_mut().push("write_script"); Ok(()) },
            &|_| { ops.borrow_mut().push("reg_wd"); Ok(()) },
            &|| { ops.borrow_mut().push("enable_wd"); Ok(()) },
            &|_| { ops.borrow_mut().push("update_main"); Ok(()) },
        ).unwrap();
        assert_eq!(state_only_wrong_cred, (false, false));
        assert!(ops.borrow().is_empty());

        let cred_only_xml = format!(
            "<Task><Actions><Exec><Command>{}</Command><Arguments>--headless --credential \"C:\\creds\\node.json\"</Arguments></Exec></Actions></Task>",
            xml_escape(amp_exe)
        );
        assert!(windows_task_matches_runtime_config(
            &cred_only_xml,
            amp_exe,
            r"C:\creds",
            r"C:\creds\node.json",
            def_state,
            def_cred,
        ));
        assert!(!windows_task_matches_runtime_config(
            &cred_only_xml,
            amp_exe,
            r"C:\other",
            r"C:\creds\node.json",
            def_state,
            def_cred,
        ));

        let repeated_xml = format!(
            "<Task><Actions><Exec><Command>{}</Command><Arguments>--headless --state-dir \"C:\\state\\a\" --state-dir \"C:\\state\\b\"</Arguments></Exec></Actions></Task>",
            xml_escape(amp_exe)
        );
        assert!(windows_task_matches_runtime_config(
            &repeated_xml,
            amp_exe,
            r"C:\state\b",
            r"C:\state\b\credential.json",
            def_state,
            def_cred,
        ));
        assert!(!windows_task_matches_runtime_config(
            &repeated_xml,
            amp_exe,
            r"C:\state\a",
            r"C:\state\a\credential.json",
            def_state,
            def_cred,
        ));

        let dangling_xml = format!(
            "<Task><Actions><Exec><Command>{}</Command><Arguments>--headless --state-dir</Arguments></Exec></Actions></Task>",
            xml_escape(amp_exe)
        );
        assert!(!windows_task_matches_runtime_config(
            &dangling_xml,
            amp_exe,
            def_state,
            def_cred,
            def_state,
            def_cred,
        ));

        // Symlink target must be rejected cleanly.
        #[cfg(unix)]
        {
            let target = dir.join("real.service");
            fs::write(&target, legacy_unit).unwrap();
            let link = dir.join("link.service");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert!(!reconcile_linux_keepalive_file_with(&link, false, &|| true, &|| Ok(())).unwrap());
            assert_eq!(fs::read_to_string(&target).unwrap(), legacy_unit);
        }

        let _ = fs::remove_dir_all(&dir);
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
                Duration::from_secs(3),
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
                Duration::from_secs(3),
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
                Duration::from_secs(3),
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
                Duration::from_secs(3),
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
