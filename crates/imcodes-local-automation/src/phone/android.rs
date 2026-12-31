//! Android phone backend driven via `adb`.

use crate::config::{PhoneGestureKind, PhonePlatform, ScanRegion};
use crate::ocr::{BoxFuture, TextHit};
use crate::phone::orientation::{
    directional_gesture_norm, orient_android_wm_size, parse_android_cur_size_from_dumpsys,
    parse_android_rotation_from_dumpsys, ScreenOrientation,
};
use crate::phone::xml_tree::parse_android_uiautomator_xml;
use crate::phone::{filter_hits_by_region, ForegroundAppInfo, PhoneBackend, PhoneDeviceInfo};
use std::collections::HashMap;
use std::sync::Mutex;
use tokio::process::Command;

const ADB_KEY_POWER: &str = "26";
const ADB_KEY_HOME: &str = "3";
const ADB_KEY_BACK: &str = "4";

pub struct AndroidBackend {
    adb_bin: String,
    last_orientations: Mutex<HashMap<String, ScreenOrientation>>,
}

impl Default for AndroidBackend {
    fn default() -> Self {
        Self::new("adb")
    }
}

impl AndroidBackend {
    pub fn new(adb_bin: impl Into<String>) -> Self {
        Self {
            adb_bin: adb_bin.into(),
            last_orientations: Mutex::new(HashMap::new()),
        }
    }

    fn record_orientation(&self, device_id: &str, orient: ScreenOrientation) {
        if let Ok(mut map) = self.last_orientations.lock() {
            map.insert(device_id.to_string(), orient);
        }
    }

    async fn run_adb(&self, args: &[&str]) -> Result<Vec<u8>, String> {
        let output = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            Command::new(&self.adb_bin)
                .args(args)
                .kill_on_drop(true)
                .output(),
        )
        .await
        .map_err(|_| "adb command timed out".to_string())?
        .map_err(|e| format!("adb_unavailable: {e}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("adb failed: {}", stderr.trim()));
        }
        Ok(output.stdout)
    }

    async fn query_screen_size(&self, device_id: &str) -> Result<(u32, u32), String> {
        // Prefer active rotated viewport (`cur=WxH`) from `dumpsys window displays`,
        // otherwise combine `wm size` with rotation from `dumpsys` so landscape
        // coordinates match the visual screen orientation.
        let dumpsys_displays = self
            .run_adb(&["-s", device_id, "shell", "dumpsys", "window", "displays"])
            .await
            .ok()
            .map(|b| String::from_utf8_lossy(&b).into_owned());
        if let Some(ref raw) = dumpsys_displays {
            if let Some(cur) = parse_android_cur_size_from_dumpsys(raw) {
                let orient = parse_android_rotation_from_dumpsys(raw).unwrap_or_else(|| {
                    crate::phone::orientation::orientation_from_dimensions(cur.0, cur.1)
                });
                self.record_orientation(device_id, orient);
                return Ok(cur);
            }
        }
        let out = self.run_adb(&["-s", device_id, "shell", "wm", "size"]).await?;
        let natural = parse_adb_wm_size(&String::from_utf8_lossy(&out))
            .ok_or_else(|| "failed to parse Android screen size".to_string())?;
        let rotation = dumpsys_displays
            .as_deref()
            .and_then(parse_android_rotation_from_dumpsys)
            .or(None);
        let orientation = match rotation {
            Some(o) => o,
            None => self
                .run_adb(&["-s", device_id, "shell", "dumpsys", "input"])
                .await
                .ok()
                .and_then(|b| parse_android_rotation_from_dumpsys(&String::from_utf8_lossy(&b)))
                .unwrap_or(ScreenOrientation::Portrait),
        };
        self.record_orientation(device_id, orientation);
        Ok(orient_android_wm_size(natural.0, natural.1, orientation))
    }
}

/// Parse `adb devices -l` output.
pub fn parse_adb_devices(raw: &str) -> Vec<PhoneDeviceInfo> {
    let mut devices = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("List of devices")
            || trimmed.starts_with('*')
        {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(serial) = parts.next() else {
            continue;
        };
        let Some(state) = parts.next() else {
            continue;
        };
        let mut model = None;
        for token in parts {
            if let Some(m) = token.strip_prefix("model:") {
                model = Some(m.replace('_', " "));
            }
        }
        devices.push(PhoneDeviceInfo {
            platform: PhonePlatform::Android,
            id: serial.to_string(),
            name: model.unwrap_or_else(|| serial.to_string()),
            connected: state == "device",
            status: Some(state.to_string()),
            os_version: None,
            capabilities: vec![
                "ui_text".into(),
                "ocr".into(),
                "swipe".into(),
                "tap".into(),
                "lock".into(),
            ],
        });
    }
    devices
}

/// Parse `adb shell wm size` output (`Physical size: 1080x2400` or `Override size: ...`).
pub fn parse_adb_wm_size(raw: &str) -> Option<(u32, u32)> {
    let mut physical = None;
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("Override size:") {
            if let Some(sz) = parse_wxh(rest) {
                return Some(sz);
            }
        } else if let Some(rest) = trimmed.strip_prefix("Physical size:") {
            physical = parse_wxh(rest);
        }
    }
    physical
}

fn parse_wxh(raw: &str) -> Option<(u32, u32)> {
    let (w, h) = raw.trim().split_once('x')?;
    Some((w.trim().parse().ok()?, h.trim().parse().ok()?))
}

/// Parse `adb shell dumpsys power` screen-on status.
pub fn parse_dumpsys_screen_on(raw: &str) -> bool {
    for line in raw.lines() {
        let t = line.trim();
        if let Some(val) = t.strip_prefix("mWakefulness=") {
            return val.eq_ignore_ascii_case("Awake");
        }
        if let Some(val) = t.strip_prefix("Display Power: state=") {
            return val.eq_ignore_ascii_case("ON");
        }
    }
    false
}

/// Parse active foreground Android package from `dumpsys activity activities`
/// or `dumpsys window displays` output (supports Android 10–16 formats).
pub fn parse_android_foreground_app(raw: &str) -> Option<ForegroundAppInfo> {
    fn extract_pkg(line: &str) -> Option<String> {
        let candidate = line.split_whitespace().find_map(|tok| {
            let clean = tok
                .trim_matches(|c: char| matches!(c, '{' | '}' | ',' | ';' | ')'))
                .trim();
            let (pkg, activity) = clean.split_once('/')?;
            if pkg.is_empty() || activity.is_empty() || !pkg.contains('.') {
                return None;
            }
            if pkg
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
            {
                Some(pkg.to_string())
            } else {
                None
            }
        });
        candidate
    }

    let prefixes = [
        "topResumedActivity=",
        "mResumedActivity:",
        "ResumedActivity:",
        "mCurrentFocus=",
        "mFocusedApp=",
    ];
    for prefix in prefixes {
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with(prefix) || trimmed.contains(prefix) {
                if let Some(pkg) = extract_pkg(trimmed) {
                    return Some(ForegroundAppInfo {
                        bundle_id: Some(pkg),
                        name: None,
                    });
                }
            }
        }
    }
    None
}

/// Convert normalized `(x, y)` coordinates in `0..=1` to integer pixel coordinates.
pub fn norm_to_pixels(x: f32, y: f32, width: u32, height: u32) -> (u32, u32) {
    let max_x = width.saturating_sub(1);
    let max_y = height.saturating_sub(1);
    let px = (x.clamp(0.0, 1.0) * max_x as f32).round() as u32;
    let py = (y.clamp(0.0, 1.0) * max_y as f32).round() as u32;
    (px, py)
}

impl PhoneBackend for AndroidBackend {
    fn platform(&self) -> PhonePlatform {
        PhonePlatform::Android
    }

    fn list_devices<'a>(&'a self) -> BoxFuture<'a, Result<Vec<PhoneDeviceInfo>, String>> {
        Box::pin(async move {
            match self.run_adb(&["devices", "-l"]).await {
                Ok(out) => Ok(parse_adb_devices(&String::from_utf8_lossy(&out))),
                Err(err) if err.starts_with("adb_unavailable") => Ok(Vec::new()),
                Err(err) => Err(err),
            }
        })
    }

    fn is_screen_on<'a>(&'a self, device_id: &'a str) -> BoxFuture<'a, Result<bool, String>> {
        Box::pin(async move {
            let out = self
                .run_adb(&["-s", device_id, "shell", "dumpsys", "power"])
                .await?;
            Ok(parse_dumpsys_screen_on(&String::from_utf8_lossy(&out)))
        })
    }

    fn read_ui_text<'a>(
        &'a self,
        device_id: &'a str,
        region: &'a ScanRegion,
    ) -> BoxFuture<'a, Result<Vec<TextHit>, String>> {
        Box::pin(async move {
            let out = self
                .run_adb(&[
                    "-s",
                    device_id,
                    "shell",
                    "uiautomator",
                    "dump",
                    "/dev/tty",
                ])
                .await?;
            let text = String::from_utf8_lossy(&out);
            let hits = parse_android_uiautomator_xml(&text);
            Ok(filter_hits_by_region(hits, region))
        })
    }

    fn capture_screenshot<'a>(
        &'a self,
        device_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<u8>, String>> {
        Box::pin(async move {
            self.run_adb(&["-s", device_id, "exec-out", "screencap", "-p"])
                .await
        })
    }

    fn perform_gesture<'a>(
        &'a self,
        device_id: &'a str,
        gesture: PhoneGestureKind,
        coords: Option<(f32, f32)>,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            if gesture == PhoneGestureKind::KeyBack {
                self.run_adb(&[
                    "-s",
                    device_id,
                    "shell",
                    "input",
                    "keyevent",
                    ADB_KEY_BACK,
                ])
                .await?;
                return Ok(());
            }
            if let Some((sx, sy, ex, ey)) = directional_gesture_norm(gesture) {
                let (w, h) = self.query_screen_size(device_id).await?;
                let (x1, y1) = norm_to_pixels(sx, sy, w, h);
                let (x2, y2) = norm_to_pixels(ex, ey, w, h);
                let x1s = x1.to_string();
                let y1s = y1.to_string();
                let x2s = x2.to_string();
                let y2s = y2.to_string();
                self.run_adb(&[
                    "-s", device_id, "shell", "input", "swipe", &x1s, &y1s, &x2s, &y2s, "260",
                ])
                .await?;
                return Ok(());
            }
            match gesture {
                PhoneGestureKind::TapMatched | PhoneGestureKind::TapXy => {
                    let (nx, ny) = coords.ok_or_else(|| {
                        "tap gesture requires normalized coordinates".to_string()
                    })?;
                    let (w, h) = self.query_screen_size(device_id).await?;
                    let (px, py) = norm_to_pixels(nx, ny, w, h);
                    let pxs = px.to_string();
                    let pys = py.to_string();
                    self.run_adb(&["-s", device_id, "shell", "input", "tap", &pxs, &pys])
                        .await?;
                    Ok(())
                }
                PhoneGestureKind::KeyHome => {
                    self.run_adb(&[
                        "-s",
                        device_id,
                        "shell",
                        "input",
                        "keyevent",
                        ADB_KEY_HOME,
                    ])
                    .await?;
                    Ok(())
                }
                _ => unreachable!("directional gestures handled above"),
            }
        })
    }

    fn lock_device<'a>(&'a self, device_id: &'a str) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            self.run_adb(&[
                "-s",
                device_id,
                "shell",
                "input",
                "keyevent",
                ADB_KEY_POWER,
            ])
            .await?;
            Ok(())
        })
    }

    fn last_orientation(&self, device_id: &str) -> Option<String> {
        self.last_orientations
            .lock()
            .ok()?
            .get(device_id)
            .map(|o| o.as_wire_str().to_string())
    }

    fn foreground_app<'a>(
        &'a self,
        device_id: &'a str,
    ) -> BoxFuture<'a, Result<Option<ForegroundAppInfo>, String>> {
        Box::pin(async move {
            if let Ok(out) = self
                .run_adb(&["-s", device_id, "shell", "dumpsys", "activity", "activities"])
                .await
            {
                if let Some(info) = parse_android_foreground_app(&String::from_utf8_lossy(&out)) {
                    return Ok(Some(info));
                }
            }
            if let Ok(out) = self
                .run_adb(&["-s", device_id, "shell", "dumpsys", "window", "displays"])
                .await
            {
                if let Some(info) = parse_android_foreground_app(&String::from_utf8_lossy(&out)) {
                    return Ok(Some(info));
                }
            }
            Ok(None)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_android_10_to_16_foreground_app_formats() {
        let a10 = "mResumedActivity: ActivityRecord{a1b2c3 u0 com.taobao.taobao/com.taobao.tao.TBMainActivity t42}";
        assert_eq!(
            parse_android_foreground_app(a10).and_then(|a| a.bundle_id),
            Some("com.taobao.taobao".into())
        );

        let a12 = "  topResumedActivity=ActivityRecord{9d8e7f u0 com.ss.android.ugc.aweme/.splash.SplashActivity t101}";
        assert_eq!(
            parse_android_foreground_app(a12).and_then(|a| a.bundle_id),
            Some("com.ss.android.ugc.aweme".into())
        );

        let a14_win = "  mCurrentFocus=Window{12345 u0 com.tencent.mm/com.tencent.mm.ui.LauncherUI}";
        assert_eq!(
            parse_android_foreground_app(a14_win).and_then(|a| a.bundle_id),
            Some("com.tencent.mm".into())
        );

        let a16_focused_fallback = "  mCurrentFocus=Window{aaa u0 NotificationShade}\n  mFocusedApp=ActivityRecord{bbb u0 codes.im.app/.MainActivity t9}";
        assert_eq!(
            parse_android_foreground_app(a16_focused_fallback).and_then(|a| a.bundle_id),
            Some("codes.im.app".into())
        );

        let none_case = "  mCurrentFocus=null\n  mFocusedApp=null";
        assert_eq!(parse_android_foreground_app(none_case), None);
    }
}
