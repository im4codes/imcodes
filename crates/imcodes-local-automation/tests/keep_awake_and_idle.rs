use imcodes_local_automation::actions::{execute_actions, ActionContext, ActionHost, NotifySessionEvent};
use imcodes_local_automation::bluetooth::{
    parse_windows_bluetooth_json, should_keep_awake_while_near, BleCompanionPresence,
    PairedBluetoothDevice, ProximityEvent, ProximityStateMachine, ProximityStatus,
    BLE_COMPANION_DEVICE_ID, DEFAULT_SIGNAL_LOST_GRACE_SECONDS, USER_ACTIVE_LOCK_SUPPRESS_SECONDS,
};
use imcodes_local_automation::config::{
    AutomationAction, BluetoothProximityConfig, BtLockMode, LocalAutomationConfig, PhonePlatform,
};
use imcodes_local_automation::phone::PhoneBackend;
use imcodes_local_automation::screen_lock::{
    user_idle_seconds, DesktopKeepAwakeGuard, KeepAwakeController,
    LOCK_REQUEST_KEEP_AWAKE_SUPPRESS_MS,
};
use std::sync::Arc;
use std::time::{Duration, Instant};

fn phone(id: &str, connected: bool, rssi: Option<i32>) -> PairedBluetoothDevice {
    PairedBluetoothDevice {
        id: id.into(),
        name: "iPhone 16".into(),
        paired: true,
        connected,
        rssi,
        minor_type: Some("Phone".into()),
    }
}

fn bt_cfg(lock_ids: &[&str], unlock_ids: &[&str]) -> BluetoothProximityConfig {
    BluetoothProximityConfig {
        enabled: true,
        poll_interval_ms: 2000,
        lock_device_ids: lock_ids.iter().map(|s| (*s).to_string()).collect(),
        unlock_device_ids: unlock_ids.iter().map(|s| (*s).to_string()).collect(),
        lock_mode: BtLockMode::Any,
        lock_threshold_dbm: -90,
        unlock_threshold_dbm: -58,
        trigger_on_signal_lost: true,
        consecutive_weak_count: 3,
        consecutive_near_count: 2,
        cooldown_seconds: 30,
        auto_unlock_enabled: false,
        require_device_unlocked: false,
        keep_awake_while_near: true,
        ..Default::default()
    }
}

fn arm_state_machine(sm: &mut ProximityStateMachine, cfg: &BluetoothProximityConfig, id: &str, t0: Instant) {
    let healthy = [phone(id, false, Some(-68))];
    assert_eq!(sm.evaluate_with_idle(cfg, &healthy, false, t0, None), None);
    assert_eq!(
        sm.evaluate_with_idle(cfg, &healthy, false, t0 + Duration::from_secs(2), None),
        None
    );
    assert!(sm.is_armed_for_lock());
}

#[test]
fn active_user_suppresses_away_lock_and_resets_weak_streak() {
    let id = "08:c7:b5:41:69:72";
    let cfg = bt_cfg(&[id], &[]);
    let mut sm = ProximityStateMachine::new();
    let t0 = Instant::now();
    arm_state_machine(&mut sm, &cfg, id, t0);

    let weak = [phone(id, false, Some(-95))];
    // Two weak polls while idle build streak to 2.
    assert_eq!(
        sm.evaluate_with_idle(&cfg, &weak, false, t0 + Duration::from_secs(4), Some(20.0)),
        None
    );
    assert_eq!(
        sm.evaluate_with_idle(&cfg, &weak, false, t0 + Duration::from_secs(6), Some(20.0)),
        None
    );
    // Active human input (< 15s idle) suppresses away-lock and resets weak_streak to 0.
    assert_eq!(
        sm.evaluate_with_idle(
            &cfg,
            &weak,
            false,
            t0 + Duration::from_secs(8),
            Some(USER_ACTIVE_LOCK_SUPPRESS_SECONDS - 13.0)
        ),
        None
    );
    // Once idle again (>= 15s), it must take a full consecutive_weak_count (3 polls) to lock.
    assert_eq!(
        sm.evaluate_with_idle(&cfg, &weak, false, t0 + Duration::from_secs(10), Some(16.0)),
        None
    );
    assert_eq!(
        sm.evaluate_with_idle(&cfg, &weak, false, t0 + Duration::from_secs(12), Some(16.0)),
        None
    );
    assert_eq!(
        sm.evaluate_with_idle(&cfg, &weak, false, t0 + Duration::from_secs(14), Some(16.0)),
        Some(ProximityEvent::Lock)
    );
}

#[test]
fn signal_lost_requires_sustained_grace_while_explicit_weak_locks_promptly() {
    let id = "08:c7:b5:41:69:72";
    let cfg = bt_cfg(&[id], &[]);
    let mut sm = ProximityStateMachine::new();
    let t0 = Instant::now();
    arm_state_machine(&mut sm, &cfg, id, t0);

    // Transient macOS device_not_connected with omitted device_rssi (None).
    let lost = [phone(id, false, None)];
    let loss_start = t0 + Duration::from_secs(4);
    for offset in [0u64, 2, 4, 6, 15, 24] {
        assert_eq!(
            sm.evaluate_with_idle(&cfg, &lost, false, loss_start + Duration::from_secs(offset), None),
            None,
            "signal_lost blip at +{offset}s must not lock before grace expires"
        );
    }
    // Sustained >= 25s triggers lock.
    assert_eq!(
        sm.evaluate_with_idle(
            &cfg,
            &lost,
            false,
            loss_start + Duration::from_secs(DEFAULT_SIGNAL_LOST_GRACE_SECONDS),
            None
        ),
        Some(ProximityEvent::Lock)
    );

    // Re-arm and confirm explicit weak RSSI still locks promptly at 3 polls (6s) without waiting 25s.
    let t1 = loss_start + Duration::from_secs(60);
    arm_state_machine(&mut sm, &cfg, id, t1);
    let weak = [phone(id, false, Some(-95))];
    assert_eq!(sm.evaluate_with_idle(&cfg, &weak, false, t1 + Duration::from_secs(4), None), None);
    assert_eq!(sm.evaluate_with_idle(&cfg, &weak, false, t1 + Duration::from_secs(6), None), None);
    assert_eq!(
        sm.evaluate_with_idle(&cfg, &weak, false, t1 + Duration::from_secs(8), None),
        Some(ProximityEvent::Lock)
    );
}

#[test]
fn all_mode_mixing_explicit_weak_and_signal_lost_waits_for_grace() {
    let a = "08:c7:b5:41:69:72";
    let b = "11:22:33:44:55:66";
    let mut cfg = bt_cfg(&[a, b], &[]);
    cfg.lock_mode = BtLockMode::All;
    let mut sm = ProximityStateMachine::new();
    let t0 = Instant::now();
    let both_healthy = [phone(a, false, Some(-68)), phone(b, false, Some(-70))];
    assert_eq!(sm.evaluate_with_idle(&cfg, &both_healthy, false, t0, None), None);
    assert_eq!(
        sm.evaluate_with_idle(&cfg, &both_healthy, false, t0 + Duration::from_secs(2), None),
        None
    );

    let mixed_weak_lost = [phone(a, false, Some(-95)), phone(b, false, None)];
    let loss_start = t0 + Duration::from_secs(4);
    for offset in [0u64, 2, 4, 15, 24] {
        assert_eq!(
            sm.evaluate_with_idle(&cfg, &mixed_weak_lost, false, loss_start + Duration::from_secs(offset), None),
            None
        );
    }
    assert_eq!(
        sm.evaluate_with_idle(
            &cfg,
            &mixed_weak_lost,
            false,
            loss_start + Duration::from_secs(DEFAULT_SIGNAL_LOST_GRACE_SECONDS),
            None
        ),
        Some(ProximityEvent::Lock)
    );
}

#[test]
fn should_keep_awake_while_near_covers_classic_ble_and_gates() {
    let id = "08:c7:b5:41:69:72";
    let mut cfg = bt_cfg(&[id], &[]);
    let healthy = [phone(id, false, Some(-72))];
    let weak = [phone(id, false, Some(-95))];

    assert!(should_keep_awake_while_near(&cfg, false, &healthy, None, true));

    // Monitored strictly via unlock_device_ids also counts.
    let unlock_only_cfg = bt_cfg(&[], &[id]);
    assert!(should_keep_awake_while_near(&unlock_only_cfg, false, &healthy, None, true));

    // Verified healthy BLE companion keeps awake even if Classic poll failed.
    let ble_ok = Some(BleCompanionPresence {
        seen: true,
        verified: true,
        rssi: Some(-66),
    });
    assert!(should_keep_awake_while_near(&cfg, false, &healthy, ble_ok, false));
    assert!(should_keep_awake_while_near(
        &bt_cfg(&[BLE_COMPANION_DEVICE_ID], &[]),
        false,
        &[],
        ble_ok,
        false
    ));

    // Gates that must disable keep-awake immediately.
    assert!(!should_keep_awake_while_near(&cfg, true, &healthy, ble_ok, true)); // PC locked
    assert!(!should_keep_awake_while_near(&cfg, false, &weak, None, true)); // weak RSSI
    assert!(!should_keep_awake_while_near(&cfg, false, &healthy, None, false)); // Classic failed & no BLE
    assert!(!should_keep_awake_while_near(&bt_cfg(&[], &[]), false, &healthy, ble_ok, true)); // no devices

    cfg.keep_awake_while_near = false;
    assert!(!should_keep_awake_while_near(&cfg, false, &healthy, ble_ok, true));

    cfg.keep_awake_while_near = true;
    cfg.enabled = false;
    assert!(!should_keep_awake_while_near(&cfg, false, &healthy, ble_ok, true));
}

#[test]
fn legacy_json_omitting_keep_awake_fields_defaults_to_false() {
    let raw_cfg = r#"{
        "version": 1,
        "bluetooth": {
            "enabled": true,
            "lockThresholdDbm": -90,
            "unlockThresholdDbm": -58
        }
    }"#;
    let parsed: LocalAutomationConfig = serde_json::from_str(raw_cfg).expect("legacy config parses");
    assert!(!parsed.bluetooth.keep_awake_while_near);

    let raw_status = r#"{
        "pcLocked": false,
        "bleState": "scanning",
        "bleCompanionSeen": false,
        "bleCompanionVerified": false,
        "armedForLock": true,
        "weakStreak": 0,
        "weakThresholdCount": 3,
        "nearStreak": 0,
        "nearThresholdCount": 2,
        "cooldownRemainingSec": 0,
        "devices": []
    }"#;
    let status: ProximityStatus = serde_json::from_str(raw_status).expect("legacy status parses");
    assert!(!status.keep_awake_active);
}

#[test]
fn desktop_keep_awake_guard_lifecycle_and_idle_probe() {
    let mut guard = DesktopKeepAwakeGuard::new();
    assert!(!guard.is_active());
    guard.set_active(true).expect("enable keep-awake assertion");
    assert!(guard.is_active());
    // Idempotent second enable must succeed cleanly.
    guard.set_active(true).expect("idempotent keep-awake enable");
    assert!(guard.is_active());
    guard.set_active(false).expect("disable keep-awake assertion");
    assert!(!guard.is_active());
    // Enable again and confirm Drop cleans up without panicking.
    guard.set_active(true).expect("re-enable before drop");
    drop(guard);

    if let Some(secs) = user_idle_seconds() {
        assert!(secs.is_finite() && secs >= 0.0);
    }
}

#[test]
fn mixed_signal_lost_and_explicit_weak_never_fast_locks_in_any_or_all_mode() {
    let id = "08:c7:b5:41:69:72";
    let cfg = bt_cfg(&[id], &[]);
    let lost = [phone(id, false, None)];
    let weak = [phone(id, false, Some(-95))];

    // [None, None, -95] at 2s intervals (4s total) must NOT fast-lock.
    let mut sm = ProximityStateMachine::new();
    let t0 = Instant::now();
    arm_state_machine(&mut sm, &cfg, id, t0);
    assert_eq!(sm.evaluate_with_idle(&cfg, &lost, false, t0 + Duration::from_secs(4), None), None);
    assert_eq!(sm.evaluate_with_idle(&cfg, &lost, false, t0 + Duration::from_secs(6), None), None);
    assert_eq!(sm.evaluate_with_idle(&cfg, &weak, false, t0 + Duration::from_secs(8), None), None);
    // Two more consecutive explicit weak readings reach threshold 3 and lock promptly.
    assert_eq!(sm.evaluate_with_idle(&cfg, &weak, false, t0 + Duration::from_secs(10), None), None);
    assert_eq!(
        sm.evaluate_with_idle(&cfg, &weak, false, t0 + Duration::from_secs(12), None),
        Some(ProximityEvent::Lock)
    );

    // Reverse sequence [-95, -95, None] at 2s intervals must NOT fast-lock.
    let mut sm2 = ProximityStateMachine::new();
    let t1 = Instant::now();
    arm_state_machine(&mut sm2, &cfg, id, t1);
    assert_eq!(sm2.evaluate_with_idle(&cfg, &weak, false, t1 + Duration::from_secs(4), None), None);
    assert_eq!(sm2.evaluate_with_idle(&cfg, &weak, false, t1 + Duration::from_secs(6), None), None);
    assert_eq!(sm2.evaluate_with_idle(&cfg, &lost, false, t1 + Duration::from_secs(8), None), None);

    // Alternating [-95, None, -95] must NOT fast-lock either.
    let mut sm3 = ProximityStateMachine::new();
    let t2 = Instant::now();
    arm_state_machine(&mut sm3, &cfg, id, t2);
    assert_eq!(sm3.evaluate_with_idle(&cfg, &weak, false, t2 + Duration::from_secs(4), None), None);
    assert_eq!(sm3.evaluate_with_idle(&cfg, &lost, false, t2 + Duration::from_secs(6), None), None);
    assert_eq!(sm3.evaluate_with_idle(&cfg, &weak, false, t2 + Duration::from_secs(8), None), None);

    // All mode: [(-95, None), (-95, None), (-95, -95)] must NOT fast-lock in 4s.
    let a = "08:c7:b5:41:69:72";
    let b = "11:22:33:44:55:66";
    let mut all_cfg = bt_cfg(&[a, b], &[]);
    all_cfg.lock_mode = BtLockMode::All;
    let mut sm4 = ProximityStateMachine::new();
    let t3 = Instant::now();
    let both_healthy = [phone(a, false, Some(-68)), phone(b, false, Some(-70))];
    assert_eq!(sm4.evaluate_with_idle(&all_cfg, &both_healthy, false, t3, None), None);
    assert_eq!(sm4.evaluate_with_idle(&all_cfg, &both_healthy, false, t3 + Duration::from_secs(2), None), None);
    let mixed = [phone(a, false, Some(-95)), phone(b, false, None)];
    let both_weak = [phone(a, false, Some(-95)), phone(b, false, Some(-95))];
    assert_eq!(sm4.evaluate_with_idle(&all_cfg, &mixed, false, t3 + Duration::from_secs(4), None), None);
    assert_eq!(sm4.evaluate_with_idle(&all_cfg, &mixed, false, t3 + Duration::from_secs(6), None), None);
    assert_eq!(sm4.evaluate_with_idle(&all_cfg, &both_weak, false, t3 + Duration::from_secs(8), None), None);
}

#[test]
fn windows_classic_bluetooth_json_connected_state_drives_keep_awake() {
    let single_connected = r#"{"id":"Bluetooth#Bluetooth00:11-08:c7:b5:41:69:72","name":"iPhone 16","paired":true,"connected":true,"rssi":null,"minorType":null}"#;
    let parsed_single = parse_windows_bluetooth_json(single_connected).expect("single object parses");
    assert_eq!(parsed_single.len(), 1);
    assert!(parsed_single[0].connected);
    assert_eq!(parsed_single[0].rssi, None);

    let cfg_single = bt_cfg(&["bluetooth#bluetooth00:11-08:c7:b5:41:69:72"], &[]);
    assert!(should_keep_awake_while_near(&cfg_single, false, &parsed_single, None, true));

    let array_mixed = r#"[
        {"id":"win-connected","name":"Phone A","paired":true,"connected":true,"rssi":null,"minorType":null},
        {"id":"win-disconnected","name":"Phone B","paired":true,"connected":false,"rssi":null,"minorType":null},
        {"id":"win-unpaired","name":"Phone C","paired":false,"connected":true,"rssi":null,"minorType":null}
    ]"#;
    let parsed_arr = parse_windows_bluetooth_json(array_mixed).expect("array parses");
    assert_eq!(parsed_arr.len(), 2);
    assert!(should_keep_awake_while_near(&bt_cfg(&["win-connected"], &[]), false, &parsed_arr, None, true));
    assert!(!should_keep_awake_while_near(&bt_cfg(&["win-disconnected"], &[]), false, &parsed_arr, None, true));
    assert!(!should_keep_awake_while_near(&bt_cfg(&["win-unpaired"], &[]), false, &parsed_arr, None, true));

    assert!(parse_windows_bluetooth_json("   ").expect("empty parses").is_empty());
}

#[test]
fn config_change_and_bt_toggle_reset_lock_tracking_without_disrupting_unrelated_edits() {
    let a = "08:c7:b5:41:69:72";
    let b = "11:22:33:44:55:66";
    let cfg_a = bt_cfg(&[a], &[]);
    let cfg_b = bt_cfg(&[b], &[]);
    let lost_a = [phone(a, false, None)];
    let lost_b = [phone(b, false, None)];

    // 1. Switching monitored lock_device_ids at 24s resets timer, streak, and arming.
    let mut sm = ProximityStateMachine::new();
    let t0 = Instant::now();
    arm_state_machine(&mut sm, &cfg_a, a, t0);
    assert_eq!(sm.evaluate_with_idle(&cfg_a, &lost_a, false, t0 + Duration::from_secs(4), None), None);
    assert_eq!(sm.evaluate_with_idle(&cfg_a, &lost_a, false, t0 + Duration::from_secs(6), None), None);
    assert_eq!(sm.evaluate_with_idle(&cfg_a, &lost_a, false, t0 + Duration::from_secs(28), None), None);
    sm.reset_streaks_on_config_change(&cfg_a, &cfg_b);
    assert!(!sm.is_armed_for_lock());
    assert_eq!(sm.evaluate_with_idle(&cfg_b, &lost_b, false, t0 + Duration::from_secs(30), None), None);

    // 2. Rapid BT disable -> enable at 24s clears stale tracking.
    let mut sm2 = ProximityStateMachine::new();
    let t1 = Instant::now();
    arm_state_machine(&mut sm2, &cfg_a, a, t1);
    assert_eq!(sm2.evaluate_with_idle(&cfg_a, &lost_a, false, t1 + Duration::from_secs(4), None), None);
    assert_eq!(sm2.evaluate_with_idle(&cfg_a, &lost_a, false, t1 + Duration::from_secs(6), None), None);
    assert_eq!(sm2.evaluate_with_idle(&cfg_a, &lost_a, false, t1 + Duration::from_secs(28), None), None);
    let mut cfg_off = cfg_a.clone();
    cfg_off.enabled = false;
    sm2.reset_streaks_on_config_change(&cfg_a, &cfg_off);
    sm2.reset_streaks_on_config_change(&cfg_off, &cfg_a);
    assert!(!sm2.is_armed_for_lock());
    assert_eq!(sm2.evaluate_with_idle(&cfg_a, &lost_a, false, t1 + Duration::from_secs(30), None), None);

    // 3. Positive control: unrelated toggle (keep_awake_while_near) preserves tracking.
    let mut sm3 = ProximityStateMachine::new();
    let t2 = Instant::now();
    arm_state_machine(&mut sm3, &cfg_a, a, t2);
    assert_eq!(sm3.evaluate_with_idle(&cfg_a, &lost_a, false, t2 + Duration::from_secs(4), None), None);
    assert_eq!(sm3.evaluate_with_idle(&cfg_a, &lost_a, false, t2 + Duration::from_secs(6), None), None);
    assert_eq!(sm3.evaluate_with_idle(&cfg_a, &lost_a, false, t2 + Duration::from_secs(28), None), None);
    let mut cfg_ka_off = cfg_a.clone();
    cfg_ka_off.keep_awake_while_near = false;
    sm3.reset_streaks_on_config_change(&cfg_a, &cfg_ka_off);
    assert!(sm3.is_armed_for_lock());
    assert_eq!(
        sm3.evaluate_with_idle(&cfg_ka_off, &lost_a, false, t2 + Duration::from_secs(29), None),
        Some(ProximityEvent::Lock)
    );
}

struct PendingFollowupHost {
    controller: Arc<KeepAwakeController>,
    followup_entered: Arc<tokio::sync::Notify>,
    followup_release: Arc<tokio::sync::Notify>,
    request_ts_ms: u64,
}

impl ActionHost for PendingFollowupHost {
    fn lock_pc(&self) -> Result<(), String> {
        Ok(())
    }

    fn on_pc_locked(&self) {
        let _ = self.controller.record_lock_request(self.request_ts_ms);
    }

    fn unlock_pc(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + '_>> {
        let entered = Arc::clone(&self.followup_entered);
        let release = Arc::clone(&self.followup_release);
        Box::pin(async move {
            entered.notify_one();
            release.notified().await;
            Err("simulated_followup_failure".into())
        })
    }

    fn emit_notify_session(&self, _event: NotifySessionEvent) {}

    fn phone_backend(&self, _platform: PhonePlatform) -> Option<Arc<dyn PhoneBackend>> {
        None
    }
}

#[tokio::test]
async fn lock_pc_action_and_stale_signals_never_reengage_keep_awake() {
    let req_ms = 1_700_000_000_000u64;
    let controller = Arc::new(KeepAwakeController::new(false));
    let (active, res) = controller.sync(true, false, req_ms);
    assert!(res.is_ok() && active && controller.is_active());

    let entered = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let host = Arc::new(PendingFollowupHost {
        controller: Arc::clone(&controller),
        followup_entered: Arc::clone(&entered),
        followup_release: Arc::clone(&release),
        request_ts_ms: req_ms,
    });

    let actions = vec![AutomationAction::LockPc, AutomationAction::UnlockPc];
    let ctx = ActionContext {
        trigger: "bluetooth_away".into(),
        ..Default::default()
    };
    let host_task = Arc::clone(&host);
    let task = tokio::spawn(async move { execute_actions(&actions, &ctx, host_task.as_ref()).await });

    // While follow-up action #2 is suspended, keep-awake is already released and suppressed.
    entered.notified().await;
    assert!(controller.is_suppressed(req_ms + 500));
    assert!(!controller.is_active());
    let (after_sync, _) = controller.sync(true, false, req_ms + 500);
    assert!(!after_sync && !controller.is_active());

    // After follow-up action fails, suppression persists until OS lock arrives or TTL expires.
    release.notify_one();
    let results = task.await.expect("action task joins");
    assert_eq!(results.len(), 2);
    assert!(results[0].ok && results[0].action_type == "lock_pc");
    assert!(!results[1].ok);
    assert!(controller.is_suppressed(req_ms + 2_000));
    assert!(!controller.is_active());

    // If OS never actually locked (e.g. async LockWorkStation rejected), TTL expires cleanly.
    assert!(!controller.is_suppressed(req_ms + LOCK_REQUEST_KEEP_AWAKE_SUPPRESS_MS));

    // Stale OS unlocked sample started BEFORE a newer external lock signal MUST be ignored.
    let (re_enabled, _) = controller.sync(true, false, req_ms + LOCK_REQUEST_KEEP_AWAKE_SUPPRESS_MS + 1);
    assert!(re_enabled && controller.is_active());
    let stale_poll_seq = controller.current_signal_seq();
    let (lock_seq, lock_res) = controller.note_external_lock_signal(true);
    assert!(lock_res.is_ok() && !controller.is_active());
    assert!(!controller.reconcile_observed_lock(false, stale_poll_seq));
    assert!(controller.is_suppressed(req_ms + LOCK_REQUEST_KEEP_AWAKE_SUPPRESS_MS + 2));

    // Stale want_when_unlocked=true sync MUST NOT re-enable keep-awake after lock signal.
    let (after_stale_want, _) = controller.sync(true, false, req_ms + LOCK_REQUEST_KEEP_AWAKE_SUPPRESS_MS + 2);
    assert!(!after_stale_want && !controller.is_active());

    // Stale queued unlock notification with older sequence MUST also be ignored.
    assert!(!controller.reconcile_observed_lock(false, stale_poll_seq));
    assert!(controller.is_suppressed(req_ms + LOCK_REQUEST_KEEP_AWAKE_SUPPRESS_MS + 3));
    assert!(controller.reconcile_observed_lock(true, lock_seq));

    // Matching current-generation OS unlock clears suppression cleanly.
    let current_seq = controller.current_signal_seq();
    assert!(controller.reconcile_observed_lock(false, current_seq));
    assert!(!controller.is_suppressed(req_ms + LOCK_REQUEST_KEEP_AWAKE_SUPPRESS_MS + 4));
}

#[tokio::test]
async fn shutdown_rpc_flushes_ack_and_exits_while_stdin_stays_open() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::process::Command;

    let tmp = tempfile::tempdir().expect("tempdir");
    let cfg_path = tmp.path().join("local-automation.json");
    std::fs::write(&cfg_path, r#"{"version":1,"bluetooth":{"enabled":false}}"#).expect("write cfg");
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("mkdir data");

    let mut child = Command::new(env!("CARGO_BIN_EXE_imcodes-local-automation"))
        .args([
            "serve",
            "--config",
            cfg_path.to_str().unwrap(),
            "--data-dir",
            data_dir.to_str().unwrap(),
        ])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn helper");

    // Deliberately keep stdin OPEN until after the helper exits.
    let mut stdin = child.stdin.take().expect("stdin");
    let stdout = child.stdout.take().expect("stdout");
    let mut lines = BufReader::new(stdout).lines();

    stdin
        .write_all(b"{\"cmd\":\"shutdown\",\"id\":\"sh-1\"}\n")
        .await
        .expect("write shutdown");
    stdin.flush().await.expect("flush shutdown");

    let ack_ok = tokio::time::timeout(Duration::from_secs(10), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if v.get("event").and_then(|x| x.as_str()) == Some("ack")
                    && v.get("id").and_then(|x| x.as_str()) == Some("sh-1")
                    && v.get("ok").and_then(|x| x.as_bool()) == Some(true)
                {
                    return true;
                }
            }
        }
        false
    })
    .await
    .expect("shutdown ack timed out");
    assert!(ack_ok, "expected shutdown ack ok=true");

    let status = tokio::time::timeout(Duration::from_secs(10), child.wait())
        .await
        .expect("helper hung exiting while stdin stayed open")
        .expect("wait child");
    drop(stdin);
    assert!(status.success(), "expected exit 0, got {status}");
}

#[cfg(unix)]
#[tokio::test]
async fn queued_lock_then_unlock_during_slow_action_runs_both_configured_actions_in_order() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::process::Command;

    let tmp = tempfile::tempdir().expect("tempdir");
    let cfg_path = tmp.path().join("local-automation.json");
    std::fs::write(
        &cfg_path,
        r#"{
            "version": 1,
            "bluetooth": { "enabled": false },
            "pcLockActions": [{ "type": "notify_session", "messageTemplate": "LOCKED" }],
            "pcUnlockActions": [{ "type": "notify_session", "messageTemplate": "UNLOCKED" }]
        }"#,
    )
    .expect("write cfg");
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("mkdir data");

    let mut child = Command::new(env!("CARGO_BIN_EXE_imcodes-local-automation"))
        .args([
            "serve",
            "--config",
            cfg_path.to_str().unwrap(),
            "--data-dir",
            data_dir.to_str().unwrap(),
        ])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn helper");

    let mut stdin = child.stdin.take().expect("stdin");
    let stdout = child.stdout.take().expect("stdout");
    let mut lines = BufReader::new(stdout).lines();

    // Wait for initial state_snapshot so we know starting pcLocked deterministically.
    let initial_locked = tokio::time::timeout(Duration::from_secs(10), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if v.get("event").and_then(|x| x.as_str()) == Some("state_snapshot") {
                    return v.get("pcLocked").and_then(|x| x.as_bool()).unwrap_or(false);
                }
            }
        }
        false
    })
    .await
    .expect("initial state_snapshot timed out");

    // Block main loop briefly with a slow action, then enqueue two opposite lock notifications.
    let first = !initial_locked;
    let second = initial_locked;
    let batch = format!(
        "{}\n{}\n{}\n{}\n",
        r#"{"cmd":"trigger_action_test","id":"slow-1","actions":[{"type":"run_command","command":"/bin/sh","args":["-c","sleep 0.4"],"timeoutSec":5}]}"#,
        format!(r#"{{"cmd":"notify_pc_lock_state","id":"n-1","locked":{first}}}"#),
        format!(r#"{{"cmd":"notify_pc_lock_state","id":"n-2","locked":{second}}}"#),
        r#"{"cmd":"shutdown","id":"sh-2"}"#,
    );
    stdin.write_all(batch.as_bytes()).await.expect("write batch");
    stdin.flush().await.expect("flush batch");

    let mut triggers = Vec::new();
    let mut saw_shutdown_ack = false;
    tokio::time::timeout(Duration::from_secs(10), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                match v.get("event").and_then(|x| x.as_str()) {
                    Some("action_result") => {
                        if let Some(trig) = v.get("trigger").and_then(|x| x.as_str()) {
                            if trig == "pc_locked" || trig == "pc_unlocked" {
                                triggers.push(trig.to_string());
                            }
                        }
                    }
                    Some("ack")
                        if v.get("id").and_then(|x| x.as_str()) == Some("sh-2")
                            && v.get("ok").and_then(|x| x.as_bool()) == Some(true) =>
                    {
                        saw_shutdown_ack = true;
                        break;
                    }
                    _ => {}
                }
            }
        }
    })
    .await
    .expect("timed out waiting for fifo action results");

    let expected = if first {
        vec!["pc_locked".to_string(), "pc_unlocked".to_string()]
    } else {
        vec!["pc_unlocked".to_string(), "pc_locked".to_string()]
    };
    assert_eq!(triggers, expected, "both queued state transitions must fire configured actions in FIFO order");
    assert!(saw_shutdown_ack);

    let status = tokio::time::timeout(Duration::from_secs(10), child.wait())
        .await
        .expect("helper exit timed out")
        .expect("wait child");
    assert!(status.success());
}
