#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use super::super::*;
#[allow(unused_imports)]
use crate::extension::NoopRemoteDesktopBridge;

#[cfg(unix)]
#[tokio::test]
async fn ws_writer_discards_queued_resumed_opened_on_close_after_reattach() {
    use base64::Engine as _;

    let (loop_handle, mut ws, gate, terminal_manager, shutdown_tx, dir) =
        spawn_pausable_ws_loop(Duration::from_millis(WS_SEND_TIMEOUT_MS)).await;
    struct ShutdownOnDrop(watch::Sender<bool>);
    impl Drop for ShutdownOnDrop {
        fn drop(&mut self) {
            let _ = self.0.send(true);
        }
    }
    let _shutdown_guard = ShutdownOnDrop(shutdown_tx.clone());

    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.open",
            "terminalId": "resumable-early-1",
            "cols": 80,
            "rows": 24,
            "shell": "sh",
            "resumable": true,
            "ownerId": "u1",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let v: Value = serde_json::from_str(&txt).unwrap();
            if v["terminalId"] == "resumable-early-1" && v["type"] == "machine.terminal.opened" {
                break;
            }
        }
    })
    .await
    .expect("initial resumable opened");

    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.detach",
            "terminalId": "resumable-early-1",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if !terminal_manager.is_resumable_attached("resumable-early-1").await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("resumable-early-1 detached");

    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.open",
            "terminalId": "blocker-2",
            "cols": 80,
            "rows": 24,
            "shell": "sh",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let v: Value = serde_json::from_str(&txt).unwrap();
            if v["terminalId"] == "blocker-2" && v["type"] == "machine.terminal.opened" {
                break;
            }
        }
    })
    .await
    .expect("blocker-2 opened");

    gate.pause();
    let notified = gate.in_flush_wait.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    let flood = base64::engine::general_purpose::STANDARD.encode(
        b"while :; do printf 'BLOCKER2_FLOOD_0123456789\\n'; done\n",
    );
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.input",
            "terminalId": "blocker-2",
            "data": flood,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(3), notified)
        .await
        .expect("ws_writer paused on blocker-2 output");

    // Reattach resumable-early-1 while ws_writer is suspended -> resumed OPENED sits in pty_out_rx.
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.attach",
            "terminalId": "resumable-early-1",
            "cols": 80,
            "rows": 24,
            "ownerId": "u1",
            "afterSeq": 0,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if terminal_manager.is_resumable_attached("resumable-early-1").await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("resumable-early-1 reattached while stalled");

    // Explicit close before resumed OPENED is dequeued.
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.close",
            "terminalId": "resumable-early-1",
            "reason": "closed_before_attach_opened",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if terminal_manager.active_count().await == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("resumable-early-1 closed while stalled");

    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.close",
            "terminalId": "blocker-2",
            "reason": "done_blocking",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if terminal_manager.active_count().await == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("blocker-2 closed");

    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.open",
            "terminalId": "sentinel-probe-2",
            "cols": 80,
            "rows": 24,
            "shell": "sh",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if terminal_manager.is_session_active("sentinel-probe-2").await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("sentinel-probe-2 opened");

    gate.resume();

    let mut resumed_opened_count = 0usize;
    let mut resumable_exit_reason: Option<String> = None;
    let mut saw_sentinel_opened = false;
    tokio::time::timeout(Duration::from_secs(3), async {
        while !saw_sentinel_opened || resumable_exit_reason.is_none() {
            let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let v: Value = serde_json::from_str(&txt).unwrap();
            if v["terminalId"] == "resumable-early-1" {
                if v["type"] == "machine.terminal.opened" {
                    resumed_opened_count += 1;
                } else if v["type"] == "machine.terminal.exit" {
                    resumable_exit_reason = v["reason"].as_str().map(|s| s.to_string());
                }
            } else if v["terminalId"] == "sentinel-probe-2"
                && v["type"] == "machine.terminal.opened"
            {
                saw_sentinel_opened = true;
            }
        }
    })
    .await
    .expect("resumable-early-1 exit and sentinel-probe-2 opened must arrive");

    assert_eq!(
        resumable_exit_reason.as_deref(),
        Some("closed_before_attach_opened")
    );
    assert_eq!(
        resumed_opened_count, 0,
        "undelivered resumed OPENED must be discarded after close and never appear after EXIT"
    );

    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.close",
            "terminalId": "sentinel-probe-2",
            "reason": "cleanup",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    // Reopen the exact same terminalId and confirm fresh OPENED + output succeed.
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.open",
            "terminalId": "resumable-early-1",
            "cols": 80,
            "rows": 24,
            "shell": "sh",
            "resumable": true,
            "ownerId": "u1",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let v: Value = serde_json::from_str(&txt).unwrap();
            if v["terminalId"] == "resumable-early-1" && v["type"] == "machine.terminal.opened" {
                break;
            }
        }
    })
    .await
    .expect("reopened resumable-early-1 must emit fresh OPENED");

    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.input",
            "terminalId": "resumable-early-1",
            "data": base64::engine::general_purpose::STANDARD.encode(b"printf 'REATTACH_REOPEN_OK_55\\n'\n"),
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let mut reopened_out = String::new();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let v: Value = serde_json::from_str(&txt).unwrap();
            if v["terminalId"] == "resumable-early-1"
                && v["type"] == "machine.terminal.output"
            {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(v["data"].as_str().unwrap())
                    .unwrap();
                reopened_out.push_str(&String::from_utf8_lossy(&bytes));
                if reopened_out.contains("REATTACH_REOPEN_OK_55") {
                    break;
                }
            }
        }
    })
    .await
    .expect("reopened resumable-early-1 must deliver output");

    let _ = shutdown_tx.send(true);
    let outcome = tokio::time::timeout(Duration::from_secs(3), loop_handle)
        .await
        .expect("shutdown join timeout")
        .unwrap();
    assert!(matches!(outcome, ConnectedLoopOutcome::Shutdown));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn authenticated_exec_list_and_stop_frames_dispatch_and_reply() {
    let dir = std::env::temp_dir().join(format!("imcodes_ws_exec_ctl_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = EdgeConfig {
        credential_path: crate::config::default_credential_path(&dir),
        state_dir: dir.clone(),
        binary_path: None,
        log_level: "info".into(),
        headless: true,
    };
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_ctl".into(),
        server_url: "https://im.example.com".into(),
        node_id: Some("1234567890".into()),
        token: "tok_ctl".into(),
        install_id: "inst_ctl".into(),
        abi_profile: "edge".into(),
        node_role: "controlled".into(),
        ref_name: None,
        display_name: None,
        enrolled_at: None,
        bound_user: None,
        claim_state: None,
    };
    let cred_shared = Arc::new(Mutex::new(cred));
    let exec_worker = MachineExecWorker::new();
    let file_state = Arc::new(FileTransferState::new(
        "srv_ctl".into(),
        "https://im.example.com".into(),
        cfg.clone(),
    ));
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
    let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let pf_manager = PortForwardManager::new(
        cfg.state_dir.clone(),
        out_tx.clone(),
        Arc::new(AtomicUsize::new(0)),
        ManagerOptions::default(),
    )
    .unwrap();
    let (shutdown_tx, _) = watch::channel(false);
    let (auth_tx, auth_rx) = watch::channel(true);
    let mut session = SessionAuthState {
        authenticated: true,
        confirmed_server_id: Some("srv_ctl".into()),
        confirmed_node_id: Some("1234567890".into()),
        confirmed_abi_profile: Some("edge".into()),
    };

    for frame in [
        json!({ "type": "machine.exec_list", "correlationId": "ws-list-1" }),
        json!({ "type": "machine.exec_stop", "correlationId": "ws-stop-1", "workload": "missing-id" }),
    ] {
        let dec = handle_inbound_text_frame(
            &frame.to_string(),
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
        )
        .await;
        assert_eq!(dec, InboundDecision::Continue);
    }

    let mut seen = Vec::new();
    for _ in 0..2 {
        let msg = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .expect("ws exec control reply")
            .unwrap();
        seen.push((msg["type"].as_str().unwrap().to_string(), msg["correlationId"].as_str().unwrap().to_string(), msg["ok"].as_bool().unwrap()));
    }
    assert!(seen.contains(&("machine.exec_list_result".into(), "ws-list-1".into(), true)));
    assert!(seen.contains(&("machine.exec_stop_result".into(), "ws-stop-1".into(), true)));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn slow_exec_admission_probe_does_not_block_list_or_stop_on_same_connection() {
    let dir = std::env::temp_dir().join(format!("imcodes_ws_exec_slow_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = EdgeConfig {
        credential_path: crate::config::default_credential_path(&dir),
        state_dir: dir.clone(),
        binary_path: None,
        log_level: "info".into(),
        headless: true,
    };
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_slow".into(),
        server_url: "https://im.example.com".into(),
        node_id: Some("1234567890".into()),
        token: "tok_slow".into(),
        install_id: "inst_slow".into(),
        abi_profile: "edge".into(),
        node_role: "controlled".into(),
        ref_name: None,
        display_name: None,
        enrolled_at: None,
        bound_user: None,
        claim_state: None,
    };
    let cred_shared = Arc::new(Mutex::new(cred));
    let (probe_entered_tx, _probe_entered_rx) = watch::channel(false);
    let exec_worker =
        MachineExecWorker::with_probe_delay_for_test(Duration::from_millis(600), probe_entered_tx);
    let file_state = Arc::new(FileTransferState::new(
        "srv_slow".into(),
        "https://im.example.com".into(),
        cfg.clone(),
    ));
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
    let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let pf_manager = PortForwardManager::new(
        cfg.state_dir.clone(),
        out_tx.clone(),
        Arc::new(AtomicUsize::new(0)),
        ManagerOptions::default(),
    )
    .unwrap();
    let (shutdown_tx, _) = watch::channel(false);
    let (auth_tx, auth_rx) = watch::channel(true);
    let mut session = SessionAuthState {
        authenticated: true,
        confirmed_server_id: Some("srv_slow".into()),
        confirmed_node_id: Some("1234567890".into()),
        confirmed_abi_profile: Some("edge".into()),
    };

    let start = std::time::Instant::now();
    for frame in [
        json!({ "type": "machine.exec", "correlationId": "ws-slow-1", "shell": if cfg!(windows) { "cmd" } else { "sh" }, "command": "echo SECRET_WS_1", "timeoutMs": 5000 }),
        json!({ "type": "machine.exec", "correlationId": "ws-slow-2", "shell": if cfg!(windows) { "cmd" } else { "sh" }, "command": "echo SECRET_WS_2", "timeoutMs": 5000 }),
        json!({ "type": "machine.exec_list", "correlationId": "ws-list-fast" }),
        json!({ "type": "machine.exec_stop", "correlationId": "ws-stop-fast", "all": true }),
    ] {
        let dec = handle_inbound_text_frame(
            &frame.to_string(),
            &mut session,
            &auth_tx,
            &auth_rx,
            &cred_shared,
            &cfg,
            &exec_worker,
            &file_state,
            &pf_manager,
            &upgrader,
            &bridge,
            &out_tx,
            &shutdown_tx,
        )
        .await;
        assert_eq!(dec, InboundDecision::Continue);
    }
    // All 4 WS frames dispatched without waiting for the 2 * 600ms = 1200ms admission probes!
    assert!(start.elapsed() < Duration::from_millis(150), "WS loop blocked for {:?}", start.elapsed());

    let mut got_list = false;
    let mut got_stop = false;
    while !(got_list && got_stop) {
        let msg = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .expect("slow probe ws control timeout")
            .unwrap();
        if msg["type"] == "machine.exec_list_result" && msg["correlationId"] == "ws-list-fast" {
            assert_eq!(msg["ok"], true);
            let s = msg.to_string();
            assert!(!s.contains("SECRET_WS_"), "leaked secret in ws list: {s}");
            got_list = true;
        } else if msg["type"] == "machine.exec_stop_result" && msg["correlationId"] == "ws-stop-fast" {
            assert_eq!(msg["ok"], true);
            got_stop = true;
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn http_429_enforces_cooldown_backoff_and_respects_retry_after() {
    // Without 429: normal 500ms exponential backoff up to MAX_BACKOFF_MS (30s).
    assert_eq!(
        compute_ws_connect_failure_backoff(INITIAL_BACKOFF_MS, false, None, 100),
        (500, 1_000)
    );

    // With 429 and no Retry-After: floor is >= 12_000ms even at minimum 75% jitter,
    // and next_backoff doubles toward 60_000ms.
    let (sleep_min, next_1) =
        compute_ws_connect_failure_backoff(INITIAL_BACKOFF_MS, true, None, 75);
    assert!(sleep_min >= HTTP_429_MIN_BACKOFF_MS);
    assert_eq!(next_1, 24_000);

    let (sleep_max_jitter, _) =
        compute_ws_connect_failure_backoff(INITIAL_BACKOFF_MS, true, None, 125);
    assert_eq!(sleep_max_jitter, 15_000);

    // With 429 and Retry-After: respects Retry-After seconds even above 60s client cap.
    assert_eq!(parse_retry_after_ms(Some("25")), Some(25_000));
    assert_eq!(parse_retry_after_ms(Some("120")), Some(120_000));
    assert_eq!(parse_retry_after_ms(Some("not-a-number")), None);

    let (sleep_ra, next_ra) =
        compute_ws_connect_failure_backoff(INITIAL_BACKOFF_MS, true, Some(25_000), 75);
    assert_eq!(sleep_ra, 25_000);
    assert_eq!(next_ra, 50_000);

    // Long server Retry-After (e.g. 120s) is honored in full (>= 120_000ms), while
    // client-computed next_backoff remains capped at 60_000ms for future unheadered 429s.
    let (sleep_long_min, next_long) =
        compute_ws_connect_failure_backoff(INITIAL_BACKOFF_MS, true, Some(120_000), 75);
    assert_eq!(sleep_long_min, 120_000);
    assert_eq!(next_long, HTTP_429_MAX_BACKOFF_MS);

    let (sleep_long_max, _) =
        compute_ws_connect_failure_backoff(INITIAL_BACKOFF_MS, true, Some(120_000), 125);
    assert_eq!(sleep_long_max, 150_000);

    // Scales up cleanly to 60s cap when no Retry-After is present.
    let (sleep_cap, next_cap) =
        compute_ws_connect_failure_backoff(50_000, true, None, 125);
    assert_eq!(sleep_cap, 62_500);
    assert_eq!(next_cap, HTTP_429_MAX_BACKOFF_MS);

    // tungstenite Error::Http(429) extraction
    let resp_429 = tokio_tungstenite::tungstenite::http::Response::builder()
        .status(429)
        .header("retry-after", "19")
        .body(None)
        .unwrap();
    let err_429 = tokio_tungstenite::tungstenite::Error::Http(resp_429);
    assert_eq!(extract_ws_rate_limit(&err_429), (true, Some(19_000)));

    let resp_503 = tokio_tungstenite::tungstenite::http::Response::builder()
        .status(503)
        .body(None)
        .unwrap();
    let err_503 = tokio_tungstenite::tungstenite::Error::Http(resp_503);
    assert_eq!(extract_ws_rate_limit(&err_503), (false, None));
}

#[test]
fn superseded_exe_guard_skips_probe_and_in_flight_upgrades() {
    assert!(should_exit_superseded_exe_with(false, false, || true));
    assert!(!should_exit_superseded_exe_with(false, false, || false));
    assert!(!should_exit_superseded_exe_with(true, false, || true));
    assert!(!should_exit_superseded_exe_with(false, true, || true));
}

#[tokio::test]
async fn daemon_claim_updated_transitions_unclaimed_cred_without_dropping_ws_or_changing_node_id() {
    let dir = std::env::temp_dir().join(format!("imcodes_ws_claim_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = EdgeConfig {
        credential_path: crate::config::default_credential_path(&dir),
        state_dir: dir.clone(),
        binary_path: None,
        log_level: "info".into(),
        headless: true,
    };
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_anon_claim".into(),
        server_url: "https://im.example.com".into(),
        node_id: Some("1234567890".into()),
        token: "tok_anon".into(),
        install_id: "inst_anon".into(),
        abi_profile: "edge".into(),
        node_role: "controlled".into(),
        ref_name: None,
        display_name: Some("Before Name".into()),
        enrolled_at: None,
        bound_user: None,
        claim_state: Some("unclaimed".into()),
    };
    persist_credential_and_identity(&cfg, &cred).unwrap();
    let cred_shared = Arc::new(Mutex::new(cred.clone()));
    let (cred_watch_tx, cred_watch_rx) = watch::channel(cred);
    let exec_worker = MachineExecWorker::new();
    let file_state = Arc::new(FileTransferState::new(
        "srv_anon_claim".into(),
        "https://im.example.com".into(),
        cfg.clone(),
    ));
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
    let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
    let (out_tx, _out_rx) = mpsc::unbounded_channel();
    let pf_manager = PortForwardManager::new(
        cfg.state_dir.clone(),
        out_tx.clone(),
        Arc::new(AtomicUsize::new(0)),
        ManagerOptions::default(),
    )
    .unwrap();
    let (shutdown_tx, _) = watch::channel(false);
    let (auth_tx, auth_rx) = watch::channel(false);
    let mut session = SessionAuthState::default();

    let claim_frame = json!({
        "type": "daemon.claim_updated",
        "claimState": "claimed",
        "serverId": "srv_anon_claim",
        "nodeId": "1234567890",
        "serverName": "Claimed Workstation"
    })
    .to_string();

    // Unauthenticated frame must be ignored.
    let dec_unauth = handle_inbound_text_frame_with_cred_watch(
        &claim_frame,
        &mut session,
        &auth_tx,
        &auth_rx,
        &cred_shared,
        &cfg,
        &exec_worker,
        &file_state,
        &pf_manager,
        &upgrader,
        &bridge,
        &out_tx,
        &shutdown_tx,
        false,
        Some(&cred_watch_tx),
        None,
    )
    .await;
    assert_eq!(dec_unauth, InboundDecision::Continue);
    assert!(cred_shared.lock().await.is_unclaimed());

    // Authenticated frame updates memory, disk credential.json, and cred_watch_tx cleanly.
    session.authenticated = true;
    let _ = auth_tx.send(true);
    let dec_auth = handle_inbound_text_frame_with_cred_watch(
        &claim_frame,
        &mut session,
        &auth_tx,
        &auth_rx,
        &cred_shared,
        &cfg,
        &exec_worker,
        &file_state,
        &pf_manager,
        &upgrader,
        &bridge,
        &out_tx,
        &shutdown_tx,
        false,
        Some(&cred_watch_tx),
        None,
    )
    .await;
    assert_eq!(dec_auth, InboundDecision::Continue);
    assert!(!cred_shared.lock().await.is_unclaimed());
    assert_eq!(
        cred_shared.lock().await.node_id.as_deref(),
        Some("1234567890")
    );
    assert_eq!(
        cred_shared.lock().await.display_name.as_deref(),
        Some("Claimed Workstation")
    );
    assert!(!cred_watch_rx.borrow().is_unclaimed());
    let on_disk = crate::enrollment::load_credential(&cfg.credential_path).unwrap();
    assert!(!on_disk.is_unclaimed());
    assert_eq!(on_disk.node_id.as_deref(), Some("1234567890"));
    assert_eq!(on_disk.display_name.as_deref(), Some("Claimed Workstation"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn computer_use_is_privileged_dispatches_async_and_cancels_on_auth_revocation() {
    assert!(is_privileged_command(COMPUTER_USE_MSG));

    let dir = std::env::temp_dir().join(format!("imcodes_cu_ws_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = EdgeConfig {
        credential_path: crate::config::default_credential_path(&dir),
        state_dir: dir.clone(),
        binary_path: None,
        log_level: "info".into(),
        headless: true,
    };
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_cu_ws".into(),
        server_url: "https://example.invalid".into(),
        node_id: Some("1234567890".into()),
        token: "tok_cu_ws".into(),
        install_id: "inst_cu_ws".into(),
        abi_profile: ABI_PROFILE_EDGE.into(),
        node_role: "controlled".into(),
        ref_name: None,
        display_name: None,
        enrolled_at: None,
        bound_user: None,
        claim_state: Some("claimed".into()),
    };
    let cred_shared = Arc::new(Mutex::new(cred));
    let exec_worker = MachineExecWorker::new();
    let computer_use = Arc::new(ComputerUseManager::new());
    let file_state = Arc::new(FileTransferState::new(
        "srv_cu_ws".into(),
        "https://example.invalid".into(),
        cfg.clone(),
    ));
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let ws_buf = Arc::new(AtomicUsize::new(0));
    let pf_manager = Arc::new(
        PortForwardManager::new(
            dir.clone(),
            out_tx.clone(),
            ws_buf,
            ManagerOptions::default(),
        )
        .unwrap(),
    );
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
    let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
    let (shutdown_tx, _shutdown_rx) = watch::channel(false);
    let (auth_tx, auth_rx) = watch::channel(false);
    let mut session = SessionAuthState::default();

    // 1. Unauthenticated computer.use MUST be rejected
    let shell_frame = json!({
        "type": COMPUTER_USE_MSG,
        "correlationId": "corr_ws_cu_01",
        "tool": "shell_session1",
        "arguments": { "command": "echo ws_cu_ok" },
        "timeoutMs": 5000,
    })
    .to_string();
    let dec = handle_inbound_text_frame_with_managers(
        &shell_frame,
        &mut session,
        &auth_tx,
        &auth_rx,
        &cred_shared,
        &cfg,
        &exec_worker,
        &file_state,
        &pf_manager,
        &upgrader,
        &bridge,
        &out_tx,
        &shutdown_tx,
        false,
        None,
        None,
        Some(&computer_use),
    )
    .await;
    assert_eq!(dec, InboundDecision::Continue);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(out_rx.try_recv().is_err(), "unauthenticated computer.use must not execute");

    // 2. Authenticated computer.use dispatches asynchronously and emits computer.use_result
    session.authenticated = true;
    let _ = auth_tx.send(true);
    let dec2 = handle_inbound_text_frame_with_managers(
        &shell_frame,
        &mut session,
        &auth_tx,
        &auth_rx,
        &cred_shared,
        &cfg,
        &exec_worker,
        &file_state,
        &pf_manager,
        &upgrader,
        &bridge,
        &out_tx,
        &shutdown_tx,
        false,
        None,
        None,
        Some(&computer_use),
    )
    .await;
    assert_eq!(dec2, InboundDecision::Continue);
    let reply = tokio::time::timeout(Duration::from_secs(5), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply["type"], crate::computer_use::COMPUTER_USE_RESULT_MSG);
    assert_eq!(reply["correlationId"], "corr_ws_cu_01");
    assert_eq!(reply["ok"], true, "{reply}");

    // 3. Long-running shell_session1 is cancelled cleanly when heartbeat_ack revokes authority
    let long_frame = json!({
        "type": COMPUTER_USE_MSG,
        "correlationId": "corr_ws_cu_revoke",
        "tool": "shell_session1",
        "arguments": { "command": "sleep 10" },
        "timeoutMs": 15000,
    })
    .to_string();
    let _ = handle_inbound_text_frame_with_managers(
        &long_frame,
        &mut session,
        &auth_tx,
        &auth_rx,
        &cred_shared,
        &cfg,
        &exec_worker,
        &file_state,
        &pf_manager,
        &upgrader,
        &bridge,
        &out_tx,
        &shutdown_tx,
        false,
        None,
        None,
        Some(&computer_use),
    )
    .await;
    let bad_ack = json!({
        "type": "heartbeat_ack",
        "abiProfile": "wrong",
        "serverId": "srv_cu_ws",
        "nodeId": "1234567890",
    })
    .to_string();
    let revoke_dec = handle_inbound_text_frame_with_managers(
        &bad_ack,
        &mut session,
        &auth_tx,
        &auth_rx,
        &cred_shared,
        &cfg,
        &exec_worker,
        &file_state,
        &pf_manager,
        &upgrader,
        &bridge,
        &out_tx,
        &shutdown_tx,
        false,
        None,
        None,
        Some(&computer_use),
    )
    .await;
    assert_eq!(revoke_dec, InboundDecision::Reconnect);
    assert!(!*auth_rx.borrow());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn sanitize_server_connection_target_strips_secrets_paths_and_queries() {
    assert_eq!(
        sanitize_server_connection_target("https://im.example.com"),
        "im.example.com"
    );
    assert_eq!(
        sanitize_server_connection_target("https://im.example.com:8443/api/server/s1/ws?token=sec123#frag"),
        "im.example.com:8443"
    );
    assert_eq!(
        sanitize_server_connection_target("http://user:supersecret@127.0.0.1:3000/secret?k=v"),
        "127.0.0.1:3000"
    );
    assert_eq!(
        sanitize_server_connection_target("http://[::1]:3000/api?token=sec"),
        "[::1]:3000"
    );
    assert_eq!(
        sanitize_server_connection_target("https://user:secret@[2001:db8::1]/ws"),
        "[2001:db8::1]"
    );
    assert_eq!(
        sanitize_server_connection_target("wss://edge.example.com:443/ws?apiKey=abc"),
        "edge.example.com"
    );
    // Malformed URLs that WHATWG Url::parse would otherwise auto-repair by
    // promoting path/userinfo tokens into host_str must fail closed to "unknown".
    for malformed in [
        "https:///SENSITIVEpathToken/api?query=other",
        "https://SENSITIVEtoken\\@host.example/api",
        "https:/SENSITIVEpathToken/api",
        "https:SENSITIVEpathToken",
        "https://host\t.example/api",
        "https://user\npass@host.example/api",
        "https://SENSITIVEtoken@/api",
        "https://secret@:8080/api",
        "https://secret@SENSITIVE@host.example/api",
        "https://host.example:/api",
        "not-a-valid-url",
        "ftp://im.example.com/file",
        "   ",
    ] {
        assert_eq!(
            sanitize_server_connection_target(malformed),
            "unknown",
            "malformed URL should not leak host/token: {malformed:?}"
        );
    }
}

#[tokio::test]
async fn classify_ws_connect_errors_maps_all_failure_reasons() {
    use tokio_tungstenite::tungstenite::{
        error::{ProtocolError, TlsError},
        http::Response,
        Error,
    };

    let elapsed = tokio::time::timeout(
        Duration::from_millis(2),
        std::future::pending::<()>(),
    )
    .await;
    assert!(elapsed.is_err());
    assert_eq!(classify_ws_connect_timeout(), SERVER_CONN_REASON_TCP_TIMEOUT);

    assert_eq!(
        classify_ws_connect_error(&Error::Io(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "timed out",
        ))),
        SERVER_CONN_REASON_TCP_TIMEOUT
    );
    assert_eq!(
        classify_ws_connect_error(&Error::Io(std::io::Error::new(
            std::io::ErrorKind::ConnectionRefused,
            "connection refused",
        ))),
        SERVER_CONN_REASON_REFUSED
    );
    assert_eq!(
        classify_ws_connect_error(&Error::Io(std::io::Error::other(
            "failed to lookup address information: nodename nor servname provided, or not known",
        ))),
        SERVER_CONN_REASON_DNS
    );
    assert_eq!(
        classify_ws_connect_error(&Error::Io(std::io::Error::other(
            "failed to lookup address information: Temporary failure in name resolution",
        ))),
        SERVER_CONN_REASON_DNS
    );
    assert_eq!(
        classify_ws_connect_error(&Error::Tls(TlsError::InvalidDnsName)),
        SERVER_CONN_REASON_TLS
    );
    assert_eq!(
        classify_ws_connect_error(&Error::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            rustls::Error::InvalidCertificate(rustls::CertificateError::UnknownIssuer),
        ))),
        SERVER_CONN_REASON_TLS
    );
    for kind in [
        std::io::ErrorKind::ConnectionReset,
        std::io::ErrorKind::BrokenPipe,
        std::io::ErrorKind::UnexpectedEof,
    ] {
        assert_eq!(
            classify_ws_connect_error(&Error::Io(std::io::Error::new(kind, "reset"))),
            SERVER_CONN_REASON_RESET
        );
    }
    assert_eq!(
        classify_ws_connect_error(&Error::Protocol(ProtocolError::ResetWithoutClosingHandshake)),
        SERVER_CONN_REASON_RESET
    );
    assert_eq!(
        classify_ws_connect_error(&Error::Protocol(ProtocolError::HandshakeIncomplete)),
        SERVER_CONN_REASON_RESET
    );
    for status in [401u16, 403u16] {
        let resp = Response::builder().status(status).body(None).unwrap();
        assert_eq!(
            classify_ws_connect_error(&Error::Http(resp)),
            SERVER_CONN_REASON_REJECTED
        );
    }
    let resp_502 = Response::builder().status(502).body(None).unwrap();
    assert_eq!(
        classify_ws_connect_error(&Error::Http(resp_502)),
        SERVER_CONN_REASON_OTHER
    );
    assert_eq!(
        classify_ws_connect_error(&Error::Io(std::io::Error::other("unexpected misc error"))),
        SERVER_CONN_REASON_OTHER
    );
}

#[tokio::test]
async fn run_ws_loop_publishes_refused_and_ignores_shutdown_warning() {
    let dir = std::env::temp_dir().join(format!(
        "imcodes-ws-refused-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let closed_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = closed_listener.local_addr().unwrap().port();
    drop(closed_listener);

    let cfg = EdgeConfig {
        credential_path: crate::config::default_credential_path(&dir),
        state_dir: dir.clone(),
        binary_path: None,
        log_level: "info".into(),
        headless: true,
    };
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_refused_1".into(),
        server_url: format!("http://127.0.0.1:{port}/ignored?token=topsecret"),
        node_id: Some("1234567890".into()),
        token: "tok".into(),
        install_id: "inst".into(),
        abi_profile: "edge".into(),
        node_role: "controlled".into(),
        ref_name: None,
        display_name: None,
        enrolled_at: None,
        bound_user: None,
        claim_state: None,
    };
    let cred_shared = Arc::new(Mutex::new(cred));
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let (server_conn_tx, mut server_conn_rx) = watch::channel(None);

    let loop_handle = tokio::spawn(run_ws_loop_with_state_lock_and_warning(
        cfg,
        cred_shared,
        bridge,
        shutdown_rx,
        shutdown_tx.clone(),
        None,
        None,
        Some(server_conn_tx),
        None,
    ));

    tokio::time::timeout(Duration::from_secs(3), server_conn_rx.changed())
        .await
        .expect("refused warning notification")
        .unwrap();
    let warn = server_conn_rx.borrow().clone().expect("warning present");
    assert_eq!(warn.target, format!("127.0.0.1:{port}"));
    assert_eq!(warn.reason, SERVER_CONN_REASON_REFUSED);

    let _ = shutdown_tx.send(true);
    let exit = tokio::time::timeout(Duration::from_secs(3), loop_handle)
        .await
        .expect("shutdown join timeout")
        .unwrap();
    assert_eq!(exit, ConnectionExitReason::Shutdown);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn run_ws_loop_transitions_rejected_reset_to_none_on_auth_ack_and_clean_shutdown() {
    use tokio::io::AsyncWriteExt;

    let dir = std::env::temp_dir().join(format!(
        "imcodes-ws-conn-status-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let cfg = EdgeConfig {
        credential_path: crate::config::default_credential_path(&dir),
        state_dir: dir.clone(),
        binary_path: None,
        log_level: "info".into(),
        headless: true,
    };
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_conn_status_1".into(),
        server_url: format!("http://{addr}/path?tok=1"),
        node_id: Some("5287571492".into()),
        token: "tok".into(),
        install_id: "inst".into(),
        abi_profile: "edge".into(),
        node_role: "controlled".into(),
        ref_name: None,
        display_name: None,
        enrolled_at: None,
        bound_user: None,
        claim_state: None,
    };
    let cred_shared = Arc::new(Mutex::new(cred));
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let (ws_state_tx, mut ws_state_rx) = watch::channel("connecting".to_string());
    let (server_conn_tx, mut server_conn_rx) = watch::channel(None);

    let loop_handle = tokio::spawn(run_ws_loop_with_state_lock_and_warning(
        cfg,
        cred_shared,
        bridge,
        shutdown_rx,
        shutdown_tx.clone(),
        None,
        Some(ws_state_tx),
        Some(server_conn_tx),
        None,
    ));

    // 1. First connection: HTTP 401 -> rejected
    use tokio::io::AsyncReadExt;
    let (mut tcp1, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
        .await
        .expect("accept 1")
        .unwrap();
    // Drain client's HTTP Upgrade request headers before responding and shutting down,
    // so Windows Winsock does not reset the connection (WSAECONNABORTED / 10053)
    // on unread receive-buffer data before the client reads the 401 response.
    let mut req_buf = Vec::new();
    let mut chunk = [0u8; 1024];
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match tcp1.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    req_buf.extend_from_slice(&chunk[..n]);
                    if req_buf.windows(4).any(|w| w == b"\r\n\r\n") || req_buf.len() >= 8192 {
                        break;
                    }
                }
            }
        }
    })
    .await;
    tcp1.write_all(b"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
        .await
        .unwrap();
    tcp1.flush().await.unwrap();
    let _ = tcp1.shutdown().await;
    drop(tcp1);

    tokio::time::timeout(Duration::from_secs(5), async {
        while server_conn_rx.borrow().as_ref().map(|w| w.reason.as_str()) != Some(SERVER_CONN_REASON_REJECTED) {
            server_conn_rx.changed().await.unwrap();
        }
    })
    .await
    .expect("observed rejected warning");
    assert_eq!(
        server_conn_rx.borrow().as_ref().unwrap().target,
        addr.to_string()
    );

    // 2. Second connection: drop TCP before handshake -> reset
    let (tcp2, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
        .await
        .expect("accept 2")
        .unwrap();
    drop(tcp2);

    tokio::time::timeout(Duration::from_secs(3), async {
        while server_conn_rx.borrow().as_ref().map(|w| w.reason.as_str()) != Some(SERVER_CONN_REASON_RESET) {
            server_conn_rx.changed().await.unwrap();
        }
    })
    .await
    .expect("observed reset warning");

    // 3. Third connection: valid WS + heartbeat_ack clears warning to None
    let (tcp3, _) = tokio::time::timeout(Duration::from_secs(4), listener.accept())
        .await
        .expect("accept 3")
        .unwrap();
    let mut ws = tokio_tungstenite::accept_async(tcp3).await.unwrap();
    let _auth = ws.next().await.unwrap().unwrap();
    let _hb = ws.next().await.unwrap().unwrap();
    ws.send(Message::Text(
        json!({
            "type": "heartbeat_ack",
            "abiProfile": ABI_PROFILE_EDGE,
            "serverId": "srv_conn_status_1",
            "nodeId": "5287571492",
            "daemonVersion": DAEMON_VERSION,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(3), async {
        while server_conn_rx.borrow().is_some() || *ws_state_rx.borrow() != "connected" {
            tokio::select! {
                _ = server_conn_rx.changed() => {}
                _ = ws_state_rx.changed() => {}
            }
        }
    })
    .await
    .expect("warning cleared after authenticated ack");
    assert_eq!(server_conn_rx.borrow().clone(), None);

    // 4. Normal shutdown clears/keeps None without flashing a failure warning
    let _ = shutdown_tx.send(true);
    let exit = tokio::time::timeout(Duration::from_secs(3), loop_handle)
        .await
        .expect("shutdown join timeout")
        .unwrap();
    assert_eq!(exit, ConnectionExitReason::Shutdown);
    assert_eq!(server_conn_rx.borrow().clone(), None);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn cred_change_during_handshake_aborts_old_dial_and_rebuilds_file_transfer_for_new_server() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let dir = std::env::temp_dir().join(format!("imcodes_ws_rebind_hs_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = EdgeConfig {
        credential_path: crate::config::default_credential_path(&dir),
        state_dir: dir.clone(),
        binary_path: None,
        log_level: "info".into(),
        headless: true,
    };

    let listener_old = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr_old = listener_old.local_addr().unwrap();
    let listener_new = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr_new = listener_new.local_addr().unwrap();

    let old_cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_old_hs".into(),
        server_url: format!("http://{addr_old}"),
        node_id: Some("5287571492".into()),
        token: "tok_old_hs".into(),
        install_id: "inst_old".into(),
        abi_profile: ABI_PROFILE_EDGE.into(),
        node_role: "controlled".into(),
        ref_name: None,
        display_name: None,
        enrolled_at: None,
        bound_user: Some("alice".into()),
        claim_state: Some("claimed".into()),
    };
    let new_cred = ControlledNodeCredential {
        server_id: "srv_new_hs".into(),
        server_url: format!("http://{addr_new}"),
        token: "tok_new_hs".into(),
        install_id: "inst_new".into(),
        ..old_cred.clone()
    };

    let cred_shared = Arc::new(Mutex::new(old_cred.clone()));
    let (cred_tx, _cred_rx) = watch::channel(old_cred.clone());
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let (ws_state_tx, mut ws_state_rx) = watch::channel("disconnected".to_string());

    let loop_handle = tokio::spawn(run_ws_loop_with_heartbeat(
        cfg.clone(),
        Arc::clone(&cred_shared),
        bridge,
        shutdown_rx,
        shutdown_tx.clone(),
        Some(cred_tx.clone()),
        Some(ws_state_tx),
        None,
        60_000,
        None,
    ));

    // 1. Accept TCP connection on old server and hold during WS handshake before sending 101.
    let (mut tcp_old, _) = tokio::time::timeout(Duration::from_secs(3), listener_old.accept())
        .await
        .expect("accept old handshake")
        .unwrap();
    let mut req_buf = vec![0u8; 512];
    let _ = tokio::time::timeout(Duration::from_secs(2), tcp_old.read(&mut req_buf)).await;

    // While old handshake is still mid-flight, switch credentials to the new server.
    {
        let mut g = cred_shared.lock().await;
        *g = new_cred.clone();
    }
    let _ = cred_tx.send(new_cred.clone());

    // 2. Client must drop the unfinished old handshake and immediately dial & auth to the new server.
    let (tcp_new, _) = tokio::time::timeout(Duration::from_secs(3), listener_new.accept())
        .await
        .expect("accept new server after mid-handshake switch")
        .unwrap();
    let mut ws_new = tokio_tungstenite::accept_async(tcp_new).await.unwrap();
    let auth_msg = ws_new.next().await.unwrap().unwrap();
    let auth_json: Value = serde_json::from_str(auth_msg.to_text().unwrap()).unwrap();
    assert_eq!(auth_json["type"], "auth");
    assert_eq!(auth_json["token"], "tok_new_hs");

    let _hb = ws_new.next().await.unwrap().unwrap();
    ws_new
        .send(Message::Text(
            json!({
                "type": "heartbeat_ack",
                "abiProfile": ABI_PROFILE_EDGE,
                "serverId": "srv_new_hs",
                "nodeId": "5287571492",
                "daemonVersion": DAEMON_VERSION,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

    tokio::time::timeout(Duration::from_secs(3), async {
        while *ws_state_rx.borrow() != "connected" {
            ws_state_rx.changed().await.unwrap();
        }
    })
    .await
    .expect("connected to new server");

    // 3. Rebuilt FileTransferState must reject old server downloadUrl origin and accept new server origin.
    ws_new
        .send(Message::Text(
            json!({
                "type": "file.upload_fetch",
                "uploadId": "up_old_origin",
                "downloadUrl": format!("http://{addr_old}/api/file-transfer/download/old"),
                "size": 10,
                "sessionName": "s1",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

    let err_msg = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if let Some(Ok(Message::Text(txt))) = ws_new.next().await {
                let v: Value = serde_json::from_str(&txt).unwrap();
                if v["type"] == "file.upload_error" && v["uploadId"] == "up_old_origin" {
                    return v;
                }
            }
        }
    })
    .await
    .expect("expected disallowed_origin for old server URL");
    assert_eq!(err_msg["message"], "disallowed_origin");

    // Send upload targeting new server origin -> passes origin validation and hits listener_new's second TCP socket.
    let new_file_http_accept = tokio::spawn(async move {
        let (mut sock, _) = tokio::time::timeout(Duration::from_secs(3), listener_new.accept())
            .await
            .expect("accept file transfer HTTP download on new server")
            .unwrap();
        let mut buf = [0u8; 1024];
        let n = sock.read(&mut buf).await.unwrap();
        let req = String::from_utf8_lossy(&buf[..n]).to_string();
        let _ = sock
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello")
            .await;
        req
    });

    ws_new
        .send(Message::Text(
            json!({
                "type": "file.upload_fetch",
                "uploadId": "up_new_origin",
                "downloadUrl": format!("http://{addr_new}/api/file-transfer/download/new"),
                "size": 5,
                "sessionName": "s1",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

    let seen_http_req = new_file_http_accept.await.unwrap();
    assert!(seen_http_req.contains("/api/file-transfer/download/new"));

    drop(tcp_old);
    let _ = shutdown_tx.send(true);
    let exit = tokio::time::timeout(Duration::from_secs(3), loop_handle)
        .await
        .expect("shutdown join timeout")
        .unwrap();
    assert_eq!(exit, ConnectionExitReason::Shutdown);

    let _ = std::fs::remove_dir_all(&dir);
}
