//! Automatic screen orientation detection and coordinate mapping for iOS and Android.
//!
//! All rule gestures (`swipe_up`, `swipe_down`, `swipe_left`, `swipe_right`, `key_back`)
//! and normalized tap coordinates (`tap_matched`, `tap_xy`) are expressed in **visual**
//! screen space `[0.0, 1.0] x [0.0, 1.0]` with origin at the top-left of what the user sees.
//!
//! - On **Android**, `adb shell input swipe/tap` expects coordinates in the currently
//!   rotated visual frame, so we orient the viewport dimensions from `dumpsys` rotation
//!   (or `cur=WxH` when exposed).
//! - On **iOS CoreDevice HID**, the physical `mainTouchscreen` digitizer stays in fixed
//!   portrait hardware space regardless of interface rotation, so we transform visual
//!   coordinates through [`map_visual_norm_to_portrait_digitizer`].

use crate::config::PhoneGestureKind;

/// Logical screen orientation of the active display.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ScreenOrientation {
    /// Upright portrait (0°).
    #[default]
    Portrait,
    /// Rotated 90° clockwise relative to portrait (physical bottom/home edge on visual left).
    /// Matches Android `ROTATION_270` / iOS `UIDeviceOrientationLandscapeRight`.
    LandscapeRight,
    /// Rotated 90° counter-clockwise relative to portrait (physical bottom/home edge on visual right).
    /// Matches Android `ROTATION_90` / iOS `UIDeviceOrientationLandscapeLeft`.
    LandscapeLeft,
    /// Upside-down portrait (180°).
    PortraitUpsideDown,
}

impl ScreenOrientation {
    /// Returns true when the visual viewport is wider than tall.
    pub fn is_landscape(self) -> bool {
        matches!(self, Self::LandscapeLeft | Self::LandscapeRight)
    }

    /// Stable wire string exposed in status/debug payloads.
    pub fn as_wire_str(self) -> &'static str {
        match self {
            Self::Portrait => "portrait",
            Self::LandscapeLeft => "landscape_left",
            Self::LandscapeRight => "landscape_right",
            Self::PortraitUpsideDown => "portrait_upside_down",
        }
    }

    /// Parse an integer quarter-turn rotation (`0`, `1`, `2`, `3`) as reported by Android.
    pub fn from_quarter_turns(turns: u8) -> Self {
        match turns % 4 {
            0 => Self::Portrait,
            1 => Self::LandscapeLeft,
            2 => Self::PortraitUpsideDown,
            _ => Self::LandscapeRight,
        }
    }
}

/// Infer orientation from visual image or viewport dimensions.
///
/// When `width > height` and the exact left/right side isn't exposed by the backend,
/// defaults to [`ScreenOrientation::LandscapeLeft`] (the standard landscape reading
/// orientation on iOS and Android).
pub fn orientation_from_dimensions(width: u32, height: u32) -> ScreenOrientation {
    if width > height {
        ScreenOrientation::LandscapeLeft
    } else {
        ScreenOrientation::Portrait
    }
}

/// Map WDA `/session/:id/orientation` string values into [`ScreenOrientation`].
pub fn parse_wda_orientation(raw: &str) -> ScreenOrientation {
    let norm = raw.trim().to_ascii_uppercase();
    if norm.contains("UPSIDEDOWN") || norm.contains("UPSIDE_DOWN") {
        ScreenOrientation::PortraitUpsideDown
    } else if norm.contains("LANDSCAPERIGHT") || norm.contains("LANDSCAPE_RIGHT") {
        ScreenOrientation::LandscapeRight
    } else if norm.contains("LANDSCAPE") {
        ScreenOrientation::LandscapeLeft
    } else {
        ScreenOrientation::Portrait
    }
}

/// Parse Android display rotation (`0..=3`) from `dumpsys window displays`,
/// `dumpsys display`, or `dumpsys input` output.
pub fn parse_android_rotation_from_dumpsys(raw: &str) -> Option<ScreenOrientation> {
    for line in raw.lines() {
        let t = line.trim();
        for prefix in [
            "mCurrentRotation=",
            "mRotation=",
            "SurfaceOrientation:",
            "orientation=",
        ] {
            if let Some(rest) = t.strip_prefix(prefix) {
                if let Some(parsed) = parse_rotation_token(rest) {
                    return Some(parsed);
                }
            }
            if let Some(idx) = t.find(prefix) {
                let after = &t[idx + prefix.len()..];
                if let Some(parsed) = parse_rotation_token(after) {
                    return Some(parsed);
                }
            }
        }
    }
    None
}

fn parse_rotation_token(raw: &str) -> Option<ScreenOrientation> {
    let token = raw
        .trim_start()
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .next()?
        .to_ascii_uppercase();
    match token.as_str() {
        "0" | "ROTATION_0" => Some(ScreenOrientation::Portrait),
        "1" | "ROTATION_90" => Some(ScreenOrientation::LandscapeLeft),
        "2" | "ROTATION_180" => Some(ScreenOrientation::PortraitUpsideDown),
        "3" | "ROTATION_270" => Some(ScreenOrientation::LandscapeRight),
        _ => None,
    }
}

/// Parse active display viewport dimensions (`cur=WxH`) from `dumpsys window displays`.
pub fn parse_android_cur_size_from_dumpsys(raw: &str) -> Option<(u32, u32)> {
    for line in raw.lines() {
        let Some(idx) = line.find("cur=") else {
            continue;
        };
        let rest = &line[idx + 4..];
        let token = rest.split_whitespace().next()?;
        let (w_str, h_str) = token.split_once('x')?;
        let w: u32 = w_str.trim().parse().ok()?;
        let h: u32 = h_str.trim().parse().ok()?;
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    None
}

/// Orient a portrait/natural display size `(width, height)` for the given orientation.
///
/// For phones where `width <= height` is portrait:
/// - `Portrait` / `PortraitUpsideDown` => `(min, max)`
/// - `LandscapeLeft` / `LandscapeRight` => `(max, min)`
pub fn oriented_viewport_dimensions(
    width: u32,
    height: u32,
    orientation: ScreenOrientation,
) -> (u32, u32) {
    let short = width.min(height);
    let long = width.max(height);
    if orientation.is_landscape() {
        (long, short)
    } else {
        (short, long)
    }
}

/// Orient an Android `wm size` natural dimension pair using quarter-turn rotation.
///
/// Swaps `(w, h)` on odd quarter turns (`LandscapeLeft` / `LandscapeRight`), which handles
/// both natural-portrait phones and natural-landscape tablets.
pub fn orient_android_wm_size(
    natural_width: u32,
    natural_height: u32,
    orientation: ScreenOrientation,
) -> (u32, u32) {
    if orientation.is_landscape() {
        (natural_height, natural_width)
    } else {
        (natural_width, natural_height)
    }
}

/// Normalized visual `(start_x, start_y, end_x, end_y)` coordinates for directional
/// gestures and visual-left edge back swipe.
pub fn directional_gesture_norm(gesture: PhoneGestureKind) -> Option<(f32, f32, f32, f32)> {
    match gesture {
        PhoneGestureKind::SwipeUp => Some((0.5, 0.78, 0.5, 0.24)),
        PhoneGestureKind::SwipeDown => Some((0.5, 0.26, 0.5, 0.78)),
        PhoneGestureKind::SwipeLeft => Some((0.82, 0.5, 0.18, 0.5)),
        PhoneGestureKind::SwipeRight => Some((0.18, 0.5, 0.82, 0.5)),
        PhoneGestureKind::KeyBack => Some((0.03, 0.5, 0.80, 0.5)),
        PhoneGestureKind::TapMatched
        | PhoneGestureKind::TapXy
        | PhoneGestureKind::KeyHome => None,
    }
}

/// Map normalized visual coordinates `(vx, vy)` in `[0.0, 1.0]` to fixed physical
/// portrait digitizer coordinates `(px, py)` in `[0.0, 1.0]`.
///
/// Geometry verification:
/// - `Portrait`: identity `(vx, vy)`.
/// - `PortraitUpsideDown` (180°): `(1 - vx, 1 - vy)`.
/// - `LandscapeLeft` (phone rotated 90° CCW so visual top = physical right edge,
///   visual bottom = physical left edge, visual left = physical top edge,
///   visual right = physical bottom edge): `px = 1 - vy`, `py = vx`.
/// - `LandscapeRight` (phone rotated 90° CW so visual top = physical left edge,
///   visual bottom = physical right edge, visual left = physical bottom edge,
///   visual right = physical top edge): `px = vy`, `py = 1 - vx`.
pub fn map_visual_norm_to_portrait_digitizer(
    vx: f32,
    vy: f32,
    orientation: ScreenOrientation,
) -> (f32, f32) {
    let x = vx.clamp(0.0, 1.0);
    let y = vy.clamp(0.0, 1.0);
    let (px, py) = match orientation {
        ScreenOrientation::Portrait => (x, y),
        ScreenOrientation::PortraitUpsideDown => (1.0 - x, 1.0 - y),
        ScreenOrientation::LandscapeLeft => (1.0 - y, x),
        ScreenOrientation::LandscapeRight => (y, 1.0 - x),
    };
    (px.clamp(0.0, 1.0), py.clamp(0.0, 1.0))
}

/// Scale a normalized coordinate `[0.0, 1.0]` into the 16-bit CoreDevice touchscreen
/// digitizer range `0..=65535`.
pub fn norm_to_u16_digitizer(v: f32) -> u16 {
    (v.clamp(0.0, 1.0) * 65535.0).round() as u16
}

/// Scale a normalized coordinate `[0.0, 1.0]` into integer pixel/point space `[0, size - 1]`.
pub fn norm_to_bounded_pixel(v: f32, size: u32) -> u32 {
    let max_coord = size.saturating_sub(1);
    (v.clamp(0.0, 1.0) * max_coord as f32).round() as u32
}

/// Infer logical portrait point dimensions from iOS screenshot pixel dimensions.
pub fn infer_ios_logical_portrait_size(width: u32, height: u32) -> (u32, u32) {
    let short = width.min(height);
    let long = width.max(height);
    if short == 0 || long == 0 {
        return (390, 844);
    }
    let scale = match (short, long) {
        (1080, 2340) | (1125, 2436) | (1170, 2532) | (1179, 2556) | (1206, 2622)
        | (1242, 2208) | (1242, 2688) | (1284, 2778) | (1290, 2796) | (1320, 2868) => 3,
        (640, 1136) | (750, 1334) | (828, 1792) => 2,
        _ if long > 1500 && short % 3 == 0 && long % 3 == 0 => 3,
        _ if long > 1000 && short % 2 == 0 && long % 2 == 0 => 2,
        _ => 1,
    };
    (short / scale, long / scale)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL_ORIENTATIONS: [ScreenOrientation; 4] = [
        ScreenOrientation::Portrait,
        ScreenOrientation::LandscapeLeft,
        ScreenOrientation::LandscapeRight,
        ScreenOrientation::PortraitUpsideDown,
    ];

    const ALL_SWIPES: [PhoneGestureKind; 5] = [
        PhoneGestureKind::SwipeUp,
        PhoneGestureKind::SwipeDown,
        PhoneGestureKind::SwipeLeft,
        PhoneGestureKind::SwipeRight,
        PhoneGestureKind::KeyBack,
    ];

    #[test]
    fn maps_visual_swipe_up_correctly_for_all_four_orientations() {
        let (sx, sy, ex, ey) = directional_gesture_norm(PhoneGestureKind::SwipeUp).unwrap();
        assert!(sy > ey, "visual swipe_up must move upward (decreasing y)");

        // Portrait: pure decreasing y
        let (px1, py1) = map_visual_norm_to_portrait_digitizer(sx, sy, ScreenOrientation::Portrait);
        let (px2, py2) = map_visual_norm_to_portrait_digitizer(ex, ey, ScreenOrientation::Portrait);
        assert!((px1 - px2).abs() < 1e-6);
        assert!(py2 < py1);

        // PortraitUpsideDown: pure increasing y
        let (px1, py1) =
            map_visual_norm_to_portrait_digitizer(sx, sy, ScreenOrientation::PortraitUpsideDown);
        let (px2, py2) =
            map_visual_norm_to_portrait_digitizer(ex, ey, ScreenOrientation::PortraitUpsideDown);
        assert!((px1 - px2).abs() < 1e-6);
        assert!(py2 > py1);

        // LandscapeLeft (90° CCW): visual up moves toward physical right (increasing x), constant y
        let (px1, py1) =
            map_visual_norm_to_portrait_digitizer(sx, sy, ScreenOrientation::LandscapeLeft);
        let (px2, py2) =
            map_visual_norm_to_portrait_digitizer(ex, ey, ScreenOrientation::LandscapeLeft);
        assert!(px2 > px1);
        assert!((py1 - py2).abs() < 1e-6);

        // LandscapeRight (90° CW): visual up moves toward physical left (decreasing x), constant y
        let (px1, py1) =
            map_visual_norm_to_portrait_digitizer(sx, sy, ScreenOrientation::LandscapeRight);
        let (px2, py2) =
            map_visual_norm_to_portrait_digitizer(ex, ey, ScreenOrientation::LandscapeRight);
        assert!(px2 < px1);
        assert!((py1 - py2).abs() < 1e-6);
    }

    #[test]
    fn swipe_directions_are_inverses_and_bounds_safe_across_all_orientations() {
        for orientation in ALL_ORIENTATIONS {
            for gesture in ALL_SWIPES {
                let (sx, sy, ex, ey) = directional_gesture_norm(gesture).unwrap();
                let (px1, py1) = map_visual_norm_to_portrait_digitizer(sx, sy, orientation);
                let (px2, py2) = map_visual_norm_to_portrait_digitizer(ex, ey, orientation);
                for v in [px1, py1, px2, py2] {
                    assert!((0.0..=1.0).contains(&v), "out of bounds {v} for {orientation:?}/{gesture:?}");
                }
                let (vw, vh) = oriented_viewport_dimensions(1080, 2400, orientation);
                for (nx, ny) in [(sx, sy), (ex, ey)] {
                    let bx = norm_to_bounded_pixel(nx, vw);
                    let by = norm_to_bounded_pixel(ny, vh);
                    assert!(bx < vw && by < vh, "({bx},{by}) outside {vw}x{vh}");
                }
            }

            // Landscape swipe_up vs swipe_down must point in opposite physical directions
            let up = directional_gesture_norm(PhoneGestureKind::SwipeUp).unwrap();
            let down = directional_gesture_norm(PhoneGestureKind::SwipeDown).unwrap();
            let (ux1, uy1) = map_visual_norm_to_portrait_digitizer(up.0, up.1, orientation);
            let (ux2, uy2) = map_visual_norm_to_portrait_digitizer(up.2, up.3, orientation);
            let (dx1, dy1) = map_visual_norm_to_portrait_digitizer(down.0, down.1, orientation);
            let (dx2, dy2) = map_visual_norm_to_portrait_digitizer(down.2, down.3, orientation);
            let dot = (ux2 - ux1) * (dx2 - dx1) + (uy2 - uy1) * (dy2 - dy1);
            assert!(dot < -0.2, "up/down must oppose in {orientation:?}, dot={dot}");

            // swipe_left vs swipe_right must oppose and be perpendicular to swipe_up
            let left = directional_gesture_norm(PhoneGestureKind::SwipeLeft).unwrap();
            let right = directional_gesture_norm(PhoneGestureKind::SwipeRight).unwrap();
            let (lx1, ly1) = map_visual_norm_to_portrait_digitizer(left.0, left.1, orientation);
            let (lx2, ly2) = map_visual_norm_to_portrait_digitizer(left.2, left.3, orientation);
            let (rx1, ry1) = map_visual_norm_to_portrait_digitizer(right.0, right.1, orientation);
            let (rx2, ry2) = map_visual_norm_to_portrait_digitizer(right.2, right.3, orientation);
            let lr_dot = (lx2 - lx1) * (rx2 - rx1) + (ly2 - ly1) * (ry2 - ry1);
            let ul_dot = (ux2 - ux1) * (lx2 - lx1) + (uy2 - uy1) * (ly2 - ly1);
            assert!(lr_dot < -0.2, "left/right must oppose in {orientation:?}");
            assert!(ul_dot.abs() < 1e-5, "up/left must be orthogonal in {orientation:?}");
        }
    }

    #[test]
    fn taps_clamp_strictly_and_android_dumpsys_parsers_work() {
        for orientation in ALL_ORIENTATIONS {
            let (px, py) = map_visual_norm_to_portrait_digitizer(-0.5, 1.5, orientation);
            assert!((0.0..=1.0).contains(&px) && (0.0..=1.0).contains(&py));
        }

        // Visual bottom-right tap (0.9, 0.8) in LandscapeLeft maps to (0.2, 0.9) on portrait digitizer
        let (tx, ty) = map_visual_norm_to_portrait_digitizer(0.9, 0.8, ScreenOrientation::LandscapeLeft);
        assert!((tx - 0.2).abs() < 1e-6);
        assert!((ty - 0.9).abs() < 1e-6);

        // Android dumpsys parsing
        assert_eq!(
            parse_android_rotation_from_dumpsys("  mCurrentRotation=ROTATION_90\n"),
            Some(ScreenOrientation::LandscapeLeft)
        );
        assert_eq!(
            parse_android_rotation_from_dumpsys("DisplayViewport{orientation=3}\n"),
            Some(ScreenOrientation::LandscapeRight)
        );
        assert_eq!(
            parse_android_rotation_from_dumpsys("mRotation=2\n"),
            Some(ScreenOrientation::PortraitUpsideDown)
        );
        assert_eq!(
            parse_android_rotation_from_dumpsys("SurfaceOrientation: 0\n"),
            Some(ScreenOrientation::Portrait)
        );
        assert_eq!(
            parse_android_cur_size_from_dumpsys("init=1080x2400 420dpi cur=2400x1080 app=2400x1080"),
            Some((2400, 1080))
        );
        assert_eq!(
            orient_android_wm_size(1080, 2400, ScreenOrientation::LandscapeLeft),
            (2400, 1080)
        );
        assert_eq!(
            orient_android_wm_size(1080, 2400, ScreenOrientation::PortraitUpsideDown),
            (1080, 2400)
        );
        // Natural-landscape tablet rotates to portrait on 90° turn
        assert_eq!(
            orient_android_wm_size(2560, 1600, ScreenOrientation::LandscapeRight),
            (1600, 2560)
        );
    }

    #[test]
    fn parses_wda_orientations_and_infers_ios_logical_sizes() {
        assert_eq!(parse_wda_orientation("PORTRAIT"), ScreenOrientation::Portrait);
        assert_eq!(parse_wda_orientation("LANDSCAPE"), ScreenOrientation::LandscapeLeft);
        assert_eq!(
            parse_wda_orientation("UIA_DEVICE_ORIENTATION_LANDSCAPERIGHT"),
            ScreenOrientation::LandscapeRight
        );
        assert_eq!(
            parse_wda_orientation("UPSIDE_DOWN"),
            ScreenOrientation::PortraitUpsideDown
        );
        assert_eq!(orientation_from_dimensions(2532, 1170), ScreenOrientation::LandscapeLeft);
        assert_eq!(orientation_from_dimensions(1170, 2532), ScreenOrientation::Portrait);
        assert_eq!(infer_ios_logical_portrait_size(1170, 2532), (390, 844));
        assert_eq!(infer_ios_logical_portrait_size(2532, 1170), (390, 844));
        assert_eq!(infer_ios_logical_portrait_size(1290, 2796), (430, 932));
        assert_eq!(infer_ios_logical_portrait_size(750, 1334), (375, 667));
        assert_eq!(norm_to_u16_digitizer(0.0), 0);
        assert_eq!(norm_to_u16_digitizer(1.0), 65535);
    }
}
