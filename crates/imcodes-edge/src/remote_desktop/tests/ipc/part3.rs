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
async fn macos_unlock_secret_store_enforces_modes_symlinks_bounds_and_ipc_reveal() {
    use std::os::unix::fs::PermissionsExt;

    let _base_guard = ShortUdsTestDir::new(16);
    let base = _base_guard.path().to_path_buf();
    let unlock_dir = base.join(MACOS_UNLOCK_SECRET_DIR);

    // Missing -> unconfigured
    assert_eq!(read_macos_unlock_secret(&unlock_dir, true), (false, String::new()));

    // Invalid secrets refused on store
    assert!(!store_macos_unlock_secret(&unlock_dir, ""));
    assert!(!store_macos_unlock_secret(&unlock_dir, "bad\0pass"));
    let oversize = "a".repeat(MACOS_UNLOCK_SECRET_MAX_BYTES + 1);
    assert!(!store_macos_unlock_secret(&unlock_dir, &oversize));

    // Valid secret including special chars & non-ASCII UTF-8
    let secret = "P@ss:\"w0rd\\🔑\n1";
    assert!(store_macos_unlock_secret(&unlock_dir, secret));
    assert_eq!(read_macos_unlock_secret(&unlock_dir, false), (true, String::new()));
    let expected_b64url = URL_SAFE_NO_PAD.encode(secret.as_bytes());
    assert_eq!(
        read_macos_unlock_secret(&unlock_dir, true),
        (true, expected_b64url.clone())
    );

    // Over-permissive file mode -> fail closed
    let secret_file = unlock_dir.join(MACOS_UNLOCK_SECRET_FILE);
    fs::set_permissions(&secret_file, fs::Permissions::from_mode(0o640)).unwrap();
    assert_eq!(read_macos_unlock_secret(&unlock_dir, true), (false, String::new()));
    fs::set_permissions(&secret_file, fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(
        read_macos_unlock_secret(&unlock_dir, true),
        (true, expected_b64url.clone())
    );

    // Over-permissive dir mode -> fail closed
    fs::set_permissions(&unlock_dir, fs::Permissions::from_mode(0o750)).unwrap();
    assert_eq!(read_macos_unlock_secret(&unlock_dir, true), (false, String::new()));
    fs::set_permissions(&unlock_dir, fs::Permissions::from_mode(0o700)).unwrap();

    // IPC UNLOCK_REQUEST reveals base64url only when reveal == true
    let (sock, listener) = create_secure_uds_listener(&base, "ul.sock").unwrap();
    let (ev_tx, _ev_rx) = mpsc::unbounded_channel();
    let chal = generate_nonce_b64url();
    let srv_chal = chal.clone();
    let srv_unlock_dir = unlock_dir.clone();
    let srv = tokio::spawn(async move {
        accept_uds_worker(
            listener,
            IpcMode::MacosEnvelope {
                uid: unsafe { libc::geteuid() },
                audit_session_id: Some(901),
                pid_version: Some(77),
                session_type: MacosGraphicalSessionType::LoginWindow,
                expected_generation: Some(4),
                expected_challenge: Some(srv_chal),
                send_authenticated: true,
                require_graphical_readiness: true,
                unlock_dir: Some(srv_unlock_dir),
            },
            1,
            Duration::from_secs(2),
            Duration::from_secs(2),
            ev_tx,
        )
        .await
    });

    let client = tokio::net::UnixStream::connect(&sock).await.unwrap();
    let (cr, mut cw) = client.into_split();
    let mut reader = BufReader::new(cr);
    cw.write_all(
        &frame_jsonl(
            &json!({
                "type": MACOS_IPC_MSG_HELLO,
                "ipcVersion": 1,
                "workerGeneration": 4,
                "challenge": chal,
                "sessionType": MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
            }),
            MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
        )
        .unwrap(),
    )
    .await
    .unwrap();

    let (auth_line, srv) = read_frame_or_server_err(
        &mut reader,
        MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
        srv,
        "loginwindow unlock AUTHENTICATED",
    )
    .await;
    let auth_val: Value = serde_json::from_str(&auth_line).unwrap();
    assert_eq!(auth_val["type"], MACOS_IPC_MSG_AUTHENTICATED);
    assert_eq!(auth_val["sessionType"], MACOS_RD_SESSION_TYPE_LOGIN_WINDOW);
    let asid = auth_val["auditSessionId"].as_u64().unwrap();
    let pv = auth_val["pidVersion"].as_u64().unwrap();
    assert!(asid > 0 && pv > 0);

    // Host accepts right after AUTHENTICATED so bridge can dispatch PREPARE first;
    // native worker emits graphical_readiness during PREPARE.
    let handle = srv.await.unwrap().unwrap();
    handle
        .send(json!({"type": REMOTE_DESKTOP_MSG_PREPARE, "requestId": "r1", "sessionId": "s1", "capability": "screen.control.v1"}))
        .unwrap();
    let prep_line =
        read_bounded_jsonl_line(&mut reader, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap();
    let prep_val: Value = serde_json::from_str(&prep_line).unwrap();
    assert_eq!(prep_val["type"], MACOS_IPC_MSG_HOST_COMMAND);
    assert_eq!(prep_val["command"]["type"], REMOTE_DESKTOP_MSG_PREPARE);

    // Send graphical_readiness after PREPARE and before UNLOCK_REQUEST on LoginWindow
    cw.write_all(
        &frame_jsonl(
            &json!({
                "type": MACOS_IPC_MSG_GRAPHICAL_READINESS,
                "ipcVersion": 1,
                "workerGeneration": 4,
                "uid": unsafe { libc::geteuid() },
                "auditSessionId": asid,
                "pidVersion": pv,
                "sessionType": MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
                "launchChallenge": chal,
                "capture": true,
                "encoder": true,
                "input": true,
                "clipboard": false,
                "display": false,
                "disclosure": true,
                "graphicalSession": true,
                "cleanupReachable": true,
            }),
            MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
        )
        .unwrap(),
    )
    .await
    .unwrap();

    // reveal: false -> configured=true, secret=""
    cw.write_all(
        &frame_jsonl(
            &json!({
                "type": MACOS_IPC_MSG_UNLOCK_REQUEST,
                "ipcVersion": 1,
                "workerGeneration": 4,
                "requestId": 10,
                "reveal": false,
            }),
            MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
        )
        .unwrap(),
    )
    .await
    .unwrap();
    let r1: Value = serde_json::from_str(
        &read_bounded_jsonl_line(&mut reader, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(r1["configured"], true);
    assert_eq!(r1["secret"], "");

    // reveal: true -> configured=true, secret=base64url
    cw.write_all(
        &frame_jsonl(
            &json!({
                "type": MACOS_IPC_MSG_UNLOCK_REQUEST,
                "ipcVersion": 1,
                "workerGeneration": 4,
                "requestId": 11,
                "reveal": true,
            }),
            MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
        )
        .unwrap(),
    )
    .await
    .unwrap();
    let r2: Value = serde_json::from_str(
        &read_bounded_jsonl_line(&mut reader, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(r2["configured"], true);
    assert_eq!(r2["secret"], expected_b64url);

    // Symlink sign-in-secret -> fail closed
    fs::remove_file(&secret_file).unwrap();
    let decoys = base.join("decoy");
    fs::write(&decoys, "fake").unwrap();
    std::os::unix::fs::symlink(&decoys, &secret_file).unwrap();
    assert_eq!(read_macos_unlock_secret(&unlock_dir, true), (false, String::new()));

    let _ = fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[tokio::test]
async fn macos_root_session_refuses_forged_uid0_loginwindow_and_validates_bootstrap_contract() {
    struct MockLwRunner;
    impl MacosSystemCommandRunner for MockLwRunner {
        fn run(
            &self,
            program: &str,
            args: &[&str],
        ) -> BoxFuture<'static, Result<String, String>> {
            let p = program.to_string();
            let a: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
            Box::pin(async move {
                if p == MACOS_STAT_PATH {
                    return Ok("root".to_string());
                }
                if p == MACOS_PGREP_PATH && a == ["-x", "loginwindow"] {
                    return Ok("142\n".to_string());
                }
                if p == MACOS_LAUNCHCTL_PATH && a == ["print", "pid/142"] {
                    return Ok("system/loginwindow = {\n\tsession = LoginWindow\n\tasid = 100004\n}\n".to_string());
                }
                Err("unexpected".to_string())
            })
        }
    }

    // 1. Root console without Aqua user MUST NOT synthesize uid=0 RootLoginWindow launch context
    let err = resolve_macos_root_session_with(Some(0), &MockLwRunner)
        .await
        .unwrap_err();
    assert_eq!(err, "macos_no_active_aqua_user");
    assert_eq!(
        resolve_macos_loginwindow_asid_with(&MockLwRunner).await.unwrap(),
        100004
    );

    // 2. Zero uid / asid are refused by native bootstrap path & principal contracts
    assert!(macos_graphical_session_paths(0, 100004, Path::new(MACOS_RD_GRAPHICAL_RUNTIME_ROOT)).is_err());
    assert!(macos_graphical_session_paths(88, 0, Path::new(MACOS_RD_GRAPHICAL_RUNTIME_ROOT)).is_err());
    let invalid_ctx = MacosLaunchSessionContext::GlobalBootstrap {
        uid: 0,
        audit_session_id: 100004,
        pid_version: 2,
        session_type: MacosGraphicalSessionType::LoginWindow,
    };
    assert!(!invalid_ctx.is_valid_non_root_principal());
    assert_eq!(
        plan_macos_worker_launch(
            Path::new("/tmp/imcodes-remote-desktop-worker"),
            &invalid_ctx,
            None,
            Err("unused".to_string()),
            &[],
        )
        .unwrap_err(),
        "macos_global_bootstrap_uses_launch_agent"
    );

    // 3. GlobalBootstrap grant & AUTHENTICATED contract checks match native ParseBootstrapGrantFrame
    // & ParseIpcAuthenticationAcknowledgement exact keys, alphabets, and graphical-sessions socket path
    let expected_req = crate::remote_desktop::artifact::apple_designated_requirement(
        MACOS_RD_LAUNCH_AGENT_BUNDLE_ID,
        crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID,
    );
    let peer_lw = MacosBootstrapVerifiedPeer {
        uid: 88,
        audit_session_id: 100000,
        pid_version: 2,
        session_type: MacosGraphicalSessionType::LoginWindow,
        bundle_identifier: MACOS_RD_LAUNCH_AGENT_BUNDLE_ID.to_string(),
        team_id: crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID.to_string(),
        designated_requirement: expected_req.clone(),
    };
    let hello_nonce = generate_nonce_b64url();
    let hello_line = json!({
        "type": MACOS_BOOTSTRAP_MSG_HELLO,
        "bootstrapVersion": MACOS_BOOTSTRAP_VERSION,
        "uid": 88,
        "auditSessionId": 100000,
        "sessionType": MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
        "instanceNonce": hello_nonce,
    })
    .to_string();
    let parsed_hello = parse_macos_bootstrap_hello(&hello_line).unwrap();
    let mut ledger = MacosBootstrapLedger::new(PathBuf::from(MACOS_RD_GRAPHICAL_RUNTIME_ROOT));
    let chal = generate_nonce_b64url();
    let grant = ledger
        .issue_grant(
            &peer_lw,
            &parsed_hello,
            MacosGraphicalSessionType::LoginWindow,
            5,
            &chal,
        )
        .unwrap();
    assert_eq!(
        grant.socket_path,
        "/private/var/run/imcodes-node/graphical-sessions/88/100000/remote-desktop-agent.sock"
    );
    let grant_json: Value = serde_json::from_slice(
        &frame_jsonl_serializable(&grant, 16 * 1024).unwrap(),
    )
    .unwrap();
    assert!(has_exact_json_keys(
        grant_json.as_object().unwrap(),
        &[
            "type",
            "bootstrapVersion",
            "uid",
            "auditSessionId",
            "sessionType",
            "instanceNonce",
            "workerGeneration",
            "challenge",
            "socketPath",
        ]
    ));
    assert_eq!(grant_json["type"], MACOS_BOOTSTRAP_MSG_GRANT);
    assert_eq!(grant_json["uid"], 88);
    assert_eq!(grant_json["auditSessionId"], 100000);
    assert_eq!(grant_json["sessionType"], MACOS_RD_SESSION_TYPE_LOGIN_WINDOW);
    assert_eq!(grant_json["workerGeneration"], 5);
    assert!(is_valid_b64url_secret_43(grant_json["challenge"].as_str().unwrap()));

    // Replay of the same instanceNonce MUST be refused
    assert_eq!(
        ledger
            .issue_grant(
                &peer_lw,
                &parsed_hello,
                MacosGraphicalSessionType::LoginWindow,
                6,
                &chal,
            )
            .unwrap_err(),
        "macos_remote_desktop_bootstrap_replay"
    );

    // 4. End-to-end UDS bootstrap exchange + LoginWindow AUTHENTICATED + graphical_readiness flow
    // running under non-root test uid
    let my_uid = unsafe { libc::geteuid() };
    if my_uid > 0 {
        struct TestBootstrapVerifier {
            uid: u32,
            asid: u32,
            req: String,
        }
        impl MacosBootstrapPeerVerifier for TestBootstrapVerifier {
            fn verify_bootstrap_peer<'a>(
                &'a self,
                stream: &'a tokio::net::UnixStream,
                hello: &'a MacosBootstrapHello,
            ) -> BoxFuture<
                'a,
                Result<(MacosBootstrapVerifiedPeer, VerifiedUnixProcessIdentity), String>,
            > {
                Box::pin(async move {
                    let proc_id = read_verified_unix_peer_identity(stream, self.uid)?;
                    if hello.uid != self.uid || hello.audit_session_id != self.asid {
                        return Err(
                            "macos_remote_desktop_bootstrap_identity_mismatch".to_string(),
                        );
                    }
                    Ok((
                        MacosBootstrapVerifiedPeer {
                            uid: self.uid,
                            audit_session_id: self.asid,
                            pid_version: 9,
                            session_type: MacosGraphicalSessionType::LoginWindow,
                            bundle_identifier: MACOS_RD_LAUNCH_AGENT_BUNDLE_ID.to_string(),
                            team_id:
                                crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID
                                    .to_string(),
                            designated_requirement: self.req.clone(),
                        },
                        proc_id,
                    ))
                })
            }
        }

        // Path budget: "/gs/" (4) + max u32 uid (10) + "/" (1) + asid "100042" (6) + "/" (1) + MACOS_RD_SOCKET_NAME (25) = 47 <= 48
        let _base_guard = ShortUdsTestDir::new(48);
        let base = _base_guard.path().to_path_buf();
        let bs_sock = base.join("bootstrap.sock");
        let runtime_root = base.join("gs");
        let bs_listener = bind_macos_bootstrap_listener(&bs_sock, 0o600).unwrap();
        let verifier = TestBootstrapVerifier {
            uid: my_uid,
            asid: 100042,
            req: expected_req,
        };
        let bs_chal = generate_nonce_b64url();
        let bs_chal_srv = bs_chal.clone();
        let rt_srv = runtime_root.clone();
        let bs_task = tokio::spawn(async move {
            let mut l = MacosBootstrapLedger::new(rt_srv.clone());
            exchange_macos_bootstrap_once_with(
                bs_listener,
                &rt_srv,
                None,
                3,
                &bs_chal_srv,
                Some(my_uid),
                Duration::from_secs(2),
                &verifier,
                &mut l,
            )
            .await
        });

        let mut agent_conn = tokio::net::UnixStream::connect(&bs_sock).await.unwrap();
        let agent_hello = json!({
            "type": MACOS_BOOTSTRAP_MSG_HELLO,
            "bootstrapVersion": MACOS_BOOTSTRAP_VERSION,
            "uid": my_uid,
            "auditSessionId": 100042,
            "sessionType": MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
            "instanceNonce": generate_nonce_b64url(),
        });
        agent_conn
            .write_all(&frame_jsonl(&agent_hello, 16 * 1024).unwrap())
            .await
            .unwrap();
        let (ar, _aw) = agent_conn.into_split();
        let mut ar_buf = BufReader::new(ar);
        let (grant_line, bs_task) = read_frame_or_server_err(
            &mut ar_buf,
            16 * 1024,
            bs_task,
            "macos bootstrap grant",
        )
        .await;
        let grant_val: Value = serde_json::from_str(&grant_line).unwrap();
        let (_peer, grant, _guard, worker_listener) = bs_task.await.unwrap().unwrap();
        assert_eq!(grant_val["socketPath"], grant.socket_path);
        assert!(grant
            .socket_path
            .ends_with(&format!("/{my_uid}/100042/{MACOS_RD_SOCKET_NAME}")));

        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        // Worker has a different process pid_version (42) from LaunchAgent pid_version (9)
        struct TestWorkerPeerVerifier {
            uid: u32,
            asid: u32,
            session_type: MacosGraphicalSessionType,
            worker_pid_version: u32,
        }
        impl MacosWorkerPeerVerifier for TestWorkerPeerVerifier {
            fn verify_worker_peer<'a>(
                &'a self,
                stream: &'a tokio::net::UnixStream,
                expected_uid: u32,
                expected_asid: Option<u32>,
                expected_session_type: MacosGraphicalSessionType,
            ) -> BoxFuture<'a, Result<VerifiedUnixProcessIdentity, String>> {
                let _ = self.worker_pid_version;
                Box::pin(async move {
                    if expected_uid != self.uid
                        || expected_asid != Some(self.asid)
                        || expected_session_type != self.session_type
                    {
                        return Err("macos_remote_desktop_peer_session_mismatch".to_string());
                    }
                    #[cfg(target_os = "macos")]
                    {
                        let mut id = read_verified_unix_peer_identity(stream, self.uid)?;
                        id.audit_session_id = Some(self.asid);
                        id.pid_version = Some(self.worker_pid_version);
                        Ok(id)
                    }
                    #[cfg(not(target_os = "macos"))]
                    read_verified_unix_peer_identity(stream, self.uid)
                })
            }
        }
        let worker_verifier = TestWorkerPeerVerifier {
            uid: my_uid,
            asid: 100042,
            session_type: MacosGraphicalSessionType::LoginWindow,
            worker_pid_version: 42,
        };
        let worker_srv = tokio::spawn(async move {
            accept_uds_worker_with_verifier(
                worker_listener,
                IpcMode::MacosEnvelope {
                    uid: grant.uid,
                    audit_session_id: Some(grant.audit_session_id),
                    pid_version: None,
                    session_type: MacosGraphicalSessionType::LoginWindow,
                    expected_generation: Some(grant.worker_generation),
                    expected_challenge: Some(grant.challenge),
                    send_authenticated: true,
                    require_graphical_readiness: true,
                    unlock_dir: None,
                },
                3,
                Duration::from_secs(2),
                Duration::from_secs(2),
                ev_tx,
                Some(&worker_verifier),
            )
            .await
        });

        let worker_sock = tokio::net::UnixStream::connect(&grant.socket_path)
            .await
            .unwrap();
        let (wr, mut ww) = worker_sock.into_split();
        let mut wr_buf = BufReader::new(wr);
        ww.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_HELLO,
                    "ipcVersion": 1,
                    "workerGeneration": 3,
                    "challenge": bs_chal,
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        let (auth_line, worker_srv) = read_frame_or_server_err(
            &mut wr_buf,
            MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            worker_srv,
            "macos loginwindow worker AUTHENTICATED",
        )
        .await;
        let auth_val: Value = serde_json::from_str(&auth_line).unwrap();
        assert!(has_exact_json_keys(
            auth_val.as_object().unwrap(),
            &[
                "type",
                "ipcVersion",
                "workerGeneration",
                "uid",
                "auditSessionId",
                "pidVersion",
                "sessionType",
                "launchChallenge",
            ]
        ));
        // CRITICAL native ordering: worker_srv returns handle AFTER AUTHENTICATED (during Warm),
        // host sends PREPARE, and ONLY THEN worker emits graphical_readiness before WORKER_MESSAGE!
        let worker_handle = worker_srv.await.unwrap().unwrap();
        worker_handle
            .send(json!({"type": REMOTE_DESKTOP_MSG_PREPARE, "requestId": "req_lw", "sessionId": "sess_lw", "capability": "screen.control.v1"}))
            .unwrap();
        let host_cmd_line =
            read_bounded_jsonl_line(&mut wr_buf, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
                .await
                .unwrap()
                .unwrap();
        let host_cmd_val: Value = serde_json::from_str(&host_cmd_line).unwrap();
        assert_eq!(host_cmd_val["type"], MACOS_IPC_MSG_HOST_COMMAND);
        assert_eq!(host_cmd_val["command"]["type"], REMOTE_DESKTOP_MSG_PREPARE);

        let asid = auth_val["auditSessionId"].as_u64().unwrap();
        let pv = auth_val["pidVersion"].as_u64().unwrap();
        ww.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_GRAPHICAL_READINESS,
                    "ipcVersion": 1,
                    "workerGeneration": 3,
                    "uid": my_uid,
                    "auditSessionId": asid,
                    "pidVersion": pv,
                    "sessionType": MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
                    "launchChallenge": bs_chal,
                    "capture": true,
                    "encoder": true,
                    "input": true,
                    "clipboard": false,
                    "display": false,
                    "disclosure": true,
                    "graphicalSession": true,
                    "cleanupReachable": true,
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        ww.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_WORKER_MESSAGE,
                    "ipcVersion": 1,
                    "workerGeneration": 3,
                    "message": { "type": "remote_desktop.mode_state", "sessionId": "sess_lw" },
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        let ev = tokio::time::timeout(Duration::from_secs(2), ev_rx.recv())
            .await
            .unwrap()
            .unwrap();
        match ev {
            WorkerEvent::Line(txt) => {
                let inner: Value = serde_json::from_str(&txt).unwrap();
                assert_eq!(inner["type"], "remote_desktop.mode_state");
                assert_eq!(inner["sessionId"], "sess_lw");
            }
            other => panic!("expected WorkerEvent::Line after readiness, got {other:?}"),
        }

        // Second route PREPARE on the SAME LoginWindow worker emits another graphical_readiness
        // frame and MUST be accepted without closing the shared worker connection.
        worker_handle
            .send(json!({"type": REMOTE_DESKTOP_MSG_PREPARE, "requestId": "req_lw_2", "sessionId": "sess_lw_2", "capability": "screen.control.v1"}))
            .unwrap();
        let host_cmd_line_2 =
            read_bounded_jsonl_line(&mut wr_buf, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
                .await
                .unwrap()
                .unwrap();
        let host_cmd_val_2: Value = serde_json::from_str(&host_cmd_line_2).unwrap();
        assert_eq!(host_cmd_val_2["command"]["sessionId"], "sess_lw_2");

        ww.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_GRAPHICAL_READINESS,
                    "ipcVersion": 1,
                    "workerGeneration": 3,
                    "uid": my_uid,
                    "auditSessionId": asid,
                    "pidVersion": pv,
                    "sessionType": MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
                    "launchChallenge": bs_chal,
                    "capture": true,
                    "encoder": true,
                    "input": true,
                    "clipboard": false,
                    "display": false,
                    "disclosure": true,
                    "graphicalSession": true,
                    "cleanupReachable": true,
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        ww.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_WORKER_MESSAGE,
                    "ipcVersion": 1,
                    "workerGeneration": 3,
                    "message": { "type": "remote_desktop.mode_state", "sessionId": "sess_lw_2" },
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        let ev2 = tokio::time::timeout(Duration::from_secs(2), ev_rx.recv())
            .await
            .unwrap()
            .unwrap();
        match ev2 {
            WorkerEvent::Line(txt) => {
                let inner: Value = serde_json::from_str(&txt).unwrap();
                assert_eq!(inner["sessionId"], "sess_lw_2");
            }
            other => panic!("expected WorkerEvent::Line for 2nd route after readiness, got {other:?}"),
        }

        // A tampered subsequent readiness frame (wrong pidVersion) MUST still fail closed
        ww.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_GRAPHICAL_READINESS,
                    "ipcVersion": 1,
                    "workerGeneration": 3,
                    "uid": my_uid,
                    "auditSessionId": asid,
                    "pidVersion": pv + 999,
                    "sessionType": MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
                    "launchChallenge": bs_chal,
                    "capture": true,
                    "encoder": true,
                    "input": true,
                    "clipboard": false,
                    "display": false,
                    "disclosure": true,
                    "graphicalSession": true,
                    "cleanupReachable": true,
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        match tokio::time::timeout(Duration::from_secs(2), ev_rx.recv())
            .await
            .unwrap()
            .unwrap()
        {
            WorkerEvent::Disconnected(r) => assert_eq!(r, "ipc_invalid_frame"),
            other => panic!("expected ipc_invalid_frame on tampered 3rd readiness, got {other:?}"),
        }

        drop(worker_handle);
        let _ = fs::remove_dir_all(&base);
    }
}

#[cfg(unix)]
#[tokio::test]
async fn macos_global_bootstrap_enforces_worker_identity_pre_readiness_gate_global_aqua_and_plist_lifecycle() {
    use std::os::unix::fs::PermissionsExt;

    let _base_guard = ShortUdsTestDir::new(16);
    let base = _base_guard.path().to_path_buf();
    let my_uid = unsafe { libc::geteuid() };

    // 1. Plist generation & root/dir-safe installation helper (upgraded Mac missing plist)
    let launch_agent_bin = base.join("imcodes-remote-desktop-launch-agent");
    fs::write(&launch_agent_bin, b"agent-bin").unwrap();
    let plist_dir = base.join("LaunchAgents");
    fs::create_dir_all(&plist_dir).unwrap();
    fs::set_permissions(&plist_dir, fs::Permissions::from_mode(0o755)).unwrap();
    let plist_path = plist_dir.join("cc.imcodes.node.remote-desktop-agent.plist");

    struct MockAgentAppVerifier {
        allow: bool,
    }
    impl MacosResponsibleAppVerifier for MockAgentAppVerifier {
        fn verify_app(
            &self,
            _path: &Path,
            bundle_id: &str,
            team_id: &str,
            _req: &str,
        ) -> Result<(), String> {
            if self.allow
                && bundle_id == MACOS_RD_LAUNCH_AGENT_BUNDLE_ID
                && team_id == crate::remote_desktop::artifact::REMOTE_DESKTOP_MACOS_TEAM_ID
            {
                Ok(())
            } else {
                Err("macos_remote_desktop_launch_agent_signature_mismatch".to_string())
            }
        }
    }
    // Unverified LaunchAgent executable must fail closed before writing plist
    assert!(ensure_macos_global_launch_agent_plist_with(
        &plist_path,
        &launch_agent_bin,
        &MockAgentAppVerifier { allow: false },
    )
    .is_err());
    assert!(!plist_path.exists());

    if my_uid > 0 {
        // Test with dir owned by my_uid when non-root: missing plist is created (0644) -> changed=true;
        // second call is idempotent -> changed=false.
        let changed1 = ensure_macos_global_launch_agent_plist_with(
            &plist_path,
            &launch_agent_bin,
            &MockAgentAppVerifier { allow: true },
        )
        .unwrap();
        assert!(changed1);
        assert_eq!(
            fs::symlink_metadata(&plist_path).unwrap().permissions().mode() & 0o777,
            0o644
        );
        let plist_txt = fs::read_to_string(&plist_path).unwrap();
        assert!(plist_txt.contains("<string>Aqua</string>"));
        assert!(plist_txt.contains("<string>LoginWindow</string>"));
        assert!(plist_txt.contains(MACOS_RD_BOOTSTRAP_SOCKET_PATH));

        let changed2 = ensure_macos_global_launch_agent_plist_with(
            &plist_path,
            &launch_agent_bin,
            &MockAgentAppVerifier { allow: true },
        )
        .unwrap();
        assert!(!changed2);
    }

    // 2. Worker code identity / graphical principal verifier failure MUST reject BEFORE AUTHENTICATED
    struct RejectWorkerVerifier;
    impl MacosWorkerPeerVerifier for RejectWorkerVerifier {
        fn verify_worker_peer<'a>(
            &'a self,
            _stream: &'a tokio::net::UnixStream,
            _expected_uid: u32,
            _expected_asid: Option<u32>,
            _expected_session_type: MacosGraphicalSessionType,
        ) -> BoxFuture<'a, Result<VerifiedUnixProcessIdentity, String>> {
            Box::pin(async move {
                Err("macos_remote_desktop_peer_signature_mismatch".to_string())
            })
        }
    }
    let (rej_sock, rej_listener) = create_secure_uds_listener(&base, "rej.sock").unwrap();
    let (ev_tx, _ev_rx) = mpsc::unbounded_channel();
    let rej_chal = generate_nonce_b64url();
    let rej_srv = tokio::spawn(async move {
        accept_uds_worker_with_verifier(
            rej_listener,
            IpcMode::MacosEnvelope {
                uid: my_uid,
                audit_session_id: Some(901),
                pid_version: None,
                session_type: MacosGraphicalSessionType::LoginWindow,
                expected_generation: Some(1),
                expected_challenge: Some(rej_chal),
                send_authenticated: true,
                require_graphical_readiness: true,
                unlock_dir: None,
            },
            1,
            Duration::from_secs(2),
            Duration::from_secs(2),
            ev_tx,
            Some(&RejectWorkerVerifier),
        )
        .await
    });
    let rej_client = tokio::net::UnixStream::connect(&rej_sock).await.unwrap();
    let (rcr, _rcw) = rej_client.into_split();
    let mut rej_buf = BufReader::new(rcr);
    assert_eq!(
        rej_srv.await.unwrap().unwrap_err(),
        "macos_remote_desktop_peer_signature_mismatch"
    );
    assert!(read_bounded_jsonl_line(&mut rej_buf, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
        .await
        .unwrap()
        .is_none());

    // 3. LoginWindow pre-readiness WORKER_MESSAGE / UNLOCK_REQUEST fails closed before secret read
    let unlock_dir = base.join(MACOS_UNLOCK_SECRET_DIR);
    assert!(store_macos_unlock_secret(&unlock_dir, "synthetic-lw-secret"));
    let (pre_sock, pre_listener) = create_secure_uds_listener(&base, "pre.sock").unwrap();
    let (pre_ev_tx, mut pre_ev_rx) = mpsc::unbounded_channel();
    let pre_chal = generate_nonce_b64url();
    let pre_chal_srv = pre_chal.clone();
    let pre_unlock_srv = unlock_dir.clone();
    let pre_srv = tokio::spawn(async move {
        accept_uds_worker(
            pre_listener,
            IpcMode::MacosEnvelope {
                uid: my_uid,
                audit_session_id: Some(902),
                pid_version: Some(44),
                session_type: MacosGraphicalSessionType::LoginWindow,
                expected_generation: Some(2),
                expected_challenge: Some(pre_chal_srv),
                send_authenticated: true,
                require_graphical_readiness: true,
                unlock_dir: Some(pre_unlock_srv),
            },
            2,
            Duration::from_secs(2),
            Duration::from_secs(2),
            pre_ev_tx,
        )
        .await
    });
    let pre_client = tokio::net::UnixStream::connect(&pre_sock).await.unwrap();
    let (pcr, mut pcw) = pre_client.into_split();
    let mut pcr_buf = BufReader::new(pcr);
    pcw.write_all(
        &frame_jsonl(
            &json!({"type": MACOS_IPC_MSG_HELLO, "ipcVersion": 1, "workerGeneration": 2, "challenge": pre_chal}),
            MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
        )
        .unwrap(),
    )
    .await
    .unwrap();
    let _auth_line =
        read_bounded_jsonl_line(&mut pcr_buf, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap();
    let _pre_h = pre_srv.await.unwrap().unwrap();
    // Sending UNLOCK_REQUEST before graphical_readiness MUST fail closed with ZERO reply
    pcw.write_all(
        &frame_jsonl(
            &json!({"type": MACOS_IPC_MSG_UNLOCK_REQUEST, "ipcVersion": 1, "workerGeneration": 2, "requestId": 1, "reveal": true}),
            MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
        )
        .unwrap(),
    )
    .await
    .unwrap();
    assert!(read_bounded_jsonl_line(&mut pcr_buf, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
        .await
        .unwrap()
        .is_none());
    match tokio::time::timeout(Duration::from_secs(2), pre_ev_rx.recv())
        .await
        .unwrap()
        .unwrap()
    {
        WorkerEvent::Disconnected(r) => assert_eq!(r, "ipc_invalid_frame"),
        other => panic!("expected ipc_invalid_frame, got {other:?}"),
    }

    // 4. Global Aqua path (send_authenticated=true, require_graphical_readiness=false) accepts
    // WORKER_MESSAGE cleanly without waiting for LoginWindow graphical_readiness
    let (ga_sock, ga_listener) = create_secure_uds_listener(&base, "ga.sock").unwrap();
    let (ga_ev_tx, mut ga_ev_rx) = mpsc::unbounded_channel();
    let ga_chal = generate_nonce_b64url();
    let ga_chal_srv = ga_chal.clone();
    let ga_srv = tokio::spawn(async move {
        accept_uds_worker(
            ga_listener,
            IpcMode::MacosEnvelope {
                uid: my_uid,
                audit_session_id: Some(903),
                pid_version: Some(55),
                session_type: MacosGraphicalSessionType::Aqua,
                expected_generation: Some(5),
                expected_challenge: Some(ga_chal_srv),
                send_authenticated: true,
                require_graphical_readiness: false,
                unlock_dir: None,
            },
            5,
            Duration::from_secs(2),
            Duration::from_secs(2),
            ga_ev_tx,
        )
        .await
    });
    let ga_client = tokio::net::UnixStream::connect(&ga_sock).await.unwrap();
    let (gcr, mut gcw) = ga_client.into_split();
    let mut gcr_buf = BufReader::new(gcr);
    gcw.write_all(
        &frame_jsonl(
            &json!({"type": MACOS_IPC_MSG_HELLO, "ipcVersion": 1, "workerGeneration": 5, "challenge": ga_chal}),
            MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
        )
        .unwrap(),
    )
    .await
    .unwrap();
    let ga_auth: Value = serde_json::from_str(
        &read_bounded_jsonl_line(&mut gcr_buf, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(ga_auth["sessionType"], MACOS_RD_SESSION_TYPE_AQUA);
    let ga_h = ga_srv.await.unwrap().unwrap();
    gcw.write_all(
        &frame_jsonl(
            &json!({
                "type": MACOS_IPC_MSG_WORKER_MESSAGE,
                "ipcVersion": 1,
                "workerGeneration": 5,
                "message": {"type": "remote_desktop.mode_state", "sessionId": "sess_aqua"}
            }),
            MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
        )
        .unwrap(),
    )
    .await
    .unwrap();
    match tokio::time::timeout(Duration::from_secs(2), ga_ev_rx.recv())
        .await
        .unwrap()
        .unwrap()
    {
        WorkerEvent::Line(txt) => {
            let inner: Value = serde_json::from_str(&txt).unwrap();
            assert_eq!(inner["sessionId"], "sess_aqua");
        }
        other => panic!("expected WorkerEvent::Line for global Aqua, got {other:?}"),
    }
    drop(ga_h);

    let _ = fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[tokio::test]
async fn macos_global_launch_agent_load_retry_and_loginwindow_to_aqua_retirement() {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering as AtomicOrdering};

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum LegacyLoadBehavior {
        FailExit,
        SilentExitZeroNoStart,
        SucceedAndConnect,
    }

    fn spawn_mock_bootstrap_client(
        sock: PathBuf,
        uid: u32,
        session_type: &'static str,
    ) -> tokio::task::JoinHandle<()> {
        let line = format!(
            "{}\n",
            json!({
                "type": MACOS_BOOTSTRAP_MSG_HELLO,
                "bootstrapVersion": MACOS_BOOTSTRAP_VERSION,
                "uid": uid,
                "auditSessionId": 100004,
                "sessionType": session_type,
                "instanceNonce": generate_nonce_b64url(),
            })
        );
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            if let Ok(mut s) = tokio::net::UnixStream::connect(&sock).await {
                let _ = s.write_all(line.as_bytes()).await;
                let _ = s.flush().await;
                let mut buf = [0u8; 4096];
                let _ = tokio::time::timeout(Duration::from_secs(2), s.read(&mut buf)).await;
            }
        })
    }

    struct MockLaunchctlRunner {
        aqua_loaded: Arc<AtomicBool>,
        legacy_behavior: Arc<StdMutex<LegacyLoadBehavior>>,
        load_attempts: Arc<AtomicUsize>,
        bootstrap_sock_for_connect: PathBuf,
        peer_uid: u32,
        calls: Arc<StdMutex<Vec<(String, Vec<String>)>>>,
    }
    impl MacosSystemCommandRunner for MockLaunchctlRunner {
        fn run(
            &self,
            program: &str,
            args: &[&str],
        ) -> BoxFuture<'static, Result<String, String>> {
            let prog = program.to_string();
            let owned_args: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
            // Fabricated `loginwindow/<label>` domain-target MUST NEVER be constructed.
            assert!(
                !owned_args.iter().any(|a| a.starts_with("loginwindow/")),
                "invalid launchctl domain specifier used: {owned_args:?}"
            );
            self.calls
                .lock()
                .unwrap()
                .push((prog, owned_args.clone()));
            let aqua_loaded = Arc::clone(&self.aqua_loaded);
            let legacy_behavior = Arc::clone(&self.legacy_behavior);
            let attempts = Arc::clone(&self.load_attempts);
            let bs_sock = self.bootstrap_sock_for_connect.clone();
            let peer_uid = self.peer_uid;
            Box::pin(async move {
                match owned_args.first().map(String::as_str) {
                    Some("print") => {
                        let target = owned_args.get(1).map(String::as_str).unwrap_or("");
                        assert!(
                            target.starts_with("gui/"),
                            "print must target a documented gui/<uid>/<label> domain: {target}"
                        );
                        if aqua_loaded.load(AtomicOrdering::SeqCst) {
                            Ok(format!("{target} = {{}}"))
                        } else {
                            Err("Could not find service".to_string())
                        }
                    }
                    Some("bootstrap") => {
                        attempts.fetch_add(1, AtomicOrdering::SeqCst);
                        aqua_loaded.store(true, AtomicOrdering::SeqCst);
                        spawn_mock_bootstrap_client(
                            bs_sock,
                            peer_uid,
                            MACOS_RD_SESSION_TYPE_AQUA,
                        );
                        Ok(String::new())
                    }
                    Some("load") => {
                        attempts.fetch_add(1, AtomicOrdering::SeqCst);
                        let mode = *legacy_behavior.lock().unwrap();
                        match mode {
                            LegacyLoadBehavior::FailExit => Err("launchd_busy".to_string()),
                            LegacyLoadBehavior::SilentExitZeroNoStart => Ok(String::new()),
                            LegacyLoadBehavior::SucceedAndConnect => {
                                spawn_mock_bootstrap_client(
                                    bs_sock,
                                    peer_uid,
                                    MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
                                );
                                Ok(String::new())
                            }
                        }
                    }
                    _ => Ok(String::new()),
                }
            })
        }
    }

    struct MockPeerVerifier {
        uid: u32,
        session_type: MacosGraphicalSessionType,
    }
    impl MacosBootstrapPeerVerifier for MockPeerVerifier {
        fn verify_bootstrap_peer<'a>(
            &'a self,
            _stream: &'a tokio::net::UnixStream,
            _hello: &'a MacosBootstrapHello,
        ) -> BoxFuture<'a, Result<(MacosBootstrapVerifiedPeer, VerifiedUnixProcessIdentity), String>>
        {
            let uid = self.uid;
            let st = self.session_type;
            Box::pin(async move {
                Ok((
                    MacosBootstrapVerifiedPeer {
                        uid,
                        audit_session_id: 100004,
                        pid_version: 1,
                        session_type: st,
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
                        audit_session_id: Some(100004),
                        #[cfg(target_os = "macos")]
                        pid_version: Some(1),
                    },
                ))
            })
        }
    }

    // Path budget: "/r/" (3) + max u32 uid (10) + "/" (1) + max u32 asid (10) + "/" (1) + MACOS_RD_SOCKET_NAME (25) = 50
    let _base_guard = ShortUdsTestDir::new(50);
    let base = _base_guard.path().to_path_buf();
    let plist_path = base.join("cc.imcodes.node.remote-desktop-agent.plist");
    let bs_sock_path = base.join("bs.sock");
    let runtime_root = base.join("r");
    fs::create_dir_all(&runtime_root).unwrap();
    fs::write(&plist_path, "<plist/>").unwrap();
    fs::set_permissions(&plist_path, fs::Permissions::from_mode(0o644)).unwrap();

    let my_uid = unsafe { libc::geteuid() };
    let peer_uid = if my_uid == 0 { 501 } else { my_uid };
    let aqua_loaded = Arc::new(AtomicBool::new(false));
    let legacy_behavior = Arc::new(StdMutex::new(LegacyLoadBehavior::FailExit));
    let load_attempts = Arc::new(AtomicUsize::new(0));
    let calls = Arc::new(StdMutex::new(Vec::new()));
    let runner = MockLaunchctlRunner {
        aqua_loaded: Arc::clone(&aqua_loaded),
        legacy_behavior: Arc::clone(&legacy_behavior),
        load_attempts: Arc::clone(&load_attempts),
        bootstrap_sock_for_connect: bs_sock_path.clone(),
        peer_uid,
        calls: Arc::clone(&calls),
    };
    let tracker = MacosGlobalLaunchAgentTracker::new();
    let verifier = MockPeerVerifier {
        uid: peer_uid,
        session_type: MacosGraphicalSessionType::LoginWindow,
    };
    let mut ledger = MacosBootstrapLedger::new(runtime_root.clone());

    // 1. LoginWindow `load` non-zero failure propagates error & BootstrapSocketCleanupGuard cleans socket.
    {
        let bs_listener = bind_macos_bootstrap_listener(&bs_sock_path, 0o600).unwrap();
        let _guard = BootstrapSocketCleanupGuard::new(bs_sock_path.clone());
        let err = reconcile_macos_global_launch_agent_and_bootstrap_with(
            &plist_path,
            false,
            None,
            &tracker,
            &runner,
            bs_listener,
            &runtime_root,
            None,
            1,
            &generate_nonce_b64url(),
            Some(my_uid),
            Duration::from_millis(20),
            Duration::from_millis(80),
            &verifier,
            &mut ledger,
        )
        .await
        .err()
        .unwrap();
        assert!(err.starts_with("macos_remote_desktop_launch_agent_load_failed:"));
    }
    assert!(!bs_sock_path.exists());
    assert!(!tracker.is_verified());
    assert_eq!(load_attempts.load(AtomicOrdering::SeqCst), 1);

    // 2. Legacy `load -S LoginWindow` exiting 0 silently without starting agent MUST NOT mark
    // loaded/verified; authenticated rendezvous timeout fails closed and cleans up socket!
    *legacy_behavior.lock().unwrap() = LegacyLoadBehavior::SilentExitZeroNoStart;
    {
        let bs_listener = bind_macos_bootstrap_listener(&bs_sock_path, 0o600).unwrap();
        let _guard = BootstrapSocketCleanupGuard::new(bs_sock_path.clone());
        let err = reconcile_macos_global_launch_agent_and_bootstrap_with(
            &plist_path,
            false,
            None,
            &tracker,
            &runner,
            bs_listener,
            &runtime_root,
            None,
            2,
            &generate_nonce_b64url(),
            Some(my_uid),
            Duration::from_millis(20),
            Duration::from_millis(80),
            &verifier,
            &mut ledger,
        )
        .await
        .err()
        .unwrap();
        assert_eq!(err, "macos_remote_desktop_bootstrap_handshake_timeout");
    }
    assert!(!bs_sock_path.exists());
    assert!(!tracker.is_verified());
    assert_eq!(load_attempts.load(AtomicOrdering::SeqCst), 2);

    // 3. Retry with `plist_changed=false` loads & establishes authenticated rendezvous -> verified!
    *legacy_behavior.lock().unwrap() = LegacyLoadBehavior::SucceedAndConnect;
    {
        let bs_listener = bind_macos_bootstrap_listener(&bs_sock_path, 0o600).unwrap();
        let _guard = BootstrapSocketCleanupGuard::new(bs_sock_path.clone());
        let (peer, _grant, _uds_guard, _wl) =
            reconcile_macos_global_launch_agent_and_bootstrap_with(
                &plist_path,
                false,
                None,
                &tracker,
                &runner,
                bs_listener,
                &runtime_root,
                None,
                3,
                &generate_nonce_b64url(),
                Some(my_uid),
                Duration::from_millis(20),
                Duration::from_millis(500),
                &verifier,
                &mut ledger,
            )
            .await
            .unwrap();
        assert_eq!(peer.session_type, MacosGraphicalSessionType::LoginWindow);
    }
    assert!(tracker.is_verified());
    assert_eq!(load_attempts.load(AtomicOrdering::SeqCst), 3);

    // 4. Subsequent attempt with `plist_changed=false` & verified tracker skips `unload`/`load`!
    {
        let bs_listener = bind_macos_bootstrap_listener(&bs_sock_path, 0o600).unwrap();
        let _guard = BootstrapSocketCleanupGuard::new(bs_sock_path.clone());
        let _client = spawn_mock_bootstrap_client(
            bs_sock_path.clone(),
            peer_uid,
            MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
        );
        reconcile_macos_global_launch_agent_and_bootstrap_with(
            &plist_path,
            false,
            None,
            &tracker,
            &runner,
            bs_listener,
            &runtime_root,
            None,
            4,
            &generate_nonce_b64url(),
            Some(my_uid),
            Duration::from_millis(20),
            Duration::from_millis(500),
            &verifier,
            &mut ledger,
        )
        .await
        .unwrap();
    }
    assert_eq!(load_attempts.load(AtomicOrdering::SeqCst), 3);

    // 5. Fresh tracker (`plist_changed=false`) with healthy resident agent connecting during
    // `resident_probe_timeout` MUST NOT call `unload` or `load`!
    let fresh_tracker = MacosGlobalLaunchAgentTracker::new();
    {
        let bs_listener = bind_macos_bootstrap_listener(&bs_sock_path, 0o600).unwrap();
        let _guard = BootstrapSocketCleanupGuard::new(bs_sock_path.clone());
        let _client = spawn_mock_bootstrap_client(
            bs_sock_path.clone(),
            peer_uid,
            MACOS_RD_SESSION_TYPE_LOGIN_WINDOW,
        );
        reconcile_macos_global_launch_agent_and_bootstrap_with(
            &plist_path,
            false,
            None,
            &fresh_tracker,
            &runner,
            bs_listener,
            &runtime_root,
            None,
            5,
            &generate_nonce_b64url(),
            Some(my_uid),
            Duration::from_millis(250),
            Duration::from_millis(500),
            &verifier,
            &mut ledger,
        )
        .await
        .unwrap();
    }
    assert!(fresh_tracker.is_verified());
    assert_eq!(load_attempts.load(AtomicOrdering::SeqCst), 3);

    // 5b. `plist_changed=true` MUST invalidate verified tracker, run `unload -S LoginWindow`
    // + `load -S LoginWindow`, and re-establish via authenticated rendezvous.
    calls.lock().unwrap().clear();
    {
        let bs_listener = bind_macos_bootstrap_listener(&bs_sock_path, 0o600).unwrap();
        let _guard = BootstrapSocketCleanupGuard::new(bs_sock_path.clone());
        reconcile_macos_global_launch_agent_and_bootstrap_with(
            &plist_path,
            true,
            None,
            &fresh_tracker,
            &runner,
            bs_listener,
            &runtime_root,
            None,
            6,
            &generate_nonce_b64url(),
            Some(my_uid),
            Duration::from_millis(20),
            Duration::from_millis(500),
            &verifier,
            &mut ledger,
        )
        .await
        .unwrap();
    }
    assert!(fresh_tracker.is_verified());
    assert_eq!(load_attempts.load(AtomicOrdering::SeqCst), 4);
    let changed_calls = calls.lock().unwrap().clone();
    assert!(changed_calls.iter().any(|(p, a)| {
        p == MACOS_LAUNCHCTL_PATH
            && a.len() == 4
            && a[0] == "unload"
            && a[1] == "-S"
            && a[2] == "LoginWindow"
    }));
    assert!(changed_calls.iter().any(|(p, a)| {
        p == MACOS_LAUNCHCTL_PATH
            && a.len() == 4
            && a[0] == "load"
            && a[1] == "-S"
            && a[2] == "LoginWindow"
    }));

    // 6. Documented `gui/<uid>` Aqua domain path uses `print`, `bootstrap`, `kickstart -k`
    // and skips reload when `plist_changed=false` and `print gui/<uid>/<label>` succeeds.
    calls.lock().unwrap().clear();
    let aqua_tracker = MacosGlobalLaunchAgentTracker::new();
    let aqua_verifier = MockPeerVerifier {
        uid: peer_uid,
        session_type: MacosGraphicalSessionType::Aqua,
    };
    {
        let bs_listener = bind_macos_bootstrap_listener(&bs_sock_path, 0o600).unwrap();
        let _guard = BootstrapSocketCleanupGuard::new(bs_sock_path.clone());
        reconcile_macos_global_launch_agent_and_bootstrap_with(
            &plist_path,
            false,
            Some(501),
            &aqua_tracker,
            &runner,
            bs_listener,
            &runtime_root,
            None,
            7,
            &generate_nonce_b64url(),
            Some(my_uid),
            Duration::from_millis(20),
            Duration::from_millis(500),
            &aqua_verifier,
            &mut ledger,
        )
        .await
        .unwrap();
    }
    assert_eq!(load_attempts.load(AtomicOrdering::SeqCst), 5);
    assert!(aqua_loaded.load(AtomicOrdering::SeqCst));
    {
        let bs_listener = bind_macos_bootstrap_listener(&bs_sock_path, 0o600).unwrap();
        let _guard = BootstrapSocketCleanupGuard::new(bs_sock_path.clone());
        let _client = spawn_mock_bootstrap_client(
            bs_sock_path.clone(),
            peer_uid,
            MACOS_RD_SESSION_TYPE_AQUA,
        );
        reconcile_macos_global_launch_agent_and_bootstrap_with(
            &plist_path,
            false,
            Some(501),
            &aqua_tracker,
            &runner,
            bs_listener,
            &runtime_root,
            None,
            8,
            &generate_nonce_b64url(),
            Some(my_uid),
            Duration::from_millis(20),
            Duration::from_millis(500),
            &aqua_verifier,
            &mut ledger,
        )
        .await
        .unwrap();
    }
    assert_eq!(load_attempts.load(AtomicOrdering::SeqCst), 5);

    // 7. Transition LoginWindow -> Aqua (RootAquaUser) retires global plist, boots out gui/<uid>,
    // unloads LoginWindow, removes stale bootstrap socket, and never calls `bootout loginwindow/...`.
    fs::write(&bs_sock_path, b"sock-stale").unwrap();
    calls.lock().unwrap().clear();
    let retired = retire_macos_global_launch_agent_with(
        &plist_path,
        &bs_sock_path,
        Some(501),
        &runner,
    )
    .await
    .unwrap();
    assert!(retired);
    assert!(!plist_path.exists());
    assert!(!bs_sock_path.exists());
    let recorded = calls.lock().unwrap().clone();
    assert!(recorded.iter().any(|(p, a)| {
        p == MACOS_LAUNCHCTL_PATH
            && a == &["bootout", "gui/501/cc.imcodes.node.remote-desktop-agent"]
    }));
    assert!(recorded.iter().any(|(p, a)| {
        p == MACOS_LAUNCHCTL_PATH
            && a.len() == 4
            && a[0] == "unload"
            && a[1] == "-S"
            && a[2] == "LoginWindow"
    }));

    // 8. Idempotent second retirement returns false cleanly when plist is already gone.
    assert!(!retire_macos_global_launch_agent_with(
        &plist_path,
        &bs_sock_path,
        Some(501),
        &runner,
    )
    .await
    .unwrap());

    let _ = fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[test]
fn short_uds_test_dir_respects_budget_non_symlink_and_cleans_up_on_drop() {
    let dir1 = ShortUdsTestDir::new(50);
    let dir2 = ShortUdsTestDir::new(50);
    let p1 = dir1.path().to_path_buf();
    let p2 = dir2.path().to_path_buf();
    assert_ne!(p1, p2);
    assert!(p1.exists() && p2.exists());
    assert!(p1.to_string_lossy().len() + 50 <= MACOS_UNIX_SOCKET_PATH_MAX_BYTES);
    assert!(p2.to_string_lossy().len() + 50 <= MACOS_UNIX_SOCKET_PATH_MAX_BYTES);
    assert!(!crate::remote_desktop::is_symlink_path(&p1));
    assert!(!crate::remote_desktop::is_symlink_path(p1.parent().unwrap()));
    drop(dir1);
    drop(dir2);
    assert!(!p1.exists() && !p2.exists());
}

#[cfg(unix)]
#[tokio::test]
#[should_panic(expected = "macos_remote_desktop_socket_path_too_long")]
async fn read_frame_or_server_err_surfaces_server_error_on_eof() {
    let dir = ShortUdsTestDir::new(16);
    let sock = dir.path().join("bs.sock");
    let listener = bind_macos_bootstrap_listener(&sock, 0o600).unwrap();
    let srv = tokio::spawn(async move {
        let (_stream, _) = listener.accept().await.map_err(|e| e.to_string())?;
        Err::<(), String>("macos_remote_desktop_socket_path_too_long".to_string())
    });
    let client = tokio::net::UnixStream::connect(&sock).await.unwrap();
    let (r, _w) = client.into_split();
    let mut reader = BufReader::new(r);
    let _ = read_frame_or_server_err(&mut reader, 4096, srv, "bootstrap grant").await;
}

#[tokio::test(flavor = "current_thread")]
async fn platform_worker_launcher_runs_launch_verifier_on_blocking_thread() {
    let dir = std::env::temp_dir().join(format!("rd_ipc_spawn_blk_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let release = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let entered_v = Arc::clone(&entered);
    let release_v = Arc::clone(&release);

    let launcher = PlatformWorkerLauncher::new(
        dir.clone(),
        Arc::new(move || {
            entered_v.store(true, std::sync::atomic::Ordering::Release);
            let deadline = Instant::now() + Duration::from_secs(2);
            while !release_v.load(std::sync::atomic::Ordering::Acquire) {
                assert!(
                    Instant::now() < deadline,
                    "tokio executor tick stalled while waiting on launch_verifier"
                );
                std::thread::sleep(Duration::from_millis(5));
            }
            Err("blocking_verify_done".to_string())
        }),
        Arc::new(Vec::new),
    );

    let (tx, _rx) = mpsc::unbounded_channel();
    let launch_fut = launcher.start_worker(1, tx);
    let release_task = Arc::clone(&release);
    let entered_task = Arc::clone(&entered);

    let releaser = tokio::spawn(async move {
        while !entered_task.load(std::sync::atomic::Ordering::Acquire) {
            tokio::task::yield_now().await;
        }
        // Running on the single-threaded runtime: reaching here proves `launch_verifier`
        // is running inside `spawn_blocking` rather than blocking the async executor thread.
        release_task.store(true, std::sync::atomic::Ordering::Release);
    });

    let (res, rel_res) = tokio::join!(launch_fut, releaser);
    rel_res.unwrap();
    assert_eq!(res.unwrap_err(), "blocking_verify_done");
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn responsible_app_verification_panic_fails_closed_instead_of_falling_back() {
    struct PanickingResponsibleAppVerifier;
    impl MacosResponsibleAppVerifier for PanickingResponsibleAppVerifier {
        fn verify_app(
            &self,
            _app_path: &Path,
            _expected_bundle_id: &str,
            _expected_team_id: &str,
            _expected_designated_requirement: &str,
        ) -> Result<(), String> {
            panic!("simulated_responsible_app_verifier_panic");
        }
    }

    let dir = std::env::temp_dir().join(format!("rd_ipc_resp_panic_{}", Uuid::new_v4()));
    let app_dir = dir.join("IMCodesAid.app");
    let exec_dir = app_dir.join("Contents").join("MacOS");
    fs::create_dir_all(&exec_dir).unwrap();
    fs::write(exec_dir.join(MACOS_AIDESK_EXECUTABLE), b"stub").unwrap();
    let exe = dir.join("imcodes-remote-desktop-worker");
    fs::write(&exe, b"worker").unwrap();

    let verifier: Arc<dyn MacosResponsibleAppVerifier> =
        Arc::new(PanickingResponsibleAppVerifier);
    let err = resolve_responsible_app_for_launch(&exe, &app_dir, verifier.clone())
        .await
        .unwrap_err();
    assert_eq!(
        err,
        "macos_remote_desktop_responsible_app_verification_task_failed"
    );

    // Contrast: genuinely missing responsible app returns Ok((..., Err("...unavailable"))),
    // so plan_macos_worker_launch still falls back to direct worker launch.
    let missing_app = dir.join("MissingAid.app");
    let (canon_dir, res) =
        resolve_responsible_app_for_launch(&exe, &missing_app, verifier)
            .await
            .expect("missing app should not return JoinError");
    assert!(canon_dir.is_none());
    assert_eq!(
        res.as_deref().unwrap_err(),
        "macos_remote_desktop_responsible_app_unavailable"
    );
    let spec = plan_macos_worker_launch(
        &exe,
        &MacosLaunchSessionContext::NonRoot {
            uid: 501,
            audit_session_id: 100001,
        },
        canon_dir.as_deref(),
        res,
        &[],
    )
    .unwrap();
    assert_eq!(spec.program, exe.as_os_str());

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn builds_macos_one_shot_commands_for_aqua_and_rejects_global_bootstrap() {
    let exe = Path::new("/usr/local/bin/imcodes-remote-desktop-worker");
    let (prog1, args1) = build_macos_one_shot_command(
        exe,
        "--imcodes-readiness-v1",
        &MacosLaunchSessionContext::NonRoot {
            uid: 501,
            audit_session_id: 100001,
        },
    )
    .unwrap();
    assert_eq!(prog1, exe.as_os_str());
    assert_eq!(args1, vec![OsString::from("--imcodes-readiness-v1")]);

    let (prog2, args2) = build_macos_one_shot_command(
        exe,
        "--imcodes-perform-auto-unlock-v1",
        &MacosLaunchSessionContext::RootAquaUser(MacosAquaUserSession {
            name: "k".to_string(),
            uid: 501,
            gid: 20,
            home: "/Users/k".to_string(),
            temp_dir: "/var/folders/xx/T".to_string(),
            audit_session_id: 100001,
        }),
    )
    .unwrap();
    assert_eq!(prog2, OsString::from(MACOS_LAUNCHCTL_PATH));
    assert!(args2.contains(&OsString::from("--imcodes-perform-auto-unlock-v1")));
    assert!(args2.contains(&OsString::from("501")));

    let err = build_macos_one_shot_command(
        exe,
        "--imcodes-perform-auto-unlock-v1",
        &MacosLaunchSessionContext::GlobalBootstrap {
            uid: 0,
            audit_session_id: 100,
            pid_version: 1,
            session_type: MacosGraphicalSessionType::LoginWindow,
        },
    )
    .unwrap_err();
    assert_eq!(err, "auto_unlock_session_inactive");
}
