use super::*;

#[cfg(any(target_os = "macos", test))]
pub(super) fn build_macos_aidesk_click_payload(
    args: &CoordinateClickArgs,
    rem_ms: u64,
) -> Result<Map<String, Value>, &'static str> {
    if !args.x.is_finite() || !args.y.is_finite() {
        return Err("invalid_coordinates");
    }
    if args.app.is_none() && !args.coords_are_screen {
        return Err("invalid_coordinates");
    }
    if !args.coords_are_screen && (args.x < 0.0 || args.y < 0.0) {
        return Err("coords_out_of_window");
    }
    let btn_str = match args.button {
        CoordinateClickButton::Left => "left",
        CoordinateClickButton::Right => "right",
        CoordinateClickButton::Middle => "middle",
    };
    let mut req = Map::new();
    req.insert("op".to_string(), json!("click"));
    // When app is present, the Aqua helper performs CGWindowListCopyWindowInfo resolution,
    // bounds verification, and occlusion checks in window-relative or screen coordinates.
    if let Some(app) = args.app.as_deref() {
        req.insert("app".to_string(), json!(app));
    }
    if args.coords_are_screen {
        req.insert("screenCoords".to_string(), json!(true));
    }
    req.insert("x".to_string(), json!(args.x));
    req.insert("y".to_string(), json!(args.y));
    req.insert("button".to_string(), json!(btn_str));
    req.insert("clicks".to_string(), json!(args.clicks));
    // Aqua helper has no smooth-animation path for screen-coordinate clicks; downgrade to normal native click.
    let effective_smooth = if args.coords_are_screen {
        false
    } else {
        args.smooth
    };
    req.insert("smooth".to_string(), json!(effective_smooth));
    req.insert("timeoutMs".to_string(), json!(rem_ms));
    Ok(req)
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn validate_and_insert_raw_point_for_aidesk(
    args: &Map<String, Value>,
    x_key: &str,
    y_key: &str,
    out_x_key: &str,
    out_y_key: &str,
    coords_are_screen: bool,
    payload: &mut Map<String, Value>,
) -> Result<bool, &'static str> {
    let has_x = args.get(x_key).is_some_and(|v| !v.is_null());
    let has_y = args.get(y_key).is_some_and(|v| !v.is_null());
    if !has_x && !has_y {
        return Ok(false);
    }
    if has_x != has_y {
        return Err("invalid_coordinates");
    }
    let Some(x) = args.get(x_key).and_then(|v| v.as_f64()).filter(|n| n.is_finite()) else {
        return Err("invalid_coordinates");
    };
    let Some(y) = args.get(y_key).and_then(|v| v.as_f64()).filter(|n| n.is_finite()) else {
        return Err("invalid_coordinates");
    };
    let has_app = optional_nonempty_str(args, "app").is_some();
    if !coords_are_screen && (x < 0.0 || y < 0.0) {
        return Err(if has_app {
            "coords_out_of_window"
        } else {
            "invalid_coordinates"
        });
    }
    payload.insert(out_x_key.to_string(), json!(x));
    payload.insert(out_y_key.to_string(), json!(y));
    if coords_are_screen {
        payload.insert("screenCoords".to_string(), json!(true));
    }
    Ok(true)
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn build_macos_aidesk_extra_input_payload(
    tool: &str,
    args: &Map<String, Value>,
    coords_are_screen: bool,
    rem_ms: u64,
) -> Result<Map<String, Value>, &'static str> {
    let Some(op) = macos_aidesk_input_op_name(tool) else {
        return Err("macos_input_op_unsupported");
    };
    let mut payload = Map::new();
    payload.insert("op".to_string(), json!(op));
    payload.insert("timeoutMs".to_string(), json!(rem_ms));
    if let Some(app) = optional_nonempty_str(args, "app") {
        payload.insert("app".to_string(), json!(app));
    }
    match op {
        "press_key" | "hold_key" => {
            for k in ["key", "keys", "modifiers", "holdMs", "duration_ms", "durationMs", "ms"] {
                if let Some(v) = args.get(k) {
                    payload.insert(k.to_string(), v.clone());
                }
            }
        }
        "move" => {
            if !validate_and_insert_raw_point_for_aidesk(args, "x", "y", "x", "y", coords_are_screen, &mut payload)? {
                return Err("invalid_coordinates");
            }
        }
        "mouse_down" | "mouse_up" => {
            if let Some(b) = args.get("button").or_else(|| args.get("mouse_button")) {
                payload.insert("button".to_string(), b.clone());
            }
            if let Some(c) = args.get("clickState").or_else(|| args.get("clicks")).or_else(|| args.get("click_count")) {
                payload.insert("clickState".to_string(), c.clone());
            }
            let _ = validate_and_insert_raw_point_for_aidesk(args, "x", "y", "x", "y", coords_are_screen, &mut payload)?;
        }
        "scroll" => {
            let _ = validate_and_insert_raw_point_for_aidesk(args, "x", "y", "x", "y", coords_are_screen, &mut payload)?;
            if let Some(v) = args
                .get("delta_x")
                .filter(|v| !v.is_null())
                .or_else(|| args.get("deltaX").filter(|v| !v.is_null()))
                .or_else(|| args.get("dx").filter(|v| !v.is_null()))
            {
                payload.insert("deltaX".to_string(), v.clone());
            }
            if let Some(v) = args
                .get("delta_y")
                .filter(|v| !v.is_null())
                .or_else(|| args.get("deltaY").filter(|v| !v.is_null()))
                .or_else(|| args.get("dy").filter(|v| !v.is_null()))
            {
                payload.insert("deltaY".to_string(), v.clone());
            }
            for k in ["direction", "amount", "unit"] {
                if let Some(v) = args.get(k) {
                    payload.insert(k.to_string(), v.clone());
                }
            }
        }
        "drag" => {
            let fx_key = if args.contains_key("from_x") {
                "from_x"
            } else if args.contains_key("startX") {
                "startX"
            } else {
                "start_x"
            };
            let fy_key = if args.contains_key("from_y") {
                "from_y"
            } else if args.contains_key("startY") {
                "startY"
            } else {
                "start_y"
            };
            let tx_key = if args.contains_key("to_x") {
                "to_x"
            } else if args.contains_key("endX") {
                "endX"
            } else {
                "end_x"
            };
            let ty_key = if args.contains_key("to_y") {
                "to_y"
            } else if args.contains_key("endY") {
                "endY"
            } else {
                "end_y"
            };
            if !validate_and_insert_raw_point_for_aidesk(args, fx_key, fy_key, "from_x", "from_y", coords_are_screen, &mut payload)?
                || !validate_and_insert_raw_point_for_aidesk(args, tx_key, ty_key, "to_x", "to_y", coords_are_screen, &mut payload)?
            {
                return Err("invalid_drag_coordinates");
            }
            if let Some(b) = args.get("button").or_else(|| args.get("mouse_button")) {
                payload.insert("button".to_string(), b.clone());
            }
        }
        _ => return Err("macos_input_op_unsupported"),
    }
    Ok(payload)
}

#[cfg(all(target_os = "macos", not(test)))]
pub(super) async fn run_direct_macos_extra_input(
    tool: &str,
    args: &Map<String, Value>,
    coords_are_screen: bool,
    macos_aidesk_slot: MacosAideskCuSlot<'_>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> DirectInputOutcome {
    if cancel_rx.has_changed().unwrap_or(false) {
        return DirectInputOutcome::Fatal {
            error: "authority_revoked".to_string(),
            timed_out: false,
            cancelled: true,
        };
    }
    if remaining_until(deadline).is_zero() {
        return DirectInputOutcome::Fatal {
            error: "deadline_exceeded".to_string(),
            timed_out: true,
            cancelled: false,
        };
    }
    let rem_ms = remaining_until(deadline).as_millis().max(1) as u64;
    let payload = match build_macos_aidesk_extra_input_payload(tool, args, coords_are_screen, rem_ms) {
        Ok(p) => p,
        Err(e) if is_aidesk_cu_fatal_preflight_error(e) => {
            return DirectInputOutcome::Fatal {
                error: e.to_string(),
                timed_out: false,
                cancelled: false,
            };
        }
        Err(e) => return DirectInputOutcome::Fallback(e.to_string()),
    };
    dispatch_macos_aidesk_input(macos_aidesk_slot, payload, deadline, cancel_rx).await
}

#[cfg(any(windows, target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq)]
pub(super) enum FastKeyHoldMode {
    DurationMs(u64),
    Down,
    Up,
}

#[cfg(any(windows, target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq)]
pub(super) enum FastExtraInputOp {
    PressKey {
        app: Option<String>,
        keys: Vec<String>,
    },
    HoldKey {
        app: Option<String>,
        keys: Vec<String>,
        mode: FastKeyHoldMode,
    },
    Move {
        app: Option<String>,
        x: f64,
        y: f64,
        coords_are_screen: bool,
        smooth: bool,
    },
    MouseButton {
        app: Option<String>,
        pos: Option<(f64, f64)>,
        coords_are_screen: bool,
        button: CoordinateClickButton,
        is_down: bool,
    },
    Scroll {
        app: Option<String>,
        pos: Option<(f64, f64)>,
        coords_are_screen: bool,
        delta_x: i32,
        delta_y: i32,
    },
    Drag {
        app: Option<String>,
        from_x: f64,
        from_y: f64,
        to_x: f64,
        to_y: f64,
        coords_are_screen: bool,
        button: CoordinateClickButton,
        duration_ms: u64,
    },
}

#[cfg(any(windows, target_os = "linux", test))]
pub(super) const FAST_EXTRA_INPUT_MAX_COMBO_KEYS: usize = 8;

#[cfg(any(windows, target_os = "linux", test))]
pub(super) fn parse_fast_pointer_button(args: &Map<String, Value>) -> Result<CoordinateClickButton, &'static str> {
    let raw = args.get("mouse_button").or_else(|| args.get("button"));
    match raw {
        None => Ok(CoordinateClickButton::Left),
        Some(Value::String(s)) => match s.trim().to_ascii_lowercase().as_str() {
            "left" | "primary" => Ok(CoordinateClickButton::Left),
            "right" | "secondary" => Ok(CoordinateClickButton::Right),
            "middle" => Ok(CoordinateClickButton::Middle),
            _ => Err("invalid_button"),
        },
        Some(_) => Err("invalid_button"),
    }
}

#[cfg(any(windows, target_os = "linux", test))]
pub(super) fn parse_fast_optional_point(
    args: &Map<String, Value>,
    x_key: &str,
    y_key: &str,
    coords_are_screen: bool,
) -> Result<Option<(f64, f64)>, &'static str> {
    let has_x = args.get(x_key).is_some_and(|v| !v.is_null());
    let has_y = args.get(y_key).is_some_and(|v| !v.is_null());
    if !has_x && !has_y {
        return Ok(None);
    }
    if has_x != has_y {
        return Err("invalid_coordinates");
    }
    let Some(x) = args.get(x_key).and_then(|v| v.as_f64()).filter(|n| n.is_finite()) else {
        return Err("invalid_coordinates");
    };
    let Some(y) = args.get(y_key).and_then(|v| v.as_f64()).filter(|n| n.is_finite()) else {
        return Err("invalid_coordinates");
    };
    if !coords_are_screen && (x < 0.0 || y < 0.0) {
        return Err("coords_out_of_window");
    }
    Ok(Some((x, y)))
}

#[cfg(any(windows, target_os = "linux", test))]
pub(super) fn parse_fast_key_spec_list(args: &Map<String, Value>) -> Result<Vec<String>, &'static str> {
    let mut keys: Vec<String> = Vec::new();
    if let Some(mods) = args.get("modifiers") {
        let Some(arr) = mods.as_array() else {
            return Err("invalid_modifiers");
        };
        for m in arr {
            let Some(s) = m.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                return Err("invalid_modifiers");
            };
            keys.push(s.to_string());
        }
    }
    if let Some(arr_val) = args.get("keys") {
        let Some(arr) = arr_val.as_array() else {
            return Err("invalid_keys");
        };
        for v in arr {
            let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                return Err("invalid_keys");
            };
            keys.push(s.to_string());
        }
    } else if let Some(key_val) = args.get("key") {
        let Some(raw) = key_val.as_str() else {
            return Err("invalid_key");
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("invalid_key");
        }
        if trimmed.contains('+') && trimmed.len() > 1 {
            for part in trimmed.split('+').map(str::trim).filter(|s| !s.is_empty()) {
                keys.push(part.to_string());
            }
        } else {
            keys.push(trimmed.to_string());
        }
    }
    if keys.is_empty() || keys.len() > FAST_EXTRA_INPUT_MAX_COMBO_KEYS {
        return Err("invalid_keys");
    }
    Ok(keys)
}

#[cfg(any(windows, target_os = "linux", test))]
pub(super) fn parse_fast_scroll_deltas(args: &Map<String, Value>) -> Result<(i32, i32), &'static str> {
    let read_delta = |k1: &str, k2: &str, k3: &str| -> Result<Option<i32>, &'static str> {
        let v = args.get(k1).or_else(|| args.get(k2)).or_else(|| args.get(k3));
        match v {
            None | Some(Value::Null) => Ok(None),
            Some(val) => {
                let Some(n) = val.as_f64().filter(|n| n.is_finite()) else {
                    return Err("invalid_scroll_delta");
                };
                Ok(Some((n.round() as i64).clamp(-100, 100) as i32))
            }
        }
    };
    let mut dx = read_delta("delta_x", "deltaX", "dx")?.unwrap_or(0);
    let mut dy = read_delta("delta_y", "deltaY", "dy")?.unwrap_or(0);
    if dx == 0 && dy == 0 {
        let amt = match args.get("amount") {
            None | Some(Value::Null) => 3i32,
            Some(v) => {
                let Some(n) = v.as_f64().filter(|n| n.is_finite()) else {
                    return Err("invalid_scroll_amount");
                };
                (n.round() as i64).clamp(1, 30) as i32
            }
        };
        let dir = args
            .get("direction")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase());
        match dir.as_deref() {
            Some("up") => dy = amt,
            Some("down") | None => dy = -amt,
            Some("left") => dx = -amt,
            Some("right") => dx = amt,
            Some(_) => return Err("invalid_scroll_direction"),
        }
    }
    Ok((dx, dy))
}

#[cfg(any(windows, target_os = "linux", test))]
pub(super) fn parse_fast_extra_input_args(
    tool: &str,
    args: &Map<String, Value>,
    coords_are_screen: bool,
) -> Result<FastExtraInputOp, &'static str> {
    let app = optional_nonempty_str(args, "app").map(str::to_string);
    match tool {
        "press_key" | "key" => Ok(FastExtraInputOp::PressKey {
            app,
            keys: parse_fast_key_spec_list(args)?,
        }),
        "hold_key" => {
            let keys = parse_fast_key_spec_list(args)?;
            let dur_val = args
                .get("duration_ms")
                .or_else(|| args.get("durationMs"))
                .or_else(|| args.get("holdMs"))
                .or_else(|| args.get("ms"));
            let mode = if let Some(dv) = dur_val {
                let Some(n) = dv.as_f64().filter(|n| n.is_finite() && *n > 0.0) else {
                    return Err("invalid_hold_duration");
                };
                FastKeyHoldMode::DurationMs((n.round() as u64).clamp(10, 10_000))
            } else if let Some(st) = args.get("state").and_then(|v| v.as_str()) {
                match st.trim().to_ascii_lowercase().as_str() {
                    "pressed" | "down" => FastKeyHoldMode::Down,
                    "released" | "up" => FastKeyHoldMode::Up,
                    _ => return Err("invalid_hold_state"),
                }
            } else {
                FastKeyHoldMode::DurationMs(200)
            };
            Ok(FastExtraInputOp::HoldKey { app, keys, mode })
        }
        "move" => {
            let Some((x, y)) = parse_fast_optional_point(args, "x", "y", coords_are_screen)? else {
                return Err("invalid_coordinates");
            };
            let smooth = match args.get("smooth") {
                None => false,
                Some(Value::Bool(b)) => *b,
                Some(_) => return Err("invalid_smooth"),
            };
            Ok(FastExtraInputOp::Move {
                app,
                x,
                y,
                coords_are_screen,
                smooth,
            })
        }
        "mouse_down" | "mouse_up" => {
            let button = parse_fast_pointer_button(args)?;
            let pos = parse_fast_optional_point(args, "x", "y", coords_are_screen)?;
            Ok(FastExtraInputOp::MouseButton {
                app,
                pos,
                coords_are_screen,
                button,
                is_down: tool == "mouse_down",
            })
        }
        "scroll" => {
            let pos = parse_fast_optional_point(args, "x", "y", coords_are_screen)?;
            let (delta_x, delta_y) = parse_fast_scroll_deltas(args)?;
            Ok(FastExtraInputOp::Scroll {
                app,
                pos,
                coords_are_screen,
                delta_x,
                delta_y,
            })
        }
        "drag" => {
            let button = parse_fast_pointer_button(args)?;
            let fx_key = if args.contains_key("from_x") {
                "from_x"
            } else if args.contains_key("startX") {
                "startX"
            } else if args.contains_key("start_x") {
                "start_x"
            } else {
                "x"
            };
            let fy_key = if args.contains_key("from_y") {
                "from_y"
            } else if args.contains_key("startY") {
                "startY"
            } else if args.contains_key("start_y") {
                "start_y"
            } else {
                "y"
            };
            let tx_key = if args.contains_key("to_x") {
                "to_x"
            } else if args.contains_key("endX") {
                "endX"
            } else {
                "end_x"
            };
            let ty_key = if args.contains_key("to_y") {
                "to_y"
            } else if args.contains_key("endY") {
                "endY"
            } else {
                "end_y"
            };
            let Some((from_x, from_y)) = parse_fast_optional_point(args, fx_key, fy_key, coords_are_screen)? else {
                return Err("invalid_drag_coordinates");
            };
            let Some((to_x, to_y)) = parse_fast_optional_point(args, tx_key, ty_key, coords_are_screen)? else {
                return Err("invalid_drag_coordinates");
            };
            let duration_ms = match args.get("duration_ms").or_else(|| args.get("durationMs")) {
                None | Some(Value::Null) => 0u64,
                Some(v) => {
                    let Some(n) = v.as_i64() else {
                        return Err("invalid_drag_duration_ms");
                    };
                    if !(COMPUTER_USE_DRAG_DURATION_MIN_MS..=COMPUTER_USE_DRAG_DURATION_MAX_MS).contains(&n) {
                        return Err("invalid_drag_duration_ms");
                    }
                    n as u64
                }
            };
            Ok(FastExtraInputOp::Drag {
                app,
                from_x,
                from_y,
                to_x,
                to_y,
                coords_are_screen,
                button,
                duration_ms,
            })
        }
        _ => Err("extra_input_op_unsupported"),
    }
}

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
pub(super) async fn try_direct_macos_extra_input(
    tool: &str,
    args: &Map<String, Value>,
    coords_are_screen: bool,
    macos_aidesk_slot: MacosAideskCuSlot<'_>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> DirectInputOutcome {
    #[cfg(all(target_os = "macos", not(test)))]
    {
        return run_direct_macos_extra_input(
            tool,
            args,
            coords_are_screen,
            macos_aidesk_slot,
            deadline,
            cancel_rx,
        )
        .await;
    }
    #[cfg(not(all(target_os = "macos", not(test))))]
    {
        let _ = (tool, args, coords_are_screen, macos_aidesk_slot, deadline, cancel_rx);
        DirectInputOutcome::Fallback("macos_extra_input_unavailable".to_string())
    }
}

pub(super) async fn try_direct_extra_input(
    tool: &str,
    args: &Map<String, Value>,
    coords_are_screen: bool,
    bound_user: Option<&str>,
    win_fast: Option<WinFastInputSlot<'_>>,
    macos_aidesk_slot: MacosAideskCuSlot<'_>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> DirectInputOutcome {
    #[cfg(all(target_os = "macos", not(test)))]
    {
        let _ = (bound_user, win_fast);
        return run_direct_macos_extra_input(
            tool,
            args,
            coords_are_screen,
            macos_aidesk_slot,
            deadline,
            cancel_rx,
        )
        .await;
    }
    #[cfg(all(windows, not(test)))]
    {
        let _ = (bound_user, macos_aidesk_slot);
        return run_direct_windows_extra_input(tool, args, coords_are_screen, win_fast, deadline, cancel_rx).await;
    }
    #[cfg(all(target_os = "linux", not(test)))]
    {
        let _ = (win_fast, macos_aidesk_slot);
        return run_direct_linux_extra_input(tool, args, coords_are_screen, bound_user, deadline, cancel_rx).await;
    }
    #[cfg(any(test, not(any(target_os = "macos", windows, target_os = "linux"))))]
    {
        let _ = (bound_user, win_fast, macos_aidesk_slot, deadline, cancel_rx);
        #[cfg(test)]
        if let Some(handler) = direct_extra_input_test_hook_slot().lock().unwrap().clone() {
            return handler(tool, args, coords_are_screen);
        }
        DirectInputOutcome::Fallback("extra_input_unsupported_platform".to_string())
    }
}

#[cfg(all(target_os = "macos", not(test)))]
pub(super) async fn run_direct_macos_type_text(
    text: &str,
    macos_aidesk_slot: MacosAideskCuSlot<'_>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> DirectInputOutcome {
    let is_root = unsafe { libc::geteuid() } == 0;
    let direct_post_ok =
        !is_root && unsafe { macos_cgevent::CGPreflightPostEventAccess() && macos_cgevent::AXIsProcessTrusted() != 0 };
    if should_use_aidesk_cu_input(is_root, direct_post_ok) {
        if remaining_until(deadline).is_zero() {
            return DirectInputOutcome::Fatal {
                error: "deadline_exceeded".to_string(),
                timed_out: true,
                cancelled: false,
            };
        }
        let rem_ms = remaining_until(deadline).as_millis().max(1) as u64;
        let mut req = Map::new();
        req.insert("op".to_string(), json!("type_text"));
        req.insert("text".to_string(), json!(text));
        req.insert("timeoutMs".to_string(), json!(rem_ms));
        match dispatch_macos_aidesk_input(macos_aidesk_slot, req, deadline, cancel_rx).await {
            DirectInputOutcome::Completed => return DirectInputOutcome::Completed,
            outcome @ DirectInputOutcome::Fatal { .. } => return outcome,
            DirectInputOutcome::Fallback(code) => {
                if !is_root
                    || !matches!(
                        code.as_str(),
                        "aidesk_cu_server_op_unsupported"
                            | "unknown_op"
                            | "aidesk_cu_server_unsupported"
                            | "aidesk_cu_binary_unavailable"
                            | "not_aidesk_binary"
                            | "aidesk_cu_spawn_failed"
                            | "aidesk_cu_write_failed"
                    )
                {
                    return DirectInputOutcome::Fallback(code);
                }
            }
        }
    }
    if !is_root {
        if remaining_until(deadline).is_zero() {
            return DirectInputOutcome::Fatal {
                error: "deadline_exceeded".to_string(),
                timed_out: true,
                cancelled: false,
            };
        }
        let text_owned = text.to_string();
        let cancel_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let thread_cancel = Arc::clone(&cancel_flag);
        let mut join = tokio::task::spawn_blocking(move || {
            macos_cgevent_type_text_cancellable(&text_owned, deadline, &thread_cancel)
        });
        return tokio::select! {
            _ = wait_cancel_changed(cancel_rx) => {
                cancel_flag.store(true, std::sync::atomic::Ordering::Release);
                match tokio::time::timeout(Duration::from_millis(150), &mut join).await {
                    Ok(Ok(outcome @ DirectInputOutcome::Fatal { .. })) => outcome,
                    _ => DirectInputOutcome::Fatal {
                        error: "authority_revoked".to_string(),
                        timed_out: false,
                        cancelled: true,
                    },
                }
            }
            res = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), &mut join) => match res {
                Ok(Ok(inner)) => inner,
                Ok(Err(_)) => DirectInputOutcome::Fallback("macos_cgevent_worker_panicked".to_string()),
                Err(_) => {
                    cancel_flag.store(true, std::sync::atomic::Ordering::Release);
                    match tokio::time::timeout(Duration::from_millis(150), &mut join).await {
                        Ok(Ok(outcome @ DirectInputOutcome::Fatal { .. })) => outcome,
                        _ => DirectInputOutcome::Fatal {
                            error: "deadline_exceeded".to_string(),
                            timed_out: true,
                            cancelled: false,
                        },
                    }
                }
            }
        };
    }
    let rem_ms = remaining_until(deadline).as_millis().max(1) as u64;
    let Ok(payload) = serde_json::to_vec(&json!({ "text": text, "timeoutMs": rem_ms })) else {
        return DirectInputOutcome::Fallback("macos_cgevent_serialize_failed".to_string());
    };
    run_macos_cgevent_internal_via_aqua(
        INTERNAL_MACOS_TYPE_TEXT_FLAG,
        &payload,
        deadline,
        cancel_rx,
    )
    .await
}

#[cfg(all(target_os = "macos", not(test)))]
pub(super) async fn run_direct_macos_click(
    args: &CoordinateClickArgs,
    macos_aidesk_slot: MacosAideskCuSlot<'_>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> DirectInputOutcome {
    let is_root = unsafe { libc::geteuid() } == 0;
    let direct_post_ok =
        !is_root && unsafe { macos_cgevent::CGPreflightPostEventAccess() && macos_cgevent::AXIsProcessTrusted() != 0 };
    if should_use_aidesk_cu_input(is_root, direct_post_ok) {
        if remaining_until(deadline).is_zero() {
            return DirectInputOutcome::Fatal {
                error: "deadline_exceeded".to_string(),
                timed_out: true,
                cancelled: false,
            };
        }
        let rem_ms = remaining_until(deadline).as_millis().max(1) as u64;
        let req = match build_macos_aidesk_click_payload(args, rem_ms) {
            Ok(p) => p,
            Err(e) if is_aidesk_cu_fatal_preflight_error(e) => {
                return DirectInputOutcome::Fatal {
                    error: e.to_string(),
                    timed_out: false,
                    cancelled: false,
                };
            }
            Err(e) => return DirectInputOutcome::Fallback(e.to_string()),
        };
        match dispatch_macos_aidesk_input(macos_aidesk_slot, req, deadline, cancel_rx).await {
            DirectInputOutcome::Completed => return DirectInputOutcome::Completed,
            outcome @ DirectInputOutcome::Fatal { .. } => return outcome,
            DirectInputOutcome::Fallback(code) => {
                if !is_root
                    || !matches!(
                        code.as_str(),
                        "aidesk_cu_server_op_unsupported"
                            | "unknown_op"
                            | "aidesk_cu_server_unsupported"
                            | "aidesk_cu_binary_unavailable"
                            | "not_aidesk_binary"
                            | "aidesk_cu_spawn_failed"
                            | "aidesk_cu_write_failed"
                    )
                {
                    return DirectInputOutcome::Fallback(code);
                }
            }
        }
    }
    if !is_root {
        if remaining_until(deadline).is_zero() {
            return DirectInputOutcome::Fatal {
                error: "deadline_exceeded".to_string(),
                timed_out: true,
                cancelled: false,
            };
        }
        let args_owned = args.clone();
        let cancel_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let thread_cancel = Arc::clone(&cancel_flag);
        let mut join = tokio::task::spawn_blocking(move || {
            macos_cgevent_click_cancellable(&args_owned, deadline, &thread_cancel)
        });
        return tokio::select! {
            _ = wait_cancel_changed(cancel_rx) => {
                cancel_flag.store(true, std::sync::atomic::Ordering::Release);
                match tokio::time::timeout(Duration::from_millis(150), &mut join).await {
                    Ok(Ok(outcome @ DirectInputOutcome::Fatal { .. })) => outcome,
                    _ => DirectInputOutcome::Fatal {
                        error: "authority_revoked".to_string(),
                        timed_out: false,
                        cancelled: true,
                    },
                }
            }
            res = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), &mut join) => match res {
                Ok(Ok(inner)) => inner,
                Ok(Err(_)) => DirectInputOutcome::Fallback("macos_cgevent_worker_panicked".to_string()),
                Err(_) => {
                    cancel_flag.store(true, std::sync::atomic::Ordering::Release);
                    match tokio::time::timeout(Duration::from_millis(150), &mut join).await {
                        Ok(Ok(outcome @ DirectInputOutcome::Fatal { .. })) => outcome,
                        _ => DirectInputOutcome::Fatal {
                            error: "deadline_exceeded".to_string(),
                            timed_out: true,
                            cancelled: false,
                        },
                    }
                }
            }
        };
    }
    let rem_ms = remaining_until(deadline).as_millis().max(1) as u64;
    let mut payload_obj = Map::new();
    if let Some(app) = args.app.as_deref() {
        payload_obj.insert("app".to_string(), json!(app));
    }
    payload_obj.insert("screen".to_string(), json!(args.coords_are_screen));
    payload_obj.insert("x".to_string(), json!(args.x));
    payload_obj.insert("y".to_string(), json!(args.y));
    payload_obj.insert(
        "button".to_string(),
        json!(match args.button {
            CoordinateClickButton::Left => "left",
            CoordinateClickButton::Right => "right",
            CoordinateClickButton::Middle => "middle",
        }),
    );
    payload_obj.insert("clicks".to_string(), json!(args.clicks));
    let effective_smooth = if args.coords_are_screen {
        false
    } else {
        args.smooth
    };
    payload_obj.insert("smooth".to_string(), json!(effective_smooth));
    payload_obj.insert("timeoutMs".to_string(), json!(rem_ms));
    let Ok(payload) = serde_json::to_vec(&payload_obj) else {
        return DirectInputOutcome::Fallback("macos_cgevent_click_serialize_failed".to_string());
    };
    run_macos_cgevent_internal_via_aqua(INTERNAL_MACOS_CLICK_FLAG, &payload, deadline, cancel_rx)
        .await
}

