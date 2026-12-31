use imcodes_local_automation::bluetooth::{
    BleCompanionPresence, PairedBluetoothDevice, ProximityEvent, ProximityStateMachine,
    ProximityStatus, should_keep_awake_while_near, BLE_COMPANION_DEVICE_ID,
    DEFAULT_SIGNAL_LOST_GRACE_SECONDS, USER_ACTIVE_LOCK_SUPPRESS_SECONDS,
};
use imcodes_local_automation::config::{
    BluetoothProximityConfig, BtLockMode, LocalAutomationConfig,
};
use imcodes_local_automation::screen_lock::{user_idle_seconds, DesktopKeepAwakeGuard};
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
