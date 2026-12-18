use super::driver::{
    validate_kvm_endpoint_url, KvmCapturedFrame, KvmConfig, KvmDriver, KvmHidCommand,
    KvmInputAction, KvmMsdRequest, KvmProbeResult,
};
use super::one_kvm_v2::{
    build_atx_power_body, build_msd_images_subpath, classify_onekvm_msd_status,
    extract_mounted_targets, extract_msd_filename_from_url, is_onekvm_v2_info_payload,
    map_atx_http_error, map_onekvm_download_failure, map_onekvm_http_error,
    onekvm_msd_action_plan_requires_image, parse_json_or_empty, populate_onekvm_probe,
    project_onekvm_atx_status, project_onekvm_msd_response, resolve_onekvm_image_id,
    OneKvmHidWsState, OneKvmMsdDownloadWatcher, OneKvmUnmountTarget, WsConnectAttemptError,
};
use super::video::{
    parse_jpeg_dimensions, pump_mjpeg_response, read_first_mjpeg_frame, wait_stop_signal,
};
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
const WRITE_REMOTE_DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(15);
const WRITE_REMOTE_DEFAULT_MAX_DURATION: Duration = Duration::from_secs(1_800);
const WRITE_REMOTE_MAX_LINE_BYTES: usize = 64 * 1024;
pub(crate) const KVM_HID_PRINT_UNSUPPORTED: &str = "hid_print_unsupported";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum KvmProtocol {
    Unknown,
    KvmdClassic,
    OneKvmV2,
}

enum ProbeInfoOutcome {
    Matched {
        backend: String,
        protocol: KvmProtocol,
        info: Value,
    },
    AuthFailed(KvmError),
    Unavailable,
}

pub struct KvmdCompatDriver {
    config: KvmConfig,
    http: Client,
    active_base_url: Arc<Mutex<Option<Url>>>,
    session_cookie: Arc<Mutex<Option<String>>>,
    detected_backend: Arc<RwLock<Option<String>>>,
    protocol: Arc<RwLock<KvmProtocol>>,
    onekvm_hid_ws: Arc<OneKvmHidWsState>,
    write_remote_idle_timeout: Duration,
    write_remote_max_duration: Duration,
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
            protocol: Arc::new(RwLock::new(KvmProtocol::Unknown)),
            onekvm_hid_ws: Arc::new(OneKvmHidWsState::default()),
            write_remote_idle_timeout: WRITE_REMOTE_DEFAULT_IDLE_TIMEOUT,
            write_remote_max_duration: WRITE_REMOTE_DEFAULT_MAX_DURATION,
        }
    }

    fn current_protocol(&self) -> KvmProtocol {
        self.protocol
            .read()
            .map(|g| *g)
            .unwrap_or(KvmProtocol::Unknown)
    }

    fn set_protocol(&self, proto: KvmProtocol) {
        if let Ok(mut g) = self.protocol.write() {
            *g = proto;
        }
    }

    #[cfg(test)]
    pub fn with_write_remote_timeouts(mut self, idle: Duration, max: Duration) -> Self {
        self.write_remote_idle_timeout = idle;
        self.write_remote_max_duration = max;
        self
    }

    #[cfg(test)]
    pub(crate) async fn test_onekvm_hid_ws_handshake(&self) -> Result<u8, KvmError> {
        let base = self.active_base_url().await?;
        let cookie = self.session_cookie.lock().await.clone();
        match self
            .onekvm_hid_ws
            .connect_fresh(&base, &self.config, cookie.as_deref())
            .await
        {
            Ok(status) => Ok(status),
            Err(super::one_kvm_v2::WsConnectAttemptError::AuthRequired) => {
                self.try_cookie_login(&base).await?;
                let refreshed = self.session_cookie.lock().await.clone();
                self.onekvm_hid_ws
                    .connect_fresh(&base, &self.config, refreshed.as_deref())
                    .await
                    .map_err(|e| match e {
                        super::one_kvm_v2::WsConnectAttemptError::AuthRequired => KvmError::new(
                            KVM_ERROR_AUTH_FAILED,
                            "One-KVM HID WebSocket authentication failed",
                        ),
                        super::one_kvm_v2::WsConnectAttemptError::Kvm(err) => err,
                    })
            }
            Err(super::one_kvm_v2::WsConnectAttemptError::Kvm(err)) => Err(err),
        }
    }

    #[cfg(test)]
    pub(crate) async fn test_disconnect_onekvm_hid_ws(&self) {
        self.onekvm_hid_ws.disconnect().await;
    }

    #[cfg(test)]
    pub(crate) async fn test_onekvm_hid_status(&self) -> Result<Value, KvmError> {
        self.request_onekvm_json(
            Method::GET,
            "/api/hid/status",
            None,
            Duration::from_millis(3_000),
            "One-KVM HID status",
        )
        .await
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

    async fn send_form_login(
        &self,
        login_url: &Url,
        user: &str,
        passwd: &str,
    ) -> Result<Response, KvmError> {
        self.http
            .post(login_url.clone())
            .timeout(Duration::from_millis(3_000))
            .form(&[("user", user), ("passwd", passwd)])
            .send()
            .await
            .map_err(|e| map_reqwest_error(&e))
    }

    async fn send_json_login(
        &self,
        login_url: &Url,
        user: &str,
        passwd: &str,
    ) -> Result<Response, KvmError> {
        self.http
            .post(login_url.clone())
            .timeout(Duration::from_millis(3_000))
            .json(&json!({ "username": user, "password": passwd }))
            .send()
            .await
            .map_err(|e| map_reqwest_error(&e))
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
        // For Unknown protocol (even when driver=onekvm), always probe form login first so
        // classic One-KVM/kvmd deployments never fail on a strict 403 JSON rejection; switch to
        // JSON only when the endpoint explicitly signals 415 Unsupported Media Type or /api/info
        // already confirmed modern One-KVM v2.
        let prefer_json = self.current_protocol() == KvmProtocol::OneKvmV2;

        let (resp, used_json) = if prefer_json {
            let r = self.send_json_login(&login_url, user, passwd).await?;
            if r.status() == StatusCode::UNSUPPORTED_MEDIA_TYPE
                && self.current_protocol() == KvmProtocol::Unknown
            {
                (self.send_form_login(&login_url, user, passwd).await?, false)
            } else {
                (r, true)
            }
        } else {
            let r = self.send_form_login(&login_url, user, passwd).await?;
            if r.status() == StatusCode::UNSUPPORTED_MEDIA_TYPE
                && self.current_protocol() == KvmProtocol::Unknown
            {
                (self.send_json_login(&login_url, user, passwd).await?, true)
            } else {
                (r, false)
            }
        };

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
        if used_json {
            if let Ok(body_val) = resp.json::<Value>().await {
                if let Some(next) = body_val.get("next").and_then(|v| v.as_str()) {
                    if next != "authenticated" {
                        return Err(KvmError::new(
                            KVM_ERROR_AUTH_FAILED,
                            format!("KVM login incomplete (next={next})"),
                        ));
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
        if used_json && self.current_protocol() == KvmProtocol::Unknown {
            self.set_protocol(KvmProtocol::OneKvmV2);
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

    async fn request_write_remote(&self, path_and_query: &str) -> Result<Value, KvmError> {
        let base = self.active_base_url().await?;
        let url = Self::build_endpoint_url(&base, path_and_query)?;
        let total_deadline = tokio::time::Instant::now() + self.write_remote_max_duration;
        let send_timeout = self
            .write_remote_idle_timeout
            .min(self.write_remote_max_duration)
            .max(Duration::from_millis(50));

        let send_once = |cookie: Option<String>| {
            let url = url.clone();
            async move {
                self.http
                    .post(url)
                    .timeout(self.write_remote_max_duration)
                    .headers(self.auth_headers(cookie.as_deref()))
                    .send()
                    .await
                    .map_err(|e| map_reqwest_error(&e))
            }
        };

        let cookie = self.session_cookie.lock().await.clone();
        let resp = tokio::time::timeout(send_timeout, send_once(cookie))
            .await
            .map_err(|_| KvmError::new(KVM_ERROR_TIMEOUT, "KVM write_remote request timed out"))??;
        let resp = if resp.status() == StatusCode::UNAUTHORIZED
            && self.config.username.is_some()
            && self.config.password.is_some()
        {
            self.try_cookie_login(&base).await?;
            let new_cookie = self.session_cookie.lock().await.clone();
            tokio::time::timeout(send_timeout, send_once(new_cookie))
                .await
                .map_err(|_| {
                    KvmError::new(KVM_ERROR_TIMEOUT, "KVM write_remote login retry timed out")
                })??
        } else {
            resp
        };

        let status = resp.status();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                format!("KVM write_remote authentication failed (status {})", status.as_u16()),
            ));
        }

        let mut resp = resp;
        let mut line_buf: Vec<u8> = Vec::new();
        let mut last_ok: Option<Value> = None;

        loop {
            let now = tokio::time::Instant::now();
            if now >= total_deadline {
                return Err(KvmError::new(
                    KVM_ERROR_TIMEOUT,
                    "KVM write_remote exceeded total operation budget",
                ));
            }
            let wait_for = self
                .write_remote_idle_timeout
                .min(total_deadline.saturating_duration_since(now));
            let chunk = tokio::time::timeout(wait_for, resp.chunk())
                .await
                .map_err(|_| {
                    KvmError::new(
                        KVM_ERROR_TIMEOUT,
                        "KVM write_remote stalled without progress",
                    )
                })?
                .map_err(|e| map_reqwest_error(&e))?;

            match chunk {
                Some(bytes) => {
                    for &b in bytes.as_ref() {
                        if b == b'\n' {
                            if let Some(val) =
                                parse_write_remote_line(&line_buf, status, true)?
                            {
                                last_ok = Some(val);
                            }
                            line_buf.clear();
                        } else {
                            if line_buf.len() >= WRITE_REMOTE_MAX_LINE_BYTES {
                                return Err(KvmError::new(
                                    KVM_ERROR_HTTP_ERROR,
                                    "KVM write_remote NDJSON line exceeded bounded size",
                                ));
                            }
                            line_buf.push(b);
                        }
                    }
                }
                None => break,
            }
        }

        if let Some(val) = parse_write_remote_line(&line_buf, status, false)? {
            last_ok = Some(val);
        }
        let Some(final_val) = last_ok else {
            return Err(KvmError::new(
                KVM_ERROR_HTTP_ERROR,
                "KVM write_remote ended prematurely without JSON result",
            ));
        };
        if !status.is_success() {
            let detail = extract_kvmd_error(&final_val)
                .unwrap_or_else(|| format!("KVM HTTP {}", status.as_u16()));
            return Err(map_kvmd_http_error(status, detail));
        }
        let res = final_val.get("result").unwrap_or(&final_val);
        if is_incomplete_write_remote_result(res) {
            return Err(KvmError::new(
                KVM_ERROR_HTTP_ERROR,
                "KVM write_remote ended prematurely before completion",
            ));
        }
        Ok(final_val.get("result").cloned().unwrap_or(final_val))
    }

    async fn request_onekvm_json(
        &self,
        method: Method,
        path_and_query: &str,
        json_body: Option<&Value>,
        timeout: Duration,
        context: &str,
    ) -> Result<Value, KvmError> {
        let body = match json_body {
            Some(v) => Some((
                serde_json::to_vec(v).map_err(|_| {
                    KvmError::new(KVM_ERROR_INVALID_REQUEST, "Failed to encode JSON payload")
                })?,
                "application/json",
            )),
            None => None,
        };
        let resp = self
            .request_raw(method, path_and_query, body, timeout)
            .await?;
        let status = resp.status();
        let parsed = parse_json_or_empty(resp).await;
        if !status.is_success() {
            return Err(map_onekvm_http_error(status, parsed.as_ref(), context));
        }
        Ok(parsed.unwrap_or(Value::Null))
    }

    pub(crate) async fn read_bounded_jpeg_response(mut resp: Response) -> Result<KvmCapturedFrame, KvmError> {
        if let Some(len) = resp.content_length() {
            if len as usize > KVM_LIMIT_MAX_FRAME_BYTES {
                return Err(KvmError::new(
                    KVM_ERROR_FRAME_TOO_LARGE,
                    "KVM snapshot exceeds max frame limit",
                ));
            }
        }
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

    async fn open_mjpeg_stream_response(
        &self,
        path: &str,
        timeout_opt: Option<Duration>,
    ) -> Result<Response, KvmError> {
        let base = self.active_base_url().await?;
        let url = Self::build_endpoint_url(&base, path)?;
        let send_once = |cookie: Option<String>| {
            let mut req = self
                .http
                .get(url.clone())
                .headers(self.auth_headers(cookie.as_deref()));
            if let Some(t) = timeout_opt {
                req = req.timeout(t);
            }
            async move { req.send().await.map_err(|e| map_reqwest_error(&e)) }
        };

        let cookie = self.session_cookie.lock().await.clone();
        let resp = send_once(cookie).await?;
        let resp = if resp.status() == StatusCode::UNAUTHORIZED
            && self.config.username.is_some()
            && self.config.password.is_some()
        {
            self.try_cookie_login(&base).await?;
            let new_cookie = self.session_cookie.lock().await.clone();
            send_once(new_cookie).await?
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
        Ok(resp)
    }

    async fn ensure_protocol_if_unknown(&self) {
        if self.current_protocol() != KvmProtocol::Unknown {
            return;
        }
        if let Ok(base) = self.active_base_url().await {
            if let ProbeInfoOutcome::Matched {
                backend,
                protocol,
                ..
            } = self.probe_info_at(&base).await
            {
                self.set_protocol(protocol);
                if let Ok(mut b) = self.detected_backend.write() {
                    *b = Some(backend);
                }
            }
        }
    }

    async fn probe_info_at(&self, base: &Url) -> ProbeInfoOutcome {
        let Ok(url) = Self::build_endpoint_url(base, "/api/info") else {
            return ProbeInfoOutcome::Unavailable;
        };
        let cookie = self.session_cookie.lock().await.clone();
        let Ok(resp) = self
            .http
            .get(url.clone())
            .timeout(Duration::from_millis(1_200))
            .headers(self.auth_headers(cookie.as_deref()))
            .send()
            .await
        else {
            return ProbeInfoOutcome::Unavailable;
        };
        let resp = if resp.status() == StatusCode::UNAUTHORIZED
            && self.config.username.is_some()
            && self.config.password.is_some()
        {
            match self.try_cookie_login(base).await {
                Ok(()) => {
                    let new_cookie = self.session_cookie.lock().await.clone();
                    match self
                        .http
                        .get(url)
                        .timeout(Duration::from_millis(1_200))
                        .headers(self.auth_headers(new_cookie.as_deref()))
                        .send()
                        .await
                    {
                        Ok(r) => r,
                        Err(_) => return ProbeInfoOutcome::Unavailable,
                    }
                }
                Err(e) => return ProbeInfoOutcome::AuthFailed(e),
            }
        } else {
            resp
        };
        if resp.status() == StatusCode::UNAUTHORIZED || resp.status() == StatusCode::FORBIDDEN {
            return ProbeInfoOutcome::AuthFailed(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                format!("KVM authentication failed (status {})", resp.status().as_u16()),
            ));
        }
        if !resp.status().is_success() {
            return ProbeInfoOutcome::Unavailable;
        }
        let Ok(val) = resp.json::<Value>().await else {
            return ProbeInfoOutcome::Unavailable;
        };
        if is_kvmd_info_payload(&val) {
            return ProbeInfoOutcome::Matched {
                backend: self.detect_backend_label(&val),
                protocol: KvmProtocol::KvmdClassic,
                info: val,
            };
        }
        let configured = self.config.driver.trim().to_ascii_lowercase();
        let allows_onekvm_v2 = !matches!(configured.as_str(), KVM_BACKEND_PIKVM | KVM_BACKEND_BLIKVM);
        if allows_onekvm_v2 && is_onekvm_v2_info_payload(&val) {
            return ProbeInfoOutcome::Matched {
                backend: KVM_BACKEND_ONEKVM.to_string(),
                protocol: KvmProtocol::OneKvmV2,
                info: val,
            };
        }
        ProbeInfoOutcome::Unavailable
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
        let candidates = match self.candidate_urls() {
            Ok(c) => c,
            Err(err) => {
                *self.active_base_url.lock().await = None;
                return KvmProbeResult {
                    diagnostic_error: Some(err),
                    ..KvmProbeResult::default()
                };
            }
        };
        let mut matched: Option<(Url, String, KvmProtocol, Value)> = None;
        let mut auth_err: Option<KvmError> = None;
        for candidate in candidates {
            match self.probe_info_at(&candidate).await {
                ProbeInfoOutcome::Matched {
                    backend,
                    protocol,
                    info,
                } => {
                    matched = Some((candidate, backend, protocol, info));
                    break;
                }
                ProbeInfoOutcome::AuthFailed(err) => {
                    if self.config.explicit_url.is_some() {
                        auth_err = Some(err);
                    }
                }
                ProbeInfoOutcome::Unavailable => {}
            }
        }
        let Some((base, backend, protocol, info_val)) = matched else {
            *self.active_base_url.lock().await = None;
            self.set_protocol(KvmProtocol::Unknown);
            self.onekvm_hid_ws.disconnect().await;
            if let Ok(mut b) = self.detected_backend.write() {
                *b = None;
            }
            return KvmProbeResult {
                diagnostic_error: auth_err,
                ..KvmProbeResult::default()
            };
        };
        {
            let mut active_guard = self.active_base_url.lock().await;
            if active_guard.as_ref() != Some(&base) {
                self.onekvm_hid_ws.disconnect().await;
            }
            *active_guard = Some(base);
        }
        self.set_protocol(protocol);
        if let Ok(mut b) = self.detected_backend.write() {
            *b = Some(backend.clone());
        }

        if protocol == KvmProtocol::OneKvmV2 {
            let t = Duration::from_millis(1_500);
            let stream_st = self
                .request_onekvm_json(Method::GET, "/api/stream/status", None, t, "One-KVM stream")
                .await
                .ok();
            let hid_st = self
                .request_onekvm_json(Method::GET, "/api/hid/status", None, t, "One-KVM HID")
                .await
                .ok();
            if let Some(ref hs) = hid_st {
                self.onekvm_hid_ws.record_hid_status_probe(hs).await;
            }
            let msd_st = self
                .request_onekvm_json(Method::GET, "/api/msd/status", None, t, "One-KVM MSD")
                .await
                .ok();
            let atx_st = self
                .request_onekvm_json(Method::GET, "/api/atx/status", None, t, "One-KVM ATX")
                .await
                .ok();
            return populate_onekvm_probe(
                &info_val,
                stream_st.as_ref(),
                hid_st.as_ref(),
                msd_st.as_ref(),
                atx_st.as_ref(),
            );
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
        self.ensure_protocol_if_unknown().await;
        if self.current_protocol() == KvmProtocol::OneKvmV2 {
            let resp = self
                .request_raw(
                    Method::GET,
                    "/api/snapshot",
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
            if status == StatusCode::SERVICE_UNAVAILABLE || status == StatusCode::NOT_FOUND {
                let mjpeg_resp = self
                    .open_mjpeg_stream_response("/api/stream/mjpeg", Some(Duration::from_millis(4_000)))
                    .await?;
                return read_first_mjpeg_frame(mjpeg_resp, Duration::from_millis(4_000)).await;
            }
            if !status.is_success() {
                return Err(KvmError::new(
                    KVM_ERROR_HTTP_ERROR,
                    format!("KVM snapshot HTTP {}", status.as_u16()),
                ));
            }
            return Self::read_bounded_jpeg_response(resp).await;
        }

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
        Self::read_bounded_jpeg_response(resp).await
    }

    async fn start_stream_impl(
        &self,
        frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
        mut stop_rx: watch::Receiver<bool>,
    ) -> Result<(), KvmError> {
        if *stop_rx.borrow() {
            return Ok(());
        }
        tokio::select! {
            biased;
            _ = wait_stop_signal(&mut stop_rx) => return Ok(()),
            _ = self.ensure_protocol_if_unknown() => {}
        }
        let stream_path = if self.current_protocol() == KvmProtocol::OneKvmV2 {
            "/api/stream/mjpeg"
        } else {
            "/streamer/stream"
        };
        let resp = tokio::select! {
            biased;
            _ = wait_stop_signal(&mut stop_rx) => return Ok(()),
            res = self.open_mjpeg_stream_response(stream_path, None) => res?,
        };
        pump_mjpeg_response(resp, frame_tx, stop_rx).await;
        Ok(())
    }

    async fn send_hid_impl(&self, cmd: KvmHidCommand) -> Result<(), KvmError> {
        self.ensure_protocol_if_unknown().await;
        if self.current_protocol() == KvmProtocol::OneKvmV2 {
            let base = self.active_base_url().await?;
            let cookie = self.session_cookie.lock().await.clone();
            return self
                .onekvm_hid_ws
                .send_command_with_auth(
                    &base,
                    &self.config,
                    cookie,
                    cmd,
                    || async {
                        self.try_cookie_login(&base).await?;
                        Ok(self.session_cookie.lock().await.clone())
                    },
                    || async {
                        self.request_onekvm_json(
                            Method::GET,
                            "/api/hid/status",
                            None,
                            Duration::from_millis(2_000),
                            "One-KVM HID status",
                        )
                        .await
                    },
                )
                .await;
        }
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
                    return Err(KvmError::new(
                        KVM_ERROR_HTTP_ERROR,
                        KVM_HID_PRINT_UNSUPPORTED,
                    ));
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

    async fn fetch_onekvm_msd_projected(
        &self,
        extra: Option<(&str, Value)>,
    ) -> Result<Value, KvmError> {
        let msd_val = self
            .request_onekvm_json(
                Method::GET,
                "/api/msd/status",
                None,
                Duration::from_millis(4_000),
                "One-KVM MSD",
            )
            .await?;
        let images = self
            .request_onekvm_json(
                Method::GET,
                "/api/msd/images",
                None,
                Duration::from_millis(4_000),
                "One-KVM MSD images",
            )
            .await?;
        Ok(project_onekvm_msd_response(&msd_val, Some(&images), extra))
    }

    async fn msd_impl(&self, req: KvmMsdRequest) -> Result<Value, KvmError> {
        self.ensure_protocol_if_unknown().await;
        if self.current_protocol() == KvmProtocol::OneKvmV2 {
            onekvm_msd_action_plan_requires_image(&req)?;
            let msd_val = self
                .request_onekvm_json(
                    Method::GET,
                    "/api/msd/status",
                    None,
                    Duration::from_millis(4_000),
                    "One-KVM MSD",
                )
                .await
                .map_err(|e| {
                    if e.code == KVM_ERROR_MSD_NOT_FOUND || e.code == KVM_ERROR_HTTP_ERROR {
                        KvmError::new(
                            KVM_ERROR_MSD_UNAVAILABLE_NON_OTG,
                            "MSD is unavailable (device is non-OTG or MSD is disabled)",
                        )
                    } else {
                        e
                    }
                })?;
            let (enabled, non_otg) = classify_onekvm_msd_status(&msd_val, None);
            if non_otg || !enabled {
                return Err(KvmError::new(
                    KVM_ERROR_MSD_UNAVAILABLE_NON_OTG,
                    "MSD is unavailable on non-OTG / disabled hardware",
                ));
            }

            return match req.action.as_str() {
                KVM_MSD_ACTION_STATUS => Ok(project_onekvm_msd_response(&msd_val, None, None)),
                KVM_MSD_ACTION_LIST => {
                    let images = self
                        .request_onekvm_json(
                            Method::GET,
                            "/api/msd/images",
                            None,
                            Duration::from_millis(4_000),
                            "One-KVM MSD images",
                        )
                        .await?;
                    Ok(project_onekvm_msd_response(&msd_val, Some(&images), None))
                }
                KVM_MSD_ACTION_UPLOAD_URL | KVM_MSD_ACTION_BIND => {
                    let Some(url_str) = req.url.as_deref() else {
                        return Err(KvmError::new(KVM_ERROR_INVALID_REQUEST, "MSD url required"));
                    };
                    let filename = req
                        .image
                        .clone()
                        .unwrap_or_else(|| extract_msd_filename_from_url(url_str));
                    let base = self.active_base_url().await?;
                    let cookie = self.session_cookie.lock().await.clone();
                    let mut watcher = match OneKvmMsdDownloadWatcher::connect(
                        &base,
                        &self.config,
                        cookie.as_deref(),
                    )
                    .await
                    {
                        Ok(w) => w,
                        Err(WsConnectAttemptError::AuthRequired) => {
                            self.try_cookie_login(&base).await?;
                            let fresh_cookie = self.session_cookie.lock().await.clone();
                            OneKvmMsdDownloadWatcher::connect(
                                &base,
                                &self.config,
                                fresh_cookie.as_deref(),
                            )
                            .await
                            .map_err(|e| match e {
                                WsConnectAttemptError::AuthRequired => KvmError::new(
                                    KVM_ERROR_AUTH_FAILED,
                                    "One-KVM MSD WebSocket authentication failed",
                                ),
                                WsConnectAttemptError::Kvm(err) => err,
                            })?
                        }
                        Err(WsConnectAttemptError::Kvm(err)) => return Err(err),
                    };

                    let body = json!({ "url": url_str, "filename": filename });
                    let post_val = self
                        .request_onekvm_json(
                            Method::POST,
                            "/api/msd/images/download",
                            Some(&body),
                            Duration::from_millis(10_000),
                            "One-KVM MSD download",
                        )
                        .await?;
                    watcher.drain_pending();

                    let post_status = post_val
                        .get("status")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    let terminal_data = match post_status.as_str() {
                        "completed" => post_val.clone(),
                        "failed" | "error" | "cancelled" | "canceled" => {
                            return Err(map_onekvm_download_failure(&post_val));
                        }
                        _ => {
                            let download_id = post_val
                                .get("download_id")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.is_empty())
                                .ok_or_else(|| {
                                    KvmError::new(
                                        KVM_ERROR_HTTP_ERROR,
                                        "One-KVM MSD download response missing download_id",
                                    )
                                })?;
                            watcher
                                .wait_for_terminal(
                                    download_id,
                                    self.write_remote_idle_timeout,
                                    self.write_remote_max_duration,
                                )
                                .await?
                        }
                    };
                    self.fetch_onekvm_msd_projected(Some(("download", terminal_data)))
                        .await
                }
                KVM_MSD_ACTION_MOUNT => {
                    let requested = req.image.as_deref().ok_or_else(|| {
                        KvmError::new(KVM_ERROR_INVALID_REQUEST, "MSD image name required")
                    })?;
                    let images = self
                        .request_onekvm_json(
                            Method::GET,
                            "/api/msd/images",
                            None,
                            Duration::from_millis(4_000),
                            "One-KVM MSD images",
                        )
                        .await?;
                    let image_id = resolve_onekvm_image_id(&images, requested).ok_or_else(|| {
                        KvmError::new(
                            KVM_ERROR_MSD_NOT_FOUND,
                            format!("MSD image '{requested}' not found"),
                        )
                    })?;
                    let cdrom = req.mode.as_deref() != Some(KVM_MSD_MODE_FLASH);
                    let path = build_msd_images_subpath(&image_id, "/mount");
                    let body = json!({ "cdrom": cdrom, "read_only": cdrom });
                    let res = self
                        .request_onekvm_json(
                            Method::POST,
                            &path,
                            Some(&body),
                            Duration::from_millis(6_000),
                            "One-KVM MSD mount",
                        )
                        .await?;
                    self.fetch_onekvm_msd_projected(Some(("response", res))).await
                }
                KVM_MSD_ACTION_UNMOUNT => {
                    let targets = if let Some(requested) = req.image.as_deref() {
                        let mounted = extract_mounted_targets(&msd_val);
                        let matched_drive = mounted.iter().find(|t| match t {
                            OneKvmUnmountTarget::Drive(Some(id)) => {
                                id == requested || requested.eq_ignore_ascii_case("drive")
                            }
                            OneKvmUnmountTarget::Drive(None) => {
                                requested.eq_ignore_ascii_case("drive")
                            }
                            _ => false,
                        });
                        if let Some(drive_target) = matched_drive {
                            vec![drive_target.clone()]
                        } else {
                            let images = self
                                .request_onekvm_json(
                                    Method::GET,
                                    "/api/msd/images",
                                    None,
                                    Duration::from_millis(4_000),
                                    "One-KVM MSD images",
                                )
                                .await?;
                            let id = resolve_onekvm_image_id(&images, requested).ok_or_else(|| {
                                KvmError::new(
                                    KVM_ERROR_MSD_NOT_FOUND,
                                    format!("MSD image '{requested}' not found"),
                                )
                            })?;
                            vec![OneKvmUnmountTarget::Image(id)]
                        }
                    } else {
                        extract_mounted_targets(&msd_val)
                    };
                    if targets.is_empty() {
                        return Ok(project_onekvm_msd_response(
                            &msd_val,
                            None,
                            Some(("unmounted", json!([]))),
                        ));
                    }
                    let mut last_res = Value::Null;
                    let mut unmounted_labels = Vec::new();
                    for target in &targets {
                        match target {
                            OneKvmUnmountTarget::Image(id) => {
                                let path = build_msd_images_subpath(id, "/mount");
                                last_res = self
                                    .request_onekvm_json(
                                        Method::DELETE,
                                        &path,
                                        None,
                                        Duration::from_millis(5_000),
                                        "One-KVM MSD unmount image",
                                    )
                                    .await?;
                                unmounted_labels.push(id.clone());
                            }
                            OneKvmUnmountTarget::Drive(id_opt) => {
                                last_res = self
                                    .request_onekvm_json(
                                        Method::DELETE,
                                        "/api/msd/drive/mount",
                                        None,
                                        Duration::from_millis(5_000),
                                        "One-KVM MSD unmount drive",
                                    )
                                    .await?;
                                unmounted_labels.push(
                                    id_opt.clone().unwrap_or_else(|| "drive".to_string()),
                                );
                            }
                        }
                    }
                    self.fetch_onekvm_msd_projected(Some((
                        "unmounted",
                        json!({ "ids": unmounted_labels, "response": last_res }),
                    )))
                    .await
                }
                KVM_MSD_ACTION_REMOVE => {
                    let requested = req.image.as_deref().ok_or_else(|| {
                        KvmError::new(KVM_ERROR_INVALID_REQUEST, "MSD image name required")
                    })?;
                    let images = self
                        .request_onekvm_json(
                            Method::GET,
                            "/api/msd/images",
                            None,
                            Duration::from_millis(4_000),
                            "One-KVM MSD images",
                        )
                        .await?;
                    let image_id = resolve_onekvm_image_id(&images, requested).ok_or_else(|| {
                        KvmError::new(
                            KVM_ERROR_MSD_NOT_FOUND,
                            format!("MSD image '{requested}' not found"),
                        )
                    })?;
                    let path = build_msd_images_subpath(&image_id, "");
                    let res = self
                        .request_onekvm_json(
                            Method::DELETE,
                            &path,
                            None,
                            Duration::from_millis(5_000),
                            "One-KVM MSD delete",
                        )
                        .await?;
                    self.fetch_onekvm_msd_projected(Some(("response", res))).await
                }
                _ => Err(KvmError::new(
                    KVM_ERROR_INVALID_REQUEST,
                    "Unsupported MSD action",
                )),
            };
        }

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
                self.request_write_remote(&path).await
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
        self.ensure_protocol_if_unknown().await;
        if self.current_protocol() == KvmProtocol::OneKvmV2 {
            let state = self
                .request_onekvm_json(
                    Method::GET,
                    "/api/atx/status",
                    None,
                    Duration::from_millis(4_000),
                    "One-KVM ATX",
                )
                .await
                .map_err(map_atx_http_error)?;
            let avail = state.get("available").and_then(|v| v.as_bool()) == Some(true)
                && state
                    .get("backend")
                    .and_then(|v| v.as_str())
                    .is_some_and(|b| !b.eq_ignore_ascii_case("none"));
            if !avail {
                return Err(KvmError::new(
                    KVM_ERROR_ATX_UNAVAILABLE,
                    "ATX hardware control is unavailable",
                ));
            }
            if action == KVM_ATX_ACTION_STATUS {
                return Ok(project_onekvm_atx_status(&state));
            }
            let body = build_atx_power_body(&action)?;
            let res = self
                .request_onekvm_json(
                    Method::POST,
                    "/api/atx/power",
                    Some(&body),
                    Duration::from_millis(5_000),
                    "One-KVM ATX power",
                )
                .await
                .map_err(map_atx_http_error)?;
            return Ok(json!({ "action": action, "response": res }));
        }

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
            || !matches!(
                self.config.driver.trim().to_ascii_lowercase().as_str(),
                "" | KVM_BACKEND_AUTO
            )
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
    let Some(res) = val.get("result").unwrap_or(val).as_object() else {
        return (false, false);
    };
    if res.is_empty() {
        return (false, false);
    }
    let enabled = res.get("enabled").and_then(|v| v.as_bool());
    let otg = res.get("otg").and_then(|v| v.as_bool());
    let mode_disabled = res
        .get("type")
        .and_then(|v| v.as_str())
        .is_some_and(|t| matches!(t.to_ascii_lowercase().as_str(), "disabled" | "none" | "non_otg"));
    let has_null_drive = res.get("drive").is_some_and(|v| v.is_null());
    if enabled == Some(false) || otg == Some(false) || mode_disabled || has_null_drive {
        return (false, true);
    }
    let has_positive_evidence = enabled == Some(true)
        || res.get("drive").is_some_and(|v| v.is_object())
        || res.get("storage").is_some_and(|v| v.is_object());
    if has_positive_evidence {
        (true, false)
    } else {
        (false, false)
    }
}

fn map_kvmd_http_error(status: StatusCode, detail: String) -> KvmError {
    let detail_lc = detail.to_ascii_lowercase();
    let code = if status == StatusCode::CONFLICT || detail_lc.contains("busy") {
        KVM_ERROR_MSD_BUSY
    } else if status == StatusCode::NOT_FOUND && detail_lc.contains("image") {
        KVM_ERROR_MSD_NOT_FOUND
    } else {
        KVM_ERROR_HTTP_ERROR
    };
    KvmError::new(code, detail)
}

fn parse_write_remote_line(
    raw_line: &[u8],
    status: StatusCode,
    terminated_by_newline: bool,
) -> Result<Option<Value>, KvmError> {
    let trimmed = std::str::from_utf8(raw_line)
        .map_err(|_| KvmError::new(KVM_ERROR_HTTP_ERROR, "Invalid UTF-8 in KVM write_remote stream"))?
        .trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let val: Value = serde_json::from_str(trimmed).map_err(|_| {
        let msg = if terminated_by_newline {
            "Malformed JSON line in KVM write_remote stream"
        } else {
            "KVM write_remote ended with truncated JSON"
        };
        KvmError::new(KVM_ERROR_HTTP_ERROR, msg)
    })?;
    if val.get("ok").and_then(|v| v.as_bool()) == Some(false) {
        let detail = extract_kvmd_error(&val)
            .unwrap_or_else(|| format!("KVM HTTP {}", status.as_u16()));
        return Err(map_kvmd_http_error(status, detail));
    }
    Ok(Some(val))
}

fn is_incomplete_progress_obj(obj: &Value, parent_completed: bool) -> bool {
    if obj.get("completed").and_then(|v| v.as_bool()) == Some(false)
        || obj.get("done").and_then(|v| v.as_bool()) == Some(false)
        || obj.get("complete").and_then(|v| v.as_bool()) == Some(false)
        || obj.get("in_progress").and_then(|v| v.as_bool()) == Some(true)
    {
        return true;
    }
    if obj
        .get("state")
        .and_then(|v| v.as_str())
        .is_some_and(|s| {
            matches!(
                s.to_ascii_lowercase().as_str(),
                "downloading" | "in_progress" | "pending" | "writing"
            )
        })
    {
        return true;
    }
    let completed_true = parent_completed
        || obj.get("completed").and_then(|v| v.as_bool()) == Some(true)
        || obj.get("done").and_then(|v| v.as_bool()) == Some(true)
        || obj.get("complete").and_then(|v| v.as_bool()) == Some(true);
    let in_storage_true = obj.get("in_storage").and_then(|v| v.as_bool()) == Some(true);
    if !completed_true && !in_storage_true {
        if let Some(size) = obj.get("size").and_then(|v| v.as_u64()).filter(|&s| s > 0) {
            let written = obj.get("written").and_then(|v| v.as_u64()).unwrap_or(0);
            if written < size {
                return true;
            }
        }
    }
    false
}

fn is_incomplete_write_remote_result(res: &Value) -> bool {
    if is_incomplete_progress_obj(res, false) {
        return true;
    }
    let parent_completed = res.get("completed").and_then(|v| v.as_bool()) == Some(true)
        || res.get("done").and_then(|v| v.as_bool()) == Some(true)
        || res.get("complete").and_then(|v| v.as_bool()) == Some(true);
    if let Some(image) = res.get("image") {
        if is_incomplete_progress_obj(image, parent_completed) {
            return true;
        }
    }
    false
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
