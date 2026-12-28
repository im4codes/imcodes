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
