use super::*;

impl ComputerUseManager {
    pub(super) async fn acquire_owned_mutex_with_deadline<T>(
        mutex: &Arc<Mutex<T>>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
        timeout_err: &str,
    ) -> Result<tokio::sync::OwnedMutexGuard<T>, (&'static str, String)> {
        tokio::select! {
            _ = wait_cancel_changed(cancel_rx) => Err(("authority_revoked", "authority_revoked".to_string())),
            res = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), Arc::clone(mutex).lock_owned()) => {
                match res {
                    Ok(g) => Ok(g),
                    Err(_) => Err(("timeout", timeout_err.to_string())),
                }
            }
        }
    }

    pub(crate) async fn run_unlock_screen(
        &self,
        deadline: Instant,
        cancel_rx: watch::Receiver<u64>,
    ) -> ComputerUseResultPayload {
        self.run_unlock_screen_with_admission(deadline, cancel_rx, None, None)
            .await
    }

    pub(crate) async fn run_unlock_screen_with_admission(
        &self,
        deadline: Instant,
        mut cancel_rx: watch::Receiver<u64>,
        admit: Option<UnlockPrePerformHook>,
        pre_perform: Option<UnlockPrePerformHook>,
    ) -> ComputerUseResultPayload {
        let guard = match Self::acquire_owned_mutex_with_deadline(
            &self.unlock_mutex,
            deadline,
            &mut cancel_rx,
            "unlock_timeout",
        )
        .await
        {
            Ok(g) => g,
            Err(("authority_revoked", msg)) => return ComputerUseResultPayload::failure(msg, false),
            Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
        };

        if let Some(ref admit_fn) = admit {
            if let Err(code) = admit_fn().await {
                return ComputerUseResultPayload::failure(code, false);
            }
        }
        if cancel_rx.has_changed().unwrap_or(false) {
            return ComputerUseResultPayload::failure("authority_revoked", false);
        }

        let Some(ref state_dir) = self.state_dir else {
            return ComputerUseResultPayload::failure("unlock_state_dir_unavailable", false);
        };

        #[cfg(test)]
        if let Some(ref mock) = self.test_unlock_backend {
            let adapter = TestUnlockBackendAdapter(Arc::clone(mock));
            return execute_unlock_screen_flow_with_hook(
                state_dir,
                &adapter,
                deadline,
                &mut cancel_rx,
                guard,
                pre_perform,
            )
            .await;
        }

        #[cfg(target_os = "windows")]
        {
            let worker_exe = match resolve_verified_rd_worker_exe(state_dir) {
                Ok(p) => p,
                Err(e) => return ComputerUseResultPayload::failure(e, false),
            };
            let backend = WindowsUnlockBackend { worker_exe };
            return execute_unlock_screen_flow_with_hook(
                state_dir,
                &backend,
                deadline,
                &mut cancel_rx,
                guard,
                pre_perform,
            )
            .await;
        }

        #[cfg(target_os = "macos")]
        {
            let worker_exe = match resolve_verified_rd_worker_exe(state_dir) {
                Ok(p) => p,
                Err(e) => return ComputerUseResultPayload::failure(e, false),
            };
            let unlock_dir =
                state_dir.join(crate::remote_desktop::ipc::MACOS_UNLOCK_SECRET_DIR);
            let backend = MacosUnlockBackend {
                worker_exe,
                unlock_dir,
            };
            return execute_unlock_screen_flow_with_hook(
                state_dir,
                &backend,
                deadline,
                &mut cancel_rx,
                guard,
                pre_perform,
            )
            .await;
        }

        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            let _ = (state_dir, guard, pre_perform);
            ComputerUseResultPayload::failure("unsupported_platform", false)
        }
    }

    #[cfg(test)]
    pub(crate) fn with_test_unlock_backend(mut self, backend: Arc<dyn TestUnlockBackend>) -> Self {
        self.test_unlock_backend = Some(backend);
        self
    }

    #[cfg(test)]
    pub(crate) fn unlock_mutex(&self) -> &Arc<Mutex<()>> {
        &self.unlock_mutex
    }

    pub(crate) async fn probe_screen_locked(&self, deadline: Instant) -> Result<bool, String> {
        let (_cancel_tx, cancel_rx) = watch::channel(0u64);
        self.probe_screen_locked_with_cancel(deadline, cancel_rx).await
    }

    pub(crate) async fn probe_screen_locked_with_cancel(
        &self,
        deadline: Instant,
        mut cancel_rx: watch::Receiver<u64>,
    ) -> Result<bool, String> {
        let guard = match Self::acquire_owned_mutex_with_deadline(
            &self.unlock_mutex,
            deadline,
            &mut cancel_rx,
            "unlock_timeout",
        )
        .await
        {
            Ok(g) => g,
            Err((_, msg)) => return Err(msg),
        };
        if cancel_rx.has_changed().unwrap_or(false) {
            return Err("authority_revoked".to_string());
        }
        let Some(ref state_dir) = self.state_dir else {
            return Err("unlock_state_dir_unavailable".to_string());
        };
        let probe_res = {
            #[cfg(test)]
            if let Some(ref mock) = self.test_unlock_backend {
                let adapter = TestUnlockBackendAdapter(Arc::clone(mock));
                adapter.probe_state_tracked(deadline, &mut cancel_rx).await
            } else {
                self.probe_platform_unlock_state(state_dir, deadline, &mut cancel_rx)
                    .await?
            }
            #[cfg(not(test))]
            {
                self.probe_platform_unlock_state(state_dir, deadline, &mut cancel_rx)
                    .await?
            }
        };
        if let Some(reaper) = probe_res.reaper {
            handoff_unlock_reapers_to_guard(Some(guard), vec![reaper]);
        }
        if cancel_rx.has_changed().unwrap_or(false) {
            return Err("authority_revoked".to_string());
        }
        match probe_res.state {
            UnlockPlatformState::Unlocked => Ok(false),
            UnlockPlatformState::Locked => Ok(true),
            UnlockPlatformState::Inactive => Err("auto_unlock_session_inactive".to_string()),
            UnlockPlatformState::Unavailable(err) => Err(err),
        }
    }

    async fn probe_platform_unlock_state(
        &self,
        state_dir: &Path,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<UnlockProbeResult, String> {
        #[cfg(target_os = "windows")]
        {
            let worker_exe = resolve_verified_rd_worker_exe(state_dir)?;
            let backend = WindowsUnlockBackend { worker_exe };
            return Ok(backend.probe_state_tracked(deadline, cancel_rx).await);
        }
        #[cfg(target_os = "macos")]
        {
            let worker_exe = resolve_verified_rd_worker_exe(state_dir)?;
            let unlock_dir = state_dir.join(crate::remote_desktop::ipc::MACOS_UNLOCK_SECRET_DIR);
            let backend = MacosUnlockBackend {
                worker_exe,
                unlock_dir,
            };
            return Ok(backend.probe_state_tracked(deadline, cancel_rx).await);
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            let _ = (state_dir, deadline, cancel_rx);
            Err("unsupported_platform".to_string())
        }
    }

    pub(crate) async fn probe_auto_unlock_configured(
        &self,
        deadline: Instant,
    ) -> Result<bool, String> {
        let (_cancel_tx, mut cancel_rx) = watch::channel(0u64);
        let guard = match Self::acquire_owned_mutex_with_deadline(
            &self.unlock_mutex,
            deadline,
            &mut cancel_rx,
            "unlock_timeout",
        )
        .await
        {
            Ok(g) => g,
            Err((_, msg)) => return Err(msg),
        };
        let Some(ref state_dir) = self.state_dir else {
            return Err("unlock_state_dir_unavailable".to_string());
        };
        let cfg_res = {
            #[cfg(test)]
            if let Some(ref mock) = self.test_unlock_backend {
                let adapter = TestUnlockBackendAdapter(Arc::clone(mock));
                adapter.is_configured_tracked(deadline, &mut cancel_rx).await
            } else {
                self.probe_platform_unlock_configured(state_dir, deadline, &mut cancel_rx)
                    .await?
            }
            #[cfg(not(test))]
            {
                self.probe_platform_unlock_configured(state_dir, deadline, &mut cancel_rx)
                    .await?
            }
        };
        if let Some(reaper) = cfg_res.reaper {
            handoff_unlock_reapers_to_guard(Some(guard), vec![reaper]);
        }
        cfg_res.configured
    }

    async fn probe_platform_unlock_configured(
        &self,
        state_dir: &Path,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<UnlockConfigResult, String> {
        #[cfg(target_os = "windows")]
        {
            let worker_exe = resolve_verified_rd_worker_exe(state_dir)?;
            let backend = WindowsUnlockBackend { worker_exe };
            return Ok(backend.is_configured_tracked(deadline, cancel_rx).await);
        }
        #[cfg(target_os = "macos")]
        {
            let worker_exe = resolve_verified_rd_worker_exe(state_dir)?;
            let unlock_dir = state_dir.join(crate::remote_desktop::ipc::MACOS_UNLOCK_SECRET_DIR);
            let backend = MacosUnlockBackend {
                worker_exe,
                unlock_dir,
            };
            return Ok(backend.is_configured_tracked(deadline, cancel_rx).await);
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            let _ = (state_dir, deadline, cancel_rx);
            Err("unsupported_platform".to_string())
        }
    }
}
