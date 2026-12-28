use super::*;

#[cfg(target_os = "linux")]
#[tokio::test]
pub(super) async fn action_batch_enforces_fail_closed_early_stop_deadline_and_return_state_after() {
    use std::os::unix::fs::PermissionsExt;
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    let dir = std::env::temp_dir().join(format!("imcodes_ocu2_ab_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let log_file = dir.join("calls.log");
    let mode_file = dir.join("mode.txt");
    let active_app_file = dir.join("active_app.txt");
    let stub = dir.join("fake-ocu.sh");

    let script = format!(
        r#"#!/bin/sh
LOG="{log}"
MODE_FILE="{mode}"
APP_FILE="{app}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
*'"method":"initialize"'*)
  printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":"2024-11-05","capabilities":{{}},"serverInfo":{{"name":"fake-ocu","version":"1.0"}}}}}}\n' "$id"
  ;;
*'"method":"tools/call"'*)
  tool=$(printf '%s' "$line" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')
  printf '%s\n' "$tool" >> "$LOG"
  mode=$(cat "$MODE_FILE" 2>/dev/null || echo "normal")
  active=$(cat "$APP_FILE" 2>/dev/null || echo "Notes")
  if [ "$tool" = "list_apps" ]; then
    printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"%s\\",\\"windowTitle\\":\\"Main - %s\\"}}"}}]}}}}\n' "$id" "$active" "$active"
  elif [ "$tool" = "get_app_state" ]; then
    printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"App: %s\\nWindow: Main - %s\\n[0] button \\"Save\\""}}]}}}}\n' "$id" "$active" "$active"
  elif [ "$tool" = "click" ]; then
    if [ "$mode" = "switch_after_click" ]; then
      printf 'Terminal' > "$APP_FILE"
    fi
    if [ "$mode" = "fail_click" ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"isError":true,"content":[{{"type":"text","text":"element_missing"}}]}}}}\n' "$id"
    else
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"click completed"}}]}}}}\n' "$id"
    fi
  else
    printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"%s completed"}}]}}}}\n' "$id" "$tool"
  fi
  ;;
  esac
done
"#,
        log = log_file.display(),
        mode = mode_file.display(),
        app = active_app_file.display()
    );
    std::fs::write(&stub, script).unwrap();
    std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();

    let prev = std::env::var_os("IMCODES_COMPUTER_USE_EXE");
    std::env::set_var("IMCODES_COMPUTER_USE_EXE", &stub);

    let mut mgr_inner = ComputerUseManager::new();
    mgr_inner.test_allow_headless_linux_ocu = true;
    let mgr = Arc::new(mgr_inner);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // Case A: normal 3-step batch returns ok=true, stoppedEarly=false, trailing app_state
    std::fs::write(&mode_file, "normal").unwrap();
    std::fs::write(&active_app_file, "Notes").unwrap();
    std::fs::write(&log_file, "").unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_ab_case_a",
            "tool": "action_batch",
            "arguments": {
                "app": "Notes",
                "expectedApp": "Notes",
                "steps": [
                    { "tool": "click", "arguments": { "x": 10, "y": 10 } },
                    { "tool": "sleep", "arguments": { "ms": 15 } },
                    { "tool": "type_text", "arguments": { "text": "ok" } }
                ]
            },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_a = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_a["ok"], true, "{res_a}");
    let summary_a: Value = serde_json::from_str(res_a["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(summary_a["stoppedEarly"], false);
    assert_eq!(summary_a["completedSteps"], 3);
    let all_text_a: String = res_a["content"].as_array().unwrap().iter().filter_map(|i| i["text"].as_str()).collect::<Vec<_>>().join("\n");
    assert!(all_text_a.contains("App: Notes"), "{all_text_a}");

    // Case B: active window switches after step 0 -> step 1 (type_text) NEVER runs
    std::fs::write(&mode_file, "switch_after_click").unwrap();
    std::fs::write(&active_app_file, "Notes").unwrap();
    std::fs::write(&log_file, "").unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_ab_case_b",
            "tool": "action_batch",
            "arguments": {
                "app": "Notes",
                "stopOnWindowChange": true,
                "steps": [
                    { "tool": "click", "arguments": { "x": 10, "y": 10 } },
                    { "tool": "type_text", "arguments": { "text": "must-not-run" } }
                ]
            },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_b = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_b["ok"], false, "{res_b}");
    assert!(res_b["error"].as_str().unwrap().contains("window_changed"), "{res_b}");
    let log_b = std::fs::read_to_string(&log_file).unwrap();
    assert!(!log_b.contains("type_text"), "step 1 should not execute after window switch: {log_b}");
    let summary_b: Value = serde_json::from_str(res_b["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(summary_b["stoppedEarly"], true);
    assert_eq!(summary_b["completedSteps"], 1);
    assert_eq!(summary_b["failedStepIndex"], 1);

    // Case C: expectedApp mismatch before step 0 -> zero action steps execute
    std::fs::write(&mode_file, "normal").unwrap();
    std::fs::write(&active_app_file, "Safari").unwrap();
    std::fs::write(&log_file, "").unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_ab_case_c",
            "tool": "action_batch",
            "arguments": {
                "expectedApp": "Notes",
                "steps": [{ "tool": "click", "arguments": { "x": 5, "y": 5 } }]
            },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_c = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_c["ok"], false, "{res_c}");
    assert!(res_c["error"].as_str().unwrap().contains("unexpected_app"), "{res_c}");
    let log_c = std::fs::read_to_string(&log_file).unwrap();
    assert!(!log_c.contains("click"), "click must not run when expectedApp mismatches: {log_c}");

    // Case D: step failure stops batch fail-closed before subsequent steps
    std::fs::write(&mode_file, "fail_click").unwrap();
    std::fs::write(&active_app_file, "Notes").unwrap();
    std::fs::write(&log_file, "").unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_ab_case_d",
            "tool": "action_batch",
            "arguments": {
                "steps": [
                    { "tool": "click", "arguments": { "x": 1, "y": 1 } },
                    { "tool": "type_text", "arguments": { "text": "never" } }
                ]
            },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_d = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_d["ok"], false, "{res_d}");
    assert!(res_d["error"].as_str().unwrap().contains("element_missing"), "{res_d}");
    let log_d = std::fs::read_to_string(&log_file).unwrap();
    assert!(!log_d.contains("type_text"), "step after failed click must not run: {log_d}");

    // Case E: overall deadline truncates oversized batch sleep
    std::fs::write(&mode_file, "normal").unwrap();
    std::fs::write(&active_app_file, "Notes").unwrap();
    let t_dl = Instant::now();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_ab_case_e",
            "tool": "action_batch",
            "arguments": {
                "stopOnWindowChange": false,
                "steps": [{ "tool": "sleep", "arguments": { "ms": 2000 } }]
            },
            "timeoutMs": 1000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_e = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_e["ok"], false, "{res_e}");
    assert_eq!(res_e["timedOut"], true, "{res_e}");
    assert!(t_dl.elapsed() < Duration::from_millis(1700), "sleep should abort at deadline");

    // Case F: single-step click default vs returnStateAfter="app_state"
    std::fs::write(&log_file, "").unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_single_legacy",
            "tool": "click",
            "arguments": { "app": "Notes", "x": 10, "y": 10 },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_f1 = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_f1["ok"], true);
    assert_eq!(res_f1["content"].as_array().unwrap().len(), 1);
    assert_eq!(res_f1["content"][0]["text"], "click completed");

    std::fs::write(&log_file, "").unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_single_state_after",
            "tool": "click",
            "arguments": { "app": "Notes", "x": 10, "y": 10, "returnStateAfter": "app_state" },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_f2 = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_f2["ok"], true, "{res_f2}");
    let f2_text: String = res_f2["content"].as_array().unwrap().iter().filter_map(|i| i["text"].as_str()).collect::<Vec<_>>().join("\n");
    assert!(f2_text.contains("App: Notes"), "{f2_text}");

    mgr.cancel_all().await;
    if let Some(p) = prev {
        std::env::set_var("IMCODES_COMPUTER_USE_EXE", p);
    } else {
        std::env::remove_var("IMCODES_COMPUTER_USE_EXE");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
pub(super) async fn browser_batch_reuses_single_cdp_ws_and_stops_early_on_wait_timeout_plus_single_step_return_snapshot() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_endpoint = format!("ws://127.0.0.1:{}/devtools/page/p_batch", addr.port());
    let http_base = format!("http://127.0.0.1:{}", addr.port());
    let ws_connections = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let wait_ready = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let ops_log = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));

    let ws_c = ws_endpoint.clone();
    let wsc_c = Arc::clone(&ws_connections);
    let wr_c = Arc::clone(&wait_ready);
    let log_c = Arc::clone(&ops_log);

    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let ws_ep = ws_c.clone();
            let wsc = Arc::clone(&wsc_c);
            let wr = Arc::clone(&wr_c);
            let log = Arc::clone(&log_c);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                if req.to_ascii_lowercase().contains("upgrade: websocket") {
                    wsc.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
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
                        if method == "Page.navigate" {
                            let _ = ws.send(Message::Text(json!({ "id": id, "result": { "frameId": "f1" } }).to_string().into())).await;
                            let _ = ws.send(Message::Text(json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } }).to_string().into())).await;
                            continue;
                        }
                        let result = match method {
                            "Page.enable" | "Runtime.enable" | "Emulation.setUserAgentOverride" => json!({}),
                            "Page.navigate" => {
                                log.lock().unwrap().push("navigate".to_string());
                                let resp = json!({ "id": id, "result": { "frameId": "f1" } });
                                let _ = ws.send(Message::Text(resp.to_string().into())).await;
                                let ev = json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } });
                                let _ = ws.send(Message::Text(ev.to_string().into())).await;
                                continue;
                            }
                            "Input.dispatchKeyEvent" => {
                                let kind = val["params"]["type"].as_str().unwrap_or("");
                                log.lock().unwrap().push(format!("key:{kind}"));
                                json!({})
                            }
                            "Runtime.evaluate" => {
                                let expr = val["params"]["expression"].as_str().unwrap_or("");
                                if expr.contains("visibleText") && expr.contains("elements") {
                                    log.lock().unwrap().push("snapshot".to_string());
                                    json!({
                                        "result": {
                                            "value": {
                                                "url": "https://batch.test/",
                                                "title": "Batch Page",
                                                "visibleText": "Ready",
                                                "elements": []
                                            }
                                        }
                                    })
                                } else if expr.contains("hasVisibleText") {
                                    log.lock().unwrap().push("wait_check".to_string());
                                    json!({ "result": { "value": wr.load(std::sync::atomic::Ordering::SeqCst) } })
                                } else if expr.contains("'fill'") {
                                    log.lock().unwrap().push("fill".to_string());
                                    json!({ "result": { "value": true } })
                                } else if expr.contains("'click'") {
                                    log.lock().unwrap().push("click".to_string());
                                    json!({ "result": { "value": true } })
                                } else {
                                    log.lock().unwrap().push(format!("eval:{expr}"));
                                    json!({ "result": { "value": "done" } })
                                }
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

    // 1. Complete browser_batch over ONE single WebSocket connection + trailing snapshot
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_bb_ok_1",
            "tool": "browser_batch",
            "arguments": {
                "cdpEndpoint": http_base,
                "steps": [
                    { "tool": "browser_navigate", "arguments": { "url": "https://batch.test/" } },
                    { "tool": "browser_wait_for", "arguments": { "selector": "#ready", "timeoutMs": 300 } },
                    { "tool": "browser_fill", "arguments": { "selector": "#input", "value": "hello" } },
                    { "tool": "browser_click", "arguments": { "selector": "#go" } },
                    { "tool": "browser_press", "arguments": { "key": "Enter" } },
                    { "tool": "browser_evaluate", "arguments": { "script": "document.title" } }
                ]
            },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_1 = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_1["ok"], true, "{res_1}");
    assert_eq!(ws_connections.load(std::sync::atomic::Ordering::SeqCst), 1, "entire browser_batch must reuse single CDP WS");
    let summary_1: Value = serde_json::from_str(res_1["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(summary_1["completedSteps"], 6);
    assert_eq!(summary_1["stoppedEarly"], false);
    assert!(res_1["content"][1]["text"].as_str().unwrap().contains("Batch Page"));

    // 2. browser_wait_for timeout aborts fail-closed BEFORE browser_click runs
    ops_log.lock().unwrap().clear();
    wait_ready.store(false, std::sync::atomic::Ordering::SeqCst);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_bb_wait_timeout",
            "tool": "browser_batch",
            "arguments": {
                "steps": [
                    { "tool": "browser_wait_for", "arguments": { "selector": "#never", "timeoutMs": 120, "pollIntervalMs": 30 } },
                    { "tool": "browser_click", "arguments": { "selector": "#danger" } }
                ]
            },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_2 = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_2["ok"], false, "{res_2}");
    assert!(res_2["error"].as_str().unwrap().contains("wait_timeout"), "{res_2}");
    let logged_ops = ops_log.lock().unwrap().clone();
    assert!(!logged_ops.iter().any(|op| op == "click"), "click after wait timeout must never run: {logged_ops:?}");
    let summary_2: Value = serde_json::from_str(res_2["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(summary_2["stoppedEarly"], true);
    assert_eq!(summary_2["completedSteps"], 0);
    assert_eq!(summary_2["failedStepIndex"], 0);

    // 3. Single-step browser_click default vs returnSnapshotAfter=true (still reuses single WS!)
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_bclick_legacy",
            "tool": "browser_click",
            "arguments": { "selector": "#go" },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_3 = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_3["ok"], true);
    assert_eq!(res_3["content"].as_array().unwrap().len(), 1);

    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_bclick_snap",
            "tool": "browser_click",
            "arguments": { "selector": "#go", "returnSnapshotAfter": true },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_4 = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_4["ok"], true, "{res_4}");
    assert_eq!(res_4["content"].as_array().unwrap().len(), 2);
    assert!(res_4["content"][1]["text"].as_str().unwrap().contains("Batch Page"));
    assert_eq!(ws_connections.load(std::sync::atomic::Ordering::SeqCst), 1);

    mgr.cancel_all().await;
    srv.abort();
}

#[cfg(target_os = "linux")]
#[tokio::test]
pub(super) async fn action_batch_counterexamples_missing_identity_modal_target_conflict_retry_disconnect_and_post_app_state() {
    use std::os::unix::fs::PermissionsExt;
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    let dir = std::env::temp_dir().join(format!("imcodes_ocu2_ce_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let log_file = dir.join("calls.log");
    let list_mode_file = dir.join("list_mode.txt");
    let click_mode_file = dir.join("click_mode.txt");
    let type_mode_file = dir.join("type_mode.txt");
    let stub = dir.join("fake-ocu-ce.sh");

    let script = format!(
        r#"#!/bin/sh
LOG="{log}"
LMODE="{lmode}"
CMODE="{cmode}"
TMODE="{tmode}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
*'"method":"initialize"'*)
  printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":"2024-11-05","capabilities":{{}},"serverInfo":{{"name":"fake-ocu","version":"1.0"}}}}}}\n' "$id"
  ;;
*'"method":"tools/call"'*)
  tool=$(printf '%s' "$line" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')
  printf '%s:%s\n' "$tool" "$line" >> "$LOG"
  lmode=$(cat "$LMODE" 2>/dev/null || echo "notes_main")
  cmode=$(cat "$CMODE" 2>/dev/null || echo "normal")
  tmode=$(cat "$TMODE" 2>/dev/null || echo "normal")
  if [ "$tool" = "list_apps" ]; then
    if [ "$lmode" = "error" ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"isError":true,"content":[{{"type":"text","text":"list_apps_down"}}]}}}}\n' "$id"
    elif [ "$lmode" = "empty" ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[]}}}}\n' "$id"
    elif [ "$lmode" = "no_title" ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Notes\\"}}"}}]}}}}\n' "$id"
    elif [ "$lmode" = "notes_modal" ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Notes\\",\\"windowTitle\\":\\"Confirm Delete?\\"}}"}}]}}}}\n' "$id"
    elif [ "$lmode" = "calculator" ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Calculator\\",\\"windowTitle\\":\\"Calc\\"}}"}}]}}}}\n' "$id"
    elif [ "$lmode" = "terminal" ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Terminal\\",\\"windowTitle\\":\\"zsh\\"}}"}}]}}}}\n' "$id"
    else
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Notes\\",\\"windowTitle\\":\\"Inbox\\"}}"}}]}}}}\n' "$id"
    fi
  elif [ "$tool" = "get_app_state" ]; then
    if [ "$lmode" = "no_title" ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"App: Notes\\n[0] button \\"OK\\""}}]}}}}\n' "$id"
    elif [ "$cmode" = "retry_switch_to_terminal" ]; then
      printf 'terminal' > "$LMODE"
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"App: Terminal\\nWindow: zsh"}}]}}}}\n' "$id"
    elif printf '%s' "$line" | grep -q '"app":"Calculator"'; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"App: Calculator\\nWindow: Calc\\n[0] button \\"=\\""}}]}}}}\n' "$id"
    else
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"App: Notes\\nWindow: Inbox\\n[0] button \\"Save\\""}}]}}}}\n' "$id"
    fi
  elif [ "$tool" = "click" ]; then
    if [ "$cmode" = "json_ack" ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"ok\\":true}}"}}]}}}}\n' "$id"
    elif [ "$cmode" = "modal_after_click" ]; then
      printf 'notes_modal' > "$LMODE"
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"clicked"}}]}}}}\n' "$id"
    elif [ "$cmode" = "switch_to_calc_after_click" ]; then
      printf 'calculator' > "$LMODE"
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"clicked"}}]}}}}\n' "$id"
    elif [ "$cmode" = "retry_switch_to_terminal" ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"isError":true,"content":[{{"type":"text","text":"No app state is available"}}]}}}}\n' "$id"
    else
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"clicked"}}]}}}}\n' "$id"
    fi
  elif [ "$tool" = "type_text" ]; then
    if [ "$tmode" = "disconnect" ]; then
      exit 0
    fi
    printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"typed"}}]}}}}\n' "$id"
  else
    printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"%s completed"}}]}}}}\n' "$id" "$tool"
  fi
  ;;
  esac
done
"#,
        log = log_file.display(),
        lmode = list_mode_file.display(),
        cmode = click_mode_file.display(),
        tmode = type_mode_file.display()
    );
    std::fs::write(&stub, script).unwrap();
    std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();

    let prev = std::env::var_os("IMCODES_COMPUTER_USE_EXE");
    std::env::set_var("IMCODES_COMPUTER_USE_EXE", &stub);

    let mut mgr_inner = ComputerUseManager::new();
    mgr_inner.test_allow_headless_linux_ocu = true;
    let mgr = Arc::new(mgr_inner);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1a. list_apps returns isError or empty -> stops BEFORE step 0
    for mode in ["error", "empty"] {
        std::fs::write(&list_mode_file, mode).unwrap();
        std::fs::write(&click_mode_file, "normal").unwrap();
        std::fs::write(&type_mode_file, "normal").unwrap();
        std::fs::write(&log_file, "").unwrap();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": format!("corr_ce_1a_{mode}"),
                "tool": "action_batch",
                "arguments": { "app": "Notes", "stopOnWindowChange": true, "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }] },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        ).await;
        let res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res["ok"], false, "{res}");
        let summary: Value = serde_json::from_str(res["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(summary["stoppedEarly"], true);
        assert_eq!(summary["completedSteps"], 0);
        let log = std::fs::read_to_string(&log_file).unwrap();
        assert!(!log.contains("click:"), "must not click when list_apps={mode}: {log}");
    }

    // 1b. missing windowTitle while stopOnWindowChange=true -> stops BEFORE step 0
    std::fs::write(&list_mode_file, "no_title").unwrap();
    std::fs::write(&log_file, "").unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_ce_1b_notitle",
            "tool": "action_batch",
            "arguments": { "stopOnWindowChange": true, "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }] },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let res_1b = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_1b["ok"], false, "{res_1b}");
    assert!(res_1b["error"].as_str().unwrap().contains("missing_window_title"), "{res_1b}");
    assert!(!std::fs::read_to_string(&log_file).unwrap().contains("click:"));

    // 1c. same-app modal popup changes windowTitle after step 0 -> step 1 never executes
    std::fs::write(&list_mode_file, "notes_main").unwrap();
    std::fs::write(&click_mode_file, "modal_after_click").unwrap();
    std::fs::write(&log_file, "").unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_ce_1c_modal",
            "tool": "action_batch",
            "arguments": {
                "stopOnWindowChange": true,
                "steps": [
                    { "tool": "click", "arguments": { "x": 1, "y": 1 } },
                    { "tool": "press_key", "arguments": { "key": "Return" } }
                ]
            },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let res_1c = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_1c["ok"], false, "{res_1c}");
    assert!(res_1c["error"].as_str().unwrap().contains("window_changed:title"), "{res_1c}");
    let log_1c = std::fs::read_to_string(&log_file).unwrap();
    assert!(!log_1c.contains("press_key:"), "modal popup must abort before press_key: {log_1c}");

    // 1d. target conflict (args.app="Notes" vs active="Terminal") -> stops BEFORE step 0
    std::fs::write(&list_mode_file, "terminal").unwrap();
    std::fs::write(&click_mode_file, "normal").unwrap();
    std::fs::write(&log_file, "").unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_ce_1d_conflict",
            "tool": "action_batch",
            "arguments": { "app": "Notes", "stopOnWindowChange": true, "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }] },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let res_1d = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_1d["ok"], false, "{res_1d}");
    assert!(res_1d["error"].as_str().unwrap().contains("unexpected_app"), "{res_1d}");
    assert!(!std::fs::read_to_string(&log_file).unwrap().contains("click:"));

    // 1e. No app state retry re-verifies foreground guard before re-clicking
    std::fs::write(&list_mode_file, "notes_main").unwrap();
    std::fs::write(&click_mode_file, "retry_switch_to_terminal").unwrap();
    std::fs::write(&log_file, "").unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_ce_1e_retry",
            "tool": "action_batch",
            "arguments": { "app": "Notes", "stopOnWindowChange": true, "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }] },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let res_1e = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_1e["ok"], false, "{res_1e}");
    let log_1e = std::fs::read_to_string(&log_file).unwrap();
    assert_eq!(log_1e.matches("click:").count(), 1, "retry click must be blocked after foreground switched: {log_1e}");

    // 4. Mid-batch helper disconnect on step 1 -> preserves completedSteps=1, failedStepIndex=1, step 2 not executed
    std::fs::write(&list_mode_file, "notes_main").unwrap();
    std::fs::write(&click_mode_file, "normal").unwrap();
    std::fs::write(&type_mode_file, "disconnect").unwrap();
    std::fs::write(&log_file, "").unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_ce_4_disconnect",
            "tool": "action_batch",
            "arguments": {
                "steps": [
                    { "tool": "click", "arguments": { "x": 1, "y": 1 } },
                    { "tool": "type_text", "arguments": { "text": "drop" } },
                    { "tool": "press_key", "arguments": { "key": "Return" } }
                ]
            },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let res_4 = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_4["ok"], false, "{res_4}");
    let summary_4: Value = serde_json::from_str(res_4["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(summary_4["stoppedEarly"], true);
    assert_eq!(summary_4["completedSteps"], 1);
    assert_eq!(summary_4["failedStepIndex"], 1);
    assert!(!std::fs::read_to_string(&log_file).unwrap().contains("press_key:"));

    // 6a. Single-step click returning bare {"ok":true} JSON ack with returnStateAfter="app_state" still fetches get_app_state
    std::fs::write(&list_mode_file, "notes_main").unwrap();
    std::fs::write(&click_mode_file, "json_ack").unwrap();
    std::fs::write(&type_mode_file, "normal").unwrap();
    std::fs::write(&log_file, "").unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_ce_6a_json_ack",
            "tool": "click",
            "arguments": { "app": "Notes", "x": 1, "y": 1, "returnStateAfter": "app_state" },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let res_6a = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_6a["ok"], true, "{res_6a}");
    let text_6a: String = res_6a["content"].as_array().unwrap().iter().filter_map(|i| i["text"].as_str()).collect::<Vec<_>>().join("\n");
    assert!(text_6a.contains("App: Notes"), "must fetch get_app_state after bare json ok ack: {text_6a}");

    // 6b. Final-step focus transition Notes -> Calculator fetches trailing Calculator state instead of stale Notes
    std::fs::write(&list_mode_file, "notes_main").unwrap();
    std::fs::write(&click_mode_file, "switch_to_calc_after_click").unwrap();
    std::fs::write(&log_file, "").unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_ce_6b_post_app",
            "tool": "action_batch",
            "arguments": { "stopOnWindowChange": true, "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }] },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let res_6b = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_6b["ok"], true, "{res_6b}");
    let text_6b: String = res_6b["content"].as_array().unwrap().iter().filter_map(|i| i["text"].as_str()).collect::<Vec<_>>().join("\n");
    assert!(text_6b.contains("App: Calculator"), "trailing app_state must target post-batch foreground app: {text_6b}");

    mgr.cancel_all().await;
    if let Some(p) = prev {
        std::env::set_var("IMCODES_COMPUTER_USE_EXE", p);
    } else {
        std::env::remove_var("IMCODES_COMPUTER_USE_EXE");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
pub(super) async fn browser_batch_oversized_chinese_eval_before_early_stop_stays_valid_parseable_json() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_endpoint = format!("ws://127.0.0.1:{}/devtools/page/p_big", addr.port());
    let http_base = format!("http://127.0.0.1:{}", addr.port());
    let ws_c = ws_endpoint.clone();

    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let ws_ep = ws_c.clone();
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
                        if method == "Page.navigate" {
                            let _ = ws.send(Message::Text(json!({ "id": id, "result": { "frameId": "f1" } }).to_string().into())).await;
                            let _ = ws.send(Message::Text(json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } }).to_string().into())).await;
                            continue;
                        }
                        let result = match method {
                            "Runtime.evaluate" => {
                                let expr = val["params"]["expression"].as_str().unwrap_or("");
                                if expr.contains("hasVisibleText") {
                                    json!({ "result": { "value": false } })
                                } else if expr.contains("visibleText") {
                                    json!({ "result": { "value": { "url": "https://b.test/", "title": "Big", "visibleText": "OK", "elements": [] } } })
                                } else if expr.contains("bigUtf8") {
                                    let huge = "中文状态输出".repeat(55_000);
                                    json!({ "result": { "value": huge } })
                                } else {
                                    json!({ "result": { "value": "HeadlessChrome/130.0.0.0" } })
                                }
                            }
                            _ => json!({}),
                        };
                        let _ = ws.send(Message::Text(json!({ "id": id, "result": result }).to_string().into())).await;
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

    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_bb_huge_utf8",
            "tool": "browser_batch",
            "arguments": {
                "cdpEndpoint": http_base,
                "steps": [
                    { "tool": "browser_evaluate", "arguments": { "script": "bigUtf8()" } },
                    { "tool": "browser_wait_for", "arguments": { "selector": "#missing", "timeoutMs": 120, "pollIntervalMs": 30 } }
                ]
            },
            "timeoutMs": 5000
        }),
        out_tx,
        auth_rx,
    ).await;
    let res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res["ok"], false, "{res}");
    assert_eq!(res["truncated"], true, "{res}");
    let parsed: Value = serde_json::from_str(res["content"][0]["text"].as_str().unwrap()).expect("summary JSON must remain valid parseable JSON");
    assert_eq!(parsed["stoppedEarly"], true);
    assert_eq!(parsed["completedSteps"], 1);
    assert_eq!(parsed["failedStepIndex"], 1);
    assert_eq!(parsed["evaluateResultsTruncated"], true);

    mgr.cancel_all().await;
    srv.abort();
}

#[test]
pub(super) fn bounds_state_text_validates_image_node_args_and_strips_return_snapshot_after() {
    let mut args = Map::new();
    args.insert("maxNodes".to_string(), json!(2));
    let (bounded, trunc) = bound_state_text("[0] btn A\n[1] btn B\n[2] btn C", &args);
    assert!(trunc);
    assert_eq!(bounded, "[0] btn A\n[1] btn B\ntruncated: 1 nodes omitted");

    let (exact, no_trunc) = bound_state_text("[0] btn A\n[1] btn B", &args);
    assert!(!no_trunc);
    assert_eq!(exact, "[0] btn A\n[1] btn B");

    let mut fwd_in = Map::new();
    fwd_in.insert("url".to_string(), json!("https://example.com"));
    fwd_in.insert("returnSnapshotAfter".to_string(), json!(true));
    fwd_in.insert("imageFormat".to_string(), json!("jpeg"));
    fwd_in.insert("imageQuality".to_string(), json!(60));
    fwd_in.insert("imageMaxWidth".to_string(), json!(1280));
    let fwd_out = forwarded_ocu_args("browser_navigate", &fwd_in);
    assert!(!fwd_out.contains_key("returnSnapshotAfter"));
    assert!(!fwd_out.contains_key("imageFormat"));
    assert_eq!(fwd_out.get("url"), Some(&json!("https://example.com")));

    let mut bad_q = Map::new();
    bad_q.insert("imageQuality".to_string(), json!(101));
    assert_eq!(
        validate_computer_use_arguments("action_batch", &bad_q),
        Err("invalid_imageQuality".to_string())
    );

    let mut ok_nodes_500 = Map::new();
    ok_nodes_500.insert("maxNodes".to_string(), json!(500));
    ok_nodes_500.insert("maxDepth".to_string(), json!(1));
    assert_eq!(validate_computer_use_arguments("get_app_state", &ok_nodes_500), Ok(()));

    let mut ok_nodes_501 = Map::new();
    ok_nodes_501.insert("maxNodes".to_string(), json!(501));
    ok_nodes_501.insert("maxDepth".to_string(), json!(80));
    assert_eq!(validate_computer_use_arguments("get_app_state", &ok_nodes_501), Ok(()));

    let mut ok_nodes_1500 = Map::new();
    ok_nodes_1500.insert("maxNodes".to_string(), json!(1500));
    assert_eq!(validate_computer_use_arguments("get_app_state", &ok_nodes_1500), Ok(()));

    let mut bad_nodes = Map::new();
    bad_nodes.insert("maxNodes".to_string(), json!(1501));
    assert_eq!(
        validate_computer_use_arguments("get_app_state", &bad_nodes),
        Err("invalid_maxNodes".to_string())
    );

    let mut bad_depth = Map::new();
    bad_depth.insert("maxDepth".to_string(), json!(81));
    assert_eq!(
        validate_computer_use_arguments("get_app_state", &bad_depth),
        Err("invalid_maxDepth".to_string())
    );
}

#[tokio::test]
pub(super) async fn browser_snapshot_applies_max_nodes_max_depth_and_desktop_webp_fallback_plus_transcode_kill() {
    // 1. Desktop webp fallback marks truncated=true while preserving real MIME (image/jpeg when transcoded, image/png when unsupported)
    let (_cancel_tx, mut cancel_rx) = watch::channel(0u64);
    let tiny_png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    let mut webp_payload = ComputerUseResultPayload::success(
        vec![json!({ "type": "image", "data": tiny_png, "mimeType": "image/png" })],
        false,
    );
    let mut webp_args = Map::new();
    webp_args.insert("imageFormat".to_string(), json!("webp"));
    compress_desktop_images_if_needed(
        &mut webp_payload,
        &webp_args,
        Instant::now() + Duration::from_secs(if cfg!(target_os = "windows") { 20 } else { 5 }),
        &mut cancel_rx,
    )
    .await;
    assert!(webp_payload.truncated, "webp fallback on desktop must mark truncated=true");
    assert_eq!(webp_payload.content.len(), 1);
    let actual_mime = webp_payload.content[0]["mimeType"].as_str().unwrap();
    if cfg!(any(target_os = "macos", target_os = "windows")) {
        assert_eq!(actual_mime, "image/jpeg");
    } else {
        assert_eq!(actual_mime, "image/png");
    }

    // 2. Bounded transcode command kills child cleanly on deadline timeout and cancel_rx change
    #[cfg(unix)]
    {
        let mut sleep_cmd = tokio::process::Command::new("/bin/sleep");
        sleep_cmd.arg("30");
        let t0 = Instant::now();
        let res_timeout = run_bounded_transcode_command(
            sleep_cmd,
            None,
            Instant::now() + Duration::from_millis(80),
            &mut cancel_rx,
        )
        .await;
        assert_eq!(res_timeout.unwrap_err(), TranscodeAbortReason::TimedOut);
        assert!(t0.elapsed() < Duration::from_secs(2));

        let (tx, mut rx) = watch::channel(0u64);
        let mut cancel_cmd = tokio::process::Command::new("/bin/sleep");
        cancel_cmd.arg("30");
        let t1 = Instant::now();
        let cancel_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(60)).await;
            let _ = tx.send(1);
        });
        let res_cancel = run_bounded_transcode_command(
            cancel_cmd,
            None,
            Instant::now() + Duration::from_secs(10),
            &mut rx,
        )
        .await;
        let _ = cancel_task.await;
        assert_eq!(res_cancel.unwrap_err(), TranscodeAbortReason::Canceled);
        assert!(t1.elapsed() < Duration::from_secs(2));
    }

    // 3. Browser snapshot sends maxNodes/maxDepth to CDP eval and propagates elementsTruncated -> truncated=true
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_endpoint = format!("ws://127.0.0.1:{}/devtools/page/p_bounds", addr.port());
    let http_base = format!("http://127.0.0.1:{}", addr.port());
    let ws_c = ws_endpoint.clone();
    let seen_exprs = Arc::new(tokio::sync::Mutex::new(Vec::<String>::new()));
    let seen_exprs_srv = seen_exprs.clone();

    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let ws_ep = ws_c.clone();
            let seen_ref = seen_exprs_srv.clone();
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
                        if method == "Page.navigate" {
                            let _ = ws.send(Message::Text(json!({ "id": id, "result": { "frameId": "f1" } }).to_string().into())).await;
                            let _ = ws.send(Message::Text(json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } }).to_string().into())).await;
                            continue;
                        }
                        let result = match method {
                            "Runtime.evaluate" => {
                                let expr = val["params"]["expression"].as_str().unwrap_or("").to_string();
                                let mut guard = seen_ref.lock().await;
                                guard.push(expr.clone());
                                if expr.contains("querySelectorAll") {
                                    let is_capped = expr.contains("slice(0, 1)") || expr.contains("maxDepthLimit = 2");
                                    if is_capped {
                                        json!({ "result": { "value": { "url": "https://dom.test/", "title": "DOM", "visibleText": "OK", "elements": [{ "id": "shallow-1" }], "elementsTruncated": true, "omittedElements": 2 } } })
                                    } else {
                                        json!({ "result": { "value": { "url": "https://dom.test/", "title": "DOM", "visibleText": "OK", "elements": [{ "id": "shallow-1" }, { "id": "deep-2" }] } } })
                                    }
                                } else {
                                    json!({ "result": { "value": "HeadlessChrome/130.0.0.0" } })
                                }
                            }
                            _ => json!({}),
                        };
                        let _ = ws.send(Message::Text(json!({ "id": id, "result": result }).to_string().into())).await;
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

    mgr.dispatch(
        json!({ "type": "computer.use", "correlationId": "corr_edge_dom_open", "tool": "browser_open", "arguments": { "url": "https://dom.test/", "cdpEndpoint": http_base }, "timeoutMs": 5000 }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let open_res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(open_res["ok"], true, "{open_res}");

    // Default snapshot: untruncated
    mgr.dispatch(
        json!({ "type": "computer.use", "correlationId": "corr_edge_dom_def", "tool": "browser_snapshot", "arguments": {}, "timeoutMs": 5000 }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let def_res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(def_res["ok"], true);
    assert!(def_res.get("truncated").is_none());

    // Capped maxNodes=1 & maxDepth=2: propagated into CDP JS and truncated=true set
    mgr.dispatch(
        json!({ "type": "computer.use", "correlationId": "corr_edge_dom_cap", "tool": "browser_snapshot", "arguments": { "maxNodes": 1, "maxDepth": 2 }, "timeoutMs": 5000 }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let cap_res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(cap_res["ok"], true);
    assert_eq!(cap_res["truncated"], true, "{cap_res}");
    let exprs = seen_exprs.lock().await;
    assert!(exprs.iter().any(|e| e.contains("slice(0, 1)") && e.contains("maxDepthLimit = 2")));

    mgr.dispatch(
        json!({ "type": "computer.use", "correlationId": "corr_edge_dom_close", "tool": "browser_close", "arguments": {}, "timeoutMs": 5000 }),
        out_tx,
        auth_rx,
    ).await;
    let _ = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    mgr.cancel_all().await;
    srv.abort();
}

#[test]
pub(super) fn parse_foreground_handles_macos_frontmost_and_window_app_lines() {
    let list_ctx = parse_foreground_from_list_apps(
        "Google Chrome \u{2014} com.google.Chrome [frontmost, running, last-used=2026-12-15, uses=10]\nTerminal \u{2014} com.apple.Terminal [running]",
    );
    assert_eq!(list_ctx.app.as_deref(), Some("Google Chrome"));
    assert_eq!(list_ctx.app_id.as_deref(), Some("com.google.Chrome"));

    let state_ctx = parse_foreground_from_app_state(
        "App=com.google.Chrome (pid 48079)\nWindow: \"Search - Google Chrome\", App: Google Chrome.\n0 standard window",
    );
    assert_eq!(state_ctx.app.as_deref(), Some("Google Chrome"));
    assert_eq!(state_ctx.app_id.as_deref(), Some("com.google.Chrome"));
    assert_eq!(state_ctx.window_title.as_deref(), Some("Search - Google Chrome"));
    assert!(!foreground_identities_conflict(&list_ctx, &state_ctx));
    assert!(foreground_matches_app_name(&list_ctx, "com.google.Chrome"));
    assert!(foreground_matches_app_name(&list_ctx, "Google Chrome"));

    let inactive_only = parse_foreground_from_list_apps(
        "Finder \u{2014} com.apple.finder [running, inactive]",
    );
    assert!(inactive_only.app.is_none());

    // Windows open-computer-use single capturable running window format
    let win_single = parse_foreground_from_list_apps(
        "ApplicationFrameHost -- ApplicationFrameHost [running, pid=12796, window=\u{8bbe}\u{7f6e}]",
    );
    assert_eq!(win_single.app.as_deref(), Some("ApplicationFrameHost"));
    assert_eq!(win_single.app_id.as_deref(), Some("ApplicationFrameHost"));
    assert_eq!(win_single.window_title.as_deref(), Some("\u{8bbe}\u{7f6e}"));

    // Multiple Windows [running, pid=...] lines remain ambiguous EVEN when titles contain active/focused/frontmost/inactive/commas/parens/brackets
    let win_multi_keywords = parse_foreground_from_list_apps(
        "editor -- editor [running, pid=1234, window=Project active (focused), [inactive]]\nnotes -- notes [running, pid=4231, window=Memo frontmost]",
    );
    assert!(win_multi_keywords.app.is_none());

    // Single Windows line whose title contains 'inactive' / 'hidden' must NOT be falsely excluded
    let win_single_inactive_title = parse_foreground_from_list_apps(
        "editor -- editor [running, pid=1234, window=Notes, inactive (hidden) draft]",
    );
    assert_eq!(win_single_inactive_title.app.as_deref(), Some("editor"));
    assert_eq!(win_single_inactive_title.window_title.as_deref(), Some("Notes, inactive (hidden) draft"));
}

#[tokio::test]
pub(super) async fn at_spi_failure_classifier_ocu_gate_and_nonblocking_trigger_behave_accurately() {
    assert!(is_linux_at_spi_accessibility_failure(
        &ComputerUseResultPayload::failure("Failed to connect to AT-SPI2 bus", false)
    ));
    assert!(is_linux_at_spi_accessibility_failure(
        &ComputerUseResultPayload::failure("org.a11y.Bus name has no owner", false)
    ));
    assert!(is_linux_at_spi_accessibility_failure(
        &ComputerUseResultPayload::failure(
            "DBUS_SESSION_BUS_ADDRESS unset; accessibility unavailable",
            false,
        )
    ));
    assert!(is_linux_at_spi_accessibility_failure(
        &ComputerUseResultPayload::failure("No app state is available", false)
    ));
    assert!(!is_linux_at_spi_accessibility_failure(
        &ComputerUseResultPayload::failure("open_computer_use_mcp_timeout:tools/call", true)
    ));
    assert!(!is_linux_at_spi_accessibility_failure(
        &ComputerUseResultPayload::success(vec![json!({"type":"text","text":"AT-SPI ok"})], false)
    ));

    let coord = Arc::new(LinuxDesktopA11yCoordination::new());
    let spawned = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    // 0. Disabled / isolated mode (IMCODES_HOME or skip env) -> NEVER spawns
    let mut disabled_payload = ComputerUseResultPayload::failure("AT-SPI missing", false);
    let sp0 = Arc::clone(&spawned);
    assert!(!trigger_linux_desktop_a11y_self_heal_with(
        "accessibility_tree",
        &mut disabled_payload,
        &coord,
        false,
        move |_| {
            sp0.fetch_add(1, Ordering::AcqRel);
        },
    ));
    assert_eq!(spawned.load(Ordering::Acquire), 0);

    // 1. Non-a11y tool (click) does NOT trigger self-heal
    let mut click_payload = ComputerUseResultPayload::failure("AT-SPI bus missing", false);
    let sp1 = Arc::clone(&spawned);
    assert!(!trigger_linux_desktop_a11y_self_heal_with(
        "click",
        &mut click_payload,
        &coord,
        true,
        move |_| {
            sp1.fetch_add(1, Ordering::AcqRel);
        },
    ));
    assert_eq!(spawned.load(Ordering::Acquire), 0);

    // 2. accessibility_tree AT-SPI failure triggers immediately & non-blockingly ONCE + guards re-entrancy
    let started_t = Instant::now();
    let mut tree_payload = ComputerUseResultPayload::failure("org.a11y.Bus unavailable", false);
    let sp2 = Arc::clone(&spawned);
    assert!(trigger_linux_desktop_a11y_self_heal_with(
        "accessibility_tree",
        &mut tree_payload,
        &coord,
        true,
        move |_| {
            sp2.fetch_add(1, Ordering::AcqRel);
        },
    ));
    assert!(started_t.elapsed() < Duration::from_millis(50));
    assert_eq!(spawned.load(Ordering::Acquire), 1);
    assert!(tree_payload
        .error
        .as_deref()
        .unwrap()
        .contains("background self-heal check triggered"));

    // Second call while repair_in_flight == true MUST NOT duplicate spawn
    let mut state_payload = ComputerUseResultPayload::failure("No app state is available", false);
    let sp3 = Arc::clone(&spawned);
    assert!(!trigger_linux_desktop_a11y_self_heal_with(
        "get_app_state",
        &mut state_payload,
        &coord,
        true,
        move |_| {
            sp3.fetch_add(1, Ordering::AcqRel);
        },
    ));
    assert_eq!(spawned.load(Ordering::Acquire), 1);
    assert!(state_payload
        .error
        .as_deref()
        .unwrap()
        .contains("already running"));

    // 3. Cached CapReached (reloaded from real failed state with restart_required=true!)
    // surfaces manual command hint on the very 1st OCU failure without spawning a 4th install;
    // whereas in-progress 3rd attempt MUST NOT prematurely surface CapReached!
    let state_dir = std::env::temp_dir().join(format!("imcodes_cu_cap_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&state_dir).unwrap();
    let in_prog = crate::remote_desktop::linux_desktop::LinuxDesktopA11yRepairState {
        repaired_version: None,
        target_version: Some(crate::remote_desktop::linux_desktop::LINUX_DESKTOP_A11Y_VERSION),
        attempts: crate::remote_desktop::linux_desktop::LINUX_DESKTOP_A11Y_MAX_ATTEMPTS,
        last_attempt_at_ms: Some(12345),
        last_reason: Some("in_progress".to_string()),
        restart_required: true,
        bus_verify_pending: false,
    };
    let in_prog_coord = Arc::new(LinuxDesktopA11yCoordination::new());
    in_prog_coord.update_cached_from_state(&in_prog);
    assert_eq!(
        in_prog_coord.peek_cached_status(),
        CachedLinuxDesktopA11yStatus::Unknown
    );

    let persisted = crate::remote_desktop::linux_desktop::LinuxDesktopA11yRepairState {
        repaired_version: None,
        target_version: Some(crate::remote_desktop::linux_desktop::LINUX_DESKTOP_A11Y_VERSION),
        attempts: crate::remote_desktop::linux_desktop::LINUX_DESKTOP_A11Y_MAX_ATTEMPTS,
        last_attempt_at_ms: Some(12345),
        last_reason: Some("install_at_spi2_failed: dpkg_locked".to_string()),
        restart_required: true,
        bus_verify_pending: true,
    };
    let state_path = crate::remote_desktop::linux_desktop::resolve_linux_desktop_a11y_repair_state_path(
        &state_dir,
    );
    crate::remote_desktop::linux_desktop::write_linux_desktop_a11y_repair_state_under(
        &state_dir,
        &state_path,
        &persisted,
    )
    .unwrap();
    let reloaded = crate::remote_desktop::linux_desktop::read_linux_desktop_a11y_repair_state_under(
        &state_dir,
        &state_path,
    );
    let hydrated = Arc::new(LinuxDesktopA11yCoordination::new());
    hydrated.update_cached_from_state(&reloaded);

    let mut capped_payload = ComputerUseResultPayload::failure("AT-SPI missing", false);
    let sp4 = Arc::clone(&spawned);
    assert!(!trigger_linux_desktop_a11y_self_heal_with(
        "get_app_state",
        &mut capped_payload,
        &hydrated,
        true,
        move |_| {
            sp4.fetch_add(1, Ordering::AcqRel);
        },
    ));
    assert_eq!(spawned.load(Ordering::Acquire), 1);
    let err_msg = capped_payload.error.as_deref().unwrap();
    assert!(err_msg.contains("max retry limit (install_at_spi2_failed: dpkg_locked)"));
    assert!(err_msg.contains("systemctl try-restart imcodes-desktop-session.service"));
    let _ = std::fs::remove_dir_all(&state_dir);

    // 4. RwLock mutual exclusion gate: BOTH entry orders + timeout release!
    // Order A: OCU holds read guard -> restart try_write() is rejected until OCU drops guard
    let (_cancel_tx, cancel_rx) = watch::channel(0u64);
    let mut c_rx1 = cancel_rx.clone();
    let g1 = acquire_desktop_op_guard(
        &coord,
        Instant::now() + Duration::from_secs(1),
        &mut c_rx1,
    )
    .await
    .expect("read guard acquired when idle");
    assert!(!coord.is_ocu_idle());
    assert!(coord.desktop_op_gate.try_write().is_err());
    drop(g1);
    assert!(coord.is_ocu_idle());

    // Order B: Restart holds write guard -> incoming OCU request times out cleanly at deadline,
    // and another request blocked across barrier resumes promptly once write guard releases!
    let write_guard = Arc::clone(&coord.desktop_op_gate)
        .try_write_owned()
        .expect("write guard acquired when idle");
    let mut c_rx2 = cancel_rx.clone();
    let timeout_err = acquire_desktop_op_guard(
        &coord,
        Instant::now() + Duration::from_millis(30),
        &mut c_rx2,
    )
    .await
    .err()
    .expect("must timeout while restart holds exclusive write gate");
    assert_eq!(timeout_err.0, "timeout");
    assert_eq!(timeout_err.1, "linux_desktop_restarting_timeout");

    let barrier = Arc::new(tokio::sync::Barrier::new(2));
    let b_wait = Arc::clone(&barrier);
    let coord_read = Arc::clone(&coord);
    let mut c_rx3 = cancel_rx.clone();
    let reader = tokio::spawn(async move {
        b_wait.wait().await;
        let _rg = acquire_desktop_op_guard(
            &coord_read,
            Instant::now() + Duration::from_secs(2),
            &mut c_rx3,
        )
        .await
        .expect("reader resumes after restart releases write gate");
    });
    barrier.wait().await;
    tokio::time::sleep(Duration::from_millis(20)).await;
    drop(write_guard);
    reader.await.unwrap();
    assert!(coord.is_ocu_idle());

    // 5. Cancellation cleanly aborts waiting OCU guard without leaking lock
    let write_guard2 = Arc::clone(&coord.desktop_op_gate).try_write_owned().unwrap();
    let (c_tx, mut c_rx4) = watch::channel(0u64);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let _ = c_tx.send(1);
    });
    let rev_err = acquire_desktop_op_guard(
        &coord,
        Instant::now() + Duration::from_secs(2),
        &mut c_rx4,
    )
    .await
    .err()
    .expect("cancel must abort waiting desktop op guard");
    assert_eq!(rev_err.0, "authority_revoked");
    drop(write_guard2);
    assert!(coord.is_ocu_idle());
}

#[test]
pub(super) fn windows_desktop_compress_uses_utf16le_encoded_command_with_silently_continue() {
    let args = windows_desktop_compress_ps_args();
    assert_eq!(args[0], "-NoProfile");
    assert_eq!(args[1], "-NonInteractive");
    assert_eq!(args[2], "-ExecutionPolicy");
    assert_eq!(args[3], "Bypass");
    assert_eq!(args[4], "-EncodedCommand");
    assert!(!args.iter().any(|arg| arg == "-Command"));
    let decoded_bytes = BASE64_STANDARD.decode(&args[5]).expect("valid base64");
    assert_eq!(decoded_bytes.len() % 2, 0);
    let u16s: Vec<u16> = decoded_bytes
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    let decoded = String::from_utf16(&u16s).expect("valid utf-16le");
    assert!(decoded.starts_with("$ProgressPreference = 'SilentlyContinue'\n$ErrorActionPreference = 'Stop'\n"));
    assert!(decoded.contains("[Console]::In.ReadToEnd() | ConvertFrom-Json"));
}

