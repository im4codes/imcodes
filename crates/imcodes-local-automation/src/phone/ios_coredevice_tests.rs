use super::*;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::sync::Notify;

#[test]
fn capability_mapping_reports_coredevice_screenshot_and_hid() {
    let full = CoreDeviceCaps {
        has_screencapture: true,
        has_hid_universal: true,
        has_hid_indigo: true,
        has_display_service: true,
        has_orientation_service: true,
        has_device_info: true,
        ..Default::default()
    };
    let list = full.to_capability_strings();
    assert!(list.contains(&"ocr".to_string()));
    assert!(list.contains(&"coredevice_screenshot".to_string()));
    assert!(list.contains(&"coredevice_hid".to_string()));
    assert!(list.contains(&"swipe".to_string()));
    assert!(list.contains(&"tap".to_string()));

    let indigo_only = CoreDeviceCaps {
        has_hid_indigo: true,
        ..Default::default()
    };
    assert!(indigo_only.has_hid());
    assert_eq!(
        indigo_only.to_capability_strings(),
        vec!["coredevice_hid", "swipe", "tap"]
    );

    let empty = CoreDeviceCaps::default();
    assert!(!empty.has_hid());
    assert!(empty.to_capability_strings().is_empty());
}

#[test]
fn parses_four_way_deviceinfo_orientation_tokens() {
    let cases = [
        ("rot0", ScreenOrientation::Portrait),
        ("portrait", ScreenOrientation::Portrait),
        ("rot90", ScreenOrientation::LandscapeRight),
        ("landscapeRight", ScreenOrientation::LandscapeRight),
        ("rot180", ScreenOrientation::PortraitUpsideDown),
        ("portraitUpsideDown", ScreenOrientation::PortraitUpsideDown),
        ("rot270", ScreenOrientation::LandscapeLeft),
        ("landscapeLeft", ScreenOrientation::LandscapeLeft),
    ];
    for (token, expected) in cases {
        let payload = serde_json::json!({
            "displays": [
                { "primary": false, "currentOrientation": "rot0" },
                { "primary": true, "currentOrientation": token }
            ]
        });
        assert_eq!(
            parse_deviceinfo_orientation_json(&payload),
            Some(expected),
            "token={token}"
        );
    }

    let fallback = serde_json::json!({
        "displays": [],
        "orientation": {
            "currentDeviceNonFlatOrientation": "landscapeRight",
            "currentDeviceOrientation": "portrait"
        }
    });
    assert_eq!(
        parse_deviceinfo_orientation_json(&fallback),
        Some(ScreenOrientation::LandscapeRight)
    );
    let fallback_second = serde_json::json!({
        "orientation": {
            "currentDeviceNonFlatOrientation": "faceUp",
            "currentDeviceOrientation": "portraitUpsideDown"
        }
    });
    assert_eq!(
        parse_deviceinfo_orientation_json(&fallback_second),
        Some(ScreenOrientation::PortraitUpsideDown)
    );
    assert_eq!(
        parse_deviceinfo_orientation_json(&serde_json::json!({})),
        None
    );
}

#[test]
fn orientation_cache_prevents_png_from_starving_four_way_deviceinfo() {
    let t0 = Instant::now();
    let ttl = Duration::from_secs(5);

    // Coarse PNG-only cache must NOT satisfy gesture resolution when deviceinfo is advertised.
    let mut cache = OrientationCache {
        orientation: ScreenOrientation::LandscapeLeft,
        portrait_size: (390, 844),
        exact_four_way: false,
        updated_at: t0,
    };
    assert!(!cache.is_fresh_for_gesture(true, t0 + Duration::from_secs(1), ttl));
    assert!(cache.is_fresh_for_gesture(false, t0 + Duration::from_secs(1), ttl));

    // Exact 4-way reading IS fresh within TTL, and a matching PNG capture must NOT refresh TTL
    // or overwrite LandscapeRight with coarse LandscapeLeft.
    cache.orientation = ScreenOrientation::LandscapeRight;
    cache.exact_four_way = true;
    cache.updated_at = t0;
    let t3 = t0 + Duration::from_secs(3);
    cache.record_png(2532, 1170, t3, ttl);
    assert_eq!(cache.orientation, ScreenOrientation::LandscapeRight);
    assert!(cache.exact_four_way);
    assert_eq!(cache.updated_at, t0);
    assert!(cache.is_fresh_for_gesture(true, t0 + Duration::from_secs(4), ttl));
    assert!(!cache.is_fresh_for_gesture(true, t0 + Duration::from_secs(6), ttl));

    // A portrait/landscape flip invalidates the stale exact 4-way orientation immediately.
    let t2 = t0 + Duration::from_secs(2);
    cache.record_png(1170, 2532, t2, ttl);
    assert_eq!(cache.orientation, ScreenOrientation::Portrait);
    assert!(!cache.exact_four_way);
    assert_eq!(cache.updated_at, t2);
    assert!(!cache.is_fresh_for_gesture(true, t2 + Duration::from_millis(500), ttl));
}

#[tokio::test]
async fn device_slots_serialize_same_udid_and_parallelize_distinct_udids() {
    let map: DeviceSlotMap<u64> = DeviceSlotMap::new();

    // Same UDID: task B must wait until task A drops the slot guard, and reuse A's session.
    let active = Arc::new(AtomicUsize::new(0));
    let max_active = Arc::new(AtomicUsize::new(0));
    let entered_a = Arc::new(Notify::new());
    let release_a = Arc::new(Notify::new());

    let map_a = map.clone();
    let active_a = active.clone();
    let max_a = max_active.clone();
    let entered_a_tx = entered_a.clone();
    let release_a_rx = release_a.clone();
    let task_a = tokio::spawn(async move {
        let slot = map_a.slot("udid-same").await;
        let mut guard = slot.lock().await;
        let cur = active_a.fetch_add(1, Ordering::SeqCst) + 1;
        max_a.fetch_max(cur, Ordering::SeqCst);
        *guard = Some(42);
        entered_a_tx.notify_one();
        release_a_rx.notified().await;
        active_a.fetch_sub(1, Ordering::SeqCst);
        *guard
    });

    entered_a.notified().await;

    let map_b = map.clone();
    let active_b = active.clone();
    let max_b = max_active.clone();
    let b_acquired = Arc::new(AtomicBool::new(false));
    let b_acquired_flag = b_acquired.clone();
    let task_b = tokio::spawn(async move {
        let slot = map_b.slot("udid-same").await;
        let guard = slot.lock().await;
        b_acquired_flag.store(true, Ordering::SeqCst);
        let cur = active_b.fetch_add(1, Ordering::SeqCst) + 1;
        max_b.fetch_max(cur, Ordering::SeqCst);
        let seen = *guard;
        active_b.fetch_sub(1, Ordering::SeqCst);
        seen
    });

    tokio::time::sleep(Duration::from_millis(40)).await;
    assert!(
        !b_acquired.load(Ordering::SeqCst),
        "second caller on the same UDID must wait for the in-flight slot"
    );

    release_a.notify_one();
    assert_eq!(task_a.await.unwrap(), Some(42));
    assert_eq!(task_b.await.unwrap(), Some(42));
    assert_eq!(max_active.load(Ordering::SeqCst), 1);

    // Distinct UDIDs: locking udid-1 must NOT block udid-2.
    let slot_1 = map.slot("udid-1").await;
    let guard_1 = slot_1.lock().await;
    let slot_2 = map.slot("udid-2").await;
    let guard_2 = tokio::time::timeout(Duration::from_millis(200), slot_2.lock())
        .await
        .expect("locking distinct UDID must not block behind udid-1");
    drop(guard_2);
    drop(guard_1);
}

#[tokio::test]
async fn evict_expired_skips_busy_slot_and_prunes_empty_unused_slots() {
    let map: DeviceSlotMap<Instant> = DeviceSlotMap::new();
    let now = Instant::now();
    let stale_ts = now - Duration::from_secs(120);
    let fresh_ts = now - Duration::from_secs(5);

    {
        let s = map.slot("busy").await;
        *s.lock().await = Some(stale_ts);
    }
    {
        let s = map.slot("idle-stale").await;
        *s.lock().await = Some(stale_ts);
    }
    {
        let s = map.slot("idle-fresh").await;
        *s.lock().await = Some(fresh_ts);
    }
    // Empty slot with no external holder must be pruned.
    let _ = map.slot("empty-unused").await;
    // Empty slot with an active external holder MUST NOT be pruned (protects single-flight).
    let held_empty_slot = map.slot("empty-in-flight").await;

    let busy_slot = map.slot("busy").await;
    let busy_guard = busy_slot.lock().await;

    let evicted = tokio::time::timeout(
        Duration::from_millis(200),
        map.take_expired(|ts| now.saturating_duration_since(*ts) >= IDLE_SESSION_TTL),
    )
    .await
    .expect("evict_expired must not block on busy slot");
    assert_eq!(evicted.len(), 1);
    assert_eq!(evicted[0], stale_ts);

    // Busy slot still intact while held.
    assert_eq!(*busy_guard, Some(stale_ts));
    drop(busy_guard);
    drop(busy_slot);

    let keys: Vec<String> = map
        .snapshot_slots()
        .await
        .into_iter()
        .map(|(k, _)| k)
        .collect();
    assert!(keys.contains(&"busy".to_string()));
    assert!(keys.contains(&"idle-fresh".to_string()));
    assert!(keys.contains(&"empty-in-flight".to_string()));
    assert!(!keys.contains(&"idle-stale".to_string()));
    assert!(!keys.contains(&"empty-unused".to_string()));

    // Once the external holder drops its empty slot, next prune removes it cleanly.
    drop(held_empty_slot);
    map.prune_unused_empty_slots().await;
    let keys_after: Vec<String> = map
        .snapshot_slots()
        .await
        .into_iter()
        .map(|(k, _)| k)
        .collect();
    assert!(!keys_after.contains(&"empty-in-flight".to_string()));

    // Drain removes remaining slots cleanly.
    let drained = map.drain_slots().await;
    assert_eq!(drained.len(), 2);
    assert!(map.snapshot_slots().await.is_empty());
}

#[tokio::test]
async fn indigo_home_timeout_helper_returns_timeout_for_fallback() {
    let err = run_with_timeout(
        Duration::from_millis(30),
        "ios_coredevice_indigo_home_timeout",
        async {
            tokio::time::sleep(Duration::from_secs(5)).await;
            Ok(())
        },
    )
    .await
    .expect_err("stalled Indigo call must time out");
    assert_eq!(err, "ios_coredevice_indigo_home_timeout");

    let ok = run_with_timeout(
        Duration::from_millis(200),
        "ios_coredevice_indigo_home_timeout",
        async { Ok(()) },
    )
    .await;
    assert!(ok.is_ok());

    let inner_err = run_with_timeout(
        Duration::from_millis(200),
        "ios_coredevice_indigo_home_timeout",
        async { Err::<(), String>("ios_coredevice_indigo_button_failed".to_string()) },
    )
    .await
    .unwrap_err();
    assert_eq!(inner_err, "ios_coredevice_indigo_button_failed");
}

#[tokio::test]
async fn ephemeral_auth_gate_shuts_down_unconditionally_on_ok_and_err() {
    let stops = Arc::new(AtomicUsize::new(0));

    let stops_ok = stops.clone();
    let ok_res = finish_with_gate_shutdown(Some(1u8), Ok("done"), move |_| async move {
        stops_ok.fetch_add(1, Ordering::SeqCst);
    })
    .await;
    assert_eq!(ok_res.unwrap(), "done");
    assert_eq!(stops.load(Ordering::SeqCst), 1);

    let stops_err = stops.clone();
    let err_res: Result<(), String> = finish_with_gate_shutdown(
        Some(2u8),
        Err("ios_coredevice_indigo_timeout".to_string()),
        move |_| async move {
            stops_err.fetch_add(1, Ordering::SeqCst);
        },
    )
    .await;
    assert_eq!(err_res.unwrap_err(), "ios_coredevice_indigo_timeout");
    assert_eq!(stops.load(Ordering::SeqCst), 2);

    let stops_none = stops.clone();
    let none_res: Result<u8, String> =
        finish_with_gate_shutdown(None::<u8>, Ok(7), move |_| async move {
            stops_none.fetch_add(1, Ordering::SeqCst);
        })
        .await;
    assert_eq!(none_res.unwrap(), 7);
    assert_eq!(stops.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn capture_prefers_jpeg_and_falls_back_to_png_on_error_or_empty() {
    let mut calls = Vec::<ImageFormat>::new();
    let ok_jpeg = capture_jpeg_with_png_fallback(&mut calls, |c, fmt| {
        c.push(fmt);
        Box::pin(async move {
            assert_eq!(fmt, ImageFormat::Jpeg);
            Ok(vec![0xFF, 0xD8, 0xFF, 0xD9])
        })
    })
    .await
    .expect("jpeg succeeds");
    assert_eq!(ok_jpeg, vec![0xFF, 0xD8, 0xFF, 0xD9]);
    assert_eq!(calls, vec![ImageFormat::Jpeg]);

    let mut err_calls = Vec::<ImageFormat>::new();
    let fallback_on_err = capture_jpeg_with_png_fallback(&mut err_calls, |c, fmt| {
        c.push(fmt);
        Box::pin(async move {
            match fmt {
                ImageFormat::Jpeg => Err("jpeg_unsupported".to_string()),
                ImageFormat::Png => Ok(b"\x89PNG\r\n\x1a\n".to_vec()),
            }
        })
    })
    .await
    .expect("png fallback succeeds after jpeg error");
    assert_eq!(fallback_on_err, b"\x89PNG\r\n\x1a\n");
    assert_eq!(err_calls, vec![ImageFormat::Jpeg, ImageFormat::Png]);

    let mut empty_calls = Vec::<ImageFormat>::new();
    let fallback_on_empty = capture_jpeg_with_png_fallback(&mut empty_calls, |c, fmt| {
        c.push(fmt);
        Box::pin(async move {
            match fmt {
                ImageFormat::Jpeg => Ok(Vec::new()),
                ImageFormat::Png => Ok(b"\x89PNG\r\n\x1a\n".to_vec()),
            }
        })
    })
    .await
    .expect("png fallback succeeds after empty jpeg");
    assert_eq!(fallback_on_empty, b"\x89PNG\r\n\x1a\n");
    assert_eq!(empty_calls, vec![ImageFormat::Jpeg, ImageFormat::Png]);

    let mut both_empty = Vec::<ImageFormat>::new();
    let empty_err = capture_jpeg_with_png_fallback(&mut both_empty, |c, fmt| {
        c.push(fmt);
        Box::pin(async move { Ok(Vec::new()) })
    })
    .await
    .expect_err("both empty fails cleanly");
    assert_eq!(empty_err, "ios_coredevice_screenshot_empty");
    assert_eq!(both_empty, vec![ImageFormat::Jpeg, ImageFormat::Png]);
}

#[test]
fn record_orientation_from_png_accepts_jpeg_dimensions() {
    let mgr = CoreDeviceSessionManager::new();
    // Minimal landscape JPEG (SOF0 width=2556, height=1179).
    let mut jpg = vec![0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x08, 0x08];
    jpg.extend_from_slice(&1179u16.to_be_bytes());
    jpg.extend_from_slice(&2556u16.to_be_bytes());
    jpg.extend_from_slice(&[0x03, 0xFF, 0xD9]);
    mgr.record_orientation_from_png("udid-jpg-1", &jpg);
    assert_eq!(
        mgr.last_orientation("udid-jpg-1"),
        Some(ScreenOrientation::LandscapeLeft)
    );
}
