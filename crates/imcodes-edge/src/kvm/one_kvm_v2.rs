use super::driver::{validate_kvm_endpoint_url, KvmConfig, KvmHidCommand, KvmInputAction, KvmMsdRequest, KvmProbeResult};
use super::hid::{char_to_hid_key, normalize_key_name};
use super::kvmd_driver::encode_query_component;
use super::msd::validate_msd_image_name;
use super::{
    KvmError, KVM_ATX_ACTION_POWER, KVM_ATX_ACTION_POWER_LONG, KVM_ATX_ACTION_RESET,
    KVM_ATX_ACTION_STATUS, KVM_BACKEND_ONEKVM, KVM_ERROR_ATX_UNAVAILABLE, KVM_ERROR_AUTH_FAILED,
    KVM_ERROR_HTTP_ERROR, KVM_ERROR_INVALID_REQUEST, KVM_ERROR_INVALID_URL,
    KVM_ERROR_KVM_UNAVAILABLE, KVM_ERROR_MSD_BUSY, KVM_ERROR_MSD_NOT_FOUND, KVM_ERROR_TIMEOUT,
    KVM_LIMIT_HID_ABS_MAX, KVM_LIMIT_HID_ABS_MIN, KVM_MOUSE_BUTTON_LEFT, KVM_MOUSE_BUTTON_MIDDLE, KVM_MOUSE_BUTTON_RIGHT,
    KVM_MSD_ACTION_BIND, KVM_MSD_ACTION_LIST, KVM_MSD_ACTION_MOUNT, KVM_MSD_ACTION_REMOVE,
    KVM_MSD_ACTION_STATUS, KVM_MSD_ACTION_UNMOUNT, KVM_MSD_ACTION_UPLOAD_URL, KVM_MSD_MODE_CDROM,
    KVM_MSD_MODE_FLASH,
};
use futures_util::{SinkExt, StreamExt};
use reqwest::StatusCode;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, Error as RustlsError, SignatureScheme};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, Mutex};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::COOKIE;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{connect_async_tls_with_config, Connector};
use url::Url;

pub const ONEKVM_HID_MSG_KEYBOARD: u8 = 1;
pub const ONEKVM_HID_MSG_MOUSE: u8 = 2;
pub const ONEKVM_HID_MSG_CONSUMER: u8 = 3;

pub const ONEKVM_KEY_DOWN: u8 = 0;
pub const ONEKVM_KEY_UP: u8 = 1;

pub const ONEKVM_MOUSE_MOVE: u8 = 0;
pub const ONEKVM_MOUSE_MOVE_ABS: u8 = 1;
pub const ONEKVM_MOUSE_DOWN: u8 = 2;
pub const ONEKVM_MOUSE_UP: u8 = 3;
pub const ONEKVM_MOUSE_SCROLL: u8 = 4;

pub const ONEKVM_HID_STATUS_OK: u8 = 0;
pub const ONEKVM_HID_STATUS_UNAVAILABLE: u8 = 1;
pub const ONEKVM_HID_STATUS_INVALID: u8 = 2;

const WS_CONNECT_TIMEOUT: Duration = Duration::from_millis(3_000);
const WS_GREETING_WAIT: Duration = Duration::from_millis(1_500);
const WS_COMMAND_BARRIER_TIMEOUT: Duration = Duration::from_millis(1_500);
const HID_HEALTH_CACHE_TTL: Duration = Duration::from_millis(1_500);

/// Recognizes modern One-KVM (`0.2.x`+) flat `/api/info` JSON (`{version, platform, capabilities}`)
/// while never matching classic `kvmd` `{ok: true|false, result: ...}` envelopes or generic HTML/JSON.
pub fn is_onekvm_v2_info_payload(val: &Value) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    if obj.contains_key("ok") || obj.contains_key("result") {
        return false;
    }
    let has_version = obj
        .get("version")
        .and_then(|v| v.as_str())
        .is_some_and(|s| !s.trim().is_empty());
    let has_metadata = obj.get("capabilities").is_some_and(|v| v.is_object())
        || obj.get("platform").is_some_and(|v| v.is_object());
    has_version && has_metadata
}

/// Maps AIKVM `-32768..=32767` signed coordinates onto One-KVM's unsigned `0..=32767` abs range.
pub fn scale_kvmd_abs_to_onekvm(coord: i32) -> i16 {
    let clamped = coord.clamp(KVM_LIMIT_HID_ABS_MIN, KVM_LIMIT_HID_ABS_MAX);
    let normalized = (clamped - KVM_LIMIT_HID_ABS_MIN) as f64
        / (KVM_LIMIT_HID_ABS_MAX - KVM_LIMIT_HID_ABS_MIN) as f64;
    ((normalized * 32_767.0).round() as i32).clamp(0, 32_767) as i16
}

pub fn encode_keyboard_frame(pressed: bool, keycode: u8, modifier_mask: u8) -> [u8; 4] {
    [
        ONEKVM_HID_MSG_KEYBOARD,
        if pressed { ONEKVM_KEY_DOWN } else { ONEKVM_KEY_UP },
        keycode,
        modifier_mask,
    ]
}

pub fn encode_mouse_abs_frame(x: i32, y: i32) -> [u8; 7] {
    let sx = scale_kvmd_abs_to_onekvm(x).to_le_bytes();
    let sy = scale_kvmd_abs_to_onekvm(y).to_le_bytes();
    [ONEKVM_HID_MSG_MOUSE, ONEKVM_MOUSE_MOVE_ABS, sx[0], sx[1], sy[0], sy[1], 0]
}

pub fn encode_mouse_rel_frame(dx: i32, dy: i32) -> [u8; 7] {
    let cx = (dx.clamp(i16::MIN as i32, i16::MAX as i32) as i16).to_le_bytes();
    let cy = (dy.clamp(i16::MIN as i32, i16::MAX as i32) as i16).to_le_bytes();
    [ONEKVM_HID_MSG_MOUSE, ONEKVM_MOUSE_MOVE, cx[0], cx[1], cy[0], cy[1], 0]
}

pub fn encode_mouse_button_frame(button: &str, pressed: bool) -> Result<[u8; 7], KvmError> {
    let code = match button.trim().to_ascii_lowercase().as_str() {
        KVM_MOUSE_BUTTON_LEFT | "primary" => 0u8,
        KVM_MOUSE_BUTTON_MIDDLE => 1u8,
        KVM_MOUSE_BUTTON_RIGHT | "secondary" => 2u8,
        other => {
            return Err(KvmError::new(
                KVM_ERROR_INVALID_REQUEST,
                format!("Unsupported One-KVM mouse button: {other}"),
            ));
        }
    };
    let op = if pressed { ONEKVM_MOUSE_DOWN } else { ONEKVM_MOUSE_UP };
    Ok([ONEKVM_HID_MSG_MOUSE, op, 0, 0, 0, 0, code])
}

pub fn encode_mouse_scroll_frame(delta_y: i32) -> [u8; 7] {
    let clamped = delta_y.clamp(i8::MIN as i32, i8::MAX as i32) as i8;
    [ONEKVM_HID_MSG_MOUSE, ONEKVM_MOUSE_SCROLL, 0, 0, 0, 0, clamped as u8]
}

pub fn encode_consumer_frame(usage: u16) -> [u8; 3] {
    let bytes = usage.to_le_bytes();
    [ONEKVM_HID_MSG_CONSUMER, bytes[0], bytes[1]]
}

/// Resolves Web `KeyboardEvent.code` / AIKVM key name to `(usb_hid_keycode, modifier_bitmask)`.
/// Matches the exact One-KVM 0.2.x frontend `gy` + `hy` tables.
pub fn resolve_usb_hid_key(raw: &str) -> Result<(u8, u8), KvmError> {
    let normalized = normalize_key_name(raw);
    let canonical = match normalized.as_str() {
        "OSLeft" => "MetaLeft",
        "OSRight" => "MetaRight",
        "BackSpace" => "Backspace",
        "Return" => "Enter",
        "IntlYen" => "IntlBackslash",
        other => other,
    };
    let mapped = match canonical {
        "KeyA" => (4, 0),
        "KeyB" => (5, 0),
        "KeyC" => (6, 0),
        "KeyD" => (7, 0),
        "KeyE" => (8, 0),
        "KeyF" => (9, 0),
        "KeyG" => (10, 0),
        "KeyH" => (11, 0),
        "KeyI" => (12, 0),
        "KeyJ" => (13, 0),
        "KeyK" => (14, 0),
        "KeyL" => (15, 0),
        "KeyM" => (16, 0),
        "KeyN" => (17, 0),
        "KeyO" => (18, 0),
        "KeyP" => (19, 0),
        "KeyQ" => (20, 0),
        "KeyR" => (21, 0),
        "KeyS" => (22, 0),
        "KeyT" => (23, 0),
        "KeyU" => (24, 0),
        "KeyV" => (25, 0),
        "KeyW" => (26, 0),
        "KeyX" => (27, 0),
        "KeyY" => (28, 0),
        "KeyZ" => (29, 0),
        "Digit1" => (30, 0),
        "Digit2" => (31, 0),
        "Digit3" => (32, 0),
        "Digit4" => (33, 0),
        "Digit5" => (34, 0),
        "Digit6" => (35, 0),
        "Digit7" => (36, 0),
        "Digit8" => (37, 0),
        "Digit9" => (38, 0),
        "Digit0" => (39, 0),
        "Enter" => (40, 0),
        "Escape" => (41, 0),
        "Backspace" => (42, 0),
        "Tab" => (43, 0),
        "Space" => (44, 0),
        "Minus" => (45, 0),
        "Equal" => (46, 0),
        "BracketLeft" => (47, 0),
        "BracketRight" => (48, 0),
        "Backslash" => (49, 0),
        "Semicolon" => (51, 0),
        "Quote" => (52, 0),
        "Backquote" => (53, 0),
        "Comma" => (54, 0),
        "Period" => (55, 0),
        "Slash" => (56, 0),
        "CapsLock" => (57, 0),
        "F1" => (58, 0),
        "F2" => (59, 0),
        "F3" => (60, 0),
        "F4" => (61, 0),
        "F5" => (62, 0),
        "F6" => (63, 0),
        "F7" => (64, 0),
        "F8" => (65, 0),
        "F9" => (66, 0),
        "F10" => (67, 0),
        "F11" => (68, 0),
        "F12" => (69, 0),
        "PrintScreen" => (70, 0),
        "ScrollLock" => (71, 0),
        "Pause" => (72, 0),
        "Insert" => (73, 0),
        "Home" => (74, 0),
        "PageUp" => (75, 0),
        "Delete" => (76, 0),
        "End" => (77, 0),
        "PageDown" => (78, 0),
        "ArrowRight" => (79, 0),
        "ArrowLeft" => (80, 0),
        "ArrowDown" => (81, 0),
        "ArrowUp" => (82, 0),
        "NumLock" => (83, 0),
        "NumpadDivide" => (84, 0),
        "NumpadMultiply" => (85, 0),
        "NumpadSubtract" => (86, 0),
        "NumpadAdd" => (87, 0),
        "NumpadEnter" => (88, 0),
        "Numpad1" => (89, 0),
        "Numpad2" => (90, 0),
        "Numpad3" => (91, 0),
        "Numpad4" => (92, 0),
        "Numpad5" => (93, 0),
        "Numpad6" => (94, 0),
        "Numpad7" => (95, 0),
        "Numpad8" => (96, 0),
        "Numpad9" => (97, 0),
        "Numpad0" => (98, 0),
        "NumpadDecimal" => (99, 0),
        "IntlBackslash" => (100, 0),
        "ContextMenu" => (101, 0),
        "F13" => (104, 0),
        "F14" => (105, 0),
        "F15" => (106, 0),
        "F16" => (107, 0),
        "F17" => (108, 0),
        "F18" => (109, 0),
        "F19" => (110, 0),
        "F20" => (111, 0),
        "F21" => (112, 0),
        "F22" => (113, 0),
        "F23" => (114, 0),
        "F24" => (115, 0),
        "ControlLeft" => (224, 0x01),
        "ShiftLeft" => (225, 0x02),
        "AltLeft" => (226, 0x04),
        "MetaLeft" => (227, 0x08),
        "ControlRight" => (228, 0x10),
        "ShiftRight" => (229, 0x20),
        "AltRight" => (230, 0x40),
        "MetaRight" => (231, 0x80),
        other => match other.to_ascii_lowercase().as_str() {
            "f13" => (104, 0),
            "f14" => (105, 0),
            "f15" => (106, 0),
            "f16" => (107, 0),
            "f17" => (108, 0),
            "f18" => (109, 0),
            "f19" => (110, 0),
            "f20" => (111, 0),
            "f21" => (112, 0),
            "f22" => (113, 0),
            "f23" => (114, 0),
            "f24" => (115, 0),
            "contextmenu" | "menu" => (101, 0),
            "minus" => (45, 0),
            "equal" => (46, 0),
            "bracketleft" => (47, 0),
            "bracketright" => (48, 0),
            "backslash" => (49, 0),
            "semicolon" => (51, 0),
            "quote" => (52, 0),
            "backquote" => (53, 0),
            "comma" => (54, 0),
            "period" => (55, 0),
            "slash" => (56, 0),
            "numpad0" => (98, 0),
            "numpad1" => (89, 0),
            "numpad2" => (90, 0),
            "numpad3" => (91, 0),
            "numpad4" => (92, 0),
            "numpad5" => (93, 0),
            "numpad6" => (94, 0),
            "numpad7" => (95, 0),
            "numpad8" => (96, 0),
            "numpad9" => (97, 0),
            "numpaddivide" => (84, 0),
            "numpadmultiply" => (85, 0),
            "numpadsubtract" => (86, 0),
            "numpadadd" => (87, 0),
            "numpadenter" => (88, 0),
            "numpaddecimal" => (99, 0),
            "intlbackslash" => (100, 0),
            _ => {
                return Err(KvmError::new(
                    KVM_ERROR_INVALID_REQUEST,
                    format!("Unsupported One-KVM HID key: {raw}"),
                ));
            }
        },
    };
    Ok(mapped)
}

#[derive(Debug)]
struct InsecureTlsVerifier;

impl ServerCertVerifier for InsecureTlsVerifier {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        vec![
            SignatureScheme::RSA_PKCS1_SHA256,
            SignatureScheme::ECDSA_NISTP256_SHA256,
            SignatureScheme::RSA_PKCS1_SHA384,
            SignatureScheme::ECDSA_NISTP384_SHA384,
            SignatureScheme::RSA_PKCS1_SHA512,
            SignatureScheme::ECDSA_NISTP521_SHA512,
            SignatureScheme::RSA_PSS_SHA256,
            SignatureScheme::RSA_PSS_SHA384,
            SignatureScheme::RSA_PSS_SHA512,
            SignatureScheme::ED25519,
        ]
    }
}

pub fn insecure_ws_connector() -> Connector {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let cfg = rustls::ClientConfig::builder()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(InsecureTlsVerifier))
        .with_no_client_auth();
    Connector::Rustls(Arc::new(cfg))
}

pub fn build_ws_url(base: &Url, suffix_path: &str) -> Result<Url, KvmError> {
    let mut url = base.clone();
    let ws_scheme = match base.scheme().to_ascii_lowercase().as_str() {
        "http" => "ws",
        "https" => "wss",
        _ => {
            return Err(KvmError::new(
                KVM_ERROR_INVALID_URL,
                "Unsupported KVM endpoint scheme for WebSocket",
            ))
        }
    };
    url.set_scheme(ws_scheme)
        .map_err(|_| KvmError::new(KVM_ERROR_INVALID_URL, "Invalid WebSocket URL scheme"))?;
    let trimmed_path = url.path().trim_end_matches('/');
    url.set_path(&format!("{trimmed_path}{suffix_path}"));
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;
type WsSink = futures_util::stream::SplitSink<WsStream, Message>;

async fn connect_authenticated_ws(
    base: &Url,
    config: &KvmConfig,
    cookie: Option<&str>,
    suffix_path: &str,
) -> Result<(WsSink, futures_util::stream::SplitStream<WsStream>), WsConnectAttemptError> {
    validate_kvm_endpoint_url(base.as_str(), config.allow_non_loopback, &config.allowed_hosts)
        .map_err(WsConnectAttemptError::Kvm)?;
    let ws_url = build_ws_url(base, suffix_path).map_err(WsConnectAttemptError::Kvm)?;
    let mut req = ws_url.as_str().into_client_request().map_err(|_| {
        WsConnectAttemptError::Kvm(KvmError::new(
            KVM_ERROR_INVALID_URL,
            "Invalid One-KVM WebSocket request",
        ))
    })?;
    if let Some(c) = cookie {
        if let Ok(val) = c.parse() {
            req.headers_mut().insert(COOKIE, val);
        }
    }
    let connector = if config.allow_insecure_tls && ws_url.scheme() == "wss" {
        Some(insecure_ws_connector())
    } else {
        None
    };

    let (ws_stream, _) =
        tokio::time::timeout(WS_CONNECT_TIMEOUT, connect_async_tls_with_config(req, None, false, connector))
            .await
            .map_err(|_| {
                WsConnectAttemptError::Kvm(KvmError::new(
                    KVM_ERROR_TIMEOUT,
                    "Timed out connecting to One-KVM WebSocket",
                ))
            })?
            .map_err(|e| match e {
                WsError::Http(resp)
                    if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 =>
                {
                    WsConnectAttemptError::AuthRequired
                }
                other => WsConnectAttemptError::Kvm(KvmError::new(
                    KVM_ERROR_KVM_UNAVAILABLE,
                    format!("One-KVM WebSocket connect failed: {other}"),
                )),
            })?;

    Ok(ws_stream.split())
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum HidWsEvent {
    Status(u8),
    Pong(Vec<u8>),
    Closed,
}

pub struct OneKvmHidWsConn {
    sink: WsSink,
    event_rx: mpsc::UnboundedReceiver<HidWsEvent>,
    reader_task: JoinHandle<()>,
    modifier_mask: u8,
    ping_seq: u64,
    closed: bool,
    pub last_connect_status: u8,
}

impl Drop for OneKvmHidWsConn {
    fn drop(&mut self) {
        self.reader_task.abort();
    }
}

pub enum WsConnectAttemptError {
    AuthRequired,
    Kvm(KvmError),
}

fn trimmed_non_empty_str<'a>(val: Option<&'a Value>) -> Option<&'a str> {
    val.and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn format_otg_error(otg: Option<&Value>) -> Option<String> {
    match otg.and_then(|o| o.get("error")) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Some(other) => Some(other.to_string()),
    }
}

/// Returns `true` when One-KVM `/api/hid/status` reports a recoverable stale `eshutdown`
/// from an earlier OTG disconnect even though the active OTG UDC is already back in
/// `configured` state with healthy gadget configuration (reopening `/api/ws/hid` reopens
/// `/dev/hidg0` and clears the stale `eshutdown` state).
pub fn is_stale_otg_eshutdown_on_configured_udc(hid_status: &Value) -> bool {
    if hid_status.get("available").and_then(|v| v.as_bool()) == Some(false) {
        return false;
    }
    if !trimmed_non_empty_str(hid_status.get("backend"))
        .is_some_and(|b| b.eq_ignore_ascii_case("otg"))
    {
        return false;
    }
    let otg = hid_status.get("otg");
    let udc_configured = trimmed_non_empty_str(otg.and_then(|o| o.get("udc_state")))
        .is_some_and(|s| s.eq_ignore_ascii_case("configured"));
    let gadget_active = otg
        .and_then(|o| o.get("gadget_active"))
        .and_then(|v| v.as_bool())
        != Some(false);
    let otg_error_clear = format_otg_error(otg).is_none();
    let is_eshutdown = trimmed_non_empty_str(hid_status.get("error_code"))
        .is_some_and(|c| c.eq_ignore_ascii_case("eshutdown"));

    udc_configured && gadget_active && otg_error_clear && is_eshutdown
}

/// Evaluates One-KVM `/api/hid/status` readiness so `udc_not_configured` / `online: false`
/// rejects HID commands even when `/api/ws/hid` handshakes with greeting byte `0`,
/// allows a non-cached reconnect attempt when OTG UDC is already `configured` with only a
/// stale `eshutdown` error, and keeps online non-OTG backends (e.g. `ch9329`) functional when
/// `otg.udc_state` is unattached.
pub fn check_onekvm_hid_status_health(hid_status: &Value) -> Result<(), KvmError> {
    if hid_status.get("available").and_then(|v| v.as_bool()) == Some(false) {
        return Err(KvmError::new(
            KVM_ERROR_KVM_UNAVAILABLE,
            "One-KVM HID backend is unavailable",
        ));
    }
    let active_backend = trimmed_non_empty_str(hid_status.get("backend"));
    if active_backend.is_some_and(|b| b.eq_ignore_ascii_case("none")) {
        return Err(KvmError::new(
            KVM_ERROR_KVM_UNAVAILABLE,
            "One-KVM HID backend is disabled (none)",
        ));
    }
    if is_stale_otg_eshutdown_on_configured_udc(hid_status) {
        return Ok(());
    }
    let is_otg_backend = active_backend.is_some_and(|b| b.eq_ignore_ascii_case("otg"));
    let error_code = trimmed_non_empty_str(hid_status.get("error_code"));
    let error_msg = trimmed_non_empty_str(hid_status.get("error"));
    let otg = hid_status.get("otg");
    let udc_state = trimmed_non_empty_str(otg.and_then(|o| o.get("udc_state")));
    let otg_gadget_inactive =
        otg.and_then(|o| o.get("gadget_active")).and_then(|v| v.as_bool()) == Some(false);
    let otg_error = format_otg_error(otg);
    let online_false = hid_status.get("online").and_then(|v| v.as_bool()) == Some(false);
    let udc_unattached =
        is_otg_backend && udc_state.is_some_and(|s| s.eq_ignore_ascii_case("not attached"));
    let otg_unhealthy = is_otg_backend && (otg_gadget_inactive || otg_error.is_some());

    if online_false || error_code.is_some() || udc_unattached || otg_unhealthy {
        let mut details = Vec::new();
        if let Some(code) = error_code {
            details.push(code.to_string());
        }
        if let Some(msg) = error_msg {
            details.push(msg.to_string());
        }
        if is_otg_backend {
            if let Some(udc) = udc_state {
                details.push(format!("udc_state={udc}"));
            }
            if otg_gadget_inactive {
                details.push("gadget_active=false".to_string());
            }
            if let Some(err) = otg_error {
                details.push(format!("otg_error={err}"));
            }
        }
        let suffix = if details.is_empty() {
            "online=false".to_string()
        } else {
            details.join("; ")
        };
        return Err(KvmError::new(
            KVM_ERROR_KVM_UNAVAILABLE,
            format!("One-KVM HID unavailable ({suffix})"),
        ));
    }
    Ok(())
}

#[derive(Default)]
pub struct OneKvmHidWsState {
    conn: Mutex<Option<OneKvmHidWsConn>>,
    health_cache: Mutex<Option<(tokio::time::Instant, Result<(), KvmError>)>>,
}

impl OneKvmHidWsState {
    async fn evaluate_and_update_health_cache(
        &self,
        hid_status: &Value,
    ) -> Result<bool, KvmError> {
        let res = check_onekvm_hid_status_health(hid_status);
        let stale_otg_eshutdown =
            res.is_ok() && is_stale_otg_eshutdown_on_configured_udc(hid_status);
        // Never persist a positive TTL cache entry for stale `eshutdown` recovery so
        // subsequent calls keep re-checking `/api/hid/status` until `online: true` returns.
        *self.health_cache.lock().await = if stale_otg_eshutdown {
            None
        } else {
            Some((tokio::time::Instant::now(), res.clone()))
        };
        res.map(|()| stale_otg_eshutdown)
    }

    pub async fn record_hid_status_probe(&self, hid_status: &Value) {
        let _ = self.evaluate_and_update_health_cache(hid_status).await;
    }

    pub async fn connect_fresh(
        &self,
        base: &Url,
        config: &KvmConfig,
        cookie: Option<&str>,
    ) -> Result<u8, WsConnectAttemptError> {
        let mut guard = self.conn.lock().await;
        if let Some(existing) = guard.take() {
            drop(existing);
        }
        let conn = open_ws_conn(base, config, cookie).await?;
        let status = conn.last_connect_status;
        if status == ONEKVM_HID_STATUS_UNAVAILABLE {
            drop(conn);
        } else {
            *guard = Some(conn);
        }
        Ok(status)
    }

    pub async fn disconnect(&self) {
        {
            let mut guard = self.conn.lock().await;
            if let Some(existing) = guard.take() {
                drop(existing);
            }
        }
        *self.health_cache.lock().await = None;
    }

    pub async fn send_command_with_auth<F, Fut, H, HFut>(
        &self,
        base: &Url,
        config: &KvmConfig,
        cookie: Option<String>,
        cmd: KvmHidCommand,
        refresh_cookie: F,
        fetch_hid_status: H,
    ) -> Result<(), KvmError>
    where
        F: FnOnce() -> Fut,
        Fut: futures_util::Future<Output = Result<Option<String>, KvmError>>,
        H: FnOnce() -> HFut,
        HFut: futures_util::Future<Output = Result<Value, KvmError>>,
    {
        // Verify OTG/UDC hardware readiness before dispatching binary HID input:
        // keep healthy results for a short TTL to avoid HTTP overhead on mouse bursts,
        // and always re-probe when unhealthy so cable/UDC reconnect recovers immediately.
        let need_health_probe = {
            let cache = self.health_cache.lock().await;
            match cache.as_ref() {
                Some((ts, Ok(()))) => ts.elapsed() >= HID_HEALTH_CACHE_TTL,
                _ => true,
            }
        };
        let force_fresh_ws = if need_health_probe {
            let status_val = fetch_hid_status().await?;
            self.evaluate_and_update_health_cache(&status_val).await?
        } else {
            false
        };

        let mut guard = self.conn.lock().await;
        if force_fresh_ws {
            // Force a fresh `/api/ws/hid` connection when recovering from stale `eshutdown`
            // so One-KVM reopens `/dev/hidg0` and resets HID state.
            guard.take();
        }
        if let Some(ref mut existing) = *guard {
            let mut drop_existing = existing.closed;
            while let Ok(ev) = existing.event_rx.try_recv() {
                match ev {
                    HidWsEvent::Status(ONEKVM_HID_STATUS_UNAVAILABLE) | HidWsEvent::Closed => {
                        drop_existing = true;
                        break;
                    }
                    HidWsEvent::Status(status) => {
                        existing.last_connect_status = status;
                    }
                    HidWsEvent::Pong(_) => {}
                }
            }
            if drop_existing {
                guard.take();
                *self.health_cache.lock().await = None;
            }
        }
        if guard.is_none() {
            let conn_res = match open_ws_conn(base, config, cookie.as_deref()).await {
                Ok(c) => Ok(c),
                Err(WsConnectAttemptError::AuthRequired) => match refresh_cookie().await {
                    Ok(fresh_cookie) => open_ws_conn(base, config, fresh_cookie.as_deref())
                        .await
                        .map_err(|e| match e {
                            WsConnectAttemptError::AuthRequired => KvmError::new(
                                KVM_ERROR_AUTH_FAILED,
                                "One-KVM HID WebSocket authentication failed",
                            ),
                            WsConnectAttemptError::Kvm(err) => err,
                        }),
                    Err(err) => Err(err),
                },
                Err(WsConnectAttemptError::Kvm(err)) => Err(err),
            };
            let conn = match conn_res {
                Ok(c) if c.last_connect_status == ONEKVM_HID_STATUS_UNAVAILABLE => {
                    drop(c);
                    *self.health_cache.lock().await = None;
                    return Err(KvmError::new(
                        KVM_ERROR_KVM_UNAVAILABLE,
                        "One-KVM HID reports unavailable (udc_not_configured or device offline)",
                    ));
                }
                Ok(c) => c,
                Err(err) => {
                    *self.health_cache.lock().await = None;
                    return Err(err);
                }
            };
            *guard = Some(conn);
        }

        let Some(conn) = guard.as_mut() else {
            return Err(KvmError::new(
                KVM_ERROR_KVM_UNAVAILABLE,
                "One-KVM HID WebSocket connection unavailable",
            ));
        };

        let frames = match build_frames_for_command(cmd, &mut conn.modifier_mask) {
            Ok(f) => f,
            Err(err) => return Err(err),
        };
        if frames.is_empty() {
            return Ok(());
        }

        for frame in &frames {
            if conn.sink.send(Message::Binary(frame.clone().into())).await.is_err() {
                conn.closed = true;
                guard.take();
                *self.health_cache.lock().await = None;
                return Err(KvmError::new(
                    KVM_ERROR_KVM_UNAVAILABLE,
                    "Failed to send binary HID frame to One-KVM",
                ));
            }
        }

        conn.ping_seq = conn.ping_seq.wrapping_add(1).max(1);
        let nonce = conn.ping_seq.to_le_bytes().to_vec();
        if conn.sink.send(Message::Ping(nonce.clone().into())).await.is_err()
            || conn.sink.flush().await.is_err()
        {
            conn.closed = true;
            guard.take();
            *self.health_cache.lock().await = None;
            return Err(KvmError::new(
                KVM_ERROR_KVM_UNAVAILABLE,
                "Failed to flush HID command barrier to One-KVM",
            ));
        }

        let deadline = tokio::time::Instant::now() + WS_COMMAND_BARRIER_TIMEOUT;
        let mut saw_invalid = false;
        loop {
            let now = tokio::time::Instant::now();
            if now >= deadline {
                conn.closed = true;
                guard.take();
                *self.health_cache.lock().await = None;
                return Err(KvmError::new(
                    KVM_ERROR_TIMEOUT,
                    "Timed out waiting for One-KVM HID command acknowledgement barrier",
                ));
            }
            let remaining = deadline.saturating_duration_since(now);
            match tokio::time::timeout(remaining, conn.event_rx.recv()).await {
                Ok(Some(HidWsEvent::Status(ONEKVM_HID_STATUS_UNAVAILABLE))) => {
                    conn.closed = true;
                    guard.take();
                    *self.health_cache.lock().await = None;
                    return Err(KvmError::new(
                        KVM_ERROR_KVM_UNAVAILABLE,
                        "One-KVM HID reports unavailable (udc_not_configured or device offline)",
                    ));
                }
                Ok(Some(HidWsEvent::Status(ONEKVM_HID_STATUS_INVALID))) => {
                    saw_invalid = true;
                }
                Ok(Some(HidWsEvent::Status(other))) => {
                    conn.last_connect_status = other;
                }
                Ok(Some(HidWsEvent::Pong(payload))) => {
                    if payload == nonce {
                        if saw_invalid {
                            return Err(KvmError::new(
                                KVM_ERROR_INVALID_REQUEST,
                                "One-KVM HID server rejected packet as invalid",
                            ));
                        }
                        return Ok(());
                    }
                }
                Ok(Some(HidWsEvent::Closed)) | Ok(None) => {
                    conn.closed = true;
                    guard.take();
                    *self.health_cache.lock().await = None;
                    return Err(KvmError::new(
                        KVM_ERROR_KVM_UNAVAILABLE,
                        "One-KVM HID WebSocket closed before acknowledging command",
                    ));
                }
                Err(_) => {
                    conn.closed = true;
                    guard.take();
                    *self.health_cache.lock().await = None;
                    return Err(KvmError::new(
                        KVM_ERROR_TIMEOUT,
                        "Timed out waiting for One-KVM HID command acknowledgement barrier",
                    ));
                }
            }
        }
    }
}

async fn open_ws_conn(
    base: &Url,
    config: &KvmConfig,
    cookie: Option<&str>,
) -> Result<OneKvmHidWsConn, WsConnectAttemptError> {
    let (sink, mut stream) = connect_authenticated_ws(base, config, cookie, "/api/ws/hid").await?;
    let (event_tx, mut event_rx) = mpsc::unbounded_channel();

    let reader_task = tokio::spawn(async move {
        while let Some(msg) = stream.next().await {
            match msg {
                Ok(Message::Binary(data)) if !data.is_empty() => {
                    if event_tx.send(HidWsEvent::Status(data[0])).is_err() {
                        break;
                    }
                }
                Ok(Message::Pong(payload)) => {
                    if event_tx.send(HidWsEvent::Pong(payload.to_vec())).is_err() {
                        break;
                    }
                }
                Ok(Message::Close(_)) | Err(_) => {
                    let _ = event_tx.send(HidWsEvent::Closed);
                    break;
                }
                _ => {}
            }
        }
        let _ = event_tx.send(HidWsEvent::Closed);
    });

    let last_connect_status =
        match tokio::time::timeout(WS_GREETING_WAIT, event_rx.recv()).await {
            Ok(Some(HidWsEvent::Status(byte))) => byte,
            Ok(Some(HidWsEvent::Pong(_))) => {
                match tokio::time::timeout(WS_GREETING_WAIT, event_rx.recv()).await {
                    Ok(Some(HidWsEvent::Status(byte))) => byte,
                    _ => {
                        reader_task.abort();
                        return Err(WsConnectAttemptError::Kvm(KvmError::new(
                            KVM_ERROR_KVM_UNAVAILABLE,
                            "One-KVM HID WebSocket did not send initial status frame",
                        )));
                    }
                }
            }
            Ok(Some(HidWsEvent::Closed)) | Ok(None) | Err(_) => {
                reader_task.abort();
                return Err(WsConnectAttemptError::Kvm(KvmError::new(
                    KVM_ERROR_KVM_UNAVAILABLE,
                    "One-KVM HID WebSocket closed or timed out before initial status frame",
                )));
            }
        };

    Ok(OneKvmHidWsConn {
        sink,
        event_rx,
        reader_task,
        modifier_mask: 0,
        ping_seq: 0,
        closed: false,
        last_connect_status,
    })
}

pub struct OneKvmMsdDownloadWatcher {
    _sink: WsSink,
    event_rx: mpsc::UnboundedReceiver<Option<Value>>,
    reader_task: JoinHandle<()>,
    buffered: Vec<Value>,
}

impl Drop for OneKvmMsdDownloadWatcher {
    fn drop(&mut self) {
        self.reader_task.abort();
    }
}

impl OneKvmMsdDownloadWatcher {
    pub async fn connect(
        base: &Url,
        config: &KvmConfig,
        cookie: Option<&str>,
    ) -> Result<Self, WsConnectAttemptError> {
        let (mut sink, mut stream) = connect_authenticated_ws(base, config, cookie, "/api/ws").await?;
        let sub_msg = json!({
            "type": "subscribe",
            "payload": { "topics": ["msd.download_progress"] }
        });
        let barrier_nonce = b"msd-sub-1".to_vec();
        if sink
            .send(Message::Text(sub_msg.to_string().into()))
            .await
            .is_err()
            || sink
                .send(Message::Ping(barrier_nonce.clone().into()))
                .await
                .is_err()
            || sink.flush().await.is_err()
        {
            return Err(WsConnectAttemptError::Kvm(KvmError::new(
                KVM_ERROR_HTTP_ERROR,
                "Failed to subscribe to One-KVM MSD download progress",
            )));
        }

        // Wait for Pong barrier on the same WS stream so we know upstream One-KVM has read
        // and registered the `msd.download_progress` broadcast subscription before POST fires.
        let mut initial_buffered = Vec::new();
        let sub_deadline = tokio::time::Instant::now() + WS_CONNECT_TIMEOUT;
        loop {
            let now = tokio::time::Instant::now();
            if now >= sub_deadline {
                return Err(WsConnectAttemptError::Kvm(KvmError::new(
                    KVM_ERROR_TIMEOUT,
                    "Timed out waiting for One-KVM MSD subscription barrier",
                )));
            }
            let remaining = sub_deadline.saturating_duration_since(now);
            match tokio::time::timeout(remaining, stream.next()).await {
                Ok(Some(Ok(Message::Pong(p)))) if p.as_ref() == barrier_nonce.as_slice() => {
                    break;
                }
                Ok(Some(Ok(Message::Text(txt)))) => {
                    if let Ok(val) = serde_json::from_str::<Value>(txt.as_str()) {
                        initial_buffered.push(val);
                    }
                }
                Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) => {
                    return Err(WsConnectAttemptError::Kvm(KvmError::new(
                        KVM_ERROR_HTTP_ERROR,
                        "One-KVM MSD WebSocket closed before confirming subscription",
                    )));
                }
                Ok(Some(Ok(_))) => {}
                Err(_) => {
                    return Err(WsConnectAttemptError::Kvm(KvmError::new(
                        KVM_ERROR_TIMEOUT,
                        "Timed out waiting for One-KVM MSD subscription barrier",
                    )));
                }
            }
        }

        let (event_tx, event_rx) = mpsc::unbounded_channel();
        let reader_task = tokio::spawn(async move {
            while let Some(msg) = stream.next().await {
                match msg {
                    Ok(Message::Text(txt)) => {
                        if let Ok(val) = serde_json::from_str::<Value>(txt.as_str()) {
                            if event_tx.send(Some(val)).is_err() {
                                break;
                            }
                        }
                    }
                    Ok(Message::Close(_)) | Err(_) => {
                        let _ = event_tx.send(None);
                        break;
                    }
                    _ => {}
                }
            }
            let _ = event_tx.send(None);
        });

        Ok(Self {
            _sink: sink,
            event_rx,
            reader_task,
            buffered: initial_buffered,
        })
    }

    pub fn drain_pending(&mut self) {
        while let Ok(Some(val)) = self.event_rx.try_recv() {
            self.buffered.push(val);
        }
    }

    pub async fn wait_for_terminal(
        &mut self,
        download_id: &str,
        idle_timeout: Duration,
        max_duration: Duration,
    ) -> Result<Value, KvmError> {
        self.drain_pending();
        for ev in &self.buffered {
            if let Some(res) = evaluate_msd_download_event(ev, download_id)? {
                return Ok(res);
            }
        }
        let start = tokio::time::Instant::now();
        let total_deadline = start + max_duration;
        let mut last_progress_at = start;
        loop {
            let now = tokio::time::Instant::now();
            let idle_deadline = last_progress_at + idle_timeout;
            let deadline = idle_deadline.min(total_deadline);
            if now >= deadline {
                return Err(KvmError::new(
                    KVM_ERROR_TIMEOUT,
                    if deadline == total_deadline {
                        "One-KVM MSD download exceeded total duration budget"
                    } else {
                        "Timed out waiting for One-KVM MSD download progress"
                    },
                ));
            }
            let wait_for = deadline.saturating_duration_since(now);
            match tokio::time::timeout(wait_for, self.event_rx.recv()).await {
                Ok(Some(Some(ev))) => {
                    if is_matching_msd_download_event(&ev, download_id) {
                        last_progress_at = tokio::time::Instant::now();
                        if let Some(res) = evaluate_msd_download_event(&ev, download_id)? {
                            return Ok(res);
                        }
                    }
                }
                Ok(Some(None)) | Ok(None) => {
                    return Err(KvmError::new(
                        KVM_ERROR_HTTP_ERROR,
                        "One-KVM MSD download progress stream closed before completion",
                    ));
                }
                Err(_) => {
                    let now2 = tokio::time::Instant::now();
                    return Err(KvmError::new(
                        KVM_ERROR_TIMEOUT,
                        if now2 >= total_deadline {
                            "One-KVM MSD download exceeded total duration budget"
                        } else {
                            "Timed out waiting for One-KVM MSD download progress"
                        },
                    ));
                }
            }
        }
    }
}

fn is_matching_msd_download_event(ev: &Value, target_id: &str) -> bool {
    ev.get("event").and_then(|v| v.as_str()) == Some("msd.download_progress")
        && ev
            .get("data")
            .and_then(|d| d.get("download_id"))
            .and_then(|v| v.as_str())
            == Some(target_id)
}

pub fn map_onekvm_download_failure(data: &Value) -> KvmError {
    let code_str = data
        .get("error_code")
        .or_else(|| data.get("error"))
        .or_else(|| data.get("message"))
        .and_then(|v| v.as_str())
        .unwrap_or("One-KVM MSD download failed");
    let lc = code_str.to_ascii_lowercase();
    let err_code = if lc.contains("busy") || lc.contains("in_progress") {
        KVM_ERROR_MSD_BUSY
    } else if lc.contains("invalid_url") {
        KVM_ERROR_INVALID_URL
    } else {
        KVM_ERROR_HTTP_ERROR
    };
    KvmError::new(err_code, code_str)
}

fn evaluate_msd_download_event(ev: &Value, target_id: &str) -> Result<Option<Value>, KvmError> {
    if ev.get("event").and_then(|v| v.as_str()) != Some("msd.download_progress") {
        return Ok(None);
    }
    let Some(data) = ev.get("data") else {
        return Ok(None);
    };
    if data.get("download_id").and_then(|v| v.as_str()) != Some(target_id) {
        return Ok(None);
    }
    match data
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "completed" => Ok(Some(data.clone())),
        "failed" | "error" | "cancelled" | "canceled" => Err(map_onekvm_download_failure(data)),
        _ => Ok(None),
    }
}

fn build_frames_for_command(
    cmd: KvmHidCommand,
    modifier_mask: &mut u8,
) -> Result<Vec<Vec<u8>>, KvmError> {
    let mut frames = Vec::new();
    match cmd {
        KvmHidCommand::MouseMoveAbs { x, y } => {
            frames.push(encode_mouse_abs_frame(x, y).to_vec());
        }
        KvmHidCommand::MouseMoveRel { dx, dy } => {
            frames.push(encode_mouse_rel_frame(dx, dy).to_vec());
        }
        KvmHidCommand::MouseButton { button, action } => match action {
            KvmInputAction::Pressed => {
                frames.push(encode_mouse_button_frame(&button, true)?.to_vec());
            }
            KvmInputAction::Released => {
                frames.push(encode_mouse_button_frame(&button, false)?.to_vec());
            }
            KvmInputAction::Click => {
                frames.push(encode_mouse_button_frame(&button, true)?.to_vec());
                frames.push(encode_mouse_button_frame(&button, false)?.to_vec());
            }
        },
        KvmHidCommand::MouseWheel { delta_y, .. } => {
            frames.push(encode_mouse_scroll_frame(delta_y).to_vec());
        }
        KvmHidCommand::Key { key, action } => {
            let (code, mod_bit) = resolve_usb_hid_key(&key)?;
            match action {
                KvmInputAction::Pressed => {
                    *modifier_mask |= mod_bit;
                    frames.push(encode_keyboard_frame(true, code, *modifier_mask).to_vec());
                }
                KvmInputAction::Released => {
                    *modifier_mask &= !mod_bit;
                    frames.push(encode_keyboard_frame(false, code, *modifier_mask).to_vec());
                }
                KvmInputAction::Click => {
                    *modifier_mask |= mod_bit;
                    frames.push(encode_keyboard_frame(true, code, *modifier_mask).to_vec());
                    *modifier_mask &= !mod_bit;
                    frames.push(encode_keyboard_frame(false, code, *modifier_mask).to_vec());
                }
            }
        }
        KvmHidCommand::TypeText { text } => {
            for ch in text.chars() {
                if let Some((key_name, shift)) = char_to_hid_key(ch) {
                    let (code, _) = resolve_usb_hid_key(key_name)?;
                    let (shift_code, shift_bit) = resolve_usb_hid_key("ShiftLeft")?;
                    if shift {
                        let mask_with_shift = *modifier_mask | shift_bit;
                        frames.push(encode_keyboard_frame(true, shift_code, mask_with_shift).to_vec());
                        frames.push(encode_keyboard_frame(true, code, mask_with_shift).to_vec());
                        frames.push(encode_keyboard_frame(false, code, mask_with_shift).to_vec());
                        frames.push(encode_keyboard_frame(false, shift_code, *modifier_mask).to_vec());
                    } else {
                        frames.push(encode_keyboard_frame(true, code, *modifier_mask).to_vec());
                        frames.push(encode_keyboard_frame(false, code, *modifier_mask).to_vec());
                    }
                }
            }
        }
    }
    Ok(frames)
}

pub fn classify_onekvm_msd_status(val: &Value, info_val: Option<&Value>) -> (bool, bool) {
    let top_avail = val.get("available").and_then(|v| v.as_bool());
    let state_avail = val
        .get("state")
        .and_then(|s| s.get("available"))
        .and_then(|v| v.as_bool());
    if top_avail == Some(true) && state_avail != Some(false) {
        return (true, false);
    }
    let err_lc = val
        .get("error")
        .or_else(|| val.get("reason"))
        .or_else(|| val.get("message"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let otg_disabled = info_val
        .and_then(|i| i.get("platform"))
        .and_then(|p| p.get("otg"))
        .and_then(|o| o.get("available"))
        .and_then(|v| v.as_bool())
        == Some(false);
    let is_non_otg = otg_disabled
        || err_lc.contains("non_otg")
        || err_lc.contains("otg")
        || err_lc.contains("disabled")
        || top_avail == Some(false)
        || state_avail == Some(false);
    (false, is_non_otg)
}

pub fn populate_onekvm_probe(
    info_val: &Value,
    stream_status: Option<&Value>,
    hid_status: Option<&Value>,
    msd_status: Option<&Value>,
    atx_status: Option<&Value>,
) -> KvmProbeResult {
    let mut probed = KvmProbeResult {
        available: true,
        backend: Some(KVM_BACKEND_ONEKVM.to_string()),
        ..KvmProbeResult::default()
    };

    if let Some(st) = stream_status {
        let state_lc = st
            .get("state")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !state_lc.is_empty() && !matches!(state_lc.as_str(), "unavailable" | "error") {
            probed.video_mjpeg = true;
        }
    } else if info_val
        .get("capabilities")
        .and_then(|c| c.get("video"))
        .and_then(|v| v.get("available"))
        .and_then(|b| b.as_bool())
        == Some(true)
    {
        probed.video_mjpeg = true;
    }

    if let Some(hid) = hid_status {
        let avail = hid.get("available").and_then(|v| v.as_bool()) == Some(true);
        let backend_ok = hid
            .get("backend")
            .and_then(|v| v.as_str())
            .is_some_and(|b| !b.eq_ignore_ascii_case("none"));
        if avail && backend_ok {
            probed.hid = true;
        }
    } else if info_val
        .get("capabilities")
        .and_then(|c| c.get("hid"))
        .and_then(|v| v.get("available"))
        .and_then(|b| b.as_bool())
        == Some(true)
    {
        probed.hid = true;
    }

    if let Some(msd) = msd_status {
        let (enabled, non_otg) = classify_onekvm_msd_status(msd, Some(info_val));
        probed.msd = enabled && !non_otg;
        probed.msd_non_otg = non_otg;
    }

    if let Some(atx) = atx_status {
        let avail = atx.get("available").and_then(|v| v.as_bool()) == Some(true);
        let backend_ok = atx
            .get("backend")
            .and_then(|v| v.as_str())
            .is_some_and(|b| !b.eq_ignore_ascii_case("none"));
        if avail && backend_ok {
            probed.atx = true;
        }
    }

    probed
}

pub fn map_onekvm_http_error(status: StatusCode, val: Option<&Value>, context: &str) -> KvmError {
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        return KvmError::new(
            KVM_ERROR_AUTH_FAILED,
            format!("{context} authentication failed (status {})", status.as_u16()),
        );
    }
    let detail = val
        .and_then(|v| {
            v.get("error")
                .or_else(|| v.get("message"))
                .or_else(|| v.get("detail"))
                .and_then(|s| s.as_str())
                .map(|s| s.to_string())
        })
        .unwrap_or_else(|| format!("{context} HTTP {}", status.as_u16()));
    let detail_lc = detail.to_ascii_lowercase();
    let code = if status == StatusCode::CONFLICT || detail_lc.contains("busy") {
        KVM_ERROR_MSD_BUSY
    } else if status == StatusCode::NOT_FOUND {
        KVM_ERROR_MSD_NOT_FOUND
    } else {
        KVM_ERROR_HTTP_ERROR
    };
    KvmError::new(code, detail)
}

pub fn extract_msd_filename_from_url(raw_url: &str) -> String {
    if let Ok(parsed) = Url::parse(raw_url) {
        if let Some(seg) = parsed
            .path_segments()
            .and_then(|s| s.rev().find(|p| !p.is_empty()))
        {
            if validate_msd_image_name(seg).is_ok() {
                return seg.to_string();
            }
        }
    }
    "image.iso".to_string()
}

pub fn resolve_onekvm_image_id(images_val: &Value, requested: &str) -> Option<String> {
    let items = images_val.as_array()?;
    for item in items {
        let id = item.get("id").and_then(|v| v.as_str());
        let name = item.get("name").and_then(|v| v.as_str());
        let filename = item.get("filename").and_then(|v| v.as_str());
        if id == Some(requested) || name == Some(requested) || filename == Some(requested) {
            return id.or(name).or(filename).map(|s| s.to_string());
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OneKvmUnmountTarget {
    Image(String),
    Drive(Option<String>),
}

pub fn extract_mounted_targets(msd_status: &Value) -> Vec<OneKvmUnmountTarget> {
    let mut targets = Vec::new();
    let mut seen_drive = false;
    let state_val = msd_status.get("state").unwrap_or(msd_status);
    let media = state_val
        .get("mounted_media")
        .or_else(|| msd_status.get("mounted_media"))
        .and_then(|v| v.as_array());
    if let Some(arr) = media {
        for item in arr {
            let kind = item
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let id_opt = item
                .get("id")
                .or_else(|| item.get("image_id"))
                .or_else(|| item.get("name"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .or_else(|| {
                    item.as_str()
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string())
                });
            if kind == "drive" {
                if !seen_drive {
                    seen_drive = true;
                    targets.push(OneKvmUnmountTarget::Drive(id_opt));
                }
            } else if let Some(id) = id_opt {
                targets.push(OneKvmUnmountTarget::Image(id));
            }
        }
    }
    if targets.is_empty()
        && state_val
            .get("drive_info")
            .and_then(|d| d.get("connected"))
            .and_then(|v| v.as_bool())
            == Some(true)
    {
        targets.push(OneKvmUnmountTarget::Drive(None));
    }
    targets
}

pub fn map_atx_power_action(action: &str) -> Result<&'static str, KvmError> {
    match action {
        KVM_ATX_ACTION_POWER => Ok("short"),
        KVM_ATX_ACTION_POWER_LONG => Ok("long"),
        KVM_ATX_ACTION_RESET => Ok("reset"),
        _ => Err(KvmError::new(
            KVM_ERROR_INVALID_REQUEST,
            format!("Unsupported ATX action: {action}"),
        )),
    }
}

pub async fn parse_json_or_empty(resp: reqwest::Response) -> Option<Value> {
    let bytes = resp.bytes().await.ok()?;
    if bytes.is_empty() {
        return Some(Value::Null);
    }
    serde_json::from_slice::<Value>(&bytes).ok()
}

pub fn build_msd_images_subpath(id: &str, suffix: &str) -> String {
    let enc = encode_query_component(id);
    format!("/api/msd/images/{enc}{suffix}")
}

pub fn onekvm_msd_action_plan_requires_image(req: &KvmMsdRequest) -> Result<(), KvmError> {
    match req.action.as_str() {
        KVM_MSD_ACTION_MOUNT => {
            if req.image.is_none() {
                return Err(KvmError::new(
                    KVM_ERROR_INVALID_REQUEST,
                    "MSD image name or id is required for One-KVM mount",
                ));
            }
            if let Some(mode) = req.mode.as_deref() {
                if mode != KVM_MSD_MODE_CDROM && mode != KVM_MSD_MODE_FLASH {
                    return Err(KvmError::new(
                        KVM_ERROR_INVALID_REQUEST,
                        "Invalid MSD drive mode",
                    ));
                }
            }
            Ok(())
        }
        KVM_MSD_ACTION_REMOVE => {
            if req.image.is_none() {
                return Err(KvmError::new(
                    KVM_ERROR_INVALID_REQUEST,
                    "MSD image name is required for remove",
                ));
            }
            Ok(())
        }
        KVM_MSD_ACTION_STATUS
        | KVM_MSD_ACTION_LIST
        | KVM_MSD_ACTION_UPLOAD_URL
        | KVM_MSD_ACTION_BIND
        | KVM_MSD_ACTION_UNMOUNT => Ok(()),
        _ => Err(KvmError::new(
            KVM_ERROR_INVALID_REQUEST,
            "Unsupported MSD action",
        )),
    }
}

pub fn build_atx_power_body(action: &str) -> Result<Value, KvmError> {
    if action == KVM_ATX_ACTION_STATUS {
        return Ok(json!({}));
    }
    let mapped = map_atx_power_action(action)?;
    Ok(json!({ "action": mapped }))
}

pub fn map_atx_http_error(err: KvmError) -> KvmError {
    if err.code == KVM_ERROR_HTTP_ERROR {
        KvmError::new(KVM_ERROR_ATX_UNAVAILABLE, err.message)
    } else {
        err
    }
}

fn parse_onekvm_led_flag(val: Option<&Value>) -> Value {
    match val {
        Some(Value::Bool(b)) => Value::Bool(*b),
        Some(Value::String(s)) => match s.trim().to_ascii_lowercase().as_str() {
            "on" | "true" | "high" | "active" => Value::Bool(true),
            "off" | "false" | "low" | "inactive" => Value::Bool(false),
            _ => Value::Null,
        },
        _ => Value::Null,
    }
}

/// Projects modern One-KVM ATX status onto classic `kvmd` `leds.{power,hdd}` + `enabled`
/// while preserving all raw One-KVM status fields (`power_status`, `hdd_status`, `backend`, etc.).
pub fn project_onekvm_atx_status(state: &Value) -> Value {
    let mut map = state.as_object().cloned().unwrap_or_default();
    let power_led = parse_onekvm_led_flag(state.get("power_on").or_else(|| state.get("power_status")));
    let hdd_led = parse_onekvm_led_flag(state.get("hdd_led").or_else(|| state.get("hdd_status")));
    map.insert("enabled".to_string(), json!(true));
    map.insert("leds".to_string(), json!({ "power": power_led, "hdd": hdd_led }));
    Value::Object(map)
}

fn normalize_onekvm_images_list(images_val: &Value) -> Vec<Value> {
    let items = if let Some(arr) = images_val.as_array() {
        arr.as_slice()
    } else if let Some(arr) = images_val.get("images").and_then(|v| v.as_array()) {
        arr.as_slice()
    } else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let mut obj = item.as_object()?.clone();
            let display_name = obj
                .get("name")
                .or_else(|| obj.get("filename"))
                .or_else(|| obj.get("image"))
                .or_else(|| obj.get("id"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())?;
            obj.entry("name".to_string()).or_insert_with(|| json!(display_name));
            if !obj.contains_key("complete") {
                obj.insert("complete".to_string(), json!(true));
            }
            Some(Value::Object(obj))
        })
        .collect()
}

/// Projects modern One-KVM MSD status and image list onto classic `kvmd` `drive.{connected,image,cdrom}`
/// and `storage.images` fields while preserving raw `state.mounted_media` and multi-media metadata.
pub fn project_onekvm_msd_response(
    msd_status: &Value,
    images_opt: Option<&Value>,
    extra: Option<(&str, Value)>,
) -> Value {
    let state_val = msd_status
        .get("state")
        .cloned()
        .unwrap_or_else(|| msd_status.clone());
    let media_arr = state_val
        .get("mounted_media")
        .and_then(|v| v.as_array())
        .or_else(|| msd_status.get("mounted_media").and_then(|v| v.as_array()));
    let mounted_count = state_val
        .get("mounted_count")
        .and_then(|v| v.as_u64())
        .unwrap_or_else(|| media_arr.map(|a| a.len() as u64).unwrap_or(0));
    let first_mounted = media_arr.and_then(|a| a.first());
    let connected = first_mounted.is_some() || mounted_count > 0;

    let active_image: Value = first_mounted
        .and_then(|m| {
            if let Some(s) = m.as_str() {
                Some(json!(s))
            } else {
                m.get("name")
                    .or_else(|| m.get("filename"))
                    .or_else(|| m.get("image"))
                    .or_else(|| m.get("id"))
                    .and_then(|v| v.as_str())
                    .map(|s| json!(s))
            }
        })
        .unwrap_or(Value::Null);

    let cdrom = first_mounted
        .map(|m| {
            if let Some(b) = m.get("cdrom").and_then(|v| v.as_bool()) {
                b
            } else if let Some(kind) = m.get("kind").and_then(|v| v.as_str()) {
                !kind.eq_ignore_ascii_case("drive")
            } else {
                m.get("mode").and_then(|v| v.as_str()) != Some(KVM_MSD_MODE_FLASH)
            }
        })
        .unwrap_or(true);
    let mode = if cdrom { KVM_MSD_MODE_CDROM } else { KVM_MSD_MODE_FLASH };

    let mut out = serde_json::Map::new();
    out.insert("enabled".to_string(), json!(true));
    out.insert("available".to_string(), json!(true));
    out.insert("connected".to_string(), json!(connected));
    out.insert("image".to_string(), active_image.clone());
    out.insert("cdrom".to_string(), json!(cdrom));
    out.insert("mode".to_string(), json!(mode));
    out.insert(
        "drive".to_string(),
        json!({
            "connected": connected,
            "image": active_image,
            "cdrom": cdrom,
            "mode": mode,
        }),
    );
    out.insert("state".to_string(), state_val);

    if let Some(images_val) = images_opt {
        let norm = normalize_onekvm_images_list(images_val);
        out.insert("images".to_string(), Value::Array(norm.clone()));
        out.insert("storage".to_string(), json!({ "images": norm }));
    }
    if let Some((k, v)) = extra {
        out.insert(k.to_string(), v);
    }
    Value::Object(out)
}
