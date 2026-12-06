use crate::config::{now_epoch_ms, EdgeConfig};
use crate::enrollment::ControlledNodeCredential;
use crate::extension::RemoteDesktopBridge;
use crate::remote_desktop::artifact::{
    discover_installed_worker_state, install_or_refresh_platform_worker_cancellable,
    verify_worker_executable_for_launch, WorkerInstallOutcome,
};
use crate::remote_desktop::ipc::{
    make_terminal_message, protocol_error_terminal, PlatformWorkerLauncher,
    RemoteDesktopWorkerCore, WorkerEvent, WorkerLauncher, WorkerSessionHandle,
    DEFAULT_DISCONNECT_GRACE_MS, DEFAULT_OFFER_ANSWER_TIMEOUT_MS, DEFAULT_PREPARE_READY_TIMEOUT_MS,
};
use crate::remote_desktop::{
    is_remote_desktop_feature_enabled, validate_daemon_command,
    CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST, CONTROLLED_NODE_WORKER_REFRESH_MSG_STATUS,
    REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED,
    REMOTE_DESKTOP_INSTALL_ERROR_UNSUPPORTED_PLATFORM, REMOTE_DESKTOP_INSTALL_MSG_REQUEST,
    REMOTE_DESKTOP_INSTALL_MSG_STATE, REMOTE_DESKTOP_INSTALL_STATE_DOWNLOADING,
    REMOTE_DESKTOP_INSTALL_STATE_FAILED, REMOTE_DESKTOP_INSTALL_STATE_INSTALLED,
    REMOTE_DESKTOP_MSG_CANCEL, REMOTE_DESKTOP_MSG_PREPARE, REMOTE_DESKTOP_MSG_STOP,
    REMOTE_DESKTOP_MSG_TERMINAL, REMOTE_DESKTOP_PERMISSION_MSG_REQUEST,
    REMOTE_DESKTOP_TERMINAL_AUTHORITY_REVOKED,
    REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE, REMOTE_DESKTOP_TERMINAL_DAEMON_REPLACED,
    REMOTE_DESKTOP_TERMINAL_WORKER_FAILED, WORKER_REFRESH_PHASE_DEFERRED,
    WORKER_REFRESH_PHASE_FAILED, WORKER_REFRESH_PHASE_STARTED, WORKER_REFRESH_PHASE_SUCCEEDED,
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use tokio::sync::{mpsc, watch, Mutex};
use tokio::time::{Duration, Instant};
use uuid::Uuid;

struct QueuedSessionItem {
    cmd: Value,
    has_prepare_reservation: bool,
    origin_epoch: u64,
    origin_auth_rx: watch::Receiver<bool>,
    origin_out_tx: mpsc::UnboundedSender<Value>,
}

#[derive(Default)]
struct FenceState {
    prepare_counts: HashMap<String, usize>,
    active_sessions: HashSet<String>,
    pending_cleanups: HashSet<u64>,
    revoking_cleanup: bool,
    sidecar_commit_active: bool,
    node_upgrade_commit_active: bool,
}

impl FenceState {
    fn is_upgrade_blocked(&self) -> bool {
        !self.prepare_counts.is_empty()
            || !self.active_sessions.is_empty()
            || !self.pending_cleanups.is_empty()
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
    installed_version: Mutex<Option<String>>,
    installable: StdMutex<bool>,
    has_runnable_worker: AtomicBool,
    launcher: Arc<dyn WorkerLauncher>,
    has_platform_launcher: bool,
    core: Mutex<RemoteDesktopWorkerCore>,
    worker_handle: Mutex<Option<WorkerSessionHandle>>,
    worker_nonce: Mutex<Option<String>>,
    start_lock: Mutex<()>,
    conn_gen_seq: AtomicU64,
    auth_epoch: AtomicU64,
    shutting_down: AtomicBool,
    fence: StdMutex<FenceState>,
    install_in_flight: AtomicBool,
    session_queues: StdMutex<HashMap<String, mpsc::UnboundedSender<QueuedSessionItem>>>,
    outbound: StdMutex<Option<OutboundBinding>>,
    cap_version_tx: watch::Sender<u64>,
    cap_version_rx: watch::Receiver<u64>,
    fence_clear_tx: watch::Sender<u64>,
    fence_clear_rx: watch::Receiver<u64>,
}

impl EdgeRemoteDesktopBridge {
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

        Self::with_components(
            cfg,
            cred,
            feature_enabled,
            override_exe,
            state.capabilities,
            state.installed_version,
            state.installable,
            has_worker,
            platform_launcher,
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
        Self::with_components(
            cfg,
            cred,
            feature_enabled,
            None,
            initial_caps,
            None,
            false,
            has_runnable_worker,
            launcher,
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
        installable: bool,
        has_runnable_worker: bool,
        launcher: Arc<dyn WorkerLauncher>,
        has_platform_launcher: bool,
        prepare_timeout: Duration,
        offer_timeout: Duration,
        disconnect_grace: Duration,
    ) -> Self {
        let (cap_version_tx, cap_version_rx) = watch::channel(0u64);
        let (fence_clear_tx, fence_clear_rx) = watch::channel(0u64);
        let bridge = Self {
            inner: Arc::new(BridgeInner {
                cfg,
                cred,
                feature_enabled,
                override_exe,
                capabilities: StdMutex::new(initial_caps),
                installed_version: Mutex::new(installed_version),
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
                auth_epoch: AtomicU64::new(0),
                shutting_down: AtomicBool::new(false),
                fence: StdMutex::new(FenceState::default()),
                install_in_flight: AtomicBool::new(false),
                session_queues: StdMutex::new(HashMap::new()),
                outbound: StdMutex::new(None),
                cap_version_tx,
                cap_version_rx,
                fence_clear_tx,
                fence_clear_rx,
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
                let now = Instant::now();
                let (expired_watchdogs, expired_grace) = {
                    let mut core = inner.core.lock().await;
                    let w = core.collect_expired_watchdogs(now);
                    let g = core.check_disconnect_grace_expired(now);
                    (w, g)
                };
                if expired_watchdogs.is_empty() && expired_grace.is_empty() {
                    continue;
                }
                if !expired_watchdogs.is_empty() {
                    for item in &expired_watchdogs {
                        send_current_outbound(&inner, item.terminal.clone());
                    }
                    let rest = {
                        let mut core = inner.core.lock().await;
                        core.fail_all_sessions(REMOTE_DESKTOP_TERMINAL_WORKER_FAILED)
                    };
                    for t in rest {
                        send_current_outbound(&inner, t);
                    }
                    let taken = inner.worker_handle.lock().await.take();
                    if let Some(handle) = taken {
                        finalize_taken_worker_cleanup(&inner, handle).await;
                    } else {
                        clear_active_sessions_from_fence(&inner);
                    }
                    continue;
                }
                if !expired_grace.is_empty() {
                    for t in expired_grace {
                        send_current_outbound(&inner, t);
                    }
                    let taken = inner.worker_handle.lock().await.take();
                    if let Some(handle) = taken {
                        finalize_taken_worker_cleanup(&inner, handle).await;
                    } else {
                        clear_active_sessions_from_fence(&inner);
                    }
                }
            }
        });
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
        let (terminals, taken_handle) = {
            let mut core = self.inner.core.lock().await;
            let terms = core.fail_all_sessions(reason);
            let handle = self.inner.worker_handle.lock().await.take();
            (terms, handle)
        };
        self.inner.session_queues.lock().unwrap().clear();
        for t in terminals {
            send_current_outbound(&self.inner, t);
        }
        if let Some(handle) = taken_handle {
            finalize_taken_worker_cleanup(&self.inner, handle).await;
        } else {
            let mut state = self.inner.fence.lock().unwrap();
            state.active_sessions.clear();
            state.revoking_cleanup = false;
            notify_fence_if_idle(&self.inner, &state);
        }
    }

    pub async fn shutdown(&self) {
        self.inner.shutting_down.store(true, Ordering::Release);
        {
            let mut outbound = self.inner.outbound.lock().unwrap();
            self.inner.auth_epoch.fetch_add(1, Ordering::AcqRel);
            *outbound = None;
        }
        self.terminate_all_sessions(REMOTE_DESKTOP_TERMINAL_DAEMON_REPLACED)
            .await;
    }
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
    if inner.shutting_down.load(Ordering::Acquire) {
        return;
    }
    let guard = inner.outbound.lock().unwrap();
    if let Some(ref b) = *guard {
        if inner.auth_epoch.load(Ordering::Acquire) == b.epoch && *b.auth_rx.borrow() {
            let _ = b.tx.send(msg);
        }
    }
}

fn notify_fence_if_idle(inner: &BridgeInner, state: &FenceState) {
    if state.is_completely_idle() {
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

fn release_prepare_reservation(inner: &BridgeInner, session_id: &str) {
    let mut state = inner.fence.lock().unwrap();
    if let Some(cnt) = state.prepare_counts.get_mut(session_id) {
        if *cnt <= 1 {
            state.prepare_counts.remove(session_id);
        } else {
            *cnt -= 1;
        }
        notify_fence_if_idle(inner, &state);
    }
}

fn promote_prepare_to_active(inner: &BridgeInner, session_id: &str) -> bool {
    let mut state = inner.fence.lock().unwrap();
    if let Some(cnt) = state.prepare_counts.get_mut(session_id) {
        if *cnt <= 1 {
            state.prepare_counts.remove(session_id);
        } else {
            *cnt -= 1;
        }
    }
    if state.sidecar_commit_active || state.node_upgrade_commit_active {
        notify_fence_if_idle(inner, &state);
        return false;
    }
    state.active_sessions.insert(session_id.to_string());
    true
}

fn remove_active_session_from_fence(inner: &BridgeInner, session_id: &str) {
    let mut state = inner.fence.lock().unwrap();
    if state.active_sessions.remove(session_id) {
        notify_fence_if_idle(inner, &state);
    }
}

fn clear_active_sessions_from_fence(inner: &BridgeInner) {
    let mut state = inner.fence.lock().unwrap();
    let changed = !state.active_sessions.is_empty();
    state.active_sessions.clear();
    if changed {
        notify_fence_if_idle(inner, &state);
    }
}

async fn finalize_taken_worker_cleanup(
    inner: &Arc<BridgeInner>,
    mut handle: WorkerSessionHandle,
) {
    let gen_id = handle.connection_generation;
    {
        let mut state = inner.fence.lock().unwrap();
        state.pending_cleanups.insert(gen_id);
        state.active_sessions.clear();
        state.revoking_cleanup = false;
    }
    handle.close_outbound();
    if let Some(pid) = handle.worker_pid {
        terminate_pid(pid);
    }
    if handle.wait_fully_closed(Duration::from_millis(250)).await {
        let mut state = inner.fence.lock().unwrap();
        state.pending_cleanups.remove(&gen_id);
        notify_fence_if_idle(inner, &state);
    } else {
        let inner_wait = Arc::clone(inner);
        tokio::spawn(async move {
            handle.wait_fully_closed_unbounded().await;
            let mut state = inner_wait.fence.lock().unwrap();
            state.pending_cleanups.remove(&gen_id);
            notify_fence_if_idle(&inner_wait, &state);
        });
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
    if !inner.has_platform_launcher {
        return;
    }
    let state = discover_installed_worker_state(
        &inner.cfg.state_dir,
        inner.feature_enabled,
        inner.override_exe.as_deref(),
    );
    inner
        .has_runnable_worker
        .store(state.executable_path.is_some(), Ordering::Release);
    *inner.installable.lock().unwrap() = state.installable;
    let mut cur = inner.capabilities.lock().unwrap();
    if *cur != state.capabilities {
        *cur = state.capabilities;
        let next = *inner.cap_version_tx.borrow() + 1;
        let _ = inner.cap_version_tx.send(next);
    }
}

fn enqueue_session_command_sync(inner: &Arc<BridgeInner>, sid: String, item: QueuedSessionItem) {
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
    map.insert(sid, tx);
    drop(map);
    let inner_loop = Arc::clone(inner);
    tokio::spawn(async move {
        while let Some(it) = rx.recv().await {
            process_session_command(&inner_loop, it).await;
        }
    });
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

async fn ensure_worker_started(
    inner: &Arc<BridgeInner>,
    origin_epoch: u64,
    origin_auth_rx: &watch::Receiver<bool>,
) -> Result<(), String> {
    if !is_origin_active(inner, origin_epoch, origin_auth_rx) {
        return Err("session_revoked".to_string());
    }
    if let Some(ref handle) = *inner.worker_handle.lock().await {
        if !handle.is_closed() {
            return Ok(());
        }
    }
    let _guard = inner.start_lock.lock().await;
    if !is_origin_active(inner, origin_epoch, origin_auth_rx) {
        return Err("session_revoked".to_string());
    }
    if let Some(ref handle) = *inner.worker_handle.lock().await {
        if !handle.is_closed() {
            return Ok(());
        }
    }

    let gen_id = inner.conn_gen_seq.fetch_add(1, Ordering::AcqRel) + 1;
    let (event_tx, mut event_rx) = mpsc::unbounded_channel();
    let mut auth_rx_watch = origin_auth_rx.clone();
    let started = tokio::select! {
        _ = wait_for_origin_revoked(inner, origin_epoch, &mut auth_rx_watch) => {
            Err("session_revoked".to_string())
        }
        res = inner.launcher.start_worker(gen_id, event_tx) => res,
    };

    let (handle, nonce) = match started {
        Ok(pair) => {
            if !is_origin_active(inner, origin_epoch, origin_auth_rx) {
                if let Some(pid) = pair.0.worker_pid {
                    terminate_pid(pid);
                }
                return Err("session_revoked".to_string());
            }
            pair
        }
        Err(e) => {
            refresh_local_worker_state_inner(inner);
            return Err(e);
        }
    };

    *inner.worker_nonce.lock().await = nonce;
    *inner.worker_handle.lock().await = Some(handle);

    let inner_ev = Arc::clone(inner);
    tokio::spawn(async move {
        while let Some(ev) = event_rx.recv().await {
            match ev {
                WorkerEvent::Line(line) => {
                    let expected_nonce = inner_ev.worker_nonce.lock().await.clone();
                    let outcome = {
                        let mut core = inner_ev.core.lock().await;
                        core.push_inbound_line(&line, expected_nonce.as_deref())
                    };
                    match outcome {
                        crate::remote_desktop::ipc::WorkerInboundOutcome::Forward(msg) => {
                            let mtype = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");
                            let sid = msg
                                .get("sessionId")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            if mtype == REMOTE_DESKTOP_MSG_TERMINAL && !sid.is_empty() {
                                remove_active_session_from_fence(&inner_ev, &sid);
                            }
                            send_current_outbound(&inner_ev, msg);
                        }
                        crate::remote_desktop::ipc::WorkerInboundOutcome::Crash(_crash) => {
                            let (terminals, taken) = {
                                let mut core = inner_ev.core.lock().await;
                                let terms = core.fail_all_sessions(REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
                                let mut wh = inner_ev.worker_handle.lock().await;
                                let h = match wh.as_ref() {
                                    Some(existing) if existing.connection_generation == gen_id => wh.take(),
                                    _ => None,
                                };
                                (terms, h)
                            };
                            for t in terminals {
                                send_current_outbound(&inner_ev, t);
                            }
                            if let Some(handle) = taken {
                                finalize_taken_worker_cleanup(&inner_ev, handle).await;
                            } else {
                                clear_active_sessions_from_fence(&inner_ev);
                            }
                            break;
                        }
                        crate::remote_desktop::ipc::WorkerInboundOutcome::Ignore => {}
                    }
                }
                WorkerEvent::Disconnected(_reason) => {
                    let (should_fail, taken) = {
                        let mut wh = inner_ev.worker_handle.lock().await;
                        match wh.as_ref() {
                            Some(h) if h.connection_generation == gen_id => (true, wh.take()),
                            None => (true, None),
                            _ => (false, None),
                        }
                    };
                    if should_fail {
                        let terminals = {
                            let mut core = inner_ev.core.lock().await;
                            core.fail_all_sessions(REMOTE_DESKTOP_TERMINAL_WORKER_FAILED)
                        };
                        for t in terminals {
                            send_current_outbound(&inner_ev, t);
                        }
                        if let Some(handle) = taken {
                            finalize_taken_worker_cleanup(&inner_ev, handle).await;
                        } else {
                            clear_active_sessions_from_fence(&inner_ev);
                        }
                    }
                    break;
                }
            }
        }
    });

    Ok(())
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
        }
        return;
    }

    if msg_type == REMOTE_DESKTOP_MSG_PREPARE {
        if let Err(err) = ensure_worker_started(inner, item.origin_epoch, &item.origin_auth_rx).await {
            if item.has_prepare_reservation {
                release_prepare_reservation(inner, &sid);
            }
            if err != "session_revoked" {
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
                        Some(&err),
                    ),
                );
            }
            return;
        }
    }

    if !is_origin_active(inner, item.origin_epoch, &item.origin_auth_rx) {
        if item.has_prepare_reservation {
            release_prepare_reservation(inner, &sid);
        }
        return;
    }

    let (conn_gen, worker_pid) = {
        let guard = inner.worker_handle.lock().await;
        match guard.as_ref() {
            Some(h) if !h.is_closed() => (h.connection_generation, h.worker_pid),
            _ => {
                if item.has_prepare_reservation {
                    release_prepare_reservation(inner, &sid);
                }
                if !is_teardown {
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
            }
        }
    };

    let rewritten = {
        let mut core = inner.core.lock().await;
        core.track_command(&cmd, conn_gen, worker_pid, Instant::now())
    };

    let outbound_cmd = match rewritten {
        Ok(c) => c,
        Err(reason) => {
            if item.has_prepare_reservation {
                release_prepare_reservation(inner, &sid);
            }
            if !is_teardown {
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
                        Some(reason),
                    ),
                );
            }
            return;
        }
    };

    let send_res = {
        let guard = inner.worker_handle.lock().await;
        match guard.as_ref() {
            Some(h) => h.send(outbound_cmd),
            None => Err("worker_not_connected".to_string()),
        }
    };

    match send_res {
        Ok(()) => {
            if item.has_prepare_reservation && !promote_prepare_to_active(inner, &sid) {
                // Sidecar/node commit unexpectedly active while promoting prepare.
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
            // Note: on STOP/CANCEL (`is_teardown`), deliberately keep `sid` in `active_sessions`
            // until the worker confirms cleanup via `REMOTE_DESKTOP_MSG_TERMINAL` or closes/exits.
        }
        Err(err) => {
            if item.has_prepare_reservation {
                release_prepare_reservation(inner, &sid);
            }
            let taken = {
                let mut wh = inner.worker_handle.lock().await;
                match wh.as_ref() {
                    Some(h) if h.connection_generation == conn_gen => wh.take(),
                    _ => None,
                }
            };
            let terminals = {
                let mut core = inner.core.lock().await;
                core.fail_all_sessions(REMOTE_DESKTOP_TERMINAL_WORKER_FAILED)
            };
            for t in terminals {
                send_current_outbound(inner, t);
            }
            if !is_teardown {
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
                        Some(&err),
                    ),
                );
            }
            if let Some(handle) = taken {
                finalize_taken_worker_cleanup(inner, handle).await;
            } else {
                clear_active_sessions_from_fence(inner);
            }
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
        if !is_origin_active(&inner, origin_epoch, &origin_auth_rx) {
            return;
        }
        if outcome.updated || outcome.reason == "worker_current" {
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
            let err_code = outcome
                .install_error_code
                .unwrap_or(REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED);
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
    if let Some(mut handle) = inner.worker_handle.lock().await.take() {
        handle.close_outbound();
        if let Some(pid) = handle.worker_pid {
            terminate_pid(pid);
        }
        let _ = handle.wait_fully_closed(Duration::from_millis(250)).await;
    }

    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancel_inner = Arc::clone(inner);
    let cancel_flag_cb = Arc::clone(&cancel_flag);
    let cancel_auth_rx = origin_auth_rx.clone();
    let is_cancelled = move || {
        cancel_flag_cb.load(Ordering::Acquire)
            || !is_origin_active(&cancel_inner, origin_epoch, &cancel_auth_rx)
    };

    let mut revoke_watch = origin_auth_rx.clone();
    let outcome = tokio::select! {
        _ = wait_for_origin_revoked(inner, origin_epoch, &mut revoke_watch) => {
            cancel_flag.store(true, Ordering::Release);
            WorkerInstallOutcome {
                updated: false,
                installed_version: current_ver.clone(),
                target_version: None,
                artifact_sha256: None,
                reason: "session_revoked".to_string(),
                install_error_code: Some(REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED),
            }
        }
        res = install_or_refresh_platform_worker_cancellable(
            &inner.cfg.state_dir,
            &cred,
            current_ver.as_deref(),
            &is_cancelled,
        ) => res,
    };

    if outcome.updated && is_origin_active(inner, origin_epoch, origin_auth_rx) {
        *inner.installed_version.lock().await = outcome.installed_version.clone();
        refresh_local_worker_state_inner(inner);
    }

    release_sidecar_commit(inner);
    outcome
}

impl RemoteDesktopBridge for EdgeRemoteDesktopBridge {
    fn capabilities(&self) -> Vec<String> {
        let mut out = Vec::new();
        for c in self.inner.capabilities.lock().unwrap().iter() {
            if !out.contains(c) && out.len() < 24 {
                out.push(c.clone());
            }
        }
        out
    }

    fn is_upgrade_blocked(&self) -> bool {
        self.inner.fence.lock().unwrap().is_upgrade_blocked()
    }

    fn try_begin_node_upgrade_commit(&self) -> bool {
        let mut state = self.inner.fence.lock().unwrap();
        if !state.is_completely_idle() {
            return false;
        }
        state.node_upgrade_commit_active = true;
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
        let mut outbound = self.inner.outbound.lock().unwrap();
        let current_epoch = self.inner.auth_epoch.load(Ordering::Acquire);
        if let Some(ref existing) = *outbound {
            if !self.inner.shutting_down.load(Ordering::Acquire)
                && existing.epoch == current_epoch
                && *auth_rx.borrow()
                && existing.tx.same_channel(&out_tx)
                && existing.auth_rx.same_channel(&auth_rx)
            {
                // Same-generation confirmation (e.g. routine heartbeat_ack): keep auth_epoch
                // untouched so in-flight RD/install operations are not invalidated.
                drop(outbound);
                let inner = Arc::clone(&self.inner);
                tokio::spawn(async move {
                    let mut core = inner.core.lock().await;
                    core.clear_disconnect_grace();
                });
                return;
            }
        }
        let epoch = self.inner.auth_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        *outbound = Some(OutboundBinding {
            epoch,
            tx: out_tx,
            auth_rx,
        });
        drop(outbound);
        let inner = Arc::clone(&self.inner);
        tokio::spawn(async move {
            let mut core = inner.core.lock().await;
            core.clear_disconnect_grace();
        });
    }

    fn on_disconnected(&self) {
        {
            let mut outbound = self.inner.outbound.lock().unwrap();
            self.inner.auth_epoch.fetch_add(1, Ordering::AcqRel);
            *outbound = None;
        }
        let inner = Arc::clone(&self.inner);
        tokio::spawn(async move {
            let mut core = inner.core.lock().await;
            core.arm_disconnect_grace(Instant::now());
        });
    }

    fn on_auth_revoked(&self) {
        {
            let mut outbound = self.inner.outbound.lock().unwrap();
            self.inner.auth_epoch.fetch_add(1, Ordering::AcqRel);
            *outbound = None;
        }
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

    fn dispatch_command(
        &self,
        msg_type: &str,
        payload: &Value,
        out_tx: &mpsc::UnboundedSender<Value>,
        auth_rx: &watch::Receiver<bool>,
    ) -> bool {
        let origin_epoch = {
            let outbound = self.inner.outbound.lock().unwrap();
            let current_epoch = self.inner.auth_epoch.load(Ordering::Acquire);
            match outbound.as_ref() {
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
                || msg_type == CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST;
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
        if !msg_type.starts_with("remote_desktop.") {
            return false;
        }

        if validate_daemon_command(payload).is_err() {
            if let Some(term) = protocol_error_terminal(payload) {
                send_to_origin_if_active(&self.inner, origin_epoch, auth_rx, out_tx, term);
            }
            return true;
        }

        let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
        let rid = payload["requestId"].as_str().unwrap_or("").to_string();
        let cap = payload["capability"].as_str().unwrap_or("").to_string();
        let is_prepare = msg_type == REMOTE_DESKTOP_MSG_PREPARE;
        if is_prepare && !try_enter_prepare(&self.inner, &sid) {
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

        enqueue_session_command_sync(
            &self.inner,
            sid,
            QueuedSessionItem {
                cmd: payload.clone(),
                has_prepare_reservation: is_prepare,
                origin_epoch,
                origin_auth_rx: auth_rx.clone(),
                origin_out_tx: out_tx.clone(),
            },
        );
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote_desktop::{REMOTE_DESKTOP_MSG_ANSWER, REMOTE_DESKTOP_MSG_MODE_STATE};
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
        }
    }

    struct DuplexTestLauncher {
        seen_order: Arc<StdMutex<Vec<String>>>,
        capabilities: Arc<StdMutex<Vec<String>>>,
        spawn_count: Arc<AtomicUsize>,
        auto_emit_terminal_on_stop: bool,
        hold_close_rx: Option<watch::Receiver<bool>>,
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
}
