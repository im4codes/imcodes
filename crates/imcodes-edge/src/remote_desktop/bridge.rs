use crate::config::{now_epoch_ms, EdgeConfig};
use crate::enrollment::ControlledNodeCredential;
use crate::extension::RemoteDesktopBridge;
use crate::remote_desktop::artifact::{
    discover_installed_worker_state, install_or_refresh_platform_worker, WorkerInstallOutcome,
};
use crate::remote_desktop::ipc::{
    protocol_error_terminal, make_terminal_message, PlatformWorkerLauncher,
    RemoteDesktopWorkerCore, WorkerEvent, WorkerLauncher, WorkerSessionHandle,
    DEFAULT_DISCONNECT_GRACE_MS, DEFAULT_OFFER_ANSWER_TIMEOUT_MS, DEFAULT_PREPARE_READY_TIMEOUT_MS,
};
use crate::remote_desktop::{
    is_remote_desktop_feature_enabled, validate_daemon_command,
    CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST, CONTROLLED_NODE_WORKER_REFRESH_MSG_STATUS,
    REMOTE_DESKTOP_INSTALL_ERROR_UNSUPPORTED_PLATFORM, REMOTE_DESKTOP_INSTALL_MSG_REQUEST,
    REMOTE_DESKTOP_INSTALL_MSG_STATE, REMOTE_DESKTOP_INSTALL_STATE_DOWNLOADING,
    REMOTE_DESKTOP_INSTALL_STATE_FAILED, REMOTE_DESKTOP_INSTALL_STATE_INSTALLED,
    REMOTE_DESKTOP_MSG_ANSWER, REMOTE_DESKTOP_MSG_CANCEL, REMOTE_DESKTOP_MSG_MODE_STATE,
    REMOTE_DESKTOP_MSG_PREPARE, REMOTE_DESKTOP_MSG_STOP, REMOTE_DESKTOP_MSG_TERMINAL,
    REMOTE_DESKTOP_PERMISSION_MSG_REQUEST, REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE,
    REMOTE_DESKTOP_TERMINAL_DAEMON_REPLACED, REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
    WORKER_REFRESH_PHASE_DEFERRED, WORKER_REFRESH_PHASE_FAILED, WORKER_REFRESH_PHASE_STARTED,
    WORKER_REFRESH_PHASE_SUCCEEDED,
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use tokio::sync::{mpsc, watch, Mutex};
use tokio::time::{Duration, Instant};
use uuid::Uuid;

struct QueuedSessionItem {
    cmd: Value,
    is_prepare: bool,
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
    platform_launcher: Option<Arc<PlatformWorkerLauncher>>,
    core: Mutex<RemoteDesktopWorkerCore>,
    worker_handle: Mutex<Option<WorkerSessionHandle>>,
    worker_nonce: Mutex<Option<String>>,
    start_lock: Mutex<()>,
    conn_gen_seq: AtomicU64,
    active_sessions: AtomicUsize,
    prepare_in_flight: AtomicUsize,
    prepare_sessions: StdMutex<HashSet<String>>,
    commit_fence_held: AtomicBool,
    install_in_flight: AtomicBool,
    session_queues: StdMutex<HashMap<String, mpsc::UnboundedSender<QueuedSessionItem>>>,
    outbound: StdMutex<Option<(mpsc::UnboundedSender<Value>, watch::Receiver<bool>)>>,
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
        let platform_launcher = Arc::new(PlatformWorkerLauncher::new(
            state.executable_path.clone(),
            cfg.state_dir.clone(),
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
            platform_launcher.clone(),
            Some(platform_launcher),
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
            None,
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
        platform_launcher: Option<Arc<PlatformWorkerLauncher>>,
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
                platform_launcher,
                core: Mutex::new(RemoteDesktopWorkerCore::new(
                    prepare_timeout,
                    offer_timeout,
                    disconnect_grace,
                )),
                worker_handle: Mutex::new(None),
                worker_nonce: Mutex::new(None),
                start_lock: Mutex::new(()),
                conn_gen_seq: AtomicU64::new(0),
                active_sessions: AtomicUsize::new(0),
                prepare_in_flight: AtomicUsize::new(0),
                prepare_sessions: StdMutex::new(HashSet::new()),
                commit_fence_held: AtomicBool::new(false),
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
                let now = Instant::now();
                let (expired_watchdogs, expired_grace, remaining) = {
                    let mut core = inner.core.lock().await;
                    let w = core.collect_expired_watchdogs(now);
                    let g = core.check_disconnect_grace_expired(now);
                    (w, g, core.active_session_count())
                };
                if expired_watchdogs.is_empty() && expired_grace.is_empty() {
                    continue;
                }
                for item in &expired_watchdogs {
                    clear_prepare_guard(&inner, &item.session_id);
                    send_outbound(&inner, item.terminal.clone());
                }
                if !expired_watchdogs.is_empty() {
                    // Kill compromised/wedged worker process & reset connection on watchdog expiry
                    if let Some(handle) = inner.worker_handle.lock().await.take() {
                        if let Some(pid) = handle.worker_pid {
                            terminate_pid(pid);
                        }
                    }
                    let rest = {
                        let mut core = inner.core.lock().await;
                        core.fail_all_sessions(REMOTE_DESKTOP_TERMINAL_WORKER_FAILED)
                    };
                    for t in rest {
                        if let Some(sid) = t.get("sessionId").and_then(|v| v.as_str()) {
                            clear_prepare_guard(&inner, sid);
                        }
                        send_outbound(&inner, t);
                    }
                    inner.active_sessions.store(0, Ordering::Release);
                    notify_fence_if_clear(&inner);
                    continue;
                }
                if !expired_grace.is_empty() {
                    if let Some(handle) = inner.worker_handle.lock().await.take() {
                        if let Some(pid) = handle.worker_pid {
                            terminate_pid(pid);
                        }
                    }
                    for t in expired_grace {
                        if let Some(sid) = t.get("sessionId").and_then(|v| v.as_str()) {
                            clear_prepare_guard(&inner, sid);
                        }
                        send_outbound(&inner, t);
                    }
                }
                inner.active_sessions.store(remaining, Ordering::Release);
                notify_fence_if_clear(&inner);
            }
        });
    }

    #[cfg(test)]
    pub async fn try_acquire_commit_fence(&self) -> bool {
        if self.inner.active_sessions.load(Ordering::Acquire) > 0
            || self.inner.prepare_in_flight.load(Ordering::Acquire) > 0
        {
            return false;
        }
        self.inner
            .commit_fence_held
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    #[cfg(test)]
    pub fn release_commit_fence(&self) {
        self.inner.commit_fence_held.store(false, Ordering::Release);
        notify_fence_if_clear(&self.inner);
    }

    #[allow(dead_code)]
    pub fn refresh_local_worker_state(&self) {
        let state = discover_installed_worker_state(
            &self.inner.cfg.state_dir,
            self.inner.feature_enabled,
            self.inner.override_exe.as_deref(),
        );
        self.inner
            .has_runnable_worker
            .store(state.executable_path.is_some(), Ordering::Release);
        *self.inner.installable.lock().unwrap() = state.installable;
        let new_caps = if self.inner.platform_launcher.is_some() {
            state.capabilities
        } else if self.inner.feature_enabled {
            self.inner.launcher.runtime_capabilities()
        } else {
            Vec::new()
        };
        let mut cur = self.inner.capabilities.lock().unwrap();
        if *cur != new_caps {
            *cur = new_caps;
            let next = *self.inner.cap_version_tx.borrow() + 1;
            let _ = self.inner.cap_version_tx.send(next);
        }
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

    pub async fn shutdown(&self) {
        let terminals = {
            let mut core = self.inner.core.lock().await;
            core.fail_all_sessions(REMOTE_DESKTOP_TERMINAL_DAEMON_REPLACED)
        };
        if let Some(handle) = self.inner.worker_handle.lock().await.take() {
            if let Some(pid) = handle.worker_pid {
                terminate_pid(pid);
            }
        }
        for t in terminals {
            if let Some(sid) = t.get("sessionId").and_then(|v| v.as_str()) {
                clear_prepare_guard(&self.inner, sid);
            }
            send_outbound(&self.inner, t);
        }
        self.inner.session_queues.lock().unwrap().clear();
        self.inner.active_sessions.store(0, Ordering::Release);
        notify_fence_if_clear(&self.inner);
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

fn send_outbound(inner: &BridgeInner, msg: Value) {
    let guard = inner.outbound.lock().unwrap();
    if let Some((tx, auth_rx)) = guard.as_ref() {
        if *auth_rx.borrow() {
            let _ = tx.send(msg);
        }
    }
}

fn add_prepare_guard(inner: &BridgeInner, session_id: &str) {
    let mut set = inner.prepare_sessions.lock().unwrap();
    if set.insert(session_id.to_string()) {
        inner.prepare_in_flight.fetch_add(1, Ordering::AcqRel);
    }
}

fn clear_prepare_guard(inner: &BridgeInner, session_id: &str) {
    let mut set = inner.prepare_sessions.lock().unwrap();
    if set.remove(session_id) {
        let prev = inner.prepare_in_flight.fetch_sub(1, Ordering::AcqRel);
        if prev == 1 {
            notify_fence_if_clear(inner);
        }
    }
}

fn notify_fence_if_clear(inner: &BridgeInner) {
    if inner.active_sessions.load(Ordering::Acquire) == 0
        && inner.prepare_in_flight.load(Ordering::Acquire) == 0
        && !inner.commit_fence_held.load(Ordering::Acquire)
    {
        let next = *inner.fence_clear_tx.borrow() + 1;
        let _ = inner.fence_clear_tx.send(next);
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
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
}

async fn ensure_worker_started(inner: &Arc<BridgeInner>) -> Result<(), String> {
    if let Some(ref handle) = *inner.worker_handle.lock().await {
        if !handle.is_closed() {
            return Ok(());
        }
    }
    let _guard = inner.start_lock.lock().await;
    if let Some(ref handle) = *inner.worker_handle.lock().await {
        if !handle.is_closed() {
            return Ok(());
        }
    }

    let gen_id = inner.conn_gen_seq.fetch_add(1, Ordering::AcqRel) + 1;
    let (event_tx, mut event_rx) = mpsc::unbounded_channel();
    let (handle, nonce) = inner.launcher.start_worker(gen_id, event_tx).await?;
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
                            if matches!(
                                mtype,
                                REMOTE_DESKTOP_MSG_MODE_STATE
                                    | REMOTE_DESKTOP_MSG_ANSWER
                                    | REMOTE_DESKTOP_MSG_TERMINAL
                            ) && !sid.is_empty()
                            {
                                clear_prepare_guard(&inner_ev, &sid);
                            }
                            if mtype == REMOTE_DESKTOP_MSG_TERMINAL {
                                let rem = inner_ev.core.lock().await.active_session_count();
                                inner_ev.active_sessions.store(rem, Ordering::Release);
                                notify_fence_if_clear(&inner_ev);
                            }
                            send_outbound(&inner_ev, msg);
                        }
                        crate::remote_desktop::ipc::WorkerInboundOutcome::Crash(_crash) => {
                            let terminals = {
                                let mut core = inner_ev.core.lock().await;
                                core.fail_all_sessions(REMOTE_DESKTOP_TERMINAL_WORKER_FAILED)
                            };
                            *inner_ev.worker_handle.lock().await = None;
                            for t in terminals {
                                if let Some(sid) = t.get("sessionId").and_then(|v| v.as_str()) {
                                    clear_prepare_guard(&inner_ev, sid);
                                }
                                send_outbound(&inner_ev, t);
                            }
                            inner_ev.active_sessions.store(0, Ordering::Release);
                            notify_fence_if_clear(&inner_ev);
                            break;
                        }
                        crate::remote_desktop::ipc::WorkerInboundOutcome::Ignore => {}
                    }
                }
                WorkerEvent::Disconnected(_reason) => {
                    let should_fail = {
                        let mut wh = inner_ev.worker_handle.lock().await;
                        match wh.as_ref() {
                            Some(h) if h.connection_generation == gen_id => {
                                *wh = None;
                                true
                            }
                            None => true,
                            _ => false,
                        }
                    };
                    if should_fail {
                        let terminals = {
                            let mut core = inner_ev.core.lock().await;
                            core.fail_all_sessions(REMOTE_DESKTOP_TERMINAL_WORKER_FAILED)
                        };
                        for t in terminals {
                            if let Some(sid) = t.get("sessionId").and_then(|v| v.as_str()) {
                                clear_prepare_guard(&inner_ev, sid);
                            }
                            send_outbound(&inner_ev, t);
                        }
                        inner_ev.active_sessions.store(0, Ordering::Release);
                        notify_fence_if_clear(&inner_ev);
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

    if !inner.feature_enabled || !inner.has_runnable_worker.load(Ordering::Acquire) {
        if item.is_prepare {
            clear_prepare_guard(inner, &sid);
        }
        if !is_teardown {
            send_outbound(
                inner,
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

    if inner.commit_fence_held.load(Ordering::Acquire) && !is_teardown {
        if item.is_prepare {
            clear_prepare_guard(inner, &sid);
        }
        send_outbound(
            inner,
            make_terminal_message(
                &rid,
                &sid,
                &cap,
                REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                Some("worker_refresh_in_progress"),
            ),
        );
        return;
    }

    if msg_type == REMOTE_DESKTOP_MSG_PREPARE {
        if let Err(err) = ensure_worker_started(inner).await {
            clear_prepare_guard(inner, &sid);
            send_outbound(
                inner,
                make_terminal_message(
                    &rid,
                    &sid,
                    &cap,
                    REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                    Some(&err),
                ),
            );
            return;
        }
    }

    let (conn_gen, worker_pid) = {
        let guard = inner.worker_handle.lock().await;
        match guard.as_ref() {
            Some(h) if !h.is_closed() => (h.connection_generation, h.worker_pid),
            _ => {
                if item.is_prepare {
                    clear_prepare_guard(inner, &sid);
                }
                if !is_teardown {
                    send_outbound(
                        inner,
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
        let res = core.track_command(&cmd, conn_gen, worker_pid, Instant::now());
        inner
            .active_sessions
            .store(core.active_session_count(), Ordering::Release);
        res
    };

    let outbound_cmd = match rewritten {
        Ok(c) => c,
        Err(reason) => {
            if item.is_prepare {
                clear_prepare_guard(inner, &sid);
            }
            if !is_teardown {
                send_outbound(
                    inner,
                    make_terminal_message(
                        &rid,
                        &sid,
                        &cap,
                        REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                        Some(reason),
                    ),
                );
            }
            notify_fence_if_clear(inner);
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

    if let Err(err) = send_res {
        {
            let mut core = inner.core.lock().await;
            core.fail_all_sessions(REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
            inner
                .active_sessions
                .store(core.active_session_count(), Ordering::Release);
        }
        if item.is_prepare {
            clear_prepare_guard(inner, &sid);
        }
        if !is_teardown {
            send_outbound(
                inner,
                make_terminal_message(
                    &rid,
                    &sid,
                    &cap,
                    REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                    Some(&err),
                ),
            );
        }
    } else if is_teardown {
        clear_prepare_guard(inner, &sid);
    }

    notify_fence_if_clear(inner);
}

fn trigger_install(inner: Arc<BridgeInner>) {
    if !inner.feature_enabled {
        send_outbound(
            &inner,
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
        send_outbound(
            &inner,
            json!({
                "type": REMOTE_DESKTOP_INSTALL_MSG_STATE,
                "state": REMOTE_DESKTOP_INSTALL_STATE_DOWNLOADING,
            }),
        );
        let outcome = run_install_or_refresh_locked(&inner).await;
        inner.install_in_flight.store(false, Ordering::Release);
        if outcome.updated || outcome.reason == "worker_current" {
            send_outbound(
                &inner,
                json!({
                    "type": REMOTE_DESKTOP_INSTALL_MSG_STATE,
                    "state": REMOTE_DESKTOP_INSTALL_STATE_INSTALLED,
                }),
            );
        } else {
            let err_code = outcome
                .install_error_code
                .unwrap_or(crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED);
            send_outbound(
                &inner,
                json!({
                    "type": REMOTE_DESKTOP_INSTALL_MSG_STATE,
                    "state": REMOTE_DESKTOP_INSTALL_STATE_FAILED,
                    "error": err_code,
                }),
            );
        }
    });
}

fn trigger_refresh(inner: Arc<BridgeInner>, payload: &Value) {
    let attempt_id = payload
        .get("attemptId")
        .and_then(|v| v.as_str())
        .filter(|s| (8..=128).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    if inner.active_sessions.load(Ordering::Acquire) > 0
        || inner.prepare_in_flight.load(Ordering::Acquire) > 0
    {
        send_outbound(
            &inner,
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
        send_outbound(
            &inner,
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
        send_outbound(
            &inner,
            json!({
                "type": CONTROLLED_NODE_WORKER_REFRESH_MSG_STATUS,
                "attemptId": attempt_id,
                "phase": WORKER_REFRESH_PHASE_STARTED,
                "recordedAt": now_epoch_ms(),
            }),
        );

        let outcome = run_install_or_refresh_locked(&inner).await;
        inner.install_in_flight.store(false, Ordering::Release);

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
        send_outbound(&inner, status);
    });
}

async fn run_install_or_refresh_locked(inner: &Arc<BridgeInner>) -> WorkerInstallOutcome {
    let current_ver = inner.installed_version.lock().await.clone();
    let cred = inner.cred.lock().await.clone();
    if inner.active_sessions.load(Ordering::Acquire) > 0
        || inner.prepare_in_flight.load(Ordering::Acquire) > 0
    {
        return WorkerInstallOutcome {
            updated: false,
            installed_version: current_ver,
            target_version: None,
            artifact_sha256: None,
            reason: "worker_busy".to_string(),
            install_error_code: Some(crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED),
        };
    }
    if inner
        .commit_fence_held
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return WorkerInstallOutcome {
            updated: false,
            installed_version: current_ver,
            target_version: None,
            artifact_sha256: None,
            reason: "worker_busy".to_string(),
            install_error_code: Some(crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_DOWNLOAD_FAILED),
        };
    }

    // Stop idle worker cleanly before swapping binaries on disk
    if let Some(handle) = inner.worker_handle.lock().await.take() {
        if let Some(pid) = handle.worker_pid {
            terminate_pid(pid);
        }
    }

    let outcome = install_or_refresh_platform_worker(
        &inner.cfg.state_dir,
        &cred,
        current_ver.as_deref(),
    )
    .await;

    if outcome.updated {
        *inner.installed_version.lock().await = outcome.installed_version.clone();
        let state = discover_installed_worker_state(
            &inner.cfg.state_dir,
            inner.feature_enabled,
            inner.override_exe.as_deref(),
        );
        if let Some(ref pl) = inner.platform_launcher {
            pl.set_worker_executable(state.executable_path.clone()).await;
        }
        inner
            .has_runnable_worker
            .store(state.executable_path.is_some(), Ordering::Release);
        *inner.installable.lock().unwrap() = state.installable;
        let mut caps = inner.capabilities.lock().unwrap();
        if *caps != state.capabilities {
            *caps = state.capabilities;
            let next = *inner.cap_version_tx.borrow() + 1;
            let _ = inner.cap_version_tx.send(next);
        }
    }

    inner.commit_fence_held.store(false, Ordering::Release);
    notify_fence_if_clear(inner);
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
        self.inner.active_sessions.load(Ordering::Acquire) > 0
            || self.inner.prepare_in_flight.load(Ordering::Acquire) > 0
            || self.inner.commit_fence_held.load(Ordering::Acquire)
    }

    fn on_authenticated(
        &self,
        out_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        *self.inner.outbound.lock().unwrap() = Some((out_tx, auth_rx));
        let inner = Arc::clone(&self.inner);
        tokio::spawn(async move {
            let mut core = inner.core.lock().await;
            core.clear_disconnect_grace();
        });
    }

    fn on_disconnected(&self) {
        *self.inner.outbound.lock().unwrap() = None;
        let inner = Arc::clone(&self.inner);
        tokio::spawn(async move {
            let mut core = inner.core.lock().await;
            core.arm_disconnect_grace(Instant::now());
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
        if msg_type == REMOTE_DESKTOP_INSTALL_MSG_REQUEST {
            trigger_install(Arc::clone(&self.inner));
            return true;
        }
        if msg_type == CONTROLLED_NODE_WORKER_REFRESH_MSG_REQUEST {
            trigger_refresh(Arc::clone(&self.inner), payload);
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
                if *auth_rx.borrow() {
                    let _ = out_tx.send(term);
                }
            }
            return true;
        }

        let sid = payload["sessionId"].as_str().unwrap_or("").to_string();
        let is_prepare = msg_type == REMOTE_DESKTOP_MSG_PREPARE;
        if is_prepare {
            add_prepare_guard(&self.inner, &sid);
        }

        enqueue_session_command_sync(
            &self.inner,
            sid,
            QueuedSessionItem {
                cmd: payload.clone(),
                is_prepare,
            },
        );
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote_desktop::ipc::{
        frame_jsonl, read_bounded_jsonl_line, WorkerSessionHandle,
        REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES,
    };
    use crate::upgrade::UpgradeCoordinator;
    use std::fs;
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
            let seen = Arc::clone(&self.seen_order);
            Box::pin(async move {
                let (daemon_stream, worker_stream) = tokio::io::duplex(64 * 1024);
                let (d_read, mut d_write) = tokio::io::split(daemon_stream);
                let (w_read, mut w_write) = tokio::io::split(worker_stream);
                let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
                let closed = Arc::new(StdMutex::new(false));
                let closed_pump = Arc::clone(&closed);
                let ev_tx = event_tx.clone();

                // Daemon duplex IO task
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
                });

                // Simulated native worker over pipe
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
                            REMOTE_DESKTOP_MSG_STOP => {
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

                // Construct handle pointing at daemon_stream writer
                Ok((
                    WorkerSessionHandle::from_raw_for_test(out_tx, connection_generation, Some(9001), closed),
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
        let launcher = Arc::new(DuplexTestLauncher {
            seen_order: Arc::new(StdMutex::new(Vec::new())),
            capabilities: Arc::new(StdMutex::new(Vec::new())),
        });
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
        let launcher = Arc::new(DuplexTestLauncher {
            seen_order: Arc::clone(&seen),
            capabilities: Arc::new(StdMutex::new(vec![
                "remote.desktop.session.v3".into(),
                "remote.desktop.platform.macos.v1".into(),
            ])),
        });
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

        // Dispatch PREPARE and wait for MODE_STATE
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

        let m1 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m1["type"], REMOTE_DESKTOP_MSG_MODE_STATE);

        // Upgrade command while RD session is active must defer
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
        assert!(dyn_bridge.is_upgrade_blocked());

        assert!(dyn_bridge.dispatch_command("remote_desktop.offer", &offer, &out_tx, &auth_rx));
        let m3 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(m3["type"], REMOTE_DESKTOP_MSG_ANSWER);

        assert!(dyn_bridge.dispatch_command(REMOTE_DESKTOP_MSG_STOP, &stop, &out_tx, &auth_rx));

        // Wait briefly for STOP to clear session + fence
        tokio::time::timeout(Duration::from_secs(2), async {
            while dyn_bridge.is_upgrade_blocked() {
                let _ = fence_rx.changed().await;
            }
        })
        .await
        .unwrap();
        assert!(!dyn_bridge.is_upgrade_blocked());
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                "remote_desktop.prepare:s_order",
                "remote_desktop.offer:s_order",
                "remote_desktop.stop:s_order"
            ]
        );

        // Capability change triggers watch notification
        bridge
            .update_test_capabilities(vec!["remote.desktop.windows.h264.v2".into()], true)
            .await;
        assert!(cap_rx.changed().await.is_ok());
        assert_eq!(dyn_bridge.capabilities(), vec!["remote.desktop.windows.h264.v2"]);

        // Commit fence blocks new PREPARE with worker_failed terminal
        assert!(bridge.try_acquire_commit_fence().await);
        assert!(dyn_bridge.is_upgrade_blocked());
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
    async fn refresh_request_defers_while_active_and_disconnect_grace_cleans_up_sessions() {
        let dir = std::env::temp_dir().join(format!("rd_br_ref_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let launcher = Arc::new(DuplexTestLauncher {
            seen_order: Arc::new(StdMutex::new(Vec::new())),
            capabilities: Arc::new(StdMutex::new(vec!["remote.desktop.windows.h264.v2".into()])),
        });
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

        // Refresh request while session active defers with worker_busy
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

        // Disconnect arms grace timer and cleans up session once grace expires
        bridge.on_disconnected();
        tokio::time::sleep(Duration::from_millis(350)).await;
        assert!(!bridge.is_upgrade_blocked());

        let _ = fs::remove_dir_all(&dir);
    }
}
