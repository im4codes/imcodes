//! Wi-Fi endpoint discovery, port probing, `devicectl` parsing/screenshot helpers, and
//! status classification for [`crate::phone::ios::IosBackend`].

use crate::config::PhonePlatform;
use crate::phone::ios_coredevice::CoreDeviceCaps;
use crate::phone::ios_macos_native_tunnel::MACOS_LOCAL_NETWORK_PERMISSION_ERR;
use crate::phone::ios_remote_pairing::{probe_tcp_remote_pairing, DEFAULT_REMOTE_PAIRING_PORT};
use crate::phone::PhoneDeviceInfo;
use std::collections::HashSet;
use std::net::{IpAddr, SocketAddr, SocketAddrV6};
use std::time::Duration;

pub const LOCKDOWN_TCP_PORT: u16 = 62078;
const WIFI_PROBE_TIMEOUT: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WifiEndpoint {
    pub addr: IpAddr,
    pub scope_id: Option<u32>,
}

impl WifiEndpoint {
    pub fn socket_addr(self, port: u16) -> SocketAddr {
        match self.addr {
            IpAddr::V4(_) => SocketAddr::new(self.addr, port),
            IpAddr::V6(v6) => {
                SocketAddr::V6(SocketAddrV6::new(v6, port, 0, self.scope_id.unwrap_or(0)))
            }
        }
    }
}

/// Reachability probe result for a Wi-Fi iOS endpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WifiPortProbe {
    pub rp_49152: bool,
    pub lockdown_62078: bool,
}

impl WifiPortProbe {
    pub fn any_open(self) -> bool {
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

/// Classify a Wi-Fi-only iOS device's connection status and capability list.
///
/// Never emits `usb_required_for_touch`: when reachable over Wi-Fi without an accepted
/// native or `RpPairingFile` CoreDevice HID session, reports `status = "wifi_pairing_required"`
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

/// Map a macOS native Wi-Fi tunnel error into a `PhoneDeviceInfo` status tuple when actionable.
pub fn classify_macos_native_probe_error(err: &str) -> Option<(bool, &'static str, Vec<String>)> {
    if err.starts_with(MACOS_LOCAL_NETWORK_PERMISSION_ERR) {
        return Some((
            false,
            "local_network_permission_required",
            vec!["wifi".to_string()],
        ));
    }
    None
}

/// Convert a device display name into a best-effort Bonjour `.local` hostname fallback
/// (e.g. `"KOCA's iPhone 16"` -> `"KOCAs-iPhone-16.local"`).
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
        let candidate = if let Some(prefix_len) = lower.strip_suffix(".coredevice.local").map(str::len)
        {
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
pub async fn list_devicectl_entries() -> Vec<DevicectlDeviceEntry> {
    let tmp = std::env::temp_dir().join(format!("imcodes-devicectl-{}.json", uuid::Uuid::new_v4()));
    let _guard = TempFileGuard(tmp.clone());
    let tmp_str = tmp.to_string_lossy().into_owned();
    let status = tokio::time::timeout(
        Duration::from_secs(10),
        tokio::process::Command::new("/usr/bin/xcrun")
            .args(["devicectl", "list", "devices", "--json-output", &tmp_str])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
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
pub async fn capture_devicectl_screenshot(device_id: &str) -> Result<Vec<u8>, String> {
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
            .kill_on_drop(true)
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

pub async fn probe_tcp_lockdownd(ep: WifiEndpoint) -> bool {
    matches!(
        tokio::time::timeout(
            WIFI_PROBE_TIMEOUT,
            tokio::net::TcpStream::connect(ep.socket_addr(LOCKDOWN_TCP_PORT)),
        )
        .await,
        Ok(Ok(_))
    )
}

pub async fn probe_wifi_ports_with_port(ep: WifiEndpoint, rp_port: u16) -> WifiPortProbe {
    let rp_addr = ep.socket_addr(rp_port);
    let (rp_49152, lockdown_62078) =
        tokio::join!(probe_tcp_remote_pairing(rp_addr), probe_tcp_lockdownd(ep));
    WifiPortProbe {
        rp_49152,
        lockdown_62078,
    }
}

pub async fn probe_wifi_ports(ep: WifiEndpoint) -> WifiPortProbe {
    probe_wifi_ports_with_port(ep, DEFAULT_REMOTE_PAIRING_PORT).await
}
