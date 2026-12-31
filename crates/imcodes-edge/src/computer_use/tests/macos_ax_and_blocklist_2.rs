use super::*;

#[tokio::test]
pub(super) async fn ui_tree_blocklist_round5_real_watch_revocation() {
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    let mgr = Arc::new(ComputerUseManager::new());
    let (_atx, arx) = watch::channel(true);

    // 1. Real watch update consumed by changed()/wait_cancel_revoked stays revoked via version check,
    //    and capture_blocked_snapshot_screenshot never falls back to MCP screenshot on authority_revoked.
    {
        let (tx, mut rx) = watch::channel(0u64);
        let initial_ver = *rx.borrow();
        let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let oc = Arc::clone(&ocu_calls);
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, _args| {
            oc.lock().unwrap().push(tool.to_string());
            Ok(json!({ "isError": false, "content": [{ "type": "text", "text": "unexpected" }] }))
        }));
        let tx_shot = tx.clone();
        let _sh_g = MacosNativeScreenshotTestHookGuard::install(Arc::new(move |_args| {
            let _ = tx_shot.send(1);
            ComputerUseResultPayload::failure("authority_revoked", false)
        }));
        let mut mock_client = OcuMcpClient::new_test_mock("default".to_string(), None);
        let args = Map::new();
        let out = capture_blocked_snapshot_screenshot(
            Some(&mgr),
            Some(&mut mock_client),
            &args,
            Instant::now() + Duration::from_secs(5),
            &mut rx,
            initial_ver,
        )
        .await;
        assert!(matches!(out, BlockedSnapshotOutcome::Revoked));
        assert!(ocu_calls.lock().unwrap().is_empty(), "revoked fast screenshot must not fall back to MCP screenshot");
        // Even after consuming the watch edge with changed().await, is_cancel_revoked remains true
        // and capture_blocked_snapshot_screenshot still returns Revoked with zero MCP calls.
        rx.changed().await.unwrap();
        assert!(!rx.has_changed().unwrap_or(true));
        assert!(is_cancel_revoked(&rx, initial_ver));
        let out_after_consume = capture_blocked_snapshot_screenshot(
            Some(&mgr),
            Some(&mut mock_client),
            &args,
            Instant::now() + Duration::from_secs(5),
            &mut rx,
            initial_ver,
        )
        .await;
        assert!(matches!(out_after_consume, BlockedSnapshotOutcome::Revoked));
        assert!(ocu_calls.lock().unwrap().is_empty());
    }

    // 2. run_ocu_tool_with_blocklist: real watch revocation arriving right after primary click succeeds
    //    preserves ok=true and dispatches ZERO trailing get_app_state or screenshot calls.
    {
        let (tx, rx) = watch::channel(0u64);
        let _ov_g = UiTreePreflightOverrideTestHookGuard::install(Arc::new(|_req| {
            Some(Ok(UiTreePreflightOutcome::Allowed {
                canonical_app: Some("Notes".to_string()),
            }))
        }));
        let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let oc = Arc::clone(&ocu_calls);
        let tx_click = tx.clone();
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, _args| {
            oc.lock().unwrap().push(tool.to_string());
            if tool == "click" {
                let _ = tx_click.send(1);
            }
            Ok(json!({ "isError": false, "content": [{ "type": "text", "text": "clicked" }] }))
        }));
        let req_click = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-r5-click-real-watch",
            "tool": "click",
            "arguments": { "app": "Notes", "x": 10, "y": 20, "returnStateAfter": "snapshot" },
            "uiTreeBlocklist": ["WeChat"],
        }))
        .unwrap();
        let res_click = mgr
            .execute(req_click, Instant::now() + Duration::from_secs(5), rx, arx.clone(), None)
            .await;
        assert!(res_click.ok, "completed click must preserve ok=true on real watch revocation: {:?}", res_click.error);
        assert_eq!(ocu_calls.lock().unwrap().as_slice(), &["click".to_string()]);
    }

    // 3. pre_completed_direct_tool: trailing try_fast_app_state fires real watch revocation and returns
    //    authority_revoked -> preserves ok=true direct click receipt with ZERO OCU fallback calls.
    {
        let (tx, rx) = watch::channel(0u64);
        let _ov_g = UiTreePreflightOverrideTestHookGuard::install(Arc::new(|_req| {
            Some(Ok(UiTreePreflightOutcome::Allowed {
                canonical_app: Some("Notes".to_string()),
            }))
        }));
        let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let oc = Arc::clone(&ocu_calls);
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, _args| {
            oc.lock().unwrap().push(tool.to_string());
            Ok(json!({ "isError": false, "content": [{ "type": "text", "text": "unexpected" }] }))
        }));
        let ax_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ax_c = Arc::clone(&ax_calls);
        let tx_ax = tx.clone();
        let _ax_g = MacosNativeAxTestHookGuard::install(Arc::new(move |_app, _mn, _md| {
            ax_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let _ = tx_ax.send(1);
            TestNativeAxResult::Fatal {
                error: "authority_revoked".to_string(),
                timed_out: false,
            }
        }));
        let _elem_g = MacosNativeElemActionTestHookGuard::install(Arc::new(
            |_pid, _gen, _idx, _action, _val| Ok(None),
        ));
        let req_direct = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-r5-direct-real-watch",
            "tool": "click",
            "arguments": {
                "app": "Notes",
                "element_index": 0,
                "returnStateAfter": "app_state"
            },
            "uiTreeBlocklist": ["WeChat"],
        }))
        .unwrap();
        let snap_id = {
            let mut store = mgr.element_snapshots.lock().await;
            let gen = store.alloc_generation();
            store.insert_native_snapshot(
                &req_direct.owner_key,
                Some("Notes"),
                Some("com.apple.Notes"),
                Some("Notes"),
                test_native_helper_instance_id(),
                ElementTreeSnapshot::TestNative {
                    pid: 4242,
                    generation: gen,
                    len: 1,
                },
            )
        };
        let mut req_direct = req_direct;
        req_direct
            .arguments
            .insert("snapshotId".to_string(), json!(snap_id));
        let res_direct = mgr
            .execute(req_direct, Instant::now() + Duration::from_secs(5), rx, arx.clone(), None)
            .await;
        assert!(res_direct.ok, "direct click receipt must stay ok=true on trailing revocation: {:?}", res_direct.error);
        assert_eq!(ax_calls.load(std::sync::atomic::Ordering::SeqCst), 1, "trailing native app_state must have run and triggered revocation");
        assert!(ocu_calls.lock().unwrap().is_empty(), "revoked trailing native app_state must not fall back to OCU: {:?}", ocu_calls.lock().unwrap());
    }

    // 4. action_batch trailing try_fast_app_state fires real watch revocation and returns authority_revoked
    //    -> does NOT fall back to OCU get_app_state or screenshot.
    {
        let (tx, rx) = watch::channel(0u64);
        let _ov_g = UiTreePreflightOverrideTestHookGuard::install(Arc::new(|_req| {
            Some(Ok(UiTreePreflightOutcome::Allowed {
                canonical_app: Some("Notes".to_string()),
            }))
        }));
        let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let revoked_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let post_revoke_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let oc = Arc::clone(&ocu_calls);
        let rf_oc = Arc::clone(&revoked_flag);
        let prc = Arc::clone(&post_revoke_calls);
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, _args| {
            oc.lock().unwrap().push(tool.to_string());
            if rf_oc.load(std::sync::atomic::Ordering::SeqCst) {
                prc.lock().unwrap().push(tool.to_string());
            }
            Ok(json!({ "isError": false, "content": [{ "type": "text", "text": "unexpected" }] }))
        }));
        let ax_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ax_c = Arc::clone(&ax_calls);
        let rf_ax = Arc::clone(&revoked_flag);
        let tx_ax = tx.clone();
        let _ax_g = MacosNativeAxTestHookGuard::install(Arc::new(move |_app, _mn, _md| {
            ax_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            rf_ax.store(true, std::sync::atomic::Ordering::SeqCst);
            let _ = tx_ax.send(1);
            TestNativeAxResult::Fatal {
                error: "authority_revoked".to_string(),
                timed_out: false,
            }
        }));
        let req_batch = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-r5-batch-ax-revoke",
            "tool": "action_batch",
            "arguments": {
                "app": "Notes",
                "stopOnWindowChange": false,
                "returnStateAfter": "app_state",
                "steps": [{ "tool": "sleep", "arguments": { "ms": 10 } }]
            },
            "uiTreeBlocklist": ["WeChat"],
        }))
        .unwrap();
        let res_batch = mgr
            .execute(req_batch, Instant::now() + Duration::from_secs(5), rx, arx.clone(), None)
            .await;
        assert!(!res_batch.ok, "revoked batch must report failure");
        assert_eq!(ax_calls.load(std::sync::atomic::Ordering::SeqCst), 1, "batch trailing native app_state must have triggered revocation");
        let text = res_batch
            .content
            .iter()
            .filter_map(|c| c.get("text").and_then(|v| v.as_str()))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("authority_revoked"), "expected authority_revoked in batch summary, got: {text}");
        assert!(post_revoke_calls.lock().unwrap().is_empty(), "revoked batch trailing native read must not issue any OCU call after revocation: {:?}", post_revoke_calls.lock().unwrap());
        assert!(!ocu_calls.lock().unwrap().iter().any(|t| t == "get_app_state" || t == "screenshot"), "unexpected OCU calls: {:?}", ocu_calls.lock().unwrap());
    }

    // 5. action_batch blocked trailing snapshot where fast screenshot fires real watch revocation
    //    -> does NOT fall back to MCP screenshot.
    {
        let (tx, rx) = watch::channel(0u64);
        let _ov_g = UiTreePreflightOverrideTestHookGuard::install(Arc::new(|_req| {
            Some(Ok(UiTreePreflightOutcome::Blocked("WeChat".to_string())))
        }));
        let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let revoked_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let post_revoke_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let oc = Arc::clone(&ocu_calls);
        let rf_oc = Arc::clone(&revoked_flag);
        let prc = Arc::clone(&post_revoke_calls);
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, _args| {
            oc.lock().unwrap().push(tool.to_string());
            if rf_oc.load(std::sync::atomic::Ordering::SeqCst) {
                prc.lock().unwrap().push(tool.to_string());
            }
            Ok(json!({ "isError": false, "content": [{ "type": "text", "text": "unexpected" }] }))
        }));
        let shot_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let sc = Arc::clone(&shot_calls);
        let rf_sh = Arc::clone(&revoked_flag);
        let tx_shot = tx.clone();
        let _sh_g = MacosNativeScreenshotTestHookGuard::install(Arc::new(move |_args| {
            sc.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            rf_sh.store(true, std::sync::atomic::Ordering::SeqCst);
            let _ = tx_shot.send(1);
            ComputerUseResultPayload::failure("authority_revoked", false)
        }));
        let req_batch = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-r5-batch-shot-revoke",
            "tool": "action_batch",
            "arguments": {
                "app": "WeChat",
                "stopOnWindowChange": false,
                "returnStateAfter": "snapshot",
                "steps": [{ "tool": "sleep", "arguments": { "ms": 10 } }]
            },
            "uiTreeBlocklist": ["WeChat"],
        }))
        .unwrap();
        let res_batch = mgr
            .execute(req_batch, Instant::now() + Duration::from_secs(5), rx, arx, None)
            .await;
        assert!(!res_batch.ok, "revoked batch snapshot must report failure");
        assert_eq!(shot_calls.load(std::sync::atomic::Ordering::SeqCst), 1, "batch fast screenshot must have triggered revocation");
        let text = res_batch
            .content
            .iter()
            .filter_map(|c| c.get("text").and_then(|v| v.as_str()))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("authority_revoked"), "expected authority_revoked in batch summary, got: {text}");
        assert!(post_revoke_calls.lock().unwrap().is_empty(), "revoked batch fast screenshot must not issue any OCU call after revocation: {:?}", post_revoke_calls.lock().unwrap());
        assert!(!ocu_calls.lock().unwrap().iter().any(|t| t == "get_app_state" || t == "screenshot"), "unexpected OCU calls: {:?}", ocu_calls.lock().unwrap());
    }
}
