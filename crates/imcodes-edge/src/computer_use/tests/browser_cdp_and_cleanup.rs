use super::*;

#[cfg(unix)]
#[test]
pub(super) fn resolve_browser_profile_parent_dir_handles_macos_aqua_linux_drop_and_fallback() {
    use std::os::unix::fs::PermissionsExt;

    let probe_root = PathBuf::from("/tmp").join(format!("imcodes_profile_parent_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&probe_root).unwrap();
    let private_dir = probe_root.join("private_0700");
    let shared_dir = probe_root.join("shared_0755");
    std::fs::create_dir_all(&private_dir).unwrap();
    std::fs::create_dir_all(&shared_dir).unwrap();
    std::fs::set_permissions(&private_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::set_permissions(&shared_dir, std::fs::Permissions::from_mode(0o755)).unwrap();

    let cur_uid = unsafe { libc::geteuid() };
    let cur_gid = unsafe { libc::getegid() };
    let other_uid = if cur_uid == 1000 { 1001 } else { 1000 };
    let other_gid = if cur_gid == 1000 { 1001 } else { 1000 };

    // macOS RootAqua with valid user temp_dir uses aqua.temp_dir even if default_temp is 0700
    assert_eq!(
        resolve_browser_profile_parent_dir(
            &private_dir,
            Some("/var/folders/vg/aqua_user/T/"),
            Some((501, 20)),
        ),
        PathBuf::from("/var/folders/vg/aqua_user/T/")
    );

    // macOS RootAqua with empty/whitespace aqua.temp_dir falls back to /tmp
    assert_eq!(
        resolve_browser_profile_parent_dir(&private_dir, Some("   "), Some((501, 20))),
        PathBuf::from("/tmp")
    );

    // Linux privilege drop to another user cannot traverse 0700 parent -> falls back to /tmp
    assert_eq!(
        resolve_browser_profile_parent_dir(&private_dir, None, Some((other_uid, other_gid))),
        PathBuf::from("/tmp")
    );

    // Linux privilege drop with traversable 0755 parent -> preserves default_temp
    assert_eq!(
        resolve_browser_profile_parent_dir(&shared_dir, None, Some((other_uid, other_gid))),
        shared_dir
    );

    // Non-root local run (no drop) preserves default_temp even if 0700
    assert_eq!(
        resolve_browser_profile_parent_dir(&private_dir, None, None),
        private_dir
    );

    let _ = std::fs::remove_dir_all(&probe_root);
}

#[cfg(unix)]
#[test]
pub(super) fn exclusive_browser_profile_dir_rejects_symlink_replacement_and_chown_failure() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    let probe_root = PathBuf::from("/tmp").join(format!("imcodes_profile_excl_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&probe_root).unwrap();

    // 1. Pre-existing symlink at target path MUST fail exclusively and leave symlink target untouched
    let victim_dir = probe_root.join("victim");
    std::fs::create_dir_all(&victim_dir).unwrap();
    std::fs::set_permissions(&victim_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    let victim_meta_before = std::fs::metadata(&victim_dir).unwrap();
    let symlink_path = probe_root.join("imcodes-browser-symlink");
    std::os::unix::fs::symlink(&victim_dir, &symlink_path).unwrap();

    let mut chown_called = false;
    let err = create_exclusive_owned_dir_with(&symlink_path, Some((501, 20)), |_, _, _| {
        chown_called = true;
        Ok(())
    })
    .unwrap_err();
    assert!(err.starts_with("browser_profile_dir_failed:"), "{err}");
    assert!(!chown_called, "chown must never be attempted when symlink exists at path");
    let victim_meta_after = std::fs::metadata(&victim_dir).unwrap();
    assert_eq!(victim_meta_after.uid(), victim_meta_before.uid());
    assert_eq!(victim_meta_after.gid(), victim_meta_before.gid());
    assert_eq!(victim_meta_after.mode(), victim_meta_before.mode());

    // 2. fchown_dir_nofollow rejects symlinks directly, and fchown failure cleans up created dir
    let cur_uid = unsafe { libc::geteuid() };
    let other_uid = if cur_uid == 1000 { 1001 } else { 1000 };
    let cur_gid = unsafe { libc::getegid() };
    let other_gid = if cur_gid == 1000 { 1001 } else { 1000 };
    assert!(
        fchown_dir_nofollow(&symlink_path, cur_uid, cur_gid).is_err(),
        "fchown_dir_nofollow must reject symlink paths"
    );
    let _ = std::fs::remove_file(&symlink_path);

    let fail_dir = probe_root.join("imcodes-browser-chown-fail");
    let err = create_exclusive_owned_dir_with(&fail_dir, Some((501, 20)), |_, _, _| {
        Err(std::io::Error::from_raw_os_error(libc::EPERM))
    })
    .unwrap_err();
    assert!(err.starts_with("browser_profile_chown_failed:"), "{err}");
    assert!(!fail_dir.exists(), "created profile dir must be removed on fchown failure");

    if cur_uid != 0 {
        // Non-root real kernel fchown to another UID must fail with EPERM and clean up both aqua_temp candidate and /tmp fallback
        let err = create_browser_user_data_dir_with(
            &probe_root,
            Some(probe_root.to_str().unwrap()),
            Some((other_uid, other_gid)),
            fchown_dir_fd,
        )
        .unwrap_err();
        assert!(err.contains("browser_profile_chown_failed:"), "{err}");
        let remaining: Vec<_> = std::fs::read_dir(&probe_root)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("imcodes-browser-"))
            .collect();
        assert!(remaining.is_empty(), "failed profile dir leaked: {remaining:?}");
    }

    // 3. Same-owner create_browser_user_data_dir_with succeeds exclusively with 0700 mode
    let created = create_browser_user_data_dir_with(
        &probe_root,
        Some(probe_root.to_str().unwrap()),
        Some((cur_uid, cur_gid)),
        fchown_dir_fd,
    )
    .unwrap();
    let meta = std::fs::symlink_metadata(&created).unwrap();
    assert!(meta.is_dir());
    assert!(!meta.file_type().is_symlink());
    assert_eq!(meta.mode() & 0o777, 0o700);
    let _ = std::fs::remove_dir_all(&created);

    let _ = std::fs::remove_dir_all(&probe_root);
}

#[cfg(unix)]
#[tokio::test]
pub(super) async fn wait_for_cdp_fails_immediately_on_early_child_exit_zero_and_nonzero() {
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    for exit_code in [0i32, 1i32] {
        let port = reserve_free_port().unwrap();
        let base = format!("http://127.0.0.1:{port}");
        let child = tokio::process::Command::new("/bin/sh")
            .args(["-c", &format!("exit {exit_code}")])
            .spawn()
            .unwrap();
        let pid = child.id().unwrap_or(0);
        let mut handle = SpawnedBrowserHandle::TokioChild { child, pid };
        let start = Instant::now();
        let err = wait_for_cdp(&http, &base, Some(&mut handle), start + Duration::from_secs(10))
            .await
            .unwrap_err();
        assert_eq!(err, format!("browser_process_exited:{exit_code}"));
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "wait_for_cdp did not fail fast on exit {exit_code}: {:?}",
            start.elapsed()
        );
    }
}

#[cfg(unix)]
#[test]
pub(super) fn macos_disclaimed_spawn_trampoline_validation_and_command_specs() {
    let aidesk_bin = PathBuf::from(
        "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent",
    );
    let ocu_bin = PathBuf::from(
        "/Library/Application Support/imcodes-node-computer-use/Open Computer Use.app/Contents/MacOS/OpenComputerUse",
    );
    let trampoline = PathBuf::from("/usr/local/bin/imcodes-node-macos");

    assert!(is_macos_disclaimed_ocu_target(&aidesk_bin));
    assert!(is_macos_disclaimed_ocu_target(&ocu_bin));
    assert!(!is_macos_disclaimed_ocu_target(Path::new("/tmp/open-computer-use")));

    // Legacy reclaim guard must ONLY match aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent
    // and NEVER trigger when falling back to standalone Open Computer Use.app.
    assert!(is_macos_aidesk_ocu_binary(&aidesk_bin));
    assert!(!is_macos_aidesk_ocu_binary(&ocu_bin));
    assert!(!is_macos_aidesk_ocu_binary(Path::new(
        "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/Helpers/OpenComputerUse"
    )));
    assert!(!is_macos_aidesk_ocu_binary(Path::new(
        "/usr/local/bin/open-computer-use"
    )));

    // 1. Validation rejects empty, relative, null-byte, and unverified executables.
    assert_eq!(
        validate_disclaimed_macos_spawn_args_with(&[], |_| unreachable!()).unwrap_err(),
        "missing_target_binary"
    );
    assert_eq!(
        validate_disclaimed_macos_spawn_args_with(
            &["aidesk-agent".to_string(), "mcp".to_string()],
            |_| unreachable!()
        )
        .unwrap_err(),
        "relative_target_binary_rejected"
    );
    assert_eq!(
        validate_disclaimed_macos_spawn_args_with(
            &["/tmp/evil".to_string(), "mcp".to_string()],
            |_| None
        )
        .unwrap_err(),
        "unverified_target_binary"
    );
    assert_eq!(
        validate_disclaimed_macos_spawn_args_with(
            &[
                aidesk_bin.to_string_lossy().into_owned(),
                "bad\0arg".to_string()
            ],
            |p| Some(p.to_path_buf())
        )
        .unwrap_err(),
        "invalid_target_arg"
    );

    let (verified, forwarded) = validate_disclaimed_macos_spawn_args_with(
        &[
            aidesk_bin.to_string_lossy().into_owned(),
            "mcp".to_string(),
        ],
        |p| Some(p.to_path_buf()),
    )
    .unwrap();
    assert_eq!(verified, aidesk_bin);
    assert_eq!(forwarded, vec!["mcp".to_string()]);

    // 2. RootAqua wraps via launchctl asuser + sudo + env + trampoline --internal-spawn-disclaimed.
    let root_target = MacosOcuSpawnTarget::RootAqua {
        uid: 501,
        name: "k".to_string(),
        home: "/Users/k".to_string(),
        temp_dir: "/var/folders/tmp".to_string(),
    };
    let (prog, args) = build_macos_ocu_spawn_command_spec(
        &root_target,
        &aidesk_bin,
        Some(&trampoline),
    );
    assert_eq!(prog, PathBuf::from("/bin/launchctl"));
    assert_eq!(
        args,
        vec![
            "asuser",
            "501",
            "/usr/bin/sudo",
            "-n",
            "-u",
            "k",
            "/usr/bin/env",
            "HOME=/Users/k",
            "TMPDIR=/var/folders/tmp",
            "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            "/usr/local/bin/imcodes-node-macos",
            "--internal-spawn-disclaimed",
            "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent",
            "mcp",
        ]
    );

    // Fallback when current_exe() is unreachable by aqua.uid runs binary directly cleanly.
    let (fb_prog, fb_args) =
        build_macos_ocu_spawn_command_spec(&root_target, &aidesk_bin, None);
    assert_eq!(fb_prog, PathBuf::from("/bin/launchctl"));
    assert!(!fb_args.contains(&INTERNAL_SPAWN_DISCLAIMED_FLAG.to_string()));
    assert_eq!(
        &fb_args[fb_args.len() - 2..],
        &[
            "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent",
            "mcp",
        ]
    );

    // 3. NonRootCurrentUser uses trampoline --internal-spawn-disclaimed when available.
    let (nr_prog, nr_args) = build_macos_ocu_spawn_command_spec(
        &MacosOcuSpawnTarget::NonRootCurrentUser,
        &aidesk_bin,
        Some(&trampoline),
    );
    assert_eq!(nr_prog, trampoline);
    assert_eq!(
        nr_args,
        vec![
            "--internal-spawn-disclaimed",
            "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent",
            "mcp",
        ]
    );
}

#[test]
pub(super) fn browser_launch_args_keeps_automation_controlled_and_builds_ua_metadata() {
    let dir = Path::new("/tmp/test-browser-profile");
    let empty = Map::new();
    for (is_linux, has_display) in [(false, true), (true, true), (true, false)] {
        let launch_args = build_browser_launch_args_for_display(dir, &empty, is_linux, has_display, 9222);
        assert!(
            launch_args
                .iter()
                .any(|a| a == "--disable-blink-features=AutomationControlled"),
            "must retain --disable-blink-features=AutomationControlled: {launch_args:?}"
        );
    }

    let normalized_ua = normalize_browser_user_agent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.6778.86 Safari/537.36",
    );
    assert!(!normalized_ua.contains("HeadlessChrome"));
    let meta = build_browser_user_agent_metadata(&normalized_ua).expect("chrome metadata");
    assert_eq!(meta["platform"], json!("macOS"));
    assert_eq!(meta["mobile"], json!(false));
    assert_eq!(meta["bitness"], json!("64"));
    let brands = meta["brands"].as_array().unwrap();
    assert!(brands.iter().any(|b| b["brand"] == json!("Google Chrome") && b["version"] == json!("131")));
    assert!(!meta.to_string().contains("HeadlessChrome"));

    let edge_meta = build_browser_user_agent_metadata(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.51",
    )
    .expect("edge metadata");
    assert_eq!(edge_meta["platform"], json!("Windows"));
    assert!(edge_meta["brands"]
        .as_array()
        .unwrap()
        .iter()
        .any(|b| b["brand"] == json!("Microsoft Edge")));

    assert!(build_browser_user_agent_metadata("CustomAgent/1.0").is_none());
}

#[cfg(unix)]
#[test]
pub(super) fn macos_disclaimed_browser_whitelist_and_command_specs() {
    let chrome = PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    let edge = PathBuf::from("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
    let chromium = PathBuf::from("/Applications/Chromium.app/Contents/MacOS/Chromium");
    let trampoline = PathBuf::from("/Library/Application Support/imcodes-node/imcodes-node-macos");

    assert!(is_macos_disclaimed_browser_target(&chrome));
    assert!(is_macos_disclaimed_browser_target(&edge));
    assert!(is_macos_disclaimed_browser_target(&chromium));
    assert!(is_macos_disclaimed_target(&chrome));

    // Reject untrusted /tmp, relative, traversal, symlink, or unsigned override paths.
    assert!(!is_macos_disclaimed_browser_target(Path::new("/tmp/Google Chrome")));
    assert!(!is_macos_disclaimed_browser_target(Path::new("Google Chrome")));
    assert!(!is_macos_disclaimed_browser_target(Path::new(
        "/Applications/Google Chrome.app/Contents/MacOS/../../MacOS/Google Chrome"
    )));
    assert!(!is_macos_disclaimed_browser_target(Path::new(
        "/Users/k/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    )));

    assert!(verify_macos_disclaimed_browser_candidate_with(
        &chrome,
        |_| true,
        |_| true,
        |_, spec| spec.bundle_id == "com.google.Chrome" && spec.team_id.as_deref() == Some("EQHXZ8M8AV"),
    )
    .is_some());
    assert!(verify_macos_disclaimed_browser_candidate_with(
        &chrome,
        |_| false, // symlink present
        |_| true,
        |_, _| true,
    )
    .is_none());
    assert!(verify_macos_disclaimed_browser_candidate_with(
        &chrome,
        |_| true,
        |_| true,
        |_, _| false, // bad signature
    )
    .is_none());

    let launch_args = vec![
        "--remote-debugging-port=9222".to_string(),
        "--no-first-run".to_string(),
        "about:blank".to_string(),
    ];
    let root_target = MacosOcuSpawnTarget::RootAqua {
        uid: 501,
        name: "k".to_string(),
        home: "/Users/k".to_string(),
        temp_dir: "/var/folders/tmp".to_string(),
    };
    let (r_prog, r_args) = build_macos_browser_spawn_command_spec(
        &root_target,
        &chrome,
        &launch_args,
        Some(&trampoline),
    );
    assert_eq!(r_prog, PathBuf::from("/bin/launchctl"));
    assert!(r_args.contains(&INTERNAL_SPAWN_DISCLAIMED_FLAG.to_string()));
    assert!(r_args.ends_with(&[
        "/Library/Application Support/imcodes-node/imcodes-node-macos".to_string(),
        "--internal-spawn-disclaimed".to_string(),
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".to_string(),
        "--remote-debugging-port=9222".to_string(),
        "--no-first-run".to_string(),
        "about:blank".to_string(),
    ]));

    let (nr_prog, nr_args) = build_macos_browser_spawn_command_spec(
        &MacosOcuSpawnTarget::NonRootCurrentUser,
        &chrome,
        &launch_args,
        Some(&trampoline),
    );
    assert_eq!(nr_prog, trampoline);
    assert_eq!(nr_args[0], INTERNAL_SPAWN_DISCLAIMED_FLAG);
    assert_eq!(nr_args[1], chrome.to_string_lossy());
    assert_eq!(&nr_args[2..], launch_args.as_slice());
}

#[tokio::test]
pub(super) async fn cdp_session_config_skips_runtime_enable_and_falls_back_without_metadata() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ws_url = format!("ws://127.0.0.1:{}/devtools/page/1", addr.port());
    let recorded = Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
    let recorded_srv = Arc::clone(&recorded);

    let srv = tokio::spawn(async move {
        let Ok((mut stream, _)) = listener.accept().await else {
            return;
        };
        let mut buf = vec![0u8; 4096];
        let n = stream.read(&mut buf).await.unwrap_or(0);
        if n == 0 {
            return;
        }
        let req = String::from_utf8_lossy(&buf[..n]).to_string();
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
        stream.write_all(hs.as_bytes()).await.unwrap();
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
            let method = val["method"].as_str().unwrap_or("").to_string();
            let params = val["params"].clone();
            recorded_srv.lock().unwrap().push((method.clone(), params.clone()));
            if method == "Emulation.setUserAgentOverride" && params.get("userAgentMetadata").is_some() {
                let err_resp = json!({
                    "id": id,
                    "error": { "code": -32602, "message": "Invalid parameters: userAgentMetadata unsupported" }
                });
                let _ = ws.send(Message::Text(err_resp.to_string().into())).await;
                continue;
            }
            let result = if method == "Runtime.evaluate" {
                json!({ "result": { "value": null } })
            } else {
                json!({})
            };
            if ws
                .send(Message::Text(json!({ "id": id, "result": result }).to_string().into()))
                .await
                .is_err()
            {
                break;
            }
        }
    });

    let empty = Map::new();
    let client = connect_and_configure_page(
        &ws_url,
        &empty,
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/130.0.0.0 Safari/537.36",
        Instant::now() + Duration::from_secs(5),
    )
    .await
    .unwrap();
    client.close();
    let _ = tokio::time::timeout(Duration::from_secs(2), srv).await;

    let calls = recorded.lock().unwrap();
    let methods: Vec<&str> = calls.iter().map(|(m, _)| m.as_str()).collect();
    assert!(!methods.contains(&"Runtime.enable"), "must not unconditionally call Runtime.enable: {methods:?}");
    let ua_calls: Vec<&Value> = calls
        .iter()
        .filter(|(m, _)| m == "Emulation.setUserAgentOverride")
        .map(|(_, p)| p)
        .collect();
    assert_eq!(ua_calls.len(), 2);
    assert!(ua_calls[0].get("userAgentMetadata").is_some());
    assert_eq!(
        ua_calls[1]["userAgent"].as_str().unwrap().contains("HeadlessChrome"),
        false
    );
    assert!(ua_calls[1].get("userAgentMetadata").is_none());
}

#[cfg(unix)]
#[test]
pub(super) fn unix_trampoline_accessibility_check_rejects_root_only_parent_dirs() {
    let exe = Path::new("/var/root/bin/imcodes-edge");
    let root_only_ok = is_path_executable_by_unix_user_with(exe, 501, 20, |p| match p.to_str() {
        Some("/" | "/var") => Some((true, false, 0o755, 0, 0)),
        Some("/var/root") => Some((true, false, 0o700, 0, 0)),
        Some("/var/root/bin") => Some((true, false, 0o755, 0, 0)),
        Some("/var/root/bin/imcodes-edge") => Some((false, true, 0o755, 0, 0)),
        _ => None,
    });
    assert!(!root_only_ok, "0700 root parent dir must fail accessibility for uid 501");

    let public_ok = is_path_executable_by_unix_user_with(
        Path::new("/usr/local/bin/imcodes-edge"),
        501,
        20,
        |p| match p.to_str() {
            Some("/" | "/usr" | "/usr/local" | "/usr/local/bin") => {
                Some((true, false, 0o755, 0, 0))
            }
            Some("/usr/local/bin/imcodes-edge") => Some((false, true, 0o755, 0, 0)),
            _ => None,
        },
    );
    assert!(public_ok);
}

#[cfg(all(unix, not(target_os = "macos")))]
#[tokio::test]
pub(super) async fn linux_ocu_binary_skips_0700_locked_dir_and_enforces_root_trust_and_session_consistency() {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let root = std::env::temp_dir().join(format!("imcodes_linux_ocu_perm_{}", Uuid::new_v4()));
    let locked_parent = root.join("var_lib_imcodes_node");
    let locked_helper = locked_parent.join("computer-use-helper");
    let locked_bin = locked_helper.join("open-computer-use");
    let locked_to_public_link = locked_helper.join("link-to-public");
    let public_parent = root.join("opt_imcodes");
    let public_helper = public_parent.join("computer-use-helper").join("linux-x64");
    let public_bin = public_helper.join("open-computer-use");
    let public_good_link = public_helper.join("good-link");
    let public_rel_bad_link = public_helper.join("rel-bad-link");
    let state_dir = root.join("etc_imcodes_node");
    let symlink_escape = public_helper.join("open-computer-use-escape");

    std::fs::create_dir_all(&locked_helper).unwrap();
    std::fs::create_dir_all(&public_helper).unwrap();
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::write(&locked_bin, b"#!/bin/sh\necho locked\n").unwrap();
    std::fs::write(&public_bin, b"#!/bin/sh\necho public\n").unwrap();
    std::os::unix::fs::symlink(&locked_bin, &symlink_escape).unwrap();
    std::os::unix::fs::symlink(&public_bin, &locked_to_public_link).unwrap();
    std::os::unix::fs::symlink(&public_bin, &public_good_link).unwrap();
    std::os::unix::fs::symlink("../../../var_lib_imcodes_node/computer-use-helper/open-computer-use", &public_rel_bad_link).unwrap();

    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::set_permissions(&public_parent, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::set_permissions(
        public_parent.join("computer-use-helper"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    std::fs::set_permissions(&public_helper, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::set_permissions(&public_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::set_permissions(&locked_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::set_permissions(&locked_helper, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::set_permissions(&locked_parent, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::set_permissions(&state_dir, std::fs::Permissions::from_mode(0o700)).unwrap();

    // Simulate a target desktop user different from the owner of `locked_parent` (0700).
    let cur_uid = unsafe { libc::geteuid() };
    let other_uid = if cur_uid == 1000 { 2000 } else { 1000 };
    let other_gid = other_uid;

    // P0 #1: Symlink INSIDE a private 0700 dir pointing to an accessible 0755 target MUST be rejected
    // because execve(original_path) under dropped privileges fails traversing the 0700 parent!
    assert!(
        !is_path_executable_by_unix_user_real(&locked_to_public_link, other_uid, other_gid),
        "symlink inside 0700 parent pointing to 0755 binary must be rejected"
    );
    assert!(
        !is_path_executable_by_unix_user_real(&public_rel_bad_link, other_uid, other_gid),
        "relative symlink resolving through 0700 parent must be rejected"
    );
    assert!(
        is_path_executable_by_unix_user_real(&public_good_link, other_uid, other_gid),
        "symlink along accessible 0755 chain pointing to 0755 target must be accepted"
    );

    let selected = select_open_computer_use_binary_with(
        &[
            locked_bin.clone(),
            locked_to_public_link.clone(),
            symlink_escape.clone(),
            public_rel_bad_link.clone(),
            public_bin.clone(),
        ],
        false,
        None,
        None,
        |p| is_path_executable_by_unix_user_real(p, other_uid, other_gid),
        |p| Ok(p.to_path_buf()),
    );
    assert_eq!(
        selected,
        Ok(public_bin.clone()),
        "must skip 0700-parented bins, symlinks inside 0700 dirs, and symlink-escaped candidates"
    );

    // Explicit IMCODES_COMPUTER_USE_EXE pointing to an inaccessible 0700-parented binary or symlink fails closed.
    for bad_explicit in [&locked_bin, &locked_to_public_link] {
        let explicit_locked = select_open_computer_use_binary_with(
            std::slice::from_ref(&public_bin),
            false,
            bad_explicit.to_str(),
            Some(public_bin.clone()),
            |p| is_path_executable_by_unix_user_real(p, other_uid, other_gid),
            |p| Ok(p.to_path_buf()),
        );
        assert_eq!(explicit_locked, Err("open_computer_use_helper_unavailable"));
    }

    // Linux candidate list includes /opt/imcodes/computer-use-helper paths.
    let linux_cands = non_macos_open_computer_use_candidates(
        Some(&state_dir),
        None,
        None,
        None,
        "linux",
        "x86_64",
    );
    assert!(linux_cands.contains(&PathBuf::from("/opt/imcodes/computer-use-helper/open-computer-use")));
    assert!(linux_cands.contains(&PathBuf::from(
        "/opt/imcodes/computer-use-helper/linux-x64/open-computer-use"
    )));

    // P0 #3: System helper reuse check rejects untrusted pre-existing owner/mode/symlink and accepts clean root chain.
    let dir_meta = |uid: u32, mode: u32| UnixPathMeta {
        is_dir: true,
        is_file: false,
        is_symlink: false,
        mode,
        uid,
        gid: uid,
    };
    let file_meta = |uid: u32, mode: u32| UnixPathMeta {
        is_dir: false,
        is_file: true,
        is_symlink: false,
        mode,
        uid,
        gid: uid,
    };
    let target_sys_bin = Path::new("/opt/imcodes/computer-use-helper/linux-x64/open-computer-use");
    assert!(is_path_trusted_root_chain_with(
        target_sys_bin,
        None,
        0,
        |p| match p.to_str() {
            Some("/" | "/opt" | "/opt/imcodes" | "/opt/imcodes/computer-use-helper" | "/opt/imcodes/computer-use-helper/linux-x64") => {
                Some(dir_meta(0, 0o755))
            }
            Some("/opt/imcodes/computer-use-helper/linux-x64/open-computer-use") => Some(file_meta(0, 0o755)),
            _ => None,
        },
        |_| None,
    ));
    // Wrong owner on /opt/imcodes must be rejected for reuse.
    assert!(!is_path_trusted_root_chain_with(
        target_sys_bin,
        None,
        0,
        |p| match p.to_str() {
            Some("/" | "/opt" | "/opt/imcodes/computer-use-helper" | "/opt/imcodes/computer-use-helper/linux-x64") => {
                Some(dir_meta(0, 0o755))
            }
            Some("/opt/imcodes") => Some(dir_meta(1000, 0o755)),
            Some("/opt/imcodes/computer-use-helper/linux-x64/open-computer-use") => Some(file_meta(0, 0o755)),
            _ => None,
        },
        |_| None,
    ));
    // Group/world-writable directory (0775) or binary (0777) must be rejected for reuse.
    assert!(!is_path_trusted_root_chain_with(
        target_sys_bin,
        None,
        0,
        |p| match p.to_str() {
            Some("/" | "/opt" | "/opt/imcodes" | "/opt/imcodes/computer-use-helper") => Some(dir_meta(0, 0o755)),
            Some("/opt/imcodes/computer-use-helper/linux-x64") => Some(dir_meta(0, 0o775)),
            Some("/opt/imcodes/computer-use-helper/linux-x64/open-computer-use") => Some(file_meta(0, 0o755)),
            _ => None,
        },
        |_| None,
    ));
    assert!(!is_path_trusted_root_chain_with(
        target_sys_bin,
        None,
        0,
        |p| match p.to_str() {
            Some("/" | "/opt" | "/opt/imcodes" | "/opt/imcodes/computer-use-helper" | "/opt/imcodes/computer-use-helper/linux-x64") => {
                Some(dir_meta(0, 0o755))
            }
            Some("/opt/imcodes/computer-use-helper/linux-x64/open-computer-use") => Some(file_meta(1000, 0o755)),
            _ => None,
        },
        |_| None,
    ));

    // P0 #3 (real fd chain): ensure_trusted_dir_chain_from rejects pre-existing untrusted owner/mode & symlinks,
    // and verifies cache/atomic_write_file_at inside the opened dirfd.
    let trusted_anchor = root.join("trusted_opt_anchor");
    std::fs::create_dir_all(&trusted_anchor).unwrap();
    std::fs::set_permissions(&trusted_anchor, std::fs::Permissions::from_mode(0o755)).unwrap();

    let (sys_dest, sys_fd) = ensure_trusted_dir_chain_from(
        &trusted_anchor,
        &["imcodes", "computer-use-helper", "linux-x64"],
        0,
        0,
        cur_uid,
    )
    .unwrap();
    assert_eq!(sys_dest, trusted_anchor.join("imcodes/computer-use-helper/linux-x64"));
    for d in [
        trusted_anchor.join("imcodes"),
        trusted_anchor.join("imcodes/computer-use-helper"),
        sys_dest.clone(),
    ] {
        assert_eq!(std::fs::metadata(d).unwrap().permissions().mode() & 0o777, 0o755);
    }
    assert_eq!(
        std::fs::metadata(&state_dir).unwrap().permissions().mode() & 0o777,
        0o700
    );

    // Pre-existing group-writable dir MUST fail closed (never fchmodded into acceptance).
    let writable_anchor = root.join("writable_anchor");
    std::fs::create_dir_all(writable_anchor.join("imcodes")).unwrap();
    std::fs::set_permissions(&writable_anchor, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::set_permissions(writable_anchor.join("imcodes"), std::fs::Permissions::from_mode(0o775)).unwrap();
    let writable_err = ensure_trusted_dir_chain_from(
        &writable_anchor,
        &["imcodes", "computer-use-helper", "linux-x64"],
        0,
        0,
        cur_uid,
    );
    assert!(writable_err.is_err(), "pre-existing 0775 dir must fail closed: {writable_err:?}");

    // Pre-existing wrong-owner dir MUST fail closed (never fchowned).
    let wrong_owner_uid = if cur_uid == 0 { 1000 } else { 0 };
    let owner_err = ensure_trusted_dir_chain_from(
        &trusted_anchor,
        &["imcodes", "computer-use-helper", "linux-x64"],
        0,
        0,
        wrong_owner_uid,
    );
    assert!(owner_err.is_err(), "wrong-owner pre-existing dir must fail closed: {owner_err:?}");

    // Rejects symlink components in system helper chain.
    let sym_anchor = root.join("sym_anchor");
    std::fs::create_dir_all(&sym_anchor).unwrap();
    std::fs::set_permissions(&sym_anchor, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::os::unix::fs::symlink(&public_helper, sym_anchor.join("imcodes")).unwrap();
    let sym_err = ensure_trusted_dir_chain_from(
        &sym_anchor,
        &["imcodes", "computer-use-helper", "linux-x64"],
        0,
        0,
        cur_uid,
    );
    assert!(sym_err.is_err(), "symlink helper dir must fail closed: {sym_err:?}");

    // Cache hit inside trusted dirfd rejects writable (0777) binary, accepts clean atomic write.
    let fake_sha = "a".repeat(64);
    std::fs::write(sys_dest.join("open-computer-use"), b"#!/bin/sh\n").unwrap();
    std::fs::set_permissions(sys_dest.join("open-computer-use"), std::fs::Permissions::from_mode(0o777)).unwrap();
    std::fs::write(sys_dest.join(OCU_SOURCE_DIGEST_FILENAME), format!("{fake_sha}\n")).unwrap();
    assert!(!is_trusted_linux_root_helper_cached_at(
        sys_fd.as_raw_fd(),
        "open-computer-use",
        OCU_SOURCE_DIGEST_FILENAME,
        &fake_sha,
        cur_uid,
    ));
    atomic_write_file_at(sys_fd.as_raw_fd(), ".ocu.tmp", "open-computer-use", b"#!/bin/sh\necho ok\n", 0o755).unwrap();
    atomic_write_file_at(
        sys_fd.as_raw_fd(),
        ".digest.tmp",
        OCU_SOURCE_DIGEST_FILENAME,
        format!("{fake_sha}\n").as_bytes(),
        0o644,
    )
    .unwrap();
    assert!(is_trusted_linux_root_helper_cached_at(
        sys_fd.as_raw_fd(),
        "open-computer-use",
        OCU_SOURCE_DIGEST_FILENAME,
        &fake_sha,
        cur_uid,
    ));
    drop(sys_fd);

    // Non-root selects state_dir/computer-use-helper/<arch> and keeps state_dir at 0700.
    let nonroot_dest = ensure_linux_nonroot_ocu_dest_dir(&state_dir, "linux-x64").unwrap();
    assert_eq!(
        nonroot_dest,
        state_dir.join("computer-use-helper").join("linux-x64")
    );
    assert_eq!(
        std::fs::metadata(&state_dir).unwrap().permissions().mode() & 0o777,
        0o700
    );

    // PATH lookup for dropped-privilege target user skips 0700-locked dir and selects 0755 dir.
    let joined_path = std::env::join_paths([&locked_helper, &public_helper]).unwrap();
    let path_found = find_in_path_matching_with(
        "open-computer-use",
        Some(joined_path.as_os_str()),
        None,
        |p| is_path_executable_by_unix_user_real(p, other_uid, other_gid),
    );
    assert_eq!(path_found, Some(public_bin.clone()));

    // P0 #2: Single desktop context binds selection + spawn across session switches, and fails closed when no desktop user exists.
    let user_a_bin = root.join("user_a_ocu");
    let user_b_bin = root.join("user_b_ocu");
    let make_ctx = |uid: u32, name: &str| LinuxDesktopContext {
        user: Some(crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
            name: name.to_string(),
            uid,
            gid: uid,
            home: format!("/home/{name}"),
        }),
        env: HashMap::new(),
        has_graphical_display: true,
    };

    // Case 2a: root without active desktop user must NEVER fall back to root executable check.
    let res_calls = AtomicUsize::new(0);
    let no_user_res = prepare_linux_ocu_launch_with(
        Some(&state_dir),
        false,
        true,
        true,
        || async { Err("linux_no_active_desktop_user") },
        |_, _| {
            res_calls.fetch_add(1, Ordering::SeqCst);
            Ok(public_bin.clone())
        },
        || async { Ok::<(), (&'static str, String)>(()) },
        |_| async { Ok(Ok(public_bin.clone())) },
    )
    .await;
    assert!(matches!(no_user_res, Err((ref e, false)) if e == "linux_no_active_desktop_user"));
    assert_eq!(res_calls.load(Ordering::SeqCst), 0);

    // Case 2b: fast-path selection invokes resolve_ctx exactly once and returns consistent (bin, ctx).
    let fast_ctx_calls = AtomicUsize::new(0);
    let (fast_bin, fast_ctx) = prepare_linux_ocu_launch_with(
        Some(&state_dir),
        false,
        true,
        true,
        || {
            let n = fast_ctx_calls.fetch_add(1, Ordering::SeqCst);
            async move {
                assert_eq!(n, 0);
                Ok(make_ctx(1000, "alice"))
            }
        },
        |_, target| match target {
            Some((1000, 1000)) => Ok(user_a_bin.clone()),
            _ => Err("open_computer_use_helper_unavailable"),
        },
        || async { Ok::<(), (&'static str, String)>(()) },
        |_| async { unreachable!("install must not run on fast hit") },
    )
    .await
    .unwrap();
    assert_eq!(fast_ctx_calls.load(Ordering::SeqCst), 1);
    assert_eq!(fast_bin, user_a_bin);
    assert_eq!(fast_ctx.user.unwrap().uid, 1000);

    // Case 2c: session switches UserA -> UserB during install -> post-install re-resolves UserB and re-selects UserB_bin.
    let switch_phase = AtomicUsize::new(0);
    let (switched_bin, switched_ctx) = prepare_linux_ocu_launch_with(
        Some(&state_dir),
        false,
        true,
        true,
        || {
            let phase = switch_phase.load(Ordering::SeqCst);
            async move {
                if phase == 0 {
                    Ok(make_ctx(1000, "alice"))
                } else {
                    Ok(make_ctx(2000, "bob"))
                }
            }
        },
        |_, target| {
            let phase = switch_phase.load(Ordering::SeqCst);
            if phase == 0 {
                // Before install finishes, helper isn't installed yet.
                Err("open_computer_use_helper_unavailable")
            } else {
                // After install + session switch, MUST be called with UserB (2000, 2000), NOT stale UserA (1000, 1000).
                assert_eq!(target, Some((2000, 2000)));
                Ok(user_b_bin.clone())
            }
        },
        || async { Ok::<(), (&'static str, String)>(()) },
        |_| {
            switch_phase.store(1, Ordering::SeqCst);
            async { Ok(Ok(user_b_bin.clone())) }
        },
    )
    .await
    .unwrap();
    assert_eq!(switched_bin, user_b_bin);
    assert_eq!(switched_ctx.user.unwrap().uid, 2000);

    // Relative helper paths MUST anchor against the selection base (daemon cwd) into an absolute
    // path preserving original components, and OcuMcpClient spawn with a distinct target home must
    // execute the checked helper (never a same-named decoy inside target_home) and fail closed when unreachable.
    let daemon_cwd = root.join("daemon_cwd");
    let target_home = root.join("target_home");
    std::fs::create_dir_all(daemon_cwd.join("rel_sub")).unwrap();
    std::fs::create_dir_all(daemon_cwd.join("locked_rel")).unwrap();
    std::fs::create_dir_all(target_home.join("rel_sub")).unwrap();
    std::fs::create_dir_all(target_home.join("only_in_home")).unwrap();

    let daemon_ocu_marker = daemon_cwd.join("ran_from_daemon.txt");
    let home_ocu_marker = target_home.join("ran_from_home.txt");
    let mcp_stub = |marker: &Path| {
        format!(
            "#!/bin/sh\necho hit > \"{}\"\nwhile IFS= read -r line; do\n  id=$(printf '%s\\n' \"$line\" | sed -n 's/.*\"id\":\\([0-9]*\\).*/\\1/p')\n  [ -n \"$id\" ] && printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{\"protocolVersion\":\"2025-03-26\",\"capabilities\":{{}},\"serverInfo\":{{\"name\":\"stub\",\"version\":\"1.0\"}}}}}}\\n' \"$id\"\ndone\n",
            marker.display()
        )
    };
    let daemon_rel_real = daemon_cwd.join("rel_sub").join("open-computer-use");
    let home_decoy = target_home.join("rel_sub").join("open-computer-use");
    let home_only_bin = target_home.join("only_in_home").join("open-computer-use");
    std::fs::write(&daemon_rel_real, mcp_stub(&daemon_ocu_marker)).unwrap();
    std::fs::write(&home_decoy, mcp_stub(&home_ocu_marker)).unwrap();
    std::fs::write(&home_only_bin, mcp_stub(&home_ocu_marker)).unwrap();
    for p in [&daemon_cwd, &daemon_cwd.join("rel_sub"), &target_home, &target_home.join("rel_sub"), &target_home.join("only_in_home")] {
        std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    for b in [&daemon_rel_real, &home_decoy, &home_only_bin] {
        std::fs::set_permissions(b, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    // Symlink inside daemon_cwd pointing to public_bin via 0700 dir must still be rejected after anchoring.
    let locked_rel_link = daemon_cwd.join("locked_rel").join("link-ocu");
    std::os::unix::fs::symlink(&public_bin, &locked_rel_link).unwrap();
    std::fs::set_permissions(daemon_cwd.join("locked_rel"), std::fs::Permissions::from_mode(0o700)).unwrap();
    // Accessible symlink chain inside daemon_cwd preserves original components when anchored.
    let daemon_link_dir = daemon_cwd.join("via_link");
    std::os::unix::fs::symlink(daemon_cwd.join("rel_sub"), &daemon_link_dir).unwrap();

    // 1. Relative IMCODES_COMPUTER_USE_EXE resolves against daemon_cwd into an absolute path with
    // original symlink components intact, and spawning with u.home = target_home runs daemon_cwd's binary.
    let resolved_rel_explicit = resolve_non_macos_open_computer_use_binary_with(
        None,
        None,
        None,
        Some("./via_link/open-computer-use"),
        None,
        Some(&daemon_cwd),
        "linux",
        "x86_64",
        false,
        |cand, is_explicit| {
            assert!(cand.is_absolute());
            assert!(is_explicit);
            is_path_executable_by_unix_user_real_in(cand, Some(&daemon_cwd), other_uid, other_gid)
        },
        |p| Ok(p.to_path_buf()),
    )
    .unwrap();
    assert_eq!(resolved_rel_explicit, daemon_cwd.join("via_link").join("open-computer-use"));
    assert!(resolved_rel_explicit.is_absolute());

    #[cfg(target_os = "linux")]
    {
        let cur_gid = unsafe { libc::getegid() };
        let mut env_map = HashMap::new();
        env_map.insert("PATH".to_string(), "/usr/bin:/bin".to_string());
        let spawn_ctx = LinuxDesktopContext {
            user: Some(crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
                name: "targetuser".to_string(),
                uid: cur_uid,
                gid: cur_gid,
                home: target_home.to_string_lossy().into_owned(),
            }),
            env: env_map,
            has_graphical_display: true,
        };
        let (_tx, mut crx) = watch::channel(0u64);
        let mut client = OcuMcpClient::start_with_linux_context(
            resolved_rel_explicit.clone(),
            "owner-rel-test".to_string(),
            None,
            Some(spawn_ctx.clone()),
            Instant::now() + Duration::from_secs(3),
            &mut crx,
            false,
        )
        .await
        .unwrap();
        client.close().await;
        assert!(daemon_ocu_marker.exists(), "must execute checked daemon_cwd binary");
        assert!(!home_ocu_marker.exists(), "must NEVER execute decoy inside target_home");

        // Passing an unanchored relative path directly to Linux OcuMcpClient::spawn must fail closed.
        let unanchored_err = OcuMcpClient::start_with_linux_context(
            PathBuf::from("rel_sub/open-computer-use"),
            "owner-rel-reject".to_string(),
            None,
            Some(spawn_ctx),
            Instant::now() + Duration::from_secs(3),
            &mut crx,
            false,
        )
        .await;
        assert!(
            matches!(unanchored_err, Err(ref e) if e == "open_computer_use_helper_unavailable"),
            "unanchored relative binary must fail closed: {:?}",
            unanchored_err.err()
        );
        assert!(!home_ocu_marker.exists());
    }

    // 2. Relative IMCODES_COMPUTER_USE_EXE that exists ONLY in target_home (missing in daemon_cwd),
    // or traverses a 0700 locked directory in daemon_cwd, or has resolve_cwd=None MUST fail closed
    // without falling back to public_bin candidates.
    for bad_rel in [
        "only_in_home/open-computer-use",
        "locked_rel/link-ocu",
        "rel_sub/../locked_rel/link-ocu",
    ] {
        let res = resolve_non_macos_open_computer_use_binary_with(
            Some(&public_parent),
            None,
            None,
            Some(bad_rel),
            None,
            Some(&daemon_cwd),
            "linux",
            "x86_64",
            false,
            |cand, is_explicit| {
                is_path_executable_by_unix_user_real_in(
                    cand,
                    Some(&daemon_cwd),
                    other_uid,
                    other_gid,
                ) && (is_explicit
                    || is_path_trusted_root_chain_real_in(cand, Some(&daemon_cwd), 0))
            },
            |p| Ok(p.to_path_buf()),
        );
        assert_eq!(res, Err("open_computer_use_helper_unavailable"), "bad_rel={bad_rel}");
    }
    let no_cwd_explicit = resolve_non_macos_open_computer_use_binary_with(
        Some(&public_parent),
        None,
        None,
        Some("rel_sub/open-computer-use"),
        None,
        None,
        "linux",
        "x86_64",
        false,
        |cand, _| is_executable_file(cand),
        |p| Ok(p.to_path_buf()),
    );
    assert_eq!(no_cwd_explicit, Err("open_computer_use_helper_unavailable"));

    // 3. Relative state_dir / helper_dir / PATH anchor to absolute under daemon_cwd and enforce root trust chain.
    let rel_path_nonroot = resolve_non_macos_open_computer_use_binary_with(
        None,
        None,
        None,
        None,
        Some(std::ffi::OsStr::new("rel_sub")),
        Some(&daemon_cwd),
        "linux",
        "x86_64",
        false,
        |cand, _| cand.is_absolute() && cand.starts_with(&root) && is_executable_file(cand),
        |p| Ok(p.to_path_buf()),
    )
    .unwrap();
    assert_eq!(rel_path_nonroot, daemon_rel_real);
    assert!(rel_path_nonroot.is_absolute());

    let rel_helper_nonroot = resolve_non_macos_open_computer_use_binary_with(
        None,
        None,
        Some("rel_sub"),
        None,
        None,
        Some(&daemon_cwd),
        "linux",
        "x86_64",
        false,
        |cand, _| cand.is_absolute() && cand.starts_with(&root) && is_executable_file(cand),
        |p| Ok(p.to_path_buf()),
    )
    .unwrap();
    assert_eq!(rel_helper_nonroot, daemon_rel_real);
    assert!(rel_helper_nonroot.is_absolute());

    // Under root trust check, relative candidates owned by non-root (daemon_cwd/rel_sub) MUST be rejected.
    let rel_untrusted_rejected = resolve_non_macos_open_computer_use_binary_with(
        Some(Path::new("rel_sub")),
        None,
        Some("rel_sub"),
        None,
        Some(std::ffi::OsStr::new("rel_sub")),
        Some(&daemon_cwd),
        "linux",
        "x86_64",
        false,
        |cand, is_explicit| {
            cand.starts_with(&root)
                && is_path_executable_by_unix_user_real_in(
                    cand,
                    Some(&daemon_cwd),
                    other_uid,
                    other_gid,
                )
                && (is_explicit
                    || is_path_trusted_root_chain_real_in(cand, Some(&daemon_cwd), 0))
        },
        |p| Ok(p.to_path_buf()),
    );
    assert_eq!(rel_untrusted_rejected, Err("open_computer_use_helper_unavailable"));

    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(target_os = "macos")]
#[test]
pub(super) fn macos_disclaimed_spawn_forwards_signals_and_preserves_exit_status() {
    let test_dir = std::env::temp_dir().join(format!("imcodes_disclaim_sig_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&test_dir).unwrap();

    // 1. Normal non-zero exit code propagation via waitpid.
    let exit_code = spawn_disclaimed_child_and_wait(
        Path::new("/bin/sh"),
        &["-c".to_string(), "exit 42".to_string()],
    );
    assert_eq!(exit_code, 42);

    // 2. Forwarded SIGTERM, SIGINT, SIGHUP must not be masked in the spawned child
    //    and must terminate the child with 128 + signal.
    for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
        let ready_path = test_dir.join(format!("ready_{sig}"));
        let _ = std::fs::remove_file(&ready_path);
        let ready_path_arg = ready_path.to_string_lossy().into_owned();
        let ready_path_poll = ready_path.clone();

        let sender = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            loop {
                let ready = std::fs::read_to_string(&ready_path_poll)
                    .map(|s| s == "ready")
                    .unwrap_or(false);
                let handler_installed = unsafe {
                    let mut cur: libc::sigaction = std::mem::zeroed();
                    libc::sigaction(sig, std::ptr::null(), &mut cur) == 0
                        && cur.sa_sigaction == forward_disclaimed_signal as usize
                };
                if ready && handler_installed {
                    unsafe {
                        libc::kill(libc::getpid(), sig);
                    }
                    return true;
                }
                if std::time::Instant::now() >= deadline {
                    return false;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        });

        let status = spawn_disclaimed_child_and_wait(
            Path::new("/bin/sh"),
            &[
                "-c".to_string(),
                "printf ready > \"$1\"; exec /bin/sleep 30".to_string(),
                "sh".to_string(),
                ready_path_arg,
            ],
        );
        assert!(
            sender.join().unwrap(),
            "timed out waiting for child ready + signal handler for signal {sig}"
        );
        assert_eq!(
            status,
            128 + sig,
            "expected 128 + {sig} when forwarding unmasked signal {sig}, got {status}"
        );
    }

    // 3. Even when the parent daemon inherits SIGHUP = SIG_IGN (e.g. launchd/nohup/CI),
    //    POSIX_SPAWN_SETSIGDEF resets SIGTERM/SIGINT/SIGHUP to SIG_DFL in the child while
    //    leaving unrelated signals (e.g. SIGUSR1) untouched.
    struct RestoreSigGuard {
        sig: libc::c_int,
        prev: libc::sigaction,
    }
    impl Drop for RestoreSigGuard {
        fn drop(&mut self) {
            unsafe {
                libc::sigaction(self.sig, &self.prev, std::ptr::null_mut());
            }
        }
    }
    let mut ign_sa: libc::sigaction = unsafe { std::mem::zeroed() };
    ign_sa.sa_sigaction = libc::SIG_IGN;
    unsafe { libc::sigemptyset(&mut ign_sa.sa_mask) };
    let mut prev_hup: libc::sigaction = unsafe { std::mem::zeroed() };
    assert_eq!(unsafe { libc::sigaction(libc::SIGHUP, &ign_sa, &mut prev_hup) }, 0);
    let _restore_hup = RestoreSigGuard {
        sig: libc::SIGHUP,
        prev: prev_hup,
    };
    let mut prev_usr1: libc::sigaction = unsafe { std::mem::zeroed() };
    assert_eq!(unsafe { libc::sigaction(libc::SIGUSR1, &ign_sa, &mut prev_usr1) }, 0);
    let _restore_usr1 = RestoreSigGuard {
        sig: libc::SIGUSR1,
        prev: prev_usr1,
    };

    let ready_ign = test_dir.join("ready_sighup_ign");
    let ready_ign_arg = ready_ign.to_string_lossy().into_owned();
    let ready_ign_poll = ready_ign.clone();
    let sender_ign = std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let ready = std::fs::read_to_string(&ready_ign_poll)
                .map(|s| s == "ready")
                .unwrap_or(false);
            let handler_installed = unsafe {
                let mut cur: libc::sigaction = std::mem::zeroed();
                libc::sigaction(libc::SIGHUP, std::ptr::null(), &mut cur) == 0
                    && cur.sa_sigaction == forward_disclaimed_signal as usize
            };
            if ready && handler_installed {
                unsafe {
                    libc::kill(libc::getpid(), libc::SIGHUP);
                }
                return true;
            }
            if std::time::Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    });
    let status_ign = spawn_disclaimed_child_and_wait(
        Path::new("/bin/sh"),
        &[
            "-c".to_string(),
            // Sending SIGUSR1 to self must be ignored (inherited SIG_IGN preserved);
            // then sleep until parent forwards SIGHUP (reset to SIG_DFL via POSIX_SPAWN_SETSIGDEF).
            "kill -USR1 $$; printf ready > \"$1\"; exec /bin/sleep 30".to_string(),
            "sh".to_string(),
            ready_ign_arg,
        ],
    );
    assert!(sender_ign.join().unwrap(), "timed out waiting for child ready under SIGHUP=SIG_IGN");
    assert_eq!(
        status_ign,
        128 + libc::SIGHUP,
        "expected SIGHUP (129) even when parent had SIGHUP=SIG_IGN, got {status_ign}"
    );

    let _ = std::fs::remove_dir_all(&test_dir);
}

#[test]
pub(super) fn ocu_2_protocol_validation_enforces_batch_guardrails_and_return_modes() {
    let valid_action = json!({
        "type": "computer.use",
        "correlationId": "corr_ocu2_action_ok",
        "tool": "action_batch",
        "arguments": {
            "app": "Notes",
            "expectedApp": "Notes",
            "stopOnWindowChange": true,
            "returnStateAfter": "app_state",
            "steps": [
                { "tool": "click", "arguments": { "x": 10, "y": 20 } },
                { "tool": "sleep", "arguments": { "ms": 20 } },
                { "tool": "type_text", "arguments": { "text": "hello" } }
            ]
        }
    });
    assert!(validate_computer_use_frame(&valid_action).is_ok());

    // Reject shell_session1, nested batch, oversized step list, out-of-bounds sleep, bad returnStateAfter
    let bad_shell = json!({
        "type": "computer.use",
        "correlationId": "corr_ocu2_bad_shell",
        "tool": "action_batch",
        "arguments": { "steps": [{ "tool": "shell_session1", "arguments": { "command": "id" } }] }
    });
    assert_eq!(validate_computer_use_frame(&bad_shell).unwrap_err().2, "invalid_step_tool");

    let bad_nested = json!({
        "type": "computer.use",
        "correlationId": "corr_ocu2_bad_nested",
        "tool": "action_batch",
        "arguments": { "steps": [{ "tool": "action_batch", "arguments": { "steps": [] } }] }
    });
    assert_eq!(validate_computer_use_frame(&bad_nested).unwrap_err().2, "invalid_step_tool");

    let too_many: Vec<Value> = (0..(COMPUTER_USE_ACTION_BATCH_MAX_STEPS + 1))
        .map(|_| json!({ "tool": "press_key", "arguments": { "key": "Tab" } }))
        .collect();
    let bad_len = json!({
        "type": "computer.use",
        "correlationId": "corr_ocu2_too_many",
        "tool": "action_batch",
        "arguments": { "steps": too_many }
    });
    assert_eq!(validate_computer_use_frame(&bad_len).unwrap_err().2, "invalid_steps");

    let bad_sleep = json!({
        "type": "computer.use",
        "correlationId": "corr_ocu2_bad_sleep",
        "tool": "action_batch",
        "arguments": { "steps": [{ "tool": "sleep", "arguments": { "ms": 9 } }] }
    });
    assert_eq!(validate_computer_use_frame(&bad_sleep).unwrap_err().2, "invalid_sleep_ms");

    let bad_return_mode = json!({
        "type": "computer.use",
        "correlationId": "corr_ocu2_bad_mode",
        "tool": "click",
        "arguments": { "returnStateAfter": "raw_dump" }
    });
    assert_eq!(validate_computer_use_frame(&bad_return_mode).unwrap_err().2, "invalid_returnStateAfter");

    // browser_batch validation boundaries
    let valid_browser = json!({
        "type": "computer.use",
        "correlationId": "corr_ocu2_browser_ok",
        "tool": "browser_batch",
        "arguments": {
            "returnSnapshotAfter": true,
            "steps": [
                { "tool": "browser_wait_for", "arguments": { "selector": "#ready", "timeoutMs": 200 } },
                { "tool": "browser_fill", "arguments": { "selector": "#name", "value": "alice" } },
                { "tool": "browser_click", "arguments": { "selector": "#submit" } }
            ]
        }
    });
    assert!(validate_computer_use_frame(&valid_browser).is_ok());

    let bad_wait = json!({
        "type": "computer.use",
        "correlationId": "corr_ocu2_bad_wait",
        "tool": "browser_batch",
        "arguments": { "steps": [{ "tool": "browser_wait_for", "arguments": { "timeoutMs": 500 } }] }
    });
    assert_eq!(validate_computer_use_frame(&bad_wait).unwrap_err().2, "invalid_wait_target");

    let bad_wait_ms = json!({
        "type": "computer.use",
        "correlationId": "corr_ocu2_bad_wait_ms",
        "tool": "browser_batch",
        "arguments": { "steps": [{ "tool": "browser_wait_for", "arguments": { "selector": "#x", "timeoutMs": 99 } }] }
    });
    assert_eq!(validate_computer_use_frame(&bad_wait_ms).unwrap_err().2, "invalid_wait_timeoutMs");

    let bad_snap_flag = json!({
        "type": "computer.use",
        "correlationId": "corr_ocu2_bad_snap",
        "tool": "browser_click",
        "arguments": { "selector": "#x", "returnSnapshotAfter": "yes" }
    });
    assert_eq!(validate_computer_use_frame(&bad_snap_flag).unwrap_err().2, "invalid_returnSnapshotAfter");
}

