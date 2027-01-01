use super::*;

#[test]
pub(super) fn screen_coords_click_parser_and_boundaries() {
    for (tool, expected_button, expected_clicks) in [
        ("click", CoordinateClickButton::Left, 1u32),
        ("right_click", CoordinateClickButton::Right, 1u32),
        ("double_click", CoordinateClickButton::Left, 2u32),
        ("triple_click", CoordinateClickButton::Left, 3u32),
        ("middle_click", CoordinateClickButton::Middle, 1u32),
    ] {
        let mut args = Map::new();
        args.insert("x".to_string(), json!(-250.5));
        args.insert("y".to_string(), json!(120.0));
        args.insert("screen".to_string(), json!(true));
        let parsed = parse_fast_coordinate_click_args(tool, &args)
            .unwrap_or_else(|| panic!("{tool} with screen=true and no app should parse"));
        assert_eq!(parsed.app, None);
        assert!(parsed.coords_are_screen);
        assert_eq!(parsed.x, -250.5);
        assert_eq!(parsed.y, 120.0);
        assert_eq!(parsed.button, expected_button);
        assert_eq!(parsed.clicks, expected_clicks);
    }

    // Omitted screen defaults to false; screen=false without app does not match fast coordinate click.
    let mut no_screen = Map::new();
    no_screen.insert("x".to_string(), json!(100.0));
    no_screen.insert("y".to_string(), json!(200.0));
    assert_eq!(parse_screen_coords_flag(&no_screen), Some(false));
    assert!(parse_fast_coordinate_click_args("click", &no_screen).is_none());

    let mut screen_false = no_screen.clone();
    screen_false.insert("screen".to_string(), json!(false));
    assert_eq!(parse_screen_coords_flag(&screen_false), Some(false));
    assert!(parse_fast_coordinate_click_args("click", &screen_false).is_none());

    // Explicit null and all other non-boolean screen values must be rejected with or without app.
    for bad_screen in [
        json!(null),
        json!("bad"),
        json!("true"),
        json!(1),
        json!([]),
        json!({}),
    ] {
        let mut bad_no_app = no_screen.clone();
        bad_no_app.insert("screen".to_string(), bad_screen.clone());
        assert!(parse_fast_coordinate_click_args("click", &bad_no_app).is_none());
        assert_eq!(parse_screen_coords_flag(&bad_no_app), None);

        let mut bad_with_app = bad_no_app;
        bad_with_app.insert("app".to_string(), json!("Calc"));
        assert_eq!(parse_screen_coords_flag(&bad_with_app), None);
        assert!(parse_fast_coordinate_click_args("click", &bad_with_app).is_none());
    }

    // element_index must keep bypassing fast coordinate click even with screen=true.
    let mut elem_args = Map::new();
    elem_args.insert("x".to_string(), json!(100.0));
    elem_args.insert("y".to_string(), json!(200.0));
    elem_args.insert("screen".to_string(), json!(true));
    elem_args.insert("element_index".to_string(), json!(3));
    assert!(parse_fast_coordinate_click_args("click", &elem_args).is_none());

    // Combining app + screen=true preserves both fields.
    let mut app_and_screen = Map::new();
    app_and_screen.insert("app".to_string(), json!("Calc"));
    app_and_screen.insert("x".to_string(), json!(-300.0));
    app_and_screen.insert("y".to_string(), json!(50.0));
    app_and_screen.insert("screen".to_string(), json!(true));
    let parsed = parse_fast_coordinate_click_args("click", &app_and_screen).unwrap();
    assert_eq!(parsed.app.as_deref(), Some("Calc"));
    assert!(parsed.coords_are_screen);
}

#[test]
pub(super) fn screen_coords_window_bounds_and_occlusion_for_app_plus_screen() {
    let windows = vec![
        WindowBoundsEntry {
            layer: 0,
            pid: 200,
            owner_name: "Overlay".to_string(),
            x: -900.0,
            y: 80.0,
            width: 200.0,
            height: 200.0,
            alpha: 1.0,
        },
        WindowBoundsEntry {
            layer: 0,
            pid: 100,
            owner_name: "Editor".to_string(),
            x: -1280.0,
            y: 0.0,
            width: 800.0,
            height: 600.0,
            alpha: 1.0,
        },
    ];

    // Inside target window on secondary monitor (negative screen x).
    assert_eq!(
        resolve_target_window_screen_point_with_coords(&windows, "Editor", -1000.0, 100.0, true, None),
        Ok((-1000.0, 100.0))
    );
    // Outside target window bounds in screen space.
    assert_eq!(
        resolve_target_window_screen_point_with_coords(&windows, "Editor", -1300.0, 100.0, true, None),
        Err("coords_out_of_window")
    );
    // Occluded by front window at screen coordinate (-800, 150).
    assert_eq!(
        resolve_target_window_screen_point_with_coords(&windows, "Editor", -800.0, 150.0, true, None),
        Err("window_occluded")
    );
    // Window-relative negative coords remain rejected.
    assert_eq!(
        resolve_target_window_screen_point_with_coords(&windows, "Editor", -5.0, 100.0, false, None),
        Err("coords_out_of_window")
    );

    // CGEvent resolver & Aqua exit-code mapping preserve explicit preflight errors as Fatal (never Fallback/OCU replay).
    let app_screen_oob = CoordinateClickArgs {
        app: Some("Editor".to_string()),
        coords_are_screen: true,
        x: -1300.0,
        y: 100.0,
        button: CoordinateClickButton::Left,
        clicks: 1,
        smooth: false,
    };
    assert_eq!(
        resolve_macos_cgevent_click_point(&app_screen_oob, &windows, None),
        Err(DirectInputOutcome::Fatal {
            error: "coords_out_of_window".to_string(),
            timed_out: false,
            cancelled: false,
        })
    );
    let app_screen_occ = CoordinateClickArgs {
        x: -800.0,
        y: 150.0,
        ..app_screen_oob.clone()
    };
    assert_eq!(
        resolve_macos_cgevent_click_point(&app_screen_occ, &windows, None),
        Err(DirectInputOutcome::Fatal {
            error: "window_occluded".to_string(),
            timed_out: false,
            cancelled: false,
        })
    );
    let app_screen_missing = CoordinateClickArgs {
        app: Some("Missing".to_string()),
        ..app_screen_oob.clone()
    };
    assert_eq!(
        resolve_macos_cgevent_click_point(&app_screen_missing, &windows, None),
        Err(DirectInputOutcome::Fatal {
            error: "window_not_found".to_string(),
            timed_out: false,
            cancelled: false,
        })
    );
    assert_eq!(
        resolve_macos_cgevent_click_point(
            &CoordinateClickArgs {
                app: None,
                coords_are_screen: true,
                x: -200.0,
                y: 150.0,
                ..app_screen_oob.clone()
            },
            &windows,
            None,
        ),
        Ok((-200.0, 150.0))
    );
    assert_eq!(
        resolve_macos_cgevent_click_point(
            &CoordinateClickArgs {
                app: None,
                coords_are_screen: false,
                x: 10.0,
                y: 20.0,
                ..app_screen_oob
            },
            &windows,
            None,
        ),
        Err(DirectInputOutcome::Fatal {
            error: "window_not_found".to_string(),
            timed_out: false,
            cancelled: false,
        })
    );
    for code in ["coords_out_of_window", "window_occluded", "window_not_found", "invalid_coordinates"] {
        assert_eq!(
            classify_macos_cgevent_aqua_exit(3, code),
            DirectInputOutcome::Fatal {
                error: code.to_string(),
                timed_out: false,
                cancelled: false,
            },
            "exit 3 tag={code}"
        );
    }
    assert_eq!(
        classify_macos_cgevent_aqua_exit(3, "unexpected_error"),
        DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: false,
        }
    );
}

#[test]
pub(super) fn screen_coords_windows_and_macos_payload_contracts() {
    let screen_click = CoordinateClickArgs {
        app: None,
        coords_are_screen: true,
        x: -250.0,
        y: 120.0,
        button: CoordinateClickButton::Right,
        clicks: 2,
        smooth: false,
    };

    let win_screen = build_windows_click_payload(&screen_click);
    assert_eq!(win_screen.get("action").and_then(|v| v.as_str()), Some("click"));
    assert!(!win_screen.contains_key("app"));
    assert_eq!(win_screen.get("screenCoords").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(win_screen.get("x").and_then(|v| v.as_f64()), Some(-250.0));
    assert_eq!(win_screen.get("y").and_then(|v| v.as_f64()), Some(120.0));
    assert_eq!(win_screen.get("button").and_then(|v| v.as_str()), Some("right"));
    assert_eq!(win_screen.get("clickCount").and_then(|v| v.as_u64()), Some(2));

    let win_rel = build_windows_click_payload(&CoordinateClickArgs {
        app: Some("Calc".to_string()),
        coords_are_screen: false,
        x: 40.0,
        y: 50.0,
        ..screen_click.clone()
    });
    assert_eq!(win_rel.get("app").and_then(|v| v.as_str()), Some("Calc"));
    assert_eq!(win_rel.get("screenCoords").and_then(|v| v.as_bool()), Some(false));

    let mac_screen = build_macos_aidesk_click_payload(&screen_click, 4500).unwrap();
    assert!(!mac_screen.contains_key("app"));
    assert_eq!(mac_screen.get("screenCoords").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(mac_screen.get("x").and_then(|v| v.as_f64()), Some(-250.0));
    assert_eq!(mac_screen.get("y").and_then(|v| v.as_f64()), Some(120.0));

    let mac_app_screen = build_macos_aidesk_click_payload(
        &CoordinateClickArgs {
            app: Some("LibreOffice".to_string()),
            smooth: true,
            ..screen_click.clone()
        },
        4500,
    )
    .unwrap();
    assert_eq!(mac_app_screen.get("app").and_then(|v| v.as_str()), Some("LibreOffice"));
    assert_eq!(mac_app_screen.get("screenCoords").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(
        mac_app_screen.get("smooth").and_then(|v| v.as_bool()),
        Some(false),
        "screen=true macOS Aqua click must downgrade smooth=true to false"
    );

    // macOS scroll payload must map delta_x/delta_y -> deltaX/deltaY (matching HandleScroll), preserving aliases and direction/amount.
    let mut scroll_snake = Map::new();
    scroll_snake.insert("x".to_string(), json!(12.0));
    scroll_snake.insert("y".to_string(), json!(25.0));
    scroll_snake.insert("screen".to_string(), json!(true));
    scroll_snake.insert("delta_x".to_string(), json!(4));
    scroll_snake.insert("delta_y".to_string(), json!(8));
    let scroll_payload = build_macos_aidesk_extra_input_payload("scroll", &scroll_snake, true, 4500).unwrap();
    assert_eq!(scroll_payload.get("screenCoords").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(scroll_payload.get("x").and_then(|v| v.as_f64()), Some(12.0));
    assert_eq!(scroll_payload.get("y").and_then(|v| v.as_f64()), Some(25.0));
    assert_eq!(scroll_payload.get("deltaX").and_then(|v| v.as_i64()), Some(4));
    assert_eq!(scroll_payload.get("deltaY").and_then(|v| v.as_i64()), Some(8));

    let mut scroll_priority = Map::new();
    scroll_priority.insert("delta_x".to_string(), json!(-6));
    scroll_priority.insert("deltaX".to_string(), json!(99));
    scroll_priority.insert("dx".to_string(), json!(88));
    scroll_priority.insert("delta_y".to_string(), json!(null));
    scroll_priority.insert("deltaY".to_string(), json!(5));
    let priority_payload = build_macos_aidesk_extra_input_payload("scroll", &scroll_priority, true, 4500).unwrap();
    assert_eq!(priority_payload.get("deltaX").and_then(|v| v.as_i64()), Some(-6));
    assert_eq!(priority_payload.get("deltaY").and_then(|v| v.as_i64()), Some(5));

    let mut scroll_dir = Map::new();
    scroll_dir.insert("direction".to_string(), json!("up"));
    scroll_dir.insert("amount".to_string(), json!(6));
    let dir_payload = build_macos_aidesk_extra_input_payload("scroll", &scroll_dir, true, 4500).unwrap();
    assert_eq!(dir_payload.get("direction").and_then(|v| v.as_str()), Some("up"));
    assert_eq!(dir_payload.get("amount").and_then(|v| v.as_i64()), Some(6));
    assert!(!dir_payload.contains_key("deltaX"));
    assert!(!dir_payload.contains_key("deltaY"));

    // macOS smooth click: screen=true stays on native path; window-relative keeps legacy OCU smooth path.
    assert!(should_use_direct_coordinate_click_for_platform(
        true,
        &CoordinateClickArgs {
            smooth: true,
            ..screen_click.clone()
        }
    ));
    assert!(should_use_direct_coordinate_click_for_platform(
        true,
        &CoordinateClickArgs {
            app: Some("LibreOffice".to_string()),
            smooth: true,
            ..screen_click.clone()
        }
    ));
    assert!(!should_use_direct_coordinate_click_for_platform(
        true,
        &CoordinateClickArgs {
            app: Some("LibreOffice".to_string()),
            coords_are_screen: false,
            smooth: true,
            ..screen_click.clone()
        }
    ));

    assert_eq!(
        build_macos_aidesk_click_payload(
            &CoordinateClickArgs {
                app: None,
                coords_are_screen: false,
                x: 10.0,
                y: 20.0,
                ..screen_click.clone()
            },
            4500,
        ),
        Err("invalid_coordinates")
    );
    assert_eq!(
        build_macos_aidesk_click_payload(
            &CoordinateClickArgs {
                app: Some("LibreOffice".to_string()),
                coords_are_screen: false,
                x: -1.0,
                y: 20.0,
                ..screen_click
            },
            4500,
        ),
        Err("coords_out_of_window")
    );

    // Windows PowerShell script contract: optional app allowed ONLY when screenCoords==true.
    let ps_script = build_windows_sendinput_ps_script();
    let click_fn_start = ps_script.find("public static FastResult ClickWindowCoordinate(").unwrap();
    let click_fn_end = ps_script[click_fn_start + 1..]
        .find("public static FastResult ")
        .map(|o| click_fn_start + 1 + o)
        .unwrap_or(ps_script.len());
    let click_fn = &ps_script[click_fn_start..click_fn_end];
    assert!(click_fn.contains("if (targetHwnd == IntPtr.Zero)"));
    assert!(click_fn.contains("if (!isScreenCoords)"));
    assert!(click_fn.contains("FocusAndVerifyWindowPoint(targetHwnd, coordX, coordY, isScreenCoords, true"));
    assert!(click_fn.contains("if (targetHwnd != IntPtr.Zero && !VerifyHitTarget(targetHwnd, screenX, screenY))"));
    let dispatch_tail = &ps_script[ps_script.rfind("elseif (-not $isScreen)").unwrap()..];
    assert!(dispatch_tail.contains("ClickWindowCoordinate($hwndTarget, [double]$payload.x, [double]$payload.y, $isScreen"));

    // macOS native helper contract: app + screenCoords=true must keep window bounds & occlusion checks.
    let mac_src = include_str!("../../../../../native/macos-remote-desktop/aidesk_cu_server.mm");
    let helper_start = mac_src.find("bool ResolveWindowPointWithProviders(").unwrap();
    let helper_end = mac_src[helper_start..].find("bool ResolveScreenPointForRequest(").unwrap() + helper_start;
    let helper_body = &mac_src[helper_start..helper_end];
    assert!(!helper_body.contains("if (screenCoords || app.length == 0)"));
    assert!(helper_body.contains("if (app.length == 0)"));
    assert!(helper_body.contains("x < bounds.origin.x || y < bounds.origin.y"));
    assert!(helper_body.contains("if (checkOcclusion)"));
    assert!(mac_src.contains("if (!isScreenReq && [req[@\"smooth\"] isKindOfClass:[NSNumber class]]"));
}

#[tokio::test]
pub(super) async fn screen_coords_dispatch_and_action_batch_propagate_and_validate() {
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;

    let click_calls: Arc<std::sync::Mutex<Vec<CoordinateClickArgs>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let click_calls_clone = Arc::clone(&click_calls);
    let _click_guard = DirectClickTestHookGuard::install(Arc::new(move |args: &CoordinateClickArgs| {
        click_calls_clone.lock().unwrap().push(args.clone());
        DirectInputOutcome::Completed
    }));

    let extra_calls: Arc<std::sync::Mutex<Vec<(String, Option<String>, bool)>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let extra_calls_clone = Arc::clone(&extra_calls);
    let _extra_guard = DirectExtraInputTestHookGuard::install(Arc::new(move |tool, args, is_screen| {
        let app = optional_nonempty_str(args, "app").map(str::to_string);
        extra_calls_clone.lock().unwrap().push((tool.to_string(), app, is_screen));
        DirectInputOutcome::Completed
    }));

    let ocu_calls: Arc<std::sync::Mutex<Vec<String>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let ocu_calls_clone = Arc::clone(&ocu_calls);
    let _ocu_guard = OcuCallTestHookGuard::install(Arc::new(move |tool, _args| {
        ocu_calls_clone.lock().unwrap().push(tool.to_string());
        Ok(json!({ "content": [{ "type": "text", "text": "ok" }], "isError": false }))
    }));

    let mgr = Arc::new(ComputerUseManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. Standalone click/drag/scroll/move/mouse_down/mouse_up with screen=true and no app.
    for (corr, tool, arguments) in [
        ("corr_screen_click", "click", json!({ "x": -200, "y": 150, "screen": true })),
        ("corr_screen_drag", "drag", json!({ "from_x": 10, "from_y": 20, "to_x": 300, "to_y": 400, "screen": true })),
        ("corr_screen_scroll", "scroll", json!({ "x": 100, "y": 200, "delta_x": 0, "delta_y": -3, "screen": true })),
        ("corr_screen_move", "move", json!({ "x": -10, "y": 20, "screen": true })),
        ("corr_screen_down", "mouse_down", json!({ "x": 10, "y": 20, "screen": true })),
        ("corr_screen_up", "mouse_up", json!({ "x": 10, "y": 20, "screen": true })),
    ] {
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": corr,
                "tool": tool,
                "arguments": arguments,
                "timeoutMs": 3000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let resp = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(resp["ok"], true, "{tool}: {resp}");
    }

    assert_eq!(click_calls.lock().unwrap().len(), 1);
    assert_eq!(click_calls.lock().unwrap()[0].app, None);
    assert!(click_calls.lock().unwrap()[0].coords_are_screen);
    assert_eq!(
        *extra_calls.lock().unwrap(),
        vec![
            ("drag".to_string(), None, true),
            ("scroll".to_string(), None, true),
            ("move".to_string(), None, true),
            ("mouse_down".to_string(), None, true),
            ("mouse_up".to_string(), None, true),
        ]
    );
    assert!(ocu_calls.lock().unwrap().is_empty());

    // 2. Non-boolean screen flag (including explicit null, with or without app) fails closed on click and extra-input pointer tools.
    click_calls.lock().unwrap().clear();
    extra_calls.lock().unwrap().clear();
    for (corr, tool, arguments) in [
        ("corr_null_click_no_app", "click", json!({ "x": 10, "y": 20, "screen": null })),
        ("corr_null_click_app", "click", json!({ "app": "Calc", "x": 10, "y": 20, "screen": null })),
        ("corr_null_drag", "drag", json!({ "app": "Calc", "from_x": 1, "from_y": 2, "to_x": 3, "to_y": 4, "screen": null })),
        ("corr_bad_click", "click", json!({ "x": 10, "y": 20, "screen": "bad" })),
        ("corr_bad_drag", "drag", json!({ "from_x": 1, "from_y": 2, "to_x": 3, "to_y": 4, "screen": "bad" })),
        ("corr_bad_move", "move", json!({ "x": 10, "y": 20, "screen": 1 })),
    ] {
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": corr,
                "tool": tool,
                "arguments": arguments,
                "timeoutMs": 3000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let resp = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(resp["ok"], false, "{tool}: {resp}");
        assert_eq!(resp["error"], "invalid_screen_flag", "{tool}: {resp}");
    }
    assert!(click_calls.lock().unwrap().is_empty());
    assert!(extra_calls.lock().unwrap().is_empty());
    assert!(ocu_calls.lock().unwrap().is_empty());

    // 3. action_batch propagates screen=true for click, drag, scroll without app.
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_batch_screen_ok",
            "tool": "action_batch",
            "arguments": {
                "returnStateAfter": "none",
                "steps": [
                    { "tool": "click", "arguments": { "x": -100, "y": 50, "screen": true } },
                    { "tool": "drag", "arguments": { "from_x": 10, "from_y": 20, "to_x": 30, "to_y": 40, "screen": true } },
                    { "tool": "scroll", "arguments": { "x": 50, "y": 60, "delta_y": -2, "screen": true } }
                ]
            },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let batch_ok = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(batch_ok["ok"], true, "{batch_ok}");
    assert_eq!(click_calls.lock().unwrap().len(), 1);
    assert_eq!(click_calls.lock().unwrap()[0].app, None);
    assert!(click_calls.lock().unwrap()[0].coords_are_screen);
    assert_eq!(
        *extra_calls.lock().unwrap(),
        vec![
            ("drag".to_string(), None, true),
            ("scroll".to_string(), None, true),
        ]
    );
    assert!(ocu_calls.lock().unwrap().is_empty());

    // 4. action_batch rejects non-boolean screen flag (including explicit null with app) before dispatch.
    click_calls.lock().unwrap().clear();
    extra_calls.lock().unwrap().clear();
    for (corr, step) in [
        (
            "corr_batch_screen_bad",
            json!({ "tool": "drag", "arguments": { "from_x": 10, "from_y": 20, "to_x": 30, "to_y": 40, "screen": "bad" } }),
        ),
        (
            "corr_batch_screen_null",
            json!({ "tool": "click", "arguments": { "app": "Calc", "x": 10, "y": 20, "screen": null } }),
        ),
    ] {
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": corr,
                "tool": "action_batch",
                "arguments": {
                    "returnStateAfter": "none",
                    "steps": [step]
                },
                "timeoutMs": 3000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let batch_bad = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(batch_bad["ok"], false, "{batch_bad}");
        assert!(
            batch_bad["error"].as_str().unwrap_or("").contains("invalid_screen_flag"),
            "{batch_bad}"
        );
    }
    assert!(click_calls.lock().unwrap().is_empty());
    assert!(extra_calls.lock().unwrap().is_empty());
    assert!(ocu_calls.lock().unwrap().is_empty());

    // 5. macOS platform override: screen=true + smooth=true stays on native click path (both single & batch, with & without app) with 0 OCU calls.
    {
        let _mac_guard = DirectClickPlatformOverrideGuard::install(true);
        click_calls.lock().unwrap().clear();
        ocu_calls.lock().unwrap().clear();
        for (corr, arguments) in [
            ("corr_mac_sm_no_app", json!({ "x": 10, "y": 20, "screen": true, "smooth": true })),
            ("corr_mac_sm_app", json!({ "app": "LibreOffice", "x": 10, "y": 20, "screen": true, "smooth": true })),
        ] {
            mgr.dispatch(
                json!({
                    "type": "computer.use",
                    "correlationId": corr,
                    "tool": "click",
                    "arguments": arguments,
                    "timeoutMs": 3000
                }),
                out_tx.clone(),
                auth_rx.clone(),
            )
            .await;
            let resp = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(resp["ok"], true, "{corr}: {resp}");
        }
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_mac_sm_batch",
                "tool": "action_batch",
                "arguments": {
                    "returnStateAfter": "none",
                    "steps": [
                        { "tool": "click", "arguments": { "x": 1, "y": 2, "screen": true, "smooth": true } },
                        { "tool": "click", "arguments": { "app": "LibreOffice", "x": 3, "y": 4, "screen": true, "smooth": true } }
                    ]
                },
                "timeoutMs": 3000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let batch_mac = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(batch_mac["ok"], true, "{batch_mac}");
        assert_eq!(click_calls.lock().unwrap().len(), 4);
        assert!(click_calls.lock().unwrap().iter().all(|c| c.coords_are_screen && c.smooth));
        assert!(ocu_calls.lock().unwrap().is_empty());
    }
}
