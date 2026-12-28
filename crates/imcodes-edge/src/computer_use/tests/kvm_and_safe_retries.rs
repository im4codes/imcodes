use super::*;

#[cfg(target_os = "linux")]
#[tokio::test]
pub(super) async fn desktop_helper_coexistence_routes_action_batch_to_desktop_instead_of_kvm() {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::Ordering;

    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    let dir = std::env::temp_dir().join(format!("imcodes_ocu_coexist_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let log_file = dir.join("desktop.log");
    let stub = dir.join("fake-ocu.sh");
    let script = format!(
        r#"#!/bin/sh
LOG="{log}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
*'"method":"initialize"'*)
  printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":"2024-11-05","capabilities":{{}},"serverInfo":{{"name":"fake-ocu","version":"1.0"}}}}}}\n' "$id"
  ;;
*'"method":"tools/call"'*)
  tool=$(printf '%s' "$line" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')
  printf '%s\n' "$tool" >> "$LOG"
  if [ "$tool" = "list_apps" ]; then
    printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Notes\\",\\"windowTitle\\":\\"Notes\\"}}"}}]}}}}\n' "$id"
  elif [ "$tool" = "get_app_state" ]; then
    printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"App: Notes\\nWindow: Notes"}}]}}}}\n' "$id"
  else
    printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"ok"}}]}}}}\n' "$id"
  fi
  ;;
  esac
done
"#,
        log = log_file.display()
    );
    std::fs::write(&stub, script).unwrap();
    std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
    let prev = std::env::var_os("IMCODES_COMPUTER_USE_EXE");
    std::env::set_var("IMCODES_COMPUTER_USE_EXE", &stub);

    let driver = Arc::new(MockBatchKvmDriver::new());
    let plugin = Arc::new(crate::kvm::KvmPlugin::from_driver(Arc::clone(&driver) as Arc<dyn crate::kvm::driver::KvmDriver>));
    let mut mgr_inner = ComputerUseManager::new().with_kvm_plugin(Arc::clone(&plugin));
    mgr_inner.test_allow_headless_linux_ocu = true;
    let mgr = Arc::new(mgr_inner);

    let (_ws_tx, mut ws_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    plugin.on_authenticated(_ws_tx, auth_rx.clone());
    let _idle = tokio::time::timeout(Duration::from_secs(10), ws_rx.recv()).await.unwrap().unwrap();

    let hid_before = driver.hid_ops.lock().unwrap().len();
    let snap_before = driver.snap_calls.load(Ordering::Acquire);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_coexist_ab",
            "tool": "action_batch",
            "arguments": {
                "returnStateAfter": "none",
                "steps": [{ "tool": "click", "arguments": { "x": 10, "y": 10 } }]
            },
            "timeoutMs": 5000
        }),
        out_tx,
        auth_rx,
    )
    .await;
    let res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res["ok"], true, "{res}");
    assert_eq!(driver.hid_ops.lock().unwrap().len(), hid_before);
    assert_eq!(driver.snap_calls.load(Ordering::Acquire), snap_before);
    let desktop_log = std::fs::read_to_string(&log_file).unwrap();
    assert!(desktop_log.contains("click"), "expected desktop helper to receive click: {desktop_log}");

    if let Some(p) = prev {
        std::env::set_var("IMCODES_COMPUTER_USE_EXE", p);
    } else {
        std::env::remove_var("IMCODES_COMPUTER_USE_EXE");
    }
    plugin.on_disconnected().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
pub(super) async fn batch_safe_retries_wait_default_validation_and_kvm_execution() {
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    // 1. Constants parity with shared/computer-use.ts
    assert_eq!(COMPUTER_USE_BROWSER_WAIT_DEFAULT_MS, 5_000);
    assert_eq!(COMPUTER_USE_BROWSER_WAIT_MAX_MS, 10_000);
    assert_eq!(COMPUTER_USE_BATCH_STEP_RETRIES_MIN, 0);
    assert_eq!(COMPUTER_USE_BATCH_STEP_RETRIES_MAX, 3);
    assert_eq!(COMPUTER_USE_BATCH_SAFE_DEFAULT_RETRIES, 1);
    assert_eq!(COMPUTER_USE_BATCH_RETRY_DELAY_MIN_MS, 0);
    assert_eq!(COMPUTER_USE_BATCH_RETRY_DELAY_MAX_MS, 5_000);
    assert_eq!(COMPUTER_USE_BATCH_RETRY_DELAY_DEFAULT_MS, 500);

    // 2. Validation for stepRetries, steps[i].retries, and retryDelayMs on action_batch & browser_batch
    let ok_action = json!({
        "type": "computer.use",
        "correlationId": "corr_retry_ok_ab",
        "tool": "action_batch",
        "arguments": {
            "stepRetries": 2,
            "retryDelayMs": [50, 200],
            "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 }, "retries": 0 }]
        }
    });
    assert!(validate_computer_use_frame(&ok_action).is_ok());

    let ok_browser = json!({
        "type": "computer.use",
        "correlationId": "corr_retry_ok_bb",
        "tool": "browser_batch",
        "arguments": {
            "stepRetries": 1,
            "retryDelayMs": 250,
            "steps": [{ "tool": "browser_wait_for", "arguments": { "selector": "#ok" }, "retries": 3 }]
        }
    });
    assert!(validate_computer_use_frame(&ok_browser).is_ok());

    for bad in [json!(-1), json!(4), json!(1.5), json!("1"), json!(true)] {
        let ab = json!({
            "type": "computer.use",
            "correlationId": "corr_retry_bad_ab",
            "tool": "action_batch",
            "arguments": {
                "stepRetries": bad,
                "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }]
            }
        });
        assert_eq!(validate_computer_use_frame(&ab).unwrap_err().2, "invalid_stepRetries");

        let bb = json!({
            "type": "computer.use",
            "correlationId": "corr_retry_bad_bb",
            "tool": "browser_batch",
            "arguments": {
                "steps": [
                    { "tool": "browser_click", "arguments": { "selector": "#a" } },
                    { "tool": "browser_wait_for", "arguments": { "selector": "#b" }, "retries": bad }
                ]
            }
        });
        assert_eq!(validate_computer_use_frame(&bb).unwrap_err().2, "invalid_step_retries:1");
    }

    for bad_delay in [json!(-1), json!(5_001), json!(12.5), json!("500"), json!([]), json!([400, 100]), json!([0, 5_001])] {
        let ab = json!({
            "type": "computer.use",
            "correlationId": "corr_retry_bad_delay",
            "tool": "action_batch",
            "arguments": {
                "retryDelayMs": bad_delay,
                "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }]
            }
        });
        assert_eq!(validate_computer_use_frame(&ab).unwrap_err().2, "invalid_retryDelayMs");
    }

    // 3. Safe retry classification matrix (leading structured error code only)
    assert_eq!(extract_leading_batch_error_code("invalid_selector: #timeout["), "invalid_selector");
    assert_eq!(extract_leading_batch_error_code("Error: element_not_found: #foreground_dialog"), "element_not_found");
    assert_eq!(extract_leading_batch_error_code("auth_failed: KVM HID print authentication failed"), "auth_failed");
    assert_eq!(extract_leading_batch_error_code("page_exception: Error: element_not_found: fake"), "page_exception");
    assert!(is_cdp_timeout_batch_error("browser_cdp_timeout:Runtime.evaluate"));
    assert!(!is_cdp_timeout_batch_error("invalid_selector: #timeout["));
    assert!(!is_cdp_timeout_batch_error("page_exception: timeout"));
    assert_eq!(
        browser_cdp_exception_message(&json!({ "exception": { "description": "Error: invalid_selector: #timeout[\n    at x" } })),
        "invalid_selector: #timeout["
    );
    assert_eq!(
        browser_cdp_exception_message(&json!({ "exception": { "description": "Error: element_not_found: #foreground_dialog\n    at x" } })),
        "element_not_found: #foreground_dialog"
    );
    assert!(
        browser_cdp_exception_message(&json!({ "exception": { "description": "Error: handler threw element_not_found: #fake" } }))
            .starts_with("page_exception:")
    );

    assert_eq!(resolve_batch_step_max_retries("browser_wait_for", None, "wait_timeout:#x", None), 1);
    assert_eq!(resolve_batch_step_max_retries("browser_wait_for", Some(0), "wait_timeout:#x", None), 0);
    assert_eq!(resolve_batch_step_max_retries("browser_click", None, "element_not_found: #btn", None), 1);
    assert_eq!(resolve_batch_step_max_retries("browser_click", None, "Error: element_not_found: #foreground_dialog", None), 1);
    assert_eq!(resolve_batch_step_max_retries("browser_click", None, "page_exception: Error: element_not_found: #fake", None), 0);
    assert_eq!(resolve_batch_step_max_retries("click", None, "element_not_found: missing", None), 1);
    assert_eq!(resolve_batch_step_max_retries("click", None, "No app state is available", Some("no_app_state")), 1);
    assert_eq!(resolve_batch_step_max_retries("click", Some(0), "No app state is available", Some("no_app_state")), 0);
    assert_eq!(resolve_batch_step_max_retries("click", None, "hid_unavailable: injected", None), 0);
    assert_eq!(resolve_batch_step_max_retries("click", Some(2), "hid_unavailable: injected", None), 2);
    assert_eq!(resolve_batch_step_max_retries("browser_evaluate", None, "element_not_found: x", None), 0);
    assert_eq!(resolve_batch_step_max_retries("sleep", Some(3), "transient", None), 0);

    for hard_err in [
        "aborted",
        "cancelled",
        "authority_revoked",
        "auth_failed: KVM HID print authentication failed",
        "deadline_exceeded",
        "browser_timeout",
        "invalid_selector: bad",
        "invalid_selector: #timeout[",
        "window_changed:app:expected=A,actual=B",
        "unexpected_app:expected=A,actual=B",
        "foreground_context_unavailable",
        "stopOnWindowChange",
        "kvm_unavailable: link lost",
        "browser_cdp_not_connected",
        "url_required",
        "key_required",
    ] {
        assert!(is_hard_non_retryable_batch_error(hard_err, None), "expected hard non-retryable: {hard_err}");
        assert_eq!(resolve_batch_step_max_retries("click", Some(3), hard_err, None), 0);
        assert_eq!(resolve_batch_step_max_retries("browser_wait_for", Some(3), hard_err, None), 0);
    }

    // 4. KVM action_batch retry behavior (default 0 retries vs explicit retries: 1)
    let driver = Arc::new(MockBatchKvmDriver::new());
    driver.fail_on_hid_call.store(1, Ordering::Release);
    let plugin = Arc::new(crate::kvm::KvmPlugin::from_driver(
        Arc::clone(&driver) as Arc<dyn crate::kvm::driver::KvmDriver>,
    ));
    let mgr = Arc::new(ComputerUseManager::new().with_kvm_plugin(Arc::clone(&plugin)));
    let (ws_tx, mut ws_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    plugin.on_authenticated(ws_tx, auth_rx.clone());
    let _idle = tokio::time::timeout(Duration::from_secs(10), ws_rx.recv()).await.unwrap().unwrap();
    let conn_gen = plugin.current_conn_gen();
    let (_cancel_tx, mut cancel_rx) = watch::channel(0u64);

    // 4a. Side-effecting KVM click defaults to 0 retries (only 1 HID attempt)
    let args_default = json!({
        "returnStateAfter": "none",
        "retryDelayMs": 0,
        "steps": [{ "tool": "click", "arguments": { "x": 10, "y": 20 } }]
    });
    let (p_default, _) = run_ocu_action_batch(
        ActionBatchBackend::Kvm {
            manager: mgr.as_ref(),
            auth_rx: auth_rx.clone(),
            expected_conn_gen: Some(conn_gen),
        },
        args_default.as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(!p_default.ok);
    assert_eq!(driver.hid_ops.lock().unwrap().len(), 1);

    // 4b. Explicit retries: 1 retries KVM click and recovers on attempt 2
    driver.hid_ops.lock().unwrap().clear();
    driver.fail_on_hid_call.store(1, Ordering::Release);
    let args_explicit = json!({
        "returnStateAfter": "none",
        "retryDelayMs": 0,
        "steps": [{ "tool": "click", "arguments": { "x": 10, "y": 20 }, "retries": 1 }]
    });
    let (p_explicit, _) = run_ocu_action_batch(
        ActionBatchBackend::Kvm {
            manager: mgr.as_ref(),
            auth_rx: auth_rx.clone(),
            expected_conn_gen: Some(conn_gen),
        },
        args_explicit.as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(p_explicit.ok, "{:?}", p_explicit.error);
    // Attempt 1 failed on MouseMove (1 op); attempt 2 sent MouseMove + MouseDown + MouseUp (3 ops).
    assert_eq!(driver.hid_ops.lock().unwrap().len(), 4);
    let summary_val: Value = serde_json::from_str(p_explicit.content[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(summary_val["retriedSteps"], json!([{ "step": 0, "attempts": 2 }]));
    assert_eq!(summary_val["totalAttempts"], json!(2));

    // 4c. KVM authority loss / kvm_unavailable never retries even with retries: 3
    let (_lost_auth_tx, lost_auth_rx) = watch::channel(false);
    let args_lost = json!({
        "returnStateAfter": "none",
        "retryDelayMs": 0,
        "steps": [{ "tool": "click", "arguments": { "x": 10, "y": 20 }, "retries": 3 }]
    });
    driver.hid_ops.lock().unwrap().clear();
    let (p_lost, _) = run_ocu_action_batch(
        ActionBatchBackend::Kvm {
            manager: mgr.as_ref(),
            auth_rx: lost_auth_rx,
            expected_conn_gen: Some(conn_gen),
        },
        args_lost.as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(!p_lost.ok);
    assert_eq!(driver.hid_ops.lock().unwrap().len(), 0);
    let lost_summary: Value = serde_json::from_str(p_lost.content[0]["text"].as_str().unwrap()).unwrap();
    assert!(lost_summary.get("retriedSteps").is_none());

    // 4d. P0 #3: device-level KVM_ERROR_AUTH_FAILED while outer auth_rx=true never retries and stops subsequent steps
    driver.hid_ops.lock().unwrap().clear();
    driver.fail_on_hid_call.store(1, Ordering::Release);
    driver.auth_fail_on_hid_call.store(true, Ordering::Release);
    let args_auth_fail = json!({
        "returnStateAfter": "none",
        "retryDelayMs": 0,
        "steps": [
            { "tool": "click", "arguments": { "x": 10, "y": 20 }, "retries": 3 },
            { "tool": "click", "arguments": { "x": 30, "y": 40 } }
        ]
    });
    let (p_auth_fail, broken_auth_fail) = run_ocu_action_batch(
        ActionBatchBackend::Kvm {
            manager: mgr.as_ref(),
            auth_rx: auth_rx.clone(),
            expected_conn_gen: Some(conn_gen),
        },
        args_auth_fail.as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(!p_auth_fail.ok);
    assert!(broken_auth_fail);
    assert!(p_auth_fail.error.as_deref().unwrap_or("").contains(crate::kvm::KVM_ERROR_AUTH_FAILED));
    assert_eq!(driver.hid_ops.lock().unwrap().len(), 1);
    driver.auth_fail_on_hid_call.store(false, Ordering::Release);
    driver.fail_on_hid_call.store(0, Ordering::Release);

    // 4e. P0 #4: KVM explicit stopOnWindowChange: true (without expectedApp/Title) fails closed with foreground_context_unavailable
    driver.hid_ops.lock().unwrap().clear();
    let args_kvm_explicit_guard = json!({
        "returnStateAfter": "none",
        "stopOnWindowChange": true,
        "retryDelayMs": 0,
        "steps": [{ "tool": "click", "arguments": { "x": 10, "y": 20 }, "retries": 2 }]
    });
    let (p_kvm_guard, _) = run_ocu_action_batch(
        ActionBatchBackend::Kvm {
            manager: mgr.as_ref(),
            auth_rx: auth_rx.clone(),
            expected_conn_gen: Some(conn_gen),
        },
        args_kvm_explicit_guard.as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(!p_kvm_guard.ok);
    assert!(p_kvm_guard.error.as_deref().unwrap_or("").contains("foreground_context_unavailable"));
    assert_eq!(driver.hid_ops.lock().unwrap().len(), 0);

    // 4h. Legacy KVM with no expectedApp/Title and omitted stopOnWindowChange skips probe & succeeds
    driver.hid_ops.lock().unwrap().clear();
    let args_kvm_legacy = json!({
        "returnStateAfter": "none",
        "retryDelayMs": 0,
        "steps": [{ "tool": "click", "arguments": { "x": 10, "y": 20 } }]
    });
    let (p_kvm_legacy, _) = run_ocu_action_batch(
        ActionBatchBackend::Kvm {
            manager: mgr.as_ref(),
            auth_rx: auth_rx.clone(),
            expected_conn_gen: Some(conn_gen),
        },
        args_kvm_legacy.as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(p_kvm_legacy.ok, "{:?}", p_kvm_legacy.error);
    assert_eq!(driver.hid_ops.lock().unwrap().len(), 3);

    plugin.on_disconnected().await;

    // 4f & 4g. R3 P0 #1: KVM with expectedApp + omitted stopOnWindowChange detects title change; explicit false allows title change
    struct SequenceUiTransport {
        calls: Arc<std::sync::atomic::AtomicUsize>,
        titles: Vec<&'static str>,
    }
    impl crate::kvm::usb_ui_bridge::SerialBridgeTransport for SequenceUiTransport {
        fn device_label(&self) -> String {
            "/dev/ttyGS-r3".to_string()
        }
        fn roundtrip(
            &self,
            request_frame: &[u8],
            request_id: &str,
            _timeout: Duration,
        ) -> Result<imcodes_aikvm_bridge::protocol::BridgeResponse, crate::kvm::KvmError> {
            let line = request_frame.strip_suffix(b"\n").unwrap_or(request_frame);
            if let Ok(req) =
                imcodes_aikvm_bridge::protocol::decode_frame::<
                    imcodes_aikvm_bridge::protocol::BridgeRequest,
                >(line)
            {
                if req.op == imcodes_aikvm_bridge::protocol::OP_PING {
                    return Ok(imcodes_aikvm_bridge::protocol::BridgeResponse::ok_ping(
                        request_id.to_string(),
                        "windows",
                        true,
                        false,
                    ));
                }
            }
            let idx = self.calls.fetch_add(1, Ordering::AcqRel);
            let title = self.titles.get(idx).copied().unwrap_or(*self.titles.last().unwrap());
            Ok(imcodes_aikvm_bridge::protocol::BridgeResponse::ok_tree(
                request_id.to_string(),
                true,
                Some("Notes".to_string()),
                Some(title.to_string()),
                Some(100),
                imcodes_aikvm_bridge::protocol::UiNode {
                    role: "window".into(),
                    name: title.into(),
                    class_name: "NotesWnd".into(),
                    automation_id: String::new(),
                    pid: Some(100),
                    enabled: true,
                    focused: true,
                    offscreen: false,
                    bounds: None,
                    children: vec![],
                },
                imcodes_aikvm_bridge::protocol::TreeLimits::default(),
                false,
            ))
        }
    }
    let ui_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let kvm_driver2 = Arc::new(MockBatchKvmDriver::new());
    let mut plugin2_inner = crate::kvm::KvmPlugin::from_driver(
        Arc::clone(&kvm_driver2) as Arc<dyn crate::kvm::driver::KvmDriver>,
    );
    plugin2_inner.set_ui_bridge_for_test(Arc::new(
        crate::kvm::usb_ui_bridge::UsbUiBridgeClient::from_transport(Arc::new(
            SequenceUiTransport {
                calls: Arc::clone(&ui_calls),
                titles: vec!["Inbox", "Compose"],
            },
        )),
    ));
    let plugin2 = Arc::new(plugin2_inner);
    let mgr2 = Arc::new(ComputerUseManager::new().with_kvm_plugin(Arc::clone(&plugin2)));
    let (ws_tx2, mut ws_rx2) = mpsc::unbounded_channel();
    let (_auth_tx2, auth_rx2) = watch::channel(true);
    plugin2.on_authenticated(ws_tx2, auth_rx2.clone());
    let _idle2 = tokio::time::timeout(Duration::from_secs(10), ws_rx2.recv()).await.unwrap().unwrap();
    let conn_gen2 = plugin2.current_conn_gen();

    // 4f: expectedApp="Notes", stopOnWindowChange omitted -> Inbox then Compose stops with window_changed:title
    let args_title_chg = json!({
        "expectedApp": "Notes",
        "returnStateAfter": "none",
        "retryDelayMs": 0,
        "steps": [
            { "tool": "click", "arguments": { "x": 10, "y": 20 } },
            { "tool": "click", "arguments": { "x": 30, "y": 40 } }
        ]
    });
    let (p_tc, _) = run_ocu_action_batch(
        ActionBatchBackend::Kvm {
            manager: mgr2.as_ref(),
            auth_rx: auth_rx2.clone(),
            expected_conn_gen: Some(conn_gen2),
        },
        args_title_chg.as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(!p_tc.ok);
    assert!(p_tc.error.as_deref().unwrap_or("").contains("window_changed:title"), "{:?}", p_tc.error);
    assert_eq!(kvm_driver2.hid_ops.lock().unwrap().len(), 3); // only step 0 ran

    // 4g: expectedApp="Notes", explicit stopOnWindowChange=false -> Inbox then Compose succeeds
    ui_calls.store(0, Ordering::Release);
    kvm_driver2.hid_ops.lock().unwrap().clear();
    let args_allow_title = json!({
        "expectedApp": "Notes",
        "stopOnWindowChange": false,
        "returnStateAfter": "none",
        "retryDelayMs": 0,
        "steps": [
            { "tool": "click", "arguments": { "x": 10, "y": 20 } },
            { "tool": "click", "arguments": { "x": 30, "y": 40 } }
        ]
    });
    let (p_allow, _) = run_ocu_action_batch(
        ActionBatchBackend::Kvm {
            manager: mgr2.as_ref(),
            auth_rx: auth_rx2,
            expected_conn_gen: Some(conn_gen2),
        },
        args_allow_title.as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(p_allow.ok, "{:?}", p_allow.error);
    assert_eq!(kvm_driver2.hid_ops.lock().unwrap().len(), 6); // both steps ran

    plugin2.on_disconnected().await;

    // 5. Desktop action_batch retry behavior (element_not_found default 1, explicit 0 disables, window_changed never retries)
    #[cfg(unix)]
    {
    use std::os::unix::fs::PermissionsExt;
    let dir = std::env::temp_dir().join(format!(
        "imcodes-cu-retry-desk-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let count_file = dir.join("count.txt");
    let mode_file = dir.join("mode.txt");
    let stub = dir.join("fake-ocu-retry.sh");
    let script = format!(
        r#"#!/bin/sh
COUNT_FILE="{count}"
MODE_FILE="{mode}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
*'"method":"initialize"'*)
  printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":"2024-11-05","capabilities":{{}},"serverInfo":{{"name":"fake-retry-ocu","version":"1.0"}}}}}}\n' "$id"
  ;;
*'"method":"tools/call"'*)
  tool=$(printf '%s' "$line" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')
  mode=$(cat "$MODE_FILE" 2>/dev/null || echo "ok")
  if [ "$tool" = "list_apps" ]; then
    c=$(cat "$COUNT_FILE" 2>/dev/null || echo "0")
    if [ "$mode" = "slow_probe" ] && [ "$c" -ge 1 ]; then
      sleep 0.22
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Notes\\",\\"windowTitle\\":\\"Inbox\\"}}"}}]}}}}\n' "$id"
    elif {{ [ "$mode" = "win_change" ] || [ "$mode" = "no_state_win_change" ]; }} && [ "$c" -ge 1 ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"OtherApp\\",\\"windowTitle\\":\\"Hijack\\"}}"}}]}}}}\n' "$id"
    else
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Notes\\",\\"windowTitle\\":\\"Inbox\\"}}"}}]}}}}\n' "$id"
    fi
  elif [ "$tool" = "get_app_state" ]; then
    printf 'get_app_state\n' >> "${{COUNT_FILE}}.calls"
    if [ "$mode" = "no_state_refresh_fail" ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"isError":true,"content":[{{"type":"text","text":"state_refresh_failed"}}]}}}}\n' "$id"
    else
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"App: Notes\\nWindow: Inbox"}}]}}}}\n' "$id"
    fi
  else
    c=$(cat "$COUNT_FILE" 2>/dev/null || echo "0")
    c=$((c + 1))
    printf '%s' "$c" > "$COUNT_FILE"
    printf '%s\n' "$tool" >> "${{COUNT_FILE}}.calls"
    if [ "$mode" = "enotfound_once" ] && [ "$c" -eq 1 ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"isError":true,"content":[{{"type":"text","text":"element_not_found: missing button"}}]}}}}\n' "$id"
    elif [ "$mode" = "win_change" ] && [ "$c" -eq 1 ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"isError":true,"content":[{{"type":"text","text":"element_not_found: temp"}}]}}}}\n' "$id"
    elif [ "$mode" = "slow_probe" ] && [ "$c" -eq 1 ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"isError":true,"content":[{{"type":"text","text":"element_not_found: temp"}}]}}}}\n' "$id"
    elif [ "$mode" = "no_state_always" ] || [ "$mode" = "no_state_refresh_fail" ] || [ "$mode" = "no_state_win_change" ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"isError":true,"content":[{{"type":"text","text":"No app state is available"}}]}}}}\n' "$id"
    elif [ "$mode" = "no_state_once" ] && [ "$c" -eq 1 ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"isError":true,"content":[{{"type":"text","text":"No app state is available"}}]}}}}\n' "$id"
    else
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"ok"}}]}}}}\n' "$id"
    fi
  fi
  ;;
  esac
done
"#,
        count = count_file.display(),
        mode = mode_file.display()
    );
    std::fs::write(&stub, script).unwrap();
    std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();

    let mut client = OcuMcpClient::start_inner(
        stub,
        "owner_retry_desk".to_string(),
        None,
        #[cfg(target_os = "linux")]
        Some(LinuxDesktopContext {
            env: HashMap::new(),
            user: None,
            has_graphical_display: true,
        }),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
        true,
        None,
    )
    .await
    .expect("retry desktop stub starts");

    // 5a. element_not_found defaults to 1 retry and recovers
    std::fs::write(&count_file, "0").unwrap();
    std::fs::write(&mode_file, "enotfound_once").unwrap();
    let d_args_default = json!({
        "returnStateAfter": "none",
        "retryDelayMs": 0,
        "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }]
    });
    let (dp1, _) = run_ocu_action_batch(
        ActionBatchBackend::Desktop(&mut client),
        d_args_default.as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(dp1.ok, "{:?}", dp1.error);
    assert_eq!(std::fs::read_to_string(&count_file).unwrap().trim(), "2");

    // 5b. explicit retries: 0 disables default retry
    std::fs::write(&count_file, "0").unwrap();
    std::fs::write(&mode_file, "enotfound_once").unwrap();
    let d_args_zero = json!({
        "returnStateAfter": "none",
        "retryDelayMs": 0,
        "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 }, "retries": 0 }]
    });
    let (dp2, _) = run_ocu_action_batch(
        ActionBatchBackend::Desktop(&mut client),
        d_args_zero.as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(!dp2.ok);
    assert_eq!(std::fs::read_to_string(&count_file).unwrap().trim(), "1");

    // 5c. window change on retry aborts immediately without attempt 2
    std::fs::write(&count_file, "0").unwrap();
    std::fs::write(&mode_file, "win_change").unwrap();
    let d_args_wc = json!({
        "returnStateAfter": "none",
        "stopOnWindowChange": true,
        "retryDelayMs": 0,
        "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 }, "retries": 2 }]
    });
    let (dp3, _) = run_ocu_action_batch(
        ActionBatchBackend::Desktop(&mut client),
        d_args_wc.as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(!dp3.ok);
    assert!(dp3.error.as_deref().unwrap_or("").contains("window_changed"));
    assert_eq!(std::fs::read_to_string(&count_file).unwrap().trim(), "1");

    // 5d. P0 #2: No app state recovery respects retries: 0, retries: 1 (no 4x), refresh isError, and window change
    let calls_file = dir.join("count.txt.calls");
    std::fs::write(&count_file, "0").unwrap();
    std::fs::write(&calls_file, "").unwrap();
    std::fs::write(&mode_file, "no_state_always").unwrap();
    let d_ns0 = json!({
        "app": "Notes",
        "stopOnWindowChange": false,
        "returnStateAfter": "none",
        "retryDelayMs": 0,
        "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 }, "retries": 0 }]
    });
    let (dns0, _) = run_ocu_action_batch(
        ActionBatchBackend::Desktop(&mut client),
        d_ns0.as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(!dns0.ok);
    assert_eq!(std::fs::read_to_string(&calls_file).unwrap().lines().collect::<Vec<_>>(), vec!["click"]);

    std::fs::write(&count_file, "0").unwrap();
    std::fs::write(&calls_file, "").unwrap();
    std::fs::write(&mode_file, "no_state_always").unwrap();
    let d_ns1 = json!({
        "app": "Notes",
        "stopOnWindowChange": false,
        "returnStateAfter": "none",
        "retryDelayMs": 0,
        "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 }, "retries": 1 }]
    });
    let (dns1, _) = run_ocu_action_batch(
        ActionBatchBackend::Desktop(&mut client),
        d_ns1.as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(!dns1.ok);
    assert_eq!(
        std::fs::read_to_string(&calls_file).unwrap().lines().collect::<Vec<_>>(),
        vec!["click", "get_app_state", "click"]
    );
    let ns1_summary: Value = serde_json::from_str(dns1.content[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(ns1_summary["retriedSteps"], json!([{ "step": 0, "attempts": 2 }]));
    assert_eq!(ns1_summary["totalAttempts"], json!(2));

    std::fs::write(&count_file, "0").unwrap();
    std::fs::write(&calls_file, "").unwrap();
    std::fs::write(&mode_file, "no_state_once").unwrap();
    let d_ns_ok = json!({
        "app": "Notes",
        "stopOnWindowChange": false,
        "returnStateAfter": "none",
        "retryDelayMs": 0,
        "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }]
    });
    let (dns_ok, _) = run_ocu_action_batch(
        ActionBatchBackend::Desktop(&mut client),
        d_ns_ok.as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(dns_ok.ok, "{:?}", dns_ok.error);
    assert_eq!(
        std::fs::read_to_string(&calls_file).unwrap().lines().collect::<Vec<_>>(),
        vec!["click", "get_app_state", "click"]
    );

    std::fs::write(&count_file, "0").unwrap();
    std::fs::write(&calls_file, "").unwrap();
    std::fs::write(&mode_file, "no_state_refresh_fail").unwrap();
    let (dns_rf, _) = run_ocu_action_batch(
        ActionBatchBackend::Desktop(&mut client),
        d_ns_ok.as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(!dns_rf.ok);
    assert_eq!(
        std::fs::read_to_string(&calls_file).unwrap().lines().collect::<Vec<_>>(),
        vec!["click", "get_app_state"]
    );

    std::fs::write(&count_file, "0").unwrap();
    std::fs::write(&calls_file, "").unwrap();
    std::fs::write(&mode_file, "no_state_win_change").unwrap();
    let d_ns_wc = json!({
        "app": "Notes",
        "stopOnWindowChange": true,
        "returnStateAfter": "none",
        "retryDelayMs": 0,
        "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }]
    });
    let (dns_wc, _) = run_ocu_action_batch(
        ActionBatchBackend::Desktop(&mut client),
        d_ns_wc.as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(!dns_wc.ok);
    assert!(dns_wc.error.as_deref().unwrap_or("").contains("window_changed"));
    assert_eq!(
        std::fs::read_to_string(&calls_file).unwrap().lines().collect::<Vec<_>>(),
        vec!["click", "get_app_state"]
    );

    // 5e. P0 #4: slow foreground probe exhausting remaining margin (< 100ms) skips attempt 2
    std::fs::write(&count_file, "0").unwrap();
    std::fs::write(&calls_file, "").unwrap();
    std::fs::write(&mode_file, "slow_probe").unwrap();
    let d_slow = json!({
        "returnStateAfter": "none",
        "stopOnWindowChange": true,
        "retryDelayMs": 0,
        "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 }, "retries": 2 }]
    });
    let (dslow, _) = run_ocu_action_batch(
        ActionBatchBackend::Desktop(&mut client),
        d_slow.as_object().unwrap(),
        Instant::now() + Duration::from_millis(260),
        &mut cancel_rx,
    )
    .await
    .unwrap();
    assert!(!dslow.ok);
    assert!(dslow.timed_out);
    assert_eq!(std::fs::read_to_string(&count_file).unwrap().trim(), "1");

    client.close_with_reason("done").await;
    let _ = std::fs::remove_dir_all(&dir);
    }

    // 6. P0 #1 & P0 #5: real Rust mock CDP browser_batch retry paths + cancel during retry delay
    let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_ep = format!("ws://{}/devtools/page/retry", ws_listener.local_addr().unwrap());
    let bb_mode = Arc::new(std::sync::Mutex::new("ok".to_string()));
    let bb_wait_late_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let bb_inv_sel_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let bb_fg_dialog_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let bb_spoof_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let bb_zero_dl_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let bb_no_post_dl_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let bb_inflight_late_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let bb_mode_srv = Arc::clone(&bb_mode);
    let bb_wait_late_srv = Arc::clone(&bb_wait_late_calls);
    let bb_inv_sel_srv = Arc::clone(&bb_inv_sel_calls);
    let bb_fg_dialog_srv = Arc::clone(&bb_fg_dialog_calls);
    let bb_spoof_srv = Arc::clone(&bb_spoof_calls);
    let bb_zero_dl_srv = Arc::clone(&bb_zero_dl_calls);
    let bb_no_post_dl_srv = Arc::clone(&bb_no_post_dl_calls);
    let bb_inflight_late_srv = Arc::clone(&bb_inflight_late_calls);
    tokio::spawn(async move {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message;
        while let Ok((stream, _)) = ws_listener.accept().await {
            let bb_mode_srv = Arc::clone(&bb_mode_srv);
            let bb_wait_late_srv = Arc::clone(&bb_wait_late_srv);
            let bb_inv_sel_srv = Arc::clone(&bb_inv_sel_srv);
            let bb_fg_dialog_srv = Arc::clone(&bb_fg_dialog_srv);
            let bb_spoof_srv = Arc::clone(&bb_spoof_srv);
            let bb_zero_dl_srv = Arc::clone(&bb_zero_dl_srv);
            let bb_no_post_dl_srv = Arc::clone(&bb_no_post_dl_srv);
            let bb_inflight_late_srv = Arc::clone(&bb_inflight_late_srv);
            tokio::spawn(async move {
                let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else { return };
                while let Some(Ok(msg)) = ws.next().await {
                    if let Message::Text(txt) = msg {
                        let Ok(req) = serde_json::from_str::<Value>(&txt) else { continue };
                        let id = req["id"].as_u64().unwrap_or(0);
                        let method = req["method"].as_str().unwrap_or("");
                        let expr = req["params"]["expression"].as_str().unwrap_or("");
                        let reply = if method == "Page.navigate" {
                            let _ = ws.send(Message::Text(json!({ "id": id, "result": { "frameId": "f1", "loaderId": "l1" } }).to_string().into())).await;
                            let _ = ws.send(Message::Text(json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } }).to_string().into())).await;
                            continue;
                        } else if method == "Runtime.evaluate" {
                            if expr == "navigator.userAgent" {
                                json!({ "id": id, "result": { "result": { "value": "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36" } } })
                            } else if expr == "location.href" {
                                json!({ "id": id, "result": { "result": { "value": "about:blank" } } })
                            } else if expr == "'drain'" {
                                json!({ "id": id, "result": { "result": { "value": "drained" } } })
                            } else {
                                let bucket = if expr.contains("#late") {
                                    &bb_wait_late_srv
                                } else if expr.contains("#timeout[") {
                                    &bb_inv_sel_srv
                                } else if expr.contains("#foreground_dialog") {
                                    &bb_fg_dialog_srv
                                } else if expr.contains("#spoof") {
                                    &bb_spoof_srv
                                } else if expr.contains("#zero_deadline") {
                                    &bb_zero_dl_srv
                                } else if expr.contains("#no_post_deadline") {
                                    &bb_no_post_dl_srv
                                } else if expr.contains("#inflight_late") {
                                    &bb_inflight_late_srv
                                } else {
                                    panic!("unexpected Runtime.evaluate expression in mock CDP server: {expr}");
                                };
                                let n = bucket.fetch_add(1, Ordering::AcqRel) + 1;
                                let mode = bb_mode_srv.lock().unwrap().clone();
                                match mode.as_str() {
                                    "wait_once" => json!({ "id": id, "result": { "result": { "value": n >= 3 } } }),
                                    "wait_always_false" => json!({ "id": id, "result": { "result": { "value": false } } }),
                                    "wait_inflight_late" => {
                                        tokio::time::sleep(Duration::from_millis(140)).await;
                                        json!({ "id": id, "result": { "result": { "value": false } } })
                                    }
                                    "invalid_sel_timeout" => json!({ "id": id, "result": { "exceptionDetails": { "exception": { "description": "Error: invalid_selector: #timeout[" } } } }),
                                    "not_found_fg_once" if n == 1 => json!({ "id": id, "result": { "exceptionDetails": { "exception": { "description": "Error: element_not_found: #foreground_dialog" } } } }),
                                    "page_exc_spoof" => json!({ "id": id, "result": { "exceptionDetails": { "exception": { "description": "Error: boom element_not_found: #spoof" } } } }),
                                    _ => json!({ "id": id, "result": { "result": { "value": true } } }),
                                }
                            }
                        } else {
                            json!({ "id": id, "result": {} })
                        };
                        let _ = ws.send(Message::Text(reply.to_string().into())).await;
                    }
                }
            });
        }
    });
    let http_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http_base = format!("http://{}", http_listener.local_addr().unwrap());
    let ws_ep_srv = ws_ep.clone();
    tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        while let Ok((mut stream, _)) = http_listener.accept().await {
            let ws_ep = ws_ep_srv.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let body = if req.contains("/json/version") {
                    json!({ "User-Agent": "HeadlessChrome/130.0.0.0" })
                } else {
                    json!({ "webSocketDebuggerUrl": ws_ep })
                };
                let body_str = serde_json::to_string(&body).unwrap();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body_str.len(),
                    body_str
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    let bb_mgr = Arc::new(ComputerUseManager::new());
    let (bb_out_tx, mut bb_out_rx) = mpsc::unbounded_channel();
    bb_mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_bb_retry_open",
            "tool": "browser_open",
            "arguments": { "cdpEndpoint": http_base, "url": "https://bb-retry.test/", "returnSnapshotAfter": false },
            "timeoutMs": 3000
        }),
        bb_out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let open_res = tokio::time::timeout(Duration::from_secs(5), bb_out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(open_res["ok"], true, "{open_res}");

    // 6a. browser_wait_for timeout defaults to 1 retry and succeeds on attempt 2.
    //     With timeoutMs=130 & pollIntervalMs=80, attempt 1 sends at most 2 evals (t=0, t=80)
    //     and never enqueues a post-deadline eval at t=130; attempt 2 always reaches n>=3.
    *bb_mode.lock().unwrap() = "wait_once".to_string();
    bb_wait_late_calls.store(0, Ordering::Release);
    bb_mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_bb_wait_default",
            "tool": "browser_batch",
            "arguments": {
                "returnSnapshotAfter": false,
                "retryDelayMs": 20,
                "steps": [{ "tool": "browser_wait_for", "arguments": { "selector": "#late", "timeoutMs": 130, "pollIntervalMs": 80 } }]
            },
            "timeoutMs": 5000
        }),
        bb_out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let wb_res = tokio::time::timeout(Duration::from_secs(5), bb_out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(wb_res["ok"], true, "{wb_res}");
    let wb_summary: Value = serde_json::from_str(wb_res["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(wb_summary["retriedSteps"], json!([{ "step": 0, "attempts": 2 }]));
    assert_eq!(wb_summary["totalAttempts"], json!(2));

    // 6b. browser_wait_for explicit retries: 0 stops on attempt 1 with no post-deadline eval
    *bb_mode.lock().unwrap() = "wait_always_false".to_string();
    bb_wait_late_calls.store(0, Ordering::Release);
    bb_mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_bb_wait_zero",
            "tool": "browser_batch",
            "arguments": {
                "returnSnapshotAfter": false,
                "retryDelayMs": 20,
                "steps": [{ "tool": "browser_wait_for", "arguments": { "selector": "#late", "timeoutMs": 100, "pollIntervalMs": 60 }, "retries": 0 }]
            },
            "timeoutMs": 5000
        }),
        bb_out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let wz_res = tokio::time::timeout(Duration::from_secs(5), bb_out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(wz_res["ok"], false, "{wz_res}");
    assert!(wz_res["error"].as_str().unwrap_or("").contains("wait_timeout:#late"));
    let late_eval_count = bb_wait_late_calls.load(Ordering::Acquire);
    assert!(late_eval_count >= 1 && late_eval_count <= 2, "expected 1..=2 evals in 6b, got {late_eval_count}");

    // 6c. invalid_selector with #timeout[ never converts to wait_timeout and never retries even with retries: 3
    *bb_mode.lock().unwrap() = "invalid_sel_timeout".to_string();
    bb_inv_sel_calls.store(0, Ordering::Release);
    bb_mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_bb_inv_sel",
            "tool": "browser_batch",
            "arguments": {
                "returnSnapshotAfter": false,
                "retryDelayMs": 0,
                "steps": [{ "tool": "browser_wait_for", "arguments": { "selector": "#timeout[" }, "retries": 3 }]
            },
            "timeoutMs": 5000
        }),
        bb_out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let inv_res = tokio::time::timeout(Duration::from_secs(5), bb_out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(inv_res["ok"], false, "{inv_res}");
    assert!(inv_res["error"].as_str().unwrap_or("").contains("invalid_selector"));
    assert_eq!(bb_inv_sel_calls.load(Ordering::Acquire), 1);

    // 6d. element_not_found with #foreground_dialog defaults to 1 retry and recovers on attempt 2
    *bb_mode.lock().unwrap() = "not_found_fg_once".to_string();
    bb_fg_dialog_calls.store(0, Ordering::Release);
    bb_mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_bb_fg_retry",
            "tool": "browser_batch",
            "arguments": {
                "returnSnapshotAfter": false,
                "retryDelayMs": 0,
                "steps": [{ "tool": "browser_click", "arguments": { "selector": "#foreground_dialog" } }]
            },
            "timeoutMs": 5000
        }),
        bb_out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let fg_res = tokio::time::timeout(Duration::from_secs(5), bb_out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(fg_res["ok"], true, "{fg_res}");
    assert_eq!(bb_fg_dialog_calls.load(Ordering::Acquire), 2);

    // 6e. page_exception mentioning element_not_found in body does NOT retry by default
    *bb_mode.lock().unwrap() = "page_exc_spoof".to_string();
    bb_spoof_calls.store(0, Ordering::Release);
    bb_mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_bb_spoof",
            "tool": "browser_batch",
            "arguments": {
                "returnSnapshotAfter": false,
                "retryDelayMs": 0,
                "steps": [{ "tool": "browser_click", "arguments": { "selector": "#spoof" } }]
            },
            "timeoutMs": 5000
        }),
        bb_out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let sp_res = tokio::time::timeout(Duration::from_secs(5), bb_out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(sp_res["ok"], false, "{sp_res}");
    assert_eq!(bb_spoof_calls.load(Ordering::Acquire), 1);

    // 6g. Post-deadline enqueue prevention (run while mock CDP session is still open, before 6f cancels it):
    //     (1) Duration::ZERO sends 0 CDP frames;
    //     (2) browser_wait_for waking at wait_deadline sends no 3rd frame;
    //     (3) in-flight frame finishing late triggers no 2nd frame after wait_deadline.
    let zero_client = CdpClient::connect(&ws_ep, Duration::from_secs(2)).await.unwrap();
    let zero_err = eval_in_cdp_client(&zero_client, "#zero_deadline", Duration::ZERO).await.unwrap_err();
    assert_eq!(zero_err, "browser_cdp_timeout:Runtime.evaluate");
    let drain_val = eval_in_cdp_client(&zero_client, "'drain'", Duration::from_secs(2)).await.unwrap();
    assert_eq!(drain_val, json!("drained"));
    assert_eq!(bb_zero_dl_calls.load(Ordering::Acquire), 0);
    zero_client.close();

    *bb_mode.lock().unwrap() = "wait_always_false".to_string();
    bb_no_post_dl_calls.store(0, Ordering::Release);
    bb_mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_bb_no_post_dl",
            "tool": "browser_batch",
            "arguments": {
                "returnSnapshotAfter": false,
                "retryDelayMs": 0,
                "steps": [{ "tool": "browser_wait_for", "arguments": { "selector": "#no_post_deadline", "timeoutMs": 100, "pollIntervalMs": 60 }, "retries": 0 }]
            },
            "timeoutMs": 5000
        }),
        bb_out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let npd_res = tokio::time::timeout(Duration::from_secs(5), bb_out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(npd_res["ok"], false, "{npd_res}");
    assert!(npd_res["error"].as_str().unwrap_or("").contains("wait_timeout:#no_post_deadline"), "{npd_res}");
    bb_mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_bb_drain_npd",
            "tool": "browser_batch",
            "arguments": {
                "returnSnapshotAfter": false,
                "retryDelayMs": 0,
                "steps": [{ "tool": "browser_evaluate", "arguments": { "script": "'drain'" } }]
            },
            "timeoutMs": 5000
        }),
        bb_out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let dr1_res = tokio::time::timeout(Duration::from_secs(5), bb_out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(dr1_res["ok"], true, "{dr1_res}");
    let npd_count = bb_no_post_dl_calls.load(Ordering::Acquire);
    assert!(npd_count >= 1 && npd_count <= 2, "expected 1..=2 frames (no post-deadline 3rd frame), got {npd_count}; res={npd_res}");

    *bb_mode.lock().unwrap() = "wait_inflight_late".to_string();
    bb_inflight_late_calls.store(0, Ordering::Release);
    bb_mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_bb_inflight_late",
            "tool": "browser_batch",
            "arguments": {
                "returnSnapshotAfter": false,
                "retryDelayMs": 0,
                "steps": [{ "tool": "browser_wait_for", "arguments": { "selector": "#inflight_late", "timeoutMs": 100, "pollIntervalMs": 60 }, "retries": 0 }]
            },
            "timeoutMs": 5000
        }),
        bb_out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let ifl_res = tokio::time::timeout(Duration::from_secs(5), bb_out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(ifl_res["ok"], false, "{ifl_res}");
    assert!(ifl_res["error"].as_str().unwrap_or("").contains("wait_timeout:#inflight_late"), "{ifl_res}");
    bb_mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_bb_drain_inflight",
            "tool": "browser_batch",
            "arguments": {
                "returnSnapshotAfter": false,
                "retryDelayMs": 0,
                "steps": [{ "tool": "browser_evaluate", "arguments": { "script": "'drain'" } }]
            },
            "timeoutMs": 5000
        }),
        bb_out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let dr2_res = tokio::time::timeout(Duration::from_secs(5), bb_out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(dr2_res["ok"], true, "{dr2_res}");
    assert_eq!(bb_inflight_late_calls.load(Ordering::Acquire), 1);

    // 6f. cancel during retryDelayMs aborts cleanly with authority_revoked and no attempt 2
    *bb_mode.lock().unwrap() = "not_found_fg_once".to_string();
    bb_fg_dialog_calls.store(0, Ordering::Release);
    let t_cancel_start = Instant::now();
    let mgr_canc = Arc::clone(&bb_mgr);
    let out_canc = bb_out_tx.clone();
    let auth_canc = auth_rx.clone();
    let disp_task = tokio::spawn(async move {
        mgr_canc.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_rust_bb_cancel_retry",
                "tool": "browser_batch",
                "arguments": {
                    "returnSnapshotAfter": false,
                    "retryDelayMs": 1500,
                    "steps": [{ "tool": "browser_click", "arguments": { "selector": "#foreground_dialog" } }]
                },
                "timeoutMs": 5000
            }),
            out_canc,
            auth_canc,
        ).await;
    });
    for _ in 0..100 {
        if bb_fg_dialog_calls.load(Ordering::Acquire) >= 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(40)).await;
    let next_cancel = bb_mgr.cancel_tx.borrow().wrapping_add(1);
    let _ = bb_mgr.cancel_tx.send(next_cancel);
    disp_task.await.unwrap();
    let cc_res = tokio::time::timeout(Duration::from_secs(2), bb_out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(cc_res["ok"], false, "{cc_res}");
    assert!(cc_res["error"].as_str().unwrap_or("").contains("authority_revoked"), "{cc_res}");
    assert!(t_cancel_start.elapsed() < Duration::from_millis(1000));
    assert_eq!(bb_fg_dialog_calls.load(Ordering::Acquire), 1);

    bb_mgr.dispatch(
        json!({ "type": "computer.use", "correlationId": "corr_rust_bb_retry_close", "tool": "browser_close", "arguments": {}, "timeoutMs": 2000 }),
        bb_out_tx,
        auth_rx,
    ).await;
    let _ = tokio::time::timeout(Duration::from_secs(3), bb_out_rx.recv()).await;
}

#[tokio::test]
pub(super) async fn browser_press_enqueues_keyup_when_deadline_expires_after_keydown() {
    use std::future::Future;
    use std::task::{Context, Poll};

    fn make_fake_client() -> (CdpClient, mpsc::UnboundedReceiver<CdpCommand>) {
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let reader_task = tokio::spawn(std::future::pending::<()>());
        (CdpClient { cmd_tx, reader_task }, cmd_rx)
    }

    fn recv_key_event(cmd_rx: &mut mpsc::UnboundedReceiver<CdpCommand>, expected_type: &str) -> oneshot::Sender<Result<Value, String>> {
        match cmd_rx.try_recv().expect("expected queued CDP command") {
            CdpCommand::Call { method, params, resp_tx } => {
                assert_eq!(method, "Input.dispatchKeyEvent");
                assert_eq!(params["type"], expected_type, "params={params}");
                assert_eq!(params["key"], "Enter", "params={params}");
                resp_tx
            }
            CdpCommand::WaitEvent { method, .. } => {
                panic!("unexpected WaitEvent({method}) while expecting {expected_type}");
            }
        }
    }

    let waker = futures_util::task::noop_waker_ref();
    let mut cx = Context::from_waker(waker);

    // 1. Single browser_press (run_inner wrapped in timeout_at, matching production dispatch)
    let (single_client, mut single_rx) = make_fake_client();
    let mut single_ctrl = BrowserController {
        client: Some(single_client),
        ..BrowserController::default()
    };
    let cleanup_tracker = BrowserCleanupTracker::default();
    let mut single_args = Map::new();
    single_args.insert("key".to_string(), json!("Enter"));
    single_args.insert("returnSnapshotAfter".to_string(), json!(false));
    let single_deadline = Instant::now() + Duration::from_millis(30);
    let mut single_fut = Box::pin(tokio::time::timeout_at(
        tokio::time::Instant::from_std(single_deadline),
        single_ctrl.run_inner("browser_press", &single_args, single_deadline, None, &cleanup_tracker),
    ));
    assert!(matches!(single_fut.as_mut().poll(&mut cx), Poll::Pending));
    let single_kd_tx = recv_key_event(&mut single_rx, "keyDown");
    assert!(matches!(single_rx.try_recv(), Err(mpsc::error::TryRecvError::Empty)));
    // Confirm keyDown succeeded before deadline, then wait strictly past deadline before next poll.
    single_kd_tx.send(Ok(json!({}))).unwrap();
    let now = Instant::now();
    let past_single = single_deadline + Duration::from_millis(5);
    if past_single > now {
        tokio::time::sleep(past_single - now).await;
    }
    assert!(remaining_until(single_deadline).is_zero());
    let single_poll = single_fut.as_mut().poll(&mut cx);
    let single_ku_tx = recv_key_event(&mut single_rx, "keyUp");
    assert!(matches!(single_rx.try_recv(), Err(mpsc::error::TryRecvError::Empty)));
    match single_poll {
        Poll::Ready(Ok(Err((err, _)))) => {
            assert_eq!(err, "browser_cdp_timeout:Input.dispatchKeyEvent");
        }
        Poll::Ready(Err(_)) => {
            // timeout_at elapsed is also acceptable as long as keyUp was enqueued above.
        }
        other => panic!("expected timeout outcome after expired keyUp, got {other:?}"),
    }
    drop(single_ku_tx);

    // 2. Batch browser_press (run_browser_batch, rem_up == 0 after confirmed keyDown)
    let (batch_client, mut batch_rx) = make_fake_client();
    let batch_ctrl = BrowserController {
        client: Some(batch_client),
        ..BrowserController::default()
    };
    let (_cancel_tx, mut cancel_rx) = watch::channel(0u64);
    let batch_args: Map<String, Value> = serde_json::from_value(json!({
        "returnSnapshotAfter": false,
        "retryDelayMs": 0,
        "steps": [{
            "tool": "browser_press",
            "arguments": { "key": "Enter" },
            "retries": 0
        }]
    }))
    .unwrap();
    let batch_deadline = Instant::now() + Duration::from_millis(30);
    let mut batch_fut = Box::pin(batch_ctrl.run_browser_batch(&batch_args, batch_deadline, &mut cancel_rx));
    assert!(matches!(batch_fut.as_mut().poll(&mut cx), Poll::Pending));
    let batch_kd_tx = recv_key_event(&mut batch_rx, "keyDown");
    assert!(matches!(batch_rx.try_recv(), Err(mpsc::error::TryRecvError::Empty)));
    batch_kd_tx.send(Ok(json!({}))).unwrap();
    let now = Instant::now();
    let past_batch = batch_deadline + Duration::from_millis(5);
    if past_batch > now {
        tokio::time::sleep(past_batch - now).await;
    }
    assert!(remaining_until(batch_deadline).is_zero());
    let batch_poll = batch_fut.as_mut().poll(&mut cx);
    let batch_ku_tx = recv_key_event(&mut batch_rx, "keyUp");
    assert!(matches!(batch_rx.try_recv(), Err(mpsc::error::TryRecvError::Empty)));
    let (payload, cancelled) = match batch_poll {
        Poll::Ready(res) => res,
        Poll::Pending => tokio::time::timeout(Duration::from_secs(1), batch_fut.as_mut())
            .await
            .expect("batch browser_press should time out promptly after expired keyUp"),
    };
    assert!(!cancelled, "unexpected cancel: {payload:?}");
    assert!(!payload.ok, "expected failure payload: {payload:?}");
    assert!(
        payload.error.as_deref().unwrap_or("").contains("browser_cdp_timeout:Input.dispatchKeyEvent"),
        "unexpected batch error: {payload:?}"
    );
    drop(batch_ku_tx);

    // 3. Zero-budget Runtime.evaluate via eval_in_cdp_client still sends 0 frames.
    let (eval_client, mut eval_rx) = make_fake_client();
    let eval_err = eval_in_cdp_client(&eval_client, "1 + 1", Duration::ZERO).await.unwrap_err();
    assert_eq!(eval_err, "browser_cdp_timeout:Runtime.evaluate");
    assert!(matches!(eval_rx.try_recv(), Err(mpsc::error::TryRecvError::Empty)));

    // Drop pinned futures before tearing down parked fake reader tasks.
    drop(single_fut);
    drop(batch_fut);
    if let Some(c) = single_ctrl.client {
        c.close();
    }
    if let Some(c) = batch_ctrl.client {
        c.close();
    }
    eval_client.close();
}

