use crate::live_control_p2p::{
    build_loopback_ws_url, decode_frame, encode_control_frame, encode_frame, encode_text_chunks,
    validate_local_port, validate_subprotocol, validate_ws_path, LiveControlP2pManager,
    PushResult, Reassembler, ERR_PROVIDER_BUSY, FRAME_PING, FRAME_PONG, FRAME_RESET_UPSTREAM,
    FRAME_TEXT, FRAME_UPSTREAM_CLOSED, FRAME_UPSTREAM_READY, LIVE_CONTROL_P2P_CHANNEL,
    LIVE_CONTROL_P2P_FRAME_VERSION, LIVE_CONTROL_P2P_MAX_CHUNK_BYTES,
    LIVE_CONTROL_P2P_REASSEMBLY_TTL, MSG_ANSWER, MSG_ERROR, MSG_ICE, MSG_OFFER, MSG_PREPARE,
    MSG_STOP,
};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio_tungstenite::tungstenite::protocol::Message as WsMessage;
use webrtc::api::APIBuilder;
use webrtc::data_channel::data_channel_init::RTCDataChannelInit;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;

#[test]
fn binary_header_matches_ts_layout() {
    let frame = encode_frame(FRAME_TEXT, 0x0102_0304, 2, 5, &[0x61, 0x62, 0x63]).unwrap();
    assert_eq!(
        frame,
        vec![
            LIVE_CONTROL_P2P_FRAME_VERSION,
            FRAME_TEXT,
            0x01,
            0x02,
            0x03,
            0x04,
            0x00,
            0x02,
            0x00,
            0x05,
            0x61,
            0x62,
            0x63,
        ]
    );
    let decoded = decode_frame(&frame).unwrap();
    assert_eq!(decoded.msg_id, 0x0102_0304);
    assert_eq!(decoded.chunk_idx, 2);
    assert_eq!(decoded.total_chunks, 5);
    assert_eq!(decoded.payload, vec![0x61, 0x62, 0x63]);
}

#[test]
fn reassembler_handles_200kb_out_of_order_duplicates_and_limits() {
    let big = serde_json::json!({
        "type": "response.vision",
        "image": "A".repeat(180_000),
        "pcm": "B".repeat(25_000),
        "note": "你好世界",
    })
    .to_string();
    let chunks = encode_text_chunks(&big, 42).unwrap();
    assert!(chunks.len() > 12);
    for c in &chunks {
        assert!(c.len() <= LIVE_CONTROL_P2P_MAX_CHUNK_BYTES);
    }

    let mut reasm = Reassembler::default();
    let now = Instant::now();
    let mut seq: Vec<&Vec<u8>> = chunks.iter().rev().collect();
    seq.insert(1, seq[0]); // duplicate chunk
    let mut completed = None;
    for (idx, chunk) in seq.iter().enumerate() {
        match reasm.push(chunk, now) {
            PushResult::Pending => assert!(idx < seq.len() - 1),
            PushResult::Complete(msg) => {
                assert_eq!(idx, seq.len() - 1);
                completed = Some(String::from_utf8(msg.payload).unwrap());
            }
            PushResult::Dropped(e) => panic!("unexpected drop: {e}"),
        }
    }
    assert_eq!(completed.as_deref(), Some(big.as_str()));
    assert_eq!(reasm.pending_count(), 0);

    // Overflow & TTL eviction
    let mut bounded = Reassembler::new(20, LIVE_CONTROL_P2P_REASSEMBLY_TTL, 2);
    let c0 = encode_frame(FRAME_TEXT, 1, 0, 2, &[0u8; 12]).unwrap();
    let c1 = encode_frame(FRAME_TEXT, 1, 1, 2, &[0u8; 12]).unwrap();
    assert!(matches!(bounded.push(&c0, now), PushResult::Pending));
    assert!(matches!(bounded.push(&c1, now), PushResult::Dropped(_)));
    assert_eq!(bounded.pending_count(), 0);

    let f1 = encode_frame(FRAME_TEXT, 10, 0, 2, &[1u8]).unwrap();
    let f2 = encode_frame(FRAME_TEXT, 11, 0, 2, &[1u8]).unwrap();
    let f3 = encode_frame(FRAME_TEXT, 12, 0, 2, &[1u8]).unwrap();
    assert!(matches!(bounded.push(&f1, now), PushResult::Pending));
    assert!(matches!(bounded.push(&f2, now), PushResult::Pending));
    assert!(matches!(bounded.push(&f3, now + Duration::from_secs(1)), PushResult::Dropped(_)));
    assert!(matches!(
        bounded.push(&f3, now + LIVE_CONTROL_P2P_REASSEMBLY_TTL + Duration::from_secs(1)),
        PushResult::Pending
    ));
}

#[test]
fn validates_loopback_parameters_and_blocks_ssrf() {
    assert_eq!(validate_local_port(8066).unwrap(), 8066);
    assert_eq!(validate_local_port(1024).unwrap(), 1024);
    assert_eq!(validate_local_port(65535).unwrap(), 65535);
    assert!(validate_local_port(1023).is_err());
    assert!(validate_local_port(80).is_err());
    assert!(validate_local_port(65536).is_err());

    assert_eq!(validate_ws_path("/v1/realtime").unwrap(), "/v1/realtime");
    assert_eq!(validate_ws_path("/v1/realtime?x=1").unwrap(), "/v1/realtime?x=1");
    assert!(validate_ws_path("").is_err());
    assert!(validate_ws_path("v1/realtime").is_err());
    assert!(validate_ws_path("//evil.com/v1").is_err());
    assert!(validate_ws_path("/@evil.com/v1").is_err());
    assert!(validate_ws_path("/v1/../secret").is_err());
    assert!(validate_ws_path("/v1/%2e%2e/secret").is_err());
    assert!(validate_ws_path("/v1\\evil").is_err());
    assert!(validate_ws_path("/v1\nEvil: 1").is_err());
    assert!(validate_ws_path("/v1 space").is_err());

    assert_eq!(validate_subprotocol(Some("map.realtime")).unwrap().as_deref(), Some("map.realtime"));
    assert!(validate_subprotocol(Some("map.realtime, evil")).is_err());
    assert!(validate_subprotocol(None).unwrap().is_none());

    assert_eq!(
        build_loopback_ws_url(8066, "/v1/realtime").unwrap(),
        "ws://127.0.0.1:8066/v1/realtime"
    );
}

#[tokio::test]
async fn e2e_webrtc_datachannel_bridges_large_frame_reset_and_takeover() {
    // 1. Start a local loopback WebSocket server verifying subprotocol & echoing large frames.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let ws_connections = Arc::new(AtomicUsize::new(0));
    let ws_conns_srv = Arc::clone(&ws_connections);
    let server_task = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let conns = Arc::clone(&ws_conns_srv);
            tokio::spawn(async move {
                let mut seen_subproto = String::new();
                let callback = |req: &tokio_tungstenite::tungstenite::handshake::server::Request,
                                mut resp: tokio_tungstenite::tungstenite::handshake::server::Response| {
                    if let Some(proto) = req.headers().get("sec-websocket-protocol") {
                        seen_subproto = proto.to_str().unwrap_or_default().to_string();
                        resp.headers_mut().insert("Sec-WebSocket-Protocol", proto.clone());
                    }
                    Ok(resp)
                };
                if let Ok(ws) = tokio_tungstenite::accept_hdr_async(stream, callback).await {
                    let conn_num = conns.fetch_add(1, Ordering::AcqRel) + 1;
                    let (mut sink, mut read) = ws.split();
                    while let Some(Ok(msg)) = read.next().await {
                        if let WsMessage::Text(txt) = msg {
                            let reply = json!({
                                "echoConn": conn_num,
                                "subproto": seen_subproto,
                                "payload": txt.as_str(),
                            })
                            .to_string();
                            if sink.send(WsMessage::Text(reply.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            });
        }
    });

    // 2. Spin up LiveControlP2pManager (host) and a peer RTCPeerConnection (client).
    let manager = Arc::new(LiveControlP2pManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    manager.set_outbound(out_tx.clone()).await;

    manager
        .handle_inbound_message(
            &json!({
                "type": MSG_PREPARE,
                "sessionId": "sess-1",
                "localPort": port,
                "wsPath": "/v1/realtime",
                "subprotocol": "map.realtime",
                "takeover": false,
                "iceServers": [],
            }),
            &out_tx,
        )
        .await;

    // Second prepare without takeover MUST return provider_busy.
    manager
        .handle_inbound_message(
            &json!({
                "type": MSG_PREPARE,
                "sessionId": "sess-busy",
                "localPort": port,
                "wsPath": "/v1/realtime",
                "takeover": false,
                "iceServers": [],
            }),
            &out_tx,
        )
        .await;
    let mut saw_busy = false;
    while let Ok(msg) = out_rx.try_recv() {
        if msg.get("type").and_then(|v| v.as_str()) == Some(MSG_ERROR)
            && msg.get("sessionId").and_then(|v| v.as_str()) == Some("sess-busy")
            && msg.get("code").and_then(|v| v.as_str()) == Some(ERR_PROVIDER_BUSY)
        {
            saw_busy = true;
        }
    }
    assert!(saw_busy, "expected provider_busy for concurrent session without takeover");

    // Takeover replaces sess-1 cleanly.
    manager
        .handle_inbound_message(
            &json!({
                "type": MSG_PREPARE,
                "sessionId": "sess-2",
                "localPort": port,
                "wsPath": "/v1/realtime",
                "subprotocol": "map.realtime",
                "takeover": true,
                "iceServers": [],
            }),
            &out_tx,
        )
        .await;
    assert_eq!(manager.active_session_id().await.as_deref(), Some("sess-2"));

    // Create real client PeerConnection + ordered DataChannel "imcodes-lc-realtime".
    let api = APIBuilder::new().build();
    let client_pc = Arc::new(
        api.new_peer_connection(RTCConfiguration::default())
            .await
            .unwrap(),
    );
    let dc = client_pc
        .create_data_channel(
            LIVE_CONTROL_P2P_CHANNEL,
            Some(RTCDataChannelInit {
                ordered: Some(true),
                ..Default::default()
            }),
        )
        .await
        .unwrap();

    let (open_tx, open_rx) = oneshot::channel::<()>();
    let open_tx = Arc::new(Mutex::new(Some(open_tx)));
    dc.on_open(Box::new(move || {
        let tx = Arc::clone(&open_tx);
        Box::pin(async move {
            if let Some(t) = tx.lock().await.take() {
                let _ = t.send(());
            }
        })
    }));

    let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<(u8, u32, Vec<u8>)>();
    let client_reasm = Arc::new(Mutex::new(Reassembler::default()));
    dc.on_message(Box::new(move |msg: DataChannelMessage| {
        let reasm = Arc::clone(&client_reasm);
        let ftx = frame_tx.clone();
        Box::pin(async move {
            if let PushResult::Complete(assembled) = reasm.lock().await.push(&msg.data, Instant::now()) {
                let _ = ftx.send((assembled.frame_type, assembled.msg_id, assembled.payload));
            }
        })
    }));

    let ice_mgr = Arc::clone(&manager);
    let ice_out = out_tx.clone();
    client_pc.on_ice_candidate(Box::new(move |cand| {
        let mgr = Arc::clone(&ice_mgr);
        let out = ice_out.clone();
        Box::pin(async move {
            if let Some(c) = cand {
                if let Ok(init) = c.to_json() {
                    mgr.handle_inbound_message(
                        &json!({
                            "type": MSG_ICE,
                            "sessionId": "sess-2",
                            "candidate": {
                                "candidate": init.candidate,
                                "sdpMid": init.sdp_mid,
                                "sdpMLineIndex": init.sdp_mline_index,
                            }
                        }),
                        &out,
                    )
                    .await;
                }
            }
        })
    }));

    let offer = client_pc.create_offer(None).await.unwrap();
    client_pc.set_local_description(offer.clone()).await.unwrap();
    manager
        .handle_inbound_message(
            &json!({
                "type": MSG_OFFER,
                "sessionId": "sess-2",
                "sdp": { "type": "offer", "sdp": offer.sdp },
            }),
            &out_tx,
        )
        .await;

    // Pump answer and host ICE candidates into client_pc until DataChannel opens.
    let mut answer_applied = false;
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut open_rx = Some(open_rx);
    loop {
        tokio::select! {
            _ = async {
                if let Some(rx) = open_rx.as_mut() {
                    let _ = rx.await;
                }
            }, if open_rx.is_some() => {
                break;
            }
            Some(msg) = out_rx.recv() => {
                if msg.get("sessionId").and_then(|v| v.as_str()) != Some("sess-2") {
                    continue;
                }
                match msg.get("type").and_then(|v| v.as_str()) {
                    Some(MSG_ANSWER) if !answer_applied => {
                        let sdp = msg["sdp"]["sdp"].as_str().unwrap().to_string();
                        client_pc
                            .set_remote_description(RTCSessionDescription::answer(sdp).unwrap())
                            .await
                            .unwrap();
                        answer_applied = true;
                    }
                    Some(MSG_ICE) if answer_applied => {
                        let c = &msg["candidate"];
                        if let Some(cand_str) = c.get("candidate").and_then(|v| v.as_str()) {
                            let _ = client_pc
                                .add_ice_candidate(RTCIceCandidateInit {
                                    candidate: cand_str.to_string(),
                                    sdp_mid: c.get("sdpMid").and_then(|v| v.as_str()).map(String::from),
                                    sdp_mline_index: c.get("sdpMLineIndex").and_then(|v| v.as_u64()).and_then(|n| u16::try_from(n).ok()),
                                    username_fragment: None,
                                })
                                .await;
                        }
                    }
                    _ => {}
                }
            }
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
                panic!("timed out waiting for WebRTC DataChannel to open");
            }
        }
    }

    // 3. First UPSTREAM_READY arrives on initial connect, then send a 200KB frame.
    let (init_ft, _, _) = tokio::time::timeout(Duration::from_secs(5), frame_rx.recv())
        .await
        .expect("timed out waiting for initial UPSTREAM_READY")
        .expect("frame channel closed");
    assert_eq!(init_ft, FRAME_UPSTREAM_READY);

    let big_msg = "Z".repeat(200_000);
    for chunk in encode_text_chunks(&big_msg, 1).unwrap() {
        dc.send(&Bytes::from(chunk)).await.unwrap();
    }
    let (ft, _, payload) = tokio::time::timeout(Duration::from_secs(10), frame_rx.recv())
        .await
        .expect("timed out receiving echoed 200KB frame")
        .expect("frame channel closed");
    assert_eq!(ft, FRAME_TEXT);
    let parsed: Value = serde_json::from_slice(&payload).unwrap();
    assert_eq!(parsed["echoConn"].as_u64(), Some(1));
    assert_eq!(parsed["subproto"].as_str(), Some("map.realtime"));
    assert_eq!(parsed["payload"].as_str().unwrap().len(), 200_000);

    // 4. PING -> PONG
    dc.send(&Bytes::from(encode_control_frame(FRAME_PING, 77, None).unwrap()))
        .await
        .unwrap();
    let (ft_pong, _, _) = tokio::time::timeout(Duration::from_secs(5), frame_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(ft_pong, FRAME_PONG);

    // 5. RESET_UPSTREAM -> UPSTREAM_READY echoing exact msg_id 88 and subsequent message lands on connection #2.
    dc.send(&Bytes::from(encode_control_frame(FRAME_RESET_UPSTREAM, 88, None).unwrap()))
        .await
        .unwrap();
    let mut got_ready = false;
    for _ in 0..3 {
        let (ft_next, id_next, _) = tokio::time::timeout(Duration::from_secs(5), frame_rx.recv())
            .await
            .unwrap()
            .unwrap();
        if ft_next == FRAME_UPSTREAM_READY {
            assert_eq!(id_next, 88);
            got_ready = true;
            break;
        }
        assert_eq!(ft_next, FRAME_UPSTREAM_CLOSED);
    }
    assert!(got_ready, "expected UPSTREAM_READY after RESET_UPSTREAM");

    for chunk in encode_text_chunks("after-reset", 2).unwrap() {
        dc.send(&Bytes::from(chunk)).await.unwrap();
    }
    let (ft2, _, payload2) = tokio::time::timeout(Duration::from_secs(5), frame_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(ft2, FRAME_TEXT);
    let parsed2: Value = serde_json::from_slice(&payload2).unwrap();
    assert_eq!(parsed2["echoConn"].as_u64(), Some(2));
    assert_eq!(parsed2["payload"].as_str(), Some("after-reset"));

    // 6. Clean stop tears down PeerConnection and manager state; Weak<RTCDataChannel> drops cleanly.
    let host_dc_weak = manager.active_dc_weak().await;
    manager
        .handle_inbound_message(&json!({ "type": MSG_STOP, "sessionId": "sess-2" }), &out_tx)
        .await;
    assert!(!manager.is_active().await);
    let _ = client_pc.close().await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    if let Some(weak) = host_dc_weak {
        assert!(weak.upgrade().is_none(), "expected host RTCDataChannel Weak to be released after stop");
    }
    server_task.abort();
}

#[tokio::test]
async fn prepare_rejects_invalid_types_without_evicting_active_session_and_times_out() {
    let manager = LiveControlP2pManager::new().with_prepare_timeout(Duration::from_millis(120));
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    manager.set_outbound(out_tx.clone()).await;

    manager
        .handle_inbound_message(
            &json!({
                "type": MSG_PREPARE,
                "sessionId": "active-1",
                "localPort": 8066,
                "wsPath": "/v1/realtime",
            }),
            &out_tx,
        )
        .await;
    assert_eq!(manager.active_session_id().await.as_deref(), Some("active-1"));

    // Invalid types even with takeover=true must fail closed without evicting active-1.
    for bad in [
        json!({ "type": MSG_PREPARE, "sessionId": "bad-neg", "localPort": -1, "takeover": true }),
        json!({ "type": MSG_PREPARE, "sessionId": "bad-flt", "localPort": 8066.5, "takeover": true }),
        json!({ "type": MSG_PREPARE, "sessionId": "bad-str", "localPort": "8066", "takeover": true }),
        json!({ "type": MSG_PREPARE, "sessionId": "bad-bool", "localPort": true, "takeover": true }),
        json!({ "type": MSG_PREPARE, "sessionId": "bad-path", "wsPath": 123, "takeover": true }),
        json!({ "type": MSG_PREPARE, "sessionId": "bad-sub", "subprotocol": 456, "takeover": true }),
        json!({ "type": MSG_PREPARE, "sessionId": "bad-tk", "takeover": "yes" }),
    ] {
        let sid = bad["sessionId"].as_str().unwrap().to_string();
        manager.handle_inbound_message(&bad, &out_tx).await;
        let mut saw_err = false;
        while let Ok(msg) = out_rx.try_recv() {
            if msg.get("sessionId").and_then(|v| v.as_str()) == Some(sid.as_str())
                && msg.get("type").and_then(|v| v.as_str()) == Some(MSG_ERROR)
            {
                saw_err = true;
            }
        }
        assert!(saw_err, "expected INVALID_REQUEST for {sid}");
        assert_eq!(manager.active_session_id().await.as_deref(), Some("active-1"));
    }

    // Wait for prepare timeout to release single-active slot automatically.
    tokio::time::sleep(Duration::from_millis(220)).await;
    assert!(!manager.is_active().await, "prepare timeout must release active slot");

    // Bad offer tears down session so a subsequent normal prepare works without takeover.
    manager
        .handle_inbound_message(
            &json!({ "type": MSG_PREPARE, "sessionId": "offer-fail", "localPort": 8066, "wsPath": "/v1/realtime" }),
            &out_tx,
        )
        .await;
    manager
        .handle_inbound_message(
            &json!({ "type": MSG_OFFER, "sessionId": "offer-fail", "sdp": { "type": "offer", "sdp": "invalid-sdp" } }),
            &out_tx,
        )
        .await;
    assert!(!manager.is_active().await, "failed offer must release active slot");

    // close_pending releases unestablished sessions on transient WS disconnect.
    manager
        .handle_inbound_message(
            &json!({ "type": MSG_PREPARE, "sessionId": "pending-1", "localPort": 8066, "wsPath": "/v1/realtime" }),
            &out_tx,
        )
        .await;
    assert!(manager.is_active().await);
    manager.close_pending("ws_disconnected").await;
    assert!(!manager.is_active().await);
}
