use super::driver::{
    validate_kvm_endpoint_url, KvmCapturedFrame, KvmConfig, KvmDriver, KvmHidCommand,
    KvmInputAction, KvmMsdRequest, KvmProbeResult,
};
use super::video::{parse_jpeg_dimensions, pump_mjpeg_response};
use super::{
    KvmError, KVM_ATX_ACTION_POWER, KVM_ATX_ACTION_POWER_LONG, KVM_ATX_ACTION_RESET,
    KVM_ATX_ACTION_STATUS, KVM_BACKEND_AUTO, KVM_BACKEND_BLIKVM, KVM_BACKEND_KVMD,
    KVM_BACKEND_ONEKVM, KVM_BACKEND_PIKVM, KVM_ERROR_ATX_UNAVAILABLE, KVM_ERROR_AUTH_FAILED,
    KVM_ERROR_FRAME_TOO_LARGE, KVM_ERROR_HTTP_ERROR, KVM_ERROR_INVALID_REQUEST,
    KVM_ERROR_INVALID_URL, KVM_ERROR_KVM_NOT_CONFIGURED, KVM_ERROR_KVM_UNAVAILABLE,
    KVM_ERROR_MSD_BUSY, KVM_ERROR_MSD_NOT_FOUND, KVM_ERROR_MSD_UNAVAILABLE_NON_OTG,
    KVM_ERROR_STREAMER_UNAVAILABLE, KVM_ERROR_TIMEOUT, KVM_LIMIT_MAX_FRAME_BYTES,
    KVM_MSD_ACTION_BIND, KVM_MSD_ACTION_LIST, KVM_MSD_ACTION_MOUNT, KVM_MSD_ACTION_REMOVE,
    KVM_MSD_ACTION_STATUS, KVM_MSD_ACTION_UNMOUNT, KVM_MSD_ACTION_UPLOAD_URL, KVM_MSD_MODE_CDROM,
    KVM_MSD_MODE_FLASH,
};
use futures_util::future::BoxFuture;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::redirect::Policy;
use reqwest::{Client, Method, Response, StatusCode};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fmt;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::sync::{mpsc, watch, Mutex};
use url::Url;

const DEFAULT_DISCOVERY_ENDPOINTS: &[&str] = &[
    "http://127.0.0.1",
    "http://127.0.0.1:8080",
    "https://127.0.0.1",
];

pub struct KvmdCompatDriver {
    config: KvmConfig,
    http: Client,
    active_base_url: Arc<Mutex<Option<Url>>>,
    session_cookie: Arc<Mutex<Option<String>>>,
    detected_backend: Arc<RwLock<Option<String>>>,
}

impl fmt::Debug for KvmdCompatDriver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KvmdCompatDriver")
            .field("config", &self.config)
            .finish()
    }
}

impl KvmdCompatDriver {
    pub fn new(config: KvmConfig) -> Self {
        let builder = Client::builder()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_millis(1_500))
            .pool_max_idle_per_host(4);
        let builder = if config.allow_insecure_tls {
            builder.danger_accept_invalid_certs(true)
        } else {
            builder
        };
        let http = builder.build().unwrap_or_else(|_| Client::new());
        Self {
            config,
            http,
            active_base_url: Arc::new(Mutex::new(None)),
            session_cookie: Arc::new(Mutex::new(None)),
            detected_backend: Arc::new(RwLock::new(None)),
        }
    }

    fn candidate_urls(&self) -> Result<Vec<Url>, KvmError> {
        if let Some(ref raw) = self.config.explicit_url {
            let parsed = validate_kvm_endpoint_url(
                raw,
                self.config.allow_non_loopback,
                &self.config.allowed_hosts,
            )?;
            return Ok(vec![parsed]);
        }
        if !self.config.auto_discover {
            return Err(KvmError::new(
                KVM_ERROR_KVM_NOT_CONFIGURED,
                "KVM endpoint is not configured",
            ));
        }
        let mut urls = Vec::new();
        for raw in DEFAULT_DISCOVERY_ENDPOINTS {
            if let Ok(u) = validate_kvm_endpoint_url(
                raw,
                self.config.allow_non_loopback,
                &self.config.allowed_hosts,
            ) {
                urls.push(u);
            }
        }
        Ok(urls)
    }

    async fn active_base_url(&self) -> Result<Url, KvmError> {
        if let Some(u) = self.active_base_url.lock().await.clone() {
            return Ok(u);
        }
        let candidates = self.candidate_urls()?;
        if let Some(first) = candidates.into_iter().next() {
            if self.config.explicit_url.is_some() {
                return Ok(first);
            }
        }
        Err(KvmError::new(
            KVM_ERROR_KVM_UNAVAILABLE,
            "KVM endpoint has not been discovered",
        ))
    }

    fn auth_headers(&self, cookie: Option<&str>) -> HeaderMap {
        let mut headers = HeaderMap::new();
        if let Some(ref user) = self.config.username {
            if let Ok(val) = HeaderValue::from_str(user) {
                headers.insert(HeaderName::from_static("x-kvmd-user"), val);
            }
        }
        if let Some(ref passwd) = self.config.password {
            if let Ok(val) = HeaderValue::from_str(passwd) {
                headers.insert(HeaderName::from_static("x-kvmd-passwd"), val);
            }
        }
        if let Some(c) = cookie {
            if let Ok(val) = HeaderValue::from_str(c) {
                headers.insert(reqwest::header::COOKIE, val);
            }
        }
        headers
    }

    fn build_endpoint_url(base: &Url, path_and_query: &str) -> Result<Url, KvmError> {
        let trimmed_base = base.as_str().trim_end_matches('/');
        let rel = if path_and_query.starts_with('/') {
            path_and_query.to_string()
        } else {
            format!("/{path_and_query}")
        };
        Url::parse(&format!("{trimmed_base}{rel}"))
            .map_err(|_| KvmError::new(KVM_ERROR_INVALID_URL, "Invalid KVM endpoint path"))
    }

    async fn try_cookie_login(&self, base: &Url) -> Result<(), KvmError> {
        let (Some(user), Some(passwd)) = (
            self.config.username.as_deref(),
            self.config.password.as_deref(),
        ) else {
            return Err(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                "KVM authentication required",
            ));
        };
        let login_url = Self::build_endpoint_url(base, "/api/auth/login")?;
        let resp = self
            .http
            .post(login_url)
            .timeout(Duration::from_millis(3_000))
            .form(&[("user", user), ("passwd", passwd)])
            .send()
            .await
            .map_err(|e| map_reqwest_error(&e))?;
        if !resp.status().is_success() {
            return Err(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                format!("KVM login rejected (status {})", resp.status().as_u16()),
            ));
        }
        let mut cookies = Vec::new();
        for val in resp.headers().get_all(reqwest::header::SET_COOKIE) {
            if let Ok(s) = val.to_str() {
                if let Some(pair) = s.split(';').next() {
                    let trimmed = pair.trim();
                    if !trimmed.is_empty() {
                        cookies.push(trimmed.to_string());
                    }
                }
            }
        }
        if cookies.is_empty() {
            return Err(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                "KVM login response missing session cookie",
            ));
        }
        let mut guard = self.session_cookie.lock().await;
        *guard = Some(cookies.join("; "));
        Ok(())
    }

    async fn request_raw(
        &self,
        method: Method,
        path_and_query: &str,
        body: Option<(Vec<u8>, &'static str)>,
        timeout: Duration,
    ) -> Result<Response, KvmError> {
        let base = self.active_base_url().await?;
        let url = Self::build_endpoint_url(&base, path_and_query)?;
        let cookie = self.session_cookie.lock().await.clone();
        let mut req = self
            .http
            .request(method.clone(), url.clone())
            .timeout(timeout)
            .headers(self.auth_headers(cookie.as_deref()));
        if let Some((ref bytes, content_type)) = body {
            req = req
                .header(reqwest::header::CONTENT_TYPE, content_type)
                .body(bytes.clone());
        }
        let resp = req.send().await.map_err(|e| map_reqwest_error(&e))?;
        if resp.status() == StatusCode::UNAUTHORIZED
            && self.config.username.is_some()
            && self.config.password.is_some()
        {
            self.try_cookie_login(&base).await?;
            let new_cookie = self.session_cookie.lock().await.clone();
            let mut retry = self
                .http
                .request(method, url)
                .timeout(timeout)
                .headers(self.auth_headers(new_cookie.as_deref()));
            if let Some((bytes, content_type)) = body {
                retry = retry
                    .header(reqwest::header::CONTENT_TYPE, content_type)
                    .body(bytes);
            }
            return retry.send().await.map_err(|e| map_reqwest_error(&e));
        }
        Ok(resp)
    }

    async fn request_json(
        &self,
        method: Method,
        path_and_query: &str,
        body: Option<(Vec<u8>, &'static str)>,
        timeout: Duration,
    ) -> Result<Value, KvmError> {
        let resp = self
            .request_raw(method, path_and_query, body, timeout)
            .await?;
        let status = resp.status();
        let val = resp
            .json::<Value>()
            .await
            .map_err(|_| KvmError::new(KVM_ERROR_HTTP_ERROR, "Invalid JSON from KVM endpoint"))?;
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                format!("KVM authentication failed (status {})", status.as_u16()),
            ));
        }
        if !status.is_success() || val.get("ok").and_then(|v| v.as_bool()) == Some(false) {
            let detail = extract_kvmd_error(&val)
                .unwrap_or_else(|| format!("KVM HTTP {}", status.as_u16()));
            let detail_lc = detail.to_ascii_lowercase();
            let code = if status == StatusCode::CONFLICT || detail_lc.contains("busy") {
                KVM_ERROR_MSD_BUSY
            } else if status == StatusCode::NOT_FOUND && detail_lc.contains("image") {
                KVM_ERROR_MSD_NOT_FOUND
            } else {
                KVM_ERROR_HTTP_ERROR
            };
            return Err(KvmError::new(code, detail));
        }
        Ok(val.get("result").cloned().unwrap_or(val))
    }

    async fn probe_info_at(&self, base: &Url) -> Option<String> {
        let url = Self::build_endpoint_url(base, "/api/info").ok()?;
        let cookie = self.session_cookie.lock().await.clone();
        let resp = self
            .http
            .get(url.clone())
            .timeout(Duration::from_millis(1_200))
            .headers(self.auth_headers(cookie.as_deref()))
            .send()
            .await
            .ok()?;
        let resp = if resp.status() == StatusCode::UNAUTHORIZED
            && self.config.username.is_some()
            && self.config.password.is_some()
        {
            self.try_cookie_login(base).await.ok()?;
            let new_cookie = self.session_cookie.lock().await.clone();
            self.http
                .get(url)
                .timeout(Duration::from_millis(1_200))
                .headers(self.auth_headers(new_cookie.as_deref()))
                .send()
                .await
                .ok()?
        } else {
            resp
        };
        if !resp.status().is_success() {
            return None;
        }
        let val = resp.json::<Value>().await.ok()?;
        if !is_kvmd_info_payload(&val) {
            return None;
        }
        Some(self.detect_backend_label(&val))
    }

    fn detect_backend_label(&self, info_val: &Value) -> String {
        let configured = self.config.driver.trim().to_ascii_lowercase();
        if matches!(
            configured.as_str(),
            KVM_BACKEND_ONEKVM | KVM_BACKEND_PIKVM | KVM_BACKEND_BLIKVM | KVM_BACKEND_KVMD
        ) {
            return configured;
        }
        let lower_text = info_val.to_string().to_ascii_lowercase();
        if lower_text.contains(KVM_BACKEND_ONEKVM) {
            KVM_BACKEND_ONEKVM.to_string()
        } else if lower_text.contains(KVM_BACKEND_BLIKVM) {
            KVM_BACKEND_BLIKVM.to_string()
        } else if lower_text.contains(KVM_BACKEND_PIKVM) {
            KVM_BACKEND_PIKVM.to_string()
        } else {
            KVM_BACKEND_KVMD.to_string()
        }
    }

    async fn probe_impl(&self) -> KvmProbeResult {
        let Ok(candidates) = self.candidate_urls() else {
            *self.active_base_url.lock().await = None;
            return KvmProbeResult::default();
        };
        let mut matched: Option<(Url, String)> = None;
        for candidate in candidates {
            if let Some(backend) = self.probe_info_at(&candidate).await {
                matched = Some((candidate, backend));
                break;
            }
        }
        let Some((base, backend)) = matched else {
            *self.active_base_url.lock().await = None;
            if let Ok(mut b) = self.detected_backend.write() {
                *b = None;
            }
            return KvmProbeResult::default();
        };
        *self.active_base_url.lock().await = Some(base);
        if let Ok(mut b) = self.detected_backend.write() {
            *b = Some(backend.clone());
        }

        let mut probed = KvmProbeResult {
            available: true,
            backend: Some(backend),
            ..KvmProbeResult::default()
        };

        if let Ok(streamer) = self
            .request_json(Method::GET, "/api/streamer", None, Duration::from_millis(1_500))
            .await
        {
            if streamer.get("enabled").and_then(|v| v.as_bool()) != Some(false) {
                probed.video_mjpeg = true;
            }
        } else if let Ok(snap) = self
            .request_raw(
                Method::GET,
                "/streamer/snapshot",
                None,
                Duration::from_millis(1_500),
            )
            .await
        {
            if snap.status().is_success() {
                probed.video_mjpeg = true;
            }
        }

        if let Ok(hid) = self
            .request_json(Method::GET, "/api/hid", None, Duration::from_millis(1_500))
            .await
        {
            if hid.get("enabled").and_then(|v| v.as_bool()) != Some(false) {
                probed.hid = true;
            }
        }

        if let Ok(msd_resp) = self
            .request_raw(Method::GET, "/api/msd", None, Duration::from_millis(1_500))
            .await
        {
            if msd_resp.status().is_success() {
                if let Ok(val) = msd_resp.json::<Value>().await {
                    let (enabled, non_otg) = classify_msd_probe_response(&val);
                    probed.msd = enabled && !non_otg;
                    probed.msd_non_otg = non_otg;
                }
            }
        }

        if let Ok(atx) = self
            .request_json(Method::GET, "/api/atx", None, Duration::from_millis(1_500))
            .await
        {
            if atx.get("enabled").and_then(|v| v.as_bool()) != Some(false) {
                probed.atx = true;
            }
        }

        probed
    }

    async fn snapshot_impl(&self) -> Result<KvmCapturedFrame, KvmError> {
        let resp = self
            .request_raw(
                Method::GET,
                "/streamer/snapshot",
                None,
                Duration::from_millis(5_000),
            )
            .await?;
        let status = resp.status();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                "KVM snapshot authentication failed",
            ));
        }
        if status == StatusCode::NOT_FOUND || status == StatusCode::SERVICE_UNAVAILABLE {
            return Err(KvmError::new(
                KVM_ERROR_STREAMER_UNAVAILABLE,
                format!("KVM streamer snapshot unavailable (HTTP {})", status.as_u16()),
            ));
        }
        if !status.is_success() {
            return Err(KvmError::new(
                KVM_ERROR_HTTP_ERROR,
                format!("KVM snapshot HTTP {}", status.as_u16()),
            ));
        }
        if let Some(len) = resp.content_length() {
            if len as usize > KVM_LIMIT_MAX_FRAME_BYTES {
                return Err(KvmError::new(
                    KVM_ERROR_FRAME_TOO_LARGE,
                    "KVM snapshot exceeds max frame limit",
                ));
            }
        }
        let mut resp = resp;
        let mut buf = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| map_reqwest_error(&e))?
        {
            if buf.len().saturating_add(chunk.len()) > KVM_LIMIT_MAX_FRAME_BYTES {
                return Err(KvmError::new(
                    KVM_ERROR_FRAME_TOO_LARGE,
                    "KVM snapshot exceeds max frame limit",
                ));
            }
            buf.extend_from_slice(&chunk);
        }
        if buf.is_empty() {
            return Err(KvmError::new(
                KVM_ERROR_STREAMER_UNAVAILABLE,
                "KVM snapshot returned empty payload",
            ));
        }
        let (width, height) = parse_jpeg_dimensions(&buf).unzip();
        Ok(KvmCapturedFrame {
            jpeg_bytes: buf,
            width,
            height,
        })
    }

    async fn start_stream_impl(
        &self,
        frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
        stop_rx: watch::Receiver<bool>,
    ) -> Result<(), KvmError> {
        let base = self.active_base_url().await?;
        let url = Self::build_endpoint_url(&base, "/streamer/stream")?;
        let cookie = self.session_cookie.lock().await.clone();
        let resp = self
            .http
            .get(url.clone())
            .headers(self.auth_headers(cookie.as_deref()))
            .send()
            .await
            .map_err(|e| map_reqwest_error(&e))?;
        let resp = if resp.status() == StatusCode::UNAUTHORIZED
            && self.config.username.is_some()
            && self.config.password.is_some()
        {
            self.try_cookie_login(&base).await?;
            let new_cookie = self.session_cookie.lock().await.clone();
            self.http
                .get(url)
                .headers(self.auth_headers(new_cookie.as_deref()))
                .send()
                .await
                .map_err(|e| map_reqwest_error(&e))?
        } else {
            resp
        };
        if resp.status() == StatusCode::UNAUTHORIZED || resp.status() == StatusCode::FORBIDDEN {
            return Err(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                "KVM streamer authentication failed",
            ));
        }
        if !resp.status().is_success() {
            return Err(KvmError::new(
                KVM_ERROR_STREAMER_UNAVAILABLE,
                format!("KVM streamer HTTP {}", resp.status().as_u16()),
            ));
        }
        pump_mjpeg_response(resp, frame_tx, stop_rx).await;
        Ok(())
    }

    async fn send_hid_impl(&self, cmd: KvmHidCommand) -> Result<(), KvmError> {
        let timeout = Duration::from_millis(3_000);
        match cmd {
            KvmHidCommand::MouseMoveAbs { x, y } => {
                let path = format!("/api/hid/events/send_mouse_move?to_x={x}&to_y={y}");
                self.request_json(Method::POST, &path, None, timeout).await?;
            }
            KvmHidCommand::MouseMoveRel { dx, dy } => {
                let path = format!("/api/hid/events/send_mouse_relative?delta_x={dx}&delta_y={dy}");
                self.request_json(Method::POST, &path, None, timeout).await?;
            }
            KvmHidCommand::MouseButton { button, action } => {
                let enc_btn = encode_query_component(&button);
                match action {
                    KvmInputAction::Pressed => {
                        let path = format!(
                            "/api/hid/events/send_mouse_button?button={enc_btn}&state=true"
                        );
                        self.request_json(Method::POST, &path, None, timeout).await?;
                    }
                    KvmInputAction::Released => {
                        let path = format!(
                            "/api/hid/events/send_mouse_button?button={enc_btn}&state=false"
                        );
                        self.request_json(Method::POST, &path, None, timeout).await?;
                    }
                    KvmInputAction::Click => {
                        let down = format!(
                            "/api/hid/events/send_mouse_button?button={enc_btn}&state=true"
                        );
                        let up = format!(
                            "/api/hid/events/send_mouse_button?button={enc_btn}&state=false"
                        );
                        self.request_json(Method::POST, &down, None, timeout).await?;
                        self.request_json(Method::POST, &up, None, timeout).await?;
                    }
                }
            }
            KvmHidCommand::MouseWheel { delta_x, delta_y } => {
                let path =
                    format!("/api/hid/events/send_mouse_wheel?delta_x={delta_x}&delta_y={delta_y}");
                self.request_json(Method::POST, &path, None, timeout).await?;
            }
            KvmHidCommand::Key { key, action } => {
                let enc_key = encode_query_component(&key);
                match action {
                    KvmInputAction::Pressed => {
                        let path = format!("/api/hid/events/send_key?key={enc_key}&state=true");
                        self.request_json(Method::POST, &path, None, timeout).await?;
                    }
                    KvmInputAction::Released => {
                        let path = format!("/api/hid/events/send_key?key={enc_key}&state=false");
                        self.request_json(Method::POST, &path, None, timeout).await?;
                    }
                    KvmInputAction::Click => {
                        let down = format!("/api/hid/events/send_key?key={enc_key}&state=true");
                        let up = format!("/api/hid/events/send_key?key={enc_key}&state=false");
                        self.request_json(Method::POST, &down, None, timeout).await?;
                        self.request_json(Method::POST, &up, None, timeout).await?;
                    }
                }
            }
            KvmHidCommand::TypeText { text } => {
                let resp = self
                    .request_raw(
                        Method::POST,
                        "/api/hid/print?limit=0",
                        Some((text.as_bytes().to_vec(), "text/plain; charset=utf-8")),
                        Duration::from_millis(8_000),
                    )
                    .await?;
                if resp.status() == StatusCode::UNAUTHORIZED || resp.status() == StatusCode::FORBIDDEN {
                    return Err(KvmError::new(
                        KVM_ERROR_AUTH_FAILED,
                        "KVM HID print authentication failed",
                    ));
                }
                if resp.status().is_success() {
                    if let Ok(val) = resp.json::<Value>().await {
                        if val.get("ok").and_then(|v| v.as_bool()) == Some(false) {
                            let detail = extract_kvmd_error(&val)
                                .unwrap_or_else(|| "KVM print failed".to_string());
                            return Err(KvmError::new(KVM_ERROR_HTTP_ERROR, detail));
                        }
                    }
                } else if resp.status() == StatusCode::NOT_FOUND {
                    for ch in text.chars() {
                        if let Some((key_name, shift)) = char_to_kvmd_key(ch) {
                            if shift {
                                let _ = self
                                    .request_json(
                                        Method::POST,
                                        "/api/hid/events/send_key?key=ShiftLeft&state=true",
                                        None,
                                        timeout,
                                    )
                                    .await;
                            }
                            let enc = encode_query_component(key_name);
                            let res = async {
                                self.request_json(
                                    Method::POST,
                                    &format!("/api/hid/events/send_key?key={enc}&state=true"),
                                    None,
                                    timeout,
                                )
                                .await?;
                                self.request_json(
                                    Method::POST,
                                    &format!("/api/hid/events/send_key?key={enc}&state=false"),
                                    None,
                                    timeout,
                                )
                                .await
                            }
                            .await;
                            if shift {
                                let _ = self
                                    .request_json(
                                        Method::POST,
                                        "/api/hid/events/send_key?key=ShiftLeft&state=false",
                                        None,
                                        timeout,
                                    )
                                    .await;
                            }
                            res?;
                        }
                    }
                } else {
                    return Err(KvmError::new(
                        KVM_ERROR_HTTP_ERROR,
                        format!("KVM HID print HTTP {}", resp.status().as_u16()),
                    ));
                }
            }
        }
        Ok(())
    }

    async fn msd_impl(&self, req: KvmMsdRequest) -> Result<Value, KvmError> {
        let msd_resp = self
            .request_raw(Method::GET, "/api/msd", None, Duration::from_millis(4_000))
            .await?;
        let status_code = msd_resp.status();
        if status_code == StatusCode::UNAUTHORIZED || status_code == StatusCode::FORBIDDEN {
            return Err(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                "KVM MSD authentication failed",
            ));
        }
        if status_code == StatusCode::NOT_FOUND || status_code == StatusCode::SERVICE_UNAVAILABLE {
            return Err(KvmError::new(
                KVM_ERROR_MSD_UNAVAILABLE_NON_OTG,
                "MSD is unavailable (device is non-OTG or MSD is disabled)",
            ));
        }
        let msd_val = msd_resp
            .json::<Value>()
            .await
            .map_err(|_| KvmError::new(KVM_ERROR_HTTP_ERROR, "Invalid JSON from KVM /api/msd"))?;
        let (enabled, non_otg) = classify_msd_probe_response(&msd_val);
        if non_otg || !enabled {
            return Err(KvmError::new(
                KVM_ERROR_MSD_UNAVAILABLE_NON_OTG,
                "MSD is unavailable on non-OTG / disabled hardware",
            ));
        }
        let current_state = msd_val.get("result").cloned().unwrap_or(msd_val);

        match req.action.as_str() {
            KVM_MSD_ACTION_STATUS | KVM_MSD_ACTION_LIST => Ok(current_state),
            KVM_MSD_ACTION_UPLOAD_URL | KVM_MSD_ACTION_BIND => {
                let Some(url_str) = req.url.as_deref() else {
                    return Err(KvmError::new(KVM_ERROR_INVALID_REQUEST, "MSD url required"));
                };
                let enc_url = encode_query_component(url_str);
                let mut path = format!("/api/msd/write_remote?url={enc_url}");
                if let Some(img) = req.image.as_deref() {
                    path.push_str("&image=");
                    path.push_str(&encode_query_component(img));
                }
                self.request_json(Method::POST, &path, None, Duration::from_millis(60_000))
                    .await
            }
            KVM_MSD_ACTION_MOUNT => {
                if req.image.is_some() || req.mode.is_some() {
                    let mut params = Vec::new();
                    if let Some(img) = req.image.as_deref() {
                        params.push(format!("image={}", encode_query_component(img)));
                    }
                    if let Some(mode) = req.mode.as_deref() {
                        let cdrom_val = match mode {
                            KVM_MSD_MODE_CDROM => "1",
                            KVM_MSD_MODE_FLASH => "0",
                            _ => {
                                return Err(KvmError::new(
                                    KVM_ERROR_INVALID_REQUEST,
                                    "Invalid MSD drive mode",
                                ))
                            }
                        };
                        params.push(format!("cdrom={cdrom_val}"));
                    }
                    let path = format!("/api/msd/set_params?{}", params.join("&"));
                    self.request_json(Method::POST, &path, None, Duration::from_millis(5_000))
                        .await?;
                }
                self.request_json(
                    Method::POST,
                    "/api/msd/set_connected?connected=1",
                    None,
                    Duration::from_millis(5_000),
                )
                .await
            }
            KVM_MSD_ACTION_UNMOUNT => {
                self.request_json(
                    Method::POST,
                    "/api/msd/set_connected?connected=0",
                    None,
                    Duration::from_millis(5_000),
                )
                .await
            }
            KVM_MSD_ACTION_REMOVE => {
                let Some(img) = req.image.as_deref() else {
                    return Err(KvmError::new(
                        KVM_ERROR_INVALID_REQUEST,
                        "MSD image name required",
                    ));
                };
                let enc_img = encode_query_component(img);
                let path = format!("/api/msd/remove?image={enc_img}");
                self.request_json(Method::POST, &path, None, Duration::from_millis(5_000))
                    .await
            }
            _ => Err(KvmError::new(
                KVM_ERROR_INVALID_REQUEST,
                "Unsupported MSD action",
            )),
        }
    }

    async fn atx_impl(&self, action: String) -> Result<Value, KvmError> {
        let state = self
            .request_json(Method::GET, "/api/atx", None, Duration::from_millis(4_000))
            .await
            .map_err(|e| {
                if e.code == KVM_ERROR_HTTP_ERROR {
                    KvmError::new(KVM_ERROR_ATX_UNAVAILABLE, e.message)
                } else {
                    e
                }
            })?;
        if state.get("enabled").and_then(|v| v.as_bool()) == Some(false) {
            return Err(KvmError::new(
                KVM_ERROR_ATX_UNAVAILABLE,
                "ATX hardware control is disabled",
            ));
        }
        match action.as_str() {
            KVM_ATX_ACTION_STATUS => Ok(state),
            KVM_ATX_ACTION_POWER | KVM_ATX_ACTION_POWER_LONG | KVM_ATX_ACTION_RESET => {
                let path = format!("/api/atx/click?button={action}");
                let res = self
                    .request_json(Method::POST, &path, None, Duration::from_millis(5_000))
                    .await?;
                Ok(json!({ "action": action, "response": res }))
            }
            _ => Err(KvmError::new(
                KVM_ERROR_INVALID_REQUEST,
                "Unsupported ATX action",
            )),
        }
    }
}

impl KvmDriver for KvmdCompatDriver {
    fn driver_id(&self) -> &'static str {
        "kvmd_compat"
    }

    fn backend_id(&self) -> String {
        if let Ok(b) = self.detected_backend.read() {
            if let Some(ref detected) = *b {
                return detected.clone();
            }
        }
        let configured = self.config.driver.trim().to_ascii_lowercase();
        if configured.is_empty() || configured == KVM_BACKEND_AUTO {
            KVM_BACKEND_KVMD.to_string()
        } else {
            configured
        }
    }

    fn has_explicit_configuration(&self) -> bool {
        self.config.explicit_url.is_some()
    }

    fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
        Box::pin(async move { self.probe_impl().await })
    }

    fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
        Box::pin(async move { self.snapshot_impl().await })
    }

    fn start_stream(
        &self,
        frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
        stop_rx: watch::Receiver<bool>,
    ) -> BoxFuture<'_, Result<(), KvmError>> {
        Box::pin(async move { self.start_stream_impl(frame_tx, stop_rx).await })
    }

    fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
        Box::pin(async move { self.send_hid_impl(cmd).await })
    }

    fn msd(&self, req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
        Box::pin(async move { self.msd_impl(req).await })
    }

    fn atx(&self, action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
        Box::pin(async move { self.atx_impl(action).await })
    }
}

fn is_kvmd_info_payload(val: &Value) -> bool {
    if val.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return false;
    }
    let Some(res) = val.get("result").and_then(|v| v.as_object()) else {
        return false;
    };
    let expected: HashSet<&str> = ["system", "hw", "extras", "meta", "kvmd"].into_iter().collect();
    res.keys().any(|k| expected.contains(k.as_str()))
}

pub fn classify_msd_probe_response(val: &Value) -> (bool, bool) {
    let ok = val.get("ok").and_then(|v| v.as_bool());
    if ok == Some(false) {
        let err_text = extract_kvmd_error(val)
            .unwrap_or_default()
            .to_ascii_lowercase();
        let is_non_otg = err_text.contains("non_otg")
            || err_text.contains("otg")
            || err_text.contains("disabled")
            || err_text.contains("unavailable");
        return (false, is_non_otg);
    }
    let res = val.get("result").unwrap_or(val);
    let enabled = res.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
    let otg = res.get("otg").and_then(|v| v.as_bool());
    let mode_disabled = res
        .get("type")
        .and_then(|v| v.as_str())
        .is_some_and(|t| matches!(t.to_ascii_lowercase().as_str(), "disabled" | "none" | "non_otg"));
    let has_null_drive = res.get("drive").is_some_and(|v| v.is_null());
    if !enabled || otg == Some(false) || mode_disabled || has_null_drive {
        return (false, true);
    }
    (true, false)
}

fn extract_kvmd_error(val: &Value) -> Option<String> {
    let res = val.get("result").unwrap_or(val);
    let err = res
        .get("error")
        .and_then(|v| v.as_str())
        .or_else(|| val.get("error").and_then(|v| v.as_str()));
    let msg = res
        .get("error_msg")
        .and_then(|v| v.as_str())
        .or_else(|| res.get("message").and_then(|v| v.as_str()));
    match (err, msg) {
        (Some(e), Some(m)) if !m.is_empty() => Some(format!("{e}: {m}")),
        (Some(e), _) if !e.is_empty() => Some(e.to_string()),
        (_, Some(m)) if !m.is_empty() => Some(m.to_string()),
        _ => None,
    }
}

fn map_reqwest_error(err: &reqwest::Error) -> KvmError {
    if err.is_timeout() {
        KvmError::new(KVM_ERROR_TIMEOUT, "KVM request timed out")
    } else if err.is_connect() {
        KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "Failed to connect to KVM endpoint")
    } else {
        KvmError::new(KVM_ERROR_HTTP_ERROR, "KVM HTTP request failed")
    }
}

pub fn encode_query_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn char_to_kvmd_key(ch: char) -> Option<(&'static str, bool)> {
    Some(match ch {
        'a' => ("KeyA", false),
        'b' => ("KeyB", false),
        'c' => ("KeyC", false),
        'd' => ("KeyD", false),
        'e' => ("KeyE", false),
        'f' => ("KeyF", false),
        'g' => ("KeyG", false),
        'h' => ("KeyH", false),
        'i' => ("KeyI", false),
        'j' => ("KeyJ", false),
        'k' => ("KeyK", false),
        'l' => ("KeyL", false),
        'm' => ("KeyM", false),
        'n' => ("KeyN", false),
        'o' => ("KeyO", false),
        'p' => ("KeyP", false),
        'q' => ("KeyQ", false),
        'r' => ("KeyR", false),
        's' => ("KeyS", false),
        't' => ("KeyT", false),
        'u' => ("KeyU", false),
        'v' => ("KeyV", false),
        'w' => ("KeyW", false),
        'x' => ("KeyX", false),
        'y' => ("KeyY", false),
        'z' => ("KeyZ", false),
        'A' => ("KeyA", true),
        'B' => ("KeyB", true),
        'C' => ("KeyC", true),
        'D' => ("KeyD", true),
        'E' => ("KeyE", true),
        'F' => ("KeyF", true),
        'G' => ("KeyG", true),
        'H' => ("KeyH", true),
        'I' => ("KeyI", true),
        'J' => ("KeyJ", true),
        'K' => ("KeyK", true),
        'L' => ("KeyL", true),
        'M' => ("KeyM", true),
        'N' => ("KeyN", true),
        'O' => ("KeyO", true),
        'P' => ("KeyP", true),
        'Q' => ("KeyQ", true),
        'R' => ("KeyR", true),
        'S' => ("KeyS", true),
        'T' => ("KeyT", true),
        'U' => ("KeyU", true),
        'V' => ("KeyV", true),
        'W' => ("KeyW", true),
        'X' => ("KeyX", true),
        'Y' => ("KeyY", true),
        'Z' => ("KeyZ", true),
        '0' => ("Digit0", false),
        '1' => ("Digit1", false),
        '2' => ("Digit2", false),
        '3' => ("Digit3", false),
        '4' => ("Digit4", false),
        '5' => ("Digit5", false),
        '6' => ("Digit6", false),
        '7' => ("Digit7", false),
        '8' => ("Digit8", false),
        '9' => ("Digit9", false),
        ' ' => ("Space", false),
        '\n' | '\r' => ("Enter", false),
        '\t' => ("Tab", false),
        '-' => ("Minus", false),
        '_' => ("Minus", true),
        '=' => ("Equal", false),
        '+' => ("Equal", true),
        '[' => ("BracketLeft", false),
        '{' => ("BracketLeft", true),
        ']' => ("BracketRight", false),
        '}' => ("BracketRight", true),
        '\\' => ("Backslash", false),
        '|' => ("Backslash", true),
        ';' => ("Semicolon", false),
        ':' => ("Semicolon", true),
        '\'' => ("Quote", false),
        '"' => ("Quote", true),
        ',' => ("Comma", false),
        '<' => ("Comma", true),
        '.' => ("Period", false),
        '>' => ("Period", true),
        '/' => ("Slash", false),
        '?' => ("Slash", true),
        '`' => ("Backquote", false),
        '~' => ("Backquote", true),
        '!' => ("Digit1", true),
        '@' => ("Digit2", true),
        '#' => ("Digit3", true),
        '$' => ("Digit4", true),
        '%' => ("Digit5", true),
        '^' => ("Digit6", true),
        '&' => ("Digit7", true),
        '*' => ("Digit8", true),
        '(' => ("Digit9", true),
        ')' => ("Digit0", true),
        _ => return None,
    })
}
