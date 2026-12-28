#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use super::super::*;
#[allow(unused_imports)]
use crate::config::default_credential_path;
#[allow(unused_imports)]
use uuid::Uuid;

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn cleanup_empty_staged_dir_removes_empty_child_and_preserves_siblings() {
    let dir = std::env::temp_dir().join(format!("imcodes_clean_staged_{}", Uuid::new_v4()));
    let upload_root = dir.join("uploads");
    let empty_child = upload_root.join("att_empty");
    let non_empty = upload_root.join("att_nonempty");
    let outside_empty = dir.join("outside_empty");
    fs::create_dir_all(&empty_child).unwrap();
    fs::create_dir_all(&non_empty).unwrap();
    fs::create_dir_all(&outside_empty).unwrap();
    fs::write(non_empty.join("keep.txt"), b"keep").unwrap();

    cleanup_empty_staged_dir(&empty_child, &upload_root);
    assert!(!empty_child.exists());

    cleanup_empty_staged_dir(&non_empty, &upload_root);
    assert!(non_empty.join("keep.txt").is_file());

    cleanup_empty_staged_dir(&upload_root, &upload_root);
    assert!(upload_root.is_dir());

    cleanup_empty_staged_dir(&outside_empty, &upload_root);
    assert!(outside_empty.is_dir());

    #[cfg(unix)]
    {
        let sym_dir = upload_root.join("dir_sym");
        std::os::unix::fs::symlink(&outside_empty, &sym_dir).unwrap();
        cleanup_empty_staged_dir(&sym_dir, &upload_root);
        assert!(outside_empty.is_dir());
        assert!(fs::symlink_metadata(&sym_dir).is_ok());
        let _ = fs::remove_file(&sym_dir);
    }

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn handle_download_stream_reports_client_build_error_without_panicking() {
    let dir = std::env::temp_dir().join(format!("imcodes_dl_client_err_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let file_path = dir.join("payload.bin");
    fs::write(&file_path, b"0123456789abcdef").unwrap();

    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let state = FileTransferState::new(
        "srv-dl-err".into(),
        "http://127.0.0.1:19999".to_string(),
        EdgeConfig {
            credential_path: default_credential_path(&state_dir),
            state_dir: state_dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        },
    );
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (_auth_tx, mut auth_rx) = watch::channel(true);

    handle_path_handle(
        &state,
        &json!({
            "type": "file.path_handle",
            "requestId": "req-dl-client-err",
            "path": file_path.to_string_lossy(),
        }),
        &tx,
        &auth_rx,
    )
    .await;
    let handle_reply = rx.recv().await.unwrap();
    assert_eq!(handle_reply["type"], "file.path_handle_done");
    let att_id = handle_reply["attachment"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    handle_download_stream_with_client_builder(
        &state,
        &json!({
            "type": "file.download",
            "downloadId": "dl-bad-client",
            "attachmentId": att_id,
            "uploadUrl": "http://127.0.0.1:19999/upload",
            "offset": 1,
        }),
        &tx,
        &mut auth_rx,
        reqwest::Client::builder().user_agent("invalid\nua"),
    )
    .await;

    let ready = rx.recv().await.unwrap();
    assert_eq!(ready["type"], "file.download_stream_ready");
    let err = rx.recv().await.unwrap();
    assert_eq!(err["type"], "file.download_error");
    assert_eq!(err["downloadId"], "dl-bad-client");
    assert!(
        err["message"].as_str().unwrap_or("").starts_with("http_client:"),
        "unexpected error payload: {err:?}"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn failed_upload_staging_removes_empty_attachment_dir_and_preserves_siblings() {
    let dir = std::env::temp_dir().join(format!("imcodes_upl_cleanup_{}", Uuid::new_v4()));
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();

    // Bind an ephemeral HTTP server returning 500 Internal Server Error to force relay upload failure after staging.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv_task = tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut buf = [0u8; 1024];
            let _ = sock.read(&mut buf).await;
            let _ = sock
                .write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
        }
    });

    let base_url = format!("http://127.0.0.1:{port}");
    let state = FileTransferState::new(
        "srv-upl-clean".into(),
        base_url.clone(),
        EdgeConfig {
            credential_path: default_credential_path(&state_dir),
            state_dir: state_dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        },
    );
    let upload_root = state.cfg.upload_root_dir();

    let (tx, mut rx) = mpsc::unbounded_channel();
    let (_auth_tx, mut auth_rx) = watch::channel(true);
    handle_upload_fetch(
        &state,
        &json!({
            "type": "file.upload_fetch",
            "uploadId": "upl-fail-cleanup",
            "downloadUrl": format!("{base_url}/relay/file"),
            "originalName": "failed.txt",
            "size": 100,
        }),
        &tx,
        &mut auth_rx,
    )
    .await;

    let err = rx.recv().await.unwrap();
    assert_eq!(err["type"], "file.upload_error");
    assert!(upload_root.is_dir(), "upload_root itself must be preserved");
    let remaining_entries: Vec<_> = fs::read_dir(&upload_root)
        .unwrap()
        .filter_map(|e| e.ok())
        .collect();
    assert!(
        remaining_entries.is_empty(),
        "empty upload_root/<attachment_id> dir should be deleted on failure, found: {remaining_entries:?}"
    );

    // cleanup_empty_staged_dir must preserve non-empty dirs, upload_root itself, and symlink targets.
    let non_empty = upload_root.join("dir_nonempty");
    fs::create_dir_all(&non_empty).unwrap();
    fs::write(non_empty.join("keep.txt"), b"keep").unwrap();
    cleanup_empty_staged_dir(&non_empty, &upload_root);
    assert!(non_empty.join("keep.txt").is_file());
    cleanup_empty_staged_dir(&upload_root, &upload_root);
    assert!(upload_root.is_dir());

    #[cfg(unix)]
    {
        let real_dir = dir.join("outside_empty");
        fs::create_dir_all(&real_dir).unwrap();
        let sym_dir = upload_root.join("dir_sym");
        std::os::unix::fs::symlink(&real_dir, &sym_dir).unwrap();
        cleanup_empty_staged_dir(&sym_dir, &upload_root);
        assert!(real_dir.is_dir());
        assert!(fs::symlink_metadata(&sym_dir).is_ok());
        let _ = fs::remove_file(&sym_dir);
    }

    // AuthorizedStagingDir::cleanup_part() for upload_root/dir_* cleans up both .part and the empty dir.
    let direct_dir = upload_root.join("dir_direct_fail");
    fs::create_dir_all(&direct_dir).unwrap();
    let (ctx, part_file) =
        create_staged_file_in_authorized_dir(&direct_dir, "report.bin", Some(&upload_root))
            .unwrap();
    drop(part_file);
    ctx.cleanup_part();
    assert!(!direct_dir.exists());

    srv_task.abort();
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn directory_list_delegates_on_permission_denial_and_enforces_real_path_policy() {
    use crate::macos_fs_delegate::{
        MacosFsDelegateEntry, MacosFsDelegateEntryKind, MacosFsDelegateEntryMeta,
        MacosFsDelegateListResult,
    };
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes_ft_delegate_{}", Uuid::new_v4()));
    let fake_home = dir.join("home");
    let desktop = fake_home.join("Desktop");
    let locked_dir = fake_home.join("Documents");
    let ssh_dir = fake_home.join(".ssh");
    fs::create_dir_all(&desktop).unwrap();
    fs::create_dir_all(&locked_dir).unwrap();
    fs::create_dir_all(&ssh_dir).unwrap();
    let state = FileTransferState::new(
        "srv-del".into(),
        "https://im.example.com".into(),
        EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        },
    );
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    let resolve_home = {
        let h = fake_home.clone();
        move || Some(h.clone())
    };

    // 1. Lexically forbidden ~/.ssh must never invoke delegate
    let called = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let called_c = called.clone();
    let ssh_err = try_delegate_directory_list(
        &ssh_dir.to_string_lossy(),
        &ssh_dir,
        false,
        DirOpenError {
            wire_code: "forbidden_path",
            permission_denied: true,
        },
        &resolve_home,
        None,
        None,
        false,
        &tx,
        &auth_rx,
        "req-ssh",
        &move |_, _| {
            called_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async { MacosFsDelegateListResult::AppDenied })
        },
    )
    .await;
    assert_eq!(ssh_err, Err("forbidden_path"));
    assert_eq!(called.load(std::sync::atomic::Ordering::SeqCst), 0);

    // 2. Delegated real_path pointing into ~/.ssh must be rejected by path policy
    let evil_real = ssh_dir.to_string_lossy().to_string();
    let evil_res = try_delegate_directory_list(
        &locked_dir.to_string_lossy(),
        &locked_dir,
        false,
        DirOpenError {
            wire_code: "forbidden_path",
            permission_denied: true,
        },
        &resolve_home,
        None,
        None,
        false,
        &tx,
        &auth_rx,
        "req-evil",
        &move |_, _| {
            let rp = evil_real.clone();
            Box::pin(async move {
                MacosFsDelegateListResult::Ok {
                    real_path: rp,
                    entries: vec![MacosFsDelegateEntry {
                        name: "id_rsa".to_string(),
                        kind: MacosFsDelegateEntryKind::File,
                        meta: None,
                    }],
                    truncated: false,
                    has_metadata: false,
                }
            })
        },
    )
    .await;
    assert_eq!(evil_res, Err("forbidden_path"));
    assert!(rx.try_recv().is_err());

    // 3. Delegated list_meta supports filter, size sort, 512 truncation, and filters `Other` entries
    let real_locked = fs::canonicalize(&locked_dir)
        .unwrap()
        .to_string_lossy()
        .to_string();
    let mut meta_entries = Vec::new();
    for i in 0..530u64 {
        meta_entries.push(MacosFsDelegateEntry {
            name: format!("item-{i:04}.txt"),
            kind: MacosFsDelegateEntryKind::File,
            meta: Some(MacosFsDelegateEntryMeta {
                size: Some(i),
                mtime_ms: Some(1_700_000_000_000 + i),
                birthtime_ms: None,
            }),
        });
    }
    meta_entries.push(MacosFsDelegateEntry {
        name: "sub-dir".to_string(),
        kind: MacosFsDelegateEntryKind::Dir,
        meta: Some(MacosFsDelegateEntryMeta {
            size: Some(0),
            mtime_ms: Some(1_800_000_000_000),
            birthtime_ms: None,
        }),
    });
    meta_entries.push(MacosFsDelegateEntry {
        name: "ignored-socket".to_string(),
        kind: MacosFsDelegateEntryKind::Other,
        meta: Some(MacosFsDelegateEntryMeta {
            size: None,
            mtime_ms: None,
            birthtime_ms: None,
        }),
    });
    let q_val = json!({
        "nameFilter": "item-",
        "sort": { "key": "size", "direction": "desc", "dirsFirst": true }
    });
    let q_map = q_val.as_object();
    let meta_res = try_delegate_directory_list(
        &locked_dir.to_string_lossy(),
        &locked_dir,
        false,
        DirOpenError {
            wire_code: "forbidden_path",
            permission_denied: true,
        },
        &resolve_home,
        None,
        q_map,
        true,
        &tx,
        &auth_rx,
        "req-meta",
        &move |_, with_meta| {
            assert!(with_meta);
            let rp = real_locked.clone();
            let ents = meta_entries.clone();
            Box::pin(async move {
                MacosFsDelegateListResult::Ok {
                    real_path: rp,
                    entries: ents,
                    truncated: false,
                    has_metadata: true,
                }
            })
        },
    )
    .await;
    assert_eq!(meta_res, Ok(()));
    let done = rx.recv().await.unwrap();
    assert_eq!(done["type"], "file.directory_list_done");
    assert_eq!(done["truncated"], true);
    assert_eq!(done["total"], 530);
    assert!(done.get("partial").is_none());
    let list = done["entries"].as_array().unwrap();
    assert_eq!(list.len(), DIRECTORY_MAX_ENTRIES);
    assert_eq!(list[0]["name"], "item-0529.txt");
    assert_eq!(list[0]["size"], 529);

    // 4. Older list-only app marks partial=true when sorted by size, but NOT when sorted by name
    let real_desktop = fs::canonicalize(&desktop)
        .unwrap()
        .to_string_lossy()
        .to_string();
    let old_res_size = try_delegate_directory_list(
        ":desktop:",
        &desktop,
        true,
        DirOpenError {
            wire_code: "forbidden_path",
            permission_denied: true,
        },
        &resolve_home,
        None,
        q_map,
        true,
        &tx,
        &auth_rx,
        "req-old-size",
        &move |_, _| {
            let rp = real_desktop.clone();
            Box::pin(async move {
                MacosFsDelegateListResult::Ok {
                    real_path: rp,
                    entries: vec![MacosFsDelegateEntry {
                        name: "item-a.txt".to_string(),
                        kind: MacosFsDelegateEntryKind::File,
                        meta: None,
                    }],
                    truncated: false,
                    has_metadata: false,
                }
            })
        },
    )
    .await;
    assert_eq!(old_res_size, Ok(()));
    let old_size_done = rx.recv().await.unwrap();
    assert_eq!(old_size_done["partial"], true);

    let name_q = json!({ "sort": { "key": "name", "direction": "asc", "dirsFirst": true } });
    let real_desktop2 = fs::canonicalize(&desktop)
        .unwrap()
        .to_string_lossy()
        .to_string();
    let old_res_name = try_delegate_directory_list(
        ":desktop:",
        &desktop,
        true,
        DirOpenError {
            wire_code: "forbidden_path",
            permission_denied: true,
        },
        &resolve_home,
        None,
        name_q.as_object(),
        false,
        &tx,
        &auth_rx,
        "req-old-name",
        &move |_, _| {
            let rp = real_desktop2.clone();
            Box::pin(async move {
                MacosFsDelegateListResult::Ok {
                    real_path: rp,
                    entries: vec![MacosFsDelegateEntry {
                        name: "b.txt".to_string(),
                        kind: MacosFsDelegateEntryKind::File,
                        meta: None,
                    }],
                    truncated: false,
                    has_metadata: false,
                }
            })
        },
    )
    .await;
    assert_eq!(old_res_name, Ok(()));
    let old_name_done = rx.recv().await.unwrap();
    assert!(old_name_done.get("partial").is_none());

    // 5. AppDenied -> macos_full_disk_access_required_app; Unavailable -> macos_full_disk_access_required (sentinel) / forbidden_path (explicit)
    let denied_res = try_delegate_directory_list(
        ":desktop:",
        &desktop,
        true,
        DirOpenError {
            wire_code: "forbidden_path",
            permission_denied: true,
        },
        &resolve_home,
        None,
        None,
        false,
        &tx,
        &auth_rx,
        "req-denied",
        &|_, _| Box::pin(async { MacosFsDelegateListResult::AppDenied }),
    )
    .await;
    assert_eq!(denied_res, Err("macos_full_disk_access_required_app"));

    let unavail_sentinel = try_delegate_directory_list(
        ":desktop:",
        &desktop,
        true,
        DirOpenError {
            wire_code: "forbidden_path",
            permission_denied: true,
        },
        &resolve_home,
        None,
        None,
        false,
        &tx,
        &auth_rx,
        "req-unavail-s",
        &|_, _| {
            Box::pin(async {
                MacosFsDelegateListResult::Unavailable("app_unavailable".to_string())
            })
        },
    )
    .await;
    assert_eq!(unavail_sentinel, Err("macos_full_disk_access_required"));

    let unavail_explicit = try_delegate_directory_list(
        &locked_dir.to_string_lossy(),
        &locked_dir,
        false,
        DirOpenError {
            wire_code: "forbidden_path",
            permission_denied: true,
        },
        &resolve_home,
        None,
        None,
        false,
        &tx,
        &auth_rx,
        "req-unavail-e",
        &|_, _| {
            Box::pin(async {
                MacosFsDelegateListResult::Unavailable("app_unavailable".to_string())
            })
        },
    )
    .await;
    assert_eq!(unavail_explicit, Err("forbidden_path"));

    // 6. Sentinel candidate fallback [home/Desktop, home] when first returns not_found
    let seen_cands = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let seen_cands_c = seen_cands.clone();
    let home_real = fs::canonicalize(&fake_home)
        .unwrap()
        .to_string_lossy()
        .to_string();
    let desk_canon = fs::canonicalize(&desktop)
        .unwrap()
        .to_string_lossy()
        .to_string();
    let desk_str = desktop.to_string_lossy().to_string();
    let fb_res = try_delegate_directory_list(
        ":desktop:",
        &desktop,
        true,
        DirOpenError {
            wire_code: "forbidden_path",
            permission_denied: true,
        },
        &resolve_home,
        None,
        None,
        false,
        &tx,
        &auth_rx,
        "req-fb",
        &move |cand, _| {
            seen_cands_c.lock().unwrap().push(cand.to_string());
            let hr = home_real.clone();
            let dc = desk_canon.clone();
            let ds = desk_str.clone();
            let c = cand.to_string();
            Box::pin(async move {
                if c == dc || c == ds {
                    MacosFsDelegateListResult::Refused("not_found".to_string())
                } else {
                    MacosFsDelegateListResult::Ok {
                        real_path: hr,
                        entries: vec![],
                        truncated: false,
                        has_metadata: false,
                    }
                }
            })
        },
    )
    .await;
    assert_eq!(fb_res, Ok(()));
    let _ = rx.recv().await.unwrap();
    assert_eq!(seen_cands.lock().unwrap().len(), 2);

    // 7. Real OS permission refusal via chmod 000 triggers handle_directory_list_with_delegate (when non-root)
    if unsafe { libc::geteuid() } != 0 {
        let locked_canon = fs::canonicalize(&locked_dir)
            .unwrap()
            .to_string_lossy()
            .to_string();
        fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o000)).unwrap();
        handle_directory_list_with_delegate(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "req-os-000",
                "path": locked_dir.to_string_lossy(),
            }),
            &tx,
            &auth_rx,
            &resolve_home,
            true,
            &move |_, _| {
                let rp = locked_canon.clone();
                Box::pin(async move {
                    MacosFsDelegateListResult::Ok {
                        real_path: rp,
                        entries: vec![MacosFsDelegateEntry {
                            name: "secret-user-doc.txt".to_string(),
                            kind: MacosFsDelegateEntryKind::File,
                            meta: None,
                        }],
                        truncated: false,
                        has_metadata: false,
                    }
                })
            },
        )
        .await;
        fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o755)).unwrap();
        let os_reply = rx.recv().await.unwrap();
        assert_eq!(os_reply["type"], "file.directory_list_done");
        assert_eq!(os_reply["entries"][0]["name"], "secret-user-doc.txt");
    }

    // 8. LaunchDaemon root home resolution uses Aqua user home on macOS and fails closed when unavailable
    assert_eq!(
        select_effective_directory_home(
            true,
            true,
            Some(PathBuf::from("/Users/alice")),
            Some(PathBuf::from("/var/root")),
        ),
        Some(PathBuf::from("/Users/alice"))
    );
    assert_eq!(
        select_effective_directory_home(true, true, None, Some(PathBuf::from("/var/root"))),
        None
    );
    assert_eq!(
        select_effective_directory_home(true, false, None, Some(PathBuf::from("/Users/alice"))),
        Some(PathBuf::from("/Users/alice"))
    );

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn direct_and_delegated_directory_list_preserves_daemon_home_denylist_with_or_without_aqua_home() {
    use crate::macos_fs_delegate::MacosFsDelegateListResult;
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes_ft_dualhome_{}", Uuid::new_v4()));
    let aqua_home = dir.join("aqua_home");
    let daemon_home = dir.join("daemon_home");
    let allowed_dir = dir.join("allowed");
    for p in [
        aqua_home.join(".ssh"),
        daemon_home.join(".ssh"),
        daemon_home.join(".gnupg"),
        daemon_home.join(".pki"),
        allowed_dir.clone(),
    ] {
        fs::create_dir_all(&p).unwrap();
    }
    fs::write(allowed_dir.join("ok.txt"), b"ok").unwrap();
    fs::write(daemon_home.join(".ssh").join("id_ed25519"), b"secret").unwrap();
    let alias_dir = dir.join("alias_ssh");
    std::os::unix::fs::symlink(daemon_home.join(".ssh"), &alias_dir).unwrap();
    // Also verify symlink to parent of .ssh resolves realpath back into daemon_home/.ssh
    let alias_parent = dir.join("alias_daemon_home");
    std::os::unix::fs::symlink(&daemon_home, &alias_parent).unwrap();

    let state = FileTransferState::new(
        "srv-dual".into(),
        "https://im.example.com".into(),
        EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        },
    );
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    for maybe_aqua in [Some(aqua_home.clone()), None] {
        let resolve_aqua = {
            let h = maybe_aqua.clone();
            move || h.clone()
        };
        let delegate_calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));

        for denied in [
            daemon_home.join(".ssh"),
            daemon_home.join(".gnupg"),
            daemon_home.join(".pki"),
            alias_parent.join(".ssh"),
        ] {
            let calls = delegate_calls.clone();
            handle_directory_list_with_policy_and_delegate(
                &state,
                &json!({
                    "type": "file.directory_list",
                    "requestId": "req-deny-daemon",
                    "path": denied.to_string_lossy(),
                }),
                &tx,
                &auth_rx,
                &resolve_aqua,
                Some(&daemon_home),
                true,
                &move |_, _| {
                    calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    Box::pin(async { MacosFsDelegateListResult::AppDenied })
                },
            )
            .await;
            let err = rx.recv().await.unwrap();
            assert_eq!(err["type"], "file.directory_list_error");
            assert_eq!(err["error"], "forbidden_path");
        }

        // Direct symlink to daemon_home/.ssh is rejected by O_NOFOLLOW (not_directory / forbidden_path),
        // and never reaches the delegate.
        {
            let calls = delegate_calls.clone();
            handle_directory_list_with_policy_and_delegate(
                &state,
                &json!({
                    "type": "file.directory_list",
                    "requestId": "req-deny-daemon-sym",
                    "path": alias_dir.to_string_lossy(),
                }),
                &tx,
                &auth_rx,
                &resolve_aqua,
                Some(&daemon_home),
                true,
                &move |_, _| {
                    calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    Box::pin(async { MacosFsDelegateListResult::AppDenied })
                },
            )
            .await;
            let err = rx.recv().await.unwrap();
            assert_eq!(err["type"], "file.directory_list_error");
            assert!(matches!(
                err["error"].as_str(),
                Some("not_directory" | "forbidden_path")
            ));
        }

        // Delegated listing whose real_path resolves into daemon_home/.ssh must be rejected
        // even when Aqua user's own home is different or absent.
        let daemon_ssh_real = fs::canonicalize(daemon_home.join(".ssh"))
            .unwrap()
            .to_string_lossy()
            .to_string();
        let delegated_daemon_ssh_err = try_delegate_directory_list(
            &allowed_dir.to_string_lossy(),
            &allowed_dir,
            false,
            DirOpenError {
                wire_code: "forbidden_path",
                permission_denied: true,
            },
            &resolve_aqua,
            Some(&daemon_home),
            None,
            false,
            &tx,
            &auth_rx,
            "req-delegated-daemon-ssh",
            &move |_, _| {
                let rp = daemon_ssh_real.clone();
                Box::pin(async move {
                    MacosFsDelegateListResult::Ok {
                        real_path: rp,
                        entries: vec![],
                        truncated: false,
                        has_metadata: false,
                    }
                })
            },
        )
        .await;
        assert_eq!(delegated_daemon_ssh_err, Err("forbidden_path"));

        if maybe_aqua.is_some() {
            let calls = delegate_calls.clone();
            handle_directory_list_with_policy_and_delegate(
                &state,
                &json!({
                    "type": "file.directory_list",
                    "requestId": "req-deny-aqua",
                    "path": aqua_home.join(".ssh").to_string_lossy(),
                }),
                &tx,
                &auth_rx,
                &resolve_aqua,
                Some(&daemon_home),
                true,
                &move |_, _| {
                    calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    Box::pin(async { MacosFsDelegateListResult::AppDenied })
                },
            )
            .await;
            let err = rx.recv().await.unwrap();
            assert_eq!(err["error"], "forbidden_path");
        } else {
            // No Aqua user -> sentinel fails closed instead of falling back to daemon_home
            let calls = delegate_calls.clone();
            handle_directory_list_with_policy_and_delegate(
                &state,
                &json!({
                    "type": "file.directory_list",
                    "requestId": "req-no-aqua-sentinel",
                    "path": ":desktop:",
                }),
                &tx,
                &auth_rx,
                &resolve_aqua,
                Some(&daemon_home),
                true,
                &move |_, _| {
                    calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    Box::pin(async { MacosFsDelegateListResult::AppDenied })
                },
            )
            .await;
            let err = rx.recv().await.unwrap();
            assert_eq!(err["error"], "not_found");
        }

        // Even if daemon_home/.ssh is chmod 000, permission denial MUST NOT invoke delegate
        if unsafe { libc::geteuid() } != 0 {
            let locked_daemon_ssh = daemon_home.join(".ssh");
            fs::set_permissions(&locked_daemon_ssh, fs::Permissions::from_mode(0o000)).unwrap();
            let calls = delegate_calls.clone();
            handle_directory_list_with_policy_and_delegate(
                &state,
                &json!({
                    "type": "file.directory_list",
                    "requestId": "req-daemon-ssh-000",
                    "path": locked_daemon_ssh.to_string_lossy(),
                }),
                &tx,
                &auth_rx,
                &resolve_aqua,
                Some(&daemon_home),
                true,
                &move |_, _| {
                    calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    Box::pin(async { MacosFsDelegateListResult::AppDenied })
                },
            )
            .await;
            fs::set_permissions(&locked_daemon_ssh, fs::Permissions::from_mode(0o755)).unwrap();
            let err = rx.recv().await.unwrap();
            assert_eq!(err["error"], "forbidden_path");
        }

        assert_eq!(delegate_calls.load(std::sync::atomic::Ordering::SeqCst), 0);

        // Normal allowed directory works regardless of Aqua presence
        handle_directory_list_with_policy_and_delegate(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "req-allowed",
                "path": allowed_dir.to_string_lossy(),
            }),
            &tx,
            &auth_rx,
            &resolve_aqua,
            Some(&daemon_home),
            true,
            &|_, _| Box::pin(async { MacosFsDelegateListResult::AppDenied }),
        )
        .await;
        let ok = rx.recv().await.unwrap();
        assert_eq!(ok["type"], "file.directory_list_done");
        assert_eq!(ok["entries"][0]["name"], "ok.txt");
    }

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn directory_query_sorts_unknown_metadata_last_orders_naturally_and_matches_unicode_nfc() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    let root = PathBuf::from("/tmp/shared_sort_check");

    // 1. 512 known-mtime files + 1 unknown-mtime file ("aaa-unknown.txt") -> unknown sorts LAST in both asc & desc
    let mut entries_513 = vec![RawFdDirEntry {
        name: "aaa-unknown.txt".to_string(),
        is_dir: false,
        size: Some(1),
        mtime_ms: None,
        birthtime_ms: None,
    }];
    for i in 1..=512u64 {
        entries_513.push(RawFdDirEntry {
            name: format!("known-{i:03}.txt"),
            is_dir: false,
            size: Some(i),
            mtime_ms: Some(1_700_000_000_000 + i),
            birthtime_ms: None,
        });
    }

    for dir in ["asc", "desc"] {
        let q = json!({ "sort": { "key": "modified", "direction": dir, "dirsFirst": true } });
        build_and_send_directory_list_done(
            "req-mod",
            "/tmp/shared_sort_check",
            &root,
            entries_513.clone(),
            false,
            q.as_object(),
            &tx,
            &auth_rx,
        );
        let reply = rx.recv().await.unwrap();
        assert_eq!(reply["truncated"], true);
        assert_eq!(reply["total"], 513);
        let list = reply["entries"].as_array().unwrap();
        assert_eq!(list.len(), DIRECTORY_MAX_ENTRIES);
        assert!(
            list.iter().all(|e| e["name"] != "aaa-unknown.txt"),
            "unknown mtime must sort last and never displace real entries on {dir}"
        );
    }

    // 2. Natural name sort (file2 < file10), equal-size ascending tie-breaker on desc, and NFD vs NFC + Unicode case filter
    let mixed = vec![
        RawFdDirEntry {
            name: "file10.txt".to_string(),
            is_dir: false,
            size: Some(10),
            mtime_ms: Some(10),
            birthtime_ms: None,
        },
        RawFdDirEntry {
            name: "file2.txt".to_string(),
            is_dir: false,
            size: Some(20),
            mtime_ms: Some(20),
            birthtime_ms: None,
        },
        RawFdDirEntry {
            name: "equal-b.txt".to_string(),
            is_dir: false,
            size: Some(99),
            mtime_ms: Some(30),
            birthtime_ms: None,
        },
        RawFdDirEntry {
            name: "equal-a.txt".to_string(),
            is_dir: false,
            size: Some(99),
            mtime_ms: Some(30),
            birthtime_ms: None,
        },
        RawFdDirEntry {
            name: "Caf\u{00e9}.txt".to_string(), // NFC
            is_dir: false,
            size: Some(5),
            mtime_ms: Some(5),
            birthtime_ms: None,
        },
        RawFdDirEntry {
            name: "U\u{0308}bung.md".to_string(), // NFD Übung
            is_dir: false,
            size: Some(5),
            mtime_ms: Some(5),
            birthtime_ms: None,
        },
    ];

    let q_name = json!({ "sort": { "key": "name", "direction": "asc", "dirsFirst": true } });
    build_and_send_directory_list_done(
        "req-nat",
        "/tmp/shared_sort_check",
        &root,
        mixed.clone(),
        false,
        q_name.as_object(),
        &tx,
        &auth_rx,
    );
    let nat_names: Vec<String> = rx.recv().await.unwrap()["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["name"].as_str().unwrap().to_string())
        .collect();
    let pos2 = nat_names.iter().position(|n| n == "file2.txt").unwrap();
    let pos10 = nat_names.iter().position(|n| n == "file10.txt").unwrap();
    assert!(pos2 < pos10, "expected file2 < file10 in {nat_names:?}");

    let q_size_desc =
        json!({ "sort": { "key": "size", "direction": "desc", "dirsFirst": true } });
    build_and_send_directory_list_done(
        "req-sz",
        "/tmp/shared_sort_check",
        &root,
        mixed.clone(),
        false,
        q_size_desc.as_object(),
        &tx,
        &auth_rx,
    );
    let sz_names: Vec<String> = rx.recv().await.unwrap()["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["name"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(sz_names[0], "equal-a.txt");
    assert_eq!(sz_names[1], "equal-b.txt");

    // NFD query "cafe\u{0301}" matches NFC "Café.txt"
    let q_nfc = json!({
        "nameFilter": "cafe\u{0301}",
        "sort": { "key": "name", "direction": "asc", "dirsFirst": true }
    });
    build_and_send_directory_list_done(
        "req-nfc",
        "/tmp/shared_sort_check",
        &root,
        mixed.clone(),
        false,
        q_nfc.as_object(),
        &tx,
        &auth_rx,
    );
    let nfc_entries = rx.recv().await.unwrap()["entries"].as_array().unwrap().clone();
    assert_eq!(nfc_entries.len(), 1);
    assert_eq!(nfc_entries[0]["name"], "Caf\u{00e9}.txt");

    // NFC lowercase query "\u{00fc}bung" matches NFD uppercase "U\u{0308}bung.md"
    let q_umlaut = json!({
        "nameFilter": "\u{00fc}bung",
        "sort": { "key": "name", "direction": "asc", "dirsFirst": true }
    });
    build_and_send_directory_list_done(
        "req-umlaut",
        "/tmp/shared_sort_check",
        &root,
        mixed,
        false,
        q_umlaut.as_object(),
        &tx,
        &auth_rx,
    );
    let umlaut_entries = rx.recv().await.unwrap()["entries"].as_array().unwrap().clone();
    assert_eq!(umlaut_entries.len(), 1);
    assert_eq!(umlaut_entries[0]["name"], "U\u{0308}bung.md");

    // Counterexample (Round 2 P0): 513 entries a0..a510 + report2.txt + report.txt.
    // Punctuation ('.') sorts before digits ('2') so report.txt is retained at index 511
    // and report2.txt is truncated out, both in name ascending sort and equal-metadata tie-breaks.
    let mut trunc_513: Vec<RawFdDirEntry> = (0..=510)
        .map(|i| RawFdDirEntry {
            name: format!("a{i}.txt"),
            is_dir: false,
            size: Some(100),
            mtime_ms: Some(1_700_000_000_000),
            birthtime_ms: None,
        })
        .collect();
    trunc_513.push(RawFdDirEntry {
        name: "report2.txt".to_string(),
        is_dir: false,
        size: Some(100),
        mtime_ms: Some(1_700_000_000_000),
        birthtime_ms: None,
    });
    trunc_513.push(RawFdDirEntry {
        name: "report.txt".to_string(),
        is_dir: false,
        size: Some(100),
        mtime_ms: Some(1_700_000_000_000),
        birthtime_ms: None,
    });
    trunc_513.reverse();

    build_and_send_directory_list_done(
        "req-513-name",
        "/tmp/shared_sort_check",
        &root,
        trunc_513.clone(),
        false,
        q_name.as_object(),
        &tx,
        &auth_rx,
    );
    let msg_513_name = rx.recv().await.unwrap();
    assert_eq!(msg_513_name["truncated"], true);
    let arr_513_name = msg_513_name["entries"].as_array().unwrap();
    assert_eq!(arr_513_name.len(), DIRECTORY_MAX_ENTRIES);
    assert_eq!(arr_513_name[0]["name"], "a0.txt");
    assert_eq!(arr_513_name[510]["name"], "a510.txt");
    assert_eq!(arr_513_name[511]["name"], "report.txt");

    let q_mtime_desc =
        json!({ "sort": { "key": "modified", "direction": "desc", "dirsFirst": true } });
    build_and_send_directory_list_done(
        "req-513-tie",
        "/tmp/shared_sort_check",
        &root,
        trunc_513,
        false,
        q_mtime_desc.as_object(),
        &tx,
        &auth_rx,
    );
    let msg_513_tie = rx.recv().await.unwrap();
    assert_eq!(msg_513_tie["truncated"], true);
    let arr_513_tie = msg_513_tie["entries"].as_array().unwrap();
    assert_eq!(arr_513_tie.len(), DIRECTORY_MAX_ENTRIES);
    assert_eq!(arr_513_tie[510]["name"], "a510.txt");
    assert_eq!(arr_513_tie[511]["name"], "report.txt");

    // Punctuation vs digit vs letter and numeric primary-equal tie-breaking match Intl.Collator('en')
    assert_eq!(compare_file_browser_names("report.txt", "report2.txt"), std::cmp::Ordering::Less);
    assert_eq!(compare_file_browser_names("report~1.txt", "report2.txt"), std::cmp::Ordering::Less);
    assert_eq!(compare_file_browser_names("report_1.txt", "report-1.txt"), std::cmp::Ordering::Less);
    assert_eq!(compare_file_browser_names("report 1.txt", "report_1.txt"), std::cmp::Ordering::Less);
    assert_eq!(compare_file_browser_names("report02.txt", "report2.txt"), std::cmp::Ordering::Less);
    assert_eq!(compare_file_browser_names("report2.txt", "reporta.txt"), std::cmp::Ordering::Less);
    assert_eq!(compare_file_browser_names("a01b", "a1a"), std::cmp::Ordering::Greater);
    assert_eq!(compare_file_browser_names("00", "0"), std::cmp::Ordering::Greater);
    assert_eq!(compare_file_browser_names("Caf\u{00e9}", "cafe"), std::cmp::Ordering::Less);
    assert_eq!(compare_file_browser_names("caf\u{00e9}", "cafe"), std::cmp::Ordering::Greater);

    // Counterexample (Round 3 P0): 513 entries a0..a510 + 报告１０.txt + 报告２.txt (fullwidth Nd digits),
    // plus non-ASCII Nd scripts (Arabic-Indic, Devanagari, mixed ASCII+Unicode Nd) and OtherNumber ('²').
    let mut trunc_fw: Vec<RawFdDirEntry> = (0..=510)
        .map(|i| RawFdDirEntry {
            name: format!("a{i}.txt"),
            is_dir: false,
            size: Some(100),
            mtime_ms: Some(1_700_000_000_000),
            birthtime_ms: None,
        })
        .collect();
    trunc_fw.push(RawFdDirEntry {
        name: "\u{62a5}\u{544a}\u{ff11}\u{ff10}.txt".to_string(), // 报告１０.txt
        is_dir: false,
        size: Some(100),
        mtime_ms: Some(1_700_000_000_000),
        birthtime_ms: None,
    });
    trunc_fw.push(RawFdDirEntry {
        name: "\u{62a5}\u{544a}\u{ff12}.txt".to_string(), // 报告２.txt
        is_dir: false,
        size: Some(100),
        mtime_ms: Some(1_700_000_000_000),
        birthtime_ms: None,
    });
    trunc_fw.reverse();

    build_and_send_directory_list_done(
        "req-513-fw-name",
        "/tmp/shared_sort_check",
        &root,
        trunc_fw.clone(),
        false,
        q_name.as_object(),
        &tx,
        &auth_rx,
    );
    let msg_fw_name = rx.recv().await.unwrap();
    assert_eq!(msg_fw_name["truncated"], true);
    let arr_fw_name = msg_fw_name["entries"].as_array().unwrap();
    assert_eq!(arr_fw_name.len(), DIRECTORY_MAX_ENTRIES);
    assert_eq!(arr_fw_name[510]["name"], "a510.txt");
    assert_eq!(arr_fw_name[511]["name"], "\u{62a5}\u{544a}\u{ff12}.txt");

    build_and_send_directory_list_done(
        "req-513-fw-tie",
        "/tmp/shared_sort_check",
        &root,
        trunc_fw,
        false,
        q_mtime_desc.as_object(),
        &tx,
        &auth_rx,
    );
    let msg_fw_tie = rx.recv().await.unwrap();
    assert_eq!(msg_fw_tie["truncated"], true);
    let arr_fw_tie = msg_fw_tie["entries"].as_array().unwrap();
    assert_eq!(arr_fw_tie.len(), DIRECTORY_MAX_ENTRIES);
    assert_eq!(arr_fw_tie[510]["name"], "a510.txt");
    assert_eq!(arr_fw_tie[511]["name"], "\u{62a5}\u{544a}\u{ff12}.txt");

    assert_eq!(
        compare_file_browser_names("\u{62a5}\u{544a}\u{ff12}.txt", "\u{62a5}\u{544a}\u{ff11}\u{ff10}.txt"),
        std::cmp::Ordering::Less
    );
    assert_eq!(
        compare_file_browser_names("\u{62a5}\u{544a}2.txt", "\u{62a5}\u{544a}\u{ff11}\u{ff10}.txt"),
        std::cmp::Ordering::Less
    );
    assert_eq!(
        compare_file_browser_names("\u{62a5}\u{544a}\u{ff10}\u{ff12}.txt", "\u{62a5}\u{544a}2.txt"),
        std::cmp::Ordering::Greater
    );
    // Arabic-Indic (U+0660..0669) and Devanagari (U+0966..096F) + mixed ASCII Nd
    assert_eq!(
        compare_file_browser_names("a\u{0662}.txt", "a\u{0661}\u{0660}.txt"),
        std::cmp::Ordering::Less
    );
    assert_eq!(
        compare_file_browser_names("a2.txt", "a\u{0661}\u{0660}.txt"),
        std::cmp::Ordering::Less
    );
    assert_eq!(
        compare_file_browser_names("a\u{0968}.txt", "a\u{0967}\u{0966}.txt"),
        std::cmp::Ordering::Less
    );
    // Fullwidth Latin and Other_Number ('²') match Intl.Collator('en')
    assert_eq!(compare_file_browser_names("fullwidth\u{ff21}", "fullwidthb"), std::cmp::Ordering::Less);
    assert_eq!(compare_file_browser_names("a\u{00b2}", "a10"), std::cmp::Ordering::Greater);
    assert_eq!(compare_file_browser_names("a\u{00b2}", "aa"), std::cmp::Ordering::Less);
}

#[tokio::test]
async fn directory_list_with_name_kind_or_default_query_returns_metadata_without_false_partial() {
    let root = std::env::temp_dir().join(format!("imcodes_dir_meta_{}", Uuid::new_v4()));
    let work = root.join("work");
    let outside = root.join("outside");
    let fake_home = root.join("home_dir");
    fs::create_dir_all(work.join("alpha_dir")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::create_dir_all(&fake_home).unwrap();
    fs::write(work.join("beta.txt"), b"hello world").unwrap();

    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, work.join("link_out")).unwrap();

    let state = FileTransferState::new(
        "srv-meta".into(),
        "https://im.example.com".into(),
        EdgeConfig {
            credential_path: default_credential_path(&root),
            state_dir: root.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        },
    );
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    let home_clone = fake_home.clone();
    let resolve_home = move || Some(home_clone.clone());

    // 1. Query with name, kind, empty object {}, and omitted sort must return size (files), mtimeMs,
    //    and birthtimeMs on Windows/macOS (never fabricated on Linux), while excluding symlinks.
    for (req_id, query_val) in [
        ("q-name", json!({ "sort": { "key": "name", "direction": "asc", "dirsFirst": true } })),
        ("q-kind", json!({ "sort": { "key": "kind", "direction": "asc", "dirsFirst": true } })),
        ("q-empty", json!({})),
        ("q-omitted-sort", json!({ "nameFilter": "beta" })),
    ] {
        handle_directory_list_with_home(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": req_id,
                "path": work.to_string_lossy(),
                "query": query_val,
            }),
            &tx,
            &auth_rx,
            &resolve_home,
        )
        .await;
        let reply = rx.recv().await.unwrap();
        assert_eq!(reply["type"], "file.directory_list_done", "{req_id}: {reply}");
        assert!(reply.get("partial").is_none(), "{req_id} unexpected partial");
        let entries = reply["entries"].as_array().unwrap();
        assert!(
            entries.iter().all(|e| e["name"] != "link_out"),
            "{req_id} must exclude symlink"
        );

        let beta = entries.iter().find(|e| e["name"] == "beta.txt").unwrap();
        assert_eq!(beta["size"], 11, "{req_id} beta size");
        assert!(beta["mtimeMs"].as_u64().is_some(), "{req_id} beta mtimeMs");
        if cfg!(any(target_os = "windows", target_os = "macos")) {
            assert!(beta["birthtimeMs"].as_u64().is_some(), "{req_id} beta birthtimeMs");
        } else {
            assert!(beta.get("birthtimeMs").is_none(), "{req_id} linux must not emit birthtimeMs");
        }

        if req_id != "q-omitted-sort" {
            assert_eq!(entries.len(), 2, "{req_id} entries");
            let alpha = entries.iter().find(|e| e["name"] == "alpha_dir").unwrap();
            assert_eq!(alpha["isDir"], true);
            assert!(alpha.get("size").is_none(), "{req_id} dir must not emit size");
            assert!(alpha["mtimeMs"].as_u64().is_some(), "{req_id} alpha mtimeMs");
        }
    }

    // 2. Legacy call WITHOUT query stays lightweight (no size / mtimeMs / birthtimeMs).
    handle_directory_list_with_home(
        &state,
        &json!({
            "type": "file.directory_list",
            "requestId": "q-legacy",
            "path": work.to_string_lossy(),
        }),
        &tx,
        &auth_rx,
        &resolve_home,
    )
    .await;
    let legacy = rx.recv().await.unwrap();
    assert_eq!(legacy["type"], "file.directory_list_done");
    for entry in legacy["entries"].as_array().unwrap() {
        assert!(entry.get("size").is_none());
        assert!(entry.get("mtimeMs").is_none());
        assert!(entry.get("birthtimeMs").is_none());
    }

    // 3. Epoch mtimeMs = 0 must serialize cleanly on query listings.
    build_and_send_directory_list_done(
        "req-epoch-0",
        &work.to_string_lossy(),
        &work,
        vec![RawFdDirEntry {
            name: "epoch.txt".to_string(),
            is_dir: false,
            size: Some(0),
            mtime_ms: Some(0),
            birthtime_ms: None,
        }],
        false,
        json!({ "sort": { "key": "name", "direction": "asc", "dirsFirst": true } }).as_object(),
        &tx,
        &auth_rx,
    );
    let epoch_reply = rx.recv().await.unwrap();
    assert_eq!(epoch_reply["entries"][0]["mtimeMs"], 0);
    assert_eq!(epoch_reply["entries"][0]["size"], 0);

    // 4. Large directory (> DIRECTORY_QUERY_MAX_STAT_ENTRIES = 5000):
    //    - Under sort.key = "name", all 512 returned entries (including "0000_first.txt" created last)
    //      receive mtimeMs & size, truncated = true, total = 5060, and partial MUST NOT be set.
    //    - Under nameFilter = "0000_", returns the 1 matching entry with metadata and no partial.
    //    - Under sort.key = "modified", partial = true MUST still be set when > DIRECTORY_QUERY_MAX_STAT_ENTRIES.
    let large_dir = root.join("large_dir");
    fs::create_dir_all(&large_dir).unwrap();
    let total_large = DIRECTORY_QUERY_MAX_STAT_ENTRIES + 60;
    for i in 1..total_large {
        fs::write(large_dir.join(format!("z_{i:04}.txt")), b"x").unwrap();
    }
    fs::write(large_dir.join("0000_first.txt"), b"first!").unwrap();

    handle_directory_list_with_home(
        &state,
        &json!({
            "type": "file.directory_list",
            "requestId": "q-large-name",
            "path": large_dir.to_string_lossy(),
            "query": { "sort": { "key": "name", "direction": "asc", "dirsFirst": true } },
        }),
        &tx,
        &auth_rx,
        &resolve_home,
    )
    .await;
    let large_name = rx.recv().await.unwrap();
    assert_eq!(large_name["type"], "file.directory_list_done");
    assert_eq!(large_name["truncated"], true);
    assert_eq!(large_name["total"], total_large);
    assert!(
        large_name.get("partial").is_none(),
        "name sort on >5000 dir must never mark partial: {large_name}"
    );
    let large_entries = large_name["entries"].as_array().unwrap();
    assert_eq!(large_entries.len(), DIRECTORY_MAX_ENTRIES);
    assert_eq!(large_entries[0]["name"], "0000_first.txt");
    assert_eq!(large_entries[0]["size"], 6);
    assert!(large_entries[0]["mtimeMs"].as_u64().is_some());
    for (idx, item) in large_entries.iter().enumerate() {
        assert!(item["mtimeMs"].as_u64().is_some(), "missing mtimeMs at {idx}");
        assert!(item["size"].as_u64().is_some(), "missing size at {idx}");
    }

    handle_directory_list_with_home(
        &state,
        &json!({
            "type": "file.directory_list",
            "requestId": "q-large-filter",
            "path": large_dir.to_string_lossy(),
            "query": { "nameFilter": "0000_", "sort": { "key": "name", "direction": "asc", "dirsFirst": true } },
        }),
        &tx,
        &auth_rx,
        &resolve_home,
    )
    .await;
    let large_filter = rx.recv().await.unwrap();
    assert!(large_filter.get("truncated").is_none());
    assert!(large_filter.get("partial").is_none());
    assert_eq!(large_filter["entries"].as_array().unwrap().len(), 1);
    assert_eq!(large_filter["entries"][0]["name"], "0000_first.txt");
    assert_eq!(large_filter["entries"][0]["size"], 6);
    assert!(large_filter["entries"][0]["mtimeMs"].as_u64().is_some());

    handle_directory_list_with_home(
        &state,
        &json!({
            "type": "file.directory_list",
            "requestId": "q-large-modified",
            "path": large_dir.to_string_lossy(),
            "query": { "sort": { "key": "modified", "direction": "desc", "dirsFirst": true } },
        }),
        &tx,
        &auth_rx,
        &resolve_home,
    )
    .await;
    let large_mod = rx.recv().await.unwrap();
    assert_eq!(large_mod["partial"], true);
    assert_eq!(large_mod["truncated"], true);
    assert_eq!(large_mod["total"], total_large);
    assert_eq!(large_mod["entries"].as_array().unwrap().len(), DIRECTORY_MAX_ENTRIES);

    // 5. Real non-UTF8 filename on non-macOS Unix (macOS APFS enforces valid UTF-8 filenames at the kernel VFS layer with EILSEQ)
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        use std::os::unix::ffi::OsStrExt;
        let non_utf8_name = std::ffi::OsStr::from_bytes(b"00_nonutf8_\xff.txt");
        fs::write(work.join(non_utf8_name), b"nonutf8").unwrap();
        handle_directory_list_with_home(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "q-nonutf8-name",
                "path": work.to_string_lossy(),
                "query": { "sort": { "key": "name", "direction": "asc", "dirsFirst": true } },
            }),
            &tx,
            &auth_rx,
            &resolve_home,
        )
        .await;
        let non_utf8_reply = rx.recv().await.unwrap();
        let first = non_utf8_reply["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["size"] == 7)
            .expect("expected non-utf8 file with size=7");
        assert!(first["mtimeMs"].as_u64().is_some());
    }

    // 6. Filter-before-quota real-disk counterexamples:
    //    5,000 non-matching "other_" files + 513 matching "keep_" files must NOT hit stat cap or set partial.
    let filter_quota_dir = root.join("filter_quota_dir");
    fs::create_dir_all(&filter_quota_dir).unwrap();
    for i in 0..DIRECTORY_QUERY_MAX_STAT_ENTRIES {
        fs::write(filter_quota_dir.join(format!("other_{i:04}.txt")), b"o").unwrap();
    }
    for i in 0..513usize {
        fs::write(
            filter_quota_dir.join(format!("keep_{i:04}.txt")),
            vec![b'k'; (i % 17) + 1],
        )
        .unwrap();
    }

    handle_directory_list_with_home(
        &state,
        &json!({
            "type": "file.directory_list",
            "requestId": "q-filter-513-size",
            "path": filter_quota_dir.to_string_lossy(),
            "query": {
                "nameFilter": "keep_",
                "sort": { "key": "size", "direction": "desc", "dirsFirst": true }
            },
        }),
        &tx,
        &auth_rx,
        &resolve_home,
    )
    .await;
    let filtered_513 = rx.recv().await.unwrap();
    assert_eq!(filtered_513["truncated"], true);
    assert_eq!(filtered_513["total"], 513);
    assert!(
        filtered_513.get("partial").is_none(),
        "filter-before-quota must not emit partial for 513 matching entries: {filtered_513}"
    );
    let f513_entries = filtered_513["entries"].as_array().unwrap();
    assert_eq!(f513_entries.len(), DIRECTORY_MAX_ENTRIES);
    for (idx, item) in f513_entries.iter().enumerate() {
        assert!(item["size"].as_u64().is_some(), "missing size at {idx}");
        assert!(item["mtimeMs"].as_u64().is_some(), "missing mtimeMs at {idx}");
    }

    handle_directory_list_with_home(
        &state,
        &json!({
            "type": "file.directory_list",
            "requestId": "q-filter-single-modified",
            "path": filter_quota_dir.to_string_lossy(),
            "query": {
                "nameFilter": "keep_0000",
                "sort": { "key": "modified", "direction": "desc", "dirsFirst": true }
            },
        }),
        &tx,
        &auth_rx,
        &resolve_home,
    )
    .await;
    let filtered_1 = rx.recv().await.unwrap();
    assert!(filtered_1.get("truncated").is_none());
    assert!(filtered_1.get("partial").is_none());
    let f1_entries = filtered_1["entries"].as_array().unwrap();
    assert_eq!(f1_entries.len(), 1);
    assert_eq!(f1_entries[0]["name"], "keep_0000.txt");
    assert!(f1_entries[0]["size"].as_u64().is_some());
    assert!(f1_entries[0]["mtimeMs"].as_u64().is_some());

    let _ = fs::remove_dir_all(&root);
}
