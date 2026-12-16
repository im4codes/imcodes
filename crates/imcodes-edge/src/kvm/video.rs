use super::driver::{KvmCapturedFrame, KvmDriver};
use super::{
    is_non_empty_bounded_utf16, KvmError, KVM_ERROR_AUTH_FAILED, KVM_ERROR_DRIVER_NOT_IMPLEMENTED,
    KVM_ERROR_FRAME_TOO_LARGE, KVM_ERROR_INVALID_REQUEST, KVM_ERROR_KVM_UNAVAILABLE,
    KVM_ERROR_STREAMER_UNAVAILABLE, KVM_LIMIT_ACTIVE_DEFAULT_FPS, KVM_LIMIT_ACTIVE_INPUT_HOLD_MS,
    KVM_LIMIT_IDLE_MAX_FPS, KVM_LIMIT_IDLE_MIN_FPS, KVM_LIMIT_KEYFRAME_HEARTBEAT_MS,
    KVM_LIMIT_MAX_FPS, KVM_LIMIT_MAX_FRAME_BYTES, KVM_LIMIT_MAX_IMAGE_DIMENSION,
    KVM_LIMIT_MAX_REQUEST_ID_CHARS, KVM_LIMIT_MAX_STREAM_QUEUE_FRAMES,
    KVM_LIMIT_MAX_VIEWER_SESSION_ID_CHARS, KVM_LIMIT_MIN_FPS, KVM_MSG_FRAME, KVM_MSG_STATE,
    KVM_STREAM_STATE_ERROR, KVM_STREAM_STATE_STOPPED, KVM_STREAM_STATE_STREAMING,
};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use reqwest::Response;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, watch, Mutex, Notify};
use tokio::task::JoinHandle;

const MAX_PART_HEADER_BYTES: usize = 16 * 1024;
const MAX_MJPEG_BUFFER_BYTES: usize = KVM_LIMIT_MAX_FRAME_BYTES + 64 * 1024;
const DEFAULT_FIRST_FRAME_TIMEOUT: Duration = Duration::from_millis(2_500);
const DEFAULT_STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(8);
const DEFAULT_STREAM_RETRY_MIN: Duration = Duration::from_millis(1_500);
const DEFAULT_STREAM_RETRY_MAX: Duration = Duration::from_millis(15_000);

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
pub struct PendingVideoFrame {
    pub jpeg_bytes: Vec<u8>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub seq: u64,
    pub timestamp_ms: u64,
    pub heartbeat: bool,
}

impl PendingVideoFrame {
    pub fn into_ws_value(self) -> Value {
        let mut payload = json!({
            "type": KVM_MSG_FRAME,
            "mimeType": "image/jpeg",
            "data": BASE64_STANDARD.encode(&self.jpeg_bytes),
            "seq": self.seq,
            "timestampMs": self.timestamp_ms,
            "heartbeat": self.heartbeat,
        });
        if let (Some(w), Some(h)) = (self.width, self.height) {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("width".to_string(), json!(w));
                obj.insert("height".to_string(), json!(h));
            }
        }
        payload
    }
}

#[derive(Debug, Clone)]
struct ViewerSubscription {
    active_fps: u64,
    idle_fps: u64,
}

struct StreamSession {
    generation: u64,
    stop_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
}

#[derive(Default)]
struct VideoSessionState {
    viewers: HashMap<String, ViewerSubscription>,
    session: Option<StreamSession>,
    next_gen: u64,
}

/// Bounded drop-oldest outbound frame queue so slow WS links never accumulate frames in RAM.
pub struct BoundedDropOldestFrameQueue {
    capacity: usize,
    items: StdMutex<VecDeque<PendingVideoFrame>>,
    notify: Notify,
    closed: AtomicBool,
}

impl BoundedDropOldestFrameQueue {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            items: StdMutex::new(VecDeque::with_capacity(capacity.max(1))),
            notify: Notify::new(),
            closed: AtomicBool::new(false),
        }
    }

    /// Pushes a frame, dropping the oldest queued frame if at capacity. Returns how many were dropped.
    pub fn push_drop_oldest(&self, frame: PendingVideoFrame) -> usize {
        if self.closed.load(Ordering::Acquire) {
            return 0;
        }
        let mut dropped = 0usize;
        if let Ok(mut guard) = self.items.lock() {
            if self.closed.load(Ordering::Acquire) {
                return 0;
            }
            while guard.len() >= self.capacity {
                guard.pop_front();
                dropped += 1;
            }
            guard.push_back(frame);
        }
        self.notify.notify_one();
        dropped
    }

    pub async fn pop(&self) -> Option<PendingVideoFrame> {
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

    pub fn len(&self) -> usize {
        self.items.lock().map(|g| g.len()).unwrap_or(0)
    }

    pub fn clear(&self) {
        if let Ok(mut guard) = self.items.lock() {
            guard.clear();
        }
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::Release);
        if let Ok(mut guard) = self.items.lock() {
            guard.clear();
        }
        self.notify.notify_waiters();
    }
}

#[derive(Clone, Copy)]
struct StreamTimings {
    first_frame_timeout: Duration,
    stream_idle_timeout: Duration,
    retry_min: Duration,
    retry_max: Duration,
}

impl Default for StreamTimings {
    fn default() -> Self {
        Self {
            first_frame_timeout: DEFAULT_FIRST_FRAME_TIMEOUT,
            stream_idle_timeout: DEFAULT_STREAM_IDLE_TIMEOUT,
            retry_min: DEFAULT_STREAM_RETRY_MIN,
            retry_max: DEFAULT_STREAM_RETRY_MAX,
        }
    }
}

pub struct KvmVideoController {
    driver: Arc<dyn KvmDriver>,
    state: Arc<Mutex<VideoSessionState>>,
    outbound_queue: Arc<StdMutex<Arc<BoundedDropOldestFrameQueue>>>,
    latest_frame: Arc<Mutex<Option<CachedJpegFrame>>>,
    viewer_count_atomic: Arc<AtomicUsize>,
    last_input_epoch_ms: Arc<AtomicU64>,
    seq: Arc<AtomicU64>,
    dropped_frames_total: Arc<AtomicU64>,
    timings: Arc<RwLock<StreamTimings>>,
    conn_gen: Arc<AtomicU64>,
    hid_gen: Arc<AtomicU64>,
    hid: Option<Arc<super::hid::KvmHidController>>,
}

impl KvmVideoController {
    pub fn new(driver: Arc<dyn KvmDriver>) -> Self {
        Self::new_with_gens(
            driver,
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicU64::new(0)),
        )
    }

    pub fn new_with_gens(
        driver: Arc<dyn KvmDriver>,
        conn_gen: Arc<AtomicU64>,
        hid_gen: Arc<AtomicU64>,
    ) -> Self {
        Self::new_with_controllers(driver, conn_gen, hid_gen, None)
    }

    pub fn new_with_controllers(
        driver: Arc<dyn KvmDriver>,
        conn_gen: Arc<AtomicU64>,
        hid_gen: Arc<AtomicU64>,
        hid: Option<Arc<super::hid::KvmHidController>>,
    ) -> Self {
        Self {
            driver,
            state: Arc::new(Mutex::new(VideoSessionState::default())),
            outbound_queue: Arc::new(StdMutex::new(Arc::new(BoundedDropOldestFrameQueue::new(
                KVM_LIMIT_MAX_STREAM_QUEUE_FRAMES,
            )))),
            latest_frame: Arc::new(Mutex::new(None)),
            viewer_count_atomic: Arc::new(AtomicUsize::new(0)),
            last_input_epoch_ms: Arc::new(AtomicU64::new(0)),
            seq: Arc::new(AtomicU64::new(0)),
            dropped_frames_total: Arc::new(AtomicU64::new(0)),
            timings: Arc::new(RwLock::new(StreamTimings::default())),
            conn_gen,
            hid_gen,
            hid,
        }
    }

    #[cfg(test)]
    pub fn set_stream_timings_for_test(
        &self,
        first_frame_timeout: Duration,
        retry_min: Duration,
        retry_max: Duration,
    ) {
        if let Ok(mut guard) = self.timings.write() {
            let idle = guard.stream_idle_timeout;
            *guard = StreamTimings {
                first_frame_timeout,
                stream_idle_timeout: idle,
                retry_min,
                retry_max,
            };
        }
    }

    #[cfg(test)]
    pub fn set_stream_idle_timeout_for_test(&self, stream_idle_timeout: Duration) {
        if let Ok(mut guard) = self.timings.write() {
            guard.stream_idle_timeout = stream_idle_timeout;
        }
    }

    pub fn frame_queue(&self) -> Arc<BoundedDropOldestFrameQueue> {
        self.outbound_queue
            .lock()
            .map(|g| Arc::clone(&*g))
            .unwrap_or_else(|_| {
                Arc::new(BoundedDropOldestFrameQueue::new(
                    KVM_LIMIT_MAX_STREAM_QUEUE_FRAMES,
                ))
            })
    }

    pub fn bind_frame_queue(&self, queue: Arc<BoundedDropOldestFrameQueue>) {
        if let Ok(mut guard) = self.outbound_queue.lock() {
            guard.close();
            *guard = queue;
        }
    }

    pub fn has_active_viewers(&self) -> bool {
        self.viewer_count_atomic.load(Ordering::Acquire) > 0
    }

    pub fn record_input_activity(&self) {
        self.last_input_epoch_ms
            .store(now_epoch_ms(), Ordering::Release);
    }

    pub fn dropped_frames_count(&self) -> u64 {
        self.dropped_frames_total.load(Ordering::Acquire)
    }

    pub async fn viewer_count(&self) -> usize {
        self.state.lock().await.viewers.len()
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
        let dims = sanitize_frame_dims(
            frame
                .width
                .zip(frame.height)
                .or_else(|| parse_jpeg_dimensions(&frame.jpeg_bytes)),
        );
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
        self.start_viewer_for_conn(None, payload, capabilities, out_tx, auth_rx)
            .await
    }

    pub async fn start_viewer_for_conn(
        &self,
        expected_conn_gen: Option<u64>,
        payload: &Value,
        capabilities: Vec<String>,
        out_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) -> Result<Value, KvmError> {
        let req_id = parse_optional_request_id(payload)?;
        let viewer_id = payload
            .get("viewerId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| is_non_empty_bounded_utf16(s, KVM_LIMIT_MAX_VIEWER_SESSION_ID_CHARS))
            .ok_or_else(|| {
                KvmError::new(KVM_ERROR_INVALID_REQUEST, "Missing or invalid viewerId")
            })?
            .to_string();

        let active_fps = match payload.get("fps") {
            None => KVM_LIMIT_ACTIVE_DEFAULT_FPS,
            Some(v) => v
                .as_u64()
                .filter(|&n| (KVM_LIMIT_MIN_FPS..=KVM_LIMIT_MAX_FPS).contains(&n))
                .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid fps"))?,
        };
        let idle_fps = match payload.get("idleFps") {
            None => KVM_LIMIT_IDLE_MIN_FPS,
            Some(v) => v
                .as_u64()
                .filter(|&n| (KVM_LIMIT_IDLE_MIN_FPS..=KVM_LIMIT_IDLE_MAX_FPS).contains(&n))
                .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid idleFps"))?,
        };

        let mut st = self.state.lock().await;
        if let Some(expected_gen) = expected_conn_gen {
            if self.conn_gen.load(Ordering::Acquire) != expected_gen || !*auth_rx.borrow() {
                return Err(KvmError::new(
                    KVM_ERROR_KVM_UNAVAILABLE,
                    "Connection closed before video stream start",
                ));
            }
        }
        st.viewers.insert(
            viewer_id,
            ViewerSubscription {
                active_fps,
                idle_fps,
            },
        );
        let viewer_count = st.viewers.len();
        self.viewer_count_atomic.store(viewer_count, Ordering::Release);
        // Give newly attached viewers an immediate active burst before decaying to idle_fps.
        self.record_input_activity();

        if st.session.is_none() {
            st.next_gen = st.next_gen.wrapping_add(1);
            let my_gen = st.next_gen;
            let (stop_tx, stop_rx) = watch::channel(false);

            let driver = Arc::clone(&self.driver);
            let state = Arc::clone(&self.state);
            let outbound_queue_ref = Arc::clone(&self.outbound_queue);
            let latest_frame = Arc::clone(&self.latest_frame);
            let last_input = Arc::clone(&self.last_input_epoch_ms);
            let seq = Arc::clone(&self.seq);
            let dropped_total = Arc::clone(&self.dropped_frames_total);
            let viewer_count_atomic = Arc::clone(&self.viewer_count_atomic);
            let caps_for_err = capabilities.clone();
            let out_tx_err = out_tx.clone();
            let auth_rx_err = auth_rx.clone();
            let timings = self.timings.read().map(|t| *t).unwrap_or_default();

            let task = tokio::spawn(async move {
                run_video_capture_loop(
                    my_gen,
                    driver,
                    state,
                    outbound_queue_ref,
                    latest_frame,
                    last_input,
                    seq,
                    dropped_total,
                    viewer_count_atomic,
                    caps_for_err,
                    out_tx_err,
                    auth_rx_err,
                    stop_rx,
                    timings,
                )
                .await;
            });

            st.session = Some(StreamSession {
                generation: my_gen,
                stop_tx,
                task,
            });
        }
        drop(st);

        let dims = self.latest_dimensions().await;
        let mut msg = json!({
            "type": KVM_MSG_STATE,
            "state": KVM_STREAM_STATE_STREAMING,
            "capabilities": capabilities,
            "backend": self.driver.backend_id(),
            "viewerCount": viewer_count,
            "fps": active_fps,
        });
        if let Some(req_id) = req_id {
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

    pub async fn stop_viewer(
        &self,
        payload: &Value,
        capabilities: Vec<String>,
    ) -> Result<(Value, usize), KvmError> {
        self.stop_viewer_for_conn(None, payload, capabilities).await
    }

    pub async fn stop_viewer_for_conn(
        &self,
        expected_conn_gen: Option<u64>,
        payload: &Value,
        capabilities: Vec<String>,
    ) -> Result<(Value, usize), KvmError> {
        let req_id = parse_optional_request_id(payload)?;
        let viewer_id = payload
            .get("viewerId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| is_non_empty_bounded_utf16(s, KVM_LIMIT_MAX_VIEWER_SESSION_ID_CHARS))
            .ok_or_else(|| {
                KvmError::new(KVM_ERROR_INVALID_REQUEST, "Missing or invalid viewerId")
            })?;

        let (remaining, sess_to_stop, release_rx) = {
            let mut st = self.state.lock().await;
            if let Some(expected_gen) = expected_conn_gen {
                if self.conn_gen.load(Ordering::Acquire) != expected_gen {
                    return Err(KvmError::new(
                        KVM_ERROR_KVM_UNAVAILABLE,
                        "Connection closed before video stream stop",
                    ));
                }
            }
            st.viewers.remove(viewer_id);
            let remaining = st.viewers.len();
            self.viewer_count_atomic.store(remaining, Ordering::Release);
            let (sess, rel_rx) = if remaining == 0 {
                self.hid_gen.fetch_add(1, Ordering::AcqRel);
                let rx = self.hid.as_ref().map(|h| h.enqueue_release_all());
                (st.session.take(), rx)
            } else {
                (None, None)
            };
            (remaining, sess, rel_rx)
        };
        if remaining == 0 {
            self.frame_queue().clear();
            stop_taken_session(sess_to_stop).await;
            if let Some(rx) = release_rx {
                let _ = rx.await;
            }
        }
        let mut msg = json!({
            "type": KVM_MSG_STATE,
            "state": if remaining == 0 { KVM_STREAM_STATE_STOPPED } else { KVM_STREAM_STATE_STREAMING },
            "capabilities": capabilities,
            "backend": self.driver.backend_id(),
            "viewerCount": remaining,
        });
        if let Some(req_id) = req_id {
            if let Some(obj) = msg.as_object_mut() {
                obj.insert("requestId".to_string(), json!(req_id));
            }
        }
        Ok((msg, remaining))
    }

    pub async fn stop_all(&self) {
        let (sess_to_stop, release_rx) = {
            let mut st = self.state.lock().await;
            st.viewers.clear();
            self.viewer_count_atomic.store(0, Ordering::Release);
            self.hid_gen.fetch_add(1, Ordering::AcqRel);
            let rx = self.hid.as_ref().map(|h| h.enqueue_release_all());
            (st.session.take(), rx)
        };
        self.frame_queue().clear();
        stop_taken_session(sess_to_stop).await;
        if let Some(rx) = release_rx {
            let _ = rx.await;
        }
    }
}

fn parse_optional_request_id(payload: &Value) -> Result<Option<String>, KvmError> {
    match payload.get("requestId") {
        None => Ok(None),
        Some(Value::String(s)) if is_non_empty_bounded_utf16(s, KVM_LIMIT_MAX_REQUEST_ID_CHARS) => {
            Ok(Some(s.clone()))
        }
        Some(_) => Err(KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid requestId")),
    }
}

fn sanitize_frame_dims(dims: Option<(u32, u32)>) -> Option<(u32, u32)> {
    dims.filter(|&(w, h)| {
        w >= 1
            && h >= 1
            && w <= KVM_LIMIT_MAX_IMAGE_DIMENSION
            && h <= KVM_LIMIT_MAX_IMAGE_DIMENSION
    })
}

async fn stop_taken_session(sess_opt: Option<StreamSession>) {
    if let Some(sess) = sess_opt {
        let _ = sess.stop_tx.send(true);
        let mut task = sess.task;
        if tokio::time::timeout(Duration::from_millis(750), &mut task)
            .await
            .is_err()
        {
            task.abort();
            let _ = task.await;
        }
    }
}

struct FrameEmitter {
    outbound_queue_ref: Arc<StdMutex<Arc<BoundedDropOldestFrameQueue>>>,
    latest_frame: Arc<Mutex<Option<CachedJpegFrame>>>,
    last_input: Arc<AtomicU64>,
    seq: Arc<AtomicU64>,
    dropped_total: Arc<AtomicU64>,
    state: Arc<Mutex<VideoSessionState>>,
    viewer_count_atomic: Arc<AtomicUsize>,
    last_sent_hash: Option<[u8; 32]>,
    last_sent_at: Option<Instant>,
    last_emit_at: Option<Instant>,
}

impl FrameEmitter {
    async fn current_fps_or_empty(&self) -> Option<(u64, u64)> {
        let st = self.state.lock().await;
        if st.viewers.is_empty() {
            self.viewer_count_atomic.store(0, Ordering::Release);
            return None;
        }
        let max_active = st
            .viewers
            .values()
            .map(|v| v.active_fps)
            .max()
            .unwrap_or(KVM_LIMIT_ACTIVE_DEFAULT_FPS);
        let max_idle = st
            .viewers
            .values()
            .map(|v| v.idle_fps)
            .max()
            .unwrap_or(KVM_LIMIT_IDLE_MIN_FPS);
        Some((max_active, max_idle))
    }

    async fn min_interval_ms(&self) -> Option<Duration> {
        let (target_active_fps, target_idle_fps) = self.current_fps_or_empty().await?;
        let now_ms = now_epoch_ms();
        let last_in = self.last_input.load(Ordering::Acquire);
        let is_active =
            last_in > 0 && now_ms.saturating_sub(last_in) <= KVM_LIMIT_ACTIVE_INPUT_HOLD_MS;
        let target_fps = if is_active {
            target_active_fps
        } else {
            target_idle_fps
        }
        .max(KVM_LIMIT_MIN_FPS);
        Some(Duration::from_millis((1_000 / target_fps).max(1)))
    }

    async fn emit_if_accepted(&mut self, frame: KvmCapturedFrame) -> bool {
        if frame.jpeg_bytes.is_empty() || frame.jpeg_bytes.len() > KVM_LIMIT_MAX_FRAME_BYTES {
            self.dropped_total.fetch_add(1, Ordering::Relaxed);
            return true;
        }
        let raw_dims = frame
            .width
            .zip(frame.height)
            .or_else(|| parse_jpeg_dimensions(&frame.jpeg_bytes));
        if let Some((w, h)) = raw_dims {
            if w == 0
                || h == 0
                || w > KVM_LIMIT_MAX_IMAGE_DIMENSION
                || h > KVM_LIMIT_MAX_IMAGE_DIMENSION
            {
                self.dropped_total.fetch_add(1, Ordering::Relaxed);
                return true;
            }
        }
        let width = raw_dims.map(|d| d.0);
        let height = raw_dims.map(|d| d.1);

        *self.latest_frame.lock().await = Some(CachedJpegFrame {
            bytes: frame.jpeg_bytes.clone(),
            width,
            height,
            captured_at: Instant::now(),
        });

        let Some(min_interval) = self.min_interval_ms().await else {
            return false;
        };
        if let Some(prev_emit) = self.last_emit_at {
            if prev_emit.elapsed() < min_interval {
                return true;
            }
        }

        let fingerprint = sha256_bytes(&frame.jpeg_bytes);
        let is_duplicate = self.last_sent_hash == Some(fingerprint);
        let heartbeat_due = self
            .last_sent_at
            .is_none_or(|t| t.elapsed() >= Duration::from_millis(KVM_LIMIT_KEYFRAME_HEARTBEAT_MS));
        if is_duplicate && !heartbeat_due {
            return true;
        }

        let seq_num = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let pending = PendingVideoFrame {
            jpeg_bytes: frame.jpeg_bytes,
            width,
            height,
            seq: seq_num,
            timestamp_ms: now_epoch_ms(),
            heartbeat: is_duplicate && heartbeat_due,
        };
        let queue = self
            .outbound_queue_ref
            .lock()
            .map(|g| Arc::clone(&*g))
            .ok();
        if let Some(q) = queue {
            let dropped = q.push_drop_oldest(pending);
            if dropped > 0 {
                self.dropped_total.fetch_add(dropped as u64, Ordering::Relaxed);
            }
        }
        self.last_sent_hash = Some(fingerprint);
        let now_inst = Instant::now();
        self.last_sent_at = Some(now_inst);
        self.last_emit_at = Some(now_inst);
        true
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_video_capture_loop(
    my_gen: u64,
    driver: Arc<dyn KvmDriver>,
    state: Arc<Mutex<VideoSessionState>>,
    outbound_queue_ref: Arc<StdMutex<Arc<BoundedDropOldestFrameQueue>>>,
    latest_frame: Arc<Mutex<Option<CachedJpegFrame>>>,
    last_input: Arc<AtomicU64>,
    seq: Arc<AtomicU64>,
    dropped_total: Arc<AtomicU64>,
    viewer_count_atomic: Arc<AtomicUsize>,
    caps_for_err: Vec<String>,
    out_tx_err: mpsc::UnboundedSender<Value>,
    auth_rx_err: watch::Receiver<bool>,
    mut stop_rx: watch::Receiver<bool>,
    timings: StreamTimings,
) {
    let mut emitter = FrameEmitter {
        outbound_queue_ref,
        latest_frame,
        last_input,
        seq,
        dropped_total,
        state: Arc::clone(&state),
        viewer_count_atomic,
        last_sent_hash: None,
        last_sent_at: None,
        last_emit_at: None,
    };

    let mut backoff = timings.retry_min;
    let mut emitted_outage_err = false;

    'outer: while !*stop_rx.borrow() {
        if emitter.current_fps_or_empty().await.is_none() {
            break;
        }

        let (raw_tx, mut raw_rx) = mpsc::channel::<Result<KvmCapturedFrame, KvmError>>(4);
        let (attempt_stop_tx, attempt_stop_rx) = watch::channel(false);
        let driver_clone = Arc::clone(&driver);
        let driver_handle = tokio::spawn(async move {
            if let Err(err) = driver_clone.start_stream(raw_tx.clone(), attempt_stop_rx).await {
                let _ = raw_tx.send(Err(err)).await;
            }
        });

        let mut got_first_frame = false;
        let first_frame_deadline = tokio::time::Instant::now() + timings.first_frame_timeout;
        let mut idle_deadline = first_frame_deadline;
        let mut last_stream_err: Option<KvmError> = None;
        let mut fatal_err: Option<KvmError> = None;

        loop {
            if *stop_rx.borrow() {
                let _ = attempt_stop_tx.send(true);
                driver_handle.abort();
                let _ = driver_handle.await;
                break 'outer;
            }

            let active_deadline = if !got_first_frame {
                first_frame_deadline
            } else {
                idle_deadline
            };

            let next_item = tokio::select! {
                biased;
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() {
                        let _ = attempt_stop_tx.send(true);
                        driver_handle.abort();
                        let _ = driver_handle.await;
                        break 'outer;
                    }
                    continue;
                }
                _ = tokio::time::sleep_until(active_deadline) => {
                    last_stream_err = Some(KvmError::new(
                        KVM_ERROR_STREAMER_UNAVAILABLE,
                        if !got_first_frame {
                            "MJPEG stream timed out waiting for first frame"
                        } else {
                            "MJPEG stream stalled without receiving frames"
                        },
                    ));
                    break;
                }
                msg = raw_rx.recv() => msg,
            };

            match next_item {
                Some(Ok(frame)) => {
                    got_first_frame = true;
                    idle_deadline = tokio::time::Instant::now() + timings.stream_idle_timeout;
                    emitted_outage_err = false;
                    backoff = timings.retry_min;
                    if !emitter.emit_if_accepted(frame).await {
                        let _ = attempt_stop_tx.send(true);
                        driver_handle.abort();
                        let _ = driver_handle.await;
                        break 'outer;
                    }
                }
                Some(Err(err)) => {
                    if matches!(
                        err.code,
                        KVM_ERROR_AUTH_FAILED | KVM_ERROR_DRIVER_NOT_IMPLEMENTED
                    ) {
                        fatal_err = Some(err);
                    } else {
                        last_stream_err = Some(err);
                    }
                    break;
                }
                None => {
                    break;
                }
            }
        }

        let _ = attempt_stop_tx.send(true);
        driver_handle.abort();
        let _ = driver_handle.await;

        if let Some(err) = fatal_err {
            emit_video_error_state(
                &auth_rx_err,
                &out_tx_err,
                &caps_for_err,
                &driver.backend_id(),
                &err,
            );
            break 'outer;
        }

        // Snapshot fallback window before attempting stream reconnect.
        let fallback_until = tokio::time::Instant::now() + backoff;
        let mut snapshot_ok_once = false;
        while !*stop_rx.borrow() && tokio::time::Instant::now() < fallback_until {
            let Some(interval) = emitter.min_interval_ms().await else {
                break 'outer;
            };
            let snap_res = tokio::select! {
                biased;
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() {
                        break 'outer;
                    }
                    continue;
                }
                res = driver.snapshot() => res,
            };
            match snap_res {
                Ok(frame) => {
                    snapshot_ok_once = true;
                    emitted_outage_err = false;
                    if !emitter.emit_if_accepted(frame).await {
                        break 'outer;
                    }
                }
                Err(err) => {
                    if matches!(
                        err.code,
                        KVM_ERROR_AUTH_FAILED | KVM_ERROR_DRIVER_NOT_IMPLEMENTED
                    ) {
                        emit_video_error_state(
                            &auth_rx_err,
                            &out_tx_err,
                            &caps_for_err,
                            &driver.backend_id(),
                            &err,
                        );
                        break 'outer;
                    }
                    if !snapshot_ok_once && !emitted_outage_err {
                        let report = last_stream_err.as_ref().unwrap_or(&err);
                        emit_video_error_state(
                            &auth_rx_err,
                            &out_tx_err,
                            &caps_for_err,
                            &driver.backend_id(),
                            report,
                        );
                        emitted_outage_err = true;
                    }
                    break;
                }
            }
            tokio::select! {
                biased;
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() {
                        break 'outer;
                    }
                }
                _ = tokio::time::sleep(interval) => {}
            }
        }

        if !snapshot_ok_once {
            if !emitted_outage_err {
                if let Some(ref err) = last_stream_err {
                    emit_video_error_state(
                        &auth_rx_err,
                        &out_tx_err,
                        &caps_for_err,
                        &driver.backend_id(),
                        err,
                    );
                    emitted_outage_err = true;
                }
            }
            tokio::select! {
                biased;
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() {
                        break 'outer;
                    }
                }
                _ = tokio::time::sleep(backoff) => {}
            }
        }
        backoff = backoff.saturating_mul(2).min(timings.retry_max);
    }

    let mut st = state.lock().await;
    if st.session.as_ref().is_some_and(|s| s.generation == my_gen) {
        st.session = None;
    }
}

fn emit_video_error_state(
    auth_rx: &watch::Receiver<bool>,
    out_tx: &mpsc::UnboundedSender<Value>,
    capabilities: &[String],
    backend: &str,
    err: &KvmError,
) {
    if *auth_rx.borrow() {
        let _ = out_tx.send(json!({
            "type": KVM_MSG_STATE,
            "state": KVM_STREAM_STATE_ERROR,
            "capabilities": capabilities,
            "backend": backend,
            "error": err.code,
            "message": err.message,
        }));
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
