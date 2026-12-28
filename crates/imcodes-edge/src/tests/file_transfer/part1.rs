#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use super::super::*;
#[allow(unused_imports)]
use crate::config::default_credential_path;
#[allow(unused_imports)]
use uuid::Uuid;

#[test]
fn iso8601_formatting_is_exact() {
    assert_eq!(format_iso8601_utc(0), "1970-01-01T00:00:00.000Z");
    assert_eq!(
        format_iso8601_utc(1_700_000_000_123),
        "2023-11-14T22:13:20.123Z"
    );
}

#[test]
fn rejects_traversal_filenames_and_sensitive_home_dirs() {
    assert!(sanitize_upload_filename("../etc/passwd").is_err());
    assert!(sanitize_upload_filename("sub/file.txt").is_err());
    assert!(sanitize_upload_filename("hello.txt").is_ok());
    let scoped_home = PathBuf::from("/tmp/imcodes_denied_home_check");
    assert!(!is_canonical_path_allowed_with_home(
        &scoped_home.join(".ssh").join("id_ed25519"),
        Some(&scoped_home)
    ));
    assert!(!is_canonical_path_allowed_with_home(
        &scoped_home.join(".gnupg"),
        Some(&scoped_home)
    ));
    assert!(!is_canonical_path_allowed_with_home(
        &scoped_home.join(".pki").join("nssdb"),
        Some(&scoped_home)
    ));
    if let Some(home) = home_dir() {
        assert!(!is_canonical_path_allowed(&home.join(".ssh").join("id_ed25519")));
        assert!(!is_canonical_path_allowed(&home.join(".gnupg")));
        assert!(!is_canonical_path_allowed(&home.join(".pki").join("nssdb")));
    }
}

#[test]
fn machine_direct_hkdf_and_aes_gcm_roundtrip() {
    let cap = B64URL.encode([7u8; 32]);
    let p_t = create_machine_direct_proof(&cap, "target", "req_1234567890abcdef", "tnonce", None, 0).unwrap();
    let p_s = create_machine_direct_proof(&cap, "source", "req_1234567890abcdef", "tnonce", Some("snonce"), 0).unwrap();
    assert!(!p_t.is_empty() && !p_s.is_empty());

    let key = derive_machine_direct_key(&cap, "tnonce", "snonce", "req_1234567890abcdef").unwrap();
    let frame = encrypt_machine_direct_frame(&key, "req_1234567890abcdef", 0, b"\x01hello-direct").unwrap();
    let frame_len = u32::from_be_bytes(frame[..4].try_into().unwrap()) as usize;
    assert_eq!(frame_len + 4, frame.len());
    let plain = decrypt_machine_direct_frame(&key, "req_1234567890abcdef", 0, &frame[4..]).unwrap();
    assert_eq!(plain, b"\x01hello-direct");
    assert!(decrypt_machine_direct_frame(&key, "req_1234567890abcdef", 1, &frame[4..]).is_err());
}

#[test]
fn source_identity_to_json_preserves_safe_numbers_and_64bit_ntfs_strings() {
    let small = SourceIdentity {
        size: 42,
        mtime_ms: 1_700_000_000_123,
        device: 7,
        inode: JS_MAX_SAFE_INTEGER,
    };
    let small_json = source_identity_to_json(&small);
    assert_eq!(small_json["device"], json!(7));
    assert_eq!(small_json["inode"], json!(JS_MAX_SAFE_INTEGER));

    let large = SourceIdentity {
        size: 128,
        mtime_ms: 1_700_000_000_456,
        device: JS_MAX_SAFE_INTEGER + 1,
        inode: 57_420_895_249_428_693,
    };
    let large_json = source_identity_to_json(&large);
    assert_eq!(
        large_json["device"],
        Value::String((JS_MAX_SAFE_INTEGER + 1).to_string())
    );
    assert_eq!(
        large_json["inode"],
        Value::String("57420895249428693".to_string())
    );

    let max_id = SourceIdentity {
        size: 1,
        mtime_ms: 1,
        device: u64::MAX,
        inode: u64::MAX,
    };
    let max_json = source_identity_to_json(&max_id);
    assert_eq!(max_json["inode"], Value::String(u64::MAX.to_string()));
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn handle_machine_direct_fetch_streams_with_source_path_and_strict_frames() {
    use tokio::net::TcpListener;

    const VALID_DIRECT_ERRORS: &[&str] = &[
        "connect_failed",
        "auth_failed",
        "timeout",
        "transfer_failed",
        "size_mismatch",
        "expired",
        "source_invalid",
    ];

    async fn read_encrypted_frame(
        sock: &mut tokio::net::TcpStream,
        key: &[u8; 32],
        req_id: &str,
        counter: u64,
    ) -> Vec<u8> {
        let mut len_buf = [0u8; 4];
        sock.read_exact(&mut len_buf).await.unwrap();
        let frame_len = u32::from_be_bytes(len_buf) as usize;
        let mut cipher = vec![0u8; frame_len];
        sock.read_exact(&mut cipher).await.unwrap();
        decrypt_machine_direct_frame(key, req_id, counter, &cipher).unwrap()
    }

    let dir = std::env::temp_dir().join(format!("imcodes_direct_fetch_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let src_path = dir.join("payload.bin");
    let payload = b"0123456789abcdef-direct-fetch-body";
    fs::write(&src_path, payload).unwrap();

    let state = FileTransferState::new(
        "srv_fetch".into(),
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
    let (_auth_tx, mut auth_rx) = watch::channel(true);
    let cap = B64URL.encode([9u8; 32]);

    // 1. Full transfer, mid-stream resumed transfer (resumeOffset = 10), and empty-tail resume (resumeOffset = payload.len())
    for resume_offset in [0u64, 10u64, payload.len() as u64] {
        let req_id = format!("req_fetch_ok_{resume_offset}");
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let cap_clone = cap.clone();
        let req_clone = req_id.clone();
        let target_task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let target_nonce = "targetNonce01234567890ab";
            let proof = create_machine_direct_proof(
                &cap_clone,
                "target",
                &req_clone,
                target_nonce,
                None,
                resume_offset,
            )
            .unwrap();
            let mut hello = json!({
                "type": "target_hello",
                "requestId": req_clone,
                "nonce": target_nonce,
                "proof": proof,
            });
            if resume_offset > 0 {
                hello["resumeOffset"] = json!(resume_offset);
            }
            sock.write_all(format!("{hello}\n").as_bytes()).await.unwrap();

            let mut line = Vec::new();
            let mut b = [0u8; 1];
            loop {
                sock.read_exact(&mut b).await.unwrap();
                if b[0] == b'\n' {
                    break;
                }
                line.push(b[0]);
            }
            let src_hello: Value = serde_json::from_slice(&line).unwrap();
            assert_eq!(src_hello["type"], "source_hello");
            assert_eq!(src_hello["requestId"], req_clone);
            let source_nonce = src_hello["nonce"].as_str().unwrap();
            assert_eq!(source_nonce.len(), 24);
            let expected_src_proof = create_machine_direct_proof(
                &cap_clone,
                "source",
                &req_clone,
                target_nonce,
                Some(source_nonce),
                resume_offset,
            )
            .unwrap();
            assert_eq!(src_hello["proof"], expected_src_proof);

            let key =
                derive_machine_direct_key(&cap_clone, target_nonce, source_nonce, &req_clone)
                    .unwrap();

            // Frame 0: START
            let f0 = read_encrypted_frame(&mut sock, &key, &req_clone, 0).await;
            assert_eq!(f0[0], MACHINE_DIRECT_FRAME_START);
            let start_json: Value = serde_json::from_slice(&f0[1..]).unwrap();
            let obj = start_json.as_object().unwrap();
            assert!(obj.get("type").is_none());
            assert!(obj.get("requestId").is_none());
            assert!(obj.get("offset").is_none());
            assert_eq!(obj.get("size").and_then(|v| v.as_u64()), Some(payload.len() as u64));
            assert_eq!(obj.get("originalName").and_then(|v| v.as_str()), Some("payload.bin"));
            assert!(obj.get("sourceIdentity").is_some());
            if resume_offset > 0 {
                assert_eq!(
                    obj.get("resumeOffset").and_then(|v| v.as_u64()),
                    Some(resume_offset)
                );
            } else {
                assert!(!obj.contains_key("resumeOffset"));
            }

            // Frame 1+: DATA until FINISH
            let mut counter = 1u64;
            let mut received = Vec::new();
            loop {
                let frame = read_encrypted_frame(&mut sock, &key, &req_clone, counter).await;
                counter += 1;
                match frame[0] {
                    MACHINE_DIRECT_FRAME_DATA => received.extend_from_slice(&frame[1..]),
                    MACHINE_DIRECT_FRAME_FINISH => {
                        assert_eq!(frame.len(), 9);
                        let declared = u64::from_be_bytes(frame[1..9].try_into().unwrap());
                        assert_eq!(declared, payload.len() as u64);
                        break;
                    }
                    other => panic!("unexpected frame tag {other}"),
                }
            }
            received
        });

        handle_machine_direct_fetch(
            &state,
            &json!({
                "type": "file.machine_direct.fetch_request",
                "requestId": req_id,
                "capability": cap,
                "candidates": [{ "host": "127.0.0.1", "port": port }],
                "sourcePath": src_path.to_string_lossy(),
                "expiresAt": now_epoch_ms() + 60_000,
            }),
            &tx,
            &mut auth_rx,
        )
        .await;

        let received = target_task.await.unwrap();
        assert_eq!(received.as_slice(), &payload[resume_offset as usize..]);
        let resp = rx.try_recv().unwrap();
        assert_eq!(resp["type"], "file.machine_direct.fetch_done");
        assert_eq!(resp["requestId"], req_id);
        assert_eq!(resp["size"], payload.len() as u64);
    }

    // 2. Error paths must map strictly to MACHINE_DIRECT_FILE_TRANSFER_ERROR
    let err_cases = [
        (
            "req_fetch_expired",
            src_path.to_string_lossy().to_string(),
            now_epoch_ms().saturating_sub(1_000),
            vec![json!({ "host": "127.0.0.1", "port": 1 })],
            "expired",
        ),
        (
            "req_fetch_missing",
            dir.join("missing.bin").to_string_lossy().to_string(),
            now_epoch_ms() + 60_000,
            vec![json!({ "host": "127.0.0.1", "port": 1 })],
            "source_invalid",
        ),
        (
            "req_fetch_connect_fail",
            src_path.to_string_lossy().to_string(),
            now_epoch_ms() + 60_000,
            vec![json!({ "host": "127.0.0.1", "port": 1 })],
            "connect_failed",
        ),
    ];
    for (req_id, path, exp, cands, expected_err) in err_cases {
        handle_machine_direct_fetch(
            &state,
            &json!({
                "type": "file.machine_direct.fetch_request",
                "requestId": req_id,
                "capability": cap,
                "candidates": cands,
                "sourcePath": path,
                "expiresAt": exp,
            }),
            &tx,
            &mut auth_rx,
        )
        .await;
        let resp = rx.try_recv().unwrap();
        assert_eq!(resp["type"], "file.machine_direct.fetch_error");
        assert_eq!(resp["requestId"], req_id);
        let err_str = resp["error"].as_str().unwrap();
        assert!(
            VALID_DIRECT_ERRORS.contains(&err_str),
            "unexpected error code {err_str}"
        );
        assert_eq!(err_str, expected_err);
    }

    // 3. Out-of-range resumeOffset > size must fail with size_mismatch
    {
        let req_id = "req_fetch_bad_resume";
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let cap_clone = cap.clone();
        let target_task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let target_nonce = "targetNonce01234567890ab";
            let bad_offset = (payload.len() as u64) + 1;
            let proof = create_machine_direct_proof(
                &cap_clone,
                "target",
                req_id,
                target_nonce,
                None,
                bad_offset,
            )
            .unwrap();
            let hello = json!({
                "type": "target_hello",
                "requestId": req_id,
                "nonce": target_nonce,
                "proof": proof,
                "resumeOffset": bad_offset,
            });
            sock.write_all(format!("{hello}\n").as_bytes()).await.unwrap();
        });
        handle_machine_direct_fetch(
            &state,
            &json!({
                "type": "file.machine_direct.fetch_request",
                "requestId": req_id,
                "capability": cap,
                "candidates": [{ "host": "127.0.0.1", "port": port }],
                "sourcePath": src_path.to_string_lossy(),
                "expiresAt": now_epoch_ms() + 60_000,
            }),
            &tx,
            &mut auth_rx,
        )
        .await;
        target_task.await.unwrap();
        let resp = rx.try_recv().unwrap();
        assert_eq!(resp["type"], "file.machine_direct.fetch_error");
        assert_eq!(resp["error"], "size_mismatch");
    }

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn handle_machine_direct_fetch_rejects_same_length_source_mutation_before_start_and_finish() {
    use tokio::net::TcpListener;

    let dir = std::env::temp_dir().join(format!("imcodes_fetch_mut_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let src_path = dir.join("mutable.bin");
    let state = FileTransferState::new(
        "srv_mut".into(),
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
    let (_auth_tx, mut auth_rx) = watch::channel(true);
    let cap = B64URL.encode([11u8; 32]);

    // 1. Same-length overwrite during accept/before START must fail with source_invalid and never emit START/FINISH
    {
        fs::write(&src_path, b"AAAAAA").unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let src_clone = src_path.clone();
        let cap_clone = cap.clone();
        let req_id = "req_mut_pre_start";
        let target_task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            tokio::time::sleep(Duration::from_millis(15)).await;
            fs::write(&src_clone, b"BBBBBB").unwrap();
            let target_nonce = "targetNonce01234567890ab";
            let proof = create_machine_direct_proof(
                &cap_clone,
                "target",
                req_id,
                target_nonce,
                None,
                3,
            )
            .unwrap();
            let hello = json!({
                "type": "target_hello",
                "requestId": req_id,
                "nonce": target_nonce,
                "proof": proof,
                "resumeOffset": 3,
            });
            sock.write_all(format!("{hello}\n").as_bytes()).await.unwrap();
            let mut line = Vec::new();
            let mut b = [0u8; 1];
            while sock.read_exact(&mut b).await.is_ok() {
                line.push(b[0]);
                if b[0] == b'\n' {
                    break;
                }
            }
            let mut extra = [0u8; 4];
            assert!(
                sock.read_exact(&mut extra).await.is_err(),
                "must not send encrypted START frame when handle identity changed"
            );
        });
        handle_machine_direct_fetch(
            &state,
            &json!({
                "type": "file.machine_direct.fetch_request",
                "requestId": req_id,
                "capability": cap,
                "candidates": [{ "host": "127.0.0.1", "port": port }],
                "sourcePath": src_path.to_string_lossy(),
                "expiresAt": now_epoch_ms() + 60_000,
            }),
            &tx,
            &mut auth_rx,
        )
        .await;
        target_task.await.unwrap();
        let resp = rx.try_recv().unwrap();
        assert_eq!(resp["type"], "file.machine_direct.fetch_error");
        assert_eq!(resp["error"], "source_invalid");
        assert!(state.active_direct.lock().await.is_empty());
    }

    // 2. Same-length overwrite mid-stream between START and FINISH must fail with source_invalid and withhold FINISH
    {
        const MID_STREAM_LEN: usize = 4 * 1024 * 1024;
        let initial_bytes = vec![b'A'; MID_STREAM_LEN];
        fs::write(&src_path, &initial_bytes).unwrap();
        let listener_sock = tokio::net::TcpSocket::new_v4().unwrap();
        let _ = listener_sock.set_recv_buffer_size(4096);
        listener_sock.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let listener = listener_sock.listen(8).unwrap();
        let port = listener.local_addr().unwrap().port();
        let src_clone = src_path.clone();
        let cap_clone = cap.clone();
        let req_id = "req_mut_mid_stream";
        let target_task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let target_nonce = "targetNonce01234567890ab";
            let proof = create_machine_direct_proof(
                &cap_clone,
                "target",
                req_id,
                target_nonce,
                None,
                0,
            )
            .unwrap();
            let hello = json!({
                "type": "target_hello",
                "requestId": req_id,
                "nonce": target_nonce,
                "proof": proof,
            });
            sock.write_all(format!("{hello}\n").as_bytes()).await.unwrap();
            let mut line = Vec::new();
            let mut b = [0u8; 1];
            loop {
                sock.read_exact(&mut b).await.unwrap();
                if b[0] == b'\n' {
                    break;
                }
                line.push(b[0]);
            }
            let src_hello: Value = serde_json::from_slice(&line).unwrap();
            let source_nonce = src_hello["nonce"].as_str().unwrap();
            let key =
                derive_machine_direct_key(&cap_clone, target_nonce, source_nonce, req_id)
                    .unwrap();

            // Read START only first; keep TCP backpressure active while mutating the file
            // on disk so the sender is deterministically mid-stream before reaching FINISH.
            let mut len_buf = [0u8; 4];
            sock.read_exact(&mut len_buf).await.unwrap();
            let start_len = u32::from_be_bytes(len_buf) as usize;
            let mut start_cipher = vec![0u8; start_len];
            sock.read_exact(&mut start_cipher).await.unwrap();
            let start_plain =
                decrypt_machine_direct_frame(&key, req_id, 0, &start_cipher).unwrap();
            assert_eq!(start_plain[0], MACHINE_DIRECT_FRAME_START);

            tokio::time::sleep(Duration::from_millis(20)).await;
            fs::write(&src_clone, vec![b'B'; MID_STREAM_LEN]).unwrap();

            let mut counter = 1u64;
            let mut saw_finish = false;
            loop {
                let mut len_buf = [0u8; 4];
                if sock.read_exact(&mut len_buf).await.is_err() {
                    break;
                }
                let frame_len = u32::from_be_bytes(len_buf) as usize;
                let mut cipher = vec![0u8; frame_len];
                if sock.read_exact(&mut cipher).await.is_err() {
                    break;
                }
                let plain = decrypt_machine_direct_frame(&key, req_id, counter, &cipher).unwrap();
                counter += 1;
                if plain[0] == MACHINE_DIRECT_FRAME_FINISH {
                    saw_finish = true;
                    break;
                }
            }
            assert!(!saw_finish, "FINISH frame must not be sent after mid-stream mutation");
        });
        handle_machine_direct_fetch(
            &state,
            &json!({
                "type": "file.machine_direct.fetch_request",
                "requestId": req_id,
                "capability": cap,
                "candidates": [{ "host": "127.0.0.1", "port": port }],
                "sourcePath": src_path.to_string_lossy(),
                "expiresAt": now_epoch_ms() + 60_000,
            }),
            &tx,
            &mut auth_rx,
        )
        .await;
        target_task.await.unwrap();
        let resp = rx.try_recv().unwrap();
        assert_eq!(resp["type"], "file.machine_direct.fetch_error");
        assert_eq!(resp["error"], "source_invalid");
        assert!(state.active_direct.lock().await.is_empty());
    }

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn machine_direct_handshake_and_stall_timeouts_release_slots_and_allow_recovery() {
    use tokio::net::TcpListener;

    let dir = std::env::temp_dir().join(format!("imcodes_direct_timeout_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let src_path = dir.join("small.bin");
    fs::write(&src_path, b"healthy-payload").unwrap();

    let state = FileTransferState::new(
        "srv_timeout".into(),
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
    let (_auth_tx, mut auth_rx) = watch::channel(true);
    let cap = B64URL.encode([13u8; 32]);

    // 1. Accepted socket that never sends target_hello must timeout across all 4 slots & free them
    let silent_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let silent_port = silent_listener.local_addr().unwrap().port();
    let silent_accept = tokio::spawn(async move {
        let mut held = Vec::new();
        for _ in 0..MACHINE_DIRECT_MAX_CONCURRENT {
            if let Ok((sock, _)) = silent_listener.accept().await {
                held.push(sock);
            }
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        drop(held);
    });
    for i in 0..MACHINE_DIRECT_MAX_CONCURRENT {
        let req_id = format!("req_silent_{i}");
        handle_machine_direct_fetch_with_timeouts(
            &state,
            &json!({
                "type": "file.machine_direct.fetch_request",
                "requestId": req_id,
                "capability": cap,
                "candidates": [{ "host": "127.0.0.1", "port": silent_port }],
                "sourcePath": src_path.to_string_lossy(),
                "expiresAt": now_epoch_ms() + 60_000,
            }),
            &tx,
            &mut auth_rx,
            Duration::from_millis(200),
            Duration::from_millis(80),
            Duration::from_millis(80),
        )
        .await;
        let resp = rx.try_recv().unwrap();
        assert_eq!(resp["type"], "file.machine_direct.fetch_error");
        assert_eq!(resp["error"], "timeout");
    }
    assert!(state.active_direct.lock().await.is_empty());
    silent_accept.await.unwrap();

    // 2. Slowloris 1-byte trickle must NOT reset the handshake deadline
    {
        let trickle_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let trickle_port = trickle_listener.local_addr().unwrap().port();
        let trickle_task = tokio::spawn(async move {
            let (mut sock, _) = trickle_listener.accept().await.unwrap();
            for &b in b"{\"type\":\"target_hello\",\"nonce\":" {
                if sock.write_all(&[b]).await.is_err() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        });
        let started = std::time::Instant::now();
        handle_machine_direct_fetch_with_timeouts(
            &state,
            &json!({
                "type": "file.machine_direct.fetch_request",
                "requestId": "req_trickle",
                "capability": cap,
                "candidates": [{ "host": "127.0.0.1", "port": trickle_port }],
                "sourcePath": src_path.to_string_lossy(),
                "expiresAt": now_epoch_ms() + 60_000,
            }),
            &tx,
            &mut auth_rx,
            Duration::from_millis(200),
            Duration::from_millis(80),
            Duration::from_millis(80),
        )
        .await;
        assert!(started.elapsed() < Duration::from_millis(450));
        let resp = rx.try_recv().unwrap();
        assert_eq!(resp["type"], "file.machine_direct.fetch_error");
        assert_eq!(resp["error"], "timeout");
        assert!(state.active_direct.lock().await.is_empty());
        let _ = trickle_task.await;
    }

    // 3. Receive side (execute_machine_direct_receive_with_timeouts) also enforces handshake deadline
    {
        let stalled_recv_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let recv_port = stalled_recv_listener.local_addr().unwrap().port();
        let recv_peer = tokio::spawn(async move {
            let (mut sock, _) = stalled_recv_listener.accept().await.unwrap();
            let mut buf = [0u8; 512];
            let _ = sock.read(&mut buf).await;
            tokio::time::sleep(Duration::from_millis(200)).await;
        });
        let err = execute_machine_direct_receive_with_timeouts(
            &state,
            &json!({
                "type": "file.machine_direct.request",
                "requestId": "req_recv_timeout",
                "capability": cap,
                "candidates": [{ "host": "127.0.0.1", "port": recv_port }],
                "sanitizedName": "stalled.bin",
                "expiresAt": now_epoch_ms() + 60_000,
            }),
            "req_recv_timeout",
            &mut auth_rx,
            Duration::from_millis(200),
            Duration::from_millis(80),
            Duration::from_millis(80),
        )
        .await
        .unwrap_err();
        assert_eq!(err, "timeout");
        recv_peer.await.unwrap();
    }

    // 4. Write stall during large transfer must timeout and free active_direct
    {
        let big_path = dir.join("big.bin");
        fs::write(&big_path, vec![b'Z'; 8 * 1024 * 1024]).unwrap();
        let stall_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let stall_port = stall_listener.local_addr().unwrap().port();
        let cap_clone = cap.clone();
        let stall_peer = tokio::spawn(async move {
            let (mut sock, _) = stall_listener.accept().await.unwrap();
            let target_nonce = "targetNonce01234567890ab";
            let proof = create_machine_direct_proof(
                &cap_clone,
                "target",
                "req_write_stall",
                target_nonce,
                None,
                0,
            )
            .unwrap();
            let hello = json!({
                "type": "target_hello",
                "requestId": "req_write_stall",
                "nonce": target_nonce,
                "proof": proof,
            });
            sock.write_all(format!("{hello}\n").as_bytes()).await.unwrap();
            let mut b = [0u8; 1];
            while sock.read_exact(&mut b).await.is_ok() {
                if b[0] == b'\n' {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
        });
        handle_machine_direct_fetch_with_timeouts(
            &state,
            &json!({
                "type": "file.machine_direct.fetch_request",
                "requestId": "req_write_stall",
                "capability": cap,
                "candidates": [{ "host": "127.0.0.1", "port": stall_port }],
                "sourcePath": big_path.to_string_lossy(),
                "expiresAt": now_epoch_ms() + 60_000,
            }),
            &tx,
            &mut auth_rx,
            Duration::from_millis(200),
            Duration::from_millis(200),
            Duration::from_millis(80),
        )
        .await;
        let resp = rx.try_recv().unwrap();
        assert_eq!(resp["type"], "file.machine_direct.fetch_error");
        assert_eq!(resp["error"], "timeout");
        assert!(state.active_direct.lock().await.is_empty());
        stall_peer.await.unwrap();
    }

    // 5. Subsequent normal request succeeds cleanly after slot recovery
    {
        let ok_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ok_port = ok_listener.local_addr().unwrap().port();
        let cap_clone = cap.clone();
        let ok_peer = tokio::spawn(async move {
            let (mut sock, _) = ok_listener.accept().await.unwrap();
            let target_nonce = "targetNonce01234567890ab";
            let proof = create_machine_direct_proof(
                &cap_clone,
                "target",
                "req_recover_ok",
                target_nonce,
                None,
                0,
            )
            .unwrap();
            let hello = json!({
                "type": "target_hello",
                "requestId": "req_recover_ok",
                "nonce": target_nonce,
                "proof": proof,
            });
            sock.write_all(format!("{hello}\n").as_bytes()).await.unwrap();
            let mut line = Vec::new();
            let mut b = [0u8; 1];
            loop {
                sock.read_exact(&mut b).await.unwrap();
                if b[0] == b'\n' {
                    break;
                }
                line.push(b[0]);
            }
            let src_hello: Value = serde_json::from_slice(&line).unwrap();
            let source_nonce = src_hello["nonce"].as_str().unwrap();
            let key =
                derive_machine_direct_key(&cap_clone, target_nonce, source_nonce, "req_recover_ok")
                    .unwrap();
            let mut counter = 0u64;
            loop {
                let mut len_buf = [0u8; 4];
                sock.read_exact(&mut len_buf).await.unwrap();
                let frame_len = u32::from_be_bytes(len_buf) as usize;
                let mut cipher = vec![0u8; frame_len];
                sock.read_exact(&mut cipher).await.unwrap();
                let plain =
                    decrypt_machine_direct_frame(&key, "req_recover_ok", counter, &cipher)
                        .unwrap();
                counter += 1;
                if plain[0] == MACHINE_DIRECT_FRAME_FINISH {
                    break;
                }
            }
        });
        handle_machine_direct_fetch_with_timeouts(
            &state,
            &json!({
                "type": "file.machine_direct.fetch_request",
                "requestId": "req_recover_ok",
                "capability": cap,
                "candidates": [{ "host": "127.0.0.1", "port": ok_port }],
                "sourcePath": src_path.to_string_lossy(),
                "expiresAt": now_epoch_ms() + 60_000,
            }),
            &tx,
            &mut auth_rx,
            Duration::from_millis(500),
            Duration::from_millis(500),
            Duration::from_millis(500),
        )
        .await;
        ok_peer.await.unwrap();
        let resp = rx.try_recv().unwrap();
        assert_eq!(resp["type"], "file.machine_direct.fetch_done");
        assert_eq!(resp["size"], b"healthy-payload".len() as u64);
        assert!(state.active_direct.lock().await.is_empty());
    }

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn directory_list_respects_512_cap_query_filter_and_symlink_rejection() {
    let dir = std::env::temp_dir().join(format!("imcodes_ft_test_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    for i in 0..520 {
        fs::write(dir.join(format!("item_{i:03}.txt")), b"x").unwrap();
    }
    let state = FileTransferState::new(
        "srv_1".into(),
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
    handle_directory_list(
        &state,
        &json!({
            "type": "file.directory_list",
            "requestId": "req-list",
            "path": dir.to_string_lossy(),
            "query": { "sort": { "key": "name", "direction": "asc", "dirsFirst": true } }
        }),
        &tx,
        &auth_rx,
    )
    .await;
    let reply = rx.recv().await.unwrap();
    assert_eq!(reply["type"], "file.directory_list_done");
    assert_eq!(reply["truncated"], true);
    assert_eq!(reply["total"], 520);
    assert_eq!(reply["entries"].as_array().unwrap().len(), 512);

    // Test path_handle + inline download + delete
    let test_file = dir.join("sample.txt");
    fs::write(&test_file, b"hello-file").unwrap();
    handle_path_handle(
        &state,
        &json!({
            "type": "file.path_handle",
            "requestId": "req-ph",
            "path": test_file.to_string_lossy(),
        }),
        &tx,
        &auth_rx,
    )
    .await;
    let ph = rx.recv().await.unwrap();
    assert_eq!(ph["type"], "file.path_handle_done");
    let att_id = ph["attachment"]["id"].as_str().unwrap().to_string();

    handle_download_inline(
        &state,
        &json!({
            "type": "file.download",
            "downloadId": "dl-1",
            "attachmentId": att_id,
        }),
        &tx,
        &auth_rx,
    )
    .await;
    let dl = rx.recv().await.unwrap();
    assert_eq!(dl["type"], "file.download_done");
    assert_eq!(dl["content"], B64.encode(b"hello-file"));

    // Modifying file invalidates bound sourceIdentity
    fs::write(&test_file, b"tampered-content").unwrap();
    handle_download_inline(
        &state,
        &json!({
            "type": "file.download",
            "downloadId": "dl-changed",
            "attachmentId": att_id,
        }),
        &tx,
        &auth_rx,
    )
    .await;
    let dl_err = rx.recv().await.unwrap();
    assert_eq!(dl_err["type"], "file.download_error");

    // Symlink path_handle rejected
    #[cfg(unix)]
    {
        let link_path = dir.join("sym.txt");
        std::os::unix::fs::symlink(&test_file, &link_path).unwrap();
        handle_path_handle(
            &state,
            &json!({
                "type": "file.path_handle",
                "requestId": "req-sym",
                "path": link_path.to_string_lossy(),
            }),
            &tx,
            &auth_rx,
        )
        .await;
        let sym_err = rx.recv().await.unwrap();
        assert_eq!(sym_err["type"], "file.path_handle_error");

        // TOCTOU counterexample 1: replace registered file with symlink before download -> must fail closed
        let victim = dir.join("secret-victim.txt");
        fs::write(&victim, b"TOP_SECRET_DATA").unwrap();
        let swap_file = dir.join("swapped.txt");
        fs::write(&swap_file, b"benign").unwrap();
        handle_path_handle(
            &state,
            &json!({
                "type": "file.path_handle",
                "requestId": "req-swap",
                "path": swap_file.to_string_lossy(),
            }),
            &tx,
            &auth_rx,
        )
        .await;
        let ph_swap = rx.recv().await.unwrap();
        let swap_att = ph_swap["attachment"]["id"].as_str().unwrap().to_string();
        fs::remove_file(&swap_file).unwrap();
        std::os::unix::fs::symlink(&victim, &swap_file).unwrap();
        handle_download_inline(
            &state,
            &json!({
                "type": "file.download",
                "downloadId": "dl-swap",
                "attachmentId": swap_att,
            }),
            &tx,
            &auth_rx,
        )
        .await;
        let dl_swap_err = rx.recv().await.unwrap();
        assert_eq!(dl_swap_err["type"], "file.download_error");

        // TOCTOU counterexample 2: symlinked directory refused at open(O_DIRECTORY | O_NOFOLLOW)
        let sym_dir = dir.join("sym-dir");
        let real_sub = dir.join("real-sub");
        fs::create_dir_all(&real_sub).unwrap();
        std::os::unix::fs::symlink(&real_sub, &sym_dir).unwrap();
        handle_directory_list(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "req-symdir",
                "path": sym_dir.to_string_lossy(),
            }),
            &tx,
            &auth_rx,
        )
        .await;
        let symdir_err = rx.recv().await.unwrap();
        assert_eq!(symdir_err["type"], "file.directory_list_error");

        // TOCTOU counterexample 3: uploaded attachment replaced by symlink pointing to external file -> delete fails closed, victim preserved
        let upl_id = "upl_swap_del";
        let upl_dir = state.cfg.upload_root_dir().join(upl_id);
        fs::create_dir_all(&upl_dir).unwrap();
        let sym_upload = upl_dir.join("payload.txt");
        std::os::unix::fs::symlink(&victim, &sym_upload).unwrap();
        state.attachments.lock().await.insert(
            upl_id.to_string(),
            AttachmentEntry {
                id: upl_id.to_string(),
                source: "upload".to_string(),
                server_id: state.server_id.clone(),
                daemon_path: sym_upload,
                original_name: "payload.txt".to_string(),
                mime: "text/plain".to_string(),
                size: 15,
                created_at: format_iso8601_utc(now_epoch_ms()),
                expires_at: None,
                expires_at_ms: None,
                identity: None,
            },
        );
        handle_delete_attachment(
            &state,
            &json!({
                "type": "file.delete_attachment",
                "requestId": "del-sym",
                "attachmentId": upl_id,
            }),
            &tx,
            &auth_rx,
        )
        .await;
        let del_err = rx.recv().await.unwrap();
        assert_eq!(del_err["type"], "file.delete_attachment_error");
        assert_eq!(fs::read(&victim).unwrap(), b"TOP_SECRET_DATA");

        // TOCTOU counterexample 4: staging into symlinked destination directory refused
        assert!(create_staged_file_in_authorized_dir(&sym_dir, "out.txt", None).is_err());
    }

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn revoked_session_aborts_in_flight_upload_fetch_without_commit_or_reply() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let dir = std::env::temp_dir().join(format!("imcodes_ft_rev_{}", Uuid::new_v4()));
    let target_dir = dir.join("dest");
    fs::create_dir_all(&target_dir).unwrap();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let _ = sock.read(&mut buf).await;
        let _ = sock
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial")
            .await;
        tokio::time::sleep(Duration::from_secs(5)).await;
    });

    let state = Arc::new(FileTransferState::new(
        "srv_1".into(),
        format!("http://127.0.0.1:{}", addr.port()),
        EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        },
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (auth_tx, auth_rx) = watch::channel(true);

    handle_file_message(
        state.clone(),
        json!({
            "type": "file.upload_fetch",
            "uploadId": "upl-rev-1",
            "downloadUrl": format!("http://127.0.0.1:{}/blob", addr.port()),
            "targetPath": target_dir.to_string_lossy(),
            "sanitizedName": "revoked.bin",
            "originalName": "revoked.bin",
            "size": 100
        }),
        tx,
        auth_rx,
    )
    .await;

    let first_frame = rx.recv().await.expect("expected initial progress frame while authorized");
    assert_eq!(first_frame["type"], "file.upload_progress");

    // Now revoke session while upload HTTP body is still in-flight
    let _ = auth_tx.send(false);
    tokio::time::sleep(Duration::from_millis(200)).await;

    assert!(!target_dir.join("revoked.bin").exists());
    let left_entries: Vec<_> = fs::read_dir(&target_dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .collect();
    assert!(left_entries.is_empty(), "expected no committed or .part files");
    while let Ok(frame) = rx.try_recv() {
        panic!("revoked session emitted post-revocation frame: {frame}");
    }

    server_task.abort();
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
#[tokio::test]
async fn non_posix_file_operations_fail_closed_without_side_effects() {
    let dir = std::env::temp_dir().join(format!("imcodes_ft_win_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let state = Arc::new(FileTransferState::new(
        "srv_1".into(),
        "https://im.example.com".into(),
        EdgeConfig {
            credential_path: default_credential_path(&dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        },
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    handle_directory_list(
        &state,
        &json!({ "type": "file.directory_list", "requestId": "r-dir", "path": dir.to_string_lossy() }),
        &tx,
        &auth_rx,
    )
    .await;
    let dir_err = rx.recv().await.unwrap();
    assert_eq!(dir_err["type"], "file.directory_list_error");
    assert_eq!(dir_err["error"], "unsupported_platform");

    handle_path_handle(
        &state,
        &json!({ "type": "file.path_handle", "requestId": "r-ph", "path": dir.to_string_lossy() }),
        &tx,
        &auth_rx,
    )
    .await;
    let ph_err = rx.recv().await.unwrap();
    assert_eq!(ph_err["type"], "file.path_handle_error");
    assert_eq!(ph_err["error"], "unsupported_platform");

    handle_upload_fetch(
        &state,
        &json!({
            "type": "file.upload_fetch",
            "uploadId": "r-up",
            "downloadUrl": "https://im.example.com/blob",
            "filename": "deny.bin",
            "size": 10
        }),
        &tx,
        &mut auth_rx.clone(),
    )
    .await;
    let up_err = rx.recv().await.unwrap();
    assert_eq!(up_err["type"], "file.upload_error");
    assert_eq!(up_err["message"], "unsupported_platform");
    assert_eq!(up_err["code"], "unsupported_platform");
    assert!(!state.cfg.upload_root_dir().exists());

    handle_file_message(
        state.clone(),
        json!({
            "type": "file.download",
            "downloadId": "r-dl",
            "attachmentId": "att-1"
        }),
        tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let dl_err = rx.recv().await.unwrap();
    assert_eq!(dl_err["type"], "file.download_error");
    assert_eq!(dl_err["message"], "unsupported_platform");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn prune_attachment_cache_evicts_expired_before_oldest_and_caps_size() {
    let mut map = HashMap::new();
    let make_entry = |id: &str, created_ms: u64, expires_at_ms: Option<u64>| AttachmentEntry {
        id: id.to_string(),
        source: "upload".to_string(),
        server_id: "srv-1".to_string(),
        daemon_path: PathBuf::from(format!("/tmp/{id}")),
        original_name: format!("{id}.bin"),
        mime: "application/octet-stream".to_string(),
        size: 1,
        created_at: format_iso8601_utc(created_ms),
        expires_at: expires_at_ms.map(format_iso8601_utc),
        expires_at_ms,
        identity: None,
    };

    // 2 expired entries (newer createdAt) + 3 live entries (older createdAt) -> expired must go first
    map.insert("exp-1".into(), make_entry("exp-1", 5_000, Some(10_000)));
    map.insert("exp-2".into(), make_entry("exp-2", 6_000, Some(9_000)));
    map.insert("live-old".into(), make_entry("live-old", 1_000, Some(50_000)));
    map.insert("live-mid".into(), make_entry("live-mid", 2_000, None));
    map.insert("live-new".into(), make_entry("live-new", 3_000, Some(60_000)));

    // Cap at 3 leaves 2 so inserting 1 yields 3; live-old is evicted after exp-1 & exp-2
    prune_attachment_cache(&mut map, 10_000, 3);
    assert_eq!(map.len(), 2);
    assert!(!map.contains_key("exp-1"));
    assert!(!map.contains_key("exp-2"));
    assert!(!map.contains_key("live-old"));
    assert!(map.contains_key("live-mid"));
    assert!(map.contains_key("live-new"));

    prune_attachment_cache(&mut map, 10_000, 0);
    assert!(map.is_empty());
}

#[tokio::test]
async fn handle_path_handle_bounds_attachment_cache_to_max_cached_attachments() {
    let dir = std::env::temp_dir().join(format!("imcodes_att_cap_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let file = dir.join("sample.txt");
    fs::write(&file, b"hello").unwrap();

    let state = FileTransferState::new(
        "srv-1".into(),
        "https://im.example.com".into(),
        EdgeConfig {
            credential_path: dir.join("cred.json"),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        },
    );
    {
        let mut guard = state.attachments.lock().await;
        for i in 0..MAX_CACHED_ATTACHMENTS {
            let id = format!("seed_{i}");
            guard.insert(
                id.clone(),
                AttachmentEntry {
                    id,
                    source: "local".into(),
                    server_id: "srv-1".into(),
                    daemon_path: file.clone(),
                    original_name: "sample.txt".into(),
                    mime: "text/plain".into(),
                    size: 5,
                    created_at: format_iso8601_utc(1_000 + i as u64),
                    expires_at: None,
                    expires_at_ms: None,
                    identity: None,
                },
            );
        }
    }

    let (tx, mut rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    handle_path_handle(
        &state,
        &json!({ "type": "file.path_handle", "requestId": "r-cap", "path": file.to_string_lossy() }),
        &tx,
        &auth_rx,
    )
    .await;
    let done = rx.recv().await.unwrap();
    if !cfg!(any(target_os = "windows", target_os = "macos", target_os = "linux")) {
        assert_eq!(done["type"], "file.path_handle_error");
        assert_eq!(done["error"], "unsupported_platform");
    } else {
        assert_eq!(done["type"], "file.path_handle_done");
        let guard = state.attachments.lock().await;
        assert_eq!(guard.len(), MAX_CACHED_ATTACHMENTS);
        assert!(!guard.contains_key("seed_0"));
    }
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn lookup_client_upload_invalidates_evicted_attachment_and_preserves_full_capacity_hits() {
    let dir = std::env::temp_dir().join(format!("imcodes_att_xref_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let state = FileTransferState::new(
        "srv-1".into(),
        "https://im.example.com".into(),
        EdgeConfig {
            credential_path: dir.join("cred.json"),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        },
    );

    let make_entry = |id: &str, created_ms: u64, expires_at_ms: Option<u64>| AttachmentEntry {
        id: id.to_string(),
        source: "upload".to_string(),
        server_id: "srv-1".to_string(),
        daemon_path: dir.join(format!("{id}.bin")),
        original_name: format!("{id}.bin"),
        mime: "application/octet-stream".to_string(),
        size: 4,
        created_at: format_iso8601_utc(created_ms),
        expires_at: expires_at_ms.map(format_iso8601_utc),
        expires_at_ms,
        identity: None,
    };

    // 1. At exact MAX_CACHED_ATTACHMENTS live entries in both indexes, a lookup hit must NOT evict anything.
    for i in 0..MAX_CACHED_ATTACHMENTS {
        let aid = format!("att_{i}");
        let cid = format!("cli_{i}");
        state
            .insert_uploaded_attachment(
                aid.clone(),
                Some(&cid),
                make_entry(&aid, 10_000 + i as u64, Some(999_999)),
                10_000 + i as u64,
            )
            .await;
    }
    assert_eq!(state.attachments.lock().await.len(), MAX_CACHED_ATTACHMENTS);
    assert_eq!(state.client_uploads.lock().await.len(), MAX_CACHED_ATTACHMENTS);
    let hit = state.lookup_client_upload("cli_0", 20_000).await;
    assert_eq!(hit.as_ref().map(|e| e.id.as_str()), Some("att_0"));
    assert_eq!(state.attachments.lock().await.len(), MAX_CACHED_ATTACHMENTS);
    assert_eq!(state.client_uploads.lock().await.len(), MAX_CACHED_ATTACHMENTS);

    // 2. Inserting a new direct/path attachment evicts att_0 (oldest) from canonical attachments.
    // Subsequent lookup / handle_upload_fetch for cli_0 must invalidate stale cli_0 instead of
    // returning a broken file.upload_done whose att_0 fails download resolution.
    state
        .insert_attachment(
            "direct_new".into(),
            make_entry("direct_new", 50_000, Some(999_999)),
            50_000,
        )
        .await;
    assert_eq!(state.attachments.lock().await.len(), MAX_CACHED_ATTACHMENTS);
    assert!(!state.attachments.lock().await.contains_key("att_0"));
    assert!(state.lookup_client_upload("cli_0", 50_000).await.is_none());
    assert!(!state.client_uploads.lock().await.contains_key("cli_0"));

    // Re-verify through handle_upload_fetch when cli_1 is orphaned in client_uploads:
    state.attachments.lock().await.remove("att_1");
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (_auth_tx, mut auth_rx) = watch::channel(true);
    handle_upload_fetch(
        &state,
        &json!({
            "type": "file.upload_fetch",
            "uploadId": "up_retry_evicted",
            "clientUploadId": "cli_1",
            "filename": "att_1.bin",
            "size": 4
        }),
        &tx,
        &mut auth_rx,
    )
    .await;
    let reply = rx.recv().await.unwrap();
    assert_eq!(reply["type"], "file.upload_error");
    if cfg!(any(target_os = "windows", target_os = "macos", target_os = "linux")) {
        assert_eq!(reply["message"], "missing_download_url");
        assert!(!state.client_uploads.lock().await.contains_key("cli_1"));
    } else {
        assert_eq!(reply["message"], "unsupported_platform");
        assert!(state.lookup_client_upload("cli_1", 50_000).await.is_none());
        assert!(!state.client_uploads.lock().await.contains_key("cli_1"));
    }
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn execute_machine_direct_receive_enforces_max_cached_attachments() {
    use tokio::io::AsyncWriteExt;
    let dir = std::env::temp_dir().join(format!("imcodes_dir_cap_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let state = FileTransferState::new(
        "srv-1".into(),
        "https://im.example.com".into(),
        EdgeConfig {
            credential_path: dir.join("cred.json"),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        },
    );

    for i in 0..MAX_CACHED_ATTACHMENTS {
        let id = format!("old_{i}");
        state
            .insert_attachment(
                id.clone(),
                AttachmentEntry {
                    id,
                    source: "local".into(),
                    server_id: "srv-1".into(),
                    daemon_path: dir.join("stub.bin"),
                    original_name: "stub.bin".into(),
                    mime: "application/octet-stream".into(),
                    size: 1,
                    created_at: format_iso8601_utc(1_000 + i as u64),
                    expires_at: None,
                    expires_at_ms: None,
                    identity: None,
                },
                1_000 + i as u64,
            )
            .await;
    }

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let cap = B64URL.encode([0x42u8; 32]);
    let req_id = "req_direct_cap";
    let src_nonce = "src_nonce_456";
    let cap_clone = cap.clone();
    let peer_task = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut hello_line = Vec::new();
        let mut b = [0u8; 1];
        loop {
            sock.read_exact(&mut b).await.unwrap();
            if b[0] == b'\n' {
                break;
            }
            hello_line.push(b[0]);
        }
        let tgt_hello: Value = serde_json::from_slice(&hello_line).unwrap();
        let tgt_nonce = tgt_hello["nonce"].as_str().unwrap();
        let src_proof = create_machine_direct_proof(
            &cap_clone,
            "source",
            req_id,
            tgt_nonce,
            Some(src_nonce),
            0,
        )
        .unwrap();
        let src_hello = format!(
            "{{\"nonce\":\"{src_nonce}\",\"proof\":\"{src_proof}\"}}\n"
        );
        sock.write_all(src_hello.as_bytes()).await.unwrap();

        let key = derive_machine_direct_key(&cap_clone, tgt_nonce, src_nonce, req_id).unwrap();
        let mut f0 = vec![MACHINE_DIRECT_FRAME_DATA];
        f0.extend_from_slice(b"direct-payload");
        let c0 = encrypt_machine_direct_frame(&key, req_id, 0, &f0).unwrap();
        sock.write_all(&c0).await.unwrap();

        let c1 = encrypt_machine_direct_frame(&key, req_id, 1, &[MACHINE_DIRECT_FRAME_FINISH]).unwrap();
        sock.write_all(&c1).await.unwrap();
        sock.flush().await.unwrap();
    });

    let msg = json!({
        "type": "file.machine_direct.fetch",
        "requestId": req_id,
        "capability": cap,
        "candidates": [{ "host": "127.0.0.1", "port": addr.port() }],
        "sanitizedName": "direct.txt",
    });
    let (_auth_tx, mut auth_rx) = watch::channel(true);
    let att_ref = execute_machine_direct_receive(&state, &msg, req_id, &mut auth_rx)
        .await
        .expect("direct receive succeeds");
    peer_task.await.unwrap();

    let attachments = state.attachments.lock().await;
    assert_eq!(attachments.len(), MAX_CACHED_ATTACHMENTS);
    assert!(attachments.contains_key(att_ref["id"].as_str().unwrap()));
    assert!(!attachments.contains_key("old_0"));
    drop(attachments);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn resolve_sentinel_path_skips_home_lookup_for_non_sentinels() {
    assert_eq!(
        resolve_sentinel_path_with("/tmp", || panic!("home_dir must not be called")),
        Ok(None)
    );
    assert_eq!(
        resolve_sentinel_path_with("/var/log/syslog", || panic!("home_dir must not be called")),
        Ok(None)
    );
    assert_eq!(
        resolve_sentinel_path_with(":drives:", || panic!("home_dir must not be called")),
        Ok(None)
    );
    assert_eq!(resolve_sentinel_path_with(":home:", || None), Err("not_found"));
    assert_eq!(
        resolve_sentinel_path_with(":desktop:", || Some(PathBuf::from("/srv/home"))),
        Ok(Some(PathBuf::from("/srv/home/Desktop")))
    );
    assert_eq!(
        resolve_sentinel_path_with(":downloads:", || Some(PathBuf::from("/srv/home"))),
        Ok(Some(PathBuf::from("/srv/home/Downloads")))
    );
    assert_eq!(
        resolve_sentinel_path_with(":documents:", || Some(PathBuf::from("/srv/home"))),
        Ok(Some(PathBuf::from("/srv/home/Documents")))
    );
}

#[cfg(unix)]
#[test]
fn home_dir_ignores_empty_env_and_resolves_passwd_uid_with_erange_resize() {
    use std::ffi::OsString;

    let uid = unsafe { libc::geteuid() };
    let pw_home = passwd_home_dir_for_uid(uid).expect("effective uid has passwd entry");
    assert!(!pw_home.as_os_str().is_empty());
    assert!(pw_home.is_absolute());

    // Force tiny initial buffer (1 byte) to exercise real ERANGE buffer doubling.
    let pw_home_erange = passwd_home_dir_for_uid_with_initial(uid, 1)
        .expect("ERANGE resize recovers passwd home");
    assert_eq!(pw_home_erange, pw_home);

    // Unset and empty HOME both fall back instead of returning PathBuf::from("").
    assert_eq!(
        home_dir_from_env_and_fallback(None, || Some(pw_home.clone())),
        Some(pw_home.clone())
    );
    assert_eq!(
        home_dir_from_env_and_fallback(Some(OsString::from("")), || Some(pw_home.clone())),
        Some(pw_home.clone())
    );
    assert_eq!(
        home_dir_from_env_and_fallback(
            Some(OsString::from("/custom/env-home")),
            || panic!("fallback must not run when HOME is non-empty"),
        ),
        Some(PathBuf::from("/custom/env-home"))
    );
}

#[cfg(unix)]
#[tokio::test]
async fn directory_list_with_injected_home_resolves_sentinel_explicit_and_denies_sensitive_dirs() {
    use std::ffi::OsString;

    let root = std::env::temp_dir().join(format!("imcodes_inj_home_{}", Uuid::new_v4()));
    let explicit_dir = root.join("explicit");
    let fake_home = root.join("home_dir");
    fs::create_dir_all(&explicit_dir).unwrap();
    fs::create_dir_all(fake_home.join("Desktop")).unwrap();
    fs::create_dir_all(fake_home.join(".ssh")).unwrap();
    fs::create_dir_all(fake_home.join(".gnupg")).unwrap();
    fs::create_dir_all(fake_home.join(".pki").join("nssdb")).unwrap();
    fs::write(explicit_dir.join("probe.txt"), b"ok").unwrap();
    fs::write(fake_home.join("home_marker.txt"), b"home").unwrap();
    fs::write(fake_home.join("Desktop").join("desk.txt"), b"desk").unwrap();
    fs::write(fake_home.join(".ssh").join("id_ed25519"), b"secret").unwrap();

    let state = FileTransferState::new(
        "srv-1".into(),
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

    for env_case in [None, Some(OsString::from(""))] {
        let fake_home_clone = fake_home.clone();
        let resolver = move || -> Option<PathBuf> {
            home_dir_from_env_and_fallback(env_case.clone(), || Some(fake_home_clone.clone()))
        };

        handle_directory_list_with_home(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "req-explicit",
                "path": explicit_dir.to_string_lossy(),
            }),
            &tx,
            &auth_rx,
            &resolver,
        )
        .await;
        let explicit_reply = rx.recv().await.unwrap();
        assert_eq!(explicit_reply["type"], "file.directory_list_done");
        let explicit_names: Vec<&str> = explicit_reply["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|e| e["name"].as_str())
            .collect();
        assert!(explicit_names.contains(&"probe.txt"));

        handle_directory_list_with_home(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "req-home",
                "path": ":home:",
            }),
            &tx,
            &auth_rx,
            &resolver,
        )
        .await;
        let home_reply = rx.recv().await.unwrap();
        assert_eq!(home_reply["type"], "file.directory_list_done");
        let home_names: Vec<&str> = home_reply["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|e| e["name"].as_str())
            .collect();
        assert!(home_names.contains(&"home_marker.txt"));

        handle_directory_list_with_home(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "req-desktop",
                "path": ":desktop:",
            }),
            &tx,
            &auth_rx,
            &resolver,
        )
        .await;
        let desk_reply = rx.recv().await.unwrap();
        assert_eq!(desk_reply["type"], "file.directory_list_done");
        let desk_names: Vec<&str> = desk_reply["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|e| e["name"].as_str())
            .collect();
        assert!(desk_names.contains(&"desk.txt"));

        handle_directory_list_with_home(
            &state,
            &json!({
                "type": "file.directory_list",
                "requestId": "req-ssh-denied",
                "path": fake_home.join(".ssh").to_string_lossy(),
            }),
            &tx,
            &auth_rx,
            &resolver,
        )
        .await;
        let ssh_reply = rx.recv().await.unwrap();
        assert_eq!(ssh_reply["type"], "file.directory_list_error");
        assert_eq!(ssh_reply["error"], "forbidden_path");

        let resolved = resolver().unwrap();
        assert!(!is_canonical_path_allowed_with_home(
            &resolved.join(".ssh").join("id_ed25519"),
            Some(&resolved)
        ));
        assert!(!is_canonical_path_allowed_with_home(
            &resolved.join(".gnupg"),
            Some(&resolved)
        ));
        assert!(!is_canonical_path_allowed_with_home(
            &resolved.join(".pki").join("nssdb"),
            Some(&resolved)
        ));
    }

    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn isolated_child_process_handles_unset_and_empty_home() {
    let exe = std::env::current_exe().expect("current test executable");
    let dir = std::env::temp_dir().join(format!("imcodes_child_no_home_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("probe.txt"), b"ok").unwrap();

    for mode in ["unset", "empty"] {
        let mut cmd = std::process::Command::new(&exe);
        cmd.arg("--exact")
            .arg("file_transfer::tests::isolated_child_home_env_entry")
            .arg("--nocapture")
            .env("IMCODES_EDGE_TEST_CHILD", mode)
            .env("IMCODES_EDGE_TEST_DIR", &dir);
        if mode == "unset" {
            cmd.env_remove("HOME");
        } else {
            cmd.env("HOME", "");
        }
        let output = cmd.output().expect("spawn isolated child test");
        assert!(
            output.status.success(),
            "child mode={mode} failed: stdout={} stderr={}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            stdout.contains("isolated_child_home_env_entry ... ok"),
            "expected child test to execute and pass for mode={mode}, got stdout={stdout}"
        );
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn build_transfer_http_client_with_returns_err_on_invalid_builder() {
    let err = build_transfer_http_client_with(reqwest::Client::builder().user_agent("invalid\nua"))
        .expect_err("invalid user-agent header must return reqwest build error without panicking");
    assert!(!err.to_string().is_empty());
}
