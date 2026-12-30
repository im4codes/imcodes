//! Pure-Rust iOS phone backend backed by `idevice` (zero Python, zero OpenSSL).
//!
//! Capability tiers reported clearly:
//! - Classic `usbmuxd` + `lockdownd`: device listing & device info
//! - `diagnostics_relay`: native lock (`Sleep`)
//! - CoreDevice RSD (iOS 17+/26+/27+ over USB, zero WDA): `ScreenCaptureServiceClient`
//!   screenshots (`coredevice_screenshot` + `ocr`) and `DisplayServiceClient`-gated
//!   `UniversalHidServiceClient` / `IndigoHidClient` touch/swipe/button gestures
//!   (`coredevice_hid`, `swipe`, `tap`) with automatic landscape orientation adaptation.
//! - `screenshotr`: classic screenshot capture fallback (DDI / Developer Mode)
//! - `wda`: accessibility UI-tree text (`source`), screenshot, tap, swipe, and hardware button
//!   when WebDriverAgent is running on the device over USB port forwarding.

use crate::config::{PhoneGestureKind, PhonePlatform, ScanRegion};
use crate::ocr::{BoxFuture, TextHit};
use crate::phone::ios_coredevice::CoreDeviceSessionManager;
use crate::phone::orientation::{
    directional_gesture_norm, oriented_viewport_dimensions, parse_wda_orientation,
};
use crate::phone::xml_tree::parse_ios_wda_source_xml;
use crate::phone::{filter_hits_by_region, PhoneBackend, PhoneDeviceInfo};
use idevice::provider::UsbmuxdProvider;
use idevice::services::diagnostics_relay::DiagnosticsRelayClient;
use idevice::services::lockdown::LockdownClient;
use idevice::services::screenshotr::ScreenshotService;
use idevice::services::wda::WdaClient;
use idevice::usbmuxd::{UsbmuxdAddr, UsbmuxdConnection};
use idevice::IdeviceService;
use std::time::Duration;

const DEFAULT_LABEL: &str = "imcodes-local-automation";
const WDA_TIMEOUT: Duration = Duration::from_secs(6);

#[derive(Default)]
pub struct IosBackend {
    coredevice: CoreDeviceSessionManager,
}

/// Parse `xcrun devicectl list devices --json-output` output into paired physical iOS devices.
pub fn parse_devicectl_devices_json(raw: &str) -> Vec<PhoneDeviceInfo> {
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
        let wireless_disconnected = !connected && transport_type == Some("localNetwork");
        let mut capabilities = Vec::new();
        if dev_mode_enabled && connected {
            capabilities.push("ocr".to_string());
            capabilities.push("coredevice_screenshot".to_string());
        }
        if wireless_disconnected {
            capabilities.push("usb_required_for_touch".to_string());
        } else {
            capabilities.push("wda_or_rsd_required_for_ui_and_touch".to_string());
        }
        let status = if wireless_disconnected {
            "usb_required_for_touch".to_string()
        } else {
            format!("coredevice_{tunnel_state}")
        };
        out.push(PhoneDeviceInfo {
            platform: PhonePlatform::Ios,
            id: udid.to_string(),
            name: name.to_string(),
            connected,
            status: Some(status),
            os_version,
            capabilities,
        });
    }
    out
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
async fn list_devicectl_devices() -> Vec<PhoneDeviceInfo> {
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
    parse_devicectl_devices_json(&raw)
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

impl IosBackend {
    pub fn new() -> Self {
        Self {
            coredevice: CoreDeviceSessionManager::new(),
        }
    }

    pub async fn shutdown(&self) {
        self.coredevice.shutdown_all().await;
    }

    async fn resolve_provider(device_id: &str) -> Result<UsbmuxdProvider, String> {
        let mut mux = UsbmuxdConnection::default()
            .await
            .map_err(|e| format!("ios_usbmuxd_unavailable: {e}"))?;
        let target = mux
            .get_device(device_id)
            .await
            .map_err(|e| format!("ios_device_not_found: {e}"))?;
        let addr = UsbmuxdAddr::default();
        Ok(target.to_provider(addr, DEFAULT_LABEL))
    }

    async fn read_device_info_strings(provider: &UsbmuxdProvider) -> (Option<String>, Option<String>) {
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

    async fn capture_screenshot_inner(&self, device_id: &str) -> Result<Vec<u8>, String> {
        match Self::resolve_provider(device_id).await {
            Ok(provider) => {
                // Prefer WDA PNG screenshot when active, then pure-Rust CoreDevice
                // ScreenCaptureServiceClient, then classic `screenshotr`.
                let mut wda = WdaClient::new(&provider).with_timeout(Duration::from_millis(1200));
                if let Ok(session_id) = wda.start_session(None).await {
                    if let Ok(bytes) = wda.screenshot(Some(&session_id)).await {
                        if !bytes.is_empty() {
                            return Ok(bytes);
                        }
                    }
                }
                if let Ok(bytes) = self
                    .coredevice
                    .capture_screenshot(device_id.to_string(), provider.clone())
                    .await
                {
                    if !bytes.is_empty() {
                        return Ok(bytes);
                    }
                }
                if let Ok(mut screenshot) = ScreenshotService::connect(&provider).await {
                    if let Ok(bytes) = screenshot.take_screenshot().await {
                        if !bytes.is_empty() {
                            return Ok(bytes);
                        }
                    }
                }
                #[cfg(target_os = "macos")]
                {
                    capture_devicectl_screenshot(device_id).await
                }
                #[cfg(not(target_os = "macos"))]
                {
                    Err("ios_developer_mode_required: screenshotr unavailable (enable Developer Mode / mount DDI or start WDA)".into())
                }
            }
            Err(mux_err) => {
                #[cfg(target_os = "macos")]
                {
                    capture_devicectl_screenshot(device_id)
                        .await
                        .map_err(|cd_err| format!("{mux_err}; {cd_err}"))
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
        let provider = Self::resolve_provider(device_id).await?;
        let mut wda = WdaClient::new(&provider).with_timeout(Duration::from_millis(1500));
        if let Ok(session_id) = wda.start_session(None).await {
            if let Some((sx, sy, ex, ey)) = directional_gesture_norm(gesture) {
                let (w, h) = Self::window_size_points(&wda, &session_id).await;
                wda.swipe(
                    (sx as f64 * w).round() as i64,
                    (sy as f64 * h).round() as i64,
                    (ex as f64 * w).round() as i64,
                    (ey as f64 * h).round() as i64,
                    0.25,
                    Some(&session_id),
                )
                .await
                .map_err(|e| format!("ios_wda_swipe_failed: {e}"))?;
                return Ok(());
            }
            return match gesture {
                PhoneGestureKind::TapMatched | PhoneGestureKind::TapXy => {
                    let (nx, ny) = coords
                        .ok_or_else(|| "tap gesture requires normalized coordinates".to_string())?;
                    let (w, h) = Self::window_size_points(&wda, &session_id).await;
                    wda.tap(
                        Some((nx as f64 * w).round()),
                        Some((ny as f64 * h).round()),
                        None,
                        Some(&session_id),
                    )
                    .await
                    .map_err(|e| format!("ios_wda_tap_failed: {e}"))?;
                    Ok(())
                }
                PhoneGestureKind::KeyHome => wda
                    .press_button("home", Some(&session_id))
                    .await
                    .map_err(|e| format!("ios_wda_button_failed: {e}")),
                _ => unreachable!("directional gestures handled above"),
            };
        }

        // Pure-Rust CoreDevice RSD HID path (no WDA required on iOS 17+/26+/27+).
        self.coredevice
            .perform_gesture(device_id.to_string(), provider, gesture, coords)
            .await
    }

    async fn lock_device_inner(&self, device_id: &str) -> Result<(), String> {
        let provider = Self::resolve_provider(device_id).await?;
        match DiagnosticsRelayClient::connect(&provider).await {
            Ok(mut diag) => match diag.sleep().await {
                Ok(()) => Ok(()),
                Err(diag_err) => {
                    if self
                        .coredevice
                        .press_power_button(device_id.to_string(), provider)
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
                    .press_power_button(device_id.to_string(), provider)
                    .await
                    .is_ok()
                {
                    return Ok(());
                }
                Err(format!("ios_diagnostics_relay_failed: {diag_err}"))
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
        // Ensure dimensions reflect landscape orientation when `/orientation` reports landscape
        // but `/window/size` returns portrait points.
        if let Ok(raw_orient) = wda.orientation(Some(session_id)).await {
            let orient = parse_wda_orientation(&raw_orient);
            let (ow, oh) = oriented_viewport_dimensions(w.round() as u32, h.round() as u32, orient);
            w = ow as f64;
            h = oh as f64;
        }
        (w, h)
    }
}

impl PhoneBackend for IosBackend {
    fn platform(&self) -> PhonePlatform {
        PhonePlatform::Ios
    }

    fn list_devices<'a>(&'a self) -> BoxFuture<'a, Result<Vec<PhoneDeviceInfo>, String>> {
        Box::pin(async move {
            let mut out = Vec::new();
            let mut seen = std::collections::HashSet::new();
            if let Ok(mut mux) = UsbmuxdConnection::default().await {
                if let Ok(devices) = mux.get_devices().await {
                    let addr = UsbmuxdAddr::default();
                    for dev in devices {
                        let provider = dev.to_provider(addr.clone(), DEFAULT_LABEL);
                        let (name, os_version) = Self::read_device_info_strings(&provider).await;
                        let wda_ready = WdaClient::new(&provider)
                            .with_timeout(Duration::from_millis(800))
                            .status()
                            .await
                            .is_ok();
                        let cd_caps = self
                            .coredevice
                            .probe_capabilities(&dev.udid, provider.clone())
                            .await;
                        let mut capabilities =
                            vec!["lock".to_string(), "screenshotr".to_string()];
                        if wda_ready {
                            for cap in ["ui_text", "ocr", "swipe", "tap"] {
                                capabilities.push(cap.to_string());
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
                        seen.insert(dev.udid.clone());
                        out.push(PhoneDeviceInfo {
                            platform: PhonePlatform::Ios,
                            id: dev.udid.clone(),
                            name: name.unwrap_or_else(|| dev.udid.clone()),
                            connected: true,
                            status: Some(status.to_string()),
                            os_version,
                            capabilities,
                        });
                    }
                }
            }
            #[cfg(target_os = "macos")]
            {
                for dev in list_devicectl_devices().await {
                    if seen.insert(dev.id.clone()) {
                        out.push(dev);
                    }
                }
            }
            Ok(out)
        })
    }

    fn is_screen_on<'a>(&'a self, device_id: &'a str) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            match Self::resolve_provider(device_id).await {
                Ok(provider) => {
                    let mut lockdown = LockdownClient::connect(&provider)
                        .await
                        .map_err(|e| format!("ios_lockdown_failed: {e}"))?;
                    // Attempt classic lock-state probe when exposed; default to true so callers
                    // without lockdown lock-state exposure can still rely on WDA/screenshot results.
                    let locked = lockdown
                        .get_value(Some("PasswordProtected"), None)
                        .await
                        .ok()
                        .and_then(|_| None::<bool>)
                        .unwrap_or(false);
                    Ok(!locked)
                }
                Err(mux_err) => {
                    #[cfg(target_os = "macos")]
                    {
                        if list_devicectl_devices()
                            .await
                            .iter()
                            .any(|d| d.id == device_id && d.connected)
                        {
                            return Ok(true);
                        }
                    }
                    Err(mux_err)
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
            let provider = Self::resolve_provider(device_id).await?;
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
