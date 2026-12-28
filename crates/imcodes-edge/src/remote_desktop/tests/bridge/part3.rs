#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use super::super::*;
#[allow(unused_imports)]
use crate::remote_desktop::{
    REMOTE_DESKTOP_MSG_ANSWER, REMOTE_DESKTOP_MSG_MODE_STATE, REMOTE_DESKTOP_MSG_OFFER,
    REMOTE_DESKTOP_WORKER_CRASH_TYPE,
};
#[allow(unused_imports)]
use crate::remote_desktop::ipc::{
    frame_jsonl, read_bounded_jsonl_line, WorkerSessionHandle,
    REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES,
};
#[allow(unused_imports)]
use crate::upgrade::UpgradeCoordinator;
#[allow(unused_imports)]
use std::fs;
#[allow(unused_imports)]
use std::sync::atomic::AtomicUsize;
#[allow(unused_imports)]
use tokio::io::BufReader;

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
