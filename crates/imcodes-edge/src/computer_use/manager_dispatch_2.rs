use super::*;

impl ComputerUseManager {
    pub(super) async fn run_ocu_tool_with_blocklist(
        &self,
        tool: &str,
        args: &Map<String, Value>,
        owner_key: &str,
        ui_tree_blocklist: &[String],
        deadline: Instant,
        mut cancel_rx: watch::Receiver<u64>,
    ) -> ComputerUseResultPayload {
        let initial_cancel_ver = *cancel_rx.borrow();
        if tool == "drag" {
            if let Some(dur) = args.get("duration_ms") {
                if !cfg!(windows) {
                    return ComputerUseResultPayload::failure(
                        "drag_duration_unsupported_platform",
                        false,
                    );
                }
                let Some(d) = dur.as_i64() else {
                    return ComputerUseResultPayload::failure("invalid_drag_duration_ms", false);
                };
                if !(COMPUTER_USE_DRAG_DURATION_MIN_MS..=COMPUTER_USE_DRAG_DURATION_MAX_MS)
                    .contains(&d)
                {
                    return ComputerUseResultPayload::failure("invalid_drag_duration_ms", false);
                }
                let total_ms = remaining_until(deadline).as_millis() as i64;
                if d + 2_000 > total_ms {
                    return ComputerUseResultPayload::failure(
                        "drag_duration_exceeds_timeout",
                        false,
                    );
                }
            }
        }

        let _desktop_exec_guard = match Self::acquire_mutex_with_deadline(
            &self.desktop_exec_lock,
            deadline,
            &mut cancel_rx,
            "desktop_execution_timeout",
        )
        .await
        {
            Ok(g) => g,
            Err(("authority_revoked", msg)) => {
                return ComputerUseResultPayload::failure(msg, false);
            }
            Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
        };

        let state_dir = self.state_dir.as_deref();
        let bound_user = self.configured_bound_user().await;
        let return_state_after = parse_return_state_after(args, "none").unwrap_or("none");
        let mut pre_completed_direct_tool: Option<&'static str> = None;
        #[cfg(all(windows, not(test)))]
        let win_fast_slot = Some(&self.win_fast_input_client);
        #[cfg(not(all(windows, not(test))))]
        let win_fast_slot: Option<&Arc<Mutex<Option<()>>>> = None;
        #[cfg(all(target_os = "macos", not(test)))]
        let macos_aidesk_bin = self.resolve_macos_native_ocu_binary_for_manager();
        #[cfg(all(target_os = "macos", not(test)))]
        let macos_aidesk_slot: MacosAideskCuSlot<'_> =
            Some((&self.aidesk_cu_client, macos_aidesk_bin.as_deref()));
        #[cfg(not(all(target_os = "macos", not(test))))]
        let macos_aidesk_slot: MacosAideskCuSlot<'_> = None;
        let has_element_index = matches!(args.get("element_index"), Some(v) if !v.is_null());
        if matches!(tool, "type_text" | "type") {
            match try_direct_keyboard_type_text(
                tool,
                args,
                bound_user.as_deref(),
                win_fast_slot,
                macos_aidesk_slot,
                deadline,
                &mut cancel_rx,
            )
            .await
            {
                DirectInputOutcome::Completed => {
                    let done_label = if tool == "type" {
                        "type completed"
                    } else {
                        "type_text completed"
                    };
                    if return_state_after == "none" {
                        return ComputerUseResultPayload::success(
                            vec![json!({ "type": "text", "text": done_label })],
                            false,
                        );
                    }
                    pre_completed_direct_tool = Some(done_label);
                }
                DirectInputOutcome::Fatal { error, timed_out, .. } => {
                    return ComputerUseResultPayload::failure(error, timed_out);
                }
                DirectInputOutcome::Fallback(_) => {
                    // Direct keyboard injection unavailable or failed before dispatch -> fall through to OCU MCP.
                }
            }
        } else if !has_element_index
            && matches!(
                tool,
                "click" | "right_click" | "double_click" | "triple_click" | "middle_click"
            )
        {
            if parse_screen_coords_flag(args).is_none() {
                return ComputerUseResultPayload::failure("invalid_screen_flag", false);
            }
            match try_direct_coordinate_click(
                tool,
                args,
                bound_user.as_deref(),
                win_fast_slot,
                macos_aidesk_slot,
                deadline,
                &mut cancel_rx,
            )
            .await
            {
                DirectInputOutcome::Completed => {
                    let done_label = direct_tool_completed_label(tool);
                    if return_state_after == "none" {
                        return ComputerUseResultPayload::success(
                            vec![json!({ "type": "text", "text": done_label })],
                            false,
                        );
                    }
                    pre_completed_direct_tool = Some(done_label);
                }
                DirectInputOutcome::Fatal { error, timed_out, .. } => {
                    return ComputerUseResultPayload::failure(error, timed_out);
                }
                DirectInputOutcome::Fallback(_) => {
                    // Direct coordinate click skipped (macOS smooth=true) or unavailable before dispatch -> fall through to OCU MCP.
                }
            }
        } else if !has_element_index
            && matches!(
                tool,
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
            let coords_are_screen = if matches!(
                tool,
                "move" | "mouse_down" | "mouse_up" | "scroll" | "drag"
            ) {
                match parse_screen_coords_flag(args) {
                    Some(v) => v,
                    None => {
                        return ComputerUseResultPayload::failure("invalid_screen_flag", false);
                    }
                }
            } else {
                false
            };
            match try_direct_extra_input(
                tool,
                args,
                coords_are_screen,
                bound_user.as_deref(),
                win_fast_slot,
                macos_aidesk_slot,
                deadline,
                &mut cancel_rx,
            )
            .await
            {
                DirectInputOutcome::Completed => {
                    let done_label = direct_tool_completed_label(tool);
                    if return_state_after == "none" {
                        return ComputerUseResultPayload::success(
                            vec![json!({ "type": "text", "text": done_label })],
                            false,
                        );
                    }
                    pre_completed_direct_tool = Some(done_label);
                }
                DirectInputOutcome::Fatal { error, timed_out, .. } => {
                    return ComputerUseResultPayload::failure(error, timed_out);
                }
                DirectInputOutcome::Fallback(_) => {
                    // Unavailable, unknown_op, or unsupported_key -> fall through to OCU MCP.
                }
            }
        }
        let mut effective_args = args.clone();
        if tool == "list_apps" {
            if let Some(payload) = self.try_fast_list_apps(deadline, &mut cancel_rx).await {
                return payload;
            }
        } else if tool == "screenshot" {
            if let Some(payload) = self.try_fast_screenshot(args, deadline, &mut cancel_rx).await {
                return payload;
            }
        } else if matches!(tool, "accessibility_tree" | "get_app_state") {
            match self
                .preflight_ui_tree_target(
                    optional_nonempty_str(args, "app"),
                    &ui_tree_blocklist,
                    win_fast_slot,
                    deadline,
                    &mut cancel_rx,
                )
                .await
            {
                Ok(UiTreePreflightOutcome::Allowed { canonical_app }) => {
                    effective_args = pin_app_into_args(&effective_args, canonical_app.as_deref());
                }
                Ok(UiTreePreflightOutcome::Blocked(matched)) => {
                    return ui_tree_app_blocked_payload(&matched);
                }
                Ok(UiTreePreflightOutcome::Unverified(reason)) => {
                    return ui_tree_target_unverified_payload(&reason);
                }
                Err((err, timed_out)) => {
                    return ComputerUseResultPayload::failure(err, timed_out);
                }
            }
            let include_img = args.get("includeImage").and_then(|v| v.as_bool()) == Some(true)
                || return_state_after == "snapshot";
            if !include_img {
                match self
                    .try_fast_app_state(
                        owner_key,
                        &effective_args,
                        &ui_tree_blocklist,
                        win_fast_slot,
                        deadline,
                        &mut cancel_rx,
                    )
                    .await
                {
                    Ok(Some(payload)) => return payload,
                    Err((err, false)) if is_ui_tree_app_blocked_error(&err) => {
                        return ui_tree_app_blocked_payload(&extract_ui_tree_app_blocked_name(&err));
                    }
                    Err((err, false))
                        if err.starts_with(&format!("{UI_TREE_TARGET_UNVERIFIED_ERROR_PREFIX}:")) =>
                    {
                        let reason = err
                            .strip_prefix(&format!("{UI_TREE_TARGET_UNVERIFIED_ERROR_PREFIX}:"))
                            .unwrap_or("target_identity_unavailable");
                        return ui_tree_target_unverified_payload(reason);
                    }
                    Err((err, timed_out)) => {
                        return ComputerUseResultPayload::failure(err, timed_out);
                    }
                    Ok(None) => {}
                }
            }
        } else if matches!(
            tool,
            "click" | "set_value" | "perform_secondary_action" | "scroll"
        ) && matches!(args.get("element_index"), Some(v) if !v.is_null())
        {
            match self
                .try_fast_element_index_action(
                    owner_key,
                    tool,
                    args,
                    win_fast_slot,
                    deadline,
                    &mut cancel_rx,
                )
                .await
            {
                Some(Ok(FastElementActionResult::Completed)) => {
                    let done_label = match tool {
                        "set_value" => "set_value completed",
                        "perform_secondary_action" => "perform_secondary_action completed",
                        _ => "click completed",
                    };
                    if return_state_after == "none" {
                        return ComputerUseResultPayload::success(
                            vec![json!({ "type": "text", "text": done_label })],
                            false,
                        );
                    }
                    pre_completed_direct_tool = Some(done_label);
                }
                Some(Ok(FastElementActionResult::RewriteScroll { x, y })) => {
                    effective_args.remove("element_index");
                    effective_args.insert("x".to_string(), json!(x));
                    effective_args.insert("y".to_string(), json!(y));
                    match try_direct_extra_input(
                        "scroll",
                        &effective_args,
                        true,
                        bound_user.as_deref(),
                        win_fast_slot,
                        macos_aidesk_slot,
                        deadline,
                        &mut cancel_rx,
                    )
                    .await
                    {
                        DirectInputOutcome::Completed => {
                            let done_label = direct_tool_completed_label("scroll");
                            if return_state_after == "none" {
                                return ComputerUseResultPayload::success(
                                    vec![json!({ "type": "text", "text": done_label })],
                                    false,
                                );
                            }
                            pre_completed_direct_tool = Some(done_label);
                        }
                        DirectInputOutcome::Fatal { error, timed_out, .. } => {
                            return ComputerUseResultPayload::failure(error, timed_out);
                        }
                        DirectInputOutcome::Fallback(_) => {}
                    }
                }
                Some(Err((err, timed_out))) => {
                    return ComputerUseResultPayload::failure(err, timed_out);
                }
                None => {}
            }
        }
        #[cfg(test)]
        let has_test_ocu_hook = ocu_call_test_hook_slot().lock().unwrap().is_some();
        #[cfg(not(test))]
        let has_test_ocu_hook = false;

        #[cfg(test)]
        let allow_headless_linux_test = self.test_allow_headless_linux_ocu;
        #[cfg(not(test))]
        let allow_headless_linux_test = false;

        if let Some(done_msg) = pre_completed_direct_tool {
            let mut payload = ComputerUseResultPayload::success(
                vec![json!({ "type": "text", "text": done_msg })],
                false,
            );
            let initial_preflight = self
                .preflight_ui_tree_target(
                    optional_nonempty_str(args, "app"),
                    &ui_tree_blocklist,
                    win_fast_slot,
                    deadline,
                    &mut cancel_rx,
                )
                .await;
            if matches!(&initial_preflight, Err((e, _)) if e == "authority_revoked")
                || is_cancel_revoked(&cancel_rx, initial_cancel_ver)
            {
                return payload;
            }
            let skip_trailing_note = match &initial_preflight {
                Ok(UiTreePreflightOutcome::Blocked(m)) => Some(ui_tree_app_blocked_skip_note(m)),
                Ok(UiTreePreflightOutcome::Unverified(r)) => {
                    Some(ui_tree_target_unverified_skip_note(r))
                }
                Err((e, to)) if *to || e == "deadline_exceeded" => {
                    Some(ui_tree_target_unverified_skip_note("deadline_exceeded"))
                }
                Err((e, _)) => Some(ui_tree_target_unverified_skip_note(e)),
                _ => None,
            };
            if let Some(note) = skip_trailing_note {
                if return_state_after == "snapshot" {
                    let mut shot_payload = match capture_blocked_snapshot_screenshot(
                        Some(self),
                        None,
                        args,
                        deadline,
                        &mut cancel_rx,
                        initial_cancel_ver,
                    )
                    .await
                    {
                        BlockedSnapshotOutcome::Captured(shot) => Some(shot),
                        BlockedSnapshotOutcome::Revoked => {
                            return payload;
                        }
                        BlockedSnapshotOutcome::Unavailable => None,
                    };
                    if shot_payload.is_none()
                        && remaining_until(deadline) > Duration::from_millis(100)
                        && !is_cancel_revoked(&cancel_rx, initial_cancel_ver)
                    {
                        if let Ok(mut guard) = self
                            .prepare_ocu_client_guard(
                                owner_key,
                                state_dir,
                                bound_user.as_deref(),
                                deadline,
                                &mut cancel_rx,
                                has_test_ocu_hook,
                                allow_headless_linux_test,
                            )
                            .await
                        {
                            if let Some(client) = guard.as_mut() {
                                match capture_blocked_snapshot_screenshot(
                                    None,
                                    Some(client),
                                    args,
                                    deadline,
                                    &mut cancel_rx,
                                    initial_cancel_ver,
                                )
                                .await
                                {
                                    BlockedSnapshotOutcome::Captured(shot) => {
                                        shot_payload = Some(shot);
                                    }
                                    BlockedSnapshotOutcome::Revoked => {
                                        return payload;
                                    }
                                    BlockedSnapshotOutcome::Unavailable => {}
                                }
                            }
                        }
                    }
                    if is_cancel_revoked(&cancel_rx, initial_cancel_ver) {
                        return payload;
                    }
                    if let Some(shot) = shot_payload {
                        payload.content.extend(shot.content);
                        payload.truncated |= shot.truncated;
                    }
                }
                if is_cancel_revoked(&cancel_rx, initial_cancel_ver) {
                    return payload;
                }
                payload.content.push(json!({
                    "type": "text",
                    "text": note,
                }));
                compress_desktop_images_if_needed(&mut payload, args, deadline, &mut cancel_rx)
                    .await;
                return payload;
            }
            let mut handled_fast_trailing = false;
            if return_state_after != "snapshot"
                && remaining_until(deadline) > Duration::from_millis(100)
                && !is_cancel_revoked(&cancel_rx, initial_cancel_ver)
            {
                let mut trail_args = args.clone();
                if let Ok(UiTreePreflightOutcome::Allowed { canonical_app }) = &initial_preflight {
                    trail_args = pin_app_into_args(&trail_args, canonical_app.as_deref());
                }
                match self
                    .try_fast_app_state(
                        owner_key,
                        &trail_args,
                        &ui_tree_blocklist,
                        win_fast_slot,
                        deadline,
                        &mut cancel_rx,
                    )
                    .await
                {
                    Ok(Some(state_payload)) => {
                        payload.content.extend(state_payload.content);
                        payload.truncated |= state_payload.truncated;
                        handled_fast_trailing = true;
                    }
                    Err((err, _)) if err == "authority_revoked" => {
                        return payload;
                    }
                    Err((err, false)) if is_ui_tree_app_blocked_error(&err) => {
                        payload.content.push(json!({
                            "type": "text",
                            "text": ui_tree_app_blocked_skip_note(&extract_ui_tree_app_blocked_name(&err)),
                        }));
                        handled_fast_trailing = true;
                    }
                    Err((err, false))
                        if err.starts_with(&format!("{UI_TREE_TARGET_UNVERIFIED_ERROR_PREFIX}:")) =>
                    {
                        let reason = err
                            .strip_prefix(&format!("{UI_TREE_TARGET_UNVERIFIED_ERROR_PREFIX}:"))
                            .unwrap_or("target_identity_unavailable");
                        payload.content.push(json!({
                            "type": "text",
                            "text": ui_tree_target_unverified_skip_note(reason),
                        }));
                        handled_fast_trailing = true;
                    }
                    _ => {}
                }
                if is_cancel_revoked(&cancel_rx, initial_cancel_ver) {
                    return payload;
                }
            }
            if !handled_fast_trailing
                && remaining_until(deadline) > Duration::from_millis(100)
                && !is_cancel_revoked(&cancel_rx, initial_cancel_ver)
            {
                if let Ok(mut guard) = self
                    .prepare_ocu_client_guard(
                        owner_key,
                        state_dir,
                        bound_user.as_deref(),
                        deadline,
                        &mut cancel_rx,
                        has_test_ocu_hook,
                        allow_headless_linux_test,
                    )
                    .await
                {
                    if is_cancel_revoked(&cancel_rx, initial_cancel_ver) {
                        return payload;
                    }
                    if let Some(client) = guard.as_mut() {
                        // Re-verify AFTER cold helper startup so focus changes during initialize
                        // cannot redirect an omitted-app trailing tree scan onto a blocked app.
                        let trailing_target = match self
                            .preflight_ui_tree_target(
                                optional_nonempty_str(args, "app"),
                                &ui_tree_blocklist,
                                win_fast_slot,
                                deadline,
                                &mut cancel_rx,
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
                                // Authority revoked after direct action already succeeded:
                                // keep the completed receipt and dispatch no trailing tree or screenshot.
                                return payload;
                            }
                            Err((e, to)) if to || e == "deadline_exceeded" => {
                                Err(ui_tree_target_unverified_skip_note("deadline_exceeded"))
                            }
                            Err((e, _)) => Err(ui_tree_target_unverified_skip_note(&e)),
                        };
                        if is_cancel_revoked(&cancel_rx, initial_cancel_ver) {
                            return payload;
                        }
                        match trailing_target {
                            Err(note) => {
                                if return_state_after == "snapshot" {
                                    match capture_blocked_snapshot_screenshot(
                                        Some(self),
                                        Some(client),
                                        args,
                                        deadline,
                                        &mut cancel_rx,
                                        initial_cancel_ver,
                                    )
                                    .await
                                    {
                                        BlockedSnapshotOutcome::Captured(shot) => {
                                            payload.content.extend(shot.content);
                                            payload.truncated |= shot.truncated;
                                        }
                                        BlockedSnapshotOutcome::Revoked => {
                                            return payload;
                                        }
                                        BlockedSnapshotOutcome::Unavailable => {}
                                    }
                                }
                                if !is_cancel_revoked(&cancel_rx, initial_cancel_ver) {
                                    payload.content.push(json!({ "type": "text", "text": note }));
                                }
                            }
                            Ok(canonical_opt) => {
                                let preferred_app = canonical_opt
                                    .as_deref()
                                    .or_else(|| optional_nonempty_str(args, "app"));
                                let outcome = tokio::select! {
                                    res = fetch_trailing_app_state(
                                        client,
                                        preferred_app,
                                        args,
                                        deadline,
                                    ) => Ok(res),
                                    _ = wait_cancel_revoked(&mut cancel_rx, initial_cancel_ver) => Err(()),
                                };
                                match outcome {
                                    Ok(Ok(state_raw)) => {
                                        self.mark_ocu_app_state_from_raw(
                                            owner_key,
                                            preferred_app,
                                            &state_raw,
                                        )
                                        .await;
                                        let state_payload =
                                            normalize_ocu_result("get_app_state", args, &state_raw);
                                        if state_payload.ok {
                                            payload.content.extend(state_payload.content);
                                            payload.truncated |= state_payload.truncated;
                                        }
                                    }
                                    Ok(Err(_)) | Err(()) => {
                                        if let Some(mut broken) = guard.take() {
                                            broken.close_with_reason("client_broken").await;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            compress_desktop_images_if_needed(&mut payload, args, deadline, &mut cancel_rx).await;
            return payload;
        }

        let mut guard = match self
            .prepare_ocu_client_guard(
                owner_key,
                state_dir,
                bound_user.as_deref(),
                deadline,
                &mut cancel_rx,
                has_test_ocu_hook,
                allow_headless_linux_test,
            )
            .await
        {
            Ok(g) => g,
            Err((err, timed_out)) => return ComputerUseResultPayload::failure(err, timed_out),
        };

        let client = guard.as_mut().unwrap();
        if tool == "action_batch" {
            return match run_ocu_action_batch_with_user(
                ActionBatchBackend::Desktop(client),
                args,
                bound_user.as_deref(),
                win_fast_slot,
                Some((self, owner_key)),
                &ui_tree_blocklist,
                deadline,
                &mut cancel_rx,
            )
            .await
            {
                Ok((payload, client_broken)) => {
                    if client_broken {
                        if let Some(mut broken) = guard.take() {
                            broken.close_with_reason("client_broken").await;
                        }
                    }
                    payload
                }
                Err(e) => {
                    if e != "authority_revoked" {
                        if let Some(mut broken) = guard.take() {
                            broken.close_with_reason("client_broken").await;
                        }
                    }
                    let timed_out = e.contains("timeout");
                    ComputerUseResultPayload::failure(e, timed_out)
                }
            };
        }

        let helper_tool = helper_tool_name(tool);
        if helper_tool == "get_app_state" {
            // Re-run preflight AFTER cold helper startup so focus switches during initialize
            // cannot redirect an omitted-app get_app_state onto a blocked or unverified app.
            match self
                .preflight_ui_tree_target(
                    optional_nonempty_str(args, "app"),
                    &ui_tree_blocklist,
                    win_fast_slot,
                    deadline,
                    &mut cancel_rx,
                )
                .await
            {
                Ok(UiTreePreflightOutcome::Allowed { canonical_app }) => {
                    effective_args = pin_app_into_args(args, canonical_app.as_deref());
                }
                Ok(UiTreePreflightOutcome::Blocked(matched)) => {
                    return ui_tree_app_blocked_payload(&matched);
                }
                Ok(UiTreePreflightOutcome::Unverified(reason)) => {
                    return ui_tree_target_unverified_payload(&reason);
                }
                Err((err, timed_out)) => {
                    return ComputerUseResultPayload::failure(err, timed_out);
                }
            }
        }
        let forwarded = forwarded_ocu_args(tool, &effective_args);
        let mut refreshed_ocu_app: Option<String> = None;
        let mut refreshed_ocu_raw: Option<Value> = None;
        let mut blocked_trailing_note: Option<String> = None;
        let mut trailing_revoked = false;
        let mut trailing_request_cancelled = false;
        let mut check_cancel_rx = cancel_rx.clone();
        // Race ONLY the primary tool call against authority revocation so a revocation
        // arriving after a completed action cannot discard the action receipt.
        let primary_outcome = tokio::select! {
            r = client.request(
                "tools/call",
                json!({ "name": helper_tool, "arguments": forwarded }),
                deadline,
            ) => r,
            _ = wait_cancel_revoked(&mut cancel_rx, initial_cancel_ver) => {
                Err("authority_revoked".to_string())
            }
        };
        let outcome: Result<(Value, Option<Value>), String> = match primary_outcome {
            Err(e) => Err(e),
            Ok(mut res) => {
                if is_cancel_revoked(&cancel_rx, initial_cancel_ver) {
                    trailing_revoked = true;
                }
                let mut retry_err: Option<String> = None;
                if !trailing_revoked && is_action_tool(tool) && is_no_app_state_error(&res) {
                    if let Some(app_name) = optional_nonempty_str(&effective_args, "app") {
                        let retry_target = match self
                            .preflight_ui_tree_target(
                                Some(app_name),
                                ui_tree_blocklist,
                                win_fast_slot,
                                deadline,
                                &mut check_cancel_rx,
                            )
                            .await
                        {
                            Ok(UiTreePreflightOutcome::Allowed { canonical_app }) => {
                                Some(canonical_app.unwrap_or_else(|| app_name.to_string()))
                            }
                            Err((e, _)) if e == "authority_revoked" => {
                                trailing_revoked = true;
                                None
                            }
                            // Blocked, unverified, or post-action probe timeout: skip retry without dropping res.
                            _ => None,
                        };
                        if is_cancel_revoked(&cancel_rx, initial_cancel_ver) {
                            trailing_revoked = true;
                        }
                        if let (false, Some(target_app)) = (trailing_revoked, retry_target) {
                            let ref_res = tokio::select! {
                                r = client.request(
                                    "tools/call",
                                    json!({
                                        "name": "get_app_state",
                                        "arguments": {
                                            "app": target_app,
                                            "text_limit": 1_000,
                                            "max_tree_nodes": 1_500,
                                            "max_tree_depth": 80,
                                        }
                                    }),
                                    deadline,
                                ) => Some(r),
                                _ = wait_cancel_revoked(&mut check_cancel_rx, initial_cancel_ver) => {
                                    trailing_revoked = true;
                                    trailing_request_cancelled = true;
                                    None
                                }
                            };
                            if let Some(Ok(v)) = ref_res {
                                if v.get("isError").and_then(|b| b.as_bool()) != Some(true) {
                                    refreshed_ocu_app = Some(target_app);
                                    refreshed_ocu_raw = Some(v);
                                }
                            }
                            if !trailing_revoked && !is_cancel_revoked(&cancel_rx, initial_cancel_ver) {
                                let retried = tokio::select! {
                                    r = client.request(
                                        "tools/call",
                                        json!({ "name": helper_tool, "arguments": forwarded_ocu_args(tool, &effective_args) }),
                                        deadline,
                                    ) => r,
                                    _ = wait_cancel_revoked(&mut check_cancel_rx, initial_cancel_ver) => {
                                        trailing_revoked = true;
                                        trailing_request_cancelled = true;
                                        Err("authority_revoked".to_string())
                                    }
                                };
                                match retried {
                                    Ok(v) => {
                                        res = v;
                                        if is_cancel_revoked(&cancel_rx, initial_cancel_ver) {
                                            trailing_revoked = true;
                                        }
                                    }
                                    Err(e) => {
                                        retry_err = Some(e);
                                    }
                                }
                            }
                        }
                    }
                }
                if let Some(e) = retry_err {
                    Err(e)
                } else {
                    let mut follow_up_state: Option<Value> = None;
                    let action_ok = res.get("isError").and_then(|v| v.as_bool()) != Some(true);
                    if action_ok
                        && !trailing_revoked
                        && !is_cancel_revoked(&cancel_rx, initial_cancel_ver)
                        && is_action_tool(tool)
                        && return_state_after != "none"
                        && !ocu_response_has_useful_state(&res, return_state_after == "snapshot")
                        && remaining_until(deadline) > Duration::from_millis(100)
                    {
                        let post_check = match self
                            .preflight_ui_tree_target(
                                optional_nonempty_str(&effective_args, "app"),
                                ui_tree_blocklist,
                                win_fast_slot,
                                deadline,
                                &mut check_cancel_rx,
                            )
                            .await
                        {
                            Ok(UiTreePreflightOutcome::Allowed { canonical_app }) => {
                                Ok(canonical_app)
                            }
                            Ok(UiTreePreflightOutcome::Blocked(matched)) => {
                                Err(ui_tree_app_blocked_skip_note(&matched))
                            }
                            Ok(UiTreePreflightOutcome::Unverified(reason)) => {
                                Err(ui_tree_target_unverified_skip_note(&reason))
                            }
                            Err((e, _)) if e == "authority_revoked" => {
                                // Authority revoked after action already succeeded: keep the receipt
                                // and dispatch neither a trailing UI tree read nor a screenshot.
                                trailing_revoked = true;
                                Err(String::new())
                            }
                            Err((e, to)) if to || e == "deadline_exceeded" => {
                                // Never discard an already-succeeded action receipt on trailing probe timeout.
                                Err(ui_tree_target_unverified_skip_note("deadline_exceeded"))
                            }
                            Err((e, _)) => Err(ui_tree_target_unverified_skip_note(&e)),
                        };
                        if is_cancel_revoked(&cancel_rx, initial_cancel_ver) {
                            trailing_revoked = true;
                        }
                        if !trailing_revoked {
                            match post_check {
                                Err(note) => {
                                    if !note.is_empty() {
                                        blocked_trailing_note = Some(note);
                                    }
                                }
                                Ok(canonical_opt) => {
                                    let trailing_app = canonical_opt
                                        .as_deref()
                                        .or_else(|| optional_nonempty_str(&effective_args, "app"));
                                    let state_res = tokio::select! {
                                        r = fetch_trailing_app_state(
                                            client,
                                            trailing_app,
                                            &effective_args,
                                            deadline,
                                        ) => Some(r),
                                        _ = wait_cancel_revoked(&mut check_cancel_rx, initial_cancel_ver) => {
                                            trailing_revoked = true;
                                            trailing_request_cancelled = true;
                                            None
                                        }
                                    };
                                    if let Some(Ok(state_res)) = state_res {
                                        if !is_cancel_revoked(&cancel_rx, initial_cancel_ver) {
                                            if state_res.get("isError").and_then(|b| b.as_bool()) != Some(true)
                                            {
                                                refreshed_ocu_app = trailing_app.map(str::to_string);
                                                refreshed_ocu_raw = Some(state_res.clone());
                                            }
                                            follow_up_state = Some(state_res);
                                        } else {
                                            trailing_revoked = true;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Ok((res, follow_up_state))
                }
            }
        };
        if trailing_request_cancelled {
            if let Some(mut broken) = guard.take() {
                broken.close_with_reason("client_broken").await;
            }
        }

        if helper_tool == "get_app_state" {
            if let Ok((ref raw, _)) = outcome {
                if raw.get("isError").and_then(|v| v.as_bool()) != Some(true) {
                    self.mark_ocu_app_state_from_raw(
                        owner_key,
                        optional_nonempty_str(args, "app"),
                        raw,
                    )
                    .await;
                }
            }
        }
        if let Some(ref raw) = refreshed_ocu_raw {
            self.mark_ocu_app_state_from_raw(owner_key, refreshed_ocu_app.as_deref(), raw)
                .await;
        } else if let Some(ref ra) = refreshed_ocu_app {
            self.mark_ocu_app_state(owner_key, Some(ra)).await;
        }

        match outcome {
            Ok((raw, Some(state_raw))) => {
                let mut payload = normalize_ocu_result(tool, args, &raw);
                if payload.ok {
                    let state_payload = normalize_ocu_result("get_app_state", args, &state_raw);
                    if state_payload.ok {
                        payload.content.extend(state_payload.content);
                        payload.truncated |= state_payload.truncated;
                    }
                }
                compress_desktop_images_if_needed(&mut payload, args, deadline, &mut cancel_rx).await;
                payload
            }
            Ok((raw, None)) => {
                let mut payload = normalize_ocu_result(tool, args, &raw);
                if let Some(note) = blocked_trailing_note {
                    if payload.ok
                        && !trailing_revoked
                        && !is_cancel_revoked(&cancel_rx, initial_cancel_ver)
                    {
                        if return_state_after == "snapshot" {
                            match capture_blocked_snapshot_screenshot(
                                Some(self),
                                guard.as_mut(),
                                args,
                                deadline,
                                &mut cancel_rx,
                                initial_cancel_ver,
                            )
                            .await
                            {
                                BlockedSnapshotOutcome::Captured(shot_payload) => {
                                    payload.content.extend(shot_payload.content);
                                    payload.truncated |= shot_payload.truncated;
                                }
                                BlockedSnapshotOutcome::Revoked => {
                                    trailing_revoked = true;
                                }
                                BlockedSnapshotOutcome::Unavailable => {}
                            }
                        }
                        if !trailing_revoked && !is_cancel_revoked(&cancel_rx, initial_cancel_ver) {
                            payload.content.push(json!({ "type": "text", "text": note }));
                        }
                    }
                }
                if helper_tool == "get_app_state" && !payload.ok {
                    if let Some(recovered) = self
                        .recover_macos_cg_window_not_found(
                            owner_key,
                            args,
                            &ui_tree_blocklist,
                            win_fast_slot,
                            &payload,
                            deadline,
                            &mut cancel_rx,
                        )
                        .await
                    {
                        return recovered;
                    }
                }
                compress_desktop_images_if_needed(&mut payload, args, deadline, &mut cancel_rx).await;
                payload
            }
            Err(e) => {
                if let Some(mut broken) = guard.take() {
                    broken.close_with_reason("client_broken").await;
                }
                let timed_out = e.contains("timeout");
                let err_payload = ComputerUseResultPayload::failure(e.clone(), timed_out);
                if helper_tool == "get_app_state"
                    && !timed_out
                    && e != "authority_revoked"
                    && !is_cancel_revoked(&cancel_rx, initial_cancel_ver)
                    && !remaining_until(deadline).is_zero()
                {
                    if let Some(recovered) = self
                        .recover_macos_cg_window_not_found(
                            owner_key,
                            args,
                            &ui_tree_blocklist,
                            win_fast_slot,
                            &err_payload,
                            deadline,
                            &mut cancel_rx,
                        )
                        .await
                    {
                        return recovered;
                    }
                }
                err_payload
            }
        }
    }

}

