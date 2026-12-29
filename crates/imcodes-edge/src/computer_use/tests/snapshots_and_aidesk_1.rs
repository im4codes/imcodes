use super::*;

#[tokio::test]
pub(super) async fn macos_foreground_no_window_mismatch_root_fail_and_occlusion_guards() {
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    // 1. Active app has NO visible CGWindow while background window exists -> must NOT return background app!
    let bg_detail = MacosWindowDetail {
        bounds: WindowBoundsEntry {
            layer: 0,
            pid: 100,
            owner_name: "BackgroundBrowser".to_string(),
            x: 0.0,
            y: 0.0,
            width: 1200.0,
            height: 800.0,
            alpha: 1.0,
        },
        window_id: 555,
        window_title: Some("Secret".to_string()),
    };
    let fg_ctx = correlate_macos_foreground_from_details(
        Some((999, "Finder".to_string(), Some("com.apple.finder".to_string()))),
        std::slice::from_ref(&bg_detail),
    )
    .unwrap();
    assert_eq!(fg_ctx.app.as_deref(), Some("Finder"));
    assert_eq!(fg_ctx.pid, Some(999));
    assert_eq!(fg_ctx.window_id, None);
    assert_eq!(fg_ctx.window_title, None);

    // 2. Title enrichment rejects mismatched PID or mismatched windowId (never stitches!)
    let mut base_ctx = ForegroundContext {
        app: Some("LibreOffice".to_string()),
        app_id: None,
        window_title: None,
        window_id: Some(18201),
        pid: Some(34573),
    };
    assert!(!merge_macos_native_foreground_title_sample(
        &mut base_ctx,
        &json!({ "ok": true, "found": true, "pid": 99999, "windowId": 18201, "windowTitle": "WrongPid" })
    ));
    assert_eq!(base_ctx.window_title, None);
    assert!(!merge_macos_native_foreground_title_sample(
        &mut base_ctx,
        &json!({ "ok": true, "found": true, "pid": 34573, "windowId": 18202, "windowTitle": "WrongWid" })
    ));
    assert_eq!(base_ctx.window_title, None);
    assert!(merge_macos_native_foreground_title_sample(
        &mut base_ctx,
        &json!({ "ok": true, "found": true, "pid": 34573, "windowId": 18201, "windowTitle": "Calc", "appId": "org.libreoffice.script" })
    ));
    assert_eq!(base_ctx.window_title.as_deref(), Some("Calc"));
    assert_eq!(base_ctx.app_id.as_deref(), Some("org.libreoffice.script"));

    // 3. Root unreadable (element_count=0) must NOT publish empty ok snapshot and MUST fall back to OCU MCP!
    let _ax_guard = MacosNativeAxTestHookGuard::install(Arc::new(|_app, _mn, _md| {
        TestNativeAxResult::Ok(TestNativeAxOutput {
            app: "LibreOffice".to_string(),
            app_id: Some("org.libreoffice.script".to_string()),
            pid: 4100,
            text: "App: LibreOffice (pid 4100)".to_string(),
            truncated: false,
            element_count: 0,
        })
    }));
    let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let ocu_calls_c = Arc::clone(&ocu_calls);
    let _ocu_guard = OcuCallTestHookGuard::install(Arc::new(move |tool: &str, _args: &Value| {
        ocu_calls_c.lock().unwrap().push(tool.to_string());
        Ok(json!({ "content": [{ "type": "text", "text": "App: LibreOffice\n[0] button \"OCU\"" }] }))
    }));
    let mgr = Arc::new(ComputerUseManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_ax_root_empty_fb",
            "tool": "get_app_state",
            "arguments": { "app": "LibreOffice" },
            "timeoutMs": 3000
        }),
        out_tx,
        auth_rx,
    ).await;
    let r_fb = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r_fb["ok"], true, "{r_fb}");
    assert_eq!(ocu_calls.lock().unwrap().as_slice(), &["get_app_state"]);

    #[cfg(target_os = "macos")]
    {
        // 4. Budget & occlusion checks on macOS helpers
        let cancel = std::sync::atomic::AtomicBool::new(false);
        assert!(ax_check_budget(Instant::now() + Duration::from_secs(1), &cancel).is_ok());
        assert!(matches!(
            ax_check_budget(Instant::now() - Duration::from_millis(1), &cancel),
            Err(NativeAxRunError::Fatal { timed_out: true, .. })
        ));
        cancel.store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(matches!(
            ax_check_budget(Instant::now() + Duration::from_secs(1), &cancel),
            Err(NativeAxRunError::Fatal { cancelled: true, .. })
        ));

        let occluding = MacosWindowDetail {
            bounds: WindowBoundsEntry {
                layer: 0,
                pid: 200,
                owner_name: "Popup".to_string(),
                x: 100.0,
                y: 100.0,
                width: 200.0,
                height: 200.0,
                alpha: 1.0,
            },
            window_id: 2,
            window_title: None,
        };
        let target = MacosWindowDetail {
            bounds: WindowBoundsEntry {
                layer: 0,
                pid: 100,
                owner_name: "Target".to_string(),
                x: 0.0,
                y: 0.0,
                width: 500.0,
                height: 500.0,
                alpha: 1.0,
            },
            window_id: 1,
            window_title: None,
        };
        let floating_occluding = MacosWindowDetail {
            bounds: WindowBoundsEntry {
                layer: 3, // NSFloatingWindowLevel
                pid: 200,
                owner_name: "FloatingIndicator".to_string(),
                x: 100.0,
                y: 100.0,
                width: 200.0,
                height: 200.0,
                alpha: 1.0,
            },
            window_id: 3,
            window_title: None,
        };
        let modal_occluding = MacosWindowDetail {
            bounds: WindowBoundsEntry {
                layer: 8, // NSModalPanelWindowLevel
                pid: 200,
                owner_name: "ModalCover".to_string(),
                x: 100.0,
                y: 100.0,
                width: 200.0,
                height: 200.0,
                alpha: 1.0,
            },
            window_id: 4,
            window_title: None,
        };
        assert!(!macos_point_hits_expected_pid(&[occluding, target.clone()], 150.0, 150.0, 100));
        assert!(!macos_point_hits_expected_pid(&[floating_occluding, target.clone()], 150.0, 150.0, 100));
        assert!(!macos_point_hits_expected_pid(&[modal_occluding, target.clone()], 150.0, 150.0, 100));
        assert!(macos_point_hits_expected_pid(&[target], 150.0, 150.0, 100));

        // 4b. Untitled higher-layer modal window (layer=8) & AXFocusedWindow correlation choose modal wid,
        //     and helper rejection followed by OCU another-window title never stitches across windows.
        let modal_win = MacosWindowDetail {
            bounds: WindowBoundsEntry {
                layer: 8,
                pid: 34573,
                owner_name: "LibreOffice".to_string(),
                x: 300.0,
                y: 250.0,
                width: 400.0,
                height: 220.0,
                alpha: 1.0,
            },
            window_id: 29002,
            window_title: None,
        };
        let normal_win = MacosWindowDetail {
            bounds: WindowBoundsEntry {
                layer: 0,
                pid: 34573,
                owner_name: "LibreOffice".to_string(),
                x: 100.0,
                y: 100.0,
                width: 1200.0,
                height: 800.0,
                alpha: 1.0,
            },
            window_id: 29001,
            window_title: Some("Main Doc".to_string()),
        };
        let details_pair = vec![modal_win.clone(), normal_win.clone()];
        let modal_ctx = correlate_macos_foreground_from_details(
            Some((34573, "LibreOffice".to_string(), Some("org.libreoffice.script".to_string()))),
            &details_pair,
        )
        .unwrap();
        assert_eq!(modal_ctx.window_id, Some(29002));
        assert_eq!(modal_ctx.window_title, None);

        // Even if normal_win precedes modal in list, AXFocusedWindow hint picks focused modal's exact window_id
        let reversed_pair = vec![normal_win.clone(), modal_win.clone()];
        let hint_ctx = correlate_macos_foreground_from_details_with_focus(
            Some((34573, "LibreOffice".to_string(), Some("org.libreoffice.script".to_string()))),
            &reversed_pair,
            Some((300.0, 250.0, 400.0, 220.0, None)),
        )
        .unwrap();
        assert_eq!(hint_ctx.window_id, Some(29002));
        assert_eq!(hint_ctx.window_title, None);

        // Helper rejects wid 29009 != 29002, then OCU state returns "Main Doc" without windowId -> must NOT fill Main Doc onto wid 29002!
        let mut guarded_ctx = hint_ctx.clone();
        assert!(!merge_macos_native_foreground_title_sample(
            &mut guarded_ctx,
            &json!({ "ok": true, "found": true, "pid": 34573, "windowId": 29009, "windowTitle": "Main Doc" })
        ));
        let ocu_other_win = ForegroundContext {
            app: Some("LibreOffice".to_string()),
            app_id: None,
            window_title: Some("Main Doc".to_string()),
            window_id: None,
            pid: None,
        };
        merge_ocu_state_into_foreground_context(&mut guarded_ctx, ocu_other_win, true).unwrap();
        assert_eq!(guarded_ctx.window_id, Some(29002));
        assert_eq!(guarded_ctx.window_title, None);

        // Even without helper rejection, OCU state lacking matching window_id must NOT graft title onto wid 29002
        let mut unverified_ocu_ctx = hint_ctx.clone();
        let ocu_unscoped = ForegroundContext {
            app: Some("LibreOffice".to_string()),
            app_id: None,
            window_title: Some("Main Doc".to_string()),
            window_id: None,
            pid: None,
        };
        merge_ocu_state_into_foreground_context(&mut unverified_ocu_ctx, ocu_unscoped, false).unwrap();
        assert_eq!(unverified_ocu_ctx.window_id, Some(29002));
        assert_eq!(unverified_ocu_ctx.window_title, None);

        // End-to-end action_batch: helper rejects windowId mismatch + OCU get_app_state returns Main Doc -> expectedWindowTitle fails closed without running steps!
        let step_calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let step_calls_c = Arc::clone(&step_calls);
        let _fg_guard = MacosCgWindowFgTestHookGuard::install(Arc::new(|| {
            Some(ForegroundContext {
                app: Some("LibreOffice".to_string()),
                app_id: Some("org.libreoffice.script".to_string()),
                window_title: None,
                window_id: Some(29002),
                pid: Some(34573),
            })
        }));
        let _hfg_guard = MacosHelperFgTestHookGuard::install(Arc::new(|| {
            Some(json!({ "ok": true, "found": true, "pid": 34573, "windowId": 29001, "windowTitle": "Main Doc" }))
        }));
        let _ocu_guard2 = OcuCallTestHookGuard::install(Arc::new(move |tool: &str, _args: &Value| {
            step_calls_c.lock().unwrap().push(tool.to_string());
            Ok(json!({ "content": [{ "type": "text", "text": "App: LibreOffice\nWindow: \"Main Doc\"\n[0] button \"OK\"" }] }))
        }));
        let mgr2 = Arc::new(ComputerUseManager::new());
        let (out_tx2, mut out_rx2) = mpsc::unbounded_channel();
        let (_auth_tx2, auth_rx2) = watch::channel(true);
        mgr2.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_helper_reject_ocu_mismatch",
                "tool": "action_batch",
                "arguments": {
                    "expectedWindowTitle": "Main Doc",
                    "returnStateAfter": "none",
                    "steps": [{ "tool": "press_key", "arguments": { "key": "Return" } }]
                },
                "timeoutMs": 3000
            }),
            out_tx2.clone(),
            auth_rx2.clone(),
        )
        .await;
        let r_mm = tokio::time::timeout(Duration::from_secs(3), out_rx2.recv()).await.unwrap().unwrap();
        assert_eq!(r_mm["ok"], false, "{r_mm}");
        assert!(
            r_mm["error"].as_str().unwrap().contains("unexpected_window_title"),
            "{r_mm}"
        );
        assert_eq!(step_calls.lock().unwrap().as_slice(), &["get_app_state"]);
        drop(_ocu_guard2);
        drop(_hfg_guard);
        drop(_fg_guard);

        // End-to-end native element click occlusion test ensures element_occluded aborts and dispatches 0 OCU/OS clicks
        let _ax_occ = MacosNativeAxTestHookGuard::install(Arc::new(|_app, _mn, _md| {
            TestNativeAxResult::Ok(TestNativeAxOutput {
                app: "LibreOffice".to_string(),
                app_id: Some("org.libreoffice.script".to_string()),
                pid: 4100,
                text: "App: LibreOffice (pid 4100)\n[0] button \"Save\"".to_string(),
                truncated: false,
                element_count: 1,
            })
        }));
        let _elem_occ = MacosNativeElemActionTestHookGuard::install(Arc::new(
            |_pid, _gen, _idx, _act, _val| Err("element_occluded".to_string()),
        ));
        let ocu_occ = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let ocu_occ_c = Arc::clone(&ocu_occ);
        let _ocu_occ_g = OcuCallTestHookGuard::install(Arc::new(move |tool: &str, _args: &Value| {
            ocu_occ_c.lock().unwrap().push(tool.to_string());
            Ok(json!({ "content": [{ "type": "text", "text": "clicked" }] }))
        }));
        mgr2.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_occ_read",
                "tool": "accessibility_tree",
                "arguments": { "app": "LibreOffice" },
                "timeoutMs": 3000
            }),
            out_tx2.clone(),
            auth_rx2.clone(),
        )
        .await;
        let r_occ_read = tokio::time::timeout(Duration::from_secs(3), out_rx2.recv()).await.unwrap().unwrap();
        let occ_snap = r_occ_read["content"][0]["text"]
            .as_str()
            .unwrap()
            .lines()
            .find_map(|l| l.strip_prefix("Snapshot:"))
            .unwrap()
            .trim()
            .to_string();
        mgr2.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_occ_click",
                "tool": "click",
                "arguments": { "app": "LibreOffice", "snapshotId": occ_snap, "element_index": 0 },
                "timeoutMs": 3000
            }),
            out_tx2,
            auth_rx2,
        )
        .await;
        let r_occ_clk = tokio::time::timeout(Duration::from_secs(3), out_rx2.recv()).await.unwrap().unwrap();
        assert_eq!(r_occ_clk["ok"], false, "{r_occ_clk}");
        assert!(r_occ_clk["error"].as_str().unwrap().contains("element_occluded"), "{r_occ_clk}");
        assert!(ocu_occ.lock().unwrap().is_empty());

        // 5. Blocked AX read with cancel_flag ensures OS dispatch count == 0 after outer abort
        let dispatched = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let dispatched_c = Arc::clone(&dispatched);
        let cancel_act = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let cancel_act_c = Arc::clone(&cancel_act);
        let (read_started_tx, read_started_rx) = tokio::sync::oneshot::channel();
        let (unblock_tx, unblock_rx) = std::sync::mpsc::channel::<()>();
        let mut h = tokio::task::spawn_blocking(move || {
            let _ = read_started_tx.send(());
            let _ = unblock_rx.recv();
            if cancel_act_c.load(std::sync::atomic::Ordering::Acquire) {
                return Err("authority_revoked");
            }
            dispatched_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        });
        read_started_rx.await.unwrap();
        let (ctx_tx, mut ctx_rx) = watch::channel(0u64);
        let _ = ctx_tx.send(1);
        let outer = tokio::select! {
            _ = wait_cancel_changed(&mut ctx_rx) => {
                cancel_act.store(true, std::sync::atomic::Ordering::Release);
                Err("authority_revoked")
            }
            res = &mut h => res.unwrap(),
        };
        assert_eq!(outer, Err("authority_revoked"));
        let _ = unblock_tx.send(());
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(dispatched.load(std::sync::atomic::Ordering::SeqCst), 0);
    }
}

#[test]
pub(super) fn windows_foreground_utf8_base64_cp936_safety_and_ps_syntax() {
    let script = build_windows_sendinput_ps_script();
    assert!(script.contains("GetWindowTextW"));
    assert!(script.contains("GetWindowTextLengthW"));
    assert!(script.contains("CharSet = CharSet.Unicode"));
    assert!(script.contains("QueryForeground"));
    assert!(script.contains("NextNonForegroundCommandLine"));
    assert!(script.contains("ParseFastQueryForegroundId"));
    assert!(script.contains("_lastFgPid"));
    assert!(script.contains("UIAutomationClient"));
    assert!(script.contains("ClickWindowCoordinate"));
    assert!(script.contains("clickScreen"));
    assert!(script.contains("ProcStartTicks"));
    assert!(script.contains("uia_root_unreadable"));
    assert!(script.contains("IsOffscreen"));
    assert!(!script.contains("$\""));
    assert!(!script.contains("?."));
    let uia_start = script.find("public static class ImcodesWinUia").unwrap();
    let uia_end = script[uia_start..].find("\n'@").map(|o| uia_start + o).unwrap();
    assert!(
        !script[uia_start..uia_end].contains("ImcodesWinFastInput"),
        "ImcodesWinUia must be self-contained across separate Add-Type assemblies"
    );

    let title = "记事本 - 财务汇总 🎉";
    let line = json!({
        "id": 7,
        "ok": true,
        "appB64": BASE64_STANDARD.encode("notepad".as_bytes()),
        "titleB64": BASE64_STANDARD.encode(title.as_bytes()),
        "windowId": 131452,
        "pid": 4820
    })
    .to_string();
    let parsed = parse_windows_fast_foreground_response(&line, 7).unwrap().unwrap().unwrap();
    assert_eq!(parsed.app.as_deref(), Some("notepad"));
    assert_eq!(parsed.window_title.as_deref(), Some(title));
    assert_eq!(parsed.window_id, Some(131452));
    assert_eq!(parsed.pid, Some(4820));

    let empty_hwnd = json!({
        "id": 8,
        "ok": true,
        "appB64": "",
        "titleB64": "",
        "windowId": 0,
        "pid": 0
    })
    .to_string();
    assert_eq!(parse_windows_fast_foreground_response(&empty_hwnd, 8), Some(Ok(None)));

    let uia_text = "App: notepad (pid 4820)\nWindow: \"记事本\"\n[0] document\ntruncated: 9 nodes omitted";
    let uia_line = json!({
        "id": 9,
        "ok": true,
        "appB64": BASE64_STANDARD.encode("notepad".as_bytes()),
        "titleB64": BASE64_STANDARD.encode("记事本".as_bytes()),
        "pid": 4820,
        "generation": 3,
        "count": 1,
        "truncated": true,
        "textB64": BASE64_STANDARD.encode(uia_text.as_bytes()),
    })
    .to_string();
    let uia = parse_windows_fast_uia_tree_response(&uia_line, 9).unwrap().unwrap();
    assert_eq!(uia.pid, 4820);
    assert_eq!(uia.generation, 3);
    assert!(uia.truncated);
    assert_eq!(uia.text, uia_text);
}

#[cfg(target_os = "macos")]
#[test]
pub(super) fn macos_cfowned_and_ax_short_role_safety() {
    let s1 = cf_string("测试标题").unwrap();
    let s2 = s1.clone();
    drop(s1);
    let back = unsafe { cfstring_to_rust(s2.as_ptr()) };
    assert_eq!(back.as_deref(), Some("测试标题"));
    assert_eq!(macos_short_ax_role(Some("AXButton")), "button");
    assert_eq!(macos_short_ax_role(Some("AXTextField")), "textField");
    assert_eq!(macos_short_ax_role(None), "element");
}

#[tokio::test]
pub(super) async fn macos_cg_first_foreground_skips_ax_on_normal_or_unique_modal_and_aborts_on_timeout_cancel() {
    let win = |layer: i64, wid: u32, title: Option<&str>| MacosWindowDetail {
        bounds: WindowBoundsEntry {
            layer,
            pid: 4242,
            owner_name: "Finder".to_string(),
            x: if wid == 202 { 100.0 } else { 20.0 },
            y: if wid == 202 { 100.0 } else { 20.0 },
            width: if wid == 202 { 900.0 } else { 400.0 },
            height: if wid == 202 { 600.0 } else { 300.0 },
            alpha: 1.0,
        },
        window_id: wid,
        window_title: title.map(str::to_string),
    };
    let front_app = Some((4242, "Finder".to_string(), Some("com.apple.finder".to_string())));

    // 1. Unambiguous normal window, stacked normal windows, unique modal alone, and unique modal on top -> 0 AX calls!
    for details in [
        vec![win(0, 101, Some("Desktop"))],
        vec![win(0, 102, Some("Front")), win(0, 101, Some("Back"))],
        vec![win(8, 103, Some("Save"))],
        vec![win(8, 104, None), win(0, 101, Some("Doc"))],
    ] {
        let expected_wid = details[0].window_id;
        let expected_title = details[0].window_title.clone();
        let ax_probe_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ax_c = Arc::clone(&ax_probe_calls);
        let (_tx, mut rx) = watch::channel(0u64);
        let res = resolve_macos_cgwindow_foreground_with_ax_fallback(
            front_app.clone(),
            details,
            &[],
            Instant::now() + Duration::from_secs(1),
            &mut rx,
            move |_pid, _dl, _cf| {
                ax_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                None
            },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(ax_probe_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(res.window_id, Some(expected_wid));
        assert_eq!(res.window_title, expected_title);
    }

    // 2. Ambiguous candidates (floating toolbar above normal, modal behind normal, multiple modals, untitled above titled, non-interactive overlay) -> runs AX once!
    for details in [
        vec![win(3, 201, Some("Palette")), win(0, 202, Some("Doc"))],
        vec![win(0, 202, Some("Doc")), win(8, 201, Some("Alert"))],
        vec![win(8, 201, Some("A")), win(8, 202, Some("B"))],
        vec![win(0, 201, None), win(0, 202, Some("Doc"))],
        vec![win(50, 201, None), win(0, 202, Some("Doc"))],
    ] {
        let ax_probe_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ax_c = Arc::clone(&ax_probe_calls);
        let (_tx, mut rx) = watch::channel(0u64);
        let res = resolve_macos_cgwindow_foreground_with_ax_fallback(
            front_app.clone(),
            details,
            &[],
            Instant::now() + Duration::from_secs(1),
            &mut rx,
            move |_pid, _dl, _cf| {
                ax_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Some((100.0, 100.0, 900.0, 600.0, Some("Doc".to_string())))
            },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(ax_probe_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(res.window_id, Some(202));
    }

    // 3. Slow AX wait under cancel -> returns authority_revoked immediately without waiting 250ms and next call stays fast.
    let (tx_cancel, mut rx_cancel) = watch::channel(0u64);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(15)).await;
        let _ = tx_cancel.send(1);
    });
    let started_cancel = Instant::now();
    let err_cancel = resolve_macos_cgwindow_foreground_with_ax_fallback(
        front_app.clone(),
        vec![win(3, 301, Some("Palette")), win(0, 302, Some("Doc"))],
        &[],
        Instant::now() + Duration::from_secs(2),
        &mut rx_cancel,
        |_pid, _dl, _cf| {
            std::thread::sleep(Duration::from_millis(250));
            None
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err_cancel, ("authority_revoked".to_string(), false));
    assert!(started_cancel.elapsed() < Duration::from_millis(150));

    // 4. Slow AX wait hitting request deadline -> returns deadline_exceeded cleanly and does not block subsequent normal probe.
    let (_tx_ok, mut rx_ok) = watch::channel(0u64);
    let started_dl = Instant::now();
    let err_dl = resolve_macos_cgwindow_foreground_with_ax_fallback(
        front_app.clone(),
        vec![win(3, 301, Some("Palette")), win(0, 302, Some("Doc"))],
        &[],
        Instant::now() + Duration::from_millis(20),
        &mut rx_ok,
        |_pid, _dl, _cf| {
            std::thread::sleep(Duration::from_millis(250));
            None
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err_dl, ("deadline_exceeded".to_string(), true));
    assert!(started_dl.elapsed() < Duration::from_millis(150));

    let next_start = Instant::now();
    let next_res = resolve_macos_cgwindow_foreground_with_ax_fallback(
        front_app,
        vec![win(0, 401, Some("Healthy"))],
        &[],
        Instant::now() + Duration::from_secs(1),
        &mut rx_ok,
        |_pid, _dl, _cf| panic!("normal CG path must never call AX"),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(next_res.window_id, Some(401));
    assert!(next_start.elapsed() < Duration::from_millis(20));
}

#[test]
pub(super) fn bfs_truncation_distinguishes_omitted_children_from_exact_capacity_chain() {
    // Short chain A -> B -> C
    let chain_children = |id: &str| -> Vec<String> {
        match id {
            "A" => vec!["B".to_string()],
            "B" => vec!["C".to_string()],
            _ => vec![],
        }
    };
    for (max_nodes, max_depth, expected_cap, expected_omitted) in [
        (1usize, 10usize, vec!["A"], 1usize),
        (2, 10, vec!["A", "B"], 1),
        (3, 10, vec!["A", "B", "C"], 0),
        (10, 1, vec!["A", "B"], 1),
    ] {
        let out = run_ax_bfs_with_truncation(
            vec!["A".to_string()],
            max_nodes,
            max_depth,
            64 * 1024,
            true,
            |_q| Ok(()),
            |id, _depth, skip_children, idx| {
                let all = chain_children(id);
                let (children, direct_omitted) = if skip_children {
                    (vec![], all.len())
                } else {
                    (all, 0)
                };
                Ok(Some((false, None, format!("[{idx}] {id}"), children, direct_omitted)))
            },
        )
        .unwrap();
        assert_eq!(out.captured, expected_cap, "max_nodes={max_nodes}, max_depth={max_depth}");
        assert_eq!(
            out.omitted_count, expected_omitted,
            "max_nodes={max_nodes}, max_depth={max_depth}"
        );
    }

    // Branching frontier: A -> [B(->B1), C] at max_nodes = 3 omits B1 even when queue empties!
    let branch_with_child = |id: &str| -> Vec<String> {
        match id {
            "A" => vec!["B".to_string(), "C".to_string()],
            "B" => vec!["B1".to_string()],
            _ => vec![],
        }
    };
    let trunc_branch = run_ax_bfs_with_truncation(
        vec!["A".to_string()],
        3,
        10,
        64 * 1024,
        true,
        |_q| Ok(()),
        |id, _depth, skip_children, idx| {
            let all = branch_with_child(id);
            let (children, direct_omitted) = if skip_children {
                (vec![], all.len())
            } else {
                (all, 0)
            };
            Ok(Some((false, None, format!("[{idx}] {id}"), children, direct_omitted)))
        },
    )
    .unwrap();
    assert_eq!(trunc_branch.captured, vec!["A", "B", "C"]);
    assert_eq!(trunc_branch.omitted_count, 1);

    // Complete A -> [B, C] at max_nodes = 3 has 0 omitted.
    let complete_branch = |id: &str| -> Vec<String> {
        match id {
            "A" => vec!["B".to_string(), "C".to_string()],
            _ => vec![],
        }
    };
    let exact_branch = run_ax_bfs_with_truncation(
        vec!["A".to_string()],
        3,
        10,
        64 * 1024,
        true,
        |_q| Ok(()),
        |id, _depth, skip_children, idx| {
            let all = complete_branch(id);
            let (children, direct_omitted) = if skip_children {
                (vec![], all.len())
            } else {
                (all, 0)
            };
            Ok(Some((false, None, format!("[{idx}] {id}"), children, direct_omitted)))
        },
    )
    .unwrap();
    assert_eq!(exact_branch.captured, vec!["A", "B", "C"]);
    assert_eq!(exact_branch.omitted_count, 0);

    // Two non-empty depth-boundary branches under root: A -> [B(->B1), C(->C1)] at max_depth=1, max_nodes=20
    // MUST sum omitted leaves across ALL skipped branches (= 2), not stop at first branch (= 1).
    let dual_depth_children = |id: &str| -> Vec<String> {
        match id {
            "A" => vec!["B".to_string(), "C".to_string()],
            "B" => vec!["B1".to_string()],
            "C" => vec!["C1".to_string()],
            _ => vec![],
        }
    };
    let dual_depth_out = run_ax_bfs_with_truncation(
        vec!["A".to_string()],
        20,
        1,
        64 * 1024,
        true,
        |_q| Ok(()),
        |id, _depth, skip_children, idx| {
            let all = dual_depth_children(id);
            let (children, direct_omitted) = if skip_children {
                (vec![], all.len())
            } else {
                (all, 0)
            };
            Ok(Some((false, None, format!("[{idx}] {id}"), children, direct_omitted)))
        },
    )
    .unwrap();
    assert_eq!(dual_depth_out.captured, vec!["A", "B", "C"]);
    assert_eq!(dual_depth_out.omitted_count, 2);

    // Combined queue-overflow + skipped frontier children: A -> [B(->B1,B2), C] at max_nodes=2
    // C is omitted via queue overflow (1) + B1,B2 via skipped frontier (2) = 3 total omitted without double-counting.
    let combo_children = |id: &str| -> Vec<String> {
        match id {
            "A" => vec!["B".to_string(), "C".to_string()],
            "B" => vec!["B1".to_string(), "B2".to_string()],
            _ => vec![],
        }
    };
    let combo_out = run_ax_bfs_with_truncation(
        vec!["A".to_string()],
        2,
        10,
        64 * 1024,
        true,
        |_q| Ok(()),
        |id, _depth, skip_children, idx| {
            let all = combo_children(id);
            let (children, direct_omitted) = if skip_children {
                (vec![], all.len())
            } else {
                (all, 0)
            };
            Ok(Some((false, None, format!("[{idx}] {id}"), children, direct_omitted)))
        },
    )
    .unwrap();
    assert_eq!(combo_out.captured, vec!["A", "B"]);
    assert_eq!(combo_out.omitted_count, 3);
}

#[tokio::test]
pub(super) async fn app_identity_bundle_id_display_name_unification_and_unpinned_rejection() {
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
    let ocu_c = Arc::clone(&ocu_calls);
    let _ocu_guard = OcuCallTestHookGuard::install(Arc::new(move |tool: &str, args: &Value| {
        ocu_c.lock().unwrap().push((tool.to_string(), args.clone()));
        let app = args.get("app").and_then(|v| v.as_str()).unwrap_or("Calculator");
        let label = if app.eq_ignore_ascii_case("com.apple.finder") || app.eq_ignore_ascii_case("Finder") {
            "Finder"
        } else {
            app
        };
        Ok(json!({
            "content": [{ "type": "text", "text": format!("App: {label}\n[0] button \"OK\"") }]
        }))
    }));
    let _ax_guard = MacosNativeAxTestHookGuard::install(Arc::new(|_app, _mn, _md| {
        TestNativeAxResult::Ok(TestNativeAxOutput {
            app: "Finder".to_string(),
            app_id: Some("com.apple.finder".to_string()),
            pid: 5150,
            text: "App: Finder (pid 5150)\n[0] button \"File\"".to_string(),
            truncated: false,
            element_count: 1,
        })
    }));
    let _elem_guard = MacosNativeElemActionTestHookGuard::install(Arc::new(
        |_pid, _gen, _idx, _act, _val| Ok(None),
    ));

    let mgr = Arc::new(ComputerUseManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. OCU compatibility read via bundle ID "com.apple.finder" returns display name "Finder"
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "id_ocu_bid",
            "tool": "get_app_state",
            "arguments": { "app": "com.apple.finder", "includeImage": true },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let r1 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r1["ok"], true);
    ocu_calls.lock().unwrap().clear();

    // 2. Native read via display name "Finder" returns app="Finder" + app_id="com.apple.finder"
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "id_nat_finder",
            "tool": "accessibility_tree",
            "arguments": { "app": "Finder", "maxNodes": 25, "maxDepth": 8 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let r2 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r2["ok"], true);
    let snap_finder = r2["content"][0]["text"]
        .as_str()
        .unwrap()
        .lines()
        .find_map(|l| l.strip_prefix("Snapshot: "))
        .unwrap()
        .to_string();
    assert!(ocu_calls.lock().unwrap().is_empty());

    // 3. click without snapshotId via bundle ID "com.apple.finder", unknown alias, or omitted app -> ALL rejected cleanly!
    for (cid, args) in [
        ("id_block_bid", json!({ "app": "com.apple.finder", "element_index": 0 })),
        ("id_block_unknown", json!({ "app": "UnconfirmedApp", "element_index": 0 })),
        ("id_block_noapp", json!({ "element_index": 0 })),
    ] {
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": cid,
                "tool": "click",
                "arguments": args,
                "timeoutMs": 3000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let rb = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(rb["ok"], false, "{rb}");
        let err_msg = rb["error"].as_str().unwrap();
        assert!(err_msg.contains("element_index_requires_snapshot_id"), "{err_msg}");
        assert!(!err_msg.contains(&snap_finder), "must not suggest stamping latest snapshotId onto stale index: {err_msg}");
        assert!(ocu_calls.lock().unwrap().is_empty());
    }

    // 4. click with snapshotId using cross-alias "com.apple.finder" or "Finder.app" resolves native snapshot cleanly
    for (cid, app_alias) in [
        ("id_ok_cross_alias_snap", "com.apple.finder"),
        ("id_ok_dot_app_alias_snap", "Finder.app"),
    ] {
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": cid,
                "tool": "click",
                "arguments": { "app": app_alias, "snapshotId": snap_finder, "element_index": 0 },
                "timeoutMs": 3000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let r4 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(r4["ok"], true, "{cid}: {r4}");
        assert!(ocu_calls.lock().unwrap().is_empty());
    }

    // 5. Explicitly OCU-confirmed separate app "Calculator" still works with element_index without snapshotId
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "id_ocu_calc",
            "tool": "get_app_state",
            "arguments": { "app": "Calculator", "includeImage": true },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let r5 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r5["ok"], true);
    ocu_calls.lock().unwrap().clear();

    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "id_click_calc_ocu",
            "tool": "click",
            "arguments": { "app": "Calculator", "element_index": 0 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let r5c = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r5c["ok"], true, "{r5c}");
    assert_eq!(ocu_calls.lock().unwrap().len(), 1);
    ocu_calls.lock().unwrap().clear();

    // 6. Reverse OCU re-read using display name "Finder" clears BOTH "finder" & "com.apple.finder" back to OCU compatibility!
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "id_ocu_reread_finder",
            "tool": "get_app_state",
            "arguments": { "app": "Finder", "includeImage": true },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let r6 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r6["ok"], true);
    ocu_calls.lock().unwrap().clear();

    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "id_click_bid_after_ocu_reread",
            "tool": "click",
            "arguments": { "app": "com.apple.finder", "element_index": 0 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let r7 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r7["ok"], true, "{r7}");
    assert_eq!(ocu_calls.lock().unwrap().len(), 1);
}

#[tokio::test]
pub(super) async fn same_display_name_distinct_bundle_ids_never_merge_snapshots() {
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
    let ocu_calls = Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
    let ocu_c = Arc::clone(&ocu_calls);
    let _ocu_guard = OcuCallTestHookGuard::install(Arc::new(move |tool: &str, args: &Value| {
        ocu_c.lock().unwrap().push((tool.to_string(), args.clone()));
        Ok(json!({
            "content": [{ "type": "text", "text": "App: Same Name\n[0] button \"OCU\"" }]
        }))
    }));

    let next_app = Arc::new(std::sync::Mutex::new((
        "org.example.one".to_string(),
        6101i64,
    )));
    let next_app_c = Arc::clone(&next_app);
    let _ax_guard = MacosNativeAxTestHookGuard::install(Arc::new(move |_app, _mn, _md| {
        let (bid, pid) = next_app_c.lock().unwrap().clone();
        TestNativeAxResult::Ok(TestNativeAxOutput {
            app: "Same Name".to_string(),
            app_id: Some(bid),
            pid,
            text: format!("App: Same Name (pid {pid})\n[0] button \"Submit\""),
            truncated: false,
            element_count: 1,
        })
    }));

    let elem_pids = Arc::new(std::sync::Mutex::new(Vec::<i64>::new()));
    let elem_pids_c = Arc::clone(&elem_pids);
    let _elem_guard = MacosNativeElemActionTestHookGuard::install(Arc::new(
        move |pid, _gen, _idx, _act, _val| {
            elem_pids_c.lock().unwrap().push(pid);
            Ok(None)
        },
    ));

    let mgr = Arc::new(ComputerUseManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. Capture snap1 for "Same Name" / org.example.one (pid 6101)
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "same_read_one",
            "tool": "accessibility_tree",
            "arguments": { "app": "Same Name", "maxNodes": 25, "maxDepth": 8 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let r1 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    let snap1 = r1["content"][0]["text"]
        .as_str()
        .unwrap()
        .lines()
        .find_map(|l| l.strip_prefix("Snapshot: "))
        .unwrap()
        .to_string();

    // 2. Capture snap2 for "Same Name" / org.example.two (pid 6102)
    *next_app.lock().unwrap() = ("org.example.two".to_string(), 6102);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "same_read_two",
            "tool": "accessibility_tree",
            "arguments": { "app": "Same Name", "maxNodes": 25, "maxDepth": 8 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let r2 = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    let snap2 = r2["content"][0]["text"]
        .as_str()
        .unwrap()
        .lines()
        .find_map(|l| l.strip_prefix("Snapshot: "))
        .unwrap()
        .to_string();

    // 3. Explicit bundle ID org.example.two MUST NOT validate against snap1 (org.example.one)!
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "same_cross_reject",
            "tool": "click",
            "arguments": { "app": "org.example.two", "snapshotId": snap1, "element_index": 0 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let r_bad = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(r_bad["ok"], false, "{r_bad}");
    assert!(r_bad["error"].as_str().unwrap().contains("element_index_stale:app_mismatch"), "{r_bad}");
    assert!(elem_pids.lock().unwrap().is_empty());
    assert!(ocu_calls.lock().unwrap().is_empty());

    // 4. Matching bundle IDs route each snapshot to its exact owning PID (6101 vs 6102)
    for (cid, bid, snap, expected_pid) in [
        ("same_ok_one", "org.example.one", snap1.as_str(), 6101i64),
        ("same_ok_two", "org.example.two", snap2.as_str(), 6102i64),
    ] {
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": cid,
                "tool": "click",
                "arguments": { "app": bid, "snapshotId": snap, "element_index": 0 },
                "timeoutMs": 3000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let rok = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(rok["ok"], true, "{rok}");
        assert_eq!(elem_pids.lock().unwrap().last().copied(), Some(expected_pid));
    }

    // 5. Ambiguous OCU re-read using shared "Same Name" does NOT unlock either bundle ID or display name without pinning!
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "same_ocu_ambig",
            "tool": "get_app_state",
            "arguments": { "app": "Same Name", "includeImage": true },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let _ = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    ocu_calls.lock().unwrap().clear();

    for (cid, app_arg) in [
        ("same_unpinned_one", "org.example.one"),
        ("same_unpinned_two", "org.example.two"),
        ("same_unpinned_shared", "Same Name"),
    ] {
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": cid,
                "tool": "click",
                "arguments": { "app": app_arg, "element_index": 0 },
                "timeoutMs": 3000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let rblk = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(rblk["ok"], false, "{rblk}");
        assert!(rblk["error"].as_str().unwrap().contains("element_index_requires_snapshot_id"), "{rblk}");
        assert!(ocu_calls.lock().unwrap().is_empty());
    }

    // 6. Explicit OCU re-read of org.example.two unlocks ONLY org.example.two; org.example.one stays blocked!
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "same_ocu_two",
            "tool": "get_app_state",
            "arguments": { "app": "org.example.two", "includeImage": true },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let _ = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    ocu_calls.lock().unwrap().clear();

    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "same_unpinned_two_ok",
            "tool": "click",
            "arguments": { "app": "org.example.two", "element_index": 0 },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let rtwo = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(rtwo["ok"], true, "{rtwo}");
    assert_eq!(ocu_calls.lock().unwrap().len(), 1);

    // 7. Bundle ID ending in `.app` (`org.example.editor` vs `org.example.editor.app`) under shared display name "Editor" NEVER collides!
    let mut store = NativeElementSnapshotStore::default();
    let snap_ed_plain = store.insert_native_snapshot(
        "owner_a",
        Some("Editor"),
        Some("org.example.editor"),
        Some("Editor"),
        0,
        ElementTreeSnapshot::TestNative {
            pid: 7001,
            generation: 1,
            len: 1,
        },
    );
    let snap_ed_dotapp = store.insert_native_snapshot(
        "owner_a",
        Some("Editor"),
        Some("org.example.editor.app"),
        Some("Editor"),
        0,
        ElementTreeSnapshot::TestNative {
            pid: 7002,
            generation: 2,
            len: 1,
        },
    );
    assert_eq!(
        store.resolve_native_snapshot(&snap_ed_plain, "owner_a", Some("org.example.editor.app")).err(),
        Some("element_index_stale:app_mismatch")
    );
    assert_eq!(
        store.resolve_native_snapshot(&snap_ed_dotapp, "owner_a", Some("org.example.editor")).err(),
        Some("element_index_stale:app_mismatch")
    );
    assert!(store.resolve_native_snapshot(&snap_ed_plain, "owner_a", Some("org.example.editor")).is_ok());
    assert!(store.resolve_native_snapshot(&snap_ed_dotapp, "owner_a", Some("org.example.editor.app")).is_ok());
    // Single-bundle Finder.app display alias still resolves its unique bundle
    let snap_f = store.insert_native_snapshot(
        "owner_b",
        Some("Finder"),
        Some("com.apple.finder"),
        Some("Finder"),
        0,
        ElementTreeSnapshot::TestNative {
            pid: 7003,
            generation: 3,
            len: 1,
        },
    );
    assert!(store.resolve_native_snapshot(&snap_f, "owner_b", Some("Finder.app")).is_ok());

    // 8. Linux xdotool mixed-script segment execution & partial-delivery no-replay safety
    let x11_backend = LinuxKeyboardBackend::Xdotool(PathBuf::from("/usr/bin/xdotool"));
    let wtype_backend = LinuxKeyboardBackend::Wtype(PathBuf::from("/usr/bin/wtype"));
    assert_eq!(
        expand_linux_keyboard_segments(
            &wtype_backend,
            vec![KeyboardTextSegment::Text("Hello中文🎉".to_string())]
        ),
        vec![KeyboardTextSegment::Text("Hello中文🎉".to_string())]
    );
    let mixed_text = "Hello中文123日本語한국어Привет🎉测试";
    struct MockLinuxKbRunner {
        argvs: Vec<Vec<String>>,
        fail_on_step: Option<usize>,
        cancel_after_step: Option<(usize, watch::Sender<u64>)>,
        step: usize,
    }
    impl LinuxKeyboardCommandRunner for MockLinuxKbRunner {
        fn run_cmd<'a>(
            &'a mut self,
            _prog: PathBuf,
            argv: Vec<String>,
            cancel_rx: &'a mut watch::Receiver<u64>,
        ) -> std::pin::Pin<
            Box<
                dyn std::future::Future<
                        Output = Result<(bool, String), (&'static str, bool, bool)>,
                    > + Send
                    + 'a,
            >,
        > {
            Box::pin(async move {
                self.step += 1;
                self.argvs.push(argv);
                if self.fail_on_step == Some(self.step) {
                    return Ok((false, String::new()));
                }
                if let Some((target_step, ref tx)) = self.cancel_after_step {
                    if self.step == target_step {
                        let _ = tx.send(1);
                        assert!(cancel_rx.has_changed().unwrap_or(false));
                    }
                }
                Ok((true, String::new()))
            })
        }
    }
    let (_cancel_tx, mut cancel_rx) = watch::channel(0u64);
    let mut ok_runner = MockLinuxKbRunner {
        argvs: Vec::new(),
        fail_on_step: None,
        cancel_after_step: None,
        step: 0,
    };
    let ok_res = execute_linux_keyboard_segments_with(
        &x11_backend,
        mixed_text,
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
        &mut ok_runner,
    )
    .await;
    assert_eq!(ok_res, DirectInputOutcome::Completed);
    assert_eq!(
        ok_runner.argvs,
        vec![
            vec!["type", "--clearmodifiers", "--delay", "0", "--", "Hello"],
            vec!["type", "--clearmodifiers", "--delay", "30", "--", "中文"],
            vec!["type", "--clearmodifiers", "--delay", "0", "--", "123"],
            vec!["type", "--clearmodifiers", "--delay", "30", "--", "日本語한국어Привет"],
            vec!["type", "--clearmodifiers", "--delay", "50", "--", "🎉"],
            vec!["type", "--clearmodifiers", "--delay", "30", "--", "测试"],
        ]
    );
    let mut fail_runner = MockLinuxKbRunner {
        argvs: Vec::new(),
        fail_on_step: Some(2),
        cancel_after_step: None,
        step: 0,
    };
    let partial_res = execute_linux_keyboard_segments_with(
        &x11_backend,
        mixed_text,
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
        &mut fail_runner,
    )
    .await;
    assert_eq!(
        partial_res,
        DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: false,
        }
    );
    let (mid_cancel_tx, mut mid_cancel_rx) = watch::channel(0u64);
    let mut cancel_runner = MockLinuxKbRunner {
        argvs: Vec::new(),
        fail_on_step: None,
        cancel_after_step: Some((1, mid_cancel_tx)),
        step: 0,
    };
    let mid_cancel_res = execute_linux_keyboard_segments_with(
        &x11_backend,
        mixed_text,
        Instant::now() + Duration::from_secs(5),
        &mut mid_cancel_rx,
        &mut cancel_runner,
    )
    .await;
    assert_eq!(
        mid_cancel_res,
        DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: true,
        }
    );
    assert_eq!(cancel_runner.argvs.len(), 1);
}

#[test]
pub(super) fn aidesk_cu_unsupported_ops_cache_and_input_routing_behave_safely() {
    let sig_v1 = Some((PathBuf::from("/Applications/aiDesk.to.app/Contents/MacOS/aidesk-agent"), 100, 1000));
    let sig_v2 = Some((PathBuf::from("/Applications/aiDesk.to.app/Contents/MacOS/aidesk-agent"), 200, 1200));
    let mut cache = AideskUnsupportedOpsCache::default();
    assert!(!cache.is_op_unsupported(sig_v1.clone(), "press_key"));
    cache.mark_op_unsupported(sig_v1.clone(), "press_key");
    assert!(cache.is_op_unsupported(sig_v1.clone(), "press_key"));
    // Marking an unsupported input op must never poison foreground / ax_tree / list_apps / click.
    assert!(!cache.is_op_unsupported(sig_v1.clone(), "foreground"));
    assert!(!cache.is_op_unsupported(sig_v1.clone(), "ax_tree"));
    assert!(!cache.is_op_unsupported(sig_v1.clone(), "list_apps"));
    assert!(!cache.is_op_unsupported(sig_v1.clone(), "click"));
    // Upgrading aidesk-agent clears cached unsupported ops.
    assert!(!cache.is_op_unsupported(sig_v2.clone(), "press_key"));

    assert!(should_use_aidesk_cu_input(true, true));
    assert!(should_use_aidesk_cu_input(true, false));
    assert!(should_use_aidesk_cu_input(false, false));
    assert!(!should_use_aidesk_cu_input(false, true));

    assert_eq!(
        classify_aidesk_cu_input_result(Ok(json!({ "ok": true }))),
        (DirectInputOutcome::Completed, false)
    );
    assert_eq!(
        classify_aidesk_cu_input_result(Ok(json!({
            "ok": false,
            "code": DIRECT_INPUT_PARTIAL_DELIVERY_ERROR,
            "timedOut": false
        }))),
        (
            DirectInputOutcome::Fatal {
                error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                timed_out: false,
                cancelled: false,
            },
            false
        )
    );
    assert_eq!(
        classify_aidesk_cu_input_result(Ok(json!({
            "ok": false,
            "code": "deadline_exceeded",
            "timedOut": true
        }))),
        (
            DirectInputOutcome::Fatal {
                error: "deadline_exceeded".to_string(),
                timed_out: true,
                cancelled: false,
            },
            false
        )
    );
    assert_eq!(
        classify_aidesk_cu_input_result(Ok(json!({
            "ok": false,
            "code": "authority_revoked"
        }))),
        (
            DirectInputOutcome::Fatal {
                error: "authority_revoked".to_string(),
                timed_out: false,
                cancelled: true,
            },
            false
        )
    );
    assert_eq!(
        classify_aidesk_cu_input_result(Ok(json!({
            "ok": false,
            "code": "unknown_op"
        }))),
        (DirectInputOutcome::Fallback("unknown_op".to_string()), true)
    );
    for fatal_code in [
        "window_occluded",
        "element_occluded",
        "coords_out_of_window",
        "window_not_found",
        "invalid_coordinates",
        "invalid_drag_coordinates",
        "invalid_mouse_button",
        "invalid_click_count",
        "invalid_scroll_args",
        "invalid_type_text_args",
        "invalid_hold_duration",
        "invalid_json_request",
    ] {
        assert_eq!(
            classify_aidesk_cu_input_result(Ok(json!({
                "ok": false,
                "code": fatal_code
            }))),
            (
                DirectInputOutcome::Fatal {
                    error: fatal_code.to_string(),
                    timed_out: false,
                    cancelled: false,
                },
                false
            ),
            "{fatal_code} must fail closed instead of falling back to OCU"
        );
        assert!(is_aidesk_cu_fatal_preflight_error(fatal_code));
    }
    assert!(!is_aidesk_cu_fatal_preflight_error("macos_input_op_unsupported"));
    assert!(!is_aidesk_cu_fatal_preflight_error("aidesk_cu_server_unsupported"));
    assert!(!is_aidesk_cu_fatal_preflight_error("unknown_op"));
    assert_eq!(
        classify_aidesk_cu_input_result(Ok(json!({
            "ok": false,
            "code": "aidesk_cu_server_unsupported"
        }))),
        (DirectInputOutcome::Fallback("aidesk_cu_server_unsupported".to_string()), true)
    );
    assert_eq!(
        classify_aidesk_cu_input_result(Ok(json!({
            "ok": false,
            "code": "unsupported_key"
        }))),
        (DirectInputOutcome::Fallback("unsupported_key".to_string()), false)
    );
    assert_eq!(
        classify_aidesk_cu_input_result(Ok(json!({
            "ok": false,
            "code": "macos_smooth_uses_ocu"
        }))),
        (DirectInputOutcome::Fallback("macos_smooth_uses_ocu".to_string()), false)
    );
    assert_eq!(
        classify_aidesk_cu_input_result(Err("aidesk_cu_eof".to_string())),
        (
            DirectInputOutcome::Fatal {
                error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                timed_out: false,
                cancelled: false,
            },
            false
        )
    );
    assert_eq!(
        classify_aidesk_cu_input_result(Err("aidesk_cu_server_op_unsupported".to_string())),
        (
            DirectInputOutcome::Fallback("aidesk_cu_server_op_unsupported".to_string()),
            false
        )
    );

    let mut args = Map::new();
    args.insert("app".to_string(), json!("LibreOffice"));
    args.insert("x".to_string(), json!(120.0));
    args.insert("y".to_string(), json!(240.0));
    assert_eq!(
        parse_fast_coordinate_click_args("right_click", &args).unwrap().button,
        CoordinateClickButton::Right
    );
    assert_eq!(
        parse_fast_coordinate_click_args("double_click", &args).unwrap().clicks,
        2
    );
    assert_eq!(
        parse_fast_coordinate_click_args("triple_click", &args).unwrap().clicks,
        3
    );
    assert_eq!(
        parse_fast_coordinate_click_args("middle_click", &args).unwrap().button,
        CoordinateClickButton::Middle
    );
    let mut smooth = args.clone();
    smooth.insert("smooth".to_string(), json!(true));
    let parsed_smooth = parse_fast_coordinate_click_args("double_click", &smooth).unwrap();
    assert!(!should_use_direct_coordinate_click_for_platform(true, &parsed_smooth));

    for (tool, expected_op) in [
        ("click", "click"),
        ("right_click", "click"),
        ("double_click", "click"),
        ("triple_click", "click"),
        ("middle_click", "click"),
        ("type_text", "type_text"),
        ("type", "type_text"),
        ("press_key", "press_key"),
        ("key", "press_key"),
        ("hold_key", "hold_key"),
        ("move", "move"),
        ("mouse_down", "mouse_down"),
        ("mouse_up", "mouse_up"),
        ("scroll", "scroll"),
        ("drag", "drag"),
    ] {
        assert_eq!(macos_aidesk_input_op_name(tool), Some(expected_op), "tool={tool}");
    }
}

#[test]
pub(super) fn ax_window_prioritization_and_hidden_menu_deferral_expose_modal_dialogs() {
    let metas = vec![
        AxWindowPriorityMeta {
            from_sheets: false,
            is_modal: false,
            subrole: None,
            role: Some("AXWindow".to_string()),
            base_tier: AxWindowPriorityTier::Other,
        },
        AxWindowPriorityMeta {
            from_sheets: false,
            is_modal: false,
            subrole: None,
            role: Some("AXWindow".to_string()),
            base_tier: AxWindowPriorityTier::Focused,
        },
        AxWindowPriorityMeta {
            from_sheets: false,
            is_modal: true,
            subrole: Some("AXDialog".to_string()),
            role: Some("AXWindow".to_string()),
            base_tier: AxWindowPriorityTier::Other,
        },
        AxWindowPriorityMeta {
            from_sheets: true,
            is_modal: false,
            subrole: Some("AXSheet".to_string()),
            role: Some("AXSheet".to_string()),
            base_tier: AxWindowPriorityTier::Other,
        },
        AxWindowPriorityMeta {
            from_sheets: false,
            is_modal: false,
            subrole: None,
            role: Some("AXWindow".to_string()),
            base_tier: AxWindowPriorityTier::Main,
        },
    ];
    // Modals/sheets first (preserving order 2, 3), then Focused (1), Main (4), Other (0).
    assert_eq!(prioritize_ax_window_indices(&metas), vec![2, 3, 1, 4, 0]);

    assert!(is_deferred_ax_menu_bar_role("AXMenuBar"));
    assert!(is_deferred_ax_menu_bar_role("AXExtrasMenuBar"));
    assert!(!is_deferred_ax_menu_bar_role("AXWindow"));

    assert!(should_skip_ax_menu_children("AXMenu", Some((0.0, 1080.0, 0.0, 0.0)), false));
    assert!(should_skip_ax_menu_children("AXMenuItem", Some((0.0, 1080.0, 0.0, 0.0)), false));
    assert!(!should_skip_ax_menu_children("AXMenu", Some((0.0, 1080.0, 0.0, 0.0)), true));
    assert!(!should_skip_ax_menu_children("AXMenu", Some((10.0, 20.0, 180.0, 240.0)), false));
    assert!(!should_skip_ax_menu_children("AXButton", Some((0.0, 0.0, 0.0, 0.0)), false));

    // Simulate LibreOffice appAx exposing AXMenuBar with 170 hidden 0x0 items BEFORE "Save Document?" dialog.
    #[derive(Clone, Debug)]
    struct FakeAxNode {
        id: &'static str,
        role: &'static str,
        frame: Option<(f64, f64, f64, f64)>,
        expanded: bool,
        children: Vec<&'static str>,
    }
    let mut nodes: HashMap<&'static str, FakeAxNode> = HashMap::new();
    nodes.insert("app", FakeAxNode {
        id: "app", role: "AXApplication", frame: None, expanded: false,
        children: vec!["menubar", "dialog"],
    });
    nodes.insert("menubar", FakeAxNode {
        id: "menubar", role: "AXMenuBar", frame: Some((0.0, 0.0, 1920.0, 24.0)), expanded: false,
        children: vec!["hidden_menu"],
    });
    nodes.insert("hidden_menu", FakeAxNode {
        id: "hidden_menu", role: "AXMenu", frame: Some((0.0, 1080.0, 0.0, 0.0)), expanded: false,
        children: vec!["hidden_item_1", "hidden_item_2"],
    });
    nodes.insert("hidden_item_1", FakeAxNode {
        id: "hidden_item_1", role: "AXMenuItem", frame: Some((0.0, 1080.0, 0.0, 0.0)), expanded: false,
        children: vec![],
    });
    nodes.insert("hidden_item_2", FakeAxNode {
        id: "hidden_item_2", role: "AXMenuItem", frame: Some((0.0, 1080.0, 0.0, 0.0)), expanded: false,
        children: vec![],
    });
    nodes.insert("dialog", FakeAxNode {
        id: "dialog", role: "AXDialog", frame: Some((400.0, 300.0, 360.0, 160.0)), expanded: false,
        children: vec!["btn_dont_save", "btn_cancel", "btn_save"],
    });
    nodes.insert("btn_dont_save", FakeAxNode {
        id: "btn_dont_save", role: "AXButton", frame: Some((420.0, 410.0, 90.0, 28.0)), expanded: false,
        children: vec![],
    });
    nodes.insert("btn_cancel", FakeAxNode {
        id: "btn_cancel", role: "AXButton", frame: Some((520.0, 410.0, 80.0, 28.0)), expanded: false,
        children: vec![],
    });
    nodes.insert("btn_save", FakeAxNode {
        id: "btn_save", role: "AXButton", frame: Some((610.0, 410.0, 80.0, 28.0)), expanded: false,
        children: vec![],
    });

    // With max_nodes=5, the dialog and all 3 buttons MUST appear before AXMenuBar.
    let bfs = run_ax_bfs_with_deferral(
        vec!["app"],
        5,
        10,
        64 * 1024,
        true,
        |_| Ok(()),
        |id, _depth, skip_children_enqueue, next_idx, from_deferred, has_more_primary| {
            let n = nodes.get(id).unwrap();
            let is_mb = is_deferred_ax_menu_bar_role(n.role);
            if is_mb && !from_deferred && has_more_primary {
                return Ok(Some(AxBfsNodeOutput {
                    is_focused: false,
                    root_title: None,
                    line: String::new(),
                    children: Vec::new(),
                    direct_omitted: 0,
                    defer_node: true,
                    defer_children: true,
                }));
            }
            let skip_menu = should_skip_ax_menu_children(n.role, n.frame, n.expanded);
            let (children, direct_omitted) = if skip_menu || skip_children_enqueue {
                (Vec::new(), n.children.len())
            } else {
                (n.children.clone(), 0)
            };
            Ok(Some(AxBfsNodeOutput {
                is_focused: false,
                root_title: if next_idx == 0 { Some("Save Document?".to_string()) } else { None },
                line: format!("[{next_idx}] {}", n.id),
                children,
                direct_omitted,
                defer_node: false,
                defer_children: is_mb,
            }))
        },
    )
    .unwrap();
    assert_eq!(
        bfs.captured,
        vec!["app", "dialog", "btn_dont_save", "btn_cancel", "btn_save"]
    );
    assert!(bfs.omitted_count >= 1, "deferred menubar must be counted as omitted");

    // When a menu is explicitly expanded (expanded=true), its children remain reachable.
    nodes.get_mut("hidden_menu").unwrap().expanded = true;
    let expanded_bfs = run_ax_bfs_with_deferral(
        vec!["menubar"],
        10,
        10,
        64 * 1024,
        true,
        |_| Ok(()),
        |id, _depth, skip_children_enqueue, next_idx, from_deferred, has_more_primary| {
            let n = nodes.get(id).unwrap();
            let is_mb = is_deferred_ax_menu_bar_role(n.role);
            if is_mb && !from_deferred && has_more_primary {
                return Ok(Some(AxBfsNodeOutput {
                    is_focused: false,
                    root_title: None,
                    line: String::new(),
                    children: Vec::new(),
                    direct_omitted: 0,
                    defer_node: true,
                    defer_children: true,
                }));
            }
            let skip_menu = should_skip_ax_menu_children(n.role, n.frame, n.expanded);
            let (children, direct_omitted) = if skip_menu || skip_children_enqueue {
                (Vec::new(), n.children.len())
            } else {
                (n.children.clone(), 0)
            };
            Ok(Some(AxBfsNodeOutput {
                is_focused: false,
                root_title: None,
                line: format!("[{next_idx}] {}", n.id),
                children,
                direct_omitted,
                defer_node: false,
                defer_children: is_mb,
            }))
        },
    )
    .unwrap();
    assert!(expanded_bfs.captured.contains(&"hidden_item_1"));
    assert!(expanded_bfs.captured.contains(&"hidden_item_2"));

    // P0 #4 regression: 1 modal dialog (3 buttons) + 4 background windows with max_nodes=5.
    // Modal + all 3 buttons MUST expand before background window headers fill the budget!
    let mut mr_nodes: HashMap<&'static str, Vec<&'static str>> = HashMap::new();
    mr_nodes.insert("modal", vec!["m_dont_save", "m_cancel", "m_save"]);
    mr_nodes.insert("bg1", vec!["bg1_child"]);
    mr_nodes.insert("bg2", vec!["bg2_child"]);
    mr_nodes.insert("bg3", vec!["bg3_child"]);
    mr_nodes.insert("bg4", vec!["bg4_child"]);
    let mr_bfs = run_ax_bfs_with_roots_and_deferral(
        vec!["modal", "bg1", "bg2", "bg3", "bg4"],
        vec![],
        5,
        10,
        64 * 1024,
        true,
        |_| Ok(()),
        |id, _depth, skip_children_enqueue, next_idx, _from_deferred, _has_more_primary| {
            let ch = mr_nodes.get(id).cloned().unwrap_or_default();
            let (children, direct_omitted) = if skip_children_enqueue {
                (Vec::new(), ch.len())
            } else {
                (ch, 0)
            };
            Ok(Some(AxBfsNodeOutput {
                is_focused: false,
                root_title: None,
                line: format!("[{next_idx}] {id}"),
                children,
                direct_omitted,
                defer_node: false,
                defer_children: false,
            }))
        },
    )
    .unwrap();
    assert_eq!(
        mr_bfs.captured,
        vec!["modal", "m_dont_save", "m_cancel", "m_save", "bg1"]
    );
    assert!(mr_bfs.omitted_count >= 3, "remaining background windows must be omitted");

    // P0 #5 regression: normal AXFocusedWindow + app-level dialog + app-level expanded AXMenuBar
    // discovered via initial_deferred (not sole menubar root).
    // P0 #5/#2 regression: normal AXFocusedWindow + app-level dialog identified ONLY by
    // AXRole="AXDialog" (no AXModal/AXSubrole) + app-level expanded AXMenuBar.
    assert!(is_app_level_window_role("AXDialog"));
    assert!(is_app_level_window_role("AXSheet"));
    assert!(is_app_level_window_role("AXWindow"));
    assert!(!is_app_level_window_role("AXMenuBar"));
    assert!(is_modal_ax_window_role("AXDialog"));
    assert!(is_modal_ax_window_role("AXSheet"));
    assert!(!is_modal_ax_window_role("AXWindow"));
    nodes.insert("focused_win", FakeAxNode {
        id: "focused_win", role: "AXWindow", frame: Some((0.0, 24.0, 1280.0, 800.0)), expanded: false,
        children: vec!["doc_child_1", "doc_child_2", "doc_child_3"],
    });
    nodes.insert("doc_child_1", FakeAxNode {
        id: "doc_child_1", role: "AXButton", frame: Some((10.0, 30.0, 80.0, 24.0)), expanded: false,
        children: vec![],
    });
    nodes.insert("doc_child_2", FakeAxNode {
        id: "doc_child_2", role: "AXButton", frame: Some((100.0, 30.0, 80.0, 24.0)), expanded: false,
        children: vec![],
    });
    nodes.insert("doc_child_3", FakeAxNode {
        id: "doc_child_3", role: "AXButton", frame: Some((190.0, 30.0, 80.0, 24.0)), expanded: false,
        children: vec![],
    });
    // Regression: same dialog appearing in BOTH AXWindows (tier=Other, from_sheets=false)
    // AND AXChildren (skipped as duplicate) with ONLY AXRole="AXDialog" (no AXModal/AXSubrole)
    // must STILL be prioritized ahead of a normal AXFocusedWindow via unified metadata classification.
    let mut deduped: Vec<(&'static str, bool, AxWindowPriorityTier, &'static str)> = Vec::new();
    let mut push_dedup = |id: &'static str, from_sheets: bool, tier: AxWindowPriorityTier, role: &'static str| {
        if let Some(existing) = deduped.iter_mut().find(|(eid, _, _, _)| *eid == id) {
            if from_sheets {
                existing.1 = true;
            }
            if tier < existing.2 {
                existing.2 = tier;
            }
        } else {
            deduped.push((id, from_sheets, tier, role));
        }
    };
    push_dedup("focused_win", false, AxWindowPriorityTier::Focused, "AXWindow");
    // Discovered first from AXWindows with from_sheets=false (no AXModal/AXSubrole).
    push_dedup("dialog", false, AxWindowPriorityTier::Other, "AXDialog");
    // Discovered again in AXChildren -> deduplicated, from_sheets stays false.
    push_dedup("dialog", true, AxWindowPriorityTier::Other, "AXDialog");
    // Also verify strict case where duplicate is skipped before reading role (from_sheets stays false).
    let raw_metas: Vec<AxWindowPriorityMeta> = deduped
        .iter()
        .map(|(id, _from_sheets, tier, role)| AxWindowPriorityMeta {
            from_sheets: false,
            is_modal: false,
            subrole: None,
            role: Some((*role).to_string()),
            base_tier: if *id == "focused_win" {
                AxWindowPriorityTier::Focused
            } else {
                *tier
            },
        })
        .collect();
    let ordered_roots: Vec<&'static str> = prioritize_ax_window_indices(&raw_metas)
        .into_iter()
        .map(|i| deduped[i].0)
        .collect();
    assert_eq!(ordered_roots, vec!["dialog", "focused_win"]);

    // Tight budget (max_nodes=4) with NO deferred menus still truncates focused_win!
    let tight_bfs = run_ax_bfs_with_roots_and_deferral(
        ordered_roots.clone(),
        vec![],
        4,
        10,
        64 * 1024,
        true,
        |_| Ok(()),
        |id, _depth, skip_children_enqueue, next_idx, _from_deferred, _has_more_primary| {
            let n = nodes.get(id).unwrap();
            let (children, direct_omitted) = if skip_children_enqueue {
                (Vec::new(), n.children.len())
            } else {
                (n.children.clone(), 0)
            };
            Ok(Some(AxBfsNodeOutput {
                is_focused: false,
                root_title: None,
                line: format!("[{next_idx}] {}", n.id),
                children,
                direct_omitted,
                defer_node: false,
                defer_children: false,
            }))
        },
    )
    .unwrap();
    assert_eq!(
        tight_bfs.captured,
        vec!["dialog", "btn_dont_save", "btn_cancel", "btn_save"]
    );
    assert!(
        tight_bfs.omitted_count >= 1,
        "tight max_nodes=4 with pending focused_win must report omitted_count >= 1"
    );

    let app_bfs_ok = run_ax_bfs_with_roots_and_deferral(
        ordered_roots,
        vec!["menubar"],
        12,
        10,
        64 * 1024,
        true,
        |_| Ok(()),
        |id, _depth, skip_children_enqueue, next_idx, _from_deferred, _has_more_primary| {
            let n = nodes.get(id).unwrap();
            let skip_menu = should_skip_ax_menu_children(n.role, n.frame, n.expanded);
            let (children, direct_omitted) = if skip_menu || skip_children_enqueue {
                (Vec::new(), n.children.len())
            } else {
                (n.children.clone(), 0)
            };
            Ok(Some(AxBfsNodeOutput {
                is_focused: false,
                root_title: None,
                line: format!("[{next_idx}] {}", n.id),
                children,
                direct_omitted,
                defer_node: false,
                defer_children: is_deferred_ax_menu_bar_role(n.role),
            }))
        },
    )
    .unwrap();
    assert_eq!(app_bfs_ok.captured[0], "dialog");
    assert!(app_bfs_ok.captured.contains(&"btn_dont_save"));
    assert!(app_bfs_ok.captured.contains(&"focused_win"));
    assert!(app_bfs_ok.captured.contains(&"hidden_item_1"));
    assert!(app_bfs_ok.captured.contains(&"hidden_item_2"));
}

