#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use super::super::*;
#[allow(unused_imports)]
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[test]
fn apple_designated_requirement_matches_shared_contract() {
    assert_eq!(code_requirement_literal("M675E26Q67"), "M675E26Q67");
    assert_eq!(code_requirement_literal("_helper"), "\"_helper\"");
    assert_eq!(
        code_requirement_literal("cc.imcodes.node.remote-desktop-worker"),
        "\"cc.imcodes.node.remote-desktop-worker\""
    );
    let req = apple_designated_requirement("cc.imcodes.node.remote-desktop-worker", "M675E26Q67");
    assert!(req.starts_with("identifier \"cc.imcodes.node.remote-desktop-worker\" and anchor apple generic"));
    assert!(req.ends_with("certificate leaf[subject.OU] = M675E26Q67"));
}

#[test]
fn macos_component_set_verifies_valid_and_rejects_foreign_team_truncation_and_symlinks() {
    let dir = std::env::temp_dir().join(format!("rd_mac_art_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();

    let good_archive = build_macos_component_set(REMOTE_DESKTOP_MACOS_TEAM_ID);
    let extract_dir = dir.join("rel-ok");
    let (manifest, set_sha) = parse_and_extract_macos_component_set(
        &good_archive,
        Some("arm64"),
        &extract_dir,
        &MockMacosVerifier { allow: true },
    )
    .unwrap();
    assert_eq!(manifest.worker_version, "0.1.200");
    assert_eq!(set_sha, sha256_hex(&good_archive));
    assert!(extract_dir.join(REMOTE_DESKTOP_MACOS_WORKER_FILENAME).is_file());
    assert!(extract_dir.join(REMOTE_DESKTOP_MACOS_VIRTUAL_DISPLAY_HELPER_FILENAME).is_file());

    // Rejects foreign team ID
    let bad_team = build_macos_component_set("FOREIGN123");
    assert_eq!(
        parse_and_extract_macos_component_set(
            &bad_team,
            Some("arm64"),
            &dir.join("rel-bad-team"),
            &MockMacosVerifier { allow: true }
        )
        .unwrap_err(),
        "macos_manifest_team_id_mismatch"
    );

    // Rejects truncated archive
    let truncated = &good_archive[..good_archive.len() - 3];
    assert_eq!(
        parse_and_extract_macos_component_set(
            truncated,
            Some("arm64"),
            &dir.join("rel-trunc"),
            &MockMacosVerifier { allow: true }
        )
        .unwrap_err(),
        "macos_component_set_length_mismatch"
    );

    // Rejects bad codesign
    assert_eq!(
        parse_and_extract_macos_component_set(
            &good_archive,
            Some("arm64"),
            &dir.join("rel-codesign-fail"),
            &MockMacosVerifier { allow: false }
        )
        .unwrap_err(),
        "mock_codesign_rejected"
    );

    #[cfg(unix)]
    {
        let link_dest = dir.join("rel-symlink");
        std::os::unix::fs::symlink(&extract_dir, &link_dest).unwrap();
        assert_eq!(
            parse_and_extract_macos_component_set(
                &good_archive,
                Some("arm64"),
                &link_dest,
                &MockMacosVerifier { allow: true }
            )
            .unwrap_err(),
            "macos_dest_dir_symlink_refused"
        );
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn windows_and_linux_manifests_validate_and_reject_tampering() {
    let dir = std::env::temp_dir().join(format!("rd_win_art_{}", Uuid::new_v4()));
    let vd_dir = dir.join("virtual-display");
    fs::create_dir_all(&vd_dir).unwrap();

    let signer = compiled_windows_signer_pin()
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_else(|| "a".repeat(64));

    let exe_bytes = b"fake-signed-exe".to_vec();
    let zip_bytes = b"fake-vd-zip".to_vec();
    fs::write(dir.join(REMOTE_DESKTOP_WIN_WORKER_FILENAME), &exe_bytes).unwrap();
    fs::write(dir.join(REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME), &zip_bytes).unwrap();

    let mut vd_files = Vec::new();
    for name in REMOTE_DESKTOP_VIRTUAL_DISPLAY_FILES {
        let content = format!("content-{name}").into_bytes();
        fs::write(vd_dir.join(name), &content).unwrap();
        vd_files.push(serde_json::json!({
            "name": name,
            "size": content.len(),
            "sha256": sha256_hex(&content)
        }));
    }
    let vd_manifest = serde_json::json!({
        "manifestVersion": 1,
        "hardwareId": "ImcodesVirtualDisplay",
        "dllSignerSha256": signer,
        "catalogSignerSha256": signer,
        "files": vd_files
    });
    fs::write(
        vd_dir.join(REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME),
        serde_json::to_vec(&vd_manifest).unwrap(),
    )
    .unwrap();

    let win_manifest = serde_json::json!({
        "manifestVersion": 2,
        "workerVersion": "0.1.200",
        "protocolVersion": 2,
        "ipcVersion": 1,
        "os": "win32",
        "arch": "x64",
        "fileName": REMOTE_DESKTOP_WIN_WORKER_FILENAME,
        "size": exe_bytes.len(),
        "sha256": sha256_hex(&exe_bytes),
        "authenticodeSignerSha256": signer,
        "libwebrtcRevision": LIBWEBRTC_REVISION,
        "virtualDisplay": {
            "archiveFileName": REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
            "packageManifestFileName": REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME,
            "size": zip_bytes.len(),
            "sha256": sha256_hex(&zip_bytes)
        },
        "toolchain": {
            "msvc": "14.42",
            "windowsSdk": "10.0.22621.0",
            "cmake": "3.30.0",
            "ninja": "1.12.1",
            "depotTools": DEPOT_TOOLS_REVISION
        }
    });
    fs::write(
        dir.join(format!(
            "{REMOTE_DESKTOP_WIN_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
        )),
        serde_json::to_vec(&win_manifest).unwrap(),
    )
    .unwrap();

    let ok = validate_windows_worker_dir(&dir, &MockWinVerifier { allow: true }).unwrap();
    assert_eq!(ok.worker_version, "0.1.200");
    assert_eq!(
        validate_windows_worker_dir(&dir, &MockWinVerifier { allow: false }).unwrap_err(),
        "mock_win_signer_rejected"
    );

    let linux_m = serde_json::json!({
        "schemaVersion": 1,
        "artifact": {
            "fileName": REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
            "os": "linux",
            "arch": "x64",
            "size": 1024,
            "sha256": sha256_hex(b"linux-bin")
        },
        "build": { "source": "ci", "version": "0.1.200" }
    });
    assert!(parse_and_validate_linux_manifest(&serde_json::to_vec(&linux_m).unwrap()).is_ok());
    assert_eq!(
        build_rd_artifact_url("https://im.example.com", "srv_1", "mac", "arm64", ASSET_REMOTE_DESKTOP_MACOS_COMPONENT_SET).unwrap(),
        "https://im.example.com/api/enroll/v2/node-artifact?serverId=srv_1&os=mac&arch=arm64&abiProfile=edge&asset=remote-desktop-macos-component-set"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn download_rd_artifact_handles_real_server_headers_without_abi_header_and_blocks_insecure_redirect() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let body = b"artifact-payload-bytes".to_vec();
    let sha = sha256_hex(&body);
    let sha_srv = sha.clone();
    let req_count = Arc::new(AtomicUsize::new(0));
    let req_count_srv = req_count.clone();
    let saw_opt_in_all = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let saw_opt_in_srv = saw_opt_in_all.clone();

    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let idx = req_count_srv.fetch_add(1, Ordering::AcqRel);
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).await.unwrap();
            let req_txt = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            if !req_txt.contains("x-imcodes-external-artifact-redirect: 1") {
                saw_opt_in_srv.store(false, Ordering::Release);
            }
            if idx == 0 {
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nX-IMCodes-Node-Artifact-Sha256: {}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Filename: imcodes-linux-remote-desktop-worker\r\nX-IMCodes-Node-Artifact-Version: 0.1.200\r\nConnection: close\r\n\r\n",
                    body.len(),
                    sha_srv,
                    body.len(),
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
                sock.write_all(&body).await.unwrap();
            } else {
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/evil\r\nX-IMCodes-Node-Artifact-Sha256: {}\r\nConnection: close\r\n\r\n",
                    sha_srv
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        }
    });

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_1".into(),
        server_url: format!("http://{addr}"),
        node_id: Some("1234567890".into()),
        token: "tok_test".into(),
        install_id: "inst_1".into(),
        abi_profile: "edge".into(),
        node_role: "controlled".into(),
        ref_name: None,
        display_name: None,
        enrolled_at: None,
        bound_user: None,
        claim_state: None,
    };
    let dl = download_rd_artifact(
        &client,
        &cred,
        "linux",
        "x64",
        ASSET_REMOTE_DESKTOP_WORKER,
        Some(REMOTE_DESKTOP_LINUX_WORKER_FILENAME),
    )
    .await
    .unwrap();
    assert_eq!(dl.sha256, sha);
    assert_eq!(dl.version.as_deref(), Some("0.1.200"));

    let redir_err = download_rd_artifact(
        &client,
        &cred,
        "linux",
        "x64",
        ASSET_REMOTE_DESKTOP_WORKER,
        Some(REMOTE_DESKTOP_LINUX_WORKER_FILENAME),
    )
    .await
    .unwrap_err();
    assert_eq!(redir_err, "verification_failed:insecure_redirect");
    assert!(saw_opt_in_all.load(Ordering::Acquire));
    assert_eq!(
        req_count.load(Ordering::Acquire),
        2,
        "insecure redirect MUST fail closed without falling back to origin"
    );
    srv.abort();
}

#[tokio::test]
async fn download_rd_artifact_follows_multi_hop_redirect_without_auth_and_falls_back_to_origin_on_cdn_failure() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;

    async fn read_http_req(sock: &mut tokio::net::TcpStream) -> String {
        let mut acc = Vec::new();
        let mut buf = [0u8; 2048];
        loop {
            let n = sock.read(&mut buf).await.unwrap();
            if n == 0 {
                break;
            }
            acc.extend_from_slice(&buf[..n]);
            if acc.windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
        }
        String::from_utf8_lossy(&acc).to_ascii_lowercase()
    }

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let body = b"rd-worker-r2-bytes".to_vec();
    let sha = sha256_hex(&body);

    // 1. Multi-hop redirect (origin -> hop1 -> hop2 CDN) with auth stripped on redirected hops.
    let cdn2_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cdn2_addr = cdn2_listener.local_addr().unwrap();
    let cdn_saw_auth = Arc::new(AtomicBool::new(false));
    let cdn_saw_auth_2 = cdn_saw_auth.clone();
    let body_cdn2 = body.clone();
    let cdn2_srv = tokio::spawn(async move {
        let (mut sock, _) = cdn2_listener.accept().await.unwrap();
        let req = read_http_req(&mut sock).await;
        if req.contains("authorization:") || req.contains("x-server-id:") {
            cdn_saw_auth_2.store(true, Ordering::Release);
        }
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body_cdn2.len()
        );
        sock.write_all(resp.as_bytes()).await.unwrap();
        sock.write_all(&body_cdn2).await.unwrap();
    });

    let hop1_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let hop1_addr = hop1_listener.local_addr().unwrap();
    let cdn_saw_auth_1 = cdn_saw_auth.clone();
    let hop1_srv = tokio::spawn(async move {
        let (mut sock, _) = hop1_listener.accept().await.unwrap();
        let req = read_http_req(&mut sock).await;
        if req.contains("authorization:") || req.contains("x-server-id:") {
            cdn_saw_auth_1.store(true, Ordering::Release);
        }
        let resp = format!(
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{cdn2_addr}/r2-object\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        sock.write_all(resp.as_bytes()).await.unwrap();
    });

    let origin1_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin1_addr = origin1_listener.local_addr().unwrap();
    let origin1_saw_opt_in = Arc::new(AtomicBool::new(false));
    let origin1_saw_opt_in_srv = origin1_saw_opt_in.clone();
    let sha_1 = sha.clone();
    let len_1 = body.len();
    let origin1_srv = tokio::spawn(async move {
        let (mut sock, _) = origin1_listener.accept().await.unwrap();
        let req = read_http_req(&mut sock).await;
        if req.contains("x-imcodes-external-artifact-redirect: 1")
            && req.contains("authorization: bearer tok_test")
        {
            origin1_saw_opt_in_srv.store(true, Ordering::Release);
        }
        let resp = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://{hop1_addr}/edge-redirect\r\nX-IMCodes-Node-Artifact-Sha256: {sha_1}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {len_1}\r\nX-IMCodes-Node-Artifact-Filename: {REMOTE_DESKTOP_WIN_WORKER_FILENAME}\r\nX-IMCodes-Node-Artifact-Version: 0.1.300\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        sock.write_all(resp.as_bytes()).await.unwrap();
    });

    let cred1 = ControlledNodeCredential {
        version: 2,
        server_id: "srv_1".into(),
        server_url: format!("http://{origin1_addr}"),
        node_id: Some("1234567890".into()),
        token: "tok_test".into(),
        install_id: "inst_1".into(),
        abi_profile: "edge".into(),
        node_role: "controlled".into(),
        ref_name: None,
        display_name: None,
        enrolled_at: None,
        bound_user: None,
        claim_state: None,
    };
    let dl1 = download_rd_artifact_with_options(
        &client,
        &cred1,
        "win",
        "x64",
        ASSET_REMOTE_DESKTOP_WORKER,
        Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
        true,
    )
    .await
    .unwrap();
    assert_eq!(dl1.bytes, body);
    assert_eq!(dl1.sha256, sha);
    assert_eq!(dl1.version.as_deref(), Some("0.1.300"));
    assert!(origin1_saw_opt_in.load(Ordering::Acquire));
    assert!(!cdn_saw_auth.load(Ordering::Acquire));
    cdn2_srv.abort();
    hop1_srv.abort();
    origin1_srv.abort();

    // 2. CDN failure (HTTP 502 and corrupted CDN bytes) -> falls back once to origin WITHOUT opt-in header.
    let bad_cdn_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bad_cdn_addr = bad_cdn_listener.local_addr().unwrap();
    let bad_cdn_calls = Arc::new(AtomicUsize::new(0));
    let bad_cdn_calls_srv = bad_cdn_calls.clone();
    let bad_cdn_srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = bad_cdn_listener.accept().await else {
                break;
            };
            let c = bad_cdn_calls_srv.fetch_add(1, Ordering::AcqRel);
            let _ = read_http_req(&mut sock).await;
            if c == 0 {
                sock.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await
                    .unwrap();
            } else {
                sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\ncorrupted")
                    .await
                    .unwrap();
            }
        }
    });

    let fb_origin_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let fb_origin_addr = fb_origin_listener.local_addr().unwrap();
    let fb_calls = Arc::new(AtomicUsize::new(0));
    let fb_calls_srv = fb_calls.clone();
    let fb_second_had_opt_in = Arc::new(AtomicBool::new(false));
    let fb_second_opt_srv = fb_second_had_opt_in.clone();
    let sha_2 = sha.clone();
    let body_2 = body.clone();
    let fb_origin_srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = fb_origin_listener.accept().await else {
                break;
            };
            let n = fb_calls_srv.fetch_add(1, Ordering::AcqRel);
            let req = read_http_req(&mut sock).await;
            let has_opt_in = req.contains("x-imcodes-external-artifact-redirect: 1");
            if n % 2 == 0 && has_opt_in {
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://{bad_cdn_addr}/bad\r\nX-IMCodes-Node-Artifact-Sha256: {sha_2}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Filename: {REMOTE_DESKTOP_WIN_WORKER_FILENAME}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    body_2.len()
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            } else {
                if has_opt_in {
                    fb_second_opt_srv.store(true, Ordering::Release);
                }
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nX-IMCodes-Node-Artifact-Sha256: {sha_2}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Filename: {REMOTE_DESKTOP_WIN_WORKER_FILENAME}\r\nX-IMCodes-Node-Artifact-Version: 0.1.300\r\nConnection: close\r\n\r\n",
                    body_2.len(),
                    body_2.len()
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
                sock.write_all(&body_2).await.unwrap();
            }
        }
    });

    let cred2 = ControlledNodeCredential {
        server_url: format!("http://{fb_origin_addr}"),
        ..cred1.clone()
    };
    let dl2 = download_rd_artifact_with_options(
        &client,
        &cred2,
        "win",
        "x64",
        ASSET_REMOTE_DESKTOP_WORKER,
        Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
        true,
    )
    .await
    .unwrap();
    assert_eq!(dl2.bytes, body);
    assert_eq!(dl2.sha256, sha);
    assert_eq!(fb_calls.load(Ordering::Acquire), 2);
    assert!(!fb_second_had_opt_in.load(Ordering::Acquire));

    let dl3 = download_rd_artifact_with_options(
        &client,
        &cred2,
        "win",
        "x64",
        ASSET_REMOTE_DESKTOP_WORKER,
        Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
        true,
    )
    .await
    .unwrap();
    assert_eq!(dl3.bytes, body);
    assert_eq!(dl3.sha256, sha);
    assert_eq!(fb_calls.load(Ordering::Acquire), 4);
    assert!(!fb_second_had_opt_in.load(Ordering::Acquire));
    bad_cdn_srv.abort();
    fb_origin_srv.abort();

    // 3. Present-but-invalid Location (file://, invalid URL, empty, non-UTF8) and origin 404 fail closed without fallback.
    let sec_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sec_addr = sec_listener.local_addr().unwrap();
    let sec_calls = Arc::new(AtomicUsize::new(0));
    let sec_calls_srv = sec_calls.clone();
    let sha_3 = sha.clone();
    let sec_srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = sec_listener.accept().await else {
                break;
            };
            let idx = sec_calls_srv.fetch_add(1, Ordering::AcqRel);
            let _ = read_http_req(&mut sock).await;
            if idx == 0 {
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: file:///etc/passwd\r\nX-IMCodes-Node-Artifact-Sha256: {sha_3}\r\nConnection: close\r\n\r\n"
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            } else if idx == 1 {
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: https://[invalid-redirect\r\nX-IMCodes-Node-Artifact-Sha256: {sha_3}\r\nConnection: close\r\n\r\n"
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            } else if idx == 2 {
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation:    \r\nX-IMCodes-Node-Artifact-Sha256: {sha_3}\r\nConnection: close\r\n\r\n"
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            } else if idx == 3 {
                let mut raw = format!(
                    "HTTP/1.1 302 Found\r\nLocation: "
                )
                .into_bytes();
                raw.extend_from_slice(&[0xff, 0xfe]);
                raw.extend_from_slice(
                    format!(
                        "\r\nX-IMCodes-Node-Artifact-Sha256: {sha_3}\r\nConnection: close\r\n\r\n"
                    )
                    .as_bytes(),
                );
                sock.write_all(&raw).await.unwrap();
            } else {
                sock.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await
                    .unwrap();
            }
        }
    });
    let cred3 = ControlledNodeCredential {
        server_url: format!("http://{sec_addr}"),
        ..cred1.clone()
    };
    let file_err = download_rd_artifact_with_options(
        &client,
        &cred3,
        "win",
        "x64",
        ASSET_REMOTE_DESKTOP_WORKER,
        Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
        true,
    )
    .await
    .unwrap_err();
    assert_eq!(file_err, "verification_failed:insecure_redirect");
    assert_eq!(sec_calls.load(Ordering::Acquire), 1);

    let bad_url_err = download_rd_artifact(
        &client,
        &cred3,
        "win",
        "x64",
        ASSET_REMOTE_DESKTOP_WORKER,
        Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
    )
    .await
    .unwrap_err();
    assert_eq!(bad_url_err, "download_failed:invalid_redirect");
    assert_eq!(sec_calls.load(Ordering::Acquire), 2);

    let empty_loc_err = download_rd_artifact(
        &client,
        &cred3,
        "win",
        "x64",
        ASSET_REMOTE_DESKTOP_WORKER,
        Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
    )
    .await
    .unwrap_err();
    assert_eq!(empty_loc_err, "download_failed:invalid_redirect");
    assert_eq!(sec_calls.load(Ordering::Acquire), 3);

    let non_utf8_loc_err = download_rd_artifact(
        &client,
        &cred3,
        "win",
        "x64",
        ASSET_REMOTE_DESKTOP_WORKER,
        Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
    )
    .await
    .unwrap_err();
    assert_eq!(non_utf8_loc_err, "download_failed:invalid_redirect");
    assert_eq!(sec_calls.load(Ordering::Acquire), 4);

    let err_404 = download_rd_artifact(
        &client,
        &cred3,
        "win",
        "x64",
        ASSET_REMOTE_DESKTOP_WORKER,
        Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
    )
    .await
    .unwrap_err();
    assert_eq!(err_404, "not_available:http_404");
    assert_eq!(sec_calls.load(Ordering::Acquire), 5);
    sec_srv.abort();

    // 4. Hop-limit boundary: invalid/insecure Location on the MAX_EXTERNAL_REDIRECTS-th hop
    // MUST fail closed WITHOUT falling back to origin, while valid hop-limit overflow falls back.
    let loop_cdn_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let loop_cdn_addr = loop_cdn_listener.local_addr().unwrap();
    let loop_cdn_mode = Arc::new(AtomicUsize::new(0));
    let loop_cdn_mode_srv = loop_cdn_mode.clone();
    let loop_hop = Arc::new(AtomicUsize::new(0));
    let loop_hop_srv = loop_hop.clone();
    let loop_cdn_srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = loop_cdn_listener.accept().await else {
                break;
            };
            let _ = read_http_req(&mut sock).await;
            let hop_idx = loop_hop_srv.fetch_add(1, Ordering::AcqRel);
            let mode = loop_cdn_mode_srv.load(Ordering::Acquire);
            let next_loc = if hop_idx + 1 < MAX_EXTERNAL_REDIRECTS {
                format!("http://{loop_cdn_addr}/hop/{}", hop_idx + 1)
            } else if mode == 0 {
                "file:///etc/passwd".to_string()
            } else if mode == 1 {
                "   ".to_string()
            } else {
                format!("http://{loop_cdn_addr}/hop/overflow")
            };
            let resp = format!(
                "HTTP/1.1 302 Found\r\nLocation: {next_loc}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        }
    });

    let loop_origin_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let loop_origin_addr = loop_origin_listener.local_addr().unwrap();
    let loop_origin_calls = Arc::new(AtomicUsize::new(0));
    let loop_origin_calls_srv = loop_origin_calls.clone();
    let sha_4 = sha.clone();
    let body_4 = body.clone();
    let loop_origin_srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = loop_origin_listener.accept().await else {
                break;
            };
            loop_origin_calls_srv.fetch_add(1, Ordering::AcqRel);
            let req = read_http_req(&mut sock).await;
            if req.contains("x-imcodes-external-artifact-redirect: 1") {
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://{loop_cdn_addr}/hop/0\r\nX-IMCodes-Node-Artifact-Sha256: {sha_4}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Filename: {REMOTE_DESKTOP_WIN_WORKER_FILENAME}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    body_4.len()
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            } else {
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nX-IMCodes-Node-Artifact-Sha256: {sha_4}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Filename: {REMOTE_DESKTOP_WIN_WORKER_FILENAME}\r\nConnection: close\r\n\r\n",
                    body_4.len(),
                    body_4.len()
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
                sock.write_all(&body_4).await.unwrap();
            }
        }
    });

    let cred4 = ControlledNodeCredential {
        server_url: format!("http://{loop_origin_addr}"),
        ..cred1
    };

    // 5th hop insecure `file://` -> fail closed without origin fallback
    loop_cdn_mode.store(0, Ordering::Release);
    loop_hop.store(0, Ordering::Release);
    loop_origin_calls.store(0, Ordering::Release);
    let hop5_insecure = download_rd_artifact_with_options(
        &client,
        &cred4,
        "win",
        "x64",
        ASSET_REMOTE_DESKTOP_WORKER,
        Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
        true,
    )
    .await
    .unwrap_err();
    assert_eq!(hop5_insecure, "verification_failed:insecure_redirect");
    assert_eq!(loop_origin_calls.load(Ordering::Acquire), 1);

    // 5th hop empty Location -> fail closed without origin fallback
    loop_cdn_mode.store(1, Ordering::Release);
    loop_hop.store(0, Ordering::Release);
    loop_origin_calls.store(0, Ordering::Release);
    let hop5_empty = download_rd_artifact_with_options(
        &client,
        &cred4,
        "win",
        "x64",
        ASSET_REMOTE_DESKTOP_WORKER,
        Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
        true,
    )
    .await
    .unwrap_err();
    assert_eq!(hop5_empty, "download_failed:invalid_redirect");
    assert_eq!(loop_origin_calls.load(Ordering::Acquire), 1);

    // 5th hop valid overflow -> falls back to direct origin once and succeeds
    loop_cdn_mode.store(2, Ordering::Release);
    loop_hop.store(0, Ordering::Release);
    loop_origin_calls.store(0, Ordering::Release);
    let hop5_overflow_ok = download_rd_artifact_with_options(
        &client,
        &cred4,
        "win",
        "x64",
        ASSET_REMOTE_DESKTOP_WORKER,
        Some(REMOTE_DESKTOP_WIN_WORKER_FILENAME),
        true,
    )
    .await
    .unwrap();
    assert_eq!(hop5_overflow_ok.bytes, body);
    assert_eq!(hop5_overflow_ok.sha256, sha);
    assert_eq!(loop_origin_calls.load(Ordering::Acquire), 2);

    loop_cdn_srv.abort();
    loop_origin_srv.abort();
}

#[test]
fn uniform_discovery_verifies_installed_components_and_overrides_fail_closed() {
    let dir = std::env::temp_dir().join(format!("rd_disc_trust_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let good_archive = build_macos_component_set(REMOTE_DESKTOP_MACOS_TEAM_ID);
    let mac_store = dir
        .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
        .join("darwin-arm64");
    let rel_sha = sha256_hex(&good_archive);
    let rel_name = format!("sha256-{rel_sha}");
    let rel_dir = mac_store.join("releases").join(&rel_name);
    parse_and_extract_macos_component_set(
        &good_archive,
        Some("arm64"),
        &rel_dir,
        &MockMacosVerifier { allow: true },
    )
    .unwrap();
    fs::write(mac_store.join("current"), format!("{rel_name}\n")).unwrap();

    // 1. Valid macOS release passes uniform discovery with codesign + sha256 verification
    let mac_ok = discover_installed_worker_state_for_target(
        &dir,
        true,
        None,
        "mac",
        "arm64",
        &MockMacosVerifier { allow: true },
        &MockWinVerifier { allow: true },
        &MockLinuxSharedLibVerifier { allow: true },
    );
    assert_eq!(
        mac_ok.executable_path,
        Some(rel_dir.join(REMOTE_DESKTOP_MACOS_WORKER_FILENAME))
    );
    assert!(mac_ok
        .capabilities
        .iter()
        .any(|c| c == REMOTE_DESKTOP_SESSION_CAPABILITY));

    // 2. Codesign rejection withdraws runnable state cleanly
    let mac_bad_sig = discover_installed_worker_state_for_target(
        &dir,
        true,
        None,
        "mac",
        "arm64",
        &MockMacosVerifier { allow: false },
        &MockWinVerifier { allow: true },
        &MockLinuxSharedLibVerifier { allow: true },
    );
    assert!(mac_bad_sig.executable_path.is_none());
    assert!(!mac_bad_sig
        .capabilities
        .iter()
        .any(|c| c == REMOTE_DESKTOP_SESSION_CAPABILITY));

    // 3. Tampering an extracted macOS component fails discovery (even if manifest untouched)
    fs::write(rel_dir.join(REMOTE_DESKTOP_MACOS_DISCLOSURE_FILENAME), b"tampered").unwrap();
    let mac_tampered = discover_installed_worker_state_for_target(
        &dir,
        true,
        None,
        "mac",
        "arm64",
        &MockMacosVerifier { allow: true },
        &MockWinVerifier { allow: true },
        &MockLinuxSharedLibVerifier { allow: true },
    );
    assert!(mac_tampered.executable_path.is_none());
    assert!(!mac_tampered
        .capabilities
        .iter()
        .any(|c| c == REMOTE_DESKTOP_SESSION_CAPABILITY));

    // 4. Unverified override binaries on macOS, Linux, and Windows MUST fail closed (no runnable caps)
    let bogus_bin = dir.join("rogue-worker");
    fs::write(&bogus_bin, b"rogue").unwrap();
    for (os, arch, bogus_name) in [
        ("mac", "arm64", REMOTE_DESKTOP_MACOS_WORKER_FILENAME),
        ("linux", "x64", REMOTE_DESKTOP_LINUX_WORKER_FILENAME),
        ("win", "x64", REMOTE_DESKTOP_WIN_WORKER_FILENAME),
    ] {
        let ov_dir = dir.join(format!("ov-{os}"));
        fs::create_dir_all(&ov_dir).unwrap();
        let ov_path = ov_dir.join(bogus_name);
        fs::write(&ov_path, b"unverified-override").unwrap();
        let st = discover_installed_worker_state_for_target(
            &dir,
            true,
            Some(&ov_path),
            os,
            arch,
            &MockMacosVerifier { allow: true },
            &MockWinVerifier { allow: true },
            &MockLinuxSharedLibVerifier { allow: true },
        );
        assert!(st.executable_path.is_none(), "unverified {os} override must fail closed");
        assert!(st.capabilities.is_empty(), "unverified {os} override must advertise nothing");
    }

    // 5. Verified Linux directory passes, tampered Linux binary fails
    let linux_dir = dir
        .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
        .join(REMOTE_DESKTOP_LINUX_PLATFORM_DIR);
    fs::create_dir_all(&linux_dir).unwrap();
    let lbytes = b"verified-linux-worker".to_vec();
    fs::write(linux_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME), &lbytes).unwrap();
    let lman = serde_json::json!({
        "schemaVersion": 1,
        "artifact": {
            "fileName": REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
            "os": "linux",
            "arch": "x64",
            "size": lbytes.len(),
            "sha256": sha256_hex(&lbytes)
        },
        "build": { "source": "ci", "version": "0.1.200" }
    });
    fs::write(
        linux_dir.join(format!(
            "{REMOTE_DESKTOP_LINUX_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
        )),
        serde_json::to_vec(&lman).unwrap(),
    )
    .unwrap();
    let lin_ok = discover_installed_worker_state_for_target(
        &dir,
        true,
        None,
        "linux",
        "x64",
        &MockMacosVerifier { allow: true },
        &MockWinVerifier { allow: true },
        &MockLinuxSharedLibVerifier { allow: true },
    );
    assert_eq!(
        lin_ok.executable_path,
        Some(linux_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME))
    );
    assert!(lin_ok
        .capabilities
        .iter()
        .any(|c| c == REMOTE_DESKTOP_SESSION_CAPABILITY));

    let lin_missing_libs = discover_installed_worker_state_for_target(
        &dir,
        true,
        None,
        "linux",
        "x64",
        &MockMacosVerifier { allow: true },
        &MockWinVerifier { allow: true },
        &MockLinuxSharedLibVerifier { allow: false },
    );
    assert!(lin_missing_libs.executable_path.is_none());
    assert!(lin_missing_libs.installable);
    assert!(lin_missing_libs
        .capabilities
        .iter()
        .any(|c| c == REMOTE_DESKTOP_INSTALLABLE_CAPABILITY));

    fs::write(linux_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME), b"tampered").unwrap();
    let lin_bad = discover_installed_worker_state_for_target(
        &dir,
        true,
        None,
        "linux",
        "x64",
        &MockMacosVerifier { allow: true },
        &MockWinVerifier { allow: true },
        &MockLinuxSharedLibVerifier { allow: true },
    );
    assert!(lin_bad.executable_path.is_none());
    assert!(lin_bad.installable);
    assert!(lin_bad
        .capabilities
        .iter()
        .any(|c| c == REMOTE_DESKTOP_INSTALLABLE_CAPABILITY));
    assert!(!lin_bad
        .capabilities
        .iter()
        .any(|c| c == REMOTE_DESKTOP_SESSION_CAPABILITY));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn verified_capability_sets_match_shared_wire_protocol_and_relay_cap() {
    for (platform, caps) in [
        ("win", windows_verified_capabilities()),
        ("mac", macos_verified_capabilities()),
        ("linux", linux_verified_capabilities()),
    ] {
        assert!(
            caps.contains(&REMOTE_DESKTOP_RELAY_CAP_CAPABILITY.to_string()),
            "{platform} must advertise relay.bitrate-cap.v1"
        );
        assert!(
            caps.contains(&REMOTE_DESKTOP_ADAPTER_LOCAL_DISCLOSURE.to_string()),
            "{platform} must advertise canonical local disclosure capability"
        );
        assert!(
            caps.contains(&REMOTE_DESKTOP_ADAPTER_INPUT.to_string()),
            "{platform} must advertise canonical input capability"
        );
        assert!(
            !caps.iter().any(|c| matches!(
                c.as_str(),
                "local_consent"
                    | "capture_privacy"
                    | "input"
                    | "lock_screen"
                    | "canonical_branding"
                    | "local_disclosure"
                    | "signed_account_shell"
            )),
            "{platform} must never emit legacy short adapter names"
        );
        if platform != "win" {
            assert!(
                !caps.contains(&REMOTE_DESKTOP_CAPABILITY.to_string()),
                "{platform} must never emit legacy windows capability"
            );
        }
        assert!(caps.len() <= 24, "{platform} caps exceed bridge cap");
    }
}

#[test]
fn legacy_linux_worker_migration_verifies_copies_and_refuses_symlinks_or_overwrite() {
    let dir = std::env::temp_dir().join(format!("rd_lin_mig_{}", Uuid::new_v4()));
    let state_dir = dir.join("state");
    let legacy_dir = dir
        .join("legacy-root")
        .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
        .join(REMOTE_DESKTOP_LINUX_PLATFORM_DIR);
    fs::create_dir_all(&state_dir).unwrap();
    fs::create_dir_all(&legacy_dir).unwrap();

    let legacy_bytes = b"legacy-verified-linux-worker".to_vec();
    let legacy_man = serde_json::json!({
        "schemaVersion": 1,
        "artifact": {
            "fileName": REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
            "os": "linux",
            "arch": "x64",
            "size": legacy_bytes.len(),
            "sha256": sha256_hex(&legacy_bytes),
        },
        "build": { "source": "ci", "version": "0.1.150" },
    });
    fs::write(
        legacy_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME),
        &legacy_bytes,
    )
    .unwrap();
    fs::write(
        legacy_dir.join(format!(
            "{REMOTE_DESKTOP_LINUX_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
        )),
        serde_json::to_vec(&legacy_man).unwrap(),
    )
    .unwrap();

    // Missing shared libs must fail closed and migrate nothing
    let discovered_missing_libs = discover_installed_worker_state_for_target_with_legacy(
        &state_dir,
        true,
        None,
        "linux",
        "x64",
        &MockMacosVerifier { allow: true },
        &MockWinVerifier { allow: true },
        &MockLinuxSharedLibVerifier { allow: false },
        Some(&legacy_dir),
    );
    assert!(discovered_missing_libs.executable_path.is_none());
    assert!(discovered_missing_libs.installable);

    // Verified legacy worker migrates cleanly into state_dir and preserves legacy files
    let discovered = discover_installed_worker_state_for_target_with_legacy(
        &state_dir,
        true,
        None,
        "linux",
        "x64",
        &MockMacosVerifier { allow: true },
        &MockWinVerifier { allow: true },
        &MockLinuxSharedLibVerifier { allow: true },
        Some(&legacy_dir),
    );
    let dest_bin = state_dir
        .join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR)
        .join(REMOTE_DESKTOP_LINUX_PLATFORM_DIR)
        .join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME);
    assert_eq!(discovered.executable_path, Some(dest_bin.clone()));
    assert_eq!(discovered.installed_version.as_deref(), Some("0.1.150"));
    assert!(!discovered.installable);
    assert!(legacy_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME).exists());

    // Existing verified worker in state_dir is never overwritten by a newer/older legacy copy
    let newer_bytes = b"existing-newer-worker".to_vec();
    let newer_man = serde_json::json!({
        "schemaVersion": 1,
        "artifact": {
            "fileName": REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
            "os": "linux",
            "arch": "x64",
            "size": newer_bytes.len(),
            "sha256": sha256_hex(&newer_bytes),
        },
        "build": { "source": "ci", "version": "0.1.250" },
    });
    fs::write(&dest_bin, &newer_bytes).unwrap();
    fs::write(
        dest_bin.parent().unwrap().join(format!(
            "{REMOTE_DESKTOP_LINUX_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
        )),
        serde_json::to_vec(&newer_man).unwrap(),
    )
    .unwrap();
    let migrated_again = migrate_legacy_linux_worker_dir_with(
        &state_dir,
        &legacy_dir,
        "x64",
        &MockLinuxSharedLibVerifier { allow: true },
    )
    .unwrap();
    assert!(!migrated_again, "existing verified worker must not be overwritten");
    assert_eq!(fs::read(&dest_bin).unwrap(), newer_bytes);

    // Even an existing unverified/partial worker directory in state_dir MUST NOT be overwritten
    fs::write(&dest_bin, b"existing-unverified-bytes").unwrap();
    let migrated_over_unverified = migrate_legacy_linux_worker_dir_with(
        &state_dir,
        &legacy_dir,
        "x64",
        &MockLinuxSharedLibVerifier { allow: true },
    )
    .unwrap();
    assert!(
        !migrated_over_unverified,
        "existing worker directory (even unverified) must never be overwritten by auto-migration"
    );
    assert_eq!(fs::read(&dest_bin).unwrap(), b"existing-unverified-bytes");

    // Discovery also must not auto-migrate over an existing broken dir
    let disc_over_existing = discover_installed_worker_state_for_target_with_legacy(
        &state_dir,
        true,
        None,
        "linux",
        "x64",
        &MockMacosVerifier { allow: true },
        &MockWinVerifier { allow: true },
        &MockLinuxSharedLibVerifier { allow: true },
        Some(&legacy_dir),
    );
    assert!(disc_over_existing.executable_path.is_none());
    assert_eq!(fs::read(&dest_bin).unwrap(), b"existing-unverified-bytes");

    // Ensure no staging leftovers remain in sidecar root
    let sidecar_entries: Vec<String> = fs::read_dir(state_dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR))
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert!(!sidecar_entries.iter().any(|n| n.starts_with(".staging-")));

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let sym_state = dir.join("sym-state");
        let sym_legacy = dir.join("sym-legacy");
        fs::create_dir_all(&sym_state).unwrap();
        symlink(&legacy_dir, &sym_legacy).unwrap();
        assert!(migrate_legacy_linux_worker_dir_with(
            &sym_state,
            &sym_legacy,
            "x64",
            &MockLinuxSharedLibVerifier { allow: true },
        )
        .is_err());
    }

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn bounded_lib_probe_enforces_deadline_on_leaked_pipes_and_caps_output() {
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("rd_lib_probe_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();

    // 1. Clean output -> Ok(true); "not found" -> Ok(false); non-zero exit -> Err
    let ok_sh = dir.join("ok.sh");
    fs::write(&ok_sh, "#!/bin/sh\necho 'libX11.so.6 => /usr/lib/libX11.so.6'\n").unwrap();
    fs::set_permissions(&ok_sh, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(
        run_bounded_lib_probe_with_timeout(
            ok_sh.as_os_str(),
            &[],
            None,
            std::time::Duration::from_secs(2),
            4096,
        ),
        Ok(true)
    );

    let missing_sh = dir.join("missing.sh");
    fs::write(&missing_sh, "#!/bin/sh\necho 'libXtst.so.6 => not found'\n").unwrap();
    fs::set_permissions(&missing_sh, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(
        run_bounded_lib_probe_with_timeout(
            missing_sh.as_os_str(),
            &[],
            None,
            std::time::Duration::from_secs(2),
            4096,
        ),
        Ok(false)
    );

    let fail_sh = dir.join("fail.sh");
    fs::write(&fail_sh, "#!/bin/sh\nexit 2\n").unwrap();
    fs::set_permissions(&fail_sh, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(
        run_bounded_lib_probe_with_timeout(
            fail_sh.as_os_str(),
            &[],
            None,
            std::time::Duration::from_secs(2),
            4096,
        ),
        Err("lib_probe_exit:2".to_string())
    );

    // 2. Child exits immediately while grandchild keeps stdout pipe open -> bounded by deadline
    let leak_sh = dir.join("leak.sh");
    fs::write(&leak_sh, "#!/bin/sh\n(sleep 10) &\nexit 0\n").unwrap();
    fs::set_permissions(&leak_sh, fs::Permissions::from_mode(0o755)).unwrap();
    let started = std::time::Instant::now();
    let leak_res = run_bounded_lib_probe_with_timeout(
        leak_sh.as_os_str(),
        &[],
        None,
        std::time::Duration::from_millis(150),
        4096,
    );
    assert_eq!(leak_res, Err("lib_probe_timeout".to_string()));
    assert!(
        started.elapsed() < std::time::Duration::from_secs(2),
        "leaked pipe must return promptly within unified deadline, took {:?}",
        started.elapsed()
    );

    // 3. Hanging child -> bounded timeout
    let hang_sh = dir.join("hang.sh");
    fs::write(&hang_sh, "#!/bin/sh\nsleep 10\n").unwrap();
    fs::set_permissions(&hang_sh, fs::Permissions::from_mode(0o755)).unwrap();
    let started_hang = std::time::Instant::now();
    let hang_res = run_bounded_lib_probe_with_timeout(
        hang_sh.as_os_str(),
        &[],
        None,
        std::time::Duration::from_millis(150),
        4096,
    );
    assert_eq!(hang_res, Err("lib_probe_timeout".to_string()));
    assert!(started_hang.elapsed() < std::time::Duration::from_secs(2));

    // 4. Oversized output -> capped and rejected cleanly without unbounded allocation
    let flood_sh = dir.join("flood.sh");
    fs::write(&flood_sh, "#!/bin/sh\ndd if=/dev/zero bs=1024 count=32 2>/dev/null | tr '\\0' 'A'\n").unwrap();
    fs::set_permissions(&flood_sh, fs::Permissions::from_mode(0o755)).unwrap();
    let flood_res = run_bounded_lib_probe_with_timeout(
        flood_sh.as_os_str(),
        &[],
        None,
        std::time::Duration::from_secs(2),
        1024,
    );
    assert_eq!(flood_res, Err("lib_probe_output_exceeded".to_string()));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn linux_install_validates_shared_libs_before_commit_and_preserves_existing_worker() {
    let dir = std::env::temp_dir().join(format!("rd_lin_inst_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();

    let new_bytes = b"new-linux-worker-v2".to_vec();
    let new_sha = sha256_hex(&new_bytes);
    let new_manifest = serde_json::to_vec(&serde_json::json!({
        "schemaVersion": 1,
        "artifact": {
            "fileName": REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
            "os": "linux",
            "arch": "x64",
            "size": new_bytes.len(),
            "sha256": new_sha,
        },
        "build": { "source": "ci", "version": "0.1.300" },
    }))
    .unwrap();

    let serve_once = |manifest_bytes: Vec<u8>, bin_bytes: Vec<u8>| async move {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            for _ in 0..2 {
                if let Ok((mut sock, _)) = listener.accept().await {
                    let mut buf = [0u8; 4096];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let body = if req.contains("asset=remote-desktop-worker-manifest") {
                        &manifest_bytes
                    } else {
                        &bin_bytes
                    };
                    let sha = sha256_hex(body);
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nX-IMCodes-Node-Artifact-Sha256: {}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Version: 0.1.300\r\nConnection: close\r\n\r\n",
                        body.len(),
                        sha,
                        body.len(),
                    );
                    let _ = sock.write_all(hdr.as_bytes()).await;
                    let _ = sock.write_all(body).await;
                }
            }
        });
        addr
    };

    // Pre-seed an existing working v0.1.100 installation
    let sidecar_root = dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR);
    let worker_dir = sidecar_root.join(REMOTE_DESKTOP_LINUX_PLATFORM_DIR);
    fs::create_dir_all(&worker_dir).unwrap();
    let old_bytes = b"existing-linux-worker-v1".to_vec();
    let old_manifest = serde_json::to_vec(&serde_json::json!({
        "schemaVersion": 1,
        "artifact": {
            "fileName": REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
            "os": "linux",
            "arch": "x64",
            "size": old_bytes.len(),
            "sha256": sha256_hex(&old_bytes),
        },
        "build": { "source": "ci", "version": "0.1.100" },
    }))
    .unwrap();
    fs::write(worker_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME), &old_bytes).unwrap();
    fs::write(
        worker_dir.join(format!(
            "{REMOTE_DESKTOP_LINUX_WORKER_FILENAME}{REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}"
        )),
        &old_manifest,
    )
    .unwrap();

    let cred_for = |addr: std::net::SocketAddr| ControlledNodeCredential {
        version: 2,
        server_id: "srv_lin".into(),
        server_url: format!("http://{addr}"),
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

    // 1. Failing shared-lib check on staged artifact must fail closed, return VERIFICATION_FAILED,
    // preserve existing v0.1.100 bytes, and leave zero staging residue.
    let addr_fail = serve_once(new_manifest.clone(), new_bytes.clone()).await;
    let fail_outcome = install_or_refresh_platform_worker_cancellable_for_target_with(
        &dir,
        &cred_for(addr_fail),
        Some("0.1.100"),
        "linux",
        "x64",
        &|| false,
        &MockLinuxSharedLibVerifier { allow: false },
    )
    .await;
    assert!(!fail_outcome.updated);
    assert_eq!(
        fail_outcome.install_error_code,
        Some(crate::remote_desktop::REMOTE_DESKTOP_INSTALL_ERROR_VERIFICATION_FAILED)
    );
    assert_eq!(
        fs::read(worker_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME)).unwrap(),
        old_bytes,
        "existing worker must be preserved when staged shared-lib verification fails"
    );
    let leftovers_fail: Vec<String> = fs::read_dir(&sidecar_root)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(leftovers_fail, vec![REMOTE_DESKTOP_LINUX_PLATFORM_DIR.to_string()]);

    // 2. Passing shared-lib check atomically publishes v0.1.300 with zero staging/backup residue.
    let addr_ok = serve_once(new_manifest, new_bytes.clone()).await;
    let ok_outcome = install_or_refresh_platform_worker_cancellable_for_target_with(
        &dir,
        &cred_for(addr_ok),
        Some("0.1.100"),
        "linux",
        "x64",
        &|| false,
        &MockLinuxSharedLibVerifier { allow: true },
    )
    .await;
    assert!(ok_outcome.updated);
    assert_eq!(ok_outcome.installed_version.as_deref(), Some("0.1.300"));
    assert!(ok_outcome.install_error_code.is_none());
    assert_eq!(
        fs::read(worker_dir.join(REMOTE_DESKTOP_LINUX_WORKER_FILENAME)).unwrap(),
        new_bytes
    );
    let leftovers_ok: Vec<String> = fs::read_dir(&sidecar_root)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(leftovers_ok, vec![REMOTE_DESKTOP_LINUX_PLATFORM_DIR.to_string()]);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn cancellable_install_aborts_before_writing_state_dir() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    let dir = std::env::temp_dir().join(format!("rd_cancel_inst_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let good_archive = build_macos_component_set(REMOTE_DESKTOP_MACOS_TEAM_ID);
    let sha = sha256_hex(&good_archive);
    let cancelled = Arc::new(AtomicBool::new(false));
    let cancelled_srv = Arc::clone(&cancelled);

    let first_archive = good_archive.clone();
    let first_sha = sha.clone();
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            // Flip cancellation before completing response so download/write aborts cleanly
            cancelled_srv.store(true, Ordering::Release);
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nX-IMCodes-Node-Artifact-Sha256: {}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Version: 0.1.200\r\nConnection: close\r\n\r\n",
                first_archive.len(),
                first_sha,
                first_archive.len(),
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.write_all(&first_archive).await;
        }
    });

    let cred = ControlledNodeCredential {
        version: 2,
        server_id: "srv_1".into(),
        server_url: format!("http://{addr}"),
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
    let is_cancelled = || cancelled.load(Ordering::Acquire);
    let outcome =
        install_or_refresh_platform_worker_cancellable(&dir, &cred, None, &is_cancelled).await;
    assert!(!outcome.updated);
    assert_eq!(outcome.reason, "session_revoked");
    assert!(!dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR).exists());

    for (os, arch) in [("mac", "arm64"), ("linux", "x64"), ("win", "x64")] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let payload = good_archive.clone();
        let payload_sha = sha.clone();
        let target_cancelled = Arc::new(AtomicBool::new(false));
        let target_cancelled_srv = Arc::clone(&target_cancelled);

        tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                target_cancelled_srv.store(true, Ordering::Release);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nX-IMCodes-Node-Artifact-Sha256: {}\r\nX-IMCodes-Node-Artifact-Size-Bytes: {}\r\nX-IMCodes-Node-Artifact-Version: 0.1.200\r\nConnection: close\r\n\r\n",
                    payload.len(),
                    payload_sha,
                    payload.len(),
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.write_all(&payload).await;
            }
        });

        let mut target_cred = cred.clone();
        target_cred.server_url = format!("http://{addr}");
        let is_target_cancelled = || target_cancelled.load(Ordering::Acquire);
        let target_outcome = install_or_refresh_platform_worker_cancellable_for_target(
            &dir,
            &target_cred,
            None,
            os,
            arch,
            &is_target_cancelled,
        )
        .await;
        assert!(!target_outcome.updated, "{os}/{arch} should not update");
        assert_eq!(target_outcome.reason, "session_revoked", "{os}/{arch} failed");
        assert!(!dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR).exists());
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn verified_capability_sets_include_auto_unlock_across_all_platforms() {
    assert!(windows_verified_capabilities()
        .iter()
        .any(|c| c == REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY));
    assert!(macos_verified_capabilities()
        .iter()
        .any(|c| c == REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY));
    assert!(linux_verified_capabilities()
        .iter()
        .any(|c| c == REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY));
}

#[test]
fn verified_capability_sets_include_local_consent_across_all_platforms() {
    for (name, caps) in [
        ("windows", windows_verified_capabilities()),
        ("macos", macos_verified_capabilities()),
        ("linux", linux_verified_capabilities()),
    ] {
        assert!(
            caps.iter().any(|c| c == REMOTE_DESKTOP_ADAPTER_LOCAL_CONSENT),
            "{name} must advertise {REMOTE_DESKTOP_ADAPTER_LOCAL_CONSENT}"
        );
        assert!(
            caps.len() <= 24,
            "{name} capability count {} exceeds 24",
            caps.len()
        );
    }
}

#[cfg(unix)]
#[test]
fn macos_selectors_are_0644_while_secrets_stay_0600() {
    use std::os::unix::fs::PermissionsExt;
    let dir = std::env::temp_dir().join(format!("rd_perms_{}", Uuid::new_v4()));
    let store_root = dir.join(REMOTE_DESKTOP_WORKER_SIDECAR_DIR).join("darwin-arm64");
    let releases_dir = store_root.join("releases");
    let rel_dir = releases_dir.join("sha256-test");
    fs::create_dir_all(&rel_dir).unwrap();
    fs::set_permissions(&store_root, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&releases_dir, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&rel_dir, fs::Permissions::from_mode(0o700)).unwrap();

    let cred_file = dir.join("credential.json");
    let pf_file = dir.join("port-forward-identity.json");
    let unlock_dir = dir.join("remote-desktop-unlock");
    let unlock_file = unlock_dir.join("sign-in-secret");
    atomic_write_bytes(&cred_file, b"{}", false).unwrap();
    atomic_write_bytes(&pf_file, b"{}", false).unwrap();
    fs::create_dir_all(&unlock_dir).unwrap();
    fs::set_permissions(&unlock_dir, fs::Permissions::from_mode(0o700)).unwrap();
    atomic_write_bytes(&unlock_file, b"secret", false).unwrap();

    let current_sel = store_root.join("current");
    let lkg_sel = store_root.join("last-known-good");
    let manifest = rel_dir.join(REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME);
    atomic_write_bytes_with_mode(&current_sel, b"sha256-test\n", 0o644).unwrap();
    atomic_write_bytes_with_mode(&lkg_sel, b"sha256-prev\n", 0o644).unwrap();
    atomic_write_bytes(&manifest, b"{}", false).unwrap();

    ensure_macos_store_permissions(&dir, &store_root, &releases_dir, Some(&rel_dir));

    assert_eq!(
        fs::metadata(&current_sel).unwrap().permissions().mode() & 0o777,
        0o644
    );
    assert_eq!(
        fs::metadata(&lkg_sel).unwrap().permissions().mode() & 0o777,
        0o644
    );
    assert_eq!(
        fs::metadata(&manifest).unwrap().permissions().mode() & 0o777,
        0o644
    );
    assert_eq!(
        fs::metadata(&store_root).unwrap().permissions().mode() & 0o777,
        0o755
    );
    assert_eq!(
        fs::metadata(&releases_dir).unwrap().permissions().mode() & 0o777,
        0o755
    );
    assert_eq!(
        fs::metadata(&rel_dir).unwrap().permissions().mode() & 0o777,
        0o755
    );
    assert_eq!(
        fs::metadata(&cred_file).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(
        fs::metadata(&pf_file).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(
        fs::metadata(&unlock_dir).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        fs::metadata(&unlock_file).unwrap().permissions().mode() & 0o777,
        0o600
    );

    let _ = fs::remove_dir_all(&dir);
}
