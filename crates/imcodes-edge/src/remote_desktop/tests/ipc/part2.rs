#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use super::super::*;
#[allow(unused_imports)]
use std::fs;
#[allow(unused_imports)]
use tokio::io::AsyncWriteExt;
#[allow(unused_imports)]
use uuid::Uuid;

#[tokio::test]
async fn ordinary_user_ipc_enforces_principal_isolation_and_nonce_auth() {
    let expected_user_sid = "S-1-5-21-1000000000-2000000000-3000000000-1001";
    let other_user_sid = "S-1-5-21-1000000000-2000000000-3000000000-1002";

    // 1. Broad/invalid SIDs fail closed before any IPC listener/worker starts.
    assert!(super::super::super::windows_session::build_pipe_security_sddl("S-1-5-11").is_err());
    assert!(super::super::super::windows_session::build_pipe_security_sddl("S-1-1-0").is_err());
    let sddl = super::super::super::windows_session::build_pipe_security_sddl(expected_user_sid)
        .expect("concrete active user SID builds least-privilege SDDL");
    assert!(!sddl.contains("S-1-5-11"));

    // Helper exercising the same principal-isolation gate + RawWorkerJsonl nonce pump.
    async fn connect_fixture(
        expected_sid: &str,
        caller_sid: &str,
        hello_line: &str,
        expected_nonce: &str,
    ) -> Result<Option<u32>, String> {
        if !super::super::super::windows_session::is_authorized_pipe_principal(expected_sid, caller_sid)
        {
            return Err("pipe_access_denied_for_principal".to_string());
        }
        let (server, mut client) = tokio::io::duplex(4096);
        let (reader, writer) = tokio::io::split(server);
        let (_out_tx, out_rx) = mpsc::unbounded_channel();
        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        let closed = Arc::new(StdMutex::new(false));
        let (closed_tx, _closed_rx) = watch::channel(false);
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        tokio::spawn(pump_framed_stream(
            reader,
            writer,
            IpcMode::RawWorkerJsonl {
                expected_nonce: expected_nonce.to_string(),
            },
            None,
            None,
            REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES,
            Duration::from_secs(2),
            out_rx,
            ev_tx,
            closed,
            Arc::new(closed_tx),
            ready_tx,
        ));

        client.write_all(hello_line.as_bytes()).await.unwrap();
        client.write_all(b"\n").await.unwrap();
        let pid = ready_rx
            .await
            .map_err(|_| "handshake_dropped".to_string())??;
        if pid.is_some() {
            assert!(ev_rx.try_recv().is_err());
        }
        Ok(pid)
    }

    let nonce = "expected_secret_nonce_123456";
    let valid_hello = serde_json::json!({
        "type": super::super::REMOTE_DESKTOP_WORKER_HELLO_TYPE,
        "ipcVersion": super::super::REMOTE_DESKTOP_WORKER_IPC_VERSION,
        "pid": 4242,
        "nonce": nonce,
    })
    .to_string();

    // Expected active user with valid nonce succeeds.
    assert_eq!(
        connect_fixture(expected_user_sid, expected_user_sid, &valid_hello, nonce)
            .await
            .expect("expected ordinary user with valid nonce should connect"),
        Some(4242)
    );

    // Unrelated local user SID is denied even if knowing nonce.
    assert_eq!(
        connect_fixture(expected_user_sid, other_user_sid, &valid_hello, nonce)
            .await
            .unwrap_err(),
        "pipe_access_denied_for_principal"
    );

    // Expected user with wrong nonce fails handshake authentication.
    let wrong_hello = serde_json::json!({
        "type": super::super::REMOTE_DESKTOP_WORKER_HELLO_TYPE,
        "ipcVersion": super::super::REMOTE_DESKTOP_WORKER_IPC_VERSION,
        "pid": 4242,
        "nonce": "wrong_nonce",
    })
    .to_string();
    assert_eq!(
        connect_fixture(expected_user_sid, expected_user_sid, &wrong_hello, nonce)
            .await
            .unwrap_err(),
        "hello_nonce_mismatch"
    );

    // Expected user sending unauthenticated spoof frame before hello fails closed.
    let spoof = serde_json::json!({
        "type": super::super::REMOTE_DESKTOP_MSG_ANSWER,
        "sessionId": "s1",
        "sdp": "v=0",
    });
    assert!(connect_fixture(
        expected_user_sid,
        expected_user_sid,
        &spoof.to_string(),
        nonce
    )
    .await
    .is_err());
}

#[tokio::test]
async fn pending_worker_launch_guard_terminates_and_completes_waiter_on_select_cancel() {
    use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};

    // 1. Cancellation via tokio::select! drops the pending launch future mid-await:
    //    terminate_fn MUST fire, waiter task MUST complete cleanly, and exit_rx MUST become true.
    let terminated = Arc::new(AtomicBool::new(false));
    let (proc_kill_tx, proc_kill_rx) = tokio::sync::oneshot::channel::<()>();
    let (exit_tx, mut exit_rx) = watch::channel(false);
    let (waiter_done_tx, waiter_done_rx) = tokio::sync::oneshot::channel::<()>();

    let term_flag = Arc::clone(&terminated);
    let wait_task = tokio::spawn(async move {
        let _ = proc_kill_rx.await;
        let _ = exit_tx.send(true);
        let _ = waiter_done_tx.send(());
    });
    let guard = PendingWorkerLaunchGuard::new(
        move || {
            term_flag.store(true, AtomicOrdering::Release);
            let _ = proc_kill_tx.send(());
        },
        wait_task,
    );

    let (revoke_tx, revoke_rx) = tokio::sync::oneshot::channel::<()>();
    let launch_fut = async move {
        let _guard = guard;
        // Simulate waiting indefinitely for pipe connect or hello handshake.
        std::future::pending::<()>().await;
        #[allow(unreachable_code)]
        Ok::<(), String>(())
    };
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let _ = revoke_tx.send(());
    });

    let selected = tokio::select! {
        _ = revoke_rx => Err("session_revoked".to_string()),
        res = launch_fut => res,
    };
    assert_eq!(selected.unwrap_err(), "session_revoked");
    assert!(terminated.load(AtomicOrdering::Acquire));
    tokio::time::timeout(Duration::from_secs(1), waiter_done_rx)
        .await
        .expect("waiter task should finish instead of hanging")
        .unwrap();
    tokio::time::timeout(Duration::from_secs(1), exit_rx.changed())
        .await
        .ok();
    assert!(*exit_rx.borrow());

    // 2. Explicit error cleanup (`cancel_and_wait`) terminates and awaits waiter exit.
    let (kill2_tx, kill2_rx) = tokio::sync::oneshot::channel::<()>();
    let (exit2_tx, exit2_rx) = watch::channel(false);
    let wait2 = tokio::spawn(async move {
        let _ = kill2_rx.await;
        let _ = exit2_tx.send(true);
    });
    let guard2 = PendingWorkerLaunchGuard::new(
        move || {
            let _ = kill2_tx.send(());
        },
        wait2,
    );
    guard2.cancel_and_wait(Duration::from_secs(1)).await;
    assert!(*exit2_rx.borrow());

    // 3. Disarm after handshake success keeps worker alive until natural exit.
    let disarmed_killed = Arc::new(AtomicBool::new(false));
    let disarmed_killed_flag = Arc::clone(&disarmed_killed);
    let (exit3_tx, exit3_rx) = watch::channel(false);
    let (natural_tx, natural_rx) = tokio::sync::oneshot::channel::<()>();
    let wait3 = tokio::spawn(async move {
        let _ = natural_rx.await;
        let _ = exit3_tx.send(true);
    });
    let guard3 = PendingWorkerLaunchGuard::new(
        move || {
            disarmed_killed_flag.store(true, AtomicOrdering::Release);
        },
        wait3,
    );
    guard3.disarm();
    assert!(!disarmed_killed.load(AtomicOrdering::Acquire));
    assert!(!*exit3_rx.borrow());
    let _ = natural_tx.send(());
}

#[tokio::test]
async fn system_session_worker_stdio_captures_logs_and_skips_ordinary_lock_watchdog() {
    let dir = std::env::temp_dir().join(format!("rd_win_stdio_{}", Uuid::new_v4()));
    let log_path = super::super::super::windows_session::worker_log_path(&dir);

    // Spawn real child process draining stdout + stderr via shared bounded pipe drainer
    // (never inheriting writable log file handles into child processes).
    #[cfg(unix)]
    let mut child = tokio::process::Command::new("sh")
        .args([
            "-c",
            "echo 'worker dxgi_duplication_ok SECRET_CLIPBOARD_FREE_TEXT'; echo 'error Bearer tok_leak' 1>&2",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    #[cfg(windows)]
    let mut child = tokio::process::Command::new("cmd")
        .args([
            "/C",
            "echo worker dxgi_duplication_ok SECRET_CLIPBOARD_FREE_TEXT & echo error Bearer tok_leak 1>&2",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    let h_out = crate::remote_desktop::spawn_bounded_diag_pipe_drain(
        child.stdout.take().unwrap(),
        Some(dir.clone()),
        crate::remote_desktop::DiagPipeTarget::Worker,
        "stdout",
        json!({ "connectionGeneration": 1 }),
    );
    let h_err = crate::remote_desktop::spawn_bounded_diag_pipe_drain(
        child.stderr.take().unwrap(),
        Some(dir.clone()),
        crate::remote_desktop::DiagPipeTarget::Worker,
        "stderr",
        json!({ "connectionGeneration": 1 }),
    );
    let status = child.wait().await.unwrap();
    assert!(status.success());
    h_out.await.unwrap();
    h_err.await.unwrap();

    let contents = fs::read_to_string(&log_path).expect("log file captured bounded child stdio");
    assert!(contents.contains("worker_stdio"));
    assert!(contents.contains("dxgi_capture"));
    assert!(contents.contains("auth_or_token_redacted"));
    assert!(!contents.contains("SECRET_CLIPBOARD_FREE_TEXT"));
    assert!(!contents.contains("tok_leak"));

    // Verify unguarded `WorkerSessionHandle` (System console worker contract) stays open without lock polling.
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<Value>();
    let closed = Arc::new(StdMutex::new(false));
    let (_closed_tx, closed_rx) = watch::channel(false);
    let handle = WorkerSessionHandle::from_raw_with_close_for_test(
        cmd_tx,
        1,
        Some(777),
        closed,
        closed_rx,
        None,
    );
    handle.send(serde_json::json!({"type": "ping"})).unwrap();
    assert_eq!(cmd_rx.recv().await.unwrap()["type"], "ping");
    assert!(!handle.is_closed());

    // Strict SYSTEM + Administrators SDDL rejects ordinary user / broad SIDs.
    assert!(!super::super::super::windows_session::is_authorized_system_pipe_principal(
        "S-1-5-21-1000000000-2000000000-3000000000-1001"
    ));
    assert!(super::super::super::windows_session::is_authorized_system_pipe_principal(
        "S-1-5-18"
    ));

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn macos_parse_launchctl_aqua_asid_validates_session_and_asid() {
    let sample = "\
gui/501 = {
\ttype = login
\thandle = 100017
\tsession = Aqua
\tsecurity context = {
\t\tuid = 501
\t\tasid = 100017
\t}
\tservices = {
\t\t0\t0\tcom.example.foo
\t}
}
";
    assert_eq!(parse_launchctl_aqua_asid(sample).unwrap(), 100017);

    let background = "\
user/501 = {
\tsession = Background
\tsecurity context = {
\t\tasid = 100001
\t}
}
";
    assert_eq!(
        parse_launchctl_aqua_asid(background).unwrap_err(),
        "macos_no_active_aqua_user"
    );

    let zero_asid = "\
gui/501 = {
\tsession = Aqua
\tsecurity context = {
\t\tasid = 0
\t}
}
";
    assert_eq!(
        parse_launchctl_aqua_asid(zero_asid).unwrap_err(),
        "macos_invalid_audit_session_id:0"
    );

    let spoofed_in_services = "\
gui/501 = {
\tsession = Background
\tservices = {
\t\tsession = Aqua
\t\tasid = 12345
\t}
}
";
    assert_eq!(
        parse_launchctl_aqua_asid(spoofed_in_services).unwrap_err(),
        "macos_no_active_aqua_user"
    );
}

#[cfg(unix)]
#[test]
fn macos_is_sealed_root_component_dir_checks_lexicals_ownership_and_mode() {
    assert!(is_sealed_root_dir_entry(true, false, 0, 0o40755));
    assert!(is_sealed_root_dir_entry(true, false, 0, 0o40750));
    assert!(is_sealed_root_dir_entry(true, false, 0, 0o40700));
    assert!(!is_sealed_root_dir_entry(true, true, 0, 0o40755));
    assert!(!is_sealed_root_dir_entry(false, false, 0, 0o100755));
    assert!(!is_sealed_root_dir_entry(true, false, 501, 0o40755));
    assert!(!is_sealed_root_dir_entry(true, false, 0, 0o40775));
    assert!(!is_sealed_root_dir_entry(true, false, 0, 0o40757));

    let base = std::env::temp_dir().join(format!("rd_seal_{}", Uuid::new_v4().simple()));
    let sub = base.join("comp");
    fs::create_dir_all(&sub).unwrap();
    let sym = base.join("link");
    std::os::unix::fs::symlink(&sub, &sym).unwrap();

    assert!(!is_sealed_root_component_dir(Path::new("relative/path")));
    assert!(!is_sealed_root_component_dir(Path::new("/")));
    assert!(!is_sealed_root_component_dir(Path::new("/usr/local/")));
    assert!(!is_sealed_root_component_dir(Path::new("/usr//local")));
    assert!(!is_sealed_root_component_dir(Path::new("/usr/./local")));
    assert!(!is_sealed_root_component_dir(Path::new("/usr/../usr")));
    assert!(!is_sealed_root_component_dir(&base.join("missing")));
    assert!(!is_sealed_root_component_dir(&sym));
    // Non-root user temp directory fails uid == 0 check.
    if unsafe { libc::geteuid() } != 0 {
        assert!(!is_sealed_root_component_dir(&sub));
    }

    let _ = fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[test]
fn macos_responsible_open_args_and_command_spec_preserve_discrete_args_with_spaces() {
    let app_path = Path::new(MACOS_AIDESK_RESPONSIBLE_APP_PATH);
    let comp_dir = Path::new("/Library/Application Support/imcodes/my components");
    let exe_path = comp_dir.join("imcodes-edge");
    let sock_path = OsString::from("/private/tmp/imcodes rd/rd-1.sock");
    let envs: [(&str, &OsStr); 5] = [
        (MACOS_RD_ENV_SOCKET, sock_path.as_os_str()),
        (MACOS_RD_ENV_LAUNCH_CHALLENGE, OsStr::new("chal_123")),
        (MACOS_RD_ENV_WORKER_GENERATION, OsStr::new("7")),
        (MACOS_RD_ENV_SESSION_TYPE, OsStr::new(MACOS_RD_SESSION_TYPE_AQUA)),
        (MACOS_RD_ENV_AUDIT_SESSION_ID, OsStr::new("100017")),
    ];

    let open_args = build_macos_open_responsible_args(app_path, comp_dir, &envs);
    let expected_open: Vec<OsString> = vec![
        "-n",
        "-W",
        "-g",
        "--env",
        "IMCODES_REMOTE_DESKTOP_SOCKET=/private/tmp/imcodes rd/rd-1.sock",
        "--env",
        "IMCODES_REMOTE_DESKTOP_LAUNCH_CHALLENGE=chal_123",
        "--env",
        "IMCODES_REMOTE_DESKTOP_WORKER_GENERATION=7",
        "--env",
        "IMCODES_REMOTE_DESKTOP_SESSION_TYPE=Aqua",
        "--env",
        "IMCODES_REMOTE_DESKTOP_AUDIT_SESSION_ID=100017",
        MACOS_AIDESK_RESPONSIBLE_APP_PATH,
        "--args",
        "--aidesk-component-dir=/Library/Application Support/imcodes/my components",
        MACOS_RD_LAUNCH_AGENT_ARG,
    ]
    .into_iter()
    .map(OsString::from)
    .collect();
    assert_eq!(open_args, expected_open);

    let non_root = MacosLaunchSessionContext::NonRoot {
        uid: 501,
        audit_session_id: 100017,
    };
    let root_aqua = MacosLaunchSessionContext::RootAquaUser(MacosAquaUserSession {
        name: "alice".to_string(),
        uid: 501,
        gid: 20,
        home: "/Users/alice".to_string(),
        temp_dir: "/var/folders/xx/T/".to_string(),
        audit_session_id: 100017,
    });

    // Root without sealed component dir MUST fail closed (no unsupported direct fallback).
    assert_eq!(
        plan_macos_worker_launch(
            &exe_path,
            &root_aqua,
            None,
            Ok(app_path.to_path_buf()),
            &envs,
        )
        .unwrap_err(),
        "macos_root_requires_sealed_component_dir"
    );

    // Non-root with unsealed temp exe falls back to direct execution cleanly.
    let non_root_direct = plan_macos_worker_launch(
        &exe_path,
        &non_root,
        None,
        Err("macos_remote_desktop_responsible_app_unavailable".to_string()),
        &envs,
    )
    .unwrap();
    assert_eq!(non_root_direct.program, exe_path.as_os_str().to_os_string());
    assert_eq!(non_root_direct.args, vec![OsString::from(MACOS_RD_LAUNCH_AGENT_ARG)]);
    assert!(non_root_direct.pass_env_to_command);
    assert!(!non_root_direct.wrapper_mode);

    // Build root & non-root responsible specs using sealed `/usr/bin` (exists & root-owned on unix).
    let sealed_usr_bin = Path::new("/usr/bin");
    if is_sealed_root_component_dir(sealed_usr_bin) {
        let root_spec = plan_macos_worker_launch(
            &exe_path,
            &root_aqua,
            Some(sealed_usr_bin),
            Ok(app_path.to_path_buf()),
            &envs,
        )
        .unwrap();
        assert_eq!(root_spec.program, OsString::from("/bin/launchctl"));
        assert!(!root_spec.pass_env_to_command);
        assert!(root_spec.wrapper_mode);
        assert_eq!(
            &root_spec.args[..10],
            &[
                OsString::from("asuser"),
                OsString::from("501"),
                OsString::from("/usr/bin/sudo"),
                OsString::from("-n"),
                OsString::from("-u"),
                OsString::from("alice"),
                OsString::from("/usr/bin/env"),
                OsString::from("HOME=/Users/alice"),
                OsString::from("TMPDIR=/var/folders/xx/T/"),
                OsString::from("/usr/bin/open"),
            ]
        );
        assert!(root_spec.args.contains(&OsString::from("HOME=/Users/alice")));
        assert!(root_spec.args.contains(&OsString::from("TMPDIR=/var/folders/xx/T/")));

        // Root with untrusted/missing responsible app MUST fail closed.
        assert_eq!(
            plan_macos_worker_launch(
                &exe_path,
                &root_aqua,
                Some(sealed_usr_bin),
                Err("macos_remote_desktop_responsible_app_identity_mismatch".to_string()),
                &envs,
            )
            .unwrap_err(),
            "macos_remote_desktop_responsible_app_identity_mismatch"
        );

        // Non-root with sealed dir + tampered responsible app MUST fail closed too.
        assert_eq!(
            plan_macos_worker_launch(
                &exe_path,
                &non_root,
                Some(sealed_usr_bin),
                Err("macos_remote_desktop_responsible_app_identity_mismatch".to_string()),
                &envs,
            )
            .unwrap_err(),
            "macos_remote_desktop_responsible_app_identity_mismatch"
        );
    }
}

#[cfg(unix)]
#[tokio::test]
async fn macos_aqua_user_session_resolver_drops_privileges_and_rejects_ineligible_users() {
    struct MockRunner {
        stat_user: String,
        uid_out: Result<String, String>,
        gid_out: Result<String, String>,
        dscl_out: Result<String, String>,
        tmp_out: Result<String, String>,
        launchctl_out: Result<String, String>,
    }
    impl MacosSystemCommandRunner for MockRunner {
        fn run(
            &self,
            program: &str,
            _args: &[&str],
        ) -> BoxFuture<'static, Result<String, String>> {
            let res = match program {
                MACOS_STAT_PATH => Ok(self.stat_user.clone()),
                MACOS_ID_PATH if _args.first() == Some(&"-u") => self.uid_out.clone(),
                MACOS_ID_PATH => self.gid_out.clone(),
                MACOS_DSCL_PATH => self.dscl_out.clone(),
                MACOS_SUDO_PATH => self.tmp_out.clone(),
                MACOS_LAUNCHCTL_PATH => self.launchctl_out.clone(),
                _ => Err("unexpected_cmd".to_string()),
            };
            Box::pin(async move { res })
        }
    }

    let valid_runner = MockRunner {
        stat_user: "alice".to_string(),
        uid_out: Ok("501".to_string()),
        gid_out: Ok("20".to_string()),
        dscl_out: Ok("NFSHomeDirectory: /Users/alice".to_string()),
        tmp_out: Ok("/var/folders/aa/T/".to_string()),
        launchctl_out: Ok("gui/501 = {\n\tsession = Aqua\n\tsecurity context = {\n\t\tasid = 100017\n\t}\n}".to_string()),
    };
    let sess = resolve_macos_aqua_user_session_with(Some(501), &valid_runner)
        .await
        .unwrap();
    assert_eq!(sess.name, "alice");
    assert_eq!(sess.uid, 501);
    assert_eq!(sess.gid, 20);
    assert_eq!(sess.home, "/Users/alice");
    assert_eq!(sess.temp_dir, "/var/folders/aa/T/");
    assert_eq!(sess.audit_session_id, 100017);

    for bad_user in ["root", "loginwindow", "_mbsetupuser", "-bad", ""] {
        let bad = MockRunner {
            stat_user: bad_user.to_string(),
            uid_out: Ok("501".to_string()),
            gid_out: Ok("20".to_string()),
            dscl_out: valid_runner.dscl_out.clone(),
            tmp_out: valid_runner.tmp_out.clone(),
            launchctl_out: valid_runner.launchctl_out.clone(),
        };
        assert!(
            resolve_macos_aqua_user_session_with(Some(501), &bad)
                .await
                .is_err(),
            "must reject ineligible console user `{bad_user}`"
        );
    }

    // /dev/console st_uid mismatch fails closed
    assert!(resolve_macos_aqua_user_session_with(Some(502), &valid_runner)
        .await
        .is_err());

    // Background non-Aqua session fails closed
    let bg_runner = MockRunner {
        launchctl_out: Ok("user/501 = {\n\tsession = Background\n\tsecurity context = {\n\t\tasid = 100001\n\t}\n}".to_string()),
        stat_user: valid_runner.stat_user.clone(),
        uid_out: valid_runner.uid_out.clone(),
        gid_out: valid_runner.gid_out.clone(),
        dscl_out: valid_runner.dscl_out.clone(),
        tmp_out: valid_runner.tmp_out.clone(),
    };
    assert_eq!(
        resolve_macos_aqua_user_session_with(Some(501), &bg_runner)
            .await
            .unwrap_err(),
        "macos_no_active_aqua_user"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn macos_ui_or_probe_aqua_fallback_handles_root_console_and_rejects_inactive_sessions() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct FallbackMockRunner {
        stat_user: String,
        who_out: Result<String, String>,
        dscl_list_out: Result<String, String>,
        uid_map: std::collections::HashMap<String, String>,
        gid_map: std::collections::HashMap<String, String>,
        home_map: std::collections::HashMap<String, String>,
        tmp_map: std::collections::HashMap<String, String>,
        launchctl_map: std::collections::HashMap<String, Result<String, String>>,
        pgrep_finder_uids: std::collections::HashSet<String>,
        id_u_calls: AtomicUsize,
        launchctl_calls: AtomicUsize,
        dscl_list_calls: AtomicUsize,
        cmd_delay: Duration,
    }
    impl MacosSystemCommandRunner for FallbackMockRunner {
        fn run(
            &self,
            program: &str,
            args: &[&str],
        ) -> BoxFuture<'static, Result<String, String>> {
            let delay = self.cmd_delay;
            let res = match (program, args) {
                (MACOS_STAT_PATH, ["-f", "%Su", "/dev/console"]) => Ok(self.stat_user.clone()),
                (MACOS_WHO_PATH, []) => self.who_out.clone(),
                (MACOS_DSCL_PATH, [".", "-list", "/Users", "UniqueID"]) => {
                    self.dscl_list_calls.fetch_add(1, Ordering::AcqRel);
                    self.dscl_list_out.clone()
                }
                (MACOS_ID_PATH, ["-u", user]) => {
                    self.id_u_calls.fetch_add(1, Ordering::AcqRel);
                    self.uid_map
                        .get(*user)
                        .cloned()
                        .ok_or_else(|| "no_such_user".to_string())
                }
                (MACOS_ID_PATH, ["-g", user]) => self
                    .gid_map
                    .get(*user)
                    .cloned()
                    .ok_or_else(|| "no_such_gid".to_string()),
                (MACOS_DSCL_PATH, [".", "-read", rec, "NFSHomeDirectory"]) => {
                    let name = rec.strip_prefix("/Users/").unwrap_or("");
                    self.home_map
                        .get(name)
                        .map(|h| format!("NFSHomeDirectory: {h}"))
                        .ok_or_else(|| "no_home".to_string())
                }
                (MACOS_SUDO_PATH, ["-n", "-u", user, MACOS_GETCONF_PATH, "DARWIN_USER_TEMP_DIR"]) => {
                    self.tmp_map
                        .get(*user)
                        .cloned()
                        .ok_or_else(|| "no_tmp".to_string())
                }
                (MACOS_LAUNCHCTL_PATH, ["print", domain]) => {
                    self.launchctl_calls.fetch_add(1, Ordering::AcqRel);
                    self.launchctl_map
                        .get(*domain)
                        .cloned()
                        .unwrap_or_else(|| Err("no_domain".to_string()))
                }
                (MACOS_PGREP_PATH, ["-u", uid, "-x", "Finder"]) => {
                    if self.pgrep_finder_uids.contains(*uid) {
                        Ok("1234\n".to_string())
                    } else {
                        Err("no_finder".to_string())
                    }
                }
                _ => Err(format!("unexpected_cmd:{program}")),
            };
            Box::pin(async move {
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                res
            })
        }
    }

    let aqua_out = |asid: u32| {
        Ok(format!(
            "gui/x = {{\n\tsession = Aqua\n\tsecurity context = {{\n\t\tasid = {asid}\n\t}}\n}}"
        ))
    };

    let mut base_runner = FallbackMockRunner {
        stat_user: "root".to_string(),
        who_out: Ok("admin    console  Dec 18 10:00\n".to_string()),
        dscl_list_out: Ok("root 0\n_mbsetupuser 248\nadmin 501\n".to_string()),
        uid_map: [("admin".to_string(), "501".to_string()), ("root".to_string(), "0".to_string())].into(),
        gid_map: [("admin".to_string(), "20".to_string())].into(),
        home_map: [("admin".to_string(), "/Users/admin".to_string())].into(),
        tmp_map: [("admin".to_string(), "/var/folders/ad/T/".to_string())].into(),
        launchctl_map: [("gui/501".to_string(), aqua_out(100019))].into(),
        pgrep_finder_uids: Default::default(),
        id_u_calls: AtomicUsize::new(0),
        launchctl_calls: AtomicUsize::new(0),
        dscl_list_calls: AtomicUsize::new(0),
        cmd_delay: Duration::ZERO,
    };

    // Strict resolver still rejects /dev/console owned by root (0) or missing (None).
    assert_eq!(
        resolve_macos_aqua_user_session_with(Some(0), &base_runner)
            .await
            .unwrap_err(),
        "macos_no_active_aqua_user"
    );
    assert_eq!(
        resolve_macos_aqua_user_session_with(None, &base_runner)
            .await
            .unwrap_err(),
        "macos_no_active_aqua_user"
    );

    // Fallback resolves active Aqua user `admin` (uid=501) when /dev/console is root (0) or None.
    for console_uid in [Some(0), None] {
        let resolved = resolve_macos_aqua_user_session_for_ui_or_probe_with(console_uid, &base_runner)
            .await
            .expect("should resolve active Aqua user when /dev/console is root or unavailable");
        assert_eq!(resolved.name, "admin");
        assert_eq!(resolved.uid, 501);
        assert_eq!(resolved.gid, 20);
        assert_eq!(resolved.home, "/Users/admin");
        assert_eq!(resolved.temp_dir, "/var/folders/ad/T/");
        assert_eq!(resolved.audit_session_id, 100019);
    }

    // Valid `who` `console` user + 70 unresolvable tty entries: returns immediately without scanning tty or dscl!
    let mut noisy_who = String::from("admin console Dec 18 10:00\n");
    for i in 0..70 {
        noisy_who.push_str(&format!("baduser_{i} ttys{i:03} Dec 18 10:01\n"));
    }
    base_runner.who_out = Ok(noisy_who.clone());
    base_runner.id_u_calls.store(0, Ordering::Release);
    base_runner.dscl_list_calls.store(0, Ordering::Release);
    base_runner.launchctl_calls.store(0, Ordering::Release);
    let fast_console = resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
        .await
        .expect("unique valid console user should short-circuit before scanning 70 tty users");
    assert_eq!(fast_console.uid, 501);
    assert_eq!(base_runner.id_u_calls.load(Ordering::Acquire), 1);
    assert_eq!(base_runner.dscl_list_calls.load(Ordering::Acquire), 0);
    assert_eq!(base_runner.launchctl_calls.load(Ordering::Acquire), 1);

    // No `console` user + 70 unresolvable tty entries: failed id -u queries are strictly capped (never 70+).
    let mut tty_only_who = String::new();
    for i in 0..70 {
        tty_only_who.push_str(&format!("baduser_{i} ttys{i:03} Dec 18 10:01\n"));
    }
    base_runner.who_out = Ok(tty_only_who);
    base_runner.dscl_list_out = Ok(String::new());
    base_runner.id_u_calls.store(0, Ordering::Release);
    assert_eq!(
        resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
            .await
            .unwrap_err(),
        "macos_no_active_aqua_user"
    );
    assert!(base_runner.id_u_calls.load(Ordering::Acquire) <= 16);

    // Virtual display / Screen Sharing case: `who` is empty, `dscl` discovers uid >= 500 with active Aqua gui/501.
    base_runner.dscl_list_out = Ok("root 0\n_mbsetupuser 248\nadmin 501\n".to_string());
    base_runner.who_out = Ok(String::new());
    let resolved_dscl = resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
        .await
        .expect("should discover active Aqua user via dscl when who has no entries");
    assert_eq!(resolved_dscl.name, "admin");
    assert_eq!(resolved_dscl.uid, 501);

    // Multi-Aqua attribution & fail-closed checks:
    base_runner.dscl_list_out = Ok("admin 501\nbob 502\n".to_string());
    base_runner.uid_map.insert("bob".to_string(), "502".to_string());
    base_runner.gid_map.insert("bob".to_string(), "20".to_string());
    base_runner.home_map.insert("bob".to_string(), "/Users/bob".to_string());
    base_runner.tmp_map.insert("bob".to_string(), "/var/folders/bb/T/".to_string());
    base_runner.launchctl_map.insert("gui/502".to_string(), aqua_out(100022));

    // 1) Neither has Finder -> fails closed, regardless of who ttys* order!
    base_runner.pgrep_finder_uids.clear();
    for tty_order in [
        "",
        "bob ttys001\nadmin ttys002\n",
        "admin ttys002\nbob ttys001\n",
    ] {
        base_runner.who_out = Ok(tty_order.to_string());
        assert_eq!(
            resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                .await
                .unwrap_err(),
            "macos_no_active_aqua_user",
            "dual Aqua with no Finder must fail closed regardless of tty order `{tty_order}`"
        );
    }

    // 2) Dual Finder -> fails closed, regardless of who ttys* order!
    base_runner.pgrep_finder_uids.insert("501".to_string());
    base_runner.pgrep_finder_uids.insert("502".to_string());
    for tty_order in [
        "",
        "bob ttys001\nadmin ttys002\n",
        "admin ttys002\nbob ttys001\n",
    ] {
        base_runner.who_out = Ok(tty_order.to_string());
        assert_eq!(
            resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                .await
                .unwrap_err(),
            "macos_no_active_aqua_user",
            "dual Finder must fail closed regardless of tty order `{tty_order}`"
        );
    }

    // 3) Unique Finder (only 502 has Finder) -> resolves bob regardless of ttys* order!
    base_runner.pgrep_finder_uids.clear();
    base_runner.pgrep_finder_uids.insert("502".to_string());
    for tty_order in [
        "",
        "admin ttys001\nbob ttys002\n",
        "bob ttys002\nadmin ttys001\n",
    ] {
        base_runner.who_out = Ok(tty_order.to_string());
        let resolved_finder =
            resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                .await
                .unwrap();
        assert_eq!(resolved_finder.name, "bob");
        assert_eq!(resolved_finder.uid, 502);
    }

    // 4) Multiple active `console` entries -> fails closed!
    base_runner.who_out = Ok("admin console\nbob console\n".to_string());
    assert_eq!(
        resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
            .await
            .unwrap_err(),
        "macos_no_active_aqua_user"
    );

    // 5) Unique active `console` user wins cleanly even if another dscl user is active Aqua!
    base_runner.who_out = Ok("admin console\nbob ttys001\n".to_string());
    let resolved_unique_console =
        resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
            .await
            .unwrap();
    assert_eq!(resolved_unique_console.name, "admin");
    assert_eq!(resolved_unique_console.uid, 501);

    // 5b) Truncation fail-closed counterexamples (exact cap vs cap + 1, swapped order):
    // Case A: dscl list exact cap (16) vs cap+1 (17) when 501 and 517 both have Aqua + Finder.
    base_runner.who_out = Ok(String::new());
    base_runner.uid_map.insert("user517".to_string(), "517".to_string());
    base_runner.gid_map.insert("user517".to_string(), "20".to_string());
    base_runner.home_map.insert("user517".to_string(), "/Users/user517".to_string());
    base_runner.tmp_map.insert("user517".to_string(), "/var/folders/517/T/".to_string());
    base_runner.launchctl_map.insert("gui/517".to_string(), aqua_out(100517));
    base_runner.pgrep_finder_uids.clear();
    base_runner.pgrep_finder_uids.insert("501".to_string());
    base_runner.pgrep_finder_uids.insert("517".to_string());

    // Exact cap (501 + 14 inactive = 15, plus 517 = 16): fails closed due to dual Aqua+Finder.
    let mut dscl_16_dual = String::from("admin 501\n");
    for i in 0..14 {
        dscl_16_dual.push_str(&format!("idle_{i} {}\n", 600 + i));
    }
    dscl_16_dual.push_str("user517 517\n");
    base_runner.dscl_list_out = Ok(dscl_16_dual);
    assert_eq!(
        resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
            .await
            .unwrap_err(),
        "macos_no_active_aqua_user"
    );

    // Exact cap with single active 501 + 15 inactive = 16 -> uniquely resolves 501.
    let mut dscl_16_single = String::from("admin 501\n");
    for i in 0..15 {
        dscl_16_single.push_str(&format!("idle_{i} {}\n", 600 + i));
    }
    base_runner.dscl_list_out = Ok(dscl_16_single);
    base_runner.pgrep_finder_uids.clear();
    base_runner.pgrep_finder_uids.insert("501".to_string());
    let ok_16 = resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
        .await
        .expect("16 total dscl candidates (exact cap) with 1 active user should resolve");
    assert_eq!(ok_16.uid, 501);

    // Cap + 1 (17 total: 501 active + 15 inactive 502..516 + 517 active at slot 17): MUST fail closed!
    let mut dscl_17_truncated = String::from("admin 501\n");
    for i in 0..15 {
        dscl_17_truncated.push_str(&format!("mid_{i} {}\n", 502 + i));
    }
    dscl_17_truncated.push_str("user517 517\n");
    base_runner.dscl_list_out = Ok(dscl_17_truncated);
    base_runner.pgrep_finder_uids.insert("517".to_string());
    assert_eq!(
        resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
            .await
            .unwrap_err(),
        "macos_no_active_aqua_user"
    );

    // Case B: dscl unavailable + unresolvable tty entries + admin/user517 at exact cap (14+2=16) vs cap+1 (15+2=17).
    base_runner.dscl_list_out = Err("dscl_unavailable".to_string());
    for (a, b) in [("admin", "user517"), ("user517", "admin")] {
        // 14 bad + 2 active = 16 (exact cap): both probed, dual Aqua+Finder fails closed cleanly.
        let mut who_16 = String::new();
        for i in 0..14 {
            who_16.push_str(&format!("badtty_{i} ttys{i:03}\n"));
        }
        who_16.push_str(&format!("{a} ttys100\n{b} ttys101\n"));
        base_runner.who_out = Ok(who_16);
        assert_eq!(
            resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                .await
                .unwrap_err(),
            "macos_no_active_aqua_user"
        );

        // 15 bad + 2 active = 17 (cap + 1): truncated -> fails closed cleanly regardless of tail order.
        let mut who_17 = String::new();
        for i in 0..15 {
            who_17.push_str(&format!("badtty_{i} ttys{i:03}\n"));
        }
        who_17.push_str(&format!("{a} ttys100\n{b} ttys101\n"));
        base_runner.who_out = Ok(who_17);
        assert_eq!(
            resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                .await
                .unwrap_err(),
            "macos_no_active_aqua_user"
        );
    }

    // Case C: `who` `console` entries exact cap (8) vs cap+1 (9), including swapped tail order.
    base_runner.dscl_list_out = Ok(String::new());
    // 7 bad console + 1 valid admin = 8 (exact cap): resolves admin.
    let mut con_8_single = String::new();
    for i in 0..7 {
        con_8_single.push_str(&format!("badcon_{i} console\n"));
    }
    con_8_single.push_str("admin console\n");
    base_runner.who_out = Ok(con_8_single);
    assert_eq!(
        resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
            .await
            .unwrap()
            .uid,
        501
    );

    // 7 bad console + admin + user517 = 9 (cap + 1): fails closed in both orders!
    for (a, b) in [("admin", "user517"), ("user517", "admin")] {
        let mut con_9 = String::new();
        for i in 0..7 {
            con_9.push_str(&format!("badcon_{i} console\n"));
        }
        con_9.push_str(&format!("{a} console\n{b} console\n"));
        base_runner.who_out = Ok(con_9);
        assert_eq!(
            resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                .await
                .unwrap_err(),
            "macos_no_active_aqua_user"
        );
    }

    // 6) Total wall-clock budget caps slow fallback resolution cleanly without hanging.
    base_runner.who_out = Ok(String::new());
    base_runner.cmd_delay = Duration::from_millis(25);
    assert_eq!(
        resolve_macos_aqua_user_session_for_ui_or_probe_with_budget(
            Some(0),
            &base_runner,
            Duration::from_millis(15),
        )
        .await
        .unwrap_err(),
        "macos_no_active_aqua_user"
    );
    base_runner.cmd_delay = Duration::ZERO;

    // Explicit non-root /dev/console mismatch MUST still fail closed (do not fall back!).
    base_runner.stat_user = "admin".to_string();
    assert_eq!(
        resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(502), &base_runner)
            .await
            .unwrap_err(),
        "macos_no_active_aqua_user"
    );
    base_runner.stat_user = "root".to_string();

    // Negative cases: only root / loginwindow / uid < 500 -> rejected.
    base_runner.who_out = Ok("root console\nloginwindow ttys000\n_mbsetupuser console\n".to_string());
    base_runner.dscl_list_out = Ok("root 0\nloginwindow 99\n_windowserver 88\n_mbsetupuser 248\nservice 499\n".to_string());
    assert_eq!(
        resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
            .await
            .unwrap_err(),
        "macos_no_active_aqua_user"
    );

    // Negative cases: eligible user >= 500 exists, but only Background / LoginWindow / missing gui/<uid> -> rejected.
    base_runner.dscl_list_out = Ok("admin 501\n".to_string());
    for bad_launchctl in [
        Ok("gui/501 = {\n\tsession = Background\n\tsecurity context = {\n\t\tasid = 100019\n\t}\n}".to_string()),
        Ok("gui/501 = {\n\tsession = LoginWindow\n\tsecurity context = {\n\t\tasid = 100019\n\t}\n}".to_string()),
        Ok("gui/501 = {\n\tsession = Aqua\n\tsecurity context = {\n\t\tasid = 0\n\t}\n}".to_string()),
        Err("no_gui_domain".to_string()),
    ] {
        base_runner.launchctl_map.insert("gui/501".to_string(), bad_launchctl);
        assert_eq!(
            resolve_macos_aqua_user_session_for_ui_or_probe_with(Some(0), &base_runner)
                .await
                .unwrap_err(),
            "macos_no_active_aqua_user"
        );
    }
}

#[cfg(unix)]
#[test]
fn macos_responsible_app_identity_verification_enforces_bundle_and_codesign() {
    struct MockVerifier(Result<(), String>);
    impl MacosResponsibleAppVerifier for MockVerifier {
        fn verify_app(
            &self,
            _canonical_app_path: &Path,
            expected_bundle_id: &str,
            expected_team_id: &str,
            expected_designated_requirement: &str,
        ) -> Result<(), String> {
            assert_eq!(expected_bundle_id, MACOS_AIDESK_BUNDLE_ID);
            assert_eq!(
                expected_team_id,
                crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID
            );
            assert!(expected_designated_requirement.contains("identifier \"to.aidesk.app\""));
            assert!(expected_designated_requirement.contains("subject.OU] = M675E26Q67"));
            self.0.clone()
        }
    }

    let base = std::env::temp_dir().join(format!("rd_appver_{}", Uuid::new_v4().simple()));
    let app = base.join("aiDesk.to by IM.codes.app");
    let missing = verify_macos_responsible_app_identity_with(&app, &MockVerifier(Ok(())));
    assert_eq!(
        missing.unwrap_err(),
        "macos_remote_desktop_responsible_app_unavailable"
    );

    let real_app = base.join("real.app");
    let macos_dir = real_app.join("Contents").join("MacOS");
    fs::create_dir_all(&macos_dir).unwrap();
    let sym_app = base.join("sym.app");
    std::os::unix::fs::symlink(&real_app, &sym_app).unwrap();
    assert_eq!(
        verify_macos_responsible_app_identity_with(&sym_app, &MockVerifier(Ok(())))
            .unwrap_err(),
        "macos_remote_desktop_responsible_app_untrusted"
    );

    // Missing Contents/MacOS/aidesk-agent
    assert_eq!(
        verify_macos_responsible_app_identity_with(&real_app, &MockVerifier(Ok(())))
            .unwrap_err(),
        "macos_remote_desktop_responsible_app_unavailable"
    );

    // Symlinked Contents/MacOS/aidesk-agent refused
    let dummy_bin = base.join("other_bin");
    fs::write(&dummy_bin, b"#!/bin/sh\n").unwrap();
    let agent_exec = macos_dir.join(MACOS_AIDESK_EXECUTABLE);
    std::os::unix::fs::symlink(&dummy_bin, &agent_exec).unwrap();
    assert_eq!(
        verify_macos_responsible_app_identity_with(&real_app, &MockVerifier(Ok(())))
            .unwrap_err(),
        "macos_remote_desktop_responsible_app_untrusted"
    );
    fs::remove_file(&agent_exec).unwrap();

    // Regular Contents/MacOS/aidesk-agent + failing codesign rejected
    fs::write(&agent_exec, b"#!/bin/sh\n").unwrap();
    assert_eq!(
        verify_macos_responsible_app_identity_with(
            &real_app,
            &MockVerifier(Err(
                "macos_remote_desktop_responsible_app_identity_mismatch".to_string()
            ))
        )
        .unwrap_err(),
        "macos_remote_desktop_responsible_app_identity_mismatch"
    );

    // Valid bundle + passing verifier returns canonicalized path
    let ok = verify_macos_responsible_app_identity_with(&real_app, &MockVerifier(Ok(()))).unwrap();
    assert_eq!(ok, fs::canonicalize(&real_app).unwrap());

    let _ = fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[tokio::test]
async fn exclusive_root_uds_dir_refuses_preexisting_or_symlink_cleans_on_partial_failure_and_ignores_swapped_dir() {
    let _base_guard = ShortUdsTestDir::new(16);
    let base = _base_guard.path().to_path_buf();
    let my_uid = unsafe { libc::geteuid() };

    // 1. Pre-existing directory must be refused cleanly without mutating it.
    let pre_dir = base.join("pre");
    fs::create_dir(&pre_dir).unwrap();
    assert!(create_exclusive_uds_listener(&pre_dir, "s.sock", Some(my_uid)).is_err());
    assert!(pre_dir.exists());

    // 2. Pre-existing symlink must be refused.
    let sym_dir = base.join("sym");
    std::os::unix::fs::symlink(&pre_dir, &sym_dir).unwrap();
    assert!(create_exclusive_uds_listener(&sym_dir, "s.sock", Some(my_uid)).is_err());

    // 3. Partial failure AFTER mkdir and socket bind (e.g., lchown EPERM as non-root) cleans up both socket and created dir.
    if my_uid != 0 {
        let partial_dir = base.join("part");
        assert!(
            create_exclusive_uds_listener(&partial_dir, "s.sock", Some(my_uid.saturating_add(1)))
                .is_err()
        );
        assert!(
            !partial_dir.exists(),
            "partial failure after mkdir + bind must clean up created socket and directory"
        );
    }

    // 4. Successful exclusive creation -> drop removes socket & dir; if swapped with symlink, cleanup refuses to touch victim.
    let victim = base.join("vic");
    fs::create_dir(&victim).unwrap();
    let victim_file = victim.join("keep.txt");
    fs::write(&victim_file, b"preserve").unwrap();

    let target_dir = base.join("ok");
    let (guard, sock_path, listener) =
        create_exclusive_uds_listener(&target_dir, "r.sock", Some(my_uid)).unwrap();
    assert!(sock_path.exists());
    drop(listener);
    drop(guard);
    assert!(!sock_path.exists());
    assert!(!target_dir.exists());

    // Swapped-dir protection: create exclusive dir, then simulate swap to symlink pointing to victim before Drop runs.
    let swapped_dir = base.join("swp");
    let (guard2, sock2, listener2) =
        create_exclusive_uds_listener(&swapped_dir, "r.sock", Some(my_uid)).unwrap();
    drop(listener2);
    fs::remove_file(&sock2).unwrap();
    fs::remove_dir(&swapped_dir).unwrap();
    std::os::unix::fs::symlink(&victim, &swapped_dir).unwrap();
    drop(guard2);
    assert!(
        victim_file.exists(),
        "guard must never unlink inside a swapped symlink target"
    );

    let _ = fs::remove_dir_all(&base);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn macos_wrapper_exit_never_marks_live_worker_exited_and_tracks_real_peer_pid() {
    let base = std::env::temp_dir().join(format!("rd_wrap_{}", Uuid::new_v4().simple()));
    fs::create_dir_all(&base).unwrap();
    use std::os::unix::fs::PermissionsExt;

    let worker_py = base.join("detached_worker.py");
    let worker_pid_file = base.join("real_worker.pid");
    fs::write(
        &worker_py,
        format!(
            r#"import json, os, signal, socket, sys, time
with open({pid_file:?}, "w") as f:
    f.write(str(os.getpid()))
sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
sock.connect(os.environ["IMCODES_REMOTE_DESKTOP_SOCKET"])
hello = {{
    "type": "remote_desktop.macos_ipc.hello",
    "ipcVersion": 1,
    "workerGeneration": int(os.environ["IMCODES_REMOTE_DESKTOP_WORKER_GENERATION"]),
    "challenge": os.environ["IMCODES_REMOTE_DESKTOP_LAUNCH_CHALLENGE"],
}}
sock.sendall((json.dumps(hello) + "\n").encode())
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
while True:
    time.sleep(0.2)
"#,
            pid_file = worker_pid_file.to_string_lossy().into_owned(),
        ),
    )
    .unwrap();

    let wrapper_sh = base.join("wrapper.sh");
    let wrapper_pid_file = base.join("wrapper.pid");
    fs::write(
        &wrapper_sh,
        format!(
            r#"#!/bin/sh
echo "$$" > {wpid:?}
python3 -c 'import subprocess, sys; subprocess.Popen([sys.executable, sys.argv[1]], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)' {py:?}
exit 0
"#,
            wpid = wrapper_pid_file.to_string_lossy().into_owned(),
            py = worker_py.to_string_lossy().into_owned(),
        ),
    )
    .unwrap();
    fs::set_permissions(&wrapper_sh, fs::Permissions::from_mode(0o755)).unwrap();

    let wrapper_for_verifier = wrapper_sh.clone();
    let wrapper_for_hook = wrapper_sh.clone();
    let launcher = PlatformWorkerLauncher::with_macos_launch_plan_hook_for_test(
        base.clone(),
        Arc::new(move || Ok(wrapper_for_verifier.clone())),
        Arc::new(Vec::new),
        Arc::new(move |_exe, _envs| {
            Ok(MacosWorkerLaunchSpec {
                program: wrapper_for_hook.as_os_str().to_os_string(),
                args: Vec::new(),
                pass_env_to_command: true,
                wrapper_mode: true,
            })
        }),
    );

    let (ev_tx, _ev_rx) = mpsc::unbounded_channel();
    let (mut handle, _nonce) = launcher.start_worker(1, ev_tx).await.unwrap();
    let wrapper_pid: u32 = fs::read_to_string(&wrapper_pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let real_pid: u32 = fs::read_to_string(&worker_pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_ne!(wrapper_pid, real_pid);
    assert_eq!(
        handle.worker_pid,
        Some(real_pid),
        "must track UDS LOCAL_PEERPID of actual worker, never wrapper PID"
    );

    // Wrapper already exited 0, yet real worker is still alive -> wait_fully_closed MUST remain false.
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert!(
        !handle.wait_fully_closed(Duration::from_millis(80)).await,
        "wrapper exit must never fake worker exit while real UDS peer PID stays alive"
    );

    // Terminating real worker PID confirms exit & cleans socket.
    handle.close_outbound();
    unsafe {
        libc::kill(real_pid as libc::pid_t, libc::SIGTERM);
    }
    assert!(
        handle.wait_fully_closed(Duration::from_secs(2)).await,
        "killing real worker PID must converge exit watcher"
    );

    let _ = fs::remove_dir_all(&base);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn macos_start_worker_cancellation_cleans_socket_dir_and_direct_child() {
    let base = std::env::temp_dir().join(format!("rd_cancel_{}", Uuid::new_v4().simple()));
    fs::create_dir_all(&base).unwrap();
    use std::os::unix::fs::PermissionsExt;

    // Long state_dir forces exclusive temp runtime dir creation.
    let long_state = base.join("very_long_state_dir_segment_to_trigger_exclusive_temp_runtime_dir_cleanup_test");
    fs::create_dir_all(&long_state).unwrap();

    let captured_sock_file = base.join("sock_path.txt");
    let worker_pid_file = base.join("peer.pid");
    let slow_worker = base.join("slow_hello.py");
    fs::write(
        &slow_worker,
        format!(
            r#"#!/usr/bin/env python3
import os, socket, time
sock_file = {sock_file:?}
sock_tmp = sock_file + ".tmp"
with open(sock_tmp, "w") as f:
    f.write(os.environ["IMCODES_REMOTE_DESKTOP_SOCKET"])
os.replace(sock_tmp, sock_file)
sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
sock.connect(os.environ["IMCODES_REMOTE_DESKTOP_SOCKET"])
pid_file = {pid_file:?}
pid_tmp = pid_file + ".tmp"
with open(pid_tmp, "w") as f:
    f.write(str(os.getpid()))
os.replace(pid_tmp, pid_file)
# Hold connected WITHOUT sending HELLO so accept_uds_worker blocks until cancelled.
time.sleep(30)
"#,
            sock_file = captured_sock_file.to_string_lossy().into_owned(),
            pid_file = worker_pid_file.to_string_lossy().into_owned(),
        ),
    )
    .unwrap();
    fs::set_permissions(&slow_worker, fs::Permissions::from_mode(0o755)).unwrap();

    let worker_for_verifier = slow_worker.clone();
    let launcher = if unsafe { libc::geteuid() } == 0 {
        PlatformWorkerLauncher::with_macos_local_test_session_for_test(
            long_state,
            Arc::new(move || Ok(worker_for_verifier.clone())),
            Arc::new(Vec::new),
        )
    } else {
        PlatformWorkerLauncher::new(
            long_state,
            Arc::new(move || Ok(worker_for_verifier.clone())),
            Arc::new(Vec::new),
        )
    };
    let (ev_tx, _ev_rx) = mpsc::unbounded_channel();

    let cancel_sock_check = captured_sock_file.clone();
    let cancel_pid_check = worker_pid_file.clone();
    let wait_ready = async move {
        let pid = wait_for_valid_pid_file_for_test(&cancel_pid_check, Duration::from_secs(5)).await;
        let sock_deadline = std::time::Instant::now() + Duration::from_secs(5);
        let sock_path = loop {
            if let Ok(raw) = fs::read_to_string(&cancel_sock_check) {
                let trimmed = raw.trim();
                if !trimmed.is_empty() {
                    break PathBuf::from(trimmed);
                }
            }
            if std::time::Instant::now() >= sock_deadline {
                panic!(
                    "timed out waiting for non-empty socket path in {}",
                    cancel_sock_check.display()
                );
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        (pid, sock_path)
    };

    let (peer_pid, sock_path) = tokio::select! {
        ready = wait_ready => ready,
        res = launcher.start_worker(1, ev_tx) => {
            panic!("start_worker finished unexpectedly before cancel readiness: {:?}", res.map(|_| ()));
        }
    };

    let excl_dir = sock_path.parent().unwrap().to_path_buf();
    assert!(!sock_path.exists(), "cancelled start_worker must clean up UDS socket");
    assert!(!excl_dir.exists(), "cancelled start_worker must clean up exclusive runtime dir");

    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let rc = unsafe { libc::kill(peer_pid, 0) };
            if rc != 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("cancelled start_worker must kill observed peer process");

    let _ = fs::remove_dir_all(&base);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn macos_unauthenticated_uds_peer_never_signalled_on_invalid_hello_or_cancel() {
    let _base_guard = ShortUdsTestDir::new(24);
    let base = _base_guard.path().to_path_buf();
    use std::os::unix::fs::PermissionsExt;

    // Spawn a slow wrapper child whose PID is NOT the independent unauthenticated UDS peer.
    let wrapper_sh = base.join("noop_wrapper.sh");
    let captured_sock = base.join("sock_path.txt");
    fs::write(
        &wrapper_sh,
        format!(
            r#"#!/bin/sh
printf '%s' "$IMCODES_REMOTE_DESKTOP_SOCKET" > {sock:?}
sleep 30
"#,
            sock = captured_sock.to_string_lossy().into_owned(),
        ),
    )
    .unwrap();
    fs::set_permissions(&wrapper_sh, fs::Permissions::from_mode(0o755)).unwrap();

    let wrapper_for_verifier = wrapper_sh.clone();
    let wrapper_for_hook = wrapper_sh.clone();
    let launcher = PlatformWorkerLauncher::with_macos_launch_plan_hook_for_test(
        base.clone(),
        Arc::new(move || Ok(wrapper_for_verifier.clone())),
        Arc::new(Vec::new),
        Arc::new(move |_exe, _envs| {
            Ok(MacosWorkerLaunchSpec {
                program: wrapper_for_hook.as_os_str().to_os_string(),
                args: Vec::new(),
                pass_env_to_command: true,
                wrapper_mode: true,
            })
        }),
    );

    let (ev_tx, _ev_rx) = mpsc::unbounded_channel();
    let sock_wait = captured_sock.clone();
    let peer_pid_file = base.join("unauth_peer.pid");
    let peer_ready = base.join("unauth_ready");
    let peer_pid_copy = peer_pid_file.clone();
    let peer_ready_copy = peer_ready.clone();
    let trigger_cancel = tokio::spawn(async move {
        for _ in 0..100 {
            if sock_wait.exists() {
                if let Ok(path) = fs::read_to_string(&sock_wait) {
                    let sock_str = path.trim().to_string();
                    if !sock_str.is_empty() && Path::new(&sock_str).exists() {
                        let spoof = std::process::Command::new("python3")
                            .arg("-c")
                            .arg(format!(
                                r#"import os, socket, time
with open({pid_f:?}, "w") as f:
    f.write(str(os.getpid()))
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect({sock:?})
with open({ready_f:?}, "w") as f:
    f.write("1")
time.sleep(30)
"#,
                                pid_f = peer_pid_copy.to_string_lossy().into_owned(),
                                sock = sock_str,
                                ready_f = peer_ready_copy.to_string_lossy().into_owned(),
                            ))
                            .spawn()
                            .unwrap();
                        // Wait until accept_uds_worker has accepted the silent unauthenticated peer,
                        // then resolve so tokio::select! drops start_worker mid-handshake.
                        for _ in 0..100 {
                            if peer_ready_copy.exists() {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(10)).await;
                        }
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        return spoof;
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        panic!("socket never appeared");
    });

    let mut spoof_child = tokio::select! {
        _ = launcher.start_worker(1, ev_tx) => panic!("silent unauthenticated peer must not complete start_worker"),
        child = trigger_cancel => child.unwrap(),
    };

    // Wait past delayed-kill grace (250ms) and assert unauthenticated peer was NEVER signalled.
    tokio::time::sleep(Duration::from_millis(320)).await;
    assert!(
        spoof_child.try_wait().unwrap().is_none(),
        "unauthenticated UDS peer must NEVER be signalled when start_worker cancels pre-HELLO"
    );
    let _ = spoof_child.kill();
    let _ = spoof_child.wait();
    let _ = peer_pid_file;

    // Also test invalid HELLO challenge fails closed without signalling peer.
    let (bad_sock, bad_listener) = create_secure_uds_listener(&base, "bad.sock").unwrap();
    let mut bad_peer = tokio::process::Command::new("python3")
        .arg("-c")
        .arg(format!(
            r#"import json, socket, time
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect({sock:?})
s.sendall((json.dumps({{"type":"remote_desktop.macos_ipc.hello","ipcVersion":1,"workerGeneration":1,"challenge":"wrong"}}) + "\n").encode())
time.sleep(30)
"#,
            sock = bad_sock.to_string_lossy().into_owned(),
        ))
        .spawn()
        .unwrap();
    let (bad_tx, _bad_rx) = mpsc::unbounded_channel();
    let bad_res = accept_uds_worker(
        bad_listener,
        IpcMode::MacosEnvelope {
            uid: unsafe { libc::geteuid() },
            audit_session_id: None,
            pid_version: None,
            session_type: MacosGraphicalSessionType::Aqua,
            expected_generation: Some(1),
            expected_challenge: Some("expected_secret_challenge".to_string()),
            send_authenticated: false,
            require_graphical_readiness: false,
            unlock_dir: None,
        },
        1,
        Duration::from_secs(2),
        Duration::from_secs(2),
        bad_tx,
    )
    .await;
    assert_eq!(bad_res.unwrap_err(), "macos_hello_invalid_fields");
    tokio::time::sleep(Duration::from_millis(320)).await;
    assert!(
        bad_peer.try_wait().unwrap().is_none(),
        "invalid HELLO must only close IPC, never signal peer process"
    );
    let _ = bad_peer.kill().await;
    let _ = bad_peer.wait().await;

    // Socket and dir must be cleaned when cancelled before valid HELLO.
    let sock_path = PathBuf::from(fs::read_to_string(&captured_sock).unwrap().trim());
    assert!(!sock_path.exists());
    let _ = fs::remove_dir_all(&base);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn macos_verified_process_identity_refuses_signal_on_pid_reuse_or_uid_drift() {
    let _base_guard = ShortUdsTestDir::new(10);
    let base = _base_guard.path().to_path_buf();
    let (sock_path, listener) = create_secure_uds_listener(&base, "id.sock").unwrap();
    let my_uid = unsafe { libc::geteuid() };

    let mut peer_child = tokio::process::Command::new("python3")
        .arg("-c")
        .arg(format!(
            r#"import socket, time
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect({sock:?})
time.sleep(30)
"#,
            sock = sock_path.to_string_lossy().into_owned(),
        ))
        .spawn()
        .unwrap();
    let (stream, _) = tokio::time::timeout(Duration::from_secs(2), listener.accept())
        .await
        .unwrap()
        .unwrap();

    let real_id = read_verified_unix_peer_identity(&stream, my_uid).unwrap();
    assert_eq!(real_id.pid, peer_child.id().unwrap());
    assert_eq!(
        probe_verified_unix_process(&real_id),
        ProcessProbeState::AliveSameIdentity
    );

    // Simulate PID reuse (different start_tvusec) -> must refuse SIGKILL and report GoneOrIdentityChanged.
    let mut reused_id = real_id.clone();
    reused_id.start_tvusec = reused_id.start_tvusec.wrapping_add(1);
    assert_eq!(
        probe_verified_unix_process(&reused_id),
        ProcessProbeState::GoneOrIdentityChanged
    );
    assert!(
        !signal_verified_unix_process(&reused_id, libc::SIGKILL),
        "must refuse delayed SIGKILL when start timestamp drifted (PID reused)"
    );
    assert!(
        wait_for_verified_process_exit(&reused_id).await,
        "exit probe must treat PID reuse as original process exited without polling new owner"
    );
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(
        peer_child.try_wait().unwrap().is_none(),
        "unrelated/reused process must stay alive when identity drifted"
    );

    // Simulate UID drift -> must also refuse SIGKILL.
    let mut uid_drifted = real_id.clone();
    uid_drifted.uid = my_uid.saturating_add(1);
    assert_eq!(
        probe_verified_unix_process(&uid_drifted),
        ProcessProbeState::GoneOrIdentityChanged
    );
    assert!(!signal_verified_unix_process(&uid_drifted, libc::SIGKILL));
    assert!(peer_child.try_wait().unwrap().is_none());

    // Matching verified identity cleanly signals and confirms exit.
    assert!(signal_verified_unix_process(&real_id, libc::SIGKILL));
    let _ = peer_child.wait().await;
    assert!(wait_for_verified_process_exit(&real_id).await);

    drop(stream);
    drop(listener);
    let _ = fs::remove_dir_all(&base);
}
