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
use crate::phone::ios_macos_native_tunnel::{
    connect_macos_native_rsd, MacosNativeTunnelHandle, MACOS_LOCAL_NETWORK_PERMISSION_ERR,
};
use crate::phone::ios_remote_pairing::connect_wifi_rsd_tunnel;
use crate::phone::orientation::{
    directional_gesture_norm, infer_ios_logical_portrait_size,
    map_visual_norm_to_portrait_digitizer, norm_to_u16_digitizer, orientation_from_dimensions,
    ScreenOrientation,
};
use crate::phone::parse_png_dimensions;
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
const RSD_OP_TIMEOUT: Duration = Duration::from_secs(12);
const DEVICEINFO_TIMEOUT: Duration = Duration::from_secs(3);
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
const SVC_DEVICEINFO: &str = "com.apple.coredevice.deviceinfo";
const FEATURE_GET_DISPLAY_INFO: &str = "com.apple.coredevice.feature.getdisplayinfo";

/// Consumer Page Home/Menu button usage for `IndigoHidClient::send_button`.
const HID_USAGE_PAGE_CONSUMER: u64 = 0x0C;
const HID_USAGE_CONSUMER_MENU: u64 = 0x40;
/// Consumer Page Power/Sleep button usage for `IndigoHidClient::send_button`.
const HID_USAGE_CONSUMER_POWER: u64 = 0x30;

type RsdStream = Box<dyn ReadWrite + 'static>;

enum RtpUdpSocket {
    Userspace(UdpSocketHandle),
    Native(tokio::net::UdpSocket),
}

enum CoreDeviceTunnelLink {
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
                let udp = adapter
                    .bind_udp(0)
                    .await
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
                let _ = adapter.close().await;
            }
            Self::NativeKernel { handle, .. } => {
                if let Some(h) = handle {
                    h.close().await;
                }
            }
        }
    }
}

async fn open_service_stream(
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
    let mut xpc = RemoteXpcClient::new(stream)
        .await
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
    auth_gate: Option<DisplayAuthGate>,
    last_used: Instant,
    cached_orientation: Option<OrientationCache>,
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
        let gate = DisplayAuthGate::start(&mut self.link, &self.handshake).await?;
        self.auth_gate = Some(gate);
        Ok(())
    }

    async fn capture_screenshot(&mut self) -> Result<Vec<u8>, String> {
        if !self.caps.has_screencapture {
            return Err("ios_coredevice_screencapture_unavailable".to_string());
        }
        let stream = open_service_stream(&mut self.link, &self.handshake, SVC_SCREENCAPTURE).await?;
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
        Ok(png)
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
            if let Ok(png) = self.capture_screenshot().await {
                if let Some((w, h)) = parse_png_dimensions(&png) {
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
        self.ensure_auth_gate().await?;
        self.touch();

        if gesture == PhoneGestureKind::KeyHome {
            if self.caps.has_hid_indigo {
                if let Ok(xpc) = connect_xpc(&mut self.link, &self.handshake, SVC_HID_INDIGO).await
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
        let xpc = connect_xpc(&mut self.link, &self.handshake, SVC_HID_INDIGO).await?;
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
        self.link.shutdown().await;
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

    /// Update the cached orientation from a screenshot PNG's dimensions when a fallback
    /// backend (e.g. `devicectl`, `screenshotr`, or WDA) supplied the image.
    pub fn record_orientation_from_png(&self, udid: &str, png: &[u8]) {
        if let Some((w, h)) = parse_png_dimensions(png) {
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
        let removed = self.sessions.lock().await.remove(udid);
        if let Some(session) = removed {
            session.shutdown().await;
        }
    }

    fn record_orientation(&self, udid: &str, session: &CoreDeviceSession) {
        if let Some(cache) = session.cached_orientation {
            if let Ok(mut map) = self.last_orientations.lock() {
                map.insert(udid.to_string(), cache.orientation);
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
        transport: CoreDeviceTransport,
    ) -> Result<CoreDeviceSession, String> {
        let wanted_endpoint = transport.endpoint_key();
        let existing = self.sessions.lock().await.remove(udid);
        if let Some(mut s) = existing {
            if s.endpoint_key == wanted_endpoint {
                s.touch();
                return Ok(s);
            }
            s.shutdown().await;
        }
        CoreDeviceSession::connect(transport).await
    }

    async fn checkin(&self, udid: String, session: CoreDeviceSession) {
        self.record_orientation(&udid, &session);
        let previous = self.sessions.lock().await.insert(udid, session);
        if let Some(old) = previous {
            old.shutdown().await;
        }
    }

    /// Return the CoreDevice capabilities for a USB or Wi-Fi RemotePairing device,
    /// surfacing explicit connection errors (e.g. `ios_wifi_remote_pairing_rejected`).
    pub async fn probe_capabilities_checked(
        &self,
        udid: &str,
        transport: CoreDeviceTransport,
    ) -> Result<CoreDeviceCaps, String> {
        self.evict_expired().await;
        let wanted_endpoint = transport.endpoint_key();
        let stale = {
            let mut map = self.sessions.lock().await;
            if let Some(session) = map.get_mut(udid) {
                if session.endpoint_key == wanted_endpoint {
                    session.touch();
                    return Ok(session.caps.clone());
                }
            }
            map.remove(udid)
        };
        if let Some(old) = stale {
            old.shutdown().await;
        }
        let session = CoreDeviceSession::connect(transport).await?;
        let caps = session.caps.clone();
        self.checkin(udid.to_string(), session).await;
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

    /// Capture a PNG screenshot over CoreDevice `ScreenCaptureServiceClient`, reconnecting once on error.
    pub async fn capture_screenshot(
        &self,
        udid: String,
        transport: CoreDeviceTransport,
    ) -> Result<Vec<u8>, String> {
        self.evict_expired().await;
        for attempt in 0..2 {
            let mut session = self.checkout_or_connect(&udid, transport.clone()).await?;
            match session.capture_screenshot().await {
                Ok(png) => {
                    self.checkin(udid, session).await;
                    return Ok(png);
                }
                Err(err)
                    if attempt == 0
                        && !err.contains("unavailable")
                        && !err.starts_with("ios_wifi_remote_pairing_rejected")
                        && !err.starts_with(MACOS_LOCAL_NETWORK_PERMISSION_ERR) =>
                {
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
        transport: CoreDeviceTransport,
        gesture: PhoneGestureKind,
        coords: Option<(f32, f32)>,
    ) -> Result<(), String> {
        self.evict_expired().await;
        for attempt in 0..2 {
            let mut session = self.checkout_or_connect(&udid, transport.clone()).await?;
            match session.perform_gesture(gesture, coords).await {
                Ok(()) => {
                    self.checkin(udid, session).await;
                    return Ok(());
                }
                Err(err)
                    if attempt == 0
                        && !err.starts_with("ios_wda_or_rsd_required")
                        && !err.starts_with("ios_wifi_remote_pairing_rejected")
                        && !err.starts_with(MACOS_LOCAL_NETWORK_PERMISSION_ERR) =>
                {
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
        transport: CoreDeviceTransport,
    ) -> Result<(), String> {
        self.evict_expired().await;
        let mut session = self.checkout_or_connect(&udid, transport).await?;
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
            has_device_info: true,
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

    #[test]
    fn parses_four_way_deviceinfo_orientation_tokens() {
        let cases = [
            ("rot0", ScreenOrientation::Portrait),
            ("portrait", ScreenOrientation::Portrait),
            ("rot90", ScreenOrientation::LandscapeRight),
            ("landscapeRight", ScreenOrientation::LandscapeRight),
            ("rot180", ScreenOrientation::PortraitUpsideDown),
            ("portraitUpsideDown", ScreenOrientation::PortraitUpsideDown),
            ("rot270", ScreenOrientation::LandscapeLeft),
            ("landscapeLeft", ScreenOrientation::LandscapeLeft),
        ];
        for (token, expected) in cases {
            let payload = serde_json::json!({
                "displays": [
                    { "primary": false, "currentOrientation": "rot0" },
                    { "primary": true, "currentOrientation": token }
                ]
            });
            assert_eq!(
                parse_deviceinfo_orientation_json(&payload),
                Some(expected),
                "token={token}"
            );
        }

        let fallback = serde_json::json!({
            "displays": [],
            "orientation": {
                "currentDeviceNonFlatOrientation": "landscapeRight",
                "currentDeviceOrientation": "portrait"
            }
        });
        assert_eq!(
            parse_deviceinfo_orientation_json(&fallback),
            Some(ScreenOrientation::LandscapeRight)
        );
        let fallback_second = serde_json::json!({
            "orientation": {
                "currentDeviceNonFlatOrientation": "faceUp",
                "currentDeviceOrientation": "portraitUpsideDown"
            }
        });
        assert_eq!(
            parse_deviceinfo_orientation_json(&fallback_second),
            Some(ScreenOrientation::PortraitUpsideDown)
        );
        assert_eq!(parse_deviceinfo_orientation_json(&serde_json::json!({})), None);
    }

    #[test]
    fn orientation_cache_prevents_png_from_starving_four_way_deviceinfo() {
        let t0 = Instant::now();
        let ttl = Duration::from_secs(5);

        // Coarse PNG-only cache must NOT satisfy gesture resolution when deviceinfo is advertised.
        let mut cache = OrientationCache {
            orientation: ScreenOrientation::LandscapeLeft,
            portrait_size: (390, 844),
            exact_four_way: false,
            updated_at: t0,
        };
        assert!(!cache.is_fresh_for_gesture(true, t0 + Duration::from_secs(1), ttl));
        assert!(cache.is_fresh_for_gesture(false, t0 + Duration::from_secs(1), ttl));

        // Exact 4-way reading IS fresh within TTL, and a matching PNG capture must NOT refresh TTL
        // or overwrite LandscapeRight with coarse LandscapeLeft.
        cache.orientation = ScreenOrientation::LandscapeRight;
        cache.exact_four_way = true;
        cache.updated_at = t0;
        let t3 = t0 + Duration::from_secs(3);
        cache.record_png(2532, 1170, t3, ttl);
        assert_eq!(cache.orientation, ScreenOrientation::LandscapeRight);
        assert!(cache.exact_four_way);
        assert_eq!(cache.updated_at, t0);
        assert!(cache.is_fresh_for_gesture(true, t0 + Duration::from_secs(4), ttl));
        assert!(!cache.is_fresh_for_gesture(true, t0 + Duration::from_secs(6), ttl));

        // A portrait/landscape flip invalidates the stale exact 4-way orientation immediately.
        let t2 = t0 + Duration::from_secs(2);
        cache.record_png(1170, 2532, t2, ttl);
        assert_eq!(cache.orientation, ScreenOrientation::Portrait);
        assert!(!cache.exact_four_way);
        assert_eq!(cache.updated_at, t2);
        assert!(!cache.is_fresh_for_gesture(true, t2 + Duration::from_millis(500), ttl));
    }
}
