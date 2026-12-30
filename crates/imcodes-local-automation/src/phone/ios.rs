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
    CoreDeviceCaps, CoreDeviceSessionManager, CoreDeviceTransport, IosProvider,
};
use crate::phone::ios_remote_pairing::{
    default_pairing_data_dir, load_pairing_file, pair_via_usb_lockdown,
    pair_via_wireless_pairable_host, probe_tcp_remote_pairing, IosWifiPairMode,
    IosWifiPairingResult, DEFAULT_HOST_NAME, DEFAULT_REMOTE_PAIRING_PORT,
};
use crate::phone::orientation::{
    directional_gesture_norm, oriented_viewport_dimensions, parse_wda_orientation,
};
use crate::phone::xml_tree::parse_ios_wda_source_xml;
use crate::phone::{filter_hits_by_region, PhoneBackend, PhoneDeviceInfo};
use idevice::provider::TcpProvider;
use idevice::remote_pairing::RpPairingFile;
use idevice::services::diagnostics_relay::DiagnosticsRelayClient;
use idevice::services::lockdown::LockdownClient;
use idevice::services::screenshotr::ScreenshotService;
use idevice::services::wda::WdaClient;
use idevice::usbmuxd::{Connection, UsbmuxdAddr, UsbmuxdConnection};
use idevice::IdeviceService;
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, SocketAddr, SocketAddrV6};
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

const DEFAULT_LABEL: &str = "imcodes-local-automation";
const LOCKDOWN_TCP_PORT: u16 = 62078;
const WDA_TIMEOUT: Duration = Duration::from_secs(6);
const WIFI_PROBE_TIMEOUT: Duration = Duration::from_millis(1500);
const WIFI_RESOLVE_TIMEOUT: Duration = Duration::from_millis(1500);
const WIFI_DISCOVERY_BUDGET: Duration = Duration::from_secs(4);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WifiEndpoint {
    pub addr: IpAddr,
    pub scope_id: Option<u32>,
}

impl WifiEndpoint {
    pub fn socket_addr(self, port: u16) -> SocketAddr {
        match self.addr {
            IpAddr::V4(_) => SocketAddr::new(self.addr, port),
            IpAddr::V6(v6) => SocketAddr::V6(SocketAddrV6::new(v6, port, 0, self.scope_id.unwrap_or(0))),
        }
    }
}

/// Reachability probe result for a Wi-Fi iOS endpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct WifiPortProbe {
    rp_49152: bool,
    lockdown_62078: bool,
}

impl WifiPortProbe {
    fn any_open(self) -> bool {
        self.rp_49152 || self.lockdown_62078
    }
}

/// Parsed entry from `xcrun devicectl list devices --json-output`, retaining derived
/// `.local` mDNS hostnames so paired devices can be reached directly over Wi-Fi.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevicectlDeviceEntry {
    pub info: PhoneDeviceInfo,
    pub mdns_hostnames: Vec<String>,
}

pub struct IosBackend {
    coredevice: CoreDeviceSessionManager,
    wifi_cache: Arc<StdMutex<HashMap<String, WifiEndpoint>>>,
    data_dir: PathBuf,
    sending_host: String,
}

impl Default for IosBackend {
    fn default() -> Self {
        Self::new()
    }
}

/// Classify a Wi-Fi-only iOS device's connection status and capability list.
///
/// Never emits `usb_required_for_touch`: when reachable over Wi-Fi without an accepted
/// `RpPairingFile` (or without CoreDevice HID), reports `status = "wifi_pairing_required"`
/// while keeping available `lock` / `ocr` capabilities enabled.
pub fn classify_wifi_device_status(
    cd_caps: Option<&CoreDeviceCaps>,
    rp_49152_open: bool,
    lockdown_62078_open: bool,
    devicectl_connected: bool,
) -> (bool, &'static str, Vec<String>) {
    let wifi_reachable = rp_49152_open || lockdown_62078_open || devicectl_connected;
    if !wifi_reachable {
        return (false, "wifi_unreachable", vec!["wifi".to_string()]);
    }

    let mut capabilities = vec!["wifi".to_string()];
    if lockdown_62078_open {
        capabilities.push("lock".to_string());
    }
    if devicectl_connected {
        capabilities.push("ocr".to_string());
        capabilities.push("coredevice_screenshot".to_string());
    }
    if let Some(caps) = cd_caps {
        for cap in caps.to_capability_strings() {
            if !capabilities.contains(&cap) {
                capabilities.push(cap);
            }
        }
        if caps.has_hid() {
            return (true, "coredevice_ready", capabilities);
        }
    }
    (true, "wifi_pairing_required", capabilities)
}

/// Convert a device display name into a best-effort Bonjour `.local` hostname fallback
/// (e.g. `"KOCA’s iPhone 16"` -> `"KOCAs-iPhone-16.local"`).
fn sanitize_name_to_local_hostname(name: &str) -> Option<String> {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in name.chars() {
        if ch == '\'' || ch == '\u{2019}' || ch == '\u{2018}' {
            continue;
        }
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        None
    } else {
        Some(format!("{trimmed}.local"))
    }
}

/// Extract deduplicated `.local` mDNS hostname candidates from `devicectl` `connectionProperties`.
///
/// Converts `<host>.coredevice.local` entries in `localHostnames` / `potentialHostnames` to
/// standard Bonjour `<host>.local` names, then appends a sanitized `<device-name>.local` fallback.
pub fn extract_mdns_hostnames(
    connection_props: Option<&serde_json::Value>,
    device_name: &str,
) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen_lower = HashSet::new();
    let mut push = |raw: &str| {
        let trimmed = raw.trim().trim_end_matches('.');
        if trimmed.is_empty() {
            return;
        }
        let lower = trimmed.to_ascii_lowercase();
        let candidate = if let Some(prefix_len) = lower.strip_suffix(".coredevice.local").map(str::len) {
            format!("{}.local", &trimmed[..prefix_len])
        } else if lower.ends_with(".local") {
            trimmed.to_string()
        } else {
            return;
        };
        let key = candidate.to_ascii_lowercase();
        if seen_lower.insert(key) {
            out.push(candidate);
        }
    };

    if let Some(cp) = connection_props {
        for field in ["localHostnames", "potentialHostnames"] {
            if let Some(arr) = cp.get(field).and_then(serde_json::Value::as_array) {
                for item in arr {
                    if let Some(host) = item.as_str() {
                        push(host);
                    }
                }
            }
        }
    }
    if let Some(fallback) = sanitize_name_to_local_hostname(device_name) {
        push(&fallback);
    }
    out
}

/// Sort resolved candidate socket addresses so LAN IPv4 is probed before link-local IPv6.
pub fn sort_probe_addrs(addrs: Vec<SocketAddr>) -> Vec<WifiEndpoint> {
    let mut scored: Vec<(u8, WifiEndpoint)> = Vec::new();
    let mut seen = HashSet::new();
    for sa in addrs {
        let (addr, scope_id) = match sa {
            SocketAddr::V4(v4) => (IpAddr::V4(*v4.ip()), None),
            SocketAddr::V6(v6) => (
                IpAddr::V6(*v6.ip()),
                if v6.scope_id() != 0 {
                    Some(v6.scope_id())
                } else {
                    None
                },
            ),
        };
        let priority = match addr {
            IpAddr::V4(ip) if !ip.is_link_local() && !ip.is_unspecified() => 0,
            IpAddr::V4(ip) if ip.is_link_local() => 1,
            IpAddr::V6(ip) if !ip.is_unicast_link_local() && !ip.is_unspecified() => 2,
            IpAddr::V6(_) => 3,
            IpAddr::V4(_) => 4,
        };
        let key = (addr, scope_id);
        if seen.insert(key) {
            scored.push((priority, WifiEndpoint { addr, scope_id }));
        }
    }
    scored.sort_by_key(|(prio, _)| *prio);
    scored.into_iter().map(|(_, ep)| ep).collect()
}

/// Parse `xcrun devicectl list devices --json-output` into paired physical iOS entries
/// along with derived `.local` mDNS hostnames for direct Wi-Fi probing.
pub fn parse_devicectl_entries_json(raw: &str) -> Vec<DevicectlDeviceEntry> {
    let Ok(root) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    let Some(devices) = root
        .get("result")
        .and_then(|r| r.get("devices"))
        .and_then(serde_json::Value::as_array)
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for dev in devices {
        let hp = dev.get("hardwareProperties");
        let dp = dev.get("deviceProperties");
        let cp = dev.get("connectionProperties");
        let reality = hp.and_then(|h| h.get("reality")).and_then(|v| v.as_str());
        if reality != Some("physical") {
            continue;
        }
        let platform = hp.and_then(|h| h.get("platform")).and_then(|v| v.as_str());
        if platform != Some("iOS") {
            continue;
        }
        let pairing_state = cp
            .and_then(|c| c.get("pairingState"))
            .and_then(|v| v.as_str());
        if pairing_state != Some("paired") {
            continue;
        }
        let Some(udid) = hp
            .and_then(|h| h.get("udid"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let name = dp
            .and_then(|d| d.get("name"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(udid);
        let os_version = dp
            .and_then(|d| d.get("osVersionNumber"))
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let dev_mode_enabled = dp
            .and_then(|d| d.get("developerModeStatus"))
            .and_then(|v| v.as_str())
            .map(|s| s.eq_ignore_ascii_case("enabled"))
            .unwrap_or(false);
        let tunnel_state = cp
            .and_then(|c| c.get("tunnelState"))
            .and_then(|v| v.as_str())
            .unwrap_or("disconnected");
        let transport_type = cp
            .and_then(|c| c.get("transportType"))
            .and_then(|v| v.as_str());
        let connected = tunnel_state == "connected";
        let mut capabilities = Vec::new();
        if transport_type == Some("localNetwork") {
            capabilities.push("wifi".to_string());
        }
        if dev_mode_enabled && connected {
            capabilities.push("ocr".to_string());
            capabilities.push("coredevice_screenshot".to_string());
        }
        let status = if connected {
            format!("coredevice_{tunnel_state}")
        } else {
            "wifi_unreachable".to_string()
        };
        let mdns_hostnames = extract_mdns_hostnames(cp, name);
        out.push(DevicectlDeviceEntry {
            info: PhoneDeviceInfo {
                platform: PhonePlatform::Ios,
                id: udid.to_string(),
                name: name.to_string(),
                connected,
                status: Some(status),
                os_version,
                capabilities,
            },
            mdns_hostnames,
        });
    }
    out
}

/// Parse `xcrun devicectl list devices --json-output` output into paired physical iOS devices.
pub fn parse_devicectl_devices_json(raw: &str) -> Vec<PhoneDeviceInfo> {
    parse_devicectl_entries_json(raw)
        .into_iter()
        .map(|e| e.info)
        .collect()
}

#[cfg(target_os = "macos")]
struct TempFileGuard(std::path::PathBuf);

#[cfg(target_os = "macos")]
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[cfg(target_os = "macos")]
async fn list_devicectl_entries() -> Vec<DevicectlDeviceEntry> {
    let tmp = std::env::temp_dir().join(format!("imcodes-devicectl-{}.json", uuid::Uuid::new_v4()));
    let _guard = TempFileGuard(tmp.clone());
    let tmp_str = tmp.to_string_lossy().into_owned();
    let status = tokio::time::timeout(
        Duration::from_secs(10),
        tokio::process::Command::new("/usr/bin/xcrun")
            .args(["devicectl", "list", "devices", "--json-output", &tmp_str])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status(),
    )
    .await;
    if !matches!(status, Ok(Ok(s)) if s.success()) {
        return Vec::new();
    }
    let Ok(raw) = tokio::fs::read_to_string(&tmp).await else {
        return Vec::new();
    };
    parse_devicectl_entries_json(&raw)
}

#[cfg(target_os = "macos")]
async fn capture_devicectl_screenshot(device_id: &str) -> Result<Vec<u8>, String> {
    let tmp = std::env::temp_dir().join(format!("imcodes-ios-shot-{}.png", uuid::Uuid::new_v4()));
    let _guard = TempFileGuard(tmp.clone());
    let tmp_str = tmp.to_string_lossy().into_owned();
    let out = tokio::time::timeout(
        Duration::from_secs(25),
        tokio::process::Command::new("/usr/bin/xcrun")
            .args([
                "devicectl",
                "device",
                "capture",
                "screenshot",
                "--device",
                device_id,
                "--destination",
                &tmp_str,
                "--timeout",
                "20",
            ])
            .output(),
    )
    .await
    .map_err(|_| "ios_coredevice_screenshot_timeout".to_string())?
    .map_err(|e| format!("ios_coredevice_unavailable: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!(
            "ios_coredevice_screenshot_failed: {}",
            stderr.trim()
        ));
    }
    tokio::fs::read(&tmp)
        .await
        .map_err(|e| format!("ios_coredevice_screenshot_read_failed: {e}"))
}

async fn probe_tcp_lockdownd(ep: WifiEndpoint) -> bool {
    matches!(
        tokio::time::timeout(
            WIFI_PROBE_TIMEOUT,
            tokio::net::TcpStream::connect(ep.socket_addr(LOCKDOWN_TCP_PORT)),
        )
        .await,
        Ok(Ok(_))
    )
}

async fn probe_wifi_ports(ep: WifiEndpoint) -> WifiPortProbe {
    let rp_addr = ep.socket_addr(DEFAULT_REMOTE_PAIRING_PORT);
    let (rp_49152, lockdown_62078) = tokio::join!(
        probe_tcp_remote_pairing(rp_addr),
        probe_tcp_lockdownd(ep)
    );
    WifiPortProbe {
        rp_49152,
        lockdown_62078,
    }
}

enum ResolvedIosDevice {
    Usb(idevice::provider::UsbmuxdProvider),
    Wifi {
        endpoint: WifiEndpoint,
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
        }
    }

    pub fn data_dir(&self) -> &std::path::Path {
        &self.data_dir
    }

    pub async fn shutdown(&self) {
        self.coredevice.shutdown_all().await;
    }

    fn cached_wifi_endpoint(&self, device_id: &str) -> Option<WifiEndpoint> {
        self.wifi_cache.lock().ok()?.get(device_id).copied()
    }

    fn cache_wifi_endpoint(&self, device_id: &str, ep: WifiEndpoint) {
        if let Ok(mut map) = self.wifi_cache.lock() {
            map.insert(device_id.to_string(), ep);
        }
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
    ) -> Result<IosProvider, String> {
        let pairing_file = mux
            .get_pair_record(device_id)
            .await
            .map_err(|e| format!("ios_pair_record_not_found: {e}"))?;
        self.cache_wifi_endpoint(device_id, ep);
        Ok(IosProvider::Wifi(TcpProvider {
            addr: ep.addr,
            scope_id: ep.scope_id,
            pairing_file,
            label: DEFAULT_LABEL.to_string(),
        }))
    }

    async fn discover_wifi_endpoint_with_ports(
        &self,
        device_id: &str,
        mdns_hostnames: &[String],
    ) -> Option<(WifiEndpoint, WifiPortProbe)> {
        let deadline = Instant::now() + WIFI_DISCOVERY_BUDGET;
        if let Some(cached) = self.cached_wifi_endpoint(device_id) {
            let ports = probe_wifi_ports(cached).await;
            if ports.any_open() {
                return Some((cached, ports));
            }
            self.invalidate_wifi_state(device_id).await;
        }
        for host in mdns_hostnames {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            let lookup_budget = remaining.min(WIFI_RESOLVE_TIMEOUT);
            let Ok(Ok(iter)) = tokio::time::timeout(
                lookup_budget,
                tokio::net::lookup_host((host.as_str(), DEFAULT_REMOTE_PAIRING_PORT)),
            )
            .await
            else {
                continue;
            };
            let candidates = sort_probe_addrs(iter.collect());
            for ep in candidates {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return None;
                }
                let ports = probe_wifi_ports(ep).await;
                if ports.any_open() {
                    self.cache_wifi_endpoint(device_id, ep);
                    return Some((ep, ports));
                }
            }
        }
        None
    }

    async fn resolve_device(&self, device_id: &str) -> Result<ResolvedIosDevice, String> {
        let mut mux_opt = UsbmuxdConnection::default().await.ok();
        let addr = UsbmuxdAddr::default();

        // 1. Prefer live usbmuxd entries (USB first, then Network IP).
        if let Some(mux) = mux_opt.as_mut() {
            if let Ok(devices) = mux.get_devices().await {
                if let Some(usb_dev) = devices
                    .iter()
                    .find(|d| d.udid == device_id && matches!(d.connection_type, Connection::Usb))
                {
                    return Ok(ResolvedIosDevice::Usb(usb_dev.to_provider(addr, DEFAULT_LABEL)));
                }
                if let Some(net_dev) = devices
                    .iter()
                    .find(|d| d.udid == device_id && matches!(d.connection_type, Connection::Network(_)))
                {
                    if let Connection::Network(ip) = net_dev.connection_type {
                        let ep = WifiEndpoint {
                            addr: ip,
                            scope_id: None,
                        };
                        let ports = probe_wifi_ports(ep).await;
                        let lockdown_provider = if ports.lockdown_62078 {
                            self.build_wifi_provider(mux, device_id, ep).await.ok()
                        } else {
                            self.cache_wifi_endpoint(device_id, ep);
                            None
                        };
                        return Ok(ResolvedIosDevice::Wifi {
                            endpoint: ep,
                            ports,
                            lockdown_provider,
                        });
                    }
                }
            }
        }

        // 2. Try cached Wi-Fi endpoint (checks both 49152 RemotePairing and 62078 lockdownd).
        if let Some(cached) = self.cached_wifi_endpoint(device_id) {
            let ports = probe_wifi_ports(cached).await;
            if ports.any_open() {
                let lockdown_provider = match (ports.lockdown_62078, mux_opt.as_mut()) {
                    (true, Some(mux)) => self.build_wifi_provider(mux, device_id, cached).await.ok(),
                    _ => None,
                };
                return Ok(ResolvedIosDevice::Wifi {
                    endpoint: cached,
                    ports,
                    lockdown_provider,
                });
            }
            self.invalidate_wifi_state(device_id).await;
        }

        // 3. Discover pure Wi-Fi endpoint from devicectl mDNS `.local` hostnames (macOS).
        #[cfg(target_os = "macos")]
        {
            let entries = list_devicectl_entries().await;
            if let Some(entry) = entries.into_iter().find(|e| e.info.id == device_id) {
                if let Some((ep, ports)) = self
                    .discover_wifi_endpoint_with_ports(device_id, &entry.mdns_hostnames)
                    .await
                {
                    let lockdown_provider = match (ports.lockdown_62078, mux_opt.as_mut()) {
                        (true, Some(mux)) => self.build_wifi_provider(mux, device_id, ep).await.ok(),
                        _ => None,
                    };
                    return Ok(ResolvedIosDevice::Wifi {
                        endpoint: ep,
                        ports,
                        lockdown_provider,
                    });
                }
                return Err(format!(
                    "ios_wifi_unreachable: {device_id} unreachable over USB or Wi-Fi (ports {DEFAULT_REMOTE_PAIRING_PORT}/{LOCKDOWN_TCP_PORT})"
                ));
            }
        }

        Err("ios_device_not_found: device not found over USB or Wi-Fi".to_string())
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
        Ok(result)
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
                ports,
                lockdown_provider,
            }) => {
                // Pure-Rust Wi-Fi RemotePairing TLS-PSK CoreDevice screenshot when paired.
                if ports.rp_49152 {
                    if let Some(pairing_file) = self.load_rp_pairing(device_id) {
                        let transport = CoreDeviceTransport::WifiRemotePairing {
                            addr: endpoint.socket_addr(DEFAULT_REMOTE_PAIRING_PORT),
                            pairing_file,
                            sending_host: self.sending_host.clone(),
                        };
                        match self
                            .coredevice
                            .capture_screenshot(device_id.to_string(), transport)
                            .await
                        {
                            Ok(bytes) if !bytes.is_empty() => return Ok(bytes),
                            Ok(_) => {}
                            Err(err) if err.starts_with("ios_wifi_remote_pairing_rejected") => {
                                self.coredevice.evict_session(device_id).await;
                            }
                            Err(_) => {
                                self.invalidate_wifi_state(device_id).await;
                            }
                        }
                    }
                }
                if let Some(provider) = lockdown_provider {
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
        match self.resolve_device(device_id).await? {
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
                endpoint, ports, ..
            } => {
                let Some(pairing_file) = self.load_rp_pairing(device_id) else {
                    return Err(
                        "ios_wifi_remote_pairing_required: run 'imcodes-local-automation pair ios-wifi' to pair this iPhone for Wi-Fi touch control"
                            .to_string(),
                    );
                };
                if !ports.rp_49152 {
                    return Err(format!(
                        "ios_wifi_unreachable: {device_id} RemotePairing port {DEFAULT_REMOTE_PAIRING_PORT} unreachable"
                    ));
                }
                let transport = CoreDeviceTransport::WifiRemotePairing {
                    addr: endpoint.socket_addr(DEFAULT_REMOTE_PAIRING_PORT),
                    pairing_file,
                    sending_host: self.sending_host.clone(),
                };
                match self
                    .coredevice
                    .perform_gesture(device_id.to_string(), transport, gesture, coords)
                    .await
                {
                    Ok(()) => Ok(()),
                    Err(err) if err.starts_with("ios_wifi_remote_pairing_rejected") => {
                        self.coredevice.evict_session(device_id).await;
                        Err(format!(
                            "ios_wifi_remote_pairing_required: saved pairing rejected ({err})"
                        ))
                    }
                    Err(err) => {
                        self.invalidate_wifi_state(device_id).await;
                        Err(err)
                    }
                }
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
                ports,
                lockdown_provider,
            } => {
                let mut last_err = None;
                if let Some(provider) = lockdown_provider {
                    match DiagnosticsRelayClient::connect(&provider).await {
                        Ok(mut diag) => match diag.sleep().await {
                            Ok(()) => return Ok(()),
                            Err(diag_err) => last_err = Some(format!("ios_lock_failed: {diag_err}")),
                        },
                        Err(diag_err) => {
                            last_err = Some(format!("ios_diagnostics_relay_failed: {diag_err}"));
                        }
                    }
                }
                if ports.rp_49152 {
                    if let Some(pairing_file) = self.load_rp_pairing(device_id) {
                        let transport = CoreDeviceTransport::WifiRemotePairing {
                            addr: endpoint.socket_addr(DEFAULT_REMOTE_PAIRING_PORT),
                            pairing_file,
                            sending_host: self.sending_host.clone(),
                        };
                        if self
                            .coredevice
                            .press_power_button(device_id.to_string(), transport)
                            .await
                            .is_ok()
                        {
                            return Ok(());
                        }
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
        ep: WifiEndpoint,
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
        let cd_caps = if ports.rp_49152 {
            if let Some(pairing_file) = self.load_rp_pairing(udid) {
                let transport = CoreDeviceTransport::WifiRemotePairing {
                    addr: ep.socket_addr(DEFAULT_REMOTE_PAIRING_PORT),
                    pairing_file,
                    sending_host: self.sending_host.clone(),
                };
                match self
                    .coredevice
                    .probe_capabilities_checked(udid, transport)
                    .await
                {
                    Ok(caps) => Some(caps),
                    Err(err) if err.starts_with("ios_wifi_remote_pairing_rejected") => {
                        self.coredevice.evict_session(udid).await;
                        None
                    }
                    Err(_) => None,
                }
            } else {
                None
            }
        } else {
            None
        };
        let (connected, status, capabilities) = classify_wifi_device_status(
            cd_caps.as_ref(),
            ports.rp_49152,
            ports.lockdown_62078,
            devicectl_connected,
        );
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
            for (udid, ip) in network_devs {
                if !seen.insert(udid.clone()) {
                    continue;
                }
                let ep = WifiEndpoint {
                    addr: ip,
                    scope_id: None,
                };
                let ports = probe_wifi_ports(ep).await;
                let lockdown_provider = match (ports.lockdown_62078, mux_opt.as_mut()) {
                    (true, Some(mux)) => self.build_wifi_provider(mux, &udid, ep).await.ok(),
                    _ => None,
                };
                let info = self
                    .build_wifi_device_info(
                        &udid,
                        ep,
                        ports,
                        lockdown_provider.as_ref(),
                        None,
                        None,
                        false,
                    )
                    .await;
                out.push(info);
            }
            #[cfg(target_os = "macos")]
            {
                for entry in list_devicectl_entries().await {
                    if !seen.insert(entry.info.id.clone()) {
                        continue;
                    }
                    let devicectl_connected = entry.info.connected;
                    if let Some((ep, ports)) = self
                        .discover_wifi_endpoint_with_ports(&entry.info.id, &entry.mdns_hostnames)
                        .await
                    {
                        let lockdown_provider = match (ports.lockdown_62078, mux_opt.as_mut()) {
                            (true, Some(mux)) => {
                                self.build_wifi_provider(mux, &entry.info.id, ep).await.ok()
                            }
                            _ => None,
                        };
                        let info = self
                            .build_wifi_device_info(
                                &entry.info.id,
                                ep,
                                ports,
                                lockdown_provider.as_ref(),
                                Some(entry.info.name.clone()),
                                entry.info.os_version.clone(),
                                devicectl_connected,
                            )
                            .await;
                        out.push(info);
                    } else if devicectl_connected {
                        let (connected, status, capabilities) =
                            classify_wifi_device_status(None, false, false, true);
                        out.push(PhoneDeviceInfo {
                            connected,
                            status: Some(status.to_string()),
                            capabilities,
                            ..entry.info
                        });
                    } else {
                        self.invalidate_wifi_state(&entry.info.id).await;
                        out.push(entry.info);
                    }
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
}

#[cfg(test)]
#[path = "ios_tests.rs"]
mod tests;
