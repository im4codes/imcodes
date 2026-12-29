use super::*;

impl ComputerUseManager {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn prepare_ocu_client_guard<'a>(
        &'a self,
        owner_key: &str,
        state_dir: Option<&Path>,
        bound_user: Option<&str>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
        has_test_ocu_hook: bool,
        allow_headless_linux_test: bool,
    ) -> Result<tokio::sync::MutexGuard<'a, Option<OcuMcpClient>>, (String, bool)> {
        #[cfg(test)]
        if self.test_force_missing_desktop_ocu && !has_test_ocu_hook {
            return Err(("open_computer_use_helper_unavailable".to_string(), false));
        }
        #[cfg(target_os = "linux")]
        let (binary, pre_resolved_linux_ctx) = if has_test_ocu_hook {
            (PathBuf::from("/test/mock-ocu"), None)
        } else {
            self.prepare_linux_ocu_launch(
                state_dir,
                bound_user,
                deadline,
                cancel_rx,
                allow_headless_linux_test,
            )
            .await
            .map(|(bin, ctx)| (bin, Some(ctx)))?
        };
        #[cfg(not(target_os = "linux"))]
        let binary = if has_test_ocu_hook {
            PathBuf::from("/test/mock-ocu")
        } else {
            match resolve_open_computer_use_binary_for_unix_user(state_dir, None) {
                Ok(b) => b,
                Err(code) => {
                    let explicit_set = std::env::var("IMCODES_COMPUTER_USE_EXE")
                        .ok()
                        .is_some_and(|s| !s.trim().is_empty());
                    if !explicit_set {
                        if let (Some(sd), Some(cs)) = (state_dir, self.cred_shared.as_ref()) {
                            let _prov_guard = Self::acquire_mutex_with_deadline(
                                &self.ocu_provision_lock,
                                deadline,
                                cancel_rx,
                                "open_computer_use_provision_timeout",
                            )
                            .await
                            .map_err(|(kind, msg)| (msg, kind != "authority_revoked"))?;
                            if let Ok(b) = resolve_open_computer_use_binary_for_unix_user(Some(sd), None) {
                                b
                            } else {
                                let cred = Self::acquire_mutex_with_deadline(
                                    cs,
                                    deadline,
                                    cancel_rx,
                                    "open_computer_use_provision_timeout",
                                )
                                .await
                                .map_err(|(kind, msg)| (msg, kind != "authority_revoked"))?
                                .clone();
                                let inst_res = tokio::select! {
                                    _ = wait_cancel_changed(cancel_rx) => {
                                        return Err(("authority_revoked".to_string(), false));
                                    }
                                    res = tokio::time::timeout_at(
                                        tokio::time::Instant::from_std(deadline),
                                        ensure_computer_use_helper_installed(sd, &cred),
                                    ) => res,
                                };
                                if inst_res.is_err() {
                                    return Err(("open_computer_use_provision_timeout".to_string(), true));
                                }
                                resolve_open_computer_use_binary_for_unix_user(Some(sd), None)
                                    .map_err(|c| (c.to_string(), false))?
                            }
                        } else {
                            return Err((code.to_string(), false));
                        }
                    } else {
                        return Err((code.to_string(), false));
                    }
                }
            }
        };

        if !has_test_ocu_hook {
            if let Err(err) = verify_open_computer_use_binary_for_launch(&binary) {
                return Err((err.to_string(), false));
            }
        }

        let mut guard = Self::acquire_mutex_with_deadline(
            &self.ocu_client,
            deadline,
            cancel_rx,
            "open_computer_use_mcp_timeout",
        )
        .await
        .map_err(|(kind, msg)| (msg, kind != "authority_revoked"))?;

        #[cfg(target_os = "linux")]
        let desired_linux_uid = pre_resolved_linux_ctx
            .as_ref()
            .and_then(|c| c.user.as_ref().map(|u| u.uid));
        #[cfg(target_os = "linux")]
        let desired_linux_a11y_epoch = self.linux_a11y_coord.current_bus_epoch();
        let mut replace_reason: Option<&'static str> = None;
        if let Some(ref mut existing) = *guard {
            let dead = !existing.process.is_alive();
            let mismatch = existing.binary != binary
                || existing.owner_key != owner_key
                || {
                    #[cfg(target_os = "linux")]
                    {
                        existing.linux_uid != desired_linux_uid
                            || existing.linux_a11y_bus_epoch != desired_linux_a11y_epoch
                    }
                    #[cfg(not(target_os = "linux"))]
                    {
                        false
                    }
                };
            if dead {
                replace_reason = Some("replaced_after_exit");
            } else if mismatch {
                replace_reason = Some("replaced");
            }
        }
        if let Some(reason) = replace_reason {
            if let Some(mut old) = guard.take() {
                old.close_with_reason(reason).await;
            }
        }
        if guard.is_none() {
            #[cfg(test)]
            let mock_client = if has_test_ocu_hook {
                Some(OcuMcpClient::new_test_mock(
                    owner_key.to_string(),
                    self.state_dir.clone(),
                ))
            } else {
                None
            };
            #[cfg(not(test))]
            let mock_client: Option<OcuMcpClient> = None;
            if let Some(client) = mock_client {
                *guard = Some(client);
            } else {
                #[cfg(target_os = "linux")]
                let start_res = OcuMcpClient::start_with_linux_context_and_state_dir(
                    binary.clone(),
                    owner_key.to_string(),
                    bound_user,
                    pre_resolved_linux_ctx,
                    deadline,
                    cancel_rx,
                    allow_headless_linux_test,
                    self.state_dir.clone(),
                )
                .await;
                #[cfg(not(target_os = "linux"))]
                let start_res = {
                    let _ = allow_headless_linux_test;
                    OcuMcpClient::start_with_state_dir(
                        binary.clone(),
                        owner_key.to_string(),
                        bound_user,
                        deadline,
                        cancel_rx,
                        self.state_dir.clone(),
                    )
                    .await
                };
                match start_res {
                    #[cfg(target_os = "linux")]
                    Ok(mut client) => {
                        client.linux_a11y_bus_epoch = desired_linux_a11y_epoch;
                        *guard = Some(client);
                    }
                    #[cfg(not(target_os = "linux"))]
                    Ok(client) => {
                        *guard = Some(client);
                    }
                    Err(e) => {
                        let timed_out = e.contains("timeout");
                        return Err((e, timed_out));
                    }
                }
            }
        }
        Ok(guard)
    }

    #[cfg(target_os = "linux")]
    pub(super) async fn prepare_linux_ocu_launch(
        &self,
        state_dir: Option<&Path>,
        bound_user: Option<&str>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
        allow_headless_linux_test: bool,
    ) -> Result<(PathBuf, LinuxDesktopContext), (String, bool)> {
        let explicit_set = std::env::var("IMCODES_COMPUTER_USE_EXE")
            .ok()
            .is_some_and(|s| !s.trim().is_empty());
        let is_root = crate::config::is_effective_root();
        let cred_shared = self.cred_shared.as_ref();
        let ocu_provision_lock = &self.ocu_provision_lock;
        prepare_linux_ocu_launch_with(
            state_dir,
            explicit_set,
            cred_shared.is_some(),
            is_root,
            || resolve_linux_ocu_spawn_context(bound_user, allow_headless_linux_test),
            resolve_open_computer_use_binary_for_unix_user,
            || {
                let mut crx = cancel_rx.clone();
                async move {
                    Self::acquire_mutex_with_deadline(
                        ocu_provision_lock,
                        deadline,
                        &mut crx,
                        "open_computer_use_provision_timeout",
                    )
                    .await
                }
            },
            |sd: PathBuf| {
                let mut crx = cancel_rx.clone();
                async move {
                    let Some(cs) = cred_shared else {
                        return Err(OcuProvisionAbort::Unavailable(
                            "open_computer_use_helper_unavailable",
                        ));
                    };
                    let cred = match Self::acquire_mutex_with_deadline(
                        cs,
                        deadline,
                        &mut crx,
                        "open_computer_use_provision_timeout",
                    )
                    .await
                    {
                        Ok(g) => g.clone(),
                        Err(("authority_revoked", _)) => return Err(OcuProvisionAbort::Revoked),
                        Err((_, _)) => return Err(OcuProvisionAbort::Timeout),
                    };
                    tokio::select! {
                        _ = wait_cancel_changed(&mut crx) => Err(OcuProvisionAbort::Revoked),
                        res = tokio::time::timeout_at(
                            tokio::time::Instant::from_std(deadline),
                            ensure_computer_use_helper_installed(&sd, &cred),
                        ) => match res {
                            Ok(inner) => Ok(inner),
                            Err(_) => Err(OcuProvisionAbort::Timeout),
                        },
                    }
                }
            },
        )
        .await
    }

    pub(super) async fn get_or_create_browser(
        &self,
        owner_key: &str,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Arc<Mutex<BrowserController>>, (String, bool)> {
        let evicted: Option<Arc<Mutex<BrowserController>>>;
        let ctrl = {
            let mut map = Self::acquire_mutex_with_deadline(
                &self.browsers,
                deadline,
                cancel_rx,
                "browser_timeout",
            )
            .await
            .map_err(|(kind, msg)| (msg, kind == "timeout"))?;
            let mut order = Self::acquire_mutex_with_deadline(
                &self.browser_order,
                deadline,
                cancel_rx,
                "browser_timeout",
            )
            .await
            .map_err(|(kind, msg)| (msg, kind == "timeout"))?;
            if let Some(existing) = map.get(owner_key) {
                evicted = None;
                Arc::clone(existing)
            } else {
                evicted = if map.len() >= MAX_BROWSER_OWNERS {
                    if let Some(oldest_key) = (!order.is_empty()).then(|| order.remove(0)) {
                        map.remove(&oldest_key)
                    } else {
                        None
                    }
                } else {
                    None
                };
                let created = Arc::new(Mutex::new(BrowserController::default()));
                map.insert(owner_key.to_string(), Arc::clone(&created));
                order.push(owner_key.to_string());
                created
            }
        };
        if let Some(old) = evicted {
            match Self::acquire_mutex_with_deadline(
                &old,
                deadline,
                cancel_rx,
                "browser_timeout",
            )
            .await
            {
                Ok(mut guard) => {
                    let state = guard.take_cleanup_state();
                    self.browser_cleanups.spawn(state);
                }
                Err((kind, msg)) => return Err((msg, kind == "timeout")),
            }
        }
        Ok(ctrl)
    }

    #[cfg(target_os = "linux")]
    pub(super) fn maybe_trigger_linux_desktop_a11y_self_heal(
        &self,
        tool: &str,
        payload: &mut ComputerUseResultPayload,
    ) {
        if !should_enable_linux_desktop_a11y_self_heal_env() {
            return;
        }
        let (Some(state_dir), Some(bridge)) =
            (self.state_dir.as_ref(), self.remote_desktop_bridge.as_ref())
        else {
            return;
        };
        let state_dir_run = state_dir.clone();
        let bridge_run = Arc::clone(bridge);
        let coord_run = Arc::clone(&self.linux_a11y_coord);
        trigger_linux_desktop_a11y_self_heal_with(
            tool,
            payload,
            &self.linux_a11y_coord,
            true,
            move |coord| {
                tokio::spawn(async move {
                    struct ResetInFlight(Arc<LinuxDesktopA11yCoordination>);
                    impl Drop for ResetInFlight {
                        fn drop(&mut self) {
                            self.0.repair_in_flight.store(false, Ordering::Release);
                        }
                    }
                    let _reset = ResetInFlight(Arc::clone(&coord));
                    let outcome =
                        crate::remote_desktop::linux_desktop::run_linux_desktop_a11y_repair_once(
                            state_dir_run,
                            bridge_run,
                            coord_run,
                            None,
                        )
                        .await;
                    eprintln!(
                        "imcodes-edge: ocu_triggered linux_desktop_a11y_repair outcome={}",
                        outcome.as_str()
                    );
                });
            },
        );
    }
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn is_linux_at_spi_accessibility_failure(payload: &ComputerUseResultPayload) -> bool {
    if payload.ok {
        return false;
    }
    let mut combined = payload
        .error
        .as_deref()
        .unwrap_or_default()
        .to_ascii_lowercase();
    for item in &payload.content {
        if item.get("type").and_then(|v| v.as_str()) == Some("text") {
            if let Some(text) = item.get("text").and_then(|v| v.as_str()) {
                if !combined.is_empty() {
                    combined.push('\n');
                }
                combined.push_str(&text.to_ascii_lowercase());
            }
        }
    }
    if combined.is_empty() {
        return false;
    }
    const DIRECT_PATTERNS: &[&str] = &[
        "at-spi",
        "atspi",
        "at_spi",
        "org.a11y",
        "a11y bus",
        "a11y_bus",
        "dbus_session_bus_address",
        "org.freedesktop.dbus",
        "dbus-daemon",
        "session bus",
        "no dbus",
        "no app state is available",
        "assistive technolog",
    ];
    if DIRECT_PATTERNS.iter().any(|p| combined.contains(p)) {
        return true;
    }
    if combined.contains("accessibility")
        && [
            "bus",
            "service",
            "unavailable",
            "disabled",
            "failed",
            "not enabled",
            "not running",
            "missing",
            "bridge",
            "tree",
        ]
        .iter()
        .any(|kw| combined.contains(kw))
    {
        return true;
    }
    false
}

