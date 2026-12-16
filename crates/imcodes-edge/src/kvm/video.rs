use super::driver::{KvmCapturedFrame, KvmDriver};
use super::{
    KvmError, KVM_ERROR_FRAME_TOO_LARGE, KVM_ERROR_INVALID_REQUEST,
    KVM_ERROR_STREAMER_UNAVAILABLE, KVM_LIMIT_ACTIVE_DEFAULT_FPS, KVM_LIMIT_ACTIVE_INPUT_HOLD_MS,
    KVM_LIMIT_IDLE_MAX_FPS, KVM_LIMIT_IDLE_MIN_FPS, KVM_LIMIT_KEYFRAME_HEARTBEAT_MS,
    KVM_LIMIT_MAX_FPS, KVM_LIMIT_MAX_FRAME_BYTES, KVM_LIMIT_MAX_STREAM_QUEUE_FRAMES,
    KVM_LIMIT_MIN_FPS, KVM_MSG_FRAME, KVM_MSG_STATE, KVM_STREAM_STATE_ERROR,
    KVM_STREAM_STATE_STOPPED, KVM_STREAM_STATE_STREAMING,
};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use reqwest::Response;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, watch, Mutex, Notify};
use tokio::task::JoinHandle;

const MAX_PART_HEADER_BYTES: usize = 16 * 1024;
const MAX_MJPEG_BUFFER_BYTES: usize = KVM_LIMIT_MAX_FRAME_BYTES + 64 * 1024;

#[derive(Debug, Clone)]
pub struct CachedJpegFrame {
    pub bytes: Vec<u8>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub captured_at: Instant,
}

#[derive(Debug, Clone)]
pub struct CapturedBase64Frame {
    pub base64_jpeg: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Debug, Clone)]
struct ViewerSubscription {
    active_fps: u64,
    idle_fps: u64,
}

struct StreamSession {
    stop_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
    forwarder_task: JoinHandle<()>,
}

/// Bounded drop-oldest outbound frame queue so slow WS links never accumulate frames in RAM.
struct BoundedDropOldestFrameQueue {
    capacity: usize,
    items: StdMutex<VecDeque<Value>>,
    notify: Notify,
    closed: std::sync::atomic::AtomicBool,
}

impl BoundedDropOldestFrameQueue {
    fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            items: StdMutex::new(VecDeque::with_capacity(capacity.max(1))),
            notify: Notify::new(),
            closed: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// Pushes a frame, dropping the oldest queued frame if at capacity. Returns how many were dropped.
    fn push_drop_oldest(&self, frame: Value) -> usize {
        let mut dropped = 0usize;
        if let Ok(mut guard) = self.items.lock() {
            while guard.len() >= self.capacity {
                guard.pop_front();
                dropped += 1;
            }
            guard.push_back(frame);
        }
        self.notify.notify_one();
        dropped
    }

    async fn pop(&self) -> Option<Value> {
        loop {
            if let Ok(mut guard) = self.items.lock() {
                if let Some(item) = guard.pop_front() {
                    return Some(item);
                }
            }
            if self.closed.load(Ordering::Acquire) {
                return None;
            }
            self.notify.notified().await;
        }
    }

    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }
}

pub struct KvmVideoController {
    driver: Arc<dyn KvmDriver>,
    viewers: Arc<Mutex<HashMap<String, ViewerSubscription>>>,
    session: Arc<Mutex<Option<StreamSession>>>,
    latest_frame: Arc<Mutex<Option<CachedJpegFrame>>>,
    last_input_epoch_ms: Arc<AtomicU64>,
    seq: Arc<AtomicU64>,
    dropped_frames_total: Arc<AtomicU64>,
}

impl KvmVideoController {
    pub fn new(driver: Arc<dyn KvmDriver>) -> Self {
        Self {
            driver,
            viewers: Arc::new(Mutex::new(HashMap::new())),
            session: Arc::new(Mutex::new(None)),
            latest_frame: Arc::new(Mutex::new(None)),
            last_input_epoch_ms: Arc::new(AtomicU64::new(0)),
            seq: Arc::new(AtomicU64::new(0)),
            dropped_frames_total: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn record_input_activity(&self) {
        self.last_input_epoch_ms
            .store(now_epoch_ms(), Ordering::Release);
    }

    pub fn dropped_frames_count(&self) -> u64 {
        self.dropped_frames_total.load(Ordering::Acquire)
    }

    pub async fn viewer_count(&self) -> usize {
        self.viewers.lock().await.len()
    }

    pub async fn latest_dimensions(&self) -> Option<(u32, u32)> {
        let guard = self.latest_frame.lock().await;
        guard.as_ref().and_then(|f| f.width.zip(f.height))
    }

    pub async fn capture_snapshot_base64(
        &self,
        max_age_ms: Option<u64>,
    ) -> Result<CapturedBase64Frame, KvmError> {
        if let Some(max_age) = max_age_ms {
            if max_age > 0 {
                if let Some(cached) = self.latest_frame.lock().await.clone() {
                    if cached.captured_at.elapsed() <= Duration::from_millis(max_age) {
                        return Ok(CapturedBase64Frame {
                            base64_jpeg: BASE64_STANDARD.encode(&cached.bytes),
                            width: cached.width,
                            height: cached.height,
                        });
                    }
                }
            }
        }
        let frame = self.driver.snapshot().await?;
        let dims = frame
            .width
            .zip(frame.height)
            .or_else(|| parse_jpeg_dimensions(&frame.jpeg_bytes));
        let width = dims.map(|d| d.0);
        let height = dims.map(|d| d.1);
        let base64_jpeg = BASE64_STANDARD.encode(&frame.jpeg_bytes);
        *self.latest_frame.lock().await = Some(CachedJpegFrame {
            bytes: frame.jpeg_bytes,
            width,
            height,
            captured_at: Instant::now(),
        });
        Ok(CapturedBase64Frame {
            base64_jpeg,
            width,
            height,
        })
    }

    pub async fn start_viewer(
        &self,
        payload: &Value,
        capabilities: Vec<String>,
        out_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) -> Result<Value, KvmError> {
        let viewer_id = payload
            .get("viewerId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Missing or invalid viewerId"))?
            .to_string();
        let active_fps = payload
            .get("fps")
            .and_then(|v| v.as_u64())
            .unwrap_or(KVM_LIMIT_ACTIVE_DEFAULT_FPS)
            .clamp(KVM_LIMIT_MIN_FPS, KVM_LIMIT_MAX_FPS);
        let idle_fps = payload
            .get("idleFps")
            .and_then(|v| v.as_u64())
            .unwrap_or(KVM_LIMIT_IDLE_MIN_FPS)
            .clamp(KVM_LIMIT_IDLE_MIN_FPS, KVM_LIMIT_IDLE_MAX_FPS);

        let viewer_count = {
            let mut viewers = self.viewers.lock().await;
            viewers.insert(
                viewer_id,
                ViewerSubscription {
                    active_fps,
                    idle_fps,
                },
            );
            viewers.len()
        };
        // Give newly attached viewers an immediate active burst before decaying to idle_fps.
        self.record_input_activity();

        let mut sess_guard = self.session.lock().await;
        if sess_guard.is_none() {
            let (stop_tx, stop_rx) = watch::channel(false);
            let queue = Arc::new(BoundedDropOldestFrameQueue::new(
                KVM_LIMIT_MAX_STREAM_QUEUE_FRAMES,
            ));

            let queue_reader = Arc::clone(&queue);
            let out_tx_fwd = out_tx.clone();
            let auth_rx_fwd = auth_rx.clone();
            let mut stop_rx_fwd = stop_rx.clone();
            let forwarder_task = tokio::spawn(async move {
                loop {
                    tokio::select! {
                        biased;
                        _ = stop_rx_fwd.changed() => {
                            if *stop_rx_fwd.borrow() {
                                break;
                            }
                        }
                        item = queue_reader.pop() => {
                            let Some(val) = item else { break; };
                            if !*auth_rx_fwd.borrow() {
                                break;
                            }
                            if out_tx_fwd.send(val).is_err() {
                                break;
                            }
                        }
                    }
                }
            });

            let driver = Arc::clone(&self.driver);
            let viewers = Arc::clone(&self.viewers);
            let latest_frame = Arc::clone(&self.latest_frame);
            let last_input = Arc::clone(&self.last_input_epoch_ms);
            let seq = Arc::clone(&self.seq);
            let dropped_total = Arc::clone(&self.dropped_frames_total);
            let caps_for_err = capabilities.clone();
            let out_tx_err = out_tx.clone();
            let auth_rx_err = auth_rx.clone();
            let queue_writer = Arc::clone(&queue);
            let mut stop_rx_loop = stop_rx.clone();

            let task = tokio::spawn(async move {
                let (raw_tx, mut raw_rx) = mpsc::channel::<Result<KvmCapturedFrame, KvmError>>(4);
                let driver_stop = stop_rx_loop.clone();
                let driver_clone = Arc::clone(&driver);
                let driver_handle = tokio::spawn(async move {
                    if let Err(err) = driver_clone.start_stream(raw_tx.clone(), driver_stop).await {
                        let _ = raw_tx.send(Err(err)).await;
                    }
                });

                let mut last_sent_hash: Option<[u8; 32]> = None;
                let mut last_sent_at: Option<Instant> = None;
                let mut last_emit_at: Option<Instant> = None;

                loop {
                    let next_item = tokio::select! {
                        biased;
                        _ = stop_rx_loop.changed() => {
                            if *stop_rx_loop.borrow() {
                                break;
                            }
                            continue;
                        }
                        msg = raw_rx.recv() => msg,
                    };

                    let Some(frame_res) = next_item else {
                        break;
                    };

                    match frame_res {
                        Ok(frame) => {
                            if frame.jpeg_bytes.len() > KVM_LIMIT_MAX_FRAME_BYTES {
                                dropped_total.fetch_add(1, Ordering::Relaxed);
                                continue;
                            }
                            let dims = frame
                                .width
                                .zip(frame.height)
                                .or_else(|| parse_jpeg_dimensions(&frame.jpeg_bytes));
                            let width = dims.map(|d| d.0);
                            let height = dims.map(|d| d.1);

                            *latest_frame.lock().await = Some(CachedJpegFrame {
                                bytes: frame.jpeg_bytes.clone(),
                                width,
                                height,
                                captured_at: Instant::now(),
                            });

                            let (target_active_fps, target_idle_fps) = {
                                let vg = viewers.lock().await;
                                if vg.is_empty() {
                                    break;
                                }
                                let max_active = vg
                                    .values()
                                    .map(|v| v.active_fps)
                                    .max()
                                    .unwrap_or(KVM_LIMIT_ACTIVE_DEFAULT_FPS);
                                let max_idle = vg
                                    .values()
                                    .map(|v| v.idle_fps)
                                    .max()
                                    .unwrap_or(KVM_LIMIT_IDLE_MIN_FPS);
                                (max_active, max_idle)
                            };

                            let now_ms = now_epoch_ms();
                            let last_in = last_input.load(Ordering::Acquire);
                            let is_active = last_in > 0
                                && now_ms.saturating_sub(last_in) <= KVM_LIMIT_ACTIVE_INPUT_HOLD_MS;
                            let target_fps = if is_active {
                                target_active_fps
                            } else {
                                target_idle_fps
                            }
                            .max(KVM_LIMIT_MIN_FPS);
                            let min_interval = Duration::from_millis((1_000 / target_fps).max(1));

                            if let Some(prev_emit) = last_emit_at {
                                if prev_emit.elapsed() < min_interval {
                                    continue;
                                }
                            }

                            let fingerprint = sha256_bytes(&frame.jpeg_bytes);
                            let is_duplicate = last_sent_hash == Some(fingerprint);
                            let heartbeat_due = last_sent_at.is_none_or(|t| {
                                t.elapsed() >= Duration::from_millis(KVM_LIMIT_KEYFRAME_HEARTBEAT_MS)
                            });

                            if is_duplicate && !heartbeat_due {
                                continue;
                            }

                            let seq_num = seq.fetch_add(1, Ordering::Relaxed) + 1;
                            let b64 = BASE64_STANDARD.encode(&frame.jpeg_bytes);
                            let mut payload = json!({
                                "type": KVM_MSG_FRAME,
                                "mimeType": "image/jpeg",
                                "data": b64,
                                "seq": seq_num,
                                "timestampMs": now_ms,
                                "heartbeat": is_duplicate && heartbeat_due,
                            });
                            if let (Some(w), Some(h)) = (width, height) {
                                if let Some(obj) = payload.as_object_mut() {
                                    obj.insert("width".to_string(), json!(w));
                                    obj.insert("height".to_string(), json!(h));
                                }
                            }

                            let dropped = queue_writer.push_drop_oldest(payload);
                            if dropped > 0 {
                                dropped_total.fetch_add(dropped as u64, Ordering::Relaxed);
                            }
                            last_sent_hash = Some(fingerprint);
                            let now_inst = Instant::now();
                            last_sent_at = Some(now_inst);
                            last_emit_at = Some(now_inst);
                        }
                        Err(err) => {
                            if *auth_rx_err.borrow() {
                                let _ = out_tx_err.send(json!({
                                    "type": KVM_MSG_STATE,
                                    "state": KVM_STREAM_STATE_ERROR,
                                    "capabilities": caps_for_err,
                                    "backend": driver.backend_id(),
                                    "error": err.code,
                                    "message": err.message,
                                }));
                            }
                            break;
                        }
                    }
                }

                queue_writer.close();
                driver_handle.abort();
                let _ = driver_handle.await;
            });

            *sess_guard = Some(StreamSession {
                stop_tx,
                task,
                forwarder_task,
            });
        }

        let dims = self.latest_dimensions().await;
        let mut msg = json!({
            "type": KVM_MSG_STATE,
            "state": KVM_STREAM_STATE_STREAMING,
            "capabilities": capabilities,
            "backend": self.driver.backend_id(),
            "viewerCount": viewer_count,
            "fps": active_fps,
        });
        if let Some(req_id) = payload.get("requestId").and_then(|v| v.as_str()) {
            if let Some(obj) = msg.as_object_mut() {
                obj.insert("requestId".to_string(), json!(req_id));
            }
        }
        if let Some((w, h)) = dims {
            if let Some(obj) = msg.as_object_mut() {
                obj.insert("width".to_string(), json!(w));
                obj.insert("height".to_string(), json!(h));
            }
        }
        Ok(msg)
    }

    pub async fn stop_viewer(&self, payload: &Value, capabilities: Vec<String>) -> Value {
        let viewer_id = payload
            .get("viewerId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let remaining = {
            let mut viewers = self.viewers.lock().await;
            if !viewer_id.is_empty() {
                viewers.remove(viewer_id);
            } else {
                viewers.clear();
            }
            viewers.len()
        };
        if remaining == 0 {
            self.stop_session_task().await;
        }
        let mut msg = json!({
            "type": KVM_MSG_STATE,
            "state": if remaining == 0 { KVM_STREAM_STATE_STOPPED } else { KVM_STREAM_STATE_STREAMING },
            "capabilities": capabilities,
            "backend": self.driver.backend_id(),
            "viewerCount": remaining,
        });
        if let Some(req_id) = payload.get("requestId").and_then(|v| v.as_str()) {
            if let Some(obj) = msg.as_object_mut() {
                obj.insert("requestId".to_string(), json!(req_id));
            }
        }
        msg
    }

    pub async fn stop_all(&self) {
        self.viewers.lock().await.clear();
        self.stop_session_task().await;
    }

    async fn stop_session_task(&self) {
        let taken = self.session.lock().await.take();
        if let Some(sess) = taken {
            let _ = sess.stop_tx.send(true);
            let _ = tokio::time::timeout(Duration::from_millis(750), sess.task).await;
            sess.forwarder_task.abort();
            let _ = sess.forwarder_task.await;
        }
    }
}

/// Shared streaming HTTP `multipart/x-mixed-replace` MJPEG parser reused by MJPEG-based drivers.
pub async fn pump_mjpeg_response(
    mut resp: Response,
    frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
    mut stop_rx: watch::Receiver<bool>,
) {
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let boundary = extract_multipart_boundary(content_type).unwrap_or_else(|| "frame".to_string());
    let mut parser = MultipartMjpegParser::new(&boundary);

    loop {
        tokio::select! {
            biased;
            _ = stop_rx.changed() => {
                if *stop_rx.borrow() {
                    break;
                }
            }
            chunk_res = resp.chunk() => {
                match chunk_res {
                    Ok(Some(chunk)) => {
                        let events = parser.push_bytes(&chunk);
                        for ev in events {
                            match ev {
                                Ok(frame) => {
                                    if frame_tx.send(Ok(frame)).await.is_err() {
                                        return;
                                    }
                                }
                                Err(err) => {
                                    if err.code != KVM_ERROR_FRAME_TOO_LARGE {
                                        let _ = frame_tx.send(Err(err)).await;
                                        return;
                                    }
                                }
                            }
                        }
                    }
                    Ok(None) => break,
                    Err(_) => {
                        let _ = frame_tx.send(Err(KvmError::new(
                            KVM_ERROR_STREAMER_UNAVAILABLE,
                            "MJPEG stream disconnected",
                        ))).await;
                        break;
                    }
                }
            }
        }
    }
}

pub fn extract_multipart_boundary(content_type: &str) -> Option<String> {
    for part in content_type.split(';') {
        let trimmed = part.trim();
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim().eq_ignore_ascii_case("boundary") {
                let unquoted = v.trim().trim_matches('"').trim_start_matches('-');
                if !unquoted.is_empty() {
                    return Some(unquoted.to_string());
                }
            }
        }
    }
    None
}

pub struct MultipartMjpegParser {
    delimiter: Vec<u8>,
    buf: Vec<u8>,
    state: ParserState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ParserState {
    SeekBoundary,
    ReadHeaders,
    ReadBody { content_length: Option<usize> },
    SkipOversizedPart,
}

impl MultipartMjpegParser {
    pub fn new(boundary: &str) -> Self {
        let clean = boundary.trim().trim_start_matches('-');
        let delimiter = format!("--{clean}").into_bytes();
        Self {
            delimiter,
            buf: Vec::with_capacity(64 * 1024),
            state: ParserState::SeekBoundary,
        }
    }

    pub fn push_bytes(&mut self, bytes: &[u8]) -> Vec<Result<KvmCapturedFrame, KvmError>> {
        let mut out = Vec::new();
        if bytes.is_empty() {
            return out;
        }
        if self.buf.len().saturating_add(bytes.len()) > MAX_MJPEG_BUFFER_BYTES
            && matches!(self.state, ParserState::SeekBoundary | ParserState::ReadHeaders)
        {
            self.buf.clear();
            self.state = ParserState::SeekBoundary;
        }
        self.buf.extend_from_slice(bytes);

        loop {
            match self.state {
                ParserState::SeekBoundary => {
                    let Some(pos) = find_subslice(&self.buf, &self.delimiter) else {
                        if self.buf.len() > self.delimiter.len() + 8 {
                            let keep = self.delimiter.len() + 8;
                            let drain = self.buf.len() - keep;
                            self.buf.drain(..drain);
                        }
                        break;
                    };
                    let after_delim = pos + self.delimiter.len();
                    if self.buf.len() < after_delim + 2 {
                        break;
                    }
                    if &self.buf[after_delim..after_delim + 2] == b"--" {
                        self.buf.drain(..after_delim + 2);
                        self.state = ParserState::SeekBoundary;
                        continue;
                    }
                    if self.buf[after_delim] == b'\r' && self.buf[after_delim + 1] == b'\n' {
                        self.buf.drain(..after_delim + 2);
                    } else if self.buf[after_delim] == b'\n' {
                        self.buf.drain(..after_delim + 1);
                    } else {
                        self.buf.drain(..after_delim);
                        continue;
                    }
                    self.state = ParserState::ReadHeaders;
                }
                ParserState::ReadHeaders => {
                    let header_end = find_subslice(&self.buf, b"\r\n\r\n")
                        .map(|p| (p, 4usize))
                        .or_else(|| find_subslice(&self.buf, b"\n\n").map(|p| (p, 2usize)));
                    let Some((end, sep_len)) = header_end else {
                        if self.buf.len() > MAX_PART_HEADER_BYTES {
                            self.buf.clear();
                            self.state = ParserState::SeekBoundary;
                        }
                        break;
                    };
                    let headers_text = String::from_utf8_lossy(&self.buf[..end]).to_string();
                    let content_length = parse_content_length(&headers_text);
                    self.buf.drain(..end + sep_len);
                    if let Some(len) = content_length {
                        if len > KVM_LIMIT_MAX_FRAME_BYTES {
                            out.push(Err(KvmError::new(
                                KVM_ERROR_FRAME_TOO_LARGE,
                                "MJPEG frame Content-Length exceeds limit",
                            )));
                            self.state = ParserState::SkipOversizedPart;
                            continue;
                        }
                    }
                    self.state = ParserState::ReadBody { content_length };
                }
                ParserState::ReadBody {
                    content_length: Some(len),
                } => {
                    if self.buf.len() < len {
                        break;
                    }
                    let frame_bytes: Vec<u8> = self.buf.drain(..len).collect();
                    let dims = parse_jpeg_dimensions(&frame_bytes);
                    out.push(Ok(KvmCapturedFrame {
                        jpeg_bytes: frame_bytes,
                        width: dims.map(|d| d.0),
                        height: dims.map(|d| d.1),
                    }));
                    self.state = ParserState::SeekBoundary;
                }
                ParserState::ReadBody {
                    content_length: None,
                } => {
                    if let Some(pos) = find_subslice(&self.buf, &self.delimiter) {
                        if pos > KVM_LIMIT_MAX_FRAME_BYTES {
                            self.buf.drain(..pos);
                            out.push(Err(KvmError::new(
                                KVM_ERROR_FRAME_TOO_LARGE,
                                "MJPEG frame exceeds max frame bytes",
                            )));
                            self.state = ParserState::SeekBoundary;
                            continue;
                        }
                        let mut end = pos;
                        if end >= 2 && self.buf[end - 2] == b'\r' && self.buf[end - 1] == b'\n' {
                            end -= 2;
                        } else if end >= 1 && self.buf[end - 1] == b'\n' {
                            end -= 1;
                        }
                        let frame_bytes = self.buf[..end].to_vec();
                        self.buf.drain(..pos);
                        if !frame_bytes.is_empty() {
                            let dims = parse_jpeg_dimensions(&frame_bytes);
                            out.push(Ok(KvmCapturedFrame {
                                jpeg_bytes: frame_bytes,
                                width: dims.map(|d| d.0),
                                height: dims.map(|d| d.1),
                            }));
                        }
                        self.state = ParserState::SeekBoundary;
                    } else if self.buf.len() > KVM_LIMIT_MAX_FRAME_BYTES {
                        let keep = self.delimiter.len() + 4;
                        let drain = self.buf.len().saturating_sub(keep);
                        self.buf.drain(..drain);
                        out.push(Err(KvmError::new(
                            KVM_ERROR_FRAME_TOO_LARGE,
                            "MJPEG frame exceeded max frame bytes before boundary",
                        )));
                        self.state = ParserState::SkipOversizedPart;
                    } else {
                        break;
                    }
                }
                ParserState::SkipOversizedPart => {
                    let Some(pos) = find_subslice(&self.buf, &self.delimiter) else {
                        let keep = self.delimiter.len() + 4;
                        if self.buf.len() > keep {
                            let drain = self.buf.len() - keep;
                            self.buf.drain(..drain);
                        }
                        break;
                    };
                    self.buf.drain(..pos);
                    self.state = ParserState::SeekBoundary;
                }
            }
        }
        out
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn parse_content_length(headers: &str) -> Option<usize> {
    for line in headers.lines() {
        if let Some((name, val)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                if let Ok(len) = val.trim().parse::<usize>() {
                    return Some(len);
                }
            }
        }
    }
    None
}

/// Parses width and height from a JPEG SOF0/SOF1/SOF2 marker without pixel decoding.
pub fn parse_jpeg_dimensions(data: &[u8]) -> Option<(u32, u32)> {
    if data.len() < 4 || data[0] != 0xFF || data[1] != 0xD8 {
        return None;
    }
    let mut i = 2usize;
    while i + 1 < data.len() {
        if data[i] != 0xFF {
            i += 1;
            continue;
        }
        while i < data.len() && data[i] == 0xFF {
            i += 1;
        }
        if i >= data.len() {
            break;
        }
        let marker = data[i];
        i += 1;
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if marker == 0x00 || (0xD0..=0xD8).contains(&marker) {
            continue;
        }
        if i + 2 > data.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([data[i], data[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > data.len() {
            break;
        }
        if matches!(marker, 0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF) && seg_len >= 7
        {
            let height = u16::from_be_bytes([data[i + 3], data[i + 4]]) as u32;
            let width = u16::from_be_bytes([data[i + 5], data[i + 6]]) as u32;
            if width > 0 && height > 0 {
                return Some((width, height));
            }
        }
        i += seg_len;
    }
    None
}

fn sha256_bytes(bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
