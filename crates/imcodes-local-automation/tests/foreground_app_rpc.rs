use imcodes_local_automation::config::{PhoneGestureKind, PhonePlatform, ScanRegion};
use imcodes_local_automation::ocr::{BoxFuture, OcrEngine, TextHit};
use imcodes_local_automation::phone::{ForegroundAppInfo, PhoneBackend, PhoneDeviceInfo};
use imcodes_local_automation::serve::{run_serve_loop, ServeOptions};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Notify;

struct StubOcr;

impl OcrEngine for StubOcr {
    fn recognize<'a>(
        &'a self,
        _image_bytes: &'a [u8],
        _region: &'a ScanRegion,
    ) -> BoxFuture<'a, Result<Vec<TextHit>, String>> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

struct StubPhoneBackend {
    platform: PhonePlatform,
    devices: Vec<PhoneDeviceInfo>,
    gate: Option<Arc<Notify>>,
    fg: Result<Option<ForegroundAppInfo>, String>,
}

impl PhoneBackend for StubPhoneBackend {
    fn platform(&self) -> PhonePlatform {
        self.platform
    }

    fn list_devices(&self) -> BoxFuture<'_, Result<Vec<PhoneDeviceInfo>, String>> {
        let devices = self.devices.clone();
        Box::pin(async move { Ok(devices) })
    }

    fn is_screen_on<'a>(&'a self, _id: &'a str) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async { Ok(true) })
    }

    fn read_ui_text<'a>(
        &'a self,
        _id: &'a str,
        _region: &'a ScanRegion,
    ) -> BoxFuture<'a, Result<Vec<TextHit>, String>> {
        Box::pin(async { Err("unused".into()) })
    }

    fn capture_screenshot<'a>(&'a self, _id: &'a str) -> BoxFuture<'a, Result<Vec<u8>, String>> {
        Box::pin(async { Err("unused".into()) })
    }

    fn perform_gesture<'a>(
        &'a self,
        _id: &'a str,
        _gesture: PhoneGestureKind,
        _coords: Option<(f32, f32)>,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn lock_device<'a>(&'a self, _id: &'a str) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn foreground_app<'a>(
        &'a self,
        _id: &'a str,
    ) -> BoxFuture<'a, Result<Option<ForegroundAppInfo>, String>> {
        let gate = self.gate.clone();
        let fg = self.fg.clone();
        Box::pin(async move {
            if let Some(n) = gate {
                n.notified().await;
            }
            fg
        })
    }
}

fn device(id: &str, platform: PhonePlatform, connected: bool) -> PhoneDeviceInfo {
    PhoneDeviceInfo {
        platform,
        id: id.into(),
        name: id.into(),
        connected,
        status: if connected {
            Some("coredevice_ready".into())
        } else {
            Some("wifi_unreachable".into())
        },
        os_version: None,
        capabilities: Vec::new(),
    }
}

async fn read_event(
    lines: &mut tokio::io::Lines<BufReader<tokio::io::DuplexStream>>,
) -> serde_json::Value {
    let raw = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
        .await
        .expect("timed out waiting for RPC event")
        .expect("read error")
        .expect("unexpected EOF");
    serde_json::from_str(&raw).expect("invalid JSON event")
}

#[tokio::test]
async fn get_foreground_app_runs_nonblocking_and_reports_errors() {
    let tmp = tempfile::tempdir().unwrap();
    let cfg_path = tmp.path().join("cfg.json");
    let gate = Arc::new(Notify::new());

    let ios = Arc::new(StubPhoneBackend {
        platform: PhonePlatform::Ios,
        devices: vec![
            device("ios-1", PhonePlatform::Ios, true),
            device("ios-off", PhonePlatform::Ios, false),
        ],
        gate: Some(gate.clone()),
        fg: Ok(Some(ForegroundAppInfo {
            bundle_id: Some("  com.example.app  ".into()),
            name: Some("  Example App  ".into()),
        })),
    });
    let android = Arc::new(StubPhoneBackend {
        platform: PhonePlatform::Android,
        devices: vec![device("and-empty", PhonePlatform::Android, true)],
        gate: None,
        fg: Ok(Some(ForegroundAppInfo {
            bundle_id: Some("   ".into()),
            name: Some("".into()),
        })),
    });

    let (cmd_tx, cmd_rx) = tokio::io::duplex(16 * 1024);
    let (ev_tx, ev_rx) = tokio::io::duplex(16 * 1024);
    let opts = ServeOptions {
        cfg_path,
        data_dir: tmp.path().to_path_buf(),
        ocr_bin: None,
        edge_panel_url: String::new(),
        unlock_token: None,
        unlock_proof_secret: None,
        android_backend_override: Some(android),
        ios_backend_override: Some(ios),
        bt_lister_override: Some(Arc::new(|| Box::pin(async { Ok(Vec::new()) }))),
        ocr_override: Some(Arc::new(StubOcr)),
        phone_refresh_interval: None,
    };

    let loop_task = tokio::spawn(run_serve_loop(opts, cmd_rx, ev_tx));
    let mut writer = cmd_tx;
    let mut lines = BufReader::new(ev_rx).lines();

    // Wait for initial phone discovery to finish so device list is populated.
    writer
        .write_all(b"{\"cmd\":\"refresh_devices\",\"id\":\"ref-1\"}\n")
        .await
        .unwrap();
    loop {
        let ev = read_event(&mut lines).await;
        if ev["event"] == "phone_devices" && ev["id"] == "ref-1" {
            break;
        }
    }

    // Issue a gated get_foreground_app and prove get_state answers immediately (non-blocking).
    writer
        .write_all(b"{\"cmd\":\"get_foreground_app\",\"id\":\"fg-ios\",\"deviceId\":\"ios-1\"}\n")
        .await
        .unwrap();
    writer
        .write_all(b"{\"cmd\":\"get_state\",\"id\":\"st-1\"}\n")
        .await
        .unwrap();

    loop {
        let ev = read_event(&mut lines).await;
        if ev["event"] == "state_snapshot" && ev["id"] == "st-1" {
            break;
        }
        assert_ne!(ev["id"], "fg-ios", "gated get_foreground_app must not resolve early");
    }

    // Release gate and expect trimmed foreground app result.
    gate.notify_waiters();
    loop {
        let ev = read_event(&mut lines).await;
        if ev["event"] == "foreground_app_result" && ev["id"] == "fg-ios" {
            assert_eq!(ev["ok"], true);
            assert_eq!(ev["deviceId"], "ios-1");
            assert_eq!(ev["foregroundApp"]["bundleId"], "com.example.app");
            assert_eq!(ev["foregroundApp"]["name"], "Example App");
            break;
        }
    }

    // Empty deviceId, disconnected device, and whitespace-only app all fail cleanly.
    writer
        .write_all(b"{\"cmd\":\"get_foreground_app\",\"id\":\"fg-empty-id\",\"deviceId\":\"   \"}\n")
        .await
        .unwrap();
    writer
        .write_all(b"{\"cmd\":\"get_foreground_app\",\"id\":\"fg-off\",\"deviceId\":\"ios-off\"}\n")
        .await
        .unwrap();
    writer
        .write_all(b"{\"cmd\":\"get_foreground_app\",\"id\":\"fg-blank\",\"deviceId\":\"and-empty\"}\n")
        .await
        .unwrap();

    let mut got_empty_id = false;
    let mut got_off = false;
    let mut got_blank = false;
    while !(got_empty_id && got_off && got_blank) {
        let ev = read_event(&mut lines).await;
        if ev["event"] != "foreground_app_result" {
            continue;
        }
        match ev["id"].as_str() {
            Some("fg-empty-id") => {
                assert_eq!(ev["ok"], false);
                assert_eq!(ev["error"], "device_id_required");
                got_empty_id = true;
            }
            Some("fg-off") => {
                assert_eq!(ev["ok"], false);
                assert_eq!(ev["error"], "wifi_unreachable");
                got_off = true;
            }
            Some("fg-blank") => {
                assert_eq!(ev["ok"], false);
                assert_eq!(ev["error"], "foreground_app_unavailable");
                got_blank = true;
            }
            _ => {}
        }
    }

    writer
        .write_all(b"{\"cmd\":\"shutdown\",\"id\":\"bye\"}\n")
        .await
        .unwrap();
    let _ = loop_task.await.unwrap();
}
