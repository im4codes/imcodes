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

    // Missing app without screen=true must still not match fast coordinate click.
    let mut no_screen = Map::new();
    no_screen.insert("x".to_string(), json!(100.0));
    no_screen.insert("y".to_string(), json!(200.0));
    assert!(parse_fast_coordinate_click_args("click", &no_screen).is_none());

    let mut screen_false = no_screen.clone();
    screen_false.insert("screen".to_string(), json!(false));
    assert!(parse_fast_coordinate_click_args("click", &screen_false).is_none());

    let mut screen_null = no_screen.clone();
    screen_null.insert("screen".to_string(), json!(null));
    assert!(parse_fast_coordinate_click_args("click", &screen_null).is_none());

    // Non-boolean screen values must be rejected even when app is present.
    for bad_screen in [json!("bad"), json!("true"), json!(1), json!([]), json!({})] {
        let mut bad_no_app = no_screen.clone();
        bad_no_app.insert("screen".to_string(), bad_screen.clone());
        assert!(parse_fast_coordinate_click_args("click", &bad_no_app).is_none());
        assert_eq!(parse_screen_coords_flag(&bad_no_app), None);

        let mut bad_with_app = bad_no_app;
        bad_with_app.insert("app".to_string(), json!("Calc"));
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
            ..screen_click.clone()
        },
        4500,
    )
    .unwrap();
    assert_eq!(mac_app_screen.get("app").and_then(|v| v.as_str()), Some("LibreOffice"));
    assert_eq!(mac_app_screen.get("screenCoords").and_then(|v| v.as_bool()), Some(true));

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

    // 2. Non-boolean screen flag fails closed on both click and extra-input pointer tools.
    click_calls.lock().unwrap().clear();
    extra_calls.lock().unwrap().clear();
    for (corr, tool, arguments) in [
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

    // 4. action_batch rejects non-boolean screen flag before dispatch.
    click_calls.lock().unwrap().clear();
    extra_calls.lock().unwrap().clear();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_batch_screen_bad",
            "tool": "action_batch",
            "arguments": {
                "returnStateAfter": "none",
                "steps": [
                    { "tool": "drag", "arguments": { "from_x": 10, "from_y": 20, "to_x": 30, "to_y": 40, "screen": "bad" } }
                ]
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
    assert!(click_calls.lock().unwrap().is_empty());
    assert!(extra_calls.lock().unwrap().is_empty());
    assert!(ocu_calls.lock().unwrap().is_empty());
}
