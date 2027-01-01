use super::*;
use crate::kvm::driver::{
    KvmCapturedFrame, KvmDriver, KvmHidCommand, KvmInputAction, KvmMsdRequest, KvmProbeResult,
};
use crate::kvm::hid::KvmHidController;
use crate::kvm::usb_ui_bridge::{
    SerialBridgeTransport, UsbUiBridgeClient, KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
};
use futures_util::future::BoxFuture;
use imcodes_aikvm_bridge::protocol::{
    decode_frame, BridgeRequest, BridgeResponse, CAP_SET_CLIPBOARD, CAP_TYPE_TEXT, CAP_UI_TREE,
    ERR_CLIPBOARD_BUSY, ERR_PARTIAL_DELIVERY, ERR_UNSUPPORTED_OP, OP_SET_CLIPBOARD, OP_TYPE_TEXT,
};
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex as StdMutex;
use tokio::sync::{mpsc, watch};

struct RecordingHidDriver {
    cmds: Arc<StdMutex<Vec<KvmHidCommand>>>,
}

impl RecordingHidDriver {
    fn new() -> (Self, Arc<StdMutex<Vec<KvmHidCommand>>>) {
        let cmds = Arc::new(StdMutex::new(Vec::new()));
        (
            Self {
                cmds: Arc::clone(&cmds),
            },
            cmds,
        )
    }
}

impl KvmDriver for RecordingHidDriver {
    fn driver_id(&self) -> &'static str {
        "test-hid"
    }

    fn backend_id(&self) -> String {
        "test-hid".to_string()
    }

    fn has_explicit_configuration(&self) -> bool {
        true
    }

    fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
        Box::pin(async {
            KvmProbeResult {
                available: true,
                backend: Some("test-hid".to_string()),
                video_mjpeg: true,
                hid: true,
                ..KvmProbeResult::default()
            }
        })
    }

    fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
        Box::pin(async { Err(KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "unused")) })
    }

    fn start_stream(
        &self,
        _frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
        _stop_rx: watch::Receiver<bool>,
    ) -> BoxFuture<'_, Result<(), KvmError>> {
        Box::pin(async { Err(KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "unused")) })
    }

    fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
        self.cmds.lock().unwrap().push(cmd);
        Box::pin(async { Ok(()) })
    }

    fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
        Box::pin(async { Err(KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "unused")) })
    }

    fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
        Box::pin(async { Err(KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "unused")) })
    }
}

fn keys_of(steps: &[HidTextStep]) -> Vec<(&'static str, KvmInputAction)> {
    steps
        .iter()
        .filter_map(|s| match s {
            HidTextStep::Key { key, action } => Some((*key, *action)),
            HidTextStep::KeyCombo(_) => None,
        })
        .collect()
}

#[test]
fn splits_mixed_ascii_chinese_crlf_and_emoji_in_order() {
    let segs = split_text_segments("Hi中文!\r\n🎉end");
    assert_eq!(
        segs,
        vec![
            TextSegment::AsciiRun("Hi"),
            TextSegment::NonAscii('中'),
            TextSegment::NonAscii('文'),
            TextSegment::AsciiRun("!\r\n"),
            TextSegment::NonAscii('🎉'),
            TextSegment::AsciiRun("end"),
        ]
    );
}

#[test]
fn encodes_windows_gbk_decimal_alt_numpad_and_bmp_hex_fallback() {
    // '中' in GBK is 0xD6D0 == 54992.
    let zhong = encode_non_ascii_hid_steps('中', "windows");
    assert_eq!(
        keys_of(&zhong),
        vec![
            ("AltLeft", KvmInputAction::Pressed),
            ("Numpad5", KvmInputAction::Click),
            ("Numpad4", KvmInputAction::Click),
            ("Numpad9", KvmInputAction::Click),
            ("Numpad9", KvmInputAction::Click),
            ("Numpad2", KvmInputAction::Click),
            ("AltLeft", KvmInputAction::Released),
        ]
    );

    // Unknown/empty target_os defaults to Windows GBK encoding.
    assert_eq!(encode_non_ascii_hid_steps('中', "unknown"), zhong);

    // Non-GBK BMP character (e.g., U+2603 snowman) uses Alt + NumpadAdd + Hex.
    let snowman = encode_non_ascii_hid_steps('☃', "windows");
    assert_eq!(
        keys_of(&snowman),
        vec![
            ("AltLeft", KvmInputAction::Pressed),
            ("NumpadAdd", KvmInputAction::Click),
            ("Numpad2", KvmInputAction::Click),
            ("Numpad6", KvmInputAction::Click),
            ("Numpad0", KvmInputAction::Click),
            ("Numpad3", KvmInputAction::Click),
            ("AltLeft", KvmInputAction::Released),
        ]
    );

    // Non-BMP emoji on pure Windows HID is safely skipped with no held modifiers.
    assert!(encode_non_ascii_hid_steps('🎉', "windows").is_empty());
}

#[test]
fn encodes_linux_ctrl_shift_u_chinese_and_emoji() {
    // '中' == U+4E2D
    let zhong = encode_non_ascii_hid_steps('中', "linux");
    assert_eq!(
        zhong,
        vec![
            HidTextStep::KeyCombo(&["ControlLeft", "ShiftLeft", "KeyU"]),
            HidTextStep::Key { key: "Digit4", action: KvmInputAction::Click },
            HidTextStep::Key { key: "KeyE", action: KvmInputAction::Click },
            HidTextStep::Key { key: "Digit2", action: KvmInputAction::Click },
            HidTextStep::Key { key: "KeyD", action: KvmInputAction::Click },
            HidTextStep::Key { key: "Enter", action: KvmInputAction::Click },
        ]
    );

    // '🎉' == U+1F389
    let emoji = encode_non_ascii_hid_steps('🎉', "linux");
    assert_eq!(
        emoji,
        vec![
            HidTextStep::KeyCombo(&["ControlLeft", "ShiftLeft", "KeyU"]),
            HidTextStep::Key { key: "Digit1", action: KvmInputAction::Click },
            HidTextStep::Key { key: "KeyF", action: KvmInputAction::Click },
            HidTextStep::Key { key: "Digit3", action: KvmInputAction::Click },
            HidTextStep::Key { key: "Digit8", action: KvmInputAction::Click },
            HidTextStep::Key { key: "Digit9", action: KvmInputAction::Click },
            HidTextStep::Key { key: "Enter", action: KvmInputAction::Click },
        ]
    );
}

#[test]
fn encodes_macos_utf16be_option_hex_for_bmp_and_surrogate_pair() {
    // '中' == 0x4E2D
    let zhong = encode_non_ascii_hid_steps('中', "macos");
    assert_eq!(
        keys_of(&zhong),
        vec![
            ("AltLeft", KvmInputAction::Pressed),
            ("Digit4", KvmInputAction::Click),
            ("KeyE", KvmInputAction::Click),
            ("Digit2", KvmInputAction::Click),
            ("KeyD", KvmInputAction::Click),
            ("AltLeft", KvmInputAction::Released),
        ]
    );

    // '🎉' == UTF-16 surrogate pair 0xD83C 0xDF89 held under a SINGLE Option press/release.
    let emoji = encode_non_ascii_hid_steps('🎉', "macos");
    assert_eq!(
        keys_of(&emoji),
        vec![
            ("AltLeft", KvmInputAction::Pressed),
            ("KeyD", KvmInputAction::Click),
            ("Digit8", KvmInputAction::Click),
            ("Digit3", KvmInputAction::Click),
            ("KeyC", KvmInputAction::Click),
            ("KeyD", KvmInputAction::Click),
            ("KeyF", KvmInputAction::Click),
            ("Digit8", KvmInputAction::Click),
            ("Digit9", KvmInputAction::Click),
            ("AltLeft", KvmInputAction::Released),
        ]
    );
}

#[tokio::test]
async fn mixed_crlf_emits_single_enter_key() {
    let (driver, cmds) = RecordingHidDriver::new();
    let hid = KvmHidController::new(Arc::new(driver));
    hid.send_type_text_with_os("中\r\n文", Some("windows"))
        .await
        .unwrap();
    let enter_presses = cmds
        .lock()
        .unwrap()
        .iter()
        .filter(|c| matches!(c, KvmHidCommand::Key { key, action: KvmInputAction::Pressed } if key == "Enter"))
        .count();
    assert_eq!(enter_presses, 1, "CRLF in mixed text must emit exactly one Enter");
}

#[tokio::test]
async fn multi_chunk_long_paste_skips_clipboard_and_delivers_all_text_in_order() {
    struct DelayedAppTransport {
        ops: StdMutex<Vec<String>>,
        typed_chunks: StdMutex<Vec<String>>,
    }
    impl SerialBridgeTransport for DelayedAppTransport {
        fn device_label(&self) -> String {
            "/dev/ttyGS-long-paste".to_string()
        }
        fn roundtrip(
            &self,
            request_frame: &[u8],
            request_id: &str,
            _timeout: Duration,
        ) -> Result<BridgeResponse, KvmError> {
            let line = request_frame.strip_suffix(b"\n").unwrap_or(request_frame);
            let req: BridgeRequest = decode_frame(line).unwrap();
            self.ops.lock().unwrap().push(req.op.clone());
            match req.op.as_str() {
                "ping" => Ok(BridgeResponse::ok_ping_with_caps(
                    request_id.into(),
                    "windows",
                    true,
                    false,
                    vec![
                        CAP_UI_TREE.to_string(),
                        CAP_TYPE_TEXT.to_string(),
                        CAP_SET_CLIPBOARD.to_string(),
                    ],
                )),
                OP_TYPE_TEXT => {
                    self.typed_chunks
                        .lock()
                        .unwrap()
                        .push(req.text.unwrap_or_default());
                    Ok(BridgeResponse::ok_type_text(request_id.into(), true))
                }
                other => panic!("unexpected op on multi-chunk paste: {other}"),
            }
        }
    }

    let (driver, cmds) = RecordingHidDriver::new();
    let hid = KvmHidController::new(Arc::new(driver));
    let tx = Arc::new(DelayedAppTransport {
        ops: StdMutex::new(Vec::new()),
        typed_chunks: StdMutex::new(Vec::new()),
    });
    hid.set_ui_bridge(Some(Arc::new(UsbUiBridgeClient::from_transport(
        Arc::clone(&tx) as Arc<dyn SerialBridgeTransport>,
    ))));

    let chunk1 = format!("{}{}", "中".repeat(1300), "A".repeat(190)); // 4090 bytes
    let chunk2 = format!("{}{}", "B".repeat(500), "文".repeat(200)); // 1100 bytes
    assert!(chunk1.len() <= 4096 && chunk2.len() <= 4096);
    assert!(chunk1.len() + chunk2.len() > 4096);

    // Send both chunks back-to-back with allowClipboard: false; simulate target app reading only at end.
    for chunk in [&chunk1, &chunk2] {
        hid.handle_message(&serde_json::json!({
            "event": "type_text",
            "text": chunk,
            "targetOs": "windows",
            "allowClipboard": false,
        }))
        .await
        .unwrap();
    }
    assert_eq!(
        *tx.ops.lock().unwrap(),
        vec!["ping", OP_TYPE_TEXT, OP_TYPE_TEXT]
    );
    let consumed_by_app = tx.typed_chunks.lock().unwrap().concat();
    assert_eq!(consumed_by_app, format!("{chunk1}{chunk2}"));
    assert!(cmds.lock().unwrap().is_empty());
}

#[tokio::test]
async fn websocket_hid_gen_bump_cancels_queued_serial_bridge_call() {
    use std::sync::atomic::AtomicU64;

    struct BlockingFirstTransport {
        entered_tx: StdMutex<Option<tokio::sync::oneshot::Sender<()>>>,
        release_rx: StdMutex<Option<std::sync::mpsc::Receiver<()>>>,
        ops: Arc<StdMutex<Vec<String>>>,
        saw_hid_gen_cancel: Arc<AtomicBool>,
    }
    impl SerialBridgeTransport for BlockingFirstTransport {
        fn device_label(&self) -> String {
            "/dev/ttyGS-hid-gen".to_string()
        }
        fn roundtrip(
            &self,
            request_frame: &[u8],
            request_id: &str,
            _timeout: Duration,
        ) -> Result<BridgeResponse, KvmError> {
            let line = request_frame.strip_suffix(b"\n").unwrap_or(request_frame);
            let req: BridgeRequest = decode_frame(line).unwrap();
            self.ops.lock().unwrap().push(req.op.clone());
            Ok(BridgeResponse::ok_ping_with_caps(
                request_id.into(),
                "windows",
                true,
                false,
                vec![CAP_UI_TREE.to_string(), CAP_TYPE_TEXT.to_string(), CAP_SET_CLIPBOARD.to_string()],
            ))
        }
        fn roundtrip_cancellable(
            &self,
            request_frame: &[u8],
            request_id: &str,
            ctx: &crate::kvm::usb_ui_bridge::UiBridgeCancelContext,
        ) -> Result<BridgeResponse, KvmError> {
            let line = request_frame.strip_suffix(b"\n").unwrap_or(request_frame);
            let req: BridgeRequest = decode_frame(line).unwrap();
            if req.op == OP_SET_CLIPBOARD && req.text.as_deref() == Some("first") {
                if let Some(tx) = self.entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = self.release_rx.lock().unwrap().take() {
                    rx.recv_timeout(Duration::from_secs(5))
                        .expect("release signal timed out");
                }
                if ctx.is_cancelled() {
                    self.saw_hid_gen_cancel.store(true, Ordering::Release);
                    return Err(KvmError::new(
                        crate::kvm::usb_ui_bridge::KVM_ERROR_UI_BRIDGE_CANCELLED,
                        "cancelled by hid_gen",
                    ));
                }
            }
            if ctx.is_cancelled() {
                return Err(KvmError::new(
                    crate::kvm::usb_ui_bridge::KVM_ERROR_UI_BRIDGE_CANCELLED,
                    "cancelled before dispatch",
                ));
            }
            self.ops.lock().unwrap().push(req.op);
            Ok(BridgeResponse::ok_set_clipboard(request_id.into(), true))
        }
    }

    let conn_gen = Arc::new(AtomicU64::new(1));
    let hid_gen = Arc::new(AtomicU64::new(1));
    let (driver, cmds) = RecordingHidDriver::new();
    let hid = Arc::new(KvmHidController::new_with_gens(
        Arc::new(driver),
        Arc::clone(&conn_gen),
        Arc::clone(&hid_gen),
    ));
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let ops = Arc::new(StdMutex::new(Vec::new()));
    let saw_hid_gen_cancel = Arc::new(AtomicBool::new(false));
    let tx = Arc::new(BlockingFirstTransport {
        entered_tx: StdMutex::new(Some(entered_tx)),
        release_rx: StdMutex::new(Some(release_rx)),
        ops: Arc::clone(&ops),
        saw_hid_gen_cancel: Arc::clone(&saw_hid_gen_cancel),
    });
    hid.set_ui_bridge(Some(Arc::new(UsbUiBridgeClient::from_transport(
        tx as Arc<dyn SerialBridgeTransport>,
    ))));

    let rx1 = hid.enqueue_ws_message(
        1,
        1,
        serde_json::json!({ "event": "type_text", "text": "first", "allowClipboard": true }),
    );
    let rx2 = hid.enqueue_ws_message(
        1,
        1,
        serde_json::json!({ "event": "type_text", "text": "second", "allowClipboard": true }),
    );
    tokio::time::timeout(Duration::from_secs(5), entered_rx)
        .await
        .expect("entered timed out")
        .unwrap();
    // Viewer changes (hid_gen bumps) while first call is inside serial bridge.
    hid_gen.store(2, Ordering::Release);
    release_tx.send(()).unwrap();

    assert!(rx1.await.unwrap().is_err());
    assert!(rx2.await.unwrap().is_err());
    assert!(saw_hid_gen_cancel.load(Ordering::Acquire));
    assert!(!ops.lock().unwrap().contains(&OP_SET_CLIPBOARD.to_string()));
    assert!(cmds.lock().unwrap().is_empty());
}

#[tokio::test]
async fn webrtc_datachannel_text_routes_through_bridge_and_cancels_on_mode_epoch_or_shutdown() {
    use crate::kvm::webrtc_worker::{test_dispatch_data_channel_json, test_new_kvm_control_session};
    use crate::kvm::KvmPlugin;

    struct DcBridgeTransport {
        entered_tx: StdMutex<Option<tokio::sync::oneshot::Sender<()>>>,
        release_rx: StdMutex<Option<std::sync::mpsc::Receiver<()>>>,
        block_text: Option<String>,
        ops: Arc<StdMutex<Vec<(String, Option<String>)>>>,
    }
    impl SerialBridgeTransport for DcBridgeTransport {
        fn device_label(&self) -> String {
            "/dev/ttyGS-dc".to_string()
        }
        fn roundtrip(
            &self,
            request_frame: &[u8],
            request_id: &str,
            _timeout: Duration,
        ) -> Result<BridgeResponse, KvmError> {
            let line = request_frame.strip_suffix(b"\n").unwrap_or(request_frame);
            let req: BridgeRequest = decode_frame(line).unwrap();
            self.ops.lock().unwrap().push((req.op.clone(), req.text.clone()));
            Ok(BridgeResponse::ok_ping_with_caps(
                request_id.into(),
                "windows",
                true,
                false,
                vec![CAP_UI_TREE.to_string(), CAP_TYPE_TEXT.to_string(), CAP_SET_CLIPBOARD.to_string()],
            ))
        }
        fn roundtrip_cancellable(
            &self,
            request_frame: &[u8],
            request_id: &str,
            ctx: &crate::kvm::usb_ui_bridge::UiBridgeCancelContext,
        ) -> Result<BridgeResponse, KvmError> {
            let line = request_frame.strip_suffix(b"\n").unwrap_or(request_frame);
            let req: BridgeRequest = decode_frame(line).unwrap();
            if self.block_text.as_deref() == req.text.as_deref() {
                if let Some(tx) = self.entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = self.release_rx.lock().unwrap().take() {
                    rx.recv_timeout(Duration::from_secs(5))
                        .expect("release signal timed out");
                }
            }
            if ctx.is_cancelled() {
                return Err(KvmError::new(
                    crate::kvm::usb_ui_bridge::KVM_ERROR_UI_BRIDGE_CANCELLED,
                    "cancelled by session state",
                ));
            }
            self.ops.lock().unwrap().push((req.op.clone(), req.text.clone()));
            Ok(BridgeResponse::ok_set_clipboard(request_id.into(), true))
        }
    }

    // 1. Valid DataChannel text with explicit allowClipboard: true routes through set_clipboard + Ctrl+V + input_ack.
    let (driver, cmds) = RecordingHidDriver::new();
    let mut plugin = KvmPlugin::from_driver(Arc::new(driver));
    plugin.probe_capabilities().await;
    let ops = Arc::new(StdMutex::new(Vec::new()));
    plugin.set_ui_bridge_for_test(Arc::new(UsbUiBridgeClient::from_transport(Arc::new(
        DcBridgeTransport {
            entered_tx: StdMutex::new(None),
            release_rx: StdMutex::new(None),
            block_text: None,
            ops: Arc::clone(&ops),
        },
    ))));
    let kvm = Arc::new(plugin);
    let sess = test_new_kvm_control_session("sess-dc-1", "control", 7);
    test_dispatch_data_channel_json(
        &kvm,
        &sess,
        "imcodes-rd-keyboard",
        &serde_json::json!({
            "type": "remote_desktop.data.keyboard",
            "sessionId": "sess-dc-1",
            "sequence": 11,
            "inputEpoch": 7,
            "kind": "text",
            "text": "你好DC",
            "targetOs": "windows",
            "allowClipboard": true,
        }),
    )
    .await;
    assert!(ops.lock().unwrap().iter().any(|(op, t)| op == OP_SET_CLIPBOARD && t.as_deref() == Some("你好DC")));
    assert_eq!(cmds.lock().unwrap().len(), 4); // ControlLeft+KeyV pressed/released
    assert_eq!(sess.test_sent_control_msgs().len(), 1);
    assert_eq!(sess.test_sent_control_msgs()[0]["acknowledgedSequence"], 11);

    // 2. Switching control -> view while a DC text is in flight cancels before Ctrl+V & suppresses input_ack.
    let (driver2, cmds2) = RecordingHidDriver::new();
    let mut plugin2 = KvmPlugin::from_driver(Arc::new(driver2));
    plugin2.probe_capabilities().await;
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let ops2 = Arc::new(StdMutex::new(Vec::new()));
    plugin2.set_ui_bridge_for_test(Arc::new(UsbUiBridgeClient::from_transport(Arc::new(
        DcBridgeTransport {
            entered_tx: StdMutex::new(Some(entered_tx)),
            release_rx: StdMutex::new(Some(release_rx)),
            block_text: Some("hold".to_string()),
            ops: Arc::clone(&ops2),
        },
    ))));
    let kvm2 = Arc::new(plugin2);
    let sess2 = test_new_kvm_control_session("sess-dc-2", "control", 3);
    let kvm_task = Arc::clone(&kvm2);
    let sess_task = Arc::clone(&sess2);
    let t1 = tokio::spawn(async move {
        test_dispatch_data_channel_json(
            &kvm_task,
            &sess_task,
            "imcodes-rd-keyboard",
            &serde_json::json!({
                "type": "remote_desktop.data.keyboard",
                "sessionId": "sess-dc-2",
                "sequence": 21,
                "inputEpoch": 3,
                "kind": "text",
                "text": "hold",
                "allowClipboard": true,
            }),
        )
        .await;
    });
    tokio::time::timeout(Duration::from_secs(5), entered_rx)
        .await
        .expect("entered timed out")
        .unwrap();
    sess2.test_set_control_state("view", 3);
    release_tx.send(()).unwrap();
    t1.await.unwrap();
    assert!(!ops2.lock().unwrap().iter().any(|(op, _)| op == OP_SET_CLIPBOARD));
    assert!(cmds2.lock().unwrap().is_empty());
    assert!(sess2.test_sent_control_msgs().is_empty());

    // 3. Atomic snapshot race: epoch rotates AFTER control_state_snapshot and BEFORE dispatch;
    //    old message holds epoch 7's flag and must NOT inherit epoch 8's permission.
    use crate::kvm::webrtc_worker::test_dispatch_dc_text_with_flag;
    let (driver3, cmds3) = RecordingHidDriver::new();
    let mut plugin3 = KvmPlugin::from_driver(Arc::new(driver3));
    plugin3.probe_capabilities().await;
    let ops3 = Arc::new(StdMutex::new(Vec::new()));
    plugin3.set_ui_bridge_for_test(Arc::new(UsbUiBridgeClient::from_transport(Arc::new(
        DcBridgeTransport {
            entered_tx: StdMutex::new(None),
            release_rx: StdMutex::new(None),
            block_text: None,
            ops: Arc::clone(&ops3),
        },
    ))));
    let kvm3 = Arc::new(plugin3);
    let sess3 = test_new_kvm_control_session("sess-dc-3", "control", 7);
    let (mode3, epoch3, _gen3, flag3) = sess3.test_control_state_snapshot();
    assert_eq!(mode3, "control");
    assert_eq!(epoch3, 7);
    sess3.test_set_control_state("control", 8);
    test_dispatch_dc_text_with_flag(&kvm3, &sess3, "stale", Some("windows"), true, flag3, Some(31)).await;
    assert!(!ops3.lock().unwrap().iter().any(|(op, _)| op == OP_SET_CLIPBOARD));
    assert!(cmds3.lock().unwrap().is_empty());
    assert!(sess3.test_sent_control_msgs().is_empty());

    // 4. Omitted allowClipboard on DataChannel defaults to false (safe version-skew for old clients/servers).
    let (driver4, cmds4) = RecordingHidDriver::new();
    let mut plugin4 = KvmPlugin::from_driver(Arc::new(driver4));
    plugin4.probe_capabilities().await;
    let ops4 = Arc::new(StdMutex::new(Vec::new()));
    plugin4.set_ui_bridge_for_test(Arc::new(UsbUiBridgeClient::from_transport(Arc::new(
        DcBridgeTransport {
            entered_tx: StdMutex::new(None),
            release_rx: StdMutex::new(None),
            block_text: None,
            ops: Arc::clone(&ops4),
        },
    ))));
    let kvm4 = Arc::new(plugin4);
    let sess4 = test_new_kvm_control_session("sess-dc-4", "control", 9);
    test_dispatch_data_channel_json(
        &kvm4,
        &sess4,
        "imcodes-rd-keyboard",
        &serde_json::json!({
            "type": "remote_desktop.data.keyboard",
            "sessionId": "sess-dc-4",
            "sequence": 41,
            "inputEpoch": 9,
            "kind": "text",
            "text": "legacy-dc",
            "targetOs": "windows",
        }),
    )
    .await;
    assert!(!ops4.lock().unwrap().iter().any(|(op, _)| op == OP_SET_CLIPBOARD));
    assert!(ops4.lock().unwrap().iter().any(|(op, t)| op == OP_TYPE_TEXT && t.as_deref() == Some("legacy-dc")));
    assert!(cmds4.lock().unwrap().is_empty());
}

#[tokio::test]
async fn run_hid_text_steps_always_releases_alt_on_error_and_cancel() {
    let steps = encode_non_ascii_hid_steps('中', "windows");

    // 1. Mid-sequence error triggers compensating AltLeft release.
    let events = StdMutex::new(Vec::new());
    let res = run_hid_text_steps(
        &steps,
        || false,
        |key, action, ignore_cancel| {
            events.lock().unwrap().push((key, action, ignore_cancel));
            async move {
                if key == "Numpad4" {
                    Err(KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "usb write error"))
                } else {
                    Ok(())
                }
            }
        },
        |_| async { Ok(()) },
    )
    .await;
    assert!(res.is_err());
    let seen = events.lock().unwrap().clone();
    assert_eq!(seen.last(), Some(&("AltLeft", KvmInputAction::Released, true)));

    // 2. Mid-sequence cancellation triggers compensating AltLeft release.
    let cancelled = AtomicBool::new(false);
    let cancel_events = StdMutex::new(Vec::new());
    let res2 = run_hid_text_steps(
        &steps,
        || cancelled.load(Ordering::Acquire),
        |key, action, ignore_cancel| {
            cancel_events.lock().unwrap().push((key, action, ignore_cancel));
            if key == "Numpad5" {
                cancelled.store(true, Ordering::Release);
            }
            async { Ok(()) }
        },
        |_| async { Ok(()) },
    )
    .await;
    assert!(res2.is_err());
    let seen2 = cancel_events.lock().unwrap().clone();
    assert_eq!(seen2.last(), Some(&("AltLeft", KvmInputAction::Released, true)));
}

struct MockBridgeTransport {
    replies: StdMutex<VecDeque<Result<BridgeResponse, KvmError>>>,
    ops: StdMutex<Vec<String>>,
}

impl MockBridgeTransport {
    fn new(replies: Vec<Result<BridgeResponse, KvmError>>) -> Self {
        Self {
            replies: StdMutex::new(replies.into()),
            ops: StdMutex::new(Vec::new()),
        }
    }

    fn ops(&self) -> Vec<String> {
        self.ops.lock().unwrap().clone()
    }
}

impl SerialBridgeTransport for MockBridgeTransport {
    fn device_label(&self) -> String {
        "/dev/ttyGS-text-test".to_string()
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
        self.ops.lock().unwrap().push(req.op);
        let mut resp = self
            .replies
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Err(KvmError::new(KVM_ERROR_UI_BRIDGE_UNAVAILABLE, "no reply")))?;
        resp.id = request_id.to_string();
        Ok(resp)
    }
}

#[tokio::test]
async fn unified_ws_and_direct_type_text_prefer_clipboard_ctrl_v_and_fallback_safely() {
    // 1. Modern bridge with CAP_SET_CLIPBOARD: writes clipboard then sends physical HID ControlLeft+KeyV.
    let (driver, cmds) = RecordingHidDriver::new();
    let hid = KvmHidController::new(Arc::new(driver));
    let tx = Arc::new(MockBridgeTransport::new(vec![
        Ok(BridgeResponse::ok_ping_with_caps(
            "p".into(),
            "windows",
            true,
            false,
            vec![
                CAP_UI_TREE.to_string(),
                CAP_TYPE_TEXT.to_string(),
                CAP_SET_CLIPBOARD.to_string(),
            ],
        )),
        Ok(BridgeResponse::ok_set_clipboard("c".into(), true)),
    ]));
    hid.set_ui_bridge(Some(Arc::new(UsbUiBridgeClient::from_transport(
        Arc::clone(&tx) as Arc<dyn SerialBridgeTransport>,
    ))));
    hid.handle_message(&serde_json::json!({
        "event": "type_text",
        "text": "你好世界🎉",
        "targetOs": "windows",
        "allowClipboard": true,
    }))
    .await
    .unwrap();
    assert_eq!(tx.ops(), vec!["ping", OP_SET_CLIPBOARD]);
    let sent = cmds.lock().unwrap().clone();
    assert_eq!(
        sent,
        vec![
            KvmHidCommand::Key { key: "ControlLeft".into(), action: KvmInputAction::Pressed },
            KvmHidCommand::Key { key: "KeyV".into(), action: KvmInputAction::Pressed },
            KvmHidCommand::Key { key: "KeyV".into(), action: KvmInputAction::Released },
            KvmHidCommand::Key { key: "ControlLeft".into(), action: KvmInputAction::Released },
        ]
    );

    // 1b. Legacy WS payload omitting `allowClipboard` (old client or old server stripping field)
    //     MUST skip clipboard and fall through to ordered OP_TYPE_TEXT.
    let (omit_driver, omit_cmds) = RecordingHidDriver::new();
    let omit_hid = KvmHidController::new(Arc::new(omit_driver));
    let omit_tx = Arc::new(MockBridgeTransport::new(vec![
        Ok(BridgeResponse::ok_ping_with_caps(
            "p".into(),
            "windows",
            true,
            false,
            vec![
                CAP_UI_TREE.to_string(),
                CAP_TYPE_TEXT.to_string(),
                CAP_SET_CLIPBOARD.to_string(),
            ],
        )),
        Ok(BridgeResponse::ok_type_text("t".into(), true)),
    ]));
    omit_hid.set_ui_bridge(Some(Arc::new(UsbUiBridgeClient::from_transport(
        Arc::clone(&omit_tx) as Arc<dyn SerialBridgeTransport>,
    ))));
    omit_hid
        .handle_message(&serde_json::json!({
            "event": "type_text",
            "text": "旧端分片",
        }))
        .await
        .unwrap();
    assert_eq!(omit_tx.ops(), vec!["ping", OP_TYPE_TEXT]);
    assert!(omit_cmds.lock().unwrap().is_empty());

    // 2. Legacy bridge advertising only [ui_tree, type_text] falls through to OP_TYPE_TEXT with zero HID keys.
    let (legacy_driver, legacy_cmds) = RecordingHidDriver::new();
    let legacy_hid = KvmHidController::new(Arc::new(legacy_driver));
    let legacy_tx = Arc::new(MockBridgeTransport::new(vec![
        Ok(BridgeResponse::ok_ping_with_caps(
            "p".into(),
            "windows",
            true,
            false,
            vec![CAP_UI_TREE.to_string(), CAP_TYPE_TEXT.to_string()],
        )),
        Ok(BridgeResponse::ok_type_text("t".into(), true)),
    ]));
    legacy_hid.set_ui_bridge(Some(Arc::new(UsbUiBridgeClient::from_transport(
        Arc::clone(&legacy_tx) as Arc<dyn SerialBridgeTransport>,
    ))));
    legacy_hid.send_type_text("测试").await.unwrap();
    assert_eq!(legacy_tx.ops(), vec!["ping", OP_TYPE_TEXT]);
    assert!(legacy_cmds.lock().unwrap().is_empty());

    // 3. Pre-dispatch clipboard_busy falls back to OP_TYPE_TEXT cleanly.
    let (busy_driver, busy_cmds) = RecordingHidDriver::new();
    let busy_hid = KvmHidController::new(Arc::new(busy_driver));
    let busy_tx = Arc::new(MockBridgeTransport::new(vec![
        Ok(BridgeResponse::ok_ping_with_caps(
            "p".into(),
            "windows",
            true,
            false,
            vec![
                CAP_UI_TREE.to_string(),
                CAP_TYPE_TEXT.to_string(),
                CAP_SET_CLIPBOARD.to_string(),
            ],
        )),
        Ok(BridgeResponse::err(
            "c".into(),
            OP_SET_CLIPBOARD.into(),
            ERR_CLIPBOARD_BUSY,
            "locked",
        )),
        Ok(BridgeResponse::ok_type_text("t".into(), true)),
    ]));
    busy_hid.set_ui_bridge(Some(Arc::new(UsbUiBridgeClient::from_transport(
        Arc::clone(&busy_tx) as Arc<dyn SerialBridgeTransport>,
    ))));
    busy_hid.send_type_text("忙时回退").await.unwrap();
    assert_eq!(busy_tx.ops(), vec!["ping", OP_SET_CLIPBOARD, OP_TYPE_TEXT]);
    assert!(busy_cmds.lock().unwrap().is_empty());

    // 4. Unsupported op on set_clipboard downgrades clipboard cap without poisoning type_text.
    let (unsup_driver, unsup_cmds) = RecordingHidDriver::new();
    let unsup_hid = KvmHidController::new(Arc::new(unsup_driver));
    let unsup_tx = Arc::new(MockBridgeTransport::new(vec![
        Ok(BridgeResponse::ok_ping_with_caps(
            "p".into(),
            "windows",
            true,
            false,
            vec![
                CAP_UI_TREE.to_string(),
                CAP_TYPE_TEXT.to_string(),
                CAP_SET_CLIPBOARD.to_string(),
            ],
        )),
        Ok(BridgeResponse::err(
            "c".into(),
            OP_SET_CLIPBOARD.into(),
            ERR_UNSUPPORTED_OP,
            "no clipboard",
        )),
        Ok(BridgeResponse::ok_type_text("t1".into(), true)),
        Ok(BridgeResponse::ok_type_text("t2".into(), true)),
    ]));
    unsup_hid.set_ui_bridge(Some(Arc::new(UsbUiBridgeClient::from_transport(
        Arc::clone(&unsup_tx) as Arc<dyn SerialBridgeTransport>,
    ))));
    unsup_hid.send_type_text("第一次").await.unwrap();
    unsup_hid.send_type_text("第二次").await.unwrap();
    assert_eq!(
        unsup_tx.ops(),
        vec!["ping", OP_SET_CLIPBOARD, OP_TYPE_TEXT, OP_TYPE_TEXT]
    );
    assert!(unsup_cmds.lock().unwrap().is_empty());

    // 5. Post-write partial/uncertain error on set_clipboard MUST fail closed (no Ctrl+V, no type_text, no HID).
    let (partial_driver, partial_cmds) = RecordingHidDriver::new();
    let partial_hid = KvmHidController::new(Arc::new(partial_driver));
    let partial_tx = Arc::new(MockBridgeTransport::new(vec![
        Ok(BridgeResponse::ok_ping_with_caps(
            "p".into(),
            "windows",
            true,
            false,
            vec![
                CAP_UI_TREE.to_string(),
                CAP_TYPE_TEXT.to_string(),
                CAP_SET_CLIPBOARD.to_string(),
            ],
        )),
        Ok(BridgeResponse::err_partial(
            "c".into(),
            OP_SET_CLIPBOARD.into(),
            ERR_PARTIAL_DELIVERY,
            "uncertain",
        )),
    ]));
    partial_hid.set_ui_bridge(Some(Arc::new(UsbUiBridgeClient::from_transport(
        Arc::clone(&partial_tx) as Arc<dyn SerialBridgeTransport>,
    ))));
    let err = partial_hid.send_type_text("不能重放").await.unwrap_err();
    assert_eq!(err.code, ERR_PARTIAL_DELIVERY);
    assert_eq!(partial_tx.ops(), vec!["ping", OP_SET_CLIPBOARD]);
    assert!(partial_cmds.lock().unwrap().is_empty());
}

#[tokio::test]
async fn pure_hid_mixed_chinese_dispatches_expected_os_sequences() {
    // Windows mixed "Hi中!" over pure HID (no bridge).
    let (win_driver, win_cmds) = RecordingHidDriver::new();
    let win_hid = KvmHidController::new(Arc::new(win_driver));
    win_hid
        .send_type_text_with_os("Hi中!", Some("windows"))
        .await
        .unwrap();
    let cmds = win_cmds.lock().unwrap().clone();
    assert!(cmds.iter().any(|c| matches!(c, KvmHidCommand::Key { key, action: KvmInputAction::Pressed } if key == "AltLeft")));
    assert!(cmds.iter().any(|c| matches!(c, KvmHidCommand::Key { key, .. } if key == "Numpad5")));
    assert!(cmds.iter().any(|c| matches!(c, KvmHidCommand::Key { key, action: KvmInputAction::Released } if key == "AltLeft")));
    let (pressed_keys, _) = win_hid.pressed_state().await;
    assert!(pressed_keys.is_empty());

    // Pure ASCII still takes the fast driver TypeText command path.
    let (ascii_driver, ascii_cmds) = RecordingHidDriver::new();
    let ascii_hid = KvmHidController::new(Arc::new(ascii_driver));
    ascii_hid.send_type_text("hello").await.unwrap();
    assert_eq!(
        *ascii_cmds.lock().unwrap(),
        vec![KvmHidCommand::TypeText {
            text: "hello".to_string()
        }]
    );

    // Explicit targetOs: "linux" skips Windows bridge clipboard and emits Ctrl+Shift+U.
    let (linux_driver, linux_cmds) = RecordingHidDriver::new();
    let linux_hid = KvmHidController::new(Arc::new(linux_driver));
    linux_hid
        .send_type_text_with_os("中", Some("linux"))
        .await
        .unwrap();
    let lcmds = linux_cmds.lock().unwrap().clone();
    assert!(lcmds.iter().any(|c| matches!(c, KvmHidCommand::Key { key, action: KvmInputAction::Pressed } if key == "ControlLeft")));
    assert!(lcmds.iter().any(|c| matches!(c, KvmHidCommand::Key { key, action: KvmInputAction::Pressed } if key == "ShiftLeft")));
    assert!(lcmds.iter().any(|c| matches!(c, KvmHidCommand::Key { key, .. } if key == "KeyU")));
    assert!(lcmds.iter().any(|c| matches!(c, KvmHidCommand::Key { key, .. } if key == "Enter")));
}
