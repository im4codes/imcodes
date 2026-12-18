use super::driver::{
    build_kvm_http_client, build_kvm_stream_http_client, map_kvm_http_connect_error,
    map_kvm_http_status_error, read_bounded_json, validate_kvm_endpoint_url, KvmCapturedFrame,
    KvmConfig, KvmDiagnostics, KvmDriver, KvmHidCommand, KvmInputAction, KvmMsdRequest,
    KvmProbeResult, KvmSubsystemDiagnostic,
};
use super::hid::char_to_hid_key;
use super::kvmd_driver::KvmdCompatDriver;
use super::one_kvm_v2::resolve_usb_hid_key;
use super::v4l2_hid_driver::{mouse_button_hid_bit, HidKeyboardState, HidMouseState};
use super::video::pump_mjpeg_response_with_idle_timeout;
use super::{
    KvmError, KVM_ATX_ACTION_POWER, KVM_ATX_ACTION_POWER_LONG, KVM_ATX_ACTION_RESET,
    KVM_ATX_ACTION_STATUS, KVM_BACKEND_JETKVM, KVM_DIAG_HINT_AUTH_FAILED,
    KVM_DIAG_HINT_ATX_UNAVAILABLE, KVM_DIAG_HINT_BACKEND_UNREACHABLE, KVM_DIAG_HINT_NO_SIGNAL_EDID,
    KVM_DIAG_HINT_NON_OTG_MSD, KVM_DIAG_HINT_WEBRTC_SESSION_REQUIRED, KVM_DIAG_STATUS_ERROR,
    KVM_DIAG_STATUS_OK, KVM_DIAG_STATUS_UNAVAILABLE, KVM_DIAG_STATUS_WARNING,
    KVM_ERROR_ATX_UNAVAILABLE, KVM_ERROR_AUTH_FAILED, KVM_ERROR_DRIVER_NOT_IMPLEMENTED,
    KVM_ERROR_HTTP_ERROR, KVM_ERROR_INVALID_REQUEST, KVM_ERROR_INVALID_URL,
    KVM_ERROR_KVM_NOT_CONFIGURED, KVM_ERROR_MSD_NOT_FOUND, KVM_ERROR_MSD_UNAVAILABLE_NON_OTG,
    KVM_ERROR_NO_SIGNAL, KVM_ERROR_WEBRTC_SESSION_REQUIRED, KVM_LIMIT_HID_ABS_MAX,
    KVM_LIMIT_HID_ABS_MIN, KVM_MSD_ACTION_BIND, KVM_MSD_ACTION_LIST, KVM_MSD_ACTION_MOUNT,
    KVM_MSD_ACTION_REMOVE, KVM_MSD_ACTION_STATUS, KVM_MSD_ACTION_UNMOUNT,
    KVM_MSD_ACTION_UPLOAD_URL, KVM_MSD_MODE_CDROM,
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
const JETKVM_STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Default)]
struct JetKvmHidState {
    kbd: HidKeyboardState,
    mouse: HidMouseState,
}

pub struct JetKvmDriver {
    config: KvmConfig,
    http: Client,
    stream_http: Client,
    session_cookie: Arc<Mutex<Option<String>>>,
    hid_state: Arc<Mutex<JetKvmHidState>>,
    rpc_id: AtomicU64,
    stream_idle_timeout: Duration,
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
        let stream_http = build_kvm_stream_http_client(
            config.allow_insecure_tls,
            JETKVM_CONNECT_TIMEOUT,
            JETKVM_STREAM_IDLE_TIMEOUT,
        );
        Self {
            config,
            http,
            stream_http,
            session_cookie: Arc::new(Mutex::new(None)),
            hid_state: Arc::new(Mutex::new(JetKvmHidState::default())),
            rpc_id: AtomicU64::new(0),
            stream_idle_timeout: JETKVM_STREAM_IDLE_TIMEOUT,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_stream_idle_timeout(mut self, stream_idle_timeout: Duration) -> Self {
        self.stream_idle_timeout = stream_idle_timeout;
        self.stream_http = build_kvm_stream_http_client(
            self.config.allow_insecure_tls,
            JETKVM_CONNECT_TIMEOUT,
            stream_idle_timeout,
        );
        self
    }

    fn base_url(&self) -> Result<Url, KvmError> {
        let raw = self.config.explicit_url.as_deref().ok_or_else(|| {
            KvmError::new(
                KVM_ERROR_KVM_NOT_CONFIGURED,
                "JetKVM endpoint URL is not configured",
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
            .map_err(|_| KvmError::new(KVM_ERROR_INVALID_URL, "Invalid JetKVM endpoint path"))
    }

    fn has_configured_auth(&self) -> bool {
        self.config.auth_token.is_some()
            || self.config.auth_cookie.is_some()
            || self.config.password.is_some()
    }

    async fn has_configured_or_session_auth(&self) -> bool {
        self.has_configured_auth() || self.session_cookie.lock().await.is_some()
    }

    /// Validates current credentials against JetKVM's protected `GET /device` endpoint.
    /// If unauthorized and a password is configured, attempts login and retries once.
    async fn verify_protected_device_access(&self, base: &Url) -> Result<(), KvmError> {
        let url = self.endpoint(base, "/device")?;
        let mut attempted_login = false;
        loop {
            let resp = self
                .http
                .get(url.clone())
                .headers(self.auth_headers().await)
                .send()
                .await
                .map_err(|e| map_kvm_http_connect_error(&e, "JetKVM device check"))?;
            let status = resp.status();
            if status.is_success() {
                let _ = read_bounded_json(resp, MAX_JETKVM_JSON_BYTES, "JetKVM device check").await?;
                return Ok(());
            }
            if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                if !attempted_login && self.try_login(base).await? {
                    attempted_login = true;
                    continue;
                }
                return Err(KvmError::new(
                    KVM_ERROR_AUTH_FAILED,
                    "JetKVM authentication required or session invalid",
                ));
            }
            return Err(map_kvm_http_status_error(status, "", "JetKVM device check"));
        }
    }

    async fn auth_headers(&self) -> HeaderMap {
        let mut headers = HeaderMap::new();
        // Prefer a freshly obtained runtime session cookie over stale configured credentials.
        if let Some(runtime_cookie) = self.session_cookie.lock().await.clone() {
            if let Ok(val) = HeaderValue::from_str(&runtime_cookie) {
                headers.insert(COOKIE, val);
            }
            return headers;
        }
        if let Some(ref token) = self.config.auth_token {
            if let Ok(val) = HeaderValue::from_str(&format!("Bearer {token}")) {
                headers.insert(AUTHORIZATION, val);
            }
            return headers;
        }
        if let Some(ref cookie) = self.config.auth_cookie {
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
        let url = self.endpoint(base, "/auth/login-local")?;
        let resp = self
            .http
            .post(url)
            .json(&json!({ "password": pass }))
            .send()
            .await
            .map_err(|e| map_kvm_http_connect_error(&e, "JetKVM login"))?;
        let status = resp.status();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                "JetKVM login rejected password",
            ));
        }
        if !status.is_success() {
            return Err(map_kvm_http_status_error(status, "", "JetKVM login"));
        }
        if let Some(cookie) = resp
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .and_then(|v| v.to_str().ok())
            .and_then(|raw| raw.split(';').next())
            .map(str::to_string)
        {
            *self.session_cookie.lock().await = Some(cookie);
            return Ok(true);
        }
        Err(KvmError::new(
            KVM_ERROR_AUTH_FAILED,
            "JetKVM login succeeded without session cookie",
        ))
    }

    async fn request_json(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        ctx: &str,
    ) -> Result<Value, KvmError> {
        let base = self.base_url()?;
        let url = self.endpoint(&base, path)?;
        let mut attempted_login = false;
        loop {
            let mut req = self
                .http
                .request(method.clone(), url.clone())
                .headers(self.auth_headers().await);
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
            if status == StatusCode::NOT_FOUND || status == StatusCode::METHOD_NOT_ALLOWED {
                return Err(KvmError::new(
                    KVM_ERROR_WEBRTC_SESSION_REQUIRED,
                    format!("{ctx}: JetKVM HTTP endpoint unavailable (WebRTC session required)"),
                ));
            }
            if !status.is_success() {
                return Err(map_kvm_http_status_error(status, "", ctx));
            }
            return read_bounded_json(resp, MAX_JETKVM_JSON_BYTES, ctx).await;
        }
    }

    /// Strict JSON-RPC 2.0 call: verifies `jsonrpc == "2.0"`, matching integer `id`,
    /// presence of either `result` or `error`, and rejects business-level `{ ok: false }`.
    async fn json_rpc(&self, method: &str, params: Value, ctx: &str) -> Result<Value, KvmError> {
        let id = self.rpc_id.fetch_add(1, Ordering::Relaxed) + 1;
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let resp = self
            .request_json(Method::POST, "/api/rpc", Some(payload), ctx)
            .await?;
        let Some(obj) = resp.as_object() else {
            return Err(KvmError::new(
                KVM_ERROR_HTTP_ERROR,
                format!("{ctx}: JSON-RPC response is not an object"),
            ));
        };
        if obj.get("jsonrpc").and_then(|v| v.as_str()) != Some("2.0") {
            return Err(KvmError::new(
                KVM_ERROR_HTTP_ERROR,
                format!("{ctx}: JSON-RPC response missing jsonrpc='2.0'"),
            ));
        }
        if obj.get("id").and_then(|v| v.as_u64()) != Some(id) {
            return Err(KvmError::new(
                KVM_ERROR_HTTP_ERROR,
                format!("{ctx}: JSON-RPC response id mismatch (expected {id})"),
            ));
        }
        if let Some(err) = obj.get("error").filter(|v| !v.is_null()) {
            let msg = err
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("JetKVM JSON-RPC error");
            return Err(KvmError::new(KVM_ERROR_HTTP_ERROR, format!("{ctx}: {msg}")));
        }
        let Some(result) = obj.get("result") else {
            return Err(KvmError::new(
                KVM_ERROR_HTTP_ERROR,
                format!("{ctx}: JSON-RPC response missing both result and error"),
            ));
        };
        if result.get("ok").and_then(|v| v.as_bool()) == Some(false) {
            let msg = result
                .get("message")
                .or_else(|| result.get("error"))
                .and_then(|v| v.as_str())
                .unwrap_or("JetKVM RPC operation failed");
            return Err(KvmError::new(KVM_ERROR_HTTP_ERROR, format!("{ctx}: {msg}")));
        }
        Ok(result.clone())
    }

    fn scale_abs(val: i32) -> i32 {
        let clamped = val.clamp(KVM_LIMIT_HID_ABS_MIN, KVM_LIMIT_HID_ABS_MAX);
        (((clamped - KVM_LIMIT_HID_ABS_MIN) as i64 * 32_767)
            / (KVM_LIMIT_HID_ABS_MAX - KVM_LIMIT_HID_ABS_MIN) as i64)
            .clamp(0, 32_767) as i32
    }

    fn is_public_identification_only(status: &Value) -> bool {
        let Some(obj) = status.as_object() else {
            return false;
        };
        let has_public_id = obj.contains_key("isSetup") || obj.contains_key("sku");
        let has_capabilities = [
            "videoReady",
            "mjpeg",
            "webrtcOnly",
            "hid",
            "msd",
            "atx",
            "capabilities",
        ]
        .iter()
        .any(|k| obj.contains_key(*k));
        has_public_id && !has_capabilities
    }

    fn has_any_capability_field(status: &Value) -> bool {
        let Some(obj) = status.as_object() else {
            return false;
        };
        [
            "videoReady",
            "mjpeg",
            "webrtcOnly",
            "hid",
            "msd",
            "atx",
            "capabilities",
        ]
        .iter()
        .any(|k| obj.contains_key(*k))
    }

    pub(crate) fn is_positive_identification(probe: &KvmProbeResult) -> bool {
        if probe.available && probe.backend.as_deref() == Some(KVM_BACKEND_JETKVM) {
            return true;
        }
        probe.backend.as_deref() == Some(KVM_BACKEND_JETKVM)
            && probe.diagnostic_error.as_ref().is_some_and(|e| {
                matches!(
                    e.code,
                    KVM_ERROR_AUTH_FAILED | KVM_ERROR_WEBRTC_SESSION_REQUIRED
                )
            })
    }

    fn unavailable_probe(&self, err: KvmError, detail_hint: Option<&'static str>) -> KvmProbeResult {
        let hint = detail_hint.unwrap_or(if err.code == KVM_ERROR_AUTH_FAILED {
            KVM_DIAG_HINT_AUTH_FAILED
        } else if err.code == KVM_ERROR_WEBRTC_SESSION_REQUIRED {
            KVM_DIAG_HINT_WEBRTC_SESSION_REQUIRED
        } else {
            KVM_DIAG_HINT_BACKEND_UNREACHABLE
        });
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
                hints: vec![hint.to_string()],
                ..Default::default()
            }),
            ..Default::default()
        }
    }

    fn keyboard_report_payload(report: [u8; 8]) -> Value {
        let keys: Vec<u8> = report[2..8].iter().copied().filter(|&k| k != 0).collect();
        json!({
            "keys": keys,
            "modifier": report[0],
        })
    }

    async fn send_keyboard_report(&self, report: [u8; 8]) -> Result<(), KvmError> {
        let _ = self
            .json_rpc(
                "keyboardReport",
                Self::keyboard_report_payload(report),
                "JetKVM keyboard",
            )
            .await?;
        Ok(())
    }

    async fn send_abs_mouse_report(&self, buttons: u8, abs_x: i16, abs_y: i16) -> Result<(), KvmError> {
        let _ = self
            .json_rpc(
                "absMouseReport",
                json!({
                    "x": abs_x.clamp(0, 32_767),
                    "y": abs_y.clamp(0, 32_767),
                    "buttons": buttons & 0x1F,
                }),
                "JetKVM mouse",
            )
            .await?;
        Ok(())
    }

    async fn send_rel_mouse_report(&self, buttons: u8, dx: i32, dy: i32) -> Result<(), KvmError> {
        let _ = self
            .json_rpc(
                "relMouseReport",
                json!({
                    "dx": dx.clamp(-127, 127),
                    "dy": dy.clamp(-127, 127),
                    "buttons": buttons & 0x1F,
                }),
                "JetKVM mouse",
            )
            .await?;
        Ok(())
    }

    pub async fn release_all(&self) -> Result<(), KvmError> {
        let mut st = self.hid_state.lock().await;
        let kb_rep = st.kbd.release_all();
        st.mouse.buttons = 0;
        let kb_res = self.send_keyboard_report(kb_rep).await;
        let ms_res = self
            .send_abs_mouse_report(0, st.mouse.last_abs_x, st.mouse.last_abs_y)
            .await;
        kb_res.and(ms_res)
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
                .request_json(Method::GET, "/device/status", None, "JetKVM probe")
                .await
            {
                Ok(v) => v,
                Err(err) => return self.unavailable_probe(err, None),
            };

            if !status.is_object() {
                return self.unavailable_probe(
                    KvmError::new(
                        KVM_ERROR_HTTP_ERROR,
                        "JetKVM /device/status returned non-object JSON",
                    ),
                    Some(KVM_DIAG_HINT_BACKEND_UNREACHABLE),
                );
            }

            // Upstream JetKVM public GET /device/status only returns { isSetup, sku }.
            // Validate existing cookie/token (or login password) against protected GET /device
            // before distinguishing auth_failed from webrtc_session_required.
            if Self::is_public_identification_only(&status) {
                if self.has_configured_or_session_auth().await {
                    let base = match self.base_url() {
                        Ok(b) => b,
                        Err(err) => return self.unavailable_probe(err, None),
                    };
                    if let Err(err) = self.verify_protected_device_access(&base).await {
                        return self.unavailable_probe(err, Some(KVM_DIAG_HINT_AUTH_FAILED));
                    }
                    // Authenticated on upstream JetKVM whose media/HID run over WebRTC DataChannel.
                    return KvmProbeResult {
                        available: false,
                        backend: Some(KVM_BACKEND_JETKVM.to_string()),
                        diagnostic_error: Some(KvmError::new(
                            KVM_ERROR_WEBRTC_SESSION_REQUIRED,
                            "JetKVM firmware authenticated; media/control require a WebRTC session",
                        )),
                        diagnostics: Some(KvmDiagnostics {
                            video: Some(KvmSubsystemDiagnostic {
                                status: KVM_DIAG_STATUS_WARNING.to_string(),
                                mode: Some("webrtc_only".to_string()),
                                code: Some(KVM_ERROR_WEBRTC_SESSION_REQUIRED.to_string()),
                                detail: Some(
                                    "Upstream JetKVM /device/status only exposes public setup info; WebRTC session required"
                                        .to_string(),
                                ),
                            }),
                            backend: Some(KvmSubsystemDiagnostic {
                                status: KVM_DIAG_STATUS_WARNING.to_string(),
                                mode: Some(KVM_BACKEND_JETKVM.to_string()),
                                code: Some(KVM_ERROR_WEBRTC_SESSION_REQUIRED.to_string()),
                                detail: status.get("sku").and_then(|v| v.as_str()).map(str::to_string),
                            }),
                            hints: vec![KVM_DIAG_HINT_WEBRTC_SESSION_REQUIRED.to_string()],
                            ..Default::default()
                        }),
                        ..Default::default()
                    };
                }
                return self.unavailable_probe(
                    KvmError::new(
                        KVM_ERROR_AUTH_FAILED,
                        "JetKVM public /device/status only identifies device; authentication required",
                    ),
                    Some(KVM_DIAG_HINT_AUTH_FAILED),
                );
            }

            if !Self::has_any_capability_field(&status) {
                return self.unavailable_probe(
                    KvmError::new(
                        KVM_ERROR_HTTP_ERROR,
                        "JetKVM /device/status missing capability fields",
                    ),
                    Some(KVM_DIAG_HINT_BACKEND_UNREACHABLE),
                );
            }

            // Fail-closed capability extraction: every flag defaults to FALSE unless explicitly true.
            let webrtc_only = status
                .get("webrtcOnly")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let mjpeg_supported = status
                .get("mjpeg")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let video_ready = status
                .get("videoReady")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let hid_supported = status
                .get("hid")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let atx_supported = status
                .get("atx")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let msd_supported = status
                .get("msd")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            let mut hints = Vec::new();
            let video_diag = if webrtc_only && !mjpeg_supported {
                hints.push(KVM_DIAG_HINT_WEBRTC_SESSION_REQUIRED.to_string());
                KvmSubsystemDiagnostic {
                    status: KVM_DIAG_STATUS_WARNING.to_string(),
                    mode: Some("webrtc_only".to_string()),
                    code: Some(KVM_ERROR_WEBRTC_SESSION_REQUIRED.to_string()),
                    detail: Some("JetKVM firmware requires a WebRTC media session".to_string()),
                }
            } else if !video_ready {
                hints.push(KVM_DIAG_HINT_NO_SIGNAL_EDID.to_string());
                KvmSubsystemDiagnostic {
                    status: KVM_DIAG_STATUS_WARNING.to_string(),
                    mode: Some(if mjpeg_supported { "http_mjpeg" } else { "webrtc" }.to_string()),
                    code: Some(KVM_ERROR_NO_SIGNAL.to_string()),
                    detail: Some("JetKVM reports no active HDMI video signal".to_string()),
                }
            } else if mjpeg_supported {
                KvmSubsystemDiagnostic {
                    status: KVM_DIAG_STATUS_OK.to_string(),
                    mode: Some("http_mjpeg".to_string()),
                    code: None,
                    detail: None,
                }
            } else {
                KvmSubsystemDiagnostic {
                    status: KVM_DIAG_STATUS_UNAVAILABLE.to_string(),
                    mode: None,
                    code: Some(KVM_ERROR_WEBRTC_SESSION_REQUIRED.to_string()),
                    detail: Some("HTTP MJPEG not advertised by JetKVM firmware".to_string()),
                }
            };

            if !msd_supported {
                hints.push(KVM_DIAG_HINT_NON_OTG_MSD.to_string());
            }
            if !atx_supported {
                hints.push(KVM_DIAG_HINT_ATX_UNAVAILABLE.to_string());
            }

            let any_http_ready =
                (mjpeg_supported && video_ready) || hid_supported || msd_supported || atx_supported;

            KvmProbeResult {
                available: any_http_ready,
                backend: Some(KVM_BACKEND_JETKVM.to_string()),
                video_mjpeg: mjpeg_supported && video_ready,
                video_h264: false,
                hid: hid_supported && !webrtc_only,
                msd: msd_supported,
                msd_non_otg: !msd_supported,
                atx: atx_supported,
                diagnostic_error: (!any_http_ready && webrtc_only).then(|| {
                    KvmError::new(
                        KVM_ERROR_WEBRTC_SESSION_REQUIRED,
                        "JetKVM firmware requires a WebRTC session",
                    )
                }),
                diagnostics: Some(KvmDiagnostics {
                    video: Some(video_diag),
                    hid: Some(KvmSubsystemDiagnostic {
                        status: if hid_supported && !webrtc_only {
                            KVM_DIAG_STATUS_OK
                        } else if webrtc_only {
                            KVM_DIAG_STATUS_WARNING
                        } else {
                            KVM_DIAG_STATUS_UNAVAILABLE
                        }
                        .to_string(),
                        mode: Some(
                            if webrtc_only {
                                "webrtc_datachannel"
                            } else if hid_supported {
                                "json_rpc"
                            } else {
                                "unavailable"
                            }
                            .to_string(),
                        ),
                        code: webrtc_only
                            .then(|| KVM_ERROR_WEBRTC_SESSION_REQUIRED.to_string()),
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
                        mode: atx_supported.then(|| "json_rpc".to_string()),
                        code: (!atx_supported).then(|| KVM_ERROR_ATX_UNAVAILABLE.to_string()),
                        detail: None,
                    }),
                    backend: Some(KvmSubsystemDiagnostic {
                        status: if any_http_ready {
                            KVM_DIAG_STATUS_OK
                        } else {
                            KVM_DIAG_STATUS_WARNING
                        }
                        .to_string(),
                        mode: Some(KVM_BACKEND_JETKVM.to_string()),
                        code: (!any_http_ready && webrtc_only)
                            .then(|| KVM_ERROR_WEBRTC_SESSION_REQUIRED.to_string()),
                        detail: status
                            .get("version")
                            .or_else(|| status.get("sku"))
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
            let url = self.endpoint(&base, "/api/snapshot")?;
            let mut attempted_login = false;
            loop {
                let resp = self
                    .http
                    .get(url.clone())
                    .headers(self.auth_headers().await)
                    .send()
                    .await
                    .map_err(|e| map_kvm_http_connect_error(&e, "JetKVM snapshot"))?;
                let status = resp.status();
                if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                    if !attempted_login && self.try_login(&base).await? {
                        attempted_login = true;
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
                        "JetKVM firmware requires a WebRTC media session (HTTP snapshot unavailable)",
                    ));
                }
                if !status.is_success() {
                    return Err(map_kvm_http_status_error(status, "", "JetKVM snapshot"));
                }
                return KvmdCompatDriver::read_bounded_jpeg_response(resp).await;
            }
        })
    }

    fn start_stream(
        &self,
        frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
        stop_rx: watch::Receiver<bool>,
    ) -> BoxFuture<'_, Result<(), KvmError>> {
        Box::pin(async move {
            let base = self.base_url()?;
            let url = self.endpoint(&base, "/api/stream/mjpeg")?;
            let mut attempted_login = false;
            let resp = loop {
                let resp = self
                    .stream_http
                    .get(url.clone())
                    .headers(self.auth_headers().await)
                    .send()
                    .await
                    .map_err(|e| map_kvm_http_connect_error(&e, "JetKVM stream"))?;
                let status = resp.status();
                if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                    if !attempted_login && self.try_login(&base).await? {
                        attempted_login = true;
                        continue;
                    }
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
                break resp;
            };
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
            let mut st = self.hid_state.lock().await;
            match cmd {
                KvmHidCommand::MouseMoveAbs { x, y } => {
                    let sx = Self::scale_abs(x) as i16;
                    let sy = Self::scale_abs(y) as i16;
                    let res = self.send_abs_mouse_report(st.mouse.buttons, sx, sy).await;
                    if res.is_ok() {
                        st.mouse.last_abs_x = sx;
                        st.mouse.last_abs_y = sy;
                    } else {
                        st.mouse.buttons = 0;
                    }
                    res
                }
                KvmHidCommand::MouseMoveRel { dx, dy } => {
                    let res = self.send_rel_mouse_report(st.mouse.buttons, dx, dy).await;
                    if res.is_err() {
                        st.mouse.buttons = 0;
                    }
                    res
                }
                KvmHidCommand::MouseButton { button, action } => {
                    let bit = mouse_button_hid_bit(&button)?;
                    match action {
                        KvmInputAction::Pressed => {
                            let next_buttons = st.mouse.buttons | bit;
                            let res = self
                                .send_abs_mouse_report(
                                    next_buttons,
                                    st.mouse.last_abs_x,
                                    st.mouse.last_abs_y,
                                )
                                .await;
                            if res.is_ok() {
                                st.mouse.buttons = next_buttons;
                            } else {
                                st.mouse.buttons = 0;
                            }
                            res
                        }
                        KvmInputAction::Released => {
                            let next_buttons = st.mouse.buttons & !bit;
                            let res = self
                                .send_abs_mouse_report(
                                    next_buttons,
                                    st.mouse.last_abs_x,
                                    st.mouse.last_abs_y,
                                )
                                .await;
                            if res.is_ok() {
                                st.mouse.buttons = next_buttons;
                            } else {
                                st.mouse.buttons = 0;
                            }
                            res
                        }
                        KvmInputAction::Click => {
                            let down_buttons = st.mouse.buttons | bit;
                            let res = self
                                .send_abs_mouse_report(
                                    down_buttons,
                                    st.mouse.last_abs_x,
                                    st.mouse.last_abs_y,
                                )
                                .await;
                            if res.is_err() {
                                st.mouse.buttons = 0;
                                return res;
                            }
                            tokio::time::sleep(Duration::from_millis(12)).await;
                            let up_buttons = st.mouse.buttons;
                            let res_up = self
                                .send_abs_mouse_report(
                                    up_buttons,
                                    st.mouse.last_abs_x,
                                    st.mouse.last_abs_y,
                                )
                                .await;
                            if res_up.is_err() {
                                st.mouse.buttons = 0;
                            }
                            res_up
                        }
                    }
                }
                KvmHidCommand::MouseWheel { delta_x, delta_y } => {
                    let res = self
                        .json_rpc(
                            "wheelReport",
                            json!({
                                "wheelX": delta_x.clamp(-127, 127),
                                "wheelY": delta_y.clamp(-127, 127),
                                "buttons": st.mouse.buttons & 0x1F,
                            }),
                            "JetKVM wheel",
                        )
                        .await;
                    if res.is_err() {
                        st.mouse.buttons = 0;
                    }
                    res.map(|_| ())
                }
                KvmHidCommand::Key { key, action } => {
                    let (keycode, mod_bit) = resolve_usb_hid_key(&key)?;
                    match action {
                        KvmInputAction::Pressed => {
                            let prev = st.kbd.clone();
                            let rep = st.kbd.apply(keycode, mod_bit, true);
                            let res = self.send_keyboard_report(rep).await;
                            if res.is_err() {
                                st.kbd = prev;
                            }
                            res
                        }
                        KvmInputAction::Released => {
                            let rep = st.kbd.apply(keycode, mod_bit, false);
                            let res = self.send_keyboard_report(rep).await;
                            if res.is_err() {
                                st.kbd.release_all();
                            }
                            res
                        }
                        KvmInputAction::Click => {
                            let prev = st.kbd.clone();
                            let down = st.kbd.apply(keycode, mod_bit, true);
                            if let Err(err) = self.send_keyboard_report(down).await {
                                st.kbd = prev;
                                return Err(err);
                            }
                            tokio::time::sleep(Duration::from_millis(12)).await;
                            // Restore previously held keys/modifiers accurately.
                            let up = prev.to_report();
                            st.kbd = prev;
                            let res_up = self.send_keyboard_report(up).await;
                            if res_up.is_err() {
                                st.kbd.release_all();
                            }
                            res_up
                        }
                    }
                }
                KvmHidCommand::TypeText { text } => {
                    for ch in text.chars() {
                        let Some((key_name, need_shift)) = char_to_hid_key(ch) else {
                            continue;
                        };
                        let (keycode, mod_bit) = resolve_usb_hid_key(key_name)?;
                        let eff_mod = if need_shift { mod_bit | 0x02 } else { mod_bit };
                        let prev = st.kbd.clone();
                        let down = st.kbd.apply(keycode, eff_mod, true);
                        if let Err(err) = self.send_keyboard_report(down).await {
                            st.kbd = prev;
                            return Err(err);
                        }
                        tokio::time::sleep(Duration::from_millis(8)).await;
                        let up = prev.to_report();
                        st.kbd = prev;
                        if let Err(err) = self.send_keyboard_report(up).await {
                            st.kbd.release_all();
                            return Err(err);
                        }
                    }
                    Ok(())
                }
            }
        })
    }

    fn msd(&self, req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
        Box::pin(async move {
            match req.action.as_str() {
                KVM_MSD_ACTION_STATUS => self.json_rpc("getVirtualMediaState", json!({}), "JetKVM MSD status").await,
                KVM_MSD_ACTION_LIST => self.json_rpc("listStorageFiles", json!({}), "JetKVM MSD list").await,
                KVM_MSD_ACTION_MOUNT => {
                    let image = req
                        .image
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            KvmError::new(KVM_ERROR_MSD_NOT_FOUND, "MSD image name is required")
                        })?;
                    let mode = if req.mode.as_deref() == Some(KVM_MSD_MODE_CDROM) {
                        "CDROM"
                    } else {
                        "Disk"
                    };
                    self.json_rpc(
                        "mountWithStorage",
                        json!({ "filename": image, "mode": mode }),
                        "JetKVM MSD mount",
                    )
                    .await
                }
                KVM_MSD_ACTION_UNMOUNT => {
                    self.json_rpc("unmountImage", json!({}), "JetKVM MSD unmount")
                        .await
                }
                KVM_MSD_ACTION_UPLOAD_URL | KVM_MSD_ACTION_BIND | KVM_MSD_ACTION_REMOVE => {
                    Err(KvmError::new(
                        KVM_ERROR_DRIVER_NOT_IMPLEMENTED,
                        format!(
                            "JetKVM JSON-RPC adapter does not support MSD action '{}'",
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
            match action.as_str() {
                KVM_ATX_ACTION_STATUS => {
                    self.json_rpc("getATXState", json!({}), "JetKVM ATX status")
                        .await
                }
                KVM_ATX_ACTION_POWER => {
                    self.json_rpc("setATXPowerAction", json!({ "action": "power-short" }), "JetKVM ATX power")
                        .await
                }
                KVM_ATX_ACTION_POWER_LONG => {
                    self.json_rpc("setATXPowerAction", json!({ "action": "power-long" }), "JetKVM ATX power_long")
                        .await
                }
                KVM_ATX_ACTION_RESET => {
                    self.json_rpc("setATXPowerAction", json!({ "action": "reset" }), "JetKVM ATX reset")
                        .await
                }
                other => Err(KvmError::new(
                    KVM_ERROR_INVALID_REQUEST,
                    format!("Unsupported ATX action: {other}"),
                )),
            }
        })
    }
}

#[allow(dead_code)]
fn _keep_unused_atx_error_import() -> &'static str {
    KVM_ERROR_ATX_UNAVAILABLE
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn read_http_request(stream: &mut tokio::net::TcpStream) -> (String, String, String) {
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
            return (String::new(), String::new(), String::new());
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
        (method, path, body)
    }

    #[tokio::test]
    async fn jetkvm_public_status_requires_auth_and_never_defaults_capabilities_true() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let payload = Arc::new(Mutex::new(r#"{"isSetup":true,"sku":"jetkvm-v1"}"#.to_string()));
        let payload_srv = Arc::clone(&payload);

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let payload = Arc::clone(&payload_srv);
                tokio::spawn(async move {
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
                    let Some(end) = header_end else { return; };
                    let header_str = String::from_utf8_lossy(&buf[..end]).to_string();
                    let mut lines = header_str.lines();
                    let req_line = lines.next().unwrap_or("");
                    let mut parts = req_line.split_whitespace();
                    let method = parts.next().unwrap_or("");
                    let path = parts.next().unwrap_or("");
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
                        if n == 0 { break; }
                        buf.extend_from_slice(&tmp[..n]);
                    }
                    let body = String::from_utf8_lossy(&buf[end..buf.len().min(end + content_len)]).to_string();
                    let has_valid_cookie = header_str.contains("authToken=good-cookie");

                    if path == "/device/status" {
                        let resp_body = payload.lock().await.clone();
                        let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
                        let _ = stream.write_all(resp.as_bytes()).await;
                    } else if path == "/device" && method == "GET" {
                        if has_valid_cookie {
                            let resp_body = r#"{"deviceId":"jk-1","sku":"jetkvm-v1"}"#;
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        } else {
                            let resp = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                    } else if path == "/auth/login-local" && method == "POST" {
                        if body.contains("\"correct-pw\"") {
                            let resp_body = r#"{"ok":true}"#;
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: authToken=good-cookie; Path=/\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        } else {
                            let resp = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                    } else {
                        let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(resp.as_bytes()).await;
                    }
                });
            }
        });

        let driver = JetKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_JETKVM.to_string(),
            explicit_url: Some(format!("http://{addr}")),
            auto_discover: false,
            ..KvmConfig::default()
        });

        // Public { isSetup, sku } without auth -> MUST fail closed with auth_failed
        let p_pub = driver.probe().await;
        assert!(!p_pub.available);
        assert_eq!(p_pub.diagnostic_error.unwrap().code, KVM_ERROR_AUTH_FAILED);

        // Public { isSetup, sku } + valid auth_cookie -> authenticates via GET /device and reports webrtc_session_required (NO default caps true!)
        let cookie_ok = JetKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_JETKVM.to_string(),
            explicit_url: Some(format!("http://{addr}")),
            auth_cookie: Some("authToken=good-cookie".to_string()),
            auto_discover: false,
            ..KvmConfig::default()
        });
        let p_cookie_ok = cookie_ok.probe().await;
        assert!(!p_cookie_ok.available);
        assert!(!p_cookie_ok.video_mjpeg && !p_cookie_ok.hid && !p_cookie_ok.msd && !p_cookie_ok.atx);
        assert_eq!(p_cookie_ok.diagnostic_error.unwrap().code, KVM_ERROR_WEBRTC_SESSION_REQUIRED);

        // Public { isSetup, sku } + stale/invalid cookie -> auth_failed
        let cookie_bad = JetKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_JETKVM.to_string(),
            explicit_url: Some(format!("http://{addr}")),
            auth_cookie: Some("authToken=expired".to_string()),
            auto_discover: false,
            ..KvmConfig::default()
        });
        let p_cookie_bad = cookie_bad.probe().await;
        assert!(!p_cookie_bad.available);
        assert_eq!(p_cookie_bad.diagnostic_error.unwrap().code, KVM_ERROR_AUTH_FAILED);

        // Public { isSetup, sku } + valid password -> logs in, verifies GET /device, returns webrtc_session_required
        let pw_ok = JetKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_JETKVM.to_string(),
            explicit_url: Some(format!("http://{addr}")),
            password: Some("correct-pw".to_string()),
            auto_discover: false,
            ..KvmConfig::default()
        });
        let p_pw_ok = pw_ok.probe().await;
        assert!(!p_pw_ok.available);
        assert!(!p_pw_ok.video_mjpeg && !p_pw_ok.hid && !p_pw_ok.msd && !p_pw_ok.atx);
        assert_eq!(p_pw_ok.diagnostic_error.unwrap().code, KVM_ERROR_WEBRTC_SESSION_REQUIRED);

        // Public { isSetup, sku } + wrong password -> auth_failed
        let pw_bad = JetKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_JETKVM.to_string(),
            explicit_url: Some(format!("http://{addr}")),
            password: Some("wrong-pw".to_string()),
            auto_discover: false,
            ..KvmConfig::default()
        });
        let p_pw_bad = pw_bad.probe().await;
        assert!(!p_pw_bad.available);
        assert_eq!(p_pw_bad.diagnostic_error.unwrap().code, KVM_ERROR_AUTH_FAILED);

        // Stale configured auth_cookie + valid password -> retry MUST use freshly issued session cookie!
        let stale_cookie_valid_pw = JetKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_JETKVM.to_string(),
            explicit_url: Some(format!("http://{addr}")),
            auth_cookie: Some("authToken=expired".to_string()),
            password: Some("correct-pw".to_string()),
            auto_discover: false,
            ..KvmConfig::default()
        });
        let p_stale_cookie = stale_cookie_valid_pw.probe().await;
        assert!(!p_stale_cookie.available);
        assert_eq!(
            p_stale_cookie.diagnostic_error.unwrap().code,
            KVM_ERROR_WEBRTC_SESSION_REQUIRED,
            "fresh login cookie must override stale configured auth_cookie"
        );
        assert_eq!(
            stale_cookie_valid_pw.auth_headers().await.get(COOKIE).and_then(|v| v.to_str().ok()),
            Some("authToken=good-cookie")
        );

        // Stale configured auth_token + valid password -> retry MUST replace stale Bearer token with fresh session cookie!
        let stale_token_valid_pw = JetKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_JETKVM.to_string(),
            explicit_url: Some(format!("http://{addr}")),
            auth_token: Some("expired-bearer".to_string()),
            password: Some("correct-pw".to_string()),
            auto_discover: false,
            ..KvmConfig::default()
        });
        let p_stale_token = stale_token_valid_pw.probe().await;
        assert!(!p_stale_token.available);
        assert_eq!(
            p_stale_token.diagnostic_error.unwrap().code,
            KVM_ERROR_WEBRTC_SESSION_REQUIRED,
            "fresh login cookie must override stale configured auth_token"
        );
        let refreshed_hdrs = stale_token_valid_pw.auth_headers().await;
        assert!(refreshed_hdrs.get(AUTHORIZATION).is_none(), "stale Bearer token must not be sent after re-login");
        assert_eq!(
            refreshed_hdrs.get(COOKIE).and_then(|v| v.to_str().ok()),
            Some("authToken=good-cookie")
        );

        // Empty {} -> MUST fail closed, no capabilities true
        *payload.lock().await = "{}".to_string();
        let p_empty = driver.probe().await;
        assert!(!p_empty.available);
        assert!(!p_empty.video_mjpeg && !p_empty.hid && !p_empty.msd && !p_empty.atx);

        // Only webrtcOnly: true -> reports webrtc_session_required diagnostic
        *payload.lock().await = r#"{"webrtcOnly":true}"#.to_string();
        let p_rtc = driver.probe().await;
        assert!(!p_rtc.available);
        assert!(!p_rtc.video_mjpeg && !p_rtc.hid && !p_rtc.msd && !p_rtc.atx);
        assert_eq!(p_rtc.diagnostic_error.unwrap().code, KVM_ERROR_WEBRTC_SESSION_REQUIRED);

        // Explicit full capabilities -> reports exact flags
        *payload.lock().await = r#"{"mjpeg":true,"videoReady":true,"hid":true,"msd":true,"atx":false,"version":"0.4"}"#.to_string();
        let p_ok = driver.probe().await;
        assert!(p_ok.available);
        assert!(p_ok.video_mjpeg && p_ok.hid && p_ok.msd && !p_ok.atx);

        server.abort();
    }

    #[tokio::test]
    async fn jetkvm_validates_rpc_envelope_and_preserves_modifiers_and_mouse_drag_and_long_stream() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let rpc_calls = Arc::new(Mutex::new(Vec::<Value>::new()));
        let rpc_mode = Arc::new(Mutex::new("ok"));

        let calls_srv = Arc::clone(&rpc_calls);
        let mode_srv = Arc::clone(&rpc_mode);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let calls = Arc::clone(&calls_srv);
                let mode = Arc::clone(&mode_srv);
                tokio::spawn(async move {
                    let (_m, path, body) = read_http_request(&mut stream).await;
                    if path == "/api/rpc" {
                        let req: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                        let id = req.get("id").cloned().unwrap_or(json!(0));
                        calls.lock().await.push(req);
                        let cur = *mode.lock().await;
                        let resp_body = match cur {
                            "wrong_id" => json!({"jsonrpc":"2.0","id":999,"result":{}}).to_string(),
                            "empty_obj" => json!({"jsonrpc":"2.0","id":id}).to_string(),
                            "biz_fail" => json!({"jsonrpc":"2.0","id":id,"result":{"ok":false,"message":"denied"}}).to_string(),
                            _ => json!({"jsonrpc":"2.0","id":id,"result":{"ok":true}}).to_string(),
                        };
                        let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
                        let _ = stream.write_all(resp.as_bytes()).await;
                    } else if path == "/api/stream/mjpeg" {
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
                            tokio::time::sleep(Duration::from_millis(750)).await;
                        }
                    } else {
                        let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(resp.as_bytes()).await;
                    }
                });
            }
        });

        let driver = JetKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_JETKVM.to_string(),
            explicit_url: Some(format!("http://{addr}")),
            auto_discover: false,
            ..KvmConfig::default()
        })
        .with_stream_idle_timeout(Duration::from_secs(3));

        // 1. Ctrl+C preserves Ctrl modifier and releasing C keeps Ctrl held!
        driver
            .send_hid(KvmHidCommand::Key {
                key: "ControlLeft".to_string(),
                action: KvmInputAction::Pressed,
            })
            .await
            .unwrap();
        driver
            .send_hid(KvmHidCommand::Key {
                key: "KeyC".to_string(),
                action: KvmInputAction::Pressed,
            })
            .await
            .unwrap();
        driver
            .send_hid(KvmHidCommand::Key {
                key: "KeyC".to_string(),
                action: KvmInputAction::Released,
            })
            .await
            .unwrap();
        driver.release_all().await.unwrap();

        // 2. Left mouse drag preserves buttons=1 across move!
        driver
            .send_hid(KvmHidCommand::MouseButton {
                button: "left".to_string(),
                action: KvmInputAction::Pressed,
            })
            .await
            .unwrap();
        driver
            .send_hid(KvmHidCommand::MouseMoveAbs { x: 0, y: 0 })
            .await
            .unwrap();
        driver
            .send_hid(KvmHidCommand::MouseMoveRel { dx: 10, dy: 5 })
            .await
            .unwrap();
        driver
            .send_hid(KvmHidCommand::MouseButton {
                button: "left".to_string(),
                action: KvmInputAction::Released,
            })
            .await
            .unwrap();

        let recorded = rpc_calls.lock().await.clone();
        assert_eq!(recorded[1]["params"]["modifier"], json!(0x01));
        assert_eq!(recorded[1]["params"]["keys"], json!([0x06]));
        assert_eq!(recorded[2]["params"]["modifier"], json!(0x01));
        assert_eq!(recorded[2]["params"]["keys"], json!([]));
        // Mouse drag moves keep buttons=1 until released!
        assert_eq!(recorded[6]["params"]["buttons"], json!(1));
        assert_eq!(recorded[7]["params"]["buttons"], json!(1));
        assert_eq!(recorded[8]["params"]["buttons"], json!(0));

        // 3. Strict RPC response validation rejects wrong id, empty object, and ok:false
        *rpc_mode.lock().await = "wrong_id";
        assert_eq!(driver.atx(KVM_ATX_ACTION_STATUS.to_string()).await.unwrap_err().code, KVM_ERROR_HTTP_ERROR);
        *rpc_mode.lock().await = "empty_obj";
        assert_eq!(driver.atx(KVM_ATX_ACTION_STATUS.to_string()).await.unwrap_err().code, KVM_ERROR_HTTP_ERROR);
        *rpc_mode.lock().await = "biz_fail";
        assert_eq!(driver.atx(KVM_ATX_ACTION_STATUS.to_string()).await.unwrap_err().code, KVM_ERROR_HTTP_ERROR);

        // 4. Continuous MJPEG stream survives > 5s!
        let (tx, mut rx) = mpsc::channel(16);
        let (_stop_tx, stop_rx) = watch::channel(false);
        let start = tokio::time::Instant::now();
        driver.start_stream(tx, stop_rx).await.unwrap();
        let mut count = 0usize;
        while let Some(item) = rx.recv().await {
            assert!(item.is_ok(), "{item:?}");
            count += 1;
        }
        assert!(count >= 7);
        assert!(start.elapsed() >= Duration::from_millis(5_000));

        server.abort();
    }
}
