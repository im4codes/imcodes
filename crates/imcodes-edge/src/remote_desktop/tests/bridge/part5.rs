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

#[tokio::test(start_paused = true)]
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
        Duration::from_secs(5),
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
