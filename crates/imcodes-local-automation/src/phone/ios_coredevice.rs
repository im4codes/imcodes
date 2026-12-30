//! Pure-Rust iOS 17+/26+/27+ CoreDevice RSD tunnel client for screenshot capture and HID input.
//!
//! Uses `idevice`'s userspace software TCP/UDP tunnel (`CoreDeviceProxy` -> `jktcp` ->
//! `RsdHandshake`) so NO TUN device, root privilege, WDA, or Python is required:
//! - `ScreenCaptureServiceClient` (`com.apple.coredevice.screencaptureservice`): PNG screenshots.
//! - `DisplayServiceClient` (`com.apple.coredevice.displayservice`): lightweight media-stream
//!   auth gate required by Apple's `dtuhidd` so synthetic HID events are accepted (RTP packets
//!   received over the tunnel UDP socket are discarded immediately).
//! - `UniversalHidServiceClient` (`com.apple.coredevice.hid.universalhidservice`) and
//!   `IndigoHidClient` (`com.apple.coredevice.hid.indigo`): touch/drag/tap/button input.
//!
//! Orientation handling:
//! CoreDevice HID digitizer coordinates remain in fixed portrait hardware space regardless of
//! interface rotation, so all visual normalized coordinates are transformed through
//! [`crate::phone::orientation::map_visual_norm_to_portrait_digitizer`].

use crate::config::PhoneGestureKind;
use crate::phone::orientation::{
    directional_gesture_norm, infer_ios_logical_portrait_size,
    map_visual_norm_to_portrait_digitizer, norm_to_u16_digitizer, orientation_from_dimensions,
    ScreenOrientation,
};
use crate::phone::parse_png_dimensions;
use idevice::provider::UsbmuxdProvider;
use idevice::services::core_device::display_stream::{
    build_screen_audio_offer, build_screen_video_offer, build_start_audio_parameters,
    build_start_video_parameters, CallInfoBlob, DisplayServiceClient,
};
use idevice::services::core_device::hid::{
    ButtonState, DigitizerEdge, DigitizerEventType, DigitizerTarget, IndigoHidClient,
    UniversalHidServiceClient,
};
use idevice::services::core_device::{
    CoreDeviceServiceClient, ImageFormat, ScreenCaptureServiceClient,
};
use idevice::services::core_device_proxy::CoreDeviceProxy;
use idevice::services::rsd::RsdHandshake;
use idevice::tcp::handle::AdapterHandle;
use idevice::{IdeviceService, ReadWrite, RemoteXpcClient, RsdService};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use uuid::Uuid;

const RSD_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(6);
const RSD_OP_TIMEOUT: Duration = Duration::from_secs(12);
const STREAM_STOP_TIMEOUT: Duration = Duration::from_secs(2);
const IDLE_SESSION_TTL: Duration = Duration::from_secs(60);
const ORIENTATION_CACHE_TTL: Duration = Duration::from_secs(5);
const SWIPE_STEPS: u32 = 16;
const SWIPE_STEP_DELAY_MS: u64 = 12;

const SVC_SCREENCAPTURE: &str = "com.apple.coredevice.screencaptureservice";
const SVC_HID_UNIVERSAL: &str = "com.apple.coredevice.hid.universalhidservice";
const SVC_HID_INDIGO: &str = "com.apple.coredevice.hid.indigo";
const SVC_DISPLAY: &str = "com.apple.coredevice.displayservice";
const SVC_DEVICECONTROL: &str = "com.apple.coredevice.devicecontrol";

/// Consumer Page Home/Menu button usage for `IndigoHidClient::send_button`.
const HID_USAGE_PAGE_CONSUMER: u64 = 0x0C;
const HID_USAGE_CONSUMER_MENU: u64 = 0x40;
/// Consumer Page Power/Sleep button usage for `IndigoHidClient::send_button`.
const HID_USAGE_CONSUMER_POWER: u64 = 0x30;

type RsdStream = Box<dyn ReadWrite + 'static>;

async fn open_service_stream(
    adapter: &mut AdapterHandle,
    handshake: &RsdHandshake,
    service_name: &str,
) -> Result<RsdStream, String> {
    let port = handshake
        .services
        .get(service_name)
        .map(|s| s.port)
        .ok_or_else(|| format!("ios_coredevice_service_not_found: {service_name}"))?;
    let stream = tokio::time::timeout(RSD_OP_TIMEOUT, adapter.connect(port))
        .await
        .map_err(|_| format!("ios_coredevice_connect_timeout: {service_name}"))?
        .map_err(|e| format!("ios_coredevice_connect_failed ({service_name}): {e}"))?;
    Ok(Box::new(stream))
}

async fn connect_xpc(
    adapter: &mut AdapterHandle,
    handshake: &RsdHandshake,
    service_name: &str,
) -> Result<RemoteXpcClient<RsdStream>, String> {
    let stream = open_service_stream(adapter, handshake, service_name).await?;
    let mut xpc = RemoteXpcClient::new(stream)
        .await
        .map_err(|e| format!("ios_coredevice_xpc_init_failed ({service_name}): {e}"))?;
    tokio::time::timeout(RSD_OP_TIMEOUT, xpc.do_handshake())
        .await
        .map_err(|_| format!("ios_coredevice_xpc_handshake_timeout: {service_name}"))?
        .map_err(|e| format!("ios_coredevice_xpc_handshake_failed ({service_name}): {e}"))?;
    Ok(xpc)
}

/// Services advertised by an iOS device's RSD handshake.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CoreDeviceCaps {
    pub has_screencapture: bool,
    pub has_hid_universal: bool,
    pub has_hid_indigo: bool,
    pub has_display_service: bool,
    pub has_orientation_service: bool,
}

impl CoreDeviceCaps {
    pub fn from_handshake(handshake: &RsdHandshake) -> Self {
        Self {
            has_screencapture: handshake.services.contains_key(SVC_SCREENCAPTURE),
            has_hid_universal: handshake.services.contains_key(SVC_HID_UNIVERSAL),
            has_hid_indigo: handshake.services.contains_key(SVC_HID_INDIGO),
            has_display_service: handshake.services.contains_key(SVC_DISPLAY),
            has_orientation_service: handshake.services.contains_key(SVC_DEVICECONTROL),
        }
    }

    pub fn has_hid(&self) -> bool {
        self.has_hid_universal || self.has_hid_indigo
    }

    /// Translate advertised CoreDevice services into `PhoneDeviceInfo.capabilities` labels.
    pub fn to_capability_strings(&self) -> Vec<String> {
        let mut out = Vec::new();
        if self.has_screencapture {
            out.push("ocr".to_string());
            out.push("coredevice_screenshot".to_string());
        }
        if self.has_hid() {
            out.push("coredevice_hid".to_string());
            out.push("swipe".to_string());
            out.push("tap".to_string());
        }
        out
    }
}

/// Active `DisplayServiceClient` media stream kept alive strictly to satisfy `dtuhidd`'s
/// HID authentication gate. Inbound RTP packets are drained and discarded immediately.
///
/// Always aborts its drain tasks on `Drop`, dropping `UdpSocketHandle` and unbinding the
/// userspace UDP ports so zero sockets leak across reconnects or idle eviction.
struct DisplayAuthGate {
    client: DisplayServiceClient<RsdStream>,
    drain_tasks: Vec<JoinHandle<()>>,
    stream_started: bool,
}

impl DisplayAuthGate {
    async fn start(
        adapter: &mut AdapterHandle,
        handshake: &RsdHandshake,
    ) -> Result<Self, String> {
        let stream = open_service_stream(adapter, handshake, SVC_DISPLAY).await?;
        let core = tokio::time::timeout(RSD_OP_TIMEOUT, CoreDeviceServiceClient::new(stream))
            .await
            .map_err(|_| "ios_coredevice_display_connect_timeout".to_string())?
            .map_err(|e| format!("ios_coredevice_display_connect_failed: {e}"))?;
        let mut client = DisplayServiceClient::new(core);

        let receiver_ip = adapter.host_ip().to_string();
        let sender_ip = adapter.peer_ip().to_string();
        let client_session_id = Uuid::new_v4();
        let call_id = Uuid::new_v4().to_string();
        let call_info = CallInfoBlob {
            call_id: (client_session_id.as_u128() as u32) | 1,
            client_version: 1,
            device_type: "Mac".to_string(),
            framework_version: "1.0".to_string(),
            os_version: "15.0".to_string(),
            device_name: Some("IMCodes".to_string()),
            audio_device_uid: None,
        };

        let mut drain_tasks: Vec<JoinHandle<()>> = Vec::new();
        let video_udp = adapter
            .bind_udp(0)
            .await
            .map_err(|e| format!("ios_coredevice_udp_bind_failed: {e}"))?;
        let video_port = video_udp.local_port();
        drain_tasks.push(spawn_rtp_drain(video_udp));

        let ssrc = (Uuid::new_v4().as_u128() as u32) | 1;
        let video_offer = build_screen_video_offer(&call_id, &call_info, ssrc)
            .map_err(|e| format!("ios_coredevice_video_offer_failed: {e}"))?;
        let video_params = build_start_video_parameters(
            &receiver_ip,
            video_port,
            &sender_ip,
            0,
            video_offer,
            0,
            1,
            client_session_id,
        );

        let first_attempt = tokio::time::timeout(
            RSD_OP_TIMEOUT,
            client.start_media_stream(video_params.clone()),
        )
        .await;
        if matches!(first_attempt, Ok(Ok(_))) {
            return Ok(Self {
                client,
                drain_tasks,
                stream_started: true,
            });
        }

        // DeviceHub establishes an audio screen-sharing session first on some iOS versions
        // before accepting the video stream under the same `client_session_id`.
        if let Ok(audio_udp) = adapter.bind_udp(0).await {
            let audio_port = audio_udp.local_port();
            drain_tasks.push(spawn_rtp_drain(audio_udp));
            if let Ok(audio_offer) = build_screen_audio_offer(&call_id, &call_info) {
                let audio_params = build_start_audio_parameters(
                    &receiver_ip,
                    audio_port,
                    &sender_ip,
                    0,
                    audio_offer,
                    0,
                    client_session_id,
                );
                let _ = tokio::time::timeout(RSD_OP_TIMEOUT, client.start_media_stream(audio_params))
                    .await;
            }
        }

        match tokio::time::timeout(RSD_OP_TIMEOUT, client.start_media_stream(video_params)).await {
            Ok(Ok(_)) => Ok(Self {
                client,
                drain_tasks,
                stream_started: true,
            }),
            Ok(Err(video_err)) => {
                for handle in drain_tasks.drain(..) {
                    handle.abort();
                }
                Err(format!("ios_coredevice_display_start_failed: {video_err}"))
            }
            Err(_) => {
                for handle in drain_tasks.drain(..) {
                    handle.abort();
                }
                Err("ios_coredevice_display_start_timeout".to_string())
            }
        }
    }

    async fn shutdown(mut self) {
        for handle in self.drain_tasks.drain(..) {
            handle.abort();
        }
        if self.stream_started {
            self.stream_started = false;
            let _ = tokio::time::timeout(STREAM_STOP_TIMEOUT, self.client.stop_media_stream()).await;
        }
    }
}

impl Drop for DisplayAuthGate {
    fn drop(&mut self) {
        for handle in self.drain_tasks.drain(..) {
            handle.abort();
        }
    }
}

fn spawn_rtp_drain(udp: idevice::tcp::handle::UdpSocketHandle) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            if udp.recv().await.is_err() {
                break;
            }
        }
    })
}

struct CoreDeviceSession {
    adapter: AdapterHandle,
    handshake: RsdHandshake,
    caps: CoreDeviceCaps,
    auth_gate: Option<DisplayAuthGate>,
    last_used: Instant,
    cached_orientation: Option<(ScreenOrientation, (u32, u32), Instant)>,
}

impl CoreDeviceSession {
    async fn connect(provider: UsbmuxdProvider) -> Result<Self, String> {
        let proxy = tokio::time::timeout(RSD_HANDSHAKE_TIMEOUT, CoreDeviceProxy::connect(&provider))
            .await
            .map_err(|_| "ios_coredevice_proxy_timeout".to_string())?
            .map_err(|e| format!("ios_coredevice_proxy_failed: {e}"))?;
        let rsd_port = proxy.tunnel_info().server_rsd_port;
        let software_tunnel = proxy
            .create_software_tunnel()
            .map_err(|e| format!("ios_coredevice_tunnel_failed: {e}"))?;
        let mut adapter = software_tunnel.to_async_handle();
        let rsd_stream = tokio::time::timeout(RSD_HANDSHAKE_TIMEOUT, adapter.connect(rsd_port))
            .await
            .map_err(|_| "ios_coredevice_rsd_connect_timeout".to_string())?
            .map_err(|e| format!("ios_coredevice_rsd_connect_failed: {e}"))?;
        let handshake = tokio::time::timeout(RSD_HANDSHAKE_TIMEOUT, RsdHandshake::new(rsd_stream))
            .await
            .map_err(|_| "ios_coredevice_rsd_handshake_timeout".to_string())?
            .map_err(|e| format!("ios_coredevice_rsd_handshake_failed: {e}"))?;
        let caps = CoreDeviceCaps::from_handshake(&handshake);
        Ok(Self {
            adapter,
            handshake,
            caps,
            auth_gate: None,
            last_used: Instant::now(),
            cached_orientation: None,
        })
    }

    fn touch(&mut self) {
        self.last_used = Instant::now();
    }

    async fn ensure_auth_gate(&mut self) -> Result<(), String> {
        if self.auth_gate.is_some() || !self.caps.has_display_service {
            return Ok(());
        }
        let gate = DisplayAuthGate::start(&mut self.adapter, &self.handshake).await?;
        self.auth_gate = Some(gate);
        Ok(())
    }

    async fn capture_screenshot(&mut self) -> Result<Vec<u8>, String> {
        if !self.caps.has_screencapture {
            return Err("ios_coredevice_screencapture_unavailable".to_string());
        }
        let stream = open_service_stream(&mut self.adapter, &self.handshake, SVC_SCREENCAPTURE).await?;
        let mut client = tokio::time::timeout(
            RSD_OP_TIMEOUT,
            <ScreenCaptureServiceClient<RsdStream> as RsdService>::from_stream(stream),
        )
        .await
        .map_err(|_| "ios_coredevice_screencapture_timeout".to_string())?
        .map_err(|e| format!("ios_coredevice_screencapture_connect_failed: {e}"))?;

        let png = tokio::time::timeout(
            RSD_OP_TIMEOUT,
            client.take_screenshot(None, ImageFormat::Png),
        )
        .await
        .map_err(|_| "ios_coredevice_screenshot_timeout".to_string())?
        .map_err(|e| format!("ios_coredevice_screenshot_failed: {e}"))?;

        if png.is_empty() {
            return Err("ios_coredevice_screenshot_empty".to_string());
        }
        if let Some((w, h)) = parse_png_dimensions(&png) {
            let orient = orientation_from_dimensions(w, h);
            let portrait = infer_ios_logical_portrait_size(w, h);
            self.cached_orientation = Some((orient, portrait, Instant::now()));
        }
        self.touch();
        Ok(png)
    }

    async fn resolve_orientation(&mut self) -> (ScreenOrientation, (u32, u32)) {
        if let Some((orient, portrait, ts)) = self.cached_orientation {
            if ts.elapsed() < ORIENTATION_CACHE_TTL {
                return (orient, portrait);
            }
        }
        if self.caps.has_screencapture {
            if let Ok(png) = self.capture_screenshot().await {
                if let Some((w, h)) = parse_png_dimensions(&png) {
                    return (
                        orientation_from_dimensions(w, h),
                        infer_ios_logical_portrait_size(w, h),
                    );
                }
            }
        }
        (ScreenOrientation::Portrait, (390, 844))
    }

    async fn perform_gesture(
        &mut self,
        gesture: PhoneGestureKind,
        coords: Option<(f32, f32)>,
    ) -> Result<(), String> {
        if !self.caps.has_hid() {
            return Err("ios_wda_or_rsd_required: CoreDevice HID service unavailable".to_string());
        }
        let (orientation, portrait_size) = self.resolve_orientation().await;
        self.ensure_auth_gate().await?;
        self.touch();

        if gesture == PhoneGestureKind::KeyHome {
            if self.caps.has_hid_indigo {
                if let Ok(xpc) = connect_xpc(&mut self.adapter, &self.handshake, SVC_HID_INDIGO).await
                {
                    let mut indigo = IndigoHidClient::new(xpc);
                    let down = indigo
                        .send_button(
                            HID_USAGE_PAGE_CONSUMER,
                            HID_USAGE_CONSUMER_MENU,
                            ButtonState::Down,
                        )
                        .await;
                    tokio::time::sleep(Duration::from_millis(60)).await;
                    let up = indigo
                        .send_button(
                            HID_USAGE_PAGE_CONSUMER,
                            HID_USAGE_CONSUMER_MENU,
                            ButtonState::Up,
                        )
                        .await;
                    if down.is_ok() && up.is_ok() {
                        return Ok(());
                    }
                }
            }
            // Fallback: home-bar swipe up from the visual bottom edge.
            return self
                .perform_swipe_norm(0.5, 0.99, 0.5, 0.50, orientation, portrait_size)
                .await;
        }

        if let Some((sx, sy, ex, ey)) = directional_gesture_norm(gesture) {
            return self
                .perform_swipe_norm(sx, sy, ex, ey, orientation, portrait_size)
                .await;
        }

        match gesture {
            PhoneGestureKind::TapMatched | PhoneGestureKind::TapXy => {
                let (vx, vy) = coords
                    .ok_or_else(|| "tap gesture requires normalized coordinates".to_string())?;
                self.perform_tap_norm(vx, vy, orientation, portrait_size)
                    .await
            }
            _ => unreachable!("handled above"),
        }
    }

    async fn perform_swipe_norm(
        &mut self,
        vx1: f32,
        vy1: f32,
        vx2: f32,
        vy2: f32,
        orientation: ScreenOrientation,
        portrait_size: (u32, u32),
    ) -> Result<(), String> {
        let (px1, py1) = map_visual_norm_to_portrait_digitizer(vx1, vy1, orientation);
        let (px2, py2) = map_visual_norm_to_portrait_digitizer(vx2, vy2, orientation);

        if self.caps.has_hid_universal {
            let xpc = connect_xpc(&mut self.adapter, &self.handshake, SVC_HID_UNIVERSAL).await?;
            let mut hid = UniversalHidServiceClient::new(xpc);
            let x1 = norm_to_u16_digitizer(px1);
            let y1 = norm_to_u16_digitizer(py1);
            let x2 = norm_to_u16_digitizer(px2);
            let y2 = norm_to_u16_digitizer(py2);
            tokio::time::timeout(
                RSD_OP_TIMEOUT,
                hid.drag(x1, y1, x2, y2, SWIPE_STEPS, SWIPE_STEP_DELAY_MS),
            )
            .await
            .map_err(|_| "ios_coredevice_hid_drag_timeout".to_string())?
            .map_err(|e| format!("ios_coredevice_hid_drag_failed: {e}"))?;
            return Ok(());
        }

        let xpc = connect_xpc(&mut self.adapter, &self.handshake, SVC_HID_INDIGO).await?;
        let mut indigo = IndigoHidClient::new(xpc);

        let (pw, ph) = (portrait_size.0 as f64, portrait_size.1 as f64);
        let sx = px1 as f64 * pw;
        let sy = py1 as f64 * ph;
        let ex = px2 as f64 * pw;
        let ey = py2 as f64 * ph;

        indigo
            .send_digitizer(
                (sx, sy),
                None,
                DigitizerEventType::Start,
                DigitizerEdge::None,
                DigitizerTarget::MainScreen,
            )
            .await
            .map_err(|e| format!("ios_coredevice_indigo_start_failed: {e}"))?;
        for i in 1..=SWIPE_STEPS {
            tokio::time::sleep(Duration::from_millis(SWIPE_STEP_DELAY_MS)).await;
            let t = i as f64 / SWIPE_STEPS as f64;
            let x = sx + (ex - sx) * t;
            let y = sy + (ey - sy) * t;
            indigo
                .send_digitizer(
                    (x, y),
                    None,
                    DigitizerEventType::Position,
                    DigitizerEdge::None,
                    DigitizerTarget::MainScreen,
                )
                .await
                .map_err(|e| format!("ios_coredevice_indigo_move_failed: {e}"))?;
        }
        indigo
            .send_digitizer(
                (ex, ey),
                None,
                DigitizerEventType::End,
                DigitizerEdge::None,
                DigitizerTarget::MainScreen,
            )
            .await
            .map_err(|e| format!("ios_coredevice_indigo_end_failed: {e}"))?;
        Ok(())
    }

    async fn perform_tap_norm(
        &mut self,
        vx: f32,
        vy: f32,
        orientation: ScreenOrientation,
        portrait_size: (u32, u32),
    ) -> Result<(), String> {
        let (px, py) = map_visual_norm_to_portrait_digitizer(vx, vy, orientation);
        if self.caps.has_hid_universal {
            let xpc = connect_xpc(&mut self.adapter, &self.handshake, SVC_HID_UNIVERSAL).await?;
            let mut hid = UniversalHidServiceClient::new(xpc);
            tokio::time::timeout(
                RSD_OP_TIMEOUT,
                hid.tap(norm_to_u16_digitizer(px), norm_to_u16_digitizer(py)),
            )
            .await
            .map_err(|_| "ios_coredevice_hid_tap_timeout".to_string())?
            .map_err(|e| format!("ios_coredevice_hid_tap_failed: {e}"))?;
            return Ok(());
        }

        let xpc = connect_xpc(&mut self.adapter, &self.handshake, SVC_HID_INDIGO).await?;
        let mut indigo = IndigoHidClient::new(xpc);
        let pt = (px as f64 * portrait_size.0 as f64, py as f64 * portrait_size.1 as f64);
        indigo
            .send_digitizer(
                pt,
                None,
                DigitizerEventType::Start,
                DigitizerEdge::None,
                DigitizerTarget::MainScreen,
            )
            .await
            .map_err(|e| format!("ios_coredevice_indigo_tap_failed: {e}"))?;
        tokio::time::sleep(Duration::from_millis(50)).await;
        indigo
            .send_digitizer(
                pt,
                None,
                DigitizerEventType::End,
                DigitizerEdge::None,
                DigitizerTarget::MainScreen,
            )
            .await
            .map_err(|e| format!("ios_coredevice_indigo_tap_end_failed: {e}"))?;
        Ok(())
    }

    async fn press_power_button(&mut self) -> Result<(), String> {
        if !self.caps.has_hid_indigo {
            return Err("ios_coredevice_indigo_unavailable".to_string());
        }
        self.ensure_auth_gate().await?;
        let xpc = connect_xpc(&mut self.adapter, &self.handshake, SVC_HID_INDIGO).await?;
        let mut indigo = IndigoHidClient::new(xpc);
        indigo
            .send_button(
                HID_USAGE_PAGE_CONSUMER,
                HID_USAGE_CONSUMER_POWER,
                ButtonState::Down,
            )
            .await
            .map_err(|e| format!("ios_coredevice_power_down_failed: {e}"))?;
        tokio::time::sleep(Duration::from_millis(80)).await;
        indigo
            .send_button(
                HID_USAGE_PAGE_CONSUMER,
                HID_USAGE_CONSUMER_POWER,
                ButtonState::Up,
            )
            .await
            .map_err(|e| format!("ios_coredevice_power_up_failed: {e}"))?;
        self.touch();
        Ok(())
    }

    async fn shutdown(mut self) {
        if let Some(gate) = self.auth_gate.take() {
            gate.shutdown().await;
        }
        let _ = self.adapter.close().await;
    }
}

/// Thread-safe cache of CoreDevice RSD sessions keyed by device UDID.
#[derive(Clone, Default)]
pub struct CoreDeviceSessionManager {
    sessions: Arc<Mutex<HashMap<String, CoreDeviceSession>>>,
    last_orientations: Arc<std::sync::Mutex<HashMap<String, ScreenOrientation>>>,
}

impl CoreDeviceSessionManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Return the most recently detected orientation for `udid`, if known.
    pub fn last_orientation(&self, udid: &str) -> Option<ScreenOrientation> {
        self.last_orientations.lock().ok()?.get(udid).copied()
    }

    fn record_orientation(&self, udid: &str, session: &CoreDeviceSession) {
        if let Some((orient, _, _)) = session.cached_orientation {
            if let Ok(mut map) = self.last_orientations.lock() {
                map.insert(udid.to_string(), orient);
            }
        }
    }

    async fn evict_expired(&self) {
        let expired: Vec<CoreDeviceSession> = {
            let mut map = self.sessions.lock().await;
            let now = Instant::now();
            let stale_keys: Vec<String> = map
                .iter()
                .filter(|(_, s)| now.saturating_duration_since(s.last_used) >= IDLE_SESSION_TTL)
                .map(|(k, _)| k.clone())
                .collect();
            stale_keys.into_iter().filter_map(|k| map.remove(&k)).collect()
        };
        for session in expired {
            session.shutdown().await;
        }
    }

    async fn checkout_or_connect(
        &self,
        udid: &str,
        provider: UsbmuxdProvider,
    ) -> Result<CoreDeviceSession, String> {
        let existing = self.sessions.lock().await.remove(udid);
        if let Some(mut s) = existing {
            s.touch();
            return Ok(s);
        }
        CoreDeviceSession::connect(provider).await
    }

    async fn checkin(&self, udid: String, session: CoreDeviceSession) {
        self.record_orientation(&udid, &session);
        let previous = self.sessions.lock().await.insert(udid, session);
        if let Some(old) = previous {
            old.shutdown().await;
        }
    }

    /// Return the CoreDevice capabilities for a USB-connected iOS device (cached).
    pub async fn probe_capabilities(&self, udid: &str, provider: UsbmuxdProvider) -> CoreDeviceCaps {
        self.evict_expired().await;
        if let Some(session) = self.sessions.lock().await.get_mut(udid) {
            session.touch();
            return session.caps.clone();
        }
        match CoreDeviceSession::connect(provider).await {
            Ok(session) => {
                let caps = session.caps.clone();
                self.checkin(udid.to_string(), session).await;
                caps
            }
            Err(_) => CoreDeviceCaps::default(),
        }
    }

    /// Capture a PNG screenshot over CoreDevice `ScreenCaptureServiceClient`, reconnecting once on error.
    pub async fn capture_screenshot(
        &self,
        udid: String,
        provider: UsbmuxdProvider,
    ) -> Result<Vec<u8>, String> {
        self.evict_expired().await;
        for attempt in 0..2 {
            let mut session = self.checkout_or_connect(&udid, provider.clone()).await?;
            match session.capture_screenshot().await {
                Ok(png) => {
                    self.checkin(udid, session).await;
                    return Ok(png);
                }
                Err(err) if attempt == 0 && !err.contains("unavailable") => {
                    session.shutdown().await;
                    continue;
                }
                Err(err) => {
                    session.shutdown().await;
                    return Err(err);
                }
            }
        }
        Err("ios_coredevice_screenshot_failed".to_string())
    }

    /// Execute a gesture over CoreDevice RSD HID, automatically adapting to landscape orientation.
    pub async fn perform_gesture(
        &self,
        udid: String,
        provider: UsbmuxdProvider,
        gesture: PhoneGestureKind,
        coords: Option<(f32, f32)>,
    ) -> Result<(), String> {
        self.evict_expired().await;
        for attempt in 0..2 {
            let mut session = self.checkout_or_connect(&udid, provider.clone()).await?;
            match session.perform_gesture(gesture, coords).await {
                Ok(()) => {
                    self.checkin(udid, session).await;
                    return Ok(());
                }
                Err(err) if attempt == 0 && !err.starts_with("ios_wda_or_rsd_required") => {
                    session.shutdown().await;
                    continue;
                }
                Err(err) => {
                    session.shutdown().await;
                    return Err(err);
                }
            }
        }
        Err("ios_coredevice_hid_failed".to_string())
    }

    /// Attempt to lock the device via `IndigoHidClient` power button.
    pub async fn press_power_button(
        &self,
        udid: String,
        provider: UsbmuxdProvider,
    ) -> Result<(), String> {
        self.evict_expired().await;
        let mut session = self.checkout_or_connect(&udid, provider).await?;
        match session.press_power_button().await {
            Ok(()) => {
                self.checkin(udid, session).await;
                Ok(())
            }
            Err(err) => {
                session.shutdown().await;
                Err(err)
            }
        }
    }

    /// Shut down and clear all cached CoreDevice sessions.
    pub async fn shutdown_all(&self) {
        let sessions: Vec<CoreDeviceSession> = {
            let mut map = self.sessions.lock().await;
            map.drain().map(|(_, s)| s).collect()
        };
        for session in sessions {
            session.shutdown().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capability_mapping_reports_coredevice_screenshot_and_hid() {
        let full = CoreDeviceCaps {
            has_screencapture: true,
            has_hid_universal: true,
            has_hid_indigo: true,
            has_display_service: true,
            has_orientation_service: true,
        };
        let list = full.to_capability_strings();
        assert!(list.contains(&"ocr".to_string()));
        assert!(list.contains(&"coredevice_screenshot".to_string()));
        assert!(list.contains(&"coredevice_hid".to_string()));
        assert!(list.contains(&"swipe".to_string()));
        assert!(list.contains(&"tap".to_string()));

        let indigo_only = CoreDeviceCaps {
            has_hid_indigo: true,
            ..Default::default()
        };
        assert!(indigo_only.has_hid());
        assert_eq!(
            indigo_only.to_capability_strings(),
            vec!["coredevice_hid", "swipe", "tap"]
        );

        let empty = CoreDeviceCaps::default();
        assert!(!empty.has_hid());
        assert!(empty.to_capability_strings().is_empty());
    }
}
