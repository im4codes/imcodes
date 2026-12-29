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

    // Now both weak/lost -> requires 2 consecutive polls
    assert_eq!(
        sm.evaluate(&cfg, &weak_both, false, t0 + Duration::from_secs(8)),
        None
    );
    assert_eq!(
        sm.evaluate(&cfg, &weak_both, false, t0 + Duration::from_secs(10)),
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
        sm.evaluate(&cfg, &lock_dev_near, true, t0 + Duration::from_secs(12)),
        None
    );
    assert_eq!(
        sm.evaluate(&cfg, &lock_dev_near, true, t0 + Duration::from_secs(14)),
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
        sm.evaluate(&cfg, &unlock_mid, true, t0 + Duration::from_secs(16)),
        None
    );
    assert_eq!(
        sm.evaluate(&cfg, &unlock_mid, true, t0 + Duration::from_secs(18)),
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
        sm.evaluate(&cfg, &unlock_near, true, t0 + Duration::from_secs(20)),
        None
    );
    assert_eq!(
        sm.evaluate(&cfg, &unlock_near, true, t0 + Duration::from_secs(22)),
        Some(ProximityEvent::Unlock)
    );

    // Cooldown suppresses immediate repeat unlock
    assert_eq!(
        sm.evaluate(&cfg, &unlock_near, true, t0 + Duration::from_secs(25)),
        None
    );
    assert_eq!(
        sm.evaluate(&cfg, &unlock_near, true, t0 + Duration::from_secs(27)),
        None
    );
    // After 30s cooldown, unlock can fire again
    assert_eq!(
        sm.evaluate(&cfg, &unlock_near, true, t0 + Duration::from_secs(53)),
        None
    );
    assert_eq!(
        sm.evaluate(&cfg, &unlock_near, true, t0 + Duration::from_secs(55)),
        Some(ProximityEvent::Unlock)
    );
}
