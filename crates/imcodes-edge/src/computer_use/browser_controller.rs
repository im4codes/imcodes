use super::*;

impl BrowserController {
    pub(super) fn take_cleanup_state(&mut self) -> BrowserCleanupState {
        let mut state = BrowserCleanupState {
            child: self.child.take(),
            user_data_dir: self.user_data_dir.take(),
            client: self.client.take(),
            cdp_http_endpoint: self.cdp_http_endpoint.take(),
            created_target_id: self.created_target_id.take(),
        };
        state.kill_local_sync();
        state
    }

    pub(super) async fn close_within(
        &mut self,
        deadline: Instant,
        cleanup_tracker: &BrowserCleanupTracker,
    ) -> Result<(), (String, bool)> {
        let owned_browser = self.child.is_some();
        if let Some(client) = self.client.as_ref() {
            let rem = remaining_until(deadline);
            if rem.is_zero() {
                if owned_browser {
                    let state = self.take_cleanup_state();
                    cleanup_tracker.spawn(state);
                }
                return Err(("browser_timeout".to_string(), true));
            }
            if owned_browser {
                if tokio::time::timeout_at(
                    tokio::time::Instant::from_std(deadline),
                    client.call("Browser.close", json!({}), rem.min(Duration::from_millis(800))),
                )
                .await
                .is_err()
                {
                    let state = self.take_cleanup_state();
                    cleanup_tracker.spawn(state);
                    return Err(("browser_timeout".to_string(), true));
                }
            } else if let Some(ref target_id) = self.created_target_id {
                let cdp_res = tokio::time::timeout_at(
                    tokio::time::Instant::from_std(deadline),
                    client.call(
                        "Target.closeTarget",
                        json!({ "targetId": target_id }),
                        rem.min(Duration::from_millis(500)),
                    ),
                )
                .await;
                let closed_via_cdp = cdp_res.as_ref().is_ok_and(|r| r.is_ok());
                let cdp_timed_out = cdp_res.is_err()
                    || cdp_res
                        .as_ref()
                        .is_ok_and(|r| r.as_ref().is_err_and(|e| e.contains("timeout")));
                if cdp_res.is_err() {
                    // Deadline expired while waiting on external Target.closeTarget; keep controller
                    // state intact so the caller gets timedOut=true and can retry cleanly.
                    return Err(("browser_timeout".to_string(), true));
                }
                if !closed_via_cdp {
                    let Some(ref base) = self.cdp_http_endpoint else {
                        return Err(("browser_close_failed".to_string(), false));
                    };
                    if let Err((err, http_timed_out)) =
                        close_external_target_http(base, target_id, deadline).await
                    {
                        if http_timed_out || cdp_timed_out {
                            return Err(("browser_timeout".to_string(), true));
                        }
                        return Err((err, false));
                    }
                }
            }
            if let Some(client) = self.client.take() {
                client.close();
            }
        } else if !owned_browser {
            if let Some(ref target_id) = self.created_target_id {
                let Some(ref base) = self.cdp_http_endpoint else {
                    return Err(("browser_close_failed".to_string(), false));
                };
                // Even if the CDP WebSocket dropped earlier (`browser_snapshot` cleared `self.client`),
                // we still close our created page target via `/json/close/{targetId}` and preserve
                // target ownership on failure/timeout for retry.
                close_external_target_http(base, target_id, deadline).await?;
            }
        }
        self.created_target_id = None;
        self.cdp_http_endpoint = None;
        if let Some(mut handle) = self.child.take() {
            handle.kill();
        }
        if let Some(dir) = self.user_data_dir.take() {
            if let Err(err) = remove_browser_profile_dir_retry(&dir, Some(deadline)).await {
                if err == "browser_timeout" {
                    self.user_data_dir = Some(dir);
                    return Err(("browser_timeout".to_string(), true));
                }
            }
        }
        Ok(())
    }

    pub(super) async fn run(
        &mut self,
        tool: &str,
        args: &Map<String, Value>,
        deadline: Instant,
        bound_user: Option<&str>,
        cleanup_tracker: &BrowserCleanupTracker,
        mut cancel_rx: watch::Receiver<u64>,
    ) -> ComputerUseResultPayload {
        if tool == "browser_snapshot" {
            let live = self.client.as_ref().is_some_and(CdpClient::is_alive);
            if !live {
                self.client = None;
                return ComputerUseResultPayload::failure("browser_session_not_open", false);
            }
            let snap_fut = self.snapshot(args, deadline);
            return tokio::select! {
                res = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), snap_fut) => {
                    match res {
                        Ok(Ok(payload)) => payload,
                        Ok(Err(err)) => {
                            let timed_out = err.contains("timeout");
                            ComputerUseResultPayload::failure(err, timed_out)
                        }
                        Err(_) => ComputerUseResultPayload::failure("browser_timeout", true),
                    }
                }
                _ = wait_cancel_changed(&mut cancel_rx) => {
                    ComputerUseResultPayload::failure("authority_revoked", false)
                }
            };
        }

        let started_unopened = self.client.is_none();
        if tool == "browser_batch" {
            if self.client.as_ref().is_some_and(|c| !c.is_alive()) {
                let state = self.take_cleanup_state();
                cleanup_tracker.spawn(state);
            }
            if self.client.is_none() {
                let start_fut = self.start_or_attach(args, deadline, bound_user, cleanup_tracker);
                let init_res = tokio::select! {
                    res = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), start_fut) => res,
                    _ = wait_cancel_changed(&mut cancel_rx) => {
                        let state = self.take_cleanup_state();
                        cleanup_tracker.spawn(state);
                        return ComputerUseResultPayload::failure("authority_revoked", false);
                    }
                };
                match init_res {
                    Ok(Ok(())) => {}
                    Ok(Err(err)) => {
                        let is_timeout = err.contains("timeout");
                        let state = self.take_cleanup_state();
                        cleanup_tracker.spawn(state);
                        return ComputerUseResultPayload::failure(err, is_timeout);
                    }
                    Err(_) => {
                        let state = self.take_cleanup_state();
                        cleanup_tracker.spawn(state);
                        return ComputerUseResultPayload::failure("browser_timeout", true);
                    }
                }
            }
            let (payload, cancelled) = self.run_browser_batch(args, deadline, &mut cancel_rx).await;
            if cancelled {
                let state = self.take_cleanup_state();
                cleanup_tracker.spawn(state);
            }
            return payload;
        }
        let fut = self.run_inner(tool, args, deadline, bound_user, cleanup_tracker);
        tokio::select! {
            res = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), fut) => {
                match res {
                    Ok(Ok(payload)) => payload,
                    Ok(Err((err, is_timeout))) => {
                        if started_unopened
                            || self.client.is_none()
                            || (is_timeout && matches!(tool, "browser_open" | "browser_navigate"))
                        {
                            let state = self.take_cleanup_state();
                            cleanup_tracker.spawn(state);
                        }
                        ComputerUseResultPayload::failure(err, is_timeout)
                    }
                    Err(_) => {
                        if started_unopened
                            || self.client.is_none()
                            || matches!(tool, "browser_open" | "browser_navigate")
                        {
                            let state = self.take_cleanup_state();
                            cleanup_tracker.spawn(state);
                        }
                        ComputerUseResultPayload::failure("browser_timeout", true)
                    }
                }
            }
            _ = wait_cancel_changed(&mut cancel_rx) => {
                let state = self.take_cleanup_state();
                cleanup_tracker.spawn(state);
                ComputerUseResultPayload::failure("authority_revoked", false)
            }
        }
    }

    pub(super) async fn run_inner(
        &mut self,
        tool: &str,
        args: &Map<String, Value>,
        deadline: Instant,
        bound_user: Option<&str>,
        cleanup_tracker: &BrowserCleanupTracker,
    ) -> Result<ComputerUseResultPayload, (String, bool)> {
        if self.client.as_ref().is_some_and(|c| !c.is_alive()) {
            let state = self.take_cleanup_state();
            cleanup_tracker.spawn(state);
        }
        if self.client.is_none() {
            self.start_or_attach(args, deadline, bound_user, cleanup_tracker)
                .await
                .map_err(|e| {
                    let timed_out = e.contains("timeout");
                    (e, timed_out)
                })?;
        }

        match tool {
            "browser_open" | "browser_navigate" => {
                let url = optional_nonempty_str(args, "url");
                if tool == "browser_navigate" && url.is_none() {
                    return Err(("url_required".to_string(), false));
                }
                if let Some(target_url) = url {
                    self.navigate(target_url, deadline).await?;
                }
                if parse_return_snapshot_after(args, true).unwrap_or(true) {
                    self.snapshot(args, deadline).await.map_err(|e| (e, false))
                } else {
                    Ok(ComputerUseResultPayload::success(
                        vec![json!({ "type": "text", "text": format!("{tool} completed") })],
                        false,
                    ))
                }
            }
            "browser_snapshot" => self.snapshot(args, deadline).await.map_err(|e| (e, false)),
            "browser_click" => {
                let script = browser_selector_script(args, "click");
                self.eval_in_page(&script, deadline)
                    .await
                    .map_err(|e| (e, false))?;
                let mut payload = ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": "browser_click completed" })],
                    false,
                );
                if parse_return_snapshot_after(args, false).unwrap_or(false)
                    && remaining_until(deadline) > Duration::from_millis(100)
                {
                    let snap = self.snapshot(args, deadline).await.map_err(|e| (e, false))?;
                    payload.content.extend(snap.content);
                    payload.truncated |= snap.truncated;
                }
                Ok(payload)
            }
            "browser_fill" => {
                if args.get("value").and_then(|v| v.as_str()).is_none() {
                    return Err(("value_required".to_string(), false));
                }
                let script = browser_selector_script(args, "fill");
                self.eval_in_page(&script, deadline)
                    .await
                    .map_err(|e| (e, false))?;
                let mut payload = ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": "browser_fill completed" })],
                    false,
                );
                if parse_return_snapshot_after(args, false).unwrap_or(false)
                    && remaining_until(deadline) > Duration::from_millis(100)
                {
                    let snap = self.snapshot(args, deadline).await.map_err(|e| (e, false))?;
                    payload.content.extend(snap.content);
                    payload.truncated |= snap.truncated;
                }
                Ok(payload)
            }
            "browser_press" => {
                let Some(key) = optional_nonempty_str(args, "key") else {
                    return Err(("key_required".to_string(), false));
                };
                if optional_nonempty_str(args, "selector").is_some()
                    || optional_nonempty_str(args, "text").is_some()
                {
                    let script = browser_selector_script(args, "focus");
                    self.eval_in_page(&script, deadline)
                        .await
                        .map_err(|e| (e, false))?;
                }
                let rem = remaining_until(deadline).min(Duration::from_secs(30));
                let client = self
                    .client
                    .as_ref()
                    .ok_or_else(|| ("browser_cdp_not_connected".to_string(), false))?;
                client
                    .call(
                        "Input.dispatchKeyEvent",
                        json!({ "type": "keyDown", "key": key }),
                        rem,
                    )
                    .await
                    .map_err(|e| (e, false))?;
                client
                    .call(
                        "Input.dispatchKeyEvent",
                        json!({ "type": "keyUp", "key": key }),
                        remaining_until(deadline).min(Duration::from_secs(30)),
                    )
                    .await
                    .map_err(|e| (e, false))?;
                let mut payload = ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": "browser_press completed" })],
                    false,
                );
                if parse_return_snapshot_after(args, false).unwrap_or(false)
                    && remaining_until(deadline) > Duration::from_millis(100)
                {
                    let snap = self.snapshot(args, deadline).await.map_err(|e| (e, false))?;
                    payload.content.extend(snap.content);
                    payload.truncated |= snap.truncated;
                }
                Ok(payload)
            }
            "browser_evaluate" => {
                let Some(script) = optional_nonempty_str(args, "script") else {
                    return Err(("script_required".to_string(), false));
                };
                let val = self
                    .eval_in_page(script, deadline)
                    .await
                    .map_err(|e| (e, false))?;
                let json_str = serde_json::to_string(&val).unwrap_or_else(|_| "null".to_string());
                let (text, truncated) = truncate_utf8_bytes(&json_str, COMPUTER_USE_MAX_TEXT_BYTES);
                let mut payload = ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": text })],
                    truncated,
                );
                if parse_return_snapshot_after(args, false).unwrap_or(false)
                    && remaining_until(deadline) > Duration::from_millis(100)
                {
                    let snap = self.snapshot(args, deadline).await.map_err(|e| (e, false))?;
                    payload.content.extend(snap.content);
                    payload.truncated |= snap.truncated;
                }
                Ok(payload)
            }
            _ => Err((format!("unsupported_browser_tool:{tool}"), false)),
        }
    }

    pub(super) async fn start_or_attach(
        &mut self,
        args: &Map<String, Value>,
        deadline: Instant,
        bound_user: Option<&str>,
        cleanup_tracker: &BrowserCleanupTracker,
    ) -> Result<(), String> {
        let http = reqwest::Client::builder()
            .no_proxy()
            .build()
            .map_err(|e| format!("browser_http_client_failed:{e}"))?;

        if let Some(cdp_endpoint) = optional_nonempty_str(args, "cdpEndpoint") {
            let parsed = url::Url::parse(cdp_endpoint)
                .map_err(|_| "browser_cdp_endpoint_invalid: expected an http(s) or ws(s) CDP endpoint".to_string())?;
            let scheme = parsed.scheme();
            if !matches!(scheme, "http" | "https" | "ws" | "wss") {
                return Err("browser_cdp_endpoint_invalid: expected an http(s) or ws(s) CDP endpoint".to_string());
            }
            let base_scheme = if scheme == "https" || scheme == "wss" {
                "https"
            } else {
                "http"
            };
            let host = parsed
                .host_str()
                .ok_or_else(|| "browser_cdp_endpoint_invalid".to_string())?;
            let port_part = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
            let base = format!("{base_scheme}://{host}{port_part}");
            let version_ua = wait_for_cdp(
                &http,
                &base,
                None,
                deadline.min(Instant::now() + Duration::from_secs(10)),
            )
            .await
            .unwrap_or_default();
            let needs_page_target =
                matches!(scheme, "http" | "https") || parsed.path().contains("/devtools/browser/");
            let (ws_url, created_target_id) = if needs_page_target {
                new_page_target(&http, &base, "about:blank", deadline).await?
            } else {
                (cdp_endpoint.to_string(), None)
            };
            // Record external page target ownership immediately before awaiting configuration so
            // cancellation or post-create errors never orphan the newly opened browser tab.
            self.cdp_http_endpoint = Some(base);
            self.created_target_id = created_target_id;
            let client = match connect_and_configure_page(&ws_url, args, &version_ua, deadline).await
            {
                Ok(c) => c,
                Err(e) => {
                    let state = self.take_cleanup_state();
                    cleanup_tracker.spawn(state);
                    return Err(e);
                }
            };
            self.client = Some(client);
            return Ok(());
        }

        #[cfg(target_os = "linux")]
        let pre_resolved_ctx = {
            let explicit_headless = args.get("headless").and_then(|v| v.as_bool());
            let require_gui = explicit_headless == Some(false);
            let allow_unprivileged = explicit_headless != Some(false);
            resolve_linux_desktop_context(require_gui, allow_unprivileged, bound_user).await
        };
        #[cfg(target_os = "linux")]
        let target_linux_user = pre_resolved_ctx
            .as_ref()
            .ok()
            .and_then(|c| c.user.as_ref());
        #[cfg(not(target_os = "linux"))]
        let target_linux_user: Option<&crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile> = None;

        let browser_exe = first_existing_browser(args, target_linux_user).map_err(ToString::to_string)?;
        #[cfg(target_os = "macos")]
        let macos_identity = resolve_macos_execution_identity()
            .await
            .map_err(ToString::to_string)?;
        #[cfg(target_os = "macos")]
        let temp_dir = {
            let (aqua_temp, owner) = match &macos_identity {
                MacosExecutionIdentity::RootAqua(aqua) => {
                    (Some(aqua.temp_dir.as_str()), Some((aqua.uid, aqua.gid)))
                }
                MacosExecutionIdentity::NonRootCurrentUser => (None, None),
            };
            create_browser_user_data_dir(aqua_temp, owner)?
        };
        #[cfg(target_os = "linux")]
        let temp_dir = create_browser_user_data_dir(
            None,
            target_linux_user.map(|u| (u.uid, u.gid)),
        )?;
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let temp_dir = create_browser_user_data_dir(None, None)?;
        // Record profile ownership immediately after creation so cancellation/timeout during
        // subsequent async port/spawn steps never leaks `temp_dir`.
        self.user_data_dir = Some(temp_dir.clone());
        #[cfg(test)]
        if let Some(tx) = self.test_profile_created_tx.take() {
            let _ = tx.send(temp_dir.clone());
        }
        #[cfg(test)]
        if let Some(delay) = self.test_pre_spawn_delay {
            tokio::time::sleep(delay).await;
        }
        let port = match reserve_free_port() {
            Ok(p) => p,
            Err(e) => {
                let state = self.take_cleanup_state();
                cleanup_tracker.spawn(state);
                return Err(e.to_string());
            }
        };

        #[cfg(target_os = "linux")]
        let spawned = spawn_browser_process(
            &browser_exe,
            &temp_dir,
            args,
            bound_user,
            port,
            Some(pre_resolved_ctx),
        )
        .await;
        #[cfg(target_os = "macos")]
        let spawned = spawn_browser_process(
            &browser_exe,
            &temp_dir,
            args,
            bound_user,
            port,
            Some(macos_identity),
        )
        .await;
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let spawned = spawn_browser_process(&browser_exe, &temp_dir, args, bound_user, port).await;

        let spawned = match spawned {
            Ok(h) => h,
            Err(e) => {
                let state = self.take_cleanup_state();
                cleanup_tracker.spawn(state);
                return Err(e);
            }
        };
        self.child = Some(spawned);

        let base = format!("http://127.0.0.1:{port}");
        let setup_res = async {
            let version_ua = wait_for_cdp(&http, &base, self.child.as_mut(), deadline).await?;
            let (ws_url, created_target_id) =
                new_page_target(&http, &base, "about:blank", deadline).await?;
            self.cdp_http_endpoint = Some(base.clone());
            self.created_target_id = created_target_id;
            connect_and_configure_page(&ws_url, args, &version_ua, deadline).await
        }
        .await;

        match setup_res {
            Ok(client) => {
                self.client = Some(client);
                Ok(())
            }
            Err(e) => {
                let state = self.take_cleanup_state();
                cleanup_tracker.spawn(state);
                Err(e)
            }
        }
    }

    pub(super) async fn navigate(&self, url: &str, deadline: Instant) -> Result<(), (String, bool)> {
        let client = self
            .client
            .as_ref()
            .ok_or_else(|| ("browser_cdp_not_connected".to_string(), false))?;
        let load_rx = client.subscribe_event("Page.loadEventFired");
        let call_rem = remaining_until(deadline).min(Duration::from_secs(30));
        let nav_res = client
            .call("Page.navigate", json!({ "url": url }), call_rem)
            .await
            .map_err(|e| {
                let to = e.contains("timeout");
                (e, to)
            })?;
        if let Some(err_text) = nav_res
            .get("errorText")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            return Err((format!("browser_navigation_failed:{err_text}"), false));
        }
        let wait_rem = remaining_until(deadline);
        if wait_rem.is_zero() {
            return Err(("browser_timeout".to_string(), true));
        }
        if tokio::time::timeout(wait_rem, load_rx).await.is_err() {
            return Err(("browser_timeout".to_string(), true));
        }
        Ok(())
    }

    pub(super) async fn eval_in_page(&self, expression: &str, deadline: Instant) -> Result<Value, String> {
        let client = self
            .client
            .as_ref()
            .ok_or_else(|| "browser_cdp_not_connected".to_string())?;
        let rem = remaining_until(deadline).min(Duration::from_secs(30));
        eval_in_cdp_client(client, expression, rem).await
    }

    pub(super) async fn snapshot(
        &self,
        args: &Map<String, Value>,
        deadline: Instant,
    ) -> Result<ComputerUseResultPayload, String> {
        let text_limit = clamp_i64(
            args.get("textLimit"),
            32_000,
            1_000,
            COMPUTER_USE_MAX_TEXT_BYTES as i64,
        );
        let max_nodes = clamp_i64(
            args.get("maxNodes"),
            COMPUTER_USE_BROWSER_SNAPSHOT_DEFAULT_MAX_NODES,
            1,
            COMPUTER_USE_STATE_MAX_NODES,
        );
        let max_depth_js = args
            .get("maxDepth")
            .and_then(|v| v.as_i64())
            .map(|n| n.clamp(1, COMPUTER_USE_STATE_MAX_DEPTH).to_string())
            .unwrap_or_else(|| "null".to_string());
        let expr = format!(
            "(() => {{
                const root = document.body || document.documentElement;
                const depthOf = (el) => {{
                    let d = 0;
                    let cur = el;
                    while (cur && cur !== root && cur.parentElement) {{
                        d += 1;
                        cur = cur.parentElement;
                    }}
                    return d;
                }};
                const rawMatched = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role=\"button\"],[role=\"link\"]'));
                const maxDepthLimit = {max_depth_js};
                const filtered = maxDepthLimit === null ? rawMatched : rawMatched.filter((el) => depthOf(el) <= maxDepthLimit);
                const depthOmitted = rawMatched.length - filtered.length;
                const kept = filtered.slice(0, {max_nodes});
                const omittedElements = depthOmitted + (filtered.length - kept.length);
                const elements = kept.map((el) => ({{
                    tag: el.tagName.toLowerCase(),
                    text: (el.innerText || el.textContent || '').trim().slice(0, 160),
                    aria: el.getAttribute('aria-label') || '',
                    role: el.getAttribute('role') || '',
                    placeholder: el.getAttribute('placeholder') || '',
                    type: el.getAttribute('type') || '',
                    id: el.id || '',
                    name: el.getAttribute('name') || '',
                    href: el.href || ''
                }}));
                const res = {{ url: location.href, title: document.title, visibleText: (document.body?.innerText || '').slice(0, {text_limit}), elements }};
                if (omittedElements > 0) {{
                    res.elementsTruncated = true;
                    res.omittedElements = omittedElements;
                }}
                return res;
            }})()"
        );
        let page_val = self.eval_in_page(&expr, deadline).await?;
        let elements_trunc = page_val
            .get("elementsTruncated")
            .and_then(|v| v.as_bool())
            == Some(true);
        let mut combined = match page_val {
            Value::Object(m) => m,
            other => {
                let mut m = Map::new();
                m.insert("page".to_string(), other);
                m
            }
        };
        if let Some(ref ep) = self.cdp_http_endpoint {
            if let Ok(u) = url::Url::parse(ep) {
                if let (Some(h), Some(p)) = (u.host_str(), u.port()) {
                    combined.insert(
                        "automation".to_string(),
                        json!({
                            "cdpEndpoint": format!("{}://{}:{}", u.scheme(), h, p),
                            "cdpHost": h,
                            "cdpPort": p,
                        }),
                    );
                }
            }
        }
        let json_str = serde_json::to_string(&Value::Object(combined)).unwrap_or_else(|_| "{}".to_string());
        let (text, text_trunc) = truncate_utf8_bytes(&json_str, COMPUTER_USE_MAX_TEXT_BYTES);
        let mut items = vec![json!({ "type": "text", "text": text })];
        let mut img_trunc = false;
        if args.get("includeImage").and_then(|v| v.as_bool()) == Some(true) {
            if let Some(client) = self.client.as_ref() {
                let (maybe_img, t) = capture_browser_screenshot(client, args, deadline).await?;
                img_trunc = t;
                if let Some(img_item) = maybe_img {
                    items.push(img_item);
                }
            }
        }
        Ok(ComputerUseResultPayload::success(
            items,
            text_trunc || img_trunc || elements_trunc,
        ))
    }

    pub(super) async fn run_browser_batch(
        &self,
        args: &Map<String, Value>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> (ComputerUseResultPayload, bool) {
        let Some(steps) = args.get("steps").and_then(|v| v.as_array()) else {
            return (ComputerUseResultPayload::failure("invalid_steps", false), false);
        };
        let return_snapshot_after = match parse_return_snapshot_after(args, true) {
            Ok(v) => v,
            Err(e) => return (ComputerUseResultPayload::failure(e, false), false),
        };
        let total_steps = steps.len();
        let retry_delay_range = resolve_batch_retry_delay_range(args.get("retryDelayMs"));
        let mut retried_steps: Vec<Value> = Vec::new();
        let mut total_attempts: usize = 0;
        let mut completed_steps: usize = 0;
        let mut stopped_early = false;
        let mut stop_reason: Option<String> = None;
        let mut failed_step_index: Option<usize> = None;
        let mut eval_outputs: Vec<Value> = Vec::new();
        let mut timed_out = false;
        let mut cancelled = false;

        for (idx, step_val) in steps.iter().enumerate() {
            if cancel_rx.has_changed().unwrap_or(false) {
                cancelled = true;
                stopped_early = true;
                stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                failed_step_index = Some(idx);
                break;
            }
            if remaining_until(deadline).is_zero() {
                stopped_early = true;
                timed_out = true;
                stop_reason = Some("browser_timeout".to_string());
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
                match sleep_with_deadline_and_cancel(Duration::from_millis(step_delay_ms), deadline, cancel_rx).await {
                    Ok(()) => {}
                    Err(BatchWaitAbort::Deadline) => {
                        stopped_early = true;
                        timed_out = true;
                        stop_reason = Some("browser_timeout".to_string());
                        failed_step_index = Some(idx);
                        break;
                    }
                    Err(BatchWaitAbort::Cancelled) => {
                        cancelled = true;
                        stopped_early = true;
                        stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                        failed_step_index = Some(idx);
                        break;
                    }
                }
            }
            let empty_map = Map::new();
            let step_args = step
                .get("arguments")
                .and_then(|v| v.as_object())
                .unwrap_or(&empty_map);
            let explicit_retries =
                resolve_batch_explicit_retries(step.get("retries"), args.get("stepRetries"));

            let mut step_attempts: usize = 0;
            let mut step_succeeded = false;
            loop {
                step_attempts += 1;
                total_attempts += 1;
                let step_err: Option<(String, bool, bool)> = match step_tool {
                    "sleep" => {
                        let ms = match validate_sleep_ms(step, step_args) {
                            Ok(ms) => ms,
                            Err(e) => {
                                stopped_early = true;
                                stop_reason = Some(format!("step_failed:{idx}:{e}"));
                                failed_step_index = Some(idx);
                                break;
                            }
                        };
                        match sleep_with_deadline_and_cancel(Duration::from_millis(ms), deadline, cancel_rx).await {
                            Ok(()) => None,
                            Err(BatchWaitAbort::Deadline) => {
                                stopped_early = true;
                                timed_out = true;
                                stop_reason = Some("browser_timeout".to_string());
                                failed_step_index = Some(idx);
                                break;
                            }
                            Err(BatchWaitAbort::Cancelled) => {
                                cancelled = true;
                                stopped_early = true;
                                stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                                failed_step_index = Some(idx);
                                break;
                            }
                        }
                    }
                    "browser_navigate" => {
                        if let Some(url) = optional_nonempty_str(step_args, "url") {
                            let nav_res = tokio::select! {
                                res = self.navigate(url, deadline) => Ok(res),
                                _ = wait_cancel_changed(cancel_rx) => Err(()),
                            };
                            match nav_res {
                                Ok(Ok(())) => None,
                                Ok(Err((err, to))) => Some((err, to, false)),
                                Err(()) => Some(("authority_revoked".to_string(), false, true)),
                            }
                        } else {
                            Some(("url_required".to_string(), false, false))
                        }
                    }
                    "browser_wait_for" => {
                        let wait_ms = clamp_i64(
                            step_args.get("timeoutMs"),
                            COMPUTER_USE_BROWSER_WAIT_DEFAULT_MS as i64,
                            COMPUTER_USE_BROWSER_WAIT_MIN_MS as i64,
                            COMPUTER_USE_BROWSER_WAIT_MAX_MS as i64,
                        ) as u64;
                        let poll_ms = clamp_i64(step_args.get("pollIntervalMs"), 50, 25, 1_000) as u64;
                        let wait_deadline = deadline.min(Instant::now() + Duration::from_millis(wait_ms));
                        let check_script = browser_wait_check_script(step_args);
                        let mut wait_err: Option<(String, bool, bool)> = None;
                        loop {
                            if Instant::now() >= wait_deadline || remaining_until(deadline).is_zero() {
                                let target = optional_nonempty_str(step_args, "selector")
                                    .or_else(|| optional_nonempty_str(step_args, "text"))
                                    .unwrap_or("target");
                                wait_err = Some((
                                    format!("wait_timeout:{target}"),
                                    remaining_until(deadline).is_zero(),
                                    false,
                                ));
                                break;
                            }
                            let eval_res = tokio::select! {
                                res = self.eval_in_page(&check_script, wait_deadline) => Ok(res),
                                _ = wait_cancel_changed(cancel_rx) => Err(()),
                            };
                            match eval_res {
                                Ok(Ok(Value::Bool(true))) => break,
                                Ok(Ok(_)) => {}
                                Ok(Err(err)) => {
                                    let to = remaining_until(deadline).is_zero();
                                    let msg = if is_cdp_timeout_batch_error(&err) && !to {
                                        let target = optional_nonempty_str(step_args, "selector")
                                            .or_else(|| optional_nonempty_str(step_args, "text"))
                                            .unwrap_or("target");
                                        format!("wait_timeout:{target}")
                                    } else {
                                        err
                                    };
                                    wait_err = Some((msg, to, false));
                                    break;
                                }
                                Err(()) => {
                                    wait_err = Some(("authority_revoked".to_string(), false, true));
                                    break;
                                }
                            }
                            let now = Instant::now();
                            if now >= wait_deadline || remaining_until(deadline).is_zero() {
                                let target = optional_nonempty_str(step_args, "selector")
                                    .or_else(|| optional_nonempty_str(step_args, "text"))
                                    .unwrap_or("target");
                                wait_err = Some((
                                    format!("wait_timeout:{target}"),
                                    remaining_until(deadline).is_zero(),
                                    false,
                                ));
                                break;
                            }
                            let sleep_for = Duration::from_millis(poll_ms)
                                .min(wait_deadline.saturating_duration_since(now))
                                .min(remaining_until(deadline));
                            if !sleep_for.is_zero() {
                                let cancelled_sleep = tokio::select! {
                                    _ = tokio::time::sleep(sleep_for) => false,
                                    _ = wait_cancel_changed(cancel_rx) => true,
                                };
                                if cancelled_sleep {
                                    wait_err = Some(("authority_revoked".to_string(), false, true));
                                    break;
                                }
                            }
                        }
                        wait_err
                    }
                    "browser_click" => {
                        let script = browser_selector_script(step_args, "click");
                        let res = tokio::select! {
                            r = self.eval_in_page(&script, deadline) => Ok(r),
                            _ = wait_cancel_changed(cancel_rx) => Err(()),
                        };
                        match res {
                            Ok(Ok(_)) => None,
                            Ok(Err(err)) => Some((err, remaining_until(deadline).is_zero(), false)),
                            Err(()) => Some(("authority_revoked".to_string(), false, true)),
                        }
                    }
                    "browser_fill" => {
                        if step_args.get("value").and_then(|v| v.as_str()).is_none() {
                            Some(("value_required".to_string(), false, false))
                        } else {
                            let script = browser_selector_script(step_args, "fill");
                            let res = tokio::select! {
                                r = self.eval_in_page(&script, deadline) => Ok(r),
                                _ = wait_cancel_changed(cancel_rx) => Err(()),
                            };
                            match res {
                                Ok(Ok(_)) => None,
                                Ok(Err(err)) => Some((err, remaining_until(deadline).is_zero(), false)),
                                Err(()) => Some(("authority_revoked".to_string(), false, true)),
                            }
                        }
                    }
                    "browser_press" => {
                        let Some(key) = optional_nonempty_str(step_args, "key") else {
                            stopped_early = true;
                            stop_reason = Some(format!("step_failed:{idx}:key_required"));
                            failed_step_index = Some(idx);
                            break;
                        };
                        let mut focus_err: Option<(String, bool, bool)> = None;
                        if optional_nonempty_str(step_args, "selector").is_some()
                            || optional_nonempty_str(step_args, "text").is_some()
                        {
                            let script = browser_selector_script(step_args, "focus");
                            let focus_res = tokio::select! {
                                r = self.eval_in_page(&script, deadline) => Ok(r),
                                _ = wait_cancel_changed(cancel_rx) => Err(()),
                            };
                            match focus_res {
                                Ok(Ok(_)) => {}
                                Ok(Err(err)) => {
                                    focus_err = Some((err, remaining_until(deadline).is_zero(), false));
                                }
                                Err(()) => {
                                    focus_err = Some(("authority_revoked".to_string(), false, true));
                                }
                            }
                        }
                        if let Some(fe) = focus_err {
                            Some(fe)
                        } else if let Some(client) = self.client.as_ref() {
                            let rem = remaining_until(deadline).min(Duration::from_secs(30));
                            let kd_res = tokio::select! {
                                r = client.call("Input.dispatchKeyEvent", json!({ "type": "keyDown", "key": key }), rem) => Ok(r),
                                _ = wait_cancel_changed(cancel_rx) => Err(()),
                            };
                            match kd_res {
                                Ok(Ok(_)) => {
                                    let rem_up = remaining_until(deadline).min(Duration::from_secs(30));
                                    let ku_res = tokio::select! {
                                        r = client.call("Input.dispatchKeyEvent", json!({ "type": "keyUp", "key": key }), rem_up) => Ok(r),
                                        _ = wait_cancel_changed(cancel_rx) => Err(()),
                                    };
                                    match ku_res {
                                        Ok(Ok(_)) => None,
                                        Ok(Err(err)) => {
                                            let to = err.contains("timeout");
                                            Some((err, to, false))
                                        }
                                        Err(()) => Some(("authority_revoked".to_string(), false, true)),
                                    }
                                }
                                Ok(Err(err)) => {
                                    let to = err.contains("timeout");
                                    Some((err, to, false))
                                }
                                Err(()) => Some(("authority_revoked".to_string(), false, true)),
                            }
                        } else {
                            Some(("browser_cdp_not_connected".to_string(), false, false))
                        }
                    }
                    "browser_evaluate" => {
                        let Some(script) = optional_nonempty_str(step_args, "script") else {
                            stopped_early = true;
                            stop_reason = Some(format!("step_failed:{idx}:script_required"));
                            failed_step_index = Some(idx);
                            break;
                        };
                        let res = tokio::select! {
                            r = self.eval_in_page(script, deadline) => Ok(r),
                            _ = wait_cancel_changed(cancel_rx) => Err(()),
                        };
                        match res {
                            Ok(Ok(val)) => {
                                eval_outputs.push(json!({ "step": idx, "value": val }));
                                None
                            }
                            Ok(Err(err)) => Some((err, remaining_until(deadline).is_zero(), false)),
                            Err(()) => Some(("authority_revoked".to_string(), false, true)),
                        }
                    }
                    other => Some((format!("unsupported_step_tool:{other}"), false, false)),
                };

                let Some((err_msg, err_timed_out, err_cancelled)) = step_err else {
                    step_succeeded = true;
                    completed_steps += 1;
                    break;
                };
                if err_cancelled || cancel_rx.has_changed().unwrap_or(false) {
                    cancelled = true;
                    stopped_early = true;
                    stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                    failed_step_index = Some(idx);
                    break;
                }
                let max_retries =
                    resolve_batch_step_max_retries(step_tool, explicit_retries, &err_msg, None);
                if (step_attempts as u64) <= max_retries {
                    let retry_delay_ms = sample_step_delay_ms(Some(retry_delay_range));
                    let min_margin_ms = min_retry_step_margin_ms(step_tool, step_args);
                    let rem_before_retry = remaining_until(deadline);
                    if rem_before_retry
                        > Duration::from_millis(retry_delay_ms.saturating_add(min_margin_ms))
                    {
                        if retry_delay_ms > 0 {
                            match sleep_with_deadline_and_cancel(
                                Duration::from_millis(retry_delay_ms),
                                deadline,
                                cancel_rx,
                            )
                            .await
                            {
                                Ok(()) => {}
                                Err(BatchWaitAbort::Deadline) => {
                                    stopped_early = true;
                                    timed_out = true;
                                    stop_reason = Some("browser_timeout".to_string());
                                    failed_step_index = Some(idx);
                                    break;
                                }
                                Err(BatchWaitAbort::Cancelled) => {
                                    cancelled = true;
                                    stopped_early = true;
                                    stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                                    failed_step_index = Some(idx);
                                    break;
                                }
                            }
                        }
                        if cancel_rx.has_changed().unwrap_or(false) {
                            cancelled = true;
                            stopped_early = true;
                            stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                            failed_step_index = Some(idx);
                            break;
                        }
                        if remaining_until(deadline) <= Duration::from_millis(min_margin_ms) {
                            stopped_early = true;
                            timed_out = true;
                            stop_reason = Some("browser_timeout".to_string());
                            failed_step_index = Some(idx);
                            break;
                        }
                        continue;
                    }
                }
                stopped_early = true;
                timed_out |= err_timed_out;
                stop_reason = Some(format!("step_failed:{idx}:{err_msg}"));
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

        let mut extra_content: Vec<Value> = Vec::new();
        let mut snap_truncated = false;

        if return_snapshot_after
            && !cancelled
            && !timed_out
            && remaining_until(deadline) > Duration::from_millis(100)
            && self.client.as_ref().is_some_and(CdpClient::is_alive)
        {
            let snap_res = tokio::select! {
                r = self.snapshot(args, deadline) => Ok(r),
                _ = wait_cancel_changed(cancel_rx) => Err(()),
            };
            if let Ok(Ok(snap)) = snap_res {
                snap_truncated |= snap.truncated;
                extra_content = snap.content;
            } else if snap_res.is_err() {
                cancelled = true;
                if !stopped_early {
                    stop_reason = Some("authority_revoked".to_string());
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
            None,
            Some(&eval_outputs),
            retry_meta,
            COMPUTER_USE_MAX_TEXT_BYTES,
        );
        truncated |= snap_truncated;
        let mut content = vec![json!({ "type": "text", "text": summary_text })];
        content.extend(extra_content);

        if is_failure {
            let err = stop_reason.unwrap_or_else(|| "browser_batch_stopped_early".to_string());
            (
                ComputerUseResultPayload::failure_with_content(
                    err,
                    timed_out,
                    content,
                    truncated,
                ),
                cancelled,
            )
        } else {
            (ComputerUseResultPayload::success(content, truncated), cancelled)
        }
    }
}

