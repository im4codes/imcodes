use super::*;

#[cfg(unix)]
#[test]
pub(super) fn linux_snap_wrapper_rejection_and_playwright_chromium_trust_boundaries() {
    use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};

    // 1. Default Linux candidates no longer include /snap/bin/chromium, while explicit overrides work.
    #[cfg(target_os = "linux")]
    {
        let auto_cands = browser_executable_candidates(&Map::new());
        assert!(
            !auto_cands.iter().any(|c| c == "/snap/bin/chromium"),
            "auto candidates must not contain /snap/bin/chromium: {auto_cands:?}"
        );
    }

    let raw_dir = std::env::temp_dir().join(format!("imcodes_pw_snap_{}", Uuid::new_v4()));
    struct DirDrop(PathBuf);
    impl Drop for DirDrop {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    std::fs::create_dir_all(&raw_dir).unwrap();
    std::fs::set_permissions(&raw_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    let dir = std::fs::canonicalize(&raw_dir).unwrap();
    let _dir_guard = DirDrop(dir.clone());

    // 2. Snap symlink + shebang wrapper detection.
    let snap_link = dir.join("chromium-link");
    symlink("/snap/bin/chromium", &snap_link).unwrap();
    assert!(is_linux_snap_browser_wrapper(&snap_link));

    let snap_script = dir.join("chromium-wrapper");
    std::fs::write(
        &snap_script,
        b"#!/bin/sh\necho 'chromium snap transitional package'\nexec /usr/bin/snap run chromium \"$@\"\n",
    )
    .unwrap();
    std::fs::set_permissions(&snap_script, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(is_linux_snap_browser_wrapper(&snap_script));
    assert!(!is_usable_linux_auto_browser(
        &snap_script,
        &UnixExecIdentity::CurrentProcess
    ));

    let real_bin = dir.join("real-chromium");
    std::fs::write(&real_bin, b"\x7fELFdummy-binary").unwrap();
    std::fs::set_permissions(&real_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(!is_linux_snap_browser_wrapper(&real_bin));
    assert!(is_usable_linux_auto_browser(
        &real_bin,
        &UnixExecIdentity::CurrentProcess
    ));

    // Relative PATH (`bin`, `.`) and relative candidate paths resolve cleanly against cwd.
    let rel_bin_dir = dir.join("bin");
    std::fs::create_dir_all(&rel_bin_dir).unwrap();
    std::fs::set_permissions(&rel_bin_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    let rel_chromium = rel_bin_dir.join("chromium");
    std::fs::write(&rel_chromium, b"\x7fELFrel-chromium").unwrap();
    std::fs::set_permissions(&rel_chromium, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(
        is_usable_linux_auto_browser_with(
            Path::new("bin/chromium"),
            &UnixExecIdentity::CurrentProcess,
            Some(&dir),
            fs_trust_lstat,
            |p| std::fs::canonicalize(p).ok(),
            fs_eaccess_x_ok,
        ),
        "relative candidate path with cwd must validate physical ancestors cleanly"
    );
    let found_rel_path = find_in_path_matching_with(
        "chromium",
        Some(std::ffi::OsStr::new("bin")),
        Some(&dir),
        |p| is_usable_linux_auto_browser(p, &UnixExecIdentity::CurrentProcess),
    );
    assert_eq!(found_rel_path, Some(rel_chromium.clone()));
    let found_dot_path = find_in_path_matching_with(
        "chromium",
        Some(std::ffi::OsStr::new(".")),
        Some(&rel_bin_dir),
        |p| is_usable_linux_auto_browser(p, &UnixExecIdentity::CurrentProcess),
    );
    assert_eq!(found_dot_path, Some(rel_chromium));

    // Explicit executablePath preserves direct override even if it resembles a wrapper.
    let mut explicit_args = Map::new();
    explicit_args.insert("executablePath".to_string(), json!(snap_script.to_string_lossy()));
    assert_eq!(first_existing_browser(&explicit_args, None).unwrap(), snap_script);

    // 3. Managed systemd service unit reader extracts User & RuntimeDirectory and rejects root/traversal.
    let good_unit = dir.join("imcodes-desktop-session.service");
    std::fs::write(
        &good_unit,
        "[Unit]\nDescription=Desktop\n[Service]\nUser=k\nGroup=k\nRuntimeDirectory=imcodes-desktop\n",
    )
    .unwrap();
    let parsed = crate::remote_desktop::ipc::read_managed_linux_desktop_unit(Some(&good_unit)).unwrap();
    assert_eq!(parsed.user, "k");
    assert_eq!(parsed.runtime_dir_name, "imcodes-desktop");

    let root_unit = dir.join("bad-root.service");
    std::fs::write(&root_unit, "[Service]\nUser=root\nRuntimeDirectory=imcodes-desktop\n").unwrap();
    assert!(crate::remote_desktop::ipc::read_managed_linux_desktop_unit(Some(&root_unit)).is_none());

    // 4. Playwright Chromium cache discovery + trust checks + target user home priority.
    let target_home = dir.join("home_k");
    let pw_root = target_home.join(".cache").join("ms-playwright");
    let ver_old = pw_root.join("chromium-1100").join("chrome-linux");
    let ver_new = pw_root.join("chromium-1234").join("chrome-linux64");
    let ver_bad_mode = pw_root.join("chromium-9999").join("chrome-linux64");
    for p in [
        &target_home,
        &target_home.join(".cache"),
        &pw_root,
        &pw_root.join("chromium-1100"),
        &ver_old,
        &pw_root.join("chromium-1234"),
        &ver_new,
        &pw_root.join("chromium-9999"),
        &ver_bad_mode,
    ] {
        std::fs::create_dir_all(p).unwrap();
        std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let old_exe = ver_old.join("chrome");
    let new_exe = ver_new.join("chrome");
    let bad_exe = ver_bad_mode.join("chrome");
    for f in [&old_exe, &new_exe, &bad_exe] {
        std::fs::write(f, b"\x7fELFchrome").unwrap();
        std::fs::set_permissions(f, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    // Make chromium-9999 directory world/group writable -> MUST be rejected so chromium-1234 wins!
    std::fs::set_permissions(
        &pw_root.join("chromium-9999"),
        std::fs::Permissions::from_mode(0o777),
    )
    .unwrap();

    let my_meta = std::fs::metadata(&new_exe).unwrap();
    let my_uid = my_meta.uid();
    let found = find_playwright_chromium_executable_with(
        None,
        Some(&target_home.to_string_lossy()),
        Some("/nonexistent_root_home"),
        None,
        None,
        Some(my_uid),
        &UnixExecIdentity::CurrentProcess,
    )
    .expect("trusted chromium-1234 under target user home should resolve");
    assert_eq!(found, std::fs::canonicalize(&new_exe).unwrap());

    // Mismatched trusted UID (not 0 and not owner) MUST reject cleanly.
    let other_uid = my_uid.saturating_add(1);
    assert!(find_playwright_chromium_executable_with(
        None,
        Some(&target_home.to_string_lossy()),
        Some("/nonexistent_root_home"),
        None,
        None,
        Some(other_uid),
        &UnixExecIdentity::Dropped {
            uid: other_uid,
            gid: other_uid,
        },
    )
    .is_none());

    // Symlink binary escaping cache root MUST be rejected.
    let escape_ver = pw_root.join("chromium-5000").join("chrome-linux64");
    std::fs::create_dir_all(&escape_ver).unwrap();
    std::fs::set_permissions(&pw_root.join("chromium-5000"), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::set_permissions(&escape_ver, std::fs::Permissions::from_mode(0o755)).unwrap();
    let escape_link = escape_ver.join("chrome");
    symlink(&real_bin, &escape_link).unwrap();
    let found_after_symlink = find_playwright_chromium_executable_with(
        None,
        Some(&target_home.to_string_lossy()),
        Some("/nonexistent_root_home"),
        None,
        None,
        Some(my_uid),
        &UnixExecIdentity::CurrentProcess,
    )
    .unwrap();
    assert_eq!(found_after_symlink, std::fs::canonicalize(&new_exe).unwrap());

    // 5. Symlinked TMPDIR alias (macOS `/var/folders` or Linux symlink TMPDIR):
    // canonicalizing the temp fixture root keeps production symlink/ancestor rules strict while resolving cleanly.
    let symlink_alias_parent = dir.join("tmp_alias");
    symlink(&target_home, &symlink_alias_parent).unwrap();
    let uncanon_home = symlink_alias_parent.clone();
    assert!(
        find_playwright_chromium_executable_with(
            None,
            Some(&uncanon_home.to_string_lossy()),
            Some("/nonexistent_root_home"),
            None,
            None,
            Some(my_uid),
            &UnixExecIdentity::CurrentProcess,
        )
        .is_none(),
        "production ancestor trust must keep rejecting symlinked cache ancestors"
    );
    let canon_home = std::fs::canonicalize(&uncanon_home).unwrap();
    let canon_found = find_playwright_chromium_executable_with(
        None,
        Some(&canon_home.to_string_lossy()),
        Some("/nonexistent_root_home"),
        None,
        None,
        Some(my_uid),
        &UnixExecIdentity::CurrentProcess,
    )
    .unwrap();
    assert_eq!(canon_found, std::fs::canonicalize(&new_exe).unwrap());

    // Symlink ancestor with macOS-style umask 0755 (not Linux 0777) MUST still be rejected.
    let macos_sym_meta = UnixPathTrustMeta {
        uid: 1000,
        gid: 20,
        mode: 0o755,
        is_dir: false,
        is_file: false,
        is_symlink: true,
    };
    assert!(!ancestors_are_safe_with(
        Path::new("/Users/k/tmp_alias"),
        Some(1000),
        &UnixExecIdentity::CurrentProcess,
        false,
        &|p| {
            if p == Path::new("/Users/k/tmp_alias") {
                Some(macos_sym_meta)
            } else {
                Some(UnixPathTrustMeta {
                    uid: 0,
                    gid: 0,
                    mode: 0o755,
                    is_dir: true,
                    is_file: false,
                    is_symlink: false,
                })
            }
        },
        &|_| false,
        &|_, _| false,
    ));

    // 6. Root-daemon dropping privileges (`Dropped`) vs non-root retaining supplementary groups (`CurrentProcess`/`Explicit`):
    // Newer root-private `chromium-9000` under `/root/.cache/ms-playwright` (mode 0700) MUST be skipped
    // in favor of older reachable `chromium-1234` under `/home/k/.cache/ms-playwright` (mode 0755),
    // while a world-traversable `0755` root-owned shared cache (`chromium-8000`) and a `root:desktop 0750`
    // binary/cache accessible via non-root supplementary group `2000` remain usable!
    let dir_meta = |uid: u32, gid: u32, mode: u32| UnixPathTrustMeta {
        uid,
        gid,
        mode,
        is_symlink: false,
        is_dir: true,
        is_file: false,
    };
    let file_meta = |uid: u32, gid: u32, mode: u32| UnixPathTrustMeta {
        uid,
        gid,
        mode,
        is_symlink: false,
        is_dir: false,
        is_file: true,
    };
    let root_pw = Path::new("/root/.cache/ms-playwright");
    let user_pw = Path::new("/home/k/.cache/ms-playwright");
    let shared_pw = Path::new("/opt/pw");
    let group_pw = Path::new("/opt/desktop-pw");
    let stat_sim = |allow_shared: bool, allow_group: bool| {
        move |p: &Path| -> Option<UnixPathTrustMeta> {
            match p.to_string_lossy().as_ref() {
                "/" | "/home" | "/opt" => Some(dir_meta(0, 0, 0o755)),
                "/root" => Some(dir_meta(0, 0, 0o700)),
                "/root/.cache"
                | "/root/.cache/ms-playwright"
                | "/root/.cache/ms-playwright/chromium-9000"
                | "/root/.cache/ms-playwright/chromium-9000/chrome-linux64" => {
                    Some(dir_meta(0, 0, 0o755))
                }
                "/root/.cache/ms-playwright/chromium-9000/chrome-linux64/chrome" => {
                    Some(file_meta(0, 0, 0o755))
                }
                "/home/k"
                | "/home/k/.cache"
                | "/home/k/.cache/ms-playwright"
                | "/home/k/.cache/ms-playwright/chromium-1234"
                | "/home/k/.cache/ms-playwright/chromium-1234/chrome-linux64" => {
                    Some(dir_meta(1000, 1000, 0o755))
                }
                "/home/k/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome" => {
                    Some(file_meta(1000, 1000, 0o755))
                }
                "/opt/pw"
                | "/opt/pw/chromium-8000"
                | "/opt/pw/chromium-8000/chrome-linux64"
                    if allow_shared =>
                {
                    Some(dir_meta(0, 0, 0o755))
                }
                "/opt/pw/chromium-8000/chrome-linux64/chrome" if allow_shared => {
                    Some(file_meta(0, 0, 0o755))
                }
                "/opt/desktop-pw"
                | "/opt/desktop-pw/chromium-7000"
                | "/opt/desktop-pw/chromium-7000/chrome-linux64"
                    if allow_group =>
                {
                    Some(dir_meta(0, 2000, 0o750))
                }
                "/opt/desktop-pw/chromium-7000/chrome-linux64/chrome" if allow_group => {
                    Some(file_meta(0, 2000, 0o750))
                }
                _ => None,
            }
        }
    };
    let dropped_k = UnixExecIdentity::Dropped {
        uid: 1000,
        gid: 1000,
    };
    let picked_for_k = find_playwright_chromium_executable_with_ops(
        None,
        Some("/home/k"),
        Some("/root"),
        None,
        None,
        Some(1000),
        &dropped_k,
        |r| r == root_pw || r == user_pw,
        |r| {
            if r == root_pw {
                vec!["chromium-9000".to_string()]
            } else if r == user_pw {
                vec!["chromium-1234".to_string()]
            } else {
                Vec::new()
            }
        },
        stat_sim(false, false),
        |p| Some(p.to_path_buf()),
        |_| false,
        |_, _| false,
    );
    assert_eq!(
        picked_for_k,
        Some(PathBuf::from(
            "/home/k/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome"
        )),
        "must skip unreachable root-private 0700 cache even at higher revision"
    );

    let picked_shared = find_playwright_chromium_executable_with_ops(
        None,
        Some("/home/k"),
        Some("/root"),
        Some("/opt/pw"),
        None,
        Some(1000),
        &dropped_k,
        |r| r == root_pw || r == user_pw || r == shared_pw,
        |r| {
            if r == root_pw {
                vec!["chromium-9000".to_string()]
            } else if r == shared_pw {
                vec!["chromium-8000".to_string()]
            } else if r == user_pw {
                vec!["chromium-1234".to_string()]
            } else {
                Vec::new()
            }
        },
        stat_sim(true, false),
        |p| Some(p.to_path_buf()),
        |_| false,
        |_, _| false,
    );
    assert_eq!(
        picked_shared,
        Some(PathBuf::from(
            "/opt/pw/chromium-8000/chrome-linux64/chrome"
        )),
        "shared 0755 root cache reachable by target user must remain eligible"
    );

    // Non-root process holding supplementary group `2000` CAN access `root:desktop 0750` browser & cache,
    // whereas root-dropped process `setgroups([1000])` cannot.
    let non_root_with_desktop_group = UnixExecIdentity::Explicit {
        uid: 1000,
        gid: 1000,
        groups: vec![2000],
    };
    let group_chrome = Path::new("/opt/desktop-pw/chromium-7000/chrome-linux64/chrome");
    assert!(is_usable_linux_auto_browser_with(
        group_chrome,
        &non_root_with_desktop_group,
        None,
        stat_sim(false, true),
        |p| Some(p.to_path_buf()),
        |_| false,
    ));
    assert!(!is_usable_linux_auto_browser_with(
        group_chrome,
        &dropped_k,
        None,
        stat_sim(false, true),
        |p| Some(p.to_path_buf()),
        |_| false,
    ));
    let picked_group_pw = find_playwright_chromium_executable_with_ops(
        None,
        Some("/home/k"),
        Some("/root"),
        Some("/opt/desktop-pw"),
        None,
        Some(1000),
        &non_root_with_desktop_group,
        |r| r == user_pw || r == group_pw,
        |r| {
            if r == group_pw {
                vec!["chromium-7000".to_string()]
            } else if r == user_pw {
                vec!["chromium-1234".to_string()]
            } else {
                Vec::new()
            }
        },
        stat_sim(false, true),
        |p| Some(p.to_path_buf()),
        |_| false,
        |_, _| false,
    );
    assert_eq!(picked_group_pw, Some(group_chrome.to_path_buf()));

    // 7. Ubuntu umask 0002 (0775) sole-member User Private Group acceptance vs shared-group / 0777 / root 0775 rejection.
    let upg_stat_sim = |cache_uid: u32, cache_gid: u32, cache_mode: u32| {
        move |p: &Path| -> Option<UnixPathTrustMeta> {
            match p.to_string_lossy().as_ref() {
                "/" | "/home" => Some(dir_meta(0, 0, 0o755)),
                "/home/k" | "/home/k/.cache" => Some(dir_meta(1000, 1000, 0o700)),
                "/home/k/.cache/ms-playwright"
                | "/home/k/.cache/ms-playwright/chromium-1234"
                | "/home/k/.cache/ms-playwright/chromium-1234/chrome-linux64" => {
                    Some(dir_meta(cache_uid, cache_gid, cache_mode))
                }
                "/home/k/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome" => {
                    Some(file_meta(cache_uid, cache_gid, 0o755))
                }
                _ => None,
            }
        }
    };
    let resolve_upg = |cache_uid: u32, cache_gid: u32, cache_mode: u32, trusted: Option<u32>, is_priv: bool| {
        find_playwright_chromium_executable_with_ops(
            None,
            Some("/home/k"),
            Some("/root"),
            None,
            None,
            trusted,
            &UnixExecIdentity::Dropped {
                uid: cache_uid,
                gid: cache_gid,
            },
            |r| r == user_pw,
            |r| {
                if r == user_pw {
                    vec!["chromium-1234".to_string()]
                } else {
                    Vec::new()
                }
            },
            upg_stat_sim(cache_uid, cache_gid, cache_mode),
            |p| Some(p.to_path_buf()),
            |_| false,
            move |u, g| is_priv && u == 1000 && g == 1000,
        )
    };
    assert_eq!(
        resolve_upg(1000, 1000, 0o775, Some(1000), true),
        Some(PathBuf::from(
            "/home/k/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome"
        )),
        "0775 owned by sole-member private group must be accepted"
    );
    assert_eq!(
        resolve_upg(1000, 1000, 0o775, Some(1000), false),
        None,
        "0775 on shared/unverified group must be rejected"
    );
    assert_eq!(
        resolve_upg(1000, 1000, 0o777, Some(1000), true),
        None,
        "0777 world-writable dir must always be rejected"
    );
    assert_eq!(
        resolve_upg(0, 0, 0o775, Some(0), true),
        None,
        "root 0775 must always be rejected"
    );

    let sample_nss_files = "passwd: files\ngroup: files\n";
    let sample_nss_ubuntu = "passwd: files systemd\ngroup: files systemd\n";
    let sample_nss_ubuntu_initgroups =
        "passwd: files systemd\ngroup: files systemd\ninitgroups: files [SUCCESS=merge] systemd\n";
    let sample_nss_hybrid_sss = "passwd: files sss\ngroup: files systemd\n";
    let sample_nss_hybrid_ldap = "passwd: files\ngroup: files ldap\n";
    let sample_nss_hybrid_initgroups =
        "passwd: files systemd\ngroup: files systemd\ninitgroups: files sss\n";
    let sample_nss_compat = "passwd: compat\ngroup: compat\n";
    let sample_passwd = "root:x:0:0:root:/root:/bin/bash\nk:x:1000:1000::/home/k:/bin/bash\n";
    let sample_passwd_mismatch_gid =
        "root:x:0:0:root:/root:/bin/bash\nk:x:1000:1001::/home/k:/bin/bash\n";
    let passwd_with_second_user =
        "root:x:0:0:root:/root:/bin/bash\nk:x:1000:1000::/home/k:/bin/bash\nother:x:1001:1000::/home/other:/bin/bash\n";
    let group_empty = "root:x:0:\nk:x:1000:\n";
    let group_self = "root:x:0:\nk:x:1000:k\n";
    let group_shared = "root:x:0:\nk:x:1000:k,alice\n";
    let lookup_k = |u: u32| (u == 1000).then(|| ("k".to_string(), 1000u32));
    let empty_static: Vec<String> = Vec::new();
    let static_record = vec!["1000-k.membership".to_string()];
    let dynamic_only = vec!["io.systemd.DynamicUser".to_string()];
    let homed_active = vec![
        "io.systemd.DynamicUser".to_string(),
        "io.systemd.Home".to_string(),
    ];

    assert!(is_sole_member_private_group_with(
        1000,
        1000,
        sample_nss_files,
        None,
        None,
        sample_passwd,
        group_empty,
        &lookup_k,
        &|g| (g == 1000).then(Vec::new),
    ));
    assert!(is_sole_member_private_group_with(
        1000,
        1000,
        sample_nss_ubuntu,
        Some(&dynamic_only),
        Some(&empty_static),
        sample_passwd,
        group_self,
        &lookup_k,
        &|g| (g == 1000).then(|| vec!["k".to_string()]),
    ));
    assert!(is_sole_member_private_group_with(
        1000,
        1000,
        sample_nss_ubuntu_initgroups,
        Some(&dynamic_only),
        Some(&empty_static),
        sample_passwd,
        group_empty,
        &lookup_k,
        &|g| (g == 1000).then(Vec::new),
    ));
    // Hybrid NSS sources (sss, ldap, compat, initgroups sss, systemd-homed active, or static userdb records/unreadable) MUST fail closed!
    assert!(!is_sole_member_private_group_with(
        1000,
        1000,
        sample_nss_hybrid_sss,
        Some(&dynamic_only),
        Some(&empty_static),
        sample_passwd,
        group_empty,
        &lookup_k,
        &|g| (g == 1000).then(Vec::new),
    ));
    assert!(!is_sole_member_private_group_with(
        1000,
        1000,
        sample_nss_hybrid_ldap,
        None,
        None,
        sample_passwd,
        group_empty,
        &lookup_k,
        &|g| (g == 1000).then(Vec::new),
    ));
    assert!(!is_sole_member_private_group_with(
        1000,
        1000,
        sample_nss_hybrid_initgroups,
        Some(&dynamic_only),
        Some(&empty_static),
        sample_passwd,
        group_empty,
        &lookup_k,
        &|g| (g == 1000).then(Vec::new),
    ));
    assert!(!is_sole_member_private_group_with(
        1000,
        1000,
        sample_nss_compat,
        None,
        None,
        sample_passwd,
        group_empty,
        &lookup_k,
        &|g| (g == 1000).then(Vec::new),
    ));
    assert!(!is_sole_member_private_group_with(
        1000,
        1000,
        sample_nss_ubuntu,
        Some(&homed_active),
        Some(&empty_static),
        sample_passwd,
        group_empty,
        &lookup_k,
        &|g| (g == 1000).then(Vec::new),
    ));
    assert!(!is_sole_member_private_group_with(
        1000,
        1000,
        sample_nss_ubuntu,
        Some(&dynamic_only),
        Some(&static_record),
        sample_passwd,
        group_empty,
        &lookup_k,
        &|g| (g == 1000).then(Vec::new),
    ));
    assert!(!is_sole_member_private_group_with(
        1000,
        1000,
        sample_nss_ubuntu,
        Some(&dynamic_only),
        None,
        sample_passwd,
        group_empty,
        &lookup_k,
        &|g| (g == 1000).then(Vec::new),
    ));
    // uid != gid MUST be rejected!
    assert!(!is_sole_member_private_group_with(
        1000,
        1001,
        sample_nss_files,
        None,
        None,
        sample_passwd_mismatch_gid,
        "k:x:1001:\n",
        &|u| (u == 1000).then(|| ("k".to_string(), 1001u32)),
        &|g| (g == 1001).then(Vec::new),
    ));
    assert!(!is_sole_member_private_group_with(
        1000,
        1000,
        sample_nss_files,
        None,
        None,
        sample_passwd,
        group_shared,
        &lookup_k,
        &|g| (g == 1000).then(|| vec!["k".to_string(), "alice".to_string()]),
    ));
    assert!(!is_sole_member_private_group_with(
        1000,
        1000,
        sample_nss_files,
        None,
        None,
        passwd_with_second_user,
        group_empty,
        &lookup_k,
        &|g| (g == 1000).then(Vec::new),
    ));
    assert!(!is_sole_member_private_group_with(
        0,
        0,
        sample_nss_files,
        None,
        None,
        sample_passwd,
        group_empty,
        &|u| (u == 0).then(|| ("root".to_string(), 0u32)),
        &|g| (g == 0).then(Vec::new),
    ));

    // On real Ubuntu host (non-root standard user with UPG), live private-group check passes for current uid==gid.
    #[cfg(target_os = "linux")]
    {
        let cur_uid = unsafe { libc::geteuid() };
        let cur_gid = unsafe { libc::getegid() };
        if cur_uid > 0 && cur_uid == cur_gid && cur_uid < 61_184 {
            let checker = make_cached_private_group_checker();
            if let (Ok(nss), Ok(pw), Ok(gr)) = (
                std::fs::read_to_string("/etc/nsswitch.conf"),
                std::fs::read_to_string("/etc/passwd"),
                std::fs::read_to_string("/etc/group"),
            ) {
                let userdb = read_userdb_dir_entries(&["/run/systemd/userdb"]);
                let static_userdb = read_userdb_dir_entries(SYSTEMD_STATIC_USERDB_DIRS);
                if nsswitch_proves_local_passwd_group_authoritative(
                    &nss,
                    cur_uid,
                    userdb.as_deref(),
                    static_userdb.as_deref(),
                ) && parse_passwd_entry_for_upg(&pw, cur_uid, cur_gid).is_some()
                {
                    let _ = gr;
                    assert!(checker(cur_uid, cur_gid));
                }
            }
        }
    }

    // System auto-browser helper also skips unreachable root-private binaries for `(1000, 1000)` while allowing `0:0`.
    let root_private_chrome = Path::new("/root/.cache/ms-playwright/chromium-9000/chrome-linux64/chrome");
    assert!(!is_usable_linux_auto_browser_with(
        root_private_chrome,
        &dropped_k,
        None,
        stat_sim(false, false),
        |p| Some(p.to_path_buf()),
        |_| false,
    ));
    assert!(is_usable_linux_auto_browser_with(
        root_private_chrome,
        &UnixExecIdentity::Dropped { uid: 0, gid: 0 },
        None,
        stat_sim(false, false),
        |p| Some(p.to_path_buf()),
        |_| false,
    ));
}

#[cfg(unix)]
#[tokio::test]
pub(super) async fn browser_wait_for_cdp_fails_fast_when_child_exits_early() {
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes_browser_early_exit_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let exit_exe = dir.join("chrome-early-exit");
    std::fs::write(&exit_exe, b"#!/bin/sh\nexit 42\n").unwrap();
    std::fs::set_permissions(&exit_exe, std::fs::Permissions::from_mode(0o755)).unwrap();

    let mut ctrl = BrowserController::default();
    let tracker = BrowserCleanupTracker::default();
    let (_cancel_tx, cancel_rx) = watch::channel(0u64);
    let mut args = Map::new();
    args.insert("executablePath".to_string(), json!(exit_exe.to_string_lossy()));
    args.insert("headless".to_string(), json!(true));

    let t0 = Instant::now();
    let res = ctrl
        .run(
            "browser_open",
            &args,
            Instant::now() + Duration::from_secs(10),
            None,
            &tracker,
            cancel_rx,
        )
        .await;
    tracker.drain_all(Duration::from_secs(2)).await;
    let _ = std::fs::remove_dir_all(&dir);

    assert!(!res.ok);
    assert!(!res.timed_out, "early browser exit must not wait for browser_timeout: {res:?}");
    assert_eq!(res.error.as_deref(), Some("browser_process_exited:42"));
    assert!(
        t0.elapsed() < Duration::from_secs(2),
        "expected sub-2s fast failure on early child exit, got {:?}",
        t0.elapsed()
    );
}

#[test]
pub(super) fn macos_verifier_rejects_arbitrary_unsigned_executable_and_only_accepts_verified_bundles() {
    let dir = std::env::temp_dir().join(format!("imcodes_macos_gate_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let plain_exe = dir.join("open-computer-use");
    std::fs::write(&plain_exe, b"#!/bin/sh\necho hi\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&plain_exe, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    // Plain unsigned executable outside verified .app bundles MUST return None even when executable.
    let plain_verdict = verify_macos_candidate_with(
        &plain_exe,
        Some("24.0.0"),
        |p| Some(p.to_path_buf()),
        |p| Some(p.to_path_buf()),
        |_, _| true,
        is_executable_file,
    );
    assert_eq!(plain_verdict, None);

    // Selecting via macOS release signature gate also rejects the arbitrary executable override.
    let gate_res = select_open_computer_use_binary_with(
        std::slice::from_ref(&plain_exe),
        true,
        plain_exe.to_str(),
        None,
        is_executable_file,
        |cand| {
            verify_macos_candidate_with(
                cand,
                Some("24.0.0"),
                |p| Some(p.to_path_buf()),
                |p| Some(p.to_path_buf()),
                |_, _| true,
                is_executable_file,
            )
            .ok_or("open_computer_use_helper_unavailable")
        },
    );
    assert_eq!(gate_res, Err("open_computer_use_helper_unavailable"));

    // Verified aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent passes when verifier + helper succeed.
    let aidesk_exe = dir
        .join(MACOS_AIDESK_APP_NAME)
        .join("Contents")
        .join("MacOS")
        .join(MACOS_AIDESK_EXECUTABLE);
    std::fs::create_dir_all(aidesk_exe.parent().unwrap()).unwrap();
    std::fs::write(&aidesk_exe, b"#!/bin/sh\n").unwrap();
    let accepted = verify_macos_candidate_with(
        &aidesk_exe,
        Some("22.6.0"),
        |app| Some(app.to_path_buf()),
        |_| None,
        |_, _| true,
        |_| true,
    );
    assert_eq!(accepted, Some(aidesk_exe));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
pub(super) fn release_signature_gate_rejects_unsigned_candidates_and_path_fallback() {
    #[cfg(windows)]
    let (abs_unsigned_str, abs_signed_str, path_bin_str) = (
        r"C:\tmp\unsigned\open-computer-use.exe",
        r"C:\ProgramData\aidesk\aiDesk.to by IM.codes.app\Contents\MacOS\aidesk-agent.exe",
        r"C:\usr\local\bin\open-computer-use.exe",
    );
    #[cfg(not(windows))]
    let (abs_unsigned_str, abs_signed_str, path_bin_str) = (
        "/tmp/unsigned/open-computer-use",
        "/Applications/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent",
        "/usr/local/bin/open-computer-use",
    );

    let abs_unsigned = PathBuf::from(abs_unsigned_str);
    let abs_signed = PathBuf::from(abs_signed_str);
    let cands = vec![abs_unsigned.clone(), abs_signed.clone()];

    // Signed platform gate rejects unsigned explicit override and selects signed candidate.
    let picked = select_open_computer_use_binary_with(
        &cands,
        true,
        Some(abs_unsigned_str),
        Some(PathBuf::from(path_bin_str)),
        |_| true,
        |p| {
            if p == abs_signed {
                Ok(p.to_path_buf())
            } else {
                Err("open_computer_use_helper_unavailable")
            }
        },
    );
    assert_eq!(picked, Ok(abs_signed));

    // Signed gate fails closed if only unsigned or PATH binary exists.
    let failed = select_open_computer_use_binary_with(
        &[abs_unsigned.clone()],
        true,
        Some(abs_unsigned_str),
        Some(PathBuf::from(path_bin_str)),
        |_| true,
        |_| Err("open_computer_use_helper_unavailable"),
    );
    assert_eq!(failed, Err("open_computer_use_helper_unavailable"));

    // Unsigned / dev platform preserves explicit override.
    let dev_picked = select_open_computer_use_binary_with(
        &[],
        false,
        Some(abs_unsigned_str),
        None,
        |p| p == abs_unsigned,
        |_| unreachable!("dev mode skips release signature check"),
    );
    assert_eq!(dev_picked, Ok(abs_unsigned));
}

#[tokio::test]
pub(super) async fn shell_timeout_enforces_deadline_even_with_inherited_pipe_descendant_or_saturated_semaphore() {
    let mgr = Arc::new(ComputerUseManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. Subprocess spawns background descendant holding stdout open: must return near 1s, not 20s,
    // preserve live captured `started` output, and terminate the entire descendant tree (Job Object / PGID).
    #[cfg(windows)]
    let _win_pid_dir_guard = {
        struct DirCleanup(PathBuf);
        impl Drop for DirCleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let dir = std::env::temp_dir().join(format!("imcodes_win_shell_job_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        DirCleanup(dir)
    };
    #[cfg(windows)]
    let win_pid_path = _win_pid_dir_guard.0.join("bg.pids");
    #[cfg(windows)]
    let pipe_desc_args = {
        let exe_path = std::env::current_exe().expect("current_exe");
        let exe_str = exe_path.to_str().expect("utf8 current_exe");
        let pid_str = win_pid_path.to_str().expect("utf8 pid file");
        assert!(!exe_str.contains('"'), "unexpected quote in current_exe: {exe_str}");
        assert!(!pid_str.contains('"'), "unexpected quote in pid path: {pid_str}");
        json!({
            "shell": "cmd",
            "command": format!(
                "set \"{WIN_TIMEOUT_HELPER_PID_ENV}={pid_str}\" && \"{exe_str}\" --exact computer_use::tests::windows_timeout_descendant_helper --nocapture"
            )
        })
    };
    #[cfg(not(windows))]
    let pipe_desc_args = json!({
        "command": "sleep 20 & echo started; sleep 20"
    });

    let t0 = Instant::now();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_shell_pipe_desc",
            "tool": "shell_session1",
            "arguments": pipe_desc_args,
            "timeoutMs": 1000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(res["ok"], false);
    assert_eq!(res["timedOut"], true);
    let text = res["content"][0]["text"].as_str().unwrap_or("");
    assert!(text.contains("started"), "live captured stdout must survive deadline abort: {res}");
    let max_elapsed = if cfg!(windows) {
        Duration::from_millis(1800)
    } else {
        Duration::from_millis(1450)
    };
    assert!(
        t0.elapsed() < max_elapsed,
        "shell timeout exceeded deadline noticeably: {:?}",
        t0.elapsed()
    );
    #[cfg(windows)]
    {
        let raw_pids = std::fs::read_to_string(&win_pid_path)
            .expect("descendant PID file must have been written before timeout");
        let pids: Vec<u32> = raw_pids
            .split_whitespace()
            .map(|s| s.parse::<u32>().expect("numeric helper pid"))
            .collect();
        assert_eq!(pids.len(), 2, "expected helper + descendant pid: {raw_pids:?}");
        for pid in pids {
            assert!(pid > 0);
            assert!(
                !crate::remote_desktop::windows_session::is_pid_alive(pid),
                "descendant pid {pid} survived Windows Job Object timeout kill"
            );
        }
    }

    // 2. Saturated semaphore + 1000ms timeout must fail at deadline rather than stalling forever.
    let held = mgr.shell_sem.clone().acquire_many_owned(COMPUTER_USE_SHELL_CONCURRENCY_LIMIT as u32).await.unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_shell_sem_to",
            "tool": "shell_session1",
            "arguments": { "command": "echo hi" },
            "timeoutMs": 1000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let sem_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(sem_res["ok"], false);
    assert_eq!(sem_res["timedOut"], true);
    assert_eq!(sem_res["error"], "shell_concurrency_timeout");
    drop(held);
}

#[cfg(unix)]
#[tokio::test]
pub(super) async fn ocu_slow_initialize_respects_timeout_and_kills_spawned_child_on_cancel() {
    let dir = std::env::temp_dir().join(format!("imcodes_ocu_hang_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let pid_file = dir.join("ocu.pid");
    let stub = dir.join("open-computer-use");
    let script = format!(
        "#!/bin/sh\necho $$ > \"{}\"\nwhile IFS= read -r _line; do sleep 30; done\n",
        pid_file.display()
    );
    std::fs::write(&stub, script).unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    // 1. Direct OcuMcpClient::start checks timeout + child cleanup cleanly on both Linux & macOS
    // without requiring a signed .app bundle for a mock shell script (and allowing headless CI runners).
    let (_cancel_tx, mut cancel_rx) = watch::channel(0u64);
    let t_client = Instant::now();
    let err = match OcuMcpClient::start_for_test_allow_headless_linux(
        stub.clone(),
        "owner-direct".to_string(),
        None,
        Instant::now() + Duration::from_millis(600),
        &mut cancel_rx,
    )
    .await
    {
        Ok(_) => panic!("slow OCU initialize must time out"),
        Err(e) => e,
    };
    assert!(err.contains("timeout") || err.contains("closed"), "unexpected err: {err}");
    assert!(t_client.elapsed() < Duration::from_millis(2000));
    tokio::time::sleep(Duration::from_millis(100)).await;
    if let Ok(pid_str) = std::fs::read_to_string(&pid_file) {
        if let Ok(pid) = pid_str.trim().parse::<i32>() {
            let alive = unsafe { libc::kill(pid, 0) == 0 };
            assert!(!alive, "timed-out OCU helper pid {pid} must be terminated");
        }
    }
    let _ = std::fs::remove_file(&pid_file);

    // 2. End-to-end ComputerUseManager::dispatch with IMCODES_COMPUTER_USE_EXE on Linux
    // (including headless CI containers without X11/Wayland sockets).
    #[cfg(target_os = "linux")]
    {
        let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
        let prev = std::env::var_os("IMCODES_COMPUTER_USE_EXE");
        std::env::set_var("IMCODES_COMPUTER_USE_EXE", &stub);

        let mut mgr_inner = ComputerUseManager::new();
        mgr_inner.test_allow_headless_linux_ocu = true;
        let mgr = Arc::new(mgr_inner);
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        let t0 = Instant::now();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_ocu_hang_init",
                "tool": "list_apps",
                "arguments": {},
                "timeoutMs": 1000,
            }),
            out_tx,
            auth_rx,
        )
        .await;
        let res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        if let Some(p) = prev {
            std::env::set_var("IMCODES_COMPUTER_USE_EXE", p);
        } else {
            std::env::remove_var("IMCODES_COMPUTER_USE_EXE");
        }
        assert_eq!(res["ok"], false, "{res}");
        assert_eq!(res["timedOut"], true, "{res}");
        assert!(t0.elapsed() < Duration::from_millis(2500));

        tokio::time::sleep(Duration::from_millis(100)).await;
        if let Ok(pid_str) = std::fs::read_to_string(&pid_file) {
            if let Ok(pid) = pid_str.trim().parse::<i32>() {
                let alive = unsafe { libc::kill(pid, 0) == 0 };
                assert!(!alive, "timed-out OCU helper pid {pid} must be terminated");
            }
        }
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
pub(super) async fn browser_open_timeout_and_browser_close_respect_deadline_and_preserve_target_ownership() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_endpoint = format!("ws://127.0.0.1:{}/devtools/page/p_hang", addr.port());
    let http_base = format!("http://127.0.0.1:{}", addr.port());
    let hang_close = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let hang_nav = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let close_target_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    let ws_c = ws_endpoint.clone();
    let hc_c = Arc::clone(&hang_close);
    let hn_c = Arc::clone(&hang_nav);
    let tc_c = Arc::clone(&close_target_hits);

    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let ws_ep = ws_c.clone();
            let hc = Arc::clone(&hc_c);
            let hn = Arc::clone(&hn_c);
            let tc = Arc::clone(&tc_c);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                if req.to_ascii_lowercase().contains("upgrade: websocket") {
                    let key = req
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.eq_ignore_ascii_case("sec-websocket-key").then(|| v.trim().to_string())
                        })
                        .unwrap_or_default();
                    let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
                    let hs = format!(
                        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                    );
                    if stream.write_all(hs.as_bytes()).await.is_err() {
                        return;
                    }
                    let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                        stream,
                        tokio_tungstenite::tungstenite::protocol::Role::Server,
                        None,
                    )
                    .await;
                    while let Some(Ok(msg)) = ws.next().await {
                        let Message::Text(txt) = msg else { continue };
                        let Ok(val) = serde_json::from_str::<Value>(&txt) else { continue };
                        let id = val["id"].as_u64().unwrap_or(0);
                        let method = val["method"].as_str().unwrap_or("");
                        if method == "Page.navigate" && hn.load(std::sync::atomic::Ordering::SeqCst) {
                            let resp = json!({ "id": id, "result": { "frameId": "f1" } });
                            let _ = ws.send(Message::Text(resp.to_string().into())).await;
                            // Never emit Page.loadEventFired while hang_nav == true.
                            continue;
                        }
                        if method == "Target.closeTarget" {
                            tc.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            if hc.load(std::sync::atomic::Ordering::SeqCst) {
                                tokio::time::sleep(Duration::from_secs(5)).await;
                                continue;
                            }
                        }
                        let result = match method {
                            "Runtime.evaluate" => json!({ "result": { "value": "Chrome/130.0.0.0" } }),
                            "Page.navigate" => {
                                let resp = json!({ "id": id, "result": { "frameId": "f1" } });
                                let _ = ws.send(Message::Text(resp.to_string().into())).await;
                                let ev = json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } });
                                let _ = ws.send(Message::Text(ev.to_string().into())).await;
                                continue;
                            }
                            _ => json!({}),
                        };
                        let resp = json!({ "id": id, "result": result });
                        if ws.send(Message::Text(resp.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    return;
                }
                if req.contains("/json/close/") {
                    tc.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if hc.load(std::sync::atomic::Ordering::SeqCst) {
                        tokio::time::sleep(Duration::from_secs(5)).await;
                    }
                    let _ = stream
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 18\r\nConnection: close\r\n\r\n\"Target is closing\"")
                        .await;
                    return;
                }
                let (status, body) = if req.contains("GET /json/version") {
                    ("200 OK", json!({ "User-Agent": "Chrome/130.0.0.0" }))
                } else if req.contains("/json/new") {
                    ("200 OK", json!({ "id": "p_hang_target", "webSocketDebuggerUrl": ws_ep }))
                } else {
                    ("404 Not Found", json!({}))
                };
                let body_str = serde_json::to_string(&body).unwrap();
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body_str.len(),
                    body_str
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    let mgr = Arc::new(ComputerUseManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    let owner = json!({
        "sessionName": "s_deadline",
        "sessionInstanceId": "i_deadline",
        "runtimeEpoch": "e_deadline",
    });

    // 1. Hanging browser_open must return timedOut=true promptly near 1000ms (without waiting +800ms in close)
    // AND the owned cleanup task must still invoke Target.closeTarget.
    let t_open = Instant::now();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_open_hang_dl",
            "tool": "browser_open",
            "arguments": { "cdpEndpoint": http_base, "url": "https://hang.test/" },
            "resourceOwner": owner,
            "timeoutMs": 1000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let open_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(open_res["ok"], false, "{open_res}");
    assert_eq!(open_res["timedOut"], true, "{open_res}");
    assert!(
        t_open.elapsed() < Duration::from_millis(1450),
        "browser_open hung past deadline: {:?}",
        t_open.elapsed()
    );
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(
        close_target_hits.load(std::sync::atomic::Ordering::SeqCst) >= 1,
        "owned cleanup must close external target after browser_open timeout"
    );

    // 2. Open successfully, then test hanging Target.closeTarget on browser_close:
    // must fail at deadline with timedOut=true (NOT ok=true!) AND allow retry once unblocked!
    hang_nav.store(false, std::sync::atomic::Ordering::SeqCst);
    hang_close.store(true, std::sync::atomic::Ordering::SeqCst);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_open_ok_then_close_hang",
            "tool": "browser_open",
            "arguments": { "cdpEndpoint": http_base, "url": "https://ok.test/" },
            "resourceOwner": owner,
            "timeoutMs": 3000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let open_ok = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(open_ok["ok"], true, "{open_ok}");

    let t_close = Instant::now();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_close_hang",
            "tool": "browser_close",
            "arguments": {},
            "resourceOwner": owner,
            "timeoutMs": 1000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let close_hang = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(close_hang["ok"], false, "hanging browser_close must fail: {close_hang}");
    assert_eq!(close_hang["timedOut"], true, "{close_hang}");
    assert!(t_close.elapsed() < Duration::from_millis(1450));

    // 3. Unblock Target.closeTarget and retry browser_close -> succeeds cleanly!
    hang_close.store(false, std::sync::atomic::Ordering::SeqCst);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_close_retry_ok",
            "tool": "browser_close",
            "arguments": {},
            "resourceOwner": owner,
            "timeoutMs": 3000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let close_retry = tokio::time::timeout(Duration::from_secs(6), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(close_retry["ok"], true, "{close_retry}");

    srv.abort();
}

#[tokio::test]
pub(super) async fn browser_disconnected_cdp_close_uses_http_and_preserves_retry_and_early_cancel_cleans_profile() {
    // Part 1: WebSocket drops after browser_open -> browser_snapshot detects dead connection and sets
    // client = None; subsequent browser_close MUST attempt `/json/close/{id}`, fail without dropping
    // target ownership on HTTP 500, and succeed cleanly on retry once HTTP 200 is restored.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_endpoint = format!("ws://127.0.0.1:{}/devtools/page/p_drop", addr.port());
    let http_base = format!("http://127.0.0.1:{}", addr.port());
    let (drop_tx, _) = tokio::sync::broadcast::channel::<()>(4);
    let fail_http_close = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let http_close_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    let ws_c = ws_endpoint.clone();
    let drop_tx_c = drop_tx.clone();
    let fhc_c = Arc::clone(&fail_http_close);
    let hch_c = Arc::clone(&http_close_hits);
    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let ws_ep = ws_c.clone();
            let mut drop_rx = drop_tx_c.subscribe();
            let fhc = Arc::clone(&fhc_c);
            let hch = Arc::clone(&hch_c);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                if req.to_ascii_lowercase().contains("upgrade: websocket") {
                    let key = req
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.eq_ignore_ascii_case("sec-websocket-key").then(|| v.trim().to_string())
                        })
                        .unwrap_or_default();
                    let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
                    let hs = format!(
                        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                    );
                    if stream.write_all(hs.as_bytes()).await.is_err() {
                        return;
                    }
                    let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                        stream,
                        tokio_tungstenite::tungstenite::protocol::Role::Server,
                        None,
                    )
                    .await;
                    loop {
                        let msg_opt = tokio::select! {
                            _ = drop_rx.recv() => {
                                let _ = ws.close(None).await;
                                break;
                            }
                            m = ws.next() => m,
                        };
                        let Some(Ok(msg)) = msg_opt else { break };
                        let Message::Text(txt) = msg else { continue };
                        let Ok(val) = serde_json::from_str::<Value>(&txt) else { continue };
                        let id = val["id"].as_u64().unwrap_or(0);
                        let method = val["method"].as_str().unwrap_or("");
                        if method == "Page.navigate" {
                            let _ = ws.send(Message::Text(json!({ "id": id, "result": { "frameId": "f1" } }).to_string().into())).await;
                            let _ = ws.send(Message::Text(json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } }).to_string().into())).await;
                            continue;
                        }
                        let result = match method {
                            "Runtime.evaluate" => {
                                let expr = val["params"]["expression"].as_str().unwrap_or("");
                                if expr.contains("document.querySelectorAll") {
                                    json!({
                                        "result": {
                                            "value": {
                                                "url": "https://drop.test/",
                                                "title": "DropTest",
                                                "visibleText": "Hello",
                                                "elements": []
                                            }
                                        }
                                    })
                                } else {
                                    json!({ "result": { "value": "Chrome/130.0.0.0" } })
                                }
                            }
                            "Page.navigate" => {
                                let resp = json!({ "id": id, "result": { "frameId": "f1" } });
                                let _ = ws.send(Message::Text(resp.to_string().into())).await;
                                let ev = json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } });
                                let _ = ws.send(Message::Text(ev.to_string().into())).await;
                                continue;
                            }
                            _ => json!({}),
                        };
                        let resp = json!({ "id": id, "result": result });
                        if ws.send(Message::Text(resp.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    return;
                }
                if req.contains("/json/close/") {
                    hch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if fhc.load(std::sync::atomic::Ordering::SeqCst) {
                        let _ = stream
                            .write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 4\r\nConnection: close\r\n\r\nfail")
                            .await;
                    } else {
                        let _ = stream
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                            .await;
                    }
                    return;
                }
                let (status, body) = if req.contains("GET /json/version") {
                    ("200 OK", json!({ "User-Agent": "Chrome/130.0.0.0" }))
                } else if req.contains("/json/new") {
                    ("200 OK", json!({ "id": "p_drop_target", "webSocketDebuggerUrl": ws_ep }))
                } else {
                    ("404 Not Found", json!({}))
                };
                let body_str = serde_json::to_string(&body).unwrap();
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body_str.len(),
                    body_str
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    let mgr = Arc::new(ComputerUseManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    let owner = json!({
        "sessionName": "s_drop",
        "sessionInstanceId": "i_drop",
        "runtimeEpoch": "e_drop",
    });

    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_drop_open",
            "tool": "browser_open",
            "arguments": { "cdpEndpoint": http_base, "url": "https://drop.test/" },
            "resourceOwner": owner,
            "timeoutMs": 3000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let open_res = tokio::time::timeout(Duration::from_secs(6), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(open_res["ok"], true, "{open_res}");
    let _ = drop_tx.send(());
    tokio::time::sleep(Duration::from_millis(50)).await;

    // Snapshot observes closed WS and clears `client` while preserving target ownership.
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_drop_snap",
            "tool": "browser_snapshot",
            "arguments": {},
            "resourceOwner": owner,
            "timeoutMs": 3000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let snap_res = tokio::time::timeout(Duration::from_secs(6), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(snap_res["error"], "browser_session_not_open");

    // Close when HTTP /json/close fails -> MUST NOT return ok=true, MUST hit `/json/close`, and MUST retain target.
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_drop_close_fail",
            "tool": "browser_close",
            "arguments": {},
            "resourceOwner": owner,
            "timeoutMs": 3000,
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let close_fail = tokio::time::timeout(Duration::from_secs(6), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(close_fail["ok"], false, "HTTP 500 close must not report ok: {close_fail}");
    assert_eq!(http_close_hits.load(std::sync::atomic::Ordering::SeqCst), 1);

    // Retry after HTTP recovers -> succeeds via `/json/close/{id}`!
    fail_http_close.store(false, std::sync::atomic::Ordering::SeqCst);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_drop_close_retry",
            "tool": "browser_close",
            "arguments": {},
            "resourceOwner": owner,
            "timeoutMs": 3000,
        }),
        out_tx,
        auth_rx,
    )
    .await;
    let close_ok = tokio::time::timeout(Duration::from_secs(6), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(close_ok["ok"], true, "{close_ok}");
    assert_eq!(http_close_hits.load(std::sync::atomic::Ordering::SeqCst), 2);
    srv.abort();

    // Part 2: Cancelling startup right after `user_data_dir` creation while async pre-spawn resolution
    // is in progress MUST clean up the newly created profile directory.
    let stub_dir = std::env::temp_dir().join(format!("imcodes_browser_cancel_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&stub_dir).unwrap();
    let fake_browser = stub_dir.join("chrome");
    std::fs::write(&fake_browser, b"#!/bin/sh\nsleep 5\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake_browser, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let (created_tx, created_rx) = tokio::sync::oneshot::channel::<PathBuf>();
    let ctrl = Arc::new(Mutex::new(BrowserController {
        test_pre_spawn_delay: Some(Duration::from_millis(800)),
        test_profile_created_tx: Some(created_tx),
        ..BrowserController::default()
    }));
    let tracker = BrowserCleanupTracker::default();
    let (cancel_tx, cancel_rx) = watch::channel(0u64);
    let mut args = Map::new();
    args.insert("executablePath".to_string(), json!(fake_browser.to_string_lossy()));
    let ctrl_c = Arc::clone(&ctrl);
    let tracker_c = tracker.clone();
    let run_handle = tokio::spawn(async move {
        let mut guard = ctrl_c.lock().await;
        guard
            .run(
                "browser_open",
                &args,
                Instant::now() + Duration::from_secs(5),
                None,
                &tracker_c,
                cancel_rx,
            )
            .await
    });
    let created_profile_dir = tokio::time::timeout(Duration::from_secs(2), created_rx)
        .await
        .expect("timed out waiting for browser profile dir creation")
        .expect("profile dir creation sender dropped before send");
    assert!(
        created_profile_dir.exists(),
        "expected created browser profile dir to exist before cancel: {}",
        created_profile_dir.display()
    );
    let _ = cancel_tx.send(1);
    let res = tokio::time::timeout(Duration::from_secs(2), run_handle)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(res.error.as_deref(), Some("authority_revoked"));
    tracker.drain_all(Duration::from_secs(2)).await;

    assert!(
        !created_profile_dir.exists(),
        "early-cancelled browser profile dir leaked: {}",
        created_profile_dir.display()
    );
    let _ = std::fs::remove_dir_all(&stub_dir);
}

