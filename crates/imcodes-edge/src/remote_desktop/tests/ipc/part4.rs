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

#[cfg(unix)]
#[tokio::test]
async fn zeroizing_secret_bytes_wipes_memory_on_async_cancellation_and_kills_child() {
    let obs1 = std::sync::Arc::new(std::sync::Mutex::new(None::<Vec<u8>>));
    let mut secret = ZeroizingSecretBytes::new(b"synth-tok".to_vec());
    secret.set_zeroize_observer(obs1.clone());
    // Heap allocation stays valid while `secret` lives; confirm Drop zeroes every byte before deallocation.
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        let _held = secret;
        let _ = rx.await;
    });
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    task.abort();
    let _ = task.await;
    drop(tx);
    let observed1 = obs1.lock().unwrap().take().expect("Drop observer must fire on task abort");
    assert_eq!(observed1, vec![0u8; 9], "secret bytes must be zeroized before deallocation");

    // Real fake child process cancelled mid-run: ensure secret is wiped AND child is killed & reaped promptly.
    let dir = std::env::temp_dir().join(format!("imcodes-oneshot-kill-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    let pid_file = dir.join("child.pid");
    let script = format!(
        "tmp='{pid}.tmp'; echo $$ > \"$tmp\" && mv \"$tmp\" '{pid}'; exec sleep 30",
        pid = pid_file.display()
    );
    let (cancel_tx, mut cancel_rx) = watch::channel(0u64);
    let obs2 = std::sync::Arc::new(std::sync::Mutex::new(None::<Vec<u8>>));
    let mut secret2 = ZeroizingSecretBytes::new(b"synthetic-marker-bytes".to_vec());
    secret2.set_zeroize_observer(obs2.clone());
    let expected_len2 = secret2.as_bytes().len();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let pid_check = pid_file.clone();
    let pid_wait_task = tokio::spawn(async move {
        let pid = wait_for_valid_pid_file_for_test(&pid_check, Duration::from_secs(5)).await;
        let _ = cancel_tx.send(1);
        pid
    });
    let run = run_unix_one_shot_command_tracked(
        OsStr::new("/bin/sh"),
        &[OsString::from("-c"), OsString::from(script)],
        Some(secret2),
        deadline,
        &mut cancel_rx,
        Duration::from_secs(3),
    )
    .await;
    let child_pid = pid_wait_task.await.expect("pid waiter must observe valid child pid");
    assert_eq!(run.output.unwrap_err(), UnixOneShotError::CancelledAfterLaunch);
    assert!(run.reaper.is_none());
    let observed2 = obs2.lock().unwrap().take().expect("secret2 Drop observer must fire");
    assert_eq!(observed2, vec![0u8; expected_len2]);
    // Process must already be dead/reaped when run_unix_one_shot_command returns.
    let alive = unsafe { libc::kill(child_pid, 0) } == 0;
    assert!(!alive, "cancelled child process {child_pid} still alive!");

    // Unreaped child within zero reap_grace returns a JoinHandle reaper that cleanly kills & reaps on await.
    let pid_file3 = dir.join("child3.pid");
    let script3 = format!(
        "tmp='{pid}.tmp'; echo $$ > \"$tmp\" && mv \"$tmp\" '{pid}'; exec sleep 30",
        pid = pid_file3.display()
    );
    let (cancel_tx3, mut cancel_rx3) = watch::channel(0u64);
    let pid_check3 = pid_file3.clone();
    let pid_wait_task3 = tokio::spawn(async move {
        let pid = wait_for_valid_pid_file_for_test(&pid_check3, Duration::from_secs(5)).await;
        let _ = cancel_tx3.send(1);
        pid
    });
    let run3 = run_unix_one_shot_command_tracked(
        OsStr::new("/bin/sh"),
        &[OsString::from("-c"), OsString::from(script3)],
        None,
        std::time::Instant::now() + std::time::Duration::from_secs(10),
        &mut cancel_rx3,
        Duration::ZERO,
    )
    .await;
    let child_pid3 = pid_wait_task3.await.expect("pid waiter 3 must observe valid child pid");
    assert_eq!(run3.output.unwrap_err(), UnixOneShotError::CancelledAfterLaunch);
    let reaper = run3.reaper.expect("zero reap_grace must return lingering reaper handle");
    reaper.await.unwrap();
    let alive = unsafe { libc::kill(child_pid3, 0) } == 0;
    assert!(!alive, "child process {child_pid3} still alive after reaper completed!");
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn wait_for_valid_pid_file_ignores_empty_until_populated() {
    let dir = std::env::temp_dir().join(format!("imcodes-pid-wait-{}", Uuid::new_v4().simple()));
    fs::create_dir_all(&dir).unwrap();
    let pid_file = dir.join("delayed.pid");
    // Pre-create an empty file to mimic non-atomic creation before flush.
    fs::write(&pid_file, "").unwrap();

    let writer_path = pid_file.clone();
    let writer = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        let tmp = writer_path.with_extension("pid.tmp");
        fs::write(&tmp, "42424\n").unwrap();
        fs::rename(&tmp, &writer_path).unwrap();
    });

    let observed = wait_for_valid_pid_file_for_test(&pid_file, Duration::from_secs(2)).await;
    writer.await.unwrap();
    assert_eq!(observed, 42424);

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn macos_user_control_runtime_dir_creates_chain_and_tightens_idempotently() {
    use std::os::unix::fs::PermissionsExt;

    let my_uid = unsafe { libc::geteuid() };
    if my_uid == 0 {
        return;
    }
    // Budget: "/imcodes-node/user-sessions/" (28) + max u32 (10) + "/remote-desktop/remote-desktop-control.sock" (43) = 81
    let base_guard = ShortUdsTestDir::new(82);
    let base = base_guard.path().to_path_buf();
    let node_root = base.join("imcodes-node");
    let user_root = node_root.join("user-sessions");
    assert!(!node_root.exists());

    let leaf = ensure_macos_user_control_runtime_dir(&user_root, my_uid, Some(my_uid))
        .expect("create full missing post-reboot dir chain");
    let expected_leaf = user_root
        .join(my_uid.to_string())
        .join(MACOS_RD_USER_RUNTIME_LEAF);
    assert_eq!(leaf, expected_leaf);

    assert_eq!(
        fs::symlink_metadata(&node_root).unwrap().permissions().mode() & 0o777,
        0o755
    );
    assert_eq!(
        fs::symlink_metadata(&user_root).unwrap().permissions().mode() & 0o777,
        0o755
    );
    assert_eq!(
        fs::symlink_metadata(user_root.join(my_uid.to_string()))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o755
    );
    assert_eq!(
        fs::symlink_metadata(&leaf).unwrap().permissions().mode() & 0o777,
        0o700
    );

    let sock_path = leaf.join(MACOS_RD_CONTROL_SOCKET_NAME);
    let _listener = std::os::unix::net::UnixListener::bind(&sock_path)
        .expect("bind remote-desktop-control.sock inside provisioned dir");
    let log_path = leaf.join("worker-video.log");
    fs::write(&log_path, b"live-log").unwrap();

    // Widen leaf permissions; repeated call must tighten back to 0o700 and preserve live files.
    fs::set_permissions(&leaf, fs::Permissions::from_mode(0o755)).unwrap();
    let leaf_again =
        ensure_macos_user_control_runtime_dir(&user_root, my_uid, Some(my_uid)).unwrap();
    assert_eq!(leaf_again, leaf);
    assert_eq!(
        fs::symlink_metadata(&leaf).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert!(sock_path.exists());
    assert_eq!(fs::read(&log_path).unwrap(), b"live-log");
}

#[cfg(unix)]
#[test]
fn macos_user_control_runtime_dir_rejects_unsafe_inputs_and_symlinks() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let my_uid = unsafe { libc::geteuid() };
    let base_guard = ShortUdsTestDir::new(82);
    let base = base_guard.path().to_path_buf();
    let node_root = base.join("imcodes-node");
    let user_root = node_root.join("user-sessions");

    // uid == 0 rejected
    assert_eq!(
        ensure_macos_user_control_runtime_dir(&user_root, 0, Some(0)).unwrap_err(),
        "macos_remote_desktop_invalid_user_uid"
    );
    // relative and traversal paths rejected
    assert_eq!(
        ensure_macos_user_control_runtime_dir(Path::new("relative/us"), 501, None).unwrap_err(),
        "macos_remote_desktop_invalid_user_runtime_root"
    );
    assert_eq!(
        ensure_macos_user_control_runtime_dir(Path::new("/tmp/../var/us"), 501, None)
            .unwrap_err(),
        "macos_remote_desktop_invalid_user_runtime_root"
    );
    // path length exceeding MACOS_UNIX_SOCKET_PATH_MAX_BYTES (103) rejected
    let long_root = PathBuf::from(format!("/tmp/{}", "a".repeat(80)));
    assert_eq!(
        ensure_macos_user_control_runtime_dir(&long_root, 501, None).unwrap_err(),
        "macos_remote_desktop_control_socket_path_too_long"
    );

    let target = base.join("sym-target");
    fs::create_dir(&target).unwrap();
    fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).unwrap();

    // Symlink at `imcodes-node` parent
    std::os::unix::fs::symlink(&target, &node_root).unwrap();
    assert!(ensure_macos_user_control_runtime_dir(&user_root, my_uid.max(1), None).is_err());
    assert_eq!(
        fs::symlink_metadata(&target).unwrap().permissions().mode() & 0o777,
        0o755
    );
    fs::remove_file(&node_root).unwrap();

    // Symlink at `user-sessions`
    fs::create_dir(&node_root).unwrap();
    std::os::unix::fs::symlink(&target, &user_root).unwrap();
    assert!(ensure_macos_user_control_runtime_dir(&user_root, my_uid.max(1), None).is_err());
    fs::remove_file(&user_root).unwrap();

    // Symlink at `<uid>`
    fs::create_dir(&user_root).unwrap();
    let uid_for_test = my_uid.max(1);
    let uid_dir = user_root.join(uid_for_test.to_string());
    std::os::unix::fs::symlink(&target, &uid_dir).unwrap();
    assert!(ensure_macos_user_control_runtime_dir(&user_root, uid_for_test, None).is_err());
    fs::remove_file(&uid_dir).unwrap();

    // Symlink at `remote-desktop` leaf
    fs::create_dir(&uid_dir).unwrap();
    let leaf = uid_dir.join(MACOS_RD_USER_RUNTIME_LEAF);
    std::os::unix::fs::symlink(&target, &leaf).unwrap();
    assert!(ensure_macos_user_control_runtime_dir(&user_root, uid_for_test, None).is_err());
    assert_eq!(
        fs::symlink_metadata(&target).unwrap().permissions().mode() & 0o777,
        0o755
    );
    fs::remove_file(&leaf).unwrap();

    // Regular file at leaf path
    fs::write(&leaf, b"not-a-dir").unwrap();
    assert!(ensure_macos_user_control_runtime_dir(&user_root, uid_for_test, None).is_err());

    // Directory owned by a UID outside allowed_owner_uids is rejected before fchmod/fchown
    let wrong_owner_dir = base.join("wrong-owner");
    fs::create_dir(&wrong_owner_dir).unwrap();
    fs::set_permissions(&wrong_owner_dir, fs::Permissions::from_mode(0o755)).unwrap();
    let other_uid = if my_uid == u32::MAX { 1 } else { my_uid + 1 };
    let err = ensure_owned_dir_nofollow(&wrong_owner_dir, &[other_uid], 0o700, Some(other_uid))
        .unwrap_err();
    assert_eq!(
        err,
        format!("macos_remote_desktop_user_runtime_wrong_owner:actual={my_uid}")
    );
    let meta = fs::symlink_metadata(&wrong_owner_dir).unwrap();
    assert_eq!(meta.uid(), my_uid);
    assert_eq!(meta.permissions().mode() & 0o777, 0o755);
}

#[cfg(unix)]
#[test]
fn macos_aqua_launch_plan_forwards_runtime_dir_env() {
    let sealed_usr_bin = Path::new("/usr/bin");
    if !is_sealed_root_component_dir(sealed_usr_bin) {
        return;
    }
    let app_path = Path::new(MACOS_AIDESK_RESPONSIBLE_APP_PATH);
    let exe_path = sealed_usr_bin.join("imcodes-edge");
    let root_aqua = MacosLaunchSessionContext::RootAquaUser(MacosAquaUserSession {
        name: "alice".to_string(),
        uid: 503,
        gid: 20,
        home: "/Users/alice".to_string(),
        temp_dir: "/var/folders/xx/T/".to_string(),
        audit_session_id: 100021,
    });
    let runtime_dir = format!("{MACOS_RD_USER_RUNTIME_ROOT}/503/{MACOS_RD_USER_RUNTIME_LEAF}");
    let envs: [(&str, &OsStr); 6] = [
        (MACOS_RD_ENV_SOCKET, OsStr::new("/private/tmp/imcodes-rd-abc/rd-1.sock")),
        (MACOS_RD_ENV_LAUNCH_CHALLENGE, OsStr::new("chal_1")),
        (MACOS_RD_ENV_WORKER_GENERATION, OsStr::new("1")),
        (MACOS_RD_ENV_SESSION_TYPE, OsStr::new(MACOS_RD_SESSION_TYPE_AQUA)),
        (MACOS_RD_ENV_AUDIT_SESSION_ID, OsStr::new("100021")),
        (MACOS_RD_ENV_RUNTIME_DIR, OsStr::new(&runtime_dir)),
    ];
    let spec = plan_macos_worker_launch(
        &exe_path,
        &root_aqua,
        Some(sealed_usr_bin),
        Ok(app_path.to_path_buf()),
        &envs,
    )
    .unwrap();
    let expected_env = OsString::from(format!("{MACOS_RD_ENV_RUNTIME_DIR}={runtime_dir}"));
    let idx = spec
        .args
        .iter()
        .position(|a| a == &expected_env)
        .expect("IMCODES_REMOTE_DESKTOP_RUNTIME_DIR must be forwarded via open --env");
    assert_eq!(spec.args[idx - 1], OsString::from("--env"));
}

#[cfg(unix)]
#[tokio::test]
async fn macos_bootstrap_exchange_provisions_user_runtime_dir_and_rejects_symlink() {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::AsyncReadExt;

    let my_uid = unsafe { libc::geteuid() };
    if my_uid == 0 {
        return;
    }
    struct StaticVerifier {
        uid: u32,
    }
    impl MacosBootstrapPeerVerifier for StaticVerifier {
        fn verify_bootstrap_peer<'a>(
            &'a self,
            _stream: &'a tokio::net::UnixStream,
            _hello: &'a MacosBootstrapHello,
        ) -> BoxFuture<'a, Result<(MacosBootstrapVerifiedPeer, VerifiedUnixProcessIdentity), String>>
        {
            let uid = self.uid;
            Box::pin(async move {
                Ok((
                    MacosBootstrapVerifiedPeer {
                        uid,
                        audit_session_id: 100055,
                        pid_version: 1,
                        session_type: MacosGraphicalSessionType::LoginWindow,
                        bundle_identifier: MACOS_RD_LAUNCH_AGENT_BUNDLE_ID.to_string(),
                        team_id: crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID
                            .to_string(),
                        designated_requirement:
                            crate::remote_desktop::artifact::apple_designated_requirement(
                                MACOS_RD_LAUNCH_AGENT_BUNDLE_ID,
                                crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID,
                            ),
                    },
                    VerifiedUnixProcessIdentity {
                        pid: std::process::id(),
                        uid,
                        #[cfg(target_os = "macos")]
                        start_tvsec: 1,
                        #[cfg(target_os = "macos")]
                        start_tvusec: 0,
                        #[cfg(target_os = "macos")]
                        audit_session_id: Some(100055),
                        #[cfg(target_os = "macos")]
                        pid_version: Some(1),
                    },
                ))
            })
        }
    }

    let base_guard = ShortUdsTestDir::new(82);
    let base = base_guard.path().to_path_buf();
    let gs_root = base.join("gs");
    let user_root = base.join("us");
    let verifier = StaticVerifier { uid: my_uid };
    let hello = json!({
        "type": MACOS_BOOTSTRAP_MSG_HELLO,
        "bootstrapVersion": MACOS_BOOTSTRAP_VERSION,
        "uid": my_uid,
        "auditSessionId": 100055,
        "sessionType": MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
        "instanceNonce": generate_nonce_b64url(),
    });
    let hello_bytes = frame_jsonl(&hello, 16 * 1024).unwrap();

    // 1. Missing user-sessions/<uid>/remote-desktop is created before sending the grant frame.
    let (server_stream, mut client_stream) = tokio::net::UnixStream::pair().unwrap();
    let mut ledger = MacosBootstrapLedger::new(gs_root.clone());
    client_stream.write_all(&hello_bytes).await.unwrap();
    let (_peer, grant, _uds_guard, _wl) = exchange_macos_bootstrap_stream_with(
        server_stream,
        &gs_root,
        Some(&user_root),
        1,
        &generate_nonce_b64url(),
        Some(my_uid),
        Duration::from_secs(2),
        &verifier,
        &mut ledger,
    )
    .await
    .unwrap();
    let leaf = user_root
        .join(my_uid.to_string())
        .join(MACOS_RD_USER_RUNTIME_LEAF);
    assert!(leaf.is_dir());
    assert_eq!(
        fs::symlink_metadata(&leaf).unwrap().permissions().mode() & 0o777,
        0o700
    );
    let mut grant_buf = Vec::new();
    client_stream.read_to_end(&mut grant_buf).await.unwrap();
    let grant_text = String::from_utf8(grant_buf).unwrap();
    assert!(grant_text.contains(&grant.challenge));

    // 2. Symlink at leaf fails closed without sending any grant frame.
    fs::remove_dir(&leaf).unwrap();
    let target = base.join("evil-target");
    fs::create_dir(&target).unwrap();
    std::os::unix::fs::symlink(&target, &leaf).unwrap();

    let (server_stream2, mut client_stream2) = tokio::net::UnixStream::pair().unwrap();
    let mut ledger2 = MacosBootstrapLedger::new(gs_root.clone());
    client_stream2.write_all(&hello_bytes).await.unwrap();
    let err = exchange_macos_bootstrap_stream_with(
        server_stream2,
        &gs_root,
        Some(&user_root),
        2,
        &generate_nonce_b64url(),
        Some(my_uid),
        Duration::from_secs(2),
        &verifier,
        &mut ledger2,
    )
    .await
    .err()
    .unwrap();
    assert!(err.starts_with("macos_remote_desktop_user_runtime_open:"));
    let mut buf2 = Vec::new();
    client_stream2.read_to_end(&mut buf2).await.unwrap();
    assert!(buf2.is_empty(), "no grant frame may be sent on fail-closed");
}

#[cfg(unix)]
#[test]
fn short_uds_test_dir_budget_fits_macos_private_tmp_for_extreme_pids_and_seqs() {
    use super::short_uds_dir::{format_short_uds_leaf, short_uds_leaf_budget};
    use std::collections::HashSet;

    let private_tmp = Path::new("/private/tmp");
    let budget = short_uds_leaf_budget(private_tmp, 82);
    assert_eq!(budget, 8, "103 - 82 - len('/private/tmp/') == 8");
    assert_eq!(short_uds_leaf_budget(Path::new("/private/tmp/"), 82), 8);
    assert_eq!(
        short_uds_leaf_budget(Path::new("/var/folders/ab/cdefghij/T/"), 82),
        0
    );

    // Reproduce the exact failing macOS CI values and extremes (`pid = 0x18608`, `u32::MAX`, `seq = 0x11`, `500`, `1000`).
    for pid in [0u32, 0x18608, 0xffff_ffff] {
        let mut seen = HashSet::new();
        for seq in 0u64..=1000 {
            let leaf = format_short_uds_leaf(pid, seq, 0, budget)
                .expect("8-byte budget must produce compact leaf");
            assert!(leaf.len() <= budget, "leaf too long: {leaf}");
            assert!(
                leaf.bytes().all(|b| b.is_ascii_alphanumeric()),
                "leaf must be ASCII alphanumeric: {leaf}"
            );
            let total = private_tmp.join(&leaf).to_string_lossy().len() + 82;
            assert!(
                total <= MACOS_UNIX_SOCKET_PATH_MAX_BYTES,
                "pid={pid:#x} seq={seq} exceeded 103 bytes: {total}"
            );
            assert!(seen.insert(leaf), "collision for pid={pid:#x} seq={seq}");
        }
        for seq in [0x11u64, 500, 1_000_000] {
            let leaf0 = format_short_uds_leaf(pid, seq, 0, budget).unwrap();
            let leaf1 = format_short_uds_leaf(pid, seq, 1, budget).unwrap();
            assert_ne!(leaf0, leaf1, "retry attempt must perturb leaf bucket");
            assert!(private_tmp.join(&leaf1).to_string_lossy().len() + 82 <= 103);
        }
    }

    // Tight budgets down to 2 bytes remain valid; <2 returns None so caller skips root.
    assert!(format_short_uds_leaf(u32::MAX, 500, 0, 1).is_none());
    let two = format_short_uds_leaf(u32::MAX, 500, 0, 2).unwrap();
    assert_eq!(two.len(), 2);

    // Real allocation check for max_tail_bytes=82 under short tmp.
    let guard = ShortUdsTestDir::new_in_short_tmp(82);
    let allocated = guard.path().to_path_buf();
    assert!(allocated.exists());
    assert!(allocated.to_string_lossy().len() + 82 <= MACOS_UNIX_SOCKET_PATH_MAX_BYTES);
    drop(guard);
    assert!(!allocated.exists(), "Drop must clean up ShortUdsTestDir");
}
