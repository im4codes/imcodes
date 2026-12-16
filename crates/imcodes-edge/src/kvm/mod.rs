pub mod atx;
pub mod driver;
pub mod hid;
pub mod kvmd_driver;
pub mod msd;
pub mod video;
#[cfg(test)]
mod tests;

use crate::computer_use::ComputerUseResultPayload;
use atx::KvmAtxController;
use driver::{create_kvm_driver, KvmConfig, KvmDriver, KvmProbeResult};
use hid::KvmHidController;
use msd::KvmMsdController;
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use tokio::sync::{mpsc, watch, Mutex};
use video::KvmVideoController;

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
pub const KVM_LIMIT_MAX_FPS: u64 = 30;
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
pub const KVM_LIMIT_HID_MAX_KEY_NAME_CHARS: usize = 64;
pub const KVM_LIMIT_HID_MAX_COMBO_KEYS: usize = 8;
pub const KVM_LIMIT_MSD_MAX_URL_BYTES: usize = 2_048;
pub const KVM_LIMIT_MSD_MAX_IMAGE_NAME_CHARS: usize = 256;
pub const KVM_LIMIT_MAX_ERROR_MESSAGE_CHARS: usize = 512;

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

pub const KVM_OCU_TOOL_SCREENSHOT: &str = "screenshot";
pub const KVM_OCU_TOOL_KVM_MSD: &str = "kvm_msd";
pub const KVM_OCU_TOOL_KVM_ATX: &str = "kvm_atx";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KvmError {
    pub code: &'static str,
    pub message: String,
}

impl KvmError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        let raw = message.into();
        let trimmed: String = raw.chars().take(KVM_LIMIT_MAX_ERROR_MESSAGE_CHARS).collect();
        Self {
            code,
            message: trimmed,
        }
    }
}

pub struct KvmPlugin {
    driver: Arc<dyn KvmDriver>,
    video: Arc<KvmVideoController>,
    hid: Arc<KvmHidController>,
    msd: Arc<KvmMsdController>,
    atx: Arc<KvmAtxController>,
    probed: Arc<RwLock<KvmProbeResult>>,
    cap_watch_tx: watch::Sender<u64>,
    probe_lock: Arc<Mutex<()>>,
    ws_bound: AtomicBool,
}

impl KvmPlugin {
    pub fn from_state_dir(state_dir: Option<PathBuf>) -> Self {
        let config = KvmConfig::load(state_dir.as_deref());
        Self::from_config(config)
    }

    pub fn from_config(config: KvmConfig) -> Self {
        let driver = create_kvm_driver(config);
        Self::from_driver(driver)
    }

    pub fn from_driver(driver: Arc<dyn KvmDriver>) -> Self {
        let video = Arc::new(KvmVideoController::new(Arc::clone(&driver)));
        let hid = Arc::new(KvmHidController::new(Arc::clone(&driver)));
        let msd = Arc::new(KvmMsdController::new(Arc::clone(&driver)));
        let atx = Arc::new(KvmAtxController::new(Arc::clone(&driver)));
        let (cap_watch_tx, _) = watch::channel(0u64);
        Self {
            driver,
            video,
            hid,
            msd,
            atx,
            probed: Arc::new(RwLock::new(KvmProbeResult::default())),
            cap_watch_tx,
            probe_lock: Arc::new(Mutex::new(())),
            ws_bound: AtomicBool::new(false),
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

    pub fn capability_watch(&self) -> watch::Receiver<u64> {
        self.cap_watch_tx.subscribe()
    }

    pub fn hid_controller(&self) -> &Arc<KvmHidController> {
        &self.hid
    }

    pub async fn probe_capabilities(&self) -> KvmProbeResult {
        let _guard = self.probe_lock.lock().await;
        let next = self.driver.probe().await;
        let changed = if let Ok(mut cur) = self.probed.write() {
            if *cur != next {
                *cur = next.clone();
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
        self.ws_bound.store(true, Ordering::Release);
        let this = Arc::clone(self);
        tokio::spawn(async move {
            let probed = this.probe_capabilities().await;
            if probed.available && *auth_rx.borrow() {
                let mut state_msg = json!({
                    "type": KVM_MSG_STATE,
                    "state": KVM_STREAM_STATE_IDLE,
                    "capabilities": probed.to_capability_vec(),
                    "viewerCount": this.video.viewer_count().await,
                });
                if let (Some(backend), Some(obj)) =
                    (probed.backend.as_deref(), state_msg.as_object_mut())
                {
                    obj.insert("backend".to_string(), json!(backend));
                }
                let _ = out_tx.send(state_msg);
            }
        });
    }

    pub async fn on_disconnected(&self) {
        self.ws_bound.store(false, Ordering::Release);
        self.video.stop_all().await;
        let _ = self.hid.release_all().await;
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
        let this = Arc::clone(self);
        let msg_type = msg_type.to_string();
        let payload = payload.clone();
        let tx = out_tx.clone();
        let auth = auth_rx.clone();
        tokio::spawn(async move {
            this.handle_command(&msg_type, &payload, &tx, &auth).await;
        });
        true
    }

    async fn handle_command(
        &self,
        msg_type: &str,
        payload: &Value,
        out_tx: &mpsc::UnboundedSender<Value>,
        auth_rx: &watch::Receiver<bool>,
    ) {
        if !*auth_rx.borrow() {
            return;
        }
        if !self.is_kvm_enabled() {
            let _ = self.probe_capabilities().await;
        }
        let caps = self.capabilities();
        let req_id = payload
            .get("requestId")
            .and_then(|v| v.as_str())
            .map(ToString::to_string);

        match msg_type {
            KVM_MSG_START => {
                if !self.is_kvm_enabled() {
                    let _ = out_tx.send(json!({
                        "type": KVM_MSG_STATE,
                        "state": KVM_STREAM_STATE_UNAVAILABLE,
                        "capabilities": caps,
                        "backend": self.driver.backend_id(),
                        "requestId": req_id,
                        "error": KVM_ERROR_KVM_UNAVAILABLE,
                        "message": "AIKVM backend is not available",
                    }));
                    return;
                }
                match self
                    .video
                    .start_viewer(payload, caps, out_tx.clone(), auth_rx.clone())
                    .await
                {
                    Ok(state_msg) => {
                        if *auth_rx.borrow() {
                            let _ = out_tx.send(state_msg);
                        }
                    }
                    Err(err) => {
                        if *auth_rx.borrow() {
                            let _ = out_tx.send(json!({
                                "type": KVM_MSG_STATE,
                                "state": KVM_STREAM_STATE_ERROR,
                                "capabilities": self.capabilities(),
                                "backend": self.driver.backend_id(),
                                "requestId": req_id,
                                "error": err.code,
                                "message": err.message,
                            }));
                        }
                    }
                }
            }
            KVM_MSG_STOP => {
                let msg = self.video.stop_viewer(payload, caps).await;
                if self.video.viewer_count().await == 0 {
                    let _ = self.hid.release_all().await;
                }
                if *auth_rx.borrow() {
                    let _ = out_tx.send(msg);
                }
            }
            KVM_MSG_HID => {
                if !self.is_kvm_enabled() {
                    let _ = out_tx.send(build_error_reply(
                        KVM_MSG_HID,
                        payload,
                        KVM_ERROR_HID_UNAVAILABLE,
                        "KVM HID is not available",
                    ));
                    return;
                }
                self.video.record_input_activity();
                let res = self.hid.handle_message(payload).await;
                let reply = match res {
                    Ok(()) => {
                        let mut reply = payload.clone();
                        if let Some(obj) = reply.as_object_mut() {
                            obj.insert("type".to_string(), json!(KVM_MSG_HID));
                            obj.insert("ok".to_string(), json!(true));
                        }
                        reply
                    }
                    Err(err) => build_error_reply(KVM_MSG_HID, payload, err.code, &err.message),
                };
                if *auth_rx.borrow() {
                    let _ = out_tx.send(reply);
                }
            }
            KVM_MSG_MSD => {
                let probed = self.probed.read().map(|p| p.clone()).unwrap_or_default();
                let action = payload
                    .get("action")
                    .and_then(|v| v.as_str())
                    .unwrap_or(KVM_MSD_ACTION_STATUS);
                let reply = if !probed.available {
                    build_error_reply(
                        KVM_MSG_MSD,
                        payload,
                        KVM_ERROR_KVM_UNAVAILABLE,
                        "AIKVM backend is not available",
                    )
                } else {
                    match self.msd.handle_action(payload, &probed).await {
                        Ok(result) => json!({
                            "type": KVM_MSG_MSD,
                            "action": action,
                            "requestId": req_id,
                            "ok": true,
                            "result": result,
                        }),
                        Err(err) => build_error_reply(KVM_MSG_MSD, payload, err.code, &err.message),
                    }
                };
                if *auth_rx.borrow() {
                    let _ = out_tx.send(reply);
                }
            }
            KVM_MSG_ATX => {
                let probed = self.probed.read().map(|p| p.clone()).unwrap_or_default();
                let action = payload
                    .get("action")
                    .and_then(|v| v.as_str())
                    .unwrap_or(KVM_ATX_ACTION_STATUS);
                let reply = if !probed.available {
                    build_error_reply(
                        KVM_MSG_ATX,
                        payload,
                        KVM_ERROR_KVM_UNAVAILABLE,
                        "AIKVM backend is not available",
                    )
                } else {
                    match self.atx.handle_action(payload, &probed).await {
                        Ok(result) => json!({
                            "type": KVM_MSG_ATX,
                            "action": action,
                            "requestId": req_id,
                            "ok": true,
                            "result": result,
                        }),
                        Err(err) => build_error_reply(KVM_MSG_ATX, payload, err.code, &err.message),
                    }
                };
                if *auth_rx.borrow() {
                    let _ = out_tx.send(reply);
                }
            }
            _ => {}
        }
    }

    pub async fn execute_ocu_tool(
        &self,
        tool: &str,
        args: &Map<String, Value>,
    ) -> ComputerUseResultPayload {
        if !self.is_kvm_enabled() {
            let _ = self.probe_capabilities().await;
        }
        let probed = self.probed.read().map(|p| p.clone()).unwrap_or_default();
        if !probed.available {
            return ComputerUseResultPayload::failure(KVM_ERROR_KVM_UNAVAILABLE, false);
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

        if tool == KVM_OCU_TOOL_SCREENSHOT {
            return match self.video.capture_snapshot_base64(Some(500)).await {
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

        self.video.record_input_activity();
        let frame_dims = self.video.latest_dimensions().await;
        let hid_res = self
            .hid
            .execute_ocu_action(tool, args, frame_dims, || async {
                self.video
                    .capture_snapshot_base64(Some(5_000))
                    .await
                    .ok()
                    .and_then(|s| s.width.zip(s.height))
            })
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

fn build_error_reply(msg_type: &str, req: &Value, code: &str, message: &str) -> Value {
    let mut obj = Map::new();
    obj.insert("type".to_string(), json!(msg_type));
    obj.insert("ok".to_string(), json!(false));
    obj.insert("error".to_string(), json!(code));
    obj.insert(
        "message".to_string(),
        json!(message
            .chars()
            .take(KVM_LIMIT_MAX_ERROR_MESSAGE_CHARS)
            .collect::<String>()),
    );
    if let Some(req_id) = req.get("requestId").and_then(|v| v.as_str()) {
        obj.insert("requestId".to_string(), json!(req_id));
    }
    if let Some(action) = req.get("action").and_then(|v| v.as_str()) {
        obj.insert("action".to_string(), json!(action));
    }
    if let Some(event) = req.get("event").and_then(|v| v.as_str()) {
        obj.insert("event".to_string(), json!(event));
    }
    Value::Object(obj)
}
