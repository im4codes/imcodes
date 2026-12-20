#[cfg(not(target_os = "linux"))]
use super::KVM_ERROR_KVM_UNAVAILABLE;
use super::{KvmError, KVM_ERROR_TIMEOUT};
use imcodes_aikvm_bridge::protocol::{
    clamp_tree_limits, decode_frame, encode_frame, extract_foreground_context, normalize_scope,
    validate_type_text, BridgeRequest, BridgeResponse, LineFrameDecoder, TreeLimits,
    BRIDGE_BINARY_NAME, CAP_TYPE_TEXT, DEFAULT_REQUEST_TIMEOUT_MS, ERR_INPUT_BLOCKED,
    ERR_PARTIAL_DELIVERY, ERR_UNSUPPORTED_OP, MAX_FRAME_BYTES, MAX_REQUEST_TIMEOUT_MS,
    SCOPE_FOREGROUND,
};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, RwLock};
use std::time::{Duration, Instant};

pub const ENV_KVM_UI_SERIAL_DEV: &str = "IMCODES_KVM_UI_SERIAL_DEV";
pub const DEFAULT_UI_SERIAL_DEV: &str = "/dev/ttyGS0";
pub const KVM_ERROR_UI_BRIDGE_UNAVAILABLE: &str = "ui_bridge_unavailable";

const NEGATIVE_PROBE_CACHE_TTL: Duration = Duration::from_secs(3);
const POSITIVE_PING_CACHE_TTL: Duration = Duration::from_secs(5);

/// Pluggable framed serial transport so protocol, timeout, framing, and stale-reply behavior
/// can be deterministically unit-tested without real USB hardware.
pub trait SerialBridgeTransport: Send + Sync + 'static {
    fn roundtrip(&self, request_frame: &[u8], request_id: &str, timeout: Duration) -> Result<BridgeResponse, KvmError>;
    fn device_label(&self) -> String;
}

/// Real Linux USB CDC-ACM gadget tty client (`/dev/ttyGS0` <-> Windows `usbser.sys` `COMx`).
pub struct LinuxSerialBridgeTransport {
    configured_dev: RwLock<Option<PathBuf>>,
    #[cfg(target_os = "linux")]
    fd: StdMutex<Option<std::fs::File>>,
}

impl LinuxSerialBridgeTransport {
    pub fn new(explicit_dev: Option<PathBuf>) -> Self {
        let initial = explicit_dev.or_else(|| {
            std::env::var(ENV_KVM_UI_SERIAL_DEV)
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        });
        Self {
            configured_dev: RwLock::new(initial),
            #[cfg(target_os = "linux")]
            fd: StdMutex::new(None),
        }
    }

    pub fn set_discovered_dev(&self, dev: Option<PathBuf>) {
        if let Ok(mut g) = self.configured_dev.write() {
            if *g != dev {
                *g = dev;
                #[cfg(target_os = "linux")]
                if let Ok(mut f) = self.fd.lock() {
                    *f = None;
                }
            }
        }
    }

    fn resolve_dev_path(&self) -> PathBuf {
        if let Ok(g) = self.configured_dev.read() {
            if let Some(p) = g.as_ref() {
                return p.clone();
            }
        }
        PathBuf::from(DEFAULT_UI_SERIAL_DEV)
    }
}

#[cfg(target_os = "linux")]
fn configure_tty_raw(fd: std::os::fd::RawFd) {
    unsafe {
        let mut tio: libc::termios = std::mem::zeroed();
        if libc::tcgetattr(fd, &mut tio) == 0 {
            libc::cfmakeraw(&mut tio);
            tio.c_cflag |= libc::CLOCAL | libc::CREAD;
            tio.c_cc[libc::VMIN] = 0;
            tio.c_cc[libc::VTIME] = 0;
            let _ = libc::cfsetispeed(&mut tio, libc::B115200);
            let _ = libc::cfsetospeed(&mut tio, libc::B115200);
            let _ = libc::tcsetattr(fd, libc::TCSANOW, &tio);
            let _ = libc::tcflush(fd, libc::TCIOFLUSH);
        }
    }
}

#[cfg(target_os = "linux")]
fn open_tty_nonblock(path: &Path) -> Result<std::fs::File, std::io::Error> {
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::OpenOptionsExt;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOCTTY | libc::O_NONBLOCK)
        .open(path)?;
    configure_tty_raw(file.as_raw_fd());
    Ok(file)
}

#[cfg(target_os = "linux")]
fn poll_fd(fd: std::os::fd::RawFd, events: i16, timeout_ms: i32) -> Result<i16, std::io::Error> {
    let mut pfd = libc::pollfd {
        fd,
        events,
        revents: 0,
    };
    loop {
        let rc = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
        if rc > 0 {
            return Ok(pfd.revents);
        }
        if rc == 0 {
            return Ok(0);
        }
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        return Err(err);
    }
}

impl SerialBridgeTransport for LinuxSerialBridgeTransport {
    fn device_label(&self) -> String {
        self.resolve_dev_path().display().to_string()
    }

    #[cfg(target_os = "linux")]
    fn roundtrip(
        &self,
        request_frame: &[u8],
        request_id: &str,
        timeout: Duration,
    ) -> Result<BridgeResponse, KvmError> {
        use std::io::{Read, Write};
        use std::os::fd::AsRawFd;

        let path = self.resolve_dev_path();
        if !path.exists() {
            return Err(KvmError::new(
                KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
                format!(
                    "USB UIA serial device {} not present (enable acm.usb0 gadget and install/run {BRIDGE_BINARY_NAME} on target Windows host)",
                    path.display()
                ),
            ));
        }

        let mut guard = self.fd.lock().map_err(|_| {
            KvmError::new(KVM_ERROR_UI_BRIDGE_UNAVAILABLE, "USB UIA transport lock poisoned")
        })?;
        if guard.is_none() {
            let file = open_tty_nonblock(&path).map_err(|e| {
                KvmError::new(
                    KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
                    format!("Failed to open {} ({e}); ensure {BRIDGE_BINARY_NAME} is running", path.display()),
                )
            })?;
            *guard = Some(file);
        }

        let deadline = Instant::now() + timeout;
        let raw_fd = guard.as_ref().unwrap().as_raw_fd();

        // Drain any stale buffered bytes left over from a previous timed-out request.
        let mut stale = [0u8; 4096];
        loop {
            match guard.as_mut().unwrap().read(&mut stale) {
                Ok(0) => break,
                Ok(_) => continue,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(_) => {
                    *guard = None;
                    return Err(KvmError::new(
                        KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
                        format!("USB UIA serial {} disconnected; install/run {BRIDGE_BINARY_NAME}", path.display()),
                    ));
                }
            }
        }

        // Write bounded request frame.
        // Side-effecting type_text frames must NOT return replayable UI_BRIDGE_UNAVAILABLE once byte 0 is written.
        let is_side_effecting = request_id.starts_with("type-");
        let mut written = 0usize;
        while written < request_frame.len() {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                *guard = None;
                return Err(KvmError::new(
                    KVM_ERROR_TIMEOUT,
                    format!("Timed out writing to USB UIA bridge on {}", path.display()),
                ));
            }
            let revents = match poll_fd(raw_fd, libc::POLLOUT, rem.as_millis().clamp(1, 500) as i32) {
                Ok(r) => r,
                Err(e) => {
                    *guard = None;
                    let code = if is_side_effecting && written > 0 {
                        ERR_PARTIAL_DELIVERY
                    } else {
                        KVM_ERROR_UI_BRIDGE_UNAVAILABLE
                    };
                    return Err(KvmError::new(code, format!("poll write failed: {e}")));
                }
            };
            if (revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL)) != 0 {
                *guard = None;
                let code = if is_side_effecting && written > 0 {
                    ERR_PARTIAL_DELIVERY
                } else {
                    KVM_ERROR_UI_BRIDGE_UNAVAILABLE
                };
                return Err(KvmError::new(
                    code,
                    format!(
                        "USB UIA serial {} closed by host (ensure {BRIDGE_BINARY_NAME} is running on Windows)",
                        path.display()
                    ),
                ));
            }
            if (revents & libc::POLLOUT) == 0 {
                continue;
            }
            match guard.as_mut().unwrap().write(&request_frame[written..]) {
                Ok(0) => {
                    *guard = None;
                    let code = if is_side_effecting && written > 0 {
                        ERR_PARTIAL_DELIVERY
                    } else {
                        KVM_ERROR_UI_BRIDGE_UNAVAILABLE
                    };
                    return Err(KvmError::new(
                        code,
                        format!("USB UIA serial {} returned 0-byte write", path.display()),
                    ));
                }
                Ok(n) => written += n,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
                Err(e) => {
                    *guard = None;
                    let code = if is_side_effecting && written > 0 {
                        ERR_PARTIAL_DELIVERY
                    } else {
                        KVM_ERROR_UI_BRIDGE_UNAVAILABLE
                    };
                    return Err(KvmError::new(
                        code,
                        format!(
                            "USB UIA serial {} write failed ({e}); ensure {BRIDGE_BINARY_NAME} is running",
                            path.display()
                        ),
                    ));
                }
            }
        }

        // Read response frames until one matches `request_id`.
        let post_write_err_code = if is_side_effecting {
            ERR_PARTIAL_DELIVERY
        } else {
            KVM_ERROR_UI_BRIDGE_UNAVAILABLE
        };
        let mut decoder = LineFrameDecoder::new(MAX_FRAME_BYTES);
        let mut read_buf = [0u8; 4096];
        loop {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                return Err(KvmError::new(
                    KVM_ERROR_TIMEOUT,
                    format!(
                        "USB UIA bridge did not respond within {}ms on {} (ensure {BRIDGE_BINARY_NAME} is running on target Windows host)",
                        timeout.as_millis(),
                        path.display()
                    ),
                ));
            }
            let revents = match poll_fd(raw_fd, libc::POLLIN, rem.as_millis().clamp(1, 500) as i32) {
                Ok(r) => r,
                Err(e) => {
                    *guard = None;
                    return Err(KvmError::new(
                        post_write_err_code,
                        format!("poll read failed: {e}"),
                    ));
                }
            };
            if (revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL)) != 0 {
                *guard = None;
                return Err(KvmError::new(
                    post_write_err_code,
                    format!(
                        "USB UIA serial {} hung up (ensure {BRIDGE_BINARY_NAME} is running on target Windows host)",
                        path.display()
                    ),
                ));
            }
            if (revents & libc::POLLIN) == 0 {
                continue;
            }
            let n = match guard.as_mut().unwrap().read(&mut read_buf) {
                Ok(0) => {
                    *guard = None;
                    return Err(KvmError::new(
                        post_write_err_code,
                        format!("USB UIA serial {} closed (EOF)", path.display()),
                    ));
                }
                Ok(n) => n,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
                Err(e) => {
                    *guard = None;
                    return Err(KvmError::new(
                        post_write_err_code,
                        format!("USB UIA serial {} read error: {e}", path.display()),
                    ));
                }
            };
            for item in decoder.push(&read_buf[..n]) {
                let Ok(line) = item else {
                    continue;
                };
                let Ok(resp) = decode_frame::<BridgeResponse>(&line) else {
                    continue;
                };
                if resp.id == request_id {
                    return Ok(resp);
                }
                // Discard stale reply belonging to an earlier timed-out request.
            }
        }
    }

    #[cfg(not(target_os = "linux"))]
    fn roundtrip(
        &self,
        _request_frame: &[u8],
        _request_id: &str,
        _timeout: Duration,
    ) -> Result<BridgeResponse, KvmError> {
        Err(KvmError::new(
            KVM_ERROR_KVM_UNAVAILABLE,
            format!("USB serial UIA bridge is only supported on Linux KVM hosts ({BRIDGE_BINARY_NAME})"),
        ))
    }
}

struct CachedPing {
    at: Instant,
    connected: bool,
    ui_access: bool,
    supports_type_text: bool,
}

pub struct UsbUiBridgeClient {
    transport: Arc<dyn SerialBridgeTransport>,
    linux_transport: Option<Arc<LinuxSerialBridgeTransport>>,
    next_id: AtomicU64,
    ping_cache: RwLock<Option<CachedPing>>,
}

impl UsbUiBridgeClient {
    pub fn new(explicit_dev: Option<PathBuf>) -> Self {
        let lt = Arc::new(LinuxSerialBridgeTransport::new(explicit_dev));
        let transport: Arc<dyn SerialBridgeTransport> = lt.clone();
        Self {
            transport,
            linux_transport: Some(lt),
            next_id: AtomicU64::new(1),
            ping_cache: RwLock::new(None),
        }
    }

    #[cfg(test)]
    pub fn from_transport(transport: Arc<dyn SerialBridgeTransport>) -> Self {
        Self {
            transport,
            linux_transport: None,
            next_id: AtomicU64::new(1),
            ping_cache: RwLock::new(None),
        }
    }

    pub fn set_discovered_dev(&self, dev: Option<PathBuf>) {
        if let Some(lt) = &self.linux_transport {
            lt.set_discovered_dev(dev);
        }
    }

    pub fn device_label(&self) -> String {
        self.transport.device_label()
    }

    fn alloc_req_id(&self, prefix: &str) -> String {
        let seq = self.next_id.fetch_add(1, Ordering::Relaxed);
        format!("{prefix}-{seq}")
    }

    fn record_ping_cache(&self, connected: bool, ui_access: bool, supports_type_text: bool) {
        if let Ok(mut g) = self.ping_cache.write() {
            *g = Some(CachedPing {
                at: Instant::now(),
                connected,
                ui_access,
                supports_type_text,
            });
        }
    }

    fn record_tree_connected(&self, ui_access: bool) {
        if let Ok(mut g) = self.ping_cache.write() {
            let prev_type_text = g
                .as_ref()
                .filter(|e| e.connected && e.at.elapsed() <= POSITIVE_PING_CACHE_TTL)
                .map(|e| e.supports_type_text)
                .unwrap_or(false);
            *g = Some(CachedPing {
                at: Instant::now(),
                connected: true,
                ui_access,
                supports_type_text: prev_type_text,
            });
        }
    }

    fn mark_type_text_unsupported(&self) {
        if let Ok(mut g) = self.ping_cache.write() {
            let ui_access = g.as_ref().map(|e| e.ui_access).unwrap_or(false);
            *g = Some(CachedPing {
                at: Instant::now(),
                connected: true,
                ui_access,
                supports_type_text: false,
            });
        }
    }

    fn cached_ping(&self) -> Option<(bool, bool, bool)> {
        let g = self.ping_cache.read().ok()?;
        let entry = g.as_ref()?;
        let ttl = if entry.connected {
            POSITIVE_PING_CACHE_TTL
        } else {
            NEGATIVE_PROBE_CACHE_TTL
        };
        if entry.at.elapsed() <= ttl {
            Some((entry.connected, entry.ui_access, entry.supports_type_text))
        } else {
            None
        }
    }

    pub async fn ensure_type_text_capability(&self, timeout: Duration) -> Result<bool, KvmError> {
        if let Some((connected, _, supports_type_text)) = self.cached_ping() {
            return Ok(connected && supports_type_text);
        }
        match self.ping(timeout).await {
            Ok(r) if r.ok => Ok(r.has_capability(CAP_TYPE_TEXT)),
            _ => Ok(false),
        }
    }

    pub async fn ping(&self, timeout: Duration) -> Result<BridgeResponse, KvmError> {
        let clamped_timeout = timeout.min(Duration::from_millis(MAX_REQUEST_TIMEOUT_MS));
        let req_id = self.alloc_req_id("ping");
        let req = BridgeRequest::ping(req_id.clone());
        let wire = encode_frame(&req).map_err(|e| KvmError::new(KVM_ERROR_UI_BRIDGE_UNAVAILABLE, e.to_string()))?;
        let transport = Arc::clone(&self.transport);
        let resp = tokio::task::spawn_blocking(move || transport.roundtrip(&wire, &req_id, clamped_timeout))
            .await
            .map_err(|e| KvmError::new(KVM_ERROR_UI_BRIDGE_UNAVAILABLE, format!("bridge task failed: {e}")))?;
        match &resp {
            Ok(r) if r.ok => self.record_ping_cache(
                true,
                r.ui_access.unwrap_or(false),
                r.has_capability(CAP_TYPE_TEXT),
            ),
            _ => self.record_ping_cache(false, false, false),
        }
        resp
    }

    pub async fn type_text(
        &self,
        text: &str,
        timeout: Duration,
    ) -> Result<BridgeResponse, KvmError> {
        validate_type_text(text).map_err(|msg| KvmError::new(super::KVM_ERROR_INVALID_REQUEST, msg))?;
        if let Some((false, _, _)) = self.cached_ping() {
            return Err(KvmError::new(
                KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
                format!(
                    "USB UIA bridge unavailable on {} (install/run {BRIDGE_BINARY_NAME})",
                    self.device_label()
                ),
            ));
        }
        let clamped_timeout = timeout.min(Duration::from_millis(MAX_REQUEST_TIMEOUT_MS));
        let req_id = self.alloc_req_id("type");
        let req = BridgeRequest::type_text(req_id.clone(), text);
        let wire = encode_frame(&req)
            .map_err(|e| KvmError::new(KVM_ERROR_UI_BRIDGE_UNAVAILABLE, e.to_string()))?;
        let transport = Arc::clone(&self.transport);
        let res = tokio::task::spawn_blocking(move || transport.roundtrip(&wire, &req_id, clamped_timeout))
            .await
            .map_err(|e| KvmError::new(ERR_PARTIAL_DELIVERY, format!("bridge task failed: {e}")))?;

        match res {
            Ok(resp) if resp.ok => {
                self.record_ping_cache(true, resp.ui_access.unwrap_or(false), true);
                Ok(resp)
            }
            Ok(resp) => {
                let code = resp.error.as_deref().unwrap_or(ERR_PARTIAL_DELIVERY);
                let msg = resp
                    .message
                    .unwrap_or_else(|| "Windows UIA bridge type_text failed".to_string());
                if resp.partial || code == ERR_PARTIAL_DELIVERY || code == "partial_delivery" {
                    return Err(KvmError::new(ERR_PARTIAL_DELIVERY, msg));
                }
                match code {
                    ERR_UNSUPPORTED_OP => {
                        self.mark_type_text_unsupported();
                        Err(KvmError::new(ERR_UNSUPPORTED_OP, msg))
                    }
                    ERR_INPUT_BLOCKED => Err(KvmError::new(ERR_INPUT_BLOCKED, msg)),
                    KVM_ERROR_TIMEOUT => Err(KvmError::new(KVM_ERROR_TIMEOUT, msg)),
                    other => Err(KvmError::new(
                        ERR_PARTIAL_DELIVERY,
                        format!("{other}: {msg}"),
                    )),
                }
            }
            Err(err) => {
                self.record_ping_cache(false, false, false);
                Err(err)
            }
        }
    }

    pub async fn get_ui_tree(
        &self,
        args: &Map<String, Value>,
        timeout: Duration,
    ) -> Result<BridgeResponse, KvmError> {
        let max_depth = args
            .get("maxDepth")
            .or_else(|| args.get("max_depth"))
            .and_then(|v| v.as_u64())
            .map(|n| n.min(u32::MAX as u64) as u32);
        let max_nodes = args
            .get("maxNodes")
            .or_else(|| args.get("max_nodes"))
            .and_then(|v| v.as_u64())
            .map(|n| n as usize);
        let max_bytes = args
            .get("maxBytes")
            .or_else(|| args.get("max_bytes"))
            .and_then(|v| v.as_u64())
            .map(|n| n as usize);
        let limits = clamp_tree_limits(max_depth, max_nodes, max_bytes);
        let scope = normalize_scope(args.get("scope").and_then(|v| v.as_str()));
        let clamped_timeout = timeout.min(Duration::from_millis(DEFAULT_REQUEST_TIMEOUT_MS));

        let req_id = self.alloc_req_id("tree");
        let req = BridgeRequest::get_ui_tree(req_id.clone(), limits, scope);
        let wire = encode_frame(&req).map_err(|e| KvmError::new(KVM_ERROR_UI_BRIDGE_UNAVAILABLE, e.to_string()))?;
        let transport = Arc::clone(&self.transport);
        let res = tokio::task::spawn_blocking(move || transport.roundtrip(&wire, &req_id, clamped_timeout))
            .await
            .map_err(|e| KvmError::new(KVM_ERROR_UI_BRIDGE_UNAVAILABLE, format!("bridge task failed: {e}")))?;

        match res {
            Ok(resp) if resp.ok => {
                self.record_tree_connected(resp.ui_access.unwrap_or(false));
                Ok(resp)
            }
            Ok(resp) => {
                let code = resp.error.as_deref().unwrap_or(KVM_ERROR_UI_BRIDGE_UNAVAILABLE);
                let msg = resp
                    .message
                    .unwrap_or_else(|| "Windows UIA bridge returned an error".to_string());
                Err(KvmError::new(
                    if code == KVM_ERROR_TIMEOUT {
                        KVM_ERROR_TIMEOUT
                    } else {
                        KVM_ERROR_UI_BRIDGE_UNAVAILABLE
                    },
                    msg,
                ))
            }
            Err(err) => {
                self.record_ping_cache(false, false, false);
                Err(err)
            }
        }
    }

    pub async fn probe_foreground_context(
        &self,
        timeout: Duration,
    ) -> Result<(String, Option<String>), KvmError> {
        // Avoid stalling every action_batch guard on a missing helper when recently probed absent.
        if let Some((false, _, _)) = self.cached_ping() {
            return Err(KvmError::new(
                KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
                format!(
                    "USB UIA bridge unavailable on {} (install/run {BRIDGE_BINARY_NAME})",
                    self.device_label()
                ),
            ));
        }
        let mut args = Map::new();
        args.insert("maxDepth".to_string(), Value::from(1));
        args.insert("maxNodes".to_string(), Value::from(1));
        args.insert("scope".to_string(), Value::from(SCOPE_FOREGROUND));
        let resp = self
            .get_ui_tree(&args, timeout.min(Duration::from_millis(1_500)))
            .await?;
        extract_foreground_context(&resp).ok_or_else(|| {
            KvmError::new(
                KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
                "USB UIA bridge response missing foreground app name",
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use imcodes_aikvm_bridge::protocol::{BridgeResponse, UiNode};
    use std::collections::VecDeque;

    struct MockTransport {
        replies: StdMutex<VecDeque<Result<BridgeResponse, KvmError>>>,
        captured: StdMutex<Vec<BridgeRequest>>,
    }

    impl MockTransport {
        fn with_replies(replies: Vec<Result<BridgeResponse, KvmError>>) -> Self {
            Self {
                replies: StdMutex::new(replies.into()),
                captured: StdMutex::new(Vec::new()),
            }
        }
    }

    impl SerialBridgeTransport for MockTransport {
        fn device_label(&self) -> String {
            "/dev/ttyGS-mock".to_string()
        }

        fn roundtrip(
            &self,
            request_frame: &[u8],
            request_id: &str,
            _timeout: Duration,
        ) -> Result<BridgeResponse, KvmError> {
            let line = request_frame.strip_suffix(b"\n").unwrap_or(request_frame);
            let req: BridgeRequest = decode_frame(line).unwrap();
            assert_eq!(req.id, request_id);
            self.captured.lock().unwrap().push(req);
            self.replies
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| Err(KvmError::new(KVM_ERROR_TIMEOUT, "no mock reply")))
        }
    }

    #[tokio::test]
    async fn client_ping_tree_and_foreground_context_cache() {
        let tree_node = UiNode {
            role: "window".into(),
            name: "Editor".into(),
            class_name: "Notepad".into(),
            automation_id: String::new(),
            pid: Some(77),
            enabled: true,
            focused: true,
            offscreen: false,
            bounds: None,
            children: vec![],
        };
        let transport = Arc::new(MockTransport::with_replies(vec![
            Ok(BridgeResponse::ok_ping("ping-1".into(), "windows", true, false)),
            Ok(BridgeResponse::ok_tree(
                "tree-2".into(),
                true,
                Some("notepad.exe".into()),
                Some("Editor".into()),
                Some(77),
                tree_node,
                TreeLimits::default(),
                false,
            )),
        ]));
        let client = UsbUiBridgeClient::from_transport(Arc::clone(&transport) as Arc<dyn SerialBridgeTransport>);

        let ping = client.ping(Duration::from_secs(2)).await.unwrap();
        assert_eq!(ping.ui_access, Some(true));
        let fg = client.probe_foreground_context(Duration::from_secs(2)).await.unwrap();
        assert_eq!(fg, ("notepad.exe".to_string(), Some("Editor".to_string())));

        let captured = transport.captured.lock().unwrap();
        assert_eq!(captured[1].max_depth, Some(1));
        assert_eq!(captured[1].max_nodes, Some(1));
        assert_eq!(captured[1].scope.as_deref(), Some("foreground"));
    }

    #[tokio::test]
    async fn disconnected_client_caches_negative_probe_briefly() {
        let transport = Arc::new(MockTransport::with_replies(vec![Err(KvmError::new(
            KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
            "device absent",
        ))]));
        let client = UsbUiBridgeClient::from_transport(Arc::clone(&transport) as Arc<dyn SerialBridgeTransport>);
        assert!(client.probe_foreground_context(Duration::from_secs(1)).await.is_err());
        assert!(client.probe_foreground_context(Duration::from_secs(1)).await.is_err());
        assert_eq!(transport.captured.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn type_text_capability_cache_legacy_compat_and_error_classification() {
        use imcodes_aikvm_bridge::protocol::{CAP_UI_TREE, OP_TYPE_TEXT};

        // 1. Legacy ping without capabilities -> false (cached, no second ping).
        let legacy_tx = Arc::new(MockTransport::with_replies(vec![Ok(
            BridgeResponse::ok_ping("ping-1".into(), "windows", true, false),
        )]));
        let legacy_client =
            UsbUiBridgeClient::from_transport(Arc::clone(&legacy_tx) as Arc<dyn SerialBridgeTransport>);
        assert_eq!(
            legacy_client.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap(),
            false
        );
        assert_eq!(
            legacy_client.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap(),
            false
        );
        assert_eq!(legacy_tx.captured.lock().unwrap().len(), 1);

        // 2. Capable bridge -> cached true, ok send, then ERR_UNSUPPORTED_OP disables only type_text while keeping connected=true.
        let tx = Arc::new(MockTransport::with_replies(vec![
            Ok(BridgeResponse::ok_ping_with_caps(
                "ping-1".into(),
                "windows",
                true,
                false,
                vec![CAP_UI_TREE.into(), CAP_TYPE_TEXT.into()],
            )),
            Ok(BridgeResponse::ok_type_text("type-2".into(), true)),
            Ok(BridgeResponse::err(
                "type-3".into(),
                OP_TYPE_TEXT.into(),
                ERR_INPUT_BLOCKED,
                "uipi blocked",
            )),
            Ok(BridgeResponse::err_partial(
                "type-4".into(),
                OP_TYPE_TEXT.into(),
                ERR_PARTIAL_DELIVERY,
                "half sent",
            )),
            Ok(BridgeResponse::err(
                "type-5".into(),
                OP_TYPE_TEXT.into(),
                ERR_UNSUPPORTED_OP,
                "old handler",
            )),
            Ok(BridgeResponse::ok_tree(
                "tree-6".into(),
                true,
                Some("notepad.exe".into()),
                None,
                Some(1),
                UiNode {
                    role: "window".into(),
                    name: "Doc".into(),
                    class_name: String::new(),
                    automation_id: String::new(),
                    pid: Some(1),
                    enabled: true,
                    focused: true,
                    offscreen: false,
                    bounds: None,
                    children: vec![],
                },
                TreeLimits::default(),
                false,
            )),
        ]));
        let client = UsbUiBridgeClient::from_transport(Arc::clone(&tx) as Arc<dyn SerialBridgeTransport>);
        assert!(client.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap());
        assert!(client.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap());
        assert!(client.type_text("中文🎉", Duration::from_secs(1)).await.is_ok());

        let blocked = client.type_text("abc", Duration::from_secs(1)).await.unwrap_err();
        assert_eq!(blocked.code, ERR_INPUT_BLOCKED);

        let partial = client.type_text("abc", Duration::from_secs(1)).await.unwrap_err();
        assert_eq!(partial.code, ERR_PARTIAL_DELIVERY);

        let unsup = client.type_text("abc", Duration::from_secs(1)).await.unwrap_err();
        assert_eq!(unsup.code, ERR_UNSUPPORTED_OP);
        // type_text capability is now false, but ui_tree remains usable!
        assert_eq!(
            client.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap(),
            false
        );
        assert!(client.get_ui_tree(&Map::new(), Duration::from_secs(1)).await.is_ok());
    }
}
