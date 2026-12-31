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

/// Read JPEG image dimensions `(width, height)` by walking marker segments up to a SOF frame header.
///
/// Guards strictly against truncated buffers, integer overflow, and malformed zero/short segment
/// lengths so hostile or corrupted bytes can never panic or loop infinitely.
pub fn parse_jpeg_dimensions(jpeg: &[u8]) -> Option<(u32, u32)> {
    if jpeg.len() < 4 || jpeg[0] != 0xFF || jpeg[1] != 0xD8 {
        return None;
    }
    let mut pos = 2usize;
    while pos < jpeg.len() {
        if jpeg[pos] != 0xFF {
            return None;
        }
        while pos < jpeg.len() && jpeg[pos] == 0xFF {
            pos += 1;
        }
        if pos >= jpeg.len() {
            return None;
        }
        let marker = jpeg[pos];
        pos += 1;

        // End of image (EOI) or Start of scan (SOS): frame header must appear earlier.
        if marker == 0xD9 || marker == 0xDA {
            return None;
        }
        // Standalone markers without a length field (stuffed 0x00, TEM 0x01, RST0..7, SOI).
        if marker == 0x00 || marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
            continue;
        }
        if pos.checked_add(2)? > jpeg.len() {
            return None;
        }
        let seg_len = u16::from_be_bytes([jpeg[pos], jpeg[pos + 1]]) as usize;
        if seg_len < 2 {
            return None;
        }
        let seg_end = pos.checked_add(seg_len)?;
        if seg_end > jpeg.len() {
            return None;
        }

        let is_sof = matches!(
            marker,
            0xC0 | 0xC1
                | 0xC2
                | 0xC3
                | 0xC5
                | 0xC6
                | 0xC7
                | 0xC9
                | 0xCA
                | 0xCB
                | 0xCD
                | 0xCE
                | 0xCF
        );
        if is_sof {
            // Length (2) + precision (1) + height (2) + width (2).
            if seg_len < 7 {
                return None;
            }
            let height = u16::from_be_bytes([jpeg[pos + 3], jpeg[pos + 4]]) as u32;
            let width = u16::from_be_bytes([jpeg[pos + 5], jpeg[pos + 6]]) as u32;
            if width == 0 || height == 0 {
                return None;
            }
            return Some((width, height));
        }

        pos = seg_end;
    }
    None
}

/// Read image dimensions `(width, height)` for either PNG or JPEG payloads.
pub fn parse_image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    parse_png_dimensions(bytes).or_else(|| parse_jpeg_dimensions(bytes))
}

#[cfg(test)]
mod image_dimension_tests {
    use super::*;

    fn make_png(w: u32, h: u32) -> Vec<u8> {
        let mut out = Vec::with_capacity(24);
        out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        out.extend_from_slice(&13u32.to_be_bytes());
        out.extend_from_slice(b"IHDR");
        out.extend_from_slice(&w.to_be_bytes());
        out.extend_from_slice(&h.to_be_bytes());
        out
    }

    fn make_jpeg(sof_marker: u8, w: u16, h: u16, extra_segments: &[(u8, &[u8])]) -> Vec<u8> {
        let mut out = vec![0xFF, 0xD8];
        for (marker, payload) in extra_segments {
            out.push(0xFF);
            out.push(*marker);
            let len = (payload.len() + 2) as u16;
            out.extend_from_slice(&len.to_be_bytes());
            out.extend_from_slice(payload);
        }
        out.push(0xFF);
        out.push(sof_marker);
        // SOF payload length: 2 (len) + 1 (precision) + 2 (H) + 2 (W) + 1 (components) = 8.
        out.extend_from_slice(&8u16.to_be_bytes());
        out.push(8);
        out.extend_from_slice(&h.to_be_bytes());
        out.extend_from_slice(&w.to_be_bytes());
        out.push(3);
        out.extend_from_slice(&[0xFF, 0xD9]);
        out
    }

    #[test]
    fn parses_png_and_jpeg_sof_dimensions() {
        assert_eq!(parse_image_dimensions(&make_png(1206, 2622)), Some((1206, 2622)));

        let exif = b"Exif\0\0dummy-exif-payload";
        let dqt = [0u8; 64];
        let dht = [1u8; 24];
        let com = b"comment";
        let jpg_sof0 = make_jpeg(
            0xC0,
            1179,
            2556,
            &[(0xE1, exif), (0xDB, &dqt), (0xC4, &dht), (0xFE, com)],
        );
        assert_eq!(parse_image_dimensions(&jpg_sof0), Some((1179, 2556)));

        // Progressive SOF2 with repeated 0xFF fill bytes before marker.
        let mut jpg_sof2 = make_jpeg(0xC2, 2556, 1179, &[(0xE0, b"JFIF\0\x01\x01\0\0\x01\0\x01\0\0")]);
        jpg_sof2.insert(2, 0xFF);
        jpg_sof2.insert(2, 0xFF);
        assert_eq!(parse_image_dimensions(&jpg_sof2), Some((2556, 1179)));
    }

    #[test]
    fn rejects_malformed_zero_length_truncated_and_sos_first_jpegs() {
        // Empty / non-image
        assert_eq!(parse_image_dimensions(&[]), None);
        assert_eq!(parse_image_dimensions(b"not-an-image"), None);
        // Zero-length segment (must not loop infinitely)
        assert_eq!(parse_image_dimensions(&[0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x00]), None);
        // Short length (< 2)
        assert_eq!(parse_image_dimensions(&[0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x01]), None);
        // Segment length exceeding buffer
        assert_eq!(parse_image_dimensions(&[0xFF, 0xD8, 0xFF, 0xE1, 0xFF, 0xFF, 0x01]), None);
        // Truncated SOF header (< 7 bytes)
        assert_eq!(parse_image_dimensions(&[0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x05, 8, 0, 1]), None);
        // Zero width or height
        assert_eq!(parse_image_dimensions(&make_jpeg(0xC0, 0, 100, &[])), None);
        assert_eq!(parse_image_dimensions(&make_jpeg(0xC0, 100, 0, &[])), None);
        assert_eq!(parse_image_dimensions(&make_png(0, 100)), None);
        // SOS encountered before any SOF
        assert_eq!(parse_image_dimensions(&[0xFF, 0xD8, 0xFF, 0xDA, 0x00, 0x04, 0, 0]), None);
        // Non-marker byte after SOI
        assert_eq!(parse_image_dimensions(&[0xFF, 0xD8, 0x00, 0x10]), None);
        // Huge repeated 0xFF stream terminates cleanly
        let mut ff_flood = vec![0xFF, 0xD8];
        ff_flood.resize(4096, 0xFF);
        assert_eq!(parse_image_dimensions(&ff_flood), None);
    }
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
