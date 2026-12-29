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
        Duration::from_secs(5),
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

#[tokio::test(start_paused = true)]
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
        Duration::from_secs(5),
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

#[tokio::test(start_paused = true)]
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
        Duration::from_secs(5),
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
