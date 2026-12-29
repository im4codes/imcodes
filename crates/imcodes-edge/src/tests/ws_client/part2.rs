#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use super::super::*;
#[allow(unused_imports)]
use crate::extension::NoopRemoteDesktopBridge;

#[cfg(unix)]
#[tokio::test]
async fn run_ws_loop_closes_saturated_flooding_pty_promptly_and_allows_reopen() {
    use base64::Engine as _;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let dir = std::env::temp_dir().join(format!(
        "imcodes_ws_sat_close_e2e_{}",
        uuid::Uuid::new_v4()
    ));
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
        server_id: "srv_sat_1".into(),
        server_url: format!("http://{addr}"),
        node_id: Some("5287571499".into()),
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

    let loop_handle = tokio::spawn(run_ws_loop_with_heartbeat(
        cfg,
        cred_shared,
        bridge,
        shutdown_rx,
        shutdown_tx.clone(),
        None,
        None,
        None,
        80,
        None,
    ));

    let (tcp, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
        .await
        .expect("accept")
        .unwrap();
    let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
    let _auth = ws.next().await.unwrap().unwrap();
    let _hb0 = ws.next().await.unwrap().unwrap();
    ws.send(Message::Text(
        json!({
            "type": "heartbeat_ack",
            "abiProfile": ABI_PROFILE_EDGE,
            "serverId": "srv_sat_1",
            "nodeId": "5287571499",
            "daemonVersion": DAEMON_VERSION,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.open",
            "terminalId": "sched-term-sat-1",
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
            if v["type"] == "machine.terminal.opened" {
                break;
            }
        }
    })
    .await
    .expect("opened frame");

    // Saturate outbound PTY queue while pausing WebSocket reads before closing.
    let flood = base64::engine::general_purpose::STANDARD.encode(
        b"while :; do printf '0123456789abcdef0123456789abcdef\\n'; done\n",
    );
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.input",
            "terminalId": "sched-term-sat-1",
            "data": flood,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(350)).await;

    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.close",
            "terminalId": "sched-term-sat-1",
            "reason": "sat_close",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let exit_msg: Value = tokio::time::timeout(Duration::from_millis(1500), async {
        loop {
            let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let v: Value = serde_json::from_str(&txt).unwrap();
            if v["type"] == "machine.terminal.exit" && v["terminalId"] == "sched-term-sat-1" {
                return v;
            }
        }
    })
    .await
    .expect("close must emit exit promptly even after flood backlog saturation");
    assert_eq!(exit_msg["reason"], "sat_close");

    // Reopen the exact same terminalId and ensure fresh session output is NOT suppressed.
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.open",
            "terminalId": "sched-term-sat-1",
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
            if v["type"] == "machine.terminal.opened" && v["terminalId"] == "sched-term-sat-1" {
                break;
            }
        }
    })
    .await
    .expect("reopen opened frame");

    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.input",
            "terminalId": "sched-term-sat-1",
            "data": base64::engine::general_purpose::STANDARD.encode(b"printf 'REOPEN_OK_42\\n'\n"),
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let mut seen = String::new();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let v: Value = serde_json::from_str(&txt).unwrap();
            if v["type"] == "machine.terminal.output" && v["terminalId"] == "sched-term-sat-1" {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(v["data"].as_str().unwrap())
                    .unwrap();
                seen.push_str(&String::from_utf8_lossy(&bytes));
                if seen.contains("REOPEN_OK_42") {
                    break;
                }
            }
        }
    })
    .await
    .expect("reopened terminal must still emit output");

    let _ = shutdown_tx.send(true);
    let exit = tokio::time::timeout(Duration::from_secs(3), loop_handle)
        .await
        .expect("shutdown join timeout")
        .unwrap();
    assert_eq!(exit, ConnectionExitReason::Shutdown);
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn run_ws_loop_preserves_resumable_pty_across_real_ws_disconnect_and_reattach() {
    use base64::Engine as _;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let dir = std::env::temp_dir().join(format!(
        "imcodes_ws_reattach_e2e_{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let work_cwd = dir.join("work_dir");
    std::fs::create_dir_all(&work_cwd).unwrap();
    let work_cwd_canon = std::fs::canonicalize(&work_cwd).unwrap();

    let cfg = EdgeConfig {
        credential_path: crate::config::default_credential_path(&dir),
        state_dir: dir.clone(),
        binary_path: None,
        log_level: "info".into(),
        headless: true,
    };
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_reattach_1".to_string(),
        server_url: format!("http://{addr}"),
        token: "tok_reattach_1".to_string(),
        node_id: Some("5287571499".to_string()),
        install_id: "inst_reattach".into(),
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

    let loop_handle = tokio::spawn(run_ws_loop_with_heartbeat(
        cfg,
        cred_shared,
        bridge,
        shutdown_rx,
        shutdown_tx.clone(),
        None,
        None,
        None,
        80,
        None,
    ));

    // Connection 1
    let (tcp1, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
        .await
        .expect("accept conn 1")
        .unwrap();
    let mut ws1 = tokio_tungstenite::accept_async(tcp1).await.unwrap();
    let auth1: Value = serde_json::from_str(&ws1.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    let caps1 = auth1["capabilities"].as_array().unwrap();
    assert!(caps1.iter().any(|c| c == MACHINE_TERMINAL_REATTACH_CAPABILITY));
    let _hb1 = ws1.next().await.unwrap().unwrap();

    ws1.send(Message::Text(
        json!({
            "type": "heartbeat_ack",
            "abiProfile": ABI_PROFILE_EDGE,
            "serverId": "srv_reattach_1",
            "nodeId": "5287571499",
            "daemonVersion": DAEMON_VERSION,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    ws1.send(Message::Text(
        json!({
            "type": "machine.terminal.open",
            "terminalId": "trm_e2e_1",
            "cols": 80,
            "rows": 24,
            "shell": "sh",
            "resumable": true,
            "ownerId": "usr_owner_1",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let opened1 = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let v: Value = serde_json::from_str(&ws1.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
            if v["type"] == "machine.terminal.opened" {
                return v;
            }
        }
    })
    .await
    .expect("opened1");
    let shell_pid = opened1["pid"].as_u64().unwrap();

    let setup_cmd = format!(
        "cd '{}'\nprintf 'PID1=%s\\n' \"$$\"\n(sleep 0.25; printf 'WHILE_OFFLINE_ALIVE\\n') &\n",
        work_cwd_canon.display()
    );
    ws1.send(Message::Text(
        json!({
            "type": "machine.terminal.input",
            "terminalId": "trm_e2e_1",
            "data": base64::engine::general_purpose::STANDARD.encode(setup_cmd.as_bytes()),
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let mut max_seq = 0u64;
    let mut seen1 = String::new();
    tokio::time::timeout(Duration::from_secs(3), async {
        while !seen1.contains(&format!("PID1={shell_pid}")) {
            let v: Value = serde_json::from_str(&ws1.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
            if v["type"] == "machine.terminal.output" {
                max_seq = max_seq.max(v["seq"].as_u64().unwrap());
                seen1.push_str(&String::from_utf8_lossy(
                    &base64::engine::general_purpose::STANDARD
                        .decode(v["data"].as_str().unwrap())
                        .unwrap(),
                ));
            }
        }
    })
    .await
    .expect("initial shell output");

    // Abruptly sever WS connection 1
    drop(ws1);

    // Accept Connection 2 and verify NO buffered terminal frames leak before heartbeat_ack
    let (tcp2, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
        .await
        .expect("accept conn 2")
        .unwrap();
    let mut ws2 = tokio_tungstenite::accept_async(tcp2).await.unwrap();
    let auth2: Value = serde_json::from_str(&ws2.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    assert_eq!(auth2["type"], "auth");
    let hb2: Value = serde_json::from_str(&ws2.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
    assert_eq!(hb2["type"], "heartbeat");

    // Wait briefly while still unauthenticated to assert zero pre-auth terminal frames
    let pre_auth_deadline = tokio::time::Instant::now() + Duration::from_millis(300);
    loop {
        let remaining = pre_auth_deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, ws2.next()).await {
            Err(_) => break,
            Ok(Some(Ok(Message::Text(txt)))) => {
                let v: Value = serde_json::from_str(&txt).unwrap();
                assert_eq!(
                    v["type"], "heartbeat",
                    "no buffered terminal frames may be emitted before heartbeat_ack; got: {v}"
                );
            }
            Ok(other) => {
                panic!("unexpected pre-auth frame on ws2 before heartbeat_ack: {other:?}");
            }
        }
    }

    ws2.send(Message::Text(
        json!({
            "type": "heartbeat_ack",
            "abiProfile": ABI_PROFILE_EDGE,
            "serverId": "srv_reattach_1",
            "nodeId": "5287571499",
            "daemonVersion": DAEMON_VERSION,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let sync = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let v: Value = serde_json::from_str(&ws2.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
            if v["type"] == "machine.terminal.sync" {
                return v;
            }
        }
    })
    .await
    .expect("machine.terminal.sync on reconnect");
    assert_eq!(sync["sessions"][0]["terminalId"], "trm_e2e_1");

    // Reattach and verify missed offline output + same shell PID & cwd + interactive input
    ws2.send(Message::Text(
        json!({
            "type": "machine.terminal.attach",
            "terminalId": "trm_e2e_1",
            "ownerId": "usr_owner_1",
            "cols": 80,
            "rows": 24,
            "afterSeq": max_seq,
            "requestId": "req_reattach_2",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    ws2.send(Message::Text(
        json!({
            "type": "machine.terminal.input",
            "terminalId": "trm_e2e_1",
            "data": base64::engine::general_purpose::STANDARD.encode(
                b"printf 'AFTER=%s:%s\\n' \"$$\" \"$(pwd)\"\n",
            ),
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let mut seen2 = String::new();
    tokio::time::timeout(Duration::from_secs(3), async {
        let expected_after = format!("AFTER={shell_pid}:{}", work_cwd_canon.display());
        while !seen2.contains("WHILE_OFFLINE_ALIVE") || !seen2.contains(&expected_after) {
            let v: Value = serde_json::from_str(&ws2.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
            if v["type"] == "machine.terminal.output" {
                let s = v["seq"].as_u64().unwrap();
                assert!(s > max_seq);
                max_seq = s;
                seen2.push_str(&String::from_utf8_lossy(
                    &base64::engine::general_purpose::STANDARD
                        .decode(v["data"].as_str().unwrap())
                        .unwrap(),
                ));
            }
        }
    })
    .await
    .expect("missed output and post-reattach command");

    ws2.send(Message::Text(
        json!({
            "type": "machine.terminal.close",
            "terminalId": "trm_e2e_1",
            "reason": "e2e_done",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let _ = shutdown_tx.send(true);
    let exit = tokio::time::timeout(Duration::from_secs(3), loop_handle)
        .await
        .expect("shutdown join timeout")
        .unwrap();
    assert_eq!(exit, ConnectionExitReason::Shutdown);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn shutdown_exits_promptly_during_reconnect_backoff() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let unused_addr = listener.local_addr().unwrap();
    drop(listener);

    let dir = std::env::temp_dir().join(format!(
        "imcodes_ws_backoff_shut_{}",
        uuid::Uuid::new_v4()
    ));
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
        server_id: "srv_shut".into(),
        server_url: format!("http://{unused_addr}"),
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
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let loop_handle = tokio::spawn(run_ws_loop(
        cfg,
        cred,
        bridge,
        shutdown_rx,
        shutdown_tx.clone(),
    ));

    tokio::time::sleep(Duration::from_millis(80)).await;
    let _ = shutdown_tx.send(true);
    let exit = tokio::time::timeout(Duration::from_secs(1), loop_handle)
        .await
        .expect("run_ws_loop must exit promptly on shutdown during backoff")
        .unwrap();
    assert_eq!(exit, ConnectionExitReason::Shutdown);
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn ordinary_shutdown_waits_for_in_flight_upgrade_rollback_before_exiting() {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let dir = std::env::temp_dir().join(format!(
        "imcodes_ws_shut_rollback_{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();

    let target_exe = dir.join("imcodes-edge-linux");
    let original_bytes = b"#!/bin/sh\necho 0.0.1\n";
    std::fs::write(&target_exe, original_bytes).unwrap();
    std::fs::set_permissions(&target_exe, std::fs::Permissions::from_mode(0o755)).unwrap();

    let spawned_flag = dir.join("spawned.flag");
    let ver = "2026.12.8888";
    let replacement_script = format!(
        "#!/bin/sh\n\
if [ \"$1\" = \"--version\" ]; then\n\
  echo {ver}\n\
  exit 0\n\
fi\n\
touch \"{}\"\n\
sleep 3\n\
exit 1\n",
        spawned_flag.display()
    )
    .into_bytes();
    let replacement_sha = crate::enrollment::sha256_hex(&replacement_script);
    let replacement_len = replacement_script.len();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let srv_payload = replacement_script.clone();
    let srv_task = tokio::spawn(async move {
        let mut ws_guard = None;
        for _ in 0..4 {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let mut peek_buf = [0u8; 32];
            let n = stream.peek(&mut peek_buf).await.unwrap_or(0);
            let head = String::from_utf8_lossy(&peek_buf[..n]);
            if head.starts_with("GET /api/enroll/") {
                let mut req_buf = vec![0u8; 4096];
                let _ = stream.read(&mut req_buf).await;
                let resp_head = format!(
                    "HTTP/1.1 200 OK\r\n\
x-imcodes-node-artifact-abi-profile: {ABI_PROFILE_EDGE}\r\n\
x-imcodes-node-artifact-sha256: {replacement_sha}\r\n\
x-imcodes-node-artifact-filename: imcodes-edge-linux\r\n\
x-imcodes-node-artifact-version: {ver}\r\n\
x-imcodes-node-artifact-size-bytes: {replacement_len}\r\n\
Content-Length: {replacement_len}\r\n\
Connection: close\r\n\r\n"
                );
                let _ = stream.write_all(resp_head.as_bytes()).await;
                let _ = stream.write_all(&srv_payload).await;
                let _ = stream.flush().await;
                let _ = stream.shutdown().await;
            } else {
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                let _auth = ws.next().await;
                let _hb = ws.next().await;
                ws.send(Message::Text(
                    json!({
                        "type": "heartbeat_ack",
                        "abiProfile": ABI_PROFILE_EDGE,
                        "serverId": "srv_rb",
                        "nodeId": "1234567890",
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
                ws.send(Message::Text(
                    json!({
                        "type": "daemon.upgrade",
                        "targetVersion": ver,
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
                ws_guard = Some(ws);
            }
        }
        drop(ws_guard);
    });

    let cfg = EdgeConfig {
        credential_path: crate::config::default_credential_path(&dir),
        state_dir: dir.clone(),
        binary_path: Some(target_exe.clone()),
        log_level: "info".into(),
        headless: true,
    };
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_rb".into(),
        server_url: format!("http://{addr}"),
        node_id: Some("1234567890".into()),
        token: "tok".into(),
        install_id: "inst".into(),
        abi_profile: ABI_PROFILE_EDGE.into(),
        node_role: "controlled".into(),
        ref_name: None,
        display_name: None,
        enrolled_at: None,
        bound_user: None,
        claim_state: None,
    };
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let mut loop_handle = tokio::spawn(run_ws_loop(
        cfg.clone(),
        cred,
        bridge,
        shutdown_rx,
        shutdown_tx.clone(),
    ));

    // Wait until the replacement script has actually launched (meaning backup + overwrite +
    // --version probe completed and health-lease verification is active).
    let wait_flag_deadline = Instant::now() + Duration::from_secs(5);
    while !spawned_flag.exists() {
        assert!(
            Instant::now() < wait_flag_deadline,
            "replacement binary never entered health verification"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        dir.join("imcodes-edge-linux.upgrade-old").exists(),
        "backup must exist while health verification is in flight"
    );

    // Fire an ordinary SIGTERM/ctrl-C shutdown mid-transaction: must NOT truncate rollback
    // at 2s while the unhealthy replacement (sleeping 3s) is still being verified.
    let _ = shutdown_tx.send(true);
    assert!(
        tokio::time::timeout(Duration::from_millis(2200), &mut loop_handle)
            .await
            .is_err(),
        "ordinary shutdown must not return before in-flight upgrade rollback finishes"
    );

    let exit = tokio::time::timeout(Duration::from_secs(5), loop_handle)
        .await
        .expect("run_ws_loop must exit after rollback finishes")
        .unwrap();
    assert_eq!(exit, ConnectionExitReason::Shutdown);

    assert_eq!(
        std::fs::read(&target_exe).unwrap(),
        original_bytes,
        "original binary must be restored from .upgrade-old before shutdown exits"
    );
    assert!(
        !dir.join("imcodes-edge-linux.upgrade-old").exists(),
        "backup file should have been moved back to target_exe"
    );
    let rec: crate::upgrade::UpgradeResultRecord = serde_json::from_str(
        &std::fs::read_to_string(cfg.upgrade_result_path()).unwrap(),
    )
    .unwrap();
    assert!(!rec.ok);
    assert!(rec.rolled_back);
    assert_eq!(
        rec.reason.as_deref(),
        Some("replacement_exited_before_healthy")
    );

    srv_task.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn ws_writer_bounds_kvm_frames_under_paused_sink_drops_old_and_clears_on_stop() {
    use crate::kvm::driver::{KvmCapturedFrame, KvmDriver, KvmHidCommand, KvmMsdRequest, KvmProbeResult};
    use futures_util::future::BoxFuture;

    struct BurstKvmDriver;
    impl KvmDriver for BurstKvmDriver {
        fn driver_id(&self) -> &'static str { "burst_ws" }
        fn backend_id(&self) -> String { "kvmd".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            Box::pin(async {
                KvmProbeResult {
                    available: true,
                    backend: Some("kvmd".to_string()),
                    video_mjpeg: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, crate::kvm::KvmError>> {
            Box::pin(async { Err(crate::kvm::KvmError::new("streamer_unavailable", "no snap")) })
        }
        fn start_stream(
            &self,
            frame_tx: mpsc::Sender<Result<KvmCapturedFrame, crate::kvm::KvmError>>,
            mut stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), crate::kvm::KvmError>> {
            Box::pin(async move {
                for i in 0..24u8 {
                    if *stop_rx.borrow() {
                        break;
                    }
                    let mut bytes = vec![0xFF, 0xD8, 0xFF, 0xE0, i, 0xFF, 0xD9];
                    bytes.extend(vec![i; 64]);
                    if frame_tx.send(Ok(KvmCapturedFrame { jpeg_bytes: bytes, width: Some(640), height: Some(480) })).await.is_err() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(38)).await;
                }
                let _ = stop_rx.changed().await;
                Ok(())
            })
        }
        fn send_hid(&self, _cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), crate::kvm::KvmError>> { Box::pin(async { Ok(()) }) }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, crate::kvm::KvmError>> { Box::pin(async { Ok(json!({})) }) }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, crate::kvm::KvmError>> { Box::pin(async { Ok(json!({})) }) }
    }

    let kvm = Arc::new(KvmPlugin::from_driver(Arc::new(BurstKvmDriver)));
    assert!(kvm.probe_capabilities().await.available);
    let (loop_handle, mut ws, gate, _tm, shutdown_tx, dir) =
        spawn_pausable_ws_loop_with_kvm(Duration::from_millis(5_000), Arc::clone(&kvm)).await;
    struct ShutdownOnDrop(watch::Sender<bool>);
    impl Drop for ShutdownOnDrop {
        fn drop(&mut self) {
            let _ = self.0.send(true);
        }
    }
    let _shutdown_guard = ShutdownOnDrop(shutdown_tx.clone());

    // Drain initial kvm.state idle
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let v: Value = serde_json::from_str(&txt).unwrap();
            if v["type"] == crate::kvm::KVM_MSG_STATE {
                break;
            }
        }
    })
    .await
    .expect("initial idle kvm.state");

    gate.pause();
    ws.send(Message::Text(
        json!({ "type": crate::kvm::KVM_MSG_START, "viewerId": "ws-v1", "requestId": "ws-start-1", "fps": 30 })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(3), async {
        while kvm.dropped_frames_count() == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("paused WS writer must trigger bounded drop-oldest frame drops");
    let q = kvm.frame_queue();
    assert!(q.len() <= crate::kvm::KVM_LIMIT_MAX_STREAM_QUEUE_FRAMES);
    assert!(kvm.dropped_frames_count() > 0);

    gate.resume();
    let mut seqs = Vec::new();
    tokio::time::timeout(Duration::from_secs(3), async {
        while seqs.len() < 2 {
            let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let v: Value = serde_json::from_str(&txt).unwrap();
            if v["type"] == crate::kvm::KVM_MSG_FRAME {
                seqs.push(v["seq"].as_u64().unwrap());
            }
        }
    })
    .await
    .expect("resumed kvm.frame");
    assert!(seqs[1] > seqs[0]);
    assert!(seqs[1] > 2, "expected seq jump from dropped older frames: {seqs:?}");

    ws.send(Message::Text(
        json!({ "type": crate::kvm::KVM_MSG_STOP, "viewerId": "ws-v1", "requestId": "ws-stop-1" })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let v: Value = serde_json::from_str(&txt).unwrap();
            if v["type"] == crate::kvm::KVM_MSG_STATE && v["state"] == crate::kvm::KVM_STREAM_STATE_STOPPED {
                break;
            }
        }
    })
    .await
    .expect("stopped kvm.state");

    tokio::time::sleep(Duration::from_millis(80)).await;
    while let Ok(Some(Ok(msg))) = tokio::time::timeout(Duration::from_millis(30), ws.next()).await {
        if let Ok(txt) = msg.into_text() {
            if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                assert_ne!(v["type"], json!(crate::kvm::KVM_MSG_FRAME), "frame emitted after stop: {v}");
            }
        }
    }

    let _ = shutdown_tx.send(true);
    let _ = loop_handle.await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn ws_writer_decouples_inbound_close_from_stalled_pty_write_and_resumes_exit_and_reopen() {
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
            "terminalId": "stalled-term-1",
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
            if v["type"] == "machine.terminal.opened" && v["terminalId"] == "stalled-term-1" {
                break;
            }
        }
    })
    .await
    .expect("opened frame");

    // Suspend outbound WS flush on the first PTY output frame so ws_sink.send hangs in Poll::Pending.
    gate.pause();
    let notified = gate.in_flush_wait.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    let flood = base64::engine::general_purpose::STANDARD.encode(
        b"while :; do printf '0123456789abcdef0123456789abcdef\\n'; done\n",
    );
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.input",
            "terminalId": "stalled-term-1",
            "data": flood,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(3), notified)
        .await
        .expect("ws_writer must enter stalled poll_flush on PTY output");
    assert!(gate.is_paused());

    // While ws_sink.send is STILL suspended in Poll::Pending, inbound close must be read and
    // processed immediately by the control loop (session torn down internally before resume).
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.close",
            "terminalId": "stalled-term-1",
            "reason": "stalled_close",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if terminal_manager.active_count().await == 0
                && terminal_manager.unfinished_task_count().await == 0
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("terminal close must complete internally while ws_sink.send is stalled");
    assert!(
        gate.is_paused(),
        "terminal must finish closing BEFORE socket flush resumes"
    );

    // Also confirm Ping/Pong & inbound loop remain responsive while paused.
    gate.resume();

    // In-flight frame completes cleanly as valid JSON, then prioritized exit frame arrives promptly.
    let mut saw_valid_in_flight_output = false;
    let exit_msg: Value = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let v: Value = serde_json::from_str(&txt)
                .expect("in-flight frame must flush complete valid JSON");
            if v["type"] == "machine.terminal.output" && v["terminalId"] == "stalled-term-1" {
                saw_valid_in_flight_output = true;
            }
            if v["type"] == "machine.terminal.exit" && v["terminalId"] == "stalled-term-1" {
                return v;
            }
        }
    })
    .await
    .expect("resumed transport must flush complete in-flight frame and deliver exit");
    assert!(saw_valid_in_flight_output);
    assert_eq!(exit_msg["reason"], "stalled_close");

    // Reopen the exact same terminalId and confirm fresh output is NOT suppressed.
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.open",
            "terminalId": "stalled-term-1",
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
            if v["type"] == "machine.terminal.opened" && v["terminalId"] == "stalled-term-1" {
                break;
            }
        }
    })
    .await
    .expect("reopen opened frame");

    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.input",
            "terminalId": "stalled-term-1",
            "data": base64::engine::general_purpose::STANDARD.encode(b"printf 'STALLED_REOPEN_OK_77\\n'\n"),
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
            if v["type"] == "machine.terminal.output" && v["terminalId"] == "stalled-term-1" {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(v["data"].as_str().unwrap())
                    .unwrap();
                reopened_out.push_str(&String::from_utf8_lossy(&bytes));
                if reopened_out.contains("STALLED_REOPEN_OK_77") {
                    break;
                }
            }
        }
    })
    .await
    .expect("reopened terminal must emit output after stalled close");

    let _ = shutdown_tx.send(true);
    let outcome = tokio::time::timeout(Duration::from_secs(3), loop_handle)
        .await
        .expect("shutdown join timeout")
        .unwrap();
    assert!(matches!(outcome, ConnectedLoopOutcome::Shutdown));
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn ws_writer_breaks_stalled_socket_after_write_timeout() {
    use base64::Engine as _;

    let (loop_handle, mut ws, gate, _terminal_manager, _shutdown_tx, dir) =
        spawn_pausable_ws_loop(Duration::from_millis(120)).await;

    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.open",
            "terminalId": "wedged-term-1",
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
            if v["type"] == "machine.terminal.opened" && v["terminalId"] == "wedged-term-1" {
                break;
            }
        }
    })
    .await
    .expect("opened frame");

    gate.pause();
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.input",
            "terminalId": "wedged-term-1",
            "data": base64::engine::general_purpose::STANDARD.encode(b"printf 'WEDGED_FRAME\\n'\n"),
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let outcome = tokio::time::timeout(Duration::from_secs(2), loop_handle)
        .await
        .expect("stalled ws_writer must break connection once write timeout expires")
        .unwrap();
    assert!(matches!(outcome, ConnectedLoopOutcome::Disconnected { .. }));
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn ws_writer_natural_child_exit_preserves_trailing_output_before_exit() {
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

    gate.pause();
    let first_output_paused = gate.in_flush_wait.notified();
    tokio::pin!(first_output_paused);
    first_output_paused.as_mut().enable();
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.open",
            "terminalId": "natural-exit-1",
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
            if v["type"] == "machine.terminal.opened" && v["terminalId"] == "natural-exit-1" {
                break;
            }
        }
    })
    .await
    .expect("opened frame");

    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.input",
            "terminalId": "natural-exit-1",
            "data": base64::engine::general_purpose::STANDARD.encode(
                b"printf 'TAIL_FIRST\\nTAIL_SECOND\\n'; exit 0\n"
            ),
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(3), first_output_paused)
        .await
        .expect("first output frame should enter paused ws_sink");
    // Wait for ChildExited to finish draining trailing output and close internally
    // while outbound output flush is still paused.
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if terminal_manager.active_count().await == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("natural child exit must finish internally");

    gate.resume();

    let mut collected = String::new();
    let exit_msg: Value = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let v: Value = serde_json::from_str(&txt).unwrap();
            if v["terminalId"] == "natural-exit-1" {
                if v["type"] == "machine.terminal.output" {
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(v["data"].as_str().unwrap())
                        .unwrap();
                    collected.push_str(&String::from_utf8_lossy(&bytes));
                } else if v["type"] == "machine.terminal.exit" {
                    return v;
                }
            }
        }
    })
    .await
    .expect("natural exit must flush trailing output and exit");
    assert_eq!(exit_msg["exitCode"], 0);
    assert!(
        collected.contains("TAIL_FIRST") && collected.contains("TAIL_SECOND"),
        "trailing output must arrive strictly before natural exit: {collected:?}"
    );

    let _ = shutdown_tx.send(true);
    let outcome = tokio::time::timeout(Duration::from_secs(3), loop_handle)
        .await
        .expect("shutdown join timeout")
        .unwrap();
    assert!(matches!(outcome, ConnectedLoopOutcome::Shutdown));
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn ws_writer_discards_queued_opened_on_early_close_and_allows_reopen() {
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
            "terminalId": "blocker-1",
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
            if v["type"] == "machine.terminal.opened" && v["terminalId"] == "blocker-1" {
                break;
            }
        }
    })
    .await
    .expect("blocker-1 opened");

    gate.pause();
    let notified = gate.in_flush_wait.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    let flood = base64::engine::general_purpose::STANDARD.encode(
        b"while :; do printf 'BLOCKER_FLOOD_LINE_0123456789\\n'; done\n",
    );
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.input",
            "terminalId": "blocker-1",
            "data": flood,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(3), notified)
        .await
        .expect("ws_writer paused in blocker-1 output flush");

    // Open early-close-1 while ws_writer is suspended -> its OPENED sits undelivered in pty_out_rx.
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.open",
            "terminalId": "early-close-1",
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
            if terminal_manager.is_session_active("early-close-1").await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("early-close-1 must reach Active (queueing OPENED) while ws_writer is stalled");

    // Close early-close-1 BEFORE its OPENED could ever be dequeued by ws_writer.
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.close",
            "terminalId": "early-close-1",
            "reason": "closed_before_opened",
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
    .expect("early-close-1 must finish closing while ws_writer is stalled");

    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.close",
            "terminalId": "blocker-1",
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
    .expect("blocker-1 closed");

    // Open a sentinel on pty_out_rx before resuming so observing sentinel OPENED guarantees
    // pty_out_rx drained strictly past any queued frames from early-close-1.
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.open",
            "terminalId": "sentinel-probe-1",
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
            if terminal_manager.is_session_active("sentinel-probe-1").await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("sentinel opened");

    gate.resume();

    let mut early_opened_count = 0usize;
    let mut early_exit_reason: Option<String> = None;
    let mut saw_sentinel_opened = false;
    tokio::time::timeout(Duration::from_secs(3), async {
        while !saw_sentinel_opened || early_exit_reason.is_none() {
            let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let v: Value = serde_json::from_str(&txt).unwrap();
            if v["terminalId"] == "early-close-1" {
                if v["type"] == "machine.terminal.opened" {
                    early_opened_count += 1;
                } else if v["type"] == "machine.terminal.exit" {
                    early_exit_reason = v["reason"].as_str().map(|s| s.to_string());
                }
            } else if v["terminalId"] == "sentinel-probe-1"
                && v["type"] == "machine.terminal.opened"
            {
                saw_sentinel_opened = true;
            }
        }
    })
    .await
    .expect("early-close-1 exit and sentinel opened must arrive");

    assert_eq!(early_exit_reason.as_deref(), Some("closed_before_opened"));
    assert_eq!(
        early_opened_count, 0,
        "undelivered OPENED from closed session must be discarded and never appear after EXIT"
    );

    // Close sentinel cleanly.
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.close",
            "terminalId": "sentinel-probe-1",
            "reason": "cleanup",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    // Reopen exact same terminalId and confirm fresh OPENED + output succeed.
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.open",
            "terminalId": "early-close-1",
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
            if v["terminalId"] == "early-close-1" && v["type"] == "machine.terminal.opened" {
                break;
            }
        }
    })
    .await
    .expect("reopened early-close-1 must emit fresh OPENED");

    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.input",
            "terminalId": "early-close-1",
            "data": base64::engine::general_purpose::STANDARD.encode(b"printf 'REOPEN_EARLY_OK_99\\n'\n"),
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
            if v["terminalId"] == "early-close-1" && v["type"] == "machine.terminal.output" {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(v["data"].as_str().unwrap())
                    .unwrap();
                reopened_out.push_str(&String::from_utf8_lossy(&bytes));
                if reopened_out.contains("REOPEN_EARLY_OK_99") {
                    break;
                }
            }
        }
    })
    .await
    .expect("reopened early-close-1 must deliver output");

    let _ = shutdown_tx.send(true);
    let outcome = tokio::time::timeout(Duration::from_secs(3), loop_handle)
        .await
        .expect("shutdown join timeout")
        .unwrap();
    assert!(matches!(outcome, ConnectedLoopOutcome::Shutdown));
    let _ = std::fs::remove_dir_all(&dir);
}
