use super::driver::KvmInputAction;
use super::hid::{normalize_hid_coord, normalize_mouse_button};
use super::video::KvmH264Sample;
use super::{
    KvmPlugin, KVM_CAPABILITY_AIKVM, KVM_CAPABILITY_HID,
    KVM_CAPABILITY_VIDEO_H264, KVM_LIMIT_MAX_BITRATE_KBPS,
    KVM_LIMIT_MAX_FPS, KVM_LIMIT_MIN_BITRATE_KBPS, KVM_LIMIT_MIN_FPS,
};
use crate::remote_desktop::ipc::{WorkerEvent, WorkerLauncher, WorkerSessionHandle};
use crate::remote_desktop::{
    REMOTE_DESKTOP_ADAPTER_INPUT, REMOTE_DESKTOP_ADAPTER_LOCAL_DISCLOSURE,
    REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY, REMOTE_DESKTOP_CAPTURE_KVM,
    REMOTE_DESKTOP_ENCODER_H264, REMOTE_DESKTOP_LOCAL_ACCESS_STATE_MSG,
    REMOTE_DESKTOP_MSG_ANSWER, REMOTE_DESKTOP_MSG_CANCEL, REMOTE_DESKTOP_MSG_ICE,
    REMOTE_DESKTOP_MSG_LEASE, REMOTE_DESKTOP_MSG_MODE_SET, REMOTE_DESKTOP_MSG_MODE_STATE,
    REMOTE_DESKTOP_MSG_OFFER, REMOTE_DESKTOP_MSG_PREPARE, REMOTE_DESKTOP_MSG_RENEGOTIATE,
    REMOTE_DESKTOP_MSG_STATUS, REMOTE_DESKTOP_MSG_STOP, REMOTE_DESKTOP_MSG_TERMINAL,
    REMOTE_DESKTOP_PLATFORM_LINUX, REMOTE_DESKTOP_PROTOCOL_VERSION,
    REMOTE_DESKTOP_RELAY_CAP_CAPABILITY, REMOTE_DESKTOP_SESSION_CAPABILITY,
    REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE,
    REMOTE_DESKTOP_TERMINAL_STOPPED_BY_CONTROLLER, REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
    REMOTE_DESKTOP_TRAFFIC_WORKER_MSG,
};
use bytes::Bytes;
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch, Mutex};
use tokio::task::JoinHandle;
use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::api::media_engine::{MediaEngine, MIME_TYPE_H264};
use webrtc::api::APIBuilder;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::data_channel::data_channel_state::RTCDataChannelState;
use webrtc::data_channel::RTCDataChannel;
use webrtc::ice::candidate::CandidateType as IceCandidateType;
use webrtc::ice_transport::ice_candidate::{RTCIceCandidate, RTCIceCandidateInit};
use webrtc::ice_transport::ice_connection_state::RTCIceConnectionState;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::interceptor::registry::Registry;
use webrtc::media::Sample;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtcp::payload_feedbacks::full_intra_request::FullIntraRequest;
use webrtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;
use webrtc::stats::StatsReportType;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_local::TrackLocal;

const RD_CHANNEL_CONTROL: &str = "imcodes-rd-control";
const RD_CHANNEL_KEYBOARD: &str = "imcodes-rd-keyboard";
const RD_CHANNEL_POINTER: &str = "imcodes-rd-pointer";
const KVM_DISPLAY_ID: &str = "kvm0";
const KVM_DISPLAY_LABEL: &str = "KVM Display";
const DEFAULT_KVM_FPS: u64 = KVM_LIMIT_MAX_FPS;
const MAX_VIDEO_BITRATE_BPS: u64 = 50_000_000;

/// Compute canonical Remote Desktop capabilities advertised for a headless KVM node
/// when no external desktop worker (`aidesk-worker`) is present.
pub fn kvm_remote_desktop_capabilities(kvm_caps: &[String]) -> Vec<String> {
    let has_aikvm = kvm_caps.iter().any(|c| c == KVM_CAPABILITY_AIKVM);
    let has_h264 = kvm_caps.iter().any(|c| c == KVM_CAPABILITY_VIDEO_H264);
    if !has_aikvm || !has_h264 {
        return Vec::new();
    }
    let has_hid = kvm_caps.iter().any(|c| c == KVM_CAPABILITY_HID);
    let mut caps = vec![
        REMOTE_DESKTOP_SESSION_CAPABILITY.to_string(),
        REMOTE_DESKTOP_PLATFORM_LINUX.to_string(),
        REMOTE_DESKTOP_CAPTURE_KVM.to_string(),
        REMOTE_DESKTOP_ENCODER_H264.to_string(),
        REMOTE_DESKTOP_ADAPTER_LOCAL_DISCLOSURE.to_string(),
        REMOTE_DESKTOP_RELAY_CAP_CAPABILITY.to_string(),
    ];
    if has_hid {
        caps.push(REMOTE_DESKTOP_ADAPTER_INPUT.to_string());
        #[cfg(unix)]
        caps.push(REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY.to_string());
    }
    caps
}

/// In-process `WorkerLauncher` that serves canonical `remote_desktop.*` WebRTC P2P
/// sessions backed by `KvmPlugin` (`KvmVideoController` H.264 + `KvmHidController`).
pub struct KvmWorkerLauncher {
    kvm: Arc<KvmPlugin>,
    unlock_secret_dir: Option<PathBuf>,
    unlock_refresh_tx: watch::Sender<u64>,
}

impl KvmWorkerLauncher {
    pub fn new(kvm: Arc<KvmPlugin>) -> Self {
        let (unlock_refresh_tx, _unlock_refresh_rx) = watch::channel(0u64);
        Self {
            kvm,
            unlock_secret_dir: None,
            unlock_refresh_tx,
        }
    }

    pub fn with_unlock_secret_dir(mut self, dir: PathBuf) -> Self {
        self.unlock_secret_dir = Some(dir);
        self
    }

    /// Wake active KVM WebRTC sessions so they re-emit `STATUS` with updated
    /// `unlockAvailable` state after the node unlock secret is set or cleared.
    pub fn notify_unlock_secret_changed(&self) {
        let next = self.unlock_refresh_tx.borrow().wrapping_add(1);
        let _ = self.unlock_refresh_tx.send(next);
    }
}

impl WorkerLauncher for KvmWorkerLauncher {
    fn start_worker(
        &self,
        connection_generation: u64,
        event_tx: mpsc::UnboundedSender<WorkerEvent>,
    ) -> BoxFuture<'_, Result<(WorkerSessionHandle, Option<String>), String>> {
        let kvm = Arc::clone(&self.kvm);
        let unlock_secret_dir = self.unlock_secret_dir.clone();
        let unlock_refresh_rx = self.unlock_refresh_tx.subscribe();
        Box::pin(async move {
            let (outbound_tx, outbound_rx) = mpsc::unbounded_channel::<Value>();
            let closed = Arc::new(StdMutex::new(false));
            let (closed_tx, closed_rx) = watch::channel(false);
            let (exit_tx, exit_rx) = watch::channel(false);
            let (terminate_tx, terminate_rx) = watch::channel(false);

            let terminate_closed = Arc::clone(&closed);
            let terminate_tx_cb = terminate_tx.clone();
            let terminate_action: crate::remote_desktop::ipc::WorkerTerminateFn =
                Arc::new(move |_force| {
                    *terminate_closed.lock().unwrap() = true;
                    let _ = terminate_tx_cb.send(true);
                });

            tokio::spawn(run_kvm_worker_actor(
                kvm,
                unlock_secret_dir,
                unlock_refresh_rx,
                outbound_rx,
                event_tx,
                Arc::clone(&closed),
                closed_tx,
                exit_tx,
                terminate_rx,
            ));

            let handle = WorkerSessionHandle::from_in_process(
                outbound_tx,
                connection_generation,
                closed,
                closed_rx,
                Some(exit_rx),
                Some(terminate_action),
            );
            Ok((handle, None))
        })
    }

    fn runtime_capabilities(&self) -> Vec<String> {
        let mut caps = kvm_remote_desktop_capabilities(&self.kvm.capabilities());
        if self.unlock_secret_dir.is_none() {
            caps.retain(|c| c != REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY);
        }
        caps
    }
}

struct UnlockInFlightGuard(Arc<AtomicBool>);

impl Drop for UnlockInFlightGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn is_unlock_secret_configured(dir: Option<&Path>) -> bool {
    #[cfg(unix)]
    {
        dir.is_some_and(|d| crate::remote_desktop::ipc::read_macos_unlock_secret(d, false).0)
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        false
    }
}

pub(crate) struct ActiveKvmSession {
    session_id: String,
    request_id: String,
    capability: String,
    mode: Arc<StdMutex<String>>,
    input_epoch: Arc<AtomicU64>,
    authority_generation: Arc<AtomicU64>,
    control_cancel_flag: Arc<StdMutex<Arc<AtomicBool>>>,
    layout_revision: Arc<AtomicU64>,
    last_topology_dims: Arc<StdMutex<Option<(u32, u32)>>>,
    data_seq: Arc<AtomicU64>,
    ice_servers: Arc<Mutex<Vec<RTCIceServer>>>,
    relay_bitrate_cap_bps: Arc<AtomicU64>,
    requested_fps: Arc<AtomicU64>,
    requested_max_bitrate_kbps: Arc<StdMutex<Option<u32>>>,
    requested_max_height: Arc<StdMutex<Option<u32>>>,
    peer_connected: Arc<AtomicBool>,
    data_channels_ready: Arc<AtomicBool>,
    media_started: Arc<AtomicBool>,
    first_frame_presented: Arc<AtomicBool>,
    auto_wake_attempted: Arc<AtomicBool>,
    route_kind: Arc<StdMutex<String>>,
    peer_conn: Arc<Mutex<Option<Arc<RTCPeerConnection>>>>,
    pending_remote_ice: Arc<Mutex<Vec<RTCIceCandidateInit>>>,
    control_dc: Arc<Mutex<Option<Arc<RTCDataChannel>>>>,
    open_channels: Arc<StdMutex<HashSet<String>>>,
    stop_tx: watch::Sender<bool>,
    video_viewer_started: Arc<AtomicBool>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
    held_keys: Arc<StdMutex<HashSet<String>>>,
    held_buttons: Arc<StdMutex<HashSet<String>>>,
    unlock_secret_dir: Option<PathBuf>,
    unlock_in_flight: Arc<AtomicBool>,
    auto_unlock_succeeded: Arc<AtomicBool>,
    #[cfg(test)]
    sent_control_msgs: Arc<StdMutex<Vec<Value>>>,
}

impl ActiveKvmSession {
    fn new(
        session_id: String,
        request_id: String,
        capability: String,
        mode: String,
        input_epoch: u64,
        ice_servers: Vec<RTCIceServer>,
        relay_bitrate_cap_bps: Option<u64>,
    ) -> Self {
        let (stop_tx, _stop_rx) = watch::channel(false);
        let initial_cancelled = mode != "control" || input_epoch == 0;
        Self {
            session_id,
            request_id,
            capability,
            mode: Arc::new(StdMutex::new(mode)),
            input_epoch: Arc::new(AtomicU64::new(input_epoch)),
            authority_generation: Arc::new(AtomicU64::new(0)),
            control_cancel_flag: Arc::new(StdMutex::new(Arc::new(AtomicBool::new(
                initial_cancelled,
            )))),
            layout_revision: Arc::new(AtomicU64::new(1)),
            last_topology_dims: Arc::new(StdMutex::new(None)),
            data_seq: Arc::new(AtomicU64::new(0)),
            ice_servers: Arc::new(Mutex::new(ice_servers)),
            relay_bitrate_cap_bps: Arc::new(AtomicU64::new(relay_bitrate_cap_bps.unwrap_or(0))),
            requested_fps: Arc::new(AtomicU64::new(DEFAULT_KVM_FPS)),
            requested_max_bitrate_kbps: Arc::new(StdMutex::new(None)),
            requested_max_height: Arc::new(StdMutex::new(None)),
            peer_connected: Arc::new(AtomicBool::new(false)),
            data_channels_ready: Arc::new(AtomicBool::new(false)),
            media_started: Arc::new(AtomicBool::new(false)),
            first_frame_presented: Arc::new(AtomicBool::new(false)),
            auto_wake_attempted: Arc::new(AtomicBool::new(false)),
            route_kind: Arc::new(StdMutex::new(String::new())),
            peer_conn: Arc::new(Mutex::new(None)),
            pending_remote_ice: Arc::new(Mutex::new(Vec::new())),
            control_dc: Arc::new(Mutex::new(None)),
            open_channels: Arc::new(StdMutex::new(HashSet::new())),
            stop_tx,
            video_viewer_started: Arc::new(AtomicBool::new(false)),
            tasks: Mutex::new(Vec::new()),
            held_keys: Arc::new(StdMutex::new(HashSet::new())),
            held_buttons: Arc::new(StdMutex::new(HashSet::new())),
            unlock_secret_dir: None,
            unlock_in_flight: Arc::new(AtomicBool::new(false)),
            auto_unlock_succeeded: Arc::new(AtomicBool::new(false)),
            #[cfg(test)]
            sent_control_msgs: Arc::new(StdMutex::new(Vec::new())),
        }
    }

    fn with_unlock_secret_dir(mut self, dir: Option<PathBuf>) -> Self {
        self.unlock_secret_dir = dir;
        self
    }

    fn viewer_id(&self) -> String {
        format!("webrtc_{}", self.session_id)
    }

    fn has_hid(kvm: &KvmPlugin) -> bool {
        kvm.capabilities()
            .iter()
            .any(|c| c == KVM_CAPABILITY_HID)
    }

    fn next_data_seq(&self) -> u64 {
        self.data_seq.fetch_add(1, Ordering::Relaxed)
    }

    /// Records `(w, h)` for a display topology emission.
    /// Returns `Some(rev)` when a topology message should be sent, or `None` when `(w, h)`
    /// matches the already-sent topology. On a genuine resolution change, increments
    /// `layout_revision` and resets `first_frame_presented` to `false`.
    fn prepare_display_topology(&self, w: u32, h: u32) -> Option<u64> {
        let mut last = self.last_topology_dims.lock().unwrap();
        match *last {
            Some(prev) if prev == (w, h) => None,
            Some(_) => {
                *last = Some((w, h));
                let rev = self.layout_revision.fetch_add(1, Ordering::AcqRel) + 1;
                self.first_frame_presented.store(false, Ordering::Release);
                Some(rev)
            }
            None => {
                *last = Some((w, h));
                Some(self.layout_revision.load(Ordering::Acquire))
            }
        }
    }

    fn current_mode(&self) -> String {
        self.mode.lock().unwrap().clone()
    }

    fn control_state_snapshot(&self) -> (String, u64, u64, Arc<AtomicBool>) {
        // Lock order: always acquire `mode` before `control_cancel_flag`.
        let mode = self.mode.lock().unwrap();
        let epoch = self.input_epoch.load(Ordering::Acquire);
        let gen = self.authority_generation.load(Ordering::Acquire);
        let cancel_flag = Arc::clone(&self.control_cancel_flag.lock().unwrap());
        (mode.clone(), epoch, gen, cancel_flag)
    }

    fn set_control_state(&self, next_mode: String, next_epoch: u64) {
        let mut mode = self.mode.lock().unwrap();
        let next_cancelled = next_mode != "control" || next_epoch == 0;
        *mode = next_mode;
        self.input_epoch.store(next_epoch, Ordering::Release);
        self.authority_generation.fetch_add(1, Ordering::AcqRel);
        let mut flag_slot = self.control_cancel_flag.lock().unwrap();
        flag_slot.store(true, Ordering::Release);
        *flag_slot = Arc::new(AtomicBool::new(next_cancelled));
    }

    fn has_unlock_authority(
        &self,
        expected_epoch: u64,
        expected_gen: u64,
        stop_rx: &watch::Receiver<bool>,
    ) -> bool {
        if *stop_rx.borrow() || expected_epoch == 0 {
            return false;
        }
        let mode = self.mode.lock().unwrap();
        let epoch = self.input_epoch.load(Ordering::Acquire);
        let gen = self.authority_generation.load(Ordering::Acquire);
        *mode == "control" && epoch == expected_epoch && gen == expected_gen
    }

    fn effective_bitrate_kbps(&self, is_relayed: bool) -> Option<u32> {
        let user_kbps = *self.requested_max_bitrate_kbps.lock().unwrap();
        let relay_bps = self.relay_bitrate_cap_bps.load(Ordering::Acquire);
        let relay_kbps = if is_relayed && relay_bps > 0 {
            Some(
                ((relay_bps / 1000) as u32)
                    .clamp(KVM_LIMIT_MIN_BITRATE_KBPS, KVM_LIMIT_MAX_BITRATE_KBPS),
            )
        } else {
            None
        };
        match (user_kbps, relay_kbps) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        }
    }

    fn status_payload(&self, kvm: &KvmPlugin, explicit_state: Option<&str>) -> Value {
        let mode = self.current_mode();
        let epoch = self.input_epoch.load(Ordering::Acquire);
        let peer_connected = self.peer_connected.load(Ordering::Acquire);
        let dc_ready = self.data_channels_ready.load(Ordering::Acquire);
        let media_started = self.media_started.load(Ordering::Acquire);
        let first_frame = self.first_frame_presented.load(Ordering::Acquire);
        let has_hid = Self::has_hid(kvm);
        let route = self.route_kind.lock().unwrap().clone();
        let state = explicit_state.unwrap_or_else(|| {
            if peer_connected {
                if route == "relay" {
                    "relayed"
                } else {
                    "direct"
                }
            } else {
                "connecting"
            }
        });
        let can_control = mode == "control" && epoch > 0;
        let input_enabled = can_control && peer_connected && dc_ready && has_hid && first_frame;
        let mut obj = serde_json::Map::new();
        obj.insert("type".to_string(), json!(REMOTE_DESKTOP_MSG_STATUS));
        obj.insert("requestId".to_string(), json!(self.request_id));
        obj.insert("sessionId".to_string(), json!(self.session_id));
        obj.insert("capability".to_string(), json!(self.capability));
        obj.insert("mode".to_string(), json!(mode));
        obj.insert("inputEpoch".to_string(), json!(epoch));
        obj.insert("state".to_string(), json!(state));
        obj.insert("inputEnabled".to_string(), json!(input_enabled));
        obj.insert(
            "selectedDisplayId".to_string(),
            json!(KVM_DISPLAY_ID),
        );
        obj.insert(
            "layoutRevision".to_string(),
            json!(self.layout_revision.load(Ordering::Acquire)),
        );
        obj.insert("viewerCount".to_string(), json!(1));
        obj.insert(
            "controllerCount".to_string(),
            json!(if can_control { 1 } else { 0 }),
        );
        obj.insert("peerConnected".to_string(), json!(peer_connected));
        obj.insert("dataChannelsReady".to_string(), json!(dc_ready));
        obj.insert("mediaStarted".to_string(), json!(media_started));
        obj.insert("firstFramePresented".to_string(), json!(first_frame));
        obj.insert("qualityPreference".to_string(), json!(true));
        obj.insert("qualityUltra".to_string(), json!(true));
        obj.insert("qualityFpsUncapped".to_string(), json!(true));
        if !route.is_empty() {
            obj.insert("route".to_string(), json!(route));
        }
        if let Some(target_os) = kvm.ui_bridge_client().cached_target_os() {
            obj.insert("kvmTargetOs".to_string(), json!(target_os));
        }
        if has_hid && self.unlock_secret_dir.is_some() {
            obj.insert(
                "unlockAvailable".to_string(),
                json!(is_unlock_secret_configured(self.unlock_secret_dir.as_deref())),
            );
        }
        if self.auto_unlock_succeeded.load(Ordering::Acquire) {
            obj.insert("autoUnlockSucceeded".to_string(), json!(true));
        }
        if !input_enabled {
            let blocked = if !can_control {
                "no_control"
            } else if !has_hid {
                "input_unavailable"
            } else if !peer_connected || !dc_ready {
                "channels"
            } else {
                "awaiting_frame"
            };
            obj.insert("inputBlocked".to_string(), json!(blocked));
        }
        Value::Object(obj)
    }

    #[cfg(test)]
    pub(crate) fn new_for_control_test(session_id: &str, mode: &str, input_epoch: u64) -> Arc<Self> {
        Arc::new(Self::new(
            session_id.to_string(),
            "req_test".to_string(),
            "cap_test".to_string(),
            mode.to_string(),
            input_epoch,
            Vec::new(),
            None,
        ))
    }

    #[cfg(test)]
    pub(crate) fn test_control_state_snapshot(&self) -> (String, u64, u64, Arc<AtomicBool>) {
        self.control_state_snapshot()
    }

    #[cfg(test)]
    pub(crate) fn test_set_control_state(&self, next_mode: &str, next_epoch: u64) {
        self.set_control_state(next_mode.to_string(), next_epoch);
    }

    #[cfg(test)]
    pub(crate) fn test_sent_control_msgs(&self) -> Vec<Value> {
        self.sent_control_msgs.lock().unwrap().clone()
    }

    #[cfg(test)]
    pub(crate) async fn test_shutdown(&self, kvm: &KvmPlugin) {
        self.shutdown(kvm).await;
    }

    async fn push_task(&self, handle: JoinHandle<()>) {
        self.tasks.lock().await.push(handle);
    }

    async fn send_control_msg(&self, msg: &Value) {
        #[cfg(test)]
        self.sent_control_msgs.lock().unwrap().push(msg.clone());
        let dc_opt = self.control_dc.lock().await.clone();
        if let Some(dc) = dc_opt {
            if let Ok(text) = serde_json::to_string(msg) {
                let _ = dc.send_text(text).await;
            }
        }
    }

    async fn shutdown(&self, kvm: &KvmPlugin) {
        {
            let _mode = self.mode.lock().unwrap();
            self.control_cancel_flag
                .lock()
                .unwrap()
                .store(true, Ordering::Release);
        }
        let _ = self.stop_tx.send_replace(true);
        let tasks = {
            let mut g = self.tasks.lock().await;
            std::mem::take(&mut *g)
        };
        for task in tasks {
            task.abort();
        }
        if let Some(pc) = self.peer_conn.lock().await.take() {
            let _ = pc.close().await;
        }
        let had_held = !self.held_keys.lock().unwrap().is_empty()
            || !self.held_buttons.lock().unwrap().is_empty();
        self.held_keys.lock().unwrap().clear();
        self.held_buttons.lock().unwrap().clear();
        if had_held {
            let _ = kvm.hid_controller().release_all().await;
        }
        if self.video_viewer_started.swap(false, Ordering::AcqRel) {
            let caps = kvm.capabilities();
            let stop_payload = json!({ "viewerId": self.viewer_id() });
            let _ = kvm
                .video_controller()
                .stop_viewer(&stop_payload, caps)
                .await;
        }
    }
}

async fn run_kvm_worker_actor(
    kvm: Arc<KvmPlugin>,
    unlock_secret_dir: Option<PathBuf>,
    mut unlock_refresh_rx: watch::Receiver<u64>,
    mut outbound_rx: mpsc::UnboundedReceiver<Value>,
    event_tx: mpsc::UnboundedSender<WorkerEvent>,
    closed: Arc<StdMutex<bool>>,
    closed_tx: watch::Sender<bool>,
    exit_tx: watch::Sender<bool>,
    mut terminate_rx: watch::Receiver<bool>,
) {
    let sessions: Arc<Mutex<HashMap<String, Arc<ActiveKvmSession>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let mut unlock_refresh_open = true;

    loop {
        tokio::select! {
            _ = terminate_rx.changed() => {
                if *terminate_rx.borrow() {
                    break;
                }
            }
            res = unlock_refresh_rx.changed(), if unlock_refresh_open => {
                match res {
                    Ok(()) => {
                        let active: Vec<Arc<ActiveKvmSession>> = {
                            sessions.lock().await.values().cloned().collect()
                        };
                        for sess in active {
                            emit_worker_msg(&event_tx, &sess.status_payload(&kvm, None));
                        }
                    }
                    Err(_) => {
                        unlock_refresh_open = false;
                    }
                }
            }
            cmd_opt = outbound_rx.recv() => {
                let Some(cmd) = cmd_opt else {
                    break;
                };
                handle_worker_command(
                    &kvm,
                    unlock_secret_dir.as_deref(),
                    &sessions,
                    &event_tx,
                    cmd,
                )
                .await;
            }
        }
    }

    let remaining = {
        let mut guard = sessions.lock().await;
        guard.drain().map(|(_, s)| s).collect::<Vec<_>>()
    };
    for sess in remaining {
        sess.shutdown(&kvm).await;
    }
    *closed.lock().unwrap() = true;
    let _ = closed_tx.send(true);
    let _ = exit_tx.send(true);
}

fn emit_worker_msg(event_tx: &mpsc::UnboundedSender<WorkerEvent>, msg: &Value) {
    if let Ok(line) = serde_json::to_string(msg) {
        let _ = event_tx.send(WorkerEvent::Line(line));
    }
}

fn parse_ice_servers(val: Option<&Value>) -> Vec<RTCIceServer> {
    let Some(arr) = val.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut servers = Vec::new();
    for entry in arr {
        if let Some(single_url) = entry.as_str() {
            servers.push(RTCIceServer {
                urls: vec![single_url.to_string()],
                ..Default::default()
            });
            continue;
        }
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let urls = match obj.get("urls") {
            Some(Value::String(s)) => vec![s.clone()],
            Some(Value::Array(items)) => items
                .iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect(),
            _ => Vec::new(),
        };
        if urls.is_empty() {
            continue;
        }
        let username = obj
            .get("username")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let credential = obj
            .get("credential")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        servers.push(RTCIceServer {
            urls,
            username,
            credential,
        });
    }
    servers
}

async fn handle_worker_command(
    kvm: &Arc<KvmPlugin>,
    unlock_secret_dir: Option<&Path>,
    sessions: &Arc<Mutex<HashMap<String, Arc<ActiveKvmSession>>>>,
    event_tx: &mpsc::UnboundedSender<WorkerEvent>,
    cmd: Value,
) {
    let msg_type = cmd.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if msg_type == REMOTE_DESKTOP_LOCAL_ACCESS_STATE_MSG {
        if cmd.get("paused").and_then(|v| v.as_bool()) == Some(true) {
            let active = {
                let mut guard = sessions.lock().await;
                guard.drain().map(|(_, s)| s).collect::<Vec<_>>()
            };
            for sess in active {
                sess.shutdown(kvm).await;
                emit_worker_msg(
                    event_tx,
                    &json!({
                        "type": REMOTE_DESKTOP_MSG_TERMINAL,
                        "requestId": sess.request_id,
                        "sessionId": sess.session_id,
                        "capability": sess.capability,
                        "reason": REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE,
                    }),
                );
            }
        }
        return;
    }

    let Some(sid) = cmd.get("sessionId").and_then(|v| v.as_str()).map(str::to_string) else {
        return;
    };
    let req_id = cmd
        .get("requestId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let cap = cmd
        .get("capability")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    match msg_type {
        REMOTE_DESKTOP_MSG_PREPARE => {
            if kvm_remote_desktop_capabilities(&kvm.capabilities()).is_empty() {
                emit_worker_msg(
                    event_tx,
                    &json!({
                        "type": REMOTE_DESKTOP_MSG_TERMINAL,
                        "requestId": req_id,
                        "sessionId": sid,
                        "capability": cap,
                        "reason": REMOTE_DESKTOP_TERMINAL_CAPABILITY_UNAVAILABLE,
                    }),
                );
                return;
            }
            let prev = sessions.lock().await.remove(&sid);
            if let Some(old) = prev {
                old.shutdown(kvm).await;
            }
            let mode = cmd
                .get("mode")
                .and_then(|v| v.as_str())
                .unwrap_or("view")
                .to_string();
            let input_epoch = cmd
                .get("inputEpoch")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let ice_servers = parse_ice_servers(cmd.get("iceServers"));
            let relay_cap = cmd.get("relayBitrateCapBps").and_then(|v| v.as_u64());
            let sess = Arc::new(
                ActiveKvmSession::new(
                    sid.clone(),
                    req_id.clone(),
                    cap.clone(),
                    mode.clone(),
                    input_epoch,
                    ice_servers,
                    relay_cap,
                )
                .with_unlock_secret_dir(unlock_secret_dir.map(Path::to_path_buf)),
            );
            sessions.lock().await.insert(sid.clone(), Arc::clone(&sess));
            emit_worker_msg(
                event_tx,
                &json!({
                    "type": REMOTE_DESKTOP_MSG_MODE_STATE,
                    "requestId": req_id,
                    "sessionId": sid,
                    "capability": cap,
                    "mode": mode,
                    "inputEpoch": input_epoch,
                    "reason": "initial",
                }),
            );
            emit_worker_msg(event_tx, &sess.status_payload(kvm, Some("preparing")));
            if kvm.ui_bridge_client().cached_target_os().is_none() {
                let probe_kvm = Arc::clone(kvm);
                let probe_sessions = Arc::clone(sessions);
                let probe_sess = Arc::clone(&sess);
                let probe_sid = sid.clone();
                let probe_ev_tx = event_tx.clone();
                tokio::spawn(async move {
                    if probe_kvm
                        .ui_bridge_client()
                        .probe_target_os(Duration::from_millis(250))
                        .await
                        .is_some()
                    {
                        let still_active = probe_sessions
                            .lock()
                            .await
                            .get(&probe_sid)
                            .is_some_and(|s| Arc::ptr_eq(s, &probe_sess));
                        if still_active {
                            emit_worker_msg(
                                &probe_ev_tx,
                                &probe_sess.status_payload(&probe_kvm, None),
                            );
                        }
                    }
                });
            }
        }
        REMOTE_DESKTOP_MSG_OFFER => {
            let Some(sess) = sessions.lock().await.get(&sid).cloned() else {
                return;
            };
            let Some(sdp) = cmd.get("sdp").and_then(|v| v.as_str()).map(str::to_string) else {
                return;
            };
            if let Err(err) = handle_offer(kvm, sessions, &sess, event_tx, &req_id, sdp).await {
                let mut g = sessions.lock().await;
                let removed = g.remove(&sid);
                drop(g);
                if let Some(s) = removed {
                    s.shutdown(kvm).await;
                }
                emit_worker_msg(
                    event_tx,
                    &json!({
                        "type": REMOTE_DESKTOP_MSG_TERMINAL,
                        "requestId": req_id,
                        "sessionId": sid,
                        "capability": cap,
                        "reason": REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                        "detail": err,
                    }),
                );
            }
        }
        REMOTE_DESKTOP_MSG_ICE => {
            let Some(sess) = sessions.lock().await.get(&sid).cloned() else {
                return;
            };
            let Some(cand_str) = cmd.get("candidate").and_then(|v| v.as_str()) else {
                return;
            };
            let mid = cmd
                .get("mid")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .filter(|s| !s.is_empty());
            let mline_idx = mid.as_deref().and_then(|m| m.parse::<u16>().ok());
            let init = RTCIceCandidateInit {
                candidate: cand_str.to_string(),
                sdp_mid: mid,
                sdp_mline_index: mline_idx.or(Some(0)),
                username_fragment: None,
            };
            if let Some(pc) = sess.peer_conn.lock().await.clone() {
                if pc.remote_description().await.is_some() {
                    let _ = pc.add_ice_candidate(init).await;
                    return;
                }
            }
            sess.pending_remote_ice.lock().await.push(init);
        }
        REMOTE_DESKTOP_MSG_RENEGOTIATE => {
            let Some(sess) = sessions.lock().await.get(&sid).cloned() else {
                return;
            };
            if cmd.get("iceServers").is_some() {
                let ice_servers = parse_ice_servers(cmd.get("iceServers"));
                *sess.ice_servers.lock().await = ice_servers.clone();
                if let Some(pc) = sess.peer_conn.lock().await.clone() {
                    let _ = pc
                        .set_configuration(RTCConfiguration {
                            ice_servers,
                            ..Default::default()
                        })
                        .await;
                }
            }
            if let Some(cap_bps) = cmd.get("relayBitrateCapBps").and_then(|v| v.as_u64()) {
                sess.relay_bitrate_cap_bps.store(cap_bps, Ordering::Release);
                apply_video_constraints(kvm, &sess).await;
            }
        }
        REMOTE_DESKTOP_MSG_MODE_SET => {
            let Some(sess) = sessions.lock().await.get(&sid).cloned() else {
                return;
            };
            let mode = cmd
                .get("mode")
                .and_then(|v| v.as_str())
                .unwrap_or("view")
                .to_string();
            let input_epoch = cmd
                .get("inputEpoch")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let reason = cmd
                .get("reason")
                .and_then(|v| v.as_str())
                .unwrap_or("user_selected");
            sess.set_control_state(mode.clone(), input_epoch);
            if mode != "control" || input_epoch == 0 {
                sess.held_keys.lock().unwrap().clear();
                sess.held_buttons.lock().unwrap().clear();
                let _ = kvm.hid_controller().release_all().await;
            }
            emit_worker_msg(
                event_tx,
                &json!({
                    "type": REMOTE_DESKTOP_MSG_MODE_STATE,
                    "requestId": req_id,
                    "sessionId": sid,
                    "capability": cap,
                    "mode": mode,
                    "inputEpoch": input_epoch,
                    "reason": reason,
                }),
            );
            emit_worker_msg(event_tx, &sess.status_payload(kvm, None));
        }
        REMOTE_DESKTOP_MSG_LEASE => {
            // Core tracks lease deadline; no extra work required here.
        }
        REMOTE_DESKTOP_MSG_STOP | REMOTE_DESKTOP_MSG_CANCEL => {
            let removed = sessions.lock().await.remove(&sid);
            if let Some(sess) = removed {
                sess.shutdown(kvm).await;
            }
            emit_worker_msg(
                event_tx,
                &json!({
                    "type": REMOTE_DESKTOP_MSG_TERMINAL,
                    "requestId": req_id,
                    "sessionId": sid,
                    "capability": cap,
                    "reason": REMOTE_DESKTOP_TERMINAL_STOPPED_BY_CONTROLLER,
                }),
            );
        }
        _ => {}
    }
}

async fn apply_video_constraints(kvm: &KvmPlugin, sess: &ActiveKvmSession) {
    if !sess.video_viewer_started.load(Ordering::Acquire) {
        return;
    }
    let is_relayed = sess.route_kind.lock().unwrap().as_str() == "relay";
    let bitrate_kbps = sess.effective_bitrate_kbps(is_relayed);
    let fps = Some(sess.requested_fps.load(Ordering::Acquire));
    let max_height = *sess.requested_max_height.lock().unwrap();
    let (dummy_tx, _dummy_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    let _ = kvm
        .video_controller()
        .update_viewer_constraints(
            &sess.viewer_id(),
            bitrate_kbps,
            fps,
            max_height,
            kvm.capabilities(),
            dummy_tx,
            auth_rx,
        )
        .await;
}

async fn handle_offer(
    kvm: &Arc<KvmPlugin>,
    sessions: &Arc<Mutex<HashMap<String, Arc<ActiveKvmSession>>>>,
    sess: &Arc<ActiveKvmSession>,
    event_tx: &mpsc::UnboundedSender<WorkerEvent>,
    req_id: &str,
    sdp: String,
) -> Result<(), String> {
    if let Some(existing_pc) = sess.peer_conn.lock().await.as_ref() {
        let offer = RTCSessionDescription::offer(sdp)
            .map_err(|e| format!("invalid_offer_sdp:{e}"))?;
        existing_pc
            .set_remote_description(offer)
            .await
            .map_err(|e| format!("set_remote_description:{e}"))?;
        let pending = {
            let mut g = sess.pending_remote_ice.lock().await;
            std::mem::take(&mut *g)
        };
        for cand in pending {
            let _ = existing_pc.add_ice_candidate(cand).await;
        }
        let answer = existing_pc
            .create_answer(None)
            .await
            .map_err(|e| format!("create_answer:{e}"))?;
        let answer_sdp = answer.sdp.clone();
        existing_pc
            .set_local_description(answer)
            .await
            .map_err(|e| format!("set_local_description:{e}"))?;
        emit_worker_msg(
            event_tx,
            &json!({
                "type": REMOTE_DESKTOP_MSG_ANSWER,
                "requestId": req_id,
                "sessionId": sess.session_id,
                "capability": sess.capability,
                "sdp": answer_sdp,
            }),
        );
        kvm.video_controller().request_force_idr().await;
        if existing_pc.connection_state() == RTCPeerConnectionState::Connected {
            sess.peer_connected.store(true, Ordering::Release);
            refresh_peer_route_state(kvm, sess, existing_pc).await;
            emit_worker_msg(event_tx, &sess.status_payload(kvm, None));
        }
        return Ok(());
    }

    let mut media_engine = MediaEngine::default();
    media_engine
        .register_default_codecs()
        .map_err(|e| format!("register_default_codecs:{e}"))?;
    let registry = register_default_interceptors(Registry::new(), &mut media_engine)
        .map_err(|e| format!("register_interceptors:{e}"))?;
    let api = APIBuilder::new()
        .with_media_engine(media_engine)
        .with_interceptor_registry(registry)
        .build();

    let ice_servers = sess.ice_servers.lock().await.clone();
    let pc = Arc::new(
        api.new_peer_connection(RTCConfiguration {
            ice_servers,
            ..Default::default()
        })
        .await
        .map_err(|e| format!("new_peer_connection:{e}"))?,
    );

    let video_track = Arc::new(TrackLocalStaticSample::new(
        RTCRtpCodecCapability {
            mime_type: MIME_TYPE_H264.to_owned(),
            ..Default::default()
        },
        "video".to_string(),
        format!("imcodes-kvm-{}", sess.session_id),
    ));
    let rtp_sender = pc
        .add_track(Arc::clone(&video_track) as Arc<dyn TrackLocal + Send + Sync>)
        .await
        .map_err(|e| format!("add_track:{e}"))?;

    *sess.peer_conn.lock().await = Some(Arc::clone(&pc));

    let (ready_tx, ready_rx) = watch::channel(false);

    // Trickle ICE callback
    let ice_ev_tx = event_tx.clone();
    let ice_req_id = req_id.to_string();
    let ice_sid = sess.session_id.clone();
    let ice_cap = sess.capability.clone();
    pc.on_ice_candidate(Box::new(move |cand: Option<RTCIceCandidate>| {
        let ev_tx = ice_ev_tx.clone();
        let req_id = ice_req_id.clone();
        let sid = ice_sid.clone();
        let cap = ice_cap.clone();
        Box::pin(async move {
            if let Some(c) = cand {
                if let Ok(init) = c.to_json() {
                    let mid = init
                        .sdp_mid
                        .filter(|s| !s.is_empty())
                        .or_else(|| init.sdp_mline_index.map(|i| i.to_string()))
                        .unwrap_or_else(|| "0".to_string());
                    emit_worker_msg(
                        &ev_tx,
                        &json!({
                            "type": REMOTE_DESKTOP_MSG_ICE,
                            "requestId": req_id,
                            "sessionId": sid,
                            "capability": cap,
                            "candidate": init.candidate,
                            "mid": mid,
                        }),
                    );
                }
            }
        })
    }));

    // Peer connection state monitor
    let state_sess = Arc::clone(sess);
    let state_kvm = Arc::clone(kvm);
    let state_sessions = Arc::clone(sessions);
    let state_ev_tx = event_tx.clone();
    let state_pc_weak = Arc::downgrade(&pc);
    let state_ready_tx = ready_tx.clone();
    pc.on_peer_connection_state_change(Box::new(move |pc_state: RTCPeerConnectionState| {
        let sess = Arc::clone(&state_sess);
        let kvm = Arc::clone(&state_kvm);
        let sessions = Arc::clone(&state_sessions);
        let ev_tx = state_ev_tx.clone();
        let pc_weak = state_pc_weak.clone();
        let ready_tx = state_ready_tx.clone();
        Box::pin(async move {
            match pc_state {
                RTCPeerConnectionState::Connected => {
                    eprintln!(
                        "imcodes-edge: kvm webrtc peer state=connected session={}",
                        sess.session_id
                    );
                    mark_peer_connected(&kvm, &sess, &ev_tx, &pc_weak, &ready_tx).await;
                }
                RTCPeerConnectionState::Disconnected => {
                    sess.peer_connected.store(false, Ordering::Release);
                    eprintln!(
                        "imcodes-edge: kvm webrtc peer state=disconnected session={}",
                        sess.session_id
                    );
                }
                RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed => {
                    eprintln!(
                        "imcodes-edge: kvm webrtc peer state={pc_state} session={}",
                        sess.session_id
                    );
                    sess.peer_connected.store(false, Ordering::Release);
                    let removed = {
                        let mut guard = sessions.lock().await;
                        if guard
                            .get(&sess.session_id)
                            .is_some_and(|cur| Arc::ptr_eq(cur, &sess))
                        {
                            guard.remove(&sess.session_id)
                        } else {
                            None
                        }
                    };
                    if let Some(active) = removed {
                        active.shutdown(&kvm).await;
                        emit_worker_msg(
                            &ev_tx,
                            &json!({
                                "type": REMOTE_DESKTOP_MSG_TERMINAL,
                                "requestId": active.request_id,
                                "sessionId": active.session_id,
                                "capability": active.capability,
                                "reason": REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                                "detail": format!("peer_state={pc_state}"),
                            }),
                        );
                    }
                }
                _ => {}
            }
        })
    }));
    if pc.connection_state() == RTCPeerConnectionState::Connected
        && !sess.peer_connected.load(Ordering::Acquire)
    {
        let pc_weak = Arc::downgrade(&pc);
        mark_peer_connected(kvm, sess, event_tx, &pc_weak, &ready_tx).await;
    }

    // DataChannel handler (browser creates imcodes-rd-control, imcodes-rd-keyboard, imcodes-rd-pointer)
    let dc_sess = Arc::clone(sess);
    let dc_kvm = Arc::clone(kvm);
    let dc_ev_tx = event_tx.clone();
    let dc_ready_tx = ready_tx.clone();
    pc.on_data_channel(Box::new(move |dc: Arc<RTCDataChannel>| {
        let sess = Arc::clone(&dc_sess);
        let kvm = Arc::clone(&dc_kvm);
        let ev_tx = dc_ev_tx.clone();
        let ready_tx = dc_ready_tx.clone();
        Box::pin(async move {
            let label = dc.label().to_string();
            if label == RD_CHANNEL_CONTROL {
                *sess.control_dc.lock().await = Some(Arc::clone(&dc));
            }
            let msg_sess = Arc::clone(&sess);
            let msg_kvm = Arc::clone(&kvm);
            let msg_ev_tx = ev_tx.clone();
            let msg_dc = Arc::clone(&dc);
            let msg_label = label.clone();
            let msg_ready_tx = ready_tx.clone();
            dc.on_message(Box::new(move |msg: DataChannelMessage| {
                let sess = Arc::clone(&msg_sess);
                let kvm = Arc::clone(&msg_kvm);
                let ev_tx = msg_ev_tx.clone();
                let dc = Arc::clone(&msg_dc);
                let ch_label = msg_label.clone();
                let ready_tx = msg_ready_tx.clone();
                Box::pin(async move {
                    if !sess.open_channels.lock().unwrap().contains(&ch_label) {
                        mark_data_channel_open(
                            &kvm,
                            &sess,
                            &ev_tx,
                            Some(&dc),
                            &ch_label,
                            &ready_tx,
                        )
                        .await;
                    }
                    handle_data_channel_message(&kvm, &sess, &ev_tx, &ch_label, &msg).await;
                })
            }));

            let open_sess = Arc::clone(&sess);
            let open_kvm = Arc::clone(&kvm);
            let open_ev_tx = ev_tx.clone();
            let open_dc = Arc::clone(&dc);
            let open_label = label.clone();
            let open_ready_tx = ready_tx.clone();
            dc.on_open(Box::new(move || {
                let sess = Arc::clone(&open_sess);
                let kvm = Arc::clone(&open_kvm);
                let ev_tx = open_ev_tx.clone();
                let dc = Arc::clone(&open_dc);
                let ch_label = open_label.clone();
                let ready_tx = open_ready_tx.clone();
                Box::pin(async move {
                    mark_data_channel_open(&kvm, &sess, &ev_tx, Some(&dc), &ch_label, &ready_tx)
                        .await;
                })
            }));

            if dc.ready_state() == RTCDataChannelState::Open {
                mark_data_channel_open(&kvm, &sess, &ev_tx, Some(&dc), &label, &ready_tx).await;
            }
        })
    }));

    // Set remote offer & emit SDP answer
    let offer = RTCSessionDescription::offer(sdp)
        .map_err(|e| format!("invalid_offer_sdp:{e}"))?;
    pc.set_remote_description(offer)
        .await
        .map_err(|e| format!("set_remote_description:{e}"))?;
    let pending = {
        let mut g = sess.pending_remote_ice.lock().await;
        std::mem::take(&mut *g)
    };
    for cand in pending {
        let _ = pc.add_ice_candidate(cand).await;
    }
    let answer = pc
        .create_answer(None)
        .await
        .map_err(|e| format!("create_answer:{e}"))?;
    let answer_sdp = answer.sdp.clone();
    pc.set_local_description(answer)
        .await
        .map_err(|e| format!("set_local_description:{e}"))?;

    emit_worker_msg(
        event_tx,
        &json!({
            "type": REMOTE_DESKTOP_MSG_ANSWER,
            "requestId": req_id,
            "sessionId": sess.session_id,
            "capability": sess.capability,
            "sdp": answer_sdp,
        }),
    );

    // Subscribe and start KvmVideoController H.264 stream
    let sample_tx_and_rx = {
        let vc = kvm.video_controller();
        let rx = vc.subscribe_h264_samples();
        let caps = kvm.capabilities();
        let (dummy_tx, _dummy_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        let mut start_payload = json!({
            "viewerId": sess.viewer_id(),
            "fps": sess.requested_fps.load(Ordering::Acquire),
            "codec": "h264",
            "webrtcOnly": true,
        });
        if let Some(br) = sess.effective_bitrate_kbps(false) {
            start_payload
                .as_object_mut()
                .unwrap()
                .insert("maxBitrateKbps".to_string(), json!(br));
        }
        vc.start_viewer(&start_payload, caps, dummy_tx, auth_rx)
            .await
            .map_err(|e| format!("kvm_video_start_failed:{}:{}", e.code, e.message))?;
        sess.video_viewer_started.store(true, Ordering::Release);
        rx
    };

    // Spawn RTCP PLI/FIR listener task
    let rtcp_kvm = Arc::clone(kvm);
    let mut rtcp_stop = sess.stop_tx.subscribe();
    let rtcp_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = rtcp_stop.changed() => {
                    if *rtcp_stop.borrow() {
                        break;
                    }
                }
                res = rtp_sender.read_rtcp() => {
                    let Ok((pkts, _attrs)) = res else {
                        break;
                    };
                    let needs_idr = pkts.iter().any(|p| {
                        p.as_any().downcast_ref::<PictureLossIndication>().is_some()
                            || p.as_any().downcast_ref::<FullIntraRequest>().is_some()
                    });
                    if needs_idr {
                        rtcp_kvm.video_controller().request_force_idr().await;
                    }
                }
            }
        }
    });
    sess.push_task(rtcp_task).await;

    // Spawn H.264 RTP + DC telemetry pump task
    let video_kvm = Arc::clone(kvm);
    let video_sess = Arc::clone(sess);
    let video_ev_tx = event_tx.clone();
    let video_stop = sess.stop_tx.subscribe();
    let video_task = tokio::spawn(run_video_rtp_pump(
        video_kvm,
        video_sess,
        video_ev_tx,
        video_track,
        sample_tx_and_rx,
        ready_rx,
        video_stop,
    ));
    sess.push_task(video_task).await;

    // Spawn WebRTC stats & traffic reporting task
    let stats_kvm = Arc::clone(kvm);
    let stats_sess = Arc::clone(sess);
    let stats_ev_tx = event_tx.clone();
    let stats_pc = Arc::clone(&pc);
    let stats_stop = sess.stop_tx.subscribe();
    let stats_task = tokio::spawn(run_peer_stats_pump(
        stats_kvm,
        stats_sess,
        stats_ev_tx,
        stats_pc,
        stats_stop,
    ));
    sess.push_task(stats_task).await;

    Ok(())
}

async fn run_video_rtp_pump(
    kvm: Arc<KvmPlugin>,
    sess: Arc<ActiveKvmSession>,
    event_tx: mpsc::UnboundedSender<WorkerEvent>,
    video_track: Arc<TrackLocalStaticSample>,
    mut sample_rx: mpsc::UnboundedReceiver<KvmH264Sample>,
    mut ready_rx: watch::Receiver<bool>,
    mut stop_rx: watch::Receiver<bool>,
) {
    // Wait until PeerConnection is Connected (or control DC opens) so DTLS/SRTP packetizer
    // is bound before pushing initial keyframe samples.
    while !*ready_rx.borrow() {
        tokio::select! {
            _ = stop_rx.changed() => {
                if *stop_rx.borrow() {
                    return;
                }
            }
            res = ready_rx.changed() => {
                if res.is_err() {
                    return;
                }
            }
        }
    }

    // Drain stale pre-connect samples, then replay any cached IDR GOP + force fresh IDR
    while sample_rx.try_recv().is_ok() {}
    let (replay_tx, mut replay_rx) = mpsc::unbounded_channel();
    kvm.video_controller().replay_cached_h264_gop_to(&replay_tx).await;
    drop(replay_tx);
    kvm.video_controller().request_force_idr().await;

    let mut seen_idr = false;
    let mut last_dims: Option<(u32, u32)> = None;
    let mut last_encoder_key: Option<(String, bool, u32)> = None;
    let mut last_sample_at: Option<Instant> = None;
    let mut last_is_hw = false;
    let mut last_dropped_frames: u64 = 0;
    let mut window_frames: u64 = 0;
    let mut window_bytes: u64 = 0;
    let mut window_started: Option<Instant> = None;
    let mut pending_samples: VecDeque<KvmH264Sample> = VecDeque::new();
    let mut quality_ticker = tokio::time::interval(Duration::from_secs(1));
    quality_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        if *stop_rx.borrow() {
            break;
        }
        let sample = if let Ok(s) = replay_rx.try_recv() {
            s
        } else {
            absorb_sample_backlog(&mut sample_rx, &mut pending_samples);
            if let Some(s) = pending_samples.pop_front() {
                s
            } else {
                tokio::select! {
                    _ = stop_rx.changed() => break,
                    _ = quality_ticker.tick(), if seen_idr => {
                        if let Some(started) = window_started {
                            let elapsed = started.elapsed();
                            let (measured_fps, measured_kbps) =
                                compute_measured_window_metrics(window_frames, window_bytes, elapsed);
                            window_frames = 0;
                            window_bytes = 0;
                            window_started = Some(Instant::now());
                            let (qw, qh) = last_dims.unwrap_or((1920, 1080));
                            let quality_msg = build_quality_msg(
                                &sess.session_id,
                                sess.next_data_seq(),
                                qw,
                                qh,
                                measured_fps,
                                measured_kbps,
                                last_is_hw,
                                last_dropped_frames,
                            );
                            sess.send_control_msg(&quality_msg).await;
                        }
                        continue;
                    }
                    maybe_sample = sample_rx.recv() => {
                        let Some(s) = maybe_sample else {
                            break;
                        };
                        pending_samples.push_back(s);
                        absorb_sample_backlog(&mut sample_rx, &mut pending_samples);
                        pending_samples.pop_front().expect("pending_samples non-empty")
                    }
                }
            }
        };

        if !seen_idr {
            if !sample.keyframe {
                continue;
            }
            seen_idr = true;
        }

        if let (Some(w), Some(h)) = (sample.width, sample.height) {
            if w > 0 && h > 0 {
                last_dims = Some((w, h));
                let has_control_dc = sess.control_dc.lock().await.is_some();
                if has_control_dc {
                    if let Some(rev) = sess.prepare_display_topology(w, h) {
                        let topo = build_display_topology_msg(
                            &sess.session_id,
                            sess.next_data_seq(),
                            rev,
                            w,
                            h,
                        );
                        sess.send_control_msg(&topo).await;
                        if rev > 1 {
                            emit_worker_msg(&event_tx, &sess.status_payload(&kvm, None));
                        }
                    }
                }
            }
        }

        let is_hw = sample.backend.is_hardware();
        let enc_name = sample.backend.as_str().to_string();
        let enc_key = (enc_name.clone(), is_hw, sample.decode_threads);
        if last_encoder_key.as_ref() != Some(&enc_key) {
            last_encoder_key = Some(enc_key);
            let enc_msg = build_encoder_info_msg(
                &sess.session_id,
                sess.next_data_seq(),
                &enc_name,
                is_hw,
                sample.decode_threads,
            );
            sess.send_control_msg(&enc_msg).await;
        }

        let now = Instant::now();
        let default_duration = Duration::from_millis((1000 / sample.fps.max(1)).clamp(4, 1000));
        let frame_duration = last_sample_at
            .map(|prev| {
                now.saturating_duration_since(prev)
                    .clamp(Duration::from_millis(4), Duration::from_secs(1))
            })
            .unwrap_or(default_duration);
        last_sample_at = Some(now);
        let sample_is_keyframe = sample.keyframe;
        let sample_likely_black = sample.likely_black;
        let sample_bytes = sample.data.len() as u64;
        let rtp_sample = Sample {
            data: Bytes::from(sample.data),
            duration: frame_duration,
            ..Default::default()
        };
        if let Err(_err) = video_track.write_sample(&rtp_sample).await {
            continue;
        }

        if sample_is_keyframe && !sess.auto_wake_attempted.load(Ordering::Acquire) {
            maybe_trigger_auto_wake_on_first_frame(&kvm, &sess, sample_likely_black).await;
        }

        if window_started.is_none() {
            window_started = Some(Instant::now());
            quality_ticker.reset();
        }
        window_frames += 1;
        window_bytes = window_bytes.saturating_add(sample_bytes);
        last_is_hw = is_hw;
        last_dropped_frames = sample.dropped_frames;

        let was_started = sess.media_started.swap(true, Ordering::AcqRel);
        if !was_started {
            emit_worker_msg(&event_tx, &sess.status_payload(&kvm, None));
        }

        if let Some(started) = window_started {
            let elapsed = started.elapsed();
            if elapsed >= Duration::from_secs(1) {
                let (measured_fps, measured_kbps) =
                    compute_measured_window_metrics(window_frames, window_bytes, elapsed);
                window_frames = 0;
                window_bytes = 0;
                window_started = Some(Instant::now());
                quality_ticker.reset();
                let (qw, qh) = last_dims.unwrap_or((1920, 1080));
                let quality_msg = build_quality_msg(
                    &sess.session_id,
                    sess.next_data_seq(),
                    qw,
                    qh,
                    measured_fps,
                    measured_kbps,
                    last_is_hw,
                    last_dropped_frames,
                );
                sess.send_control_msg(&quality_msg).await;
            }
        }
    }
}

async fn run_peer_stats_pump(
    kvm: Arc<KvmPlugin>,
    sess: Arc<ActiveKvmSession>,
    event_tx: mpsc::UnboundedSender<WorkerEvent>,
    pc: Arc<RTCPeerConnection>,
    mut stop_rx: watch::Receiver<bool>,
) {
    let mut ticker = tokio::time::interval(Duration::from_secs(1));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut last_relayed = false;
    loop {
        tokio::select! {
            _ = stop_rx.changed() => {
                if *stop_rx.borrow() {
                    break;
                }
            }
            _ = ticker.tick() => {}
        }
        if *stop_rx.borrow() {
            break;
        }
        if pc.ice_connection_state() == RTCIceConnectionState::Closed {
            break;
        }
        let (bytes_sent, bytes_received, is_relayed) = inspect_peer_stats(&pc).await;
        if bytes_sent > 0 || bytes_received > 0 {
            emit_worker_msg(
                &event_tx,
                &json!({
                    "type": REMOTE_DESKTOP_TRAFFIC_WORKER_MSG,
                    "requestId": sess.request_id,
                    "sessionId": sess.session_id,
                    "capability": sess.capability,
                    "transportId": "ice0",
                    "bytesSent": bytes_sent,
                    "bytesReceived": bytes_received,
                }),
            );
        }
        if is_relayed != last_relayed {
            last_relayed = is_relayed;
            *sess.route_kind.lock().unwrap() = if is_relayed {
                "relay".to_string()
            } else if sess.peer_connected.load(Ordering::Acquire) {
                "direct".to_string()
            } else {
                String::new()
            };
            if is_relayed {
                apply_video_constraints(&kvm, &sess).await;
            }
            if sess.peer_connected.load(Ordering::Acquire) {
                emit_worker_msg(&event_tx, &sess.status_payload(&kvm, None));
            }
        }
    }
}

async fn inspect_peer_stats(pc: &RTCPeerConnection) -> (u64, u64, bool) {
    let report = pc.get_stats().await;
    let mut bytes_sent = 0u64;
    let mut bytes_received = 0u64;
    let mut relay_candidate_ids = HashSet::new();
    let mut nominated_pair: Option<(String, String, u64, u64)> = None;

    for (_id, stat) in &report.reports {
        match stat {
            StatsReportType::LocalCandidate(cand) | StatsReportType::RemoteCandidate(cand) => {
                if cand.candidate_type == IceCandidateType::Relay {
                    relay_candidate_ids.insert(cand.id.clone());
                }
            }
            StatsReportType::CandidatePair(pair) => {
                if pair.nominated {
                    nominated_pair = Some((
                        pair.local_candidate_id.clone(),
                        pair.remote_candidate_id.clone(),
                        pair.bytes_sent,
                        pair.bytes_received,
                    ));
                }
            }
            StatsReportType::Transport(tr) => {
                bytes_sent = bytes_sent.max(tr.bytes_sent as u64);
                bytes_received = bytes_received.max(tr.bytes_received as u64);
            }
            _ => {}
        }
    }

    let is_relayed = if let Some((local_id, remote_id, psent, precv)) = nominated_pair {
        if bytes_sent == 0 {
            bytes_sent = psent;
        }
        if bytes_received == 0 {
            bytes_received = precv;
        }
        relay_candidate_ids.contains(&local_id) || relay_candidate_ids.contains(&remote_id)
    } else {
        false
    };
    (bytes_sent, bytes_received, is_relayed)
}

fn parse_quality_preference_update(
    obj: &serde_json::Map<String, Value>,
) -> (Option<u64>, Option<u32>, Option<u32>) {
    let max_fps = obj.get("maxFps").and_then(|v| v.as_u64()).map(|f| {
        if f == 0 {
            KVM_LIMIT_MAX_FPS
        } else {
            f.clamp(KVM_LIMIT_MIN_FPS, KVM_LIMIT_MAX_FPS)
        }
    });
    let max_height = obj
        .get("maxHeight")
        .and_then(|v| v.as_u64())
        .filter(|&h| h > 0)
        .and_then(|h| u32::try_from(h).ok());
    let max_bitrate_kbps = obj
        .get("maxBitrateBps")
        .and_then(|v| v.as_u64())
        .filter(|&bps| bps > 0)
        .map(|bps| {
            ((bps / 1000) as u32).clamp(KVM_LIMIT_MIN_BITRATE_KBPS, KVM_LIMIT_MAX_BITRATE_KBPS)
        });
    (max_fps, max_height, max_bitrate_kbps)
}

async fn handle_data_channel_message(
    kvm: &Arc<KvmPlugin>,
    sess: &Arc<ActiveKvmSession>,
    event_tx: &mpsc::UnboundedSender<WorkerEvent>,
    _channel_label: &str,
    msg: &DataChannelMessage,
) {
    let Ok(text) = std::str::from_utf8(&msg.data) else {
        return;
    };
    let Ok(val) = serde_json::from_str::<Value>(text) else {
        return;
    };
    let Some(obj) = val.as_object() else {
        return;
    };
    if obj.get("sessionId").and_then(|v| v.as_str()) != Some(sess.session_id.as_str()) {
        return;
    }
    let msg_type = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let seq = obj.get("sequence").and_then(|v| v.as_u64());
    let (current_mode, epoch, authority_gen, control_cancel_flag) = sess.control_state_snapshot();
    let msg_epoch = obj.get("inputEpoch").and_then(|v| v.as_u64()).unwrap_or(0);
    let rev = sess.layout_revision.load(Ordering::Acquire);
    let can_control =
        current_mode == "control" && epoch > 0 && msg_epoch == epoch && ActiveKvmSession::has_hid(kvm);

    match msg_type {
        "remote_desktop.data.control" => {
            let kind = obj.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            match kind {
                "hello" => {
                    let (w, h) = kvm
                        .video_controller()
                        .latest_dimensions()
                        .await
                        .unwrap_or((1920, 1080));
                    let topo_rev = sess.prepare_display_topology(w, h).unwrap_or(rev);
                    let topo = build_display_topology_msg(
                        &sess.session_id,
                        sess.next_data_seq(),
                        topo_rev,
                        w,
                        h,
                    );
                    sess.send_control_msg(&topo).await;
                    kvm.video_controller().request_force_idr().await;
                    if sess.peer_connected.load(Ordering::Acquire) {
                        emit_worker_msg(event_tx, &sess.status_payload(kvm, None));
                    }
                }
                "frame_presented" => {
                    sess.first_frame_presented.store(true, Ordering::Release);
                    emit_worker_msg(event_tx, &sess.status_payload(kvm, None));
                    if let Some(s) = seq {
                        send_input_ack(sess, s).await;
                    }
                }
                "set_quality_preference" => {
                    let (max_fps, max_height, max_bitrate_kbps) =
                        parse_quality_preference_update(obj);
                    if let Some(fps) = max_fps {
                        sess.requested_fps.store(fps, Ordering::Release);
                    }
                    *sess.requested_max_height.lock().unwrap() = max_height;
                    *sess.requested_max_bitrate_kbps.lock().unwrap() = max_bitrate_kbps;
                    apply_video_constraints(kvm, sess).await;
                }
                "unlock" => {
                    handle_unlock_control(kvm, sess, event_tx, can_control, epoch, authority_gen, seq).await;
                }
                _ => {}
            }
        }
        "remote_desktop.data.release_all" => {
            if sess.current_mode() == "control" && epoch > 0 {
                kvm.video_controller().record_input_activity();
                sess.held_keys.lock().unwrap().clear();
                sess.held_buttons.lock().unwrap().clear();
                let _ = kvm.hid_controller().release_all().await;
                if let Some(s) = seq {
                    send_input_ack(sess, s).await;
                }
            }
        }
        "remote_desktop.data.held_input" => {
            if can_control {
                kvm.video_controller().record_input_activity();
                let keys_csv = obj.get("keys").and_then(|v| v.as_str()).unwrap_or("");
                let buttons_csv = obj.get("buttons").and_then(|v| v.as_str()).unwrap_or("");
                let wanted_keys: HashSet<String> = keys_csv
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect();
                let wanted_buttons: HashSet<String> = buttons_csv
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect();
                let to_release_keys: Vec<String> = sess
                    .held_keys
                    .lock()
                    .unwrap()
                    .difference(&wanted_keys)
                    .cloned()
                    .collect();
                let to_release_buttons: Vec<String> = sess
                    .held_buttons
                    .lock()
                    .unwrap()
                    .difference(&wanted_buttons)
                    .cloned()
                    .collect();
                for k in to_release_keys {
                    sess.held_keys.lock().unwrap().remove(&k);
                    let _ = kvm
                        .hid_controller()
                        .send_key(&k, KvmInputAction::Released)
                        .await;
                }
                for b in to_release_buttons {
                    sess.held_buttons.lock().unwrap().remove(&b);
                    if let Some(norm) = normalize_mouse_button(&b) {
                        let _ = kvm
                            .hid_controller()
                            .send_mouse_button(norm, KvmInputAction::Released)
                            .await;
                    }
                }
                if let Some(s) = seq {
                    send_input_ack(sess, s).await;
                }
            }
        }
        "remote_desktop.data.keyboard" => {
            if !can_control {
                return;
            }
            kvm.video_controller().record_input_activity();
            let kind = obj.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            match kind {
                "key_down" | "key_up" => {
                    let Some(code) = obj.get("code").and_then(|v| v.as_str()) else {
                        return;
                    };
                    let down = kind == "key_down";
                    let action = if down {
                        sess.held_keys.lock().unwrap().insert(code.to_string());
                        KvmInputAction::Pressed
                    } else {
                        sess.held_keys.lock().unwrap().remove(code);
                        KvmInputAction::Released
                    };
                    let _ = kvm.hid_controller().send_key(code, action).await;
                    if let Some(s) = seq {
                        send_input_ack(sess, s).await;
                    }
                }
                "text" => {
                    if let Some(t) = obj.get("text").and_then(|v| v.as_str()) {
                        let target_os = obj.get("targetOs").and_then(|v| v.as_str());
                        let allow_clipboard = match obj.get("allowClipboard") {
                            Some(Value::Bool(b)) => *b,
                            Some(_) => return,
                            None => false,
                        };
                        dispatch_dc_text_with_flag(
                            kvm,
                            sess,
                            t,
                            target_os,
                            allow_clipboard,
                            control_cancel_flag,
                            seq,
                        )
                        .await;
                    }
                }
                _ => {}
            }
        }
        "remote_desktop.data.pointer" => {
            if !can_control {
                return;
            }
            kvm.video_controller().record_input_activity();
            let kind = obj.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            if let (Some(x), Some(y)) = (
                obj.get("x").and_then(|v| v.as_f64()),
                obj.get("y").and_then(|v| v.as_f64()),
            ) {
                let hx = normalize_hid_coord(x);
                let hy = normalize_hid_coord(y);
                let _ = kvm.hid_controller().send_mouse_move_abs(hx, hy).await;
            }
            match kind {
                "move" => {}
                "button_down" | "button_up" => {
                    let Some(btn_raw) = obj.get("button").and_then(|v| v.as_str()) else {
                        return;
                    };
                    let Some(btn) = normalize_mouse_button(btn_raw) else {
                        return;
                    };
                    let action = if kind == "button_down" {
                        sess.held_buttons.lock().unwrap().insert(btn.to_string());
                        KvmInputAction::Pressed
                    } else {
                        sess.held_buttons.lock().unwrap().remove(btn);
                        KvmInputAction::Released
                    };
                    let _ = kvm.hid_controller().send_mouse_button(btn, action).await;
                    if let Some(s) = seq {
                        send_input_ack(sess, s).await;
                    }
                }
                "button_click" => {
                    let Some(btn_raw) = obj.get("button").and_then(|v| v.as_str()) else {
                        return;
                    };
                    let Some(btn) = normalize_mouse_button(btn_raw) else {
                        return;
                    };
                    let _ = kvm
                        .hid_controller()
                        .send_mouse_button(btn, KvmInputAction::Click)
                        .await;
                    if let Some(s) = seq {
                        send_input_ack(sess, s).await;
                    }
                }
                "wheel" => {
                    let dx = obj
                        .get("deltaX")
                        .and_then(|v| v.as_f64())
                        .map(|d| d.round().clamp(-127.0, 127.0) as i32)
                        .unwrap_or(0);
                    let dy = obj
                        .get("deltaY")
                        .and_then(|v| v.as_f64())
                        .map(|d| d.round().clamp(-127.0, 127.0) as i32)
                        .unwrap_or(0);
                    if dx != 0 || dy != 0 {
                        let _ = kvm.hid_controller().send_mouse_wheel(dx, dy).await;
                    }
                }
                _ => {}
            }
        }
        _ => {}
    }
}

async fn send_input_ack(sess: &ActiveKvmSession, acknowledged_sequence: u64) {
    let ack = json!({
        "type": "remote_desktop.data.control",
        "protocolVersion": REMOTE_DESKTOP_PROTOCOL_VERSION,
        "sessionId": sess.session_id,
        "sequence": sess.next_data_seq(),
        "layoutRevision": sess.layout_revision.load(Ordering::Acquire),
        "inputEpoch": sess.input_epoch.load(Ordering::Acquire),
        "kind": "input_ack",
        "acknowledgedSequence": acknowledged_sequence,
    });
    sess.send_control_msg(&ack).await;
}

async fn send_control_rejected(sess: &ActiveKvmSession, kind: &str, reason: &str) {
    let msg = json!({
        "type": "remote_desktop.data.control_rejected",
        "protocolVersion": REMOTE_DESKTOP_PROTOCOL_VERSION,
        "sessionId": sess.session_id,
        "sequence": sess.next_data_seq(),
        "kind": kind,
        "reason": reason,
    });
    sess.send_control_msg(&msg).await;
}

async fn tap_hid_key(
    hid: &super::hid::KvmHidController,
    key: &str,
    hold_ms: u64,
) -> Result<(), super::KvmError> {
    hid.send_key(key, KvmInputAction::Pressed).await?;
    if hold_ms > 0 {
        tokio::time::sleep(Duration::from_millis(hold_ms)).await;
    }
    hid.send_key(key, KvmInputAction::Released).await
}

async fn type_hid_char(
    hid: &super::hid::KvmHidController,
    key_name: &str,
    need_shift: bool,
) -> Result<(), super::KvmError> {
    if need_shift {
        hid.send_key("ShiftLeft", KvmInputAction::Pressed).await?;
        tokio::time::sleep(Duration::from_millis(8)).await;
        let res = tap_hid_key(hid, key_name, 10).await;
        tokio::time::sleep(Duration::from_millis(8)).await;
        let rel = hid.send_key("ShiftLeft", KvmInputAction::Released).await;
        res.and(rel)
    } else {
        tap_hid_key(hid, key_name, 10).await
    }
}

async fn handle_unlock_control(
    kvm: &Arc<KvmPlugin>,
    sess: &Arc<ActiveKvmSession>,
    event_tx: &mpsc::UnboundedSender<WorkerEvent>,
    can_control: bool,
    expected_epoch: u64,
    expected_gen: u64,
    seq: Option<u64>,
) {
    if !can_control {
        send_control_rejected(sess, "unlock", "not_permitted").await;
        return;
    }
    let Some(dir) = sess.unlock_secret_dir.as_deref() else {
        send_control_rejected(sess, "unlock", "unlock_unavailable").await;
        return;
    };
    if sess
        .unlock_in_flight
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        send_control_rejected(sess, "unlock", "rate_limited").await;
        return;
    }
    let guard = UnlockInFlightGuard(Arc::clone(&sess.unlock_in_flight));

    #[cfg(unix)]
    let secret_opt = crate::remote_desktop::ipc::read_macos_unlock_secret_bytes(dir);
    #[cfg(not(unix))]
    let secret_opt: Option<crate::remote_desktop::ipc::ZeroizingSecretBytes> = {
        let _ = dir;
        None
    };

    let Some(secret_bytes) = secret_opt else {
        drop(guard);
        send_control_rejected(sess, "unlock", "unlock_unavailable").await;
        return;
    };

    let all_mappable = std::str::from_utf8(secret_bytes.as_bytes())
        .ok()
        .is_some_and(|s| !s.is_empty() && s.chars().all(|c| super::hid::char_to_hid_key(c).is_some()));
    if !all_mappable {
        drop(secret_bytes);
        drop(guard);
        send_control_rejected(sess, "unlock", "unlock_unavailable").await;
        return;
    }

    let stop_rx = sess.stop_tx.subscribe();
    if !sess.has_unlock_authority(expected_epoch, expected_gen, &stop_rx) {
        drop(secret_bytes);
        drop(guard);
        send_control_rejected(sess, "unlock", "not_permitted").await;
        return;
    }

    if let Some(s) = seq {
        send_input_ack(sess, s).await;
    }

    let task_kvm = Arc::clone(kvm);
    let task_sess = Arc::clone(sess);
    let task_event_tx = event_tx.clone();
    let handle = tokio::spawn(async move {
        let _guard = guard;
        let _secret = secret_bytes;
        let Ok(secret_str) = std::str::from_utf8(_secret.as_bytes()) else {
            return;
        };
        let hid = task_kvm.hid_controller();
        if !task_sess.has_unlock_authority(expected_epoch, expected_gen, &stop_rx) {
            return;
        }
        task_kvm.video_controller().record_input_activity();
        // Harmless ShiftLeft tap wakes display / dismisses Windows lock curtain
        // without inserting a character if the password field is already focused.
        if tap_hid_key(hid, "ShiftLeft", 20).await.is_err() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
        for ch in secret_str.chars() {
            if !task_sess.has_unlock_authority(expected_epoch, expected_gen, &stop_rx) {
                return;
            }
            let Some((key_name, need_shift)) = super::hid::char_to_hid_key(ch) else {
                return;
            };
            if type_hid_char(hid, key_name, need_shift).await.is_err() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(8)).await;
        }
        if !task_sess.has_unlock_authority(expected_epoch, expected_gen, &stop_rx) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
        if !task_sess.has_unlock_authority(expected_epoch, expected_gen, &stop_rx) {
            return;
        }
        if tap_hid_key(hid, "Enter", 25).await.is_err() {
            return;
        }
        if !task_sess.has_unlock_authority(expected_epoch, expected_gen, &stop_rx) {
            return;
        }
        task_sess.auto_unlock_succeeded.store(true, Ordering::Release);
        emit_worker_msg(&task_event_tx, &task_sess.status_payload(&task_kvm, None));
    });
    sess.push_task(handle).await;
}

fn build_display_topology_msg(
    session_id: &str,
    sequence: u64,
    layout_revision: u64,
    width: u32,
    height: u32,
) -> Value {
    let w = width.max(1).min(16_384);
    let h = height.max(1).min(16_384);
    json!({
        "type": "remote_desktop.data.display_topology",
        "protocolVersion": REMOTE_DESKTOP_PROTOCOL_VERSION,
        "sessionId": session_id,
        "sequence": sequence,
        "layoutRevision": layout_revision.max(1),
        "selectedDisplayId": KVM_DISPLAY_ID,
        "displays": [{
            "id": KVM_DISPLAY_ID,
            "label": KVM_DISPLAY_LABEL,
            "primary": true,
            "available": true,
            "width": w,
            "height": h,
            "dpiScale": 1,
            "rotation": 0,
            "inputBounds": {
                "x": 0,
                "y": 0,
                "width": w,
                "height": h,
            },
            "operations": {
                "setMode": false,
                "setScale": false,
            }
        }],
    })
}

fn build_encoder_info_msg(
    session_id: &str,
    sequence: u64,
    name: &str,
    is_hardware: bool,
    threads: u32,
) -> Value {
    let impl_class = if is_hardware { "hardware" } else { "software" };
    let raw_codecs = if is_hardware {
        "hardware_h264"
    } else {
        "disabled_by_setting"
    };
    let clean_name: String = name.chars().take(64).collect();
    json!({
        "type": "remote_desktop.data.encoder",
        "protocolVersion": REMOTE_DESKTOP_PROTOCOL_VERSION,
        "sessionId": session_id,
        "sequence": sequence,
        "codec": "h264",
        "implementation": impl_class,
        "name": clean_name,
        "threads": threads.min(256),
        "rawCodecs": raw_codecs,
    })
}

/// Drains immediately-available samples from `sample_rx` into `pending`. When a newer IDR
/// keyframe appears in the backlog, drops all obsolete frames prior to that keyframe while
/// preserving every P-frame after it (and never drops active-GOP P-frames without a newer IDR).
fn absorb_sample_backlog(
    sample_rx: &mut mpsc::UnboundedReceiver<KvmH264Sample>,
    pending: &mut VecDeque<KvmH264Sample>,
) -> usize {
    let mut dropped = 0usize;
    while let Ok(next) = sample_rx.try_recv() {
        if next.keyframe {
            dropped += pending.len();
            pending.clear();
        }
        pending.push_back(next);
    }
    dropped
}

async fn refresh_peer_route_state(
    kvm: &Arc<KvmPlugin>,
    sess: &Arc<ActiveKvmSession>,
    pc: &RTCPeerConnection,
) {
    let (_, _, is_relayed) = inspect_peer_stats(pc).await;
    *sess.route_kind.lock().unwrap() = if is_relayed {
        "relay".to_string()
    } else {
        "direct".to_string()
    };
    if is_relayed {
        apply_video_constraints(kvm, sess).await;
    }
}

async fn mark_peer_connected(
    kvm: &Arc<KvmPlugin>,
    sess: &Arc<ActiveKvmSession>,
    ev_tx: &mpsc::UnboundedSender<WorkerEvent>,
    pc_weak: &std::sync::Weak<RTCPeerConnection>,
    ready_tx: &watch::Sender<bool>,
) {
    if sess.peer_connected.swap(true, Ordering::AcqRel) {
        return;
    }
    if let Some(pc_strong) = pc_weak.upgrade() {
        refresh_peer_route_state(kvm, sess, &pc_strong).await;
    }
    let _ = ready_tx.send(true);
    kvm.video_controller().request_force_idr().await;
    emit_worker_msg(ev_tx, &sess.status_payload(kvm, None));
}

async fn mark_data_channel_open(
    kvm: &Arc<KvmPlugin>,
    sess: &Arc<ActiveKvmSession>,
    ev_tx: &mpsc::UnboundedSender<WorkerEvent>,
    dc: Option<&Arc<RTCDataChannel>>,
    ch_label: &str,
    ready_tx: &watch::Sender<bool>,
) -> bool {
    let (inserted, all_ready) = {
        let mut set = sess.open_channels.lock().unwrap();
        let inserted = set.insert(ch_label.to_string());
        let all_ready = set.contains(RD_CHANNEL_CONTROL)
            && set.contains(RD_CHANNEL_KEYBOARD)
            && set.contains(RD_CHANNEL_POINTER);
        (inserted, all_ready)
    };
    if !inserted {
        return false;
    }
    if all_ready {
        sess.data_channels_ready.store(true, Ordering::Release);
    }
    if ch_label == RD_CHANNEL_CONTROL {
        let (w, h) = kvm
            .video_controller()
            .latest_dimensions()
            .await
            .unwrap_or((1920, 1080));
        let topo_rev = sess
            .prepare_display_topology(w, h)
            .unwrap_or_else(|| sess.layout_revision.load(Ordering::Acquire));
        let topo = build_display_topology_msg(
            &sess.session_id,
            sess.next_data_seq(),
            topo_rev,
            w,
            h,
        );
        if let Some(control_dc) = dc {
            if let Ok(text) = serde_json::to_string(&topo) {
                let _ = control_dc.send_text(text).await;
            }
        } else {
            sess.send_control_msg(&topo).await;
        }
        let _ = ready_tx.send(true);
        kvm.video_controller().request_force_idr().await;
    }
    emit_worker_msg(ev_tx, &sess.status_payload(kvm, None));
    true
}

/// Sends a single harmless USB HID wake event: prefers relative mouse jitter `(+2, 0)` then
/// `(-2, 0)` (cursor returns to origin), falling back to a single `ShiftLeft` tap when relative
/// mouse is unavailable (e.g. 5-slot UDC without `mouse_rel`).
pub(crate) async fn wake_display_once(kvm: &KvmPlugin) -> &'static str {
    let hid = kvm.hid_controller();
    if hid.send_mouse_move_rel(2, 0).await.is_ok() {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let _ = hid.send_mouse_move_rel(-2, 0).await;
        return "mouse_rel";
    }
    if hid.send_key("ShiftLeft", KvmInputAction::Click).await.is_ok() {
        "shift_tap"
    } else {
        "failed"
    }
}

async fn maybe_trigger_auto_wake_on_first_frame(
    kvm: &Arc<KvmPlugin>,
    sess: &Arc<ActiveKvmSession>,
    sample_likely_black: Option<bool>,
) -> bool {
    if sess.auto_wake_attempted.load(Ordering::Acquire) {
        return false;
    }
    let eligible = sess.current_mode() == "control"
        && sess.input_epoch.load(Ordering::Acquire) > 0
        && ActiveKvmSession::has_hid(kvm);
    if !eligible {
        sess.auto_wake_attempted.store(true, Ordering::Release);
        return false;
    }
    let is_black = match sample_likely_black {
        Some(b) => Some(b),
        None => {
            let jpeg_opt = kvm.video_controller().latest_jpeg_bytes().await;
            jpeg_opt
                .as_deref()
                .and_then(super::v4l2_m2m::is_jpeg_bytes_black)
        }
    };
    match is_black {
        Some(true) => {
            if !sess.auto_wake_attempted.swap(true, Ordering::AcqRel) {
                let wake_kvm = Arc::clone(kvm);
                let stop_rx = sess.stop_tx.subscribe();
                tokio::spawn(async move {
                    if *stop_rx.borrow() {
                        return;
                    }
                    let res = tokio::time::timeout(
                        Duration::from_secs(2),
                        wake_display_once(&wake_kvm),
                    )
                    .await
                    .unwrap_or("timeout");
                    eprintln!("imcodes-edge: kvm auto_wake_display method={res}");
                    if matches!(res, "mouse_rel" | "shift_tap") {
                        wake_kvm.video_controller().request_force_idr().await;
                    }
                });
                return true;
            }
        }
        Some(false) => {
            sess.auto_wake_attempted.store(true, Ordering::Release);
        }
        None => {}
    }
    false
}

fn compute_measured_window_metrics(frames: u64, bytes: u64, elapsed: Duration) -> (u64, u32) {
    let secs = elapsed.as_secs_f64();
    if frames == 0 || secs <= 0.0 || !secs.is_finite() {
        return (0, 0);
    }
    let fps = ((frames as f64) / secs).round().clamp(0.0, 240.0) as u64;
    let bitrate_kbps = ((bytes as f64) * 8.0 / 1000.0 / secs)
        .round()
        .clamp(0.0, (MAX_VIDEO_BITRATE_BPS / 1000) as f64) as u32;
    (fps, bitrate_kbps)
}

#[allow(clippy::too_many_arguments)]
fn build_quality_msg(
    session_id: &str,
    sequence: u64,
    width: u32,
    height: u32,
    fps: u64,
    bitrate_kbps: u32,
    is_hardware: bool,
    dropped_frames: u64,
) -> Value {
    let preset = match (height, fps) {
        (h, f) if h >= 2160 && f >= 60 => "2160p60",
        (h, f) if h >= 2160 && f >= 30 => "2160p30",
        (h, _) if h >= 2160 => "2160p15",
        (h, f) if h >= 1440 && f >= 60 => "1440p60",
        (h, _) if h >= 1440 => "1440p30",
        (h, f) if h >= 1080 && f >= 60 => "1080p60",
        (h, f) if h >= 1080 && f >= 30 => "1080p30",
        (h, _) if h >= 1080 => "1080p15",
        (h, f) if h >= 720 && f >= 60 => "720p60",
        (h, f) if h >= 720 && f >= 30 => "720p30",
        (h, _) if h >= 720 => "720p15",
        (h, _) if h >= 540 => "540p30",
        _ => "360p30",
    };
    let encoder_class = if is_hardware { "hardware" } else { "software" };
    let bitrate_bps = (u64::from(bitrate_kbps) * 1000).min(MAX_VIDEO_BITRATE_BPS);
    json!({
        "type": "remote_desktop.data.quality",
        "protocolVersion": REMOTE_DESKTOP_PROTOCOL_VERSION,
        "sessionId": session_id,
        "sequence": sequence,
        "preset": preset,
        "encoderClass": encoder_class,
        "width": width.max(1).min(16_384),
        "height": height.max(1).min(16_384),
        "fps": (fps.min(240)) as u64,
        "bitrateBps": bitrate_bps,
        "droppedFrames": dropped_frames,
        "rttMs": 0,
    })
}

async fn dispatch_dc_text_with_flag(
    kvm: &Arc<KvmPlugin>,
    sess: &Arc<ActiveKvmSession>,
    text: &str,
    target_os: Option<&str>,
    allow_clipboard: bool,
    cancel_flag: Arc<AtomicBool>,
    seq: Option<u64>,
) {
    if kvm
        .hid_controller()
        .send_type_text_with_options(text, target_os, allow_clipboard, Some(Arc::clone(&cancel_flag)))
        .await
        .is_ok()
        && !cancel_flag.load(Ordering::Acquire)
    {
        if let Some(s) = seq {
            send_input_ack(sess, s).await;
        }
    }
}

#[cfg(test)]
pub(crate) async fn test_dispatch_dc_text_with_flag(
    kvm: &Arc<KvmPlugin>,
    sess: &Arc<ActiveKvmSession>,
    text: &str,
    target_os: Option<&str>,
    allow_clipboard: bool,
    cancel_flag: Arc<AtomicBool>,
    seq: Option<u64>,
) {
    dispatch_dc_text_with_flag(kvm, sess, text, target_os, allow_clipboard, cancel_flag, seq).await;
}

#[cfg(test)]
pub(crate) async fn test_dispatch_data_channel_json(
    kvm: &Arc<KvmPlugin>,
    sess: &Arc<ActiveKvmSession>,
    channel_label: &str,
    payload: &Value,
) {
    let (ev_tx, _ev_rx) = mpsc::unbounded_channel();
    let msg = DataChannelMessage {
        is_string: true,
        data: bytes::Bytes::from(serde_json::to_vec(payload).unwrap()),
    };
    handle_data_channel_message(kvm, sess, &ev_tx, channel_label, &msg).await;
}

#[cfg(test)]
pub(crate) type TestKvmSessionHandle = Arc<ActiveKvmSession>;

#[cfg(test)]
pub(crate) fn test_new_kvm_control_session(
    session_id: &str,
    mode: &str,
    input_epoch: u64,
) -> TestKvmSessionHandle {
    ActiveKvmSession::new_for_control_test(session_id, mode, input_epoch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{default_credential_path, EdgeConfig};
    use crate::enrollment::ControlledNodeCredential;
    use crate::extension::RemoteDesktopBridge;
    use crate::kvm::driver::{
        KvmCapturedFrame, KvmDriver, KvmHidCommand, KvmMsdRequest, KvmProbeResult,
    };
    use crate::kvm::encoder::{FfmpegCapabilities, KvmEncoderBackend};
    use crate::kvm::{KvmError, KVM_CAPABILITY_MSD, KVM_CAPABILITY_VIDEO_MJPEG};
    use crate::remote_desktop::bridge::EdgeRemoteDesktopBridge;
    use crate::ws_client::{build_advertised_capabilities_with_kvm, MAX_AUTH_CAPABILITIES};
    use std::path::PathBuf;
    use webrtc::rtp_transceiver::rtp_codec::RTPCodecType;

    struct LoopbackKvmDriver {
        has_hid: bool,
        has_h264: bool,
        hid_log: Arc<StdMutex<Vec<KvmHidCommand>>>,
    }

    impl KvmDriver for LoopbackKvmDriver {
        fn driver_id(&self) -> &'static str {
            "mock_loopback"
        }

        fn backend_id(&self) -> String {
            "mock_loopback".to_string()
        }

        fn has_explicit_configuration(&self) -> bool {
            true
        }

        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            let has_hid = self.has_hid;
            let has_h264 = self.has_h264;
            Box::pin(async move {
                KvmProbeResult {
                    available: true,
                    backend: Some("mock_loopback".to_string()),
                    video_mjpeg: true,
                    video_h264: has_h264,
                    hid: has_hid,
                    msd: true,
                    msd_non_otg: false,
                    atx: true,
                    diagnostic_error: None,
                    diagnostics: None,
                }
            })
        }

        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            Box::pin(async {
                Ok(KvmCapturedFrame {
                    jpeg_bytes: vec![0xff, 0xd8, 0xff, 0xd9],
                    width: Some(1280),
                    height: Some(720),
                })
            })
        }

        fn start_stream(
            &self,
            _frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            mut stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async move {
                while !*stop_rx.borrow() {
                    if stop_rx.changed().await.is_err() {
                        break;
                    }
                }
                Ok(())
            })
        }

        fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            let log = Arc::clone(&self.hid_log);
            Box::pin(async move {
                log.lock().unwrap().push(cmd);
                Ok(())
            })
        }

        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }

        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    fn test_cfg(dir: &PathBuf) -> EdgeConfig {
        EdgeConfig {
            credential_path: default_credential_path(dir),
            state_dir: dir.clone(),
            binary_path: None,
            log_level: "info".into(),
            headless: true,
        }
    }

    fn test_cred() -> ControlledNodeCredential {
        ControlledNodeCredential {
            version: 2,
            server_id: "srv_test_kvm".into(),
            server_url: "https://example.test".into(),
            node_id: Some("1234567890".into()),
            token: "tok".into(),
            install_id: "inst".into(),
            abi_profile: "edge".into(),
            node_role: "controlled".into(),
            ref_name: None,
            display_name: None,
            enrolled_at: None,
            bound_user: Some("owner".into()),
            claim_state: None,
        }
    }

    #[test]
    fn kvm_remote_desktop_capabilities_gate_on_h264_hid_and_fit_auth_cap_bound() {
        let mjpeg_only = vec![
            KVM_CAPABILITY_AIKVM.to_string(),
            KVM_CAPABILITY_VIDEO_MJPEG.to_string(),
            KVM_CAPABILITY_HID.to_string(),
        ];
        assert!(kvm_remote_desktop_capabilities(&mjpeg_only).is_empty());

        let video_only = vec![
            KVM_CAPABILITY_AIKVM.to_string(),
            KVM_CAPABILITY_VIDEO_H264.to_string(),
        ];
        let view_caps = kvm_remote_desktop_capabilities(&video_only);
        assert!(view_caps.contains(&REMOTE_DESKTOP_CAPTURE_KVM.to_string()));
        assert!(view_caps.contains(&REMOTE_DESKTOP_SESSION_CAPABILITY.to_string()));
        assert!(!view_caps.contains(&REMOTE_DESKTOP_ADAPTER_INPUT.to_string()));
        assert!(!view_caps.contains(&REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY.to_string()));

        let full_kvm = vec![
            KVM_CAPABILITY_AIKVM.to_string(),
            KVM_CAPABILITY_VIDEO_MJPEG.to_string(),
            KVM_CAPABILITY_VIDEO_H264.to_string(),
            KVM_CAPABILITY_HID.to_string(),
            KVM_CAPABILITY_MSD.to_string(),
        ];
        let full_caps = kvm_remote_desktop_capabilities(&full_kvm);
        assert!(full_caps.contains(&REMOTE_DESKTOP_ADAPTER_INPUT.to_string()));
        assert!(full_caps.contains(&REMOTE_DESKTOP_RELAY_CAP_CAPABILITY.to_string()));
        #[cfg(unix)]
        assert!(full_caps.contains(&REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY.to_string()));
        assert!(full_caps.len() <= 24);
    }

    #[tokio::test]
    async fn bridge_advertises_kvm_webrtc_and_runs_loopback_peer_hid_and_h264_rtp() {
        let dir = std::env::temp_dir().join(format!("kvm_rd_loopback_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let hid_log = Arc::new(StdMutex::new(Vec::new()));
        let driver = Arc::new(LoopbackKvmDriver {
            has_hid: true,
            has_h264: true,
            hid_log: Arc::clone(&hid_log),
        });
        let kvm = Arc::new(KvmPlugin::from_driver(driver));
        kvm.probe_capabilities().await;
        kvm.video_controller()
            .set_encoder_caps_for_test(FfmpegCapabilities {
                ffmpeg_bin: None,
                selected_h264: Some(KvmEncoderBackend::NativeV4l2m2m),
                available_h264_encoders: vec![KvmEncoderBackend::NativeV4l2m2m],
                vaapi_device: None,
                v4l2_m2m_device: Some("/dev/video0".into()),
                hw_mjpeg_decoders: Vec::new(),
            });

        let bridge = EdgeRemoteDesktopBridge::new(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
        );
        bridge.attach_kvm_plugin(Arc::clone(&kvm));

        let rd_caps = bridge.capabilities();
        assert!(rd_caps.contains(&REMOTE_DESKTOP_CAPTURE_KVM.to_string()));
        assert!(rd_caps.contains(&REMOTE_DESKTOP_SESSION_CAPABILITY.to_string()));
        let advertised = build_advertised_capabilities_with_kvm(&bridge, Some(&kvm));
        assert!(advertised.len() <= MAX_AUTH_CAPABILITIES);
        assert!(advertised.contains(&REMOTE_DESKTOP_CAPTURE_KVM.to_string()));
        assert!(advertised.contains(&KVM_CAPABILITY_AIKVM.to_string()));

        // Prepare & start WebRTC offer/answer loopback with a pure-Rust browser peer
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        bridge.on_authenticated(out_tx.clone(), auth_rx.clone());

        let sid = "sess_kvm_loop_1";
        let cap = "A".repeat(43);
        let req_id = "req_kvm_loop_1";
        let now_ms = 1_700_000_000_000u64;
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_PREPARE,
            &json!({
                "type": REMOTE_DESKTOP_MSG_PREPARE,
                "requestId": req_id,
                "sessionId": sid,
                "capability": cap,
                "expiresAt": now_ms + 60_000,
                "leaseExpiresAt": now_ms + 30_000,
                "daemonGeneration": 1,
                "mode": "control",
                "inputEpoch": 1,
                "iceServers": []
            }),
            &out_tx,
            &auth_rx,
        ));

        // Wait for initial mode_state
        let mut saw_mode_state = false;
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline && !saw_mode_state {
            if let Ok(Some(msg)) = tokio::time::timeout(Duration::from_millis(500), out_rx.recv()).await {
                if msg.get("type").and_then(|v| v.as_str()) == Some(REMOTE_DESKTOP_MSG_MODE_STATE) {
                    saw_mode_state = true;
                }
            }
        }
        assert!(saw_mode_state, "expected mode_state after PREPARE");

        // Build browser-side PeerConnection
        let mut me = MediaEngine::default();
        me.register_default_codecs().unwrap();
        let reg = register_default_interceptors(Registry::new(), &mut me).unwrap();
        let api = APIBuilder::new().with_media_engine(me).with_interceptor_registry(reg).build();
        let browser_pc = Arc::new(api.new_peer_connection(RTCConfiguration::default()).await.unwrap());
        let (rtp_tx, mut rtp_rx) = mpsc::unbounded_channel::<usize>();
        browser_pc.on_track(Box::new(move |track, _rx, _transceiver| {
            let rtp_tx = rtp_tx.clone();
            Box::pin(async move {
                tokio::spawn(async move {
                    while let Ok((pkt, _)) = track.read_rtp().await {
                        if !pkt.payload.is_empty() {
                            let _ = rtp_tx.send(pkt.payload.len());
                        }
                    }
                });
            })
        }));
        browser_pc
            .add_transceiver_from_kind(RTPCodecType::Video, None)
            .await
            .unwrap();
        let dc_control = browser_pc
            .create_data_channel(RD_CHANNEL_CONTROL, None)
            .await
            .unwrap();
        let dc_keyboard = browser_pc
            .create_data_channel(RD_CHANNEL_KEYBOARD, None)
            .await
            .unwrap();
        let dc_pointer = browser_pc
            .create_data_channel(RD_CHANNEL_POINTER, None)
            .await
            .unwrap();

        let (topo_tx, mut topo_rx) = mpsc::unbounded_channel::<Value>();
        dc_control.on_message(Box::new(move |msg: DataChannelMessage| {
            let tx = topo_tx.clone();
            Box::pin(async move {
                if let Ok(v) = serde_json::from_slice::<Value>(&msg.data) {
                    let _ = tx.send(v);
                }
            })
        }));

        let out_tx_ice = out_tx.clone();
        let auth_rx_ice = auth_rx.clone();
        let cap_ice = cap.clone();
        let bridge_ice = bridge.clone();
        browser_pc.on_ice_candidate(Box::new(move |cand: Option<RTCIceCandidate>| {
            let out_tx = out_tx_ice.clone();
            let auth_rx = auth_rx_ice.clone();
            let cap = cap_ice.clone();
            let bridge = bridge_ice.clone();
            Box::pin(async move {
                if let Some(c) = cand {
                    if let Ok(init) = c.to_json() {
                        bridge.dispatch_command(
                            REMOTE_DESKTOP_MSG_ICE,
                            &json!({
                                "type": REMOTE_DESKTOP_MSG_ICE,
                                "requestId": req_id,
                                "sessionId": sid,
                                "capability": cap,
                                "candidate": init.candidate,
                                "mid": "0",
                            }),
                            &out_tx,
                            &auth_rx,
                        );
                    }
                }
            })
        }));

        let offer = browser_pc.create_offer(None).await.unwrap();
        let offer_sdp = offer.sdp.clone();
        browser_pc.set_local_description(offer).await.unwrap();

        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_OFFER,
            &json!({
                "type": REMOTE_DESKTOP_MSG_OFFER,
                "requestId": req_id,
                "sessionId": sid,
                "capability": cap,
                "sdp": offer_sdp,
            }),
            &out_tx,
            &auth_rx,
        ));

        let mut got_answer = false;
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Ok(Some(msg)) = tokio::time::timeout(Duration::from_millis(200), out_rx.recv()).await {
                match msg.get("type").and_then(|v| v.as_str()) {
                    Some(REMOTE_DESKTOP_MSG_ANSWER) => {
                        let ans_sdp = msg["sdp"].as_str().unwrap().to_string();
                        browser_pc
                            .set_remote_description(RTCSessionDescription::answer(ans_sdp).unwrap())
                            .await
                            .unwrap();
                        got_answer = true;
                    }
                    Some(REMOTE_DESKTOP_MSG_ICE) => {
                        if let Some(c) = msg.get("candidate").and_then(|v| v.as_str()) {
                            let _ = browser_pc
                                .add_ice_candidate(RTCIceCandidateInit {
                                    candidate: c.to_string(),
                                    sdp_mid: Some("0".to_string()),
                                    sdp_mline_index: Some(0),
                                    username_fragment: None,
                                })
                                .await;
                        }
                    }
                    _ => {}
                }
            }
            if got_answer
                && dc_control.ready_state()
                    == webrtc::data_channel::data_channel_state::RTCDataChannelState::Open
                && dc_keyboard.ready_state()
                    == webrtc::data_channel::data_channel_state::RTCDataChannelState::Open
                && dc_pointer.ready_state()
                    == webrtc::data_channel::data_channel_state::RTCDataChannelState::Open
            {
                break;
            }
        }
        assert!(got_answer, "expected SDP answer");

        // Verify display_topology arrives over imcodes-rd-control
        let mut saw_topology = false;
        let topo_deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < topo_deadline && !saw_topology {
            if let Ok(Some(msg)) = tokio::time::timeout(Duration::from_millis(300), topo_rx.recv()).await {
                if msg.get("type").and_then(|v| v.as_str()) == Some("remote_desktop.data.display_topology") {
                    assert_eq!(msg["selectedDisplayId"], KVM_DISPLAY_ID);
                    saw_topology = true;
                }
            }
        }
        assert!(saw_topology, "expected display_topology over imcodes-rd-control");

        // Push a real Annex-B H.264 SPS/PPS+IDR access unit and verify RTP receipt + encoder msg
        kvm.video_controller().push_h264_sample_for_test(KvmH264Sample {
            data: vec![
                0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0xd9, 0x01, 0xe0, 0x11, 0x72,
                0, 0, 0, 1, 0x68, 0xce, 0x38, 0x80,
                0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21, 0xa0,
            ],
            keyframe: true,
            width: Some(1280),
            height: Some(720),
            fps: 15,
            bitrate_kbps: 2000,
            backend: KvmEncoderBackend::NativeV4l2m2m,
            decode_threads: 2,
            dropped_frames: 0,
            timestamp_ms: 1_700_000_000_000,
            likely_black: None,
        });
        let mut saw_encoder = false;
        let mut rtp_bytes = 0usize;
        let media_deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < media_deadline && (!saw_encoder || rtp_bytes == 0) {
            tokio::select! {
                Some(msg) = topo_rx.recv() => {
                    if msg.get("type").and_then(|v| v.as_str()) == Some("remote_desktop.data.encoder") {
                        assert_eq!(msg["codec"], "h264");
                        saw_encoder = true;
                    }
                }
                Some(n) = rtp_rx.recv() => {
                    rtp_bytes += n;
                }
                _ = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
        assert!(saw_encoder, "expected remote_desktop.data.encoder message");
        assert!(rtp_bytes > 0, "expected real H.264 RTP packet payload on browser on_track");

        // Send keyboard & pointer over DataChannels and assert KvmDriver::send_hid receives them
        dc_keyboard
            .send_text(
                serde_json::to_string(&json!({
                    "type": "remote_desktop.data.keyboard",
                    "protocolVersion": 2,
                    "sessionId": sid,
                    "sequence": 1,
                    "layoutRevision": 1,
                    "inputEpoch": 1,
                    "kind": "key_down",
                    "code": "KeyA",
                    "key": "a",
                    "repeat": false,
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        dc_pointer
            .send_text(
                serde_json::to_string(&json!({
                    "type": "remote_desktop.data.pointer",
                    "protocolVersion": 2,
                    "sessionId": sid,
                    "sequence": 2,
                    "layoutRevision": 1,
                    "inputEpoch": 1,
                    "kind": "button_click",
                    "button": "left",
                    "x": 0.5,
                    "y": 0.5,
                }))
                .unwrap(),
            )
            .await
            .unwrap();

        let hid_deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < hid_deadline {
            if hid_log.lock().unwrap().len() >= 3 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        {
            let recorded = hid_log.lock().unwrap();
            assert!(
                recorded.iter().any(|c| matches!(c, KvmHidCommand::Key { key, .. } if key == "KeyA")),
                "expected KeyA forwarded via DataChannel, got {recorded:?}"
            );
            assert!(
                recorded.iter().any(|c| matches!(c, KvmHidCommand::MouseButton { button, .. } if button == "left")),
                "expected MouseButton forwarded via DataChannel, got {recorded:?}"
            );
        }

        // Stop session and assert clean terminal + no leaked video viewers
        assert!(bridge.dispatch_command(
            REMOTE_DESKTOP_MSG_STOP,
            &json!({
                "type": REMOTE_DESKTOP_MSG_STOP,
                "requestId": req_id,
                "sessionId": sid,
                "capability": cap,
            }),
            &out_tx,
            &auth_rx,
        ));
        let mut saw_terminal = false;
        let stop_deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < stop_deadline && !saw_terminal {
            if let Ok(Some(msg)) = tokio::time::timeout(Duration::from_millis(250), out_rx.recv()).await {
                if msg.get("type").and_then(|v| v.as_str()) == Some(REMOTE_DESKTOP_MSG_TERMINAL) {
                    assert_eq!(msg["reason"], REMOTE_DESKTOP_TERMINAL_STOPPED_BY_CONTROLLER);
                    saw_terminal = true;
                }
            }
        }
        assert!(saw_terminal, "expected terminal message on STOP");
        assert!(!kvm.has_active_viewers(), "stopped session must release video viewer");
        let _ = browser_pc.close().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn composite_bridge_forwards_attach_kvm_plugin_and_advertises_webrtc_caps_within_limit() {
        use crate::extension::{CompositeRemoteDesktopBridge, NoopEdgeExtension};

        assert_eq!(DEFAULT_KVM_FPS, KVM_LIMIT_MAX_FPS);

        // 1. Full KVM (H.264 + HID) wrapped in CompositeRemoteDesktopBridge advertises all
        // canonical remote.desktop.* KVM WebRTC capabilities within MAX_AUTH_CAPABILITIES (32).
        let dir = std::env::temp_dir().join(format!("kvm_rd_composite_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let hid_log = Arc::new(StdMutex::new(Vec::new()));
        let driver = Arc::new(LoopbackKvmDriver {
            has_hid: true,
            has_h264: true,
            hid_log,
        });
        let kvm = Arc::new(KvmPlugin::from_driver(driver));
        kvm.probe_capabilities().await;
        kvm.video_controller()
            .set_encoder_caps_for_test(FfmpegCapabilities {
                ffmpeg_bin: None,
                selected_h264: Some(KvmEncoderBackend::NativeV4l2m2m),
                available_h264_encoders: vec![KvmEncoderBackend::NativeV4l2m2m],
                vaapi_device: None,
                v4l2_m2m_device: Some("/dev/video0".into()),
                hw_mjpeg_decoders: Vec::new(),
            });

        let inner_bridge: Arc<dyn RemoteDesktopBridge> = Arc::new(EdgeRemoteDesktopBridge::new(
            test_cfg(&dir),
            Arc::new(Mutex::new(test_cred())),
        ));
        let composite =
            CompositeRemoteDesktopBridge::new(inner_bridge, Arc::new(NoopEdgeExtension));
        composite.attach_kvm_plugin(Arc::clone(&kvm));

        let advertised = build_advertised_capabilities_with_kvm(&composite, Some(&kvm));
        assert!(
            advertised.len() <= MAX_AUTH_CAPABILITIES,
            "advertised capability count {} exceeds {MAX_AUTH_CAPABILITIES}: {advertised:?}",
            advertised.len()
        );
        for required in [
            REMOTE_DESKTOP_SESSION_CAPABILITY,
            REMOTE_DESKTOP_PLATFORM_LINUX,
            REMOTE_DESKTOP_CAPTURE_KVM,
            REMOTE_DESKTOP_ENCODER_H264,
            REMOTE_DESKTOP_ADAPTER_INPUT,
        ] {
            assert!(
                advertised.iter().any(|c| c == required),
                "missing expected capability {required} in {advertised:?}"
            );
        }

        // status_payload omits kvmTargetOs when ui_bridge cache is empty.
        let sess = ActiveKvmSession::new(
            "sess_kvm_meta".into(),
            "req_kvm_meta".into(),
            "A".repeat(43),
            "view".into(),
            0,
            Vec::new(),
            None,
        );
        let status = sess.status_payload(&kvm, Some("preparing"));
        assert!(
            status.get("kvmTargetOs").is_none(),
            "expected kvmTargetOs omitted when uncached, got {status}"
        );
        assert_eq!(status["qualityPreference"], json!(true));
        assert_eq!(status["qualityUltra"], json!(true));
        assert_eq!(status["qualityFpsUncapped"], json!(true));

        assert_eq!(KVM_LIMIT_MAX_FPS, 240);
        assert_eq!(DEFAULT_KVM_FPS, 240);

        let uncapped = json!({ "maxFps": 0, "maxBitrateBps": 0, "maxHeight": 0 });
        assert_eq!(
            parse_quality_preference_update(uncapped.as_object().unwrap()),
            (Some(240), None, None)
        );
        let capped = json!({ "maxFps": 15, "maxBitrateBps": 4_000_000, "maxHeight": 1080 });
        assert_eq!(
            parse_quality_preference_update(capped.as_object().unwrap()),
            (Some(15), Some(1080), Some(4_000))
        );
        for fps in [60u64, 120, 240] {
            let p = json!({ "maxFps": fps });
            assert_eq!(
                parse_quality_preference_update(p.as_object().unwrap()),
                (Some(fps), None, None)
            );
        }
        let min_nonzero = json!({ "maxFps": 480, "maxBitrateBps": 10_000 });
        assert_eq!(
            parse_quality_preference_update(min_nonzero.as_object().unwrap()),
            (Some(KVM_LIMIT_MAX_FPS), None, Some(KVM_LIMIT_MIN_BITRATE_KBPS))
        );

        // 2. Non-H.264 KVM host wrapped in CompositeRemoteDesktopBridge stays silent on RD KVM caps.
        let mjpeg_dir =
            std::env::temp_dir().join(format!("kvm_rd_composite_mjpeg_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&mjpeg_dir).unwrap();
        let mjpeg_kvm = Arc::new(KvmPlugin::from_driver(Arc::new(LoopbackKvmDriver {
            has_hid: true,
            has_h264: false,
            hid_log: Arc::new(StdMutex::new(Vec::new())),
        })));
        mjpeg_kvm
            .video_controller()
            .set_encoder_caps_for_test(FfmpegCapabilities::default());
        mjpeg_kvm.probe_capabilities().await;
        let inner_mjpeg: Arc<dyn RemoteDesktopBridge> = Arc::new(EdgeRemoteDesktopBridge::new(
            test_cfg(&mjpeg_dir),
            Arc::new(Mutex::new(test_cred())),
        ));
        let composite_mjpeg =
            CompositeRemoteDesktopBridge::new(inner_mjpeg, Arc::new(NoopEdgeExtension));
        composite_mjpeg.attach_kvm_plugin(Arc::clone(&mjpeg_kvm));
        let mjpeg_caps =
            build_advertised_capabilities_with_kvm(&composite_mjpeg, Some(&mjpeg_kvm));
        assert!(
            !mjpeg_caps.iter().any(|c| c == REMOTE_DESKTOP_CAPTURE_KVM),
            "MJPEG-only KVM host must not advertise {REMOTE_DESKTOP_CAPTURE_KVM}: {mjpeg_caps:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&mjpeg_dir);
    }

    #[test]
    fn measured_window_metrics_and_quality_msg_match_schema_and_idle_zero() {
        assert_eq!(
            compute_measured_window_metrics(45, 250_000, Duration::from_secs(1)),
            (45, 2_000)
        );
        assert_eq!(
            compute_measured_window_metrics(60, 500_000, Duration::from_secs(2)),
            (30, 2_000)
        );
        assert_eq!(
            compute_measured_window_metrics(0, 0, Duration::from_secs(1)),
            (0, 0)
        );
        assert_eq!(
            compute_measured_window_metrics(10, 100_000, Duration::ZERO),
            (0, 0)
        );
        // Sub-100kbps real measurement must not be inflated to 100_000 bps.
        assert_eq!(
            compute_measured_window_metrics(2, 2_500, Duration::from_secs(1)),
            (2, 20)
        );

        let expected_keys: std::collections::BTreeSet<&str> = [
            "type",
            "protocolVersion",
            "sessionId",
            "sequence",
            "preset",
            "encoderClass",
            "width",
            "height",
            "fps",
            "bitrateBps",
            "droppedFrames",
            "rttMs",
        ]
        .into_iter()
        .collect();

        let active = build_quality_msg("sess-1", 7, 1920, 1080, 45, 2_000, true, 3);
        let active_obj = active.as_object().unwrap();
        let active_keys: std::collections::BTreeSet<&str> =
            active_obj.keys().map(String::as_str).collect();
        assert_eq!(active_keys, expected_keys);
        assert_eq!(active["type"], json!("remote_desktop.data.quality"));
        assert_eq!(active["preset"], json!("1080p30"));
        assert_eq!(active["encoderClass"], json!("hardware"));
        assert_eq!(active["fps"], json!(45));
        assert_eq!(active["bitrateBps"], json!(2_000_000));
        assert_eq!(active["droppedFrames"], json!(3));
        assert_eq!(active["rttMs"], json!(0));

        let idle = build_quality_msg("sess-1", 8, 1920, 1080, 0, 0, true, 3);
        let idle_obj = idle.as_object().unwrap();
        let idle_keys: std::collections::BTreeSet<&str> =
            idle_obj.keys().map(String::as_str).collect();
        assert_eq!(idle_keys, expected_keys);
        assert_eq!(idle["preset"], json!("1080p15"));
        assert_eq!(idle["fps"], json!(0));
        assert_eq!(idle["bitrateBps"], json!(0));

        let low = build_quality_msg("sess-1", 9, 1920, 1080, 2, 20, true, 3);
        assert_eq!(low["fps"], json!(2));
        assert_eq!(low["bitrateBps"], json!(20_000));
    }

    #[tokio::test]
    async fn mark_data_channel_open_is_idempotent_and_enables_input_when_all_three_open() {
        let kvm = Arc::new(KvmPlugin::from_driver(Arc::new(LoopbackKvmDriver {
            has_hid: true,
            has_h264: true,
            hid_log: Arc::new(StdMutex::new(Vec::new())),
        })));
        kvm.probe_capabilities().await;
        let sess = Arc::new(ActiveKvmSession::new(
            "sess-dc-race".to_string(),
            "req-dc-race".to_string(),
            REMOTE_DESKTOP_SESSION_CAPABILITY.to_string(),
            "control".to_string(),
            1,
            Vec::new(),
            None,
        ));
        sess.peer_connected.store(true, Ordering::Release);
        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        let (ready_tx, ready_rx) = watch::channel(false);

        // 1. Control opens first: emits 1 status, bumps data_seq once for topology, signals ready_tx.
        assert!(mark_data_channel_open(&kvm, &sess, &ev_tx, None, RD_CHANNEL_CONTROL, &ready_tx).await);
        assert!(*ready_rx.borrow());
        assert!(!sess.data_channels_ready.load(Ordering::Acquire));
        let seq_after_ctrl = sess.data_seq.load(Ordering::Acquire);
        let ev1 = ev_rx.try_recv().expect("expected status after control open");
        assert!(ev_rx.try_recv().is_err());
        let st1: Value = match ev1 {
            WorkerEvent::Line(line) => serde_json::from_str(&line).unwrap(),
            other => panic!("expected WorkerEvent::Line, got {other:?}"),
        };
        assert_eq!(st1["dataChannelsReady"], json!(false));
        assert_eq!(st1["inputEnabled"], json!(false));

        // 2. Duplicate control open is a no-op (no extra topology seq bump or status event).
        assert!(!mark_data_channel_open(&kvm, &sess, &ev_tx, None, RD_CHANNEL_CONTROL, &ready_tx).await);
        assert_eq!(sess.data_seq.load(Ordering::Acquire), seq_after_ctrl);
        assert!(ev_rx.try_recv().is_err());

        // 3. Keyboard opens: still waiting for pointer.
        assert!(mark_data_channel_open(&kvm, &sess, &ev_tx, None, RD_CHANNEL_KEYBOARD, &ready_tx).await);
        assert!(!sess.data_channels_ready.load(Ordering::Acquire));
        let _ev2 = ev_rx.try_recv().expect("expected status after keyboard open");
        assert!(ev_rx.try_recv().is_err());

        // 4. Pointer opens: all 3 ready -> dataChannelsReady=true, still awaiting frame_presented.
        assert!(mark_data_channel_open(&kvm, &sess, &ev_tx, None, RD_CHANNEL_POINTER, &ready_tx).await);
        assert!(sess.data_channels_ready.load(Ordering::Acquire));
        let ev3 = ev_rx.try_recv().expect("expected status after pointer open");
        assert!(ev_rx.try_recv().is_err());
        let st3: Value = match ev3 {
            WorkerEvent::Line(line) => serde_json::from_str(&line).unwrap(),
            other => panic!("expected WorkerEvent::Line, got {other:?}"),
        };
        assert_eq!(st3["dataChannelsReady"], json!(true));
        assert_eq!(st3["firstFramePresented"], json!(false));
        assert_eq!(st3["inputEnabled"], json!(false));
        assert_eq!(st3["inputBlocked"], json!("awaiting_frame"));

        // 5. Re-marking any channel keeps state intact without duplicate events.
        assert!(!mark_data_channel_open(&kvm, &sess, &ev_tx, None, RD_CHANNEL_POINTER, &ready_tx).await);
        assert!(sess.data_channels_ready.load(Ordering::Acquire));
        assert_eq!(sess.data_seq.load(Ordering::Acquire), seq_after_ctrl);
        assert!(ev_rx.try_recv().is_err());

        // 6. Media starting without browser frame_presented keeps firstFramePresented=false.
        sess.media_started.store(true, Ordering::Release);
        let st_media = sess.status_payload(&kvm, None);
        assert_eq!(st_media["mediaStarted"], json!(true));
        assert_eq!(st_media["firstFramePresented"], json!(false));
        assert_eq!(st_media["inputEnabled"], json!(false));
        assert_eq!(st_media["inputBlocked"], json!("awaiting_frame"));
    }

    #[tokio::test]
    async fn frame_presented_emits_status_unconditionally_and_topology_dedups_same_dims() {
        let kvm = Arc::new(KvmPlugin::from_driver(Arc::new(LoopbackKvmDriver {
            has_hid: true,
            has_h264: true,
            hid_log: Arc::new(StdMutex::new(Vec::new())),
        })));
        kvm.probe_capabilities().await;
        let sess = Arc::new(ActiveKvmSession::new(
            "sess-fp".to_string(),
            "req-fp".to_string(),
            REMOTE_DESKTOP_SESSION_CAPABILITY.to_string(),
            "control".to_string(),
            1,
            Vec::new(),
            None,
        ));
        sess.peer_connected.store(true, Ordering::Release);
        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        let (ready_tx, _ready_rx) = watch::channel(false);

        assert!(mark_data_channel_open(&kvm, &sess, &ev_tx, None, RD_CHANNEL_CONTROL, &ready_tx).await);
        assert!(mark_data_channel_open(&kvm, &sess, &ev_tx, None, RD_CHANNEL_KEYBOARD, &ready_tx).await);
        assert!(mark_data_channel_open(&kvm, &sess, &ev_tx, None, RD_CHANNEL_POINTER, &ready_tx).await);
        while ev_rx.try_recv().is_ok() {}

        // Initial control open already recorded fallback (1920, 1080) at layoutRevision 1:
        // same dimensions must NOT emit a duplicate topology.
        assert_eq!(sess.prepare_display_topology(1920, 1080), None);
        assert_eq!(sess.layout_revision.load(Ordering::Acquire), 1);

        // Sending frame_presented enables input and unconditionally emits STATUS every time.
        let fp_msg = DataChannelMessage {
            is_string: true,
            data: Bytes::from(
                serde_json::to_vec(&json!({
                    "type": "remote_desktop.data.control",
                    "protocolVersion": REMOTE_DESKTOP_PROTOCOL_VERSION,
                    "sessionId": "sess-fp",
                    "sequence": 1,
                    "kind": "frame_presented",
                }))
                .unwrap(),
            ),
        };
        for attempt in 0..2 {
            handle_data_channel_message(&kvm, &sess, &ev_tx, RD_CHANNEL_CONTROL, &fp_msg).await;
            let ev = ev_rx
                .try_recv()
                .unwrap_or_else(|_| panic!("expected STATUS on frame_presented attempt {attempt}"));
            assert!(ev_rx.try_recv().is_err());
            let st: Value = match ev {
                WorkerEvent::Line(line) => serde_json::from_str(&line).unwrap(),
                other => panic!("expected WorkerEvent::Line, got {other:?}"),
            };
            assert_eq!(st["firstFramePresented"], json!(true));
            assert_eq!(st["inputEnabled"], json!(true));
            assert!(st.get("inputBlocked").is_none());
        }

        // Genuine resolution change bumps layoutRevision and resets firstFramePresented=false.
        assert_eq!(sess.prepare_display_topology(1280, 720), Some(2));
        assert!(!sess.first_frame_presented.load(Ordering::Acquire));
        let st_res = sess.status_payload(&kvm, None);
        assert_eq!(st_res["layoutRevision"], json!(2));
        assert_eq!(st_res["inputEnabled"], json!(false));
        assert_eq!(st_res["inputBlocked"], json!("awaiting_frame"));
        // Same 1280x720 again does not bump or reset.
        sess.first_frame_presented.store(true, Ordering::Release);
        assert_eq!(sess.prepare_display_topology(1280, 720), None);
        assert!(sess.first_frame_presented.load(Ordering::Acquire));
        // Switching back to 1920x1080 bumps to 3 and resets firstFramePresented=false.
        assert_eq!(sess.prepare_display_topology(1920, 1080), Some(3));
        assert!(!sess.first_frame_presented.load(Ordering::Acquire));
    }

    struct WakeMockDriver {
        allow_mouse_rel: bool,
        events: Arc<StdMutex<Vec<String>>>,
    }

    impl KvmDriver for WakeMockDriver {
        fn driver_id(&self) -> &'static str {
            "wake_mock"
        }
        fn backend_id(&self) -> String {
            "wake_mock".to_string()
        }
        fn has_explicit_configuration(&self) -> bool {
            true
        }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            Box::pin(async {
                KvmProbeResult {
                    available: true,
                    backend: Some("wake_mock".to_string()),
                    video_mjpeg: true,
                    video_h264: true,
                    hid: true,
                    msd: false,
                    msd_non_otg: false,
                    atx: false,
                    diagnostic_error: None,
                    diagnostics: None,
                }
            })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            Box::pin(async {
                Ok(KvmCapturedFrame {
                    jpeg_bytes: vec![0xff, 0xd8, 0xff, 0xd9],
                    width: Some(1280),
                    height: Some(720),
                })
            })
        }
        fn start_stream(
            &self,
            _frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            mut stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async move {
                let _ = stop_rx.changed().await;
                Ok(())
            })
        }
        fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            let allow_rel = self.allow_mouse_rel;
            let events = Arc::clone(&self.events);
            Box::pin(async move {
                match cmd {
                    KvmHidCommand::MouseMoveRel { dx, dy } => {
                        if !allow_rel {
                            return Err(KvmError::new("unsupported", "no mouse_rel gadget"));
                        }
                        events.lock().unwrap().push(format!("rel:{dx},{dy}"));
                        Ok(())
                    }
                    KvmHidCommand::Key { key, action } => {
                        events.lock().unwrap().push(format!("key:{key}:{action:?}"));
                        Ok(())
                    }
                    other => {
                        events.lock().unwrap().push(format!("other:{other:?}"));
                        Ok(())
                    }
                }
            })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    #[test]
    fn is_nv12_y_plane_black_distinguishes_screen_off_from_dark_desktop() {
        use super::super::v4l2_m2m::is_nv12_y_plane_black;

        let (w, h) = (320u32, 180u32);
        let len = (w * h) as usize;

        // Full Range pure black (Y=0)
        assert!(is_nv12_y_plane_black(&vec![0u8; len], w, h));

        // Limited Range black (Y=16) with minor compression noise <= 20
        let mut limited = vec![16u8; len];
        for (i, px) in limited.iter_mut().enumerate() {
            *px = 16 + (i % 5) as u8;
        }
        assert!(is_nv12_y_plane_black(&limited, w, h));

        // Dark desktop: Y=18 background with bright UI/text pixel at a sampled interior grid point
        let mut dark_desktop = vec![18u8; len];
        let sample_y = (((7 * 2 + 1) * h as usize) / 32).min(h as usize - 1);
        let sample_x = (((8 * 2 + 1) * w as usize) / 32).min(w as usize - 1);
        dark_desktop[sample_y * w as usize + sample_x] = 80;
        assert!(!is_nv12_y_plane_black(&dark_desktop, w, h));

        // Normal bright frame
        assert!(!is_nv12_y_plane_black(&vec![128u8; len], w, h));

        // Empty / invalid buffers
        assert!(!is_nv12_y_plane_black(&[], w, h));
        assert!(!is_nv12_y_plane_black(&vec![0u8; 10], w, h));
        assert!(!is_nv12_y_plane_black(&vec![0u8; len], 0, h));
        assert!(!is_nv12_y_plane_black(&vec![0u8; len], w, 0));
    }

    #[tokio::test]
    async fn wake_display_once_prefers_mouse_rel_and_falls_back_to_shift_tap() {
        // 1. Supports relative mouse -> +2,0 then -2,0 with zero keyboard events.
        let ev_rel = Arc::new(StdMutex::new(Vec::new()));
        let kvm_rel = Arc::new(KvmPlugin::from_driver(Arc::new(WakeMockDriver {
            allow_mouse_rel: true,
            events: Arc::clone(&ev_rel),
        })));
        kvm_rel.probe_capabilities().await;
        assert_eq!(wake_display_once(&kvm_rel).await, "mouse_rel");
        assert_eq!(*ev_rel.lock().unwrap(), vec!["rel:2,0", "rel:-2,0"]);
        let (keys, btns) = kvm_rel.hid_controller().pressed_state().await;
        assert!(keys.is_empty() && btns.is_empty());

        // 2. Rejects relative mouse -> falls back to single ShiftLeft Click (Pressed + Released).
        let ev_fb = Arc::new(StdMutex::new(Vec::new()));
        let kvm_fb = Arc::new(KvmPlugin::from_driver(Arc::new(WakeMockDriver {
            allow_mouse_rel: false,
            events: Arc::clone(&ev_fb),
        })));
        kvm_fb.probe_capabilities().await;
        assert_eq!(wake_display_once(&kvm_fb).await, "shift_tap");
        assert_eq!(
            *ev_fb.lock().unwrap(),
            vec!["key:ShiftLeft:Pressed", "key:ShiftLeft:Released"]
        );
        let (keys, btns) = kvm_fb.hid_controller().pressed_state().await;
        assert!(keys.is_empty() && btns.is_empty());
    }

    #[tokio::test]
    async fn auto_wake_guard_only_fires_once_on_control_mode_black_first_frame() {
        // 1. View mode with pure-black first frame -> never injects HID.
        let ev_view = Arc::new(StdMutex::new(Vec::new()));
        let kvm_view = Arc::new(KvmPlugin::from_driver(Arc::new(WakeMockDriver {
            allow_mouse_rel: true,
            events: Arc::clone(&ev_view),
        })));
        kvm_view.probe_capabilities().await;
        let sess_view = Arc::new(ActiveKvmSession::new(
            "sess-wake-view".to_string(),
            "req-wake-view".to_string(),
            REMOTE_DESKTOP_SESSION_CAPABILITY.to_string(),
            "view".to_string(),
            0,
            Vec::new(),
            None,
        ));
        assert!(!maybe_trigger_auto_wake_on_first_frame(&kvm_view, &sess_view, Some(true)).await);
        assert!(sess_view.auto_wake_attempted.load(Ordering::Acquire));
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(ev_view.lock().unwrap().is_empty());

        // 2. Control mode with black first frame -> fires exactly once, ignores subsequent black frames.
        let ev_ctrl = Arc::new(StdMutex::new(Vec::new()));
        let kvm_ctrl = Arc::new(KvmPlugin::from_driver(Arc::new(WakeMockDriver {
            allow_mouse_rel: true,
            events: Arc::clone(&ev_ctrl),
        })));
        kvm_ctrl.probe_capabilities().await;
        let sess_ctrl = Arc::new(ActiveKvmSession::new(
            "sess-wake-ctrl".to_string(),
            "req-wake-ctrl".to_string(),
            REMOTE_DESKTOP_SESSION_CAPABILITY.to_string(),
            "control".to_string(),
            1,
            Vec::new(),
            None,
        ));
        assert!(maybe_trigger_auto_wake_on_first_frame(&kvm_ctrl, &sess_ctrl, Some(true)).await);
        assert!(!maybe_trigger_auto_wake_on_first_frame(&kvm_ctrl, &sess_ctrl, Some(true)).await);
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert_eq!(*ev_ctrl.lock().unwrap(), vec!["rel:2,0", "rel:-2,0"]);

        // 3. Control mode with non-black first frame -> locks out wake even if later frames turn black.
        let ev_nonblack = Arc::new(StdMutex::new(Vec::new()));
        let kvm_nonblack = Arc::new(KvmPlugin::from_driver(Arc::new(WakeMockDriver {
            allow_mouse_rel: true,
            events: Arc::clone(&ev_nonblack),
        })));
        kvm_nonblack.probe_capabilities().await;
        let sess_nonblack = Arc::new(ActiveKvmSession::new(
            "sess-wake-nb".to_string(),
            "req-wake-nb".to_string(),
            REMOTE_DESKTOP_SESSION_CAPABILITY.to_string(),
            "control".to_string(),
            1,
            Vec::new(),
            None,
        ));
        assert!(!maybe_trigger_auto_wake_on_first_frame(&kvm_nonblack, &sess_nonblack, Some(false)).await);
        assert!(sess_nonblack.auto_wake_attempted.load(Ordering::Acquire));
        assert!(!maybe_trigger_auto_wake_on_first_frame(&kvm_nonblack, &sess_nonblack, Some(true)).await);
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(ev_nonblack.lock().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kvm_unlock_status_rejections_and_pure_hid_typing() {
        use crate::remote_desktop::ipc::{
            clear_macos_unlock_secret, store_macos_unlock_secret,
        };

        let unlock_dir = std::env::temp_dir().join(format!(
            "kvm_unlock_test_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&unlock_dir).unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&unlock_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        }

        let events = Arc::new(StdMutex::new(Vec::new()));
        let kvm = Arc::new(KvmPlugin::from_driver(Arc::new(WakeMockDriver {
            allow_mouse_rel: true,
            events: Arc::clone(&events),
        })));
        kvm.probe_capabilities().await;

        let launcher_no_dir = KvmWorkerLauncher::new(Arc::clone(&kvm));
        assert!(!launcher_no_dir
            .runtime_capabilities()
            .contains(&REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY.to_string()));
        let launcher_with_dir =
            KvmWorkerLauncher::new(Arc::clone(&kvm)).with_unlock_secret_dir(unlock_dir.clone());
        let advertised = launcher_with_dir.runtime_capabilities();
        assert!(advertised.contains(&REMOTE_DESKTOP_AUTO_UNLOCK_CAPABILITY.to_string()));
        assert!(advertised.len() <= 24);

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let make_msg = |text: String| DataChannelMessage {
            is_string: true,
            data: Bytes::from(text),
        };

        // 1. STATUS reports unlockAvailable=false before secret is stored.
        let sess_view = Arc::new(
            ActiveKvmSession::new(
                "sess-unlock-1".to_string(),
                "req-unlock-1".to_string(),
                REMOTE_DESKTOP_SESSION_CAPABILITY.to_string(),
                "view".to_string(),
                0,
                Vec::new(),
                None,
            )
            .with_unlock_secret_dir(Some(unlock_dir.clone())),
        );
        assert_eq!(sess_view.status_payload(&kvm, None)["unlockAvailable"], json!(false));

        // 2. View mode unlock request is rejected with not_permitted.
        let unlock_view_msg = make_msg(
            json!({
                "type": "remote_desktop.data.control",
                "sessionId": "sess-unlock-1",
                "inputEpoch": 0,
                "kind": "unlock",
            })
            .to_string(),
        );
        handle_data_channel_message(&kvm, &sess_view, &event_tx, RD_CHANNEL_CONTROL, &unlock_view_msg).await;
        {
            let msgs = sess_view.sent_control_msgs.lock().unwrap();
            assert_eq!(msgs.len(), 1);
            assert_eq!(msgs[0]["type"], "remote_desktop.data.control_rejected");
            assert_eq!(msgs[0]["kind"], "unlock");
            assert_eq!(msgs[0]["reason"], "not_permitted");
        }
        assert!(events.lock().unwrap().is_empty());
        assert!(sess_view.status_payload(&kvm, None).get("autoUnlockSucceeded").is_none());
        assert!(event_rx.try_recv().is_err());

        // 3. Control mode without stored secret is rejected with unlock_unavailable.
        let sess_ctrl = Arc::new(
            ActiveKvmSession::new(
                "sess-unlock-2".to_string(),
                "req-unlock-2".to_string(),
                REMOTE_DESKTOP_SESSION_CAPABILITY.to_string(),
                "control".to_string(),
                1,
                Vec::new(),
                None,
            )
            .with_unlock_secret_dir(Some(unlock_dir.clone())),
        );
        let unlock_ctrl_msg = make_msg(
            json!({
                "type": "remote_desktop.data.control",
                "sessionId": "sess-unlock-2",
                "sequence": 7,
                "inputEpoch": 1,
                "kind": "unlock",
            })
            .to_string(),
        );
        handle_data_channel_message(&kvm, &sess_ctrl, &event_tx, RD_CHANNEL_CONTROL, &unlock_ctrl_msg).await;
        {
            let msgs = sess_ctrl.sent_control_msgs.lock().unwrap();
            assert_eq!(msgs.len(), 1);
            assert_eq!(msgs[0]["type"], "remote_desktop.data.control_rejected");
            assert_eq!(msgs[0]["kind"], "unlock");
            assert_eq!(msgs[0]["reason"], "unlock_unavailable");
        }
        assert!(events.lock().unwrap().is_empty());
        assert!(sess_ctrl.status_payload(&kvm, None).get("autoUnlockSucceeded").is_none());
        assert!(event_rx.try_recv().is_err());

        // 4. Non-ASCII secret is rejected cleanly before typing anything.
        assert!(store_macos_unlock_secret(&unlock_dir, "密码"));
        sess_ctrl.sent_control_msgs.lock().unwrap().clear();
        handle_data_channel_message(&kvm, &sess_ctrl, &event_tx, RD_CHANNEL_CONTROL, &unlock_ctrl_msg).await;
        {
            let msgs = sess_ctrl.sent_control_msgs.lock().unwrap();
            assert_eq!(msgs.len(), 1);
            assert_eq!(msgs[0]["type"], "remote_desktop.data.control_rejected");
            assert_eq!(msgs[0]["reason"], "unlock_unavailable");
        }
        assert!(events.lock().unwrap().is_empty());
        assert!(sess_ctrl.status_payload(&kvm, None).get("autoUnlockSucceeded").is_none());
        assert!(event_rx.try_recv().is_err());

        // 5. Store secret with uppercase, lowercase, digit, and shifted symbols.
        let test_secret = "Ab1!~";
        assert!(store_macos_unlock_secret(&unlock_dir, test_secret));
        let status = sess_ctrl.status_payload(&kvm, None);
        assert_eq!(status["unlockAvailable"], json!(true));
        assert!(!status.to_string().contains(test_secret));

        // 6. Control mode with valid secret acks and types ShiftLeft tap + secret + Enter.
        //    A second immediate request while in flight is rejected with rate_limited.
        sess_ctrl.sent_control_msgs.lock().unwrap().clear();
        handle_data_channel_message(&kvm, &sess_ctrl, &event_tx, RD_CHANNEL_CONTROL, &unlock_ctrl_msg).await;
        handle_data_channel_message(&kvm, &sess_ctrl, &event_tx, RD_CHANNEL_CONTROL, &unlock_ctrl_msg).await;
        {
            let msgs = sess_ctrl.sent_control_msgs.lock().unwrap();
            assert_eq!(msgs.len(), 2);
            assert_eq!(msgs[0]["kind"], "input_ack");
            assert_eq!(msgs[0]["acknowledgedSequence"], json!(7));
            assert_eq!(msgs[1]["type"], "remote_desktop.data.control_rejected");
            assert_eq!(msgs[1]["kind"], "unlock");
            assert_eq!(msgs[1]["reason"], "rate_limited");
        }

        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if !sess_ctrl.unlock_in_flight.load(Ordering::Acquire) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .expect("unlock typing task should complete");

        let expected = vec![
            // Initial harmless wake ShiftLeft tap
            "key:ShiftLeft:Pressed",
            "key:ShiftLeft:Released",
            // 'A' -> ShiftLeft + KeyA
            "key:ShiftLeft:Pressed",
            "key:KeyA:Pressed",
            "key:KeyA:Released",
            "key:ShiftLeft:Released",
            // 'b' -> KeyB
            "key:KeyB:Pressed",
            "key:KeyB:Released",
            // '1' -> Digit1
            "key:Digit1:Pressed",
            "key:Digit1:Released",
            // '!' -> ShiftLeft + Digit1
            "key:ShiftLeft:Pressed",
            "key:Digit1:Pressed",
            "key:Digit1:Released",
            "key:ShiftLeft:Released",
            // '~' -> ShiftLeft + Backquote
            "key:ShiftLeft:Pressed",
            "key:Backquote:Pressed",
            "key:Backquote:Released",
            "key:ShiftLeft:Released",
            // Final Enter tap
            "key:Enter:Pressed",
            "key:Enter:Released",
        ];
        assert_eq!(*events.lock().unwrap(), expected);

        let (keys, btns) = kvm.hid_controller().pressed_state().await;
        assert!(keys.is_empty() && btns.is_empty());

        // 6b. Successful unlock emitted a STATUS frame with autoUnlockSucceeded=true and no secret.
        let mut emitted_auto_unlock = false;
        while let Ok(WorkerEvent::Line(line)) = event_rx.try_recv() {
            assert!(!line.contains(test_secret));
            if let Ok(val) = serde_json::from_str::<Value>(&line) {
                if val.get("type").and_then(|v| v.as_str()) == Some(REMOTE_DESKTOP_MSG_STATUS)
                    && val.get("autoUnlockSucceeded") == Some(&json!(true))
                {
                    emitted_auto_unlock = true;
                }
            }
        }
        assert!(emitted_auto_unlock, "successful KVM unlock must emit STATUS with autoUnlockSucceeded=true");
        assert_eq!(sess_ctrl.status_payload(&kvm, None)["autoUnlockSucceeded"], json!(true));

        // 7. Clearing secret flips STATUS back to unlockAvailable=false.
        assert!(clear_macos_unlock_secret(&unlock_dir));
        assert_eq!(sess_ctrl.status_payload(&kvm, None)["unlockAvailable"], json!(false));

        // 8. Aborted unlock (stop_rx set before typing completes) must NOT set autoUnlockSucceeded.
        assert!(store_macos_unlock_secret(&unlock_dir, test_secret));
        let events_before_abort = events.lock().unwrap().len();
        let sess_aborted = Arc::new(
            ActiveKvmSession::new(
                "sess-unlock-abort".to_string(),
                "req-unlock-abort".to_string(),
                REMOTE_DESKTOP_SESSION_CAPABILITY.to_string(),
                "control".to_string(),
                1,
                Vec::new(),
                None,
            )
            .with_unlock_secret_dir(Some(unlock_dir.clone())),
        );
        let unlock_abort_msg = make_msg(
            json!({
                "type": "remote_desktop.data.control",
                "sessionId": "sess-unlock-abort",
                "sequence": 9,
                "inputEpoch": 1,
                "kind": "unlock",
            })
            .to_string(),
        );
        let (abort_tx, mut abort_rx) = mpsc::unbounded_channel();
        sess_aborted.shutdown(&kvm).await;
        handle_data_channel_message(&kvm, &sess_aborted, &abort_tx, RD_CHANNEL_CONTROL, &unlock_abort_msg).await;
        assert!(
            sess_aborted
                .sent_control_msgs
                .lock()
                .unwrap()
                .iter()
                .any(|m| m["type"] == "remote_desktop.data.control_rejected"
                    && m["kind"] == "unlock"
                    && m["reason"] == "not_permitted"),
            "unlock request after shutdown must be rejected without spawning or acking"
        );
        assert!(!sess_aborted.unlock_in_flight.load(Ordering::Acquire));
        assert_eq!(events.lock().unwrap().len(), events_before_abort);
        assert!(sess_aborted.status_payload(&kvm, None).get("autoUnlockSucceeded").is_none());
        while let Ok(WorkerEvent::Line(line)) = abort_rx.try_recv() {
            if let Ok(val) = serde_json::from_str::<Value>(&line) {
                assert!(val.get("autoUnlockSucceeded").is_none());
            }
        }
        assert!(clear_macos_unlock_secret(&unlock_dir));

        let _ = std::fs::remove_dir_all(&unlock_dir);
    }

    struct UnlockControlMockDriver {
        events: Arc<StdMutex<Vec<String>>>,
        on_shift_released: Option<Arc<tokio::sync::Notify>>,
        fail_enter: bool,
    }

    impl KvmDriver for UnlockControlMockDriver {
        fn driver_id(&self) -> &'static str {
            "unlock_ctrl_mock"
        }
        fn backend_id(&self) -> String {
            "unlock_ctrl_mock".to_string()
        }
        fn has_explicit_configuration(&self) -> bool {
            true
        }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            Box::pin(async {
                KvmProbeResult {
                    available: true,
                    backend: Some("unlock_ctrl_mock".to_string()),
                    video_mjpeg: true,
                    video_h264: true,
                    hid: true,
                    msd: false,
                    msd_non_otg: false,
                    atx: false,
                    diagnostic_error: None,
                    diagnostics: None,
                }
            })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            Box::pin(async {
                Ok(KvmCapturedFrame {
                    jpeg_bytes: vec![0xff, 0xd8, 0xff, 0xd9],
                    width: Some(1280),
                    height: Some(720),
                })
            })
        }
        fn start_stream(
            &self,
            _frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            mut stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async move {
                let _ = stop_rx.changed().await;
                Ok(())
            })
        }
        fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            let events = Arc::clone(&self.events);
            let on_shift_released = self.on_shift_released.clone();
            let fail_enter = self.fail_enter;
            Box::pin(async move {
                match cmd {
                    KvmHidCommand::Key { key, action } => {
                        if fail_enter && key == "Enter" && action == KvmInputAction::Pressed {
                            events.lock().unwrap().push("key:Enter:Pressed:ERR".to_string());
                            return Err(KvmError::new("hid_failed", "enter tap failed"));
                        }
                        events.lock().unwrap().push(format!("key:{key}:{action:?}"));
                        if key == "ShiftLeft" && action == KvmInputAction::Released {
                            if let Some(notify) = on_shift_released {
                                notify.notify_one();
                            }
                        }
                        Ok(())
                    }
                    other => {
                        events.lock().unwrap().push(format!("other:{other:?}"));
                        Ok(())
                    }
                }
            })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kvm_unlock_revoked_mid_typing_or_enter_failure_never_reports_success() {
        use crate::remote_desktop::ipc::{
            clear_macos_unlock_secret, store_macos_unlock_secret,
        };

        let unlock_dir = std::env::temp_dir().join(format!(
            "kvm_unlock_revoke_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&unlock_dir).unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&unlock_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        assert!(store_macos_unlock_secret(&unlock_dir, "a1"));

        let wait_unlock_done = |sess: Arc<ActiveKvmSession>| async move {
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if !sess.unlock_in_flight.load(Ordering::Acquire) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("unlock task should exit");
        };

        let assert_no_auto_unlock = |kvm: &Arc<KvmPlugin>,
                                     sess: &Arc<ActiveKvmSession>,
                                     rx: &mut mpsc::UnboundedReceiver<WorkerEvent>| {
            assert!(
                sess.status_payload(kvm, None).get("autoUnlockSucceeded").is_none(),
                "revoked or failed unlock must not set autoUnlockSucceeded"
            );
            while let Ok(WorkerEvent::Line(line)) = rx.try_recv() {
                if let Ok(val) = serde_json::from_str::<Value>(&line) {
                    assert!(
                        val.get("autoUnlockSucceeded").is_none(),
                        "revoked or failed unlock must not emit autoUnlockSucceeded"
                    );
                }
            }
        };

        // Case A: demoted control -> view during 150ms wake sleep.
        // Case B: epoch changed 1 -> 2 during 150ms wake sleep.
        // Case C: same-epoch control -> view -> control during 150ms wake sleep.
        for case in ["demote", "epoch_change", "same_epoch_bounce"] {
            let events = Arc::new(StdMutex::new(Vec::new()));
            let notify = Arc::new(tokio::sync::Notify::new());
            let kvm = Arc::new(KvmPlugin::from_driver(Arc::new(UnlockControlMockDriver {
                events: Arc::clone(&events),
                on_shift_released: Some(Arc::clone(&notify)),
                fail_enter: false,
            })));
            kvm.probe_capabilities().await;
            let sess = Arc::new(
                ActiveKvmSession::new(
                    format!("sess-{case}"),
                    format!("req-{case}"),
                    REMOTE_DESKTOP_SESSION_CAPABILITY.to_string(),
                    "control".to_string(),
                    1,
                    Vec::new(),
                    None,
                )
                .with_unlock_secret_dir(Some(unlock_dir.clone())),
            );
            let msg = DataChannelMessage {
                is_string: true,
                data: Bytes::from(
                    json!({
                        "type": "remote_desktop.data.control",
                        "sessionId": format!("sess-{case}"),
                        "sequence": 1,
                        "inputEpoch": 1,
                        "kind": "unlock",
                    })
                    .to_string(),
                ),
            };
            let (tx, mut rx) = mpsc::unbounded_channel();
            handle_data_channel_message(&kvm, &sess, &tx, RD_CHANNEL_CONTROL, &msg).await;
            tokio::time::timeout(Duration::from_secs(2), notify.notified())
                .await
                .expect("wake ShiftLeft should fire");
            match case {
                "demote" => sess.set_control_state("view".to_string(), 1),
                "epoch_change" => sess.set_control_state("control".to_string(), 2),
                "same_epoch_bounce" => {
                    sess.set_control_state("view".to_string(), 1);
                    sess.set_control_state("control".to_string(), 1);
                }
                _ => unreachable!(),
            }
            wait_unlock_done(Arc::clone(&sess)).await;
            assert_eq!(
                *events.lock().unwrap(),
                vec!["key:ShiftLeft:Pressed", "key:ShiftLeft:Released"],
                "case {case}: must stop before typing any secret character or Enter"
            );
            assert_no_auto_unlock(&kvm, &sess, &mut rx);
        }

        // Case D: Enter HID tap failure must not set or emit autoUnlockSucceeded.
        let events_err = Arc::new(StdMutex::new(Vec::new()));
        let kvm_err = Arc::new(KvmPlugin::from_driver(Arc::new(UnlockControlMockDriver {
            events: Arc::clone(&events_err),
            on_shift_released: None,
            fail_enter: true,
        })));
        kvm_err.probe_capabilities().await;
        let sess_err = Arc::new(
            ActiveKvmSession::new(
                "sess-enter-err".to_string(),
                "req-enter-err".to_string(),
                REMOTE_DESKTOP_SESSION_CAPABILITY.to_string(),
                "control".to_string(),
                1,
                Vec::new(),
                None,
            )
            .with_unlock_secret_dir(Some(unlock_dir.clone())),
        );
        let msg_err = DataChannelMessage {
            is_string: true,
            data: Bytes::from(
                json!({
                    "type": "remote_desktop.data.control",
                    "sessionId": "sess-enter-err",
                    "sequence": 2,
                    "inputEpoch": 1,
                    "kind": "unlock",
                })
                .to_string(),
            ),
        };
        let (tx_err, mut rx_err) = mpsc::unbounded_channel();
        handle_data_channel_message(&kvm_err, &sess_err, &tx_err, RD_CHANNEL_CONTROL, &msg_err).await;
        wait_unlock_done(Arc::clone(&sess_err)).await;
        assert!(events_err.lock().unwrap().iter().any(|e| e == "key:Enter:Pressed:ERR"));
        assert_no_auto_unlock(&kvm_err, &sess_err, &mut rx_err);

        assert!(clear_macos_unlock_secret(&unlock_dir));
        let _ = std::fs::remove_dir_all(&unlock_dir);
    }

    fn make_test_h264_sample(tag: u8, keyframe: bool) -> KvmH264Sample {
        KvmH264Sample {
            data: vec![tag],
            keyframe,
            width: Some(1920),
            height: Some(1080),
            fps: 30,
            bitrate_kbps: 2000,
            backend: crate::kvm::encoder::KvmEncoderBackend::NativeV4l2m2m,
            decode_threads: 2,
            dropped_frames: 0,
            timestamp_ms: u64::from(tag),
            likely_black: Some(false),
        }
    }

    fn is_status_worker_event(ev: WorkerEvent) -> bool {
        matches!(
            ev,
            WorkerEvent::Line(line)
                if serde_json::from_str::<Value>(&line)
                    .ok()
                    .and_then(|v| v.get("type").and_then(|t| t.as_str()).map(str::to_string))
                    .as_deref()
                    == Some(REMOTE_DESKTOP_MSG_STATUS)
        )
    }

    #[test]
    fn absorb_sample_backlog_skips_pre_keyframe_only_when_newer_idr_exists() {
        // 1. Without a newer keyframe, every P-frame in the active GOP is preserved in order.
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut pending = VecDeque::new();
        pending.push_back(make_test_h264_sample(1, false));
        tx.send(make_test_h264_sample(2, false)).unwrap();
        tx.send(make_test_h264_sample(3, false)).unwrap();
        assert_eq!(absorb_sample_backlog(&mut rx, &mut pending), 0);
        let tags: Vec<u8> = pending.iter().map(|s| s.data[0]).collect();
        assert_eq!(tags, vec![1, 2, 3]);

        // 2. When a newer IDR arrives, obsolete pre-IDR frames are dropped while trailing P-frames survive.
        tx.send(make_test_h264_sample(10, true)).unwrap();
        tx.send(make_test_h264_sample(11, false)).unwrap();
        tx.send(make_test_h264_sample(20, true)).unwrap();
        tx.send(make_test_h264_sample(21, false)).unwrap();
        assert_eq!(absorb_sample_backlog(&mut rx, &mut pending), 5);
        let tags_after: Vec<u8> = pending.iter().map(|s| s.data[0]).collect();
        assert_eq!(tags_after, vec![20, 21]);
    }

    #[tokio::test]
    async fn reconnect_hello_and_disconnected_reset_reemit_status_and_force_idr() {
        let kvm = Arc::new(KvmPlugin::from_driver(Arc::new(WakeMockDriver {
            allow_mouse_rel: true,
            events: Arc::new(StdMutex::new(Vec::new())),
        })));
        let sess = Arc::new(ActiveKvmSession::new(
            "sess-reconn".to_string(),
            "req-reconn".to_string(),
            REMOTE_DESKTOP_SESSION_CAPABILITY.to_string(),
            "view".to_string(),
            0,
            Vec::new(),
            None,
        ));
        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let (ready_tx, _ready_rx) = watch::channel(false);
        let weak_pc: std::sync::Weak<RTCPeerConnection> = std::sync::Weak::new();

        let hello_msg = DataChannelMessage {
            is_string: true,
            data: Bytes::from(
                json!({
                    "type": "remote_desktop.data.control",
                    "sessionId": "sess-reconn",
                    "kind": "hello",
                })
                .to_string(),
            ),
        };

        // While disconnected, hello must not prematurely emit STATUS.
        handle_data_channel_message(&kvm, &sess, &event_tx, RD_CHANNEL_CONTROL, &hello_msg).await;
        assert!(event_rx.try_recv().is_err());

        // First Connected emits STATUS.
        mark_peer_connected(&kvm, &sess, &event_tx, &weak_pc, &ready_tx).await;
        let first = event_rx.try_recv().expect("expected initial STATUS");
        assert!(is_status_worker_event(first));
        // Duplicate Connected without intervening Disconnected is a no-op.
        mark_peer_connected(&kvm, &sess, &event_tx, &weak_pc, &ready_tx).await;
        assert!(event_rx.try_recv().is_err());

        // While connected, hello reconciles browser state with STATUS.
        handle_data_channel_message(&kvm, &sess, &event_tx, RD_CHANNEL_CONTROL, &hello_msg).await;
        let hello_status = event_rx.try_recv().expect("expected STATUS on hello");
        assert!(is_status_worker_event(hello_status));

        // Simulated Disconnected clears peer_connected so next Connected re-emits STATUS.
        sess.peer_connected.store(false, Ordering::Release);
        mark_peer_connected(&kvm, &sess, &event_tx, &weak_pc, &ready_tx).await;
        let reconn = event_rx.try_recv().expect("expected STATUS after reconnect");
        assert!(is_status_worker_event(reconn));
    }
}
