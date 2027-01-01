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

    // '🎉' == UTF-16 surrogate pair 0xD83C 0xDF89
    let emoji = encode_non_ascii_hid_steps('🎉', "macos");
    assert_eq!(
        keys_of(&emoji),
        vec![
            ("AltLeft", KvmInputAction::Pressed),
            ("KeyD", KvmInputAction::Click),
            ("Digit8", KvmInputAction::Click),
            ("Digit3", KvmInputAction::Click),
            ("KeyC", KvmInputAction::Click),
            ("AltLeft", KvmInputAction::Released),
            ("AltLeft", KvmInputAction::Pressed),
            ("KeyD", KvmInputAction::Click),
            ("KeyF", KvmInputAction::Click),
            ("Digit8", KvmInputAction::Click),
            ("Digit9", KvmInputAction::Click),
            ("AltLeft", KvmInputAction::Released),
        ]
    );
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
