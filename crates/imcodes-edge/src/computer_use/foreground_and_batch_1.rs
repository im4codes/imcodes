use super::*;

pub(super) fn native_env_overridden() -> bool {
    std::env::var("IMCODES_COMPUTER_USE_EXE")
        .ok()
        .is_some_and(|s| !s.trim().is_empty())
        || std::env::var("IMCODES_COMPUTER_USE_HELPER_DIR")
            .ok()
            .is_some_and(|s| !s.trim().is_empty())
}

pub(super) fn merge_ocu_state_into_foreground_context(
    ctx: &mut ForegroundContext,
    state_ctx: ForegroundContext,
    helper_title_rejected: bool,
) -> Result<(), String> {
    if foreground_identities_conflict(ctx, &state_ctx) {
        let active_app = ctx.app.as_deref().unwrap_or("unknown");
        let state_app = state_ctx
            .app
            .as_deref()
            .or(state_ctx.app_id.as_deref())
            .unwrap_or("unknown");
        return Err(format!(
            "foreground_probe_conflict:list={active_app},state={state_app}"
        ));
    }
    if ctx.window_id.is_some() {
        if let Some(state_wid) = state_ctx.window_id {
            if Some(state_wid) != ctx.window_id {
                return Err(format!(
                    "foreground_probe_conflict:window_id={},state_window_id={state_wid}",
                    ctx.window_id.unwrap_or(0)
                ));
            }
        }
    }
    if ctx.app_id.is_none() && state_ctx.app_id.is_some() {
        ctx.app_id = state_ctx.app_id;
    }
    let can_merge_title = !helper_title_rejected
        && match ctx.window_id {
            None => true,
            Some(wid) => state_ctx.window_id == Some(wid),
        };
    if ctx.window_title.is_none() && can_merge_title {
        ctx.window_title = state_ctx.window_title;
    }
    if ctx.window_id.is_none() && !helper_title_rejected && state_ctx.window_id.is_some() {
        ctx.window_id = state_ctx.window_id;
    }
    Ok(())
}

pub(super) async fn try_probe_native_foreground(
    client_binary: &Path,
    #[cfg_attr(not(target_os = "macos"), allow(unused_variables))] need_window_title_str: bool,
    #[cfg_attr(not(target_os = "macos"), allow(unused_variables))] native_ctx: Option<(
        &ComputerUseManager,
        &str,
    )>,
    win_fast: Option<WinFastInputSlot<'_>>,
    ui_tree_blocklist: &[String],
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<(Option<ForegroundContext>, bool), (String, bool)> {
    if cancel_rx.has_changed().unwrap_or(false) {
        return Err(("authority_revoked".to_string(), false));
    }
    if remaining_until(deadline).is_zero() {
        return Err(("deadline_exceeded".to_string(), false));
    }
    #[cfg(test)]
    {
        let mac_hook = macos_cgwindow_fg_test_hook_slot().lock().unwrap().clone();
        if let Some(hook) = mac_hook {
            let mut ctx = hook();
            let mut helper_rejected = false;
            if let Some(ref mut c) = ctx {
                let blocked_front = match_blocked_ui_tree_app(
                    &[c.app.as_deref(), c.app_id.as_deref()],
                    ui_tree_blocklist,
                )
                .is_some();
                if !blocked_front && need_window_title_str && c.window_title.is_none() {
                    let h_hook = macos_helper_fg_test_hook_slot().lock().unwrap().clone();
                    if let Some(hh) = h_hook {
                        if let Some(val) = hh() {
                            if val.get("ok").and_then(|v| v.as_bool()) == Some(true)
                                && val.get("found").and_then(|v| v.as_bool()) == Some(true)
                                && !merge_macos_native_foreground_title_sample(c, &val)
                            {
                                helper_rejected = true;
                            }
                        }
                    }
                }
            }
            return Ok((ctx, helper_rejected));
        }
        let win_hook = windows_fg_test_hook_slot().lock().unwrap().clone();
        if let Some(hook) = win_hook {
            return hook().map(|v| (v, false)).map_err(|e| (e, false));
        }
        let _ = (client_binary, need_window_title_str, native_ctx, win_fast, ui_tree_blocklist);
        return Ok((None, false));
    }
    #[cfg(not(test))]
    {
        if native_env_overridden() {
            return Ok((None, false));
        }
        #[cfg(target_os = "macos")]
        {
            let _ = win_fast;
            if is_macos_disclaimed_ocu_target(client_binary) {
                let mut ctx = probe_macos_cgwindow_foreground_live_async(
                    ui_tree_blocklist,
                    deadline,
                    cancel_rx,
                )
                .await?;
                let mut helper_rejected = false;
                if let Some(ref mut c) = ctx {
                    let blocked_front = match_blocked_ui_tree_app(
                        &[c.app.as_deref(), c.app_id.as_deref()],
                        ui_tree_blocklist,
                    )
                    .is_some();
                    if !blocked_front
                        && ui_tree_blocklist.is_empty()
                        && need_window_title_str
                        && c.window_title.is_none()
                    {
                        if let Some((mgr, _)) = native_ctx {
                            if is_macos_aidesk_ocu_binary(client_binary) {
                                let rem_ms = remaining_until(deadline).as_millis().max(1) as u64;
                                let mut req = Map::new();
                                req.insert("op".to_string(), json!("foreground"));
                                req.insert("timeoutMs".to_string(), json!(rem_ms));
                                match AideskCuServerClient::request_with_state(
                                    &mgr.aidesk_cu_client,
                                    client_binary,
                                    req,
                                    deadline,
                                    cancel_rx,
                                )
                                .await
                                {
                                    Ok(val) => {
                                        if val.get("timedOut").and_then(|v| v.as_bool())
                                            == Some(true)
                                            || val.get("code").and_then(|v| v.as_str())
                                                == Some("deadline_exceeded")
                                        {
                                            return Err(("deadline_exceeded".to_string(), true));
                                        }
                                        if val.get("ok").and_then(|v| v.as_bool()) == Some(true)
                                            && val.get("found").and_then(|v| v.as_bool())
                                                == Some(true)
                                            && !merge_macos_native_foreground_title_sample(c, &val)
                                        {
                                            helper_rejected = true;
                                        }
                                    }
                                    Err(e) if e == "authority_revoked" => {
                                        return Err((e, false));
                                    }
                                    Err(e)
                                        if e == "deadline_exceeded"
                                            || e == "aidesk_cu_lock_timeout" =>
                                    {
                                        return Err(("deadline_exceeded".to_string(), true));
                                    }
                                    Err(_) => {}
                                }
                            }
                        }
                    }
                    return Ok((ctx, helper_rejected));
                }
            }
            return Ok((None, false));
        }
        #[cfg(all(windows, not(test)))]
        {
            let _ = (client_binary, need_window_title_str, native_ctx);
            if let Some(slot) = win_fast {
                let mut payload = Map::new();
                payload.insert("action".to_string(), json!("queryForeground"));
                match WindowsFastInputClient::request_with_slot_inner(
                    slot,
                    payload,
                    false,
                    deadline,
                    cancel_rx,
                )
                .await
                {
                    Ok((id, line)) => {
                        if let Some(Ok(maybe_ctx)) =
                            parse_windows_fast_foreground_response(&line, id)
                        {
                            return Ok((maybe_ctx, false));
                        }
                    }
                    Err(DirectInputOutcome::Fatal {
                        error,
                        cancelled,
                        ..
                    }) => {
                        if cancelled || error == "authority_revoked" {
                            return Err(("authority_revoked".to_string(), false));
                        }
                        if error == "deadline_exceeded" {
                            return Err(("deadline_exceeded".to_string(), false));
                        }
                    }
                    Err(DirectInputOutcome::Fallback(_)) | Err(DirectInputOutcome::Completed) => {}
                }
            }
            return Ok((None, false));
        }
        #[cfg(not(any(target_os = "macos", all(windows, not(test)))))]
        {
            let _ = (client_binary, need_window_title_str, native_ctx, win_fast);
            Ok((None, false))
        }
    }
}

pub(super) async fn probe_foreground_context_with_fast(
    client: &mut OcuMcpClient,
    need_window_title: bool,
    require_window_title_str: bool,
    native_ctx: Option<(&ComputerUseManager, &str)>,
    win_fast: Option<WinFastInputSlot<'_>>,
    ui_tree_blocklist: &[String],
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<ForegroundContext, (String, bool)> {
    if remaining_until(deadline).is_zero() {
        return Err(("deadline_exceeded".to_string(), false));
    }
    let (native_opt, helper_title_rejected) = try_probe_native_foreground(
        &client.binary,
        require_window_title_str,
        native_ctx,
        win_fast,
        ui_tree_blocklist,
        deadline,
        cancel_rx,
    )
    .await?;
    let fast_ctx = if let Some(native) = native_opt {
        Some(native)
    } else if should_use_macos_lsappinfo_foreground_probe(&client.binary) {
        probe_macos_lsappinfo_foreground(deadline, cancel_rx).await?
    } else {
        None
    };
    let mut ctx = match fast_ctx {
        Some(c) => c,
        None => {
            if remaining_until(deadline).is_zero() {
                return Err(("deadline_exceeded".to_string(), false));
            }
            let list_res = tokio::select! {
                res = client.request("tools/call", json!({ "name": "list_apps", "arguments": {} }), deadline) => res.map_err(|e| (e, true))?,
                _ = wait_cancel_changed(cancel_rx) => return Err(("authority_revoked".to_string(), false)),
            };
            if list_res.get("isError").and_then(|v| v.as_bool()) == Some(true) {
                let msg = extract_mcp_text(&list_res);
                let detail = if msg.trim().is_empty() {
                    "list_apps_failed".to_string()
                } else {
                    msg.trim().chars().take(120).collect()
                };
                return Err((format!("foreground_probe_failed:{detail}"), false));
            }
            parse_foreground_from_list_apps(&extract_mcp_text(&list_res))
        }
    };
    // Never treat an unverified target app as foreground; only query get_app_state when a
    // title string is explicitly required OR both window_title and window_id are absent.
    let need_state_for_title = if require_window_title_str {
        need_window_title && ctx.window_title.is_none()
    } else {
        need_window_title && ctx.window_title.is_none() && ctx.window_id.is_none()
    };
    if need_state_for_title {
        if let Some(active_app) = ctx.app.as_deref().map(str::to_string) {
            let title_target = if let Some((mgr, _)) = native_ctx {
                match mgr
                    .preflight_ui_tree_target(
                        Some(active_app.as_str()),
                        ui_tree_blocklist,
                        win_fast,
                        deadline,
                        cancel_rx,
                    )
                    .await
                {
                    Ok(UiTreePreflightOutcome::Allowed { canonical_app }) => {
                        canonical_app.or(Some(active_app.clone()))
                    }
                    Ok(UiTreePreflightOutcome::Blocked(_))
                    | Ok(UiTreePreflightOutcome::Unverified(_)) => None,
                    Err((e, _)) if e == "authority_revoked" => {
                        return Err((e, false));
                    }
                    Err(_) => None,
                }
            } else if match_blocked_ui_tree_app(
                &[Some(active_app.as_str()), ctx.app_id.as_deref()],
                ui_tree_blocklist,
            )
            .is_none()
            {
                Some(active_app.clone())
            } else {
                None
            };
            if let Some(verified_app) = title_target {
                if remaining_until(deadline).is_zero() {
                    return Err(("deadline_exceeded".to_string(), false));
                }
                let state_res = tokio::select! {
                    res = client.request(
                        "tools/call",
                        json!({
                            "name": "get_app_state",
                            "arguments": {
                                "app": verified_app,
                                "text_limit": 200,
                                "max_tree_nodes": 5,
                                "max_tree_depth": 2,
                            }
                        }),
                        deadline,
                    ) => res.map_err(|e| (e, true))?,
                    _ = wait_cancel_changed(cancel_rx) => return Err(("authority_revoked".to_string(), false)),
                };
                if state_res.get("isError").and_then(|v| v.as_bool()) != Some(true) {
                    let state_ctx = parse_foreground_from_app_state(&extract_mcp_text(&state_res));
                    merge_ocu_state_into_foreground_context(&mut ctx, state_ctx, helper_title_rejected)
                        .map_err(|e| (e, false))?;
                }
            }
        }
    }

    Ok(ctx)
}

#[cfg_attr(not(test), allow(dead_code))]
pub(super) async fn probe_foreground_context(
    client: &mut OcuMcpClient,
    need_window_title: bool,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<ForegroundContext, (String, bool)> {
    let default_blocklist = default_ui_tree_blocklist();
    probe_foreground_context_with_fast(
        client,
        need_window_title,
        false,
        None,
        None,
        &default_blocklist,
        deadline,
        cancel_rx,
    )
    .await
}

pub(super) fn check_foreground_guard(
    current: &ForegroundContext,
    baseline: Option<&ForegroundContext>,
    stop_on_window_change: bool,
    expected_app: Option<&str>,
    target_app: Option<&str>,
    expected_window_title: Option<&str>,
) -> Option<String> {
    let Some(cur_app) = current.app.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return Some("foreground_identity_unavailable:missing_app".to_string());
    };
    if stop_on_window_change {
        let cur_title = current
            .window_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let cur_wid = current.window_id;
        if cur_title.is_none() && cur_wid.is_none() {
            return Some("foreground_identity_unavailable:missing_window_title".to_string());
        }
        if let Some(base) = baseline {
            if let Some(base_app) = base.app.as_deref().map(str::trim) {
                if !cur_app.eq_ignore_ascii_case(base_app) {
                    return Some(format!("window_changed:app:expected={base_app},actual={cur_app}"));
                }
            }
            if let (Some(base_wid), Some(cw)) = (base.window_id, cur_wid) {
                if cw != base_wid {
                    return Some(format!(
                        "window_changed:window_id:expected={base_wid},actual={cw}"
                    ));
                }
            }
            if let (Some(base_title), Some(ct)) = (
                base.window_title
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
                cur_title,
            ) {
                if ct != base_title {
                    return Some(format!(
                        "window_changed:title:expected={base_title},actual={ct}"
                    ));
                }
            } else if base.window_id.is_none() && cur_title.is_none() {
                return Some("foreground_identity_unavailable:missing_window_title".to_string());
            }
        }
    }
    if let Some(exp_app) = expected_app {
        if !foreground_matches_app_name(current, exp_app) {
            return Some(format!(
                "unexpected_app:expected={},actual={cur_app}",
                exp_app.trim(),
            ));
        }
    }
    if let Some(t_app) = target_app {
        if !foreground_matches_app_name(current, t_app) {
            return Some(format!(
                "unexpected_app:target={},actual={cur_app}",
                t_app.trim(),
            ));
        }
    }
    if let Some(exp_title) = expected_window_title {
        let exp_norm = exp_title.trim().to_ascii_lowercase();
        let matched = current
            .window_title
            .as_deref()
            .is_some_and(|t| t.trim().to_ascii_lowercase().contains(&exp_norm));
        if !matched {
            return Some(format!(
                "unexpected_window_title:expected={},actual={}",
                exp_title.trim(),
                current.window_title.as_deref().unwrap_or("unknown")
            ));
        }
    }
    None
}

pub(super) enum ActionBatchBackend<'a> {
    Desktop(&'a mut OcuMcpClient),
    Kvm {
        manager: &'a ComputerUseManager,
        auth_rx: watch::Receiver<bool>,
        expected_conn_gen: Option<u64>,
    },
}

impl ActionBatchBackend<'_> {
    pub(super) fn is_kvm(&self) -> bool {
        matches!(self, Self::Kvm { .. })
    }

    pub(super) fn is_kvm_authority_lost(&self) -> bool {
        match self {
            Self::Desktop(_) => false,
            Self::Kvm {
                manager,
                auth_rx,
                expected_conn_gen,
            } => {
                let Some(kvm) = manager.kvm_plugin.as_ref() else {
                    return true;
                };
                !*auth_rx.borrow()
                    || expected_conn_gen.is_some_and(|g| g != kvm.current_conn_gen())
            }
        }
    }

    pub(super) async fn wait_authority_lost(&self) {
        match self {
            Self::Desktop(_) => std::future::pending::<()>().await,
            Self::Kvm {
                manager,
                auth_rx,
                expected_conn_gen,
            } => {
                let Some(kvm) = manager.kvm_plugin.as_ref() else {
                    return;
                };
                let mut auth = auth_rx.clone();
                let mut conn_watch = kvm.subscribe_conn_gen();
                if !*auth.borrow()
                    || expected_conn_gen.is_some_and(|g| g != *conn_watch.borrow())
                {
                    return;
                }
                tokio::select! {
                    _ = async {
                        while *auth.borrow() {
                            if auth.changed().await.is_err() {
                                break;
                            }
                        }
                    } => {}
                    _ = async {
                        if let Some(expected) = *expected_conn_gen {
                            while *conn_watch.borrow() == expected {
                                if conn_watch.changed().await.is_err() {
                                    break;
                                }
                            }
                        } else {
                            std::future::pending::<()>().await;
                        }
                    } => {}
                }
            }
        }
    }
}

pub(super) enum ActionBatchWaitAbort {
    Deadline,
    Cancelled,
    BackendLost(&'static str),
}

pub(super) async fn sleep_for_action_batch_backend(
    dur: Duration,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
    backend: &ActionBatchBackend<'_>,
) -> Result<(), ActionBatchWaitAbort> {
    if backend.is_kvm_authority_lost() {
        return Err(ActionBatchWaitAbort::BackendLost(
            crate::kvm::KVM_ERROR_KVM_UNAVAILABLE,
        ));
    }
    tokio::select! {
        res = sleep_with_deadline_and_cancel(dur, deadline, cancel_rx) => match res {
            Ok(()) => Ok(()),
            Err(BatchWaitAbort::Deadline) => Err(ActionBatchWaitAbort::Deadline),
            Err(BatchWaitAbort::Cancelled) => Err(ActionBatchWaitAbort::Cancelled),
        },
        _ = backend.wait_authority_lost() => Err(ActionBatchWaitAbort::BackendLost(
            crate::kvm::KVM_ERROR_KVM_UNAVAILABLE,
        )),
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn probe_and_guard_action_batch_backend(
    backend: &mut ActionBatchBackend<'_>,
    idx: usize,
    need_window_title: bool,
    stop_on_window_change: bool,
    expected_app: Option<&str>,
    step_target_app: Option<&str>,
    expected_window_title: Option<&str>,
    native_ctx: Option<(&ComputerUseManager, &str)>,
    win_fast: Option<WinFastInputSlot<'_>>,
    ui_tree_blocklist: &[String],
    baseline: &mut Option<ForegroundContext>,
    latest_ctx: &mut ForegroundContext,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<(), (String, bool, bool, bool)> {
    // Returns Err((reason, timed_out, cancelled, client_broken))
    match backend {
        ActionBatchBackend::Desktop(client) => {
            match probe_foreground_context_with_fast(
                client,
                need_window_title,
                expected_window_title.is_some(),
                native_ctx,
                win_fast,
                ui_tree_blocklist,
                deadline,
                cancel_rx,
            )
            .await
            {
                Ok(current_ctx) => {
                    *latest_ctx = current_ctx.clone();
                    if let Some(reason) = check_foreground_guard(
                        &current_ctx,
                        baseline.as_ref(),
                        stop_on_window_change,
                        expected_app,
                        step_target_app,
                        expected_window_title,
                    ) {
                        return Err((reason, false, false, false));
                    }
                    if baseline.is_none() {
                        *baseline = Some(current_ctx);
                    }
                    Ok(())
                }
                Err((err, broken)) => {
                    if err == "authority_revoked" {
                        return Err((format!("step_failed:{idx}:authority_revoked"), false, true, broken));
                    }
                    let to = err.contains("timeout") || remaining_until(deadline).is_zero();
                    Err((format!("step_failed:{idx}:{err}"), to, false, broken))
                }
            }
        }
        ActionBatchBackend::Kvm { manager, .. } => {
            // Query foreground context via USB serial UIA bridge when available; fail closed
            // with `foreground_context_unavailable` on pre-UIA or disconnected KVM links.
            let fg_res = match manager.kvm_plugin.as_ref() {
                Some(kvm) => {
                    let probe_budget = remaining_until(deadline).min(Duration::from_millis(1_500));
                    if probe_budget.is_zero() {
                        Err(crate::kvm::KvmError::new(
                            crate::kvm::KVM_ERROR_TIMEOUT,
                            "deadline exceeded",
                        ))
                    } else {
                        kvm.probe_foreground_context(probe_budget).await
                    }
                }
                None => Err(crate::kvm::KvmError::new(
                    crate::kvm::KVM_ERROR_KVM_UNAVAILABLE,
                    "kvm plugin absent",
                )),
            };
            match fg_res {
                Ok((app, window_title)) => {
                    let current_ctx = ForegroundContext {
                        app: Some(app),
                        app_id: None,
                        window_title,
                        window_id: None,
                        pid: None,
                    };
                    *latest_ctx = current_ctx.clone();
                    if let Some(reason) = check_foreground_guard(
                        &current_ctx,
                        baseline.as_ref(),
                        stop_on_window_change,
                        expected_app,
                        step_target_app,
                        expected_window_title,
                    ) {
                        return Err((reason, false, false, false));
                    }
                    if baseline.is_none() {
                        *baseline = Some(current_ctx);
                    }
                    Ok(())
                }
                Err(_) => Err((
                    format!("step_failed:{idx}:foreground_context_unavailable"),
                    false,
                    false,
                    false,
                )),
            }
        }
    }
}

pub(super) async fn run_ocu_action_batch(
    backend: ActionBatchBackend<'_>,
    args: &Map<String, Value>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<(ComputerUseResultPayload, bool), String> {
    let default_blocklist = default_ui_tree_blocklist();
    run_ocu_action_batch_with_user(
        backend,
        args,
        None,
        None,
        None,
        &default_blocklist,
        deadline,
        cancel_rx,
    )
    .await
}

