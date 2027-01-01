//! Unified AIKVM text input pipeline:
//! 1. USB serial bridge `set_clipboard` + physical HID `ControlLeft+KeyV` (Windows fast path)
//! 2. USB serial bridge `type_text` (`SendInput(KEYEVENTF_UNICODE)` fallback)
//! 3. Pure zero-software physical USB HID encoding:
//!    - Windows (default): GBK `Alt + Numpad decimal`, with BMP `Alt + NumpadAdd + Hex` fallback
//!    - Linux: `ControlLeft + ShiftLeft + KeyU` + hex codepoint + `Enter`
//!    - macOS: `AltLeft` + 4-digit UTF-16BE hex (per code unit)

use super::driver::KvmInputAction;
use super::usb_ui_bridge::{
    is_pre_dispatch_fallback_error, normalize_target_os, UiBridgeCancelContext, UsbUiBridgeClient,
    KVM_ERROR_UI_BRIDGE_CANCELLED,
};
use super::{
    KvmError, KVM_ERROR_INVALID_REQUEST, KVM_ERROR_KVM_UNAVAILABLE,
    KVM_LIMIT_HID_MAX_TYPE_TEXT_BYTES, KVM_TARGET_OS_LINUX, KVM_TARGET_OS_MACOS,
    KVM_TARGET_OS_WINDOWS,
};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

const CLIPBOARD_SETTLE_DELAY: Duration = Duration::from_millis(20);
const BRIDGE_CAP_PROBE_TIMEOUT: Duration = Duration::from_millis(800);
const BRIDGE_OP_TIMEOUT: Duration = Duration::from_millis(4_500);
const CTRL_V_COMBO: [&str; 2] = ["ControlLeft", "KeyV"];

/// Contiguous segment produced by `split_text_segments`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TextSegment<'a> {
    AsciiRun(&'a str),
    NonAscii(char),
}

/// Deterministic physical HID event emitted for non-ASCII characters.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HidTextStep {
    Key {
        key: &'static str,
        action: KvmInputAction,
    },
    KeyCombo(&'static [&'static str]),
}

/// Splits UTF-8 text into contiguous ASCII runs and individual non-ASCII characters,
/// preserving exact character order (including CRLF, tabs, spaces, and emoji).
pub fn split_text_segments(text: &str) -> Vec<TextSegment<'_>> {
    let mut out = Vec::new();
    let mut ascii_start: Option<usize> = None;
    for (idx, ch) in text.char_indices() {
        if ch.is_ascii() {
            if ascii_start.is_none() {
                ascii_start = Some(idx);
            }
        } else {
            if let Some(start) = ascii_start.take() {
                out.push(TextSegment::AsciiRun(&text[start..idx]));
            }
            out.push(TextSegment::NonAscii(ch));
        }
    }
    if let Some(start) = ascii_start {
        out.push(TextSegment::AsciiRun(&text[start..]));
    }
    out
}

fn numpad_digit_key(digit: u8) -> &'static str {
    match digit {
        b'0' => "Numpad0",
        b'1' => "Numpad1",
        b'2' => "Numpad2",
        b'3' => "Numpad3",
        b'4' => "Numpad4",
        b'5' => "Numpad5",
        b'6' => "Numpad6",
        b'7' => "Numpad7",
        b'8' => "Numpad8",
        b'9' => "Numpad9",
        _ => "Numpad0",
    }
}

fn hex_numpad_key(ch: char) -> &'static str {
    match ch.to_ascii_lowercase() {
        '0' => "Numpad0",
        '1' => "Numpad1",
        '2' => "Numpad2",
        '3' => "Numpad3",
        '4' => "Numpad4",
        '5' => "Numpad5",
        '6' => "Numpad6",
        '7' => "Numpad7",
        '8' => "Numpad8",
        '9' => "Numpad9",
        'a' => "KeyA",
        'b' => "KeyB",
        'c' => "KeyC",
        'd' => "KeyD",
        'e' => "KeyE",
        'f' => "KeyF",
        _ => "Numpad0",
    }
}

fn hex_digit_key(ch: char) -> &'static str {
    match ch.to_ascii_lowercase() {
        '0' => "Digit0",
        '1' => "Digit1",
        '2' => "Digit2",
        '3' => "Digit3",
        '4' => "Digit4",
        '5' => "Digit5",
        '6' => "Digit6",
        '7' => "Digit7",
        '8' => "Digit8",
        '9' => "Digit9",
        'a' => "KeyA",
        'b' => "KeyB",
        'c' => "KeyC",
        'd' => "KeyD",
        'e' => "KeyE",
        'f' => "KeyF",
        _ => "Digit0",
    }
}

/// Encodes one non-ASCII Unicode character into physical USB HID steps for the target OS.
/// Unknown or unset `target_os` defaults to Windows (`Alt + Numpad decimal` for GBK chars).
pub fn encode_non_ascii_hid_steps(ch: char, target_os: &str) -> Vec<HidTextStep> {
    let os = normalize_target_os(target_os).unwrap_or(KVM_TARGET_OS_WINDOWS);
    match os {
        KVM_TARGET_OS_LINUX => {
            let mut steps = Vec::new();
            steps.push(HidTextStep::KeyCombo(&["ControlLeft", "ShiftLeft", "KeyU"]));
            let hex = format!("{:x}", ch as u32);
            for d in hex.chars() {
                steps.push(HidTextStep::Key {
                    key: hex_digit_key(d),
                    action: KvmInputAction::Click,
                });
            }
            steps.push(HidTextStep::Key {
                key: "Enter",
                action: KvmInputAction::Click,
            });
            steps
        }
        KVM_TARGET_OS_MACOS => {
            // Keep Option (AltLeft) held across BOTH UTF-16 surrogate units for non-BMP chars
            // so macOS Unicode Hex Input commits a single character instead of two halves.
            let mut steps = Vec::new();
            let mut utf16 = [0u16; 2];
            steps.push(HidTextStep::Key {
                key: "AltLeft",
                action: KvmInputAction::Pressed,
            });
            for unit in ch.encode_utf16(&mut utf16) {
                let hex = format!("{unit:04x}");
                for d in hex.chars() {
                    steps.push(HidTextStep::Key {
                        key: hex_digit_key(d),
                        action: KvmInputAction::Click,
                    });
                }
            }
            steps.push(HidTextStep::Key {
                key: "AltLeft",
                action: KvmInputAction::Released,
            });
            steps
        }
        _ => {
            let mut utf8 = [0u8; 4];
            let s = ch.encode_utf8(&mut utf8);
            let (encoded, _enc, had_errors) = encoding_rs::GBK.encode(s);
            if !had_errors && encoded.len() == 2 && encoded[0] >= 0x81 {
                let code = u16::from_be_bytes([encoded[0], encoded[1]]);
                let dec = code.to_string();
                let mut steps = Vec::with_capacity(dec.len() + 2);
                steps.push(HidTextStep::Key {
                    key: "AltLeft",
                    action: KvmInputAction::Pressed,
                });
                for b in dec.bytes() {
                    steps.push(HidTextStep::Key {
                        key: numpad_digit_key(b),
                        action: KvmInputAction::Click,
                    });
                }
                steps.push(HidTextStep::Key {
                    key: "AltLeft",
                    action: KvmInputAction::Released,
                });
                return steps;
            }
            if (ch as u32) <= 0xFFFF {
                let hex = format!("{:x}", ch as u32);
                let mut steps = Vec::with_capacity(hex.len() + 3);
                steps.push(HidTextStep::Key {
                    key: "AltLeft",
                    action: KvmInputAction::Pressed,
                });
                steps.push(HidTextStep::Key {
                    key: "NumpadAdd",
                    action: KvmInputAction::Click,
                });
                for d in hex.chars() {
                    steps.push(HidTextStep::Key {
                        key: hex_numpad_key(d),
                        action: KvmInputAction::Click,
                    });
                }
                steps.push(HidTextStep::Key {
                    key: "AltLeft",
                    action: KvmInputAction::Released,
                });
                return steps;
            }
            eprintln!(
                "[imcodes-edge] skipping non-BMP Unicode char U+{:X} on pure Windows HID (no USB serial bridge)",
                ch as u32
            );
            Vec::new()
        }
    }
}

/// Resolves the active target OS from explicit payload hint, bridge cache, or Windows default.
pub fn resolve_effective_target_os(
    target_os_hint: Option<&str>,
    ui_bridge: Option<&UsbUiBridgeClient>,
) -> &'static str {
    target_os_hint
        .and_then(normalize_target_os)
        .or_else(|| ui_bridge.and_then(UsbUiBridgeClient::cached_target_os))
        .unwrap_or(KVM_TARGET_OS_WINDOWS)
}

/// Executes a sequence of `HidTextStep` values while guaranteeing that any held modifier
/// key (`AltLeft`) is ALWAYS released on error or mid-sequence cancellation.
pub async fn run_hid_text_steps<FKey, FutKey, FCombo, FutCombo, FIsCancelled>(
    steps: &[HidTextStep],
    mut is_cancelled: FIsCancelled,
    mut send_key: FKey,
    mut send_combo: FCombo,
) -> Result<(), KvmError>
where
    FIsCancelled: FnMut() -> bool,
    FKey: FnMut(&'static str, KvmInputAction, bool) -> FutKey,
    FutKey: std::future::Future<Output = Result<(), KvmError>>,
    FCombo: FnMut(&'static [&'static str]) -> FutCombo,
    FutCombo: std::future::Future<Output = Result<(), KvmError>>,
{
    let mut held_modifier: Option<&'static str> = None;
    let mut first_err: Option<KvmError> = None;

    for step in steps {
        if is_cancelled() {
            first_err = Some(KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "HID operation cancelled"));
            break;
        }
        let res = match step {
            HidTextStep::Key { key, action } => {
                // Always run release ignoring cancellation so modifiers never stick.
                let ignore_cancel = *action == KvmInputAction::Released;
                let r = send_key(key, *action, ignore_cancel).await;
                if r.is_ok() {
                    if *action == KvmInputAction::Pressed {
                        held_modifier = Some(key);
                    } else if *action == KvmInputAction::Released && held_modifier == Some(*key) {
                        held_modifier = None;
                    }
                }
                r
            }
            HidTextStep::KeyCombo(keys) => send_combo(keys).await,
        };
        if let Err(err) = res {
            first_err = Some(err);
            break;
        }
    }

    if let Some(mod_key) = held_modifier {
        if let Err(rel_err) = send_key(mod_key, KvmInputAction::Released, true).await {
            if first_err.is_none() {
                first_err = Some(rel_err);
            }
        }
    }

    match first_err {
        Some(err) => Err(err),
        None => Ok(()),
    }
}

/// Unified bridge-first text delivery executed inside the serialized HID worker so
/// mouse clicks, text delivery, and trailing Enter/key events stay strictly FIFO-ordered.
#[allow(clippy::too_many_arguments)]
pub async fn deliver_text_input_with_bridge<FCombo, FutCombo, FPureHid, FutPureHid, FIsCancelled>(
    ui_bridge: Option<&Arc<UsbUiBridgeClient>>,
    ui_serial_dev: Option<PathBuf>,
    text: &str,
    target_os_hint: Option<&str>,
    use_ui_bridge: bool,
    allow_clipboard: bool,
    bridge_ctx: UiBridgeCancelContext,
    mut is_cancelled: FIsCancelled,
    mut send_ctrl_v_combo: FCombo,
    mut send_pure_hid: FPureHid,
) -> Result<(), KvmError>
where
    FIsCancelled: FnMut() -> bool,
    FCombo: FnMut(&'static [&'static str]) -> FutCombo,
    FutCombo: std::future::Future<Output = Result<(), KvmError>>,
    FPureHid: FnMut(&'static str) -> FutPureHid,
    FutPureHid: std::future::Future<Output = Result<(), KvmError>>,
{
    if text.is_empty() || text.len() > KVM_LIMIT_HID_MAX_TYPE_TEXT_BYTES {
        return Err(KvmError::new(KVM_ERROR_INVALID_REQUEST, "Invalid text"));
    }
    if is_cancelled() {
        return Err(KvmError::new(
            KVM_ERROR_UI_BRIDGE_CANCELLED,
            "Text input cancelled before dispatch",
        ));
    }

    if use_ui_bridge {
        if let Some(bridge) = ui_bridge {
            if let Some(dev) = ui_serial_dev {
                bridge.set_discovered_dev(Some(dev));
            }
            let explicit_os = target_os_hint.and_then(normalize_target_os);
            let hint_allows_win_clipboard =
                explicit_os.is_none() || explicit_os == Some(KVM_TARGET_OS_WINDOWS);

            // Priority 1: OneClip-style USB serial clipboard write + physical HID Ctrl+V (Windows).
            // Skip clipboard for multi-chunk pastes (`allow_clipboard = false`) so a subsequent chunk
            // cannot overwrite the system clipboard before the target app consumes WM_PASTE.
            if allow_clipboard
                && hint_allows_win_clipboard
                && bridge
                    .ensure_clipboard_capability(BRIDGE_CAP_PROBE_TIMEOUT)
                    .await
                    .unwrap_or(false)
            {
                let effective_os = resolve_effective_target_os(target_os_hint, Some(bridge));
                if effective_os == KVM_TARGET_OS_WINDOWS {
                    if is_cancelled() {
                        return Err(KvmError::new(
                            KVM_ERROR_UI_BRIDGE_CANCELLED,
                            "Text input cancelled before set_clipboard",
                        ));
                    }
                    let mut clip_ctx = bridge_ctx.clone();
                    clip_ctx.deadline = Instant::now() + BRIDGE_OP_TIMEOUT;
                    match bridge.set_clipboard_cancellable(text, clip_ctx).await {
                        Ok(_) => {
                            if is_cancelled() {
                                return Err(KvmError::new(
                                    KVM_ERROR_UI_BRIDGE_CANCELLED,
                                    "Text input cancelled after set_clipboard",
                                ));
                            }
                            tokio::time::sleep(CLIPBOARD_SETTLE_DELAY).await;
                            if is_cancelled() {
                                return Err(KvmError::new(
                                    KVM_ERROR_UI_BRIDGE_CANCELLED,
                                    "Text input cancelled before Ctrl+V",
                                ));
                            }
                            // Never replay via type_text or HID after clipboard write succeeded.
                            return send_ctrl_v_combo(&CTRL_V_COMBO).await;
                        }
                        Err(err) if is_pre_dispatch_fallback_error(err.code) => {
                            if is_cancelled() {
                                return Err(KvmError::new(
                                    KVM_ERROR_UI_BRIDGE_CANCELLED,
                                    "Text input cancelled before type_text fallback",
                                ));
                            }
                        }
                        Err(err) => return Err(err),
                    }
                }
            }

            // Priority 2: USB serial `type_text` (`SendInput(KEYEVENTF_UNICODE)`).
            if bridge
                .ensure_type_text_capability(BRIDGE_CAP_PROBE_TIMEOUT)
                .await
                .unwrap_or(false)
            {
                if is_cancelled() {
                    return Err(KvmError::new(
                        KVM_ERROR_UI_BRIDGE_CANCELLED,
                        "Text input cancelled before bridge type_text",
                    ));
                }
                let mut type_ctx = bridge_ctx.clone();
                type_ctx.deadline = Instant::now() + BRIDGE_OP_TIMEOUT;
                match bridge.type_text_cancellable(text, type_ctx).await {
                    Ok(_) => {
                        if is_cancelled() {
                            return Err(KvmError::new(
                                KVM_ERROR_UI_BRIDGE_CANCELLED,
                                "Text input cancelled during bridge type_text",
                            ));
                        }
                        return Ok(());
                    }
                    Err(err) if is_pre_dispatch_fallback_error(err.code) => {
                        if is_cancelled() {
                            return Err(KvmError::new(
                                KVM_ERROR_UI_BRIDGE_CANCELLED,
                                "Text input cancelled before HID fallback",
                            ));
                        }
                    }
                    Err(err) => return Err(err),
                }
            }
        }
    }

    // Priority 3: Pure zero-software physical USB HID encoding (ASCII + non-ASCII).
    if is_cancelled() {
        return Err(KvmError::new(
            KVM_ERROR_UI_BRIDGE_CANCELLED,
            "Text input cancelled before pure HID",
        ));
    }
    let effective_os = resolve_effective_target_os(target_os_hint, ui_bridge.map(|b| b.as_ref()));
    send_pure_hid(effective_os).await
}

#[cfg(test)]
#[path = "text_input_tests.rs"]
mod tests;
