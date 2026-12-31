//! Pure-Rust iOS 17+/26+/27+ CoreDevice RSD tunnel client for screenshot capture and HID input.
//!
//! Uses `idevice`'s userspace software TCP/UDP tunnel (`CoreDeviceProxy` -> `jktcp` ->
//! `RsdHandshake`) so NO TUN device, root privilege, WDA, or Python is required:
//! - `ScreenCaptureServiceClient` (`com.apple.coredevice.screencaptureservice`): JPEG-first screenshots with PNG fallback.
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
use crate::phone::ios_foreground::{query_dvt_foreground_app, IosAppMetadataCache};
use crate::phone::ios_macos_native_tunnel::{
    connect_macos_native_rsd, MacosNativeTunnelHandle, MACOS_LOCAL_NETWORK_PERMISSION_ERR,
};
use crate::phone::ios_remote_pairing::connect_wifi_rsd_tunnel;
use crate::phone::orientation::{
    directional_gesture_norm, infer_ios_logical_portrait_size,
    map_visual_norm_to_portrait_digitizer, norm_to_u16_digitizer, orientation_from_dimensions,
    ScreenOrientation,
};
use crate::phone::{parse_image_dimensions, ForegroundAppInfo};
use idevice::pairing_file::PairingFile;
use idevice::provider::{IdeviceProvider, TcpProvider, UsbmuxdProvider};
use idevice::remote_pairing::RpPairingFile;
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
use idevice::tcp::handle::{AdapterHandle, UdpSocketHandle};
use idevice::{Idevice, IdeviceError, IdeviceService, ReadWrite, RemoteXpcClient, RsdService};
use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use uuid::Uuid;

/// Transport used to establish a CoreDevice RSD session:
/// - `Usb`: `CoreDeviceProxy` over `usbmuxd` (USB cable)
/// - `MacosNativeWiFi`: macOS zero-pairing native `remotepairingd` / `remoted` kernel `utun`
/// - `WifiRemotePairing`: pure-Rust TLS-PSK `CdTunnel` over `_remotepairing._tcp` (no USB)
#[derive(Debug, Clone)]
pub enum CoreDeviceTransport {
    Usb(UsbmuxdProvider),
    MacosNativeWiFi {
        udid: String,
    },
    WifiRemotePairing {
        addr: SocketAddr,
        pairing_file: RpPairingFile,
        sending_host: String,
    },
}

impl CoreDeviceTransport {
    pub fn endpoint_key(&self) -> String {
        match self {
            Self::Usb(p) => format!("usb:{}", p.device_id),
            Self::MacosNativeWiFi { udid } => format!("macos-native:{udid}"),
            Self::WifiRemotePairing { addr, .. } => format!("wifi-rp:{addr}"),
        }
    }

    pub fn is_wifi(&self) -> bool {
        matches!(
            self,
            Self::MacosNativeWiFi { .. } | Self::WifiRemotePairing { .. }
        )
    }
}

/// Transport-agnostic iOS lockdownd / classic service provider (USB `usbmuxd` or Wi-Fi TCP).
#[derive(Debug)]
pub enum IosProvider {
    Usb(UsbmuxdProvider),
    Wifi(TcpProvider),
}

impl Clone for IosProvider {
    fn clone(&self) -> Self {
        match self {
            Self::Usb(p) => Self::Usb(p.clone()),
            Self::Wifi(p) => Self::Wifi(TcpProvider {
                addr: p.addr,
                scope_id: p.scope_id,
                pairing_file: p.pairing_file.clone(),
                label: p.label.clone(),
            }),
        }
    }
}

impl IosProvider {
    pub fn is_wifi(&self) -> bool {
        matches!(self, Self::Wifi(_))
    }

    pub fn endpoint_key(&self) -> String {
        match self {
            Self::Usb(p) => format!("usb:{}", p.device_id),
            Self::Wifi(p) => format!("wifi:{}:{}", p.addr, p.scope_id.unwrap_or(0)),
        }
    }
}

impl IdeviceProvider for IosProvider {
    fn connect(
        &self,
        port: u16,
    ) -> Pin<Box<dyn Future<Output = Result<Idevice, IdeviceError>> + Send>> {
        match self {
            Self::Usb(p) => p.connect(port),
            Self::Wifi(p) => p.connect(port),
        }
    }

    fn label(&self) -> &str {
        match self {
            Self::Usb(p) => p.label(),
            Self::Wifi(p) => p.label(),
        }
    }

    fn get_pairing_file(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<PairingFile, IdeviceError>> + Send>> {
        match self {
            Self::Usb(p) => p.get_pairing_file(),
            Self::Wifi(p) => p.get_pairing_file(),
        }
    }
}

const RSD_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(6);
pub(super) const RSD_OP_TIMEOUT: Duration = Duration::from_secs(12);
const INDIGO_BUTTON_TIMEOUT: Duration = Duration::from_secs(4);
const DISPLAY_AUTH_SETTLE_DELAY: Duration = Duration::from_millis(250);
const DEVICEINFO_TIMEOUT: Duration = Duration::from_secs(3);
const STREAM_STOP_TIMEOUT: Duration = Duration::from_secs(2);
const IDLE_SESSION_TTL: Duration = Duration::from_secs(60);
const ORIENTATION_CACHE_TTL: Duration = Duration::from_secs(5);
const SWIPE_STEPS: u32 = 16;
const SWIPE_STEP_DELAY_MS: u64 = 12;

async fn run_with_timeout<T>(
    timeout: Duration,
    timeout_err: &str,
    fut: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    tokio::time::timeout(timeout, fut)
        .await
        .map_err(|_| timeout_err.to_string())?
}

async fn finish_with_gate_shutdown<G, R, StopFut>(
    gate: Option<G>,
    res: Result<R, String>,
    stop: impl FnOnce(G) -> StopFut,
) -> Result<R, String>
where
    StopFut: Future<Output = ()>,
{
    if let Some(g) = gate {
        stop(g).await;
    }
    res
}

const SVC_SCREENCAPTURE: &str = "com.apple.coredevice.screencaptureservice";
const SVC_HID_UNIVERSAL: &str = "com.apple.coredevice.hid.universalhidservice";
const SVC_HID_INDIGO: &str = "com.apple.coredevice.hid.indigo";
const SVC_DISPLAY: &str = "com.apple.coredevice.displayservice";
const SVC_DEVICECONTROL: &str = "com.apple.coredevice.devicecontrol";
const SVC_DEVICEINFO: &str = "com.apple.coredevice.deviceinfo";
pub(super) const SVC_APPSERVICE: &str = "com.apple.coredevice.appservice";
pub(super) const SVC_DVT_SERVICEHUB: &str = "com.apple.instruments.dtservicehub";
const FEATURE_GET_DISPLAY_INFO: &str = "com.apple.coredevice.feature.getdisplayinfo";

/// Consumer Page Home/Menu button usage for `IndigoHidClient::send_button`.
const HID_USAGE_PAGE_CONSUMER: u64 = 0x0C;
const HID_USAGE_CONSUMER_MENU: u64 = 0x40;
/// Consumer Page Power/Sleep button usage for `IndigoHidClient::send_button`.
const HID_USAGE_CONSUMER_POWER: u64 = 0x30;

pub(super) type RsdStream = Box<dyn ReadWrite + 'static>;

enum RtpUdpSocket {
    Userspace(UdpSocketHandle),
    Native(tokio::net::UdpSocket),
}

pub(super) enum CoreDeviceTunnelLink {
    Userspace(AdapterHandle),
    NativeKernel {
        tunnel_ip: IpAddr,
        local_ip: IpAddr,
        handle: Option<MacosNativeTunnelHandle>,
    },
}

impl CoreDeviceTunnelLink {
    fn host_ip(&self) -> IpAddr {
        match self {
            Self::Userspace(adapter) => adapter.host_ip(),
            Self::NativeKernel { local_ip, .. } => *local_ip,
        }
    }

    fn peer_ip(&self) -> IpAddr {
        match self {
            Self::Userspace(adapter) => adapter.peer_ip(),
            Self::NativeKernel { tunnel_ip, .. } => *tunnel_ip,
        }
    }

    async fn connect(&mut self, port: u16) -> Result<RsdStream, String> {
        match self {
            Self::Userspace(adapter) => {
                let stream = adapter
                    .connect(port)
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(Box::new(stream))
            }
            Self::NativeKernel { tunnel_ip, .. } => {
                let addr = SocketAddr::new(*tunnel_ip, port);
                let stream = tokio::net::TcpStream::connect(addr)
                    .await
                    .map_err(|e| {
                        if e.kind() == std::io::ErrorKind::PermissionDenied
                            || e.raw_os_error() == Some(1)
                        {
                            format!("{MACOS_LOCAL_NETWORK_PERMISSION_ERR}: {e} ({addr})")
                        } else {
                            e.to_string()
                        }
                    })?;
                Ok(Box::new(stream))
            }
        }
    }

    async fn bind_udp(&mut self) -> Result<(RtpUdpSocket, u16), String> {
        match self {
            Self::Userspace(adapter) => {
                let udp = tokio::time::timeout(RSD_OP_TIMEOUT, adapter.bind_udp(0))
                    .await
                    .map_err(|_| "ios_coredevice_udp_bind_timeout".to_string())?
                    .map_err(|e| format!("ios_coredevice_udp_bind_failed: {e}"))?;
                let port = udp.local_port();
                Ok((RtpUdpSocket::Userspace(udp), port))
            }
            Self::NativeKernel { local_ip, .. } => {
                let udp = tokio::net::UdpSocket::bind(SocketAddr::new(*local_ip, 0))
                    .await
                    .map_err(|e| format!("ios_coredevice_udp_bind_failed: {e}"))?;
                let port = udp
                    .local_addr()
                    .map_err(|e| format!("ios_coredevice_udp_addr_failed: {e}"))?
                    .port();
                Ok((RtpUdpSocket::Native(udp), port))
            }
        }
    }

    async fn shutdown(self) {
        match self {
            Self::Userspace(mut adapter) => {
                let _ = tokio::time::timeout(STREAM_STOP_TIMEOUT, adapter.close()).await;
            }
            Self::NativeKernel { handle, .. } => {
                if let Some(h) = handle {
                    h.close().await;
                }
            }
        }
    }
}

pub(super) async fn open_service_stream(
    link: &mut CoreDeviceTunnelLink,
    handshake: &RsdHandshake,
    service_name: &str,
) -> Result<RsdStream, String> {
    let port = handshake
        .services
        .get(service_name)
        .map(|s| s.port)
        .ok_or_else(|| format!("ios_coredevice_service_not_found: {service_name}"))?;
    tokio::time::timeout(RSD_OP_TIMEOUT, link.connect(port))
        .await
        .map_err(|_| format!("ios_coredevice_connect_timeout: {service_name}"))?
        .map_err(|e| {
            if e.starts_with(MACOS_LOCAL_NETWORK_PERMISSION_ERR) {
                e
            } else {
                format!("ios_coredevice_connect_failed ({service_name}): {e}")
            }
        })
}

async fn connect_xpc(
    link: &mut CoreDeviceTunnelLink,
    handshake: &RsdHandshake,
    service_name: &str,
) -> Result<RemoteXpcClient<RsdStream>, String> {
    let stream = open_service_stream(link, handshake, service_name).await?;
    let mut xpc = tokio::time::timeout(RSD_OP_TIMEOUT, RemoteXpcClient::new(stream))
        .await
        .map_err(|_| format!("ios_coredevice_xpc_init_timeout: {service_name}"))?
        .map_err(|e| format!("ios_coredevice_xpc_init_failed ({service_name}): {e}"))?;
    tokio::time::timeout(RSD_OP_TIMEOUT, xpc.do_handshake())
        .await
        .map_err(|_| format!("ios_coredevice_xpc_handshake_timeout: {service_name}"))?
        .map_err(|e| format!("ios_coredevice_xpc_handshake_failed ({service_name}): {e}"))?;
    Ok(xpc)
}

fn parse_rotation_token(token: &str) -> Option<ScreenOrientation> {
    match token {
        "rot0" | "portrait" => Some(ScreenOrientation::Portrait),
        "rot90" | "landscapeRight" => Some(ScreenOrientation::LandscapeRight),
        "rot180" | "portraitUpsideDown" => Some(ScreenOrientation::PortraitUpsideDown),
        "rot270" | "landscapeLeft" => Some(ScreenOrientation::LandscapeLeft),
        _ => None,
    }
}

/// Extract exact 4-way UI orientation from CoreDevice `getdisplayinfo` JSON payload.
pub fn parse_deviceinfo_orientation_json(val: &serde_json::Value) -> Option<ScreenOrientation> {
    let displays = val.get("displays").and_then(serde_json::Value::as_array);
    let chosen = displays
        .and_then(|arr| {
            arr.iter()
                .find(|d| d.get("primary").and_then(serde_json::Value::as_bool) == Some(true))
                .or_else(|| arr.first())
        })
        .filter(|d| d.is_object());
    if let Some(token) = chosen
        .and_then(|d| d.get("currentOrientation"))
        .and_then(serde_json::Value::as_str)
    {
        if let Some(orient) = parse_rotation_token(token) {
            return Some(orient);
        }
    }
    if let Some(orient_obj) = val.get("orientation").and_then(serde_json::Value::as_object) {
        for key in ["currentDeviceNonFlatOrientation", "currentDeviceOrientation"] {
            if let Some(token) = orient_obj.get(key).and_then(serde_json::Value::as_str) {
                if let Some(orient) = parse_rotation_token(token) {
                    return Some(orient);
                }
            }
        }
    }
    None
}

/// Services advertised by an iOS device's RSD handshake.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CoreDeviceCaps {
    pub has_screencapture: bool,
    pub has_hid_universal: bool,
    pub has_hid_indigo: bool,
    pub has_display_service: bool,
    pub has_orientation_service: bool,
    pub has_device_info: bool,
    pub has_app_service: bool,
    pub has_dvt_servicehub: bool,
}

impl CoreDeviceCaps {
    pub fn from_handshake(handshake: &RsdHandshake) -> Self {
        Self {
            has_screencapture: handshake.services.contains_key(SVC_SCREENCAPTURE),
            has_hid_universal: handshake.services.contains_key(SVC_HID_UNIVERSAL),
            has_hid_indigo: handshake.services.contains_key(SVC_HID_INDIGO),
            has_display_service: handshake.services.contains_key(SVC_DISPLAY),
            has_orientation_service: handshake.services.contains_key(SVC_DEVICECONTROL),
            has_device_info: handshake.services.contains_key(SVC_DEVICEINFO),
            has_app_service: handshake.services.contains_key(SVC_APPSERVICE),
            has_dvt_servicehub: handshake.services.contains_key(SVC_DVT_SERVICEHUB),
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
        link: &mut CoreDeviceTunnelLink,
        handshake: &RsdHandshake,
    ) -> Result<Self, String> {
        let stream = open_service_stream(link, handshake, SVC_DISPLAY).await?;
        let core = tokio::time::timeout(RSD_OP_TIMEOUT, CoreDeviceServiceClient::new(stream))
            .await
            .map_err(|_| "ios_coredevice_display_connect_timeout".to_string())?
            .map_err(|e| format!("ios_coredevice_display_connect_failed: {e}"))?;
        let mut client = DisplayServiceClient::new(core);

        let receiver_ip = link.host_ip().to_string();
        let sender_ip = link.peer_ip().to_string();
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
        let (video_udp, video_port) = link.bind_udp().await?;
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
        if let Ok((audio_udp, audio_port)) = link.bind_udp().await {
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

fn spawn_rtp_drain(udp: RtpUdpSocket) -> JoinHandle<()> {
    tokio::spawn(async move {
        match udp {
            RtpUdpSocket::Userspace(socket) => {
                while socket.recv().await.is_ok() {}
            }
            RtpUdpSocket::Native(socket) => {
                let mut buf = [0u8; 2048];
                while socket.recv(&mut buf).await.is_ok() {}
            }
        }
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct OrientationCache {
    orientation: ScreenOrientation,
    portrait_size: (u32, u32),
    exact_four_way: bool,
    updated_at: Instant,
}

impl OrientationCache {
    fn is_fresh_for_gesture(&self, has_device_info: bool, now: Instant, ttl: Duration) -> bool {
        now.saturating_duration_since(self.updated_at) < ttl
            && (self.exact_four_way || !has_device_info)
    }

    fn record_png(&mut self, w: u32, h: u32, now: Instant, ttl: Duration) {
        let inferred = orientation_from_dimensions(w, h);
        self.portrait_size = infer_ios_logical_portrait_size(w, h);
        // Preserve an active exact 4-way reading and its original timestamp when PNG
        // dimensions still agree on portrait vs landscape so screenshots cannot starve
        // periodic `getdisplayinfo` refreshes.
        if self.exact_four_way
            && now.saturating_duration_since(self.updated_at) < ttl
            && self.orientation.is_landscape() == inferred.is_landscape()
        {
            return;
        }
        self.orientation = inferred;
        self.exact_four_way = false;
        self.updated_at = now;
    }
}

struct CoreDeviceSession {
    link: CoreDeviceTunnelLink,
    handshake: RsdHandshake,
    caps: CoreDeviceCaps,
    endpoint_key: String,
    last_used: Instant,
    cached_orientation: Option<OrientationCache>,
    cached_app_metadata: Option<IosAppMetadataCache>,
}

/// Request a screenshot preferring JPEG to shrink transfer and decode cost,
/// falling back to PNG when the device rejects or returns an empty JPEG payload.
async fn capture_jpeg_with_png_fallback<C, F>(ctx: &mut C, mut capture: F) -> Result<Vec<u8>, String>
where
    F: for<'a> FnMut(
        &'a mut C,
        ImageFormat,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Vec<u8>, String>> + Send + 'a>>,
{
    match capture(ctx, ImageFormat::Jpeg).await {
        Ok(bytes) if !bytes.is_empty() => Ok(bytes),
        Ok(_) | Err(_) => match capture(ctx, ImageFormat::Png).await {
            Ok(bytes) if !bytes.is_empty() => Ok(bytes),
            Ok(_) => Err("ios_coredevice_screenshot_empty".to_string()),
            Err(err) => Err(err),
        },
    }
}

impl CoreDeviceSession {
    async fn connect(transport: CoreDeviceTransport) -> Result<Self, String> {
        let endpoint_key = transport.endpoint_key();
        let (link, handshake) = match transport {
            CoreDeviceTransport::Usb(provider) => {
                let proxy =
                    tokio::time::timeout(RSD_HANDSHAKE_TIMEOUT, CoreDeviceProxy::connect(&provider))
                        .await
                        .map_err(|_| "ios_coredevice_proxy_timeout".to_string())?
                        .map_err(|e| format!("ios_coredevice_proxy_failed: {e}"))?;
                let rsd_port = proxy.tunnel_info().server_rsd_port;
                let software_tunnel = proxy
                    .create_software_tunnel()
                    .map_err(|e| format!("ios_coredevice_tunnel_failed: {e}"))?;
                let mut adapter = software_tunnel.to_async_handle();
                let rsd_stream =
                    tokio::time::timeout(RSD_HANDSHAKE_TIMEOUT, adapter.connect(rsd_port))
                        .await
                        .map_err(|_| "ios_coredevice_rsd_connect_timeout".to_string())?
                        .map_err(|e| format!("ios_coredevice_rsd_connect_failed: {e}"))?;
                let handshake =
                    tokio::time::timeout(RSD_HANDSHAKE_TIMEOUT, RsdHandshake::new(rsd_stream))
                        .await
                        .map_err(|_| "ios_coredevice_rsd_handshake_timeout".to_string())?
                        .map_err(|e| format!("ios_coredevice_rsd_handshake_failed: {e}"))?;
                (CoreDeviceTunnelLink::Userspace(adapter), handshake)
            }
            CoreDeviceTransport::MacosNativeWiFi { udid } => {
                let conn = connect_macos_native_rsd(&udid).await?;
                let tunnel_ip = conn.handle.tunnel_ip;
                (
                    CoreDeviceTunnelLink::NativeKernel {
                        tunnel_ip,
                        local_ip: conn.local_ip,
                        handle: Some(conn.handle),
                    },
                    conn.handshake,
                )
            }
            CoreDeviceTransport::WifiRemotePairing {
                addr,
                mut pairing_file,
                sending_host,
            } => {
                let (mut adapter, rsd_port) =
                    connect_wifi_rsd_tunnel(addr, &mut pairing_file, &sending_host).await?;
                let rsd_stream =
                    tokio::time::timeout(RSD_HANDSHAKE_TIMEOUT, adapter.connect(rsd_port))
                        .await
                        .map_err(|_| "ios_coredevice_rsd_connect_timeout".to_string())?
                        .map_err(|e| format!("ios_coredevice_rsd_connect_failed: {e}"))?;
                let handshake =
                    tokio::time::timeout(RSD_HANDSHAKE_TIMEOUT, RsdHandshake::new(rsd_stream))
                        .await
                        .map_err(|_| "ios_coredevice_rsd_handshake_timeout".to_string())?
                        .map_err(|e| format!("ios_coredevice_rsd_handshake_failed: {e}"))?;
                (CoreDeviceTunnelLink::Userspace(adapter), handshake)
            }
        };
        let caps = CoreDeviceCaps::from_handshake(&handshake);
        Ok(Self {
            link,
            handshake,
            caps,
            endpoint_key,
            last_used: Instant::now(),
            cached_orientation: None,
            cached_app_metadata: None,
        })
    }

    fn touch(&mut self) {
        self.last_used = Instant::now();
    }

    /// Open `DisplayAuthGate` strictly for the duration of one HID gesture or power button press.
    /// Never persist on `CoreDeviceSession`, because an active `displayservice` stream sets
    /// `DeviceIsBeingObservedRemotely=YES` on iOS and hardware-mutes the microphone.
    async fn start_ephemeral_auth_gate(&mut self) -> Result<Option<DisplayAuthGate>, String> {
        if !self.caps.has_display_service {
            return Ok(None);
        }
        let gate = DisplayAuthGate::start(&mut self.link, &self.handshake).await?;
        tokio::time::sleep(DISPLAY_AUTH_SETTLE_DELAY).await;
        Ok(Some(gate))
    }

    async fn take_screenshot_with_format(&mut self, format: ImageFormat) -> Result<Vec<u8>, String> {
        let stream = open_service_stream(&mut self.link, &self.handshake, SVC_SCREENCAPTURE).await?;
        let mut client = tokio::time::timeout(
            RSD_OP_TIMEOUT,
            <ScreenCaptureServiceClient<RsdStream> as RsdService>::from_stream(stream),
        )
        .await
        .map_err(|_| "ios_coredevice_screencapture_timeout".to_string())?
        .map_err(|e| format!("ios_coredevice_screencapture_connect_failed: {e}"))?;

        let bytes = tokio::time::timeout(
            RSD_OP_TIMEOUT,
            client.take_screenshot(None, format),
        )
        .await
        .map_err(|_| "ios_coredevice_screenshot_timeout".to_string())?
        .map_err(|e| format!("ios_coredevice_screenshot_failed: {e}"))?;

        if bytes.is_empty() {
            return Err("ios_coredevice_screenshot_empty".to_string());
        }
        Ok(bytes)
    }

    async fn capture_screenshot(&mut self) -> Result<Vec<u8>, String> {
        if !self.caps.has_screencapture {
            return Err("ios_coredevice_screencapture_unavailable".to_string());
        }
        // Prefer smaller JPEG frames to reduce USB/Wi-Fi transfer and decode overhead;
        // fall back cleanly on a fresh stream to PNG when a device rejects or returns empty JPEG.
        let image = capture_jpeg_with_png_fallback(self, |session, format| {
            Box::pin(session.take_screenshot_with_format(format))
        })
        .await?;
        if let Some((w, h)) = parse_image_dimensions(&image) {
            let now = Instant::now();
            match &mut self.cached_orientation {
                Some(cache) => cache.record_png(w, h, now, ORIENTATION_CACHE_TTL),
                None => {
                    self.cached_orientation = Some(OrientationCache {
                        orientation: orientation_from_dimensions(w, h),
                        portrait_size: infer_ios_logical_portrait_size(w, h),
                        exact_four_way: false,
                        updated_at: now,
                    });
                }
            }
        }
        self.touch();
        Ok(image)
    }

    async fn foreground_app(&mut self) -> Result<Option<ForegroundAppInfo>, String> {
        let res = query_dvt_foreground_app(
            &mut self.link,
            &self.handshake,
            self.caps.has_app_service,
            self.caps.has_dvt_servicehub,
            &mut self.cached_app_metadata,
        )
        .await;
        self.touch();
        res
    }

    async fn query_deviceinfo_orientation(&mut self) -> Option<ScreenOrientation> {
        if !self.caps.has_device_info {
            return None;
        }
        let stream = tokio::time::timeout(
            DEVICEINFO_TIMEOUT,
            open_service_stream(&mut self.link, &self.handshake, SVC_DEVICEINFO),
        )
        .await
        .ok()?
        .ok()?;
        let mut client =
            tokio::time::timeout(DEVICEINFO_TIMEOUT, CoreDeviceServiceClient::new(stream))
                .await
                .ok()?
                .ok()?;
        let plist_val = tokio::time::timeout(
            DEVICEINFO_TIMEOUT,
            client.invoke(FEATURE_GET_DISPLAY_INFO, Some(Default::default())),
        )
        .await
        .ok()?
        .ok()?;
        let json = serde_json::to_value(&plist_val).ok()?;
        parse_deviceinfo_orientation_json(&json)
    }

    async fn resolve_orientation(&mut self) -> (ScreenOrientation, (u32, u32)) {
        let now = Instant::now();
        if let Some(cache) = self.cached_orientation {
            if cache.is_fresh_for_gesture(self.caps.has_device_info, now, ORIENTATION_CACHE_TTL) {
                return (cache.orientation, cache.portrait_size);
            }
        }
        let prev_portrait = self
            .cached_orientation
            .map(|c| c.portrait_size)
            .unwrap_or((390, 844));
        if let Some(orient) = self.query_deviceinfo_orientation().await {
            self.cached_orientation = Some(OrientationCache {
                orientation: orient,
                portrait_size: prev_portrait,
                exact_four_way: true,
                updated_at: Instant::now(),
            });
            return (orient, prev_portrait);
        }
        // If `deviceinfo` is unavailable or timed out, reuse a fresh PNG-inferred cache
        // before paying for an extra screenshot capture.
        if let Some(cache) = self.cached_orientation {
            if !cache.exact_four_way && cache.updated_at.elapsed() < ORIENTATION_CACHE_TTL {
                return (cache.orientation, cache.portrait_size);
            }
        }
        if self.caps.has_screencapture {
            if let Ok(image) = self.capture_screenshot().await {
                if let Some((w, h)) = parse_image_dimensions(&image) {
                    return (
                        orientation_from_dimensions(w, h),
                        infer_ios_logical_portrait_size(w, h),
                    );
                }
            }
        }
        (ScreenOrientation::Portrait, prev_portrait)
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
        let gate = self.start_ephemeral_auth_gate().await?;
        self.touch();
        let res = self
            .perform_gesture_with_gate(gesture, coords, orientation, portrait_size)
            .await;
        finish_with_gate_shutdown(gate, res, DisplayAuthGate::shutdown).await
    }

    async fn perform_gesture_with_gate(
        &mut self,
        gesture: PhoneGestureKind,
        coords: Option<(f32, f32)>,
        orientation: ScreenOrientation,
        portrait_size: (u32, u32),
    ) -> Result<(), String> {
        if gesture == PhoneGestureKind::KeyHome {
            if self.caps.has_hid_indigo {
                let link = &mut self.link;
                let handshake = &self.handshake;
                let home_res = run_with_timeout(
                    INDIGO_BUTTON_TIMEOUT,
                    "ios_coredevice_indigo_home_timeout",
                    async {
                        let xpc = connect_xpc(link, handshake, SVC_HID_INDIGO).await?;
                        let mut indigo = IndigoHidClient::new(xpc);
                        indigo
                            .send_button(
                                HID_USAGE_PAGE_CONSUMER,
                                HID_USAGE_CONSUMER_MENU,
                                ButtonState::Down,
                            )
                            .await
                            .map_err(|e| format!("ios_coredevice_home_down_failed: {e}"))?;
                        tokio::time::sleep(Duration::from_millis(60)).await;
                        indigo
                            .send_button(
                                HID_USAGE_PAGE_CONSUMER,
                                HID_USAGE_CONSUMER_MENU,
                                ButtonState::Up,
                            )
                            .await
                            .map_err(|e| format!("ios_coredevice_home_up_failed: {e}"))?;
                        Ok(())
                    },
                )
                .await;
                if home_res.is_ok() {
                    return Ok(());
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
            let xpc = connect_xpc(&mut self.link, &self.handshake, SVC_HID_UNIVERSAL).await?;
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

        let xpc = connect_xpc(&mut self.link, &self.handshake, SVC_HID_INDIGO).await?;
        let mut indigo = IndigoHidClient::new(xpc);

        let (pw, ph) = (portrait_size.0 as f64, portrait_size.1 as f64);
        let sx = px1 as f64 * pw;
        let sy = py1 as f64 * ph;
        let ex = px2 as f64 * pw;
        let ey = py2 as f64 * ph;

        run_with_timeout(RSD_OP_TIMEOUT, "ios_coredevice_indigo_swipe_timeout", async {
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
        })
        .await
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
            let xpc = connect_xpc(&mut self.link, &self.handshake, SVC_HID_UNIVERSAL).await?;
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

        let xpc = connect_xpc(&mut self.link, &self.handshake, SVC_HID_INDIGO).await?;
        let mut indigo = IndigoHidClient::new(xpc);
        let pt = (px as f64 * portrait_size.0 as f64, py as f64 * portrait_size.1 as f64);
        run_with_timeout(RSD_OP_TIMEOUT, "ios_coredevice_indigo_tap_timeout", async {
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
        })
        .await
    }

    async fn press_power_button(&mut self) -> Result<(), String> {
        if !self.caps.has_hid_indigo {
            return Err("ios_coredevice_indigo_unavailable".to_string());
        }
        let gate = self.start_ephemeral_auth_gate().await?;
        let res = self.press_power_button_with_gate().await;
        self.touch();
        finish_with_gate_shutdown(gate, res, DisplayAuthGate::shutdown).await
    }

    async fn press_power_button_with_gate(&mut self) -> Result<(), String> {
        let xpc = connect_xpc(&mut self.link, &self.handshake, SVC_HID_INDIGO).await?;
        let mut indigo = IndigoHidClient::new(xpc);
        run_with_timeout(RSD_OP_TIMEOUT, "ios_coredevice_power_timeout", async {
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
            Ok(())
        })
        .await
    }

    async fn shutdown(self) {
        self.link.shutdown().await;
    }
}

type DeviceSlot<S> = Arc<Mutex<Option<S>>>;

/// Per-UDID single-flight slot map so concurrent operations on the same device share one
/// warm session while operations on different devices run in parallel.
struct DeviceSlotMap<S> {
    slots: Arc<Mutex<HashMap<String, DeviceSlot<S>>>>,
}

impl<S> Clone for DeviceSlotMap<S> {
    fn clone(&self) -> Self {
        Self {
            slots: self.slots.clone(),
        }
    }
}

impl<S> Default for DeviceSlotMap<S> {
    fn default() -> Self {
        Self::new()
    }
}

impl<S> DeviceSlotMap<S> {
    fn new() -> Self {
        Self {
            slots: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    async fn slot(&self, udid: &str) -> DeviceSlot<S> {
        let mut map = self.slots.lock().await;
        map.entry(udid.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(None)))
            .clone()
    }

    async fn snapshot_slots(&self) -> Vec<(String, DeviceSlot<S>)> {
        let map = self.slots.lock().await;
        map.iter().map(|(k, v)| (k.clone(), v.clone())).collect()
    }

    async fn drain_slots(&self) -> Vec<(String, DeviceSlot<S>)> {
        let mut map = self.slots.lock().await;
        map.drain().collect()
    }

    /// Remove empty slots that have no external waiters or holders.
    ///
    /// A slot with `Arc::strong_count > 1` is actively referenced by another task (even if
    /// its inner `Option<S>` is temporarily `None` during connect/retry) and MUST stay so
    /// per-UDID serialization is preserved.
    async fn prune_unused_empty_slots(&self) {
        let mut map = self.slots.lock().await;
        map.retain(|_, slot| {
            if Arc::strong_count(slot) != 1 {
                return true;
            }
            match slot.try_lock() {
                Ok(guard) => guard.is_some(),
                Err(_) => true,
            }
        });
    }

    async fn take_expired(&self, is_expired: impl Fn(&S) -> bool) -> Vec<S> {
        let snapshot = self.snapshot_slots().await;
        let mut expired = Vec::new();
        for (_, slot) in &snapshot {
            if let Ok(mut guard) = slot.try_lock() {
                if guard.as_ref().is_some_and(&is_expired) {
                    if let Some(session) = guard.take() {
                        expired.push(session);
                    }
                }
            }
        }
        drop(snapshot);
        self.prune_unused_empty_slots().await;
        expired
    }
}

/// Thread-safe cache of CoreDevice RSD sessions serialized per device UDID.
#[derive(Clone, Default)]
pub struct CoreDeviceSessionManager {
    device_slots: DeviceSlotMap<CoreDeviceSession>,
    last_orientations: Arc<std::sync::Mutex<HashMap<String, ScreenOrientation>>>,
}

/// Returns true strictly for failures guaranteed to happen BEFORE any HID or
/// CoreDevice command bytes are sent on a `WifiRemotePairing` transport (TCP connect,
/// RemotePairing handshake/verify, TLS-PSK tunnel, RSD connect/handshake).
/// Callers may safely switch to another mDNS endpoint only for these errors.
pub fn is_wifi_pre_command_error(err: &str) -> bool {
    err.starts_with("ios_wifi_rp_")
        || err.starts_with("ios_wifi_remote_pairing_rejected")
        || err.starts_with("ios_coredevice_rsd_connect_")
        || err.starts_with("ios_coredevice_rsd_handshake_")
}

impl CoreDeviceSessionManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Return the most recently detected orientation for `udid`, if known.
    pub fn last_orientation(&self, udid: &str) -> Option<ScreenOrientation> {
        self.last_orientations.lock().ok()?.get(udid).copied()
    }

    /// Update the cached orientation from a screenshot image's dimensions (PNG or JPEG) when a
    /// fallback backend (e.g. `devicectl`, `screenshotr`, or WDA) supplied the image.
    pub fn record_orientation_from_png(&self, udid: &str, image: &[u8]) {
        if let Some((w, h)) = parse_image_dimensions(image) {
            let inferred = orientation_from_dimensions(w, h);
            if let Ok(mut map) = self.last_orientations.lock() {
                let next = match map.get(udid).copied() {
                    Some(prev) if prev.is_landscape() == inferred.is_landscape() => prev,
                    _ => inferred,
                };
                map.insert(udid.to_string(), next);
            }
        }
    }

    /// Shut down and remove any cached CoreDevice session for `udid` (e.g. on Wi-Fi drop/IP change).
    pub async fn evict_session(&self, udid: &str) {
        let slot = self.device_slots.slot(udid).await;
        let removed = {
            let mut guard = slot.lock().await;
            guard.take()
        };
        drop(slot);
        if let Some(session) = removed {
            session.shutdown().await;
        }
        self.device_slots.prune_unused_empty_slots().await;
    }

    fn record_orientation(&self, udid: &str, session: &CoreDeviceSession) {
        if let Some(cache) = session.cached_orientation {
            if let Ok(mut map) = self.last_orientations.lock() {
                map.insert(udid.to_string(), cache.orientation);
            }
        }
    }

    async fn evict_expired(&self) {
        let now = Instant::now();
        let expired = self
            .device_slots
            .take_expired(|s| now.saturating_duration_since(s.last_used) >= IDLE_SESSION_TTL)
            .await;
        for session in expired {
            session.shutdown().await;
        }
    }

    async fn ensure_slot_session<'a>(
        guard: &'a mut Option<CoreDeviceSession>,
        transport: &CoreDeviceTransport,
    ) -> Result<&'a mut CoreDeviceSession, String> {
        let wanted_endpoint = transport.endpoint_key();
        if guard.as_ref().is_some_and(|s| s.endpoint_key != wanted_endpoint) {
            if let Some(old) = guard.take() {
                old.shutdown().await;
            }
        }
        if guard.is_none() {
            *guard = Some(CoreDeviceSession::connect(transport.clone()).await?);
        } else if let Some(s) = guard.as_mut() {
            s.touch();
        }
        Ok(guard.as_mut().expect("session inserted above"))
    }

    /// Return the CoreDevice capabilities for a USB or Wi-Fi RemotePairing device,
    /// surfacing explicit connection errors (e.g. `ios_wifi_remote_pairing_rejected`).
    pub async fn probe_capabilities_checked(
        &self,
        udid: &str,
        transport: CoreDeviceTransport,
    ) -> Result<CoreDeviceCaps, String> {
        self.evict_expired().await;
        let slot = self.device_slots.slot(udid).await;
        let mut guard = slot.lock().await;
        let session = Self::ensure_slot_session(&mut guard, &transport).await?;
        let caps = session.caps.clone();
        self.record_orientation(udid, session);
        Ok(caps)
    }

    /// Return the CoreDevice capabilities for a USB or Wi-Fi RemotePairing device (cached).
    pub async fn probe_capabilities(
        &self,
        udid: &str,
        transport: CoreDeviceTransport,
    ) -> CoreDeviceCaps {
        self.probe_capabilities_checked(udid, transport)
            .await
            .unwrap_or_default()
    }

    /// Capture a screenshot (JPEG-first with PNG fallback) over CoreDevice `ScreenCaptureServiceClient`, reconnecting once on error.
    pub async fn capture_screenshot(
        &self,
        udid: String,
        transport: CoreDeviceTransport,
    ) -> Result<Vec<u8>, String> {
        self.evict_expired().await;
        let slot = self.device_slots.slot(&udid).await;
        let mut guard = slot.lock().await;
        for attempt in 0..2 {
            let res = {
                let session = Self::ensure_slot_session(&mut guard, &transport).await?;
                let capture = session.capture_screenshot().await;
                if capture.is_ok() {
                    self.record_orientation(&udid, session);
                }
                capture
            };
            match res {
                Ok(png) => return Ok(png),
                Err(err)
                    if attempt == 0
                        && !err.contains("unavailable")
                        && !err.starts_with("ios_wifi_remote_pairing_rejected")
                        && !err.starts_with(MACOS_LOCAL_NETWORK_PERMISSION_ERR) =>
                {
                    if let Some(old) = guard.take() {
                        old.shutdown().await;
                    }
                    continue;
                }
                Err(err) => {
                    if let Some(old) = guard.take() {
                        old.shutdown().await;
                    }
                    return Err(err);
                }
            }
        }
        Err("ios_coredevice_screenshot_failed".to_string())
    }

    /// Query the active foreground app over CoreDevice/DVT (`sysmontap` + cached `list_apps`).
    pub async fn foreground_app(
        &self,
        udid: String,
        transport: CoreDeviceTransport,
    ) -> Result<Option<ForegroundAppInfo>, String> {
        self.evict_expired().await;
        let slot = self.device_slots.slot(&udid).await;
        let mut guard = slot.lock().await;
        for attempt in 0..2 {
            let res = {
                let session = Self::ensure_slot_session(&mut guard, &transport).await?;
                session.foreground_app().await
            };
            match res {
                Ok(app) => return Ok(app),
                Err(err)
                    if attempt == 0
                        && !err.contains("unavailable")
                        && !err.starts_with("ios_wifi_remote_pairing_rejected")
                        && !err.starts_with(MACOS_LOCAL_NETWORK_PERMISSION_ERR) =>
                {
                    if let Some(old) = guard.take() {
                        old.shutdown().await;
                    }
                    continue;
                }
                Err(err) => {
                    if let Some(old) = guard.take() {
                        old.shutdown().await;
                    }
                    return Err(err);
                }
            }
        }
        Ok(None)
    }

    /// Execute a gesture over CoreDevice RSD HID, automatically adapting to landscape orientation.
    pub async fn perform_gesture(
        &self,
        udid: String,
        transport: CoreDeviceTransport,
        gesture: PhoneGestureKind,
        coords: Option<(f32, f32)>,
    ) -> Result<(), String> {
        self.evict_expired().await;
        let slot = self.device_slots.slot(&udid).await;
        let mut guard = slot.lock().await;
        let is_wifi_rp = matches!(transport, CoreDeviceTransport::WifiRemotePairing { .. });
        for attempt in 0..2 {
            let res = {
                let session = Self::ensure_slot_session(&mut guard, &transport).await?;
                let action = session.perform_gesture(gesture, coords).await;
                if action.is_ok() {
                    self.record_orientation(&udid, session);
                }
                action
            };
            match res {
                Ok(()) => return Ok(()),
                Err(err)
                    if attempt == 0
                        && !is_wifi_rp
                        && !err.starts_with("ios_wda_or_rsd_required")
                        && !err.starts_with("ios_wifi_remote_pairing_rejected")
                        && !err.starts_with(MACOS_LOCAL_NETWORK_PERMISSION_ERR) =>
                {
                    if let Some(old) = guard.take() {
                        old.shutdown().await;
                    }
                    continue;
                }
                Err(err) => {
                    if let Some(old) = guard.take() {
                        old.shutdown().await;
                    }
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
        transport: CoreDeviceTransport,
    ) -> Result<(), String> {
        self.evict_expired().await;
        let slot = self.device_slots.slot(&udid).await;
        let mut guard = slot.lock().await;
        let res = {
            let session = Self::ensure_slot_session(&mut guard, &transport).await?;
            let action = session.press_power_button().await;
            if action.is_ok() {
                self.record_orientation(&udid, session);
            }
            action
        };
        match res {
            Ok(()) => Ok(()),
            Err(err) => {
                if let Some(old) = guard.take() {
                    old.shutdown().await;
                }
                Err(err)
            }
        }
    }

    /// Shut down and clear all cached CoreDevice sessions.
    pub async fn shutdown_all(&self) {
        let drained = self.device_slots.drain_slots().await;
        for (_, slot) in drained {
            let removed = {
                let mut guard = slot.lock().await;
                guard.take()
            };
            if let Some(session) = removed {
                session.shutdown().await;
            }
        }
    }
}

#[cfg(test)]
#[path = "ios_coredevice_tests.rs"]
mod tests;
