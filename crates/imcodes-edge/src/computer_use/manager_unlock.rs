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

    pub(super) async fn run_unlock_screen(
        &self,
        deadline: Instant,
        mut cancel_rx: watch::Receiver<u64>,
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

        let Some(ref state_dir) = self.state_dir else {
            return ComputerUseResultPayload::failure("unlock_state_dir_unavailable", false);
        };

        #[cfg(test)]
        if let Some(ref mock) = self.test_unlock_backend {
            let adapter = TestUnlockBackendAdapter(Arc::clone(mock));
            return execute_unlock_screen_flow(state_dir, &adapter, deadline, &mut cancel_rx, guard).await;
        }

        #[cfg(target_os = "windows")]
        {
            let worker_exe = match resolve_verified_rd_worker_exe(state_dir) {
                Ok(p) => p,
                Err(e) => return ComputerUseResultPayload::failure(e, false),
            };
            let backend = WindowsUnlockBackend { worker_exe };
            return execute_unlock_screen_flow(state_dir, &backend, deadline, &mut cancel_rx, guard).await;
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
            return execute_unlock_screen_flow(state_dir, &backend, deadline, &mut cancel_rx, guard).await;
        }

        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            let _ = (state_dir, guard);
            ComputerUseResultPayload::failure("unsupported_platform", false)
        }
    }
}
