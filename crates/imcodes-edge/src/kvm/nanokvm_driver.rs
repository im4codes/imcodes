use super::driver::{
    build_kvm_http_client, build_kvm_stream_http_client, map_kvm_http_connect_error,
    map_kvm_http_status_error, read_bounded_json, validate_kvm_endpoint_url, KvmCapturedFrame,
    KvmConfig, KvmDiagnostics, KvmDriver, KvmHidCommand, KvmMsdRequest, KvmProbeResult,
    KvmSubsystemDiagnostic,
};
use super::video::{pump_mjpeg_response_with_idle_timeout, read_first_mjpeg_frame};
use super::{
    KvmError, KVM_ATX_ACTION_POWER, KVM_ATX_ACTION_POWER_LONG, KVM_ATX_ACTION_RESET,
    KVM_ATX_ACTION_STATUS, KVM_BACKEND_NANOKVM, KVM_DIAG_HINT_AUTH_FAILED,
    KVM_DIAG_HINT_ATX_UNAVAILABLE, KVM_DIAG_HINT_BACKEND_UNREACHABLE, KVM_DIAG_HINT_NO_SIGNAL_EDID,
    KVM_DIAG_HINT_NON_OTG_MSD, KVM_DIAG_STATUS_ERROR, KVM_DIAG_STATUS_OK,
    KVM_DIAG_STATUS_UNAVAILABLE, KVM_DIAG_STATUS_WARNING, KVM_ERROR_ATX_UNAVAILABLE,
    KVM_ERROR_AUTH_FAILED, KVM_ERROR_DRIVER_NOT_IMPLEMENTED, KVM_ERROR_HID_UNAVAILABLE,
    KVM_ERROR_HTTP_ERROR, KVM_ERROR_INVALID_REQUEST, KVM_ERROR_INVALID_URL,
    KVM_ERROR_KVM_NOT_CONFIGURED, KVM_ERROR_KVM_UNAVAILABLE, KVM_ERROR_MSD_NOT_FOUND,
    KVM_ERROR_MSD_UNAVAILABLE_NON_OTG, KVM_ERROR_NO_SIGNAL, KVM_MSD_ACTION_BIND,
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
const NANOKVM_STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(10);
const NANOKVM_SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(5);
const NANOKVM_ATX_SHORT_MS: u64 = 500;
const NANOKVM_ATX_LONG_MS: u64 = 8_000;
const NANOKVM_ATX_LONG_REQUEST_TIMEOUT: Duration = Duration::from_secs(12);

/// Sipeed NanoKVM driver adhering strictly to verified upstream HTTP contracts:
/// - `GET /api/vm/info` (envelope `{ code: 0, data: { ips | mdns | image | application | ... } }`)
/// - `GET /api/stream/mjpeg` (bounded MJPEG stream; snapshot takes first frame via `read_first_mjpeg_frame`)
/// - `GET /api/storage/image` (`data.files`) + `GET /api/storage/image/mounted` (`data.file`) + `POST /api/storage/image/mount`
/// - `GET/POST /api/vm/gpio` (long press waits for 8s pulse completion with dedicated 12s timeout)
/// - `POST /api/hid/paste` (`TypeText`) and `POST /api/hid/reset`; interactive key/mouse requires `/api/ws`
///   and fails closed with `driver_not_implemented` rather than hitting a nonexistent HTTP route.
pub struct NanoKvmDriver {
    config: KvmConfig,
    http: Client,
    stream_http: Client,
    session_cookie: Arc<Mutex<Option<String>>>,
    stream_idle_timeout: Duration,
    atx_long_timeout: Duration,
    atx_long_duration_ms: u64,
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
        let stream_http = build_kvm_stream_http_client(
            config.allow_insecure_tls,
            NANOKVM_CONNECT_TIMEOUT,
            NANOKVM_STREAM_IDLE_TIMEOUT,
        );
        Self {
            config,
            http,
            stream_http,
            session_cookie: Arc::new(Mutex::new(None)),
            stream_idle_timeout: NANOKVM_STREAM_IDLE_TIMEOUT,
            atx_long_timeout: NANOKVM_ATX_LONG_REQUEST_TIMEOUT,
            atx_long_duration_ms: NANOKVM_ATX_LONG_MS,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_test_timeouts(
        mut self,
        stream_idle_timeout: Duration,
        atx_long_timeout: Duration,
        atx_long_duration_ms: u64,
    ) -> Self {
        self.stream_idle_timeout = stream_idle_timeout;
        self.stream_http = build_kvm_stream_http_client(
            self.config.allow_insecure_tls,
            NANOKVM_CONNECT_TIMEOUT,
            stream_idle_timeout,
        );
        self.atx_long_timeout = atx_long_timeout;
        self.atx_long_duration_ms = atx_long_duration_ms;
        self
    }

    fn base_url(&self) -> Result<Url, KvmError> {
        let raw = self.config.explicit_url.as_deref().ok_or_else(|| {
            KvmError::new(
                KVM_ERROR_KVM_NOT_CONFIGURED,
                "NanoKVM endpoint URL is not configured",
            )
        })?;
        validate_kvm_endpoint_url(
            raw,
            self.config.allow_non_loopback,
            &self.config.allowed_hosts,
        )
    }

    fn endpoint(&self, base: &Url, path: &str) -> Result<Url, KvmError> {
        base.join(path)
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
            return headers;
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
        let url = self.endpoint(base, "/api/auth/login")?;
        let resp = self
            .http
            .post(url)
            .json(&json!({ "username": user, "password": pass }))
            .send()
            .await
            .map_err(|e| map_kvm_http_connect_error(&e, "NanoKVM login"))?;
        let status = resp.status();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                "NanoKVM login rejected credentials",
            ));
        }
        if !status.is_success() {
            return Err(map_kvm_http_status_error(status, "", "NanoKVM login"));
        }
        let set_cookie = resp
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .and_then(|v| v.to_str().ok())
            .and_then(|raw| raw.split(';').next())
            .map(str::to_string);
        let body = read_bounded_json(resp, MAX_NANOKVM_JSON_BYTES, "NanoKVM login").await?;
        let token = body
            .get("data")
            .and_then(|d| d.get("token"))
            .and_then(|t| t.as_str())
            .map(|t| format!("nano-kvm-token={t}"));
        if let Some(code) = body.get("code").and_then(|v| v.as_i64()) {
            if code != 0 {
                return Err(KvmError::new(
                    KVM_ERROR_AUTH_FAILED,
                    body.get("msg")
                        .and_then(|m| m.as_str())
                        .unwrap_or("NanoKVM login failed"),
                ));
            }
        }
        if let Some(cookie) = set_cookie.or(token) {
            *self.session_cookie.lock().await = Some(cookie);
            return Ok(true);
        }
        Err(KvmError::new(
            KVM_ERROR_AUTH_FAILED,
            "NanoKVM login succeeded without session token or cookie",
        ))
    }

    async fn request_json_with_timeout(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        ctx: &str,
        timeout_override: Option<Duration>,
    ) -> Result<Value, KvmError> {
        let base = self.base_url()?;
        let url = self.endpoint(&base, path)?;
        let mut attempted_login = false;
        loop {
            let headers = self.auth_headers().await;
            let mut req = self.http.request(method.clone(), url.clone()).headers(headers);
            if let Some(timeout) = timeout_override {
                req = req.timeout(timeout);
            }
            if let Some(ref b) = body {
                req = req.json(b);
            }
            let resp = req
                .send()
                .await
                .map_err(|e| map_kvm_http_connect_error(&e, ctx))?;
            let status = resp.status();
            if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                if !attempted_login && self.try_login(&base).await? {
                    attempted_login = true;
                    continue;
                }
                return Err(KvmError::new(
                    KVM_ERROR_AUTH_FAILED,
                    format!("{ctx} requires authentication (HTTP {})", status.as_u16()),
                ));
            }
            if !status.is_success() {
                return Err(map_kvm_http_status_error(status, "", ctx));
            }
            let parsed = read_bounded_json(resp, MAX_NANOKVM_JSON_BYTES, ctx).await?;
            let Some(code) = parsed.get("code").and_then(|v| v.as_i64()) else {
                return Err(KvmError::new(
                    KVM_ERROR_HTTP_ERROR,
                    format!("{ctx} returned unexpected JSON without NanoKVM envelope code"),
                ));
            };
            if code != 0 {
                let msg = parsed
                    .get("msg")
                    .and_then(|v| v.as_str())
                    .unwrap_or("NanoKVM API returned error");
                let err_code = if code == 401 || code == -1 && msg.to_ascii_lowercase().contains("auth") {
                    KVM_ERROR_AUTH_FAILED
                } else {
                    KVM_ERROR_HTTP_ERROR
                };
                return Err(KvmError::new(err_code, format!("{ctx}: {msg}")));
            }
            return Ok(parsed.get("data").cloned().unwrap_or(Value::Null));
        }
    }

    async fn request_json(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        ctx: &str,
    ) -> Result<Value, KvmError> {
        self.request_json_with_timeout(method, path, body, ctx, None)
            .await
    }

    async fn open_mjpeg_stream(&self, ctx: &str) -> Result<reqwest::Response, KvmError> {
        let base = self.base_url()?;
        let url = self.endpoint(&base, "/api/stream/mjpeg")?;
        let mut attempted_login = false;
        loop {
            let resp = self
                .stream_http
                .get(url.clone())
                .headers(self.auth_headers().await)
                .send()
                .await
                .map_err(|e| map_kvm_http_connect_error(&e, ctx))?;
            let status = resp.status();
            if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                if !attempted_login && self.try_login(&base).await? {
                    attempted_login = true;
                    continue;
                }
                return Err(KvmError::new(
                    KVM_ERROR_AUTH_FAILED,
                    format!("{ctx} requires authentication (HTTP {})", status.as_u16()),
                ));
            }
            if !status.is_success() {
                return Err(map_kvm_http_status_error(status, "", ctx));
            }
            return Ok(resp);
        }
    }

    fn is_valid_vm_info(data: &Value) -> bool {
        let Some(obj) = data.as_object() else {
            return false;
        };
        // Require at least one real NanoKVM /api/vm/info metadata field; reject bare `{}`.
        [
            "ips",
            "mdns",
            "image",
            "application",
            "version",
            "hdmi",
            "video",
            "hid",
            "msd",
        ]
        .iter()
        .any(|k| obj.contains_key(*k))
    }

    fn normalize_image_name(raw: &str) -> String {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return String::new();
        }
        trimmed
            .rsplit('/')
            .next()
            .unwrap_or(trimmed)
            .to_string()
    }

    async fn read_msd_state(&self) -> Result<Value, KvmError> {
        let list_data = self
            .request_json(Method::GET, "/api/storage/image", None, "NanoKVM MSD list")
            .await?;
        let Some(files) = list_data.get("files").and_then(|v| v.as_array()) else {
            return Err(KvmError::new(
                KVM_ERROR_HTTP_ERROR,
                "NanoKVM MSD list missing data.files array",
            ));
        };
        let mounted_data = self
            .request_json(
                Method::GET,
                "/api/storage/image/mounted",
                None,
                "NanoKVM MSD mounted",
            )
            .await?;
        let Some(mounted_obj) = mounted_data.as_object() else {
            return Err(KvmError::new(
                KVM_ERROR_HTTP_ERROR,
                "NanoKVM MSD mounted returned non-object data",
            ));
        };
        let raw_file = mounted_obj
            .get("file")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let active_name = Self::normalize_image_name(raw_file);
        let connected = !active_name.is_empty();
        let cdrom = mounted_obj
            .get("cdrom")
            .and_then(|v| v.as_bool())
            .unwrap_or_else(|| active_name.to_ascii_lowercase().ends_with(".iso"));
        let images: Vec<Value> = files
            .iter()
            .filter_map(|v| v.as_str())
            .map(Self::normalize_image_name)
            .filter(|n| !n.is_empty())
            .map(|name| json!({ "name": name }))
            .collect();
        Ok(json!({
            "enabled": true,
            "mode": if cdrom { "cdrom" } else { "flash" },
            "drive": {
                "connected": connected,
                "image": if connected { json!(active_name) } else { Value::Null },
                "cdrom": cdrom,
            },
            "storage": {
                "images": images,
            },
        }))
    }

    fn unavailable_probe(&self, err: KvmError) -> KvmProbeResult {
        let mut hints = Vec::new();
        if err.code == KVM_ERROR_AUTH_FAILED {
            hints.push(KVM_DIAG_HINT_AUTH_FAILED.to_string());
        } else {
            hints.push(KVM_DIAG_HINT_BACKEND_UNREACHABLE.to_string());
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

    /// Returns true if a probe result positively identified a NanoKVM endpoint (e.g. ready or auth required).
    pub(crate) fn is_positive_identification(probe: &KvmProbeResult) -> bool {
        if probe.available && probe.backend.as_deref() == Some(KVM_BACKEND_NANOKVM) {
            return true;
        }
        probe.backend.as_deref() == Some(KVM_BACKEND_NANOKVM)
            && probe
                .diagnostic_error
                .as_ref()
                .is_some_and(|e| e.code == KVM_ERROR_AUTH_FAILED)
    }

    fn parse_gpio_leds(gpio_data: &Value) -> Option<(Option<bool>, Option<bool>)> {
        let obj = gpio_data.as_object()?;
        if !(obj.contains_key("pwr") || obj.contains_key("hdd") || obj.contains_key("power")) {
            return None;
        }
        let power = obj
            .get("pwr")
            .or_else(|| obj.get("power"))
            .and_then(|v| v.as_bool());
        let hdd = obj.get("hdd").and_then(|v| v.as_bool());
        Some((power, hdd))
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
            let data = match self
                .request_json(Method::GET, "/api/vm/info", None, "NanoKVM probe")
                .await
            {
                Ok(v) => v,
                Err(err) => return self.unavailable_probe(err),
            };
            if !Self::is_valid_vm_info(&data) {
                return KvmProbeResult {
                    available: false,
                    backend: Some(KVM_BACKEND_NANOKVM.to_string()),
                    diagnostic_error: Some(KvmError::new(
                        KVM_ERROR_HTTP_ERROR,
                        "NanoKVM /api/vm/info missing expected firmware metadata",
                    )),
                    diagnostics: Some(KvmDiagnostics {
                        backend: Some(KvmSubsystemDiagnostic {
                            status: KVM_DIAG_STATUS_ERROR.to_string(),
                            mode: Some(KVM_BACKEND_NANOKVM.to_string()),
                            code: Some(KVM_ERROR_HTTP_ERROR.to_string()),
                            detail: Some("Unrecognized /api/vm/info payload shape".to_string()),
                        }),
                        hints: vec![KVM_DIAG_HINT_BACKEND_UNREACHABLE.to_string()],
                        ..Default::default()
                    }),
                    ..Default::default()
                };
            }

            let mut hints = Vec::new();
            let explicit_no_signal = data.get("hdmi").and_then(|v| v.as_bool()) == Some(false)
                || data.get("video").and_then(|v| v.as_bool()) == Some(false);
            let video_mjpeg = !explicit_no_signal;
            let video_diag = if explicit_no_signal {
                hints.push(KVM_DIAG_HINT_NO_SIGNAL_EDID.to_string());
                KvmSubsystemDiagnostic {
                    status: KVM_DIAG_STATUS_WARNING.to_string(),
                    mode: Some("http_mjpeg".to_string()),
                    code: Some(KVM_ERROR_NO_SIGNAL.to_string()),
                    detail: Some("NanoKVM reports no active HDMI signal".to_string()),
                }
            } else {
                KvmSubsystemDiagnostic {
                    status: KVM_DIAG_STATUS_OK.to_string(),
                    mode: Some("http_mjpeg".to_string()),
                    code: None,
                    detail: None,
                }
            };

            // NanoKVM upstream HTTP API exposes /api/hid/paste & /api/hid/reset; interactive
            // key/mouse requires WebSocket /api/ws, so do NOT advertise unimplemented HTTP HID.
            let hid_diag = KvmSubsystemDiagnostic {
                status: KVM_DIAG_STATUS_WARNING.to_string(),
                mode: Some("nanokvm_paste_only".to_string()),
                code: Some(KVM_ERROR_DRIVER_NOT_IMPLEMENTED.to_string()),
                detail: Some(
                    "HTTP paste/reset supported; interactive key/mouse requires NanoKVM /api/ws"
                        .to_string(),
                ),
            };

            let msd_supported = self.read_msd_state().await.is_ok();
            if !msd_supported {
                hints.push(KVM_DIAG_HINT_NON_OTG_MSD.to_string());
            }

            let atx_supported = match self
                .request_json(Method::GET, "/api/vm/gpio", None, "NanoKVM GPIO probe")
                .await
            {
                Ok(v) => Self::parse_gpio_leds(&v).is_some(),
                Err(_) => false,
            };
            if !atx_supported {
                hints.push(KVM_DIAG_HINT_ATX_UNAVAILABLE.to_string());
            }

            let version = data
                .get("application")
                .or_else(|| data.get("version"))
                .and_then(|v| v.as_str())
                .map(str::to_string);

            KvmProbeResult {
                available: true,
                backend: Some(KVM_BACKEND_NANOKVM.to_string()),
                video_mjpeg,
                video_h264: false,
                hid: false,
                msd: msd_supported,
                msd_non_otg: !msd_supported,
                atx: atx_supported,
                diagnostic_error: None,
                diagnostics: Some(KvmDiagnostics {
                    video: Some(video_diag),
                    hid: Some(hid_diag),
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
                        detail: version,
                    }),
                    hints,
                }),
            }
        })
    }

    fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
        Box::pin(async move {
            // Upstream NanoKVM has no GET /api/vm/screen; capture the first JPEG frame
            // from /api/stream/mjpeg with bounded frame size and timeout, then drop the stream.
            let resp = self.open_mjpeg_stream("NanoKVM snapshot").await?;
            read_first_mjpeg_frame(resp, NANOKVM_SNAPSHOT_TIMEOUT).await
        })
    }

    fn start_stream(
        &self,
        frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
        stop_rx: watch::Receiver<bool>,
    ) -> BoxFuture<'_, Result<(), KvmError>> {
        Box::pin(async move {
            let resp = self.open_mjpeg_stream("NanoKVM MJPEG stream").await?;
            pump_mjpeg_response_with_idle_timeout(
                resp,
                frame_tx,
                stop_rx,
                Some(self.stream_idle_timeout),
            )
            .await;
            Ok(())
        })
    }

    fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
        Box::pin(async move {
            match cmd {
                KvmHidCommand::TypeText { text } => {
                    let _ = self
                        .request_json(
                            Method::POST,
                            "/api/hid/paste",
                            Some(json!({ "content": text })),
                            "NanoKVM HID paste",
                        )
                        .await?;
                    Ok(())
                }
                _ => Err(KvmError::new(
                    KVM_ERROR_DRIVER_NOT_IMPLEMENTED,
                    "NanoKVM HTTP API does not support POST /api/hid/event; interactive key/mouse requires WebSocket /api/ws",
                )),
            }
        })
    }

    fn msd(&self, req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
        Box::pin(async move {
            match req.action.as_str() {
                KVM_MSD_ACTION_STATUS | KVM_MSD_ACTION_LIST => self.read_msd_state().await,
                KVM_MSD_ACTION_MOUNT => {
                    let image = req
                        .image
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            KvmError::new(KVM_ERROR_MSD_NOT_FOUND, "MSD image name is required")
                        })?;
                    let cdrom = req.mode.as_deref() == Some(KVM_MSD_MODE_CDROM);
                    let file = if image.starts_with('/') {
                        image.to_string()
                    } else {
                        format!("/data/{image}")
                    };
                    let _ = self
                        .request_json(
                            Method::POST,
                            "/api/storage/image/mount",
                            Some(json!({ "file": file, "cdrom": cdrom })),
                            "NanoKVM MSD mount",
                        )
                        .await?;
                    // Read back authoritative mounted state and image list.
                    self.read_msd_state().await
                }
                KVM_MSD_ACTION_UNMOUNT => {
                    let _ = self
                        .request_json(
                            Method::POST,
                            "/api/storage/image/mount",
                            Some(json!({ "file": "", "cdrom": false })),
                            "NanoKVM MSD unmount",
                        )
                        .await?;
                    self.read_msd_state().await
                }
                KVM_MSD_ACTION_UPLOAD_URL | KVM_MSD_ACTION_BIND | KVM_MSD_ACTION_REMOVE => {
                    Err(KvmError::new(
                        KVM_ERROR_DRIVER_NOT_IMPLEMENTED,
                        format!(
                            "NanoKVM HTTP adapter does not support MSD action '{}'",
                            req.action
                        ),
                    ))
                }
                other => Err(KvmError::new(
                    KVM_ERROR_INVALID_REQUEST,
                    format!("Unsupported MSD action: {other}"),
                )),
            }
        })
    }

    fn atx(&self, action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
        Box::pin(async move {
            let (gpio_type, duration_ms, timeout_override) = match action.as_str() {
                KVM_ATX_ACTION_STATUS => {
                    let data = self
                        .request_json(Method::GET, "/api/vm/gpio", None, "NanoKVM ATX status")
                        .await?;
                    let Some((power, hdd)) = Self::parse_gpio_leds(&data) else {
                        return Err(KvmError::new(
                            KVM_ERROR_ATX_UNAVAILABLE,
                            "NanoKVM GPIO status missing pwr/hdd fields",
                        ));
                    };
                    return Ok(json!({
                        "enabled": true,
                        "leds": { "power": power, "hdd": hdd },
                    }));
                }
                KVM_ATX_ACTION_POWER => ("power", NANOKVM_ATX_SHORT_MS, None),
                KVM_ATX_ACTION_POWER_LONG => (
                    "power",
                    self.atx_long_duration_ms,
                    Some(self.atx_long_timeout),
                ),
                KVM_ATX_ACTION_RESET => ("reset", NANOKVM_ATX_SHORT_MS, None),
                other => {
                    return Err(KvmError::new(
                        KVM_ERROR_INVALID_REQUEST,
                        format!("Unsupported ATX action: {other}"),
                    ));
                }
            };
            let _ = self
                .request_json_with_timeout(
                    Method::POST,
                    "/api/vm/gpio",
                    Some(json!({ "type": gpio_type, "duration": duration_ms })),
                    "NanoKVM ATX action",
                    timeout_override,
                )
                .await?;
            Ok(json!({ "enabled": true, "action": action }))
        })
    }
}

#[allow(dead_code)]
fn _keep_unused_hid_error_import() -> &'static str {
    KVM_ERROR_HID_UNAVAILABLE
}

#[allow(dead_code)]
fn _keep_unused_unavailable_import() -> &'static str {
    KVM_ERROR_KVM_UNAVAILABLE
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn read_http_request(stream: &mut tokio::net::TcpStream) -> (String, String, String, String) {
        let mut buf = Vec::with_capacity(4096);
        let mut tmp = [0u8; 1024];
        let header_end = loop {
            let n = stream.read(&mut tmp).await.unwrap();
            if n == 0 {
                break None;
            }
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break Some(pos + 4);
            }
        };
        let Some(end) = header_end else {
            return (String::new(), String::new(), String::new(), String::new());
        };
        let header_str = String::from_utf8_lossy(&buf[..end]).to_string();
        let mut lines = header_str.lines();
        let req_line = lines.next().unwrap_or("");
        let mut parts = req_line.split_whitespace();
        let method = parts.next().unwrap_or("").to_string();
        let path = parts.next().unwrap_or("").to_string();
        let mut content_len = 0usize;
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                if k.eq_ignore_ascii_case("content-length") {
                    content_len = v.trim().parse().unwrap_or(0);
                }
            }
        }
        while buf.len() < end + content_len {
            let n = stream.read(&mut tmp).await.unwrap();
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        let body = String::from_utf8_lossy(&buf[end..buf.len().min(end + content_len)]).to_string();
        (method, path, header_str, body)
    }

    #[tokio::test]
    async fn nanokvm_upstream_contract_probe_mjpeg_snapshot_paste_msd_readback_and_atx_long() {
        let mounted = Arc::new(Mutex::new(String::new()));
        let mounted_cdrom = Arc::new(Mutex::new(false));
        let seen_requests = Arc::new(Mutex::new(Vec::<(String, String, String)>::new()));
        let req_count = Arc::new(AtomicUsize::new(0));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let mounted_srv = Arc::clone(&mounted);
        let cdrom_srv = Arc::clone(&mounted_cdrom);
        let seen_srv = Arc::clone(&seen_requests);
        let count_srv = Arc::clone(&req_count);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mounted = Arc::clone(&mounted_srv);
                let cdrom = Arc::clone(&cdrom_srv);
                let seen = Arc::clone(&seen_srv);
                let count = Arc::clone(&count_srv);
                tokio::spawn(async move {
                    let (method, path, headers, body) = read_http_request(&mut stream).await;
                    if method.is_empty() {
                        return;
                    }
                    count.fetch_add(1, Ordering::Relaxed);
                    seen.lock().await.push((method.clone(), path.clone(), body.clone()));
                    let authed = headers.contains("nano-kvm-token=secret-tok");

                    if path == "/api/auth/login" && method == "POST" {
                        let resp_body = r#"{"code":0,"msg":"success","data":{"token":"secret-tok"}}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: nano-kvm-token=secret-tok; Path=/\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            resp_body.len(),
                            resp_body
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        return;
                    }
                    if !authed {
                        let resp = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(resp.as_bytes()).await;
                        return;
                    }
                    match (method.as_str(), path.as_str()) {
                        ("GET", "/api/vm/info") => {
                            let resp_body = r#"{"code":0,"msg":"success","data":{"ips":["10.0.0.2"],"mdns":"kvm.local","application":"2.2.0"}}"#;
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                resp_body.len(),
                                resp_body
                            );
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("GET", "/api/vm/gpio") => {
                            let resp_body = r#"{"code":0,"msg":"success","data":{"pwr":true,"hdd":false}}"#;
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                resp_body.len(),
                                resp_body
                            );
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("POST", "/api/vm/gpio") => {
                            let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                            if let Some(ms) = parsed.get("duration").and_then(|v| v.as_u64()) {
                                tokio::time::sleep(Duration::from_millis(ms)).await;
                            }
                            let resp_body = r#"{"code":0,"msg":"success","data":null}"#;
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                resp_body.len(),
                                resp_body
                            );
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("GET", "/api/storage/image") => {
                            let resp_body = r#"{"code":0,"msg":"success","data":{"files":["/data/debian.iso","/data/tools.img"]}}"#;
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                resp_body.len(),
                                resp_body
                            );
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("GET", "/api/storage/image/mounted") => {
                            let f = mounted.lock().await.clone();
                            let c = *cdrom.lock().await;
                            let resp_body = json!({"code":0,"msg":"success","data":{"file":f,"cdrom":c}}).to_string();
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                resp_body.len(),
                                resp_body
                            );
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("POST", "/api/storage/image/mount") => {
                            let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                            *mounted.lock().await = parsed
                                .get("file")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            *cdrom.lock().await = parsed
                                .get("cdrom")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false);
                            let resp_body = r#"{"code":0,"msg":"success","data":null}"#;
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                resp_body.len(),
                                resp_body
                            );
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("POST", "/api/hid/paste") => {
                            let resp_body = r#"{"code":0,"msg":"success","data":null}"#;
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                resp_body.len(),
                                resp_body
                            );
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("GET", "/api/stream/mjpeg") => {
                            let hdr = "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=frame\r\nConnection: close\r\n\r\n";
                            let _ = stream.write_all(hdr.as_bytes()).await;
                            let jpeg = [0xffu8, 0xd8, 0xff, 0xd9];
                            for _ in 0..4 {
                                let part = format!("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n", jpeg.len());
                                if stream.write_all(part.as_bytes()).await.is_err() {
                                    break;
                                }
                                if stream.write_all(&jpeg).await.is_err() {
                                    break;
                                }
                                if stream.write_all(b"\r\n").await.is_err() {
                                    break;
                                }
                                tokio::time::sleep(Duration::from_millis(80)).await;
                            }
                        }
                        _ => {
                            let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                    }
                });
            }
        });

        let cfg = KvmConfig {
            driver: KVM_BACKEND_NANOKVM.to_string(),
            explicit_url: Some(format!("http://{addr}")),
            username: Some("admin".to_string()),
            password: Some("pw".to_string()),
            auto_discover: false,
            ..KvmConfig::default()
        };
        let driver = NanoKvmDriver::new(cfg).with_test_timeouts(
            Duration::from_secs(2),
            Duration::from_secs(10),
            6_000,
        );

        let probed = driver.probe().await;
        assert!(probed.available);
        assert_eq!(probed.backend.as_deref(), Some(KVM_BACKEND_NANOKVM));
        assert!(probed.video_mjpeg);
        assert!(!probed.hid, "must not fake interactive HTTP HID support");
        assert!(probed.msd);
        assert!(probed.atx);

        // Snapshot fetches first frame from /api/stream/mjpeg (NOT GET /api/vm/screen)
        let snap = driver.snapshot().await.unwrap();
        assert_eq!(snap.jpeg_bytes, vec![0xff, 0xd8, 0xff, 0xd9]);

        // HID paste works; fake POST /api/hid/event never exists
        driver
            .send_hid(KvmHidCommand::TypeText {
                text: "hello".to_string(),
            })
            .await
            .unwrap();
        let key_err = driver
            .send_hid(KvmHidCommand::Key {
                key: "Enter".to_string(),
                action: super::super::driver::KvmInputAction::Click,
            })
            .await
            .unwrap_err();
        assert_eq!(key_err.code, KVM_ERROR_DRIVER_NOT_IMPLEMENTED);

        // MSD mount reads back authoritative mounted state
        let mounted_st = driver
            .msd(KvmMsdRequest {
                action: KVM_MSD_ACTION_MOUNT.to_string(),
                image: Some("debian.iso".to_string()),
                url: None,
                mode: Some(KVM_MSD_MODE_CDROM.to_string()),
            })
            .await
            .unwrap();
        assert_eq!(mounted_st["drive"]["connected"], json!(true));
        assert_eq!(mounted_st["drive"]["image"], json!("debian.iso"));
        assert_eq!(mounted_st["drive"]["cdrom"], json!(true));
        assert_eq!(mounted_st["storage"]["images"].as_array().unwrap().len(), 2);

        let unmounted_st = driver
            .msd(KvmMsdRequest {
                action: KVM_MSD_ACTION_UNMOUNT.to_string(),
                image: None,
                url: None,
                mode: None,
            })
            .await
            .unwrap();
        assert_eq!(unmounted_st["drive"]["connected"], json!(false));

        // ATX long-press > 5s succeeds with dedicated per-request timeout!
        let atx_res = driver.atx(KVM_ATX_ACTION_POWER_LONG.to_string()).await.unwrap();
        assert_eq!(atx_res["enabled"], json!(true));

        let seen = seen_requests.lock().await;
        assert!(!seen.iter().any(|(_, p, _)| p == "/api/vm/screen"));
        assert!(!seen.iter().any(|(_, p, _)| p == "/api/hid/event"));
        assert!(seen.iter().any(|(m, p, _)| m == "POST" && p == "/api/hid/paste"));
        assert!(seen.iter().any(|(m, p, _)| m == "GET" && p == "/api/storage/image/mounted"));

        server.abort();
    }

    #[tokio::test]
    async fn nanokvm_rejects_empty_info_non_json_oversized_200_auth_failure_and_streams_past_5s() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let mode = Arc::new(Mutex::new("empty_info"));
        let mode_srv = Arc::clone(&mode);

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mode = Arc::clone(&mode_srv);
                tokio::spawn(async move {
                    let (_method, path, _headers, _body) = read_http_request(&mut stream).await;
                    let cur = *mode.lock().await;
                    match (cur, path.as_str()) {
                        ("empty_info", "/api/vm/info") => {
                            let body = r#"{"code":0,"msg":"success","data":{}}"#;
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("non_json", _) => {
                            let body = "<html>not json</html>";
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("oversized", _) => {
                            let body = format!("{{\"code\":0,\"data\":{{\"pad\":\"{}\"}}}}", "x".repeat(MAX_NANOKVM_JSON_BYTES + 1024));
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("unauth", _) => {
                            let resp = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("5xx", _) => {
                            let resp = "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("stream_long", "/api/stream/mjpeg") => {
                            let hdr = "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=frame\r\nConnection: close\r\n\r\n";
                            let _ = stream.write_all(hdr.as_bytes()).await;
                            let jpeg = [0xffu8, 0xd8, 0xff, 0xd9];
                            // Emit frames over 5.6 seconds (must NOT hit the 5s short-request timeout!)
                            for _ in 0..8 {
                                let part = format!("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n", jpeg.len());
                                if stream.write_all(part.as_bytes()).await.is_err()
                                    || stream.write_all(&jpeg).await.is_err()
                                    || stream.write_all(b"\r\n").await.is_err()
                                {
                                    break;
                                }
                                tokio::time::sleep(Duration::from_millis(800)).await;
                            }
                        }
                        ("stream_silent", "/api/stream/mjpeg") => {
                            let hdr = "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=frame\r\nConnection: close\r\n\r\n";
                            let _ = stream.write_all(hdr.as_bytes()).await;
                            tokio::time::sleep(Duration::from_secs(5)).await;
                        }
                        _ => {
                            let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                    }
                });
            }
        });

        let driver = NanoKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_NANOKVM.to_string(),
            explicit_url: Some(format!("http://{addr}")),
            auto_discover: false,
            ..KvmConfig::default()
        })
        .with_test_timeouts(Duration::from_millis(1_500), Duration::from_secs(12), 8_000);

        // Empty {} vm/info must fail closed
        *mode.lock().await = "empty_info";
        assert!(!driver.probe().await.available);

        // 200 non-JSON
        *mode.lock().await = "non_json";
        assert_eq!(driver.probe().await.diagnostic_error.unwrap().code, KVM_ERROR_HTTP_ERROR);

        // 200 oversized JSON (actually reaches size limit branch!)
        *mode.lock().await = "oversized";
        let ov_err = driver.probe().await.diagnostic_error.unwrap();
        assert_eq!(ov_err.code, KVM_ERROR_HTTP_ERROR);
        assert!(ov_err.message.contains("exceeds"), "unexpected err: {}", ov_err.message);

        // 401 auth failure
        *mode.lock().await = "unauth";
        assert_eq!(driver.probe().await.diagnostic_error.unwrap().code, KVM_ERROR_AUTH_FAILED);

        // 502 server error
        *mode.lock().await = "5xx";
        assert_eq!(driver.probe().await.diagnostic_error.unwrap().code, KVM_ERROR_HTTP_ERROR);

        // Continuous stream crossing 5s survives!
        *mode.lock().await = "stream_long";
        let (tx, mut rx) = mpsc::channel(16);
        let (stop_tx, stop_rx) = watch::channel(false);
        let handle = tokio::spawn({
            let drv = NanoKvmDriver::new(KvmConfig {
                driver: KVM_BACKEND_NANOKVM.to_string(),
                explicit_url: Some(format!("http://{addr}")),
                auto_discover: false,
                ..KvmConfig::default()
            })
            .with_test_timeouts(Duration::from_secs(3), Duration::from_secs(12), 8_000);
            async move { drv.start_stream(tx, stop_rx).await }
        });
        let start = tokio::time::Instant::now();
        let mut received = 0usize;
        while let Some(item) = rx.recv().await {
            if item.is_ok() {
                received += 1;
            } else {
                panic!("stream erred before completion: {item:?}");
            }
        }
        assert!(received >= 7, "expected >=7 frames over 5s+, got {received}");
        assert!(start.elapsed() >= Duration::from_millis(5_200));
        let _ = stop_tx.send(true);
        handle.await.unwrap().unwrap();

        // Silent stream hits idle read timeout!
        *mode.lock().await = "stream_silent";
        let (tx2, mut rx2) = mpsc::channel(4);
        let (_stop_tx2, stop_rx2) = watch::channel(false);
        let _ = driver.start_stream(tx2, stop_rx2).await;
        let err_item = rx2.recv().await.unwrap().unwrap_err();
        assert_eq!(err_item.code, super::super::KVM_ERROR_TIMEOUT);

        server.abort();
    }
}
