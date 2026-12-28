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
async fn jsonl_framing_rejects_oversized_and_control_chars() {
    let mut huge = "a".repeat(REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES);
    huge.push('\n');
    let mut cursor = std::io::Cursor::new(huge.into_bytes());
    let err = read_bounded_jsonl_line(&mut cursor, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES)
        .await
        .unwrap_err();
    assert_eq!(err, "ipc_frame_too_large");

    let with_nul = b"{\"ok\":true\0}\n".to_vec();
    let mut cursor2 = std::io::Cursor::new(with_nul);
    let err2 = read_bounded_jsonl_line(&mut cursor2, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES)
        .await
        .unwrap_err();
    assert_eq!(err2, "ipc_forbidden_control_char");

    let crlf = b"{\"type\":\"ping\"}\r\n".to_vec();
    let mut cursor3 = std::io::Cursor::new(crlf);
    assert_eq!(
        read_bounded_jsonl_line(&mut cursor3, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES)
            .await
            .unwrap(),
        Some("{\"type\":\"ping\"}".to_string())
    );

    let large_val = json!({ "s": "x".repeat(REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES) });
    assert_eq!(
        frame_jsonl(&large_val, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES).unwrap_err(),
        "jsonl_frame_too_large"
    );
}

#[test]
fn worker_core_tracks_generation_capability_and_watchdogs() {
    let nonce = generate_nonce_b64url();
    assert_eq!(nonce.len(), 43);
    assert_eq!(
        windows_pipe_path("abc"),
        r"\\.\pipe\imcodes-remote-desktop-abc"
    );

    let mut core = RemoteDesktopWorkerCore::new(
        Duration::from_millis(50),
        Duration::from_millis(50),
        Duration::from_millis(50),
    );
    let now = Instant::now();
    let prep = sample_prepare("sess_1", "control", 1);
    let rewritten = core.track_command(&prep, 10, Some(4242), now).unwrap();
    assert_eq!(rewritten["daemonGeneration"], 1);
    assert!(core.has_active_sessions());

    // Lease with wrong capability is rejected
    let bad_lease = json!({
        "type": "remote_desktop.lease",
        "requestId": "req_2",
        "sessionId": "sess_1",
        "capability": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "leaseExpiresAt": 9_999_999_999_999u64,
        "daemonGeneration": 99,
        "mode": "control",
        "inputEpoch": 1
    });
    assert_eq!(
        core.track_command(&bad_lease, 10, Some(4242), now).unwrap_err(),
        "capability_mismatch"
    );

    // Spoofed worker answer for wrong capability is ignored
    let spoof_answer = json!({
        "type": "remote_desktop.answer",
        "requestId": "req_1",
        "sessionId": "sess_1",
        "capability": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "sdp": "v=0"
    })
    .to_string();
    assert!(matches!(
        core.push_inbound_line(&spoof_answer, Some(&nonce)),
        WorkerInboundOutcome::Ignore
    ));

    // Watchdog expires cleanly after prepare_ready_timeout
    let expired = core.collect_expired_watchdogs(now + Duration::from_millis(60));
    assert_eq!(expired.len(), 1);
    assert_eq!(expired[0].terminal["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
    assert!(!core.has_active_sessions());

    // Crash event validates nonce before propagating
    let crash_line = json!({
        "type": REMOTE_DESKTOP_WORKER_CRASH_TYPE,
        "ipcVersion": 1,
        "nonce": nonce,
        "pid": 4242,
        "exceptionCode": 3221225477u64,
        "module": "worker.exe",
        "moduleOffset": 4096
    })
    .to_string();
    assert!(matches!(
        core.push_inbound_line(&crash_line, Some(&nonce)),
        WorkerInboundOutcome::Crash(c) if c.pid == 4242 && c.module == "worker.exe"
    ));

    // Internal worker_diag event validates nonce and never forwards over server WS
    let diag_bad_nonce = json!({
        "type": REMOTE_DESKTOP_WORKER_DIAG_TYPE,
        "ipcVersion": 1,
        "nonce": "wrong-nonce",
        "sessionId": "sid-1",
        "event": "peer_connection_state",
        "detail": "failed"
    })
    .to_string();
    assert!(matches!(
        core.push_inbound_line(&diag_bad_nonce, Some(&nonce)),
        WorkerInboundOutcome::Ignore
    ));

    let diag_ok = json!({
        "type": REMOTE_DESKTOP_WORKER_DIAG_TYPE,
        "ipcVersion": 1,
        "nonce": nonce,
        "sessionId": "sid-1",
        "event": "media_stall_warning",
        "detail": "stallMs=8500;Bearer secret_tok_999\nline2",
        "capability": "0123456789abcdef0123456789abcdef0123456789a",
        "stallMs": 8500u64,
        "source": "transport.media_stall"
    })
    .to_string();
    match core.push_inbound_line(&diag_ok, Some(&nonce)) {
        WorkerInboundOutcome::Diag(d) => {
            assert_eq!(d.event, "media_stall_warning");
            assert_eq!(d.session_id.as_deref(), Some("sid-1"));
            let detail = d.detail.expect("detail");
            assert!(!detail.contains("secret_tok_999"));
            assert!(!detail.contains('\n'));
            assert_eq!(d.fields["stallMs"], 8500);
            assert!(d.fields.get("capability").is_none());
        }
        other => panic!("expected Diag, got {other:?}"),
    }
}

#[test]
fn default_watchdog_timeouts_accommodate_cold_start_within_negotiation_budget() {
    assert_eq!(DEFAULT_PREPARE_READY_TIMEOUT_MS, 115_000);
    assert_eq!(DEFAULT_OFFER_ANSWER_TIMEOUT_MS, 110_000);
    assert_eq!(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS, 118_000);
    assert_eq!(DEFAULT_CONNECT_TIMEOUT_MS, 60_000);
    assert_eq!(DEFAULT_MACOS_HELLO_TIMEOUT_MS, 30_000);
    assert!(DEFAULT_PREPARE_READY_TIMEOUT_MS >= 110_000);
    assert!(DEFAULT_OFFER_ANSWER_TIMEOUT_MS >= 100_000);
    assert!(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS < 120_000);
    assert!(DEFAULT_PREPARE_READY_TIMEOUT_MS < DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS);
    assert!(DEFAULT_OFFER_ANSWER_TIMEOUT_MS < DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS);
    assert!(DEFAULT_CONNECT_TIMEOUT_MS + DEFAULT_MACOS_HELLO_TIMEOUT_MS <= 120_000);

    let nonce = generate_nonce_b64url();
    let mut core = RemoteDesktopWorkerCore::new_with_initial_budget(
        Duration::from_millis(DEFAULT_PREPARE_READY_TIMEOUT_MS),
        Duration::from_millis(DEFAULT_OFFER_ANSWER_TIMEOUT_MS),
        Duration::from_millis(DEFAULT_DISCONNECT_GRACE_MS),
        Duration::from_millis(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS),
    );
    let t0 = Instant::now();

    // 1. Cold worker in Preparing survives past the legacy 15s and 45s bounds up to 115s-1ms.
    let prep_cold = sample_prepare("sess_cold", "control", 1);
    core.track_command_with_received_at(&prep_cold, 1, Some(1001), t0, Some(t0))
        .unwrap();
    assert!(core
        .collect_expired_watchdogs(t0 + Duration::from_millis(15_001))
        .is_empty());
    assert!(core
        .collect_expired_watchdogs(t0 + Duration::from_millis(45_001))
        .is_empty());
    assert!(core
        .collect_expired_watchdogs(t0 + Duration::from_millis(90_000))
        .is_empty());
    assert!(core
        .collect_expired_watchdogs(t0 + Duration::from_millis(DEFAULT_PREPARE_READY_TIMEOUT_MS - 1))
        .is_empty());

    // True wedged Preparing worker expires cleanly at DEFAULT_PREPARE_READY_TIMEOUT_MS (115s).
    let expired_prep =
        core.collect_expired_watchdogs(t0 + Duration::from_millis(DEFAULT_PREPARE_READY_TIMEOUT_MS));
    assert_eq!(expired_prep.len(), 1);
    assert_eq!(expired_prep[0].session_id, "sess_cold");
    assert_eq!(expired_prep[0].terminal["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
    assert!(!core.has_active_sessions());

    // 2. Cold start takes 50s (> legacy 45s) to spawn/handshake, then OFFER stalls: initial OFFER deadline
    //    MUST survive >45s and be capped at the 118s monotonic budget from PREPARE receipt (NOT 50s + 110s = 160s).
    let t_recv_12 = t0 + Duration::from_secs(200);
    let t_start_12 = t_recv_12 + Duration::from_secs(50);
    let prep_12 = sample_prepare("sess_12s", "control", 2);
    core.track_command_with_received_at(&prep_12, 2, Some(1002), t_start_12, Some(t_recv_12))
        .unwrap();
    let mode_12 = json!({
        "type": REMOTE_DESKTOP_MSG_MODE_STATE,
        "requestId": "req_1",
        "sessionId": "sess_12s",
        "capability": prep_12["capability"],
        "mode": "control",
        "inputEpoch": 1,
        "reason": "initial"
    })
    .to_string();
    assert!(matches!(
        core.push_inbound_line(&mode_12, Some(&nonce)),
        WorkerInboundOutcome::Forward(_)
    ));
    let offer_12 = json!({
        "type": REMOTE_DESKTOP_MSG_OFFER,
        "requestId": "req_offer_12",
        "sessionId": "sess_12s",
        "capability": prep_12["capability"],
        "sdp": "v=0"
    });
    core.track_command(&offer_12, 2, Some(1002), t_start_12)
        .unwrap();
    assert!(core
        .collect_expired_watchdogs(t_recv_12 + Duration::from_millis(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS - 1))
        .is_empty());
    let expired_12 = core.collect_expired_watchdogs(
        t_recv_12 + Duration::from_millis(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS),
    );
    assert_eq!(expired_12.len(), 1);
    assert_eq!(expired_12[0].session_id, "sess_12s");

    // 3. Cold MODE_STATE arrives at 70s, followed by stalled OFFER at 70s: expires at 118s (70s+48s), NOT 180s.
    let t_recv_22 = t0 + Duration::from_secs(400);
    let prep_22 = sample_prepare("sess_22s", "control", 3);
    core.track_command_with_received_at(&prep_22, 3, Some(1003), t_recv_22, Some(t_recv_22))
        .unwrap();
    let mode_22 = json!({
        "type": REMOTE_DESKTOP_MSG_MODE_STATE,
        "requestId": "req_1",
        "sessionId": "sess_22s",
        "capability": prep_22["capability"],
        "mode": "control",
        "inputEpoch": 1,
        "reason": "initial"
    })
    .to_string();
    assert!(matches!(
        core.push_inbound_line(&mode_22, Some(&nonce)),
        WorkerInboundOutcome::Forward(_)
    ));
    let t_offer_22 = t_recv_22 + Duration::from_secs(70);
    let offer_22 = json!({
        "type": REMOTE_DESKTOP_MSG_OFFER,
        "requestId": "req_offer_22",
        "sessionId": "sess_22s",
        "capability": prep_22["capability"],
        "sdp": "v=0"
    });
    core.track_command(&offer_22, 3, Some(1003), t_offer_22)
        .unwrap();
    assert!(core
        .collect_expired_watchdogs(t_recv_22 + Duration::from_millis(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS - 1))
        .is_empty());
    let expired_22 = core.collect_expired_watchdogs(
        t_recv_22 + Duration::from_millis(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS),
    );
    assert_eq!(expired_22.len(), 1);
    assert_eq!(expired_22[0].session_id, "sess_22s");

    // 4. Slow cold start succeeds at 90s inside 118s, and subsequent post-connected ICE restart receives
    //    its full independent DEFAULT_OFFER_ANSWER_TIMEOUT_MS (110s) window.
    let t_recv_ok = t0 + Duration::from_secs(600);
    let t_start_ok = t_recv_ok + Duration::from_secs(50);
    let prep_ok = sample_prepare("sess_ok", "control", 4);
    core.track_command_with_received_at(&prep_ok, 4, Some(1004), t_start_ok, Some(t_recv_ok))
        .unwrap();
    let mode_ok = json!({
        "type": REMOTE_DESKTOP_MSG_MODE_STATE,
        "requestId": "req_1",
        "sessionId": "sess_ok",
        "capability": prep_ok["capability"],
        "mode": "control",
        "inputEpoch": 1,
        "reason": "initial"
    })
    .to_string();
    assert!(matches!(
        core.push_inbound_line(&mode_ok, Some(&nonce)),
        WorkerInboundOutcome::Forward(_)
    ));
    let t_offer_ok = t_recv_ok + Duration::from_secs(90);
    let offer_ok = json!({
        "type": REMOTE_DESKTOP_MSG_OFFER,
        "requestId": "req_offer_ok",
        "sessionId": "sess_ok",
        "capability": prep_ok["capability"],
        "sdp": "v=0"
    });
    core.track_command(&offer_ok, 4, Some(1004), t_offer_ok).unwrap();
    let answer_ok = json!({
        "type": REMOTE_DESKTOP_MSG_ANSWER,
        "requestId": "req_offer_ok",
        "sessionId": "sess_ok",
        "capability": prep_ok["capability"],
        "sdp": "v=0"
    })
    .to_string();
    assert!(matches!(
        core.push_inbound_line(&answer_ok, Some(&nonce)),
        WorkerInboundOutcome::Forward(_)
    ));
    assert!(core
        .collect_expired_watchdogs(t_recv_ok + Duration::from_secs(180))
        .is_empty());

    // Post-connected ICE restart at +200s gets full 110s window (NOT clamped to initial 118s budget).
    let t_ice_restart = t_recv_ok + Duration::from_secs(200);
    let ice_offer = json!({
        "type": REMOTE_DESKTOP_MSG_OFFER,
        "requestId": "req_ice_restart",
        "sessionId": "sess_ok",
        "capability": prep_ok["capability"],
        "sdp": "v=0"
    });
    core.track_command(&ice_offer, 4, Some(1004), t_ice_restart)
        .unwrap();
    assert!(core
        .collect_expired_watchdogs(
            t_ice_restart + Duration::from_millis(DEFAULT_OFFER_ANSWER_TIMEOUT_MS - 1)
        )
        .is_empty());
    let expired_ice = core.collect_expired_watchdogs(
        t_ice_restart + Duration::from_millis(DEFAULT_OFFER_ANSWER_TIMEOUT_MS),
    );
    assert_eq!(expired_ice.len(), 1);
    assert_eq!(expired_ice[0].session_id, "sess_ok");
    assert_eq!(expired_ice[0].terminal["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);

    // 5. Initial OFFER arriving after initial_negotiation_deadline retains stopping tracking
    //    with a bounded stop-ack deadline and converts worker TERMINAL into SilentCleanup.
    let t_late_recv = t0 + Duration::from_secs(900);
    let prep_late = sample_prepare("sess_late_offer", "control", 5);
    core.track_command_with_received_at(
        &prep_late,
        5,
        Some(1005),
        t_late_recv,
        Some(t_late_recv),
    )
    .unwrap();
    let mode_late = json!({
        "type": REMOTE_DESKTOP_MSG_MODE_STATE,
        "requestId": "req_1",
        "sessionId": "sess_late_offer",
        "capability": prep_late["capability"],
        "mode": "control",
        "inputEpoch": 1,
        "reason": "initial"
    })
    .to_string();
    assert!(matches!(
        core.push_inbound_line(&mode_late, Some(&nonce)),
        WorkerInboundOutcome::Forward(_)
    ));
    let late_offer = json!({
        "type": REMOTE_DESKTOP_MSG_OFFER,
        "requestId": "req_late",
        "sessionId": "sess_late_offer",
        "capability": prep_late["capability"],
        "sdp": "v=0"
    });
    assert_eq!(
        core.track_command(
            &late_offer,
            5,
            Some(1005),
            t_late_recv + Duration::from_millis(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS),
        )
        .unwrap_err(),
        "initial_negotiation_budget_exceeded"
    );
    assert!(core.has_active_sessions());
    assert!(core.build_stop_command_for_session("sess_late_offer").is_some());
    let term_late = json!({
        "type": REMOTE_DESKTOP_MSG_TERMINAL,
        "requestId": "req_1",
        "sessionId": "sess_late_offer",
        "capability": prep_late["capability"],
        "reason": "stopped_by_controller"
    })
    .to_string();
    assert!(matches!(
        core.push_inbound_line(&term_late, Some(&nonce)),
        WorkerInboundOutcome::SilentCleanup
    ));
    assert!(!core.has_active_sessions());

    // 6. Reverse order: initial OFFER expires while stage is still Preparing (before MODE_STATE
    //    arrives). Late MODE_STATE, ANSWER, STATUS, and ICE must NOT clear stop-ack deadline or
    //    forward upstream; queued non-teardown commands return session_stopping_terminal_emitted;
    //    and wedged STOP expires via watchdog with suppress_terminal = true.
    let t_rev_recv = t0 + Duration::from_secs(600);
    let prep_rev = sample_prepare("sess_rev_offer", "control", 6);
    core.track_command_with_received_at(
        &prep_rev,
        6,
        Some(1006),
        t_rev_recv,
        Some(t_rev_recv),
    )
    .unwrap();
    let rev_offer_ts = t_rev_recv + Duration::from_millis(DEFAULT_INITIAL_NEGOTIATION_BUDGET_MS);
    let rev_offer = json!({
        "type": REMOTE_DESKTOP_MSG_OFFER,
        "requestId": "req_rev",
        "sessionId": "sess_rev_offer",
        "capability": prep_rev["capability"],
        "sdp": "v=0"
    });
    assert_eq!(
        core.track_command(&rev_offer, 6, Some(1006), rev_offer_ts)
            .unwrap_err(),
        "initial_negotiation_budget_exceeded"
    );
    let late_mode_rev = json!({
        "type": REMOTE_DESKTOP_MSG_MODE_STATE,
        "requestId": "req_1",
        "sessionId": "sess_rev_offer",
        "capability": prep_rev["capability"],
        "mode": "control",
        "inputEpoch": 1,
        "reason": "initial"
    })
    .to_string();
    assert!(matches!(
        core.push_inbound_line(&late_mode_rev, Some(&nonce)),
        WorkerInboundOutcome::Ignore
    ));
    let late_ans_rev = json!({
        "type": REMOTE_DESKTOP_MSG_ANSWER,
        "requestId": "req_rev",
        "sessionId": "sess_rev_offer",
        "capability": prep_rev["capability"],
        "sdp": "v=0"
    })
    .to_string();
    assert!(matches!(
        core.push_inbound_line(&late_ans_rev, Some(&nonce)),
        WorkerInboundOutcome::Ignore
    ));
    let queued_ice_rev = json!({
        "type": crate::remote_desktop::REMOTE_DESKTOP_MSG_ICE,
        "requestId": "req_ice_rev",
        "sessionId": "sess_rev_offer",
        "capability": prep_rev["capability"],
        "candidate": "candidate:1",
        "mid": "0"
    });
    assert_eq!(
        core.track_command(&queued_ice_rev, 6, Some(1006), rev_offer_ts)
            .unwrap_err(),
        "session_stopping_terminal_emitted"
    );
    let queued_lease_rev = json!({
        "type": REMOTE_DESKTOP_MSG_LEASE,
        "requestId": "req_lease_rev",
        "sessionId": "sess_rev_offer",
        "capability": prep_rev["capability"],
        "leaseExpiresAt": 9_999_999_999_000_u64,
        "daemonGeneration": 1,
        "mode": "control",
        "inputEpoch": 1
    });
    assert_eq!(
        core.track_command(&queued_lease_rev, 6, Some(1006), rev_offer_ts)
            .unwrap_err(),
        "session_stopping_terminal_emitted"
    );
    let expected_stop_ack = rev_offer_ts + Duration::from_secs(2);
    assert!(core
        .collect_expired_watchdogs(expected_stop_ack - Duration::from_millis(1))
        .is_empty());
    let expired_rev = core.collect_expired_watchdogs(expected_stop_ack);
    assert_eq!(expired_rev.len(), 1);
    assert_eq!(expired_rev[0].session_id, "sess_rev_offer");
    assert!(expired_rev[0].suppress_terminal);
    assert_eq!(
        core.track_command(&queued_ice_rev, 6, Some(1006), expected_stop_ack)
            .unwrap_err(),
        "session_stopping_terminal_emitted"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn uds_raw_and_macos_envelope_roundtrip_and_symlink_safety() {
    use std::os::unix::fs::symlink;

    let short_dir = ShortUdsTestDir::new(16);
    let short_base = short_dir.path().to_path_buf();

    // Symlinked dir refused
    let link_dir = short_base.join("symlink_dir");
    symlink(&short_base, &link_dir).unwrap();
    assert!(create_secure_uds_listener(&link_dir, "a.sock").is_err());

    // Raw UDS JSONL handshake
    let raw_dir = short_base.join("raw");
    let (raw_sock, raw_listener) = create_secure_uds_listener(&raw_dir, "raw.sock").unwrap();
    let nonce = generate_nonce_b64url();
    let nonce_client = nonce.clone();
    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();

    let srv_task = tokio::spawn(async move {
        accept_uds_worker(
            raw_listener,
            IpcMode::RawWorkerJsonl {
                expected_nonce: nonce,
            },
            1,
            Duration::from_secs(2),
            Duration::from_secs(2),
            ev_tx,
        )
        .await
    });

    let mut client = tokio::net::UnixStream::connect(&raw_sock).await.unwrap();
    let hello = frame_jsonl(
        &json!({
            "type": REMOTE_DESKTOP_WORKER_HELLO_TYPE,
            "ipcVersion": 1,
            "nonce": nonce_client,
            "pid": 12345
        }),
        REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES,
    )
    .unwrap();
    client.write_all(&hello).await.unwrap();
    client.flush().await.unwrap();

    let handle = srv_task.await.unwrap().unwrap();
    assert_eq!(handle.worker_pid, Some(12345));
    handle.send(sample_prepare("s_raw", "view", 0)).unwrap();

    let (cread, mut cwrite) = client.into_split();
    let mut creader = BufReader::new(cread);
    let got_cmd = read_bounded_jsonl_line(&mut creader, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES)
        .await
        .unwrap()
        .unwrap();
    let parsed_cmd: Value = serde_json::from_str(&got_cmd).unwrap();
    assert_eq!(parsed_cmd["type"], "remote_desktop.prepare");

    cwrite
        .write_all(
            &frame_jsonl(
                &json!({
                    "type": "remote_desktop.answer",
                    "requestId": "req_1",
                    "sessionId": "s_raw",
                    "capability": sample_capability(),
                    "sdp": "v=0"
                }),
                REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
    match ev_rx.recv().await.unwrap() {
        WorkerEvent::Line(line) => {
            let v: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(v["type"], "remote_desktop.answer");
        }
        WorkerEvent::Disconnected(e) => panic!("unexpected disconnect: {e}"),
    }

    // macOS envelope UDS mode
    let mac_dir = short_base.join("mac");
    let (mac_sock, mac_listener) = create_secure_uds_listener(&mac_dir, "mac.sock").unwrap();
    let uid = unsafe { libc::geteuid() };
    let (mac_ev_tx, mut mac_ev_rx) = mpsc::unbounded_channel();
    let chal = generate_nonce_b64url();
    assert_eq!(chal.len(), 43);
    let mac_ev_tx_chal = chal.clone();
    let mac_srv = tokio::spawn(async move {
        accept_uds_worker(
            mac_listener,
            IpcMode::MacosEnvelope {
                uid,
                audit_session_id: Some(1),
                pid_version: Some(1),
                session_type: MacosGraphicalSessionType::Aqua,
                expected_generation: Some(7),
                expected_challenge: Some(mac_ev_tx_chal),
                send_authenticated: true,
                require_graphical_readiness: false,
                unlock_dir: None,
            },
            2,
            Duration::from_secs(2),
            Duration::from_secs(2),
            mac_ev_tx,
        )
        .await
    });

    let mclient = tokio::net::UnixStream::connect(&mac_sock).await.unwrap();
    let (mread, mut mwrite) = mclient.into_split();
    let mut mreader = BufReader::new(mread);
    mwrite
        .write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_HELLO,
                    "ipcVersion": 1,
                    "workerGeneration": 7,
                    "challenge": chal
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
    let auth_line = read_bounded_jsonl_line(&mut mreader, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();
    let auth_val: Value = serde_json::from_str(&auth_line).unwrap();
    assert_eq!(auth_val["type"], MACOS_IPC_MSG_AUTHENTICATED);
    assert_eq!(auth_val["launchChallenge"], chal);
    let actual_asid = auth_val["auditSessionId"].as_u64().unwrap();
    let actual_pv = auth_val["pidVersion"].as_u64().unwrap();
    assert!(actual_asid > 0);
    assert!(actual_pv > 0);
    let expected_auth_prefix = format!(
        "{{\"type\":\"{}\",\"ipcVersion\":1,\"workerGeneration\":7,\"uid\":{uid},\"auditSessionId\":{actual_asid},\"pidVersion\":{actual_pv},\"sessionType\":\"Aqua\",\"launchChallenge\":\"{chal}\"}}",
        MACOS_IPC_MSG_AUTHENTICATED
    );
    assert_eq!(auth_line, expected_auth_prefix);

    let mac_handle = mac_srv.await.unwrap().unwrap();
    mac_handle.send(sample_prepare("s_mac", "view", 0)).unwrap();
    let host_cmd_line =
        read_bounded_jsonl_line(&mut mreader, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap();
    let expected_host_prefix = format!(
        "{{\"type\":\"{}\",\"ipcVersion\":1,\"workerGeneration\":7,\"command\":{{",
        MACOS_IPC_MSG_HOST_COMMAND
    );
    assert!(
        host_cmd_line.starts_with(&expected_host_prefix) && host_cmd_line.ends_with("}}"),
        "host_command wire key order mismatch: {host_cmd_line}"
    );
    let host_cmd_val: Value = serde_json::from_str(&host_cmd_line).unwrap();
    assert_eq!(host_cmd_val["type"], MACOS_IPC_MSG_HOST_COMMAND);
    assert_eq!(host_cmd_val["workerGeneration"], 7);
    assert_eq!(host_cmd_val["command"]["sessionId"], "s_mac");

    // Privacy proxy request answered cleanly without hanging
    mwrite
        .write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_PRIVACY_REQUEST,
                    "ipcVersion": 1,
                    "workerGeneration": 7,
                    "requestId": 11,
                    "shield": true
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
    let priv_line =
        read_bounded_jsonl_line(&mut mreader, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap();
    assert_eq!(
        priv_line,
        format!(
            "{{\"type\":\"{}\",\"ipcVersion\":1,\"workerGeneration\":7,\"requestId\":11,\"shielded\":true,\"inputReleased\":true,\"realFrameGeneration\":0}}",
            MACOS_IPC_MSG_PRIVACY_REPLY
        )
    );
    let priv_val: Value = serde_json::from_str(&priv_line).unwrap();
    assert_eq!(priv_val["type"], MACOS_IPC_MSG_PRIVACY_REPLY);
    assert_eq!(priv_val["shielded"], true);

    // Unwrapped worker_message
    mwrite
        .write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_WORKER_MESSAGE,
                    "ipcVersion": 1,
                    "workerGeneration": 7,
                    "message": {
                        "type": "remote_desktop.answer",
                        "requestId": "req_1",
                        "sessionId": "s_mac",
                        "capability": sample_capability(),
                        "sdp": "v=0"
                    }
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
    match mac_ev_rx.recv().await.unwrap() {
        WorkerEvent::Line(txt) => {
            let inner: Value = serde_json::from_str(&txt).unwrap();
            assert_eq!(inner["sessionId"], "s_mac");
        }
        other => panic!("unexpected event: {:?}", matches!(other, WorkerEvent::Line(_))),
    }

    let _ = fs::remove_dir_all(&short_base);
}

#[cfg(unix)]
#[tokio::test]
async fn linux_stdio_worker_streams_jsonl_and_kills_on_drop() {
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("rd_stdio_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let script = dir.join("fake-linux-worker.sh");
    fs::write(
        &script,
        "#!/bin/sh\nread line\nprintf '{\"type\":\"remote_desktop.answer\",\"requestId\":\"req_1\",\"sessionId\":\"s1\",\"capability\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"sdp\":\"v=0\"}\\n'\n",
    )
    .unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
    let handle = spawn_linux_stdio_worker(&script, 1, ev_tx).await.unwrap();
    handle.send(sample_prepare("s1", "view", 0)).unwrap();

    match tokio::time::timeout(Duration::from_secs(3), ev_rx.recv())
        .await
        .unwrap()
        .unwrap()
    {
        WorkerEvent::Line(line) => {
            let v: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(v["type"], "remote_desktop.answer");
        }
        WorkerEvent::Disconnected(e) => panic!("unexpected disconnect: {e}"),
    }
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn linux_stdio_worker_unlock_secret_ipc_replies_and_never_forwards() {
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("rd_linux_unlock_{}", Uuid::new_v4()));
    let unlock_dir = dir.join(MACOS_UNLOCK_SECRET_DIR);
    fs::create_dir_all(&dir).unwrap();
    let secret = "S3cr3t!Pass_#1";
    let expected_b64 = URL_SAFE_NO_PAD.encode(secret.as_bytes());
    assert!(store_macos_unlock_secret(&unlock_dir, secret));

    let capture_file = dir.join("replies.jsonl");
    let script = dir.join("fake-linux-unlock-worker.sh");
    fs::write(
        &script,
        format!(
            "#!/bin/sh\n\
printf '{{\"type\":\"worker.unlock_secret.request\",\"requestId\":1,\"reveal\":false}}\\n'\n\
IFS= read -r r1\n\
printf '%s\\n' \"$r1\" >> '{cap}'\n\
printf '{{\"type\":\"worker.unlock_secret.request\",\"requestId\":2,\"reveal\":true}}\\n'\n\
IFS= read -r r2\n\
printf '%s\\n' \"$r2\" >> '{cap}'\n\
printf '{{\"type\":\"worker.unlock_secret.request\",\"requestId\":3,\"reveal\":\"bad\"}}\\n'\n\
printf '{{\"type\":\"worker.unlock_secret.request\",\"requestId\":0,\"reveal\":true}}\\n'\n\
printf '{{\"type\":\"remote_desktop.answer\",\"requestId\":\"req_1\",\"sessionId\":\"s1\",\"capability\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"sdp\":\"v=0\"}}\\n'\n",
            cap = capture_file.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
    let _handle = spawn_linux_stdio_worker_with_unlock_dir(
        &script,
        1,
        ev_tx,
        &HashMap::new(),
        Some(unlock_dir.clone()),
    )
    .await
    .unwrap();

    match tokio::time::timeout(Duration::from_secs(3), ev_rx.recv())
        .await
        .unwrap()
        .unwrap()
    {
        WorkerEvent::Line(line) => {
            assert!(!line.contains(LINUX_IPC_MSG_UNLOCK_REQUEST));
            assert!(!line.contains(secret));
            assert!(!line.contains(&expected_b64));
            let v: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(v["type"], "remote_desktop.answer");
        }
        WorkerEvent::Disconnected(e) => panic!("unexpected disconnect: {e}"),
    }

    let captured = fs::read_to_string(&capture_file).unwrap();
    let lines: Vec<&str> = captured.lines().collect();
    assert_eq!(lines.len(), 2);
    let r1: Value = serde_json::from_str(lines[0]).unwrap();
    assert_eq!(r1["type"], LINUX_IPC_MSG_UNLOCK_REPLY);
    assert_eq!(r1["requestId"], 1);
    assert_eq!(r1["configured"], true);
    assert_eq!(r1["secret"], "");
    let r2: Value = serde_json::from_str(lines[1]).unwrap();
    assert_eq!(r2["type"], LINUX_IPC_MSG_UNLOCK_REPLY);
    assert_eq!(r2["requestId"], 2);
    assert_eq!(r2["configured"], true);
    assert_eq!(r2["secret"], expected_b64);

    // Unconfigured / None unlock_dir replies configured=false with empty secret.
    let capture_empty = dir.join("replies-empty.jsonl");
    let script_empty = dir.join("fake-linux-unlock-empty.sh");
    fs::write(
        &script_empty,
        format!(
            "#!/bin/sh\n\
printf '{{\"type\":\"worker.unlock_secret.request\",\"requestId\":7,\"reveal\":true}}\\n'\n\
IFS= read -r r1\n\
printf '%s\\n' \"$r1\" >> '{cap}'\n\
printf '{{\"type\":\"remote_desktop.answer\",\"requestId\":\"req_2\",\"sessionId\":\"s2\",\"capability\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"sdp\":\"v=0\"}}\\n'\n",
            cap = capture_empty.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&script_empty, fs::Permissions::from_mode(0o755)).unwrap();

    let (ev_tx2, mut ev_rx2) = mpsc::unbounded_channel();
    let _handle2 = spawn_linux_stdio_worker_with_unlock_dir(
        &script_empty,
        1,
        ev_tx2,
        &HashMap::new(),
        None,
    )
    .await
    .unwrap();
    match tokio::time::timeout(Duration::from_secs(3), ev_rx2.recv())
        .await
        .unwrap()
        .unwrap()
    {
        WorkerEvent::Line(line) => {
            let v: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(v["type"], "remote_desktop.answer");
        }
        WorkerEvent::Disconnected(e) => panic!("unexpected disconnect: {e}"),
    }
    let empty_reply: Value =
        serde_json::from_str(fs::read_to_string(&capture_empty).unwrap().trim()).unwrap();
    assert_eq!(empty_reply["type"], LINUX_IPC_MSG_UNLOCK_REPLY);
    assert_eq!(empty_reply["requestId"], 7);
    assert_eq!(empty_reply["configured"], false);
    assert_eq!(empty_reply["secret"], "");

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn platform_launcher_rechecks_trust_at_launch_and_refuses_spawn_when_unverified() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let dir = std::env::temp_dir().join(format!("rd_launch_trust_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let spawns = Arc::new(AtomicUsize::new(0));
    let spawns_cb = Arc::clone(&spawns);
    let launcher = PlatformWorkerLauncher::with_spawn_hook_for_test(
        dir.clone(),
        Arc::new(|| Err("remote_desktop_worker_trust_verification_failed".to_string())),
        Arc::new(Vec::new),
        Arc::new(move |_path| {
            spawns_cb.fetch_add(1, Ordering::AcqRel);
        }),
    );
    let (ev_tx, _ev_rx) = mpsc::unbounded_channel();
    let err = launcher.start_worker(1, ev_tx).await.unwrap_err();
    assert_eq!(err, "remote_desktop_worker_trust_verification_failed");
    assert_eq!(
        spawns.load(Ordering::Acquire),
        0,
        "unverified worker must never reach spawn"
    );
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn track_command_retains_session_on_teardown_until_terminal_and_rejects_mismatched_commands() {
    let mut core = RemoteDesktopWorkerCore::new(
        Duration::from_secs(5),
        Duration::from_secs(5),
        Duration::from_secs(5),
    );
    let now = Instant::now();
    core.track_command(&sample_prepare("sess_t", "control", 1), 1, None, now)
        .unwrap();
    assert!(core.has_active_sessions());

    // Rejected commands must fail without removing the live session.
    let bad_cap = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let bad_stop = json!({
        "type": REMOTE_DESKTOP_MSG_STOP,
        "requestId": "req_bad",
        "sessionId": "sess_t",
        "capability": bad_cap
    });
    assert_eq!(
        core.track_command(&bad_stop, 1, None, now).unwrap_err(),
        "capability_mismatch"
    );
    assert!(core.has_active_sessions());

    // Valid STOP marks stopping and retains session until worker confirms TERMINAL.
    let stop = json!({
        "type": REMOTE_DESKTOP_MSG_STOP,
        "requestId": "req_stop",
        "sessionId": "sess_t",
        "capability": sample_capability()
    });
    assert!(core.track_command(&stop, 1, None, now).is_ok());
    assert!(core.has_active_sessions());

    // Offer after STOP is rejected without erasing stopping session.
    let offer = json!({
        "type": REMOTE_DESKTOP_MSG_OFFER,
        "requestId": "req_offer",
        "sessionId": "sess_t",
        "capability": sample_capability(),
        "sdp": "v=0"
    });
    assert_eq!(
        core.track_command(&offer, 1, None, now).unwrap_err(),
        "session_stopping"
    );
    assert!(core.has_active_sessions());

    // Worker TERMINAL removes and forwards cleanly.
    let term = json!({
        "type": REMOTE_DESKTOP_MSG_TERMINAL,
        "requestId": "req_stop",
        "sessionId": "sess_t",
        "capability": sample_capability(),
        "reason": "stopped_by_controller"
    })
    .to_string();
    assert!(matches!(
        core.push_inbound_line(&term, None),
        WorkerInboundOutcome::Forward(v) if v["type"] == REMOTE_DESKTOP_MSG_TERMINAL
    ));
    assert!(!core.has_active_sessions());
}

#[test]
fn linux_display_and_audio_env_resolution_matches_node_host() {
    let dir = std::env::temp_dir().join(format!("rd_lin_env_{}", Uuid::new_v4()));
    let sock_dir = dir.join("X11-unix");
    let imcodes_dir = dir.join("imcodes");
    let systemd_dir = dir.join("systemd");
    let run_dir = dir.join("run");
    let run_user_dir = run_dir.join("user");
    fs::create_dir_all(&sock_dir).unwrap();
    fs::create_dir_all(&imcodes_dir).unwrap();
    fs::create_dir_all(&systemd_dir).unwrap();
    fs::create_dir_all(&run_user_dir).unwrap();

    // Socket files X0 (Xwayland login greeter), X98 (demo), X99 (managed)
    fs::write(sock_dir.join("X0"), b"").unwrap();
    fs::write(sock_dir.join("X98"), b"").unwrap();
    fs::write(sock_dir.join("X99"), b"").unwrap();
    let marker = imcodes_dir.join("desktop-display");
    let script = imcodes_dir.join("imcodes-desktop-session.sh");
    fs::write(&marker, ":99\n").unwrap();

    // Explicit DISPLAY is never overridden
    let explicit = HashMap::from([("DISPLAY".to_string(), ":7".to_string())]);
    let disp_opts = ResolveLinuxDisplayOptions {
        display_marker_path: Some(&marker),
        session_script_path: Some(&script),
    };
    assert_eq!(
        resolve_linux_worker_display_env_with(&explicit, &sock_dir, Some(&[99]), Some(&disp_opts))
            .get("DISPLAY")
            .map(String::as_str),
        Some(":7")
    );

    // Prefers accessible managed display (:99) over inaccessible :0 / accessible :98
    let empty = HashMap::new();
    let resolved_disp = resolve_linux_worker_display_env_with(
        &empty,
        &sock_dir,
        Some(&[98, 99]),
        Some(&disp_opts),
    );
    assert_eq!(resolved_disp.get("DISPLAY").map(String::as_str), Some(":99"));

    // Falls back to legacy session script when marker is missing
    fs::remove_file(&marker).unwrap();
    fs::write(&script, "#!/bin/sh\nexport DISPLAY=\":98\"\n").unwrap();
    let resolved_script = resolve_linux_worker_display_env_with(
        &empty,
        &sock_dir,
        Some(&[98, 99]),
        Some(&disp_opts),
    );
    assert_eq!(
        resolved_script.get("DISPLAY").map(String::as_str),
        Some(":98")
    );

    // Falls back to :99 when socket dir is missing
    let resolved_empty = resolve_linux_worker_display_env_with(
        &empty,
        &dir.join("missing-x11"),
        None,
        None,
    );
    assert_eq!(resolved_empty.get("DISPLAY").map(String::as_str), Some(":99"));

    // Managed audio env resolves uid/gid/home/socket when managed unit & display match
    fs::write(&marker, ":99\n").unwrap();
    let service_file = systemd_dir.join("imcodes-desktop-session.service");
    fs::write(
        &service_file,
        "[Unit]\nDescription=Desktop\n[Service]\nUser=desktopuser\nRuntimeDirectory=imcodes-desktop\n",
    )
    .unwrap();
    let passwd_file = dir.join("passwd");
    fs::write(
        &passwd_file,
        "root:x:0:0:root:/root:/bin/bash\ndesktopuser:x:1001:1002::/home/desktopuser:/bin/bash\n",
    )
    .unwrap();
    let audio_opts = ResolveLinuxAudioOptions {
        display_marker_path: Some(&marker),
        session_script_path: Some(&script),
        session_service_path: Some(&service_file),
        runtime_root_dir: Some(&run_dir),
        passwd_path: Some(&passwd_file),
        run_user_dir: Some(&run_user_dir),
        current_uid: Some(0),
    };
    let expected_rt = run_dir.join("imcodes-desktop");
    let expected_sock = expected_rt.join("pulse").join("native");
    let audio_managed = resolve_linux_worker_audio_env_with(&resolved_disp, &audio_opts, |p| {
        if p == expected_rt {
            Some(LinuxRuntimePathStat {
                uid: 1001,
                gid: 1002,
                is_directory: true,
                is_socket: false,
            })
        } else if p == expected_sock {
            Some(LinuxRuntimePathStat {
                uid: 1001,
                gid: 1002,
                is_directory: false,
                is_socket: true,
            })
        } else {
            None
        }
    });
    assert_eq!(
        audio_managed.get("IMCODES_RD_AUDIO_POLICY").map(String::as_str),
        Some("managed")
    );
    assert_eq!(
        audio_managed.get("XDG_RUNTIME_DIR"),
        Some(&expected_rt.to_string_lossy().into_owned())
    );
    assert_eq!(
        audio_managed.get("PULSE_SERVER"),
        Some(&format!("unix:{}", expected_sock.display()))
    );
    assert_eq!(
        audio_managed.get("IMCODES_RD_AUDIO_UID").map(String::as_str),
        Some("1001")
    );

    // Wrong uid on pulse socket disables managed audio safely
    let audio_bad_uid = resolve_linux_worker_audio_env_with(&resolved_disp, &audio_opts, |p| {
        if p == expected_rt {
            Some(LinuxRuntimePathStat {
                uid: 9999,
                gid: 9999,
                is_directory: true,
                is_socket: false,
            })
        } else {
            None
        }
    });
    assert_eq!(
        audio_bad_uid.get("IMCODES_RD_AUDIO_POLICY").map(String::as_str),
        Some("disabled")
    );

    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn linux_stdio_worker_passes_env_overrides_and_x11_socket_probe_filters_accessible() {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::AsyncReadExt;

    let _dir_guard = ShortUdsTestDir::new(8);
    let dir = _dir_guard.path().to_path_buf();

    // Bind a mock X11 unix socket X42 that accepts unauthenticated handshake ([1, ...])
    let ok_sock = dir.join("X42");
    let ok_listener = tokio::net::UnixListener::bind(&ok_sock).unwrap();
    tokio::spawn(async move {
        if let Ok((mut s, _)) = ok_listener.accept().await {
            let mut req = [0u8; 12];
            let _ = s.read_exact(&mut req).await;
            let _ = s.write_all(&[1, 0, 11, 0, 0, 0, 0, 0]).await;
        }
    });

    // Bind a mock X11 unix socket X7 that rejects ([0, ...])
    let bad_sock = dir.join("X7");
    let bad_listener = tokio::net::UnixListener::bind(&bad_sock).unwrap();
    tokio::spawn(async move {
        if let Ok((mut s, _)) = bad_listener.accept().await {
            let mut req = [0u8; 12];
            let _ = s.read_exact(&mut req).await;
            let _ = s.write_all(&[0, 0, 11, 0, 0, 0, 0, 0]).await;
        }
    });

    let resolved = resolve_linux_worker_runtime_env(&HashMap::new(), &dir).await;
    assert_eq!(resolved.get("DISPLAY").map(String::as_str), Some(":42"));
    assert_eq!(
        resolved.get("IMCODES_RD_AUDIO_POLICY").map(String::as_str),
        Some("disabled")
    );

    let script = dir.join("env-echo.sh");
    fs::write(
        &script,
        "#!/bin/sh\nread line\nprintf '{\"type\":\"remote_desktop.answer\",\"requestId\":\"req_1\",\"sessionId\":\"s1\",\"capability\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"sdp\":\"%s|%s\"}\\n' \"$DISPLAY\" \"$IMCODES_RD_AUDIO_POLICY\"\n",
    )
    .unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
    let handle = spawn_linux_stdio_worker_with_env(&script, 1, ev_tx, &resolved)
        .await
        .unwrap();
    handle.send(sample_prepare("s1", "view", 0)).unwrap();

    match tokio::time::timeout(Duration::from_secs(3), ev_rx.recv())
        .await
        .unwrap()
        .unwrap()
    {
        WorkerEvent::Line(line) => {
            let v: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(v["sdp"], ":42|disabled");
        }
        WorkerEvent::Disconnected(e) => panic!("unexpected disconnect: {e}"),
    }

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn wait_fully_closed_returns_false_when_watch_sender_drops_without_confirming() {
    let (cmd_tx, _cmd_rx) = mpsc::unbounded_channel();
    let closed = Arc::new(StdMutex::new(true));
    let (_closed_tx, closed_rx) = watch::channel(true);
    let (exit_tx, exit_rx) = watch::channel(false);
    let mut handle = WorkerSessionHandle::from_raw_with_close_for_test(
        cmd_tx,
        1,
        None,
        closed,
        closed_rx,
        Some(exit_rx),
    );
    drop(exit_tx);
    assert!(
        !handle.wait_fully_closed(Duration::from_millis(50)).await,
        "dropped exit_tx with false must never report confirmed exit"
    );
    assert!(!handle.wait_fully_closed_unbounded().await);

    let (cmd_tx2, _cmd_rx2) = mpsc::unbounded_channel();
    let closed2 = Arc::new(StdMutex::new(false));
    let (closed_tx2, closed_rx2) = watch::channel(false);
    let (exit_tx2, exit_rx2) = watch::channel(true);
    let mut handle2 = WorkerSessionHandle::from_raw_with_close_for_test(
        cmd_tx2,
        2,
        None,
        closed2,
        closed_rx2,
        Some(exit_rx2),
    );
    drop(closed_tx2);
    let _ = exit_tx2;
    assert!(
        !handle2.wait_fully_closed(Duration::from_millis(50)).await,
        "dropped closed_tx with false must never report confirmed close"
    );
}

#[cfg(target_os = "macos")]
#[test]
fn macos_audit_session_helper_returns_positive_asid_and_rejects_root_or_invalid_asid() {
    let asid = if unsafe { libc::geteuid() } == 0 {
        assert_eq!(
            current_macos_audit_session_id().unwrap_err(),
            "macos_worker_refuses_root_uid"
        );
        1
    } else {
        let live_asid = current_macos_audit_session_id()
            .expect("live macOS session must have positive audit session id");
        assert!(live_asid > 0);
        live_asid
    };
    assert_eq!(
        validate_macos_audit_session_context(0, 0, asid as i32, None).unwrap_err(),
        "macos_worker_refuses_root_uid"
    );
    assert_eq!(
        validate_macos_audit_session_context(501, -1, 0, Some("eperm")).unwrap_err(),
        "macos_getaudit_addr_failed:eperm"
    );
    assert_eq!(
        validate_macos_audit_session_context(501, 0, 0, None).unwrap_err(),
        "macos_invalid_audit_session_id:0"
    );
    assert_eq!(
        validate_macos_audit_session_context(501, 0, -5, None).unwrap_err(),
        "macos_invalid_audit_session_id:-5"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn macos_non_bootstrap_envelope_validates_challenge_and_omits_authenticated_frame() {
    let _short_guard = ShortUdsTestDir::new(16);
    let short_base = _short_guard.path().to_path_buf();
    let uid = unsafe { libc::geteuid() };
    let expected_chal = generate_nonce_b64url();
    assert_eq!(expected_chal.len(), 43);
    assert!(expected_chal
        .bytes()
        .all(|b| matches!(b, b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_')));

    // 1. Valid HELLO without bootstrap: accepts directly and sends HOST_COMMAND without AUTHENTICATED
    let (sock1, listener1) = create_secure_uds_listener(&short_base, "ok.sock").unwrap();
    let (ev_tx1, mut ev_rx1) = mpsc::unbounded_channel();
    let chal1 = expected_chal.clone();
    let srv1 = tokio::spawn(async move {
        accept_uds_worker(
            listener1,
            IpcMode::MacosEnvelope {
                uid,
                audit_session_id: None,
                pid_version: None,
                session_type: MacosGraphicalSessionType::Aqua,
                expected_generation: Some(1),
                expected_challenge: Some(chal1),
                send_authenticated: false,
                require_graphical_readiness: false,
                unlock_dir: None,
            },
            1,
            Duration::from_secs(2),
            Duration::from_secs(2),
            ev_tx1,
        )
        .await
    });

    let c1 = tokio::net::UnixStream::connect(&sock1).await.unwrap();
    let (r1, mut w1) = c1.into_split();
    let mut reader1 = BufReader::new(r1);
    w1.write_all(
        &frame_jsonl(
            &json!({
                "type": MACOS_IPC_MSG_HELLO,
                "ipcVersion": 1,
                "workerGeneration": 1,
                "challenge": expected_chal,
            }),
            MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
        )
        .unwrap(),
    )
    .await
    .unwrap();
    let handle1 = srv1.await.unwrap().unwrap();
    handle1.send(sample_prepare("s_nb", "view", 0)).unwrap();

    let first_frame = read_bounded_jsonl_line(&mut reader1, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();
    let expected_host_prefix = format!(
        "{{\"type\":\"{}\",\"ipcVersion\":1,\"workerGeneration\":1,\"command\":{{",
        MACOS_IPC_MSG_HOST_COMMAND
    );
    assert!(
        first_frame.starts_with(&expected_host_prefix) && first_frame.ends_with("}}"),
        "non-bootstrap host_command wire key order mismatch: {first_frame}"
    );
    // Counterexample proof: building the same envelope with serde_json::json! (BTreeMap-backed
    // without preserve_order) emits `"command":` first, which native `ClassifyHostFrame` /
    // `ParseHostCommandFrame` rejects with EX_PROTOCOL.
    let unordered_counterexample = serde_json::to_string(&json!({
        "type": MACOS_IPC_MSG_HOST_COMMAND,
        "ipcVersion": REMOTE_DESKTOP_WORKER_IPC_VERSION,
        "workerGeneration": 1,
        "command": sample_prepare("s_nb", "view", 0),
    }))
    .unwrap();
    assert!(unordered_counterexample.starts_with("{\"command\":"));
    assert!(!unordered_counterexample.starts_with("{\"type\":"));

    let first_val: Value = serde_json::from_str(&first_frame).unwrap();
    assert_ne!(first_val["type"], MACOS_IPC_MSG_AUTHENTICATED);
    assert_eq!(first_val["type"], MACOS_IPC_MSG_HOST_COMMAND);
    assert_eq!(first_val["workerGeneration"], 1);
    assert_eq!(first_val["command"]["sessionId"], "s_nb");

    // Verify reply writer family preserves exact sequential key order expected by native worker parsers
    w1.write_all(
        &frame_jsonl(
            &json!({
                "type": MACOS_IPC_MSG_VIRTUAL_DISPLAY_REQUEST,
                "ipcVersion": 1,
                "workerGeneration": 1,
                "requestId": 3,
                "request": { "action": "readiness" }
            }),
            MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
        )
        .unwrap(),
    )
    .await
    .unwrap();
    let vd_reply =
        read_bounded_jsonl_line(&mut reader1, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap();
    assert_eq!(
        vd_reply,
        format!(
            "{{\"type\":\"{}\",\"ipcVersion\":1,\"workerGeneration\":1,\"requestId\":3,\"reply\":{{\"ok\":false,\"error\":\"unsupported\"}}}}",
            MACOS_IPC_MSG_VIRTUAL_DISPLAY_REPLY
        )
    );

    w1.write_all(
        &frame_jsonl(
            &json!({
                "type": MACOS_IPC_MSG_UNLOCK_REQUEST,
                "ipcVersion": 1,
                "workerGeneration": 1,
                "requestId": 4,
                "reveal": false
            }),
            MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
        )
        .unwrap(),
    )
    .await
    .unwrap();
    let unlock_reply =
        read_bounded_jsonl_line(&mut reader1, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap();
    assert_eq!(
        unlock_reply,
        format!(
            "{{\"type\":\"{}\",\"ipcVersion\":1,\"workerGeneration\":1,\"requestId\":4,\"configured\":false,\"secret\":\"\"}}",
            MACOS_IPC_MSG_UNLOCK_REPLY
        )
    );

    w1.write_all(
        &frame_jsonl(
            &json!({
                "type": MACOS_IPC_MSG_PRIVACY_REQUEST,
                "ipcVersion": 1,
                "workerGeneration": 1,
                "requestId": 5,
                "shield": false
            }),
            MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
        )
        .unwrap(),
    )
    .await
    .unwrap();
    let priv_reply =
        read_bounded_jsonl_line(&mut reader1, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap();
    assert_eq!(
        priv_reply,
        format!(
            "{{\"type\":\"{}\",\"ipcVersion\":1,\"workerGeneration\":1,\"requestId\":5,\"shielded\":false,\"inputReleased\":true,\"realFrameGeneration\":0}}",
            MACOS_IPC_MSG_PRIVACY_REPLY
        )
    );

    drop(w1);
    let _ = ev_rx1.recv().await;

    // 2. Wrong challenge in HELLO must fail closed with macos_hello_invalid_fields
    let (sock2, listener2) = create_secure_uds_listener(&short_base, "bad_chal.sock").unwrap();
    let (ev_tx2, _ev_rx2) = mpsc::unbounded_channel();
    let chal2 = expected_chal.clone();
    let srv2 = tokio::spawn(async move {
        accept_uds_worker(
            listener2,
            IpcMode::MacosEnvelope {
                uid,
                audit_session_id: None,
                pid_version: None,
                session_type: MacosGraphicalSessionType::Aqua,
                expected_generation: Some(1),
                expected_challenge: Some(chal2),
                send_authenticated: false,
                require_graphical_readiness: false,
                unlock_dir: None,
            },
            1,
            Duration::from_secs(2),
            Duration::from_secs(2),
            ev_tx2,
        )
        .await
    });
    let c2 = tokio::net::UnixStream::connect(&sock2).await.unwrap();
    let (_r2, mut w2) = c2.into_split();
    w2.write_all(
        &frame_jsonl(
            &json!({
                "type": MACOS_IPC_MSG_HELLO,
                "ipcVersion": 1,
                "workerGeneration": 1,
                "challenge": generate_nonce_b64url(),
            }),
            MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
        )
        .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(srv2.await.unwrap().unwrap_err(), "macos_hello_invalid_fields");

    // 3. Stale workerGeneration must fail closed with macos_hello_invalid_fields
    let (sock3, listener3) = create_secure_uds_listener(&short_base, "bad_gen.sock").unwrap();
    let (ev_tx3, _ev_rx3) = mpsc::unbounded_channel();
    let chal3 = expected_chal.clone();
    let srv3 = tokio::spawn(async move {
        accept_uds_worker(
            listener3,
            IpcMode::MacosEnvelope {
                uid,
                audit_session_id: None,
                pid_version: None,
                session_type: MacosGraphicalSessionType::Aqua,
                expected_generation: Some(3),
                expected_challenge: Some(chal3),
                send_authenticated: false,
                require_graphical_readiness: false,
                unlock_dir: None,
            },
            3,
            Duration::from_secs(2),
            Duration::from_secs(2),
            ev_tx3,
        )
        .await
    });
    let c3 = tokio::net::UnixStream::connect(&sock3).await.unwrap();
    let (_r3, mut w3) = c3.into_split();
    w3.write_all(
        &frame_jsonl(
            &json!({
                "type": MACOS_IPC_MSG_HELLO,
                "ipcVersion": 1,
                "workerGeneration": 2,
                "challenge": expected_chal,
            }),
            MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
        )
        .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(srv3.await.unwrap().unwrap_err(), "macos_hello_invalid_fields");

    let _ = fs::remove_dir_all(&short_base);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn macos_platform_launcher_spawns_launch_agent_with_required_env_and_fallback_socket_path() {
    use std::os::unix::fs::PermissionsExt;

    // Long state_dir exceeding MACOS_UNIX_SOCKET_PATH_MAX_BYTES to also exercise temp_dir fallback
    let base = std::env::temp_dir().join(format!(
        "imcodes_macos_launcher_{}_{}",
        "x".repeat(80),
        Uuid::new_v4()
    ));
    fs::create_dir_all(&base).unwrap();
    let worker_script = base.join("mock-macos-worker.py");
    let captured_json = base.join("captured_launch.json");
    let script_body = format!(
        r#"#!/usr/bin/env python3
import json, os, socket, sys

info = {{
    "argv": sys.argv[1:],
    "socket": os.environ.get("IMCODES_REMOTE_DESKTOP_SOCKET", ""),
    "challenge": os.environ.get("IMCODES_REMOTE_DESKTOP_LAUNCH_CHALLENGE", ""),
    "generation": os.environ.get("IMCODES_REMOTE_DESKTOP_WORKER_GENERATION", ""),
    "sessionType": os.environ.get("IMCODES_REMOTE_DESKTOP_SESSION_TYPE", ""),
    "auditSessionId": os.environ.get("IMCODES_REMOTE_DESKTOP_AUDIT_SESSION_ID", ""),
}}
with open({captured:?}, "w") as f:
    json.dump(info, f)

sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
sock.connect(info["socket"])
hello = {{
    "type": "remote_desktop.macos_ipc.hello",
    "ipcVersion": 1,
    "workerGeneration": int(info["generation"]),
    "challenge": info["challenge"],
}}
sock.sendall((json.dumps(hello) + "\n").encode())
buf = b""
while b"\n" not in buf:
    chunk = sock.recv(65536)
    if not chunk:
        break
    buf += chunk
line = buf.split(b"\n", 1)[0].decode()
expected_prefix = '{{"type":"remote_desktop.macos_ipc.host_command","ipcVersion":1,"workerGeneration":' + info["generation"] + ',"command":{{'
assert line.startswith(expected_prefix) and line.endswith("}}}}"), f"host_command raw key order mismatch: {{line}}"
frame = json.loads(line)
assert frame["type"] == "remote_desktop.macos_ipc.host_command", f"unexpected first frame: {{frame}}"
reply = {{
    "type": "remote_desktop.macos_ipc.worker_message",
    "ipcVersion": 1,
    "workerGeneration": int(info["generation"]),
    "message": {{
        "type": "remote_desktop.answer",
        "requestId": "req_1",
        "sessionId": frame["command"]["sessionId"],
        "capability": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "sdp": "v=0",
    }},
}}
sock.sendall((json.dumps(reply) + "\n").encode())
"#,
        captured = captured_json.to_string_lossy().into_owned(),
    );
    fs::write(&worker_script, script_body).unwrap();
    fs::set_permissions(&worker_script, fs::Permissions::from_mode(0o755)).unwrap();

    let worker_path_for_verifier = worker_script.clone();
    let launcher = if unsafe { libc::geteuid() } == 0 {
        PlatformWorkerLauncher::with_macos_local_test_session_for_test(
            base.clone(),
            Arc::new(move || Ok(worker_path_for_verifier.clone())),
            Arc::new(Vec::new),
        )
    } else {
        PlatformWorkerLauncher::new(
            base.clone(),
            Arc::new(move || Ok(worker_path_for_verifier.clone())),
            Arc::new(Vec::new),
        )
    };
    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
    // Pass connection_generation = 0 to prove IMCODES_REMOTE_DESKTOP_WORKER_GENERATION never becomes "0"
    let (handle, nonce) = launcher.start_worker(0, ev_tx).await.unwrap();
    assert!(nonce.is_none());
    handle.send(sample_prepare("sess_mac_launch", "view", 0)).unwrap();

    let ev = tokio::time::timeout(Duration::from_secs(5), ev_rx.recv())
        .await
        .unwrap()
        .unwrap();
    match ev {
        WorkerEvent::Line(txt) => {
            let msg: Value = serde_json::from_str(&txt).unwrap();
            assert_eq!(msg["type"], "remote_desktop.answer");
            assert_eq!(msg["sessionId"], "sess_mac_launch");
        }
        WorkerEvent::Disconnected(e) => panic!("unexpected worker disconnect: {e}"),
    }

    let captured: Value = serde_json::from_str(&fs::read_to_string(&captured_json).unwrap()).unwrap();
    assert_eq!(captured["argv"], json!(["--macos-remote-desktop-launch-agent"]));
    let sock_env = captured["socket"].as_str().unwrap();
    assert!(sock_env.starts_with('/'));
    assert!(sock_env.len() <= MACOS_UNIX_SOCKET_PATH_MAX_BYTES);
    let chal_env = captured["challenge"].as_str().unwrap();
    assert_eq!(chal_env.len(), 43);
    assert!(chal_env
        .bytes()
        .all(|b| matches!(b, b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_')));
    assert_eq!(captured["generation"], "1");
    assert_eq!(captured["sessionType"], "Aqua");
    let expected_asid = if unsafe { libc::geteuid() } == 0 {
        "1".to_string()
    } else {
        current_macos_audit_session_id().unwrap().to_string()
    };
    assert_eq!(captured["auditSessionId"], expected_asid);

    drop(handle);
    let _ = fs::remove_dir_all(&base);
}
