#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use super::super::*;
#[allow(unused_imports)]
use crate::remote_desktop::{
    REMOTE_DESKTOP_MSG_ANSWER, REMOTE_DESKTOP_MSG_MODE_STATE, REMOTE_DESKTOP_MSG_OFFER,
    REMOTE_DESKTOP_WORKER_CRASH_TYPE,
};
#[allow(unused_imports)]
use crate::remote_desktop::ipc::{
    frame_jsonl, read_bounded_jsonl_line, WorkerSessionHandle,
    REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES,
};
#[allow(unused_imports)]
use crate::upgrade::UpgradeCoordinator;
#[allow(unused_imports)]
use std::fs;
#[allow(unused_imports)]
use std::sync::atomic::AtomicUsize;
#[allow(unused_imports)]
use tokio::io::BufReader;

#[tokio::test]
async fn origin_revoked_after_start_worker_tracks_confirmed_cleanup_fence() {
    struct LateRevokeLauncher {
        auth_tx: watch::Sender<bool>,
        closed: Arc<StdMutex<bool>>,
        closed_rx: watch::Receiver<bool>,
        exit_tx: StdMutex<Option<watch::Sender<bool>>>,
        exit_rx: watch::Receiver<bool>,
    }
    impl WorkerLauncher for LateRevokeLauncher {
        fn start_worker(
            &self,
            connection_generation: u64,
            _event_tx: mpsc::UnboundedSender<WorkerEvent>,
        ) -> crate::remote_desktop::ipc::BoxFuture<
            '_,
            Result<(WorkerSessionHandle, Option<String>), String>,
        > {
            Box::pin(async move {
                // Simulate origin revocation winning right as start_worker finishes.
                let _ = self.auth_tx.send(false);
                let (cmd_tx, _cmd_rx) = mpsc::unbounded_channel();
                let handle = WorkerSessionHandle::from_raw_with_close_for_test(
                    cmd_tx,
                    connection_generation,
                    None,
                    Arc::clone(&self.closed),
                    self.closed_rx.clone(),
                    Some(self.exit_rx.clone()),
                );
                Ok((handle, None))
            })
        }

        fn runtime_capabilities(&self) -> Vec<String> {
            Vec::new()
        }
    }

    let dir = std::env::temp_dir().join(format!("rd_br_rev_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let (auth_tx, auth_rx) = watch::channel(true);
    let closed = Arc::new(StdMutex::new(false));
    let (closed_tx, closed_rx) = watch::channel(false);
    let (exit_tx, exit_rx) = watch::channel(false);
    let launcher = Arc::new(LateRevokeLauncher {
        auth_tx,
        closed: Arc::clone(&closed),
        closed_rx,
        exit_tx: StdMutex::new(Some(exit_tx)),
        exit_rx,
    });
    let mut bridge = EdgeRemoteDesktopBridge::with_test_launcher(
        test_cfg(&dir),
        Arc::new(Mutex::new(test_cred())),
        true,
        true,
        Arc::clone(&launcher) as Arc<dyn WorkerLauncher>,
        Duration::from_secs(5),
        Duration::from_secs(5),
        Duration::from_secs(5),
    );
    bridge
        .set_upgrade_shutdown_timeouts_for_test(Duration::from_millis(15), Duration::from_millis(20))
        .await;
    bridge.inner.auth_epoch.store(1, Ordering::Release);

    let err = ensure_worker_started(&bridge.inner, 1, &auth_rx)
        .await
        .unwrap_err();
    assert_eq!(err, "session_revoked");
    assert!(
        !bridge.inner.fence.lock().unwrap().pending_cleanups.is_empty(),
        "unconfirmed worker cleanup after late origin revocation must block upgrade fence"
    );
    assert!(bridge.is_upgrade_blocked());

    *closed.lock().unwrap() = true;
    let _ = closed_tx.send(true);
    if let Some(etx) = launcher.exit_tx.lock().unwrap().take() {
        let _ = etx.send(true);
    }
    tokio::time::timeout(Duration::from_secs(2), async {
        while !bridge.inner.fence.lock().unwrap().pending_cleanups.is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("fence should clear once revoked worker confirms close and exit");

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn node_context_and_auto_unlock_dispatch_handle_valid_and_invalid_frames() {
    let dir = std::env::temp_dir().join(format!("rd_ctx_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let cred = Arc::new(Mutex::new(test_cred()));
    let bridge = EdgeRemoteDesktopBridge::new(test_cfg(&dir), cred);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (auth_tx, auth_rx) = watch::channel(true);
    bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

    // Malformed node_context (extra key) ignored without altering state
    assert!(bridge.dispatch_command(
        REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
        &json!({
            "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            "hostId": "host_1",
            "daemonGeneration": 1,
            "extra": true
        }),
        &out_tx,
        &auth_rx,
    ));
    assert_eq!(
        bridge.node_authority_context(),
        NodeAuthorityContext::default()
    );

    // Valid node_context.current updates authoritative host & generation
    assert!(bridge.dispatch_command(
        REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
        &json!({
            "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            "hostId": "host_alpha",
            "daemonGeneration": 3
        }),
        &out_tx,
        &auth_rx,
    ));
    let _ = out_rx.try_recv();
    assert_eq!(
        bridge.node_authority_context(),
        NodeAuthorityContext {
            authoritative_host_id: "host_alpha".to_string(),
            daemon_generation: Some(3),
            generation_replacements: 1,
        }
    );

    // Identical context does not bump generation_replacements
    assert!(bridge.dispatch_command(
        REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
        &json!({
            "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            "hostId": "host_alpha",
            "daemonGeneration": 3
        }),
        &out_tx,
        &auth_rx,
    ));
    let _ = out_rx.try_recv();
    assert_eq!(bridge.node_authority_context().generation_replacements, 1);

    // node_context.unavailable clears authoritative_host_id & increments replacements
    assert!(bridge.dispatch_command(
        REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE,
        &json!({
            "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_UNAVAILABLE,
            "daemonGeneration": 4
        }),
        &out_tx,
        &auth_rx,
    ));
    assert_eq!(
        bridge.node_authority_context(),
        NodeAuthorityContext {
            authoritative_host_id: String::new(),
            daemon_generation: Some(4),
            generation_replacements: 2,
        }
    );

    // Invalid clear with secret field is ignored safely (no response emitted)
    assert!(bridge.dispatch_command(
        CONTROLLED_NODE_AUTO_UNLOCK_MSG,
        &json!({
            "type": CONTROLLED_NODE_AUTO_UNLOCK_MSG,
            "requestId": "req-bad-clear",
            "action": "clear",
            "secret": "should-not-be-here"
        }),
        &out_tx,
        &auth_rx,
    ));
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(out_rx.try_recv().is_err());

    // Valid auto_unlock on non-auto-unlock host replies cleanly with unsupported_platform
    assert!(bridge.dispatch_command(
        CONTROLLED_NODE_AUTO_UNLOCK_MSG,
        &json!({
            "type": CONTROLLED_NODE_AUTO_UNLOCK_MSG,
            "requestId": "req-unavail",
            "action": "clear"
        }),
        &out_tx,
        &auth_rx,
    ));
    let reply = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply["type"], CONTROLLED_NODE_AUTO_UNLOCK_RESULT_MSG);
    assert_eq!(reply["requestId"], "req-unavail");
    assert_eq!(reply["ok"], false);
    assert_eq!(reply["error"], CONTROLLED_NODE_AUTO_UNLOCK_ERROR_UNSUPPORTED);

    // Auth revocation clears authoritative context
    let _ = auth_tx.send(false);
    bridge.on_auth_revoked();
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(bridge.node_authority_context().authoritative_host_id, "");
    assert_eq!(bridge.node_authority_context().daemon_generation, None);

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn linux_auto_unlock_stores_and_clears_secret_when_capability_enabled() {
    let dir = std::env::temp_dir().join(format!("rd_linux_unlock_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let cred = Arc::new(Mutex::new(test_cred()));
    let bridge = EdgeRemoteDesktopBridge::new(test_cfg(&dir), cred);
    bridge
        .inner
        .capabilities
        .lock()
        .unwrap()
        .push(REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY.to_string());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

    // Set secret
    assert!(bridge.dispatch_command(
        CONTROLLED_NODE_AUTO_UNLOCK_MSG,
        &json!({
            "type": CONTROLLED_NODE_AUTO_UNLOCK_MSG,
            "requestId": "req-linux-set",
            "action": "set",
            "secret": "Ab!1~"
        }),
        &out_tx,
        &auth_rx,
    ));
    let set_reply = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(set_reply["type"], CONTROLLED_NODE_AUTO_UNLOCK_RESULT_MSG);
    assert_eq!(set_reply["requestId"], "req-linux-set");
    assert_eq!(set_reply["ok"], true);
    assert_eq!(set_reply["configured"], true);
    assert!(set_reply.get("error").is_none());
    let unlock_dir = dir.join(MACOS_UNLOCK_SECRET_DIR);
    assert!(read_macos_unlock_secret(&unlock_dir, false).0);

    // Clear secret
    assert!(bridge.dispatch_command(
        CONTROLLED_NODE_AUTO_UNLOCK_MSG,
        &json!({
            "type": CONTROLLED_NODE_AUTO_UNLOCK_MSG,
            "requestId": "req-linux-clear",
            "action": "clear"
        }),
        &out_tx,
        &auth_rx,
    ));
    let clear_reply = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(clear_reply["type"], CONTROLLED_NODE_AUTO_UNLOCK_RESULT_MSG);
    assert_eq!(clear_reply["requestId"], "req-linux-clear");
    assert_eq!(clear_reply["ok"], true);
    assert_eq!(clear_reply["configured"], false);
    assert!(!read_macos_unlock_secret(&unlock_dir, false).0);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn node_context_clears_on_disconnect_and_rejects_stale_or_unauth_channels() {
    let dir = std::env::temp_dir().join(format!("rd_ctx_disc_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let cred = Arc::new(Mutex::new(test_cred()));
    let bridge = EdgeRemoteDesktopBridge::new(test_cfg(&dir), cred);
    let (out_tx1, _out_rx1) = mpsc::unbounded_channel();
    let (_auth_tx1, auth_rx1) = watch::channel(true);

    // Pre-auth notification before on_authenticated must NOT populate context
    assert!(bridge.dispatch_command(
        REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
        &json!({
            "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            "hostId": "host_preauth",
            "daemonGeneration": 99
        }),
        &out_tx1,
        &auth_rx1,
    ));
    assert_eq!(
        bridge.node_authority_context(),
        NodeAuthorityContext::default()
    );

    // Authenticate connection 1 -> current updates context
    bridge.on_authenticated(out_tx1.clone(), auth_rx1.clone());
    assert!(bridge.dispatch_command(
        REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
        &json!({
            "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            "hostId": "host_conn1",
            "daemonGeneration": 1
        }),
        &out_tx1,
        &auth_rx1,
    ));
    assert_eq!(bridge.node_authority_context().authoritative_host_id, "host_conn1");
    assert_eq!(bridge.node_authority_context().daemon_generation, Some(1));

    // Routine same-channel re-auth preserves current context
    bridge.on_authenticated(out_tx1.clone(), auth_rx1.clone());
    assert_eq!(bridge.node_authority_context().authoritative_host_id, "host_conn1");
    assert_eq!(bridge.node_authority_context().daemon_generation, Some(1));

    // Ordinary disconnect clears context and ignores stale channel frames
    bridge.on_disconnected();
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(bridge.node_authority_context().authoritative_host_id, "");
    assert_eq!(bridge.node_authority_context().daemon_generation, None);

    assert!(bridge.dispatch_command(
        REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
        &json!({
            "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            "hostId": "host_stale_after_disc",
            "daemonGeneration": 2
        }),
        &out_tx1,
        &auth_rx1,
    ));
    assert_eq!(bridge.node_authority_context().authoritative_host_id, "");
    assert_eq!(bridge.node_authority_context().daemon_generation, None);

    // Reconnect on connection 2 accepts fresh node_context.current, while channel 1 remains rejected
    let (out_tx2, _out_rx2) = mpsc::unbounded_channel();
    let (_auth_tx2, auth_rx2) = watch::channel(true);
    bridge.on_authenticated(out_tx2.clone(), auth_rx2.clone());
    assert!(bridge.dispatch_command(
        REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
        &json!({
            "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            "hostId": "host_stale_channel1",
            "daemonGeneration": 3
        }),
        &out_tx1,
        &auth_rx1,
    ));
    assert_eq!(bridge.node_authority_context().authoritative_host_id, "");

    assert!(bridge.dispatch_command(
        REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
        &json!({
            "type": REMOTE_DESKTOP_NODE_CONTEXT_MSG_CURRENT,
            "hostId": "host_conn2",
            "daemonGeneration": 4
        }),
        &out_tx2,
        &auth_rx2,
    ));
    assert_eq!(bridge.node_authority_context().authoritative_host_id, "host_conn2");
    assert_eq!(bridge.node_authority_context().daemon_generation, Some(4));

    // Replacing connection via on_authenticated without prior disconnect also clears old context
    let (out_tx3, _out_rx3) = mpsc::unbounded_channel();
    let (_auth_tx3, auth_rx3) = watch::channel(true);
    bridge.on_authenticated(out_tx3, auth_rx3);
    assert_eq!(bridge.node_authority_context().authoritative_host_id, "");
    assert_eq!(bridge.node_authority_context().daemon_generation, None);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn linux_desktop_provision_coordinates_with_worker_install_and_skips_when_feature_disabled() {
    use crate::remote_desktop::linux_desktop::LinuxDesktopProvisionFailure;

    let dir = std::env::temp_dir().join(format!("bridge_linux_desktop_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let cfg_headless = test_cfg(&dir);
    let cred = Arc::new(Mutex::new(test_cred()));
    let (_auth_tx, auth_rx) = watch::channel(true);
    let (out_tx, _out_rx) = mpsc::unbounded_channel();

    let mk_launcher = || {
        Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        ))
    };

    // 1. Feature disabled (Linux Headless Edition): NEVER installs worker or desktop
    let bridge_disabled = EdgeRemoteDesktopBridge::with_test_launcher(
        cfg_headless.clone(),
        Arc::clone(&cred),
        false,
        false,
        mk_launcher(),
        Duration::from_secs(1),
        Duration::from_secs(1),
        Duration::from_secs(1),
    );
    bridge_disabled.on_authenticated(out_tx.clone(), auth_rx.clone());
    let epoch_disabled = bridge_disabled.inner.auth_epoch.load(Ordering::Acquire);
    let install_calls = Arc::new(StdMutex::new(0usize));
    let prov_calls = Arc::new(StdMutex::new(0usize));
    let ic = Arc::clone(&install_calls);
    let pc = Arc::clone(&prov_calls);
    let res_disabled = run_install_or_refresh_locked_with(
        &bridge_disabled.inner,
        epoch_disabled,
        &auth_rx,
        true,
        move |_, _, _| {
            *ic.lock().unwrap() += 1;
            async {
                panic!("must not download worker when feature_enabled is false");
            }
        },
        move |_, _| {
            *pc.lock().unwrap() += 1;
            async {
                panic!("must not provision desktop when feature_enabled is false");
            }
        },
        || None,
    )
    .await;
    assert_eq!(res_disabled.reason, "feature_disabled");
    assert_eq!(*install_calls.lock().unwrap(), 0);
    assert_eq!(*prov_calls.lock().unwrap(), 0);

    // 2. Headless Linux missing shared libs -> provisions desktop -> retries worker install and succeeds
    let bridge_enabled = EdgeRemoteDesktopBridge::with_test_launcher(
        cfg_headless,
        cred,
        true,
        false,
        mk_launcher(),
        Duration::from_secs(1),
        Duration::from_secs(1),
        Duration::from_secs(1),
    );
    bridge_enabled.on_authenticated(out_tx, auth_rx.clone());
    let epoch_enabled = bridge_enabled.inner.auth_epoch.load(Ordering::Acquire);

    let attempts = Arc::new(StdMutex::new(0usize));
    let prov_count = Arc::new(StdMutex::new(0usize));
    let a1 = Arc::clone(&attempts);
    let p1 = Arc::clone(&prov_count);
    let res_retry = run_install_or_refresh_locked_with(
        &bridge_enabled.inner,
        epoch_enabled,
        &auth_rx,
        true,
        move |_, _, cancel_cb| {
            assert!(
                !cancel_cb(),
                "cancel callback must remain false across initial attempt and desktop retry"
            );
            let mut g = a1.lock().unwrap();
            *g += 1;
            let attempt = *g;
            async move {
                if attempt == 1 {
                    WorkerInstallOutcome {
                        updated: false,
                        installed_version: None,
                        target_version: Some("1.0.0".to_string()),
                        artifact_sha256: None,
                        reason: "linux_worker_missing_shared_libs".to_string(),
                        install_error_code: Some(REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED),
                    }
                } else {
                    WorkerInstallOutcome {
                        updated: true,
                        installed_version: Some("1.0.0".to_string()),
                        target_version: Some("1.0.0".to_string()),
                        artifact_sha256: Some("abc".to_string()),
                        reason: "updated".to_string(),
                        install_error_code: None,
                    }
                }
            }
        },
        move |exe, _| {
            assert!(exe.is_none());
            *p1.lock().unwrap() += 1;
            async {
                Some(LinuxDesktopProvisionResult::Ok {
                    user: "imcodes-desktop".to_string(),
                })
            }
        },
        || None,
    )
    .await;
    assert!(res_retry.updated);
    assert_eq!(res_retry.reason, "updated");
    assert_eq!(*attempts.lock().unwrap(), 2);
    assert_eq!(*prov_count.lock().unwrap(), 1);

    // 3. Worker install succeeds while display missing & sudo_required -> best-effort non-fatal
    let prov_sudo = Arc::new(StdMutex::new(0usize));
    let ps = Arc::clone(&prov_sudo);
    let res_nonfatal = run_install_or_refresh_locked_with(
        &bridge_enabled.inner,
        epoch_enabled,
        &auth_rx,
        true,
        |_, _, _| async {
            WorkerInstallOutcome {
                updated: true,
                installed_version: Some("1.0.1".to_string()),
                target_version: Some("1.0.1".to_string()),
                artifact_sha256: Some("def".to_string()),
                reason: "updated".to_string(),
                install_error_code: None,
            }
        },
        move |exe, _| {
            assert_eq!(exe, Some(PathBuf::from("/tmp/fake-linux-worker")));
            *ps.lock().unwrap() += 1;
            async {
                Some(LinuxDesktopProvisionResult::Err {
                    reason: LinuxDesktopProvisionFailure::SudoRequired,
                    detail: Some("sudo apt-get install ...".to_string()),
                })
            }
        },
        || Some(PathBuf::from("/tmp/fake-linux-worker")),
    )
    .await;
    assert!(res_nonfatal.updated);
    assert_eq!(res_nonfatal.reason, "updated");
    assert_eq!(*prov_sudo.lock().unwrap(), 1);

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn linux_desktop_revoke_waits_for_subprocess_teardown_and_temp_cleanup_before_releasing_sidecar_lock() {
    use crate::remote_desktop::linux_desktop::{
        ensure_linux_desktop_if_needed_with, pick_linux_desktop_user,
        provision_linux_desktop_environment_with, run_supervised_tail_command,
        LinuxPackageManager, OUTPUT_TAIL_BYTES,
    };

    let dir = std::env::temp_dir().join(format!("bridge_ld_revoke_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let cfg = test_cfg(&dir);
    let cred = Arc::new(Mutex::new(test_cred()));
    let (auth_tx, auth_rx) = watch::channel(true);
    let (out_tx, _out_rx) = mpsc::unbounded_channel();
    let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
        cfg,
        cred,
        true,
        false,
        Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        )),
        Duration::from_secs(1),
        Duration::from_secs(1),
        Duration::from_secs(1),
    );
    bridge.on_authenticated(out_tx, auth_rx.clone());
    let epoch = bridge.inner.auth_epoch.load(Ordering::Acquire);

    let pid_file = dir.join("grandchild.pid");
    let pid_file_str = pid_file.to_string_lossy().into_owned();
    let entered = Arc::new(tokio::sync::Notify::new());
    let entered_clone = Arc::clone(&entered);
    let observed_temp_dir = Arc::new(StdMutex::new(None::<PathBuf>));
    let td_clone = Arc::clone(&observed_temp_dir);
    let inner_check = Arc::clone(&bridge.inner);

    let task_inner = Arc::clone(&bridge.inner);
    let task_auth_rx = auth_rx.clone();
    let task = tokio::spawn(async move {
        run_install_or_refresh_locked_with(
            &task_inner,
            epoch,
            &task_auth_rx,
            true,
            |_, _, _| async {
                WorkerInstallOutcome {
                    updated: true,
                    installed_version: Some("1.0.0".to_string()),
                    target_version: Some("1.0.0".to_string()),
                    artifact_sha256: Some("abc".to_string()),
                    reason: "updated".to_string(),
                    install_error_code: None,
                }
            },
            move |exe, cancel_ctx| {
                let pf = pid_file_str.clone();
                let ent = Arc::clone(&entered_clone);
                let tdc = Arc::clone(&td_clone);
                let lock_check = Arc::clone(&inner_check);
                async move {
                    ensure_linux_desktop_if_needed_with(
                        exe.as_deref(),
                        || async { false },
                        |_| true,
                        move || {
                            provision_linux_desktop_environment_with(
                                || true,
                                || Some(LinuxPackageManager::Apt),
                                || async { true },
                                || Ok("alice:x:1000:1000::/home/alice:/bin/bash\n".to_string()),
                                pick_linux_desktop_user,
                                move |script_path, _args| {
                                    let td = script_path.parent().unwrap().to_path_buf();
                                    *tdc.lock().unwrap() = Some(td.clone());
                                    async move {
                                        ent.notify_one();
                                        let res = run_supervised_tail_command(
                                            std::ffi::OsString::from("sh"),
                                            vec![
                                                std::ffi::OsString::from("-c"),
                                                std::ffi::OsString::from(format!(
                                                    "sleep 30 & echo $! > \"{}\"; wait",
                                                    pf
                                                )),
                                            ],
                                            None,
                                            Duration::from_secs(10),
                                            OUTPUT_TAIL_BYTES,
                                            cancel_ctx,
                                        )
                                        .await;
                                        // Sidecar commit lock MUST still be held while TempDirGuard unwinds!
                                        assert!(
                                            !try_acquire_sidecar_commit(&lock_check),
                                            "sidecar commit lock was released before provisioning unwound"
                                        );
                                        assert!(td.exists());
                                        res
                                    }
                                },
                            )
                        },
                    )
                    .await
                }
            },
            || Some(PathBuf::from("/tmp/fake-linux-worker")),
        )
        .await
    });

    entered.notified().await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    // Sidecar lock is held and temp dir exists while desktop installer subprocess is running.
    assert!(!try_acquire_sidecar_commit(&bridge.inner));
    let td = observed_temp_dir.lock().unwrap().clone().unwrap();
    assert!(td.exists());

    // Revoke session auth: lock MUST only be released AFTER child process group dies & temp dir cleans up.
    let _ = auth_tx.send(false);
    let outcome = task.await.unwrap();
    assert_eq!(outcome.reason, "session_revoked");
    assert!(
        !td.exists(),
        "temp dir must be removed before bridge revoke returns"
    );
    if let Ok(raw_pid) = std::fs::read_to_string(&pid_file) {
        if let Ok(gpid) = raw_pid.trim().parse::<libc::pid_t>() {
            assert_ne!(
                unsafe { libc::kill(gpid, 0) },
                0,
                "grandchild process {gpid} must be dead before lock release"
            );
        }
    }
    // Now sidecar lock MUST be cleanly re-acquirable.
    assert!(try_acquire_sidecar_commit(&bridge.inner));
    release_sidecar_commit(&bridge.inner);

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn linux_desktop_missing_libs_retry_preserves_cancel_cb_after_real_supervised_subprocess_and_skips_retry_on_revoke() {
    use crate::remote_desktop::linux_desktop::{
        ensure_linux_desktop_if_needed_with, pick_linux_desktop_user,
        provision_linux_desktop_environment_with, run_supervised_tail_command,
        LinuxPackageManager, OUTPUT_TAIL_BYTES,
    };

    let dir = std::env::temp_dir().join(format!("bridge_ld_retry_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let cfg = test_cfg(&dir);
    let cred = Arc::new(Mutex::new(test_cred()));
    let (auth_tx, auth_rx) = watch::channel(true);
    let (out_tx, _out_rx) = mpsc::unbounded_channel();
    let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
        cfg,
        cred,
        true,
        false,
        Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        )),
        Duration::from_secs(1),
        Duration::from_secs(1),
        Duration::from_secs(1),
    );
    bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
    let epoch = bridge.inner.auth_epoch.load(Ordering::Acquire);

    // Part A: real two-stage supervised commands (sudo probe + script) succeed; retry worker sees !cancel_cb() and succeeds.
    let attempts = Arc::new(AtomicUsize::new(0));
    let att_a = Arc::clone(&attempts);
    let res_ok = run_install_or_refresh_locked_with(
        &bridge.inner,
        epoch,
        &auth_rx,
        true,
        move |_, _, cancel_cb| {
            assert!(
                !cancel_cb(),
                "cancel_cb must stay uncancelled before attempt and on retry after desktop provisioning"
            );
            let idx = att_a.fetch_add(1, Ordering::SeqCst);
            async move {
                if idx == 0 {
                    WorkerInstallOutcome {
                        updated: false,
                        installed_version: None,
                        target_version: Some("1.0.0".to_string()),
                        artifact_sha256: None,
                        reason: "linux_worker_missing_shared_libs".to_string(),
                        install_error_code: Some(
                            REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                        ),
                    }
                } else {
                    assert!(!cancel_cb(), "cancel_cb became poisoned during retry");
                    WorkerInstallOutcome {
                        updated: true,
                        installed_version: Some("1.0.0".to_string()),
                        target_version: Some("1.0.0".to_string()),
                        artifact_sha256: Some("abc".to_string()),
                        reason: "updated".to_string(),
                        install_error_code: None,
                    }
                }
            }
        },
        move |exe, cancel_ctx| async move {
            ensure_linux_desktop_if_needed_with(
                exe.as_deref(),
                || async { false },
                |_| true,
                move || {
                    let elev_ctx = cancel_ctx.clone();
                    provision_linux_desktop_environment_with(
                        || true,
                        || Some(LinuxPackageManager::Apt),
                        move || async move {
                            let out = run_supervised_tail_command(
                                std::ffi::OsString::from("sh"),
                                vec![
                                    std::ffi::OsString::from("-c"),
                                    std::ffi::OsString::from("true"),
                                ],
                                None,
                                Duration::from_secs(3),
                                0,
                                elev_ctx,
                            )
                            .await;
                            out.code == 0
                        },
                        || Ok("alice:x:1000:1000::/home/alice:/bin/bash\n".to_string()),
                        pick_linux_desktop_user,
                        move |_script_path, _args| async move {
                            run_supervised_tail_command(
                                std::ffi::OsString::from("sh"),
                                vec![
                                    std::ffi::OsString::from("-c"),
                                    std::ffi::OsString::from("echo desktop_done"),
                                ],
                                None,
                                Duration::from_secs(5),
                                OUTPUT_TAIL_BYTES,
                                cancel_ctx,
                            )
                            .await
                        },
                    )
                },
            )
            .await
        },
        || None,
    )
    .await;
    assert!(res_ok.updated);
    assert_eq!(res_ok.reason, "updated");
    assert_eq!(attempts.load(Ordering::SeqCst), 2);

    // Part B: parent auth revocation during desktop provisioning skips retry stage completely and cleans temp dir before lock release.
    let attempts_rev = Arc::new(AtomicUsize::new(0));
    let att_b = Arc::clone(&attempts_rev);
    let entered = Arc::new(tokio::sync::Notify::new());
    let ent_b = Arc::clone(&entered);
    let td_rev = Arc::new(StdMutex::new(None::<PathBuf>));
    let td_b = Arc::clone(&td_rev);
    let inner_rev = Arc::clone(&bridge.inner);
    let auth_rx_rev = auth_rx.clone();
    let task = tokio::spawn(async move {
        run_install_or_refresh_locked_with(
            &inner_rev,
            epoch,
            &auth_rx_rev,
            true,
            move |_, _, cancel_cb| {
                assert!(!cancel_cb());
                let idx = att_b.fetch_add(1, Ordering::SeqCst);
                assert_eq!(idx, 0, "retry phase 2 must never start after parent cancel");
                async {
                    WorkerInstallOutcome {
                        updated: false,
                        installed_version: None,
                        target_version: Some("1.0.0".to_string()),
                        artifact_sha256: None,
                        reason: "linux_worker_missing_shared_libs".to_string(),
                        install_error_code: Some(
                            REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                        ),
                    }
                }
            },
            move |exe, cancel_ctx| {
                let ent = Arc::clone(&ent_b);
                let tdc = Arc::clone(&td_b);
                async move {
                    ensure_linux_desktop_if_needed_with(
                        exe.as_deref(),
                        || async { false },
                        |_| true,
                        move || {
                            provision_linux_desktop_environment_with(
                                || true,
                                || Some(LinuxPackageManager::Apt),
                                || async { true },
                                || {
                                    Ok("alice:x:1000:1000::/home/alice:/bin/bash\n"
                                        .to_string())
                                },
                                pick_linux_desktop_user,
                                move |script_path, _args| {
                                    let td = script_path.parent().unwrap().to_path_buf();
                                    *tdc.lock().unwrap() = Some(td.clone());
                                    async move {
                                        ent.notify_one();
                                        run_supervised_tail_command(
                                            std::ffi::OsString::from("sh"),
                                            vec![
                                                std::ffi::OsString::from("-c"),
                                                std::ffi::OsString::from("sleep 10"),
                                            ],
                                            None,
                                            Duration::from_secs(10),
                                            OUTPUT_TAIL_BYTES,
                                            cancel_ctx,
                                        )
                                        .await
                                    }
                                },
                            )
                        },
                    )
                    .await
                }
            },
            || None,
        )
        .await
    });

    entered.notified().await;
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert!(!try_acquire_sidecar_commit(&bridge.inner));
    let td_path = td_rev.lock().unwrap().clone().unwrap();
    assert!(td_path.exists());

    let _ = auth_tx.send(false);
    let outcome = task.await.unwrap();
    assert_eq!(outcome.reason, "session_revoked");
    assert_eq!(attempts_rev.load(Ordering::SeqCst), 1);
    assert!(!td_path.exists());
    assert!(try_acquire_sidecar_commit(&bridge.inner));
    release_sidecar_commit(&bridge.inner);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn linux_desktop_termination_unconfirmed_returns_promptly_logs_warning_and_releases_sidecar_lock() {
    use crate::remote_desktop::linux_desktop::{
        ensure_linux_desktop_if_needed_with, pick_linux_desktop_user_with,
        provision_linux_desktop_environment_outcome_with, LinuxPackageManager,
        ScriptExecOutcome,
    };

    let dir = std::env::temp_dir().join(format!("bridge_ld_unconf_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let cfg = test_cfg(&dir);
    let cred = Arc::new(Mutex::new(test_cred()));
    let (auth_tx, auth_rx) = watch::channel(true);
    let (out_tx, _out_rx) = mpsc::unbounded_channel();
    let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
        cfg,
        cred,
        true,
        false,
        Arc::new(DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(AtomicUsize::new(0)),
        )),
        Duration::from_secs(1),
        Duration::from_secs(1),
        Duration::from_secs(1),
    );
    for missing_libs_case in [false, true] {
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
        let epoch = bridge.inner.auth_epoch.load(Ordering::Acquire);

        let td_observed: Arc<StdMutex<Option<PathBuf>>> = Arc::new(StdMutex::new(None));
        let td_clone = Arc::clone(&td_observed);
        let entered = Arc::new(tokio::sync::Notify::new());
        let ent_clone = Arc::clone(&entered);
        let warnings: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
        let warn_clone = Arc::clone(&warnings);

        let inner_run = Arc::clone(&bridge.inner);
        let auth_rx_run = auth_rx.clone();
        let task = tokio::spawn(async move {
            run_install_or_refresh_locked_with_diag(
                &inner_run,
                epoch,
                &auth_rx_run,
                true,
                move |_, _, _| async move {
                    if missing_libs_case {
                        WorkerInstallOutcome {
                            updated: false,
                            installed_version: None,
                            target_version: Some("1.0.0".to_string()),
                            artifact_sha256: Some("abc".to_string()),
                            reason: "linux_worker_missing_shared_libs".to_string(),
                            install_error_code: Some(
                                REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED,
                            ),
                        }
                    } else {
                        WorkerInstallOutcome {
                            updated: true,
                            installed_version: Some("1.0.0".to_string()),
                            target_version: Some("1.0.0".to_string()),
                            artifact_sha256: Some("abc".to_string()),
                            reason: "updated".to_string(),
                            install_error_code: None,
                        }
                    }
                },
                move |exe, _cancel_ctx| {
                    let tdc = Arc::clone(&td_clone);
                    let ent = Arc::clone(&ent_clone);
                    async move {
                        ensure_linux_desktop_if_needed_with(
                            exe.as_deref(),
                            || async { false },
                            |_| !missing_libs_case,
                            move || {
                                provision_linux_desktop_environment_outcome_with(
                                    || true,
                                    || Some(LinuxPackageManager::Apt),
                                    || async { true },
                                    || {
                                        Ok("alice:x:1000:1000::/home/alice:/bin/bash\n"
                                            .to_string())
                                    },
                                    |passwd| pick_linux_desktop_user_with(passwd, |_| true),
                                    move |script_path, _args| {
                                        *tdc.lock().unwrap() =
                                            Some(script_path.parent().unwrap().to_path_buf());
                                        async move {
                                            ent.notify_one();
                                            tokio::time::sleep(Duration::from_millis(30)).await;
                                            ScriptExecOutcome::TerminationUnconfirmed {
                                                detail: "elevated child EPERM; may still be finishing".to_string(),
                                            }
                                        }
                                    },
                                )
                            },
                        )
                        .await
                    }
                },
                || Some(PathBuf::from("/tmp/fake-linux-worker")),
                move |msg| warn_clone.lock().unwrap().push(msg.to_string()),
            )
            .await
        });

        entered.notified().await;
        let _ = auth_tx.send(false);
        let outcome = task.await.unwrap();
        assert_eq!(outcome.reason, "session_revoked");

        let logged = warnings.lock().unwrap();
        assert!(
            logged.iter().any(|w| {
                w.contains("termination_unconfirmed")
                    && w.contains("elevated child EPERM; may still be finishing")
            }),
            "expected local non-fatal TerminationUnconfirmed diagnostic on revoke (missing_libs_case={missing_libs_case}), got: {logged:?}"
        );

        let td = td_observed.lock().unwrap().clone().unwrap();
        assert!(!td.exists(), "temp dir must be cleaned up on bounded exit");
        assert!(try_acquire_sidecar_commit(&bridge.inner));
        release_sidecar_commit(&bridge.inner);
        let _ = auth_tx.send(true);
    }

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn local_access_state_persists_reloads_and_fails_closed_on_malformed_or_insecure_file() {
    let dir = std::env::temp_dir().join(format!("imcodes-rd-access-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let cred = Arc::new(Mutex::new(test_cred()));
    let seen = Arc::new(StdMutex::new(Vec::new()));
    let caps = Arc::new(StdMutex::new(vec![
        "remote.desktop.windows.h264.v2".into(),
        "remote.desktop.input.v1".into(),
    ]));
    let launcher = Arc::new(DuplexTestLauncher::new(
        seen.clone(),
        caps,
        Arc::new(AtomicUsize::new(0)),
    ));

    let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
        test_cfg(&dir),
        cred.clone(),
        true,
        true,
        launcher.clone(),
        Duration::from_secs(2),
        Duration::from_secs(2),
        Duration::from_secs(2),
    );
    assert!(!bridge.is_paused());
    assert!(bridge
        .capabilities()
        .contains(&"remote.desktop.windows.h264.v2".to_string()));

    let mut cap_rx = bridge.capability_watch().unwrap();
    bridge.set_paused(true).await.unwrap();
    assert!(bridge.is_paused());
    assert!(cap_rx.changed().await.is_ok());
    assert_eq!(
        bridge.capabilities(),
        vec![REMOTE_DESKTOP_ACCESS_PAUSED_CAPABILITY.to_string()]
    );

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    bridge.on_authenticated(out_tx.clone(), auth_rx.clone());
    assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_PREPARE, &make_prepare("s_blocked"), &out_tx, &auth_rx));
    let term = out_rx.recv().await.unwrap();
    assert_eq!(term["type"], REMOTE_DESKTOP_MSG_TERMINAL);
    assert_eq!(term["reason"], REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE);
    assert_eq!(term["detail"], "access_paused");
    assert!(seen.lock().unwrap().is_empty(), "worker must not start when paused");

    // Reloading from disk preserves paused=true
    let bridge_reloaded = EdgeRemoteDesktopBridge::with_test_launcher(
        test_cfg(&dir),
        cred.clone(),
        true,
        true,
        launcher.clone(),
        Duration::from_secs(2),
        Duration::from_secs(2),
        Duration::from_secs(2),
    );
    assert!(bridge_reloaded.is_paused());

    // Resume restores worker capabilities
    bridge_reloaded.set_paused(false).await.unwrap();
    assert!(!bridge_reloaded.is_paused());
    assert!(bridge_reloaded
        .capabilities()
        .contains(&"remote.desktop.windows.h264.v2".to_string()));

    // Malformed file fails closed
    let state_path = dir.join(REMOTE_DESKTOP_ACCESS_STATE_FILE);
    fs::write(&state_path, b"{not json").unwrap();
    let bridge_corrupt = EdgeRemoteDesktopBridge::with_test_launcher(
        test_cfg(&dir),
        cred.clone(),
        true,
        true,
        launcher.clone(),
        Duration::from_secs(2),
        Duration::from_secs(2),
        Duration::from_secs(2),
    );
    assert!(bridge_corrupt.is_paused());

    // World-readable file fails closed on Unix
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::write(&state_path, br#"{"version":1,"paused":false}"#).unwrap();
        fs::set_permissions(&state_path, fs::Permissions::from_mode(0o644)).unwrap();
        let bridge_insecure = EdgeRemoteDesktopBridge::with_test_launcher(
            test_cfg(&dir),
            cred,
            true,
            true,
            launcher,
            Duration::from_secs(2),
            Duration::from_secs(2),
            Duration::from_secs(2),
        );
        assert!(bridge_insecure.is_paused());
    }

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn local_panel_disconnect_stop_all_traffic_and_ipc_access_state() {
    let dir = std::env::temp_dir().join(format!("imcodes-rd-local-ops-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let cred = Arc::new(Mutex::new(test_cred()));
    let seen = Arc::new(StdMutex::new(Vec::new()));
    let caps = Arc::new(StdMutex::new(vec!["remote.desktop.windows.h264.v2".into()]));
    let recorded = Arc::new(StdMutex::new(Vec::new()));
    let launcher = Arc::new(
        DuplexTestLauncher::new(seen, caps, Arc::new(AtomicUsize::new(0)))
            .with_recorded_commands(recorded.clone()),
    );

    let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
        test_cfg(&dir),
        cred,
        true,
        true,
        launcher,
        Duration::from_secs(5),
        Duration::from_secs(5),
        Duration::from_secs(5),
    );
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

    assert!(bridge.dispatch_command(REMOTE_DESKTOP_MSG_PREPARE, &make_prepare("sess_live"), &out_tx, &auth_rx));
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if !bridge.inner.core.lock().await.active_session_ids().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    // Simulate worker status + local traffic telemetry frames
    {
        let mut core = bridge.inner.core.lock().await;
        let status_line = json!({
            "type": crate::remote_desktop::REMOTE_DESKTOP_MSG_STATUS,
            "requestId": "req_1",
            "sessionId": "sess_live",
            "capability": sample_cap(),
            "mode": "control",
            "inputEpoch": 1,
            "state": "direct",
            "inputEnabled": true,
            "peerConnected": true
        })
        .to_string();
        assert!(matches!(
            core.push_inbound_line(&status_line, None),
            crate::remote_desktop::ipc::WorkerInboundOutcome::Forward(_)
        ));
        let traffic_line = json!({
            "type": crate::remote_desktop::REMOTE_DESKTOP_TRAFFIC_WORKER_MSG,
            "requestId": "req_1",
            "sessionId": "sess_live",
            "capability": sample_cap(),
            "transportId": "peer_1",
            "bytesSent": 1024,
            "bytesReceived": 4096
        })
        .to_string();
        assert!(matches!(
            core.push_inbound_line(&traffic_line, None),
            crate::remote_desktop::ipc::WorkerInboundOutcome::Ignore
        ));
    }

    let snap = bridge.status_snapshot().await;
    assert_eq!(snap.connections.len(), 1);
    assert_ne!(snap.connections[0].id, "sess_live");
    assert_eq!(snap.connections[0].label, "#1");
    assert_eq!(snap.connections[0].mode, "control");
    assert_eq!(snap.traffic.total.bytes_sent, 1024);
    assert_eq!(snap.traffic.total.bytes_received, 4096);

    assert!(!bridge.disconnect("missing_public_id").await.unwrap());
    let pub_id = snap.connections[0].id.clone();
    assert!(bridge.disconnect(&pub_id).await.unwrap());

    // DuplexTestLauncher auto-emits TERMINAL on STOP
    let term = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Some(msg) = out_rx.recv().await {
                if msg.get("type").and_then(|v| v.as_str()) == Some(REMOTE_DESKTOP_MSG_TERMINAL) {
                    break msg;
                }
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(term["sessionId"], "sess_live");

    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if bridge.status_snapshot().await.connections.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    let snap_after = bridge.status_snapshot().await;
    assert!(snap_after.connections.is_empty());
    assert_eq!(snap_after.traffic.connections.len(), 1);
    assert!(snap_after.traffic.connections[0].ended_at.is_some());

    // Toggle pause forwards local_access_state to warm worker over IPC
    tokio::time::timeout(Duration::from_secs(2), async {
        while bridge.inner.worker_handle.lock().await.is_some() || bridge.is_upgrade_blocked() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let epoch = bridge.inner.auth_epoch.load(Ordering::Acquire);
    ensure_worker_started(&bridge.inner, epoch, &auth_rx)
        .await
        .expect("warm worker should start for pause forwarding");
    bridge.set_paused(true).await.unwrap();
    bridge.set_paused(false).await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let recs = recorded.lock().unwrap().clone();
            let has_paused = recs.iter().any(|v| {
                v.get("type").and_then(|t| t.as_str()) == Some(REMOTE_DESKTOP_LOCAL_ACCESS_STATE_MSG)
                    && v.get("paused").and_then(|p| p.as_bool()) == Some(true)
            });
            let has_resumed = recs.iter().any(|v| {
                v.get("type").and_then(|t| t.as_str()) == Some(REMOTE_DESKTOP_LOCAL_ACCESS_STATE_MSG)
                    && v.get("paused").and_then(|p| p.as_bool()) == Some(false)
            });
            if has_paused && has_resumed {
                break;
            }
            drop(recs);
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn concurrent_set_paused_and_prepare_linearize_without_admitting_session_after_pause() {
    let dir = std::env::temp_dir().join(format!("imcodes-rd-pause-race-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let cred = Arc::new(Mutex::new(test_cred()));
    let recorded = Arc::new(StdMutex::new(Vec::new()));
    let start_entered = Arc::new(tokio::sync::Notify::new());
    let allow_finish = Arc::new(tokio::sync::Notify::new());

    struct GateWorkerLauncher {
        inner: DuplexTestLauncher,
        start_entered: Arc<tokio::sync::Notify>,
        allow_finish: Arc<tokio::sync::Notify>,
    }

    impl WorkerLauncher for GateWorkerLauncher {
        fn start_worker(
            &self,
            connection_generation: u64,
            event_tx: mpsc::UnboundedSender<WorkerEvent>,
        ) -> crate::remote_desktop::ipc::BoxFuture<
            '_,
            Result<(WorkerSessionHandle, Option<String>), String>,
        > {
            let start_entered = self.start_entered.clone();
            let allow_finish = self.allow_finish.clone();
            let fut = self.inner.start_worker(connection_generation, event_tx);
            Box::pin(async move {
                start_entered.notify_one();
                allow_finish.notified().await;
                fut.await
            })
        }

        fn runtime_capabilities(&self) -> Vec<String> {
            self.inner.runtime_capabilities()
        }
    }

    let launcher = Arc::new(GateWorkerLauncher {
        inner: DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(vec!["remote.desktop.windows.h264.v2".into()])),
            Arc::new(AtomicUsize::new(0)),
        )
        .with_recorded_commands(recorded.clone()),
        start_entered: start_entered.clone(),
        allow_finish: allow_finish.clone(),
    });
    let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
        test_cfg(&dir),
        cred,
        true,
        true,
        launcher,
        Duration::from_secs(5),
        Duration::from_secs(5),
        Duration::from_secs(5),
    );
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

    assert!(bridge.dispatch_command(
        REMOTE_DESKTOP_MSG_PREPARE,
        &make_prepare("sess_race_1"),
        &out_tx,
        &auth_rx,
    ));
    start_entered.notified().await;

    // Pause concurrently while slow worker startup is still in flight
    bridge.set_paused(true).await.unwrap();
    allow_finish.notify_one();

    let term = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(term["type"], REMOTE_DESKTOP_MSG_TERMINAL);
    assert_eq!(term["sessionId"], "sess_race_1");
    assert_eq!(term["reason"], REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE);
    assert_eq!(term["detail"], "access_paused");

    // Fence cleared, zero active sessions, and zero PREPARE forwarded to worker
    assert!(!bridge.is_upgrade_blocked());
    assert!(bridge.inner.core.lock().await.active_session_ids().is_empty());
    tokio::time::sleep(Duration::from_millis(30)).await;
    let recs = recorded.lock().unwrap().clone();
    assert!(
        !recs
            .iter()
            .any(|v| v.get("type").and_then(|t| t.as_str()) == Some(REMOTE_DESKTOP_MSG_PREPARE)),
        "worker must not receive PREPARE when pause linearized ahead of track/send: {recs:?}"
    );
    assert!(recs.iter().any(|v| {
        v.get("type").and_then(|t| t.as_str()) == Some(REMOTE_DESKTOP_LOCAL_ACCESS_STATE_MSG)
            && v.get("paused").and_then(|p| p.as_bool()) == Some(true)
    }));

    // Resuming allows subsequent PREPARE to succeed normally
    bridge.set_paused(false).await.unwrap();
    assert!(bridge.dispatch_command(
        REMOTE_DESKTOP_MSG_PREPARE,
        &make_prepare("sess_after_resume"),
        &out_tx,
        &auth_rx,
    ));
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if bridge
                .inner
                .core
                .lock()
                .await
                .active_session_ids()
                .contains("sess_after_resume")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn concurrent_resume_and_worker_install_converge_to_unpaused_worker_state_and_conserve_reservations() {
    let dir = std::env::temp_dir().join(format!("imcodes-rd-resume-race-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let cred = Arc::new(Mutex::new(test_cred()));
    let recorded = Arc::new(StdMutex::new(Vec::new()));
    let start_entered = Arc::new(tokio::sync::Notify::new());
    let allow_finish = Arc::new(tokio::sync::Notify::new());

    struct GateResumeLauncher {
        inner: DuplexTestLauncher,
        start_entered: Arc<tokio::sync::Notify>,
        allow_finish: Arc<tokio::sync::Notify>,
    }

    impl WorkerLauncher for GateResumeLauncher {
        fn start_worker(
            &self,
            connection_generation: u64,
            event_tx: mpsc::UnboundedSender<WorkerEvent>,
        ) -> crate::remote_desktop::ipc::BoxFuture<
            '_,
            Result<(WorkerSessionHandle, Option<String>), String>,
        > {
            let start_entered = self.start_entered.clone();
            let allow_finish = self.allow_finish.clone();
            let fut = self.inner.start_worker(connection_generation, event_tx);
            Box::pin(async move {
                start_entered.notify_one();
                allow_finish.notified().await;
                fut.await
            })
        }

        fn runtime_capabilities(&self) -> Vec<String> {
            self.inner.runtime_capabilities()
        }
    }

    let launcher = Arc::new(GateResumeLauncher {
        inner: DuplexTestLauncher::new(
            Arc::new(StdMutex::new(Vec::new())),
            Arc::new(StdMutex::new(vec!["remote.desktop.windows.h264.v2".into()])),
            Arc::new(AtomicUsize::new(0)),
        )
        .with_recorded_commands(recorded.clone()),
        start_entered: start_entered.clone(),
        allow_finish: allow_finish.clone(),
    });
    let bridge = EdgeRemoteDesktopBridge::with_test_launcher(
        test_cfg(&dir),
        cred,
        true,
        true,
        launcher,
        Duration::from_secs(5),
        Duration::from_secs(5),
        Duration::from_secs(5),
    );
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

    // Queue TWO PREPARE items for the same session_id while worker startup is suspended:
    // prepare_counts["sess_dup"] == 2 initially.
    assert!(bridge.dispatch_command(
        REMOTE_DESKTOP_MSG_PREPARE,
        &make_prepare("sess_dup"),
        &out_tx,
        &auth_rx,
    ));
    assert!(bridge.dispatch_command(
        REMOTE_DESKTOP_MSG_PREPARE,
        &make_prepare("sess_dup"),
        &out_tx,
        &auth_rx,
    ));
    start_entered.notified().await;
    assert_eq!(
        bridge.inner.fence.lock().unwrap().prepare_counts.get("sess_dup").copied(),
        Some(2),
        "both queued PREPAREs must hold independent reservations"
    );

    // Pause while slow worker start is in flight, then resume right around handle install.
    bridge.set_paused(true).await.unwrap();
    let bridge_resume = bridge.clone();
    let resume_task = tokio::spawn(async move {
        bridge_resume.set_paused(false).await.unwrap();
    });
    allow_finish.notify_one();
    resume_task.await.unwrap();

    // Wait for both queued items on sess_dup to finish processing.
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let remaining = bridge
                .inner
                .fence
                .lock()
                .unwrap()
                .prepare_counts
                .get("sess_dup")
                .copied()
                .unwrap_or(0);
            if remaining == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    // Conservation check: neither item double-decremented nor leaked reservation.
    assert!(bridge
        .inner
        .fence
        .lock()
        .unwrap()
        .prepare_counts
        .is_empty());

    // Wait briefly for worker pipe reader to record all IPC frames, then check final
    // local_access_state on the installed worker handle is consistent with !is_paused().
    tokio::time::sleep(Duration::from_millis(40)).await;
    let recs = recorded.lock().unwrap().clone();
    let access_states: Vec<bool> = recs
        .iter()
        .filter(|v| {
            v.get("type").and_then(|t| t.as_str()) == Some(REMOTE_DESKTOP_LOCAL_ACCESS_STATE_MSG)
        })
        .filter_map(|v| v.get("paused").and_then(|p| p.as_bool()))
        .collect();
    if let Some(&last_state) = access_states.last() {
        assert!(
            !last_state,
            "installed worker must never retain stale paused=true after concurrent resume: {access_states:?}"
        );
    }

    // Clean drain of any terminal emitted before resume took effect
    while out_rx.try_recv().is_ok() {}
    assert!(!bridge.is_paused());

    // Subsequent PREPARE succeeds cleanly
    assert!(bridge.dispatch_command(
        REMOTE_DESKTOP_MSG_PREPARE,
        &make_prepare("sess_post_resume"),
        &out_tx,
        &auth_rx,
    ));
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if bridge
                .inner
                .core
                .lock()
                .await
                .active_session_ids()
                .contains("sess_post_resume")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();

    let _ = fs::remove_dir_all(&dir);
}
