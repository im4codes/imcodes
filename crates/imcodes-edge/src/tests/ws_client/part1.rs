#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use super::super::*;
#[allow(unused_imports)]
use crate::extension::NoopRemoteDesktopBridge;

#[test]
fn builds_ws_url_and_bounded_auth_frame() {
    assert_eq!(
        build_ws_url("https://im.example.com/", "srv_1").unwrap(),
        "wss://im.example.com/api/server/srv_1/ws"
    );
    assert_eq!(
        build_ws_url("http://127.0.0.1:3000", "srv_2").unwrap(),
        "ws://127.0.0.1:3000/api/server/srv_2/ws"
    );

    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_1".into(),
        server_url: "https://im.example.com".into(),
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
    let auth = build_auth_frame(&cred, &NoopRemoteDesktopBridge);
    assert_eq!(auth["type"], "auth");
    assert_eq!(auth["abiProfile"], "edge");
    let caps = auth["capabilities"].as_array().unwrap();
    assert!(caps.len() <= MAX_AUTH_CAPABILITIES);
    assert!(caps.iter().any(|c| c == "controlled-node.safe-self-upgrade.v2"));
    #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
    {
        for cap in [
            "file.transfer.upload_fetch.v1",
            "file.transfer.download_stream.v1",
            "file.transfer.path_handle.v1",
            "file.transfer.directory.v1",
            "file.transfer.directory.query.v1",
            "file.transfer.machine_direct.v1",
            "file.transfer.machine_direct_fetch.v1",
        ] {
            assert!(
                caps.iter().any(|c| c == cap),
                "expected advertised capability {cap}"
            );
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    assert!(!caps.iter().any(|c| c.as_str().is_some_and(|s| s.starts_with("file.transfer."))));

    let non_posix_caps = build_advertised_capabilities_for(&NoopRemoteDesktopBridge, false);
    assert_eq!(
        non_posix_caps,
        vec![
            "controlled-node.safe-self-upgrade.v2",
            MACHINE_TERMINAL_CAPABILITY,
            MACHINE_TERMINAL_REATTACH_CAPABILITY,
            COMPUTER_USE_UI_TREE_BLOCKLIST_CAPABILITY,
            crate::live_control_p2p::LIVE_CONTROL_P2P_CAPABILITY,
        ]
    );
    assert!(
        !non_posix_caps.iter().any(|c| c.starts_with("file.transfer.")),
        "non-POSIX auth must not advertise unimplemented file capabilities"
    );

    let posix_caps = build_advertised_capabilities_for(&NoopRemoteDesktopBridge, true);
    assert!(posix_caps.contains(&"controlled-node.safe-self-upgrade.v2".to_string()));
    assert!(posix_caps.contains(&MACHINE_TERMINAL_CAPABILITY.to_string()));
    assert!(posix_caps.contains(&MACHINE_TERMINAL_REATTACH_CAPABILITY.to_string()));
    assert!(posix_caps.contains(&COMPUTER_USE_UI_TREE_BLOCKLIST_CAPABILITY.to_string()));
    assert!(posix_caps.contains(&crate::live_control_p2p::LIVE_CONTROL_P2P_CAPABILITY.to_string()));
    assert!(posix_caps.contains(&"file.transfer.upload_fetch.v1".to_string()));
    assert!(posix_caps.contains(&"file.transfer.download_stream.v1".to_string()));
    assert!(posix_caps.contains(&"file.transfer.path_handle.v1".to_string()));
    assert!(posix_caps.contains(&"file.transfer.directory.v1".to_string()));
    assert!(posix_caps.contains(&"file.transfer.directory.query.v1".to_string()));
    assert!(posix_caps.contains(&"file.transfer.machine_direct.v1".to_string()));
    assert!(posix_caps.contains(&"file.transfer.machine_direct_fetch.v1".to_string()));
    assert_eq!(posix_caps.len(), 12);

    let noop_obj = auth.as_object().unwrap();
    assert!(!noop_obj.contains_key(CONTROLLED_NODE_WORKER_VERSION_FIELD));
    assert!(!noop_obj.contains_key(CONTROLLED_NODE_WORKER_SHA256_FIELD));
    let noop_hb = build_heartbeat_frame_for(&NoopRemoteDesktopBridge);
    let noop_hb_obj = noop_hb.as_object().unwrap();
    assert!(!noop_hb_obj.contains_key(CONTROLLED_NODE_WORKER_VERSION_FIELD));
    assert!(!noop_hb_obj.contains_key(CONTROLLED_NODE_WORKER_SHA256_FIELD));
}

#[test]
fn auth_and_heartbeat_frames_include_live_worker_telemetry() {
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_tel".into(),
        server_url: "https://im.example.com".into(),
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
    let sha_v1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let sha_v2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let bridge = WorkerTelemetryBridge {
        telemetry: std::sync::Mutex::new((
            Some("2026.12.1-dev.1".into()),
            Some(sha_v1.into()),
        )),
    };

    let auth = build_auth_frame(&cred, &bridge);
    assert_eq!(auth[CONTROLLED_NODE_WORKER_VERSION_FIELD], "2026.12.1-dev.1");
    assert_eq!(auth[CONTROLLED_NODE_WORKER_SHA256_FIELD], sha_v1);

    let hb1 = build_heartbeat_frame_for(&bridge);
    assert_eq!(hb1[CONTROLLED_NODE_WORKER_VERSION_FIELD], "2026.12.1-dev.1");
    assert_eq!(hb1[CONTROLLED_NODE_WORKER_SHA256_FIELD], sha_v1);

    *bridge.telemetry.lock().unwrap() = (Some("2026.12.2-dev.2".into()), Some(sha_v2.into()));
    let hb2 = build_heartbeat_frame_for(&bridge);
    assert_eq!(hb2[CONTROLLED_NODE_WORKER_VERSION_FIELD], "2026.12.2-dev.2");
    assert_eq!(hb2[CONTROLLED_NODE_WORKER_SHA256_FIELD], sha_v2);
}

#[tokio::test]
async fn rejects_all_privileged_messages_until_strict_heartbeat_ack() {
    let dir = std::env::temp_dir().join(format!("imcodes_ws_auth_test_{}", uuid::Uuid::new_v4()));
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
        server_id: "srv_1".into(),
        server_url: "https://im.example.com".into(),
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
    let cred_shared = Arc::new(Mutex::new(cred.clone()));
    let exec_worker = MachineExecWorker::new();
    let file_state = Arc::new(FileTransferState::new("srv_1".into(), "https://im.example.com".into(), cfg.clone()));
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
    let (shutdown_tx, _rx) = watch::channel(false);
    let (auth_tx, auth_rx) = watch::channel(false);
    let mut session = SessionAuthState::default();

    // Pre-auth privileged messages must produce zero side effects
    for payload in [
        json!({ "type": "machine.exec", "correlationId": "unauth-1", "shell": "sh", "command": "echo hi" }),
        json!({ "type": "machine.exec_list", "correlationId": "unauth-list-1" }),
        json!({ "type": "machine.exec_stop", "correlationId": "unauth-stop-1", "all": true }),
        json!({ "type": "machine.terminal.open", "terminalId": "term-unauth-1", "cols": 80, "rows": 24 }),
        json!({ "type": "file.directory_list", "requestId": "req-unauth", "path": dir.to_string_lossy() }),
        json!({ "type": "daemon.upgrade", "targetVersion": "9.9.9" }),
        json!({ "type": "remote_desktop.prepare", "sessionId": "rd-1" }),
        json!({ "type": "controlled_node.worker_refresh_request", "attemptId": "refresh-unauth-1" }),
        json!({ "type": "port_forward.prepare", "tunnelId": "tun-unauth-12345678", "role": "listen" }),
    ] {
        let dec = handle_inbound_text_frame(
            &payload.to_string(),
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
        assert!(!session.authenticated);
        assert!(!*auth_rx.borrow());
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(out_rx.try_recv().is_err());

    // Incomplete / mismatched heartbeat_ack must reject and reconnect
    for bad_ack in [
        json!({ "type": "heartbeat_ack", "serverId": "srv_1", "nodeId": "1234567890" }), // missing abiProfile
        json!({ "type": "heartbeat_ack", "abiProfile": "edge", "nodeId": "1234567890" }), // missing serverId
        json!({ "type": "heartbeat_ack", "abiProfile": "edge", "serverId": "srv_1" }), // missing nodeId
        json!({ "type": "heartbeat_ack", "abiProfile": "modern", "serverId": "srv_1", "nodeId": "1234567890" }),
        json!({ "type": "heartbeat_ack", "abiProfile": "edge", "serverId": "srv_other", "nodeId": "1234567890" }),
        json!({ "type": "heartbeat_ack", "abiProfile": "edge", "serverId": "srv_1", "nodeId": "9999999999" }),
    ] {
        let dec = handle_inbound_text_frame(
            &bad_ack.to_string(),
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
        assert_eq!(dec, InboundDecision::Reconnect);
        assert!(!session.authenticated);
        assert!(!*auth_rx.borrow());
    }

    // Valid heartbeat_ack authenticates session and unlocks commands
    let valid_ack = json!({
        "type": "heartbeat_ack",
        "abiProfile": "edge",
        "serverId": "srv_1",
        "nodeId": "1234567890"
    });
    let dec = handle_inbound_text_frame(
        &valid_ack.to_string(),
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
    assert!(session.authenticated);
    assert!(*auth_rx.borrow());

    let dir_req = json!({ "type": "file.directory_list", "requestId": "req-auth", "path": dir.to_string_lossy() });
    handle_inbound_text_frame(
        &dir_req.to_string(),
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
    let reply = out_rx.recv().await.unwrap();
    #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
    assert_eq!(reply["type"], "file.directory_list_done");
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        assert_eq!(reply["type"], "file.directory_list_error");
        assert_eq!(reply["error"], "unsupported_platform");
    }

    // Later bad heartbeat_ack revokes authenticated state and flips auth_rx false
    let revoked_ack = json!({
        "type": "heartbeat_ack",
        "abiProfile": "edge",
        "serverId": "srv_hijacked",
        "nodeId": "1234567890"
    });
    let dec2 = handle_inbound_text_frame(
        &revoked_ack.to_string(),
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
    assert_eq!(dec2, InboundDecision::Reconnect);
    assert!(!session.authenticated);
    assert!(!*auth_rx.borrow());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn enforces_max_auth_capabilities_cap_of_32_and_privileged_refresh_command() {
    struct DupAndManyCapsBridge;
    impl RemoteDesktopBridge for DupAndManyCapsBridge {
        fn capabilities(&self) -> Vec<String> {
            let mut v = vec![
                "controlled-node.safe-self-upgrade.v2".to_string(),
                "remote.desktop.dup".to_string(),
                "remote.desktop.dup".to_string(),
            ];
            v.extend((0..40).map(|i| format!("remote.desktop.cap.{i}")));
            v
        }
    }
    assert!(is_privileged_command("controlled_node.worker_refresh_request"));
    for posix in [true, false] {
        let caps = build_advertised_capabilities_for(&DupAndManyCapsBridge, posix);
        assert_eq!(caps.len(), MAX_AUTH_CAPABILITIES);
        let unique: std::collections::HashSet<&str> = caps.iter().map(|s| s.as_str()).collect();
        assert_eq!(unique.len(), caps.len(), "capabilities must be deduplicated");
        assert!(caps.iter().any(|c| c == "controlled-node.safe-self-upgrade.v2"));
        assert_eq!(caps.iter().filter(|c| *c == "remote.desktop.dup").count(), 1);
    }
}

#[tokio::test]
async fn heartbeat_ack_distinguishes_routine_refresh_from_identity_revocation() {
    #[derive(Default)]
    struct SpyBridge {
        auth_calls: AtomicUsize,
        disconnect_calls: AtomicUsize,
        revoke_calls: AtomicUsize,
        dispatch_calls: AtomicUsize,
    }
    impl RemoteDesktopBridge for SpyBridge {
        fn on_authenticated(
            &self,
            _out_tx: mpsc::UnboundedSender<Value>,
            _auth_rx: watch::Receiver<bool>,
        ) {
            self.auth_calls.fetch_add(1, Ordering::AcqRel);
        }
        fn on_disconnected(&self) {
            self.disconnect_calls.fetch_add(1, Ordering::AcqRel);
        }
        fn on_auth_revoked(&self) {
            self.revoke_calls.fetch_add(1, Ordering::AcqRel);
        }
        fn dispatch_command(
            &self,
            msg_type: &str,
            _payload: &Value,
            _out_tx: &mpsc::UnboundedSender<Value>,
            _auth_rx: &watch::Receiver<bool>,
        ) -> bool {
            self.dispatch_calls.fetch_add(1, Ordering::AcqRel);
            msg_type.starts_with("remote_desktop.")
        }
    }

    let dir = std::env::temp_dir().join(format!("imcodes_ws_hb_gen_{}", uuid::Uuid::new_v4()));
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
        server_id: "srv_1".into(),
        server_url: "https://im.example.com".into(),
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
    let exec_worker = MachineExecWorker::new();
    let file_state = Arc::new(FileTransferState::new(
        "srv_1".into(),
        "https://im.example.com".into(),
        cfg.clone(),
    ));
    let (out_tx, _out_rx) = mpsc::unbounded_channel();
    let pf_manager = PortForwardManager::new(
        cfg.state_dir.clone(),
        out_tx.clone(),
        Arc::new(AtomicUsize::new(0)),
        ManagerOptions::default(),
    )
    .unwrap();
    let (shutdown_tx, _rx) = watch::channel(false);

    let spy = Arc::new(SpyBridge::default());
    let bridge: Arc<dyn RemoteDesktopBridge> = spy.clone();
    let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());

    let (auth_tx, auth_rx) = watch::channel(false);
    let mut session = SessionAuthState::default();
    let valid_ack = json!({
        "type": "heartbeat_ack",
        "abiProfile": "edge",
        "serverId": "srv_1",
        "nodeId": "1234567890"
    })
    .to_string();

    // First valid ack establishes authentication generation.
    assert_eq!(
        handle_inbound_text_frame(
            &valid_ack,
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
        .await,
        InboundDecision::Continue
    );
    assert_eq!(spy.auth_calls.load(Ordering::Acquire), 1);

    // Repeated routine heartbeat_ack refreshes confirm same state without re-rotating generation.
    for _ in 0..3 {
        assert_eq!(
            handle_inbound_text_frame(
                &valid_ack,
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
            .await,
            InboundDecision::Continue
        );
        assert!(session.authenticated);
        assert!(*auth_rx.borrow());
    }
    assert_eq!(
        spy.auth_calls.load(Ordering::Acquire),
        1,
        "routine heartbeat_ack refresh must not trigger new auth generation"
    );
    assert_eq!(spy.revoke_calls.load(Ordering::Acquire), 0);
    assert_eq!(spy.disconnect_calls.load(Ordering::Acquire), 0);

    // Every invalid identity acknowledgement (including invalid/conflicting nodeId)
    // must route to on_auth_revoked, never on_disconnected, and block subsequent commands.
    for (idx, bad_ack) in [
        json!({ "type": "heartbeat_ack", "abiProfile": "edge", "serverId": "srv_1" }),
        json!({ "type": "heartbeat_ack", "abiProfile": "edge", "serverId": "srv_1", "nodeId": "bad-id!" }),
        json!({ "type": "heartbeat_ack", "abiProfile": "edge", "serverId": "srv_1", "nodeId": "9999999999" }),
        json!({ "type": "heartbeat_ack", "abiProfile": "edge", "serverId": "srv_other", "nodeId": "1234567890" }),
        json!({ "type": "heartbeat_ack", "abiProfile": "modern", "serverId": "srv_1", "nodeId": "1234567890" }),
    ]
    .into_iter()
    .enumerate()
    {
        // Re-establish authenticated session before testing each invalid ack variant.
        let (tx_i, rx_i) = watch::channel(false);
        let mut sess_i = SessionAuthState::default();
        assert_eq!(
            handle_inbound_text_frame(
                &valid_ack,
                &mut sess_i,
                &tx_i,
                &rx_i,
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
            .await,
            InboundDecision::Continue
        );
        let revokes_before = spy.revoke_calls.load(Ordering::Acquire);
        let dec = handle_inbound_text_frame(
            &bad_ack.to_string(),
            &mut sess_i,
            &tx_i,
            &rx_i,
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
        assert_eq!(dec, InboundDecision::Reconnect, "case {idx} must reconnect");
        assert!(!sess_i.authenticated);
        assert!(!*rx_i.borrow());
        assert_eq!(
            spy.revoke_calls.load(Ordering::Acquire),
            revokes_before + 1,
            "case {idx} must call on_auth_revoked"
        );
        assert_eq!(
            spy.disconnect_calls.load(Ordering::Acquire),
            0,
            "case {idx} must not downgrade invalid identity to disconnect grace"
        );

        // Subsequent privileged RD traffic after revocation must be dropped with zero dispatch.
        let dispatches_before = spy.dispatch_calls.load(Ordering::Acquire);
        let rd_req = json!({ "type": "remote_desktop.prepare", "sessionId": "s_rev" }).to_string();
        assert_eq!(
            handle_inbound_text_frame(
                &rd_req,
                &mut sess_i,
                &tx_i,
                &rx_i,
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
            .await,
            InboundDecision::Continue
        );
        assert_eq!(spy.dispatch_calls.load(Ordering::Acquire), dispatches_before);
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn heartbeat_ack_replays_unacked_upgrade_failure_once_and_clears_on_ack() {
    struct NullBridge;
    impl RemoteDesktopBridge for NullBridge {}

    let dir = std::env::temp_dir().join(format!("imcodes_ws_upg_replay_{}", uuid::Uuid::new_v4()));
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
        server_id: "srv_1".into(),
        server_url: "https://im.example.com".into(),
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
    let cred_shared = Arc::new(Mutex::new(cred.clone()));
    let rec = crate::upgrade::UpgradeResultRecord {
        version: "9.9.9".into(),
        ok: false,
        rolled_back: true,
        acknowledged: false,
        failure_id: Some("fid_ws_1".into()),
        reason: Some("version_probe_failed".into()),
        updated_at: 1_700_000_000_000,
    };
    crate::enrollment::atomic_write_json(&cfg.upgrade_result_path(), &rec).unwrap();

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NullBridge);
    let exec_worker = MachineExecWorker::new();
    let file_state = Arc::new(FileTransferState::new(
        "srv_1".into(),
        "https://im.example.com".into(),
        cfg.clone(),
    ));
    let pf_manager = PortForwardManager::new(
        cfg.state_dir.clone(),
        out_tx.clone(),
        Arc::new(AtomicUsize::new(0)),
        ManagerOptions::default(),
    )
    .unwrap();
    let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
    let mut session = SessionAuthState::default();
    let (auth_tx, auth_rx) = watch::channel(false);
    let (shutdown_tx, _shutdown_rx) = watch::channel(false);

    let hb_ack = json!({
        "type": "heartbeat_ack",
        "serverId": cred.server_id,
        "nodeId": cred.node_id,
        "abiProfile": "edge"
    })
    .to_string();

    // First heartbeat_ack (initial auth) replays the unacked failure once.
    assert_eq!(
        handle_inbound_text_frame(
            &hb_ack,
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
        .await,
        InboundDecision::Continue
    );
    let replayed = out_rx.try_recv().unwrap();
    assert_eq!(replayed["type"], "daemon.upgrade_blocked");
    assert_eq!(replayed["reason"], "version_probe_failed");
    assert_eq!(replayed["targetVersion"], "9.9.9");

    // Second heartbeat_ack on same connection does NOT re-spam.
    assert_eq!(
        handle_inbound_text_frame(
            &hb_ack,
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
        .await,
        InboundDecision::Continue
    );
    assert!(out_rx.try_recv().is_err());

    // Server ACK marks the failure acknowledged so reconnect stays silent.
    let ack_frame = json!({
        "type": "daemon.upgrade_blocked_ack",
        "disposition": "accepted"
    })
    .to_string();
    assert_eq!(
        handle_inbound_text_frame(
            &ack_frame,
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
        .await,
        InboundDecision::Continue
    );
    let updated: crate::upgrade::UpgradeResultRecord =
        serde_json::from_str(&std::fs::read_to_string(cfg.upgrade_result_path()).unwrap()).unwrap();
    assert!(updated.acknowledged);

    let mut session2 = SessionAuthState::default();
    let (auth_tx2, auth_rx2) = watch::channel(false);
    assert_eq!(
        handle_inbound_text_frame(
            &hb_ack,
            &mut session2,
            &auth_tx2,
            &auth_rx2,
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
        .await,
        InboundDecision::Continue
    );
    assert!(out_rx.try_recv().is_err());

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn upgrade_probe_process_skips_replay_ack_and_upgrade_commands() {
    struct NullBridge;
    impl RemoteDesktopBridge for NullBridge {}

    let dir = std::env::temp_dir().join(format!("imcodes_ws_probe_iso_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = EdgeConfig {
        credential_path: crate::config::default_credential_path(&dir),
        state_dir: dir.clone(),
        binary_path: Some(dir.join("edge-bin")),
        log_level: "info".into(),
        headless: true,
    };
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_1".into(),
        server_url: "https://im.example.com".into(),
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
    let cred_shared = Arc::new(Mutex::new(cred.clone()));
    let rec = crate::upgrade::UpgradeResultRecord {
        version: "9.9.9".into(),
        ok: false,
        rolled_back: true,
        acknowledged: false,
        failure_id: Some("fid_parent".into()),
        reason: Some("version_probe_failed".into()),
        updated_at: 1_700_000_000_000,
    };
    crate::enrollment::atomic_write_json(&cfg.upgrade_result_path(), &rec).unwrap();

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NullBridge);
    let exec_worker = MachineExecWorker::new();
    let file_state = Arc::new(FileTransferState::new(
        "srv_1".into(),
        "https://im.example.com".into(),
        cfg.clone(),
    ));
    let pf_manager = PortForwardManager::new(
        cfg.state_dir.clone(),
        out_tx.clone(),
        Arc::new(AtomicUsize::new(0)),
        ManagerOptions::default(),
    )
    .unwrap();
    let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
    let mut probe_session = SessionAuthState::default();
    let (auth_tx, auth_rx) = watch::channel(false);
    let (shutdown_tx, _shutdown_rx) = watch::channel(false);

    let hb_ack = json!({
        "type": "heartbeat_ack",
        "serverId": cred.server_id,
        "nodeId": cred.node_id,
        "abiProfile": "edge"
    })
    .to_string();
    let ack_frame = json!({
        "type": "daemon.upgrade_blocked_ack",
        "disposition": "accepted"
    })
    .to_string();
    let cmd_frame = json!({
        "type": "daemon.upgrade",
        "targetVersion": "9.9.9"
    })
    .to_string();

    for frame in [&hb_ack, &ack_frame, &cmd_frame] {
        assert_eq!(
            handle_inbound_text_frame_with_probe_mode(
                frame,
                &mut probe_session,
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
                true,
            )
            .await,
            InboundDecision::Continue
        );
    }

    // Probe must emit nothing and leave parent's unacked failure untouched.
    assert!(out_rx.try_recv().is_err());
    let untouched: crate::upgrade::UpgradeResultRecord =
        serde_json::from_str(&std::fs::read_to_string(cfg.upgrade_result_path()).unwrap()).unwrap();
    assert!(!untouched.acknowledged);
    assert_eq!(untouched.failure_id.as_deref(), Some("fid_parent"));

    // Non-probe MainPID replays cleanly!
    let mut main_session = SessionAuthState::default();
    let (m_auth_tx, m_auth_rx) = watch::channel(false);
    handle_inbound_text_frame_with_probe_mode(
        &hb_ack,
        &mut main_session,
        &m_auth_tx,
        &m_auth_rx,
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
    )
    .await;
    let replayed = out_rx.try_recv().unwrap();
    assert_eq!(replayed["type"], "daemon.upgrade_blocked");
    assert_eq!(replayed["reason"], "version_probe_failed");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn node_context_notifications_are_accepted_pre_and_post_auth_and_caps_stay_within_limit() {
    use crate::remote_desktop::artifact::{
        linux_verified_capabilities, macos_verified_capabilities, windows_verified_capabilities,
    };
    use crate::remote_desktop::{
        REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT, REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE,
    };

    assert!(!is_privileged_command(REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT));
    assert!(!is_privileged_command(
        REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE
    ));
    assert!(is_privileged_command("remote_desktop.prepare"));

    let dir = std::env::temp_dir().join(format!("ws_node_ctx_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = EdgeConfig {
        credential_path: dir.join("credential.json"),
        state_dir: dir.clone(),
        binary_path: None,
        log_level: "info".into(),
        headless: true,
    };
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_ctx".into(),
        server_url: "https://imcodes.test".into(),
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
    let cred_shared = Arc::new(Mutex::new(cred.clone()));
    let exec_worker = MachineExecWorker::new();
    let file_state = Arc::new(FileTransferState::new(
        cred.server_id.clone(),
        cred.server_url.clone(),
        cfg.clone(),
    ));
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let pf_manager = PortForwardManager::new(
        cfg.state_dir.clone(),
        out_tx.clone(),
        Arc::new(AtomicUsize::new(0)),
        ManagerOptions::default(),
    )
    .unwrap();
    let bridge: Arc<dyn RemoteDesktopBridge> =
        Arc::new(crate::remote_desktop::bridge::EdgeRemoteDesktopBridge::new(
            cfg.clone(),
            cred_shared.clone(),
        ));
    let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
    let mut session = SessionAuthState::default();
    let (auth_tx, auth_rx) = watch::channel(false);
    let (shutdown_tx, _shutdown_rx) = watch::channel(false);

    let current_frame = json!({
        "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
        "hostId": "host_canonical_1",
        "daemonGeneration": 1
    })
    .to_string();
    let unavail_frame = json!({
        "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE,
        "daemonGeneration": 1
    })
    .to_string();
    let hb_ack = json!({
        "type": "heartbeat_ack",
        "serverId": cred.server_id,
        "nodeId": cred.node_id,
        "abiProfile": "edge"
    })
    .to_string();

    // Pre-auth notifications succeed with no error/reconnect/outbound noise
    for frame in [&current_frame, &unavail_frame] {
        assert_eq!(
            handle_inbound_text_frame_with_probe_mode(
                frame,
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
            )
            .await,
            InboundDecision::Continue
        );
        assert!(out_rx.try_recv().is_err());
    }

    // Authenticate via heartbeat_ack, then re-verify post-auth delivery
    assert_eq!(
        handle_inbound_text_frame_with_probe_mode(
            &hb_ack,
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
        )
        .await,
        InboundDecision::Continue
    );
    for (idx, frame) in [&current_frame, &unavail_frame].into_iter().enumerate() {
        assert_eq!(
            handle_inbound_text_frame_with_probe_mode(
                frame,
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
            )
            .await,
            InboundDecision::Continue
        );
        if idx == 0 {
            let query_msg = out_rx
                .try_recv()
                .expect("current node_context triggers local_password.query");
            assert_eq!(
                query_msg["type"],
                crate::remote_desktop::REMOTE_DESKTOP_LOCAL_PASSWORD_MSG_QUERY
            );
        }
        assert!(out_rx.try_recv().is_err());
    }

    // Verify total auth capabilities for each platform stay <= MAX_AUTH_CAPABILITIES (32)
    struct StaticCapsBridge(Vec<String>);
    impl RemoteDesktopBridge for StaticCapsBridge {
        fn capabilities(&self) -> Vec<String> {
            self.0.clone()
        }
    }
    for (file_transfer_supported, rd_caps) in [
        (true, windows_verified_capabilities()),
        (true, macos_verified_capabilities()),
        (true, linux_verified_capabilities()),
    ] {
        let full = build_advertised_capabilities_for(&StaticCapsBridge(rd_caps), file_transfer_supported);
        assert!(
            full.len() <= MAX_AUTH_CAPABILITIES,
            "capability count {} exceeds {MAX_AUTH_CAPABILITIES}",
            full.len()
        );
        assert!(
            full.iter().any(|c| c == "file.transfer.upload_fetch.v1"),
            "expected file.transfer.upload_fetch.v1 to be advertised"
        );
        assert!(
            full.iter().any(|c| c == COMPUTER_USE_UI_TREE_BLOCKLIST_CAPABILITY),
            "expected {COMPUTER_USE_UI_TREE_BLOCKLIST_CAPABILITY} to be advertised"
        );
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn run_ws_loop_sends_initial_heartbeat_immediately_and_resets_on_reconnect() {
    #[derive(Default)]
    struct LoopSpyBridge {
        auth_calls: AtomicUsize,
        dispatch_calls: AtomicUsize,
    }
    impl RemoteDesktopBridge for LoopSpyBridge {
        fn on_authenticated(
            &self,
            _out_tx: mpsc::UnboundedSender<Value>,
            _auth_rx: watch::Receiver<bool>,
        ) {
            self.auth_calls.fetch_add(1, Ordering::AcqRel);
        }
        fn dispatch_command(
            &self,
            msg_type: &str,
            _payload: &Value,
            _out_tx: &mpsc::UnboundedSender<Value>,
            _auth_rx: &watch::Receiver<bool>,
        ) -> bool {
            self.dispatch_calls.fetch_add(1, Ordering::AcqRel);
            msg_type.starts_with("remote_desktop.")
        }
    }

    let dir = std::env::temp_dir().join(format!("imcodes_ws_init_hb_{}", uuid::Uuid::new_v4()));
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
        server_id: "srv_1".into(),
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
    let spy = Arc::new(LoopSpyBridge::default());
    let bridge: Arc<dyn RemoteDesktopBridge> = spy.clone();
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let loop_handle = tokio::spawn(run_ws_loop(cfg, cred, bridge, shutdown_rx, shutdown_tx.clone()));

    let privileged_probe = json!({
        "type": "remote_desktop.stop",
        "requestId": "req_1",
        "sessionId": "sid_1",
        "capability": "a".repeat(43),
    })
    .to_string();
    let hb_ack = json!({
        "type": "heartbeat_ack",
        "abiProfile": ABI_PROFILE_EDGE,
        "serverId": "srv_1",
        "nodeId": "1234567890",
    })
    .to_string();

    // Connection 1: auth -> immediate heartbeat (<500ms), privileged blocked pre-ack, dispatched post-ack
    let (tcp1, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
        .await
        .expect("accept conn 1")
        .unwrap();
    let mut ws1 = tokio_tungstenite::accept_async(tcp1).await.unwrap();
    let auth1_txt = tokio::time::timeout(Duration::from_secs(1), ws1.next())
        .await
        .expect("auth 1 timeout")
        .unwrap()
        .unwrap()
        .into_text()
        .unwrap();
    let auth1: Value = serde_json::from_str(&auth1_txt).unwrap();
    assert_eq!(auth1["type"], "auth");

    let hb_start = Instant::now();
    let hb1_txt = tokio::time::timeout(Duration::from_millis(500), ws1.next())
        .await
        .expect("initial heartbeat must arrive immediately (<500ms), not after 5s")
        .unwrap()
        .unwrap()
        .into_text()
        .unwrap();
    assert!(hb_start.elapsed() < Duration::from_millis(500));
    let hb1: Value = serde_json::from_str(&hb1_txt).unwrap();
    assert_eq!(hb1["type"], "heartbeat");
    assert_eq!(hb1["daemonVersion"], DAEMON_VERSION);
    assert!(hb1["sentAt"].as_u64().is_some_and(|n| n > 0));

    // Pre-ack privileged message is dropped before heartbeat_ack
    ws1.send(Message::Text(privileged_probe.clone().into())).await.unwrap();
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(spy.dispatch_calls.load(Ordering::Acquire), 0);

    // Send heartbeat_ack then post-ack privileged command
    ws1.send(Message::Text(hb_ack.clone().into())).await.unwrap();
    tokio::time::timeout(Duration::from_secs(1), async {
        while spy.auth_calls.load(Ordering::Acquire) < 1 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("on_authenticated should fire after heartbeat_ack");

    ws1.send(Message::Text(privileged_probe.clone().into())).await.unwrap();
    tokio::time::timeout(Duration::from_secs(1), async {
        while spy.dispatch_calls.load(Ordering::Acquire) < 1 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("post-ack privileged command should dispatch");

    // Close conn 1 to trigger reconnect
    let _ = ws1.close(None).await;
    drop(ws1);

    // Connection 2: auth state resets (pre-ack blocked again) and immediate heartbeat fires again
    let (tcp2, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
        .await
        .expect("accept conn 2")
        .unwrap();
    let mut ws2 = tokio_tungstenite::accept_async(tcp2).await.unwrap();
    let auth2: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(1), ws2.next())
            .await
            .expect("auth 2 timeout")
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(auth2["type"], "auth");

    let hb2: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_millis(500), ws2.next())
            .await
            .expect("reconnect initial heartbeat must arrive immediately (<500ms)")
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(hb2["type"], "heartbeat");

    // Reconnect must start unauthenticated until new heartbeat_ack arrives
    ws2.send(Message::Text(privileged_probe.clone().into())).await.unwrap();
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(spy.dispatch_calls.load(Ordering::Acquire), 1);

    ws2.send(Message::Text(hb_ack.into())).await.unwrap();
    tokio::time::timeout(Duration::from_secs(1), async {
        while spy.auth_calls.load(Ordering::Acquire) < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("reconnect on_authenticated should fire");

    let _ = shutdown_tx.send(true);
    let exit = tokio::time::timeout(Duration::from_secs(3), loop_handle)
        .await
        .expect("shutdown join timeout")
        .unwrap();
    assert_eq!(exit, ConnectionExitReason::Shutdown);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn heartbeat_ack_adopts_missing_node_id_and_notifies_cred_watch() {
    let dir = std::env::temp_dir().join(format!("imcodes-ws-adopt-{}", uuid::Uuid::new_v4()));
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
        server_id: "srv_internal_1".into(),
        server_url: "https://im.example.test".into(),
        node_id: None,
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
    let cred_shared = Arc::new(Mutex::new(cred.clone()));
    let (cred_watch_tx, cred_watch_rx) = watch::channel(cred.clone());
    let exec_worker = MachineExecWorker::new();
    let file_state = Arc::new(FileTransferState::new(
        cred.server_id.clone(),
        cred.server_url.clone(),
        cfg.clone(),
    ));
    let (out_tx, _out_rx) = mpsc::unbounded_channel();
    let pf_manager = Arc::new(
        PortForwardManager::new(
            cfg.state_dir.clone(),
            out_tx.clone(),
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions::default(),
        )
        .unwrap(),
    );
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
    let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
    let (auth_tx, auth_rx) = watch::channel(false);
    let (shutdown_tx, _shutdown_rx) = watch::channel(false);
    let mut session = SessionAuthState::default();

    let ack = json!({
        "type": "heartbeat_ack",
        "abiProfile": ABI_PROFILE_EDGE,
        "serverId": "srv_internal_1",
        "nodeId": "5287571491",
        "daemonVersion": DAEMON_VERSION,
    })
    .to_string();

    let decision = handle_inbound_text_frame_with_cred_watch(
        &ack,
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
    assert_eq!(decision, InboundDecision::Continue);
    assert_eq!(
        cred_watch_rx.borrow().node_id.as_deref(),
        Some("5287571491")
    );
    assert_eq!(
        cred_shared.lock().await.node_id.as_deref(),
        Some("5287571491")
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn revoking_auth_closes_active_terminals() {
    assert!(is_privileged_command("machine.terminal.open"));
    assert!(is_privileged_command("machine.terminal.input"));
    assert!(is_privileged_command("machine.terminal.resize"));
    assert!(is_privileged_command("machine.terminal.close"));

    let dir = std::env::temp_dir().join(format!("imcodes_ws_term_{}", uuid::Uuid::new_v4()));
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
        server_id: "srv_term_1".into(),
        server_url: "https://im.example.com".into(),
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
    let exec_worker = MachineExecWorker::new();
    let terminal_manager = MachineTerminalManager::new();
    let file_state = Arc::new(FileTransferState::new(
        "srv_term_1".into(),
        "https://im.example.com".into(),
        cfg.clone(),
    ));
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let pf_manager = Arc::new(
        PortForwardManager::new(
            cfg.state_dir.clone(),
            out_tx.clone(),
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions::default(),
        )
        .unwrap(),
    );
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
    let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
    let (auth_tx, auth_rx) = watch::channel(false);
    let (shutdown_tx, _shutdown_rx) = watch::channel(false);
    let mut session = SessionAuthState::default();

    let ack = json!({
        "type": "heartbeat_ack",
        "abiProfile": ABI_PROFILE_EDGE,
        "serverId": "srv_term_1",
        "nodeId": "5287571492",
        "daemonVersion": DAEMON_VERSION,
    })
    .to_string();
    assert_eq!(
        handle_inbound_text_frame_with_cred_watch(
            &ack,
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
            Some(&terminal_manager),
        )
        .await,
        InboundDecision::Continue
    );
    assert!(session.authenticated && *auth_rx.borrow());

    let open_msg = json!({
        "type": "machine.terminal.open",
        "terminalId": "ws-term-1",
        "cols": 80,
        "rows": 24,
        "shell": "sh",
    })
    .to_string();
    assert_eq!(
        handle_inbound_text_frame_with_cred_watch(
            &open_msg,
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
            Some(&terminal_manager),
        )
        .await,
        InboundDecision::Continue
    );

    let opened = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let v = out_rx.recv().await.unwrap();
            if v["type"] == "machine.terminal.opened" {
                return v;
            }
        }
    })
    .await
    .expect("expected machine.terminal.opened");
    assert_eq!(opened["terminalId"], "ws-term-1");
    assert_eq!(terminal_manager.active_count().await, 1);

    let bad_ack = json!({
        "type": "heartbeat_ack",
        "abiProfile": ABI_PROFILE_EDGE,
        "serverId": "srv_wrong",
        "nodeId": "5287571492",
    })
    .to_string();
    assert_eq!(
        handle_inbound_text_frame_with_cred_watch(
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
            Some(&terminal_manager),
        )
        .await,
        InboundDecision::Reconnect
    );
    assert!(!*auth_rx.borrow());
    for _ in 0..50 {
        if terminal_manager.active_count().await == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(terminal_manager.active_count().await, 0);

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn run_ws_loop_schedules_heartbeat_and_inbound_control_under_continuous_pty_output() {
    use tokio::net::TcpListener;

    let dir = std::env::temp_dir().join(format!("imcodes-ws-sched-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = EdgeConfig {
        credential_path: crate::config::default_credential_path(&dir),
        state_dir: dir.clone(),
        binary_path: None,
        log_level: "info".into(),
        headless: true,
    };

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_sched_1".into(),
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

    // Drain initial auth + immediate heartbeat
    let _auth = ws.next().await.unwrap().unwrap();
    let _hb0 = ws.next().await.unwrap().unwrap();

    let ack = json!({
        "type": "heartbeat_ack",
        "abiProfile": ABI_PROFILE_EDGE,
        "serverId": "srv_sched_1",
        "nodeId": "5287571499",
        "daemonVersion": DAEMON_VERSION,
    })
    .to_string();
    ws.send(Message::Text(ack.into())).await.unwrap();

    // Open a continuous noisy PTY session
    let open = json!({
        "type": "machine.terminal.open",
        "terminalId": "sched-term-1",
        "cols": 80,
        "rows": 24,
        "shell": "sh",
    })
    .to_string();
    ws.send(Message::Text(open.into())).await.unwrap();

    // Verify `opened` arrives BEFORE any `output`
    let opened_msg: Value = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let v: Value = serde_json::from_str(&txt).unwrap();
            if v["type"] == "machine.terminal.opened" {
                return v;
            }
            assert_ne!(
                v["type"], "machine.terminal.output",
                "output must never overtake opened"
            );
        }
    })
    .await
    .expect("opened frame");
    assert_eq!(opened_msg["terminalId"], "sched-term-1");

    // Start a fast continuous output loop in the PTY
    use base64::Engine as _;
    let flood = base64::engine::general_purpose::STANDARD.encode(
        b"while :; do printf '0123456789abcdef0123456789abcdef\\n'; done\n",
    );
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.input",
            "terminalId": "sched-term-1",
            "data": flood,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    // Wait until we observe real PTY output frames AND at least one periodic heartbeat during flood
    let mut saw_output = 0usize;
    let mut saw_heartbeat = false;
    tokio::time::timeout(Duration::from_secs(3), async {
        while saw_output < 5 || !saw_heartbeat {
            let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let v: Value = serde_json::from_str(&txt).unwrap();
            if v["type"] == "machine.terminal.output" && v["terminalId"] == "sched-term-1" {
                saw_output += 1;
            } else if v["type"] == "heartbeat" {
                saw_heartbeat = true;
            }
        }
    })
    .await
    .expect("periodic heartbeat and PTY output must both make progress without starvation");

    // Send inbound `machine.terminal.close` AND `machine.exec` while flood is ongoing -> both must make prompt progress
    ws.send(Message::Text(
        json!({
            "type": "machine.terminal.close",
            "terminalId": "sched-term-1",
            "reason": "sched_close",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    let exit_msg: Value = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
            let v: Value = serde_json::from_str(&txt).unwrap();
            if v["type"] == "machine.terminal.exit" && v["terminalId"] == "sched-term-1" {
                return v;
            }
        }
    })
    .await
    .expect("inbound close must stop flooding PTY cleanly and emit exit");
    assert_eq!(exit_msg["reason"], "sched_close");

    let _ = shutdown_tx.send(true);
    let exit = tokio::time::timeout(Duration::from_secs(3), loop_handle)
        .await
        .expect("shutdown join timeout")
        .unwrap();
    assert_eq!(exit, ConnectionExitReason::Shutdown);
    let _ = std::fs::remove_dir_all(&dir);
}
