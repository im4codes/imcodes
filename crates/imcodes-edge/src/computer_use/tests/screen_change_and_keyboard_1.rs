use super::*;

pub(super) fn encode_16x16_luma_jpeg(block_luma: [u8; 4]) -> Vec<u8> {
    // Encodes a 16x16 baseline grayscale JPEG (2x2 of 8x8 MCUs) with solid DC per block.
    // Uses DC Huffman table: cat=0 -> code 0 (1b); cat=1..=10 -> unary? We build a tiny canonical table.
    // Simpler: use standard JPEG Annex K.3.1 luminance DC table (lengths 0,1,5,1,1,1,1,1,1,0..).
    let mut out = Vec::new();
    out.extend_from_slice(&[0xFF, 0xD8]); // SOI
    // DQT: all 1s so DC coefficient == (luma - 128) * 8 directly
    out.extend_from_slice(&[0xFF, 0xDB, 0x00, 0x43, 0x00]);
    out.extend_from_slice(&[1u8; 64]);
    // SOF0: 8-bit, 16x16, 1 component (Luma)
    out.extend_from_slice(&[
        0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00,
    ]);
    // DHT DC table 0 (Annex K.3.1)
    out.extend_from_slice(&[
        0xFF, 0xC4, 0x00, 0x1F, 0x00,
        0x00, 0x01, 0x05, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0B,
    ]);
    // DHT AC table 0: only EOB (0x00) with 1-bit code 0
    out.extend_from_slice(&[
        0xFF, 0xC4, 0x00, 0x14, 0x10,
        0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00,
    ]);
    // SOS
    out.extend_from_slice(&[0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3F, 0x00]);
    // Bit writer with byte stuffing
    struct Bits { buf: Vec<u8>, acc: u8, n: u8 }
    impl Bits {
        fn push(&mut self, val: u32, len: u8) {
            for i in (0..len).rev() {
                self.acc = (self.acc << 1) | (((val >> i) & 1) as u8);
                self.n += 1;
                if self.n == 8 {
                    self.buf.push(self.acc);
                    if self.acc == 0xFF { self.buf.push(0x00); }
                    self.acc = 0;
                    self.n = 0;
                }
            }
        }
        fn flush(&mut self) {
            if self.n > 0 {
                let pad = 8 - self.n;
                self.push((1u32 << pad) - 1, pad);
            }
        }
    }
    let dc_code = |cat: u8| -> (u32, u8) {
        match cat {
            0 => (0b00, 2),
            1 => (0b010, 3),
            2 => (0b011, 3),
            3 => (0b100, 3),
            4 => (0b101, 3),
            5 => (0b110, 3),
            6 => (0b1110, 4),
            7 => (0b11110, 5),
            8 => (0b111110, 6),
            9 => (0b1111110, 7),
            10 => (0b11111110, 8),
            11 => (0b111111110, 9),
            _ => unreachable!(),
        }
    };
    let mut bw = Bits { buf: Vec::new(), acc: 0, n: 0 };
    let mut prev_dc: i32 = 0;
    for luma in block_luma {
        let dc = (i32::from(luma) - 128) * 8;
        let diff = dc - prev_dc;
        prev_dc = dc;
        let abs = diff.unsigned_abs();
        let cat = if abs == 0 { 0 } else { (32 - abs.leading_zeros()) as u8 };
        let (code, clen) = dc_code(cat);
        bw.push(code, clen);
        if cat > 0 {
            let mag = if diff > 0 { diff as u32 } else { (diff - 1 + (1 << cat)) as u32 };
            bw.push(mag, cat);
        }
        bw.push(0, 1); // AC EOB
    }
    bw.flush();
    out.extend_from_slice(&bw.buf);
    out.extend_from_slice(&[0xFF, 0xD9]); // EOI
    out
}

#[tokio::test]
pub(super) async fn wait_for_screen_change_contract_validation_diffing_and_poll_loop() {
    assert!(is_computer_use_tool(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL));
    assert!(is_kvm_routable_ocu_tool(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL));

    // 1. Validation accepts valid bounds and rejects invalid / conflicting / bad region
    assert!(validate_computer_use_arguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, &Map::new()).is_ok());
    assert!(validate_computer_use_frame(&json!({
        "type": COMPUTER_USE_MSG,
        "correlationId": "corr-wait-valid-01",
        "tool": COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL,
        "arguments": {
            "timeoutMs": 500,
            "pollIntervalMs": 250,
            "threshold": 0.0,
            "includeImage": false,
            "region": { "x": 0, "y": 0, "width": 8, "height": 16 }
        }
    })).is_ok());
    assert!(validate_computer_use_frame(&json!({
        "type": COMPUTER_USE_MSG,
        "correlationId": "corr-wait-valid-02",
        "tool": COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL,
        "arguments": {
            "timeoutMs": 30000,
            "pollIntervalMs": 2000,
            "changeThreshold": 1.0,
            "includeImage": true
        }
    })).is_ok());

    for (bad_args, expected) in [
        (json!({ "timeoutMs": 499 }), "invalid_timeoutMs"),
        (json!({ "timeoutMs": 30001 }), "invalid_timeoutMs"),
        (json!({ "timeoutMs": 500.5 }), "invalid_timeoutMs"),
        (json!({ "pollIntervalMs": 249 }), "invalid_pollIntervalMs"),
        (json!({ "pollIntervalMs": 2001 }), "invalid_pollIntervalMs"),
        (json!({ "threshold": -0.01 }), "invalid_threshold"),
        (json!({ "changeThreshold": 1.01 }), "invalid_threshold"),
        (json!({ "threshold": 0.1, "changeThreshold": 0.2 }), "conflicting_threshold"),
        (json!({ "region": { "x": -1, "y": 0, "width": 8, "height": 8 } }), "invalid_region"),
        (json!({ "region": { "x": 0, "y": 0, "width": 0, "height": 8 } }), "invalid_region"),
        (json!({ "region": { "x": 0, "y": 0, "width": 8, "height": 8, "z": 1 } }), "invalid_region"),
        (json!({ "region": { "x": 0.5, "y": 0, "width": 8, "height": 8 } }), "invalid_region"),
    ] {
        let map = bad_args.as_object().unwrap();
        let err = validate_computer_use_arguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, map).unwrap_err();
        assert_eq!(err, expected, "args={bad_args}");
    }

    // 2. Real JPEG sampling & region / threshold / out-of-bounds checks
    let jpeg_base = encode_16x16_luma_jpeg([40, 40, 40, 40]);
    let jpeg_right = encode_16x16_luma_jpeg([40, 220, 40, 220]); // right half changed
    let jpeg_noise = encode_16x16_luma_jpeg([44, 40, 40, 40]);   // delta 4 <= 12

    // Fast raw-hash path works on arbitrary non-JPEG bytes when region is None & threshold == 0
    let raw_a = sample_screen_frame(b"png-bytes-a", None, 0.0).unwrap();
    let raw_b = sample_screen_frame(b"png-bytes-b", None, 0.0).unwrap();
    assert_eq!(diff_screen_samples(&raw_a, &raw_a, 0.0), (false, 0.0));
    assert_eq!(diff_screen_samples(&raw_a, &raw_b, 0.0), (true, 1.0));

    // Non-JPEG fails closed when pixel diff is requested
    assert_eq!(
        sample_screen_frame(b"not-a-jpeg", None, 0.02).unwrap_err(),
        "unsupported_image_format_for_diff"
    );
    // Out-of-bounds region fails closed
    let oob = ScreenRegion { x: 10, y: 0, width: 8, height: 8 };
    assert_eq!(
        sample_screen_frame(&jpeg_base, Some(oob), 0.02).unwrap_err(),
        "region_out_of_bounds"
    );

    let s_base_full = sample_screen_frame(&jpeg_base, None, 0.02).unwrap();
    let s_right_full = sample_screen_frame(&jpeg_right, None, 0.02).unwrap();
    let s_noise_full = sample_screen_frame(&jpeg_noise, None, 0.02).unwrap();
    assert_eq!(diff_screen_samples(&s_base_full, &s_base_full, 0.02), (false, 0.0));
    assert!(diff_screen_samples(&s_base_full, &s_right_full, 0.02).0);
    assert_eq!(diff_screen_samples(&s_base_full, &s_noise_full, 0.02), (false, 0.0));

    let left_reg = ScreenRegion { x: 0, y: 0, width: 8, height: 16 };
    let right_reg = ScreenRegion { x: 8, y: 0, width: 8, height: 16 };
    let s_base_left = sample_screen_frame(&jpeg_base, Some(left_reg), 0.02).unwrap();
    let s_right_left = sample_screen_frame(&jpeg_right, Some(left_reg), 0.02).unwrap();
    assert_eq!(diff_screen_samples(&s_base_left, &s_right_left, 0.02), (false, 0.0));
    let s_base_right = sample_screen_frame(&jpeg_base, Some(right_reg), 0.02).unwrap();
    let s_right_right = sample_screen_frame(&jpeg_right, Some(right_reg), 0.02).unwrap();
    assert!(diff_screen_samples(&s_base_right, &s_right_right, 0.02).0);

    // 3. Poll loop: static timeout returns changed=false with zero images
    let mk_img_payload = |bytes: &[u8]| ComputerUseResultPayload {
        ok: true,
        content: vec![json!({
            "type": "image",
            "data": BASE64_STANDARD.encode(bytes),
            "mimeType": "image/jpeg",
        })],
        error: None,
        timed_out: false,
        truncated: false,
    };
    let (_cancel_tx, mut cancel_rx) = watch::channel(0u64);
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let args_static = json!({ "timeoutMs": 600, "pollIntervalMs": 250 })
        .as_object()
        .unwrap()
        .clone();
    let c1 = Arc::clone(&calls);
    let static_res = run_wait_for_screen_change_with(
        &args_static,
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
        true,
        |cap_args, cap_deadline| {
            assert_eq!(cap_args.get("imageFormat").and_then(|v| v.as_str()), Some("jpeg"));
            assert_eq!(cap_args.get("includeImage").and_then(|v| v.as_bool()), Some(true));
            assert!(remaining_until(cap_deadline) <= Duration::from_millis(650));
            c1.fetch_add(1, Ordering::AcqRel);
            let frame = jpeg_base.clone();
            async move { mk_img_payload(&frame) }
        },
        || false,
        || std::future::pending::<()>(),
    )
    .await;
    assert!(static_res.ok);
    assert!(static_res.content.iter().all(|i| i.get("type").and_then(|v| v.as_str()) != Some("image")));
    let static_body: Value = serde_json::from_str(static_res.content[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(static_body["ok"], true);
    assert_eq!(static_body["changed"], false);
    assert_eq!(static_body["timedOut"], true);
    assert!(static_body["samples"].as_u64().unwrap() >= 2);

    // 4. Poll loop: change triggers immediately; includeImage=true attaches latest image
    calls.store(0, Ordering::Release);
    let c2 = Arc::clone(&calls);
    let args_change = json!({ "timeoutMs": 2000, "pollIntervalMs": 250, "includeImage": true })
        .as_object()
        .unwrap()
        .clone();
    let change_res = run_wait_for_screen_change_with(
        &args_change,
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
        false,
        |_cap_args, _cap_deadline| {
            let n = c2.fetch_add(1, Ordering::AcqRel) + 1;
            let frame = if n >= 2 { jpeg_right.clone() } else { jpeg_base.clone() };
            async move { mk_img_payload(&frame) }
        },
        || false,
        || std::future::pending::<()>(),
    )
    .await;
    assert!(change_res.ok);
    assert!(change_res.content.iter().any(|i| i.get("type").and_then(|v| v.as_str()) == Some("image")));
    let change_body: Value = serde_json::from_str(change_res.content[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(change_body["changed"], true);
    assert_eq!(change_body["timedOut"], false);
    assert_eq!(change_body["samples"], 2);

    // 5. Screenshot error propagates immediately (never masked as changed=false) and strips leaked image
    let err_res = run_wait_for_screen_change_with(
        &args_static,
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
        false,
        |_cap_args, _cap_deadline| async move {
            ComputerUseResultPayload {
                ok: false,
                content: vec![
                    json!({ "type": "text", "text": "kvm_timeout" }),
                    json!({ "type": "image", "data": "AAAA", "mimeType": "image/jpeg" }),
                ],
                error: Some("kvm_timeout".to_string()),
                timed_out: true,
                truncated: false,
            }
        },
        || false,
        || std::future::pending::<()>(),
    )
    .await;
    assert!(!err_res.ok);
    assert_eq!(err_res.error.as_deref(), Some("kvm_timeout"));
    assert!(err_res.timed_out);
    assert!(err_res.content.iter().all(|i| i.get("type").and_then(|v| v.as_str()) != Some("image")));

    // 6. Cancel aborts promptly with authority_revoked
    let (canc_tx, mut canc_rx) = watch::channel(0u64);
    let t_canc = Instant::now();
    let canc_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        let _ = canc_tx.send(1);
    });
    let canc_res = run_wait_for_screen_change_with(
        &json!({ "timeoutMs": 5000, "pollIntervalMs": 500 }).as_object().unwrap(),
        Instant::now() + Duration::from_secs(5),
        &mut canc_rx,
        false,
        |_cap_args, _cap_deadline| {
            let frame = jpeg_base.clone();
            async move { mk_img_payload(&frame) }
        },
        || false,
        || std::future::pending::<()>(),
    )
    .await;
    canc_task.await.unwrap();
    assert!(!canc_res.ok);
    assert_eq!(canc_res.error.as_deref(), Some("authority_revoked"));
    assert!(t_canc.elapsed() < Duration::from_millis(1000));

    // 7. R2 P0 #1: Real normalize_ocu_result + compress_desktop_images_if_needed with PNG (zlib fixed/Paeth/dynamic) and JPEG
    const PNG_16X16_DARK: &[u8] = &[137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 16, 0, 0, 0, 16, 8, 2, 0, 0, 0, 144, 145, 104, 54, 0, 0, 0, 20, 73, 68, 65, 84, 120, 218, 99, 16, 33, 17, 48, 140, 106, 24, 213, 48, 124, 53, 0, 0, 232, 101, 60, 1, 158, 100, 172, 185, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130];
    const PNG_32X16_DARK: &[u8] = &[137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 32, 0, 0, 0, 16, 8, 2, 0, 0, 0, 248, 98, 234, 14, 0, 0, 0, 27, 73, 68, 65, 84, 120, 218, 99, 16, 161, 49, 96, 24, 181, 96, 212, 130, 81, 11, 70, 45, 24, 181, 96, 40, 88, 0, 0, 219, 85, 120, 1, 74, 188, 5, 36, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130];
    const PNG_32X16_REGION_CHANGED: &[u8] = &[137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 32, 0, 0, 0, 16, 8, 2, 0, 0, 0, 248, 98, 234, 14, 0, 0, 0, 34, 73, 68, 65, 84, 120, 218, 99, 16, 161, 49, 96, 0, 226, 15, 56, 192, 168, 5, 163, 22, 140, 36, 11, 104, 158, 209, 70, 45, 24, 181, 128, 50, 0, 0, 0, 239, 29, 16, 193, 5, 233, 79, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130];
    const PNG_8X16_DARK: &[u8] = &[137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 8, 0, 0, 0, 16, 8, 2, 0, 0, 0, 164, 232, 169, 42, 0, 0, 0, 17, 73, 68, 65, 84, 120, 218, 99, 16, 193, 1, 24, 70, 37, 6, 66, 2, 0, 114, 233, 30, 1, 46, 165, 39, 10, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130];
    const PNG_16X16_PAETH: &[u8] = &[137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 16, 0, 0, 0, 16, 8, 2, 0, 0, 0, 144, 145, 104, 54, 0, 0, 0, 102, 73, 68, 65, 84, 120, 218, 99, 100, 96, 96, 16, 52, 229, 38, 30, 177, 200, 179, 71, 10, 178, 115, 19, 143, 72, 208, 32, 79, 72, 67, 36, 154, 82, 162, 108, 144, 71, 19, 193, 227, 7, 121, 152, 10, 52, 107, 177, 104, 144, 71, 117, 15, 1, 79, 203, 155, 18, 29, 74, 242, 132, 3, 42, 18, 170, 65, 30, 119, 248, 208, 54, 30, 176, 7, 3, 166, 134, 72, 156, 81, 97, 74, 200, 6, 172, 33, 134, 170, 193, 20, 71, 4, 35, 169, 65, 179, 33, 146, 96, 224, 2, 0, 78, 81, 47, 199, 202, 88, 97, 71, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130];
    let png_dyn = BASE64_STANDARD
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAABNElEQVR42g2PNxLEIBDAyLBggsGwJJv///KuVaGRCICsRHpB6ZPDU5N0yMcTUogIWO8Z5S5k5FJ6gB6qgDbXIfnGyOIowJX2Szh9gBCfjeTqK4ztyWteDxKGcsPszC/7BTSLWKyAUyRGS7cbnoUhX8Lzrq3bgukKmhJcowYmaC0rIu3MsEQ574pdU527ff4djLTvk+XWxl+DtTCLUheg0vGoPm7cqYT5ktfz/4S9/CvyhM8VS2egykw+6rbpWGIeYszfbcXThBIxn8PHkAStA9tlZgE/827SXSklbs/+yai13k6aIq0Kzo9gQ94DFDG0bwnXoByU6kLl550tv3dSMcH1yVCyI9HAnhLX0969o5skNXxLT7is2Zvew/1ZF7Dpa/kV3NY78ctSOEca146axrk2kP8A8eUZxi4YsAMAAAAASUVORK5CYII=")
        .unwrap();

    // Verify Paeth + Sub + dynamic Huffman PNG decode cleanly
    assert!(sample_screen_frame(PNG_16X16_PAETH, None, 0.02).is_ok());
    assert!(sample_screen_frame(&png_dyn, None, 0.02).is_ok());

    // Exercise real normalize_ocu_result + compress_desktop_images_if_needed with PNG (Linux keeps PNG).
    // Windows invokes PowerShell System.Drawing to re-encode PNG->JPEG, which can exceed 600ms on cold CI runners.
    #[cfg(target_os = "windows")]
    {
        let (_w_tx, mut w_rx) = watch::channel(0u64);
        let warm_raw = json!({
            "content": [{
                "type": "image",
                "data": BASE64_STANDARD.encode(PNG_16X16_DARK),
                "mimeType": "image/png"
            }]
        });
        let mut warm_args = Map::new();
        warm_args.insert("imageFormat".to_string(), json!("jpeg"));
        let mut warm_payload = normalize_ocu_result("screenshot", &warm_args, &warm_raw);
        compress_desktop_images_if_needed(
            &mut warm_payload,
            &warm_args,
            Instant::now() + Duration::from_secs(20),
            &mut w_rx,
        )
        .await;
    }
    let desktop_unchanged_timeout_ms = if cfg!(target_os = "windows") { 8_000 } else { 600 };
    let desktop_changed_timeout_ms = if cfg!(target_os = "windows") { 15_000 } else { 2_000 };
    let desktop_outer_timeout = Duration::from_secs(if cfg!(target_os = "windows") { 30 } else { 5 });
    let (_c_tx, mut c_rx) = watch::channel(0u64);
    let c_rx_poll = c_rx.clone();
    let desktop_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let dc = Arc::clone(&desktop_calls);
    let desktop_norm_res = run_wait_for_screen_change_with(
        &json!({ "timeoutMs": desktop_unchanged_timeout_ms, "pollIntervalMs": 250, "region": { "x": 1, "y": 1, "width": 8, "height": 8 }, "threshold": 0.02 })
            .as_object()
            .unwrap(),
        Instant::now() + desktop_outer_timeout,
        &mut c_rx,
        true,
        |cap_args, cap_deadline| {
            let mut cancel_c = c_rx_poll.clone();
            let n = dc.fetch_add(1, Ordering::AcqRel) + 1;
            let bytes = if n >= 2 { PNG_32X16_DARK } else { PNG_16X16_DARK };
            async move {
                let raw = json!({
                    "content": [{
                        "type": "image",
                        "data": BASE64_STANDARD.encode(bytes),
                        "mimeType": "image/png"
                    }]
                });
                let mut p = normalize_ocu_result("screenshot", &cap_args, &raw);
                compress_desktop_images_if_needed(&mut p, &cap_args, cap_deadline, &mut cancel_c).await;
                p
            }
        },
        || false,
        || std::future::pending::<()>(),
    )
    .await;
    assert!(desktop_norm_res.ok, "{desktop_norm_res:?}");
    assert!(desktop_norm_res.content.iter().all(|i| i.get("type").and_then(|v| v.as_str()) != Some("image")));
    // P0 #3: 16x16 vs 32x16 with identical region pixels -> changed: false, timedOut: true, diffRatio: 0
    let dn_body: Value = serde_json::from_str(desktop_norm_res.content[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(dn_body["changed"], false, "{dn_body}");
    assert_eq!(dn_body["timedOut"], true, "{dn_body}");
    assert_eq!(dn_body["diffRatio"], 0.0, "{dn_body}");

    // P0 #3: 16x16 vs 32x16 with changed region -> changed: true (and includeImage: true attaches image)
    desktop_calls.store(0, Ordering::Release);
    let dc2 = Arc::clone(&desktop_calls);
    let c_rx_poll2 = c_rx.clone();
    let desktop_changed_res = run_wait_for_screen_change_with(
        &json!({ "timeoutMs": desktop_changed_timeout_ms, "pollIntervalMs": 250, "region": { "x": 1, "y": 1, "width": 8, "height": 8 }, "threshold": 0.02, "includeImage": true })
            .as_object()
            .unwrap(),
        Instant::now() + desktop_outer_timeout,
        &mut c_rx,
        true,
        |cap_args, cap_deadline| {
            let mut cancel_c = c_rx_poll2.clone();
            let n = dc2.fetch_add(1, Ordering::AcqRel) + 1;
            let bytes = if n >= 2 { PNG_32X16_REGION_CHANGED } else { PNG_16X16_DARK };
            async move {
                let raw = json!({
                    "content": [{
                        "type": "image",
                        "data": BASE64_STANDARD.encode(bytes),
                        "mimeType": "image/png"
                    }]
                });
                let mut p = normalize_ocu_result("screenshot", &cap_args, &raw);
                compress_desktop_images_if_needed(&mut p, &cap_args, cap_deadline, &mut cancel_c).await;
                p
            }
        },
        || false,
        || std::future::pending::<()>(),
    )
    .await;
    assert!(desktop_changed_res.ok, "{desktop_changed_res:?}");
    assert!(desktop_changed_res.content.iter().any(|i| i.get("type").and_then(|v| v.as_str()) == Some("image")));
    let dc_body: Value = serde_json::from_str(desktop_changed_res.content[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(dc_body["changed"], true, "{dc_body}");

    // P0 #3: shrunk frame makes region out of bounds -> region_out_of_bounds; full-frame resize without region -> changed: true
    let r_16 = ScreenRegion { x: 1, y: 1, width: 8, height: 8 };
    assert_eq!(sample_screen_frame(PNG_8X16_DARK, Some(r_16), 0.02).unwrap_err(), "region_out_of_bounds");
    let full_16 = sample_screen_frame(PNG_16X16_DARK, None, 0.02).unwrap();
    let full_32 = sample_screen_frame(PNG_32X16_DARK, None, 0.02).unwrap();
    assert_eq!(diff_screen_samples(&full_16, &full_32, 0.02), (true, 1.0));

    // 8. R2 P0 #2: slow baseline exceeding timeoutMs (with 30s outer deadline) times out promptly
    let t_slow_base = Instant::now();
    let slow_base_res = run_wait_for_screen_change_with(
        &json!({ "timeoutMs": 500, "pollIntervalMs": 250 }).as_object().unwrap(),
        Instant::now() + Duration::from_secs(30),
        &mut c_rx,
        false,
        |_cap_args, cap_deadline| {
            let frame = jpeg_base.clone();
            async move {
                assert!(remaining_until(cap_deadline) <= Duration::from_millis(600));
                tokio::time::sleep(Duration::from_millis(1200)).await;
                mk_img_payload(&frame)
            }
        },
        || false,
        || std::future::pending::<()>(),
    )
    .await;
    assert!(!slow_base_res.ok);
    assert!(slow_base_res.timed_out);
    assert_eq!(slow_base_res.error.as_deref(), Some("screenshot_timeout"));
    assert!(t_slow_base.elapsed() < Duration::from_millis(1000));

    // 9. R2 P0 #2: late changing frame past wait deadline returns timedOut:true, changed:false, samples:1
    calls.store(0, Ordering::Release);
    let c3 = Arc::clone(&calls);
    let t_late = Instant::now();
    let late_res = run_wait_for_screen_change_with(
        &json!({ "timeoutMs": 500, "pollIntervalMs": 250, "threshold": 0.0 }).as_object().unwrap(),
        Instant::now() + Duration::from_secs(30),
        &mut c_rx,
        false,
        |_cap_args, cap_deadline| {
            let n = c3.fetch_add(1, Ordering::AcqRel) + 1;
            let frame = if n >= 2 { jpeg_right.clone() } else { jpeg_base.clone() };
            async move {
                if n >= 2 {
                    assert!(remaining_until(cap_deadline) <= Duration::from_millis(350));
                    tokio::time::sleep(Duration::from_millis(450)).await;
                }
                mk_img_payload(&frame)
            }
        },
        || false,
        || std::future::pending::<()>(),
    )
    .await;
    assert!(late_res.ok);
    assert!(late_res.content.iter().all(|i| i.get("type").and_then(|v| v.as_str()) != Some("image")));
    let late_body: Value = serde_json::from_str(late_res.content[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(late_body["changed"], false, "{late_body}");
    assert_eq!(late_body["timedOut"], true, "{late_body}");
    assert_eq!(late_body["samples"], 1, "{late_body}");
    assert!(t_late.elapsed() < Duration::from_millis(1000));

    // 10. R2 P0 #4: KVM read-only wait timeout must NOT call hid_controller().release_all()
    let driver = Arc::new(MockBatchKvmDriver::new());
    let plugin = Arc::new(crate::kvm::KvmPlugin::from_driver(Arc::clone(&driver) as Arc<dyn crate::kvm::driver::KvmDriver>));
    let mut mgr_inner = ComputerUseManager::new().with_kvm_plugin(Arc::clone(&plugin));
    mgr_inner.test_force_missing_desktop_ocu = true;
    let mgr = Arc::new(mgr_inner);
    let (ws_tx, mut ws_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    plugin.on_authenticated(ws_tx, auth_rx.clone());
    let _ = tokio::time::timeout(Duration::from_secs(10), ws_rx.recv()).await;

    // Pre-press key and mouse button
    plugin.hid_controller().send_key("KeyA", crate::kvm::driver::KvmInputAction::Pressed).await.unwrap();
    plugin.hid_controller().send_mouse_button("left", crate::kvm::driver::KvmInputAction::Pressed).await.unwrap();
    let ops_before = driver.hid_ops.lock().unwrap().len();
    driver.snap_delay_ms.store(1200, Ordering::Release);

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let t_kvm_wait = Instant::now();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_kvm_wait_no_release",
            "tool": COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL,
            "arguments": { "timeoutMs": 500, "pollIntervalMs": 250 },
            "timeoutMs": 5000
        }),
        out_tx,
        auth_rx,
    )
    .await;
    let kvm_res = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(kvm_res["ok"], false, "{kvm_res}");
    assert_eq!(kvm_res["timedOut"], true, "{kvm_res}");
    assert!(t_kvm_wait.elapsed() < Duration::from_millis(1200), "elapsed={:?}", t_kvm_wait.elapsed());
    let ops_after = driver.hid_ops.lock().unwrap().clone();
    assert_eq!(ops_after.len(), ops_before, "read-only wait must not emit HID release ops: {ops_after:?}");
    let (pressed_keys, pressed_btns) = plugin.hid_controller().pressed_state().await;
    assert!(pressed_keys.iter().any(|k| k == "KeyA"), "pressed_keys={pressed_keys:?}");
    assert!(pressed_btns.iter().any(|b| b == "left"), "pressed_btns={pressed_btns:?}");
}

#[cfg(unix)]
#[tokio::test]
pub(super) async fn wait_for_screen_change_cleans_transcode_scratch_dir_on_cancel_and_deadline() {
    use std::os::unix::fs::PermissionsExt as _;

    let stub_dir = std::env::temp_dir().join(format!("imcodes-cu-sips-stub-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&stub_dir).unwrap();
    let _stub_guard = TempScratchDirGuard::new(stub_dir.clone());
    let stub = stub_dir.join("slow-sips.sh");
    let marker = stub_dir.join("entered.flag");
    std::fs::write(
        &stub,
        format!("#!/bin/sh\ntouch '{}'\nsleep 3\n", marker.display()),
    )
    .unwrap();
    let mut perms = std::fs::metadata(&stub).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&stub, perms).unwrap();

    let png_bytes: &[u8] = &[
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 16, 0, 0, 0, 16,
        8, 2, 0, 0, 0, 144, 145, 104, 54, 0, 0, 0, 20, 73, 68, 65, 84, 120, 218, 99, 16, 33, 17,
        48, 140, 106, 24, 213, 48, 124, 53, 0, 0, 232, 101, 60, 1, 158, 100, 172, 185, 0, 0, 0,
        0, 73, 69, 78, 68, 174, 66, 96, 130,
    ];

    // Case 1: cancel drops outer wait future while slow transcoder is running after in.img write
    let scratch_cancel = std::env::temp_dir().join(format!("imcodes-ocu-img-cancel-{}", uuid::Uuid::new_v4()));
    let (canc_tx, mut canc_rx) = watch::channel(0u64);
    let canc_poll = canc_rx.clone();
    let marker_c = marker.clone();
    let stub_c = stub.clone();
    let scratch_c = scratch_cancel.clone();
    let scratch_check = scratch_cancel.clone();
    let canc_task = tokio::spawn(async move {
        for _ in 0..200 {
            if marker_c.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(marker_c.exists(), "slow transcoder stub should have started");
        assert!(scratch_check.join("in.img").exists(), "in.img should exist while transcoding");
        let _ = canc_tx.send(1);
    });
    let canc_res = run_wait_for_screen_change_with(
        &json!({ "timeoutMs": 5000, "pollIntervalMs": 250 }).as_object().unwrap(),
        Instant::now() + Duration::from_secs(10),
        &mut canc_rx,
        true,
        |_cap_args, cap_deadline| {
            let mut rx = canc_poll.clone();
            let s = stub_c.clone();
            let sc = scratch_c.clone();
            async move {
                let _ = transcode_image_with_tool_in_scratch(
                    &s, sc, png_bytes, "jpeg", 60, 1280, false, cap_deadline, &mut rx,
                )
                .await;
                ComputerUseResultPayload::failure("unexpected", false)
            }
        },
        || false,
        || std::future::pending::<()>(),
    )
    .await;
    canc_task.await.unwrap();
    assert!(!canc_res.ok);
    assert_eq!(canc_res.error.as_deref(), Some("authority_revoked"));
    assert!(!scratch_cancel.join("in.img").exists(), "in.img must be cleaned on cancel");
    assert!(!scratch_cancel.exists(), "scratch dir must be cleaned on cancel");
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(!scratch_cancel.exists(), "scratch dir must remain absent after cancel");

    // Case 2: effective deadline drops outer wait future while slow transcoder is running
    let _ = std::fs::remove_file(&marker);
    let scratch_dl = std::env::temp_dir().join(format!("imcodes-ocu-img-deadline-{}", uuid::Uuid::new_v4()));
    let (_dl_tx, mut dl_rx) = watch::channel(0u64);
    let dl_poll = dl_rx.clone();
    let stub_d = stub.clone();
    let scratch_d = scratch_dl.clone();
    let t_dl = Instant::now();
    let dl_res = run_wait_for_screen_change_with(
        &json!({ "timeoutMs": 500, "pollIntervalMs": 250 }).as_object().unwrap(),
        Instant::now() + Duration::from_secs(10),
        &mut dl_rx,
        true,
        |_cap_args, cap_deadline| {
            let mut rx = dl_poll.clone();
            let s = stub_d.clone();
            let sc = scratch_d.clone();
            async move {
                let _ = transcode_image_with_tool_in_scratch(
                    &s, sc, png_bytes, "jpeg", 60, 1280, false, cap_deadline, &mut rx,
                )
                .await;
                ComputerUseResultPayload::failure("unexpected", false)
            }
        },
        || false,
        || std::future::pending::<()>(),
    )
    .await;
    assert!(!dl_res.ok);
    assert!(dl_res.timed_out);
    assert_eq!(dl_res.error.as_deref(), Some("screenshot_timeout"));
    assert!(t_dl.elapsed() < Duration::from_millis(1200));
    assert!(marker.exists(), "slow transcoder stub should have started before deadline");
    assert!(!scratch_dl.join("in.img").exists(), "in.img must be cleaned on deadline");
    assert!(!scratch_dl.exists(), "scratch dir must be cleaned on deadline");
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(!scratch_dl.exists(), "scratch dir must remain absent after deadline");
}

#[tokio::test]
pub(super) async fn temp_scratch_dir_guard_cleanup_stays_armed_if_cancelled_mid_await() {
    use std::future::Future as _;
    use std::task::{Context, Waker};

    for attempt in 0..20 {
        let dir = std::env::temp_dir().join(format!(
            "imcodes-cu-guard-cancel-{}-{}",
            attempt,
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("in.img");
        std::fs::write(&file, b"payload").unwrap();

        let guard = TempScratchDirGuard::new(dir.clone());
        let mut fut = Box::pin(guard.cleanup());
        let mut cx = Context::from_waker(Waker::noop());
        let first_poll = fut.as_mut().poll(&mut cx);
        // Drop while tokio::fs::remove_dir_all is still pending on the blocking pool.
        drop(fut);

        let file_exists = file.exists();
        let dir_exists = dir.exists();
        if dir_exists {
            let _ = std::fs::remove_dir_all(&dir);
        }
        assert!(
            !file_exists,
            "in.img must be removed synchronously when cleanup() is dropped mid-await (attempt={attempt}, first_poll={first_poll:?})"
        );
        assert!(
            !dir_exists,
            "scratch dir must be removed synchronously when cleanup() is dropped mid-await (attempt={attempt}, first_poll={first_poll:?})"
        );
    }
}

#[test]
pub(super) fn fast_coordinate_click_helpers_and_linux_utf8_locale_work_safely() {
    let mut click_args = Map::new();
    click_args.insert("app".to_string(), json!("LibreOffice"));
    click_args.insert("x".to_string(), json!(120.5));
    click_args.insert("y".to_string(), json!(240.0));
    click_args.insert("button".to_string(), json!("right"));
    click_args.insert("clicks".to_string(), json!(2));
    let parsed = parse_fast_coordinate_click_args("click", &click_args).unwrap();
    assert_eq!(parsed.app.as_deref(), Some("LibreOffice"));
    assert!(!parsed.coords_are_screen);
    assert_eq!(parsed.button, CoordinateClickButton::Right);
    assert_eq!(parsed.clicks, 2);
    assert!(!parsed.smooth);

    let mut smooth_args = click_args.clone();
    smooth_args.insert("smooth".to_string(), json!(true));
    let parsed_smooth = parse_fast_coordinate_click_args("click", &smooth_args).unwrap();
    assert!(parsed_smooth.smooth);
    assert!(!should_use_direct_coordinate_click_for_platform(true, &parsed_smooth));
    assert!(should_use_direct_coordinate_click_for_platform(false, &parsed_smooth));
    assert!(should_use_direct_coordinate_click_for_platform(true, &parsed));

    let mut elem_args = click_args.clone();
    elem_args.insert("element_index".to_string(), json!(4));
    assert!(parse_fast_coordinate_click_args("click", &elem_args).is_none());

    let ps_script = build_windows_sendinput_ps_script();
    assert!(ps_script.contains("ClickCoordinate"));
    assert!(ps_script.contains("VerifyHitTarget"));
    assert!(ps_script.contains("FastResult"));
    assert!(ps_script.contains("InnerException"));
    assert!(!ps_script.contains("hitPid == targetPid"));
    assert!(ps_script.contains("WindowFromPoint"));
    assert!(ps_script.contains("direct_input_partial_delivery"));

    // Windows fast-input response parsing preserves partial delivery & PowerShell MethodInvocationException-wrapped messages
    assert_eq!(
        parse_windows_fast_input_response(
            r#"{"id":7,"ok":false,"code":"Exception calling \"TypeText\" with \"2\" argument(s): \"direct_input_partial_delivery\"","partial":true,"timedOut":false}"#,
            7
        ),
        Some(DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: false,
        })
    );
    assert_eq!(
        parse_windows_fast_input_response(
            r#"{"id":8,"ok":false,"error":"Exception calling \"SendSegments\": \"direct_input_partial_delivery\""}"#,
            8
        ),
        Some(DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: false,
        })
    );

    // Session-bound Windows helper invalidation across session A -> session B -> no active session
    let mut slot: Option<SessionBoundClient<&'static str>> = Some(SessionBoundClient {
        session_id: 1,
        client: "helper_A",
    });
    assert_eq!(reconcile_session_bound_slot(&mut slot, Some(1)), Ok(None));
    assert_eq!(reconcile_session_bound_slot(&mut slot, Some(2)), Ok(Some("helper_A")));
    assert!(slot.is_none());
    slot = Some(SessionBoundClient {
        session_id: 2,
        client: "helper_B",
    });
    assert_eq!(reconcile_session_bound_slot(&mut slot, Some(2)), Ok(None));
    assert_eq!(
        reconcile_session_bound_slot(&mut slot, None),
        Err(DirectInputOutcome::Fallback(
            "no_active_windows_user_session".to_string()
        ))
    );

    let windows = vec![
        WindowBoundsEntry {
            layer: 0,
            pid: 9999,
            owner_name: "FrontModal".to_string(),
            x: 200.0,
            y: 250.0,
            width: 150.0,
            height: 150.0,
            alpha: 1.0,
        },
        WindowBoundsEntry {
            layer: 0,
            pid: 4242,
            owner_name: "LibreOffice".to_string(),
            x: 100.0,
            y: 50.0,
            width: 1200.0,
            height: 800.0,
            alpha: 1.0,
        },
    ];
    // Occluded point inside LibreOffice fails pre-dispatch before sending mouse events
    assert_eq!(
        resolve_target_window_screen_point(&windows, "LibreOffice", 120.0, 240.0, None),
        Err("window_occluded")
    );
    // Non-occluded point in same non-zero-origin window succeeds
    assert_eq!(
        resolve_target_window_screen_point(&windows, "libreoffice.app", 20.0, 20.0, None),
        Ok((120.0, 70.0))
    );
    assert_eq!(
        resolve_target_window_screen_point(&windows, "org.libreoffice.script", 10.0, 20.0, Some(4242)),
        Ok((110.0, 70.0))
    );
    assert_eq!(
        resolve_target_window_screen_point(&windows, "LibreOffice", 1250.0, 20.0, None),
        Err("coords_out_of_window")
    );

    let stacking = parse_x11_client_list_stacking("_NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x100, 0x200");
    assert_eq!(stacking, vec![0x100, 0x200]);
    let mut x11_map = HashMap::new();
    x11_map.insert(0x100, WindowBoundsEntry { layer: 0, pid: 0, owner_name: String::new(), x: 100.0, y: 50.0, width: 800.0, height: 600.0, alpha: 1.0 });
    x11_map.insert(0x200, WindowBoundsEntry { layer: 0, pid: 0, owner_name: String::new(), x: 150.0, y: 100.0, width: 200.0, height: 200.0, alpha: 1.0 });
    assert_eq!(check_x11_window_occlusion(&stacking, 0x100, &x11_map, 200.0, 150.0), Err("window_occluded"));
    assert_eq!(check_x11_window_occlusion(&stacking, 0x100, &x11_map, 110.0, 60.0), Ok(()));
    // Unverified upper window geometry (e.g. stacking [100, 101] with 101 missing) must NEVER return Ok(())
    let mut incomplete_x11_map = HashMap::new();
    incomplete_x11_map.insert(0x100, WindowBoundsEntry { layer: 0, pid: 0, owner_name: String::new(), x: 100.0, y: 50.0, width: 800.0, height: 600.0, alpha: 1.0 });
    assert_eq!(
        check_x11_window_occlusion(&[0x100, 0x101], 0x100, &incomplete_x11_map, 110.0, 60.0),
        Err("linux_occlusion_unverified")
    );
    assert_eq!(build_linux_smooth_mousemove_steps(0.0, 0.0, 100.0, 50.0, 4), vec![(25, 13), (50, 25), (75, 38), (100, 50)]);

    // Partial delivery & mid-stream cancellation/deadline tests for keyboard chunk loop
    let cancel_false = std::sync::atomic::AtomicBool::new(false);
    let mut chunk_count = 0usize;
    let partial_res = execute_keyboard_segments_cancellable(
        "abc\tdef",
        Instant::now() + Duration::from_secs(5),
        &cancel_false,
        |_units| {
            chunk_count += 1;
            if chunk_count == 2 {
                Err("device_error".to_string())
            } else {
                Ok(())
            }
        },
        |_kc| Ok(()),
    );
    assert_eq!(
        partial_res,
        DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: false,
        }
    );

    let cancel_mid = std::sync::atomic::AtomicBool::new(false);
    let mut seen_units = 0usize;
    let cancel_res = execute_keyboard_segments_cancellable(
        "first\tsecond",
        Instant::now() + Duration::from_secs(5),
        &cancel_mid,
        |_| {
            seen_units += 1;
            cancel_mid.store(true, std::sync::atomic::Ordering::Release);
            Ok(())
        },
        |_| Ok(()),
    );
    assert_eq!(seen_units, 1);
    assert_eq!(
        cancel_res,
        DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: true,
        }
    );

    let geom = parse_xdotool_window_geometry_shell("WINDOW=12345\nX=80\nY=40\nWIDTH=900\nHEIGHT=700\nSCREEN=0\n").unwrap();
    assert_eq!(
        resolve_target_window_screen_point(&[geom], "", 50.0, 60.0, Some(0)),
        Ok((130.0, 100.0))
    );
    assert_eq!(xdotool_escape_regex("App.v2 (1)"), r"App\.v2 \(1\)");
    assert_eq!(
        linux_xdotool_click_args(130, 100, CoordinateClickButton::Right, 2),
        vec!["mousemove", "--sync", "130", "100", "click", "--clearmodifiers", "--repeat", "2", "--delay", "0", "3"]
    );

    let gbk_env = HashMap::from([
        ("LANG".to_string(), "zh_CN.GBK".to_string()),
        ("LC_CTYPE".to_string(), "zh_CN.GBK".to_string()),
    ]);
    assert_eq!(
        resolve_linux_utf8_locale_override(&gbk_env, &["C".into(), "zh_CN.gbk".into(), "en_US.utf8".into()]),
        Some("en_US.utf8".to_string())
    );
    assert_eq!(
        resolve_linux_utf8_locale_override(&gbk_env, &["C".into(), "zh_CN.gbk".into()]),
        None
    );

    let batch_200 = json!({
        "type": "computer.use",
        "correlationId": "corr_batch_200",
        "tool": "action_batch",
        "arguments": {
            "steps": (0..200).map(|_| json!({ "tool": "type_text", "arguments": { "text": "a" } })).collect::<Vec<_>>()
        }
    });
    assert!(validate_computer_use_frame(&batch_200).is_ok());

    let batch_201 = json!({
        "type": "computer.use",
        "correlationId": "corr_batch_201",
        "tool": "action_batch",
        "arguments": {
            "steps": (0..201).map(|_| json!({ "tool": "type_text", "arguments": { "text": "a" } })).collect::<Vec<_>>()
        }
    });
    assert_eq!(validate_computer_use_frame(&batch_201).unwrap_err().2, "invalid_steps");

    let bad_smooth = json!({
        "type": "computer.use",
        "correlationId": "corr_bad_smooth",
        "tool": "click",
        "arguments": { "app": "Notes", "x": 10, "y": 10, "smooth": "yes" }
    });
    assert_eq!(validate_computer_use_frame(&bad_smooth).unwrap_err().2, "invalid_smooth");
}

#[tokio::test]
pub(super) async fn keyboard_first_type_text_skips_ocu_when_ok_and_falls_back_cleanly_on_error() {
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    let ocu_calls: Arc<std::sync::Mutex<Vec<(String, Value)>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let ocu_calls_clone = Arc::clone(&ocu_calls);
    let _ocu_guard = OcuCallTestHookGuard::install(Arc::new(move |tool: &str, args: &Value| {
        ocu_calls_clone.lock().unwrap().push((tool.to_string(), args.clone()));
        if tool == "list_apps" {
            Ok(json!({ "content": [{ "type": "text", "text": r#"{"activeApp":"LibreOffice","windowTitle":"Sheet1"}"# }] }))
        } else if tool == "get_app_state" {
            Ok(json!({ "content": [{ "type": "text", "text": "App: LibreOffice\nWindow: Sheet1" }] }))
        } else {
            Ok(json!({ "content": [{ "type": "text", "text": format!("ocu_{tool}") }] }))
        }
    }));

    let typed_calls: Arc<std::sync::Mutex<Vec<String>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let typed_calls_clone = Arc::clone(&typed_calls);
    let fail_direct_kb = Arc::new(std::sync::atomic::AtomicU8::new(0));
    let fail_direct_kb_clone = Arc::clone(&fail_direct_kb);
    let _kb_guard = DirectKeyboardTestHookGuard::install(Arc::new(move |text: &str| {
        match fail_direct_kb_clone.load(Ordering::SeqCst) {
            1 => DirectInputOutcome::Fallback("macos_post_event_access_denied".to_string()),
            2 => DirectInputOutcome::Fatal {
                error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                timed_out: false,
                cancelled: false,
            },
            _ => {
                typed_calls_clone.lock().unwrap().push(text.to_string());
                DirectInputOutcome::Completed
            }
        }
    }));

    let click_calls: Arc<std::sync::Mutex<Vec<CoordinateClickArgs>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let click_calls_clone = Arc::clone(&click_calls);
    let fail_direct_click = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let fail_direct_click_clone = Arc::clone(&fail_direct_click);
    let _click_guard = DirectClickTestHookGuard::install(Arc::new(move |args: &CoordinateClickArgs| {
        if fail_direct_click_clone.load(Ordering::SeqCst) {
            return DirectInputOutcome::Fallback("window_not_found".to_string());
        }
        click_calls_clone.lock().unwrap().push(args.clone());
        DirectInputOutcome::Completed
    }));

    let mgr = Arc::new(ComputerUseManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. Standalone type_text succeeds via direct keyboard -> 0 OCU calls & hides plaintext!
    let secret_payload = "你好世界\t测试123\n第二行🎉";
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_kb_standalone_ok",
            "tool": "type_text",
            "arguments": { "text": secret_payload },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res1 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res1["ok"], true, "{res1}");
    assert_eq!(typed_calls.lock().unwrap().as_slice(), &[secret_payload]);
    assert!(!res1.to_string().contains("你好世界"), "must not echo plaintext: {res1}");
    assert!(ocu_calls.lock().unwrap().is_empty(), "{:?}", ocu_calls.lock().unwrap());

    // 2. Standalone coordinate click succeeds via direct CGEvent/xdotool -> 0 OCU calls!
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_click_standalone_ok",
            "tool": "click",
            "arguments": { "app": "LibreOffice", "x": 120, "y": 240, "button": "right", "clicks": 2 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_click = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_click["ok"], true, "{res_click}");
    assert_eq!(click_calls.lock().unwrap().len(), 1);
    assert!(ocu_calls.lock().unwrap().is_empty());

    // 3. click with smooth=true bypasses fast path & forwards to OCU with smooth stripped!
    {
        let _mac_plat = DirectClickPlatformOverrideGuard::install(true);
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_click_smooth_ocu",
                "tool": "click",
                "arguments": { "app": "LibreOffice", "x": 15, "y": 25, "smooth": true },
                "timeoutMs": 3000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let res_smooth = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_smooth["ok"], true, "{res_smooth}");
        assert_eq!(click_calls.lock().unwrap().len(), 1, "smooth=true must skip direct click");
        {
            let recorded = ocu_calls.lock().unwrap();
            assert_eq!(recorded.len(), 1);
            assert_eq!(recorded[0].0, "click");
            assert!(recorded[0].1.get("smooth").is_none(), "smooth must be stripped: {:?}", recorded[0].1);
        }
    }

    // 3b. On Windows/Linux, omitted / smooth=false / smooth=true all route into direct click with smooth flag preserved!
    {
        let _win_plat = DirectClickPlatformOverrideGuard::install(false);
        click_calls.lock().unwrap().clear();
        ocu_calls.lock().unwrap().clear();
        for (cid, extra) in [
            ("corr_win_click_omitted", json!({ "app": "LibreOffice", "x": 1, "y": 2 })),
            ("corr_win_click_false", json!({ "app": "LibreOffice", "x": 3, "y": 4, "smooth": false })),
            ("corr_win_click_true", json!({ "app": "LibreOffice", "x": 5, "y": 6, "smooth": true })),
        ] {
            mgr.dispatch(
                json!({
                    "type": "computer.use",
                    "correlationId": cid,
                    "tool": "click",
                    "arguments": extra,
                    "timeoutMs": 3000
                }),
                out_tx.clone(),
                auth_rx.clone(),
            ).await;
            let r = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
            assert_eq!(r["ok"], true, "{r}");
        }
        let smooth_flags: Vec<bool> = click_calls.lock().unwrap().iter().map(|c| c.smooth).collect();
        assert_eq!(smooth_flags, vec![false, false, true]);
        assert!(ocu_calls.lock().unwrap().is_empty());

        click_calls.lock().unwrap().clear();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_win_batch_smooth",
                "tool": "action_batch",
                "arguments": {
                    "app": "LibreOffice",
                    "returnStateAfter": "none",
                    "steps": [
                        { "tool": "click", "arguments": { "x": 1, "y": 2 } },
                        { "tool": "click", "arguments": { "x": 3, "y": 4, "smooth": false } },
                        { "tool": "click", "arguments": { "x": 5, "y": 6, "smooth": true } }
                    ]
                },
                "timeoutMs": 3000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        ).await;
        let rb = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(rb["ok"], true, "{rb}");
        let batch_flags: Vec<bool> = click_calls.lock().unwrap().iter().map(|c| c.smooth).collect();
        assert_eq!(batch_flags, vec![false, false, true]);
        assert!(ocu_calls.lock().unwrap().is_empty());
    }

    // 4. action_batch with omitted stopOnWindowChange defaults to false -> 0 list_apps/get_app_state & 0 OCU step calls!
    typed_calls.lock().unwrap().clear();
    click_calls.lock().unwrap().clear();
    ocu_calls.lock().unwrap().clear();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_kb_batch_default_no_probe",
            "tool": "action_batch",
            "arguments": {
                "app": "LibreOffice",
                "returnStateAfter": "none",
                "steps": [
                    { "tool": "click", "arguments": { "x": 100, "y": 200 } },
                    { "tool": "type_text", "arguments": { "text": "1" } },
                    { "tool": "click", "arguments": { "x": 150, "y": 200 } },
                    { "tool": "type_text", "arguments": { "text": "2" } }
                ]
            },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res4 = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res4["ok"], true, "{res4}");
    assert_eq!(typed_calls.lock().unwrap().as_slice(), &["1", "2"]);
    assert_eq!(click_calls.lock().unwrap().len(), 2);
    assert!(ocu_calls.lock().unwrap().is_empty(), "{:?}", ocu_calls.lock().unwrap());

    // 5. Partial delivery fails closed (0 OCU replay, 0 step retries)!
    fail_direct_kb.store(2, Ordering::SeqCst);
    ocu_calls.lock().unwrap().clear();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_kb_partial_no_replay",
            "tool": "action_batch",
            "arguments": {
                "app": "LibreOffice",
                "returnStateAfter": "none",
                "stepRetries": 2,
                "steps": [
                    { "tool": "type_text", "arguments": { "text": "NEVER_REPLAY_SECRET" } }
                ]
            },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    ).await;
    let res_partial = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_partial["ok"], false, "{res_partial}");
    assert!(res_partial["error"].as_str().unwrap().contains("direct_input_partial_delivery"), "{res_partial}");
    assert!(!res_partial.to_string().contains("NEVER_REPLAY_SECRET"), "{res_partial}");
    assert!(ocu_calls.lock().unwrap().is_empty());

    // 6. Pre-dispatch failures in direct keyboard & direct click fall back cleanly to OCU MCP!
    fail_direct_kb.store(1, Ordering::SeqCst);
    fail_direct_click.store(true, Ordering::SeqCst);
    ocu_calls.lock().unwrap().clear();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_kb_and_click_fallback",
            "tool": "action_batch",
            "arguments": {
                "app": "LibreOffice",
                "stopOnWindowChange": true,
                "returnStateAfter": "app_state",
                "steps": [
                    { "tool": "click", "arguments": { "x": 100, "y": 200 } },
                    { "tool": "type_text", "arguments": { "text": "fallback_text" } }
                ]
            },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res5 = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res5["ok"], true, "{res5}");
    let recorded5: Vec<String> = ocu_calls.lock().unwrap().iter().map(|(t, _)| t.clone()).collect();
    assert!(recorded5.contains(&"click".to_string()), "{recorded5:?}");
    assert!(recorded5.contains(&"type_text".to_string()), "{recorded5:?}");
    assert!(recorded5.contains(&"list_apps".to_string()), "{recorded5:?}");

    // 7. Standalone fast-path serialization: blocking batch holds desktop_exec_lock until finished!
    drop(_ocu_guard);
    drop(_kb_guard);
    drop(_click_guard);
    let events: Arc<std::sync::Mutex<Vec<String>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let events_ocu = Arc::clone(&events);
    let _ser_ocu = OcuCallTestHookGuard::install(Arc::new(move |tool: &str, _args: &Value| {
        if tool == "press_key" {
            std::thread::sleep(Duration::from_millis(120));
        }
        events_ocu.lock().unwrap().push(format!("ocu:{tool}"));
        Ok(json!({ "content": [{ "type": "text", "text": "ok" }] }))
    }));
    let events_kb = Arc::clone(&events);
    let _ser_kb = DirectKeyboardTestHookGuard::install(Arc::new(move |text: &str| {
        events_kb.lock().unwrap().push(format!("kb:{text}"));
        DirectInputOutcome::Completed
    }));
    let _ser_click = DirectClickTestHookGuard::install(Arc::new(|_| {
        DirectInputOutcome::Fallback("force_ocu".to_string())
    }));

    let mgr_batch = Arc::clone(&mgr);
    let mgr_standalone = Arc::clone(&mgr);
    let tx_batch = out_tx.clone();
    let tx_stand = out_tx.clone();
    let auth_batch = auth_rx.clone();
    let auth_stand = auth_rx.clone();
    let h_batch = tokio::spawn(async move {
        mgr_batch.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_ser_batch",
                "tool": "action_batch",
                "arguments": {
                    "app": "LibreOffice",
                    "returnStateAfter": "none",
                    "steps": [
                        { "tool": "press_key", "arguments": { "key": "a" } },
                        { "tool": "type_text", "arguments": { "text": "batch_step2" } }
                    ]
                },
                "timeoutMs": 5000
            }),
            tx_batch,
            auth_batch,
        ).await;
    });
    tokio::time::sleep(Duration::from_millis(25)).await;
    let h_stand = tokio::spawn(async move {
        mgr_standalone.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_ser_standalone",
                "tool": "type_text",
                "arguments": { "text": "standalone_after" },
                "timeoutMs": 5000
            }),
            tx_stand,
            auth_stand,
        ).await;
    });
    let _ = h_batch.await;
    let _ = h_stand.await;
    let _ = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(
        events.lock().unwrap().as_slice(),
        &["ocu:press_key", "kb:batch_step2", "kb:standalone_after"]
    );

    // 8. Standalone direct type_text/click keeps ok:true even if optional trailing get_app_state fails (missing binary OR OCU error)
    drop(_ser_ocu);
    drop(_ser_kb);
    drop(_ser_click);
    let _opt_kb = DirectKeyboardTestHookGuard::install(Arc::new(|_| DirectInputOutcome::Completed));
    let _opt_click = DirectClickTestHookGuard::install(Arc::new(|_| DirectInputOutcome::Completed));
    let _opt_ocu = OcuCallTestHookGuard::install(Arc::new(|tool: &str, _| {
        if tool == "get_app_state" {
            Err("get_app_state_unavailable".to_string())
        } else {
            Ok(json!({ "content": [{ "type": "text", "text": "ok" }] }))
        }
    }));
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_standalone_opt_state_err",
            "tool": "type_text",
            "arguments": { "text": "already_typed", "returnStateAfter": "app_state" },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_opt_err = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_opt_err["ok"], true, "already-typed action must stay ok even when trailing state fails: {res_opt_err}");
    drop(_opt_ocu);
    let prev_ocu_exe = std::env::var_os("IMCODES_COMPUTER_USE_EXE");
    unsafe { std::env::set_var("IMCODES_COMPUTER_USE_EXE", "/nonexistent/imcodes-missing-ocu"); }
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_standalone_opt_state_missing_bin",
            "tool": "click",
            "arguments": { "app": "LibreOffice", "x": 10, "y": 20, "returnStateAfter": "app_state" },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_opt_missing = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    match prev_ocu_exe {
        Some(v) => unsafe { std::env::set_var("IMCODES_COMPUTER_USE_EXE", v); },
        None => unsafe { std::env::remove_var("IMCODES_COMPUTER_USE_EXE"); },
    }
    assert_eq!(res_opt_missing["ok"], true, "already-clicked action must stay ok even when OCU helper is missing: {res_opt_missing}");

    // 9. P0-2 & P0-3 Round 4 regressions:
    // (a) Windows PowerShell launch cmdline stays well below Win32 CreateProcessW 32,767 UTF-16 char limit,
    // and stdin bootstrap sends base64(UTF-8) full script before consuming {"ready":true}.
    let win_args = build_windows_fast_input_command_args();
    let simulated_cmdline = format!(
        "\"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" {}",
        win_args.join(" ")
    );
    assert!(
        simulated_cmdline.encode_utf16().count() < 2048,
        "Windows helper command line must stay compact (got {} chars, CreateProcessW limit is 32767)",
        simulated_cmdline.encode_utf16().count()
    );
    let full_ps = build_windows_sendinput_ps_script();
    let bootstrap_line = build_windows_fast_input_bootstrap_line(full_ps);
    assert!(bootstrap_line.ends_with('\n'));
    assert!(bootstrap_line.is_ascii());
    let decoded_ps = BASE64_STANDARD
        .decode(bootstrap_line.trim_end_matches('\n').as_bytes())
        .unwrap();
    assert_eq!(String::from_utf8(decoded_ps).unwrap(), full_ps);

    // No-desktop stdin bootstrap handshake (happy path, EOF before ready, cancel, expired deadline)
    {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
        let (mut client_in, ps_in) = tokio::io::duplex(128 * 1024);
        let (ps_out, client_out) = tokio::io::duplex(4096);
        let mut client_out_reader = tokio::io::BufReader::new(client_out);
        let (_cancel_tx, mut cancel_rx) = watch::channel(0u64);
        let server = tokio::spawn(async move {
            let mut reader = tokio::io::BufReader::new(ps_in);
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            let mut writer = ps_out;
            writer.write_all(b"{\"ready\":true}\n").await.unwrap();
            writer.flush().await.unwrap();
            line
        });
        let boot = bootstrap_windows_fast_input_io(
            &mut client_in,
            &mut client_out_reader,
            full_ps,
            Instant::now() + Duration::from_secs(5),
            &mut cancel_rx,
        )
        .await;
        assert!(matches!(boot, Ok(())), "expected bootstrap ok, got {:?}", boot);
        let received_line = server.await.unwrap();
        let decoded = BASE64_STANDARD.decode(received_line.trim().as_bytes()).unwrap();
        assert_eq!(String::from_utf8(decoded).unwrap(), full_ps);
    }
    {
        let (mut client_in, _ps_in) = tokio::io::duplex(128 * 1024);
        let (ps_out, client_out) = tokio::io::duplex(1024);
        drop(ps_out);
        let mut client_out_reader = tokio::io::BufReader::new(client_out);
        let (_cancel_tx, mut cancel_rx) = watch::channel(0u64);
        let eof_res = bootstrap_windows_fast_input_io(
            &mut client_in,
            &mut client_out_reader,
            full_ps,
            Instant::now() + Duration::from_secs(5),
            &mut cancel_rx,
        )
        .await;
        assert_eq!(
            eof_res,
            Err(DirectInputOutcome::Fallback("windows_fast_input_eof_before_ready".to_string()))
        );
    }
    {
        let (mut client_in, _ps_in) = tokio::io::duplex(128 * 1024);
        let (_ps_out, client_out) = tokio::io::duplex(1024);
        let mut client_out_reader = tokio::io::BufReader::new(client_out);
        let (cancel_tx, mut cancel_rx) = watch::channel(0u64);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(15)).await;
            let _ = cancel_tx.send(1);
        });
        let cancel_res = bootstrap_windows_fast_input_io(
            &mut client_in,
            &mut client_out_reader,
            full_ps,
            Instant::now() + Duration::from_secs(5),
            &mut cancel_rx,
        )
        .await;
        assert_eq!(
            cancel_res,
            Err(DirectInputOutcome::Fatal {
                error: "authority_revoked".to_string(),
                timed_out: false,
                cancelled: true,
            })
        );
    }

    // (b) Linux XDG_SESSION_TYPE=wayland without WAYLAND_DISPLAY + inherited DISPLAY must classify as Wayland
    // and must NEVER run XWayland xdotool or display-less wtype.
    let wayland_no_wl_disp: HashMap<String, String> = [
        ("DISPLAY".into(), ":1".into()),
        ("XDG_SESSION_TYPE".into(), " wayland ".into()),
    ]
    .into();
    assert_eq!(resolve_linux_desktop_protocol(&wayland_no_wl_disp), LinuxDesktopProtocol::Wayland);
    assert_eq!(
        select_linux_keyboard_backend_with(&wayland_no_wl_disp, "你好🎉", |n| match n {
            "xdotool" => Some(PathBuf::from("/usr/bin/xdotool")),
            "wtype" => Some(PathBuf::from("/usr/bin/wtype")),
            "ydotool" => Some(PathBuf::from("/usr/bin/ydotool")),
            _ => None,
        }),
        Err("linux_unicode_keyboard_unavailable")
    );
    assert_eq!(
        select_linux_keyboard_backend_with(&wayland_no_wl_disp, "ascii-only", |n| match n {
            "xdotool" => Some(PathBuf::from("/usr/bin/xdotool")),
            "wtype" => Some(PathBuf::from("/usr/bin/wtype")),
            "ydotool" => Some(PathBuf::from("/usr/bin/ydotool")),
            _ => None,
        }),
        Ok(LinuxKeyboardBackend::Ydotool(PathBuf::from("/usr/bin/ydotool")))
    );
}

#[tokio::test]
pub(super) async fn macos_cgwindow_foreground_empty_title_window_id_switch_and_fallback() {
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    let step_num = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let step_clone = Arc::clone(&step_num);
    let _fg_guard = MacosCgWindowFgTestHookGuard::install(Arc::new(move || {
        let n = step_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        match n {
            0 => Some(ForegroundContext {
                app: Some("LibreOffice".to_string()),
                app_id: Some("org.libreoffice.script".to_string()),
                window_title: None,
                window_id: Some(18201),
                pid: Some(34573),
            }),
            1 => Some(ForegroundContext {
                app: Some("LibreOffice".to_string()),
                app_id: Some("org.libreoffice.script".to_string()),
                window_title: None,
                window_id: Some(18202), // Modal/dialog switched window ID with empty kCGWindowName
                pid: Some(34573),
            }),
            _ => None,
        }
    }));
    let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let ocu_calls_c = Arc::clone(&ocu_calls);
    let _ocu_guard = OcuCallTestHookGuard::install(Arc::new(move |tool: &str, _| {
        ocu_calls_c.lock().unwrap().push(tool.to_string());
        if tool == "list_apps" {
            Ok(json!({ "content": [{ "type": "text", "text": "{\"activeApp\":\"Notes\",\"windowTitle\":\"Inbox\"}" }] }))
        } else {
            Ok(json!({ "content": [{ "type": "text", "text": "ok" }] }))
        }
    }));

    let mgr = Arc::new(ComputerUseManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // Batch step 0 succeeds on wid=18201 (even with empty window_title!), step 1 stops on wid=18202
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_cgwindow_wid_change",
            "tool": "action_batch",
            "arguments": {
                "app": "LibreOffice",
                "stopOnWindowChange": true,
                "returnStateAfter": "none",
                "steps": [
                    { "tool": "click", "arguments": { "x": 10, "y": 10 } },
                    { "tool": "click", "arguments": { "x": 20, "y": 20 } }
                ]
            },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(res["ok"], false, "{res}");
    let summary: Value = serde_json::from_str(res["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(summary["stoppedEarly"], true);
    assert_eq!(summary["completedSteps"], 1);
    assert!(
        summary["stopReason"]
            .as_str()
            .unwrap_or("")
            .contains("window_changed:window_id:expected=18201,actual=18202"),
        "{summary}"
    );
    // Zero get_app_state / list_apps calls fired during CGWindow foreground checks!
    assert_eq!(ocu_calls.lock().unwrap().as_slice(), &["click"]);

    // Next probe returns None from CGWindowListCopyWindowInfo -> falls back cleanly to list_apps
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_cgwindow_fallback_list",
            "tool": "action_batch",
            "arguments": {
                "expectedApp": "Notes",
                "stopOnWindowChange": true,
                "returnStateAfter": "none",
                "steps": [{ "tool": "click", "arguments": { "x": 10, "y": 10 } }]
            },
            "timeoutMs": 3000
        }),
        out_tx,
        auth_rx,
    )
    .await;
    let res_fb = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    let summary_fb: Value = serde_json::from_str(res_fb["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(summary_fb["stoppedEarly"], false);
    assert_eq!(summary_fb["completedSteps"], 1);
    assert!(ocu_calls.lock().unwrap().contains(&"list_apps".to_string()));
}

#[tokio::test]
pub(super) async fn native_ax_bounds_untrusted_fallback_and_element_index_safety() {
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    let untrusted = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let untrusted_c = Arc::clone(&untrusted);
    let stale_pid = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stale_pid_c = Arc::clone(&stale_pid);

    let _ax_guard = MacosNativeAxTestHookGuard::install(Arc::new(move |app, max_nodes, max_depth| {
        if untrusted_c.load(std::sync::atomic::Ordering::SeqCst) {
            return TestNativeAxResult::Fallback("macos_ax_untrusted".to_string());
        }
        assert_eq!(app, Some("LibreOffice"));
        assert_eq!(max_nodes, 25);
        assert_eq!(max_depth, 8);
        TestNativeAxResult::Ok(TestNativeAxOutput {
            app: "LibreOffice".to_string(),
            app_id: Some("org.libreoffice.script".to_string()),
            pid: 4100,
            text: "App: LibreOffice (pid 4100)\nWindow: \"Calc\"\n[0] button \"Save\"\n[1] textField \"Cell\"\ntruncated: 14 nodes omitted".to_string(),
            truncated: true,
            element_count: 2,
        })
    }));

    let elem_actions = Arc::new(std::sync::Mutex::new(Vec::<(i64, usize, String, Option<String>)>::new()));
    let elem_actions_c = Arc::clone(&elem_actions);
    let _elem_guard = MacosNativeElemActionTestHookGuard::install(Arc::new(
        move |pid, _gen, idx, action, val| {
            if stale_pid_c.load(std::sync::atomic::Ordering::SeqCst) {
                return Err("element_index_stale:process_changed".to_string());
            }
            elem_actions_c
                .lock()
                .unwrap()
                .push((pid, idx, action.to_string(), val.map(str::to_string)));
            if action == "element_frame" {
                Ok(Some((120.0, 240.0)))
            } else {
                Ok(None)
            }
        },
    ));

    let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
    let ocu_calls_c = Arc::clone(&ocu_calls);
    let _ocu_guard = OcuCallTestHookGuard::install(Arc::new(move |tool: &str, args: &Value| {
        ocu_calls_c.lock().unwrap().push((tool.to_string(), args.clone()));
        if tool == "get_app_state" {
            Ok(json!({ "content": [{ "type": "text", "text": "App: LibreOffice\n[0] button \"OCU\"" }] }))
        } else {
            Ok(json!({ "content": [{ "type": "text", "text": "ocu_ok" }] }))
        }
    }));

    let mgr = Arc::new(ComputerUseManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. Untrusted (AXIsProcessTrusted == false) -> falls back cleanly to OCU MCP & element_index routes to OCU
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_ax_untrusted",
            "tool": "accessibility_tree",
            "arguments": { "app": "LibreOffice", "maxNodes": 25, "maxDepth": 8 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let r1 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r1["ok"], true, "{r1}");
    assert_eq!(ocu_calls.lock().unwrap().len(), 1);
    assert_eq!(ocu_calls.lock().unwrap()[0].0, "get_app_state");

    // 2. Trusted native tree read -> fast path returns truncated: 14 nodes omitted with ZERO OCU calls
    untrusted.store(false, std::sync::atomic::Ordering::SeqCst);
    ocu_calls.lock().unwrap().clear();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_ax_native",
            "tool": "get_app_state",
            "arguments": { "app": "LibreOffice", "maxNodes": 25, "maxDepth": 8 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let r2 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r2["ok"], true, "{r2}");
    assert_eq!(r2["truncated"], true);
    let r2_text = r2["content"][0]["text"].as_str().unwrap();
    assert!(r2_text.contains("truncated: 14 nodes omitted"), "{r2_text}");
    let snap1 = r2_text
        .lines()
        .find_map(|l| l.strip_prefix("Snapshot: "))
        .expect("native tree output must include Snapshot line")
        .to_string();
    assert!(snap1.starts_with("native_"), "{snap1}");
    assert!(ocu_calls.lock().unwrap().is_empty());

    // 3. click / set_value / perform_secondary_action resolve from same native snapshotId (never OCU!)
    for (cid, tool, extra) in [
        ("corr_elem_c1", "click", json!({ "app": "LibreOffice", "snapshotId": snap1, "element_index": 0 })),
        ("corr_elem_c2", "set_value", json!({ "app": "LibreOffice", "snapshotId": snap1, "element_index": 1, "value": "hello" })),
        ("corr_elem_c3", "perform_secondary_action", json!({ "app": "LibreOffice", "snapshotId": snap1, "element_index": 0 })),
    ] {
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": cid,
                "tool": tool,
                "arguments": extra,
                "timeoutMs": 3000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let rc = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(rc["ok"], true, "{rc}");
    }
    assert!(ocu_calls.lock().unwrap().is_empty());
    assert_eq!(elem_actions.lock().unwrap().len(), 3);

    // 4. scroll with element_index + snapshotId resolves element frame & forwards coordinate-only scroll (zero element_index/snapshotId to OCU!)
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_elem_scroll",
            "tool": "scroll",
            "arguments": { "app": "LibreOffice", "snapshotId": snap1, "element_index": 1, "direction": "down", "amount": 3 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let rscroll = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(rscroll["ok"], true, "{rscroll}");
    {
        let calls = ocu_calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "scroll");
        assert!(calls[0].1.get("element_index").is_none());
        assert!(calls[0].1.get("snapshotId").is_none());
        assert_eq!(calls[0].1["x"], 120.0);
        assert_eq!(calls[0].1["y"], 240.0);
    }

    // 5. Out-of-range index & stale restarted PID MUST fail closed and NEVER hit OCU!
    ocu_calls.lock().unwrap().clear();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_elem_oor",
            "tool": "click",
            "arguments": { "app": "LibreOffice", "snapshotId": snap1, "element_index": 99 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let roor = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(roor["ok"], false);
    assert!(roor["error"].as_str().unwrap().contains("element_index_out_of_range"));
    assert!(ocu_calls.lock().unwrap().is_empty());

    stale_pid.store(true, std::sync::atomic::Ordering::SeqCst);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_elem_stale",
            "tool": "click",
            "arguments": { "app": "LibreOffice", "snapshotId": snap1, "element_index": 0 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let rstale = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(rstale["ok"], false);
    assert!(rstale["error"].as_str().unwrap().contains("element_index_stale:process_changed"));
    assert!(ocu_calls.lock().unwrap().is_empty());

    // 6. Calling without snapshotId AFTER a native read MUST fail closed (never hit stale OCU tree)!
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_legacy_no_snap_blocked",
            "tool": "click",
            "arguments": { "app": "LibreOffice", "element_index": 0 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let r_blocked = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r_blocked["ok"], false, "{r_blocked}");
    assert!(
        r_blocked["error"]
            .as_str()
            .unwrap()
            .contains("element_index_requires_snapshot_id"),
        "{r_blocked}"
    );
    assert!(ocu_calls.lock().unwrap().is_empty());

    // Also rejected inside action_batch when snapshotId is omitted after a native read!
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_batch_no_snap_blocked",
            "tool": "action_batch",
            "arguments": {
                "app": "LibreOffice",
                "returnStateAfter": "none",
                "steps": [{ "tool": "click", "arguments": { "app": "LibreOffice", "element_index": 0 } }]
            },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let r_batch_blocked = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r_batch_blocked["ok"], false, "{r_batch_blocked}");
    assert!(
        r_batch_blocked["error"]
            .as_str()
            .unwrap()
            .contains("element_index_requires_snapshot_id"),
        "{r_batch_blocked}"
    );
    assert!(ocu_calls.lock().unwrap().is_empty());

    // 7. Re-reading via OCU (includeImage=true) switches app back to OCU compatibility mode,
    //    so legacy click without snapshotId hits OCU; then native read switches back and action_batch with snap2 succeeds.
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_ocu_reread",
            "tool": "get_app_state",
            "arguments": { "app": "LibreOffice", "includeImage": true },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let r_ocu_read = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r_ocu_read["ok"], true, "{r_ocu_read}");
    ocu_calls.lock().unwrap().clear();

    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_legacy_no_snap_ok_after_ocu",
            "tool": "click",
            "arguments": { "app": "LibreOffice", "element_index": 0 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let r_after = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r_after["ok"], true, "{r_after}");
    assert_eq!(ocu_calls.lock().unwrap().len(), 1);
    assert_eq!(ocu_calls.lock().unwrap()[0].0, "click");
    ocu_calls.lock().unwrap().clear();

    stale_pid.store(false, std::sync::atomic::Ordering::SeqCst);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_native_read_2",
            "tool": "accessibility_tree",
            "arguments": { "app": "LibreOffice", "maxNodes": 25, "maxDepth": 8 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let r_nat2 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r_nat2["ok"], true, "{r_nat2}");
    let snap2 = r_nat2["content"][0]["text"]
        .as_str()
        .unwrap()
        .lines()
        .find_map(|l| l.strip_prefix("Snapshot:"))
        .unwrap()
        .trim()
        .to_string();

    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_batch_with_snap2",
            "tool": "action_batch",
            "arguments": {
                "app": "LibreOffice",
                "returnStateAfter": "none",
                "steps": [{ "tool": "click", "arguments": { "app": "LibreOffice", "element_index": 0, "snapshotId": snap2 } }]
            },
            "timeoutMs": 3000
        }),
        out_tx,
        auth_rx,
    )
    .await;
    let r_batch_ok = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r_batch_ok["ok"], true, "{r_batch_ok}");
    assert!(ocu_calls.lock().unwrap().is_empty());
}

