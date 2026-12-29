use super::*;

#[test]
fn mint_enable_grant_requires_elevated_caller() {
    let dir = make_temp_state_dir();
    assert_eq!(
        mint_enable_grant_with_elevation(&dir, false, 60_000).unwrap_err(),
        "proximity_authorization_required"
    );
    assert!(!grant_path(&dir).exists());

    let ok = mint_enable_grant_with_elevation(&dir, true, 60_000).unwrap();
    assert_eq!(ok.grant.len(), 64);
    assert!(grant_path(&dir).exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn unix_writable_state_dir_fails_closed() {
    use std::os::unix::fs::PermissionsExt;
    let dir = make_temp_state_dir();
    let mock = MockUnlockState::new(false, true);
    let cu = make_cu(&dir, Arc::clone(&mock));
    let svc = LocalProximityUnlockService::new(dir.clone(), cu).with_support_override(true);
    let grant = svc.mint_test_enable_grant(60_000).unwrap().grant;
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o777)).unwrap();

    assert_eq!(
        svc.trigger_unlock(Some("abc")).await.unwrap_err(),
        "proximity_config_untrusted"
    );
    assert_eq!(
        svc.set_enabled(true, Some(&grant)).await.unwrap_err(),
        "proximity_config_untrusted"
    );
    assert_eq!(
        svc.set_enabled(false, None).await.unwrap_err(),
        "proximity_config_untrusted"
    );
    assert_eq!(
        svc.mint_test_enable_grant(60_000).unwrap_err(),
        "proximity_config_untrusted"
    );
    assert_eq!(
        std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
        0o777
    );
    let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn windows_state_acl_policy_rejects_untrusted_principals_and_inheritance() {
    let dir_flags = ACE_FLAG_OBJECT_INHERIT | ACE_FLAG_CONTAINER_INHERIT;
    let valid_dir_aces = vec![
        WindowsAclAce {
            sid: WINDOWS_SYSTEM_SID.to_string(),
            is_deny: false,
            access_mask: WINDOWS_REQUIRED_FULL_CONTROL,
            flags: dir_flags,
        },
        WindowsAclAce {
            sid: WINDOWS_ADMINISTRATORS_SID.to_string(),
            is_deny: false,
            access_mask: WINDOWS_REQUIRED_FULL_CONTROL,
            flags: dir_flags,
        },
    ];
    let valid_file_aces = vec![
        WindowsAclAce {
            sid: WINDOWS_SYSTEM_SID.to_string(),
            is_deny: false,
            access_mask: WINDOWS_REQUIRED_FULL_CONTROL,
            flags: 0,
        },
        WindowsAclAce {
            sid: WINDOWS_ADMINISTRATORS_SID.to_string(),
            is_deny: false,
            access_mask: WINDOWS_REQUIRED_FULL_CONTROL,
            flags: 0,
        },
    ];

    // Valid SYSTEM / Administrators protected DACLs pass for both dirs and files.
    assert_eq!(
        evaluate_windows_state_acl(Some(WINDOWS_SYSTEM_SID), true, true, &valid_dir_aces, true),
        Ok(())
    );
    assert_eq!(
        evaluate_windows_state_acl(
            Some(WINDOWS_ADMINISTRATORS_SID),
            true,
            true,
            &valid_file_aces,
            false
        ),
        Ok(())
    );

    // Standard user, Users, Authenticated Users, and Everyone ACEs fail closed.
    for extra_sid in ["S-1-5-21-100-200-300-1001", "S-1-5-32-545", "S-1-5-11", "S-1-1-0"] {
        let mut aces = valid_dir_aces.clone();
        aces.push(WindowsAclAce {
            sid: extra_sid.to_string(),
            is_deny: false,
            access_mask: WINDOWS_REQUIRED_FULL_CONTROL,
            flags: dir_flags,
        });
        assert_eq!(
            evaluate_windows_state_acl(Some(WINDOWS_SYSTEM_SID), true, true, &aces, true),
            Err("unexpected_principal"),
            "principal {extra_sid} must be rejected"
        );
    }

    // Standard-user owner fails closed.
    assert_eq!(
        evaluate_windows_state_acl(
            Some("S-1-5-21-100-200-300-1001"),
            true,
            true,
            &valid_dir_aces,
            true
        ),
        Err("unauthorized_owner")
    );

    // Missing or unprotected (inherited) DACL fails closed.
    assert_eq!(
        evaluate_windows_state_acl(Some(WINDOWS_SYSTEM_SID), false, true, &valid_dir_aces, true),
        Err("dacl_inheritance_enabled")
    );
    assert_eq!(
        evaluate_windows_state_acl(Some(WINDOWS_SYSTEM_SID), true, false, &valid_dir_aces, true),
        Err("dacl_inheritance_enabled")
    );

    // Inherited ACE flag fails closed.
    let mut inherited = valid_file_aces.clone();
    inherited[0].flags |= ACE_FLAG_INHERITED;
    assert_eq!(
        evaluate_windows_state_acl(Some(WINDOWS_SYSTEM_SID), true, true, &inherited, false),
        Err("inherited_ace_present")
    );

    // Deny ACE fails closed.
    let mut with_deny = valid_file_aces.clone();
    with_deny.push(WindowsAclAce {
        sid: WINDOWS_ADMINISTRATORS_SID.to_string(),
        is_deny: true,
        access_mask: 0x0002,
        flags: 0,
    });
    assert_eq!(
        evaluate_windows_state_acl(Some(WINDOWS_SYSTEM_SID), true, true, &with_deny, false),
        Err("deny_ace_present")
    );

    // Missing privileged FullControl fails closed.
    let mut missing_admin = valid_file_aces.clone();
    missing_admin.pop();
    assert_eq!(
        evaluate_windows_state_acl(Some(WINDOWS_SYSTEM_SID), true, true, &missing_admin, false),
        Err("missing_privileged_full_control")
    );

    // Directory missing OI|CI inheritance flags fails closed.
    let no_inherit = valid_file_aces.clone();
    assert_eq!(
        evaluate_windows_state_acl(Some(WINDOWS_SYSTEM_SID), true, true, &no_inherit, true),
        Err("missing_inheritance_flags")
    );
}

#[cfg(target_os = "windows")]
#[tokio::test]
async fn windows_protected_storage_rejects_default_dir_and_supports_full_elevated_lifecycle() {
    let dir = make_strict_temp_state_dir();
    assert!(
        crate::windows_file_transfer::win32::verify_protected_dir_acl_win(&dir).is_err(),
        "default user-writable temp dir must not satisfy protected privileged-only ACL"
    );
    if !crate::install_report::is_process_elevated() {
        assert_eq!(
            crate::local_proximity_unlock::mint_enable_grant(&dir).unwrap_err(),
            "proximity_authorization_required"
        );
        let _ = std::fs::remove_dir_all(&dir);
        return;
    }

    let mock = MockUnlockState::new(false, true);
    let cu = make_cu(&dir, Arc::clone(&mock));
    let bridge = Arc::new(ActiveControlBridge(AtomicBool::new(false)));
    let svc = LocalProximityUnlockService::new(dir.clone(), cu)
        .with_remote_control_probe(make_remote_probe(Arc::clone(&bridge)))
        .with_remote_desktop_bridge(bridge)
        .with_cooldown(Duration::from_millis(0));

    // Clean missing directory / file must report disabled (not untrusted).
    assert_eq!(
        svc.trigger_unlock(Some("missing")).await.unwrap_err(),
        "proximity_unlock_disabled"
    );

    // Full elevated positive lifecycle on actual <state_dir>\proximity-unlock\ layout.
    let g1 = crate::local_proximity_unlock::mint_enable_grant(&dir)
        .unwrap()
        .grant;
    assert!(grant_path(&dir).starts_with(dir.join("proximity-unlock")));
    assert!(grant_path(&dir).exists());

    let tok_v1 = svc.set_enabled(true, Some(&g1)).await.unwrap().token.unwrap();
    assert!(config_path(&dir).exists());
    assert!(!grant_path(&dir).exists());

    mock.screen_locked.store(true, Ordering::SeqCst);
    assert_eq!(svc.trigger_unlock(Some(&tok_v1)).await.unwrap().status, "unlocked");

    let g2 = crate::local_proximity_unlock::mint_enable_grant(&dir)
        .unwrap()
        .grant;
    let tok_v2 = svc.set_enabled(true, Some(&g2)).await.unwrap().token.unwrap();
    assert_ne!(tok_v2, tok_v1);
    assert_eq!(
        svc.trigger_unlock(Some(&tok_v1)).await.unwrap_err(),
        "invalid_proximity_token"
    );

    svc.set_enabled(false, None).await.unwrap();
    assert_eq!(
        svc.trigger_unlock(Some(&tok_v2)).await.unwrap_err(),
        "proximity_unlock_disabled"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn set_enabled_rejects_when_remote_control_starts_during_commit_probe() {
    let dir = make_temp_state_dir();
    let mock = MockUnlockState::new(false, true);
    let cu = make_cu(&dir, Arc::clone(&mock));
    let bridge = Arc::new(ActiveControlBridge(AtomicBool::new(false)));
    let svc = Arc::new(
        LocalProximityUnlockService::new(dir.clone(), Arc::clone(&cu))
            .with_remote_control_probe(make_remote_probe(Arc::clone(&bridge)))
            .with_remote_desktop_bridge(bridge.clone())
            .with_support_override(true)
            .with_cooldown(Duration::from_millis(0)),
    );

    let g1 = svc.mint_test_enable_grant(60_000).unwrap().grant;
    let tok_v1 = svc.set_enabled(true, Some(&g1)).await.unwrap().token.unwrap();

    // Gate only the 2nd (commit-stage) probe of the rotation call.
    let g2 = svc.mint_test_enable_grant(60_000).unwrap().grant;
    let target_call = mock.probe_calls.load(Ordering::SeqCst) + 2;
    mock.gate_probe_on_call.store(target_call, Ordering::SeqCst);
    mock.gate_probe.store(true, Ordering::SeqCst);

    let svc_task = Arc::clone(&svc);
    let g_task = g2.clone();
    let handle = tokio::spawn(async move { svc_task.set_enabled(true, Some(&g_task)).await });
    mock.probe_entered.notified().await;
    bridge.0.store(true, Ordering::SeqCst);
    mock.probe_release.notify_waiters();

    assert_eq!(handle.await.unwrap().unwrap_err(), "remote_control_locked");
    // Grant must NOT be consumed and token_v1 must NOT be rotated.
    assert!(grant_path(&dir).exists());
    bridge.0.store(false, Ordering::SeqCst);
    mock.screen_locked.store(true, Ordering::SeqCst);
    assert_eq!(
        svc.trigger_unlock(Some(&tok_v1)).await.unwrap().status,
        "unlocked"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn set_enabled_rejects_when_screen_locks_before_commit_probe() {
    let dir = make_temp_state_dir();
    let mock = MockUnlockState::new(false, true);
    let cu = make_cu(&dir, Arc::clone(&mock));
    let svc = Arc::new(
        LocalProximityUnlockService::new(dir.clone(), Arc::clone(&cu))
            .with_support_override(true)
            .with_cooldown(Duration::from_millis(0)),
    );

    // Enable token_v1 while unlocked.
    let g1 = svc.mint_test_enable_grant(60_000).unwrap().grant;
    let tok_v1 = svc.set_enabled(true, Some(&g1)).await.unwrap().token.unwrap();

    // Prepare rotation with grant_v2. First probe sees Unlocked and then locks the screen
    // right before the commit-stage probe runs inside config_mutex.
    let g2 = svc.mint_test_enable_grant(60_000).unwrap().grant;
    let calls_before = mock.probe_calls.load(Ordering::SeqCst);
    mock.screen_locked.store(false, Ordering::SeqCst);
    mock.lock_after_probe_call.store(calls_before + 1, Ordering::SeqCst);

    let err = svc.set_enabled(true, Some(&g2)).await.unwrap_err();
    assert_eq!(err, "screen_locked");
    assert_eq!(
        mock.probe_calls.load(Ordering::SeqCst),
        calls_before + 2,
        "set_enabled must re-probe screen lock state inside commit phase"
    );
    // Grant must NOT be consumed and token_v1 must remain active (no rotation).
    assert!(grant_path(&dir).exists());
    assert_eq!(
        svc.trigger_unlock(Some(&tok_v1)).await.unwrap().status,
        "unlocked"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn set_enabled_cancels_commit_probe_on_concurrent_disable() {
    let dir = make_temp_state_dir();
    let mock = MockUnlockState::new(false, true);
    let cu = make_cu(&dir, Arc::clone(&mock));
    let svc = Arc::new(
        LocalProximityUnlockService::new(dir.clone(), Arc::clone(&cu))
            .with_support_override(true)
            .with_cooldown(Duration::from_millis(0)),
    );
    let g1 = svc.mint_test_enable_grant(60_000).unwrap().grant;

    // Gate only the 2nd (commit-stage) probe inside config_mutex.
    mock.gate_probe_on_call.store(2, Ordering::SeqCst);
    mock.gate_probe.store(true, Ordering::SeqCst);

    let svc_enable = Arc::clone(&svc);
    let g_task = g1.clone();
    let enable_handle =
        tokio::spawn(async move { svc_enable.set_enabled(true, Some(&g_task)).await });
    mock.probe_entered.notified().await;

    // Concurrent disable cancels the commit-stage probe immediately via revocation_tx.
    svc.set_enabled(false, None).await.unwrap();
    assert_eq!(enable_handle.await.unwrap().unwrap_err(), "authority_revoked");
    let cfg_json: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(config_path(&dir)).unwrap(),
    )
    .unwrap();
    assert_eq!(cfg_json["enabled"], false);
    assert_eq!(cfg_json["tokenHashSha256"], "");
    assert!(grant_path(&dir).exists());
    let _ = std::fs::remove_dir_all(&dir);
}

struct GatedIdleBridge {
    active: AtomicBool,
    entered: Arc<Notify>,
    release: Arc<Notify>,
    gate_next: AtomicBool,
}

impl RemoteDesktopBridge for GatedIdleBridge {
    fn local_status_snapshot(
        &self,
    ) -> Pin<Box<dyn Future<Output = LocalRemoteDesktopStatusSnapshot> + Send + '_>> {
        let active = self.active.load(Ordering::SeqCst);
        Box::pin(async move {
            LocalRemoteDesktopStatusSnapshot {
                connections: if active {
                    vec![LocalPanelConnection {
                        id: "rd-conn-1".to_string(),
                        label: "Remote".to_string(),
                        connected_at: 1,
                        mode: "control".to_string(),
                        traffic: None,
                    }]
                } else {
                    vec![]
                },
                ..Default::default()
            }
        })
    }

    fn try_run_when_idle_sync(
        &self,
        action: Box<dyn FnOnce() -> Result<(), crate::extension::TryRunIdleError> + Send>,
    ) -> Pin<Box<dyn Future<Output = Result<(), crate::extension::TryRunIdleError>> + Send + '_>> {
        let active = self.active.load(Ordering::SeqCst);
        let gate = self.gate_next.swap(false, Ordering::SeqCst);
        let entered = Arc::clone(&self.entered);
        let release = Arc::clone(&self.release);
        Box::pin(async move {
            if gate {
                entered.notify_waiters();
                release.notified().await;
            }
            if active {
                return Err(crate::extension::TryRunIdleError::ActiveSession);
            }
            action()
        })
    }

    fn set_local_access_paused(
        &self,
        _paused: bool,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>> {
        Box::pin(async { Ok(()) })
    }

    fn stop_all_local_sessions(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + '_>> {
        Box::pin(async { Ok(()) })
    }

    fn disconnect_local_session(
        &self,
        _id: &str,
    ) -> Pin<Box<dyn Future<Output = Result<bool, String>> + Send + '_>> {
        Box::pin(async { Ok(false) })
    }
}

#[tokio::test]
async fn set_enabled_rejects_when_screen_locks_while_waiting_for_bridge_idle_fence() {
    let dir = make_temp_state_dir();
    let mock = MockUnlockState::new(false, true);
    let cu = make_cu(&dir, Arc::clone(&mock));
    let bridge = Arc::new(GatedIdleBridge {
        active: AtomicBool::new(false),
        entered: Arc::new(Notify::new()),
        release: Arc::new(Notify::new()),
        gate_next: AtomicBool::new(false),
    });
    let bridge_probe = Arc::clone(&bridge);
    let probe: RemoteControlActiveProbe = Arc::new(move || {
        let b = Arc::clone(&bridge_probe);
        Box::pin(async move { b.active.load(Ordering::SeqCst) })
    });
    let svc = Arc::new(
        LocalProximityUnlockService::new(dir.clone(), Arc::clone(&cu))
            .with_remote_control_probe(probe)
            .with_remote_desktop_bridge(bridge.clone())
            .with_support_override(true)
            .with_cooldown(Duration::from_millis(0)),
    );

    let g1 = svc.mint_test_enable_grant(60_000).unwrap().grant;
    let tok_v1 = svc.set_enabled(true, Some(&g1)).await.unwrap().token.unwrap();

    // Let BOTH async screen probes complete while unlocked, then block inside
    // try_run_when_idle_sync BEFORE commit_action runs and lock the screen!
    let g2 = svc.mint_test_enable_grant(60_000).unwrap().grant;
    bridge.gate_next.store(true, Ordering::SeqCst);
    let svc_task = Arc::clone(&svc);
    let g_task = g2.clone();
    let handle = tokio::spawn(async move { svc_task.set_enabled(true, Some(&g_task)).await });
    bridge.entered.notified().await;
    mock.screen_locked.store(true, Ordering::SeqCst);
    bridge.release.notify_waiters();

    assert_eq!(handle.await.unwrap().unwrap_err(), "screen_locked");
    // Grant must NOT be consumed and token_v1 must NOT be rotated.
    assert!(grant_path(&dir).exists());
    assert_eq!(
        svc.trigger_unlock(Some(&tok_v1)).await.unwrap().status,
        "unlocked"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
