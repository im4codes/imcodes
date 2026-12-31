use imcodes_local_automation::actions::{
    execute_actions, ActionContext, ActionHost, NotifySessionEvent,
};
use imcodes_local_automation::config::{
    AutomationAction, DetectionMode, MatchMode, PhoneGestureKind, PhoneKeywordRule, PhonePlatform,
    ScanRegion,
};
use imcodes_local_automation::edge_unlock::trigger_edge_proximity_unlock;
use imcodes_local_automation::keyword_watcher::{
    DetectionSource, KeywordWatcherState, RuleEvaluation,
};
use imcodes_local_automation::ocr::{BoxFuture, OcrEngine, TextHit};
use imcodes_local_automation::phone::android::{
    norm_to_pixels, parse_adb_devices, parse_adb_wm_size, parse_dumpsys_screen_on,
};
use imcodes_local_automation::phone::ios::parse_devicectl_devices_json;
use imcodes_local_automation::phone::xml_tree::{
    parse_android_uiautomator_xml, parse_ios_wda_source_xml,
};
use imcodes_local_automation::phone::{
    has_unmatched_enabled_rule, should_refresh_phones, PhoneBackend, PhoneDeviceInfo,
};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

struct MockPhone {
    screen_on: AtomicBool,
    ui_calls: AtomicUsize,
    shot_calls: AtomicUsize,
    ui_hits: Mutex<Vec<TextHit>>,
    gestures: Mutex<Vec<(PhoneGestureKind, Option<(f32, f32)>)>>,
    locked_calls: AtomicUsize,
}

impl MockPhone {
    fn new(screen_on: bool, ui_hits: Vec<TextHit>) -> Self {
        Self {
            screen_on: AtomicBool::new(screen_on),
            ui_calls: AtomicUsize::new(0),
            shot_calls: AtomicUsize::new(0),
            ui_hits: Mutex::new(ui_hits),
            gestures: Mutex::new(Vec::new()),
            locked_calls: AtomicUsize::new(0),
        }
    }
}

impl PhoneBackend for MockPhone {
    fn platform(&self) -> PhonePlatform {
        PhonePlatform::Android
    }
    fn list_devices<'a>(&'a self) -> BoxFuture<'a, Result<Vec<PhoneDeviceInfo>, String>> {
        Box::pin(async move { Ok(Vec::new()) })
    }
    fn is_screen_on<'a>(&'a self, _device_id: &'a str) -> BoxFuture<'a, Result<bool, String>> {
        let on = self.screen_on.load(Ordering::SeqCst);
        Box::pin(async move { Ok(on) })
    }
    fn read_ui_text<'a>(
        &'a self,
        _device_id: &'a str,
        _region: &'a ScanRegion,
    ) -> BoxFuture<'a, Result<Vec<TextHit>, String>> {
        self.ui_calls.fetch_add(1, Ordering::SeqCst);
        let hits = self.ui_hits.lock().unwrap().clone();
        Box::pin(async move { Ok(hits) })
    }
    fn capture_screenshot<'a>(
        &'a self,
        _device_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<u8>, String>> {
        self.shot_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move { Ok(b"PNG".to_vec()) })
    }
    fn perform_gesture<'a>(
        &'a self,
        _device_id: &'a str,
        gesture: PhoneGestureKind,
        coords: Option<(f32, f32)>,
    ) -> BoxFuture<'a, Result<(), String>> {
        self.gestures.lock().unwrap().push((gesture, coords));
        Box::pin(async move { Ok(()) })
    }
    fn lock_device<'a>(&'a self, _device_id: &'a str) -> BoxFuture<'a, Result<(), String>> {
        self.locked_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move { Ok(()) })
    }
}

struct MockOcr {
    calls: AtomicUsize,
    hits: Mutex<Vec<TextHit>>,
}

impl MockOcr {
    fn new(hits: Vec<TextHit>) -> Self {
        Self {
            calls: AtomicUsize::new(0),
            hits: Mutex::new(hits),
        }
    }
}

impl OcrEngine for MockOcr {
    fn recognize<'a>(
        &'a self,
        _png_bytes: &'a [u8],
        _region: &'a ScanRegion,
    ) -> BoxFuture<'a, Result<Vec<TextHit>, String>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let hits = self.hits.lock().unwrap().clone();
        Box::pin(async move { Ok(hits) })
    }
}

#[tokio::test]
async fn detection_modes_honor_ui_text_ocr_and_hybrid_plus_pause_and_cooldown() {
    let hit = TextHit {
        text: "Confirm Action".into(),
        confidence: 0.99,
        bbox: [0.2, 0.86, 0.6, 0.08],
    };
    let rule = PhoneKeywordRule {
        id: "r_ui".into(),
        name: "Confirm rule".into(),
        enabled: true,
        detection_mode: DetectionMode::UiText,
        check_interval_sec: 3.0,
        cooldown_sec: 5.0,
        pause_when_pc_locked: true,
        scan_region: ScanRegion::BottomPercent { percent: 20 },
        match_mode: MatchMode::Any,
        keywords: vec!["confirm".into()],
        exclude_keywords: vec!["cancel".into()],
        actions: Vec::new(),
        ..Default::default()
    };
    let phone = MockPhone::new(true, vec![hit.clone()]);
    let ocr = MockOcr::new(vec![hit.clone()]);
    let mut watcher = KeywordWatcherState::new();
    let t0 = Instant::now();

    // Paused when PC locked
    assert_eq!(
        watcher
            .evaluate_rule_once(&rule, "d1", &phone, &ocr, true, t0)
            .await
            .unwrap(),
        RuleEvaluation::SkippedPcLocked
    );
    assert_eq!(phone.ui_calls.load(Ordering::SeqCst), 0);

    // Paused when phone screen off
    phone.screen_on.store(false, Ordering::SeqCst);
    assert_eq!(
        watcher
            .evaluate_rule_once(&rule, "d1", &phone, &ocr, false, t0)
            .await
            .unwrap(),
        RuleEvaluation::SkippedPhoneScreenOff
    );
    phone.screen_on.store(true, Ordering::SeqCst);

    // ui_text mode calls ONLY read_ui_text (zero screenshot, zero OCR)
    let eval = watcher
        .evaluate_rule_once(&rule, "d1", &phone, &ocr, false, t0)
        .await
        .unwrap();
    match eval {
        RuleEvaluation::Matched(m) => {
            assert_eq!(m.source, DetectionSource::UiText);
            assert_eq!(m.bbox, hit.bbox);
        }
        other => panic!("expected match, got {other:?}"),
    }
    assert_eq!(phone.ui_calls.load(Ordering::SeqCst), 1);
    assert_eq!(phone.shot_calls.load(Ordering::SeqCst), 0);
    assert_eq!(ocr.calls.load(Ordering::SeqCst), 0);

    // Cooldown suppresses repeat evaluation
    assert_eq!(
        watcher
            .evaluate_rule_once(&rule, "d1", &phone, &ocr, false, t0 + Duration::from_secs(2))
            .await
            .unwrap(),
        RuleEvaluation::SkippedCooldown
    );

    // Exclude keyword suppresses match
    *phone.ui_hits.lock().unwrap() = vec![
        hit.clone(),
        TextHit {
            text: "Cancel button".into(),
            confidence: 1.0,
            bbox: [0.1, 0.9, 0.2, 0.05],
        },
    ];
    assert_eq!(
        watcher
            .evaluate_rule_once(&rule, "d1", &phone, &ocr, false, t0 + Duration::from_secs(6))
            .await
            .unwrap(),
        RuleEvaluation::NoMatch
    );

    // ocr mode calls ONLY screenshot + OCR (zero read_ui_text)
    let phone_ocr = MockPhone::new(true, vec![hit.clone()]);
    let ocr_only = MockOcr::new(vec![hit.clone()]);
    let mut rule_ocr = rule.clone();
    rule_ocr.id = "r_ocr".into();
    rule_ocr.detection_mode = DetectionMode::Ocr;
    let res = watcher
        .evaluate_rule_once(&rule_ocr, "d1", &phone_ocr, &ocr_only, false, t0)
        .await
        .unwrap();
    assert!(matches!(res, RuleEvaluation::Matched(m) if m.source == DetectionSource::Ocr));
    assert_eq!(phone_ocr.ui_calls.load(Ordering::SeqCst), 0);
    assert_eq!(phone_ocr.shot_calls.load(Ordering::SeqCst), 1);
    assert_eq!(ocr_only.calls.load(Ordering::SeqCst), 1);

    // ui_text_then_ocr falls back to OCR when UI text is empty
    let phone_hybrid = MockPhone::new(true, Vec::new());
    let ocr_hybrid = MockOcr::new(vec![hit]);
    let mut rule_hybrid = rule;
    rule_hybrid.id = "r_hybrid".into();
    rule_hybrid.detection_mode = DetectionMode::UiTextThenOcr;
    let res = watcher
        .evaluate_rule_once(&rule_hybrid, "d1", &phone_hybrid, &ocr_hybrid, false, t0)
        .await
        .unwrap();
    assert!(matches!(res, RuleEvaluation::Matched(m) if m.source == DetectionSource::Ocr));
    assert_eq!(phone_hybrid.ui_calls.load(Ordering::SeqCst), 1);
    assert_eq!(phone_hybrid.shot_calls.load(Ordering::SeqCst), 1);
    assert_eq!(ocr_hybrid.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn parses_android_and_ios_ui_xml_and_adb_helpers() {
    let devs = parse_adb_devices(
        "List of devices attached\n\
         emulator-5554\tdevice product:sdk model:Pixel_8 device:emu\n\
         ABC123\tunauthorized\n",
    );
    assert_eq!(devs.len(), 2);
    assert_eq!(devs[0].name, "Pixel 8");
    assert!(devs[0].connected);
    assert!(!devs[1].connected);

    assert_eq!(
        parse_adb_wm_size("Physical size: 1080x2400\nOverride size: 720x1600\n"),
        Some((720, 1600))
    );
    assert!(parse_dumpsys_screen_on("mWakefulness=Awake\n"));
    assert!(!parse_dumpsys_screen_on("mWakefulness=Dozing\n"));
    assert_eq!(norm_to_pixels(0.5, 0.5, 1081, 2401), (540, 1200));

    let android_xml = r#"<hierarchy>
      <node text="" bounds="[0,0][1000,2000]">
        <node text="Next &amp; Continue" bounds="[100,1600][900,1800]" />
      </node>
    </hierarchy>"#;
    let a_hits = parse_android_uiautomator_xml(android_xml);
    assert_eq!(a_hits.len(), 1);
    assert_eq!(a_hits[0].text, "Next & Continue");
    let (cx, cy) = a_hits[0].center();
    assert!((cx - 0.5).abs() < 0.001);
    assert!((cy - 0.85).abs() < 0.001);

    let ios_xml = r#"<AppiumAUT>
      <XCUIElementTypeButton label="Confirm" visible="true" x="100" y="700" width="200" height="60"/>
      <XCUIElementTypeStaticText label="Hidden" visible="false" x="0" y="0" width="100" height="40"/>
    </AppiumAUT>"#;
    let i_hits = parse_ios_wda_source_xml(ios_xml, 400.0, 800.0);
    assert_eq!(i_hits.len(), 1);
    assert_eq!(i_hits[0].text, "Confirm");
    let (icx, icy) = i_hits[0].center();
    assert!((icx - 0.5).abs() < 0.001);
    assert!((icy - 0.9125).abs() < 0.001);

    let devicectl_json = r#"{
      "result": {
        "devices": [
          {
            "hardwareProperties": { "reality": "simulated", "platform": "iOS", "udid": "SIM-1" },
            "deviceProperties": { "name": "iPhone Sim" },
            "connectionProperties": { "pairingState": "paired" }
          },
          {
            "hardwareProperties": { "reality": "physical", "platform": "iOS", "udid": "00008101-000C701E2220001E" },
            "deviceProperties": { "name": "iPhone 12 Pro", "osVersionNumber": "27.2.1", "developerModeStatus": "enabled" },
            "connectionProperties": { "pairingState": "paired", "tunnelState": "connected", "transportType": "localNetwork" }
          }
        ]
      }
    }"#;
    let cd_devs = parse_devicectl_devices_json(devicectl_json);
    assert_eq!(cd_devs.len(), 1);
    assert_eq!(cd_devs[0].id, "00008101-000C701E2220001E");
    assert!(cd_devs[0].connected);
    assert!(cd_devs[0].capabilities.contains(&"coredevice_screenshot".to_string()));

    // Disconnected localNetwork iOS device must NOT be reported as connected or usb_required_for_touch
    let wireless_disconnected_json = r#"{
      "result": {
        "devices": [
          {
            "hardwareProperties": { "reality": "physical", "platform": "iOS", "udid": "00008140-001148123CC0801C" },
            "deviceProperties": { "name": "KOCA’s iPhone 16", "osVersionNumber": "27.2.1", "developerModeStatus": "enabled" },
            "connectionProperties": {
              "pairingState": "paired",
              "tunnelState": "disconnected",
              "transportType": "localNetwork",
              "potentialHostnames": [
                "KOCAs-iPhone-16.coredevice.local",
                "00008140-001148123CC0801C.coredevice.local"
              ]
            }
          }
        ]
      }
    }"#;
    let wd_entries = imcodes_local_automation::phone::ios::parse_devicectl_entries_json(
        wireless_disconnected_json,
    );
    assert_eq!(wd_entries.len(), 1);
    assert_eq!(
        wd_entries[0].mdns_hostnames,
        vec![
            "KOCAs-iPhone-16.local".to_string(),
            "00008140-001148123CC0801C.local".to_string(),
        ]
    );
    let wd_devs = parse_devicectl_devices_json(wireless_disconnected_json);
    assert_eq!(wd_devs.len(), 1);
    assert!(!wd_devs[0].connected);
    assert_eq!(wd_devs[0].status.as_deref(), Some("wifi_unreachable"));
    assert!(wd_devs[0].capabilities.contains(&"wifi".to_string()));
    assert!(!wd_devs[0].capabilities.contains(&"usb_required_for_touch".to_string()));
    assert!(!wd_devs[0].capabilities.contains(&"coredevice_screenshot".to_string()));
}

struct TestHost {
    phone: Arc<MockPhone>,
    notifications: Arc<Mutex<Vec<NotifySessionEvent>>>,
}

impl ActionHost for TestHost {
    fn lock_pc(&self) -> Result<(), String> {
        Ok(())
    }
    fn unlock_pc(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + '_>> {
        Box::pin(async { Ok(()) })
    }
    fn emit_notify_session(&self, event: NotifySessionEvent) {
        self.notifications.lock().unwrap().push(event);
    }
    fn phone_backend(&self, _platform: PhonePlatform) -> Option<Arc<dyn PhoneBackend>> {
        Some(self.phone.clone())
    }
}

#[cfg(unix)]
fn literal_echo_action(arg: &str) -> (Option<tempfile::TempDir>, AutomationAction) {
    (
        None,
        AutomationAction::RunCommand {
            command: "/bin/echo".into(),
            args: vec![arg.into()],
            timeout_sec: 5,
        },
    )
}

#[cfg(windows)]
fn literal_echo_action(arg: &str) -> (Option<tempfile::TempDir>, AutomationAction) {
    let dir = tempfile::tempdir().expect("create temp dir for literal echo script");
    let script_path = dir.path().join("echo_literal.ps1");
    std::fs::write(&script_path, "param([string]$v)\r\n[Console]::Write($v)\r\n")
        .expect("write powershell literal echo script");
    let ps_abs = std::path::Path::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
    let command = if ps_abs.is_file() {
        ps_abs.to_string_lossy().into_owned()
    } else {
        "powershell.exe".into()
    };
    (
        Some(dir),
        AutomationAction::RunCommand {
            command,
            args: vec![
                "-NoProfile".into(),
                "-NonInteractive".into(),
                "-ExecutionPolicy".into(),
                "Bypass".into(),
                "-File".into(),
                script_path.to_string_lossy().into_owned(),
                arg.into(),
            ],
            timeout_sec: 15,
        },
    )
}

#[tokio::test]
async fn action_executor_handles_tap_matched_argv_command_webhook_and_notify_session() {
    // Spawn local loopback mock HTTP server for webhook
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let captured_body = Arc::new(Mutex::new(String::new()));
    let captured_clone = captured_body.clone();
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = vec![0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            *captured_clone.lock().unwrap() = String::from_utf8_lossy(&buf[..n]).into_owned();
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                .await;
        }
    });

    let phone = Arc::new(MockPhone::new(true, Vec::new()));
    let notifications = Arc::new(Mutex::new(Vec::new()));
    let host = TestHost {
        phone: phone.clone(),
        notifications: notifications.clone(),
    };
    let ctx = ActionContext {
        trigger: "phone_keyword:r1".into(),
        device_name: "Test Phone".into(),
        keyword: "Confirm".into(),
        matched_text: "Confirm Now".into(),
        matched_bbox: Some([0.2, 0.8, 0.4, 0.1]),
    };

    let (_echo_script_guard, echo_action) =
        literal_echo_action("{{keyword}}; $(not_executed)");

    let actions = vec![
        AutomationAction::PhoneGesture {
            device_platform: PhonePlatform::Android,
            device_id: "d1".into(),
            gesture: PhoneGestureKind::TapMatched,
            x: None,
            y: None,
        },
        echo_action,
        AutomationAction::Webhook {
            url: format!("http://127.0.0.1:{}/hook", addr.port()),
            headers: BTreeMap::new(),
            body_template: r#"{"kw":"{{keyword}}"}"#.into(),
            timeout_sec: 5,
        },
        AutomationAction::NotifySession {
            session_name: Some("deck_app_main".into()),
            server_id: Some("srv1".into()),
            message_template: "Triggered on {{deviceName}}: {{matchedText}}".into(),
        },
    ];

    let results = execute_actions(&actions, &ctx, &host).await;
    assert_eq!(results.len(), 4);
    assert!(results.iter().all(|r| r.ok), "results: {results:?}");

    // tap_matched clicked exact bbox center (0.4, 0.85)
    let gestures = phone.gestures.lock().unwrap();
    assert_eq!(gestures.len(), 1);
    assert_eq!(gestures[0].0, PhoneGestureKind::TapMatched);
    let (tx, ty) = gestures[0].1.unwrap();
    assert!((tx - 0.4).abs() < 0.001);
    assert!((ty - 0.85).abs() < 0.001);

    // run_command did NOT pass through sh -c
    assert_eq!(results[1].detail, "Confirm; $(not_executed)");

    // webhook received templated JSON
    let req = captured_body.lock().unwrap().clone();
    assert!(req.contains(r#"{"kw":"Confirm"}"#), "req was: {req}");

    // notify_session emitted rendered event
    let notes = notifications.lock().unwrap();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].message, "Triggered on Test Phone: Confirm Now");
}

#[tokio::test]
async fn edge_unlock_client_performs_csrf_handshake_and_redacts_bearer_token() {
    let secret = "super-secret-bearer-token-12345";
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen_post = Arc::new(Mutex::new(String::new()));
    let seen_post_clone = seen_post.clone();
    tokio::spawn(async move {
        // 1. GET /
        let (mut s1, _) = listener.accept().await.unwrap();
        let mut b1 = vec![0u8; 2048];
        let _ = s1.read(&mut b1).await;
        let html = r#"<html><script>var B={"csrf":"csrf_tok_abc"};</script></html>"#;
        let resp1 = format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\nSet-Cookie: aidesk-local-session=sess_xyz; HttpOnly\r\nContent-Type: text/html\r\nContent-Length: {}\r\n\r\n{}",
            html.len(),
            html
        );
        let _ = s1.write_all(resp1.as_bytes()).await;
        drop(s1);

        // 2. POST /api/action
        let (mut s2, _) = listener.accept().await.unwrap();
        let mut b2 = vec![0u8; 4096];
        let n = s2.read(&mut b2).await.unwrap_or(0);
        *seen_post_clone.lock().unwrap() = String::from_utf8_lossy(&b2[..n]).into_owned();
        let _ = s2
            .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 11\r\n\r\n{\"ok\":true}")
            .await;
    });

    let base_url = format!("http://127.0.0.1:{}", addr.port());
    trigger_edge_proximity_unlock(&base_url, secret)
        .await
        .expect("unlock handshake succeeded");
    let raw_post = seen_post.lock().unwrap().clone();
    let lower = raw_post.to_ascii_lowercase();
    assert!(lower.contains("cookie: aidesk-local-session=sess_xyz"));
    assert!(lower.contains("x-aidesk-csrf: csrf_tok_abc"));
    assert!(raw_post.contains(r#""action":"proximity_unlock""#));
    assert!(raw_post.contains(secret));

    // On error echoing the secret, the secret MUST be redacted
    let fail_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let fail_addr = fail_listener.local_addr().unwrap();
    let secret_clone = secret.to_string();
    tokio::spawn(async move {
        let (mut s1, _) = fail_listener.accept().await.unwrap();
        let mut b1 = vec![0u8; 2048];
        let _ = s1.read(&mut b1).await;
        let html = r#"<script>var B={"csrf":"csrf_tok_2"};</script>"#;
        let resp1 = format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\nSet-Cookie: aidesk-local-session=sess_2\r\nContent-Length: {}\r\n\r\n{}",
            html.len(),
            html
        );
        let _ = s1.write_all(resp1.as_bytes()).await;
        drop(s1);

        let (mut s2, _) = fail_listener.accept().await.unwrap();
        let mut b2 = vec![0u8; 4096];
        let _ = s2.read(&mut b2).await;
        let err_body = format!("denied token {secret_clone}");
        let resp2 = format!(
            "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
            err_body.len(),
            err_body
        );
        let _ = s2.write_all(resp2.as_bytes()).await;
    });
    let err = trigger_edge_proximity_unlock(&format!("http://127.0.0.1:{}", fail_addr.port()), secret)
        .await
        .unwrap_err();
    assert!(!err.contains(secret), "token leaked in error: {err}");
    assert!(err.contains("[REDACTED]"));

    // Non-loopback edge URL rejected
    assert!(trigger_edge_proximity_unlock("http://10.0.0.2:43751", secret)
        .await
        .is_err());

    // HTTP 200 with {"ok": false} must fail and redact bearer token
    let ok_false_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ok_false_addr = ok_false_listener.local_addr().unwrap();
    let secret_clone2 = secret.to_string();
    tokio::spawn(async move {
        let (mut s1, _) = ok_false_listener.accept().await.unwrap();
        let mut b1 = vec![0u8; 2048];
        let _ = s1.read(&mut b1).await;
        let html = r#"<script>var B={"csrf":"csrf_tok_3"};</script>"#;
        let resp1 = format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\nSet-Cookie: aidesk-local-session=sess_3\r\nContent-Length: {}\r\n\r\n{}",
            html.len(),
            html
        );
        let _ = s1.write_all(resp1.as_bytes()).await;
        drop(s1);

        let (mut s2, _) = ok_false_listener.accept().await.unwrap();
        let mut b2 = vec![0u8; 4096];
        let _ = s2.read(&mut b2).await;
        let err_body = format!(r#"{{"ok":false,"error":"bad token {secret_clone2}"}}"#);
        let resp2 = format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            err_body.len(),
            err_body
        );
        let _ = s2.write_all(resp2.as_bytes()).await;
    });
    let err2 = trigger_edge_proximity_unlock(
        &format!("http://127.0.0.1:{}", ok_false_addr.port()),
        secret,
    )
    .await
    .unwrap_err();
    assert!(!err2.contains(secret), "token leaked in ok:false error: {err2}");
    assert!(err2.contains("[REDACTED]"));
}

#[test]
fn phone_refresh_helpers_detect_unmatched_rules_and_interval_elapsed() {
    let disabled = PhoneKeywordRule {
        id: "r0".into(),
        enabled: false,
        keywords: vec!["x".into()],
        ..Default::default()
    };
    let enabled = PhoneKeywordRule {
        id: "r1".into(),
        enabled: true,
        device_platform: Some(PhonePlatform::Android),
        device_id: Some("pixel-1".into()),
        keywords: vec!["ok".into()],
        ..Default::default()
    };
    let connected_pixel = PhoneDeviceInfo {
        platform: PhonePlatform::Android,
        id: "pixel-1".into(),
        name: "Pixel".into(),
        connected: true,
        status: Some("device".into()),
        os_version: None,
        capabilities: vec![],
    };
    let t0 = Instant::now();
    assert!(!has_unmatched_enabled_rule(&[disabled.clone()], &[]));
    assert!(has_unmatched_enabled_rule(&[enabled.clone()], &[]));
    assert!(!has_unmatched_enabled_rule(&[enabled.clone()], &[connected_pixel]));
    assert!(!should_refresh_phones(&[disabled], t0, t0 + Duration::from_secs(60), Duration::from_secs(10)));
    assert!(!should_refresh_phones(&[enabled.clone()], t0, t0 + Duration::from_secs(5), Duration::from_secs(10)));
    assert!(should_refresh_phones(&[enabled], t0, t0 + Duration::from_secs(10), Duration::from_secs(10)));
}
