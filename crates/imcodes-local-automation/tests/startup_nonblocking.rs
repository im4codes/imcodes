use imcodes_local_automation::bluetooth::PairedBluetoothDevice;
use imcodes_local_automation::config::{PhoneGestureKind, PhonePlatform, ScanRegion};
use imcodes_local_automation::ocr::{BoxFuture, OcrEngine, TextHit};
use imcodes_local_automation::phone::android::AndroidBackend;
use imcodes_local_automation::phone::{PhoneBackend, PhoneDeviceInfo};
use imcodes_local_automation::serve::{run_serve_loop, BtDeviceLister, ServeOptions};
use imcodes_local_automation::startup_probe::{
    should_apply_probe_result, should_defer_unmatched_rule, should_evaluate_phone_rules,
    should_spawn_startup_bt_probe, PendingRefresh, PendingRefreshWaiters,
};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Notify;

#[test]
fn startup_probe_bt_spawn_policy() {
    assert!(should_spawn_startup_bt_probe(false));
    assert!(!should_spawn_startup_bt_probe(true));
}

#[test]
fn startup_probe_generation_guard() {
    assert!(should_apply_probe_result(0, 0));
    assert!(!should_apply_probe_result(0, 1));
    assert!(should_apply_probe_result(5, 5));
    assert!(!should_apply_probe_result(5, 6));
    assert!(!should_apply_probe_result(0, u64::MAX));
}

#[test]
fn startup_probe_phone_rule_gating() {
    assert!(!should_evaluate_phone_rules(false));
    assert!(should_evaluate_phone_rules(true));
}

#[test]
fn pending_refresh_orders_bt_before_phone_both_arrivals() {
    let mut bt_first = PendingRefresh::new(Some("r1".into()));
    assert_eq!(bt_first.on_bt_done(), (true, false));
    assert!(!bt_first.is_complete());
    assert!(bt_first.on_phone_done());
    assert!(bt_first.is_complete());

    let mut phone_first = PendingRefresh::new(Some("r2".into()));
    assert!(!phone_first.on_phone_done());
    assert!(!phone_first.is_complete());
    assert_eq!(phone_first.on_bt_done(), (true, true));
    assert!(phone_first.is_complete());
}

#[test]
fn pending_refresh_waiters_coalescing_bt_toggle_and_invalidation() {
    // Coalescing two concurrent refreshes where phone finishes first.
    let mut waiters = PendingRefreshWaiters::default();
    waiters.push(Some("r1".into()));
    waiters.push(Some("r2".into()));
    assert!(waiters.needs_bt() && waiters.needs_phone());
    assert!(waiters.on_phone_done().is_empty());
    let (bt_ids, phone_ids) = waiters.on_bt_done();
    assert_eq!(bt_ids, vec![Some("r1".into()), Some("r2".into())]);
    assert_eq!(phone_ids, vec![Some("r1".into()), Some("r2".into())]);
    assert!(waiters.is_empty());

    // Waiter r1 already emitted BT; r2 arrives while phone is still pending.
    waiters.push(Some("r1".into()));
    let (bt_ids, phone_ids) = waiters.on_bt_done();
    assert_eq!(bt_ids, vec![Some("r1".into())]);
    assert!(phone_ids.is_empty());
    waiters.push(Some("r2".into()));
    assert_eq!(waiters.on_phone_done(), vec![Some("r1".into())]);
    assert!(waiters.needs_bt());
    let (bt_ids, phone_ids) = waiters.on_bt_done();
    assert_eq!(bt_ids, vec![Some("r2".into())]);
    assert_eq!(phone_ids, vec![Some("r2".into())]);
    assert!(waiters.is_empty());

    // Phone probe invalidated before BT emits (e.g. pairing replaced phone probe).
    waiters.push(Some("r3".into()));
    assert!(waiters.on_phone_done().is_empty());
    waiters.invalidate_phone_ready();
    let (bt_ids, phone_ids) = waiters.on_bt_done();
    assert_eq!(bt_ids, vec![Some("r3".into())]);
    assert!(phone_ids.is_empty());
    assert_eq!(waiters.on_phone_done(), vec![Some("r3".into())]);
    assert!(waiters.is_empty());
}

#[test]
fn defer_unmatched_rule_policy() {
    assert!(should_defer_unmatched_rule(false, false));
    assert!(should_defer_unmatched_rule(false, true));
    assert!(should_defer_unmatched_rule(true, true));
    assert!(!should_defer_unmatched_rule(true, false));
}

struct NoopIosBackend;

impl PhoneBackend for NoopIosBackend {
    fn platform(&self) -> PhonePlatform {
        PhonePlatform::Ios
    }
    fn list_devices<'a>(&'a self) -> BoxFuture<'a, Result<Vec<PhoneDeviceInfo>, String>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn is_screen_on<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async { Err("noop".into()) })
    }
    fn read_ui_text<'a>(
        &'a self,
        _: &'a str,
        _: &'a ScanRegion,
    ) -> BoxFuture<'a, Result<Vec<TextHit>, String>> {
        Box::pin(async { Err("noop".into()) })
    }
    fn capture_screenshot<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<Vec<u8>, String>> {
        Box::pin(async { Err("noop".into()) })
    }
    fn perform_gesture<'a>(
        &'a self,
        _: &'a str,
        _: PhoneGestureKind,
        _: Option<(f32, f32)>,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Err("noop".into()) })
    }
    fn lock_device<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Err("noop".into()) })
    }
}

struct StaticPhoneBackend {
    platform: PhonePlatform,
    devices: Vec<PhoneDeviceInfo>,
    started: Option<Arc<Notify>>,
    gate: Option<Arc<Notify>>,
    calls: Arc<AtomicUsize>,
}

impl PhoneBackend for StaticPhoneBackend {
    fn platform(&self) -> PhonePlatform {
        self.platform
    }
    fn list_devices<'a>(&'a self) -> BoxFuture<'a, Result<Vec<PhoneDeviceInfo>, String>> {
        let devices = self.devices.clone();
        let started = self.started.clone();
        let gate = self.gate.clone();
        let calls = Arc::clone(&self.calls);
        Box::pin(async move {
            calls.fetch_add(1, Ordering::SeqCst);
            if let Some(s) = started {
                s.notify_waiters();
            }
            if let Some(g) = gate {
                g.notified().await;
            }
            Ok(devices)
        })
    }
    fn is_screen_on<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async { Ok(true) })
    }
    fn read_ui_text<'a>(
        &'a self,
        _: &'a str,
        _: &'a ScanRegion,
    ) -> BoxFuture<'a, Result<Vec<TextHit>, String>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn capture_screenshot<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<Vec<u8>, String>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn perform_gesture<'a>(
        &'a self,
        _: &'a str,
        _: PhoneGestureKind,
        _: Option<(f32, f32)>,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
    fn lock_device<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
}

struct NoopOcr;

impl OcrEngine for NoopOcr {
    fn recognize<'a>(
        &'a self,
        _: &'a [u8],
        _: &'a ScanRegion,
    ) -> BoxFuture<'a, Result<Vec<TextHit>, String>> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

fn empty_bt_lister() -> BtDeviceLister {
    Arc::new(|| Box::pin(async { Ok(Vec::<PairedBluetoothDevice>::new()) }))
}

fn make_serve_opts(
    tmp: &Path,
    cfg_json: &str,
    android: Arc<dyn PhoneBackend>,
    bt_lister: BtDeviceLister,
) -> ServeOptions {
    let cfg_path = tmp.join("local-automation.json");
    std::fs::write(&cfg_path, cfg_json).expect("write cfg");
    let data_dir = tmp.join("data");
    std::fs::create_dir_all(&data_dir).expect("mkdir data");
    ServeOptions {
        cfg_path,
        data_dir,
        ocr_bin: None,
        edge_panel_url: "http://127.0.0.1:1".into(),
        unlock_token: None,
        unlock_proof_secret: None,
        android_backend_override: Some(android),
        ios_backend_override: Some(Arc::new(NoopIosBackend)),
        bt_lister_override: Some(bt_lister),
        ocr_override: Some(Arc::new(NoopOcr)),
        phone_refresh_interval: None,
    }
}

fn spawn_in_process_serve(
    opts: ServeOptions,
) -> (
    tokio::io::WriteHalf<tokio::io::DuplexStream>,
    tokio::io::Lines<BufReader<tokio::io::ReadHalf<tokio::io::DuplexStream>>>,
    tokio::task::JoinHandle<Result<(), String>>,
) {
    let (client_in, server_in) = tokio::io::duplex(64 * 1024);
    let (server_out, client_out) = tokio::io::duplex(64 * 1024);
    let (_, client_writer) = tokio::io::split(client_in);
    let (client_reader, _) = tokio::io::split(client_out);
    let task = tokio::spawn(run_serve_loop(opts, server_in, server_out));
    (
        client_writer,
        BufReader::new(client_reader).lines(),
        task,
    )
}

async fn send_json(
    writer: &mut tokio::io::WriteHalf<tokio::io::DuplexStream>,
    line: &str,
) {
    writer.write_all(line.as_bytes()).await.expect("write rpc");
    writer.write_all(b"\n").await.expect("write nl");
    writer.flush().await.expect("flush rpc");
}

#[cfg(unix)]
mod unix_serve_tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn write_executable(path: &Path, content: &str) {
        std::fs::write(path, content).expect("write stub script");
        let mut perms = std::fs::metadata(path).expect("metadata").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(path, perms).expect("chmod +x");
    }

    fn process_is_alive(pid: i32) -> bool {
        let out = std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        matches!(out, Ok(s) if s.success())
    }

    #[tokio::test]
    async fn slow_adb_emits_snapshot_and_shuts_down_killing_child() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let pid_file = tmp.path().join("adb.pid");
        let stub_adb = tmp.path().join("adb");
        write_executable(
            &stub_adb,
            &format!(
                "#!/bin/sh\necho $$ > \"{}\"\nexec sleep 15\n",
                pid_file.display()
            ),
        );

        let android: Arc<dyn PhoneBackend> =
            Arc::new(AndroidBackend::new(stub_adb.to_string_lossy().into_owned()));
        let opts = make_serve_opts(
            tmp.path(),
            r#"{"version":1,"bluetooth":{"enabled":false}}"#,
            android,
            empty_bt_lister(),
        );
        let t0 = Instant::now();
        let (mut writer, mut lines, serve_task) = spawn_in_process_serve(opts);

        let snapshot = tokio::time::timeout(Duration::from_secs(2), async {
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                    if v.get("event").and_then(|x| x.as_str()) == Some("state_snapshot") {
                        return Some(v);
                    }
                }
            }
            None
        })
        .await
        .expect("initial state_snapshot timed out")
        .expect("expected state_snapshot");
        assert!(t0.elapsed() < Duration::from_secs(2));
        assert_eq!(
            snapshot.get("phoneDevices").and_then(|x| x.as_array()).map(|a| a.len()),
            Some(0)
        );

        let pid_deadline = Instant::now() + Duration::from_secs(2);
        let adb_pid: i32 = loop {
            if let Ok(raw) = std::fs::read_to_string(&pid_file) {
                if let Ok(pid) = raw.trim().parse::<i32>() {
                    break pid;
                }
            }
            assert!(Instant::now() < pid_deadline, "stub adb did not start");
            tokio::time::sleep(Duration::from_millis(10)).await;
        };

        let shutdown_start = Instant::now();
        send_json(&mut writer, r#"{"cmd":"get_state","id":"gs-1"}"#).await;
        send_json(&mut writer, r#"{"cmd":"shutdown","id":"sh-slow-adb"}"#).await;

        let (saw_gs, saw_ack) = tokio::time::timeout(Duration::from_secs(2), async {
            let mut gs = false;
            let mut ack = false;
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                    if v.get("event").and_then(|x| x.as_str()) == Some("state_snapshot")
                        && v.get("id").and_then(|x| x.as_str()) == Some("gs-1")
                    {
                        gs = true;
                    }
                    if v.get("event").and_then(|x| x.as_str()) == Some("ack")
                        && v.get("id").and_then(|x| x.as_str()) == Some("sh-slow-adb")
                        && v.get("ok").and_then(|x| x.as_bool()) == Some(true)
                    {
                        ack = true;
                    }
                    if gs && ack {
                        return (true, true);
                    }
                }
            }
            (gs, ack)
        })
        .await
        .expect("get_state / shutdown ack timed out");
        assert!(saw_gs && saw_ack);

        let res = tokio::time::timeout(Duration::from_secs(2), serve_task)
            .await
            .expect("serve loop hung on shutdown")
            .expect("serve join");
        assert!(res.is_ok(), "serve returned {res:?}");
        assert!(shutdown_start.elapsed() < Duration::from_secs(2));
        drop(writer);

        let kill_deadline = Instant::now() + Duration::from_millis(1000);
        while process_is_alive(adb_pid) {
            if Instant::now() >= kill_deadline {
                let _ = std::process::Command::new("kill")
                    .args(["-9", &adb_pid.to_string()])
                    .status();
                panic!("stub adb pid {adb_pid} leaked after shutdown");
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[tokio::test]
    async fn delayed_phone_discovery_no_false_offline_and_runs_rule_immediately() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let started_file = tmp.path().join("adb.started");
        let release_file = tmp.path().join("adb.release");
        let stub_adb = tmp.path().join("adb");
        write_executable(
            &stub_adb,
            &format!(
                "#!/bin/sh\nif [ \"$1\" = \"devices\" ]; then\n  echo started > \"{}\"\n  while [ ! -f \"{}\" ]; do sleep 0.02; done\n  printf 'List of devices attached\\nemulator-5554\\tdevice model:Pixel_Test\\n'\n  exit 0\nfi\nexit 1\n",
                started_file.display(),
                release_file.display(),
            ),
        );

        let android: Arc<dyn PhoneBackend> =
            Arc::new(AndroidBackend::new(stub_adb.to_string_lossy().into_owned()));
        let cfg = r#"{
            "version": 1,
            "bluetooth": { "enabled": false },
            "phoneKeywordRules": [{
                "id": "rule-1",
                "name": "test",
                "enabled": true,
                "devicePlatform": "android",
                "deviceId": "emulator-5554",
                "keywords": ["hello"],
                "detectionMode": "ocr",
                "checkIntervalSec": 30,
                "actions": []
            }]
        }"#;
        let opts = make_serve_opts(tmp.path(), cfg, android, empty_bt_lister());
        let (mut writer, mut lines, serve_task) = spawn_in_process_serve(opts);

        // Wait for initial snapshot and stub adb startup.
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut saw_snapshot = false;
        while !saw_snapshot {
            let line = tokio::time::timeout(Duration::from_secs(2), lines.next_line())
                .await
                .expect("snapshot timeout")
                .expect("read ok")
                .expect("line");
            let v: serde_json::Value = serde_json::from_str(&line).expect("json");
            if v.get("event").and_then(|x| x.as_str()) == Some("state_snapshot") {
                saw_snapshot = true;
            }
            assert!(Instant::now() < deadline);
        }
        while !started_file.exists() {
            assert!(Instant::now() < deadline, "adb did not start");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // Wait past >1 tick (350ms) while adb is still running, then release adb.
        tokio::time::sleep(Duration::from_millis(350)).await;
        std::fs::write(&release_file, "go").expect("release adb");

        let mut saw_phone = false;
        let mut saw_scan_after_phone = false;
        let mut false_offline = false;
        tokio::time::timeout(Duration::from_secs(3), async {
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                    match v.get("event").and_then(|x| x.as_str()) {
                        Some("phone_devices") => {
                            if v.get("devices")
                                .and_then(|x| x.as_array())
                                .map(|a| a.iter().any(|d| d.get("id").and_then(|x| x.as_str()) == Some("emulator-5554")))
                                .unwrap_or(false)
                            {
                                saw_phone = true;
                            }
                        }
                        Some("rule_status") => {
                            let status = v.get("status").unwrap_or(&v);
                            if status.get("lastError").and_then(|x| x.as_str()) == Some("device_not_connected") {
                                false_offline = true;
                            }
                            if saw_phone && status.get("lastScanAtMs").and_then(|x| x.as_u64()).is_some() {
                                saw_scan_after_phone = true;
                                break;
                            }
                        }
                        _ => {}
                    }
                }
            }
        })
        .await
        .expect("timed out waiting for immediate rule scan after delayed phone discovery");
        assert!(!false_offline, "must not emit false device_not_connected before startup discovery completes");
        assert!(saw_phone && saw_scan_after_phone, "saw_phone={saw_phone}, saw_scan_after_phone={saw_scan_after_phone}");

        send_json(&mut writer, r#"{"cmd":"shutdown","id":"sh-rule"}"#).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), serve_task)
            .await
            .expect("shutdown timeout")
            .expect("join")
            .expect("serve ok");
    }

    #[tokio::test]
    async fn upsert_rule_and_update_config_after_startup_defer_unmatched_rule() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let phase2_flag = tmp.path().join("phase2.flag");
        let phase2_started = tmp.path().join("phase2.started");
        let phase2_release = tmp.path().join("phase2.release");
        let stub_adb = tmp.path().join("adb");
        write_executable(
            &stub_adb,
            &format!(
                "#!/bin/sh\nif [ \"$1\" = \"devices\" ]; then\n  if [ -f \"{}\" ]; then\n    echo started > \"{}\"\n    while [ ! -f \"{}\" ]; do sleep 0.02; done\n    printf 'List of devices attached\\nemulator-1111\\tdevice model:Existing\\nemulator-5554\\tdevice model:NewPhone\\n'\n  else\n    printf 'List of devices attached\\nemulator-1111\\tdevice model:Existing\\n'\n  fi\n  exit 0\nfi\nexit 1\n",
                phase2_flag.display(),
                phase2_started.display(),
                phase2_release.display(),
            ),
        );

        let android: Arc<dyn PhoneBackend> =
            Arc::new(AndroidBackend::new(stub_adb.to_string_lossy().into_owned()));
        let cfg = r#"{
            "version": 1,
            "bluetooth": { "enabled": false },
            "phoneKeywordRules": [{
                "id": "rule-existing",
                "name": "existing",
                "enabled": true,
                "devicePlatform": "android",
                "deviceId": "emulator-1111",
                "keywords": ["ping"],
                "detectionMode": "ocr",
                "checkIntervalSec": 1,
                "actions": []
            }]
        }"#;
        let opts = make_serve_opts(tmp.path(), cfg, android, empty_bt_lister());
        let (mut writer, mut lines, serve_task) = spawn_in_process_serve(opts);

        // Wait until initial startup discovery completes with emulator-1111.
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                    if v.get("event").and_then(|x| x.as_str()) == Some("phone_devices")
                        && v.get("devices")
                            .and_then(|x| x.as_array())
                            .map(|a| a.iter().any(|d| d.get("id").and_then(|x| x.as_str()) == Some("emulator-1111")))
                            .unwrap_or(false)
                    {
                        return;
                    }
                }
            }
            panic!("closed before startup phone_devices");
        })
        .await
        .expect("startup phone_devices timeout");

        // Switch adb stub into slow phase2 returning both devices, then add two rules
        // targeting emulator-5554 via upsert_rule and update_config.
        std::fs::write(&phase2_flag, "1").expect("set phase2");
        send_json(
            &mut writer,
            r#"{"cmd":"upsert_rule","id":"up-1","rule":{"id":"rule-new-upsert","name":"new-upsert","enabled":true,"devicePlatform":"android","deviceId":"emulator-5554","keywords":["hi"],"detectionMode":"ocr","checkIntervalSec":30,"actions":[]}}"#,
        )
        .await;

        let deadline = Instant::now() + Duration::from_secs(2);
        while !phase2_started.exists() {
            assert!(Instant::now() < deadline, "phase2 adb refresh did not start");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        send_json(
            &mut writer,
            r#"{"cmd":"update_config","id":"uc-1","config":{"version":1,"bluetooth":{"enabled":false},"phoneKeywordRules":[{"id":"rule-existing","name":"existing","enabled":true,"devicePlatform":"android","deviceId":"emulator-1111","keywords":["ping"],"detectionMode":"ocr","checkIntervalSec":1,"actions":[]},{"id":"rule-new-upsert","name":"new-upsert","enabled":true,"devicePlatform":"android","deviceId":"emulator-5554","keywords":["hi"],"detectionMode":"ocr","checkIntervalSec":30,"actions":[]},{"id":"rule-new-cfg","name":"new-cfg","enabled":true,"devicePlatform":"android","deviceId":"emulator-5554","keywords":["yo"],"detectionMode":"ocr","checkIntervalSec":30,"actions":[]}]}}"#,
        )
        .await;

        // Wait past >1 tick (400ms) while phase2 is still blocked, checking no false offline occurs
        // and that the already-connected rule-existing keeps scanning without waiting for phase2.
        let mut false_offline = false;
        let mut saw_existing_scan = false;
        let mut saw_up_ack = false;
        let mut saw_uc_ack = false;
        let wait_until = Instant::now() + Duration::from_millis(400);
        while Instant::now() < wait_until {
            let rem = wait_until.saturating_duration_since(Instant::now());
            match tokio::time::timeout(rem, lines.next_line()).await {
                Ok(Ok(Some(line))) => {
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                        match v.get("event").and_then(|x| x.as_str()) {
                            Some("ack") => {
                                if v.get("id").and_then(|x| x.as_str()) == Some("up-1") {
                                    assert_eq!(v.get("ok").and_then(|x| x.as_bool()), Some(true));
                                    saw_up_ack = true;
                                }
                                if v.get("id").and_then(|x| x.as_str()) == Some("uc-1") {
                                    assert_eq!(v.get("ok").and_then(|x| x.as_bool()), Some(true));
                                    saw_uc_ack = true;
                                }
                            }
                            Some("rule_status") => {
                                let status = v.get("status").unwrap_or(&v);
                                let rid = status.get("ruleId").and_then(|x| x.as_str()).unwrap_or("");
                                if status.get("lastError").and_then(|x| x.as_str()) == Some("device_not_connected") {
                                    false_offline = true;
                                }
                                if rid == "rule-existing" && status.get("lastScanAtMs").and_then(|x| x.as_u64()).is_some() {
                                    saw_existing_scan = true;
                                }
                            }
                            _ => {}
                        }
                    }
                }
                _ => break,
            }
        }
        assert!(saw_up_ack && saw_uc_ack, "acks missing: up={saw_up_ack} uc={saw_uc_ack}");
        assert!(!false_offline, "emitted false device_not_connected while phase2 refresh in flight");
        assert!(saw_existing_scan, "existing connected rule should keep scanning during unrelated phone refresh");

        // Release phase2 and verify both newly added rules immediately scan with zero false offline.
        std::fs::write(&phase2_release, "go").expect("release phase2");
        let mut saw_5554 = false;
        let mut upsert_scanned = false;
        let mut cfg_scanned = false;
        tokio::time::timeout(Duration::from_secs(3), async {
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                    match v.get("event").and_then(|x| x.as_str()) {
                        Some("phone_devices") => {
                            if v.get("devices")
                                .and_then(|x| x.as_array())
                                .map(|a| a.iter().any(|d| d.get("id").and_then(|x| x.as_str()) == Some("emulator-5554")))
                                .unwrap_or(false)
                            {
                                saw_5554 = true;
                            }
                        }
                        Some("rule_status") => {
                            let status = v.get("status").unwrap_or(&v);
                            let rid = status.get("ruleId").and_then(|x| x.as_str()).unwrap_or("");
                            if status.get("lastError").and_then(|x| x.as_str()) == Some("device_not_connected") {
                                false_offline = true;
                            }
                            if saw_5554 && status.get("lastScanAtMs").and_then(|x| x.as_u64()).is_some() {
                                if rid == "rule-new-upsert" {
                                    upsert_scanned = true;
                                } else if rid == "rule-new-cfg" {
                                    cfg_scanned = true;
                                }
                                if upsert_scanned && cfg_scanned {
                                    return;
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        })
        .await
        .expect("timed out waiting for immediate scans on both newly added rules");
        assert!(!false_offline, "must never emit false device_not_connected");
        assert!(saw_5554 && upsert_scanned && cfg_scanned);

        send_json(&mut writer, r#"{"cmd":"shutdown","id":"sh-defer"}"#).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), serve_task)
            .await
            .expect("shutdown timeout")
            .expect("join")
            .expect("serve ok");
    }
}

#[tokio::test]
async fn slow_bt_first_tick_does_not_block_get_state_or_shutdown_and_is_single_flight() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let bt_calls = Arc::new(AtomicUsize::new(0));
    let bt_started = Arc::new(Notify::new());
    let bt_calls_c = Arc::clone(&bt_calls);
    let bt_started_c = Arc::clone(&bt_started);
    let bt_lister: BtDeviceLister = Arc::new(move || {
        let calls = Arc::clone(&bt_calls_c);
        let started = Arc::clone(&bt_started_c);
        Box::pin(async move {
            calls.fetch_add(1, Ordering::SeqCst);
            started.notify_waiters();
            // Block until aborted on shutdown.
            std::future::pending::<()>().await;
            Ok(Vec::new())
        })
    });
    let android: Arc<dyn PhoneBackend> = Arc::new(StaticPhoneBackend {
        platform: PhonePlatform::Android,
        devices: Vec::new(),
        started: None,
        gate: None,
        calls: Arc::new(AtomicUsize::new(0)),
    });
    let opts = make_serve_opts(
        tmp.path(),
        r#"{"version":1,"bluetooth":{"enabled":true,"pollIntervalMs":100}}"#,
        android,
        bt_lister,
    );
    let (mut writer, mut lines, serve_task) = spawn_in_process_serve(opts);

    // Wait for initial snapshot and first-tick BT probe start.
    tokio::time::timeout(Duration::from_secs(2), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if v.get("event").and_then(|x| x.as_str()) == Some("state_snapshot") {
                    break;
                }
            }
        }
    })
    .await
    .expect("snapshot timeout");
    tokio::time::timeout(Duration::from_secs(2), bt_started.notified())
        .await
        .expect("expected first-tick BT probe to start");

    // Wait past another tick interval to assert single-flight (no duplicate BT probes).
    tokio::time::sleep(Duration::from_millis(350)).await;
    assert_eq!(bt_calls.load(Ordering::SeqCst), 1, "expected single-flight BT probe");

    send_json(&mut writer, r#"{"cmd":"get_state","id":"gs-bt"}"#).await;
    send_json(&mut writer, r#"{"cmd":"shutdown","id":"sh-bt"}"#).await;
    let (saw_gs, saw_ack) = tokio::time::timeout(Duration::from_secs(2), async {
        let mut gs = false;
        let mut ack = false;
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if v.get("event").and_then(|x| x.as_str()) == Some("state_snapshot")
                    && v.get("id").and_then(|x| x.as_str()) == Some("gs-bt")
                {
                    gs = true;
                }
                if v.get("event").and_then(|x| x.as_str()) == Some("ack")
                    && v.get("id").and_then(|x| x.as_str()) == Some("sh-bt")
                    && v.get("ok").and_then(|x| x.as_bool()) == Some(true)
                {
                    ack = true;
                }
                if gs && ack {
                    return (true, true);
                }
            }
        }
        (gs, ack)
    })
    .await
    .expect("get_state / shutdown blocked by slow BT probe");
    assert!(saw_gs && saw_ack);

    let res = tokio::time::timeout(Duration::from_secs(2), serve_task)
        .await
        .expect("serve hung shutting down with blocked BT probe")
        .expect("join");
    assert!(res.is_ok());
}

#[tokio::test]
async fn slow_refresh_devices_does_not_block_and_orders_bt_before_phone() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let bt_gate = Arc::new(Notify::new());
    let bt_calls = Arc::new(AtomicUsize::new(0));
    let bt_refresh_started = Arc::new(Notify::new());
    let bt_gate_c = Arc::clone(&bt_gate);
    let bt_calls_c = Arc::clone(&bt_calls);
    let bt_started_c = Arc::clone(&bt_refresh_started);
    let bt_lister: BtDeviceLister = Arc::new(move || {
        let calls = Arc::clone(&bt_calls_c);
        let gate = Arc::clone(&bt_gate_c);
        let started = Arc::clone(&bt_started_c);
        Box::pin(async move {
            let n = calls.fetch_add(1, Ordering::SeqCst);
            if n >= 1 {
                started.notify_waiters();
                gate.notified().await;
            }
            Ok(Vec::new())
        })
    });
    let phone_calls = Arc::new(AtomicUsize::new(0));
    let android: Arc<dyn PhoneBackend> = Arc::new(StaticPhoneBackend {
        platform: PhonePlatform::Android,
        devices: vec![PhoneDeviceInfo {
            id: "emulator-5554".into(),
            name: "Pixel".into(),
            platform: PhonePlatform::Android,
            connected: true,
            status: Some("ready".into()),
            capabilities: Vec::new(),
            os_version: None,
        }],
        started: None,
        gate: None,
        calls: Arc::clone(&phone_calls),
    });
    let opts = make_serve_opts(
        tmp.path(),
        r#"{"version":1,"bluetooth":{"enabled":false}}"#,
        android,
        bt_lister,
    );
    let (mut writer, mut lines, serve_task) = spawn_in_process_serve(opts);

    // Wait for initial snapshot and startup probes to finish.
    tokio::time::timeout(Duration::from_secs(2), async {
        let mut saw_phone = false;
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if v.get("event").and_then(|x| x.as_str()) == Some("phone_devices") {
                    saw_phone = true;
                    break;
                }
            }
        }
        assert!(saw_phone);
    })
    .await
    .expect("startup phone_devices timeout");

    // Manual refresh: phone finishes immediately, BT stays blocked until we release it.
    send_json(&mut writer, r#"{"cmd":"refresh_devices","id":"ref-ord"}"#).await;
    tokio::time::timeout(Duration::from_secs(2), bt_refresh_started.notified())
        .await
        .expect("refresh BT probe did not start");

    // get_state MUST respond immediately even while refresh_devices BT probe is blocked!
    send_json(&mut writer, r#"{"cmd":"get_state","id":"gs-during-ref"}"#).await;
    tokio::time::timeout(Duration::from_secs(1), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if v.get("event").and_then(|x| x.as_str()) == Some("state_snapshot")
                    && v.get("id").and_then(|x| x.as_str()) == Some("gs-during-ref")
                {
                    return;
                }
            }
        }
        panic!("closed before get_state");
    })
    .await
    .expect("get_state blocked by slow refresh_devices");

    // Release BT and assert exact BluetoothDevices -> PhoneDevices order with id="ref-ord".
    bt_gate.notify_waiters();
    let order = tokio::time::timeout(Duration::from_secs(2), async {
        let mut events = Vec::new();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                let ev = v.get("event").and_then(|x| x.as_str()).unwrap_or("");
                let id = v.get("id").and_then(|x| x.as_str()).unwrap_or("");
                if id == "ref-ord" && (ev == "bluetooth_devices" || ev == "phone_devices") {
                    events.push(ev.to_string());
                    if events.len() == 2 {
                        return events;
                    }
                }
            }
        }
        events
    })
    .await
    .expect("refresh events timeout");
    assert_eq!(order, vec!["bluetooth_devices", "phone_devices"]);

    send_json(&mut writer, r#"{"cmd":"shutdown","id":"sh-ref"}"#).await;
    let _ = tokio::time::timeout(Duration::from_secs(2), serve_task)
        .await
        .expect("shutdown timeout")
        .expect("join")
        .expect("serve ok");
}

#[tokio::test]
async fn empty_phone_discovery_reports_device_not_connected() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let android: Arc<dyn PhoneBackend> = Arc::new(StaticPhoneBackend {
        platform: PhonePlatform::Android,
        devices: Vec::new(),
        started: None,
        gate: None,
        calls: Arc::new(AtomicUsize::new(0)),
    });
    let cfg = r#"{
        "version": 1,
        "bluetooth": { "enabled": false },
        "phoneKeywordRules": [{
            "id": "rule-missing",
            "name": "test",
            "enabled": true,
            "devicePlatform": "android",
            "deviceId": "emulator-9999",
            "keywords": ["hello"],
            "detectionMode": "ocr",
            "checkIntervalSec": 30,
            "actions": []
        }]
    }"#;
    let opts = make_serve_opts(tmp.path(), cfg, android, empty_bt_lister());
    let (mut writer, mut lines, serve_task) = spawn_in_process_serve(opts);

    let saw_err = tokio::time::timeout(Duration::from_secs(3), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if v.get("event").and_then(|x| x.as_str()) == Some("rule_status") {
                    let status = v.get("status").unwrap_or(&v);
                    if status.get("ruleId").and_then(|x| x.as_str()) == Some("rule-missing")
                        && status.get("lastError").and_then(|x| x.as_str())
                            == Some("device_not_connected")
                    {
                        return true;
                    }
                }
            }
        }
        false
    })
    .await
    .expect("timed out waiting for genuine device_not_connected");
    assert!(saw_err);

    send_json(&mut writer, r#"{"cmd":"shutdown","id":"sh-empty"}"#).await;
    let _ = tokio::time::timeout(Duration::from_secs(2), serve_task)
        .await
        .expect("shutdown timeout")
        .expect("join")
        .expect("serve ok");
}

#[tokio::test]
async fn concurrent_refresh_devices_and_bt_toggle_reply_all_ids_in_order() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let bt_gate = Arc::new(Notify::new());
    let bt_calls = Arc::new(AtomicUsize::new(0));
    let bt_refresh_started = Arc::new(Notify::new());
    let bt_gate_on = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let bt_gate_c = Arc::clone(&bt_gate);
    let bt_calls_c = Arc::clone(&bt_calls);
    let bt_started_c = Arc::clone(&bt_refresh_started);
    let bt_gate_on_c = Arc::clone(&bt_gate_on);
    let bt_lister: BtDeviceLister = Arc::new(move || {
        let calls = Arc::clone(&bt_calls_c);
        let gate = Arc::clone(&bt_gate_c);
        let started = Arc::clone(&bt_started_c);
        let gate_on = Arc::clone(&bt_gate_on_c);
        Box::pin(async move {
            let n = calls.fetch_add(1, Ordering::SeqCst);
            if n >= 1 && gate_on.load(Ordering::SeqCst) {
                started.notify_waiters();
                gate.notified().await;
            }
            Ok(Vec::new())
        })
    });
    let phone_gate = Arc::new(Notify::new());
    let phone_gate_on = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let phone_started = Arc::new(Notify::new());
    let phone_calls = Arc::new(AtomicUsize::new(0));
    let phone_gate_c = Arc::clone(&phone_gate);
    let phone_gate_on_c = Arc::clone(&phone_gate_on);
    let phone_started_c = Arc::clone(&phone_started);
    struct GatedPhoneBackend {
        devices: Vec<PhoneDeviceInfo>,
        gate: Arc<Notify>,
        gate_on: Arc<std::sync::atomic::AtomicBool>,
        started: Arc<Notify>,
        calls: Arc<AtomicUsize>,
    }
    impl PhoneBackend for GatedPhoneBackend {
        fn platform(&self) -> PhonePlatform {
            PhonePlatform::Android
        }
        fn list_devices<'a>(&'a self) -> BoxFuture<'a, Result<Vec<PhoneDeviceInfo>, String>> {
            let devices = self.devices.clone();
            let gate = Arc::clone(&self.gate);
            let gate_on = Arc::clone(&self.gate_on);
            let started = Arc::clone(&self.started);
            let calls = Arc::clone(&self.calls);
            Box::pin(async move {
                calls.fetch_add(1, Ordering::SeqCst);
                if gate_on.load(Ordering::SeqCst) {
                    started.notify_waiters();
                    gate.notified().await;
                }
                Ok(devices)
            })
        }
        fn is_screen_on<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<bool, String>> {
            Box::pin(async { Ok(true) })
        }
        fn read_ui_text<'a>(&'a self, _: &'a str, _: &'a ScanRegion) -> BoxFuture<'a, Result<Vec<TextHit>, String>> {
            Box::pin(async { Ok(Vec::new()) })
        }
        fn capture_screenshot<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<Vec<u8>, String>> {
            Box::pin(async { Ok(Vec::new()) })
        }
        fn perform_gesture<'a>(&'a self, _: &'a str, _: PhoneGestureKind, _: Option<(f32, f32)>) -> BoxFuture<'a, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn lock_device<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
    }
    let android: Arc<dyn PhoneBackend> = Arc::new(GatedPhoneBackend {
        devices: vec![PhoneDeviceInfo {
            id: "emulator-5554".into(),
            name: "Pixel".into(),
            platform: PhonePlatform::Android,
            connected: true,
            status: Some("ready".into()),
            capabilities: Vec::new(),
            os_version: None,
        }],
        gate: phone_gate_c,
        gate_on: phone_gate_on_c,
        started: phone_started_c,
        calls: Arc::clone(&phone_calls),
    });
    let opts = make_serve_opts(
        tmp.path(),
        r#"{"version":1,"bluetooth":{"enabled":false}}"#,
        android,
        bt_lister,
    );
    let (mut writer, mut lines, serve_task) = spawn_in_process_serve(opts);

    // Wait for initial startup phone_devices (emulator-5554 differs from initial empty list).
    tokio::time::timeout(Duration::from_secs(2), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if v.get("event").and_then(|x| x.as_str()) == Some("phone_devices") {
                    return;
                }
            }
        }
        panic!("closed before startup phone_devices");
    })
    .await
    .expect("startup timeout");
    let wait_bt0 = Instant::now() + Duration::from_secs(2);
    while bt_calls.load(Ordering::SeqCst) < 1 {
        assert!(Instant::now() < wait_bt0, "startup BT probe did not run");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    // Case 1: Concurrent refreshes r1 and r2 while phone finishes first and BT stays blocked.
    send_json(&mut writer, r#"{"cmd":"refresh_devices","id":"r1"}"#).await;
    tokio::time::timeout(Duration::from_secs(2), bt_refresh_started.notified())
        .await
        .expect("r1 BT probe did not start");
    send_json(&mut writer, r#"{"cmd":"refresh_devices","id":"r2"}"#).await;
    send_json(&mut writer, r#"{"cmd":"get_state","id":"gs-coalesce"}"#).await;
    tokio::time::timeout(Duration::from_secs(1), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if v.get("event").and_then(|x| x.as_str()) == Some("state_snapshot")
                    && v.get("id").and_then(|x| x.as_str()) == Some("gs-coalesce")
                {
                    return;
                }
            }
        }
        panic!("closed before gs-coalesce");
    })
    .await
    .expect("gs-coalesce timeout");
    assert_eq!(bt_calls.load(Ordering::SeqCst), 2, "concurrent refreshes must coalesce BT probe");

    bt_gate.notify_waiters();
    let mut seq: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
    tokio::time::timeout(Duration::from_secs(2), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                let ev = v.get("event").and_then(|x| x.as_str()).unwrap_or("");
                let id = v.get("id").and_then(|x| x.as_str()).unwrap_or("");
                if (id == "r1" || id == "r2") && (ev == "bluetooth_devices" || ev == "phone_devices") {
                    seq.entry(id.to_string()).or_default().push(ev.to_string());
                    if seq.get("r1").map(|v| v.len()) == Some(2)
                        && seq.get("r2").map(|v| v.len()) == Some(2)
                    {
                        return;
                    }
                }
            }
        }
        panic!("closed before both r1 and r2 completed");
    })
    .await
    .expect("timed out waiting for coalesced r1/r2 replies");
    assert_eq!(seq.get("r1").map(Vec::as_slice), Some(["bluetooth_devices".into(), "phone_devices".into()].as_slice()));
    assert_eq!(seq.get("r2").map(Vec::as_slice), Some(["bluetooth_devices".into(), "phone_devices".into()].as_slice()));

    // Case 2: r3 pending while phone finishes first, then update_config toggles bluetooth.enabled false -> true.
    let bt_calls_before_r3 = bt_calls.load(Ordering::SeqCst);
    send_json(&mut writer, r#"{"cmd":"refresh_devices","id":"r3"}"#).await;
    tokio::time::timeout(Duration::from_secs(2), bt_refresh_started.notified())
        .await
        .expect("r3 BT probe did not start");
    send_json(
        &mut writer,
        r#"{"cmd":"update_config","id":"uc-bt-on","config":{"version":1,"bluetooth":{"enabled":true,"pollIntervalMs":5000}}}"#,
    )
    .await;
    tokio::time::timeout(Duration::from_secs(1), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if v.get("event").and_then(|x| x.as_str()) == Some("ack")
                    && v.get("id").and_then(|x| x.as_str()) == Some("uc-bt-on")
                {
                    assert_eq!(v.get("ok").and_then(|x| x.as_bool()), Some(true));
                    return;
                }
            }
        }
        panic!("closed before uc-bt-on ack");
    })
    .await
    .expect("uc-bt-on ack timeout");

    let wait_deadline = Instant::now() + Duration::from_secs(2);
    while bt_calls.load(Ordering::SeqCst) < bt_calls_before_r3 + 2 {
        assert!(Instant::now() < wait_deadline, "replacement BT refresh probe did not start");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    bt_gate.notify_waiters();

    let r3_order = tokio::time::timeout(Duration::from_secs(2), async {
        let mut events = Vec::new();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                let ev = v.get("event").and_then(|x| x.as_str()).unwrap_or("");
                let id = v.get("id").and_then(|x| x.as_str()).unwrap_or("");
                if id == "r3" && (ev == "bluetooth_devices" || ev == "phone_devices") {
                    events.push(ev.to_string());
                    if events.len() == 2 {
                        return events;
                    }
                }
            }
        }
        events
    })
    .await
    .expect("r3 dropped after bluetooth toggle");
    assert_eq!(r3_order, vec!["bluetooth_devices", "phone_devices"]);

    // Case 3: r4 emits bluetooth_devices first while phone is gated, then r5 arrives.
    // r4 must receive phone_devices once with NO duplicate bluetooth_devices, and r5 must receive both in order.
    bt_gate_on.store(false, Ordering::SeqCst);
    phone_gate_on.store(true, Ordering::SeqCst);
    send_json(&mut writer, r#"{"cmd":"refresh_devices","id":"r4"}"#).await;
    tokio::time::timeout(Duration::from_secs(2), phone_started.notified())
        .await
        .expect("r4 phone probe did not start");
    tokio::time::timeout(Duration::from_secs(2), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if v.get("event").and_then(|x| x.as_str()) == Some("bluetooth_devices")
                    && v.get("id").and_then(|x| x.as_str()) == Some("r4")
                {
                    return;
                }
            }
        }
        panic!("closed before r4 bluetooth_devices");
    })
    .await
    .expect("r4 bluetooth_devices timeout");

    send_json(&mut writer, r#"{"cmd":"refresh_devices","id":"r5"}"#).await;
    let mut seq3: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
    seq3.insert("r4".into(), vec!["bluetooth_devices".into()]);
    tokio::time::timeout(Duration::from_secs(2), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                let ev = v.get("event").and_then(|x| x.as_str()).unwrap_or("");
                let id = v.get("id").and_then(|x| x.as_str()).unwrap_or("");
                if id == "r5" && ev == "bluetooth_devices" {
                    seq3.entry("r5".into()).or_default().push(ev.into());
                    break;
                }
                if id == "r4" && (ev == "bluetooth_devices" || ev == "phone_devices") {
                    seq3.entry("r4".into()).or_default().push(ev.into());
                }
            }
        }
    })
    .await
    .expect("r5 bluetooth_devices timeout");
    phone_gate.notify_waiters();
    tokio::time::timeout(Duration::from_secs(2), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                let ev = v.get("event").and_then(|x| x.as_str()).unwrap_or("");
                let id = v.get("id").and_then(|x| x.as_str()).unwrap_or("");
                if (id == "r4" || id == "r5") && (ev == "bluetooth_devices" || ev == "phone_devices") {
                    seq3.entry(id.to_string()).or_default().push(ev.to_string());
                    if seq3.get("r4").map(|v| v.len()) == Some(2)
                        && seq3.get("r5").map(|v| v.len()) == Some(2)
                    {
                        return;
                    }
                }
            }
        }
        panic!("closed before r4/r5 completed");
    })
    .await
    .expect("r4/r5 phone_devices timeout");
    assert_eq!(seq3.get("r4").map(Vec::as_slice), Some(["bluetooth_devices".into(), "phone_devices".into()].as_slice()));
    assert_eq!(seq3.get("r5").map(Vec::as_slice), Some(["bluetooth_devices".into(), "phone_devices".into()].as_slice()));

    send_json(&mut writer, r#"{"cmd":"shutdown","id":"sh-conc"}"#).await;
    let _ = tokio::time::timeout(Duration::from_secs(2), serve_task)
        .await
        .expect("shutdown timeout")
        .expect("join")
        .expect("serve ok");
}

#[tokio::test]
async fn slow_phone_probe_past_refresh_interval_still_reports_offline_before_next_poll() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let phone_calls = Arc::new(AtomicUsize::new(0));
    struct DelayedPhoneBackend {
        delay: Duration,
        devices: Vec<PhoneDeviceInfo>,
        calls: Arc<AtomicUsize>,
    }
    impl PhoneBackend for DelayedPhoneBackend {
        fn platform(&self) -> PhonePlatform {
            PhonePlatform::Android
        }
        fn list_devices<'a>(&'a self) -> BoxFuture<'a, Result<Vec<PhoneDeviceInfo>, String>> {
            let delay = self.delay;
            let devices = self.devices.clone();
            let calls = Arc::clone(&self.calls);
            Box::pin(async move {
                calls.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(delay).await;
                Ok(devices)
            })
        }
        fn is_screen_on<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<bool, String>> {
            Box::pin(async { Ok(true) })
        }
        fn read_ui_text<'a>(
            &'a self,
            _: &'a str,
            _: &'a ScanRegion,
        ) -> BoxFuture<'a, Result<Vec<TextHit>, String>> {
            Box::pin(async { Ok(Vec::new()) })
        }
        fn capture_screenshot<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<Vec<u8>, String>> {
            Box::pin(async { Ok(Vec::new()) })
        }
        fn perform_gesture<'a>(
            &'a self,
            _: &'a str,
            _: PhoneGestureKind,
            _: Option<(f32, f32)>,
        ) -> BoxFuture<'a, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
        fn lock_device<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(), String>> {
            Box::pin(async { Ok(()) })
        }
    }

    // Probe delay (160ms) strictly exceeds phone_refresh_interval (100ms), returning only an
    // unrelated connected device (emulator-1111) so emulator-5554 remains unmatched.
    // With last_phone_refresh updated on completion and rules evaluated before periodic refresh,
    // the 250ms tick reports offline at probe #2 without immediately spawning probe #3.
    let android: Arc<dyn PhoneBackend> = Arc::new(DelayedPhoneBackend {
        delay: Duration::from_millis(160),
        devices: vec![PhoneDeviceInfo {
            id: "emulator-1111".into(),
            name: "Other".into(),
            platform: PhonePlatform::Android,
            connected: true,
            status: Some("ready".into()),
            capabilities: Vec::new(),
            os_version: None,
        }],
        calls: Arc::clone(&phone_calls),
    });
    let mut opts = make_serve_opts(
        tmp.path(),
        r#"{"version":1,"bluetooth":{"enabled":false}}"#,
        android,
        empty_bt_lister(),
    );
    opts.phone_refresh_interval = Some(Duration::from_millis(100));
    let (mut writer, mut lines, serve_task) = spawn_in_process_serve(opts);

    // Wait for initial state_snapshot, then add an unmatched rule for emulator-5554 while
    // startup probe #1 is in flight (this spawns replacement probe #2 taking 160ms > 50ms).
    tokio::time::timeout(Duration::from_secs(2), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if v.get("event").and_then(|x| x.as_str()) == Some("state_snapshot") {
                    return;
                }
            }
        }
        panic!("closed before snapshot");
    })
    .await
    .expect("snapshot timeout");

    send_json(
        &mut writer,
        r#"{"cmd":"upsert_rule","id":"up-slow","rule":{"id":"rule-missing","name":"missing","enabled":true,"devicePlatform":"android","deviceId":"emulator-5554","keywords":["hi"],"detectionMode":"ocr","checkIntervalSec":30,"actions":[]}}"#,
    )
    .await;

    // Must observe rule_status(device_not_connected) after probe #2 completes and BEFORE
    // any 3rd periodic refresh starts.
    let mut calls_when_reported = 0usize;
    let saw_offline = tokio::time::timeout(Duration::from_secs(2), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if v.get("event").and_then(|x| x.as_str()) == Some("rule_status") {
                    let status = v.get("status").unwrap_or(&v);
                    if status.get("ruleId").and_then(|x| x.as_str()) == Some("rule-missing")
                        && status.get("lastError").and_then(|x| x.as_str())
                            == Some("device_not_connected")
                    {
                        calls_when_reported = phone_calls.load(Ordering::SeqCst);
                        return true;
                    }
                }
            }
        }
        false
    })
    .await
    .expect("slow probe starved unmatched rule_status");
    assert!(saw_offline);
    assert_eq!(
        calls_when_reported, 2,
        "expected rule_status immediately after probe #2 completed before next periodic refresh"
    );

    send_json(&mut writer, r#"{"cmd":"shutdown","id":"sh-slow-refresh"}"#).await;
    let _ = tokio::time::timeout(Duration::from_secs(2), serve_task)
        .await
        .expect("shutdown timeout")
        .expect("join")
        .expect("serve ok");
}
