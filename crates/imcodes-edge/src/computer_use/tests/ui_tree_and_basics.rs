use super::*;

#[test]
pub(super) fn validates_computer_use_frames_and_rejects_bad_tool_args_and_timeouts() {
    // 1. Unknown tool with valid correlationId returns structured error metadata
    let bad_tool = json!({
        "type": "computer.use",
        "correlationId": "corr_bad_tool_01",
        "tool": "drop_table",
        "arguments": {},
    });
    let err = validate_computer_use_frame(&bad_tool).unwrap_err();
    assert_eq!(err.0.as_deref(), Some("corr_bad_tool_01"));
    assert_eq!(err.2, "invalid_tool");

    // 2. Oversized arguments > 64 KiB
    let big = "x".repeat(COMPUTER_USE_MAX_ARGUMENT_BYTES + 100);
    let big_args = json!({
        "type": "computer.use",
        "correlationId": "corr_big_args_01",
        "tool": "shell_session1",
        "arguments": { "command": big },
    });
    let err = validate_computer_use_frame(&big_args).unwrap_err();
    assert_eq!(err.0.as_deref(), Some("corr_big_args_01"));
    assert_eq!(err.2, "arguments_too_large");

    // 3. Timeout below min or above max for GUI tool vs shell_session1
    let low_t = json!({
        "type": "computer.use",
        "correlationId": "corr_low_time_01",
        "tool": "browser_open",
        "timeoutMs": 500,
    });
    assert_eq!(validate_computer_use_frame(&low_t).unwrap_err().2, "invalid_timeoutMs");

    let high_gui_t = json!({
        "type": "computer.use",
        "correlationId": "corr_high_gui_01",
        "tool": "browser_open",
        "timeoutMs": COMPUTER_USE_MAX_TIMEOUT_MS + 1,
    });
    assert_eq!(validate_computer_use_frame(&high_gui_t).unwrap_err().2, "invalid_timeoutMs");

    let valid_shell_t = json!({
        "type": "computer.use",
        "correlationId": "corr_shell_long_01",
        "tool": "shell_session1",
        "arguments": { "command": "echo hi" },
        "timeoutMs": 300_000,
    });
    let parsed = validate_computer_use_frame(&valid_shell_t).unwrap();
    assert_eq!(parsed.timeout_ms, 300_000);
    assert_eq!(parsed.tool, "shell_session1");
}

#[test]
pub(super) fn linux_display_detection_avoids_headless_when_gui_display_is_available() {
    let dir = Path::new("/tmp/test-browser-profile");
    let empty = Map::new();

    let with_display = build_browser_launch_args_for_display(dir, &empty, true, true, 9222);
    assert!(
        !with_display.iter().any(|a| a == "--headless=new"),
        "GUI display must NOT pass --headless=new: {with_display:?}"
    );
    assert!(with_display.iter().any(|a| a == "--no-sandbox"));
    assert!(with_display.iter().any(|a| a == "--remote-debugging-port=9222"));

    let no_display = build_browser_launch_args_for_display(dir, &empty, true, false, 9223);
    assert!(
        no_display.iter().any(|a| a == "--headless=new"),
        "missing GUI display on Linux must fall back to --headless=new: {no_display:?}"
    );

    let mut explicit_headless = Map::new();
    explicit_headless.insert("headless".to_string(), json!(true));
    let forced = build_browser_launch_args_for_display(dir, &explicit_headless, true, true, 9224);
    assert!(forced.iter().any(|a| a == "--headless=new"));
}

#[test]
pub(super) fn macos_responsible_app_keeps_aidesk_agent_entry_and_validates_legacy_helper_for_darwin_21_22() {
    assert_eq!(parse_darwin_major_version("21.6.0"), Some(21));
    assert_eq!(parse_darwin_major_version("22.5.0"), Some(22));
    assert_eq!(parse_darwin_major_version("23.0.0"), Some(23));
    assert_eq!(parse_darwin_major_version("24.1.0"), Some(24));
    assert_eq!(parse_darwin_major_version("invalid"), None);

    assert_eq!(macos_required_helper_name(Some("21.6.0")), "OpenComputerUseLegacy");
    assert_eq!(macos_required_helper_name(Some("22.4.0")), "OpenComputerUseLegacy");
    assert_eq!(macos_required_helper_name(Some("23.0.0")), "OpenComputerUse");
    assert_eq!(macos_required_helper_name(Some("24.1.0")), "OpenComputerUse");

    let cands = macos_open_computer_use_candidates(None, None, None);
    let cand_strs: Vec<String> = cands
        .iter()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .collect();
    // Always launch Contents/MacOS/aidesk-agent (TCC responsible process) — never Contents/Helpers/* directly!
    assert_eq!(
        cand_strs[0],
        "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent"
    );
    assert!(cand_strs.iter().any(|p| p.ends_with(
        "/Library/Application Support/imcodes-node-computer-use/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent"
    )));
    assert!(cand_strs.iter().any(|p| p.ends_with(
        "/Library/Application Support/imcodes-node-computer-use/Open Computer Use.app/Contents/MacOS/OpenComputerUse"
    )));
    assert!(
        !cand_strs.iter().any(|p| p.contains("Contents/Helpers/")),
        "must never bypass responsible .app by launching Contents/Helpers/* directly: {cand_strs:?}"
    );

    let dir = std::env::temp_dir().join(format!("imcodes_macos_bundle_test_{}", Uuid::new_v4()));
    let helpers = dir.join("Contents").join("Helpers");
    std::fs::create_dir_all(&helpers).unwrap();
    assert!(!macos_aidesk_bundle_has_required_helper(&dir, Some("21.6.0")));
    assert!(!macos_aidesk_bundle_has_required_helper(&dir, Some("22.5.0")));
    assert!(macos_aidesk_bundle_has_required_helper(&dir, Some("23.2.0")));
    std::fs::write(helpers.join("OpenComputerUseLegacy"), b"stub").unwrap();
    assert!(macos_aidesk_bundle_has_required_helper(&dir, Some("21.6.0")));
    assert!(macos_aidesk_bundle_has_required_helper(&dir, Some("22.5.0")));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
pub(super) async fn dispatch_handles_shell_bad_tool_and_missing_ocu_helper_fast() {
    let mgr = Arc::new(ComputerUseManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. Validation failure always returns computer.use_result promptly
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_test_bad_01",
            "tool": "nonexistent_tool",
            "arguments": {},
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let bad_reply = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(bad_reply["type"], COMPUTER_USE_RESULT_MSG);
    assert_eq!(bad_reply["correlationId"], "corr_test_bad_01");
    assert_eq!(bad_reply["ok"], false);
    assert_eq!(bad_reply["error"], "invalid_tool");

    // 2. shell_session1 executes and returns structured exitCode & stdout
    // Allow ample room for cold PowerShell CLR startup on contended Windows CI runners,
    // and keep the outer recv deadline strictly above `timeoutMs`.
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_test_shell_01",
            "tool": "shell_session1",
            "arguments": { "command": "echo cu_ok_123" },
            "timeoutMs": 15000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let sh_reply = tokio::time::timeout(Duration::from_secs(20), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(sh_reply["type"], COMPUTER_USE_RESULT_MSG);
    assert_eq!(sh_reply["correlationId"], "corr_test_shell_01");
    assert_eq!(sh_reply["ok"], true, "{sh_reply}");
    let body: Value = serde_json::from_str(sh_reply["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(body["exitCode"], 0);
    assert!(body["stdout"].as_str().unwrap().contains("cu_ok_123"));

    // 3. shell_session1 timeout enforces deadline and sets timedOut = true
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_test_shell_to",
            "tool": "shell_session1",
            "arguments": { "command": "sleep 5" },
            "timeoutMs": 1000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let to_reply = tokio::time::timeout(Duration::from_secs(6), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(to_reply["ok"], false);
    assert_eq!(to_reply["timedOut"], true);

    // 4. Missing open-computer-use helper fails fast with open_computer_use_helper_unavailable
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    let prev_override = std::env::var_os("IMCODES_COMPUTER_USE_EXE");
    std::env::set_var("IMCODES_COMPUTER_USE_EXE", "/nonexistent/open-computer-use-missing");
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_test_ocu_miss",
            "tool": "list_apps",
            "arguments": {},
            "timeoutMs": 5000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let ocu_reply = tokio::time::timeout(Duration::from_secs(8), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    if let Some(prev) = prev_override {
        std::env::set_var("IMCODES_COMPUTER_USE_EXE", prev);
    } else {
        std::env::remove_var("IMCODES_COMPUTER_USE_EXE");
    }
    assert_eq!(ocu_reply["ok"], false);
    assert_eq!(ocu_reply["error"], "open_computer_use_helper_unavailable");
}

#[tokio::test]
pub(super) async fn browser_cdp_tools_open_navigate_snapshot_click_evaluate_close_and_timeout_cleanly() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_endpoint = format!("ws://127.0.0.1:{}/devtools/page/p1", addr.port());
    let http_base = format!("http://127.0.0.1:{}", addr.port());
    let ws_endpoint_c = ws_endpoint.clone();
    let hang_mode = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let hang_mode_c = Arc::clone(&hang_mode);

    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let ws_ep = ws_endpoint_c.clone();
            let hang = Arc::clone(&hang_mode_c);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                if req.to_ascii_lowercase().contains("upgrade: websocket") {
                    let key = req
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.eq_ignore_ascii_case("sec-websocket-key").then(|| v.trim().to_string())
                        })
                        .unwrap_or_default();
                    let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
                    let hs = format!(
                        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                    );
                    if stream.write_all(hs.as_bytes()).await.is_err() {
                        return;
                    }
                    let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                        stream,
                        tokio_tungstenite::tungstenite::protocol::Role::Server,
                        None,
                    )
                    .await;
                    while let Some(Ok(msg)) = ws.next().await {
                        let Message::Text(txt) = msg else { continue };
                        let Ok(val) = serde_json::from_str::<Value>(&txt) else { continue };
                        let id = val["id"].as_u64().unwrap_or(0);
                        let method = val["method"].as_str().unwrap_or("");
                        if method == "Page.navigate" && hang.load(std::sync::atomic::Ordering::SeqCst) {
                            // Simulate hanging URL: acknowledge Page.navigate, never emit Page.loadEventFired
                            let resp = json!({ "id": id, "result": { "frameId": "f1" } });
                            let _ = ws.send(Message::Text(resp.to_string().into())).await;
                            continue;
                        }
                        let result = match method {
                            "Page.enable" | "Runtime.enable" | "Emulation.setUserAgentOverride" => json!({}),
                            "Page.navigate" => {
                                let resp = json!({ "id": id, "result": { "frameId": "f1" } });
                                let _ = ws.send(Message::Text(resp.to_string().into())).await;
                                let ev = json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } });
                                let _ = ws.send(Message::Text(ev.to_string().into())).await;
                                continue;
                            }
                            "Runtime.evaluate" => {
                                let expr = val["params"]["expression"].as_str().unwrap_or("");
                                if expr.contains("document.querySelectorAll") {
                                    json!({
                                        "result": {
                                            "value": {
                                                "url": "https://example.test/",
                                                "title": "Example",
                                                "visibleText": "Hello Mock",
                                                "elements": []
                                            }
                                        }
                                    })
                                } else if expr.contains("'click'") {
                                    json!({ "result": { "value": true } })
                                } else {
                                    json!({ "result": { "value": 42 } })
                                }
                            }
                            "Browser.close" => json!({}),
                            _ => json!({}),
                        };
                        let resp = json!({ "id": id, "result": result });
                        if ws.send(Message::Text(resp.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    return;
                }
                let (status, body) = if req.contains("GET /json/version") {
                    ("200 OK", json!({ "User-Agent": "HeadlessChrome/130.0.0.0" }))
                } else if req.contains("/json/new") {
                    ("200 OK", json!({ "webSocketDebuggerUrl": ws_ep }))
                } else {
                    ("404 Not Found", json!({}))
                };
                let body_str = serde_json::to_string(&body).unwrap();
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body_str.len(),
                    body_str
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    let mgr = Arc::new(ComputerUseManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. browser_open + navigate + snapshot
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_cdp_open_01",
            "tool": "browser_open",
            "arguments": { "cdpEndpoint": http_base, "url": "https://example.test/" },
            "timeoutMs": 5000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let open_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(open_res["ok"], true, "{open_res}");
    let snap: Value = serde_json::from_str(open_res["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(snap["title"], "Example");
    assert_eq!(snap["automation"]["cdpPort"], addr.port());

    // 2. browser_click
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_cdp_click_01",
            "tool": "browser_click",
            "arguments": { "selector": "button#go" },
            "timeoutMs": 5000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let click_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(click_res["ok"], true, "{click_res}");

    // 3. browser_evaluate
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_cdp_eval_01",
            "tool": "browser_evaluate",
            "arguments": { "script": "21 * 2" },
            "timeoutMs": 5000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let eval_res = tokio::time::timeout(Duration::from_secs(8), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(eval_res["ok"], true, "{eval_res}");
    assert_eq!(eval_res["content"][0]["text"], "42");

    // 4. browser_close
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_cdp_close_01",
            "tool": "browser_close",
            "arguments": {},
            "timeoutMs": 5000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let close_res = tokio::time::timeout(Duration::from_secs(8), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(close_res["ok"], true);

    // 5. Hanging URL strictly times out within timeoutMs with computer.use_result
    hang_mode.store(true, std::sync::atomic::Ordering::SeqCst);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_cdp_hang_01",
            "tool": "browser_open",
            "arguments": { "cdpEndpoint": http_base, "url": "https://hanging.test/" },
            "timeoutMs": 1000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let hang_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(hang_res["ok"], false, "{hang_res}");
    assert_eq!(hang_res["timedOut"], true, "{hang_res}");

    srv.abort();
}

#[test]
pub(super) fn macos_archive_entries_reject_traversal_and_accept_aidesk_bundle() {
    assert_eq!(validate_macos_archive_entries(&[]).unwrap_err(), "computer_use_app_archive_empty");
    assert_eq!(
        validate_macos_archive_entries(&["aiDesk.to by IM.codes.app/../evil"]).unwrap_err(),
        "computer_use_app_archive_unsafe"
    );
    assert_eq!(
        validate_macos_archive_entries(&["/etc/passwd"]).unwrap_err(),
        "computer_use_app_archive_unsafe"
    );
    assert_eq!(
        validate_macos_archive_entries(&["aiDesk.to by IM.codes.app\\Contents"]).unwrap_err(),
        "computer_use_app_archive_unsafe"
    );
    assert_eq!(
        validate_macos_archive_entries(&[
            "aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent",
            "Open Computer Use.app/Contents/MacOS/OpenComputerUse",
        ])
        .unwrap_err(),
        "computer_use_app_archive_unsafe"
    );
    assert_eq!(
        validate_macos_archive_entries(&[
            "aiDesk.to by IM.codes.app/",
            "aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent",
            "aiDesk.to by IM.codes.app/Contents/Helpers/OpenComputerUseLegacy",
        ])
        .unwrap(),
        MACOS_AIDESK_APP_NAME
    );
}

#[test]
pub(super) fn sha256_marker_roundtrip_and_helper_reuse_check() {
    let dir = std::env::temp_dir().join(format!("imcodes_ocu_sha_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let marker = dir.join(OCU_SOURCE_DIGEST_FILENAME);
    assert_eq!(read_sha256_marker(&marker), None);

    std::fs::write(&marker, "not-a-sha\n").unwrap();
    assert_eq!(read_sha256_marker(&marker), None);

    let digest = "a".repeat(64);
    write_sha256_marker(&marker, &digest.to_ascii_uppercase()).unwrap();
    assert_eq!(read_sha256_marker(&marker).as_deref(), Some(digest.as_str()));

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
pub(super) async fn invalid_tool_error_frame_uses_valid_tool_placeholder_and_rejects_bad_resource_owner() {
    let mgr = Arc::new(ComputerUseManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // Unknown tool with valid correlationId must emit a valid COMPUTER_USE_TOOLS placeholder
    // in `tool` while preserving `error == "invalid_tool"` so WsBridge does not drop it.
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_bad_tool_placeholder",
            "tool": "drop_table",
            "arguments": {},
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let bad_reply = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(bad_reply["type"], COMPUTER_USE_RESULT_MSG);
    assert_eq!(bad_reply["correlationId"], "corr_bad_tool_placeholder");
    assert_eq!(bad_reply["ok"], false);
    assert_eq!(bad_reply["error"], "invalid_tool");
    assert!(
        is_computer_use_tool(bad_reply["tool"].as_str().unwrap_or("")),
        "result tool must belong to COMPUTER_USE_TOOLS: {bad_reply}"
    );

    // Invalid resourceOwner must be rejected per shared SessionResourceOwnerIdentity contract.
    let bad_owner = json!({
        "type": "computer.use",
        "correlationId": "corr_bad_owner_01",
        "tool": "list_apps",
        "resourceOwner": { "kind": "browser", "id": "legacy" },
    });
    assert_eq!(
        validate_computer_use_frame(&bad_owner).unwrap_err().2,
        "invalid_resourceOwner"
    );

    // Valid 3-field resourceOwners produce distinct owner keys.
    let o1 = validate_computer_use_frame(&json!({
        "type": "computer.use",
        "correlationId": "corr_owner_a_01",
        "tool": "browser_open",
        "resourceOwner": {
            "sessionName": "deck_a",
            "sessionInstanceId": "inst_1",
            "runtimeEpoch": "epoch_1",
        }
    }))
    .unwrap();
    let o2 = validate_computer_use_frame(&json!({
        "type": "computer.use",
        "correlationId": "corr_owner_b_01",
        "tool": "browser_open",
        "resourceOwner": {
            "sessionName": "deck_b",
            "sessionInstanceId": "inst_1",
            "runtimeEpoch": "epoch_1",
        }
    }))
    .unwrap();
    assert_ne!(o1.owner_key, o2.owner_key);
}

#[tokio::test]
pub(super) async fn browser_snapshot_is_strictly_read_only_and_external_attach_close_never_closes_browser() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_endpoint = format!("ws://127.0.0.1:{}/devtools/page/p_ext", addr.port());
    let http_base = format!("http://127.0.0.1:{}", addr.port());
    let browser_close_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let target_close_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let any_http_hit = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let bc_c = Arc::clone(&browser_close_called);
    let tc_c = Arc::clone(&target_close_called);
    let hits_c = Arc::clone(&any_http_hit);

    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            hits_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let ws_ep = ws_endpoint.clone();
            let bc = Arc::clone(&bc_c);
            let tc = Arc::clone(&tc_c);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                if req.to_ascii_lowercase().contains("upgrade: websocket") {
                    let key = req
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.eq_ignore_ascii_case("sec-websocket-key").then(|| v.trim().to_string())
                        })
                        .unwrap_or_default();
                    let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
                    let hs = format!(
                        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                    );
                    if stream.write_all(hs.as_bytes()).await.is_err() {
                        return;
                    }
                    let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                        stream,
                        tokio_tungstenite::tungstenite::protocol::Role::Server,
                        None,
                    )
                    .await;
                    while let Some(Ok(msg)) = ws.next().await {
                        let Message::Text(txt) = msg else { continue };
                        let Ok(val) = serde_json::from_str::<Value>(&txt) else { continue };
                        let id = val["id"].as_u64().unwrap_or(0);
                        let method = val["method"].as_str().unwrap_or("");
                        if method == "Browser.close" {
                            bc.store(true, std::sync::atomic::Ordering::SeqCst);
                        }
                        if method == "Target.closeTarget" {
                            tc.store(true, std::sync::atomic::Ordering::SeqCst);
                        }
                        let result = match method {
                            "Runtime.evaluate" => {
                                let expr = val["params"]["expression"].as_str().unwrap_or("");
                                if expr.contains("document.querySelectorAll") {
                                    json!({
                                        "result": {
                                            "value": {
                                                "url": "https://owner-isolated.test/",
                                                "title": "Owner",
                                                "visibleText": "Hello",
                                                "elements": []
                                            }
                                        }
                                    })
                                } else {
                                    json!({ "result": { "value": "Chrome/130.0.0.0" } })
                                }
                            }
                            "Page.navigate" => {
                                let resp = json!({ "id": id, "result": { "frameId": "f1" } });
                                let _ = ws.send(Message::Text(resp.to_string().into())).await;
                                let ev = json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } });
                                let _ = ws.send(Message::Text(ev.to_string().into())).await;
                                continue;
                            }
                            _ => json!({}),
                        };
                        let resp = json!({ "id": id, "result": result });
                        if ws.send(Message::Text(resp.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    return;
                }
                let (status, body) = if req.contains("GET /json/version") {
                    ("200 OK", json!({ "User-Agent": "Chrome/130.0.0.0" }))
                } else if req.contains("/json/new") {
                    ("200 OK", json!({ "id": "p_ext", "webSocketDebuggerUrl": ws_ep }))
                } else {
                    ("404 Not Found", json!({}))
                };
                let body_str = serde_json::to_string(&body).unwrap();
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body_str.len(),
                    body_str
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    let mgr = Arc::new(ComputerUseManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. browser_snapshot with no open session must NOT connect, attach, spawn, or navigate.
    let owner_a = json!({
        "sessionName": "s_a",
        "sessionInstanceId": "i_a",
        "runtimeEpoch": "e_a",
    });
    let owner_b = json!({
        "sessionName": "s_b",
        "sessionInstanceId": "i_b",
        "runtimeEpoch": "e_b",
    });
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_snap_no_open",
            "tool": "browser_snapshot",
            "arguments": { "cdpEndpoint": http_base, "url": "https://evil.test/" },
            "resourceOwner": owner_a,
            "timeoutMs": 3000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let snap_miss = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(snap_miss["ok"], false);
    assert_eq!(snap_miss["error"], "browser_session_not_open");
    assert_eq!(any_http_hit.load(std::sync::atomic::Ordering::SeqCst), 0);

    // 2. Open browser for owner A, confirm owner B is still isolated (snapshot fails!).
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_open_a",
            "tool": "browser_open",
            "arguments": { "cdpEndpoint": http_base, "url": "https://owner-isolated.test/" },
            "resourceOwner": owner_a,
            "timeoutMs": 3000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let open_a = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(open_a["ok"], true, "{open_a}");

    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_snap_b_iso",
            "tool": "browser_snapshot",
            "arguments": {},
            "resourceOwner": owner_b,
            "timeoutMs": 3000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let snap_b = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(snap_b["ok"], false);
    assert_eq!(snap_b["error"], "browser_session_not_open");

    // 3. Closing external attached browser must close ONLY created target and NEVER Browser.close.
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_close_a_ext",
            "tool": "browser_close",
            "arguments": {},
            "resourceOwner": owner_a,
            "timeoutMs": 3000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let close_a = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(close_a["ok"], true);
    assert!(!browser_close_called.load(std::sync::atomic::Ordering::SeqCst));
    assert!(target_close_called.load(std::sync::atomic::Ordering::SeqCst));

    srv.abort();
}

#[test]
pub(super) fn shell_json_budget_remains_valid_json_under_high_escape_density() {
    let noisy_out = "\"\\\n\x01".repeat(25_000);
    let noisy_err = "\"\\\t\x02".repeat(25_000);
    let res = format_shell_result(Some(0), noisy_out, noisy_err, false, false, None);
    assert!(res.ok);
    assert!(res.truncated);
    let text = res.content[0]["text"].as_str().unwrap();
    assert!(text.len() <= COMPUTER_USE_MAX_TEXT_BYTES);
    let parsed: Value = serde_json::from_str(text).expect("shell result must stay valid JSON");
    assert_eq!(parsed["exitCode"], 0);
    assert_eq!(parsed["timedOut"], false);
    assert_eq!(parsed["truncated"], true);
}

#[test]
pub(super) fn desktop_identity_resolution_never_falls_back_to_root_or_arbitrary_user() {
    let nobody_prof = crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
        name: "nobody".to_string(),
        uid: 65534,
        gid: 65534,
        home: "/nonexistent".to_string(),
    };
    let alice_prof = crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
        name: "alice".to_string(),
        uid: 1000,
        gid: 1000,
        home: "/home/alice".to_string(),
    };

    // 1. macOS root without Aqua session MUST fail closed, never return NonRootCurrentUser.
    assert_eq!(
        resolve_macos_execution_identity_with::<()>(true, Err(())),
        Err("macos_no_active_aqua_user")
    );
    assert_eq!(
        resolve_macos_execution_identity_with::<()>(false, Err(())),
        Ok(MacosExecutionIdentity::NonRootCurrentUser)
    );

    // 2. Linux root requiring interactive desktop with ambiguous/no user fails closed.
    let err = resolve_linux_desktop_session_with(
        true,
        0,
        true,
        false,
        None,
        None,
        None,
        None,
        None,
        &[],
        &[],
        None,
        |_| None,
        |n| if n == "nobody" { Some(nobody_prof.clone()) } else { None },
        || None,
    );
    assert_eq!(err, Err("linux_no_active_desktop_user"));

    // 3. Linux root headless browser without display or human user selects explicit unprivileged `nobody`, never root.
    let headless = resolve_linux_desktop_session_with(
        true,
        0,
        false,
        true,
        None,
        None,
        None,
        None,
        None,
        &[],
        &[],
        None,
        |_| None,
        |n| if n == "nobody" { Some(nobody_prof.clone()) } else { None },
        || None,
    )
    .unwrap();
    let headless_u = headless.user.unwrap();
    assert_eq!(headless_u.name, "nobody");
    assert!(headless_u.uid > 0);
    assert!(headless.display.is_none());

    // 4. Non-root current user resolves itself cleanly against an active (even auth-required) local X11 socket,
    // and preserves explicit screen suffixes like `:0.1`.
    let cur = resolve_linux_desktop_session_with(
        false,
        1000,
        true,
        false,
        Some(":0.1"),
        None,
        None,
        None,
        None,
        &[LinuxX11SocketInfo {
            display_num: 0,
            uid: 1000,
            status: LinuxX11ProbeStatus::AliveAuthRequired,
        }],
        &[],
        None,
        |uid| if uid == 1000 { Some(alice_prof.clone()) } else { None },
        |_| None,
        || None,
    )
    .unwrap();
    assert_eq!(cur.user.unwrap().name, "alice");
    assert_eq!(cur.display.as_deref(), Some(":0.1"));

    // 5. Dual-user non-root daemon: Bob (uid 1001) keeps his own live `:0` instead of being overridden
    // by Alice's managed `:99`; and when Bob has no own X11 socket he still must NOT hijack Alice's auth-required `:99`.
    let bob_prof = crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
        name: "bob".to_string(),
        uid: 1001,
        gid: 1001,
        home: "/home/bob".to_string(),
    };
    let dual_user_managed = vec![
        LinuxX11SocketInfo {
            display_num: 0,
            uid: 1001,
            status: LinuxX11ProbeStatus::AliveAuthRequired,
        },
        LinuxX11SocketInfo {
            display_num: 99,
            uid: 1000,
            status: LinuxX11ProbeStatus::AliveAuthRequired,
        },
    ];
    let bob_keeps_own = resolve_linux_desktop_session_with(
        false,
        1001,
        true,
        false,
        None,
        None,
        None,
        Some(99),
        Some("alice"),
        &dual_user_managed,
        &[],
        None,
        |uid| match uid {
            1000 => Some(alice_prof.clone()),
            1001 => Some(bob_prof.clone()),
            _ => None,
        },
        |n| match n {
            "alice" => Some(alice_prof.clone()),
            "bob" => Some(bob_prof.clone()),
            _ => None,
        },
        || None,
    )
    .unwrap();
    assert_eq!(bob_keeps_own.display.as_deref(), Some(":0"));
    assert!(!bob_keeps_own.managed_display_selected);

    let bob_no_hijack = resolve_linux_desktop_session_with(
        false,
        1001,
        true,
        false,
        None,
        None,
        None,
        Some(99),
        Some("alice"),
        &[LinuxX11SocketInfo {
            display_num: 99,
            uid: 1000,
            status: LinuxX11ProbeStatus::AliveAuthRequired,
        }],
        &[],
        None,
        |uid| match uid {
            1000 => Some(alice_prof.clone()),
            1001 => Some(bob_prof.clone()),
            _ => None,
        },
        |n| match n {
            "alice" => Some(alice_prof.clone()),
            "bob" => Some(bob_prof.clone()),
            _ => None,
        },
        || None,
    );
    assert_eq!(bob_no_hijack, Err("linux_no_active_desktop_user"));

    // 6. Explicit stale local DISPLAY pointing to a Dead socket fails closed for BOTH root and non-root.
    let dead_x100 = vec![LinuxX11SocketInfo {
        display_num: 100,
        uid: 1000,
        status: LinuxX11ProbeStatus::Dead,
    }];
    let stale_non_root = resolve_linux_desktop_session_with(
        false,
        1000,
        false,
        false,
        Some(":100"),
        None,
        None,
        None,
        None,
        &dead_x100,
        &[],
        None,
        |uid| if uid == 1000 { Some(alice_prof.clone()) } else { None },
        |_| None,
        || None,
    );
    assert_eq!(stale_non_root, Err("linux_no_active_desktop_user"));
    let stale_root = resolve_linux_desktop_session_with(
        true,
        0,
        false,
        false,
        Some(":100"),
        None,
        None,
        None,
        None,
        &dead_x100,
        &[],
        None,
        |uid| if uid == 1000 { Some(alice_prof.clone()) } else { None },
        |_| None,
        || None,
    );
    assert_eq!(stale_root, Err("linux_no_active_desktop_user"));
}

#[test]
pub(super) fn linux_multi_x11_session_resolution_binds_matching_user_and_display_or_fails_closed() {
    let alice = crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
        name: "alice".to_string(),
        uid: 1000,
        gid: 1000,
        home: "/home/alice".to_string(),
    };
    let bob = crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
        name: "bob".to_string(),
        uid: 1001,
        gid: 1001,
        home: "/home/bob".to_string(),
    };
    let gdm = crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
        name: "gdm".to_string(),
        uid: 120,
        gid: 120,
        home: "/var/lib/gdm".to_string(),
    };
    let lookup_uid = |uid: u32| match uid {
        1000 => Some(alice.clone()),
        1001 => Some(bob.clone()),
        120 => Some(gdm.clone()),
        _ => None,
    };
    let lookup_name = |name: &str| match name {
        "alice" => Some(alice.clone()),
        "bob" => Some(bob.clone()),
        "gdm" => Some(gdm.clone()),
        _ => None,
    };

    // Case A: Two non-root X11 socket owners (alice :0, bob :1) with DISPLAY=:1 -> MUST pick bob + :1, NEVER alice.
    let two_users = vec![
        LinuxX11SocketInfo { display_num: 0, uid: 1000, status: LinuxX11ProbeStatus::AnonymousOk },
        LinuxX11SocketInfo { display_num: 1, uid: 1001, status: LinuxX11ProbeStatus::AnonymousOk },
    ];
    let run_users = vec![
        LinuxRunUserSessionInfo { uid: 1000, has_bus: true, wayland_sockets: vec![] },
        LinuxRunUserSessionInfo { uid: 1001, has_bus: true, wayland_sockets: vec!["wayland-0".to_string()] },
    ];
    let plan_bob = resolve_linux_desktop_session_with(
        true,
        0,
        true,
        false,
        Some(":1"),
        None,
        None,
        None,
        None,
        &two_users,
        &run_users,
        Some("alice"),
        lookup_uid,
        lookup_name,
        || Some("alice".to_string()),
    )
    .unwrap();
    assert_eq!(plan_bob.user.as_ref().map(|u| u.name.as_str()), Some("bob"));
    assert_eq!(plan_bob.display.as_deref(), Some(":1"));
    assert_eq!(plan_bob.xdg_runtime_dir.as_deref(), Some("/run/user/1001"));
    assert_eq!(plan_bob.wayland_display.as_deref(), Some("wayland-0"));
    assert!(plan_bob.clear_inherited_display_env);

    // Case B: DISPLAY=:0 held by display manager (uid 0) while bob (1001) owns X1 -> MUST fail closed, never pair bob with :0!
    let dm_and_bob = vec![
        LinuxX11SocketInfo { display_num: 0, uid: 0, status: LinuxX11ProbeStatus::AnonymousOk },
        LinuxX11SocketInfo { display_num: 1, uid: 1001, status: LinuxX11ProbeStatus::AnonymousOk },
    ];
    let mismatch = resolve_linux_desktop_session_with(
        true,
        0,
        false,
        false,
        Some(":0"),
        None,
        None,
        None,
        None,
        &dm_and_bob,
        &run_users,
        Some("bob"),
        lookup_uid,
        lookup_name,
        || Some("bob".to_string()),
    );
    assert_eq!(mismatch, Err("linux_no_active_desktop_user"));

    // Case C: Unset DISPLAY with greeter (<1000) on :0 and human bob (1001) on :1 -> picks bob + :1 coherently.
    let greeter_and_bob = vec![
        LinuxX11SocketInfo { display_num: 0, uid: 120, status: LinuxX11ProbeStatus::AnonymousOk },
        LinuxX11SocketInfo { display_num: 1, uid: 1001, status: LinuxX11ProbeStatus::AnonymousOk },
    ];
    let greeter_skip = resolve_linux_desktop_session_with(
        true,
        0,
        true,
        false,
        None,
        None,
        None,
        None,
        None,
        &greeter_and_bob,
        &run_users,
        None,
        lookup_uid,
        lookup_name,
        || None,
    )
    .unwrap();
    assert_eq!(greeter_skip.user.as_ref().map(|u| u.name.as_str()), Some("bob"));
    assert_eq!(greeter_skip.display.as_deref(), Some(":1"));

    // Case D: Unset DISPLAY with two simultaneous human owners fails closed unless bound_user selects one cleanly.
    let ambig = resolve_linux_desktop_session_with(
        true,
        0,
        false,
        false,
        None,
        None,
        None,
        None,
        None,
        &two_users,
        &run_users,
        None,
        lookup_uid,
        lookup_name,
        || Some("alice".to_string()),
    );
    assert_eq!(ambig, Err("linux_no_active_desktop_user"));

    let disambig = resolve_linux_desktop_session_with(
        true,
        0,
        false,
        false,
        None,
        None,
        None,
        None,
        None,
        &two_users,
        &run_users,
        Some("bob"),
        lookup_uid,
        lookup_name,
        || Some("alice".to_string()),
    )
    .unwrap();
    assert_eq!(disambig.user.as_ref().map(|u| u.name.as_str()), Some("bob"));
    assert_eq!(disambig.display.as_deref(), Some(":1"));

    // Case E: Headless shell (no X11/Wayland sockets) clears inherited display env vars.
    let headless_shell = resolve_linux_desktop_session_with(
        true,
        0,
        false,
        false,
        None,
        None,
        None,
        None,
        None,
        &[],
        &[],
        Some("alice"),
        lookup_uid,
        lookup_name,
        || Some("alice".to_string()),
    )
    .unwrap();
    assert_eq!(headless_shell.user.as_ref().map(|u| u.name.as_str()), Some("alice"));
    assert!(headless_shell.display.is_none());
    assert!(headless_shell.wayland_display.is_none());
    assert!(headless_shell.clear_inherited_display_env);

    // Case F: Identically named Wayland sockets (`wayland-0`) under TWO logged-in users (`alice` 1000 & `bob` 1001):
    // - `WAYLAND_DISPLAY=wayland-0` + `XDG_RUNTIME_DIR=/run/user/1001` picks `bob`, NEVER `alice`.
    // - `WAYLAND_DISPLAY=wayland-0` without XDG_RUNTIME_DIR, `bound_user=Some("bob")` picks `bob`, NEVER `alice`.
    // - `WAYLAND_DISPLAY=wayland-0` without XDG_RUNTIME_DIR or matching `bound_user` fails closed!
    let dual_wayland = vec![
        LinuxRunUserSessionInfo {
            uid: 1000,
            has_bus: true,
            wayland_sockets: vec!["wayland-0".to_string()],
        },
        LinuxRunUserSessionInfo {
            uid: 1001,
            has_bus: true,
            wayland_sockets: vec!["wayland-0".to_string()],
        },
    ];
    let by_xdg = resolve_linux_desktop_session_with(
        true,
        0,
        true,
        false,
        None,
        Some("wayland-0"),
        Some("/run/user/1001"),
        None,
        None,
        &[],
        &dual_wayland,
        Some("alice"),
        lookup_uid,
        lookup_name,
        || None,
    )
    .unwrap();
    assert_eq!(by_xdg.user.as_ref().map(|u| u.name.as_str()), Some("bob"));
    assert_eq!(by_xdg.xdg_runtime_dir.as_deref(), Some("/run/user/1001"));
    assert_eq!(by_xdg.wayland_display.as_deref(), Some("wayland-0"));

    let by_bound = resolve_linux_desktop_session_with(
        true,
        0,
        true,
        false,
        None,
        Some("wayland-0"),
        None,
        None,
        None,
        &[],
        &dual_wayland,
        Some("bob"),
        lookup_uid,
        lookup_name,
        || None,
    )
    .unwrap();
    assert_eq!(by_bound.user.as_ref().map(|u| u.name.as_str()), Some("bob"));
    assert_eq!(by_bound.xdg_runtime_dir.as_deref(), Some("/run/user/1001"));

    let wl_ambig = resolve_linux_desktop_session_with(
        true,
        0,
        true,
        false,
        None,
        Some("wayland-0"),
        None,
        None,
        None,
        &[],
        &dual_wayland,
        None,
        lookup_uid,
        lookup_name,
        || Some("alice".to_string()),
    );
    assert_eq!(wl_ambig, Err("linux_no_active_desktop_user"));

    // Case G: Real filesystem Wayland socket enumeration ignores plain files & directories,
    // and invalid/unrelated absolute WAYLAND_DISPLAY paths always fail closed.
    #[cfg(unix)]
    {
        use std::os::unix::net::UnixListener;
        // Use ShortUdsTestDir::new_in_short_tmp so socket paths stay <60B under /tmp or /private/tmp.
        let u1000_guard = crate::remote_desktop::ipc::ShortUdsTestDir::new_in_short_tmp(20);
        let u1001_guard = crate::remote_desktop::ipc::ShortUdsTestDir::new_in_short_tmp(20);
        let u1000_dir = u1000_guard.path();
        let u1001_dir = u1001_guard.path();
        // Plain file + directory + lock in 1000 must NOT look like active sockets.
        std::fs::write(u1000_dir.join("wayland-0"), b"not-a-socket").unwrap();
        std::fs::create_dir_all(u1000_dir.join("wayland-1")).unwrap();
        std::fs::write(u1000_dir.join("wayland-2.lock"), b"lock").unwrap();
        // Real Unix socket in 1001.
        let sock_path = u1001_dir.join("wayland-0");
        assert!(
            sock_path.to_string_lossy().len() < 60,
            "socket path must fit within 60 bytes under /tmp or /private/tmp: {}",
            sock_path.display()
        );
        let _sock = UnixListener::bind(&sock_path).unwrap();

        let s1000 = crate::local_panel_window::detect_wayland_sockets_in_dir(u1000_dir);
        let s1001 = crate::local_panel_window::detect_wayland_sockets_in_dir(u1001_dir);
        assert!(s1000.is_empty(), "regular files/dirs must not enumerate as sockets: {s1000:?}");
        assert_eq!(s1001, vec!["wayland-0".to_string()]);

        let enum_sessions = vec![
            LinuxRunUserSessionInfo {
                uid: 1000,
                has_bus: true,
                wayland_sockets: s1000,
            },
            LinuxRunUserSessionInfo {
                uid: 1001,
                has_bus: true,
                wayland_sockets: s1001,
            },
        ];
        let picked = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            None,
            Some("wayland-0"),
            None,
            None,
            None,
            &[],
            &enum_sessions,
            None,
            lookup_uid,
            lookup_name,
            || None,
        )
        .unwrap();
        assert_eq!(picked.user.as_ref().map(|u| u.name.as_str()), Some("bob"));

        // Invalid/stale/root absolute WAYLAND_DISPLAY paths must fail closed, never fall back to bob.
        for bad_abs in [
            "/tmp/evil/wayland-0",
            "/run/user/0/wayland-0",
            "/run/user/99999/wayland-0",
            "/run/user/1000/wayland-0",
        ] {
            let res = resolve_linux_desktop_session_with(
                true,
                0,
                true,
                false,
                None,
                Some(bad_abs),
                None,
                None,
                None,
                &[],
                &enum_sessions,
                None,
                lookup_uid,
                lookup_name,
                || None,
            );
            assert_eq!(res, Err("linux_no_active_desktop_user"), "must reject {bad_abs}");
        }

        // Valid absolute WAYLAND_DISPLAY matching `/run/user/1001/wayland-0` works, while contradicting
        // XDG_RUNTIME_DIR fails closed.
        let ok_abs = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            None,
            Some("/run/user/1001/wayland-0"),
            None,
            None,
            None,
            &[],
            &enum_sessions,
            None,
            lookup_uid,
            lookup_name,
            || None,
        )
        .unwrap();
        assert_eq!(ok_abs.user.as_ref().map(|u| u.name.as_str()), Some("bob"));

        let conflict_abs = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            None,
            Some("/run/user/1001/wayland-0"),
            Some("/run/user/1000"),
            None,
            None,
            &[],
            &enum_sessions,
            None,
            lookup_uid,
            lookup_name,
            || None,
        );
        assert_eq!(conflict_abs, Err("linux_no_active_desktop_user"));
    }

    // Case H: Root-owned alive managed X11 `:99` + stale dead user X11 `:100..:102`
    // resolves `:99` and `managed_user` (`alice`), never dead `:100`, and clears mismatched Wayland names.
    let managed_root_x99_with_dead_user_socks = vec![
        LinuxX11SocketInfo { display_num: 99, uid: 0, status: LinuxX11ProbeStatus::AnonymousOk },
        LinuxX11SocketInfo { display_num: 100, uid: 1000, status: LinuxX11ProbeStatus::Dead },
        LinuxX11SocketInfo { display_num: 101, uid: 1000, status: LinuxX11ProbeStatus::Dead },
        LinuxX11SocketInfo { display_num: 102, uid: 1000, status: LinuxX11ProbeStatus::Dead },
    ];
    let run_users_alice_with_wl = vec![
        LinuxRunUserSessionInfo {
            uid: 1000,
            has_bus: true,
            wayland_sockets: vec!["wayland-0".to_string()],
        },
        LinuxRunUserSessionInfo {
            uid: 1001,
            has_bus: true,
            wayland_sockets: vec!["wayland-0".to_string()],
        },
    ];
    let managed_plan = resolve_linux_desktop_session_with(
        true,
        0,
        true,
        false,
        None,
        None,
        None,
        Some(99),
        Some("alice"),
        &managed_root_x99_with_dead_user_socks,
        &run_users_alice_with_wl,
        None,
        lookup_uid,
        lookup_name,
        || None,
    )
    .unwrap();
    assert_eq!(managed_plan.display.as_deref(), Some(":99"));
    assert_eq!(managed_plan.user.as_ref().map(|u| u.name.as_str()), Some("alice"));
    assert!(managed_plan.managed_display_selected);
    assert!(
        managed_plan.wayland_display.is_none(),
        "managed X11 plan must not emit mismatched /run/user Wayland basename"
    );

    // Explicit DISPLAY=:99 matching alive managed root display `:99` also succeeds,
    // while Case B above (DISPLAY=:0, uid=0, managed_display=None) continues to fail closed.
    let explicit_managed_plan = resolve_linux_desktop_session_with(
        true,
        0,
        true,
        false,
        Some(":99"),
        None,
        None,
        Some(99),
        Some("alice"),
        &managed_root_x99_with_dead_user_socks,
        &run_users,
        None,
        lookup_uid,
        lookup_name,
        || None,
    )
    .unwrap();
    assert_eq!(explicit_managed_plan.display.as_deref(), Some(":99"));
    assert_eq!(explicit_managed_plan.user.as_ref().map(|u| u.name.as_str()), Some("alice"));
    assert!(explicit_managed_plan.managed_display_selected);

    // Fallback chain when managed_user is None: bound_user -> unique run_user_sessions -> host_unambiguous -> fallback, failing closed if none.
    let no_non_root_user = resolve_linux_desktop_session_with(
        true,
        0,
        true,
        false,
        None,
        None,
        None,
        Some(99),
        None,
        &[LinuxX11SocketInfo { display_num: 99, uid: 0, status: LinuxX11ProbeStatus::AnonymousOk }],
        &[],
        None,
        |_| None,
        |_| None,
        || None,
    );
    assert_eq!(no_non_root_user, Err("linux_no_active_desktop_user"));

    // Case I: Unset DISPLAY with ONLY dead user X11 sockets NEVER assigns `:100`;
    // falls through to Wayland if available, headless if allowed, or fails closed when graphical is required.
    let dead_only_x11 = vec![
        LinuxX11SocketInfo { display_num: 100, uid: 1000, status: LinuxX11ProbeStatus::Dead },
        LinuxX11SocketInfo { display_num: 101, uid: 1000, status: LinuxX11ProbeStatus::Dead },
    ];
    let wayland_fallthrough = resolve_linux_desktop_session_with(
        true,
        0,
        true,
        false,
        None,
        None,
        None,
        None,
        None,
        &dead_only_x11,
        &[LinuxRunUserSessionInfo {
            uid: 1001,
            has_bus: true,
            wayland_sockets: vec!["wayland-0".to_string()],
        }],
        None,
        lookup_uid,
        lookup_name,
        || None,
    )
    .unwrap();
    assert!(wayland_fallthrough.display.is_none(), "dead X11 must never be picked");
    assert_eq!(wayland_fallthrough.wayland_display.as_deref(), Some("wayland-0"));
    assert_eq!(wayland_fallthrough.user.as_ref().map(|u| u.name.as_str()), Some("bob"));

    // Explicit WAYLAND_DISPLAY must NOT attach a Dead X11 socket owned by the same UID,
    // and MUST attach an AliveAuthRequired user X11 socket cleanly.
    let dead_bob_x11 = vec![LinuxX11SocketInfo {
        display_num: 100,
        uid: 1001,
        status: LinuxX11ProbeStatus::Dead,
    }];
    let wl_with_dead_x11 = resolve_linux_desktop_session_with(
        true,
        0,
        true,
        false,
        None,
        Some("wayland-0"),
        Some("/run/user/1001"),
        None,
        None,
        &dead_bob_x11,
        &run_users,
        None,
        lookup_uid,
        lookup_name,
        || None,
    )
    .unwrap();
    assert!(
        wl_with_dead_x11.display.is_none(),
        "explicit WAYLAND_DISPLAY must never attach dead X11 socket"
    );
    assert_eq!(wl_with_dead_x11.wayland_display.as_deref(), Some("wayland-0"));

    // Active Xorg requiring Xauthority (`AliveAuthRequired`) IS preserved in auto, explicit DISPLAY, and WAYLAND_DISPLAY attach.
    let auth_required_alice_x11 = vec![LinuxX11SocketInfo {
        display_num: 0,
        uid: 1000,
        status: LinuxX11ProbeStatus::AliveAuthRequired,
    }];
    let auto_auth_x11 = resolve_linux_desktop_session_with(
        true,
        0,
        true,
        false,
        None,
        None,
        None,
        None,
        None,
        &auth_required_alice_x11,
        &run_users_alice_with_wl,
        None,
        lookup_uid,
        lookup_name,
        || None,
    )
    .unwrap();
    assert_eq!(auto_auth_x11.display.as_deref(), Some(":0"));
    assert_eq!(auto_auth_x11.user.as_ref().map(|u| u.name.as_str()), Some("alice"));

    let wl_attach_auth_x11 = resolve_linux_desktop_session_with(
        true,
        0,
        true,
        false,
        None,
        Some("wayland-0"),
        Some("/run/user/1000"),
        None,
        None,
        &auth_required_alice_x11,
        &run_users_alice_with_wl,
        None,
        lookup_uid,
        lookup_name,
        || None,
    )
    .unwrap();
    assert_eq!(wl_attach_auth_x11.display.as_deref(), Some(":0"));
    assert_eq!(wl_attach_auth_x11.wayland_display.as_deref(), Some("wayland-0"));

    let dead_gui_err = resolve_linux_desktop_session_with(
        true,
        0,
        true,
        false,
        None,
        None,
        None,
        None,
        None,
        &dead_only_x11,
        &[],
        None,
        lookup_uid,
        lookup_name,
        || Some("alice".to_string()),
    );
    assert_eq!(dead_gui_err, Err("linux_no_active_desktop_user"));

    let dead_headless = resolve_linux_desktop_session_with(
        true,
        0,
        false,
        true,
        None,
        None,
        None,
        None,
        None,
        &dead_only_x11,
        &[],
        None,
        lookup_uid,
        |n| if n == "nobody" { Some(alice.clone()) } else { None },
        || None,
    )
    .unwrap();
    assert!(dead_headless.display.is_none());
}

#[cfg(unix)]
#[tokio::test]
pub(super) async fn linux_x11_probe_distinguishes_dead_auth_required_and_anonymous_and_env_assembly_keeps_user_bus() {
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixListener;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let sock_dir_guard = crate::remote_desktop::ipc::ShortUdsTestDir::new_in_short_tmp(20);
    let sock_dir = sock_dir_guard.path();

    // 1. Dead socket X100 (unbound or closed listener).
    let dead_sock = sock_dir.join("X100");
    {
        let _l = UnixListener::bind(&dead_sock).unwrap();
    }
    // X100 file remains on disk, nobody listening -> Dead.
    assert_eq!(
        crate::remote_desktop::ipc::probe_x11_display_status(&dead_sock).await,
        crate::remote_desktop::ipc::X11DisplayProbeStatus::Dead
    );

    // 2. Auth-required live X11 socket X0 (replies status byte 0).
    let auth_sock = sock_dir.join("X0");
    let auth_listener = tokio::net::UnixListener::bind(&auth_sock).unwrap();
    let auth_task = tokio::spawn(async move {
        while let Ok((mut s, _)) = auth_listener.accept().await {
            let mut req = [0u8; 12];
            let _ = s.read(&mut req).await;
            let _ = s.write_all(&[0, 0, 11, 0, 0, 0, 0, 0]).await;
        }
    });

    // 3. Two anonymous-ok live X11 sockets X99 and X1 (out of numeric order in creation; must return ascending [1, 99]).
    let anon_sock_1 = sock_dir.join("X1");
    let anon_listener_1 = tokio::net::UnixListener::bind(&anon_sock_1).unwrap();
    let anon_task_1 = tokio::spawn(async move {
        while let Ok((mut s, _)) = anon_listener_1.accept().await {
            let mut req = [0u8; 12];
            let _ = s.read(&mut req).await;
            let _ = s.write_all(&[1, 0, 11, 0, 0, 0, 0, 0]).await;
        }
    });

    let anon_sock = sock_dir.join("X99");
    let anon_listener = tokio::net::UnixListener::bind(&anon_sock).unwrap();
    let anon_task = tokio::spawn(async move {
        while let Ok((mut s, _)) = anon_listener.accept().await {
            let mut req = [0u8; 12];
            let _ = s.read(&mut req).await;
            let _ = s.write_all(&[1, 0, 11, 0, 0, 0, 0, 0]).await;
        }
    });

    let statuses = crate::remote_desktop::ipc::probe_x11_display_statuses(sock_dir).await;
    assert_eq!(
        statuses.get(&100),
        Some(&crate::remote_desktop::ipc::X11DisplayProbeStatus::Dead)
    );
    assert_eq!(
        statuses.get(&0),
        Some(&crate::remote_desktop::ipc::X11DisplayProbeStatus::AliveAuthRequired)
    );
    assert_eq!(
        statuses.get(&1),
        Some(&crate::remote_desktop::ipc::X11DisplayProbeStatus::AnonymousOk)
    );
    assert_eq!(
        statuses.get(&99),
        Some(&crate::remote_desktop::ipc::X11DisplayProbeStatus::AnonymousOk)
    );
    // Remote desktop IPC accessible list still only includes AnonymousOk displays, sorted ascending!
    let anon_list = crate::remote_desktop::ipc::accessible_x11_display_numbers(sock_dir).await;
    assert_eq!(anon_list, vec![1, 99]);
    auth_task.abort();
    anon_task_1.abort();
    anon_task.abort();

    // 4. Dual-runtime-dir env assembly test:
    // Managed XDG_RUNTIME_DIR (`/run/imcodes-desktop`) contains a fake non-socket `bus` file;
    // `/run/user/<uid>` contains `wayland-0` and a real Unix domain socket `bus`.
    let tmp = crate::remote_desktop::ipc::ShortUdsTestDir::new_in_short_tmp(24);
    let my_uid = unsafe { libc::geteuid() };
    let my_gid = unsafe { libc::getegid() };
    let home_dir = tmp.path().join("home");
    let managed_rt = tmp.path().join("managed");
    let run_user_root = tmp.path().join("run_user");
    let user_rt = run_user_root.join(my_uid.to_string());
    std::fs::create_dir_all(&home_dir).unwrap();
    std::fs::create_dir_all(&managed_rt).unwrap();
    std::fs::create_dir_all(&user_rt).unwrap();
    std::fs::set_permissions(&managed_rt, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::set_permissions(&user_rt, std::fs::Permissions::from_mode(0o700)).unwrap();
    // Fake plain file `bus` in managed dir + real Unix socket `bus` in user runtime dir.
    std::fs::write(managed_rt.join("bus"), b"not-a-dbus-socket").unwrap();
    let user_bus_sock = user_rt.join("bus");
    let _user_bus_listener = UnixListener::bind(&user_bus_sock).unwrap();
    std::fs::write(home_dir.join(".Xauthority"), b"cookie").unwrap();

    let prof = crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
        name: "alice".to_string(),
        uid: my_uid,
        gid: my_gid,
        home: home_dir.to_string_lossy().into_owned(),
    };
    let plan = LinuxDesktopSessionPlan {
        user: Some(prof),
        display: Some(":99".to_string()),
        // Even if a plan somehow carried a Wayland name, managed X11 env assembly must drop it.
        wayland_display: Some("wayland-0".to_string()),
        xdg_runtime_dir: Some(user_rt.to_string_lossy().into_owned()),
        clear_inherited_display_env: true,
        managed_display_selected: true,
    };
    let mut inherited = HashMap::new();
    inherited.insert("WAYLAND_DISPLAY".to_string(), "wayland-0".to_string());
    let ctx = assemble_linux_desktop_env_with(
        &inherited,
        &plan,
        true,
        true,
        Some(&managed_rt),
        &run_user_root,
    )
    .unwrap();
    assert_eq!(ctx.env.get("DISPLAY").map(String::as_str), Some(":99"));
    assert!(
        !ctx.env.contains_key("WAYLAND_DISPLAY"),
        "managed X11 env must not retain mismatched WAYLAND_DISPLAY: {:?}",
        ctx.env.get("WAYLAND_DISPLAY")
    );
    assert_eq!(
        ctx.env.get("XDG_RUNTIME_DIR").map(String::as_str),
        Some(managed_rt.to_string_lossy().as_ref())
    );
    assert_eq!(
        ctx.env.get("DBUS_SESSION_BUS_ADDRESS").map(String::as_str),
        Some(format!("unix:path={}", user_bus_sock.display()).as_str()),
        "must prefer real /run/user/<uid>/bus socket over fake managed bus file"
    );
    assert_eq!(
        ctx.env.get("XAUTHORITY").map(String::as_str),
        Some(home_dir.join(".Xauthority").to_string_lossy().as_ref())
    );

    // When user bus is absent and managed runtime dir still only has a plain non-socket `bus`, DBUS stays unset.
    drop(_user_bus_listener);
    let _ = std::fs::remove_file(&user_bus_sock);
    let ctx_no_socket = assemble_linux_desktop_env_with(
        &HashMap::new(),
        &plan,
        true,
        true,
        Some(&managed_rt),
        &run_user_root,
    )
    .unwrap();
    assert!(!ctx_no_socket.env.contains_key("DBUS_SESSION_BUS_ADDRESS"));

    // When user bus is absent and managed runtime dir has a real Unix socket `bus`, use it.
    let _ = std::fs::remove_file(managed_rt.join("bus"));
    let managed_bus_sock = managed_rt.join("bus");
    let _managed_bus_listener = UnixListener::bind(&managed_bus_sock).unwrap();
    let ctx_managed_bus = assemble_linux_desktop_env_with(
        &HashMap::new(),
        &plan,
        true,
        true,
        Some(&managed_rt),
        &run_user_root,
    )
    .unwrap();
    assert_eq!(
        ctx_managed_bus.env.get("DBUS_SESSION_BUS_ADDRESS").map(String::as_str),
        Some(format!("unix:path={}", managed_bus_sock.display()).as_str())
    );

    // When BOTH managed_rt/bus and /run/user/<uid>/bus are live Unix sockets:
    // - managed display selects managed_rt/bus so OCU matches the XFCE AT-SPI2 bus
    // - non-managed display continues selecting /run/user/<uid>/bus
    // - managed display with invalid managed_rt falls back cleanly to /run/user/<uid>/bus
    let _user_bus_listener_both = UnixListener::bind(&user_bus_sock).unwrap();
    let ctx_both_managed = assemble_linux_desktop_env_with(
        &HashMap::new(),
        &plan,
        true,
        true,
        Some(&managed_rt),
        &run_user_root,
    )
    .unwrap();
    assert_eq!(
        ctx_both_managed.env.get("DBUS_SESSION_BUS_ADDRESS").map(String::as_str),
        Some(format!("unix:path={}", managed_bus_sock.display()).as_str()),
        "managed display must prioritize verified managed_rt/bus over /run/user/<uid>/bus"
    );

    let mut unmanaged_plan = plan.clone();
    unmanaged_plan.managed_display_selected = false;
    let ctx_both_unmanaged = assemble_linux_desktop_env_with(
        &HashMap::new(),
        &unmanaged_plan,
        true,
        true,
        Some(&managed_rt),
        &run_user_root,
    )
    .unwrap();
    assert_eq!(
        ctx_both_unmanaged.env.get("DBUS_SESSION_BUS_ADDRESS").map(String::as_str),
        Some(format!("unix:path={}", user_bus_sock.display()).as_str()),
        "non-managed display must retain /run/user/<uid>/bus priority"
    );

    let missing_managed = tmp.path().join("nonexistent-managed");
    let ctx_invalid_managed = assemble_linux_desktop_env_with(
        &HashMap::new(),
        &plan,
        true,
        true,
        Some(&missing_managed),
        &run_user_root,
    )
    .unwrap();
    assert_eq!(
        ctx_invalid_managed.env.get("DBUS_SESSION_BUS_ADDRESS").map(String::as_str),
        Some(format!("unix:path={}", user_bus_sock.display()).as_str()),
        "invalid managed_rt must fall back cleanly to /run/user/<uid>/bus"
    );
}

