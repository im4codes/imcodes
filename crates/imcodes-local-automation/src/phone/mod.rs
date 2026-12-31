//! Unified phone backend abstraction shared by Android (`adb`) and iOS (`idevice`).

pub mod android;
pub mod ios;
pub mod ios_coredevice;
pub mod ios_foreground;
pub mod ios_macos_native_tunnel;
pub mod ios_mdns;
pub mod ios_remote_pairing;
pub mod ios_wifi_discovery;
pub mod orientation;
pub mod xml_tree;

use crate::config::{PhoneGestureKind, PhoneKeywordRule, PhonePlatform, ScanRegion};
use crate::ocr::{BoxFuture, TextHit};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ForegroundAppInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PhoneDeviceInfo {
    pub platform: PhonePlatform,
    pub id: String,
    pub name: String,
    pub connected: bool,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub os_version: Option<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
}

/// Returns true when any enabled rule has no matching connected phone in `cached`.
pub fn has_unmatched_enabled_rule(
    rules: &[PhoneKeywordRule],
    cached: &[PhoneDeviceInfo],
) -> bool {
    rules.iter().filter(|r| r.enabled).any(|rule| {
        !cached.iter().any(|d| {
            d.connected
                && rule.device_platform.map(|p| p == d.platform).unwrap_or(true)
                && rule
                    .device_id
                    .as_deref()
                    .map(|id| id == d.id)
                    .unwrap_or(true)
        })
    })
}

/// Determine whether `serve` should refresh the cached phone list on its periodic tick.
pub fn should_refresh_phones(
    rules: &[PhoneKeywordRule],
    last_refresh: Instant,
    now: Instant,
    interval: Duration,
) -> bool {
    rules.iter().any(|r| r.enabled) && now.saturating_duration_since(last_refresh) >= interval
}

/// Filter normalized `TextHit` entries to those whose center falls inside `region`.
pub fn filter_hits_by_region(hits: Vec<TextHit>, region: &ScanRegion) -> Vec<TextHit> {
    if matches!(region, ScanRegion::Full) {
        return hits;
    }
    let [rx, ry, rw, rh] = region.to_normalized_rect();
    let max_x = rx + rw;
    let max_y = ry + rh;
    hits.into_iter()
        .filter(|h| {
            let (cx, cy) = h.center();
            cx >= rx && cx <= max_x && cy >= ry && cy <= max_y
        })
        .collect()
}

/// Compute normalized `(start_x, start_y, end_x, end_y)` coordinates for directional swipes.
pub fn directional_swipe_norm(gesture: PhoneGestureKind) -> Option<(f32, f32, f32, f32)> {
    match gesture {
        PhoneGestureKind::SwipeUp => Some((0.5, 0.78, 0.5, 0.24)),
        PhoneGestureKind::SwipeDown => Some((0.5, 0.26, 0.5, 0.78)),
        PhoneGestureKind::SwipeLeft => Some((0.82, 0.5, 0.18, 0.5)),
        PhoneGestureKind::SwipeRight => Some((0.18, 0.5, 0.82, 0.5)),
        PhoneGestureKind::TapMatched
        | PhoneGestureKind::TapXy
        | PhoneGestureKind::KeyHome
        | PhoneGestureKind::KeyBack => None,
    }
}

/// Read PNG image dimensions `(width, height)` directly from the PNG IHDR header.
pub fn parse_png_dimensions(png: &[u8]) -> Option<(u32, u32)> {
    const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
    if png.len() < 24 || &png[..8] != PNG_SIG || &png[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes([png[16], png[17], png[18], png[19]]);
    let height = u32::from_be_bytes([png[20], png[21], png[22], png[23]]);
    if width == 0 || height == 0 {
        return None;
    }
    Some((width, height))
}

pub trait PhoneBackend: Send + Sync {
    fn platform(&self) -> PhonePlatform;

    fn list_devices<'a>(&'a self) -> BoxFuture<'a, Result<Vec<PhoneDeviceInfo>, String>>;

    fn is_screen_on<'a>(&'a self, device_id: &'a str) -> BoxFuture<'a, Result<bool, String>>;

    fn read_ui_text<'a>(
        &'a self,
        device_id: &'a str,
        region: &'a ScanRegion,
    ) -> BoxFuture<'a, Result<Vec<TextHit>, String>>;

    fn capture_screenshot<'a>(
        &'a self,
        device_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<u8>, String>>;

    fn perform_gesture<'a>(
        &'a self,
        device_id: &'a str,
        gesture: PhoneGestureKind,
        coords: Option<(f32, f32)>,
    ) -> BoxFuture<'a, Result<(), String>>;

    fn lock_device<'a>(&'a self, device_id: &'a str) -> BoxFuture<'a, Result<(), String>>;

    /// Most recently observed screen orientation wire string (`portrait`, `landscape_left`,
    /// `landscape_right`, `portrait_upside_down`), if known without extra I/O.
    fn last_orientation(&self, _device_id: &str) -> Option<String> {
        None
    }

    /// Identify the active foreground app (package/bundle ID and/or display name).
    /// Returns `Ok(None)` when unsupported or when no foreground app can be determined.
    fn foreground_app<'a>(
        &'a self,
        _device_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<ForegroundAppInfo>, String>> {
        Box::pin(async { Ok(None) })
    }
}
