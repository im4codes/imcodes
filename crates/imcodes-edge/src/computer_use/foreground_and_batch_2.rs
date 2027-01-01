use super::*;

pub(super) async fn run_ocu_action_batch_with_user(
    mut backend: ActionBatchBackend<'_>,
    args: &Map<String, Value>,
    bound_user: Option<&str>,
    win_fast: Option<WinFastInputSlot<'_>>,
    native_ctx: Option<(&ComputerUseManager, &str)>,
    ui_tree_blocklist: &[String],
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<(ComputerUseResultPayload, bool), String> {
    let initial_cancel_ver = *cancel_rx.borrow();
    let Some(steps) = args.get("steps").and_then(|v| v.as_array()) else {
        return Ok((ComputerUseResultPayload::failure("invalid_steps", false), false));
    };
    let explicit_stop_on_window_change = args.get("stopOnWindowChange").and_then(|v| v.as_bool());
    let expected_app = optional_nonempty_str(args, "expectedApp");
    let expected_window_title = optional_nonempty_str(args, "expectedWindowTitle");
    let stop_on_window_change = explicit_stop_on_window_change.unwrap_or(backend.is_kvm());
    let explicit_target_app = optional_nonempty_str(args, "app");
    let batch_app = explicit_target_app.or(expected_app);
    let return_state_after = match parse_return_state_after(args, "app_state") {
        Ok(mode) => mode,
        Err(code) => return Ok((ComputerUseResultPayload::failure(code, false), false)),
    };
    let retry_delay_range = resolve_batch_retry_delay_range(args.get("retryDelayMs"));

    let need_guard = if backend.is_kvm() {
        explicit_stop_on_window_change == Some(true)
            || expected_app.is_some()
            || expected_window_title.is_some()
    } else {
        stop_on_window_change || expected_app.is_some() || expected_window_title.is_some()
    };
    let need_window_title = stop_on_window_change || expected_window_title.is_some();

    let mut baseline: Option<ForegroundContext> = None;
    let mut latest_ctx = ForegroundContext::default();
    let total_steps = steps.len();
    let mut retried_steps: Vec<Value> = Vec::new();
    let mut total_attempts: usize = 0;
    let mut completed_steps: usize = 0;
    let mut stopped_early = false;
    let mut stop_reason: Option<String> = None;
    let mut failed_step_index: Option<usize> = None;
    let mut timed_out = false;
    let mut client_broken = false;
    let mut cancelled = false;

    for (idx, step_val) in steps.iter().enumerate() {
        if cancel_rx.has_changed().unwrap_or(false) {
            cancelled = true;
            stopped_early = true;
            stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
            failed_step_index = Some(idx);
            break;
        }
        if backend.is_kvm_authority_lost() {
            client_broken = true;
            stopped_early = true;
            stop_reason = Some(format!(
                "step_failed:{idx}:{}",
                crate::kvm::KVM_ERROR_KVM_UNAVAILABLE
            ));
            failed_step_index = Some(idx);
            break;
        }
        if remaining_until(deadline).is_zero() {
            stopped_early = true;
            timed_out = true;
            stop_reason = Some("deadline_exceeded".to_string());
            failed_step_index = Some(idx);
            break;
        }
        let Some(step) = step_val.as_object() else {
            stopped_early = true;
            stop_reason = Some(format!("step_failed:{idx}:invalid_step"));
            failed_step_index = Some(idx);
            break;
        };
        let step_tool = step.get("tool").and_then(|v| v.as_str()).unwrap_or("");
        if !is_action_batch_step_tool(step_tool) {
            stopped_early = true;
            stop_reason = Some(format!("step_failed:{idx}:invalid_step_tool"));
            failed_step_index = Some(idx);
            break;
        }
        let prev_step_tool = idx
            .checked_sub(1)
            .and_then(|prev_idx| steps.get(prev_idx))
            .and_then(|v| v.as_object())
            .and_then(|s| s.get("tool"))
            .and_then(|v| v.as_str());
        let step_delay_ms = sample_step_delay_ms(resolve_batch_step_delay_range(
            idx,
            step_tool,
            prev_step_tool,
            step.get("delayBeforeMs"),
            args.get("stepDelayMs"),
        ));
        if step_delay_ms > 0 {
            match sleep_for_action_batch_backend(
                Duration::from_millis(step_delay_ms),
                deadline,
                cancel_rx,
                &backend,
            )
            .await
            {
                Ok(()) => {}
                Err(ActionBatchWaitAbort::Deadline) => {
                    stopped_early = true;
                    timed_out = true;
                    stop_reason = Some("deadline_exceeded".to_string());
                    failed_step_index = Some(idx);
                    break;
                }
                Err(ActionBatchWaitAbort::Cancelled) => {
                    cancelled = true;
                    stopped_early = true;
                    stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                    failed_step_index = Some(idx);
                    break;
                }
                Err(ActionBatchWaitAbort::BackendLost(code)) => {
                    client_broken = true;
                    stopped_early = true;
                    stop_reason = Some(format!("step_failed:{idx}:{code}"));
                    failed_step_index = Some(idx);
                    break;
                }
            }
        }
        let empty_map = Map::new();
        let raw_step_args = step
            .get("arguments")
            .and_then(|v| v.as_object())
            .unwrap_or(&empty_map);
        let step_target_app = optional_nonempty_str(raw_step_args, "app").or(explicit_target_app);

        if need_guard {
            if let Err((reason, to, canc, broken)) = probe_and_guard_action_batch_backend(
                &mut backend,
                idx,
                need_window_title,
                stop_on_window_change,
                expected_app,
                step_target_app,
                expected_window_title,
                native_ctx,
                win_fast,
                ui_tree_blocklist,
                &mut baseline,
                &mut latest_ctx,
                deadline,
                cancel_rx,
            )
            .await
            {
                cancelled |= canc;
                client_broken |= broken;
                timed_out |= to;
                stopped_early = true;
                stop_reason = Some(reason);
                failed_step_index = Some(idx);
                break;
            }
        }

        if step_tool == "sleep" {
            total_attempts += 1;
            let ms = match validate_sleep_ms(step, raw_step_args) {
                Ok(ms) => ms,
                Err(e) => {
                    stopped_early = true;
                    stop_reason = Some(format!("step_failed:{idx}:{e}"));
                    failed_step_index = Some(idx);
                    break;
                }
            };
            match sleep_for_action_batch_backend(
                Duration::from_millis(ms),
                deadline,
                cancel_rx,
                &backend,
            )
            .await
            {
                Ok(()) => {}
                Err(ActionBatchWaitAbort::Deadline) => {
                    stopped_early = true;
                    timed_out = true;
                    stop_reason = Some("deadline_exceeded".to_string());
                    failed_step_index = Some(idx);
                    break;
                }
                Err(ActionBatchWaitAbort::Cancelled) => {
                    cancelled = true;
                    stopped_early = true;
                    stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                    failed_step_index = Some(idx);
                    break;
                }
                Err(ActionBatchWaitAbort::BackendLost(code)) => {
                    client_broken = true;
                    stopped_early = true;
                    stop_reason = Some(format!("step_failed:{idx}:{code}"));
                    failed_step_index = Some(idx);
                    break;
                }
            }
            completed_steps += 1;
            continue;
        }

        let mut step_args = raw_step_args.clone();
        if !step_args.contains_key("app") {
            if let Some(app_name) = latest_ctx.app.as_deref().or(batch_app) {
                step_args.insert("app".to_string(), json!(app_name));
            }
        }
        let explicit_retries =
            resolve_batch_explicit_retries(step.get("retries"), args.get("stepRetries"));
        let min_margin_ms = min_retry_step_margin_ms(step_tool, &step_args);
        let mut step_attempts: usize = 0;
        let mut step_succeeded = false;
        loop {
            step_attempts += 1;
            total_attempts += 1;
            if step_tool == "drag" {
                if let Some(dur) = step_args.get("duration_ms") {
                    if !backend.is_kvm() && !cfg!(windows) {
                        stopped_early = true;
                        stop_reason = Some(format!("step_failed:{idx}:drag_duration_unsupported_platform"));
                        failed_step_index = Some(idx);
                        break;
                    }
                    let valid = dur.as_i64().is_some_and(|d| {
                        (COMPUTER_USE_DRAG_DURATION_MIN_MS..=COMPUTER_USE_DRAG_DURATION_MAX_MS).contains(&d)
                            && d + 2_000 <= remaining_until(deadline).as_millis() as i64
                    });
                    if !valid {
                        stopped_early = true;
                        stop_reason = Some(format!("step_failed:{idx}:invalid_drag_duration_ms"));
                        failed_step_index = Some(idx);
                        break;
                    }
                }
            }
            let step_err: Option<(String, Option<&'static str>, bool, bool, bool, bool)> = match &mut backend {
                // Err((detail, error_code, needs_app_state_refresh, timed_out, cancelled, mark_client_broken_on_give_up))
                ActionBatchBackend::Desktop(client) => {
                    let mut kb_cancel = cancel_rx.clone();
                    let mut batch_effective_step_args = step_args.clone();
                    let mut batch_coords_are_screen = false;
                    let mut elem_action_fatal: Option<(String, bool, bool)> = None;
                    let mut elem_action_done = false;
                    if matches!(
                        step_tool,
                        "click" | "set_value" | "perform_secondary_action" | "scroll"
                    ) && matches!(step_args.get("element_index"), Some(v) if !v.is_null())
                    {
                        if let Some((mgr, ok_key)) = native_ctx {
                            match mgr
                                .try_fast_element_index_action(
                                    ok_key,
                                    step_tool,
                                    &step_args,
                                    win_fast,
                                    deadline,
                                    &mut kb_cancel,
                                )
                                .await
                            {
                                Some(Ok(FastElementActionResult::Completed)) => {
                                    elem_action_done = true;
                                }
                                Some(Ok(FastElementActionResult::RewriteScroll { x, y })) => {
                                    batch_effective_step_args.remove("element_index");
                                    batch_effective_step_args.insert("x".to_string(), json!(x));
                                    batch_effective_step_args.insert("y".to_string(), json!(y));
                                    batch_coords_are_screen = true;
                                }
                                Some(Err((err, to))) => {
                                    elem_action_fatal =
                                        Some((err.clone(), to, err == "authority_revoked"));
                                }
                                None => {}
                            }
                        }
                    }
                    if let Some((error, timed_out, is_canc)) = elem_action_fatal {
                        let code = if is_canc {
                            Some("authority_revoked")
                        } else if timed_out {
                            Some("deadline_exceeded")
                        } else {
                            None
                        };
                        Some((error, code, false, timed_out, is_canc, is_canc))
                    } else if elem_action_done {
                        None
                    } else {
                        #[cfg(all(target_os = "macos", not(test)))]
                        let macos_batch_bin = native_ctx
                            .and_then(|(mgr, _)| mgr.resolve_macos_native_ocu_binary_for_manager());
                        #[cfg(all(target_os = "macos", not(test)))]
                        let macos_batch_slot: MacosAideskCuSlot<'_> = native_ctx
                            .map(|(mgr, _)| (&mgr.aidesk_cu_client, macos_batch_bin.as_deref()));
                        #[cfg(not(all(target_os = "macos", not(test))))]
                        let macos_batch_slot: MacosAideskCuSlot<'_> = None;
                        let step_has_elem_idx =
                            matches!(batch_effective_step_args.get("element_index"), Some(v) if !v.is_null());
                        let invalid_screen_err = if !step_has_elem_idx
                            && matches!(
                                step_tool,
                                "click"
                                    | "right_click"
                                    | "double_click"
                                    | "triple_click"
                                    | "middle_click"
                                    | "move"
                                    | "mouse_down"
                                    | "mouse_up"
                                    | "scroll"
                                    | "drag"
                            )
                        {
                            if batch_coords_are_screen {
                                None
                            } else {
                                match parse_screen_coords_flag(&batch_effective_step_args) {
                                    Some(flag) => {
                                        batch_coords_are_screen = flag;
                                        None
                                    }
                                    None => Some(DirectInputOutcome::Fatal {
                                        error: "invalid_screen_flag".to_string(),
                                        timed_out: false,
                                        cancelled: false,
                                    }),
                                }
                            }
                        } else {
                            None
                        };
                        let direct_outcome: Option<DirectInputOutcome> =
                            if let Some(err_outcome) = invalid_screen_err {
                                Some(err_outcome)
                            } else if matches!(step_tool, "type_text" | "type") {
                                Some(
                                    try_direct_keyboard_type_text(
                                        step_tool,
                                        &batch_effective_step_args,
                                        bound_user,
                                        win_fast,
                                        macos_batch_slot,
                                        deadline,
                                        &mut kb_cancel,
                                    )
                                    .await,
                                )
                            } else if !step_has_elem_idx
                                && matches!(
                                    step_tool,
                                    "click"
                                        | "right_click"
                                        | "double_click"
                                        | "triple_click"
                                        | "middle_click"
                                )
                            {
                                Some(
                                    try_direct_coordinate_click(
                                        step_tool,
                                        &batch_effective_step_args,
                                        bound_user,
                                        win_fast,
                                        macos_batch_slot,
                                        deadline,
                                        &mut kb_cancel,
                                    )
                                    .await,
                                )
                            } else if !step_has_elem_idx
                                && matches!(
                                    step_tool,
                                    "press_key"
                                        | "key"
                                        | "hold_key"
                                        | "move"
                                        | "mouse_down"
                                        | "mouse_up"
                                        | "scroll"
                                        | "drag"
                                )
                            {
                                Some(
                                    try_direct_extra_input(
                                        step_tool,
                                        &batch_effective_step_args,
                                        batch_coords_are_screen,
                                        bound_user,
                                        win_fast,
                                        macos_batch_slot,
                                        deadline,
                                        &mut kb_cancel,
                                    )
                                    .await,
                                )
                            } else {
                                None
                            };
                        match direct_outcome {
                            Some(DirectInputOutcome::Completed) => None,
                            Some(DirectInputOutcome::Fatal { error, timed_out, cancelled }) => {
                                let code = if error == DIRECT_INPUT_PARTIAL_DELIVERY_ERROR {
                                    Some(DIRECT_INPUT_PARTIAL_DELIVERY_ERROR)
                                } else if cancelled {
                                    Some("authority_revoked")
                                } else if timed_out {
                                    Some("deadline_exceeded")
                                } else {
                                    None
                                };
                                Some((error, code, false, timed_out, cancelled, cancelled))
                            }
                            _ => {
                                let helper_tool = helper_tool_name(step_tool);
                                let forwarded = forwarded_ocu_args(step_tool, &batch_effective_step_args);
                                let step_call_res: Result<Value, String> = tokio::select! {
                                    res = client.request(
                                        "tools/call",
                                        json!({ "name": helper_tool, "arguments": forwarded }),
                                        deadline,
                                    ) => res,
                                    _ = wait_cancel_changed(cancel_rx) => Err("authority_revoked".to_string()),
                                };
                                match step_call_res {
                                    Err(err) if err == "authority_revoked" => {
                                        Some(("authority_revoked".to_string(), Some("authority_revoked"), false, false, true, true))
                                    }
                                    Err(err) => {
                                        // Preserve completedSteps so callers know 0..idx succeeded before transport/step error.
                                        let broken = !err.starts_with("window_changed")
                                            && !err.starts_with("unexpected_")
                                            && !err.starts_with("foreground_");
                                        let to = err.contains("timeout") || remaining_until(deadline).is_zero();
                                        Some((err, None, false, to, false, broken))
                                    }
                                    Ok(step_res) => {
                                        if step_res.get("isError").and_then(|v| v.as_bool()) == Some(true) {
                                            let err_detail = extract_mcp_text(&step_res);
                                            let detail = if err_detail.trim().is_empty() {
                                                "step_failed".to_string()
                                            } else {
                                                err_detail.trim().chars().take(160).collect::<String>()
                                            };
                                            let needs_refresh = is_action_tool(step_tool)
                                                && optional_nonempty_str(&batch_effective_step_args, "app").is_some()
                                                && is_no_app_state_error(&step_res);
                                            let code = if needs_refresh { Some("no_app_state") } else { None };
                                            Some((detail, code, needs_refresh, false, false, false))
                                        } else {
                                            None
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                ActionBatchBackend::Kvm {
                    manager,
                    auth_rx,
                    expected_conn_gen,
                } => {
                    let step_payload = manager
                        .run_kvm_tool(
                            step_tool,
                            &step_args,
                            deadline,
                            cancel_rx.clone(),
                            auth_rx.clone(),
                            *expected_conn_gen,
                        )
                        .await;
                    if !step_payload.ok {
                        let err = step_payload.error.as_deref().unwrap_or("step_failed");
                        if err == "authority_revoked" || cancel_rx.has_changed().unwrap_or(false) {
                            Some(("authority_revoked".to_string(), Some("authority_revoked"), false, false, true, true))
                        } else {
                            let code = extract_leading_batch_error_code(err);
                            let broken = code == crate::kvm::KVM_ERROR_KVM_UNAVAILABLE
                                || code == crate::kvm::KVM_ERROR_AUTH_FAILED;
                            let to = step_payload.timed_out
                                || remaining_until(deadline).is_zero();
                            let detail: String = err.trim().chars().take(160).collect();
                            Some((detail, None, false, to, false, broken))
                        }
                    } else {
                        None
                    }
                }
            };

            let Some((err_detail, err_code, needs_app_state_refresh, err_to, err_canc, err_broken)) = step_err else {
                step_succeeded = true;
                completed_steps += 1;
                break;
            };
            if err_canc || cancel_rx.has_changed().unwrap_or(false) {
                cancelled = true;
                client_broken |= err_broken;
                stopped_early = true;
                stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                failed_step_index = Some(idx);
                break;
            }
            if backend.is_kvm_authority_lost() {
                client_broken = true;
                stopped_early = true;
                stop_reason = Some(format!(
                    "step_failed:{idx}:{}",
                    crate::kvm::KVM_ERROR_KVM_UNAVAILABLE
                ));
                failed_step_index = Some(idx);
                break;
            }
            let max_retries =
                resolve_batch_step_max_retries(step_tool, explicit_retries, &err_detail, err_code);
            if (step_attempts as u64) <= max_retries {
                let retry_delay_ms = sample_step_delay_ms(Some(retry_delay_range));
                let rem_before_retry = remaining_until(deadline);
                if rem_before_retry
                    > Duration::from_millis(retry_delay_ms.saturating_add(min_margin_ms))
                {
                    if retry_delay_ms > 0 {
                        match sleep_for_action_batch_backend(
                            Duration::from_millis(retry_delay_ms),
                            deadline,
                            cancel_rx,
                            &backend,
                        )
                        .await
                        {
                            Ok(()) => {}
                            Err(ActionBatchWaitAbort::Deadline) => {
                                stopped_early = true;
                                timed_out = true;
                                stop_reason = Some("deadline_exceeded".to_string());
                                failed_step_index = Some(idx);
                                break;
                            }
                            Err(ActionBatchWaitAbort::Cancelled) => {
                                cancelled = true;
                                stopped_early = true;
                                stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                                failed_step_index = Some(idx);
                                break;
                            }
                            Err(ActionBatchWaitAbort::BackendLost(code)) => {
                                client_broken = true;
                                stopped_early = true;
                                stop_reason = Some(format!("step_failed:{idx}:{code}"));
                                failed_step_index = Some(idx);
                                break;
                            }
                        }
                    }
                    if needs_app_state_refresh {
                        if let ActionBatchBackend::Desktop(client) = &mut backend {
                            if let Some(app_name) = optional_nonempty_str(&step_args, "app") {
                                let refresh_target = if let Some((mgr, _)) = native_ctx {
                                    match mgr
                                        .preflight_ui_tree_target(
                                            Some(app_name),
                                            ui_tree_blocklist,
                                            win_fast,
                                            deadline,
                                            cancel_rx,
                                        )
                                        .await
                                    {
                                        Ok(UiTreePreflightOutcome::Allowed { canonical_app }) => {
                                            Some(canonical_app.unwrap_or_else(|| app_name.to_string()))
                                        }
                                        Err((err, _)) if err == "authority_revoked" => {
                                            cancelled = true;
                                            client_broken = true;
                                            stopped_early = true;
                                            stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                                            failed_step_index = Some(idx);
                                            break;
                                        }
                                        // Blocked, unverified, or probe timeout: skip refresh cleanly.
                                        _ => None,
                                    }
                                } else if match_blocked_ui_tree_app(&[Some(app_name)], ui_tree_blocklist).is_none() {
                                    Some(app_name.to_string())
                                } else {
                                    None
                                };
                                if let Some(verified_app) = refresh_target {
                                    let refresh_res = tokio::select! {
                                        res = client.request(
                                            "tools/call",
                                            json!({
                                                "name": "get_app_state",
                                                "arguments": {
                                                    "app": verified_app,
                                                    "text_limit": 1_000,
                                                    "max_tree_nodes": 1_500,
                                                    "max_tree_depth": 80,
                                                }
                                            }),
                                            deadline,
                                        ) => res,
                                        _ = wait_cancel_changed(cancel_rx) => Err("authority_revoked".to_string()),
                                    };
                                    match refresh_res {
                                        Err(err) if err == "authority_revoked" => {
                                            cancelled = true;
                                            client_broken = true;
                                            stopped_early = true;
                                            stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                                            failed_step_index = Some(idx);
                                            break;
                                        }
                                        Err(err) => {
                                            client_broken = true;
                                            stopped_early = true;
                                            timed_out |= remaining_until(deadline).is_zero();
                                            stop_reason = Some(format!("step_failed:{idx}:{err}"));
                                            failed_step_index = Some(idx);
                                            break;
                                        }
                                        Ok(state_res) if state_res.get("isError").and_then(|v| v.as_bool()) == Some(true) => {
                                            let state_detail = extract_mcp_text(&state_res);
                                            let detail = if state_detail.trim().is_empty() {
                                                "get_app_state_failed".to_string()
                                            } else {
                                                state_detail.trim().chars().take(160).collect::<String>()
                                            };
                                            stopped_early = true;
                                            stop_reason = Some(format!("step_failed:{idx}:{detail}"));
                                            failed_step_index = Some(idx);
                                            break;
                                        }
                                        Ok(ref raw_state) => {
                                            if let Some((mgr, ok_key)) = native_ctx {
                                                mgr.mark_ocu_app_state_from_raw(
                                                    ok_key,
                                                    Some(app_name),
                                                    raw_state,
                                                )
                                                .await;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if need_guard {
                        if let Err((reason, to, canc, broken)) =
                            probe_and_guard_action_batch_backend(
                                &mut backend,
                                idx,
                                need_window_title,
                                stop_on_window_change,
                                expected_app,
                                step_target_app,
                                expected_window_title,
                                native_ctx,
                                win_fast,
                                ui_tree_blocklist,
                                &mut baseline,
                                &mut latest_ctx,
                                deadline,
                                cancel_rx,
                            )
                            .await
                        {
                            cancelled |= canc;
                            client_broken |= broken;
                            timed_out |= to;
                            stopped_early = true;
                            stop_reason = Some(reason);
                            failed_step_index = Some(idx);
                            break;
                        }
                    }
                    if cancel_rx.has_changed().unwrap_or(false) {
                        cancelled = true;
                        stopped_early = true;
                        stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                        failed_step_index = Some(idx);
                        break;
                    }
                    if backend.is_kvm_authority_lost() {
                        client_broken = true;
                        stopped_early = true;
                        stop_reason = Some(format!(
                            "step_failed:{idx}:{}",
                            crate::kvm::KVM_ERROR_KVM_UNAVAILABLE
                        ));
                        failed_step_index = Some(idx);
                        break;
                    }
                    if remaining_until(deadline) <= Duration::from_millis(min_margin_ms) {
                        stopped_early = true;
                        timed_out = true;
                        stop_reason = Some("deadline_exceeded".to_string());
                        failed_step_index = Some(idx);
                        break;
                    }
                    continue;
                }
            }
            client_broken |= err_broken;
            stopped_early = true;
            timed_out |= err_to;
            stop_reason = Some(format!("step_failed:{idx}:{err_detail}"));
            failed_step_index = Some(idx);
            break;
        }
        if step_attempts > 1 {
            retried_steps.push(json!({ "step": idx, "attempts": step_attempts }));
        }
        if !step_succeeded {
            break;
        }
    }

    let mut post_state_raw: Option<Value> = None;
    let mut extra_content: Vec<Value> = Vec::new();
    let mut state_truncated = false;
    if return_state_after != "none"
        && !cancelled
        && !client_broken
        && !timed_out
        && remaining_until(deadline) > Duration::from_millis(100)
    {
        match &mut backend {
            ActionBatchBackend::Desktop(client) => {
                if (!stopped_early || latest_ctx.app.is_none())
                    && remaining_until(deadline) > Duration::from_millis(150)
                {
                    match probe_foreground_context_with_fast(
                        client,
                        false,
                        false,
                        native_ctx,
                        win_fast,
                        ui_tree_blocklist,
                        deadline,
                        cancel_rx,
                    )
                    .await
                    {
                        Ok(post_ctx) if post_ctx.app.is_some() => {
                            latest_ctx.app = post_ctx.app;
                            if post_ctx.app_id.is_some() {
                                latest_ctx.app_id = post_ctx.app_id;
                            }
                            if post_ctx.window_title.is_some() {
                                latest_ctx.window_title = post_ctx.window_title;
                            }
                        }
                        Err((err, broken)) => {
                            client_broken |= broken;
                            if err == "authority_revoked" {
                                cancelled = true;
                                if !stopped_early {
                                    stop_reason = Some("authority_revoked".to_string());
                                }
                            }
                        }
                        _ => {}
                    }
                }
                let post_target_app = latest_ctx
                    .app
                    .clone()
                    .or_else(|| batch_app.map(str::to_string));
                let post_preflight = match match_blocked_ui_tree_app(
                    &[latest_ctx.app.as_deref(), latest_ctx.app_id.as_deref(), batch_app],
                    ui_tree_blocklist,
                ) {
                    Some(m) => Err(ui_tree_app_blocked_skip_note(&m)),
                    None => {
                        if let Some((mgr, _)) = native_ctx {
                            match mgr
                                .preflight_ui_tree_target(
                                    post_target_app.as_deref(),
                                    ui_tree_blocklist,
                                    win_fast,
                                    deadline,
                                    cancel_rx,
                                )
                                .await
                            {
                                Ok(UiTreePreflightOutcome::Allowed { canonical_app }) => {
                                    Ok(canonical_app)
                                }
                                Ok(UiTreePreflightOutcome::Blocked(m)) => {
                                    Err(ui_tree_app_blocked_skip_note(&m))
                                }
                                Ok(UiTreePreflightOutcome::Unverified(r)) => {
                                    Err(ui_tree_target_unverified_skip_note(&r))
                                }
                                Err((e, _)) if e == "authority_revoked" => {
                                    cancelled = true;
                                    client_broken = true;
                                    if !stopped_early {
                                        stop_reason = Some("authority_revoked".to_string());
                                    }
                                    Err(ui_tree_target_unverified_skip_note("authority_revoked"))
                                }
                                Err((e, to)) if to || e == "deadline_exceeded" => {
                                    Err(ui_tree_target_unverified_skip_note("deadline_exceeded"))
                                }
                                Err((e, _)) => Err(ui_tree_target_unverified_skip_note(&e)),
                            }
                        } else {
                            Ok(post_target_app.clone())
                        }
                    }
                };
                if let Err(skip_note) = post_preflight {
                    if return_state_after == "snapshot"
                        && !cancelled
                        && !is_cancel_revoked(cancel_rx, initial_cancel_ver)
                    {
                        match capture_blocked_snapshot_screenshot(
                            native_ctx.map(|(m, _)| m),
                            Some(client),
                            args,
                            deadline,
                            cancel_rx,
                            initial_cancel_ver,
                        )
                        .await
                        {
                            BlockedSnapshotOutcome::Captured(shot_payload) => {
                                state_truncated |= shot_payload.truncated;
                                extra_content.extend(shot_payload.content);
                            }
                            BlockedSnapshotOutcome::Revoked => {
                                cancelled = true;
                                client_broken = true;
                                if !stopped_early {
                                    stop_reason = Some("authority_revoked".to_string());
                                }
                            }
                            BlockedSnapshotOutcome::Unavailable => {}
                        }
                    }
                    if !cancelled && !is_cancel_revoked(cancel_rx, initial_cancel_ver) {
                        extra_content.push(json!({
                            "type": "text",
                            "text": skip_note,
                        }));
                    }
                } else {
                let pinned_post_app = post_preflight.ok().flatten();
                let mut handled_fast_post_state = false;
                if return_state_after != "snapshot"
                    && !cancelled
                    && !is_cancel_revoked(cancel_rx, initial_cancel_ver)
                    && !client_broken
                    && remaining_until(deadline) > Duration::from_millis(100)
                {
                    if let Some((mgr, ok_key)) = native_ctx {
                        let target_app = pinned_post_app.as_deref().or(post_target_app.as_deref());
                        let trail_args = pin_app_into_args(args, target_app);
                        match mgr
                            .try_fast_app_state(
                                ok_key,
                                &trail_args,
                                ui_tree_blocklist,
                                win_fast,
                                deadline,
                                cancel_rx,
                            )
                            .await
                        {
                            Ok(Some(state_payload)) => {
                                let parsed_post = parse_foreground_from_app_state(
                                    &extract_mcp_text(&json!({ "content": state_payload.content })),
                                );
                                if parsed_post.app.is_some() {
                                    latest_ctx.app = parsed_post.app;
                                }
                                if parsed_post.window_title.is_some() {
                                    latest_ctx.window_title = parsed_post.window_title;
                                }
                                state_truncated |= state_payload.truncated;
                                extra_content = state_payload.content;
                                handled_fast_post_state = true;
                            }
                            Err((err, _)) if err == "authority_revoked" => {
                                cancelled = true;
                                client_broken = true;
                                if !stopped_early {
                                    stop_reason = Some("authority_revoked".to_string());
                                }
                                handled_fast_post_state = true;
                            }
                            Err((err, false)) if is_ui_tree_app_blocked_error(&err) => {
                                extra_content.push(json!({
                                    "type": "text",
                                    "text": ui_tree_app_blocked_skip_note(&extract_ui_tree_app_blocked_name(&err)),
                                }));
                                handled_fast_post_state = true;
                            }
                            Err((err, false))
                                if err.starts_with(&format!("{UI_TREE_TARGET_UNVERIFIED_ERROR_PREFIX}:")) =>
                            {
                                let reason = err
                                    .strip_prefix(&format!("{UI_TREE_TARGET_UNVERIFIED_ERROR_PREFIX}:"))
                                    .unwrap_or("target_identity_unavailable");
                                extra_content.push(json!({
                                    "type": "text",
                                    "text": ui_tree_target_unverified_skip_note(reason),
                                }));
                                handled_fast_post_state = true;
                            }
                            _ => {}
                        }
                        if is_cancel_revoked(cancel_rx, initial_cancel_ver) && !cancelled {
                            cancelled = true;
                            client_broken = true;
                            if !stopped_early {
                                stop_reason = Some("authority_revoked".to_string());
                            }
                            handled_fast_post_state = true;
                        }
                    }
                }
                if !handled_fast_post_state
                    && !cancelled
                    && !is_cancel_revoked(cancel_rx, initial_cancel_ver)
                    && !client_broken
                    && remaining_until(deadline) > Duration::from_millis(100)
                {
                    let target_app = pinned_post_app.as_deref().or(post_target_app.as_deref());
                    let state_res = tokio::select! {
                        res = fetch_trailing_app_state(client, target_app, args, deadline) => Ok(res),
                        _ = wait_cancel_revoked(cancel_rx, initial_cancel_ver) => Err(()),
                    };
                    match state_res {
                        Ok(Ok(raw_state)) => {
                            if let Some((mgr, ok_key)) = native_ctx {
                                mgr.mark_ocu_app_state_from_raw(ok_key, target_app, &raw_state)
                                    .await;
                            }
                            if latest_ctx.window_title.is_none() || !stopped_early {
                                let parsed_post = parse_foreground_from_app_state(&extract_mcp_text(&raw_state));
                                if parsed_post.app.is_some() {
                                    latest_ctx.app = parsed_post.app;
                                }
                                if parsed_post.window_title.is_some() {
                                    latest_ctx.window_title = parsed_post.window_title;
                                }
                            }
                            post_state_raw = Some(raw_state);
                        }
                        Ok(Err(_)) => {
                            client_broken = true;
                        }
                        Err(()) => {
                            cancelled = true;
                            client_broken = true;
                            if !stopped_early {
                                stop_reason = Some("authority_revoked".to_string());
                            }
                        }
                    }
                }
                if !cancelled {
                    if let Some(raw_state) = post_state_raw {
                        let mut norm_args = args.clone();
                        if return_state_after == "snapshot" {
                            norm_args.insert("includeImage".to_string(), json!(true));
                        }
                        norm_args.insert("includeState".to_string(), json!(true));
                        let mut state_payload = normalize_ocu_result("get_app_state", &norm_args, &raw_state);
                        compress_desktop_images_if_needed(&mut state_payload, &norm_args, deadline, cancel_rx).await;
                        if is_cancel_revoked(cancel_rx, initial_cancel_ver) {
                            cancelled = true;
                            if !stopped_early {
                                stop_reason = Some("authority_revoked".to_string());
                            }
                        } else if state_payload.ok {
                            state_truncated |= state_payload.truncated;
                            extra_content = state_payload.content;
                        }
                    }
                }
                }
            }
            ActionBatchBackend::Kvm {
                manager,
                auth_rx,
                expected_conn_gen,
            } => {
                if !manager
                    .kvm_plugin
                    .as_ref()
                    .is_none_or(|k| !*auth_rx.borrow() || expected_conn_gen.is_some_and(|g| g != k.current_conn_gen()))
                {
                    let snap_payload = manager
                        .run_kvm_tool(
                            KVM_OCU_TOOL_SCREENSHOT,
                            args,
                            deadline,
                            cancel_rx.clone(),
                            auth_rx.clone(),
                            *expected_conn_gen,
                        )
                        .await;
                    if snap_payload.error.as_deref() == Some("authority_revoked")
                        || is_cancel_revoked(cancel_rx, initial_cancel_ver)
                    {
                        cancelled = true;
                        client_broken = true;
                        if !stopped_early {
                            stop_reason = Some("authority_revoked".to_string());
                        }
                    } else if snap_payload.ok {
                        state_truncated |= snap_payload.truncated;
                        extra_content = snap_payload.content;
                    }
                }
            }
        }
    }

    let is_failure = stopped_early || cancelled;
    let retry_meta = if retried_steps.is_empty() {
        None
    } else {
        Some((retried_steps.as_slice(), total_attempts))
    };
    let (summary_text, mut truncated) = serialize_bounded_batch_summary(
        !is_failure,
        is_failure,
        stop_reason.as_deref(),
        completed_steps,
        total_steps,
        failed_step_index,
        Some(&latest_ctx),
        None,
        retry_meta,
        COMPUTER_USE_MAX_TEXT_BYTES,
    );
    truncated |= state_truncated;
    let mut content = vec![json!({ "type": "text", "text": summary_text })];
    content.extend(extra_content);

    if is_failure {
        let err = stop_reason.unwrap_or_else(|| "action_batch_stopped_early".to_string());
        Ok((
            ComputerUseResultPayload::failure_with_content(err, timed_out, content, truncated),
            client_broken,
        ))
    } else {
        Ok((ComputerUseResultPayload::success(content, truncated), client_broken))
    }
}

// Free-function `run_ocu_tool` moved into `impl ComputerUseManager` above.
