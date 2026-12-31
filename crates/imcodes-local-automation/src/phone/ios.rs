//! Pure-Rust iOS phone backend backed by `idevice` (zero Python, zero OpenSSL).
//!
//! Supports BOTH USB (`UsbmuxdProvider` + `CoreDeviceProxy`) and pure Wi-Fi (no USB cable
//! required once paired on the same LAN):
//! - Classic `usbmuxd` / lockdownd over TCP 62078: device listing, device info & `diagnostics_relay`
//!   native lock (`Sleep`)
//! - CoreDevice RSD (iOS 17+/26+/27+):
//!   - USB: `CoreDeviceProxy` -> `jktcp` -> `RsdHandshake`
//!   - Pure Wi-Fi: `_remotepairing._tcp` (port 49152) TLS-PSK `CdTunnel` -> `AdapterHandle` ->
//!     `RsdHandshake` using a persisted `RpPairingFile` (provisioned once via USB pinless
//!     `RemotePairingLockdownService` or zero-USB iOS 27 `PairableHost`).
//!   - Runs `ScreenCaptureServiceClient` screenshots (`coredevice_screenshot` + `ocr`) and
//!     `DisplayServiceClient`-gated `UniversalHidServiceClient` / `IndigoHidClient` touch/swipe/
//!     button gestures (`coredevice_hid`, `swipe`, `tap`) with automatic landscape adaptation.
//! - `screenshotr`: classic screenshot capture fallback (DDI / Developer Mode)
//! - `wda`: accessibility UI-tree text (`source`), screenshot, tap, swipe, and hardware button
//!   when WebDriverAgent is running on the device.

use crate::config::{PhoneGestureKind, PhonePlatform, ScanRegion};
use crate::ocr::{BoxFuture, TextHit};
use crate::phone::ios_coredevice::{
    is_wifi_pre_command_error, CoreDeviceCaps, CoreDeviceSessionManager, CoreDeviceTransport,
    IosProvider,
};
use crate::phone::ios_macos_native_tunnel::MACOS_LOCAL_NETWORK_PERMISSION_ERR;
use crate::phone::ios_mdns::{
    browse_remotepairing_services, match_discovered_services_for_pairing, normalize_ip_addr,
    DiscoveredRemotePairingService, DEFAULT_MDNS_BROWSE_TIMEOUT,
};
use crate::phone::ios_remote_pairing::{
    default_pairing_data_dir, list_paired_devices, load_paired_device_meta, load_pairing_file,
    pair_via_usb_lockdown, pair_via_wireless_pairable_host, update_paired_device_endpoint,
    IosWifiPairMode, IosWifiPairingResult, PairedIosDeviceMeta, DEFAULT_HOST_NAME,
    DEFAULT_REMOTE_PAIRING_PORT,
};
pub use crate::phone::ios_wifi_discovery::{
    classify_macos_native_probe_error, classify_wifi_device_status, extract_mdns_hostnames,
    parse_devicectl_devices_json, parse_devicectl_entries_json, probe_wifi_ports,
    probe_wifi_ports_with_port, sort_probe_addrs, DevicectlDeviceEntry, WifiEndpoint,
    WifiPortProbe, LOCKDOWN_TCP_PORT,
};
#[cfg(target_os = "macos")]
use crate::phone::ios_wifi_discovery::{capture_devicectl_screenshot, list_devicectl_entries};
use crate::phone::orientation::{
    directional_gesture_norm, oriented_viewport_dimensions, parse_wda_orientation,
};
use crate::phone::xml_tree::parse_ios_wda_source_xml;
use crate::phone::ios_foreground::{probe_usb_foreground_app, query_wda_foreground_app};
use crate::phone::{filter_hits_by_region, ForegroundAppInfo, PhoneBackend, PhoneDeviceInfo};
use idevice::provider::TcpProvider;
use idevice::remote_pairing::RpPairingFile;
use idevice::services::diagnostics_relay::DiagnosticsRelayClient;
use idevice::services::lockdown::LockdownClient;
use idevice::services::screenshotr::ScreenshotService;
use idevice::services::wda::WdaClient;
use idevice::usbmuxd::{Connection, UsbmuxdAddr, UsbmuxdConnection};
use idevice::IdeviceService;
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

const DEFAULT_LABEL: &str = "imcodes-local-automation";
const WDA_TIMEOUT: Duration = Duration::from_secs(6);
const WIFI_RESOLVE_TIMEOUT: Duration = Duration::from_millis(1500);
const WIFI_DISCOVERY_BUDGET: Duration = Duration::from_secs(4);
const MAX_LIST_CANDIDATES_PER_DEVICE: usize = 8;

pub struct IosBackend {
    coredevice: CoreDeviceSessionManager,
    wifi_cache: Arc<StdMutex<HashMap<String, (WifiEndpoint, u16)>>>,
    data_dir: PathBuf,
    sending_host: String,
    #[cfg(test)]
    mdns_services_override: Arc<StdMutex<Option<Vec<DiscoveredRemotePairingService>>>>,
    #[cfg(test)]
    mdns_browse_count: Arc<std::sync::atomic::AtomicUsize>,
}

impl Default for IosBackend {
    fn default() -> Self {
        Self::new()
    }
}

enum ResolvedIosDevice {
    Usb(idevice::provider::UsbmuxdProvider),
    Wifi {
        endpoint: WifiEndpoint,
        rp_port: u16,
        ports: WifiPortProbe,
        lockdown_provider: Option<IosProvider>,
    },
}

impl IosBackend {
    pub fn new() -> Self {
        Self::with_data_dir(default_pairing_data_dir())
    }

    pub fn with_data_dir(data_dir: PathBuf) -> Self {
        Self {
            coredevice: CoreDeviceSessionManager::new(),
            wifi_cache: Arc::new(StdMutex::new(HashMap::new())),
            data_dir,
            sending_host: DEFAULT_HOST_NAME.to_string(),
            #[cfg(test)]
            mdns_services_override: Arc::new(StdMutex::new(None)),
            #[cfg(test)]
            mdns_browse_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        }
    }

    pub fn data_dir(&self) -> &std::path::Path {
        &self.data_dir
    }

    pub async fn shutdown(&self) {
        self.coredevice.shutdown_all().await;
    }

    fn cached_wifi_endpoint_with_port(&self, device_id: &str) -> Option<(WifiEndpoint, u16)> {
        self.wifi_cache.lock().ok()?.get(device_id).copied()
    }

    #[cfg(test)]
    fn cached_wifi_endpoint(&self, device_id: &str) -> Option<WifiEndpoint> {
        self.cached_wifi_endpoint_with_port(device_id)
            .map(|(ep, _)| ep)
    }

    fn cache_wifi_endpoint_with_port(&self, device_id: &str, ep: WifiEndpoint, rp_port: u16) {
        let port = if rp_port == 0 {
            DEFAULT_REMOTE_PAIRING_PORT
        } else {
            rp_port
        };
        if let Ok(mut map) = self.wifi_cache.lock() {
            map.insert(device_id.to_string(), (ep, port));
        }
    }

    #[cfg(test)]
    fn cache_wifi_endpoint(&self, device_id: &str, ep: WifiEndpoint) {
        self.cache_wifi_endpoint_with_port(device_id, ep, DEFAULT_REMOTE_PAIRING_PORT);
    }

    fn preferred_rp_port(&self, device_id: &str, meta: Option<&PairedIosDeviceMeta>) -> u16 {
        self.cached_wifi_endpoint_with_port(device_id)
            .map(|(_, p)| p)
            .or_else(|| meta.and_then(|m| m.last_port).filter(|p| *p != 0))
            .unwrap_or(DEFAULT_REMOTE_PAIRING_PORT)
    }

    async fn invalidate_wifi_state(&self, device_id: &str) {
        if let Ok(mut map) = self.wifi_cache.lock() {
            map.remove(device_id);
        }
        self.coredevice.evict_session(device_id).await;
    }

    fn load_rp_pairing(&self, device_id: &str) -> Option<RpPairingFile> {
        match load_pairing_file(&self.data_dir, device_id) {
            Ok(Some(rp)) => Some(rp),
            _ => None,
        }
    }

    async fn build_wifi_provider(
        &self,
        mux: &mut UsbmuxdConnection,
        device_id: &str,
        ep: WifiEndpoint,
        rp_port: u16,
    ) -> Result<IosProvider, String> {
        let pairing_file = mux
            .get_pair_record(device_id)
            .await
            .map_err(|e| format!("ios_pair_record_not_found: {e}"))?;
        self.cache_wifi_endpoint_with_port(device_id, ep, rp_port);
        Ok(IosProvider::Wifi(TcpProvider {
            addr: ep.addr,
            scope_id: ep.scope_id,
            pairing_file,
            label: DEFAULT_LABEL.to_string(),
        }))
    }

    async fn resolve_provider(&self, device_id: &str) -> Result<IosProvider, String> {
        match self.resolve_device(device_id).await? {
            ResolvedIosDevice::Usb(p) => Ok(IosProvider::Usb(p)),
            ResolvedIosDevice::Wifi {
                lockdown_provider: Some(p),
                ..
            } => Ok(p),
            ResolvedIosDevice::Wifi { .. } => {
                Err(format!("ios_wifi_lockdown_unavailable: {device_id} lockdownd port {LOCKDOWN_TCP_PORT} unavailable"))
            }
        }
    }

    async fn read_device_info_strings(provider: &IosProvider) -> (Option<String>, Option<String>) {
        let Ok(mut lockdown) = LockdownClient::connect(provider).await else {
            return (None, None);
        };
        let name = lockdown
            .get_value(Some("DeviceName"), None)
            .await
            .ok()
            .and_then(|v| v.as_string().map(str::to_string));
        let version = lockdown
            .get_value(Some("ProductVersion"), None)
            .await
            .ok()
            .and_then(|v| v.as_string().map(str::to_string));
        (name, version)
    }

    fn record_png_orientation(&self, device_id: &str, png: &[u8]) {
        self.coredevice.record_orientation_from_png(device_id, png);
    }

    /// Pair an iOS device for pure Wi-Fi CoreDevice RSD (`_remotepairing._tcp` TLS-PSK).
    ///
    /// - `Usb`: one-time pinless provisioning via USB `RemotePairingLockdownService`.
    /// - `Wireless`: zero-USB iOS 27 device-initiated `PairableHost` (`on_pin` receives the 6-digit PIN).
    /// - `Auto`: uses USB when a matching USB device is attached, otherwise falls back to Wireless.
    pub async fn pair_ios_wifi<F>(
        &self,
        device_id: Option<&str>,
        mode: IosWifiPairMode,
        timeout: Duration,
        host_name: Option<&str>,
        on_pin: F,
    ) -> Result<IosWifiPairingResult, String>
    where
        F: FnOnce(String) + Send + 'static,
    {
        let sending_host = host_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.sending_host);
        let target_udid = device_id.map(str::trim).filter(|s| !s.is_empty());

        let find_usb_dev = || async {
            let mut mux = UsbmuxdConnection::default()
                .await
                .map_err(|e| format!("ios_usbmuxd_unavailable: {e}"))?;
            let devices = mux
                .get_devices()
                .await
                .map_err(|e| format!("ios_usbmuxd_list_failed: {e}"))?;
            let found = devices.into_iter().find(|d| {
                matches!(d.connection_type, Connection::Usb)
                    && target_udid.map(|u| d.udid == u).unwrap_or(true)
            });
            Ok::<_, String>(found)
        };

        let result = match mode {
            IosWifiPairMode::Usb => {
                let dev = find_usb_dev().await?.ok_or_else(|| {
                    "ios_usb_device_not_found: connect iPhone via USB for one-time pinless RemotePairing"
                        .to_string()
                })?;
                let provider = dev.to_provider(UsbmuxdAddr::default(), DEFAULT_LABEL);
                pair_via_usb_lockdown(&provider, &self.data_dir, &dev.udid, sending_host, timeout)
                    .await?
            }
            IosWifiPairMode::Wireless => {
                pair_via_wireless_pairable_host(
                    &self.data_dir,
                    target_udid,
                    sending_host,
                    timeout,
                    on_pin,
                )
                .await?
            }
            IosWifiPairMode::Auto => {
                if let Ok(Some(dev)) = find_usb_dev().await {
                    let provider = dev.to_provider(UsbmuxdAddr::default(), DEFAULT_LABEL);
                    pair_via_usb_lockdown(
                        &provider,
                        &self.data_dir,
                        &dev.udid,
                        sending_host,
                        timeout,
                    )
                    .await?
                } else {
                    pair_via_wireless_pairable_host(
                        &self.data_dir,
                        target_udid,
                        sending_host,
                        timeout,
                        on_pin,
                    )
                    .await?
                }
            }
        };

        self.coredevice.evict_session(&result.udid).await;
        if let Ok(Some(meta)) = load_paired_device_meta(&self.data_dir, &result.udid) {
            if let Some(ip) = meta
                .last_ip
                .as_deref()
                .and_then(|s| s.trim().parse::<IpAddr>().ok())
                .map(normalize_ip_addr)
            {
                let port = meta.last_port.unwrap_or(DEFAULT_REMOTE_PAIRING_PORT);
                self.cache_wifi_endpoint_with_port(
                    &result.udid,
                    WifiEndpoint {
                        addr: ip,
                        scope_id: None,
                    },
                    port,
                );
            }
        }
        Ok(result)
    }

    async fn probe_wifi_coredevice_caps(
        &self,
        udid: &str,
        ep: Option<WifiEndpoint>,
        rp_port: u16,
        ports: WifiPortProbe,
    ) -> Result<Option<CoreDeviceCaps>, String> {
        let mut fallback_caps: Option<CoreDeviceCaps> = None;

        #[cfg(target_os = "macos")]
        {
            let native_transport = CoreDeviceTransport::MacosNativeWiFi {
                udid: udid.to_string(),
            };
            match self
                .coredevice
                .probe_capabilities_checked(udid, native_transport)
                .await
            {
                Ok(caps) if caps.has_hid() => return Ok(Some(caps)),
                Ok(caps) => fallback_caps = Some(caps),
                Err(err) if err.starts_with(MACOS_LOCAL_NETWORK_PERMISSION_ERR) => {
                    return Err(err);
                }
                Err(_) => {}
            }
        }

        if let Some(ep) = ep {
            if ports.rp_49152 {
                if let Some(pairing_file) = self.load_rp_pairing(udid) {
                    let transport = CoreDeviceTransport::WifiRemotePairing {
                        addr: ep.socket_addr(rp_port),
                        pairing_file,
                        sending_host: self.sending_host.clone(),
                    };
                    match self
                        .coredevice
                        .probe_capabilities_checked(udid, transport)
                        .await
                    {
                        Ok(caps) => return Ok(Some(caps)),
                        Err(err) if err.starts_with("ios_wifi_remote_pairing_rejected") => {
                            self.coredevice.evict_session(udid).await;
                        }
                        Err(_) => {}
                    }
                }
            }
        }
        Ok(fallback_caps)
    }

    async fn capture_screenshot_inner(&self, device_id: &str) -> Result<Vec<u8>, String> {
        match self.resolve_device(device_id).await {
            Ok(ResolvedIosDevice::Usb(usb_provider)) => {
                let provider = IosProvider::Usb(usb_provider.clone());
                let mut wda = WdaClient::new(&provider).with_timeout(Duration::from_millis(1200));
                if let Ok(session_id) = wda.start_session(None).await {
                    if let Ok(bytes) = wda.screenshot(Some(&session_id)).await {
                        if !bytes.is_empty() {
                            self.record_png_orientation(device_id, &bytes);
                            return Ok(bytes);
                        }
                    }
                }
                if let Ok(bytes) = self
                    .coredevice
                    .capture_screenshot(
                        device_id.to_string(),
                        CoreDeviceTransport::Usb(usb_provider),
                    )
                    .await
                {
                    if !bytes.is_empty() {
                        return Ok(bytes);
                    }
                }
                if let Ok(mut screenshot) = ScreenshotService::connect(&provider).await {
                    if let Ok(bytes) = screenshot.take_screenshot().await {
                        if !bytes.is_empty() {
                            self.record_png_orientation(device_id, &bytes);
                            return Ok(bytes);
                        }
                    }
                }
                #[cfg(target_os = "macos")]
                {
                    let bytes = capture_devicectl_screenshot(device_id).await?;
                    self.record_png_orientation(device_id, &bytes);
                    Ok(bytes)
                }
                #[cfg(not(target_os = "macos"))]
                {
                    Err("ios_developer_mode_required: screenshotr unavailable (enable Developer Mode / mount DDI or start WDA)".into())
                }
            }
            Ok(ResolvedIosDevice::Wifi {
                endpoint,
                rp_port,
                ports,
                lockdown_provider,
            }) => {
                // Priority 1 on macOS: zero-pairing native remotepairingd/remoted tunnel.
                #[cfg(target_os = "macos")]
                {
                    let native_transport = CoreDeviceTransport::MacosNativeWiFi {
                        udid: device_id.to_string(),
                    };
                    match self
                        .coredevice
                        .capture_screenshot(device_id.to_string(), native_transport)
                        .await
                    {
                        Ok(bytes) if !bytes.is_empty() => return Ok(bytes),
                        Err(err) if err.starts_with(MACOS_LOCAL_NETWORK_PERMISSION_ERR) => {
                            return Err(err);
                        }
                        Ok(_) | Err(_) => {}
                    }
                }
                // Pure-Rust Wi-Fi RemotePairing TLS-PSK CoreDevice screenshot when paired.
                // If the cached/old endpoint fails (e.g. DHCP reassignment or port change),
                // exclude it and retry once via live mDNS within the same request.
                let mut active_ep = endpoint;
                let mut active_port = rp_port;
                let mut active_ports = ports;
                let mut active_lockdown = lockdown_provider;
                let mut tried_rp: HashSet<(IpAddr, u16)> = HashSet::new();
                if let Some(pairing_file) = self.load_rp_pairing(device_id) {
                    for attempt in 0..2 {
                        if active_ports.rp_49152 {
                            let transport = CoreDeviceTransport::WifiRemotePairing {
                                addr: active_ep.socket_addr(active_port),
                                pairing_file: pairing_file.clone(),
                                sending_host: self.sending_host.clone(),
                            };
                            match self
                                .coredevice
                                .capture_screenshot(device_id.to_string(), transport)
                                .await
                            {
                                Ok(bytes) if !bytes.is_empty() => return Ok(bytes),
                                Ok(_) => break,
                                Err(err) => {
                                    let rejected =
                                        err.starts_with("ios_wifi_remote_pairing_rejected");
                                    if rejected {
                                        self.coredevice.evict_session(device_id).await;
                                    } else {
                                        self.invalidate_wifi_state(device_id).await;
                                    }
                                    if attempt == 0 {
                                        tried_rp.insert((
                                            normalize_ip_addr(active_ep.addr),
                                            active_port,
                                        ));
                                        if let Some((new_ep, new_port, new_ports, new_lp)) = self
                                            .resolve_mdns_wifi_fallback(device_id, &tried_rp)
                                            .await
                                        {
                                            active_ep = new_ep;
                                            active_port = new_port;
                                            active_ports = new_ports;
                                            if new_lp.is_some() {
                                                active_lockdown = new_lp;
                                            }
                                            continue;
                                        }
                                    }
                                    break;
                                }
                            }
                        } else if attempt == 0 {
                            tried_rp.insert((normalize_ip_addr(active_ep.addr), active_port));
                            if let Some((new_ep, new_port, new_ports, new_lp)) = self
                                .resolve_mdns_wifi_fallback(device_id, &tried_rp)
                                .await
                            {
                                active_ep = new_ep;
                                active_port = new_port;
                                active_ports = new_ports;
                                if new_lp.is_some() {
                                    active_lockdown = new_lp;
                                }
                                continue;
                            }
                        }
                        break;
                    }
                }
                if let Some(provider) = active_lockdown {
                    if let Ok(mut screenshot) = ScreenshotService::connect(&provider).await {
                        if let Ok(bytes) = screenshot.take_screenshot().await {
                            if !bytes.is_empty() {
                                self.record_png_orientation(device_id, &bytes);
                                return Ok(bytes);
                            }
                        }
                    }
                }
                #[cfg(target_os = "macos")]
                {
                    let bytes = capture_devicectl_screenshot(device_id).await?;
                    self.record_png_orientation(device_id, &bytes);
                    Ok(bytes)
                }
                #[cfg(not(target_os = "macos"))]
                {
                    Err("ios_wifi_remote_pairing_required: run 'imcodes-local-automation pair ios-wifi' for Wi-Fi CoreDevice screenshot".into())
                }
            }
            Err(mux_err) => {
                #[cfg(target_os = "macos")]
                {
                    let native_transport = CoreDeviceTransport::MacosNativeWiFi {
                        udid: device_id.to_string(),
                    };
                    match self
                        .coredevice
                        .capture_screenshot(device_id.to_string(), native_transport)
                        .await
                    {
                        Ok(bytes) if !bytes.is_empty() => return Ok(bytes),
                        Err(err) if err.starts_with(MACOS_LOCAL_NETWORK_PERMISSION_ERR) => {
                            return Err(err);
                        }
                        Ok(_) | Err(_) => {}
                    }
                    let bytes = capture_devicectl_screenshot(device_id)
                        .await
                        .map_err(|cd_err| format!("{mux_err}; {cd_err}"))?;
                    self.record_png_orientation(device_id, &bytes);
                    Ok(bytes)
                }
                #[cfg(not(target_os = "macos"))]
                {
                    Err(mux_err)
                }
            }
        }
    }

    async fn perform_gesture_inner(
        &self,
        device_id: &str,
        gesture: PhoneGestureKind,
        coords: Option<(f32, f32)>,
    ) -> Result<(), String> {
        let resolved = match self.resolve_device(device_id).await {
            Ok(dev) => dev,
            Err(err) => {
                #[cfg(target_os = "macos")]
                {
                    let native_transport = CoreDeviceTransport::MacosNativeWiFi {
                        udid: device_id.to_string(),
                    };
                    match self
                        .coredevice
                        .perform_gesture(device_id.to_string(), native_transport, gesture, coords)
                        .await
                    {
                        Ok(()) => return Ok(()),
                        Err(native_err)
                            if native_err.starts_with(MACOS_LOCAL_NETWORK_PERMISSION_ERR) =>
                        {
                            return Err(native_err);
                        }
                        Err(native_err) => {
                            return Err(format!("{err}; {native_err}"));
                        }
                    }
                }
                #[cfg(not(target_os = "macos"))]
                {
                    return Err(err);
                }
            }
        };
        match resolved {
            ResolvedIosDevice::Usb(usb_provider) => {
                let provider = IosProvider::Usb(usb_provider.clone());
                let mut wda = WdaClient::new(&provider).with_timeout(Duration::from_millis(1500));
                if let Ok(session_id) = wda.start_session(None).await {
                    return Self::perform_wda_gesture(&wda, &session_id, gesture, coords).await;
                }
                self.coredevice
                    .perform_gesture(
                        device_id.to_string(),
                        CoreDeviceTransport::Usb(usb_provider),
                        gesture,
                        coords,
                    )
                    .await
            }
            ResolvedIosDevice::Wifi {
                endpoint,
                rp_port,
                ports,
                ..
            } => {
                #[cfg(target_os = "macos")]
                let native_err: Option<String> = {
                    let native_transport = CoreDeviceTransport::MacosNativeWiFi {
                        udid: device_id.to_string(),
                    };
                    match self
                        .coredevice
                        .perform_gesture(device_id.to_string(), native_transport, gesture, coords)
                        .await
                    {
                        Ok(()) => return Ok(()),
                        Err(err) if err.starts_with(MACOS_LOCAL_NETWORK_PERMISSION_ERR) => {
                            return Err(err);
                        }
                        Err(err) => Some(err),
                    }
                };
                #[cfg(not(target_os = "macos"))]
                let native_err: Option<String> = None;

                let Some(pairing_file) = self.load_rp_pairing(device_id) else {
                    return Err(match native_err {
                        Some(err) => format!(
                            "ios_wifi_remote_pairing_required: native tunnel unavailable ({err}); run 'imcodes-local-automation pair ios-wifi' or check macOS pairing"
                        ),
                        None => "ios_wifi_remote_pairing_required: run 'imcodes-local-automation pair ios-wifi' to pair this iPhone for Wi-Fi touch control".to_string(),
                    });
                };
                let mut active_ep = endpoint;
                let mut active_port = rp_port;
                let mut active_ports = ports;
                let mut tried_rp: HashSet<(IpAddr, u16)> = HashSet::new();
                for attempt in 0..2 {
                    if !active_ports.rp_49152 {
                        if attempt == 0 {
                            tried_rp.insert((normalize_ip_addr(active_ep.addr), active_port));
                            if let Some((new_ep, new_port, new_ports, _)) = self
                                .resolve_mdns_wifi_fallback(device_id, &tried_rp)
                                .await
                            {
                                active_ep = new_ep;
                                active_port = new_port;
                                active_ports = new_ports;
                                continue;
                            }
                        }
                        return Err(match native_err {
                            Some(err) => format!(
                                "ios_wifi_unreachable: {device_id} native tunnel failed ({err}) and RemotePairing port {active_port} unreachable"
                            ),
                            None => format!(
                                "ios_wifi_unreachable: {device_id} RemotePairing port {active_port} unreachable"
                            ),
                        });
                    }
                    let transport = CoreDeviceTransport::WifiRemotePairing {
                        addr: active_ep.socket_addr(active_port),
                        pairing_file: pairing_file.clone(),
                        sending_host: self.sending_host.clone(),
                    };
                    match self
                        .coredevice
                        .perform_gesture(device_id.to_string(), transport, gesture, coords)
                        .await
                    {
                        Ok(()) => return Ok(()),
                        Err(err) => {
                            let rejected = err.starts_with("ios_wifi_remote_pairing_rejected");
                            let can_failover = is_wifi_pre_command_error(&err);
                            if rejected {
                                self.coredevice.evict_session(device_id).await;
                            } else {
                                self.invalidate_wifi_state(device_id).await;
                            }
                            if attempt == 0 && can_failover {
                                tried_rp.insert((normalize_ip_addr(active_ep.addr), active_port));
                                if let Some((new_ep, new_port, new_ports, _)) = self
                                    .resolve_mdns_wifi_fallback(device_id, &tried_rp)
                                    .await
                                {
                                    active_ep = new_ep;
                                    active_port = new_port;
                                    active_ports = new_ports;
                                    continue;
                                }
                            }
                            return if rejected {
                                Err(format!(
                                    "ios_wifi_remote_pairing_required: saved pairing rejected ({err})"
                                ))
                            } else {
                                Err(err)
                            };
                        }
                    }
                }
                Err(format!(
                    "ios_wifi_unreachable: {device_id} RemotePairing port {active_port} unreachable"
                ))
            }
        }
    }

    async fn perform_wda_gesture(
        wda: &WdaClient<'_>,
        session_id: &str,
        gesture: PhoneGestureKind,
        coords: Option<(f32, f32)>,
    ) -> Result<(), String> {
        if let Some((sx, sy, ex, ey)) = directional_gesture_norm(gesture) {
            let (w, h) = Self::window_size_points(wda, session_id).await;
            wda.swipe(
                (sx as f64 * w).round() as i64,
                (sy as f64 * h).round() as i64,
                (ex as f64 * w).round() as i64,
                (ey as f64 * h).round() as i64,
                0.25,
                Some(session_id),
            )
            .await
            .map_err(|e| format!("ios_wda_swipe_failed: {e}"))?;
            return Ok(());
        }
        match gesture {
            PhoneGestureKind::TapMatched | PhoneGestureKind::TapXy => {
                let (nx, ny) = coords
                    .ok_or_else(|| "tap gesture requires normalized coordinates".to_string())?;
                let (w, h) = Self::window_size_points(wda, session_id).await;
                wda.tap(
                    Some((nx as f64 * w).round()),
                    Some((ny as f64 * h).round()),
                    None,
                    Some(session_id),
                )
                .await
                .map_err(|e| format!("ios_wda_tap_failed: {e}"))?;
                Ok(())
            }
            PhoneGestureKind::KeyHome => wda
                .press_button("home", Some(session_id))
                .await
                .map_err(|e| format!("ios_wda_button_failed: {e}")),
            _ => unreachable!("directional gestures handled above"),
        }
    }

    async fn lock_device_inner(&self, device_id: &str) -> Result<(), String> {
        match self.resolve_device(device_id).await? {
            ResolvedIosDevice::Usb(usb_provider) => {
                let provider = IosProvider::Usb(usb_provider.clone());
                match DiagnosticsRelayClient::connect(&provider).await {
                    Ok(mut diag) => match diag.sleep().await {
                        Ok(()) => Ok(()),
                        Err(diag_err) => {
                            if self
                                .coredevice
                                .press_power_button(
                                    device_id.to_string(),
                                    CoreDeviceTransport::Usb(usb_provider),
                                )
                                .await
                                .is_ok()
                            {
                                return Ok(());
                            }
                            Err(format!("ios_lock_failed: {diag_err}"))
                        }
                    },
                    Err(diag_err) => {
                        if self
                            .coredevice
                            .press_power_button(
                                device_id.to_string(),
                                CoreDeviceTransport::Usb(usb_provider),
                            )
                            .await
                            .is_ok()
                        {
                            return Ok(());
                        }
                        Err(format!("ios_diagnostics_relay_failed: {diag_err}"))
                    }
                }
            }
            ResolvedIosDevice::Wifi {
                endpoint,
                rp_port,
                ports,
                lockdown_provider,
            } => {
                let mut last_err: Option<String> = None;
                let mut record_err = |msg: String| {
                    last_err = Some(match last_err.take() {
                        Some(prev) => format!("{prev}; {msg}"),
                        None => msg,
                    });
                };
                if let Some(provider) = lockdown_provider {
                    match DiagnosticsRelayClient::connect(&provider).await {
                        Ok(mut diag) => match diag.sleep().await {
                            Ok(()) => return Ok(()),
                            Err(diag_err) => record_err(format!("ios_lock_failed: {diag_err}")),
                        },
                        Err(diag_err) => {
                            record_err(format!("ios_diagnostics_relay_failed: {diag_err}"));
                        }
                    }
                }
                #[cfg(target_os = "macos")]
                {
                    let native_transport = CoreDeviceTransport::MacosNativeWiFi {
                        udid: device_id.to_string(),
                    };
                    match self
                        .coredevice
                        .press_power_button(device_id.to_string(), native_transport)
                        .await
                    {
                        Ok(()) => return Ok(()),
                        Err(err) if err.starts_with(MACOS_LOCAL_NETWORK_PERMISSION_ERR) => {
                            return Err(err);
                        }
                        Err(err) => record_err(err),
                    }
                }
                if let Some(pairing_file) = self.load_rp_pairing(device_id) {
                    let mut active_ep = endpoint;
                    let mut active_port = rp_port;
                    let mut active_ports = ports;
                    let mut tried_rp: HashSet<(IpAddr, u16)> = HashSet::new();
                    for attempt in 0..2 {
                        if active_ports.rp_49152 {
                            let transport = CoreDeviceTransport::WifiRemotePairing {
                                addr: active_ep.socket_addr(active_port),
                                pairing_file: pairing_file.clone(),
                                sending_host: self.sending_host.clone(),
                            };
                            match self
                                .coredevice
                                .press_power_button(device_id.to_string(), transport)
                                .await
                            {
                                Ok(()) => return Ok(()),
                                Err(err) => {
                                    let can_failover = is_wifi_pre_command_error(&err);
                                    record_err(err);
                                    self.invalidate_wifi_state(device_id).await;
                                    if !can_failover {
                                        break;
                                    }
                                }
                            }
                        }
                        if attempt == 0 {
                            tried_rp.insert((normalize_ip_addr(active_ep.addr), active_port));
                            if let Some((new_ep, new_port, new_ports, _)) = self
                                .resolve_mdns_wifi_fallback(device_id, &tried_rp)
                                .await
                            {
                                active_ep = new_ep;
                                active_port = new_port;
                                active_ports = new_ports;
                                continue;
                            }
                        }
                        break;
                    }
                }
                self.invalidate_wifi_state(device_id).await;
                Err(last_err.unwrap_or_else(|| {
                    "ios_wifi_remote_pairing_required: lock unavailable over Wi-Fi".to_string()
                }))
            }
        }
    }

    async fn window_size_points(wda: &WdaClient<'_>, session_id: &str) -> (f64, f64) {
        let (mut w, mut h) = if let Ok(val) = wda.window_size(Some(session_id)).await {
            let w = val.get("width").and_then(|v| v.as_f64()).unwrap_or(390.0);
            let h = val.get("height").and_then(|v| v.as_f64()).unwrap_or(844.0);
            if w > 0.0 && h > 0.0 {
                (w, h)
            } else {
                (390.0, 844.0)
            }
        } else {
            (390.0, 844.0)
        };
        if let Ok(raw_orient) = wda.orientation(Some(session_id)).await {
            let orient = parse_wda_orientation(&raw_orient);
            let (ow, oh) = oriented_viewport_dimensions(w.round() as u32, h.round() as u32, orient);
            w = ow as f64;
            h = oh as f64;
        }
        (w, h)
    }

    async fn build_usb_device_info(
        &self,
        udid: &str,
        usb_provider: idevice::provider::UsbmuxdProvider,
    ) -> PhoneDeviceInfo {
        let provider = IosProvider::Usb(usb_provider.clone());
        let (name, os_version) = Self::read_device_info_strings(&provider).await;
        let wda_ready = WdaClient::new(&provider)
            .with_timeout(Duration::from_millis(800))
            .status()
            .await
            .is_ok();
        let cd_caps = self
            .coredevice
            .probe_capabilities(udid, CoreDeviceTransport::Usb(usb_provider))
            .await;
        let mut capabilities = vec!["lock".to_string(), "screenshotr".to_string()];
        if wda_ready {
            for cap in ["ui_text", "ocr", "swipe", "tap"] {
                if !capabilities.iter().any(|c| c == cap) {
                    capabilities.push(cap.to_string());
                }
            }
        }
        for cap in cd_caps.to_capability_strings() {
            if !capabilities.contains(&cap) {
                capabilities.push(cap);
            }
        }
        if !wda_ready && !cd_caps.has_hid() {
            capabilities.push("wda_or_rsd_required_for_ui_and_touch".to_string());
        }
        let status = if wda_ready {
            "wda_ready"
        } else if cd_caps.has_hid() {
            "coredevice_ready"
        } else {
            "connected"
        };
        PhoneDeviceInfo {
            platform: PhonePlatform::Ios,
            id: udid.to_string(),
            name: name.unwrap_or_else(|| udid.to_string()),
            connected: true,
            status: Some(status.to_string()),
            os_version,
            capabilities,
        }
    }

    async fn build_wifi_device_info(
        &self,
        udid: &str,
        ep: Option<WifiEndpoint>,
        rp_port: u16,
        ports: WifiPortProbe,
        lockdown_provider: Option<&IosProvider>,
        fallback_name: Option<String>,
        fallback_os: Option<String>,
        devicectl_connected: bool,
    ) -> PhoneDeviceInfo {
        let (name, os_version) = match lockdown_provider {
            Some(p) => Self::read_device_info_strings(p).await,
            None => (None, None),
        };
        let (connected, status, capabilities) =
            match self.probe_wifi_coredevice_caps(udid, ep, rp_port, ports).await {
                Ok(cd_caps) => classify_wifi_device_status(
                    cd_caps.as_ref(),
                    ports.rp_49152,
                    ports.lockdown_62078,
                    devicectl_connected,
                ),
                Err(err) => classify_macos_native_probe_error(&err).unwrap_or_else(|| {
                    classify_wifi_device_status(
                        None,
                        ports.rp_49152,
                        ports.lockdown_62078,
                        devicectl_connected,
                    )
                }),
            };
        PhoneDeviceInfo {
            platform: PhonePlatform::Ios,
            id: udid.to_string(),
            name: name.or(fallback_name).unwrap_or_else(|| udid.to_string()),
            connected,
            status: Some(status.to_string()),
            os_version: os_version.or(fallback_os),
            capabilities,
        }
    }

    async fn foreground_app_inner(
        &self,
        device_id: &str,
    ) -> Result<Option<ForegroundAppInfo>, String> {
        match self.resolve_device(device_id).await {
            Ok(ResolvedIosDevice::Usb(usb_provider)) => {
                probe_usb_foreground_app(&self.coredevice, device_id, usb_provider).await
            }
            Ok(ResolvedIosDevice::Wifi {
                endpoint,
                rp_port,
                ports,
                lockdown_provider,
            }) => {
                if let Some(ref provider) = lockdown_provider {
                    if let Ok(Some(app)) = query_wda_foreground_app(provider).await {
                        return Ok(Some(app));
                    }
                }
                #[cfg(target_os = "macos")]
                if let Ok(Some(app)) = self
                    .coredevice
                    .foreground_app(
                        device_id.to_string(),
                        CoreDeviceTransport::MacosNativeWiFi { udid: device_id.to_string() },
                    )
                    .await
                {
                    return Ok(Some(app));
                }
                let Some(pairing_file) = self.load_rp_pairing(device_id) else {
                    return Ok(None);
                };
                if !ports.rp_49152 {
                    return Ok(None);
                }
                let transport = CoreDeviceTransport::WifiRemotePairing {
                    addr: endpoint.socket_addr(rp_port),
                    pairing_file,
                    sending_host: self.sending_host.clone(),
                };
                Ok(self
                    .coredevice
                    .foreground_app(device_id.to_string(), transport)
                    .await
                    .ok()
                    .flatten())
            }
            Err(_) => Ok(None),
        }
    }
}

impl PhoneBackend for IosBackend {
    fn platform(&self) -> PhonePlatform {
        PhonePlatform::Ios
    }

    fn list_devices<'a>(&'a self) -> BoxFuture<'a, Result<Vec<PhoneDeviceInfo>, String>> {
        Box::pin(async move {
            let mut out = Vec::new();
            let mut seen = HashSet::new();
            let mut mux_opt = UsbmuxdConnection::default().await.ok();
            let mut network_devs: Vec<(String, IpAddr)> = Vec::new();
            if let Some(mux) = mux_opt.as_mut() {
                if let Ok(devices) = mux.get_devices().await {
                    let addr = UsbmuxdAddr::default();
                    for dev in devices {
                        match dev.connection_type {
                            Connection::Usb => {
                                let info = self
                                    .build_usb_device_info(
                                        &dev.udid,
                                        dev.to_provider(addr.clone(), DEFAULT_LABEL),
                                    )
                                    .await;
                                seen.insert(dev.udid.clone());
                                out.push(info);
                            }
                            Connection::Network(ip) => {
                                network_devs.push((dev.udid, ip));
                            }
                            _ => {}
                        }
                    }
                }
            }
            let mut deferred_paired: HashMap<String, (PhoneDeviceInfo, Option<(IpAddr, u16)>)> =
                HashMap::new();
            for (udid, ip) in network_devs {
                if seen.contains(&udid) {
                    continue;
                }
                let ep = WifiEndpoint {
                    addr: normalize_ip_addr(ip),
                    scope_id: None,
                };
                let has_rp = self.load_rp_pairing(&udid).is_some();
                let meta = load_paired_device_meta(&self.data_dir, &udid).ok().flatten();
                let rp_port = self.preferred_rp_port(&udid, meta.as_ref());
                let ports = probe_wifi_ports_with_port(ep, rp_port).await;
                let lockdown_provider = match (ports.lockdown_62078, mux_opt.as_mut()) {
                    (true, Some(mux)) => self
                        .build_wifi_provider(mux, &udid, ep, rp_port)
                        .await
                        .ok(),
                    _ => None,
                };
                let info = self
                    .build_wifi_device_info(
                        &udid,
                        Some(ep),
                        rp_port,
                        ports,
                        lockdown_provider.as_ref(),
                        meta.and_then(|m| m.device_name),
                        None,
                        false,
                    )
                    .await;
                if has_rp && info.status.as_deref() != Some("coredevice_ready") {
                    let failed_ep = ports
                        .rp_49152
                        .then_some((normalize_ip_addr(ep.addr), rp_port));
                    deferred_paired.insert(udid, (info, failed_ep));
                    continue;
                }
                seen.insert(udid);
                out.push(info);
            }
            #[cfg(target_os = "macos")]
            {
                for entry in list_devicectl_entries().await {
                    if seen.contains(&entry.info.id) {
                        continue;
                    }
                    let has_rp = self.load_rp_pairing(&entry.info.id).is_some();
                    let devicectl_connected = entry.info.connected;
                    let meta = load_paired_device_meta(&self.data_dir, &entry.info.id)
                        .ok()
                        .flatten();
                    let preferred_port = self.preferred_rp_port(&entry.info.id, meta.as_ref());
                    if let Some((ep, rp_port, ports)) = self
                        .discover_wifi_endpoint_with_ports(
                            &entry.info.id,
                            &entry.mdns_hostnames,
                            preferred_port,
                        )
                        .await
                    {
                        let lockdown_provider = match (ports.lockdown_62078, mux_opt.as_mut()) {
                            (true, Some(mux)) => self
                                .build_wifi_provider(mux, &entry.info.id, ep, rp_port)
                                .await
                                .ok(),
                            _ => None,
                        };
                        let info = self
                            .build_wifi_device_info(
                                &entry.info.id,
                                Some(ep),
                                rp_port,
                                ports,
                                lockdown_provider.as_ref(),
                                Some(entry.info.name.clone()),
                                entry.info.os_version.clone(),
                                devicectl_connected,
                            )
                            .await;
                        if has_rp && info.status.as_deref() != Some("coredevice_ready") {
                            let failed_ep = ports
                                .rp_49152
                                .then_some((normalize_ip_addr(ep.addr), rp_port));
                            deferred_paired.insert(entry.info.id, (info, failed_ep));
                            continue;
                        }
                        seen.insert(entry.info.id);
                        out.push(info);
                    } else if devicectl_connected {
                        let info = self
                            .build_wifi_device_info(
                                &entry.info.id,
                                None,
                                preferred_port,
                                WifiPortProbe {
                                    rp_49152: false,
                                    lockdown_62078: false,
                                },
                                None,
                                Some(entry.info.name.clone()),
                                entry.info.os_version.clone(),
                                true,
                            )
                            .await;
                        if has_rp && info.status.as_deref() != Some("coredevice_ready") {
                            deferred_paired.insert(entry.info.id, (info, None));
                            continue;
                        }
                        seen.insert(entry.info.id);
                        out.push(info);
                    } else {
                        self.invalidate_wifi_state(&entry.info.id).await;
                        if has_rp {
                            deferred_paired.insert(entry.info.id.clone(), (entry.info, None));
                            continue;
                        }
                        seen.insert(entry.info.id.clone());
                        out.push(entry.info);
                    }
                }
            }
            // Cross-platform persisted paired Wi-Fi iPhone discovery (Windows/Linux/macOS):
            // at most ONE bounded mDNS browse runs per list_devices() call, and only when
            // at least one paired record was not already resolved to coredevice_ready by
            // usbmuxd or devicectl.
            let remaining_paired: Vec<_> = list_paired_devices(&self.data_dir)
                .into_iter()
                .filter(|rec| !seen.contains(&rec.udid))
                .collect();
            if !remaining_paired.is_empty() {
                let mdns_services = self.browse_remotepairing().await;
                for rec in remaining_paired {
                    if !seen.insert(rec.udid.clone()) {
                        continue;
                    }
                    let deferred_entry = deferred_paired.remove(&rec.udid);
                    let mut excluded = HashSet::new();
                    if let Some((_, Some(failed_ep))) = deferred_entry.as_ref() {
                        excluded.insert(*failed_ep);
                    }
                    let fallback_name = rec
                        .meta
                        .as_ref()
                        .and_then(|m| m.device_name.clone())
                        .filter(|s| !s.trim().is_empty());
                    // Try all eligible endpoints across matching SRVs from this single mDNS
                    // batch, bounded by both endpoint count and a shared per-device deadline so
                    // a single SRV with multiple addresses or a dead earlier SRV cannot hide a
                    // live RemotePairing endpoint later in the batch.
                    let matched_endpoints: usize = match_discovered_services_for_pairing(
                        &rec.pairing_file,
                        rec.meta.as_ref(),
                        &mdns_services,
                    )
                    .iter()
                    .map(|m| m.endpoints.len())
                    .sum();
                    let max_candidates =
                        matched_endpoints.clamp(1, MAX_LIST_CANDIDATES_PER_DEVICE) + 1;
                    // Track discovery-probe budget separately from CoreDevice handshake time so
                    // slow platform tunnel probes on candidate 1 cannot starve candidate 2.
                    let mut probe_budget_left = WIFI_DISCOVERY_BUDGET;
                    let mut best_info: Option<PhoneDeviceInfo> = None;
                    let mut resolved_ready = false;
                    for attempt in 0..max_candidates {
                        if probe_budget_left.is_zero() {
                            break;
                        }
                        let prefer_mdns = attempt > 0 || !excluded.is_empty();
                        let probe_start = Instant::now();
                        let resolved = self
                            .resolve_persisted_wifi_device_with_deadline(
                                &rec.udid,
                                &rec.pairing_file,
                                rec.meta.as_ref(),
                                Some(&mdns_services),
                                &excluded,
                                prefer_mdns,
                                probe_start + probe_budget_left,
                            )
                            .await;
                        probe_budget_left = probe_budget_left.saturating_sub(probe_start.elapsed());
                        let Some((ep, rp_port, ports, hostname)) = resolved else {
                            break;
                        };
                        if !ports.rp_49152 {
                            if best_info.is_none() && deferred_entry.is_none() {
                                let lockdown_provider = match (ports.lockdown_62078, mux_opt.as_mut())
                                {
                                    (true, Some(mux)) => self
                                        .build_wifi_provider(mux, &rec.udid, ep, rp_port)
                                        .await
                                        .ok(),
                                    _ => None,
                                };
                                best_info = Some(
                                    self.build_wifi_device_info(
                                        &rec.udid,
                                        Some(ep),
                                        rp_port,
                                        ports,
                                        lockdown_provider.as_ref(),
                                        fallback_name.clone(),
                                        None,
                                        false,
                                    )
                                    .await,
                                );
                            }
                            break;
                        }
                        let lockdown_provider = match (ports.lockdown_62078, mux_opt.as_mut()) {
                            (true, Some(mux)) => self
                                .build_wifi_provider(mux, &rec.udid, ep, rp_port)
                                .await
                                .ok(),
                            _ => None,
                        };
                        let info = self
                            .build_wifi_device_info(
                                &rec.udid,
                                Some(ep),
                                rp_port,
                                ports,
                                lockdown_provider.as_ref(),
                                fallback_name.clone(),
                                None,
                                false,
                            )
                            .await;
                        if info.status.as_deref() == Some("coredevice_ready") {
                            self.cache_wifi_endpoint_with_port(&rec.udid, ep, rp_port);
                            self.maybe_refresh_paired_meta(
                                &rec.udid,
                                ep,
                                rp_port,
                                hostname.as_deref(),
                            );
                            out.push(info);
                            resolved_ready = true;
                            break;
                        }
                        excluded.insert((normalize_ip_addr(ep.addr), rp_port));
                        if best_info.is_none() {
                            best_info = Some(info);
                        }
                    }
                    if !resolved_ready {
                        if let Some((deferred_info, _)) = deferred_entry {
                            out.push(deferred_info);
                        } else if let Some(info) = best_info {
                            out.push(info);
                        } else {
                            self.invalidate_wifi_state(&rec.udid).await;
                            out.push(PhoneDeviceInfo {
                                platform: PhonePlatform::Ios,
                                id: rec.udid.clone(),
                                name: fallback_name.unwrap_or(rec.udid),
                                connected: false,
                                status: Some("wifi_unreachable".to_string()),
                                os_version: None,
                                capabilities: vec!["wifi".to_string()],
                            });
                        }
                    }
                }
            }
            for (udid, (deferred_info, _)) in deferred_paired {
                if seen.insert(udid) {
                    out.push(deferred_info);
                }
            }
            Ok(out)
        })
    }

    fn is_screen_on<'a>(&'a self, device_id: &'a str) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            match self.resolve_device(device_id).await {
                Ok(ResolvedIosDevice::Usb(usb_provider)) => {
                    let provider = IosProvider::Usb(usb_provider);
                    let mut lockdown = LockdownClient::connect(&provider)
                        .await
                        .map_err(|e| format!("ios_lockdown_failed: {e}"))?;
                    let locked = lockdown
                        .get_value(Some("PasswordProtected"), None)
                        .await
                        .ok()
                        .and_then(|_| None::<bool>)
                        .unwrap_or(false);
                    Ok(!locked)
                }
                Ok(ResolvedIosDevice::Wifi {
                    lockdown_provider: Some(provider),
                    ..
                }) => {
                    let mut lockdown = LockdownClient::connect(&provider)
                        .await
                        .map_err(|e| format!("ios_lockdown_failed: {e}"))?;
                    let locked = lockdown
                        .get_value(Some("PasswordProtected"), None)
                        .await
                        .ok()
                        .and_then(|_| None::<bool>)
                        .unwrap_or(false);
                    Ok(!locked)
                }
                Ok(ResolvedIosDevice::Wifi { ports, .. }) if ports.rp_49152 => Ok(true),
                Ok(ResolvedIosDevice::Wifi { .. }) | Err(_) => {
                    #[cfg(target_os = "macos")]
                    {
                        if list_devicectl_entries()
                            .await
                            .iter()
                            .any(|e| e.info.id == device_id && e.info.connected)
                        {
                            return Ok(true);
                        }
                    }
                    Err("ios_device_not_found: device not found over USB or Wi-Fi".to_string())
                }
            }
        })
    }

    fn read_ui_text<'a>(
        &'a self,
        device_id: &'a str,
        region: &'a ScanRegion,
    ) -> BoxFuture<'a, Result<Vec<TextHit>, String>> {
        Box::pin(async move {
            let provider = self.resolve_provider(device_id).await?;
            let mut wda = WdaClient::new(&provider).with_timeout(WDA_TIMEOUT);
            let session_id = wda
                .start_session(None)
                .await
                .map_err(|e| format!("ios_wda_or_rsd_required: UI text requires active WDA session ({e})"))?;
            let (w, h) = Self::window_size_points(&wda, &session_id).await;
            let xml = wda
                .source(Some(&session_id))
                .await
                .map_err(|e| format!("ios_wda_source_failed: {e}"))?;
            let hits = parse_ios_wda_source_xml(&xml, w as f32, h as f32);
            Ok(filter_hits_by_region(hits, region))
        })
    }

    fn capture_screenshot<'a>(
        &'a self,
        device_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<u8>, String>> {
        Box::pin(self.capture_screenshot_inner(device_id))
    }

    fn perform_gesture<'a>(
        &'a self,
        device_id: &'a str,
        gesture: PhoneGestureKind,
        coords: Option<(f32, f32)>,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(self.perform_gesture_inner(device_id, gesture, coords))
    }

    fn lock_device<'a>(&'a self, device_id: &'a str) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(self.lock_device_inner(device_id))
    }

    fn last_orientation(&self, device_id: &str) -> Option<String> {
        self.coredevice
            .last_orientation(device_id)
            .map(|o| o.as_wire_str().to_string())
    }

    fn foreground_app<'a>(
        &'a self,
        device_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<ForegroundAppInfo>, String>> {
        Box::pin(self.foreground_app_inner(device_id))
    }
}

#[path = "ios_wifi_resolve.rs"]
mod wifi_resolve;

#[cfg(test)]
#[path = "ios_tests.rs"]
mod tests;
