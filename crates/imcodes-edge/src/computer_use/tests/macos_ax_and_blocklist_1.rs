use super::*;

#[test]
pub(super) fn macos_ax_api_disabled_distinguishes_untrusted_from_target_app_disabled() {
    // True negative: process untrusted must still report macos_ax_untrusted.
    match classify_macos_ax_api_disabled(
        false,
        "Microsoft Edge",
        Some("com.microsoft.edgemac"),
        28774,
        Some(912),
        true,
    ) {
        NativeAxRunError::Fallback(code) => assert_eq!(code, "macos_ax_untrusted"),
        other => panic!("expected Fallback(macos_ax_untrusted), got {other:?}"),
    }

    // Trusted process + target app -25211 must return Fatal(macos_target_app_ax_disabled) with actionable hints.
    match classify_macos_ax_api_disabled(
        true,
        "Microsoft Edge",
        Some("com.microsoft.edgemac"),
        28774,
        Some(912),
        true,
    ) {
        NativeAxRunError::Fatal {
            error,
            timed_out,
            cancelled,
        } => {
            assert!(!timed_out);
            assert!(!cancelled);
            assert!(error.contains(MACOS_TARGET_APP_AX_DISABLED_CODE), "{error}");
            assert!(error.contains("Microsoft Edge"), "{error}");
            assert!(error.contains("pid=28774"), "{error}");
            assert!(error.contains("windowId=912"), "{error}");
            assert!(error.contains("auto-updated"), "{error}");
            assert!(error.contains("browser_*"), "{error}");
        }
        other => panic!("expected Fatal(macos_target_app_ax_disabled), got {other:?}"),
    }

    // Helper JSON with detail vs missing detail both preserve actionable code AND windowId.
    let with_detail = format_aidesk_cu_server_ax_disabled_error(
        &json!({
            "ok": false,
            "code": "macos_target_app_ax_disabled",
            "app": "iTerm2",
            "pid": 29342,
            "windowId": 912,
            "detail": "custom detail without code or window"
        }),
        Some("iTerm2"),
    );
    assert!(with_detail.starts_with(MACOS_TARGET_APP_AX_DISABLED_CODE), "{with_detail}");
    assert!(with_detail.contains("custom detail without code or window"), "{with_detail}");
    assert!(with_detail.contains("windowId=912"), "{with_detail}");

    // Real legacy helper JSON shape: detail has app+pid+code+suggestions, windowId only in JSON field.
    let real_helper_shape = format_aidesk_cu_server_ax_disabled_error(
        &json!({
            "ok": false,
            "code": "macos_target_app_ax_disabled",
            "app": "Microsoft Edge",
            "appId": "com.microsoft.edgemac",
            "pid": 28774,
            "windowId": 4512,
            "procPathUnavailable": true,
            "detail": "macos_target_app_ax_disabled: Accessibility permission is granted, but target app 'Microsoft Edge' (pid=28774) returned kAXErrorAPIDisabled (-25211) and its running executable path is unavailable. Restart the app, use browser_* CDP for Chrome/Edge, or use screenshot + coordinate actions."
        }),
        Some("Microsoft Edge"),
    );
    assert!(real_helper_shape.contains("Microsoft Edge"), "{real_helper_shape}");
    assert!(real_helper_shape.contains("pid=28774"), "{real_helper_shape}");
    assert!(real_helper_shape.contains("windowId=4512"), "{real_helper_shape}");
    assert!(real_helper_shape.contains("browser_*"), "{real_helper_shape}");

    let without_detail = format_aidesk_cu_server_ax_disabled_error(
        &json!({
            "ok": false,
            "code": "macos_target_app_ax_disabled",
            "pid": 28774,
            "windowId": 55,
            "procPathUnavailable": true
        }),
        Some("Microsoft Edge"),
    );
    assert!(without_detail.contains(MACOS_TARGET_APP_AX_DISABLED_CODE), "{without_detail}");
    assert!(without_detail.contains("Microsoft Edge"), "{without_detail}");
    assert!(without_detail.contains("pid=28774"), "{without_detail}");
    assert!(without_detail.contains("windowId=55"), "{without_detail}");
}

#[tokio::test]
pub(super) async fn macos_cg_window_not_found_recovery_end_to_end_via_run_ocu_tool() {
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    let ax_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let shot_apps: Arc<std::sync::Mutex<Vec<Option<String>>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));

    let ax_disabled_msg = format_macos_target_app_ax_disabled(
        "Microsoft Edge",
        Some("com.microsoft.edgemac"),
        28774,
        Some(912),
        true,
        None,
    );

    let mgr = ComputerUseManager::new();
    let owner = "test_owner_cg_recovery";

    // 1. includeImage=true + tool isError cgWindowNotFound -> strips image flags, runs AX probe, captures app screenshot
    {
        ax_calls.store(0, std::sync::atomic::Ordering::SeqCst);
        shot_apps.lock().unwrap().clear();
        let ax_c = Arc::clone(&ax_calls);
        let ax_msg = ax_disabled_msg.clone();
        let _ax_g = MacosNativeAxTestHookGuard::install(Arc::new(move |_app, _n, _d| {
            ax_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            TestNativeAxResult::Fatal {
                error: ax_msg.clone(),
                timed_out: false,
            }
        }));
        let sa = Arc::clone(&shot_apps);
        let _sh_g = MacosNativeScreenshotTestHookGuard::install(Arc::new(move |args| {
            sa.lock()
                .unwrap()
                .push(args.get("app").and_then(|v| v.as_str()).map(str::to_string));
            ComputerUseResultPayload::success(
                vec![json!({ "type": "image", "data": "QUJD", "mimeType": "image/jpeg" })],
                false,
            )
        }));
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(|_tool, _args| {
            Ok(json!({
                "isError": true,
                "content": [{ "type": "text", "text": "Apple event error -10005: cgWindowNotFound" }]
            }))
        }));
        let args: Map<String, Value> = serde_json::from_value(json!({
            "app": "Microsoft Edge",
            "includeImage": true
        }))
        .unwrap();
        let (_tx, rx) = watch::channel(0u64);
        let res = mgr
            .run_ocu_tool("get_app_state", &args, owner, Instant::now() + Duration::from_secs(5), rx)
            .await;
        assert!(res.ok, "expected ok=true recovery, got {res:?}");
        assert_eq!(ax_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(*shot_apps.lock().unwrap(), vec![Some("Microsoft Edge".to_string())]);
        assert_eq!(res.content.len(), 2);
        assert!(res.content[0]["text"].as_str().unwrap().contains("windowId=912"));
        assert_eq!(res.content[1]["data"], "QUJD");
    }

    // 2. returnStateAfter="snapshot" + JSON-RPC error + app window_not_found -> falls back to full screen
    {
        ax_calls.store(0, std::sync::atomic::Ordering::SeqCst);
        shot_apps.lock().unwrap().clear();
        let ax_c = Arc::clone(&ax_calls);
        let ax_msg = ax_disabled_msg.clone();
        let _ax_g = MacosNativeAxTestHookGuard::install(Arc::new(move |_app, _n, _d| {
            ax_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            TestNativeAxResult::Fatal {
                error: ax_msg.clone(),
                timed_out: false,
            }
        }));
        let sa = Arc::clone(&shot_apps);
        let _sh_g = MacosNativeScreenshotTestHookGuard::install(Arc::new(move |args| {
            let app_arg = args.get("app").and_then(|v| v.as_str()).map(str::to_string);
            sa.lock().unwrap().push(app_arg.clone());
            if app_arg.is_some() {
                ComputerUseResultPayload::failure("window_not_found", false)
            } else {
                ComputerUseResultPayload::success(
                    vec![json!({ "type": "image", "data": "WFlZ", "mimeType": "image/jpeg" })],
                    false,
                )
            }
        }));
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(|_tool, _args| {
            Err("Apple event error -10005: cgWindowNotFound".to_string())
        }));
        let args: Map<String, Value> = serde_json::from_value(json!({
            "app": "Microsoft Edge",
            "returnStateAfter": "snapshot"
        }))
        .unwrap();
        let (_tx, rx) = watch::channel(0u64);
        let res = mgr
            .run_ocu_tool("get_app_state", &args, owner, Instant::now() + Duration::from_secs(5), rx)
            .await;
        assert!(res.ok, "expected ok=true full-screen fallback, got {res:?}");
        assert_eq!(ax_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(
            *shot_apps.lock().unwrap(),
            vec![Some("Microsoft Edge".to_string()), None]
        );
        assert_eq!(res.content[1]["data"], "WFlZ");
    }

    // 3. Healthy app -> recovery never runs, OCU result returned directly
    {
        ax_calls.store(0, std::sync::atomic::Ordering::SeqCst);
        shot_apps.lock().unwrap().clear();
        let ax_c = Arc::clone(&ax_calls);
        let _ax_g = MacosNativeAxTestHookGuard::install(Arc::new(move |_app, _n, _d| {
            ax_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            TestNativeAxResult::Fallback("should_not_run".to_string())
        }));
        let sa = Arc::clone(&shot_apps);
        let _sh_g = MacosNativeScreenshotTestHookGuard::install(Arc::new(move |_args| {
            sa.lock().unwrap().push(None);
            ComputerUseResultPayload::failure("should_not_run", false)
        }));
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(|_tool, _args| {
            Ok(json!({
                "content": [{ "type": "text", "text": "App: Notes\nWindow: Notes" }]
            }))
        }));
        let args: Map<String, Value> = serde_json::from_value(json!({
            "app": "Notes",
            "includeImage": true
        }))
        .unwrap();
        let (_tx, rx) = watch::channel(0u64);
        let res = mgr
            .run_ocu_tool("get_app_state", &args, owner, Instant::now() + Duration::from_secs(5), rx)
            .await;
        assert!(res.ok);
        assert_eq!(ax_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert!(shot_apps.lock().unwrap().is_empty());
    }

    // 4. Screenshot ok=true with empty content, screen recording denied, cancel, and timeout handling
    {
        let empty_ok = ComputerUseResultPayload::success(vec![], false);
        let r_empty = compose_cg_window_not_found_recovery(&ax_disabled_msg, true, Some(empty_ok));
        assert!(!r_empty.ok);
        assert_eq!(r_empty.error.as_deref(), Some(ax_disabled_msg.as_str()));

        let denied = ComputerUseResultPayload::failure("macos_screen_recording_denied", false);
        let r_denied = compose_cg_window_not_found_recovery(&ax_disabled_msg, true, Some(denied));
        assert!(!r_denied.ok);
        assert_eq!(r_denied.error.as_deref(), Some(ax_disabled_msg.as_str()));

        let cancelled = ComputerUseResultPayload::failure("authority_revoked", false);
        let r_canc = compose_cg_window_not_found_recovery(&ax_disabled_msg, true, Some(cancelled));
        assert!(!r_canc.ok);
        assert_eq!(r_canc.error.as_deref(), Some("authority_revoked"));

        let timed_out = ComputerUseResultPayload::failure("deadline_exceeded", true);
        let r_to = compose_cg_window_not_found_recovery(&ax_disabled_msg, true, Some(timed_out));
        assert!(!r_to.ok);
        assert!(r_to.timed_out);
        assert_eq!(r_to.error.as_deref(), Some("deadline_exceeded"));
    }
}

#[tokio::test]
pub(super) async fn macos_screenshot_finalize_rejects_empty_and_preserves_abort_reasons() {
    let args = Map::new();
    let comp_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    // Already-encoded small helper image returns directly without calling compressor.
    let mut ok_p = ComputerUseResultPayload::success(
        vec![json!({ "type": "image", "data": "QUJD", "mimeType": "image/jpeg" })],
        false,
    );
    let cc = Arc::clone(&comp_calls);
    let res = finalize_screenshot_payload_with(&mut ok_p, &args, true, |_, _| {
        cc.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        async { DesktopCompressOutcome::Dropped { reason: TranscodeAbortReason::Failed } }
    })
    .await;
    assert!(res.is_ok());
    assert_eq!(comp_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert_eq!(ok_p.content.len(), 1);

    // Oversize image + compression failure -> explicit screenshot_too_large error (never ok=true empty).
    let oversize = "A".repeat(COMPUTER_USE_MAX_IMAGE_BASE64_BYTES + 16);
    let mut ov_p = ComputerUseResultPayload::success(
        vec![json!({ "type": "image", "data": oversize, "mimeType": "image/jpeg" })],
        false,
    );
    let err = finalize_screenshot_payload_with(&mut ov_p, &args, true, |_, _| async {
        DesktopCompressOutcome::Dropped { reason: TranscodeAbortReason::Failed }
    })
    .await
    .unwrap_err();
    assert!(!err.1);
    assert!(err.0.starts_with("screenshot_too_large"), "{err:?}");

    // Compression cancel & timeout propagate explicitly.
    let mut canc_p = ComputerUseResultPayload::success(
        vec![json!({ "type": "image", "data": "QUJD", "mimeType": "image/png" })],
        false,
    );
    let canc_err = finalize_screenshot_payload_with(&mut canc_p, &args, true, |_, _| async {
        DesktopCompressOutcome::Dropped { reason: TranscodeAbortReason::Canceled }
    })
    .await
    .unwrap_err();
    assert_eq!(canc_err, ("authority_revoked".to_string(), false));

    let mut to_p = ComputerUseResultPayload::success(
        vec![json!({ "type": "image", "data": "QUJD", "mimeType": "image/png" })],
        false,
    );
    let to_err = finalize_screenshot_payload_with(&mut to_p, &args, true, |_, _| async {
        DesktopCompressOutcome::Dropped { reason: TranscodeAbortReason::TimedOut }
    })
    .await
    .unwrap_err();
    assert_eq!(to_err, ("deadline_exceeded".to_string(), true));

    // Empty payload content fails instead of returning ok=true.
    let mut empty_p = ComputerUseResultPayload::success(vec![], false);
    let empty_err = finalize_screenshot_payload_with(&mut empty_p, &args, true, |_, _| async {
        DesktopCompressOutcome::UnsupportedKeepSmall
    })
    .await
    .unwrap_err();
    assert_eq!(empty_err, ("screenshot_capture_failed".to_string(), false));

    // Direct production wrapper check: pre-cancelled receiver must not be lost by clone().
    let (tx, mut pre_canc_rx) = watch::channel(0u64);
    let _ = tx.send(1);
    let ok_val = json!({
        "ok": true,
        "mimeType": "image/jpeg",
        "data": "QUJD"
    });
    let pre_canc_res = finalize_native_screenshot_response(
        &ok_val,
        &args,
        Instant::now() + Duration::from_secs(5),
        &mut pre_canc_rx,
    )
    .await;
    assert!(!pre_canc_res.ok);
    assert_eq!(pre_canc_res.error.as_deref(), Some("authority_revoked"));

    // Direct production wrapper check: valid helper image succeeds cleanly.
    let (_tx2, mut ok_rx) = watch::channel(0u64);
    let ok_res = finalize_native_screenshot_response(
        &ok_val,
        &args,
        Instant::now() + Duration::from_secs(5),
        &mut ok_rx,
    )
    .await;
    assert!(ok_res.ok, "{ok_res:?}");
    assert_eq!(ok_res.content.len(), 1);
    assert_eq!(ok_res.content[0]["data"], "QUJD");

    // Direct production wrapper check: oversize image fails closed instead of ok=true empty.
    // Invalid oversize Base64 deterministically exercises Dropped { Failed } -> screenshot_too_large
    // on all OSes without cold-spawning a 2 MB PowerShell subprocess on Windows CI.
    let ov_val = json!({
        "ok": true,
        "mimeType": "image/jpeg",
        "data": "!".repeat(COMPUTER_USE_MAX_IMAGE_BASE64_BYTES + 16)
    });
    let ov_res = finalize_native_screenshot_response(
        &ov_val,
        &args,
        Instant::now() + Duration::from_secs(5),
        &mut ok_rx,
    )
    .await;
    assert!(!ov_res.ok, "{ov_res:?}");
    assert!(
        ov_res.error.as_deref().is_some_and(|e| e.starts_with("screenshot_too_large")),
        "{ov_res:?}"
    );
}

#[tokio::test]
pub(super) async fn macos_wait_for_screen_change_forwards_region_and_avoids_double_crop() {
    // Minimal solid-color 16x16 PNG helper via decode_png_8bit-compatible uncompressed zlib block.
    fn make_solid_png_16x16(r: u8, g: u8, b: u8) -> Vec<u8> {
        fn crc32(data: &[u8]) -> u32 {
            let mut c = 0xffff_ffffu32;
            for &byte in data {
                c ^= byte as u32;
                for _ in 0..8 {
                    c = if c & 1 != 0 { 0xedb8_8320 ^ (c >> 1) } else { c >> 1 };
                }
            }
            !c
        }
        fn adler32(data: &[u8]) -> u32 {
            let mut a = 1u32;
            let mut b = 0u32;
            for &byte in data {
                a = (a + byte as u32) % 65521;
                b = (b + a) % 65521;
            }
            (b << 16) | a
        }
        fn push_chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            out.extend_from_slice(kind);
            out.extend_from_slice(data);
            let mut crc_buf = Vec::with_capacity(4 + data.len());
            crc_buf.extend_from_slice(kind);
            crc_buf.extend_from_slice(data);
            out.extend_from_slice(&crc32(&crc_buf).to_be_bytes());
        }
        let mut png = Vec::from(*b"\x89PNG\r\n\x1a\n");
        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&16u32.to_be_bytes());
        ihdr.extend_from_slice(&16u32.to_be_bytes());
        ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
        push_chunk(&mut png, b"IHDR", &ihdr);
        let mut raw = Vec::with_capacity(16 * (1 + 16 * 3));
        for _ in 0..16 {
            raw.push(0);
            for _ in 0..16 {
                raw.extend_from_slice(&[r, g, b]);
            }
        }
        let len = raw.len() as u16;
        let mut z = vec![0x78, 0x01, 0x01];
        z.extend_from_slice(&len.to_le_bytes());
        z.extend_from_slice(&(!len).to_le_bytes());
        z.extend_from_slice(&raw);
        z.extend_from_slice(&adler32(&raw).to_be_bytes());
        push_chunk(&mut png, b"IDAT", &z);
        push_chunk(&mut png, b"IEND", &[]);
        png
    }

    let dark_crop = BASE64_STANDARD.encode(make_solid_png_16x16(10, 20, 30));
    let bright_crop = BASE64_STANDARD.encode(make_solid_png_16x16(240, 240, 240));
    // Right-edge region on a 1920px-wide screen (would be region_out_of_bounds on 1280px downscaled image).
    let args: Map<String, Value> = serde_json::from_value(json!({
        "region": { "x": 1600, "y": 100, "width": 100, "height": 100 },
        "timeoutMs": 600,
        "pollIntervalMs": 120,
        "includeImage": true
    }))
    .unwrap();

    // Non-macOS helper mode does NOT forward region.
    let non_mac_args = build_wait_screenshot_args_for_platform(&args, true, false);
    assert!(!non_mac_args.contains_key("region"));
    // macOS helper mode DOES forward region for native full-res crop before scaling.
    let mac_args = build_wait_screenshot_args_for_platform(&args, true, true);
    assert_eq!(mac_args.get("region"), args.get("region"));

    // Outside-region change: cropped frames stay identical -> changed=false, timedOut=true
    let (_tx, mut rx) = watch::channel(0u64);
    let d_static = dark_crop.clone();
    let static_res = run_wait_for_screen_change_with_options(
        &args,
        Instant::now() + Duration::from_secs(5),
        &mut rx,
        true,
        true,
        move |cap_args, _| {
            assert_eq!(cap_args.get("region").and_then(|v| v.get("x")).and_then(|v| v.as_u64()), Some(1600));
            let frame = d_static.clone();
            async move {
                ComputerUseResultPayload::success(
                    vec![json!({ "type": "image", "data": frame, "mimeType": "image/png" })],
                    false,
                )
            }
        },
        || false,
        || std::future::pending::<()>(),
    )
    .await;
    assert!(static_res.ok, "{static_res:?}");
    let static_body: Value = serde_json::from_str(static_res.content[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(static_body["changed"], false);
    assert_eq!(static_body["timedOut"], true);

    // Inside-region change -> changed=true, includes returned image
    let poll = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let poll_ref = Arc::clone(&poll);
    let d_base = dark_crop.clone();
    let b_next = bright_crop.clone();
    let changed_res = run_wait_for_screen_change_with_options(
        &args,
        Instant::now() + Duration::from_secs(5),
        &mut rx,
        true,
        true,
        move |cap_args, _| {
            assert_eq!(cap_args.get("region").and_then(|v| v.get("x")).and_then(|v| v.as_u64()), Some(1600));
            let n = poll_ref.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let frame = if n == 0 { d_base.clone() } else { b_next.clone() };
            async move {
                ComputerUseResultPayload::success(
                    vec![json!({ "type": "image", "data": frame, "mimeType": "image/png" })],
                    false,
                )
            }
        },
        || false,
        || std::future::pending::<()>(),
    )
    .await;
    assert!(changed_res.ok, "{changed_res:?}");
    let changed_body: Value = serde_json::from_str(changed_res.content[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(changed_body["changed"], true);
    assert_eq!(changed_body["timedOut"], false);
    assert!(changed_res.content.iter().any(|i| i["type"] == "image" && i["data"] == bright_crop));
}

#[test]
pub(super) fn macos_screenshot_argument_validation_and_response_mapping() {
    // Valid screenshot args
    let ok_args: Map<String, Value> = serde_json::from_value(json!({
        "app": "Microsoft Edge",
        "display": 0,
        "imageFormat": "png",
        "imageQuality": 85,
        "imageMaxWidth": 1280,
        "region": { "x": 10, "y": 20, "width": 400, "height": 300 }
    }))
    .unwrap();
    assert_eq!(validate_computer_use_arguments("screenshot", &ok_args), Ok(()));
    assert_eq!(validate_computer_use_arguments("screenshot", &Map::new()), Ok(()));

    // Fail-closed invalid cases
    for (bad, expected_err) in [
        (json!({ "app": "  " }), "invalid_arguments"),
        (json!({ "display": -1 }), "invalid_display"),
        (json!({ "screen": "main" }), "invalid_display"),
        (json!({ "region": { "x": 0, "y": 0, "width": 0, "height": 10 } }), "invalid_region"),
        (json!({ "region": { "x": -5, "y": 0, "width": 10, "height": 10 } }), "invalid_region"),
        (json!({ "region": { "x": 0, "y": 0, "width": 10, "height": 10, "extra": 1 } }), "invalid_region"),
        (json!({ "imageFormat": "bmp" }), "invalid_imageFormat"),
    ] {
        let map: Map<String, Value> = serde_json::from_value(bad.clone()).unwrap();
        assert_eq!(
            validate_computer_use_arguments("screenshot", &map),
            Err(expected_err.to_string()),
            "bad={bad}"
        );
    }

    // Response mapping: success
    let ok_resp = map_aidesk_screenshot_response(&json!({
        "ok": true,
        "mimeType": "image/jpeg",
        "data": "AQID",
        "width": 1920,
        "height": 999
    }))
    .unwrap();
    assert!(ok_resp.ok);
    assert_eq!(ok_resp.content.len(), 1);
    assert_eq!(ok_resp.content[0]["type"], "image");
    assert_eq!(ok_resp.content[0]["data"], "AQID");
    assert_eq!(ok_resp.content[0]["mimeType"], "image/jpeg");

    // Response mapping: legacy helper unknown_op / op_unsupported must NOT leak unsupportedTool("screenshot")
    for legacy_code in ["unknown_op", "aidesk_cu_server_op_unsupported"] {
        let err = map_aidesk_screenshot_response(&json!({
            "ok": false,
            "code": legacy_code
        }))
        .unwrap_err();
        assert!(!err.1);
        assert!(err.0.contains(MACOS_SCREENSHOT_UNSUPPORTED_HELPER_CODE), "{err:?}");
        assert!(!err.0.contains("unsupportedTool"), "{err:?}");
    }

    // Explicit errors preserved cleanly
    let denied = map_aidesk_screenshot_response(&json!({
        "ok": false,
        "code": "macos_screen_recording_denied",
        "detail": "Screen Recording permission is not granted."
    }))
    .unwrap_err();
    assert!(!denied.1);
    assert!(denied.0.contains("macos_screen_recording_denied"), "{denied:?}");

    let timed_out = map_aidesk_screenshot_response(&json!({
        "ok": false,
        "code": "deadline_exceeded",
        "timedOut": true
    }))
    .unwrap_err();
    assert_eq!(timed_out, ("deadline_exceeded".to_string(), true));

    let empty_img = map_aidesk_screenshot_response(&json!({
        "ok": true,
        "mimeType": "image/png",
        "data": ""
    }))
    .unwrap_err();
    assert_eq!(empty_img, ("screenshot_capture_failed".to_string(), false));
}

#[test]
pub(super) fn macos_cg_window_not_found_detection_and_recovery_composition() {
    assert!(is_cg_window_not_found_error("Apple event error -10005: cgWindowNotFound"));
    assert!(is_cg_window_not_found_error("cgWindowNotFound"));
    assert!(is_cg_window_not_found_error("Apple event error -10005"));
    assert!(!is_cg_window_not_found_error("window_not_found"));
    assert!(!is_cg_window_not_found_error("macos_ax_untrusted"));
    assert!(!is_cg_window_not_found_error("deadline_exceeded"));

    let ax_err = "macos_target_app_ax_disabled: restart Edge";
    let no_img = compose_cg_window_not_found_recovery(ax_err, false, None);
    assert!(!no_img.ok);
    assert_eq!(no_img.error.as_deref(), Some(ax_err));

    let shot_ok = ComputerUseResultPayload::success(
        vec![json!({ "type": "image", "data": "QUJD", "mimeType": "image/jpeg" })],
        false,
    );
    let recovered = compose_cg_window_not_found_recovery(ax_err, true, Some(shot_ok));
    assert!(recovered.ok);
    assert_eq!(recovered.content.len(), 2);
    assert_eq!(recovered.content[0]["type"], "text");
    assert_eq!(recovered.content[0]["text"], ax_err);
    assert_eq!(recovered.content[1]["type"], "image");
    assert_eq!(recovered.content[1]["data"], "QUJD");

    let shot_fail = ComputerUseResultPayload::failure("macos_screen_recording_denied", false);
    let fallback_err = compose_cg_window_not_found_recovery(ax_err, true, Some(shot_fail));
    assert!(!fallback_err.ok);
    assert_eq!(fallback_err.error.as_deref(), Some(ax_err));
}

#[test]
pub(super) fn aidesk_unsupported_screenshot_op_does_not_poison_other_ops() {
    let mut tracker = AideskUnsupportedOpsCache::default();
    let sig = Some((PathBuf::from("/tmp/aidesk-agent"), 1000u64, 1234u64));
    tracker.sync_signature(sig.clone());
    tracker.mark_op_unsupported(sig.clone(), "screenshot");
    assert!(tracker.is_op_unsupported(sig.clone(), "screenshot"));
    assert!(!tracker.is_op_unsupported(sig.clone(), "ax_tree"));
    assert!(!tracker.is_op_unsupported(sig.clone(), "foreground"));
    assert!(!tracker.is_op_unsupported(sig, "click"));
}

pub(super) struct UiTreeForegroundTestHookGuard;
impl UiTreeForegroundTestHookGuard {
    pub(super) fn install(handler: UiTreeForegroundTestFn) -> Self {
        *ui_tree_foreground_test_hook_slot().lock().unwrap() = Some(handler);
        Self
    }
}
impl Drop for UiTreeForegroundTestHookGuard {
    fn drop(&mut self) {
        *ui_tree_foreground_test_hook_slot().lock().unwrap() = None;
    }
}

#[test]
pub(super) fn ui_tree_blocklist_frame_validation_and_defaults() {
    let omitted = validate_computer_use_frame(&json!({
        "type": COMPUTER_USE_MSG,
        "correlationId": "corr-bl-omitted",
        "tool": "get_app_state",
        "arguments": {},
    }))
    .unwrap();
    assert_eq!(omitted.ui_tree_blocklist, None);
    assert!(default_ui_tree_blocklist().is_empty());
    assert!(effective_ui_tree_blocklist(omitted.ui_tree_blocklist.as_deref()).is_empty());

    let cleared = validate_computer_use_frame(&json!({
        "type": COMPUTER_USE_MSG,
        "correlationId": "corr-bl-cleared",
        "tool": "get_app_state",
        "arguments": {},
        "uiTreeBlocklist": [],
    }))
    .unwrap();
    assert_eq!(cleared.ui_tree_blocklist, Some(Vec::new()));
    assert!(effective_ui_tree_blocklist(cleared.ui_tree_blocklist.as_deref()).is_empty());

    let exact_64: Vec<String> = (0..UI_TREE_BLOCKLIST_MAX_APPS)
        .map(|i| format!("App{i}"))
        .collect();
    let valid_64 = validate_computer_use_frame(&json!({
        "type": COMPUTER_USE_MSG,
        "correlationId": "corr-bl-64apps",
        "tool": "get_app_state",
        "arguments": {},
        "uiTreeBlocklist": exact_64,
    }))
    .unwrap();
    assert_eq!(valid_64.ui_tree_blocklist.unwrap().len(), UI_TREE_BLOCKLIST_MAX_APPS);

    let exact_80 = "a".repeat(UI_TREE_BLOCKLIST_MAX_APP_LENGTH);
    let valid_80 = validate_computer_use_frame(&json!({
        "type": COMPUTER_USE_MSG,
        "correlationId": "corr-bl-80chars",
        "tool": "get_app_state",
        "arguments": {},
        "uiTreeBlocklist": [format!("  {exact_80}  ")],
    }))
    .unwrap();
    assert_eq!(valid_80.ui_tree_blocklist, Some(vec![exact_80]));

    let over_64: Vec<String> = (0..=UI_TREE_BLOCKLIST_MAX_APPS)
        .map(|i| format!("App{i}"))
        .collect();
    let over_80 = "x".repeat(UI_TREE_BLOCKLIST_MAX_APP_LENGTH + 1);
    for bad in [
        json!("WeChat"),
        json!(null),
        json!(42),
        json!({ "app": "WeChat" }),
        json!(["WeChat", 123]),
        json!([""]),
        json!(["   "]),
        json!([over_80]),
        json!(over_64),
    ] {
        let err = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-bl-invalid",
            "tool": "get_app_state",
            "arguments": {},
            "uiTreeBlocklist": bad,
        }))
        .unwrap_err();
        assert_eq!(err.2, "invalid_uiTreeBlocklist");
    }
}

#[test]
pub(super) fn ui_tree_blocklist_matching_and_alias_expansion() {
    assert_eq!(normalize_ui_tree_app_identifier("  WeChat.EXE  "), "wechat");
    assert_eq!(
        normalize_ui_tree_app_identifier("com.tencent.xinWeChat.app"),
        "com.tencent.xinwechat"
    );
    assert_eq!(normalize_ui_tree_app_identifier("微信"), "微信");

    let default_list = default_ui_tree_blocklist();
    assert!(default_list.is_empty());
    assert!(match_blocked_ui_tree_app(&[Some("WeChat")], &default_list).is_none());

    let explicit_wechat = vec!["WeChat".to_string()];
    for variant in [
        "WeChat",
        "WeChat.exe",
        "WECHAT.EXE",
        "Weixin",
        "Weixin.exe",
        "微信",
        "com.tencent.xinwechat",
        "com.tencent.xinWeChat.app",
    ] {
        assert!(
            match_blocked_ui_tree_app(&[Some(variant)], &explicit_wechat).is_some(),
            "expected explicit WeChat blocklist to block {variant}"
        );
    }
    assert!(match_blocked_ui_tree_app(&[Some("TextEdit")], &explicit_wechat).is_none());
    assert!(match_blocked_ui_tree_app(&[Some("WeChat")], &[]).is_none());

    for seed in ["WeChat", "Weixin.exe", "微信", "com.tencent.xinwechat"] {
        let expanded = expand_ui_tree_blocklist_for_platform(&[seed.to_string()]);
        for alias in ["wechat", "weixin", "微信", "com.tencent.xinwechat"] {
            assert!(
                expanded.iter().any(|x| x == alias),
                "seed {seed} must expand to include {alias}: {expanded:?}"
            );
        }
    }

    let custom = vec!["FooApp.exe".to_string()];
    assert!(match_blocked_ui_tree_app(&[Some("fooapp")], &custom).is_some());
    assert!(match_blocked_ui_tree_app(&[Some("FOOAPP.APP")], &custom).is_some());
    assert!(match_blocked_ui_tree_app(&[Some("FooAppHelper")], &custom).is_none());
}

#[test]
pub(super) fn windows_uia_script_and_parsers_enforce_zero_wm_getobject_before_from_handle() {
    let script = build_windows_sendinput_ps_script();
    // Main PS loop handles foregroundApp with full JSON ($targetApp + $blockedApps) using ImcodesWinFastInput
    // so it works even when UIAutomationClient isn't loaded ($script:uiaReady == false).
    assert!(!script.contains("ParseFastActionId(line, \"foregroundApp\")"));
    let fg_start = script.find("if ([string]$payload.action -eq 'foregroundApp')").unwrap();
    let fg_end = script[fg_start..].find("if ([string]$payload.action -eq 'uiaTree')").unwrap() + fg_start;
    let fg_body = &script[fg_start..fg_end];
    assert!(fg_body.contains("$payload.blockedApps"));
    assert!(fg_body.contains("$explicitRequested"));
    assert!(fg_body.contains("$explicitResolved"));
    assert!(fg_body.contains("$resolveTargetProcess $targetApp"));
    assert!(fg_body.contains("[ImcodesWinFastInput]::QueryForeground()"));
    assert!(fg_body.contains("code = 'window_not_found'"));
    assert!(fg_body.contains("[ImcodesWinFastInput]::MatchBlockedTarget($hwnd, $targetApp, $resolvedName, $blockedApps)"));
    assert!(!fg_body.contains("uiaReady"));

    // C# ImcodesWinFastInput declares GetWindowThreadProcessId and exposes MatchBlockedTarget.
    assert!(script.contains("static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);"));
    assert!(script.contains("public static string MatchBlockedTarget(IntPtr hwnd, string targetApp, string resolvedName, string[] blockedApps)"));
    let popup_start = script.find("static IntPtr ResolveActivePopupHwnd(IntPtr hwnd, string[] blockedApps").unwrap();
    let popup_end = script[popup_start..].find("\n  static bool ShouldSkipHiddenMenuChildren").unwrap() + popup_start;
    let popup_body = &script[popup_start..popup_end];
    let popup_check = popup_body.find("MatchBlockedTarget(popup, null, null, blockedApps)").unwrap();
    let popup_from_handle = popup_body.find("AutomationElement.FromHandle(popup)").unwrap();
    assert!(
        popup_check < popup_from_handle,
        "ResolveActivePopupHwnd must block popup PID before AutomationElement.FromHandle(popup)"
    );

    // C# ReadTree checks before and after ResolveActivePopupHwnd, both strictly before FromHandle(hwnd).
    let read_start = script.find("public static TreeResult ReadTree(IntPtr hwnd, string appName, int maxNodes, int maxDepth, int timeoutMs, string[] blockedApps)").unwrap();
    let read_end = script[read_start..].find("AutomationElement.FromHandle(hwnd)").unwrap() + read_start;
    let read_prefix = &script[read_start..read_end];
    let pre_idx = read_prefix.find("string preBlocked = MatchBlockedTarget(hwnd, appName, null, blockedApps);").unwrap();
    let resolve_idx = read_prefix.find("ResolveActivePopupHwnd(hwnd, blockedApps, out blockedPopupApp)").unwrap();
    let post_popup_idx = read_prefix.find("string postPopupBlocked = MatchBlockedTarget(hwnd, appName, null, blockedApps);").unwrap();
    assert!(pre_idx < resolve_idx && resolve_idx < post_popup_idx);

    // PowerShell uiaTree parses blockedApps and checks MatchBlockedTarget before ReadTree.
    let uia_start = script.find("if ([string]$payload.action -eq 'uiaTree')").unwrap();
    let uia_end = script[uia_start..].find("if ([string]$payload.action -eq 'uiaElementAction')").unwrap() + uia_start;
    let uia_body = &script[uia_start..uia_end];
    let blocked_pos = uia_body.find("$payload.blockedApps").unwrap();
    let ps_check_pos = uia_body.find("[ImcodesWinUia]::MatchBlockedTarget($hwnd, $targetApp, $resolvedName, $blockedApps)").unwrap();
    let read_call_pos = uia_body.find("[ImcodesWinUia]::ReadTree($hwnd, $resolvedName, $mn, $md, $reqTimeoutMs, $blockedApps)").unwrap();
    assert!(blocked_pos < ps_check_pos && ps_check_pos < read_call_pos);

    // foregroundApp response parser distinguishes blocked, verified allowed, unverified/missing identity, and timeout.
    assert_eq!(
        parse_windows_fast_foreground_app_response(
            r#"{"id":3,"ok":true,"blocked":true,"verified":true,"code":"ui_tree_app_blocked:Weixin"}"#,
            3
        ),
        Some(Ok(UiTreePreflightOutcome::Blocked("Weixin".to_string())))
    );
    let notepad_b64 = BASE64_STANDARD.encode("notepad");
    assert_eq!(
        parse_windows_fast_foreground_app_response(
            &format!(r#"{{"id":4,"ok":true,"blocked":false,"verified":true,"code":"","appB64":"{notepad_b64}"}}"#),
            4
        ),
        Some(Ok(UiTreePreflightOutcome::Allowed {
            canonical_app: Some("notepad".to_string()),
        }))
    );
    assert_eq!(
        parse_windows_fast_foreground_app_response(
            r#"{"id":6,"ok":true,"blocked":false,"verified":false,"code":"target_identity_unavailable","appB64":""}"#,
            6
        ),
        Some(Ok(UiTreePreflightOutcome::Unverified("target_identity_unavailable".to_string())))
    );
    assert_eq!(
        parse_windows_fast_foreground_app_response(
            r#"{"id":7,"ok":true,"blocked":false,"verified":true,"code":"","appB64":""}"#,
            7
        ),
        Some(Ok(UiTreePreflightOutcome::Unverified("target_identity_unavailable".to_string())))
    );
    assert_eq!(
        parse_windows_fast_foreground_app_response(
            r#"{"id":8,"ok":true,"blocked":false,"verified":false,"code":"window_not_found","appB64":""}"#,
            8
        ),
        Some(Ok(UiTreePreflightOutcome::Unverified("window_not_found".to_string())))
    );
    assert_eq!(
        parse_windows_fast_foreground_app_response(
            r#"{"id":5,"ok":false,"code":"deadline_exceeded","timedOut":true}"#,
            5
        ),
        Some(Err(("deadline_exceeded".to_string(), true)))
    );

    // Response parser surfaces ui_tree_app_blocked:* cleanly.
    let blocked_line = r#"{"id":7,"ok":false,"code":"ui_tree_app_blocked:Weixin","timedOut":false}"#;
    let parsed = parse_windows_fast_uia_tree_response(blocked_line, 7).unwrap();
    match parsed {
        Err(err) => assert_eq!(err, ("ui_tree_app_blocked:Weixin".to_string(), false)),
        Ok(_) => panic!("expected ui_tree_app_blocked error"),
    }
    assert!(is_ui_tree_app_blocked_error("ui_tree_app_blocked:Weixin"));
    assert!(!is_ui_tree_app_blocked_error("windows_uia_unavailable"));

    // Linux xprop parsers.
    assert_eq!(
        parse_x11_active_window_id("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x3a00004"),
        Some("0x3a00004".to_string())
    );
    assert_eq!(
        parse_x11_active_window_id("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x0"),
        None
    );
    assert_eq!(parse_x11_wm_pid("_NET_WM_PID(CARDINAL) = 4219\n"), Some(4219));
    assert_eq!(parse_x11_wm_pid("_NET_WM_PID(CARDINAL) = 0"), None);
}

#[tokio::test]
pub(super) async fn ui_tree_blocklist_blocks_fast_and_ocu_paths_without_blocking_non_tree_tools() {
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    let ax_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));

    let ax_c = Arc::clone(&ax_calls);
    let _ax_g = MacosNativeAxTestHookGuard::install(Arc::new(move |app, _n, _d| {
        ax_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        TestNativeAxResult::Ok(TestNativeAxOutput {
            app: app.unwrap_or("TextEdit").to_string(),
            app_id: None,
            pid: 123,
            text: "App: TextEdit\n[0] window \"Doc\"".to_string(),
            truncated: false,
            element_count: 1,
        })
    }));
    let oc = Arc::clone(&ocu_calls);
    let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, _args| {
        oc.lock().unwrap().push(tool.to_string());
        Ok(json!({
            "isError": false,
            "content": [{ "type": "text", "text": "ok" }]
        }))
    }));

    let mgr = Arc::new(ComputerUseManager::new());
    let (_tx, rx) = watch::channel(0u64);
    let (_atx, arx) = watch::channel(true);

    // 1. Explicit Weixin.exe (even with includeImage=true) is blocked with ZERO AX and ZERO OCU calls when blocklist includes WeChat.
    let req = validate_computer_use_frame(&json!({
        "type": COMPUTER_USE_MSG,
        "correlationId": "corr-exec-wx1",
        "tool": "get_app_state",
        "arguments": { "app": "Weixin.exe", "includeImage": true },
        "uiTreeBlocklist": ["WeChat"],
    }))
    .unwrap();
    let res = mgr
        .execute(req, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
        .await;
    assert!(!res.ok);
    assert_eq!(res.error.as_deref(), Some("ui_tree_app_blocked:Weixin.exe"));
    assert!(res.content[0]["text"].as_str().unwrap().contains("AIKVMbox"));
    assert_eq!(ax_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert!(ocu_calls.lock().unwrap().is_empty());

    // 2. Omitted app when foreground resolves to com.tencent.xinwechat is blocked with ZERO AX and ZERO OCU calls.
    {
        let _fg_g = UiTreeForegroundTestHookGuard::install(Arc::new(|_req| {
            Some((Some("微信".to_string()), Some("com.tencent.xinwechat".to_string())))
        }));
        let req_fg = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-exec-wx2",
            "tool": "accessibility_tree",
            "arguments": {},
            "uiTreeBlocklist": ["WeChat"],
        }))
        .unwrap();
        let res_fg = mgr
            .execute(req_fg, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
            .await;
        assert!(!res_fg.ok);
        assert_eq!(res_fg.error.as_deref(), Some("ui_tree_app_blocked:微信"));
        assert_eq!(ax_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert!(ocu_calls.lock().unwrap().is_empty());
    }

    // 3. Omitted and explicit empty uiTreeBlocklist both allow WeChat through to AX hook.
    let req_omitted = validate_computer_use_frame(&json!({
        "type": COMPUTER_USE_MSG,
        "correlationId": "corr-exec-omitted",
        "tool": "get_app_state",
        "arguments": { "app": "WeChat" },
    }))
    .unwrap();
    let res_omitted = mgr
        .execute(req_omitted, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
        .await;
    assert!(res_omitted.ok);
    assert_eq!(ax_calls.load(std::sync::atomic::Ordering::SeqCst), 1);

    let req_allow = validate_computer_use_frame(&json!({
        "type": COMPUTER_USE_MSG,
        "correlationId": "corr-exec-allow",
        "tool": "get_app_state",
        "arguments": { "app": "WeChat" },
        "uiTreeBlocklist": [],
    }))
    .unwrap();
    let res_allow = mgr
        .execute(req_allow, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
        .await;
    assert!(res_allow.ok);
    assert_eq!(ax_calls.load(std::sync::atomic::Ordering::SeqCst), 2);

    // 4. Non-UI-tree tool (screenshot) on WeChat is NOT blocked even when blocklist includes WeChat.
    let req_shot = validate_computer_use_frame(&json!({
        "type": COMPUTER_USE_MSG,
        "correlationId": "corr-exec-shot",
        "tool": "screenshot",
        "arguments": { "app": "WeChat" },
        "uiTreeBlocklist": ["WeChat"],
    }))
    .unwrap();
    let res_shot = mgr
        .execute(req_shot, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
        .await;
    assert!(res_shot.ok, "screenshot must not be blocked: {:?}", res_shot.error);
    assert_eq!(ocu_calls.lock().unwrap().as_slice(), &["screenshot".to_string()]);

    // 5. Action with returnStateAfter=app_state on WeChat succeeds and skips trailing get_app_state.
    ocu_calls.lock().unwrap().clear();
    ax_calls.store(0, std::sync::atomic::Ordering::SeqCst);
    let req_click = validate_computer_use_frame(&json!({
        "type": COMPUTER_USE_MSG,
        "correlationId": "corr-exec-click",
        "tool": "click",
        "arguments": { "app": "WeChat", "x": 10, "y": 10, "returnStateAfter": "app_state" },
        "uiTreeBlocklist": ["WeChat"],
    }))
    .unwrap();
    let res_click = mgr
        .execute(req_click, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
        .await;
    assert!(res_click.ok, "click must succeed: {:?}", res_click.error);
    assert_eq!(ax_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert!(
        !ocu_calls.lock().unwrap().iter().any(|t| t == "get_app_state"),
        "trailing get_app_state must not run for blocked app: {:?}",
        ocu_calls.lock().unwrap()
    );
    assert!(res_click
        .content
        .iter()
        .filter_map(|c| c.get("text").and_then(|v| v.as_str()))
        .any(|t| t.contains("ui_tree_app_blocked:WeChat")));

    // 6. action_batch with returnStateAfter=app_state skips trailing UI tree scan on WeChat.
    ocu_calls.lock().unwrap().clear();
    ax_calls.store(0, std::sync::atomic::Ordering::SeqCst);
    let req_batch = validate_computer_use_frame(&json!({
        "type": COMPUTER_USE_MSG,
        "correlationId": "corr-exec-batch",
        "tool": "action_batch",
        "arguments": {
            "app": "WeChat",
            "stopOnWindowChange": false,
            "returnStateAfter": "app_state",
            "steps": [{ "tool": "sleep", "arguments": { "ms": 10 } }]
        },
        "uiTreeBlocklist": ["WeChat"],
    }))
    .unwrap();
    let res_batch = mgr
        .execute(req_batch, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
        .await;
    assert!(res_batch.ok, "action_batch must succeed: {:?}", res_batch.error);
    assert_eq!(ax_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert!(
        !ocu_calls.lock().unwrap().iter().any(|t| t == "get_app_state"),
        "batch trailing get_app_state must not run for blocked app: {:?}",
        ocu_calls.lock().unwrap()
    );
    assert!(res_batch
        .content
        .iter()
        .filter_map(|c| c.get("text").and_then(|v| v.as_str()))
        .any(|t| t.contains("ui_tree_app_blocked:WeChat")));

    // 7. is_no_app_state_error retry must NOT invoke get_app_state for a blocked app.
    let ocu_retry_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let orc = Arc::clone(&ocu_retry_calls);
    let _ocu_g2 = OcuCallTestHookGuard::install(Arc::new(move |tool, _args| {
        orc.lock().unwrap().push(tool.to_string());
        Ok(json!({
            "isError": true,
            "content": [{ "type": "text", "text": "No app state available" }]
        }))
    }));
    let req_retry = validate_computer_use_frame(&json!({
        "type": COMPUTER_USE_MSG,
        "correlationId": "corr-exec-nostate",
        "tool": "click",
        "arguments": { "app": "Weixin.exe", "x": 5, "y": 5, "returnStateAfter": "none" },
        "uiTreeBlocklist": ["WeChat"],
    }))
    .unwrap();
    let _ = mgr
        .execute(req_retry, Instant::now() + Duration::from_secs(5), rx, arx, None)
        .await;
    assert!(
        !ocu_retry_calls.lock().unwrap().iter().any(|t| t == "get_app_state"),
        "is_no_app_state_error retry must not call get_app_state for blocked app: {:?}",
        ocu_retry_calls.lock().unwrap()
    );
}

#[tokio::test]
pub(super) async fn ui_tree_blocklist_round2_p0_causal_regressions() {
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    let mgr = Arc::new(ComputerUseManager::new());
    let (_tx, rx) = watch::channel(0u64);
    let (_atx, arx) = watch::channel(true);

    // P0 #1: Explicit app string missing text match on includeImage=true fallback still checks resolved target -> 0 OCU tree calls.
    {
        let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let oc = Arc::clone(&ocu_calls);
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, _args| {
            oc.lock().unwrap().push(tool.to_string());
            Ok(json!({ "isError": false, "content": [{ "type": "text", "text": "ok" }] }))
        }));
        let _fg_g = UiTreeForegroundTestHookGuard::install(Arc::new(|req| {
            if req == Some("Chat Window") {
                return Some((Some("Weixin.exe".to_string()), None));
            }
            None
        }));
        let req = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-r2-p01-win",
            "tool": "get_app_state",
            "arguments": { "app": "Chat Window", "includeImage": true },
            "uiTreeBlocklist": ["WeChat"],
        }))
        .unwrap();
        let res = mgr
            .execute(req, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
            .await;
        assert!(!res.ok);
        assert_eq!(res.error.as_deref(), Some("ui_tree_app_blocked:Weixin.exe"));
        assert!(ocu_calls.lock().unwrap().is_empty());
    }

    // P0 #2: Mixed-case .App + custom bundle ID blocks BEFORE delegation, and omitted app locks canonical bundle ID.
    {
        assert!(app_name_matches_owner("SecretChat", "SecretChat.App"));
        let details = vec![MacosWindowDetail {
            bounds: WindowBoundsEntry {
                layer: 0,
                pid: 9001,
                owner_name: "SecretChat".to_string(),
                x: 0.0,
                y: 0.0,
                width: 800.0,
                height: 600.0,
                alpha: 1.0,
            },
            window_id: 77,
            window_title: Some("DM".to_string()),
        }];
        let custom_bl = vec!["com.example.secretchat".to_string()];
        let blocked = resolve_macos_ui_tree_target_from_snapshot(
            Some("SecretChat.App"),
            None,
            &details,
            |pid| (pid == 9001).then(|| "com.example.secretchat".to_string()),
            &custom_bl,
        );
        assert_eq!(blocked, Err("com.example.secretchat".to_string()));

        let allowed_locked = resolve_macos_ui_tree_target_from_snapshot(
            None,
            Some((9002, "Notes".to_string(), None)),
            &[],
            |pid| (pid == 9002).then(|| "com.apple.Notes".to_string()),
            &custom_bl,
        );
        assert_eq!(allowed_locked, Ok(Some("com.apple.Notes".to_string())));
    }

    // P0 #3a: Action with omitted app switches foreground allowed -> WeChat mid-action; trailing get_app_state sees POST-action WeChat -> 0 get_app_state calls.
    {
        let front_is_wechat = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let fw_read = Arc::clone(&front_is_wechat);
        let _fg_g = UiTreeForegroundTestHookGuard::install(Arc::new(move |_req| {
            if fw_read.load(std::sync::atomic::Ordering::SeqCst) {
                Some((Some("WeChat".to_string()), Some("com.tencent.xinwechat".to_string())))
            } else {
                Some((Some("Finder".to_string()), Some("com.apple.finder".to_string())))
            }
        }));
        let fw_flip = Arc::clone(&front_is_wechat);
        let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
        let oc = Arc::clone(&ocu_calls);
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, args| {
            oc.lock().unwrap().push((tool.to_string(), args.clone()));
            if tool == "click" {
                // Simulate clicking switches foreground to WeChat.
                fw_flip.store(true, std::sync::atomic::Ordering::SeqCst);
                return Ok(json!({
                    "isError": false,
                    "content": [{ "type": "text", "text": "clicked" }]
                }));
            }
            if tool == "screenshot" {
                return Ok(json!({
                    "isError": false,
                    "content": [{
                        "type": "image",
                        "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                        "mimeType": "image/png"
                    }]
                }));
            }
            Ok(json!({ "isError": false, "content": [{ "type": "text", "text": "ok" }] }))
        }));
        let req = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-r2-p03-switch",
            "tool": "click",
            "arguments": { "x": 10, "y": 10, "display": 1, "returnStateAfter": "snapshot" },
            "uiTreeBlocklist": ["WeChat"],
        }))
        .unwrap();
        let res = mgr
            .execute(req, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
            .await;
        assert!(res.ok, "click must remain ok: {:?}", res.error);
        let calls = ocu_calls.lock().unwrap().clone();
        assert!(
            !calls.iter().any(|(t, _)| t == "get_app_state"),
            "post-action switch to WeChat must skip get_app_state: {calls:?}"
        );
        // P0 #5: snapshot fallback returns screenshot with NO app parameter + skip note.
        let shot_call = calls.iter().find(|(t, _)| t == "screenshot").expect("expected screenshot fallback");
        assert!(shot_call.1.get("app").is_none(), "blocked snapshot screenshot must strip app: {:?}", shot_call.1);
        assert!(res.content.iter().any(|c| c.get("type").and_then(|v| v.as_str()) == Some("image")));
        assert!(res
            .content
            .iter()
            .filter_map(|c| c.get("text").and_then(|v| v.as_str()))
            .any(|t| t.contains("ui_tree_app_blocked:WeChat")));
    }

    // P0 #3b: action_batch retry on No app state resolves display name "SecretChat.App" -> custom bundle ID -> 0 get_app_state calls.
    {
        let _fg_g = UiTreeForegroundTestHookGuard::install(Arc::new(|req| {
            if req == Some("SecretChat.App") {
                return Some((Some("SecretChat".to_string()), Some("com.example.secretchat".to_string())));
            }
            None
        }));
        let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
        let oc = Arc::clone(&ocu_calls);
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, args| {
            oc.lock().unwrap().push((tool.to_string(), args.clone()));
            if tool == "click" {
                return Ok(json!({
                    "isError": true,
                    "content": [{ "type": "text", "text": "No app state available" }]
                }));
            }
            if tool == "screenshot" {
                return Ok(json!({
                    "isError": false,
                    "content": [{
                        "type": "image",
                        "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                        "mimeType": "image/png"
                    }]
                }));
            }
            Ok(json!({ "isError": false, "content": [{ "type": "text", "text": "ok" }] }))
        }));
        let req = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-r2-p03-batch",
            "tool": "action_batch",
            "arguments": {
                "app": "SecretChat.App",
                "stopOnWindowChange": false,
                "stepRetries": 1,
                "returnStateAfter": "snapshot",
                "steps": [{ "tool": "click", "arguments": { "app": "SecretChat.App", "x": 5, "y": 5 } }]
            },
            "uiTreeBlocklist": ["com.example.secretchat"],
        }))
        .unwrap();
        let res = mgr
            .execute(req, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
            .await;
        let calls = ocu_calls.lock().unwrap().clone();
        assert!(
            !calls.iter().any(|(t, _)| t == "get_app_state"),
            "action_batch retry/trailing must not call get_app_state for custom blocked bundle ID: {calls:?}"
        );
        let shot_call = calls.iter().find(|(t, _)| t == "screenshot").expect("expected batch screenshot fallback");
        assert!(shot_call.1.get("app").is_none());
        assert!(res.content.iter().any(|c| c.get("type").and_then(|v| v.as_str()) == Some("image")));
        assert!(res
            .content
            .iter()
            .filter_map(|c| c.get("text").and_then(|v| v.as_str()))
            .any(|t| t.contains("ui_tree_app_blocked:")));
    }

    // P0 #4: macOS ambiguous/untitled blocked foreground triggers ZERO AX focused-window callbacks and ZERO helper foreground calls.
    {
        let ax_probe_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ax_c = Arc::clone(&ax_probe_calls);
        let (_tx2, mut rx2) = watch::channel(0u64);
        let mk_win = |layer: i64, wid: u32, title: Option<&str>| MacosWindowDetail {
            bounds: WindowBoundsEntry {
                layer,
                pid: 5555,
                owner_name: "WeChat".to_string(),
                x: 10.0,
                y: 10.0,
                width: 600.0,
                height: 500.0,
                alpha: 1.0,
            },
            window_id: wid,
            window_title: title.map(str::to_string),
        };
        let fg_res = resolve_macos_cgwindow_foreground_with_ax_fallback(
            Some((5555, "WeChat".to_string(), Some("com.tencent.xinwechat".to_string()))),
            vec![mk_win(3, 801, Some("Toolbar")), mk_win(0, 802, None)],
            &["WeChat".to_string()],
            Instant::now() + Duration::from_secs(1),
            &mut rx2,
            move |_pid, _dl, _cf| {
                ax_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                None
            },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(ax_probe_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(fg_res.app.as_deref(), Some("WeChat"));

        let helper_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hc = Arc::clone(&helper_calls);
        let _mac_fg_g = MacosCgWindowFgTestHookGuard::install(Arc::new(|| {
            Some(ForegroundContext {
                app: Some("WeChat".to_string()),
                app_id: Some("com.tencent.xinwechat".to_string()),
                window_id: Some(802),
                window_title: None,
                pid: Some(5555),
            })
        }));
        let _helper_fg_g = MacosHelperFgTestHookGuard::install(Arc::new(move || {
            hc.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Some(json!({ "ok": true, "found": true, "windowId": 802, "windowTitle": "WeChat" }))
        }));
        let (nat, _rej) = try_probe_native_foreground(
            Path::new("/Applications/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent"),
            true,
            None,
            None,
            &["WeChat".to_string()],
            Instant::now() + Duration::from_secs(1),
            &mut rx2,
        )
        .await
        .unwrap();
        assert_eq!(helper_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(nat.unwrap().window_title, None);
    }

    // P0 #5: build_blocked_snapshot_screenshot_args strips app/window keys while keeping display/region.
    {
        let orig: Map<String, Value> = serde_json::from_value(json!({
            "app": "WeChat",
            "windowTitle": "Chat",
            "windowId": 42,
            "display": 2,
            "region": { "x": 0, "y": 0, "width": 100, "height": 100 },
            "returnStateAfter": "snapshot",
            "includeImage": true
        }))
        .unwrap();
        let stripped = build_blocked_snapshot_screenshot_args(&orig);
        assert!(stripped.get("app").is_none());
        assert!(stripped.get("windowTitle").is_none());
        assert!(stripped.get("windowId").is_none());
        assert!(stripped.get("returnStateAfter").is_none());
        assert_eq!(stripped.get("display"), Some(&json!(2)));
        assert!(stripped.get("region").is_some());
    }
}

pub(super) struct UiTreePreflightOverrideTestHookGuard;
impl UiTreePreflightOverrideTestHookGuard {
    pub(super) fn install(handler: UiTreePreflightOverrideTestFn) -> Self {
        *ui_tree_preflight_override_test_hook_slot().lock().unwrap() = Some(handler);
        Self
    }
}
impl Drop for UiTreePreflightOverrideTestHookGuard {
    fn drop(&mut self) {
        *ui_tree_preflight_override_test_hook_slot().lock().unwrap() = None;
    }
}

#[tokio::test]
pub(super) async fn ui_tree_blocklist_round3_p0_causal_regressions() {
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    let mgr = Arc::new(ComputerUseManager::new());
    let (_tx, rx) = watch::channel(0u64);
    let (_atx, arx) = watch::channel(true);

    // P0 #1a: Cold helper start switches focus before get_app_state -> re-preflight catches WeChat (0 get_app_state).
    {
        let preflight_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let pc = Arc::clone(&preflight_count);
        let _ov_g = UiTreePreflightOverrideTestHookGuard::install(Arc::new(move |_req| {
            let n = pc.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if n == 0 {
                Some(Ok(UiTreePreflightOutcome::Allowed {
                    canonical_app: Some("com.apple.Notes".to_string()),
                }))
            } else {
                Some(Ok(UiTreePreflightOutcome::Blocked("WeChat".to_string())))
            }
        }));
        let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
        let oc = Arc::clone(&ocu_calls);
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, args| {
            oc.lock().unwrap().push((tool.to_string(), args.clone()));
            Ok(json!({ "isError": false, "content": [{ "type": "text", "text": "ok" }] }))
        }));
        let req = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-r3-p01-switch",
            "tool": "get_app_state",
            "arguments": { "includeImage": true },
            "uiTreeBlocklist": ["WeChat"],
        }))
        .unwrap();
        let res = mgr
            .execute(req, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
            .await;
        assert!(!res.ok);
        assert_eq!(res.error.as_deref(), Some("ui_tree_app_blocked:WeChat"));
        assert!(ocu_calls.lock().unwrap().is_empty(), "must not send get_app_state after focus switch during cold start");
    }

    // P0 #1b: When allowed, verified canonical_app is pinned into OCU get_app_state args so OCU cannot re-pick foreground.
    {
        let _ov_g = UiTreePreflightOverrideTestHookGuard::install(Arc::new(|_req| {
            Some(Ok(UiTreePreflightOutcome::Allowed {
                canonical_app: Some("com.apple.Notes".to_string()),
            }))
        }));
        let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
        let oc = Arc::clone(&ocu_calls);
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, args| {
            oc.lock().unwrap().push((tool.to_string(), args.clone()));
            Ok(json!({ "isError": false, "content": [{ "type": "text", "text": "ok" }] }))
        }));
        let req = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-r3-p01-pin",
            "tool": "get_app_state",
            "arguments": { "includeImage": true },
            "uiTreeBlocklist": ["WeChat"],
        }))
        .unwrap();
        let res = mgr
            .execute(req, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
            .await;
        assert!(res.ok);
        let calls = ocu_calls.lock().unwrap().clone();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "get_app_state");
        assert_eq!(calls[0].1.get("app"), Some(&json!("com.apple.Notes")));
    }

    // P0 #2: Windows EOF / missing identity returns Unverified -> explicit get_app_state fails closed (0 OCU calls);
    // trailing returnStateAfter skips get_app_state while keeping click ok=true.
    {
        let _ov_g = UiTreePreflightOverrideTestHookGuard::install(Arc::new(|_req| {
            Some(Ok(UiTreePreflightOutcome::Unverified("windows_fast_read_eof".to_string())))
        }));
        let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let oc = Arc::clone(&ocu_calls);
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, _args| {
            oc.lock().unwrap().push(tool.to_string());
            Ok(json!({ "isError": false, "content": [{ "type": "text", "text": "clicked" }] }))
        }));
        let req_read = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-r3-p02-eof-read",
            "tool": "get_app_state",
            "arguments": { "includeImage": true },
            "uiTreeBlocklist": ["WeChat"],
        }))
        .unwrap();
        let res_read = mgr
            .execute(req_read, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
            .await;
        assert!(!res_read.ok);
        assert_eq!(res_read.error.as_deref(), Some("ui_tree_target_unverified:windows_fast_read_eof"));
        assert!(ocu_calls.lock().unwrap().is_empty());

        let req_click = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-r3-p02-eof-click",
            "tool": "click",
            "arguments": { "x": 10, "y": 10, "returnStateAfter": "app_state" },
            "uiTreeBlocklist": ["WeChat"],
        }))
        .unwrap();
        let res_click = mgr
            .execute(req_click, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
            .await;
        assert!(res_click.ok, "click must remain ok when trailing identity probe is unverified");
        assert_eq!(ocu_calls.lock().unwrap().as_slice(), &["click".to_string()]);
        assert!(res_click
            .content
            .iter()
            .filter_map(|c| c.get("text").and_then(|v| v.as_str()))
            .any(|t| t.contains("ui_tree_target_unverified:windows_fast_read_eof")));
    }

    // P0 #3: Post-action preflight timeout after click succeeds MUST preserve ok=true and skip get_app_state.
    {
        let _ov_g = UiTreePreflightOverrideTestHookGuard::install(Arc::new(|_req| {
            Some(Err(("deadline_exceeded".to_string(), true)))
        }));
        let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let oc = Arc::clone(&ocu_calls);
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, _args| {
            oc.lock().unwrap().push(tool.to_string());
            Ok(json!({ "isError": false, "content": [{ "type": "text", "text": "clicked" }] }))
        }));
        let req_click = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-r3-p03-timeout",
            "tool": "click",
            "arguments": { "x": 20, "y": 20, "returnStateAfter": "app_state" },
            "uiTreeBlocklist": ["WeChat"],
        }))
        .unwrap();
        let res_click = mgr
            .execute(req_click, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
            .await;
        assert!(res_click.ok, "completed click must stay ok on trailing probe timeout: {:?}", res_click.error);
        assert!(!res_click.timed_out);
        assert_eq!(ocu_calls.lock().unwrap().as_slice(), &["click".to_string()]);
        assert!(res_click
            .content
            .iter()
            .filter_map(|c| c.get("text").and_then(|v| v.as_str()))
            .any(|t| t.contains("ui_tree_target_unverified:deadline_exceeded")));
    }

    // P0 #1c (batch title backfill via list_apps): display-name-only record resolves via mgr.preflight_ui_tree_target
    // to custom blocked bundle ID -> ZERO get_app_state calls!
    {
        let _fg_g = UiTreeForegroundTestHookGuard::install(Arc::new(|req| {
            if req == Some("SecretChat") {
                return Some((Some("SecretChat".to_string()), Some("com.example.secretchat".to_string())));
            }
            None
        }));
        let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let oc = Arc::clone(&ocu_calls);
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, _args| {
            oc.lock().unwrap().push(tool.to_string());
            if tool == "list_apps" {
                return Ok(json!({
                    "isError": false,
                    "content": [{ "type": "text", "text": r#"{"activeApp":"SecretChat"}"# }]
                }));
            }
            Ok(json!({ "isError": false, "content": [{ "type": "text", "text": "ok" }] }))
        }));
        let req_batch = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-r3-p01-listapps",
            "tool": "action_batch",
            "arguments": {
                "stopOnWindowChange": true,
                "expectedWindowTitle": "DM",
                "returnStateAfter": "none",
                "steps": [{ "tool": "sleep", "arguments": { "ms": 10 } }]
            },
            "uiTreeBlocklist": ["com.example.secretchat"],
        }))
        .unwrap();
        let _ = mgr
            .execute(req_batch, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
            .await;
        assert!(
            !ocu_calls.lock().unwrap().iter().any(|t| t == "get_app_state"),
            "batch list_apps title backfill must block display-name-only record resolving to blocked bundle ID: {:?}",
            ocu_calls.lock().unwrap()
        );
    }
}

#[tokio::test]
pub(super) async fn ui_tree_blocklist_round4_p0_causal_regressions() {
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    let mgr = Arc::new(ComputerUseManager::new());
    let (_tx, rx) = watch::channel(0u64);
    let (_atx, arx) = watch::channel(true);

    // P0 #1: macOS non-empty blocklist with missing frontmost identity MUST return Unverified (never Allowed{None}),
    // while empty blocklist preserves original Allowed{None}.
    {
        let explicit_bl = vec!["WeChat".to_string()];
        assert_eq!(
            classify_macos_frontmost_preflight(None, None, &explicit_bl),
            UiTreePreflightOutcome::Unverified("target_identity_unavailable".to_string())
        );
        assert_eq!(
            classify_macos_frontmost_preflight(Some("   "), Some(""), &explicit_bl),
            UiTreePreflightOutcome::Unverified("target_identity_unavailable".to_string())
        );
        assert_eq!(
            classify_macos_frontmost_preflight(None, None, &[]),
            UiTreePreflightOutcome::Allowed { canonical_app: None }
        );
        assert!(ensure_macos_canonical_target_for_blocklist(None, &explicit_bl).is_err());
        assert_eq!(
            ensure_macos_canonical_target_for_blocklist(None, &[]),
            Ok(None)
        );
        assert_eq!(
            ensure_macos_canonical_target_for_blocklist(
                Some("com.apple.Notes".to_string()),
                &explicit_bl
            ),
            Ok(Some("com.apple.Notes".to_string()))
        );
        // Missing frontmost identity via OCU fallback blocks get_app_state with ZERO helper calls.
        let _ov_g = UiTreePreflightOverrideTestHookGuard::install(Arc::new(|_req| {
            Some(Ok(UiTreePreflightOutcome::Unverified("target_identity_unavailable".to_string())))
        }));
        let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let oc = Arc::clone(&ocu_calls);
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, _args| {
            oc.lock().unwrap().push(tool.to_string());
            Ok(json!({ "isError": false, "content": [{ "type": "text", "text": "ok" }] }))
        }));
        let req = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-r4-p01-mac-none",
            "tool": "get_app_state",
            "arguments": { "includeImage": true },
            "uiTreeBlocklist": ["WeChat"],
        }))
        .unwrap();
        let res = mgr
            .execute(req, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
            .await;
        assert!(!res.ok);
        assert_eq!(res.error.as_deref(), Some("ui_tree_target_unverified:target_identity_unavailable"));
        assert!(ocu_calls.lock().unwrap().is_empty());
    }

    // P0 #2: Windows explicit missing target MUST NOT rewrite unrelated allowed foreground (Notepad) into canonical_app.
    {
        let _ov_g = UiTreePreflightOverrideTestHookGuard::install(Arc::new(|req| {
            if req == Some("ClosedApp") {
                return Some(Ok(UiTreePreflightOutcome::Unverified("window_not_found".to_string())));
            }
            Some(Ok(UiTreePreflightOutcome::Allowed {
                canonical_app: Some("notepad".to_string()),
            }))
        }));
        let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let oc = Arc::clone(&ocu_calls);
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, _args| {
            oc.lock().unwrap().push(tool.to_string());
            Ok(json!({ "isError": false, "content": [{ "type": "text", "text": "ok" }] }))
        }));
        let req = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-r4-p02-closed",
            "tool": "get_app_state",
            "arguments": { "app": "ClosedApp", "includeImage": true },
            "uiTreeBlocklist": ["WeChat"],
        }))
        .unwrap();
        let res = mgr
            .execute(req, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
            .await;
        assert!(!res.ok);
        assert_eq!(res.error.as_deref(), Some("ui_tree_target_unverified:window_not_found"));
        assert!(ocu_calls.lock().unwrap().is_empty());
    }

    // P0 #3: Post-action preflight returning authority_revoked preserves succeeded action receipt
    // and dispatches ZERO trailing get_app_state or screenshot calls.
    {
        let _ov_g = UiTreePreflightOverrideTestHookGuard::install(Arc::new(|_req| {
            Some(Err(("authority_revoked".to_string(), false)))
        }));
        let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let oc = Arc::clone(&ocu_calls);
        let _ocu_g = OcuCallTestHookGuard::install(Arc::new(move |tool, _args| {
            oc.lock().unwrap().push(tool.to_string());
            Ok(json!({ "isError": false, "content": [{ "type": "text", "text": "clicked" }] }))
        }));
        let req_click = validate_computer_use_frame(&json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr-r4-p03-revoke",
            "tool": "click",
            "arguments": { "x": 15, "y": 15, "returnStateAfter": "snapshot" },
            "uiTreeBlocklist": ["WeChat"],
        }))
        .unwrap();
        let res_click = mgr
            .execute(req_click, Instant::now() + Duration::from_secs(5), rx.clone(), arx.clone(), None)
            .await;
        assert!(res_click.ok, "completed click must preserve ok=true when trailing preflight is revoked: {:?}", res_click.error);
        assert_eq!(ocu_calls.lock().unwrap().as_slice(), &["click".to_string()]);
    }
}

