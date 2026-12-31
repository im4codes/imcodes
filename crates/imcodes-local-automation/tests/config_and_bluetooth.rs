use imcodes_local_automation::bluetooth::{
    apply_linux_device_info, effective_proximity_actions, parse_linux_paired_devices,
    parse_macos_sp_bluetooth_json, PairedBluetoothDevice, ProximityEvent, ProximityStateMachine,
};
use imcodes_local_automation::config::{
    load_config, save_config_atomic, AutomationAction, BluetoothProximityConfig, BtLockMode,
    DetectionMode, LocalAutomationConfig, MatchMode, PhoneKeywordRule, ScanRegion,
    DEFAULT_PHONE_CHECK_INTERVAL_SEC,
};
use std::time::{Duration, Instant};
use tempfile::tempdir;

#[test]
fn config_defaults_and_validation_enforce_bounds_and_hysteresis() {
    let mut cfg = LocalAutomationConfig::default();
    assert_eq!(cfg.bluetooth.enabled, false);
    assert_eq!(cfg.bluetooth.auto_unlock_enabled, false);
    assert_eq!(cfg.bluetooth.lock_threshold_dbm, -90);
    assert!(cfg.bluetooth.unlock_threshold_dbm > cfg.bluetooth.lock_threshold_dbm);

    let default_rule = PhoneKeywordRule {
        id: "r1".into(),
        name: "Button check".into(),
        keywords: vec!["Continue".into()],
        ..Default::default()
    };
    assert_eq!(default_rule.detection_mode, DetectionMode::UiText);
    assert!((default_rule.check_interval_sec - DEFAULT_PHONE_CHECK_INTERVAL_SEC).abs() < f64::EPSILON);
    assert_eq!(default_rule.scan_region, ScanRegion::BottomPercent { percent: 15 });

    cfg.phone_keyword_rules.push(default_rule);
    cfg.validate_and_normalize().expect("valid default config");

    // unlockThresholdDbm <= lockThresholdDbm must fail
    let mut bad_hysteresis = cfg.clone();
    bad_hysteresis.bluetooth.lock_threshold_dbm = -60;
    bad_hysteresis.bluetooth.unlock_threshold_dbm = -60;
    assert!(bad_hysteresis.validate().is_err());

    // NaN / zero / negative check interval must fail
    for bad_interval in [0.0, -1.0, f64::NAN, f64::INFINITY] {
        let mut bad = cfg.clone();
        bad.phone_keyword_rules[0].check_interval_sec = bad_interval;
        assert!(bad.validate().is_err(), "expected failure for interval {bad_interval}");
    }

    // Clamp extreme valid interval into 0.5..=30.0
    let mut clamp_cfg = cfg.clone();
    clamp_cfg.phone_keyword_rules[0].check_interval_sec = 0.1;
    clamp_cfg.validate_and_normalize().unwrap();
    assert!((clamp_cfg.phone_keyword_rules[0].check_interval_sec - 0.5).abs() < f64::EPSILON);
    clamp_cfg.phone_keyword_rules[0].check_interval_sec = 99.0;
    clamp_cfg.validate_and_normalize().unwrap();
    assert!((clamp_cfg.phone_keyword_rules[0].check_interval_sec - 30.0).abs() < f64::EPSILON);

    // Non-HTTPS non-loopback webhook URL rejected; HTTPS & loopback HTTP allowed
    let mut bad_hook = cfg.clone();
    bad_hook.pc_lock_actions.push(AutomationAction::Webhook {
        url: "http://example.com/hook".into(),
        headers: Default::default(),
        body_template: "ok".into(),
        timeout_sec: 5,
    });
    assert!(bad_hook.validate().is_err());

    let mut good_hook = cfg.clone();
    good_hook.pc_lock_actions.push(AutomationAction::Webhook {
        url: "http://127.0.0.1:8080/hook".into(),
        headers: Default::default(),
        body_template: "ok".into(),
        timeout_sec: 5,
    });
    good_hook.pc_unlock_actions.push(AutomationAction::Webhook {
        url: "https://hooks.example.org/event".into(),
        headers: Default::default(),
        body_template: "ok".into(),
        timeout_sec: 5,
    });
    assert!(good_hook.validate().is_ok());

    // Invalid regex or empty keywords rejected
    let mut bad_regex = cfg.clone();
    bad_regex.phone_keyword_rules[0].match_mode = MatchMode::Regex;
    bad_regex.phone_keyword_rules[0].keywords = vec!["(unclosed".into()];
    assert!(bad_regex.validate().is_err());

    let mut empty_kw = cfg;
    empty_kw.phone_keyword_rules[0].keywords = vec!["   ".into()];
    assert!(empty_kw.validate().is_err());

    // Empty device_id rejected for LockPhone and PhoneGesture
    let mut bad_lock_phone = LocalAutomationConfig::default();
    bad_lock_phone.pc_lock_actions.push(AutomationAction::LockPhone {
        device_platform: imcodes_local_automation::config::PhonePlatform::Android,
        device_id: "   ".into(),
    });
    assert!(bad_lock_phone.validate().is_err());

    let mut bad_gesture = LocalAutomationConfig::default();
    bad_gesture.pc_lock_actions.push(AutomationAction::PhoneGesture {
        device_platform: imcodes_local_automation::config::PhonePlatform::Ios,
        device_id: "".into(),
        gesture: imcodes_local_automation::config::PhoneGestureKind::SwipeUp,
        x: None,
        y: None,
    });
    assert!(bad_gesture.validate().is_err());
}

#[test]
fn effective_proximity_actions_prepends_defaults_without_duplicating() {
    let mut bt = BluetoothProximityConfig::default();
    assert_eq!(
        effective_proximity_actions(ProximityEvent::Lock, &bt),
        vec![AutomationAction::LockPc]
    );
    assert_eq!(
        effective_proximity_actions(ProximityEvent::Unlock, &bt),
        vec![AutomationAction::UnlockPc]
    );

    let note = AutomationAction::NotifySession {
        session_name: None,
        server_id: None,
        message_template: "changed".into(),
    };
    bt.lock_actions = vec![note.clone()];
    assert_eq!(
        effective_proximity_actions(ProximityEvent::Lock, &bt),
        vec![AutomationAction::LockPc, note.clone()]
    );

    bt.unlock_actions = vec![note.clone(), AutomationAction::UnlockPc];
    assert_eq!(
        effective_proximity_actions(ProximityEvent::Unlock, &bt),
        vec![note, AutomationAction::UnlockPc]
    );
}

#[test]
fn config_atomic_save_load_private_mode_and_symlink_rejection() {
    let dir = tempdir().unwrap();
    let cfg_path = dir.path().join("automation.json");
    let mut cfg = LocalAutomationConfig::default();
    cfg.bluetooth.enabled = true;
    cfg.bluetooth.lock_device_ids = vec!["AA:BB:CC:DD:EE:FF".into(), "aa:bb:cc:dd:ee:ff".into()];
    save_config_atomic(&cfg_path, &cfg).expect("save config");

    let loaded = load_config(&cfg_path).expect("load config");
    assert!(loaded.bluetooth.enabled);
    assert_eq!(loaded.bluetooth.lock_device_ids, vec!["aa:bb:cc:dd:ee:ff"]);

    #[cfg(unix)]
    {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let mode = std::fs::metadata(&cfg_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        let link_path = dir.path().join("link.json");
        symlink(&cfg_path, &link_path).unwrap();
        assert!(load_config(&link_path).is_err());
        assert!(save_config_atomic(&link_path, &cfg).is_err());
    }
}

#[test]
fn parses_real_macos_sp_bluetooth_json_and_linux_paired_output() {
    let sample = r#"{
      "SPBluetoothDataType": [
        {
          "device_connected": [
            {
              "Work Watch": {
                "device_address": "AA:BB:CC:11:22:33",
                "device_rssi": -52,
                "device_minorType": "Watch"
              }
            },
            {
              "Desk Keyboard": {
                "device_address": "DD:EE:FF:44:55:66",
                "device_minorType": "Keyboard"
              }
            }
          ],
          "device_not_connected": [
            {
              "Phone Alpha": {
                "device_address": "08:C7:B5:41:69:72"
              }
            }
          ]
        }
      ]
    }"#;
    let devices = parse_macos_sp_bluetooth_json(sample).expect("parse macOS JSON");
    assert_eq!(devices.len(), 3);
    assert_eq!(devices[0].id, "aa:bb:cc:11:22:33");
    assert!(devices[0].paired && devices[0].connected);
    assert_eq!(devices[0].rssi, Some(-52));
    assert_eq!(devices[0].minor_type.as_deref(), Some("Watch"));
    assert_eq!(devices[1].rssi, None);
    assert!(devices[1].connected);
    assert!(!devices[2].connected);
    assert!(devices[2].paired);

    let mut linux = parse_linux_paired_devices("Device 11:22:33:44:55:66 Pixel Watch\n");
    assert_eq!(linux.len(), 1);
    apply_linux_device_info(
        &mut linux[0],
        "Paired: yes\nConnected: yes\nRSSI: -61\n",
    );
    assert!(linux[0].paired && linux[0].connected);
    assert_eq!(linux[0].rssi, Some(-61));
}

#[test]
fn proximity_state_machine_enforces_paired_only_allowlists_hysteresis_and_cooldown() {
    let cfg = BluetoothProximityConfig {
        enabled: true,
        lock_device_ids: vec!["dev-lock-1".into(), "dev-lock-2".into()],
        unlock_device_ids: vec!["dev-unlock-1".into()],
        lock_mode: BtLockMode::All,
        lock_threshold_dbm: -75,
        unlock_threshold_dbm: -58,
        trigger_on_signal_lost: true,
        consecutive_weak_count: 2,
        consecutive_near_count: 2,
        cooldown_seconds: 30,
        auto_unlock_enabled: true,
        ..Default::default()
    };
    let mut sm = ProximityStateMachine::new();
    let t0 = Instant::now();

    // Unpaired device with strong or weak signal is completely ignored
    let unpaired_only = vec![PairedBluetoothDevice {
        id: "dev-unlock-1".into(),
        name: "Rogue".into(),
        paired: false,
        connected: true,
        rssi: Some(-30),
        minor_type: None,
    }];
    assert_eq!(sm.evaluate(&cfg, &unpaired_only, true, t0), None);
    assert_eq!(
        sm.evaluate(&cfg, &unpaired_only, true, t0 + Duration::from_secs(2)),
        None
    );

    // Lock must NOT trigger before at least one healthy observation since unlock
    let weak_both = vec![
        PairedBluetoothDevice {
            id: "dev-lock-1".into(),
            name: "L1".into(),
            paired: true,
            connected: true,
            rssi: Some(-85),
            minor_type: None,
        },
        PairedBluetoothDevice {
            id: "dev-lock-2".into(),
            name: "L2".into(),
            paired: true,
            connected: false,
            rssi: None,
            minor_type: None,
        },
    ];
    assert_eq!(sm.evaluate(&cfg, &weak_both, false, t0), None);
    assert_eq!(
        sm.evaluate(&cfg, &weak_both, false, t0 + Duration::from_secs(2)),
        None
    );

    // Observe healthy presence first
    let healthy_one = vec![
        PairedBluetoothDevice {
            id: "dev-lock-1".into(),
            name: "L1".into(),
            paired: true,
            connected: true,
            rssi: Some(-60),
            minor_type: None,
        },
        PairedBluetoothDevice {
            id: "dev-lock-2".into(),
            name: "L2".into(),
            paired: true,
            connected: false,
            rssi: None,
            minor_type: None,
        },
    ];
    assert_eq!(
        sm.evaluate(&cfg, &healthy_one, false, t0 + Duration::from_secs(4)),
        None
    );
    // In All mode, one healthy device prevents lock
    assert_eq!(
        sm.evaluate(&cfg, &healthy_one, false, t0 + Duration::from_secs(6)),
        None
    );

    // Now both weak/lost -> requires consecutive polls AND sustained signal_lost grace (25s).
    assert_eq!(
        sm.evaluate(&cfg, &weak_both, false, t0 + Duration::from_secs(8)),
        None
    );
    assert_eq!(
        sm.evaluate(&cfg, &weak_both, false, t0 + Duration::from_secs(10)),
        None
    );
    assert_eq!(
        sm.evaluate(&cfg, &weak_both, false, t0 + Duration::from_secs(33)),
        Some(ProximityEvent::Lock)
    );

    // When locked, lock-only device being near MUST NOT unlock
    let lock_dev_near = vec![PairedBluetoothDevice {
        id: "dev-lock-1".into(),
        name: "L1".into(),
        paired: true,
        connected: true,
        rssi: Some(-40),
        minor_type: None,
    }];
    assert_eq!(
        sm.evaluate(&cfg, &lock_dev_near, true, t0 + Duration::from_secs(37)),
        None
    );
    assert_eq!(
        sm.evaluate(&cfg, &lock_dev_near, true, t0 + Duration::from_secs(39)),
        None
    );

    // Unlock device inside hysteresis band (-65 < -58) MUST NOT unlock
    let unlock_mid = vec![PairedBluetoothDevice {
        id: "dev-unlock-1".into(),
        name: "U1".into(),
        paired: true,
        connected: true,
        rssi: Some(-65),
        minor_type: None,
    }];
    assert_eq!(
        sm.evaluate(&cfg, &unlock_mid, true, t0 + Duration::from_secs(41)),
        None
    );
    assert_eq!(
        sm.evaluate(&cfg, &unlock_mid, true, t0 + Duration::from_secs(43)),
        None
    );

    // Unlock device >= -58 for 2 polls triggers Unlock
    let unlock_near = vec![PairedBluetoothDevice {
        id: "dev-unlock-1".into(),
        name: "U1".into(),
        paired: true,
        connected: true,
        rssi: Some(-55),
        minor_type: None,
    }];
    assert_eq!(
        sm.evaluate(&cfg, &unlock_near, true, t0 + Duration::from_secs(45)),
        None
    );
    assert_eq!(
        sm.evaluate(&cfg, &unlock_near, true, t0 + Duration::from_secs(47)),
        Some(ProximityEvent::Unlock)
    );

    // Cooldown suppresses immediate repeat unlock
    assert_eq!(
        sm.evaluate(&cfg, &unlock_near, true, t0 + Duration::from_secs(50)),
        None
    );
    assert_eq!(
        sm.evaluate(&cfg, &unlock_near, true, t0 + Duration::from_secs(52)),
        None
    );
    // After 30s cooldown, unlock can fire again
    assert_eq!(
        sm.evaluate(&cfg, &unlock_near, true, t0 + Duration::from_secs(78)),
        None
    );
    assert_eq!(
        sm.evaluate(&cfg, &unlock_near, true, t0 + Duration::from_secs(80)),
        Some(ProximityEvent::Unlock)
    );
}

#[test]
fn ble_companion_security_false_lock_suppression_and_diagnostics() {
    use imcodes_local_automation::ble_proof_client::{
        merge_ble_companion_device, BleCompanionSnapshot, BleScannerState,
    };
    use imcodes_local_automation::bluetooth::{
        BleCompanionPresence, ProximityDeviceVerdict, BLE_COMPANION_DEVICE_ID,
    };

    let cfg = BluetoothProximityConfig {
        enabled: true,
        lock_device_ids: vec!["08:c7:b5:41:69:72".into()],
        unlock_device_ids: vec!["08:c7:b5:41:69:72".into()],
        lock_mode: BtLockMode::Any,
        lock_threshold_dbm: -75,
        unlock_threshold_dbm: -58,
        trigger_on_signal_lost: true,
        consecutive_weak_count: 2,
        consecutive_near_count: 2,
        cooldown_seconds: 30,
        auto_unlock_enabled: true,
        require_device_unlocked: false,
        ..Default::default()
    };
    let mut sm = ProximityStateMachine::new();
    let t0 = Instant::now();

    let idle_iphone = vec![PairedBluetoothDevice {
        id: "08:c7:b5:41:69:72".into(),
        name: "iPhone 16".into(),
        paired: true,
        connected: false,
        rssi: None,
        minor_type: Some("Phone".into()),
    }];
    let connected_blip = vec![PairedBluetoothDevice {
        id: "08:c7:b5:41:69:72".into(),
        name: "iPhone 16".into(),
        paired: true,
        connected: true,
        rssi: None,
        minor_type: Some("Phone".into()),
    }];

    // Single-poll Classic BT Handoff blip MUST NOT arm away-lock.
    assert_eq!(sm.evaluate_with_ble(&cfg, &connected_blip, false, t0, None), None);
    assert!(!sm.is_armed_for_lock());
    assert_eq!(
        sm.evaluate_with_ble(&cfg, &idle_iphone, false, t0 + Duration::from_secs(2), None),
        None
    );
    assert_eq!(
        sm.evaluate_with_ble(&cfg, &idle_iphone, false, t0 + Duration::from_secs(4), None),
        None
    );

    // Two consecutive healthy polls DO arm away-lock.
    assert_eq!(
        sm.evaluate_with_ble(&cfg, &connected_blip, false, t0 + Duration::from_secs(6), None),
        None
    );
    assert!(!sm.is_armed_for_lock());
    assert_eq!(
        sm.evaluate_with_ble(&cfg, &connected_blip, false, t0 + Duration::from_secs(8), None),
        None
    );
    assert!(sm.is_armed_for_lock());

    // Unverified stranger BLE beacon MUST NOT suppress lock or trigger unlock.
    let stranger_ble = BleCompanionPresence {
        seen: true,
        verified: false,
        rssi: Some(-35),
    };
    assert_eq!(
        sm.evaluate_with_ble(&cfg, &idle_iphone, true, t0 + Duration::from_secs(10), Some(stranger_ble)),
        None
    );
    assert_eq!(
        sm.evaluate_with_ble(&cfg, &idle_iphone, true, t0 + Duration::from_secs(12), Some(stranger_ble)),
        None
    );
    let merged_unverified = merge_ble_companion_device(
        idle_iphone.clone(),
        &BleCompanionSnapshot {
            ble_state: BleScannerState::Scanning,
            seen: true,
            rssi: Some(-35),
            verified: false,
            ..Default::default()
        },
        true,
    );
    let companion_row = merged_unverified
        .iter()
        .find(|d| d.id == BLE_COMPANION_DEVICE_ID)
        .expect("companion row exists when pairing secret configured");
    assert!(!companion_row.connected);
    assert_eq!(companion_row.rssi, None);

    // Verified paired BLE companion suppresses Classic BT idle lock while healthy nearby.
    let verified_ble_healthy = BleCompanionPresence {
        seen: true,
        verified: true,
        rssi: Some(-62),
    };
    for step in 0..4 {
        assert_eq!(
            sm.evaluate_with_ble(
                &cfg,
                &idle_iphone,
                false,
                t0 + Duration::from_secs(14 + step * 2),
                Some(verified_ble_healthy),
            ),
            None
        );
    }

    // Verified paired BLE companion with strong RSSI triggers Unlock even with Classic BT idle!
    let verified_ble_near = BleCompanionPresence {
        seen: true,
        verified: true,
        rssi: Some(-48),
    };
    assert_eq!(
        sm.evaluate_with_ble(&cfg, &idle_iphone, true, t0 + Duration::from_secs(24), Some(verified_ble_near)),
        None
    );
    assert_eq!(
        sm.evaluate_with_ble(&cfg, &idle_iphone, true, t0 + Duration::from_secs(26), Some(verified_ble_near)),
        Some(ProximityEvent::Unlock)
    );

    // build_status reflects live telemetry accurately.
    let merged_verified = merge_ble_companion_device(
        idle_iphone,
        &BleCompanionSnapshot {
            ble_state: BleScannerState::Scanning,
            ble_error: None,
            seen: true,
            rssi: Some(-48),
            last_seen_ms: Some(1_700_000_000_000),
            peripheral_name: Some("iPhone 16 BLE".into()),
            verified: true,
            verified_unlocked: Some(true),
        },
        true,
    );
    let diag = sm.build_status(
        &cfg,
        &merged_verified,
        true,
        t0 + Duration::from_secs(30),
        "scanning",
        None,
        true,
        Some(-48),
        Some(1_700_000_000_000),
        true,
        Some("iPhone 16 BLE".into()),
        None,
    );
    assert!(diag.pc_locked);
    assert_eq!(diag.ble_state, "scanning");
    assert!(diag.ble_companion_verified);
    assert_eq!(diag.ble_companion_rssi, Some(-48));
    assert_eq!(diag.cooldown_remaining_sec, 26);
    assert_eq!(diag.devices.len(), 1);
    // Scoped BLE companion is verified & near (-48 >= -58), so iPhone diagnostics match state machine.
    assert_eq!(diag.devices[0].verdict, ProximityDeviceVerdict::Near);
    assert!(diag.devices[0].connected);
    assert_eq!(diag.devices[0].rssi, Some(-48));

    // Config JSON round-trip preserves bluetooth.enabled and bluetooth.requireDeviceUnlocked.
    let mut disk_cfg = LocalAutomationConfig::default();
    disk_cfg.bluetooth.enabled = true;
    disk_cfg.bluetooth.require_device_unlocked = true;
    let json = serde_json::to_string(&disk_cfg).unwrap();
    let roundtrip: LocalAutomationConfig = serde_json::from_str(&json).unwrap();
    assert!(roundtrip.bluetooth.enabled);
    assert!(roundtrip.bluetooth.require_device_unlocked);
}

#[tokio::test]
async fn ble_scoping_any_mode_arming_classic_errors_and_source_bound_unlock_proof() {
    use imcodes_local_automation::bluetooth::{
        BleCompanionPresence, ProximityEvaluation, ProximityUnlockSource, BLE_COMPANION_DEVICE_ID,
    };
    use imcodes_local_automation::config::PhonePlatform;
    use imcodes_local_automation::phone::PhoneDeviceInfo;
    use imcodes_local_automation::unlock_proof::{
        verify_device_unlocked_for_source, BleUnlockProofVerifier, BoxFuture, UnlockGateResult,
        UnlockProofOutcome, UsbUnlockVerifier, PROXIMITY_SECRET_LEN,
    };

    let t0 = Instant::now();
    let verified_ble_near = BleCompanionPresence {
        seen: true,
        verified: true,
        rssi: Some(-42),
    };

    // 1. BLE companion MUST NOT override unrelated devices (watch / missing arbitrary ID).
    let watch_only_cfg = BluetoothProximityConfig {
        enabled: true,
        lock_device_ids: vec!["aa:bb:watch".into()],
        unlock_device_ids: vec!["aa:bb:watch".into()],
        lock_mode: BtLockMode::Any,
        lock_threshold_dbm: -75,
        unlock_threshold_dbm: -58,
        trigger_on_signal_lost: true,
        consecutive_weak_count: 1,
        consecutive_near_count: 1,
        cooldown_seconds: 0,
        auto_unlock_enabled: true,
        ..Default::default()
    };
    let watch_lost = vec![PairedBluetoothDevice {
        id: "aa:bb:watch".into(),
        name: "Pixel Watch".into(),
        paired: true,
        connected: false,
        rssi: None,
        minor_type: Some("Watch".into()),
    }];
    let mut sm_watch = ProximityStateMachine::new();
    assert_eq!(
        sm_watch.evaluate_poll(&watch_only_cfg, &watch_lost, true, true, t0, Some(verified_ble_near)),
        None
    );

    // 2. Any-mode arming streak resets on mixed (healthy + weak) poll:
    //    healthy -> mixed -> healthy MUST NOT arm!
    let two_dev_any_cfg = BluetoothProximityConfig {
        enabled: true,
        lock_device_ids: vec!["d1".into(), "d2".into()],
        lock_mode: BtLockMode::Any,
        lock_threshold_dbm: -75,
        unlock_threshold_dbm: -58,
        trigger_on_signal_lost: true,
        consecutive_weak_count: 2,
        cooldown_seconds: 0,
        ..Default::default()
    };
    let both_healthy = vec![
        PairedBluetoothDevice { id: "d1".into(), name: "W1".into(), paired: true, connected: true, rssi: Some(-60), minor_type: Some("Watch".into()) },
        PairedBluetoothDevice { id: "d2".into(), name: "W2".into(), paired: true, connected: true, rssi: Some(-60), minor_type: Some("Watch".into()) },
    ];
    let mixed = vec![
        PairedBluetoothDevice { id: "d1".into(), name: "W1".into(), paired: true, connected: true, rssi: Some(-60), minor_type: Some("Watch".into()) },
        PairedBluetoothDevice { id: "d2".into(), name: "W2".into(), paired: true, connected: true, rssi: Some(-85), minor_type: Some("Watch".into()) },
    ];
    let mut sm_any = ProximityStateMachine::new();
    assert_eq!(sm_any.evaluate_poll(&two_dev_any_cfg, &both_healthy, true, false, t0, None), None);
    assert!(!sm_any.is_armed_for_lock());
    assert_eq!(sm_any.evaluate_poll(&two_dev_any_cfg, &mixed, true, false, t0 + Duration::from_secs(2), None), None);
    assert!(!sm_any.is_armed_for_lock());
    assert_eq!(sm_any.evaluate_poll(&two_dev_any_cfg, &both_healthy, true, false, t0 + Duration::from_secs(4), None), None);
    assert!(!sm_any.is_armed_for_lock(), "gap in healthy polls must reset arming streak");
    assert_eq!(sm_any.evaluate_poll(&two_dev_any_cfg, &both_healthy, true, false, t0 + Duration::from_secs(6), None), None);
    assert!(sm_any.is_armed_for_lock());

    // 3. Classic enumeration failure MUST NOT advance Classic streaks (neither arming nor locking).
    let mut sm_err = ProximityStateMachine::new();
    let one_watch_cfg = BluetoothProximityConfig {
        enabled: true,
        lock_device_ids: vec!["d1".into()],
        lock_mode: BtLockMode::Any,
        lock_threshold_dbm: -75,
        unlock_threshold_dbm: -58,
        trigger_on_signal_lost: true,
        consecutive_weak_count: 2,
        cooldown_seconds: 0,
        ..Default::default()
    };
    let one_healthy = vec![PairedBluetoothDevice {
        id: "d1".into(),
        name: "W1".into(),
        paired: true,
        connected: true,
        rssi: Some(-60),
        minor_type: Some("Watch".into()),
    }];
    let one_weak = vec![PairedBluetoothDevice {
        id: "d1".into(),
        name: "W1".into(),
        paired: true,
        connected: false,
        rssi: None,
        minor_type: Some("Watch".into()),
    }];
    assert_eq!(sm_err.evaluate_poll(&one_watch_cfg, &one_healthy, true, false, t0, None), None);
    assert_eq!(sm_err.evaluate_poll(&one_watch_cfg, &one_healthy, true, false, t0 + Duration::from_secs(2), None), None);
    assert!(sm_err.is_armed_for_lock());
    assert_eq!(sm_err.evaluate_poll(&one_watch_cfg, &one_weak, false, false, t0 + Duration::from_secs(4), None), None);
    assert_eq!(sm_err.evaluate_poll(&one_watch_cfg, &one_weak, false, false, t0 + Duration::from_secs(6), None), None);

    // 4. BLE-triggered unlock preserves BleCompanion source and cannot be bypassed by an unlocked USB Android phone.
    let ble_unlock_cfg = BluetoothProximityConfig {
        enabled: true,
        unlock_device_ids: vec![BLE_COMPANION_DEVICE_ID.into(), "usb-android-id".into()],
        lock_threshold_dbm: -75,
        unlock_threshold_dbm: -58,
        consecutive_near_count: 1,
        cooldown_seconds: 0,
        auto_unlock_enabled: true,
        require_device_unlocked: true,
        ..Default::default()
    };
    let mut sm_ble = ProximityStateMachine::new();
    let eval = sm_ble.evaluate_poll(&ble_unlock_cfg, &[], true, true, t0, Some(verified_ble_near));
    assert_eq!(eval, Some(ProximityEvaluation::Unlock(ProximityUnlockSource::BleCompanion)));

    struct UnlockedUsb;
    impl UsbUnlockVerifier for UnlockedUsb {
        fn check_phone_unlocked<'a>(&'a self, _p: &'a PhoneDeviceInfo, _t: Duration) -> BoxFuture<'a, Option<bool>> {
            Box::pin(async { Some(true) })
        }
    }
    struct LockedBle;
    impl BleUnlockProofVerifier for LockedBle {
        fn verify_unlocked<'a>(&'a self, _s: &'a [u8; PROXIMITY_SECRET_LEN], _t: Duration) -> BoxFuture<'a, UnlockProofOutcome> {
            Box::pin(async { UnlockProofOutcome::PhoneLocked })
        }
    }
    let usb_phone = vec![PhoneDeviceInfo {
        platform: PhonePlatform::Android,
        id: "usb-android-id".into(),
        name: "USB Android".into(),
        connected: true,
        status: None,
        os_version: None,
        capabilities: vec![],
    }];
    let secret = [5u8; PROXIMITY_SECRET_LEN];
    let gate = verify_device_unlocked_for_source(
        &ble_unlock_cfg,
        &[],
        &usb_phone,
        Some(&secret),
        &UnlockedUsb,
        &LockedBle,
        None,
        false, // BLE source forbids unrelated USB fast path
    )
    .await;
    assert_eq!(gate, UnlockGateResult::BlockedPhoneLocked);

    // 5. Headphones MUST NOT match legacy phone fallback (neither minorType nor name).
    use imcodes_local_automation::bluetooth::device_allows_ble_companion_fallback;
    let headphones_minor = PairedBluetoothDevice {
        id: "aa:bb:hp1".into(),
        name: "Studio Cans".into(),
        paired: true,
        connected: false,
        rssi: None,
        minor_type: Some("Headphones".into()),
    };
    let headphones_name = PairedBluetoothDevice {
        id: "aa:bb:hp2".into(),
        name: "Bluetooth Headphones".into(),
        paired: true,
        connected: false,
        rssi: None,
        minor_type: None,
    };
    let legacy_iphone_no_minor = PairedBluetoothDevice {
        id: "08:c7:b5:41:69:72".into(),
        name: "KOCA’s iPhone 16".into(),
        paired: true,
        connected: false,
        rssi: None,
        minor_type: None,
    };
    assert!(!device_allows_ble_companion_fallback(&headphones_minor.id, Some(&headphones_minor)));
    assert!(!device_allows_ble_companion_fallback(&headphones_name.id, Some(&headphones_name)));
    assert!(device_allows_ble_companion_fallback(&legacy_iphone_no_minor.id, Some(&legacy_iphone_no_minor)));
    assert!(device_allows_ble_companion_fallback(BLE_COMPANION_DEVICE_ID, None));

    // 6. All-mode denominator during Classic error: unknown Classic device stays in `considered`,
    //    so a weak BLE companion alone MUST NOT lock!
    let all_hp_ble_cfg = BluetoothProximityConfig {
        enabled: true,
        lock_device_ids: vec![headphones_minor.id.clone(), BLE_COMPANION_DEVICE_ID.into()],
        lock_mode: BtLockMode::All,
        lock_threshold_dbm: -75,
        unlock_threshold_dbm: -58,
        trigger_on_signal_lost: true,
        consecutive_weak_count: 2,
        cooldown_seconds: 0,
        ..Default::default()
    };
    let hp_healthy = vec![PairedBluetoothDevice {
        connected: true,
        rssi: Some(-60),
        ..headphones_minor.clone()
    }];
    let ble_healthy = BleCompanionPresence { seen: true, verified: true, rssi: Some(-60) };
    let ble_weak = BleCompanionPresence { seen: true, verified: true, rssi: Some(-90) };
    let mut sm_all = ProximityStateMachine::new();
    assert_eq!(sm_all.evaluate_poll(&all_hp_ble_cfg, &hp_healthy, true, false, t0, Some(ble_healthy)), None);
    assert_eq!(sm_all.evaluate_poll(&all_hp_ble_cfg, &hp_healthy, true, false, t0 + Duration::from_secs(2), Some(ble_healthy)), None);
    assert!(sm_all.is_armed_for_lock());
    assert_eq!(sm_all.evaluate_poll(&all_hp_ble_cfg, &[], false, false, t0 + Duration::from_secs(4), Some(ble_weak)), None);
    assert_eq!(sm_all.evaluate_poll(&all_hp_ble_cfg, &[], false, false, t0 + Duration::from_secs(6), Some(ble_weak)), None);

    // 7. Unknown Classic poll resets incomplete arming streak: healthy -> unknown -> healthy MUST NOT arm.
    let mut sm_unk = ProximityStateMachine::new();
    assert_eq!(sm_unk.evaluate_poll(&one_watch_cfg, &one_healthy, true, false, t0, None), None);
    assert!(!sm_unk.is_armed_for_lock());
    assert_eq!(sm_unk.evaluate_poll(&one_watch_cfg, &[], false, false, t0 + Duration::from_secs(2), None), None);
    assert!(!sm_unk.is_armed_for_lock());
    assert_eq!(sm_unk.evaluate_poll(&one_watch_cfg, &one_healthy, true, false, t0 + Duration::from_secs(4), None), None);
    assert!(!sm_unk.is_armed_for_lock(), "unknown poll must reset arming streak");
    assert_eq!(sm_unk.evaluate_poll(&one_watch_cfg, &one_healthy, true, false, t0 + Duration::from_secs(6), None), None);
    assert!(sm_unk.is_armed_for_lock());

    // 8. Incomplete Linux paired-device poll (info timeout before querying all devices) MUST return Err
    //    so main loop passes classic_poll_ok=false instead of treating unqueried rows as disconnected.
    use imcodes_local_automation::bluetooth::{finalize_linux_paired_poll, parse_linux_paired_devices};
    let linux_devices = parse_linux_paired_devices("Device AA:BB:CC:DD:EE:FF My Watch\n");
    assert!(!linux_devices[0].connected, "initial parsed rows default to connected=false");
    let incomplete_res = finalize_linux_paired_poll(
        linux_devices.clone(),
        Some("bluetoothctl info timed out before querying paired device aa:bb:cc:dd:ee:ff".into()),
    );
    assert!(incomplete_res.is_err(), "incomplete Linux poll must fail closed");
    assert!(finalize_linux_paired_poll(linux_devices, None).is_ok());

    let mut sm_linux = ProximityStateMachine::new();
    let linux_watch_cfg = BluetoothProximityConfig {
        enabled: true,
        lock_device_ids: vec!["aa:bb:cc:dd:ee:ff".into()],
        lock_threshold_dbm: -75,
        unlock_threshold_dbm: -58,
        trigger_on_signal_lost: true,
        consecutive_weak_count: 2,
        cooldown_seconds: 0,
        ..Default::default()
    };
    let linux_healthy = vec![PairedBluetoothDevice {
        id: "aa:bb:cc:dd:ee:ff".into(),
        name: "My Watch".into(),
        paired: true,
        connected: true,
        rssi: Some(-55),
        minor_type: None,
    }];
    assert_eq!(sm_linux.evaluate_poll(&linux_watch_cfg, &linux_healthy, true, false, t0, None), None);
    assert_eq!(sm_linux.evaluate_poll(&linux_watch_cfg, &linux_healthy, true, false, t0 + Duration::from_secs(2), None), None);
    assert!(sm_linux.is_armed_for_lock());
    let classic_poll_ok = incomplete_res.is_ok();
    assert!(!classic_poll_ok);
    assert_eq!(sm_linux.evaluate_poll(&linux_watch_cfg, &[], classic_poll_ok, false, t0 + Duration::from_secs(4), None), None);
    assert_eq!(sm_linux.evaluate_poll(&linux_watch_cfg, &[], classic_poll_ok, false, t0 + Duration::from_secs(6), None), None);
    assert_eq!(sm_linux.evaluate_poll(&linux_watch_cfg, &[], classic_poll_ok, false, t0 + Duration::from_secs(8), None), None);
}

#[test]
fn macos_disconnected_paired_device_uses_live_rssi_and_rejects_unpaired() {
    use imcodes_local_automation::bluetooth::{
        ProximityDeviceVerdict, ProximityEvaluation, ProximityUnlockSource,
    };

    let cfg = BluetoothProximityConfig {
        enabled: true,
        lock_device_ids: vec!["08:c7:b5:41:69:72".into()],
        unlock_device_ids: vec!["08:c7:b5:41:69:72".into()],
        lock_mode: BtLockMode::Any,
        lock_threshold_dbm: -75,
        unlock_threshold_dbm: -58,
        trigger_on_signal_lost: true,
        consecutive_weak_count: 2,
        consecutive_near_count: 2,
        cooldown_seconds: 0,
        auto_unlock_enabled: true,
        ..Default::default()
    };
    let t0 = Instant::now();
    let mut sm = ProximityStateMachine::new();

    // Unpaired device with very strong RSSI must stay strictly ignored.
    let unpaired_strong = vec![PairedBluetoothDevice {
        id: "08:c7:b5:41:69:72".into(),
        name: "Rogue iPhone".into(),
        paired: false,
        connected: false,
        rssi: Some(-30),
        minor_type: Some("Phone".into()),
    }];
    assert_eq!(sm.evaluate_poll(&cfg, &unpaired_strong, true, false, t0, None), None);
    assert_eq!(sm.evaluate_poll(&cfg, &unpaired_strong, true, false, t0 + Duration::from_secs(2), None), None);
    assert!(!sm.is_armed_for_lock());
    assert_eq!(sm.evaluate_poll(&cfg, &unpaired_strong, true, true, t0 + Duration::from_secs(4), None), None);
    assert_eq!(sm.evaluate_poll(&cfg, &unpaired_strong, true, true, t0 + Duration::from_secs(6), None), None);
    let diag_unpaired = sm.build_status(&cfg, &unpaired_strong, false, t0 + Duration::from_secs(6), "scanning", None, false, None, None, false, None, None);
    assert_eq!(diag_unpaired.devices[0].verdict, ProximityDeviceVerdict::Unpaired);

    // Paired macOS iPhone under device_not_connected with live healthy RSSI (-67 >= -75):
    // arms away-lock after 2 polls, reports Healthy (never Lost), keeps connected=false truthful,
    // and never triggers a false lock even when BLE companion is absent/unverified.
    let disconnected_healthy = vec![PairedBluetoothDevice {
        id: "08:c7:b5:41:69:72".into(),
        name: "KOCA's iPhone 16".into(),
        paired: true,
        connected: false,
        rssi: Some(-67),
        minor_type: Some("Phone".into()),
    }];
    assert_eq!(sm.evaluate_poll(&cfg, &disconnected_healthy, true, false, t0 + Duration::from_secs(8), None), None);
    assert!(!sm.is_armed_for_lock());
    assert_eq!(sm.evaluate_poll(&cfg, &disconnected_healthy, true, false, t0 + Duration::from_secs(10), None), None);
    assert!(sm.is_armed_for_lock());
    for step in 0..4 {
        assert_eq!(
            sm.evaluate_poll(&cfg, &disconnected_healthy, true, false, t0 + Duration::from_secs(12 + step * 2), None),
            None
        );
    }
    let diag_healthy = sm.build_status(&cfg, &disconnected_healthy, false, t0 + Duration::from_secs(20), "unavailable", None, false, None, None, false, None, None);
    assert_eq!(diag_healthy.devices[0].verdict, ProximityDeviceVerdict::Healthy);
    assert!(!diag_healthy.devices[0].connected);
    assert_eq!(diag_healthy.devices[0].rssi, Some(-67));

    // Weak live RSSI (-82 < -75) while connected=false reports Weak (not Lost) and locks after 2 polls.
    let disconnected_weak = vec![PairedBluetoothDevice {
        id: "08:c7:b5:41:69:72".into(),
        name: "KOCA's iPhone 16".into(),
        paired: true,
        connected: false,
        rssi: Some(-82),
        minor_type: Some("Phone".into()),
    }];
    let diag_weak = sm.build_status(&cfg, &disconnected_weak, false, t0 + Duration::from_secs(22), "unavailable", None, false, None, None, false, None, None);
    assert_eq!(diag_weak.devices[0].verdict, ProximityDeviceVerdict::Weak);
    assert_eq!(sm.evaluate_poll(&cfg, &disconnected_weak, true, false, t0 + Duration::from_secs(22), None), None);
    assert_eq!(
        sm.evaluate_poll(&cfg, &disconnected_weak, true, false, t0 + Duration::from_secs(24), None),
        Some(ProximityEvaluation::Lock)
    );

    // Near live RSSI (-52 >= -58) while connected=false and locked triggers Classic unlock and reports Near.
    let disconnected_near = vec![PairedBluetoothDevice {
        id: "08:c7:b5:41:69:72".into(),
        name: "KOCA's iPhone 16".into(),
        paired: true,
        connected: false,
        rssi: Some(-52),
        minor_type: Some("Phone".into()),
    }];
    let diag_near = sm.build_status(&cfg, &disconnected_near, true, t0 + Duration::from_secs(26), "unavailable", None, false, None, None, false, None, None);
    assert_eq!(diag_near.devices[0].verdict, ProximityDeviceVerdict::Near);
    assert!(!diag_near.devices[0].connected);
    assert_eq!(sm.evaluate_poll(&cfg, &disconnected_near, true, true, t0 + Duration::from_secs(26), None), None);
    assert_eq!(
        sm.evaluate_poll(&cfg, &disconnected_near, true, true, t0 + Duration::from_secs(28), None),
        Some(ProximityEvaluation::Unlock(ProximityUnlockSource::Classic("08:c7:b5:41:69:72".into())))
    );

    // Connected with rssi=None stays IdleNoRssi / Healthy and never false-locks.
    let connected_no_rssi = vec![PairedBluetoothDevice {
        id: "08:c7:b5:41:69:72".into(),
        name: "Desk Trackpad".into(),
        paired: true,
        connected: true,
        rssi: None,
        minor_type: Some("Trackpad".into()),
    }];
    let diag_idle = sm.build_status(&cfg, &connected_no_rssi, false, t0 + Duration::from_secs(30), "unavailable", None, false, None, None, false, None, None);
    assert_eq!(diag_idle.devices[0].verdict, ProximityDeviceVerdict::IdleNoRssi);
    assert_eq!(sm.evaluate_poll(&cfg, &connected_no_rssi, true, false, t0 + Duration::from_secs(30), None), None);
    assert_eq!(sm.evaluate_poll(&cfg, &connected_no_rssi, true, false, t0 + Duration::from_secs(32), None), None);
    assert!(sm.is_armed_for_lock());

    // Disconnected AND rssi=None reports Lost and locks only after sustained signal_lost grace (25s).
    let disconnected_lost = vec![PairedBluetoothDevice {
        id: "08:c7:b5:41:69:72".into(),
        name: "KOCA's iPhone 16".into(),
        paired: true,
        connected: false,
        rssi: None,
        minor_type: Some("Phone".into()),
    }];
    let diag_lost = sm.build_status(&cfg, &disconnected_lost, false, t0 + Duration::from_secs(34), "unavailable", None, false, None, None, false, None, None);
    assert_eq!(diag_lost.devices[0].verdict, ProximityDeviceVerdict::Lost);
    assert_eq!(sm.evaluate_poll(&cfg, &disconnected_lost, true, false, t0 + Duration::from_secs(34), None), None);
    assert_eq!(sm.evaluate_poll(&cfg, &disconnected_lost, true, false, t0 + Duration::from_secs(36), None), None);
    assert_eq!(
        sm.evaluate_poll(&cfg, &disconnected_lost, true, false, t0 + Duration::from_secs(59), None),
        Some(ProximityEvaluation::Lock)
    );
}

#[test]
fn post_unlock_grace_cooldown_gates_away_lock_and_reports_remaining_seconds() {
    use imcodes_local_automation::bluetooth::ProximityEvaluation;

    let cfg = BluetoothProximityConfig {
        enabled: true,
        lock_device_ids: vec!["08:c7:b5:41:69:72".into()],
        unlock_device_ids: vec!["08:c7:b5:41:69:72".into()],
        lock_mode: BtLockMode::Any,
        lock_threshold_dbm: -75,
        unlock_threshold_dbm: -58,
        trigger_on_signal_lost: true,
        consecutive_weak_count: 2,
        consecutive_near_count: 1,
        cooldown_seconds: 30,
        auto_unlock_enabled: true,
        ..Default::default()
    };
    let t0 = Instant::now();
    let healthy = vec![PairedBluetoothDevice {
        id: "08:c7:b5:41:69:72".into(),
        name: "KOCA's iPhone 16".into(),
        paired: true,
        connected: false,
        rssi: Some(-67),
        minor_type: Some("Phone".into()),
    }];
    let weak = vec![PairedBluetoothDevice {
        id: "08:c7:b5:41:69:72".into(),
        name: "KOCA's iPhone 16".into(),
        paired: true,
        connected: false,
        rssi: Some(-85),
        minor_type: Some("Phone".into()),
    }];

    let mut sm = ProximityStateMachine::new();
    // Manual unlock at t0 starts the 30s post-unlock grace period for away-lock.
    sm.notify_screen_unlocked_at(t0);
    assert_eq!(sm.cooldown_remaining_sec(&cfg, false, t0 + Duration::from_secs(10)), 20);
    // Locked-screen cooldown stays independent (tracks last_unlock_at, not last_unlocked_at).
    assert_eq!(sm.cooldown_remaining_sec(&cfg, true, t0 + Duration::from_secs(10)), 0);

    // Arm away-lock during cooldown, then observe weak polls before cooldown ends -> suppressed.
    assert_eq!(sm.evaluate_poll(&cfg, &healthy, true, false, t0 + Duration::from_secs(2), None), None);
    assert_eq!(sm.evaluate_poll(&cfg, &healthy, true, false, t0 + Duration::from_secs(4), None), None);
    assert!(sm.is_armed_for_lock());
    assert_eq!(sm.evaluate_poll(&cfg, &weak, true, false, t0 + Duration::from_secs(20), None), None);
    assert_eq!(sm.evaluate_poll(&cfg, &weak, true, false, t0 + Duration::from_secs(29), None), None);
    assert_eq!(sm.cooldown_remaining_sec(&cfg, false, t0 + Duration::from_secs(29)), 1);

    // Once grace cooldown expires, weak polls count normally and trigger Lock.
    assert_eq!(sm.cooldown_remaining_sec(&cfg, false, t0 + Duration::from_secs(30)), 0);
    assert_eq!(sm.evaluate_poll(&cfg, &weak, true, false, t0 + Duration::from_secs(30), None), None);
    assert_eq!(
        sm.evaluate_poll(&cfg, &weak, true, false, t0 + Duration::from_secs(32), None),
        Some(ProximityEvaluation::Lock)
    );

    // notify_screen_locked clears last_unlocked_at.
    sm.notify_screen_unlocked_at(t0 + Duration::from_secs(40));
    assert_eq!(sm.cooldown_remaining_sec(&cfg, false, t0 + Duration::from_secs(45)), 25);
    sm.notify_screen_locked();
    // Only last_lock_at (at t0 + 32s) remains -> 17s left at t0 + 45s.
    assert_eq!(sm.cooldown_remaining_sec(&cfg, false, t0 + Duration::from_secs(45)), 17);

    // cooldown_seconds=0 imposes zero delay after notify_screen_unlocked_at.
    let zero_cfg = BluetoothProximityConfig { cooldown_seconds: 0, ..cfg };
    sm.notify_screen_unlocked_at(t0 + Duration::from_secs(50));
    assert_eq!(sm.cooldown_remaining_sec(&zero_cfg, false, t0 + Duration::from_secs(50)), 0);
}
