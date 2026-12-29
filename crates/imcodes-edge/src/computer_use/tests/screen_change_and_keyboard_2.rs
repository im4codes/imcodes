use super::*;

#[tokio::test]
pub(super) async fn snapshot_isolation_dual_reads_failed_image_and_helper_restart() {
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    TEST_NATIVE_HELPER_INSTANCE_ID.store(100, std::sync::atomic::Ordering::SeqCst);
    let _ax_guard = MacosNativeAxTestHookGuard::install(Arc::new(|_app, _max_nodes, _max_depth| {
        TestNativeAxResult::Ok(TestNativeAxOutput {
            app: "LibreOffice".to_string(),
            app_id: Some("org.libreoffice.script".to_string()),
            pid: 4100,
            text: "App: LibreOffice (pid 4100)\n[0] button \"Save\"".to_string(),
            truncated: false,
            element_count: 1,
        })
    }));
    let used_gens = Arc::new(std::sync::Mutex::new(Vec::<u64>::new()));
    let used_gens_c = Arc::clone(&used_gens);
    let _elem_guard = MacosNativeElemActionTestHookGuard::install(Arc::new(
        move |_pid, gen, _idx, _action, _val| {
            used_gens_c.lock().unwrap().push(gen);
            Ok(None)
        },
    ));
    let img_fails = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let img_fails_c = Arc::clone(&img_fails);
    let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let ocu_calls_c = Arc::clone(&ocu_calls);
    let _ocu_guard = OcuCallTestHookGuard::install(Arc::new(move |tool: &str, _args: &Value| {
        ocu_calls_c.lock().unwrap().push(tool.to_string());
        if tool == "get_app_state" && img_fails_c.load(std::sync::atomic::Ordering::SeqCst) {
            Ok(json!({ "isError": true, "content": [{ "type": "text", "text": "image_capture_failed" }] }))
        } else {
            Ok(json!({ "content": [{ "type": "text", "text": "ok" }] }))
        }
    }));

    let mgr = Arc::new(ComputerUseManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // Read A then Read B for the SAME (owner, app): Read B must NOT overwrite Read A!
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_dual_read_a",
            "tool": "get_app_state",
            "arguments": { "app": "LibreOffice" },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let ra = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    let snap_a = ra["content"][0]["text"].as_str().unwrap().lines().find_map(|l| l.strip_prefix("Snapshot: ")).unwrap().to_string();

    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_dual_read_b",
            "tool": "get_app_state",
            "arguments": { "app": "LibreOffice" },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let rb = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    let snap_b = rb["content"][0]["text"].as_str().unwrap().lines().find_map(|l| l.strip_prefix("Snapshot: ")).unwrap().to_string();
    assert_ne!(snap_a, snap_b);

    // Failed includeImage=true read must NOT wipe/switch snap_a
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_img_fail",
            "tool": "get_app_state",
            "arguments": { "app": "LibreOffice", "includeImage": true },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let r_img_fail = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r_img_fail["ok"], false);
    ocu_calls.lock().unwrap().clear();

    // Acting on snap_a STILL resolves to generation of A (not B, not OCU!), then acting on snap_b resolves to B
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_act_snap_a",
            "tool": "click",
            "arguments": { "app": "LibreOffice", "snapshotId": snap_a, "element_index": 0 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    assert_eq!(tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap()["ok"], true);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_act_snap_b",
            "tool": "click",
            "arguments": { "app": "LibreOffice", "snapshotId": snap_b, "element_index": 0 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    assert_eq!(tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap()["ok"], true);
    let gens = used_gens.lock().unwrap().clone();
    assert_eq!(gens.len(), 2);
    assert!(gens[0] < gens[1], "snap_a gen must precede snap_b gen: {gens:?}");
    assert!(ocu_calls.lock().unwrap().is_empty());

    // Different owner or mismatched app fails closed with zero OCU calls
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_wrong_owner",
            "resourceOwner": {
                "sessionName": "other_session",
                "sessionInstanceId": "inst_other",
                "runtimeEpoch": "epoch_other"
            },
            "tool": "click",
            "arguments": { "app": "LibreOffice", "snapshotId": snap_a, "element_index": 0 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let r_owner = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r_owner["ok"], false);
    assert!(r_owner["error"].as_str().unwrap().contains("element_index_stale:owner_mismatch"), "{r_owner}");

    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_wrong_app",
            "tool": "click",
            "arguments": { "app": "Calculator", "snapshotId": snap_a, "element_index": 0 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let r_app = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r_app["ok"], false);
    assert!(r_app["error"].as_str().unwrap().contains("element_index_stale:app_mismatch"), "{r_app}");

    // Helper restart increments instance_id -> old snapshotId fails closed with zero OCU fallback!
    TEST_NATIVE_HELPER_INSTANCE_ID.store(101, std::sync::atomic::Ordering::SeqCst);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_helper_restarted",
            "tool": "click",
            "arguments": { "app": "LibreOffice", "snapshotId": snap_a, "element_index": 0 },
            "timeoutMs": 3000
        }),
        out_tx,
        auth_rx,
    ).await;
    let r_restart = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r_restart["ok"], false);
    assert!(r_restart["error"].as_str().unwrap().contains("element_index_stale:helper_restarted"), "{r_restart}");
    assert!(ocu_calls.lock().unwrap().is_empty());
    TEST_NATIVE_HELPER_INSTANCE_ID.store(1, std::sync::atomic::Ordering::SeqCst);
}

