#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use super::super::*;
#[allow(unused_imports)]
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[cfg(unix)]
#[test]
fn macos_store_permissions_upgrade_0700_imcodes_parent_and_reject_unsafe_parents() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let root = std::env::temp_dir().join(format!("rd_parent_perms_{}", Uuid::new_v4()));
    let imcodes_parent = root.join("imcodes");
    let state_dir = imcodes_parent.join("node");
    let store_root = state_dir
        .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
        .join("darwin-arm64");
    let releases_dir = store_root.join("releases");
    let rel_dir = releases_dir.join("sha256-test");
    fs::create_dir_all(&rel_dir).unwrap();
    fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
    fs::set_permissions(&imcodes_parent, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&state_dir, fs::Permissions::from_mode(0o700)).unwrap();

    let cred_file = state_dir.join("credential.json");
    atomic_write_bytes(&cred_file, b"{}", false).unwrap();

    ensure_macos_store_permissions(&state_dir, &store_root, &releases_dir, Some(&rel_dir));

    assert_eq!(
        fs::metadata(&imcodes_parent).unwrap().permissions().mode() & 0o777,
        0o755
    );
    assert_eq!(
        fs::metadata(&state_dir).unwrap().permissions().mode() & 0o777,
        0o755
    );
    assert_eq!(
        fs::metadata(&cred_file).unwrap().permissions().mode() & 0o777,
        0o600
    );

    // System-named parent dir (e.g. "etc") and explicit system paths must never be modified.
    let etc_parent = root.join("etc");
    let etc_state_dir = etc_parent.join("node");
    let etc_store = etc_state_dir
        .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
        .join("darwin-arm64");
    let etc_releases = etc_store.join("releases");
    fs::create_dir_all(&etc_releases).unwrap();
    fs::set_permissions(&etc_parent, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&etc_state_dir, fs::Permissions::from_mode(0o700)).unwrap();

    ensure_macos_store_permissions(&etc_state_dir, &etc_store, &etc_releases, None);

    assert_eq!(
        fs::metadata(&etc_parent).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        fs::metadata(&etc_state_dir).unwrap().permissions().mode() & 0o777,
        0o755
    );
    assert!(!is_safe_macos_state_parent_candidate(Path::new("/")));
    assert!(!is_safe_macos_state_parent_candidate(Path::new("/etc")));
    assert!(!is_safe_macos_state_parent_candidate(Path::new("/private/etc")));
    assert!(!is_safe_macos_state_parent_candidate(Path::new("/tmp")));
    assert!(!is_safe_macos_state_parent_candidate(Path::new("/Users")));

    // Group/world-writable parent must not be modified.
    fs::set_permissions(&imcodes_parent, fs::Permissions::from_mode(0o775)).unwrap();
    ensure_macos_store_permissions(&state_dir, &store_root, &releases_dir, Some(&rel_dir));
    assert_eq!(
        fs::metadata(&imcodes_parent).unwrap().permissions().mode() & 0o777,
        0o775
    );

    // Symlink parent named "imcodes" must be rejected and target left untouched.
    let real_target = root.join("target_0700");
    let sym_root = root.join("sym_case");
    fs::create_dir_all(real_target.join("node")).unwrap();
    fs::create_dir_all(&sym_root).unwrap();
    fs::set_permissions(&sym_root, fs::Permissions::from_mode(0o755)).unwrap();
    let sym_imcodes = sym_root.join("imcodes");
    symlink(&real_target, &sym_imcodes).unwrap();
    fs::set_permissions(&real_target, fs::Permissions::from_mode(0o700)).unwrap();
    let sym_state = sym_imcodes.join("node");
    let sym_store = sym_state
        .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
        .join("darwin-arm64");
    let sym_releases = sym_store.join("releases");
    fs::create_dir_all(&sym_releases).unwrap();

    ensure_macos_store_permissions(&sym_state, &sym_store, &sym_releases, None);

    assert_eq!(
        fs::metadata(&real_target).unwrap().permissions().mode() & 0o777,
        0o700
    );

    // Untrusted group/world-writable non-sticky upper dir must reject parent chmod even if imcodes is 0700 owned by euid.
    let writable_upper = root.join("untrusted_writable_upper");
    let writable_imcodes = writable_upper.join("imcodes");
    let writable_state = writable_imcodes.join("node");
    let writable_store = writable_state
        .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
        .join("darwin-arm64");
    let writable_releases = writable_store.join("releases");
    fs::create_dir_all(&writable_releases).unwrap();
    fs::set_permissions(&writable_imcodes, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&writable_state, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&writable_upper, fs::Permissions::from_mode(0o775)).unwrap();

    ensure_macos_store_permissions(&writable_state, &writable_store, &writable_releases, None);

    assert_eq!(
        fs::metadata(&writable_imcodes).unwrap().permissions().mode() & 0o777,
        0o700
    );

    // Symlink ancestor above "imcodes" must be rejected and real target left untouched.
    let real_upper = root.join("real_upper");
    let real_upper_imcodes = real_upper.join("imcodes");
    let real_upper_state = real_upper_imcodes.join("node");
    let real_upper_store = real_upper_state
        .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
        .join("darwin-arm64");
    let real_upper_releases = real_upper_store.join("releases");
    fs::create_dir_all(&real_upper_releases).unwrap();
    fs::set_permissions(&real_upper, fs::Permissions::from_mode(0o755)).unwrap();
    fs::set_permissions(&real_upper_imcodes, fs::Permissions::from_mode(0o700)).unwrap();
    let sym_upper = root.join("sym_upper");
    symlink(&real_upper, &sym_upper).unwrap();
    let sym_upper_state = sym_upper.join("imcodes").join("node");
    let sym_upper_store = sym_upper_state
        .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
        .join("darwin-arm64");
    let sym_upper_releases = sym_upper_store.join("releases");

    ensure_macos_store_permissions(&sym_upper_state, &sym_upper_store, &sym_upper_releases, None);

    assert_eq!(
        fs::metadata(&real_upper_imcodes).unwrap().permissions().mode() & 0o777,
        0o700
    );

    // Post-open replacement race: after opening the directory descriptor, swapping the path
    // to a symlink pointing to victim_0700 must never fchmod victim_0700.
    let race_root = root.join("race_case");
    let race_imcodes = race_root.join("imcodes");
    let race_moved = race_root.join("imcodes_original");
    let race_victim = race_root.join("victim_0700");
    fs::create_dir_all(&race_imcodes).unwrap();
    fs::create_dir_all(&race_victim).unwrap();
    fs::set_permissions(&race_root, fs::Permissions::from_mode(0o755)).unwrap();
    fs::set_permissions(&race_imcodes, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&race_victim, fs::Permissions::from_mode(0o700)).unwrap();
    let euid = unsafe { libc::geteuid() };
    let ok = ensure_trusted_owned_dir_0755_with_hook(&race_imcodes, euid, true, || {
        fs::rename(&race_imcodes, &race_moved).unwrap();
        symlink(&race_victim, &race_imcodes).unwrap();
    });
    assert!(ok);
    assert_eq!(
        fs::metadata(&race_victim).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        fs::metadata(&race_moved).unwrap().permissions().mode() & 0o777,
        0o755
    );

    // System-directory inode rejection bound to stat/fstat inode check, and trailing file symlink refusal.
    let mut etc_st: libc::stat = unsafe { std::mem::zeroed() };
    let c_etc = std::ffi::CString::new("/etc").unwrap();
    if unsafe { libc::stat(c_etc.as_ptr(), &mut etc_st) } == 0 {
        assert!(is_forbidden_system_dir_inode(etc_st.st_dev, etc_st.st_ino));
    }
    let secret_target = root.join("secret_0600");
    let symlink_selector = root.join("selector_link");
    atomic_write_bytes(&secret_target, b"secret", false).unwrap();
    symlink(&secret_target, &symlink_selector).unwrap();
    set_unix_file_mode_if_non_symlink(&symlink_selector, 0o644);
    assert_eq!(
        fs::metadata(&secret_target).unwrap().permissions().mode() & 0o777,
        0o600
    );

    // FIFOs passed as directory or regular-file targets must return immediately without blocking and keep their mode.
    let fifo_root = root.join("fifo_case");
    fs::create_dir_all(&fifo_root).unwrap();
    fs::set_permissions(&fifo_root, fs::Permissions::from_mode(0o755)).unwrap();
    let fifo_dir = fifo_root.join("fifo_dir");
    let fifo_file = fifo_root.join("fifo_file");
    let c_fifo_dir = std::ffi::CString::new(fifo_dir.as_os_str().as_encoded_bytes()).unwrap();
    let c_fifo_file = std::ffi::CString::new(fifo_file.as_os_str().as_encoded_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(c_fifo_dir.as_ptr(), 0o600) }, 0);
    assert_eq!(unsafe { libc::mkfifo(c_fifo_file.as_ptr(), 0o600) }, 0);
    fs::set_permissions(&fifo_dir, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&fifo_file, fs::Permissions::from_mode(0o600)).unwrap();

    let (tx, rx) = std::sync::mpsc::channel();
    let fifo_root_bg = fifo_root.clone();
    let fifo_dir_bg = fifo_dir.clone();
    let fifo_file_bg = fifo_file.clone();
    let bg = std::thread::spawn(move || {
        set_unix_dir_mode_if_non_symlink(&fifo_dir_bg, 0o755);
        set_unix_file_mode_if_non_symlink(&fifo_file_bg, 0o644);
        ensure_macos_store_permissions(&fifo_root_bg, &fifo_dir_bg, &fifo_dir_bg, Some(&fifo_dir_bg));
        let _ = tx.send(());
    });
    assert!(
        rx.recv_timeout(Duration::from_secs(2)).is_ok(),
        "FIFO permission check blocked past timeout"
    );
    bg.join().unwrap();
    assert_eq!(
        fs::metadata(&fifo_dir).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        fs::metadata(&fifo_file).unwrap().permissions().mode() & 0o777,
        0o600
    );

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn open_trusted_owned_dir_nofollow_accepts_top_level_symlink_enotdir_and_eloop_but_rejects_regular_files_and_nested_symlinks() {
    use std::ffi::OsStr;
    use std::os::unix::fs::{symlink, PermissionsExt};

    let root = std::env::temp_dir().join(format!("rd_top_sym_{}", Uuid::new_v4()));
    let private_dir = root.join("private");
    let target_parent = private_dir.join("etc");
    let imcodes_dir = target_parent.join("imcodes");
    fs::create_dir_all(&imcodes_dir).unwrap();
    fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
    fs::set_permissions(&private_dir, fs::Permissions::from_mode(0o755)).unwrap();
    fs::set_permissions(&target_parent, fs::Permissions::from_mode(0o755)).unwrap();
    fs::set_permissions(&imcodes_dir, fs::Permissions::from_mode(0o700)).unwrap();

    let top_symlink = root.join("etc");
    symlink("private/etc", &top_symlink).unwrap();

    let regular_file = root.join("regular_top");
    atomic_write_bytes(&regular_file, b"not_a_dir", false).unwrap();

    let nested_parent = root.join("nested_parent");
    fs::create_dir_all(&nested_parent).unwrap();
    fs::set_permissions(&nested_parent, fs::Permissions::from_mode(0o755)).unwrap();
    let nested_symlink = nested_parent.join("sym");
    symlink(&target_parent, &nested_symlink).unwrap();

    let euid = unsafe { libc::geteuid() };

    // 1. Top-level symlink when openat(O_DIRECTORY | O_NOFOLLOW) returns ELOOP (Linux) succeeds.
    let r_fd = open_dir_fd_at(None, root.as_os_str(), true).unwrap();
    let segs_top = [OsStr::new("etc"), OsStr::new("imcodes")];
    let opened_eloop = open_trusted_owned_dir_nofollow_from(
        r_fd,
        &segs_top,
        euid,
        euid,
        false,
        open_dir_fd_at,
    );
    assert!(opened_eloop.is_some(), "top-level symlink must succeed on ELOOP");

    // 2. Top-level symlink when openat(O_DIRECTORY | O_NOFOLLOW) returns ENOTDIR (macOS XNU) succeeds.
    let r_fd = open_dir_fd_at(None, root.as_os_str(), true).unwrap();
    let opened_enotdir = open_trusted_owned_dir_nofollow_from(
        r_fd,
        &segs_top,
        euid,
        euid,
        false,
        |pfd, rel, nofollow| {
            if nofollow && rel == OsStr::new("etc") {
                return Err(std::io::Error::from_raw_os_error(libc::ENOTDIR));
            }
            open_dir_fd_at(pfd, rel, nofollow)
        },
    );
    assert!(opened_enotdir.is_some(), "top-level symlink must succeed when kernel returns ENOTDIR");

    // 3. Regular file at idx == 0 returns ENOTDIR from kernel and MUST be rejected by fstatat S_IFLNK check.
    let r_fd = open_dir_fd_at(None, root.as_os_str(), true).unwrap();
    let segs_reg = [OsStr::new("regular_top"), OsStr::new("imcodes")];
    let opened_reg = open_trusted_owned_dir_nofollow_from(
        r_fd,
        &segs_reg,
        euid,
        euid,
        false,
        open_dir_fd_at,
    );
    assert!(opened_reg.is_none(), "regular file at idx == 0 must be rejected");

    // 4. Top-level symlink whose uid != top_symlink_uid (e.g. non-root symlink when root=0 expected) is rejected.
    if euid != 0 {
        let r_fd = open_dir_fd_at(None, root.as_os_str(), true).unwrap();
        let opened_wrong_uid = open_trusted_owned_dir_nofollow_from(
            r_fd,
            &segs_top,
            euid,
            0,
            false,
            open_dir_fd_at,
        );
        assert!(opened_wrong_uid.is_none(), "non-root top-level symlink must be rejected when top_symlink_uid == 0");
    }

    // 5. Top-level symlink as the trailing (is_last == true) segment must be rejected.
    let r_fd = open_dir_fd_at(None, root.as_os_str(), true).unwrap();
    let segs_last_sym = [OsStr::new("etc")];
    let opened_last_sym = open_trusted_owned_dir_nofollow_from(
        r_fd,
        &segs_last_sym,
        euid,
        euid,
        false,
        open_dir_fd_at,
    );
    assert!(opened_last_sym.is_none(), "trailing symlink at idx == 0 must be rejected");

    // 6. Non-top-level (idx > 0) symlink must be rejected regardless of ELOOP or ENOTDIR.
    let r_fd = open_dir_fd_at(None, root.as_os_str(), true).unwrap();
    let segs_nested = [OsStr::new("nested_parent"), OsStr::new("sym"), OsStr::new("imcodes")];
    let opened_nested_eloop = open_trusted_owned_dir_nofollow_from(
        r_fd,
        &segs_nested,
        euid,
        euid,
        false,
        open_dir_fd_at,
    );
    assert!(opened_nested_eloop.is_none(), "idx > 0 symlink must be rejected on ELOOP");

    let r_fd = open_dir_fd_at(None, root.as_os_str(), true).unwrap();
    let opened_nested_enotdir = open_trusted_owned_dir_nofollow_from(
        r_fd,
        &segs_nested,
        euid,
        euid,
        false,
        |pfd, rel, nofollow| {
            if nofollow && rel == OsStr::new("sym") {
                return Err(std::io::Error::from_raw_os_error(libc::ENOTDIR));
            }
            open_dir_fd_at(pfd, rel, nofollow)
        },
    );
    assert!(opened_nested_enotdir.is_none(), "idx > 0 symlink must be rejected on ENOTDIR");

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn bounded_command_kills_hanging_subprocess_and_staging_guard_cleans_up() {
    let dir = std::env::temp_dir().join(format!("rd_bounded_cmd_{}", Uuid::new_v4()));
    let stage_dir = dir.join(".staging-test");
    fs::create_dir_all(&stage_dir).unwrap();
    let pid_tmp = dir.join("child.pid.tmp");
    let pid_file = dir.join("child.pid");
    let start = std::time::Instant::now();
    {
        let _guard = StagingDirGuard::new(stage_dir.clone());
        let script = format!(
            "printf '%s\\n' \"$$\" > '{}' && mv '{}' '{}' && exec sleep 30",
            pid_tmp.display(),
            pid_tmp.display(),
            pid_file.display()
        );
        let res = run_bounded_command_with_timeout(
            std::ffi::OsStr::new("sh"),
            &[std::ffi::OsStr::new("-c"), std::ffi::OsStr::new(&script)],
            None,
            Duration::from_millis(500),
            4096,
        );
        assert!(matches!(res, Err(BoundedCommandError::Timeout)));
        assert!(start.elapsed() < Duration::from_secs(3));
    }
    assert!(!stage_dir.exists());
    assert_pid_file_not_alive_if_present(&pid_file);
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn macos_codesign_verifier_times_out_on_hanging_codesign_subprocess() {
    use std::os::unix::fs::PermissionsExt;
    let dir = std::env::temp_dir().join(format!("rd_codesign_timeout_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let fake_codesign = dir.join("fake-codesign.sh");
    fs::write(&fake_codesign, "#!/bin/sh\nsleep 30\n").unwrap();
    fs::set_permissions(&fake_codesign, fs::Permissions::from_mode(0o755)).unwrap();
    let dummy = dir.join("worker");
    fs::write(&dummy, b"stub").unwrap();

    let start = std::time::Instant::now();
    let err = verify_macos_component_with_program(
        fake_codesign.as_os_str(),
        &dummy,
        "TEAM123",
        "identifier \"dev.imcodes\"",
        Duration::from_millis(150),
        &WorkerInstallCancelContext::never(),
    )
    .unwrap_err();
    assert_eq!(err, "codesign_verify_timeout");
    assert!(start.elapsed() < Duration::from_secs(3));
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn macos_extract_blocking_timeout_transfers_no_ownership_and_cleans_after_safe_exit() {
    struct BlockingFakeVerifier {
        staging_dir: PathBuf,
        entered: std::sync::Arc<tokio::sync::Notify>,
        cancel: WorkerInstallCancelContext,
    }

    impl MacosCodeSignVerifier for BlockingFakeVerifier {
        fn verify_component(
            &self,
            path: &Path,
            _expected_team_id: &str,
            _expected_designated_requirement: &str,
        ) -> Result<(), String> {
            assert!(self.staging_dir.is_dir());
            assert!(path.is_file());
            self.entered.notify_one();
            let res = run_bounded_command_with_timeout_cancellable(
                std::ffi::OsStr::new("sh"),
                &[
                    std::ffi::OsStr::new("-c"),
                    std::ffi::OsStr::new("exec sleep 30"),
                ],
                None,
                Duration::from_secs(30),
                4096,
                Some(&self.cancel),
            );
            match res {
                Err(BoundedCommandError::Cancelled | BoundedCommandError::Timeout) => {
                    Err("fake_codesign_cancelled_or_timed_out".to_string())
                }
                other => panic!("expected cancel/timeout, got {}", other.is_ok()),
            }
        }
    }

    let dir = std::env::temp_dir().join(format!("rd_mac_blk_timeout_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let staging_dir = dir.join("releases").join(".staging-timeout");
    let good_archive = build_macos_component_set(REMOTE_DESKTOP_MACOS_TEAM_ID);
    let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let entered = std::sync::Arc::new(tokio::sync::Notify::new());
    let done = std::sync::Arc::new(tokio::sync::Notify::new());

    let staging_for_blocking = staging_dir.clone();
    let entered_for_blocking = entered.clone();
    let done_for_blocking = done.clone();
    let cancel_ctx = WorkerInstallCancelContext::new(
        cancel_flag.clone(),
        Some(std::time::Instant::now() + Duration::from_secs(30)),
    );
    let handle = tokio::task::spawn_blocking(move || {
        let verifier = BlockingFakeVerifier {
            staging_dir: staging_for_blocking.clone(),
            entered: entered_for_blocking,
            cancel: cancel_ctx.clone(),
        };
        let res = parse_and_extract_macos_component_set_staged(
            &good_archive,
            Some("arm64"),
            &staging_for_blocking,
            &verifier,
            &cancel_ctx,
        );
        done_for_blocking.notify_one();
        res.map(|(m, sha, _guard)| (m, sha))
    });

    let start = std::time::Instant::now();
    let timed_out = tokio::time::timeout(Duration::from_millis(120), async {
        let _cancel_on_drop = CancelOnDrop(cancel_flag.clone());
        entered.notified().await;
        let _ = handle.await;
    })
    .await;
    assert!(timed_out.is_err());
    assert!(start.elapsed() < Duration::from_secs(3));
    assert!(cancel_flag.load(std::sync::atomic::Ordering::Acquire));

    // Wait for the blocking unpack task to unwind safely; it retains StagingDirGuard
    // until exit so no premature deletion or post-exit recreation occurs.
    done.notified().await;
    tokio::task::yield_now().await;
    assert!(!staging_dir.exists());
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn windows_authenticode_verifier_respects_install_deadline_and_cancel() {
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("rd_win_auth_deadline_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();

    // Build minimal PE with an embedded PKCS#7 certificate directory entry (wCertificateType = 0x0002)
    // so verify_windows_pe_has_pkcs_signature passes and verification enters the external PowerShell probe.
    let mut pe = vec![0u8; 512];
    pe[0..2].copy_from_slice(b"MZ");
    pe[0x3c..0x40].copy_from_slice(&0x80u32.to_le_bytes());
    pe[0x80..0x84].copy_from_slice(b"PE\0\0");
    pe[0x80 + 20..0x80 + 22].copy_from_slice(&240u16.to_le_bytes());
    pe[0x80 + 24..0x80 + 26].copy_from_slice(&0x020bu16.to_le_bytes());
    let cert_dd = 0x80 + 24 + 112 + 32;
    pe[cert_dd..cert_dd + 4].copy_from_slice(&0x180u32.to_le_bytes());
    pe[cert_dd + 4..cert_dd + 8].copy_from_slice(&16u32.to_le_bytes());
    pe[0x180 + 6..0x180 + 8].copy_from_slice(&0x0002u16.to_le_bytes());
    let fake_exe = dir.join("imcodes-remote-desktop.exe");
    fs::write(&fake_exe, &pe).unwrap();

    // Also verify artifact.rs shares the upgrade.rs pin-gated Authenticode script helper.
    let pin = "5aedf20057238b95a27f714a1c8d7b038f42a0233189625d2f2c1fa251870b9a";
    let ps_unpinned = crate::upgrade::windows_authenticode_trust_ps_script_with_pin(
        &fake_exe,
        &"a".repeat(64),
        Some(pin),
    );
    assert!(!ps_unpinned.contains("TrustedPeople"));
    let ps_pinned =
        crate::upgrade::windows_authenticode_trust_ps_script_with_pin(&fake_exe, pin, Some(pin));
    assert!(ps_pinned.contains("TrustedPeople"));
    assert!(ps_pinned.contains("TrustedPublisher"));

    let fake_ps = dir.join("fake-powershell.sh");
    let pid_tmp = dir.join("ps.pid.tmp");
    let pid_file = dir.join("ps.pid");
    fs::write(
        &fake_ps,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$$\" > '{}' && mv '{}' '{}'\nexec sleep 30\n",
            pid_tmp.display(),
            pid_tmp.display(),
            pid_file.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&fake_ps, fs::Permissions::from_mode(0o755)).unwrap();

    // Deterministic cancel-after-startup check: wait for atomic pid_file, cancel, verify child killed.
    let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cancel_ctx_sync = WorkerInstallCancelContext::new(
        std::sync::Arc::clone(&cancel_flag),
        Some(std::time::Instant::now() + Duration::from_secs(5)),
    );
    let fake_ps_clone = fake_ps.clone();
    let fake_exe_clone = fake_exe.clone();
    let expected_sha = "a".repeat(64);
    let cancel_start = std::time::Instant::now();
    let handle = std::thread::spawn(move || {
        verify_windows_authenticode_with_program(
            fake_ps_clone.as_os_str(),
            &fake_exe_clone,
            &expected_sha,
            Duration::from_secs(30),
            &cancel_ctx_sync,
        )
    });
    let spawned_pid = wait_for_pid_file(&pid_file, Duration::from_secs(3));
    cancel_flag.store(true, std::sync::atomic::Ordering::SeqCst);
    let cancel_err = handle.join().unwrap().unwrap_err();
    assert_eq!(cancel_err, "authenticode_timeout");
    assert!(cancel_start.elapsed() < Duration::from_secs(3));
    assert_ne!(unsafe { libc::kill(spawned_pid, 0) }, 0);
    let _ = fs::remove_file(&pid_file);

    // Short 120ms deadline check: must time out cleanly without panicking if sh has not written pid_file yet.
    let cancel_ctx = WorkerInstallCancelContext::new(
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        Some(std::time::Instant::now() + Duration::from_millis(120)),
    );
    let start = std::time::Instant::now();
    let err = verify_windows_authenticode_with_program(
        fake_ps.as_os_str(),
        &fake_exe,
        &"a".repeat(64),
        Duration::from_secs(30),
        &cancel_ctx,
    )
    .unwrap_err();
    assert_eq!(err, "authenticode_timeout");
    assert!(start.elapsed() < Duration::from_secs(3));
    assert_pid_file_not_alive_if_present(&pid_file);

    // Positive and negative subprocess verification paths through verify_windows_authenticode_with_program:
    let active_ctx = WorkerInstallCancelContext::new(
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        Some(std::time::Instant::now() + Duration::from_secs(5)),
    );
    let ok_ps = dir.join("ok-ps.sh");
    fs::write(&ok_ps, format!("#!/bin/sh\necho '{}'\n", pin)).unwrap();
    fs::set_permissions(&ok_ps, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(
        verify_windows_authenticode_with_program(
            ok_ps.as_os_str(),
            &fake_exe,
            pin,
            Duration::from_secs(5),
            &active_ctx,
        ),
        Ok(())
    );
    let mismatch_err = verify_windows_authenticode_with_program(
        ok_ps.as_os_str(),
        &fake_exe,
        &"b".repeat(64),
        Duration::from_secs(5),
        &active_ctx,
    )
    .unwrap_err();
    assert!(mismatch_err.starts_with("authenticode_signer_mismatch:"));

    let fail_ps = dir.join("fail-ps.sh");
    fs::write(&fail_ps, "#!/bin/sh\nexit 11\n").unwrap();
    fs::set_permissions(&fail_ps, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(
        verify_windows_authenticode_with_program(
            fail_ps.as_os_str(),
            &fake_exe,
            pin,
            Duration::from_secs(5),
            &active_ctx,
        )
        .unwrap_err(),
        "authenticode_signature_invalid"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn linux_shared_lib_verifier_and_final_commit_respect_install_deadline() {
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("rd_linux_deadline_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();

    // 1. Subprocess dependency probe obeys outer WorkerInstallCancelContext cancel & deadline (< 1s vs 2s fixed cap)
    let fake_ldd = dir.join("fake-ldd.sh");
    let pid_tmp = dir.join("ldd.pid.tmp");
    let pid_file = dir.join("ldd.pid");
    fs::write(
        &fake_ldd,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$$\" > '{}' && mv '{}' '{}'\nexec sleep 30\n",
            pid_tmp.display(),
            pid_tmp.display(),
            pid_file.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&fake_ldd, fs::Permissions::from_mode(0o755)).unwrap();
    let dummy_bin = dir.join("worker");
    fs::write(&dummy_bin, b"elf-stub").unwrap();

    // Deterministic cancel-after-startup check: wait for atomic pid_file, cancel, verify child killed.
    let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cancel_ctx_sync = WorkerInstallCancelContext::new(
        std::sync::Arc::clone(&cancel_flag),
        Some(std::time::Instant::now() + Duration::from_secs(5)),
    );
    let fake_ldd_clone = fake_ldd.clone();
    let dummy_bin_clone = dummy_bin.clone();
    let cancel_start = std::time::Instant::now();
    let handle = std::thread::spawn(move || {
        verify_linux_shared_libs_with_program(
            fake_ldd_clone.as_os_str(),
            &dummy_bin_clone,
            LINUX_LIB_PROBE_TIMEOUT,
            &cancel_ctx_sync,
        )
    });
    let spawned_pid = wait_for_pid_file(&pid_file, Duration::from_secs(3));
    cancel_flag.store(true, std::sync::atomic::Ordering::SeqCst);
    let cancel_err = handle.join().unwrap().unwrap_err();
    assert_eq!(cancel_err, "linux_worker_ldd_failed:lib_probe_timeout");
    assert!(cancel_start.elapsed() < Duration::from_secs(3));
    assert_ne!(unsafe { libc::kill(spawned_pid, 0) }, 0);
    let _ = fs::remove_file(&pid_file);

    // Short 120ms deadline check: must time out cleanly without panicking if sh has not written pid_file yet.
    let cancel_ctx = WorkerInstallCancelContext::new(
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        Some(std::time::Instant::now() + Duration::from_millis(120)),
    );
    let start = std::time::Instant::now();
    let err = verify_linux_shared_libs_with_program(
        fake_ldd.as_os_str(),
        &dummy_bin,
        LINUX_LIB_PROBE_TIMEOUT,
        &cancel_ctx,
    )
    .unwrap_err();
    assert_eq!(err, "linux_worker_ldd_failed:lib_probe_timeout");
    assert!(start.elapsed() < Duration::from_millis(1200));
    assert_pid_file_not_alive_if_present(&pid_file);

    // 2. Final commit check rejects expired deadline even when verifier succeeds, and cleans staging
    let worker_bytes = b"valid-linux-worker-binary";
    let manifest_json = serde_json::to_vec(&serde_json::json!({
        "schemaVersion": 1,
        "artifact": {
            "fileName": REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
            "os": "linux",
            "arch": "x64",
            "size": worker_bytes.len(),
            "sha256": sha256_hex(worker_bytes),
        },
        "build": { "source": "ci", "version": "0.1.999" },
    }))
    .unwrap();
    let manifest_name = format!(
        "{REMOTE_DESKTOP_LINUX_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        loop {
            let Ok((mut sock, _)) = listener.accept().await else { break };
            let wb = worker_bytes.to_vec();
            let mb = manifest_json.clone();
            let mname = manifest_name.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("");
                let (status, filename, body) =
                    if path.contains(ASSET_REMOTE_DESKTOP_WORKER_MANIFEST) {
                        ("200 OK", mname, mb)
                    } else if path.contains(ASSET_REMOTE_DESKTOP_WORKER) {
                        ("200 OK", REMOTE_DESKTOP_LINUX_WORKER_FILENAME.to_string(), wb)
                    } else {
                        ("404 Not Found", String::new(), Vec::new())
                    };
                let sha = sha256_hex(&body);
                let header = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nX-IMCodes-Node-Artifact-Sha256: {sha}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Filename: {filename}\r\nX-IMCodes-Node-Artifact-Version: 0.1.999\r\nConnection: close\r\n\r\n",
                    body.len(),
                    body.len(),
                );
                let _ = sock.write_all(header.as_bytes()).await;
                let _ = sock.write_all(&body).await;
            });
        }
    });

    struct DeadlineBlockingVerifier {
        delay: Duration,
    }
    impl LinuxSharedLibVerifier for DeadlineBlockingVerifier {
        fn verify(&self, _bin_path: &Path) -> Result<(), String> {
            std::thread::sleep(self.delay);
            Ok(())
        }
    }

    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_test".into(),
        server_url: format!("http://{addr}"),
        node_id: Some("1234567890".into()),
        token: "tok_test".into(),
        install_id: "inst_test".into(),
        abi_profile: "edge".into(),
        node_role: "controlled".into(),
        ref_name: None,
        display_name: None,
        enrolled_at: None,
        bound_user: None,
        claim_state: None,
    };
    let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let deadline = std::time::Instant::now() + Duration::from_millis(80);
    let outcome = install_or_refresh_platform_worker_core(
        &state_dir,
        &cred,
        None,
        None,
        "linux",
        "x64",
        &|| false,
        Some(&DeadlineBlockingVerifier {
            delay: Duration::from_millis(120),
        }),
        cancel_flag,
        Some(deadline),
    )
    .await;
    assert!(!outcome.updated);
    assert_eq!(outcome.reason, "session_revoked");
    assert!(
        !state_dir
            .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
            .join(REMOTE_DESKTOP_LINUX_PLATFORM_DIR)
            .exists()
    );
    let entries: Vec<String> = fs::read_dir(state_dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR))
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert!(!entries.iter().any(|n| n.starts_with(".staging-linux-")));

    server_task.abort();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn worker_install_cancel_context_child_scope_isolates_drop_from_parent_and_propagates_parent_cancel() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let parent_flag = std::sync::Arc::new(AtomicBool::new(false));
    let parent = WorkerInstallCancelContext::new(std::sync::Arc::clone(&parent_flag), None);

    // 1. Disarming child scope keeps both child and parent uncancelled.
    let (child1, mut guard1) = parent.child_scope();
    assert!(!child1.is_cancelled());
    guard1.disarm();
    drop(guard1);
    assert!(!parent.is_cancelled());

    // 2. Dropping child2 WITHOUT disarming cancels only child2; parent stays false and child3 works.
    let (child2, guard2) = parent.child_scope();
    drop(guard2);
    assert!(child2.is_cancelled());
    assert!(!parent.is_cancelled());
    assert!(!parent_flag.load(Ordering::Acquire));

    let (child3, mut guard3) = parent.child_scope();
    assert!(!child3.is_cancelled());

    // 3. Flipping parent cancels child3 immediately.
    parent_flag.store(true, Ordering::Release);
    assert!(parent.is_cancelled());
    assert!(child3.is_cancelled());
    guard3.disarm();
}

#[cfg(unix)]
#[test]
fn terminate_bounded_child_respects_privilege_boundary_grace_and_wait_errors() {
    let mut dummy = ();

    // 1. EPERM with child still running returns Unconfirmed promptly (bounded, no hang).
    let start = std::time::Instant::now();
    let unconf_running = terminate_bounded_child_with(
        &mut dummy,
        Duration::from_millis(250),
        || Err(libc::EPERM),
        |_| Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied)),
        |_| Ok(false),
        || true,
    )
    .unwrap();
    assert_eq!(unconf_running, TerminateDisposition::Unconfirmed);
    assert!(start.elapsed() < Duration::from_millis(100));

    // 2. EPERM where outer child exited while elevated PGID is still alive stays Unconfirmed.
    let unconf_pgid = terminate_bounded_child_with(
        &mut dummy,
        Duration::from_millis(250),
        || Err(libc::EPERM),
        |_| Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied)),
        |_| Ok(true),
        || true,
    )
    .unwrap();
    assert_eq!(unconf_pgid, TerminateDisposition::Unconfirmed);

    // 3. EPERM where both child and PGID are already dead -> Confirmed.
    let conf_dead = terminate_bounded_child_with(
        &mut dummy,
        Duration::from_millis(250),
        || Err(libc::EPERM),
        |_| Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied)),
        |_| Ok(true),
        || false,
    )
    .unwrap();
    assert_eq!(conf_dead, TerminateDisposition::Confirmed);

    // 4. Same-UID kill succeeding while child remains alive past poll grace -> Unconfirmed boundedly.
    let unconf_grace = terminate_bounded_child_with(
        &mut dummy,
        Duration::from_millis(25),
        || Ok(()),
        |_| Ok(()),
        |_| Ok(false),
        || true,
    )
    .unwrap();
    assert_eq!(unconf_grace, TerminateDisposition::Unconfirmed);

    // 5. Same-UID kill + exited child + dead PGID -> Confirmed.
    let conf_ok = terminate_bounded_child_with(
        &mut dummy,
        Duration::from_millis(250),
        || Ok(()),
        |_| Ok(()),
        |_| Ok(true),
        || false,
    )
    .unwrap();
    assert_eq!(conf_ok, TerminateDisposition::Confirmed);

    // 6. try_wait error propagates explicitly instead of pretending termination succeeded.
    let wait_err = terminate_bounded_child_with(
        &mut dummy,
        Duration::from_millis(250),
        || Err(libc::EPERM),
        |_| Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied)),
        |_| Err(std::io::Error::from(std::io::ErrorKind::InvalidInput)),
        || false,
    );
    assert!(wait_err.is_err());
}

#[cfg(unix)]
#[test]
fn confirm_reaped_process_group_exit_respects_signal_success_grace_and_eperm() {
    // 1. Signal succeeds (Ok(())) yet PGID stays alive past grace -> Unconfirmed (must NOT silently succeed).
    let unconf_after_signal = confirm_reaped_process_group_exit_with(
        Duration::from_millis(20),
        || Ok(()),
        || true,
    )
    .unwrap();
    assert_eq!(unconf_after_signal, TerminateDisposition::Unconfirmed);

    // 2. Signal succeeds and PGID exits within grace on a subsequent poll -> Confirmed.
    let mut polls = 0u8;
    let conf_after_poll = confirm_reaped_process_group_exit_with(
        Duration::from_millis(100),
        || Ok(()),
        || {
            polls += 1;
            polls < 2
        },
    )
    .unwrap();
    assert_eq!(conf_after_poll, TerminateDisposition::Confirmed);
    assert_eq!(polls, 2);

    // 3. EPERM with lingering elevated PGID -> Unconfirmed promptly without grace sleep.
    let start = std::time::Instant::now();
    let unconf_eperm = confirm_reaped_process_group_exit_with(
        Duration::from_millis(250),
        || Err(libc::EPERM),
        || true,
    )
    .unwrap();
    assert_eq!(unconf_eperm, TerminateDisposition::Unconfirmed);
    assert!(start.elapsed() < Duration::from_millis(100));
}

#[tokio::test]
async fn windows_sidecar_stage_dir_lives_under_state_dir_and_cleans_up_on_error() {
    let dir = std::env::temp_dir().join(format!("imcodes_win_stage_{}", Uuid::new_v4()));
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let sidecar_root = state_dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);

    // 1. Stage dir lives directly inside state_dir/sidecar (same volume as dest_dir = sidecar_root/win32-x64).
    let stage_a = windows_sidecar_stage_dir(&sidecar_root);
    let stage_b = windows_sidecar_stage_dir(&sidecar_root);
    assert_ne!(stage_a, stage_b);
    assert_eq!(stage_a.parent(), Some(sidecar_root.as_path()));
    assert!(stage_a.starts_with(&state_dir));
    let stage_name = stage_a.file_name().unwrap().to_str().unwrap();
    assert!(stage_name.starts_with(".staging-win32-x64-"));

    // 2. Existing dest_dir is preserved and stage_dir inside sidecar_root is cleaned up when verification fails.
    let dest_dir = sidecar_root.join("win32-x64");
    fs::create_dir_all(&dest_dir).unwrap();
    fs::write(dest_dir.join("sentinel.txt"), b"keep-existing").unwrap();

    let exe_bytes = b"MZ-fake-worker".to_vec();
    let exe_sha = sha256_hex(&exe_bytes);
    let vd_bytes = b"PK-fake-zip".to_vec();
    let manifest_bytes = serde_json::to_vec(&serde_json::json!({
        "manifestVersion": 2,
        "workerVersion": "0.2.0",
        "protocolVersion": 2,
        "ipcVersion": 1,
        "os": "win32",
        "arch": "x64",
        "fileName": REMOTE_DESKTOP_WIN_WORKER_FILENAME,
        "size": exe_bytes.len(),
        "sha256": exe_sha,
        "authenticodeSignerSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "libwebrtcRevision": LIBWEBRTC_REVISION,
        "virtualDisplay": {
            "archiveFileName": REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
            "packageManifestFileName": REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME,
            "size": vd_bytes.len(),
            "sha256": sha256_hex(&vd_bytes),
        }
    }))
    .unwrap();
    let manifest_file = format!(
        "{REMOTE_DESKTOP_WIN_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
    );
    let cancel_ctx = WorkerInstallCancelContext::new(
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        None,
    );

    let outcome = stage_and_promote_windows_worker(
        &state_dir,
        Some("0.1.0"),
        "0.2.0",
        &exe_sha,
        exe_bytes.clone(),
        manifest_bytes.clone(),
        &manifest_file,
        vd_bytes.clone(),
        &cancel_ctx,
        &|| false,
        Some(std::sync::Arc::new(MockWinVerifier { allow: false })),
    )
    .await;
    assert!(!outcome.updated);
    assert_eq!(outcome.installed_version.as_deref(), Some("0.1.0"));
    assert_eq!(
        fs::read(dest_dir.join("sentinel.txt")).unwrap(),
        b"keep-existing",
        "failed staging must leave existing win32-x64 intact"
    );
    let leftover_staging: Vec<_> = fs::read_dir(&sidecar_root)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with(".staging-"))
        .collect();
    assert!(
        leftover_staging.is_empty(),
        "stage_dir inside sidecar_root must be removed on failure: {leftover_staging:?}"
    );

    // 3. Symlinked dest_dir inside state_dir/sidecar is refused before staging/rename.
    #[cfg(unix)]
    {
        fs::remove_dir_all(&dest_dir).unwrap();
        let outside = dir.join("outside_target");
        fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, &dest_dir).unwrap();
        let sym_outcome = stage_and_promote_windows_worker(
            &state_dir,
            None,
            "0.2.0",
            &exe_sha,
            exe_bytes,
            manifest_bytes,
            &manifest_file,
            vd_bytes,
            &cancel_ctx,
            &|| false,
            Some(std::sync::Arc::new(MockWinVerifier { allow: true })),
        )
        .await;
        assert!(!sym_outcome.updated);
        assert_eq!(sym_outcome.reason, "windows_worker_symlink_refused");
    }

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn windows_sidecar_promotion_handles_backup_swap_and_restore_failures() {
    let dir = std::env::temp_dir().join(format!("imcodes_win_promote_{}", Uuid::new_v4()));
    let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
    let dest_dir = sidecar_root.join("win32-x64");
    fs::create_dir_all(&dest_dir).unwrap();
    fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

    // 1. Destination-to-backup failure preserves existing dest_dir, cleans up stage_dir, and reports updated=false.
    let stage_1 = windows_sidecar_stage_dir(&sidecar_root);
    fs::create_dir_all(&stage_1).unwrap();
    fs::write(stage_1.join("version.txt"), b"0.2.0").unwrap();
    let mut guard_1 = StagingDirGuard::new(stage_1.clone());
    let out_backup_err = promote_windows_stage_dir_with(
        &sidecar_root,
        &dest_dir,
        &stage_1,
        &mut guard_1,
        Some("0.1.0"),
        "0.2.0",
        "sha-new",
        &[Duration::ZERO; 3],
        None,
        |_src, _dst| Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "backup_denied")),
        |src, dst| fs::rename(src, dst),
        |src, dst| fs::rename(src, dst),
    )
    .await;
    drop(guard_1);
    assert!(!out_backup_err.updated);
    assert_eq!(out_backup_err.installed_version.as_deref(), Some("0.1.0"));
    assert!(out_backup_err.reason.starts_with("win_backup:"));
    assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.1.0");
    assert!(!stage_1.exists());
    assert!(fs::read_dir(&sidecar_root)
        .unwrap()
        .filter_map(|e| e.ok())
        .all(|e| !e.file_name().to_string_lossy().starts_with("win32-x64.bak-")));

    // 2. Stage-to-destination swap failure with successful restore restores previous dest_dir and cleans up stage_dir + backup.
    let stage_2 = windows_sidecar_stage_dir(&sidecar_root);
    fs::create_dir_all(&stage_2).unwrap();
    fs::write(stage_2.join("version.txt"), b"0.2.0").unwrap();
    let mut guard_2 = StagingDirGuard::new(stage_2.clone());
    let out_swap_restore = promote_windows_stage_dir_with(
        &sidecar_root,
        &dest_dir,
        &stage_2,
        &mut guard_2,
        Some("0.1.0"),
        "0.2.0",
        "sha-new",
        &[Duration::ZERO; 3],
        None,
        |src, dst| fs::rename(src, dst),
        |_src, _dst| Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "swap_denied")),
        |src, dst| fs::rename(src, dst),
    )
    .await;
    drop(guard_2);
    assert!(!out_swap_restore.updated);
    assert_eq!(out_swap_restore.installed_version.as_deref(), Some("0.1.0"));
    assert!(out_swap_restore.reason.starts_with("win_swap:"));
    assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.1.0");
    assert!(!stage_2.exists());
    assert!(fs::read_dir(&sidecar_root)
        .unwrap()
        .filter_map(|e| e.ok())
        .all(|e| !e.file_name().to_string_lossy().starts_with("win32-x64.bak-")));

    // 3. Stage-to-destination swap failure where restore ALSO fails retains explicit backup_dir on disk.
    let stage_3 = windows_sidecar_stage_dir(&sidecar_root);
    fs::create_dir_all(&stage_3).unwrap();
    fs::write(stage_3.join("version.txt"), b"0.2.0").unwrap();
    let mut guard_3 = StagingDirGuard::new(stage_3.clone());
    let out_restore_fail = promote_windows_stage_dir_with(
        &sidecar_root,
        &dest_dir,
        &stage_3,
        &mut guard_3,
        Some("0.1.0"),
        "0.2.0",
        "sha-new",
        &[Duration::ZERO; 3],
        None,
        |src, dst| fs::rename(src, dst),
        |_src, _dst| Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "swap_denied")),
        |_src, _dst| Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "restore_denied")),
    )
    .await;
    drop(guard_3);
    assert!(!out_restore_fail.updated);
    assert_eq!(out_restore_fail.installed_version.as_deref(), Some("0.1.0"));
    assert!(out_restore_fail.reason.contains("win_swap:"));
    assert!(out_restore_fail.reason.contains("win_restore:"));
    assert!(!stage_3.exists());
    let retained_backups: Vec<_> = fs::read_dir(&sidecar_root)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with("win32-x64.bak-"))
        .collect();
    assert_eq!(retained_backups.len(), 1, "failed restore must explicitly retain backup");
    assert_eq!(
        fs::read(retained_backups[0].path().join("version.txt")).unwrap(),
        b"0.1.0"
    );
    // Restore dest_dir from backup before checking successful promotion below.
    fs::rename(retained_backups[0].path(), &dest_dir).unwrap();

    // 4. Successful promotion atomically swaps stage_dir -> dest_dir and deletes backup_dir.
    let stage_4 = windows_sidecar_stage_dir(&sidecar_root);
    fs::create_dir_all(&stage_4).unwrap();
    fs::write(stage_4.join("version.txt"), b"0.2.0").unwrap();
    let mut guard_4 = StagingDirGuard::new(stage_4.clone());
    let out_ok = promote_windows_stage_dir_with(
        &sidecar_root,
        &dest_dir,
        &stage_4,
        &mut guard_4,
        Some("0.1.0"),
        "0.2.0",
        "sha-new",
        &[Duration::ZERO; 3],
        None,
        |src, dst| fs::rename(src, dst),
        |src, dst| fs::rename(src, dst),
        |src, dst| fs::rename(src, dst),
    )
    .await;
    assert!(out_ok.updated);
    assert_eq!(out_ok.installed_version.as_deref(), Some("0.2.0"));
    assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.2.0");
    assert!(!stage_4.exists());
    assert!(fs::read_dir(&sidecar_root)
        .unwrap()
        .filter_map(|e| e.ok())
        .all(|e| !e.file_name().to_string_lossy().starts_with("win32-x64.bak-")));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn windows_rename_retry_predicate_matches_transient_locks_only() {
    assert!(is_retryable_windows_rename_error(&std::io::Error::new(
        std::io::ErrorKind::PermissionDenied,
        "access denied",
    )));
    assert!(is_retryable_windows_rename_error(&std::io::Error::from_raw_os_error(5)));
    assert!(is_retryable_windows_rename_error(&std::io::Error::from_raw_os_error(32)));
    assert!(is_retryable_windows_rename_error(&std::io::Error::from_raw_os_error(33)));

    assert!(!is_retryable_windows_rename_error(&std::io::Error::new(
        std::io::ErrorKind::NotFound,
        "missing",
    )));
    assert!(!is_retryable_windows_rename_error(&std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "exists",
    )));
    assert!(!is_retryable_windows_rename_error(&std::io::Error::new(
        std::io::ErrorKind::InvalidInput,
        "invalid",
    )));
    assert!(!is_retryable_windows_rename_error(&std::io::Error::from_raw_os_error(18)));
}

#[tokio::test]
async fn windows_sidecar_promotion_retries_transient_swap_lock_and_succeeds() {
    let dir = std::env::temp_dir().join(format!("imcodes_win_promote_swap_retry_{}", Uuid::new_v4()));
    let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
    let dest_dir = sidecar_root.join("win32-x64");
    fs::create_dir_all(&dest_dir).unwrap();
    fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

    let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
    fs::create_dir_all(&stage_dir).unwrap();
    fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
    let mut guard = StagingDirGuard::new(stage_dir.clone());
    let mut swap_attempts = 0usize;

    let outcome = promote_windows_stage_dir_with(
        &sidecar_root,
        &dest_dir,
        &stage_dir,
        &mut guard,
        Some("0.1.0"),
        "0.2.0",
        "sha-new",
        &[Duration::ZERO; 5],
        None,
        |src, dst| fs::rename(src, dst),
        |src, dst| {
            swap_attempts += 1;
            if swap_attempts <= 5 {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "os error 5",
                ))
            } else {
                fs::rename(src, dst)
            }
        },
        |src, dst| fs::rename(src, dst),
    )
    .await;
    drop(guard);

    assert!(outcome.updated);
    assert_eq!(outcome.reason, "updated");
    assert_eq!(outcome.installed_version.as_deref(), Some("0.2.0"));
    assert_eq!(swap_attempts, 6);
    assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.2.0");
    assert!(!stage_dir.exists());
    assert!(fs::read_dir(&sidecar_root)
        .unwrap()
        .filter_map(|e| e.ok())
        .all(|e| !e.file_name().to_string_lossy().starts_with("win32-x64.bak-")));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn windows_sidecar_promotion_retries_transient_backup_lock_and_succeeds() {
    let dir = std::env::temp_dir().join(format!("imcodes_win_promote_bak_retry_{}", Uuid::new_v4()));
    let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
    let dest_dir = sidecar_root.join("win32-x64");
    fs::create_dir_all(&dest_dir).unwrap();
    fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

    let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
    fs::create_dir_all(&stage_dir).unwrap();
    fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
    let mut guard = StagingDirGuard::new(stage_dir.clone());
    let mut backup_attempts = 0usize;

    let outcome = promote_windows_stage_dir_with(
        &sidecar_root,
        &dest_dir,
        &stage_dir,
        &mut guard,
        Some("0.1.0"),
        "0.2.0",
        "sha-new",
        &[Duration::ZERO; 4],
        None,
        |src, dst| {
            backup_attempts += 1;
            if backup_attempts <= 2 {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "os error 5",
                ))
            } else {
                fs::rename(src, dst)
            }
        },
        |src, dst| fs::rename(src, dst),
        |src, dst| fs::rename(src, dst),
    )
    .await;
    drop(guard);

    assert!(outcome.updated);
    assert_eq!(outcome.reason, "updated");
    assert_eq!(backup_attempts, 3);
    assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.2.0");
    assert!(!stage_dir.exists());

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn windows_sidecar_promotion_retries_restore_on_swap_exhaustion_even_when_cancelled() {
    let dir = std::env::temp_dir().join(format!("imcodes_win_promote_restore_retry_{}", Uuid::new_v4()));
    let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
    let dest_dir = sidecar_root.join("win32-x64");
    fs::create_dir_all(&dest_dir).unwrap();
    fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

    let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
    fs::create_dir_all(&stage_dir).unwrap();
    fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
    let mut guard = StagingDirGuard::new(stage_dir.clone());
    let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cancelled_for_swap = cancelled.clone();
    let mut swap_attempts = 0usize;
    let mut restore_attempts = 0usize;

    let outcome = promote_windows_stage_dir_with(
        &sidecar_root,
        &dest_dir,
        &stage_dir,
        &mut guard,
        Some("0.1.0"),
        "0.2.0",
        "sha-new",
        &[Duration::ZERO; 3],
        Some(&|| cancelled.load(std::sync::atomic::Ordering::SeqCst)),
        |src, dst| fs::rename(src, dst),
        |_src, _dst| {
            swap_attempts += 1;
            cancelled_for_swap.store(true, std::sync::atomic::Ordering::SeqCst);
            Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "swap_locked",
            ))
        },
        |src, dst| {
            restore_attempts += 1;
            if restore_attempts == 1 {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "restore_transient_lock",
                ))
            } else {
                fs::rename(src, dst)
            }
        },
    )
    .await;
    drop(guard);

    assert!(!outcome.updated);
    assert!(outcome.reason.starts_with("win_swap:"));
    assert!(!outcome.reason.contains("win_restore:"));
    assert_eq!(swap_attempts, 4);
    assert_eq!(restore_attempts, 2);
    assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.1.0");
    assert!(!stage_dir.exists());
    assert!(fs::read_dir(&sidecar_root)
        .unwrap()
        .filter_map(|e| e.ok())
        .all(|e| !e.file_name().to_string_lossy().starts_with("win32-x64.bak-")));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn windows_sidecar_promotion_does_not_retry_non_transient_rename_error() {
    let dir = std::env::temp_dir().join(format!("imcodes_win_promote_non_transient_{}", Uuid::new_v4()));
    let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
    let dest_dir = sidecar_root.join("win32-x64");
    fs::create_dir_all(&dest_dir).unwrap();
    fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

    let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
    fs::create_dir_all(&stage_dir).unwrap();
    fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
    let mut guard = StagingDirGuard::new(stage_dir.clone());
    let mut swap_attempts = 0usize;

    let outcome = promote_windows_stage_dir_with(
        &sidecar_root,
        &dest_dir,
        &stage_dir,
        &mut guard,
        Some("0.1.0"),
        "0.2.0",
        "sha-new",
        &[Duration::ZERO; 4],
        None,
        |src, dst| fs::rename(src, dst),
        |_src, _dst| {
            swap_attempts += 1;
            Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "missing_stage_dir",
            ))
        },
        |src, dst| fs::rename(src, dst),
    )
    .await;
    drop(guard);

    assert!(!outcome.updated);
    assert!(outcome.reason.starts_with("win_swap:"));
    assert_eq!(swap_attempts, 1, "non-transient error must fail immediately without retrying");
    assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.1.0");
    assert!(!stage_dir.exists());

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn windows_sidecar_promotion_restores_backup_when_future_dropped_mid_swap_sleep() {
    let dir = std::env::temp_dir().join(format!("imcodes_win_promote_timeout_drop_{}", Uuid::new_v4()));
    let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
    let dest_dir = sidecar_root.join("win32-x64");
    fs::create_dir_all(&dest_dir).unwrap();
    fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

    let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
    fs::create_dir_all(&stage_dir).unwrap();
    fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
    let mut guard = StagingDirGuard::new(stage_dir.clone());

    let timed_out = tokio::time::timeout(
        Duration::from_millis(25),
        promote_windows_stage_dir_with(
            &sidecar_root,
            &dest_dir,
            &stage_dir,
            &mut guard,
            Some("0.1.0"),
            "0.2.0",
            "sha-new",
            &[Duration::from_millis(500); 2],
            None,
            |src, dst| fs::rename(src, dst),
            |_src, _dst| {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "locked_during_timeout",
                ))
            },
            |src, dst| fs::rename(src, dst),
        ),
    )
    .await;
    drop(guard);

    assert!(timed_out.is_err(), "outer timeout must fire mid-retry sleep");
    assert_eq!(
        fs::read(dest_dir.join("version.txt")).unwrap(),
        b"0.1.0",
        "BackupRestoreGuard drop must restore dest_dir even when outer timeout drops the future"
    );
    assert!(!stage_dir.exists());
    assert!(fs::read_dir(&sidecar_root)
        .unwrap()
        .filter_map(|e| e.ok())
        .all(|e| !e.file_name().to_string_lossy().starts_with("win32-x64.bak-")));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn windows_sidecar_promotion_stops_backup_retry_when_cancelled() {
    let dir = std::env::temp_dir().join(format!("imcodes_win_promote_cancel_backup_{}", Uuid::new_v4()));
    let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
    let dest_dir = sidecar_root.join("win32-x64");
    fs::create_dir_all(&dest_dir).unwrap();
    fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

    let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
    fs::create_dir_all(&stage_dir).unwrap();
    fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
    let mut guard = StagingDirGuard::new(stage_dir.clone());
    let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cancelled_for_backup = cancelled.clone();
    let mut backup_attempts = 0usize;

    let outcome = promote_windows_stage_dir_with(
        &sidecar_root,
        &dest_dir,
        &stage_dir,
        &mut guard,
        Some("0.1.0"),
        "0.2.0",
        "sha-new",
        &[Duration::from_millis(500); 3],
        Some(&|| cancelled.load(std::sync::atomic::Ordering::SeqCst)),
        |_src, _dst| {
            backup_attempts += 1;
            cancelled_for_backup.store(true, std::sync::atomic::Ordering::SeqCst);
            Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "backup_locked",
            ))
        },
        |src, dst| fs::rename(src, dst),
        |src, dst| fs::rename(src, dst),
    )
    .await;
    drop(guard);

    assert!(!outcome.updated);
    assert_eq!(outcome.reason, "session_revoked");
    assert_eq!(backup_attempts, 1, "cancelled backup retry must abort before sleeping");
    assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.1.0");
    assert!(!stage_dir.exists());

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn windows_sidecar_promotion_cancels_during_backup_sleep_without_retrying() {
    let dir = std::env::temp_dir().join(format!(
        "imcodes_win_promote_cancel_sleep_bak_{}",
        Uuid::new_v4()
    ));
    let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
    let dest_dir = sidecar_root.join("win32-x64");
    fs::create_dir_all(&dest_dir).unwrap();
    fs::write(dest_dir.join("version.txt"), b"0.1.0").unwrap();

    let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
    fs::create_dir_all(&stage_dir).unwrap();
    fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
    let mut guard = StagingDirGuard::new(stage_dir.clone());
    let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cancelled_bg = cancelled.clone();
    let mut backup_attempts = 0usize;

    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(5)).await;
        cancelled_bg.store(true, std::sync::atomic::Ordering::SeqCst);
    });

    let outcome = promote_windows_stage_dir_with(
        &sidecar_root,
        &dest_dir,
        &stage_dir,
        &mut guard,
        Some("0.1.0"),
        "0.2.0",
        "sha-new",
        &[Duration::from_millis(40); 2],
        Some(&|| cancelled.load(std::sync::atomic::Ordering::SeqCst)),
        |src, dst| {
            backup_attempts += 1;
            if backup_attempts == 1 {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "backup_locked",
                ))
            } else {
                fs::rename(src, dst)
            }
        },
        |src, dst| fs::rename(src, dst),
        |src, dst| fs::rename(src, dst),
    )
    .await;
    drop(guard);

    assert!(!outcome.updated);
    assert_eq!(outcome.reason, "session_revoked");
    assert_eq!(
        backup_attempts, 1,
        "cancel arriving during backup backoff sleep must prevent second backup attempt"
    );
    assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.1.0");
    assert!(!stage_dir.exists());

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn windows_sidecar_promotion_cancels_fresh_install_swap_during_sleep_without_retrying() {
    let dir = std::env::temp_dir().join(format!(
        "imcodes_win_promote_cancel_sleep_fresh_{}",
        Uuid::new_v4()
    ));
    let sidecar_root = dir.join("state").join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
    let dest_dir = sidecar_root.join("win32-x64");
    fs::create_dir_all(&sidecar_root).unwrap();
    assert!(!dest_dir.exists(), "fresh install must have no existing dest_dir");

    let stage_dir = windows_sidecar_stage_dir(&sidecar_root);
    fs::create_dir_all(&stage_dir).unwrap();
    fs::write(stage_dir.join("version.txt"), b"0.2.0").unwrap();
    let mut guard = StagingDirGuard::new(stage_dir.clone());
    let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cancelled_bg = cancelled.clone();
    let mut swap_attempts = 0usize;

    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(5)).await;
        cancelled_bg.store(true, std::sync::atomic::Ordering::SeqCst);
    });

    let outcome = promote_windows_stage_dir_with(
        &sidecar_root,
        &dest_dir,
        &stage_dir,
        &mut guard,
        None,
        "0.2.0",
        "sha-new",
        &[Duration::from_millis(40); 2],
        Some(&|| cancelled.load(std::sync::atomic::Ordering::SeqCst)),
        |src, dst| fs::rename(src, dst),
        |src, dst| {
            swap_attempts += 1;
            if swap_attempts == 1 {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "swap_locked",
                ))
            } else {
                fs::rename(src, dst)
            }
        },
        |src, dst| fs::rename(src, dst),
    )
    .await;
    drop(guard);

    assert!(!outcome.updated);
    assert_eq!(outcome.reason, "session_revoked");
    assert_eq!(
        swap_attempts, 1,
        "cancel arriving during fresh-install swap sleep must prevent second swap attempt"
    );
    assert!(!dest_dir.exists());
    assert!(!stage_dir.exists());

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn windows_install_timeout_exits_promptly_before_commit_critical_section() {
    let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let started = std::time::Instant::now();
    let res = run_with_worker_install_timeout(
        Duration::from_millis(10),
        Duration::from_secs(5),
        cancel_flag.clone(),
        async {
            tokio::time::sleep(Duration::from_secs(5)).await;
            WorkerInstallOutcome {
                updated: true,
                installed_version: Some("0.2.0".to_string()),
                target_version: Some("0.2.0".to_string()),
                artifact_sha256: None,
                reason: "updated".to_string(),
                install_error_code: None,
            }
        },
    )
    .await;
    assert!(res.is_err());
    assert!(cancel_flag.load(std::sync::atomic::Ordering::Acquire));
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "pre-commit timeout must exit promptly without waiting for commit grace"
    );
}
