use super::driver::{KvmCapturedFrame, KvmDriver};
use super::encoder::{
    compute_encoder_plan, probe_host_system_ffmpeg_cached_with_env, read_mem_available_mib,
    AnnexBAccessUnit, AnnexBAccessUnitParser, DeviceProbeEnv, EncoderOutputEvent, EncoderPlan,
    EncoderProgressState, FfmpegCapabilities, HostProfile, KvmEncoderBackend, KvmEncoderOptions,
    KvmFrameMimeType, KvmH264EncoderProcess, KvmVideoCodec, OverloadDecision, OverloadMonitor,
    MAX_IN_FLIGHT_ENCODE_FRAMES, SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
};
use super::{
    is_non_empty_bounded_utf16, KvmError, KVM_CAPABILITY_VIDEO_H264, KVM_ERROR_AUTH_FAILED,
    KVM_ERROR_DRIVER_NOT_IMPLEMENTED, KVM_ERROR_FRAME_TOO_LARGE, KVM_ERROR_INVALID_REQUEST,
    KVM_ERROR_KVM_UNAVAILABLE, KVM_ERROR_STREAMER_UNAVAILABLE, KVM_LIMIT_ACTIVE_DEFAULT_FPS,
    KVM_LIMIT_ACTIVE_INPUT_HOLD_MS, KVM_LIMIT_IDLE_MAX_FPS, KVM_LIMIT_IDLE_MIN_FPS,
    KVM_LIMIT_KEYFRAME_HEARTBEAT_MS, KVM_LIMIT_MAX_BITRATE_KBPS, KVM_LIMIT_MAX_FPS,
    KVM_LIMIT_MAX_FRAME_BYTES, KVM_LIMIT_MAX_IMAGE_DIMENSION, KVM_LIMIT_MAX_REQUEST_ID_CHARS,
    KVM_LIMIT_MAX_STREAM_QUEUE_FRAMES, KVM_LIMIT_MAX_VIEWER_SESSION_ID_CHARS,
    KVM_LIMIT_MIN_BITRATE_KBPS, KVM_LIMIT_MIN_FPS, KVM_LIMIT_MIN_STREAM_DIMENSION, KVM_MSG_FRAME,
    KVM_MSG_STATE, KVM_STREAM_STATE_ERROR, KVM_STREAM_STATE_STOPPED, KVM_STREAM_STATE_STREAMING,
};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use reqwest::Response;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex, RwLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, watch, Mutex, Notify};
use tokio::task::JoinHandle;

const MAX_PART_HEADER_BYTES: usize = 16 * 1024;
const MAX_MJPEG_BUFFER_BYTES: usize = KVM_LIMIT_MAX_FRAME_BYTES + 64 * 1024;
const DEFAULT_FIRST_FRAME_TIMEOUT: Duration = Duration::from_millis(2_500);
const DEFAULT_STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(8);
const DEFAULT_STREAM_RETRY_MIN: Duration = Duration::from_millis(1_500);
const DEFAULT_STREAM_RETRY_MAX: Duration = Duration::from_millis(15_000);
const DEFAULT_H264_RECOVERY_BACKOFFS: [Duration; 3] = [
    Duration::from_secs(15),
    Duration::from_secs(30),
    Duration::from_secs(60),
];
const DEFAULT_H264_STABLE_RESET_DURATION: Duration = Duration::from_secs(60);
const DEFAULT_H264_STABLE_MIN_AUS: u64 = 2;
pub(crate) const DEFAULT_ENCODER_WRITE_TIMEOUT: Duration = Duration::from_millis(1_500);
const DEFAULT_ENCODER_STEADY_STALL_MIN: Duration = Duration::from_millis(1_500);
const DEFAULT_NATIVE_ENCODER_STEADY_STALL_MIN: Duration = Duration::from_millis(3_000);
pub(crate) const DEFAULT_ENCODER_COLD_START_STALL_GRACE: Duration = Duration::from_millis(3_500);

pub(crate) fn compute_encoder_stall_limit(
    min_interval: Duration,
    encoder_proc: Option<&dyn EncoderProgressState>,
) -> Duration {
    let steady_min = if encoder_proc.is_some_and(|proc| proc.is_native_v4l2m2m()) {
        DEFAULT_NATIVE_ENCODER_STEADY_STALL_MIN
    } else {
        DEFAULT_ENCODER_STEADY_STALL_MIN
    };
    let base = min_interval.saturating_mul(3).max(steady_min);
    if encoder_proc.is_some_and(|proc| !proc.has_emitted_au()) {
        base.max(DEFAULT_ENCODER_COLD_START_STALL_GRACE)
    } else {
        base
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EncoderAdmissionDecision {
    Feed,
    DeferForBackpressure,
    TripStall,
}

pub(crate) fn evaluate_encoder_admission(
    in_flight_count: usize,
    max_recommended_in_flight: Option<usize>,
    has_emitted_au: bool,
    stall_elapsed: Option<Duration>,
    stall_limit: Duration,
) -> EncoderAdmissionDecision {
    if stall_elapsed.is_some_and(|elapsed| elapsed > stall_limit) {
        return EncoderAdmissionDecision::TripStall;
    }
    if let Some(soft_cap) = max_recommended_in_flight {
        if in_flight_count >= soft_cap {
            return EncoderAdmissionDecision::DeferForBackpressure;
        }
        return EncoderAdmissionDecision::Feed;
    }
    if in_flight_count >= MAX_IN_FLIGHT_ENCODE_FRAMES {
        // Preserve the fast 16-frame swallow watchdog before the first AU; once AUs are
        // actively flowing within stall_limit, coalesce the latest frame instead of
        // prematurely tripping H.264 back to MJPEG.
        return if has_emitted_au {
            EncoderAdmissionDecision::DeferForBackpressure
        } else {
            EncoderAdmissionDecision::TripStall
        };
    }
    EncoderAdmissionDecision::Feed
}

pub(crate) fn should_restart_session_on_viewer_start(
    circuit_broken_to_mjpeg: bool,
    requested_plan: &EncoderPlan,
    new_plan: &EncoderPlan,
    viewer_requested_codec: Option<KvmVideoCodec>,
) -> bool {
    if circuit_broken_to_mjpeg && new_plan.codec == KvmVideoCodec::H264 {
        viewer_requested_codec == Some(KvmVideoCodec::H264)
    } else {
        requested_plan != new_plan
    }
}

pub(crate) fn compute_encoder_write_timeout(
    base_write_timeout: Duration,
    encoder_proc: Option<&dyn EncoderProgressState>,
) -> Duration {
    if encoder_proc.is_some_and(|proc| !proc.has_emitted_au() && proc.in_flight_count() >= 1) {
        base_write_timeout.max(DEFAULT_ENCODER_COLD_START_STALL_GRACE)
    } else {
        base_write_timeout
    }
}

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
pub struct KvmH264Sample {
    pub data: Vec<u8>,
    pub keyframe: bool,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: u64,
    pub bitrate_kbps: u32,
    pub backend: KvmEncoderBackend,
    pub decode_threads: u32,
    pub dropped_frames: u64,
    pub timestamp_ms: u64,
    pub likely_black: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct PendingVideoFrame {
    pub payload_bytes: Vec<u8>,
    pub mime_type: KvmFrameMimeType,
    pub codec: Option<KvmVideoCodec>,
    pub keyframe: Option<bool>,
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
            "mimeType": self.mime_type.as_str(),
            "data": BASE64_STANDARD.encode(&self.payload_bytes),
            "seq": self.seq,
            "timestampMs": self.timestamp_ms,
            "heartbeat": self.heartbeat,
        });
        if let Some(obj) = payload.as_object_mut() {
            if let Some(kf) = self.keyframe {
                obj.insert("keyframe".to_string(), json!(kf));
            }
            if let Some(codec) = self.codec {
                obj.insert("codec".to_string(), json!(codec.as_str()));
            }
            if let (Some(w), Some(h)) = (self.width, self.height) {
                obj.insert("width".to_string(), json!(w));
                obj.insert("height".to_string(), json!(h));
            }
        }
        payload
    }
}

const MAX_CACHED_GOP_AUS: usize = 30;
const MAX_CACHED_GOP_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone)]
struct ViewerSubscription {
    active_fps: u64,
    idle_fps: u64,
    requested_codec: Option<KvmVideoCodec>,
    max_width: Option<u32>,
    max_height: Option<u32>,
    max_bitrate_kbps: Option<u32>,
    webrtc_only: bool,
}

struct StreamSession {
    generation: u64,
    stop_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
}

#[derive(Debug, Clone)]
struct SessionRuntimeStatus {
    generation: u64,
    queue_gen: u64,
    requested_plan: EncoderPlan,
    actual_codec: KvmVideoCodec,
    actual_backend: KvmEncoderBackend,
    actual_fps: u64,
    performance_tier: super::encoder::KvmPerformanceTier,
    circuit_broken_to_mjpeg: bool,
    cached_gop: Vec<AnnexBAccessUnit>,
    cached_gop_bytes: usize,
    gop_incomplete: bool,
    cached_dims: Option<(u32, u32)>,
}

impl SessionRuntimeStatus {
    fn from_initial_plan(generation: u64, queue_gen: u64, plan: &EncoderPlan) -> Self {
        Self {
            generation,
            queue_gen,
            requested_plan: plan.clone(),
            actual_codec: plan.codec,
            actual_backend: plan.backend,
            actual_fps: plan.fps,
            performance_tier: plan.performance_tier,
            circuit_broken_to_mjpeg: false,
            cached_gop: Vec::new(),
            cached_gop_bytes: 0,
            gop_incomplete: false,
            cached_dims: None,
        }
    }

    fn record_gop_au(&mut self, au: AnnexBAccessUnit, dims: Option<(u32, u32)>) {
        self.cached_dims = dims;
        if au.keyframe {
            self.cached_gop_bytes = au.data.len();
            self.cached_gop.clear();
            if au.data.len() <= MAX_CACHED_GOP_BYTES {
                self.cached_gop.push(au);
                self.gop_incomplete = false;
            } else {
                self.gop_incomplete = true;
            }
            return;
        }
        if self.cached_gop.is_empty() || self.gop_incomplete {
            self.gop_incomplete = true;
            return;
        }
        if self.cached_gop.len() < MAX_CACHED_GOP_AUS
            && self.cached_gop_bytes.saturating_add(au.data.len()) <= MAX_CACHED_GOP_BYTES
        {
            self.cached_gop_bytes += au.data.len();
            self.cached_gop.push(au);
        } else {
            self.gop_incomplete = true;
        }
    }
}

#[derive(Default)]
struct VideoSessionState {
    viewers: HashMap<String, ViewerSubscription>,
    runtime: Option<SessionRuntimeStatus>,
    next_gen: u64,
    queue_gen: u64,
    force_idr_seq: u64,
}

impl VideoSessionState {
    fn bump_queue_gen(
        &mut self,
        queue: &BoundedDropOldestFrameQueue,
        queue_gen_atomic: &AtomicU64,
    ) -> u64 {
        self.queue_gen = self.queue_gen.wrapping_add(1);
        queue_gen_atomic.store(self.queue_gen, Ordering::Release);
        queue.reset_for_generation(self.queue_gen);
        self.queue_gen
    }

    fn compute_plan(
        &self,
        host: &HostProfile,
        caps: &FfmpegCapabilities,
        allow_constrained_1080p: bool,
    ) -> EncoderPlan {
        let max_active_fps = self
            .viewers
            .values()
            .map(|v| v.active_fps)
            .max()
            .unwrap_or(KVM_LIMIT_ACTIVE_DEFAULT_FPS);
        let all_want_h264 = !self.viewers.is_empty()
            && self.viewers.values().all(|v| {
                matches!(
                    v.requested_codec,
                    Some(KvmVideoCodec::Auto | KvmVideoCodec::H264)
                )
            });
        let req_codec = if all_want_h264 {
            Some(KvmVideoCodec::H264)
        } else {
            Some(KvmVideoCodec::Mjpeg)
        };
        let req_w = self.viewers.values().filter_map(|v| v.max_width).min();
        let req_h = self.viewers.values().filter_map(|v| v.max_height).min();
        let req_br = self
            .viewers
            .values()
            .filter_map(|v| v.max_bitrate_kbps)
            .min();
        compute_encoder_plan(
            host,
            caps,
            req_codec,
            max_active_fps,
            req_w,
            req_h,
            req_br,
            allow_constrained_1080p,
        )
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct QueuePushOutcome {
    pub dropped: usize,
    pub h264_chain_broken: bool,
    pub needs_active_repair: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum H264ChainFence {
    Clean,
    /// Late-joiner JPEG preview boundary cleared prior delta frames and isolates in-flight
    /// pre-join P-frames until the next real change produces an IDR (no static re-encode).
    AwaitingNextChangeIdr,
    /// Backpressure dropped/evicted an active-GOP delta frame; caller must proactively
    /// emit a standalone repair IDR once `min_interval` allows.
    NeedsActiveRepairIdr,
}

struct FrameQueueState {
    frames: VecDeque<PendingVideoFrame>,
    h264_fence: H264ChainFence,
}

/// Bounded drop-oldest outbound frame queue so slow WS links never accumulate frames in RAM.
pub struct BoundedDropOldestFrameQueue {
    capacity: usize,
    items: StdMutex<FrameQueueState>,
    notify: Notify,
    closed: AtomicBool,
    active_generation: AtomicU64,
}

impl BoundedDropOldestFrameQueue {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            items: StdMutex::new(FrameQueueState {
                frames: VecDeque::with_capacity(capacity.max(1)),
                h264_fence: H264ChainFence::Clean,
            }),
            notify: Notify::new(),
            closed: AtomicBool::new(false),
            active_generation: AtomicU64::new(0),
        }
    }

    pub fn set_generation(&self, gen: u64) {
        self.active_generation.store(gen, Ordering::Release);
    }

    /// Atomically switches the queue generation and clears any stale frames from prior sessions.
    pub fn reset_for_generation(&self, gen: u64) {
        if let Ok(mut guard) = self.items.lock() {
            self.active_generation.store(gen, Ordering::Release);
            guard.frames.clear();
            guard.h264_fence = H264ChainFence::Clean;
        } else {
            self.active_generation.store(gen, Ordering::Release);
        }
    }

    /// Pushes a frame, evicting the oldest non-keyframe first under backpressure so the
    /// latest keyframe is preserved whenever possible. Returns how many frames were dropped.
    pub fn push_drop_oldest(&self, frame: PendingVideoFrame) -> usize {
        self.push_drop_oldest_checked(None, frame).dropped
    }

    /// Pushes a frame only if `active_generation == expected_gen`, preventing late frames
    /// from an older stopped/restarted session generation from leaking to new viewers,
    /// and avoiding breaking an unconsumed active H.264 GOP with orphan P-frames.
    pub fn push_drop_oldest_for_gen(
        &self,
        expected_gen: u64,
        frame: PendingVideoFrame,
    ) -> QueuePushOutcome {
        self.push_drop_oldest_checked(Some(expected_gen), frame)
    }

    /// Atomically establishes a late-joiner JPEG preview boundary inside an H.264 stream:
    /// drops all stale unconsumed queued frames (so neither existing nor late-joining viewers
    /// decode orphan delta frames), enqueues `preview_jpeg`, and fences out any in-flight
    /// pre-join delta frames until the next real change emits a fresh standalone IDR.
    pub fn push_h264_preview_boundary_for_gen(
        &self,
        expected_gen: u64,
        preview_jpeg: PendingVideoFrame,
    ) -> usize {
        if self.closed.load(Ordering::Acquire) {
            return 0;
        }
        let mut dropped = 0usize;
        if let Ok(mut guard) = self.items.lock() {
            if self.closed.load(Ordering::Acquire)
                || self.active_generation.load(Ordering::Acquire) != expected_gen
            {
                return 0;
            }
            dropped = guard.frames.len();
            guard.frames.clear();
            guard.frames.push_back(preview_jpeg);
            if guard.h264_fence != H264ChainFence::NeedsActiveRepairIdr {
                guard.h264_fence = H264ChainFence::AwaitingNextChangeIdr;
            }
        } else {
            return 0;
        }
        self.notify.notify_one();
        dropped
    }

    fn push_drop_oldest_checked(
        &self,
        expected_gen: Option<u64>,
        frame: PendingVideoFrame,
    ) -> QueuePushOutcome {
        if self.closed.load(Ordering::Acquire) {
            return QueuePushOutcome::default();
        }
        let mut dropped = 0usize;
        if let Ok(mut guard) = self.items.lock() {
            if self.closed.load(Ordering::Acquire) {
                return QueuePushOutcome::default();
            }
            if let Some(exp) = expected_gen {
                if self.active_generation.load(Ordering::Acquire) != exp {
                    return QueuePushOutcome::default();
                }
            }
            let is_h264 = frame.mime_type == KvmFrameMimeType::H264;
            let incoming_is_kf = frame.keyframe == Some(true);
            let protect_gop_chain = expected_gen.is_some() && is_h264 && !incoming_is_kf;

            if protect_gop_chain {
                match guard.h264_fence {
                    H264ChainFence::Clean => {}
                    H264ChainFence::AwaitingNextChangeIdr => {
                        return QueuePushOutcome {
                            dropped: 1,
                            h264_chain_broken: true,
                            needs_active_repair: false,
                        };
                    }
                    H264ChainFence::NeedsActiveRepairIdr => {
                        return QueuePushOutcome {
                            dropped: 1,
                            h264_chain_broken: true,
                            needs_active_repair: true,
                        };
                    }
                }
            }

            if incoming_is_kf {
                if is_h264 {
                    guard.h264_fence = H264ChainFence::Clean;
                }
                while guard.frames.len() >= self.capacity {
                    guard.frames.pop_front();
                    dropped += 1;
                }
                // Evicting the front IDR from a full queue (e.g. [IDR, P1] -> [P1]) leaves
                // orphan delta frames whose reference was dropped; purge them too so slow
                // consumers never decode broken P-frames before the new IDR.
                if is_h264 && expected_gen.is_some() && dropped > 0 {
                    while guard.frames.front().is_some_and(|f| {
                        f.mime_type == KvmFrameMimeType::H264 && f.keyframe != Some(true)
                    }) {
                        guard.frames.pop_front();
                        dropped += 1;
                    }
                }
            } else {
                while guard.frames.len() >= self.capacity {
                    if protect_gop_chain {
                        if let Some(idx) = guard
                            .frames
                            .iter()
                            .position(|f| f.mime_type != KvmFrameMimeType::H264)
                        {
                            guard.frames.remove(idx);
                            dropped += 1;
                            continue;
                        }
                        let last_kf_idx =
                            guard.frames.iter().rposition(|f| f.keyframe == Some(true));
                        if last_kf_idx.is_some_and(|kf_idx| kf_idx > 0) {
                            guard.frames.pop_front();
                            dropped += 1;
                            while guard.frames.front().is_some_and(|f| {
                                f.mime_type == KvmFrameMimeType::H264
                                    && f.keyframe != Some(true)
                            }) {
                                guard.frames.pop_front();
                                dropped += 1;
                            }
                        } else {
                            // Queue holds only intact active-GOP frames ([IDR, P1] or [P0, P1]);
                            // drop incoming P-frame and mark chain broken until a fresh IDR arrives.
                            guard.h264_fence = H264ChainFence::NeedsActiveRepairIdr;
                            return QueuePushOutcome {
                                dropped: dropped + 1,
                                h264_chain_broken: true,
                                needs_active_repair: true,
                            };
                        }
                    } else if let Some(non_kf_idx) = guard
                        .frames
                        .iter()
                        .position(|f| f.keyframe != Some(true))
                    {
                        guard.frames.remove(non_kf_idx);
                        dropped += 1;
                    } else if guard.frames.len() > 1 {
                        guard.frames.pop_front();
                        dropped += 1;
                    } else {
                        // Queue capacity is 1 and holds the sole keyframe; drop incoming P-frame.
                        return QueuePushOutcome {
                            dropped: dropped + 1,
                            h264_chain_broken: false,
                            needs_active_repair: false,
                        };
                    }
                }
            }
            guard.frames.push_back(frame);
        } else {
            return QueuePushOutcome::default();
        }
        self.notify.notify_one();
        QueuePushOutcome {
            dropped,
            h264_chain_broken: false,
            needs_active_repair: false,
        }
    }

    pub async fn pop(&self) -> Option<PendingVideoFrame> {
        loop {
            if let Ok(mut guard) = self.items.lock() {
                if let Some(item) = guard.frames.pop_front() {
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
        self.items.lock().map(|g| g.frames.len()).unwrap_or(0)
    }

    pub fn clear(&self) {
        if let Ok(mut guard) = self.items.lock() {
            guard.frames.clear();
            guard.h264_fence = H264ChainFence::Clean;
        }
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::Release);
        if let Ok(mut guard) = self.items.lock() {
            guard.frames.clear();
            guard.h264_fence = H264ChainFence::Clean;
        }
        self.notify.notify_waiters();
    }
}

#[derive(Clone)]
struct StreamTimings {
    first_frame_timeout: Duration,
    stream_idle_timeout: Duration,
    retry_min: Duration,
    retry_max: Duration,
    h264_recovery_backoffs: Vec<Duration>,
    h264_stable_reset_duration: Duration,
    h264_stable_min_aus: u64,
}

impl Default for StreamTimings {
    fn default() -> Self {
        Self {
            first_frame_timeout: DEFAULT_FIRST_FRAME_TIMEOUT,
            stream_idle_timeout: DEFAULT_STREAM_IDLE_TIMEOUT,
            retry_min: DEFAULT_STREAM_RETRY_MIN,
            retry_max: DEFAULT_STREAM_RETRY_MAX,
            h264_recovery_backoffs: DEFAULT_H264_RECOVERY_BACKOFFS.to_vec(),
            h264_stable_reset_duration: DEFAULT_H264_STABLE_RESET_DURATION,
            h264_stable_min_aus: DEFAULT_H264_STABLE_MIN_AUS,
        }
    }
}

pub struct KvmVideoController {
    driver: Arc<dyn KvmDriver>,
    state: Arc<Mutex<VideoSessionState>>,
    session_handle: Arc<Mutex<Option<StreamSession>>>,
    lifecycle_stop_tx: watch::Sender<bool>,
    outbound_queue: Arc<StdMutex<Arc<BoundedDropOldestFrameQueue>>>,
    h264_subscribers: Arc<StdMutex<Vec<mpsc::UnboundedSender<KvmH264Sample>>>>,
    queue_gen_atomic: Arc<AtomicU64>,
    latest_frame: Arc<Mutex<Option<CachedJpegFrame>>>,
    viewer_count_atomic: Arc<AtomicUsize>,
    has_explicit_h264_viewer: Arc<AtomicBool>,
    last_input_epoch_ms: Arc<AtomicU64>,
    seq: Arc<AtomicU64>,
    dropped_frames_total: Arc<AtomicU64>,
    timings: Arc<RwLock<StreamTimings>>,
    conn_gen: Arc<AtomicU64>,
    hid_gen: Arc<AtomicU64>,
    hid: Option<Arc<super::hid::KvmHidController>>,
    encoder_opts: KvmEncoderOptions,
    host_profile: Arc<RwLock<HostProfile>>,
    encoder_caps: Arc<RwLock<FfmpegCapabilities>>,
    encoder_probed: Arc<AtomicBool>,
    encoder_negative_probed_at: Arc<RwLock<Option<Instant>>>,
    negative_reprobe_cooldown: Arc<RwLock<Duration>>,
    encoder_probe_lock: Arc<Mutex<()>>,
    mock_caps_locked: Arc<AtomicBool>,
    probe_env: Arc<RwLock<DeviceProbeEnv>>,
    mem_available_probe: Arc<RwLock<Arc<dyn Fn() -> Option<u64> + Send + Sync>>>,
    write_timeout: Arc<RwLock<Duration>>,
    latest_diagnostics: Arc<RwLock<Option<super::driver::KvmDiagnostics>>>,
    #[cfg(test)]
    recovery_test_hooks: Arc<RwLock<Option<H264RecoveryTestHooks>>>,
}

#[cfg(test)]
#[derive(Clone, Default)]
pub(super) struct H264RecoveryTestHooks {
    pub entered_cache_wait: Arc<Notify>,
    pub exited_stale: Arc<AtomicBool>,
}

impl Drop for KvmVideoController {
    fn drop(&mut self) {
        let _ = self.lifecycle_stop_tx.send(true);
    }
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
        Self::new_with_controllers_and_encoder(
            driver,
            conn_gen,
            hid_gen,
            hid,
            KvmEncoderOptions::default(),
        )
    }

    pub fn new_with_controllers_and_encoder(
        driver: Arc<dyn KvmDriver>,
        conn_gen: Arc<AtomicU64>,
        hid_gen: Arc<AtomicU64>,
        hid: Option<Arc<super::hid::KvmHidController>>,
        encoder_opts: KvmEncoderOptions,
    ) -> Self {
        let host_profile = HostProfile::probe();
        let probe_env = DeviceProbeEnv::probe_host();
        let (lifecycle_stop_tx, _) = watch::channel(false);
        Self {
            driver,
            state: Arc::new(Mutex::new(VideoSessionState::default())),
            session_handle: Arc::new(Mutex::new(None)),
            lifecycle_stop_tx,
            outbound_queue: Arc::new(StdMutex::new(Arc::new(BoundedDropOldestFrameQueue::new(
                KVM_LIMIT_MAX_STREAM_QUEUE_FRAMES,
            )))),
            h264_subscribers: Arc::new(StdMutex::new(Vec::new())),
            queue_gen_atomic: Arc::new(AtomicU64::new(0)),
            latest_frame: Arc::new(Mutex::new(None)),
            viewer_count_atomic: Arc::new(AtomicUsize::new(0)),
            has_explicit_h264_viewer: Arc::new(AtomicBool::new(false)),
            last_input_epoch_ms: Arc::new(AtomicU64::new(0)),
            seq: Arc::new(AtomicU64::new(0)),
            dropped_frames_total: Arc::new(AtomicU64::new(0)),
            timings: Arc::new(RwLock::new(StreamTimings::default())),
            conn_gen,
            hid_gen,
            hid,
            encoder_opts,
            host_profile: Arc::new(RwLock::new(host_profile)),
            encoder_caps: Arc::new(RwLock::new(FfmpegCapabilities::default())),
            encoder_probed: Arc::new(AtomicBool::new(false)),
            encoder_negative_probed_at: Arc::new(RwLock::new(None)),
            negative_reprobe_cooldown: Arc::new(RwLock::new(SYSTEM_PROBE_NEGATIVE_CACHE_TTL)),
            encoder_probe_lock: Arc::new(Mutex::new(())),
            mock_caps_locked: Arc::new(AtomicBool::new(false)),
            probe_env: Arc::new(RwLock::new(probe_env)),
            mem_available_probe: Arc::new(RwLock::new(Arc::new(read_mem_available_mib))),
            write_timeout: Arc::new(RwLock::new(DEFAULT_ENCODER_WRITE_TIMEOUT)),
            latest_diagnostics: Arc::new(RwLock::new(None)),
            #[cfg(test)]
            recovery_test_hooks: Arc::new(RwLock::new(None)),
        }
    }

    pub(crate) fn set_latest_diagnostics(&self, diagnostics: Option<super::driver::KvmDiagnostics>) {
        if let Ok(mut guard) = self.latest_diagnostics.write() {
            *guard = diagnostics;
        }
    }

    #[cfg(test)]
    pub(super) fn latest_diagnostics_for_test(&self) -> Option<super::driver::KvmDiagnostics> {
        self.latest_diagnostics.read().ok().and_then(|g| g.clone())
    }

    pub fn is_h264_probed(&self) -> bool {
        if self.mock_caps_locked.load(Ordering::Acquire)
            || self.encoder_probed.load(Ordering::Acquire)
        {
            return true;
        }
        let cooldown = self
            .negative_reprobe_cooldown
            .read()
            .map(|d| *d)
            .unwrap_or(SYSTEM_PROBE_NEGATIVE_CACHE_TTL);
        self.encoder_negative_probed_at
            .read()
            .ok()
            .and_then(|g| *g)
            .is_some_and(|at| at.elapsed() < cooldown)
    }

    pub fn cached_h264_available(&self) -> bool {
        self.encoder_caps
            .read()
            .map(|c| c.is_h264_available())
            .unwrap_or(false)
    }

    pub async fn probe_h264_available(&self) -> bool {
        if self.is_h264_probed() {
            return self.cached_h264_available();
        }
        let _guard = self.encoder_probe_lock.lock().await;
        if self.is_h264_probed() {
            return self.cached_h264_available();
        }
        let env = if self.encoder_opts.ffmpeg_path.is_none() {
            DeviceProbeEnv::probe_host()
        } else {
            self.probe_env.read().map(|e| e.clone()).unwrap_or_default()
        };
        let negative_cooldown = self
            .negative_reprobe_cooldown
            .read()
            .map(|d| *d)
            .unwrap_or(SYSTEM_PROBE_NEGATIVE_CACHE_TTL);
        let caps = probe_host_system_ffmpeg_cached_with_env(
            &self.encoder_opts,
            env,
            negative_cooldown,
        )
        .await;
        let available = caps.is_h264_available();
        if let Ok(mut guard) = self.encoder_caps.write() {
            *guard = caps;
        }
        if available {
            self.encoder_probed.store(true, Ordering::Release);
            if let Ok(mut guard) = self.encoder_negative_probed_at.write() {
                *guard = None;
            }
        } else {
            self.encoder_probed.store(false, Ordering::Release);
            if let Ok(mut guard) = self.encoder_negative_probed_at.write() {
                *guard = Some(Instant::now());
            }
        }
        available
    }

    pub fn performance_tier_str(&self) -> &'static str {
        let host = self
            .host_profile
            .read()
            .map(|h| h.clone())
            .unwrap_or_else(|_| HostProfile::probe());
        let caps = self
            .encoder_caps
            .read()
            .map(|c| c.clone())
            .unwrap_or_default();
        let tier = compute_encoder_plan(
            &host,
            &caps,
            Some(KvmVideoCodec::Auto),
            KVM_LIMIT_ACTIVE_DEFAULT_FPS,
            None,
            None,
            None,
            self.encoder_opts.allow_constrained_1080p,
        )
        .performance_tier;
        tier.as_str()
    }

    #[cfg(test)]
    pub fn set_host_profile_for_test(&self, host: HostProfile) {
        if let Ok(mut guard) = self.host_profile.write() {
            *guard = host;
        }
    }

    #[cfg(test)]
    pub fn set_negative_reprobe_cooldown_for_test(&self, cooldown: Duration) {
        if let Ok(mut guard) = self.negative_reprobe_cooldown.write() {
            *guard = cooldown;
        }
    }

    #[cfg(test)]
    pub fn set_probe_env_for_test(&self, env: DeviceProbeEnv) {
        if let Ok(mut guard) = self.probe_env.write() {
            *guard = env;
        }
    }

    #[cfg(test)]
    pub fn set_encoder_caps_for_test(&self, caps: FfmpegCapabilities) {
        self.mock_caps_locked.store(true, Ordering::Release);
        self.encoder_probed.store(true, Ordering::Release);
        if let Ok(mut guard) = self.encoder_caps.write() {
            *guard = caps;
        }
    }

    #[cfg(test)]
    pub fn set_mem_available_probe_for_test(
        &self,
        probe: Arc<dyn Fn() -> Option<u64> + Send + Sync>,
    ) {
        if let Ok(mut guard) = self.mem_available_probe.write() {
            *guard = probe;
        }
    }

    #[cfg(test)]
    pub fn set_write_timeout_for_test(&self, timeout: Duration) {
        if let Ok(mut guard) = self.write_timeout.write() {
            *guard = timeout;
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
            guard.first_frame_timeout = first_frame_timeout;
            guard.retry_min = retry_min;
            guard.retry_max = retry_max;
        }
    }

    #[cfg(test)]
    pub fn set_h264_recovery_timings_for_test(
        &self,
        h264_recovery_backoffs: Vec<Duration>,
        h264_stable_reset_duration: Duration,
        h264_stable_min_aus: u64,
    ) {
        if let Ok(mut guard) = self.timings.write() {
            guard.h264_recovery_backoffs = h264_recovery_backoffs;
            guard.h264_stable_reset_duration = h264_stable_reset_duration;
            guard.h264_stable_min_aus = h264_stable_min_aus;
        }
    }

    #[cfg(test)]
    pub(super) fn latest_frame_for_test(&self) -> Arc<Mutex<Option<CachedJpegFrame>>> {
        Arc::clone(&self.latest_frame)
    }

    #[cfg(test)]
    pub(super) fn set_h264_recovery_test_hooks(&self, hooks: H264RecoveryTestHooks) {
        if let Ok(mut guard) = self.recovery_test_hooks.write() {
            *guard = Some(hooks);
        }
    }

    #[cfg(test)]
    pub(super) async fn runtime_active_and_viewers_for_test(&self) -> (bool, usize) {
        let st = self.state.lock().await;
        (st.runtime.is_some(), st.viewers.len())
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

    pub fn subscribe_h264_samples(&self) -> mpsc::UnboundedReceiver<KvmH264Sample> {
        let (tx, rx) = mpsc::unbounded_channel();
        if let Ok(mut subs) = self.h264_subscribers.lock() {
            subs.retain(|s| !s.is_closed());
            subs.push(tx);
        }
        rx
    }

    #[cfg(test)]
    pub fn push_h264_sample_for_test(&self, sample: KvmH264Sample) {
        if let Ok(mut subs) = self.h264_subscribers.lock() {
            subs.retain(|tx| tx.send(sample.clone()).is_ok());
        }
    }

    pub async fn request_force_idr(&self) {
        let mut st = self.state.lock().await;
        st.force_idr_seq = st.force_idr_seq.wrapping_add(1);
    }

    pub async fn replay_cached_h264_gop_to(&self, tx: &mpsc::UnboundedSender<KvmH264Sample>) {
        let st = self.state.lock().await;
        let Some(rt) = st.runtime.as_ref() else {
            return;
        };
        if rt.actual_codec != KvmVideoCodec::H264 || rt.gop_incomplete || rt.cached_gop.is_empty() {
            return;
        }
        let dropped = self.dropped_frames_total.load(Ordering::Relaxed);
        let ts_ms = now_epoch_ms();
        for au in &rt.cached_gop {
            let sample = KvmH264Sample {
                data: au.data.clone(),
                keyframe: au.keyframe,
                width: rt.cached_dims.map(|(w, _)| w),
                height: rt.cached_dims.map(|(_, h)| h),
                fps: rt.actual_fps,
                bitrate_kbps: rt.requested_plan.max_bitrate_kbps,
                backend: rt.actual_backend,
                decode_threads: rt.requested_plan.threads.unwrap_or(0) as u32,
                dropped_frames: dropped,
                timestamp_ms: ts_ms,
                likely_black: None,
            };
            if tx.send(sample).is_err() {
                break;
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn update_viewer_constraints(
        &self,
        viewer_id: &str,
        max_bitrate_kbps: Option<u32>,
        active_fps: Option<u64>,
        max_height: Option<u32>,
        capabilities: Vec<String>,
        out_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) -> Result<(), KvmError> {
        let existing = {
            let st = self.state.lock().await;
            st.viewers.get(viewer_id).cloned()
        };
        let Some(prev) = existing else {
            return Ok(());
        };
        let mut payload = json!({
            "viewerId": viewer_id,
            "fps": active_fps.unwrap_or(prev.active_fps).clamp(KVM_LIMIT_MIN_FPS, KVM_LIMIT_MAX_FPS),
            "idleFps": prev.idle_fps,
            "codec": prev.requested_codec.map(|c| c.as_str()).unwrap_or("h264"),
            "webrtcOnly": prev.webrtc_only,
        });
        if let Some(obj) = payload.as_object_mut() {
            if let Some(w) = prev.max_width {
                obj.insert("maxWidth".to_string(), json!(w));
            }
            if let Some(h) = max_height.or(prev.max_height) {
                obj.insert("maxHeight".to_string(), json!(h));
            }
            if let Some(br) = max_bitrate_kbps {
                obj.insert(
                    "maxBitrateKbps".to_string(),
                    json!(br.clamp(KVM_LIMIT_MIN_BITRATE_KBPS, KVM_LIMIT_MAX_BITRATE_KBPS)),
                );
            }
        }
        let _ = self
            .start_viewer_for_conn(None, &payload, capabilities, out_tx, auth_rx)
            .await?;
        Ok(())
    }

    pub fn bind_frame_queue(&self, queue: Arc<BoundedDropOldestFrameQueue>) {
        queue.reset_for_generation(self.queue_gen_atomic.load(Ordering::Acquire));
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

    pub async fn latest_jpeg_bytes(&self) -> Option<Vec<u8>> {
        let guard = self.latest_frame.lock().await;
        guard.as_ref().map(|f| f.bytes.clone())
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

        let requested_codec = match payload.get("codec") {
            None => None,
            Some(Value::String(s)) => Some(
                KvmVideoCodec::parse(s)
                    .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid codec"))?,
            ),
            Some(_) => return Err(KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid codec")),
        };
        let max_width = parse_optional_dim(payload, "maxWidth")?;
        let max_height = parse_optional_dim(payload, "maxHeight")?;
        let max_bitrate_kbps = match payload.get("maxBitrateKbps") {
            None => None,
            Some(v) => Some(
                v.as_u64()
                    .and_then(|n| u32::try_from(n).ok())
                    .filter(|&n| {
                        (KVM_LIMIT_MIN_BITRATE_KBPS..=KVM_LIMIT_MAX_BITRATE_KBPS).contains(&n)
                    })
                    .ok_or_else(|| {
                        KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid maxBitrateKbps")
                    })?,
            ),
        };

        if matches!(
            requested_codec,
            Some(KvmVideoCodec::Auto | KvmVideoCodec::H264)
        ) && !self.is_h264_probed()
        {
            let _ = self.probe_h264_available().await;
        }

        let host = self
            .host_profile
            .read()
            .map(|h| h.clone())
            .unwrap_or_else(|_| HostProfile::probe());
        let enc_caps = self
            .encoder_caps
            .read()
            .map(|c| c.clone())
            .unwrap_or_default();
        let effective_caps: Vec<String> = if enc_caps.is_h264_available() {
            capabilities
        } else {
            capabilities
                .into_iter()
                .filter(|c| c != KVM_CAPABILITY_VIDEO_H264)
                .collect()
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
        let webrtc_only = payload
            .get("webrtcOnly")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        st.viewers.insert(
            viewer_id,
            ViewerSubscription {
                active_fps,
                idle_fps,
                requested_codec,
                max_width,
                max_height,
                max_bitrate_kbps,
                webrtc_only,
            },
        );
        let viewer_count = st.viewers.len();
        self.viewer_count_atomic.store(viewer_count, Ordering::Release);
        self.has_explicit_h264_viewer.store(
            st.viewers
                .values()
                .any(|v| v.requested_codec == Some(KvmVideoCodec::H264)),
            Ordering::Release,
        );
        // Give newly attached viewers an immediate active burst before decaying to idle_fps.
        self.record_input_activity();

        let mut plan = st.compute_plan(
            &host,
            &enc_caps,
            self.encoder_opts.allow_constrained_1080p,
        );

        let need_restart = st.runtime.as_ref().is_some_and(|rt| {
            should_restart_session_on_viewer_start(
                rt.circuit_broken_to_mjpeg,
                &rt.requested_plan,
                &plan,
                requested_codec,
            )
        });
        if need_restart {
            let q = self.frame_queue();
            st.bump_queue_gen(&q, &self.queue_gen_atomic);
            st.runtime = None;
            drop(st);
            let old_sess = self.session_handle.lock().await.take();
            stop_taken_session(old_sess).await;
            st = self.state.lock().await;
            if let Some(expected_gen) = expected_conn_gen {
                if self.conn_gen.load(Ordering::Acquire) != expected_gen || !*auth_rx.borrow() {
                    return Err(KvmError::new(
                        KVM_ERROR_KVM_UNAVAILABLE,
                        "Connection closed before video stream start",
                    ));
                }
            }
            plan = st.compute_plan(
                &host,
                &enc_caps,
                self.encoder_opts.allow_constrained_1080p,
            );
        }

        if st.viewers.is_empty() {
            return Err(KvmError::new(
                KVM_ERROR_KVM_UNAVAILABLE,
                "Video viewer removed before stream start",
            ));
        }

        if st.runtime.is_none() {
            let stale_sess = self.session_handle.lock().await.take();
            if stale_sess.is_some() {
                drop(st);
                stop_taken_session(stale_sess).await;
                st = self.state.lock().await;
                if let Some(expected_gen) = expected_conn_gen {
                    if self.conn_gen.load(Ordering::Acquire) != expected_gen || !*auth_rx.borrow() {
                        return Err(KvmError::new(
                            KVM_ERROR_KVM_UNAVAILABLE,
                            "Connection closed before video stream start",
                        ));
                    }
                }
                plan = st.compute_plan(
                    &host,
                    &enc_caps,
                    self.encoder_opts.allow_constrained_1080p,
                );
            }
        }

        let viewer_count = st.viewers.len();
        let reply_codec;
        let reply_encoder;
        let reply_fps;
        let reply_tier;

        if viewer_count > 0 && st.runtime.is_none() {
            st.next_gen = st.next_gen.wrapping_add(1);
            let my_gen = st.next_gen;
            let q = self.frame_queue();
            let my_queue_gen = st.bump_queue_gen(&q, &self.queue_gen_atomic);
            let initial_force_idr_seq = st.force_idr_seq;
            st.runtime = Some(SessionRuntimeStatus::from_initial_plan(
                my_gen,
                my_queue_gen,
                &plan,
            ));
            let (stop_tx, stop_rx) = watch::channel(false);
            let lifecycle_stop_rx = self.lifecycle_stop_tx.subscribe();

            let driver = Arc::clone(&self.driver);
            let state = Arc::clone(&self.state);
            let session_handle_weak = Arc::downgrade(&self.session_handle);
            let outbound_queue_ref = Arc::clone(&self.outbound_queue);
            let h264_subscribers_ref = Arc::clone(&self.h264_subscribers);
            let queue_gen_atomic = Arc::clone(&self.queue_gen_atomic);
            let latest_frame = Arc::clone(&self.latest_frame);
            let last_input = Arc::clone(&self.last_input_epoch_ms);
            let seq = Arc::clone(&self.seq);
            let dropped_total = Arc::clone(&self.dropped_frames_total);
            let viewer_count_atomic = Arc::clone(&self.viewer_count_atomic);
            let has_explicit_h264_viewer = Arc::clone(&self.has_explicit_h264_viewer);
            let caps_for_err = effective_caps.clone();
            let out_tx_err = out_tx.clone();
            let auth_rx_err = auth_rx.clone();
            let timings = self.timings.read().map(|t| t.clone()).unwrap_or_default();
            let ffmpeg_bin = enc_caps.ffmpeg_bin.clone();
            let session_plan = plan.clone();
            let mem_probe = self
                .mem_available_probe
                .read()
                .map(|p| Arc::clone(&*p))
                .unwrap_or_else(|_| Arc::new(read_mem_available_mib));
            let write_timeout = self
                .write_timeout
                .read()
                .map(|d| *d)
                .unwrap_or(DEFAULT_ENCODER_WRITE_TIMEOUT);
            let latest_diagnostics = Arc::clone(&self.latest_diagnostics);
            #[cfg(test)]
            let recovery_test_hooks = Arc::clone(&self.recovery_test_hooks);

            let task = tokio::spawn(async move {
                run_video_capture_loop(
                    my_gen,
                    my_queue_gen,
                    initial_force_idr_seq,
                    driver,
                    state,
                    session_handle_weak,
                    outbound_queue_ref,
                    h264_subscribers_ref,
                    queue_gen_atomic,
                    latest_frame,
                    last_input,
                    seq,
                    dropped_total,
                    viewer_count_atomic,
                    has_explicit_h264_viewer,
                    caps_for_err,
                    out_tx_err,
                    auth_rx_err,
                    stop_rx,
                    lifecycle_stop_rx,
                    timings,
                    session_plan,
                    ffmpeg_bin,
                    mem_probe,
                    write_timeout,
                    latest_diagnostics,
                    #[cfg(test)]
                    recovery_test_hooks,
                )
                .await;
            });

            *self.session_handle.lock().await = Some(StreamSession {
                generation: my_gen,
                stop_tx,
                task,
            });
            reply_codec = plan.codec;
            reply_encoder = plan.backend;
            reply_fps = plan.fps;
            reply_tier = plan.performance_tier;
        } else if let Some(rt) = st.runtime.clone() {
            reply_codec = rt.actual_codec;
            reply_encoder = rt.actual_backend;
            reply_fps = rt.actual_fps;
            reply_tier = rt.performance_tier;
            // Serialize cached IDR replay and late-joiner JPEG preview boundary directly under
            // `st` lock + queue lock so live `enqueue_h264_au` calls cannot interleave and leave
            // orphan P-frames or evict the late-joiner JPEG preview.
            let has_ws_queue_viewers = st.viewers.values().any(|v| !v.webrtc_only);
            let q = self.frame_queue();
            if has_ws_queue_viewers
                && rt.actual_codec == KvmVideoCodec::H264
                && !rt.gop_incomplete
                && rt.cached_gop.len() == 1
            {
                let au = &rt.cached_gop[0];
                let seq_num = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
                let outcome = q.push_drop_oldest_for_gen(
                    rt.queue_gen,
                    PendingVideoFrame {
                        payload_bytes: au.data.clone(),
                        mime_type: KvmFrameMimeType::H264,
                        codec: Some(KvmVideoCodec::H264),
                        keyframe: Some(au.keyframe),
                        width: rt.cached_dims.map(|d| d.0),
                        height: rt.cached_dims.map(|d| d.1),
                        seq: seq_num,
                        timestamp_ms: now_epoch_ms(),
                        heartbeat: false,
                    },
                );
                if outcome.dropped > 0 {
                    self.dropped_frames_total
                        .fetch_add(outcome.dropped as u64, Ordering::Relaxed);
                }
            } else {
                if has_ws_queue_viewers {
                    if let Some(cached) = self.latest_frame.lock().await.clone() {
                        let seq_num = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
                        let preview_frame = PendingVideoFrame {
                            payload_bytes: cached.bytes,
                            mime_type: KvmFrameMimeType::Jpeg,
                            codec: Some(KvmVideoCodec::Mjpeg),
                            keyframe: None,
                            width: cached.width,
                            height: cached.height,
                            seq: seq_num,
                            timestamp_ms: now_epoch_ms(),
                            heartbeat: false,
                        };
                        if rt.actual_codec == KvmVideoCodec::H264 {
                            let dropped = q.push_h264_preview_boundary_for_gen(
                                rt.queue_gen,
                                preview_frame,
                            );
                            if dropped > 0 {
                                self.dropped_frames_total
                                    .fetch_add(dropped as u64, Ordering::Relaxed);
                            }
                        } else {
                            let outcome = q.push_drop_oldest_for_gen(rt.queue_gen, preview_frame);
                            if outcome.dropped > 0 {
                                self.dropped_frames_total
                                    .fetch_add(outcome.dropped as u64, Ordering::Relaxed);
                            }
                        }
                    }
                }
                if rt.actual_codec == KvmVideoCodec::H264 {
                    if let Some(ref mut rt_mut) = st.runtime {
                        rt_mut.gop_incomplete = true;
                    }
                    st.force_idr_seq = st.force_idr_seq.wrapping_add(1);
                }
            }
        } else {
            reply_codec = plan.codec;
            reply_encoder = plan.backend;
            reply_fps = plan.fps;
            reply_tier = plan.performance_tier;
        }
        drop(st);

        let dims = self.latest_dimensions().await;
        let mut msg = json!({
            "type": KVM_MSG_STATE,
            "state": KVM_STREAM_STATE_STREAMING,
            "capabilities": effective_caps,
            "backend": self.driver.backend_id(),
            "viewerCount": viewer_count,
            "fps": reply_fps,
            "codec": reply_codec.as_str(),
            "encoder": reply_encoder.as_str(),
            "performanceTier": reply_tier.as_str(),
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
            self.has_explicit_h264_viewer.store(
                st.viewers
                    .values()
                    .any(|v| v.requested_codec == Some(KvmVideoCodec::H264)),
                Ordering::Release,
            );
            let (sess, rel_rx) = if remaining == 0 {
                let q = self.frame_queue();
                st.bump_queue_gen(&q, &self.queue_gen_atomic);
                st.runtime = None;
                self.hid_gen.fetch_add(1, Ordering::AcqRel);
                let rx = self.hid.as_ref().map(|h| h.enqueue_release_all());
                let sess = self.session_handle.lock().await.take();
                (sess, rx)
            } else {
                (None, None)
            };
            (remaining, sess, rel_rx)
        };
        if remaining == 0 {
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
            self.has_explicit_h264_viewer.store(false, Ordering::Release);
            let q = self.frame_queue();
            st.bump_queue_gen(&q, &self.queue_gen_atomic);
            st.runtime = None;
            self.hid_gen.fetch_add(1, Ordering::AcqRel);
            let rx = self.hid.as_ref().map(|h| h.enqueue_release_all());
            let sess = self.session_handle.lock().await.take();
            (sess, rx)
        };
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

fn parse_optional_dim(payload: &Value, field: &str) -> Result<Option<u32>, KvmError> {
    match payload.get(field) {
        None => Ok(None),
        Some(v) => v
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .filter(|&n| (KVM_LIMIT_MIN_STREAM_DIMENSION..=KVM_LIMIT_MAX_IMAGE_DIMENSION).contains(&n))
            .map(Some)
            .ok_or_else(|| KvmError::new(KVM_ERROR_INVALID_REQUEST, format!("Invalid {field}"))),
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
    my_gen: u64,
    queue_gen: u64,
    outbound_queue_ref: Arc<StdMutex<Arc<BoundedDropOldestFrameQueue>>>,
    h264_subscribers_ref: Arc<StdMutex<Vec<mpsc::UnboundedSender<KvmH264Sample>>>>,
    queue_gen_atomic: Arc<AtomicU64>,
    latest_frame: Arc<Mutex<Option<CachedJpegFrame>>>,
    last_input: Arc<AtomicU64>,
    seq: Arc<AtomicU64>,
    dropped_total: Arc<AtomicU64>,
    state: Arc<Mutex<VideoSessionState>>,
    viewer_count_atomic: Arc<AtomicUsize>,
    has_explicit_h264_viewer: Arc<AtomicBool>,
    handled_force_idr_seq: u64,
    force_idr_on_next_change: bool,
    chain_repair_pending: bool,
    deferred_frame: Option<KvmCapturedFrame>,
    deferred_for_backpressure: bool,
    last_sent_hash: Option<[u8; 16]>,
    last_fed_hash: Option<[u8; 16]>,
    last_sent_at: Option<Instant>,
    last_emit_at: Option<Instant>,
    active_plan: EncoderPlan,
    h264_recovery_plan: Option<EncoderPlan>,
    h264_recovery_backoffs: Vec<Duration>,
    h264_stable_reset_duration: Duration,
    h264_stable_min_aus: u64,
    consecutive_h264_trips: u32,
    h264_recovery_deadline: Option<tokio::time::Instant>,
    h264_active_since: Option<Instant>,
    overload_fps_cap: Option<u64>,
    latest_diagnostics: Arc<RwLock<Option<super::driver::KvmDiagnostics>>>,
    #[cfg(test)]
    recovery_test_hooks: Arc<RwLock<Option<H264RecoveryTestHooks>>>,
}

impl FrameEmitter {
    fn reset_for_new_encoder(&mut self) {
        self.last_fed_hash = None;
        self.last_emit_at = None;
        self.deferred_frame = None;
        self.deferred_for_backpressure = false;
        self.chain_repair_pending = false;
        self.force_idr_on_next_change = false;
    }

    fn sync_overload_policy(&self, overload: &mut OverloadMonitor) {
        let is_hw = self.active_plan.backend.is_hardware();
        let explicit_h264 = self.has_explicit_h264_viewer.load(Ordering::Acquire);
        overload.set_policy(!is_hw && !explicit_h264, !is_hw);
    }

    fn current_queue(&self) -> Option<Arc<BoundedDropOldestFrameQueue>> {
        self.outbound_queue_ref
            .lock()
            .map(|g| Arc::clone(&*g))
            .ok()
    }

    async fn is_current_session(&self) -> bool {
        let st = self.state.lock().await;
        st.runtime
            .as_ref()
            .is_some_and(|rt| rt.generation == self.my_gen && rt.queue_gen == self.queue_gen)
    }

    async fn current_fps_or_empty(&self) -> Option<(u64, u64)> {
        let st = self.state.lock().await;
        if st
            .runtime
            .as_ref()
            .is_none_or(|rt| rt.generation != self.my_gen || rt.queue_gen != self.queue_gen)
        {
            return None;
        }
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

    fn active_fps_cap(&self, viewer_max_active: u64) -> u64 {
        let mut cap = viewer_max_active.max(KVM_LIMIT_MIN_FPS);
        if self.active_plan.codec == KvmVideoCodec::H264 {
            cap = cap.min(self.active_plan.fps.max(KVM_LIMIT_MIN_FPS));
        }
        if let Some(ov_cap) = self.overload_fps_cap {
            cap = cap.min(ov_cap.max(KVM_LIMIT_MIN_FPS));
        }
        cap
    }

    async fn min_interval_ms(&self) -> Option<Duration> {
        let (target_active_fps, target_idle_fps) = self.current_fps_or_empty().await?;
        let now_ms = now_epoch_ms();
        let last_in = self.last_input.load(Ordering::Acquire);
        let is_active =
            last_in > 0 && now_ms.saturating_sub(last_in) <= KVM_LIMIT_ACTIVE_INPUT_HOLD_MS;
        let cap = self.active_fps_cap(target_active_fps);
        Some(compute_min_interval_ms(
            self.active_plan.codec,
            target_active_fps,
            target_idle_fps,
            cap,
            is_active,
        ))
    }

    async fn stall_limit(&self, encoder_proc: Option<&KvmH264EncoderProcess>) -> Duration {
        let min_interval = self
            .min_interval_ms()
            .await
            .unwrap_or_else(|| Duration::from_millis(1_000 / KVM_LIMIT_MIN_FPS));
        compute_encoder_stall_limit(min_interval, encoder_proc.map(|p| p as &dyn EncoderProgressState))
    }

    async fn emit_mjpeg_frame(
        &mut self,
        jpeg_bytes: Vec<u8>,
        width: Option<u32>,
        height: Option<u32>,
        fingerprint: [u8; 16],
        heartbeat: bool,
    ) -> bool {
        let seq_num = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let pending = PendingVideoFrame {
            payload_bytes: jpeg_bytes,
            mime_type: KvmFrameMimeType::Jpeg,
            codec: Some(KvmVideoCodec::Mjpeg),
            keyframe: None,
            width,
            height,
            seq: seq_num,
            timestamp_ms: now_epoch_ms(),
            heartbeat,
        };
        let queue_ref = self.current_queue();
        let outcome = {
            let st = self.state.lock().await;
            let is_current = st
                .runtime
                .as_ref()
                .is_some_and(|rt| rt.generation == self.my_gen && rt.queue_gen == self.queue_gen);
            if !is_current {
                return false;
            }
            if let Some(q) = queue_ref {
                q.push_drop_oldest_for_gen(self.queue_gen, pending)
            } else {
                QueuePushOutcome::default()
            }
        };
        if outcome.dropped > 0 {
            self.dropped_total
                .fetch_add(outcome.dropped as u64, Ordering::Relaxed);
        }
        let now_inst = Instant::now();
        self.last_sent_at = Some(now_inst);
        self.last_emit_at = Some(now_inst);
        self.last_sent_hash = Some(fingerprint);
        true
    }

    async fn enqueue_h264_au(
        &mut self,
        au: super::encoder::AnnexBAccessUnit,
        dims: Option<(u32, u32)>,
    ) -> bool {
        let (width, height) = dims.map(|(w, h)| (Some(w), Some(h))).unwrap_or((None, None));
        let seq_num = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let ts_ms = now_epoch_ms();
        let webrtc_sample = KvmH264Sample {
            data: au.data.clone(),
            keyframe: au.keyframe,
            width,
            height,
            fps: self.active_plan.fps,
            bitrate_kbps: self.active_plan.max_bitrate_kbps,
            backend: self.active_plan.backend,
            decode_threads: self.active_plan.threads.unwrap_or(0) as u32,
            dropped_frames: self.dropped_total.load(Ordering::Relaxed),
            timestamp_ms: ts_ms,
            likely_black: au.likely_black,
        };
        let queue_ref = self.current_queue();
        let outcome = {
            let mut st = self.state.lock().await;
            let is_current = st
                .runtime
                .as_ref()
                .is_some_and(|rt| rt.generation == self.my_gen && rt.queue_gen == self.queue_gen);
            if !is_current {
                return false;
            }
            if let Ok(mut subs) = self.h264_subscribers_ref.lock() {
                subs.retain(|tx| tx.send(webrtc_sample.clone()).is_ok());
            }
            let has_ws_queue_viewers = st.viewers.values().any(|v| !v.webrtc_only);
            let outcome = if has_ws_queue_viewers {
                if let Some(q) = queue_ref {
                    let pending = PendingVideoFrame {
                        payload_bytes: au.data.clone(),
                        mime_type: KvmFrameMimeType::H264,
                        codec: Some(KvmVideoCodec::H264),
                        keyframe: Some(au.keyframe),
                        width,
                        height,
                        seq: seq_num,
                        timestamp_ms: ts_ms,
                        heartbeat: false,
                    };
                    q.push_drop_oldest_for_gen(self.queue_gen, pending)
                } else {
                    QueuePushOutcome::default()
                }
            } else {
                QueuePushOutcome::default()
            };
            if let Some(ref mut rt) = st.runtime {
                if !outcome.h264_chain_broken {
                    rt.record_gop_au(au, dims);
                } else {
                    rt.gop_incomplete = true;
                }
            }
            outcome
        };
        if outcome.dropped > 0 {
            self.dropped_total
                .fetch_add(outcome.dropped as u64, Ordering::Relaxed);
        }
        // Do not overwrite last_emit_at on async AU output; input cadence is governed by when frames are fed.
        self.last_sent_at = Some(Instant::now());
        if outcome.h264_chain_broken {
            self.force_idr_on_next_change = true;
            if outcome.needs_active_repair {
                self.chain_repair_pending = true;
                self.last_fed_hash = None;
                if self.deferred_frame.is_none() {
                    if let Some(cached) = self.latest_frame.lock().await.clone() {
                        self.deferred_frame = Some(KvmCapturedFrame {
                            jpeg_bytes: cached.bytes,
                            width: cached.width,
                            height: cached.height,
                        });
                    }
                }
            }
        }
        true
    }

    #[allow(clippy::too_many_arguments)]
    async fn sync_step_down(
        &mut self,
        new_fps: u64,
        auth_rx: &watch::Receiver<bool>,
        out_tx: &mpsc::UnboundedSender<Value>,
        caps: &[String],
        backend_id: &str,
        reason: &str,
    ) -> bool {
        let clamped_fps = new_fps.max(KVM_LIMIT_MIN_FPS);
        let mut st = self.state.lock().await;
        let is_current = st
            .runtime
            .as_ref()
            .is_some_and(|rt| rt.generation == self.my_gen && rt.queue_gen == self.queue_gen);
        if !is_current {
            return false;
        }
        self.active_plan.fps = clamped_fps;
        self.overload_fps_cap = Some(clamped_fps);
        if let Some(ref mut rt) = st.runtime {
            rt.actual_fps = clamped_fps;
        }
        let vc = st.viewers.len();
        self.viewer_count_atomic.store(vc, Ordering::Release);
        let diag = self.latest_diagnostics.read().ok().and_then(|g| g.clone());
        eprintln!(
            "imcodes-edge: kvm video step down backend={} encoder={} fps={} reason={}",
            backend_id,
            self.active_plan.backend.as_str(),
            clamped_fps,
            reason
        );
        emit_video_streaming_state(
            auth_rx,
            out_tx,
            caps,
            backend_id,
            vc,
            clamped_fps,
            &self.active_plan,
            Some(reason),
            diag.as_ref(),
        );
        true
    }

    #[allow(clippy::too_many_arguments)]
    async fn sync_step_up(
        &mut self,
        new_fps: u64,
        auth_rx: &watch::Receiver<bool>,
        out_tx: &mpsc::UnboundedSender<Value>,
        caps: &[String],
        backend_id: &str,
        reason: &str,
    ) -> bool {
        let mut st = self.state.lock().await;
        let is_current = st
            .runtime
            .as_ref()
            .is_some_and(|rt| rt.generation == self.my_gen && rt.queue_gen == self.queue_gen);
        if !is_current {
            return false;
        }
        let viewer_max_active = st
            .viewers
            .values()
            .map(|v| v.active_fps)
            .max()
            .unwrap_or(KVM_LIMIT_ACTIVE_DEFAULT_FPS)
            .max(KVM_LIMIT_MIN_FPS);
        let plan_ceiling = self
            .h264_recovery_plan
            .as_ref()
            .map(|p| p.fps.max(KVM_LIMIT_MIN_FPS))
            .unwrap_or(viewer_max_active);
        let max_allowed = viewer_max_active.min(plan_ceiling).max(KVM_LIMIT_MIN_FPS);
        let clamped_fps = new_fps.clamp(KVM_LIMIT_MIN_FPS, max_allowed);
        if clamped_fps <= self.active_plan.fps {
            return true;
        }
        self.active_plan.fps = clamped_fps;
        self.overload_fps_cap = if clamped_fps >= plan_ceiling {
            None
        } else {
            Some(clamped_fps)
        };
        if let Some(ref mut rt) = st.runtime {
            rt.actual_fps = clamped_fps;
        }
        let vc = st.viewers.len();
        self.viewer_count_atomic.store(vc, Ordering::Release);
        let diag = self.latest_diagnostics.read().ok().and_then(|g| g.clone());
        eprintln!(
            "imcodes-edge: kvm video step up backend={} encoder={} fps={} reason={}",
            backend_id,
            self.active_plan.backend.as_str(),
            clamped_fps,
            reason
        );
        emit_video_streaming_state(
            auth_rx,
            out_tx,
            caps,
            backend_id,
            vc,
            clamped_fps,
            &self.active_plan,
            Some(reason),
            diag.as_ref(),
        );
        true
    }

    async fn trip_to_mjpeg(
        &mut self,
        encoder_proc: &mut Option<KvmH264EncoderProcess>,
        overload: &mut OverloadMonitor,
        auth_rx: &watch::Receiver<bool>,
        out_tx: &mpsc::UnboundedSender<Value>,
        caps: &[String],
        backend_id: &str,
        reason: &str,
    ) -> bool {
        if let Some(proc) = encoder_proc.take() {
            proc.shutdown().await;
        }
        let mut st = self.state.lock().await;
        let is_current = st
            .runtime
            .as_ref()
            .is_some_and(|rt| rt.generation == self.my_gen && rt.queue_gen == self.queue_gen);
        if !is_current {
            return false;
        }
        let prev_codec = self.active_plan.codec;
        let prev_encoder = self.active_plan.backend.as_str();
        let fallback_fps = overload.current_fps().max(KVM_LIMIT_MIN_FPS);
        self.active_plan.codec = KvmVideoCodec::Mjpeg;
        self.active_plan.backend = KvmEncoderBackend::MjpegPassthrough;
        self.active_plan.fps = fallback_fps;
        self.overload_fps_cap = Some(fallback_fps);
        self.last_fed_hash = None;
        self.last_sent_hash = None;
        self.deferred_frame = None;
        self.deferred_for_backpressure = false;
        self.force_idr_on_next_change = false;
        self.chain_repair_pending = false;
        self.h264_active_since = None;
        let recover_status = if prev_codec == KvmVideoCodec::H264 && self.h264_recovery_plan.is_some() {
            self.consecutive_h264_trips = self.consecutive_h264_trips.saturating_add(1);
            let idx = self.consecutive_h264_trips.saturating_sub(1) as usize;
            if let Some(&delay) = self.h264_recovery_backoffs.get(idx) {
                self.h264_recovery_deadline = Some(tokio::time::Instant::now() + delay);
                format!(
                    "auto_recover_attempt={}/{} auto_recover_in_ms={}",
                    self.consecutive_h264_trips,
                    self.h264_recovery_backoffs.len(),
                    delay.as_millis()
                )
            } else {
                self.h264_recovery_deadline = None;
                "auto_recover=exhausted".to_string()
            }
        } else {
            self.h264_recovery_deadline = None;
            "auto_recover=disabled".to_string()
        };
        let new_qgen = if let Some(q) = self.current_queue() {
            st.bump_queue_gen(&q, &self.queue_gen_atomic)
        } else {
            st.queue_gen = st.queue_gen.wrapping_add(1);
            self.queue_gen_atomic.store(st.queue_gen, Ordering::Release);
            st.queue_gen
        };
        self.queue_gen = new_qgen;
        if let Some(ref mut rt) = st.runtime {
            rt.queue_gen = new_qgen;
            rt.actual_codec = KvmVideoCodec::Mjpeg;
            rt.actual_backend = KvmEncoderBackend::MjpegPassthrough;
            rt.actual_fps = fallback_fps;
            rt.circuit_broken_to_mjpeg = true;
            rt.cached_gop.clear();
            rt.cached_gop_bytes = 0;
            rt.gop_incomplete = false;
        }
        let vc = st.viewers.len();
        self.viewer_count_atomic.store(vc, Ordering::Release);
        let diag = self.latest_diagnostics.read().ok().and_then(|g| g.clone());
        eprintln!(
            "imcodes-edge: kvm video trip_to_mjpeg backend={} prev_encoder={} fallback_fps={} {} reason={}",
            backend_id, prev_encoder, fallback_fps, recover_status, reason
        );
        emit_video_streaming_state(
            auth_rx,
            out_tx,
            caps,
            backend_id,
            vc,
            fallback_fps,
            &self.active_plan,
            Some(reason),
            diag.as_ref(),
        );
        true
    }

    async fn emit_cached_mjpeg_fallback(&mut self) -> bool {
        let Some(cached) = self.latest_frame.lock().await.clone() else {
            return true;
        };
        let fingerprint = fast_frame_fingerprint(&cached.bytes);
        self.emit_mjpeg_frame(cached.bytes, cached.width, cached.height, fingerprint, false)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn trip_to_mjpeg_and_emit_cached(
        &mut self,
        encoder_proc: &mut Option<KvmH264EncoderProcess>,
        overload: &mut OverloadMonitor,
        auth_rx: &watch::Receiver<bool>,
        out_tx: &mpsc::UnboundedSender<Value>,
        caps: &[String],
        backend_id: &str,
        reason: &str,
    ) -> bool {
        if !self
            .trip_to_mjpeg(
                encoder_proc,
                overload,
                auth_rx,
                out_tx,
                caps,
                backend_id,
                reason,
            )
            .await
        {
            return false;
        }
        self.emit_cached_mjpeg_fallback().await
    }

    #[allow(clippy::too_many_arguments)]
    async fn attempt_h264_recovery(
        &mut self,
        encoder_proc: &mut Option<KvmH264EncoderProcess>,
        overload: &mut OverloadMonitor,
        h264_aus_emitted: &mut u64,
        auth_rx: &watch::Receiver<bool>,
        out_tx: &mpsc::UnboundedSender<Value>,
        caps: &[String],
        backend_id: &str,
    ) -> bool {
        self.h264_recovery_deadline = None;
        let Some(plan) = self.h264_recovery_plan.clone() else {
            return true;
        };
        if self.active_plan.codec == KvmVideoCodec::H264 {
            return true;
        }
        if let Some(old_proc) = encoder_proc.take() {
            old_proc.shutdown().await;
        }
        // Snapshot latest cached frame BEFORE locking `self.state` so there is zero async gap
        // between verifying the session generation and emitting `streaming/h264`.
        #[cfg(test)]
        let test_hooks = self
            .recovery_test_hooks
            .read()
            .ok()
            .and_then(|g| g.clone());
        #[cfg(test)]
        if let Some(ref hooks) = test_hooks {
            hooks.entered_cache_wait.notify_one();
        }
        let cached_frame = self.latest_frame.lock().await.clone();

        let mut st = self.state.lock().await;
        let is_current = st
            .runtime
            .as_ref()
            .is_some_and(|rt| rt.generation == self.my_gen && rt.queue_gen == self.queue_gen);
        if !is_current {
            #[cfg(test)]
            if let Some(ref hooks) = test_hooks {
                hooks.exited_stale.store(true, Ordering::Release);
            }
            return false;
        }
        // Respect current viewer codec preferences: never override an MJPEG viewer.
        let all_allow_h264 = !st.viewers.is_empty()
            && st.viewers.values().all(|v| {
                matches!(
                    v.requested_codec,
                    Some(KvmVideoCodec::Auto | KvmVideoCodec::H264)
                )
            });
        if !all_allow_h264 {
            self.h264_recovery_plan = None;
            return true;
        }
        let explicit_h264 = st
            .viewers
            .values()
            .any(|v| v.requested_codec == Some(KvmVideoCodec::H264));
        let is_hw = plan.backend.is_hardware();
        self.active_plan = plan.clone();
        *overload = OverloadMonitor::with_policy(plan.fps, !is_hw && !explicit_h264, !is_hw);
        self.overload_fps_cap = None;
        self.last_fed_hash = None;
        self.last_sent_hash = None;
        self.last_emit_at = None;
        self.deferred_frame = None;
        self.deferred_for_backpressure = false;
        self.chain_repair_pending = false;
        self.force_idr_on_next_change = true;
        *h264_aus_emitted = 0;
        self.h264_active_since = Some(Instant::now());

        let new_qgen = if let Some(q) = self.current_queue() {
            st.bump_queue_gen(&q, &self.queue_gen_atomic)
        } else {
            st.queue_gen = st.queue_gen.wrapping_add(1);
            self.queue_gen_atomic.store(st.queue_gen, Ordering::Release);
            st.queue_gen
        };
        self.queue_gen = new_qgen;
        if let Some(ref mut rt) = st.runtime {
            rt.queue_gen = new_qgen;
            rt.actual_codec = KvmVideoCodec::H264;
            rt.actual_backend = plan.backend;
            rt.actual_fps = plan.fps;
            rt.circuit_broken_to_mjpeg = false;
            rt.cached_gop.clear();
            rt.cached_gop_bytes = 0;
            rt.gop_incomplete = false;
        }
        let vc = st.viewers.len();
        self.viewer_count_atomic.store(vc, Ordering::Release);

        // Seed latest cached frame so H.264 encoder restarts and emits a fresh IDR immediately.
        if let Some(cached) = cached_frame {
            self.deferred_frame = Some(KvmCapturedFrame {
                jpeg_bytes: cached.bytes,
                width: cached.width,
                height: cached.height,
            });
            self.deferred_for_backpressure = false;
        }

        let diag = self.latest_diagnostics.read().ok().and_then(|g| g.clone());
        eprintln!(
            "imcodes-edge: kvm video auto_recover_h264 backend={} encoder={} fps={} attempt={}/{}",
            backend_id,
            plan.backend.as_str(),
            plan.fps,
            self.consecutive_h264_trips,
            self.h264_recovery_backoffs.len(),
        );
        emit_video_streaming_state(
            auth_rx,
            out_tx,
            caps,
            backend_id,
            vc,
            plan.fps,
            &self.active_plan,
            Some("Automatically recovering H.264 stream"),
            diag.as_ref(),
        );
        true
    }

    #[allow(clippy::too_many_arguments)]
    async fn emit_if_accepted(
        &mut self,
        frame: KvmCapturedFrame,
        encoder_proc: &mut Option<KvmH264EncoderProcess>,
        ffmpeg_bin: Option<&str>,
        write_timeout: Duration,
        overload: &mut OverloadMonitor,
        mem_probe: &Arc<dyn Fn() -> Option<u64> + Send + Sync>,
        auth_rx: &watch::Receiver<bool>,
        out_tx: &mpsc::UnboundedSender<Value>,
        caps: &[String],
        backend_id: &str,
    ) -> bool {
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

        let Some(min_interval) = self.min_interval_ms().await else {
            return false;
        };
        if let Some(prev_emit) = self.last_emit_at {
            if prev_emit.elapsed() < min_interval {
                // Coalesce intermediate capture frames before min_interval without paying
                // redundant 280KB memcpy + SHA-256 hashing CPU cost on every dropped frame.
                self.deferred_frame = Some(frame);
                self.deferred_for_backpressure = false;
                return true;
            }
        }
        self.deferred_frame = None;
        self.deferred_for_backpressure = false;

        // Cache the original lossless JPEG frame for OCU screenshot() and late-joiner previews.
        *self.latest_frame.lock().await = Some(CachedJpegFrame {
            bytes: frame.jpeg_bytes.clone(),
            width,
            height,
            captured_at: Instant::now(),
        });

        {
            let st = self.state.lock().await;
            let is_current = st
                .runtime
                .as_ref()
                .is_some_and(|rt| rt.generation == self.my_gen && rt.queue_gen == self.queue_gen);
            if !is_current {
                return false;
            }
            if st.force_idr_seq != self.handled_force_idr_seq {
                self.handled_force_idr_seq = st.force_idr_seq;
                self.force_idr_on_next_change = true;
            }
        }

        if self.active_plan.codec == KvmVideoCodec::H264 {
            self.sync_overload_policy(overload);
            // Check in-flight encoder progress/stall and soft backpressure before hashing/feeding.
            let stall_limit = compute_encoder_stall_limit(
                min_interval,
                encoder_proc.as_ref().map(|p| p as &dyn EncoderProgressState),
            );
            if let Some(ref proc) = encoder_proc {
                match evaluate_encoder_admission(
                    proc.in_flight_count(),
                    proc.max_recommended_in_flight(),
                    proc.has_emitted_au(),
                    proc.stall_elapsed(),
                    stall_limit,
                ) {
                    EncoderAdmissionDecision::Feed => {}
                    EncoderAdmissionDecision::DeferForBackpressure => {
                        self.deferred_frame = Some(frame);
                        self.deferred_for_backpressure = true;
                        return true;
                    }
                    EncoderAdmissionDecision::TripStall => {
                        if !self
                            .trip_to_mjpeg(
                                encoder_proc,
                                overload,
                                auth_rx,
                                out_tx,
                                caps,
                                backend_id,
                                "H.264 encoder stalled; falling back to MJPEG passthrough",
                            )
                            .await
                        {
                            return false;
                        }
                    }
                }
            }

            if self.active_plan.codec == KvmVideoCodec::H264 {
                match overload.record_mem_available(mem_probe()) {
                    OverloadDecision::Ok | OverloadDecision::StepUp { .. } => {}
                    OverloadDecision::StepDown { new_fps, reason } => {
                        if !self
                            .sync_step_down(new_fps, auth_rx, out_tx, caps, backend_id, &reason)
                            .await
                        {
                            return false;
                        }
                    }
                    OverloadDecision::TripCircuitBreaker { reason } => {
                        if !self
                            .trip_to_mjpeg(
                                encoder_proc,
                                overload,
                                auth_rx,
                                out_tx,
                                caps,
                                backend_id,
                                &reason,
                            )
                            .await
                        {
                            return false;
                        }
                    }
                }
            }
        }

        let fingerprint = fast_frame_fingerprint(&frame.jpeg_bytes);
        let is_duplicate = self.last_sent_hash == Some(fingerprint);

        if self.active_plan.codec != KvmVideoCodec::H264 {
            let heartbeat_due = self.last_sent_at.is_none_or(|t| {
                t.elapsed() >= Duration::from_millis(KVM_LIMIT_KEYFRAME_HEARTBEAT_MS)
            });
            if is_duplicate && !heartbeat_due {
                return true;
            }
            return self
                .emit_mjpeg_frame(
                    frame.jpeg_bytes,
                    width,
                    height,
                    fingerprint,
                    is_duplicate && heartbeat_due,
                )
                .await;
        }

        // H.264 path: deduplicate strictly against the currently running encoder's fed frames
        // unless recovering a broken P-frame chain (which must emit a standalone repair IDR).
        if encoder_proc.is_some()
            && self.last_fed_hash == Some(fingerprint)
            && !self.chain_repair_pending
        {
            return true;
        }

        if self.force_idr_on_next_change {
            let handled_in_place = encoder_proc
                .as_ref()
                .is_some_and(|p| p.request_keyframe());
            if !handled_in_place {
                shutdown_encoder(encoder_proc).await;
                if !self.is_current_session().await {
                    return false;
                }
            }
            self.force_idr_on_next_change = false;
        }

        if encoder_proc.is_none() {
            match KvmH264EncoderProcess::spawn(&self.active_plan, ffmpeg_bin) {
                Ok(proc) => {
                    *encoder_proc = Some(proc);
                }
                Err(err) => {
                    if !self
                        .trip_to_mjpeg(
                            encoder_proc,
                            overload,
                            auth_rx,
                            out_tx,
                            caps,
                            backend_id,
                            &err,
                        )
                        .await
                    {
                        return false;
                    }
                    return self
                        .emit_mjpeg_frame(frame.jpeg_bytes, width, height, fingerprint, false)
                        .await;
                }
            }
        }

        if let Some(ref mut proc) = encoder_proc {
            let effective_write_timeout = compute_encoder_write_timeout(
                write_timeout,
                Some(proc as &dyn EncoderProgressState),
            );
            match proc
                .write_jpeg(&frame.jpeg_bytes, raw_dims, effective_write_timeout)
                .await
            {
                Ok(()) => {
                    self.last_fed_hash = Some(fingerprint);
                    self.last_sent_hash = Some(fingerprint);
                    self.last_emit_at = Some(Instant::now());
                    self.chain_repair_pending = false;
                }
                Err(err) => {
                    if !self
                        .trip_to_mjpeg(
                            encoder_proc,
                            overload,
                            auth_rx,
                            out_tx,
                            caps,
                            backend_id,
                            &err,
                        )
                        .await
                    {
                        return false;
                    }
                    return self
                        .emit_mjpeg_frame(frame.jpeg_bytes, width, height, fingerprint, false)
                        .await;
                }
            }
        }
        true
    }
}

fn scaled_dimensions(src_w: u32, src_h: u32, max_w: u32, max_h: u32) -> (u32, u32) {
    if src_w == 0 || src_h == 0 {
        return (src_w, src_h);
    }
    if src_w <= max_w && src_h <= max_h {
        return ((src_w & !1).max(2), (src_h & !1).max(2));
    }
    let ratio = (max_w as f64 / src_w as f64).min(max_h as f64 / src_h as f64);
    let out_w = (((src_w as f64 * ratio).round() as u32) & !1)
        .max(2)
        .min((max_w & !1).max(2));
    let out_h = (((src_h as f64 * ratio).round() as u32) & !1)
        .max(2)
        .min((max_h & !1).max(2));
    (out_w, out_h)
}

async fn recv_encoder_event(proc_opt: &mut Option<KvmH264EncoderProcess>) -> Option<EncoderOutputEvent> {
    match proc_opt {
        Some(proc) => proc.recv_event().await,
        None => std::future::pending::<Option<EncoderOutputEvent>>().await,
    }
}

async fn optional_sleep_until(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending::<()>().await,
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_encoder_event(
    enc_event: Option<EncoderOutputEvent>,
    encoder_proc: &mut Option<KvmH264EncoderProcess>,
    emitter: &mut FrameEmitter,
    overload: &mut OverloadMonitor,
    h264_aus_emitted: &mut u64,
    idle_deadline: Option<&mut tokio::time::Instant>,
    auth_rx: &watch::Receiver<bool>,
    out_tx: &mpsc::UnboundedSender<Value>,
    caps: &[String],
    backend_id: &str,
    timings: &StreamTimings,
) -> bool {
    match enc_event {
        Some(EncoderOutputEvent::AccessUnit {
            au,
            encode_duration,
        }) => {
            let (encode_dur, input_dims) = encoder_proc
                .as_mut()
                .map(|p| p.record_au_completed_with_hint(encode_duration))
                .unwrap_or((None, None));
            if emitter.deferred_for_backpressure {
                emitter.deferred_for_backpressure = false;
            }
            let dims = au.width.zip(au.height).or_else(|| {
                input_dims.map(|(w, h)| {
                    scaled_dimensions(w, h, emitter.active_plan.max_width, emitter.active_plan.max_height)
                })
            });
            *h264_aus_emitted = h264_aus_emitted.saturating_add(1);
            if !emitter.enqueue_h264_au(au, dims).await {
                return false;
            }
            if emitter.consecutive_h264_trips > 0
                && *h264_aus_emitted >= emitter.h264_stable_min_aus
                && emitter
                    .h264_active_since
                    .is_some_and(|t| t.elapsed() >= emitter.h264_stable_reset_duration)
            {
                eprintln!(
                    "imcodes-edge: kvm video h264_recovery_reset backend={} encoder={} aus={} prev_trips={}",
                    backend_id,
                    emitter.active_plan.backend.as_str(),
                    *h264_aus_emitted,
                    emitter.consecutive_h264_trips,
                );
                emitter.consecutive_h264_trips = 0;
            }
            if let Some(deadline) = idle_deadline {
                *deadline = tokio::time::Instant::now() + timings.stream_idle_timeout;
            }
            if *h264_aus_emitted > 1 && should_monitor_encode_time(&emitter.active_plan) {
                if let Some(dur) = encode_dur {
                    emitter.sync_overload_policy(overload);
                    let effective_min_interval = emitter
                        .min_interval_ms()
                        .await
                        .unwrap_or_else(|| Duration::from_millis(1_000 / KVM_LIMIT_MIN_FPS));
                    match overload.record_encode_duration_with_interval(dur, effective_min_interval) {
                        OverloadDecision::Ok => {}
                        OverloadDecision::StepDown { new_fps, reason } => {
                            if !emitter
                                .sync_step_down(new_fps, auth_rx, out_tx, caps, backend_id, &reason)
                                .await
                            {
                                return false;
                            }
                        }
                        OverloadDecision::StepUp { new_fps, reason } => {
                            if !emitter
                                .sync_step_up(new_fps, auth_rx, out_tx, caps, backend_id, &reason)
                                .await
                            {
                                return false;
                            }
                        }
                        OverloadDecision::TripCircuitBreaker { reason } => {
                            if !emitter
                                .trip_to_mjpeg_and_emit_cached(
                                    encoder_proc,
                                    overload,
                                    auth_rx,
                                    out_tx,
                                    caps,
                                    backend_id,
                                    &reason,
                                )
                                .await
                            {
                                return false;
                            }
                        }
                    }
                }
            }
            true
        }
        Some(EncoderOutputEvent::Failed(reason)) => {
            emitter
                .trip_to_mjpeg_and_emit_cached(
                    encoder_proc,
                    overload,
                    auth_rx,
                    out_tx,
                    caps,
                    backend_id,
                    &reason,
                )
                .await
        }
        None => {
            if encoder_proc.is_some() {
                emitter
                    .trip_to_mjpeg_and_emit_cached(
                        encoder_proc,
                        overload,
                        auth_rx,
                        out_tx,
                        caps,
                        backend_id,
                        "H.264 encoder exited unexpectedly; falling back to MJPEG passthrough",
                    )
                    .await
            } else {
                true
            }
        }
    }
}

async fn shutdown_encoder(proc_opt: &mut Option<KvmH264EncoderProcess>) {
    if let Some(proc) = proc_opt.take() {
        proc.shutdown().await;
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_video_capture_loop(
    my_gen: u64,
    initial_queue_gen: u64,
    handled_force_idr_seq: u64,
    driver: Arc<dyn KvmDriver>,
    state: Arc<Mutex<VideoSessionState>>,
    session_handle_weak: Weak<Mutex<Option<StreamSession>>>,
    outbound_queue_ref: Arc<StdMutex<Arc<BoundedDropOldestFrameQueue>>>,
    h264_subscribers_ref: Arc<StdMutex<Vec<mpsc::UnboundedSender<KvmH264Sample>>>>,
    queue_gen_atomic: Arc<AtomicU64>,
    latest_frame: Arc<Mutex<Option<CachedJpegFrame>>>,
    last_input: Arc<AtomicU64>,
    seq: Arc<AtomicU64>,
    dropped_total: Arc<AtomicU64>,
    viewer_count_atomic: Arc<AtomicUsize>,
    has_explicit_h264_viewer: Arc<AtomicBool>,
    caps_for_err: Vec<String>,
    out_tx_err: mpsc::UnboundedSender<Value>,
    auth_rx_err: watch::Receiver<bool>,
    mut stop_rx: watch::Receiver<bool>,
    mut lifecycle_stop_rx: watch::Receiver<bool>,
    timings: StreamTimings,
    initial_plan: EncoderPlan,
    ffmpeg_bin: Option<String>,
    mem_probe: Arc<dyn Fn() -> Option<u64> + Send + Sync>,
    write_timeout: Duration,
    latest_diagnostics: Arc<RwLock<Option<super::driver::KvmDiagnostics>>>,
    #[cfg(test)]
    recovery_test_hooks: Arc<RwLock<Option<H264RecoveryTestHooks>>>,
) {
    let initial_is_hw = initial_plan.backend.is_hardware();
    let initial_explicit_h264 = has_explicit_h264_viewer.load(Ordering::Acquire);
    let mut overload = OverloadMonitor::with_policy(
        initial_plan.fps,
        !initial_is_hw && !initial_explicit_h264,
        !initial_is_hw,
    );
    let h264_recovery_plan = (initial_plan.codec == KvmVideoCodec::H264
        && !driver.supports_raw_h264_capture())
    .then(|| initial_plan.clone());
    let h264_active_since = (initial_plan.codec == KvmVideoCodec::H264).then(Instant::now);
    let mut emitter = FrameEmitter {
        my_gen,
        queue_gen: initial_queue_gen,
        outbound_queue_ref,
        h264_subscribers_ref,
        queue_gen_atomic: Arc::clone(&queue_gen_atomic),
        latest_frame,
        last_input,
        seq,
        dropped_total,
        state: Arc::clone(&state),
        viewer_count_atomic,
        has_explicit_h264_viewer,
        handled_force_idr_seq,
        force_idr_on_next_change: false,
        chain_repair_pending: false,
        deferred_frame: None,
        deferred_for_backpressure: false,
        last_sent_hash: None,
        last_fed_hash: None,
        last_sent_at: None,
        last_emit_at: None,
        active_plan: initial_plan,
        h264_recovery_plan,
        h264_recovery_backoffs: timings.h264_recovery_backoffs.clone(),
        h264_stable_reset_duration: timings.h264_stable_reset_duration,
        h264_stable_min_aus: timings.h264_stable_min_aus,
        consecutive_h264_trips: 0,
        h264_recovery_deadline: None,
        h264_active_since,
        overload_fps_cap: None,
        latest_diagnostics,
        #[cfg(test)]
        recovery_test_hooks,
    };
    let mut encoder_proc: Option<KvmH264EncoderProcess> = None;
    let mut h264_aus_emitted = 0u64;

    let mut backoff = timings.retry_min;
    let mut emitted_outage_err = false;
    let backend_id = driver.backend_id();

    'outer: while !*stop_rx.borrow() && !*lifecycle_stop_rx.borrow() {
        if emitter.current_fps_or_empty().await.is_none() {
            break;
        }

        let (raw_tx, mut raw_rx) = mpsc::channel::<Result<KvmCapturedFrame, KvmError>>(2);
        let (h264_tx, mut h264_rx) = mpsc::channel::<Result<Vec<u8>, KvmError>>(8);
        let (attempt_stop_tx, attempt_stop_rx) = watch::channel(false);
        let use_raw_h264 =
            emitter.active_plan.codec == KvmVideoCodec::H264 && driver.supports_raw_h264_capture();
        let mut raw_h264_parser = if use_raw_h264 {
            Some(AnnexBAccessUnitParser::new())
        } else {
            None
        };
        let driver_clone = Arc::clone(&driver);
        let driver_handle = tokio::spawn(async move {
            if use_raw_h264 {
                if let Err(err) = driver_clone
                    .start_h264_stream(h264_tx.clone(), attempt_stop_rx)
                    .await
                {
                    let _ = h264_tx.send(Err(err)).await;
                }
            } else if let Err(err) = driver_clone.start_stream(raw_tx.clone(), attempt_stop_rx).await
            {
                let _ = raw_tx.send(Err(err)).await;
            }
        });

        let mut got_first_frame = false;
        let first_frame_deadline = tokio::time::Instant::now() + timings.first_frame_timeout;
        let mut idle_deadline = first_frame_deadline;
        let mut last_stream_err: Option<KvmError> = None;
        let mut fatal_err: Option<KvmError> = None;

        loop {
            if *stop_rx.borrow() || *lifecycle_stop_rx.borrow() {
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
            let stall_limit = emitter.stall_limit(encoder_proc.as_ref()).await;
            let stall_deadline = encoder_proc
                .as_ref()
                .and_then(|p| p.in_flight_stall_deadline(stall_limit));
            let deferred_deadline = if emitter.deferred_frame.is_some() && !emitter.deferred_for_backpressure {
                let Some(min_int) = emitter.min_interval_ms().await else {
                    let _ = attempt_stop_tx.send(true);
                    driver_handle.abort();
                    let _ = driver_handle.await;
                    break 'outer;
                };
                match emitter.last_emit_at {
                    Some(prev) => Some(tokio::time::Instant::from_std(prev + min_int)),
                    None => Some(tokio::time::Instant::now()),
                }
            } else {
                None
            };

            tokio::select! {
                biased;
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() {
                        let _ = attempt_stop_tx.send(true);
                        driver_handle.abort();
                        let _ = driver_handle.await;
                        break 'outer;
                    }
                }
                _ = lifecycle_stop_rx.changed() => {
                    if *lifecycle_stop_rx.borrow() {
                        let _ = attempt_stop_tx.send(true);
                        driver_handle.abort();
                        let _ = driver_handle.await;
                        break 'outer;
                    }
                }
                enc_event = recv_encoder_event(&mut encoder_proc) => {
                    if !handle_encoder_event(
                        enc_event,
                        &mut encoder_proc,
                        &mut emitter,
                        &mut overload,
                        &mut h264_aus_emitted,
                        Some(&mut idle_deadline),
                        &auth_rx_err,
                        &out_tx_err,
                        &caps_for_err,
                        &backend_id,
                        &timings,
                    ).await {
                        let _ = attempt_stop_tx.send(true);
                        driver_handle.abort();
                        let _ = driver_handle.await;
                        break 'outer;
                    }
                }
                _ = optional_sleep_until(stall_deadline) => {
                    if !emitter.trip_to_mjpeg_and_emit_cached(
                        &mut encoder_proc,
                        &mut overload,
                        &auth_rx_err,
                        &out_tx_err,
                        &caps_for_err,
                        &backend_id,
                        "FFmpeg encoder stalled; falling back to MJPEG passthrough",
                    ).await {
                        let _ = attempt_stop_tx.send(true);
                        driver_handle.abort();
                        let _ = driver_handle.await;
                        break 'outer;
                    }
                }
                _ = optional_sleep_until(emitter.h264_recovery_deadline) => {
                    if !emitter.attempt_h264_recovery(
                        &mut encoder_proc,
                        &mut overload,
                        &mut h264_aus_emitted,
                        &auth_rx_err,
                        &out_tx_err,
                        &caps_for_err,
                        &backend_id,
                    ).await {
                        let _ = attempt_stop_tx.send(true);
                        driver_handle.abort();
                        let _ = driver_handle.await;
                        break 'outer;
                    }
                }
                _ = optional_sleep_until(deferred_deadline) => {
                    if let Some(deferred) = emitter.deferred_frame.take() {
                        if !emitter.emit_if_accepted(
                            deferred,
                            &mut encoder_proc,
                            ffmpeg_bin.as_deref(),
                            write_timeout,
                            &mut overload,
                            &mem_probe,
                            &auth_rx_err,
                            &out_tx_err,
                            &caps_for_err,
                            &backend_id,
                        ).await {
                            let _ = attempt_stop_tx.send(true);
                            driver_handle.abort();
                            let _ = driver_handle.await;
                            break 'outer;
                        }
                    }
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
                msg = raw_rx.recv(), if !use_raw_h264 => {
                    match drain_raw_rx_latest(msg, &mut raw_rx) {
                        DrainedRawFrame::Frame {
                            frame,
                            dropped,
                            trailing_err,
                        } => {
                            if dropped > 0 {
                                emitter.dropped_total.fetch_add(dropped, Ordering::Relaxed);
                            }
                            got_first_frame = true;
                            idle_deadline = tokio::time::Instant::now() + timings.stream_idle_timeout;
                            emitted_outage_err = false;
                            backoff = timings.retry_min;
                            if !emitter.emit_if_accepted(
                                frame,
                                &mut encoder_proc,
                                ffmpeg_bin.as_deref(),
                                write_timeout,
                                &mut overload,
                                &mem_probe,
                                &auth_rx_err,
                                &out_tx_err,
                                &caps_for_err,
                                &backend_id,
                            ).await {
                                let _ = attempt_stop_tx.send(true);
                                driver_handle.abort();
                                let _ = driver_handle.await;
                                break 'outer;
                            }
                            if let Some(err) = trailing_err {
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
                        }
                        DrainedRawFrame::Err(err) => {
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
                        DrainedRawFrame::Closed => {
                            break;
                        }
                    }
                }
                h264_msg = h264_rx.recv(), if use_raw_h264 => {
                    match h264_msg {
                        Some(Ok(bytes)) => {
                            got_first_frame = true;
                            idle_deadline = tokio::time::Instant::now() + timings.stream_idle_timeout;
                            emitted_outage_err = false;
                            backoff = timings.retry_min;
                            if let Some(ref mut parser) = raw_h264_parser {
                                match parser.push_bytes(&bytes) {
                                    Ok(aus) => {
                                        for au in aus {
                                            let dims = au.width.zip(au.height);
                                            if !emitter.enqueue_h264_au(au, dims).await {
                                                let _ = attempt_stop_tx.send(true);
                                                driver_handle.abort();
                                                let _ = driver_handle.await;
                                                break 'outer;
                                            }
                                        }
                                    }
                                    Err(err) => {
                                        last_stream_err = Some(KvmError::new(
                                            KVM_ERROR_STREAMER_UNAVAILABLE,
                                            err,
                                        ));
                                        break;
                                    }
                                }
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
            }
        }

        let _ = attempt_stop_tx.send(true);
        driver_handle.abort();
        let _ = driver_handle.await;
        shutdown_encoder(&mut encoder_proc).await;
        emitter.reset_for_new_encoder();

        if let Some(err) = fatal_err {
            if emitter.is_current_session().await {
                emit_video_error_state(
                    &auth_rx_err,
                    &out_tx_err,
                    &caps_for_err,
                    &backend_id,
                    &err,
                );
            }
            break 'outer;
        }

        // Snapshot fallback window before attempting stream reconnect.
        let fallback_until = tokio::time::Instant::now() + backoff;
        let mut snapshot_ok_once = false;
        while !*stop_rx.borrow()
            && !*lifecycle_stop_rx.borrow()
            && tokio::time::Instant::now() < fallback_until
        {
            let Some(interval) = emitter.min_interval_ms().await else {
                break 'outer;
            };
            let snap_res = {
                let snap_fut = driver.snapshot();
                tokio::pin!(snap_fut);
                loop {
                    let stall_limit = emitter.stall_limit(encoder_proc.as_ref()).await;
                    let stall_deadline = encoder_proc
                        .as_ref()
                        .and_then(|p| p.in_flight_stall_deadline(stall_limit));
                    tokio::select! {
                        biased;
                        _ = stop_rx.changed() => {
                            if *stop_rx.borrow() {
                                break 'outer;
                            }
                        }
                        _ = lifecycle_stop_rx.changed() => {
                            if *lifecycle_stop_rx.borrow() {
                                break 'outer;
                            }
                        }
                        enc_event = recv_encoder_event(&mut encoder_proc) => {
                            if !handle_encoder_event(
                                enc_event,
                                &mut encoder_proc,
                                &mut emitter,
                                &mut overload,
                                &mut h264_aus_emitted,
                                None,
                                &auth_rx_err,
                                &out_tx_err,
                                &caps_for_err,
                                &backend_id,
                                &timings,
                            ).await {
                                break 'outer;
                            }
                        }
                        _ = optional_sleep_until(stall_deadline) => {
                            if !emitter.trip_to_mjpeg_and_emit_cached(
                                &mut encoder_proc,
                                &mut overload,
                                &auth_rx_err,
                                &out_tx_err,
                                &caps_for_err,
                                &backend_id,
                                "H.264 encoder stalled; falling back to MJPEG passthrough",
                            ).await {
                                break 'outer;
                            }
                        }
                        res = &mut snap_fut => break res,
                    }
                }
            };
            match snap_res {
                Ok(frame) => {
                    snapshot_ok_once = true;
                    emitted_outage_err = false;
                    if !emitter
                        .emit_if_accepted(
                            frame,
                            &mut encoder_proc,
                            ffmpeg_bin.as_deref(),
                            write_timeout,
                            &mut overload,
                            &mem_probe,
                            &auth_rx_err,
                            &out_tx_err,
                            &caps_for_err,
                            &backend_id,
                        )
                        .await
                    {
                        break 'outer;
                    }
                }
                Err(err) => {
                    if matches!(
                        err.code,
                        KVM_ERROR_AUTH_FAILED | KVM_ERROR_DRIVER_NOT_IMPLEMENTED
                    ) {
                        if emitter.is_current_session().await {
                            emit_video_error_state(
                                &auth_rx_err,
                                &out_tx_err,
                                &caps_for_err,
                                &backend_id,
                                &err,
                            );
                        }
                        break 'outer;
                    }
                    if !snapshot_ok_once && !emitted_outage_err {
                        let report = last_stream_err.as_ref().unwrap_or(&err);
                        if emitter.is_current_session().await {
                            emit_video_error_state(
                                &auth_rx_err,
                                &out_tx_err,
                                &caps_for_err,
                                &backend_id,
                                report,
                            );
                        }
                        emitted_outage_err = true;
                    }
                    break;
                }
            }
            let next_snap_at = tokio::time::Instant::now() + interval;
            loop {
                if tokio::time::Instant::now() >= next_snap_at {
                    break;
                }
                let stall_limit = emitter.stall_limit(encoder_proc.as_ref()).await;
                let stall_deadline = encoder_proc
                    .as_ref()
                    .and_then(|p| p.in_flight_stall_deadline(stall_limit));
                let deferred_deadline = if emitter.deferred_frame.is_some() && !emitter.deferred_for_backpressure {
                    let Some(min_int) = emitter.min_interval_ms().await else {
                        break 'outer;
                    };
                    match emitter.last_emit_at {
                        Some(prev) => Some(tokio::time::Instant::from_std(prev + min_int)),
                        None => Some(tokio::time::Instant::now()),
                    }
                } else {
                    None
                };
                tokio::select! {
                    biased;
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() {
                            break 'outer;
                        }
                    }
                    _ = lifecycle_stop_rx.changed() => {
                        if *lifecycle_stop_rx.borrow() {
                            break 'outer;
                        }
                    }
                    enc_event = recv_encoder_event(&mut encoder_proc) => {
                        if !handle_encoder_event(
                            enc_event,
                            &mut encoder_proc,
                            &mut emitter,
                            &mut overload,
                            &mut h264_aus_emitted,
                            None,
                            &auth_rx_err,
                            &out_tx_err,
                            &caps_for_err,
                            &backend_id,
                            &timings,
                        ).await {
                            break 'outer;
                        }
                    }
                    _ = optional_sleep_until(stall_deadline) => {
                        if !emitter.trip_to_mjpeg_and_emit_cached(
                            &mut encoder_proc,
                            &mut overload,
                            &auth_rx_err,
                            &out_tx_err,
                            &caps_for_err,
                            &backend_id,
                            "H.264 encoder stalled; falling back to MJPEG passthrough",
                        ).await {
                            break 'outer;
                        }
                    }
                    _ = optional_sleep_until(emitter.h264_recovery_deadline) => {
                        if !emitter.attempt_h264_recovery(
                            &mut encoder_proc,
                            &mut overload,
                            &mut h264_aus_emitted,
                            &auth_rx_err,
                            &out_tx_err,
                            &caps_for_err,
                            &backend_id,
                        ).await {
                            break 'outer;
                        }
                    }
                    _ = optional_sleep_until(deferred_deadline) => {
                        if let Some(deferred) = emitter.deferred_frame.take() {
                            if !emitter.emit_if_accepted(
                                deferred,
                                &mut encoder_proc,
                                ffmpeg_bin.as_deref(),
                                write_timeout,
                                &mut overload,
                                &mem_probe,
                                &auth_rx_err,
                                &out_tx_err,
                                &caps_for_err,
                                &backend_id,
                            ).await {
                                break 'outer;
                            }
                        }
                    }
                    _ = tokio::time::sleep_until(next_snap_at) => break,
                }
            }
        }
        // Flush any in-flight snapshot H.264 AU asynchronously before shutting down the encoder.
        let flush_deadline =
            tokio::time::Instant::now() + write_timeout.min(Duration::from_millis(500));
        while !*stop_rx.borrow()
            && !*lifecycle_stop_rx.borrow()
            && encoder_proc.as_ref().is_some_and(|p| p.in_flight_count() > 0)
            && tokio::time::Instant::now() < flush_deadline
        {
            tokio::select! {
                biased;
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() {
                        break 'outer;
                    }
                }
                _ = lifecycle_stop_rx.changed() => {
                    if *lifecycle_stop_rx.borrow() {
                        break 'outer;
                    }
                }
                enc_event = recv_encoder_event(&mut encoder_proc) => {
                    if !handle_encoder_event(
                        enc_event,
                        &mut encoder_proc,
                        &mut emitter,
                        &mut overload,
                        &mut h264_aus_emitted,
                        None,
                        &auth_rx_err,
                        &out_tx_err,
                        &caps_for_err,
                        &backend_id,
                        &timings,
                    ).await {
                        break 'outer;
                    }
                }
                _ = tokio::time::sleep_until(flush_deadline) => break,
            }
        }
        shutdown_encoder(&mut encoder_proc).await;
        emitter.reset_for_new_encoder();

        if !snapshot_ok_once {
            if !emitted_outage_err {
                if let Some(ref err) = last_stream_err {
                    if emitter.is_current_session().await {
                        emit_video_error_state(
                            &auth_rx_err,
                            &out_tx_err,
                            &caps_for_err,
                            &backend_id,
                            err,
                        );
                    }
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
                _ = lifecycle_stop_rx.changed() => {
                    if *lifecycle_stop_rx.borrow() {
                        break 'outer;
                    }
                }
                _ = tokio::time::sleep(backoff) => {}
            }
        }
        backoff = backoff.saturating_mul(2).min(timings.retry_max);
    }

    shutdown_encoder(&mut encoder_proc).await;
    {
        let mut st = state.lock().await;
        if st.runtime.as_ref().is_some_and(|r| r.generation == my_gen) {
            if let Some(q) = emitter.current_queue() {
                st.bump_queue_gen(&q, &queue_gen_atomic);
            } else {
                st.queue_gen = st.queue_gen.wrapping_add(1);
                queue_gen_atomic.store(st.queue_gen, Ordering::Release);
            }
            st.runtime = None;
        }
    }
    if let Some(sh) = session_handle_weak.upgrade() {
        if let Ok(mut guard) = sh.try_lock() {
            if guard.as_ref().is_some_and(|s| s.generation == my_gen) {
                *guard = None;
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn emit_video_streaming_state(
    auth_rx: &watch::Receiver<bool>,
    out_tx: &mpsc::UnboundedSender<Value>,
    capabilities: &[String],
    backend: &str,
    viewer_count: usize,
    fps: u64,
    plan: &EncoderPlan,
    message: Option<&str>,
    diagnostics: Option<&super::driver::KvmDiagnostics>,
) {
    if *auth_rx.borrow() {
        let mut payload = json!({
            "type": KVM_MSG_STATE,
            "state": KVM_STREAM_STATE_STREAMING,
            "capabilities": capabilities,
            "backend": backend,
            "viewerCount": viewer_count,
            "fps": fps,
            "codec": plan.codec.as_str(),
            "encoder": plan.backend.as_str(),
            "performanceTier": plan.performance_tier.as_str(),
        });
        if let Some(msg) = message {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("message".to_string(), json!(msg));
            }
        }
        if let Some(diag) = diagnostics {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("diagnostics".to_string(), diag.to_json());
            }
        }
        let _ = out_tx.send(payload);
    }
}

pub(crate) struct VideoStreamStateSnapshot {
    pub streaming: bool,
    pub viewer_count: usize,
    pub fps: u64,
    pub codec: &'static str,
    pub encoder: &'static str,
    pub performance_tier: &'static str,
    pub dims: Option<(u32, u32)>,
}

impl KvmVideoController {
    pub(crate) async fn current_state_snapshot(&self) -> VideoStreamStateSnapshot {
        let st = self.state.lock().await;
        let viewer_count = st.viewers.len();
        let streaming = st.runtime.is_some();
        let (fps, codec, encoder, performance_tier) = if let Some(ref rt) = st.runtime {
            (
                rt.actual_fps,
                rt.actual_codec.as_str(),
                rt.actual_backend.as_str(),
                rt.performance_tier.as_str(),
            )
        } else {
            (0, "", "", self.performance_tier_str())
        };
        drop(st);
        let dims = self.latest_dimensions().await;
        VideoStreamStateSnapshot {
            streaming,
            viewer_count,
            fps,
            codec,
            encoder,
            performance_tier,
            dims,
        }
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
        let wire_code = super::legacy_wire_error_code(err.code);
        let mut payload = json!({
            "type": KVM_MSG_STATE,
            "state": KVM_STREAM_STATE_ERROR,
            "capabilities": capabilities,
            "backend": backend,
            "error": wire_code,
            "message": err.message,
        });
        if wire_code != err.code {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert(
                    "diagnostics".to_string(),
                    super::driver::KvmDiagnostics {
                        video: Some(super::driver::KvmSubsystemDiagnostic {
                            status: super::KVM_DIAG_STATUS_ERROR.to_string(),
                            mode: None,
                            code: Some(err.code.to_string()),
                            detail: Some(err.message.clone()),
                        }),
                        ..Default::default()
                    }
                    .to_json(),
                );
            }
        }
        let _ = out_tx.send(payload);
    }
}

/// Resolves as soon as the stream stop signal is `true` or its sender has been dropped.
pub(crate) async fn wait_stop_signal(stop_rx: &mut watch::Receiver<bool>) {
    if *stop_rx.borrow() {
        return;
    }
    while stop_rx.changed().await.is_ok() {
        if *stop_rx.borrow() {
            return;
        }
    }
}

async fn send_frame_or_stop(
    frame_tx: &mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
    stop_rx: &mut watch::Receiver<bool>,
    item: Result<KvmCapturedFrame, KvmError>,
) -> bool {
    if *stop_rx.borrow() {
        return false;
    }
    tokio::select! {
        biased;
        _ = wait_stop_signal(stop_rx) => false,
        res = frame_tx.send(item) => res.is_ok(),
    }
}

/// Shared streaming HTTP `multipart/x-mixed-replace` MJPEG parser reused by MJPEG-based drivers.
pub async fn pump_mjpeg_response(
    resp: Response,
    frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
    stop_rx: watch::Receiver<bool>,
) {
    pump_mjpeg_response_with_idle_timeout(resp, frame_tx, stop_rx, None).await;
}

/// Streams multipart MJPEG frames while enforcing an optional per-chunk idle read timeout
/// without imposing a total-body deadline on healthy continuous streams.
pub async fn pump_mjpeg_response_with_idle_timeout(
    mut resp: Response,
    frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
    mut stop_rx: watch::Receiver<bool>,
    idle_timeout: Option<Duration>,
) {
    if *stop_rx.borrow() {
        return;
    }
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let boundary = extract_multipart_boundary(content_type).unwrap_or_else(|| "frame".to_string());
    let mut parser = MultipartMjpegParser::new(&boundary);

    loop {
        let next_chunk = async {
            if let Some(limit) = idle_timeout {
                match tokio::time::timeout(limit, resp.chunk()).await {
                    Ok(res) => res,
                    Err(_) => {
                        return Err(KvmError::new(
                            super::KVM_ERROR_TIMEOUT,
                            "MJPEG stream idle read timed out",
                        ));
                    }
                }
            } else {
                resp.chunk().await
            }
            .map_err(|e| {
                if e.is_timeout() {
                    KvmError::new(
                        super::KVM_ERROR_TIMEOUT,
                        "MJPEG stream idle read timed out",
                    )
                } else {
                    KvmError::new(
                        KVM_ERROR_STREAMER_UNAVAILABLE,
                        "MJPEG stream disconnected",
                    )
                }
            })
        };
        tokio::select! {
            biased;
            _ = wait_stop_signal(&mut stop_rx) => {
                break;
            }
            chunk_res = next_chunk => {
                match chunk_res {
                    Ok(Some(chunk)) => {
                        let events = parser.push_bytes(&chunk);
                        for ev in events {
                            match ev {
                                Ok(frame) => {
                                    if !send_frame_or_stop(&frame_tx, &mut stop_rx, Ok(frame)).await {
                                        return;
                                    }
                                }
                                Err(err) => {
                                    if err.code != KVM_ERROR_FRAME_TOO_LARGE {
                                        let _ = send_frame_or_stop(&frame_tx, &mut stop_rx, Err(err)).await;
                                        return;
                                    }
                                }
                            }
                        }
                    }
                    Ok(None) => break,
                    Err(err) => {
                        let _ = send_frame_or_stop(&frame_tx, &mut stop_rx, Err(err)).await;
                        break;
                    }
                }
            }
        }
    }
}

/// Reads the first complete JPEG frame from an MJPEG response within `timeout_dur`,
/// dropping the response stream immediately afterward so upstream client slots never leak.
pub async fn read_first_mjpeg_frame(
    mut resp: Response,
    timeout_dur: Duration,
) -> Result<KvmCapturedFrame, KvmError> {
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let boundary = extract_multipart_boundary(content_type).unwrap_or_else(|| "frame".to_string());
    let mut parser = MultipartMjpegParser::new(&boundary);
    let deadline = tokio::time::Instant::now() + timeout_dur;

    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err(KvmError::new(
                super::KVM_ERROR_TIMEOUT,
                "Timed out waiting for MJPEG fallback snapshot frame",
            ));
        }
        let remaining = deadline.saturating_duration_since(now);
        let chunk_res = tokio::time::timeout(remaining, resp.chunk())
            .await
            .map_err(|_| {
                KvmError::new(
                    super::KVM_ERROR_TIMEOUT,
                    "Timed out reading MJPEG fallback snapshot frame",
                )
            })?;
        match chunk_res {
            Ok(Some(chunk)) => {
                for ev in parser.push_bytes(&chunk) {
                    match ev {
                        Ok(frame) => return Ok(frame),
                        Err(err) => return Err(err),
                    }
                }
            }
            Ok(None) => {
                return Err(KvmError::new(
                    KVM_ERROR_STREAMER_UNAVAILABLE,
                    "MJPEG stream ended before yielding a frame",
                ));
            }
            Err(_) => {
                return Err(KvmError::new(
                    KVM_ERROR_STREAMER_UNAVAILABLE,
                    "MJPEG stream read failed during snapshot fallback",
                ));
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

pub(super) enum DrainedRawFrame {
    Frame {
        frame: KvmCapturedFrame,
        dropped: u64,
        trailing_err: Option<KvmError>,
    },
    Err(KvmError),
    Closed,
}

pub(super) fn drain_raw_rx_latest(
    first: Option<Result<KvmCapturedFrame, KvmError>>,
    raw_rx: &mut mpsc::Receiver<Result<KvmCapturedFrame, KvmError>>,
) -> DrainedRawFrame {
    let mut latest = match first {
        Some(Ok(frame)) => frame,
        Some(Err(err)) => return DrainedRawFrame::Err(err),
        None => return DrainedRawFrame::Closed,
    };
    let mut dropped = 0u64;
    loop {
        match raw_rx.try_recv() {
            Ok(Ok(newer)) => {
                latest = newer;
                dropped = dropped.saturating_add(1);
            }
            Ok(Err(err)) => {
                return DrainedRawFrame::Frame {
                    frame: latest,
                    dropped,
                    trailing_err: Some(err),
                };
            }
            Err(mpsc::error::TryRecvError::Empty)
            | Err(mpsc::error::TryRecvError::Disconnected) => {
                return DrainedRawFrame::Frame {
                    frame: latest,
                    dropped,
                    trailing_err: None,
                };
            }
        }
    }
}

pub(super) fn should_monitor_encode_time(plan: &EncoderPlan) -> bool {
    // NativeV4l2m2m already runs zero-backlog ring draining + latest-frame capture + bounded
    // in-flight backpressure, so in high-FPS/uncapped mode (>= 60 fps) let the hardware stream
    // at its natural sustainable rate instead of stepping down when hw_ms > 1.5 * (1000 / 240).
    !(plan.backend == KvmEncoderBackend::NativeV4l2m2m && plan.fps >= 60)
}

pub(super) fn compute_min_interval_ms(
    codec: KvmVideoCodec,
    target_active_fps: u64,
    target_idle_fps: u64,
    active_fps_cap: u64,
    is_active: bool,
) -> Duration {
    // H.264 already deduplicates unchanged frames to 0 encode / 0 network bytes, so
    // changed frames MUST NOT be held back by idle_fps (e.g. 2 FPS / 500ms).
    // Preserve idle_fps throttling for MJPEG passthrough where static/heartbeat frames
    // carry full JPEG bandwidth.
    let target_fps = if codec == KvmVideoCodec::H264 || is_active {
        target_active_fps.min(active_fps_cap)
    } else {
        target_idle_fps.min(active_fps_cap)
    }
    .max(KVM_LIMIT_MIN_FPS);
    Duration::from_millis((1_000 / target_fps).max(1))
}

pub(super) fn fast_frame_fingerprint(bytes: &[u8]) -> [u8; 16] {
    // Deterministic 128-bit full-buffer fingerprint using two independent 64-bit
    // word-chunked FNV/splitmix lanes seeded with exact byte length.
    let len = bytes.len() as u64;
    let mut h1 = len.wrapping_mul(0x9e37_79b9_7f4a_7c15) ^ 0xcbf2_9ce4_8422_2325;
    let mut h2 = len
        .rotate_left(32)
        .wrapping_mul(0xbf58_476d_1ce4_e5b9)
        ^ 0x94d0_49bb_1331_11eb;

    let mut chunks = bytes.chunks_exact(16);
    for chunk in &mut chunks {
        let w0 = u64::from_le_bytes(chunk[0..8].try_into().unwrap());
        let w1 = u64::from_le_bytes(chunk[8..16].try_into().unwrap());
        h1 = (h1 ^ w0).wrapping_mul(0x1000_0000_01b3);
        h2 = (h2 ^ w1).wrapping_mul(0x9e37_79b9_7f4a_7c15);
        h1 = h1.rotate_left(27) ^ h2;
        h2 = h2.rotate_left(31).wrapping_add(w0);
    }

    let rem = chunks.remainder();
    let mut tail_lo = 0u64;
    let mut tail_hi = 0u64;
    for (i, &b) in rem.iter().enumerate() {
        if i < 8 {
            tail_lo |= u64::from(b) << (i * 8);
        } else {
            tail_hi |= u64::from(b) << ((i - 8) * 8);
        }
    }
    h1 ^= tail_lo ^ len.wrapping_mul(0x517c_c1b7_2722_0a95);
    h2 ^= tail_hi ^ (len ^ 0xa076_1d64_78bd_642f);

    h1 = (h1 ^ (h1 >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    h2 = (h2 ^ (h2 >> 30)).wrapping_mul(0x94d0_49bb_1331_11eb);
    h1 ^= h2 >> 17;
    h2 ^= h1 >> 23;
    h1 = (h1 ^ (h1 >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    h2 = (h2 ^ (h2 >> 27)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    h1 ^= h1 >> 31;
    h2 ^= h2 >> 31;

    let mut out = [0u8; 16];
    out[0..8].copy_from_slice(&h1.to_le_bytes());
    out[8..16].copy_from_slice(&h2.to_le_bytes());
    out
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
