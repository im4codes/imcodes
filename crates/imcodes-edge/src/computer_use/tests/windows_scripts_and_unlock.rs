use super::*;

pub(super) struct MockUnlockBackend {
    pub(super) secret_value: &'static str,
    pub(super) state_seq: std::sync::Mutex<std::collections::VecDeque<UnlockPlatformState>>,
    pub(super) configured: std::sync::Mutex<Result<bool, String>>,
    pub(super) perform_outcome: std::sync::Mutex<Vec<UnlockPerformOutcome>>,
    pub(super) perform_calls: std::sync::atomic::AtomicUsize,
    pub(super) configured_calls: std::sync::atomic::AtomicUsize,
    pub(super) now_ms: std::sync::atomic::AtomicU64,
    pub(super) clock_origin: Instant,
    pub(super) clock_advance_ms: std::sync::atomic::AtomicU64,
    pub(super) probe_advance_ms: std::sync::atomic::AtomicU64,
    pub(super) perform_delay: Duration,
    pub(super) probe_delay: Duration,
    pub(super) active_execs: std::sync::atomic::AtomicUsize,
    pub(super) max_concurrent_execs: std::sync::atomic::AtomicUsize,
    pub(super) ledger_cfg: UnlockLedgerConfig,
}

impl MockUnlockBackend {
    pub(super) fn new(
        states: Vec<UnlockPlatformState>,
        configured: Result<bool, String>,
        outcomes: Vec<UnlockPerformOutcome>,
    ) -> Self {
        Self {
            secret_value: "TopSecret_Unlock_991!",
            state_seq: std::sync::Mutex::new(states.into_iter().collect()),
            configured: std::sync::Mutex::new(configured),
            perform_outcome: std::sync::Mutex::new(outcomes),
            perform_calls: std::sync::atomic::AtomicUsize::new(0),
            configured_calls: std::sync::atomic::AtomicUsize::new(0),
            now_ms: std::sync::atomic::AtomicU64::new(1_700_000_000_000),
            clock_origin: Instant::now(),
            clock_advance_ms: std::sync::atomic::AtomicU64::new(0),
            probe_advance_ms: std::sync::atomic::AtomicU64::new(0),
            perform_delay: Duration::from_millis(0),
            probe_delay: Duration::from_millis(0),
            active_execs: std::sync::atomic::AtomicUsize::new(0),
            max_concurrent_execs: std::sync::atomic::AtomicUsize::new(0),
            ledger_cfg: UnlockLedgerConfig {
                native_ledger_dir: None,
                native_uid: None,
                native_expected_owner_uid: 0,
            },
        }
    }
}

impl TestUnlockBackend for MockUnlockBackend {
    fn probe_state<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPlatformState> + Send + 'a>>
    {
        Box::pin(async move {
            if !self.probe_delay.is_zero() {
                tokio::select! {
                    _ = wait_cancel_changed(cancel_rx) => {
                        return UnlockPlatformState::Unavailable("authority_revoked".to_string());
                    }
                    _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
                        return UnlockPlatformState::Unavailable("unlock_timeout".to_string());
                    }
                    _ = tokio::time::sleep(self.probe_delay) => {}
                }
            }
            let adv = self.probe_advance_ms.load(std::sync::atomic::Ordering::SeqCst);
            if adv > 0 {
                self.clock_advance_ms.fetch_add(adv, std::sync::atomic::Ordering::SeqCst);
            }
            let mut q = self.state_seq.lock().unwrap();
            if q.len() > 1 {
                q.pop_front().unwrap()
            } else {
                q.front()
                    .cloned()
                    .unwrap_or(UnlockPlatformState::Locked)
            }
        })
    }

    fn is_configured<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<bool, String>> + Send + 'a>>
    {
        Box::pin(async move {
            if cancel_rx.has_changed().unwrap_or(false) {
                return Err("authority_revoked".to_string());
            }
            if self.now_instant() >= deadline {
                return Err("unlock_timeout".to_string());
            }
            self.configured_calls
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.configured.lock().unwrap().clone()
        })
    }

    fn perform_unlock<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformOutcome> + Send + 'a>>
    {
        Box::pin(async move {
            let cur = self
                .active_execs
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                + 1;
            let prev_max = self
                .max_concurrent_execs
                .load(std::sync::atomic::Ordering::SeqCst);
            if cur > prev_max {
                self.max_concurrent_execs
                    .store(cur, std::sync::atomic::Ordering::SeqCst);
            }
            let outcome_override = if !self.perform_delay.is_zero() {
                tokio::select! {
                    _ = wait_cancel_changed(cancel_rx) => {
                        Some(UnlockPerformOutcome::NotAttempted("authority_revoked".to_string()))
                    }
                    _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
                        Some(UnlockPerformOutcome::NotAttempted("unlock_timeout".to_string()))
                    }
                    _ = tokio::time::sleep(self.perform_delay) => None
                }
            } else {
                None
            };
            self.active_execs
                .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            if let Some(early) = outcome_override {
                return early;
            }
            let idx = self
                .perform_calls
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let _ = self.secret_value;
            let outcomes = self.perform_outcome.lock().unwrap();
            outcomes
                .get(idx)
                .or_else(|| outcomes.last())
                .cloned()
                .unwrap_or(UnlockPerformOutcome::Dispatched)
        })
    }

    fn now_ms(&self) -> u64 {
        self.now_ms.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn now_instant(&self) -> Instant {
        let extra = self.clock_advance_ms.load(std::sync::atomic::Ordering::SeqCst);
        if extra == 0 {
            Instant::now()
        } else {
            self.clock_origin + Duration::from_millis(extra)
        }
    }

    fn poll_interval(&self) -> Duration {
        Duration::from_millis(5)
    }

    fn ledger_config(&self) -> UnlockLedgerConfig {
        self.ledger_cfg.clone()
    }
}

pub(super) fn temp_unlock_state_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "imcodes-unlock-test-{label}-{}",
        Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
pub(super) fn unlock_screen_validates_empty_arguments_and_parses_macos_readiness() {
    assert!(COMPUTER_USE_TOOLS.contains(&"unlock_screen"));
    assert_eq!(validate_computer_use_arguments("unlock_screen", &Map::new()), Ok(()));
    let mut bad = Map::new();
    bad.insert("password".to_string(), json!("secret"));
    assert_eq!(
        validate_computer_use_arguments("unlock_screen", &bad),
        Err("invalid_unlock_arguments".to_string())
    );

    assert_eq!(
        parse_macos_readiness_unlock_state(
            r#"{"sessionState":"active_unlocked","accessibility":false}"#
        ),
        UnlockPlatformState::Unlocked
    );
    assert_eq!(
        parse_macos_readiness_unlock_state(
            r#"{"sessionState":"locked","accessibility":true}"#
        ),
        UnlockPlatformState::Locked
    );
    assert_eq!(
        parse_macos_readiness_unlock_state(
            r#"{"sessionState":"locked","accessibility":false}"#
        ),
        UnlockPlatformState::Unavailable(
            "auto_unlock_accessibility_unavailable".to_string()
        )
    );
    assert_eq!(
        parse_macos_readiness_unlock_state(r#"{"sessionState":"inactive"}"#),
        UnlockPlatformState::Inactive
    );
}

#[tokio::test]
pub(super) async fn unlock_screen_rejects_linux_unsupported_and_non_empty_args_on_dispatch() {
    let dir = temp_unlock_state_dir("linux");
    let mut mgr_inner = ComputerUseManager::new();
    mgr_inner.state_dir = Some(dir.clone());
    let mgr = Arc::new(mgr_inner);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_unlock_bad_args",
            "tool": "unlock_screen",
            "arguments": { "secret": "abc" },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let bad_res = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(bad_res["ok"], false);
    assert_eq!(bad_res["error"], "invalid_unlock_arguments");

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_unlock_linux",
                "tool": "unlock_screen",
                "arguments": {},
                "timeoutMs": 5000
            }),
            out_tx,
            auth_rx,
        )
        .await;
        let linux_res = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(linux_res["ok"], false);
        assert_eq!(linux_res["error"], "unsupported_platform");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
pub(super) async fn unlock_screen_already_unlocked_is_idempotent_without_reading_secret() {
    let dir = temp_unlock_state_dir("already-unlocked");
    let mock = Arc::new(MockUnlockBackend::new(
        vec![UnlockPlatformState::Unlocked],
        Ok(false),
        vec![UnlockPerformOutcome::Dispatched],
    ));
    let mut mgr_inner = ComputerUseManager::new();
    mgr_inner.state_dir = Some(dir.clone());
    mgr_inner.test_unlock_backend = Some(mock.clone());
    let mgr = Arc::new(mgr_inner);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_unlock_idle",
            "tool": "unlock_screen",
            "arguments": {},
            "timeoutMs": 5000
        }),
        out_tx,
        auth_rx,
    )
    .await;
    let res = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(res["ok"], true, "{res}");
    let parsed: Value = serde_json::from_str(res["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(parsed["ok"], true);
    assert_eq!(parsed["unlocked"], false);
    assert_eq!(parsed["alreadyUnlocked"], true);
    assert_eq!(
        mock.configured_calls.load(std::sync::atomic::Ordering::SeqCst),
        0
    );
    assert_eq!(
        mock.perform_calls.load(std::sync::atomic::Ordering::SeqCst),
        0
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
pub(super) async fn unlock_screen_handles_missing_secret_old_worker_and_successful_poll_reset() {
    let dir = temp_unlock_state_dir("flows");
    // 1. Not configured
    let mock_missing = Arc::new(MockUnlockBackend::new(
        vec![UnlockPlatformState::Locked],
        Ok(false),
        vec![],
    ));
    let mut m1 = ComputerUseManager::new();
    m1.state_dir = Some(dir.clone());
    m1.test_unlock_backend = Some(mock_missing);
    let (_tx, cancel_rx) = watch::channel(0u64);
    let res1 = Arc::new(m1)
        .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
        .await;
    assert!(!res1.ok);
    assert_eq!(res1.error.as_deref(), Some("auto_unlock_not_configured"));

    // 2. Old worker unsupported does not consume lockout quota or leak secrets
    let mock_old = Arc::new(MockUnlockBackend::new(
        vec![UnlockPlatformState::Locked],
        Ok(true),
        vec![UnlockPerformOutcome::WorkerUnsupported],
    ));
    let mut m2 = ComputerUseManager::new();
    m2.state_dir = Some(dir.clone());
    m2.test_unlock_backend = Some(mock_old.clone());
    let res2 = Arc::new(m2)
        .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
        .await;
    assert!(!res2.ok);
    assert_eq!(res2.error.as_deref(), Some("unlock_worker_unsupported"));
    assert!(matches!(
        load_unlock_attempt_ledger_strict(&dir),
        LedgerLoadOutcome::Absent
    ));

    // 3. Locked -> Dispatched -> Locked -> Unlocked clears prior failures and emits unlocked=true
    save_unlock_attempt_ledger(
        &dir,
        &UnlockAttemptLedger {
            failures: 2,
            first_failure_at_ms: Some(1_700_000_000_000),
            locked_until_ms: None,
            synced_native_attempts: 0,
        },
    )
    .unwrap();
    let mock_ok = Arc::new(MockUnlockBackend::new(
        vec![
            UnlockPlatformState::Locked,
            UnlockPlatformState::Locked,
            UnlockPlatformState::Unlocked,
        ],
        Ok(true),
        vec![UnlockPerformOutcome::Dispatched],
    ));
    let mut m3 = ComputerUseManager::new();
    m3.state_dir = Some(dir.clone());
    m3.test_unlock_backend = Some(mock_ok.clone());
    let res3 = Arc::new(m3)
        .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx)
        .await;
    assert!(res3.ok, "{:?}", res3.error);
    let text = res3.content[0]["text"].as_str().unwrap();
    assert!(!text.contains(mock_ok.secret_value));
    let parsed: Value = serde_json::from_str(text).unwrap();
    assert_eq!(parsed["unlocked"], true);
    assert_eq!(parsed["alreadyUnlocked"], false);
    assert!(matches!(
        load_unlock_attempt_ledger_strict(&dir),
        LedgerLoadOutcome::Absent
    ));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
pub(super) async fn unlock_screen_enforces_persistent_3_attempt_lockout_and_serializes_concurrent_calls() {
    let dir = temp_unlock_state_dir("lockout-mutex");
    let mock = Arc::new(MockUnlockBackend::new(
        vec![UnlockPlatformState::Locked],
        Ok(true),
        vec![UnlockPerformOutcome::AttemptedFailed("unlock_worker_failed".to_string())],
    ));
    let mut mgr_inner = ComputerUseManager::new();
    mgr_inner.state_dir = Some(dir.clone());
    mgr_inner.test_unlock_backend = Some(mock.clone());
    let mgr = Arc::new(mgr_inner);
    let (_tx, cancel_rx) = watch::channel(0u64);

    for attempt in 1..=3 {
        let res = mgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
            .await;
        assert!(!res.ok);
        assert_eq!(res.error.as_deref(), Some("unlock_worker_failed"), "attempt {attempt}");
    }
    // 4th attempt is locked out and never invokes worker
    let locked_res = mgr
        .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
        .await;
    assert!(!locked_res.ok);
    assert_eq!(locked_res.error.as_deref(), Some("unlock_rate_limited"));
    assert_eq!(
        mock.perform_calls.load(std::sync::atomic::Ordering::SeqCst),
        3
    );
    // Persists across manager recreation
    let mut fresh_inner = ComputerUseManager::new();
    fresh_inner.state_dir = Some(dir.clone());
    fresh_inner.test_unlock_backend = Some(mock.clone());
    let fresh_res = Arc::new(fresh_inner)
        .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
        .await;
    assert_eq!(fresh_res.error.as_deref(), Some("unlock_rate_limited"));

    // After 15 minutes pass, lockout expires cleanly
    mock.now_ms.fetch_add(
        COMPUTER_USE_UNLOCK_SCREEN_LOCKOUT_MS + 1,
        std::sync::atomic::Ordering::SeqCst,
    );
    *mock.perform_outcome.lock().unwrap() =
        vec![UnlockPerformOutcome::AttemptedFailed("unlock_worker_failed".to_string())];
    let after_expiry = mgr
        .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
        .await;
    assert_eq!(after_expiry.error.as_deref(), Some("unlock_worker_failed"));

    // Concurrency serialization check
    clear_unlock_attempt_ledger(&dir, &mock.ledger_config());
    let mut conc_mock = MockUnlockBackend::new(
        vec![UnlockPlatformState::Locked],
        Ok(true),
        vec![UnlockPerformOutcome::AlreadyUnlocked],
    );
    conc_mock.perform_delay = Duration::from_millis(30);
    let conc_mock = Arc::new(conc_mock);
    let mut cmgr_inner = ComputerUseManager::new();
    cmgr_inner.state_dir = Some(dir.clone());
    cmgr_inner.test_unlock_backend = Some(conc_mock.clone());
    let cmgr = Arc::new(cmgr_inner);
    let (r1, r2) = tokio::join!(
        cmgr.run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone()),
        cmgr.run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx),
    );
    assert!(r1.ok && r2.ok);
    assert_eq!(
        conc_mock
            .max_concurrent_execs
            .load(std::sync::atomic::Ordering::SeqCst),
        1
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
pub(super) async fn unlock_screen_deadline_and_poll_clock_counterexamples() {
    let dir = temp_unlock_state_dir("deadline-clock");
    let (_tx, cancel_rx) = watch::channel(0u64);

    // 1. Timeout during perform_unlock before actual attempt -> NotAttempted charges 0 attempts
    let mut slow_mock = MockUnlockBackend::new(
        vec![UnlockPlatformState::Locked],
        Ok(true),
        vec![UnlockPerformOutcome::Dispatched],
    );
    slow_mock.perform_delay = Duration::from_millis(250);
    let slow_mock = Arc::new(slow_mock);
    let mut m1 = ComputerUseManager::new();
    m1.state_dir = Some(dir.clone());
    m1.test_unlock_backend = Some(slow_mock.clone());
    let res_timeout = Arc::new(m1)
        .run_unlock_screen(Instant::now() + Duration::from_millis(40), cancel_rx.clone())
        .await;
    assert!(!res_timeout.ok);
    assert_eq!(res_timeout.error.as_deref(), Some("unlock_timeout"));
    assert!(res_timeout.timed_out);
    assert!(matches!(
        load_unlock_attempt_ledger_strict(&dir),
        LedgerLoadOutcome::Absent
    ));

    // 2. Clock crosses deadline inside final probe_state -> Unlocked after deadline MUST be rejected
    let late_probe = MockUnlockBackend::new(
        vec![UnlockPlatformState::Locked, UnlockPlatformState::Unlocked],
        Ok(true),
        vec![UnlockPerformOutcome::Dispatched],
    );
    // Probe call #1 (pre-check Locked): advances +5ms; Probe call #2 (post-dispatch Unlocked): advances +200ms past 100ms deadline
    late_probe
        .probe_advance_ms
        .store(60, std::sync::atomic::Ordering::SeqCst);
    let late_probe = Arc::new(late_probe);
    let mut m2 = ComputerUseManager::new();
    m2.state_dir = Some(dir.clone());
    m2.test_unlock_backend = Some(late_probe.clone());
    let fake_deadline = late_probe.clock_origin + Duration::from_millis(100);
    let res_late = Arc::new(m2)
        .run_unlock_screen(fake_deadline, cancel_rx.clone())
        .await;
    assert!(!res_late.ok, "Unlocked observed past deadline must not succeed");
    assert_eq!(res_late.error.as_deref(), Some("unlock_verification_failed"));

    // 3. Blocking final probe_state respects deadline instead of hanging past timeout
    let mut hang_backend = MockUnlockBackend::new(
        vec![UnlockPlatformState::Unlocked],
        Ok(true),
        vec![UnlockPerformOutcome::Dispatched],
    );
    hang_backend.probe_delay = Duration::from_secs(5);
    let mut m3 = ComputerUseManager::new();
    m3.state_dir = Some(dir.clone());
    m3.test_unlock_backend = Some(Arc::new(hang_backend));
    let start = Instant::now();
    let res_hung = Arc::new(m3)
        .run_unlock_screen(start + Duration::from_millis(60), cancel_rx)
        .await;
    assert!(!res_hung.ok);
    assert_eq!(res_hung.error.as_deref(), Some("unlock_timeout"));
    assert!(start.elapsed() < Duration::from_secs(1));

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
pub(super) async fn unlock_screen_corrupt_symlink_and_ledger_fail_closed() {
    let dir = temp_unlock_state_dir("ledger-fail-closed");
    let mock = Arc::new(MockUnlockBackend::new(
        vec![UnlockPlatformState::Locked],
        Ok(true),
        vec![UnlockPerformOutcome::Dispatched],
    ));
    let mut mgr_inner = ComputerUseManager::new();
    mgr_inner.state_dir = Some(dir.clone());
    mgr_inner.test_unlock_backend = Some(mock.clone());
    let mgr = Arc::new(mgr_inner);
    let (_tx, cancel_rx) = watch::channel(0u64);

    // Corrupt JSON (with strict 0o600 permissions on unix) fails closed and never invokes worker
    let corrupt_path = unlock_attempts_file_path(&dir);
    std::fs::write(&corrupt_path, "{corrupt").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&corrupt_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    let res_corrupt = mgr
        .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
        .await;
    assert!(!res_corrupt.ok);
    assert_eq!(res_corrupt.error.as_deref(), Some("unlock_ledger_corrupt"));
    assert_eq!(
        mock.perform_calls.load(std::sync::atomic::Ordering::SeqCst),
        0
    );
    // Corrupt file was not silently deleted/reset
    assert!(corrupt_path.exists());

    #[cfg(unix)]
    {
        use std::os::unix::fs::{symlink, PermissionsExt};
        // World/group-readable permissions fail closed as unsafe
        std::fs::set_permissions(&corrupt_path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let res_mode = mgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
            .await;
        assert_eq!(res_mode.error.as_deref(), Some("unlock_ledger_unsafe"));

        let _ = std::fs::remove_file(&corrupt_path);
        let decoy = dir.join("decoy.txt");
        std::fs::write(&decoy, "x").unwrap();
        symlink(&decoy, &corrupt_path).unwrap();
        let res_sym = mgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
            .await;
        assert!(!res_sym.ok);
        assert_eq!(res_sym.error.as_deref(), Some("unlock_ledger_unsafe"));

        // Unified macOS native ledger cross-entry tests
        let _ = std::fs::remove_file(&corrupt_path);
        let native_dir = dir.join("native-aidesk");
        std::fs::create_dir_all(&native_dir).unwrap();
        std::fs::set_permissions(&native_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let my_uid = unsafe { libc::geteuid() };
        let mut u_mock = MockUnlockBackend::new(
            vec![UnlockPlatformState::Locked],
            Ok(true),
            vec![UnlockPerformOutcome::AttemptedFailed("unlock_worker_failed".to_string())],
        );
        u_mock.ledger_cfg = UnlockLedgerConfig {
            native_ledger_dir: Some(native_dir.clone()),
            native_uid: Some(my_uid),
            native_expected_owner_uid: my_uid,
        };
        let u_mock = Arc::new(u_mock);
        let mut umgr_inner = ComputerUseManager::new();
        umgr_inner.state_dir = Some(dir.clone());
        umgr_inner.test_unlock_backend = Some(u_mock.clone());
        let umgr = Arc::new(umgr_inner);

        // (a) Native ledger locked out (3 attempts) blocks MCP immediately
        save_macos_native_ledger(
            &native_dir,
            my_uid,
            my_uid,
            &NativeAutoUnlockLedgerRecord {
                attempts: 3,
                locked_out_until_ms: 1_700_000_050_000,
                last_nonce: "native-nonce".to_string(),
            },
        )
        .unwrap();
        let r_nat_locked = umgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
            .await;
        assert_eq!(r_nat_locked.error.as_deref(), Some("unlock_rate_limited"));
        assert_eq!(
            u_mock.perform_calls.load(std::sync::atomic::Ordering::SeqCst),
            0
        );

        // (b) Native 2 + MCP 1 locks out both & updates native attempts=3 preserving nonce
        save_macos_native_ledger(
            &native_dir,
            my_uid,
            my_uid,
            &NativeAutoUnlockLedgerRecord {
                attempts: 2,
                locked_out_until_ms: 0,
                last_nonce: "nonce-2".to_string(),
            },
        )
        .unwrap();
        let r_one_more = umgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
            .await;
        assert_eq!(r_one_more.error.as_deref(), Some("unlock_worker_failed"));
        match load_macos_native_ledger_strict(&native_dir, my_uid, my_uid) {
            LedgerLoadOutcome::Present(rec) => {
                assert_eq!(rec.attempts, 3);
                assert!(rec.locked_out_until_ms > 1_700_000_000_000);
                assert_eq!(rec.last_nonce, "nonce-2");
            }
            other => panic!("unexpected native ledger state: {other:?}"),
        }
        let r_locked_both = umgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
            .await;
        assert_eq!(r_locked_both.error.as_deref(), Some("unlock_rate_limited"));

        // (c) Corrupt native ledger fails closed
        std::fs::write(native_dir.join(format!("ledger-{my_uid}")), "bad").unwrap();
        let r_nat_corrupt = umgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
            .await;
        assert_eq!(
            r_nat_corrupt.error.as_deref(),
            Some("unlock_native_ledger_corrupt")
        );

        // (d) Confirmed unlock resets BOTH MCP & native ledger and persists cleanly
        clear_unlock_attempt_ledger(&dir, &u_mock.ledger_config());
        save_macos_native_ledger(
            &native_dir,
            my_uid,
            my_uid,
            &NativeAutoUnlockLedgerRecord {
                attempts: 2,
                locked_out_until_ms: 0,
                last_nonce: "nonce-ok".to_string(),
            },
        )
        .unwrap();
        save_unlock_attempt_ledger(
            &dir,
            &UnlockAttemptLedger {
                failures: 2,
                first_failure_at_ms: Some(1_700_000_000_000),
                locked_until_ms: None,
                synced_native_attempts: 2,
            },
        )
        .unwrap();
        *u_mock.perform_outcome.lock().unwrap() = vec![UnlockPerformOutcome::Dispatched];
        *u_mock.state_seq.lock().unwrap() = vec![
            UnlockPlatformState::Locked,
            UnlockPlatformState::Unlocked,
        ]
        .into_iter()
        .collect();
        let r_success = umgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx)
            .await;
        assert!(r_success.ok, "{:?}", r_success.error);
        assert!(matches!(
            load_unlock_attempt_ledger_strict(&dir),
            LedgerLoadOutcome::Absent
        ));
        match load_macos_native_ledger_strict(&native_dir, my_uid, my_uid) {
            LedgerLoadOutcome::Present(rec) => {
                assert_eq!(rec.attempts, 0);
                assert_eq!(rec.locked_out_until_ms, 0);
            }
            other => panic!("unexpected native ledger after reset: {other:?}"),
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
pub(super) async fn unlock_screen_cancel_kills_real_child_and_holds_mutex_until_reaped() {
    struct RealChildUnlockBackend {
        pid_file: PathBuf,
        active: std::sync::atomic::AtomicUsize,
        max_active: std::sync::atomic::AtomicUsize,
        calls: std::sync::atomic::AtomicUsize,
    }
    impl TestUnlockBackend for RealChildUnlockBackend {
        fn probe_state<'a>(
            &'a self,
            _deadline: Instant,
            _cancel_rx: &'a mut watch::Receiver<u64>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPlatformState> + Send + 'a>>
        {
            Box::pin(async { UnlockPlatformState::Locked })
        }
        fn is_configured<'a>(
            &'a self,
            _deadline: Instant,
            _cancel_rx: &'a mut watch::Receiver<u64>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<bool, String>> + Send + 'a>>
        {
            Box::pin(async { Ok(true) })
        }
        fn perform_unlock<'a>(
            &'a self,
            deadline: Instant,
            cancel_rx: &'a mut watch::Receiver<u64>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformOutcome> + Send + 'a>>
        {
            Box::pin(async move {
                let cur = self.active.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                self.max_active.fetch_max(cur, std::sync::atomic::Ordering::SeqCst);
                let call_idx = self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let outcome = if call_idx == 0 {
                    let script = format!(
                        "tmp=\"{pid}.tmp\"; echo $$ > \"$tmp\" && mv \"$tmp\" \"{pid}\"; exec sleep 30",
                        pid = self.pid_file.display()
                    );
                    let res = crate::remote_desktop::ipc::run_unix_one_shot_command(
                        std::ffi::OsStr::new("sh"),
                        &[std::ffi::OsString::from("-c"), std::ffi::OsString::from(script)],
                        None,
                        deadline,
                        cancel_rx,
                    )
                    .await;
                    match res {
                        Err(crate::remote_desktop::ipc::UnixOneShotError::CancelledAfterLaunch) => {
                            UnlockPerformOutcome::AttemptedFailed("authority_revoked".to_string())
                        }
                        Err(crate::remote_desktop::ipc::UnixOneShotError::TimedOutAfterLaunch) => {
                            UnlockPerformOutcome::AttemptedFailed("unlock_timeout".to_string())
                        }
                        _ => UnlockPerformOutcome::Dispatched,
                    }
                } else {
                    UnlockPerformOutcome::AlreadyUnlocked
                };
                self.active.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                outcome
            })
        }
    }

    let dir = temp_unlock_state_dir("cancel-reap");
    let pid_file = dir.join("child.pid");
    let backend = Arc::new(RealChildUnlockBackend {
        pid_file: pid_file.clone(),
        active: std::sync::atomic::AtomicUsize::new(0),
        max_active: std::sync::atomic::AtomicUsize::new(0),
        calls: std::sync::atomic::AtomicUsize::new(0),
    });
    let mut mgr_inner = ComputerUseManager::new();
    mgr_inner.state_dir = Some(dir.clone());
    mgr_inner.test_unlock_backend = Some(backend.clone());
    let mgr = Arc::new(mgr_inner);

    let (cancel_tx, cancel_rx1) = watch::channel(0u64);
    let (_ok_tx, cancel_rx2) = watch::channel(0u64);

    let m1 = Arc::clone(&mgr);
    let h1 = tokio::spawn(async move {
        m1.run_unlock_screen(Instant::now() + Duration::from_secs(10), cancel_rx1)
            .await
    });

    // Wait until child pid is atomically written and parses to a valid positive pid_t
    let child_pid = crate::remote_desktop::ipc::wait_for_valid_pid_file_for_test(
        &pid_file,
        Duration::from_secs(5),
    )
    .await;

    // Spawn 2nd caller while 1st holds mutex; it must wait until 1st cancels + reaps child
    let m2 = Arc::clone(&mgr);
    let h2 = tokio::spawn(async move {
        m2.run_unlock_screen(Instant::now() + Duration::from_secs(10), cancel_rx2)
            .await
    });

    tokio::time::sleep(Duration::from_millis(30)).await;
    let _ = cancel_tx.send(1);

    let (r1, r2) = tokio::join!(h1, h2);
    let r1 = r1.unwrap();
    let r2 = r2.unwrap();
    assert!(!r1.ok);
    assert_eq!(r1.error.as_deref(), Some("authority_revoked"));
    assert!(r2.ok, "follow-up call should succeed after mutex released: {:?}", r2.error);
    assert_eq!(backend.max_active.load(std::sync::atomic::Ordering::SeqCst), 1);

    // Verify cancelled child was actually killed & reaped
    let alive = unsafe { libc::kill(child_pid, 0) } == 0;
    assert!(!alive, "cancelled child pid {child_pid} must not survive");
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
pub(super) async fn unlock_screen_ledger_rollback_and_compensation_counterexamples() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let dir = temp_unlock_state_dir("ledger-rollback-comp");
    let native_dir = dir.join("native-aidesk");
    std::fs::create_dir_all(&native_dir).unwrap();
    std::fs::set_permissions(&native_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    let my_uid = unsafe { libc::geteuid() };
    let cfg = UnlockLedgerConfig {
        native_ledger_dir: Some(native_dir.clone()),
        native_uid: Some(my_uid),
        native_expected_owner_uid: my_uid,
    };
    let native_file = native_dir.join(format!("ledger-{my_uid}"));
    let mcp_file = unlock_attempts_file_path(&dir);

    // Case 1a: Direct persist + restore when neither native file nor MCP file existed previously.
    let snap0 = load_combined_unlock_attempt_snapshot(&dir, &cfg, 10_000).unwrap();
    assert_eq!(snap0.effective_attempts, 0);
    assert!(snap0.prev_native.is_none());
    let receipt0 = persist_recorded_unlock_attempt(&dir, &cfg, &snap0, 10_000).unwrap();
    assert!(native_file.exists(), "persist should create native ledger");
    assert!(mcp_file.exists(), "persist should create MCP ledger");
    restore_unlock_attempt_snapshot(&dir, &cfg, &receipt0).unwrap();
    assert!(!native_file.exists(), "rollback must remove newly-created native ledger");
    assert!(!mcp_file.exists(), "rollback must remove newly-created MCP ledger");
    let after1 = load_combined_unlock_attempt_snapshot(&dir, &cfg, 10_001).unwrap();
    assert_eq!(after1.effective_attempts, 0);

    // Case 1b: Full flow NotAttempted + AlreadyUnlocked with configured native ledger leaves zero residue.
    let mut mock_not_attempted = MockUnlockBackend::new(
        vec![UnlockPlatformState::Locked],
        Ok(true),
        vec![UnlockPerformOutcome::NotAttempted("worker_not_launched".to_string())],
    );
    mock_not_attempted.ledger_cfg = cfg.clone();
    let mut mgr_na = ComputerUseManager::new();
    mgr_na.state_dir = Some(dir.clone());
    mgr_na.test_unlock_backend = Some(Arc::new(mock_not_attempted));
    let (_tx1, cancel_rx1) = watch::channel(0u64);
    let res_na = Arc::new(mgr_na)
        .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx1)
        .await;
    assert!(!res_na.ok);
    assert!(!native_file.exists(), "NotAttempted must remove newly-created native ledger");
    assert!(!mcp_file.exists(), "NotAttempted must remove newly-created MCP ledger");

    let mut mock_already = MockUnlockBackend::new(
        vec![UnlockPlatformState::Locked],
        Ok(true),
        vec![UnlockPerformOutcome::AlreadyUnlocked],
    );
    mock_already.ledger_cfg = cfg.clone();
    let mut mgr_au = ComputerUseManager::new();
    mgr_au.state_dir = Some(dir.clone());
    mgr_au.test_unlock_backend = Some(Arc::new(mock_already));
    let (_tx2, cancel_rx2) = watch::channel(0u64);
    let res_au = Arc::new(mgr_au)
        .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx2)
        .await;
    assert!(res_au.ok);
    assert!(!native_file.exists(), "AlreadyUnlocked must remove newly-created native ledger");
    assert!(!mcp_file.exists(), "AlreadyUnlocked must remove newly-created MCP ledger");

    // Case 2: External concurrent native writer between persist and restore must NOT be clobbered.
    save_macos_native_ledger(
        &native_dir,
        my_uid,
        my_uid,
        &NativeAutoUnlockLedgerRecord {
            attempts: 1,
            locked_out_until_ms: 0,
            last_nonce: "n1".to_string(),
        },
    )
    .unwrap();
    let snap2 = load_combined_unlock_attempt_snapshot(&dir, &cfg, 20_000).unwrap();
    assert_eq!(snap2.effective_attempts, 1);
    let receipt2 = persist_recorded_unlock_attempt(&dir, &cfg, &snap2, 20_000).unwrap();
    assert!(receipt2.native_written);
    assert_eq!(receipt2.written_native_attempts, 2);
    save_macos_native_ledger(
        &native_dir,
        my_uid,
        my_uid,
        &NativeAutoUnlockLedgerRecord {
            attempts: 3,
            locked_out_until_ms: 0,
            last_nonce: "n-ext".to_string(),
        },
    )
    .unwrap();
    restore_unlock_attempt_snapshot(&dir, &cfg, &receipt2).unwrap();
    let kept_native = load_macos_native_ledger_strict(&native_dir, my_uid, my_uid);
    match kept_native {
        LedgerLoadOutcome::Present(rec) => {
            assert_eq!(rec.attempts, 3);
            assert_eq!(rec.last_nonce, "n-ext");
        }
        other => panic!("expected external native ledger preserved, got {other:?}"),
    }

    // Case 3: Second-store write (MCP ledger) fails after native write succeeds -> native ledger compensated.
    let _ = std::fs::remove_file(&native_file);
    let _ = std::fs::remove_file(&mcp_file);
    let decoy = dir.join("mcp-decoy.txt");
    std::fs::write(&decoy, "decoy").unwrap();
    symlink(&decoy, &mcp_file).unwrap();

    // 3a: Prior native absent -> compensation removes newly-created native file.
    let snap3a = CombinedUnlockAttemptSnapshot {
        had_mcp_file: false,
        prev_mcp: UnlockAttemptLedger::default(),
        prev_native: None,
        effective_attempts: 0,
        effective_first_failure_ms: None,
        is_locked_out: false,
    };
    let err3a = persist_recorded_unlock_attempt(&dir, &cfg, &snap3a, 30_000).unwrap_err();
    assert!(err3a.contains("unlock_ledger_unsafe"), "unexpected err3a: {err3a}");
    assert!(!native_file.exists(), "compensation must delete native file when prev_native=None");

    // 3b: Prior native had attempts=1, nonce="n1" -> compensation restores prior record.
    let prev_rec = NativeAutoUnlockLedgerRecord {
        attempts: 1,
        locked_out_until_ms: 0,
        last_nonce: "n1".to_string(),
    };
    save_macos_native_ledger(&native_dir, my_uid, my_uid, &prev_rec).unwrap();
    let snap3b = CombinedUnlockAttemptSnapshot {
        had_mcp_file: false,
        prev_mcp: UnlockAttemptLedger::default(),
        prev_native: Some(prev_rec.clone()),
        effective_attempts: 1,
        effective_first_failure_ms: None,
        is_locked_out: false,
    };
    let err3b = persist_recorded_unlock_attempt(&dir, &cfg, &snap3b, 30_001).unwrap_err();
    assert!(err3b.contains("unlock_ledger_unsafe"), "unexpected err3b: {err3b}");
    match load_macos_native_ledger_strict(&native_dir, my_uid, my_uid) {
        LedgerLoadOutcome::Present(rec) => {
            assert_eq!(rec.attempts, 1);
            assert_eq!(rec.last_nonce, "n1");
        }
        other => panic!("expected native ledger compensated to n1, got {other:?}"),
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
pub(super) async fn unlock_screen_unreaped_reaper_retains_mutex_until_finished_and_not_launched_restores_count() {
    struct ReaperHoldBackend {
        active_execs: Arc<std::sync::atomic::AtomicUsize>,
        max_active_execs: Arc<std::sync::atomic::AtomicUsize>,
        perform_calls: Arc<std::sync::atomic::AtomicUsize>,
        reaper_delay: Duration,
        first_outcome: UnlockPerformOutcome,
        probe_unlocked_after_first: bool,
    }

    impl TestUnlockBackend for ReaperHoldBackend {
        fn probe_state<'a>(
            &'a self,
            _deadline: Instant,
            _cancel_rx: &'a mut watch::Receiver<u64>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPlatformState> + Send + 'a>> {
            let calls = self.perform_calls.load(std::sync::atomic::Ordering::SeqCst);
            let unlocked = self.probe_unlocked_after_first && calls >= 1;
            Box::pin(async move {
                if unlocked {
                    UnlockPlatformState::Unlocked
                } else {
                    UnlockPlatformState::Locked
                }
            })
        }

        fn is_configured<'a>(
            &'a self,
            _deadline: Instant,
            _cancel_rx: &'a mut watch::Receiver<u64>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<bool, String>> + Send + 'a>> {
            Box::pin(async { Ok(true) })
        }

        fn perform_unlock<'a>(
            &'a self,
            _deadline: Instant,
            _cancel_rx: &'a mut watch::Receiver<u64>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformOutcome> + Send + 'a>> {
            Box::pin(async { UnlockPerformOutcome::AlreadyUnlocked })
        }

        fn perform_unlock_tracked<'a>(
            &'a self,
            _deadline: Instant,
            _cancel_rx: &'a mut watch::Receiver<u64>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformResult> + Send + 'a>> {
            let active_execs = Arc::clone(&self.active_execs);
            let max_active_execs = Arc::clone(&self.max_active_execs);
            let perform_calls = Arc::clone(&self.perform_calls);
            let reaper_delay = self.reaper_delay;
            let first_outcome = self.first_outcome.clone();
            Box::pin(async move {
                let cur = active_execs.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                max_active_execs.fetch_max(cur, std::sync::atomic::Ordering::SeqCst);
                let idx = perform_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if idx == 0 {
                    let reaper = tokio::spawn(async move {
                        tokio::time::sleep(reaper_delay).await;
                        active_execs.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                    });
                    UnlockPerformResult {
                        outcome: first_outcome,
                        reaper: Some(reaper),
                    }
                } else {
                    active_execs.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                    UnlockPerformResult {
                        outcome: UnlockPerformOutcome::AlreadyUnlocked,
                        reaper: None,
                    }
                }
            })
        }
    }

    // Case 1: AttemptedFailed with lingering reaper returns immediately while holding unlock_mutex until reaper completes.
    let dir1 = temp_unlock_state_dir("reaper-hold-mutex");
    let active1 = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let max1 = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let calls1 = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let backend1 = Arc::new(ReaperHoldBackend {
        active_execs: Arc::clone(&active1),
        max_active_execs: Arc::clone(&max1),
        perform_calls: Arc::clone(&calls1),
        reaper_delay: Duration::from_millis(180),
        first_outcome: UnlockPerformOutcome::AttemptedFailed("unlock_timeout".to_string()),
        probe_unlocked_after_first: false,
    });
    let mut mgr1_inner = ComputerUseManager::new();
    mgr1_inner.state_dir = Some(dir1.clone());
    mgr1_inner.test_unlock_backend = Some(backend1);
    let mgr1 = Arc::new(mgr1_inner);
    let (_tx1, cancel_rx1) = watch::channel(0u64);

    let t0 = Instant::now();
    let r1 = mgr1
        .run_unlock_screen(t0 + Duration::from_secs(2), cancel_rx1.clone())
        .await;
    assert!(!r1.ok);
    assert_eq!(r1.error.as_deref(), Some("unlock_timeout"));
    assert!(
        t0.elapsed() < Duration::from_millis(100),
        "caller should not block on slow reaper handoff"
    );
    assert_eq!(active1.load(std::sync::atomic::Ordering::SeqCst), 1);

    // Call 2 arrives immediately with 40ms budget while reaper holds mutex -> times out waiting on mutex without entering backend.
    let r2 = mgr1
        .run_unlock_screen(Instant::now() + Duration::from_millis(40), cancel_rx1.clone())
        .await;
    assert!(!r2.ok);
    assert_eq!(r2.error.as_deref(), Some("unlock_timeout"));
    assert_eq!(calls1.load(std::sync::atomic::Ordering::SeqCst), 1);

    // Call 3 waits past reaper completion and runs with zero overlap.
    let r3 = mgr1
        .run_unlock_screen(Instant::now() + Duration::from_millis(800), cancel_rx1)
        .await;
    assert!(r3.ok, "call 3 should succeed after reaper releases mutex: {:?}", r3.error);
    assert_eq!(calls1.load(std::sync::atomic::Ordering::SeqCst), 2);
    assert_eq!(max1.load(std::sync::atomic::Ordering::SeqCst), 1);
    let _ = std::fs::remove_dir_all(&dir1);

    // Case 2: NotAttempted with lingering reaper holds mutex AND restores attempt count (0 charges).
    let dir2 = temp_unlock_state_dir("reaper-not-launched");
    let active2 = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let max2 = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let calls2 = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let backend2 = Arc::new(ReaperHoldBackend {
        active_execs: Arc::clone(&active2),
        max_active_execs: Arc::clone(&max2),
        perform_calls: Arc::clone(&calls2),
        reaper_delay: Duration::from_millis(150),
        first_outcome: UnlockPerformOutcome::NotAttempted("unlock_timeout".to_string()),
        probe_unlocked_after_first: true,
    });
    let mut mgr2_inner = ComputerUseManager::new();
    mgr2_inner.state_dir = Some(dir2.clone());
    mgr2_inner.test_unlock_backend = Some(backend2.clone());
    let mgr2 = Arc::new(mgr2_inner);
    let (_tx2, cancel_rx2) = watch::channel(0u64);

    let na1 = mgr2
        .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx2.clone())
        .await;
    assert!(!na1.ok);
    assert_eq!(na1.error.as_deref(), Some("unlock_timeout"));
    assert_eq!(active2.load(std::sync::atomic::Ordering::SeqCst), 1);

    let na2 = mgr2
        .run_unlock_screen(Instant::now() + Duration::from_millis(35), cancel_rx2.clone())
        .await;
    assert!(!na2.ok);
    assert_eq!(na2.error.as_deref(), Some("unlock_timeout"));

    let na3 = mgr2
        .run_unlock_screen(Instant::now() + Duration::from_millis(800), cancel_rx2)
        .await;
    assert!(na3.ok, "follow-up should succeed after NotAttempted reaper finishes: {:?}", na3.error);
    assert_eq!(max2.load(std::sync::atomic::Ordering::SeqCst), 1);
    let snap = load_combined_unlock_attempt_snapshot(
        &dir2,
        &backend2.ledger_config(),
        now_unix_ms(),
    )
    .unwrap();
    assert_eq!(snap.effective_attempts, 0, "NotAttempted must not charge attempts");
    let _ = std::fs::remove_dir_all(&dir2);
}

#[tokio::test]
pub(super) async fn unlock_screen_windows_production_driver_process_lifecycle_counterexamples() {
    use crate::remote_desktop::windows_session::{
        run_windows_unlock_driver, UnlockAsyncChild, UnlockBlockingProcess, UnlockLaunchDriver,
        UnlockPreparedSession,
    };
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Mutex as StdMutex;

    #[derive(Clone, Copy)]
    enum FakeBlockingMode {
        /// First wait times out, second post-terminate wait ALSO times out, exits only after `exit_ready` flips true.
        DoubleWaitTimeoutDelayedExit,
        /// `wait_exit_timeout` errors initially after launch until `exit_ready` flips true.
        WaitErrorDelayedExit,
        /// `wait_exit_timeout` ignores initial terminate and only confirms exit after `exit_ready` flips true (for outer cancel/timeout).
        SlowCancelExit,
        /// Succeeds immediately (follow-up call).
        ImmediateAlreadyUnlocked,
    }

    struct FakeBlockingProcess {
        mode: FakeBlockingMode,
        exit_ready: Arc<AtomicBool>,
        terminated: Arc<AtomicBool>,
        active: Arc<AtomicUsize>,
        dropped_alive: Arc<AtomicBool>,
    }

    impl UnlockBlockingProcess for FakeBlockingProcess {
        fn terminate(&self) {
            self.terminated.store(true, Ordering::SeqCst);
        }

        fn wait_exit_timeout(&self, _timeout_ms: u32) -> Result<Option<i32>, String> {
            if self.exit_ready.load(Ordering::SeqCst) {
                if self.dropped_alive.swap(false, Ordering::SeqCst) {
                    self.active.fetch_sub(1, Ordering::SeqCst);
                }
                return Ok(Some(match self.mode {
                    FakeBlockingMode::ImmediateAlreadyUnlocked => 20,
                    _ => 1,
                }));
            }
            match self.mode {
                FakeBlockingMode::DoubleWaitTimeoutDelayedExit => Ok(None),
                FakeBlockingMode::WaitErrorDelayedExit => {
                    Err("wait_worker_failed:injected".to_string())
                }
                FakeBlockingMode::SlowCancelExit => {
                    std::thread::sleep(Duration::from_millis(25));
                    Ok(None)
                }
                FakeBlockingMode::ImmediateAlreadyUnlocked => Ok(Some(20)),
            }
        }
    }

    struct FakePreparedSession {
        mode: FakeBlockingMode,
        exit_ready: Arc<AtomicBool>,
        terminated: Arc<AtomicBool>,
        active: Arc<AtomicUsize>,
        max_active: Arc<AtomicUsize>,
        spawn_calls: Arc<AtomicUsize>,
    }

    impl UnlockPreparedSession for FakePreparedSession {
        fn spawn_worker(
            self: Box<Self>,
            _exe: &Path,
            _flag: &str,
        ) -> Result<Arc<dyn UnlockBlockingProcess>, String> {
            self.spawn_calls.fetch_add(1, Ordering::SeqCst);
            let cur = self.active.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_active.fetch_max(cur, Ordering::SeqCst);
            let proc_obj = Arc::new(FakeBlockingProcess {
                mode: self.mode,
                exit_ready: Arc::clone(&self.exit_ready),
                terminated: Arc::clone(&self.terminated),
                active: Arc::clone(&self.active),
                dropped_alive: Arc::new(AtomicBool::new(true)),
            });
            if matches!(self.mode, FakeBlockingMode::ImmediateAlreadyUnlocked) {
                self.exit_ready.store(true, Ordering::SeqCst);
            }
            Ok(proc_obj)
        }
    }

    struct FakeFallbackChild {
        fail_wait_until_ready: bool,
        wait_err_calls: usize,
        exit_ready: Arc<AtomicBool>,
        active: Arc<AtomicUsize>,
        alive: bool,
        exit_code: i32,
    }

    impl UnlockAsyncChild for FakeFallbackChild {
        fn start_kill(&mut self) {}

        fn wait<'a>(
            &'a mut self,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<i32, String>> + Send + 'a>> {
            Box::pin(async move {
                if self.fail_wait_until_ready && !self.exit_ready.load(Ordering::SeqCst) {
                    self.wait_err_calls += 1;
                    return Err("unlock_worker_wait_failed:injected".to_string());
                }
                if self.alive {
                    self.alive = false;
                    self.active.fetch_sub(1, Ordering::SeqCst);
                }
                Ok(self.exit_code)
            })
        }
    }

    enum FakeDriverBehavior {
        PreparedBlocking {
            modes: StdMutex<Vec<FakeBlockingMode>>,
            prepare_release: Option<Arc<AtomicBool>>,
            exit_ready: Arc<AtomicBool>,
            terminated: Arc<AtomicBool>,
        },
        FallbackAsync {
            fail_first_wait_only: bool,
            exit_ready: Arc<AtomicBool>,
        },
    }

    struct FakeDriver {
        behavior: FakeDriverBehavior,
        active: Arc<AtomicUsize>,
        max_active: Arc<AtomicUsize>,
        spawn_calls: Arc<AtomicUsize>,
        backend_calls: Arc<AtomicUsize>,
    }

    impl UnlockLaunchDriver for FakeDriver {
        fn prepare(&self) -> Result<Option<Box<dyn UnlockPreparedSession>>, String> {
            match &self.behavior {
                FakeDriverBehavior::PreparedBlocking {
                    modes,
                    prepare_release,
                    exit_ready,
                    terminated,
                } => {
                    if let Some(rel) = prepare_release {
                        while !rel.load(Ordering::SeqCst) {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                    }
                    let mut q = modes.lock().unwrap();
                    let mode = if q.is_empty() {
                        FakeBlockingMode::ImmediateAlreadyUnlocked
                    } else {
                        q.remove(0)
                    };
                    Ok(Some(Box::new(FakePreparedSession {
                        mode,
                        exit_ready: Arc::clone(exit_ready),
                        terminated: Arc::clone(terminated),
                        active: Arc::clone(&self.active),
                        max_active: Arc::clone(&self.max_active),
                        spawn_calls: Arc::clone(&self.spawn_calls),
                    })))
                }
                FakeDriverBehavior::FallbackAsync { .. } => Ok(None),
            }
        }

        fn spawn_fallback(
            &self,
            _exe: &Path,
            _flag: &str,
        ) -> Result<Box<dyn UnlockAsyncChild>, String> {
            match &self.behavior {
                FakeDriverBehavior::FallbackAsync {
                    fail_first_wait_only,
                    exit_ready,
                } => {
                    let idx = self.spawn_calls.fetch_add(1, Ordering::SeqCst);
                    let cur = self.active.fetch_add(1, Ordering::SeqCst) + 1;
                    self.max_active.fetch_max(cur, Ordering::SeqCst);
                    Ok(Box::new(FakeFallbackChild {
                        fail_wait_until_ready: *fail_first_wait_only && idx == 0,
                        wait_err_calls: 0,
                        exit_ready: Arc::clone(exit_ready),
                        active: Arc::clone(&self.active),
                        alive: true,
                        exit_code: if idx == 0 { 1 } else { 20 },
                    }))
                }
                FakeDriverBehavior::PreparedBlocking { .. } => {
                    Err("unexpected_fallback".to_string())
                }
            }
        }
    }

    struct ProductionDriverUnlockBackend {
        driver: Arc<FakeDriver>,
        reap_grace: Duration,
    }

    impl TestUnlockBackend for ProductionDriverUnlockBackend {
        fn probe_state<'a>(
            &'a self,
            _deadline: Instant,
            _cancel_rx: &'a mut watch::Receiver<u64>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPlatformState> + Send + 'a>> {
            Box::pin(async { UnlockPlatformState::Locked })
        }

        fn is_configured<'a>(
            &'a self,
            _deadline: Instant,
            _cancel_rx: &'a mut watch::Receiver<u64>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<bool, String>> + Send + 'a>> {
            Box::pin(async { Ok(true) })
        }

        fn perform_unlock<'a>(
            &'a self,
            _deadline: Instant,
            _cancel_rx: &'a mut watch::Receiver<u64>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformOutcome> + Send + 'a>> {
            Box::pin(async { UnlockPerformOutcome::AlreadyUnlocked })
        }

        fn perform_unlock_tracked<'a>(
            &'a self,
            deadline: Instant,
            cancel_rx: &'a mut watch::Receiver<u64>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformResult> + Send + 'a>> {
            let driver = Arc::clone(&self.driver);
            let reap_grace = self.reap_grace;
            driver.backend_calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move {
                let run = run_windows_unlock_driver(
                    driver,
                    Path::new("worker.exe"),
                    "--perform-auto-unlock",
                    deadline,
                    cancel_rx,
                    reap_grace,
                )
                .await;
                map_windows_perform_run_to_result(run)
            })
        }
    }

    // 1. SystemSession: second wait_exit_timeout(inline) still times out -> charges 1 attempt and holds mutex until delayed exit confirms.
    {
        let dir = temp_unlock_state_dir("win-drv-double-timeout");
        let exit_ready = Arc::new(AtomicBool::new(false));
        let terminated = Arc::new(AtomicBool::new(false));
        let driver = Arc::new(FakeDriver {
            behavior: FakeDriverBehavior::PreparedBlocking {
                modes: StdMutex::new(vec![
                    FakeBlockingMode::DoubleWaitTimeoutDelayedExit,
                    FakeBlockingMode::ImmediateAlreadyUnlocked,
                ]),
                prepare_release: None,
                exit_ready: Arc::clone(&exit_ready),
                terminated: Arc::clone(&terminated),
            },
            active: Arc::new(AtomicUsize::new(0)),
            max_active: Arc::new(AtomicUsize::new(0)),
            spawn_calls: Arc::new(AtomicUsize::new(0)),
            backend_calls: Arc::new(AtomicUsize::new(0)),
        });
        let backend = Arc::new(ProductionDriverUnlockBackend {
            driver: Arc::clone(&driver),
            reap_grace: Duration::from_millis(20),
        });
        let mut mgr_inner = ComputerUseManager::new();
        mgr_inner.state_dir = Some(dir.clone());
        mgr_inner.test_unlock_backend = Some(backend);
        let mgr = Arc::new(mgr_inner);
        let (_tx, cancel_rx) = watch::channel(0u64);

        let r1 = mgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx.clone())
            .await;
        assert!(!r1.ok);
        assert_eq!(r1.error.as_deref(), Some("unlock_timeout"));
        assert!(terminated.load(Ordering::SeqCst));
        assert_eq!(driver.active.load(Ordering::SeqCst), 1, "process still live while caller returns");

        // While process exit is unconfirmed, overlapping request fails waiting on mutex without touching backend.
        let r2 = mgr
            .run_unlock_screen(Instant::now() + Duration::from_millis(45), cancel_rx.clone())
            .await;
        assert!(!r2.ok);
        assert_eq!(r2.error.as_deref(), Some("unlock_timeout"));
        assert_eq!(driver.backend_calls.load(Ordering::SeqCst), 1);

        let snap_mid = load_combined_unlock_attempt_snapshot(
            &dir,
            &UnlockLedgerConfig {
                native_ledger_dir: None,
                native_uid: None,
                native_expected_owner_uid: 0,
            },
            now_unix_ms(),
        )
        .unwrap();
        assert_eq!(snap_mid.effective_attempts, 1, "post-launch timeout must keep charge");

        // Confirm process exit after delay -> follow-up request runs with zero overlap.
        let er = Arc::clone(&exit_ready);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            er.store(true, Ordering::SeqCst);
        });
        let r3 = mgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx)
            .await;
        assert!(r3.ok, "follow-up should succeed once reaper confirms exit: {:?}", r3.error);
        assert_eq!(driver.max_active.load(Ordering::SeqCst), 1);
        assert_eq!(driver.backend_calls.load(Ordering::SeqCst), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 2. SystemSession: wait_exit_timeout returns Err after launch -> never rolls back as NotAttempted AND holds mutex until confirmed exit.
    {
        let dir = temp_unlock_state_dir("win-drv-wait-err");
        let exit_ready = Arc::new(AtomicBool::new(false));
        let terminated = Arc::new(AtomicBool::new(false));
        let driver = Arc::new(FakeDriver {
            behavior: FakeDriverBehavior::PreparedBlocking {
                modes: StdMutex::new(vec![
                    FakeBlockingMode::WaitErrorDelayedExit,
                    FakeBlockingMode::ImmediateAlreadyUnlocked,
                ]),
                prepare_release: None,
                exit_ready: Arc::clone(&exit_ready),
                terminated: Arc::clone(&terminated),
            },
            active: Arc::new(AtomicUsize::new(0)),
            max_active: Arc::new(AtomicUsize::new(0)),
            spawn_calls: Arc::new(AtomicUsize::new(0)),
            backend_calls: Arc::new(AtomicUsize::new(0)),
        });
        let backend = Arc::new(ProductionDriverUnlockBackend {
            driver: Arc::clone(&driver),
            reap_grace: Duration::from_millis(20),
        });
        let mut mgr_inner = ComputerUseManager::new();
        mgr_inner.state_dir = Some(dir.clone());
        mgr_inner.test_unlock_backend = Some(backend);
        let mgr = Arc::new(mgr_inner);
        let (_tx, cancel_rx) = watch::channel(0u64);

        let r1 = mgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx.clone())
            .await;
        assert!(!r1.ok);
        assert_eq!(r1.error.as_deref(), Some("wait_worker_failed:injected"));
        assert_eq!(driver.active.load(Ordering::SeqCst), 1);

        let r2 = mgr
            .run_unlock_screen(Instant::now() + Duration::from_millis(45), cancel_rx.clone())
            .await;
        assert!(!r2.ok);
        assert_eq!(r2.error.as_deref(), Some("unlock_timeout"));
        assert_eq!(driver.backend_calls.load(Ordering::SeqCst), 1);

        let snap_err = load_combined_unlock_attempt_snapshot(
            &dir,
            &UnlockLedgerConfig {
                native_ledger_dir: None,
                native_uid: None,
                native_expected_owner_uid: 0,
            },
            now_unix_ms(),
        )
        .unwrap();
        assert_eq!(
            snap_err.effective_attempts, 1,
            "post-launch wait error must NOT be rolled back"
        );

        let er = Arc::clone(&exit_ready);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            er.store(true, Ordering::SeqCst);
        });
        let r3 = mgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx)
            .await;
        assert!(r3.ok, "{:?}", r3.error);
        assert_eq!(driver.max_active.load(Ordering::SeqCst), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 3. Fallback async branch: child.wait() Err after spawn -> FailedAfterLaunch (not rolled back), and holds mutex while reap is delayed.
    {
        let dir = temp_unlock_state_dir("win-drv-fallback-wait-err");
        let exit_ready = Arc::new(AtomicBool::new(false));
        let driver = Arc::new(FakeDriver {
            behavior: FakeDriverBehavior::FallbackAsync {
                fail_first_wait_only: true,
                exit_ready: Arc::clone(&exit_ready),
            },
            active: Arc::new(AtomicUsize::new(0)),
            max_active: Arc::new(AtomicUsize::new(0)),
            spawn_calls: Arc::new(AtomicUsize::new(0)),
            backend_calls: Arc::new(AtomicUsize::new(0)),
        });
        let backend = Arc::new(ProductionDriverUnlockBackend {
            driver: Arc::clone(&driver),
            reap_grace: Duration::from_millis(20),
        });
        let mut mgr_inner = ComputerUseManager::new();
        mgr_inner.state_dir = Some(dir.clone());
        mgr_inner.test_unlock_backend = Some(backend);
        let mgr = Arc::new(mgr_inner);
        let (_tx, cancel_rx) = watch::channel(0u64);

        let r1 = mgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx.clone())
            .await;
        assert!(!r1.ok);
        assert_eq!(r1.error.as_deref(), Some("unlock_worker_wait_failed:injected"));
        assert_eq!(driver.active.load(Ordering::SeqCst), 1);

        let r2 = mgr
            .run_unlock_screen(Instant::now() + Duration::from_millis(45), cancel_rx.clone())
            .await;
        assert!(!r2.ok);
        assert_eq!(r2.error.as_deref(), Some("unlock_timeout"));
        assert_eq!(driver.backend_calls.load(Ordering::SeqCst), 1);

        let snap_fb = load_combined_unlock_attempt_snapshot(
            &dir,
            &UnlockLedgerConfig {
                native_ledger_dir: None,
                native_uid: None,
                native_expected_owner_uid: 0,
            },
            now_unix_ms(),
        )
        .unwrap();
        assert_eq!(snap_fb.effective_attempts, 1, "fallback post-launch wait error must charge 1");

        let er = Arc::clone(&exit_ready);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            er.store(true, Ordering::SeqCst);
        });
        let r3 = mgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx)
            .await;
        assert!(r3.ok, "{:?}", r3.error);
        assert_eq!(driver.max_active.load(Ordering::SeqCst), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 4. Outer cancel while SystemSession worker ignores terminate past REAP_GRACE -> holds mutex until confirmed exit and charges 1 attempt.
    {
        let dir = temp_unlock_state_dir("win-drv-delayed-cancel");
        let exit_ready = Arc::new(AtomicBool::new(false));
        let terminated = Arc::new(AtomicBool::new(false));
        let driver = Arc::new(FakeDriver {
            behavior: FakeDriverBehavior::PreparedBlocking {
                modes: StdMutex::new(vec![
                    FakeBlockingMode::SlowCancelExit,
                    FakeBlockingMode::ImmediateAlreadyUnlocked,
                ]),
                prepare_release: None,
                exit_ready: Arc::clone(&exit_ready),
                terminated: Arc::clone(&terminated),
            },
            active: Arc::new(AtomicUsize::new(0)),
            max_active: Arc::new(AtomicUsize::new(0)),
            spawn_calls: Arc::new(AtomicUsize::new(0)),
            backend_calls: Arc::new(AtomicUsize::new(0)),
        });
        let backend = Arc::new(ProductionDriverUnlockBackend {
            driver: Arc::clone(&driver),
            reap_grace: Duration::from_millis(20),
        });
        let mut mgr_inner = ComputerUseManager::new();
        mgr_inner.state_dir = Some(dir.clone());
        mgr_inner.test_unlock_backend = Some(backend);
        let mgr = Arc::new(mgr_inner);
        let (cancel_tx, cancel_rx1) = watch::channel(0u64);
        let (_tx2, cancel_rx2) = watch::channel(0u64);

        let m1 = Arc::clone(&mgr);
        let h1 = tokio::spawn(async move {
            m1.run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx1)
                .await
        });
        for _ in 0..100 {
            if driver.spawn_calls.load(Ordering::SeqCst) > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let _ = cancel_tx.send(1);
        let r1 = h1.await.unwrap();
        assert!(!r1.ok);
        assert_eq!(r1.error.as_deref(), Some("authority_revoked"));
        assert_eq!(driver.active.load(Ordering::SeqCst), 1);

        let r2 = mgr
            .run_unlock_screen(Instant::now() + Duration::from_millis(45), cancel_rx2.clone())
            .await;
        assert!(!r2.ok);
        assert_eq!(r2.error.as_deref(), Some("unlock_timeout"));
        assert_eq!(driver.backend_calls.load(Ordering::SeqCst), 1);

        let er = Arc::clone(&exit_ready);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            er.store(true, Ordering::SeqCst);
        });
        let r3 = mgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx2)
            .await;
        assert!(r3.ok, "{:?}", r3.error);
        assert_eq!(driver.max_active.load(Ordering::SeqCst), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 5. Queued cancel before spawn (prepare delayed behind flag) -> NotLaunched, never spawns, rolls back attempt count to 0.
    {
        let dir = temp_unlock_state_dir("win-drv-queued-cancel");
        let prepare_release = Arc::new(AtomicBool::new(false));
        let exit_ready = Arc::new(AtomicBool::new(true));
        let terminated = Arc::new(AtomicBool::new(false));
        let driver = Arc::new(FakeDriver {
            behavior: FakeDriverBehavior::PreparedBlocking {
                modes: StdMutex::new(vec![FakeBlockingMode::ImmediateAlreadyUnlocked]),
                prepare_release: Some(Arc::clone(&prepare_release)),
                exit_ready,
                terminated,
            },
            active: Arc::new(AtomicUsize::new(0)),
            max_active: Arc::new(AtomicUsize::new(0)),
            spawn_calls: Arc::new(AtomicUsize::new(0)),
            backend_calls: Arc::new(AtomicUsize::new(0)),
        });
        let backend = Arc::new(ProductionDriverUnlockBackend {
            driver: Arc::clone(&driver),
            reap_grace: Duration::from_millis(20),
        });
        let mut mgr_inner = ComputerUseManager::new();
        mgr_inner.state_dir = Some(dir.clone());
        mgr_inner.test_unlock_backend = Some(backend);
        let mgr = Arc::new(mgr_inner);
        let (cancel_tx, cancel_rx) = watch::channel(0u64);

        let m1 = Arc::clone(&mgr);
        let h1 = tokio::spawn(async move {
            m1.run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx)
                .await
        });
        for _ in 0..100 {
            if driver.backend_calls.load(Ordering::SeqCst) > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let _ = cancel_tx.send(1);
        let r1 = h1.await.unwrap();
        assert!(!r1.ok);
        assert_eq!(r1.error.as_deref(), Some("authority_revoked"));

        // Prepare handle still unwinding -> follow-up call must still wait on unlock_mutex
        let (_tx2, cancel_rx2) = watch::channel(0u64);
        let r2 = mgr
            .run_unlock_screen(Instant::now() + Duration::from_millis(45), cancel_rx2.clone())
            .await;
        assert!(!r2.ok);
        assert_eq!(r2.error.as_deref(), Some("unlock_timeout"));

        prepare_release.store(true, Ordering::SeqCst);
        let r3 = mgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx2)
            .await;
        assert!(r3.ok, "follow-up should succeed once prepare reaper finishes: {:?}", r3.error);
        assert_eq!(driver.spawn_calls.load(Ordering::SeqCst), 1, "only r3 should spawn, never cancelled r1");
        let snap_q = load_combined_unlock_attempt_snapshot(
            &dir,
            &UnlockLedgerConfig {
                native_ledger_dir: None,
                native_uid: None,
                native_expected_owner_uid: 0,
            },
            now_unix_ms(),
        )
        .unwrap();
        assert_eq!(
            snap_q.effective_attempts, 0,
            "queued cancel before spawn must roll back attempt count"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[test]
pub(super) fn windows_process_priority_flags_prioritize_rd_worker_over_cu_compression() {
    assert_eq!(crate::remote_desktop::WINDOWS_RD_WORKER_CREATION_FLAGS, 0x0800_8000);
    assert_eq!(crate::remote_desktop::WINDOWS_CU_COMPRESS_CREATION_FLAGS, 0x0800_4000);
}

