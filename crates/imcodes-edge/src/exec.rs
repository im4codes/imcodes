use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
#[cfg(unix)]
use std::os::unix::process::ExitStatusExt;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::{mpsc, watch, Mutex};

pub const MAX_CONCURRENT_EXEC: usize = 10;
pub const MAX_LIVE_EXEC_SCOPES: usize = crate::service::MAX_LIVE_EXEC_SCOPES;
pub const MAX_PENDING_EXEC_ADMISSIONS: usize = 32;
pub const EXEC_STOP_WAIT_TIMEOUT: Duration = Duration::from_secs(5);
pub const EXEC_LIST_MAX_WORKLOADS: usize = 64;
pub const EXEC_ERROR_TOP_WORKLOADS: usize = 5;
pub const REMOTE_EXEC_MIN_TIMEOUT_MS: u64 = 1_000;
pub const REMOTE_EXEC_MAX_TIMEOUT_MS: u64 = 3_600_000;
pub const REMOTE_EXEC_DEFAULT_TIMEOUT_MS: u64 = 900_000;
pub const REMOTE_EXEC_MAX_OUTPUT_BYTES: usize = 1_000_000;
pub const REMOTE_EXEC_MAX_CHUNK_BYTES: usize = 65_536;
pub const REMOTE_EXEC_MAX_COMMAND_BYTES: usize = 1_000_000;
pub const REMOTE_EXEC_MAX_ERROR_BYTES: usize = 4_096;
pub const POST_KILL_PIPE_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
pub const POST_KILL_WAIT_TIMEOUT: Duration = Duration::from_secs(2);
#[cfg(windows)]
pub const TASKKILL_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecWorkloadSummary {
    pub id: String,
    pub unit: Option<String>,
    pub shell: Option<String>,
    pub command_preview: String,
    pub pid: Option<u32>,
    pub rss_bytes: Option<u64>,
    pub elapsed_ms: Option<u64>,
    pub state: &'static str,
    pub tracked: bool,
}

impl ExecWorkloadSummary {
    fn to_json(&self) -> Value {
        let mut obj = json!({
            "id": self.id,
            "commandPreview": self.command_preview,
            "state": self.state,
            "tracked": self.tracked,
        });
        if let Some(unit) = &self.unit {
            obj["unit"] = json!(unit);
        }
        if let Some(shell) = &self.shell {
            obj["shell"] = json!(shell);
        }
        if let Some(pid) = self.pid {
            obj["pid"] = json!(pid);
        }
        if let Some(rss) = self.rss_bytes {
            obj["rssBytes"] = json!(rss);
        }
        if let Some(elapsed) = self.elapsed_ms {
            obj["elapsedMs"] = json!(elapsed);
        }
        obj
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TrackedTeardownOutcome {
    Running,
    Exited,
    ScopeStopped,
    ScopeStopFailed,
}

#[derive(Debug, Clone)]
struct LiveExecEntry {
    correlation_id: String,
    scope_unit: Option<String>,
    shell: String,
    command_preview: String,
    started_at: Instant,
    pid: Option<u32>,
    admitted: bool,
    stopping: bool,
    cancel_tx: watch::Sender<bool>,
    teardown_tx: watch::Sender<TrackedTeardownOutcome>,
}

#[cfg(test)]
#[derive(Debug, Clone)]
struct TestStopGate {
    entered_tx: watch::Sender<bool>,
    release_rx: watch::Receiver<bool>,
}

#[cfg(test)]
impl TestStopGate {
    fn new() -> (Self, watch::Receiver<bool>, watch::Sender<bool>) {
        let (entered_tx, entered_rx) = watch::channel(false);
        let (release_tx, release_rx) = watch::channel(false);
        (
            Self {
                entered_tx,
                release_rx,
            },
            entered_rx,
            release_tx,
        )
    }
}

#[cfg(test)]
#[derive(Debug, Clone, Default)]
struct TestAdmissionOverride {
    snapshot: crate::service::ExecSystemdSnapshot,
    host_total_ram_bytes: Option<u64>,
    host_available_ram_bytes: Option<u64>,
    force_scope_cfg: Option<crate::service::SystemdTransientScopeConfig>,
    use_real_systemd: bool,
    stopped_units: Arc<Mutex<Vec<String>>>,
    #[cfg(test)]
    probe_delay: Option<Duration>,
    #[cfg(test)]
    probe_entered_tx: Option<watch::Sender<bool>>,
    #[cfg(test)]
    scope_stop_succeeds: Option<Arc<std::sync::atomic::AtomicBool>>,
    #[cfg(test)]
    scope_stop_gate: Option<TestStopGate>,
    #[cfg(test)]
    post_stop_gate_delay: Option<Duration>,
}

#[derive(Debug, Clone)]
pub struct MachineExecWorker {
    active: Arc<Mutex<HashMap<String, LiveExecEntry>>>,
    admission_queue: Arc<tokio::sync::Semaphore>,
    admission_probe_mutex: Arc<Mutex<()>>,
    pipe_drain_timeout: Duration,
    stop_wait_timeout: Duration,
    bound_user: Option<String>,
    #[cfg(test)]
    pipe_drain_entered_tx: watch::Sender<usize>,
    #[cfg(test)]
    test_cleanup: Option<TestCleanupConfig>,
    #[cfg(test)]
    test_admission: Option<TestAdmissionOverride>,
}

#[cfg(test)]
#[derive(Debug, Clone, Copy)]
struct TestCleanupConfig {
    taskkill_budget: Duration,
    reap_budget: Duration,
    simulate_pending_taskkill: bool,
    simulate_pending_target_wait: bool,
}

/// Produce a fixed, input-token-independent redacted preview so no command
/// tokens, quoted env assignment values, URLs, or secrets can ever be exposed.
fn sanitize_command_preview(command: &str) -> String {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    format!("[command redacted, {}B]", trimmed.len())
}

fn sanitize_scope_description_preview(description: &str) -> String {
    let trimmed = description.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed == "imcodes-exec" {
        return "imcodes-exec".to_string();
    }
    format!("[command redacted, {}B]", trimmed.len())
}

fn is_valid_workload_id_target(target: &str) -> bool {
    !target.is_empty()
        && target.len() <= 128
        && target
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn is_valid_exec_stop_target(target: &str) -> bool {
    is_valid_workload_id_target(target) || crate::service::is_valid_exec_scope_unit_name(target)
}

#[derive(Debug, Clone)]
struct ExecEnvironmentSnapshot {
    systemd: crate::service::ExecSystemdSnapshot,
    host_total_ram_bytes: Option<u64>,
    host_available_ram_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ExecAdmissionError {
    ProbeFailed,
    WorkloadLimitExceeded {
        live_count: usize,
        limit: usize,
    },
    Busy,
}

fn build_merged_workloads(
    tracked: &[LiveExecEntry],
    systemd: &crate::service::ExecSystemdSnapshot,
) -> (Vec<ExecWorkloadSummary>, usize) {
    let mut scope_by_unit: HashMap<&str, &crate::service::LiveSystemdExecScope> = HashMap::new();
    for s in &systemd.live_scopes {
        scope_by_unit.insert(s.unit.as_str(), s);
    }
    let mut seen_units: HashSet<String> = HashSet::new();
    let mut workloads = Vec::with_capacity(tracked.len() + systemd.live_scopes.len());

    for entry in tracked {
        let scope_info = entry
            .scope_unit
            .as_deref()
            .and_then(|u| scope_by_unit.get(u).copied());
        if let Some(u) = &entry.scope_unit {
            seen_units.insert(u.clone());
        }
        let pid = entry.pid.or_else(|| scope_info.and_then(|s| s.main_pid));
        let rss_bytes = scope_info
            .and_then(|s| s.memory_bytes)
            .or_else(|| pid.and_then(crate::service::read_pid_rss_bytes));
        let elapsed_ms = Some(entry.started_at.elapsed().as_millis() as u64);
        workloads.push(ExecWorkloadSummary {
            id: entry.correlation_id.clone(),
            unit: entry.scope_unit.clone(),
            shell: Some(entry.shell.clone()),
            command_preview: entry.command_preview.clone(),
            pid,
            rss_bytes,
            elapsed_ms,
            state: if entry.stopping { "stopping" } else { "running" },
            tracked: true,
        });
    }

    for scope in &systemd.live_scopes {
        if seen_units.contains(&scope.unit) {
            continue;
        }
        seen_units.insert(scope.unit.clone());
        let rss_bytes = scope
            .memory_bytes
            .or_else(|| scope.main_pid.and_then(crate::service::read_pid_rss_bytes));
        workloads.push(ExecWorkloadSummary {
            id: scope.unit.clone(),
            unit: Some(scope.unit.clone()),
            shell: None,
            command_preview: sanitize_scope_description_preview(&scope.description),
            pid: scope.main_pid,
            rss_bytes,
            elapsed_ms: None,
            state: "orphaned_scope",
            tracked: false,
        });
    }

    workloads.sort_by(|a, b| {
        b.rss_bytes
            .unwrap_or(0)
            .cmp(&a.rss_bytes.unwrap_or(0))
            .then_with(|| b.elapsed_ms.unwrap_or(0).cmp(&a.elapsed_ms.unwrap_or(0)))
            .then_with(|| a.id.cmp(&b.id))
    });

    let live_scope_count = seen_units.len();
    if workloads.len() > EXEC_LIST_MAX_WORKLOADS {
        workloads.truncate(EXEC_LIST_MAX_WORKLOADS);
    }
    (workloads, live_scope_count)
}

fn evaluate_exec_admission(
    tracked_count: usize,
    live_scope_count: usize,
    scope_enabled: bool,
    snapshot: &ExecEnvironmentSnapshot,
) -> Result<(), ExecAdmissionError> {
    if scope_enabled && !snapshot.systemd.probe_ok {
        return Err(ExecAdmissionError::ProbeFailed);
    }
    if live_scope_count >= MAX_LIVE_EXEC_SCOPES {
        return Err(ExecAdmissionError::WorkloadLimitExceeded {
            live_count: live_scope_count,
            limit: MAX_LIVE_EXEC_SCOPES,
        });
    }
    if tracked_count >= MAX_CONCURRENT_EXEC {
        return Err(ExecAdmissionError::Busy);
    }
    Ok(())
}

fn format_exec_limit_rejection(
    correlation_id: &str,
    err: &ExecAdmissionError,
    live_scope_count: usize,
    workloads: &[ExecWorkloadSummary],
    snapshot: &ExecEnvironmentSnapshot,
) -> Value {
    let top: Vec<&ExecWorkloadSummary> = workloads.iter().take(EXEC_ERROR_TOP_WORKLOADS).collect();
    let top_brief = top
        .iter()
        .map(|w| {
            let rss_str = w
                .rss_bytes
                .map(|b| format!("{}MiB", b / (1024 * 1024)))
                .unwrap_or_else(|| "?".to_string());
            let unit_str = w.unit.as_deref().unwrap_or("-");
            format!(
                "id={},unit={},rss={},cmd={:?}",
                w.id, unit_str, rss_str, w.command_preview
            )
        })
        .collect::<Vec<_>>()
        .join("; ");

    let (code, summary_msg) = match err {
        ExecAdmissionError::ProbeFailed => (
            "exec_probe_failed",
            format!("exec_probe_failed: systemd scope enumeration failed; top=[{top_brief}]"),
        ),
        ExecAdmissionError::WorkloadLimitExceeded { live_count, limit } => (
            "exec_workload_limit_exceeded",
            format!(
                "exec_workload_limit_exceeded: {live_count}/{limit} live exec scopes; top=[{top_brief}]"
            ),
        ),
        ExecAdmissionError::Busy => {
            return error_result(correlation_id, "busy", 0);
        }
    };

    let detail_json = json!({
        "code": code,
        "liveScopeCount": live_scope_count,
        "maxLiveScopes": MAX_LIVE_EXEC_SCOPES,
        "sliceMemoryBytes": snapshot.systemd.slice_memory_bytes,
        "hostTotalRamBytes": snapshot.host_total_ram_bytes,
        "hostAvailableRamBytes": snapshot.host_available_ram_bytes,
        "topWorkloads": top.iter().map(|w| w.to_json()).collect::<Vec<_>>(),
    });
    let mut stderr = detail_json.to_string();
    if stderr.len() > REMOTE_EXEC_MAX_OUTPUT_BYTES {
        let cut = floor_char_boundary(&stderr, REMOTE_EXEC_MAX_OUTPUT_BYTES);
        stderr.truncate(cut);
    }
    error_result_with_stderr(correlation_id, &summary_msg, &stderr, 0)
}

impl MachineExecWorker {
    pub fn new() -> Self {
        Self::with_bound_user(None)
    }

    pub fn with_bound_user(bound_user: Option<String>) -> Self {
        #[cfg(test)]
        let (pipe_drain_entered_tx, _) = watch::channel(0usize);
        Self {
            active: Arc::new(Mutex::new(HashMap::new())),
            admission_queue: Arc::new(tokio::sync::Semaphore::new(MAX_PENDING_EXEC_ADMISSIONS)),
            admission_probe_mutex: Arc::new(Mutex::new(())),
            pipe_drain_timeout: POST_KILL_PIPE_DRAIN_TIMEOUT,
            stop_wait_timeout: EXEC_STOP_WAIT_TIMEOUT,
            bound_user,
            #[cfg(test)]
            pipe_drain_entered_tx,
            #[cfg(test)]
            test_cleanup: None,
            #[cfg(test)]
            test_admission: None,
        }
    }

    #[cfg(test)]
    fn with_pipe_drain_timeout_for_test(timeout: Duration) -> Self {
        let mut w = Self::new();
        w.pipe_drain_timeout = timeout;
        w
    }

    #[cfg(test)]
    fn with_test_cleanup_for_test(pipe_drain_timeout: Duration, cfg: TestCleanupConfig) -> Self {
        let mut w = Self::new();
        w.pipe_drain_timeout = pipe_drain_timeout;
        w.test_cleanup = Some(cfg);
        w
    }

    #[cfg(test)]
    fn with_test_admission_for_test(cfg: TestAdmissionOverride) -> Self {
        let mut w = Self::new();
        w.test_admission = Some(cfg);
        w
    }

    #[cfg(test)]
    fn with_stop_wait_timeout_for_test(mut self, timeout: Duration) -> Self {
        self.stop_wait_timeout = timeout;
        self
    }

    #[cfg(test)]
    pub(crate) fn with_probe_delay_for_test(delay: Duration, entered_tx: watch::Sender<bool>) -> Self {
        Self::with_test_admission_for_test(TestAdmissionOverride {
            snapshot: crate::service::ExecSystemdSnapshot::default(),
            host_total_ram_bytes: Some(16 * 1024 * 1024 * 1024),
            host_available_ram_bytes: Some(8 * 1024 * 1024 * 1024),
            probe_delay: Some(delay),
            probe_entered_tx: Some(entered_tx),
            ..Default::default()
        })
    }

    #[cfg(test)]
    async fn wait_for_pipe_drain_entered_for_test(&self) {
        let mut rx = self.pipe_drain_entered_tx.subscribe();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if *rx.borrow_and_update() > 0 {
                    return;
                }
                if rx.changed().await.is_err() {
                    return;
                }
            }
        })
        .await
        .expect("timed out waiting for exec task to enter post-exit pipe drain");
    }

    #[cfg(test)]
    async fn wait_until_idle_for_test(&self) {
        for _ in 0..50 {
            if self.active_count().await == 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(self.active_count().await, 0);
    }

    #[allow(dead_code)]
    pub async fn active_count(&self) -> usize {
        self.active.lock().await.len()
    }

    pub async fn cancel_all(&self) {
        let mut map = self.active.lock().await;
        for entry in map.values_mut() {
            entry.stopping = true;
            let _ = entry.cancel_tx.send(true);
        }
    }

    async fn resolve_scope_cfg(&self) -> Option<crate::service::SystemdTransientScopeConfig> {
        #[cfg(test)]
        if let Some(ref ov) = self.test_admission {
            if let Some(ref cfg) = ov.force_scope_cfg {
                return Some(cfg.clone());
            }
        }
        crate::service::exec_systemd_scope_config_async().await.cloned()
    }

    async fn probe_environment(
        &self,
        scope_cfg: Option<&crate::service::SystemdTransientScopeConfig>,
    ) -> ExecEnvironmentSnapshot {
        #[cfg(test)]
        if let Some(ref ov) = self.test_admission {
            if !ov.use_real_systemd {
                return ExecEnvironmentSnapshot {
                    systemd: ov.snapshot.clone(),
                    host_total_ram_bytes: ov.host_total_ram_bytes,
                    host_available_ram_bytes: ov.host_available_ram_bytes,
                };
            }
        }
        let systemd = crate::service::query_exec_systemd_state_async(scope_cfg).await;
        ExecEnvironmentSnapshot {
            systemd,
            host_total_ram_bytes: crate::service::read_host_total_ram_bytes(),
            host_available_ram_bytes: crate::service::read_host_available_ram_bytes(),
        }
    }

    async fn stop_systemd_scope(
        &self,
        scope_cfg: Option<&crate::service::SystemdTransientScopeConfig>,
        unit_name: &str,
    ) -> bool {
        #[cfg(test)]
        if let Some(ref ov) = self.test_admission {
            if let Some(ref gate) = ov.scope_stop_gate {
                let _ = gate.entered_tx.send(true);
                let mut release_rx = gate.release_rx.clone();
                let _ = release_rx.wait_for(|released| *released).await;
                if let Some(delay) = ov.post_stop_gate_delay {
                    tokio::time::sleep(delay).await;
                }
            }
            if !ov.use_real_systemd {
                ov.stopped_units.lock().await.push(unit_name.to_string());
                if let Some(ref flag) = ov.scope_stop_succeeds {
                    if !flag.load(std::sync::atomic::Ordering::SeqCst) {
                        return false;
                    }
                }
                return crate::service::is_valid_exec_scope_unit_name(unit_name);
            }
        }
        let Some(cfg) = scope_cfg else {
            return false;
        };
        crate::service::stop_exec_systemd_scope_async(cfg, unit_name).await
    }

    /// Reserve an execution slot immediately without blocking the caller/WS loop
    /// on systemd probes, and run admission probes + child execution in a bounded
    /// background worker.
    pub async fn dispatch(
        &self,
        cmd: Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        mut auth_rx: watch::Receiver<bool>,
    ) {
        if !*auth_rx.borrow() {
            return;
        }
        let correlation_id = match cmd.get("correlationId").and_then(|v| v.as_str()) {
            Some(s) if !s.trim().is_empty() && s.len() <= 128 => s.to_string(),
            _ => return,
        };
        let shell_label = match resolve_shell(&cmd) {
            Ok(s) => s.to_string(),
            Err(e) => {
                if *auth_rx.borrow() {
                    let _ = outbound_tx.send(error_result(&correlation_id, e, 0));
                }
                return;
            }
        };
        let command_preview = match cmd.get("command").and_then(|v| v.as_str()) {
            Some(c) if c.len() <= REMOTE_EXEC_MAX_COMMAND_BYTES => sanitize_command_preview(c),
            _ => {
                if *auth_rx.borrow() {
                    let _ = outbound_tx.send(error_result(&correlation_id, "invalid_command", 0));
                }
                return;
            }
        };

        let Ok(queue_permit) = self.admission_queue.clone().try_acquire_owned() else {
            if *auth_rx.borrow() {
                let _ = outbound_tx.send(error_result(&correlation_id, "busy", 0));
            }
            return;
        };

        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        let (teardown_tx, _) = watch::channel(TrackedTeardownOutcome::Running);
        {
            let mut active = self.active.lock().await;
            if active.contains_key(&correlation_id) {
                if *auth_rx.borrow() {
                    let _ = outbound_tx.send(error_result(
                        &correlation_id,
                        "duplicate_correlation_id",
                        0,
                    ));
                }
                return;
            }
            if active.len() >= MAX_CONCURRENT_EXEC {
                if *auth_rx.borrow() {
                    let _ = outbound_tx.send(error_result(&correlation_id, "busy", 0));
                }
                return;
            }
            active.insert(
                correlation_id.clone(),
                LiveExecEntry {
                    correlation_id: correlation_id.clone(),
                    scope_unit: None,
                    shell: shell_label,
                    command_preview,
                    started_at: Instant::now(),
                    pid: None,
                    admitted: false,
                    stopping: false,
                    cancel_tx,
                    teardown_tx: teardown_tx.clone(),
                },
            );
        }

        let worker = self.clone();
        let pipe_drain_timeout = self.pipe_drain_timeout;
        let bound_user = self.bound_user.clone();
        #[cfg(test)]
        let pipe_drain_entered_tx = self.pipe_drain_entered_tx.clone();
        #[cfg(test)]
        let test_cleanup = self.test_cleanup;
        tokio::spawn(async move {
            let mut scope_cfg: Option<crate::service::SystemdTransientScopeConfig> = None;
            let mut scope_unit: Option<String> = None;
            let admitted = {
                let _probe_guard = worker.admission_probe_mutex.lock().await;
                if !*auth_rx.borrow() {
                    worker.active.lock().await.remove(&correlation_id);
                    let _ = teardown_tx.send(TrackedTeardownOutcome::ScopeStopped);
                    drop(queue_permit);
                    return;
                }
                if *cancel_rx.borrow() {
                    worker.active.lock().await.remove(&correlation_id);
                    let _ = teardown_tx.send(TrackedTeardownOutcome::ScopeStopped);
                    drop(queue_permit);
                    if *auth_rx.borrow() {
                        let _ = outbound_tx.send(error_result(&correlation_id, "cancelled", 0));
                    }
                    return;
                }

                #[cfg(test)]
                if let Some(ref ov) = worker.test_admission {
                    if let Some(ref entered_tx) = ov.probe_entered_tx {
                        let _ = entered_tx.send(true);
                    }
                    if let Some(delay) = ov.probe_delay {
                        tokio::select! {
                            _ = tokio::time::sleep(delay) => {}
                            _ = wait_cancelled(&mut cancel_rx) => {}
                            _ = wait_auth_revoked(&mut auth_rx) => {}
                        }
                    }
                }

                // Re-check auth and cancellation right after slow probe, before any spawn.
                if !*auth_rx.borrow() {
                    worker.active.lock().await.remove(&correlation_id);
                    let _ = teardown_tx.send(TrackedTeardownOutcome::ScopeStopped);
                    drop(queue_permit);
                    return;
                }
                if *cancel_rx.borrow() {
                    worker.active.lock().await.remove(&correlation_id);
                    let _ = teardown_tx.send(TrackedTeardownOutcome::ScopeStopped);
                    drop(queue_permit);
                    if *auth_rx.borrow() {
                        let _ = outbound_tx.send(error_result(&correlation_id, "cancelled", 0));
                    }
                    return;
                }

                let resolved_cfg = worker.resolve_scope_cfg().await;
                #[cfg(test)]
                let using_mock_scope = worker
                    .test_admission
                    .as_ref()
                    .is_some_and(|o| o.force_scope_cfg.is_some() && !o.use_real_systemd);
                #[cfg(not(test))]
                let using_mock_scope = false;
                if let Some(ref cfg) = resolved_cfg {
                    if !using_mock_scope {
                        crate::service::ensure_exec_systemd_slice_limits_async(cfg).await;
                    }
                }
                let snapshot = worker.probe_environment(resolved_cfg.as_ref()).await;
                let resolved_unit = resolved_cfg
                    .as_ref()
                    .map(|_| crate::service::format_exec_scope_unit_name(&correlation_id));

                // Final post-probe auth/cancellation re-check before modifying active reservation.
                if !*auth_rx.borrow() {
                    worker.active.lock().await.remove(&correlation_id);
                    let _ = teardown_tx.send(TrackedTeardownOutcome::ScopeStopped);
                    drop(queue_permit);
                    return;
                }
                if *cancel_rx.borrow() {
                    worker.active.lock().await.remove(&correlation_id);
                    let _ = teardown_tx.send(TrackedTeardownOutcome::ScopeStopped);
                    drop(queue_permit);
                    if *auth_rx.borrow() {
                        let _ = outbound_tx.send(error_result(&correlation_id, "cancelled", 0));
                    }
                    return;
                }

                let mut active = worker.active.lock().await;
                let admitted_tracked: Vec<LiveExecEntry> = active
                    .values()
                    .filter(|e| e.correlation_id != correlation_id && e.admitted)
                    .cloned()
                    .collect();
                let (workloads, live_scope_count) =
                    build_merged_workloads(&admitted_tracked, &snapshot.systemd);
                match evaluate_exec_admission(
                    admitted_tracked.len(),
                    live_scope_count,
                    resolved_cfg.is_some(),
                    &snapshot,
                ) {
                    Ok(()) => {
                        if let Some(entry) = active.get_mut(&correlation_id) {
                            entry.admitted = true;
                            entry.scope_unit = resolved_unit.clone();
                        }
                        scope_cfg = resolved_cfg;
                        scope_unit = resolved_unit;
                        true
                    }
                    Err(err) => {
                        active.remove(&correlation_id);
                        let _ = teardown_tx.send(TrackedTeardownOutcome::ScopeStopped);
                        if *auth_rx.borrow() {
                            let _ = outbound_tx.send(format_exec_limit_rejection(
                                &correlation_id,
                                &err,
                               live_scope_count,
                                &workloads,
                                &snapshot,
                            ));
                        }
                        false
                    }
                }
            };
            drop(queue_permit);
            if !admitted {
                return;
            }

            let (result, outcome) = execute_single_with_pipe_drain(
                &worker,
                &correlation_id,
                &cmd,
                outbound_tx.clone(),
                cancel_rx,
                &mut auth_rx,
                pipe_drain_timeout,
                scope_cfg,
                scope_unit,
                bound_user.as_deref(),
                #[cfg(test)]
                Some(&pipe_drain_entered_tx),
                #[cfg(test)]
                test_cleanup,
            )
            .await;
            let _ = teardown_tx.send(outcome);
            worker.active.lock().await.remove(&correlation_id);
            if *auth_rx.borrow() {
                let _ = outbound_tx.send(result);
            }
        });
    }

    pub async fn handle_list(
        &self,
        cmd: Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        if !*auth_rx.borrow() {
            return;
        }
        let correlation_id = match cmd.get("correlationId").and_then(|v| v.as_str()) {
            Some(s) if !s.trim().is_empty() && s.len() <= 128 => s.to_string(),
            _ => return,
        };
        let scope_cfg = self.resolve_scope_cfg().await;
        let snapshot = self.probe_environment(scope_cfg.as_ref()).await;
        let tracked: Vec<LiveExecEntry> = {
            let active = self.active.lock().await;
            active.values().cloned().collect()
        };
        let (workloads, live_scope_count) = build_merged_workloads(&tracked, &snapshot.systemd);
        if !*auth_rx.borrow() {
            return;
        }
        let mut reply = json!({
            "type": "machine.exec_list_result",
            "correlationId": correlation_id,
            "ok": true,
            "workloads": workloads.iter().map(|w| w.to_json()).collect::<Vec<_>>(),
            "liveScopeCount": live_scope_count,
            "maxLiveScopes": MAX_LIVE_EXEC_SCOPES,
        });
        if let Some(slice_mem) = snapshot.systemd.slice_memory_bytes {
            reply["sliceMemoryBytes"] = json!(slice_mem);
        }
        if let Some(total) = snapshot.host_total_ram_bytes {
            reply["hostTotalRamBytes"] = json!(total);
        }
        if let Some(avail) = snapshot.host_available_ram_bytes {
            reply["hostAvailableRamBytes"] = json!(avail);
        }
        let _ = outbound_tx.send(reply);
    }

    pub async fn handle_stop(
        &self,
        cmd: Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        if !*auth_rx.borrow() {
            return;
        }
        let correlation_id = match cmd.get("correlationId").and_then(|v| v.as_str()) {
            Some(s) if !s.trim().is_empty() && s.len() <= 128 => s.to_string(),
            _ => return,
        };
        let stop_all = cmd.get("all").and_then(|v| v.as_bool()).unwrap_or(false);
        let raw_target = cmd
            .get("workload")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if !stop_all && raw_target.is_none() {
            let _ = outbound_tx.send(json!({
                "type": "machine.exec_stop_result",
                "correlationId": correlation_id,
                "ok": false,
                "stopped": [],
                "notFound": [],
                "error": "missing_workload",
            }));
            return;
        }
        if let Some(t) = raw_target {
            if !is_valid_exec_stop_target(t) {
                let _ = outbound_tx.send(json!({
                    "type": "machine.exec_stop_result",
                    "correlationId": correlation_id,
                    "ok": false,
                    "stopped": [],
                    "notFound": [t],
                    "error": "invalid_workload_target",
                }));
                return;
            }
        }

        let scope_cfg = self.resolve_scope_cfg().await;
        let snapshot = self.probe_environment(scope_cfg.as_ref()).await;
        let mut stopped: Vec<String> = Vec::new();
        let mut not_found: Vec<String> = Vec::new();
        let mut failed_targets: Vec<String> = Vec::new();
        let mut timed_out_targets: Vec<String> = Vec::new();
        let mut pending_tracked: Vec<(String, Option<String>, watch::Receiver<TrackedTeardownOutcome>)> =
            Vec::new();
        let mut matched_tracked_units: HashSet<String> = HashSet::new();
        let mut probe_failed = false;

        {
            let mut active = self.active.lock().await;
            for entry in active.values_mut() {
                let derived_unit = crate::service::format_exec_scope_unit_name(&entry.correlation_id);
                let is_match = if stop_all {
                    true
                } else if let Some(t) = raw_target {
                    entry.correlation_id == t
                        || entry.scope_unit.as_deref() == Some(t)
                        || derived_unit == t
                } else {
                    false
                };
                if is_match {
                    entry.stopping = true;
                    let _ = entry.cancel_tx.send(true);
                    pending_tracked.push((
                        entry.correlation_id.clone(),
                        entry.scope_unit.clone(),
                        entry.teardown_tx.subscribe(),
                    ));
                    if let Some(u) = &entry.scope_unit {
                        matched_tracked_units.insert(u.clone());
                    } else {
                        matched_tracked_units.insert(derived_unit);
                    }
                }
            }
        }

        let live_unit_set: HashSet<&str> = snapshot
            .systemd
            .live_scopes
            .iter()
            .map(|s| s.unit.as_str())
            .collect();

        if stop_all {
            if scope_cfg.is_some() && !snapshot.systemd.probe_ok {
                probe_failed = true;
            }
            for scope in &snapshot.systemd.live_scopes {
                if matched_tracked_units.contains(&scope.unit) {
                    continue;
                }
                if self.stop_systemd_scope(scope_cfg.as_ref(), &scope.unit).await {
                    stopped.push(scope.unit.clone());
                } else {
                    failed_targets.push(scope.unit.clone());
                }
            }
        } else if let Some(t) = raw_target {
            if pending_tracked.is_empty() {
                if scope_cfg.is_some() && !snapshot.systemd.probe_ok {
                    probe_failed = true;
                } else {
                    let candidate_unit = if crate::service::is_valid_exec_scope_unit_name(t) {
                        Some(t.to_string())
                    } else {
                        let derived = crate::service::format_exec_scope_unit_name(t);
                        if live_unit_set.contains(derived.as_str()) {
                            Some(derived)
                        } else {
                            None
                        }
                    };
                    if let Some(unit) = candidate_unit {
                        if live_unit_set.contains(unit.as_str()) {
                            if self.stop_systemd_scope(scope_cfg.as_ref(), &unit).await {
                                stopped.push(unit);
                            } else {
                                failed_targets.push(unit);
                            }
                        } else {
                            not_found.push(t.to_string());
                        }
                    } else {
                        not_found.push(t.to_string());
                    }
                }
            }
        }

        let wait_deadline = tokio::time::Instant::now() + self.stop_wait_timeout;
        for (tracked_id, tracked_unit, mut teardown_rx) in pending_tracked {
            match tokio::time::timeout_at(
                wait_deadline,
                wait_for_teardown_outcome(&mut teardown_rx),
            )
            .await
            {
                Ok(TrackedTeardownOutcome::ScopeStopped) => {
                    stopped.push(tracked_id);
                }
                Ok(TrackedTeardownOutcome::Exited) => {
                    if scope_cfg.is_some() {
                        let unit = tracked_unit.unwrap_or_else(|| {
                            crate::service::format_exec_scope_unit_name(&tracked_id)
                        });
                        if self.stop_systemd_scope(scope_cfg.as_ref(), &unit).await {
                            stopped.push(tracked_id);
                        } else {
                            failed_targets.push(tracked_id);
                        }
                    } else {
                        stopped.push(tracked_id);
                    }
                }
                Ok(TrackedTeardownOutcome::ScopeStopFailed) | Ok(TrackedTeardownOutcome::Running) => {
                    failed_targets.push(tracked_id);
                }
                Err(_) => {
                    timed_out_targets.push(tracked_id);
                }
            }
        }

        if !*auth_rx.borrow() {
            return;
        }
        let error_msg = if !timed_out_targets.is_empty() {
            Some(format!("stop_timeout:{}", timed_out_targets.join(",")))
        } else if !failed_targets.is_empty() {
            Some(format!("scope_stop_failed:{}", failed_targets.join(",")))
        } else if probe_failed {
            Some("scope_probe_failed".to_string())
        } else {
            None
        };
        let mut reply = json!({
            "type": "machine.exec_stop_result",
            "correlationId": correlation_id,
            "ok": error_msg.is_none(),
            "stopped": stopped,
            "notFound": not_found,
        });
        if let Some(err) = error_msg {
            reply["error"] = json!(err);
        }
        let _ = outbound_tx.send(reply);
    }
}

async fn wait_for_teardown_outcome(
    rx: &mut watch::Receiver<TrackedTeardownOutcome>,
) -> TrackedTeardownOutcome {
    loop {
        let current = *rx.borrow_and_update();
        if current != TrackedTeardownOutcome::Running {
            return current;
        }
        if rx.changed().await.is_err() {
            return *rx.borrow();
        }
    }
}

async fn wait_cancelled(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow_and_update() {
            return;
        }
        if rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

async fn wait_auth_revoked(auth_rx: &mut watch::Receiver<bool>) {
    loop {
        if !*auth_rx.borrow_and_update() {
            return;
        }
        if auth_rx.changed().await.is_err() {
            return;
        }
    }
}

fn normalize_error_message(err: &str) -> &str {
    if err.is_empty() {
        return "unknown_error";
    }
    let end = floor_char_boundary(err, REMOTE_EXEC_MAX_ERROR_BYTES);
    if end == 0 {
        "unknown_error"
    } else {
        &err[..end]
    }
}

fn error_result(correlation_id: &str, err: &str, duration_ms: u64) -> Value {
    error_result_with_stderr(correlation_id, err, "", duration_ms)
}

fn error_result_with_stderr(
    correlation_id: &str,
    err: &str,
    stderr: &str,
    duration_ms: u64,
) -> Value {
    json!({
        "type": "machine.exec_result",
        "correlationId": correlation_id,
        "ok": false,
        "exitCode": Value::Null,
        "stdout": "",
        "stderr": stderr,
        "truncated": false,
        "timedOut": false,
        "durationMs": duration_ms,
        "error": normalize_error_message(err),
    })
}

fn clamp_timeout_ms(raw: Option<&Value>) -> u64 {
    match raw.and_then(|v| v.as_u64()) {
        Some(v) => v.clamp(REMOTE_EXEC_MIN_TIMEOUT_MS, REMOTE_EXEC_MAX_TIMEOUT_MS),
        None => REMOTE_EXEC_DEFAULT_TIMEOUT_MS,
    }
}

fn default_shell() -> &'static str {
    #[cfg(windows)]
    {
        "powershell"
    }
    #[cfg(not(windows))]
    {
        "sh"
    }
}

fn resolve_shell(cmd: &Value) -> Result<&str, &'static str> {
    match cmd.get("shell") {
        None | Some(Value::Null) => Ok(default_shell()),
        Some(Value::String(s)) => Ok(s.as_str()),
        Some(_) => Err("invalid_shell"),
    }
}

fn build_powershell_script(command: &str) -> String {
    format!(
        "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); \
         [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); \
         $OutputEncoding = [Console]::OutputEncoding; \
         try {{ chcp.com 65001 > $null }} catch {{}}; \
         $global:LASTEXITCODE = 0;\n{command}"
    )
}

pub(crate) const WINDOWS_CMD_BOOTSTRAP_ENV: &str = "IMCODES_EDGE_CMD";

pub(crate) fn build_windows_cmd_bootstrap_raw_arg() -> String {
    let chcp = crate::user_context::trusted_windows_chcp_path();
    let cmd = crate::user_context::trusted_windows_cmd_path();
    // Wrap the entire compound command in one explicit outer quote pair for `cmd.exe /d /v:on /s /c`
    // so `/s` strips only the outer pair and leaves inner path quotes intact.
    format!(r#"" "{chcp}" 65001 >nul 2>&1 & "{cmd}" /d /s /c "!IMCODES_EDGE_CMD!" ""#)
}

#[cfg(unix)]
fn wrap_unix_exec_scoped_command(
    raw_prog: &str,
    raw_args: Vec<String>,
    scope: Option<&crate::service::SystemdTransientScopeConfig>,
    extra_scope_args: &[String],
    scope_spec: &crate::service::UnixSystemdScopeSpec,
    runtime_plan: &crate::user_context::UnixRuntimeEnvPlan,
    effective_user: &crate::user_context::UnixCurrentUser,
) -> Command {
    let target_prog = if scope_spec.delegate_priv_drop && raw_prog != "pwsh" {
        crate::user_context::trusted_unix_shell_path(raw_prog)
    } else {
        raw_prog
    };
    let (inner_prog, inner_args) = crate::service::compose_unix_delegated_child_command(
        target_prog,
        &raw_args,
        scope_spec.delegate_priv_drop,
        scope_spec.wrapper_cwd.as_deref(),
        Some(runtime_plan),
        &[],
    );
    let (prog, prog_args) = crate::service::wrap_command_with_systemd_scope(
        scope,
        &inner_prog,
        &inner_args,
        extra_scope_args,
    );
    let mut c = Command::new(prog);
    c.args(prog_args);
    for key in &runtime_plan.env_remove {
        c.env_remove(key);
    }
    let parent_env = if scope_spec.delegate_priv_drop {
        crate::user_context::trusted_unix_wrapper_env(effective_user)
    } else {
        runtime_plan.env.clone()
    };
    for (k, v) in parent_env {
        c.env(k, v);
    }
    c
}

#[cfg(test)]
fn build_shell_command(shell: &str, command: &str, cwd: Option<&str>) -> Result<Command, String> {
    let scope = crate::service::exec_systemd_scope_config();
    let unit = scope.map(|_| crate::service::format_exec_scope_unit_name("test"));
    build_shell_command_with_scope(shell, command, cwd, scope, unit.as_deref())
}

fn build_shell_command_with_scope(
    shell: &str,
    command: &str,
    cwd: Option<&str>,
    scope: Option<&crate::service::SystemdTransientScopeConfig>,
    scope_unit: Option<&str>,
) -> Result<Command, String> {
    build_shell_command_with_user(shell, command, cwd, scope, scope_unit, None)
}

fn build_shell_command_with_user(
    shell: &str,
    command: &str,
    cwd: Option<&str>,
    scope: Option<&crate::service::SystemdTransientScopeConfig>,
    scope_unit: Option<&str>,
    bound_user: Option<&str>,
) -> Result<Command, String> {
    build_shell_command_with_user_and_cwd_support(
        shell,
        command,
        cwd,
        scope,
        scope_unit,
        bound_user,
        crate::service::systemd_run_supports_working_directory(),
    )
}

fn build_shell_command_with_user_and_cwd_support(
    shell: &str,
    command: &str,
    cwd: Option<&str>,
    scope: Option<&crate::service::SystemdTransientScopeConfig>,
    scope_unit: Option<&str>,
    bound_user: Option<&str>,
    supports_working_directory: bool,
) -> Result<Command, String> {
    #[cfg(not(unix))]
    let _ = supports_working_directory;
    if command.contains('\0') {
        return Err("invalid_command".to_string());
    }
    if let Some(dir) = cwd {
        if !Path::new(dir).is_dir() {
            return Err("invalid_cwd".to_string());
        }
    }

    #[cfg(unix)]
    let (target_user, effective_user, runtime_plan, extra_scope_args, scope_spec) = {
        let is_root = unsafe { libc::geteuid() == 0 };
        let target_user = crate::user_context::resolve_bound_user_for_spawn_with(is_root, bound_user)
            .map_err(|(code, msg)| format!("{code}:{msg}"))?;
        let effective_user = crate::user_context::current_unix_user_info();
        let shell_for_env = target_user
            .as_ref()
            .map(|u| u.login_shell.as_str())
            .filter(|s| !s.trim().is_empty() && !crate::user_context::is_nologin_shell(s))
            .or_else(|| {
                let s = effective_user.login_shell.as_str();
                (!s.trim().is_empty() && !crate::user_context::is_nologin_shell(s)).then_some(s)
            })
            .unwrap_or(match shell {
                "bash" => "/bin/bash",
                "powershell" => "pwsh",
                _ => "/bin/sh",
            });
        let env_path = std::env::var("PATH").ok();
        let env_home = std::env::var("HOME").ok();
        let env_user = std::env::var("USER").ok();
        let env_logname = std::env::var("LOGNAME").ok();
        let env_shell = std::env::var("SHELL").ok();
        let env_xdg = std::env::var("XDG_RUNTIME_DIR").ok();
        let runtime_plan = crate::user_context::resolve_unix_runtime_env_and_cwd(
            is_root,
            target_user.as_ref(),
            &effective_user,
            cwd,
            shell_for_env,
            env_path.as_deref(),
            env_home.as_deref(),
            env_user.as_deref(),
            env_logname.as_deref(),
            env_shell.as_deref(),
            env_xdg.as_deref(),
            cfg!(target_os = "macos"),
        )
        .map_err(|(code, msg)| format!("{code}:{msg}"))?;
        let mut extra_scope_args: Vec<String> = match (scope, scope_unit) {
            (Some(cfg), Some(unit)) => crate::service::exec_scope_extra_args(unit, cfg.exec_properties),
            _ => Vec::new(),
        };
        let scope_spec = crate::service::prepare_unix_systemd_scope_with_cwd_support(
            target_user.as_ref(),
            runtime_plan.cwd.as_deref(),
            scope,
            supports_working_directory,
        );
        extra_scope_args.extend(scope_spec.extra_scope_args.iter().cloned());
        (
            target_user,
            effective_user,
            runtime_plan,
            extra_scope_args,
            scope_spec,
        )
    };

    #[cfg(windows)]
    let win_ctx = crate::user_context::resolve_windows_user_context(bound_user, cwd);

    let mut cmd = match shell {
        "bash" => {
            #[cfg(windows)]
            {
                let _ = (scope, scope_unit, &win_ctx);
                return Err("unsupported_shell:bash".to_string());
            }
            #[cfg(not(windows))]
            {
                wrap_unix_exec_scoped_command(
                    "bash",
                    vec!["-c".to_string(), command.to_string()],
                    scope,
                    &extra_scope_args,
                    &scope_spec,
                    &runtime_plan,
                    &effective_user,
                )
            }
        }
        "sh" => {
            #[cfg(windows)]
            {
                let _ = (scope, scope_unit, &win_ctx);
                return Err("unsupported_shell:sh".to_string());
            }
            #[cfg(not(windows))]
            {
                wrap_unix_exec_scoped_command(
                    "sh",
                    vec!["-c".to_string(), command.to_string()],
                    scope,
                    &extra_scope_args,
                    &scope_spec,
                    &runtime_plan,
                    &effective_user,
                )
            }
        }
        "powershell" => {
            let script = build_powershell_script(command);
            #[cfg(windows)]
            {
                let _ = (scope, scope_unit);
                let mut c = Command::new(crate::user_context::trusted_windows_powershell_path());
                c.args([
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-Command",
                    &script,
                ]);
                c.creation_flags(CREATE_NO_WINDOW);
                c
            }
            #[cfg(not(windows))]
            {
                wrap_unix_exec_scoped_command(
                    "pwsh",
                    vec![
                        "-NoLogo".to_string(),
                        "-NoProfile".to_string(),
                        "-NonInteractive".to_string(),
                        "-Command".to_string(),
                        script,
                    ],
                    scope,
                    &extra_scope_args,
                    &scope_spec,
                    &runtime_plan,
                    &effective_user,
                )
            }
        }
        "cmd" => {
            #[cfg(not(windows))]
            {
                let _ = (scope, scope_unit, &extra_scope_args);
                return Err("unsupported_shell:cmd".to_string());
            }
            #[cfg(windows)]
            {
                let _ = (scope, scope_unit);
                if command.trim().is_empty() {
                    return Err("invalid_command".to_string());
                }
                let mut c = Command::new(crate::user_context::trusted_windows_cmd_path());
                c.args(["/d", "/v:on", "/s", "/c"]);
                c.raw_arg(build_windows_cmd_bootstrap_raw_arg());
                c.env(WINDOWS_CMD_BOOTSTRAP_ENV, command);
                c.creation_flags(CREATE_NO_WINDOW);
                c
            }
        }
        other => return Err(format!("invalid_shell:{other}")),
    };

    #[cfg(unix)]
    let (drop_privs, pre_exec_cwd) = {
        let drop_privs = if scope_spec.delegate_priv_drop {
            None
        } else {
            target_user
                .as_ref()
                .map(|u| (u.uid, u.gid, u.supplementary_gids.clone()))
        };
        let pre_exec_cwd = if scope_spec.delegate_priv_drop {
            None
        } else if drop_privs.is_some() {
            match runtime_plan.cwd.as_deref() {
                Some(dir) => Some(
                    std::ffi::CString::new(dir)
                        .map_err(|_| "invalid_cwd".to_string())?,
                ),
                None => None,
            }
        } else {
            if let Some(ref dir) = runtime_plan.cwd {
                cmd.current_dir(dir);
            }
            None
        };
        (drop_privs, pre_exec_cwd)
    };

    #[cfg(windows)]
    {
        for (k, v) in win_ctx.env {
            cmd.env(k, v);
        }
        let effective_cwd = cwd.or(win_ctx.default_cwd.as_deref());
        if let Some(dir) = effective_cwd {
            if Path::new(dir).is_dir() {
                cmd.current_dir(dir);
            }
        }
    }

    #[cfg(not(any(unix, windows)))]
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }

    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.env("LANG", "C.UTF-8");
    cmd.env("LC_ALL", "C.UTF-8");
    cmd.env("PYTHONUTF8", "1");
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.env("DOTNET_CLI_FORCE_UTF8_ENCODING", "1");

    #[cfg(unix)]
    unsafe {
        cmd.pre_exec(move || {
            libc::setpgid(0, 0);
            #[cfg(target_os = "linux")]
            {
                // Raise child oom_score_adj so OOM killer targets runaway commands before the
                // daemon or unrelated host workloads. Raw syscalls only (async-signal-safe).
                const PATH: &[u8] = b"/proc/self/oom_score_adj\0";
                const VAL: &[u8] = b"800";
                let fd = libc::open(
                    PATH.as_ptr().cast::<libc::c_char>(),
                    libc::O_WRONLY | libc::O_CLOEXEC,
                );
                if fd >= 0 {
                    let _ = libc::write(fd, VAL.as_ptr().cast::<libc::c_void>(), VAL.len());
                    let _ = libc::close(fd);
                }
            }
            if let Some((uid, gid, ref supplementary_gids)) = drop_privs {
                if libc::setgroups(
                    supplementary_gids.len() as _,
                    supplementary_gids.as_ptr(),
                ) == -1
                {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::setgid(gid) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::setuid(uid) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            if let Some(ref c_dir) = pre_exec_cwd {
                if libc::chdir(c_dir.as_ptr()) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }

    Ok(cmd)
}

trait ChildReapOps {
    fn start_kill_nonblocking(&mut self) -> std::io::Result<()>;
    fn wait_exit(
        &mut self,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<Output = std::io::Result<std::process::ExitStatus>> + Send + '_,
        >,
    >;
}

impl ChildReapOps for tokio::process::Child {
    fn start_kill_nonblocking(&mut self) -> std::io::Result<()> {
        self.start_kill()
    }

    fn wait_exit(
        &mut self,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<Output = std::io::Result<std::process::ExitStatus>> + Send + '_,
        >,
    > {
        Box::pin(self.wait())
    }
}

#[cfg(test)]
struct PendingWaitProcess<'a> {
    child: Option<&'a mut tokio::process::Child>,
    start_kill_calls: usize,
}

#[cfg(test)]
impl<'a> PendingWaitProcess<'a> {
    fn new(child: Option<&'a mut tokio::process::Child>) -> Self {
        Self {
            child,
            start_kill_calls: 0,
        }
    }
}

#[cfg(test)]
impl ChildReapOps for PendingWaitProcess<'_> {
    fn start_kill_nonblocking(&mut self) -> std::io::Result<()> {
        self.start_kill_calls += 1;
        if let Some(child) = self.child.as_mut() {
            child.start_kill()
        } else {
            Ok(())
        }
    }

    fn wait_exit(
        &mut self,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<Output = std::io::Result<std::process::ExitStatus>> + Send + '_,
        >,
    > {
        Box::pin(std::future::pending())
    }
}

async fn reap_child_with_budget<C: ChildReapOps + ?Sized>(
    child: &mut C,
    wait_budget: Option<Duration>,
    reap_budget: Duration,
) -> bool {
    if let Some(budget) = wait_budget {
        if tokio::time::timeout(budget, child.wait_exit())
            .await
            .is_ok()
        {
            return true;
        }
    }
    let _ = child.start_kill_nonblocking();
    tokio::time::timeout(reap_budget, child.wait_exit())
        .await
        .is_ok()
}

async fn kill_process_tree(
    worker: &MachineExecWorker,
    child: &mut tokio::process::Child,
    scope_cfg: Option<&crate::service::SystemdTransientScopeConfig>,
    scope_unit: Option<&str>,
    #[cfg(test)] test_cleanup: Option<TestCleanupConfig>,
) -> bool {
    let reap_budget = {
        #[cfg(test)]
        {
            test_cleanup.map_or(POST_KILL_WAIT_TIMEOUT, |c| c.reap_budget)
        }
        #[cfg(not(test))]
        {
            POST_KILL_WAIT_TIMEOUT
        }
    };
    #[cfg(any(windows, test))]
    let taskkill_budget = {
        #[cfg(test)]
        {
            test_cleanup.map_or(
                {
                    #[cfg(windows)]
                    {
                        TASKKILL_TIMEOUT
                    }
                    #[cfg(not(windows))]
                    {
                        POST_KILL_WAIT_TIMEOUT
                    }
                },
                |c| c.taskkill_budget,
            )
        }
        #[cfg(not(test))]
        {
            TASKKILL_TIMEOUT
        }
    };

    if let Some(pid) = child.id() {
        #[cfg(unix)]
        unsafe {
            libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
        }
        #[cfg(windows)]
        {
            let mut kill_cmd = tokio::process::Command::new("taskkill");
            kill_cmd
                .args(["/F", "/T", "/PID", &pid.to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .creation_flags(CREATE_NO_WINDOW);
            if let Ok(mut kill_child) = kill_cmd.spawn() {
                reap_child_with_budget(&mut kill_child, Some(taskkill_budget), reap_budget).await;
            }
        }
    }

    // Stop the full systemd transient `.scope` (if any) so `setsid`/`nohup`
    // descendants in another PGID within the scope also terminate cleanly.
    let scope_stopped = if let Some(unit) = scope_unit {
        worker.stop_systemd_scope(scope_cfg, unit).await
    } else {
        true
    };

    #[cfg(test)]
    if let Some(cfg) = test_cleanup {
        if cfg.simulate_pending_taskkill {
            let mut pending_tk = PendingWaitProcess::new(None);
            let tk_reaped =
                reap_child_with_budget(&mut pending_tk, Some(taskkill_budget), reap_budget).await;
            assert!(!tk_reaped);
            assert_eq!(pending_tk.start_kill_calls, 1);
        }
        if cfg.simulate_pending_target_wait {
            let mut pending_target = PendingWaitProcess::new(Some(child));
            let target_reaped =
                reap_child_with_budget(&mut pending_target, None, reap_budget).await;
            assert!(!target_reaped);
            assert_eq!(pending_target.start_kill_calls, 1);
            return false;
        }
    }

    let child_reaped = reap_child_with_budget(child, None, reap_budget).await;
    scope_stopped && child_reaped
}

struct StreamCapture {
    text: String,
    truncated: bool,
}

async fn await_stream_capture(
    mut handle: tokio::task::JoinHandle<StreamCapture>,
    drain_timeout: Option<Duration>,
) -> StreamCapture {
    match drain_timeout {
        None => handle.await.unwrap_or(StreamCapture {
            text: String::new(),
            truncated: false,
        }),
        Some(limit) => match tokio::time::timeout(limit, &mut handle).await {
            Ok(res) => res.unwrap_or(StreamCapture {
                text: String::new(),
                truncated: false,
            }),
            Err(_) => {
                handle.abort();
                let _ = handle.await;
                StreamCapture {
                    text: String::new(),
                    truncated: true,
                }
            }
        },
    }
}

async fn pump_stream<R: AsyncRead + Unpin>(
    mut reader: R,
    stream_name: &'static str,
    correlation_id: String,
    outbound_tx: mpsc::UnboundedSender<Value>,
    seq_counter: Arc<Mutex<u64>>,
    auth_rx: watch::Receiver<bool>,
) -> StreamCapture {
    let mut raw_buf = [0u8; 32 * 1024];
    let mut pending: Vec<u8> = Vec::new();
    let mut acc = String::new();
    let mut total_bytes = 0usize;
    let mut truncated = false;

    loop {
        let n = match reader.read(&mut raw_buf).await {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => break,
        };
        if truncated || !*auth_rx.borrow() {
            // Drain remaining pipe data without allocating unbounded memory so child won't block.
            continue;
        }
        pending.extend_from_slice(&raw_buf[..n]);

        while !pending.is_empty() && !truncated {
            let take = find_valid_utf8_prefix_len(&pending, REMOTE_EXEC_MAX_CHUNK_BYTES);
            if take == 0 {
                // Incomplete multi-byte UTF-8 char at tail; wait for more bytes unless invalid > 4 bytes.
                if pending.len() < 4 {
                    break;
                }
                // Decode with replacement for invalid sequence prefix
                let s = String::from_utf8_lossy(&pending).into_owned();
                pending.clear();
                forward_text_pieces(
                    &s,
                    stream_name,
                    &correlation_id,
                    &outbound_tx,
                    &seq_counter,
                    &auth_rx,
                    &mut acc,
                    &mut total_bytes,
                    &mut truncated,
                )
                .await;
                break;
            }
            let slice = pending.drain(..take).collect::<Vec<u8>>();
            let text = String::from_utf8_lossy(&slice).into_owned();
            forward_text_pieces(
                &text,
                stream_name,
                &correlation_id,
                &outbound_tx,
                &seq_counter,
                &auth_rx,
                &mut acc,
                &mut total_bytes,
                &mut truncated,
            )
            .await;
        }
    }

    if !pending.is_empty() && !truncated && *auth_rx.borrow() {
        let text = String::from_utf8_lossy(&pending).into_owned();
        forward_text_pieces(
            &text,
            stream_name,
            &correlation_id,
            &outbound_tx,
            &seq_counter,
            &auth_rx,
            &mut acc,
            &mut total_bytes,
            &mut truncated,
        )
        .await;
    }

    StreamCapture {
        text: acc,
        truncated,
    }
}

fn find_valid_utf8_prefix_len(buf: &[u8], max_len: usize) -> usize {
    let limit = buf.len().min(max_len);
    match std::str::from_utf8(&buf[..limit]) {
        Ok(_) => limit,
        Err(e) => {
            if e.valid_up_to() > 0 {
                e.valid_up_to()
            } else if e.error_len().is_some() {
                // Invalid sequence right at byte 0; consume whole prefix via lossy
                limit
            } else {
                // Incomplete multibyte sequence starting at byte 0
                0
            }
        }
    }
}

fn floor_char_boundary(s: &str, max_bytes: usize) -> usize {
    if s.len() <= max_bytes {
        return s.len();
    }
    let mut idx = max_bytes;
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

#[allow(clippy::too_many_arguments)]
async fn forward_text_pieces(
    text: &str,
    stream_name: &'static str,
    correlation_id: &str,
    outbound_tx: &mpsc::UnboundedSender<Value>,
    seq_counter: &Arc<Mutex<u64>>,
    auth_rx: &watch::Receiver<bool>,
    acc: &mut String,
    total_bytes: &mut usize,
    truncated: &mut bool,
) {
    let mut offset = 0usize;
    while offset < text.len() && !*truncated {
        if !*auth_rx.borrow() {
            *truncated = true;
            break;
        }
        let remaining_cap = REMOTE_EXEC_MAX_OUTPUT_BYTES.saturating_sub(*total_bytes);
        if remaining_cap == 0 {
            *truncated = true;
            break;
        }
        let max_slice = remaining_cap.min(REMOTE_EXEC_MAX_CHUNK_BYTES);
        let rel = floor_char_boundary(&text[offset..], max_slice);
        if rel == 0 {
            *truncated = true;
            break;
        }
        let piece = &text[offset..offset + rel];
        *total_bytes += piece.len();
        acc.push_str(piece);

        let mut seq_guard = seq_counter.lock().await;
        let seq = *seq_guard;
        *seq_guard += 1;
        drop(seq_guard);

        if *auth_rx.borrow() {
            let _ = outbound_tx.send(json!({
                "type": "machine.exec_chunk",
                "correlationId": correlation_id,
                "seq": seq,
                "stream": stream_name,
                "chunk": piece,
            }));
        }

        offset += rel;
        if *total_bytes >= REMOTE_EXEC_MAX_OUTPUT_BYTES && offset < text.len() {
            *truncated = true;
        }
    }
}

#[allow(dead_code)]
async fn execute_single(
    correlation_id: &str,
    cmd: &Value,
    outbound_tx: mpsc::UnboundedSender<Value>,
    cancel_rx: watch::Receiver<bool>,
    auth_rx: &mut watch::Receiver<bool>,
) -> Value {
    let worker = MachineExecWorker::new();
    execute_single_with_pipe_drain(
        &worker,
        correlation_id,
        cmd,
        outbound_tx,
        cancel_rx,
        auth_rx,
        POST_KILL_PIPE_DRAIN_TIMEOUT,
        None,
        None,
        None,
        #[cfg(test)]
        None,
        #[cfg(test)]
        None,
    )
    .await
    .0
}

#[allow(clippy::too_many_arguments)]
async fn execute_single_with_pipe_drain(
    worker: &MachineExecWorker,
    correlation_id: &str,
    cmd: &Value,
    outbound_tx: mpsc::UnboundedSender<Value>,
    mut cancel_rx: watch::Receiver<bool>,
    auth_rx: &mut watch::Receiver<bool>,
    pipe_drain_timeout: Duration,
    scope_cfg: Option<crate::service::SystemdTransientScopeConfig>,
    scope_unit: Option<String>,
    bound_user: Option<&str>,
    #[cfg(test)] pipe_drain_entered_tx: Option<&watch::Sender<usize>>,
    #[cfg(test)] test_cleanup: Option<TestCleanupConfig>,
) -> (Value, TrackedTeardownOutcome) {
    if !*auth_rx.borrow() {
        return (
            error_result(correlation_id, "cancelled", 0),
            TrackedTeardownOutcome::ScopeStopped,
        );
    }
    let started = Instant::now();
    let shell = match resolve_shell(cmd) {
        Ok(s) => s,
        Err(e) => {
            return (
                error_result(correlation_id, e, 0),
                TrackedTeardownOutcome::ScopeStopped,
            )
        }
    };
    let command = match cmd.get("command").and_then(|v| v.as_str()) {
        Some(c) if c.len() <= REMOTE_EXEC_MAX_COMMAND_BYTES => c,
        _ => {
            return (
                error_result(correlation_id, "invalid_command", 0),
                TrackedTeardownOutcome::ScopeStopped,
            )
        }
    };
    let cwd = cmd.get("cwd").and_then(|v| v.as_str());
    let timeout_ms = clamp_timeout_ms(cmd.get("timeoutMs"));

    #[cfg(test)]
    let using_mock_scope = worker
        .test_admission
        .as_ref()
        .is_some_and(|o| o.force_scope_cfg.is_some() && !o.use_real_systemd);
    #[cfg(not(test))]
    let using_mock_scope = false;
    let spawn_scope_cfg = if using_mock_scope {
        None
    } else {
        scope_cfg.as_ref()
    };
    let spawn_scope_unit = if using_mock_scope {
        None
    } else {
        scope_unit.as_deref()
    };

    let mut process_cmd = match build_shell_command_with_user(
        shell,
        command,
        cwd,
        spawn_scope_cfg,
        spawn_scope_unit,
        bound_user,
    ) {
        Ok(c) => c,
        Err(e) => {
            return (
                error_result(correlation_id, &e, started.elapsed().as_millis() as u64),
                TrackedTeardownOutcome::ScopeStopped,
            )
        }
    };

    let mut child = match process_cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return (
                error_result(
                    correlation_id,
                    &format!("spawn_failed:{e}"),
                    started.elapsed().as_millis() as u64,
                ),
                TrackedTeardownOutcome::ScopeStopped,
            )
        }
    };
    if let Some(pid) = child.id() {
        let mut active = worker.active.lock().await;
        if let Some(entry) = active.get_mut(correlation_id) {
            entry.pid = Some(pid);
        }
    }

    let stdout_pipe = child.stdout.take().expect("piped stdout");
    let stderr_pipe = child.stderr.take().expect("piped stderr");
    let seq_counter = Arc::new(Mutex::new(0u64));

    let stdout_task = tokio::spawn(pump_stream(
        stdout_pipe,
        "stdout",
        correlation_id.to_string(),
        outbound_tx.clone(),
        seq_counter.clone(),
        auth_rx.clone(),
    ));
    let stderr_task = tokio::spawn(pump_stream(
        stderr_pipe,
        "stderr",
        correlation_id.to_string(),
        outbound_tx,
        seq_counter,
        auth_rx.clone(),
    ));

    let mut timed_out = false;
    let mut cancelled = false;
    let mut cleanup_ok = true;
    let mut wait_error: Option<String> = None;
    let overall_deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);

    let exit_status = tokio::select! {
        res = child.wait() => match res {
            Ok(status) => Some(status),
            Err(e) => {
                wait_error = Some(format!("wait_failed:{e}"));
                None
            }
        },
        _ = tokio::time::sleep_until(overall_deadline) => {
            timed_out = true;
            cleanup_ok &= kill_process_tree(
                worker,
                &mut child,
                scope_cfg.as_ref(),
                scope_unit.as_deref(),
                #[cfg(test)]
                test_cleanup,
            )
            .await;
            None
        }
        _ = wait_cancelled(&mut cancel_rx) => {
            cancelled = true;
            cleanup_ok &= kill_process_tree(
                worker,
                &mut child,
                scope_cfg.as_ref(),
                scope_unit.as_deref(),
                #[cfg(test)]
                test_cleanup,
            )
            .await;
            None
        }
        _ = wait_auth_revoked(auth_rx) => {
            cancelled = true;
            cleanup_ok &= kill_process_tree(
                worker,
                &mut child,
                scope_cfg.as_ref(),
                scope_unit.as_deref(),
                #[cfg(test)]
                test_cleanup,
            )
            .await;
            None
        }
    };

    let (stdout_cap, stderr_cap) = if timed_out || cancelled {
        tokio::join!(
            await_stream_capture(stdout_task, Some(pipe_drain_timeout)),
            await_stream_capture(stderr_task, Some(pipe_drain_timeout)),
        )
    } else {
        #[cfg(test)]
        if let Some(tx) = pipe_drain_entered_tx {
            tx.send_modify(|n| *n += 1);
        }
        let remaining = overall_deadline.saturating_duration_since(tokio::time::Instant::now());
        let drain_deadline = tokio::time::Instant::now() + remaining.min(pipe_drain_timeout);
        let (mut stdout_task, mut stderr_task) = (stdout_task, stderr_task);
        let mut stdout_done: Option<StreamCapture> = None;
        let mut stderr_done: Option<StreamCapture> = None;
        while stdout_done.is_none() || stderr_done.is_none() {
            tokio::select! {
                res = &mut stdout_task, if stdout_done.is_none() => {
                    stdout_done = Some(res.unwrap_or(StreamCapture { text: String::new(), truncated: false }));
                }
                res = &mut stderr_task, if stderr_done.is_none() => {
                    stderr_done = Some(res.unwrap_or(StreamCapture { text: String::new(), truncated: false }));
                }
                _ = tokio::time::sleep_until(drain_deadline) => {
                    if stdout_done.is_none() {
                        stdout_task.abort();
                        let _ = (&mut stdout_task).await;
                        stdout_done = Some(StreamCapture { text: String::new(), truncated: true });
                    }
                    if stderr_done.is_none() {
                        stderr_task.abort();
                        let _ = (&mut stderr_task).await;
                        stderr_done = Some(StreamCapture { text: String::new(), truncated: true });
                    }
                }
                _ = wait_cancelled(&mut cancel_rx) => {
                    cancelled = true;
                    cleanup_ok &= kill_process_tree(
                        worker,
                        &mut child,
                        scope_cfg.as_ref(),
                        scope_unit.as_deref(),
                        #[cfg(test)]
                        test_cleanup,
                    )
                    .await;
                    if stdout_done.is_none() {
                        stdout_task.abort();
                        let _ = (&mut stdout_task).await;
                        stdout_done = Some(StreamCapture { text: String::new(), truncated: true });
                    }
                    if stderr_done.is_none() {
                        stderr_task.abort();
                        let _ = (&mut stderr_task).await;
                        stderr_done = Some(StreamCapture { text: String::new(), truncated: true });
                    }
                }
                _ = wait_auth_revoked(auth_rx) => {
                    cancelled = true;
                    cleanup_ok &= kill_process_tree(
                        worker,
                        &mut child,
                        scope_cfg.as_ref(),
                        scope_unit.as_deref(),
                        #[cfg(test)]
                        test_cleanup,
                    )
                    .await;
                    if stdout_done.is_none() {
                        stdout_task.abort();
                        let _ = (&mut stdout_task).await;
                        stdout_done = Some(StreamCapture { text: String::new(), truncated: true });
                    }
                    if stderr_done.is_none() {
                        stderr_task.abort();
                        let _ = (&mut stderr_task).await;
                        stderr_done = Some(StreamCapture { text: String::new(), truncated: true });
                    }
                }
            }
        }
        (
            stdout_done.unwrap_or(StreamCapture {
                text: String::new(),
                truncated: false,
            }),
            stderr_done.unwrap_or(StreamCapture {
                text: String::new(),
                truncated: false,
            }),
        )
    };

    let mut scope_stopped_confirmed = timed_out || cancelled;
    if !scope_stopped_confirmed && *cancel_rx.borrow() {
        cancelled = true;
        cleanup_ok &= kill_process_tree(
            worker,
            &mut child,
            scope_cfg.as_ref(),
            scope_unit.as_deref(),
            #[cfg(test)]
            test_cleanup,
        )
        .await;
        scope_stopped_confirmed = true;
    }
    let teardown_outcome = if !cleanup_ok {
        TrackedTeardownOutcome::ScopeStopFailed
    } else if scope_stopped_confirmed {
        TrackedTeardownOutcome::ScopeStopped
    } else {
        TrackedTeardownOutcome::Exited
    };

    let duration_ms = started.elapsed().as_millis() as u64;
    let truncated = stdout_cap.truncated || stderr_cap.truncated;
    let exit_code = exit_status.and_then(|s| s.code());
    #[cfg(unix)]
    let signal = exit_status.and_then(|s| s.signal());
    #[cfg(not(unix))]
    let signal: Option<i32> = None;

    (
        build_exec_result(
            correlation_id,
            stdout_cap.text,
            stderr_cap.text,
            truncated,
            timed_out,
            cancelled,
            wait_error.as_deref(),
            exit_code,
            signal,
            duration_ms,
        ),
        teardown_outcome,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_exec_result(
    correlation_id: &str,
    stdout: String,
    stderr: String,
    truncated: bool,
    timed_out: bool,
    cancelled: bool,
    wait_error: Option<&str>,
    exit_code: Option<i32>,
    signal: Option<i32>,
    duration_ms: u64,
) -> Value {
    let failure_error: Option<String> = if timed_out {
        Some("timeout".to_string())
    } else if cancelled {
        Some("cancelled".to_string())
    } else if let Some(err) = wait_error {
        Some(err.to_string())
    } else if exit_code.is_some() {
        None
    } else if let Some(sig) = signal {
        Some(format!("process terminated by signal {sig}"))
    } else {
        Some("process terminated without exit code".to_string())
    };

    let (ok, reported_exit_code) = if failure_error.is_none() {
        (true, exit_code)
    } else {
        (false, None)
    };

    let mut result = json!({
        "type": "machine.exec_result",
        "correlationId": correlation_id,
        "ok": ok,
        "exitCode": reported_exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "truncated": truncated,
        "timedOut": timed_out,
        "durationMs": duration_ms,
    });

    if let Some(err) = failure_error {
        result["error"] = json!(normalize_error_message(&err));
    }

    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn executes_shell_and_streams_utf8_chunks() {
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        #[cfg(windows)]
        let (shell, cmd_str) = ("cmd", "echo hello-edge-测试");
        #[cfg(not(windows))]
        let (shell, cmd_str) = ("sh", "printf 'hello-edge-测试\\n'");

        let (_auth_tx, auth_rx) = watch::channel(true);
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-1",
                    "shell": shell,
                    "command": cmd_str,
                    "timeoutMs": 30_000
                }),
                tx,
                auth_rx,
            )
            .await;

        let mut chunks = Vec::new();
        let mut final_msg = None;
        while let Some(msg) = rx.recv().await {
            if msg["type"] == "machine.exec_result" {
                final_msg = Some(msg);
                break;
            }
            chunks.push(msg);
        }
        let res = final_msg.expect("result");
        assert_eq!(res["ok"], true, "exec_result failed: {res:?}");
        assert_eq!(res["exitCode"], 0, "exec_result exitCode: {res:?}");
        assert!(res["stdout"].as_str().unwrap().contains("hello-edge-测试"));
        assert!(!chunks.is_empty());
        assert_eq!(chunks[0]["seq"], 0);
        worker.wait_until_idle_for_test().await;
    }

    #[tokio::test]
    async fn kills_process_group_on_timeout_and_enforces_cap() {
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        #[cfg(not(windows))]
        let (shell, cmd_str) = ("sh", "sleep 10");
        #[cfg(windows)]
        let (shell, cmd_str) = ("cmd", "ping -n 15 127.0.0.1 >nul");

        let (_auth_tx, auth_rx) = watch::channel(true);
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-timeout",
                    "shell": shell,
                    "command": cmd_str,
                    "timeoutMs": 1000
                }),
                tx,
                auth_rx,
            )
            .await;

        let mut res = None;
        while let Some(msg) = rx.recv().await {
            if msg["type"] == "machine.exec_result" {
                res = Some(msg);
                break;
            }
        }
        let res = res.unwrap();
        assert_eq!(res["ok"], false);
        assert_eq!(res["timedOut"], true);
        assert_eq!(res["error"], "timeout");
    }

    #[tokio::test]
    async fn enforces_concurrency_cap_of_10_with_busy() {
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        #[cfg(not(windows))]
        let (shell, cmd_str) = ("sh", "sleep 2");
        #[cfg(windows)]
        let (shell, cmd_str) = ("cmd", "ping -n 4 127.0.0.1 >nul");

        let (_auth_tx, auth_rx) = watch::channel(true);
        for i in 0..10 {
            worker
                .dispatch(
                    json!({
                        "type": "machine.exec",
                        "correlationId": format!("busy-{i}"),
                        "shell": shell,
                        "command": cmd_str,
                        "timeoutMs": 15_000
                    }),
                    tx.clone(),
                    auth_rx.clone(),
                )
                .await;
        }
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "busy-11",
                    "shell": shell,
                    "command": cmd_str,
                    "timeoutMs": 15_000
                }),
                tx,
                auth_rx,
            )
            .await;

        let mut saw_busy = false;
        while let Some(msg) = rx.recv().await {
            if msg["type"] == "machine.exec_result" && msg["correlationId"] == "busy-11" {
                assert_eq!(msg["ok"], false);
                assert_eq!(msg["error"], "busy");
                saw_busy = true;
                break;
            }
        }
        assert!(saw_busy);
        worker.cancel_all().await;
    }

    #[test]
    fn chunks_multibyte_utf8_safely_at_char_boundaries() {
        let text = "😀".repeat(20_000); // 80,000 bytes (> 65,536)
        let boundary = floor_char_boundary(&text, REMOTE_EXEC_MAX_CHUNK_BYTES);
        assert!(boundary <= REMOTE_EXEC_MAX_CHUNK_BYTES);
        assert_eq!(boundary % 4, 0);
    }

    #[tokio::test]
    async fn revoked_session_kills_active_exec_and_suppresses_late_output() {
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (auth_tx, auth_rx) = watch::channel(true);
        #[cfg(not(windows))]
        let (shell, cmd_str) = ("sh", "sleep 5 && echo should-not-appear");
        #[cfg(windows)]
        let (shell, cmd_str) = ("cmd", "ping -n 6 127.0.0.1 >nul && echo should-not-appear");

        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-rev-exec",
                    "shell": shell,
                    "command": cmd_str,
                    "timeoutMs": 10_000
                }),
                tx,
                auth_rx,
            )
            .await;

        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(worker.active_count().await, 1);
        let _ = auth_tx.send(false);

        for _ in 0..30 {
            if worker.active_count().await == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(worker.active_count().await, 0);
        assert!(
            rx.try_recv().is_err(),
            "revoked session must suppress final exec_result"
        );
    }

    #[tokio::test]
    async fn await_stream_capture_aborts_open_pipe_after_timeout() {
        use tokio::io::AsyncWriteExt;

        let (mut writer, reader) = tokio::io::duplex(1024);
        let (tx, _rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        let seq = Arc::new(Mutex::new(0));

        // Simulate a detached grandchild holding the write end open without closing it.
        let handle = tokio::spawn(pump_stream(
            reader,
            "stdout",
            "corr-pipe-leak".to_string(),
            tx,
            seq,
            auth_rx,
        ));

        let started = Instant::now();
        let cap = await_stream_capture(handle, Some(Duration::from_millis(50))).await;
        assert!(started.elapsed() < Duration::from_millis(500));
        assert!(cap.text.is_empty());
        assert!(cap.truncated);
        // Reader handle must have been aborted & dropped, closing our duplex read end.
        assert!(writer.write_all(b"after-abort").await.is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn normal_exit_with_detached_pipe_holder_converges_marks_truncated_and_frees_slot() {
        let worker =
            MachineExecWorker::with_pipe_drain_timeout_for_test(Duration::from_millis(120));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // Parent sh outputs and exits 0 immediately while background grandchild holds stdout/stderr open.
        let started = Instant::now();
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-normal-pipe-leak",
                    "shell": "sh",
                    "command": "printf 'parent-done\\n'; (sleep 2) &",
                    "timeoutMs": 5_000
                }),
                tx,
                auth_rx,
            )
            .await;

        let mut chunks = String::new();
        let mut final_msg = None;
        while let Some(msg) = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("must converge well before grandchild or timeoutMs")
        {
            if msg["type"] == "machine.exec_result" {
                final_msg = Some(msg);
                break;
            }
            if msg["type"] == "machine.exec_chunk" {
                chunks.push_str(msg["chunk"].as_str().unwrap_or(""));
            }
        }
        let res = final_msg.expect("exec_result");
        assert!(started.elapsed() < Duration::from_millis(1_500));
        assert_eq!(res["ok"], true);
        assert_eq!(res["exitCode"], 0);
        assert_eq!(res["timedOut"], false);
        assert_eq!(res["truncated"], true);
        assert!(chunks.contains("parent-done"));
        worker.wait_until_idle_for_test().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn normal_exit_pipe_drain_converges_on_cancel_and_auth_revocation() {
        // 1) Cancellation during open-pipe drain after parent exit converges immediately.
        let worker_cancel =
            MachineExecWorker::with_pipe_drain_timeout_for_test(Duration::from_secs(5));
        let (tx1, mut rx1) = mpsc::unbounded_channel();
        let (_auth_tx1, auth_rx1) = watch::channel(true);
        worker_cancel
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-drain-cancel",
                    "shell": "sh",
                    "command": "(sleep 2) &",
                    "timeoutMs": 10_000
                }),
                tx1,
                auth_rx1,
            )
            .await;

        worker_cancel.wait_for_pipe_drain_entered_for_test().await;
        worker_cancel.cancel_all().await;
        let msg = tokio::time::timeout(Duration::from_secs(1), rx1.recv())
            .await
            .expect("cancel during drain must converge immediately")
            .expect("exec_result");
        assert_eq!(msg["type"], "machine.exec_result");
        assert_eq!(msg["ok"], false);
        assert!(msg["exitCode"].is_null());
        assert_eq!(msg["error"], "cancelled");
        assert_eq!(msg["truncated"], true);
        worker_cancel.wait_until_idle_for_test().await;

        // 2) Auth revocation during open-pipe drain suppresses final result and frees slot.
        let worker_auth =
            MachineExecWorker::with_pipe_drain_timeout_for_test(Duration::from_secs(5));
        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let (auth_tx2, auth_rx2) = watch::channel(true);
        worker_auth
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-drain-auth-rev",
                    "shell": "sh",
                    "command": "(sleep 2) &",
                    "timeoutMs": 10_000
                }),
                tx2,
                auth_rx2,
            )
            .await;
        worker_auth.wait_for_pipe_drain_entered_for_test().await;
        let _ = auth_tx2.send(false);
        worker_auth.wait_until_idle_for_test().await;
        assert!(rx2.try_recv().is_err());
    }

    #[tokio::test]
    async fn timeout_kills_runaway_process_and_releases_exec_slot() {
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        #[cfg(not(windows))]
        let (shell, cmd_str) = ("sh", "sleep 5");
        #[cfg(windows)]
        let (shell, cmd_str) = ("cmd", "ping -n 6 127.0.0.1 >nul");

        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-timeout-slot",
                    "shell": shell,
                    "command": cmd_str,
                    "timeoutMs": REMOTE_EXEC_MIN_TIMEOUT_MS
                }),
                tx,
                auth_rx,
            )
            .await;

        let mut got_timeout = false;
        while let Some(msg) = rx.recv().await {
            if msg["type"] == "machine.exec_result" && msg["correlationId"] == "corr-timeout-slot" {
                assert_eq!(msg["ok"], false);
                assert_eq!(msg["timedOut"], true);
                assert_eq!(msg["error"], "timeout");
                got_timeout = true;
                break;
            }
        }
        assert!(got_timeout);
        for _ in 0..20 {
            if worker.active_count().await == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(worker.active_count().await, 0);
    }

    #[test]
    fn resolves_shell_and_validates_supported_shells_without_spawning() {
        assert_eq!(resolve_shell(&json!({})), Ok(default_shell()));
        assert_eq!(
            resolve_shell(&json!({ "shell": null })),
            Ok(default_shell())
        );
        assert_eq!(
            resolve_shell(&json!({ "shell": "powershell" })),
            Ok("powershell")
        );
        assert_eq!(resolve_shell(&json!({ "shell": "" })), Ok(""));
        assert_eq!(resolve_shell(&json!({ "shell": "zsh" })), Ok("zsh"));
        assert_eq!(
            resolve_shell(&json!({ "shell": 123 })),
            Err("invalid_shell")
        );
        assert_eq!(
            resolve_shell(&json!({ "shell": true })),
            Err("invalid_shell")
        );
        assert_eq!(
            resolve_shell(&json!({ "shell": ["sh"] })),
            Err("invalid_shell")
        );

        assert!(build_shell_command(default_shell(), "echo ok", None).is_ok());
        assert_eq!(
            build_shell_command("", "echo ok", None).unwrap_err(),
            "invalid_shell:"
        );
        assert_eq!(
            build_shell_command("zsh", "echo ok", None).unwrap_err(),
            "invalid_shell:zsh"
        );
    }

    #[tokio::test]
    async fn defaults_absent_or_null_shell_and_rejects_invalid_or_non_string_shells() {
        let worker = MachineExecWorker::new();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // 1. Omitted shell defaults to OS default (`sh` on non-Windows, `powershell` on Windows).
        // Use a generous 60s timeout because cold-starting Windows PowerShell under parallel CI can exceed 5s.
        let (tx_omitted, mut rx_omitted) = mpsc::unbounded_channel();
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-shell-omitted",
                    "command": "echo ok-omitted",
                    "timeoutMs": 60_000
                }),
                tx_omitted,
                auth_rx.clone(),
            )
            .await;
        let mut omitted_result = None;
        while let Some(msg) = rx_omitted.recv().await {
            if msg["type"] == "machine.exec_result" && msg["correlationId"] == "corr-shell-omitted"
            {
                omitted_result = Some(msg);
                break;
            }
        }
        let omitted_res = omitted_result.expect("omitted shell result");
        assert_eq!(
            omitted_res["ok"], true,
            "omitted shell failed: {omitted_res:?}"
        );
        assert_eq!(
            omitted_res["exitCode"], 0,
            "omitted shell exitCode: {omitted_res:?}"
        );

        // 2. Explicit null shell also defaults cleanly
        let (tx_null, mut rx_null) = mpsc::unbounded_channel();
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-shell-null",
                    "shell": null,
                    "command": "echo ok-null",
                    "timeoutMs": 60_000
                }),
                tx_null,
                auth_rx.clone(),
            )
            .await;
        let mut null_result = None;
        while let Some(msg) = rx_null.recv().await {
            if msg["type"] == "machine.exec_result" && msg["correlationId"] == "corr-shell-null" {
                null_result = Some(msg);
                break;
            }
        }
        let null_res = null_result.expect("null shell result");
        assert_eq!(null_res["ok"], true, "null shell failed: {null_res:?}");
        assert_eq!(null_res["exitCode"], 0, "null shell exitCode: {null_res:?}");

        // 3. Empty string "", unknown string "zsh", and non-string shell 123 fail closed
        for (cid, shell_val, expected_err) in [
            ("corr-shell-empty", json!(""), "invalid_shell:"),
            ("corr-shell-unknown", json!("zsh"), "invalid_shell:zsh"),
            ("corr-shell-num", json!(123), "invalid_shell"),
        ] {
            let (tx_bad, mut rx_bad) = mpsc::unbounded_channel();
            worker
                .dispatch(
                    json!({
                        "type": "machine.exec",
                        "correlationId": cid,
                        "shell": shell_val,
                        "command": "echo nope",
                        "timeoutMs": 5_000
                    }),
                    tx_bad,
                    auth_rx.clone(),
                )
                .await;
            let mut bad_result = None;
            while let Some(msg) = rx_bad.recv().await {
                if msg["type"] == "machine.exec_result" && msg["correlationId"] == cid {
                    bad_result = Some(msg);
                    break;
                }
            }
            let bad_res = bad_result.expect("bad shell result");
            assert_eq!(bad_res["ok"], false, "unexpected ok for {cid}: {bad_res:?}");
            assert_eq!(
                bad_res["error"], expected_err,
                "unexpected error for {cid}: {bad_res:?}"
            );
        }
        worker.wait_until_idle_for_test().await;
    }

    #[tokio::test]
    async fn nonzero_exit_codes_return_ok_true_with_integer_exit_code_and_no_error() {
        let worker = MachineExecWorker::new();
        let (_auth_tx, auth_rx) = watch::channel(true);

        for code in [1i32, 42, 255] {
            let (tx, mut rx) = mpsc::unbounded_channel();
            let cid = format!("corr-nonzero-{code}");
            #[cfg(not(windows))]
            let (shell, cmd_str) = (
                "sh",
                format!("printf 'out-{code}\\n'; printf 'err-{code}\\n' >&2; exit {code}"),
            );
            #[cfg(windows)]
            let (shell, cmd_str) = (
                "cmd",
                format!("echo out-{code} & echo err-{code} 1>&2 & exit /b {code}"),
            );

            worker
                .dispatch(
                    json!({
                        "type": "machine.exec",
                        "correlationId": cid,
                        "shell": shell,
                        "command": cmd_str,
                        "timeoutMs": 10_000
                    }),
                    tx,
                    auth_rx.clone(),
                )
                .await;

            let mut final_msg = None;
            while let Some(msg) = rx.recv().await {
                if msg["type"] == "machine.exec_result" && msg["correlationId"] == cid {
                    final_msg = Some(msg);
                    break;
                }
            }
            let res = final_msg.expect("nonzero exec_result");
            assert_eq!(
                res["ok"], true,
                "nonzero exit must still be ok=true: {res:?}"
            );
            assert_eq!(res["exitCode"], code, "unexpected exitCode: {res:?}");
            assert_eq!(res["timedOut"], false, "unexpected timedOut: {res:?}");
            assert!(
                res.get("error").is_none(),
                "ok=true forbids error field: {res:?}"
            );
            assert!(res["stdout"]
                .as_str()
                .unwrap_or("")
                .contains(&format!("out-{code}")));
            assert!(res["stderr"]
                .as_str()
                .unwrap_or("")
                .contains(&format!("err-{code}")));
        }

        worker.wait_until_idle_for_test().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_signal_termination_returns_ok_false_null_exit_code_and_signal_error() {
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-signal-kill",
                    "shell": "sh",
                    "command": "kill -KILL $$",
                    "timeoutMs": 5_000
                }),
                tx,
                auth_rx,
            )
            .await;

        let mut final_msg = None;
        while let Some(msg) = rx.recv().await {
            if msg["type"] == "machine.exec_result" && msg["correlationId"] == "corr-signal-kill" {
                final_msg = Some(msg);
                break;
            }
        }
        let res = final_msg.expect("signal exec_result");
        assert_eq!(
            res["ok"], false,
            "signal termination must be ok=false: {res:?}"
        );
        assert!(
            res["exitCode"].is_null(),
            "signal termination must have null exitCode: {res:?}"
        );
        assert_eq!(res["timedOut"], false);
        let err = res["error"]
            .as_str()
            .expect("signal termination requires non-empty error");
        assert!(!err.is_empty() && err.len() <= REMOTE_EXEC_MAX_ERROR_BYTES);
        assert!(err.contains("signal"), "unexpected signal error: {err}");
        worker.wait_until_idle_for_test().await;
    }

    #[tokio::test]
    async fn error_result_and_build_exec_result_enforce_protocol_invariants_and_utf8_cap() {
        // 1. Direct build_exec_result cases
        let ok_zero = build_exec_result(
            "c0",
            String::new(),
            String::new(),
            false,
            false,
            false,
            None,
            Some(0),
            None,
            5,
        );
        assert_eq!(ok_zero["ok"], true);
        assert_eq!(ok_zero["exitCode"], 0);
        assert!(ok_zero.get("error").is_none());

        let ok_nonzero = build_exec_result(
            "c42",
            String::new(),
            String::new(),
            false,
            false,
            false,
            None,
            Some(42),
            None,
            5,
        );
        assert_eq!(ok_nonzero["ok"], true);
        assert_eq!(ok_nonzero["exitCode"], 42);
        assert!(ok_nonzero.get("error").is_none());

        let post_exit_cancel = build_exec_result(
            "c-cancel",
            String::new(),
            String::new(),
            true,
            false,
            true,
            None,
            Some(0),
            None,
            5,
        );
        assert_eq!(post_exit_cancel["ok"], false);
        assert!(post_exit_cancel["exitCode"].is_null());
        assert_eq!(post_exit_cancel["error"], "cancelled");

        let long_utf8_wait_err = "😀".repeat(1_200); // 4800 bytes > 4096
        let wait_fail = build_exec_result(
            "c-wait",
            String::new(),
            String::new(),
            false,
            false,
            false,
            Some(&long_utf8_wait_err),
            None,
            None,
            5,
        );
        assert_eq!(wait_fail["ok"], false);
        assert!(wait_fail["exitCode"].is_null());
        let wait_err = wait_fail["error"].as_str().expect("wait error");
        assert!(!wait_err.is_empty() && wait_err.len() <= REMOTE_EXEC_MAX_ERROR_BYTES);
        assert_eq!(wait_err.len() % 4, 0);

        let sig_fail = build_exec_result(
            "c-sig",
            String::new(),
            String::new(),
            false,
            false,
            false,
            None,
            None,
            Some(9),
            5,
        );
        assert_eq!(sig_fail["ok"], false);
        assert!(sig_fail["exitCode"].is_null());
        assert_eq!(sig_fail["error"], "process terminated by signal 9");

        // 2. error_result normalizes empty and truncates oversized multibyte UTF-8 strings
        let empty_err = error_result("c-empty", "", 1);
        assert_eq!(empty_err["ok"], false);
        assert!(empty_err["exitCode"].is_null());
        assert_eq!(empty_err["error"], "unknown_error");

        let long_cjk = "界".repeat(2_000); // 6000 bytes
        let trunc_err = error_result("c-trunc", &long_cjk, 1);
        let err_str = trunc_err["error"].as_str().expect("truncated error");
        assert!(!err_str.is_empty() && err_str.len() <= REMOTE_EXEC_MAX_ERROR_BYTES);
        assert_eq!(err_str.len() % 3, 0);

        // 3. End-to-end dispatch with oversized invalid shell name truncates error <= 4096 bytes
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        let huge_shell = "😀".repeat(1_500);
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-huge-shell",
                    "shell": huge_shell,
                    "command": "echo nope",
                    "timeoutMs": 5_000
                }),
                tx,
                auth_rx,
            )
            .await;
        let msg = rx.recv().await.expect("error result");
        assert_eq!(msg["ok"], false);
        assert!(msg["exitCode"].is_null());
        let dispatched_err = msg["error"].as_str().expect("dispatched error");
        assert!(!dispatched_err.is_empty() && dispatched_err.len() <= REMOTE_EXEC_MAX_ERROR_BYTES);
    }

    #[test]
    fn windows_shell_command_helpers_preserve_quotes_and_reset_lastexitcode() {
        let ps = build_powershell_script("Write-Output \"hi\"");
        let chcp_pos = ps
            .find("try { chcp.com 65001 > $null } catch {};")
            .expect("chcp");
        let reset_pos = ps
            .find("$global:LASTEXITCODE = 0;")
            .expect("LASTEXITCODE reset");
        let cmd_pos = ps.find("Write-Output \"hi\"").expect("user command");
        assert!(chcp_pos < reset_pos && reset_pos < cmd_pos);

        assert_eq!(WINDOWS_CMD_BOOTSTRAP_ENV, "IMCODES_EDGE_CMD");
        let raw_arg = build_windows_cmd_bootstrap_raw_arg();
        assert!(raw_arg.starts_with('"') && raw_arg.ends_with('"'));
        let stripped = raw_arg
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .expect("outer quote pair")
            .trim();
        let expected_inner = format!(
            r#""{}" 65001 >nul 2>&1 & "{}" /d /s /c "!IMCODES_EDGE_CMD!""#,
            crate::user_context::trusted_windows_chcp_path(),
            crate::user_context::trusted_windows_cmd_path()
        );
        assert_eq!(stripped, expected_inner);
        assert_eq!(
            build_shell_command(default_shell(), "echo ok\0bad", None).unwrap_err(),
            "invalid_command"
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn build_shell_command_executes_capless_scopes_on_systemd_219_and_degraded_hosts() {
        use crate::service::{ExecScopeProperties, MockSystemdRun};
        for (mode, properties) in [
            ("modern", Some(ExecScopeProperties::AccountingAndSlice)),
            ("219", Some(ExecScopeProperties::AccountingAndSlice)),
            ("no-accounting", Some(ExecScopeProperties::SliceOnly)),
            ("no-slice", Some(ExecScopeProperties::AccountingOnly)),
            ("scope-only", Some(ExecScopeProperties::ScopeOnly)),
            ("disabled", None),
        ] {
            let mock = MockSystemdRun::new(mode);
            let cache = std::sync::OnceLock::new();
            let cfg = mock.config(&cache, Duration::from_secs(2));
            assert_eq!(cfg.map(|c| c.exec_properties), properties, "{mode}");
            let unit = crate::service::format_exec_scope_unit_name(&format!("compat-{mode}"));
            let mut cmd =
                build_shell_command_with_scope("sh", "printf exec-compat-ok", None, cfg, Some(&unit))
                    .unwrap();
            let args: Vec<String> = cmd
                .as_std()
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            assert!(
                args.iter().all(|arg| !arg.starts_with("MemoryMax=")),
                "{mode}: {args:?}"
            );
            if let Some(cfg) = cfg {
                assert_eq!(
                    cmd.as_std().get_program(),
                    crate::service::trusted_systemd_run_path()
                );
                assert!(args.contains(&format!("--unit={unit}")));
                assert!(crate::service::is_valid_exec_scope_unit_name(&unit));
                assert_eq!(
                    args.iter().any(|a| a == "MemoryAccounting=yes"),
                    matches!(
                        cfg.exec_properties,
                        ExecScopeProperties::AccountingAndSlice | ExecScopeProperties::AccountingOnly
                    )
                );
                let output = Command::new(&mock.bin).args(&args).output().await.unwrap();
                assert!(
                    output.status.success(),
                    "{mode}: {}",
                    String::from_utf8_lossy(&output.stderr)
                );
                assert_eq!(output.stdout, b"exec-compat-ok");
            } else {
                assert!(!args.iter().any(|a| a.starts_with("--unit=")));
                let output = cmd.output().await.unwrap();
                assert!(output.status.success());
                assert_eq!(output.stdout, b"exec-compat-ok");
            }
            assert!(mock
                .calls()
                .iter()
                .flatten()
                .all(|arg| !arg.starts_with("MemoryMax=")));
        }
    }

    #[cfg(not(windows))]
    #[tokio::test]
    async fn build_shell_command_wraps_with_systemd_scope_and_isolates_cgroup_and_pgid_kill() {
        let sys = crate::service::SystemdTransientScopeConfig {
            is_user: false,
            expand_environment_no: true,
            exec_properties: crate::service::ExecScopeProperties::AccountingAndSlice,
        };
        let sys_cmd = build_shell_command_with_scope(
            "bash",
            "echo hi",
            None,
            Some(&sys),
            Some("imcodes-exec-sys1.scope"),
        )
        .unwrap();
        assert_eq!(sys_cmd.as_std().get_program(), crate::service::trusted_systemd_run_path());
        let sys_args: Vec<String> = sys_cmd
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            sys_args,
            vec![
                "--scope",
                "--quiet",
                "--collect",
                "--expand-environment=no",
                "--unit=imcodes-exec-sys1.scope",
                "--slice=imcodes-exec.slice",
                "--description=imcodes-exec",
                "-p",
                "MemoryAccounting=yes",
                "--",
                "bash",
                "-c",
                "echo hi",
            ]
        );
        assert!(!sys_args.iter().any(|a| a == "-l" || a == "-i"));

        let usr = crate::service::SystemdTransientScopeConfig {
            is_user: true,
            expand_environment_no: true,
            exec_properties: crate::service::ExecScopeProperties::AccountingAndSlice,
        };
        let usr_cmd = build_shell_command_with_scope(
            "sh",
            "echo hi",
            None,
            Some(&usr),
            Some("imcodes-exec-usr1.scope"),
        )
        .unwrap();
        assert_eq!(usr_cmd.as_std().get_program(), crate::service::trusted_systemd_run_path());
        let usr_args: Vec<String> = usr_cmd
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            usr_args,
            vec![
                "--user",
                "--scope",
                "--quiet",
                "--collect",
                "--expand-environment=no",
                "--unit=imcodes-exec-usr1.scope",
                "--slice=imcodes-exec.slice",
                "--description=imcodes-exec",
                "-p",
                "MemoryAccounting=yes",
                "--",
                "sh",
                "-c",
                "echo hi",
            ]
        );
        assert!(!usr_args.iter().any(|a| a == "-l" || a == "-i"));

        let direct_cmd = build_shell_command_with_scope("sh", "echo hi", None, None, None).unwrap();
        assert_eq!(direct_cmd.as_std().get_program(), "sh");

        let direct_args: Vec<String> = direct_cmd
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(direct_args, vec!["-c", "echo hi"]);
        assert!(!direct_args.iter().any(|a| a == "-l" || a == "-i"));

        let target_user = crate::user_context::UnixTargetUser {
            username: "testuser".to_string(),
            uid: 1000,
            gid: 1000,
            supplementary_gids: vec![1000],
            home_dir: "/home/testuser".to_string(),
            login_shell: "/bin/bash".to_string(),
        };
        let scope_spec_modern = crate::service::prepare_unix_systemd_scope_with_cwd_support(
            Some(&target_user),
            Some("/home/testuser"),
            Some(&sys),
            true,
        );
        assert!(scope_spec_modern.delegate_priv_drop);
        assert_eq!(scope_spec_modern.wrapper_cwd, None);
        assert_eq!(
            scope_spec_modern.extra_scope_args,
            vec!["--uid=testuser", "--gid=1000", "--working-directory=/home/testuser"]
        );
        let worker_with_user = MachineExecWorker::with_bound_user(Some("testuser".to_string()));
        assert_eq!(worker_with_user.bound_user.as_deref(), Some("testuser"));

        // Delegated priv-drop (root systemd-run) isolates parent wrapper env from child user env.
        let eff_root = crate::user_context::UnixCurrentUser {
            username: "root".to_string(),
            uid: 0,
            gid: 0,
            home_dir: "/root".to_string(),
            login_shell: "/bin/bash".to_string(),
        };
        let child_plan = crate::user_context::resolve_unix_runtime_env_and_cwd_with(
            true,
            Some(&target_user),
            &eff_root,
            None,
            "/bin/bash",
            Some("/usr/bin:/bin"),
            None,
            None,
            None,
            None,
            Some("/run/user/0"),
            false,
            |d| d == "/home/testuser",
        )
        .unwrap();
        let mut full_scope_args = crate::service::exec_scope_extra_args(
            "imcodes-exec-k1.scope",
            crate::service::ExecScopeProperties::AccountingAndSlice,
        );
        full_scope_args.extend(scope_spec_modern.extra_scope_args.iter().cloned());
        let delegated_cmd = wrap_unix_exec_scoped_command(
            "bash",
            vec!["-c".to_string(), "id".to_string()],
            Some(&sys),
            &full_scope_args,
            &scope_spec_modern,
            &child_plan,
            &eff_root,
        );
        assert_eq!(
            delegated_cmd.as_std().get_program(),
            crate::service::trusted_systemd_run_path()
        );
        let parent_envs: std::collections::HashMap<String, Option<String>> = delegated_cmd
            .as_std()
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert_eq!(
            parent_envs.get("PATH").and_then(|v| v.as_deref()),
            Some(crate::user_context::TRUSTED_UNIX_ROOT_PATH)
        );
        assert_eq!(
            parent_envs.get("HOME").and_then(|v| v.as_deref()),
            Some("/root")
        );
        assert_eq!(parent_envs.get("XDG_RUNTIME_DIR"), Some(&None));
        let delegated_args: Vec<String> = delegated_cmd
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(delegated_args.contains(&crate::user_context::trusted_unix_env_bin().to_string()));
        assert!(delegated_args.iter().any(|a| a == "HOME=/home/testuser"));
        assert!(delegated_args.iter().any(|a| a == "USER=testuser"));
        assert!(delegated_args
            .iter()
            .any(|a| a.starts_with("PATH=/home/testuser/.local/bin:")));
        assert!(delegated_args.windows(2).any(|w| {
            w == [
                crate::user_context::trusted_unix_shell_path("bash"),
                "-c",
            ]
        }));
        assert!(!delegated_args.iter().any(|a| a == "-l" || a == "-i"));

        // Old systemd (219): no --working-directory in argv; cwd wrapper sits inside env.
        let tricky_cwd = "/tmp/with space 'q' \"$VAR\" -dash 中文";
        let scope_spec_219 = crate::service::prepare_unix_systemd_scope_with_cwd_support(
            Some(&target_user),
            Some(tricky_cwd),
            Some(&sys),
            false,
        );
        assert!(scope_spec_219.delegate_priv_drop);
        assert_eq!(scope_spec_219.extra_scope_args, vec!["--uid=testuser", "--gid=1000"]);
        assert_eq!(scope_spec_219.wrapper_cwd.as_deref(), Some(tricky_cwd));
        let mut args_219 = crate::service::exec_scope_extra_args(
            "imcodes-exec-k219.scope",
            crate::service::ExecScopeProperties::AccountingAndSlice,
        );
        args_219.extend(scope_spec_219.extra_scope_args.iter().cloned());
        let cmd_219 = wrap_unix_exec_scoped_command(
            "bash",
            vec!["-c".to_string(), "pwd".to_string()],
            Some(&sys),
            &args_219,
            &scope_spec_219,
            &child_plan,
            &eff_root,
        );
        let argv_219: Vec<String> = cmd_219
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(
            argv_219
                .iter()
                .all(|a| !a.starts_with("--working-directory")),
            "219 argv must not emit --working-directory: {argv_219:?}"
        );
        let expected_tail = vec![
            crate::user_context::trusted_unix_shell_path("sh").to_string(),
            "-c".to_string(),
            crate::service::UNIX_CWD_WRAPPER_SCRIPT.to_string(),
            "sh".to_string(),
            tricky_cwd.to_string(),
            crate::user_context::trusted_unix_shell_path("bash").to_string(),
            "-c".to_string(),
            "pwd".to_string(),
        ];
        assert!(
            argv_219.ends_with(&expected_tail),
            "expected tail {expected_tail:?}, got {argv_219:?}"
        );
        assert!(!argv_219.iter().any(|a| a == "-l" || a == "-i"));

        // Fail-closed invalid cwd check works on both old and modern systemd paths.
        assert_eq!(
            build_shell_command_with_user_and_cwd_support(
                "sh",
                "pwd",
                Some("/nonexistent_imcodes_dir_219"),
                Some(&sys),
                None,
                None,
                false,
            )
            .unwrap_err(),
            "invalid_cwd"
        );

        // Verify env + cwd wrapper composition actually executes `pwd -P` in the requested dir.
        let exec_tmp = std::env::temp_dir().join(format!("imcodes_exec_219_{}", uuid::Uuid::new_v4()));
        let exec_sub = exec_tmp.join("sub dir $TEST 'a'");
        std::fs::create_dir_all(&exec_sub).unwrap();
        let (composed_prog, composed_args) = crate::service::compose_unix_delegated_child_command(
            crate::user_context::trusted_unix_shell_path("sh"),
            &["-c".to_string(), "pwd -P && printf '%s' \"$TEST\"".to_string()],
            true,
            Some(exec_sub.to_str().unwrap()),
            Some(&child_plan),
            &[("TEST".to_string(), "env_ok".to_string())],
        );
        let composed_out = std::process::Command::new(&composed_prog)
            .args(&composed_args)
            .output()
            .unwrap();
        assert!(composed_out.status.success());
        let expected_exec_out = format!(
            "{}\nenv_ok",
            std::fs::canonicalize(&exec_sub).unwrap().to_string_lossy()
        );
        assert_eq!(String::from_utf8_lossy(&composed_out.stdout), expected_exec_out);
        let _ = std::fs::remove_dir_all(&exec_tmp);

        #[cfg(target_os = "linux")]
        {
            let probe_ok = std::process::Command::new("systemd-run")
                .args([
                    "--user",
                    "--scope",
                    "--quiet",
                    "--collect",
                    "--expand-environment=no",
                    "--",
                    "/bin/sh",
                    "-c",
                    ":",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if probe_ok {
                // Compare direct vs scoped literal `${VAR}` preservation when VAR is exported.
                let literal_cmd = r#"printf '%s' '${IMCODES_LITERAL_TEST}'"#;
                let mut direct_lit =
                    build_shell_command_with_scope("sh", literal_cmd, None, None, None).unwrap();
                direct_lit.env("IMCODES_LITERAL_TEST", "mutated_by_env");
                let direct_out = direct_lit.output().await.expect("direct literal shell");
                assert!(direct_out.status.success());

                let lit_unit = crate::service::format_exec_scope_unit_name("lit_probe");
                let mut scoped_lit = build_shell_command_with_scope(
                    "sh",
                    literal_cmd,
                    None,
                    Some(&usr),
                    Some(&lit_unit),
                )
                .unwrap();
                scoped_lit.env("IMCODES_LITERAL_TEST", "mutated_by_env");
                let scoped_out = scoped_lit.output().await.expect("scoped literal shell");
                assert!(scoped_out.status.success());
                assert_eq!(direct_out.stdout, b"${IMCODES_LITERAL_TEST}");
                assert_eq!(scoped_out.stdout, direct_out.stdout);
                let parent_cgroup = std::fs::read_to_string("/proc/self/cgroup").unwrap_or_default();
                let scope_unit = crate::service::format_exec_scope_unit_name("cgroup_probe");
                let mut cmd = build_shell_command_with_scope(
                    "sh",
                    "cat /proc/self/cgroup; sleep 30",
                    None,
                    Some(&usr),
                    Some(&scope_unit),
                )
                .unwrap();
                let mut child = cmd.spawn().expect("spawn scoped shell");
                let child_pid = child.id().expect("child pid") as libc::pid_t;
                let mut stdout = child.stdout.take().unwrap();
                let mut line = Vec::new();
                let mut byte = [0u8; 1];
                while tokio::io::AsyncReadExt::read(&mut stdout, &mut byte)
                    .await
                    .unwrap_or(0)
                    == 1
                {
                    line.push(byte[0]);
                    if byte[0] == b'\n' {
                        break;
                    }
                }
                let child_cgroup = String::from_utf8_lossy(&line).into_owned();
                assert!(
                    child_cgroup.trim_end().ends_with(&format!("/imcodes-exec.slice/{scope_unit}")),
                    "expected imcodes-exec.slice/{scope_unit}, got {child_cgroup:?}"
                );
                assert_ne!(child_cgroup.trim(), parent_cgroup.trim());

                let rc = unsafe { libc::kill(-child_pid, libc::SIGKILL) };
                assert_eq!(rc, 0, "kill(-pgid, SIGKILL) failed");
                let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
                    .await
                    .expect("killed child exits promptly")
                    .unwrap();
                assert!(!status.success());
            }
        }

        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::PermissionsExt;
            let hang_dir =
                std::env::temp_dir().join(format!("imcodes_exec_hang_ctl_{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&hang_dir).unwrap();
            let hang_ctl = hang_dir.join("mock-hanging-systemctl");
            std::fs::write(&hang_ctl, "#!/bin/sh\nsleep 30\n").unwrap();
            let mut perms = std::fs::metadata(&hang_ctl).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&hang_ctl, perms).unwrap();

            let started = std::time::Instant::now();
            let scope = crate::service::probe_systemd_transient_scope_with_systemctl_for_test(
                &hang_ctl,
                Duration::from_millis(120),
            );
            assert_eq!(scope, None);
            assert!(started.elapsed() < Duration::from_secs(2));
            let direct_fallback =
                build_shell_command_with_scope("sh", "echo fallback", None, scope.as_ref(), None)
                    .unwrap();
            assert_eq!(direct_fallback.as_std().get_program(), "sh");
            let _ = std::fs::remove_dir_all(&hang_dir);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_exec_skips_login_profiles_and_preserves_env_and_quoting() {
        struct TempDirGuard(std::path::PathBuf);
        impl Drop for TempDirGuard {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        let tmp = TempDirGuard(
            std::env::temp_dir().join(format!("imcodes_exec_nologin_{}", uuid::Uuid::new_v4())),
        );
        std::fs::create_dir_all(&tmp.0).unwrap();
        let home_str = tmp.0.to_str().unwrap();

        // Poison every login-shell startup file so a login shell (`-l`) prints pollution and exits 99.
        let poison = "echo LOGIN_PROFILE_POLLUTED\nexit 99\n";
        for name in [".profile", ".bash_profile", ".bash_login"] {
            std::fs::write(tmp.0.join(name), poison).unwrap();
        }

        // Positive control: explicitly source the poisoned profiles via non-login `-c`
        // (never invoking `-l`, so host `/etc/profile` such as Armbian's first-login wizard cannot hang the test).
        for shell in ["bash", "sh"] {
            let profiles: &[&str] = if shell == "bash" {
                &[".bash_profile", ".bash_login", ".profile"]
            } else {
                &[".profile"]
            };
            for profile in profiles {
                let mut ctrl_cmd = build_shell_command_with_scope(
                    shell,
                    &format!(". \"$HOME/{profile}\""),
                    Some(home_str),
                    None,
                    None,
                )
                .unwrap();
                ctrl_cmd
                    .env("HOME", home_str)
                    .stdin(Stdio::null())
                    .kill_on_drop(true);
                let ctrl = tokio::time::timeout(Duration::from_secs(5), ctrl_cmd.output())
                    .await
                    .expect("poisoned profile control completes promptly")
                    .expect("spawn poisoned profile control");
                assert_eq!(
                    ctrl.status.code(),
                    Some(99),
                    "{shell} sourcing {profile} should exit 99"
                );
                assert!(
                    String::from_utf8_lossy(&ctrl.stdout).contains("LOGIN_PROFILE_POLLUTED"),
                    "{shell} sourcing {profile} should emit LOGIN_PROFILE_POLLUTED"
                );
            }
        }

        // Verify exec_remote's bash & sh commands never pass -l/-i, skip poisoned profiles,
        // keep runtime env vars + baseline PATH + cwd, and preserve quoting/multiline/$HOME/$PATH.
        for shell in ["bash", "sh"] {
            let cmd = build_shell_command_with_scope(shell, "echo OK", Some(home_str), None, None)
                .unwrap();
            let args: Vec<String> = cmd
                .as_std()
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            assert_eq!(args, vec!["-c", "echo OK"], "{shell} must use non-login -c");
            assert!(!args.iter().any(|a| a == "-l" || a == "-i"));

            let envs: std::collections::HashMap<String, Option<String>> = cmd
                .as_std()
                .get_envs()
                .map(|(k, v)| {
                    (
                        k.to_string_lossy().into_owned(),
                        v.map(|val| val.to_string_lossy().into_owned()),
                    )
                })
                .collect();
            for key in ["HOME", "USER", "LOGNAME", "SHELL", "PATH"] {
                assert!(
                    envs.get(key).and_then(|v| v.as_deref()).is_some_and(|v| !v.is_empty()),
                    "{shell} missing injected env {key}: {envs:?}"
                );
            }
            let injected_path = envs.get("PATH").and_then(|v| v.as_deref()).unwrap();
            for required in [".local/bin", ".cargo/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
                assert!(
                    injected_path.contains(required),
                    "{shell} injected PATH missing {required}: {injected_path}"
                );
            }
            assert_eq!(
                cmd.as_std().get_current_dir().and_then(|p| p.to_str()),
                Some(home_str)
            );

            // Actual execution with poisoned HOME and null stdin (matching exec_remote stdio).
            let mut run_cmd =
                build_shell_command_with_scope(shell, "printf 'OK'", Some(home_str), None, None)
                    .unwrap();
            run_cmd
                .env("HOME", home_str)
                .stdin(Stdio::null())
                .kill_on_drop(true);
            let out = tokio::time::timeout(Duration::from_secs(5), run_cmd.output())
                .await
                .expect("non-login shell completes promptly")
                .expect("spawn non-login shell");
            assert!(out.status.success(), "{shell} failed: {:?}", out);
            assert_eq!(String::from_utf8_lossy(&out.stdout), "OK");
            assert_eq!(String::from_utf8_lossy(&out.stderr), "");

            // Special characters, quotes, multiline script, $HOME and $PATH expansion.
            let tricky_script =
                "line1='hello \"world\"'\nprintf '%s\\n%s\\n%s\\n' \"$line1\" \"$HOME\" \"$PATH\"";
            let mut tricky_cmd =
                build_shell_command_with_scope(shell, tricky_script, Some(home_str), None, None)
                    .unwrap();
            tricky_cmd
                .env("HOME", home_str)
                .stdin(Stdio::null())
                .kill_on_drop(true);
            let tricky_out = tokio::time::timeout(Duration::from_secs(5), tricky_cmd.output())
                .await
                .expect("tricky script completes promptly")
                .expect("spawn tricky script");
            assert!(tricky_out.status.success(), "{shell} tricky failed: {:?}", tricky_out);
            let stdout_str = String::from_utf8_lossy(&tricky_out.stdout);
            let lines: Vec<&str> = stdout_str.lines().collect();
            assert_eq!(lines.len(), 3, "{shell} unexpected lines: {lines:?}");
            assert_eq!(lines[0], "hello \"world\"");
            assert_eq!(lines[1], home_str);
            assert!(
                lines[2].contains("/usr/local/bin") && lines[2].contains("/usr/bin"),
                "{shell} expanded PATH missing baseline entries: {}",
                lines[2]
            );
        }
    }

    #[tokio::test]
    async fn enforces_scope_and_concurrency_admission_while_allowing_low_memory_execution() {
        let scopes: Vec<crate::service::LiveSystemdExecScope> = (0..MAX_LIVE_EXEC_SCOPES)
            .map(|i| crate::service::LiveSystemdExecScope {
                unit: format!("imcodes-exec-orphan_{i}.scope"),
                active_state: "active".to_string(),
                main_pid: Some(1000 + i as u32),
                memory_bytes: Some((i as u64 + 1) * 10 * 1024 * 1024),
                description: format!(
                    "MY_VAR=\"part1 ORPHAN_QUOTED_SECRET_{i}\" /bin/sh -c 'MYSQL_PWD=orphan_secret_{i} curl -H \"Authorization: Bearer tok_orphan_{i}\" https://u:p@secret.example/{i}'"
                ),
            })
            .collect();
        let worker_cap = MachineExecWorker::with_test_admission_for_test(TestAdmissionOverride {
            snapshot: crate::service::ExecSystemdSnapshot {
                probe_ok: true,
                slice_memory_bytes: Some(512 * 1024 * 1024),
                live_scopes: scopes,
            },
            host_total_ram_bytes: Some(16 * 1024 * 1024 * 1024),
            host_available_ram_bytes: Some(8 * 1024 * 1024 * 1024),
            ..Default::default()
        });
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        worker_cap
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "cap-16-reject",
                    "shell": default_shell(),
                    "command": "QUOTED_ENV=\"seg1 SECRET_SPACE_ARG_99\" echo should-not-run-secret-arg",
                }),
                tx,
                auth_rx.clone(),
            )
            .await;
        let msg = rx.recv().await.expect("workload limit rejection");
        assert_eq!(msg["ok"], false);
        assert!(msg["exitCode"].is_null());
        assert_eq!(msg["timedOut"], false);
        let err = msg["error"].as_str().unwrap();
        assert!(err.starts_with("exec_workload_limit_exceeded:"), "got {err}");
        assert!(err.contains("imcodes-exec-orphan_15.scope"));
        let stderr_str = msg["stderr"].as_str().unwrap();
        for leaked in [
            "ORPHAN_QUOTED_SECRET",
            "SECRET_SPACE_ARG_99",
            "orphan_secret",
            "tok_orphan",
            "secret.example",
            "MYSQL_PWD",
            "MY_VAR",
            "QUOTED_ENV",
            "should-not-run-secret-arg",
            "curl",
            "echo",
        ] {
            assert!(!err.contains(leaked), "err leaked {leaked}: {err}");
            assert!(!stderr_str.contains(leaked), "stderr leaked {leaked}: {stderr_str}");
        }
        let stderr_json: Value = serde_json::from_str(stderr_str).unwrap();
        assert_eq!(stderr_json["code"], "exec_workload_limit_exceeded");
        assert_eq!(stderr_json["liveScopeCount"], 16);
        assert_eq!(stderr_json["maxLiveScopes"], 16);
        assert_eq!(stderr_json["sliceMemoryBytes"], 512 * 1024 * 1024);
        assert_eq!(stderr_json["hostTotalRamBytes"], 16 * 1024 * 1024 * 1024u64);
        assert_eq!(stderr_json["hostAvailableRamBytes"], 8 * 1024 * 1024 * 1024u64);
        assert_eq!(stderr_json["topWorkloads"].as_array().unwrap().len(), 5);
        assert_eq!(
            stderr_json["topWorkloads"][0]["unit"],
            "imcodes-exec-orphan_15.scope"
        );
        assert!(
            stderr_json["topWorkloads"][0]["commandPreview"]
                .as_str()
                .unwrap()
                .starts_with("[command redacted,"),
            "got {:?}",
            stderr_json["topWorkloads"][0]["commandPreview"]
        );

        // Systemd probe failure (probe_ok=false with empty live_scopes while scope_enabled=true) MUST reject!
        let worker_probe_err =
            MachineExecWorker::with_test_admission_for_test(TestAdmissionOverride {
                snapshot: crate::service::ExecSystemdSnapshot {
                    probe_ok: false,
                    slice_memory_bytes: None,
                    live_scopes: Vec::new(),
                },
                force_scope_cfg: Some(crate::service::SystemdTransientScopeConfig {
                    is_user: true,
                    expand_environment_no: true,
                    exec_properties: crate::service::ExecScopeProperties::AccountingAndSlice,
                }),
                host_total_ram_bytes: Some(16 * 1024 * 1024 * 1024),
                host_available_ram_bytes: Some(8 * 1024 * 1024 * 1024),
                ..Default::default()
            });
        let (tx_pe, mut rx_pe) = mpsc::unbounded_channel();
        worker_probe_err
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "probe-fail-reject",
                    "shell": default_shell(),
                    "command": "echo should-not-run",
                }),
                tx_pe,
                auth_rx.clone(),
            )
            .await;
        let pe_msg = rx_pe.recv().await.expect("probe fail rejection");
        assert_eq!(pe_msg["ok"], false);
        assert!(pe_msg["error"]
            .as_str()
            .unwrap()
            .starts_with("exec_probe_failed:"));
        let pe_stderr: Value = serde_json::from_str(pe_msg["stderr"].as_str().unwrap()).unwrap();
        assert_eq!(pe_stderr["code"], "exec_probe_failed");
        assert_eq!(pe_stderr["hostTotalRamBytes"], 16 * 1024 * 1024 * 1024u64);
        assert_eq!(pe_stderr["hostAvailableRamBytes"], 8 * 1024 * 1024 * 1024u64);

        // Low host RAM and high slice memory must NOT block execution — memory pressure is delegated to the OS.
        let total_64g = 64 * 1024 * 1024 * 1024u64;
        let avail_5_4g = 5_400 * 1024 * 1024u64;
        let total_32g = 32 * 1024 * 1024 * 1024u64;
        let total_10g = 10 * 1024 * 1024 * 1024u64;

        for snap in [
            // 64 GiB host with 5.4 GiB available (<10%)
            ExecEnvironmentSnapshot {
                systemd: crate::service::ExecSystemdSnapshot {
                    probe_ok: true,
                    slice_memory_bytes: Some(512 * 1024 * 1024),
                    live_scopes: Vec::new(),
                },
                host_total_ram_bytes: Some(total_64g),
                host_available_ram_bytes: Some(avail_5_4g),
            },
            // 32 GiB host with 2 GiB available (<10%)
            ExecEnvironmentSnapshot {
                systemd: crate::service::ExecSystemdSnapshot {
                    probe_ok: true,
                    slice_memory_bytes: Some(128 * 1024 * 1024),
                    live_scopes: Vec::new(),
                },
                host_total_ram_bytes: Some(total_32g),
                host_available_ram_bytes: Some(2 * 1024 * 1024 * 1024),
            },
            // High slice memory (>=75%, >=100%) + critically low available RAM (100 MiB, 0 B)
            ExecEnvironmentSnapshot {
                systemd: crate::service::ExecSystemdSnapshot {
                    probe_ok: true,
                    slice_memory_bytes: Some(total_10g * 75 / 100),
                    live_scopes: Vec::new(),
                },
                host_total_ram_bytes: Some(total_10g),
                host_available_ram_bytes: Some(100 * 1024 * 1024),
            },
            ExecEnvironmentSnapshot {
                systemd: crate::service::ExecSystemdSnapshot {
                    probe_ok: true,
                    slice_memory_bytes: Some(total_10g + 1024),
                    live_scopes: Vec::new(),
                },
                host_total_ram_bytes: Some(total_10g),
                host_available_ram_bytes: Some(0),
            },
            // Edge total RAM values (Some(0) / None)
            ExecEnvironmentSnapshot {
                systemd: crate::service::ExecSystemdSnapshot {
                    probe_ok: true,
                    slice_memory_bytes: Some(1024 * 1024),
                    live_scopes: Vec::new(),
                },
                host_total_ram_bytes: Some(0),
                host_available_ram_bytes: Some(0),
            },
            ExecEnvironmentSnapshot {
                systemd: crate::service::ExecSystemdSnapshot {
                    probe_ok: true,
                    slice_memory_bytes: None,
                    live_scopes: Vec::new(),
                },
                host_total_ram_bytes: None,
                host_available_ram_bytes: None,
            },
        ] {
            assert_eq!(evaluate_exec_admission(0, 0, true, &snap), Ok(()));
        }

        // Concurrency, scope-cap, and probe-fail limits remain enforced even under extreme memory pressure.
        let low_mem_snap = ExecEnvironmentSnapshot {
            systemd: crate::service::ExecSystemdSnapshot {
                probe_ok: true,
                slice_memory_bytes: Some(total_10g * 90 / 100),
                live_scopes: Vec::new(),
            },
            host_total_ram_bytes: Some(total_10g),
            host_available_ram_bytes: Some(100 * 1024 * 1024),
        };
        assert_eq!(
            evaluate_exec_admission(MAX_CONCURRENT_EXEC, 0, true, &low_mem_snap),
            Err(ExecAdmissionError::Busy)
        );
        assert_eq!(
            evaluate_exec_admission(0, MAX_LIVE_EXEC_SCOPES, true, &low_mem_snap),
            Err(ExecAdmissionError::WorkloadLimitExceeded {
                live_count: MAX_LIVE_EXEC_SCOPES,
                limit: MAX_LIVE_EXEC_SCOPES,
            })
        );
        let probe_fail_low_mem_snap = ExecEnvironmentSnapshot {
            systemd: crate::service::ExecSystemdSnapshot {
                probe_ok: false,
                ..low_mem_snap.systemd.clone()
            },
            ..low_mem_snap
        };
        assert_eq!(
            evaluate_exec_admission(0, 0, true, &probe_fail_low_mem_snap),
            Err(ExecAdmissionError::ProbeFailed)
        );

        // End-to-end dispatch succeeds when 64 GiB host has 5.4 GiB available.
        let worker_64g_5_4g =
            MachineExecWorker::with_test_admission_for_test(TestAdmissionOverride {
                snapshot: crate::service::ExecSystemdSnapshot {
                    probe_ok: true,
                    slice_memory_bytes: Some(512 * 1024 * 1024),
                    live_scopes: Vec::new(),
                },
                host_total_ram_bytes: Some(total_64g),
                host_available_ram_bytes: Some(avail_5_4g),
                ..Default::default()
            });
        let (tx_64g, mut rx_64g) = mpsc::unbounded_channel();
        worker_64g_5_4g
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "mem-64g-5g4-allow",
                    "shell": default_shell(),
                    "command": "echo admitted_64g_5g4",
                }),
                tx_64g,
                auth_rx.clone(),
            )
            .await;
        let msg_64g = tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(msg) = rx_64g.recv().await {
                if msg["type"] == "machine.exec_result" && msg["correlationId"] == "mem-64g-5g4-allow" {
                    return msg;
                }
            }
            panic!("missing exec_result for mem-64g-5g4-allow");
        })
        .await
        .expect("64g low-avail dispatch result");
        assert_eq!(msg_64g["ok"], true, "msg={msg_64g:?}");

        // End-to-end dispatch also succeeds when slice_memory >= 75% and host available is 100 MiB.
        let worker_extreme_low =
            MachineExecWorker::with_test_admission_for_test(TestAdmissionOverride {
                snapshot: crate::service::ExecSystemdSnapshot {
                    probe_ok: true,
                    slice_memory_bytes: Some(total_10g * 85 / 100),
                    live_scopes: vec![crate::service::LiveSystemdExecScope {
                        unit: "imcodes-exec-hog.scope".to_string(),
                        active_state: "active".to_string(),
                        main_pid: Some(4242),
                        memory_bytes: Some(7 * 1024 * 1024 * 1024),
                        description: "heavy_train.py --api-key=slice_secret_key".to_string(),
                    }],
                },
                host_total_ram_bytes: Some(total_10g),
                host_available_ram_bytes: Some(100 * 1024 * 1024),
                ..Default::default()
            });
        let (tx_low, mut rx_low) = mpsc::unbounded_channel();
        worker_extreme_low
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "mem-100m-slice85-allow",
                    "shell": default_shell(),
                    "command": "echo admitted_100m",
                }),
                tx_low,
                auth_rx,
            )
            .await;
        let msg_low = tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(msg) = rx_low.recv().await {
                if msg["type"] == "machine.exec_result" && msg["correlationId"] == "mem-100m-slice85-allow" {
                    return msg;
                }
            }
            panic!("missing exec_result for mem-100m-slice85-allow");
        })
        .await
        .expect("100m low-avail dispatch result");
        assert_eq!(msg_low["ok"], true, "msg={msg_low:?}");
    }

    #[tokio::test]
    async fn handle_list_and_stop_bypass_saturation_and_enforce_scope_allowlist() {
        let stopped_units = Arc::new(Mutex::new(Vec::new()));
        let scope_stop_succeeds = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let scopes: Vec<crate::service::LiveSystemdExecScope> = (0..MAX_LIVE_EXEC_SCOPES)
            .map(|i| crate::service::LiveSystemdExecScope {
                unit: format!("imcodes-exec-sat_{i}.scope"),
                active_state: "active".to_string(),
                main_pid: Some(2000 + i as u32),
                memory_bytes: Some((i as u64 + 1) * 1024 * 1024),
                description: format!("sat_cmd_{i}\nSECRET=orphan_leak_{i}"),
            })
            .collect();
        let worker = MachineExecWorker::with_test_admission_for_test(TestAdmissionOverride {
            snapshot: crate::service::ExecSystemdSnapshot {
                probe_ok: true,
                slice_memory_bytes: Some(9 * 1024 * 1024 * 1024),
                live_scopes: scopes,
            },
            host_total_ram_bytes: Some(10 * 1024 * 1024 * 1024),
            host_available_ram_bytes: Some(100 * 1024 * 1024),
            force_scope_cfg: Some(crate::service::SystemdTransientScopeConfig {
                is_user: true,
                expand_environment_no: true,
                exec_properties: crate::service::ExecScopeProperties::AccountingAndSlice,
            }),
            stopped_units: stopped_units.clone(),
            scope_stop_succeeds: Some(scope_stop_succeeds.clone()),
            ..Default::default()
        });

        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // Even while workload count AND memory are saturated, list succeeds with redacted preview!
        worker
            .handle_list(
                json!({ "type": "machine.exec_list", "correlationId": "list-1" }),
                tx.clone(),
                auth_rx.clone(),
            )
            .await;
        let list_msg = rx.recv().await.expect("list result");
        assert_eq!(list_msg["type"], "machine.exec_list_result");
        assert_eq!(list_msg["ok"], true);
        assert_eq!(list_msg["liveScopeCount"], 16);
        assert_eq!(list_msg["maxLiveScopes"], 16);
        assert_eq!(list_msg["sliceMemoryBytes"], 9 * 1024 * 1024 * 1024u64);
        assert_eq!(list_msg["hostTotalRamBytes"], 10 * 1024 * 1024 * 1024u64);
        assert_eq!(list_msg["hostAvailableRamBytes"], 100 * 1024 * 1024u64);
        let workloads = list_msg["workloads"].as_array().unwrap();
        assert_eq!(workloads.len(), 16);
        assert_eq!(workloads[0]["unit"], "imcodes-exec-sat_15.scope");
        let sat15_preview = workloads[0]["commandPreview"].as_str().unwrap();
        assert!(sat15_preview.starts_with("[command redacted,"), "got {sat15_preview}");
        assert!(!sat15_preview.contains("sat_cmd_15"), "leaked cmd: {sat15_preview}");
        assert!(!sat15_preview.contains("orphan_leak_15"), "leaked secret: {sat15_preview}");
        assert_eq!(workloads[0]["state"], "orphaned_scope");

        // Reject arbitrary non-exec systemd unit or path traversal without invoking stop_systemd_scope.
        for bad_target in [
            "imcodes-edge.service",
            "session-1.scope",
            "../evil.scope",
            "imcodes-exec-a/b.scope",
        ] {
            worker
                .handle_stop(
                    json!({ "type": "machine.exec_stop", "correlationId": "stop-bad", "workload": bad_target }),
                    tx.clone(),
                    auth_rx.clone(),
                )
                .await;
            let bad_msg = rx.recv().await.expect("bad target stop result");
            assert_eq!(bad_msg["ok"], false);
            assert_eq!(bad_msg["error"], "invalid_workload_target");
        }
        assert!(stopped_units.lock().await.is_empty());

        // Simulated stop failure MUST fail closed (ok=false, NOT listed in stopped/notFound) and allow retry!
        scope_stop_succeeds.store(false, std::sync::atomic::Ordering::SeqCst);
        worker
            .handle_stop(
                json!({ "type": "machine.exec_stop", "correlationId": "stop-fail", "workload": "imcodes-exec-sat_3.scope" }),
                tx.clone(),
                auth_rx.clone(),
            )
            .await;
        let fail_msg = rx.recv().await.expect("stop fail result");
        assert_eq!(fail_msg["ok"], false);
        assert_eq!(fail_msg["stopped"], json!([]));
        assert_eq!(fail_msg["notFound"], json!([]));
        assert!(fail_msg["error"].as_str().unwrap().starts_with("scope_stop_failed:"));

        // Flip stop back to succeeding -> retry succeeds!
        scope_stop_succeeds.store(true, std::sync::atomic::Ordering::SeqCst);
        worker
            .handle_stop(
                json!({ "type": "machine.exec_stop", "correlationId": "stop-ok", "workload": "imcodes-exec-sat_3.scope" }),
                tx.clone(),
                auth_rx.clone(),
            )
            .await;
        let ok_msg = rx.recv().await.expect("stop ok result");
        assert_eq!(ok_msg["type"], "machine.exec_stop_result");
        assert_eq!(ok_msg["ok"], true);
        assert_eq!(ok_msg["stopped"], json!(["imcodes-exec-sat_3.scope"]));

        // Missing valid unit reports in notFound without calling stop_systemd_scope.
        let calls_before = stopped_units.lock().await.len();
        worker
            .handle_stop(
                json!({ "type": "machine.exec_stop", "correlationId": "stop-miss", "workload": "imcodes-exec-missing.scope" }),
                tx.clone(),
                auth_rx.clone(),
            )
            .await;
        let miss_msg = rx.recv().await.expect("stop miss result");
        assert_eq!(miss_msg["ok"], true);
        assert_eq!(miss_msg["notFound"], json!(["imcodes-exec-missing.scope"]));
        assert_eq!(stopped_units.lock().await.len(), calls_before);

        // Scope probe failure fails closed instead of falsely returning ok=true / notFound.
        let worker_probe_fail = MachineExecWorker::with_test_admission_for_test(TestAdmissionOverride {
            snapshot: crate::service::ExecSystemdSnapshot {
                probe_ok: false,
                slice_memory_bytes: None,
                live_scopes: Vec::new(),
            },
            force_scope_cfg: Some(crate::service::SystemdTransientScopeConfig {
                is_user: true,
                expand_environment_no: true,
                exec_properties: crate::service::ExecScopeProperties::AccountingAndSlice,
            }),
            ..Default::default()
        });
        worker_probe_fail
            .handle_stop(
                json!({ "type": "machine.exec_stop", "correlationId": "stop-probe-fail", "all": true }),
                tx,
                auth_rx,
            )
            .await;
        let pfail_msg = rx.recv().await.expect("probe fail result");
        assert_eq!(pfail_msg["ok"], false);
        assert_eq!(pfail_msg["error"], "scope_probe_failed");
    }

    #[tokio::test]
    async fn dispatch_slow_probe_does_not_block_list_stop_and_delayed_stop_timeout_allows_retry() {
        let (probe_entered_tx, mut probe_entered_rx) = watch::channel(false);
        let worker = MachineExecWorker::with_test_admission_for_test(TestAdmissionOverride {
            snapshot: crate::service::ExecSystemdSnapshot::default(),
            host_total_ram_bytes: Some(16 * 1024 * 1024 * 1024),
            host_available_ram_bytes: Some(8 * 1024 * 1024 * 1024),
            probe_delay: Some(Duration::from_millis(600)),
            probe_entered_tx: Some(probe_entered_tx),
            ..Default::default()
        });
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // Dispatch returns immediately without awaiting the 600ms slow probe.
        let marker = std::env::temp_dir().join(format!("imcodes_slow_probe_marker_{}", uuid::Uuid::new_v4()));
        let t0 = Instant::now();
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "slow-probe-1",
                    "shell": default_shell(),
                    "command": format!("MY_VAR=\"seg1 QUOTED_SECRET_SLOW\" MYSQL_PWD=secret_slow_pw touch {}", marker.display()),
                    "timeoutMs": 5_000,
                }),
                tx.clone(),
                auth_rx.clone(),
            )
            .await;
        assert!(t0.elapsed() < Duration::from_millis(100), "dispatch blocked on slow probe");
        tokio::time::timeout(Duration::from_secs(5), probe_entered_rx.wait_for(|e| *e))
            .await
            .expect("slow probe never started")
            .expect("probe entered watch closed");

        // list succeeds immediately while probe is still sleeping and redacts credentials!
        let (list_tx, mut list_rx) = mpsc::unbounded_channel();
        worker
            .handle_list(
                json!({ "type": "machine.exec_list", "correlationId": "list-during-probe" }),
                list_tx,
                auth_rx.clone(),
            )
            .await;
        let list_msg = list_rx.recv().await.expect("list during slow probe");
        let list_str = list_msg.to_string();
        for leaked in ["QUOTED_SECRET_SLOW", "secret_slow_pw", "MYSQL_PWD", "MY_VAR", "touch"] {
            assert!(!list_str.contains(leaked), "leaked {leaked} in list: {list_str}");
        }
        assert_eq!(list_msg["workloads"][0]["id"], "slow-probe-1");

        // Cancel during slow probe -> aborts BEFORE spawn and reports stopped!
        let (stop_tx, mut stop_rx) = mpsc::unbounded_channel();
        worker
            .handle_stop(
                json!({ "type": "machine.exec_stop", "correlationId": "stop-during-probe", "workload": "slow-probe-1" }),
                stop_tx,
                auth_rx.clone(),
            )
            .await;
        let stop_msg = stop_rx.recv().await.expect("stop during probe");
        assert_eq!(stop_msg["ok"], true);
        assert_eq!(stop_msg["stopped"], json!(["slow-probe-1"]));
        let cancelled_res = rx.recv().await.expect("cancelled exec result");
        assert_eq!(cancelled_res["ok"], false);
        assert_eq!(cancelled_res["error"], "cancelled");
        assert!(!marker.exists(), "cancelled pre-spawn exec must never spawn");

        // Delayed teardown exceeding stop_wait_timeout -> ok=false + "stopping" visible + retry succeeds!
        let (scope_stop_gate, mut scope_stop_entered_rx, scope_stop_release_tx) = TestStopGate::new();
        let worker_delayed = MachineExecWorker::with_test_admission_for_test(TestAdmissionOverride {
            snapshot: crate::service::ExecSystemdSnapshot::default(),
            host_total_ram_bytes: Some(16 * 1024 * 1024 * 1024),
            host_available_ram_bytes: Some(8 * 1024 * 1024 * 1024),
            force_scope_cfg: Some(crate::service::SystemdTransientScopeConfig {
                is_user: true,
                expand_environment_no: true,
                exec_properties: crate::service::ExecScopeProperties::AccountingAndSlice,
            }),
            scope_stop_gate: Some(scope_stop_gate),
            ..Default::default()
        })
        .with_stop_wait_timeout_for_test(Duration::from_millis(150));

        #[cfg(not(windows))]
        let (dshell, dcmd) = ("sh", "sleep 30");
        #[cfg(windows)]
        let (dshell, dcmd) = ("cmd", "ping -n 30 127.0.0.1 >nul");

        let (dtx, mut drx) = mpsc::unbounded_channel();
        worker_delayed
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "delayed-stop-1",
                    "shell": dshell,
                    "command": dcmd,
                    "timeoutMs": 30_000,
                }),
                dtx.clone(),
                auth_rx.clone(),
            )
            .await;
        // Wait until the child is spawned (`pid` recorded).
        let mut pid_recorded = false;
        for _ in 0..200 {
            let active = worker_delayed.active.lock().await;
            if active.get("delayed-stop-1").and_then(|e| e.pid).is_some() {
                pid_recorded = true;
                break;
            }
            drop(active);
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(pid_recorded, "delayed-stop-1 failed to record spawned child pid");

        // First stop times out while scope_stop_gate blocks teardown -> ok=false, NOT in stopped!
        let (st1_tx, mut st1_rx) = mpsc::unbounded_channel();
        worker_delayed
            .handle_stop(
                json!({ "type": "machine.exec_stop", "correlationId": "stop-timeout-1", "workload": "delayed-stop-1" }),
                st1_tx,
                auth_rx.clone(),
            )
            .await;
        let st1_msg = st1_rx.recv().await.expect("first timed-out stop");
        assert_eq!(st1_msg["ok"], false);
        assert_eq!(st1_msg["stopped"], json!([]));
        assert!(st1_msg["error"].as_str().unwrap().starts_with("stop_timeout:"));

        // Workload remains visible with state="stopping" for retry.
        let (l2_tx, mut l2_rx) = mpsc::unbounded_channel();
        worker_delayed
            .handle_list(
                json!({ "type": "machine.exec_list", "correlationId": "list-stopping" }),
                l2_tx,
                auth_rx.clone(),
            )
            .await;
        let l2_msg = l2_rx.recv().await.expect("list while stopping");
        assert_eq!(l2_msg["workloads"][0]["id"], "delayed-stop-1");
        assert_eq!(l2_msg["workloads"][0]["state"], "stopping");

        // Wait until process-tree teardown has entered stop_systemd_scope (so slow Windows taskkill
        // cannot consume the second handle_stop timeout or miss a non-sticky notification), restore
        // the full EXEC_STOP_WAIT_TIMEOUT (5s) budget for the retry on the shared `active` map,
        // poll the pinned retry future until it subscribes to teardown_tx, then release the gate
        // synchronously (no sleep-based race).
        tokio::time::timeout(Duration::from_secs(5), scope_stop_entered_rx.wait_for(|e| *e))
            .await
            .expect("worker did not enter scope_stop_gate after taskkill")
            .expect("scope_stop_entered watch closed");
        let st2_msg = retry_stop_after_gate_subscribed(
            &worker_delayed,
            "delayed-stop-1",
            "stop-retry-2",
            scope_stop_release_tx,
            auth_rx.clone(),
        )
        .await;
        assert_eq!(st2_msg["ok"], true);
        assert_eq!(st2_msg["stopped"], json!(["delayed-stop-1"]));
        let _ = drx.recv().await;

        // Deterministic concurrency counterexample: foreground exits 0 immediately with closed pipes
        // while scope is still active (simulated by scope_stop_succeeds=false), raced with handle_stop.
        let fg_stop_succeeds = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let worker_fg_exit = MachineExecWorker::with_test_admission_for_test(TestAdmissionOverride {
            snapshot: crate::service::ExecSystemdSnapshot::default(),
            host_total_ram_bytes: Some(16 * 1024 * 1024 * 1024),
            host_available_ram_bytes: Some(8 * 1024 * 1024 * 1024),
            force_scope_cfg: Some(crate::service::SystemdTransientScopeConfig {
                is_user: true,
                expand_environment_no: true,
                exec_properties: crate::service::ExecScopeProperties::AccountingAndSlice,
            }),
            scope_stop_succeeds: Some(fg_stop_succeeds.clone()),
            ..Default::default()
        });
        let (ftx, mut frx) = mpsc::unbounded_channel();
        let (fshell, fcmd) = if cfg!(windows) {
            ("cmd", "exit /b 0")
        } else {
            ("sh", "sleep 0.05")
        };
        worker_fg_exit
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "fg-exit-scope-alive",
                    "shell": fshell,
                    "command": fcmd,
                    "timeoutMs": 5_000,
                }),
                ftx,
                auth_rx.clone(),
            )
            .await;
        // Wait until entry is admitted in active, then race handle_stop as foreground exits.
        for _ in 0..40 {
            let active = worker_fg_exit.active.lock().await;
            if active.get("fg-exit-scope-alive").is_some_and(|e| e.admitted) {
                break;
            }
            drop(active);
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let (fst_tx, mut fst_rx) = mpsc::unbounded_channel();
        worker_fg_exit
            .handle_stop(
                json!({ "type": "machine.exec_stop", "correlationId": "stop-fg-race", "workload": "fg-exit-scope-alive" }),
                fst_tx,
                auth_rx,
            )
            .await;
        let fst_msg = fst_rx.recv().await.expect("fg exit scope check result");
        assert_eq!(fst_msg["ok"], false, "unstopped scope must NOT report stopped: {fst_msg:?}");
        assert_eq!(fst_msg["stopped"], json!([]));
        assert!(fst_msg["error"].as_str().unwrap().starts_with("scope_stop_failed:"));
        let _ = frx.recv().await;
    }

    async fn retry_stop_after_gate_subscribed(
        worker: &MachineExecWorker,
        workload_id: &str,
        correlation_id: &str,
        scope_stop_release_tx: watch::Sender<bool>,
        auth_rx: watch::Receiver<bool>,
    ) -> Value {
        let base_receivers = worker
            .active
            .lock()
            .await
            .get(workload_id)
            .expect("tracked workload active before retry")
            .teardown_tx
            .receiver_count();
        let worker_retry = worker
            .clone()
            .with_stop_wait_timeout_for_test(EXEC_STOP_WAIT_TIMEOUT);
        let (st2_tx, mut st2_rx) = mpsc::unbounded_channel();
        let mut stop2_fut = Box::pin(worker_retry.handle_stop(
            json!({ "type": "machine.exec_stop", "correlationId": correlation_id, "workload": workload_id }),
            st2_tx,
            auth_rx,
        ));
        tokio::select! {
            biased;
            _ = &mut stop2_fut => {
                panic!("{correlation_id} completed before scope_stop_gate was released");
            }
            _ = async {
                tokio::time::timeout(Duration::from_secs(2), async {
                    loop {
                        let subscribed = worker
                            .active
                            .lock()
                            .await
                            .get(workload_id)
                            .is_some_and(|e| e.teardown_tx.receiver_count() > base_receivers);
                        if subscribed {
                            break;
                        }
                        tokio::task::yield_now().await;
                    }
                })
                .await
                .expect("retry handle_stop did not subscribe to teardown_tx");
            } => {}
        }
        let _ = scope_stop_release_tx.send(true);
        stop2_fut.await;
        st2_rx.recv().await.expect("second retry stop result")
    }

    #[tokio::test]
    async fn delayed_stop_retry_survives_slow_post_gate_teardown() {
        let (_auth_tx, auth_rx) = watch::channel(true);
        let (scope_stop_gate, mut scope_stop_entered_rx, scope_stop_release_tx) = TestStopGate::new();
        let worker = MachineExecWorker::with_test_admission_for_test(TestAdmissionOverride {
            snapshot: crate::service::ExecSystemdSnapshot::default(),
            host_total_ram_bytes: Some(16 * 1024 * 1024 * 1024),
            host_available_ram_bytes: Some(8 * 1024 * 1024 * 1024),
            force_scope_cfg: Some(crate::service::SystemdTransientScopeConfig {
                is_user: true,
                expand_environment_no: true,
                exec_properties: crate::service::ExecScopeProperties::AccountingAndSlice,
            }),
            scope_stop_gate: Some(scope_stop_gate),
            post_stop_gate_delay: Some(Duration::from_millis(1_100)),
            ..Default::default()
        })
        .with_stop_wait_timeout_for_test(Duration::from_millis(150));

        #[cfg(not(windows))]
        let (shell, cmd) = ("sh", "sleep 30");
        #[cfg(windows)]
        let (shell, cmd) = ("cmd", "ping -n 30 127.0.0.1 >nul");

        let (tx, mut rx) = mpsc::unbounded_channel();
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "delayed-stop-slow-1",
                    "shell": shell,
                    "command": cmd,
                    "timeoutMs": 30_000,
                }),
                tx,
                auth_rx.clone(),
            )
            .await;
        let mut pid_recorded = false;
        for _ in 0..200 {
            let active = worker.active.lock().await;
            if active.get("delayed-stop-slow-1").and_then(|e| e.pid).is_some() {
                pid_recorded = true;
                break;
            }
            drop(active);
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(pid_recorded, "delayed-stop-slow-1 failed to record spawned child pid");

        let (st1_tx, mut st1_rx) = mpsc::unbounded_channel();
        worker
            .handle_stop(
                json!({ "type": "machine.exec_stop", "correlationId": "stop-slow-timeout-1", "workload": "delayed-stop-slow-1" }),
                st1_tx,
                auth_rx.clone(),
            )
            .await;
        let st1_msg = st1_rx.recv().await.expect("first timed-out stop");
        assert_eq!(st1_msg["ok"], false);
        assert_eq!(st1_msg["stopped"], json!([]));
        assert!(st1_msg["error"].as_str().unwrap().starts_with("stop_timeout:"));

        tokio::time::timeout(Duration::from_secs(5), scope_stop_entered_rx.wait_for(|e| *e))
            .await
            .expect("worker did not enter scope_stop_gate")
            .expect("scope_stop_entered watch closed");

        // Post-gate teardown takes 1.1s (exceeding the previous 1s retry timeout) and must still
        // succeed under the restored 5s EXEC_STOP_WAIT_TIMEOUT budget.
        let st2_msg = retry_stop_after_gate_subscribed(
            &worker,
            "delayed-stop-slow-1",
            "stop-slow-retry-2",
            scope_stop_release_tx,
            auth_rx,
        )
        .await;
        assert_eq!(st2_msg["ok"], true, "retry failed after 1.1s post-gate teardown: {st2_msg:?}");
        assert_eq!(st2_msg["stopped"], json!(["delayed-stop-slow-1"]));
        let _ = rx.recv().await;
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn linux_systemd_scope_timeout_and_exec_stop_kill_setsid_descendants() {
        let probe_ok = std::process::Command::new("systemd-run")
            .args([
                "--user",
                "--scope",
                "--quiet",
                "--collect",
                "--expand-environment=no",
                "--",
                "/bin/sh",
                "-c",
                ":",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !probe_ok {
            return;
        }

        let worker = MachineExecWorker::with_test_admission_for_test(TestAdmissionOverride {
            force_scope_cfg: Some(crate::service::SystemdTransientScopeConfig {
                is_user: true,
                expand_environment_no: true,
                exec_properties: crate::service::ExecScopeProperties::AccountingAndSlice,
            }),
            use_real_systemd: true,
            ..Default::default()
        });
        let pid_dir = std::env::temp_dir().join(format!("imcodes_scope_setsid_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&pid_dir).unwrap();
        let pid_file_to = pid_dir.join("timeout_setsid.pid");
        let pid_file_stop = pid_dir.join("stop_setsid.pid");

        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // 1. Timeout must stop the entire .scope so setsid+nohup detached descendant dies cleanly.
        let corr_to = format!("scope_to_{}", uuid::Uuid::new_v4().simple());
        let cmd_to = format!(
            "setsid nohup /bin/sh -c 'echo $$ > {}; exec sleep 30' >/dev/null 2>&1 </dev/null & sleep 30",
            pid_file_to.display()
        );
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": corr_to,
                    "shell": "sh",
                    "command": cmd_to,
                    "timeoutMs": 1_000
                }),
                tx.clone(),
                auth_rx.clone(),
            )
            .await;

        let mut timed_out_res = None;
        while let Some(msg) = tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await
            .expect("timeout test timed out")
        {
            if msg["type"] == "machine.exec_result" && msg["correlationId"] == corr_to {
                timed_out_res = Some(msg);
                break;
            }
        }
        let timed_out_res = timed_out_res.unwrap();
        assert_eq!(timed_out_res["ok"], false);
        assert_eq!(timed_out_res["timedOut"], true);
        if let Ok(pid_txt) = std::fs::read_to_string(&pid_file_to) {
            if let Ok(pid) = pid_txt.trim().parse::<libc::pid_t>() {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let rc = unsafe { libc::kill(pid, 0) };
                assert_ne!(rc, 0, "setsid descendant pid={pid} must be dead after scope timeout stop");
            }
        }

        // 2. Live exec_remote_list + exec_remote_stop kills a running workload and its setsid grandchild.
        let corr_stop = format!("scope_stop_{}", uuid::Uuid::new_v4().simple());
        let cmd_stop = format!(
            "setsid nohup /bin/sh -c 'echo $$ > {}; exec sleep 30' >/dev/null 2>&1 </dev/null & sleep 30",
            pid_file_stop.display()
        );
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": corr_stop,
                    "shell": "sh",
                    "command": cmd_stop,
                    "timeoutMs": 30_000
                }),
                tx.clone(),
                auth_rx.clone(),
            )
            .await;

        let mut descendant_pid: Option<libc::pid_t> = None;
        for _ in 0..40 {
            if let Ok(txt) = std::fs::read_to_string(&pid_file_stop) {
                if let Ok(pid) = txt.trim().parse::<libc::pid_t>() {
                    descendant_pid = Some(pid);
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let descendant_pid = descendant_pid.expect("setsid descendant pid file written");

        worker
            .handle_list(
                json!({ "type": "machine.exec_list", "correlationId": "list-live" }),
                tx.clone(),
                auth_rx.clone(),
            )
            .await;
        let list_msg = loop {
            let msg = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .expect("list live")
                .unwrap();
            if msg["type"] == "machine.exec_list_result" {
                break msg;
            }
        };
        assert_eq!(list_msg["ok"], true);
        let listed_ids: Vec<&str> = list_msg["workloads"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|w| w["id"].as_str())
            .collect();
        assert!(listed_ids.contains(&corr_stop.as_str()), "got {list_msg:?}");

        worker
            .handle_stop(
                json!({ "type": "machine.exec_stop", "correlationId": "stop-live", "workload": corr_stop }),
                tx.clone(),
                auth_rx.clone(),
            )
            .await;
        let mut saw_stop_res = false;
        let mut saw_exec_cancel = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
        while !(saw_stop_res && saw_exec_cancel) {
            let msg = tokio::time::timeout_at(deadline, rx.recv())
                .await
                .expect("stop + cancelled exec_result")
                .unwrap();
            if msg["type"] == "machine.exec_stop_result" && msg["correlationId"] == "stop-live" {
                assert_eq!(msg["ok"], true);
                assert_eq!(msg["stopped"], json!([corr_stop]));
                saw_stop_res = true;
            } else if msg["type"] == "machine.exec_result" && msg["correlationId"] == corr_stop {
                assert_eq!(msg["ok"], false);
                assert_eq!(msg["error"], "cancelled");
                saw_exec_cancel = true;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        let rc = unsafe { libc::kill(descendant_pid, 0) };
        assert_ne!(rc, 0, "setsid descendant pid={descendant_pid} must be dead after exec_remote_stop");

        // 3. Foreground exits 0 immediately with closed-pipe setsid survivor; stop must still kill the scope.
        let pid_file_fg_exit = pid_dir.join("fg_exit_setsid.pid");
        let corr_fg = format!("scope_fg_{}", uuid::Uuid::new_v4().simple());
        let cmd_fg = format!(
            "setsid nohup /bin/sh -c 'echo $$ > {}; exec sleep 30' >/dev/null 2>&1 </dev/null &",
            pid_file_fg_exit.display()
        );
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": corr_fg,
                    "shell": "sh",
                    "command": cmd_fg,
                    "timeoutMs": 10_000
                }),
                tx.clone(),
                auth_rx.clone(),
            )
            .await;
        let mut fg_pid: Option<libc::pid_t> = None;
        for _ in 0..40 {
            if let Ok(txt) = std::fs::read_to_string(&pid_file_fg_exit) {
                if let Ok(pid) = txt.trim().parse::<libc::pid_t>() {
                    fg_pid = Some(pid);
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let fg_pid = fg_pid.expect("fg-exit setsid descendant pid written");
        // Wait for foreground exec_result ok=true to finish before calling stop.
        while let Some(msg) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("fg exit exec_result")
        {
            if msg["type"] == "machine.exec_result" && msg["correlationId"] == corr_fg {
                assert_eq!(msg["ok"], true);
                break;
            }
        }
        worker
            .handle_stop(
                json!({ "type": "machine.exec_stop", "correlationId": "stop-fg-survivor", "workload": corr_fg }),
                tx.clone(),
                auth_rx,
            )
            .await;
        let fg_stop_msg = loop {
            let msg = tokio::time::timeout(Duration::from_secs(8), rx.recv())
                .await
                .expect("fg survivor stop result")
                .unwrap();
            if msg["type"] == "machine.exec_stop_result"
                && msg["correlationId"] == "stop-fg-survivor"
            {
                break msg;
            }
        };
        assert_eq!(fg_stop_msg["ok"], true);
        tokio::time::sleep(Duration::from_millis(100)).await;
        let rc_fg = unsafe { libc::kill(fg_pid, 0) };
        assert_ne!(rc_fg, 0, "closed-pipe setsid survivor pid={fg_pid} must be dead after exec_remote_stop");
        let _ = std::fs::remove_dir_all(&pid_dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_build_shell_command_uses_raw_arg_bypass_and_valid_cmd_quotes() {
        let cmd = build_shell_command("cmd", "echo \"hello\"", None).expect("cmd command");
        let std_cmd = cmd.as_std();
        assert_eq!(
            std_cmd.get_program(),
            std::ffi::OsStr::new(&crate::user_context::trusted_windows_cmd_path())
        );
        let cmd_args: Vec<String> = std_cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            cmd_args,
            vec![
                "/d".to_string(),
                "/v:on".to_string(),
                "/s".to_string(),
                "/c".to_string(),
                build_windows_cmd_bootstrap_raw_arg()
            ]
        );
        assert!(std_cmd.get_envs().any(|(k, v)| {
            k == std::ffi::OsStr::new(WINDOWS_CMD_BOOTSTRAP_ENV)
                && v == Some(std::ffi::OsStr::new("echo \"hello\""))
        }));
        assert_eq!(
            build_shell_command("cmd", "echo bad\0cmd", None).unwrap_err(),
            "invalid_command"
        );
        for empty_cmd in ["", "   \t\r\n "] {
            assert_eq!(
                build_shell_command("cmd", empty_cmd, None).unwrap_err(),
                "invalid_command"
            );
        }

        let ps = build_shell_command("powershell", "exit 0", None).expect("ps command");
        let std_ps = ps.as_std();
        assert_eq!(
            std_ps.get_program(),
            std::ffi::OsStr::new(&crate::user_context::trusted_windows_powershell_path())
        );
        let ps_args: Vec<String> = std_ps
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(ps_args
            .windows(2)
            .any(|w| w == ["-ExecutionPolicy", "Bypass"]));
        assert!(ps_args
            .last()
            .unwrap()
            .contains("$global:LASTEXITCODE = 0;"));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_cmd_executes_quoted_args_with_spaces_and_exit_code() {
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-win-cmd-quotes",
                    "shell": "cmd",
                    "command": "echo \"hello world\" & exit /b 7",
                    "timeoutMs": 10_000
                }),
                tx,
                auth_rx,
            )
            .await;

        let mut final_msg = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while let Ok(Some(msg)) = tokio::time::timeout_at(deadline, rx.recv()).await {
            if msg["type"] == "machine.exec_result" {
                final_msg = Some(msg);
                break;
            }
        }
        let res = final_msg.expect("cmd exec_result timeout");
        assert_eq!(res["ok"], true, "res={res:?}");
        assert_eq!(res["exitCode"], 7, "res={res:?}");
        let stdout = res["stdout"].as_str().unwrap_or("");
        assert!(stdout.contains("\"hello world\""), "stdout={stdout:?}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_exec_dispatch_populates_home_user_path_and_home_cwd_without_interactive_flag() {
        let current = crate::user_context::current_unix_user_info();
        if current.home_dir.is_empty() || !std::path::Path::new(&current.home_dir).is_dir() {
            return;
        }
        let worker = MachineExecWorker::with_bound_user(None);
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-unix-env-cwd",
                    "shell": "sh",
                    "command": "printf '%s|%s|%s|%s|%s' \"$HOME\" \"$USER\" \"$PWD\" \"$-\" \"$PATH\"",
                    "timeoutMs": 5_000
                }),
                tx,
                auth_rx,
            )
            .await;

        let mut final_msg = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while let Ok(Some(msg)) = tokio::time::timeout_at(deadline, rx.recv()).await {
            if msg["type"] == "machine.exec_result" {
                final_msg = Some(msg);
                break;
            }
        }
        let msg = final_msg.expect("exec_result timeout");
        assert_eq!(msg["ok"], true, "msg={msg:?}");
        let stdout = msg["stdout"].as_str().unwrap_or("");
        let parts: Vec<&str> = stdout.splitn(5, '|').collect();
        assert_eq!(parts.len(), 5, "unexpected stdout: {stdout:?}");
        assert_eq!(parts[0], current.home_dir);
        assert_eq!(parts[1], current.username);
        let canonical_home = std::fs::canonicalize(&current.home_dir)
            .unwrap_or_else(|_| std::path::PathBuf::from(&current.home_dir));
        let canonical_pwd = std::fs::canonicalize(parts[2])
            .unwrap_or_else(|_| std::path::PathBuf::from(parts[2]));
        assert_eq!(canonical_pwd, canonical_home);
        assert!(
            !parts[3].contains('i'),
            "non-interactive exec must not pass -i (flags={:?})",
            parts[3]
        );
        assert!(
            parts[4].contains(&format!("{}/.local/bin", current.home_dir)),
            "expected ~/.local/bin in PATH, got {:?}",
            parts[4]
        );

        // Explicit different/nonexistent bound_user fails closed on non-root as well as root.
        let bad_worker = MachineExecWorker::with_bound_user(Some(
            "imcodes_nonexistent_exec_user_99999".to_string(),
        ));
        let (bad_tx, mut bad_rx) = mpsc::unbounded_channel();
        let (_bad_auth_tx, bad_auth_rx) = watch::channel(true);
        bad_worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-bad-bound",
                    "shell": "sh",
                    "command": "echo should_not_run",
                    "timeoutMs": 5_000
                }),
                bad_tx,
                bad_auth_rx,
            )
            .await;
        let bad_msg = tokio::time::timeout(Duration::from_secs(5), bad_rx.recv())
            .await
            .expect("bad_worker result timeout")
            .expect("bad_worker channel");
        assert_eq!(bad_msg["type"], "machine.exec_result");
        assert_eq!(bad_msg["ok"], false);
        assert!(
            bad_msg["error"]
                .as_str()
                .unwrap_or("")
                .starts_with("spawn_failed:"),
            "expected spawn_failed error, got {bad_msg:?}"
        );
    }

    #[tokio::test]
    async fn bounded_cleanup_converges_on_pending_taskkill_and_target_wait_across_timeout_cancel_and_revocation(
    ) {
        // 1. Direct production `reap_child_with_budget`: both initial wait and post-start_kill reap
        //    hang forever, yet start_kill_nonblocking() fires and convergence finishes within budget.
        let mut pending_with_initial = PendingWaitProcess::new(None);
        let started = Instant::now();
        let reaped_tk = reap_child_with_budget(
            &mut pending_with_initial,
            Some(Duration::from_millis(25)),
            Duration::from_millis(25),
        )
        .await;
        assert!(!reaped_tk);
        assert_eq!(pending_with_initial.start_kill_calls, 1);
        assert!(started.elapsed() < Duration::from_millis(400));

        let mut pending_target_only = PendingWaitProcess::new(None);
        let started_target = Instant::now();
        let reaped_target =
            reap_child_with_budget(&mut pending_target_only, None, Duration::from_millis(25)).await;
        assert!(!reaped_target);
        assert_eq!(pending_target_only.start_kill_calls, 1);
        assert!(started_target.elapsed() < Duration::from_millis(400));

        let cleanup_cfg = TestCleanupConfig {
            taskkill_budget: Duration::from_millis(25),
            reap_budget: Duration::from_millis(25),
            simulate_pending_taskkill: true,
            simulate_pending_target_wait: true,
        };
        #[cfg(not(windows))]
        let (shell, slow_cmd, pipe_cmd) = ("sh", "sleep 10", "(sleep 2) &");
        #[cfg(windows)]
        let (shell, slow_cmd, pipe_cmd) = (
            "cmd",
            "ping -n 15 127.0.0.1 >nul",
            "powershell -NoProfile -Command \"Start-Process -NoNewWindow ping -ArgumentList '-n','3','127.0.0.1'\"",
        );

        // 2. Timeout with simulated stuck taskkill + stuck target wait converges & frees slot.
        let worker_to =
            MachineExecWorker::with_test_cleanup_for_test(Duration::from_millis(80), cleanup_cfg);
        let (tx_to, mut rx_to) = mpsc::unbounded_channel();
        let (_auth_tx_to, auth_rx_to) = watch::channel(true);
        let to_started = Instant::now();
        worker_to
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-stuck-timeout",
                    "shell": shell,
                    "command": slow_cmd,
                    "timeoutMs": REMOTE_EXEC_MIN_TIMEOUT_MS
                }),
                tx_to,
                auth_rx_to,
            )
            .await;
        let to_msg = tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(msg) = rx_to.recv().await {
                if msg["type"] == "machine.exec_result" {
                    return msg;
                }
            }
            panic!("missing timeout exec_result");
        })
        .await
        .expect("timeout with stuck cleanup must converge promptly");
        assert!(to_started.elapsed() < Duration::from_secs(2));
        assert_eq!(to_msg["ok"], false);
        assert!(to_msg["exitCode"].is_null());
        assert_eq!(to_msg["timedOut"], true);
        assert_eq!(to_msg["error"], "timeout");
        worker_to.wait_until_idle_for_test().await;

        // 3. Cancel during child wait with simulated stuck taskkill + stuck target wait.
        let worker_cancel =
            MachineExecWorker::with_test_cleanup_for_test(Duration::from_millis(80), cleanup_cfg);
        let (tx_c, mut rx_c) = mpsc::unbounded_channel();
        let (_auth_tx_c, auth_rx_c) = watch::channel(true);
        worker_cancel
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-stuck-cancel",
                    "shell": shell,
                    "command": slow_cmd,
                    "timeoutMs": 10_000
                }),
                tx_c,
                auth_rx_c,
            )
            .await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        worker_cancel.cancel_all().await;
        let cancel_msg = tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(msg) = rx_c.recv().await {
                if msg["type"] == "machine.exec_result" {
                    return msg;
                }
            }
            panic!("missing cancel exec_result");
        })
        .await
        .expect("cancel with stuck cleanup must converge promptly");
        assert_eq!(cancel_msg["ok"], false);
        assert!(cancel_msg["exitCode"].is_null());
        assert_eq!(cancel_msg["timedOut"], false);
        assert_eq!(cancel_msg["error"], "cancelled");
        worker_cancel.wait_until_idle_for_test().await;

        // 4. Auth revocation during wait with simulated stuck cleanup suppresses result & frees slot.
        let worker_auth =
            MachineExecWorker::with_test_cleanup_for_test(Duration::from_millis(80), cleanup_cfg);
        let (tx_a, mut rx_a) = mpsc::unbounded_channel();
        let (auth_tx_a, auth_rx_a) = watch::channel(true);
        worker_auth
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-stuck-auth",
                    "shell": shell,
                    "command": slow_cmd,
                    "timeoutMs": 10_000
                }),
                tx_a,
                auth_rx_a,
            )
            .await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let _ = auth_tx_a.send(false);
        worker_auth.wait_until_idle_for_test().await;
        assert!(rx_a.try_recv().is_err());

        // 5. Unix post-exit pipe-drain cancel & auth revocation with simulated stuck cleanup.
        #[cfg(unix)]
        {
            let worker_drain_c =
                MachineExecWorker::with_test_cleanup_for_test(Duration::from_secs(5), cleanup_cfg);
            let (tx_dc, mut rx_dc) = mpsc::unbounded_channel();
            let (_auth_tx_dc, auth_rx_dc) = watch::channel(true);
            worker_drain_c
                .dispatch(
                    json!({
                        "type": "machine.exec",
                        "correlationId": "corr-stuck-drain-cancel",
                        "shell": "sh",
                        "command": pipe_cmd,
                        "timeoutMs": 10_000
                    }),
                    tx_dc,
                    auth_rx_dc,
                )
                .await;
            worker_drain_c.wait_for_pipe_drain_entered_for_test().await;
            worker_drain_c.cancel_all().await;
            let dc_msg = tokio::time::timeout(Duration::from_secs(2), rx_dc.recv())
                .await
                .expect("post-exit drain cancel with stuck cleanup must converge")
                .expect("exec_result");
            assert_eq!(dc_msg["ok"], false);
            assert!(dc_msg["exitCode"].is_null());
            assert_eq!(dc_msg["error"], "cancelled");
            worker_drain_c.wait_until_idle_for_test().await;

            let worker_drain_a =
                MachineExecWorker::with_test_cleanup_for_test(Duration::from_secs(5), cleanup_cfg);
            let (tx_da, mut rx_da) = mpsc::unbounded_channel();
            let (auth_tx_da, auth_rx_da) = watch::channel(true);
            worker_drain_a
                .dispatch(
                    json!({
                        "type": "machine.exec",
                        "correlationId": "corr-stuck-drain-auth",
                        "shell": "sh",
                        "command": pipe_cmd,
                        "timeoutMs": 10_000
                    }),
                    tx_da,
                    auth_rx_da,
                )
                .await;
            worker_drain_a.wait_for_pipe_drain_entered_for_test().await;
            let _ = auth_tx_da.send(false);
            worker_drain_a.wait_until_idle_for_test().await;
            assert!(rx_da.try_recv().is_err());
        }
        #[cfg(windows)]
        let _ = pipe_cmd;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_cmd_and_powershell_execute_embedded_double_quotes_with_pipe_and_redirection() {
        let cmd_str = r#"for /f "delims=" %A in ("quoted-pipe") do @echo %A | findstr "quoted-pipe" && echo "stderr-quoted" 1>&2 && exit /b 7"#;

        // Counterexample: old `.args(["/d", "/s", "/c", cmd_str])` escapes quotes into `\"`, breaking cmd.exe parsing.
        let legacy_out = tokio::process::Command::new("cmd.exe")
            .args(["/d", "/s", "/c", cmd_str])
            .stdin(Stdio::null())
            .output()
            .await
            .expect("legacy cmd.exe run");
        let legacy_stdout = String::from_utf8_lossy(&legacy_out.stdout);
        assert!(
            legacy_out.status.code() != Some(7) || legacy_stdout.contains("\\\""),
            "expected legacy args path to fail or corrupt quotes, got status={:?} stdout={legacy_stdout:?}",
            legacy_out.status.code()
        );

        // Production `build_shell_command("cmd", ...)` via `MachineExecWorker::dispatch` executes cleanly.
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-win-cmd-quotes",
                    "shell": "cmd",
                    "command": cmd_str,
                    "timeoutMs": 15_000
                }),
                tx,
                auth_rx.clone(),
            )
            .await;
        let mut cmd_res = None;
        while let Some(msg) = rx.recv().await {
            if msg["type"] == "machine.exec_result" && msg["correlationId"] == "corr-win-cmd-quotes"
            {
                cmd_res = Some(msg);
                break;
            }
        }
        let cmd_res = cmd_res.expect("cmd quote result");
        assert_eq!(cmd_res["ok"], true, "cmd failed: {cmd_res:?}");
        assert_eq!(cmd_res["exitCode"], 7, "cmd exitCode: {cmd_res:?}");
        assert_eq!(cmd_res["timedOut"], false);
        assert!(cmd_res.get("error").is_none());
        let stdout = cmd_res["stdout"].as_str().unwrap_or("");
        let stderr = cmd_res["stderr"].as_str().unwrap_or("");
        assert!(
            stdout.contains("quoted-pipe") && !stdout.contains("\\\""),
            "stdout={stdout:?}"
        );
        assert!(
            stderr.contains("\"stderr-quoted\"") && !stderr.contains("\\\""),
            "stderr={stderr:?}"
        );

        // Production `powershell` resets $global:LASTEXITCODE = 0 after chcp preamble and handles quotes + exit code.
        let (tx_ps, mut rx_ps) = mpsc::unbounded_channel();
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-win-ps-quotes",
                    "shell": "powershell",
                    "command": "if ($LASTEXITCODE -ne 0) { exit 99 }; Write-Output \"ps-quoted\"; exit 9",
                    "timeoutMs": 60_000
                }),
                tx_ps,
                auth_rx,
            )
            .await;
        let mut ps_res = None;
        while let Some(msg) = rx_ps.recv().await {
            if msg["type"] == "machine.exec_result" && msg["correlationId"] == "corr-win-ps-quotes"
            {
                ps_res = Some(msg);
                break;
            }
        }
        let ps_res = ps_res.expect("ps quote result");
        assert_eq!(ps_res["ok"], true, "ps failed: {ps_res:?}");
        assert_eq!(ps_res["exitCode"], 9, "ps exitCode: {ps_res:?}");
        assert!(ps_res.get("error").is_none());
        assert!(ps_res["stdout"]
            .as_str()
            .unwrap_or("")
            .contains("ps-quoted"));
        worker.wait_until_idle_for_test().await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_cmd_preserves_utf8_special_chars_empty_nul_and_kills_nested_tree() {
        let worker = MachineExecWorker::new();
        let (_auth_tx, auth_rx) = watch::channel(true);

        async fn run_cmd(
            worker: &MachineExecWorker,
            auth_rx: &watch::Receiver<bool>,
            corr_id: &str,
            command: &str,
            timeout_ms: u64,
        ) -> Value {
            let (tx, mut rx) = mpsc::unbounded_channel();
            worker
                .dispatch(
                    json!({
                        "type": "machine.exec",
                        "correlationId": corr_id,
                        "shell": "cmd",
                        "command": command,
                        "timeoutMs": timeout_ms
                    }),
                    tx,
                    auth_rx.clone(),
                )
                .await;
            while let Some(msg) = rx.recv().await {
                if msg["type"] == "machine.exec_result" && msg["correlationId"] == corr_id {
                    return msg;
                }
            }
            panic!("missing exec_result for {corr_id}");
        }

        // 1. UTF-8 Chinese + `!` + `&` + `|` + `>` inside double quotes
        let bang_res = run_cmd(
            &worker,
            &auth_rx,
            "corr-win-bang-utf8",
            "echo \"hello! & world |测试>\"",
            15_000,
        )
        .await;
        assert_eq!(bang_res["ok"], true, "bang_res={bang_res:?}");
        assert_eq!(bang_res["exitCode"], 0);
        assert!(
            bang_res["stdout"]
                .as_str()
                .unwrap_or("")
                .contains("\"hello! & world |测试>\""),
            "stdout={:?}",
            bang_res["stdout"]
        );

        // 2. `%VAR%` expansion + caret escaping + non-zero exit code
        let env_res = run_cmd(
            &worker,
            &auth_rx,
            "corr-win-env-caret",
            "echo %SYSTEMDRIVE%^&echo caret-ok & exit /b 3",
            15_000,
        )
        .await;
        assert_eq!(env_res["ok"], true, "env_res={env_res:?}");
        assert_eq!(env_res["exitCode"], 3);
        let env_stdout = env_res["stdout"].as_str().unwrap_or("");
        assert!(!env_stdout.contains("%SYSTEMDRIVE%"), "stdout={env_stdout:?}");
        assert!(env_stdout.contains("caret-ok"), "stdout={env_stdout:?}");

        // 3. Empty and whitespace-only commands return clean invalid_command error without hanging or panicking
        for (cid, empty_cmd) in [("corr-win-empty", ""), ("corr-win-ws", "   \t\r\n ")] {
            let empty_res = run_cmd(&worker, &auth_rx, cid, empty_cmd, 15_000).await;
            assert_eq!(empty_res["ok"], false, "empty_res={empty_res:?}");
            assert!(empty_res["exitCode"].is_null(), "empty_res={empty_res:?}");
            assert_eq!(
                empty_res["error"], "invalid_command",
                "empty_res={empty_res:?}"
            );
        }

        // 4. Command with NUL byte returns clean invalid_command error without panic
        let nul_res = run_cmd(&worker, &auth_rx, "corr-win-nul", "echo bad\0cmd", 15_000).await;
        assert_eq!(nul_res["ok"], false, "nul_res={nul_res:?}");
        assert_eq!(nul_res["error"], "invalid_command");

        // 5. Timeout, cancel, and auth revocation cleanly kill outer cmd -> inner cmd -> grandchild tree
        let temp_dir = TempDirGuard::new("imcodes-win-tree");
        let exe = std::env::current_exe().expect("current_exe");
        let exe_str = exe.to_str().expect("utf8 current_exe");
        assert!(!exe_str.contains('"'), "unexpected quote in exe path: {exe_str}");

        for mode in [
            WinTreeTerminationMode::Timeout,
            WinTreeTerminationMode::Cancel,
            WinTreeTerminationMode::AuthRevocation,
        ] {
            verify_windows_nested_tree_termination(&temp_dir.path, exe_str, mode).await;
        }
    }

    const WINDOWS_NESTED_TREE_PIDS_ENV: &str = "IMCODES_TEST_NESTED_TREE_PIDS";

    #[test]
    fn nested_process_tree_helper() {
        let Ok(_path) = std::env::var(WINDOWS_NESTED_TREE_PIDS_ENV) else {
            return;
        };
        #[cfg(windows)]
        {
            let grandchild_pid = std::process::id();
            let (inner_pid, inner_exe, outer_pid, outer_exe) =
                win_tree::ancestor_two_pids(grandchild_pid)
                    .expect("expected outer cmd -> inner cmd -> helper process tree");
            let tmp_path = format!("{_path}.tmp");
            let payload = format!("{outer_pid} {inner_pid} {grandchild_pid} {outer_exe} {inner_exe}\n");
            std::fs::write(&tmp_path, payload).expect("write nested tree pids tmp");
            std::fs::rename(&tmp_path, &_path).expect("rename nested tree pids file");
            std::thread::sleep(Duration::from_secs(30));
        }
    }

    #[cfg(windows)]
    #[derive(Clone, Copy, Debug)]
    enum WinTreeTerminationMode {
        Timeout,
        Cancel,
        AuthRevocation,
    }

    #[cfg(windows)]
    struct TempDirGuard {
        path: std::path::PathBuf,
    }

    #[cfg(windows)]
    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            let unique = format!(
                "{prefix}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos()
            );
            let path = std::env::temp_dir().join(unique);
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    #[cfg(windows)]
    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[cfg(windows)]
    async fn verify_windows_nested_tree_termination(
        temp_dir: &Path,
        exe_str: &str,
        mode: WinTreeTerminationMode,
    ) {
        let corr_id = match mode {
            WinTreeTerminationMode::Timeout => "corr-win-tree-timeout",
            WinTreeTerminationMode::Cancel => "corr-win-tree-cancel",
            WinTreeTerminationMode::AuthRevocation => "corr-win-tree-auth",
        };
        let pid_file = temp_dir.join(format!("{corr_id}.pids"));
        let pid_file_str = pid_file.to_str().expect("utf8 pid file");
        assert!(
            !pid_file_str.contains('"'),
            "unexpected quote in pid file path: {pid_file_str}"
        );

        let command = format!(
            "set \"{WINDOWS_NESTED_TREE_PIDS_ENV}={pid_file_str}\" && \"{exe_str}\" --exact exec::tests::nested_process_tree_helper --nocapture"
        );
        let timeout_ms = match mode {
            WinTreeTerminationMode::Timeout => 3_000,
            WinTreeTerminationMode::Cancel | WinTreeTerminationMode::AuthRevocation => 30_000,
        };

        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (auth_tx, auth_rx) = watch::channel(true);
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": corr_id,
                    "shell": "cmd",
                    "command": command,
                    "timeoutMs": timeout_ms
                }),
                tx,
                auth_rx,
            )
            .await;

        let wait_limit = match mode {
            WinTreeTerminationMode::Timeout => Duration::from_millis(2_500),
            WinTreeTerminationMode::Cancel | WinTreeTerminationMode::AuthRevocation => {
                Duration::from_secs(10)
            }
        };
        let (outer_pid, inner_pid, grandchild_pid) =
            win_tree::wait_for_nested_pids(&pid_file, wait_limit).await;

        let outer_guard = win_tree::ProcessGuard::open(outer_pid, "outer cmd.exe");
        let inner_guard = win_tree::ProcessGuard::open(inner_pid, "inner cmd.exe");
        let grandchild_guard = win_tree::ProcessGuard::open(grandchild_pid, "grandchild helper");

        assert!(
            outer_guard.is_active(),
            "{mode:?}: outer cmd.exe ({outer_pid}) should still be active before termination"
        );
        assert!(
            inner_guard.is_active(),
            "{mode:?}: inner cmd.exe ({inner_pid}) should still be active before termination"
        );
        assert!(
            grandchild_guard.is_active(),
            "{mode:?}: grandchild ({grandchild_pid}) should still be active before termination"
        );

        match mode {
            WinTreeTerminationMode::Timeout => {
                let msg = tokio::time::timeout(Duration::from_secs(10), async {
                    while let Some(msg) = rx.recv().await {
                        if msg["type"] == "machine.exec_result" && msg["correlationId"] == corr_id
                        {
                            return msg;
                        }
                    }
                    panic!("missing timeout exec_result for {corr_id}");
                })
                .await
                .expect("timeout exec_result must arrive promptly");
                assert_eq!(msg["ok"], false, "msg={msg:?}");
                assert!(msg["exitCode"].is_null(), "msg={msg:?}");
                assert_eq!(msg["timedOut"], true, "msg={msg:?}");
                assert_eq!(msg["error"], "timeout", "msg={msg:?}");
            }
            WinTreeTerminationMode::Cancel => {
                worker.cancel_all().await;
                let msg = tokio::time::timeout(Duration::from_secs(10), async {
                    while let Some(msg) = rx.recv().await {
                        if msg["type"] == "machine.exec_result" && msg["correlationId"] == corr_id
                        {
                            return msg;
                        }
                    }
                    panic!("missing cancel exec_result for {corr_id}");
                })
                .await
                .expect("cancel exec_result must arrive promptly");
                assert_eq!(msg["ok"], false, "msg={msg:?}");
                assert!(msg["exitCode"].is_null(), "msg={msg:?}");
                assert_eq!(msg["timedOut"], false, "msg={msg:?}");
                assert_eq!(msg["error"], "cancelled", "msg={msg:?}");
            }
            WinTreeTerminationMode::AuthRevocation => {
                let _ = auth_tx.send(false);
                worker.wait_until_idle_for_test().await;
                while let Ok(msg) = rx.try_recv() {
                    assert_ne!(
                        msg["type"], "machine.exec_result",
                        "auth revocation must suppress exec_result: {msg:?}"
                    );
                }
            }
        }

        worker.wait_until_idle_for_test().await;
        outer_guard.assert_exited(Duration::from_secs(5));
        inner_guard.assert_exited(Duration::from_secs(5));
        grandchild_guard.assert_exited(Duration::from_secs(5));
    }

    #[cfg(windows)]
    mod win_tree {
        use std::collections::HashMap;
        use std::ffi::c_void;
        use std::path::Path;
        use std::time::{Duration, Instant};

        const SYNCHRONIZE: u32 = 0x0010_0000;
        const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
        const PROCESS_TERMINATE: u32 = 0x0001;
        const STILL_ACTIVE: u32 = 259;
        const WAIT_OBJECT_0: u32 = 0;
        const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
        const INVALID_HANDLE_VALUE: *mut c_void = -1isize as *mut c_void;

        #[repr(C)]
        struct ProcessEntry32W {
            dw_size: u32,
            cnt_usage: u32,
            th32_process_id: u32,
            th32_default_heap_id: usize,
            th32_module_id: u32,
            cnt_threads: u32,
            th32_parent_process_id: u32,
            pc_pri_class_base: i32,
            dw_flags: u32,
            sz_exe_file: [u16; 260],
        }

        #[link(name = "kernel32")]
        extern "system" {
            fn OpenProcess(desired_access: u32, inherit_handles: i32, process_id: u32) -> *mut c_void;
            fn GetExitCodeProcess(process: *mut c_void, exit_code: *mut u32) -> i32;
            fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
            fn TerminateProcess(process: *mut c_void, exit_code: u32) -> i32;
            fn CloseHandle(object: *mut c_void) -> i32;
            fn CreateToolhelp32Snapshot(flags: u32, process_id: u32) -> *mut c_void;
            fn Process32FirstW(snapshot: *mut c_void, entry: *mut ProcessEntry32W) -> i32;
            fn Process32NextW(snapshot: *mut c_void, entry: *mut ProcessEntry32W) -> i32;
        }

        struct HandleGuard(*mut c_void);

        impl Drop for HandleGuard {
            fn drop(&mut self) {
                if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                    unsafe {
                        CloseHandle(self.0);
                    }
                }
            }
        }

        pub(super) struct ProcessGuard {
            handle: *mut c_void,
            pid: u32,
            label: &'static str,
        }

        impl ProcessGuard {
            pub(super) fn open(pid: u32, label: &'static str) -> Self {
                assert!(pid > 0, "invalid pid {pid} for {label}");
                let handle = unsafe {
                    OpenProcess(
                        SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
                        0,
                        pid,
                    )
                };
                assert!(
                    !handle.is_null(),
                    "OpenProcess failed for {label} pid={pid}: {:?}",
                    std::io::Error::last_os_error()
                );
                Self { handle, pid, label }
            }

            pub(super) fn is_active(&self) -> bool {
                let mut code = 0u32;
                let ok = unsafe { GetExitCodeProcess(self.handle, &mut code) };
                assert!(
                    ok != 0,
                    "GetExitCodeProcess failed for {} pid={}: {:?}",
                    self.label,
                    self.pid,
                    std::io::Error::last_os_error()
                );
                code == STILL_ACTIVE
            }

            pub(super) fn assert_exited(&self, timeout: Duration) {
                let wait_ms = timeout.as_millis().min(u32::MAX as u128) as u32;
                let wait_res = unsafe { WaitForSingleObject(self.handle, wait_ms) };
                assert_eq!(
                    wait_res, WAIT_OBJECT_0,
                    "{} pid={} did not exit within {:?} (wait_res={wait_res})",
                    self.label, self.pid, timeout
                );
                let mut code = 0u32;
                let ok = unsafe { GetExitCodeProcess(self.handle, &mut code) };
                assert!(
                    ok != 0,
                    "GetExitCodeProcess failed for {} pid={}: {:?}",
                    self.label,
                    self.pid,
                    std::io::Error::last_os_error()
                );
                assert_ne!(
                    code, STILL_ACTIVE,
                    "{} pid={} still active after WaitForSingleObject",
                    self.label, self.pid
                );
            }
        }

        impl Drop for ProcessGuard {
            fn drop(&mut self) {
                if !self.handle.is_null() {
                    let mut code = 0u32;
                    let ok = unsafe { GetExitCodeProcess(self.handle, &mut code) };
                    if ok != 0 && code == STILL_ACTIVE {
                        unsafe {
                            TerminateProcess(self.handle, 1);
                        }
                    }
                    unsafe {
                        CloseHandle(self.handle);
                    }
                    self.handle = std::ptr::null_mut();
                }
            }
        }

        pub(super) fn ancestor_two_pids(pid: u32) -> Option<(u32, String, u32, String)> {
            let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
            if snap.is_null() || snap == INVALID_HANDLE_VALUE {
                return None;
            }
            let _snap_guard = HandleGuard(snap);
            let mut entry = ProcessEntry32W {
                dw_size: std::mem::size_of::<ProcessEntry32W>() as u32,
                cnt_usage: 0,
                th32_process_id: 0,
                th32_default_heap_id: 0,
                th32_module_id: 0,
                cnt_threads: 0,
                th32_parent_process_id: 0,
                pc_pri_class_base: 0,
                dw_flags: 0,
                sz_exe_file: [0; 260],
            };
            let mut map: HashMap<u32, (u32, String)> = HashMap::new();
            let mut ok = unsafe { Process32FirstW(snap, &mut entry) };
            while ok != 0 {
                let len = entry
                    .sz_exe_file
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.sz_exe_file.len());
                let exe = String::from_utf16_lossy(&entry.sz_exe_file[..len]).to_ascii_lowercase();
                map.insert(entry.th32_process_id, (entry.th32_parent_process_id, exe));
                ok = unsafe { Process32NextW(snap, &mut entry) };
            }
            let (inner_pid, _) = map.get(&pid).cloned()?;
            let (outer_pid, inner_exe) = map.get(&inner_pid).cloned()?;
            let (_, outer_exe) = map.get(&outer_pid).cloned()?;
            if inner_pid == 0 || outer_pid == 0 {
                return None;
            }
            Some((inner_pid, inner_exe, outer_pid, outer_exe))
        }

        pub(super) async fn wait_for_nested_pids(
            pid_file: &Path,
            timeout: Duration,
        ) -> (u32, u32, u32) {
            let deadline = Instant::now() + timeout;
            while Instant::now() < deadline {
                if let Ok(content) = std::fs::read_to_string(pid_file) {
                    let parts: Vec<&str> = content.split_whitespace().collect();
                    if parts.len() == 5 {
                        if let (Ok(outer), Ok(inner), Ok(grandchild)) = (
                            parts[0].parse::<u32>(),
                            parts[1].parse::<u32>(),
                            parts[2].parse::<u32>(),
                        ) {
                            let outer_exe = parts[3];
                            let inner_exe = parts[4];
                            assert_eq!(
                                outer_exe, "cmd.exe",
                                "unexpected outer process exe: {outer_exe} ({content:?})"
                            );
                            assert_eq!(
                                inner_exe, "cmd.exe",
                                "unexpected inner process exe: {inner_exe} ({content:?})"
                            );
                            assert!(outer > 0 && inner > 0 && grandchild > 0);
                            assert_ne!(outer, inner);
                            assert_ne!(inner, grandchild);
                            return (outer, inner, grandchild);
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!(
                "timed out waiting for nested process tree pid file {:?}",
                pid_file
            );
        }
    }
}
