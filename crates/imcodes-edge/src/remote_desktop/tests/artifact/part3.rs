#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use super::super::*;
#[allow(unused_imports)]
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[tokio::test]
async fn windows_install_timeout_completes_async_restore_retries_when_fired_mid_swap_sleep() {
    let dir = std::env::temp_dir().join(format!(
        "imcodes_win_timeout_mid_swap_{}",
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
    let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut backup_attempts = 0usize;
    let mut swap_attempts = 0usize;
    let mut restore_attempts = 0usize;

    let res = run_with_worker_install_timeout(
        Duration::from_millis(5),
        Duration::from_secs(2),
        cancel_flag.clone(),
        promote_windows_stage_dir_with(
            &sidecar_root,
            &dest_dir,
            &stage_dir,
            &mut guard,
            Some("0.1.0"),
            "0.2.0",
            "sha-new",
            &[Duration::from_millis(30)],
            Some(&|| cancel_flag.load(std::sync::atomic::Ordering::Acquire)),
            |src, dst| {
                backup_attempts += 1;
                fs::rename(src, dst)
            },
            |_src, _dst| {
                swap_attempts += 1;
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
                        "restore_locked_once",
                    ))
                } else {
                    fs::rename(src, dst)
                }
            },
        ),
    )
    .await;
    drop(guard);

    assert!(res.is_err());
    assert_eq!(backup_attempts, 1);
    assert_eq!(swap_attempts, 2);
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
async fn windows_install_timeout_completes_async_restore_retries_when_fired_mid_restore_sleep() {
    let dir = std::env::temp_dir().join(format!(
        "imcodes_win_timeout_mid_restore_{}",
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
    let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut backup_attempts = 0usize;
    let mut swap_attempts = 0usize;
    let mut restore_attempts = 0usize;

    let res = run_with_worker_install_timeout(
        Duration::from_millis(35),
        Duration::from_secs(2),
        cancel_flag.clone(),
        promote_windows_stage_dir_with(
            &sidecar_root,
            &dest_dir,
            &stage_dir,
            &mut guard,
            Some("0.1.0"),
            "0.2.0",
            "sha-new",
            &[Duration::from_millis(25), Duration::from_millis(25)],
            Some(&|| cancel_flag.load(std::sync::atomic::Ordering::Acquire)),
            |src, dst| {
                backup_attempts += 1;
                fs::rename(src, dst)
            },
            |_src, _dst| {
                swap_attempts += 1;
                Err(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "swap_non_transient",
                ))
            },
            |src, dst| {
                restore_attempts += 1;
                if restore_attempts <= 2 {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "restore_locked_twice",
                    ))
                } else {
                    fs::rename(src, dst)
                }
            },
        ),
    )
    .await;
    drop(guard);

    assert!(res.is_err());
    assert_eq!(backup_attempts, 1);
    assert_eq!(swap_attempts, 1);
    assert_eq!(restore_attempts, 3);
    assert_eq!(fs::read(dest_dir.join("version.txt")).unwrap(), b"0.1.0");
    assert!(!stage_dir.exists());
    assert!(fs::read_dir(&sidecar_root)
        .unwrap()
        .filter_map(|e| e.ok())
        .all(|e| !e.file_name().to_string_lossy().starts_with("win32-x64.bak-")));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn windows_install_timeout_retains_backup_on_permanent_restore_failure() {
    let dir = std::env::temp_dir().join(format!(
        "imcodes_win_timeout_perm_restore_{}",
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
    let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut restore_attempts = 0usize;

    let res = run_with_worker_install_timeout(
        Duration::from_millis(5),
        Duration::from_secs(2),
        cancel_flag.clone(),
        promote_windows_stage_dir_with(
            &sidecar_root,
            &dest_dir,
            &stage_dir,
            &mut guard,
            Some("0.1.0"),
            "0.2.0",
            "sha-new",
            &[Duration::from_millis(30)],
            Some(&|| cancel_flag.load(std::sync::atomic::Ordering::Acquire)),
            |src, dst| fs::rename(src, dst),
            |_src, _dst| {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "swap_locked",
                ))
            },
            |_src, _dst| {
                restore_attempts += 1;
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "restore_permanently_denied",
                ))
            },
        ),
    )
    .await;
    drop(guard);

    assert!(res.is_err());
    assert_eq!(restore_attempts, 2);
    assert!(!dest_dir.exists());
    assert!(!stage_dir.exists());
    let retained_backups: Vec<_> = fs::read_dir(&sidecar_root)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with("win32-x64.bak-"))
        .collect();
    assert_eq!(retained_backups.len(), 1);
    assert_eq!(
        fs::read(retained_backups[0].path().join("version.txt")).unwrap(),
        b"0.1.0"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn windows_worker_install_refuses_symlinked_dest_before_staging() {
    let dir = std::env::temp_dir().join(format!("imcodes_win_e2e_sym_{}", Uuid::new_v4()));
    let state_dir = dir.join("state");
    let sidecar = state_dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
    let outside = dir.join("outside");
    fs::create_dir_all(&sidecar).unwrap();
    fs::create_dir_all(&outside).unwrap();
    std::os::unix::fs::symlink(&outside, sidecar.join("win32-x64")).unwrap();

    let exe_bytes = b"MZ-fake".to_vec();
    let vd_bytes = b"PK-fake".to_vec();
    let manifest_bytes = serde_json::to_vec(&serde_json::json!({
        "manifestVersion": 2,
        "workerVersion": "0.2.0",
        "protocolVersion": 2,
        "ipcVersion": 1,
        "os": "win32",
        "arch": "x64",
        "fileName": REMOTE_DESKTOP_WIN_WORKER_FILENAME,
        "size": exe_bytes.len(),
        "sha256": sha256_hex(&exe_bytes),
        "authenticodeSignerSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "libwebrtcRevision": LIBWEBRTC_REVISION,
        "toolchain": {
            "msvc": "14.42",
            "windowsSdk": "10.0.22621.0",
            "cmake": "3.30.0",
            "ninja": "1.12.1",
            "depotTools": DEPOT_TOOLS_REVISION
        },
        "virtualDisplay": {
            "archiveFileName": REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
            "packageManifestFileName": REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME,
            "size": vd_bytes.len(),
            "sha256": sha256_hex(&vd_bytes),
        }
    }))
    .unwrap();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let (m, e, v) = (manifest_bytes.clone(), exe_bytes.clone(), vd_bytes.clone());
            tokio::spawn(async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first = req.lines().next().unwrap_or("");
                let body = if first.contains(ASSET_REMOTE_DESKTOP_WORKER_MANIFEST) {
                    m
                } else if first.contains(ASSET_REMOTE_DESKTOP_VIRTUAL_DISPLAY) {
                    v
                } else {
                    e
                };
                let sha = sha256_hex(&body);
                let hdr = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nx-imcodes-node-artifact-sha256: {sha}\r\nx-imcodes-node-artifact-size-bytes: {}\r\nx-imcodes-node-artifact-version: 0.2.0\r\nConnection: close\r\n\r\n",
                    body.len(),
                    body.len()
                );
                let _ = sock.write_all(hdr.as_bytes()).await;
                let _ = sock.write_all(&body).await;
            });
        }
    });

    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv-1".into(),
        server_url: format!("http://127.0.0.1:{port}"),
        node_id: Some("node-1".into()),
        token: "tok-1".into(),
        install_id: "inst-1".into(),
        abi_profile: "edge".into(),
        node_role: "controlled".into(),
        ref_name: None,
        display_name: None,
        enrolled_at: None,
        bound_user: None,
        claim_state: None,
    };
    let out = install_or_refresh_platform_worker_cancellable_for_target(
        &state_dir, &cred, None, "win", "x64", &|| false,
    )
    .await;
    srv.abort();
    assert!(!out.updated);
    assert_eq!(out.reason, "windows_worker_symlink_refused");
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(target_os = "macos")]
#[test]
fn macos_native_security_verifier_rejects_tampered_wrong_team_and_wrong_requirement() {
    let dir = std::env::temp_dir().join(format!("rd_mac_sec_native_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();

    // 1. Copy /usr/bin/true and tamper a byte -> Security.framework must fail closed.
    let tampered = dir.join("true_tampered");
    fs::copy("/usr/bin/true", &tampered).unwrap();
    let mut bytes = fs::read(&tampered).unwrap();
    let len = bytes.len();
    bytes[len - 1] ^= 0xff;
    fs::write(&tampered, &bytes).unwrap();
    let verifier = RealMacosCodeSignVerifier;
    assert!(verifier
        .verify_component(&tampered, REMOTE_DESKTOP_MACOS_TEAM_ID, "identifier \"com.apple.true\"")
        .is_err());

    // 2. Wrong designated requirement against real signed Apple binary -> rejected.
    let wrong_req_err = verifier
        .verify_component(
            Path::new("/usr/bin/true"),
            REMOTE_DESKTOP_MACOS_TEAM_ID,
            "identifier \"com.imcodes.nonexistent\"",
        )
        .unwrap_err();
    assert_eq!(wrong_req_err, "codesign_designated_requirement_mismatch");

    // 3. Valid Apple binary & matching identifier requirement, but missing/wrong TeamIdentifier -> rejected.
    let wrong_team_err = verifier
        .verify_component(
            Path::new("/usr/bin/true"),
            REMOTE_DESKTOP_MACOS_TEAM_ID,
            "identifier \"com.apple.true\"",
        )
        .unwrap_err();
    assert_eq!(wrong_team_err, "codesign_team_id_mismatch");

    // 4. Empty TeamIdentifier / requirement -> rejected immediately.
    assert_eq!(
        verifier
            .verify_component(Path::new("/usr/bin/true"), "", "identifier \"com.apple.true\"")
            .unwrap_err(),
        "codesign_team_id_mismatch"
    );
    assert_eq!(
        verifier
            .verify_component(Path::new("/usr/bin/true"), REMOTE_DESKTOP_MACOS_TEAM_ID, "  ")
            .unwrap_err(),
        "codesign_designated_requirement_mismatch"
    );

    // 5. Cancelled BoundedMacosCodeSignVerifier fails closed immediately.
    let cancelled = BoundedMacosCodeSignVerifier {
        cancel: WorkerInstallCancelContext::new(
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true)),
            None,
        ),
    };
    assert_eq!(
        cancelled
            .verify_component(
                Path::new("/usr/bin/true"),
                REMOTE_DESKTOP_MACOS_TEAM_ID,
                "identifier \"com.apple.true\"",
            )
            .unwrap_err(),
        "codesign_verify_timeout"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(target_os = "macos")]
#[test]
fn macos_native_security_verifier_verifies_all_universal_slices_and_rejects_single_slice_tampering()
{
    fn parse_fat_slices(bytes: &[u8]) -> Vec<(u32, usize, usize)> {
        assert!(bytes.len() >= 8);
        let magic = u32::from_be_bytes(bytes[0..4].try_into().unwrap());
        let nfat = u32::from_be_bytes(bytes[4..8].try_into().unwrap()) as usize;
        let mut slices = Vec::new();
        if magic == 0xcafebabe {
            for i in 0..nfat {
                let base = 8 + i * 20;
                let cputype = u32::from_be_bytes(bytes[base..base + 4].try_into().unwrap());
                let offset =
                    u32::from_be_bytes(bytes[base + 8..base + 12].try_into().unwrap()) as usize;
                let size =
                    u32::from_be_bytes(bytes[base + 12..base + 16].try_into().unwrap()) as usize;
                slices.push((cputype, offset, size));
            }
        } else if magic == 0xcafebabf {
            for i in 0..nfat {
                let base = 8 + i * 32;
                let cputype = u32::from_be_bytes(bytes[base..base + 4].try_into().unwrap());
                let offset =
                    u64::from_be_bytes(bytes[base + 8..base + 16].try_into().unwrap()) as usize;
                let size =
                    u64::from_be_bytes(bytes[base + 16..base + 24].try_into().unwrap()) as usize;
                slices.push((cputype, offset, size));
            }
        } else {
            panic!("expected universal Mach-O fat binary, got magic {magic:#x}");
        }
        slices
    }

    let dir = std::env::temp_dir().join(format!("rd_mac_uni_sec_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();

    let original_bytes = fs::read("/usr/bin/true").unwrap();
    let slices = parse_fat_slices(&original_bytes);
    assert!(
        slices.len() >= 2,
        "expected multi-arch universal /usr/bin/true, found {} slices",
        slices.len()
    );
    assert!(
        slices.iter().any(|(cpu, _, _)| *cpu == 0x01000007),
        "expected x86_64 slice in /usr/bin/true"
    );
    assert!(
        slices.iter().any(|(cpu, _, _)| *cpu == 0x0100000c),
        "expected arm64 slice in /usr/bin/true"
    );

    // 1. Untampered copied universal binary must PASS signature + designated requirement first.
    let clean_copy = dir.join("true_clean");
    fs::write(&clean_copy, &original_bytes).unwrap();
    assert_eq!(
        macos_security_native::verify_component_with_team_policy(
            &clean_copy,
            None,
            "identifier \"com.apple.true\"",
        ),
        Ok(()),
        "untampered universal binary must verify cleanly before single-slice tamper tests"
    );

    // 2. Tampering a hashed code-directory byte (offset + 0x200 inside page 0 __TEXT)
    // of EACH architecture slice individually (including non-host slices) must fail.
    for (idx, (cputype, offset, size)) in slices.iter().enumerate() {
        assert!(*size > 0x200 && offset + size <= original_bytes.len());
        let mut tampered = original_bytes.clone();
        let tamper_pos = offset + 0x200;
        tampered[tamper_pos] ^= 0xff;
        let tampered_path = dir.join(format!("true_tampered_slice_{idx}_{cputype:#x}"));
        fs::write(&tampered_path, &tampered).unwrap();
        let err = macos_security_native::verify_component_with_team_policy(
            &tampered_path,
            None,
            "identifier \"com.apple.true\"",
        )
        .expect_err("single-slice tampering must be rejected by kSecCSCheckAllArchitectures");
        assert!(
            err.starts_with("codesign_verify_failed:"),
            "slice {idx} ({cputype:#x}) tamper should fail signature check, got {err}"
        );
    }

    // 3. Real wrong TeamIdentifier + wrong designated requirement checks against untampered universal copy.
    let wrong_team = RealMacosCodeSignVerifier
        .verify_component(&clean_copy, "WRONGTEAM9", "identifier \"com.apple.true\"")
        .unwrap_err();
    assert_eq!(wrong_team, "codesign_team_id_mismatch");

    let wrong_req = RealMacosCodeSignVerifier
        .verify_component(&clean_copy, REMOTE_DESKTOP_MACOS_TEAM_ID, "identifier \"com.imcodes.wrong\"")
        .unwrap_err();
    assert_eq!(wrong_req, "codesign_designated_requirement_mismatch");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn bounded_native_verify_keeps_staging_dir_until_late_probe_exits_and_never_runs_ps_fallback() {
    let dir = std::env::temp_dir().join(format!("rd_bounded_native_{}", Uuid::new_v4()));
    let mac_stage = dir.join("mac_stage");
    fs::create_dir_all(&mac_stage).unwrap();
    fs::write(mac_stage.join("dummy"), b"hello").unwrap();

    let mac_guard = StagingDirGuard::new(mac_stage.clone());
    let (tx, rx) = std::sync::mpsc::channel();
    let started = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let started_c = std::sync::Arc::clone(&started);
    let cancel_ctx = WorkerInstallCancelContext::new(
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        Some(std::time::Instant::now() + Duration::from_millis(60)),
    );
    let verifier = BoundedMacosCodeSignVerifier { cancel: cancel_ctx };

    let start = std::time::Instant::now();
    let err = verifier
        .verify_component_bounded_with(
            &mac_stage.join("dummy"),
            "TEAMID1234",
            "identifier \"test\"",
            Some(mac_guard.clone()),
            move |_, _, _| {
                started_c.store(true, std::sync::atomic::Ordering::Release);
                let _ = rx.recv_timeout(Duration::from_secs(2));
                Ok(())
            },
        )
        .unwrap_err();
    assert_eq!(err, "codesign_verify_timeout");
    assert!(start.elapsed() < Duration::from_millis(500));
    assert!(started.load(std::sync::atomic::Ordering::Acquire));
    assert!(
        mac_stage.exists(),
        "staging dir must remain while detached native probe is still running"
    );
    drop(mac_guard);
    assert!(
        mac_stage.exists(),
        "staging dir must still exist after caller drops its guard clone"
    );
    let _ = tx.send(());
    let wait_deadline = std::time::Instant::now() + Duration::from_secs(2);
    while mac_stage.exists() && std::time::Instant::now() < wait_deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        !mac_stage.exists(),
        "staging dir must be deleted once late native probe releases its StagingDirGuard"
    );

    // Windows native verifier: timeout + mid-flight UntrustedRoot MUST NOT trigger PowerShell fallback.
    let win_stage = dir.join("win_stage");
    fs::create_dir_all(&win_stage).unwrap();
    let fake_exe = win_stage.join("imcodes-remote-desktop.exe");
    write_test_pe_with_pkcs_stub(&fake_exe);

    let pin = "5aedf20057238b95a27f714a1c8d7b038f42a0233189625d2f2c1fa251870b9a";
    let ps_called = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let ps_called_c = std::sync::Arc::clone(&ps_called);
    let win_guard = StagingDirGuard::new(win_stage.clone());
    let (wtx, wrx) = std::sync::mpsc::channel();
    let win_cancel = WorkerInstallCancelContext::new(
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        Some(std::time::Instant::now() + Duration::from_millis(60)),
    );
    let win_verifier = BoundedWindowsAuthenticodeVerifier { cancel: win_cancel };
    let werr = win_verifier
        .verify_bounded_with(
            &fake_exe,
            pin,
            Some(pin),
            Some(win_guard.clone()),
            move |_, _| {
                let _ = wrx.recv_timeout(Duration::from_secs(2));
                crate::upgrade::NativeWvtOutcome::UntrustedRoot
            },
            |_| {
                ps_called_c.store(true, std::sync::atomic::Ordering::Release);
                Ok(())
            },
        )
        .unwrap_err();
    assert_eq!(werr, "authenticode_timeout");
    assert!(win_stage.exists());
    drop(win_guard);
    let _ = wtx.send(());
    let wait_deadline = std::time::Instant::now() + Duration::from_secs(2);
    while win_stage.exists() && std::time::Instant::now() < wait_deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(!win_stage.exists());
    assert!(
        !ps_called.load(std::sync::atomic::Ordering::Acquire),
        "late UntrustedRoot after timeout must never fall back to PowerShell"
    );

    // Even if native_probe completes with UntrustedRoot on the exact tick cancel flips true,
    // the post-wait cancel re-check must abort before invoking PowerShell anchor fallback.
    let fake_exe_race = dir.join("imcodes-remote-desktop-race.exe");
    write_test_pe_with_pkcs_stub(&fake_exe_race);
    let flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag_in_probe = std::sync::Arc::clone(&flag);
    let ps_called_race = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let ps_called_race_c = std::sync::Arc::clone(&ps_called_race);
    let race_verifier = BoundedWindowsAuthenticodeVerifier {
        cancel: WorkerInstallCancelContext::new(flag, None),
    };
    let race_err = race_verifier
        .verify_bounded_with(
            &fake_exe_race,
            pin,
            Some(pin),
            None,
            move |_, _| {
                flag_in_probe.store(true, std::sync::atomic::Ordering::Release);
                crate::upgrade::NativeWvtOutcome::UntrustedRoot
            },
            |_| {
                ps_called_race_c.store(true, std::sync::atomic::Ordering::Release);
                Ok(())
            },
        )
        .unwrap_err();
    assert_eq!(race_err, "authenticode_timeout");
    assert!(!ps_called_race.load(std::sync::atomic::Ordering::Acquire));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn run_cancellable_stage_aborts_promptly_on_origin_revoke_while_probe_unblocks() {
    let external = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cancel_ctx = WorkerInstallCancelContext::new(std::sync::Arc::clone(&external), None);
    let revoked = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let revoked_check = std::sync::Arc::clone(&revoked);

    let dir = std::env::temp_dir().join(format!("rd_cancellable_stage_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let guard = StagingDirGuard::new(dir.clone());
    let (tx, rx) = std::sync::mpsc::channel();
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();

    let guard_in_task = guard.clone();
    let handle = tokio::task::spawn_blocking(move || {
        {
            let _g = guard_in_task;
            let _ = rx.recv_timeout(Duration::from_secs(10));
        }
        let _ = done_tx.send(());
        Ok::<_, ()>(())
    });
    drop(guard);

    let trigger = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(40)).await;
        revoked.store(true, std::sync::atomic::Ordering::Release);
    });

    let start = std::time::Instant::now();
    let out = run_cancellable_stage(
        &cancel_ctx,
        &|| revoked_check.load(std::sync::atomic::Ordering::Acquire),
        handle,
    )
    .await;
    trigger.await.unwrap();
    assert!(out.is_none());
    assert!(
        start.elapsed() < Duration::from_millis(1000),
        "origin revoke must exit staging wait promptly, took {:?}",
        start.elapsed()
    );
    assert!(external.load(std::sync::atomic::Ordering::Acquire));
    assert!(dir.exists(), "detached task must keep dir until unblock");

    let _ = tx.send(());
    tokio::time::timeout(Duration::from_secs(10), done_rx)
        .await
        .expect("detached blocking task must finish cleanup within timeout")
        .expect("detached blocking task must send done signal");
    let wait_deadline = std::time::Instant::now() + Duration::from_secs(2);
    while dir.exists() && std::time::Instant::now() < wait_deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(!dir.exists());
}

#[test]
fn bounded_native_verify_caps_saturated_limiter_wait_rejects_expired_results_and_inherits_ps_budget()
{
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    let dir = std::env::temp_dir().join(format!("rd_bounded_limiter_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let fake_exe = dir.join("imcodes-remote-desktop.exe");
    write_test_pe_with_pkcs_stub(&fake_exe);
    let pin = "5aedf20057238b95a27f714a1c8d7b038f42a0233189625d2f2c1fa251870b9a";

    // 1. Saturated limiter + cancel.deadline == None (`never()`): waits for permit at most `cap`,
    // times out before late permit release (220ms), and never launches probe or PS fallback.
    let limiter = NativeVerifyLimiter::with_limit(2);
    let p1 = limiter
        .acquire(&WorkerInstallCancelContext::never().with_capped_deadline(Duration::from_secs(1)), "t")
        .unwrap();
    let p2 = limiter
        .acquire(&WorkerInstallCancelContext::never().with_capped_deadline(Duration::from_secs(1)), "t")
        .unwrap();
    let releaser = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(350));
        drop(p1);
        drop(p2);
    });

    let win_probe_calls = std::sync::Arc::new(AtomicUsize::new(0));
    let win_ps_calls = std::sync::Arc::new(AtomicUsize::new(0));
    let win_verifier = BoundedWindowsAuthenticodeVerifier {
        cancel: WorkerInstallCancelContext::never(),
    };
    let win_probe_c = std::sync::Arc::clone(&win_probe_calls);
    let win_ps_c = std::sync::Arc::clone(&win_ps_calls);
    let start = std::time::Instant::now();
    let win_err = win_verifier
        .verify_bounded_with_cap_and_limiter(
            &fake_exe,
            pin,
            Some(pin),
            Duration::from_millis(40),
            &limiter,
            None,
            move |_, _| {
                win_probe_c.fetch_add(1, Ordering::AcqRel);
                crate::upgrade::NativeWvtOutcome::Verified
            },
            move |_| {
                win_ps_c.fetch_add(1, Ordering::AcqRel);
                Ok(())
            },
        )
        .unwrap_err();
    let win_elapsed = start.elapsed();
    assert_eq!(win_err, "authenticode_timeout");
    assert!(
        win_elapsed < Duration::from_millis(280),
        "saturated wait must time out near 40ms cap (before 350ms release), took {win_elapsed:?}"
    );
    assert_eq!(win_probe_calls.load(Ordering::Acquire), 0);
    assert_eq!(win_ps_calls.load(Ordering::Acquire), 0);
    releaser.join().unwrap();

    // macOS saturated limiter case under `never()`:
    let mac_limiter = NativeVerifyLimiter::with_limit(2);
    let mp1 = mac_limiter
        .acquire(&WorkerInstallCancelContext::never().with_capped_deadline(Duration::from_secs(1)), "t")
        .unwrap();
    let mp2 = mac_limiter
        .acquire(&WorkerInstallCancelContext::never().with_capped_deadline(Duration::from_secs(1)), "t")
        .unwrap();
    let mac_releaser = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(350));
        drop(mp1);
        drop(mp2);
    });
    let mac_probe_calls = std::sync::Arc::new(AtomicUsize::new(0));
    let mac_probe_c = std::sync::Arc::clone(&mac_probe_calls);
    let mac_verifier = BoundedMacosCodeSignVerifier {
        cancel: WorkerInstallCancelContext::never(),
    };
    let mac_start = std::time::Instant::now();
    let mac_err = mac_verifier
        .verify_component_bounded_with_cap_and_limiter(
            &dir,
            "TEAMID1234",
            "identifier \"test\"",
            Duration::from_millis(40),
            &mac_limiter,
            None,
            move |_, _, _| {
                mac_probe_c.fetch_add(1, Ordering::AcqRel);
                Ok(())
            },
        )
        .unwrap_err();
    let mac_elapsed = mac_start.elapsed();
    assert_eq!(mac_err, "codesign_verify_timeout");
    assert!(
        mac_elapsed < Duration::from_millis(280),
        "macOS saturated wait must time out near 40ms cap (before 350ms release), took {mac_elapsed:?}"
    );
    assert_eq!(mac_probe_calls.load(Ordering::Acquire), 0);
    mac_releaser.join().unwrap();

    // 2. Early-release success control for both Windows and macOS limiters:
    let ep1 = limiter
        .acquire(&WorkerInstallCancelContext::never().with_capped_deadline(Duration::from_secs(1)), "t")
        .unwrap();
    let ep2 = limiter
        .acquire(&WorkerInstallCancelContext::never().with_capped_deadline(Duration::from_secs(1)), "t")
        .unwrap();
    let early_rel = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(20));
        drop(ep1);
        drop(ep2);
    });
    let early_win_calls = std::sync::Arc::new(AtomicUsize::new(0));
    let early_win_c = std::sync::Arc::clone(&early_win_calls);
    win_verifier
        .verify_bounded_with_cap_and_limiter(
            &fake_exe,
            pin,
            Some(pin),
            Duration::from_millis(600),
            &limiter,
            None,
            move |_, _| {
                early_win_c.fetch_add(1, Ordering::AcqRel);
                crate::upgrade::NativeWvtOutcome::Verified
            },
            |_| Ok(()),
        )
        .unwrap();
    assert_eq!(early_win_calls.load(Ordering::Acquire), 1);
    early_rel.join().unwrap();

    let mep1 = mac_limiter
        .acquire(&WorkerInstallCancelContext::never().with_capped_deadline(Duration::from_secs(1)), "t")
        .unwrap();
    let mac_early_rel = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(20));
        drop(mep1);
    });
    let early_mac_calls = std::sync::Arc::new(AtomicUsize::new(0));
    let early_mac_c = std::sync::Arc::clone(&early_mac_calls);
    mac_verifier
        .verify_component_bounded_with_cap_and_limiter(
            &dir,
            "TEAMID1234",
            "identifier \"test\"",
            Duration::from_millis(600),
            &mac_limiter,
            None,
            move |_, _, _| {
                early_mac_c.fetch_add(1, Ordering::AcqRel);
                Ok(())
            },
        )
        .unwrap();
    assert_eq!(early_mac_calls.load(Ordering::Acquire), 1);
    mac_early_rel.join().unwrap();

    // 3. Expired result is never accepted even if probe finishes after `cap`:
    let expired_ctx = WorkerInstallCancelContext::never().with_capped_deadline(Duration::from_millis(25));
    let expired_err = run_bounded_native_verify_with_limiter_and_ctx(
        &limiter,
        &expired_ctx,
        "codesign_verify_timeout",
        None,
        || {
            std::thread::sleep(Duration::from_millis(80));
            Ok(42usize)
        },
    )
    .unwrap_err();
    assert_eq!(expired_err, "codesign_verify_timeout");

    // 4. Windows PS anchor fallback inherits remaining local capped budget AND parent cancel flags:
    let parent_flag = std::sync::Arc::new(AtomicBool::new(false));
    let parent_ctx = WorkerInstallCancelContext::new(std::sync::Arc::clone(&parent_flag), None);
    let (child_ctx, _scope_guard) = parent_ctx.child_scope();
    let child_verifier = BoundedWindowsAuthenticodeVerifier {
        cancel: child_ctx.clone(),
    };
    let ps_saw_bounded = std::sync::Arc::new(AtomicBool::new(false));
    let ps_saw_c = std::sync::Arc::clone(&ps_saw_bounded);
    let entry = std::time::Instant::now();
    child_verifier
        .verify_bounded_with_cap_and_limiter(
            &fake_exe,
            pin,
            Some(pin),
            Duration::from_millis(400),
            &limiter,
            None,
            move |_, _| {
                std::thread::sleep(Duration::from_millis(45));
                crate::upgrade::NativeWvtOutcome::UntrustedRoot
            },
            move |ps_cancel| {
                let has_tight_deadline = ps_cancel
                    .deadline
                    .map(|d| d <= entry + Duration::from_millis(420))
                    .unwrap_or(false);
                let rem = ps_cancel
                    .remaining_timeout(Duration::from_secs(30))
                    .unwrap_or(Duration::ZERO);
                let not_cancelled_yet = !ps_cancel.is_cancelled();
                ps_saw_c.store(
                    has_tight_deadline
                        && rem > Duration::ZERO
                        && rem <= Duration::from_millis(365)
                        && not_cancelled_yet,
                    Ordering::Release,
                );
                Ok(())
            },
        )
        .unwrap();
    assert!(
        ps_saw_bounded.load(Ordering::Acquire),
        "PowerShell anchor fallback must inherit shrunk local capped deadline from verify start"
    );

    // Parent cancel flag must propagate into ps_cancel passed to PowerShell anchor fallback:
    let pflag2 = std::sync::Arc::new(AtomicBool::new(false));
    let (child2, _sg2) = WorkerInstallCancelContext::new(std::sync::Arc::clone(&pflag2), None)
        .child_scope();
    let v2 = BoundedWindowsAuthenticodeVerifier { cancel: child2 };
    let parent_propagated = std::sync::Arc::new(AtomicBool::new(false));
    let pp_c = std::sync::Arc::clone(&parent_propagated);
    let err_parent = v2
        .verify_bounded_with_cap_and_limiter(
            &fake_exe,
            pin,
            Some(pin),
            Duration::from_millis(300),
            &limiter,
            None,
            |_, _| crate::upgrade::NativeWvtOutcome::UntrustedRoot,
            move |ps_cancel| {
                pflag2.store(true, Ordering::Release);
                pp_c.store(ps_cancel.is_cancelled(), Ordering::Release);
                Ok(())
            },
        )
        .unwrap_err();
    assert_eq!(err_parent, "authenticode_timeout");
    assert!(parent_propagated.load(Ordering::Acquire));

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(target_os = "macos")]
#[ignore]
#[test]
fn macos_native_security_vs_codesign_benchmark() {
    let dir = std::env::temp_dir().join(format!("rd_mac_bench_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let cancel = WorkerInstallCancelContext::never();
    let timeout = Duration::from_secs(30);
    let prog = std::ffi::OsStr::new("/usr/bin/codesign");

    let bench_target = |label: &str, path_native: &Path, path_cli: &Path, team_id: Option<&str>, req: &str| {
        let run_native = || -> Result<(), String> {
            if let Some(tid) = team_id {
                RealMacosCodeSignVerifier.verify_component(path_native, tid, req)
            } else {
                macos_security_native::verify_component_with_team_policy(path_native, None, req)
            }
        };
        let run_cli = || -> Result<(), String> {
            let _ = run_codesign_step(
                prog,
                &[std::ffi::OsStr::new("--verify"), std::ffi::OsStr::new("--strict"), path_cli.as_os_str()],
                timeout,
                "verify",
                &cancel,
            )?;
            let req_text = run_codesign_step(
                prog,
                &[std::ffi::OsStr::new("-d"), std::ffi::OsStr::new("-r-"), path_cli.as_os_str()],
                timeout,
                "req",
                &cancel,
            )?;
            if !req_text.contains(req) {
                return Err("codesign_designated_requirement_mismatch".to_string());
            }
            let dv_text = run_codesign_step(
                prog,
                &[std::ffi::OsStr::new("-dvv"), path_cli.as_os_str()],
                timeout,
                "dv",
                &cancel,
            )?;
            if let Some(tid) = team_id {
                let expected_team_line = format!("TeamIdentifier={tid}");
                if !dv_text.lines().any(|l| l.trim() == expected_team_line) {
                    return Err("codesign_team_id_mismatch".to_string());
                }
            }
            Ok(())
        };

        let t0 = std::time::Instant::now();
        run_native().unwrap_or_else(|e| panic!("native bench failed on {label}: {e}"));
        let native_cold_ms = t0.elapsed().as_secs_f64() * 1000.0;

        let mut native_warm = Vec::new();
        for _ in 0..3 {
            let t = std::time::Instant::now();
            run_native().unwrap();
            native_warm.push(t.elapsed().as_secs_f64() * 1000.0);
        }
        let native_warm_avg = native_warm.iter().sum::<f64>() / native_warm.len() as f64;

        let tc0 = std::time::Instant::now();
        run_cli().unwrap_or_else(|e| panic!("cli bench failed on {label}: {e}"));
        let cli_cold_ms = tc0.elapsed().as_secs_f64() * 1000.0;

        let mut cli_warm = Vec::new();
        for _ in 0..3 {
            let t = std::time::Instant::now();
            run_cli().unwrap();
            cli_warm.push(t.elapsed().as_secs_f64() * 1000.0);
        }
        let cli_warm_avg = cli_warm.iter().sum::<f64>() / cli_warm.len() as f64;

        eprintln!(
            "MAC_BENCH_RUST_VS_CLI: target={label} rust_cold_ms={native_cold_ms:.3} rust_warm_avg_ms={native_warm_avg:.3} cli_cold_ms={cli_cold_ms:.3} cli_warm_avg_ms={cli_warm_avg:.3} speedup_cold={:.2}x speedup_warm={:.2}x",
            cli_cold_ms / native_cold_ms.max(0.001),
            cli_warm_avg / native_warm_avg.max(0.001)
        );
    };

    // 1. Universal single binary (/usr/bin/true copied cleanly for independent cold runs)
    let bin_n = dir.join("true_native");
    let bin_c = dir.join("true_cli");
    fs::copy("/usr/bin/true", &bin_n).unwrap();
    fs::copy("/usr/bin/true", &bin_c).unwrap();
    bench_target("universal_bin_true", &bin_n, &bin_c, None, "identifier \"com.apple.true\"");

    // 2. 4-component cold & warm comparison (mirrors macos-component-set 4 artifacts)
    let mut comp_native = Vec::new();
    let mut comp_cli = Vec::new();
    for i in 0..4 {
        let np = dir.join(format!("comp_n_{i}"));
        let cp = dir.join(format!("comp_c_{i}"));
        fs::copy("/usr/bin/true", &np).unwrap();
        fs::copy("/usr/bin/true", &cp).unwrap();
        comp_native.push(np);
        comp_cli.push(cp);
    }
    let t_set_n0 = std::time::Instant::now();
    for p in &comp_native {
        macos_security_native::verify_component_with_team_policy(p, None, "identifier \"com.apple.true\"").unwrap();
    }
    let set_native_cold_ms = t_set_n0.elapsed().as_secs_f64() * 1000.0;
    let t_set_n1 = std::time::Instant::now();
    for p in &comp_native {
        macos_security_native::verify_component_with_team_policy(p, None, "identifier \"com.apple.true\"").unwrap();
    }
    let set_native_warm_ms = t_set_n1.elapsed().as_secs_f64() * 1000.0;
    let t_set_c0 = std::time::Instant::now();
    for p in &comp_cli {
        let _ = run_codesign_step(prog, &[std::ffi::OsStr::new("--verify"), std::ffi::OsStr::new("--strict"), p.as_os_str()], timeout, "verify", &cancel).unwrap();
        let _ = run_codesign_step(prog, &[std::ffi::OsStr::new("-d"), std::ffi::OsStr::new("-r-"), p.as_os_str()], timeout, "req", &cancel).unwrap();
        let _ = run_codesign_step(prog, &[std::ffi::OsStr::new("-dvv"), p.as_os_str()], timeout, "dv", &cancel).unwrap();
    }
    let set_cli_cold_ms = t_set_c0.elapsed().as_secs_f64() * 1000.0;
    let t_set_c1 = std::time::Instant::now();
    for p in &comp_cli {
        let _ = run_codesign_step(prog, &[std::ffi::OsStr::new("--verify"), std::ffi::OsStr::new("--strict"), p.as_os_str()], timeout, "verify", &cancel).unwrap();
        let _ = run_codesign_step(prog, &[std::ffi::OsStr::new("-d"), std::ffi::OsStr::new("-r-"), p.as_os_str()], timeout, "req", &cancel).unwrap();
        let _ = run_codesign_step(prog, &[std::ffi::OsStr::new("-dvv"), p.as_os_str()], timeout, "dv", &cancel).unwrap();
    }
    let set_cli_warm_ms = t_set_c1.elapsed().as_secs_f64() * 1000.0;
    eprintln!(
        "MAC_BENCH_RUST_VS_CLI: target=4_universal_components rust_cold_ms={set_native_cold_ms:.3} rust_warm_avg_ms={set_native_warm_ms:.3} cli_cold_ms={set_cli_cold_ms:.3} cli_warm_avg_ms={set_cli_warm_ms:.3} speedup_cold={:.2}x speedup_warm={:.2}x",
        set_cli_cold_ms / set_native_cold_ms.max(0.001),
        set_cli_warm_ms / set_native_warm_ms.max(0.001)
    );

    // 3. Real signed .app bundle read-only check (avoids SIP xattr failure on copied /System bundles)
    let calc = Path::new("/System/Applications/Calculator.app");
    if calc.is_dir() {
        bench_target("apple_app_calculator_ro", calc, calc, None, "identifier \"com.apple.calculator\"");
    }

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn linux_same_version_changed_sha_reinstalls_and_then_converges_on_worker_current() {
    struct AllowAllLinuxLibs;
    impl LinuxSharedLibVerifier for AllowAllLinuxLibs {
        fn verify(&self, _bin_path: &Path) -> Result<(), String> {
            Ok(())
        }
    }

    let dir = std::env::temp_dir().join(format!("rd_lin_same_ver_sha_{}", Uuid::new_v4()));
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();

    let make_manifest = |version: &str, bytes: &[u8]| -> Vec<u8> {
        let sha = sha256_hex(bytes);
        serde_json::to_vec(&serde_json::json!({
            "schemaVersion": 1,
            "artifact": {
                "fileName": REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
                "os": "linux",
                "arch": "x64",
                "size": bytes.len(),
                "sha256": sha,
            },
            "build": { "source": "test", "version": version }
        }))
        .unwrap()
    };

    let bin_a = b"linux-worker-1.0.0-build-a".to_vec();
    let sha_a = sha256_hex(&bin_a);
    let man_a = make_manifest("1.0.0", &bin_a);

    let bin_b = b"linux-worker-1.0.0-build-b-rebuilt".to_vec();
    let sha_b = sha256_hex(&bin_b);
    let man_b = make_manifest("1.0.0", &bin_b);

    let current_bin = std::sync::Arc::new(std::sync::Mutex::new((bin_a.clone(), man_a.clone())));
    let bin_downloads = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let bin_downloads_srv = std::sync::Arc::clone(&bin_downloads);
    let cur_srv = std::sync::Arc::clone(&current_bin);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let cur = std::sync::Arc::clone(&cur_srv);
            let dl_cnt = std::sync::Arc::clone(&bin_downloads_srv);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first = req.lines().next().unwrap_or("");
                let (b, m) = {
                    let g = cur.lock().unwrap();
                    g.clone()
                };
                let body = if first.contains(ASSET_REMOTE_DESKTOP_WORKER_MANIFEST) {
                    m
                } else {
                    dl_cnt.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                    b
                };
                let sha = sha256_hex(&body);
                let hdr = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nx-imcodes-node-artifact-sha256: {sha}\r\nx-imcodes-node-artifact-size-bytes: {}\r\nx-imcodes-node-artifact-version: 1.0.0\r\nConnection: close\r\n\r\n",
                    body.len(),
                    body.len()
                );
                let _ = sock.write_all(hdr.as_bytes()).await;
                let _ = sock.write_all(&body).await;
            });
        }
    });

    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv-lin-sha".into(),
        server_url: format!("http://127.0.0.1:{port}"),
        node_id: Some("1234567890".into()),
        token: "tok".into(),
        install_id: "inst".into(),
        abi_profile: "edge".into(),
        node_role: "controlled".into(),
        ref_name: None,
        display_name: None,
        enrolled_at: None,
        bound_user: None,
        claim_state: None,
    };
    let verifier = AllowAllLinuxLibs;

    // 1. Fresh install of 1.0.0 (SHA A)
    let o1 = install_or_refresh_platform_worker_core(
        &state_dir,
        &cred,
        None,
        None,
        "linux",
        "x64",
        &|| false,
        Some(&verifier),
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        None,
    )
    .await;
    assert!(o1.updated);
    assert_eq!(o1.artifact_sha256.as_deref(), Some(sha_a.as_str()));
    assert_eq!(bin_downloads.load(std::sync::atomic::Ordering::Acquire), 1);

    // 2. Same version AND same SHA -> worker_current without downloading binary
    let o2 = install_or_refresh_platform_worker_core(
        &state_dir,
        &cred,
        Some("1.0.0"),
        Some(&sha_a),
        "linux",
        "x64",
        &|| false,
        Some(&verifier),
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        None,
    )
    .await;
    assert!(!o2.updated);
    assert_eq!(o2.reason, "worker_current");
    assert_eq!(o2.artifact_sha256.as_deref(), Some(sha_a.as_str()));
    assert_eq!(bin_downloads.load(std::sync::atomic::Ordering::Acquire), 1);

    // 3. Republish 1.0.0 with SHA B != SHA A (same version string!) -> MUST download & install B!
    *current_bin.lock().unwrap() = (bin_b.clone(), man_b);
    let o3 = install_or_refresh_platform_worker_core(
        &state_dir,
        &cred,
        Some("1.0.0"),
        Some(&sha_a),
        "linux",
        "x64",
        &|| false,
        Some(&verifier),
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        None,
    )
    .await;
    assert!(o3.updated, "same-version rebuild must update binary: {o3:?}");
    assert_eq!(o3.reason, "updated");
    assert_eq!(o3.artifact_sha256.as_deref(), Some(sha_b.as_str()));
    assert_eq!(bin_downloads.load(std::sync::atomic::Ordering::Acquire), 2);
    let installed_bin = state_dir
        .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
        .join(REMOTE_DESKTOP_LINUX_PLATFORM_DIR)
        .join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME);
    assert_eq!(fs::read(&installed_bin).unwrap(), bin_b);

    // 4. Subsequent check with SHA B -> worker_current
    let o4 = install_or_refresh_platform_worker_core(
        &state_dir,
        &cred,
        Some("1.0.0"),
        Some(&sha_b),
        "linux",
        "x64",
        &|| false,
        Some(&verifier),
        std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        None,
    )
    .await;
    assert!(!o4.updated);
    assert_eq!(o4.reason, "worker_current");
    assert_eq!(o4.artifact_sha256.as_deref(), Some(sha_b.as_str()));
    assert_eq!(bin_downloads.load(std::sync::atomic::Ordering::Acquire), 2);

    srv.abort();
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn windows_same_version_changed_sha_refuses_worker_current_and_requests_download() {
    let dir = std::env::temp_dir().join(format!("rd_win_same_ver_sha_{}", Uuid::new_v4()));
    let state_dir = dir.join("state");
    let win_dir = state_dir
        .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
        .join("win32-x64");
    fs::create_dir_all(&win_dir).unwrap();

    let make_win_manifest = |version: &str, exe: &[u8], vd: &[u8]| -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "manifestVersion": 2,
            "workerVersion": version,
            "protocolVersion": REMOTE_DESKTOP_PROTOCOL_VERSION,
            "ipcVersion": REMOTE_DESKTOP_WORKER_IPC_VERSION,
            "os": "win32",
            "arch": "x64",
            "fileName": REMOTE_DESKTOP_WIN_WORKER_FILENAME,
            "size": exe.len(),
            "sha256": sha256_hex(exe),
            "authenticodeSignerSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "libwebrtcRevision": LIBWEBRTC_REVISION,
            "virtualDisplay": {
                "archiveFileName": REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
                "packageManifestFileName": REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME,
                "size": vd.len(),
                "sha256": sha256_hex(vd),
            },
            "toolchain": {
                "msvc": "14.42",
                "windowsSdk": "10.0.22621.0",
                "cmake": "3.30.0",
                "ninja": "1.12.1",
                "depotTools": DEPOT_TOOLS_REVISION,
            }
        }))
        .unwrap()
    };

    let exe_a = b"win-exe-1.0.0-a".to_vec();
    let vd_a = b"win-vd-1.0.0-a".to_vec();
    let sha_a = sha256_hex(&exe_a);
    let man_a = make_win_manifest("1.0.0", &exe_a, &vd_a);
    let manifest_name = format!(
        "{REMOTE_DESKTOP_WIN_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
    );
    fs::write(win_dir.join(REMOTE_DESKTOP_WIN_WORKER_FILENAME), &exe_a).unwrap();
    fs::write(win_dir.join(REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME), &vd_a).unwrap();
    fs::write(win_dir.join(&manifest_name), &man_a).unwrap();

    let exe_b = b"win-exe-1.0.0-b-rebuilt".to_vec();
    let man_b = make_win_manifest("1.0.0", &exe_b, &vd_a);

    let current_remote = std::sync::Arc::new(std::sync::Mutex::new((exe_a.clone(), man_a.clone())));
    let exe_downloads = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let exe_downloads_srv = std::sync::Arc::clone(&exe_downloads);
    let cur_srv = std::sync::Arc::clone(&current_remote);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let cur = std::sync::Arc::clone(&cur_srv);
            let dl_cnt = std::sync::Arc::clone(&exe_downloads_srv);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first = req.lines().next().unwrap_or("");
                let (exe, man) = {
                    let g = cur.lock().unwrap();
                    g.clone()
                };
                let body = if first.contains(ASSET_REMOTE_DESKTOP_WORKER_MANIFEST) {
                    man
                } else if first.contains(ASSET_REMOTE_DESKTOP_VIRTUAL_DISPLAY) {
                    b"win-vd-1.0.0-a".to_vec()
                } else {
                    dl_cnt.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                    exe
                };
                let sha = sha256_hex(&body);
                let hdr = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nx-imcodes-node-artifact-sha256: {sha}\r\nx-imcodes-node-artifact-size-bytes: {}\r\nx-imcodes-node-artifact-version: 1.0.0\r\nConnection: close\r\n\r\n",
                    body.len(),
                    body.len()
                );
                let _ = sock.write_all(hdr.as_bytes()).await;
                let _ = sock.write_all(&body).await;
            });
        }
    });

    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv-win-sha".into(),
        server_url: format!("http://127.0.0.1:{port}"),
        node_id: Some("1234567890".into()),
        token: "tok".into(),
        install_id: "inst".into(),
        abi_profile: "edge".into(),
        node_role: "controlled".into(),
        ref_name: None,
        display_name: None,
        enrolled_at: None,
        bound_user: None,
        claim_state: None,
    };

    // 1. Matching local SHA A and remote SHA A -> worker_current with zero exe download
    let same = install_or_refresh_platform_worker_cancellable_for_target_with_sha256(
        &state_dir,
        &cred,
        Some("1.0.0"),
        Some(&sha_a),
        "win",
        "x64",
        &|| false,
    )
    .await;
    assert_eq!(same.reason, "worker_current");
    assert_eq!(same.artifact_sha256.as_deref(), Some(sha_a.as_str()));
    assert_eq!(exe_downloads.load(std::sync::atomic::Ordering::Acquire), 0);

    // 2. Remote updates to 1.0.0 with SHA B -> MUST NOT return worker_current, and MUST request exe download
    // (tested both with current_sha256=Some(sha_a) and even when current_sha256=None via disk verification).
    *current_remote.lock().unwrap() = (exe_b, man_b);
    let diff_with_sha = install_or_refresh_platform_worker_cancellable_for_target_with_sha256(
        &state_dir,
        &cred,
        Some("1.0.0"),
        Some(&sha_a),
        "win",
        "x64",
        &|| false,
    )
    .await;
    assert_ne!(diff_with_sha.reason, "worker_current");
    assert_eq!(exe_downloads.load(std::sync::atomic::Ordering::Acquire), 1);

    let diff_disk_only = install_or_refresh_platform_worker_cancellable_for_target(
        &state_dir,
        &cred,
        Some("1.0.0"),
        "win",
        "x64",
        &|| false,
    )
    .await;
    assert_ne!(diff_disk_only.reason, "worker_current");
    assert_eq!(exe_downloads.load(std::sync::atomic::Ordering::Acquire), 2);

    srv.abort();
    let _ = fs::remove_dir_all(&dir);
}
