#[cfg_attr(not(any(target_os = "linux", test)), allow(unused_imports))]
use super::*;

#[cfg(all(target_os = "linux", not(test)))]
pub(super) async fn find_linux_x11_window_id(
    ctx: &LinuxDesktopContext,
    xdotool: &Path,
    app: &str,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<String, DirectInputOutcome> {
    let mut ops = LiveLinuxX11WindowOps {
        ctx,
        xdotool,
        pattern: format!("^{}$", xdotool_escape_regex(app)),
        expected_uid: ctx.user.as_ref().map(|u| u.uid),
    };
    find_linux_x11_window_id_with(app, deadline, cancel_rx, &mut ops).await
}

#[cfg(all(target_os = "linux", not(test)))]
pub(super) async fn fetch_linux_x11_stacking_and_bounds(
    ctx: &LinuxDesktopContext,
    xdotool: &Path,
    win_id: &str,
    target_num: i64,
    check_occlusion: bool,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<(Vec<i64>, Option<usize>, HashMap<i64, WindowBoundsEntry>), DirectInputOutcome> {
    let path_var = ctx.env.get("PATH").map(|s| s.as_str());
    let mut stacking: Vec<i64> = Vec::new();
    let mut target_pos: Option<usize> = None;
    if check_occlusion && target_num > 0 {
        if let Some(xprop) = find_in_path_env(path_var, "xprop") {
            let xprop_argv = vec!["-root".to_string(), "_NET_CLIENT_LIST_STACKING".to_string()];
            match run_linux_desktop_cmd_output_bounded(ctx, &xprop, &xprop_argv, None, 64 * 1024, deadline, cancel_rx).await {
                Ok((true, stack_out, false)) => {
                    stacking = parse_x11_client_list_stacking(&stack_out);
                    target_pos = stacking.iter().position(|&id| id == target_num);
                }
                Ok((true, _, true)) | Ok((false, _, _)) => {}
                Err((code, timed_out, cancelled)) if timed_out || cancelled => {
                    return Err(DirectInputOutcome::Fatal {
                        error: code.to_string(),
                        timed_out,
                        cancelled,
                    });
                }
                Err(_) => {}
            }
        }
    }

    let mut bounds_map: HashMap<i64, WindowBoundsEntry> = HashMap::new();
    if let Some(pos) = target_pos {
        let mut query_wids = Vec::with_capacity(1 + stacking.len().saturating_sub(pos + 1));
        query_wids.push(target_num);
        query_wids.extend_from_slice(&stacking[pos + 1..]);
        for chunk in build_xdotool_batch_geometry_chunks(&query_wids, XDOTOOL_GEOM_BATCH_CHUNK_SIZE) {
            let batch_argv = build_xdotool_batch_geometry_args(&chunk);
            match run_linux_desktop_cmd_output_bounded(ctx, xdotool, &batch_argv, None, 128 * 1024, deadline, cancel_rx).await {
                Ok((true, batch_out, false)) => {
                    for (wid, b) in parse_xdotool_multi_window_geometry_shell(&batch_out) {
                        bounds_map.insert(wid, b);
                    }
                }
                Ok((true, batch_out, true)) => {
                    for (wid, b) in parse_xdotool_multi_window_geometry_shell(&batch_out) {
                        bounds_map.insert(wid, b);
                    }
                }
                Ok((false, _, _)) => {}
                Err((code, timed_out, cancelled)) if timed_out || cancelled => {
                    return Err(DirectInputOutcome::Fatal {
                        error: code.to_string(),
                        timed_out,
                        cancelled,
                    });
                }
                Err(_) => {}
            }
        }
        for missing_id in missing_geometry_window_ids(&query_wids, &bounds_map) {
            let ab_argv = vec![
                "getwindowgeometry".to_string(),
                "--shell".to_string(),
                missing_id.to_string(),
            ];
            match run_linux_desktop_cmd_output(ctx, xdotool, &ab_argv, None, deadline, cancel_rx).await {
                Ok((true, ab_out)) => {
                    if let Some(ab) = parse_xdotool_window_geometry_shell(&ab_out) {
                        bounds_map.insert(missing_id, ab);
                    }
                }
                Ok((false, _)) => {}
                Err((code, timed_out, cancelled)) if timed_out || cancelled => {
                    return Err(DirectInputOutcome::Fatal {
                        error: code.to_string(),
                        timed_out,
                        cancelled,
                    });
                }
                Err(_) => {}
            }
        }
    }

    if !bounds_map.contains_key(&target_num) {
        let geom_argv = vec![
            "getwindowgeometry".to_string(),
            "--shell".to_string(),
            win_id.to_string(),
        ];
        let (ok, geom_out) =
            match run_linux_desktop_cmd_output(ctx, xdotool, &geom_argv, None, deadline, cancel_rx).await {
                Ok(v) => v,
                Err((code, timed_out, cancelled)) => {
                    return Err(if timed_out || cancelled {
                        DirectInputOutcome::Fatal {
                            error: code.to_string(),
                            timed_out,
                            cancelled,
                        }
                    } else {
                        DirectInputOutcome::Fallback(code.to_string())
                    });
                }
            };
        if !ok {
            return Err(DirectInputOutcome::Fallback(
                "linux_window_geometry_failed".to_string(),
            ));
        }
        let Some(b) = parse_xdotool_window_geometry_shell(&geom_out) else {
            return Err(DirectInputOutcome::Fallback(
                "linux_window_geometry_unparseable".to_string(),
            ));
        };
        bounds_map.insert(target_num, b);
    }

    Ok((stacking, target_pos, bounds_map))
}

#[cfg(all(target_os = "linux", not(test)))]
pub(super) async fn verify_linux_x11_active_fallback_if_needed(
    ctx: &LinuxDesktopContext,
    xdotool: &Path,
    win_id: &str,
    target_num: i64,
    stacking: &[i64],
    target_pos: Option<usize>,
    bounds_map: &HashMap<i64, WindowBoundsEntry>,
    abs_x: f64,
    abs_y: f64,
    hit_wid: Option<i64>,
    check_bounds: bool,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<(), DirectInputOutcome> {
    let mut tree_ids: Option<HashSet<i64>> = None;
    if target_pos.is_none() && check_bounds {
        if let Some(hit) = hit_wid.filter(|&w| w > 0 && w != target_num) {
            let path_var = ctx.env.get("PATH").map(|s| s.as_str());
            if let Some(xwininfo) = find_in_path_env(path_var, "xwininfo") {
                let args = vec!["-tree".to_string(), "-id".to_string(), win_id.to_string()];
                match run_linux_desktop_cmd_output_bounded(ctx, &xwininfo, &args, None, 64 * 1024, deadline, cancel_rx).await {
                    Ok((true, tree_out, false)) => {
                        tree_ids = Some(parse_xwininfo_tree_window_ids(&tree_out));
                    }
                    Err((code, timed_out, cancelled)) if timed_out || cancelled => {
                        return Err(DirectInputOutcome::Fatal {
                            error: code.to_string(),
                            timed_out,
                            cancelled,
                        });
                    }
                    _ => {}
                }
            }
        }
    }
    check_linux_x11_occlusion_or_missing_stacking(
        stacking,
        target_num,
        target_pos,
        bounds_map,
        abs_x,
        abs_y,
        hit_wid,
        check_bounds,
        tree_ids.as_ref(),
    )
}

#[cfg(all(target_os = "linux", not(test)))]
pub(super) async fn resolve_and_verify_linux_x11_cursor_on_app(
    ctx: &LinuxDesktopContext,
    xdotool: &Path,
    app: &str,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<(), DirectInputOutcome> {
    let win_id = find_linux_x11_window_id(ctx, xdotool, app, deadline, cancel_rx).await?;
    let target_num = win_id.parse::<i64>().unwrap_or(0);
    let loc_argv = vec!["getmouselocation".to_string(), "--shell".to_string()];
    let (ok, loc_out) =
        match run_linux_desktop_cmd_output(ctx, xdotool, &loc_argv, None, deadline, cancel_rx).await {
            Ok(v) => v,
            Err((code, timed_out, cancelled)) => {
                return Err(if timed_out || cancelled {
                    DirectInputOutcome::Fatal {
                        error: code.to_string(),
                        timed_out,
                        cancelled,
                    }
                } else {
                    DirectInputOutcome::Fallback(code.to_string())
                });
            }
        };
    if !ok {
        return Err(classify_linux_x11_precheck_error(
            "linux_occlusion_unverified",
        ));
    }
    let Some((cur_x, cur_y, hit_wid)) = parse_xdotool_mouselocation_with_window_shell(&loc_out) else {
        return Err(classify_linux_x11_precheck_error(
            "linux_occlusion_unverified",
        ));
    };
    let (stacking, target_pos, bounds_map) =
        fetch_linux_x11_stacking_and_bounds(ctx, xdotool, &win_id, target_num, true, deadline, cancel_rx)
            .await?;
    verify_linux_x11_active_fallback_if_needed(
        ctx,
        xdotool,
        &win_id,
        target_num,
        &stacking,
        target_pos,
        &bounds_map,
        cur_x,
        cur_y,
        hit_wid,
        true,
        deadline,
        cancel_rx,
    )
    .await
}

#[cfg(all(target_os = "linux", not(test)))]
pub(super) async fn resolve_and_verify_linux_x11_point(
    ctx: &LinuxDesktopContext,
    xdotool: &Path,
    app: &str,
    rel_x: f64,
    rel_y: f64,
    coords_are_screen: bool,
    check_occlusion: bool,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<(String, WindowBoundsEntry, f64, f64), DirectInputOutcome> {
    let win_id = find_linux_x11_window_id(ctx, xdotool, app, deadline, cancel_rx).await?;
    let target_num = win_id.parse::<i64>().unwrap_or(0);
    let (stacking, target_pos, bounds_map) = fetch_linux_x11_stacking_and_bounds(
        ctx,
        xdotool,
        &win_id,
        target_num,
        check_occlusion,
        deadline,
        cancel_rx,
    )
    .await?;
    let bounds = bounds_map[&target_num].clone();
    let (abs_x, abs_y) = if coords_are_screen {
        if !rel_x.is_finite() || !rel_y.is_finite() {
            return Err(classify_linux_x11_precheck_error("invalid_coordinates"));
        }
        if rel_x < bounds.x
            || rel_y < bounds.y
            || rel_x > bounds.x + bounds.width
            || rel_y > bounds.y + bounds.height
        {
            return Err(classify_linux_x11_precheck_error("coords_out_of_window"));
        }
        (rel_x, rel_y)
    } else {
        match resolve_target_window_screen_point(&[bounds.clone()], "", rel_x, rel_y, Some(0)) {
            Ok(pt) => pt,
            Err(e) => return Err(classify_linux_x11_precheck_error(e)),
        }
    };

    if check_occlusion {
        verify_linux_x11_active_fallback_if_needed(
            ctx,
            xdotool,
            &win_id,
            target_num,
            &stacking,
            target_pos,
            &bounds_map,
            abs_x,
            abs_y,
            None,
            false,
            deadline,
            cancel_rx,
        )
        .await?;
    }

    Ok((win_id, bounds, abs_x, abs_y))
}

#[cfg(all(target_os = "linux", not(test)))]
pub(super) async fn run_direct_linux_click(
    args: &CoordinateClickArgs,
    bound_user: Option<&str>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> DirectInputOutcome {
    let ctx = match resolve_linux_desktop_context(true, false, bound_user).await {
        Ok(c) => c,
        Err(e) => return DirectInputOutcome::Fallback(e.to_string()),
    };
    if resolve_linux_desktop_protocol(&ctx.env) != LinuxDesktopProtocol::X11 {
        return DirectInputOutcome::Fallback("linux_x11_display_required".to_string());
    }
    let path_var = ctx.env.get("PATH").map(|s| s.as_str());
    let Some(xdotool) = find_in_path_env(path_var, "xdotool") else {
        return DirectInputOutcome::Fallback("linux_xdotool_unavailable".to_string());
    };
    let (abs_x, abs_y) = if let Some(app_name) = args.app.as_deref() {
        match resolve_and_verify_linux_x11_point(
            &ctx,
            &xdotool,
            app_name,
            args.x,
            args.y,
            args.coords_are_screen,
            true,
            deadline,
            cancel_rx,
        )
        .await
        {
            Ok((_win_id, _bounds, ax, ay)) => (ax, ay),
            Err(outcome) => return outcome,
        }
    } else if args.coords_are_screen {
        if !args.x.is_finite() || !args.y.is_finite() {
            return classify_linux_x11_precheck_error("invalid_coordinates");
        }
        (args.x, args.y)
    } else {
        return DirectInputOutcome::Fallback("window_not_found".to_string());
    };

    let mut dispatched_any = false;
    if args.smooth {
        let loc_argv = vec!["getmouselocation".to_string(), "--shell".to_string()];
        match run_linux_desktop_cmd_output(&ctx, &xdotool, &loc_argv, None, deadline, cancel_rx).await {
            Ok((true, loc_out)) => {
                if let Some((cur_x, cur_y)) = parse_xdotool_mouselocation_shell(&loc_out) {
                    for (sx, sy) in build_linux_smooth_mousemove_steps(cur_x, cur_y, abs_x, abs_y, 8) {
                        if cancel_rx.has_changed().unwrap_or(false) {
                            return DirectInputOutcome::Fatal {
                                error: if dispatched_any {
                                    DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string()
                                } else {
                                    "authority_revoked".to_string()
                                },
                                timed_out: false,
                                cancelled: true,
                            };
                        }
                        if remaining_until(deadline).is_zero() {
                            return DirectInputOutcome::Fatal {
                                error: if dispatched_any {
                                    DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string()
                                } else {
                                    "deadline_exceeded".to_string()
                                },
                                timed_out: true,
                                cancelled: false,
                            };
                        }
                        let mv_argv = vec![
                            "mousemove".to_string(),
                            "--sync".to_string(),
                            sx.to_string(),
                            sy.to_string(),
                        ];
                        let mv_res = run_linux_desktop_cmd_output(&ctx, &xdotool, &mv_argv, None, deadline, cancel_rx).await;
                        match classify_linux_mutating_cmd_result(mv_res, dispatched_any) {
                            DirectInputOutcome::Completed => {
                                dispatched_any = true;
                            }
                            other => return other,
                        }
                        tokio::select! {
                            _ = wait_cancel_changed(cancel_rx) => {
                                return DirectInputOutcome::Fatal {
                                    error: if dispatched_any {
                                        DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string()
                                    } else {
                                        "authority_revoked".to_string()
                                    },
                                    timed_out: false,
                                    cancelled: true,
                                };
                            }
                            _ = tokio::time::sleep(Duration::from_millis(15)) => {}
                        }
                    }
                }
            }
            Ok((false, _)) => {}
            Err((code, timed_out, cancelled)) if timed_out || cancelled => {
                return DirectInputOutcome::Fatal { error: code.to_string(), timed_out, cancelled };
            }
            Err(_) => {}
        }
    }

    let click_argv = linux_xdotool_click_args(
        abs_x.round() as i64,
        abs_y.round() as i64,
        args.button,
        args.clicks,
    );
    let click_res = run_linux_desktop_cmd_output(&ctx, &xdotool, &click_argv, None, deadline, cancel_rx).await;
    classify_linux_mutating_cmd_result(click_res, dispatched_any)
}

#[cfg(any(target_os = "linux", test))]
pub(super) async fn execute_linux_press_key_with<R>(
    xdotool: &Path,
    keysyms: &[String],
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
    runner: &mut R,
) -> DirectInputOutcome
where
    R: LinuxKeyboardCommandRunner + Send,
{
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
    let argv = linux_xdotool_key_combo_args(keysyms);
    let res = runner.run_cmd(xdotool.to_path_buf(), argv, cancel_rx).await;
    if matches!(res, Ok((true, _))) {
        return DirectInputOutcome::Completed;
    }
    if is_linux_definitely_not_spawned(&res) {
        return classify_linux_mutating_cmd_result(res, false);
    }
    // Process was spawned and failed/cancelled/timed out: always send bounded keyup
    // cleanup for BOTH single-key and multi-key combos, and report partial delivery.
    let up_argv = linux_xdotool_keyup_args(keysyms);
    let (_uncancel_tx, mut uncancel_rx) = watch::channel(0u64);
    let _ = runner
        .run_cleanup_cmd(xdotool.to_path_buf(), up_argv, &mut uncancel_rx)
        .await;
    classify_linux_mutating_cmd_result(res, true)
}

#[cfg(any(target_os = "linux", test))]
pub(super) async fn execute_linux_hold_key_with<R>(
    xdotool: &Path,
    keysyms: &[String],
    hold_ms: u64,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
    runner: &mut R,
) -> DirectInputOutcome
where
    R: LinuxKeyboardCommandRunner + Send,
{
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
    let down_argv = linux_xdotool_keydown_args(keysyms);
    let up_argv = linux_xdotool_keyup_args(keysyms);
    let (_uncancel_tx, mut uncancel_rx) = watch::channel(0u64);
    let down_res = runner.run_cmd(xdotool.to_path_buf(), down_argv, cancel_rx).await;
    if !matches!(down_res, Ok((true, _))) {
        if !is_linux_definitely_not_spawned(&down_res) {
            let _ = runner
                .run_cleanup_cmd(xdotool.to_path_buf(), up_argv, &mut uncancel_rx)
                .await;
            return classify_linux_mutating_cmd_result(down_res, true);
        }
        return classify_linux_mutating_cmd_result(down_res, false);
    }

    let hold_until = Instant::now() + Duration::from_millis(hold_ms.clamp(10, 10_000));
    let mut interrupted: Option<(bool, bool)> = None;
    loop {
        if cancel_rx.has_changed().unwrap_or(false) {
            interrupted = Some((false, true));
            break;
        }
        if remaining_until(deadline).is_zero() {
            interrupted = Some((true, false));
            break;
        }
        let now = Instant::now();
        if now >= hold_until {
            break;
        }
        let step = hold_until
            .saturating_duration_since(now)
            .min(remaining_until(deadline))
            .min(Duration::from_millis(25));
        tokio::select! {
            _ = wait_cancel_changed(cancel_rx) => {
                interrupted = Some((false, true));
                break;
            }
            _ = tokio::time::sleep(step) => {}
        }
    }

    let up_res = runner.run_cleanup_cmd(xdotool.to_path_buf(), up_argv, &mut uncancel_rx).await;
    if let Some((timed_out, cancelled)) = interrupted {
        return DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out,
            cancelled,
        };
    }
    match up_res {
        Ok((true, _)) => DirectInputOutcome::Completed,
        Ok((false, _)) => DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: false,
        },
        Err((_code, timed_out, cancelled)) => DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out,
            cancelled,
        },
    }
}

#[cfg(any(target_os = "linux", test))]
pub(super) async fn execute_linux_drag_with<R>(
    xdotool: &Path,
    sx: i64,
    sy: i64,
    ex: i64,
    ey: i64,
    button: CoordinateClickButton,
    duration_ms: u64,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
    runner: &mut R,
) -> DirectInputOutcome
where
    R: LinuxKeyboardCommandRunner + Send,
{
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
    if duration_ms == 0 {
        let argv = linux_xdotool_drag_args(sx, sy, ex, ey, button);
        let up_argv = linux_xdotool_mouse_button_state_args(None, button, false);
        let (_uncancel_tx, mut uncancel_rx) = watch::channel(0u64);
        let res = runner.run_cmd(xdotool.to_path_buf(), argv, cancel_rx).await;
        if matches!(res, Ok((true, _))) {
            return DirectInputOutcome::Completed;
        }
        if is_linux_definitely_not_spawned(&res) {
            return classify_linux_mutating_cmd_result(res, false);
        }
        let _ = runner
            .run_cleanup_cmd(xdotool.to_path_buf(), up_argv, &mut uncancel_rx)
            .await;
        return classify_linux_mutating_cmd_result(res, true);
    }

    let down_argv = linux_xdotool_mouse_button_state_args(Some((sx, sy)), button, true);
    let up_argv = linux_xdotool_mouse_button_state_args(None, button, false);
    let (_uncancel_tx, mut uncancel_rx) = watch::channel(0u64);
    let down_res = runner.run_cmd(xdotool.to_path_buf(), down_argv, cancel_rx).await;
    if !matches!(down_res, Ok((true, _))) {
        if !is_linux_definitely_not_spawned(&down_res) {
            let _ = runner
                .run_cleanup_cmd(xdotool.to_path_buf(), up_argv, &mut uncancel_rx)
                .await;
            return classify_linux_mutating_cmd_result(down_res, true);
        }
        return classify_linux_mutating_cmd_result(down_res, false);
    }

    let steps = (duration_ms / 16).clamp(2, 24) as usize;
    let step_delay_ms = (duration_ms / (steps as u64)).max(1);
    let mut step_err: Option<(bool, bool)> = None;
    for (mx, my) in build_linux_smooth_mousemove_steps(sx as f64, sy as f64, ex as f64, ey as f64, steps) {
        if cancel_rx.has_changed().unwrap_or(false) {
            step_err = Some((false, true));
            break;
        }
        if remaining_until(deadline).is_zero() {
            step_err = Some((true, false));
            break;
        }
        let mv_argv = linux_xdotool_move_args(mx, my);
        match runner.run_cmd(xdotool.to_path_buf(), mv_argv, cancel_rx).await {
            Ok((true, _)) => {}
            Ok((false, _)) => {
                step_err = Some((false, false));
                break;
            }
            Err((_code, timed_out, cancelled)) => {
                step_err = Some((timed_out, cancelled));
                break;
            }
        }
        let sleep_dur = Duration::from_millis(step_delay_ms).min(remaining_until(deadline));
        if !sleep_dur.is_zero() {
            tokio::select! {
                _ = wait_cancel_changed(cancel_rx) => {
                    step_err = Some((false, true));
                    break;
                }
                _ = tokio::time::sleep(sleep_dur) => {}
            }
        }
    }

    let up_res = runner.run_cleanup_cmd(xdotool.to_path_buf(), up_argv, &mut uncancel_rx).await;
    if let Some((timed_out, cancelled)) = step_err {
        return DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out,
            cancelled,
        };
    }
    match up_res {
        Ok((true, _)) => DirectInputOutcome::Completed,
        Ok((false, _)) => DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: false,
        },
        Err((_code, timed_out, cancelled)) => DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out,
            cancelled,
        },
    }
}

#[cfg(all(target_os = "linux", not(test)))]
pub(super) async fn run_direct_linux_extra_input(
    tool: &str,
    args: &Map<String, Value>,
    coords_are_screen: bool,
    bound_user: Option<&str>,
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
    let op = match parse_linux_fast_extra_input_or_outcome(tool, args, coords_are_screen) {
        Ok(op) => op,
        Err(outcome) => return outcome,
    };
    let ctx = match resolve_linux_desktop_context(true, false, bound_user).await {
        Ok(c) => c,
        Err(e) => return DirectInputOutcome::Fallback(e.to_string()),
    };
    if resolve_linux_desktop_protocol(&ctx.env) != LinuxDesktopProtocol::X11 {
        return DirectInputOutcome::Fallback("linux_x11_display_required".to_string());
    }
    let path_var = ctx.env.get("PATH").map(|s| s.as_str());
    let Some(xdotool) = find_in_path_env(path_var, "xdotool") else {
        return DirectInputOutcome::Fallback("linux_xdotool_unavailable".to_string());
    };

    match op {
        FastExtraInputOp::PressKey { app, keys } => {
            let keysyms = match linux_resolve_keysym_combo(&keys) {
                Ok(s) => s,
                Err(code) => return DirectInputOutcome::Fallback(code.to_string()),
            };
            if let Some(app_name) = app.as_deref() {
                let wid = match find_linux_x11_window_id(&ctx, &xdotool, app_name, deadline, cancel_rx).await {
                    Ok(w) => w,
                    Err(o) => return o,
                };
                let act_argv = vec!["windowactivate".to_string(), "--sync".to_string(), wid];
                match run_linux_desktop_cmd_output(&ctx, &xdotool, &act_argv, None, deadline, cancel_rx).await {
                    Ok((true, _)) => {}
                    Ok((false, _)) => {
                        return classify_linux_x11_precheck_error("linux_window_activate_failed");
                    }
                    Err((code, timed_out, cancelled)) => {
                        return if timed_out || cancelled {
                            DirectInputOutcome::Fatal { error: code.to_string(), timed_out, cancelled }
                        } else {
                            DirectInputOutcome::Fallback(code.to_string())
                        };
                    }
                }
            }
            let mut runner = LiveLinuxKeyboardRunner {
                ctx: &ctx,
                utf8_override: None,
                deadline,
            };
            execute_linux_press_key_with(&xdotool, &keysyms, deadline, cancel_rx, &mut runner).await
        }
        FastExtraInputOp::HoldKey { app, keys, mode } => {
            let keysyms = match linux_resolve_keysym_combo(&keys) {
                Ok(s) => s,
                Err(code) => return DirectInputOutcome::Fallback(code.to_string()),
            };
            if let Some(app_name) = app.as_deref() {
                if !matches!(mode, FastKeyHoldMode::Up) {
                    let wid = match find_linux_x11_window_id(&ctx, &xdotool, app_name, deadline, cancel_rx).await {
                        Ok(w) => w,
                        Err(o) => return o,
                    };
                    let act_argv = vec!["windowactivate".to_string(), "--sync".to_string(), wid];
                    match run_linux_desktop_cmd_output(&ctx, &xdotool, &act_argv, None, deadline, cancel_rx).await {
                        Ok((true, _)) => {}
                        Ok((false, _)) => {
                            return classify_linux_x11_precheck_error("linux_window_activate_failed");
                        }
                        Err((code, timed_out, cancelled)) => {
                            return if timed_out || cancelled {
                                DirectInputOutcome::Fatal { error: code.to_string(), timed_out, cancelled }
                            } else {
                                DirectInputOutcome::Fallback(code.to_string())
                            };
                        }
                    }
                }
            }
            match mode {
                FastKeyHoldMode::DurationMs(ms) => {
                    let mut runner = LiveLinuxKeyboardRunner {
                        ctx: &ctx,
                        utf8_override: None,
                        deadline,
                    };
                    execute_linux_hold_key_with(&xdotool, &keysyms, ms, deadline, cancel_rx, &mut runner).await
                }
                FastKeyHoldMode::Down => {
                    let argv = linux_xdotool_keydown_args(&keysyms);
                    let res = run_linux_desktop_cmd_output(&ctx, &xdotool, &argv, None, deadline, cancel_rx).await;
                    classify_linux_mutating_cmd_result(res, false)
                }
                FastKeyHoldMode::Up => {
                    let argv = linux_xdotool_keyup_args(&keysyms);
                    let res = run_linux_desktop_cmd_output(&ctx, &xdotool, &argv, None, deadline, cancel_rx).await;
                    classify_linux_mutating_cmd_result(res, false)
                }
            }
        }
        FastExtraInputOp::Move {
            app,
            x,
            y,
            coords_are_screen,
            smooth,
        } => {
            let (abs_x, abs_y) = if let Some(app_name) = app.as_deref() {
                match resolve_and_verify_linux_x11_point(
                    &ctx, &xdotool, app_name, x, y, coords_are_screen, false, deadline, cancel_rx,
                )
                .await
                {
                    Ok((_w, _b, ax, ay)) => (ax, ay),
                    Err(o) => return o,
                }
            } else {
                (x, y)
            };
            let mut dispatched_any = false;
            if smooth {
                let loc_argv = vec!["getmouselocation".to_string(), "--shell".to_string()];
                if let Ok((true, loc_out)) =
                    run_linux_desktop_cmd_output(&ctx, &xdotool, &loc_argv, None, deadline, cancel_rx).await
                {
                    if let Some((cur_x, cur_y)) = parse_xdotool_mouselocation_shell(&loc_out) {
                        for (sx, sy) in build_linux_smooth_mousemove_steps(cur_x, cur_y, abs_x, abs_y, 8) {
                            if cancel_rx.has_changed().unwrap_or(false) {
                                return DirectInputOutcome::Fatal {
                                    error: if dispatched_any {
                                        DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string()
                                    } else {
                                        "authority_revoked".to_string()
                                    },
                                    timed_out: false,
                                    cancelled: true,
                                };
                            }
                            if remaining_until(deadline).is_zero() {
                                return DirectInputOutcome::Fatal {
                                    error: if dispatched_any {
                                        DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string()
                                    } else {
                                        "deadline_exceeded".to_string()
                                    },
                                    timed_out: true,
                                    cancelled: false,
                                };
                            }
                            let mv_argv = linux_xdotool_move_args(sx, sy);
                            let mv_res = run_linux_desktop_cmd_output(&ctx, &xdotool, &mv_argv, None, deadline, cancel_rx).await;
                            match classify_linux_mutating_cmd_result(mv_res, dispatched_any) {
                                DirectInputOutcome::Completed => {
                                    dispatched_any = true;
                                }
                                other => return other,
                            }
                            tokio::select! {
                                _ = wait_cancel_changed(cancel_rx) => {
                                    return DirectInputOutcome::Fatal {
                                        error: if dispatched_any {
                                            DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string()
                                        } else {
                                            "authority_revoked".to_string()
                                        },
                                        timed_out: false,
                                        cancelled: true,
                                    };
                                }
                                _ = tokio::time::sleep(Duration::from_millis(12)) => {}
                            }
                        }
                    }
                }
            }
            let mv_argv = linux_xdotool_move_args(abs_x.round() as i64, abs_y.round() as i64);
            let res = run_linux_desktop_cmd_output(&ctx, &xdotool, &mv_argv, None, deadline, cancel_rx).await;
            classify_linux_mutating_cmd_result(res, dispatched_any)
        }
        FastExtraInputOp::MouseButton {
            app,
            pos,
            coords_are_screen,
            button,
            is_down,
        } => {
            let abs_pos = match (app.as_deref(), pos) {
                (Some(app_name), Some((x, y))) => {
                    match resolve_and_verify_linux_x11_point(
                        &ctx, &xdotool, app_name, x, y, coords_are_screen, is_down, deadline, cancel_rx,
                    )
                    .await
                    {
                        Ok((_w, _b, ax, ay)) => Some((ax.round() as i64, ay.round() as i64)),
                        Err(o) => return o,
                    }
                }
                (Some(app_name), None) => {
                    if is_down {
                        if let Err(o) = resolve_and_verify_linux_x11_cursor_on_app(
                            &ctx, &xdotool, app_name, deadline, cancel_rx,
                        )
                        .await
                        {
                            return o;
                        }
                    }
                    None
                }
                (None, Some((x, y))) => Some((x.round() as i64, y.round() as i64)),
                (None, None) => None,
            };
            let argv = linux_xdotool_mouse_button_state_args(abs_pos, button, is_down);
            let res = run_linux_desktop_cmd_output(&ctx, &xdotool, &argv, None, deadline, cancel_rx).await;
            classify_linux_mutating_cmd_result(res, false)
        }
        FastExtraInputOp::Scroll {
            app,
            pos,
            coords_are_screen,
            delta_x,
            delta_y,
        } => {
            if delta_x == 0 && delta_y == 0 {
                return DirectInputOutcome::Completed;
            }
            let abs_pos = match (app.as_deref(), pos) {
                (Some(app_name), Some((x, y))) => {
                    match resolve_and_verify_linux_x11_point(
                        &ctx, &xdotool, app_name, x, y, coords_are_screen, true, deadline, cancel_rx,
                    )
                    .await
                    {
                        Ok((_w, _b, ax, ay)) => Some((ax.round() as i64, ay.round() as i64)),
                        Err(o) => return o,
                    }
                }
                (Some(app_name), None) => {
                    if let Err(o) = resolve_and_verify_linux_x11_cursor_on_app(
                        &ctx, &xdotool, app_name, deadline, cancel_rx,
                    )
                    .await
                    {
                        return o;
                    }
                    None
                }
                (None, Some((x, y))) => Some((x.round() as i64, y.round() as i64)),
                (None, None) => None,
            };
            let argv = linux_xdotool_scroll_args(abs_pos, delta_x, delta_y);
            let res = run_linux_desktop_cmd_output(&ctx, &xdotool, &argv, None, deadline, cancel_rx).await;
            classify_linux_mutating_cmd_result(res, false)
        }
        FastExtraInputOp::Drag {
            app,
            from_x,
            from_y,
            to_x,
            to_y,
            coords_are_screen,
            button,
            duration_ms,
        } => {
            let (sx, sy, ex, ey) = if let Some(app_name) = app.as_deref() {
                let (_w, bounds, ax, ay) = match resolve_and_verify_linux_x11_point(
                    &ctx, &xdotool, app_name, from_x, from_y, coords_are_screen, true, deadline, cancel_rx,
                )
                .await
                {
                    Ok(v) => v,
                    Err(o) => return o,
                };
                let (bx, by) = if coords_are_screen {
                    (to_x, to_y)
                } else {
                    match resolve_target_window_screen_point(&[bounds], "", to_x, to_y, Some(0)) {
                        Ok(pt) => pt,
                        Err(e) => return classify_linux_x11_precheck_error(e),
                    }
                };
                (ax, ay, bx, by)
            } else {
                (from_x, from_y, to_x, to_y)
            };
            let mut runner = LiveLinuxKeyboardRunner {
                ctx: &ctx,
                utf8_override: None,
                deadline,
            };
            execute_linux_drag_with(
                &xdotool,
                sx.round() as i64,
                sy.round() as i64,
                ex.round() as i64,
                ey.round() as i64,
                button,
                duration_ms,
                deadline,
                cancel_rx,
                &mut runner,
            )
            .await
        }
    }
}

#[cfg(test)]
pub(super) type DirectKeyboardTestFn = Arc<dyn Fn(&str) -> DirectInputOutcome + Send + Sync>;

#[cfg(test)]
pub(super) type DirectClickTestFn = Arc<dyn Fn(&CoordinateClickArgs) -> DirectInputOutcome + Send + Sync>;

#[cfg(test)]
pub(super) type DirectExtraInputTestFn = Arc<dyn Fn(&str, &Map<String, Value>, bool) -> DirectInputOutcome + Send + Sync>;

#[cfg(test)]
pub(super) type OcuCallTestFn = Arc<dyn Fn(&str, &Value) -> Result<Value, String> + Send + Sync>;

#[cfg(test)]
pub(super) static TEST_DIRECT_KEYBOARD_HOOK: OnceLock<std::sync::Mutex<Option<DirectKeyboardTestFn>>> =
    OnceLock::new();

#[cfg(test)]
pub(super) static TEST_DIRECT_CLICK_HOOK: OnceLock<std::sync::Mutex<Option<DirectClickTestFn>>> =
    OnceLock::new();

#[cfg(test)]
pub(super) static TEST_DIRECT_CLICK_IS_MACOS_OVERRIDE: OnceLock<std::sync::Mutex<Option<bool>>> =
    OnceLock::new();

#[cfg(test)]
pub(super) static TEST_DIRECT_EXTRA_INPUT_HOOK: OnceLock<std::sync::Mutex<Option<DirectExtraInputTestFn>>> =
    OnceLock::new();

#[cfg(test)]
pub(super) static TEST_OCU_CALL_HOOK: OnceLock<std::sync::Mutex<Option<OcuCallTestFn>>> = OnceLock::new();

#[cfg(test)]
pub(super) fn direct_keyboard_test_hook_slot() -> &'static std::sync::Mutex<Option<DirectKeyboardTestFn>> {
    TEST_DIRECT_KEYBOARD_HOOK.get_or_init(|| std::sync::Mutex::new(None))
}

#[cfg(test)]
pub(super) fn direct_click_test_hook_slot() -> &'static std::sync::Mutex<Option<DirectClickTestFn>> {
    TEST_DIRECT_CLICK_HOOK.get_or_init(|| std::sync::Mutex::new(None))
}

#[cfg(test)]
pub(super) fn direct_extra_input_test_hook_slot() -> &'static std::sync::Mutex<Option<DirectExtraInputTestFn>> {
    TEST_DIRECT_EXTRA_INPUT_HOOK.get_or_init(|| std::sync::Mutex::new(None))
}

