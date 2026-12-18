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
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, watch, Mutex};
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
const NANOKVM_WS_CLOSE_TIMEOUT: Duration = Duration::from_millis(250);
const NANOKVM_WS_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(10);
const NANOKVM_WS_EVENT_HEARTBEAT: u8 = 0;
const NANOKVM_WS_EVENT_KEYBOARD: u8 = 1;
const NANOKVM_WS_EVENT_MOUSE: u8 = 2;
const NANOKVM_PERM_CONSOLE_CONTROL: &str = "console.control";
const NANOKVM_ROLE_ADMIN: &str = "admin";
const NANOKVM_STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(10);
const NANOKVM_SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(5);
const NANOKVM_ATX_SHORT_MS: u64 = 500;
const NANOKVM_ATX_LONG_MS: u64 = 8_000;
const NANOKVM_ATX_LONG_REQUEST_TIMEOUT: Duration = Duration::from_secs(12);

enum WsOutgoing {
    Frame(Vec<u8>, oneshot::Sender<Result<(), KvmError>>),
    Close,
}

struct NanoKvmWsConn {
    cmd_tx: mpsc::Sender<WsOutgoing>,
    gen: u64,
    alive: Arc<AtomicBool>,
    stop_tx: watch::Sender<bool>,
}

impl NanoKvmWsConn {
    fn is_alive(&self, live_ws_gen: &AtomicU64) -> bool {
        self.alive.load(Ordering::Acquire) && live_ws_gen.load(Ordering::Acquire) == self.gen
    }
}

impl Drop for NanoKvmWsConn {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::Release);
        let _ = self.stop_tx.send(true);
    }
}

#[derive(Default)]
struct NanoKvmHidState {
    ws: Option<NanoKvmWsConn>,
    kbd: HidKeyboardState,
    mouse: HidMouseState,
    last_abs_x: u16,
    last_abs_y: u16,
}

/// Sipeed NanoKVM driver adhering strictly to verified upstream HTTP + binary WebSocket contracts:
/// - `GET /api/vm/info` (envelope `{ code: 0, data: { ips | mdns | image | application | ... } }`)
/// - `GET /api/auth/account` (role/permissions check: `admin` or `console.control` required for HID)
/// - `GET /api/stream/mjpeg` (bounded MJPEG stream; snapshot takes first frame via `read_first_mjpeg_frame`)
/// - `GET /api/storage/image` (`data.files`) + `GET /api/storage/image/mounted` (`data.file`) +
///   `GET /api/storage/cdrom` (`data.cdrom` integer `0`/`1`) + `POST /api/storage/image/mount`
/// - `GET/POST /api/vm/gpio` (long press waits for 8s pulse completion with dedicated 12s timeout)
/// - Authenticated binary WebSocket `/api/ws` for interactive keyboard (9B) / mouse (5B rel, 7B abs) HID
///   with periodic heartbeat (1B `[0]`) and `POST /api/hid/paste` for `TypeText`.
pub struct NanoKvmDriver {
    config: KvmConfig,
    http: Client,
    stream_http: Client,
    session_cookie: Arc<Mutex<Option<String>>>,
    hid_state: Arc<Mutex<NanoKvmHidState>>,
    ws_gen_seq: Arc<AtomicU64>,
    live_ws_gen: Arc<AtomicU64>,
    hid_read_only: Arc<AtomicBool>,
    hid_perm_checked: Arc<AtomicBool>,
    ws_heartbeat_interval: Duration,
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
            ws_gen_seq: Arc::new(AtomicU64::new(0)),
            live_ws_gen: Arc::new(AtomicU64::new(0)),
            hid_read_only: Arc::new(AtomicBool::new(false)),
            hid_perm_checked: Arc::new(AtomicBool::new(false)),
            ws_heartbeat_interval: NANOKVM_WS_HEARTBEAT_INTERVAL,
            stream_idle_timeout: NANOKVM_STREAM_IDLE_TIMEOUT,
            atx_long_timeout: NANOKVM_ATX_LONG_REQUEST_TIMEOUT,
            atx_long_duration_ms: NANOKVM_ATX_LONG_MS,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_test_ws_heartbeat(mut self, interval: Duration) -> Self {
        self.ws_heartbeat_interval = interval;
        self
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

    /// Unified credential precedence shared by HTTP and WebSocket auth:
    /// a freshly obtained runtime session cookie ALWAYS overrides stale configured token/cookie.
    async fn effective_auth_header_values(&self) -> (Option<String>, Option<String>) {
        if let Some(runtime_cookie) = self.session_cookie.lock().await.clone() {
            return (None, Some(runtime_cookie));
        }
        if let Some(ref token) = self.config.auth_token {
            return (Some(token.clone()), Some(format!("nano-kvm-token={token}")));
        }
        (None, self.config.auth_cookie.clone())
    }

    async fn auth_headers(&self) -> HeaderMap {
        let mut headers = HeaderMap::new();
        let (token_opt, cookie_opt) = self.effective_auth_header_values().await;
        if let Some(token) = token_opt {
            if let Ok(val) = HeaderValue::from_str(&format!("Bearer {token}")) {
                headers.insert(AUTHORIZATION, val);
            }
        }
        if let Some(cookie) = cookie_opt {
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
            // Fail-closed: a new authenticated session may belong to a read-only account.
            self.hid_read_only.store(true, Ordering::Release);
            self.hid_perm_checked.store(false, Ordering::Release);
            return Ok(true);
        }
        Err(KvmError::new(
            KVM_ERROR_AUTH_FAILED,
            "NanoKVM login succeeded without session token or cookie",
        ))
    }

    /// Checks upstream `GET /api/auth/account` to determine whether the authenticated account
    /// holds `console.control` (or `role == "admin"`). Older firmware returning 404/405 degrades
    /// to WS-upgrade probing.
    async fn check_hid_control_permission(&self) -> Result<bool, KvmError> {
        let base = self.base_url()?;
        let url = self.endpoint(&base, "/api/auth/account")?;
        let mut attempted_login = false;
        loop {
            let resp = self
                .http
                .get(url.clone())
                .headers(self.auth_headers().await)
                .send()
                .await
                .map_err(|e| map_kvm_http_connect_error(&e, "NanoKVM account check"))?;
            let status = resp.status();
            if status == StatusCode::NOT_FOUND || status == StatusCode::METHOD_NOT_ALLOWED {
                self.hid_read_only.store(false, Ordering::Release);
                self.hid_perm_checked.store(true, Ordering::Release);
                return Ok(true);
            }
            if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                if !attempted_login && self.try_login(&base).await? {
                    attempted_login = true;
                    continue;
                }
                return Err(KvmError::new(
                    KVM_ERROR_AUTH_FAILED,
                    format!("NanoKVM account check requires authentication (HTTP {})", status.as_u16()),
                ));
            }
            if !status.is_success() {
                return Err(map_kvm_http_status_error(status, "", "NanoKVM account check"));
            }
            let parsed = read_bounded_json(resp, MAX_NANOKVM_JSON_BYTES, "NanoKVM account check").await?;
            let Some(code) = parsed.get("code").and_then(|v| v.as_i64()) else {
                return Err(KvmError::new(
                    KVM_ERROR_HTTP_ERROR,
                    "NanoKVM account check returned unexpected JSON without envelope code",
                ));
            };
            if code != 0 {
                let msg = parsed
                    .get("msg")
                    .and_then(|v| v.as_str())
                    .unwrap_or("NanoKVM account check failed");
                let err_code = if code == 401 {
                    KVM_ERROR_AUTH_FAILED
                } else {
                    KVM_ERROR_HTTP_ERROR
                };
                return Err(KvmError::new(err_code, format!("NanoKVM account check: {msg}")));
            }
            let data = parsed.get("data").cloned().unwrap_or(Value::Null);
            let role = data.get("role").and_then(|v| v.as_str()).unwrap_or("");
            let is_admin = role.eq_ignore_ascii_case(NANOKVM_ROLE_ADMIN);
            let has_control = is_admin
                || data
                    .get("permissions")
                    .and_then(|v| v.as_array())
                    .is_some_and(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str())
                            .any(|p| p == NANOKVM_PERM_CONSOLE_CONTROL)
                    });
            self.hid_read_only.store(!has_control, Ordering::Release);
            self.hid_perm_checked.store(true, Ordering::Release);
            return Ok(has_control);
        }
    }

    async fn connect_hid_ws_once(&self, base: &Url) -> Result<NanoKvmWsConn, KvmError> {
        let ws_url = build_ws_url(base, "/api/ws")?;
        let mut req = ws_url.as_str().into_client_request().map_err(|_| {
            KvmError::new(KVM_ERROR_INVALID_URL, "Invalid NanoKVM WebSocket request")
        })?;
        let (token_opt, cookie_opt) = self.effective_auth_header_values().await;
        if let Some(token) = token_opt {
            if let Ok(val) = format!("Bearer {token}").parse() {
                req.headers_mut().insert(WS_AUTHORIZATION, val);
            }
        }
        if let Some(cookie) = cookie_opt {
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

        let my_gen = self.ws_gen_seq.fetch_add(1, Ordering::AcqRel) + 1;
        self.live_ws_gen.store(my_gen, Ordering::Release);
        let alive = Arc::new(AtomicBool::new(true));
        let (stop_tx, mut stop_rx) = watch::channel(false);
        let (cmd_tx, mut cmd_rx) = mpsc::channel::<WsOutgoing>(64);
        let (mut sink, mut stream) = ws_stream.split();

        let alive_r = Arc::clone(&alive);
        let live_gen_r = Arc::clone(&self.live_ws_gen);
        let stop_tx_r = stop_tx.clone();
        let mut stop_rx_r = stop_rx.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    _ = stop_rx_r.changed() => {
                        if *stop_rx_r.borrow() {
                            break;
                        }
                    }
                    item = stream.next() => {
                        match item {
                            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                            Some(Ok(_)) => {}
                        }
                    }
                }
            }
            alive_r.store(false, Ordering::Release);
            let _ = live_gen_r.compare_exchange(my_gen, 0, Ordering::AcqRel, Ordering::Acquire);
            let _ = stop_tx_r.send(true);
            drop(stream);
        });

        let alive_w = Arc::clone(&alive);
        let live_gen_w = Arc::clone(&self.live_ws_gen);
        let stop_tx_w = stop_tx.clone();
        let hb_interval = self.ws_heartbeat_interval;
        tokio::spawn(async move {
            let mut hb_timer = tokio::time::interval(hb_interval);
            hb_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            hb_timer.tick().await;
            let mut close_sent = false;
            loop {
                tokio::select! {
                    biased;
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() {
                            break;
                        }
                    }
                    cmd = cmd_rx.recv() => {
                        match cmd {
                            Some(WsOutgoing::Frame(bytes, ack)) => {
                                let res = tokio::time::timeout(
                                    NANOKVM_REQUEST_TIMEOUT,
                                    sink.send(Message::Binary(bytes.into())),
                                ).await;
                                match res {
                                    Ok(Ok(())) => { let _ = ack.send(Ok(())); }
                                    Ok(Err(e)) => {
                                        let _ = ack.send(Err(KvmError::new(
                                            KVM_ERROR_HID_UNAVAILABLE,
                                            format!("NanoKVM /api/ws send failed: {e}"),
                                        )));
                                        break;
                                    }
                                    Err(_) => {
                                        let _ = ack.send(Err(KvmError::new(
                                            KVM_ERROR_TIMEOUT,
                                            "NanoKVM /api/ws send timed out",
                                        )));
                                        break;
                                    }
                                }
                            }
                            Some(WsOutgoing::Close) | None => {
                                let _ = tokio::time::timeout(
                                    NANOKVM_WS_CLOSE_TIMEOUT,
                                    sink.close(),
                                ).await;
                                close_sent = true;
                                break;
                            }
                        }
                    }
                    _ = hb_timer.tick() => {
                        let res = tokio::time::timeout(
                            NANOKVM_REQUEST_TIMEOUT,
                            sink.send(Message::Binary(vec![NANOKVM_WS_EVENT_HEARTBEAT].into())),
                        ).await;
                        if !matches!(res, Ok(Ok(()))) {
                            break;
                        }
                    }
                }
            }
            if !close_sent {
                let _ = tokio::time::timeout(NANOKVM_WS_CLOSE_TIMEOUT, sink.close()).await;
            }
            drop(sink);
            alive_w.store(false, Ordering::Release);
            let _ = live_gen_w.compare_exchange(my_gen, 0, Ordering::AcqRel, Ordering::Acquire);
            let _ = stop_tx_w.send(true);
        });

        Ok(NanoKvmWsConn {
            cmd_tx,
            gen: my_gen,
            alive,
            stop_tx,
        })
    }

    fn prune_dead_ws(&self, st: &mut NanoKvmHidState) {
        if st
            .ws
            .as_ref()
            .is_some_and(|conn| !conn.is_alive(&self.live_ws_gen))
        {
            st.ws = None;
            st.kbd.release_all();
            st.mouse.buttons = 0;
        }
    }

    async fn close_hid_ws(&self, st: &mut NanoKvmHidState) {
        if let Some(conn) = st.ws.take() {
            conn.alive.store(false, Ordering::Release);
            let _ = self.live_ws_gen.compare_exchange(conn.gen, 0, Ordering::AcqRel, Ordering::Acquire);
            let _ = conn.stop_tx.send(true);
            let _ = conn.cmd_tx.try_send(WsOutgoing::Close);
        }
        st.kbd.release_all();
        st.mouse.buttons = 0;
    }

    async fn require_hid_control_permission(&self) -> Result<(), KvmError> {
        match self.check_hid_control_permission().await {
            Ok(true) => Ok(()),
            Ok(false) => Err(KvmError::new(
                KVM_ERROR_AUTH_FAILED,
                "NanoKVM account lacks console.control permission",
            )),
            Err(err) => Err(err),
        }
    }

    /// Ensures a live, permission-verified HID WS connection exists and returns its generation ID.
    /// Any dead previous connection is pruned (clearing held keyboard/mouse state) before returning,
    /// so callers always encode reports strictly from the current generation's state.
    async fn ensure_hid_ws(&self, st: &mut NanoKvmHidState) -> Result<u64, KvmError> {
        self.prune_dead_ws(st);
        if let Some(ref conn) = st.ws {
            if self.hid_perm_checked.load(Ordering::Acquire) {
                if self.hid_read_only.load(Ordering::Acquire) {
                    self.close_hid_ws(st).await;
                    return Err(KvmError::new(
                        KVM_ERROR_AUTH_FAILED,
                        "NanoKVM account lacks console.control permission",
                    ));
                }
                return Ok(conn.gen);
            }
            // Session changed (e.g. re-login invalidated permission cache): verify before reusing.
            match self.require_hid_control_permission().await {
                Ok(()) => return Ok(conn.gen),
                Err(err) => {
                    self.close_hid_ws(st).await;
                    return Err(err);
                }
            }
        }
        // Establishing a new connection: verify current session's control permission first.
        self.require_hid_control_permission().await?;
        let base = self.base_url()?;
        let conn = match self.connect_hid_ws_once(&base).await {
            Ok(c) => c,
            Err(err) if err.code == KVM_ERROR_AUTH_FAILED && self.try_login(&base).await? => {
                // Re-login invalidated hid_perm_checked; re-verify control permission on the new session!
                self.require_hid_control_permission().await?;
                self.connect_hid_ws_once(&base).await?
            }
            Err(err) => return Err(err),
        };
        let gen = conn.gen;
        st.ws = Some(conn);
        Ok(gen)
    }

    /// Sends an already-encoded frame strictly on `expected_gen`. Never reconnects or forwards
    /// bytes encoded for an older generation onto a new connection.
    async fn send_ws_binary_on_gen(
        &self,
        st: &mut NanoKvmHidState,
        expected_gen: u64,
        bytes: Vec<u8>,
    ) -> Result<(), KvmError> {
        let same_live = st
            .ws
            .as_ref()
            .is_some_and(|c| c.gen == expected_gen && c.is_alive(&self.live_ws_gen));
        if !same_live {
            if st.ws.as_ref().is_some_and(|c| c.gen == expected_gen) {
                self.close_hid_ws(st).await;
            }
            return Err(KvmError::new(
                KVM_ERROR_HID_UNAVAILABLE,
                "NanoKVM /api/ws generation changed or disconnected before send",
            ));
        }
        let cmd_tx = st.ws.as_ref().unwrap().cmd_tx.clone();
        let (ack_tx, ack_rx) = oneshot::channel();
        if cmd_tx.send(WsOutgoing::Frame(bytes, ack_tx)).await.is_err() {
            if st.ws.as_ref().is_some_and(|c| c.gen == expected_gen) {
                self.close_hid_ws(st).await;
            }
            return Err(KvmError::new(
                KVM_ERROR_HID_UNAVAILABLE,
                "NanoKVM /api/ws disconnected",
            ));
        }
        match tokio::time::timeout(NANOKVM_REQUEST_TIMEOUT, ack_rx).await {
            Ok(Ok(Ok(()))) => Ok(()),
            Ok(Ok(Err(err))) => {
                if st.ws.as_ref().is_some_and(|c| c.gen == expected_gen) {
                    self.close_hid_ws(st).await;
                }
                Err(err)
            }
            Ok(Err(_)) => {
                if st.ws.as_ref().is_some_and(|c| c.gen == expected_gen) {
                    self.close_hid_ws(st).await;
                }
                Err(KvmError::new(
                    KVM_ERROR_HID_UNAVAILABLE,
                    "NanoKVM /api/ws disconnected before send completed",
                ))
            }
            Err(_) => {
                if st.ws.as_ref().is_some_and(|c| c.gen == expected_gen) {
                    self.close_hid_ws(st).await;
                }
                Err(KvmError::new(
                    KVM_ERROR_TIMEOUT,
                    "NanoKVM /api/ws send timed out",
                ))
            }
        }
    }

    /// Upstream `sipeed/NanoKVM` binary keyboard report: `[1, modifiers, 0, k0..k5]` (9 bytes).
    fn encode_keyboard_frame(report: [u8; 8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(9);
        out.push(NANOKVM_WS_EVENT_KEYBOARD);
        out.extend_from_slice(&report);
        out
    }

    /// Upstream `sipeed/NanoKVM` binary relative mouse report: `[2, buttons, dx, dy, wheel]` (5 bytes).
    fn encode_rel_mouse_frame(buttons: u8, dx: i32, dy: i32, wheel: i32) -> Vec<u8> {
        vec![
            NANOKVM_WS_EVENT_MOUSE,
            buttons,
            dx.clamp(-127, 127) as i8 as u8,
            dy.clamp(-127, 127) as i8 as u8,
            wheel.clamp(-127, 127) as i8 as u8,
        ]
    }

    /// Upstream `sipeed/NanoKVM` binary absolute mouse report:
    /// `[2, buttons, x_lo, x_hi, y_lo, y_hi, wheel]` (7 bytes, 0..=32767 little-endian).
    fn encode_abs_mouse_frame(buttons: u8, x: u16, y: u16, wheel: i32) -> Vec<u8> {
        let [x_lo, x_hi] = x.min(32_767).to_le_bytes();
        let [y_lo, y_hi] = y.min(32_767).to_le_bytes();
        vec![
            NANOKVM_WS_EVENT_MOUSE,
            buttons,
            x_lo,
            x_hi,
            y_lo,
            y_hi,
            wheel.clamp(-127, 127) as i8 as u8,
        ]
    }

    fn scale_abs_to_nanokvm(val: i32) -> u16 {
        let clamped = val.clamp(KVM_LIMIT_HID_ABS_MIN, KVM_LIMIT_HID_ABS_MAX) as i64;
        let span = (KVM_LIMIT_HID_ABS_MAX as i64) - (KVM_LIMIT_HID_ABS_MIN as i64);
        let num = (clamped - KVM_LIMIT_HID_ABS_MIN as i64) * 32_767;
        ((num + span / 2) / span).clamp(0, 32_767) as u16
    }

    pub async fn release_all_hid(&self) {
        let mut st = self.hid_state.lock().await;
        let abs_x = st.last_abs_x;
        let abs_y = st.last_abs_y;
        self.prune_dead_ws(&mut st);
        if let Some(ref conn) = st.ws {
            for frame in [
                Self::encode_keyboard_frame([0u8; 8]),
                Self::encode_abs_mouse_frame(0, abs_x, abs_y, 0),
                Self::encode_rel_mouse_frame(0, 0, 0, 0),
            ] {
                let (ack_tx, ack_rx) = oneshot::channel();
                if conn.cmd_tx.send(WsOutgoing::Frame(frame, ack_tx)).await.is_ok() {
                    let _ = tokio::time::timeout(Duration::from_millis(500), ack_rx).await;
                }
            }
        }
        self.close_hid_ws(&mut st).await;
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
                    if path == "/api/hid/paste" {
                        self.require_hid_control_permission().await?;
                    }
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

            // Check account role/permissions first so read-only /api/ws upgrades never advertise HID ready.
            let (hid_supported, hid_diag) = match self.check_hid_control_permission().await {
                Ok(false) => {
                    let mut st = self.hid_state.lock().await;
                    self.close_hid_ws(&mut st).await;
                    hints.push(KVM_DIAG_HINT_AUTH_FAILED.to_string());
                    (
                        false,
                        KvmSubsystemDiagnostic {
                            status: KVM_DIAG_STATUS_WARNING.to_string(),
                            mode: Some("nanokvm_view_only".to_string()),
                            code: Some(KVM_ERROR_AUTH_FAILED.to_string()),
                            detail: Some("NanoKVM account lacks console.control permission".to_string()),
                        },
                    )
                }
                Err(err) if err.code == KVM_ERROR_AUTH_FAILED => {
                    let mut st = self.hid_state.lock().await;
                    self.close_hid_ws(&mut st).await;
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
                Err(err) => {
                    let mut st = self.hid_state.lock().await;
                    self.close_hid_ws(&mut st).await;
                    (
                        false,
                        KvmSubsystemDiagnostic {
                            status: KVM_DIAG_STATUS_WARNING.to_string(),
                            mode: Some("nanokvm_ws".to_string()),
                            code: Some(err.code.to_string()),
                            detail: Some(err.message),
                        },
                    )
                }
                Ok(true) => {
                    let mut st = self.hid_state.lock().await;
                    match self.ensure_hid_ws(&mut st).await {
                        Ok(_) => (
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
                    if !self.hid_perm_checked.load(Ordering::Acquire) {
                        self.require_hid_control_permission().await?;
                    } else if self.hid_read_only.load(Ordering::Acquire) {
                        return Err(KvmError::new(
                            KVM_ERROR_AUTH_FAILED,
                            "NanoKVM account lacks console.control permission",
                        ));
                    }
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
                    let gen = self.ensure_hid_ws(&mut st).await?;
                    let nx = Self::scale_abs_to_nanokvm(x);
                    let ny = Self::scale_abs_to_nanokvm(y);
                    let frame = Self::encode_abs_mouse_frame(st.mouse.buttons, nx, ny, 0);
                    self.send_ws_binary_on_gen(&mut st, gen, frame).await?;
                    st.last_abs_x = nx;
                    st.last_abs_y = ny;
                    Ok(())
                }
                KvmHidCommand::MouseMoveRel { dx, dy } => {
                    let mut st = self.hid_state.lock().await;
                    let gen = self.ensure_hid_ws(&mut st).await?;
                    let frame = Self::encode_rel_mouse_frame(st.mouse.buttons, dx, dy, 0);
                    self.send_ws_binary_on_gen(&mut st, gen, frame).await
                }
                KvmHidCommand::MouseButton { button, action } => {
                    let bit = mouse_button_hid_bit(&button)?;
                    let mut st = self.hid_state.lock().await;
                    let gen = self.ensure_hid_ws(&mut st).await?;
                    let nx = st.last_abs_x;
                    let ny = st.last_abs_y;
                    match action {
                        KvmInputAction::Pressed => {
                            let next = st.mouse.buttons | bit;
                            let frame = Self::encode_abs_mouse_frame(next, nx, ny, 0);
                            self.send_ws_binary_on_gen(&mut st, gen, frame).await?;
                            st.mouse.buttons = next;
                            Ok(())
                        }
                        KvmInputAction::Released => {
                            let next = st.mouse.buttons & !bit;
                            let frame = Self::encode_abs_mouse_frame(next, nx, ny, 0);
                            self.send_ws_binary_on_gen(&mut st, gen, frame).await?;
                            st.mouse.buttons = next;
                            Ok(())
                        }
                        KvmInputAction::Click => {
                            let prev = st.mouse.buttons;
                            let down = prev | bit;
                            let frame_down = Self::encode_abs_mouse_frame(down, nx, ny, 0);
                            self.send_ws_binary_on_gen(&mut st, gen, frame_down).await?;
                            st.mouse.buttons = down;
                            tokio::time::sleep(Duration::from_millis(12)).await;
                            let frame_up = Self::encode_abs_mouse_frame(prev, nx, ny, 0);
                            let res = self.send_ws_binary_on_gen(&mut st, gen, frame_up).await;
                            if res.is_ok() {
                                st.mouse.buttons = prev;
                            }
                            res
                        }
                    }
                }
                KvmHidCommand::MouseWheel { delta_x: _, delta_y } => {
                    let mut st = self.hid_state.lock().await;
                    let gen = self.ensure_hid_ws(&mut st).await?;
                    let frame = Self::encode_rel_mouse_frame(st.mouse.buttons, 0, 0, delta_y);
                    self.send_ws_binary_on_gen(&mut st, gen, frame).await
                }
                KvmHidCommand::Key { key, action } => {
                    let (keycode, mod_bit) = resolve_usb_hid_key(&key)?;
                    let mut st = self.hid_state.lock().await;
                    let gen = self.ensure_hid_ws(&mut st).await?;
                    match action {
                        KvmInputAction::Pressed => {
                            let rep = st.kbd.apply(keycode, mod_bit, true);
                            let frame = Self::encode_keyboard_frame(rep);
                            // On failure close_hid_ws has already reset state cleanly; never restore stale gen state.
                            self.send_ws_binary_on_gen(&mut st, gen, frame).await
                        }
                        KvmInputAction::Released => {
                            let rep = st.kbd.apply(keycode, mod_bit, false);
                            let frame = Self::encode_keyboard_frame(rep);
                            self.send_ws_binary_on_gen(&mut st, gen, frame).await
                        }
                        KvmInputAction::Click => {
                            let prev = st.kbd.clone();
                            let down = st.kbd.apply(keycode, mod_bit, true);
                            let frame_down = Self::encode_keyboard_frame(down);
                            self.send_ws_binary_on_gen(&mut st, gen, frame_down).await?;
                            tokio::time::sleep(Duration::from_millis(12)).await;
                            let prev_rep = prev.to_report();
                            let frame_up = Self::encode_keyboard_frame(prev_rep);
                            let res = self.send_ws_binary_on_gen(&mut st, gen, frame_up).await;
                            if res.is_ok() {
                                st.kbd = prev;
                            }
                            res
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
        use tokio::sync::Notify;

        let mounted = Arc::new(Mutex::new(String::new()));
        let cdrom_int = Arc::new(Mutex::new(0i64));
        let ws_frames = Arc::new(Mutex::new(Vec::<Vec<u8>>::new()));
        let saw_text_frame = Arc::new(AtomicBool::new(false));
        let seen_requests = Arc::new(Mutex::new(Vec::<(String, String, String, String)>::new()));
        let cdrom_fail = Arc::new(AtomicBool::new(false));
        let ws_enabled = Arc::new(AtomicBool::new(true));
        let account_mode = Arc::new(Mutex::new("admin"));
        let ws_force_close = Arc::new(Notify::new());
        let ws_conn_count = Arc::new(AtomicU64::new(0));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let mounted_srv = Arc::clone(&mounted);
        let cdrom_srv = Arc::clone(&cdrom_int);
        let ws_frames_srv = Arc::clone(&ws_frames);
        let saw_text_srv = Arc::clone(&saw_text_frame);
        let seen_srv = Arc::clone(&seen_requests);
        let cdrom_fail_srv = Arc::clone(&cdrom_fail);
        let ws_enabled_srv = Arc::clone(&ws_enabled);
        let account_mode_srv = Arc::clone(&account_mode);
        let ws_force_close_srv = Arc::clone(&ws_force_close);
        let ws_conn_count_srv = Arc::clone(&ws_conn_count);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mounted = Arc::clone(&mounted_srv);
                let cdrom = Arc::clone(&cdrom_srv);
                let ws_frames = Arc::clone(&ws_frames_srv);
                let saw_text = Arc::clone(&saw_text_srv);
                let seen = Arc::clone(&seen_srv);
                let cdrom_fail = Arc::clone(&cdrom_fail_srv);
                let ws_enabled = Arc::clone(&ws_enabled_srv);
                let account_mode = Arc::clone(&account_mode_srv);
                let ws_force_close = Arc::clone(&ws_force_close_srv);
                let ws_conn_count = Arc::clone(&ws_conn_count_srv);
                tokio::spawn(async move {
                    let mut peek = [0u8; 512];
                    let n = stream.peek(&mut peek).await.unwrap_or(0);
                    let peek_str = String::from_utf8_lossy(&peek[..n]);
                    if peek_str.starts_with("GET /api/ws ")
                        && ws_enabled.load(Ordering::Acquire)
                    {
                        let Ok(ws_stream) = accept_hdr_async(stream, |req: &Request, resp: Response| {
                            let cookie = req
                                .headers()
                                .get("cookie")
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("");
                            let has_stale_bearer = req
                                .headers()
                                .get("authorization")
                                .and_then(|v| v.to_str().ok())
                                .is_some_and(|v| v.contains("expired"));
                            if cookie.contains("nano-kvm-token=secret-tok") && !has_stale_bearer {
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
                        ws_conn_count.fetch_add(1, Ordering::AcqRel);
                        let (mut write, mut read) = ws_stream.split();
                        let close_notify = ws_force_close.notified();
                        tokio::pin!(close_notify);
                        loop {
                            tokio::select! {
                                _ = &mut close_notify => {
                                    let _ = write.close().await;
                                    break;
                                }
                                item = read.next() => {
                                    match item {
                                        Some(Ok(Message::Binary(bin))) => {
                                            let bytes = bin.to_vec();
                                            // Strictly validate upstream sipeed/NanoKVM binary frame lengths.
                                            let valid = match bytes.first().copied() {
                                                Some(NANOKVM_WS_EVENT_HEARTBEAT) => bytes.len() == 1,
                                                Some(NANOKVM_WS_EVENT_KEYBOARD) => bytes.len() == 9,
                                                Some(NANOKVM_WS_EVENT_MOUSE) => bytes.len() == 5 || bytes.len() == 7,
                                                _ => false,
                                            };
                                            if valid {
                                                ws_frames.lock().await.push(bytes);
                                            }
                                        }
                                        Some(Ok(Message::Text(_))) => {
                                            // Upstream Client.Read ignores JSON text frames.
                                            saw_text.store(true, Ordering::Release);
                                        }
                                        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                                        Some(Ok(_)) => {}
                                    }
                                }
                            }
                        }
                        return;
                    }

                    let (method, path, headers, body) = read_http_request(&mut stream).await;
                    if method.is_empty() {
                        return;
                    }
                    seen.lock().await.push((method.clone(), path.clone(), headers.clone(), body.clone()));
                    let authed = headers.contains("nano-kvm-token=secret-tok")
                        && !headers.to_ascii_lowercase().contains("authorization: bearer expired");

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
                        ("GET", "/api/auth/account") => {
                            let mode = *account_mode.lock().await;
                            match mode {
                                "admin" => {
                                    let resp_body = r#"{"code":0,"msg":"success","data":{"username":"admin","role":"admin","permissions":[]}}"#;
                                    let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
                                    let _ = stream.write_all(resp.as_bytes()).await;
                                }
                                "control" => {
                                    let resp_body = r#"{"code":0,"msg":"success","data":{"username":"op","role":"user","permissions":["console.view","console.control"]}}"#;
                                    let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
                                    let _ = stream.write_all(resp.as_bytes()).await;
                                }
                                "readonly" => {
                                    let resp_body = r#"{"code":0,"msg":"success","data":{"username":"viewer","role":"user","permissions":["console.view"]}}"#;
                                    let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
                                    let _ = stream.write_all(resp.as_bytes()).await;
                                }
                                _ => {
                                    let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                                    let _ = stream.write_all(resp.as_bytes()).await;
                                }
                            }
                        }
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
                            let f = mounted.lock().await.clone();
                            let resp_body = json!({"code":0,"msg":"success","data":{"file":f}}).to_string();
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", resp_body.len(), resp_body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("GET", "/api/storage/cdrom") => {
                            if cdrom_fail.load(Ordering::Acquire) {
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
                            for _ in 0..8 {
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

        // 1. Stale auth_token + valid password -> fresh cookie overrides stale Bearer for BOTH HTTP and WS!
        let driver = NanoKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_NANOKVM.to_string(),
            explicit_url: Some(format!("http://{addr}")),
            auth_token: Some("expired-token".to_string()),
            username: Some("admin".to_string()),
            password: Some("pw".to_string()),
            auto_discover: false,
            ..KvmConfig::default()
        })
        .with_test_timeouts(Duration::from_secs(2), Duration::from_secs(10), 6_000)
        .with_test_ws_heartbeat(Duration::from_millis(40));

        let probed = driver.probe().await;
        assert!(probed.available);
        assert!(probed.video_mjpeg);
        assert!(probed.hid, "admin account with authenticated /api/ws should advertise HID ready");
        assert!(probed.msd && !probed.msd_non_otg);
        assert!(probed.atx);

        // Verify heartbeat [0] arrives automatically
        let hb_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let got_hb = loop {
            if ws_frames.lock().await.iter().any(|f| f == &[0u8]) {
                break true;
            }
            if tokio::time::Instant::now() >= hb_deadline {
                break false;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        assert!(got_hb, "expected binary heartbeat frame [0]");
        ws_frames.lock().await.clear();

        // Snapshot fetches first frame from /api/stream/mjpeg using fresh session cookie
        let snap = driver.snapshot().await.unwrap();
        assert_eq!(snap.jpeg_bytes, vec![0xff, 0xd8, 0xff, 0xd9]);

        // 2. Binary HID: paste + Ctrl+A+B partial release (A up keeps Ctrl+B!) + abs coords + drag + rel + wheel + full release
        driver.send_hid(KvmHidCommand::TypeText { text: "hello".to_string() }).await.unwrap();
        driver.send_hid(KvmHidCommand::Key { key: "ControlLeft".to_string(), action: KvmInputAction::Pressed }).await.unwrap();
        driver.send_hid(KvmHidCommand::Key { key: "KeyA".to_string(), action: KvmInputAction::Pressed }).await.unwrap();
        driver.send_hid(KvmHidCommand::Key { key: "KeyB".to_string(), action: KvmInputAction::Pressed }).await.unwrap();
        driver.send_hid(KvmHidCommand::Key { key: "KeyA".to_string(), action: KvmInputAction::Released }).await.unwrap();
        driver.send_hid(KvmHidCommand::MouseMoveAbs { x: 0, y: 32_767 }).await.unwrap();
        driver.send_hid(KvmHidCommand::MouseButton { button: "left".to_string(), action: KvmInputAction::Pressed }).await.unwrap();
        driver.send_hid(KvmHidCommand::MouseMoveAbs { x: -32_768, y: 0 }).await.unwrap();
        driver.send_hid(KvmHidCommand::MouseMoveRel { dx: -5, dy: 7 }).await.unwrap();
        driver.send_hid(KvmHidCommand::MouseWheel { delta_x: 0, delta_y: -3 }).await.unwrap();
        driver.release_all_hid().await;

        let hid_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let non_hb: Vec<Vec<u8>> = loop {
            let frames: Vec<Vec<u8>> = ws_frames
                .lock()
                .await
                .iter()
                .filter(|f| f.first().copied() != Some(NANOKVM_WS_EVENT_HEARTBEAT))
                .cloned()
                .collect();
            if frames.len() >= 12 || tokio::time::Instant::now() >= hid_deadline {
                break frames;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        assert!(!saw_text_frame.load(Ordering::Acquire), "NanoKVM must NEVER send JSON text WS frames");
        assert_eq!(non_hb.len(), 12, "expected 12 binary HID frames, got: {non_hb:?}");
        assert_eq!(non_hb[0], vec![1, 0x01, 0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(non_hb[1], vec![1, 0x01, 0, 0x04, 0, 0, 0, 0, 0]);
        assert_eq!(non_hb[2], vec![1, 0x01, 0, 0x04, 0x05, 0, 0, 0, 0]);
        assert_eq!(non_hb[3][0..2], [1, 0x01]);
        assert!(non_hb[3][3..9].contains(&0x05) && !non_hb[3][3..9].contains(&0x04), "partial release failed: {:?}", non_hb[3]);
        assert_eq!(non_hb[4], vec![2, 0x00, 0x00, 0x40, 0xff, 0x7f, 0x00]);
        assert_eq!(non_hb[5], vec![2, 0x01, 0x00, 0x40, 0xff, 0x7f, 0x00]);
        assert_eq!(non_hb[6], vec![2, 0x01, 0x00, 0x00, 0x00, 0x40, 0x00]);
        assert_eq!(non_hb[7], vec![2, 0x01, (-5i8) as u8, 7u8, 0x00]);
        assert_eq!(non_hb[8], vec![2, 0x01, 0x00, 0x00, (-3i8) as u8]);
        assert_eq!(non_hb[9], vec![1, 0, 0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(non_hb[10], vec![2, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00]);
        assert_eq!(non_hb[11], vec![2, 0x00, 0x00, 0x00, 0x00]);

        // 3. Server-side WS close -> probe() detects dead WS, reconnects cleanly, and first HID input succeeds!
        let conns_before = ws_conn_count.load(Ordering::Acquire);
        let p_reconn1 = driver.probe().await;
        assert!(p_reconn1.hid);
        assert_eq!(ws_conn_count.load(Ordering::Acquire), conns_before + 1);
        let gen1 = driver.live_ws_gen.load(Ordering::Acquire);
        assert!(gen1 > 0);
        ws_frames.lock().await.clear();
        ws_force_close.notify_waiters();
        let dead_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while driver.live_ws_gen.load(Ordering::Acquire) != 0 && tokio::time::Instant::now() < dead_deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(driver.live_ws_gen.load(Ordering::Acquire), 0, "server close must clear live_ws_gen");
        let p_reconn2 = driver.probe().await;
        assert!(p_reconn2.hid);
        assert_eq!(ws_conn_count.load(Ordering::Acquire), conns_before + 2, "probe must reconnect closed WS");
        let gen2 = driver.live_ws_gen.load(Ordering::Acquire);
        assert!(gen2 > gen1);
        // Simulate a late exit from old generation reader task: CAS must NOT clear gen2!
        assert!(driver.live_ws_gen.compare_exchange(gen1, 0, Ordering::AcqRel, Ordering::Acquire).is_err());
        assert_eq!(driver.live_ws_gen.load(Ordering::Acquire), gen2);

        driver.send_hid(KvmHidCommand::MouseMoveRel { dx: 3, dy: -2 }).await.unwrap();
        let first_after_reconn_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        let got_after_reconn = loop {
            if ws_frames.lock().await.iter().any(|f| f == &[2, 0, 3, (-2i8) as u8, 0]) {
                break true;
            }
            if tokio::time::Instant::now() >= first_after_reconn_deadline {
                break false;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        assert!(got_after_reconn, "first HID input after server close & reconnect must arrive");

        // 4. Read-only account on identical 101 WS upgrade -> video=true, hid=false, view_only diagnostic, send_hid rejected!
        *account_mode.lock().await = "readonly";
        let p_ro = driver.probe().await;
        assert!(p_ro.available && p_ro.video_mjpeg);
        assert!(!p_ro.hid, "view-only account MUST NOT advertise HID ready");
        assert_eq!(
            p_ro.diagnostics.as_ref().and_then(|d| d.hid.as_ref()).and_then(|h| h.mode.as_deref()),
            Some("nanokvm_view_only")
        );
        assert_eq!(
            driver.send_hid(KvmHidCommand::TypeText { text: "blocked".to_string() }).await.unwrap_err().code,
            KVM_ERROR_AUTH_FAILED
        );
        *account_mode.lock().await = "control";
        assert!(driver.probe().await.hid);

        // 5. Same .iso mounted as cdrom=1 AND then flash (cdrom=0) — must NOT guess from extension!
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

        // 6. Stale auth_cookie + valid password -> fresh login cookie overrides stale cookie!
        let stale_cookie_drv = NanoKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_NANOKVM.to_string(),
            explicit_url: Some(format!("http://{addr}")),
            auth_cookie: Some("nano-kvm-token=expired-cookie".to_string()),
            username: Some("admin".to_string()),
            password: Some("pw".to_string()),
            auto_discover: false,
            ..KvmConfig::default()
        });
        let p_stale_cookie = stale_cookie_drv.probe().await;
        assert!(p_stale_cookie.available && p_stale_cookie.hid);

        // 7. MSD 403 error must NOT be misclassified as non_otg, and missing /api/ws disables HID!
        // Legacy 404 on /api/auth/account degrades cleanly to WS check.
        *account_mode.lock().await = "legacy_404";
        cdrom_fail.store(true, Ordering::Release);
        ws_enabled.store(false, Ordering::Release);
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

        // 8. ATX long-press > 5s succeeds!
        let atx_res = driver.atx(KVM_ATX_ACTION_POWER_LONG.to_string()).await.unwrap();
        assert_eq!(atx_res["enabled"], json!(true));

        let seen = seen_requests.lock().await;
        assert!(!seen.iter().any(|(_, p, _, _)| p == "/api/vm/screen"));
        assert!(!seen.iter().any(|(_, p, _, _)| p == "/api/hid/event"));
        assert!(seen.iter().any(|(m, p, _, _)| m == "POST" && p == "/api/hid/paste"));
        assert!(seen.iter().any(|(m, p, _, _)| m == "GET" && p == "/api/storage/cdrom"));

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

    #[tokio::test]
    async fn nanokvm_direct_reconnect_resets_state_rechecks_relogin_perm_and_local_close_reaches_silent_peer() {
        use tokio::sync::Notify;

        let conn_seq = Arc::new(AtomicU64::new(0));
        let frames_by_conn: Arc<Mutex<Vec<(u64, Vec<u8>)>>> = Arc::new(Mutex::new(Vec::new()));
        let closed_conns: Arc<Mutex<Vec<u64>>> = Arc::new(Mutex::new(Vec::new()));
        let close_conn1 = Arc::new(Notify::new());
        let account_mode = Arc::new(Mutex::new("control"));
        let token_version = Arc::new(AtomicU64::new(1));
        let paste_count = Arc::new(AtomicU64::new(0));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let conn_seq_srv = Arc::clone(&conn_seq);
        let frames_srv = Arc::clone(&frames_by_conn);
        let closed_srv = Arc::clone(&closed_conns);
        let close_conn1_srv = Arc::clone(&close_conn1);
        let account_mode_srv = Arc::clone(&account_mode);
        let token_version_srv = Arc::clone(&token_version);
        let paste_count_srv = Arc::clone(&paste_count);

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let conn_seq = Arc::clone(&conn_seq_srv);
                let frames = Arc::clone(&frames_srv);
                let closed = Arc::clone(&closed_srv);
                let close_conn1 = Arc::clone(&close_conn1_srv);
                let account_mode = Arc::clone(&account_mode_srv);
                let token_version = Arc::clone(&token_version_srv);
                let paste_count = Arc::clone(&paste_count_srv);
                tokio::spawn(async move {
                    let mut peek = [0u8; 512];
                    let n = stream.peek(&mut peek).await.unwrap_or(0);
                    let peek_str = String::from_utf8_lossy(&peek[..n]);
                    if peek_str.starts_with("GET /api/ws ") {
                        let expected_tok = format!("nano-kvm-token=tok-v{}", token_version.load(Ordering::Acquire));
                        let Ok(ws_stream) = accept_hdr_async(stream, move |req: &Request, resp: Response| {
                            let cookie = req
                                .headers()
                                .get("cookie")
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("");
                            if cookie.contains(&expected_tok) {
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
                        let id = conn_seq.fetch_add(1, Ordering::AcqRel) + 1;
                        let (mut write, mut read) = ws_stream.split();
                        let notify = close_conn1.notified();
                        tokio::pin!(notify);
                        loop {
                            tokio::select! {
                                _ = &mut notify, if id == 1 => {
                                    let _ = write.close().await;
                                    break;
                                }
                                item = read.next() => {
                                    match item {
                                        Some(Ok(Message::Binary(bin))) => {
                                            let b = bin.to_vec();
                                            if b.first().copied() != Some(NANOKVM_WS_EVENT_HEARTBEAT) {
                                                frames.lock().await.push((id, b));
                                            }
                                        }
                                        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                                            // Record peer observing client-initiated Close or EOF.
                                            closed.lock().await.push(id);
                                            break;
                                        }
                                        Some(Ok(_)) => {}
                                    }
                                }
                            }
                        }
                        return;
                    }

                    let (method, path, headers, _body) = read_http_request(&mut stream).await;
                    if method.is_empty() {
                        return;
                    }
                    let cur_tok = token_version.load(Ordering::Acquire);
                    if path == "/api/auth/login" && method == "POST" {
                        let next_tok = token_version.fetch_add(1, Ordering::AcqRel) + 1;
                        let body = format!(r#"{{"code":0,"msg":"success","data":{{"token":"tok-v{next_tok}"}}}}"#);
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: nano-kvm-token=tok-v{next_tok}; Path=/\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(), body
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        return;
                    }
                    if !headers.contains(&format!("nano-kvm-token=tok-v{cur_tok}")) {
                        let resp = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(resp.as_bytes()).await;
                        return;
                    }
                    match (method.as_str(), path.as_str()) {
                        ("GET", "/api/auth/account") => {
                            let mode = *account_mode.lock().await;
                            let body = if mode == "readonly" {
                                r#"{"code":0,"msg":"success","data":{"username":"viewer","role":"user","permissions":["console.view"]}}"#
                            } else {
                                r#"{"code":0,"msg":"success","data":{"username":"op","role":"user","permissions":["console.view","console.control"]}}"#
                            };
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("GET", "/api/vm/info") => {
                            let body = r#"{"code":0,"msg":"success","data":{"ips":["10.0.0.2"],"application":"2.2.0"}}"#;
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("GET", "/api/storage/image") => {
                            let body = r#"{"code":0,"msg":"success","data":{"files":[]}}"#;
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("GET", "/api/storage/image/mounted") => {
                            let body = r#"{"code":0,"msg":"success","data":{"file":""}}"#;
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("GET", "/api/storage/cdrom") => {
                            let body = r#"{"code":0,"msg":"success","data":{"cdrom":0}}"#;
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("GET", "/api/vm/gpio") => {
                            let body = r#"{"code":0,"msg":"success","data":{"pwr":true,"hdd":false}}"#;
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                            let _ = stream.write_all(resp.as_bytes()).await;
                        }
                        ("POST", "/api/hid/paste") => {
                            paste_count.fetch_add(1, Ordering::AcqRel);
                            let body = r#"{"code":0,"msg":"success","data":null}"#;
                            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                            let _ = stream.write_all(resp.as_bytes()).await;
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
            auth_cookie: Some("nano-kvm-token=tok-v1".to_string()),
            username: Some("op".to_string()),
            password: Some("pw".to_string()),
            auto_discover: false,
            ..KvmConfig::default()
        });

        // 1. Connect WS conn #1, hold LeftCtrl and LeftMouseButton.
        assert!(driver.probe().await.hid);
        driver.send_hid(KvmHidCommand::Key { key: "ControlLeft".to_string(), action: KvmInputAction::Pressed }).await.unwrap();
        driver.send_hid(KvmHidCommand::MouseButton { button: "left".to_string(), action: KvmInputAction::Pressed }).await.unwrap();

        // Server closes conn #1.
        close_conn1.notify_waiters();
        let wait_dead = tokio::time::Instant::now() + Duration::from_secs(2);
        while driver.live_ws_gen.load(Ordering::Acquire) != 0 && tokio::time::Instant::now() < wait_dead {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(driver.live_ws_gen.load(Ordering::Acquire), 0);

        // WITHOUT calling probe(), directly send KeyC, KeyD, and MouseMoveAbs!
        driver.send_hid(KvmHidCommand::Key { key: "KeyC".to_string(), action: KvmInputAction::Pressed }).await.unwrap();
        driver.send_hid(KvmHidCommand::Key { key: "KeyD".to_string(), action: KvmInputAction::Pressed }).await.unwrap();
        driver.send_hid(KvmHidCommand::MouseMoveAbs { x: 0, y: 0 }).await.unwrap();

        let wait_c2 = tokio::time::Instant::now() + Duration::from_secs(2);
        let conn2_frames: Vec<Vec<u8>> = loop {
            let v: Vec<Vec<u8>> = frames_by_conn
                .lock()
                .await
                .iter()
                .filter(|(id, _)| *id == 2)
                .map(|(_, b)| b.clone())
                .collect();
            if v.len() >= 3 || tokio::time::Instant::now() >= wait_c2 {
                break v;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        assert_eq!(conn2_frames.len(), 3, "expected 3 frames on conn #2, got {conn2_frames:?}");
        assert_eq!(
            conn2_frames[0],
            vec![1, 0x00, 0, 0x06, 0, 0, 0, 0, 0],
            "first key on reconnected WS MUST NOT carry stale LeftCtrl from conn #1"
        );
        assert_eq!(
            conn2_frames[1],
            vec![1, 0x00, 0, 0x06, 0x07, 0, 0, 0, 0],
            "second key on conn #2 MUST retain KeyC from conn #2"
        );
        assert_eq!(conn2_frames[2][1], 0x00, "mouse move on conn #2 MUST NOT carry stale left button from conn #1");

        // 2. Local permission revoke against a SILENT peer MUST close conn #2 (peer observes Close/EOF).
        *account_mode.lock().await = "readonly";
        assert!(!driver.probe().await.hid);
        let wait_close2 = tokio::time::Instant::now() + Duration::from_secs(1);
        let saw_close2 = loop {
            if closed_conns.lock().await.contains(&2) {
                break true;
            }
            if tokio::time::Instant::now() >= wait_close2 {
                break false;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        assert!(saw_close2, "silent peer MUST observe Close/EOF when permission is revoked locally");

        // 3. Restoring permission opens conn #3, and dropping the driver MUST close conn #3 on silent peer!
        *account_mode.lock().await = "control";
        assert!(driver.probe().await.hid);
        assert_eq!(conn_seq.load(Ordering::Acquire), 3);
        drop(driver);
        let wait_close3 = tokio::time::Instant::now() + Duration::from_secs(1);
        let saw_close3 = loop {
            if closed_conns.lock().await.contains(&3) {
                break true;
            }
            if tokio::time::Instant::now() >= wait_close3 {
                break false;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        assert!(saw_close3, "silent peer MUST observe Close/EOF when NanoKvmDriver is dropped");

        // 4. Token expires & re-login yields a READ-ONLY account -> direct send_hid(Key) and TypeText fail closed!
        let driver_relogin_ro = NanoKvmDriver::new(KvmConfig {
            driver: KVM_BACKEND_NANOKVM.to_string(),
            explicit_url: Some(format!("http://{addr}")),
            auth_cookie: Some("nano-kvm-token=tok-v1".to_string()),
            username: Some("op".to_string()),
            password: Some("pw".to_string()),
            auto_discover: false,
            ..KvmConfig::default()
        });
        assert!(driver_relogin_ro.probe().await.hid); // conn #4 (tok-v1, control)
        // Rotate token server-side and downgrade re-logged-in session to readonly.
        token_version.fetch_add(1, Ordering::AcqRel);
        *account_mode.lock().await = "readonly";
        // Direct TypeText triggers 401 -> try_login -> MUST re-check permission and refuse paste!
        let paste_before = paste_count.load(Ordering::Acquire);
        assert_eq!(
            driver_relogin_ro
                .send_hid(KvmHidCommand::TypeText { text: "must-not-paste".to_string() })
                .await
                .unwrap_err()
                .code,
            KVM_ERROR_AUTH_FAILED
        );
        assert_eq!(paste_count.load(Ordering::Acquire), paste_before, "read-only re-login MUST NOT paste");

        // Now even calling send_hid(Key) on the stale live WS conn #4 sees invalidated permission and refuses + closes!
        assert_eq!(
            driver_relogin_ro
                .send_hid(KvmHidCommand::Key { key: "KeyA".to_string(), action: KvmInputAction::Pressed })
                .await
                .unwrap_err()
                .code,
            KVM_ERROR_AUTH_FAILED
        );
        let wait_close4 = tokio::time::Instant::now() + Duration::from_secs(1);
        let saw_close4 = loop {
            if closed_conns.lock().await.contains(&4) {
                break true;
            }
            if tokio::time::Instant::now() >= wait_close4 {
                break false;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        assert!(saw_close4, "old conn #4 MUST be closed after re-login downgraded session to read-only");
        assert!(
            !frames_by_conn.lock().await.iter().any(|(id, _)| *id == 5),
            "no HID frame may be sent on a read-only re-logged-in WS session"
        );

        server.abort();
    }
}
