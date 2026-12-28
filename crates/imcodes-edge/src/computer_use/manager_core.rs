use super::*;

impl ComputerUseManager {
    #[cfg(target_os = "macos")]
    pub(super) fn resolve_macos_native_ocu_binary_for_manager(&self) -> Option<PathBuf> {
        #[cfg(test)]
        if self.test_force_missing_desktop_ocu {
            return None;
        }
        resolve_macos_native_ocu_binary(self.state_dir.as_deref())
    }

    pub(super) async fn mark_ocu_app_state_with_ids(
        &self,
        owner_key: &str,
        req_app: Option<&str>,
        display_name: Option<&str>,
        bundle_id: Option<&str>,
    ) {
        #[cfg_attr(any(not(target_os = "macos"), test), allow(unused_mut))]
        let mut live_display: Option<String> = display_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        #[cfg_attr(any(not(target_os = "macos"), test), allow(unused_mut))]
        let mut live_bundle: Option<String> = bundle_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        #[cfg(all(target_os = "macos", not(test)))]
        {
            for seed in [
                req_app.unwrap_or(""),
                display_name.unwrap_or(""),
                bundle_id.unwrap_or(""),
            ] {
                if !seed.trim().is_empty() {
                    let resolved = macos_resolve_app_aliases_live(seed);
                    if live_display.is_none() {
                        live_display = resolved.unique_display_name;
                    }
                    if live_bundle.is_none() {
                        live_bundle = resolved.unique_bundle_id;
                    }
                }
            }
        }
        self.element_snapshots.lock().await.mark_ocu_identity(
            owner_key,
            req_app,
            live_display.as_deref(),
            live_bundle.as_deref(),
        );
    }

    pub(super) async fn mark_ocu_app_state(&self, owner_key: &str, app: Option<&str>) {
        if let Some(a) = app.map(str::trim).filter(|s| !s.is_empty()) {
            self.mark_ocu_app_state_with_ids(owner_key, Some(a), None, None)
                .await;
        }
    }

    pub(super) async fn mark_ocu_app_state_from_raw(
        &self,
        owner_key: &str,
        req_app: Option<&str>,
        raw_res: &Value,
    ) {
        let parsed = parse_foreground_from_app_state(&extract_mcp_text(raw_res));
        self.mark_ocu_app_state_with_ids(
            owner_key,
            req_app,
            parsed.app.as_deref(),
            parsed.app_id.as_deref(),
        )
        .await;
    }

    pub(super) async fn try_fast_screenshot(
        &self,
        args: &Map<String, Value>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Option<ComputerUseResultPayload> {
        #[cfg(test)]
        {
            let hook = macos_native_screenshot_test_hook_slot().lock().unwrap().clone();
            if let Some(hook) = hook {
                if cancel_rx.has_changed().unwrap_or(false) {
                    return Some(ComputerUseResultPayload::failure("authority_revoked", false));
                }
                if remaining_until(deadline).is_zero() {
                    return Some(ComputerUseResultPayload::failure("deadline_exceeded", true));
                }
                return Some(hook(args));
            }
            let _ = (args, deadline, cancel_rx);
            return None;
        }
        #[cfg(all(target_os = "macos", not(test)))]
        {
            if cancel_rx.has_changed().unwrap_or(false) {
                return Some(ComputerUseResultPayload::failure("authority_revoked", false));
            }
            if Instant::now() >= deadline {
                return Some(ComputerUseResultPayload::failure("deadline_exceeded", true));
            }
            let Some(bin) = self.resolve_macos_native_ocu_binary_for_manager() else {
                return Some(ComputerUseResultPayload::failure(
                    "macos_screenshot_unavailable: verified aiDesk helper not found",
                    false,
                ));
            };
            if !is_macos_aidesk_ocu_binary(&bin) {
                return Some(ComputerUseResultPayload::failure(
                    "macos_screenshot_unavailable: verified aiDesk helper not found",
                    false,
                ));
            }
            let rem_ms = remaining_until(deadline).as_millis().max(1) as u64;
            let mut req = Map::new();
            req.insert("op".to_string(), json!("screenshot"));
            req.insert("timeoutMs".to_string(), json!(rem_ms));
            if let Some(app) = optional_nonempty_str(args, "app") {
                req.insert("app".to_string(), json!(app));
            }
            if let Some(d) = args.get("display").or_else(|| args.get("screen")) {
                req.insert("display".to_string(), d.clone());
            }
            if let Some(region) = args.get("region") {
                req.insert("region".to_string(), region.clone());
            }
            if let Some(fmt) = args.get("imageFormat").and_then(|v| v.as_str()) {
                // aidesk-cu-server encodes jpeg/png via ImageIO; map webp to jpeg before post-processing.
                let mapped_fmt = if fmt.eq_ignore_ascii_case("webp") { "jpeg" } else { fmt };
                req.insert("imageFormat".to_string(), json!(mapped_fmt));
            }
            if let Some(q) = args.get("imageQuality") {
                req.insert("imageQuality".to_string(), q.clone());
            }
            if let Some(mw) = args.get("imageMaxWidth") {
                req.insert("imageMaxWidth".to_string(), mw.clone());
            }
            match AideskCuServerClient::request_with_state_and_instance(
                &self.aidesk_cu_client,
                &bin,
                req,
                deadline,
                cancel_rx,
            )
            .await
            {
                Ok((_instance_id, val)) => Some(
                    finalize_native_screenshot_response(&val, args, deadline, cancel_rx).await,
                ),
                Err(e) if e == "aidesk_cu_server_op_unsupported" || e == "unknown_op" => {
                    Some(ComputerUseResultPayload::failure(
                        format!(
                            "{MACOS_SCREENSHOT_UNSUPPORTED_HELPER_CODE}: installed aiDesk helper does not support native screenshot; upgrade aiDesk helper"
                        ),
                        false,
                    ))
                }
                Err(e) if e == "authority_revoked" => {
                    Some(ComputerUseResultPayload::failure("authority_revoked", false))
                }
                Err(e) if e == "deadline_exceeded" => {
                    Some(ComputerUseResultPayload::failure("deadline_exceeded", true))
                }
                Err(e) => Some(ComputerUseResultPayload::failure(
                    format!("macos_screenshot_failed: {e}"),
                    false,
                )),
            }
        }
        #[cfg(not(any(all(target_os = "macos", not(test)), test)))]
        {
            let _ = (args, deadline, cancel_rx);
            None
        }
    }

    pub(super) async fn preflight_ui_tree_target(
        &self,
        req_app: Option<&str>,
        blocklist: &[String],
        win_fast: Option<WinFastInputSlot<'_>>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<UiTreePreflightOutcome, (String, bool)> {
        if blocklist.is_empty() {
            return Ok(UiTreePreflightOutcome::Allowed {
                canonical_app: req_app.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
            });
        }
        if let Some(matched) = match_blocked_ui_tree_app(&[req_app], blocklist) {
            return Ok(UiTreePreflightOutcome::Blocked(matched));
        }
        #[cfg(test)]
        {
            let _ = (win_fast, deadline, cancel_rx);
            if let Some(override_hook) =
                ui_tree_preflight_override_test_hook_slot().lock().unwrap().clone()
            {
                if let Some(res) = override_hook(req_app) {
                    return res;
                }
            }
            let hook = ui_tree_foreground_test_hook_slot().lock().unwrap().clone();
            if let Some(hook) = hook {
                if let Some((app_opt, app_id_opt)) = hook(req_app) {
                    if let Some(matched) = match_blocked_ui_tree_app(
                        &[req_app, app_opt.as_deref(), app_id_opt.as_deref()],
                        blocklist,
                    ) {
                        return Ok(UiTreePreflightOutcome::Blocked(matched));
                    }
                    let canonical = app_id_opt
                        .or(app_opt)
                        .or_else(|| req_app.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string));
                    return Ok(UiTreePreflightOutcome::Allowed {
                        canonical_app: canonical,
                    });
                }
            }
            return Ok(UiTreePreflightOutcome::Allowed {
                canonical_app: req_app.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
            });
        }
        #[cfg(all(target_os = "macos", not(test)))]
        {
            let _ = win_fast;
            if let Some(target) = req_app.map(str::trim).filter(|s| !s.is_empty()) {
                let resolved = macos_resolve_app_aliases_live(target);
                if let Some(matched) = match_blocked_ui_tree_app(
                    &[
                        Some(target),
                        resolved.unique_display_name.as_deref(),
                        resolved.unique_bundle_id.as_deref(),
                    ],
                    blocklist,
                ) {
                    return Ok(UiTreePreflightOutcome::Blocked(matched));
                }
                let details = query_macos_on_screen_window_details().unwrap_or_default();
                return match resolve_macos_ui_tree_target_from_snapshot(
                    Some(target),
                    None,
                    &details,
                    resolve_macos_bundle_id_for_pid,
                    blocklist,
                ) {
                    Ok(canonical) => Ok(UiTreePreflightOutcome::Allowed {
                        canonical_app: canonical.or(resolved.unique_bundle_id).or_else(|| Some(target.to_string())),
                    }),
                    Err(matched) => Ok(UiTreePreflightOutcome::Blocked(matched)),
                };
            }
            if let Some((fpid, fname, fbid)) = macos_frontmost_application_live() {
                let bundle_id = fbid.or_else(|| resolve_macos_bundle_id_for_pid(fpid));
                return Ok(classify_macos_frontmost_preflight(
                    Some(fname.as_str()),
                    bundle_id.as_deref(),
                    blocklist,
                ));
            }
            if remaining_until(deadline) > Duration::from_millis(50) {
                match probe_macos_lsappinfo_foreground(deadline, cancel_rx).await {
                    Ok(Some(ctx)) => {
                        return Ok(classify_macos_frontmost_preflight(
                            ctx.app.as_deref(),
                            ctx.app_id.as_deref(),
                            blocklist,
                        ));
                    }
                    Ok(None) => {}
                    Err((e, _)) if e == "authority_revoked" => {
                        return Err((e, false));
                    }
                    Err((e, to)) if to || e == "deadline_exceeded" => {
                        return Err(("deadline_exceeded".to_string(), true));
                    }
                    Err(_) => {}
                }
            }
            Ok(classify_macos_frontmost_preflight(None, None, blocklist))
        }
        #[cfg(all(windows, not(test)))]
        {
            let Some(slot) = win_fast else {
                return Ok(UiTreePreflightOutcome::Unverified(
                    "windows_fast_input_unavailable".to_string(),
                ));
            };
            let mut payload = Map::new();
            payload.insert("action".to_string(), json!("foregroundApp"));
            if let Some(target) = req_app.map(str::trim).filter(|s| !s.is_empty()) {
                payload.insert("app".to_string(), json!(target));
            }
            payload.insert(
                "blockedApps".to_string(),
                json!(expand_ui_tree_blocklist_for_platform(blocklist)),
            );
            match WindowsFastInputClient::request_with_slot_inner(
                slot,
                payload,
                false,
                deadline,
                cancel_rx,
            )
            .await
            {
                Ok((id, line)) => match parse_windows_fast_foreground_app_response(&line, id) {
                    Some(Ok(outcome)) => Ok(outcome),
                    Some(Err((err, timed_out))) if timed_out || err == "deadline_exceeded" => {
                        Err((err, true))
                    }
                    Some(Err((err, _))) if err == "authority_revoked" => Err((err, false)),
                    Some(Err((err, _))) => Ok(UiTreePreflightOutcome::Unverified(err)),
                    None => Ok(UiTreePreflightOutcome::Unverified(
                        "windows_foreground_app_invalid_response".to_string(),
                    )),
                },
                Err(DirectInputOutcome::Fatal {
                    error,
                    cancelled,
                    timed_out,
                    ..
                }) => {
                    if cancelled || error == "authority_revoked" {
                        Err(("authority_revoked".to_string(), false))
                    } else if timed_out || error == "deadline_exceeded" {
                        Err(("deadline_exceeded".to_string(), true))
                    } else {
                        Ok(UiTreePreflightOutcome::Unverified(error))
                    }
                }
                Err(DirectInputOutcome::Fallback(reason)) => {
                    Ok(UiTreePreflightOutcome::Unverified(reason))
                }
                Err(DirectInputOutcome::Completed) => Ok(UiTreePreflightOutcome::Unverified(
                    "windows_foreground_app_unexpected_completed".to_string(),
                )),
            }
        }
        #[cfg(all(target_os = "linux", not(test)))]
        {
            let _ = win_fast;
            if req_app.is_none() && remaining_until(deadline) > Duration::from_millis(50) {
                let bound_user = self.configured_bound_user().await;
                if let Ok(ctx) = resolve_linux_desktop_context(false, false, bound_user.as_deref()).await {
                    let path_var = ctx.env.get("PATH").map(|s| s.as_str());
                    if let Some(xprop) = find_in_path_env(path_var, "xprop") {
                        let active_argv = vec!["-root".to_string(), "_NET_ACTIVE_WINDOW".to_string()];
                        let active_out_opt = match run_linux_desktop_cmd_output_bounded(
                            &ctx,
                            &xprop,
                            &active_argv,
                            None,
                            16 * 1024,
                            deadline,
                            cancel_rx,
                        )
                        .await
                        {
                            Ok((true, out, false)) => Some(out),
                            Err((code, _, cancelled)) if cancelled || code == "authority_revoked" => {
                                return Err(("authority_revoked".to_string(), false));
                            }
                            Err((code, timed_out, _)) if timed_out || code == "deadline_exceeded" => {
                                return Err(("deadline_exceeded".to_string(), true));
                            }
                            _ => None,
                        };
                        if let Some(active_out) = active_out_opt {
                            if let Some(win_id) = parse_x11_active_window_id(&active_out) {
                                let pid_argv = vec!["-id".to_string(), win_id, "_NET_WM_PID".to_string()];
                                let pid_out_opt = match run_linux_desktop_cmd_output_bounded(
                                    &ctx,
                                    &xprop,
                                    &pid_argv,
                                    None,
                                    16 * 1024,
                                    deadline,
                                    cancel_rx,
                                )
                                .await
                                {
                                    Ok((true, out, false)) => Some(out),
                                    Err((code, _, cancelled)) if cancelled || code == "authority_revoked" => {
                                        return Err(("authority_revoked".to_string(), false));
                                    }
                                    Err((code, timed_out, _)) if timed_out || code == "deadline_exceeded" => {
                                        return Err(("deadline_exceeded".to_string(), true));
                                    }
                                    _ => None,
                                };
                                if let Some(pid_out) = pid_out_opt {
                                    if let Some(pid) = parse_x11_wm_pid(&pid_out) {
                                        if let Ok(comm) =
                                            tokio::fs::read_to_string(format!("/proc/{pid}/comm")).await
                                        {
                                            let trimmed_comm = comm.trim().to_string();
                                            if let Some(matched) = match_blocked_ui_tree_app(
                                                &[Some(trimmed_comm.as_str())],
                                                blocklist,
                                            ) {
                                                return Ok(UiTreePreflightOutcome::Blocked(matched));
                                            }
                                            if !trimmed_comm.is_empty() {
                                                return Ok(UiTreePreflightOutcome::Allowed {
                                                    canonical_app: Some(trimmed_comm),
                                                });
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Ok(UiTreePreflightOutcome::Allowed {
                canonical_app: req_app.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
            })
        }
        #[cfg(not(any(target_os = "macos", windows, target_os = "linux", test)))]
        {
            let _ = (win_fast, deadline, cancel_rx);
            Ok(UiTreePreflightOutcome::Allowed {
                canonical_app: req_app.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
            })
        }
    }

    pub(super) async fn recover_macos_cg_window_not_found(
        &self,
        owner_key: &str,
        args: &Map<String, Value>,
        ui_tree_blocklist: &[String],
        win_fast_slot: Option<WinFastInputSlot<'_>>,
        ocu_payload: &ComputerUseResultPayload,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Option<ComputerUseResultPayload> {
        #[cfg(not(any(target_os = "macos", test)))]
        {
            let _ = (owner_key, args, ui_tree_blocklist, win_fast_slot, ocu_payload, deadline, cancel_rx);
            return None;
        }
        #[cfg(any(target_os = "macos", test))]
        {
            let err_text = ocu_payload
                .error
                .as_deref()
                .or_else(|| {
                    ocu_payload
                        .content
                        .iter()
                        .find_map(|item| item.get("text").and_then(|v| v.as_str()))
                })
                .unwrap_or("");
            if !is_cg_window_not_found_error(err_text) {
                return None;
            }
            // Strip image switches so try_fast_app_state actually performs the AX probe.
            let mut probe_args = args.clone();
            probe_args.remove("includeImage");
            probe_args.remove("returnStateAfter");
            probe_args.remove("returnSnapshotAfter");
            let ax_err = match self
                .try_fast_app_state(
                    owner_key,
                    &probe_args,
                    ui_tree_blocklist,
                    win_fast_slot,
                    deadline,
                    cancel_rx,
                )
                .await
            {
                Err((e, false)) if is_ui_tree_app_blocked_error(&e) => {
                    return Some(ui_tree_app_blocked_payload(&extract_ui_tree_app_blocked_name(&e)));
                }
                Err((e, false)) if e.contains(MACOS_TARGET_APP_AX_DISABLED_CODE) => e,
                Err((e, timed_out))
                    if e == "authority_revoked" || e == "deadline_exceeded" || timed_out =>
                {
                    return Some(ComputerUseResultPayload::failure(e, timed_out));
                }
                _ => return None,
            };
            let include_img = args.get("includeImage").and_then(|v| v.as_bool()) == Some(true)
                || parse_return_state_after(args, "none").unwrap_or("none") == "snapshot";
            if !include_img {
                return Some(compose_cg_window_not_found_recovery(&ax_err, false, None));
            }
            let mut shot = self.try_fast_screenshot(args, deadline, cancel_rx).await;
            if shot.as_ref().is_some_and(|p| {
                !p.ok && p.error.as_deref().is_some_and(|e| e.contains("window_not_found"))
            }) && args.contains_key("app")
            {
                let mut screen_args = args.clone();
                screen_args.remove("app");
                shot = self
                    .try_fast_screenshot(&screen_args, deadline, cancel_rx)
                    .await;
            }
            Some(compose_cg_window_not_found_recovery(&ax_err, true, shot))
        }
    }

    pub(super) async fn try_fast_list_apps(
        &self,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Option<ComputerUseResultPayload> {
        if cancel_rx.has_changed().unwrap_or(false) || remaining_until(deadline).is_zero() {
            return None;
        }
        #[cfg(test)]
        {
            let hook = macos_cgwindow_list_test_hook_slot().lock().unwrap().clone();
            if let Some(hook) = hook {
                if let Some(text) = hook() {
                    return Some(ComputerUseResultPayload::success(
                        vec![json!({ "type": "text", "text": text })],
                        false,
                    ));
                }
            }
            return None;
        }
        #[cfg(not(test))]
        {
            if native_env_overridden() {
                return None;
            }
            #[cfg(target_os = "macos")]
            {
                let bin = resolve_macos_native_ocu_binary(self.state_dir.as_deref());
                if let Some(ref b) = bin {
                    if is_macos_aidesk_ocu_binary(b)
                        && unsafe { macos_cgevent::AXIsProcessTrusted() == 0 }
                    {
                        let mut req = Map::new();
                        req.insert("op".to_string(), json!("list_apps"));
                        if let Ok(val) = AideskCuServerClient::request_with_state(
                            &self.aidesk_cu_client,
                            b,
                            req,
                            deadline,
                            cancel_rx,
                        )
                        .await
                        {
                            if val.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                                if let Some(text) = val
                                    .get("text")
                                    .and_then(|v| v.as_str())
                                    .filter(|s| !s.trim().is_empty())
                                {
                                    return Some(ComputerUseResultPayload::success(
                                        vec![json!({ "type": "text", "text": text })],
                                        false,
                                    ));
                                }
                            }
                        }
                    }
                }
                if let Some(text) = format_macos_cgwindow_list_apps_live() {
                    return Some(ComputerUseResultPayload::success(
                        vec![json!({ "type": "text", "text": text })],
                        false,
                    ));
                }
            }
            None
        }
    }

    pub(super) async fn try_fast_app_state(
        &self,
        owner_key: &str,
        args: &Map<String, Value>,
        ui_tree_blocklist: &[String],
        win_fast: Option<WinFastInputSlot<'_>>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Option<ComputerUseResultPayload>, (String, bool)> {
        if cancel_rx.has_changed().unwrap_or(false) {
            return Err(("authority_revoked".to_string(), false));
        }
        if remaining_until(deadline).is_zero() {
            return Err(("deadline_exceeded".to_string(), true));
        }
        let req_app = optional_nonempty_str(args, "app").map(str::to_string);
        let preflight_canonical = match self
            .preflight_ui_tree_target(
                req_app.as_deref(),
                ui_tree_blocklist,
                win_fast,
                deadline,
                cancel_rx,
            )
            .await?
        {
            UiTreePreflightOutcome::Allowed { canonical_app } => canonical_app,
            UiTreePreflightOutcome::Blocked(matched) => {
                return Err((format_ui_tree_app_blocked_error(&matched), false));
            }
            UiTreePreflightOutcome::Unverified(reason) => {
                return Err((
                    format!("{UI_TREE_TARGET_UNVERIFIED_ERROR_PREFIX}:{reason}"),
                    false,
                ));
            }
        };
        let req_app = preflight_canonical.or(req_app);
        let include_image = args.get("includeImage").and_then(|v| v.as_bool()) == Some(true)
            || parse_return_state_after(args, "none").unwrap_or("none") == "snapshot";
        if include_image {
            return Ok(None);
        }
        let max_nodes = clamp_i64(
            args.get("maxNodes"),
            COMPUTER_USE_STATE_DEFAULT_MAX_NODES,
            1,
            COMPUTER_USE_STATE_MAX_NODES,
        ) as usize;
        let max_depth = clamp_i64(
            args.get("maxDepth"),
            COMPUTER_USE_STATE_DEFAULT_MAX_DEPTH,
            1,
            COMPUTER_USE_STATE_MAX_DEPTH,
        ) as usize;

        #[cfg(test)]
        {
            let _ = win_fast;
            let hook = macos_native_ax_test_hook_slot().lock().unwrap().clone();
            if let Some(hook) = hook {
                match hook(req_app.as_deref(), max_nodes, max_depth) {
                    TestNativeAxResult::Ok(out) => {
                        if out.element_count == 0 {
                            return Ok(None);
                        }
                        let helper_instance_id = test_native_helper_instance_id();
                        let mut store = self.element_snapshots.lock().await;
                        let gen = store.alloc_generation();
                        let snapshot_id = store.insert_native_snapshot(
                            owner_key,
                            Some(out.app.as_str()),
                            out.app_id.as_deref(),
                            req_app.as_deref(),
                            helper_instance_id,
                            ElementTreeSnapshot::TestNative {
                                pid: out.pid,
                                generation: gen,
                                len: out.element_count,
                            },
                        );
                        return Ok(Some(ComputerUseResultPayload::success(
                            vec![json!({ "type": "text", "text": inject_snapshot_id_into_tree_text(&out.text, &snapshot_id) })],
                            out.truncated,
                        )));
                    }
                    TestNativeAxResult::Fallback(_) => return Ok(None),
                    TestNativeAxResult::Fatal { error, timed_out } => {
                        return Err((error, timed_out));
                    }
                }
            }
            return Ok(None);
        }
        #[cfg(not(test))]
        {
            if native_env_overridden() {
                return Ok(None);
            }
            #[cfg(target_os = "macos")]
            {
                let _ = win_fast;
                // Resolve canonical non-AX target once so both in-process AX and delegated
                // aidesk-cu-server operate on the exact validated identity (never re-picking foreground).
                let front_snapshot = if req_app.is_none() {
                    macos_frontmost_application_live()
                } else {
                    None
                };
                let details_snapshot = query_macos_on_screen_window_details().unwrap_or_default();
                let canonical_target = match resolve_macos_ui_tree_target_from_snapshot(
                    req_app.as_deref(),
                    front_snapshot,
                    &details_snapshot,
                    resolve_macos_bundle_id_for_pid,
                    ui_tree_blocklist,
                ) {
                    Ok(t) => ensure_macos_canonical_target_for_blocklist(t, ui_tree_blocklist)?,
                    Err(matched) => {
                        return Err((format_ui_tree_app_blocked_error(&matched), false));
                    }
                };
                // 1. If imcodes-edge itself holds Accessibility trust, run batched AX in-process!
                if unsafe { macos_cgevent::AXIsProcessTrusted() != 0 } {
                    let cancel_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
                    let task_cancel = Arc::clone(&cancel_flag);
                    let req_app_owned = canonical_target.clone().or_else(|| req_app.clone());
                    let blocklist_owned = ui_tree_blocklist.to_vec();
                    let mut handle = tokio::task::spawn_blocking(move || {
                        macos_native_ax_tree_blocking(
                            req_app_owned.as_deref(),
                            &blocklist_owned,
                            max_nodes,
                            max_depth,
                            deadline,
                            &task_cancel,
                        )
                    });
                    let joined = tokio::select! {
                        _ = wait_cancel_changed(cancel_rx) => {
                            cancel_flag.store(true, std::sync::atomic::Ordering::Release);
                            return Err(("authority_revoked".to_string(), false));
                        }
                        _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
                            cancel_flag.store(true, std::sync::atomic::Ordering::Release);
                            return Err(("deadline_exceeded".to_string(), true));
                        }
                        res = &mut handle => res,
                    };
                    match joined {
                        Ok(Ok(capture)) => {
                            if capture.elements.is_empty() {
                                return Ok(None);
                            }
                            let mut store = self.element_snapshots.lock().await;
                            let gen = store.alloc_generation();
                            let mut live_bundle = capture.app_id.clone();
                            let mut live_display = Some(capture.app.clone());
                            for seed in [capture.app.as_str(), req_app.as_deref().unwrap_or("")] {
                                if !seed.trim().is_empty() {
                                    let resolved = macos_resolve_app_aliases_live(seed);
                                    if live_bundle.is_none() {
                                        live_bundle = resolved.unique_bundle_id;
                                    }
                                    if live_display.as_deref().is_some_and(|d| NativeElementSnapshotStore::looks_like_bundle_id(&NativeElementSnapshotStore::normalize_bundle_id(d))) {
                                        if let Some(dn) = resolved.unique_display_name {
                                            live_display = Some(dn);
                                        }
                                    }
                                }
                            }
                            let snapshot_id = store.insert_native_snapshot(
                                owner_key,
                                live_display.as_deref(),
                                live_bundle.as_deref(),
                                req_app.as_deref(),
                                0,
                                ElementTreeSnapshot::MacosInProcess {
                                    pid: capture.pid,
                                    proc_path: capture.proc_path,
                                    start_time: capture.start_time,
                                    generation: gen,
                                    elements: capture.elements,
                                },
                            );
                            return Ok(Some(ComputerUseResultPayload::success(
                                vec![json!({ "type": "text", "text": inject_snapshot_id_into_tree_text(&capture.text, &snapshot_id) })],
                                capture.truncated,
                            )));
                        }
                        Ok(Err(NativeAxRunError::Fatal { error, timed_out, .. })) => {
                            return Err((error, timed_out));
                        }
                        Ok(Err(NativeAxRunError::Fallback(_))) | Err(_) => {}
                    }
                }
                // 2. Otherwise delegate to verified signed aiDesk.to app bundle (`--aidesk-cu-server`).
                if let Some(bin) = self.resolve_macos_native_ocu_binary_for_manager() {
                    if is_macos_aidesk_ocu_binary(&bin) {
                        let rem_ms = remaining_until(deadline).as_millis().max(1) as u64;
                        let mut req = Map::new();
                        req.insert("op".to_string(), json!("ax_tree"));
                        if let Some(ref ca) = canonical_target {
                            req.insert("app".to_string(), json!(ca));
                        } else if let Some(ref ra) = req_app {
                            req.insert("app".to_string(), json!(ra));
                        }
                        req.insert("maxNodes".to_string(), json!(max_nodes));
                        req.insert("maxDepth".to_string(), json!(max_depth));
                        req.insert("timeoutMs".to_string(), json!(rem_ms));
                        match AideskCuServerClient::request_with_state_and_instance(
                            &self.aidesk_cu_client,
                            &bin,
                            req,
                            deadline,
                            cancel_rx,
                        )
                        .await
                        {
                            Ok((instance_id, val)) => {
                                if val.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                                    let len = val
                                        .get("count")
                                        .and_then(|v| v.as_u64())
                                        .unwrap_or(0)
                                        as usize;
                                    if len == 0 {
                                        return Ok(None);
                                    }
                                    if let Some(text) = val.get("text").and_then(|v| v.as_str()) {
                                        let pid = val.get("pid").and_then(|v| v.as_i64()).unwrap_or(0);
                                        let gen = val
                                            .get("generation")
                                            .and_then(|v| v.as_u64())
                                            .unwrap_or(0);
                                        let trunc = val
                                            .get("truncated")
                                            .and_then(|v| v.as_bool())
                                            == Some(true);
                                        let app_name = val
                                            .get("app")
                                            .and_then(|v| v.as_str())
                                            .filter(|s| !s.is_empty())
                                            .map(str::to_string)
                                            .or_else(|| req_app.clone())
                                            .unwrap_or_default();
                                        let mut live_bundle = val
                                            .get("appId")
                                            .and_then(|v| v.as_str())
                                            .map(str::trim)
                                            .filter(|s| !s.is_empty())
                                            .map(str::to_string);
                                        let mut live_display = (!app_name.is_empty()).then_some(app_name.clone());
                                        for seed in [app_name.as_str(), req_app.as_deref().unwrap_or("")] {
                                            if !seed.trim().is_empty() {
                                                let resolved = macos_resolve_app_aliases_live(seed);
                                                if live_bundle.is_none() {
                                                    live_bundle = resolved.unique_bundle_id;
                                                }
                                                if live_display.as_deref().is_some_and(|d| NativeElementSnapshotStore::looks_like_bundle_id(&NativeElementSnapshotStore::normalize_bundle_id(d))) {
                                                    if let Some(dn) = resolved.unique_display_name {
                                                        live_display = Some(dn);
                                                    }
                                                }
                                            }
                                        }
                                        let mut store = self.element_snapshots.lock().await;
                                        let snapshot_id = store.insert_native_snapshot(
                                            owner_key,
                                            live_display.as_deref(),
                                            live_bundle.as_deref(),
                                            req_app.as_deref(),
                                            instance_id,
                                            ElementTreeSnapshot::AideskServer {
                                                pid,
                                                generation: gen,
                                                len,
                                            },
                                        );
                                        return Ok(Some(ComputerUseResultPayload::success(
                                            vec![json!({ "type": "text", "text": inject_snapshot_id_into_tree_text(text, &snapshot_id) })],
                                            trunc,
                                        )));
                                    }
                                } else if val.get("timedOut").and_then(|v| v.as_bool()) == Some(true)
                                    || val.get("code").and_then(|v| v.as_str()) == Some("deadline_exceeded")
                                {
                                    return Err(("deadline_exceeded".to_string(), true));
                                } else if val.get("code").and_then(|v| v.as_str())
                                    == Some(MACOS_TARGET_APP_AX_DISABLED_CODE)
                                {
                                    return Err((
                                        format_aidesk_cu_server_ax_disabled_error(
                                            &val,
                                            req_app.as_deref(),
                                        ),
                                        false,
                                    ));
                                }
                            }
                            Err(e) if e == "authority_revoked" => {
                                return Err(("authority_revoked".to_string(), false));
                            }
                            Err(e) if e == "deadline_exceeded" => {
                                return Err(("deadline_exceeded".to_string(), true));
                            }
                            Err(_) => {}
                        }
                    }
                }
                Ok(None)
            }
            #[cfg(all(windows, not(test)))]
            {
                if let Some(slot) = win_fast {
                    let mut payload = Map::new();
                    payload.insert("action".to_string(), json!("uiaTree"));
                    if let Some(ref ra) = req_app {
                        payload.insert("app".to_string(), json!(ra));
                    }
                    payload.insert(
                        "blockedApps".to_string(),
                        json!(expand_ui_tree_blocklist_for_platform(ui_tree_blocklist)),
                    );
                    payload.insert("maxNodes".to_string(), json!(max_nodes));
                    payload.insert("maxDepth".to_string(), json!(max_depth));
                    match WindowsFastInputClient::request_with_slot_and_instance(
                        slot,
                        payload,
                        false,
                        deadline,
                        cancel_rx,
                    )
                    .await
                    {
                        Ok((instance_id, id, line)) => match parse_windows_fast_uia_tree_response(&line, id) {
                            Some(Ok(tree)) => {
                                if tree.count == 0 {
                                    return Ok(None);
                                }
                                let app_name = tree
                                    .app
                                    .clone()
                                    .or_else(|| req_app.clone());
                                let mut store = self.element_snapshots.lock().await;
                                let snapshot_id = store.insert_native_snapshot(
                                    owner_key,
                                    app_name.as_deref(),
                                    None,
                                    req_app.as_deref(),
                                    instance_id,
                                    ElementTreeSnapshot::WindowsUia {
                                        pid: tree.pid,
                                        generation: tree.generation,
                                        len: tree.count,
                                    },
                                );
                                return Ok(Some(ComputerUseResultPayload::success(
                                    vec![json!({ "type": "text", "text": inject_snapshot_id_into_tree_text(&tree.text, &snapshot_id) })],
                                    tree.truncated,
                                )));
                            }
                            Some(Err((err, timed_out))) => {
                                if is_ui_tree_app_blocked_error(&err) {
                                    return Err((err, false));
                                }
                                if timed_out || err == "deadline_exceeded" {
                                    return Err((err, true));
                                }
                            }
                            None => {}
                        },
                        Err(DirectInputOutcome::Fatal {
                            error,
                            timed_out,
                            ..
                        }) => {
                            return Err((error, timed_out));
                        }
                        Err(DirectInputOutcome::Fallback(_)) | Err(DirectInputOutcome::Completed) => {}
                    }
                }
                Ok(None)
            }
            #[cfg(not(any(target_os = "macos", all(windows, not(test)))))]
            {
                let _ = (win_fast, req_app, max_nodes, max_depth, owner_key);
                Ok(None)
            }
        }
    }

    pub(super) async fn try_fast_element_index_action(
        &self,
        owner_key: &str,
        tool: &str,
        args: &Map<String, Value>,
        #[cfg_attr(not(all(windows, not(test))), allow(unused_variables))]
        win_fast: Option<WinFastInputSlot<'_>>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Option<Result<FastElementActionResult, (String, bool)>> {
        let idx_val = args.get("element_index").filter(|v| !v.is_null())?;
        if !matches!(
            tool,
            "click" | "set_value" | "perform_secondary_action" | "scroll"
        ) {
            return None;
        }
        let app_name = optional_nonempty_str(args, "app");
        let Some(snapshot_id) = optional_nonempty_str(args, "snapshotId") else {
            if let Some(err) = self
                .element_snapshots
                .lock()
                .await
                .unpinned_element_index_rejection(owner_key, app_name)
            {
                return Some(Err((err, false)));
            }
            // Compatibility calls confirmed against an active OCU read (with no un-superseded
            // native snapshot ambiguity) stay on the OCU index path.
            return None;
        };
        if !snapshot_id.starts_with("native_") {
            return Some(Err(("element_index_stale:missing_snapshot".to_string(), false)));
        }
        let snap_action = if tool == "scroll" {
            "element_frame"
        } else {
            tool
        };
        let Some(elem_idx) = idx_val
            .as_i64()
            .filter(|&i| i >= 0)
            .and_then(|i| usize::try_from(i).ok())
        else {
            return Some(Err(("invalid_element_index".to_string(), false)));
        };
        let set_val_owned = optional_nonempty_str(args, "value")
            .or_else(|| args.get("value").and_then(|v| v.as_str()))
            .map(str::to_string);

        #[cfg(not(any(target_os = "macos", all(windows, not(test)), test)))]
        {
            let _ = (&snap_action, elem_idx, &set_val_owned, deadline, cancel_rx);
            let guard = self.element_snapshots.lock().await;
            return match guard.resolve_native_snapshot(snapshot_id, owner_key, app_name) {
                Ok(_) => None,
                Err(code) => Some(Err((code.to_string(), false))),
            };
        }

        #[cfg(any(target_os = "macos", all(windows, not(test)), test))]
        {
        enum ResolvedSnapshotTarget {
            #[cfg(target_os = "macos")]
            MacosInProcess {
                pid: i64,
                proc_path: Option<String>,
                start_time: Option<(u64, i64)>,
                el: CfOwned,
            },
            #[cfg(target_os = "macos")]
            AideskServer {
                pid: i64,
                generation: u64,
                helper_instance_id: u64,
            },
            #[cfg(all(windows, not(test)))]
            WindowsUia {
                pid: u32,
                generation: u64,
                helper_instance_id: u64,
            },
            #[cfg(test)]
            TestNative {
                pid: i64,
                generation: u64,
                helper_instance_id: u64,
            },
        }

        let target = {
            let guard = self.element_snapshots.lock().await;
            let stored = match guard.resolve_native_snapshot(snapshot_id, owner_key, app_name) {
                Ok(s) => s,
                Err(code) => return Some(Err((code.to_string(), false))),
            };
            let helper_instance_id = stored.helper_instance_id;
            match &stored.kind {
                ElementTreeSnapshot::OcuMcp => return None,
                #[cfg(target_os = "macos")]
                ElementTreeSnapshot::MacosInProcess {
                    pid,
                    proc_path,
                    start_time,
                    elements,
                    ..
                } => {
                    if elem_idx >= elements.len() {
                        return Some(Err(("element_index_out_of_range".to_string(), false)));
                    }
                    ResolvedSnapshotTarget::MacosInProcess {
                        pid: *pid,
                        proc_path: proc_path.clone(),
                        start_time: *start_time,
                        el: elements[elem_idx].el.clone(),
                    }
                }
                #[cfg(target_os = "macos")]
                ElementTreeSnapshot::AideskServer {
                    pid,
                    generation,
                    len,
                } => {
                    if elem_idx >= *len {
                        return Some(Err(("element_index_out_of_range".to_string(), false)));
                    }
                    ResolvedSnapshotTarget::AideskServer {
                        pid: *pid,
                        generation: *generation,
                        helper_instance_id,
                    }
                }
                #[cfg(all(windows, not(test)))]
                ElementTreeSnapshot::WindowsUia {
                    pid,
                    generation,
                    len,
                } => {
                    if elem_idx >= *len {
                        return Some(Err(("element_index_out_of_range".to_string(), false)));
                    }
                    ResolvedSnapshotTarget::WindowsUia {
                        pid: *pid,
                        generation: *generation,
                        helper_instance_id,
                    }
                }
                #[cfg(all(windows, test))]
                ElementTreeSnapshot::WindowsUia { .. } => return None,
                #[cfg(test)]
                ElementTreeSnapshot::TestNative {
                    pid,
                    generation,
                    len,
                } => {
                    if elem_idx >= *len {
                        return Some(Err(("element_index_out_of_range".to_string(), false)));
                    }
                    ResolvedSnapshotTarget::TestNative {
                        pid: *pid,
                        generation: *generation,
                        helper_instance_id,
                    }
                }
            }
        };

        if cancel_rx.has_changed().unwrap_or(false) {
            return Some(Err(("authority_revoked".to_string(), false)));
        }
        if remaining_until(deadline).is_zero() {
            return Some(Err(("deadline_exceeded".to_string(), true)));
        }

        match target {
            #[cfg(test)]
            ResolvedSnapshotTarget::TestNative {
                pid,
                generation,
                helper_instance_id,
            } => {
                if helper_instance_id != test_native_helper_instance_id() {
                    return Some(Err((
                        "element_index_stale:helper_restarted".to_string(),
                        false,
                    )));
                }
                let hook = macos_native_elem_action_test_hook_slot()
                    .lock()
                    .unwrap()
                    .clone();
                let Some(f) = hook else {
                    return Some(Err(("native_element_action_unavailable".to_string(), false)));
                };
                match f(pid, generation, elem_idx, snap_action, set_val_owned.as_deref()) {
                    Ok(Some((x, y))) => Some(Ok(FastElementActionResult::RewriteScroll { x, y })),
                    Ok(None) => Some(Ok(FastElementActionResult::Completed)),
                    Err(e) => Some(Err((e, false))),
                }
            }
            #[cfg(target_os = "macos")]
            ResolvedSnapshotTarget::MacosInProcess {
                pid,
                proc_path,
                start_time,
                el,
            } => {
                let action_str = snap_action.to_string();
                let cancel_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
                let task_cancel = Arc::clone(&cancel_flag);
                let mut handle = tokio::task::spawn_blocking(move || {
                    macos_native_element_action_blocking(
                        &el,
                        pid,
                        proc_path.as_deref(),
                        start_time,
                        &action_str,
                        set_val_owned.as_deref(),
                        deadline,
                        &task_cancel,
                    )
                });
                let res = tokio::select! {
                    _ = wait_cancel_changed(cancel_rx) => {
                        cancel_flag.store(true, std::sync::atomic::Ordering::Release);
                        return Some(Err(("authority_revoked".to_string(), false)));
                    }
                    _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
                        cancel_flag.store(true, std::sync::atomic::Ordering::Release);
                        return Some(Err(("deadline_exceeded".to_string(), true)));
                    }
                    res = &mut handle => res,
                };
                match res {
                    Ok(Ok(Some((x, y)))) => {
                        Some(Ok(FastElementActionResult::RewriteScroll { x, y }))
                    }
                    Ok(Ok(None)) => Some(Ok(FastElementActionResult::Completed)),
                    Ok(Err((e, timed_out))) => Some(Err((e, timed_out))),
                    Err(_) => Some(Err(("native_element_action_panicked".to_string(), false))),
                }
            }
            #[cfg(target_os = "macos")]
            ResolvedSnapshotTarget::AideskServer {
                pid,
                generation,
                helper_instance_id,
            } => {
                let live_instance = AideskCuServerClient::active_instance_id(&self.aidesk_cu_client).await;
                if live_instance != Some(helper_instance_id) {
                    return Some(Err((
                        "element_index_stale:helper_restarted".to_string(),
                        false,
                    )));
                }
                let Some(bin) = self.resolve_macos_native_ocu_binary_for_manager() else {
                    return Some(Err(("aidesk_cu_binary_missing".to_string(), false)));
                };
                let rem_ms = remaining_until(deadline).as_millis().max(1) as u64;
                let mut req = Map::new();
                req.insert("op".to_string(), json!("element_action"));
                req.insert("action".to_string(), json!(snap_action));
                req.insert("generation".to_string(), json!(generation));
                req.insert("pid".to_string(), json!(pid));
                req.insert("elementIndex".to_string(), json!(elem_idx));
                req.insert("timeoutMs".to_string(), json!(rem_ms));
                if let Some(ref v) = set_val_owned {
                    req.insert("value".to_string(), json!(v));
                }
                match AideskCuServerClient::request_with_state_and_instance(
                    &self.aidesk_cu_client,
                    &bin,
                    req,
                    deadline,
                    cancel_rx,
                )
                .await
                {
                    Ok((resp_instance, val)) => {
                        if resp_instance != helper_instance_id {
                            return Some(Err((
                                "element_index_stale:helper_restarted".to_string(),
                                false,
                            )));
                        }
                        if val.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                            if snap_action == "element_frame" {
                                if let (Some(x), Some(y)) = (
                                    val.get("x").and_then(|v| v.as_f64()),
                                    val.get("y").and_then(|v| v.as_f64()),
                                ) {
                                    Some(Ok(FastElementActionResult::RewriteScroll { x, y }))
                                } else {
                                    Some(Err(("ax_frame_unavailable".to_string(), false)))
                                }
                            } else {
                                Some(Ok(FastElementActionResult::Completed))
                            }
                        } else {
                            let code = val
                                .get("code")
                                .and_then(|v| v.as_str())
                                .unwrap_or("element_action_failed")
                                .to_string();
                            let timed_out = val.get("timedOut").and_then(|v| v.as_bool()) == Some(true)
                                || code == "deadline_exceeded";
                            Some(Err((code, timed_out)))
                        }
                    }
                    Err(e) => Some(Err((e.clone(), e == "deadline_exceeded"))),
                }
            }
            #[cfg(all(windows, not(test)))]
            ResolvedSnapshotTarget::WindowsUia {
                pid,
                generation,
                helper_instance_id,
            } => {
                let Some(slot) = win_fast else {
                    return Some(Err(("windows_fast_input_slot_missing".to_string(), false)));
                };
                if WindowsFastInputClient::active_instance_id(slot).await != Some(helper_instance_id) {
                    return Some(Err((
                        "element_index_stale:helper_restarted".to_string(),
                        false,
                    )));
                }
                let mut payload = Map::new();
                payload.insert("action".to_string(), json!("uiaElementAction"));
                payload.insert("elementAction".to_string(), json!(snap_action));
                payload.insert("generation".to_string(), json!(generation));
                payload.insert("pid".to_string(), json!(pid));
                payload.insert("elementIndex".to_string(), json!(elem_idx));
                if let Some(ref v) = set_val_owned {
                    payload.insert(
                        "valueB64".to_string(),
                        json!(BASE64_STANDARD.encode(v.as_bytes())),
                    );
                }
                match WindowsFastInputClient::request_with_slot_and_instance(
                    slot,
                    payload,
                    snap_action != "element_frame",
                    deadline,
                    cancel_rx,
                )
                .await
                {
                    Ok((resp_instance, _, line)) => {
                        if resp_instance != helper_instance_id {
                            return Some(Err((
                                "element_index_stale:helper_restarted".to_string(),
                                false,
                            )));
                        }
                        let Ok(val) = serde_json::from_str::<Value>(&line) else {
                            return Some(Err(("windows_uia_action_parse_failed".to_string(), false)));
                        };
                        if val.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                            let code = val.get("code").and_then(|v| v.as_str()).unwrap_or("");
                            if snap_action == "element_frame" || code == "use_frame" {
                                let Some((x, y)) = val
                                    .get("x")
                                    .and_then(|v| v.as_f64())
                                    .zip(val.get("y").and_then(|v| v.as_f64()))
                                else {
                                    return Some(Err(("uia_frame_unavailable".to_string(), false)));
                                };
                                if snap_action == "element_frame" {
                                    return Some(Ok(FastElementActionResult::RewriteScroll { x, y }));
                                }
                                let hwnd = val.get("hwnd").and_then(|v| v.as_i64()).unwrap_or(0);
                                if hwnd == 0 {
                                    return Some(Err(("uia_window_handle_missing".to_string(), false)));
                                }
                                // Click / secondary action using snapshot HWND & screen coordinates with occlusion check
                                let mut click_payload = Map::new();
                                click_payload.insert("action".to_string(), json!("clickScreen"));
                                click_payload.insert("hwnd".to_string(), json!(hwnd));
                                click_payload.insert("x".to_string(), json!(x));
                                click_payload.insert("y".to_string(), json!(y));
                                click_payload.insert(
                                    "button".to_string(),
                                    json!(if snap_action == "perform_secondary_action" {
                                        "right"
                                    } else {
                                        "left"
                                    }),
                                );
                                click_payload.insert("clickCount".to_string(), json!(1));
                                click_payload.insert("smooth".to_string(), json!(false));
                                match WindowsFastInputClient::request_with_slot(
                                    slot,
                                    click_payload,
                                    deadline,
                                    cancel_rx,
                                )
                                .await
                                {
                                    DirectInputOutcome::Completed => {
                                        Some(Ok(FastElementActionResult::Completed))
                                    }
                                    DirectInputOutcome::Fatal {
                                        error,
                                        timed_out,
                                        ..
                                    } => Some(Err((error, timed_out))),
                                    DirectInputOutcome::Fallback(code) => Some(Err((code, false))),
                                }
                            } else {
                                Some(Ok(FastElementActionResult::Completed))
                            }
                        } else {
                            let code = val
                                .get("code")
                                .and_then(|v| v.as_str())
                                .unwrap_or("uia_element_action_failed")
                                .to_string();
                            Some(Err((code, false)))
                        }
                    }
                    Err(DirectInputOutcome::Fatal {
                        error,
                        timed_out,
                        ..
                    }) => Some(Err((error, timed_out))),
                    Err(DirectInputOutcome::Fallback(c)) => Some(Err((c, false))),
                    Err(DirectInputOutcome::Completed) => {
                        Some(Ok(FastElementActionResult::Completed))
                    }
                }
            }
        }
        }
    }
}

pub struct ComputerUseManager {
    pub(super) shell_sem: Arc<Semaphore>,
    pub(super) cancel_tx: watch::Sender<u64>,
    pub(super) browsers: Arc<Mutex<HashMap<String, Arc<Mutex<BrowserController>>>>>,
    pub(super) browser_order: Arc<Mutex<Vec<String>>>,
    pub(super) browser_cleanups: BrowserCleanupTracker,
    pub(super) desktop_exec_lock: Arc<Mutex<()>>,
    pub(super) ocu_client: Arc<Mutex<Option<OcuMcpClient>>>,
    #[cfg(all(windows, not(test)))]
    pub(super) win_fast_input_client: Arc<Mutex<Option<SessionBoundClient<WindowsFastInputClient>>>>,
    #[cfg(target_os = "macos")]
    pub(super) aidesk_cu_client: Arc<Mutex<AideskCuClientState>>,
    pub(super) element_snapshots: Arc<Mutex<NativeElementSnapshotStore>>,
    pub(super) ocu_provision_lock: Arc<Mutex<()>>,
    pub(super) unlock_mutex: Arc<Mutex<()>>,
    pub(super) state_dir: Option<PathBuf>,
    pub(super) cred_shared: Option<Arc<Mutex<ControlledNodeCredential>>>,
    pub(super) remote_desktop_bridge: Option<Arc<dyn RemoteDesktopBridge>>,
    pub(super) kvm_plugin: Option<Arc<KvmPlugin>>,
    pub(super) linux_a11y_coord: Arc<LinuxDesktopA11yCoordination>,
    #[cfg(test)]
    pub(super) test_allow_headless_linux_ocu: bool,
    #[cfg(test)]
    pub(crate) test_force_missing_desktop_ocu: bool,
    #[cfg(test)]
    pub(super) test_unlock_backend: Option<Arc<dyn TestUnlockBackend>>,
}

pub(super) struct ActiveDesktopOpGuard {
    pub(super) _read_guard: OwnedRwLockReadGuard<()>,
}

pub(super) async fn acquire_desktop_op_guard(
    coord: &Arc<LinuxDesktopA11yCoordination>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<ActiveDesktopOpGuard, (&'static str, String)> {
    tokio::select! {
        _ = wait_cancel_changed(cancel_rx) => {
            Err(("authority_revoked", "authority_revoked".to_string()))
        }
        res = tokio::time::timeout_at(
            tokio::time::Instant::from_std(deadline),
            Arc::clone(&coord.desktop_op_gate).read_owned(),
        ) => {
            match res {
                Ok(guard) => Ok(ActiveDesktopOpGuard { _read_guard: guard }),
                Err(_) => Err(("timeout", "linux_desktop_restarting_timeout".to_string())),
            }
        }
    }
}

impl Default for ComputerUseManager {
    fn default() -> Self {
        Self::new()
    }
}

