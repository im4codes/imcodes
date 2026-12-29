//! Pure-Rust iOS phone backend backed by `idevice` (zero Python, zero OpenSSL).
//!
//! Capability tiers reported clearly:
//! - Classic `usbmuxd` + `lockdownd`: device listing & device info
//! - `diagnostics_relay`: native lock (`Sleep`)
//! - `screenshotr`: screenshot capture (requires DDI / Developer Mode on modern iOS)
//! - `wda`: accessibility UI-tree text (`source`), screenshot, tap, swipe, and hardware button
//!   when WebDriverAgent is running on the device over USB port forwarding.
//!   Without WDA or an active iOS 17+ RSD tunnel (`IndigoHidClient` / `UniversalHidServiceClient`),
//!   UI-tree and touch calls return structured `ios_wda_or_rsd_required` errors.

use crate::config::{PhoneGestureKind, PhonePlatform, ScanRegion};
use crate::ocr::{BoxFuture, TextHit};
use crate::phone::xml_tree::parse_ios_wda_source_xml;
use crate::phone::{
    directional_swipe_norm, filter_hits_by_region, PhoneBackend, PhoneDeviceInfo,
};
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
pub struct IosBackend;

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
        let mut capabilities = Vec::new();
        if dev_mode_enabled {
            capabilities.push("ocr".to_string());
            capabilities.push("coredevice_screenshot".to_string());
        }
        capabilities.push("wda_or_rsd_required_for_ui_and_touch".to_string());
        out.push(PhoneDeviceInfo {
            platform: PhonePlatform::Ios,
            id: udid.to_string(),
            name: name.to_string(),
            connected: tunnel_state == "connected"
                || cp.and_then(|c| c.get("transportType")).is_some(),
            status: Some(format!("coredevice_{tunnel_state}")),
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
        Self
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

    async fn window_size_points(wda: &WdaClient<'_>, session_id: &str) -> (f64, f64) {
        if let Ok(val) = wda.window_size(Some(session_id)).await {
            let w = val.get("width").and_then(|v| v.as_f64()).unwrap_or(390.0);
            let h = val.get("height").and_then(|v| v.as_f64()).unwrap_or(844.0);
            if w > 0.0 && h > 0.0 {
                return (w, h);
            }
        }
        (390.0, 844.0)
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
                        let mut capabilities =
                            vec!["lock".to_string(), "screenshotr".to_string()];
                        if wda_ready {
                            capabilities.push("ui_text".to_string());
                            capabilities.push("ocr".to_string());
                            capabilities.push("swipe".to_string());
                            capabilities.push("tap".to_string());
                        } else {
                            capabilities.push("wda_or_rsd_required_for_ui_and_touch".to_string());
                        }
                        seen.insert(dev.udid.clone());
                        out.push(PhoneDeviceInfo {
                            platform: PhonePlatform::Ios,
                            id: dev.udid.clone(),
                            name: name.unwrap_or_else(|| dev.udid.clone()),
                            connected: true,
                            status: Some(
                                if wda_ready { "wda_ready" } else { "connected" }.to_string(),
                            ),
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
        Box::pin(async move {
            match Self::resolve_provider(device_id).await {
                Ok(provider) => {
                    // Prefer WDA PNG screenshot when active, then classic `screenshotr`.
                    let mut wda = WdaClient::new(&provider).with_timeout(WDA_TIMEOUT);
                    if let Ok(session_id) = wda.start_session(None).await {
                        if let Ok(bytes) = wda.screenshot(Some(&session_id)).await {
                            if !bytes.is_empty() {
                                return Ok(bytes);
                            }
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
        })
    }

    fn perform_gesture<'a>(
        &'a self,
        device_id: &'a str,
        gesture: PhoneGestureKind,
        coords: Option<(f32, f32)>,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let provider = Self::resolve_provider(device_id).await?;
            let mut wda = WdaClient::new(&provider).with_timeout(WDA_TIMEOUT);
            let session_id = wda
                .start_session(None)
                .await
                .map_err(|e| format!("ios_wda_or_rsd_required: touch gestures require active WDA or iOS 17+ RSD HID tunnel ({e})"))?;
            if let Some((sx, sy, ex, ey)) = directional_swipe_norm(gesture) {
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
            match gesture {
                PhoneGestureKind::TapMatched | PhoneGestureKind::TapXy => {
                    let (nx, ny) = coords.ok_or_else(|| {
                        "tap gesture requires normalized coordinates".to_string()
                    })?;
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
                PhoneGestureKind::KeyBack => {
                    let (w, h) = Self::window_size_points(&wda, &session_id).await;
                    wda.swipe(
                        (0.03 * w).round() as i64,
                        (0.5 * h).round() as i64,
                        (0.8 * w).round() as i64,
                        (0.5 * h).round() as i64,
                        0.22,
                        Some(&session_id),
                    )
                    .await
                    .map_err(|e| format!("ios_wda_back_swipe_failed: {e}"))
                }
                _ => unreachable!("directional gestures handled above"),
            }
        })
    }

    fn lock_device<'a>(&'a self, device_id: &'a str) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let provider = Self::resolve_provider(device_id).await?;
            let mut diag = DiagnosticsRelayClient::connect(&provider)
                .await
                .map_err(|e| format!("ios_diagnostics_relay_failed: {e}"))?;
            diag.sleep()
                .await
                .map_err(|e| format!("ios_lock_failed: {e}"))
        })
    }
}
