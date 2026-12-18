use super::driver::{
    build_kvm_http_client, map_kvm_http_connect_error, map_kvm_http_status_error,
    read_bounded_json, validate_kvm_endpoint_url, KvmCapturedFrame, KvmConfig, KvmDiagnostics,
    KvmDriver, KvmHidCommand, KvmInputAction, KvmMsdRequest, KvmProbeResult,
    KvmSubsystemDiagnostic,
};
use super::kvmd_driver::KvmdCompatDriver;
use super::one_kvm_v2::resolve_usb_hid_key;
use super::video::pump_mjpeg_response;
use super::{
    KvmError, KVM_ATX_ACTION_POWER, KVM_ATX_ACTION_POWER_LONG, KVM_ATX_ACTION_RESET,
    KVM_ATX_ACTION_STATUS, KVM_BACKEND_JETKVM, KVM_DIAG_HINT_AUTH_FAILED,
    KVM_DIAG_HINT_BACKEND_UNREACHABLE, KVM_DIAG_HINT_NO_SIGNAL_EDID,
    KVM_DIAG_HINT_WEBRTC_SESSION_REQUIRED, KVM_DIAG_STATUS_ERROR, KVM_DIAG_STATUS_OK,
    KVM_DIAG_STATUS_UNAVAILABLE, KVM_DIAG_STATUS_WARNING, KVM_ERROR_ATX_UNAVAILABLE,
    KVM_ERROR_AUTH_FAILED, KVM_ERROR_DRIVER_NOT_IMPLEMENTED, KVM_ERROR_HTTP_ERROR,
    KVM_ERROR_INVALID_REQUEST, KVM_ERROR_INVALID_URL, KVM_ERROR_KVM_NOT_CONFIGURED,
    KVM_ERROR_MSD_NOT_FOUND, KVM_ERROR_NO_SIGNAL, KVM_ERROR_TIMEOUT,
    KVM_ERROR_WEBRTC_SESSION_REQUIRED, KVM_LIMIT_HID_ABS_MAX, KVM_LIMIT_HID_ABS_MIN,
    KVM_MOUSE_BUTTON_LEFT, KVM_MOUSE_BUTTON_MIDDLE, KVM_MOUSE_BUTTON_RIGHT, KVM_MSD_ACTION_BIND,
    KVM_MSD_ACTION_LIST, KVM_MSD_ACTION_MOUNT, KVM_MSD_ACTION_REMOVE, KVM_MSD_ACTION_STATUS,
    KVM_MSD_ACTION_UNMOUNT, KVM_MSD_ACTION_UPLOAD_URL, KVM_MSD_MODE_CDROM,
};
use futures_util::future::BoxFuture;
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, COOKIE};
use reqwest::{Client, Method, StatusCode};
use serde_json::{json, Value};
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch, Mutex};
use url::Url;

const MAX_JETKVM_JSON_BYTES: usize = 1024 * 1024;
const JETKVM_CONNECT_TIMEOUT: Duration = Duration::from_millis(2_000);
const JETKVM_REQUEST_TIMEOUT: Duration = Duration::from_millis(5_000);

pub struct JetKvmDriver {
    config: KvmConfig,
    http: Client,
    session_cookie: Arc<Mutex<Option<String>>>,
    rpc_id: AtomicU64,
}

impl fmt::Debug for JetKvmDriver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("JetKvmDriver")
            .field("config", &self.config)
            .finish()
    }
}

impl JetKvmDriver {
    pub fn new(config: KvmConfig) -> Self {
        let http = build_kvm_http_client(
            config.allow_insecure_tls,
            JETKVM_CONNECT_TIMEOUT,
            JETKVM_REQUEST_TIMEOUT,
        );
        Self {
            config,
            http,
            session_cookie: Arc::new(Mutex::new(None)),
            rpc_id: AtomicU64::new(1),
        }
    }

    fn base_url(&self) -> Result<Url, KvmError> {
        let raw = self.config.explicit_url.as_deref().ok_or_else(|| {
            KvmError::new(
                KVM_ERROR_KVM_NOT_CONFIGURED,
                "JetKVM endpoint URL is not configured (set url in aikvm.json or IMCODES_KVM_URL)",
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
            .map_err(|_| KvmError::new(KVM_ERROR_INVALID_URL, "Invalid JetKVM endpoint path"))
    }

    async fn auth_headers(&self) -> HeaderMap {
        let mut headers = HeaderMap::new();
        if let Some(ref token) = self.config.auth_token {
            if let Ok(val) = HeaderValue::from_str(&format!("Bearer {token}")) {
                headers.insert(AUTHORIZATION, val);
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
        let Some(pass) = self.config.password.as_deref() else {
            return Ok(false);
        };
        let url = Self::build_url(base, "/auth/login-local")?;
        let resp = self
            .http
            .post(url)
            .json(&json!({ "password": pass }))
            .send()
            .await
            .map_err(|e| map_kvm_http_connect_error(&e, "JetKVM login"))?;
        if resp.status() == StatusCode::UNAUTHORIZED || resp.status() == StatusCode::FORBIDDEN {
            return Err(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                "JetKVM login rejected credentials",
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
        if !resp.status().is_success() {
            return Err(map_kvm_http_status_error(resp.status(), "", "JetKVM login"));
        }
        if !set_cookie.is_empty() {
            *self.session_cookie.lock().await = Some(set_cookie);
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
            return read_bounded_json(resp, MAX_JETKVM_JSON_BYTES, ctx).await;
        }
        Err(KvmError::new(
            KVM_ERROR_AUTH_FAILED,
            format!("{ctx}: JetKVM authentication failed"),
        ))
    }

    async fn json_rpc(&self, method: &str, params: Value) -> Result<Value, KvmError> {
        let id = self.rpc_id.fetch_add(1, Ordering::Relaxed);
        let req_body = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let raw = match self
            .request_json(Method::POST, "/api/rpc", Some(req_body), "JetKVM JSON-RPC")
            .await
        {
            Ok(v) => v,
            Err(err) if err.code == KVM_ERROR_HTTP_ERROR && (err.message.contains("404") || err.message.contains("405")) => {
                return Err(KvmError::new(
                    KVM_ERROR_WEBRTC_SESSION_REQUIRED,
                    format!(
                        "JetKVM firmware requires an active WebRTC DataChannel session for '{method}' (HTTP JSON-RPC endpoint unavailable)"
                    ),
                ));
            }
            Err(err) => return Err(err),
        };
        if let Some(rpc_err) = raw.get("error") {
            let msg = rpc_err
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("JetKVM JSON-RPC error");
            let code = if msg.to_ascii_lowercase().contains("webrtc") {
                KVM_ERROR_WEBRTC_SESSION_REQUIRED
            } else {
                KVM_ERROR_HTTP_ERROR
            };
            return Err(KvmError::new(code, format!("JetKVM RPC '{method}': {msg}")));
        }
        Ok(raw.get("result").cloned().unwrap_or(Value::Null))
    }

    fn scale_abs_u16(coord: i32) -> u16 {
        let clamped = coord.clamp(KVM_LIMIT_HID_ABS_MIN, KVM_LIMIT_HID_ABS_MAX);
        let norm = (clamped - KVM_LIMIT_HID_ABS_MIN) as f64
            / (KVM_LIMIT_HID_ABS_MAX - KVM_LIMIT_HID_ABS_MIN) as f64;
        (norm * 32_767.0).round().clamp(0.0, 32_767.0) as u16
    }

    fn failed_probe(err: KvmError, hint: Option<&str>) -> KvmProbeResult {
        let mut hints = Vec::new();
        if let Some(h) = hint {
            hints.push(h.to_string());
        }
        KvmProbeResult {
            available: false,
            backend: Some(KVM_BACKEND_JETKVM.to_string()),
            diagnostic_error: Some(err.clone()),
            diagnostics: Some(KvmDiagnostics {
                backend: Some(KvmSubsystemDiagnostic {
                    status: KVM_DIAG_STATUS_ERROR.to_string(),
                    mode: Some(KVM_BACKEND_JETKVM.to_string()),
                    code: Some(err.code.to_string()),
                    detail: Some(err.message),
                }),
                hints,
                ..Default::default()
            }),
            ..Default::default()
        }
    }
}

impl KvmDriver for JetKvmDriver {
    fn driver_id(&self) -> &'static str {
        KVM_BACKEND_JETKVM
    }

    fn backend_id(&self) -> String {
        KVM_BACKEND_JETKVM.to_string()
    }

    fn has_explicit_configuration(&self) -> bool {
        self.config.driver.trim().eq_ignore_ascii_case(KVM_BACKEND_JETKVM)
            || self.config.explicit_url.is_some()
    }

    fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
        Box::pin(async move {
            let status = match self
                .request_json(Method::GET, "/device/status", None, "JetKVM status probe")
                .await
            {
                Ok(v) => v,
                Err(err) => {
                    let hint = if err.code == KVM_ERROR_AUTH_FAILED {
                        Some(KVM_DIAG_HINT_AUTH_FAILED)
                    } else if err.code == super::KVM_ERROR_BACKEND_UNREACHABLE
                        || err.code == KVM_ERROR_TIMEOUT
                    {
                        Some(KVM_DIAG_HINT_BACKEND_UNREACHABLE)
                    } else {
                        None
                    };
                    return Self::failed_probe(err, hint);
                }
            };

            let webrtc_only = status
                .get("webrtcOnly")
                .and_then(|v| v.as_bool())
                .or_else(|| status.get("transport").and_then(|v| v.as_str()).map(|s| s.eq_ignore_ascii_case("webrtc")))
                .unwrap_or(false);
            let mjpeg_supported = status
                .get("mjpeg")
                .and_then(|v| v.as_bool())
                .unwrap_or(!webrtc_only);
            let video_ready = status
                .get("videoReady")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let atx_supported = status
                .get("atx")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let msd_supported = status
                .get("msd")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);

            let mut hints = Vec::new();
            let video_diag = if !video_ready {
                hints.push(KVM_DIAG_HINT_NO_SIGNAL_EDID.to_string());
                KvmSubsystemDiagnostic {
                    status: KVM_DIAG_STATUS_WARNING.to_string(),
                    mode: Some(if webrtc_only { "webrtc" } else { "http_mjpeg" }.to_string()),
                    code: Some(KVM_ERROR_NO_SIGNAL.to_string()),
                    detail: Some("JetKVM reports no active HDMI video signal".to_string()),
                }
            } else if webrtc_only && !mjpeg_supported {
                hints.push(KVM_DIAG_HINT_WEBRTC_SESSION_REQUIRED.to_string());
                KvmSubsystemDiagnostic {
                    status: KVM_DIAG_STATUS_WARNING.to_string(),
                    mode: Some("webrtc_only".to_string()),
                    code: Some(KVM_ERROR_WEBRTC_SESSION_REQUIRED.to_string()),
                    detail: Some("JetKVM firmware requires a WebRTC media session".to_string()),
                }
            } else {
                KvmSubsystemDiagnostic {
                    status: KVM_DIAG_STATUS_OK.to_string(),
                    mode: Some("http_mjpeg".to_string()),
                    code: None,
                    detail: None,
                }
            };

            KvmProbeResult {
                available: true,
                backend: Some(KVM_BACKEND_JETKVM.to_string()),
                video_mjpeg: mjpeg_supported && video_ready,
                video_h264: false,
                hid: true,
                msd: msd_supported,
                msd_non_otg: !msd_supported,
                atx: atx_supported,
                diagnostic_error: None,
                diagnostics: Some(KvmDiagnostics {
                    video: Some(video_diag),
                    hid: Some(KvmSubsystemDiagnostic {
                        status: if webrtc_only {
                            KVM_DIAG_STATUS_WARNING
                        } else {
                            KVM_DIAG_STATUS_OK
                        }
                        .to_string(),
                        mode: Some(if webrtc_only { "webrtc_datachannel" } else { "json_rpc" }.to_string()),
                        code: webrtc_only.then(|| KVM_ERROR_WEBRTC_SESSION_REQUIRED.to_string()),
                        detail: None,
                    }),
                    msd: Some(KvmSubsystemDiagnostic {
                        status: if msd_supported {
                            KVM_DIAG_STATUS_OK
                        } else {
                            KVM_DIAG_STATUS_UNAVAILABLE
                        }
                        .to_string(),
                        mode: msd_supported.then(|| "json_rpc".to_string()),
                        code: (!msd_supported).then(|| super::KVM_ERROR_MSD_UNAVAILABLE_NON_OTG.to_string()),
                        detail: None,
                    }),
                    atx: Some(KvmSubsystemDiagnostic {
                        status: if atx_supported {
                            KVM_DIAG_STATUS_OK
                        } else {
                            KVM_DIAG_STATUS_UNAVAILABLE
                        }
                        .to_string(),
                        mode: atx_supported.then(|| "json_rpc".to_string()),
                        code: (!atx_supported).then(|| KVM_ERROR_ATX_UNAVAILABLE.to_string()),
                        detail: None,
                    }),
                    backend: Some(KvmSubsystemDiagnostic {
                        status: KVM_DIAG_STATUS_OK.to_string(),
                        mode: Some(KVM_BACKEND_JETKVM.to_string()),
                        code: None,
                        detail: status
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
                let url = Self::build_url(&base, "/api/snapshot")?;
                let resp = self
                    .http
                    .get(url)
                    .headers(self.auth_headers().await)
                    .send()
                    .await
                    .map_err(|e| map_kvm_http_connect_error(&e, "JetKVM snapshot"))?;
                let status = resp.status();
                if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                    if attempt == 0 && self.try_login(&base).await? {
                        continue;
                    }
                    return Err(KvmError::new(
                        KVM_ERROR_AUTH_FAILED,
                        "JetKVM snapshot requires authentication",
                    ));
                }
                if status == StatusCode::NOT_FOUND || status == StatusCode::METHOD_NOT_ALLOWED {
                    return Err(KvmError::new(
                        KVM_ERROR_WEBRTC_SESSION_REQUIRED,
                        "JetKVM firmware only serves video over WebRTC session (HTTP snapshot unavailable)",
                    ));
                }
                if !status.is_success() {
                    return Err(map_kvm_http_status_error(status, "", "JetKVM snapshot"));
                }
                return KvmdCompatDriver::read_bounded_jpeg_response(resp).await;
            }
            Err(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                "JetKVM snapshot authentication failed",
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
                .map_err(|e| map_kvm_http_connect_error(&e, "JetKVM stream"))?;
            let status = resp.status();
            if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                return Err(KvmError::new(
                    KVM_ERROR_AUTH_FAILED,
                    "JetKVM stream requires authentication",
                ));
            }
            if status == StatusCode::NOT_FOUND || status == StatusCode::METHOD_NOT_ALLOWED {
                return Err(KvmError::new(
                    KVM_ERROR_WEBRTC_SESSION_REQUIRED,
                    "JetKVM firmware requires a WebRTC media session (HTTP MJPEG endpoint unavailable)",
                ));
            }
            if !status.is_success() {
                return Err(map_kvm_http_status_error(status, "", "JetKVM stream"));
            }
            pump_mjpeg_response(resp, frame_tx, stop_rx).await;
            Ok(())
        })
    }

    fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
        Box::pin(async move {
            match cmd {
                KvmHidCommand::MouseMoveAbs { x, y } => {
                    self.json_rpc(
                        "absMouseReport",
                        json!({
                            "x": Self::scale_abs_u16(x),
                            "y": Self::scale_abs_u16(y),
                            "buttons": 0,
                        }),
                    )
                    .await?;
                }
                KvmHidCommand::MouseMoveRel { dx, dy } => {
                    self.json_rpc(
                        "relMouseReport",
                        json!({
                            "dx": dx.clamp(-127, 127),
                            "dy": dy.clamp(-127, 127),
                            "buttons": 0,
                        }),
                    )
                    .await?;
                }
                KvmHidCommand::MouseButton { button, action } => {
                    let btn = match button.trim().to_ascii_lowercase().as_str() {
                        KVM_MOUSE_BUTTON_LEFT | "primary" => 1u8,
                        KVM_MOUSE_BUTTON_RIGHT | "secondary" => 2u8,
                        KVM_MOUSE_BUTTON_MIDDLE => 4u8,
                        other => {
                            return Err(KvmError::new(
                                KVM_ERROR_INVALID_REQUEST,
                                format!("Unsupported JetKVM mouse button: {other}"),
                            ));
                        }
                    };
                    let buttons = match action {
                        KvmInputAction::Pressed | KvmInputAction::Click => btn,
                        KvmInputAction::Released => 0,
                    };
                    self.json_rpc("relMouseReport", json!({ "dx": 0, "dy": 0, "buttons": buttons }))
                        .await?;
                    if action == KvmInputAction::Click {
                        self.json_rpc("relMouseReport", json!({ "dx": 0, "dy": 0, "buttons": 0 }))
                            .await?;
                    }
                }
                KvmHidCommand::MouseWheel { delta_x: _, delta_y } => {
                    self.json_rpc("wheelReport", json!({ "wheelY": delta_y.clamp(-127, 127) }))
                        .await?;
                }
                KvmHidCommand::Key { key, action } => {
                    let (keycode, mod_bit) = resolve_usb_hid_key(&key)?;
                    let keys = if action == KvmInputAction::Released {
                        vec![]
                    } else {
                        vec![keycode]
                    };
                    let modifier = if action == KvmInputAction::Released { 0 } else { mod_bit };
                    self.json_rpc("keyboardReport", json!({ "modifier": modifier, "keys": keys }))
                        .await?;
                    if action == KvmInputAction::Click {
                        self.json_rpc("keyboardReport", json!({ "modifier": 0, "keys": [] }))
                            .await?;
                    }
                }
                KvmHidCommand::TypeText { text } => {
                    self.json_rpc("typeText", json!({ "text": text })).await?;
                }
            }
            Ok(())
        })
    }

    fn msd(&self, req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
        Box::pin(async move {
            match req.action.as_str() {
                KVM_MSD_ACTION_STATUS | KVM_MSD_ACTION_LIST => {
                    self.json_rpc("getVirtualMediaState", json!({})).await
                }
                KVM_MSD_ACTION_MOUNT => {
                    let Some(image) = req.image.as_deref().filter(|s| !s.trim().is_empty()) else {
                        return Err(KvmError::new(
                            KVM_ERROR_MSD_NOT_FOUND,
                            "MSD image name is required",
                        ));
                    };
                    let mode = req.mode.as_deref().unwrap_or(KVM_MSD_MODE_CDROM);
                    self.json_rpc("mountImage", json!({ "filename": image, "mode": mode }))
                        .await
                }
                KVM_MSD_ACTION_BIND | KVM_MSD_ACTION_UPLOAD_URL => {
                    let Some(url) = req.url.as_deref().filter(|s| !s.trim().is_empty()) else {
                        return Err(KvmError::new(KVM_ERROR_INVALID_URL, "MSD URL is required"));
                    };
                    let mode = req.mode.as_deref().unwrap_or(KVM_MSD_MODE_CDROM);
                    self.json_rpc("mountWithHTTP", json!({ "url": url, "mode": mode }))
                        .await
                }
                KVM_MSD_ACTION_UNMOUNT => self.json_rpc("unmountImage", json!({})).await,
                KVM_MSD_ACTION_REMOVE => Err(KvmError::new(
                    KVM_ERROR_DRIVER_NOT_IMPLEMENTED,
                    "JetKVM adapter does not support MSD image deletion over JSON-RPC",
                )),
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
                KVM_ATX_ACTION_STATUS => self.json_rpc("getATXState", json!({})).await,
                KVM_ATX_ACTION_POWER | KVM_ATX_ACTION_POWER_LONG | KVM_ATX_ACTION_RESET => {
                    let rpc_action = match action.as_str() {
                        KVM_ATX_ACTION_POWER => "power-short",
                        KVM_ATX_ACTION_POWER_LONG => "power-long",
                        KVM_ATX_ACTION_RESET => "reset",
                        _ => unreachable!(),
                    };
                    self.json_rpc("setATXPowerAction", json!({ "action": rpc_action }))
                        .await
                }
                other => Err(KvmError::new(
                    KVM_ERROR_INVALID_REQUEST,
                    format!("Unsupported JetKVM ATX action: {other}"),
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
    async fn jetkvm_mock_webrtc_only_returns_structured_diagnostic_and_fails_closed() {
        let (url, task) = spawn_mock_server(|method, path, headers, _body| {
            if !headers.to_ascii_lowercase().contains("authorization: bearer jk-tok") {
                return (401, "application/json", br#"{"error":"unauthorized"}"#.to_vec());
            }
            match (method, path) {
                ("GET", "/device/status") => (
                    200,
                    "application/json",
                    br#"{"version":"0.4.2","webrtcOnly":true,"videoReady":true,"atx":true,"msd":true}"#.to_vec(),
                ),
                ("GET", "/api/snapshot") | ("POST", "/api/rpc") => {
                    (404, "application/json", br#"{"error":"not found"}"#.to_vec())
                }
                _ => (404, "application/json", br#"{"error":"not found"}"#.to_vec()),
            }
        })
        .await;

        let drv = JetKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_JETKVM.to_string(),
            auth_token: Some("jk-tok".to_string()),
            ..KvmConfig::with_explicit_url(&url)
        });
        let probed = drv.probe().await;
        assert!(probed.available);
        assert!(!probed.video_mjpeg);
        assert!(probed
            .diagnostics
            .as_ref()
            .unwrap()
            .hints
            .contains(&KVM_DIAG_HINT_WEBRTC_SESSION_REQUIRED.to_string()));
        assert_eq!(
            drv.snapshot().await.unwrap_err().code,
            KVM_ERROR_WEBRTC_SESSION_REQUIRED
        );
        assert_eq!(
            drv.send_hid(KvmHidCommand::MouseMoveRel { dx: 5, dy: 5 })
                .await
                .unwrap_err()
                .code,
            KVM_ERROR_WEBRTC_SESSION_REQUIRED
        );
        task.abort();
    }

    #[tokio::test]
    async fn jetkvm_mock_json_rpc_hid_atx_msd_and_no_signal_hint() {
        let (url, task) = spawn_mock_server(|method, path, _h, body| match (method, path) {
            ("GET", "/device/status") => (
                200,
                "application/json",
                br#"{"version":"0.4.5","webrtcOnly":false,"videoReady":false,"mjpeg":true}"#.to_vec(),
            ),
            ("POST", "/api/rpc") => {
                if body.contains("getATXState") {
                    (200, "application/json", br#"{"jsonrpc":"2.0","id":1,"result":{"enabled":true,"leds":{"power":false,"hdd":false}}}"#.to_vec())
                } else if body.contains("getVirtualMediaState") {
                    (200, "application/json", br#"{"jsonrpc":"2.0","id":1,"result":{"enabled":true,"connected":false}}"#.to_vec())
                } else {
                    (200, "application/json", br#"{"jsonrpc":"2.0","id":1,"result":{"ok":true}}"#.to_vec())
                }
            }
            _ => (404, "application/json", br#"{"error":"not found"}"#.to_vec()),
        })
        .await;
        let drv = JetKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_JETKVM.to_string(),
            ..KvmConfig::with_explicit_url(&url)
        });
        let probed = drv.probe().await;
        assert!(probed.available);
        assert!(probed
            .diagnostics
            .as_ref()
            .unwrap()
            .hints
            .contains(&KVM_DIAG_HINT_NO_SIGNAL_EDID.to_string()));
        drv.send_hid(KvmHidCommand::MouseMoveAbs { x: 0, y: 0 })
            .await
            .unwrap();
        let atx = drv.atx(KVM_ATX_ACTION_STATUS.to_string()).await.unwrap();
        assert_eq!(atx["enabled"], json!(true));
        drv.atx(KVM_ATX_ACTION_POWER.to_string()).await.unwrap();
        let msd = drv
            .msd(KvmMsdRequest {
                action: KVM_MSD_ACTION_STATUS.to_string(),
                image: None,
                url: None,
                mode: None,
            })
            .await
            .unwrap();
        assert_eq!(msd["enabled"], json!(true));
        assert_eq!(
            drv.msd(KvmMsdRequest {
                action: KVM_MSD_ACTION_REMOVE.to_string(),
                image: Some("a.iso".to_string()),
                url: None,
                mode: None,
            })
            .await
            .unwrap_err()
            .code,
            KVM_ERROR_DRIVER_NOT_IMPLEMENTED
        );
        task.abort();
    }
}
