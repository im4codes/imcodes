use super::*;

impl ComputerUseManager {
    pub fn new() -> Self {
        let (cancel_tx, _) = watch::channel(0u64);
        Self {
            shell_sem: Arc::new(Semaphore::new(COMPUTER_USE_SHELL_CONCURRENCY_LIMIT)),
            cancel_tx,
            browsers: Arc::new(Mutex::new(HashMap::new())),
            browser_order: Arc::new(Mutex::new(Vec::new())),
            browser_cleanups: BrowserCleanupTracker::default(),
            desktop_exec_lock: Arc::new(Mutex::new(())),
            ocu_client: Arc::new(Mutex::new(None)),
            #[cfg(all(windows, not(test)))]
            win_fast_input_client: Arc::new(Mutex::new(None)),
            #[cfg(target_os = "macos")]
            aidesk_cu_client: Arc::new(Mutex::new(AideskCuClientState::default())),
            element_snapshots: Arc::new(Mutex::new(NativeElementSnapshotStore::default())),
            ocu_provision_lock: Arc::new(Mutex::new(())),
            unlock_mutex: Arc::new(Mutex::new(())),
            state_dir: None,
            cred_shared: None,
            remote_desktop_bridge: None,
            kvm_plugin: None,
            linux_a11y_coord: Arc::new(LinuxDesktopA11yCoordination::new()),
            #[cfg(test)]
            test_allow_headless_linux_ocu: false,
            #[cfg(test)]
            test_force_missing_desktop_ocu: false,
            #[cfg(test)]
            test_unlock_backend: None,
        }
    }

    pub fn with_provisioning(
        state_dir: PathBuf,
        cred_shared: Arc<Mutex<ControlledNodeCredential>>,
    ) -> Self {
        let mut mgr = Self::new();
        mgr.linux_a11y_coord = Arc::new(LinuxDesktopA11yCoordination::from_state_dir(&state_dir));
        mgr.state_dir = Some(state_dir);
        mgr.cred_shared = Some(cred_shared);
        mgr
    }

    pub fn with_remote_desktop_bridge(mut self, bridge: Arc<dyn RemoteDesktopBridge>) -> Self {
        self.remote_desktop_bridge = Some(bridge);
        self
    }

    pub fn with_kvm_plugin(mut self, kvm: Arc<KvmPlugin>) -> Self {
        self.kvm_plugin = Some(kvm);
        self
    }

    pub fn with_linux_a11y_coordination(mut self, coord: Arc<LinuxDesktopA11yCoordination>) -> Self {
        self.linux_a11y_coord = coord;
        self
    }

    pub async fn dispatch(
        self: &Arc<Self>,
        frame: Value,
        out_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        let req = match validate_computer_use_frame(&frame) {
            Ok(req) => req,
            Err((Some(cid), raw_tool, err_code)) => {
                // `shared/computer-use.ts` requires `tool` in `computer.use_result` to be a
                // valid member of `COMPUTER_USE_TOOLS`; otherwise WsBridge drops the result.
                // Use a benign read-only placeholder when the requested tool name was invalid.
                let tool = if is_computer_use_tool(&raw_tool) {
                    raw_tool
                } else {
                    "list_apps".to_string()
                };
                if *auth_rx.borrow() {
                    let reply = ComputerUseResultPayload::failure(err_code, false)
                        .into_frame(&cid, &tool, 0);
                    let _ = out_tx.send(reply);
                }
                return;
            }
            Err((None, _, err_code)) => {
                eprintln!("imcodes-edge: ignored invalid computer.use frame ({err_code})");
                return;
            }
        };

        let mgr = Arc::clone(self);
        let cancel_rx = self.cancel_tx.subscribe();
        let expected_kvm_conn_gen = self.kvm_plugin.as_ref().map(|k| k.current_conn_gen());
        let deadline = Instant::now() + Duration::from_millis(req.timeout_ms);
        tokio::spawn(async move {
            let started = Instant::now();
            let cid = req.correlation_id.clone();
            let tool = req.tool.clone();
            let owner_diag: String = req.owner_key.chars().take(64).collect();
            if let Some(dir) = mgr.state_dir.as_deref() {
                crate::remote_desktop::append_computer_use_diagnostic_event(
                    dir,
                    "tool_start",
                    json!({
                        "correlationId": cid.chars().take(64).collect::<String>(),
                        "tool": tool,
                        "ownerKey": owner_diag,
                    }),
                );
            }
            let payload = mgr
                .execute(
                    req,
                    deadline,
                    cancel_rx,
                    auth_rx.clone(),
                    expected_kvm_conn_gen,
                )
                .await;
            let duration_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
            if let Some(dir) = mgr.state_dir.as_deref() {
                let mut end_obj = serde_json::Map::new();
                end_obj.insert(
                    "correlationId".to_string(),
                    json!(cid.chars().take(64).collect::<String>()),
                );
                end_obj.insert("tool".to_string(), json!(tool));
                end_obj.insert("ok".to_string(), json!(payload.ok));
                end_obj.insert("truncated".to_string(), json!(payload.truncated));
                end_obj.insert("timedOut".to_string(), json!(payload.timed_out));
                end_obj.insert("durationMs".to_string(), json!(duration_ms));
                if let Some(err) = payload.error.as_deref() {
                    let err_summary = crate::remote_desktop::summarize_diag_error(err);
                    end_obj.insert(
                        "errorCategory".to_string(),
                        json!(err_summary.category),
                    );
                    if let Some(code) = err_summary.code {
                        end_obj.insert("errorCode".to_string(), json!(code));
                    }
                    end_obj.insert(
                        "errorByteLen".to_string(),
                        json!(err_summary.byte_len),
                    );
                }
                crate::remote_desktop::append_computer_use_diagnostic_event(
                    dir,
                    "tool_end",
                    Value::Object(end_obj),
                );
            }
            if *auth_rx.borrow() {
                let _ = out_tx.send(payload.into_frame(&cid, &tool, duration_ms));
            }
        });
    }

    pub async fn cancel_all(&self) {
        let next = self.cancel_tx.borrow().wrapping_add(1);
        let _ = self.cancel_tx.send(next);

        let all_browsers: Vec<Arc<Mutex<BrowserController>>> = {
            let mut map = self.browsers.lock().await;
            let mut order = self.browser_order.lock().await;
            order.clear();
            map.drain().map(|(_, v)| v).collect()
        };
        for ctrl in all_browsers {
            let mut guard = ctrl.lock().await;
            let state = guard.take_cleanup_state();
            self.browser_cleanups.spawn(state);
        }
        self.browser_cleanups.drain_all(Duration::from_secs(2)).await;
        let mut ocu = self.ocu_client.lock().await;
        if let Some(mut client) = ocu.take() {
            client.close_with_reason("cancel_all").await;
        }
    }

    pub(super) async fn configured_bound_user(&self) -> Option<String> {
        let cs = self.cred_shared.as_ref()?;
        cs.lock().await.bound_user.clone()
    }

    pub(super) async fn acquire_mutex_with_deadline<'a, T>(
        mutex: &'a Mutex<T>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
        timeout_err: &str,
    ) -> Result<tokio::sync::MutexGuard<'a, T>, (&'static str, String)> {
        tokio::select! {
            _ = wait_cancel_changed(cancel_rx) => Err(("authority_revoked", "authority_revoked".to_string())),
            res = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), mutex.lock()) => {
                match res {
                    Ok(g) => Ok(g),
                    Err(_) => Err(("timeout", timeout_err.to_string())),
                }
            }
        }
    }

    pub(super) async fn has_desktop_ocu_helper(&self) -> bool {
        #[cfg(test)]
        if self.test_force_missing_desktop_ocu {
            return false;
        }
        let state_dir = self.state_dir.as_deref();
        #[cfg(target_os = "linux")]
        {
            let bound_user = self.configured_bound_user().await;
            let user_ids = resolve_linux_ocu_spawn_context(bound_user.as_deref(), false)
                .await
                .ok()
                .and_then(|ctx| ctx.user.map(|u| (u.uid, u.gid)));
            resolve_open_computer_use_binary_for_unix_user(state_dir, user_ids).is_ok()
        }
        #[cfg(not(target_os = "linux"))]
        {
            resolve_open_computer_use_binary_for_unix_user(state_dir, None).is_ok()
        }
    }

    #[cfg(test)]
    pub async fn run_kvm_tool_for_test(
        &self,
        tool: &str,
        args: &Map<String, Value>,
        timeout_dur: Duration,
        mut cancel_rx: watch::Receiver<u64>,
    ) -> ComputerUseResultPayload {
        let (_auth_tx, auth_rx) = watch::channel(true);
        let expected_conn_gen = self.kvm_plugin.as_ref().map(|k| k.current_conn_gen());
        let deadline = Instant::now() + timeout_dur;
        if tool == "action_batch" {
            return match run_ocu_action_batch(
                ActionBatchBackend::Kvm {
                    manager: self,
                    auth_rx,
                    expected_conn_gen,
                },
                args,
                deadline,
                &mut cancel_rx,
            )
            .await
            {
                Ok((payload, _)) => payload,
                Err(e) => {
                    let timed_out = e.contains("timeout");
                    ComputerUseResultPayload::failure(e, timed_out)
                }
            };
        }
        self.run_kvm_tool(tool, args, deadline, cancel_rx, auth_rx, expected_conn_gen)
            .await
    }

    pub(super) async fn run_kvm_tool(
        &self,
        tool: &str,
        args: &Map<String, Value>,
        deadline: Instant,
        cancel_rx: watch::Receiver<u64>,
        auth_rx: watch::Receiver<bool>,
        expected_conn_gen: Option<u64>,
    ) -> ComputerUseResultPayload {
        self.run_kvm_tool_inner(tool, args, deadline, cancel_rx, auth_rx, expected_conn_gen, true)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn run_kvm_tool_inner(
        &self,
        tool: &str,
        args: &Map<String, Value>,
        deadline: Instant,
        mut cancel_rx: watch::Receiver<u64>,
        mut auth_rx: watch::Receiver<bool>,
        expected_conn_gen: Option<u64>,
        release_hid_on_error: bool,
    ) -> ComputerUseResultPayload {
        let Some(kvm) = self.kvm_plugin.as_ref() else {
            return ComputerUseResultPayload::failure(KVM_ERROR_KVM_UNAVAILABLE, false);
        };
        if !*auth_rx.borrow() || expected_conn_gen.is_some_and(|g| g != kvm.current_conn_gen()) {
            return ComputerUseResultPayload::failure(
                crate::kvm::KVM_ERROR_KVM_UNAVAILABLE,
                false,
            );
        }
        let mut conn_watch_rx = kvm.subscribe_conn_gen();
        if expected_conn_gen.is_some_and(|g| g != *conn_watch_rx.borrow()) {
            return ComputerUseResultPayload::failure(
                crate::kvm::KVM_ERROR_KVM_UNAVAILABLE,
                false,
            );
        }
        let hid_cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let outcome = tokio::select! {
            _ = wait_cancel_changed(&mut cancel_rx) => {
                Err(("authority_revoked", false))
            }
            _ = async {
                while *auth_rx.borrow() {
                    if auth_rx.changed().await.is_err() {
                        break;
                    }
                }
            } => {
                Err((crate::kvm::KVM_ERROR_KVM_UNAVAILABLE, false))
            }
            _ = async {
                if let Some(expected) = expected_conn_gen {
                    while *conn_watch_rx.borrow() == expected {
                        if conn_watch_rx.changed().await.is_err() {
                            break;
                        }
                    }
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
                Err((crate::kvm::KVM_ERROR_KVM_UNAVAILABLE, false))
            }
            res = tokio::time::timeout_at(
                tokio::time::Instant::from_std(deadline),
                kvm.execute_ocu_tool_cancellable(
                    tool,
                    args,
                    Some(Arc::clone(&hid_cancel)),
                    expected_conn_gen,
                ),
            ) => match res {
                Ok(payload) => Ok(payload),
                Err(_) => Err(("kvm_timeout", true)),
            }
        };
        let mut payload = match outcome {
            Ok(p) => p,
            Err((code, timed_out)) => {
                hid_cancel.store(true, std::sync::atomic::Ordering::Release);
                if release_hid_on_error {
                    let _ = tokio::time::timeout(
                        Duration::from_secs(3),
                        kvm.hid_controller().release_all(),
                    )
                    .await;
                }
                return ComputerUseResultPayload::failure(code, timed_out);
            }
        };

        let had_image = payload
            .content
            .iter()
            .any(|item| item.get("type").and_then(|v| v.as_str()) == Some("image"));
        if had_image {
            compress_desktop_images_if_needed(&mut payload, args, deadline, &mut cancel_rx).await;
            let still_has_image = payload
                .content
                .iter()
                .any(|item| item.get("type").and_then(|v| v.as_str()) == Some("image"));
            if tool == KVM_OCU_TOOL_SCREENSHOT && payload.ok && !still_has_image {
                return ComputerUseResultPayload {
                    ok: false,
                    content: Vec::new(),
                    error: Some(format!(
                        "{}: screenshot exceeds OCU {} byte base64 limit",
                        crate::kvm::KVM_ERROR_FRAME_TOO_LARGE,
                        COMPUTER_USE_MAX_IMAGE_BASE64_BYTES
                    )),
                    timed_out: false,
                    truncated: true,
                };
            }
            if payload.ok && !still_has_image && payload.truncated {
                payload.content.push(json!({
                    "type": "text",
                    "text": format!(
                        "attached image omitted (exceeds OCU {} byte base64 limit)",
                        COMPUTER_USE_MAX_IMAGE_BASE64_BYTES
                    ),
                }));
            }
        }
        payload
    }

    pub(super) async fn execute(
        self: &Arc<Self>,
        req: ValidatedComputerUseRequest,
        deadline: Instant,
        mut cancel_rx: watch::Receiver<u64>,
        auth_rx: watch::Receiver<bool>,
        expected_kvm_conn_gen: Option<u64>,
    ) -> ComputerUseResultPayload {
        if req.tool == "unlock_screen" {
            return self.run_unlock_screen(deadline, cancel_rx).await;
        }
        let ui_tree_blocklist = effective_ui_tree_blocklist(req.ui_tree_blocklist.as_deref());
        if matches!(req.tool.as_str(), "accessibility_tree" | "get_app_state") {
            if let Some(matched) =
                match_blocked_ui_tree_app(&[optional_nonempty_str(&req.arguments, "app")], &ui_tree_blocklist)
            {
                return ui_tree_app_blocked_payload(&matched);
            }
        }
        if req.tool == "shell_session1" {
            let bound_user = self.configured_bound_user().await;
            return run_shell_session1(
                &req.arguments,
                deadline,
                Arc::clone(&self.shell_sem),
                bound_user.as_deref(),
                cancel_rx,
            )
            .await;
        }
        if is_kvm_hardware_tool(&req.tool) {
            return self
                .run_kvm_tool(
                    &req.tool,
                    &req.arguments,
                    deadline,
                    cancel_rx,
                    auth_rx,
                    expected_kvm_conn_gen,
                )
                .await;
        }
        if is_kvm_routable_ocu_tool(&req.tool)
            && self
                .kvm_plugin
                .as_ref()
                .is_some_and(|k| k.is_kvm_enabled() || k.has_intentional_diagnostic_failure())
            && !self.has_desktop_ocu_helper().await
        {
            if req.tool == "action_batch" {
                return match run_ocu_action_batch(
                    ActionBatchBackend::Kvm {
                        manager: self,
                        auth_rx,
                        expected_conn_gen: expected_kvm_conn_gen,
                    },
                    &req.arguments,
                    deadline,
                    &mut cancel_rx,
                )
                .await
                {
                    Ok((payload, _)) => payload,
                    Err(e) => {
                        let timed_out = e.contains("timeout");
                        ComputerUseResultPayload::failure(e, timed_out)
                    }
                };
            }
            if req.tool == COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL {
                let auth_check = auth_rx.clone();
                let kvm_ref = self.kvm_plugin.as_ref();
                let cancel_poll = cancel_rx.clone();
                return run_wait_for_screen_change_with(
                    &req.arguments,
                    deadline,
                    &mut cancel_rx,
                    false,
                    |capture_args, cap_deadline| {
                        let auth_c = auth_rx.clone();
                        let cancel_c = cancel_poll.clone();
                        async move {
                            self.run_kvm_tool_inner(
                                KVM_OCU_TOOL_SCREENSHOT,
                                &capture_args,
                                cap_deadline,
                                cancel_c,
                                auth_c,
                                expected_kvm_conn_gen,
                                false,
                            )
                            .await
                        }
                    },
                    || {
                        let Some(kvm) = kvm_ref else {
                            return true;
                        };
                        !*auth_check.borrow()
                            || expected_kvm_conn_gen.is_some_and(|g| g != kvm.current_conn_gen())
                    },
                    || async {
                        let Some(kvm) = kvm_ref else {
                            return;
                        };
                        let mut auth = auth_rx.clone();
                        let mut conn_watch = kvm.subscribe_conn_gen();
                        if !*auth.borrow()
                            || expected_kvm_conn_gen.is_some_and(|g| g != *conn_watch.borrow())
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
                                if let Some(expected) = expected_kvm_conn_gen {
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
                    },
                )
                .await;
            }
            return self
                .run_kvm_tool(
                    &req.tool,
                    &req.arguments,
                    deadline,
                    cancel_rx,
                    auth_rx,
                    expected_kvm_conn_gen,
                )
                .await;
        }
        if is_browser_tool(&req.tool) {
            let _desktop_op_guard =
                match acquire_desktop_op_guard(&self.linux_a11y_coord, deadline, &mut cancel_rx)
                    .await
                {
                    Ok(g) => g,
                    Err(("authority_revoked", msg)) => {
                        return ComputerUseResultPayload::failure(msg, false);
                    }
                    Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
                };
            if req.tool == "browser_close" {
                let maybe = {
                    let map = match Self::acquire_mutex_with_deadline(
                        &self.browsers,
                        deadline,
                        &mut cancel_rx,
                        "browser_timeout",
                    )
                    .await
                    {
                        Ok(m) => m,
                        Err(("authority_revoked", msg)) => {
                            return ComputerUseResultPayload::failure(msg, false);
                        }
                        Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
                    };
                    map.get(&req.owner_key).cloned()
                };
                if let Some(ctrl) = maybe {
                    let mut guard = match Self::acquire_mutex_with_deadline(
                        &ctrl,
                        deadline,
                        &mut cancel_rx,
                        "browser_timeout",
                    )
                    .await
                    {
                        Ok(g) => g,
                        Err(("authority_revoked", msg)) => {
                            return ComputerUseResultPayload::failure(msg, false);
                        }
                        Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
                    };
                    let close_res = tokio::select! {
                        _ = wait_cancel_changed(&mut cancel_rx) => Err(("authority_revoked".to_string(), false)),
                        res = guard.close_within(deadline, &self.browser_cleanups) => res,
                    };
                    if let Err((err, timed_out)) = close_res {
                        return ComputerUseResultPayload::failure(err, timed_out);
                    }
                    drop(guard);
                    let mut map = self.browsers.lock().await;
                    let mut order = self.browser_order.lock().await;
                    if map
                        .get(&req.owner_key)
                        .is_some_and(|existing| Arc::ptr_eq(existing, &ctrl))
                    {
                        map.remove(&req.owner_key);
                        order.retain(|k| k != &req.owner_key);
                    }
                }
                return ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": "browser closed" })],
                    false,
                );
            }
            if req.tool == "browser_snapshot" {
                let existing = match Self::acquire_mutex_with_deadline(
                    &self.browsers,
                    deadline,
                    &mut cancel_rx,
                    "browser_timeout",
                )
                .await
                {
                    Ok(map) => map.get(&req.owner_key).cloned(),
                    Err(("authority_revoked", msg)) => {
                        return ComputerUseResultPayload::failure(msg, false);
                    }
                    Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
                };
                let Some(ctrl) = existing else {
                    return ComputerUseResultPayload::failure("browser_session_not_open", false);
                };
                let mut guard = match Self::acquire_mutex_with_deadline(
                    &ctrl,
                    deadline,
                    &mut cancel_rx,
                    "browser_timeout",
                )
                .await
                {
                    Ok(g) => g,
                    Err(("authority_revoked", msg)) => {
                        return ComputerUseResultPayload::failure(msg, false);
                    }
                    Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
                };
                return guard
                    .run(
                        &req.tool,
                        &req.arguments,
                        deadline,
                        None,
                        &self.browser_cleanups,
                        cancel_rx,
                    )
                    .await;
            }
            let ctrl = match self
                .get_or_create_browser(&req.owner_key, deadline, &mut cancel_rx)
                .await
            {
                Ok(c) => c,
                Err((err, timed_out)) => return ComputerUseResultPayload::failure(err, timed_out),
            };
            let mut guard = match Self::acquire_mutex_with_deadline(
                &ctrl,
                deadline,
                &mut cancel_rx,
                "browser_timeout",
            )
            .await
            {
                Ok(g) => g,
                Err(("authority_revoked", msg)) => {
                    return ComputerUseResultPayload::failure(msg, false);
                }
                Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
            };
            let bound_user = self.configured_bound_user().await;
            return guard
                .run(
                    &req.tool,
                    &req.arguments,
                    deadline,
                    bound_user.as_deref(),
                    &self.browser_cleanups,
                    cancel_rx,
                )
                .await;
        }
        #[cfg_attr(not(target_os = "linux"), allow(unused_mut))]
        let mut payload = {
            let guard_deadline = if req.tool == COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL {
                let wait_ms = req
                    .arguments
                    .get("timeoutMs")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(COMPUTER_USE_WAIT_SCREEN_TIMEOUT_DEFAULT_MS);
                std::cmp::min(deadline, Instant::now() + Duration::from_millis(wait_ms))
            } else {
                deadline
            };
            let _desktop_op_guard =
                match acquire_desktop_op_guard(&self.linux_a11y_coord, guard_deadline, &mut cancel_rx)
                    .await
                {
                    Ok(g) => g,
                    Err(("authority_revoked", msg)) => {
                        return ComputerUseResultPayload::failure(msg, false);
                    }
                    Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
                };
            if req.tool == COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL {
                let cancel_poll = cancel_rx.clone();
                run_wait_for_screen_change_with_options(
                    &req.arguments,
                    guard_deadline,
                    &mut cancel_rx,
                    true,
                    cfg!(target_os = "macos"),
                    |capture_args, cap_deadline| {
                        let cancel_c = cancel_poll.clone();
                        let owner_key = req.owner_key.clone();
                        async move {
                            self.run_ocu_tool(
                                "screenshot",
                                &capture_args,
                                &owner_key,
                                cap_deadline,
                                cancel_c,
                            )
                            .await
                        }
                    },
                    || false,
                    || std::future::pending::<()>(),
                )
                .await
            } else {
                self.run_ocu_tool_with_blocklist(
                    &req.tool,
                    &req.arguments,
                    &req.owner_key,
                    &ui_tree_blocklist,
                    deadline,
                    cancel_rx,
                )
                .await
            }
        };
        #[cfg(target_os = "linux")]
        {
            self.maybe_trigger_linux_desktop_a11y_self_heal(&req.tool, &mut payload);
        }
        payload
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) async fn run_ocu_tool(
        &self,
        tool: &str,
        args: &Map<String, Value>,
        owner_key: &str,
        deadline: Instant,
        cancel_rx: watch::Receiver<u64>,
    ) -> ComputerUseResultPayload {
        let default_blocklist = default_ui_tree_blocklist();
        self.run_ocu_tool_with_blocklist(
            tool,
            args,
            owner_key,
            &default_blocklist,
            deadline,
            cancel_rx,
        )
        .await
    }

}

