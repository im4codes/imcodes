pub mod atx;
pub mod ch9329;
pub mod driver;
pub mod encoder;
pub mod hid;
pub mod jetkvm_driver;
pub mod kvmd_driver;
pub mod msd;
pub mod nanokvm_driver;
pub mod one_kvm_v2;
pub mod usb_ui_bridge;
pub mod v4l2_capture;
pub mod v4l2_hid_driver;
pub mod v4l2_m2m;
pub mod video;
pub mod webrtc_worker;
#[cfg(test)]
mod tests;

use crate::computer_use::ComputerUseResultPayload;
use atx::KvmAtxController;
use driver::{create_kvm_driver, KvmConfig, KvmDriver, KvmProbeResult};
use encoder::KvmEncoderOptions;
use hid::KvmHidController;
use msd::KvmMsdController;
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::sync::{mpsc, watch, Mutex};
use tokio::task::JoinHandle;
use video::{BoundedDropOldestFrameQueue, KvmVideoController};

pub const KVM_CAPABILITY_AIKVM: &str = "kvm.aikvm.v1";
pub const KVM_CAPABILITY_VIDEO_MJPEG: &str = "kvm.video.mjpeg.v1";
pub const KVM_CAPABILITY_VIDEO_H264: &str = "kvm.video.h264.v1";
pub const KVM_CAPABILITY_HID: &str = "kvm.hid.v1";
pub const KVM_CAPABILITY_MSD: &str = "kvm.msd.v1";
pub const KVM_CAPABILITY_ATX: &str = "kvm.atx.v1";

pub const KVM_BACKEND_AUTO: &str = "auto";
pub const KVM_BACKEND_KVMD: &str = "kvmd";
pub const KVM_BACKEND_ONEKVM: &str = "onekvm";
pub const KVM_BACKEND_PIKVM: &str = "pikvm";
pub const KVM_BACKEND_BLIKVM: &str = "blikvm";
pub const KVM_BACKEND_JETKVM: &str = "jetkvm";
pub const KVM_BACKEND_NANOKVM: &str = "nanokvm";
pub const KVM_BACKEND_V4L2_HID: &str = "v4l2_hid";
pub const KVM_BACKEND_CUSTOM: &str = "custom";

pub const KVM_MSG_START: &str = "kvm.start";
pub const KVM_MSG_STOP: &str = "kvm.stop";
pub const KVM_MSG_STATE: &str = "kvm.state";
pub const KVM_MSG_FRAME: &str = "kvm.frame";
pub const KVM_MSG_HID: &str = "kvm.hid";
pub const KVM_MSG_MSD: &str = "kvm.msd";
pub const KVM_MSG_ATX: &str = "kvm.atx";

pub const KVM_LIMIT_MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
pub const KVM_LIMIT_MIN_FPS: u64 = 1;
pub const KVM_LIMIT_IDLE_MIN_FPS: u64 = 1;
pub const KVM_LIMIT_IDLE_MAX_FPS: u64 = 2;
pub const KVM_LIMIT_ACTIVE_DEFAULT_FPS: u64 = 15;
pub const KVM_LIMIT_MAX_FPS: u64 = 240;
pub const KVM_LIMIT_KEYFRAME_HEARTBEAT_MS: u64 = 5_000;
pub const KVM_LIMIT_ACTIVE_INPUT_HOLD_MS: u64 = 2_000;
pub const KVM_LIMIT_MAX_STREAM_QUEUE_FRAMES: usize = 2;
pub const KVM_LIMIT_HID_ABS_MIN: i32 = -32_768;
pub const KVM_LIMIT_HID_ABS_MAX: i32 = 32_767;
pub const KVM_LIMIT_HID_REL_MIN: i32 = -127;
pub const KVM_LIMIT_HID_REL_MAX: i32 = 127;
pub const KVM_LIMIT_HID_WHEEL_MIN: i32 = -127;
pub const KVM_LIMIT_HID_WHEEL_MAX: i32 = 127;
pub const KVM_LIMIT_HID_MAX_TYPE_TEXT_BYTES: usize = 4_096;
const _: () = assert!(
    KVM_LIMIT_HID_MAX_TYPE_TEXT_BYTES == imcodes_aikvm_bridge::protocol::MAX_TYPE_TEXT_BYTES
);
pub const KVM_LIMIT_HID_MAX_KEY_NAME_CHARS: usize = 64;
pub const KVM_LIMIT_HID_MAX_COMBO_KEYS: usize = 8;
pub const KVM_LIMIT_MSD_MAX_URL_BYTES: usize = 2_048;
pub const KVM_LIMIT_MSD_MAX_IMAGE_NAME_CHARS: usize = 256;
pub const KVM_LIMIT_MAX_REQUEST_ID_CHARS: usize = 128;
pub const KVM_LIMIT_MAX_VIEWER_SESSION_ID_CHARS: usize = 128;
pub const KVM_LIMIT_MAX_ERROR_MESSAGE_CHARS: usize = 512;
pub const KVM_LIMIT_MIN_STREAM_DIMENSION: u32 = 64;
pub const KVM_LIMIT_MAX_IMAGE_DIMENSION: u32 = 8_192;
pub const KVM_LIMIT_MIN_BITRATE_KBPS: u32 = 64;
pub const KVM_LIMIT_MAX_BITRATE_KBPS: u32 = 50_000;

pub const KVM_VIDEO_CODEC_AUTO: &str = "auto";
pub const KVM_VIDEO_CODEC_MJPEG: &str = "mjpeg";
pub const KVM_VIDEO_CODEC_H264: &str = "h264";

pub const KVM_FRAME_MIME_JPEG: &str = "image/jpeg";
pub const KVM_FRAME_MIME_H264: &str = "video/h264";

pub const KVM_ENCODER_BACKEND_MJPEG_PASSTHROUGH: &str = "mjpeg_passthrough";
pub const KVM_ENCODER_BACKEND_NATIVE_V4L2M2M: &str = "native_v4l2m2m";
pub const KVM_ENCODER_BACKEND_FFMPEG_V4L2M2M: &str = "ffmpeg_v4l2m2m";
pub const KVM_ENCODER_BACKEND_FFMPEG_VAAPI: &str = "ffmpeg_vaapi";
pub const KVM_ENCODER_BACKEND_FFMPEG_QSV: &str = "ffmpeg_qsv";
pub const KVM_ENCODER_BACKEND_FFMPEG_VIDEOTOOLBOX: &str = "ffmpeg_videotoolbox";
pub const KVM_ENCODER_BACKEND_FFMPEG_LIBX264: &str = "ffmpeg_libx264";
pub const KVM_ENCODER_BACKEND_FFMPEG_OPENH264: &str = "ffmpeg_openh264";

pub const KVM_PERFORMANCE_TIER_CONSTRAINED: &str = "constrained";
pub const KVM_PERFORMANCE_TIER_STANDARD: &str = "standard";

pub const KVM_TARGET_OS_WINDOWS: &str = "windows";
pub const KVM_TARGET_OS_MACOS: &str = "macos";
pub const KVM_TARGET_OS_LINUX: &str = "linux";

pub const KVM_HID_EVENT_MOUSE_MOVE_ABS: &str = "mouse_move_abs";
pub const KVM_HID_EVENT_MOUSE_MOVE: &str = "mouse_move";
pub const KVM_HID_EVENT_MOUSE_BUTTON: &str = "mouse_button";
pub const KVM_HID_EVENT_MOUSE_WHEEL: &str = "mouse_wheel";
pub const KVM_HID_EVENT_KEY: &str = "key";
pub const KVM_HID_EVENT_KEY_COMBO: &str = "key_combo";
pub const KVM_HID_EVENT_TYPE_TEXT: &str = "type_text";
pub const KVM_HID_EVENT_RELEASE_ALL: &str = "release_all";

pub const KVM_MOUSE_BUTTON_LEFT: &str = "left";
pub const KVM_MOUSE_BUTTON_RIGHT: &str = "right";
pub const KVM_MOUSE_BUTTON_MIDDLE: &str = "middle";
pub const KVM_MOUSE_BUTTON_BACK: &str = "back";
pub const KVM_MOUSE_BUTTON_FORWARD: &str = "forward";
pub const KVM_MOUSE_BUTTON_EXTRA: &str = "extra";

pub const KVM_INPUT_STATE_PRESSED: &str = "pressed";
pub const KVM_INPUT_STATE_RELEASED: &str = "released";
pub const KVM_INPUT_STATE_CLICK: &str = "click";

pub const KVM_MSD_ACTION_STATUS: &str = "status";
pub const KVM_MSD_ACTION_LIST: &str = "list";
pub const KVM_MSD_ACTION_UPLOAD_URL: &str = "upload_url";
pub const KVM_MSD_ACTION_BIND: &str = "bind";
pub const KVM_MSD_ACTION_MOUNT: &str = "mount";
pub const KVM_MSD_ACTION_UNMOUNT: &str = "unmount";
pub const KVM_MSD_ACTION_REMOVE: &str = "remove";

pub const KVM_MSD_MODE_CDROM: &str = "cdrom";
pub const KVM_MSD_MODE_FLASH: &str = "flash";

pub const KVM_ATX_ACTION_STATUS: &str = "status";
pub const KVM_ATX_ACTION_POWER: &str = "power";
pub const KVM_ATX_ACTION_POWER_LONG: &str = "power_long";
pub const KVM_ATX_ACTION_RESET: &str = "reset";

pub const KVM_STREAM_STATE_IDLE: &str = "idle";
pub const KVM_STREAM_STATE_STREAMING: &str = "streaming";
pub const KVM_STREAM_STATE_STOPPED: &str = "stopped";
pub const KVM_STREAM_STATE_UNAVAILABLE: &str = "unavailable";
pub const KVM_STREAM_STATE_ERROR: &str = "error";

pub const KVM_ERROR_INVALID_REQUEST: &str = "invalid_request";
pub const KVM_ERROR_KVM_UNAVAILABLE: &str = "kvm_unavailable";
pub const KVM_ERROR_KVM_NOT_CONFIGURED: &str = "kvm_not_configured";
pub const KVM_ERROR_DRIVER_NOT_IMPLEMENTED: &str = "driver_not_implemented";
pub const KVM_ERROR_AUTH_FAILED: &str = "auth_failed";
pub const KVM_ERROR_SSRF_BLOCKED: &str = "ssrf_blocked";
pub const KVM_ERROR_INVALID_URL: &str = "invalid_url";
pub const KVM_ERROR_INVALID_URL_SCHEME: &str = "invalid_url_scheme";
pub const KVM_ERROR_PATH_TRAVERSAL: &str = "path_traversal";
pub const KVM_ERROR_MSD_UNAVAILABLE_NON_OTG: &str = "msd_unavailable_non_otg";
pub const KVM_ERROR_MSD_BUSY: &str = "msd_busy";
pub const KVM_ERROR_MSD_NOT_FOUND: &str = "msd_not_found";
pub const KVM_ERROR_ATX_UNAVAILABLE: &str = "atx_unavailable";
pub const KVM_ERROR_HID_UNAVAILABLE: &str = "hid_unavailable";
pub const KVM_ERROR_STREAMER_UNAVAILABLE: &str = "streamer_unavailable";
pub const KVM_ERROR_FRAME_TOO_LARGE: &str = "frame_too_large";
pub const KVM_ERROR_TIMEOUT: &str = "timeout";
pub const KVM_ERROR_HTTP_ERROR: &str = "http_error";
pub const KVM_ERROR_NO_SIGNAL: &str = "no_signal";
pub const KVM_ERROR_CAPTURE_DEVICE_NOT_FOUND: &str = "capture_device_not_found";
pub const KVM_ERROR_BACKEND_UNREACHABLE: &str = "backend_unreachable";
pub const KVM_ERROR_WEBRTC_SESSION_REQUIRED: &str = "webrtc_session_required";

pub const KVM_DIAG_STATUS_OK: &str = "ok";
pub const KVM_DIAG_STATUS_WARNING: &str = "warning";
pub const KVM_DIAG_STATUS_ERROR: &str = "error";
pub const KVM_DIAG_STATUS_UNAVAILABLE: &str = "unavailable";

pub const KVM_DIAG_HINT_NO_SIGNAL_EDID: &str = "no_signal_edid";
pub const KVM_DIAG_HINT_WRONG_PORT_OR_NO_CAPTURE: &str = "wrong_port_or_no_capture";
pub const KVM_DIAG_HINT_NON_OTG_MSD: &str = "non_otg_msd";
pub const KVM_DIAG_HINT_CH9329_SERIAL_HID: &str = "ch9329_serial_hid";
pub const KVM_DIAG_HINT_HID_DEVICE_MISSING: &str = "hid_device_missing";
pub const KVM_DIAG_HINT_ATX_UNAVAILABLE: &str = "atx_unavailable";
pub const KVM_DIAG_HINT_AUTH_FAILED: &str = "auth_failed";
pub const KVM_DIAG_HINT_BACKEND_UNREACHABLE: &str = "backend_unreachable";
pub const KVM_DIAG_HINT_WEBRTC_SESSION_REQUIRED: &str = "webrtc_session_required";
pub const KVM_DIAG_HINT_CONSTRAINED_ENCODER: &str = "constrained_encoder";

pub const KVM_DIAG_LIMIT_MAX_MODE_CHARS: usize = 64;
pub const KVM_DIAG_LIMIT_MAX_DETAIL_CHARS: usize = 256;
pub const KVM_DIAG_LIMIT_MAX_HINTS: usize = 16;

/// Maps newly introduced granular error codes to categories accepted by baseline
/// `960667a3` `validateKvmOutboundMessage` so older servers never drop outbound frames.
pub(crate) fn legacy_wire_error_code(code: &str) -> &'static str {
    match code {
        KVM_ERROR_NO_SIGNAL | KVM_ERROR_WEBRTC_SESSION_REQUIRED => KVM_ERROR_STREAMER_UNAVAILABLE,
        KVM_ERROR_CAPTURE_DEVICE_NOT_FOUND | KVM_ERROR_BACKEND_UNREACHABLE => {
            KVM_ERROR_KVM_UNAVAILABLE
        }
        KVM_ERROR_INVALID_REQUEST => KVM_ERROR_INVALID_REQUEST,
        KVM_ERROR_KVM_UNAVAILABLE => KVM_ERROR_KVM_UNAVAILABLE,
        KVM_ERROR_KVM_NOT_CONFIGURED => KVM_ERROR_KVM_NOT_CONFIGURED,
        KVM_ERROR_DRIVER_NOT_IMPLEMENTED => KVM_ERROR_DRIVER_NOT_IMPLEMENTED,
        KVM_ERROR_AUTH_FAILED => KVM_ERROR_AUTH_FAILED,
        KVM_ERROR_SSRF_BLOCKED => KVM_ERROR_SSRF_BLOCKED,
        KVM_ERROR_INVALID_URL => KVM_ERROR_INVALID_URL,
        KVM_ERROR_INVALID_URL_SCHEME => KVM_ERROR_INVALID_URL_SCHEME,
        KVM_ERROR_PATH_TRAVERSAL => KVM_ERROR_PATH_TRAVERSAL,
        KVM_ERROR_MSD_UNAVAILABLE_NON_OTG => KVM_ERROR_MSD_UNAVAILABLE_NON_OTG,
        KVM_ERROR_MSD_BUSY => KVM_ERROR_MSD_BUSY,
        KVM_ERROR_MSD_NOT_FOUND => KVM_ERROR_MSD_NOT_FOUND,
        KVM_ERROR_ATX_UNAVAILABLE => KVM_ERROR_ATX_UNAVAILABLE,
        KVM_ERROR_HID_UNAVAILABLE => KVM_ERROR_HID_UNAVAILABLE,
        KVM_ERROR_STREAMER_UNAVAILABLE => KVM_ERROR_STREAMER_UNAVAILABLE,
        KVM_ERROR_FRAME_TOO_LARGE => KVM_ERROR_FRAME_TOO_LARGE,
        KVM_ERROR_TIMEOUT => KVM_ERROR_TIMEOUT,
        KVM_ERROR_HTTP_ERROR => KVM_ERROR_HTTP_ERROR,
        _ => KVM_ERROR_KVM_UNAVAILABLE,
    }
}

pub const KVM_OCU_TOOL_SCREENSHOT: &str = "screenshot";
pub const KVM_OCU_TOOL_ACCESSIBILITY_TREE: &str = "accessibility_tree";
pub const KVM_OCU_TOOL_KVM_MSD: &str = "kvm_msd";
pub const KVM_OCU_TOOL_KVM_ATX: &str = "kvm_atx";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KvmError {
    pub code: &'static str,
    pub message: String,
}

pub(crate) fn utf16_unit_len(s: &str) -> usize {
    s.encode_utf16().count()
}

pub(crate) fn is_non_empty_bounded_utf16(s: &str, max_units: usize) -> bool {
    !s.trim().is_empty() && utf16_unit_len(s) <= max_units
}

pub(crate) fn truncate_utf16_units(s: &str, max_units: usize) -> String {
    let mut units = 0usize;
    let mut out = String::new();
    for ch in s.chars() {
        let ch_units = ch.len_utf16();
        if units + ch_units > max_units {
            break;
        }
        units += ch_units;
        out.push(ch);
    }
    out
}

impl KvmError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        let raw = message.into();
        let trimmed = truncate_utf16_units(&raw, KVM_LIMIT_MAX_ERROR_MESSAGE_CHARS);
        Self {
            code,
            message: trimmed,
        }
    }
}

const DEFAULT_CAPABILITY_REPROBE_INTERVAL: Duration = Duration::from_secs(10);
const MAX_EMPTY_REPROBE_INTERVAL: Duration = Duration::from_secs(60);

pub struct KvmPlugin {
    driver: Arc<dyn KvmDriver>,
    video: Arc<KvmVideoController>,
    hid: Arc<KvmHidController>,
    msd: Arc<KvmMsdController>,
    atx: Arc<KvmAtxController>,
    ui_bridge: Arc<usb_ui_bridge::UsbUiBridgeClient>,
    probed: Arc<RwLock<KvmProbeResult>>,
    cap_watch_tx: watch::Sender<u64>,
    probe_lock: Arc<Mutex<()>>,
    ws_bound: AtomicBool,
    conn_gen: Arc<AtomicU64>,
    hid_gen: Arc<AtomicU64>,
    conn_watch_tx: watch::Sender<u64>,
    probe_task: Arc<Mutex<Option<JoinHandle<()>>>>,
    probe_interval: Arc<RwLock<Duration>>,
}

impl KvmPlugin {
    pub fn from_state_dir(state_dir: Option<PathBuf>) -> Self {
        let config = KvmConfig::load(state_dir.as_deref());
        Self::from_config(config)
    }

    pub fn from_config(config: KvmConfig) -> Self {
        let encoder_opts = KvmEncoderOptions {
            ffmpeg_path: config.ffmpeg_path.clone(),
            allow_constrained_1080p: config.allow_constrained_1080p,
        };
        let driver = create_kvm_driver(config);
        Self::from_driver_with_encoder_opts(driver, encoder_opts)
    }

    pub fn from_driver(driver: Arc<dyn KvmDriver>) -> Self {
        Self::from_driver_with_encoder_opts(driver, KvmEncoderOptions::default())
    }

    pub fn from_driver_with_encoder_opts(
        driver: Arc<dyn KvmDriver>,
        encoder_opts: KvmEncoderOptions,
    ) -> Self {
        let conn_gen = Arc::new(AtomicU64::new(0));
        let hid_gen = Arc::new(AtomicU64::new(0));
        let (conn_watch_tx, _) = watch::channel(0u64);
        let hid = Arc::new(KvmHidController::new_with_gens(
            Arc::clone(&driver),
            Arc::clone(&conn_gen),
            Arc::clone(&hid_gen),
        ));
        let video = Arc::new(KvmVideoController::new_with_controllers_and_encoder(
            Arc::clone(&driver),
            Arc::clone(&conn_gen),
            Arc::clone(&hid_gen),
            Some(Arc::clone(&hid)),
            encoder_opts,
        ));
        let msd = Arc::new(KvmMsdController::new(Arc::clone(&driver)));
        let atx = Arc::new(KvmAtxController::new(Arc::clone(&driver)));
        let ui_bridge = Arc::new(usb_ui_bridge::UsbUiBridgeClient::new(driver.ui_serial_dev()));
        let (cap_watch_tx, _) = watch::channel(0u64);
        Self {
            driver,
            video,
            hid,
            msd,
            atx,
            ui_bridge,
            probed: Arc::new(RwLock::new(KvmProbeResult::default())),
            cap_watch_tx,
            probe_lock: Arc::new(Mutex::new(())),
            ws_bound: AtomicBool::new(false),
            conn_gen,
            hid_gen,
            conn_watch_tx,
            probe_task: Arc::new(Mutex::new(None)),
            probe_interval: Arc::new(RwLock::new(DEFAULT_CAPABILITY_REPROBE_INTERVAL)),
        }
    }

    #[cfg(test)]
    pub fn set_probe_interval_for_test(&self, interval: Duration) {
        if let Ok(mut g) = self.probe_interval.write() {
            *g = interval;
        }
    }

    pub fn driver_id(&self) -> &'static str {
        self.driver.driver_id()
    }

    pub fn capabilities(&self) -> Vec<String> {
        self.probed
            .read()
            .map(|p| p.to_capability_vec())
            .unwrap_or_default()
    }

    pub fn is_kvm_enabled(&self) -> bool {
        self.probed.read().map(|p| p.available).unwrap_or(false)
    }

    pub fn diagnostic_error(&self) -> Option<KvmError> {
        self.probed
            .read()
            .ok()
            .and_then(|p| p.diagnostic_error.clone())
    }

    pub fn has_diagnostic_failure(&self) -> bool {
        self.probed
            .read()
            .is_ok_and(|p| !p.available && p.diagnostic_error.is_some())
    }

    pub fn has_intentional_diagnostic_failure(&self) -> bool {
        self.probed.read().is_ok_and(|p| {
            !p.available
                && p.diagnostic_error.as_ref().is_some_and(|diag| {
                    diag.code == KVM_ERROR_DRIVER_NOT_IMPLEMENTED
                        || self.driver.has_explicit_configuration()
                })
        })
    }

    pub fn capability_watch(&self) -> watch::Receiver<u64> {
        self.cap_watch_tx.subscribe()
    }

    pub fn frame_queue(&self) -> Arc<BoundedDropOldestFrameQueue> {
        self.video.frame_queue()
    }

    pub fn bind_frame_queue(&self, queue: Arc<BoundedDropOldestFrameQueue>) {
        self.video.bind_frame_queue(queue);
    }

    pub fn has_active_viewers(&self) -> bool {
        self.video.has_active_viewers()
    }

    pub fn dropped_frames_count(&self) -> u64 {
        self.video.dropped_frames_count()
    }

    pub fn hid_controller(&self) -> &Arc<KvmHidController> {
        &self.hid
    }

    pub fn video_controller(&self) -> &Arc<KvmVideoController> {
        &self.video
    }

    pub fn current_conn_gen(&self) -> u64 {
        self.conn_gen.load(Ordering::Acquire)
    }

    pub fn subscribe_conn_gen(&self) -> watch::Receiver<u64> {
        self.conn_watch_tx.subscribe()
    }

    fn advance_conn_gen(&self) -> u64 {
        let next_gen = self.conn_gen.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
        self.conn_watch_tx.send_replace(next_gen);
        next_gen
    }

    pub async fn probe_capabilities(&self) -> KvmProbeResult {
        let mut next = {
            let _guard = self.probe_lock.lock().await;
            let mut res = self.driver.probe().await;
            if res.available && res.video_mjpeg && !res.video_h264 && self.video.is_h264_probed() {
                res.video_h264 = self.video.cached_h264_available();
            }
            let changed = if let Ok(mut cur) = self.probed.write() {
                if *cur != res {
                    *cur = res.clone();
                    true
                } else {
                    false
                }
            } else {
                false
            };
            self.video.set_latest_diagnostics(res.diagnostics.clone());
            if changed {
                let next_gen = self.cap_watch_tx.borrow().wrapping_add(1);
                let _ = self.cap_watch_tx.send(next_gen);
            }
            res
        };

        if next.available && next.video_mjpeg && !next.video_h264 && !self.video.is_h264_probed()
        {
            let h264_ok = self.video.probe_h264_available().await;
            if h264_ok {
                next.video_h264 = true;
                let changed = if let Ok(mut cur) = self.probed.write() {
                    if cur.available && cur.video_mjpeg && !cur.video_h264 {
                        cur.video_h264 = true;
                        true
                    } else {
                        false
                    }
                } else {
                    false
                };
                if changed {
                    let next_gen = self.cap_watch_tx.borrow().wrapping_add(1);
                    let _ = self.cap_watch_tx.send(next_gen);
                }
            }
        }
        next
    }

    pub async fn probe_if_explicitly_configured(&self) {
        if self.driver.has_explicit_configuration() {
            let _ = self.probe_capabilities().await;
        }
    }

    pub fn on_authenticated(
        self: &Arc<Self>,
        out_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        self.start_authenticated_session(out_tx, None, auth_rx);
    }

    pub fn on_authenticated_with_frame_queue(
        self: &Arc<Self>,
        out_tx: mpsc::UnboundedSender<Value>,
        frame_queue: Arc<BoundedDropOldestFrameQueue>,
        auth_rx: watch::Receiver<bool>,
    ) {
        self.start_authenticated_session(out_tx, Some(frame_queue), auth_rx);
    }

    fn start_authenticated_session(
        self: &Arc<Self>,
        out_tx: mpsc::UnboundedSender<Value>,
        frame_queue: Option<Arc<BoundedDropOldestFrameQueue>>,
        mut auth_rx: watch::Receiver<bool>,
    ) {
        self.ws_bound.store(true, Ordering::Release);
        let my_gen = self.advance_conn_gen();
        if let Some(q) = frame_queue {
            self.video.bind_frame_queue(q);
        }
        let this = Arc::clone(self);
        tokio::spawn(async move {
            let mut task_slot = this.probe_task.lock().await;
            if let Some(old) = task_slot.take() {
                old.abort();
            }
            let loop_this = Arc::clone(&this);
            let handle = tokio::spawn(async move {
                let probed = loop_this.probe_capabilities().await;
                if loop_this.conn_gen.load(Ordering::Acquire) != my_gen || !*auth_rx.borrow() {
                    return;
                }
                let probe_sig = |p: &KvmProbeResult,
                                 target_os: Option<&'static str>|
                 -> (bool, Option<String>, Vec<String>, Option<Value>, Option<&'static str>) {
                    (
                        p.available,
                        p.backend.clone(),
                        p.to_capability_vec(),
                        p.diagnostics.as_ref().map(|d| d.to_json()),
                        target_os,
                    )
                };
                if let Some(dev) = loop_this.driver.ui_serial_dev() {
                    loop_this.ui_bridge.set_discovered_dev(Some(dev));
                }
                let initial_target_os = loop_this.ui_bridge.cached_target_os();
                let mut last_sig = probe_sig(&probed, initial_target_os);
                if probed.available {
                    let mut state_msg = json!({
                        "type": KVM_MSG_STATE,
                        "state": KVM_STREAM_STATE_IDLE,
                        "capabilities": probed.to_capability_vec(),
                        "viewerCount": loop_this.video.viewer_count().await,
                        "performanceTier": loop_this.video.performance_tier_str(),
                    });
                    if let (Some(backend), Some(obj)) =
                        (probed.backend.as_deref(), state_msg.as_object_mut())
                    {
                        obj.insert("backend".to_string(), json!(backend));
                    }
                    if let (Some(target_os), Some(obj)) =
                        (initial_target_os, state_msg.as_object_mut())
                    {
                        obj.insert("targetOs".to_string(), json!(target_os));
                    }
                    if let (Some(diag), Some(obj)) =
                        (probed.diagnostics.as_ref(), state_msg.as_object_mut())
                    {
                        obj.insert("diagnostics".to_string(), diag.to_json());
                    }
                    let _ = out_tx.send(state_msg);

                    if initial_target_os.is_none() {
                        let bg_this = Arc::clone(&loop_this);
                        let bg_tx = out_tx.clone();
                        let bg_auth = auth_rx.clone();
                        tokio::spawn(async move {
                            let Some(detected_os) = bg_this
                                .ui_bridge
                                .probe_target_os(Duration::from_millis(250))
                                .await
                            else {
                                return;
                            };
                            if bg_this.conn_gen.load(Ordering::Acquire) != my_gen
                                || !*bg_auth.borrow()
                            {
                                return;
                            }
                            let cur_probed = bg_this
                                .probed
                                .read()
                                .map(|p| p.clone())
                                .unwrap_or_default();
                            if !cur_probed.available {
                                return;
                            }
                            let snap = bg_this.video.current_state_snapshot().await;
                            let mut os_state_msg = json!({
                                "type": KVM_MSG_STATE,
                                "state": if snap.streaming { KVM_STREAM_STATE_STREAMING } else { KVM_STREAM_STATE_IDLE },
                                "capabilities": cur_probed.to_capability_vec(),
                                "viewerCount": snap.viewer_count,
                                "performanceTier": snap.performance_tier,
                                "targetOs": detected_os,
                            });
                            if snap.streaming {
                                if let Some(obj) = os_state_msg.as_object_mut() {
                                    obj.insert("fps".to_string(), json!(snap.fps));
                                    if !snap.codec.is_empty() {
                                        obj.insert("codec".to_string(), json!(snap.codec));
                                    }
                                    if !snap.encoder.is_empty() {
                                        obj.insert("encoder".to_string(), json!(snap.encoder));
                                    }
                                    if let Some((w, h)) = snap.dims {
                                        obj.insert("width".to_string(), json!(w));
                                        obj.insert("height".to_string(), json!(h));
                                    }
                                }
                            }
                            if let (Some(backend), Some(obj)) =
                                (cur_probed.backend.as_deref(), os_state_msg.as_object_mut())
                            {
                                obj.insert("backend".to_string(), json!(backend));
                            }
                            if let (Some(diag), Some(obj)) =
                                (cur_probed.diagnostics.as_ref(), os_state_msg.as_object_mut())
                            {
                                obj.insert("diagnostics".to_string(), diag.to_json());
                            }
                            let _ = bg_tx.send(os_state_msg);
                        });
                    }
                } else if loop_this.driver.has_explicit_configuration() {
                    let err = probed.diagnostic_error.clone().unwrap_or_else(|| {
                        KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "AIKVM backend is not available")
                    });
                    let backend = probed
                        .backend
                        .clone()
                        .unwrap_or_else(|| loop_this.driver.backend_id());
                    let _ = out_tx.send(build_state_error_reply(
                        KVM_STREAM_STATE_UNAVAILABLE,
                        probed.to_capability_vec(),
                        &backend,
                        None,
                        err.code,
                        &err.message,
                        probed.diagnostics.as_ref(),
                    ));
                }

                let mut empty_backoff = loop_this
                    .probe_interval
                    .read()
                    .map(|d| *d)
                    .unwrap_or(DEFAULT_CAPABILITY_REPROBE_INTERVAL);

                loop {
                    let base_interval = loop_this
                        .probe_interval
                        .read()
                        .map(|d| *d)
                        .unwrap_or(DEFAULT_CAPABILITY_REPROBE_INTERVAL);
                    let wait_for = if loop_this.is_kvm_enabled()
                        || loop_this.driver.has_explicit_configuration()
                    {
                        empty_backoff = base_interval;
                        base_interval
                    } else if cfg!(target_os = "linux") {
                        let d = empty_backoff;
                        empty_backoff = empty_backoff
                            .saturating_mul(2)
                            .min(MAX_EMPTY_REPROBE_INTERVAL);
                        d
                    } else {
                        break;
                    };

                    tokio::select! {
                        biased;
                        changed = auth_rx.changed() => {
                            if changed.is_err() || !*auth_rx.borrow() {
                                break;
                            }
                        }
                        _ = tokio::time::sleep(wait_for) => {}
                    }
                    if loop_this.conn_gen.load(Ordering::Acquire) != my_gen || !*auth_rx.borrow() {
                        break;
                    }
                    let next_probed = loop_this.probe_capabilities().await;
                    if loop_this.conn_gen.load(Ordering::Acquire) != my_gen || !*auth_rx.borrow() {
                        break;
                    }
                    if let Some(dev) = loop_this.driver.ui_serial_dev() {
                        loop_this.ui_bridge.set_discovered_dev(Some(dev));
                    }
                    let next_target_os = loop_this.ui_bridge.cached_target_os();
                    let next_sig = probe_sig(&next_probed, next_target_os);
                    if next_sig != last_sig {
                        last_sig = next_sig;
                        if next_probed.available {
                            // Preserve actual live stream state so re-probe updates never overwrite streaming with idle.
                            let snap = loop_this.video.current_state_snapshot().await;
                            let mut state_msg = json!({
                                "type": KVM_MSG_STATE,
                                "state": if snap.streaming { KVM_STREAM_STATE_STREAMING } else { KVM_STREAM_STATE_IDLE },
                                "capabilities": next_probed.to_capability_vec(),
                                "viewerCount": snap.viewer_count,
                                "performanceTier": snap.performance_tier,
                            });
                            if snap.streaming {
                                if let Some(obj) = state_msg.as_object_mut() {
                                    obj.insert("fps".to_string(), json!(snap.fps));
                                    if !snap.codec.is_empty() {
                                        obj.insert("codec".to_string(), json!(snap.codec));
                                    }
                                    if !snap.encoder.is_empty() {
                                        obj.insert("encoder".to_string(), json!(snap.encoder));
                                    }
                                    if let Some((w, h)) = snap.dims {
                                        obj.insert("width".to_string(), json!(w));
                                        obj.insert("height".to_string(), json!(h));
                                    }
                                }
                            }
                            if let (Some(backend), Some(obj)) =
                                (next_probed.backend.as_deref(), state_msg.as_object_mut())
                            {
                                obj.insert("backend".to_string(), json!(backend));
                            }
                            if let (Some(target_os), Some(obj)) =
                                (next_target_os, state_msg.as_object_mut())
                            {
                                obj.insert("targetOs".to_string(), json!(target_os));
                            }
                            if let (Some(diag), Some(obj)) =
                                (next_probed.diagnostics.as_ref(), state_msg.as_object_mut())
                            {
                                obj.insert("diagnostics".to_string(), diag.to_json());
                            }
                            let _ = out_tx.send(state_msg);
                        } else if loop_this.driver.has_explicit_configuration()
                            || loop_this.video.viewer_count().await > 0
                        {
                            let err = next_probed.diagnostic_error.clone().unwrap_or_else(|| {
                                KvmError::new(
                                    KVM_ERROR_KVM_UNAVAILABLE,
                                    "AIKVM backend is not available",
                                )
                            });
                            let backend = next_probed
                                .backend
                                .clone()
                                .unwrap_or_else(|| loop_this.driver.backend_id());
                            let _ = out_tx.send(build_state_error_reply(
                                KVM_STREAM_STATE_UNAVAILABLE,
                                next_probed.to_capability_vec(),
                                &backend,
                                None,
                                err.code,
                                &err.message,
                                next_probed.diagnostics.as_ref(),
                            ));
                        }
                    }
                }
            });
            *task_slot = Some(handle);
        });
    }

    pub async fn on_disconnected(&self) {
        self.ws_bound.store(false, Ordering::Release);
        self.advance_conn_gen();
        self.hid_gen.fetch_add(1, Ordering::AcqRel);
        if let Some(handle) = self.probe_task.lock().await.take() {
            handle.abort();
            let _ = handle.await;
        }
        self.video.stop_all().await;
    }

    pub async fn shutdown(&self) {
        self.on_disconnected().await;
    }

    pub fn dispatch_command(
        self: &Arc<Self>,
        msg_type: &str,
        payload: &Value,
        out_tx: &mpsc::UnboundedSender<Value>,
        auth_rx: &watch::Receiver<bool>,
    ) -> bool {
        if !matches!(
            msg_type,
            KVM_MSG_START | KVM_MSG_STOP | KVM_MSG_HID | KVM_MSG_MSD | KVM_MSG_ATX
        ) {
            return false;
        }
        let expected_gen = self.conn_gen.load(Ordering::Acquire);
        let expected_hid_gen = self.hid_gen.load(Ordering::Acquire);
        if msg_type == KVM_MSG_HID && self.is_kvm_enabled() && *auth_rx.borrow() {
            if let Ok(req_id) = validate_optional_request_id(payload) {
                self.video.record_input_activity();
                let rx = self.hid.enqueue_ws_message(
                    expected_gen,
                    expected_hid_gen,
                    payload.clone(),
                );
                let this = Arc::clone(self);
                let payload_clone = payload.clone();
                let tx = out_tx.clone();
                let auth = auth_rx.clone();
                tokio::spawn(async move {
                    if !*auth.borrow() || this.conn_gen.load(Ordering::Acquire) != expected_gen {
                        return;
                    }
                    let reply = match rx.await {
                        Ok(Ok(event)) => build_hid_success_reply(&event, req_id.as_deref()),
                        Ok(Err(err)) => {
                            build_error_reply(KVM_MSG_HID, &payload_clone, err.code, &err.message)
                        }
                        Err(_) => build_error_reply(
                            KVM_MSG_HID,
                            &payload_clone,
                            KVM_ERROR_KVM_UNAVAILABLE,
                            "HID worker unavailable",
                        ),
                    };
                    if *auth.borrow() && this.conn_gen.load(Ordering::Acquire) == expected_gen {
                        let _ = tx.send(reply);
                    }
                });
                return true;
            }
        }
        let this = Arc::clone(self);
        let msg_type = msg_type.to_string();
        let payload = payload.clone();
        let tx = out_tx.clone();
        let auth = auth_rx.clone();
        tokio::spawn(async move {
            this.handle_command(expected_gen, expected_hid_gen, &msg_type, &payload, &tx, &auth)
                .await;
        });
        true
    }

    async fn handle_command(
        &self,
        expected_gen: u64,
        expected_hid_gen: u64,
        msg_type: &str,
        payload: &Value,
        out_tx: &mpsc::UnboundedSender<Value>,
        auth_rx: &watch::Receiver<bool>,
    ) {
        let is_current_conn =
            || *auth_rx.borrow() && self.conn_gen.load(Ordering::Acquire) == expected_gen;
        if !is_current_conn() {
            return;
        }
        let req_id = match validate_optional_request_id(payload) {
            Ok(id) => id,
            Err(err) => {
                let err_reply = if msg_type == KVM_MSG_START || msg_type == KVM_MSG_STOP {
                    build_state_error_reply(
                        if msg_type == KVM_MSG_STOP {
                            KVM_STREAM_STATE_ERROR
                        } else {
                            KVM_STREAM_STATE_UNAVAILABLE
                        },
                        self.capabilities(),
                        &self.driver.backend_id(),
                        None,
                        err.code,
                        &err.message,
                        None,
                    )
                } else {
                    build_error_reply(msg_type, payload, err.code, &err.message)
                };
                if is_current_conn() {
                    let _ = out_tx.send(err_reply);
                }
                return;
            }
        };

        let mut probed = self.probed.read().map(|p| p.clone()).unwrap_or_default();
        let need_refresh = !probed.available
            || (msg_type == KVM_MSG_MSD && !probed.msd)
            || (msg_type == KVM_MSG_ATX && !probed.atx);
        if need_refresh {
            probed = self.probe_capabilities().await;
        }
        if !is_current_conn() {
            return;
        }
        let caps = probed.to_capability_vec();

        match msg_type {
            KVM_MSG_START => {
                if !probed.available {
                    let diag = probed.diagnostic_error.clone().unwrap_or_else(|| {
                        KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "AIKVM backend is not available")
                    });
                    if is_current_conn() {
                        let _ = out_tx.send(build_state_error_reply(
                            KVM_STREAM_STATE_UNAVAILABLE,
                            caps,
                            &self.driver.backend_id(),
                            req_id.as_deref(),
                            diag.code,
                            &diag.message,
                            probed.diagnostics.as_ref(),
                        ));
                    }
                    return;
                }
                match self
                    .video
                    .start_viewer_for_conn(
                        Some(expected_gen),
                        payload,
                        caps,
                        out_tx.clone(),
                        auth_rx.clone(),
                    )
                    .await
                {
                    Ok(mut state_msg) => {
                        if let Some(obj) = state_msg.as_object_mut() {
                            if let Some(ref backend) = probed.backend {
                                obj.insert("backend".to_string(), json!(backend));
                            }
                            if let Some(target_os) = self.ui_bridge.cached_target_os() {
                                obj.insert("targetOs".to_string(), json!(target_os));
                            }
                            if let Some(ref diag) = probed.diagnostics {
                                obj.insert("diagnostics".to_string(), diag.to_json());
                            }
                        }
                        if is_current_conn() {
                            let _ = out_tx.send(state_msg);
                        }
                    }
                    Err(err) => {
                        if is_current_conn() {
                            let _ = out_tx.send(build_state_error_reply(
                                KVM_STREAM_STATE_ERROR,
                                self.capabilities(),
                                &self.driver.backend_id(),
                                req_id.as_deref(),
                                err.code,
                                &err.message,
                                probed.diagnostics.as_ref(),
                            ));
                        }
                    }
                }
            }
            KVM_MSG_STOP => {
                match self
                    .video
                    .stop_viewer_for_conn(Some(expected_gen), payload, caps)
                    .await
                {
                    Ok((msg, _remaining)) => {
                        if is_current_conn() {
                            let _ = out_tx.send(msg);
                        }
                    }
                    Err(err) => {
                        if is_current_conn() {
                            let _ = out_tx.send(build_state_error_reply(
                                KVM_STREAM_STATE_ERROR,
                                self.capabilities(),
                                &self.driver.backend_id(),
                                req_id.as_deref(),
                                err.code,
                                &err.message,
                                probed.diagnostics.as_ref(),
                            ));
                        }
                    }
                }
            }
            KVM_MSG_HID => {
                if !probed.available {
                    let diag = probed.diagnostic_error.clone().unwrap_or_else(|| {
                        KvmError::new(KVM_ERROR_HID_UNAVAILABLE, "KVM HID is not available")
                    });
                    if is_current_conn() {
                        let _ = out_tx.send(build_error_reply(
                            KVM_MSG_HID,
                            payload,
                            diag.code,
                            &diag.message,
                        ));
                    }
                    return;
                }
                if self.hid_gen.load(Ordering::Acquire) != expected_hid_gen {
                    if is_current_conn() {
                        let _ = out_tx.send(build_error_reply(
                            KVM_MSG_HID,
                            payload,
                            KVM_ERROR_KVM_UNAVAILABLE,
                            "HID operation cancelled after viewer stop",
                        ));
                    }
                    return;
                }
                self.video.record_input_activity();
                let reply = match self
                    .hid
                    .enqueue_ws_message(expected_gen, expected_hid_gen, payload.clone())
                    .await
                {
                    Ok(Ok(event)) => build_hid_success_reply(&event, req_id.as_deref()),
                    Ok(Err(err)) => {
                        build_error_reply(KVM_MSG_HID, payload, err.code, &err.message)
                    }
                    Err(_) => build_error_reply(
                        KVM_MSG_HID,
                        payload,
                        KVM_ERROR_KVM_UNAVAILABLE,
                        "HID worker unavailable",
                    ),
                };
                if is_current_conn() {
                    let _ = out_tx.send(reply);
                }
            }
            KVM_MSG_MSD => {
                let raw_action = payload
                    .get("action")
                    .and_then(|v| v.as_str())
                    .unwrap_or(KVM_MSD_ACTION_STATUS);
                let reply = if !probed.available {
                    let diag = probed.diagnostic_error.clone().unwrap_or_else(|| {
                        KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "AIKVM backend is not available")
                    });
                    build_error_reply(KVM_MSG_MSD, payload, diag.code, &diag.message)
                } else {
                    match self.msd.handle_action(payload, &probed).await {
                        Ok(result) => build_action_success_reply(
                            KVM_MSG_MSD,
                            raw_action,
                            req_id.as_deref(),
                            result,
                        ),
                        Err(err) => build_error_reply(KVM_MSG_MSD, payload, err.code, &err.message),
                    }
                };
                if is_current_conn() {
                    let _ = out_tx.send(reply);
                }
            }
            KVM_MSG_ATX => {
                let raw_action = payload
                    .get("action")
                    .and_then(|v| v.as_str())
                    .unwrap_or(KVM_ATX_ACTION_STATUS);
                let reply = if !probed.available {
                    let diag = probed.diagnostic_error.clone().unwrap_or_else(|| {
                        KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "AIKVM backend is not available")
                    });
                    build_error_reply(KVM_MSG_ATX, payload, diag.code, &diag.message)
                } else {
                    match self.atx.handle_action(payload, &probed).await {
                        Ok(result) => build_action_success_reply(
                            KVM_MSG_ATX,
                            raw_action,
                            req_id.as_deref(),
                            result,
                        ),
                        Err(err) => build_error_reply(KVM_MSG_ATX, payload, err.code, &err.message),
                    }
                };
                if is_current_conn() {
                    let _ = out_tx.send(reply);
                }
            }
            _ => {}
        }
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub async fn execute_ocu_tool(
        &self,
        tool: &str,
        args: &Map<String, Value>,
    ) -> ComputerUseResultPayload {
        self.execute_ocu_tool_cancellable(tool, args, None, None).await
    }

    pub fn ui_bridge_client(&self) -> Arc<usb_ui_bridge::UsbUiBridgeClient> {
        Arc::clone(&self.ui_bridge)
    }

    pub async fn probe_foreground_context(
        &self,
        timeout: Duration,
    ) -> Result<(String, Option<String>), KvmError> {
        if let Some(dev) = self.driver.ui_serial_dev() {
            self.ui_bridge.set_discovered_dev(Some(dev));
        }
        self.ui_bridge.probe_foreground_context(timeout).await
    }

    #[cfg(test)]
    pub fn set_ui_bridge_for_test(&mut self, client: Arc<usb_ui_bridge::UsbUiBridgeClient>) {
        self.ui_bridge = client;
    }

    pub async fn execute_ocu_tool_cancellable(
        &self,
        tool: &str,
        args: &Map<String, Value>,
        cancel_flag: Option<Arc<AtomicBool>>,
        expected_conn_gen: Option<u64>,
    ) -> ComputerUseResultPayload {
        if expected_conn_gen.is_some_and(|g| self.conn_gen.load(Ordering::Acquire) != g) {
            return ComputerUseResultPayload::failure(
                format!("{KVM_ERROR_KVM_UNAVAILABLE}: Connection closed before OCU execution"),
                false,
            );
        }
        let mut probed = self.probed.read().map(|p| p.clone()).unwrap_or_default();
        let need_refresh = !probed.available
            || (tool == KVM_OCU_TOOL_KVM_MSD && !probed.msd)
            || (tool == KVM_OCU_TOOL_KVM_ATX && !probed.atx);
        if need_refresh {
            probed = self.probe_capabilities().await;
        }
        if expected_conn_gen.is_some_and(|g| self.conn_gen.load(Ordering::Acquire) != g) {
            return ComputerUseResultPayload::failure(
                format!("{KVM_ERROR_KVM_UNAVAILABLE}: Connection closed before OCU execution"),
                false,
            );
        }
        if !probed.available {
            let diag = probed.diagnostic_error.clone().unwrap_or_else(|| {
                KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "AIKVM backend is not available")
            });
            return ComputerUseResultPayload::failure(
                format!("{}: {}", diag.code, diag.message),
                false,
            );
        }

        if tool == KVM_OCU_TOOL_KVM_MSD {
            let mut msd_payload = Value::Object(args.clone());
            if let Some(obj) = msd_payload.as_object_mut() {
                obj.insert("type".to_string(), json!(KVM_MSG_MSD));
            }
            return match self.msd.handle_action(&msd_payload, &probed).await {
                Ok(val) => ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": val.to_string() })],
                    false,
                ),
                Err(err) => ComputerUseResultPayload::failure(
                    format!("{}: {}", err.code, err.message),
                    err.code == KVM_ERROR_TIMEOUT,
                ),
            };
        }

        if tool == KVM_OCU_TOOL_KVM_ATX {
            let mut atx_payload = Value::Object(args.clone());
            if let Some(obj) = atx_payload.as_object_mut() {
                obj.insert("type".to_string(), json!(KVM_MSG_ATX));
            }
            return match self.atx.handle_action(&atx_payload, &probed).await {
                Ok(val) => ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": val.to_string() })],
                    false,
                ),
                Err(err) => ComputerUseResultPayload::failure(
                    format!("{}: {}", err.code, err.message),
                    err.code == KVM_ERROR_TIMEOUT,
                ),
            };
        }

        if tool == KVM_OCU_TOOL_ACCESSIBILITY_TREE {
            if let Some(dev) = self.driver.ui_serial_dev() {
                self.ui_bridge.set_discovered_dev(Some(dev));
            }
            return match self
                .ui_bridge
                .get_ui_tree(args, Duration::from_secs(5))
                .await
            {
                Ok(resp) => {
                    let text = serde_json::to_string(&resp).unwrap_or_else(|_| "{}".to_string());
                    ComputerUseResultPayload::success(
                        vec![json!({ "type": "text", "text": text })],
                        resp.truncated,
                    )
                }
                Err(err) => ComputerUseResultPayload::failure(
                    format!("{}: {}", err.code, err.message),
                    err.code == KVM_ERROR_TIMEOUT,
                ),
            };
        }

        if tool == KVM_OCU_TOOL_SCREENSHOT {
            let max_age = if self.video.has_active_viewers() {
                Some(500)
            } else {
                None
            };
            return match self.video.capture_snapshot_base64(max_age).await {
                Ok(snap) => {
                    let mut items = vec![json!({
                        "type": "image",
                        "data": snap.base64_jpeg,
                        "mimeType": "image/jpeg",
                    })];
                    if let (Some(w), Some(h)) = (snap.width, snap.height) {
                        items.push(json!({
                            "type": "text",
                            "text": json!({ "width": w, "height": h, "mimeType": "image/jpeg" }).to_string(),
                        }));
                    }
                    ComputerUseResultPayload::success(items, false)
                }
                Err(err) => ComputerUseResultPayload::failure(
                    format!("{}: {}", err.code, err.message),
                    err.code == KVM_ERROR_TIMEOUT,
                ),
            };
        }

        let is_plain_text_tool = matches!(tool, "type" | "type_text")
            || (tool == "set_value"
                && !args.contains_key("elementIndex")
                && !args.contains_key("element_index")
                && !args.contains_key("index"));
        if is_plain_text_tool {
            if let Some(text) = args
                .get("text")
                .or_else(|| args.get("value"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty() && s.len() <= KVM_LIMIT_HID_MAX_TYPE_TEXT_BYTES)
            {
                if cancel_flag.as_ref().is_some_and(|f| f.load(Ordering::Acquire)) {
                    return ComputerUseResultPayload::failure("cancelled: action cancelled before execution", false);
                }
                if let Some(dev) = self.driver.ui_serial_dev() {
                    self.ui_bridge.set_discovered_dev(Some(dev));
                }
                if self
                    .ui_bridge
                    .ensure_type_text_capability(Duration::from_millis(800))
                    .await
                    .unwrap_or(false)
                {
                    if cancel_flag.as_ref().is_some_and(|f| f.load(Ordering::Acquire)) {
                        return ComputerUseResultPayload::failure(
                            "cancelled: action cancelled before execution",
                            false,
                        );
                    }
                    if expected_conn_gen.is_some_and(|g| self.conn_gen.load(Ordering::Acquire) != g) {
                        return ComputerUseResultPayload::failure(
                            format!("{KVM_ERROR_KVM_UNAVAILABLE}: Connection closed before OCU execution"),
                            false,
                        );
                    }
                    self.video.record_input_activity();
                    let bridge_ctx = usb_ui_bridge::UiBridgeCancelContext {
                        cancel_flag: cancel_flag.clone(),
                        conn_gen: Some(Arc::clone(&self.conn_gen)),
                        expected_conn_gen,
                        deadline: std::time::Instant::now() + Duration::from_millis(4_500),
                    };
                    match self
                        .ui_bridge
                        .type_text_cancellable(text, bridge_ctx)
                        .await
                    {
                        Ok(_) => {
                            if cancel_flag.as_ref().is_some_and(|f| f.load(Ordering::Acquire)) {
                                return ComputerUseResultPayload::failure(
                                    "cancelled: action cancelled during type_text",
                                    false,
                                );
                            }
                            if expected_conn_gen
                                .is_some_and(|g| self.conn_gen.load(Ordering::Acquire) != g)
                            {
                                return ComputerUseResultPayload::failure(
                                    format!("{KVM_ERROR_KVM_UNAVAILABLE}: Connection closed during type_text"),
                                    false,
                                );
                            }
                            let want_image =
                                args.get("includeImage").and_then(|v| v.as_bool()) == Some(true)
                                    || args.get("returnStateAfter").and_then(|v| v.as_str())
                                        == Some("snapshot");
                            let mut content = vec![
                                json!({ "type": "text", "text": format!("{tool} completed") }),
                            ];
                            if want_image {
                                if let Ok(snap) = self.video.capture_snapshot_base64(Some(0)).await {
                                    content.push(json!({
                                        "type": "image",
                                        "data": snap.base64_jpeg,
                                        "mimeType": "image/jpeg",
                                    }));
                                }
                            }
                            return ComputerUseResultPayload::success(content, false);
                        }
                        Err(err)
                            if matches!(
                                err.code,
                                usb_ui_bridge::KVM_ERROR_UI_BRIDGE_UNAVAILABLE
                                    | imcodes_aikvm_bridge::protocol::ERR_UNSUPPORTED_OP
                                    | imcodes_aikvm_bridge::protocol::ERR_INPUT_BLOCKED
                            ) =>
                        {
                            // Pre-dispatch unavailable/unsupported/UIPI-blocked: fall through to physical HID
                            // only if the action is still live and connection generation has not changed.
                            if cancel_flag.as_ref().is_some_and(|f| f.load(Ordering::Acquire)) {
                                return ComputerUseResultPayload::failure(
                                    "cancelled: action cancelled before HID fallback",
                                    false,
                                );
                            }
                            if expected_conn_gen
                                .is_some_and(|g| self.conn_gen.load(Ordering::Acquire) != g)
                            {
                                return ComputerUseResultPayload::failure(
                                    format!("{KVM_ERROR_KVM_UNAVAILABLE}: Connection closed before HID fallback"),
                                    false,
                                );
                            }
                        }
                        Err(err) => {
                            // Fail closed on partial delivery, timeout, cancel, or uncertain errors (NEVER replay via HID).
                            let msg_lower = err.message.to_ascii_lowercase();
                            let timed_out = err.code == KVM_ERROR_TIMEOUT
                                || msg_lower.contains("timed out")
                                || msg_lower.contains("timeout");
                            return ComputerUseResultPayload::failure(
                                format!("{}: {}", err.code, err.message),
                                timed_out,
                            );
                        }
                    }
                }
            }
        }

        self.video.record_input_activity();
        let frame_dims = self.video.latest_dimensions().await;
        let hid_res = self
            .hid
            .execute_ocu_action_cancellable(
                tool,
                args,
                frame_dims,
                || async {
                    self.video
                        .capture_snapshot_base64(Some(5_000))
                        .await
                        .ok()
                        .and_then(|s| s.width.zip(s.height))
                },
                cancel_flag,
                expected_conn_gen,
            )
            .await;
        if let Err(err) = hid_res {
            return ComputerUseResultPayload::failure(
                format!("{}: {}", err.code, err.message),
                err.code == KVM_ERROR_TIMEOUT,
            );
        }

        let want_image = args.get("includeImage").and_then(|v| v.as_bool()) == Some(true)
            || args.get("returnStateAfter").and_then(|v| v.as_str()) == Some("snapshot");
        let mut content = vec![json!({ "type": "text", "text": format!("{tool} completed") })];
        if want_image {
            if let Ok(snap) = self.video.capture_snapshot_base64(Some(0)).await {
                content.push(json!({
                    "type": "image",
                    "data": snap.base64_jpeg,
                    "mimeType": "image/jpeg",
                }));
            }
        }
        ComputerUseResultPayload::success(content, false)
    }
}

fn validate_optional_request_id(payload: &Value) -> Result<Option<String>, KvmError> {
    match payload.get("requestId") {
        None => Ok(None),
        Some(Value::String(s)) if is_non_empty_bounded_utf16(s, KVM_LIMIT_MAX_REQUEST_ID_CHARS) => {
            Ok(Some(s.clone()))
        }
        Some(_) => Err(KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid requestId")),
    }
}

fn is_valid_hid_event_name(event: &str) -> bool {
    matches!(
        event,
        KVM_HID_EVENT_MOUSE_MOVE_ABS
            | KVM_HID_EVENT_MOUSE_MOVE
            | KVM_HID_EVENT_MOUSE_BUTTON
            | KVM_HID_EVENT_MOUSE_WHEEL
            | KVM_HID_EVENT_KEY
            | KVM_HID_EVENT_KEY_COMBO
            | KVM_HID_EVENT_TYPE_TEXT
            | KVM_HID_EVENT_RELEASE_ALL
    )
}

fn is_valid_msd_action_name(action: &str) -> bool {
    matches!(
        action,
        KVM_MSD_ACTION_STATUS
            | KVM_MSD_ACTION_LIST
            | KVM_MSD_ACTION_UPLOAD_URL
            | KVM_MSD_ACTION_BIND
            | KVM_MSD_ACTION_MOUNT
            | KVM_MSD_ACTION_UNMOUNT
            | KVM_MSD_ACTION_REMOVE
    )
}

fn is_valid_atx_action_name(action: &str) -> bool {
    matches!(
        action,
        KVM_ATX_ACTION_STATUS
            | KVM_ATX_ACTION_POWER
            | KVM_ATX_ACTION_POWER_LONG
            | KVM_ATX_ACTION_RESET
    )
}

fn build_state_error_reply(
    state: &str,
    capabilities: Vec<String>,
    backend: &str,
    req_id: Option<&str>,
    code: &str,
    message: &str,
    diagnostics: Option<&driver::KvmDiagnostics>,
) -> Value {
    let wire_code = legacy_wire_error_code(code);
    let mut obj = Map::new();
    obj.insert("type".to_string(), json!(KVM_MSG_STATE));
    obj.insert("state".to_string(), json!(state));
    obj.insert("capabilities".to_string(), json!(capabilities));
    obj.insert("backend".to_string(), json!(backend));
    obj.insert("error".to_string(), json!(wire_code));
    obj.insert(
        "message".to_string(),
        json!(truncate_utf16_units(message, KVM_LIMIT_MAX_ERROR_MESSAGE_CHARS)),
    );
    if let Some(id) = req_id.filter(|s| !s.trim().is_empty()) {
        obj.insert("requestId".to_string(), json!(id));
    }
    if let Some(diag) = diagnostics {
        let mut owned = diag.clone();
        if wire_code != code && owned.backend.is_none() {
            owned.backend = Some(driver::KvmSubsystemDiagnostic {
                status: KVM_DIAG_STATUS_ERROR.to_string(),
                mode: Some(backend.to_string()),
                code: Some(code.to_string()),
                detail: Some(message.to_string()),
            });
        }
        obj.insert("diagnostics".to_string(), owned.to_json());
    } else if wire_code != code {
        obj.insert(
            "diagnostics".to_string(),
            driver::KvmDiagnostics {
                backend: Some(driver::KvmSubsystemDiagnostic {
                    status: KVM_DIAG_STATUS_ERROR.to_string(),
                    mode: Some(backend.to_string()),
                    code: Some(code.to_string()),
                    detail: Some(message.to_string()),
                }),
                ..Default::default()
            }
            .to_json(),
        );
    }
    Value::Object(obj)
}

fn build_hid_success_reply(event: &str, req_id: Option<&str>) -> Value {
    let mut obj = Map::new();
    obj.insert("type".to_string(), json!(KVM_MSG_HID));
    obj.insert("event".to_string(), json!(event));
    obj.insert("ok".to_string(), json!(true));
    if let Some(id) = req_id.filter(|s| !s.trim().is_empty()) {
        obj.insert("requestId".to_string(), json!(id));
    }
    Value::Object(obj)
}

fn build_action_success_reply(
    msg_type: &str,
    action: &str,
    req_id: Option<&str>,
    result: Value,
) -> Value {
    let mut obj = Map::new();
    obj.insert("type".to_string(), json!(msg_type));
    obj.insert("action".to_string(), json!(action));
    obj.insert("ok".to_string(), json!(true));
    obj.insert("result".to_string(), result);
    if let Some(id) = req_id.filter(|s| !s.trim().is_empty()) {
        obj.insert("requestId".to_string(), json!(id));
    }
    Value::Object(obj)
}

fn build_error_reply(msg_type: &str, req: &Value, code: &str, message: &str) -> Value {
    let mut obj = Map::new();
    obj.insert("type".to_string(), json!(msg_type));
    obj.insert("ok".to_string(), json!(false));
    obj.insert("error".to_string(), json!(legacy_wire_error_code(code)));
    obj.insert(
        "message".to_string(),
        json!(truncate_utf16_units(message, KVM_LIMIT_MAX_ERROR_MESSAGE_CHARS)),
    );
    if let Some(req_id) = req
        .get("requestId")
        .and_then(|v| v.as_str())
        .filter(|s| is_non_empty_bounded_utf16(s, KVM_LIMIT_MAX_REQUEST_ID_CHARS))
    {
        obj.insert("requestId".to_string(), json!(req_id));
    }
    if let Some(action) = req.get("action").and_then(|v| v.as_str()) {
        let valid = match msg_type {
            KVM_MSG_MSD => is_valid_msd_action_name(action),
            KVM_MSG_ATX => is_valid_atx_action_name(action),
            _ => false,
        };
        if valid {
            obj.insert("action".to_string(), json!(action));
        }
    }
    if msg_type == KVM_MSG_HID {
        if let Some(event) = req
            .get("event")
            .and_then(|v| v.as_str())
            .filter(|e| is_valid_hid_event_name(e))
        {
            obj.insert("event".to_string(), json!(event));
        }
    }
    Value::Object(obj)
}
