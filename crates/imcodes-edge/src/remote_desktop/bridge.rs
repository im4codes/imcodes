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
mod tests {
    use super::*;
    use crate::remote_desktop::{
        REMOTE_DESKTOP_MSG_ANSWER, REMOTE_DESKTOP_MSG_MODE_STATE, REMOTE_DESKTOP_MSG_OFFER,
        REMOTE_DESKTOP_WORKER_CRASH_TYPE,
    };
    use crate::remote_desktop::ipc::{
        frame_jsonl, read_bounded_jsonl_line, WorkerSessionHandle,
        REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES,
    };
    use crate::upgrade::UpgradeCoordinator;
    use std::fs;
    use std::sync::atomic::AtomicUsize;
    use tokio::io::BufReader;

    fn sample_cap() -> &'static str {
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    }

    fn make_prepare(sid: &str) -> Value {
        json!({
            "type": REMOTE_DESKTOP_MSG_PREPARE,
            "requestId": "req_1",
            "sessionId": sid,
            "capability": sample_cap(),
            "expiresAt": 9_999_999_999_999u64,
            "leaseExpiresAt": 9_999_999_999_999u64,
            "daemonGeneration": 1,
            "mode": "control",
            "inputEpoch": 1,
            "iceServers": []
        })
    }

    fn test_cfg(dir: &PathBuf) -> EdgeConfig {
        EdgeConfig {
            credential_path: crate::config::default_credential_path(dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        }
    }

    fn test_cred() -> ControlledNodeCredential {
        ControlledNodeCredential {
            version: 2,
            server_id: "srv_1".into(),
            server_url: "https://im.example.com".into(),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: None,
            claim_state: None,
        }
    }

    struct DuplexTestLauncher {
        seen_order: Arc<StdMutex<Vec<String>>>,
        capabilities: Arc<StdMutex<Vec<String>>>,
        spawn_count: Arc<AtomicUsize>,
        auto_emit_terminal_on_stop: bool,
        hold_close_rx: Option<watch::Receiver<bool>>,
        recorded_commands: Option<Arc<StdMutex<Vec<Value>>>>,
    }

    impl DuplexTestLauncher {
        fn new(
            seen_order: Arc<StdMutex<Vec<String>>>,
            capabilities: Arc<StdMutex<Vec<String>>>,
            spawn_count: Arc<AtomicUsize>,
        ) -> Self {
            Self {
                seen_order,
                capabilities,
                spawn_count,
                auto_emit_terminal_on_stop: true,
                hold_close_rx: None,
                recorded_commands: None,
            }
        }

        fn with_recorded_commands(
            mut self,
            recorded_commands: Arc<StdMutex<Vec<Value>>>,
        ) -> Self {
            self.recorded_commands = Some(recorded_commands);
            self
        }

        fn clone_with_hold(&self, hold_rx: watch::Receiver<bool>) -> Self {
            Self {
                seen_order: Arc::clone(&self.seen_order),
                capabilities: Arc::clone(&self.capabilities),
                spawn_count: Arc::clone(&self.spawn_count),
                auto_emit_terminal_on_stop: self.auto_emit_terminal_on_stop,
                hold_close_rx: Some(hold_rx),
                recorded_commands: self.recorded_commands.clone(),
            }
        }

        fn clone_with_recorded(&self, rec: Arc<StdMutex<Vec<Value>>>) -> Self {
            Self {
                seen_order: Arc::clone(&self.seen_order),
                capabilities: Arc::clone(&self.capabilities),
                spawn_count: Arc::clone(&self.spawn_count),
                auto_emit_terminal_on_stop: self.auto_emit_terminal_on_stop,
                hold_close_rx: self.hold_close_rx.clone(),
                recorded_commands: Some(rec),
            }
        }
    }

    impl WorkerLauncher for DuplexTestLauncher {
        fn start_worker(
            &self,
            connection_generation: u64,
            event_tx: mpsc::UnboundedSender<WorkerEvent>,
        ) -> crate::remote_desktop::ipc::BoxFuture<
            '_,
            Result<(WorkerSessionHandle, Option<String>), String>,
        > {
            self.spawn_count.fetch_add(1, Ordering::AcqRel);
            let seen = Arc::clone(&self.seen_order);
            let recorded_commands = self.recorded_commands.clone();
            let auto_term = self.auto_emit_terminal_on_stop;
            let hold_close = self.hold_close_rx.clone();
            Box::pin(async move {
                let (daemon_stream, worker_stream) = tokio::io::duplex(64 * 1024);
                let (d_read, mut d_write) = tokio::io::split(daemon_stream);
                let (w_read, mut w_write) = tokio::io::split(worker_stream);
                let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
                let closed = Arc::new(StdMutex::new(false));
                let closed_pump = Arc::clone(&closed);
                let (closed_tx, closed_rx) = watch::channel(false);
                let ev_tx = event_tx.clone();

                tokio::spawn(async move {
                    use tokio::io::AsyncWriteExt;
                    let mut reader = BufReader::new(d_read);
                    loop {
                        tokio::select! {
                            cmd = out_rx.recv() => {
                                match cmd {
                                    Some(v) => {
                                        let bytes = frame_jsonl(&v, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES).unwrap();
                                        if d_write.write_all(&bytes).await.is_err() {
                                            break;
                                        }
                                    }
                                    None => break,
                                }
                            }
                            line = read_bounded_jsonl_line(&mut reader, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES) => {
                                match line {
                                    Ok(Some(l)) => { let _ = ev_tx.send(WorkerEvent::Line(l)); }
                                    _ => {
                                        *closed_pump.lock().unwrap() = true;
                                        let _ = ev_tx.send(WorkerEvent::Disconnected("duplex_eof".into()));
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    if let Some(mut release_rx) = hold_close {
                        while !*release_rx.borrow() {
                            if release_rx.changed().await.is_err() {
                                break;
                            }
                        }
                    }
                    *closed_pump.lock().unwrap() = true;
                    let _ = closed_tx.send(true);
                });

                tokio::spawn(async move {
                    use tokio::io::AsyncWriteExt;
                    let mut wr = BufReader::new(w_read);
                    while let Ok(Some(line)) =
                        read_bounded_jsonl_line(&mut wr, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES).await
                    {
                        let val: Value = serde_json::from_str(&line).unwrap();
                        let t = val["type"].as_str().unwrap_or("").to_string();
                        if let Some(rec) = recorded_commands.as_ref() {
                            rec.lock().unwrap().push(val.clone());
                        }
                        seen.lock().unwrap().push(format!("{t}:{}", val["sessionId"].as_str().unwrap_or("")));
                        match t.as_str() {
                            REMOTE_DESKTOP_MSG_PREPARE => {
                                let reply = json!({
                                    "type": REMOTE_DESKTOP_MSG_MODE_STATE,
                                    "requestId": val["requestId"],
                                    "sessionId": val["sessionId"],
                                    "capability": val["capability"],
                                    "mode": val["mode"],
                                    "inputEpoch": val["inputEpoch"],
                                    "reason": "initial"
                                });
                                let _ = w_write
                                    .write_all(&frame_jsonl(&reply, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES).unwrap())
                                    .await;
                            }
                            "remote_desktop.offer" => {
                                let reply = json!({
                                    "type": REMOTE_DESKTOP_MSG_ANSWER,
                                    "requestId": val["requestId"],
                                    "sessionId": val["sessionId"],
                                    "capability": val["capability"],
                                    "sdp": "v=0-answer"
                                });
                                let _ = w_write
                                    .write_all(&frame_jsonl(&reply, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES).unwrap())
                                    .await;
                            }
                            REMOTE_DESKTOP_MSG_STOP | REMOTE_DESKTOP_MSG_CANCEL if auto_term => {
                                let reply = json!({
                                    "type": REMOTE_DESKTOP_MSG_TERMINAL,
                                    "requestId": val["requestId"],
                                    "sessionId": val["sessionId"],
                                    "capability": val["capability"],
                                    "reason": "stopped_by_controller"
                                });
                                let _ = w_write
                                    .write_all(&frame_jsonl(&reply, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES).unwrap())
                                    .await;
                            }
                            _ => {}
                        }
                    }
                });

                Ok((
                    WorkerSessionHandle::from_raw_with_close_for_test(
                        out_tx,
                        connection_generation,
                        None,
                        closed,
                        closed_rx,
                        None,
                    ),
                    None,
                ))
            })
        }

        fn runtime_capabilities(&self) -> Vec<String> {
            self.capabilities.lock().unwrap().clone()
        }
    }

    #[tokio::test]
    async fn disabled_or_uninstalled_bridge_returns_capability_unavailable_and_silent_stop() {
        let dir = std::env::temp_dir().join(format!("rd_br_dis_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            false,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_PREPARE, &make_prepare("s1"), &out_tx, &auth_rx));
        let stop = json!({
            "type": REMOTE_DESKTOP_MSG_STOP,
            "requestId": "req_2",
            "sessionId": "s1",
            "capability": sample_cap()
        });
        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_STOP, &stop, &out_tx, &auth_rx));

        let msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(msg["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(msg["reason"], REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(out_rx.try_recv().is_err(), "STOP must stay silent on failure");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn enforces_session_ordering_lazy_spawn_upgrade_block_and_dynamic_cap_watch() {
        let dir = std::env::temp_dir().join(format!("rd_br_ord_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::clone(&seen),
            Arc::new(StdMutex::new(vec![
                "remote.desktop.session.v3".into(),
                "remote.desktop.platform.macos.v1".into(),
            ])),
            Arc::new(AtomicUsize::new(0)),
        ));
        let cred_shared = Arc::new(Mutex::new(test_cred()));
        let bridge = Arc::new(EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            cred_shared.clone(),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        ));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        let dyn_bridge: Arc<dyn RemoteDesktopBridge> = bridge.clone();
        let upgrader = UpgradeCoordinator::new(test_cfg(&dir), cred_shared, dyn_bridge.clone());
        let mut cap_rx = dyn_bridge.capability_watch().unwrap();
        let mut fence_rx = dyn_bridge.upgrade_fence_watch().unwrap();

        let prep = make_prepare("s_order");
        let offer = json!({
            "type": "remote_desktop.offer",
            "requestId": "req_1",
            "sessionId": "s_order",
            "capability": sample_cap(),
            "sdp": "v=0-offer"
        });
        let stop = json!({
            "type": REMOTE_DESKTOP_MSG_STOP,
            "requestId": "req_2",
            "sessionId": "s_order",
            "capability": sample_cap()
        });
        assert!(dyn_bridge.dispatch_command(REMOTE_DESKTOP_MSG_PREPARE, &prep, &out_tx, &auth_rx));
        assert!(dyn_bridge.is_upgrade_blocked(), "PREPARE must block upgrade immediately");
        assert!(!dyn_bridge.try_begin_node_upgrade_commit(), "Atomic commit must fail while RD active");

        let m1 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m1["type"], REMOTE_DESKTOP_MSG_MODE_STATE);

        upgrader
            .handle_command(
                &json!({ "type": "daemon.upgrade", "targetVersion": "9.9.9" }),
                out_tx.clone(),
                shutdown_tx,
                auth_rx.clone(),
            )
            .await;
        let m2 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m2["type"], "daemon.upgrade_blocked");

        assert!(dyn_bridge.dispatch_command("remote_desktop.offer", &offer, &out_tx, &auth_rx));
        let m3 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m3["type"], REMOTE_DESKTOP_MSG_ANSWER);

        assert!(dyn_bridge.dispatch_command(REMOTE_DESKTOP_MSG_STOP, &stop, &out_tx, &auth_rx));

        tokio::time::timeout(Duration::from_secs(2), async {
            while dyn_bridge.is_upgrade_blocked() {
                let _ = fence_rx.changed().await;
            }
        })
        .await
        .unwrap();
        assert!(!dyn_bridge.is_upgrade_blocked());
        let m4 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m4["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(m4["reason"], "stopped_by_controller");
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                "remote_desktop.prepare:s_order",
                "remote_desktop.offer:s_order",
                "remote_desktop.stop:s_order"
            ]
        );

        bridge
            .update_test_capabilities(vec!["remote.desktop.windows.h264.v2".into()], true)
            .await;
        assert!(cap_rx.changed().await.is_ok());
        assert_eq!(dyn_bridge.capabilities(), vec!["remote.desktop.windows.h264.v2"]);

        assert!(bridge.try_acquire_commit_fence_sync());
        assert!(dyn_bridge.is_upgrade_blocked());
        assert!(!dyn_bridge.try_begin_node_upgrade_commit());
        assert!(dyn_bridge.dispatch_command(REMOTE_DESKTOP_MSG_PREPARE, &make_prepare("s_fenced"), &out_tx, &auth_rx));
        let fenced_msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(fenced_msg["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(fenced_msg["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
        bridge.release_commit_fence();
        assert!(!dyn_bridge.is_upgrade_blocked());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn revoked_and_disabled_operations_cancel_without_launching_or_writing_across_reconnect() {
        let dir = std::env::temp_dir().join(format!("rd_br_rev_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(vec!["remote.desktop.session.v3".into()])),
            Arc::clone(&spawn_count),
        ));

        // 1. Feature disabled must fail closed on worker_refresh_request with ZERO writes/downloads
        let disabled_bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            false,
            false,
            launcher.clone(),
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out1_tx, mut out1_rx) = mpsc::unbounded_channel();
        let (auth1_tx, auth1_rx) = watch::channel(true);
        disabled_bridge.on_authenticated(out1_tx.clone(), auth1_rx.clone());
        assert!(disabled_bridge.dispatch_command(
            CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST,
            &json!({ "type": CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST, "attemptId": "attempt-dis-1234" }),
            &out1_tx,
            &auth1_rx,
        ));
        let dis_status = out1_rx.recv().await.unwrap();
        assert_eq!(dis_status["phase"], WORKER_REFRESH_PHASE_FAILED);
        assert_eq!(dis_status["reason"], "feature_disabled");
        assert!(!dir.join("remote-desktop-worker").exists());

        // 2. Disconnect / revoke BEFORE queued command executes must abort without launch or cross-epoch delivery
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        bridge.on_authenticated(out1_tx.clone(), auth1_rx.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("s_stale_epoch"),
            &out1_tx,
            &auth1_rx
        ));
        // Immediately revoke & disconnect and bind a fresh epoch 2 connection
        let _ = auth1_tx.send(false);
        bridge.on_auth_revoked();
        let (out2_tx, mut out2_rx) = mpsc::unbounded_channel();
        let (_auth2_tx, auth2_rx) = watch::channel(true);
        bridge.on_authenticated(out2_tx, auth2_rx);
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(
            spawn_count.load(Ordering::Acquire),
            0,
            "revoked queued PREPARE must never launch worker"
        );
        assert!(out1_rx.try_recv().is_err());
        assert!(out2_rx.try_recv().is_err(), "stale epoch must never deliver onto new epoch");
        assert!(!bridge.is_upgrade_blocked());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn node_upgrade_commit_and_rd_or_sidecar_commit_are_mutually_exclusive() {
        let dir = std::env::temp_dir().join(format!("rd_br_atom_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(vec!["remote.desktop.session.v3".into()])),
            Arc::clone(&spawn_count),
        ));
        let bridge = Arc::new(EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        ));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        let dyn_bridge: Arc<dyn RemoteDesktopBridge> = bridge.clone();
        // Hold exclusive node-upgrade commit reservation
        assert!(dyn_bridge.try_begin_node_upgrade_commit());
        // Cannot acquire second node-upgrade commit, sidecar commit, or RD PREPARE
        assert!(!dyn_bridge.try_begin_node_upgrade_commit());
        assert!(!bridge.try_acquire_commit_fence_sync());
        assert!(dyn_bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("s_during_upgrade"),
            &out_tx,
            &auth_rx,
        ));
        let term = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(term["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(term["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
        assert_eq!(spawn_count.load(Ordering::Acquire), 0);

        // Also worker refresh defers cleanly while node upgrade commits
        assert!(dyn_bridge.dispatch_command(
            CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST,
            &json!({ "type": CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST, "attemptId": "attempt-upg-1234" }),
            &out_tx,
            &auth_rx,
        ));
        let ref_msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ref_msg["phase"], WORKER_REFRESH_PHASE_DEFERRED);

        dyn_bridge.end_node_upgrade_commit();
        // Now RD commit succeeds cleanly
        assert!(bridge.try_acquire_commit_fence_sync());
        assert!(!dyn_bridge.try_begin_node_upgrade_commit());
        bridge.release_commit_fence();

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn refresh_request_defers_while_active_and_disconnect_grace_cleans_up_sessions() {
        let dir = std::env::temp_dir().join(format!("rd_br_ref_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(vec!["remote.desktop.windows.h264.v2".into()])),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = Arc::new(EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_millis(80),
        ));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_PREPARE, &make_prepare("s_grace"), &out_tx, &auth_rx));
        let m1 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m1["type"], REMOTE_DESKTOP_MSG_MODE_STATE);

        assert!(bridge.dispatch_command(
            CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST,
            &json!({ "type": CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST, "attemptId": "attempt-busy-1234" }),
            &out_tx,
            &auth_rx,
        ));
        let ref_msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ref_msg["type"], CONTROLLED_NODE_WORKER_REFRESH_MSG_STATUS);
        assert_eq!(ref_msg["attemptId"], "attempt-busy-1234");
        assert_eq!(ref_msg["phase"], WORKER_REFRESH_PHASE_DEFERRED);
        assert_eq!(ref_msg["reason"], "worker_busy");

        bridge.on_disconnected();
        tokio::time::sleep(Duration::from_millis(350)).await;
        assert!(!bridge.is_upgrade_blocked());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn routine_refresh_preserves_session_while_revocation_stops_all_new_work() {
        let dir = std::env::temp_dir().join(format!("rd_br_gen_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::clone(&seen),
            Arc::new(StdMutex::new(vec!["remote.desktop.session.v3".into()])),
            Arc::clone(&spawn_count),
        ));
        let bridge = Arc::new(EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        ));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
        let initial_epoch = bridge.inner.auth_epoch.load(Ordering::Acquire);

        // Same-generation confirmation must not increment auth_epoch or invalidate active work.
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
        assert_eq!(
            bridge.inner.auth_epoch.load(Ordering::Acquire),
            initial_epoch,
            "routine heartbeat/auth refresh must keep auth_epoch stable"
        );
        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_PREPARE, &make_prepare("s_gen"), &out_tx, &auth_rx));
        // Another routine confirmation while PREPARE is queued/running must preserve it cleanly.
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
        let m1 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m1["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(
            bridge.inner.auth_epoch.load(Ordering::Acquire),
            initial_epoch
        );

        // Explicit revocation must increment epoch, drop outbound, and block subsequent dispatches
        // even if caller's auth_rx watch hasn't flipped false yet.
        bridge.on_auth_revoked();
        assert!(bridge.inner.auth_epoch.load(Ordering::Acquire) > initial_epoch);
        let before_count = seen.lock().unwrap().len();
        let before_spawns = spawn_count.load(Ordering::Acquire);
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("s_after_revoke"),
            &out_tx,
            &auth_rx,
        ));
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(seen.lock().unwrap().len(), before_count, "no worker traffic after revocation");
        assert_eq!(spawn_count.load(Ordering::Acquire), before_spawns, "no worker launch after revocation");
        assert!(out_rx.try_recv().is_err(), "no outbound traffic after revocation");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn commit_fence_stays_blocked_on_rejected_commands_and_unconfirmed_cleanup() {
        let dir = std::env::temp_dir().join(format!("rd_br_fence_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let (release_tx, release_rx) = watch::channel(false);
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let launcher = Arc::new(DuplexTestLauncher {
            seen_order: Arc::clone(&seen),
            capabilities: Arc::new(StdMutex::new(vec!["remote.desktop.session.v3".into()])),
            spawn_count: Arc::new(AtomicUsize::new(0)),
            auto_emit_terminal_on_stop: false,
            hold_close_rx: Some(release_rx),
            recorded_commands: None,
        });
        let bridge = Arc::new(EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        ));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("s_live"),
            &out_tx,
            &auth_rx,
        ));
        let m1 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m1["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert!(bridge.is_upgrade_blocked());
        assert!(!bridge.try_begin_node_upgrade_commit());

        // 1. Rejected command (capability mismatch on OFFER and STOP) must NOT release live session fence.
        let bad_cap = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        assert!(bridge.dispatch_command(
            "remote_desktop.offer",
            &json!({
                "type": "remote_desktop.offer",
                "requestId": "req_bad_offer",
                "sessionId": "s_live",
                "capability": bad_cap,
                "sdp": "v=0"
            }),
            &out_tx,
            &auth_rx,
        ));
        let bad_term = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(bad_term["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(bad_term["detail"], "capability_mismatch");
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_STOP,
            &json!({
                "type": REMOTE_DESKTOP_MSG_STOP,
                "requestId": "req_bad_stop",
                "sessionId": "s_live",
                "capability": bad_cap,
            }),
            &out_tx,
            &auth_rx,
        ));
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert!(
            bridge.is_upgrade_blocked(),
            "rejected commands must never release an active session fence"
        );
        assert!(!bridge.try_begin_node_upgrade_commit());

        // 2. Valid STOP enqueued when worker has NOT emitted TERMINAL must keep fence blocked.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_STOP,
            &json!({
                "type": REMOTE_DESKTOP_MSG_STOP,
                "requestId": "req_stop",
                "sessionId": "s_live",
                "capability": sample_cap(),
            }),
            &out_tx,
            &auth_rx,
        ));
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(
            seen.lock().unwrap().iter().any(|e| e == "remote_desktop.stop:s_live"),
            "STOP must have reached mock worker"
        );
        assert!(
            bridge.is_upgrade_blocked(),
            "enqueueing STOP without worker TERMINAL confirmation must retain fence"
        );
        assert!(!bridge.try_begin_node_upgrade_commit());

        // 3. Explicit on_auth_revoked while worker close is unconfirmed MUST keep fence blocked
        // both synchronously and asynchronously until closure actually completes.
        let mut fence_rx = bridge.upgrade_fence_watch().unwrap();
        bridge.on_auth_revoked();
        assert!(
            bridge.is_upgrade_blocked(),
            "on_auth_revoked must not release fence synchronously before worker closes"
        );
        tokio::time::sleep(Duration::from_millis(320)).await;
        assert!(
            bridge.is_upgrade_blocked(),
            "pending unconfirmed worker cleanup must retain fence past bounded wait"
        );
        assert!(!bridge.try_begin_node_upgrade_commit());

        // Confirm mock worker closure -> fence must now clear cleanly.
        let _ = release_tx.send(true);
        tokio::time::timeout(Duration::from_secs(2), async {
            while bridge.is_upgrade_blocked() {
                let _ = fence_rx.changed().await;
            }
        })
        .await
        .unwrap();
        assert!(!bridge.is_upgrade_blocked());
        assert!(bridge.try_begin_node_upgrade_commit());
        bridge.end_node_upgrade_commit();

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn immediate_terminal_never_leaves_stale_fence_under_multithreaded_race() {
        struct ImmediateTerminalLauncher;
        impl WorkerLauncher for ImmediateTerminalLauncher {
            fn start_worker(
                &self,
                connection_generation: u64,
                event_tx: mpsc::UnboundedSender<WorkerEvent>,
            ) -> crate::remote_desktop::ipc::BoxFuture<
                '_,
                Result<(WorkerSessionHandle, Option<String>), String>,
            > {
                Box::pin(async move {
                    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
                    let closed = Arc::new(StdMutex::new(false));
                    let closed_task = Arc::clone(&closed);
                    let (closed_tx, closed_rx) = watch::channel(false);
                    tokio::spawn(async move {
                        while let Some(cmd) = out_rx.recv().await {
                            let sid = cmd["sessionId"].as_str().unwrap_or("");
                            let t = cmd["type"].as_str().unwrap_or("");
                            let reply = if sid.starts_with("fast_") && t == REMOTE_DESKTOP_MSG_PREPARE {
                                Some(json!({
                                    "type": REMOTE_DESKTOP_MSG_TERMINAL,
                                    "requestId": cmd["requestId"],
                                    "sessionId": sid,
                                    "capability": cmd["capability"],
                                    "reason": REMOTE_DESKTOP_TERMINAL_WORKER_FAILED
                                }))
                            } else if t == REMOTE_DESKTOP_MSG_PREPARE {
                                Some(json!({
                                    "type": REMOTE_DESKTOP_MSG_MODE_STATE,
                                    "requestId": cmd["requestId"],
                                    "sessionId": sid,
                                    "capability": cmd["capability"],
                                    "mode": cmd["mode"],
                                    "inputEpoch": cmd["inputEpoch"],
                                    "reason": "initial"
                                }))
                            } else if t == REMOTE_DESKTOP_MSG_STOP {
                                Some(json!({
                                    "type": REMOTE_DESKTOP_MSG_TERMINAL,
                                    "requestId": cmd["requestId"],
                                    "sessionId": sid,
                                    "capability": cmd["capability"],
                                    "reason": "stopped_by_controller"
                                }))
                            } else {
                                None
                            };
                            if let Some(msg) = reply {
                                let _ = event_tx.send(WorkerEvent::Line(msg.to_string()));
                            }
                        }
                        *closed_task.lock().unwrap() = true;
                        let _ = closed_tx.send(true);
                        let _ = event_tx.send(WorkerEvent::Disconnected("closed".into()));
                    });
                    Ok((
                        WorkerSessionHandle::from_raw_with_close_for_test(
                            out_tx,
                            connection_generation,
                            None,
                            closed,
                            closed_rx,
                            None,
                        ),
                        None,
                    ))
                })
            }

            fn runtime_capabilities(&self) -> Vec<String> {
                vec!["remote.desktop.session.v3".into()]
            }
        }

        let dir = std::env::temp_dir().join(format!("rd_br_race_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let bridge = Arc::new(EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            Arc::new(ImmediateTerminalLauncher),
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        ));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
        let mut fence_rx = bridge.upgrade_fence_watch().unwrap();

        // 1. Rapid sequential/concurrent immediate-TERMINAL sessions must never leave stale fence entries.
        for i in 0..20 {
            let sid = format!("fast_{i}");
            assert!(bridge.dispatch_command(
                REMOTE_DESKTOP_MSG_PREPARE,
                &make_prepare(&sid),
                &out_tx,
                &auth_rx,
            ));
        }
        for _ in 0..20 {
            let msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(msg["type"], REMOTE_DESKTOP_MSG_TERMINAL);
            assert_eq!(msg["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            while bridge.is_upgrade_blocked() {
                let _ = fence_rx.changed().await;
            }
        })
        .await
        .unwrap();
        assert!(!bridge.is_upgrade_blocked());
        assert!(bridge.try_begin_node_upgrade_commit());
        bridge.end_node_upgrade_commit();

        // 2. Concurrent fast-exit session alongside a held active session must keep only `hold` fenced
        // until `hold` emits TERMINAL.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("hold"),
            &out_tx,
            &auth_rx,
        ));
        let mode_msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(mode_msg["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(mode_msg["sessionId"], "hold");

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("fast_concurrent"),
            &out_tx,
            &auth_rx,
        ));
        let fast_term = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(fast_term["sessionId"], "fast_concurrent");
        assert_eq!(fast_term["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert!(bridge.is_upgrade_blocked(), "live `hold` session must still block fence");
        assert!(!bridge.try_begin_node_upgrade_commit());

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_STOP,
            &json!({
                "type": REMOTE_DESKTOP_MSG_STOP,
                "requestId": "req_hold_stop",
                "sessionId": "hold",
                "capability": sample_cap()
            }),
            &out_tx,
            &auth_rx,
        ));
        let hold_term = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(hold_term["sessionId"], "hold");
        assert_eq!(hold_term["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        tokio::time::timeout(Duration::from_secs(2), async {
            while bridge.is_upgrade_blocked() {
                let _ = fence_rx.changed().await;
            }
        })
        .await
        .unwrap();
        assert!(!bridge.is_upgrade_blocked());
        assert!(bridge.try_begin_node_upgrade_commit());
        bridge.end_node_upgrade_commit();

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn stale_generation_cleanup_does_not_invalidate_active_generation_fence() {
        struct TwoGenLauncher {
            spawn_num: AtomicUsize,
            gen1_event_tx: StdMutex<Option<mpsc::UnboundedSender<WorkerEvent>>>,
            gen1_closed: Arc<StdMutex<bool>>,
            gen2_event_tx: StdMutex<Option<mpsc::UnboundedSender<WorkerEvent>>>,
        }

        impl WorkerLauncher for TwoGenLauncher {
            fn start_worker(
                &self,
                connection_generation: u64,
                event_tx: mpsc::UnboundedSender<WorkerEvent>,
            ) -> crate::remote_desktop::ipc::BoxFuture<
                '_,
                Result<(WorkerSessionHandle, Option<String>), String>,
            > {
                let n = self.spawn_num.fetch_add(1, Ordering::AcqRel);
                let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
                let closed = if n == 0 {
                    *self.gen1_event_tx.lock().unwrap() = Some(event_tx.clone());
                    Arc::clone(&self.gen1_closed)
                } else {
                    *self.gen2_event_tx.lock().unwrap() = Some(event_tx.clone());
                    Arc::new(StdMutex::new(false))
                };
                let (closed_tx, closed_rx) = watch::channel(false);
                tokio::spawn(async move {
                    while let Some(cmd) = out_rx.recv().await {
                        let t = cmd["type"].as_str().unwrap_or("");
                        let msg = if t == REMOTE_DESKTOP_MSG_PREPARE {
                            Some(json!({
                                "type": REMOTE_DESKTOP_MSG_MODE_STATE,
                                "requestId": cmd["requestId"],
                                "sessionId": cmd["sessionId"],
                                "capability": cmd["capability"],
                                "mode": cmd["mode"],
                                "inputEpoch": cmd["inputEpoch"],
                                "reason": "initial"
                            }))
                        } else if t == REMOTE_DESKTOP_MSG_STOP {
                            Some(json!({
                                "type": REMOTE_DESKTOP_MSG_TERMINAL,
                                "requestId": cmd["requestId"],
                                "sessionId": cmd["sessionId"],
                                "capability": cmd["capability"],
                                "reason": "stopped_by_controller"
                            }))
                        } else {
                            None
                        };
                        if let Some(m) = msg {
                            let _ = event_tx.send(WorkerEvent::Line(m.to_string()));
                        }
                    }
                    let _ = closed_tx.send(true);
                });
                Box::pin(async move {
                    Ok((
                        WorkerSessionHandle::from_raw_with_close_for_test(
                            out_tx,
                            connection_generation,
                            None,
                            closed,
                            closed_rx,
                            None,
                        ),
                        None,
                    ))
                })
            }

            fn runtime_capabilities(&self) -> Vec<String> {
                vec!["remote.desktop.session.v3".into()]
            }
        }

        let dir = std::env::temp_dir().join(format!("rd_br_gen_iso_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(TwoGenLauncher {
            spawn_num: AtomicUsize::new(0),
            gen1_event_tx: StdMutex::new(None),
            gen1_closed: Arc::new(StdMutex::new(false)),
            gen2_event_tx: StdMutex::new(None),
        });
        let bridge = Arc::new(EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher.clone(),
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        ));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        // Start generation 1 and activate session s_g1
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("s_g1"),
            &out_tx,
            &auth_rx,
        ));
        let m1 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m1["sessionId"], "s_g1");

        // Mark gen1 handle closed so a new PREPARE starts gen2 WITHOUT yet sending gen1 Disconnected/Crash.
        *launcher.gen1_closed.lock().unwrap() = true;
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("s_g2"),
            &out_tx,
            &auth_rx,
        ));
        // Expect stale gen1 session s_g1 to fail closed before gen2 admits s_g2.
        let m_term_g1 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m_term_g1["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(m_term_g1["sessionId"], "s_g1");
        let m2 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m2["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(m2["sessionId"], "s_g2");
        assert!(bridge.is_upgrade_blocked());
        assert!(!bridge.try_begin_node_upgrade_commit());

        // Also hold a revoking_cleanup flag as an independent defense check and deliver late events
        // on generation 1 (late TERMINAL for s_g2, Crash, and Disconnected).
        let gen1_tx = launcher.gen1_event_tx.lock().unwrap().take().unwrap();
        let _ = gen1_tx.send(WorkerEvent::Line(
            json!({
                "type": REMOTE_DESKTOP_MSG_TERMINAL,
                "requestId": "req_1",
                "sessionId": "s_g2",
                "capability": sample_cap(),
                "reason": REMOTE_DESKTOP_TERMINAL_WORKER_FAILED
            })
            .to_string(),
        ));
        let _ = gen1_tx.send(WorkerEvent::Line(
            json!({
                "type": REMOTE_DESKTOP_WORKER_CRASH_TYPE,
                "ipcVersion": 1,
                "pid": 123,
                "exceptionCode": 1,
                "module": "old.dll",
                "moduleOffset": 0
            })
            .to_string(),
        ));
        let _ = gen1_tx.send(WorkerEvent::Disconnected("stale_gen1_eof".into()));

        // Also invoke cleanup_worker_generation_and_fail_sessions directly for stale generation 1
        // while generation 2's s_g2 is active.
        cleanup_worker_generation_and_fail_sessions(
            &bridge.inner,
            Some(1),
            REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
        )
        .await;
        tokio::time::sleep(Duration::from_millis(80)).await;

        // Generation 2's active session s_g2 and its fence MUST remain intact!
        assert!(
            bridge.is_upgrade_blocked(),
            "stale gen1 cleanup/crash/disconnect must never clear active gen2 fence"
        );
        assert!(!bridge.try_begin_node_upgrade_commit());
        {
            let core = bridge.inner.core.lock().await;
            assert!(
                core.active_session_ids().contains("s_g2"),
                "active gen2 session must remain tracked in core"
            );
        }

        // Only generation 2's own STOP/TERMINAL releases s_g2 and clears the fence.
        let mut fence_rx = bridge.upgrade_fence_watch().unwrap();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_STOP,
            &json!({
                "type": REMOTE_DESKTOP_MSG_STOP,
                "requestId": "req_stop_g2",
                "sessionId": "s_g2",
                "capability": sample_cap()
            }),
            &out_tx,
            &auth_rx,
        ));
        tokio::time::timeout(Duration::from_secs(2), async {
            while bridge.is_upgrade_blocked() {
                let _ = fence_rx.changed().await;
            }
        })
        .await
        .unwrap();
        assert!(!bridge.is_upgrade_blocked());
        assert!(bridge.try_begin_node_upgrade_commit());
        bridge.end_node_upgrade_commit();

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn session_queue_reaps_idle_worker_and_restarts_cleanly() {
        let dir = std::env::temp_dir().join(format!("rd_br_idle_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            false,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
        let epoch = bridge.inner.auth_epoch.load(Ordering::Acquire);

        enqueue_session_command_with_timeout(
            &bridge.inner,
            "s_idle".into(),
            QueuedSessionItem {
                cmd: make_prepare("s_idle"),
                has_prepare_reservation: false,
                received_at: Instant::now(),
                origin_epoch: epoch,
                origin_auth_rx: auth_rx.clone(),
                origin_out_tx: out_tx.clone(),
            },
            Duration::from_millis(40),
        );
        let m1 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m1["sessionId"], "s_idle");

        for _ in 0..30 {
            if bridge.inner.session_queues.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            bridge.inner.session_queues.lock().unwrap().is_empty(),
            "idle session_queues entry must be reaped"
        );

        // Enqueue again after idle reap -> spawns a fresh worker cleanly and reaps again.
        let mut second_cmd = make_prepare("s_idle");
        second_cmd["requestId"] = json!("req_after_reap");
        enqueue_session_command_with_timeout(
            &bridge.inner,
            "s_idle".into(),
            QueuedSessionItem {
                cmd: second_cmd,
                has_prepare_reservation: false,
                received_at: Instant::now(),
                origin_epoch: epoch,
                origin_auth_rx: auth_rx,
                origin_out_tx: out_tx,
            },
            Duration::from_millis(40),
        );
        let m2 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m2["requestId"], "req_after_reap");

        for _ in 0..30 {
            if bridge.inner.session_queues.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(bridge.inner.session_queues.lock().unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn session_queue_concurrent_enqueue_across_idle_reap_never_drops_items() {
        let dir = std::env::temp_dir().join(format!("rd_br_race_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            false,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
        let epoch = bridge.inner.auth_epoch.load(Ordering::Acquire);

        let total = 24usize;
        for i in 0..total {
            let mut cmd = make_prepare("s_race");
            cmd["requestId"] = json!(format!("req_race_{i}"));
            enqueue_session_command_with_timeout(
                &bridge.inner,
                "s_race".into(),
                QueuedSessionItem {
                    cmd,
                    has_prepare_reservation: false,
                    received_at: Instant::now(),
                    origin_epoch: epoch,
                    origin_auth_rx: auth_rx.clone(),
                    origin_out_tx: out_tx.clone(),
                },
                Duration::from_millis(5),
            );
            tokio::time::sleep(Duration::from_millis(if i % 2 == 0 { 4 } else { 6 })).await;
        }

        let mut seen = HashSet::new();
        for _ in 0..total {
            let msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            seen.insert(msg["requestId"].as_str().unwrap().to_string());
        }
        assert_eq!(seen.len(), total, "every queued item across idle reap boundaries must be processed");

        for _ in 0..30 {
            if bridge.inner.session_queues.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        assert!(bridge.inner.session_queues.lock().unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn node_context_messages_dispatch_cleanly_without_error() {
        let dir = std::env::temp_dir().join(format!("rd_br_ctx_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            false,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // Pre-auth (before on_authenticated)
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_1",
                "daemonGeneration": 1
            }),
            &out_tx,
            &auth_rx,
        ));
        assert!(out_rx.try_recv().is_err());

        // Post-auth
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_1",
                "daemonGeneration": 2
            }),
            &out_tx,
            &auth_rx,
        ));
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE,
                "daemonGeneration": 2
            }),
            &out_tx,
            &auth_rx,
        ));
        let query_msg = out_rx.try_recv().expect("auto local_password query on current context");
        assert_eq!(query_msg["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);
        assert!(out_rx.try_recv().is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn prepare_with_real_server_string_stun_and_turn_ice_servers_launches_worker() {
        let dir = std::env::temp_dir().join(format!("imcodes_rd_ice_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let seen_order = Arc::new(StdMutex::new(Vec::new()));
        let capabilities = Arc::new(StdMutex::new(Vec::new()));
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let recorded_commands = Arc::new(StdMutex::new(Vec::new()));
        let launcher = Arc::new(
            DuplexTestLauncher::new(
                Arc::clone(&seen_order),
                Arc::clone(&capabilities),
                Arc::clone(&spawn_count),
            )
            .with_recorded_commands(Arc::clone(&recorded_commands)),
        );
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        // Invalid ICE server entry fails validation without launching the worker.
        let mut bad_prepare = make_prepare("sid_ice_bad");
        bad_prepare["iceServers"] = json!(["http:invalid.example:3478"]);
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &bad_prepare,
            &out_tx,
            &auth_rx
        ));
        let bad_term = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .expect("expected protocol_error terminal within timeout")
            .unwrap();
        assert_eq!(bad_term["reason"], "protocol_error");
        assert_eq!(spawn_count.load(Ordering::Acquire), 0);

        let mut prepare = make_prepare("sid_ice_live");
        prepare["iceServers"] = json!([
            "stun:stun.cloudflare.com:3478",
            {
                "urls": ["turn:turn.example.com:3478?transport=udp"],
                "username": "turn_user",
                "credential": "turn_cred",
            },
            {
                "urls": "stun:single.example.com:3478",
            }
        ]);
        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_PREPARE, &prepare, &out_tx, &auth_rx));

        let deadline_wait = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if seen_order
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|s| s == "remote_desktop.prepare:sid_ice_live")
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        assert!(deadline_wait.is_ok(), "worker should receive real-server PREPARE");
        assert_eq!(spawn_count.load(Ordering::Acquire), 1);
        let forwarded_prepare = recorded_commands
            .lock()
            .unwrap()
            .iter()
            .find(|cmd| cmd["type"] == REMOTE_DESKTOP_MSG_PREPARE && cmd["sessionId"] == "sid_ice_live")
            .cloned()
            .expect("expected recorded PREPARE command forwarded to worker");
        assert_eq!(
            forwarded_prepare["iceServers"],
            json!([
                "stun:stun.cloudflare.com:3478",
                {
                    "urls": ["turn:turn.example.com:3478?transport=udp"],
                    "username": "turn_user",
                    "credential": "turn_cred",
                },
                {
                    "urls": ["stun:single.example.com:3478"],
                }
            ])
        );
        let worker_msg = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .expect("expected mode_state from worker")
            .unwrap();
        assert_eq!(worker_msg["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(worker_msg["sessionId"], "sid_ice_live");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn shutdown_for_upgrade_closes_idle_worker_synchronously() {
        let dir = std::env::temp_dir().join(format!("rd_br_up_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let seen_order = Arc::new(StdMutex::new(Vec::new()));
        let recorded = Arc::new(StdMutex::new(Vec::new()));
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::clone(&seen_order),
            Arc::clone(&recorded),
            Arc::clone(&spawn_count),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        // Start an idle warm (non-dirty) worker so worker_handle stays present while fence is idle
        let epoch = bridge.inner.auth_epoch.load(Ordering::Acquire);
        ensure_worker_started(&bridge.inner, epoch, &auth_rx)
            .await
            .expect("idle warm worker should start");

        // Wait until worker_handle is present and session is no longer active (upgrade fence idle)
        tokio::time::timeout(Duration::from_secs(2), async {
            while bridge.is_upgrade_blocked() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(bridge.try_begin_node_upgrade_commit());
        assert!(bridge.inner.worker_handle.lock().await.is_some());

        // shutdown_for_upgrade must tear down the warm/idle worker synchronously before returning
        RemoteDesktopBridge::shutdown_for_upgrade(&bridge)
            .await
            .expect("idle worker should shut down cleanly");
        assert!(bridge.inner.worker_handle.lock().await.is_none());
        assert!(bridge.inner.fence.lock().unwrap().pending_cleanups.is_empty());
        assert!(bridge.inner.shutting_down.load(Ordering::Acquire));
        let _ = out_tx;
        let _ = out_rx;

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn shutdown_for_upgrade_blocks_handoff_when_worker_refuses_to_exit_and_preserves_pending_cleanup() {
        let dir = std::env::temp_dir().join(format!("rd_br_up_hang_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let mut bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        bridge
            .set_upgrade_shutdown_timeouts_for_test(Duration::from_millis(20), Duration::from_millis(30))
            .await;

        let (cmd_tx, _cmd_rx) = mpsc::unbounded_channel();
        let closed = Arc::new(StdMutex::new(false));
        let (closed_tx, closed_rx) = watch::channel(false);
        let (_exit_tx, exit_rx) = watch::channel(false);
        *bridge.inner.worker_handle.lock().await = Some(WorkerSessionHandle::from_raw_with_close_for_test(
            cmd_tx,
            77,
            None,
            Arc::clone(&closed),
            closed_rx,
            Some(exit_rx),
        ));
        assert!(bridge.try_begin_node_upgrade_commit());

        let err = RemoteDesktopBridge::shutdown_for_upgrade(&bridge)
            .await
            .unwrap_err();
        assert_eq!(err, "rd_worker_shutdown_timeout");
        assert!(!bridge.inner.shutting_down.load(Ordering::Acquire));
        assert!(
            bridge.inner.fence.lock().unwrap().pending_cleanups.contains(&77),
            "timed-out worker must stay tracked in pending_cleanups"
        );
        assert!(bridge.is_upgrade_blocked());

        // When the worker finally closes and exits, the background reaper clears pending_cleanups
        *closed.lock().unwrap() = true;
        let _ = closed_tx.send(true);
        let _ = _exit_tx.send(true);
        tokio::time::timeout(Duration::from_secs(2), async {
            while !bridge.inner.fence.lock().unwrap().pending_cleanups.is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("pending cleanup should clear after late exit");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn shutdown_for_upgrade_succeeds_after_delayed_worker_exit_escalation() {
        let dir = std::env::temp_dir().join(format!("rd_br_up_delay_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let mut bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        bridge
            .set_upgrade_shutdown_timeouts_for_test(Duration::from_millis(20), Duration::from_millis(300))
            .await;

        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();
        let closed = Arc::new(StdMutex::new(false));
        let (closed_tx, closed_rx) = watch::channel(false);
        let (exit_tx, exit_rx) = watch::channel(false);
        *bridge.inner.worker_handle.lock().await = Some(WorkerSessionHandle::from_raw_with_close_for_test(
            cmd_tx,
            88,
            None,
            Arc::clone(&closed),
            closed_rx,
            Some(exit_rx),
        ));
        assert!(bridge.try_begin_node_upgrade_commit());

        // Simulate worker closing only after grace period expires (inside escalation wait)
        let closed_bg = Arc::clone(&closed);
        tokio::spawn(async move {
            let _ = cmd_rx.recv().await;
            tokio::time::sleep(Duration::from_millis(60)).await;
            *closed_bg.lock().unwrap() = true;
            let _ = closed_tx.send(true);
            let _ = exit_tx.send(true);
        });

        RemoteDesktopBridge::shutdown_for_upgrade(&bridge)
            .await
            .expect("delayed worker exit within escalation window should succeed");
        assert!(bridge.inner.fence.lock().unwrap().pending_cleanups.is_empty());
        assert!(bridge.inner.shutting_down.load(Ordering::Acquire));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn shutdown_for_upgrade_keeps_pending_cleanup_dirty_when_exit_watch_drops_unconfirmed() {
        let dir = std::env::temp_dir().join(format!("rd_br_up_drop_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let mut bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        bridge
            .set_upgrade_shutdown_timeouts_for_test(Duration::from_millis(20), Duration::from_millis(30))
            .await;

        let (cmd_tx, _cmd_rx) = mpsc::unbounded_channel();
        let closed = Arc::new(StdMutex::new(true));
        let (_closed_tx, closed_rx) = watch::channel(true);
        let (exit_tx, exit_rx) = watch::channel(false);
        *bridge.inner.worker_handle.lock().await = Some(WorkerSessionHandle::from_raw_with_close_for_test(
            cmd_tx,
            99,
            None,
            Arc::clone(&closed),
            closed_rx,
            Some(exit_rx),
        ));
        assert!(bridge.try_begin_node_upgrade_commit());

        // Drop exit_tx WITHOUT sending true (simulating child.wait() error or dropped waiter task)
        drop(exit_tx);
        let err = RemoteDesktopBridge::shutdown_for_upgrade(&bridge)
            .await
            .unwrap_err();
        assert_eq!(err, "rd_worker_shutdown_timeout");
        assert!(!bridge.inner.shutting_down.load(Ordering::Acquire));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            bridge.inner.fence.lock().unwrap().pending_cleanups.contains(&99),
            "unconfirmed dropped exit_tx must leave pending_cleanups dirty even after reaper settles"
        );
        assert!(bridge.is_upgrade_blocked());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn runtime_lock_disconnect_terminates_active_session_as_protected_desktop_and_refuses_restart() {
        let dir = std::env::temp_dir().join(format!("rd_br_lock_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        struct LockGateLauncher {
            locked: Arc<std::sync::atomic::AtomicBool>,
            spawn_count: Arc<AtomicUsize>,
            ev_tx_slot: Arc<StdMutex<Option<mpsc::UnboundedSender<WorkerEvent>>>>,
        }
        impl WorkerLauncher for LockGateLauncher {
            fn start_worker(
                &self,
                connection_generation: u64,
                event_tx: mpsc::UnboundedSender<WorkerEvent>,
            ) -> crate::remote_desktop::ipc::BoxFuture<
                '_,
                Result<(WorkerSessionHandle, Option<String>), String>,
            > {
                let locked = Arc::clone(&self.locked);
                let spawn_count = Arc::clone(&self.spawn_count);
                let ev_tx_slot = Arc::clone(&self.ev_tx_slot);
                Box::pin(async move {
                    spawn_count.fetch_add(1, Ordering::AcqRel);
                    if locked.load(Ordering::Acquire) {
                        return Err("session_locked".to_string());
                    }
                    *ev_tx_slot.lock().unwrap() = Some(event_tx);
                    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<Value>();
                    tokio::spawn(async move {
                        while cmd_rx.recv().await.is_some() {}
                    });
                    let closed = Arc::new(StdMutex::new(false));
                    let (_closed_tx, closed_rx) = watch::channel(true);
                    let (_exit_tx, exit_rx) = watch::channel(true);
                    Ok((
                        WorkerSessionHandle::from_raw_with_close_for_test(
                            cmd_tx,
                            connection_generation,
                            None,
                            closed,
                            closed_rx,
                            Some(exit_rx),
                        ),
                        None,
                    ))
                })
            }

            fn runtime_capabilities(&self) -> Vec<String> {
                vec![sample_cap().to_string()]
            }
        }

        let locked = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let ev_tx_slot = Arc::new(StdMutex::new(None));
        let launcher = Arc::new(LockGateLauncher {
            locked: Arc::clone(&locked),
            spawn_count: Arc::clone(&spawn_count),
            ev_tx_slot: Arc::clone(&ev_tx_slot),
        });

        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sess_lock"),
            &out_tx,
            &auth_rx,
        ));
        for _ in 0..40 {
            if bridge.inner.worker_handle.lock().await.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(bridge.inner.worker_handle.lock().await.is_some());
        assert_eq!(spawn_count.load(Ordering::Acquire), 1);

        // Lock desktop mid-session: watchdog disconnect stops session with `protected_desktop`
        // and does NOT auto-restart a second worker.
        locked.store(true, Ordering::Release);
        let ev_tx = ev_tx_slot.lock().unwrap().take().unwrap();
        let _ = ev_tx.send(WorkerEvent::Disconnected("protected_desktop".to_string()));

        let term1 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(term1["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(term1["reason"], "protected_desktop");
        wait_for_worker_handle_cleared(&bridge.inner, true, "protected_desktop disconnect").await;
        assert!(bridge.inner.worker_handle.lock().await.is_none());
        assert_eq!(spawn_count.load(Ordering::Acquire), 1);

        // Subsequent prepare while still locked is refused cleanly (`session_locked`).
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sess_lock_2"),
            &out_tx,
            &auth_rx,
        ));
        let term2 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(term2["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(term2["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
        assert_eq!(term2["detail"], "session_locked");
        assert!(bridge.inner.worker_handle.lock().await.is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn origin_revoked_after_start_worker_tracks_confirmed_cleanup_fence() {
        struct LateRevokeLauncher {
            auth_tx: watch::Sender<bool>,
            closed: Arc<StdMutex<bool>>,
            closed_rx: watch::Receiver<bool>,
            exit_tx: StdMutex<Option<watch::Sender<bool>>>,
            exit_rx: watch::Receiver<bool>,
        }
        impl WorkerLauncher for LateRevokeLauncher {
            fn start_worker(
                &self,
                connection_generation: u64,
                _event_tx: mpsc::UnboundedSender<WorkerEvent>,
            ) -> crate::remote_desktop::ipc::BoxFuture<
                '_,
                Result<(WorkerSessionHandle, Option<String>), String>,
            > {
                Box::pin(async move {
                    // Simulate origin revocation winning right as start_worker finishes.
                    let _ = self.auth_tx.send(false);
                    let (cmd_tx, _cmd_rx) = mpsc::unbounded_channel();
                    let handle = WorkerSessionHandle::from_raw_with_close_for_test(
                        cmd_tx,
                        connection_generation,
                        None,
                        Arc::clone(&self.closed),
                        self.closed_rx.clone(),
                        Some(self.exit_rx.clone()),
                    );
                    Ok((handle, None))
                })
            }

            fn runtime_capabilities(&self) -> Vec<String> {
                Vec::new()
            }
        }

        let dir = std::env::temp_dir().join(format!("rd_br_rev_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let (auth_tx, auth_rx) = watch::channel(true);
        let closed = Arc::new(StdMutex::new(false));
        let (closed_tx, closed_rx) = watch::channel(false);
        let (exit_tx, exit_rx) = watch::channel(false);
        let launcher = Arc::new(LateRevokeLauncher {
            auth_tx,
            closed: Arc::clone(&closed),
            closed_rx,
            exit_tx: StdMutex::new(Some(exit_tx)),
            exit_rx,
        });
        let mut bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            Arc::clone(&launcher) as Arc<dyn WorkerLauncher>,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        bridge
            .set_upgrade_shutdown_timeouts_for_test(Duration::from_millis(15), Duration::from_millis(20))
            .await;
        bridge.inner.auth_epoch.store(1, Ordering::Release);

        let err = ensure_worker_started(&bridge.inner, 1, &auth_rx)
            .await
            .unwrap_err();
        assert_eq!(err, "session_revoked");
        assert!(
            !bridge.inner.fence.lock().unwrap().pending_cleanups.is_empty(),
            "unconfirmed worker cleanup after late origin revocation must block upgrade fence"
        );
        assert!(bridge.is_upgrade_blocked());

        *closed.lock().unwrap() = true;
        let _ = closed_tx.send(true);
        if let Some(etx) = launcher.exit_tx.lock().unwrap().take() {
            let _ = etx.send(true);
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            while !bridge.inner.fence.lock().unwrap().pending_cleanups.is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("fence should clear once revoked worker confirms close and exit");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn node_context_and_auto_unlock_dispatch_handle_valid_and_invalid_frames() {
        let dir = std::env::temp_dir().join(format!("rd_ctx_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cred = Arc::new(Mutex::new(test_cred()));
        let bridge = EdgeRemoteDesktopBridge::new(test_cfg(&dir), cred);
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        // Malformed node_context (extra key) ignored without altering state
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_1",
                "daemonGeneration": 1,
                "extra": true
            }),
            &out_tx,
            &auth_rx,
        ));
        assert_eq!(
            bridge.node_authority_context(),
            NodeAuthorityContext::default()
        );

        // Valid node_context.current updates authoritative host & generation
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_alpha",
                "daemonGeneration": 3
            }),
            &out_tx,
            &auth_rx,
        ));
        let _ = out_rx.try_recv();
        assert_eq!(
            bridge.node_authority_context(),
            NodeAuthorityContext {
                authoritative_host_id: "host_alpha".to_string(),
                daemon_generation: Some(3),
                generation_replacements: 1,
            }
        );

        // Identical context does not bump generation_replacements
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_alpha",
                "daemonGeneration": 3
            }),
            &out_tx,
            &auth_rx,
        ));
        let _ = out_rx.try_recv();
        assert_eq!(bridge.node_authority_context().generation_replacements, 1);

        // node_context.unavailable clears authoritative_host_id & increments replacements
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE,
                "daemonGeneration": 4
            }),
            &out_tx,
            &auth_rx,
        ));
        assert_eq!(
            bridge.node_authority_context(),
            NodeAuthorityContext {
                authoritative_host_id: String::new(),
                daemon_generation: Some(4),
                generation_replacements: 2,
            }
        );

        // Invalid clear with secret field is ignored safely (no response emitted)
        assert!(bridge.dispatch_command(
            CONTROLLED_NODE_AUTO_UNLOCK_MSG,
            &json!({
                "type": CONTROLLED_NODE_AUTO_UNLOCK_MSG,
                "requestId": "req-bad-clear",
                "action": "clear",
                "secret": "should-not-be-here"
            }),
            &out_tx,
            &auth_rx,
        ));
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(out_rx.try_recv().is_err());

        // Valid auto_unlock on non-auto-unlock host replies cleanly with unsupported_platform
        assert!(bridge.dispatch_command(
            CONTROLLED_NODE_AUTO_UNLOCK_MSG,
            &json!({
                "type": CONTROLLED_NODE_AUTO_UNLOCK_MSG,
                "requestId": "req-unavail",
                "action": "clear"
            }),
            &out_tx,
            &auth_rx,
        ));
        let reply = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply["type"], CONTROLLED_NODE_AUTO_UNLOCK_RESULT_MSG);
        assert_eq!(reply["requestId"], "req-unavail");
        assert_eq!(reply["ok"], false);
        assert_eq!(reply["error"], CONTROLLED_NODE_AUTO_UNLOCK_ERROR_UNSUPPORTED);

        // Auth revocation clears authoritative context
        let _ = auth_tx.send(false);
        bridge.on_auth_revoked();
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(bridge.node_authority_context().authoritative_host_id, "");
        assert_eq!(bridge.node_authority_context().daemon_generation, None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn linux_auto_unlock_stores_and_clears_secret_when_capability_enabled() {
        let dir = std::env::temp_dir().join(format!("rd_linux_unlock_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cred = Arc::new(Mutex::new(test_cred()));
        let bridge = EdgeRemoteDesktopBridge::new(test_cfg(&dir), cred);
        bridge
            .inner
            .capabilities
            .lock()
            .unwrap()
            .push(REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY.to_string());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        // Set secret
        assert!(bridge.dispatch_command(
            CONTROLLED_NODE_AUTO_UNLOCK_MSG,
            &json!({
                "type": CONTROLLED_NODE_AUTO_UNLOCK_MSG,
                "requestId": "req-linux-set",
                "action": "set",
                "secret": "Ab!1~"
            }),
            &out_tx,
            &auth_rx,
        ));
        let set_reply = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(set_reply["type"], CONTROLLED_NODE_AUTO_UNLOCK_RESULT_MSG);
        assert_eq!(set_reply["requestId"], "req-linux-set");
        assert_eq!(set_reply["ok"], true);
        assert_eq!(set_reply["configured"], true);
        assert!(set_reply.get("error").is_none());
        let unlock_dir = dir.join(MACOS_UNLOCK_SECRET_DIR);
        assert!(read_macos_unlock_secret(&unlock_dir, false).0);

        // Clear secret
        assert!(bridge.dispatch_command(
            CONTROLLED_NODE_AUTO_UNLOCK_MSG,
            &json!({
                "type": CONTROLLED_NODE_AUTO_UNLOCK_MSG,
                "requestId": "req-linux-clear",
                "action": "clear"
            }),
            &out_tx,
            &auth_rx,
        ));
        let clear_reply = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(clear_reply["type"], CONTROLLED_NODE_AUTO_UNLOCK_RESULT_MSG);
        assert_eq!(clear_reply["requestId"], "req-linux-clear");
        assert_eq!(clear_reply["ok"], true);
        assert_eq!(clear_reply["configured"], false);
        assert!(!read_macos_unlock_secret(&unlock_dir, false).0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn node_context_clears_on_disconnect_and_rejects_stale_or_unauth_channels() {
        let dir = std::env::temp_dir().join(format!("rd_ctx_disc_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cred = Arc::new(Mutex::new(test_cred()));
        let bridge = EdgeRemoteDesktopBridge::new(test_cfg(&dir), cred);
        let (out_tx1, _out_rx1) = mpsc::unbounded_channel();
        let (_auth_tx1, auth_rx1) = watch::channel(true);

        // Pre-auth notification before on_authenticated must NOT populate context
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_preauth",
                "daemonGeneration": 99
            }),
            &out_tx1,
            &auth_rx1,
        ));
        assert_eq!(
            bridge.node_authority_context(),
            NodeAuthorityContext::default()
        );

        // Authenticate connection 1 -> current updates context
        bridge.on_authenticated(out_tx1.clone(), auth_rx1.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_conn1",
                "daemonGeneration": 1
            }),
            &out_tx1,
            &auth_rx1,
        ));
        assert_eq!(bridge.node_authority_context().authoritative_host_id, "host_conn1");
        assert_eq!(bridge.node_authority_context().daemon_generation, Some(1));

        // Routine same-channel re-auth preserves current context
        bridge.on_authenticated(out_tx1.clone(), auth_rx1.clone());
        assert_eq!(bridge.node_authority_context().authoritative_host_id, "host_conn1");
        assert_eq!(bridge.node_authority_context().daemon_generation, Some(1));

        // Ordinary disconnect clears context and ignores stale channel frames
        bridge.on_disconnected();
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(bridge.node_authority_context().authoritative_host_id, "");
        assert_eq!(bridge.node_authority_context().daemon_generation, None);

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_stale_after_disc",
                "daemonGeneration": 2
            }),
            &out_tx1,
            &auth_rx1,
        ));
        assert_eq!(bridge.node_authority_context().authoritative_host_id, "");
        assert_eq!(bridge.node_authority_context().daemon_generation, None);

        // Reconnect on connection 2 accepts fresh node_context.current, while channel 1 remains rejected
        let (out_tx2, _out_rx2) = mpsc::unbounded_channel();
        let (_auth_tx2, auth_rx2) = watch::channel(true);
        bridge.on_authenticated(out_tx2.clone(), auth_rx2.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_stale_channel1",
                "daemonGeneration": 3
            }),
            &out_tx1,
            &auth_rx1,
        ));
        assert_eq!(bridge.node_authority_context().authoritative_host_id, "");

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_conn2",
                "daemonGeneration": 4
            }),
            &out_tx2,
            &auth_rx2,
        ));
        assert_eq!(bridge.node_authority_context().authoritative_host_id, "host_conn2");
        assert_eq!(bridge.node_authority_context().daemon_generation, Some(4));

        // Replacing connection via on_authenticated without prior disconnect also clears old context
        let (out_tx3, _out_rx3) = mpsc::unbounded_channel();
        let (_auth_tx3, auth_rx3) = watch::channel(true);
        bridge.on_authenticated(out_tx3, auth_rx3);
        assert_eq!(bridge.node_authority_context().authoritative_host_id, "");
        assert_eq!(bridge.node_authority_context().daemon_generation, None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn linux_desktop_provision_coordinates_with_worker_install_and_skips_when_feature_disabled() {
        use crate::remote_desktop::linux_desktop::LinuxDesktopProvisionFailure;

        let dir = std::env::temp_dir().join(format!("bridge_linux_desktop_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cfg_headless = test_cfg(&dir);
        let cred = Arc::new(Mutex::new(test_cred()));
        let (_auth_tx, auth_rx) = watch::channel(true);
        let (out_tx, _out_rx) = mpsc::unbounded_channel();

        let mk_launcher = || {
            Arc::new(DuplexTestLauncher::new(
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(AtomicUsize::new(0)),
            ))
        };

        // 1. Feature disabled (Linux Headless Edition): NEVER installs worker or desktop
        let bridge_disabled = EdgeRemoteDesktopBridge::with_test_launcher(
            cfg_headless.clone(),
            Arc::clone(&cred),
            false,
            false,
            mk_launcher(),
            Duration::from_secs(1),
            Duration::from_secs(1),
            Duration::from_secs(1),
        );
        bridge_disabled.on_authenticated(out_tx.clone(), auth_rx.clone());
        let epoch_disabled = bridge_disabled.inner.auth_epoch.load(Ordering::Acquire);
        let install_calls = Arc::new(StdMutex::new(0usize));
        let prov_calls = Arc::new(StdMutex::new(0usize));
        let ic = Arc::clone(&install_calls);
        let pc = Arc::clone(&prov_calls);
        let res_disabled = run_install_or_refresh_locked_with(
            &bridge_disabled.inner,
            epoch_disabled,
            &auth_rx,
            true,
            move |_, _, _| {
                *ic.lock().unwrap() += 1;
                async {
                    panic!("must not download worker when feature_enabled is false");
                }
            },
            move |_, _| {
                *pc.lock().unwrap() += 1;
                async {
                    panic!("must not provision desktop when feature_enabled is false");
                }
            },
            || None,
        )
        .await;
        assert_eq!(res_disabled.reason, "feature_disabled");
        assert_eq!(*install_calls.lock().unwrap(), 0);
        assert_eq!(*prov_calls.lock().unwrap(), 0);

        // 2. Headless Linux missing shared libs -> provisions desktop -> retries worker install and succeeds
        let bridge_enabled = EdgeRemoteDesktopBridge::with_test_launcher(
            cfg_headless,
            cred,
            true,
            false,
            mk_launcher(),
            Duration::from_secs(1),
            Duration::from_secs(1),
            Duration::from_secs(1),
        );
        bridge_enabled.on_authenticated(out_tx, auth_rx.clone());
        let epoch_enabled = bridge_enabled.inner.auth_epoch.load(Ordering::Acquire);

        let attempts = Arc::new(StdMutex::new(0usize));
        let prov_count = Arc::new(StdMutex::new(0usize));
        let a1 = Arc::clone(&attempts);
        let p1 = Arc::clone(&prov_count);
        let res_retry = run_install_or_refresh_locked_with(
            &bridge_enabled.inner,
            epoch_enabled,
            &auth_rx,
            true,
            move |_, _, cancel_cb| {
                assert!(
                    !cancel_cb(),
                    "cancel callback must remain false across initial attempt and desktop retry"
                );
                let mut g = a1.lock().unwrap();
                *g += 1;
                let attempt = *g;
                async move {
                    if attempt == 1 {
                        WorkerInstallOutcome {
                            updated: false,
                            installed_version: None,
                            target_version: Some("1.0.0".to_string()),
                            artifact_sha256: None,
                            reason: "linux_worker_missing_shared_libs".to_string(),
                            install_error_code: Some(REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED),
                        }
                    } else {
                        WorkerInstallOutcome {
                            updated: true,
                            installed_version: Some("1.0.0".to_string()),
                            target_version: Some("1.0.0".to_string()),
                            artifact_sha256: Some("abc".to_string()),
                            reason: "updated".to_string(),
                            install_error_code: None,
                        }
                    }
                }
            },
            move |exe, _| {
                assert!(exe.is_none());
                *p1.lock().unwrap() += 1;
                async {
                    Some(LinuxDesktopProvisionResult::Ok {
                        user: "imcodes-desktop".to_string(),
                    })
                }
            },
            || None,
        )
        .await;
        assert!(res_retry.updated);
        assert_eq!(res_retry.reason, "updated");
        assert_eq!(*attempts.lock().unwrap(), 2);
        assert_eq!(*prov_count.lock().unwrap(), 1);

        // 3. Worker install succeeds while display missing & sudo_required -> best-effort non-fatal
        let prov_sudo = Arc::new(StdMutex::new(0usize));
        let ps = Arc::clone(&prov_sudo);
        let res_nonfatal = run_install_or_refresh_locked_with(
            &bridge_enabled.inner,
            epoch_enabled,
            &auth_rx,
            true,
            |_, _, _| async {
                WorkerInstallOutcome {
                    updated: true,
                    installed_version: Some("1.0.1".to_string()),
                    target_version: Some("1.0.1".to_string()),
                    artifact_sha256: Some("def".to_string()),
                    reason: "updated".to_string(),
                    install_error_code: None,
                }
            },
            move |exe, _| {
                assert_eq!(exe, Some(PathBuf::from("/tmp/fake-linux-worker")));
                *ps.lock().unwrap() += 1;
                async {
                    Some(LinuxDesktopProvisionResult::Err {
                        reason: LinuxDesktopProvisionFailure::SudoRequired,
                        detail: Some("sudo apt-get install ...".to_string()),
                    })
                }
            },
            || Some(PathBuf::from("/tmp/fake-linux-worker")),
        )
        .await;
        assert!(res_nonfatal.updated);
        assert_eq!(res_nonfatal.reason, "updated");
        assert_eq!(*prov_sudo.lock().unwrap(), 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn linux_desktop_revoke_waits_for_subprocess_teardown_and_temp_cleanup_before_releasing_sidecar_lock() {
        use crate::remote_desktop::linux_desktop::{
            ensure_linux_desktop_if_needed_with, pick_linux_desktop_user,
            provision_linux_desktop_environment_with, run_supervised_tail_command,
            LinuxPackageManager, OUTPUT_TAIL_BYTES,
        };

        let dir = std::env::temp_dir().join(format!("bridge_ld_revoke_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cfg = test_cfg(&dir);
        let cred = Arc::new(Mutex::new(test_cred()));
        let (auth_tx, auth_rx) = watch::channel(true);
        let (out_tx, _out_rx) = mpsc::unbounded_channel();
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            cfg,
            cred,
            true,
            false,
            Arc::new(DuplexTestLauncher::new(
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(AtomicUsize::new(0)),
            )),
            Duration::from_secs(1),
            Duration::from_secs(1),
            Duration::from_secs(1),
        );
        bridge.on_authenticated(out_tx, auth_rx.clone());
        let epoch = bridge.inner.auth_epoch.load(Ordering::Acquire);

        let pid_file = dir.join("grandchild.pid");
        let pid_file_str = pid_file.to_string_lossy().into_owned();
        let entered = Arc::new(tokio::sync::Notify::new());
        let entered_clone = Arc::clone(&entered);
        let observed_temp_dir = Arc::new(StdMutex::new(None::<PathBuf>));
        let td_clone = Arc::clone(&observed_temp_dir);
        let inner_check = Arc::clone(&bridge.inner);

        let task_inner = Arc::clone(&bridge.inner);
        let task_auth_rx = auth_rx.clone();
        let task = tokio::spawn(async move {
            run_install_or_refresh_locked_with(
                &task_inner,
                epoch,
                &task_auth_rx,
                true,
                |_, _, _| async {
                    WorkerInstallOutcome {
                        updated: true,
                        installed_version: Some("1.0.0".to_string()),
                        target_version: Some("1.0.0".to_string()),
                        artifact_sha256: Some("abc".to_string()),
                        reason: "updated".to_string(),
                        install_error_code: None,
                    }
                },
                move |exe, cancel_ctx| {
                    let pf = pid_file_str.clone();
                    let ent = Arc::clone(&entered_clone);
                    let tdc = Arc::clone(&td_clone);
                    let lock_check = Arc::clone(&inner_check);
                    async move {
                        ensure_linux_desktop_if_needed_with(
                            exe.as_deref(),
                            || async { false },
                            |_| true,
                            move || {
                                provision_linux_desktop_environment_with(
                                    || true,
                                    || Some(LinuxPackageManager::Apt),
                                    || async { true },
                                    || Ok("alice:x:1000:1000::/home/alice:/bin/bash\n".to_string()),
                                    pick_linux_desktop_user,
                                    move |script_path, _args| {
                                        let td = script_path.parent().unwrap().to_path_buf();
                                        *tdc.lock().unwrap() = Some(td.clone());
                                        async move {
                                            ent.notify_one();
                                            let res = run_supervised_tail_command(
                                                std::ffi::OsString::from("sh"),
                                                vec![
                                                    std::ffi::OsString::from("-c"),
                                                    std::ffi::OsString::from(format!(
                                                        "sleep 30 & echo $! > \"{}\"; wait",
                                                        pf
                                                    )),
                                                ],
                                                None,
                                                Duration::from_secs(10),
                                                OUTPUT_TAIL_BYTES,
                                                cancel_ctx,
                                            )
                                            .await;
                                            // Sidecar commit lock MUST still be held while TempDirGuard unwinds!
                                            assert!(
                                                !try_acquire_sidecar_commit(&lock_check),
                                                "sidecar commit lock was released before provisioning unwound"
                                            );
                                            assert!(td.exists());
                                            res
                                        }
                                    },
                                )
                            },
                        )
                        .await
                    }
                },
                || Some(PathBuf::from("/tmp/fake-linux-worker")),
            )
            .await
        });

        entered.notified().await;
        tokio::time::sleep(Duration::from_millis(80)).await;
        // Sidecar lock is held and temp dir exists while desktop installer subprocess is running.
        assert!(!try_acquire_sidecar_commit(&bridge.inner));
        let td = observed_temp_dir.lock().unwrap().clone().unwrap();
        assert!(td.exists());

        // Revoke session auth: lock MUST only be released AFTER child process group dies & temp dir cleans up.
        let _ = auth_tx.send(false);
        let outcome = task.await.unwrap();
        assert_eq!(outcome.reason, "session_revoked");
        assert!(
            !td.exists(),
            "temp dir must be removed before bridge revoke returns"
        );
        if let Ok(raw_pid) = std::fs::read_to_string(&pid_file) {
            if let Ok(gpid) = raw_pid.trim().parse::<libc::pid_t>() {
                assert_ne!(
                    unsafe { libc::kill(gpid, 0) },
                    0,
                    "grandchild process {gpid} must be dead before lock release"
                );
            }
        }
        // Now sidecar lock MUST be cleanly re-acquirable.
        assert!(try_acquire_sidecar_commit(&bridge.inner));
        release_sidecar_commit(&bridge.inner);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn linux_desktop_missing_libs_retry_preserves_cancel_cb_after_real_supervised_subprocess_and_skips_retry_on_revoke() {
        use crate::remote_desktop::linux_desktop::{
            ensure_linux_desktop_if_needed_with, pick_linux_desktop_user,
            provision_linux_desktop_environment_with, run_supervised_tail_command,
            LinuxPackageManager, OUTPUT_TAIL_BYTES,
        };

        let dir = std::env::temp_dir().join(format!("bridge_ld_retry_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cfg = test_cfg(&dir);
        let cred = Arc::new(Mutex::new(test_cred()));
        let (auth_tx, auth_rx) = watch::channel(true);
        let (out_tx, _out_rx) = mpsc::unbounded_channel();
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            cfg,
            cred,
            true,
            false,
            Arc::new(DuplexTestLauncher::new(
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(AtomicUsize::new(0)),
            )),
            Duration::from_secs(1),
            Duration::from_secs(1),
            Duration::from_secs(1),
        );
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
        let epoch = bridge.inner.auth_epoch.load(Ordering::Acquire);

        // Part A: real two-stage supervised commands (sudo probe + script) succeed; retry worker sees !cancel_cb() and succeeds.
        let attempts = Arc::new(AtomicUsize::new(0));
        let att_a = Arc::clone(&attempts);
        let res_ok = run_install_or_refresh_locked_with(
            &bridge.inner,
            epoch,
            &auth_rx,
            true,
            move |_, _, cancel_cb| {
                assert!(
                    !cancel_cb(),
                    "cancel_cb must stay uncancelled before attempt and on retry after desktop provisioning"
                );
                let idx = att_a.fetch_add(1, Ordering::SeqCst);
                async move {
                    if idx == 0 {
                        WorkerInstallOutcome {
                            updated: false,
                            installed_version: None,
                            target_version: Some("1.0.0".to_string()),
                            artifact_sha256: None,
                            reason: "linux_worker_missing_shared_libs".to_string(),
                            install_error_code: Some(
                                REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                            ),
                        }
                    } else {
                        assert!(!cancel_cb(), "cancel_cb became poisoned during retry");
                        WorkerInstallOutcome {
                            updated: true,
                            installed_version: Some("1.0.0".to_string()),
                            target_version: Some("1.0.0".to_string()),
                            artifact_sha256: Some("abc".to_string()),
                            reason: "updated".to_string(),
                            install_error_code: None,
                        }
                    }
                }
            },
            move |exe, cancel_ctx| async move {
                ensure_linux_desktop_if_needed_with(
                    exe.as_deref(),
                    || async { false },
                    |_| true,
                    move || {
                        let elev_ctx = cancel_ctx.clone();
                        provision_linux_desktop_environment_with(
                            || true,
                            || Some(LinuxPackageManager::Apt),
                            move || async move {
                                let out = run_supervised_tail_command(
                                    std::ffi::OsString::from("sh"),
                                    vec![
                                        std::ffi::OsString::from("-c"),
                                        std::ffi::OsString::from("true"),
                                    ],
                                    None,
                                    Duration::from_secs(3),
                                    0,
                                    elev_ctx,
                                )
                                .await;
                                out.code == 0
                            },
                            || Ok("alice:x:1000:1000::/home/alice:/bin/bash\n".to_string()),
                            pick_linux_desktop_user,
                            move |_script_path, _args| async move {
                                run_supervised_tail_command(
                                    std::ffi::OsString::from("sh"),
                                    vec![
                                        std::ffi::OsString::from("-c"),
                                        std::ffi::OsString::from("echo desktop_done"),
                                    ],
                                    None,
                                    Duration::from_secs(5),
                                    OUTPUT_TAIL_BYTES,
                                    cancel_ctx,
                                )
                                .await
                            },
                        )
                    },
                )
                .await
            },
            || None,
        )
        .await;
        assert!(res_ok.updated);
        assert_eq!(res_ok.reason, "updated");
        assert_eq!(attempts.load(Ordering::SeqCst), 2);

        // Part B: parent auth revocation during desktop provisioning skips retry stage completely and cleans temp dir before lock release.
        let attempts_rev = Arc::new(AtomicUsize::new(0));
        let att_b = Arc::clone(&attempts_rev);
        let entered = Arc::new(tokio::sync::Notify::new());
        let ent_b = Arc::clone(&entered);
        let td_rev = Arc::new(StdMutex::new(None::<PathBuf>));
        let td_b = Arc::clone(&td_rev);
        let inner_rev = Arc::clone(&bridge.inner);
        let auth_rx_rev = auth_rx.clone();
        let task = tokio::spawn(async move {
            run_install_or_refresh_locked_with(
                &inner_rev,
                epoch,
                &auth_rx_rev,
                true,
                move |_, _, cancel_cb| {
                    assert!(!cancel_cb());
                    let idx = att_b.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(idx, 0, "retry phase 2 must never start after parent cancel");
                    async {
                        WorkerInstallOutcome {
                            updated: false,
                            installed_version: None,
                            target_version: Some("1.0.0".to_string()),
                            artifact_sha256: None,
                            reason: "linux_worker_missing_shared_libs".to_string(),
                            install_error_code: Some(
                                REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                            ),
                        }
                    }
                },
                move |exe, cancel_ctx| {
                    let ent = Arc::clone(&ent_b);
                    let tdc = Arc::clone(&td_b);
                    async move {
                        ensure_linux_desktop_if_needed_with(
                            exe.as_deref(),
                            || async { false },
                            |_| true,
                            move || {
                                provision_linux_desktop_environment_with(
                                    || true,
                                    || Some(LinuxPackageManager::Apt),
                                    || async { true },
                                    || {
                                        Ok("alice:x:1000:1000::/home/alice:/bin/bash\n"
                                            .to_string())
                                    },
                                    pick_linux_desktop_user,
                                    move |script_path, _args| {
                                        let td = script_path.parent().unwrap().to_path_buf();
                                        *tdc.lock().unwrap() = Some(td.clone());
                                        async move {
                                            ent.notify_one();
                                            run_supervised_tail_command(
                                                std::ffi::OsString::from("sh"),
                                                vec![
                                                    std::ffi::OsString::from("-c"),
                                                    std::ffi::OsString::from("sleep 10"),
                                                ],
                                                None,
                                                Duration::from_secs(10),
                                                OUTPUT_TAIL_BYTES,
                                                cancel_ctx,
                                            )
                                            .await
                                        }
                                    },
                                )
                            },
                        )
                        .await
                    }
                },
                || None,
            )
            .await
        });

        entered.notified().await;
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert!(!try_acquire_sidecar_commit(&bridge.inner));
        let td_path = td_rev.lock().unwrap().clone().unwrap();
        assert!(td_path.exists());

        let _ = auth_tx.send(false);
        let outcome = task.await.unwrap();
        assert_eq!(outcome.reason, "session_revoked");
        assert_eq!(attempts_rev.load(Ordering::SeqCst), 1);
        assert!(!td_path.exists());
        assert!(try_acquire_sidecar_commit(&bridge.inner));
        release_sidecar_commit(&bridge.inner);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn linux_desktop_termination_unconfirmed_returns_promptly_logs_warning_and_releases_sidecar_lock() {
        use crate::remote_desktop::linux_desktop::{
            ensure_linux_desktop_if_needed_with, pick_linux_desktop_user_with,
            provision_linux_desktop_environment_outcome_with, LinuxPackageManager,
            ScriptExecOutcome,
        };

        let dir = std::env::temp_dir().join(format!("bridge_ld_unconf_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cfg = test_cfg(&dir);
        let cred = Arc::new(Mutex::new(test_cred()));
        let (auth_tx, auth_rx) = watch::channel(true);
        let (out_tx, _out_rx) = mpsc::unbounded_channel();
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            cfg,
            cred,
            true,
            false,
            Arc::new(DuplexTestLauncher::new(
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(AtomicUsize::new(0)),
            )),
            Duration::from_secs(1),
            Duration::from_secs(1),
            Duration::from_secs(1),
        );
        for missing_libs_case in [false, true] {
            bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
            let epoch = bridge.inner.auth_epoch.load(Ordering::Acquire);

            let td_observed: Arc<StdMutex<Option<PathBuf>>> = Arc::new(StdMutex::new(None));
            let td_clone = Arc::clone(&td_observed);
            let entered = Arc::new(tokio::sync::Notify::new());
            let ent_clone = Arc::clone(&entered);
            let warnings: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
            let warn_clone = Arc::clone(&warnings);

            let inner_run = Arc::clone(&bridge.inner);
            let auth_rx_run = auth_rx.clone();
            let task = tokio::spawn(async move {
                run_install_or_refresh_locked_with_diag(
                    &inner_run,
                    epoch,
                    &auth_rx_run,
                    true,
                    move |_, _, _| async move {
                        if missing_libs_case {
                            WorkerInstallOutcome {
                                updated: false,
                                installed_version: None,
                                target_version: Some("1.0.0".to_string()),
                                artifact_sha256: Some("abc".to_string()),
                                reason: "linux_worker_missing_shared_libs".to_string(),
                                install_error_code: Some(
                                    REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                                ),
                            }
                        } else {
                            WorkerInstallOutcome {
                                updated: true,
                                installed_version: Some("1.0.0".to_string()),
                                target_version: Some("1.0.0".to_string()),
                                artifact_sha256: Some("abc".to_string()),
                                reason: "updated".to_string(),
                                install_error_code: None,
                            }
                        }
                    },
                    move |exe, _cancel_ctx| {
                        let tdc = Arc::clone(&td_clone);
                        let ent = Arc::clone(&ent_clone);
                        async move {
                            ensure_linux_desktop_if_needed_with(
                                exe.as_deref(),
                                || async { false },
                                |_| !missing_libs_case,
                                move || {
                                    provision_linux_desktop_environment_outcome_with(
                                        || true,
                                        || Some(LinuxPackageManager::Apt),
                                        || async { true },
                                        || {
                                            Ok("alice:x:1000:1000::/home/alice:/bin/bash\n"
                                                .to_string())
                                        },
                                        |passwd| pick_linux_desktop_user_with(passwd, |_| true),
                                        move |script_path, _args| {
                                            *tdc.lock().unwrap() =
                                                Some(script_path.parent().unwrap().to_path_buf());
                                            async move {
                                                ent.notify_one();
                                                tokio::time::sleep(Duration::from_millis(30)).await;
                                                ScriptExecOutcome::TerminationUnconfirmed {
                                                    detail: "elevated child EPERM; may still be finishing".to_string(),
                                                }
                                            }
                                        },
                                    )
                                },
                            )
                            .await
                        }
                    },
                    || Some(PathBuf::from("/tmp/fake-linux-worker")),
                    move |msg| warn_clone.lock().unwrap().push(msg.to_string()),
                )
                .await
            });

            entered.notified().await;
            let _ = auth_tx.send(false);
            let outcome = task.await.unwrap();
            assert_eq!(outcome.reason, "session_revoked");

            let logged = warnings.lock().unwrap();
            assert!(
                logged.iter().any(|w| {
                    w.contains("termination_unconfirmed")
                        && w.contains("elevated child EPERM; may still be finishing")
                }),
                "expected local non-fatal TerminationUnconfirmed diagnostic on revoke (missing_libs_case={missing_libs_case}), got: {logged:?}"
            );

            let td = td_observed.lock().unwrap().clone().unwrap();
            assert!(!td.exists(), "temp dir must be cleaned up on bounded exit");
            assert!(try_acquire_sidecar_commit(&bridge.inner));
            release_sidecar_commit(&bridge.inner);
            let _ = auth_tx.send(true);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_access_state_persists_reloads_and_fails_closed_on_malformed_or_insecure_file() {
        let dir = std::env::temp_dir().join(format!("imcodes-rd-access-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cred = Arc::new(Mutex::new(test_cred()));
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let caps = Arc::new(StdMutex::new(vec![
            "remote.desktop.windows.h264.v2".into(),
            "remote.desktop.input.v1".into(),
        ]));
        let launcher = Arc::new(DuplexTestLauncher::new(
            seen.clone(),
            caps,
            Arc::new(AtomicUsize::new(0)),
        ));

        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            cred.clone(),
            true,
            true,
            launcher.clone(),
            Duration::from_secs(2),
            Duration::from_secs(2),
            Duration::from_secs(2),
        );
        assert!(!bridge.is_paused());
        assert!(bridge
            .capabilities()
            .contains(&"remote.desktop.windows.h264.v2".to_string()));

        let mut cap_rx = bridge.capability_watch().unwrap();
        bridge.set_paused(true).await.unwrap();
        assert!(bridge.is_paused());
        assert!(cap_rx.changed().await.is_ok());
        assert_eq!(
            bridge.capabilities(),
            vec![REMOTE_DESKTOP_ACCESS_PAUSED_CAPABILITY.to_string()]
        );

        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_PREPARE, &make_prepare("s_blocked"), &out_tx, &auth_rx));
        let term = out_rx.recv().await.unwrap();
        assert_eq!(term["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(term["reason"], REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE);
        assert_eq!(term["detail"], "access_paused");
        assert!(seen.lock().unwrap().is_empty(), "worker must not start when paused");

        // Reloading from disk preserves paused=true
        let bridge_reloaded = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            cred.clone(),
            true,
            true,
            launcher.clone(),
            Duration::from_secs(2),
            Duration::from_secs(2),
            Duration::from_secs(2),
        );
        assert!(bridge_reloaded.is_paused());

        // Resume restores worker capabilities
        bridge_reloaded.set_paused(false).await.unwrap();
        assert!(!bridge_reloaded.is_paused());
        assert!(bridge_reloaded
            .capabilities()
            .contains(&"remote.desktop.windows.h264.v2".to_string()));

        // Malformed file fails closed
        let state_path = dir.join(REMOTE_DESKTOP_ACCESS_STATE_FILE);
        fs::write(&state_path, b"{not json").unwrap();
        let bridge_corrupt = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            cred.clone(),
            true,
            true,
            launcher.clone(),
            Duration::from_secs(2),
            Duration::from_secs(2),
            Duration::from_secs(2),
        );
        assert!(bridge_corrupt.is_paused());

        // World-readable file fails closed on Unix
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::write(&state_path, br#"{"version":1,"paused":false}"#).unwrap();
            fs::set_permissions(&state_path, fs::Permissions::from_mode(0o644)).unwrap();
            let bridge_insecure = EdgeRemoteDesktopBridge::with_test_launcher(
                test_cfg(&dir),
                cred,
                true,
                true,
                launcher,
                Duration::from_secs(2),
                Duration::from_secs(2),
                Duration::from_secs(2),
            );
            assert!(bridge_insecure.is_paused());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_panel_disconnect_stop_all_traffic_and_ipc_access_state() {
        let dir = std::env::temp_dir().join(format!("imcodes-rd-local-ops-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cred = Arc::new(Mutex::new(test_cred()));
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let caps = Arc::new(StdMutex::new(vec!["remote.desktop.windows.h264.v2".into()]));
        let recorded = Arc::new(StdMutex::new(Vec::new()));
        let launcher = Arc::new(
            DuplexTestLauncher::new(seen, caps, Arc::new(AtomicUsize::new(0)))
                .with_recorded_commands(recorded.clone()),
        );

        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            cred,
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_PREPARE, &make_prepare("sess_live"), &out_tx, &auth_rx));
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if !bridge.inner.core.lock().await.active_session_ids().is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        // Simulate worker status + local traffic telemetry frames
        {
            let mut core = bridge.inner.core.lock().await;
            let status_line = json!({
                "type": crate::remote_desktop::REMOTE_DESKTOP_MSG_STATUS,
                "requestId": "req_1",
                "sessionId": "sess_live",
                "capability": sample_cap(),
                "mode": "control",
                "inputEpoch": 1,
                "state": "direct",
                "inputEnabled": true,
                "peerConnected": true
            })
            .to_string();
            assert!(matches!(
                core.push_inbound_line(&status_line, None),
                crate::remote_desktop::ipc::WorkerInboundOutcome::Forward(_)
            ));
            let traffic_line = json!({
                "type": crate::remote_desktop::REMOTE_DESKTOP_TRAFFIC_WORKER_MSG,
                "requestId": "req_1",
                "sessionId": "sess_live",
                "capability": sample_cap(),
                "transportId": "peer_1",
                "bytesSent": 1024,
                "bytesReceived": 4096
            })
            .to_string();
            assert!(matches!(
                core.push_inbound_line(&traffic_line, None),
                crate::remote_desktop::ipc::WorkerInboundOutcome::Ignore
            ));
        }

        let snap = bridge.status_snapshot().await;
        assert_eq!(snap.connections.len(), 1);
        assert_ne!(snap.connections[0].id, "sess_live");
        assert_eq!(snap.connections[0].label, "#1");
        assert_eq!(snap.connections[0].mode, "control");
        assert_eq!(snap.traffic.total.bytes_sent, 1024);
        assert_eq!(snap.traffic.total.bytes_received, 4096);

        assert!(!bridge.disconnect("missing_public_id").await.unwrap());
        let pub_id = snap.connections[0].id.clone();
        assert!(bridge.disconnect(&pub_id).await.unwrap());

        // DuplexTestLauncher auto-emits TERMINAL on STOP
        let term = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Some(msg) = out_rx.recv().await {
                    if msg.get("type").and_then(|v| v.as_str()) == Some(REMOTE_DESKTOP_MSG_TERMINAL) {
                        break msg;
                    }
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(term["sessionId"], "sess_live");

        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if bridge.status_snapshot().await.connections.is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        let snap_after = bridge.status_snapshot().await;
        assert!(snap_after.connections.is_empty());
        assert_eq!(snap_after.traffic.connections.len(), 1);
        assert!(snap_after.traffic.connections[0].ended_at.is_some());

        // Toggle pause forwards local_access_state to warm worker over IPC
        tokio::time::timeout(Duration::from_secs(2), async {
            while bridge.inner.worker_handle.lock().await.is_some() || bridge.is_upgrade_blocked() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let epoch = bridge.inner.auth_epoch.load(Ordering::Acquire);
        ensure_worker_started(&bridge.inner, epoch, &auth_rx)
            .await
            .expect("warm worker should start for pause forwarding");
        bridge.set_paused(true).await.unwrap();
        bridge.set_paused(false).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let recs = recorded.lock().unwrap().clone();
                let has_paused = recs.iter().any(|v| {
                    v.get("type").and_then(|t| t.as_str()) == Some(REMOTE_DESKTOP_LOCAL_ACCESS_STATE_MSG)
                        && v.get("paused").and_then(|p| p.as_bool()) == Some(true)
                });
                let has_resumed = recs.iter().any(|v| {
                    v.get("type").and_then(|t| t.as_str()) == Some(REMOTE_DESKTOP_LOCAL_ACCESS_STATE_MSG)
                        && v.get("paused").and_then(|p| p.as_bool()) == Some(false)
                });
                if has_paused && has_resumed {
                    break;
                }
                drop(recs);
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn concurrent_set_paused_and_prepare_linearize_without_admitting_session_after_pause() {
        let dir = std::env::temp_dir().join(format!("imcodes-rd-pause-race-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cred = Arc::new(Mutex::new(test_cred()));
        let recorded = Arc::new(StdMutex::new(Vec::new()));
        let start_entered = Arc::new(tokio::sync::Notify::new());
        let allow_finish = Arc::new(tokio::sync::Notify::new());

        struct GateWorkerLauncher {
            inner: DuplexTestLauncher,
            start_entered: Arc<tokio::sync::Notify>,
            allow_finish: Arc<tokio::sync::Notify>,
        }

        impl WorkerLauncher for GateWorkerLauncher {
            fn start_worker(
                &self,
                connection_generation: u64,
                event_tx: mpsc::UnboundedSender<WorkerEvent>,
            ) -> crate::remote_desktop::ipc::BoxFuture<
                '_,
                Result<(WorkerSessionHandle, Option<String>), String>,
            > {
                let start_entered = self.start_entered.clone();
                let allow_finish = self.allow_finish.clone();
                let fut = self.inner.start_worker(connection_generation, event_tx);
                Box::pin(async move {
                    start_entered.notify_one();
                    allow_finish.notified().await;
                    fut.await
                })
            }

            fn runtime_capabilities(&self) -> Vec<String> {
                self.inner.runtime_capabilities()
            }
        }

        let launcher = Arc::new(GateWorkerLauncher {
            inner: DuplexTestLauncher::new(
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(StdMutex::new(vec!["remote.desktop.windows.h264.v2".into()])),
                Arc::new(AtomicUsize::new(0)),
            )
            .with_recorded_commands(recorded.clone()),
            start_entered: start_entered.clone(),
            allow_finish: allow_finish.clone(),
        });
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            cred,
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sess_race_1"),
            &out_tx,
            &auth_rx,
        ));
        start_entered.notified().await;

        // Pause concurrently while slow worker startup is still in flight
        bridge.set_paused(true).await.unwrap();
        allow_finish.notify_one();

        let term = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(term["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(term["sessionId"], "sess_race_1");
        assert_eq!(term["reason"], REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE);
        assert_eq!(term["detail"], "access_paused");

        // Fence cleared, zero active sessions, and zero PREPARE forwarded to worker
        assert!(!bridge.is_upgrade_blocked());
        assert!(bridge.inner.core.lock().await.active_session_ids().is_empty());
        tokio::time::sleep(Duration::from_millis(30)).await;
        let recs = recorded.lock().unwrap().clone();
        assert!(
            !recs
                .iter()
                .any(|v| v.get("type").and_then(|t| t.as_str()) == Some(REMOTE_DESKTOP_MSG_PREPARE)),
            "worker must not receive PREPARE when pause linearized ahead of track/send: {recs:?}"
        );
        assert!(recs.iter().any(|v| {
            v.get("type").and_then(|t| t.as_str()) == Some(REMOTE_DESKTOP_LOCAL_ACCESS_STATE_MSG)
                && v.get("paused").and_then(|p| p.as_bool()) == Some(true)
        }));

        // Resuming allows subsequent PREPARE to succeed normally
        bridge.set_paused(false).await.unwrap();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sess_after_resume"),
            &out_tx,
            &auth_rx,
        ));
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if bridge
                    .inner
                    .core
                    .lock()
                    .await
                    .active_session_ids()
                    .contains("sess_after_resume")
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn concurrent_resume_and_worker_install_converge_to_unpaused_worker_state_and_conserve_reservations() {
        let dir = std::env::temp_dir().join(format!("imcodes-rd-resume-race-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cred = Arc::new(Mutex::new(test_cred()));
        let recorded = Arc::new(StdMutex::new(Vec::new()));
        let start_entered = Arc::new(tokio::sync::Notify::new());
        let allow_finish = Arc::new(tokio::sync::Notify::new());

        struct GateResumeLauncher {
            inner: DuplexTestLauncher,
            start_entered: Arc<tokio::sync::Notify>,
            allow_finish: Arc<tokio::sync::Notify>,
        }

        impl WorkerLauncher for GateResumeLauncher {
            fn start_worker(
                &self,
                connection_generation: u64,
                event_tx: mpsc::UnboundedSender<WorkerEvent>,
            ) -> crate::remote_desktop::ipc::BoxFuture<
                '_,
                Result<(WorkerSessionHandle, Option<String>), String>,
            > {
                let start_entered = self.start_entered.clone();
                let allow_finish = self.allow_finish.clone();
                let fut = self.inner.start_worker(connection_generation, event_tx);
                Box::pin(async move {
                    start_entered.notify_one();
                    allow_finish.notified().await;
                    fut.await
                })
            }

            fn runtime_capabilities(&self) -> Vec<String> {
                self.inner.runtime_capabilities()
            }
        }

        let launcher = Arc::new(GateResumeLauncher {
            inner: DuplexTestLauncher::new(
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(StdMutex::new(vec!["remote.desktop.windows.h264.v2".into()])),
                Arc::new(AtomicUsize::new(0)),
            )
            .with_recorded_commands(recorded.clone()),
            start_entered: start_entered.clone(),
            allow_finish: allow_finish.clone(),
        });
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            cred,
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        // Queue TWO PREPARE items for the same session_id while worker startup is suspended:
        // prepare_counts["sess_dup"] == 2 initially.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sess_dup"),
            &out_tx,
            &auth_rx,
        ));
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sess_dup"),
            &out_tx,
            &auth_rx,
        ));
        start_entered.notified().await;
        assert_eq!(
            bridge.inner.fence.lock().unwrap().prepare_counts.get("sess_dup").copied(),
            Some(2),
            "both queued PREPAREs must hold independent reservations"
        );

        // Pause while slow worker start is in flight, then resume right around handle install.
        bridge.set_paused(true).await.unwrap();
        let bridge_resume = bridge.clone();
        let resume_task = tokio::spawn(async move {
            bridge_resume.set_paused(false).await.unwrap();
        });
        allow_finish.notify_one();
        resume_task.await.unwrap();

        // Wait for both queued items on sess_dup to finish processing.
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let remaining = bridge
                    .inner
                    .fence
                    .lock()
                    .unwrap()
                    .prepare_counts
                    .get("sess_dup")
                    .copied()
                    .unwrap_or(0);
                if remaining == 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        // Conservation check: neither item double-decremented nor leaked reservation.
        assert!(bridge
            .inner
            .fence
            .lock()
            .unwrap()
            .prepare_counts
            .is_empty());

        // Wait briefly for worker pipe reader to record all IPC frames, then check final
        // local_access_state on the installed worker handle is consistent with !is_paused().
        tokio::time::sleep(Duration::from_millis(40)).await;
        let recs = recorded.lock().unwrap().clone();
        let access_states: Vec<bool> = recs
            .iter()
            .filter(|v| {
                v.get("type").and_then(|t| t.as_str()) == Some(REMOTE_DESKTOP_LOCAL_ACCESS_STATE_MSG)
            })
            .filter_map(|v| v.get("paused").and_then(|p| p.as_bool()))
            .collect();
        if let Some(&last_state) = access_states.last() {
            assert!(
                !last_state,
                "installed worker must never retain stale paused=true after concurrent resume: {access_states:?}"
            );
        }

        // Clean drain of any terminal emitted before resume took effect
        while out_rx.try_recv().is_ok() {}
        assert!(!bridge.is_paused());

        // Subsequent PREPARE succeeds cleanly
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sess_post_resume"),
            &out_tx,
            &auth_rx,
        ));
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if bridge
                    .inner
                    .core
                    .lock()
                    .await
                    .active_session_ids()
                    .contains("sess_post_resume")
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sequential_sessions_recycle_idle_worker_on_next_prepare_and_clear_fence() {
        let dir = std::env::temp_dir().join(format!("rd_br_recycle_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let seen_order = Arc::new(StdMutex::new(Vec::new()));
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::clone(&seen_order),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::clone(&spawn_count),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        let cap = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_seq_1"),
            &out_tx,
            &auth_rx,
        ));
        let m1 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m1["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(m1["sessionId"], "sid_seq_1");
        assert_eq!(spawn_count.load(Ordering::Acquire), 1);

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_STOP,
            &json!({
                "type": REMOTE_DESKTOP_MSG_STOP,
                "requestId": "req_stop_seq1",
                "sessionId": "sid_seq_1",
                "capability": cap,
            }),
            &out_tx,
            &auth_rx,
        ));
        let t1 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(t1["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(t1["sessionId"], "sid_seq_1");

        // Dirty idle worker is asynchronously recycled in the background once all sessions end.
        tokio::time::timeout(Duration::from_secs(2), async {
            while bridge.is_upgrade_blocked()
                || bridge.inner.worker_handle.lock().await.is_some()
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(bridge.inner.worker_handle.lock().await.is_none());
        assert_eq!(spawn_count.load(Ordering::Acquire), 1);

        // Next sequential PREPARE spawns gen 2 immediately without reusing dirty gen 1.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_seq_2"),
            &out_tx,
            &auth_rx,
        ));
        let m2 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m2["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(m2["sessionId"], "sid_seq_2");
        assert_eq!(spawn_count.load(Ordering::Acquire), 2);

        tokio::time::timeout(Duration::from_secs(2), async {
            while !bridge.inner.fence.lock().unwrap().pending_cleanups.is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_STOP,
            &json!({
                "type": REMOTE_DESKTOP_MSG_STOP,
                "requestId": "req_stop_seq2",
                "sessionId": "sid_seq_2",
                "capability": cap,
            }),
            &out_tx,
            &auth_rx,
        ));
        let t2 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(t2["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        tokio::time::timeout(Duration::from_secs(2), async {
            while bridge.is_upgrade_blocked() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(!bridge.is_upgrade_blocked());
        assert!(bridge.inner.fence.lock().unwrap().pending_cleanups.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn concurrent_sessions_reuse_single_active_worker_without_recycling() {
        let dir = std::env::temp_dir().join(format!("rd_br_reuse_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let seen_order = Arc::new(StdMutex::new(Vec::new()));
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::clone(&seen_order),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::clone(&spawn_count),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        let cap = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_con_1"),
            &out_tx,
            &auth_rx,
        ));
        let m1 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m1["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(m1["sessionId"], "sid_con_1");
        assert_eq!(spawn_count.load(Ordering::Acquire), 1);

        // Concurrent second session shares the live worker without tearing down sid_con_1.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_con_2"),
            &out_tx,
            &auth_rx,
        ));
        let m2 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m2["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(m2["sessionId"], "sid_con_2");
        assert_eq!(spawn_count.load(Ordering::Acquire), 1);

        assert!(bridge.dispatch_command(
            "remote_desktop.offer",
            &json!({
                "type": "remote_desktop.offer",
                "requestId": "req_offer_con_1",
                "sessionId": "sid_con_1",
                "capability": cap,
                "sdp": "v=0-offer",
            }),
            &out_tx,
            &auth_rx,
        ));
        let ans1 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ans1["type"], REMOTE_DESKTOP_MSG_ANSWER);
        assert_eq!(ans1["sessionId"], "sid_con_1");
        assert_eq!(spawn_count.load(Ordering::Acquire), 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn idle_recycle_waits_for_confirmed_worker_exit_before_spawning_and_recovers_after_exit() {
        let dir = std::env::temp_dir().join(format!("rd_br_stubborn_rec_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let (release_tx, release_rx) = watch::channel(false);
        let seen_order = Arc::new(StdMutex::new(Vec::new()));
        let spawn_count = Arc::new(AtomicUsize::new(0));

        // Hold only the first worker generation on close so recycle confirmation times out.
        struct HoldFirstCloseLauncher {
            inner: DuplexTestLauncher,
            release_rx: watch::Receiver<bool>,
        }
        impl WorkerLauncher for HoldFirstCloseLauncher {
            fn start_worker(
                &self,
                connection_generation: u64,
                event_tx: mpsc::UnboundedSender<WorkerEvent>,
            ) -> crate::remote_desktop::ipc::BoxFuture<
                '_,
                Result<(WorkerSessionHandle, Option<String>), String>,
            > {
                if connection_generation == 1 {
                    let mut hold = self.inner.clone_with_hold(self.release_rx.clone());
                    hold.auto_emit_terminal_on_stop = true;
                    Box::pin(async move {
                        hold.start_worker(connection_generation, event_tx).await
                    })
                } else {
                    self.inner.start_worker(connection_generation, event_tx)
                }
            }
            fn runtime_capabilities(&self) -> Vec<String> {
                self.inner.runtime_capabilities()
            }
        }

        let launcher = Arc::new(HoldFirstCloseLauncher {
            inner: DuplexTestLauncher::new(
                Arc::clone(&seen_order),
                Arc::new(StdMutex::new(Vec::new())),
                Arc::clone(&spawn_count),
            ),
            release_rx,
        });
        let mut bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        bridge
            .set_upgrade_shutdown_timeouts_for_test(
                Duration::from_millis(20),
                Duration::from_millis(30),
            )
            .await;

        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_stub_1"),
            &out_tx,
            &auth_rx,
        ));
        let m1 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m1["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(spawn_count.load(Ordering::Acquire), 1);

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_STOP,
            &json!({
                "type": REMOTE_DESKTOP_MSG_STOP,
                "requestId": "req_stop_stub_1",
                "sessionId": "sid_stub_1",
                "capability": sample_cap(),
            }),
            &out_tx,
            &auth_rx,
        ));
        let t1 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(t1["type"], REMOTE_DESKTOP_MSG_TERMINAL);

        // Next PREPARE either triggers recycle directly (`worker_recycle_timeout`) or
        // observes the already-started background dirty cleanup (`worker_cleanup_pending`),
        // both failing closed without spawning gen2 prematurely.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_stub_2"),
            &out_tx,
            &auth_rx,
        ));
        let t2 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(t2["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(t2["sessionId"], "sid_stub_2");
        assert_eq!(t2["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
        assert!(
            matches!(
                t2["detail"].as_str(),
                Some("worker_recycle_timeout" | "worker_cleanup_pending")
            ),
            "unexpected recycle block detail: {:?}",
            t2["detail"]
        );
        assert_eq!(spawn_count.load(Ordering::Acquire), 1);
        assert!(bridge.is_upgrade_blocked());
        assert!(bridge.inner.fence.lock().unwrap().pending_cleanups.contains(&1));

        // Another PREPARE while gen1 exit is still unconfirmed also stays gated without spawning.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_stub_3"),
            &out_tx,
            &auth_rx,
        ));
        let t3 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(t3["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(t3["detail"], "worker_cleanup_pending");
        assert_eq!(spawn_count.load(Ordering::Acquire), 1);

        // Once gen1 confirms exit, background reaper clears pending_cleanups and retry succeeds.
        let _ = release_tx.send(true);
        tokio::time::timeout(Duration::from_secs(2), async {
            while bridge.is_upgrade_blocked() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_stub_4"),
            &out_tx,
            &auth_rx,
        ));
        let m4 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m4["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(m4["sessionId"], "sid_stub_4");
        assert_eq!(spawn_count.load(Ordering::Acquire), 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn closed_ipc_handle_without_confirmed_exit_waits_for_exit_before_spawning_next_worker() {
        let dir = std::env::temp_dir().join(format!("rd_br_closed_noexit_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::clone(&spawn_count),
        ));
        let mut bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        bridge
            .set_upgrade_shutdown_timeouts_for_test(
                Duration::from_millis(20),
                Duration::from_millis(30),
            )
            .await;

        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        // Install a handle whose IPC is already closed (closed=true), while process exit is
        // still unconfirmed (exit_rx=false) and WorkerEvent::Disconnected has not taken worker_handle.
        let (cmd_tx, _cmd_rx) = mpsc::unbounded_channel();
        let closed = Arc::new(StdMutex::new(true));
        let (closed_tx, closed_rx) = watch::channel(true);
        let (exit_tx, exit_rx) = watch::channel(false);
        drop(closed_tx);
        *bridge.inner.worker_handle.lock().await =
            Some(WorkerSessionHandle::from_raw_with_close_for_test(
                cmd_tx,
                77,
                None,
                closed,
                closed_rx,
                Some(exit_rx),
            ));
        bridge
            .inner
            .last_prepare_worker_gen
            .store(77, Ordering::Release);
        {
            let mut core = bridge.inner.core.lock().await;
            core.track_command(&make_prepare("sid_stale_0"), 77, None, Instant::now())
                .unwrap();
            let mut state = bridge.inner.fence.lock().unwrap();
            state.active_sessions = core.active_session_ids();
        }

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_closed_1"),
            &out_tx,
            &auth_rx,
        ));
        let first = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let second = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let terms = [first, second];
        let stale_term = terms
            .iter()
            .find(|m| m["sessionId"] == "sid_stale_0")
            .expect("stale generation session must be failed on closed-handle cleanup");
        assert_eq!(stale_term["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(stale_term["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
        let new_term = terms
            .iter()
            .find(|m| m["sessionId"] == "sid_closed_1")
            .expect("incoming PREPARE must fail closed while old process exit is unconfirmed");
        assert_eq!(new_term["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(new_term["detail"], "worker_recycle_timeout");

        assert_eq!(
            spawn_count.load(Ordering::Acquire),
            0,
            "new worker must not spawn when closed handle has unconfirmed exit"
        );
        assert!(
            bridge.inner.worker_handle.lock().await.is_none(),
            "closed handle must have been taken for confirmed cleanup"
        );
        assert!(
            bridge.inner.core.lock().await.active_session_ids().is_empty(),
            "stale generation session must be cleared from core"
        );
        assert!(
            bridge
                .inner
                .fence
                .lock()
                .unwrap()
                .pending_cleanups
                .contains(&77)
        );
        assert!(bridge.is_upgrade_blocked());

        // Subsequent PREPARE while exit is still unconfirmed must also refuse to spawn.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_closed_2"),
            &out_tx,
            &auth_rx,
        ));
        let t2 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(t2["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(t2["sessionId"], "sid_closed_2");
        assert_eq!(t2["detail"], "worker_cleanup_pending");
        assert_eq!(spawn_count.load(Ordering::Acquire), 0);

        // Once the old worker finally exits, pending_cleanups clears and the next PREPARE spawns.
        let _ = exit_tx.send(true);
        tokio::time::timeout(Duration::from_secs(2), async {
            while bridge.is_upgrade_blocked() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_closed_3"),
            &out_tx,
            &auth_rx,
        ));
        let m3 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m3["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(m3["sessionId"], "sid_closed_3");
        assert_eq!(spawn_count.load(Ordering::Acquire), 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn concurrent_prepare_and_terminal_linearize_without_sending_to_recycled_or_reusing_idle_worker() {
        let dir = std::env::temp_dir().join(format!("rd_br_lin_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let gen1_cmds = Arc::new(StdMutex::new(Vec::<Value>::new()));
        let gen2_cmds = Arc::new(StdMutex::new(Vec::<Value>::new()));
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let gen2_start_entered = Arc::new(tokio::sync::Notify::new());
        let allow_gen2_start = Arc::new(tokio::sync::Notify::new());

        struct GenTrackingLauncher {
            inner: DuplexTestLauncher,
            gen1_cmds: Arc<StdMutex<Vec<Value>>>,
            gen2_cmds: Arc<StdMutex<Vec<Value>>>,
            gen2_start_entered: Arc<tokio::sync::Notify>,
            allow_gen2_start: Arc<tokio::sync::Notify>,
        }
        impl WorkerLauncher for GenTrackingLauncher {
            fn start_worker(
                &self,
                connection_generation: u64,
                event_tx: mpsc::UnboundedSender<WorkerEvent>,
            ) -> crate::remote_desktop::ipc::BoxFuture<
                '_,
                Result<(WorkerSessionHandle, Option<String>), String>,
            > {
                let mut child = self.inner.clone_with_recorded(if connection_generation == 1 {
                    Arc::clone(&self.gen1_cmds)
                } else {
                    Arc::clone(&self.gen2_cmds)
                });
                child.auto_emit_terminal_on_stop = true;
                if connection_generation == 2 {
                    let entered = Arc::clone(&self.gen2_start_entered);
                    let allow = Arc::clone(&self.allow_gen2_start);
                    Box::pin(async move {
                        entered.notify_one();
                        allow.notified().await;
                        child.start_worker(connection_generation, event_tx).await
                    })
                } else {
                    Box::pin(async move {
                        child.start_worker(connection_generation, event_tx).await
                    })
                }
            }
            fn runtime_capabilities(&self) -> Vec<String> {
                self.inner.runtime_capabilities()
            }
        }

        let launcher = Arc::new(GenTrackingLauncher {
            inner: DuplexTestLauncher::new(
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(StdMutex::new(Vec::new())),
                Arc::clone(&spawn_count),
            ),
            gen1_cmds: Arc::clone(&gen1_cmds),
            gen2_cmds: Arc::clone(&gen2_cmds),
            gen2_start_entered: Arc::clone(&gen2_start_entered),
            allow_gen2_start: Arc::clone(&allow_gen2_start),
        });
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        // Session s_old runs and finishes on gen 1 -> gen 1 is now warm/idle/dirty.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("s_old"),
            &out_tx,
            &auth_rx,
        ));
        let m_old = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m_old["sessionId"], "s_old");
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_STOP,
            &json!({
                "type": REMOTE_DESKTOP_MSG_STOP,
                "requestId": "req_stop_old",
                "sessionId": "s_old",
                "capability": sample_cap(),
            }),
            &out_tx,
            &auth_rx,
        ));
        let t_old = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(t_old["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert!(bridge.inner.core.lock().await.active_session_ids().is_empty());

        // Dispatch concurrent PREPARE s_new_1 (triggers recycle + slow gen 2 startup)
        // and immediately dispatch concurrent PREPARE s_new_2 while gen 2 is starting.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("s_new_1"),
            &out_tx,
            &auth_rx,
        ));
        gen2_start_entered.notified().await;
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("s_new_2"),
            &out_tx,
            &auth_rx,
        ));
        tokio::time::sleep(Duration::from_millis(20)).await;
        allow_gen2_start.notify_one();

        let mut ready_sids = HashSet::new();
        for _ in 0..2 {
            let msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(msg["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
            ready_sids.insert(msg["sessionId"].as_str().unwrap().to_string());
        }
        assert_eq!(
            ready_sids,
            HashSet::from(["s_new_1".to_string(), "s_new_2".to_string()])
        );
        assert_eq!(
            spawn_count.load(Ordering::Acquire),
            2,
            "concurrent PREPAREs must share the newly spawned gen2 without spawning gen3"
        );

        let g1_prepares: Vec<String> = gen1_cmds
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c["type"] == REMOTE_DESKTOP_MSG_PREPARE)
            .filter_map(|c| c["sessionId"].as_str().map(str::to_string))
            .collect();
        let g2_prepares: HashSet<String> = gen2_cmds
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c["type"] == REMOTE_DESKTOP_MSG_PREPARE)
            .filter_map(|c| c["sessionId"].as_str().map(str::to_string))
            .collect();
        assert_eq!(g1_prepares, vec!["s_old".to_string()]);
        assert_eq!(
            g2_prepares,
            HashSet::from(["s_new_1".to_string(), "s_new_2".to_string()])
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn diagnostic_event_payloads_omit_sensitive_fields_and_bound_tokens() {
        let oversized_sid = format!("sess_{}\nsecret_cap_leak", "x".repeat(200));
        let secret_unknown_type = "remote_desktop.secret_type_token_leak";
        let secret_err = "raw_dynamic_error_secret_token_999";
        let samples = vec![
            diag_worker_recycled(1, "idle_prepare"),
            diag_prepare_sent(2, &oversized_sid),
            diag_worker_answer(2, "sid_ans"),
            diag_terminal(Some(2), Some("sid_term"), secret_err, Some(secret_err)),
            diag_terminal(None, None, "protocol_error", Some("prepare_shape")),
            diag_validation_rejected(
                Some(2),
                "worker_message",
                Some(secret_unknown_type),
                "answer_shape",
            ),
        ];
        for payload in &samples {
            let obj = payload.as_object().unwrap();
            for forbidden in ["capability", "sdp", "iceServers", "username", "credential", "nonce", "token"] {
                assert!(!obj.contains_key(forbidden), "must omit sensitive key {forbidden}");
            }
            if let Some(sid) = obj.get("sessionId").and_then(|v| v.as_str()) {
                assert!(sid.chars().count() <= 128);
                assert!(!sid.contains('\n'));
            }
        }
        let rej_str = samples[5].to_string();
        assert!(!rej_str.contains("secret_type_token_leak"));
        assert!(rej_str.contains("unknown_remote_desktop"));
        assert!(!rej_str.contains("sessionId"));

        let term_secret_str = samples[3].to_string();
        assert!(!term_secret_str.contains(secret_err));
        assert!(term_secret_str.contains("terminal_other"));
        assert!(term_secret_str.contains("worker_error"));

        let term_rejected_str = samples[4].to_string();
        assert!(!term_rejected_str.contains("sessionId"));

        // Split subReason + detail sanitization preserves diagnostics while scrubbing secrets.
        let detailed = diag_terminal_with_detail(
            Some(4),
            Some("sid_detail"),
            "peer_failed",
            None,
            Some("subReason=media_stalled;src=transport.media_stall;peer=connected;ice=connected;iceGather=complete;ch=imcodes-rd-control=open,imcodes-rd-keyboard=open,imcodes-rd-pointer=connecting;cap=dxgi(resets=0,fail=0,gdiErr=0,hr=0x00000000);frames=42;bytes=8192;stallMs=20100;enc=hw:1080p30:d3d11;Bearer secret_xyz_123;a=fingerprint:sha-256 DEADBEEF"),
        );
        assert_eq!(detailed["terminalReason"], "peer_failed");
        assert_eq!(detailed["subReason"], "media_stalled");
        assert_eq!(detailed["source"], "transport.media_stall");
        let detailed_str = detailed["detail"].as_str().unwrap();
        assert!(detailed_str.contains("ch=imcodes-rd-control=open,imcodes-rd-keyboard=open,imcodes-rd-pointer=connecting"));
        assert!(detailed_str.contains("cap=dxgi(resets=0,fail=0,gdiErr=0,hr=0x00000000)"));
        assert!(!detailed_str.contains("secret_xyz_123"));
        assert!(!detailed_str.contains("DEADBEEF"));
        let media_unavail = diag_terminal_with_detail(
            Some(5),
            Some("sid_unavail"),
            "media_unavailable",
            None,
            Some("subReason=media_unavailable;src=worker.prepare_no_factory"),
        );
        assert_eq!(media_unavail["terminalReason"], "media_unavailable");
        assert_eq!(media_unavail["subReason"], "media_unavailable");
        assert_eq!(classify_terminal_reason("channel_failed"), "channel_failed");
        assert_eq!(classify_terminal_reason("adapter_failure"), "adapter_failure");
        assert_eq!(classify_terminal_reason("authority_expired"), "authority_expired");
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn windows_diagnostic_log_records_recycle_lifecycle_and_rejections_without_secrets() {
        let dir = std::env::temp_dir().join(format!("rd_br_win_diag_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let seen_order = Arc::new(StdMutex::new(Vec::new()));
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::clone(&seen_order),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::clone(&spawn_count),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        let cap = "secret_cap_token_value_must_never_be_logged";
        assert_eq!(cap.len(), crate::remote_desktop::REMOTE_DESKTOP_LIMIT_CAPABILITY_LEN);
        let rejected_sid_secret = "sid_secret_leak_payload_987";
        let rejected_type_secret = "remote_desktop.secret_type_cmd_leak_654";
        let mut prep1 = make_prepare("sid_diag_1");
        prep1["capability"] = json!(cap);
        prep1["iceServers"] = json!([{
            "urls": "turn:turn.example.test:3478",
            "username": "turn_user_secret",
            "credential": "turn_cred_secret"
        }]);
        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_PREPARE, &prep1, &out_tx, &auth_rx));
        let _ = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();

        assert!(bridge.dispatch_command(
            "remote_desktop.offer",
            &json!({
                "type": "remote_desktop.offer",
                "requestId": "req_offer_diag",
                "sessionId": "sid_diag_1",
                "capability": cap,
                "sdp": "v=0-secret-offer-sdp",
            }),
            &out_tx,
            &auth_rx,
        ));
        let ans = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(ans["type"], REMOTE_DESKTOP_MSG_ANSWER);

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_STOP,
            &json!({
                "type": REMOTE_DESKTOP_MSG_STOP,
                "requestId": "req_stop_diag",
                "sessionId": "sid_diag_1",
                "capability": cap,
            }),
            &out_tx,
            &auth_rx,
        ));
        let term = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(term["type"], REMOTE_DESKTOP_MSG_TERMINAL);

        // Rejected malformed PREPARE carrying unverified secret sessionId + cap
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &json!({
                "type": REMOTE_DESKTOP_MSG_PREPARE,
                "requestId": "req_bad_1",
                "sessionId": rejected_sid_secret,
                "capability": cap,
            }),
            &out_tx,
            &auth_rx,
        ));
        let _ = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();

        // Rejected unknown command type carrying secret type & sessionId
        assert!(bridge.dispatch_command(
            rejected_type_secret,
            &json!({
                "type": rejected_type_secret,
                "requestId": "req_bad_2",
                "sessionId": rejected_sid_secret,
                "capability": cap,
            }),
            &out_tx,
            &auth_rx,
        ));
        let bad2 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(bad2["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(bad2["requestId"], "req_bad_2");

        // Second PREPARE recycles idle worker and logs worker_recycled + prepare_sent
        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_PREPARE, &make_prepare("sid_diag_2"), &out_tx, &auth_rx));
        let m2 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(m2["type"], REMOTE_DESKTOP_MSG_MODE_STATE);

        let log_path = crate::remote_desktop::windows_session::worker_log_path(&dir);
        let log_text = fs::read_to_string(&log_path).unwrap();
        for expected_event in [
            "\"event\":\"prepare_sent\"",
            "\"event\":\"answer\"",
            "\"event\":\"terminal\"",
            "\"event\":\"validation_rejected\"",
            "\"event\":\"worker_recycled\"",
        ] {
            assert!(log_text.contains(expected_event), "missing {expected_event} in {log_text}");
        }
        assert!(log_text.contains("unknown_remote_desktop"));
        for forbidden_secret in [
            cap,
            rejected_sid_secret,
            rejected_type_secret,
            "turn_user_secret",
            "turn_cred_secret",
            "v=0-secret-offer-sdp",
            "v=0-answer",
        ] {
            assert!(!log_text.contains(forbidden_secret), "secret leaked in {log_text}");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn consent_request_fail_closed_headless_timeout_and_pause_lifecycle() {
        let dir = std::env::temp_dir().join(format!("rd_br_consent_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            false,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let opener_calls = Arc::new(AtomicUsize::new(0));
        let opener_calls_hook = Arc::clone(&opener_calls);
        bridge.set_local_panel_opener_for_test(Arc::new(move |_dir| {
            opener_calls_hook.fetch_add(1, Ordering::AcqRel);
            Box::pin(async { Ok(LocalPanelWindowReason::OpenedNative) })
        }));

        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_alpha",
                "daemonGeneration": 9,
            }),
            &out_tx,
            &auth_rx,
        ));
        let auto_query = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(auto_query["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);

        let now = crate::config::now_epoch_ms();
        // 1. Host mismatch fails closed immediately.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
            &json!({
                "type": REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
                "approvalId": "appr_wrong_host",
                "hostId": "host_other",
                "mode": "view",
                "requesterLabel": "Bob",
                "createdAt": now,
                "deadlineAt": now + 30_000,
                "daemonGeneration": 9,
            }),
            &out_tx,
            &auth_rx,
        ));
        let cancel_host = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cancel_host["type"], REMOTE_DESKTOP_CONSENT_MSG_CANCEL);
        assert_eq!(cancel_host["approvalId"], "appr_wrong_host");
        assert_eq!(cancel_host["reason"], "host_mismatch");

        // 2. Generation mismatch fails closed immediately.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
            &json!({
                "type": REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
                "approvalId": "appr_wrong_gen",
                "hostId": "host_alpha",
                "mode": "view",
                "requesterLabel": "Bob",
                "createdAt": now,
                "deadlineAt": now + 30_000,
                "daemonGeneration": 8,
            }),
            &out_tx,
            &auth_rx,
        ));
        let cancel_gen = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cancel_gen["reason"], "daemon_generation_changed");

        // 3. Valid request opens local panel & approves cleanly.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
            &json!({
                "type": REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
                "approvalId": "appr_ok_1",
                "hostId": "host_alpha",
                "mode": "control",
                "requesterLabel": "Alice",
                "createdAt": now,
                "deadlineAt": now + 30_000,
                "daemonGeneration": 9,
            }),
            &out_tx,
            &auth_rx,
        ));
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(opener_calls.load(Ordering::Acquire), 1);
        let snap = bridge.status_snapshot().await;
        assert_eq!(snap.pending_consents.len(), 1);
        assert_eq!(snap.pending_consents[0].approval_id, "appr_ok_1");
        assert_eq!(snap.pending_consents[0].requester_label, "Alice");

        assert_eq!(
            bridge
                .respond_local_consent("appr_ok_1", "approved")
                .await
                .unwrap(),
            true
        );
        let res_msg = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(res_msg["type"], REMOTE_DESKTOP_CONSENT_MSG_RESULT);
        assert_eq!(res_msg["approvalId"], "appr_ok_1");
        assert_eq!(res_msg["decision"], "approved");
        assert_eq!(res_msg["daemonGeneration"], 9);
        assert!(bridge.status_snapshot().await.pending_consents.is_empty());

        // 4. Short deadline auto-cancels with timeout.
        let now_short = crate::config::now_epoch_ms();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
            &json!({
                "type": REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
                "approvalId": "appr_timeout_1",
                "hostId": "host_alpha",
                "mode": "view",
                "requesterLabel": "Tim",
                "createdAt": now_short.saturating_sub(100),
                "deadlineAt": now_short + 60,
                "daemonGeneration": 9,
            }),
            &out_tx,
            &auth_rx,
        ));
        let cancel_to = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cancel_to["approvalId"], "appr_timeout_1");
        assert_eq!(cancel_to["reason"], "timeout");

        // 5. Headless opener without recent poll cancels as non_interactive_session.
        bridge.set_local_panel_opener_for_test(Arc::new(|_dir| {
            Box::pin(async { Ok(LocalPanelWindowReason::NoDesktop) })
        }));
        let now_hl = crate::config::now_epoch_ms();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
            &json!({
                "type": REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
                "approvalId": "appr_headless",
                "hostId": "host_alpha",
                "mode": "view",
                "requesterLabel": "Headless",
                "createdAt": now_hl,
                "deadlineAt": now_hl + 30_000,
                "daemonGeneration": 9,
            }),
            &out_tx,
            &auth_rx,
        ));
        let cancel_hl = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cancel_hl["approvalId"], "appr_headless");
        assert_eq!(cancel_hl["reason"], "non_interactive_session");

        // 6. Headless opener WITH active UI poll keeps pending, then pause cancels it.
        bridge.record_local_ui_poll();
        assert!(out_rx.try_recv().is_err(), "already queried on node context");

        let now_hl2 = crate::config::now_epoch_ms();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
            &json!({
                "type": REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
                "approvalId": "appr_polled",
                "hostId": "host_alpha",
                "mode": "view",
                "requesterLabel": "Poller",
                "createdAt": now_hl2,
                "deadlineAt": now_hl2 + 30_000,
                "daemonGeneration": 9,
            }),
            &out_tx,
            &auth_rx,
        ));
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(bridge.status_snapshot().await.pending_consents.len(), 1);

        bridge.set_paused(true).await.unwrap();
        let cancel_pause = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cancel_pause["approvalId"], "appr_polled");
        assert_eq!(cancel_pause["reason"], "daemon_generation_changed");
        assert!(!bridge
            .capabilities()
            .iter()
            .any(|c| c == crate::remote_desktop::REMOTE_DESKTOP_ADAPTER_LOCAL_CONSENT));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_password_bridge_set_clear_push_and_disconnect_safety() {
        let dir = std::env::temp_dir().join(format!("rd_br_lpw_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            false,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );

        // Before auth / node context -> not_ready without leaking.
        assert_eq!(
            bridge
                .set_local_password("StrongPass1234".to_string(), "once".to_string())
                .await
                .unwrap_err(),
            "not_ready"
        );
        assert_eq!(
            bridge
                .set_local_password("short".to_string(), "once".to_string())
                .await
                .unwrap_err(),
            "password_too_short"
        );
        assert_eq!(
            bridge
                .set_local_password("StrongPass!234".to_string(), "once".to_string())
                .await
                .unwrap_err(),
            "password_invalid_chars"
        );

        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_pw",
                "daemonGeneration": 4,
            }),
            &out_tx,
            &auth_rx,
        ));
        let auto_query = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(auto_query["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);

        let b_clone = bridge.clone();
        let set_task = tokio::spawn(async move {
            b_clone
                .set_local_password("MySuperSecretPass23".to_string(), "once".to_string())
                .await
        });

        let outbound = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(outbound["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_SET);
        assert_eq!(outbound["hostId"], "host_pw");
        assert_eq!(outbound["daemonGeneration"], 4);
        assert_eq!(outbound["policy"], "once");
        assert_eq!(outbound["password"], "MySuperSecretPass23");
        let rid = outbound["requestId"].as_str().unwrap().to_string();

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": rid,
                "ok": true,
                "hostId": "host_pw",
                "daemonGeneration": 4,
                "enabled": true,
                "policy": "once",
                "generation": 1,
                "claimed": false,
            }),
            &out_tx,
            &auth_rx,
        ));
        let st = set_task.await.unwrap().unwrap();
        assert!(st.enabled);
        assert_eq!(st.policy.as_deref(), Some("once"));
        assert_eq!(st.claimed, Some(false));

        let snap_json = serde_json::to_string(&bridge.status_snapshot().await.local_password).unwrap();
        assert!(!snap_json.contains("MySuperSecretPass23"));

        // Clear password round-trip.
        let b_clear = bridge.clone();
        let clear_task = tokio::spawn(async move { b_clear.clear_local_password().await });
        let out_clr = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(out_clr["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_CLEAR);
        let clr_rid = out_clr["requestId"].as_str().unwrap().to_string();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": clr_rid,
                "ok": true,
                "hostId": "host_pw",
                "daemonGeneration": 4,
                "enabled": false,
            }),
            &out_tx,
            &auth_rx,
        ));
        let cleared = clear_task.await.unwrap().unwrap();
        assert!(!cleared.enabled);

        bridge.on_disconnected();
        assert!(bridge.status_snapshot().await.local_password.is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn pause_barrier_never_leaves_pending_consents_or_emits_late_approval() {
        let dir = std::env::temp_dir().join(format!("rd_br_pause_race_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            false,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        bridge.set_local_panel_opener_for_test(Arc::new(|_dir| {
            Box::pin(async { Ok(LocalPanelWindowReason::OpenedNative) })
        }));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_race",
                "daemonGeneration": 11,
            }),
            &out_tx,
            &auth_rx,
        ));

        for i in 0..25u64 {
            let aid = format!("appr_race_{i}");
            let now = crate::config::now_epoch_ms();
            let req = json!({
                "type": REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
                "approvalId": aid,
                "hostId": "host_race",
                "mode": "control",
                "requesterLabel": "Racer",
                "createdAt": now,
                "deadlineAt": now + 30_000,
                "daemonGeneration": 11,
            });
            // Seed a pending item that must be cancelled if pause wins.
            let pre_aid = format!("appr_pre_{i}");
            assert!(bridge.dispatch_command(
                REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
                &json!({
                    "type": REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
                    "approvalId": pre_aid,
                    "hostId": "host_race",
                    "mode": "view",
                    "requesterLabel": "Pre",
                    "createdAt": now,
                    "deadlineAt": now + 30_000,
                    "daemonGeneration": 11,
                }),
                &out_tx,
                &auth_rx,
            ));

            let barrier = Arc::new(tokio::sync::Barrier::new(3));
            let b_req = bridge.clone();
            let out_req = out_tx.clone();
            let auth_req = auth_rx.clone();
            let bar_req = Arc::clone(&barrier);
            let h_req = tokio::spawn(async move {
                bar_req.wait().await;
                b_req.dispatch_command(REMOTE_DESKTOP_CONSENT_MSG_REQUEST, &req, &out_req, &auth_req);
            });

            let b_dec = bridge.clone();
            let pre_dec = pre_aid.clone();
            let bar_dec = Arc::clone(&barrier);
            let h_dec = tokio::spawn(async move {
                bar_dec.wait().await;
                let _ = b_dec.respond_local_consent(&pre_dec, "approved").await;
            });

            let b_pause = bridge.clone();
            let bar_pause = Arc::clone(&barrier);
            let h_pause = tokio::spawn(async move {
                bar_pause.wait().await;
                b_pause.set_paused(true).await.unwrap();
            });

            let _ = tokio::join!(h_req, h_dec, h_pause);
            // After pause finishes, zero pending consents may survive.
            assert!(bridge.status_snapshot().await.pending_consents.is_empty());
            while out_rx.try_recv().is_ok() {}
            // Ensure no delayed consent approval arrives after pause.
            tokio::time::sleep(Duration::from_millis(5)).await;
            assert!(out_rx.try_recv().is_err());

            bridge.set_paused(false).await.unwrap();
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn hung_opener_and_slow_headless_opener_respect_deadline_timeout() {
        let dir = std::env::temp_dir().join(format!("rd_br_opener_dl_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            false,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_dl",
                "daemonGeneration": 2,
            }),
            &out_tx,
            &auth_rx,
        ));
        let auto_query = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(auto_query["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);

        // Case A: Opener hangs indefinitely, yet 60ms deadline still triggers timeout cleanly.
        let gate = Arc::new(tokio::sync::Notify::new());
        let gate_hook = Arc::clone(&gate);
        bridge.set_local_panel_opener_for_test(Arc::new(move |_dir| {
            let g = Arc::clone(&gate_hook);
            Box::pin(async move {
                g.notified().await;
                Ok(LocalPanelWindowReason::OpenedNative)
            })
        }));
        let now_a = crate::config::now_epoch_ms();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
            &json!({
                "type": REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
                "approvalId": "appr_hung_1",
                "hostId": "host_dl",
                "mode": "view",
                "requesterLabel": "HungOpener",
                "createdAt": now_a,
                "deadlineAt": now_a + 60,
                "daemonGeneration": 2,
            }),
            &out_tx,
            &auth_rx,
        ));
        let cancel_a = tokio::time::timeout(Duration::from_millis(500), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cancel_a["approvalId"], "appr_hung_1");
        assert_eq!(cancel_a["reason"], "timeout");
        assert!(bridge.status_snapshot().await.pending_consents.is_empty());
        gate.notify_waiters();

        // Case B: Slow NoDesktop opener finishes AFTER short deadline -> must report timeout, not non_interactive_session.
        bridge.set_local_panel_opener_for_test(Arc::new(|_dir| {
            Box::pin(async {
                tokio::time::sleep(Duration::from_millis(120)).await;
                Ok(LocalPanelWindowReason::NoDesktop)
            })
        }));
        let now_b = crate::config::now_epoch_ms();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
            &json!({
                "type": REMOTE_DESKTOP_CONSENT_MSG_REQUEST,
                "approvalId": "appr_slow_hl",
                "hostId": "host_dl",
                "mode": "control",
                "requesterLabel": "SlowHeadless",
                "createdAt": now_b,
                "deadlineAt": now_b + 45,
                "daemonGeneration": 2,
            }),
            &out_tx,
            &auth_rx,
        ));
        let cancel_b = tokio::time::timeout(Duration::from_millis(500), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cancel_b["approvalId"], "appr_slow_hl");
        assert_eq!(cancel_b["reason"], "timeout");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_password_reconnect_epoch_isolation_and_error_allowlist() {
        let dir = std::env::temp_dir().join(format!("rd_br_lpw_sec_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            false,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );

        let (out1_tx, mut out1_rx) = mpsc::unbounded_channel();
        let (_auth1_tx, auth1_rx) = watch::channel(true);
        bridge.on_authenticated(out1_tx.clone(), auth1_rx.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_ep1",
                "daemonGeneration": 3,
            }),
            &out1_tx,
            &auth1_rx,
        ));
        let auto_query = tokio::time::timeout(Duration::from_secs(1), out1_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(auto_query["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);

        // 1. Unsolicited push with unkeyed arbitrary error text -> mapped to fixed allowlist code.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": false,
                "error": "db constraint failed with UnkeyedSensitiveTokenXYZ",
                "hostId": "host_ep1",
                "daemonGeneration": 3,
                "enabled": false,
            }),
            &out1_tx,
            &auth1_rx,
        ));
        let snap_after_push = bridge.status_snapshot().await.local_password.unwrap();
        assert_eq!(snap_after_push.last_error.as_deref(), Some("local_password_failed"));

        // 2. RPC reply with unkeyed error text -> mapped to fixed allowlist code.
        let b_rpc = bridge.clone();
        let rpc_task = tokio::spawn(async move {
            b_rpc
                .set_local_password("ValidSecret1234".to_string(), "1h".to_string())
                .await
        });
        let req_msg = tokio::time::timeout(Duration::from_secs(1), out1_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let rid = req_msg["requestId"].as_str().unwrap().to_string();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": rid,
                "ok": false,
                "error": "server crashed leaking PlaintextFreeform99",
                "hostId": "host_ep1",
                "daemonGeneration": 3,
                "enabled": false,
            }),
            &out1_tx,
            &auth1_rx,
        ));
        let err = rpc_task.await.unwrap().unwrap_err();
        assert_eq!(err, "local_password_failed");

        // 3. Reconnect isolation: epoch 1 waiter is immediately rejected on re-auth, never leaking onto epoch 2.
        let b_inflight = bridge.clone();
        let inflight_task = tokio::spawn(async move {
            b_inflight
                .set_local_password("ValidSecret1234".to_string(), "1d".to_string())
                .await
        });
        let req1 = tokio::time::timeout(Duration::from_secs(1), out1_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let req1_rid = req1["requestId"].as_str().unwrap().to_string();

        let (out2_tx, mut out2_rx) = mpsc::unbounded_channel();
        let (_auth2_tx, auth2_rx) = watch::channel(true);
        bridge.on_authenticated(out2_tx.clone(), auth2_rx.clone());
        assert_eq!(inflight_task.await.unwrap().unwrap_err(), "reauthenticated");
        assert!(out2_rx.try_recv().is_err());

        // Stale epoch 1 channel reply cannot mutate new epoch 2 state.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": req1_rid,
                "ok": true,
                "hostId": "host_ep1",
                "daemonGeneration": 3,
                "enabled": true,
                "policy": "1d",
                "generation": 9,
            }),
            &out1_tx,
            &auth1_rx,
        ));
        assert!(bridge.status_snapshot().await.local_password.is_none());
        assert!(out2_rx.try_recv().is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_password_auto_provisions_permanent_default_and_handles_reveal_invalidation_and_restart() {
        let dir = std::env::temp_dir().join(format!("rd_br_lpw_auto_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let make_bridge = || {
            let launcher = Arc::new(DuplexTestLauncher::new(
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(AtomicUsize::new(0)),
            ));
            EdgeRemoteDesktopBridge::with_test_launcher(
                test_cfg(&dir),
                Arc::new(Mutex::new(test_cred())),
                true,
                false,
                launcher,
                Duration::from_secs(5),
                Duration::from_secs(5),
                Duration::from_secs(5),
            )
        };

        // 1. Fresh install: NODE_CONTEXT.current triggers QUERY; disabled state triggers auto-SET (14-char alphanumeric permanent).
        let bridge1 = make_bridge();
        let (out1_tx, mut out1_rx) = mpsc::unbounded_channel();
        let (_auth1_tx, auth1_rx) = watch::channel(true);
        bridge1.on_authenticated(out1_tx.clone(), auth1_rx.clone());
        assert!(bridge1.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_auto",
                "daemonGeneration": 1,
            }),
            &out1_tx,
            &auth1_rx,
        ));
        let query1 = tokio::time::timeout(Duration::from_secs(1), out1_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(query1["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);

        assert!(bridge1.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_auto",
                "daemonGeneration": 1,
                "enabled": false,
                "generation": 0,
            }),
            &out1_tx,
            &auth1_rx,
        ));

        let auto_set = tokio::time::timeout(Duration::from_secs(1), out1_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(auto_set["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_SET);
        assert_eq!(auto_set["createIfUnconfigured"], true);
        assert_eq!(auto_set["policy"], "permanent");
        let generated_pw = auto_set["password"].as_str().unwrap().to_string();
        assert_eq!(generated_pw.len(), 12);
        assert!(generated_pw.bytes().all(|b| b.is_ascii_alphanumeric()));
        assert!(generated_pw.bytes().any(|b| b.is_ascii_uppercase()));
        assert!(generated_pw.bytes().any(|b| b.is_ascii_lowercase()));
        assert!(generated_pw.bytes().any(|b| b.is_ascii_digit()));
        assert!(generated_pw.bytes().collect::<HashSet<_>>().len() >= 8);
        assert_ne!(generated_pw, "ImCodes9DefPwd");
        let auto_rid = auto_set["requestId"].as_str().unwrap().to_string();

        assert!(bridge1.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": auto_rid,
                "ok": true,
                "hostId": "host_auto",
                "daemonGeneration": 1,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
                "claimed": false,
            }),
            &out1_tx,
            &auth1_rx,
        ));

        let snap1 = bridge1.status_snapshot().await.local_password.unwrap();
        assert!(snap1.enabled);
        assert_eq!(snap1.policy.as_deref(), Some("permanent"));
        assert!(snap1.has_stored_password);
        assert!(!serde_json::to_string(&snap1).unwrap().contains(&generated_pw));
        assert_eq!(
            bridge1.reveal_local_password_impl().await.unwrap(),
            (generated_pw.clone(), Some(1))
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let meta = fs::metadata(dir.join(LOCAL_PASSWORD_STATE_FILE)).unwrap();
            assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        }

        // 2. Restart bridge with same state_dir -> stored secret survives and matches generation 1.
        let bridge2 = make_bridge();
        let (out2_tx, mut out2_rx) = mpsc::unbounded_channel();
        let (_auth2_tx, auth2_rx) = watch::channel(true);
        bridge2.on_authenticated(out2_tx.clone(), auth2_rx.clone());
        assert!(bridge2.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_auto",
                "daemonGeneration": 2,
            }),
            &out2_tx,
            &auth2_rx,
        ));
        let query2 = tokio::time::timeout(Duration::from_secs(1), out2_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(query2["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);
        assert!(bridge2.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_auto",
                "daemonGeneration": 2,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
                "claimed": false,
            }),
            &out2_tx,
            &auth2_rx,
        ));
        assert!(bridge2.status_snapshot().await.local_password.unwrap().has_stored_password);
        assert_eq!(
            bridge2.reveal_local_password_impl().await.unwrap(),
            (generated_pw.clone(), Some(1))
        );

        // 3. Generation mismatch invalidates stored secret.
        assert!(bridge2.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_auto",
                "daemonGeneration": 2,
                "enabled": true,
                "policy": "1h",
                "generation": 2,
                "claimed": false,
            }),
            &out2_tx,
            &auth2_rx,
        ));
        assert!(!bridge2.status_snapshot().await.local_password.unwrap().has_stored_password);
        assert_eq!(bridge2.reveal_local_password_impl().await.unwrap_err(), "not_found");
        assert!(!fs::read_to_string(dir.join(LOCAL_PASSWORD_STATE_FILE))
            .unwrap()
            .contains(&generated_pw));

        // 4. External web disable invalidates stored secret and suppresses re-auto-enable across restart.
        let b_set = bridge2.clone();
        let set_task = tokio::spawn(async move {
            b_set
                .set_local_password("ManualAlpha9876".to_string(), "permanent".to_string())
                .await
        });
        let set_msg = tokio::time::timeout(Duration::from_secs(1), out2_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let set_rid = set_msg["requestId"].as_str().unwrap().to_string();
        assert!(bridge2.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": set_rid,
                "ok": true,
                "hostId": "host_auto",
                "daemonGeneration": 2,
                "enabled": true,
                "policy": "permanent",
                "generation": 3,
                "claimed": false,
            }),
            &out2_tx,
            &auth2_rx,
        ));
        let set_res = set_task.await.unwrap().unwrap();
        assert!(set_res.has_stored_password);
        assert_eq!(
            bridge2.reveal_local_password_impl().await.unwrap(),
            ("ManualAlpha9876".to_string(), Some(3))
        );

        assert!(bridge2.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_auto",
                "daemonGeneration": 2,
                "enabled": false,
            }),
            &out2_tx,
            &auth2_rx,
        ));
        assert!(out2_rx.try_recv().is_err(), "external disable must not auto-enable");
        assert_eq!(bridge2.reveal_local_password_impl().await.unwrap_err(), "not_found");

        let bridge3 = make_bridge();
        let (out3_tx, mut out3_rx) = mpsc::unbounded_channel();
        let (_auth3_tx, auth3_rx) = watch::channel(true);
        bridge3.on_authenticated(out3_tx.clone(), auth3_rx.clone());
        assert!(bridge3.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_auto",
                "daemonGeneration": 3,
            }),
            &out3_tx,
            &auth3_rx,
        ));
        let query3 = tokio::time::timeout(Duration::from_secs(1), out3_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(query3["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);
        assert!(bridge3.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_auto",
                "daemonGeneration": 3,
                "enabled": false,
            }),
            &out3_tx,
            &auth3_rx,
        ));
        assert!(out3_rx.try_recv().is_err(), "cleared_by_user=true must suppress auto-enable on restart");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_password_and_pause_locked_only_during_active_control_session() {
        let dir = std::env::temp_dir().join(format!("rd_br_ctrl_lock_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_lock",
                "daemonGeneration": 1,
            }),
            &out_tx,
            &auth_rx,
        ));
        let _ = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();

        // Prepare a view-only session -> must NOT lock password or pause.
        let mut prep_view = make_prepare("sess_view_1");
        prep_view["mode"] = json!("view");
        prep_view["inputEpoch"] = json!(0);
        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_PREPARE, &prep_view, &out_tx, &auth_rx));
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if !bridge.inner.core.lock().await.active_session_ids().is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        {
            let mut core = bridge.inner.core.lock().await;
            let status_line = json!({
                "type": crate::remote_desktop::REMOTE_DESKTOP_MSG_STATUS,
                "requestId": "req_1",
                "sessionId": "sess_view_1",
                "capability": sample_cap(),
                "mode": "view",
                "inputEpoch": 0,
                "state": "direct",
                "inputEnabled": false,
                "peerConnected": true
            })
            .to_string();
            let _ = core.push_inbound_line(&status_line, None);
        }
        assert_eq!(bridge.status_snapshot().await.connections[0].mode, "view");
        let b_set = bridge.clone();
        let set_task = tokio::spawn(async move {
            b_set
                .set_local_password("ViewSessionPass12".to_string(), "once".to_string())
                .await
        });
        let set_msg = loop {
            let msg = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            if msg["type"] == REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_SET {
                break msg;
            }
        };
        let rid = set_msg["requestId"].as_str().unwrap().to_string();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": rid,
                "ok": true,
                "hostId": "host_lock",
                "daemonGeneration": 1,
                "enabled": true,
                "policy": "once",
                "generation": 1,
            }),
            &out_tx,
            &auth_rx,
        ));
        assert!(set_task.await.unwrap().is_ok());
        assert_eq!(
            bridge.reveal_local_password_impl().await.unwrap(),
            ("ViewSessionPass12".to_string(), Some(1))
        );

        // Upgrade session to control -> locks pause, set, clear, and reveal!
        {
            let mut core = bridge.inner.core.lock().await;
            let status_line = json!({
                "type": crate::remote_desktop::REMOTE_DESKTOP_MSG_STATUS,
                "requestId": "req_1",
                "sessionId": "sess_view_1",
                "capability": sample_cap(),
                "mode": "control",
                "inputEpoch": 1,
                "state": "direct",
                "inputEnabled": true,
                "peerConnected": true
            })
            .to_string();
            let _ = core.push_inbound_line(&status_line, None);
        }
        let snap_ctrl = bridge.status_snapshot().await;
        let snap_ctrl_lp = snap_ctrl.local_password.unwrap();
        assert!(snap_ctrl_lp.remote_control_locked);
        assert!(!snap_ctrl_lp.has_stored_password);
        assert_eq!(bridge.set_paused(true).await.unwrap_err(), "remote_control_locked");
        assert_eq!(
            bridge
                .set_local_password("NewPassBlocked12".to_string(), "1h".to_string())
                .await
                .unwrap_err(),
            "remote_control_locked"
        );
        assert_eq!(
            bridge.clear_local_password().await.unwrap_err(),
            "remote_control_locked"
        );
        assert_eq!(
            bridge.reveal_local_password_impl().await.unwrap_err(),
            "remote_control_locked"
        );

        // Stop session -> unlock!
        bridge.stop_all().await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if bridge.status_snapshot().await.connections.is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let snap_unlocked = bridge.status_snapshot().await;
        let snap_unlocked_lp = snap_unlocked.local_password.unwrap();
        assert!(!snap_unlocked_lp.remote_control_locked);
        assert!(snap_unlocked_lp.has_stored_password);
        assert!(bridge.set_paused(true).await.is_ok());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_password_auto_init_never_overwrites_disabled_or_conflict_and_recovers_pending() {
        let make_bridge = |dir: &std::path::PathBuf| {
            let launcher = Arc::new(DuplexTestLauncher::new(
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(AtomicUsize::new(0)),
            ));
            EdgeRemoteDesktopBridge::with_test_launcher(
                test_cfg(dir),
                Arc::new(Mutex::new(test_cred())),
                true,
                false,
                launcher,
                Duration::from_secs(5),
                Duration::from_secs(5),
                Duration::from_secs(5),
            )
        };

        // 1. Existing disabled record (generation >= 1) never triggers auto-SET.
        let dir_dis = std::env::temp_dir().join(format!("rd_br_lpw_dis_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir_dis).unwrap();
        let b_dis = make_bridge(&dir_dis);
        let (tx_dis, mut rx_dis) = mpsc::unbounded_channel();
        let (_a_dis_tx, a_dis_rx) = watch::channel(true);
        b_dis.on_authenticated(tx_dis.clone(), a_dis_rx.clone());
        assert!(b_dis.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_disabled",
                "daemonGeneration": 1,
            }),
            &tx_dis,
            &a_dis_rx,
        ));
        let q = tokio::time::timeout(Duration::from_secs(1), rx_dis.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(q["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);
        assert!(b_dis.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_disabled",
                "daemonGeneration": 1,
                "enabled": false,
                "generation": 1,
            }),
            &tx_dis,
            &a_dis_rx,
        ));
        assert!(rx_dis.try_recv().is_err(), "disabled generation >= 1 must never auto-provision");
        let _ = fs::remove_dir_all(&dir_dis);

        // 2. Concurrent web configure between QUERY and SET returns already_configured -> drops pending auto secret cleanly.
        let dir_conf = std::env::temp_dir().join(format!("rd_br_lpw_conf_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir_conf).unwrap();
        let b_conf = make_bridge(&dir_conf);
        let (tx_conf, mut rx_conf) = mpsc::unbounded_channel();
        let (_a_conf_tx, a_conf_rx) = watch::channel(true);
        b_conf.on_authenticated(tx_conf.clone(), a_conf_rx.clone());
        assert!(b_conf.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_conflict",
                "daemonGeneration": 1,
            }),
            &tx_conf,
            &a_conf_rx,
        ));
        let _ = tokio::time::timeout(Duration::from_secs(1), rx_conf.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(b_conf.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_conflict",
                "daemonGeneration": 1,
                "enabled": false,
                "generation": 0,
            }),
            &tx_conf,
            &a_conf_rx,
        ));
        let auto_set = tokio::time::timeout(Duration::from_secs(1), rx_conf.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(auto_set["createIfUnconfigured"], true);
        let auto_rid = auto_set["requestId"].as_str().unwrap().to_string();
        assert!(fs::read_to_string(dir_conf.join(LOCAL_PASSWORD_STATE_FILE))
            .unwrap()
            .contains(auto_set["password"].as_str().unwrap()));

        assert!(b_conf.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": auto_rid,
                "ok": false,
                "error": "already_configured",
                "hostId": "host_conflict",
                "daemonGeneration": 1,
                "enabled": true,
                "policy": "1h",
                "generation": 2,
                "claimed": false,
            }),
            &tx_conf,
            &a_conf_rx,
        ));
        let snap_conf = b_conf.status_snapshot().await.local_password.unwrap();
        assert!(snap_conf.enabled);
        assert_eq!(snap_conf.policy.as_deref(), Some("1h"));
        assert_eq!(snap_conf.generation, Some(2));
        assert!(!snap_conf.has_stored_password);
        assert_eq!(b_conf.reveal_local_password_impl().await.unwrap_err(), "not_found");
        assert!(!fs::read_to_string(dir_conf.join(LOCAL_PASSWORD_STATE_FILE))
            .unwrap()
            .contains(auto_set["password"].as_str().unwrap()));
        let _ = fs::remove_dir_all(&dir_conf);

        // 3. Reply lost after server committed generation=1 permanent, AND bounded retry on transient unavailable.
        let dir_rec = std::env::temp_dir().join(format!("rd_br_lpw_rec_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir_rec).unwrap();
        let b_rec1 = make_bridge(&dir_rec);
        let (tx_rec1, mut rx_rec1) = mpsc::unbounded_channel();
        let (_a_rec1_tx, a_rec1_rx) = watch::channel(true);
        b_rec1.on_authenticated(tx_rec1.clone(), a_rec1_rx.clone());
        assert!(b_rec1.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_recover",
                "daemonGeneration": 1,
            }),
            &tx_rec1,
            &a_rec1_rx,
        ));
        let _ = tokio::time::timeout(Duration::from_secs(1), rx_rec1.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(b_rec1.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_recover",
                "daemonGeneration": 1,
                "enabled": false,
                "generation": 0,
            }),
            &tx_rec1,
            &a_rec1_rx,
        ));
        let first_auto = tokio::time::timeout(Duration::from_secs(1), rx_rec1.recv())
            .await
            .unwrap()
            .unwrap();
        let first_pw = first_auto["password"].as_str().unwrap().to_string();
        drop(b_rec1);

        // 3a. Edge won race & reply was lost -> reconnect QUERY triggers verification SET (never blind promotion!).
        let b_rec2 = make_bridge(&dir_rec);
        let (tx_rec2, mut rx_rec2) = mpsc::unbounded_channel();
        let (_a_rec2_tx, a_rec2_rx) = watch::channel(true);
        b_rec2.on_authenticated(tx_rec2.clone(), a_rec2_rx.clone());
        assert!(b_rec2.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_recover",
                "daemonGeneration": 2,
            }),
            &tx_rec2,
            &a_rec2_rx,
        ));
        let _ = tokio::time::timeout(Duration::from_secs(1), rx_rec2.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(b_rec2.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_recover",
                "daemonGeneration": 2,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
                "claimed": false,
            }),
            &tx_rec2,
            &a_rec2_rx,
        ));
        // Before server confirms candidate, has_stored_password MUST stay false and reveal fails closed.
        assert!(!b_rec2.status_snapshot().await.local_password.unwrap().has_stored_password);
        assert_eq!(b_rec2.reveal_local_password_impl().await.unwrap_err(), "not_found");

        let verify_set = tokio::time::timeout(Duration::from_secs(1), rx_rec2.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(verify_set["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_SET);
        assert_eq!(verify_set["createIfUnconfigured"], true);
        assert_eq!(verify_set["password"], first_pw);
        let verify_rid = verify_set["requestId"].as_str().unwrap().to_string();

        // 3b. Web won race with permanent password & conflict reply was lost -> verification returns already_configured
        // and Edge MUST drop its unapplied candidate instead of falsely revealing it!
        let dir_web_won = std::env::temp_dir().join(format!("rd_br_lpw_webwon_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir_web_won).unwrap();
        fs::copy(
            dir_rec.join(LOCAL_PASSWORD_STATE_FILE),
            dir_web_won.join(LOCAL_PASSWORD_STATE_FILE),
        )
        .unwrap();
        let b_web_won = make_bridge(&dir_web_won);
        let (tx_ww, mut rx_ww) = mpsc::unbounded_channel();
        let (_a_ww_tx, a_ww_rx) = watch::channel(true);
        b_web_won.on_authenticated(tx_ww.clone(), a_ww_rx.clone());
        assert!(b_web_won.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_recover",
                "daemonGeneration": 2,
            }),
            &tx_ww,
            &a_ww_rx,
        ));
        let _ = tokio::time::timeout(Duration::from_secs(1), rx_ww.recv()).await.unwrap().unwrap();
        assert!(b_web_won.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_recover",
                "daemonGeneration": 2,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
                "claimed": false,
            }),
            &tx_ww,
            &a_ww_rx,
        ));
        let ww_verify_set = tokio::time::timeout(Duration::from_secs(1), rx_ww.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ww_verify_set["password"], first_pw);
        let ww_rid = ww_verify_set["requestId"].as_str().unwrap().to_string();
        assert!(b_web_won.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": ww_rid,
                "ok": false,
                "error": "already_configured",
                "hostId": "host_recover",
                "daemonGeneration": 2,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
                "claimed": false,
            }),
            &tx_ww,
            &a_ww_rx,
        ));
        assert!(!b_web_won.status_snapshot().await.local_password.unwrap().has_stored_password);
        assert_eq!(b_web_won.reveal_local_password_impl().await.unwrap_err(), "not_found");
        assert!(!fs::read_to_string(dir_web_won.join(LOCAL_PASSWORD_STATE_FILE))
            .unwrap()
            .contains(&first_pw));
        let _ = fs::remove_dir_all(&dir_web_won);

        // Now confirm Edge won on b_rec2 -> server returns ok: true -> promotes & reveals first_pw!
        assert!(b_rec2.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": verify_rid,
                "ok": true,
                "hostId": "host_recover",
                "daemonGeneration": 2,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
                "claimed": false,
            }),
            &tx_rec2,
            &a_rec2_rx,
        ));
        assert!(b_rec2.status_snapshot().await.local_password.unwrap().has_stored_password);
        assert_eq!(b_rec2.reveal_local_password_impl().await.unwrap(), (first_pw, Some(1)));
        let _ = fs::remove_dir_all(&dir_rec);

        // 4. Bounded retry on transient `unavailable` (caps at MAX_AUTO_LOCAL_PASSWORD_ATTEMPTS = 3).
        let dir_retry = std::env::temp_dir().join(format!("rd_br_lpw_retry_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir_retry).unwrap();
        let b_retry = make_bridge(&dir_retry);
        let (tx_retry, mut rx_retry) = mpsc::unbounded_channel();
        let (_a_retry_tx, a_retry_rx) = watch::channel(true);
        b_retry.on_authenticated(tx_retry.clone(), a_retry_rx.clone());
        assert!(b_retry.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_retry",
                "daemonGeneration": 1,
            }),
            &tx_retry,
            &a_retry_rx,
        ));
        let mut set_count = 0usize;
        for _ in 0..4 {
            if set_count == 0 {
                let q = tokio::time::timeout(Duration::from_secs(1), rx_retry.recv())
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(q["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);
            } else {
                let q = tokio::time::timeout(Duration::from_secs(2), rx_retry.recv()).await;
                let Ok(Some(q_msg)) = q else { break };
                assert_eq!(q_msg["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);
            }
            assert!(b_retry.dispatch_command(
                REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                &json!({
                    "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                    "ok": true,
                    "hostId": "host_retry",
                    "daemonGeneration": 1,
                    "enabled": false,
                    "generation": 0,
                }),
                &tx_retry,
                &a_retry_rx,
            ));
            let s = tokio::time::timeout(Duration::from_secs(1), rx_retry.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(s["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_SET);
            set_count += 1;
            let rid = s["requestId"].as_str().unwrap().to_string();
            assert!(b_retry.dispatch_command(
                REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                &json!({
                    "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                    "requestId": rid,
                    "ok": false,
                    "error": "unavailable",
                    "hostId": "host_retry",
                    "daemonGeneration": 1,
                    "enabled": false,
                }),
                &tx_retry,
                &a_retry_rx,
            ));
        }
        assert_eq!(set_count, MAX_AUTO_LOCAL_PASSWORD_ATTEMPTS as usize);
        let _ = fs::remove_dir_all(&dir_retry);
    }

    #[tokio::test]
    async fn local_password_disk_write_failure_rejects_and_host_switch_isolates_secrets() {
        let dir = std::env::temp_dir().join(format!("rd_br_lpw_iso_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            false,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );

        let (tx1, mut rx1) = mpsc::unbounded_channel();
        let (_a1_tx, a1_rx) = watch::channel(true);
        bridge.on_authenticated(tx1.clone(), a1_rx.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_A",
                "daemonGeneration": 5,
            }),
            &tx1,
            &a1_rx,
        ));
        let _ = tokio::time::timeout(Duration::from_secs(1), rx1.recv()).await.unwrap().unwrap();

        // Store secret on host_A at generation=1, daemonGeneration=5.
        let b_set = bridge.clone();
        let set_task = tokio::spawn(async move {
            b_set.set_local_password("HostASecret1234".to_string(), "permanent".to_string()).await
        });
        let set_msg = tokio::time::timeout(Duration::from_secs(1), rx1.recv()).await.unwrap().unwrap();
        let rid = set_msg["requestId"].as_str().unwrap().to_string();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": rid,
                "ok": true,
                "hostId": "host_A",
                "daemonGeneration": 5,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
            }),
            &tx1,
            &a1_rx,
        ));
        assert!(set_task.await.unwrap().unwrap().has_stored_password);

        // Switch to host_B with the SAME daemonGeneration=5 and server reporting generation=1 ->
        // host_B MUST invalidate live state and MUST NOT reveal host_A's secret!
        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let (_a2_tx, a2_rx) = watch::channel(true);
        bridge.on_authenticated(tx2.clone(), a2_rx.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_B",
                "daemonGeneration": 5,
            }),
            &tx2,
            &a2_rx,
        ));
        let q_b = tokio::time::timeout(Duration::from_secs(1), rx2.recv()).await.unwrap().unwrap();
        assert_eq!(q_b["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_B",
                "daemonGeneration": 5,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
            }),
            &tx2,
            &a2_rx,
        ));
        assert!(!bridge.status_snapshot().await.local_password.unwrap().has_stored_password);
        assert_eq!(bridge.reveal_local_password_impl().await.unwrap_err(), "not_found");

        // Switch back to host_A -> host_A's stored secret is still isolated under host_A!
        let (tx3, mut rx3) = mpsc::unbounded_channel();
        let (_a3_tx, a3_rx) = watch::channel(true);
        bridge.on_authenticated(tx3.clone(), a3_rx.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_A",
                "daemonGeneration": 6,
            }),
            &tx3,
            &a3_rx,
        ));
        let _ = tokio::time::timeout(Duration::from_secs(1), rx3.recv()).await.unwrap().unwrap();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_A",
                "daemonGeneration": 6,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
            }),
            &tx3,
            &a3_rx,
        ));
        assert_eq!(
            bridge.reveal_local_password_impl().await.unwrap(),
            ("HostASecret1234".to_string(), Some(1))
        );

        // Disk persistence failure during manual SET/CLEAR rejects instead of promising persistence.
        let _ = fs::remove_file(dir.join(LOCAL_PASSWORD_STATE_FILE));
        fs::create_dir_all(dir.join(LOCAL_PASSWORD_STATE_FILE).join("nonempty")).unwrap();
        let b_fail_set = bridge.clone();
        let fail_set_task = tokio::spawn(async move {
            b_fail_set.set_local_password("DiskFailSecret12".to_string(), "1h".to_string()).await
        });
        let fail_set_msg = tokio::time::timeout(Duration::from_secs(1), rx3.recv()).await.unwrap().unwrap();
        let fail_rid = fail_set_msg["requestId"].as_str().unwrap().to_string();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": fail_rid,
                "ok": true,
                "hostId": "host_A",
                "daemonGeneration": 6,
                "enabled": true,
                "policy": "1h",
                "generation": 2,
            }),
            &tx3,
            &a3_rx,
        ));
        assert_eq!(fail_set_task.await.unwrap().unwrap_err(), "local_password_failed");
        assert!(!bridge.status_snapshot().await.local_password.unwrap().has_stored_password);
        assert_eq!(bridge.reveal_local_password_impl().await.unwrap_err(), "not_found");

        let b_fail_clr = bridge.clone();
        let fail_clr_task = tokio::spawn(async move { b_fail_clr.clear_local_password().await });
        let fail_clr_msg = tokio::time::timeout(Duration::from_secs(1), rx3.recv()).await.unwrap().unwrap();
        let clr_rid = fail_clr_msg["requestId"].as_str().unwrap().to_string();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": clr_rid,
                "ok": true,
                "hostId": "host_A",
                "daemonGeneration": 6,
                "enabled": false,
                "generation": 3,
            }),
            &tx3,
            &a3_rx,
        ));
        assert_eq!(fail_clr_task.await.unwrap().unwrap_err(), "local_password_failed");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_password_timeout_recovery_keeps_sync_alive_on_same_connection() {
        let dir = std::env::temp_dir().join(format!("rd_br_lpw_tout_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            false,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        bridge.update_local_password_timings_for_test(40, 40, 20);

        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_a_tx, a_rx) = watch::channel(true);
        bridge.on_authenticated(tx.clone(), a_rx.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_tout",
                "daemonGeneration": 7,
            }),
            &tx,
            &a_rx,
        ));

        // 1. First QUERY receives NO reply at all -> after timeout, SAME connection re-queries!
        let q1 = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        assert_eq!(q1["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);
        let q2 = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        assert_eq!(q2["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);

        // Server answers unconfigured on retry -> triggers auto SET #1.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_tout",
                "daemonGeneration": 7,
                "enabled": false,
                "generation": 0,
            }),
            &tx,
            &a_rx,
        ));
        let s1 = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        assert_eq!(s1["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_SET);
        let pw = s1["password"].as_str().unwrap().to_string();

        // 2. Auto SET #1 receives NO reply at all -> after bounded wait on SAME connection,
        // Edge keeps pending candidate and re-queries authoritative state!
        let q3 = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        assert_eq!(q3["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_tout",
                "daemonGeneration": 7,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
                "claimed": false,
            }),
            &tx,
            &a_rx,
        ));
        let s2 = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        assert_eq!(s2["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_SET);
        assert_eq!(s2["password"], pw);
        let s2_rid = s2["requestId"].as_str().unwrap().to_string();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": s2_rid,
                "ok": true,
                "hostId": "host_tout",
                "daemonGeneration": 7,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
                "claimed": false,
            }),
            &tx,
            &a_rx,
        ));
        assert!(bridge.status_snapshot().await.local_password.unwrap().has_stored_password);
        assert_eq!(bridge.reveal_local_password_impl().await.unwrap(), (pw, Some(1)));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_password_auto_init_defers_during_control_connection_and_resumes_after_unlock() {
        let dir = std::env::temp_dir().join(format!("rd_br_lpw_ctrl_defer_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_a_tx, a_rx) = watch::channel(true);
        bridge.on_authenticated(tx.clone(), a_rx.clone());

        // Start active CONTROL session BEFORE node_context/local_password.state arrives.
        let prep = make_prepare("sess_ctrl_defer");
        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_PREPARE, &prep, &tx, &a_rx));
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if !bridge.inner.core.lock().await.active_session_ids().is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        {
            let mut core = bridge.inner.core.lock().await;
            let status_line = json!({
                "type": crate::remote_desktop::REMOTE_DESKTOP_MSG_STATUS,
                "requestId": "req_1",
                "sessionId": "sess_ctrl_defer",
                "capability": sample_cap(),
                "mode": "control",
                "inputEpoch": 1,
                "state": "direct",
                "inputEnabled": true,
                "peerConnected": true
            })
            .to_string();
            let _ = core.push_inbound_line(&status_line, None);
        }
        assert_eq!(bridge.status_snapshot().await.connections[0].mode, "control");

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_ctrl_defer",
                "daemonGeneration": 1,
            }),
            &tx,
            &a_rx,
        ));
        let _q = loop {
            let msg = tokio::time::timeout(Duration::from_secs(1), rx.recv())
                .await
                .unwrap()
                .unwrap();
            if msg["type"] == REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY {
                break msg;
            }
        };
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_ctrl_defer",
                "daemonGeneration": 1,
                "enabled": false,
                "generation": 0,
            }),
            &tx,
            &a_rx,
        ));

        // While control is active, Edge MUST NOT generate or enqueue auto-SET.
        tokio::time::sleep(Duration::from_millis(40)).await;
        while let Ok(msg) = rx.try_recv() {
            assert_ne!(
                msg["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_SET,
                "auto-init must defer while control connection is active"
            );
        }
        assert!(!dir.join(LOCAL_PASSWORD_STATE_FILE).exists());

        // End last control session -> deferred auto-init resumes automatically!
        bridge.stop_all().await.unwrap();
        let auto_set = loop {
            let msg = tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .unwrap()
                .unwrap();
            if msg["type"] == REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_SET {
                break msg;
            }
        };
        assert_eq!(auto_set["createIfUnconfigured"], true);
        assert_eq!(auto_set["policy"], "permanent");
        let rid = auto_set["requestId"].as_str().unwrap().to_string();
        let pw = auto_set["password"].as_str().unwrap().to_string();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": rid,
                "ok": true,
                "hostId": "host_ctrl_defer",
                "daemonGeneration": 1,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
            }),
            &tx,
            &a_rx,
        ));
        assert_eq!(bridge.reveal_local_password_impl().await.unwrap(), (pw, Some(1)));

        // View-only connection must NOT defer auto-init.
        let mut prep_view = make_prepare("sess_view_ok");
        prep_view["mode"] = json!("view");
        prep_view["inputEpoch"] = json!(0);
        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_PREPARE, &prep_view, &tx, &a_rx));
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if !bridge.inner.core.lock().await.active_session_ids().is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        {
            let mut core = bridge.inner.core.lock().await;
            let status_line = json!({
                "type": crate::remote_desktop::REMOTE_DESKTOP_MSG_STATUS,
                "requestId": "req_1",
                "sessionId": "sess_view_ok",
                "capability": sample_cap(),
                "mode": "view",
                "inputEpoch": 0,
                "state": "direct",
                "inputEnabled": false,
                "peerConnected": true
            })
            .to_string();
            let _ = core.push_inbound_line(&status_line, None);
        }
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_view_ok",
                "daemonGeneration": 2,
            }),
            &tx,
            &a_rx,
        ));
        let _qv = loop {
            let msg = tokio::time::timeout(Duration::from_secs(1), rx.recv())
                .await
                .unwrap()
                .unwrap();
            if msg["type"] == REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY {
                break msg;
            }
        };
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_view_ok",
                "daemonGeneration": 2,
                "enabled": false,
                "generation": 0,
            }),
            &tx,
            &a_rx,
        ));
        let view_set = loop {
            let msg = tokio::time::timeout(Duration::from_secs(1), rx.recv())
                .await
                .unwrap()
                .unwrap();
            if msg["type"] == REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_SET {
                break msg;
            }
        };
        assert_eq!(view_set["hostId"], "host_view_ok");
        assert_eq!(view_set["createIfUnconfigured"], true);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_password_online_poll_refresh_pre_reveal_sync_and_local_expiry_invalidate_stale_secret() {
        use crate::extension::RemoteDesktopBridge;
        let dir = std::env::temp_dir().join(format!("rd_br_lpw_live_sync_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            false,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        bridge.set_local_password_poll_refresh_ms_for_test(25);
        bridge.update_local_password_timings_for_test(250, 250, 20);

        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_a_tx, a_rx) = watch::channel(true);
        bridge.on_authenticated(tx.clone(), a_rx.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_live_sync",
                "daemonGeneration": 8,
            }),
            &tx,
            &a_rx,
        ));
        let _q0 = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();

        // Store initial password at generation 1 with valid future expiry.
        let b_set = bridge.clone();
        let set_task = tokio::spawn(async move {
            b_set.set_local_password("InitialSecretGen1".to_string(), "1h".to_string()).await
        });
        let s0 = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        let rid0 = s0["requestId"].as_str().unwrap().to_string();
        let future_exp = now_epoch_ms() + 3_600_000;
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": rid0,
                "ok": true,
                "hostId": "host_live_sync",
                "daemonGeneration": 8,
                "enabled": true,
                "policy": "1h",
                "expiresAt": future_exp,
                "generation": 1,
            }),
            &tx,
            &a_rx,
        ));
        assert!(set_task.await.unwrap().unwrap().has_stored_password);

        // 1. Same-WS poll refresh triggers bounded QUERY after poll_refresh_ms elapses!
        bridge.record_local_ui_poll_impl();
        assert!(rx.try_recv().is_err(), "within refresh window should not re-query");
        tokio::time::sleep(Duration::from_millis(30)).await;
        bridge.record_local_ui_poll_impl();
        let poll_q = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        assert_eq!(poll_q["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_live_sync",
                "daemonGeneration": 8,
                "enabled": true,
                "policy": "1h",
                "expiresAt": future_exp,
                "generation": 1,
            }),
            &tx,
            &a_rx,
        ));

        // 2. Pre-reveal live check: user clicks Show/Copy right after Web rotated to generation 2
        //    (before poll refresh or push arrived). RemoteDesktopBridge::reveal_local_password() queries server,
        //    observes generation 2, invalidates old secret, and fails closed!
        let dyn_bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(bridge.clone());
        let reveal_fut = tokio::spawn(async move { dyn_bridge.reveal_local_password().await });
        let pre_q = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        assert_eq!(pre_q["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);
        let pre_rid = pre_q["requestId"].as_str().expect("correlated query requestId");
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": pre_rid,
                "ok": true,
                "hostId": "host_live_sync",
                "daemonGeneration": 8,
                "enabled": true,
                "policy": "permanent",
                "generation": 2,
            }),
            &tx,
            &a_rx,
        ));
        assert_eq!(reveal_fut.await.unwrap().unwrap_err(), "not_found");
        let snap_rot = bridge.status_snapshot().await.local_password.unwrap();
        assert_eq!(snap_rot.generation, Some(2));
        assert!(!snap_rot.has_stored_password);
        assert!(!fs::read_to_string(dir.join(LOCAL_PASSWORD_STATE_FILE))
            .unwrap()
            .contains("InitialSecretGen1"));

        // 3. Same-WS Web disable invalidates stored secret.
        let b_set2 = bridge.clone();
        let set2 = tokio::spawn(async move {
            b_set2.set_local_password("SecondSecretGen3".to_string(), "1h".to_string()).await
        });
        let s1 = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        let rid1 = s1["requestId"].as_str().unwrap().to_string();
        let exp_soon = now_epoch_ms() + 30;
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": rid1,
                "ok": true,
                "hostId": "host_live_sync",
                "daemonGeneration": 8,
                "enabled": true,
                "policy": "1h",
                "expiresAt": exp_soon,
                "generation": 3,
            }),
            &tx,
            &a_rx,
        ));
        assert!(set2.await.unwrap().unwrap().has_stored_password);

        // Wait for local expiry -> status_snapshot AND reveal_local_password_impl both stop exposing it locally!
        tokio::time::sleep(Duration::from_millis(40)).await;
        let snap_exp = bridge.status_snapshot().await.local_password.unwrap();
        assert!(!snap_exp.enabled);
        assert!(!snap_exp.has_stored_password);
        assert_eq!(bridge.reveal_local_password_impl().await.unwrap_err(), "not_found");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_password_reveal_ignores_delayed_poll_and_passive_push_and_blocks_stale_state_overwrite() {
        use crate::extension::RemoteDesktopBridge;
        let dir = std::env::temp_dir().join(format!("rd_br_lpw_overlap_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            false,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        bridge.set_local_password_poll_refresh_ms_for_test(20);
        bridge.update_local_password_timings_for_test(800, 800, 20);

        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_a_tx, a_rx) = watch::channel(true);
        bridge.on_authenticated(tx.clone(), a_rx.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_overlap",
                "daemonGeneration": 11,
            }),
            &tx,
            &a_rx,
        ));
        let _q0 = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();

        let b_set = bridge.clone();
        let set_task = tokio::spawn(async move {
            b_set.set_local_password("EdgeGen1Secret11".to_string(), "permanent".to_string()).await
        });
        let s0 = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        let rid0 = s0["requestId"].as_str().unwrap().to_string();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": rid0,
                "ok": true,
                "hostId": "host_overlap",
                "daemonGeneration": 11,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
            }),
            &tx,
            &a_rx,
        ));
        assert!(set_task.await.unwrap().unwrap().has_stored_password);

        // 1. Trigger a background poll QUERY (compatible, no requestId) and keep its reply delayed in flight.
        tokio::time::sleep(Duration::from_millis(25)).await;
        bridge.record_local_ui_poll_impl();
        let poll_q = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        assert_eq!(poll_q["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);
        assert!(poll_q.get("requestId").is_none());

        // 2. While poll_q is still in-flight (having read old gen=1 on another pod), start Show/Copy reveal.
        //    reveal must issue its OWN correlated QUERY with requestId (must NOT join poll_q).
        let dyn_bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(bridge.clone());
        let mut reveal_fut = tokio::spawn(async move { dyn_bridge.reveal_local_password().await });
        let rev_q = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        assert_eq!(rev_q["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);
        let rev_rid = rev_q["requestId"]
            .as_str()
            .expect("correlated reveal query requestId")
            .to_string();

        // 3. Delayed legacy poll reply (requestId absent, stale gen=1, enabled=true) arrives FIRST,
        //    followed by a wrong-requestId STATE; reveal must remain pending and not accept gen=1!
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_overlap",
                "daemonGeneration": 11,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
            }),
            &tx,
            &a_rx,
        ));
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": "unrelated-req",
                "ok": true,
                "hostId": "host_overlap",
                "daemonGeneration": 11,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
            }),
            &tx,
            &a_rx,
        ));
        assert!(
            tokio::time::timeout(Duration::from_millis(40), &mut reveal_fut).await.is_err(),
            "reveal waiter must ignore uncorrelated poll reply and wrong requestId"
        );

        // 4. Now correlated reveal reply returns Web-rotated gen=2 -> reveal fails closed and drops gen=1 secret!
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": rev_rid,
                "ok": true,
                "hostId": "host_overlap",
                "daemonGeneration": 11,
                "enabled": true,
                "policy": "permanent",
                "generation": 2,
            }),
            &tx,
            &a_rx,
        ));
        assert_eq!(reveal_fut.await.unwrap().unwrap_err(), "not_found");

        // 5. Even if an even-later delayed legacy gen=1 enabled=true STATE arrives afterwards,
        //    or after gen=2 is disabled a same-gen enabled=true arrives, older state never overwrites newer state!
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_overlap",
                "daemonGeneration": 11,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
            }),
            &tx,
            &a_rx,
        ));
        let snap = bridge.status_snapshot().await.local_password.unwrap();
        assert_eq!(snap.generation, Some(2));
        assert!(!snap.has_stored_password);

        // Passive push disables gen=2 -> delayed same-gen enabled=true cannot re-enable gen=2.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_overlap",
                "daemonGeneration": 11,
                "enabled": false,
                "generation": 2,
            }),
            &tx,
            &a_rx,
        ));
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_overlap",
                "daemonGeneration": 11,
                "enabled": true,
                "policy": "permanent",
                "generation": 2,
            }),
            &tx,
            &a_rx,
        ));
        let snap2 = bridge.status_snapshot().await.local_password.unwrap();
        assert!(!snap2.enabled);
        assert_eq!(snap2.generation, Some(2));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_password_auto_init_promotion_write_failure_retains_candidate_and_recovers_in_process() {
        let dir = std::env::temp_dir().join(format!("rd_br_lpw_prom_fail_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            false,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        bridge.update_local_password_timings_for_test(40, 40, 20);

        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_a_tx, a_rx) = watch::channel(true);
        bridge.on_authenticated(tx.clone(), a_rx.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_prom_recover",
                "daemonGeneration": 9,
            }),
            &tx,
            &a_rx,
        ));
        let _q1 = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_prom_recover",
                "daemonGeneration": 9,
                "enabled": false,
                "generation": 0,
            }),
            &tx,
            &a_rx,
        ));
        let s1 = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        assert_eq!(s1["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_SET);
        let original_pw = s1["password"].as_str().unwrap().to_string();
        let rid1 = s1["requestId"].as_str().unwrap().to_string();

        // Inject a transient disk write failure on final promotion ONLY (pending_auto_secret is already on disk).
        bridge.fail_next_local_password_persists_for_test(1);
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": rid1,
                "ok": true,
                "hostId": "host_prom_recover",
                "daemonGeneration": 9,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
                "claimed": false,
            }),
            &tx,
            &a_rx,
        ));

        // While promotion failed, has_stored_password stays false, reveal fails, AND pending candidate survives!
        assert!(!bridge.status_snapshot().await.local_password.unwrap().has_stored_password);
        assert_eq!(bridge.reveal_local_password_impl().await.unwrap_err(), "not_found");
        assert!(fs::read_to_string(dir.join(LOCAL_PASSWORD_STATE_FILE))
            .unwrap()
            .contains(&original_pw));

        // Delayed pre-auto-SET passive/poll STATE (generation=0, enabled=false) arriving during
        // deferred write recovery MUST NOT downgrade live generation=1 or wipe pending_auto_secret!
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_prom_recover",
                "daemonGeneration": 9,
                "enabled": false,
                "generation": 0,
            }),
            &tx,
            &a_rx,
        ));
        let snap_after_late_zero = bridge.status_snapshot().await.local_password.unwrap();
        assert_eq!(snap_after_late_zero.generation, Some(1));
        assert!(snap_after_late_zero.enabled);
        assert!(!snap_after_late_zero.has_stored_password);
        assert!(fs::read_to_string(dir.join(LOCAL_PASSWORD_STATE_FILE))
            .unwrap()
            .contains(&original_pw));

        // Write recovery in the SAME bridge process (no restart, no regenerated password):
        let q_rec = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        assert_eq!(q_rec["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY);
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_prom_recover",
                "daemonGeneration": 9,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
                "claimed": false,
            }),
            &tx,
            &a_rx,
        ));
        let s2 = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        assert_eq!(s2["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_SET);
        assert_eq!(s2["createIfUnconfigured"], true);
        assert_eq!(s2["password"], original_pw);
        let rid2 = s2["requestId"].as_str().unwrap().to_string();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": rid2,
                "ok": true,
                "hostId": "host_prom_recover",
                "daemonGeneration": 9,
                "enabled": true,
                "policy": "permanent",
                "generation": 1,
                "claimed": false,
            }),
            &tx,
            &a_rx,
        ));
        assert!(bridge.status_snapshot().await.local_password.unwrap().has_stored_password);
        assert_eq!(
            bridge.reveal_local_password_impl().await.unwrap(),
            (original_pw, Some(1))
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn try_run_when_idle_sync_defers_while_prepare_or_active_session_exists() {
        let dir = std::env::temp_dir().join(format!("rd-idle-sync-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cfg = test_cfg(&dir);
        let cred = Arc::new(Mutex::new(test_cred()));
        let bridge = EdgeRemoteDesktopBridge::new(cfg, cred);

        // Idle bridge executes synchronous action immediately
        let ran = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ran_c = Arc::clone(&ran);
        bridge
            .try_run_when_idle_sync(Box::new(move || {
                ran_c.store(true, Ordering::Release);
                Ok(())
            }))
            .await
            .expect("idle bridge must allow action");
        assert!(ran.load(Ordering::Acquire));

        // Active prepare reservation in FenceState blocks action with ActiveSession
        {
            let mut fence = bridge.inner.fence.lock().unwrap();
            fence.prepare_counts.insert("sess_prepare_1".to_string(), 1);
        }
        let ran_blocked = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ran_blocked_c = Arc::clone(&ran_blocked);
        let res = bridge
            .try_run_when_idle_sync(Box::new(move || {
                ran_blocked_c.store(true, Ordering::Release);
                Ok(())
            }))
            .await;
        assert_eq!(res, Err(crate::extension::TryRunIdleError::ActiveSession));
        assert!(!ran_blocked.load(Ordering::Acquire));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn legacy_33_to_256_persisted_local_password_survives_reload_reveal_and_clear_while_new_set_enforces_32() {
        let dir = std::env::temp_dir().join(format!("rd-legacy-pw-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let legacy_33 = "LegacyPass33BytesPassword12345678";
        let legacy_256 = "Legacy256BytePass".to_string() + &"A".repeat(256 - 17);
        assert_eq!(legacy_33.len(), 33);
        assert_eq!(legacy_256.len(), 256);

        let mut initial = PersistedLocalPasswordState {
            version: 1,
            hosts: std::collections::BTreeMap::new(),
        };
        initial.hosts.insert(
            "host_legacy".to_string(),
            PersistedHostLocalPasswordState {
                cleared_by_user: false,
                secret: Some(legacy_33.to_string()),
                policy: Some("permanent".to_string()),
                generation: Some(4),
                pending_auto_secret: None,
                pending_auto_request_id: None,
                pending_auto_expected_generation: None,
            },
        );
        initial.hosts.insert(
            "host_legacy_256".to_string(),
            PersistedHostLocalPasswordState {
                cleared_by_user: false,
                secret: Some(legacy_256.clone()),
                policy: Some("1d".to_string()),
                generation: Some(7),
                pending_auto_secret: None,
                pending_auto_request_id: None,
                pending_auto_expected_generation: None,
            },
        );
        persist_local_password_state(&dir, &initial).unwrap();

        let reloaded = load_persisted_local_password_state(&dir);
        assert_eq!(
            reloaded.hosts.get("host_legacy").and_then(|h| h.secret.as_deref()),
            Some(legacy_33)
        );
        assert_eq!(
            reloaded.hosts.get("host_legacy_256").and_then(|h| h.secret.as_deref()),
            Some(legacy_256.as_str())
        );
        assert!(has_valid_stored_secret(&reloaded, "host_legacy", Some(4)));
        assert!(has_valid_stored_secret(&reloaded, "host_legacy_256", Some(7)));

        // Restart bridge with persisted 33-byte secret and receive matching state (gen=4):
        // secret must NOT be wiped and reveal_local_password_impl returns it intact.
        let bridge = EdgeRemoteDesktopBridge::new(test_cfg(&dir), Arc::new(Mutex::new(test_cred())));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_a_tx, a_rx) = watch::channel(true);
        bridge.on_authenticated(tx.clone(), a_rx.clone());
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            &json!({
                "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
                "hostId": "host_legacy",
                "daemonGeneration": 2,
            }),
            &tx,
            &a_rx,
        ));
        let _query = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "ok": true,
                "hostId": "host_legacy",
                "daemonGeneration": 2,
                "enabled": true,
                "policy": "permanent",
                "generation": 4,
                "claimed": false,
            }),
            &tx,
            &a_rx,
        ));
        let snap = bridge.status_snapshot().await.local_password.unwrap();
        assert!(snap.has_stored_password);
        assert_eq!(
            bridge.reveal_local_password_impl().await.unwrap(),
            (legacy_33.to_string(), Some(4))
        );

        // Setting a new 33-byte password is strictly rejected while clearing the legacy password works.
        assert_eq!(
            bridge
                .set_local_password(legacy_33.to_string(), "1h".to_string())
                .await
                .unwrap_err(),
            "password_too_long"
        );
        let clr_bridge = bridge.clone();
        let clr_task = tokio::spawn(async move { clr_bridge.clear_local_password().await });
        let clr_msg = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await.unwrap().unwrap();
        assert_eq!(clr_msg["type"], REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_CLEAR);
        let clr_rid = clr_msg["requestId"].as_str().unwrap().to_string();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
            &json!({
                "type": REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_STATE,
                "requestId": clr_rid,
                "ok": true,
                "hostId": "host_legacy",
                "daemonGeneration": 2,
                "enabled": false,
                "generation": 5,
                "claimed": false,
            }),
            &tx,
            &a_rx,
        ));
        assert!(!clr_task.await.unwrap().unwrap().enabled);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn async_dirty_worker_recycle_respects_active_sessions_and_concurrent_prepare_race() {
        let dir = std::env::temp_dir().join(format!("rd_br_async_dirty_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let seen_order = Arc::new(StdMutex::new(Vec::new()));
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::clone(&seen_order),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::clone(&spawn_count),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        let cap = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        // Start two concurrent sessions on gen 1.
        for sid in ["sid_multi_1", "sid_multi_2"] {
            assert!(bridge.dispatch_command(
                REMOTE_DESKTOP_MSG_PREPARE,
                &make_prepare(sid),
                &out_tx,
                &auth_rx,
            ));
            let msg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(msg["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        }
        assert_eq!(spawn_count.load(Ordering::Acquire), 1);

        // Stopping only one session leaves sid_multi_2 active -> MUST NOT recycle gen 1.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_STOP,
            &json!({
                "type": REMOTE_DESKTOP_MSG_STOP,
                "requestId": "req_stop_m1",
                "sessionId": "sid_multi_1",
                "capability": cap,
            }),
            &out_tx,
            &auth_rx,
        ));
        let term1 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(term1["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(bridge.inner.worker_handle.lock().await.is_some());
        assert_eq!(
            bridge.inner.core.lock().await.active_session_ids(),
            HashSet::from(["sid_multi_2".to_string()])
        );

        // Stopping the last active session triggers background dirty recycle cleanly.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_STOP,
            &json!({
                "type": REMOTE_DESKTOP_MSG_STOP,
                "requestId": "req_stop_m2",
                "sessionId": "sid_multi_2",
                "capability": cap,
            }),
            &out_tx,
            &auth_rx,
        ));
        let term2 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(term2["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        tokio::time::timeout(Duration::from_secs(2), async {
            while bridge.inner.worker_handle.lock().await.is_some() || bridge.is_upgrade_blocked() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(spawn_count.load(Ordering::Acquire), 1);

        // Even when a delayed stale `recycle_idle_dirty_worker(gen 1)` runs after gen 2 is active,
        // it must not touch gen 2 or drop active session state.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_fresh_2"),
            &out_tx,
            &auth_rx,
        ));
        let m2 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m2["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(m2["sessionId"], "sid_fresh_2");
        assert_eq!(spawn_count.load(Ordering::Acquire), 2);
        recycle_idle_dirty_worker(Arc::clone(&bridge.inner), 1).await;
        assert_eq!(
            bridge
                .inner
                .worker_handle
                .lock()
                .await
                .as_ref()
                .map(|h| h.connection_generation),
            Some(2)
        );
        assert!(bridge
            .inner
            .core
            .lock()
            .await
            .active_session_ids()
            .contains("sid_fresh_2"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn concurrent_prepare_during_in_flight_background_dirty_recycle_succeeds_without_cleanup_pending_error() {
        let dir = std::env::temp_dir().join(format!("rd_br_bg_race_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let (release_tx, release_rx) = watch::channel(false);
        let seen_order = Arc::new(StdMutex::new(Vec::new()));
        let spawn_count = Arc::new(AtomicUsize::new(0));

        struct HoldGen1Launcher {
            inner: DuplexTestLauncher,
            release_rx: watch::Receiver<bool>,
        }
        impl WorkerLauncher for HoldGen1Launcher {
            fn start_worker(
                &self,
                connection_generation: u64,
                event_tx: mpsc::UnboundedSender<WorkerEvent>,
            ) -> crate::remote_desktop::ipc::BoxFuture<
                '_,
                Result<(WorkerSessionHandle, Option<String>), String>,
            > {
                if connection_generation == 1 {
                    let mut hold = self.inner.clone_with_hold(self.release_rx.clone());
                    hold.auto_emit_terminal_on_stop = true;
                    Box::pin(async move { hold.start_worker(connection_generation, event_tx).await })
                } else {
                    self.inner.start_worker(connection_generation, event_tx)
                }
            }
            fn runtime_capabilities(&self) -> Vec<String> {
                self.inner.runtime_capabilities()
            }
        }

        let launcher = Arc::new(HoldGen1Launcher {
            inner: DuplexTestLauncher::new(
                Arc::clone(&seen_order),
                Arc::new(StdMutex::new(Vec::new())),
                Arc::clone(&spawn_count),
            ),
            release_rx,
        });
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_bg_1"),
            &out_tx,
            &auth_rx,
        ));
        let m1 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m1["type"], REMOTE_DESKTOP_MSG_MODE_STATE);

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_STOP,
            &json!({
                "type": REMOTE_DESKTOP_MSG_STOP,
                "requestId": "req_stop_bg_1",
                "sessionId": "sid_bg_1",
                "capability": sample_cap(),
            }),
            &out_tx,
            &auth_rx,
        ));
        let t1 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(t1["type"], REMOTE_DESKTOP_MSG_TERMINAL);

        // Wait until background dirty recycle has taken gen 1 (pending_cleanups contains 1).
        tokio::time::timeout(Duration::from_secs(2), async {
            while !bridge.inner.fence.lock().unwrap().pending_cleanups.contains(&1) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();

        // Dispatch new PREPARE while background recycle is mid-flight inside start_lock.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_bg_2"),
            &out_tx,
            &auth_rx,
        ));
        tokio::time::sleep(Duration::from_millis(20)).await;
        // Confirm old gen 1 exits cleanly -> background recycle finishes and sid_bg_2 starts on gen 2!
        let _ = release_tx.send(true);
        let m2 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m2["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(m2["sessionId"], "sid_bg_2");
        assert_eq!(spawn_count.load(Ordering::Acquire), 2);
        assert_eq!(
            bridge
                .inner
                .worker_handle
                .lock()
                .await
                .as_ref()
                .map(|h| h.connection_generation),
            Some(2)
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn cancelled_concurrent_prepare_reservation_triggers_dirty_worker_recycle_without_new_prepare(
    ) {
        let dir = std::env::temp_dir().join(format!("rd_bridge_cancel_prep_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let seen_order = Arc::new(StdMutex::new(Vec::new()));
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let launcher = Arc::new(DuplexTestLauncher::new(
            Arc::clone(&seen_order),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::clone(&spawn_count),
        ));
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        // 1. Complete a session on gen 1 so gen 1 is marked dirty for background recycle.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_dirty_1"),
            &out_tx,
            &auth_rx,
        ));
        let m1 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m1["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(
            bridge
                .inner
                .dirty_recycle_candidate_gen
                .load(Ordering::Acquire),
            1
        );

        // Hold an independent concurrent PREPARE reservation on sid_cancelled_2 while sid_dirty_1 ends.
        bridge
            .inner
            .fence
            .lock()
            .unwrap()
            .prepare_counts
            .insert("sid_cancelled_2".to_string(), 1);

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_STOP,
            &json!({
                "type": REMOTE_DESKTOP_MSG_STOP,
                "requestId": "req_stop_dirty_1",
                "sessionId": "sid_dirty_1",
                "capability": sample_cap(),
            }),
            &out_tx,
            &auth_rx,
        ));
        let t1 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(t1["type"], REMOTE_DESKTOP_MSG_TERMINAL);

        // While sid_cancelled_2's reservation is still held, dirty gen 1 must stay alive.
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(
            bridge
                .inner
                .worker_handle
                .lock()
                .await
                .as_ref()
                .map(|h| h.connection_generation),
            Some(1)
        );
        assert!(bridge
            .inner
            .fence
            .lock()
            .unwrap()
            .pending_bg_recycles
            .is_empty());

        // Cancel sid_cancelled_2's reservation -> release_prepare_reservation must schedule and finish
        // recycling dirty gen 1 automatically without waiting for another PREPARE.
        release_prepare_reservation(&bridge.inner, "sid_cancelled_2");
        tokio::time::timeout(Duration::from_secs(2), async {
            while bridge.inner.worker_handle.lock().await.is_some() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(spawn_count.load(Ordering::Acquire), 1);
        assert_eq!(
            bridge
                .inner
                .dirty_recycle_candidate_gen
                .load(Ordering::Acquire),
            0
        );

        // Also test lost-wakeup interleaving: spawn recycle_idle_dirty_worker when idle, then acquire
        // a reservation BEFORE recycle_idle_dirty_worker reaches core/fence lock, then release it
        // after recycle_idle_dirty_worker bails.
        let (_auth2_tx, _auth2_rx) = watch::channel(true);
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_dirty_2"),
            &out_tx,
            &auth_rx,
        ));
        let m2 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m2["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(
            bridge
                .inner
                .dirty_recycle_candidate_gen
                .load(Ordering::Acquire),
            2
        );

        // Pause start_lock so the STOP's spawned recycle_idle_dirty_worker pauses before wh/core/fence.
        let start_hold = bridge.inner.start_lock.lock().await;
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_STOP,
            &json!({
                "type": REMOTE_DESKTOP_MSG_STOP,
                "requestId": "req_stop_dirty_2",
                "sessionId": "sid_dirty_2",
                "capability": sample_cap(),
            }),
            &out_tx,
            &auth_rx,
        ));
        let t2 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(t2["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert!(bridge
            .inner
            .fence
            .lock()
            .unwrap()
            .pending_bg_recycles
            .contains(&2));

        // Before start_lock is released, another session registers a PREPARE reservation.
        bridge
            .inner
            .fence
            .lock()
            .unwrap()
            .prepare_counts
            .insert("sid_race_cancel".to_string(), 1);
        drop(start_hold);

        // recycle_idle_dirty_worker sees !prepare_counts.is_empty(), bails out AND clears
        // pending_bg_recycles atomically inside the fence lock so no wakeup is lost.
        tokio::time::timeout(Duration::from_secs(2), async {
            while bridge
                .inner
                .fence
                .lock()
                .unwrap()
                .pending_bg_recycles
                .contains(&2)
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            bridge
                .inner
                .worker_handle
                .lock()
                .await
                .as_ref()
                .map(|h| h.connection_generation),
            Some(2)
        );

        // Dropping/cancelling sid_race_cancel's reservation must now schedule recycle and clear gen 2.
        release_prepare_reservation(&bridge.inner, "sid_race_cancel");
        tokio::time::timeout(Duration::from_secs(2), async {
            while bridge.inner.worker_handle.lock().await.is_some() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            bridge
                .inner
                .dirty_recycle_candidate_gen
                .load(Ordering::Acquire),
            0
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn installed_worker_telemetry_updates_after_successful_refresh() {
        let dir = std::env::temp_dir().join(format!("bridge_tel_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cfg = test_cfg(&dir);
        let cred = Arc::new(Mutex::new(test_cred()));
        let (_auth_tx, auth_rx) = watch::channel(true);
        let (out_tx, _out_rx) = mpsc::unbounded_channel();
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            cfg,
            cred,
            true,
            false,
            Arc::new(DuplexTestLauncher::new(
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(AtomicUsize::new(0)),
            )),
            Duration::from_secs(1),
            Duration::from_secs(1),
            Duration::from_secs(1),
        );
        assert_eq!(bridge.installed_worker_telemetry(), (None, None));

        bridge.on_authenticated(out_tx, auth_rx.clone());
        let epoch = bridge.inner.auth_epoch.load(Ordering::Acquire);
        let expected_sha = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
        let outcome = run_install_or_refresh_locked_with_diag(
            &bridge.inner,
            epoch,
            &auth_rx,
            false,
            move |_, _, _| async move {
                WorkerInstallOutcome {
                    updated: true,
                    installed_version: Some("2026.12.9-dev.42".to_string()),
                    target_version: Some("2026.12.9-dev.42".to_string()),
                    artifact_sha256: Some(expected_sha.to_string()),
                    reason: "updated".to_string(),
                    install_error_code: None,
                }
            },
            |_, _| async { None },
            || None,
            |_| {},
        )
        .await;
        assert!(outcome.updated);
        assert_eq!(
            bridge.installed_worker_telemetry(),
            (
                Some("2026.12.9-dev.42".to_string()),
                Some(expected_sha.to_string()),
            )
        );

        let failed = run_install_or_refresh_locked_with_diag(
            &bridge.inner,
            epoch,
            &auth_rx,
            false,
            move |_, _, _| async move {
                WorkerInstallOutcome {
                    updated: false,
                    installed_version: Some("2026.12.9-dev.42".to_string()),
                    target_version: Some("2026.12.10-dev.1".to_string()),
                    artifact_sha256: None,
                    reason: "download_failed".to_string(),
                    install_error_code: Some(REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED),
                }
            },
            |_, _| async { None },
            || None,
            |_| {},
        )
        .await;
        assert!(!failed.updated);
        assert_eq!(
            bridge.installed_worker_telemetry(),
            (
                Some("2026.12.9-dev.42".to_string()),
                Some(expected_sha.to_string()),
            )
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn trigger_refresh_blocks_node_upgrade_immediately_via_install_in_flight_and_echoes_distinct_attempt_ids() {
        let dir = std::env::temp_dir().join(format!("bridge_mutex_att_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let cfg = test_cfg(&dir);
        let cred = Arc::new(Mutex::new(test_cred()));
        let (_auth_tx, auth_rx) = watch::channel(true);
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let bridge = Arc::new(EdgeRemoteDesktopBridge::with_test_launcher(
            cfg,
            cred,
            true,
            true,
            Arc::new(DuplexTestLauncher::new(
                Arc::new(StdMutex::new(Vec::new())),
                Arc::new(StdMutex::new(vec!["remote.desktop.session.v3".into()])),
                Arc::new(AtomicUsize::new(0)),
            )),
            Duration::from_secs(1),
            Duration::from_secs(1),
            Duration::from_secs(1),
        ));
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
        let epoch = bridge.inner.auth_epoch.load(Ordering::Acquire);
        let mut fence_watch = bridge.inner.fence_clear_tx.subscribe();
        let dyn_bridge: &dyn RemoteDesktopBridge = bridge.as_ref();

        // 1. Order A: Worker refresh acquires install_in_flight first (even before sidecar_commit_active is taken).
        assert!(!dyn_bridge.is_upgrade_blocked());
        bridge.inner.install_in_flight.store(true, Ordering::Release);
        assert!(dyn_bridge.is_upgrade_blocked());
        assert!(!dyn_bridge.try_begin_node_upgrade_commit());

        // Overlapping manual request gets deferred with its own distinct attemptId without disturbing in-flight auto.
        trigger_refresh(
            Arc::clone(&bridge.inner),
            &json!({ "type": CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST, "attemptId": "manual-overlap-1" }),
            epoch,
            auth_rx.clone(),
            out_tx.clone(),
        );
        let deferred = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(deferred["phase"], WORKER_REFRESH_PHASE_DEFERRED);
        assert_eq!(deferred["reason"], "refresh_in_progress");
        assert_eq!(deferred["attemptId"], "manual-overlap-1");
        assert!(dyn_bridge.is_upgrade_blocked());

        // Releasing install_in_flight notifies fence_watch and unblocks node upgrade commit cleanly.
        bridge.inner.install_in_flight.store(false, Ordering::Release);
        {
            let state = bridge.inner.fence.lock().unwrap();
            notify_fence_if_idle(&bridge.inner, &state);
        }
        tokio::time::timeout(Duration::from_secs(1), fence_watch.changed())
            .await
            .unwrap()
            .unwrap();
        assert!(!dyn_bridge.is_upgrade_blocked());

        // 2. Order B: Node upgrade commit active -> trigger_refresh immediately defers worker_busy and clears install_in_flight.
        assert!(dyn_bridge.try_begin_node_upgrade_commit());
        trigger_refresh(
            Arc::clone(&bridge.inner),
            &json!({ "type": CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST, "attemptId": "auto-blocked-by-upg" }),
            epoch,
            auth_rx.clone(),
            out_tx.clone(),
        );
        let busy_deferred = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(busy_deferred["phase"], WORKER_REFRESH_PHASE_DEFERRED);
        assert_eq!(busy_deferred["reason"], "worker_busy");
        assert_eq!(busy_deferred["attemptId"], "auto-blocked-by-upg");
        assert!(!bridge.inner.install_in_flight.load(Ordering::Acquire));

        dyn_bridge.end_node_upgrade_commit();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn watchdog_expiry_scopes_cleanup_to_expired_generation_and_preserves_grace_terminals() {
        struct StallingFirstGenLauncher {
            spawn_num: AtomicUsize,
        }

        impl WorkerLauncher for StallingFirstGenLauncher {
            fn start_worker(
                &self,
                connection_generation: u64,
                event_tx: mpsc::UnboundedSender<WorkerEvent>,
            ) -> crate::remote_desktop::ipc::BoxFuture<
                '_,
                Result<(WorkerSessionHandle, Option<String>), String>,
            > {
                let n = self.spawn_num.fetch_add(1, Ordering::AcqRel);
                let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
                let closed = Arc::new(StdMutex::new(false));
                let closed_clone = Arc::clone(&closed);
                let (closed_tx, closed_rx) = watch::channel(false);
                tokio::spawn(async move {
                    while let Some(cmd) = out_rx.recv().await {
                        let t = cmd["type"].as_str().unwrap_or("");
                        // Gen 1 stalls on PREPARE (no MODE_STATE) so spawn_watchdog_loop fires;
                        // Gen 2 responds normally.
                        if n > 0 && t == REMOTE_DESKTOP_MSG_PREPARE {
                            let msg = json!({
                                "type": REMOTE_DESKTOP_MSG_MODE_STATE,
                                "requestId": cmd["requestId"],
                                "sessionId": cmd["sessionId"],
                                "capability": cmd["capability"],
                                "mode": cmd["mode"],
                                "inputEpoch": cmd["inputEpoch"],
                                "reason": "initial"
                            });
                            let _ = event_tx.send(WorkerEvent::Line(msg.to_string()));
                        } else if t == REMOTE_DESKTOP_MSG_STOP {
                            let msg = json!({
                                "type": REMOTE_DESKTOP_MSG_TERMINAL,
                                "requestId": cmd["requestId"],
                                "sessionId": cmd["sessionId"],
                                "capability": cmd["capability"],
                                "reason": "stopped_by_controller"
                            });
                            let _ = event_tx.send(WorkerEvent::Line(msg.to_string()));
                        }
                    }
                    *closed_clone.lock().unwrap() = true;
                    let _ = closed_tx.send(true);
                });
                Box::pin(async move {
                    Ok((
                        WorkerSessionHandle::from_raw_with_close_for_test(
                            out_tx,
                            connection_generation,
                            None,
                            closed,
                            closed_rx,
                            None,
                        ),
                        None,
                    ))
                })
            }

            fn runtime_capabilities(&self) -> Vec<String> {
                vec!["remote.desktop.session.v3".into()]
            }
        }

        let dir = std::env::temp_dir().join(format!("rd_br_wd_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(StallingFirstGenLauncher {
            spawn_num: AtomicUsize::new(0),
        });
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            launcher,
            Duration::from_millis(80),
            Duration::from_millis(80),
            Duration::from_millis(80),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        // Start a session on gen 1 that stays wedged in Preparing until watchdog expires (~80ms).
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_wd_gen1"),
            &out_tx,
            &auth_rx,
        ));
        let term = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(term["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(term["sessionId"], "sid_wd_gen1");
        assert_eq!(term["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);

        // Give finalize_taken_worker_cleanup a brief tick to finish releasing fence, then verify
        // a brand-new generation (gen 2) starts cleanly and is NOT killed by stale gen 1 cleanup.
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_wd_gen2"),
            &out_tx,
            &auth_rx,
        ));
        let mode_state = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(mode_state["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(mode_state["sessionId"], "sid_wd_gen2");

        // Running gen 1 cleanup directly while gen 2 is active must leave gen 2 completely intact.
        cleanup_worker_generation_and_fail_sessions(
            &bridge.inner,
            Some(1),
            REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
        )
        .await;
        assert!(bridge.inner.worker_handle.lock().await.is_some());
        assert!(bridge
            .inner
            .core
            .lock()
            .await
            .active_session_ids()
            .contains("sid_wd_gen2"));

        // Verify simultaneous expired_watchdogs and expired_grace on the SAME generation inside
        // production `run_watchdog_tick`:
        // - Session A (`sid_both_prep`) is Preparing on gen 2
        // - Session B (`sid_both_conn`) is Connected on gen 2
        // Both expire on the exact same tick -> emit both distinct terminal reasons once,
        // clean up gen 2 once, and leave a newly installed gen 3 completely intact.
        let gen2_term_count = Arc::new(AtomicUsize::new(0));
        let gen2_term_clone = Arc::clone(&gen2_term_count);
        {
            let mut core = bridge.inner.core.lock().await;
            let _ = core.fail_all_sessions("test_reset");
        }
        {
            let (tx2, _rx2) = mpsc::unbounded_channel();
            let closed2 = Arc::new(StdMutex::new(false));
            let (closed_tx2, closed_rx2) = watch::channel(false);
            let (exit_tx2, exit_rx2) = watch::channel(false);
            let mut h2 = WorkerSessionHandle::from_raw_with_close_for_test(
                tx2,
                20,
                None,
                closed2,
                closed_rx2,
                Some(exit_rx2),
            );
            h2.set_terminate_action_for_test(Arc::new(move |force: bool| {
                if !force {
                    gen2_term_clone.fetch_add(1, Ordering::AcqRel);
                    let _ = closed_tx2.send(true);
                    let _ = exit_tx2.send(true);
                }
            }));
            *bridge.inner.worker_handle.lock().await = Some(h2);
        }
        let t_both = tokio::time::Instant::now();
        {
            let mut core = bridge.inner.core.lock().await;
            core.track_command(&make_prepare("sid_both_conn"), 20, None, t_both)
                .unwrap();
            let mode_conn = json!({
                "type": REMOTE_DESKTOP_MSG_MODE_STATE,
                "requestId": "req_1",
                "sessionId": "sid_both_conn",
                "capability": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "mode": "control",
                "inputEpoch": 1,
                "reason": "initial"
            })
            .to_string();
            assert!(matches!(
                core.push_inbound_line(&mode_conn, None),
                crate::remote_desktop::ipc::WorkerInboundOutcome::Forward(_)
            ));
            core.arm_disconnect_grace(t_both);
            core.track_command(&make_prepare("sid_both_prep"), 20, None, t_both)
                .unwrap();
        }
        // Drain any leftover outbound messages before simultaneous tick.
        while out_rx.try_recv().is_ok() {}
        run_watchdog_tick(&bridge.inner, t_both + Duration::from_millis(85)).await;
        let m1 = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let m2 = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let mut by_sid = std::collections::HashMap::new();
        by_sid.insert(
            m1["sessionId"].as_str().unwrap().to_string(),
            m1["reason"].as_str().unwrap().to_string(),
        );
        by_sid.insert(
            m2["sessionId"].as_str().unwrap().to_string(),
            m2["reason"].as_str().unwrap().to_string(),
        );
        assert_eq!(
            by_sid.get("sid_both_prep").map(String::as_str),
            Some(REMOTE_DESKTOP_TERMINAL_WORKER_FAILED)
        );
        assert_eq!(
            by_sid.get("sid_both_conn").map(String::as_str),
            Some(REMOTE_DESKTOP_TERMINAL_BROWSER_DISCONNECTED)
        );
        assert!(out_rx.try_recv().is_err(), "each session must emit terminal once");
        for _ in 0..30 {
            if gen2_term_count.load(Ordering::Acquire) == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        assert_eq!(gen2_term_count.load(Ordering::Acquire), 1, "gen 2 cleaned up once");

        // Newly installed gen 3 after gen 2 simultaneous expiry stays untouched.
        {
            let (tx3, _rx3) = mpsc::unbounded_channel();
            let closed3 = Arc::new(StdMutex::new(false));
            let (_closed_tx3, closed_rx3) = watch::channel(false);
            *bridge.inner.worker_handle.lock().await =
                Some(WorkerSessionHandle::from_raw_with_close_for_test(
                    tx3,
                    30,
                    None,
                    closed3,
                    closed_rx3,
                    None,
                ));
            let mut core = bridge.inner.core.lock().await;
            core.track_command(&make_prepare("sid_gen3_alive"), 30, None, tokio::time::Instant::now())
                .unwrap();
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(
            bridge
                .inner
                .worker_handle
                .lock()
                .await
                .as_ref()
                .map(|h| h.connection_generation),
            Some(30)
        );
        assert!(bridge
            .inner
            .core
            .lock()
            .await
            .active_session_ids()
            .contains("sid_gen3_alive"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn watchdog_tracked_cleanup_does_not_stall_ticks_or_run_after_early_exit() {
        struct NoopLauncher;
        impl WorkerLauncher for NoopLauncher {
            fn start_worker(
                &self,
                connection_generation: u64,
                _event_tx: mpsc::UnboundedSender<WorkerEvent>,
            ) -> crate::remote_desktop::ipc::BoxFuture<
                '_,
                Result<(WorkerSessionHandle, Option<String>), String>,
            > {
                let (tx, _rx) = mpsc::unbounded_channel();
                let closed = Arc::new(StdMutex::new(false));
                let (_closed_tx, closed_rx) = watch::channel(false);
                Box::pin(async move {
                    Ok((
                        WorkerSessionHandle::from_raw_with_close_for_test(
                            tx,
                            connection_generation,
                            None,
                            closed,
                            closed_rx,
                            None,
                        ),
                        None,
                    ))
                })
            }

            fn runtime_capabilities(&self) -> Vec<String> {
                vec!["remote.desktop.session.v3".into()]
            }
        }

        let dir = std::env::temp_dir().join(format!("rd_br_track_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            Arc::new(NoopLauncher),
            Duration::from_millis(80),
            Duration::from_millis(80),
            Duration::from_millis(80),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        // Gen 1 has an async termination action that starts >250ms (350ms) after cleanup begins.
        let delayed_kill_ran = Arc::new(AtomicBool::new(false));
        let delayed_kill_flag = Arc::clone(&delayed_kill_ran);
        let (tx1, _rx1) = mpsc::unbounded_channel();
        let closed1 = Arc::new(StdMutex::new(false));
        let (closed_tx1, closed_rx1) = watch::channel(false);
        let (exit_tx1, exit_rx1) = watch::channel(false);
        let mut h1 = WorkerSessionHandle::from_raw_with_close_for_test(
            tx1,
            1,
            None,
            closed1,
            closed_rx1,
            Some(exit_rx1),
        );
        h1.set_async_terminate_action_for_test(Arc::new(move |_force: bool| {
            let flag = Arc::clone(&delayed_kill_flag);
            Box::pin(async move {
                tokio::time::sleep(Duration::from_millis(350)).await;
                flag.store(true, Ordering::Release);
            })
        }));
        *bridge.inner.worker_handle.lock().await = Some(h1);

        let t0 = tokio::time::Instant::now();
        {
            let mut core = bridge.inner.core.lock().await;
            core.track_command(&make_prepare("sid_slow_kill"), 1, None, t0)
                .unwrap();
            core.track_command(
                &make_prepare("sid_next_tick"),
                2,
                None,
                t0 + Duration::from_millis(60),
            )
            .unwrap();
        }

        // Tick at t0 + 80ms expires sid_slow_kill (gen 1) and MUST return immediately without
        // blocking 250ms grace or 350ms termination delay.
        let wall_start = std::time::Instant::now();
        run_watchdog_tick(&bridge.inner, t0 + Duration::from_millis(80)).await;
        assert!(
            wall_start.elapsed() < Duration::from_millis(100),
            "watchdog tick must not block on slow cleanup"
        );
        assert!(bridge
            .inner
            .fence
            .lock()
            .unwrap()
            .pending_cleanups
            .contains(&1));
        let term1 = out_rx.recv().await.unwrap();
        assert_eq!(term1["sessionId"], "sid_slow_kill");

        // Subsequent tick at t0 + 140ms still processes sid_next_tick promptly while gen 1 cleanup
        // is in progress.
        run_watchdog_tick(&bridge.inner, t0 + Duration::from_millis(140)).await;
        let term2 = out_rx.recv().await.unwrap();
        assert_eq!(term2["sessionId"], "sid_next_tick");

        // Early worker exit on gen 1 before 250ms/350ms releases pending_cleanups and cancels the
        // delayed >250ms termination action so it never executes after release.
        tokio::time::sleep(Duration::from_millis(20)).await;
        let _ = closed_tx1.send(true);
        let _ = exit_tx1.send(true);
        for _ in 0..30 {
            if !bridge
                .inner
                .fence
                .lock()
                .unwrap()
                .pending_cleanups
                .contains(&1)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(
            !bridge
                .inner
                .fence
                .lock()
                .unwrap()
                .pending_cleanups
                .contains(&1),
            "pending_cleanups must clear once early exit is confirmed"
        );

        // Wait well past 350ms to confirm the cancelled action never runs after release.
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(
            !delayed_kill_ran.load(Ordering::Acquire),
            "delayed >250ms termination must not run after early exit & pending_cleanups release"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn bridge_initial_negotiation_budget_caps_slow_launch_and_preserves_ice_restart() {
        struct DropTracker(Arc<AtomicBool>);
        impl Drop for DropTracker {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Release);
            }
        }

        struct ScriptedBudgetLauncher {
            launch_delay: Mutex<Duration>,
            dropped_on_cancel: Arc<AtomicBool>,
        }

        impl WorkerLauncher for ScriptedBudgetLauncher {
            fn start_worker(
                &self,
                connection_generation: u64,
                event_tx: mpsc::UnboundedSender<WorkerEvent>,
            ) -> crate::remote_desktop::ipc::BoxFuture<
                '_,
                Result<(WorkerSessionHandle, Option<String>), String>,
            > {
                let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
                let closed = Arc::new(StdMutex::new(false));
                let closed_clone = Arc::clone(&closed);
                let (closed_tx, closed_rx) = watch::channel(false);
                let dropped_flag = Arc::clone(&self.dropped_on_cancel);
                tokio::spawn(async move {
                    while let Some(cmd) = rx.recv().await {
                        let t = cmd["type"].as_str().unwrap_or("");
                        if t == REMOTE_DESKTOP_MSG_PREPARE {
                            let msg = json!({
                                "type": REMOTE_DESKTOP_MSG_MODE_STATE,
                                "requestId": cmd["requestId"],
                                "sessionId": cmd["sessionId"],
                                "capability": cmd["capability"],
                                "mode": cmd["mode"],
                                "inputEpoch": cmd["inputEpoch"],
                                "reason": "initial"
                            });
                            let _ = event_tx.send(WorkerEvent::Line(msg.to_string()));
                        } else if t == REMOTE_DESKTOP_MSG_OFFER
                            && cmd["sessionId"].as_str() == Some("sid_budget_ok")
                            && cmd["requestId"].as_str() == Some("req_initial_ok")
                        {
                            let msg = json!({
                                "type": REMOTE_DESKTOP_MSG_ANSWER,
                                "requestId": cmd["requestId"],
                                "sessionId": cmd["sessionId"],
                                "capability": cmd["capability"],
                                "sdp": "v=0"
                            });
                            let _ = event_tx.send(WorkerEvent::Line(msg.to_string()));
                        }
                    }
                    *closed_clone.lock().unwrap() = true;
                    let _ = closed_tx.send(true);
                });
                Box::pin(async move {
                    let _drop_guard = DropTracker(dropped_flag);
                    let delay = *self.launch_delay.lock().await;
                    if !delay.is_zero() {
                        tokio::time::sleep(delay).await;
                    }
                    std::mem::forget(_drop_guard);
                    Ok((
                        WorkerSessionHandle::from_raw_with_close_for_test(
                            tx,
                            connection_generation,
                            None,
                            closed,
                            closed_rx,
                            None,
                        ),
                        None,
                    ))
                })
            }

            fn runtime_capabilities(&self) -> Vec<String> {
                vec!["remote.desktop.session.v3".into()]
            }
        }

        let dir = std::env::temp_dir().join(format!("rd_br_budget_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let dropped_on_cancel = Arc::new(AtomicBool::new(false));
        let launcher = Arc::new(ScriptedBudgetLauncher {
            launch_delay: Mutex::new(Duration::from_millis(120)),
            dropped_on_cancel: Arc::clone(&dropped_on_cancel),
        });
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            Arc::clone(&launcher) as Arc<dyn WorkerLauncher>,
            Duration::from_millis(300),
            Duration::from_millis(260),
            Duration::from_secs(60),
        );
        bridge
            .set_initial_negotiation_budget_for_test(Duration::from_millis(340))
            .await;
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        // 1. Slow launch (~120ms) + stalled OFFER: capped at 340ms total initial budget
        //    (BEFORE 120ms + 260ms = 380ms offer_timeout).
        let t_recv = tokio::time::Instant::now();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_budget_hang"),
            &out_tx,
            &auth_rx,
        ));
        let ms = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ms["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        let offer_hang = json!({
            "type": REMOTE_DESKTOP_MSG_OFFER,
            "requestId": "req_hang",
            "sessionId": "sid_budget_hang",
            "capability": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "sdp": "v=0"
        });
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_OFFER,
            &offer_hang,
            &out_tx,
            &auth_rx,
        ));
        // Wait briefly for the queued OFFER to be processed into OfferPending on the worker.
        tokio::time::sleep(Duration::from_millis(20)).await;
        // Injected tick at t_recv + 320ms must keep OFFER alive; tick at t_recv + 350ms
        // (< 120ms + 260ms = 380ms!) must expire sid_budget_hang cleanly under initial budget.
        run_watchdog_tick(&bridge.inner, t_recv + Duration::from_millis(320)).await;
        assert!(
            out_rx.try_recv().is_err(),
            "must still be alive before 340ms initial budget"
        );
        run_watchdog_tick(&bridge.inner, t_recv + Duration::from_millis(350)).await;
        let expired = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(expired["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(expired["sessionId"], "sid_budget_hang");
        assert_eq!(expired["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
        for _ in 0..40 {
            if bridge.inner.fence.lock().unwrap().pending_cleanups.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(bridge.inner.fence.lock().unwrap().pending_cleanups.is_empty());

        // 2. Normal cold start succeeds inside budget, then post-connected ICE restart receives full
        //    260ms OfferPending window (NOT bounded by initial budget).
        *launcher.launch_delay.lock().await = Duration::from_millis(30);
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_budget_ok"),
            &out_tx,
            &auth_rx,
        ));
        let ms_ok = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ms_ok["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        let offer_ok = json!({
            "type": REMOTE_DESKTOP_MSG_OFFER,
            "requestId": "req_initial_ok",
            "sessionId": "sid_budget_ok",
            "capability": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "sdp": "v=0"
        });
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_OFFER,
            &offer_ok,
            &out_tx,
            &auth_rx,
        ));
        let ans_ok = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ans_ok["type"], REMOTE_DESKTOP_MSG_ANSWER);

        run_watchdog_tick(&bridge.inner, tokio::time::Instant::now() + Duration::from_secs(10)).await;
        assert!(out_rx.try_recv().is_err(), "connected session stays alive past initial budget");

        let t_ice = tokio::time::Instant::now();
        let ice_offer = json!({
            "type": REMOTE_DESKTOP_MSG_OFFER,
            "requestId": "req_ice_restart",
            "sessionId": "sid_budget_ok",
            "capability": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "sdp": "v=0"
        });
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_OFFER,
            &ice_offer,
            &out_tx,
            &auth_rx,
        ));
        tokio::time::sleep(Duration::from_millis(25)).await;
        run_watchdog_tick(&bridge.inner, t_ice + Duration::from_millis(240)).await;
        assert!(
            out_rx.try_recv().is_err(),
            "post-connected ICE restart must survive up to offer_timeout (260ms)"
        );
        run_watchdog_tick(&bridge.inner, t_ice + Duration::from_millis(300)).await;
        let ice_expired = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ice_expired["sessionId"], "sid_budget_ok");
        assert_eq!(ice_expired["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);

        // 3. Stalled start_worker exceeding initial budget (80ms) cancels launch cleanly.
        for _ in 0..40 {
            if bridge.inner.fence.lock().unwrap().pending_cleanups.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        {
            let mut wh = bridge.inner.worker_handle.lock().await;
            *wh = None;
        }
        bridge
            .set_initial_negotiation_budget_for_test(Duration::from_millis(80))
            .await;
        *launcher.launch_delay.lock().await = Duration::from_millis(400);
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_launch_overrun"),
            &out_tx,
            &auth_rx,
        ));
        let launch_fail = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(launch_fail["sessionId"], "sid_launch_overrun");
        assert_eq!(launch_fail["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
        assert_eq!(launch_fail["detail"], "initial_negotiation_budget_exceeded");
        assert!(
            dropped_on_cancel.load(Ordering::Acquire),
            "in-flight start_worker must be dropped when initial budget expires"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn bridge_budget_timeout_notifies_and_releases_start_lock_before_slow_refresh_and_slow_cleanup() {
        struct OverrunAndFailLauncher {
            mode: Mutex<&'static str>,
            delayed_exit_tx: StdMutex<Option<watch::Sender<bool>>>,
            delayed_closed_tx: StdMutex<Option<watch::Sender<bool>>>,
        }

        impl WorkerLauncher for OverrunAndFailLauncher {
            fn start_worker(
                &self,
                connection_generation: u64,
                _event_tx: mpsc::UnboundedSender<WorkerEvent>,
            ) -> crate::remote_desktop::ipc::BoxFuture<
                '_,
                Result<(WorkerSessionHandle, Option<String>), String>,
            > {
                Box::pin(async move {
                    let mode = *self.mode.lock().await;
                    if mode == "fail_spawn" {
                        return Err("worker_start_failed".to_string());
                    }
                    if mode == "hold_lock_long" {
                        tokio::time::sleep(Duration::from_millis(250)).await;
                        return Err("worker_start_failed".to_string());
                    }
                    if mode == "ok_after_deadline" {
                        // Simulate synchronous OS delay crossing a tiny initial budget BEFORE
                        // start_worker returns `Ok(pair)` so `enqueue_abort_started_worker_cleanup` runs.
                        std::thread::sleep(Duration::from_millis(30));
                    } else {
                        tokio::time::sleep(Duration::from_millis(85)).await;
                    }
                    let (tx, _rx) = mpsc::unbounded_channel();
                    let closed = Arc::new(StdMutex::new(false));
                    let (closed_tx, closed_rx) = watch::channel(false);
                    let (exit_tx, exit_rx) = watch::channel(false);
                    *self.delayed_closed_tx.lock().unwrap() = Some(closed_tx);
                    *self.delayed_exit_tx.lock().unwrap() = Some(exit_tx);
                    Ok((
                        WorkerSessionHandle::from_raw_with_close_for_test(
                            tx,
                            connection_generation,
                            None,
                            closed,
                            closed_rx,
                            Some(exit_rx),
                        ),
                        None,
                    ))
                })
            }

            fn runtime_capabilities(&self) -> Vec<String> {
                vec!["remote.desktop.session.v3".into()]
            }
        }

        let dir = std::env::temp_dir().join(format!("rd_br_fast_fail_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let refresh_started = Arc::new(AtomicBool::new(false));
        let refresh_finished = Arc::new(AtomicBool::new(false));
        let launcher = Arc::new(OverrunAndFailLauncher {
            mode: Mutex::new("overrun_ok"),
            delayed_exit_tx: StdMutex::new(None),
            delayed_closed_tx: StdMutex::new(None),
        });
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            Arc::clone(&launcher) as Arc<dyn WorkerLauncher>,
            Duration::from_millis(300),
            Duration::from_millis(300),
            Duration::from_secs(60),
        );
        let rs = Arc::clone(&refresh_started);
        let rf = Arc::clone(&refresh_finished);
        bridge.set_refresh_hook_for_test(Arc::new(move || {
            rs.store(true, Ordering::Release);
            std::thread::sleep(Duration::from_millis(450));
            rf.store(true, Ordering::Release);
        }));
        bridge
            .set_initial_negotiation_budget_for_test(Duration::from_millis(60))
            .await;

        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        // 1. Overrun `Ok` / `budget_sleep`: terminal MUST arrive fast (<150ms), `start_lock` MUST be
        //    released immediately, and neither 350ms refresh nor 400ms slow cleanup may block it.
        let t0 = std::time::Instant::now();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_overrun_fast"),
            &out_tx,
            &auth_rx,
        ));
        let term1 = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(term1["sessionId"], "sid_overrun_fast");
        assert_eq!(term1["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
        assert_eq!(term1["detail"], "initial_negotiation_budget_exceeded");
        assert!(
            t0.elapsed() < Duration::from_millis(260),
            "timeout terminal must not wait on 450ms refresh or 1750ms cleanup"
        );
        assert!(
            bridge.inner.start_lock.try_lock().is_ok(),
            "start_lock must be released immediately on budget timeout"
        );
        assert!(
            !refresh_started.load(Ordering::Acquire),
            "budget timeout must not trigger synchronous signature refresh"
        );

        // 1b. `start_worker` returns `Ok(pair)` after `initial_deadline` with unconfirmed exit:
        //     terminal arrives immediately (<150ms), `pending_cleanups` tracks the aborted worker
        //     in background until delayed exit fires, and `start_lock` is free immediately.
        *launcher.mode.lock().await = "ok_after_deadline";
        bridge
            .set_initial_negotiation_budget_for_test(Duration::from_millis(10))
            .await;
        let t_1b = std::time::Instant::now();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_ok_overrun"),
            &out_tx,
            &auth_rx,
        ));
        let term1b = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(term1b["sessionId"], "sid_ok_overrun");
        assert_eq!(term1b["detail"], "initial_negotiation_budget_exceeded");
        assert!(
            t_1b.elapsed() < Duration::from_millis(260),
            "post-start budget overrun must not wait 250+1500ms cleanup or slow refresh"
        );
        assert!(bridge.inner.start_lock.try_lock().is_ok());
        assert!(!bridge.inner.fence.lock().unwrap().pending_cleanups.is_empty());
        if let Some(tx) = launcher.delayed_closed_tx.lock().unwrap().take() {
            let _ = tx.send(true);
        }
        if let Some(tx) = launcher.delayed_exit_tx.lock().unwrap().take() {
            let _ = tx.send(true);
        }
        for _ in 0..30 {
            if bridge.inner.fence.lock().unwrap().pending_cleanups.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(bridge.inner.fence.lock().unwrap().pending_cleanups.is_empty());
        bridge
            .set_initial_negotiation_budget_for_test(Duration::from_millis(60))
            .await;

        // 2. Two queued sessions contending on `start_lock`: second caller waiting on `start_lock`
        //    MUST also fail cleanly when its own initial budget expires rather than waiting for
        //    first caller's 250ms start_worker.
        *launcher.mode.lock().await = "hold_lock_long";
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_lock_holder"),
            &out_tx,
            &auth_rx,
        ));
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_lock_waiter"),
            &out_tx,
            &auth_rx,
        ));
        let w1 = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        let w2 = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(w1["detail"] == "initial_negotiation_budget_exceeded");
        assert!(w2["detail"] == "initial_negotiation_budget_exceeded");

        // 3. Genuine `worker_start_failed` sends terminal BEFORE slow 350ms async refresh finishes.
        *launcher.mode.lock().await = "fail_spawn";
        bridge
            .set_initial_negotiation_budget_for_test(Duration::from_secs(5))
            .await;
        let t_err = std::time::Instant::now();
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_spawn_err"),
            &out_tx,
            &auth_rx,
        ));
        let err_term = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(err_term["sessionId"], "sid_spawn_err");
        assert_eq!(err_term["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
        assert_eq!(err_term["detail"], "worker_start_failed");
        assert!(
            t_err.elapsed() < Duration::from_millis(260),
            "terminal must be emitted before 450ms async refresh finishes"
        );
        assert!(
            !refresh_finished.load(Ordering::Acquire),
            "slow async refresh must not block failure terminal"
        );
        for _ in 0..40 {
            if refresh_finished.load(Ordering::Acquire) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(refresh_finished.load(Ordering::Acquire));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn bridge_expired_initial_offer_sends_targeted_stop_and_keeps_sibling_session_healthy() {
        struct MultiSessionStopLauncher {
            spawn_num: AtomicUsize,
            stop_sids: Arc<StdMutex<Vec<String>>>,
            suppress_stop_reply_for: Arc<StdMutex<HashSet<String>>>,
        }

        impl WorkerLauncher for MultiSessionStopLauncher {
            fn start_worker(
                &self,
                connection_generation: u64,
                event_tx: mpsc::UnboundedSender<WorkerEvent>,
            ) -> crate::remote_desktop::ipc::BoxFuture<
                '_,
                Result<(WorkerSessionHandle, Option<String>), String>,
            > {
                self.spawn_num.fetch_add(1, Ordering::AcqRel);
                let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
                let closed = Arc::new(StdMutex::new(false));
                let closed_clone = Arc::clone(&closed);
                let (closed_tx, closed_rx) = watch::channel(false);
                let (exit_tx, exit_rx) = watch::channel(false);
                let stop_sids = Arc::clone(&self.stop_sids);
                let suppress_stop = Arc::clone(&self.suppress_stop_reply_for);
                tokio::spawn(async move {
                    while let Some(cmd) = rx.recv().await {
                        let t = cmd["type"].as_str().unwrap_or("");
                        let sid = cmd["sessionId"].as_str().unwrap_or("").to_string();
                        if t == REMOTE_DESKTOP_MSG_PREPARE {
                            let msg = json!({
                                "type": REMOTE_DESKTOP_MSG_MODE_STATE,
                                "requestId": cmd["requestId"],
                                "sessionId": sid,
                                "capability": cmd["capability"],
                                "mode": cmd["mode"],
                                "inputEpoch": cmd["inputEpoch"],
                                "reason": "initial"
                            });
                            let _ = event_tx.send(WorkerEvent::Line(msg.to_string()));
                        } else if t == REMOTE_DESKTOP_MSG_OFFER {
                            let msg = json!({
                                "type": REMOTE_DESKTOP_MSG_ANSWER,
                                "requestId": cmd["requestId"],
                                "sessionId": sid,
                                "capability": cmd["capability"],
                                "sdp": "v=0"
                            });
                            let _ = event_tx.send(WorkerEvent::Line(msg.to_string()));
                        } else if t == REMOTE_DESKTOP_MSG_STOP {
                            stop_sids.lock().unwrap().push(sid.clone());
                            if !suppress_stop.lock().unwrap().contains(&sid) {
                                let msg = json!({
                                    "type": REMOTE_DESKTOP_MSG_TERMINAL,
                                    "requestId": cmd["requestId"],
                                    "sessionId": sid,
                                    "capability": cmd["capability"],
                                    "reason": "stopped_by_controller"
                                });
                                let _ = event_tx.send(WorkerEvent::Line(msg.to_string()));
                            }
                        }
                    }
                    *closed_clone.lock().unwrap() = true;
                    let _ = closed_tx.send(true);
                    let _ = exit_tx.send(true);
                });
                Box::pin(async move {
                    Ok((
                        WorkerSessionHandle::from_raw_with_close_for_test(
                            tx,
                            connection_generation,
                            None,
                            closed,
                            closed_rx,
                            Some(exit_rx),
                        ),
                        None,
                    ))
                })
            }

            fn runtime_capabilities(&self) -> Vec<String> {
                vec!["remote.desktop.session.v3".into()]
            }
        }

        let dir = std::env::temp_dir().join(format!("rd_br_stop_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let stop_sids = Arc::new(StdMutex::new(Vec::new()));
        let suppress_stop = Arc::new(StdMutex::new(HashSet::new()));
        let launcher = Arc::new(MultiSessionStopLauncher {
            spawn_num: AtomicUsize::new(0),
            stop_sids: Arc::clone(&stop_sids),
            suppress_stop_reply_for: Arc::clone(&suppress_stop),
        });
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            Arc::clone(&launcher) as Arc<dyn WorkerLauncher>,
            Duration::from_millis(500),
            Duration::from_millis(120),
            Duration::from_secs(60),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        // 1. Sibling `sid_b` establishes Connected state on gen 1.
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_b"),
            &out_tx,
            &auth_rx,
        ));
        let ms_b = out_rx.recv().await.unwrap();
        assert_eq!(ms_b["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        let offer_b = json!({
            "type": REMOTE_DESKTOP_MSG_OFFER,
            "requestId": "req_b_offer",
            "sessionId": "sid_b",
            "capability": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "sdp": "v=0"
        });
        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_OFFER, &offer_b, &out_tx, &auth_rx));
        let ans_b = out_rx.recv().await.unwrap();
        assert_eq!(ans_b["type"], REMOTE_DESKTOP_MSG_ANSWER);

        // 2. Session `sid_a` joins the SAME gen 1 worker with a short 50ms initial budget,
        //    receives MODE_STATE, then sends its initial OFFER past 50ms -> targeted STOP sent
        //    for `sid_a`, single terminal emitted upstream, `sid_b` remains intact on gen 1!
        bridge
            .set_initial_negotiation_budget_for_test(Duration::from_millis(50))
            .await;
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_a"),
            &out_tx,
            &auth_rx,
        ));
        let ms_a = out_rx.recv().await.unwrap();
        assert_eq!(ms_a["type"], REMOTE_DESKTOP_MSG_MODE_STATE);
        assert_eq!(ms_a["sessionId"], "sid_a");

        tokio::time::sleep(Duration::from_millis(65)).await;
        let offer_a = json!({
            "type": REMOTE_DESKTOP_MSG_OFFER,
            "requestId": "req_a_offer",
            "sessionId": "sid_a",
            "capability": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "sdp": "v=0"
        });
        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_OFFER, &offer_a, &out_tx, &auth_rx));

        let term_a = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(term_a["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(term_a["sessionId"], "sid_a");
        assert_eq!(term_a["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
        assert_eq!(term_a["detail"], "initial_negotiation_budget_exceeded");

        // Give worker async loop a moment to process STOP and return SilentCleanup TERMINAL.
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            out_rx.try_recv().is_err(),
            "worker TERMINAL ack after targeted STOP must not emit duplicate upstream terminal"
        );
        assert!(
            stop_sids.lock().unwrap().iter().any(|s| s == "sid_a"),
            "worker must receive targeted STOP for expired initial OFFER session"
        );
        assert_eq!(
            bridge.inner.core.lock().await.active_session_ids(),
            HashSet::from(["sid_b".to_string()]),
            "sibling session sid_b on shared worker must stay active"
        );
        assert_eq!(
            bridge.inner.worker_handle.lock().await.as_ref().map(|h| h.connection_generation),
            Some(1),
            "gen 1 shared worker must remain alive for healthy sibling sid_b"
        );

        // 3. Wedged-STOP escalation: if worker ignores targeted STOP for expired `sid_c` on a fresh
        //    worker (gen 2), watchdog expiry cleans up gen 2 once without duplicate terminal, while
        //    newly started gen 3 remains untouched.
        suppress_stop.lock().unwrap().insert("sid_c".to_string());
        cleanup_worker_generation_and_fail_sessions(&bridge.inner, Some(1), "test_reset").await;
        let _ = out_rx.recv().await; // sid_b test_reset terminal
        for _ in 0..40 {
            if bridge.inner.fence.lock().unwrap().pending_cleanups.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        bridge
            .set_initial_negotiation_budget_for_test(Duration::from_millis(50))
            .await;
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_c"),
            &out_tx,
            &auth_rx,
        ));
        let ms_c = out_rx.recv().await.unwrap();
        assert_eq!(ms_c["sessionId"], "sid_c");
        tokio::time::sleep(Duration::from_millis(65)).await;
        let offer_c = json!({
            "type": REMOTE_DESKTOP_MSG_OFFER,
            "requestId": "req_c_offer",
            "sessionId": "sid_c",
            "capability": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "sdp": "v=0"
        });
        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_OFFER, &offer_c, &out_tx, &auth_rx));
        let term_c = out_rx.recv().await.unwrap();
        assert_eq!(term_c["sessionId"], "sid_c");
        assert_eq!(term_c["detail"], "initial_negotiation_budget_exceeded");

        // Wait past offer_timeout (120ms) so watchdog escalates the wedged STOP to gen 2 cleanup.
        wait_for_worker_handle_cleared(&bridge.inner, true, "wedged STOP gen 2 recycle").await;
        assert!(
            out_rx.try_recv().is_err(),
            "watchdog backstop on wedged STOP must not double-emit terminal"
        );
        assert!(bridge.inner.worker_handle.lock().await.is_none(), "wedged gen 2 must be recycled");

        // Gen 3 starts cleanly afterward.
        bridge
            .set_initial_negotiation_budget_for_test(Duration::from_secs(5))
            .await;
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_gen3_ok"),
            &out_tx,
            &auth_rx,
        ));
        let ms_3 = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ms_3["sessionId"], "sid_gen3_ok");
        assert_eq!(ms_3["type"], REMOTE_DESKTOP_MSG_MODE_STATE);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn bridge_expired_offer_before_late_mode_state_and_queued_commands_reaps_wedged_worker_once() {
        struct LateModeLauncher {
            spawn_num: AtomicUsize,
            stop_sids: Arc<StdMutex<Vec<String>>>,
            event_tx_slot: Arc<StdMutex<Option<mpsc::UnboundedSender<WorkerEvent>>>>,
            suppress_prepare_mode_state: Arc<StdMutex<HashSet<String>>>,
            suppress_stop_reply_for: Arc<StdMutex<HashSet<String>>>,
        }

        impl WorkerLauncher for LateModeLauncher {
            fn start_worker(
                &self,
                connection_generation: u64,
                event_tx: mpsc::UnboundedSender<WorkerEvent>,
            ) -> crate::remote_desktop::ipc::BoxFuture<
                '_,
                Result<(WorkerSessionHandle, Option<String>), String>,
            > {
                self.spawn_num.fetch_add(1, Ordering::AcqRel);
                *self.event_tx_slot.lock().unwrap() = Some(event_tx.clone());
                let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
                let closed = Arc::new(StdMutex::new(false));
                let closed_clone = Arc::clone(&closed);
                let (closed_tx, closed_rx) = watch::channel(false);
                let (exit_tx, exit_rx) = watch::channel(false);
                let stop_sids = Arc::clone(&self.stop_sids);
                let suppress_ms = Arc::clone(&self.suppress_prepare_mode_state);
                let suppress_stop = Arc::clone(&self.suppress_stop_reply_for);
                tokio::spawn(async move {
                    while let Some(cmd) = rx.recv().await {
                        let t = cmd["type"].as_str().unwrap_or("");
                        let sid = cmd["sessionId"].as_str().unwrap_or("").to_string();
                        if t == REMOTE_DESKTOP_MSG_PREPARE {
                            if !suppress_ms.lock().unwrap().contains(&sid) {
                                let msg = json!({
                                    "type": REMOTE_DESKTOP_MSG_MODE_STATE,
                                    "requestId": cmd["requestId"],
                                    "sessionId": sid,
                                    "capability": cmd["capability"],
                                    "mode": cmd["mode"],
                                    "inputEpoch": cmd["inputEpoch"],
                                    "reason": "initial"
                                });
                                let _ = event_tx.send(WorkerEvent::Line(msg.to_string()));
                            }
                        } else if t == REMOTE_DESKTOP_MSG_OFFER {
                            let msg = json!({
                                "type": REMOTE_DESKTOP_MSG_ANSWER,
                                "requestId": cmd["requestId"],
                                "sessionId": sid,
                                "capability": cmd["capability"],
                                "sdp": "v=0"
                            });
                            let _ = event_tx.send(WorkerEvent::Line(msg.to_string()));
                        } else if t == REMOTE_DESKTOP_MSG_STOP {
                            stop_sids.lock().unwrap().push(sid.clone());
                            if !suppress_stop.lock().unwrap().contains(&sid) {
                                let msg = json!({
                                    "type": REMOTE_DESKTOP_MSG_TERMINAL,
                                    "requestId": cmd["requestId"],
                                    "sessionId": sid,
                                    "capability": cmd["capability"],
                                    "reason": "stopped_by_controller"
                                });
                                let _ = event_tx.send(WorkerEvent::Line(msg.to_string()));
                            }
                        }
                    }
                    *closed_clone.lock().unwrap() = true;
                    let _ = closed_tx.send(true);
                    let _ = exit_tx.send(true);
                });
                Box::pin(async move {
                    Ok((
                        WorkerSessionHandle::from_raw_with_close_for_test(
                            tx,
                            connection_generation,
                            None,
                            closed,
                            closed_rx,
                            Some(exit_rx),
                        ),
                        None,
                    ))
                })
            }

            fn runtime_capabilities(&self) -> Vec<String> {
                vec!["remote.desktop.session.v3".into()]
            }
        }

        let dir = std::env::temp_dir().join(format!("rd_br_rev_stop_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let stop_sids = Arc::new(StdMutex::new(Vec::new()));
        let event_tx_slot = Arc::new(StdMutex::new(None));
        let suppress_ms = Arc::new(StdMutex::new(HashSet::from(["sid_rev_wedged".to_string()])));
        let suppress_stop = Arc::new(StdMutex::new(HashSet::from(["sid_rev_wedged".to_string()])));
        let launcher = Arc::new(LateModeLauncher {
            spawn_num: AtomicUsize::new(0),
            stop_sids: Arc::clone(&stop_sids),
            event_tx_slot: Arc::clone(&event_tx_slot),
            suppress_prepare_mode_state: Arc::clone(&suppress_ms),
            suppress_stop_reply_for: Arc::clone(&suppress_stop),
        });
        let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
            true,
            true,
            Arc::clone(&launcher) as Arc<dyn WorkerLauncher>,
            Duration::from_millis(500),
            Duration::from_millis(120),
            Duration::from_secs(60),
        );
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        let make_prepare = |sid: &str| {
            json!({
                "type": REMOTE_DESKTOP_MSG_PREPARE,
                "requestId": format!("req_{sid}"),
                "sessionId": sid,
                "capability": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "expiresAt": 9_999_999_999_000_u64,
                "leaseExpiresAt": 9_999_999_999_000_u64,
                "daemonGeneration": 1,
                "mode": "control",
                "inputEpoch": 1,
                "iceServers": []
            })
        };

        // PREPARE `sid_rev_wedged` without emitting MODE_STATE yet, then expire initial budget
        // before sending initial OFFER (stage is still Preparing when OFFER expires).
        bridge
            .set_initial_negotiation_budget_for_test(Duration::from_millis(50))
            .await;
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_rev_wedged"),
            &out_tx,
            &auth_rx,
        ));
        for _ in 0..40 {
            if bridge.inner.worker_handle.lock().await.is_some()
                && bridge.inner.core.lock().await.active_session_ids().contains("sid_rev_wedged")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(out_rx.try_recv().is_err());

        tokio::time::sleep(Duration::from_millis(65)).await;
        let offer = json!({
            "type": REMOTE_DESKTOP_MSG_OFFER,
            "requestId": "req_rev_offer",
            "sessionId": "sid_rev_wedged",
            "capability": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "sdp": "v=0"
        });
        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_OFFER, &offer, &out_tx, &auth_rx));

        let term = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(term["type"], REMOTE_DESKTOP_MSG_TERMINAL);
        assert_eq!(term["sessionId"], "sid_rev_wedged");
        assert_eq!(term["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
        assert_eq!(term["detail"], "initial_negotiation_budget_exceeded");
        assert!(stop_sids.lock().unwrap().iter().any(|s| s == "sid_rev_wedged"));

        // Deliver late MODE_STATE + late ANSWER from gen 1 worker while STOP is pending ack,
        // plus queued ICE and LEASE commands for the same session.
        let ev_tx = event_tx_slot.lock().unwrap().clone().unwrap();
        let late_ms = json!({
            "type": REMOTE_DESKTOP_MSG_MODE_STATE,
            "requestId": "req_sid_rev_wedged",
            "sessionId": "sid_rev_wedged",
            "capability": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "mode": "control",
            "inputEpoch": 1,
            "reason": "initial"
        });
        let late_ans = json!({
            "type": REMOTE_DESKTOP_MSG_ANSWER,
            "requestId": "req_rev_offer",
            "sessionId": "sid_rev_wedged",
            "capability": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "sdp": "v=0"
        });
        let _ = ev_tx.send(WorkerEvent::Line(late_ms.to_string()));
        let _ = ev_tx.send(WorkerEvent::Line(late_ans.to_string()));

        let queued_ice = json!({
            "type": crate::remote_desktop::REMOTE_DESKTOP_MSG_ICE,
            "requestId": "req_rev_ice",
            "sessionId": "sid_rev_wedged",
            "capability": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "candidate": "candidate:1",
            "mid": "0"
        });
        let queued_lease = json!({
            "type": crate::remote_desktop::REMOTE_DESKTOP_MSG_LEASE,
            "requestId": "req_rev_lease",
            "sessionId": "sid_rev_wedged",
            "capability": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "leaseExpiresAt": 9_999_999_999_000_u64,
            "daemonGeneration": 1,
            "mode": "control",
            "inputEpoch": 1
        });
        assert!(bridge.dispatch_command(
            crate::remote_desktop::REMOTE_DESKTOP_MSG_ICE,
            &queued_ice,
            &out_tx,
            &auth_rx,
        ));
        assert!(bridge.dispatch_command(
            crate::remote_desktop::REMOTE_DESKTOP_MSG_LEASE,
            &queued_lease,
            &out_tx,
            &auth_rx,
        ));

        // Wait past stop_ack_timeout (120ms) while worker intentionally ignores STOP.
        wait_for_worker_handle_cleared(&bridge.inner, true, "wedged STOP after late MODE_STATE/ANSWER").await;

        assert!(
            bridge.inner.worker_handle.lock().await.is_none(),
            "wedged STOP must still trigger generation cleanup even after late MODE_STATE/ANSWER"
        );
        assert!(
            bridge.inner.fence.lock().unwrap().is_completely_idle(),
            "fence must be completely idle after wedged generation cleanup"
        );
        assert!(
            out_rx.try_recv().is_err(),
            "late MODE_STATE/ANSWER, queued ICE/LEASE, and watchdog expiry must emit zero extra upstream frames"
        );

        // Even a trailing ICE dispatched after generation cleanup must NOT emit a duplicate terminal.
        assert!(bridge.dispatch_command(
            crate::remote_desktop::REMOTE_DESKTOP_MSG_ICE,
            &queued_ice,
            &out_tx,
            &auth_rx,
        ));
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            out_rx.try_recv().is_err(),
            "trailing ICE after cleanup must not emit duplicate terminal"
        );

        // Fresh gen 2 session starts cleanly afterward.
        bridge
            .set_initial_negotiation_budget_for_test(Duration::from_secs(5))
            .await;
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &make_prepare("sid_gen2_ok"),
            &out_tx,
            &auth_rx,
        ));
        let ms_ok = tokio::time::timeout(Duration::from_secs(1), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ms_ok["sessionId"], "sid_gen2_ok");
        assert_eq!(ms_ok["type"], REMOTE_DESKTOP_MSG_MODE_STATE);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "windows")]
    #[ignore = "requires live Windows Session 1 desktop, pinned SDK live_webrtc_peer.exe, compiled worker exe, and signed OCU exe"]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn windows_live_bridge_webrtc_media_and_ocu_dual_log_roundtrip() {
        use std::process::{Command as StdCommand, Stdio as StdStdio};
        use std::time::{SystemTime, UNIX_EPOCH};
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader as TokioBufReader};

        let worker_exe = PathBuf::from(
            std::env::var("IMCODES_WIN_LIVE_WORKER_EXE")
                .expect("IMCODES_WIN_LIVE_WORKER_EXE must be set"),
        );
        let peer_exe = PathBuf::from(
            std::env::var("IMCODES_WIN_LIVE_PEER_EXE")
                .expect("IMCODES_WIN_LIVE_PEER_EXE must be set"),
        );
        assert!(worker_exe.is_file(), "missing worker exe: {}", worker_exe.display());
        assert!(peer_exe.is_file(), "missing peer exe: {}", peer_exe.display());
        let ocu_exe = std::env::var("IMCODES_COMPUTER_USE_EXE")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(crate::computer_use::WINDOWS_DEFAULT_OCU_DIR)
                    .join("open-computer-use.exe")
            });
        assert!(ocu_exe.is_file(), "missing signed OCU exe: {}", ocu_exe.display());

        struct CleanupGuard {
            dir: PathBuf,
            peer_pid: Option<u32>,
        }
        impl Drop for CleanupGuard {
            fn drop(&mut self) {
                if let Some(pid) = self.peer_pid {
                    let _ = StdCommand::new("taskkill")
                        .args(["/PID", &pid.to_string(), "/T", "/F"])
                        .output();
                }
                let _ = fs::remove_dir_all(&self.dir);
            }
        }

        let dir = std::env::temp_dir().join(format!("imcodes_live_e2e_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let mut guard = CleanupGuard {
            dir: dir.clone(),
            peer_pid: None,
        };

        let cred = Arc::new(Mutex::new(test_cred()));
        let worker_exe_for_verify = worker_exe.clone();
        let launcher = Arc::new(PlatformWorkerLauncher::new(
            dir.clone(),
            Arc::new(move || Ok(worker_exe_for_verify.clone())),
            Arc::new(|| {
                vec![
                    crate::remote_desktop::REMOTE_DESKTOP_SESSION_CAPABILITY.to_string(),
                    crate::remote_desktop::REMOTE_DESKTOP_PLATFORM_WIN.to_string(),
                    crate::remote_desktop::REMOTE_DESKTOP_CAPABILITY.to_string(),
                    crate::remote_desktop::REMOTE_DESKTOP_ENCODER_H264.to_string(),
                    crate::remote_desktop::REMOTE_DESKTOP_ADAPTER_INPUT.to_string(),
                ]
            }),
        ));

        let bridge = Arc::new(EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            Arc::clone(&cred),
            true,
            true,
            launcher,
            Duration::from_millis(crate::remote_desktop::ipc::DEFAULT_PREPARE_READY_TIMEOUT_MS),
            Duration::from_millis(crate::remote_desktop::ipc::DEFAULT_OFFER_ANSWER_TIMEOUT_MS),
            Duration::from_secs(10),
        ));
        let cu_mgr = Arc::new(
            crate::computer_use::ComputerUseManager::with_provisioning(
                dir.clone(),
                Arc::clone(&cred),
            )
            .with_remote_desktop_bridge(bridge.clone()),
        );

        let (rd_out_tx, mut rd_out_rx) = mpsc::unbounded_channel::<Value>();
        let (_rd_auth_tx, rd_auth_rx) = watch::channel(true);
        bridge.on_authenticated(rd_out_tx.clone(), rd_auth_rx.clone());

        let mut peer_child = tokio::process::Command::new(&peer_exe)
            .stdin(StdStdio::piped())
            .stdout(StdStdio::piped())
            .stderr(StdStdio::piped())
            .spawn()
            .expect("spawn live_webrtc_peer.exe");
        guard.peer_pid = peer_child.id();
        let mut peer_stdin = peer_child.stdin.take().unwrap();
        let mut peer_stdout = TokioBufReader::new(peer_child.stdout.take().unwrap()).lines();
        let peer_stderr = peer_child.stderr.take().unwrap();
        tokio::spawn(async move {
            let mut err_lines = TokioBufReader::new(peer_stderr).lines();
            while let Ok(Some(_)) = err_lines.next_line().await {}
        });

        let (peer_msg_tx, mut peer_msg_rx) = mpsc::unbounded_channel::<Value>();
        tokio::spawn(async move {
            while let Ok(Some(line)) = peer_stdout.next_line().await {
                if let Ok(v) = serde_json::from_str::<Value>(&line) {
                    let _ = peer_msg_tx.send(v);
                }
            }
        });

        let first_peer_msg = tokio::time::timeout(Duration::from_secs(15), peer_msg_rx.recv())
            .await
            .expect("timed out waiting for peer offer")
            .expect("peer exited before offer");
        assert_eq!(first_peer_msg["type"], "offer");
        let offer_sdp = first_peer_msg["sdp"]
            .as_str()
            .expect("peer offer sdp string")
            .to_string();

        let req_id = "req_live_prepare_0001";
        let sid = "sess_live_win_e2e_01";
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        let prepare = json!({
            "type": REMOTE_DESKTOP_MSG_PREPARE,
            "requestId": req_id,
            "sessionId": sid,
            "capability": sample_cap(),
            "expiresAt": now_ms + 300_000,
            "leaseExpiresAt": now_ms + 60_000,
            "daemonGeneration": 1,
            "mode": "control",
            "inputEpoch": 1,
            "iceServers": [{"urls": ["stun:127.0.0.1:3478"]}]
        });
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &prepare,
            &rd_out_tx,
            &rd_auth_rx,
        ));

        let mut offer_sent = false;
        let mut peer_connected = false;
        let mut last_peer_stats: Option<Value> = None;
        let mut bytes_before_ocu = 0u64;
        let mut frames_before_ocu = 0u64;
        let mut traffic_msgs_seen = 0u64;
        let connect_deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        let mut poll_tick = tokio::time::interval(Duration::from_millis(250));

        while tokio::time::Instant::now() < connect_deadline {
            tokio::select! {
                Some(msg) = rd_out_rx.recv() => {
                    let t = msg["type"].as_str().unwrap_or("");
                    if t == REMOTE_DESKTOP_MSG_TERMINAL {
                        let rd_dump = fs::read_to_string(
                            crate::remote_desktop::windows_session::worker_log_path(&dir),
                        ).unwrap_or_default();
                        panic!("unexpected terminal during connect: {msg}\n--- RD_LOG ---\n{rd_dump}");
                    }
                    if t == crate::remote_desktop::REMOTE_DESKTOP_MSG_MODE_STATE && !offer_sent {
                        offer_sent = true;
                        let offer = json!({
                            "type": REMOTE_DESKTOP_MSG_OFFER,
                            "requestId": req_id,
                            "sessionId": sid,
                            "capability": sample_cap(),
                            "sdp": offer_sdp
                        });
                        assert!(bridge.dispatch_command(
                            REMOTE_DESKTOP_MSG_OFFER,
                            &offer,
                            &rd_out_tx,
                            &rd_auth_rx,
                        ));
                    } else if t == REMOTE_DESKTOP_MSG_ANSWER {
                        let line = serde_json::to_string(&json!({
                            "type": "answer",
                            "sdp": msg["sdp"]
                        })).unwrap() + "\n";
                        peer_stdin.write_all(line.as_bytes()).await.unwrap();
                        peer_stdin.flush().await.unwrap();
                    } else if t == crate::remote_desktop::REMOTE_DESKTOP_MSG_ICE {
                        let line = serde_json::to_string(&json!({
                            "type": "ice",
                            "mid": msg["mid"],
                            "candidate": msg["candidate"]
                        })).unwrap() + "\n";
                        peer_stdin.write_all(line.as_bytes()).await.unwrap();
                        peer_stdin.flush().await.unwrap();
                    } else if t == crate::remote_desktop::REMOTE_DESKTOP_TRAFFIC_WORKER_MSG {
                        traffic_msgs_seen += 1;
                    }
                }
                Some(pmsg) = peer_msg_rx.recv() => {
                    match pmsg["type"].as_str().unwrap_or("") {
                        "ice" => {
                            let ice_cmd = json!({
                                "type": crate::remote_desktop::REMOTE_DESKTOP_MSG_ICE,
                                "requestId": req_id,
                                "sessionId": sid,
                                "capability": sample_cap(),
                                "mid": pmsg["mid"],
                                "candidate": pmsg["candidate"]
                            });
                            assert!(bridge.dispatch_command(
                                crate::remote_desktop::REMOTE_DESKTOP_MSG_ICE,
                                &ice_cmd,
                                &rd_out_tx,
                                &rd_auth_rx,
                            ));
                        }
                        "stats" => {
                            last_peer_stats = Some(pmsg.clone());
                            let ps = pmsg["peerState"].as_str().unwrap_or("");
                            let is = pmsg["iceState"].as_str().unwrap_or("");
                            let ch = pmsg["openChannels"].as_u64().unwrap_or(0);
                            let br = pmsg["bytesReceived"].as_u64().unwrap_or(0);
                            let fr = pmsg["framesReceived"].as_u64().unwrap_or(0);
                            let sf = pmsg["sinkFrames"].as_u64().unwrap_or(0);
                            if ps == "connected"
                                && matches!(is, "connected" | "completed")
                                && ch >= 3
                                && br > 0
                                && (fr > 0 || sf > 0)
                            {
                                peer_connected = true;
                                bytes_before_ocu = br;
                                frames_before_ocu = fr.max(sf);
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                _ = poll_tick.tick() => {
                    peer_stdin.write_all(b"{\"type\":\"poll_stats\"}\n").await.unwrap();
                    peer_stdin.flush().await.unwrap();
                }
            }
        }
        if !peer_connected {
            let rd_dump = fs::read_to_string(
                crate::remote_desktop::windows_session::worker_log_path(&dir),
            )
            .unwrap_or_default();
            panic!(
                "live WebRTC peer failed to reach connected media+channels state; last_peer_stats={last_peer_stats:?}\n--- RD_LOG ---\n{rd_dump}"
            );
        }

        // Execute real production OCU calls while remote desktop WebRTC session is live.
        let (cu_out_tx, mut cu_out_rx) = mpsc::unbounded_channel::<Value>();
        let (_cu_auth_tx, cu_auth_rx) = watch::channel(true);
        let owner = json!({
            "sessionName": "deck_win_live_e2e",
            "sessionInstanceId": "inst_live_e2e",
            "runtimeEpoch": "ep_live_e2e"
        });
        cu_mgr
            .dispatch(
                json!({
                    "type": "computer.use",
                    "correlationId": "cid_live_apps",
                    "resourceOwner": owner,
                    "tool": "list_apps",
                    "arguments": {},
                    "timeoutMs": 15000
                }),
                cu_out_tx.clone(),
                cu_auth_rx.clone(),
            )
            .await;
        let list_res = tokio::time::timeout(Duration::from_secs(20), cu_out_rx.recv())
            .await
            .expect("OCU list_apps timeout")
            .expect("OCU channel closed");
        assert_eq!(
            list_res["ok"],
            Value::Bool(true),
            "OCU tool list_apps failed: {list_res}"
        );
        let first_app = list_res
            .get("content")
            .and_then(|c| c.as_array())
            .and_then(|items| {
                items.iter().find_map(|item| {
                    item.get("text")
                        .and_then(|v| v.as_str())
                        .and_then(|txt| {
                            txt.lines()
                                .map(str::trim)
                                .find(|l| l.contains(" -- "))
                                .and_then(|l| l.split(" -- ").next())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(ToString::to_string)
                        })
                })
            })
            .expect("list_apps returned no controllable app");

        cu_mgr
            .dispatch(
                json!({
                    "type": "computer.use",
                    "correlationId": "cid_live_state",
                    "resourceOwner": owner,
                    "tool": "get_app_state",
                    "arguments": {
                        "app": first_app,
                        "includeImage": true,
                        "maxNodes": 50
                    },
                    "timeoutMs": 15000
                }),
                cu_out_tx.clone(),
                cu_auth_rx.clone(),
            )
            .await;
        let state_res = tokio::time::timeout(Duration::from_secs(20), cu_out_rx.recv())
            .await
            .expect("OCU get_app_state timeout")
            .expect("OCU channel closed");
        assert_eq!(
            state_res["ok"],
            Value::Bool(true),
            "OCU tool get_app_state failed: {state_res}"
        );
        let has_content = state_res
            .get("content")
            .and_then(|c| c.as_array())
            .is_some_and(|items| {
                items.iter().any(|item| {
                    matches!(
                        item.get("type").and_then(|v| v.as_str()),
                        Some("text" | "image")
                    )
                })
            });
        assert!(has_content, "get_app_state result missing content: {state_res}");

        // Verify media remains live and advances AFTER OCU activity.
        let mut bytes_after_ocu = bytes_before_ocu;
        let mut frames_after_ocu = frames_before_ocu;
        let mut post_ocu_connected = false;
        let post_deadline = tokio::time::Instant::now() + Duration::from_secs(6);
        while tokio::time::Instant::now() < post_deadline {
            tokio::select! {
                Some(msg) = rd_out_rx.recv() => {
                    let t = msg["type"].as_str().unwrap_or("");
                    assert_ne!(t, REMOTE_DESKTOP_MSG_TERMINAL, "unexpected disconnect during/after OCU: {msg}");
                    if t == crate::remote_desktop::REMOTE_DESKTOP_TRAFFIC_WORKER_MSG {
                        traffic_msgs_seen += 1;
                    }
                }
                Some(pmsg) = peer_msg_rx.recv() => {
                    if pmsg["type"] == "stats" {
                        let ps = pmsg["peerState"].as_str().unwrap_or("");
                        let is = pmsg["iceState"].as_str().unwrap_or("");
                        let br = pmsg["bytesReceived"].as_u64().unwrap_or(0);
                        let fr = pmsg["framesReceived"].as_u64().unwrap_or(0);
                        let sf = pmsg["sinkFrames"].as_u64().unwrap_or(0);
                        if ps == "connected" && matches!(is, "connected" | "completed") {
                            post_ocu_connected = true;
                            bytes_after_ocu = br;
                            frames_after_ocu = fr.max(sf);
                            if bytes_after_ocu > bytes_before_ocu {
                                break;
                            }
                        }
                    }
                }
                _ = poll_tick.tick() => {
                    peer_stdin.write_all(b"{\"type\":\"poll_stats\"}\n").await.unwrap();
                    peer_stdin.flush().await.unwrap();
                }
            }
        }
        assert!(post_ocu_connected, "WebRTC peer lost connection during/after OCU");
        assert!(
            bytes_after_ocu > bytes_before_ocu,
            "expected RTP bytesReceived to advance after OCU: before={bytes_before_ocu}, after={bytes_after_ocu}"
        );

        // Clean OCU teardown + clean controller STOP teardown.
        cu_mgr.cancel_all().await;
        let stop = json!({
            "type": REMOTE_DESKTOP_MSG_STOP,
            "requestId": req_id,
            "sessionId": sid,
            "capability": sample_cap()
        });
        assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_STOP, &stop, &rd_out_tx, &rd_auth_rx));
        let term = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let msg = rd_out_rx.recv().await.expect("rd_out_rx closed before terminal");
                if msg["type"] == REMOTE_DESKTOP_MSG_TERMINAL {
                    return msg;
                }
            }
        })
        .await
        .expect("timed out waiting for STOP terminal");
        assert_eq!(term["reason"], "stopped_by_controller");
        bridge.shutdown().await;

        // Wait briefly for worker process_exit log line to flush.
        let worker_log_path = crate::remote_desktop::windows_session::worker_log_path(&dir);
        let wait_exit_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < wait_exit_deadline {
            if fs::read_to_string(&worker_log_path)
                .map(|s| s.contains("\"event\":\"process_exit\""))
                .unwrap_or(false)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        let _ = peer_stdin.write_all(b"{\"type\":\"close\"}\n").await;
        let _ = peer_stdin.flush().await;
        let _ = tokio::time::timeout(Duration::from_secs(3), peer_child.wait()).await;
        if let Some(pid) = guard.peer_pid.take() {
            let _ = StdCommand::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .output();
        }

        // Validate BOTH production diagnostic logs + absence of leaked secrets/payloads.
        let rd_log = fs::read_to_string(&worker_log_path).expect("remote-desktop-worker.log missing");
        let ocu_log_path = crate::remote_desktop::computer_use_log_path(&dir);
        let ocu_log = fs::read_to_string(&ocu_log_path).expect("computer-use.log missing");

        for (label, raw) in [("remote-desktop-worker.log", &rd_log), ("computer-use.log", &ocu_log)] {
            assert!(!raw.is_empty(), "{label} must be non-empty");
            assert!(!raw.contains(sample_cap()), "{label} leaked capability token");
            assert!(!raw.contains("a=ice-pwd"), "{label} leaked SDP secret");
            assert!(!raw.contains("a=fingerprint"), "{label} leaked SDP fingerprint");
            assert!(!raw.contains("imageBase64"), "{label} leaked OCU image field");
            assert!(!raw.contains("/9j/"), "{label} leaked JPEG base64 payload");
            assert!(!raw.contains("iVBOR"), "{label} leaked PNG base64 payload");
            for line in raw.lines() {
                let parsed: Value = serde_json::from_str(line)
                    .unwrap_or_else(|e| panic!("{label} invalid JSON line ({e}): {line}"));
                assert!(parsed.get("timestampMs").is_some(), "{label} line missing timestampMs: {line}");
                assert!(parsed.get("event").is_some(), "{label} line missing event: {line}");
            }
        }

        assert!(rd_log.contains("\"event\":\"spawn_verified\""));
        assert!(rd_log.contains("\"event\":\"handshake_ready\""));
        assert!(rd_log.contains("\"event\":\"prepare_sent\""));
        assert!(rd_log.contains("\"workerEvent\":\"peer_connection_state\"") && rd_log.contains("\"peerState\":\"connected\""));
        assert!(rd_log.contains("\"workerEvent\":\"ice_connection_state\"") && rd_log.contains("\"iceState\":\"connected\""));
        assert!(rd_log.contains("\"workerEvent\":\"session_terminal\"") && rd_log.contains("\"subReason\":\"stopped_by_controller\""));
        assert!(rd_log.contains("\"event\":\"terminal\"") && rd_log.contains("\"terminalReason\":\"stopped_by_controller\""));
        assert!(rd_log.contains("\"event\":\"process_exit\""));

        assert!(ocu_log.contains("\"event\":\"tool_start\"") && ocu_log.contains("\"tool\":\"list_apps\""));
        assert!(ocu_log.contains("\"event\":\"tool_start\"") && ocu_log.contains("\"tool\":\"get_app_state\""));
        assert!(ocu_log.contains("\"event\":\"ocu_helper_spawn_start\""));
        assert!(ocu_log.contains("\"event\":\"ocu_helper_initialized\""));
        assert!(ocu_log.contains("\"event\":\"tool_end\"") && ocu_log.contains("\"ok\":true"));
        assert!(ocu_log.contains("\"event\":\"ocu_helper_close_requested\""));
        assert!(ocu_log.contains("\"event\":\"ocu_helper_exit\""));

        eprintln!(
            "LIVE_WINDOWS_E2E_OK bytes_before_ocu={bytes_before_ocu} bytes_after_ocu={bytes_after_ocu} frames_before_ocu={frames_before_ocu} frames_after_ocu={frames_after_ocu} traffic_msgs={traffic_msgs_seen} rd_lines={} ocu_lines={}",
            rd_log.lines().count(),
            ocu_log.lines().count()
        );
        eprintln!("--- RD_LOG ---\n{rd_log}--- OCU_LOG ---\n{ocu_log}");
    }

    async fn wait_for_worker_handle_cleared_with_timeout(
        inner: &BridgeInner,
        require_fence_idle: bool,
        context: &str,
        timeout: Duration,
    ) {
        let deadline = tokio::time::Instant::now() + timeout;
        let waited = tokio::time::timeout_at(deadline, async {
            loop {
                let worker_none = inner.worker_handle.lock().await.is_none();
                let fence_idle = !require_fence_idle
                    || inner.fence.lock().unwrap().is_completely_idle();
                if worker_none && fence_idle && tokio::time::Instant::now() <= deadline {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        if waited.is_err() {
            panic!("timed out waiting for worker cleanup ({context}) within {timeout:?}");
        }
    }

    async fn wait_for_worker_handle_cleared(
        inner: &BridgeInner,
        require_fence_idle: bool,
        context: &str,
    ) {
        wait_for_worker_handle_cleared_with_timeout(
            inner,
            require_fence_idle,
            context,
            Duration::from_secs(2),
        )
        .await;
    }

    #[tokio::test]
    #[should_panic(expected = "timed out waiting for worker cleanup (counterexample_pending_cleanup)")]
    async fn wait_for_worker_handle_cleared_panics_at_deadline_when_fence_still_pending() {
        let dir = std::env::temp_dir().join(format!("imcodes_rd_wait_timeout_{}", Uuid::new_v4()));
        let bridge = EdgeRemoteDesktopBridge::new(test_cfg(&dir), Arc::new(Mutex::new(test_cred())));
        bridge.inner.fence.lock().unwrap().pending_cleanups.insert(99);
        wait_for_worker_handle_cleared_with_timeout(
            &bridge.inner,
            true,
            "counterexample_pending_cleanup",
            Duration::from_millis(60),
        )
        .await;
    }
}
