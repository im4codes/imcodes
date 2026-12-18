use super::driver::{
    build_kvm_http_client, map_kvm_http_connect_error, map_kvm_http_status_error,
    read_bounded_json, validate_kvm_endpoint_url, KvmCapturedFrame, KvmConfig, KvmDiagnostics,
    KvmDriver, KvmHidCommand, KvmInputAction, KvmMsdRequest, KvmProbeResult,
    KvmSubsystemDiagnostic,
};
use super::hid::char_to_hid_key;
use super::kvmd_driver::KvmdCompatDriver;
use super::one_kvm_v2::resolve_usb_hid_key;
use super::video::pump_mjpeg_response;
use super::{
    KvmError, KVM_ATX_ACTION_POWER, KVM_ATX_ACTION_POWER_LONG, KVM_ATX_ACTION_RESET,
    KVM_ATX_ACTION_STATUS, KVM_BACKEND_NANOKVM, KVM_DIAG_HINT_AUTH_FAILED,
    KVM_DIAG_HINT_ATX_UNAVAILABLE, KVM_DIAG_HINT_BACKEND_UNREACHABLE, KVM_DIAG_HINT_NON_OTG_MSD,
    KVM_DIAG_STATUS_ERROR, KVM_DIAG_STATUS_OK, KVM_DIAG_STATUS_UNAVAILABLE,
    KVM_ERROR_ATX_UNAVAILABLE, KVM_ERROR_AUTH_FAILED, KVM_ERROR_DRIVER_NOT_IMPLEMENTED,
    KVM_ERROR_HTTP_ERROR, KVM_ERROR_INVALID_REQUEST, KVM_ERROR_INVALID_URL,
    KVM_ERROR_KVM_NOT_CONFIGURED, KVM_ERROR_KVM_UNAVAILABLE, KVM_ERROR_MSD_NOT_FOUND,
    KVM_ERROR_MSD_UNAVAILABLE_NON_OTG, KVM_LIMIT_HID_ABS_MAX, KVM_LIMIT_HID_ABS_MIN,
    KVM_MOUSE_BUTTON_LEFT, KVM_MOUSE_BUTTON_MIDDLE, KVM_MOUSE_BUTTON_RIGHT, KVM_MSD_ACTION_BIND,
    KVM_MSD_ACTION_LIST, KVM_MSD_ACTION_MOUNT, KVM_MSD_ACTION_REMOVE, KVM_MSD_ACTION_STATUS,
    KVM_MSD_ACTION_UNMOUNT, KVM_MSD_ACTION_UPLOAD_URL, KVM_MSD_MODE_CDROM,
};
use futures_util::future::BoxFuture;
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, COOKIE};
use reqwest::{Client, Method, StatusCode};
use serde_json::{json, Value};
use std::fmt;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch, Mutex};
use url::Url;

const MAX_NANOKVM_JSON_BYTES: usize = 1024 * 1024;
const NANOKVM_CONNECT_TIMEOUT: Duration = Duration::from_millis(2_000);
const NANOKVM_REQUEST_TIMEOUT: Duration = Duration::from_millis(5_000);
const NANOKVM_ATX_SHORT_MS: u64 = 500;
const NANOKVM_ATX_LONG_MS: u64 = 8_000;

pub struct NanoKvmDriver {
    config: KvmConfig,
    http: Client,
    session_cookie: Arc<Mutex<Option<String>>>,
}

impl fmt::Debug for NanoKvmDriver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NanoKvmDriver")
            .field("config", &self.config)
            .finish()
    }
}

impl NanoKvmDriver {
    pub fn new(config: KvmConfig) -> Self {
        let http = build_kvm_http_client(
            config.allow_insecure_tls,
            NANOKVM_CONNECT_TIMEOUT,
            NANOKVM_REQUEST_TIMEOUT,
        );
        Self {
            config,
            http,
            session_cookie: Arc::new(Mutex::new(None)),
        }
    }

    fn base_url(&self) -> Result<Url, KvmError> {
        let raw = self.config.explicit_url.as_deref().ok_or_else(|| {
            KvmError::new(
                KVM_ERROR_KVM_NOT_CONFIGURED,
                "NanoKVM endpoint URL is not configured (set url in aikvm.json or IMCODES_KVM_URL)",
            )
        })?;
        validate_kvm_endpoint_url(
            raw,
            self.config.allow_non_loopback,
            &self.config.allowed_hosts,
        )
    }

    fn build_url(base: &Url, path: &str) -> Result<Url, KvmError> {
        let root = base.as_str().trim_end_matches('/');
        let rel = if path.starts_with('/') {
            path.to_string()
        } else {
            format!("/{path}")
        };
        Url::parse(&format!("{root}{rel}"))
            .map_err(|_| KvmError::new(KVM_ERROR_INVALID_URL, "Invalid NanoKVM endpoint path"))
    }

    async fn auth_headers(&self) -> HeaderMap {
        let mut headers = HeaderMap::new();
        if let Some(ref token) = self.config.auth_token {
            if let Ok(val) = HeaderValue::from_str(&format!("Bearer {token}")) {
                headers.insert(AUTHORIZATION, val);
            }
            if let Ok(val) = HeaderValue::from_str(&format!("nano-kvm-token={token}")) {
                headers.insert(COOKIE, val);
            }
        }
        let runtime_cookie = self.session_cookie.lock().await.clone();
        let cookie_opt = self.config.auth_cookie.as_deref().or(runtime_cookie.as_deref());
        if let Some(cookie) = cookie_opt {
            if let Ok(val) = HeaderValue::from_str(cookie) {
                headers.insert(COOKIE, val);
            }
        }
        headers
    }

    async fn try_login(&self, base: &Url) -> Result<bool, KvmError> {
        let (Some(user), Some(pass)) = (
            self.config.username.as_deref(),
            self.config.password.as_deref(),
        ) else {
            return Ok(false);
        };
        let url = Self::build_url(base, "/api/auth/login")?;
        let resp = self
            .http
            .post(url)
            .json(&json!({ "username": user, "password": pass }))
            .send()
            .await
            .map_err(|e| map_kvm_http_connect_error(&e, "NanoKVM login"))?;
        if resp.status() == StatusCode::UNAUTHORIZED || resp.status() == StatusCode::FORBIDDEN {
            return Err(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                "NanoKVM login rejected credentials",
            ));
        }
        let set_cookie = resp
            .headers()
            .get_all(reqwest::header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .filter_map(|s| s.split(';').next())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("; ");
        let body = read_bounded_json(resp, MAX_NANOKVM_JSON_BYTES, "NanoKVM login").await?;
        let code = body.get("code").and_then(|v| v.as_i64()).unwrap_or(0);
        if code != 0 {
            return Err(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                body.get("msg")
                    .and_then(|v| v.as_str())
                    .unwrap_or("NanoKVM login failed"),
            ));
        }
        if !set_cookie.is_empty() {
            *self.session_cookie.lock().await = Some(set_cookie);
            return Ok(true);
        }
        if let Some(tok) = body
            .get("data")
            .and_then(|d| d.get("token"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            *self.session_cookie.lock().await = Some(format!("nano-kvm-token={tok}"));
            return Ok(true);
        }
        Ok(false)
    }

    async fn request_json(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        ctx: &str,
    ) -> Result<Value, KvmError> {
        let base = self.base_url()?;
        for attempt in 0..2 {
            let url = Self::build_url(&base, path)?;
            let mut req = self.http.request(method.clone(), url).headers(self.auth_headers().await);
            if let Some(ref b) = body {
                req = req.json(b);
            }
            let resp = req
                .send()
                .await
                .map_err(|e| map_kvm_http_connect_error(&e, ctx))?;
            let status = resp.status();
            if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                if attempt == 0 && self.try_login(&base).await? {
                    continue;
                }
                return Err(KvmError::new(
                    KVM_ERROR_AUTH_FAILED,
                    format!("{ctx}: HTTP {} authentication required", status.as_u16()),
                ));
            }
            if !status.is_success() {
                return Err(map_kvm_http_status_error(status, "", ctx));
            }
            let parsed = read_bounded_json(resp, MAX_NANOKVM_JSON_BYTES, ctx).await?;
            if let Some(code) = parsed.get("code").and_then(|v| v.as_i64()) {
                if code == -2 {
                    if attempt == 0 && self.try_login(&base).await? {
                        continue;
                    }
                    return Err(KvmError::new(
                        KVM_ERROR_AUTH_FAILED,
                        format!("{ctx}: NanoKVM auth token missing or expired"),
                    ));
                }
                if code != 0 {
                    let msg = parsed
                        .get("msg")
                        .and_then(|v| v.as_str())
                        .unwrap_or("NanoKVM API returned error");
                    let err_code = if msg.to_ascii_lowercase().contains("non-otg")
                        || msg.to_ascii_lowercase().contains("not supported")
                    {
                        KVM_ERROR_MSD_UNAVAILABLE_NON_OTG
                    } else {
                        KVM_ERROR_HTTP_ERROR
                    };
                    return Err(KvmError::new(err_code, format!("{ctx}: {msg}")));
                }
            }
            return Ok(parsed);
        }
        Err(KvmError::new(
            KVM_ERROR_AUTH_FAILED,
            format!("{ctx}: NanoKVM authentication failed"),
        ))
    }

    fn failed_probe(err: KvmError, hint: Option<&str>) -> KvmProbeResult {
        let mut hints = Vec::new();
        if let Some(h) = hint {
            hints.push(h.to_string());
        }
        KvmProbeResult {
            available: false,
            backend: Some(KVM_BACKEND_NANOKVM.to_string()),
            diagnostic_error: Some(err.clone()),
            diagnostics: Some(KvmDiagnostics {
                backend: Some(KvmSubsystemDiagnostic {
                    status: KVM_DIAG_STATUS_ERROR.to_string(),
                    mode: Some(KVM_BACKEND_NANOKVM.to_string()),
                    code: Some(err.code.to_string()),
                    detail: Some(err.message),
                }),
                hints,
                ..Default::default()
            }),
            ..Default::default()
        }
    }

    fn scale_abs(val: i32) -> f64 {
        let clamped = val.clamp(KVM_LIMIT_HID_ABS_MIN, KVM_LIMIT_HID_ABS_MAX);
        (clamped - KVM_LIMIT_HID_ABS_MIN) as f64
            / (KVM_LIMIT_HID_ABS_MAX - KVM_LIMIT_HID_ABS_MIN) as f64
    }

    fn hid_payload_for_command(cmd: &KvmHidCommand) -> Result<Value, KvmError> {
        match cmd {
            KvmHidCommand::MouseMoveAbs { x, y } => Ok(json!({
                "type": "mouse_move_abs",
                "x": Self::scale_abs(*x),
                "y": Self::scale_abs(*y),
            })),
            KvmHidCommand::MouseMoveRel { dx, dy } => Ok(json!({
                "type": "mouse_move",
                "dx": (*dx).clamp(-127, 127),
                "dy": (*dy).clamp(-127, 127),
            })),
            KvmHidCommand::MouseButton { button, action } => {
                let btn = match button.trim().to_ascii_lowercase().as_str() {
                    KVM_MOUSE_BUTTON_LEFT | "primary" => "left",
                    KVM_MOUSE_BUTTON_RIGHT | "secondary" => "right",
                    KVM_MOUSE_BUTTON_MIDDLE => "middle",
                    other => {
                        return Err(KvmError::new(
                            KVM_ERROR_INVALID_REQUEST,
                            format!("Unsupported NanoKVM mouse button: {other}"),
                        ));
                    }
                };
                let state = match action {
                    KvmInputAction::Pressed => "pressed",
                    KvmInputAction::Released => "released",
                    KvmInputAction::Click => "click",
                };
                Ok(json!({ "type": "mouse_button", "button": btn, "state": state }))
            }
            KvmHidCommand::MouseWheel { delta_x, delta_y } => Ok(json!({
                "type": "mouse_wheel",
                "deltaX": (*delta_x).clamp(-127, 127),
                "deltaY": (*delta_y).clamp(-127, 127),
            })),
            KvmHidCommand::Key { key, action } => {
                let (keycode, mod_bit) = resolve_usb_hid_key(key)?;
                let state = match action {
                    KvmInputAction::Pressed => "pressed",
                    KvmInputAction::Released => "released",
                    KvmInputAction::Click => "click",
                };
                Ok(json!({
                    "type": "key",
                    "key": key,
                    "code": keycode,
                    "modifiers": mod_bit,
                    "state": state,
                }))
            }
            KvmHidCommand::TypeText { text } => {
                let mut events = Vec::new();
                for ch in text.chars() {
                    if let Some((key_name, need_shift)) = char_to_hid_key(ch) {
                        if let Ok((keycode, mod_bit)) = resolve_usb_hid_key(key_name) {
                            events.push(json!({
                                "code": keycode,
                                "modifiers": if need_shift { mod_bit | 0x02 } else { mod_bit },
                            }));
                        }
                    }
                }
                Ok(json!({ "type": "paste", "text": text, "events": events }))
            }
        }
    }
}

impl KvmDriver for NanoKvmDriver {
    fn driver_id(&self) -> &'static str {
        KVM_BACKEND_NANOKVM
    }

    fn backend_id(&self) -> String {
        KVM_BACKEND_NANOKVM.to_string()
    }

    fn has_explicit_configuration(&self) -> bool {
        self.config.driver.trim().eq_ignore_ascii_case(KVM_BACKEND_NANOKVM)
            || self.config.explicit_url.is_some()
    }

    fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
        Box::pin(async move {
            let info = match self
                .request_json(Method::GET, "/api/vm/info", None, "NanoKVM info probe")
                .await
            {
                Ok(v) => v,
                Err(err) => {
                    let hint = if err.code == KVM_ERROR_AUTH_FAILED {
                        Some(KVM_DIAG_HINT_AUTH_FAILED)
                    } else if err.code == super::KVM_ERROR_BACKEND_UNREACHABLE
                        || err.code == super::KVM_ERROR_TIMEOUT
                    {
                        Some(KVM_DIAG_HINT_BACKEND_UNREACHABLE)
                    } else {
                        None
                    };
                    return Self::failed_probe(err, hint);
                }
            };
            let data = info.get("data").unwrap_or(&info);
            let msd_supported = data
                .get("msd")
                .and_then(|v| v.as_bool())
                .or_else(|| data.get("storage").and_then(|v| v.as_bool()))
                .unwrap_or(true);
            let gpio_info = self
                .request_json(Method::GET, "/api/vm/gpio", None, "NanoKVM GPIO probe")
                .await
                .ok();
            let atx_supported = gpio_info.is_some();
            let mut hints = Vec::new();
            if !msd_supported {
                hints.push(KVM_DIAG_HINT_NON_OTG_MSD.to_string());
            }
            if !atx_supported {
                hints.push(KVM_DIAG_HINT_ATX_UNAVAILABLE.to_string());
            }
            KvmProbeResult {
                available: true,
                backend: Some(KVM_BACKEND_NANOKVM.to_string()),
                video_mjpeg: true,
                video_h264: false,
                hid: true,
                msd: msd_supported,
                msd_non_otg: !msd_supported,
                atx: atx_supported,
                diagnostic_error: None,
                diagnostics: Some(KvmDiagnostics {
                    video: Some(KvmSubsystemDiagnostic {
                        status: KVM_DIAG_STATUS_OK.to_string(),
                        mode: Some("http_mjpeg".to_string()),
                        code: None,
                        detail: None,
                    }),
                    hid: Some(KvmSubsystemDiagnostic {
                        status: KVM_DIAG_STATUS_OK.to_string(),
                        mode: Some("nanokvm_http".to_string()),
                        code: None,
                        detail: None,
                    }),
                    msd: Some(KvmSubsystemDiagnostic {
                        status: if msd_supported {
                            KVM_DIAG_STATUS_OK
                        } else {
                            KVM_DIAG_STATUS_UNAVAILABLE
                        }
                        .to_string(),
                        mode: Some(if msd_supported { "nanokvm_msd" } else { "non_otg" }.to_string()),
                        code: (!msd_supported).then(|| KVM_ERROR_MSD_UNAVAILABLE_NON_OTG.to_string()),
                        detail: None,
                    }),
                    atx: Some(KvmSubsystemDiagnostic {
                        status: if atx_supported {
                            KVM_DIAG_STATUS_OK
                        } else {
                            KVM_DIAG_STATUS_UNAVAILABLE
                        }
                        .to_string(),
                        mode: atx_supported.then(|| "nanokvm_gpio".to_string()),
                        code: (!atx_supported).then(|| KVM_ERROR_ATX_UNAVAILABLE.to_string()),
                        detail: None,
                    }),
                    backend: Some(KvmSubsystemDiagnostic {
                        status: KVM_DIAG_STATUS_OK.to_string(),
                        mode: Some(KVM_BACKEND_NANOKVM.to_string()),
                        code: None,
                        detail: data
                            .get("version")
                            .and_then(|v| v.as_str())
                            .map(str::to_string),
                    }),
                    hints,
                }),
            }
        })
    }

    fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
        Box::pin(async move {
            let base = self.base_url()?;
            for attempt in 0..2 {
                let url = Self::build_url(&base, "/api/vm/screen")?;
                let resp = self
                    .http
                    .get(url)
                    .headers(self.auth_headers().await)
                    .send()
                    .await
                    .map_err(|e| map_kvm_http_connect_error(&e, "NanoKVM snapshot"))?;
                let status = resp.status();
                if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                    if attempt == 0 && self.try_login(&base).await? {
                        continue;
                    }
                    return Err(KvmError::new(
                        KVM_ERROR_AUTH_FAILED,
                        "NanoKVM snapshot requires authentication",
                    ));
                }
                if !status.is_success() {
                    return Err(map_kvm_http_status_error(status, "", "NanoKVM snapshot"));
                }
                return KvmdCompatDriver::read_bounded_jpeg_response(resp).await;
            }
            Err(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                "NanoKVM snapshot authentication failed",
            ))
        })
    }

    fn start_stream(
        &self,
        frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
        stop_rx: watch::Receiver<bool>,
    ) -> BoxFuture<'_, Result<(), KvmError>> {
        Box::pin(async move {
            let base = self.base_url()?;
            let url = Self::build_url(&base, "/api/stream/mjpeg")?;
            let resp = self
                .http
                .get(url)
                .headers(self.auth_headers().await)
                .send()
                .await
                .map_err(|e| map_kvm_http_connect_error(&e, "NanoKVM MJPEG stream"))?;
            let status = resp.status();
            if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                return Err(KvmError::new(
                    KVM_ERROR_AUTH_FAILED,
                    "NanoKVM MJPEG stream requires authentication",
                ));
            }
            if !status.is_success() {
                return Err(map_kvm_http_status_error(status, "", "NanoKVM MJPEG stream"));
            }
            pump_mjpeg_response(resp, frame_tx, stop_rx).await;
            Ok(())
        })
    }

    fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
        Box::pin(async move {
            let payload = Self::hid_payload_for_command(&cmd)?;
            let _ = self
                .request_json(Method::POST, "/api/hid/event", Some(payload), "NanoKVM HID")
                .await?;
            Ok(())
        })
    }

    fn msd(&self, req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
        Box::pin(async move {
            match req.action.as_str() {
                KVM_MSD_ACTION_STATUS | KVM_MSD_ACTION_LIST => {
                    let raw = self
                        .request_json(Method::GET, "/api/storage/image", None, "NanoKVM MSD list")
                        .await?;
                    let data = raw.get("data").unwrap_or(&raw);
                    let files = data
                        .get("files")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                    let mounted = data
                        .get("mounted")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty());
                    Ok(json!({
                        "enabled": true,
                        "drive": {
                            "connected": mounted.is_some(),
                            "image": mounted,
                            "cdrom": req.mode.as_deref().unwrap_or(KVM_MSD_MODE_CDROM) == KVM_MSD_MODE_CDROM,
                        },
                        "storage": {
                            "images": files,
                        },
                    }))
                }
                KVM_MSD_ACTION_MOUNT => {
                    let Some(image) = req.image.as_deref().filter(|s| !s.trim().is_empty()) else {
                        return Err(KvmError::new(
                            KVM_ERROR_MSD_NOT_FOUND,
                            "MSD image name is required",
                        ));
                    };
                    let cdrom = req.mode.as_deref().unwrap_or(KVM_MSD_MODE_CDROM) == KVM_MSD_MODE_CDROM;
                    let raw = self
                        .request_json(
                            Method::POST,
                            "/api/storage/image/mount",
                            Some(json!({ "file": image, "cdrom": cdrom })),
                            "NanoKVM MSD mount",
                        )
                        .await?;
                    Ok(raw.get("data").cloned().unwrap_or(raw))
                }
                KVM_MSD_ACTION_UNMOUNT => {
                    let raw = self
                        .request_json(
                            Method::POST,
                            "/api/storage/image/mount",
                            Some(json!({ "file": "" })),
                            "NanoKVM MSD unmount",
                        )
                        .await?;
                    Ok(raw.get("data").cloned().unwrap_or(raw))
                }
                KVM_MSD_ACTION_UPLOAD_URL | KVM_MSD_ACTION_BIND | KVM_MSD_ACTION_REMOVE => Err(
                    KvmError::new(
                        KVM_ERROR_DRIVER_NOT_IMPLEMENTED,
                        format!("NanoKVM adapter does not support MSD action '{}'", req.action),
                    ),
                ),
                other => Err(KvmError::new(
                    KVM_ERROR_INVALID_REQUEST,
                    format!("Unsupported MSD action: {other}"),
                )),
            }
        })
    }

    fn atx(&self, action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
        Box::pin(async move {
            match action.as_str() {
                KVM_ATX_ACTION_STATUS => {
                    let raw = self
                        .request_json(Method::GET, "/api/vm/gpio", None, "NanoKVM ATX status")
                        .await?;
                    let data = raw.get("data").unwrap_or(&raw);
                    Ok(json!({
                        "enabled": true,
                        "leds": {
                            "power": data.get("pwr").and_then(|v| v.as_bool()),
                            "hdd": data.get("hdd").and_then(|v| v.as_bool()),
                        }
                    }))
                }
                KVM_ATX_ACTION_POWER | KVM_ATX_ACTION_POWER_LONG | KVM_ATX_ACTION_RESET => {
                    let (gpio_type, duration_ms) = match action.as_str() {
                        KVM_ATX_ACTION_POWER => ("power", NANOKVM_ATX_SHORT_MS),
                        KVM_ATX_ACTION_POWER_LONG => ("power", NANOKVM_ATX_LONG_MS),
                        KVM_ATX_ACTION_RESET => ("reset", NANOKVM_ATX_SHORT_MS),
                        _ => unreachable!(),
                    };
                    let raw = self
                        .request_json(
                            Method::POST,
                            "/api/vm/gpio",
                            Some(json!({ "type": gpio_type, "duration": duration_ms })),
                            "NanoKVM ATX action",
                        )
                        .await?;
                    Ok(raw.get("data").cloned().unwrap_or(json!({ "enabled": true })))
                }
                other => Err(KvmError::new(
                    KVM_ERROR_KVM_UNAVAILABLE,
                    format!("Unsupported NanoKVM ATX action: {other}"),
                )),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_mock_server(
        handler: impl Fn(&str, &str, &str, &str) -> (u16, &'static str, Vec<u8>) + Send + Sync + 'static,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handler = Arc::new(handler);
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let handler = Arc::clone(&handler);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let Ok(n) = sock.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let first_line = req.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("");
                    let path = parts.next().unwrap_or("");
                    let (headers, body) = req.split_once("\r\n\r\n").unwrap_or((&req, ""));
                    let (status, ctype, payload) = handler(method, path, headers, body);
                    let resp = format!(
                        "HTTP/1.1 {status} OK\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        payload.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.write_all(&payload).await;
                });
            }
        });
        (format!("http://{addr}"), task)
    }

    #[tokio::test]
    async fn nanokvm_mock_probe_auth_snapshot_hid_atx_and_msd() {
        let jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0xFF, 0xD9];
        let jpeg_clone = jpeg.clone();
        let (url, task) = spawn_mock_server(move |method, path, headers, _body| {
            let authed = headers.to_ascii_lowercase().contains("nano-kvm-token=tok-test");
            if !authed {
                return (401, "application/json", br#"{"code":-2,"msg":"unauthorized"}"#.to_vec());
            }
            match (method, path) {
                ("GET", "/api/vm/info") => (
                    200,
                    "application/json",
                    br#"{"code":0,"data":{"version":"2.2.0","msd":true}}"#.to_vec(),
                ),
                ("GET", "/api/vm/gpio") => (
                    200,
                    "application/json",
                    br#"{"code":0,"data":{"pwr":true,"hdd":false}}"#.to_vec(),
                ),
                ("POST", "/api/vm/gpio") => (200, "application/json", br#"{"code":0,"data":{"ok":true}}"#.to_vec()),
                ("GET", "/api/vm/screen") => (200, "image/jpeg", jpeg_clone.clone()),
                ("POST", "/api/hid/event") => (200, "application/json", br#"{"code":0}"#.to_vec()),
                ("GET", "/api/storage/image") => (
                    200,
                    "application/json",
                    br#"{"code":0,"data":{"files":["ubuntu.iso"],"mounted":""}}"#.to_vec(),
                ),
                ("POST", "/api/storage/image/mount") => (
                    200,
                    "application/json",
                    br#"{"code":0,"data":{"mounted":"ubuntu.iso"}}"#.to_vec(),
                ),
                _ => (404, "application/json", br#"{"code":-1,"msg":"not found"}"#.to_vec()),
            }
        })
        .await;

        // Unauthenticated fails closed with AUTH_FAILED
        let unauth = NanoKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_NANOKVM.to_string(),
            ..KvmConfig::with_explicit_url(&url)
        });
        let bad_probe = unauth.probe().await;
        assert!(!bad_probe.available);
        assert_eq!(bad_probe.diagnostic_error.unwrap().code, KVM_ERROR_AUTH_FAILED);

        // Authenticated succeeds cleanly
        let drv = NanoKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_NANOKVM.to_string(),
            auth_token: Some("tok-test".to_string()),
            ..KvmConfig::with_explicit_url(&url)
        });
        let probed = drv.probe().await;
        assert!(probed.available);
        assert_eq!(probed.backend.as_deref(), Some(KVM_BACKEND_NANOKVM));
        assert!(probed.msd && probed.atx && probed.hid && probed.video_mjpeg);

        let frame = drv.snapshot().await.unwrap();
        assert_eq!(frame.jpeg_bytes, jpeg);
        drv.send_hid(KvmHidCommand::Key {
            key: "Enter".to_string(),
            action: KvmInputAction::Click,
        })
        .await
        .unwrap();
        let atx_st = drv.atx(KVM_ATX_ACTION_STATUS.to_string()).await.unwrap();
        assert_eq!(atx_st["leds"]["power"], json!(true));
        drv.atx(KVM_ATX_ACTION_POWER.to_string()).await.unwrap();
        let msd_list = drv
            .msd(KvmMsdRequest {
                action: KVM_MSD_ACTION_LIST.to_string(),
                image: None,
                url: None,
                mode: None,
            })
            .await
            .unwrap();
        assert_eq!(msd_list["storage"]["images"], json!(["ubuntu.iso"]));
        drv.msd(KvmMsdRequest {
            action: KVM_MSD_ACTION_MOUNT.to_string(),
            image: Some("ubuntu.iso".to_string()),
            url: None,
            mode: Some(KVM_MSD_MODE_CDROM.to_string()),
        })
        .await
        .unwrap();
        assert_eq!(
            drv.msd(KvmMsdRequest {
                action: KVM_MSD_ACTION_UPLOAD_URL.to_string(),
                image: None,
                url: Some("https://example.com/a.iso".to_string()),
                mode: None,
            })
            .await
            .unwrap_err()
            .code,
            KVM_ERROR_DRIVER_NOT_IMPLEMENTED
        );
        task.abort();
    }

    #[tokio::test]
    async fn nanokvm_rejects_non_json_5xx_and_oversized_responses() {
        let (url, task) = spawn_mock_server(|_m, path, _h, _b| match path {
            "/api/vm/info" => (502, "text/html", b"<html>bad gateway</html>".to_vec()),
            _ => (200, "application/json", vec![b'x'; MAX_NANOKVM_JSON_BYTES + 16]),
        })
        .await;
        let drv = NanoKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_NANOKVM.to_string(),
            ..KvmConfig::with_explicit_url(&url)
        });
        let probe = drv.probe().await;
        assert!(!probe.available);
        assert_eq!(probe.diagnostic_error.unwrap().code, KVM_ERROR_HTTP_ERROR);
        task.abort();
    }
}
