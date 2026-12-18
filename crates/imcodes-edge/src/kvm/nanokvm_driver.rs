use super::driver::{
    build_kvm_http_client, build_kvm_stream_http_client, map_kvm_http_connect_error,
    map_kvm_http_status_error, read_bounded_json, validate_kvm_endpoint_url, KvmCapturedFrame,
    KvmConfig, KvmDiagnostics, KvmDriver, KvmHidCommand, KvmInputAction, KvmMsdRequest,
    KvmProbeResult, KvmSubsystemDiagnostic,
};
use super::one_kvm_v2::{build_ws_url, insecure_ws_connector, resolve_usb_hid_key};
use super::v4l2_hid_driver::{mouse_button_hid_bit, HidKeyboardState, HidMouseState};
use super::video::{pump_mjpeg_response_with_idle_timeout, read_first_mjpeg_frame};
use super::{
    KvmError, KVM_ATX_ACTION_POWER, KVM_ATX_ACTION_POWER_LONG, KVM_ATX_ACTION_RESET,
    KVM_ATX_ACTION_STATUS, KVM_BACKEND_NANOKVM, KVM_DIAG_HINT_AUTH_FAILED,
    KVM_DIAG_HINT_ATX_UNAVAILABLE, KVM_DIAG_HINT_BACKEND_UNREACHABLE, KVM_DIAG_HINT_NO_SIGNAL_EDID,
    KVM_DIAG_HINT_NON_OTG_MSD, KVM_DIAG_STATUS_ERROR, KVM_DIAG_STATUS_OK,
    KVM_DIAG_STATUS_UNAVAILABLE, KVM_DIAG_STATUS_WARNING, KVM_ERROR_ATX_UNAVAILABLE,
    KVM_ERROR_AUTH_FAILED, KVM_ERROR_BACKEND_UNREACHABLE, KVM_ERROR_DRIVER_NOT_IMPLEMENTED,
    KVM_ERROR_HID_UNAVAILABLE, KVM_ERROR_HTTP_ERROR, KVM_ERROR_INVALID_REQUEST,
    KVM_ERROR_INVALID_URL, KVM_ERROR_KVM_NOT_CONFIGURED, KVM_ERROR_MSD_NOT_FOUND,
    KVM_ERROR_MSD_UNAVAILABLE_NON_OTG, KVM_ERROR_NO_SIGNAL, KVM_ERROR_TIMEOUT,
    KVM_LIMIT_HID_ABS_MAX, KVM_LIMIT_HID_ABS_MIN, KVM_MSD_ACTION_BIND, KVM_MSD_ACTION_LIST,
    KVM_MSD_ACTION_MOUNT, KVM_MSD_ACTION_REMOVE, KVM_MSD_ACTION_STATUS, KVM_MSD_ACTION_UNMOUNT,
    KVM_MSD_ACTION_UPLOAD_URL, KVM_MSD_MODE_CDROM,
};
use futures_util::future::BoxFuture;
use futures_util::{SinkExt, StreamExt};
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, COOKIE};
use reqwest::{Client, Method, StatusCode};
use serde_json::{json, Value};
use std::fmt;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch, Mutex};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{
    AUTHORIZATION as WS_AUTHORIZATION, COOKIE as WS_COOKIE,
};
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::connect_async_tls_with_config;
use url::Url;

const MAX_NANOKVM_JSON_BYTES: usize = 1024 * 1024;
const NANOKVM_CONNECT_TIMEOUT: Duration = Duration::from_millis(2_000);
const NANOKVM_REQUEST_TIMEOUT: Duration = Duration::from_millis(5_000);
const NANOKVM_WS_CONNECT_TIMEOUT: Duration = Duration::from_millis(2_500);
const NANOKVM_STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(10);
const NANOKVM_SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(5);
const NANOKVM_ATX_SHORT_MS: u64 = 500;
const NANOKVM_ATX_LONG_MS: u64 = 8_000;
const NANOKVM_ATX_LONG_REQUEST_TIMEOUT: Duration = Duration::from_secs(12);

type NanoKvmWsSink = futures_util::stream::SplitSink<
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    Message,
>;

#[derive(Default)]
struct NanoKvmHidState {
    ws: Option<NanoKvmWsSink>,
    kbd: HidKeyboardState,
    mouse: HidMouseState,
}

/// Sipeed NanoKVM driver adhering strictly to verified upstream HTTP + WebSocket contracts:
/// - `GET /api/vm/info` (envelope `{ code: 0, data: { ips | mdns | image | application | ... } }`)
/// - `GET /api/stream/mjpeg` (bounded MJPEG stream; snapshot takes first frame via `read_first_mjpeg_frame`)
/// - `GET /api/storage/image` (`data.files`) + `GET /api/storage/image/mounted` (`data.file`) +
///   `GET /api/storage/cdrom` (`data.cdrom` integer `0`/`1`) + `POST /api/storage/image/mount`
/// - `GET/POST /api/vm/gpio` (long press waits for 8s pulse completion with dedicated 12s timeout)
/// - Authenticated WebSocket `/api/ws` for interactive keyboard/mouse HID + `POST /api/hid/paste` for `TypeText`.
pub struct NanoKvmDriver {
    config: KvmConfig,
    http: Client,
    stream_http: Client,
    session_cookie: Arc<Mutex<Option<String>>>,
    hid_state: Arc<Mutex<NanoKvmHidState>>,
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
            hid_state: Arc::new(Mutex::new(NanoKvmHidState::default())),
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

    async fn auth_cookie_header_value(&self) -> Option<String> {
        if let Some(ref token) = self.config.auth_token {
            return Some(format!("nano-kvm-token={token}"));
        }
        let runtime_cookie = self.session_cookie.lock().await.clone();
        self.config
            .auth_cookie
            .as_deref()
            .or(runtime_cookie.as_deref())
            .map(str::to_string)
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
        if let Some(cookie) = self.auth_cookie_header_value().await {
            if let Ok(val) = HeaderValue::from_str(&cookie) {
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

    async fn connect_hid_ws_once(&self, base: &Url) -> Result<NanoKvmWsSink, KvmError> {
        let ws_url = build_ws_url(base, "/api/ws")?;
        let mut req = ws_url.as_str().into_client_request().map_err(|_| {
            KvmError::new(KVM_ERROR_INVALID_URL, "Invalid NanoKVM WebSocket request")
        })?;
        if let Some(ref token) = self.config.auth_token {
            if let Ok(val) = format!("Bearer {token}").parse() {
                req.headers_mut().insert(WS_AUTHORIZATION, val);
            }
        }
        if let Some(cookie) = self.auth_cookie_header_value().await {
            if let Ok(val) = cookie.parse() {
                req.headers_mut().insert(WS_COOKIE, val);
            }
        }
        let connector = if self.config.allow_insecure_tls && ws_url.scheme() == "wss" {
            Some(insecure_ws_connector())
        } else {
            None
        };
        let (ws_stream, _) = tokio::time::timeout(
            NANOKVM_WS_CONNECT_TIMEOUT,
            connect_async_tls_with_config(req, None, false, connector),
        )
        .await
        .map_err(|_| KvmError::new(KVM_ERROR_TIMEOUT, "NanoKVM /api/ws connect timed out"))?
        .map_err(|e| match e {
            WsError::Http(resp) => {
                let st = resp.status().as_u16();
                if st == 401 || st == 403 {
                    KvmError::new(KVM_ERROR_AUTH_FAILED, format!("NanoKVM /api/ws HTTP {st}"))
                } else if st == 404 || st == 405 {
                    KvmError::new(
                        KVM_ERROR_DRIVER_NOT_IMPLEMENTED,
                        format!("NanoKVM /api/ws unavailable (HTTP {st})"),
                    )
                } else {
                    KvmError::new(KVM_ERROR_HTTP_ERROR, format!("NanoKVM /api/ws HTTP {st}"))
                }
            }
            other => KvmError::new(
                KVM_ERROR_BACKEND_UNREACHABLE,
                format!("NanoKVM /api/ws connect failed: {other}"),
            ),
        })?;
        let (sink, mut stream) = ws_stream.split();
        // Drain server-sent frames in background so WS ping/close frames are handled cleanly.
        tokio::spawn(async move {
            while let Some(msg) = stream.next().await {
                if msg.is_err() {
                    break;
                }
            }
        });
        Ok(sink)
    }

    async fn ensure_hid_ws(&self, st: &mut NanoKvmHidState) -> Result<(), KvmError> {
        if st.ws.is_some() {
            return Ok(());
        }
        let base = self.base_url()?;
        let sink = match self.connect_hid_ws_once(&base).await {
            Ok(s) => s,
            Err(err) if err.code == KVM_ERROR_AUTH_FAILED && self.try_login(&base).await? => {
                self.connect_hid_ws_once(&base).await?
            }
            Err(err) => return Err(err),
        };
        st.ws = Some(sink);
        Ok(())
    }

    async fn send_ws_json_array(&self, st: &mut NanoKvmHidState, arr: Value) -> Result<(), KvmError> {
        self.ensure_hid_ws(st).await?;
        let text = arr.to_string();
        if let Some(ref mut sink) = st.ws {
            let res = tokio::time::timeout(
                NANOKVM_REQUEST_TIMEOUT,
                sink.send(Message::Text(text.into())),
            )
            .await;
            match res {
                Ok(Ok(())) => Ok(()),
                Ok(Err(e)) => {
                    st.ws = None;
                    st.kbd.release_all();
                    st.mouse.buttons = 0;
                    Err(KvmError::new(
                        KVM_ERROR_HID_UNAVAILABLE,
                        format!("NanoKVM /api/ws send failed: {e}"),
                    ))
                }
                Err(_) => {
                    st.ws = None;
                    st.kbd.release_all();
                    st.mouse.buttons = 0;
                    Err(KvmError::new(
                        KVM_ERROR_TIMEOUT,
                        "NanoKVM /api/ws send timed out",
                    ))
                }
            }
        } else {
            Err(KvmError::new(
                KVM_ERROR_HID_UNAVAILABLE,
                "NanoKVM /api/ws unavailable",
            ))
        }
    }

    fn keyboard_ws_array(keycode: u8, modifiers: u8) -> Value {
        let ctrl = u8::from((modifiers & 0x11) != 0);
        let shift = u8::from((modifiers & 0x22) != 0);
        let alt = u8::from((modifiers & 0x44) != 0);
        let meta = u8::from((modifiers & 0x88) != 0);
        json!([1, keycode, ctrl, shift, alt, meta])
    }

    fn scale_abs_to_unit(val: i32) -> f64 {
        let clamped = val.clamp(KVM_LIMIT_HID_ABS_MIN, KVM_LIMIT_HID_ABS_MAX);
        (clamped - KVM_LIMIT_HID_ABS_MIN) as f64
            / (KVM_LIMIT_HID_ABS_MAX - KVM_LIMIT_HID_ABS_MIN) as f64
    }

    fn abs_i16_to_unit(val: i16) -> f64 {
        (val.clamp(0, 32_767) as f64) / 32_767.0
    }

    pub async fn release_all_hid(&self) {
        let mut st = self.hid_state.lock().await;
        st.kbd.release_all();
        st.mouse.buttons = 0;
        let rel_x = Self::abs_i16_to_unit(st.mouse.last_abs_x);
        let rel_y = Self::abs_i16_to_unit(st.mouse.last_abs_y);
        if let Some(ref mut sink) = st.ws {
            let _ = sink.send(Message::Text(json!([1, 0, 0, 0, 0, 0]).to_string().into())).await;
            let _ = sink
                .send(Message::Text(
                    json!([2, 3, 0, rel_x, rel_y])
                        .to_string()
                        .into(),
                ))
                .await;
            let _ = sink.close().await;
            st.ws = None;
        }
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
                let lc = msg.to_ascii_lowercase();
                let err_code = if code == 401 || (code == -1 && lc.contains("auth")) {
                    KVM_ERROR_AUTH_FAILED
                } else if lc.contains("non-otg") || lc.contains("no otg") || lc.contains("msd disabled") {
                    KVM_ERROR_MSD_UNAVAILABLE_NON_OTG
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

    /// Reads upstream NanoKVM's 3 independent MSD endpoints:
    /// 1) `GET /api/storage/image` -> `data.files`
    /// 2) `GET /api/storage/image/mounted` -> `data.file`
    /// 3) `GET /api/storage/cdrom` -> `data.cdrom` (strictly `0` or `1`)
    /// Never guesses `cdrom` mode from file extension.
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

        let cdrom_data = self
            .request_json(
                Method::GET,
                "/api/storage/cdrom",
                None,
                "NanoKVM MSD cdrom mode",
            )
            .await?;
        let cdrom = match cdrom_data.get("cdrom").and_then(|v| v.as_i64()) {
            Some(1) => true,
            Some(0) => false,
            other => {
                return Err(KvmError::new(
                    KVM_ERROR_HTTP_ERROR,
                    format!("NanoKVM /api/storage/cdrom returned invalid cdrom flag: {other:?}"),
                ));
            }
        };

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
        let hint = if err.code == KVM_ERROR_AUTH_FAILED {
            KVM_DIAG_HINT_AUTH_FAILED
        } else {
            KVM_DIAG_HINT_BACKEND_UNREACHABLE
        };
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
                hints: vec![hint.to_string()],
                ..Default::default()
            }),
            ..Default::default()
        }
    }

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

            // Verify authenticated /api/ws HID session before advertising kvm.hid.v1.
            let (hid_supported, hid_diag) = {
                let mut st = self.hid_state.lock().await;
                match self.ensure_hid_ws(&mut st).await {
                    Ok(()) => (
                        true,
                        KvmSubsystemDiagnostic {
                            status: KVM_DIAG_STATUS_OK.to_string(),
                            mode: Some("nanokvm_ws".to_string()),
                            code: None,
                            detail: Some("/api/ws".to_string()),
                        },
                    ),
                    Err(err) if err.code == KVM_ERROR_AUTH_FAILED => {
                        hints.push(KVM_DIAG_HINT_AUTH_FAILED.to_string());
                        (
                            false,
                            KvmSubsystemDiagnostic {
                                status: KVM_DIAG_STATUS_ERROR.to_string(),
                                mode: Some("nanokvm_ws".to_string()),
                                code: Some(KVM_ERROR_AUTH_FAILED.to_string()),
                                detail: Some(err.message),
                            },
                        )
                    }
                    Err(err) => (
                        false,
                        KvmSubsystemDiagnostic {
                            status: KVM_DIAG_STATUS_WARNING.to_string(),
                            mode: Some("nanokvm_paste_only".to_string()),
                            code: Some(err.code.to_string()),
                            detail: Some(err.message),
                        },
                    ),
                }
            };

            // Preserve actual MSD error codes — only classify as non_otg with explicit evidence.
            let (msd_supported, msd_non_otg, msd_diag) = match self.read_msd_state().await {
                Ok(_) => (
                    true,
                    false,
                    KvmSubsystemDiagnostic {
                        status: KVM_DIAG_STATUS_OK.to_string(),
                        mode: Some("nanokvm_msd".to_string()),
                        code: None,
                        detail: None,
                    },
                ),
                Err(err) if err.code == KVM_ERROR_MSD_UNAVAILABLE_NON_OTG => {
                    hints.push(KVM_DIAG_HINT_NON_OTG_MSD.to_string());
                    (
                        false,
                        true,
                        KvmSubsystemDiagnostic {
                            status: KVM_DIAG_STATUS_UNAVAILABLE.to_string(),
                            mode: Some("non_otg".to_string()),
                            code: Some(KVM_ERROR_MSD_UNAVAILABLE_NON_OTG.to_string()),
                            detail: Some(err.message),
                        },
                    )
                }
                Err(err) if err.code == KVM_ERROR_AUTH_FAILED => {
                    if !hints.iter().any(|h| h == KVM_DIAG_HINT_AUTH_FAILED) {
                        hints.push(KVM_DIAG_HINT_AUTH_FAILED.to_string());
                    }
                    (
                        false,
                        false,
                        KvmSubsystemDiagnostic {
                            status: KVM_DIAG_STATUS_ERROR.to_string(),
                            mode: Some("nanokvm_msd".to_string()),
                            code: Some(KVM_ERROR_AUTH_FAILED.to_string()),
                            detail: Some(err.message),
                        },
                    )
                }
                Err(err) => (
                    false,
                    false,
                    KvmSubsystemDiagnostic {
                        status: KVM_DIAG_STATUS_ERROR.to_string(),
                        mode: Some("nanokvm_msd".to_string()),
                        code: Some(err.code.to_string()),
                        detail: Some(err.message),
                    },
                ),
            };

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
                hid: hid_supported,
                msd: msd_supported,
                msd_non_otg,
                atx: atx_supported,
                diagnostic_error: None,
                diagnostics: Some(KvmDiagnostics {
                    video: Some(video_diag),
                    hid: Some(hid_diag),
                    msd: Some(msd_diag),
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
                KvmHidCommand::MouseMoveAbs { x, y } => {
                    let mut st = self.hid_state.lock().await;
                    let nx = Self::scale_abs_to_unit(x);
                    let ny = Self::scale_abs_to_unit(y);
                    let arr = json!([2, 0, st.mouse.buttons, nx, ny]);
                    self.send_ws_json_array(&mut st, arr).await?;
                    st.mouse.last_abs_x = (nx * 32_767.0).round().clamp(0.0, 32_767.0) as i16;
                    st.mouse.last_abs_y = (ny * 32_767.0).round().clamp(0.0, 32_767.0) as i16;
                    Ok(())
                }
                KvmHidCommand::MouseMoveRel { dx, dy } => {
                    let mut st = self.hid_state.lock().await;
                    let arr = json!([2, 1, st.mouse.buttons, dx.clamp(-127, 127), dy.clamp(-127, 127)]);
                    self.send_ws_json_array(&mut st, arr).await
                }
                KvmHidCommand::MouseButton { button, action } => {
                    let bit = mouse_button_hid_bit(&button)?;
                    let mut st = self.hid_state.lock().await;
                    let nx = Self::abs_i16_to_unit(st.mouse.last_abs_x);
                    let ny = Self::abs_i16_to_unit(st.mouse.last_abs_y);
                    match action {
                        KvmInputAction::Pressed => {
                            let next = st.mouse.buttons | bit;
                            let arr = json!([2, 2, next, nx, ny]);
                            self.send_ws_json_array(&mut st, arr).await?;
                            st.mouse.buttons = next;
                            Ok(())
                        }
                        KvmInputAction::Released => {
                            let next = st.mouse.buttons & !bit;
                            let arr = json!([2, 3, next, nx, ny]);
                            self.send_ws_json_array(&mut st, arr).await?;
                            st.mouse.buttons = next;
                            Ok(())
                        }
                        KvmInputAction::Click => {
                            let down = st.mouse.buttons | bit;
                            let prev = st.mouse.buttons;
                            self.send_ws_json_array(&mut st, json!([2, 2, down, nx, ny]))
                                .await?;
                            tokio::time::sleep(Duration::from_millis(12)).await;
                            self.send_ws_json_array(&mut st, json!([2, 3, prev, nx, ny]))
                                .await
                        }
                    }
                }
                KvmHidCommand::MouseWheel { delta_x, delta_y } => {
                    let mut st = self.hid_state.lock().await;
                    let arr = json!([
                        2,
                        4,
                        st.mouse.buttons,
                        delta_x.clamp(-127, 127),
                        delta_y.clamp(-127, 127)
                    ]);
                    self.send_ws_json_array(&mut st, arr).await
                }
                KvmHidCommand::Key { key, action } => {
                    let (keycode, mod_bit) = resolve_usb_hid_key(&key)?;
                    let mut st = self.hid_state.lock().await;
                    match action {
                        KvmInputAction::Pressed => {
                            let prev = st.kbd.clone();
                            let rep = st.kbd.apply(keycode, mod_bit, true);
                            let arr = Self::keyboard_ws_array(keycode, rep[0]);
                            if let Err(err) = self.send_ws_json_array(&mut st, arr).await {
                                st.kbd = prev;
                                return Err(err);
                            }
                            Ok(())
                        }
                        KvmInputAction::Released => {
                            let rep = st.kbd.apply(keycode, mod_bit, false);
                            let active_key = rep[2..8].iter().copied().find(|&k| k != 0).unwrap_or(0);
                            let arr = Self::keyboard_ws_array(active_key, rep[0]);
                            self.send_ws_json_array(&mut st, arr).await
                        }
                        KvmInputAction::Click => {
                            let prev = st.kbd.clone();
                            let down = st.kbd.apply(keycode, mod_bit, true);
                            let arr_down = Self::keyboard_ws_array(keycode, down[0]);
                            if let Err(err) = self.send_ws_json_array(&mut st, arr_down).await {
                                st.kbd = prev;
                                return Err(err);
                            }
                            tokio::time::sleep(Duration::from_millis(12)).await;
                            let prev_rep = prev.to_report();
                            st.kbd = prev;
                            let active_key =
                                prev_rep[2..8].iter().copied().find(|&k| k != 0).unwrap_or(0);
                            let arr_up = Self::keyboard_ws_array(active_key, prev_rep[0]);
                            self.send_ws_json_array(&mut st, arr_up).await
                        }
                    }
                }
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

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::accept_hdr_async;
    use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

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
    async fn nanokvm_ws_hid_cdrom_endpoint_modes_snapshot_paste_and_atx_long() {
        let mounted = Arc::new(Mutex::new(String::new()));
        let cdrom_int = Arc::new(Mutex::new(0i64));
        let ws_frames = Arc::new(Mutex::new(Vec::<Value>::new()));
        let seen_requests = Arc::new(Mutex::new(Vec::<(String, String, String)>::new()));
        let cdrom_fail = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ws_enabled = Arc::new(std::sync::atomic::AtomicBool::new(true));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let mounted_srv = Arc::clone(&mounted);
        let cdrom_srv = Arc::clone(&cdrom_int);
        let ws_frames_srv = Arc::clone(&ws_frames);
        let seen_srv = Arc::clone(&seen_requests);
        let cdrom_fail_srv = Arc::clone(&cdrom_fail);
        let ws_enabled_srv = Arc::clone(&ws_enabled);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mounted = Arc::clone(&mounted_srv);
                let cdrom = Arc::clone(&cdrom_srv);
                let ws_frames = Arc::clone(&ws_frames_srv);
                let seen = Arc::clone(&seen_srv);
                let cdrom_fail = Arc::clone(&cdrom_fail_srv);
                let ws_enabled = Arc::clone(&ws_enabled_srv);
                tokio::spawn(async move {
                    let mut peek = [0u8; 512];
                    let n = stream.peek(&mut peek).await.unwrap_or(0);
                    let peek_str = String::from_utf8_lossy(&peek[..n]);
                    if peek_str.starts_with("GET /api/ws ")
                        && ws_enabled.load(std::sync::atomic::Ordering::Acquire)
                    {
                        let Ok(ws_stream) = accept_hdr_async(stream, |req: &Request, resp: Response| {
                            let cookie = req
                                .headers()
                                .get("cookie")
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("");
                            if cookie.contains("nano-kvm-token=secret-tok") {
                                Ok(resp)
                            } else {
                                let err_resp = tokio_tungstenite::tungstenite::http::Response::builder()
                                    .status(401)
                                    .body(None)
                                    .unwrap();
                                Err(err_resp)
                            }
                        })
                        .await
                        else {
                            return;
                        };
                        let (_, mut read) = ws_stream.split();
                        while let Some(Ok(msg)) = read.next().await {
                            if let Message::Text(txt) = msg {
                                if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                                    ws_frames.lock().await.push(v);
                                }
                            }
                        }
                        return;
                    }

                    let (method, path, headers, body) = read_http_request(&mut stream).await;
                    if method.is_empty() {
                        return;
                    }
                    seen.lock().await.push((method.clone(), path.clone(), body.clone()));
                    let authed = headers.contains("nano-kvm-token=secret-tok");

                    if path == "/api/auth/login" && method == "POST" {
                        let resp_body = r#"{"code":0,"msg":"success","data":{"token":"secret-tok"}}"#;
                        let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: nano-kvm-token=secret-tok; Path=/\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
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
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("GET", "/api/vm/gpio") => {
                            let resp_body = r#"{"code":0,"msg":"success","data":{"pwr":true,"hdd":false}}"#;
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("POST", "/api/vm/gpio") => {
                            let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                            if let Some(ms) = parsed.get("duration").and_then(|v| v.as_u64()) {
                                tokio::time::sleep(Duration::from_millis(ms)).await;
                            }
                            let resp_body = r#"{"code":0,"msg":"success","data":null}"#;
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("GET", "/api/storage/image") => {
                            let resp_body = r#"{"code":0,"msg":"success","data":{"files":["/data/debian.iso","/data/tools.img"]}}"#;
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("GET", "/api/storage/image/mounted") => {
                            // Upstream shape: ONLY { file }, NO cdrom field!
                            let f = mounted.lock().await.clone();
                            let resp_body = json!({"code":0,"msg":"success","data":{"file":f}}).to_string();
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("GET", "/api/storage/cdrom") => {
                            if cdrom_fail.load(std::sync::atomic::Ordering::Acquire) {
                                let resp = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                                let _ = stream.write_all(resp.as_bytes()).await;
                            } else {
                                let c = *cdrom.lock().await;
                                let resp_body = json!({"code":0,"msg":"success","data":{"cdrom":c}}).to_string();
                                let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
                                let _ = stream.write_all(resp.as_bytes()).await;
                            }
                        }
                        ("POST", "/api/storage/image/mount") => {
                            let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                            *mounted.lock().await = parsed.get("file").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            *cdrom.lock().await = i64::from(parsed.get("cdrom").and_then(|v| v.as_bool()).unwrap_or(false));
                            let resp_body = r#"{"code":0,"msg":"success","data":null}"#;
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("POST", "/api/hid/paste") => {
                            let resp_body = r#"{"code":0,"msg":"success","data":null}"#;
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("GET", "/api/stream/mjpeg") => {
                            let hdr = "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=frame\r\nConnection: close\r\n\r\n";
                            let _ = stream.write_all(hdr.as_bytes()).await;
                            let jpeg = [0xffu8, 0xd8, 0xff, 0xd9];
                            for _ in 0..4 {
                                let part = format!("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n", jpeg.len());
                                if stream.write_all(part.as_bytes()).await.is_err()
                                    || stream.write_all(&jpeg).await.is_err()
                                    || stream.write_all(b"\r\n").await.is_err()
                                {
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
        assert!(probed.video_mjpeg);
        assert!(probed.hid, "authenticated /api/ws should advertise HID ready");
        assert!(probed.msd && !probed.msd_non_otg);
        assert!(probed.atx);

        // Snapshot fetches first frame from /api/stream/mjpeg
        let snap = driver.snapshot().await.unwrap();
        assert_eq!(snap.jpeg_bytes, vec![0xff, 0xd8, 0xff, 0xd9]);

        // HID paste + interactive WS Ctrl+C and left mouse drag!
        driver
            .send_hid(KvmHidCommand::TypeText { text: "hello".to_string() })
            .await
            .unwrap();
        driver
            .send_hid(KvmHidCommand::Key { key: "ControlLeft".to_string(), action: KvmInputAction::Pressed })
            .await
            .unwrap();
        driver
            .send_hid(KvmHidCommand::Key { key: "KeyC".to_string(), action: KvmInputAction::Pressed })
            .await
            .unwrap();
        driver
            .send_hid(KvmHidCommand::MouseButton { button: "left".to_string(), action: KvmInputAction::Pressed })
            .await
            .unwrap();
        driver
            .send_hid(KvmHidCommand::MouseMoveAbs { x: 0, y: 0 })
            .await
            .unwrap();
        driver.release_all_hid().await;
        let ws_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let sent_ws = loop {
            let snap = ws_frames.lock().await.clone();
            if snap.len() >= 4 || tokio::time::Instant::now() >= ws_deadline {
                break snap;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        assert!(sent_ws.len() >= 4, "expected >=4 ws frames, got: {sent_ws:?}");
        assert_eq!(sent_ws[1], json!([1, 0x06, 1, 0, 0, 0]), "Ctrl+C must keep ctrl=1");
        assert_eq!(sent_ws[3][2], json!(1), "drag move must keep button=1");

        // Same .iso mounted as cdrom=1 AND then flash (cdrom=0) — must NOT guess from extension!
        let st_cdrom = driver
            .msd(KvmMsdRequest {
                action: KVM_MSD_ACTION_MOUNT.to_string(),
                image: Some("debian.iso".to_string()),
                url: None,
                mode: Some(KVM_MSD_MODE_CDROM.to_string()),
            })
            .await
            .unwrap();
        assert_eq!(st_cdrom["drive"]["cdrom"], json!(true));
        assert_eq!(st_cdrom["mode"], json!("cdrom"));

        let st_flash = driver
            .msd(KvmMsdRequest {
                action: KVM_MSD_ACTION_MOUNT.to_string(),
                image: Some("debian.iso".to_string()),
                url: None,
                mode: Some("flash".to_string()),
            })
            .await
            .unwrap();
        assert_eq!(st_flash["drive"]["cdrom"], json!(false), "mounting .iso as flash must report cdrom=false");
        assert_eq!(st_flash["mode"], json!("flash"));

        let st_unmount = driver
            .msd(KvmMsdRequest { action: KVM_MSD_ACTION_UNMOUNT.to_string(), image: None, url: None, mode: None })
            .await
            .unwrap();
        assert_eq!(st_unmount["drive"]["connected"], json!(false));

        // MSD 403 error must NOT be misclassified as non_otg!
        cdrom_fail.store(true, std::sync::atomic::Ordering::Release);
        ws_enabled.store(false, std::sync::atomic::Ordering::Release);
        let err_driver = NanoKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_NANOKVM.to_string(),
            explicit_url: Some(format!("http://{addr}")),
            auth_cookie: Some("nano-kvm-token=secret-tok".to_string()),
            auto_discover: false,
            ..KvmConfig::default()
        });
        let p_err = err_driver.probe().await;
        assert!(!p_err.msd);
        assert!(!p_err.msd_non_otg, "403 MSD error must NOT report non_otg");
        assert_eq!(
            p_err.diagnostics.as_ref().and_then(|d| d.msd.as_ref()).and_then(|m| m.code.as_deref()),
            Some(KVM_ERROR_AUTH_FAILED)
        );
        assert!(!p_err.hid, "missing /api/ws must disable HID capability");

        // ATX long-press > 5s succeeds!
        let atx_res = driver.atx(KVM_ATX_ACTION_POWER_LONG.to_string()).await.unwrap();
        assert_eq!(atx_res["enabled"], json!(true));

        let seen = seen_requests.lock().await;
        assert!(!seen.iter().any(|(_, p, _)| p == "/api/vm/screen"));
        assert!(!seen.iter().any(|(_, p, _)| p == "/api/hid/event"));
        assert!(seen.iter().any(|(m, p, _)| m == "POST" && p == "/api/hid/paste"));
        assert!(seen.iter().any(|(m, p, _)| m == "GET" && p == "/api/storage/cdrom"));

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

        *mode.lock().await = "empty_info";
        assert!(!driver.probe().await.available);

        *mode.lock().await = "non_json";
        assert_eq!(driver.probe().await.diagnostic_error.unwrap().code, KVM_ERROR_HTTP_ERROR);

        *mode.lock().await = "oversized";
        let ov_err = driver.probe().await.diagnostic_error.unwrap();
        assert_eq!(ov_err.code, KVM_ERROR_HTTP_ERROR);
        assert!(ov_err.message.contains("exceeds"), "unexpected err: {}", ov_err.message);

        *mode.lock().await = "unauth";
        assert_eq!(driver.probe().await.diagnostic_error.unwrap().code, KVM_ERROR_AUTH_FAILED);

        *mode.lock().await = "5xx";
        assert_eq!(driver.probe().await.diagnostic_error.unwrap().code, KVM_ERROR_HTTP_ERROR);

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
            assert!(item.is_ok(), "stream erred before completion: {item:?}");
            received += 1;
        }
        assert!(received >= 7, "expected >=7 frames over 5s+, got {received}");
        assert!(start.elapsed() >= Duration::from_millis(5_200));
        let _ = stop_tx.send(true);
        handle.await.unwrap().unwrap();

        *mode.lock().await = "stream_silent";
        let (tx2, mut rx2) = mpsc::channel(4);
        let (_stop_tx2, stop_rx2) = watch::channel(false);
        let _ = driver.start_stream(tx2, stop_rx2).await;
        let err_item = rx2.recv().await.unwrap().unwrap_err();
        assert_eq!(err_item.code, KVM_ERROR_TIMEOUT);

        server.abort();
    }
}
