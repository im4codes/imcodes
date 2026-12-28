use crate::config::{now_epoch_ms, EdgeConfig};
use crate::enrollment::ControlledNodeCredential;
use crate::extension::{LocalRemoteDesktopStatusSnapshot, RemoteDesktopBridge};
use crate::local_panel_window::{open_local_panel_window_for_server, LocalPanelWindowReason};
use crate::remote_desktop::artifact::{
    discover_installed_worker_state, install_or_refresh_platform_worker_cancellable_with_sha256,
    verify_worker_executable_for_launch, WorkerInstallCancelContext, WorkerInstallOutcome,
};
#[cfg(target_os = "linux")]
use crate::remote_desktop::linux_desktop::ensure_linux_desktop_if_needed_cancellable;
use crate::remote_desktop::linux_desktop::LinuxDesktopProvisionResult;
#[cfg(not(target_os = "windows"))]
use crate::remote_desktop::ipc::{
    clear_macos_unlock_secret, read_macos_unlock_secret, store_macos_unlock_secret,
    MACOS_UNLOCK_SECRET_DIR,
};
use crate::remote_desktop::ipc::{
    make_terminal_message, protocol_error_terminal, PlatformWorkerLauncher,
    RemoteDesktopWorkerCore, WorkerEvent, WorkerLauncher, WorkerSessionHandle,
    DEFAULT_DISCONNECT_GRACE_MS, DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS,
    DEFAULT_OFFER_ANSWER_TIMEOUT_MS, DEFAULT_PREPARE_READY_TIMEOUT_MS,
};
#[cfg(any(target_os = "windows", test))]
use crate::remote_desktop::REMOTE_DESKTOP_TERMINAL_BROWSER_DISCONNECTED;
#[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
use crate::remote_desktop::CONTROLLED_NODE_AUTO_UNLOCK_ERROR_STORE_FAILED;
#[cfg(target_os = "windows")]
use crate::remote_desktop::{
    validate_daemon_message, REMOTE_DESKTOP_MSG_ANSWER, REMOTE_DESKTOP_TRAFFIC_WORKER_MSG,
};
use crate::remote_desktop::{
    is_remote_desktop_feature_enabled, is_valid_consent_decision,
    is_valid_local_password_policy, is_valid_rd_id, sanitize_known_local_password_error,
    validate_auto_unlock_command, validate_consent_cancel, validate_consent_request,
    validate_daemon_command, validate_legacy_or_current_local_password_secret,
    validate_local_password_secret, validate_local_password_state,
    validate_node_authority_context, ControlledNodeAutoUnlockCommand, LocalPanelConsentRequest,
    LocalPanelPasswordState, NodeAuthorityContextUpdate, ValidatedLocalPasswordState,
    CONTROLLED_NODE_AUTO_UNLOCK_ERROR_UNSUPPORTED, CONTROLLED_NODE_AUTO_UNLOCK_MSG,
    CONTROLLED_NODE_AUTO_UNLOCK_RESULT_MSG, CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST,
    CONTROLLED_NODE_WORKER_REFRESH_MSG_STATUS, REMOTE_DESKTOP_ACCESS_PAUSED_CAPABILITY,
    REMOTE_DESKTOP_ACCESS_STATE_FILE, REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY,
    REMOTE_DESKTOP_CONFIGURING_CAPABILITY, REMOTE_DESKTOP_CONSENT_MSG_CANCEL,
    REMOTE_DESKTOP_CONSENT_MSG_REQUEST, REMOTE_DESKTOP_CONSENT_MSG_RESULT,
    REMOTE_DESKTOP_INSTALLABLE_CAPABILITY, REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED,
    REMOTE_DESKTOP_INSTALL_ERROR_UNSUPPORTED_PLATFORM,
    REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED, REMOTE_DESKTOP_INSTALL_MSG_REQUEST,
    REMOTE_DESKTOP_INSTALL_MSG_STATE, REMOTE_DESKTOP_INSTALL_STATE_DOWNLOADING,
    REMOTE_DESKTOP_INSTALL_STATE_FAILED, REMOTE_DESKTOP_INSTALL_STATE_INSTALLED,
    REMOTE_DESKTOP_LOCAL_ACCESS_STATE_MSG, REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_CLEAR,
    REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY, REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_SET,
    REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE, REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY,
    REMOTE_DESKTOP_MSG_CANCEL, REMOTE_DESKTOP_MSG_PREPARE, REMOTE_DESKTOP_MSG_STOP,
    REMOTE_DESKTOP_MSG_TERMINAL, REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
    REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE, REMOTE_DESKTOP_PERMISSION_MSG_REQUEST,
    REMOTE_DESKTOP_TERMINAL_AUTHORITY_REVOKED,
    REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE, REMOTE_DESKTOP_TERMINAL_DAEMON_REPLACED,
    REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
    WORKER_REFRESH_PHASE_DEFERRED, WORKER_REFRESH_PHASE_FAILED, WORKER_REFRESH_PHASE_STARTED,
    WORKER_REFRESH_PHASE_SUCCEEDED,
};
use rand::{Rng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use tokio::sync::{mpsc, watch, Mutex};
use tokio::time::{Duration, Instant};
use uuid::Uuid;

struct QueuedSessionItem {
    cmd: Value,
    has_prepare_reservation: bool,
    received_at: Instant,
    origin_epoch: u64,
    origin_auth_rx: watch::Receiver<bool>,
    origin_out_tx: mpsc::UnboundedSender<Value>,
}

#[derive(Default)]
struct FenceState {
    prepare_counts: HashMap<String, usize>,
    active_sessions: HashSet<String>,
    pending_cleanups: HashSet<u64>,
    pending_bg_recycles: HashSet<u64>,
    revoking_cleanup: bool,
    sidecar_commit_active: bool,
    node_upgrade_commit_active: bool,
}

impl FenceState {
    fn is_upgrade_blocked(&self) -> bool {
        !self.prepare_counts.is_empty()
            || !self.active_sessions.is_empty()
            || !self.pending_cleanups.is_empty()
            || !self.pending_bg_recycles.is_empty()
            || self.revoking_cleanup
            || self.sidecar_commit_active
    }

    fn is_completely_idle(&self) -> bool {
        !self.is_upgrade_blocked() && !self.node_upgrade_commit_active
    }
}

struct OutboundBinding {
    epoch: u64,
    tx: mpsc::UnboundedSender<Value>,
    auth_rx: watch::Receiver<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NodeAuthorityContext {
    pub authoritative_host_id: String,
    pub daemon_generation: Option<u64>,
    pub generation_replacements: u64,
}

type LocalPanelOpener = Arc<
    dyn Fn(&Path) -> futures_util::future::BoxFuture<'static, Result<LocalPanelWindowReason, String>>
        + Send
        + Sync,
>;

#[derive(Debug, Clone)]
struct PendingConsentEntry {
    approval_id: String,
    host_id: String,
    mode: String,
    requester_label: String,
    created_at: u64,
    deadline_at: u64,
    daemon_generation: u64,
    origin_epoch: u64,
}

#[derive(Default)]
struct ConsentCoordinatorState {
    pending: Vec<PendingConsentEntry>,
    last_local_ui_poll_ms: u64,
}

struct LocalPasswordWaiter {
    origin_epoch: u64,
    tx: tokio::sync::oneshot::Sender<Result<ValidatedLocalPasswordState, String>>,
}

#[derive(Clone)]
struct LocalPasswordQueryResult {
    host_id: String,
    daemon_generation: u64,
    generation: Option<u64>,
}

struct LocalPasswordQueryWaiter {
    request_id: String,
    origin_epoch: u64,
    host_id: String,
    daemon_generation: u64,
    tx: tokio::sync::oneshot::Sender<Result<LocalPasswordQueryResult, String>>,
}

const LOCAL_PASSWORD_STATE_FILE: &str = "local_password_state.json";
const MAX_AUTO_LOCAL_PASSWORD_ATTEMPTS: u32 = 3;
const AUTO_LOCAL_PASSWORD_RETRY_DELAY_MS: u64 = 500;
const LOCAL_PASSWORD_QUERY_TIMEOUT_MS: u64 = 5_000;
const LOCAL_PASSWORD_AUTO_SET_TIMEOUT_MS: u64 = 8_000;
const LOCAL_PASSWORD_POLL_REFRESH_MS: u64 = 3_000;

fn default_local_password_file_version() -> u32 {
    1
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct PersistedHostLocalPasswordState {
    #[serde(default)]
    cleared_by_user: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    secret: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    policy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    generation: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_auto_secret: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_auto_request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_auto_expected_generation: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct PersistedLocalPasswordState {
    #[serde(default = "default_local_password_file_version")]
    version: u32,
    #[serde(default)]
    hosts: BTreeMap<String, PersistedHostLocalPasswordState>,
}

#[derive(Clone, PartialEq, Eq)]
struct AcceptedPasswordStateVersion {
    origin_epoch: u64,
    host_id: String,
    daemon_generation: u64,
    password_generation: u64,
    enabled: bool,
    claimed: Option<bool>,
}

fn is_stale_local_password_state(
    prev: Option<&AcceptedPasswordStateVersion>,
    origin_epoch: u64,
    host_id: &str,
    daemon_generation: u64,
    parsed: &ValidatedLocalPasswordState,
) -> bool {
    let Some(cur) = prev else {
        return false;
    };
    if cur.origin_epoch != origin_epoch
        || cur.host_id != host_id
        || cur.daemon_generation != daemon_generation
    {
        return false;
    }
    let Some(ng) = parsed.generation else {
        return false;
    };
    ng < cur.password_generation
        || (ng == cur.password_generation && !cur.enabled && parsed.enabled)
        || (ng == cur.password_generation
            && cur.claimed == Some(true)
            && parsed.claimed != Some(true))
}

fn record_accepted_password_state(
    lp: &mut LocalPasswordCoordinatorState,
    origin_epoch: u64,
    host_id: &str,
    parsed: &ValidatedLocalPasswordState,
) {
    if host_id.is_empty() || parsed.daemon_generation == 0 {
        return;
    }
    if let Some(pg) = parsed.generation {
        lp.last_accepted_state = Some(AcceptedPasswordStateVersion {
            origin_epoch,
            host_id: host_id.to_string(),
            daemon_generation: parsed.daemon_generation,
            password_generation: pg,
            enabled: parsed.enabled,
            claimed: parsed.claimed,
        });
    }
}

#[derive(Default)]
struct LocalPasswordCoordinatorState {
    state: Option<LocalPanelPasswordState>,
    last_accepted_state: Option<AcceptedPasswordStateVersion>,
    synced_host_id: Option<String>,
    synced_generation: Option<u64>,
    last_sync_at_ms: u64,
    queried_host_id: Option<String>,
    queried_generation: Option<u64>,
    query_seq: u64,
    active_query: Option<(String, u64, u64, u64)>,
    query_attempts: u32,
    query_waiters: Vec<LocalPasswordQueryWaiter>,
    deferred_auto_init: Option<(String, u64, u64)>,
    auto_provision_key: Option<(String, u64)>,
    auto_provision_attempts: u32,
    auto_provision_inflight_rid: Option<String>,
    inflight: HashMap<String, LocalPasswordWaiter>,
    pending_sets: HashMap<String, (String, String)>,
    pending_clears: HashMap<String, String>,
    persisted: PersistedLocalPasswordState,
}

#[derive(Default)]
struct ControlPlaneState {
    outbound: Option<OutboundBinding>,
    node_context: NodeAuthorityContext,
    consent: ConsentCoordinatorState,
    local_password: LocalPasswordCoordinatorState,
}

const LOCAL_UI_ACTIVE_POLL_GRACE_MS: u64 = 5_000;
const LOCAL_PASSWORD_RPC_TIMEOUT_MS: u64 = 8_000;

#[derive(Clone)]
pub struct EdgeRemoteDesktopBridge {
    inner: Arc<BridgeInner>,
}

struct BridgeInner {
    cfg: EdgeConfig,
    cred: Arc<Mutex<ControlledNodeCredential>>,
    feature_enabled: bool,
    override_exe: Option<PathBuf>,
    capabilities: StdMutex<Vec<String>>,
    platform_capabilities: StdMutex<Vec<String>>,
    has_external_worker: Arc<AtomicBool>,
    kvm_launcher: Arc<StdMutex<Option<Arc<crate::kvm::webrtc_worker::KvmWorkerLauncher>>>>,
    installed_version: Mutex<Option<String>>,
    worker_telemetry: StdMutex<(Option<String>, Option<String>)>,
    installable: StdMutex<bool>,
    has_runnable_worker: AtomicBool,
    launcher: Arc<dyn WorkerLauncher>,
    has_platform_launcher: bool,
    core: Mutex<RemoteDesktopWorkerCore>,
    worker_handle: Mutex<Option<WorkerSessionHandle>>,
    worker_nonce: Mutex<Option<String>>,
    start_lock: Mutex<()>,
    conn_gen_seq: AtomicU64,
    last_prepare_worker_gen: AtomicU64,
    dirty_recycle_candidate_gen: AtomicU64,
    auth_epoch: AtomicU64,
    shutting_down: AtomicBool,
    upgrade_grace_timeout: Duration,
    upgrade_force_timeout: Duration,
    initial_negotiation_budget: StdMutex<Duration>,
    fence: StdMutex<FenceState>,
    install_in_flight: AtomicBool,
    session_queues: StdMutex<HashMap<String, mpsc::UnboundedSender<QueuedSessionItem>>>,
    control_state: StdMutex<ControlPlaneState>,
    cap_version_tx: watch::Sender<u64>,
    cap_version_rx: watch::Receiver<u64>,
    fence_clear_tx: watch::Sender<u64>,
    fence_clear_rx: watch::Receiver<u64>,
    access_paused: AtomicBool,
    pause_mutation_lock: Mutex<()>,
    local_panel_opener: StdMutex<LocalPanelOpener>,
    local_password_query_timeout_ms: AtomicU64,
    local_password_auto_timeout_ms: AtomicU64,
    local_password_retry_delay_ms: AtomicU64,
    local_password_poll_refresh_ms: AtomicU64,
    refresh_seq: AtomicU64,
    refresh_apply_lock: StdMutex<()>,
    #[cfg(test)]
    fail_next_local_password_persists: AtomicU64,
    #[cfg(test)]
    refresh_hook: StdMutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

struct PlatformOrKvmWorkerLauncher {
    platform: Arc<dyn WorkerLauncher>,
    has_external_worker: Arc<AtomicBool>,
    kvm_launcher: Arc<StdMutex<Option<Arc<crate::kvm::webrtc_worker::KvmWorkerLauncher>>>>,
}

impl WorkerLauncher for PlatformOrKvmWorkerLauncher {
    fn start_worker(
        &self,
        connection_generation: u64,
        event_tx: mpsc::UnboundedSender<WorkerEvent>,
    ) -> futures_util::future::BoxFuture<'_, Result<(WorkerSessionHandle, Option<String>), String>>
    {
        if !self.has_external_worker.load(Ordering::Acquire) {
            let kvm_opt = self.kvm_launcher.lock().unwrap().clone();
            if let Some(kvm) = kvm_opt {
                if !kvm.runtime_capabilities().is_empty() {
                    return Box::pin(async move {
                        kvm.start_worker(connection_generation, event_tx).await
                    });
                }
            }
        }
        self.platform.start_worker(connection_generation, event_tx)
    }

    fn runtime_capabilities(&self) -> Vec<String> {
        if !self.has_external_worker.load(Ordering::Acquire) {
            let kvm_opt = self.kvm_launcher.lock().unwrap().clone();
            if let Some(kvm) = kvm_opt {
                let caps = kvm.runtime_capabilities();
                if !caps.is_empty() {
                    return caps;
                }
            }
        }
        self.platform.runtime_capabilities()
    }
}

impl EdgeRemoteDesktopBridge {
    #[cfg(test)]
    pub(crate) async fn lock_core_for_test(&self) -> impl Drop + '_ {
        self.inner.core.lock().await
    }

    #[cfg(test)]
    pub(crate) fn set_prepare_count_for_test(&self, session_id: &str, count: usize) {
        let mut fence = self.inner.fence.lock().unwrap();
        if count == 0 {
            fence.prepare_counts.remove(session_id);
        } else {
            fence.prepare_counts.insert(session_id.to_string(), count);
        }
    }

    pub fn new(cfg: EdgeConfig, cred: Arc<Mutex<ControlledNodeCredential>>) -> Self {
        let feature_enabled = is_remote_desktop_feature_enabled();
        let override_exe = std::env::var("IMCODES_REMOTE_DESKTOP_WORKER_EXE")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let state = discover_installed_worker_state(
            &cfg.state_dir,
            feature_enabled,
            override_exe.as_deref(),
        );
        let caps_shared = Arc::new(StdMutex::new(state.capabilities.clone()));
        let caps_read = Arc::clone(&caps_shared);
        let sd_verify = cfg.state_dir.clone();
        let ov_verify = override_exe.clone();
        let launch_verifier = Arc::new(move || {
            verify_worker_executable_for_launch(&sd_verify, feature_enabled, ov_verify.as_deref())
        });
        let platform_launcher = Arc::new(PlatformWorkerLauncher::new(
            cfg.state_dir.clone(),
            launch_verifier,
            Arc::new(move || caps_read.lock().unwrap().clone()),
        ));
        let has_worker = state.executable_path.is_some();
        let has_external_worker_flag = Arc::new(AtomicBool::new(has_worker));
        let kvm_launcher_slot: Arc<StdMutex<Option<Arc<crate::kvm::webrtc_worker::KvmWorkerLauncher>>>> =
            Arc::new(StdMutex::new(None));
        let delegating_launcher: Arc<dyn WorkerLauncher> = Arc::new(PlatformOrKvmWorkerLauncher {
            platform: platform_launcher,
            has_external_worker: Arc::clone(&has_external_worker_flag),
            kvm_launcher: Arc::clone(&kvm_launcher_slot),
        });
        let opener: LocalPanelOpener = Arc::new(|state_dir: &Path| {
            let dir = state_dir.to_path_buf();
            Box::pin(async move {
                open_local_panel_window_for_server(&dir)
                    .await
                    .map(|outcome| outcome.reason)
            })
        });

        Self::with_components(
            cfg,
            cred,
            feature_enabled,
            override_exe,
            state.capabilities,
            state.installed_version,
            state.artifact_sha256,
            state.installable,
            has_worker,
            has_external_worker_flag,
            kvm_launcher_slot,
            delegating_launcher,
            opener,
            true,
            Duration::from_millis(DEFAULT_PREPARE_READY_TIMEOUT_MS),
            Duration::from_millis(DEFAULT_OFFER_ANSWER_TIMEOUT_MS),
            Duration::from_millis(DEFAULT_DISCONNECT_GRACE_MS),
        )
    }

    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub fn with_test_launcher(
        cfg: EdgeConfig,
        cred: Arc<Mutex<ControlledNodeCredential>>,
        feature_enabled: bool,
        has_runnable_worker: bool,
        launcher: Arc<dyn WorkerLauncher>,
        prepare_timeout: Duration,
        offer_timeout: Duration,
        disconnect_grace: Duration,
    ) -> Self {
        let initial_caps = if feature_enabled {
            launcher.runtime_capabilities()
        } else {
            Vec::new()
        };
        let opener: LocalPanelOpener = Arc::new(|_state_dir: &Path| {
            Box::pin(async { Ok(LocalPanelWindowReason::OpenedAppMode) })
        });
        let has_external_worker_flag = Arc::new(AtomicBool::new(has_runnable_worker));
        let kvm_launcher_slot = Arc::new(StdMutex::new(None));
        Self::with_components(
            cfg,
            cred,
            feature_enabled,
            None,
            initial_caps,
            None,
            None,
            false,
            has_runnable_worker,
            has_external_worker_flag,
            kvm_launcher_slot,
            launcher,
            opener,
            false,
            prepare_timeout,
            offer_timeout,
            disconnect_grace,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn with_components(
        cfg: EdgeConfig,
        cred: Arc<Mutex<ControlledNodeCredential>>,
        feature_enabled: bool,
        override_exe: Option<PathBuf>,
        initial_caps: Vec<String>,
        installed_version: Option<String>,
        artifact_sha256: Option<String>,
        installable: bool,
        has_runnable_worker: bool,
        has_external_worker: Arc<AtomicBool>,
        kvm_launcher: Arc<StdMutex<Option<Arc<crate::kvm::webrtc_worker::KvmWorkerLauncher>>>>,
        launcher: Arc<dyn WorkerLauncher>,
        local_panel_opener: LocalPanelOpener,
        has_platform_launcher: bool,
        prepare_timeout: Duration,
        offer_timeout: Duration,
        disconnect_grace: Duration,
    ) -> Self {
        let (cap_version_tx, cap_version_rx) = watch::channel(0u64);
        let (fence_clear_tx, fence_clear_rx) = watch::channel(0u64);
        let initial_paused = load_access_paused(&cfg.state_dir);
        let initial_local_pw = load_persisted_local_password_state(&cfg.state_dir);
        let initial_control_state = ControlPlaneState {
            local_password: LocalPasswordCoordinatorState {
                persisted: initial_local_pw,
                ..Default::default()
            },
            ..Default::default()
        };
        let initial_telemetry = (installed_version.clone(), artifact_sha256);
        let bridge = Self {
            inner: Arc::new(BridgeInner {
                cfg,
                cred,
                feature_enabled,
                override_exe,
                platform_capabilities: StdMutex::new(initial_caps.clone()),
                capabilities: StdMutex::new(initial_caps),
                has_external_worker,
                kvm_launcher,
                installed_version: Mutex::new(installed_version),
                worker_telemetry: StdMutex::new(initial_telemetry),
                installable: StdMutex::new(installable),
                has_runnable_worker: AtomicBool::new(has_runnable_worker),
                launcher,
                has_platform_launcher,
                core: Mutex::new(RemoteDesktopWorkerCore::new(
                    prepare_timeout,
                    offer_timeout,
                    disconnect_grace,
                )),
                worker_handle: Mutex::new(None),
                worker_nonce: Mutex::new(None),
                start_lock: Mutex::new(()),
                conn_gen_seq: AtomicU64::new(0),
                last_prepare_worker_gen: AtomicU64::new(0),
                dirty_recycle_candidate_gen: AtomicU64::new(0),
                auth_epoch: AtomicU64::new(0),
                shutting_down: AtomicBool::new(false),
                upgrade_grace_timeout: Duration::from_millis(250),
                upgrade_force_timeout: Duration::from_millis(1500),
                initial_negotiation_budget: StdMutex::new(
                    if prepare_timeout == Duration::from_millis(DEFAULT_PREPARE_READY_TIMEOUT_MS)
                        && offer_timeout == Duration::from_millis(DEFAULT_OFFER_ANSWER_TIMEOUT_MS)
                    {
                        Duration::from_millis(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS)
                    } else {
                        prepare_timeout.saturating_add(offer_timeout)
                    },
                ),
                fence: StdMutex::new(FenceState::default()),
                install_in_flight: AtomicBool::new(false),
                session_queues: StdMutex::new(HashMap::new()),
                control_state: StdMutex::new(initial_control_state),
                cap_version_tx,
                cap_version_rx,
                fence_clear_tx,
                fence_clear_rx,
                access_paused: AtomicBool::new(initial_paused),
                pause_mutation_lock: Mutex::new(()),
                local_panel_opener: StdMutex::new(local_panel_opener),
                local_password_query_timeout_ms: AtomicU64::new(LOCAL_PASSWORD_QUERY_TIMEOUT_MS),
                local_password_auto_timeout_ms: AtomicU64::new(LOCAL_PASSWORD_AUTO_SET_TIMEOUT_MS),
                local_password_retry_delay_ms: AtomicU64::new(AUTO_LOCAL_PASSWORD_RETRY_DELAY_MS),
                local_password_poll_refresh_ms: AtomicU64::new(LOCAL_PASSWORD_POLL_REFRESH_MS),
                refresh_seq: AtomicU64::new(0),
                refresh_apply_lock: StdMutex::new(()),
                #[cfg(test)]
                fail_next_local_password_persists: AtomicU64::new(0),
                #[cfg(test)]
                refresh_hook: StdMutex::new(None),
            }),
        };
        bridge.spawn_watchdog_loop();
        bridge
    }

    fn spawn_watchdog_loop(&self) {
        let inner = Arc::clone(&self.inner);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_millis(200));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticker.tick().await;
                if inner.shutting_down.load(Ordering::Acquire) {
                    break;
                }
                run_watchdog_tick(&inner, Instant::now()).await;
            }
        });
    }

    #[cfg(test)]
    pub async fn set_initial_negotiation_budget_for_test(&self, budget: Duration) {
        *self.inner.initial_negotiation_budget.lock().unwrap() = budget;
        self.inner
            .core
            .lock()
            .await
            .set_initial_negotiation_budget_for_test(budget);
    }

    #[cfg(test)]
    pub fn set_refresh_hook_for_test(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        *self.inner.refresh_hook.lock().unwrap() = Some(hook);
    }

    #[cfg(test)]
    pub fn update_local_password_timings_for_test(
        &self,
        query_timeout_ms: u64,
        auto_timeout_ms: u64,
        retry_delay_ms: u64,
    ) {
        self.inner
            .local_password_query_timeout_ms
            .store(query_timeout_ms.max(1), Ordering::Release);
        self.inner
            .local_password_auto_timeout_ms
            .store(auto_timeout_ms.max(1), Ordering::Release);
        self.inner
            .local_password_retry_delay_ms
            .store(retry_delay_ms.max(1), Ordering::Release);
    }

    #[cfg(test)]
    pub fn set_local_password_poll_refresh_ms_for_test(&self, refresh_ms: u64) {
        self.inner
            .local_password_poll_refresh_ms
            .store(refresh_ms.max(1), Ordering::Release);
    }

    #[cfg(test)]
    pub fn fail_next_local_password_persists_for_test(&self, count: u64) {
        self.inner
            .fail_next_local_password_persists
            .store(count, Ordering::Release);
    }

    #[cfg(test)]
    pub fn try_acquire_commit_fence_sync(&self) -> bool {
        try_acquire_sidecar_commit(&self.inner)
    }

    #[cfg(test)]
    pub fn release_commit_fence(&self) {
        release_sidecar_commit(&self.inner);
    }

    #[cfg(test)]
    pub async fn update_test_capabilities(&self, new_caps: Vec<String>, has_runnable_worker: bool) {
        self.inner
            .has_runnable_worker
            .store(has_runnable_worker, Ordering::Release);
        let mut cur = self.inner.capabilities.lock().unwrap();
        if *cur != new_caps {
            *cur = new_caps;
            let next = *self.inner.cap_version_tx.borrow() + 1;
            let _ = self.inner.cap_version_tx.send(next);
        }
    }

    pub async fn terminate_all_sessions(&self, reason: &str) {
        let _start_guard = self.inner.start_lock.lock().await;
        self.inner.session_queues.lock().unwrap().clear();
        cleanup_worker_generation_and_fail_sessions(&self.inner, None, reason).await;
    }

    pub async fn shutdown(&self) {
        self.inner.shutting_down.store(true, Ordering::Release);
        reset_control_plane_connection(&self.inner, None, "disconnected");
        self.terminate_all_sessions(REMOTE_DESKTOP_TERMINAL_DAEMON_REPLACED)
            .await;
    }

    pub async fn shutdown_for_upgrade_checked(&self) -> Result<(), String> {
        let _start_guard = self.inner.start_lock.lock().await;
        self.inner.session_queues.lock().unwrap().clear();
        let cleaned = cleanup_worker_generation_and_fail_sessions_checked(
            &self.inner,
            None,
            REMOTE_DESKTOP_TERMINAL_DAEMON_REPLACED,
            true,
        )
        .await;
        let pending_left = !self.inner.fence.lock().unwrap().pending_cleanups.is_empty();
        if !cleaned || pending_left {
            return Err("rd_worker_shutdown_timeout".to_string());
        }
        self.inner.shutting_down.store(true, Ordering::Release);
        Ok(())
    }

    pub fn cancel_upgrade_shutdown_impl(&self) {
        if self.inner.shutting_down.swap(false, Ordering::AcqRel) {
            self.spawn_watchdog_loop();
        }
    }

    #[allow(dead_code)]
    pub fn node_authority_context(&self) -> NodeAuthorityContext {
        self.inner.control_state.lock().unwrap().node_context.clone()
    }

    fn handle_node_context(&self, payload: &Value, origin_epoch: u64) {
        let Ok(update) = validate_node_authority_context(payload) else {
            return;
        };
        let mut cs = self.inner.control_state.lock().unwrap();
        if origin_epoch == 0
            || self.inner.shutting_down.load(Ordering::Acquire)
            || self.inner.auth_epoch.load(Ordering::Acquire) != origin_epoch
        {
            return;
        }
        let replaced_context;
        let mut new_current_ctx: Option<(String, u64)> = None;
        match update {
            NodeAuthorityContextUpdate::Unavailable { daemon_generation } => {
                let replaced = !cs.node_context.authoritative_host_id.is_empty()
                    || cs.node_context.daemon_generation != Some(daemon_generation);
                cs.node_context.authoritative_host_id.clear();
                cs.node_context.daemon_generation = Some(daemon_generation);
                if replaced {
                    cs.node_context.generation_replacements =
                        cs.node_context.generation_replacements.saturating_add(1);
                }
                replaced_context = replaced;
            }
            NodeAuthorityContextUpdate::Current {
                host_id,
                daemon_generation,
            } => {
                let replaced = cs.node_context.authoritative_host_id != host_id
                    || cs.node_context.daemon_generation != Some(daemon_generation);
                cs.node_context.authoritative_host_id = host_id.clone();
                cs.node_context.daemon_generation = Some(daemon_generation);
                if replaced {
                    cs.node_context.generation_replacements =
                        cs.node_context.generation_replacements.saturating_add(1);
                }
                replaced_context = replaced;
                new_current_ctx = Some((host_id, daemon_generation));
            }
        }
        if replaced_context {
            let mut cancelled = Vec::new();
            cs.consent.pending.retain(|entry| {
                let keep = match &new_current_ctx {
                    Some((hid, gen)) => {
                        entry.origin_epoch == origin_epoch
                            && entry.host_id == *hid
                            && entry.daemon_generation == *gen
                    }
                    None => false,
                };
                if !keep {
                    cancelled.push((entry.approval_id.clone(), entry.origin_epoch));
                }
                keep
            });
            for (approval_id, ep) in cancelled {
                send_locked_if_epoch_active(
                    &self.inner,
                    &cs,
                    ep,
                    json!({
                        "type": REMOTE_DESKTOP_CONSENT_MSG_CANCEL,
                        "approvalId": approval_id,
                        "reason": "daemon_generation_changed",
                    }),
                );
            }
            let ctx_matches = new_current_ctx.as_ref().is_some_and(|(hid, gen)| {
                cs.local_password.synced_generation == Some(*gen)
                    && cs.local_password.synced_host_id.as_deref() == Some(hid.as_str())
            });
            if !ctx_matches {
                cs.local_password.state = None;
                cs.local_password.last_accepted_state = None;
                cs.local_password.synced_host_id = None;
                cs.local_password.synced_generation = None;
                cs.local_password.last_sync_at_ms = 0;
                cs.local_password.queried_host_id = None;
                cs.local_password.queried_generation = None;
                cs.local_password.active_query = None;
                cs.local_password.query_attempts = 0;
                for w in cs.local_password.query_waiters.drain(..) {
                    let _ = w.tx.send(Err("daemon_generation_changed".to_string()));
                }
                cs.local_password.deferred_auto_init = None;
                cs.local_password.auto_provision_key = None;
                cs.local_password.auto_provision_attempts = 0;
                cs.local_password.auto_provision_inflight_rid = None;
                cs.local_password.pending_sets.clear();
                cs.local_password.pending_clears.clear();
            }
        }
        if let Some((host_id, daemon_gen)) = new_current_ctx {
            let already_synced = cs.local_password.synced_generation == Some(daemon_gen)
                && cs.local_password.synced_host_id.as_deref() == Some(host_id.as_str());
            let already_queried = cs.local_password.queried_generation == Some(daemon_gen)
                && cs.local_password.queried_host_id.as_deref() == Some(host_id.as_str());
            if !host_id.is_empty() && daemon_gen > 0 && !already_synced && !already_queried {
                send_local_password_query_with_timeout_locked(
                    &self.inner,
                    &mut cs,
                    host_id,
                    daemon_gen,
                    origin_epoch,
                );
            }
        }
    }

    fn handle_auto_unlock(
        &self,
        payload: &Value,
        origin_epoch: u64,
        auth_rx: watch::Receiver<bool>,
        out_tx: mpsc::UnboundedSender<Value>,
    ) {
        let Some(cmd) = validate_auto_unlock_command(payload) else {
            return;
        };
        let inner = Arc::clone(&self.inner);
        let auto_unlock_capable = inner.feature_enabled
            && inner
                .capabilities
                .lock()
                .unwrap()
                .iter()
                .any(|c| c == REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY);
        tokio::spawn(async move {
            let (request_id, is_set, secret_opt) = match cmd {
                ControlledNodeAutoUnlockCommand::Set { request_id, secret } => {
                    (request_id, true, Some(secret))
                }
                ControlledNodeAutoUnlockCommand::Clear { request_id } => (request_id, false, None),
            };
            let (ok, configured, error): (bool, bool, Option<&'static str>) = if !auto_unlock_capable
            {
                (
                    false,
                    false,
                    Some(CONTROLLED_NODE_AUTO_UNLOCK_ERROR_UNSUPPORTED),
                )
            } else {
                #[cfg(any(target_os = "macos", target_os = "linux"))]
                {
                    let unlock_dir = inner.cfg.state_dir.join(MACOS_UNLOCK_SECRET_DIR);
                    let res = tokio::task::spawn_blocking(move || {
                        let ok = match secret_opt {
                            Some(mut secret) => {
                                let stored = store_macos_unlock_secret(&unlock_dir, &secret);
                                // Best-effort in-place wipe of secret string bytes before drop.
                                unsafe {
                                    for b in secret.as_bytes_mut() {
                                        std::ptr::write_volatile(b, 0);
                                    }
                                }
                                stored
                            }
                            None => clear_macos_unlock_secret(&unlock_dir),
                        };
                        let configured = if ok {
                            is_set
                        } else {
                            read_macos_unlock_secret(&unlock_dir, false).0
                        };
                        (ok, configured)
                    })
                    .await;
                    match res {
                        Ok((true, configured)) => {
                            if let Some(launcher) = inner.kvm_launcher.lock().unwrap().clone() {
                                launcher.notify_unlock_secret_changed();
                            }
                            (true, configured, None)
                        }
                        Ok((false, configured)) => (
                            false,
                            configured,
                            Some(CONTROLLED_NODE_AUTO_UNLOCK_ERROR_STORE_FAILED),
                        ),
                        Err(_) => (
                            false,
                            false,
                            Some(CONTROLLED_NODE_AUTO_UNLOCK_ERROR_STORE_FAILED),
                        ),
                    }
                }
                #[cfg(target_os = "windows")]
                {
                    let exe_res = verify_worker_executable_for_launch(
                        &inner.cfg.state_dir,
                        inner.feature_enabled,
                        inner.override_exe.as_deref(),
                    );
                    match exe_res {
                        Err(_) => {
                            let _ = secret_opt;
                            (
                                false,
                                false,
                                Some(CONTROLLED_NODE_AUTO_UNLOCK_ERROR_UNSUPPORTED),
                            )
                        }
                        Ok(exe) => {
                            use std::process::Stdio;
                            use tokio::io::AsyncWriteExt;
                            let mode_flag = if is_set {
                                "--set-unlock-secret"
                            } else {
                                "--clear-unlock-secret"
                            };
                            let mut ok = false;
                            if let Ok(mut child) = tokio::process::Command::new(&exe)
                                .arg(mode_flag)
                                .stdin(Stdio::piped())
                                .stdout(Stdio::null())
                                .stderr(Stdio::null())
                                .spawn()
                            {
                                if let Some(mut stdin) = child.stdin.take() {
                                    if let Some(mut secret) = secret_opt {
                                        let _ = stdin.write_all(secret.as_bytes()).await;
                                        unsafe {
                                            for b in secret.as_bytes_mut() {
                                                std::ptr::write_volatile(b, 0);
                                            }
                                        }
                                    }
                                    let _ = stdin.shutdown().await;
                                }
                                if let Ok(status) = child.wait().await {
                                    ok = status.success();
                                }
                            }
                            let configured = if ok {
                                is_set
                            } else {
                                tokio::process::Command::new(&exe)
                                    .arg("--unlock-secret-state")
                                    .stdin(Stdio::null())
                                    .stdout(Stdio::null())
                                    .stderr(Stdio::null())
                                    .status()
                                    .await
                                    .is_ok_and(|s| s.success())
                            };
                            if ok {
                                (true, configured, None)
                            } else {
                                (
                                    false,
                                    configured,
                                    Some(CONTROLLED_NODE_AUTO_UNLOCK_ERROR_STORE_FAILED),
                                )
                            }
                        }
                    }
                }
                #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
                {
                    let _ = (is_set, secret_opt);
                    let _ = (
                        &clear_macos_unlock_secret,
                        &read_macos_unlock_secret,
                        &store_macos_unlock_secret,
                        MACOS_UNLOCK_SECRET_DIR,
                    );
                    (
                        false,
                        false,
                        Some(CONTROLLED_NODE_AUTO_UNLOCK_ERROR_UNSUPPORTED),
                    )
                }
            };
            let mut reply = json!({
                "type": CONTROLLED_NODE_AUTO_UNLOCK_RESULT_MSG,
                "requestId": request_id,
                "ok": ok,
                "configured": configured,
            });
            if let Some(err) = error {
                if let Some(map) = reply.as_object_mut() {
                    map.insert("error".to_string(), json!(err));
                }
            }
            send_to_origin_if_active(&inner, origin_epoch, &auth_rx, &out_tx, reply);
        });
    }

    #[cfg(test)]
    pub async fn set_upgrade_shutdown_timeouts_for_test(
        &mut self,
        grace: Duration,
        force: Duration,
    ) {
        if let Some(inner) = Arc::get_mut(&mut self.inner) {
            inner.upgrade_grace_timeout = grace;
            inner.upgrade_force_timeout = force;
        }
    }

    #[allow(dead_code)]
    pub fn is_paused(&self) -> bool {
        self.inner.access_paused.load(Ordering::Acquire)
    }

    pub async fn set_paused(&self, paused: bool) -> Result<(), String> {
        let _guard = self.inner.pause_mutation_lock.lock().await;
        if paused {
            try_pause_and_stop_all_locked(&self.inner).await?;
            persist_access_paused(&self.inner.cfg.state_dir, true)?;
        } else {
            persist_access_paused(&self.inner.cfg.state_dir, false)?;
            resume_access_locked(&self.inner).await;
        }
        let next = *self.inner.cap_version_tx.borrow() + 1;
        let _ = self.inner.cap_version_tx.send(next);
        Ok(())
    }

    pub async fn stop_all(&self) -> Result<(), String> {
        stop_all_locked(&self.inner).await;
        Ok(())
    }

    pub async fn disconnect(&self, public_id: &str) -> Result<bool, String> {
        let cmd = {
            self.inner
                .core
                .lock()
                .await
                .find_stop_command_for_public_id(public_id)
        };
        let Some(pair) = cmd else {
            return Ok(false);
        };
        stop_sessions_list(&self.inner, vec![pair]).await;
        Ok(true)
    }

    pub async fn status_snapshot(&self) -> LocalRemoteDesktopStatusSnapshot {
        let (connections, traffic) = {
            let core = self.inner.core.lock().await;
            (core.active_connections_snapshot(), core.traffic_snapshot())
        };
        let now = now_epoch_ms();
        let (pending_consents, local_password, deferred_to_resume) = {
            let mut cs = self.inner.control_state.lock().unwrap();
            let pending_consents_collected: Vec<LocalPanelConsentRequest> = cs
                .consent
                .pending
                .iter()
                .filter(|entry| entry.deadline_at > now)
                .map(|entry| LocalPanelConsentRequest {
                    approval_id: entry.approval_id.clone(),
                    requester_label: entry.requester_label.clone(),
                    mode: entry.mode.clone(),
                    created_at: entry.created_at,
                    deadline_at: entry.deadline_at,
                    remaining_ms: entry.deadline_at.saturating_sub(now),
                })
                .collect();
            let busy = !cs.local_password.inflight.is_empty();
            let remote_control_locked = connections.iter().any(|c| c.mode == "control");
            let deferred = if !remote_control_locked {
                take_matching_deferred_auto_init(&self.inner, &mut cs)
            } else {
                None
            };
            let host_id = &cs.node_context.authoritative_host_id;
            let has_stored = !remote_control_locked
                && !host_id.is_empty()
                && has_valid_stored_secret(
                    &cs.local_password.persisted,
                    host_id,
                    cs.local_password
                        .state
                        .as_ref()
                        .and_then(|s| s.generation),
                );
            let local_password = match cs.local_password.state.clone() {
                Some(mut st) => {
                    let expired = st.enabled && is_local_password_expired(&st, now);
                    if expired {
                        st.enabled = false;
                        st.has_stored_password = false;
                    } else {
                        st.has_stored_password = st.enabled && has_stored;
                    }
                    st.busy = busy;
                    st.remote_control_locked = remote_control_locked;
                    Some(st)
                }
                None if busy => Some(LocalPanelPasswordState {
                    busy: true,
                    remote_control_locked,
                    ..Default::default()
                }),
                None => None,
            };
            (pending_consents_collected, local_password, deferred)
        };
        if let Some((host_id, daemon_gen, origin_epoch)) = deferred_to_resume {
            spawn_auto_init_or_verify(&self.inner, host_id, daemon_gen, origin_epoch);
        }
        LocalRemoteDesktopStatusSnapshot {
            paused: self.inner.access_paused.load(Ordering::Acquire),
            connections,
            traffic,
            pending_consents,
            local_password,
        }
    }

    pub fn record_local_ui_poll_impl(&self) {
        let now = now_epoch_ms().max(1);
        let mut cs = self.inner.control_state.lock().unwrap();
        cs.consent.last_local_ui_poll_ms = now;
        let Some(daemon_gen) = cs.node_context.daemon_generation else {
            return;
        };
        let host_id = cs.node_context.authoritative_host_id.clone();
        if host_id.is_empty() || daemon_gen == 0 {
            return;
        }
        let current_epoch = self.inner.auth_epoch.load(Ordering::Acquire);
        let refresh_ms = self
            .inner
            .local_password_poll_refresh_ms
            .load(Ordering::Acquire);
        let already_synced = cs.local_password.synced_generation == Some(daemon_gen)
            && cs.local_password.synced_host_id.as_deref() == Some(host_id.as_str())
            && now.saturating_sub(cs.local_password.last_sync_at_ms) < refresh_ms;
        let query_inflight = cs.local_password.active_query.as_ref().is_some_and(|(h, g, ep, _)| {
            h == &host_id && *g == daemon_gen && *ep == current_epoch
        });
        if already_synced || query_inflight {
            return;
        }
        send_local_password_query_with_timeout_locked(
            &self.inner,
            &mut cs,
            host_id,
            daemon_gen,
            current_epoch,
        );
    }

    pub async fn respond_local_consent_impl(
        &self,
        approval_id: &str,
        decision: &str,
    ) -> Result<bool, String> {
        if !is_valid_rd_id(approval_id) {
            return Err("invalid_approval_id".to_string());
        }
        if !is_valid_consent_decision(decision) {
            return Err("invalid_decision".to_string());
        }
        let now = now_epoch_ms();
        let mut cs = self.inner.control_state.lock().unwrap();
        let Some(pos) = cs
            .consent
            .pending
            .iter()
            .position(|item| item.approval_id == approval_id)
        else {
            return Ok(false);
        };
        let entry = cs.consent.pending.remove(pos);
        if self.inner.access_paused.load(Ordering::Acquire) {
            send_locked_if_epoch_active(
                &self.inner,
                &cs,
                entry.origin_epoch,
                json!({
                    "type": REMOTE_DESKTOP_CONSENT_MSG_CANCEL,
                    "approvalId": entry.approval_id,
                    "reason": "daemon_generation_changed",
                }),
            );
            return Err("access_paused".to_string());
        }
        if now >= entry.deadline_at {
            send_locked_if_epoch_active(
                &self.inner,
                &cs,
                entry.origin_epoch,
                json!({
                    "type": REMOTE_DESKTOP_CONSENT_MSG_CANCEL,
                    "approvalId": entry.approval_id,
                    "reason": "timeout",
                }),
            );
            return Err("consent_expired".to_string());
        }
        if cs.node_context.authoritative_host_id != entry.host_id
            || cs.node_context.daemon_generation != Some(entry.daemon_generation)
        {
            send_locked_if_epoch_active(
                &self.inner,
                &cs,
                entry.origin_epoch,
                json!({
                    "type": REMOTE_DESKTOP_CONSENT_MSG_CANCEL,
                    "approvalId": entry.approval_id,
                    "reason": "daemon_generation_changed",
                }),
            );
            return Err("daemon_generation_changed".to_string());
        }
        if !send_locked_if_epoch_active(
            &self.inner,
            &cs,
            entry.origin_epoch,
            json!({
                "type": REMOTE_DESKTOP_CONSENT_MSG_RESULT,
                "approvalId": entry.approval_id,
                "decision": decision,
                "daemonGeneration": entry.daemon_generation,
            }),
        ) {
            return Err("offline".to_string());
        }
        Ok(true)
    }

    pub async fn set_local_password_impl(
        &self,
        password: String,
        policy: String,
    ) -> Result<LocalPanelPasswordState, String> {
        validate_local_password_secret(&password).map_err(|e| e.to_string())?;
        if !is_valid_local_password_policy(&policy) {
            return Err("invalid_policy".to_string());
        }
        let request_id = format!("lpw-{}", Uuid::new_v4());
        let (tx, rx) = tokio::sync::oneshot::channel();
        {
            let core = self.inner.core.lock().await;
            if core
                .active_connections_snapshot()
                .iter()
                .any(|c| c.mode == "control")
            {
                return Err("remote_control_locked".to_string());
            }
            let mut cs = self.inner.control_state.lock().unwrap();
            if self.inner.shutting_down.load(Ordering::Acquire) {
                drop(password);
                return Err("offline".to_string());
            }
            let current_epoch = self.inner.auth_epoch.load(Ordering::Acquire);
            let Some(ref b) = cs.outbound else {
                drop(password);
                return Err("not_ready".to_string());
            };
            if b.epoch != current_epoch || !*b.auth_rx.borrow() {
                drop(password);
                return Err("offline".to_string());
            }
            let host_id = cs.node_context.authoritative_host_id.clone();
            let Some(daemon_gen) = cs
                .node_context
                .daemon_generation
                .filter(|&g| g > 0 && !host_id.is_empty())
            else {
                drop(password);
                return Err("not_ready".to_string());
            };
            let origin_epoch = b.epoch;
            let sent = b
                .tx
                .send(json!({
                    "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_SET,
                    "requestId": request_id,
                    "hostId": host_id,
                    "daemonGeneration": daemon_gen,
                    "password": password,
                    "policy": policy,
                }))
                .is_ok();
            if !sent {
                drop(password);
                return Err("offline".to_string());
            }
            cs.local_password
                .pending_sets
                .insert(request_id.clone(), (host_id, password));
            cs.local_password.inflight.insert(
                request_id.clone(),
                LocalPasswordWaiter { origin_epoch, tx },
            );
        }
        self.await_local_password_reply(&request_id, rx).await
    }

    pub async fn clear_local_password_impl(&self) -> Result<LocalPanelPasswordState, String> {
        let request_id = format!("lpw-{}", Uuid::new_v4());
        let (tx, rx) = tokio::sync::oneshot::channel();
        {
            let core = self.inner.core.lock().await;
            if core
                .active_connections_snapshot()
                .iter()
                .any(|c| c.mode == "control")
            {
                return Err("remote_control_locked".to_string());
            }
            let mut cs = self.inner.control_state.lock().unwrap();
            if self.inner.shutting_down.load(Ordering::Acquire) {
                return Err("offline".to_string());
            }
            let current_epoch = self.inner.auth_epoch.load(Ordering::Acquire);
            let Some(ref b) = cs.outbound else {
                return Err("not_ready".to_string());
            };
            if b.epoch != current_epoch || !*b.auth_rx.borrow() {
                return Err("offline".to_string());
            }
            let host_id = cs.node_context.authoritative_host_id.clone();
            let Some(daemon_gen) = cs
                .node_context
                .daemon_generation
                .filter(|&g| g > 0 && !host_id.is_empty())
            else {
                return Err("not_ready".to_string());
            };
            let origin_epoch = b.epoch;
            if b.tx
                .send(json!({
                    "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_CLEAR,
                    "requestId": request_id,
                    "hostId": host_id,
                    "daemonGeneration": daemon_gen,
                }))
                .is_err()
            {
                return Err("offline".to_string());
            }
            cs.local_password
                .pending_clears
                .insert(request_id.clone(), host_id);
            cs.local_password.inflight.insert(
                request_id.clone(),
                LocalPasswordWaiter { origin_epoch, tx },
            );
        }
        self.await_local_password_reply(&request_id, rx).await
    }

    async fn reveal_local_password_checked_impl(
        &self,
        expected: Option<LocalPasswordQueryResult>,
    ) -> Result<(String, Option<u64>), String> {
        let core = self.inner.core.lock().await;
        if core
            .active_connections_snapshot()
            .iter()
            .any(|c| c.mode == "control")
        {
            return Err("remote_control_locked".to_string());
        }
        let cs = self.inner.control_state.lock().unwrap();
        let host_id = cs.node_context.authoritative_host_id.as_str();
        if host_id.is_empty() {
            return Err("not_found".to_string());
        }
        if let Some(ref exp) = expected {
            if exp.host_id != host_id
                || cs.node_context.daemon_generation != Some(exp.daemon_generation)
                || cs.local_password.synced_host_id.as_deref() != Some(exp.host_id.as_str())
                || cs.local_password.synced_generation != Some(exp.daemon_generation)
            {
                return Err("not_found".to_string());
            }
        }
        let Some(ref live) = cs.local_password.state else {
            return Err("not_found".to_string());
        };
        if let Some(ref exp) = expected {
            if live.generation != exp.generation {
                return Err("not_found".to_string());
            }
        }
        if !live.enabled
            || is_local_password_expired(live, now_epoch_ms())
            || !has_valid_stored_secret(&cs.local_password.persisted, host_id, live.generation)
        {
            return Err("not_found".to_string());
        }
        let Some(entry) = cs.local_password.persisted.hosts.get(host_id) else {
            return Err("not_found".to_string());
        };
        let Some(ref secret) = entry.secret else {
            return Err("not_found".to_string());
        };
        Ok((secret.clone(), entry.generation))
    }

    pub async fn reveal_local_password_impl(&self) -> Result<(String, Option<u64>), String> {
        self.reveal_local_password_checked_impl(None).await
    }

    pub async fn reveal_local_password_live_impl(&self) -> Result<(String, Option<u64>), String> {
        {
            let core = self.inner.core.lock().await;
            if core
                .active_connections_snapshot()
                .iter()
                .any(|c| c.mode == "control")
            {
                return Err("remote_control_locked".to_string());
            }
        }
        let request_id = format!("lpq-{}", Uuid::new_v4());
        let (rx, query_timeout_ms) = {
            let mut cs = self.inner.control_state.lock().unwrap();
            if self.inner.shutting_down.load(Ordering::Acquire) {
                return Err("offline".to_string());
            }
            let current_epoch = self.inner.auth_epoch.load(Ordering::Acquire);
            let Some(ref b) = cs.outbound else {
                return Err("not_ready".to_string());
            };
            if b.epoch != current_epoch || !*b.auth_rx.borrow() {
                return Err("offline".to_string());
            }
            let host_id = cs.node_context.authoritative_host_id.clone();
            let Some(daemon_gen) = cs
                .node_context
                .daemon_generation
                .filter(|&g| g > 0 && !host_id.is_empty())
            else {
                return Err("not_ready".to_string());
            };
            if b.tx
                .send(json!({
                    "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY,
                    "daemonGeneration": daemon_gen,
                    "requestId": request_id,
                }))
                .is_err()
            {
                return Err("offline".to_string());
            }
            cs.local_password
                .query_waiters
                .retain(|w| !w.tx.is_closed());
            let (tx, rx) = tokio::sync::oneshot::channel();
            cs.local_password
                .query_waiters
                .push(LocalPasswordQueryWaiter {
                    request_id: request_id.clone(),
                    origin_epoch: current_epoch,
                    host_id,
                    daemon_generation: daemon_gen,
                    tx,
                });
            (
                rx,
                self.inner
                    .local_password_query_timeout_ms
                    .load(Ordering::Acquire),
            )
        };
        let wait_res = tokio::time::timeout(Duration::from_millis(query_timeout_ms), rx).await;
        if !matches!(wait_res, Ok(Ok(_))) {
            let mut cs = self.inner.control_state.lock().unwrap();
            cs.local_password
                .query_waiters
                .retain(|w| w.request_id != request_id);
        }
        match wait_res {
            Ok(Ok(Ok(verified))) => self.reveal_local_password_checked_impl(Some(verified)).await,
            Ok(Ok(Err(err))) => Err(err),
            Ok(Err(_)) => Err("offline".to_string()),
            Err(_) => Err("timeout".to_string()),
        }
    }

    async fn await_local_password_reply(
        &self,
        request_id: &str,
        rx: tokio::sync::oneshot::Receiver<Result<ValidatedLocalPasswordState, String>>,
    ) -> Result<LocalPanelPasswordState, String> {
        match tokio::time::timeout(Duration::from_millis(LOCAL_PASSWORD_RPC_TIMEOUT_MS), rx).await {
            Ok(Ok(Ok(reply))) => {
                if reply.ok {
                    let core = self.inner.core.lock().await;
                    let remote_control_locked = core
                        .active_connections_snapshot()
                        .iter()
                        .any(|c| c.mode == "control");
                    let has_stored_password = {
                        let cs = self.inner.control_state.lock().unwrap();
                        let host_id = cs.node_context.authoritative_host_id.as_str();
                        reply.enabled
                            && !remote_control_locked
                            && !host_id.is_empty()
                            && has_valid_stored_secret(
                                &cs.local_password.persisted,
                                host_id,
                                reply.generation,
                            )
                    };
                    Ok(LocalPanelPasswordState {
                        enabled: reply.enabled,
                        policy: reply.policy,
                        expires_at: reply.expires_at,
                        generation: reply.generation,
                        claimed: reply.claimed,
                        last_error: None,
                        busy: false,
                        has_stored_password,
                        remote_control_locked,
                    })
                } else {
                    Err(sanitize_known_local_password_error(
                        reply.error.as_deref().unwrap_or("local_password_failed"),
                    )
                    .to_string())
                }
            }
            Ok(Ok(Err(err))) => Err(sanitize_known_local_password_error(&err).to_string()),
            Ok(Err(_)) => {
                let mut cs = self.inner.control_state.lock().unwrap();
                cs.local_password.inflight.remove(request_id);
                cs.local_password.pending_sets.remove(request_id);
                cs.local_password.pending_clears.remove(request_id);
                Err("disconnected".to_string())
            }
            Err(_) => {
                let mut cs = self.inner.control_state.lock().unwrap();
                cs.local_password.inflight.remove(request_id);
                cs.local_password.pending_sets.remove(request_id);
                cs.local_password.pending_clears.remove(request_id);
                Err("timeout".to_string())
            }
        }
    }

    #[cfg(test)]
    pub fn set_local_panel_opener_for_test(&self, opener: LocalPanelOpener) {
        *self.inner.local_panel_opener.lock().unwrap() = opener;
    }

    fn handle_consent_request(
        &self,
        payload: &Value,
        origin_epoch: u64,
        auth_rx: &watch::Receiver<bool>,
        out_tx: &mpsc::UnboundedSender<Value>,
    ) {
        let maybe_approval_id = payload
            .get("approvalId")
            .and_then(|v| v.as_str())
            .filter(|s| is_valid_rd_id(s))
            .map(str::to_string);

        let req = {
            let mut cs = self.inner.control_state.lock().unwrap();
            if !is_outbound_matching_origin(&self.inner, &cs, origin_epoch, auth_rx, out_tx) {
                return;
            }
            if !self.inner.feature_enabled || self.inner.access_paused.load(Ordering::Acquire) {
                if let Some(approval_id) = maybe_approval_id {
                    let _ = out_tx.send(json!({
                        "type": REMOTE_DESKTOP_CONSENT_MSG_CANCEL,
                        "approvalId": approval_id,
                        "reason": "local_ui_failed",
                    }));
                }
                return;
            }
            let req = match validate_consent_request(payload) {
                Ok(req) => req,
                Err(err) => {
                    if let Some(approval_id) = maybe_approval_id {
                        let reason = if err == "consent_mode" {
                            "mode_mismatch"
                        } else {
                            "local_ui_failed"
                        };
                        let _ = out_tx.send(json!({
                            "type": REMOTE_DESKTOP_CONSENT_MSG_CANCEL,
                            "approvalId": approval_id,
                            "reason": reason,
                        }));
                    }
                    return;
                }
            };
            if cs.node_context.daemon_generation != Some(req.daemon_generation) {
                let _ = out_tx.send(json!({
                    "type": REMOTE_DESKTOP_CONSENT_MSG_CANCEL,
                    "approvalId": req.approval_id,
                    "reason": "daemon_generation_changed",
                }));
                return;
            }
            if cs.node_context.authoritative_host_id.is_empty()
                || cs.node_context.authoritative_host_id != req.host_id
            {
                let _ = out_tx.send(json!({
                    "type": REMOTE_DESKTOP_CONSENT_MSG_CANCEL,
                    "approvalId": req.approval_id,
                    "reason": "host_mismatch",
                }));
                return;
            }
            if req.deadline_at <= now_epoch_ms() {
                let _ = out_tx.send(json!({
                    "type": REMOTE_DESKTOP_CONSENT_MSG_CANCEL,
                    "approvalId": req.approval_id,
                    "reason": "timeout",
                }));
                return;
            }
            if cs
                .consent
                .pending
                .iter()
                .any(|item| item.approval_id == req.approval_id && item.origin_epoch == origin_epoch)
            {
                return;
            }
            cs.consent.pending.push(PendingConsentEntry {
                approval_id: req.approval_id.clone(),
                host_id: req.host_id.clone(),
                mode: req.mode.clone(),
                requester_label: req.requester_label.clone(),
                created_at: req.created_at,
                deadline_at: req.deadline_at,
                daemon_generation: req.daemon_generation,
                origin_epoch,
            });
            req
        };

        let inner = Arc::clone(&self.inner);
        let approval_id = req.approval_id;
        let deadline_at = req.deadline_at;
        let opener = { inner.local_panel_opener.lock().unwrap().clone() };
        tokio::spawn(async move {
            let state_dir = inner.cfg.state_dir.clone();
            let remaining_ms = deadline_at.saturating_sub(now_epoch_ms());
            let deadline_sleep = tokio::time::sleep(Duration::from_millis(remaining_ms));
            tokio::pin!(deadline_sleep);
            let opener_fut = opener(&state_dir);
            tokio::pin!(opener_fut);

            tokio::select! {
                _ = &mut deadline_sleep => {
                    finalize_consent_cancellation(&inner, &approval_id, origin_epoch, "timeout");
                }
                open_res = &mut opener_fut => {
                    if now_epoch_ms() >= deadline_at {
                        finalize_consent_cancellation(&inner, &approval_id, origin_epoch, "timeout");
                        return;
                    }
                    let interactive_gui = matches!(
                        open_res,
                        Ok(
                            LocalPanelWindowReason::OpenedNative
                                | LocalPanelWindowReason::OpenedAppMode
                                | LocalPanelWindowReason::OpenedDefaultBrowser
                                | LocalPanelWindowReason::FocusedExisting
                                | LocalPanelWindowReason::KeptExisting
                                | LocalPanelWindowReason::LaunchInProgress
                        )
                    );
                    if !interactive_gui && !has_recent_local_ui_poll(&inner) {
                        finalize_consent_cancellation(
                            &inner,
                            &approval_id,
                            origin_epoch,
                            "non_interactive_session",
                        );
                        return;
                    }
                    deadline_sleep.await;
                    finalize_consent_cancellation(&inner, &approval_id, origin_epoch, "timeout");
                }
            }
        });
    }

    fn handle_consent_cancel(&self, payload: &Value, origin_epoch: u64) {
        let Ok(cancel) = validate_consent_cancel(payload) else {
            return;
        };
        let mut cs = self.inner.control_state.lock().unwrap();
        if origin_epoch == 0
            || self.inner.shutting_down.load(Ordering::Acquire)
            || self.inner.auth_epoch.load(Ordering::Acquire) != origin_epoch
        {
            return;
        }
        cs.consent
            .pending
            .retain(|entry| entry.approval_id != cancel.approval_id);
    }

    fn handle_local_password_state(&self, payload: &Value, origin_epoch: u64) {
        let Ok(parsed) = validate_local_password_state(payload) else {
            return;
        };
        let mut cs = self.inner.control_state.lock().unwrap();
        if origin_epoch == 0
            || self.inner.shutting_down.load(Ordering::Acquire)
            || self.inner.auth_epoch.load(Ordering::Acquire) != origin_epoch
        {
            return;
        }
        if cs.node_context.daemon_generation != Some(parsed.daemon_generation) {
            return;
        }
        if cs.node_context.authoritative_host_id.is_empty() {
            return;
        }
        if let Some(ref hid) = parsed.host_id {
            if hid != &cs.node_context.authoritative_host_id {
                return;
            }
        } else if parsed.request_id.is_none() || parsed.ok {
            return;
        }
        let mut persist_waiter_error: Option<String> = None;
        let mut retry_ctx: Option<(String, u64, bool)> = None;
        let mut schedule_auto_action: Option<(String, u64)> = None;
        let mut defer_sync_mark = false;
        let mut is_stale_state = false;
        let ctx_host_id = cs.node_context.authoritative_host_id.clone();

        if parsed.ok {
            is_stale_state = is_stale_local_password_state(
                cs.local_password.last_accepted_state.as_ref(),
                origin_epoch,
                &ctx_host_id,
                parsed.daemon_generation,
                &parsed,
            );
            if !is_stale_state {
                cs.local_password.active_query = None;
                cs.local_password.query_attempts = 0;
            }
            let pending_set = parsed
                .request_id
                .as_deref()
                .and_then(|rid| cs.local_password.pending_sets.remove(rid));
            let pending_clear = parsed
                .request_id
                .as_deref()
                .and_then(|rid| cs.local_password.pending_clears.remove(rid));
            let is_auto = parsed
                .request_id
                .as_deref()
                .is_some_and(|rid| cs.local_password.auto_provision_inflight_rid.as_deref() == Some(rid));
            if is_auto {
                cs.local_password.auto_provision_inflight_rid = None;
            }
            let target_host_id = pending_set
                .as_ref()
                .map(|(h, _)| h.clone())
                .or_else(|| pending_clear.clone())
                .or_else(|| parsed.host_id.clone())
                .unwrap_or_else(|| ctx_host_id.clone());
            let was_live_enabled = cs
                .local_password
                .state
                .as_ref()
                .is_some_and(|s| s.enabled);

            if is_stale_state {
                persist_waiter_error = Some("not_found".to_string());
            } else if !target_host_id.is_empty() {
                if parsed.enabled {
                    if let Some((set_host, secret)) = pending_set.filter(|(h, _)| *h == target_host_id) {
                        let mut next_file = cs.local_password.persisted.clone();
                        next_file.hosts.insert(
                            set_host,
                            PersistedHostLocalPasswordState {
                                cleared_by_user: false,
                                secret: Some(secret.clone()),
                                policy: parsed.policy.clone(),
                                generation: parsed.generation,
                                pending_auto_secret: None,
                                pending_auto_request_id: None,
                                pending_auto_expected_generation: None,
                            },
                        );
                        if persist_local_password_state_for_bridge(&self.inner, &next_file).is_ok() {
                            cs.local_password.persisted = next_file;
                        } else if is_auto {
                            // Preserve the already-persisted pending_auto_secret across transient
                            // promotion disk errors so the same candidate recovers in-process.
                            defer_sync_mark = true;
                            let prev_entry = cs
                                .local_password
                                .persisted
                                .hosts
                                .get(&target_host_id)
                                .cloned()
                                .unwrap_or_default();
                            cs.local_password.persisted.hosts.insert(
                                target_host_id.clone(),
                                PersistedHostLocalPasswordState {
                                    cleared_by_user: false,
                                    secret: None,
                                    policy: None,
                                    generation: parsed.generation,
                                    pending_auto_secret: prev_entry
                                        .pending_auto_secret
                                        .or(Some(secret)),
                                    pending_auto_request_id: prev_entry
                                        .pending_auto_request_id
                                        .or_else(|| parsed.request_id.clone()),
                                    pending_auto_expected_generation: Some(1),
                                },
                            );
                            persist_waiter_error = Some("local_password_failed".to_string());
                            if cs.local_password.auto_provision_attempts
                                < MAX_AUTO_LOCAL_PASSWORD_ATTEMPTS
                                && !ctx_host_id.is_empty()
                                && parsed.daemon_generation > 0
                            {
                                retry_ctx = Some((
                                    ctx_host_id.clone(),
                                    parsed.daemon_generation,
                                    false,
                                ));
                            }
                        } else {
                            // Never promise local recovery unless disk persistence succeeded.
                            if let Some(entry) = cs.local_password.persisted.hosts.get_mut(&target_host_id) {
                                entry.cleared_by_user = false;
                                entry.secret = None;
                                entry.policy = None;
                                entry.generation = parsed.generation;
                                entry.pending_auto_secret = None;
                                entry.pending_auto_request_id = None;
                                entry.pending_auto_expected_generation = None;
                            }
                            persist_waiter_error = Some("local_password_failed".to_string());
                        }
                    } else if let Some(existing) = cs.local_password.persisted.hosts.get(&target_host_id).cloned() {
                        let keep_unconfirmed_pending_auto = !existing.cleared_by_user
                            && existing.secret.is_none()
                            && existing.pending_auto_secret.is_some()
                            && parsed.generation == Some(1)
                            && parsed.policy.as_deref() == Some("permanent");
                        if keep_unconfirmed_pending_auto {
                            if !ctx_host_id.is_empty()
                                && ctx_host_id == target_host_id
                                && parsed.daemon_generation > 0
                                && cs.local_password.pending_sets.is_empty()
                                && cs.local_password.pending_clears.is_empty()
                                && cs.local_password.inflight.is_empty()
                                && cs.local_password.auto_provision_inflight_rid.is_none()
                            {
                                defer_sync_mark = true;
                                schedule_auto_action = Some((target_host_id.clone(), parsed.daemon_generation));
                            }
                        } else if !has_valid_stored_secret(
                            &cs.local_password.persisted,
                            &target_host_id,
                            parsed.generation,
                        ) {
                            if existing.secret.is_some()
                                || existing.pending_auto_secret.is_some()
                                || existing.generation != parsed.generation
                            {
                                let mut next_file = cs.local_password.persisted.clone();
                                next_file.hosts.insert(
                                    target_host_id.clone(),
                                    PersistedHostLocalPasswordState {
                                        cleared_by_user: existing.cleared_by_user,
                                        secret: None,
                                        policy: None,
                                        generation: parsed.generation,
                                        pending_auto_secret: None,
                                        pending_auto_request_id: None,
                                        pending_auto_expected_generation: None,
                                    },
                                );
                                let _ = persist_local_password_state(&self.inner.cfg.state_dir, &next_file);
                                // Always drop stale in-memory secret on generation mismatch even if disk write fails.
                                cs.local_password.persisted.hosts.insert(
                                    target_host_id.clone(),
                                    PersistedHostLocalPasswordState {
                                        cleared_by_user: existing.cleared_by_user,
                                        secret: None,
                                        policy: None,
                                        generation: parsed.generation,
                                        pending_auto_secret: None,
                                        pending_auto_request_id: None,
                                        pending_auto_expected_generation: None,
                                    },
                                );
                            }
                        } else if existing.cleared_by_user || existing.policy != parsed.policy {
                            let mut next_file = cs.local_password.persisted.clone();
                            if let Some(mut updated) = next_file.hosts.get(&target_host_id).cloned() {
                                updated.cleared_by_user = false;
                                updated.policy = parsed.policy.clone();
                                updated.pending_auto_secret = None;
                                updated.pending_auto_request_id = None;
                                updated.pending_auto_expected_generation = None;
                                next_file.hosts.insert(target_host_id.clone(), updated);
                                if persist_local_password_state(&self.inner.cfg.state_dir, &next_file).is_ok() {
                                    cs.local_password.persisted = next_file;
                                }
                            }
                        }
                    }
                } else if pending_clear.as_deref() == Some(target_host_id.as_str()) {
                    let mut next_file = cs.local_password.persisted.clone();
                    next_file.hosts.insert(
                        target_host_id.clone(),
                        PersistedHostLocalPasswordState {
                            cleared_by_user: true,
                            secret: None,
                            policy: None,
                            generation: parsed.generation,
                            pending_auto_secret: None,
                            pending_auto_request_id: None,
                            pending_auto_expected_generation: None,
                        },
                    );
                    if persist_local_password_state(&self.inner.cfg.state_dir, &next_file).is_ok() {
                        cs.local_password.persisted = next_file;
                    } else {
                        // Drop in-memory plaintext immediately, and reject HTTP clear instead of claiming durable clear.
                        cs.local_password.persisted.hosts.insert(
                            target_host_id.clone(),
                            PersistedHostLocalPasswordState {
                                cleared_by_user: true,
                                secret: None,
                                policy: None,
                                generation: parsed.generation,
                                pending_auto_secret: None,
                                pending_auto_request_id: None,
                                pending_auto_expected_generation: None,
                            },
                        );
                        persist_waiter_error = Some("local_password_failed".to_string());
                    }
                } else {
                    let existing = cs
                        .local_password
                        .persisted
                        .hosts
                        .get(&target_host_id)
                        .cloned()
                        .unwrap_or_default();
                    let had_stored = existing.secret.is_some();
                    let server_had_prior_config = parsed.generation.is_some_and(|g| g > 0);
                    if had_stored || was_live_enabled || server_had_prior_config {
                        let next_cleared = existing.cleared_by_user || had_stored || was_live_enabled;
                        let changed = existing.secret.is_some()
                            || existing.pending_auto_secret.is_some()
                            || existing.cleared_by_user != next_cleared
                            || existing.generation != parsed.generation;
                        if changed {
                            let cleared_entry = PersistedHostLocalPasswordState {
                                cleared_by_user: next_cleared,
                                secret: None,
                                policy: None,
                                generation: parsed.generation,
                                pending_auto_secret: None,
                                pending_auto_request_id: None,
                                pending_auto_expected_generation: None,
                            };
                            let mut next_file = cs.local_password.persisted.clone();
                            next_file.hosts.insert(target_host_id.clone(), cleared_entry.clone());
                            let _ = persist_local_password_state(&self.inner.cfg.state_dir, &next_file);
                            cs.local_password.persisted.hosts.insert(target_host_id.clone(), cleared_entry);
                        }
                    } else if parsed.request_id.is_none()
                        && parsed.generation == Some(0)
                        && !existing.cleared_by_user
                        && cs.local_password.pending_sets.is_empty()
                        && cs.local_password.pending_clears.is_empty()
                        && cs.local_password.inflight.is_empty()
                        && cs.local_password.auto_provision_inflight_rid.is_none()
                        && !ctx_host_id.is_empty()
                        && ctx_host_id == target_host_id
                        && parsed.daemon_generation > 0
                    {
                        schedule_auto_action = Some((target_host_id.clone(), parsed.daemon_generation));
                    }
                }
            }

            if !is_stale_state {
                let has_stored_password = parsed.enabled
                    && !target_host_id.is_empty()
                    && has_valid_stored_secret(
                        &cs.local_password.persisted,
                        &target_host_id,
                        parsed.generation,
                    );
                cs.local_password.state = Some(LocalPanelPasswordState {
                    enabled: parsed.enabled,
                    policy: parsed.policy.clone(),
                    expires_at: parsed.expires_at,
                    generation: parsed.generation,
                    claimed: parsed.claimed,
                    last_error: persist_waiter_error.clone(),
                    busy: false,
                    has_stored_password,
                    remote_control_locked: false,
                });
                record_accepted_password_state(
                    &mut cs.local_password,
                    origin_epoch,
                    &ctx_host_id,
                    &parsed,
                );
                if !defer_sync_mark {
                    if !ctx_host_id.is_empty() {
                        cs.local_password.synced_host_id = Some(ctx_host_id.clone());
                        cs.local_password.queried_host_id = Some(ctx_host_id.clone());
                    }
                    cs.local_password.synced_generation = Some(parsed.daemon_generation);
                    cs.local_password.queried_generation = Some(parsed.daemon_generation);
                    cs.local_password.last_sync_at_ms = now_epoch_ms().max(1);
                } else {
                    cs.local_password.synced_host_id = None;
                    cs.local_password.synced_generation = None;
                    cs.local_password.queried_host_id = None;
                    cs.local_password.queried_generation = None;
                    cs.local_password.active_query = None;
                    cs.local_password.last_sync_at_ms = 0;
                }
            }
        } else {
            let pending_set_host = parsed
                .request_id
                .as_deref()
                .and_then(|rid| cs.local_password.pending_sets.remove(rid).map(|(h, _)| h));
            let pending_clear_host = parsed
                .request_id
                .as_deref()
                .and_then(|rid| cs.local_password.pending_clears.remove(rid));
            let was_auto = parsed.request_id.as_deref().is_some_and(|rid| {
                cs.local_password.auto_provision_inflight_rid.as_deref() == Some(rid)
            });
            if was_auto {
                cs.local_password.auto_provision_inflight_rid = None;
                let target_host_id = pending_set_host
                    .or(pending_clear_host)
                    .or_else(|| parsed.host_id.clone())
                    .unwrap_or_else(|| ctx_host_id.clone());
                let err_code = parsed.error.as_deref().unwrap_or("local_password_failed");
                if err_code == "already_configured"
                    || err_code == "host_mismatch"
                    || err_code == "enterprise_external_share_forbidden"
                {
                    if !target_host_id.is_empty() {
                        let existing_cleared = cs
                            .local_password
                            .persisted
                            .hosts
                            .get(&target_host_id)
                            .is_some_and(|e| e.cleared_by_user);
                        let mut next_file = cs.local_password.persisted.clone();
                        next_file.hosts.insert(
                            target_host_id.clone(),
                            PersistedHostLocalPasswordState {
                                cleared_by_user: existing_cleared || !parsed.enabled,
                                secret: None,
                                policy: None,
                                generation: parsed.generation,
                                pending_auto_secret: None,
                                pending_auto_request_id: None,
                                pending_auto_expected_generation: None,
                            },
                        );
                        let _ = persist_local_password_state(&self.inner.cfg.state_dir, &next_file);
                        cs.local_password.persisted = next_file;
                    }
                    if err_code == "already_configured" {
                        cs.local_password.state = Some(LocalPanelPasswordState {
                            enabled: parsed.enabled,
                            policy: parsed.policy.clone(),
                            expires_at: parsed.expires_at,
                            generation: parsed.generation,
                            claimed: parsed.claimed,
                            last_error: None,
                            busy: false,
                            has_stored_password: false,
                            remote_control_locked: false,
                        });
                        if !ctx_host_id.is_empty() {
                            cs.local_password.synced_host_id = Some(ctx_host_id.clone());
                            cs.local_password.queried_host_id = Some(ctx_host_id.clone());
                        }
                        cs.local_password.synced_generation = Some(parsed.daemon_generation);
                        cs.local_password.queried_generation = Some(parsed.daemon_generation);
                        cs.local_password.active_query = None;
                        cs.local_password.query_attempts = 0;
                        cs.local_password.last_sync_at_ms = now_epoch_ms().max(1);
                        record_accepted_password_state(
                            &mut cs.local_password,
                            origin_epoch,
                            &ctx_host_id,
                            &parsed,
                        );
                    }
                } else if cs.local_password.auto_provision_attempts < MAX_AUTO_LOCAL_PASSWORD_ATTEMPTS
                    && !ctx_host_id.is_empty()
                    && parsed.daemon_generation > 0
                {
                    // Transient error (e.g. unavailable/timeout): keep pending record for recovery
                    // and schedule a bounded query retry.
                    cs.local_password.queried_host_id = None;
                    cs.local_password.queried_generation = None;
                    cs.local_password.active_query = None;
                    retry_ctx = Some((ctx_host_id.clone(), parsed.daemon_generation, false));
                }
            }
            if parsed.request_id.is_none() {
                cs.local_password.active_query = None;
                cs.local_password.queried_host_id = None;
                cs.local_password.queried_generation = None;
                if retry_ctx.is_none()
                    && cs.local_password.auto_provision_inflight_rid.is_none()
                    && cs.local_password.inflight.is_empty()
                    && cs.local_password.pending_sets.is_empty()
                    && cs.local_password.pending_clears.is_empty()
                    && !ctx_host_id.is_empty()
                    && parsed.daemon_generation > 0
                    && cs.local_password.query_attempts < MAX_AUTO_LOCAL_PASSWORD_ATTEMPTS
                {
                    cs.local_password.query_attempts =
                        cs.local_password.query_attempts.saturating_add(1);
                    retry_ctx = Some((ctx_host_id.clone(), parsed.daemon_generation, true));
                }
                let safe_err = parsed
                    .error
                    .as_deref()
                    .map(|e| sanitize_known_local_password_error(e).to_string());
                if let Some(ref mut st) = cs.local_password.state {
                    st.last_error = safe_err;
                } else {
                    cs.local_password.state = Some(LocalPanelPasswordState {
                        enabled: parsed.enabled,
                        policy: parsed.policy.clone(),
                        expires_at: parsed.expires_at,
                        generation: parsed.generation,
                        claimed: parsed.claimed,
                        last_error: safe_err,
                        busy: false,
                        has_stored_password: false,
                        remote_control_locked: false,
                    });
                }
            }
        }
        let query_waiter_result = parsed.request_id.as_ref().map(|_| {
            if !parsed.ok {
                Err(parsed
                    .error
                    .as_deref()
                    .map(|e| sanitize_known_local_password_error(e).to_string())
                    .unwrap_or_else(|| "local_password_failed".to_string()))
            } else if is_stale_state {
                Err("not_found".to_string())
            } else {
                Ok(LocalPasswordQueryResult {
                    host_id: ctx_host_id.clone(),
                    daemon_generation: parsed.daemon_generation,
                    generation: parsed.generation,
                })
            }
        });
        let mut ready_query_waiters = Vec::new();
        if let (Some(rid), Some(_)) = (parsed.request_id.as_ref(), query_waiter_result.as_ref()) {
            let mut remaining = Vec::new();
            for w in cs.local_password.query_waiters.drain(..) {
                if w.request_id == *rid
                    && w.origin_epoch == origin_epoch
                    && w.host_id == ctx_host_id
                    && w.daemon_generation == parsed.daemon_generation
                    && parsed
                        .host_id
                        .as_deref()
                        .is_none_or(|h| h == w.host_id)
                {
                    ready_query_waiters.push(w);
                } else {
                    remaining.push(w);
                }
            }
            cs.local_password.query_waiters = remaining;
        }
        if let Some(ref rid) = parsed.request_id {
            if cs
                .local_password
                .inflight
                .get(rid)
                .is_some_and(|w| w.origin_epoch == origin_epoch)
            {
                if let Some(waiter) = cs.local_password.inflight.remove(rid) {
                    if let Some(err) = persist_waiter_error {
                        let _ = waiter.tx.send(Err(err));
                    } else {
                        let _ = waiter.tx.send(Ok(parsed));
                    }
                }
            }
        }
        drop(cs);
        if let Some(res) = query_waiter_result {
            for w in ready_query_waiters {
                let _ = w.tx.send(res.clone());
            }
        }
        if let Some((auto_host, auto_gen)) = schedule_auto_action {
            spawn_auto_init_or_verify(&self.inner, auto_host, auto_gen, origin_epoch);
        }
        if let Some((retry_host, retry_gen, is_query_retry)) = retry_ctx {
            let inner = Arc::clone(&self.inner);
            let delay_ms = inner.local_password_retry_delay_ms.load(Ordering::Acquire);
            if tokio::runtime::Handle::try_current().is_ok() {
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    let mut cs = inner.control_state.lock().unwrap();
                    let within_budget = if is_query_retry {
                        cs.local_password.query_attempts <= MAX_AUTO_LOCAL_PASSWORD_ATTEMPTS
                    } else {
                        cs.local_password.auto_provision_attempts < MAX_AUTO_LOCAL_PASSWORD_ATTEMPTS
                    };
        if !within_budget
            || origin_epoch == 0
            || inner.shutting_down.load(Ordering::Acquire)
            || inner.auth_epoch.load(Ordering::Acquire) != origin_epoch
            || cs.node_context.authoritative_host_id != retry_host
            || cs.node_context.daemon_generation != Some(retry_gen)
            || cs.local_password.auto_provision_inflight_rid.is_some()
            || !cs.local_password.inflight.is_empty()
            || !cs.local_password.pending_sets.is_empty()
            || !cs.local_password.pending_clears.is_empty()
        {
            return;
        }
        cs.local_password.synced_host_id = None;
        cs.local_password.synced_generation = None;
        send_local_password_query_with_timeout_locked(
                        &inner,
                        &mut cs,
                        retry_host,
                        retry_gen,
                        origin_epoch,
                    );
                });
            }
        }
    }
}

fn is_outbound_matching_origin(
    inner: &BridgeInner,
    cs: &ControlPlaneState,
    origin_epoch: u64,
    auth_rx: &watch::Receiver<bool>,
    out_tx: &mpsc::UnboundedSender<Value>,
) -> bool {
    origin_epoch != 0
        && !inner.shutting_down.load(Ordering::Acquire)
        && inner.auth_epoch.load(Ordering::Acquire) == origin_epoch
        && *auth_rx.borrow()
        && matches!(
            cs.outbound.as_ref(),
            Some(b)
                if b.epoch == origin_epoch
                    && b.tx.same_channel(out_tx)
                    && b.auth_rx.same_channel(auth_rx)
        )
}

fn send_locked_current_outbound(inner: &BridgeInner, cs: &ControlPlaneState, msg: Value) -> bool {
    if inner.shutting_down.load(Ordering::Acquire) {
        return false;
    }
    let current_epoch = inner.auth_epoch.load(Ordering::Acquire);
    if let Some(ref b) = cs.outbound {
        if b.epoch == current_epoch && *b.auth_rx.borrow() {
            return b.tx.send(msg).is_ok();
        }
    }
    false
}

fn send_locked_if_epoch_active(
    inner: &BridgeInner,
    cs: &ControlPlaneState,
    expected_epoch: u64,
    msg: Value,
) -> bool {
    if expected_epoch == 0 || inner.shutting_down.load(Ordering::Acquire) {
        return false;
    }
    if let Some(ref b) = cs.outbound {
        if b.epoch == expected_epoch
            && inner.auth_epoch.load(Ordering::Acquire) == expected_epoch
            && *b.auth_rx.borrow()
        {
            return b.tx.send(msg).is_ok();
        }
    }
    false
}

fn finalize_consent_cancellation(
    inner: &BridgeInner,
    approval_id: &str,
    origin_epoch: u64,
    reason: &str,
) {
    let mut cs = inner.control_state.lock().unwrap();
    let Some(pos) = cs
        .consent
        .pending
        .iter()
        .position(|entry| entry.approval_id == approval_id && entry.origin_epoch == origin_epoch)
    else {
        return;
    };
    let entry = cs.consent.pending.remove(pos);
    send_locked_if_epoch_active(
        inner,
        &cs,
        entry.origin_epoch,
        json!({
            "type": REMOTE_DESKTOP_CONSENT_MSG_CANCEL,
            "approvalId": entry.approval_id,
            "reason": reason,
        }),
    );
}

fn has_recent_local_ui_poll(inner: &BridgeInner) -> bool {
    let last_poll_ms = inner.control_state.lock().unwrap().consent.last_local_ui_poll_ms;
    if last_poll_ms == 0 {
        return false;
    }
    now_epoch_ms().saturating_sub(last_poll_ms) <= LOCAL_UI_ACTIVE_POLL_GRACE_MS
}

fn pause_control_state_and_dismiss_consents(inner: &BridgeInner) {
    let mut cs = inner.control_state.lock().unwrap();
    inner.access_paused.store(true, Ordering::SeqCst);
    let drained: Vec<PendingConsentEntry> = cs.consent.pending.drain(..).collect();
    for entry in drained {
        send_locked_if_epoch_active(
            inner,
            &cs,
            entry.origin_epoch,
            json!({
                "type": REMOTE_DESKTOP_CONSENT_MSG_CANCEL,
                "approvalId": entry.approval_id,
                "reason": "daemon_generation_changed",
            }),
        );
    }
}

fn reset_control_plane_connection(
    inner: &BridgeInner,
    new_outbound: Option<(mpsc::UnboundedSender<Value>, watch::Receiver<bool>)>,
    disconnect_reason: &str,
) {
    let (waiters, query_waiters): (Vec<LocalPasswordWaiter>, Vec<LocalPasswordQueryWaiter>) = {
        let mut cs = inner.control_state.lock().unwrap();
        let next_epoch = inner.auth_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        cs.outbound = new_outbound.map(|(tx, auth_rx)| OutboundBinding {
            epoch: next_epoch,
            tx,
            auth_rx,
        });
        cs.node_context.authoritative_host_id.clear();
        cs.node_context.daemon_generation = None;
        cs.consent.pending.clear();
        cs.local_password.state = None;
        cs.local_password.last_accepted_state = None;
        cs.local_password.synced_host_id = None;
        cs.local_password.synced_generation = None;
        cs.local_password.last_sync_at_ms = 0;
        cs.local_password.queried_host_id = None;
        cs.local_password.queried_generation = None;
        cs.local_password.active_query = None;
        cs.local_password.query_attempts = 0;
        let query_waiters: Vec<LocalPasswordQueryWaiter> =
            cs.local_password.query_waiters.drain(..).collect();
        cs.local_password.deferred_auto_init = None;
        cs.local_password.auto_provision_key = None;
        cs.local_password.auto_provision_attempts = 0;
        cs.local_password.auto_provision_inflight_rid = None;
        cs.local_password.pending_sets.clear();
        cs.local_password.pending_clears.clear();
        (
            cs.local_password.inflight.drain().map(|(_, w)| w).collect(),
            query_waiters,
        )
    };
    for w in waiters {
        let _ = w.tx.send(Err(disconnect_reason.to_string()));
    }
    for w in query_waiters {
        let _ = w.tx.send(Err(disconnect_reason.to_string()));
    }
}

fn is_local_password_expired(st: &LocalPanelPasswordState, now_ms: u64) -> bool {
    st.expires_at.is_some_and(|exp| exp <= now_ms)
}

fn persist_local_password_state_for_bridge(
    inner: &BridgeInner,
    state: &PersistedLocalPasswordState,
) -> Result<(), String> {
    #[cfg(test)]
    {
        let mut prev = inner.fail_next_local_password_persists.load(Ordering::Acquire);
        while prev > 0 {
            match inner.fail_next_local_password_persists.compare_exchange(
                prev,
                prev - 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return Err("injected_persist_failure".to_string()),
                Err(cur) => prev = cur,
            }
        }
    }
    persist_local_password_state(&inner.cfg.state_dir, state)
}

fn take_matching_deferred_auto_init(
    inner: &BridgeInner,
    cs: &mut ControlPlaneState,
) -> Option<(String, u64, u64)> {
    let candidate = cs.local_password.deferred_auto_init.take()?;
    let current_epoch = inner.auth_epoch.load(Ordering::Acquire);
    if !inner.shutting_down.load(Ordering::Acquire)
        && candidate.2 != 0
        && candidate.2 == current_epoch
        && !candidate.0.is_empty()
        && candidate.1 > 0
        && cs.node_context.authoritative_host_id == candidate.0
        && cs.node_context.daemon_generation == Some(candidate.1)
    {
        Some(candidate)
    } else {
        None
    }
}

fn schedule_deferred_auto_init_if_unlocked(
    inner: &Arc<BridgeInner>,
    core: &RemoteDesktopWorkerCore,
) {
    if core
        .active_connections_snapshot()
        .iter()
        .any(|c| c.mode == "control")
    {
        return;
    }
    let deferred = {
        let mut cs = inner.control_state.lock().unwrap();
        take_matching_deferred_auto_init(inner, &mut cs)
    };
    if let Some((host_id, daemon_gen, origin_epoch)) = deferred {
        spawn_auto_init_or_verify(inner, host_id, daemon_gen, origin_epoch);
    }
}

fn send_local_password_query_with_timeout_locked(
    inner: &Arc<BridgeInner>,
    cs: &mut ControlPlaneState,
    host_id: String,
    daemon_gen: u64,
    origin_epoch: u64,
) {
    let sent = origin_epoch != 0
        && !inner.shutting_down.load(Ordering::Acquire)
        && inner.auth_epoch.load(Ordering::Acquire) == origin_epoch
        && cs.outbound.as_ref().is_some_and(|b| {
            b.epoch == origin_epoch
                && *b.auth_rx.borrow()
                && b.tx
                    .send(json!({
                        "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY,
                        "daemonGeneration": daemon_gen,
                    }))
                    .is_ok()
        });
    if !sent {
        return;
    }
    cs.local_password.query_seq = cs.local_password.query_seq.saturating_add(1);
    let qseq = cs.local_password.query_seq;
    cs.local_password.queried_host_id = Some(host_id.clone());
    cs.local_password.queried_generation = Some(daemon_gen);
    cs.local_password.active_query = Some((host_id.clone(), daemon_gen, origin_epoch, qseq));

    if tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    let inner_ref = Arc::clone(inner);
    let timeout_ms = inner.local_password_query_timeout_ms.load(Ordering::Acquire);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(timeout_ms)).await;
        let mut cs = inner_ref.control_state.lock().unwrap();
        let synced = cs.local_password.synced_host_id.as_deref() == Some(host_id.as_str())
            && cs.local_password.synced_generation == Some(daemon_gen);
        let still_matching = origin_epoch != 0
            && !inner_ref.shutting_down.load(Ordering::Acquire)
            && inner_ref.auth_epoch.load(Ordering::Acquire) == origin_epoch
            && cs.node_context.authoritative_host_id == host_id
            && cs.node_context.daemon_generation == Some(daemon_gen)
            && cs.local_password.active_query.as_ref()
                == Some(&(host_id.clone(), daemon_gen, origin_epoch, qseq));
        if !still_matching {
            return;
        }
        cs.local_password.active_query = None;
        cs.local_password.queried_host_id = None;
        cs.local_password.queried_generation = None;
        if synced
            || cs.local_password.auto_provision_inflight_rid.is_some()
            || !cs.local_password.inflight.is_empty()
            || !cs.local_password.pending_sets.is_empty()
            || !cs.local_password.pending_clears.is_empty()
            || cs.local_password.query_attempts >= MAX_AUTO_LOCAL_PASSWORD_ATTEMPTS
        {
            return;
        }
        cs.local_password.query_attempts = cs.local_password.query_attempts.saturating_add(1);
        send_local_password_query_with_timeout_locked(
            &inner_ref,
            &mut cs,
            host_id,
            daemon_gen,
            origin_epoch,
        );
    });
}

fn spawn_auto_set_timeout_task(
    inner: &Arc<BridgeInner>,
    target_host_id: String,
    daemon_gen: u64,
    origin_epoch: u64,
    rid: String,
) {
    if tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    let inner_ref = Arc::clone(inner);
    let timeout_ms = inner.local_password_auto_timeout_ms.load(Ordering::Acquire);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(timeout_ms)).await;
        let mut cs = inner_ref.control_state.lock().unwrap();
        let still_matching = origin_epoch != 0
            && !inner_ref.shutting_down.load(Ordering::Acquire)
            && inner_ref.auth_epoch.load(Ordering::Acquire) == origin_epoch
            && cs.node_context.authoritative_host_id == target_host_id
            && cs.node_context.daemon_generation == Some(daemon_gen)
            && cs.local_password.auto_provision_inflight_rid.as_deref() == Some(rid.as_str());
        if !still_matching {
            return;
        }
        cs.local_password.auto_provision_inflight_rid = None;
        cs.local_password.pending_sets.remove(&rid);
        cs.local_password.synced_host_id = None;
        cs.local_password.synced_generation = None;
        cs.local_password.active_query = None;
        cs.local_password.queried_host_id = None;
        cs.local_password.queried_generation = None;
        if cs.local_password.auto_provision_attempts >= MAX_AUTO_LOCAL_PASSWORD_ATTEMPTS
            || !cs.local_password.inflight.is_empty()
            || !cs.local_password.pending_sets.is_empty()
            || !cs.local_password.pending_clears.is_empty()
        {
            return;
        }
        send_local_password_query_with_timeout_locked(
            &inner_ref,
            &mut cs,
            target_host_id,
            daemon_gen,
            origin_epoch,
        );
    });
}

fn spawn_auto_init_or_verify(
    inner: &Arc<BridgeInner>,
    target_host_id: String,
    daemon_gen: u64,
    origin_epoch: u64,
) {
    if tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    let inner_ref = Arc::clone(inner);
    tokio::spawn(async move {
        let core = inner_ref.core.lock().await;
        let remote_control_locked = core
            .active_connections_snapshot()
            .iter()
            .any(|c| c.mode == "control");
        let mut cs = inner_ref.control_state.lock().unwrap();
        if origin_epoch == 0
            || inner_ref.shutting_down.load(Ordering::Acquire)
            || inner_ref.auth_epoch.load(Ordering::Acquire) != origin_epoch
            || cs.node_context.authoritative_host_id != target_host_id
            || cs.node_context.daemon_generation != Some(daemon_gen)
            || !cs.local_password.inflight.is_empty()
            || !cs.local_password.pending_sets.is_empty()
            || !cs.local_password.pending_clears.is_empty()
            || cs.local_password.auto_provision_inflight_rid.is_some()
        {
            return;
        }
        if remote_control_locked {
            cs.local_password.deferred_auto_init =
                Some((target_host_id, daemon_gen, origin_epoch));
            return;
        }
        cs.local_password.deferred_auto_init = None;
        let Some(ref live) = cs.local_password.state else {
            return;
        };
        let existing = cs
            .local_password
            .persisted
            .hosts
            .get(&target_host_id)
            .cloned()
            .unwrap_or_default();
        if existing.cleared_by_user {
            return;
        }
        let is_confirm_pending = live.enabled
            && live.generation == Some(1)
            && live.policy.as_deref() == Some("permanent")
            && existing.secret.is_none()
            && existing.pending_auto_secret.is_some();
        let is_fresh_init = !live.enabled && live.generation == Some(0);
        if !is_confirm_pending && !is_fresh_init {
            return;
        }
        if cs.local_password.auto_provision_key.as_ref()
            != Some(&(target_host_id.clone(), daemon_gen))
        {
            cs.local_password.auto_provision_key = Some((target_host_id.clone(), daemon_gen));
            cs.local_password.auto_provision_attempts = 0;
        }
        if cs.local_password.auto_provision_attempts >= MAX_AUTO_LOCAL_PASSWORD_ATTEMPTS {
            return;
        }
        let auto_rid = format!("lpw-auto-{}", Uuid::new_v4());
        let pw = if is_confirm_pending {
            existing.pending_auto_secret.unwrap()
        } else {
            let candidate = existing
                .pending_auto_secret
                .filter(|p| {
                    existing.generation == Some(0) && validate_local_password_secret(p).is_ok()
                })
                .unwrap_or_else(generate_default_local_password);
            let mut next_file = cs.local_password.persisted.clone();
            next_file.hosts.insert(
                target_host_id.clone(),
                PersistedHostLocalPasswordState {
                    cleared_by_user: false,
                    secret: None,
                    policy: None,
                    generation: Some(0),
                    pending_auto_secret: Some(candidate.clone()),
                    pending_auto_request_id: Some(auto_rid.clone()),
                    pending_auto_expected_generation: Some(1),
                },
            );
            if persist_local_password_state_for_bridge(&inner_ref, &next_file).is_err() {
                if let Some(ref mut st) = cs.local_password.state {
                    st.last_error = Some("local_password_failed".to_string());
                }
                return;
            }
            cs.local_password.persisted = next_file;
            candidate
        };
        let sent = cs.outbound.as_ref().is_some_and(|b| {
            b.epoch == origin_epoch
                && *b.auth_rx.borrow()
                && b.tx
                    .send(json!({
                        "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_SET,
                        "requestId": auto_rid,
                        "hostId": target_host_id,
                        "daemonGeneration": daemon_gen,
                        "password": pw,
                        "policy": "permanent",
                        "createIfUnconfigured": true,
                    }))
                    .is_ok()
        });
        if sent {
            cs.local_password
                .pending_sets
                .insert(auto_rid.clone(), (target_host_id.clone(), pw));
            cs.local_password.auto_provision_inflight_rid = Some(auto_rid.clone());
            cs.local_password.auto_provision_attempts =
                cs.local_password.auto_provision_attempts.saturating_add(1);
            spawn_auto_set_timeout_task(&inner_ref, target_host_id, daemon_gen, origin_epoch, auto_rid);
        }
    });
}

fn has_valid_stored_secret(
    persisted: &PersistedLocalPasswordState,
    host_id: &str,
    state_generation: Option<u64>,
) -> bool {
    let Some(entry) = persisted.hosts.get(host_id) else {
        return false;
    };
    let Some(ref secret) = entry.secret else {
        return false;
    };
    if validate_legacy_or_current_local_password_secret(secret).is_err() {
        return false;
    }
    matches!(
        (entry.generation, state_generation),
        (Some(a), Some(b)) if a == b && a > 0
    )
}

fn generate_default_local_password() -> String {
    const UPPER: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ";
    const LOWER: &[u8] = b"abcdefghijkmnopqrstuvwxyz";
    const DIGITS: &[u8] = b"23456789";
    const ALL: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
    let mut rng = rand::thread_rng();
    for _ in 0..32 {
        let mut buf = Vec::with_capacity(12);
        buf.push(UPPER[rng.gen_range(0..UPPER.len())]);
        buf.push(LOWER[rng.gen_range(0..LOWER.len())]);
        buf.push(DIGITS[rng.gen_range(0..DIGITS.len())]);
        while buf.len() < 12 {
            buf.push(ALL[rng.gen_range(0..ALL.len())]);
        }
        for i in (1..buf.len()).rev() {
            let j = rng.gen_range(0..=i);
            buf.swap(i, j);
        }
        let mut distinct = HashSet::new();
        for &b in &buf {
            distinct.insert(b);
        }
        if distinct.len() >= 8 {
            return String::from_utf8(buf).expect("ascii alphanumeric");
        }
    }
    // Guaranteed random fallback without a fixed literal: sample unique chars from shuffled pools.
    let mut buf = Vec::with_capacity(12);
    buf.push(UPPER[rng.gen_range(0..UPPER.len())]);
    buf.push(LOWER[rng.gen_range(0..LOWER.len())]);
    buf.push(DIGITS[rng.gen_range(0..DIGITS.len())]);
    let mut remaining: Vec<u8> = ALL
        .iter()
        .copied()
        .filter(|b| !buf.contains(b))
        .collect();
    for i in (1..remaining.len()).rev() {
        let j = rng.gen_range(0..=i);
        remaining.swap(i, j);
    }
    buf.extend(remaining.into_iter().take(12 - buf.len()));
    for i in (1..buf.len()).rev() {
        let j = rng.gen_range(0..=i);
        buf.swap(i, j);
    }
    String::from_utf8(buf).expect("ascii alphanumeric")
}

fn load_persisted_local_password_state(state_dir: &Path) -> PersistedLocalPasswordState {
    let path = state_dir.join(LOCAL_PASSWORD_STATE_FILE);
    let meta = match std::fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(_) => {
            return PersistedLocalPasswordState {
                version: 1,
                ..Default::default()
            };
        }
    };
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 64 * 1024 {
        return PersistedLocalPasswordState {
            version: 1,
            ..Default::default()
        };
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if (meta.permissions().mode() & 0o077) != 0 {
            return PersistedLocalPasswordState {
                version: 1,
                ..Default::default()
            };
        }
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return PersistedLocalPasswordState {
            version: 1,
            ..Default::default()
        };
    };
    let Ok(mut parsed) = serde_json::from_slice::<PersistedLocalPasswordState>(&bytes) else {
        return PersistedLocalPasswordState {
            version: 1,
            ..Default::default()
        };
    };
    if parsed.version != 1 {
        return PersistedLocalPasswordState {
            version: 1,
            ..Default::default()
        };
    }
    for entry in parsed.hosts.values_mut() {
        if entry
            .secret
            .as_deref()
            .is_some_and(|s| validate_legacy_or_current_local_password_secret(s).is_err())
        {
            entry.secret = None;
            entry.policy = None;
            entry.generation = None;
        }
        if entry
            .pending_auto_secret
            .as_deref()
            .is_some_and(|s| validate_legacy_or_current_local_password_secret(s).is_err())
        {
            entry.pending_auto_secret = None;
            entry.pending_auto_request_id = None;
            entry.pending_auto_expected_generation = None;
        }
        if entry
            .policy
            .as_deref()
            .is_some_and(|p| !is_valid_local_password_policy(p))
        {
            entry.policy = None;
        }
    }
    parsed
}

fn persist_local_password_state(
    state_dir: &Path,
    state: &PersistedLocalPasswordState,
) -> Result<(), String> {
    use std::io::Write;
    std::fs::create_dir_all(state_dir)
        .map_err(|e| format!("local_password_state_mkdir_failed: {e}"))?;
    let path = state_dir.join(LOCAL_PASSWORD_STATE_FILE);
    let mut rand_suffix = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut rand_suffix);
    let temp = state_dir.join(format!(
        "{LOCAL_PASSWORD_STATE_FILE}.tmp-{}-{}",
        std::process::id(),
        hex::encode(rand_suffix)
    ));
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        opts.mode(0o600);
        opts.custom_flags(libc::O_NOFOLLOW);
        let write_res = (|| -> Result<(), String> {
            let mut file = opts
                .open(&temp)
                .map_err(|e| format!("local_password_state_open_failed: {e}"))?;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))
                .map_err(|e| format!("local_password_state_chmod_failed: {e}"))?;
            let payload = serde_json::to_vec(state)
                .map_err(|e| format!("local_password_state_serialize_failed: {e}"))?;
            file.write_all(&payload)
                .map_err(|e| format!("local_password_state_write_failed: {e}"))?;
            file.sync_all()
                .map_err(|e| format!("local_password_state_sync_failed: {e}"))?;
            drop(file);
            std::fs::rename(&temp, &path)
                .map_err(|e| format!("local_password_state_rename_failed: {e}"))?;
            Ok(())
        })();
        if write_res.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        write_res
    }
    #[cfg(windows)]
    {
        let write_res = (|| -> Result<(), String> {
            let mut file =
                crate::remote_desktop::windows_session::create_restricted_temp_file(&temp)?;
            let payload = serde_json::to_vec(state)
                .map_err(|e| format!("local_password_state_serialize_failed: {e}"))?;
            file.write_all(&payload)
                .map_err(|e| format!("local_password_state_write_failed: {e}"))?;
            file.sync_all()
                .map_err(|e| format!("local_password_state_sync_failed: {e}"))?;
            drop(file);
            std::fs::rename(&temp, &path)
                .map_err(|e| format!("local_password_state_rename_failed: {e}"))?;
            Ok(())
        })();
        if write_res.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        write_res
    }
    #[cfg(not(any(unix, windows)))]
    {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        let write_res = (|| -> Result<(), String> {
            let mut file = opts
                .open(&temp)
                .map_err(|e| format!("local_password_state_open_failed: {e}"))?;
            let payload = serde_json::to_vec(state)
                .map_err(|e| format!("local_password_state_serialize_failed: {e}"))?;
            file.write_all(&payload)
                .map_err(|e| format!("local_password_state_write_failed: {e}"))?;
            file.sync_all()
                .map_err(|e| format!("local_password_state_sync_failed: {e}"))?;
            drop(file);
            std::fs::rename(&temp, &path)
                .map_err(|e| format!("local_password_state_rename_failed: {e}"))?;
            Ok(())
        })();
        if write_res.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        write_res
    }
}

fn load_access_paused(state_dir: &Path) -> bool {
    let path = state_dir.join(REMOTE_DESKTOP_ACCESS_STATE_FILE);
    let meta = match std::fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 64 * 1024 {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if (meta.permissions().mode() & 0o077) != 0 {
            return true;
        }
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return true;
    };
    let Ok(val) = serde_json::from_slice::<Value>(&bytes) else {
        return true;
    };
    if val.get("version").and_then(|v| v.as_u64()) != Some(1) {
        return true;
    }
    val.get("paused").and_then(|v| v.as_bool()).unwrap_or(true)
}

fn persist_access_paused(state_dir: &Path, paused: bool) -> Result<(), String> {
    use std::io::Write;
    std::fs::create_dir_all(state_dir)
        .map_err(|e| format!("access_state_mkdir_failed: {e}"))?;
    let path = state_dir.join(REMOTE_DESKTOP_ACCESS_STATE_FILE);
    let mut rand_suffix = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut rand_suffix);
    let temp = state_dir.join(format!(
        "{REMOTE_DESKTOP_ACCESS_STATE_FILE}.tmp-{}-{}",
        std::process::id(),
        hex::encode(rand_suffix)
    ));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let write_res = (|| -> Result<(), String> {
        let mut file = opts
            .open(&temp)
            .map_err(|e| format!("access_state_open_failed: {e}"))?;
        let payload = serde_json::to_vec(&json!({ "version": 1, "paused": paused }))
            .map_err(|e| format!("access_state_serialize_failed: {e}"))?;
        file.write_all(&payload)
            .map_err(|e| format!("access_state_write_failed: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("access_state_sync_failed: {e}"))?;
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600))
                .map_err(|e| format!("access_state_chmod_failed: {e}"))?;
        }
        std::fs::rename(&temp, &path)
            .map_err(|e| format!("access_state_rename_failed: {e}"))?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    write_res
}

fn stop_commands_in_core_locked(
    inner: &Arc<BridgeInner>,
    core: &mut RemoteDesktopWorkerCore,
    handle_opt: &Option<WorkerSessionHandle>,
    commands: Vec<(String, Value)>,
) {
    let now = Instant::now();
    for (sid, stop_cmd) in commands {
        let conn_gen = handle_opt
            .as_ref()
            .map(|h| h.connection_generation)
            .unwrap_or(0);
        let worker_pid = handle_opt.as_ref().and_then(|h| h.worker_pid);
        match (
            handle_opt.as_ref(),
            core.track_command(&stop_cmd, conn_gen, worker_pid, now),
        ) {
            (Some(handle), Ok(outbound_cmd)) => {
                if handle.send(outbound_cmd).is_err() {
                    if let Some(term) = core.force_remove_session(&sid) {
                        send_current_outbound(inner, term);
                    }
                }
            }
            _ => {
                if let Some(term) = core.force_remove_session(&sid) {
                    send_current_outbound(inner, term);
                }
            }
        }
    }
    sync_fence_active_sessions(inner, core);
    schedule_deferred_auto_init_if_unlocked(inner, core);
}

async fn try_pause_and_stop_all_locked(inner: &Arc<BridgeInner>) -> Result<(), String> {
    // Consistent short-lock order: worker_handle -> core -> control_state.
    let wh = inner.worker_handle.lock().await;
    let handle_opt = wh.as_ref().filter(|h| !h.is_closed()).cloned();
    let mut core = inner.core.lock().await;
    if core
        .active_connections_snapshot()
        .iter()
        .any(|c| c.mode == "control")
    {
        return Err("remote_control_locked".to_string());
    }
    pause_control_state_and_dismiss_consents(inner);
    inner.access_paused.store(true, Ordering::SeqCst);
    let commands = core.all_stop_commands();
    stop_commands_in_core_locked(inner, &mut core, &handle_opt, commands);
    if let Some(ref handle) = handle_opt {
        let _ = handle.send(json!({
            "type": REMOTE_DESKTOP_LOCAL_ACCESS_STATE_MSG,
            "paused": true,
        }));
    }
    Ok(())
}

#[allow(dead_code)]
async fn pause_and_stop_all_locked(inner: &Arc<BridgeInner>) {
    // Consistent short-lock order: worker_handle -> core.
    let wh = inner.worker_handle.lock().await;
    let handle_opt = wh.as_ref().filter(|h| !h.is_closed()).cloned();
    let mut core = inner.core.lock().await;
    inner.access_paused.store(true, Ordering::SeqCst);
    let commands = core.all_stop_commands();
    stop_commands_in_core_locked(inner, &mut core, &handle_opt, commands);
    if let Some(ref handle) = handle_opt {
        let _ = handle.send(json!({
            "type": REMOTE_DESKTOP_LOCAL_ACCESS_STATE_MSG,
            "paused": true,
        }));
    }
}

async fn resume_access_locked(inner: &Arc<BridgeInner>) {
    // Consistent short-lock order: worker_handle -> core.
    let wh = inner.worker_handle.lock().await;
    let handle_opt = wh.as_ref().filter(|h| !h.is_closed()).cloned();
    let _core = inner.core.lock().await;
    {
        let _cs = inner.control_state.lock().unwrap();
        inner.access_paused.store(false, Ordering::SeqCst);
    }
    if let Some(ref handle) = handle_opt {
        let _ = handle.send(json!({
            "type": REMOTE_DESKTOP_LOCAL_ACCESS_STATE_MSG,
            "paused": false,
        }));
    }
}

async fn stop_all_locked(inner: &Arc<BridgeInner>) {
    let handle_opt = {
        let guard = inner.worker_handle.lock().await;
        guard.as_ref().filter(|h| !h.is_closed()).cloned()
    };
    let mut core = inner.core.lock().await;
    let commands = core.all_stop_commands();
    stop_commands_in_core_locked(inner, &mut core, &handle_opt, commands);
}

async fn stop_sessions_list(inner: &Arc<BridgeInner>, commands: Vec<(String, Value)>) {
    if commands.is_empty() {
        return;
    }
    let handle_opt = {
        let guard = inner.worker_handle.lock().await;
        guard.as_ref().filter(|h| !h.is_closed()).cloned()
    };
    let mut core = inner.core.lock().await;
    stop_commands_in_core_locked(inner, &mut core, &handle_opt, commands);
}

fn is_origin_active(
    inner: &BridgeInner,
    origin_epoch: u64,
    origin_auth_rx: &watch::Receiver<bool>,
) -> bool {
    !inner.shutting_down.load(Ordering::Acquire)
        && origin_epoch != 0
        && inner.auth_epoch.load(Ordering::Acquire) == origin_epoch
        && *origin_auth_rx.borrow()
}

fn send_to_origin_if_active(
    inner: &BridgeInner,
    origin_epoch: u64,
    origin_auth_rx: &watch::Receiver<bool>,
    origin_tx: &mpsc::UnboundedSender<Value>,
    msg: Value,
) {
    if is_origin_active(inner, origin_epoch, origin_auth_rx) {
        let _ = origin_tx.send(msg);
    }
}

fn send_current_outbound(inner: &BridgeInner, msg: Value) {
    let cs = inner.control_state.lock().unwrap();
    send_locked_current_outbound(inner, &cs, msg);
}

fn notify_fence_if_idle(inner: &BridgeInner, state: &FenceState) {
    if state.is_completely_idle() && !inner.install_in_flight.load(Ordering::Acquire) {
        let next = *inner.fence_clear_tx.borrow() + 1;
        let _ = inner.fence_clear_tx.send(next);
    }
}

fn try_enter_prepare(inner: &BridgeInner, session_id: &str) -> bool {
    let mut state = inner.fence.lock().unwrap();
    if state.sidecar_commit_active || state.node_upgrade_commit_active {
        return false;
    }
    *state
        .prepare_counts
        .entry(session_id.to_string())
        .or_insert(0) += 1;
    true
}

fn clear_dirty_recycle_candidate(inner: &BridgeInner, taken_gen: u64) {
    let _ = inner.dirty_recycle_candidate_gen.compare_exchange(
        taken_gen,
        0,
        Ordering::AcqRel,
        Ordering::Acquire,
    );
}

fn try_schedule_dirty_recycle_locked(
    inner: &BridgeInner,
    state: &mut FenceState,
    has_runtime: bool,
) -> Option<u64> {
    if !has_runtime
        || !state.active_sessions.is_empty()
        || !state.prepare_counts.is_empty()
        || state.sidecar_commit_active
        || state.node_upgrade_commit_active
        || inner.shutting_down.load(Ordering::Acquire)
    {
        return None;
    }
    let gen_id = inner.dirty_recycle_candidate_gen.load(Ordering::Acquire);
    if gen_id != 0
        && !state.pending_cleanups.contains(&gen_id)
        && !state.pending_bg_recycles.contains(&gen_id)
    {
        state.pending_bg_recycles.insert(gen_id);
        Some(gen_id)
    } else {
        None
    }
}

fn spawn_dirty_recycle_if_needed(
    inner: &Arc<BridgeInner>,
    dirty_gen_to_recycle: Option<u64>,
    runtime_handle: Option<tokio::runtime::Handle>,
) {
    if let (Some(expected_dirty_gen), Some(handle)) = (dirty_gen_to_recycle, runtime_handle) {
        let inner_bg = Arc::clone(inner);
        handle.spawn(async move {
            recycle_idle_dirty_worker(inner_bg, expected_dirty_gen).await;
        });
    }
}

fn release_prepare_reservation(inner: &Arc<BridgeInner>, session_id: &str) {
    let runtime_handle = tokio::runtime::Handle::try_current().ok();
    let dirty_gen_to_recycle = {
        let mut state = inner.fence.lock().unwrap();
        let removed = if let Some(cnt) = state.prepare_counts.get_mut(session_id) {
            if *cnt <= 1 {
                state.prepare_counts.remove(session_id);
            } else {
                *cnt -= 1;
            }
            true
        } else {
            false
        };
        let scheduled = if removed {
            try_schedule_dirty_recycle_locked(inner, &mut state, runtime_handle.is_some())
        } else {
            None
        };
        if removed {
            notify_fence_if_idle(inner, &state);
        }
        scheduled
    };
    spawn_dirty_recycle_if_needed(inner, dirty_gen_to_recycle, runtime_handle);
}

fn promote_prepare_to_active_synced(
    inner: &BridgeInner,
    session_id: &str,
    core: &RemoteDesktopWorkerCore,
) -> bool {
    let mut state = inner.fence.lock().unwrap();
    if let Some(cnt) = state.prepare_counts.get_mut(session_id) {
        if *cnt <= 1 {
            state.prepare_counts.remove(session_id);
        } else {
            *cnt -= 1;
        }
    }
    state.active_sessions = core.active_session_ids();
    notify_fence_if_idle(inner, &state);
    !(state.sidecar_commit_active || state.node_upgrade_commit_active)
}

fn sync_fence_active_sessions(inner: &Arc<BridgeInner>, core: &RemoteDesktopWorkerCore) {
    let runtime_handle = tokio::runtime::Handle::try_current().ok();
    let dirty_gen_to_recycle = {
        let mut state = inner.fence.lock().unwrap();
        state.active_sessions = core.active_session_ids();
        let candidate_gen =
            try_schedule_dirty_recycle_locked(inner, &mut state, runtime_handle.is_some());
        notify_fence_if_idle(inner, &state);
        candidate_gen
    };
    spawn_dirty_recycle_if_needed(inner, dirty_gen_to_recycle, runtime_handle);
}

struct BgRecycleGuard {
    inner: Arc<BridgeInner>,
    gen_id: u64,
    armed: bool,
}

impl BgRecycleGuard {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for BgRecycleGuard {
    fn drop(&mut self) {
        if self.armed {
            let runtime_handle = tokio::runtime::Handle::try_current().ok();
            let reschedule = {
                let mut state = self.inner.fence.lock().unwrap();
                if state.pending_bg_recycles.remove(&self.gen_id) {
                    let res = try_schedule_dirty_recycle_locked(
                        &self.inner,
                        &mut state,
                        runtime_handle.is_some(),
                    );
                    notify_fence_if_idle(&self.inner, &state);
                    res
                } else {
                    None
                }
            };
            spawn_dirty_recycle_if_needed(&self.inner, reschedule, runtime_handle);
        }
    }
}

async fn recycle_idle_dirty_worker(inner: Arc<BridgeInner>, expected_dirty_gen: u64) {
    let mut guard = BgRecycleGuard {
        inner: Arc::clone(&inner),
        gen_id: expected_dirty_gen,
        armed: true,
    };
    if expected_dirty_gen == 0 || inner.shutting_down.load(Ordering::Acquire) {
        let mut state = inner.fence.lock().unwrap();
        if state.pending_bg_recycles.remove(&expected_dirty_gen) {
            notify_fence_if_idle(&inner, &state);
        }
        guard.disarm();
        return;
    }
    let _start_guard = inner.start_lock.lock().await;
    if inner.shutting_down.load(Ordering::Acquire) {
        let mut state = inner.fence.lock().unwrap();
        if state.pending_bg_recycles.remove(&expected_dirty_gen) {
            notify_fence_if_idle(&inner, &state);
        }
        guard.disarm();
        return;
    }
    let taken_handle = {
        let mut wh = inner.worker_handle.lock().await;
        let core = inner.core.lock().await;
        let mut state = inner.fence.lock().unwrap();
        state.active_sessions = core.active_session_ids();
        if !state.active_sessions.is_empty()
            || !state.prepare_counts.is_empty()
            || state.sidecar_commit_active
            || state.node_upgrade_commit_active
        {
            if state.pending_bg_recycles.remove(&expected_dirty_gen) {
                notify_fence_if_idle(&inner, &state);
            }
            guard.disarm();
            return;
        }
        let is_dirty_match = wh.as_ref().is_some_and(|h| {
            h.connection_generation == expected_dirty_gen
                && inner.dirty_recycle_candidate_gen.load(Ordering::Acquire) == expected_dirty_gen
        });
        if !is_dirty_match {
            if state.pending_bg_recycles.remove(&expected_dirty_gen) {
                notify_fence_if_idle(&inner, &state);
            }
            guard.disarm();
            return;
        }
        let handle = wh.take().expect("checked Some");
        clear_dirty_recycle_candidate(&inner, handle.connection_generation);
        state.pending_bg_recycles.remove(&expected_dirty_gen);
        state.pending_cleanups.insert(handle.connection_generation);
        notify_fence_if_idle(&inner, &state);
        guard.disarm();
        Some(handle)
    };
    if let Some(old_handle) = taken_handle {
        let recycled_gen = old_handle.connection_generation;
        #[cfg(target_os = "windows")]
        log_windows_worker_diag(
            &inner,
            "worker_recycled",
            diag_worker_recycled(recycled_gen, "idle_dirty"),
        );
        #[cfg(not(target_os = "windows"))]
        let _ = recycled_gen;
        let _ = finalize_taken_worker_cleanup(&inner, old_handle, true).await;
    }
}

async fn run_watchdog_tick(inner: &Arc<BridgeInner>, now: Instant) {
    let (expired_watchdogs, expired_grace) = {
        let mut core = inner.core.lock().await;
        let w = core.collect_expired_watchdogs(now);
        let g = core.collect_expired_disconnect_grace(now);
        (w, g)
    };
    if expired_watchdogs.is_empty() && expired_grace.is_empty() {
        return;
    }
    let mut expired_gens = Vec::new();
    for item in &expired_watchdogs {
        if !expired_gens.contains(&item.connection_generation) {
            expired_gens.push(item.connection_generation);
        }
        if !item.suppress_terminal {
            #[cfg(target_os = "windows")]
            log_windows_worker_diag(
                inner,
                "terminal",
                diag_terminal(
                    Some(item.connection_generation),
                    Some(&item.session_id),
                    REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                    Some("watchdog_timeout"),
                ),
            );
            send_current_outbound(inner, item.terminal.clone());
        }
    }
    for item in &expired_grace {
        if !expired_gens.contains(&item.connection_generation) {
            expired_gens.push(item.connection_generation);
        }
        #[cfg(target_os = "windows")]
        log_windows_worker_diag(
            inner,
            "terminal",
            diag_terminal(
                Some(item.connection_generation),
                Some(&item.session_id),
                REMOTE_DESKTOP_TERMINAL_BROWSER_DISCONNECTED,
                Some("disconnect_grace_expired"),
            ),
        );
        send_current_outbound(inner, item.terminal.clone());
    }
    for gen_id in expired_gens {
        cleanup_worker_generation_nonblocking(
            inner,
            gen_id,
            REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
        )
        .await;
    }
}

fn spawn_tracked_worker_cleanup(
    inner: &Arc<BridgeInner>,
    mut handle: WorkerSessionHandle,
    upgrade_teardown: bool,
) -> tokio::sync::oneshot::Receiver<bool> {
    let gen_id = handle.connection_generation;
    let inner_task = Arc::clone(inner);
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let mut done_tx = Some(done_tx);
        let grace = if upgrade_teardown {
            inner_task.upgrade_grace_timeout
        } else {
            Duration::from_millis(250)
        };
        let force_timeout = inner_task.upgrade_force_timeout;
        let shutting_down_now = inner_task.shutting_down.load(Ordering::Acquire);
        let exit_cancelled = Arc::new(AtomicBool::new(false));
        let mut in_flight_blocking: Option<tokio::task::JoinHandle<()>> = None;

        handle.close_outbound();

        let mut closed = handle.is_fully_closed();
        if closed {
            exit_cancelled.store(true, Ordering::Release);
        } else {
            let mut soft_done = false;
            #[cfg(test)]
            let async_soft = handle.async_terminate_action().map(|f| f(false));
            #[cfg(not(test))]
            let async_soft: Option<crate::remote_desktop::ipc::BoxFuture<'static, ()>> = None;

            if async_soft.is_none() {
                if let Some(action) = handle.terminate_action() {
                    action(false);
                    soft_done = true;
                } else {
                    #[cfg(unix)]
                    {
                        terminate_worker_handle(&handle);
                        soft_done = true;
                    }
                    #[cfg(windows)]
                    {
                        if let Some(pid) = handle.worker_pid.filter(|&p| p > 0) {
                            let cancelled = Arc::clone(&exit_cancelled);
                            in_flight_blocking = Some(tokio::task::spawn_blocking(move || {
                                if !cancelled.load(Ordering::Acquire) {
                                    terminate_pid(pid);
                                }
                            }));
                        } else {
                            soft_done = true;
                        }
                    }
                    #[cfg(not(any(unix, windows)))]
                    {
                        soft_done = true;
                    }
                }
            }

            let async_soft_fut = async move {
                if let Some(fut) = async_soft {
                    fut.await;
                } else {
                    std::future::pending::<()>().await;
                }
            };
            tokio::pin!(async_soft_fut);

            let grace_sleep = tokio::time::sleep(grace);
            tokio::pin!(grace_sleep);

            loop {
                tokio::select! {
                    biased;
                    c = handle.wait_fully_closed_unbounded() => {
                        exit_cancelled.store(true, Ordering::Release);
                        closed = c;
                        break;
                    }
                    _ = &mut async_soft_fut, if !soft_done => {
                        soft_done = true;
                    }
                    res = async {
                        if let Some(jh) = in_flight_blocking.as_mut() {
                            let _ = jh.await;
                        } else {
                            std::future::pending::<()>().await;
                        }
                    }, if in_flight_blocking.is_some() => {
                        let _ = res;
                        in_flight_blocking = None;
                        soft_done = true;
                    }
                    _ = &mut grace_sleep => {
                        break;
                    }
                }
            }
        }

        if !closed {
            if !upgrade_teardown && !shutting_down_now {
                if let Some(tx) = done_tx.take() {
                    let _ = tx.send(true);
                }
            }
            let should_force = upgrade_teardown
                || shutting_down_now
                || handle.terminate_action().is_some();
            if should_force && !exit_cancelled.load(Ordering::Acquire) && in_flight_blocking.is_none()
            {
                #[cfg(test)]
                let async_force = handle.async_terminate_action().map(|f| f(true));
                #[cfg(not(test))]
                let async_force: Option<crate::remote_desktop::ipc::BoxFuture<'static, ()>> = None;

                if let Some(fut) = async_force {
                    let force_sleep = tokio::time::sleep(force_timeout);
                    tokio::pin!(force_sleep);
                    tokio::pin!(fut);
                    let mut force_done = false;
                    let mut force_timed_out = false;
                    loop {
                        tokio::select! {
                            biased;
                            c = handle.wait_fully_closed_unbounded() => {
                                exit_cancelled.store(true, Ordering::Release);
                                closed = c;
                                break;
                            }
                            _ = &mut fut, if !force_done => {
                                force_done = true;
                            }
                            _ = &mut force_sleep, if !force_timed_out => {
                                force_timed_out = true;
                                if let Some(tx) = done_tx.take() {
                                    let _ = tx.send(false);
                                }
                            }
                        }
                    }
                } else {
                    if let Some(action) = handle.terminate_action() {
                        action(true);
                    } else {
                        #[cfg(unix)]
                        {
                            force_terminate_worker_handle(&handle);
                        }
                        #[cfg(windows)]
                        {
                            if let Some(pid) = handle.worker_pid.filter(|&p| p > 0) {
                                let cancelled = Arc::clone(&exit_cancelled);
                                in_flight_blocking = Some(tokio::task::spawn_blocking(move || {
                                    if !cancelled.load(Ordering::Acquire) {
                                        force_terminate_pid(pid);
                                    }
                                }));
                            }
                        }
                    }
                    if upgrade_teardown || shutting_down_now {
                        let force_sleep = tokio::time::sleep(force_timeout);
                        tokio::pin!(force_sleep);
                        tokio::select! {
                            biased;
                            c = handle.wait_fully_closed_unbounded() => {
                                exit_cancelled.store(true, Ordering::Release);
                                closed = c;
                            }
                            _ = &mut force_sleep => {
                                if let Some(tx) = done_tx.take() {
                                    let _ = tx.send(false);
                                }
                            }
                        }
                    }
                }
            } else if upgrade_teardown || shutting_down_now {
                let force_sleep = tokio::time::sleep(force_timeout);
                tokio::pin!(force_sleep);
                tokio::select! {
                    biased;
                    c = handle.wait_fully_closed_unbounded() => {
                        exit_cancelled.store(true, Ordering::Release);
                        closed = c;
                    }
                    _ = &mut force_sleep => {
                        if let Some(tx) = done_tx.take() {
                            let _ = tx.send(false);
                        }
                    }
                }
            }
        }

        let fully_exited = if closed {
            true
        } else {
            handle.wait_fully_closed_unbounded().await
        };
        exit_cancelled.store(true, Ordering::Release);
        if let Some(jh) = in_flight_blocking.take() {
            let _ = jh.await;
        }
        if fully_exited {
            let mut state = inner_task.fence.lock().unwrap();
            state.pending_cleanups.remove(&gen_id);
            notify_fence_if_idle(&inner_task, &state);
        }
        if let Some(tx) = done_tx.take() {
            let _ = tx.send(fully_exited);
        }
    });
    done_rx
}

async fn finalize_taken_worker_cleanup(
    inner: &Arc<BridgeInner>,
    handle: WorkerSessionHandle,
    upgrade_teardown: bool,
) -> bool {
    spawn_tracked_worker_cleanup(inner, handle, upgrade_teardown)
        .await
        .unwrap_or(false)
}

async fn cleanup_worker_generation_nonblocking(
    inner: &Arc<BridgeInner>,
    expected_gen: u64,
    reason: &str,
) {
    let _ = cleanup_worker_generation_inner(inner, Some(expected_gen), reason, false, false).await;
}

async fn cleanup_worker_generation_and_fail_sessions(
    inner: &Arc<BridgeInner>,
    expected_gen: Option<u64>,
    reason: &str,
) {
    let _ = cleanup_worker_generation_and_fail_sessions_checked(inner, expected_gen, reason, false)
        .await;
}

async fn cleanup_worker_generation_and_fail_sessions_checked(
    inner: &Arc<BridgeInner>,
    expected_gen: Option<u64>,
    reason: &str,
    upgrade_teardown: bool,
) -> bool {
    cleanup_worker_generation_inner(inner, expected_gen, reason, upgrade_teardown, true).await
}

async fn cleanup_worker_generation_inner(
    inner: &Arc<BridgeInner>,
    expected_gen: Option<u64>,
    reason: &str,
    upgrade_teardown: bool,
    wait_for_cleanup: bool,
) -> bool {
    let taken_handle = {
        let mut wh = inner.worker_handle.lock().await;
        let handle = match expected_gen {
            Some(g) => match wh.as_ref() {
                Some(h) if h.connection_generation == g => wh.take(),
                _ => None,
            },
            None => wh.take(),
        };
        if let Some(ref h) = handle {
            clear_dirty_recycle_candidate(inner, h.connection_generation);
            let mut state = inner.fence.lock().unwrap();
            state.pending_cleanups.insert(h.connection_generation);
        }
        handle
    };

    let terminals = {
        let mut core = inner.core.lock().await;
        let terms = match expected_gen {
            Some(g) => core.fail_sessions_for_generation(g, reason),
            None => core.fail_all_sessions(reason),
        };
        if expected_gen.is_none() || taken_handle.is_some() || !terms.is_empty() {
            let mut state = inner.fence.lock().unwrap();
            state.active_sessions = core.active_session_ids();
            if expected_gen.is_none() {
                state.revoking_cleanup = false;
            }
            notify_fence_if_idle(inner, &state);
        }
        schedule_deferred_auto_init_if_unlocked(inner, &core);
        terms
    };

    let term_gen = expected_gen.or_else(|| taken_handle.as_ref().map(|h| h.connection_generation));
    emit_failed_generation_terminals(inner, term_gen, reason, terminals);

    if let Some(handle) = taken_handle {
        let rx = spawn_tracked_worker_cleanup(inner, handle, upgrade_teardown);
        if wait_for_cleanup {
            rx.await.unwrap_or(false)
        } else {
            true
        }
    } else {
        true
    }
}

fn emit_failed_generation_terminals(
    inner: &Arc<BridgeInner>,
    term_gen: Option<u64>,
    reason: &str,
    terminals: Vec<Value>,
) {
    for t in terminals {
        #[cfg(target_os = "windows")]
        {
            let sid = t.get("sessionId").and_then(|v| v.as_str());
            let treasons = t
                .get("reason")
                .and_then(|v| v.as_str())
                .unwrap_or(reason);
            log_windows_worker_diag(
                inner,
                "terminal",
                diag_terminal(term_gen, sid, treasons, None),
            );
        }
        #[cfg(not(target_os = "windows"))]
        let _ = (term_gen, reason);
        send_current_outbound(inner, t);
    }
}

fn try_acquire_sidecar_commit(inner: &BridgeInner) -> bool {
    let mut state = inner.fence.lock().unwrap();
    if !state.is_completely_idle() {
        return false;
    }
    state.sidecar_commit_active = true;
    true
}

fn release_sidecar_commit(inner: &BridgeInner) {
    let mut state = inner.fence.lock().unwrap();
    state.sidecar_commit_active = false;
    notify_fence_if_idle(inner, &state);
}

fn refresh_local_worker_state_inner(inner: &BridgeInner) {
    let seq = inner.refresh_seq.fetch_add(1, Ordering::AcqRel) + 1;
    refresh_local_worker_state_with_seq(inner, seq);
}

fn refresh_local_worker_state_with_seq(inner: &BridgeInner, expected_seq: u64) {
    #[cfg(test)]
    let test_hook = inner.refresh_hook.lock().unwrap().clone();
    #[cfg(test)]
    if let Some(ref hook) = test_hook {
        hook();
    }
    if !inner.has_platform_launcher {
        return;
    }
    let state = discover_installed_worker_state(
        &inner.cfg.state_dir,
        inner.feature_enabled,
        inner.override_exe.as_deref(),
    );
    let _apply_guard = inner.refresh_apply_lock.lock().unwrap();
    if inner.refresh_seq.load(Ordering::Acquire) != expected_seq {
        return;
    }
    let has_ext = state.executable_path.is_some();
    inner.has_external_worker.store(has_ext, Ordering::Release);
    *inner.installable.lock().unwrap() = state.installable;
    *inner.worker_telemetry.lock().unwrap() = (state.installed_version, state.artifact_sha256);
    *inner.platform_capabilities.lock().unwrap() = state.capabilities;
    sync_effective_capabilities_locked(inner);
}

fn sync_effective_capabilities_locked(inner: &BridgeInner) {
    let has_ext = inner.has_external_worker.load(Ordering::Acquire);
    let platform_caps = inner.platform_capabilities.lock().unwrap().clone();
    let (next_caps, runnable) = if !inner.feature_enabled {
        (platform_caps, false)
    } else if has_ext {
        (platform_caps, true)
    } else {
        let kvm_caps = inner
            .kvm_launcher
            .lock()
            .unwrap()
            .as_ref()
            .map(|k| k.runtime_capabilities())
            .unwrap_or_default();
        if !kvm_caps.is_empty() {
            (kvm_caps, true)
        } else {
            (platform_caps, false)
        }
    };
    inner.has_runnable_worker.store(runnable, Ordering::Release);
    let mut cur = inner.capabilities.lock().unwrap();
    if *cur != next_caps {
        *cur = next_caps;
        let next = *inner.cap_version_tx.borrow() + 1;
        let _ = inner.cap_version_tx.send(next);
    }
}

fn spawn_refresh_local_worker_state_async(inner: &Arc<BridgeInner>) {
    #[cfg(test)]
    let has_hook = inner.refresh_hook.lock().unwrap().is_some();
    #[cfg(not(test))]
    let has_hook = false;
    if !inner.has_platform_launcher && !has_hook {
        return;
    }
    let seq = inner.refresh_seq.fetch_add(1, Ordering::AcqRel) + 1;
    let inner_bg = Arc::clone(inner);
    if let Ok(rt) = tokio::runtime::Handle::try_current() {
        rt.spawn_blocking(move || {
            refresh_local_worker_state_with_seq(&inner_bg, seq);
        });
    }
}

const SESSION_QUEUE_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

fn enqueue_session_command_sync(inner: &Arc<BridgeInner>, sid: String, item: QueuedSessionItem) {
    enqueue_session_command_with_timeout(inner, sid, item, SESSION_QUEUE_IDLE_TIMEOUT);
}

fn enqueue_session_command_with_timeout(
    inner: &Arc<BridgeInner>,
    sid: String,
    item: QueuedSessionItem,
    idle_timeout: Duration,
) {
    let mut map = inner.session_queues.lock().unwrap();
    let item_to_send = if let Some(tx) = map.get(&sid) {
        match tx.send(item) {
            Ok(()) => return,
            Err(mpsc::error::SendError(returned)) => returned,
        }
    } else {
        item
    };
    let (tx, mut rx) = mpsc::unbounded_channel::<QueuedSessionItem>();
    let _ = tx.send(item_to_send);
    let tx_self = tx.clone();
    let sid_worker = sid.clone();
    map.insert(sid, tx);
    drop(map);
    let inner_loop = Arc::clone(inner);
    tokio::spawn(async move {
        loop {
            let next_item = match tokio::time::timeout(idle_timeout, rx.recv()).await {
                Ok(Some(it)) => it,
                Ok(None) => {
                    let mut map = inner_loop.session_queues.lock().unwrap();
                    if map
                        .get(&sid_worker)
                        .is_some_and(|cur| cur.same_channel(&tx_self))
                    {
                        map.remove(&sid_worker);
                    }
                    break;
                }
                Err(_) => {
                    let mut map = inner_loop.session_queues.lock().unwrap();
                    match rx.try_recv() {
                        Ok(it) => it,
                        Err(mpsc::error::TryRecvError::Empty)
                        | Err(mpsc::error::TryRecvError::Disconnected) => {
                            if map
                                .get(&sid_worker)
                                .is_some_and(|cur| cur.same_channel(&tx_self))
                            {
                                map.remove(&sid_worker);
                            }
                            break;
                        }
                    }
                }
            };
            process_session_command(&inner_loop, next_item).await;
        }
    });
}

#[cfg(any(unix, test))]
fn terminate_worker_handle(handle: &WorkerSessionHandle) {
    #[cfg(unix)]
    if let Some(ref identity) = handle.worker_identity {
        let _ = crate::remote_desktop::ipc::signal_verified_unix_process(identity, libc::SIGTERM);
        return;
    }
    if let Some(pid) = handle.worker_pid {
        terminate_pid(pid);
    }
}

#[cfg(any(unix, test))]
fn force_terminate_worker_handle(handle: &WorkerSessionHandle) {
    #[cfg(unix)]
    if let Some(ref identity) = handle.worker_identity {
        let _ = crate::remote_desktop::ipc::signal_verified_unix_process(identity, libc::SIGKILL);
        return;
    }
    if let Some(pid) = handle.worker_pid.filter(|&p| p > 0) {
        force_terminate_pid(pid);
    }
}

fn terminate_pid(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(unix)]
    unsafe {
        libc::kill(pid as libc::pid_t, libc::SIGTERM);
    }
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("taskkill")
            .args(["/T", "/PID", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
}

fn force_terminate_pid(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(unix)]
    unsafe {
        libc::kill(pid as libc::pid_t, libc::SIGKILL);
    }
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
}

async fn wait_for_origin_revoked(
    inner: &BridgeInner,
    origin_epoch: u64,
    origin_auth_rx: &mut watch::Receiver<bool>,
) {
    loop {
        if !is_origin_active(inner, origin_epoch, origin_auth_rx) {
            return;
        }
        tokio::select! {
            _ = origin_auth_rx.changed() => {}
            _ = tokio::time::sleep(Duration::from_millis(50)) => {}
        }
    }
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn truncate_diag_token(raw: &str) -> String {
    raw.chars()
        .take(128)
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn classify_worker_error_reason(err: &str) -> &'static str {
    match err {
        "session_revoked" => "session_revoked",
        "session_locked" => "session_locked",
        "protected_desktop" => "protected_desktop",
        "worker_recycle_timeout" => "worker_recycle_timeout",
        "worker_cleanup_pending" => "worker_cleanup_pending",
        "worker_handle_closed" => "worker_handle_closed",
        "worker_pipe_closed" => "worker_pipe_closed",
        "hello_timeout" => "hello_timeout",
        "commit_in_progress" => "commit_in_progress",
        "access_paused" => "access_paused",
        "watchdog_timeout" => "watchdog_timeout",
        "initial_negotiation_budget_exceeded" => "initial_negotiation_budget_exceeded",
        "disconnect_grace_expired" => "disconnect_grace_expired",
        "idle_prepare" => "idle_prepare",
        "unknown_session" => "unknown_session",
        "capability_mismatch" => "capability_mismatch",
        "invalid_state" => "invalid_state",
        "duplicate_prepare" => "duplicate_prepare",
        "worker_start_failed" => "worker_start_failed",
        "worker_send_failed" => "worker_send_failed",
        _ => "worker_error",
    }
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn classify_terminal_reason(reason: &str) -> &'static str {
    match reason {
        "stopped_by_controller" => "stopped_by_controller",
        "stopped_by_local_user" => "stopped_by_local_user",
        "session_stopped" => "session_stopped",
        "worker_failed" => "worker_failed",
        "capability_unavailable" => "capability_unavailable",
        "protected_desktop" => "protected_desktop",
        "daemon_replaced" => "daemon_replaced",
        "authority_revoked" => "authority_revoked",
        "authority_expired" => "authority_expired",
        "lease_expired" => "lease_expired",
        "offer_answer_timeout" => "offer_answer_timeout",
        "prepare_ready_timeout" => "prepare_ready_timeout",
        "disconnect_grace_expired" => "disconnect_grace_expired",
        "media_unavailable" => "media_unavailable",
        "media_stalled" => "media_stalled",
        "peer_failed" => "peer_failed",
        "channel_failed" => "channel_failed",
        "adapter_failure" => "adapter_failure",
        "protocol_error" => "protocol_error",
        "user_cancelled" => "user_cancelled",
        "idle_timeout" => "idle_timeout",
        "session_limit" => "session_limit",
        "headless_no_display" => "headless_no_display",
        _ => "terminal_other",
    }
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn diag_worker_recycled(conn_gen: u64, reason: &'static str) -> Value {
    json!({
        "connectionGeneration": conn_gen,
        "reason": reason,
    })
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn diag_prepare_sent(conn_gen: u64, session_id: &str) -> Value {
    json!({
        "connectionGeneration": conn_gen,
        "sessionId": truncate_diag_token(session_id),
    })
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn diag_worker_answer(conn_gen: u64, session_id: &str) -> Value {
    json!({
        "connectionGeneration": conn_gen,
        "sessionId": truncate_diag_token(session_id),
    })
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn diag_terminal_with_detail(
    conn_gen: Option<u64>,
    session_id: Option<&str>,
    terminal_reason: &str,
    reason: Option<&str>,
    detail: Option<&str>,
) -> Value {
    let mut obj = serde_json::Map::new();
    if let Some(g) = conn_gen {
        obj.insert("connectionGeneration".to_string(), json!(g));
    }
    if let Some(sid) = session_id {
        if !sid.is_empty() {
            obj.insert("sessionId".to_string(), json!(truncate_diag_token(sid)));
        }
    }
    obj.insert(
        "terminalReason".to_string(),
        json!(classify_terminal_reason(terminal_reason)),
    );
    if let Some(r) = reason {
        obj.insert("reason".to_string(), json!(classify_worker_error_reason(r)));
    }
    if let Some(raw_detail) = detail {
        if let Some(sanitized) = crate::remote_desktop::sanitize_allowlisted_terminal_detail(raw_detail) {
            if let Some(sub) = crate::remote_desktop::extract_diag_kv(&sanitized, "subReason") {
                obj.insert("subReason".to_string(), json!(classify_terminal_reason(&sub)));
            }
            if let Some(src) = crate::remote_desktop::extract_diag_kv(&sanitized, "src") {
                obj.insert("source".to_string(), json!(src));
            }
            obj.insert("detail".to_string(), json!(sanitized));
        }
    }
    Value::Object(obj)
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn diag_terminal(
    conn_gen: Option<u64>,
    session_id: Option<&str>,
    terminal_reason: &str,
    reason: Option<&str>,
) -> Value {
    diag_terminal_with_detail(conn_gen, session_id, terminal_reason, reason, None)
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn diag_validation_rejected(
    conn_gen: Option<u64>,
    direction: &'static str,
    msg_type: Option<&str>,
    reason: &'static str,
) -> Value {
    let mut obj = serde_json::Map::new();
    if let Some(g) = conn_gen {
        obj.insert("connectionGeneration".to_string(), json!(g));
    }
    obj.insert("direction".to_string(), json!(direction));
    if let Some(mt) = msg_type {
        obj.insert(
            "msgType".to_string(),
            json!(crate::remote_desktop::sanitize_remote_desktop_log_type(mt)),
        );
    }
    obj.insert("reason".to_string(), json!(reason));
    Value::Object(obj)
}

#[cfg(target_os = "windows")]
fn log_windows_worker_diag(inner: &BridgeInner, event: &str, details: Value) {
    crate::remote_desktop::windows_session::append_worker_diagnostic_event(
        &inner.cfg.state_dir,
        event,
        details,
    );
}

#[cfg(target_os = "windows")]
fn log_windows_ignored_worker_line(inner: &BridgeInner, gen_id: u64, line: &str) {
    if line.trim().is_empty() {
        return;
    }
    match serde_json::from_str::<Value>(line) {
        Err(_) => {
            log_windows_worker_diag(
                inner,
                "validation_rejected",
                diag_validation_rejected(Some(gen_id), "worker_message", None, "invalid_json"),
            );
        }
        Ok(val) => {
            let msg_type = val.get("type").and_then(|v| v.as_str());
            if msg_type == Some(REMOTE_DESKTOP_TRAFFIC_WORKER_MSG) {
                return;
            }
            let reason = match validate_daemon_message(&val) {
                Err(r) => r,
                Ok(()) => "untracked_or_mismatched_session",
            };
            log_windows_worker_diag(
                inner,
                "validation_rejected",
                diag_validation_rejected(Some(gen_id), "worker_message", msg_type, reason),
            );
        }
    }
}

type CommandSendOutcome = Result<bool, Result<String, &'static str>>;

struct PrepareSubmission<'a> {
    cmd: &'a Value,
    sid: &'a str,
    has_prepare_reservation: bool,
    received_at: Instant,
    initial_deadline: Instant,
}

#[allow(clippy::too_many_arguments)]
fn send_command_under_locks(
    inner: &Arc<BridgeInner>,
    core: &mut RemoteDesktopWorkerCore,
    worker_handle: &WorkerSessionHandle,
    cmd: &Value,
    sid: &str,
    is_prepare: bool,
    has_prepare_reservation: bool,
    prepare_received_at: Option<Instant>,
    is_teardown: bool,
    conn_gen: u64,
    worker_pid: Option<u32>,
) -> CommandSendOutcome {
    if !is_teardown && inner.access_paused.load(Ordering::SeqCst) {
        Err(Err("access_paused"))
    } else {
        match core.track_command_with_received_at(
            cmd,
            conn_gen,
            worker_pid,
            Instant::now(),
            prepare_received_at,
        ) {
            Err(reason) => {
                if reason == "initial_negotiation_budget_exceeded" && !is_prepare {
                    if let Some(stop_cmd) = core.build_stop_command_for_session(sid) {
                        if let Err(send_err) = worker_handle.send(stop_cmd) {
                            return Err(Ok(send_err));
                        }
                    }
                    sync_fence_active_sessions(inner, core);
                }
                Err(Err(reason))
            }
            Ok(outbound_cmd) => match worker_handle.send(outbound_cmd) {
                Ok(()) => {
                    if is_prepare {
                        inner
                            .last_prepare_worker_gen
                            .store(conn_gen, Ordering::Release);
                        inner
                            .dirty_recycle_candidate_gen
                            .store(conn_gen, Ordering::Release);
                    }
                    if has_prepare_reservation {
                        Ok(promote_prepare_to_active_synced(inner, sid, core))
                    } else {
                        Ok(true)
                    }
                }
                Err(send_err) => {
                    if has_prepare_reservation {
                        release_prepare_reservation(inner, sid);
                    }
                    Err(Ok(send_err))
                }
            },
        }
    }
}

fn enqueue_abort_started_worker_cleanup(
    inner: &Arc<BridgeInner>,
    handle: WorkerSessionHandle,
    reason: &str,
) -> String {
    {
        let mut state = inner.fence.lock().unwrap();
        state.pending_cleanups.insert(handle.connection_generation);
    }
    let _ = spawn_tracked_worker_cleanup(inner, handle, true);
    reason.to_string()
}

#[cfg(test)]
async fn ensure_worker_started(
    inner: &Arc<BridgeInner>,
    origin_epoch: u64,
    origin_auth_rx: &watch::Receiver<bool>,
) -> Result<(), String> {
    prepare_or_start_worker_locked(inner, origin_epoch, origin_auth_rx, None)
        .await
        .map(|_| ())
}

async fn prepare_or_start_worker_locked(
    inner: &Arc<BridgeInner>,
    origin_epoch: u64,
    origin_auth_rx: &watch::Receiver<bool>,
    prepare: Option<PrepareSubmission<'_>>,
) -> Result<Option<(u64, CommandSendOutcome)>, String> {
    if !is_origin_active(inner, origin_epoch, origin_auth_rx) {
        return Err("session_revoked".to_string());
    }
    if prepare.as_ref().is_some_and(|p| Instant::now() >= p.initial_deadline) {
        return Err("initial_negotiation_budget_exceeded".to_string());
    }
    {
        // Fast path: reuse an active worker or an unused fresh worker atomically under
        // worker_handle -> core -> fence, linearizing worker selection with PREPARE track/send.
        let wh = inner.worker_handle.lock().await;
        if let Some(ref handle) = *wh {
            if !handle.is_closed() {
                let mut core = inner.core.lock().await;
                let cleanups_empty = inner.fence.lock().unwrap().pending_cleanups.is_empty();
                let is_dirty = inner.last_prepare_worker_gen.load(Ordering::Acquire)
                    == handle.connection_generation;
                let has_active = !core.active_session_ids().is_empty();
                if has_active || (!is_dirty && cleanups_empty) {
                    if let Some(ref p) = prepare {
                        let conn_gen = handle.connection_generation;
                        let worker_pid = handle.worker_pid;
                        let outcome = send_command_under_locks(
                            inner,
                            &mut core,
                            handle,
                            p.cmd,
                            p.sid,
                            true,
                            p.has_prepare_reservation,
                            Some(p.received_at),
                            false,
                            conn_gen,
                            worker_pid,
                        );
                        return Ok(Some((conn_gen, outcome)));
                    }
                    return Ok(None);
                }
            }
        }
    }

    let _guard = if let Some(ref p) = prepare {
        let mut auth_rx_lock = origin_auth_rx.clone();
        tokio::select! {
            _ = wait_for_origin_revoked(inner, origin_epoch, &mut auth_rx_lock) => {
                return Err("session_revoked".to_string());
            }
            _ = tokio::time::sleep_until(p.initial_deadline) => {
                return Err("initial_negotiation_budget_exceeded".to_string());
            }
            guard = inner.start_lock.lock() => guard,
        }
    } else {
        inner.start_lock.lock().await
    };
    if !is_origin_active(inner, origin_epoch, origin_auth_rx) {
        return Err("session_revoked".to_string());
    }
    if prepare.as_ref().is_some_and(|p| Instant::now() >= p.initial_deadline) {
        return Err("initial_negotiation_budget_exceeded".to_string());
    }
    enum SlowPathHandleCleanup {
        None,
        Recycle {
            handle: WorkerSessionHandle,
            reason: &'static str,
            terminals: Vec<Value>,
        },
    }

    let handle_cleanup = {
        let mut wh = inner.worker_handle.lock().await;
        match wh.as_ref() {
            Some(handle) if !handle.is_closed() => {
                let mut core = inner.core.lock().await;
                let cleanups_empty = inner.fence.lock().unwrap().pending_cleanups.is_empty();
                let is_dirty = inner.last_prepare_worker_gen.load(Ordering::Acquire)
                    == handle.connection_generation;
                let has_active = !core.active_session_ids().is_empty();
                if has_active || (!is_dirty && cleanups_empty) {
                    if let Some(ref p) = prepare {
                        let conn_gen = handle.connection_generation;
                        let worker_pid = handle.worker_pid;
                        let outcome = send_command_under_locks(
                            inner,
                            &mut core,
                            handle,
                            p.cmd,
                            p.sid,
                            true,
                            p.has_prepare_reservation,
                            Some(p.received_at),
                            false,
                            conn_gen,
                            worker_pid,
                        );
                        return Ok(Some((conn_gen, outcome)));
                    }
                    return Ok(None);
                }
                if is_dirty && !has_active {
                    let taken = wh.take().expect("open worker handle checked");
                    clear_dirty_recycle_candidate(inner, taken.connection_generation);
                    inner
                        .fence
                        .lock()
                        .unwrap()
                        .pending_cleanups
                        .insert(taken.connection_generation);
                    SlowPathHandleCleanup::Recycle {
                        handle: taken,
                        reason: "idle_prepare",
                        terminals: Vec::new(),
                    }
                } else {
                    SlowPathHandleCleanup::None
                }
            }
            Some(_) => {
                // IPC is already marked closed while Disconnected cleanup has not yet taken the
                // handle: fail any sessions still bound to that generation, track pending_cleanups,
                // and require confirmed process exit before spawning or overwriting worker_handle.
                let taken = wh.take().expect("closed worker handle checked");
                let closed_gen = taken.connection_generation;
                clear_dirty_recycle_candidate(inner, closed_gen);
                let mut core = inner.core.lock().await;
                let terminals = core.fail_sessions_for_generation(
                    closed_gen,
                    REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                );
                {
                    let mut state = inner.fence.lock().unwrap();
                    state.pending_cleanups.insert(closed_gen);
                    state.active_sessions = core.active_session_ids();
                    notify_fence_if_idle(inner, &state);
                }
                SlowPathHandleCleanup::Recycle {
                    handle: taken,
                    reason: "closed_handle_cleanup",
                    terminals,
                }
            }
            None => SlowPathHandleCleanup::None,
        }
    };
    if let SlowPathHandleCleanup::Recycle {
        handle: old_handle,
        reason: recycle_reason,
        terminals,
    } = handle_cleanup
    {
        let recycled_gen = old_handle.connection_generation;
        if !terminals.is_empty() {
            emit_failed_generation_terminals(
                inner,
                Some(recycled_gen),
                REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                terminals,
            );
        }
        #[cfg(target_os = "windows")]
        log_windows_worker_diag(
            inner,
            "worker_recycled",
            diag_worker_recycled(recycled_gen, recycle_reason),
        );
        #[cfg(not(target_os = "windows"))]
        let _ = (recycled_gen, recycle_reason);
        let cleanup_ok = if let Some(ref p) = prepare {
            let rx = spawn_tracked_worker_cleanup(inner, old_handle, true);
            let mut auth_rx_cleanup = origin_auth_rx.clone();
            tokio::select! {
                _ = wait_for_origin_revoked(inner, origin_epoch, &mut auth_rx_cleanup) => {
                    return Err("session_revoked".to_string());
                }
                _ = tokio::time::sleep_until(p.initial_deadline) => {
                    return Err("initial_negotiation_budget_exceeded".to_string());
                }
                res = rx => res.unwrap_or(false),
            }
        } else {
            finalize_taken_worker_cleanup(inner, old_handle, true).await
        };
        if !cleanup_ok {
            return Err("worker_recycle_timeout".to_string());
        }
    }
    if !inner.fence.lock().unwrap().pending_cleanups.is_empty() {
        return Err("worker_cleanup_pending".to_string());
    }
    if prepare.as_ref().is_some_and(|p| Instant::now() >= p.initial_deadline) {
        return Err("initial_negotiation_budget_exceeded".to_string());
    }

    let gen_id = inner.conn_gen_seq.fetch_add(1, Ordering::AcqRel) + 1;
    let (event_tx, mut event_rx) = mpsc::unbounded_channel();
    let mut auth_rx_watch = origin_auth_rx.clone();
    let budget_sleep = async {
        if let Some(ref p) = prepare {
            tokio::time::sleep_until(p.initial_deadline).await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    let started = tokio::select! {
        _ = wait_for_origin_revoked(inner, origin_epoch, &mut auth_rx_watch) => {
            Err("session_revoked".to_string())
        }
        _ = budget_sleep => {
            Err("initial_negotiation_budget_exceeded".to_string())
        }
        res = inner.launcher.start_worker(gen_id, event_tx) => res,
    };

    let (handle, nonce) = match started {
        Ok(pair) => {
            if !is_origin_active(inner, origin_epoch, origin_auth_rx) {
                return Err(enqueue_abort_started_worker_cleanup(
                    inner,
                    pair.0,
                    "session_revoked",
                ));
            }
            if prepare.as_ref().is_some_and(|p| Instant::now() >= p.initial_deadline) {
                return Err(enqueue_abort_started_worker_cleanup(
                    inner,
                    pair.0,
                    "initial_negotiation_budget_exceeded",
                ));
            }
            pair
        }
        Err(e) => {
            return Err(e);
        }
    };

    *inner.worker_nonce.lock().await = nonce;
    let prep_result = {
        // Hold worker_handle -> core across initial access_state publish, handle install,
        // and atomic PREPARE admission (if any) so neither pause nor another PREPARE
        // can interleave between handle installation and track/send.
        let mut wh = inner.worker_handle.lock().await;
        let mut core = inner.core.lock().await;
        let paused_now = inner.access_paused.load(Ordering::SeqCst);
        if paused_now {
            let _ = handle.send(json!({
                "type": REMOTE_DESKTOP_LOCAL_ACCESS_STATE_MSG,
                "paused": true,
            }));
        }
        let conn_gen = handle.connection_generation;
        let worker_pid = handle.worker_pid;
        *wh = Some(handle);
        prepare.as_ref().map(|p| {
            let h = wh.as_ref().expect("worker handle just installed");
            (
                conn_gen,
                send_command_under_locks(
                    inner,
                    &mut core,
                    h,
                    p.cmd,
                    p.sid,
                    true,
                    p.has_prepare_reservation,
                    Some(p.received_at),
                    false,
                    conn_gen,
                    worker_pid,
                ),
            )
        })
    };

    let inner_ev = Arc::clone(inner);
    tokio::spawn(async move {
        while let Some(ev) = event_rx.recv().await {
            match ev {
                WorkerEvent::Line(line) => {
                    let expected_nonce = inner_ev.worker_nonce.lock().await.clone();
                    let outcome = {
                        let mut core = inner_ev.core.lock().await;
                        let out = core.push_inbound_line_for_generation(
                            &line,
                            expected_nonce.as_deref(),
                            Some(gen_id),
                        );
                        let ended_session = matches!(
                            out,
                            crate::remote_desktop::ipc::WorkerInboundOutcome::SilentCleanup
                        ) || matches!(
                            &out,
                            crate::remote_desktop::ipc::WorkerInboundOutcome::Forward(ref msg)
                                if msg.get("type").and_then(|v| v.as_str())
                                    == Some(REMOTE_DESKTOP_MSG_TERMINAL)
                        );
                        if ended_session {
                            sync_fence_active_sessions(&inner_ev, &core);
                        }
                        schedule_deferred_auto_init_if_unlocked(&inner_ev, &core);
                        out
                    };
                    match outcome {
                        crate::remote_desktop::ipc::WorkerInboundOutcome::Forward(msg) => {
                            #[cfg(target_os = "windows")]
                            {
                                let ftype = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");
                                let fsid = msg.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
                                if ftype == REMOTE_DESKTOP_MSG_ANSWER {
                                    log_windows_worker_diag(
                                        &inner_ev,
                                        "answer",
                                        diag_worker_answer(gen_id, fsid),
                                    );
                                } else if ftype == REMOTE_DESKTOP_MSG_TERMINAL {
                                    let freason =
                                        msg.get("reason").and_then(|v| v.as_str()).unwrap_or("");
                                    let fdetail = msg.get("detail").and_then(|v| v.as_str());
                                    log_windows_worker_diag(
                                        &inner_ev,
                                        "terminal",
                                        diag_terminal_with_detail(
                                            Some(gen_id),
                                            Some(fsid),
                                            freason,
                                            None,
                                            fdetail,
                                        ),
                                    );
                                }
                            }
                            send_current_outbound(&inner_ev, msg);
                        }
                        crate::remote_desktop::ipc::WorkerInboundOutcome::Crash(crash) => {
                            #[cfg(target_os = "windows")]
                            crate::remote_desktop::windows_session::append_worker_diagnostic_event(
                                &inner_ev.cfg.state_dir,
                                "crash_frame",
                                serde_json::json!({
                                    "connectionGeneration": gen_id,
                                    "workerPid": crash.pid,
                                    "exceptionCode": crash.exception_code,
                                    "module": crash.module,
                                    "moduleOffset": crash.module_offset,
                                }),
                            );
                            #[cfg(not(target_os = "windows"))]
                            let _ = crash;
                            cleanup_worker_generation_and_fail_sessions(
                                &inner_ev,
                                Some(gen_id),
                                REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                            )
                            .await;
                            break;
                        }
                        crate::remote_desktop::ipc::WorkerInboundOutcome::Diag(diag) => {
                            #[cfg(target_os = "windows")]
                            {
                                let mut obj = serde_json::Map::new();
                                obj.insert("connectionGeneration".to_string(), json!(gen_id));
                                obj.insert("workerEvent".to_string(), json!(diag.event));
                                if let Some(sid) = diag.session_id.as_deref() {
                                    obj.insert("sessionId".to_string(), json!(truncate_diag_token(sid)));
                                }
                                if let Some(detail) = diag.detail.as_deref() {
                                    obj.insert("detail".to_string(), json!(detail));
                                }
                                if let Value::Object(extra) = diag.fields {
                                    for (k, v) in extra {
                                        if !matches!(
                                            k.as_str(),
                                            "connectionGeneration" | "workerEvent" | "sessionId" | "detail"
                                        ) {
                                            obj.insert(k, v);
                                        }
                                    }
                                }
                                log_windows_worker_diag(
                                    &inner_ev,
                                    "worker_diag",
                                    Value::Object(obj),
                                );
                            }
                            #[cfg(not(target_os = "windows"))]
                            let _ = diag;
                        }
                        crate::remote_desktop::ipc::WorkerInboundOutcome::SilentCleanup => {}
                        crate::remote_desktop::ipc::WorkerInboundOutcome::Ignore => {
                            #[cfg(target_os = "windows")]
                            log_windows_ignored_worker_line(&inner_ev, gen_id, &line);
                        }
                    }
                }
                WorkerEvent::Disconnected(reason) => {
                    let term_reason = if reason == "protected_desktop" {
                        "protected_desktop"
                    } else {
                        REMOTE_DESKTOP_TERMINAL_WORKER_FAILED
                    };
                    #[cfg(target_os = "windows")]
                    crate::remote_desktop::windows_session::append_worker_diagnostic_event(
                        &inner_ev.cfg.state_dir,
                        "pipe_close",
                        serde_json::json!({
                            "connectionGeneration": gen_id,
                            "reason": reason,
                            "terminalReason": term_reason,
                        }),
                    );
                    cleanup_worker_generation_and_fail_sessions(
                        &inner_ev,
                        Some(gen_id),
                        term_reason,
                    )
                    .await;
                    break;
                }
            }
        }
    });

    Ok(prep_result)
}

async fn process_session_command(inner: &Arc<BridgeInner>, item: QueuedSessionItem) {
    let cmd = item.cmd;
    let msg_type = cmd.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let sid = cmd
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let rid = cmd
        .get("requestId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let cap = cmd
        .get("capability")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let is_teardown = matches!(
        msg_type,
        REMOTE_DESKTOP_MSG_STOP | REMOTE_DESKTOP_MSG_CANCEL
    );

    // Originating auth epoch must still be active before processing queued command.
    if !is_origin_active(inner, item.origin_epoch, &item.origin_auth_rx) {
        if item.has_prepare_reservation {
            release_prepare_reservation(inner, &sid);
        }
        return;
    }

    if !inner.feature_enabled || !inner.has_runnable_worker.load(Ordering::Acquire) {
        if item.has_prepare_reservation {
            release_prepare_reservation(inner, &sid);
        }
        if !is_teardown {
            if msg_type == REMOTE_DESKTOP_MSG_PREPARE {
                inner.core.lock().await.clear_emitted_terminal_session(&sid);
            }
            let already_emitted = msg_type != REMOTE_DESKTOP_MSG_PREPARE
                && inner.core.lock().await.is_terminal_emitted_session(&sid);
            if !already_emitted {
                #[cfg(target_os = "windows")]
                log_windows_worker_diag(
                    inner,
                    "terminal",
                    diag_terminal(
                        None,
                        Some(&sid),
                        REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE,
                        None,
                    ),
                );
                send_to_origin_if_active(
                    inner,
                    item.origin_epoch,
                    &item.origin_auth_rx,
                    &item.origin_out_tx,
                    make_terminal_message(
                        &rid,
                        &sid,
                        &cap,
                        REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE,
                        None,
                    ),
                );
                if msg_type == REMOTE_DESKTOP_MSG_PREPARE {
                    inner.core.lock().await.record_emitted_terminal_session(&sid);
                }
            }
        }
        return;
    }

    if msg_type == REMOTE_DESKTOP_MSG_PREPARE && inner.access_paused.load(Ordering::Acquire) {
        if item.has_prepare_reservation {
            release_prepare_reservation(inner, &sid);
        }
        inner.core.lock().await.clear_emitted_terminal_session(&sid);
        #[cfg(target_os = "windows")]
        log_windows_worker_diag(
            inner,
            "terminal",
            diag_terminal(
                None,
                Some(&sid),
                REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE,
                Some("access_paused"),
            ),
        );
        send_to_origin_if_active(
            inner,
            item.origin_epoch,
            &item.origin_auth_rx,
            &item.origin_out_tx,
            make_terminal_message(
                &rid,
                &sid,
                &cap,
                REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE,
                Some("access_paused"),
            ),
        );
        inner.core.lock().await.record_emitted_terminal_session(&sid);
        return;
    }

    let (conn_gen, send_outcome) = if msg_type == REMOTE_DESKTOP_MSG_PREPARE {
        let initial_budget = *inner.initial_negotiation_budget.lock().unwrap();
        let initial_deadline = item.received_at + initial_budget;
        match prepare_or_start_worker_locked(
            inner,
            item.origin_epoch,
            &item.origin_auth_rx,
            Some(PrepareSubmission {
                cmd: &cmd,
                sid: &sid,
                has_prepare_reservation: item.has_prepare_reservation,
                received_at: item.received_at,
                initial_deadline,
            }),
        )
        .await
        {
            Ok(Some(pair)) => pair,
            Ok(None) => {
                if item.has_prepare_reservation {
                    release_prepare_reservation(inner, &sid);
                }
                return;
            }
            Err(err) => {
                if item.has_prepare_reservation {
                    release_prepare_reservation(inner, &sid);
                }
                if err != "session_revoked" {
                    #[cfg(target_os = "windows")]
                    log_windows_worker_diag(
                        inner,
                        "terminal",
                        diag_terminal(None, Some(&sid), REMOTE_DESKTOP_TERMINAL_WORKER_FAILED, Some(&err)),
                    );
                    send_to_origin_if_active(
                        inner,
                        item.origin_epoch,
                        &item.origin_auth_rx,
                        &item.origin_out_tx,
                        make_terminal_message(
                            &rid,
                            &sid,
                            &cap,
                            REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                            Some(classify_worker_error_reason(&err)),
                        ),
                    );
                    inner.core.lock().await.record_emitted_terminal_session(&sid);
                    if err != "initial_negotiation_budget_exceeded" {
                        spawn_refresh_local_worker_state_async(inner);
                    }
                }
                return;
            }
        }
    } else {
        let wh = inner.worker_handle.lock().await;
        let Some(handle) = wh.as_ref().filter(|h| !h.is_closed()) else {
            drop(wh);
            if item.has_prepare_reservation {
                release_prepare_reservation(inner, &sid);
            }
            if !is_teardown && !inner.core.lock().await.is_terminal_emitted_session(&sid) {
                #[cfg(target_os = "windows")]
                log_windows_worker_diag(
                    inner,
                    "terminal",
                    diag_terminal(
                        None,
                        Some(&sid),
                        REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                        Some("worker_handle_closed"),
                    ),
                );
                send_to_origin_if_active(
                    inner,
                    item.origin_epoch,
                    &item.origin_auth_rx,
                    &item.origin_out_tx,
                    make_terminal_message(
                        &rid,
                        &sid,
                        &cap,
                        REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                        None,
                    ),
                );
            }
            return;
        };
        let conn_gen = handle.connection_generation;
        let worker_pid = handle.worker_pid;
        let mut core = inner.core.lock().await;
        let outcome = send_command_under_locks(
            inner,
            &mut core,
            handle,
            &cmd,
            &sid,
            false,
            item.has_prepare_reservation,
            None,
            is_teardown,
            conn_gen,
            worker_pid,
        );
        (conn_gen, outcome)
    };

    match send_outcome {
        Ok(true) => {
            if msg_type == REMOTE_DESKTOP_MSG_PREPARE {
                #[cfg(target_os = "windows")]
                log_windows_worker_diag(inner, "prepare_sent", diag_prepare_sent(conn_gen, &sid));
            }
        }
        Ok(false) => {
            if !is_teardown {
                #[cfg(target_os = "windows")]
                log_windows_worker_diag(
                    inner,
                    "terminal",
                    diag_terminal(
                        Some(conn_gen),
                        Some(&sid),
                        REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                        Some("commit_in_progress"),
                    ),
                );
                send_to_origin_if_active(
                    inner,
                    item.origin_epoch,
                    &item.origin_auth_rx,
                    &item.origin_out_tx,
                    make_terminal_message(
                        &rid,
                        &sid,
                        &cap,
                        REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                        Some("commit_in_progress"),
                    ),
                );
            }
        }
        Err(Err(reason)) => {
            if item.has_prepare_reservation {
                release_prepare_reservation(inner, &sid);
            }
            if reason != "access_paused" {
                #[cfg(target_os = "windows")]
                log_windows_worker_diag(
                    inner,
                    "validation_rejected",
                    diag_validation_rejected(
                        Some(conn_gen),
                        "track_command",
                        Some(msg_type),
                        reason,
                    ),
                );
            }
            if !is_teardown && reason != "session_stopping_terminal_emitted" {
                let term_reason = if reason == "access_paused" {
                    REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE
                } else {
                    REMOTE_DESKTOP_TERMINAL_WORKER_FAILED
                };
                #[cfg(target_os = "windows")]
                log_windows_worker_diag(
                    inner,
                    "terminal",
                    diag_terminal(Some(conn_gen), Some(&sid), term_reason, Some(reason)),
                );
                send_to_origin_if_active(
                    inner,
                    item.origin_epoch,
                    &item.origin_auth_rx,
                    &item.origin_out_tx,
                    make_terminal_message(
                        &rid,
                        &sid,
                        &cap,
                        term_reason,
                        Some(reason),
                    ),
                );
                if msg_type == REMOTE_DESKTOP_MSG_PREPARE {
                    inner.core.lock().await.record_emitted_terminal_session(&sid);
                }
            }
        }
        Err(Ok(err)) => {
            let term_reason = if err == "protected_desktop" {
                "protected_desktop"
            } else {
                REMOTE_DESKTOP_TERMINAL_WORKER_FAILED
            };
            if !is_teardown {
                #[cfg(target_os = "windows")]
                log_windows_worker_diag(
                    inner,
                    "terminal",
                    diag_terminal(Some(conn_gen), Some(&sid), term_reason, Some(&err)),
                );
                send_to_origin_if_active(
                    inner,
                    item.origin_epoch,
                    &item.origin_auth_rx,
                    &item.origin_out_tx,
                    make_terminal_message(
                        &rid,
                        &sid,
                        &cap,
                        term_reason,
                        Some(&err),
                    ),
                );
            }
            cleanup_worker_generation_and_fail_sessions(
                inner,
                Some(conn_gen),
                term_reason,
            )
            .await;
        }
    }
}

fn trigger_install(
    inner: Arc<BridgeInner>,
    origin_epoch: u64,
    origin_auth_rx: watch::Receiver<bool>,
    origin_out_tx: mpsc::UnboundedSender<Value>,
) {
    if !is_origin_active(&inner, origin_epoch, &origin_auth_rx) {
        return;
    }
    if !inner.feature_enabled {
        send_to_origin_if_active(
            &inner,
            origin_epoch,
            &origin_auth_rx,
            &origin_out_tx,
            json!({
                "type": REMOTE_DESKTOP_INSTALL_MSG_STATE,
                "state": REMOTE_DESKTOP_INSTALL_STATE_FAILED,
                "error": REMOTE_DESKTOP_INSTALL_ERROR_UNSUPPORTED_PLATFORM,
            }),
        );
        return;
    }
    if inner
        .install_in_flight
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    tokio::spawn(async move {
        send_to_origin_if_active(
            &inner,
            origin_epoch,
            &origin_auth_rx,
            &origin_out_tx,
            json!({
                "type": REMOTE_DESKTOP_INSTALL_MSG_STATE,
                "state": REMOTE_DESKTOP_INSTALL_STATE_DOWNLOADING,
            }),
        );
        let outcome =
            run_install_or_refresh_locked(&inner, origin_epoch, &origin_auth_rx).await;
        inner.install_in_flight.store(false, Ordering::Release);
        {
            let state = inner.fence.lock().unwrap();
            notify_fence_if_idle(&inner, &state);
        }
        if !is_origin_active(&inner, origin_epoch, &origin_auth_rx) {
            return;
        }
        if (outcome.updated || outcome.reason == "worker_current")
            && (!inner.has_platform_launcher || inner.has_runnable_worker.load(Ordering::Acquire))
        {
            send_to_origin_if_active(
                &inner,
                origin_epoch,
                &origin_auth_rx,
                &origin_out_tx,
                json!({
                    "type": REMOTE_DESKTOP_INSTALL_MSG_STATE,
                    "state": REMOTE_DESKTOP_INSTALL_STATE_INSTALLED,
                }),
            );
        } else {
            let err_code = outcome.install_error_code.unwrap_or(
                if outcome.updated || outcome.reason == "worker_current" {
                    REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED
                } else {
                    REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED
                },
            );
            send_to_origin_if_active(
                &inner,
                origin_epoch,
                &origin_auth_rx,
                &origin_out_tx,
                json!({
                    "type": REMOTE_DESKTOP_INSTALL_MSG_STATE,
                    "state": REMOTE_DESKTOP_INSTALL_STATE_FAILED,
                    "error": err_code,
                }),
            );
        }
    });
}

fn trigger_refresh(
    inner: Arc<BridgeInner>,
    payload: &Value,
    origin_epoch: u64,
    origin_auth_rx: watch::Receiver<bool>,
    origin_out_tx: mpsc::UnboundedSender<Value>,
) {
    if !is_origin_active(&inner, origin_epoch, &origin_auth_rx) {
        return;
    }
    let attempt_id = payload
        .get("attemptId")
        .and_then(|v| v.as_str())
        .filter(|s| {
            (8..=128).contains(&s.len())
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    if !inner.feature_enabled {
        send_to_origin_if_active(
            &inner,
            origin_epoch,
            &origin_auth_rx,
            &origin_out_tx,
            json!({
                "type": CONTROLLED_NODE_WORKER_REFRESH_MSG_STATUS,
                "attemptId": attempt_id,
                "phase": WORKER_REFRESH_PHASE_FAILED,
                "reason": "feature_disabled",
                "recordedAt": now_epoch_ms(),
            }),
        );
        return;
    }

    if !inner.fence.lock().unwrap().is_completely_idle() {
        send_to_origin_if_active(
            &inner,
            origin_epoch,
            &origin_auth_rx,
            &origin_out_tx,
            json!({
                "type": CONTROLLED_NODE_WORKER_REFRESH_MSG_STATUS,
                "attemptId": attempt_id,
                "phase": WORKER_REFRESH_PHASE_DEFERRED,
                "reason": "worker_busy",
                "recordedAt": now_epoch_ms(),
            }),
        );
        return;
    }

    if inner
        .install_in_flight
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        send_to_origin_if_active(
            &inner,
            origin_epoch,
            &origin_auth_rx,
            &origin_out_tx,
            json!({
                "type": CONTROLLED_NODE_WORKER_REFRESH_MSG_STATUS,
                "attemptId": attempt_id,
                "phase": WORKER_REFRESH_PHASE_DEFERRED,
                "reason": "refresh_in_progress",
                "recordedAt": now_epoch_ms(),
            }),
        );
        return;
    }

    if !inner.fence.lock().unwrap().is_completely_idle() {
        inner.install_in_flight.store(false, Ordering::Release);
        {
            let state = inner.fence.lock().unwrap();
            notify_fence_if_idle(&inner, &state);
        }
        send_to_origin_if_active(
            &inner,
            origin_epoch,
            &origin_auth_rx,
            &origin_out_tx,
            json!({
                "type": CONTROLLED_NODE_WORKER_REFRESH_MSG_STATUS,
                "attemptId": attempt_id,
                "phase": WORKER_REFRESH_PHASE_DEFERRED,
                "reason": "worker_busy",
                "recordedAt": now_epoch_ms(),
            }),
        );
        return;
    }

    tokio::spawn(async move {
        send_to_origin_if_active(
            &inner,
            origin_epoch,
            &origin_auth_rx,
            &origin_out_tx,
            json!({
                "type": CONTROLLED_NODE_WORKER_REFRESH_MSG_STATUS,
                "attemptId": attempt_id,
                "phase": WORKER_REFRESH_PHASE_STARTED,
                "recordedAt": now_epoch_ms(),
            }),
        );

        let outcome =
            run_install_or_refresh_locked(&inner, origin_epoch, &origin_auth_rx).await;
        inner.install_in_flight.store(false, Ordering::Release);
        {
            let state = inner.fence.lock().unwrap();
            notify_fence_if_idle(&inner, &state);
        }

        if !is_origin_active(&inner, origin_epoch, &origin_auth_rx) {
            return;
        }

        let phase = if outcome.updated || outcome.reason == "worker_current" {
            WORKER_REFRESH_PHASE_SUCCEEDED
        } else if outcome.reason == "worker_busy" {
            WORKER_REFRESH_PHASE_DEFERRED
        } else {
            WORKER_REFRESH_PHASE_FAILED
        };
        let mut status = json!({
            "type": CONTROLLED_NODE_WORKER_REFRESH_MSG_STATUS,
            "attemptId": attempt_id,
            "phase": phase,
            "recordedAt": now_epoch_ms(),
        });
        if let Some(obj) = status.as_object_mut() {
            if let Some(ref iv) = outcome.installed_version {
                obj.insert("installedVersion".to_string(), json!(iv));
            }
            if let Some(ref tv) = outcome.target_version {
                obj.insert("targetVersion".to_string(), json!(tv));
            }
            if let Some(ref sha) = outcome.artifact_sha256 {
                obj.insert("artifactSha256".to_string(), json!(sha));
            }
            if phase != WORKER_REFRESH_PHASE_SUCCEEDED || outcome.reason == "worker_current" {
                obj.insert(
                    "reason".to_string(),
                    json!(outcome.reason.chars().take(256).collect::<String>()),
                );
            }
        }
        send_to_origin_if_active(
            &inner,
            origin_epoch,
            &origin_auth_rx,
            &origin_out_tx,
            status,
        );
    });
}

async fn run_install_or_refresh_locked(
    inner: &Arc<BridgeInner>,
    origin_epoch: u64,
    origin_auth_rx: &watch::Receiver<bool>,
) -> WorkerInstallOutcome {
    let state_dir = inner.cfg.state_dir.clone();
    let feature_enabled = inner.feature_enabled;
    let override_exe = inner.override_exe.clone();

    let current_sha = inner.worker_telemetry.lock().unwrap().1.clone();

    let outcome = run_install_or_refresh_locked_with(
        inner,
        origin_epoch,
        origin_auth_rx,
        cfg!(target_os = "linux"),
        move |cred, current_ver, cancel_cb| {
            let sd = state_dir.clone();
            let sha = current_sha.clone();
            async move {
                install_or_refresh_platform_worker_cancellable_with_sha256(
                    &sd,
                    &cred,
                    current_ver.as_deref(),
                    sha.as_deref(),
                    &|| cancel_cb(),
                )
                .await
            }
        },
        move |worker_path, cancel_ctx| async move {
            #[cfg(target_os = "linux")]
            {
                ensure_linux_desktop_if_needed_cancellable(worker_path.as_deref(), cancel_ctx).await
            }
            #[cfg(not(target_os = "linux"))]
            {
                let _ = (worker_path, cancel_ctx);
                None
            }
        },
        move || {
            discover_installed_worker_state(&inner.cfg.state_dir, feature_enabled, override_exe.as_deref())
                .executable_path
        },
    )
    .await;
    #[cfg(target_os = "macos")]
    if outcome.install_error_code.is_none()
        && outcome.installed_version.is_some()
        && inner.override_exe.is_none()
    {
        tokio::spawn(async {
            let _ = crate::macos_privacy::consume_queued_macos_permission_onboarding().await;
        });
    }
    outcome
}

async fn await_with_origin_revoke<T, Fut>(
    inner: &Arc<BridgeInner>,
    origin_epoch: u64,
    revoke_watch: &mut watch::Receiver<bool>,
    cancel_flag: &AtomicBool,
    fut: Fut,
) -> Result<T, T>
where
    Fut: std::future::Future<Output = T>,
{
    let mut pinned = std::pin::pin!(fut);
    tokio::select! {
        res = &mut pinned => Ok(res),
        _ = wait_for_origin_revoked(inner, origin_epoch, revoke_watch) => {
            cancel_flag.store(true, Ordering::Release);
            // Wait for bounded teardown / privilege-boundary check to finish before releasing sidecar commit,
            // returning the completed future output so local unconfirmed-termination diagnostics are preserved.
            Err((&mut pinned).await)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_install_or_refresh_locked_with<
    FInstall,
    FutInstall,
    FEnsureDesktop,
    FutEnsureDesktop,
    FDiscoverExe,
>(
    inner: &Arc<BridgeInner>,
    origin_epoch: u64,
    origin_auth_rx: &watch::Receiver<bool>,
    is_linux: bool,
    install_worker: FInstall,
    ensure_linux_desktop: FEnsureDesktop,
    discover_worker_exe: FDiscoverExe,
) -> WorkerInstallOutcome
where
    FInstall: FnMut(
        ControlledNodeCredential,
        Option<String>,
        Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> FutInstall,
    FutInstall: std::future::Future<Output = WorkerInstallOutcome>,
    FEnsureDesktop: FnMut(Option<PathBuf>, WorkerInstallCancelContext) -> FutEnsureDesktop,
    FutEnsureDesktop: std::future::Future<Output = Option<LinuxDesktopProvisionResult>>,
    FDiscoverExe: Fn() -> Option<PathBuf>,
{
    run_install_or_refresh_locked_with_diag(
        inner,
        origin_epoch,
        origin_auth_rx,
        is_linux,
        install_worker,
        ensure_linux_desktop,
        discover_worker_exe,
        |msg| eprintln!("{msg}"),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn run_install_or_refresh_locked_with_diag<
    FInstall,
    FutInstall,
    FEnsureDesktop,
    FutEnsureDesktop,
    FDiscoverExe,
    FLog,
>(
    inner: &Arc<BridgeInner>,
    origin_epoch: u64,
    origin_auth_rx: &watch::Receiver<bool>,
    is_linux: bool,
    mut install_worker: FInstall,
    mut ensure_linux_desktop: FEnsureDesktop,
    discover_worker_exe: FDiscoverExe,
    mut log_warning: FLog,
) -> WorkerInstallOutcome
where
    FInstall: FnMut(
        ControlledNodeCredential,
        Option<String>,
        Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> FutInstall,
    FutInstall: std::future::Future<Output = WorkerInstallOutcome>,
    FEnsureDesktop: FnMut(Option<PathBuf>, WorkerInstallCancelContext) -> FutEnsureDesktop,
    FutEnsureDesktop: std::future::Future<Output = Option<LinuxDesktopProvisionResult>>,
    FDiscoverExe: Fn() -> Option<PathBuf>,
    FLog: FnMut(&str),
{
    let current_ver = inner.installed_version.lock().await.clone();
    let cred = inner.cred.lock().await.clone();

    if !inner.feature_enabled {
        return WorkerInstallOutcome {
            updated: false,
            installed_version: current_ver,
            target_version: None,
            artifact_sha256: None,
            reason: "feature_disabled".to_string(),
            install_error_code: Some(REMOTE_DESKTOP_INSTALL_ERROR_UNSUPPORTED_PLATFORM),
        };
    }

    if !is_origin_active(inner, origin_epoch, origin_auth_rx) {
        return WorkerInstallOutcome {
            updated: false,
            installed_version: current_ver,
            target_version: None,
            artifact_sha256: None,
            reason: "session_revoked".to_string(),
            install_error_code: Some(REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED),
        };
    }

    if !try_acquire_sidecar_commit(inner) {
        return WorkerInstallOutcome {
            updated: false,
            installed_version: current_ver,
            target_version: None,
            artifact_sha256: None,
            reason: "worker_busy".to_string(),
            install_error_code: Some(REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED),
        };
    }

    // Stop idle worker cleanly before swapping binaries on disk
    if let Some(handle) = inner.worker_handle.lock().await.take() {
        let gen_id = handle.connection_generation;
        clear_dirty_recycle_candidate(inner, gen_id);
        inner.fence.lock().unwrap().pending_cleanups.insert(gen_id);
        if !finalize_taken_worker_cleanup(inner, handle, true).await {
            release_sidecar_commit(inner);
            return WorkerInstallOutcome {
                updated: false,
                installed_version: current_ver,
                target_version: None,
                artifact_sha256: None,
                reason: "worker_shutdown_timeout".to_string(),
                install_error_code: Some(REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED),
            };
        }
    }

    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancel_inner = Arc::clone(inner);
    let cancel_flag_cb = Arc::clone(&cancel_flag);
    let cancel_auth_rx = origin_auth_rx.clone();
    let is_cancelled: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(move || {
        cancel_flag_cb.load(Ordering::Acquire)
            || !is_origin_active(&cancel_inner, origin_epoch, &cancel_auth_rx)
    });

    let desktop_cancel_ctx = WorkerInstallCancelContext::new(Arc::clone(&cancel_flag), None);
    let mut revoke_watch = origin_auth_rx.clone();
    let revoked_outcome = |target_version: Option<String>, artifact_sha256: Option<String>| {
        WorkerInstallOutcome {
            updated: false,
            installed_version: current_ver.clone(),
            target_version,
            artifact_sha256,
            reason: "session_revoked".to_string(),
            install_error_code: Some(REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED),
        }
    };

    let mut outcome = match await_with_origin_revoke(
        inner,
        origin_epoch,
        &mut revoke_watch,
        &cancel_flag,
        install_worker(cred.clone(), current_ver.clone(), Arc::clone(&is_cancelled)),
    )
    .await
    {
        Ok(res) => res,
        Err(_) => {
            release_sidecar_commit(inner);
            return revoked_outcome(None, None);
        }
    };

    if is_linux && is_origin_active(inner, origin_epoch, origin_auth_rx) {
        if outcome.reason == "linux_worker_missing_shared_libs" {
            let prov_opt = match await_with_origin_revoke(
                inner,
                origin_epoch,
                &mut revoke_watch,
                &cancel_flag,
                ensure_linux_desktop(None, desktop_cancel_ctx.clone()),
            )
            .await
            {
                Ok(res) => res,
                Err(cancelled_prov) => {
                    handle_revoked_linux_desktop_provision(cancelled_prov, &mut log_warning);
                    release_sidecar_commit(inner);
                    return revoked_outcome(outcome.target_version, outcome.artifact_sha256);
                }
            };
            match prov_opt {
                Some(LinuxDesktopProvisionResult::Ok { user }) => {
                    eprintln!(
                        "imcodes-edge: provisioned headless Linux desktop session for user {user}; retrying worker verification"
                    );
                    if is_origin_active(inner, origin_epoch, origin_auth_rx) {
                        outcome = match await_with_origin_revoke(
                            inner,
                            origin_epoch,
                            &mut revoke_watch,
                            &cancel_flag,
                            install_worker(cred, current_ver.clone(), Arc::clone(&is_cancelled)),
                        )
                        .await
                        {
                            Ok(res) => res,
                            Err(_) => {
                                release_sidecar_commit(inner);
                                return revoked_outcome(
                                    outcome.target_version,
                                    outcome.artifact_sha256,
                                );
                            }
                        };
                    }
                }
                Some(LinuxDesktopProvisionResult::Err { reason, detail }) => {
                    log_warning(&format_linux_desktop_provision_warning(
                        reason,
                        detail.as_deref(),
                    ));
                }
                None => {}
            }
        } else if outcome.updated || outcome.reason == "worker_current" {
            let exe_path = discover_worker_exe();
            let prov_opt = match await_with_origin_revoke(
                inner,
                origin_epoch,
                &mut revoke_watch,
                &cancel_flag,
                ensure_linux_desktop(exe_path, desktop_cancel_ctx),
            )
            .await
            {
                Ok(res) => res,
                Err(cancelled_prov) => {
                    handle_revoked_linux_desktop_provision(cancelled_prov, &mut log_warning);
                    release_sidecar_commit(inner);
                    return revoked_outcome(outcome.target_version, outcome.artifact_sha256);
                }
            };
            match prov_opt {
                Some(LinuxDesktopProvisionResult::Ok { user }) => {
                    eprintln!(
                        "imcodes-edge: provisioned headless Linux desktop session for user {user}"
                    );
                }
                Some(LinuxDesktopProvisionResult::Err { reason, detail }) => {
                    log_warning(&format_linux_desktop_provision_warning(
                        reason,
                        detail.as_deref(),
                    ));
                }
                None => {}
            }
        }
    }

    if (outcome.updated || outcome.reason == "worker_current")
        && is_origin_active(inner, origin_epoch, origin_auth_rx)
    {
        inner.refresh_seq.fetch_add(1, Ordering::AcqRel);
        *inner.installed_version.lock().await = outcome.installed_version.clone();
        *inner.worker_telemetry.lock().unwrap() = (
            outcome.installed_version.clone(),
            outcome.artifact_sha256.clone(),
        );
        refresh_local_worker_state_inner(inner);
    }

    release_sidecar_commit(inner);
    outcome
}

fn handle_revoked_linux_desktop_provision(
    cancelled_prov: Option<LinuxDesktopProvisionResult>,
    log_warning: &mut impl FnMut(&str),
) {
    if let Some(LinuxDesktopProvisionResult::Err {
        reason: crate::remote_desktop::linux_desktop::LinuxDesktopProvisionFailure::TerminationUnconfirmed,
        detail,
    }) = cancelled_prov
    {
        log_warning(&format_linux_desktop_provision_warning(
            crate::remote_desktop::linux_desktop::LinuxDesktopProvisionFailure::TerminationUnconfirmed,
            detail.as_deref(),
        ));
    }
}

fn format_linux_desktop_provision_warning(
    reason: crate::remote_desktop::linux_desktop::LinuxDesktopProvisionFailure,
    detail: Option<&str>,
) -> String {
    match detail {
        Some(d) if !d.is_empty() => {
            format!(
                "imcodes-edge: warning: headless Linux desktop provisioning failed ({}): {d}",
                reason.as_str()
            )
        }
        _ => {
            format!(
                "imcodes-edge: warning: headless Linux desktop provisioning unavailable ({})",
                reason.as_str()
            )
        }
    }
}

impl RemoteDesktopBridge for EdgeRemoteDesktopBridge {
    fn capabilities(&self) -> Vec<String> {
        let paused = self.inner.access_paused.load(Ordering::Acquire);
        let mut out = Vec::new();
        for c in self.inner.capabilities.lock().unwrap().iter() {
            if paused
                && c != REMOTE_DESKTOP_INSTALLABLE_CAPABILITY
                && c != REMOTE_DESKTOP_MACOS_INSTALLABLE_CAPABILITY
                && c != REMOTE_DESKTOP_CONFIGURING_CAPABILITY
            {
                continue;
            }
            if !out.contains(c) && out.len() < 24 {
                out.push(c.clone());
            }
        }
        if paused
            && !out
                .iter()
                .any(|c| c == REMOTE_DESKTOP_ACCESS_PAUSED_CAPABILITY)
            && out.len() < 24
        {
            out.push(REMOTE_DESKTOP_ACCESS_PAUSED_CAPABILITY.to_string());
        }
        out
    }

    fn attach_kvm_plugin(&self, kvm: Arc<crate::kvm::KvmPlugin>) {
        let launcher = crate::kvm::webrtc_worker::KvmWorkerLauncher::new(Arc::clone(&kvm));
        #[cfg(unix)]
        let launcher =
            launcher.with_unlock_secret_dir(self.inner.cfg.state_dir.join(MACOS_UNLOCK_SECRET_DIR));
        let launcher = Arc::new(launcher);
        {
            let _apply_guard = self.inner.refresh_apply_lock.lock().unwrap();
            *self.inner.kvm_launcher.lock().unwrap() = Some(launcher);
            sync_effective_capabilities_locked(&self.inner);
        }
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            let mut rx = kvm.capability_watch();
            let inner = Arc::clone(&self.inner);
            rt.spawn(async move {
                while rx.changed().await.is_ok() {
                    if inner.shutting_down.load(Ordering::Acquire) {
                        break;
                    }
                    let _apply_guard = inner.refresh_apply_lock.lock().unwrap();
                    sync_effective_capabilities_locked(&inner);
                }
            });
        }
    }

    fn is_upgrade_blocked(&self) -> bool {
        self.inner.install_in_flight.load(Ordering::Acquire)
            || self.inner.fence.lock().unwrap().is_upgrade_blocked()
    }

    fn installed_worker_telemetry(&self) -> (Option<String>, Option<String>) {
        self.inner.worker_telemetry.lock().unwrap().clone()
    }

    fn try_begin_node_upgrade_commit(&self) -> bool {
        let mut state = self.inner.fence.lock().unwrap();
        if !state.is_completely_idle() {
            return false;
        }
        state.node_upgrade_commit_active = true;
        if self.inner.install_in_flight.load(Ordering::Acquire) {
            state.node_upgrade_commit_active = false;
            return false;
        }
        true
    }

    fn end_node_upgrade_commit(&self) {
        let mut state = self.inner.fence.lock().unwrap();
        state.node_upgrade_commit_active = false;
        notify_fence_if_idle(&self.inner, &state);
    }

    fn on_authenticated(
        &self,
        out_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        {
            let cs = self.inner.control_state.lock().unwrap();
            let current_epoch = self.inner.auth_epoch.load(Ordering::Acquire);
            if let Some(ref existing) = cs.outbound {
                if !self.inner.shutting_down.load(Ordering::Acquire)
                    && existing.epoch == current_epoch
                    && *auth_rx.borrow()
                    && existing.tx.same_channel(&out_tx)
                    && existing.auth_rx.same_channel(&auth_rx)
                {
                    // Same-generation confirmation (e.g. routine heartbeat_ack): keep auth_epoch
                    // untouched so in-flight RD/install operations are not invalidated.
                    drop(cs);
                    let inner = Arc::clone(&self.inner);
                    tokio::spawn(async move {
                        let mut core = inner.core.lock().await;
                        core.clear_disconnect_grace();
                    });
                    return;
                }
            }
        }
        reset_control_plane_connection(&self.inner, Some((out_tx, auth_rx)), "reauthenticated");
        let inner = Arc::clone(&self.inner);
        tokio::spawn(async move {
            let mut core = inner.core.lock().await;
            core.clear_disconnect_grace();
        });
    }

    fn on_disconnected(&self) {
        reset_control_plane_connection(&self.inner, None, "disconnected");
        let inner = Arc::clone(&self.inner);
        tokio::spawn(async move {
            let mut core = inner.core.lock().await;
            core.arm_disconnect_grace(Instant::now());
        });
    }

    fn on_auth_revoked(&self) {
        reset_control_plane_connection(&self.inner, None, "auth_revoked");
        {
            let mut state = self.inner.fence.lock().unwrap();
            if !state.prepare_counts.is_empty()
                || !state.active_sessions.is_empty()
                || !state.pending_cleanups.is_empty()
                || self
                    .inner
                    .worker_handle
                    .try_lock()
                    .is_ok_and(|g| g.is_some())
            {
                state.revoking_cleanup = true;
            }
        }
        let bridge = self.clone();
        tokio::spawn(async move {
            bridge
                .terminate_all_sessions(REMOTE_DESKTOP_TERMINAL_AUTHORITY_REVOKED)
                .await;
        });
    }

    fn capability_watch(&self) -> Option<watch::Receiver<u64>> {
        Some(self.inner.cap_version_rx.clone())
    }

    fn upgrade_fence_watch(&self) -> Option<watch::Receiver<u64>> {
        Some(self.inner.fence_clear_rx.clone())
    }

    fn shutdown(&self) {
        let bridge = self.clone();
        tokio::spawn(async move {
            EdgeRemoteDesktopBridge::shutdown(&bridge).await;
        });
    }

    fn shutdown_for_upgrade(&self) -> futures_util::future::BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            self.shutdown_for_upgrade_checked().await
        })
    }

    fn cancel_upgrade_shutdown(&self) {
        self.cancel_upgrade_shutdown_impl();
    }

    fn dispatch_command(
        &self,
        msg_type: &str,
        payload: &Value,
        out_tx: &mpsc::UnboundedSender<Value>,
        auth_rx: &watch::Receiver<bool>,
    ) -> bool {
        let origin_epoch = {
            let cs = self.inner.control_state.lock().unwrap();
            let current_epoch = self.inner.auth_epoch.load(Ordering::Acquire);
            match cs.outbound.as_ref() {
                Some(b)
                    if !self.inner.shutting_down.load(Ordering::Acquire)
                        && b.epoch == current_epoch
                        && *auth_rx.borrow()
                        && b.tx.same_channel(out_tx)
                        && b.auth_rx.same_channel(auth_rx) =>
                {
                    b.epoch
                }
                _ => 0,
            }
        };
        if origin_epoch == 0 {
            return msg_type.starts_with("remote_desktop.")
                || msg_type == CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST
                || msg_type == CONTROLLED_NODE_AUTO_UNLOCK_MSG;
        }

        if msg_type == REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT
            || msg_type == REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE
        {
            self.handle_node_context(payload, origin_epoch);
            return true;
        }

        if msg_type == CONTROLLED_NODE_AUTO_UNLOCK_MSG {
            self.handle_auto_unlock(payload, origin_epoch, auth_rx.clone(), out_tx.clone());
            return true;
        }

        if msg_type == REMOTE_DESKTOP_INSTALL_MSG_REQUEST {
            trigger_install(
                Arc::clone(&self.inner),
                origin_epoch,
                auth_rx.clone(),
                out_tx.clone(),
            );
            return true;
        }
        if msg_type == CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST {
            trigger_refresh(
                Arc::clone(&self.inner),
                payload,
                origin_epoch,
                auth_rx.clone(),
                out_tx.clone(),
            );
            return true;
        }
        if msg_type == REMOTE_DESKTOP_PERMISSION_MSG_REQUEST {
            return true;
        }
        if msg_type == REMOTE_DESKTOP_CONSENT_MSG_REQUEST {
            self.handle_consent_request(payload, origin_epoch, auth_rx, out_tx);
            return true;
        }
        if msg_type == REMOTE_DESKTOP_CONSENT_MSG_CANCEL {
            self.handle_consent_cancel(payload, origin_epoch);
            return true;
        }
        if msg_type == REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE {
            self.handle_local_password_state(payload, origin_epoch);
            return true;
        }
        if !msg_type.starts_with("remote_desktop.") {
            return false;
        }

        if let Err(reason) = validate_daemon_command(payload) {
            #[cfg(target_os = "windows")]
            log_windows_worker_diag(
                &self.inner,
                "validation_rejected",
                diag_validation_rejected(
                    None,
                    "daemon_command",
                    Some(msg_type),
                    reason,
                ),
            );
            eprintln!(
                "{}",
                crate::remote_desktop::format_rejected_remote_desktop_command_log(msg_type, reason)
            );
            if let Some(term) = protocol_error_terminal(payload) {
                #[cfg(target_os = "windows")]
                {
                    let term_reason = term
                        .get("reason")
                        .and_then(|v| v.as_str())
                        .unwrap_or("protocol_error");
                    log_windows_worker_diag(
                        &self.inner,
                        "terminal",
                        diag_terminal(None, None, term_reason, Some(reason)),
                    );
                }
                send_to_origin_if_active(&self.inner, origin_epoch, auth_rx, out_tx, term);
            }
            return true;
        }

        let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
        let rid = payload["requestId"].as_str().unwrap_or("").to_string();
        let cap = payload["capability"].as_str().unwrap_or("").to_string();
        let is_prepare = msg_type == REMOTE_DESKTOP_MSG_PREPARE;
        if is_prepare && self.inner.access_paused.load(Ordering::Acquire) {
            #[cfg(target_os = "windows")]
            log_windows_worker_diag(
                &self.inner,
                "terminal",
                diag_terminal(
                    None,
                    Some(&sid),
                    REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE,
                    Some("access_paused"),
                ),
            );
            send_to_origin_if_active(
                &self.inner,
                origin_epoch,
                auth_rx,
                out_tx,
                make_terminal_message(
                    &rid,
                    &sid,
                    &cap,
                    REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE,
                    Some("access_paused"),
                ),
            );
            return true;
        }
        if is_prepare && !try_enter_prepare(&self.inner, &sid) {
            #[cfg(target_os = "windows")]
            log_windows_worker_diag(
                &self.inner,
                "terminal",
                diag_terminal(
                    None,
                    Some(&sid),
                    REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                    Some("commit_in_progress"),
                ),
            );
            send_to_origin_if_active(
                &self.inner,
                origin_epoch,
                auth_rx,
                out_tx,
                make_terminal_message(
                    &rid,
                    &sid,
                    &cap,
                    REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                    Some("commit_in_progress"),
                ),
            );
            return true;
        }

        let normalized_cmd = crate::remote_desktop::normalize_daemon_command_for_worker(payload.clone());
        enqueue_session_command_sync(
            &self.inner,
            sid,
            QueuedSessionItem {
                cmd: normalized_cmd,
                has_prepare_reservation: is_prepare,
                received_at: Instant::now(),
                origin_epoch,
                origin_auth_rx: auth_rx.clone(),
                origin_out_tx: out_tx.clone(),
            },
        );
        true
    }

    fn local_status_snapshot(
        &self,
    ) -> futures_util::future::BoxFuture<'_, LocalRemoteDesktopStatusSnapshot> {
        Box::pin(async move { self.status_snapshot().await })
    }

    fn try_run_when_idle_sync(
        &self,
        action: Box<dyn FnOnce() -> Result<(), crate::extension::TryRunIdleError> + Send>,
    ) -> futures_util::future::BoxFuture<'_, Result<(), crate::extension::TryRunIdleError>> {
        Box::pin(async move {
            let core = self.inner.core.lock().await;
            let fence = self.inner.fence.lock().unwrap();
            if !core.active_connections_snapshot().is_empty()
                || !fence.prepare_counts.is_empty()
                || !fence.active_sessions.is_empty()
            {
                return Err(crate::extension::TryRunIdleError::ActiveSession);
            }
            action()
        })
    }

    fn set_local_access_paused(
        &self,
        paused: bool,
    ) -> futures_util::future::BoxFuture<'_, Result<(), String>> {
        Box::pin(async move { self.set_paused(paused).await })
    }

    fn stop_all_local_sessions(&self) -> futures_util::future::BoxFuture<'_, Result<(), String>> {
        Box::pin(async move { self.stop_all().await })
    }

    fn disconnect_local_session(
        &self,
        public_id: &str,
    ) -> futures_util::future::BoxFuture<'_, Result<bool, String>> {
        let public_id = public_id.to_string();
        Box::pin(async move { self.disconnect(&public_id).await })
    }

    fn record_local_ui_poll(&self) {
        self.record_local_ui_poll_impl();
    }

    fn respond_local_consent(
        &self,
        approval_id: &str,
        decision: &str,
    ) -> futures_util::future::BoxFuture<'_, Result<bool, String>> {
        let approval_id = approval_id.to_string();
        let decision = decision.to_string();
        Box::pin(async move {
            self.respond_local_consent_impl(&approval_id, &decision)
                .await
        })
    }

    fn set_local_password(
        &self,
        password: String,
        policy: String,
    ) -> futures_util::future::BoxFuture<'_, Result<LocalPanelPasswordState, String>> {
        Box::pin(async move { self.set_local_password_impl(password, policy).await })
    }

    fn clear_local_password(
        &self,
    ) -> futures_util::future::BoxFuture<'_, Result<LocalPanelPasswordState, String>> {
        Box::pin(async move { self.clear_local_password_impl().await })
    }

    fn reveal_local_password(
        &self,
    ) -> futures_util::future::BoxFuture<'_, Result<(String, Option<u64>), String>> {
        Box::pin(async move { self.reveal_local_password_live_impl().await })
    }
}

#[cfg(test)]
#[path = "tests/bridge/mod.rs"]
mod tests;
