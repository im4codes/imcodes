#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use super::super::*;
#[allow(unused_imports)]
use crate::extension::NoopRemoteDesktopBridge;

#[tokio::test]
async fn edge_extension_capabilities_lifecycle_and_auth_gated_dispatch() {
    use std::sync::atomic::AtomicUsize;

    struct RecordingExtension {
        caps: Vec<String>,
        auth_contexts: std::sync::Mutex<Vec<(String, String, Option<String>, bool)>>,
        dispatched: std::sync::Mutex<Vec<(String, Value)>>,
        disconnects: AtomicUsize,
        revocations: AtomicUsize,
        shutdowns: AtomicUsize,
        blocked: std::sync::atomic::AtomicBool,
    }

    impl EdgeExtension for RecordingExtension {
        fn extra_capabilities(&self) -> Vec<String> {
            self.caps.clone()
        }

        fn on_authenticated(&self, ctx: EdgeExtensionContext) {
            self.auth_contexts.lock().unwrap().push((
                ctx.server_url,
                ctx.server_id,
                ctx.node_id,
                *ctx.auth_rx.borrow(),
            ));
            let _ = ctx.out_tx.send(json!({ "type": "ext.ready" }));
        }

        fn on_disconnected(&self) {
            self.disconnects.fetch_add(1, Ordering::SeqCst);
        }

        fn on_auth_revoked(&self) {
            self.revocations.fetch_add(1, Ordering::SeqCst);
        }

        fn dispatch_message(
            &self,
            msg_type: &str,
            payload: &Value,
            out_tx: &mpsc::UnboundedSender<Value>,
            auth_rx: &watch::Receiver<bool>,
        ) -> bool {
            assert!(*auth_rx.borrow());
            self.dispatched
                .lock()
                .unwrap()
                .push((msg_type.to_string(), payload.clone()));
            let _ = out_tx.send(json!({ "type": "ext.ack", "for": msg_type }));
            true
        }

        fn is_upgrade_blocked(&self) -> bool {
            self.blocked.load(Ordering::SeqCst)
        }

        fn shutdown(&self) {
            self.shutdowns.fetch_add(1, Ordering::SeqCst);
        }
    }

    let dir = std::env::temp_dir().join(format!("imcodes-ext-ws-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let cfg = EdgeConfig {
        credential_path: dir.join("cred.json"),
        state_dir: dir.clone(),
        binary_path: None,
        log_level: "info".into(),
        headless: true,
    };
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_ext".into(),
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
    let ext = Arc::new(RecordingExtension {
        caps: vec![
            "".into(),
            "bad cap".into(),
            "ext.feature.v1".into(),
            "ext.feature.v1".into(),
            "ext.feature.v2".into(),
        ],
        auth_contexts: std::sync::Mutex::new(Vec::new()),
        dispatched: std::sync::Mutex::new(Vec::new()),
        disconnects: AtomicUsize::new(0),
        revocations: AtomicUsize::new(0),
        shutdowns: AtomicUsize::new(0),
        blocked: std::sync::atomic::AtomicBool::new(true),
    });
    let ext_dyn: Arc<dyn EdgeExtension> = ext.clone();
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(CompositeRemoteDesktopBridge::new(
        Arc::new(NoopRemoteDesktopBridge),
        Arc::clone(&ext_dyn),
    ));

    let auth_frame = build_auth_frame_with_extension(&cred, bridge.as_ref(), ext_dyn.as_ref());
    let caps: Vec<String> = serde_json::from_value(auth_frame["capabilities"].clone()).unwrap();
    assert!(caps.len() <= MAX_AUTH_CAPABILITIES);
    assert_eq!(caps.iter().filter(|c| *c == "ext.feature.v1").count(), 1);
    assert!(caps.contains(&"ext.feature.v2".to_string()));
    assert!(!caps.contains(&"".to_string()));
    assert!(!caps.contains(&"bad cap".to_string()));

    // Enforce MAX_AUTH_CAPABILITIES cap even when extension returns many entries.
    let many_ext = Arc::new(RecordingExtension {
        caps: (0..64).map(|i| format!("ext.cap.{i}")).collect(),
        auth_contexts: std::sync::Mutex::new(Vec::new()),
        dispatched: std::sync::Mutex::new(Vec::new()),
        disconnects: AtomicUsize::new(0),
        revocations: AtomicUsize::new(0),
        shutdowns: AtomicUsize::new(0),
        blocked: std::sync::atomic::AtomicBool::new(false),
    });
    let capped = build_advertised_capabilities_with_extension(&NoopRemoteDesktopBridge, many_ext.as_ref());
    assert_eq!(capped.len(), MAX_AUTH_CAPABILITIES);

    let exec_worker = MachineExecWorker::new();
    let file_state = Arc::new(FileTransferState::new(
        cred.server_id.clone(),
        cred.server_url.clone(),
        cfg.clone(),
    ));
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let pf_manager = Arc::new(
        PortForwardManager::new(
            dir.clone(),
            out_tx.clone(),
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions::default(),
        )
        .unwrap(),
    );
    let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
    let (auth_tx, auth_rx) = watch::channel(false);
    let (shutdown_tx, _shutdown_rx) = watch::channel(false);
    let mut session = SessionAuthState::default();

    // Pre-auth custom extension messages must be ignored.
    let pre_auth = handle_inbound_text_frame_with_managers_and_kvm_and_ext(
        r#"{"type":"ext.ping","seq":1}"#,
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
        None,
        None,
        Some(&ext_dyn),
    )
    .await;
    assert_eq!(pre_auth, InboundDecision::Continue);
    assert!(ext.dispatched.lock().unwrap().is_empty());

    // Upgrade probe heartbeat_ack must NOT fire ext.on_authenticated or dispatch_message.
    let mut probe_session = SessionAuthState::default();
    let (probe_auth_tx, probe_auth_rx) = watch::channel(false);
    let ack_json = r#"{"type":"heartbeat_ack","abiProfile":"edge","serverId":"srv_ext","nodeId":"1234567890"}"#;
    handle_inbound_text_frame_with_managers_and_kvm_and_ext(
        ack_json,
        &mut probe_session,
        &probe_auth_tx,
        &probe_auth_rx,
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
        None,
        None,
        None,
        None,
        Some(&ext_dyn),
    )
    .await;
    assert!(ext.auth_contexts.lock().unwrap().is_empty());
    handle_inbound_text_frame_with_managers_and_kvm_and_ext(
        r#"{"type":"ext.ping","seq":2}"#,
        &mut probe_session,
        &probe_auth_tx,
        &probe_auth_rx,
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
        None,
        None,
        None,
        None,
        Some(&ext_dyn),
    )
    .await;
    assert!(ext.dispatched.lock().unwrap().is_empty());

    // Real heartbeat_ack triggers on_authenticated once (duplicate ack does not re-fire).
    handle_inbound_text_frame_with_managers_and_kvm_and_ext(
        ack_json,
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
        None,
        None,
        Some(&ext_dyn),
    )
    .await;
    handle_inbound_text_frame_with_managers_and_kvm_and_ext(
        ack_json,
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
        None,
        None,
        Some(&ext_dyn),
    )
    .await;
    {
        let contexts = ext.auth_contexts.lock().unwrap();
        assert_eq!(contexts.len(), 1);
        assert_eq!(
            contexts[0],
            (
                "https://im.example.com".to_string(),
                "srv_ext".to_string(),
                Some("1234567890".to_string()),
                true,
            )
        );
    }
    assert_eq!(out_rx.recv().await.unwrap()["type"], "ext.ready");

    // Post-auth custom extension message is dispatched.
    handle_inbound_text_frame_with_managers_and_kvm_and_ext(
        r#"{"type":"ext.ping","seq":3}"#,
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
        None,
        None,
        Some(&ext_dyn),
    )
    .await;
    assert_eq!(ext.dispatched.lock().unwrap().len(), 1);
    assert_eq!(ext.dispatched.lock().unwrap()[0].0, "ext.ping");
    assert_eq!(out_rx.recv().await.unwrap()["type"], "ext.ack");

    // Upgrade fence, disconnect/revocation, and shutdown propagate via CompositeRemoteDesktopBridge.
    assert!(!bridge.try_begin_node_upgrade_commit());
    ext.blocked.store(false, Ordering::SeqCst);
    assert!(bridge.try_begin_node_upgrade_commit());
    bridge.end_node_upgrade_commit();

    // Bad heartbeat_ack revokes authority and calls ext.on_auth_revoked().
    let rev = handle_inbound_text_frame_with_managers_and_kvm_and_ext(
        r#"{"type":"heartbeat_ack","abiProfile":"wrong","serverId":"srv_ext","nodeId":"1234567890"}"#,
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
        None,
        None,
        Some(&ext_dyn),
    )
    .await;
    assert_eq!(rev, InboundDecision::Reconnect);
    assert_eq!(ext.revocations.load(Ordering::SeqCst), 1);

    bridge.on_disconnected();
    assert_eq!(ext.disconnects.load(Ordering::SeqCst), 1);
    bridge.shutdown();
    assert_eq!(ext.shutdowns.load(Ordering::SeqCst), 1);

    // NoopEdgeExtension silently preserves default behavior.
    let noop_ext: Arc<dyn EdgeExtension> = Arc::new(NoopEdgeExtension);
    assert_eq!(
        build_advertised_capabilities_with_extension(&NoopRemoteDesktopBridge, noop_ext.as_ref()),
        build_advertised_capabilities(&NoopRemoteDesktopBridge)
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn external_mcp_invoke_is_privileged_dispatches_and_cancels_on_revocation() {
    assert!(is_privileged_command(EXTERNAL_MCP_INVOKE_MSG));
    #[cfg(unix)]
    let dir = crate::external_mcp::short_unix_socket_test_dir("ws");
    #[cfg(not(unix))]
    let dir = {
        let p = std::env::temp_dir().join(format!("imcodes_ext_mcp_ws_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&p).unwrap();
        p
    };
    let cfg = EdgeConfig {
        credential_path: crate::config::default_credential_path(&dir),
        state_dir: dir.clone(),
        binary_path: None,
        log_level: "info".into(),
        headless: true,
    };
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_ext_mcp".into(),
        server_url: "https://example.invalid".into(),
        node_id: Some("1234567890".into()),
        token: "tok_ext_mcp".into(),
        install_id: "inst_ext_mcp".into(),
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
    let file_state = Arc::new(FileTransferState::new(
        "srv_ext_mcp".into(),
        "https://example.invalid".into(),
        cfg.clone(),
    ));
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let pf_manager = Arc::new(
        PortForwardManager::new(
            dir.clone(),
            out_tx.clone(),
            Arc::new(AtomicUsize::new(0)),
            ManagerOptions::default(),
        )
        .unwrap(),
    );
    let bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
    let upgrader = UpgradeCoordinator::new(cfg.clone(), cred_shared.clone(), bridge.clone());
    let (shutdown_tx, _shutdown_rx) = watch::channel(false);
    let (auth_tx, auth_rx) = watch::channel(false);
    let mut session = SessionAuthState::default();
    let external_mcp = Arc::new(ExternalMcpManager::with_dir_override(Some(dir.clone())));

    let invoke_frame = json!({
        "type": EXTERNAL_MCP_INVOKE_MSG,
        "version": 1,
        "correlationId": "corr_ws_ext_01",
        "sourceId": "ws-test-src",
        "toolName": "ping_tool",
        "arguments": {},
    })
    .to_string();

    // 1. Pre-auth invoke MUST be rejected without emitting any reply
    let pre = handle_inbound_text_frame_with_managers_and_kvm_and_ext_and_mcp(
        &invoke_frame,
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
        None,
        None,
        None,
        Some(&external_mcp),
    )
    .await;
    assert_eq!(pre, InboundDecision::Continue);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(out_rx.try_recv().is_err(), "pre-auth external_mcp.invoke must emit nothing");

    // 2. Real heartbeat_ack transitions watch from false -> true WITHOUT consuming auth_rx
    let ack_frame = json!({
        "type": "heartbeat_ack",
        "abiProfile": ABI_PROFILE_EDGE,
        "serverId": "srv_ext_mcp",
        "nodeId": "1234567890",
    })
    .to_string();
    let ack_dec = handle_inbound_text_frame_with_managers_and_kvm_and_ext_and_mcp(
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
        false,
        None,
        None,
        None,
        None,
        None,
        Some(&external_mcp),
    )
    .await;
    assert_eq!(ack_dec, InboundDecision::Continue);
    assert!(session.authenticated && *auth_rx.borrow());

    // 3. Unknown source emits v1 string `error` (never an object)
    let post = handle_inbound_text_frame_with_managers_and_kvm_and_ext_and_mcp(
        &invoke_frame,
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
        None,
        None,
        None,
        Some(&external_mcp),
    )
    .await;
    assert_eq!(post, InboundDecision::Continue);
    let reply = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply["type"], crate::external_mcp::EXTERNAL_MCP_RESULT_MSG);
    assert_eq!(reply["correlationId"], "corr_ws_ext_01");
    assert_eq!(reply["ok"], false);
    assert!(reply["error"].as_str().is_some_and(|s| s.starts_with("unknown_source")), "{reply}");

    // 4. On Unix, invoke against a real mock UDS provider right after real heartbeat_ack succeeds!
    #[cfg(unix)]
    {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::UnixListener;

        let sock_path = crate::external_mcp::derive_unix_socket_path(&dir, "ws-live-src").unwrap();
        let listener = UnixListener::bind(&sock_path).unwrap();
        let server_task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let (r, mut w) = stream.into_split();
                    let mut br = BufReader::new(r);
                    let mut line = String::new();
                    if br.read_line(&mut line).await.unwrap_or(0) == 0 {
                        return;
                    }
                    let req: Value = serde_json::from_str(&line).unwrap();
                    let id = req["id"].as_str().unwrap_or("");
                    let resp = if req["method"] == "tools/list" {
                        json!({
                            "version": 1, "id": id, "ok": true,
                            "result": {
                                "tools": [{
                                    "name": "ping_tool",
                                    "description": "Live ping",
                                    "inputSchema": { "type": "object" },
                                    "accessClass": "view"
                                }]
                            }
                        })
                    } else {
                        json!({
                            "version": 1, "id": id, "ok": true,
                            "result": { "content": [{ "type": "text", "text": "ws-ok" }] }
                        })
                    };
                    let mut bytes = serde_json::to_vec(&resp).unwrap();
                    bytes.push(b'\n');
                    let _ = w.write_all(&bytes).await;
                    let _ = w.flush().await;
                });
            }
        });
        let desc_path = dir.join("ws-live-src.json");
        std::fs::write(
            &desc_path,
            serde_json::to_vec(&json!({
                "version": 1,
                "sourceId": "ws-live-src",
                "pid": std::process::id(),
                "groupId": "ws_group",
                "groupSummary": "WS live test",
            }))
            .unwrap(),
        )
        .unwrap();

        let cat = external_mcp.refresh_and_emit(&out_tx, &auth_rx).await.unwrap();
        assert_eq!(cat["type"], crate::external_mcp::EXTERNAL_MCP_CATALOG_MSG);
        let _ = out_rx.recv().await.unwrap();

        let live_invoke = json!({
            "type": EXTERNAL_MCP_INVOKE_MSG,
            "version": 1,
            "correlationId": "corr_ws_ext_live",
            "sourceId": "ws-live-src",
            "toolName": "ping_tool",
            "arguments": {},
        })
        .to_string();
        let live_dec = handle_inbound_text_frame_with_managers_and_kvm_and_ext_and_mcp(
            &live_invoke,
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
            None,
            None,
            None,
            Some(&external_mcp),
        )
        .await;
        assert_eq!(live_dec, InboundDecision::Continue);
        let live_reply = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(live_reply["ok"], true, "{live_reply}");
        assert_eq!(live_reply["correlationId"], "corr_ws_ext_live");
        assert_eq!(live_reply["result"]["content"][0]["text"], "ws-ok");
        server_task.abort();
    }

    // 5. Bad heartbeat_ack revokes authority and cancels external_mcp watcher
    external_mcp
        .on_authenticated(out_tx.clone(), auth_rx.clone(), shutdown_tx.subscribe())
        .await;
    let rev = handle_inbound_text_frame_with_managers_and_kvm_and_ext_and_mcp(
        r#"{"type":"heartbeat_ack","abiProfile":"wrong","serverId":"srv_ext_mcp","nodeId":"1234567890"}"#,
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
        None,
        None,
        None,
        Some(&external_mcp),
    )
    .await;
    assert_eq!(rev, InboundDecision::Reconnect);
    assert!(!*auth_rx.borrow());

    // Capabilities are completely untouched (no MAX_AUTH_CAPABILITIES slot consumed)
    assert!(build_advertised_capabilities(&NoopRemoteDesktopBridge).len() <= MAX_AUTH_CAPABILITIES);

    let _ = std::fs::remove_dir_all(&dir);
}
