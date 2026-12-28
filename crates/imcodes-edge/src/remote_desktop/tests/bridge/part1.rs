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
