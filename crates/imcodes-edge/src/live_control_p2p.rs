//! Account-shared Live Control WebRTC P2P direct DataChannel bridge for
//! `imcodes-edge`.
//!
//! Wire constants are auto-generated at build time from
//! `shared/live-control-p2p-protocol.json` via `build.rs`.

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch, Mutex};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::Message as WsMessage;
use url::Url;
use webrtc::api::APIBuilder;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::data_channel::RTCDataChannel;
use webrtc::ice_transport::ice_candidate::{RTCIceCandidate, RTCIceCandidateInit};
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;

include!(concat!(env!("OUT_DIR"), "/live_control_p2p_protocol.rs"));

pub fn is_valid_frame_type(t: u8) -> bool {
    matches!(
        t,
        FRAME_TEXT
            | FRAME_RESET_UPSTREAM
            | FRAME_PING
            | FRAME_PONG
            | FRAME_UPSTREAM_CLOSED
            | FRAME_UPSTREAM_READY
    )
}

pub fn validate_local_port(raw: u64) -> Result<u16, String> {
    if raw < LIVE_CONTROL_P2P_MIN_PORT as u64 || raw > u16::MAX as u64 {
        return Err(format!(
            "localPort must be between {LIVE_CONTROL_P2P_MIN_PORT} and {}",
            u16::MAX
        ));
    }
    Ok(raw as u16)
}

pub fn validate_ws_path(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > LIVE_CONTROL_P2P_MAX_WS_PATH_CHARS {
        return Err(format!(
            "wsPath must be 1..={LIVE_CONTROL_P2P_MAX_WS_PATH_CHARS} characters"
        ));
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("wsPath must not contain whitespace or control characters".to_string());
    }
    if !raw.starts_with('/') {
        return Err("wsPath must start with /".to_string());
    }
    if raw.starts_with("//") {
        return Err("wsPath must not start with //".to_string());
    }
    if raw.contains("..") || raw.contains('@') || raw.contains('\\') || raw.contains('#') {
        return Err("wsPath contains disallowed characters or traversal".to_string());
    }
    let lower = raw.to_ascii_lowercase();
    if lower.contains("%2e%2e")
        || lower.contains("%2f%2f")
        || lower.contains("%5c")
        || lower.contains("%40")
    {
        return Err("wsPath contains disallowed encoded sequence".to_string());
    }
    let test_url = format!("ws://127.0.0.1:{LIVE_CONTROL_P2P_DEFAULT_PORT}{raw}");
    let parsed = Url::parse(&test_url).map_err(|_| "wsPath is not a valid WebSocket path".to_string())?;
    if parsed.scheme() != "ws"
        || parsed.host_str() != Some("127.0.0.1")
        || parsed.port() != Some(LIVE_CONTROL_P2P_DEFAULT_PORT)
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("wsPath must stay on loopback host".to_string());
    }
    Ok(raw.to_string())
}

pub fn validate_subprotocol(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(s) = raw else {
        return Ok(None);
    };
    if s.is_empty() {
        return Ok(None);
    }
    if s.len() > LIVE_CONTROL_P2P_MAX_SUBPROTOCOL_CHARS {
        return Err(format!(
            "subprotocol must not exceed {LIVE_CONTROL_P2P_MAX_SUBPROTOCOL_CHARS} characters"
        ));
    }
    if !s
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
    {
        return Err("subprotocol contains invalid characters".to_string());
    }
    Ok(Some(s.to_string()))
}

pub fn build_loopback_ws_url(local_port: u16, ws_path: &str) -> Result<String, String> {
    let port = validate_local_port(local_port as u64)?;
    let path = validate_ws_path(ws_path)?;
    Ok(format!("ws://127.0.0.1:{port}{path}"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedFrame {
    pub version: u8,
    pub frame_type: u8,
    pub msg_id: u32,
    pub chunk_idx: u16,
    pub total_chunks: u16,
    pub payload: Vec<u8>,
}

pub fn encode_frame(
    frame_type: u8,
    msg_id: u32,
    chunk_idx: u16,
    total_chunks: u16,
    payload: &[u8],
) -> Result<Vec<u8>, String> {
    if !is_valid_frame_type(frame_type) {
        return Err(format!("invalid frame type: {frame_type}"));
    }
    if total_chunks < 1 || chunk_idx >= total_chunks {
        return Err("invalid chunk bounds".to_string());
    }
    if payload.len() > LIVE_CONTROL_P2P_MAX_PAYLOAD_BYTES {
        return Err(format!(
            "payload exceeds max chunk payload ({LIVE_CONTROL_P2P_MAX_PAYLOAD_BYTES} bytes)"
        ));
    }
    let mut out = Vec::with_capacity(LIVE_CONTROL_P2P_FRAME_HEADER_BYTES + payload.len());
    out.push(LIVE_CONTROL_P2P_FRAME_VERSION);
    out.push(frame_type);
    out.extend_from_slice(&msg_id.to_be_bytes());
    out.extend_from_slice(&chunk_idx.to_be_bytes());
    out.extend_from_slice(&total_chunks.to_be_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}

pub fn decode_frame(raw: &[u8]) -> Result<DecodedFrame, String> {
    if raw.len() < LIVE_CONTROL_P2P_FRAME_HEADER_BYTES {
        return Err("frame too short".to_string());
    }
    if raw.len() > LIVE_CONTROL_P2P_MAX_CHUNK_BYTES {
        return Err("frame exceeds max chunk size".to_string());
    }
    let version = raw[0];
    if version != LIVE_CONTROL_P2P_FRAME_VERSION {
        return Err(format!("unsupported frame version: {version}"));
    }
    let frame_type = raw[1];
    if !is_valid_frame_type(frame_type) {
        return Err(format!("unknown frame type: {frame_type}"));
    }
    let msg_id = u32::from_be_bytes([raw[2], raw[3], raw[4], raw[5]]);
    let chunk_idx = u16::from_be_bytes([raw[6], raw[7]]);
    let total_chunks = u16::from_be_bytes([raw[8], raw[9]]);
    if total_chunks < 1 || chunk_idx >= total_chunks {
        return Err("invalid chunk bounds".to_string());
    }
    Ok(DecodedFrame {
        version,
        frame_type,
        msg_id,
        chunk_idx,
        total_chunks,
        payload: raw[LIVE_CONTROL_P2P_FRAME_HEADER_BYTES..].to_vec(),
    })
}

pub fn encode_text_chunks(text: &str, msg_id: u32) -> Result<Vec<Vec<u8>>, String> {
    let bytes = text.as_bytes();
    if bytes.len() > LIVE_CONTROL_P2P_MAX_MESSAGE_BYTES {
        return Err(format!(
            "message exceeds max size ({LIVE_CONTROL_P2P_MAX_MESSAGE_BYTES} bytes)"
        ));
    }
    let total_chunks_usize = if bytes.is_empty() {
        1
    } else {
        bytes.len().div_ceil(LIVE_CONTROL_P2P_MAX_PAYLOAD_BYTES)
    };
    if total_chunks_usize > u16::MAX as usize {
        return Err("message requires too many chunks".to_string());
    }
    let total_chunks = total_chunks_usize as u16;
    let mut out = Vec::with_capacity(total_chunks_usize);
    for idx in 0..total_chunks_usize {
        let start = idx * LIVE_CONTROL_P2P_MAX_PAYLOAD_BYTES;
        let end = (start + LIVE_CONTROL_P2P_MAX_PAYLOAD_BYTES).min(bytes.len());
        out.push(encode_frame(
            FRAME_TEXT,
            msg_id,
            idx as u16,
            total_chunks,
            &bytes[start..end],
        )?);
    }
    Ok(out)
}

pub fn encode_control_frame(frame_type: u8, msg_id: u32, reason: Option<&str>) -> Result<Vec<u8>, String> {
    if frame_type == FRAME_TEXT {
        return Err("encode_control_frame does not accept TEXT".to_string());
    }
    let raw = reason.map(str::as_bytes).unwrap_or(&[]);
    let bounded = &raw[..raw.len().min(LIVE_CONTROL_P2P_MAX_PAYLOAD_BYTES)];
    encode_frame(frame_type, msg_id, 0, 1, bounded)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssembledMessage {
    pub frame_type: u8,
    pub msg_id: u32,
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PushResult {
    Pending,
    Complete(AssembledMessage),
    Dropped(String),
}

struct PendingAssembly {
    frame_type: u8,
    total_chunks: u16,
    received_chunks: usize,
    total_bytes: usize,
    created_at: Instant,
    chunks: Vec<Option<Vec<u8>>>,
}

pub struct Reassembler {
    pending: HashMap<u32, PendingAssembly>,
    max_message_bytes: usize,
    ttl: Duration,
    max_concurrent: usize,
}

impl Default for Reassembler {
    fn default() -> Self {
        Self::new(
            LIVE_CONTROL_P2P_MAX_MESSAGE_BYTES,
            LIVE_CONTROL_P2P_REASSEMBLY_TTL,
            LIVE_CONTROL_P2P_MAX_CONCURRENT_MESSAGES,
        )
    }
}

impl Reassembler {
    pub fn new(max_message_bytes: usize, ttl: Duration, max_concurrent: usize) -> Self {
        Self {
            pending: HashMap::new(),
            max_message_bytes,
            ttl,
            max_concurrent,
        }
    }

    pub fn pending_count(&self) -> usize {
        self.pending.len()
    }

    pub fn clear(&mut self) {
        self.pending.clear();
    }

    pub fn evict_expired(&mut self, now: Instant) {
        self.pending
            .retain(|_, entry| now.saturating_duration_since(entry.created_at) < self.ttl);
    }

    pub fn push(&mut self, raw: &[u8], now: Instant) -> PushResult {
        self.evict_expired(now);
        let frame = match decode_frame(raw) {
            Ok(f) => f,
            Err(e) => return PushResult::Dropped(e),
        };
        if frame.total_chunks == 1 {
            if frame.payload.len() > self.max_message_bytes {
                return PushResult::Dropped("message exceeds max size".to_string());
            }
            return PushResult::Complete(AssembledMessage {
                frame_type: frame.frame_type,
                msg_id: frame.msg_id,
                payload: frame.payload,
            });
        }
        if frame.frame_type != FRAME_TEXT {
            return PushResult::Dropped("control frames cannot be fragmented".to_string());
        }

        let entry = match self.pending.get_mut(&frame.msg_id) {
            Some(existing) => {
                if existing.frame_type != frame.frame_type
                    || existing.total_chunks != frame.total_chunks
                {
                    self.pending.remove(&frame.msg_id);
                    return PushResult::Dropped("chunk metadata mismatch".to_string());
                }
                existing
            }
            None => {
                if self.pending.len() >= self.max_concurrent {
                    return PushResult::Dropped("too many concurrent incomplete messages".to_string());
                }
                self.pending.insert(
                    frame.msg_id,
                    PendingAssembly {
                        frame_type: frame.frame_type,
                        total_chunks: frame.total_chunks,
                        received_chunks: 0,
                        total_bytes: 0,
                        created_at: now,
                        chunks: vec![None; frame.total_chunks as usize],
                    },
                );
                self.pending.get_mut(&frame.msg_id).unwrap()
            }
        };

        let slot = frame.chunk_idx as usize;
        if entry.chunks[slot].is_some() {
            return PushResult::Pending;
        }
        let next_bytes = entry.total_bytes + frame.payload.len();
        if next_bytes > self.max_message_bytes {
            self.pending.remove(&frame.msg_id);
            return PushResult::Dropped("message exceeds max size".to_string());
        }
        entry.chunks[slot] = Some(frame.payload);
        entry.received_chunks += 1;
        entry.total_bytes = next_bytes;

        if entry.received_chunks < entry.total_chunks as usize {
            return PushResult::Pending;
        }

        let finished = self.pending.remove(&frame.msg_id).unwrap();
        let mut merged = Vec::with_capacity(finished.total_bytes);
        for chunk in finished.chunks {
            match chunk {
                Some(bytes) => merged.extend_from_slice(&bytes),
                None => return PushResult::Dropped("missing chunk during assembly".to_string()),
            }
        }
        PushResult::Complete(AssembledMessage {
            frame_type: finished.frame_type,
            msg_id: frame.msg_id,
            payload: merged,
        })
    }
}

fn parse_ice_servers(value: Option<&Value>) -> Vec<RTCIceServer> {
    let Some(arr) = value.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let urls: Vec<String> = match item.get("urls") {
            Some(Value::String(s)) => vec![s.clone()],
            Some(Value::Array(list)) => list
                .iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect(),
            _ => continue,
        };
        if urls.is_empty() {
            continue;
        }
        let username = item
            .get("username")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let credential = item
            .get("credential")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        out.push(RTCIceServer {
            urls,
            username,
            credential,
            ..Default::default()
        });
    }
    out
}

fn emit_signal(out_tx: &Arc<Mutex<Option<mpsc::UnboundedSender<Value>>>>, payload: Value) {
    let guard = out_tx.clone();
    if let Ok(locked) = guard.try_lock() {
        if let Some(tx) = locked.as_ref() {
            let _ = tx.send(payload);
        }
        return;
    }
    tokio::spawn(async move {
        if let Some(tx) = guard.lock().await.as_ref() {
            let _ = tx.send(payload);
        }
    });
}

async fn emit_signal_async(out_tx: &Arc<Mutex<Option<mpsc::UnboundedSender<Value>>>>, payload: Value) {
    if let Some(tx) = out_tx.lock().await.as_ref() {
        let _ = tx.send(payload);
    }
}

async fn send_dc_text(dc_weak: &Weak<RTCDataChannel>, msg_seq: &AtomicU32, text: &str) -> Result<(), String> {
    let Some(dc) = dc_weak.upgrade() else {
        return Err("dc_dropped".to_string());
    };
    let msg_id = msg_seq.fetch_add(1, Ordering::Relaxed);
    let chunks = encode_text_chunks(text, msg_id)?;
    for chunk in chunks {
        dc.send(&Bytes::from(chunk))
            .await
            .map_err(|e| format!("dc_send:{e}"))?;
    }
    Ok(())
}

async fn send_dc_control(dc_weak: &Weak<RTCDataChannel>, frame_type: u8, msg_id: u32, reason: Option<&str>) {
    let Some(dc) = dc_weak.upgrade() else {
        return;
    };
    if let Ok(frame) = encode_control_frame(frame_type, msg_id, reason) {
        let _ = dc.send(&Bytes::from(frame)).await;
    }
}

fn push_bounded(queue: &mut VecDeque<String>, queued_bytes: &mut usize, text: String) {
    let len = text.len();
    if len > MAX_PENDING_OUTBOUND_BYTES {
        return;
    }
    while queue.len() >= MAX_PENDING_OUTBOUND_FRAMES || *queued_bytes + len > MAX_PENDING_OUTBOUND_BYTES {
        if let Some(old) = queue.pop_front() {
            *queued_bytes = queued_bytes.saturating_sub(old.len());
        } else {
            break;
        }
    }
    *queued_bytes += len;
    queue.push_back(text);
}

type UpstreamWsStream = tokio_tungstenite::WebSocketStream<
    tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
>;

async fn connect_upstream_ws(
    port: u16,
    ws_path: &str,
    subprotocol: Option<&str>,
) -> Result<UpstreamWsStream, String> {
    let url = build_loopback_ws_url(port, ws_path)?;
    let mut request = url
        .into_client_request()
        .map_err(|e| format!("invalid_upstream_request:{e}"))?;
    if let Some(proto) = subprotocol {
        let hdr = HeaderValue::from_str(proto).map_err(|e| format!("invalid_subprotocol:{e}"))?;
        request.headers_mut().insert("Sec-WebSocket-Protocol", hdr);
    }
    let (stream, _) = tokio::time::timeout(
        UPSTREAM_CONNECT_TIMEOUT,
        tokio_tungstenite::connect_async(request),
    )
    .await
    .map_err(|_| "upstream_connect_timeout".to_string())?
    .map_err(|e| format!("upstream_connect_failed:{e}"))?;
    Ok(stream)
}

#[allow(clippy::too_many_arguments)]
async fn run_upstream_coordinator(
    session_id: String,
    local_port: u16,
    ws_path: String,
    subprotocol: Option<String>,
    dc_weak: Weak<RTCDataChannel>,
    out_tx: Arc<Mutex<Option<mpsc::UnboundedSender<Value>>>>,
    msg_seq: Arc<AtomicU32>,
    mut upstream_tx_rx: mpsc::UnboundedReceiver<String>,
    mut reset_rx: mpsc::Receiver<u32>,
    mut cancel_rx: watch::Receiver<bool>,
) {
    let mut pending_outbound: VecDeque<String> = VecDeque::new();
    let mut pending_bytes: usize = 0;
    let mut active_reset_msg_id: Option<u32> = None;

    loop {
        if *cancel_rx.borrow() || dc_weak.strong_count() == 0 {
            return;
        }
        // Drain outbound frames arriving while dialing so early session.init is preserved.
        let connect_fut = connect_upstream_ws(local_port, &ws_path, subprotocol.as_deref());
        tokio::pin!(connect_fut);
        let ws = loop {
            tokio::select! {
                _ = cancel_rx.changed() => return,
                outbound = upstream_tx_rx.recv() => {
                    if let Some(text) = outbound {
                        push_bounded(&mut pending_outbound, &mut pending_bytes, text);
                    }
                }
                reset = reset_rx.recv() => {
                    let Some(reset_id) = reset else { return; };
                    active_reset_msg_id = Some(reset_id);
                    pending_outbound.clear();
                    pending_bytes = 0;
                }
                res = &mut connect_fut => break res,
            }
        };

        let ws = match ws {
            Ok(stream) => stream,
            Err(err) => {
                let fail_id = active_reset_msg_id
                    .take()
                    .unwrap_or_else(|| msg_seq.fetch_add(1, Ordering::Relaxed));
                emit_signal_async(
                    &out_tx,
                    json!({
                        "type": MSG_ERROR,
                        "sessionId": session_id,
                        "code": ERR_UPSTREAM_CONNECT_FAILED,
                        "message": err,
                    }),
                )
                .await;
                send_dc_control(&dc_weak, FRAME_UPSTREAM_CLOSED, fail_id, Some(&err)).await;
                tokio::select! {
                    _ = cancel_rx.changed() => return,
                    reset = reset_rx.recv() => {
                        let Some(reset_id) = reset else { return; };
                        active_reset_msg_id = Some(reset_id);
                        pending_outbound.clear();
                        pending_bytes = 0;
                        continue;
                    }
                }
            }
        };

        let (mut ws_sink, mut ws_read) = ws.split();
        // Flush any buffered frames (e.g. session.init) before announcing upstream ready.
        while let Some(text) = pending_outbound.pop_front() {
            pending_bytes = pending_bytes.saturating_sub(text.len());
            if ws_sink.send(WsMessage::Text(text.into())).await.is_err() {
                break;
            }
        }

        // Notify server signaling FIRST so established=true lands before DC UPSTREAM_READY triggers signaling close.
        let ready_id = active_reset_msg_id
            .take()
            .unwrap_or_else(|| msg_seq.fetch_add(1, Ordering::Relaxed));
        emit_signal_async(
            &out_tx,
            json!({
                "type": MSG_STATUS,
                "sessionId": session_id,
                "state": STATUS_UPSTREAM_CONNECTED,
            }),
        )
        .await;
        send_dc_control(&dc_weak, FRAME_UPSTREAM_READY, ready_id, None).await;

        let mut should_reconnect = false;
        let mut close_reason = String::from(STATUS_UPSTREAM_CLOSED);

        loop {
            tokio::select! {
                _ = cancel_rx.changed() => {
                    let _ = ws_sink.close().await;
                    return;
                }
                reset = reset_rx.recv() => {
                    let _ = ws_sink.close().await;
                    let Some(reset_id) = reset else {
                        return;
                    };
                    active_reset_msg_id = Some(reset_id);
                    should_reconnect = true;
                    break;
                }
                outbound = upstream_tx_rx.recv() => {
                    let Some(text) = outbound else {
                        let _ = ws_sink.close().await;
                        return;
                    };
                    if ws_sink.send(WsMessage::Text(text.into())).await.is_err() {
                        close_reason = "upstream_send_failed".to_string();
                        break;
                    }
                }
                inbound = ws_read.next() => {
                    match inbound {
                        Some(Ok(WsMessage::Text(txt))) => {
                            if send_dc_text(&dc_weak, &msg_seq, &txt).await.is_err() {
                                let _ = ws_sink.close().await;
                                return;
                            }
                        }
                        Some(Ok(WsMessage::Binary(bin))) => {
                            if let Ok(txt) = std::str::from_utf8(&bin) {
                                if send_dc_text(&dc_weak, &msg_seq, txt).await.is_err() {
                                    let _ = ws_sink.close().await;
                                    return;
                                }
                            }
                        }
                        Some(Ok(WsMessage::Ping(p))) => {
                            let _ = ws_sink.send(WsMessage::Pong(p)).await;
                        }
                        Some(Ok(WsMessage::Pong(_))) => {}
                        Some(Ok(WsMessage::Close(_))) | None => {
                            break;
                        }
                        Some(Err(_)) => {
                            close_reason = "upstream_read_error".to_string();
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }

        if should_reconnect {
            pending_outbound.clear();
            pending_bytes = 0;
            while upstream_tx_rx.try_recv().is_ok() {}
            continue;
        }

        send_dc_control(
            &dc_weak,
            FRAME_UPSTREAM_CLOSED,
            msg_seq.fetch_add(1, Ordering::Relaxed),
            Some(&close_reason),
        )
        .await;
        emit_signal_async(
            &out_tx,
            json!({
                "type": MSG_STATUS,
                "sessionId": session_id,
                "state": STATUS_UPSTREAM_CLOSED,
                "detail": close_reason,
            }),
        )
        .await;

        tokio::select! {
            _ = cancel_rx.changed() => return,
            reset = reset_rx.recv() => {
                let Some(reset_id) = reset else { return; };
                active_reset_msg_id = Some(reset_id);
                pending_outbound.clear();
                pending_bytes = 0;
                while upstream_tx_rx.try_recv().is_ok() {}
            }
        }
    }
}

struct ActiveSession {
    session_id: String,
    pc: Arc<RTCPeerConnection>,
    dc_weak: Option<Weak<RTCDataChannel>>,
    dc_opened: Arc<AtomicBool>,
    pending_ice: Vec<RTCIceCandidateInit>,
    remote_desc_set: bool,
    cancel_tx: watch::Sender<bool>,
    closed: Arc<AtomicBool>,
}

async fn teardown_session(
    session: ActiveSession,
    out_tx: &Arc<Mutex<Option<mpsc::UnboundedSender<Value>>>>,
    reason: &str,
    emit_signal_flag: bool,
) {
    if session.closed.swap(true, Ordering::AcqRel) {
        return;
    }
    let _ = session.cancel_tx.send(true);
    if let Some(dc) = session.dc_weak.and_then(|w| w.upgrade()) {
        let _ = dc.close().await;
    }
    let _ = session.pc.close().await;
    if emit_signal_flag {
        emit_signal_async(
            out_tx,
            json!({
                "type": MSG_STATUS,
                "sessionId": session.session_id,
                "state": STATUS_CLOSED,
                "detail": reason,
            }),
        )
        .await;
    }
}

pub struct LiveControlP2pManager {
    out_tx: Arc<Mutex<Option<mpsc::UnboundedSender<Value>>>>,
    active: Arc<Mutex<Option<ActiveSession>>>,
    prepare_timeout: Duration,
}

impl Default for LiveControlP2pManager {
    fn default() -> Self {
        Self::new()
    }
}

impl LiveControlP2pManager {
    pub fn new() -> Self {
        Self {
            out_tx: Arc::new(Mutex::new(None)),
            active: Arc::new(Mutex::new(None)),
            prepare_timeout: LIVE_CONTROL_P2P_HANDSHAKE_TIMEOUT,
        }
    }

    pub fn with_prepare_timeout(mut self, timeout: Duration) -> Self {
        self.prepare_timeout = timeout;
        self
    }

    pub async fn set_outbound(&self, tx: mpsc::UnboundedSender<Value>) {
        *self.out_tx.lock().await = Some(tx);
    }

    pub async fn is_active(&self) -> bool {
        self.active
            .lock()
            .await
            .as_ref()
            .is_some_and(|s| !s.closed.load(Ordering::Acquire))
    }

    pub async fn active_session_id(&self) -> Option<String> {
        self.active
            .lock()
            .await
            .as_ref()
            .filter(|s| !s.closed.load(Ordering::Acquire))
            .map(|s| s.session_id.clone())
    }

    pub async fn active_dc_weak(&self) -> Option<Weak<RTCDataChannel>> {
        self.active
            .lock()
            .await
            .as_ref()
            .and_then(|s| s.dc_weak.clone())
    }

    pub async fn close_all(&self, reason: &str) {
        let taken = self.active.lock().await.take();
        if let Some(session) = taken {
            teardown_session(session, &self.out_tx, reason, false).await;
        }
    }

    /// Tear down only unestablished sessions (before DataChannel opens) when
    /// the signaling WebSocket drops transiently. Established P2P sessions remain live.
    pub async fn close_pending(&self, reason: &str) {
        let taken = {
            let mut guard = self.active.lock().await;
            if guard
                .as_ref()
                .is_some_and(|s| !s.dc_opened.load(Ordering::Acquire))
            {
                guard.take()
            } else {
                None
            }
        };
        if let Some(session) = taken {
            teardown_session(session, &self.out_tx, reason, false).await;
        }
    }

    pub async fn handle_inbound_message(
        &self,
        parsed: &Value,
        out_tx: &mpsc::UnboundedSender<Value>,
    ) -> bool {
        let Some(msg_type) = parsed.get("type").and_then(|v| v.as_str()) else {
            return false;
        };
        if !msg_type.starts_with(MSG_PREFIX) {
            return false;
        }
        *self.out_tx.lock().await = Some(out_tx.clone());
        let session_id = parsed
            .get("sessionId")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        if session_id.is_empty() {
            return true;
        }

        match msg_type {
            MSG_PREPARE => self.handle_prepare(parsed, session_id).await,
            MSG_OFFER => self.handle_offer(parsed, session_id).await,
            MSG_ICE => self.handle_ice(parsed, session_id).await,
            MSG_STOP => self.handle_stop(session_id).await,
            _ => {}
        }
        true
    }

    async fn fail_and_teardown(&self, session_id: &str, code: &str, message: String) {
        let taken = {
            let mut guard = self.active.lock().await;
            if guard.as_ref().is_some_and(|s| s.session_id == session_id) {
                guard.take()
            } else {
                None
            }
        };
        emit_signal_async(
            &self.out_tx,
            json!({ "type": MSG_ERROR, "sessionId": session_id, "code": code, "message": message }),
        )
        .await;
        if let Some(sess) = taken {
            teardown_session(sess, &self.out_tx, code, true).await;
        }
    }

    async fn handle_prepare(&self, parsed: &Value, session_id: String) {
        // Strict validation: only absent or explicit null uses defaults.
        // Wrong JSON types (strings/floats/negatives/booleans) MUST fail closed
        // BEFORE touching or evicting any existing active session.
        let local_port = match parsed.get("localPort") {
            None | Some(Value::Null) => LIVE_CONTROL_P2P_DEFAULT_PORT,
            Some(v) => match v.as_u64() {
                Some(raw) => match validate_local_port(raw) {
                    Ok(p) => p,
                    Err(e) => {
                        emit_signal_async(
                            &self.out_tx,
                            json!({ "type": MSG_ERROR, "sessionId": session_id, "code": ERR_INVALID_REQUEST, "message": e }),
                        )
                        .await;
                        return;
                    }
                },
                None => {
                    emit_signal_async(
                        &self.out_tx,
                        json!({ "type": MSG_ERROR, "sessionId": session_id, "code": ERR_INVALID_REQUEST, "message": "localPort must be an integer" }),
                    )
                    .await;
                    return;
                }
            },
        };
        let ws_path = match parsed.get("wsPath") {
            None | Some(Value::Null) => LIVE_CONTROL_P2P_DEFAULT_WS_PATH.to_string(),
            Some(Value::String(raw)) => match validate_ws_path(raw) {
                Ok(p) => p,
                Err(e) => {
                    emit_signal_async(
                        &self.out_tx,
                        json!({ "type": MSG_ERROR, "sessionId": session_id, "code": ERR_INVALID_REQUEST, "message": e }),
                    )
                    .await;
                    return;
                }
            },
            Some(_) => {
                emit_signal_async(
                    &self.out_tx,
                    json!({ "type": MSG_ERROR, "sessionId": session_id, "code": ERR_INVALID_REQUEST, "message": "wsPath must be a string" }),
                )
                .await;
                return;
            }
        };
        let subprotocol = match parsed.get("subprotocol") {
            None | Some(Value::Null) => None,
            Some(Value::String(raw)) => match validate_subprotocol(Some(raw)) {
                Ok(p) => p,
                Err(e) => {
                    emit_signal_async(
                        &self.out_tx,
                        json!({ "type": MSG_ERROR, "sessionId": session_id, "code": ERR_INVALID_REQUEST, "message": e }),
                    )
                    .await;
                    return;
                }
            },
            Some(_) => {
                emit_signal_async(
                    &self.out_tx,
                    json!({ "type": MSG_ERROR, "sessionId": session_id, "code": ERR_INVALID_REQUEST, "message": "subprotocol must be a string or null" }),
                )
                .await;
                return;
            }
        };
        let takeover = match parsed.get("takeover") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            Some(_) => {
                emit_signal_async(
                    &self.out_tx,
                    json!({ "type": MSG_ERROR, "sessionId": session_id, "code": ERR_INVALID_REQUEST, "message": "takeover must be a boolean" }),
                )
                .await;
                return;
            }
        };
        let ice_servers = parse_ice_servers(parsed.get("iceServers"));

        let previous = {
            let mut guard = self.active.lock().await;
            if let Some(existing) = guard.as_ref() {
                if !existing.closed.load(Ordering::Acquire) {
                    if !takeover {
                        drop(guard);
                        emit_signal_async(
                            &self.out_tx,
                            json!({
                                "type": MSG_ERROR,
                                "sessionId": session_id,
                                "code": ERR_PROVIDER_BUSY,
                                "message": "Another live-control P2P session is already active",
                            }),
                        )
                        .await;
                        return;
                    }
                    guard.take()
                } else {
                    guard.take()
                }
            } else {
                None
            }
        };
        if let Some(prev) = previous {
            teardown_session(prev, &self.out_tx, "takeover", true).await;
        }

        let api = APIBuilder::new().build();
        let pc = match api
            .new_peer_connection(RTCConfiguration {
                ice_servers,
                ..Default::default()
            })
            .await
        {
            Ok(p) => Arc::new(p),
            Err(e) => {
                emit_signal_async(
                    &self.out_tx,
                    json!({
                        "type": MSG_ERROR,
                        "sessionId": session_id,
                        "code": ERR_P2P_CONNECT_FAILED,
                        "message": format!("new_peer_connection:{e}"),
                    }),
                )
                .await;
                return;
            }
        };

        let (cancel_tx, cancel_rx) = watch::channel(false);
        let closed = Arc::new(AtomicBool::new(false));
        let dc_opened = Arc::new(AtomicBool::new(false));
        let disconnect_gen = Arc::new(AtomicU64::new(0));

        // Trickle ICE callback
        let ice_out_tx = Arc::clone(&self.out_tx);
        let ice_sid = session_id.clone();
        pc.on_ice_candidate(Box::new(move |cand: Option<RTCIceCandidate>| {
            let out = Arc::clone(&ice_out_tx);
            let sid = ice_sid.clone();
            Box::pin(async move {
                if let Some(c) = cand {
                    if let Ok(init) = c.to_json() {
                        emit_signal(
                            &out,
                            json!({
                                "type": MSG_ICE,
                                "sessionId": sid,
                                "candidate": {
                                    "candidate": init.candidate,
                                    "sdpMid": init.sdp_mid,
                                    "sdpMLineIndex": init.sdp_mline_index,
                                    "usernameFragment": init.username_fragment,
                                },
                            }),
                        );
                    }
                }
            })
        }));

        // PeerConnection lifecycle teardown
        let state_active = Arc::clone(&self.active);
        let state_out_tx = Arc::clone(&self.out_tx);
        let state_sid = session_id.clone();
        let state_disc_gen = Arc::clone(&disconnect_gen);
        let state_cancel_rx = cancel_rx.clone();
        pc.on_peer_connection_state_change(Box::new(move |pc_state: RTCPeerConnectionState| {
            let active = Arc::clone(&state_active);
            let out = Arc::clone(&state_out_tx);
            let sid = state_sid.clone();
            let disc_gen = Arc::clone(&state_disc_gen);
            let mut cancel_r = state_cancel_rx.clone();
            Box::pin(async move {
                match pc_state {
                    RTCPeerConnectionState::Connected => {
                        disc_gen.fetch_add(1, Ordering::AcqRel);
                    }
                    RTCPeerConnectionState::Disconnected => {
                        let gen = disc_gen.fetch_add(1, Ordering::AcqRel) + 1;
                        tokio::spawn(async move {
                            tokio::select! {
                                _ = cancel_r.changed() => return,
                                _ = tokio::time::sleep(LIVE_CONTROL_P2P_DISCONNECT_GRACE) => {}
                            }
                            if disc_gen.load(Ordering::Acquire) != gen {
                                return;
                            }
                            let taken = {
                                let mut guard = active.lock().await;
                                if guard.as_ref().is_some_and(|s| s.session_id == sid) {
                                    guard.take()
                                } else {
                                    None
                                }
                            };
                            if let Some(sess) = taken {
                                teardown_session(sess, &out, "peer_disconnected", true).await;
                            }
                        });
                    }
                    RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed => {
                        disc_gen.fetch_add(1, Ordering::AcqRel);
                        let taken = {
                            let mut guard = active.lock().await;
                            if guard.as_ref().is_some_and(|s| s.session_id == sid) {
                                guard.take()
                            } else {
                                None
                            }
                        };
                        if let Some(sess) = taken {
                            let reason = if pc_state == RTCPeerConnectionState::Failed {
                                "peer_failed"
                            } else {
                                "peer_closed"
                            };
                            teardown_session(sess, &out, reason, true).await;
                        }
                    }
                    _ => {}
                }
            })
        }));

        // DataChannel bridge handler — captures ONLY Weak<RTCDataChannel> inside
        // callbacks so there is zero Arc reference cycle on takeover/close.
        let dc_sid = session_id.clone();
        let dc_out_tx = Arc::clone(&self.out_tx);
        let dc_active = Arc::clone(&self.active);
        let dc_port = local_port;
        let dc_path = ws_path.clone();
        let dc_subproto = subprotocol.clone();
        let dc_cancel_rx = cancel_rx.clone();
        let dc_closed = Arc::clone(&closed);
        let dc_opened_flag = Arc::clone(&dc_opened);
        pc.on_data_channel(Box::new(move |dc: Arc<RTCDataChannel>| {
            let label = dc.label().to_string();
            if label != LIVE_CONTROL_P2P_CHANNEL {
                return Box::pin(async {});
            }
            let sid = dc_sid.clone();
            let out = Arc::clone(&dc_out_tx);
            let active = Arc::clone(&dc_active);
            let path = dc_path.clone();
            let subproto = dc_subproto.clone();
            let cancel_r = dc_cancel_rx.clone();
            let closed_flag = Arc::clone(&dc_closed);
            let opened_flag = Arc::clone(&dc_opened_flag);
            Box::pin(async move {
                let weak_dc = Arc::downgrade(&dc);
                {
                    let mut guard = active.lock().await;
                    if let Some(sess) = guard.as_mut().filter(|s| s.session_id == sid) {
                        sess.dc_weak = Some(weak_dc.clone());
                    }
                }

                let msg_seq = Arc::new(AtomicU32::new(1));
                let reassembler = Arc::new(Mutex::new(Reassembler::default()));
                let (upstream_tx, upstream_rx) = mpsc::unbounded_channel::<String>();
                let (reset_tx, reset_rx) = mpsc::channel::<u32>(8);

                let open_dc_weak = weak_dc.clone();
                let open_out = Arc::clone(&out);
                let open_sid = sid.clone();
                let open_path = path.clone();
                let open_subproto = subproto.clone();
                let open_seq = Arc::clone(&msg_seq);
                let open_cancel = cancel_r.clone();
                let open_started = Arc::clone(&opened_flag);
                let upstream_rx_slot = Arc::new(Mutex::new(Some(upstream_rx)));
                let reset_rx_slot = Arc::new(Mutex::new(Some(reset_rx)));
                let open_urx = Arc::clone(&upstream_rx_slot);
                let open_rrx = Arc::clone(&reset_rx_slot);
                dc.on_open(Box::new(move || {
                    let dc_w = open_dc_weak.clone();
                    let out_inner = Arc::clone(&open_out);
                    let sid_inner = open_sid.clone();
                    let path_inner = open_path.clone();
                    let sub_inner = open_subproto.clone();
                    let seq_inner = Arc::clone(&open_seq);
                    let cancel_inner = open_cancel.clone();
                    let started_flag = Arc::clone(&open_started);
                    let urx_slot = Arc::clone(&open_urx);
                    let rrx_slot = Arc::clone(&open_rrx);
                    Box::pin(async move {
                        if started_flag.swap(true, Ordering::AcqRel) {
                            return;
                        }
                        emit_signal_async(
                            &out_inner,
                            json!({
                                "type": MSG_STATUS,
                                "sessionId": sid_inner,
                                "state": STATUS_READY,
                            }),
                        )
                        .await;
                        let urx = urx_slot.lock().await.take();
                        let rrx = rrx_slot.lock().await.take();
                        if let (Some(urx), Some(rrx)) = (urx, rrx) {
                            tokio::spawn(run_upstream_coordinator(
                                sid_inner,
                                dc_port,
                                path_inner,
                                sub_inner,
                                dc_w,
                                out_inner,
                                seq_inner,
                                urx,
                                rrx,
                                cancel_inner,
                            ));
                        }
                    })
                }));

                let msg_reassembler = Arc::clone(&reassembler);
                let msg_dc_weak = weak_dc.clone();
                let msg_upstream_tx = upstream_tx.clone();
                let msg_reset_tx = reset_tx.clone();
                let msg_closed = Arc::clone(&closed_flag);
                dc.on_message(Box::new(move |msg: DataChannelMessage| {
                    let reasm = Arc::clone(&msg_reassembler);
                    let dc_w = msg_dc_weak.clone();
                    let utx = msg_upstream_tx.clone();
                    let rtx = msg_reset_tx.clone();
                    let is_closed = Arc::clone(&msg_closed);
                    Box::pin(async move {
                        if is_closed.load(Ordering::Acquire) {
                            return;
                        }
                        let pushed = reasm.lock().await.push(&msg.data, Instant::now());
                        if let PushResult::Complete(assembled) = pushed {
                            match assembled.frame_type {
                                FRAME_TEXT => {
                                    if let Ok(text) = String::from_utf8(assembled.payload) {
                                        let _ = utx.send(text);
                                    }
                                }
                                FRAME_RESET_UPSTREAM => {
                                    let _ = rtx.try_send(assembled.msg_id);
                                }
                                FRAME_PING => {
                                    send_dc_control(&dc_w, FRAME_PONG, assembled.msg_id, None)
                                        .await;
                                }
                                _ => {}
                            }
                        }
                    })
                }));

                let close_active = Arc::clone(&active);
                let close_out = Arc::clone(&out);
                let close_sid = sid.clone();
                dc.on_close(Box::new(move || {
                    let active_inner = Arc::clone(&close_active);
                    let out_inner = Arc::clone(&close_out);
                    let sid_inner = close_sid.clone();
                    Box::pin(async move {
                        let taken = {
                            let mut guard = active_inner.lock().await;
                            if guard.as_ref().is_some_and(|s| s.session_id == sid_inner) {
                                guard.take()
                            } else {
                                None
                            }
                        };
                        if let Some(sess) = taken {
                            teardown_session(sess, &out_inner, "datachannel_closed", true).await;
                        }
                    })
                }));
            })
        }));

        *self.active.lock().await = Some(ActiveSession {
            session_id: session_id.clone(),
            pc,
            dc_weak: None,
            dc_opened: Arc::clone(&dc_opened),
            pending_ice: Vec::new(),
            remote_desc_set: false,
            cancel_tx,
            closed: Arc::clone(&closed),
        });

        // Arm per-session prepare timeout so stalled handshakes never occupy the single-active slot forever.
        let timeout_active = Arc::clone(&self.active);
        let timeout_out = Arc::clone(&self.out_tx);
        let timeout_sid = session_id.clone();
        let timeout_opened = Arc::clone(&dc_opened);
        let mut timeout_cancel = cancel_rx;
        let timeout_dur = self.prepare_timeout;
        tokio::spawn(async move {
            tokio::select! {
                _ = timeout_cancel.changed() => return,
                _ = tokio::time::sleep(timeout_dur) => {}
            }
            if timeout_opened.load(Ordering::Acquire) {
                return;
            }
            let taken = {
                let mut guard = timeout_active.lock().await;
                if guard.as_ref().is_some_and(|s| s.session_id == timeout_sid) {
                    guard.take()
                } else {
                    None
                }
            };
            if let Some(sess) = taken {
                emit_signal_async(
                    &timeout_out,
                    json!({
                        "type": MSG_ERROR,
                        "sessionId": timeout_sid,
                        "code": ERR_HANDSHAKE_TIMEOUT,
                        "message": "Prepare handshake timed out",
                    }),
                )
                .await;
                teardown_session(sess, &timeout_out, ERR_HANDSHAKE_TIMEOUT, true).await;
            }
        });

        emit_signal_async(
            &self.out_tx,
            json!({
                "type": MSG_STATUS,
                "sessionId": session_id,
                "state": STATUS_PREPARING,
            }),
        )
        .await;
    }

    async fn handle_offer(&self, parsed: &Value, session_id: String) {
        let Some(sdp_str) = parsed
            .get("sdp")
            .and_then(|v| v.get("sdp"))
            .and_then(|v| v.as_str())
        else {
            self.fail_and_teardown(&session_id, ERR_INVALID_REQUEST, "missing SDP offer".to_string()).await;
            return;
        };

        let pc = {
            let guard = self.active.lock().await;
            match guard.as_ref() {
                Some(s) if s.session_id == session_id && !s.closed.load(Ordering::Acquire) => {
                    if s.remote_desc_set {
                        return;
                    }
                    Arc::clone(&s.pc)
                }
                _ => {
                    drop(guard);
                    emit_signal_async(
                        &self.out_tx,
                        json!({ "type": MSG_ERROR, "sessionId": session_id, "code": ERR_INVALID_REQUEST, "message": "unknown sessionId for offer" }),
                    )
                    .await;
                    return;
                }
            }
        };

        let offer = match RTCSessionDescription::offer(sdp_str.to_string()) {
            Ok(o) => o,
            Err(e) => {
                self.fail_and_teardown(&session_id, ERR_INVALID_REQUEST, format!("bad_offer:{e}")).await;
                return;
            }
        };
        if let Err(e) = pc.set_remote_description(offer).await {
            self.fail_and_teardown(&session_id, ERR_P2P_CONNECT_FAILED, format!("set_remote_desc:{e}")).await;
            return;
        }

        let queued_ice = {
            let mut guard = self.active.lock().await;
            if let Some(s) = guard.as_mut().filter(|s| s.session_id == session_id) {
                s.remote_desc_set = true;
                std::mem::take(&mut s.pending_ice)
            } else {
                Vec::new()
            }
        };
        for cand in queued_ice {
            let _ = pc.add_ice_candidate(cand).await;
        }

        let answer = match pc.create_answer(None).await {
            Ok(a) => a,
            Err(e) => {
                self.fail_and_teardown(&session_id, ERR_P2P_CONNECT_FAILED, format!("create_answer:{e}")).await;
                return;
            }
        };
        if let Err(e) = pc.set_local_description(answer.clone()).await {
            self.fail_and_teardown(&session_id, ERR_P2P_CONNECT_FAILED, format!("set_local_desc:{e}")).await;
            return;
        }

        emit_signal_async(
            &self.out_tx,
            json!({
                "type": MSG_ANSWER,
                "sessionId": session_id,
                "sdp": {
                    "type": "answer",
                    "sdp": answer.sdp,
                },
            }),
        )
        .await;
    }

    async fn handle_ice(&self, parsed: &Value, session_id: String) {
        let Some(cand_obj) = parsed.get("candidate") else {
            return;
        };
        let Some(candidate) = cand_obj.get("candidate").and_then(|v| v.as_str()) else {
            return;
        };
        if candidate.is_empty() {
            return;
        }
        let init = RTCIceCandidateInit {
            candidate: candidate.to_string(),
            sdp_mid: cand_obj
                .get("sdpMid")
                .and_then(|v| v.as_str())
                .map(String::from),
            sdp_mline_index: cand_obj
                .get("sdpMLineIndex")
                .and_then(|v| v.as_u64())
                .and_then(|n| u16::try_from(n).ok()),
            username_fragment: cand_obj
                .get("usernameFragment")
                .and_then(|v| v.as_str())
                .map(String::from),
        };

        let pc_opt = {
            let mut guard = self.active.lock().await;
            let Some(s) = guard.as_mut().filter(|s| s.session_id == session_id) else {
                return;
            };
            if s.remote_desc_set {
                Some(Arc::clone(&s.pc))
            } else {
                if s.pending_ice.len() < 64 {
                    s.pending_ice.push(init);
                }
                return;
            }
        };
        if let Some(pc) = pc_opt {
            let _ = pc.add_ice_candidate(init).await;
        }
    }

    async fn handle_stop(&self, session_id: String) {
        let taken = {
            let mut guard = self.active.lock().await;
            if guard.as_ref().is_some_and(|s| s.session_id == session_id) {
                guard.take()
            } else {
                None
            }
        };
        if let Some(session) = taken {
            teardown_session(session, &self.out_tx, "stopped", true).await;
        }
    }
}
