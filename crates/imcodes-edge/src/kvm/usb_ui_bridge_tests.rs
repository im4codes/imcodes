use super::*;
use imcodes_aikvm_bridge::protocol::{decode_frame, LineFrameDecoder, TreeLimits, MAX_FRAME_BYTES};
use std::sync::Mutex as StdMutex;

use imcodes_aikvm_bridge::protocol::{BridgeResponse, UiNode};
use std::collections::VecDeque;

struct MockTransport {
    replies: StdMutex<VecDeque<Result<BridgeResponse, KvmError>>>,
    captured: StdMutex<Vec<BridgeRequest>>,
}

impl MockTransport {
    fn with_replies(replies: Vec<Result<BridgeResponse, KvmError>>) -> Self {
        Self {
            replies: StdMutex::new(replies.into()),
            captured: StdMutex::new(Vec::new()),
        }
    }
}

impl SerialBridgeTransport for MockTransport {
    fn device_label(&self) -> String {
        "/dev/ttyGS-mock".to_string()
    }

    fn roundtrip(
        &self,
        request_frame: &[u8],
        request_id: &str,
        _timeout: Duration,
    ) -> Result<BridgeResponse, KvmError> {
        let line = request_frame.strip_suffix(b"\n").unwrap_or(request_frame);
        let req: BridgeRequest = decode_frame(line).unwrap();
        assert_eq!(req.id, request_id);
        self.captured.lock().unwrap().push(req);
        self.replies
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Err(KvmError::new(KVM_ERROR_TIMEOUT, "no mock reply")))
    }
}

#[tokio::test]
async fn client_ping_tree_and_foreground_context_cache() {
    let tree_node = UiNode {
        role: "window".into(),
        name: "Editor".into(),
        class_name: "Notepad".into(),
        automation_id: String::new(),
        pid: Some(77),
        enabled: true,
        focused: true,
        offscreen: false,
        bounds: None,
        children: vec![],
    };
    let transport = Arc::new(MockTransport::with_replies(vec![
        Ok(BridgeResponse::ok_ping("ping-1".into(), "windows", true, false)),
        Ok(BridgeResponse::ok_tree(
            "tree-2".into(),
            true,
            Some("notepad.exe".into()),
            Some("Editor".into()),
            Some(77),
            tree_node,
            TreeLimits::default(),
            false,
        )),
    ]));
    let client = UsbUiBridgeClient::from_transport(Arc::clone(&transport) as Arc<dyn SerialBridgeTransport>);

    let ping = client.ping(Duration::from_secs(2)).await.unwrap();
    assert_eq!(ping.ui_access, Some(true));
    let fg = client.probe_foreground_context(Duration::from_secs(2)).await.unwrap();
    assert_eq!(fg, ("notepad.exe".to_string(), Some("Editor".to_string())));

    let captured = transport.captured.lock().unwrap();
    assert_eq!(captured[1].max_depth, Some(1));
    assert_eq!(captured[1].max_nodes, Some(1));
    assert_eq!(captured[1].scope.as_deref(), Some("foreground"));
}

#[tokio::test]
async fn disconnected_client_caches_negative_probe_briefly() {
    let transport = Arc::new(MockTransport::with_replies(vec![Err(KvmError::new(
        KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
        "device absent",
    ))]));
    let client = UsbUiBridgeClient::from_transport(Arc::clone(&transport) as Arc<dyn SerialBridgeTransport>);
    assert!(client.probe_foreground_context(Duration::from_secs(1)).await.is_err());
    assert!(client.probe_foreground_context(Duration::from_secs(1)).await.is_err());
    assert_eq!(transport.captured.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn type_text_capability_cache_legacy_compat_and_error_classification() {
    use imcodes_aikvm_bridge::protocol::{CAP_UI_TREE, OP_TYPE_TEXT};

    // 1. Legacy ping without capabilities -> false (cached, no second ping).
    let legacy_tx = Arc::new(MockTransport::with_replies(vec![Ok(
        BridgeResponse::ok_ping("ping-1".into(), "windows", true, false),
    )]));
    let legacy_client =
        UsbUiBridgeClient::from_transport(Arc::clone(&legacy_tx) as Arc<dyn SerialBridgeTransport>);
    assert_eq!(
        legacy_client.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap(),
        false
    );
    assert_eq!(
        legacy_client.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap(),
        false
    );
    assert_eq!(legacy_tx.captured.lock().unwrap().len(), 1);

    // 2. Capable bridge -> cached true, ok send, then ERR_UNSUPPORTED_OP disables only type_text while keeping connected=true.
    let tx = Arc::new(MockTransport::with_replies(vec![
        Ok(BridgeResponse::ok_ping_with_caps(
            "ping-1".into(),
            "windows",
            true,
            false,
            vec![CAP_UI_TREE.into(), CAP_TYPE_TEXT.into()],
        )),
        Ok(BridgeResponse::ok_type_text("type-2".into(), true)),
        Ok(BridgeResponse::err(
            "type-3".into(),
            OP_TYPE_TEXT.into(),
            ERR_INPUT_BLOCKED,
            "uipi blocked",
        )),
        Ok(BridgeResponse::err_partial(
            "type-4".into(),
            OP_TYPE_TEXT.into(),
            ERR_PARTIAL_DELIVERY,
            "half sent",
        )),
        Ok(BridgeResponse::err(
            "type-5".into(),
            OP_TYPE_TEXT.into(),
            ERR_UNSUPPORTED_OP,
            "old handler",
        )),
        Ok(BridgeResponse::ok_tree(
            "tree-6".into(),
            true,
            Some("notepad.exe".into()),
            None,
            Some(1),
            UiNode {
                role: "window".into(),
                name: "Doc".into(),
                class_name: String::new(),
                automation_id: String::new(),
                pid: Some(1),
                enabled: true,
                focused: true,
                offscreen: false,
                bounds: None,
                children: vec![],
            },
            TreeLimits::default(),
            false,
        )),
    ]));
    let client = UsbUiBridgeClient::from_transport(Arc::clone(&tx) as Arc<dyn SerialBridgeTransport>);
    assert!(client.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap());
    assert!(client.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap());
    assert!(client.type_text("中文🎉", Duration::from_secs(1)).await.is_ok());

    let blocked = client.type_text("abc", Duration::from_secs(1)).await.unwrap_err();
    assert_eq!(blocked.code, ERR_INPUT_BLOCKED);

    let partial = client.type_text("abc", Duration::from_secs(1)).await.unwrap_err();
    assert_eq!(partial.code, ERR_PARTIAL_DELIVERY);

    let unsup = client.type_text("abc", Duration::from_secs(1)).await.unwrap_err();
    assert_eq!(unsup.code, ERR_UNSUPPORTED_OP);
    // type_text capability is now false, but ui_tree remains usable!
    assert_eq!(
        client.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap(),
        false
    );
    assert!(client.get_ui_tree(&Map::new(), Duration::from_secs(1)).await.is_ok());
}

#[tokio::test]
async fn tree_query_never_poisons_type_text_cap_and_upgrade_is_discovered_after_ttl() {
    use imcodes_aikvm_bridge::protocol::{CAP_UI_TREE, OP_TYPE_TEXT};

    let sample_tree = || {
        BridgeResponse::ok_tree(
            "tree".into(),
            true,
            Some("notepad.exe".into()),
            None,
            Some(1),
            UiNode {
                role: "window".into(),
                name: "Doc".into(),
                class_name: String::new(),
                automation_id: String::new(),
                pid: Some(1),
                enabled: true,
                focused: true,
                offscreen: false,
                bounds: None,
                children: vec![],
            },
            TreeLimits::default(),
            false,
        )
    };

    // 1. get_ui_tree -> ensure_type_text_capability MUST still ping and discover `type_text`.
    let tx = Arc::new(MockTransport::with_replies(vec![
        Ok(sample_tree()),
        Ok(BridgeResponse::ok_ping_with_caps(
            "ping-2".into(),
            "windows",
            true,
            false,
            vec![CAP_UI_TREE.into(), CAP_TYPE_TEXT.into()],
        )),
        Ok(BridgeResponse::err(
            "type-3".into(),
            OP_TYPE_TEXT.into(),
            "timeout",
            "bridge timed out",
        )),
        Err(KvmError::new(KVM_ERROR_TIMEOUT, "serial reply timed out")),
    ]));
    let client =
        UsbUiBridgeClient::from_transport(Arc::clone(&tx) as Arc<dyn SerialBridgeTransport>);
    assert!(client.get_ui_tree(&Map::new(), Duration::from_secs(1)).await.is_ok());
    assert!(client.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap());
    assert_eq!(tx.captured.lock().unwrap()[1].op, "ping");

    // Post-dispatch timeout (both bridge reply and transport error) MUST map to ERR_PARTIAL_DELIVERY.
    let err1 = client.type_text("hi", Duration::from_secs(1)).await.unwrap_err();
    assert_eq!(err1.code, ERR_PARTIAL_DELIVERY);
    assert!(err1.message.to_ascii_lowercase().contains("timed out"));
    let err2 = client.type_text("hi", Duration::from_secs(1)).await.unwrap_err();
    assert_eq!(err2.code, ERR_PARTIAL_DELIVERY);
    assert!(err2.message.to_ascii_lowercase().contains("timed out"));

    // 2. Legacy ping (no caps) -> TTL expires -> get_ui_tree refreshes connected ONLY -> next check re-pings!
    let upg_tx = Arc::new(MockTransport::with_replies(vec![
        Ok(BridgeResponse::ok_ping("ping-1".into(), "windows", true, false)),
        Ok(sample_tree()),
        Ok(BridgeResponse::ok_ping_with_caps(
            "ping-3".into(),
            "windows",
            true,
            false,
            vec![CAP_UI_TREE.into(), CAP_TYPE_TEXT.into()],
        )),
    ]));
    let upg_client =
        UsbUiBridgeClient::from_transport(Arc::clone(&upg_tx) as Arc<dyn SerialBridgeTransport>);
    assert_eq!(upg_client.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap(), false);
    upg_client.expire_type_text_cap_for_test();
    assert!(upg_client.get_ui_tree(&Map::new(), Duration::from_secs(1)).await.is_ok());
    // Must re-ping even though get_ui_tree just refreshed `connected`.
    assert!(upg_client.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap());
    assert_eq!(upg_tx.captured.lock().unwrap().len(), 3);
}

#[test]
fn pre_write_gate_checks_deadline_and_resync_poisons_stale_complete_json_without_executing() {
    use imcodes_aikvm_bridge::protocol::{CAP_TYPE_TEXT, CAP_UI_TREE, TypeTextSendError};
    use imcodes_aikvm_bridge::reconnect::{process_raw_frame, BridgeRuntimeInfo, UiTreeProvider, UiTreeSnapshot};

    // 1. Expired deadline right after POLLOUT: written==0 -> timeout; written>0 -> partial delivery.
    let expired = UiBridgeCancelContext {
        cancel_flag: None,
        conn_gen: None,
        expected_conn_gen: None,
        hid_gen: None,
        expected_hid_gen: None,
        deadline: Instant::now() - Duration::from_millis(1),
    };
    assert_eq!(check_pre_write_gate(&expired, true, 0).unwrap_err().code, KVM_ERROR_TIMEOUT);
    assert_eq!(check_pre_write_gate(&expired, true, 12).unwrap_err().code, ERR_PARTIAL_DELIVERY);

    // 2. Cancelled right after POLLOUT: written==0 -> cancelled; written>0 -> partial delivery.
    let cancel_flag = Arc::new(AtomicBool::new(true));
    let cancelled = UiBridgeCancelContext {
        cancel_flag: Some(cancel_flag),
        conn_gen: None,
        expected_conn_gen: None,
        hid_gen: None,
        expected_hid_gen: None,
        deadline: Instant::now() + Duration::from_secs(5),
    };
    assert_eq!(check_pre_write_gate(&cancelled, true, 0).unwrap_err().code, KVM_ERROR_UI_BRIDGE_CANCELLED);
    assert_eq!(check_pre_write_gate(&cancelled, true, 12).unwrap_err().code, ERR_PARTIAL_DELIVERY);

    // 3. Stale complete JSON missing ONLY trailing `\n` + FRAME_RESYNC_BYTES + NEW frame:
    //    OLD must NOT execute, NEW must execute EXACTLY ONCE.
    struct RecordingTextProvider {
        typed: StdMutex<Vec<String>>,
    }
    impl UiTreeProvider for RecordingTextProvider {
        fn runtime_info(&self) -> BridgeRuntimeInfo {
            BridgeRuntimeInfo { os: "windows", ui_access: true, elevated: false }
        }
        fn capabilities(&self) -> &'static [&'static str] {
            &[CAP_UI_TREE, CAP_TYPE_TEXT]
        }
        fn capture_ui_tree(&self, _: TreeLimits, _: &str, _: Duration) -> Result<UiTreeSnapshot, String> {
            Err("unused".into())
        }
        fn type_text(&self, text: &str) -> Result<(), TypeTextSendError> {
            self.typed.lock().unwrap().push(text.to_string());
            Ok(())
        }
    }

    let provider = RecordingTextProvider { typed: StdMutex::new(Vec::new()) };
    let mut decoder = LineFrameDecoder::new(MAX_FRAME_BYTES);
    let old_no_nl = encode_frame(&BridgeRequest::type_text("type-old", "OLD")).unwrap();
    let old_no_nl = &old_no_nl[..old_no_nl.len() - 1]; // strip ONLY trailing `\n`
    let new_wire = encode_frame(&BridgeRequest::type_text("type-new", "NEW")).unwrap();

    let mut replies = Vec::new();
    for chunk in [old_no_nl, FRAME_RESYNC_BYTES, new_wire.as_slice()] {
        for frame in decoder.push(chunk) {
            if let Ok(line) = frame {
                if let Some(reply) = process_raw_frame(&line, &provider) {
                    replies.push(decode_frame::<BridgeResponse>(reply.strip_suffix(b"\n").unwrap()).unwrap());
                }
            }
        }
    }
    assert_eq!(*provider.typed.lock().unwrap(), vec!["NEW".to_string()]);
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0].id, "type-new");
    assert!(replies[0].ok);

    // 4. Truncated mid-string JSON + FRAME_RESYNC_BYTES + NEW2 frame -> executes only NEW2.
    let mut replies2 = Vec::new();
    let new2_wire = encode_frame(&BridgeRequest::type_text("type-new2", "NEW2")).unwrap();
    for chunk in [br#"{"v":1,"id":"type-mid","op":"type_text","text":"PA"#.as_slice(), FRAME_RESYNC_BYTES, new2_wire.as_slice()] {
        for frame in decoder.push(chunk) {
            if let Ok(line) = frame {
                if let Some(reply) = process_raw_frame(&line, &provider) {
                    replies2.push(decode_frame::<BridgeResponse>(reply.strip_suffix(b"\n").unwrap()).unwrap());
                }
            }
        }
    }
    assert_eq!(*provider.typed.lock().unwrap(), vec!["NEW".to_string(), "NEW2".to_string()]);
    assert_eq!(replies2.len(), 1);
    assert_eq!(replies2[0].id, "type-new2");
}

#[test]
fn normalize_target_os_maps_known_aliases_and_rejects_unknown() {
    assert_eq!(normalize_target_os("windows"), Some(KVM_TARGET_OS_WINDOWS));
    assert_eq!(normalize_target_os("  Win32 "), Some(KVM_TARGET_OS_WINDOWS));
    assert_eq!(normalize_target_os("win"), Some(KVM_TARGET_OS_WINDOWS));
    assert_eq!(normalize_target_os("macos"), Some(KVM_TARGET_OS_MACOS));
    assert_eq!(normalize_target_os("Darwin"), Some(KVM_TARGET_OS_MACOS));
    assert_eq!(normalize_target_os("OSX"), Some(KVM_TARGET_OS_MACOS));
    assert_eq!(normalize_target_os("linux"), Some(KVM_TARGET_OS_LINUX));
    assert_eq!(normalize_target_os("LINUX"), Some(KVM_TARGET_OS_LINUX));
    assert_eq!(normalize_target_os("freebsd"), None);
    assert_eq!(normalize_target_os(""), None);
}

#[tokio::test]
async fn cached_target_os_tracks_ping_preserves_across_tree_and_clears_on_disconnect() {
    let sample_tree = || {
        BridgeResponse::ok_tree(
            "tree-2".into(),
            true,
            Some("Finder".into()),
            None,
            Some(42),
            UiNode {
                role: "window".into(),
                name: "Finder".into(),
                class_name: String::new(),
                automation_id: String::new(),
                pid: Some(42),
                enabled: true,
                focused: true,
                offscreen: false,
                bounds: None,
                children: vec![],
            },
            TreeLimits::default(),
            false,
        )
    };
    let tx = Arc::new(MockTransport::with_replies(vec![
        Ok(BridgeResponse::ok_ping("ping-1".into(), "darwin", true, false)),
        Ok(sample_tree()),
        Err(KvmError::new(KVM_ERROR_UI_BRIDGE_UNAVAILABLE, "disconnected")),
    ]));
    let client = UsbUiBridgeClient::from_transport(Arc::clone(&tx) as Arc<dyn SerialBridgeTransport>);

    assert_eq!(client.cached_target_os(), None);
    assert_eq!(
        client.probe_target_os(Duration::from_millis(250)).await,
        Some(KVM_TARGET_OS_MACOS)
    );
    // Second call uses cache without sending another ping.
    assert_eq!(
        client.probe_target_os(Duration::from_millis(250)).await,
        Some(KVM_TARGET_OS_MACOS)
    );
    assert_eq!(tx.captured.lock().unwrap().len(), 1);

    // Tree query keeps cached target OS intact.
    assert!(client.get_ui_tree(&Map::new(), Duration::from_secs(1)).await.is_ok());
    assert_eq!(client.cached_target_os(), Some(KVM_TARGET_OS_MACOS));

    // Disconnect clears cached target OS immediately.
    assert!(client.get_ui_tree(&Map::new(), Duration::from_secs(1)).await.is_err());
    assert_eq!(client.cached_target_os(), None);
}
