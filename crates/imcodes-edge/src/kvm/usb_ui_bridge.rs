#[cfg(not(target_os = "linux"))]
use super::KVM_ERROR_KVM_UNAVAILABLE;
use super::{
    KvmError, KVM_ERROR_TIMEOUT, KVM_TARGET_OS_LINUX, KVM_TARGET_OS_MACOS, KVM_TARGET_OS_WINDOWS,
};
use imcodes_aikvm_bridge::protocol::{
    clamp_tree_limits, decode_frame, encode_frame, extract_foreground_context, normalize_scope,
    validate_type_text, BridgeRequest, BridgeResponse, LineFrameDecoder, TreeLimits,
    BRIDGE_BINARY_NAME, CAP_TYPE_TEXT, DEFAULT_REQUEST_TIMEOUT_MS, ERR_INPUT_BLOCKED,
    ERR_PARTIAL_DELIVERY, ERR_UNSUPPORTED_OP, MAX_FRAME_BYTES, MAX_REQUEST_TIMEOUT_MS,
    SCOPE_FOREGROUND,
};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, RwLock};
use std::time::{Duration, Instant};

pub const ENV_KVM_UI_SERIAL_DEV: &str = "IMCODES_KVM_UI_SERIAL_DEV";
pub const DEFAULT_UI_SERIAL_DEV: &str = "/dev/ttyGS0";
pub const KVM_ERROR_UI_BRIDGE_UNAVAILABLE: &str = "ui_bridge_unavailable";
pub const KVM_ERROR_UI_BRIDGE_CANCELLED: &str = "cancelled";

const NEGATIVE_PROBE_CACHE_TTL: Duration = Duration::from_secs(3);
const POSITIVE_PING_CACHE_TTL: Duration = Duration::from_secs(5);
const TARGET_OS_CACHE_TTL: Duration = Duration::from_secs(60);

/// Normalizes a raw target OS string reported by `imcodes-aikvm-bridge` into the
/// canonical KVM wire identifier (`"windows" | "macos" | "linux"`).
pub fn normalize_target_os(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "windows" | "win32" | "win" => Some(KVM_TARGET_OS_WINDOWS),
        "macos" | "darwin" | "osx" => Some(KVM_TARGET_OS_MACOS),
        "linux" => Some(KVM_TARGET_OS_LINUX),
        _ => None,
    }
}
/// Invalidates any half-written JSON frame (including a complete `{...}` missing only `\n`)
/// and terminates the line so the next NDJSON request starts cleanly at column 0.
pub(crate) const FRAME_RESYNC_BYTES: &[u8] = b"!\n";

fn check_pre_write_gate(
    ctx: &UiBridgeCancelContext,
    is_side_effecting: bool,
    written: usize,
) -> Result<(), KvmError> {
    if ctx.is_cancelled() {
        return Err(if is_side_effecting && written > 0 {
            KvmError::new(
                ERR_PARTIAL_DELIVERY,
                "UI bridge type_text cancelled after partial serial write",
            )
        } else {
            KvmError::new(
                KVM_ERROR_UI_BRIDGE_CANCELLED,
                "UI bridge request cancelled before write",
            )
        });
    }
    if ctx.remaining().is_zero() {
        return Err(if is_side_effecting && written > 0 {
            KvmError::new(
                ERR_PARTIAL_DELIVERY,
                "Timed out writing type_text to USB UIA bridge after partial serial write",
            )
        } else {
            KvmError::new(
                KVM_ERROR_TIMEOUT,
                "Timed out writing to USB UIA bridge before dispatch",
            )
        });
    }
    Ok(())
}

/// Caller-supplied cancellation, connection-generation, and enqueue-time deadline context
/// shared across queueing, serial polling, and response validation for side-effecting ops.
#[derive(Clone)]
pub struct UiBridgeCancelContext {
    pub cancel_flag: Option<Arc<AtomicBool>>,
    pub conn_gen: Option<Arc<AtomicU64>>,
    pub expected_conn_gen: Option<u64>,
    pub deadline: Instant,
}

impl UiBridgeCancelContext {
    pub fn from_timeout(timeout: Duration) -> Self {
        Self {
            cancel_flag: None,
            conn_gen: None,
            expected_conn_gen: None,
            deadline: Instant::now() + timeout.min(Duration::from_millis(MAX_REQUEST_TIMEOUT_MS)),
        }
    }

    pub fn is_cancelled(&self) -> bool {
        if self
            .cancel_flag
            .as_ref()
            .is_some_and(|f| f.load(Ordering::Acquire))
        {
            return true;
        }
        if let (Some(gen), Some(expected)) = (&self.conn_gen, self.expected_conn_gen) {
            if gen.load(Ordering::Acquire) != expected {
                return true;
            }
        }
        false
    }

    pub fn remaining(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }
}

/// Pluggable framed serial transport so protocol, timeout, framing, and stale-reply behavior
/// can be deterministically unit-tested without real USB hardware.
pub trait SerialBridgeTransport: Send + Sync + 'static {
    fn roundtrip(&self, request_frame: &[u8], request_id: &str, timeout: Duration) -> Result<BridgeResponse, KvmError>;
    fn roundtrip_cancellable(
        &self,
        request_frame: &[u8],
        request_id: &str,
        ctx: &UiBridgeCancelContext,
    ) -> Result<BridgeResponse, KvmError> {
        if ctx.is_cancelled() {
            return Err(KvmError::new(
                KVM_ERROR_UI_BRIDGE_CANCELLED,
                "UI bridge request cancelled before dispatch",
            ));
        }
        let rem = ctx.remaining();
        if rem.is_zero() {
            return Err(KvmError::new(
                KVM_ERROR_TIMEOUT,
                "UI bridge request deadline expired before dispatch",
            ));
        }
        self.roundtrip(request_frame, request_id, rem)
    }
    fn device_label(&self) -> String;
}

#[cfg(target_os = "linux")]
#[derive(Default)]
struct LinuxSerialState {
    file: Option<std::fs::File>,
    needs_resync: bool,
}

/// Real Linux USB CDC-ACM gadget tty client (`/dev/ttyGS0` <-> Windows `usbser.sys` `COMx`).
pub struct LinuxSerialBridgeTransport {
    configured_dev: RwLock<Option<PathBuf>>,
    #[cfg(target_os = "linux")]
    fd: StdMutex<LinuxSerialState>,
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
            fd: StdMutex::new(LinuxSerialState::default()),
        }
    }

    pub fn set_discovered_dev(&self, dev: Option<PathBuf>) {
        if let Ok(mut g) = self.configured_dev.write() {
            if *g != dev {
                *g = dev;
                #[cfg(target_os = "linux")]
                if let Ok(mut s) = self.fd.lock() {
                    s.file = None;
                    s.needs_resync = false;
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
        let ctx = UiBridgeCancelContext::from_timeout(timeout);
        self.roundtrip_cancellable(request_frame, request_id, &ctx)
    }

    #[cfg(target_os = "linux")]
    fn roundtrip_cancellable(
        &self,
        request_frame: &[u8],
        request_id: &str,
        ctx: &UiBridgeCancelContext,
    ) -> Result<BridgeResponse, KvmError> {
        use std::io::{Read, Write};
        use std::os::fd::AsRawFd;

        let is_side_effecting = request_id.starts_with("type-");
        if ctx.is_cancelled() {
            return Err(KvmError::new(
                KVM_ERROR_UI_BRIDGE_CANCELLED,
                "UI bridge request cancelled before dispatch",
            ));
        }
        if ctx.remaining().is_zero() {
            return Err(KvmError::new(
                KVM_ERROR_TIMEOUT,
                "UI bridge request deadline expired before dispatch",
            ));
        }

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

        // Bounded lock acquisition so queued side-effecting ops respect cancel/conn_gen/deadline
        // before ever touching the serial fd.
        let mut guard = loop {
            if ctx.is_cancelled() {
                return Err(KvmError::new(
                    KVM_ERROR_UI_BRIDGE_CANCELLED,
                    "UI bridge request cancelled while queued",
                ));
            }
            match self.fd.try_lock() {
                Ok(g) => break g,
                Err(std::sync::TryLockError::WouldBlock) => {
                    let rem = ctx.remaining();
                    if rem.is_zero() {
                        return Err(KvmError::new(
                            KVM_ERROR_TIMEOUT,
                            "Timed out waiting for USB UIA serial lock before dispatch",
                        ));
                    }
                    std::thread::sleep(rem.min(Duration::from_millis(5)));
                }
                Err(std::sync::TryLockError::Poisoned(_)) => {
                    return Err(KvmError::new(
                        KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
                        "USB UIA transport lock poisoned",
                    ));
                }
            }
        };
        if ctx.is_cancelled() {
            return Err(KvmError::new(
                KVM_ERROR_UI_BRIDGE_CANCELLED,
                "UI bridge request cancelled before open/drain",
            ));
        }
        if guard.file.is_none() {
            let file = open_tty_nonblock(&path).map_err(|e| {
                KvmError::new(
                    KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
                    format!("Failed to open {} ({e}); ensure {BRIDGE_BINARY_NAME} is running", path.display()),
                )
            })?;
            guard.file = Some(file);
        }

        let raw_fd = guard.file.as_ref().unwrap().as_raw_fd();

        // Drain any stale buffered bytes left over from a previous timed-out request.
        let mut stale = [0u8; 4096];
        loop {
            if let Err(err) = check_pre_write_gate(ctx, false, 0) {
                return Err(err);
            }
            match guard.file.as_mut().unwrap().read(&mut stale) {
                Ok(0) => break,
                Ok(_) => continue,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(_) => {
                    guard.file = None;
                    return Err(KvmError::new(
                        KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
                        format!("USB UIA serial {} disconnected; install/run {BRIDGE_BINARY_NAME}", path.display()),
                    ));
                }
            }
        }

        // If a previous request aborted mid-frame, poison+terminate that partial frame with `!\n`
        // BEFORE sending byte 0 of this new request so stale JSON can never execute or corrupt it.
        if guard.needs_resync {
            let mut resync_written = 0usize;
            while resync_written < FRAME_RESYNC_BYTES.len() {
                if let Err(err) = check_pre_write_gate(ctx, false, 0) {
                    return Err(err);
                }
                let rem = ctx.remaining();
                let revents = match poll_fd(raw_fd, libc::POLLOUT, rem.as_millis().clamp(1, 50) as i32) {
                    Ok(r) => r,
                    Err(e) => {
                        guard.file = None;
                        return Err(KvmError::new(KVM_ERROR_UI_BRIDGE_UNAVAILABLE, format!("poll resync failed: {e}")));
                    }
                };
                if (revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL)) != 0 {
                    guard.file = None;
                    return Err(KvmError::new(
                        KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
                        format!("USB UIA serial {} closed during frame resync", path.display()),
                    ));
                }
                if (revents & libc::POLLOUT) == 0 {
                    continue;
                }
                if let Err(err) = check_pre_write_gate(ctx, false, 0) {
                    return Err(err);
                }
                match guard.file.as_mut().unwrap().write(&FRAME_RESYNC_BYTES[resync_written..]) {
                    Ok(0) => {
                        guard.file = None;
                        return Err(KvmError::new(
                            KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
                            format!("USB UIA serial {} returned 0-byte resync write", path.display()),
                        ));
                    }
                    Ok(n) => resync_written += n,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
                    Err(e) => {
                        guard.file = None;
                        return Err(KvmError::new(
                            KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
                            format!("USB UIA serial {} resync write failed: {e}", path.display()),
                        ));
                    }
                }
            }
            guard.needs_resync = false;
        }

        // Helper: best-effort poison+terminate when aborting after a partial frame write.
        let poison_partial_frame = |state: &mut LinuxSerialState| {
            state.needs_resync = true;
            if let Some(f) = state.file.as_mut() {
                if let Ok(n) = f.write(FRAME_RESYNC_BYTES) {
                    if n == FRAME_RESYNC_BYTES.len() {
                        state.needs_resync = false;
                    }
                }
            }
        };

        // Write bounded request frame.
        // Side-effecting type_text frames must NOT return replayable errors once byte 0 is written.
        let mut written = 0usize;
        while written < request_frame.len() {
            if let Err(err) = check_pre_write_gate(ctx, is_side_effecting, written) {
                if written > 0 {
                    poison_partial_frame(&mut guard);
                    guard.file = None;
                }
                return Err(err);
            }
            let rem = ctx.remaining();
            let revents = match poll_fd(raw_fd, libc::POLLOUT, rem.as_millis().clamp(1, 50) as i32) {
                Ok(r) => r,
                Err(e) => {
                    if written > 0 {
                        guard.needs_resync = true;
                    }
                    guard.file = None;
                    let code = if is_side_effecting && written > 0 {
                        ERR_PARTIAL_DELIVERY
                    } else {
                        KVM_ERROR_UI_BRIDGE_UNAVAILABLE
                    };
                    return Err(KvmError::new(code, format!("poll write failed: {e}")));
                }
            };
            if (revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL)) != 0 {
                if written > 0 {
                    guard.needs_resync = true;
                }
                guard.file = None;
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
            // Re-check BOTH cancel and deadline immediately after POLLOUT and before write().
            if let Err(err) = check_pre_write_gate(ctx, is_side_effecting, written) {
                if written > 0 {
                    poison_partial_frame(&mut guard);
                    guard.file = None;
                }
                return Err(err);
            }
            match guard.file.as_mut().unwrap().write(&request_frame[written..]) {
                Ok(0) => {
                    if written > 0 {
                        guard.needs_resync = true;
                    }
                    guard.file = None;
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
                    if written > 0 {
                        guard.needs_resync = true;
                    }
                    guard.file = None;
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
            if ctx.is_cancelled() {
                return Err(if is_side_effecting {
                    KvmError::new(
                        ERR_PARTIAL_DELIVERY,
                        "UI bridge type_text cancelled after request write",
                    )
                } else {
                    KvmError::new(
                        KVM_ERROR_UI_BRIDGE_CANCELLED,
                        "UI bridge request cancelled while waiting for reply",
                    )
                });
            }
            let rem = ctx.remaining();
            if rem.is_zero() {
                return Err(if is_side_effecting {
                    KvmError::new(
                        ERR_PARTIAL_DELIVERY,
                        format!(
                            "USB UIA bridge type_text timed out waiting for reply on {} (may already be delivered)",
                            path.display()
                        ),
                    )
                } else {
                    KvmError::new(
                        KVM_ERROR_TIMEOUT,
                        format!(
                            "USB UIA bridge did not respond before deadline on {} (ensure {BRIDGE_BINARY_NAME} is running on target Windows host)",
                            path.display()
                        ),
                    )
                });
            }
            let revents = match poll_fd(raw_fd, libc::POLLIN, rem.as_millis().clamp(1, 50) as i32) {
                Ok(r) => r,
                Err(e) => {
                    guard.file = None;
                    return Err(KvmError::new(
                        post_write_err_code,
                        format!("poll read failed: {e}"),
                    ));
                }
            };
            if (revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL)) != 0 {
                guard.file = None;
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
            let n = match guard.file.as_mut().unwrap().read(&mut read_buf) {
                Ok(0) => {
                    guard.file = None;
                    return Err(KvmError::new(
                        post_write_err_code,
                        format!("USB UIA serial {} closed (EOF)", path.display()),
                    ));
                }
                Ok(n) => n,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
                Err(e) => {
                    guard.file = None;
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
    connected_at: Instant,
    connected: bool,
    ui_access: bool,
    target_os: Option<(Instant, &'static str)>,
    /// Separate freshness for ping-advertised `type_text` capability so `get_ui_tree`
    /// never marks an unprobed bridge as unsupported or extends a stale negative entry.
    type_text_cap: Option<(Instant, bool)>,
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

    fn record_ping_cache(
        &self,
        connected: bool,
        ui_access: bool,
        supports_type_text: bool,
        target_os: Option<&'static str>,
    ) {
        let now = Instant::now();
        if let Ok(mut g) = self.ping_cache.write() {
            let next_target_os = if connected {
                target_os.map(|os| (now, os)).or_else(|| {
                    g.as_ref()
                        .filter(|e| e.connected)
                        .and_then(|e| e.target_os)
                        .filter(|(os_at, _)| os_at.elapsed() <= TARGET_OS_CACHE_TTL)
                })
            } else {
                None
            };
            *g = Some(CachedPing {
                connected_at: now,
                connected,
                ui_access,
                target_os: next_target_os,
                type_text_cap: if connected {
                    Some((now, supports_type_text))
                } else {
                    None
                },
            });
        }
    }

    fn record_tree_connected(&self, ui_access: bool) {
        let now = Instant::now();
        if let Ok(mut g) = self.ping_cache.write() {
            let prev_cap = g.as_ref().and_then(|e| {
                e.type_text_cap
                    .filter(|(cap_at, _)| cap_at.elapsed() <= POSITIVE_PING_CACHE_TTL)
            });
            let prev_os = g.as_ref().and_then(|e| {
                e.target_os
                    .filter(|(os_at, _)| os_at.elapsed() <= TARGET_OS_CACHE_TTL)
            });
            *g = Some(CachedPing {
                connected_at: now,
                connected: true,
                ui_access,
                target_os: prev_os,
                type_text_cap: prev_cap,
            });
        }
    }

    fn mark_type_text_unsupported(&self) {
        let now = Instant::now();
        if let Ok(mut g) = self.ping_cache.write() {
            let ui_access = g.as_ref().map(|e| e.ui_access).unwrap_or(false);
            let prev_os = g.as_ref().and_then(|e| {
                e.target_os
                    .filter(|(os_at, _)| os_at.elapsed() <= TARGET_OS_CACHE_TTL)
            });
            *g = Some(CachedPing {
                connected_at: now,
                connected: true,
                ui_access,
                target_os: prev_os,
                type_text_cap: Some((now, false)),
            });
        }
    }

    /// Returns the last cached canonical target OS (`"windows" | "macos" | "linux"`), if still fresh.
    pub fn cached_target_os(&self) -> Option<&'static str> {
        let g = self.ping_cache.read().ok()?;
        let entry = g.as_ref()?;
        if !entry.connected {
            return None;
        }
        let (os_at, os) = entry.target_os?;
        if os_at.elapsed() <= TARGET_OS_CACHE_TTL {
            Some(os)
        } else {
            None
        }
    }

    /// Best-effort bounded target OS probe used asynchronously when a KVM session opens.
    /// Returns immediately without stalling when the serial device is absent or recently unreachable.
    pub async fn probe_target_os(&self, timeout: Duration) -> Option<&'static str> {
        if let Some(os) = self.cached_target_os() {
            return Some(os);
        }
        if let Some((false, _)) = self.cached_connected() {
            return None;
        }
        if let Some(lt) = &self.linux_transport {
            if !cfg!(target_os = "linux") || !lt.resolve_dev_path().exists() {
                return None;
            }
        }
        let bounded = timeout.min(Duration::from_millis(250));
        match self.ping(bounded).await {
            Ok(resp) if resp.ok => resp.os.as_deref().and_then(normalize_target_os),
            _ => None,
        }
    }

    fn cached_connected(&self) -> Option<(bool, bool)> {
        let g = self.ping_cache.read().ok()?;
        let entry = g.as_ref()?;
        let ttl = if entry.connected {
            POSITIVE_PING_CACHE_TTL
        } else {
            NEGATIVE_PROBE_CACHE_TTL
        };
        if entry.connected_at.elapsed() <= ttl {
            Some((entry.connected, entry.ui_access))
        } else {
            None
        }
    }

    fn cached_type_text_cap(&self) -> Option<bool> {
        let g = self.ping_cache.read().ok()?;
        let entry = g.as_ref()?;
        let (cap_at, supported) = entry.type_text_cap?;
        if cap_at.elapsed() <= POSITIVE_PING_CACHE_TTL {
            Some(supported)
        } else {
            None
        }
    }

    #[cfg(test)]
    pub fn expire_type_text_cap_for_test(&self) {
        if let Ok(mut g) = self.ping_cache.write() {
            if let Some(entry) = g.as_mut() {
                if let Some((cap_at, _)) = entry.type_text_cap.as_mut() {
                    *cap_at = Instant::now() - POSITIVE_PING_CACHE_TTL - Duration::from_secs(1);
                }
            }
        }
    }

    pub async fn ensure_type_text_capability(&self, timeout: Duration) -> Result<bool, KvmError> {
        if let Some((false, _)) = self.cached_connected() {
            return Ok(false);
        }
        if let Some(supported) = self.cached_type_text_cap() {
            return Ok(supported);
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
                r.os.as_deref().and_then(normalize_target_os),
            ),
            _ => self.record_ping_cache(false, false, false, None),
        }
        resp
    }

    pub async fn type_text(
        &self,
        text: &str,
        timeout: Duration,
    ) -> Result<BridgeResponse, KvmError> {
        let ctx = UiBridgeCancelContext::from_timeout(timeout);
        self.type_text_cancellable(text, ctx).await
    }

    pub async fn type_text_cancellable(
        &self,
        text: &str,
        ctx: UiBridgeCancelContext,
    ) -> Result<BridgeResponse, KvmError> {
        validate_type_text(text).map_err(|msg| KvmError::new(super::KVM_ERROR_INVALID_REQUEST, msg))?;
        if ctx.is_cancelled() {
            return Err(KvmError::new(
                KVM_ERROR_UI_BRIDGE_CANCELLED,
                "UI bridge type_text cancelled before dispatch",
            ));
        }
        if ctx.remaining().is_zero() {
            return Err(KvmError::new(
                KVM_ERROR_TIMEOUT,
                "UI bridge type_text deadline expired before dispatch",
            ));
        }
        if let Some((false, _)) = self.cached_connected() {
            return Err(KvmError::new(
                KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
                format!(
                    "USB UIA bridge unavailable on {} (install/run {BRIDGE_BINARY_NAME})",
                    self.device_label()
                ),
            ));
        }
        let req_id = self.alloc_req_id("type");
        let req = BridgeRequest::type_text(req_id.clone(), text);
        let wire = encode_frame(&req)
            .map_err(|e| KvmError::new(KVM_ERROR_UI_BRIDGE_UNAVAILABLE, e.to_string()))?;
        let transport = Arc::clone(&self.transport);
        let worker_ctx = ctx.clone();
        let res = tokio::task::spawn_blocking(move || {
            transport.roundtrip_cancellable(&wire, &req_id, &worker_ctx)
        })
        .await
        .map_err(|e| KvmError::new(ERR_PARTIAL_DELIVERY, format!("bridge task failed: {e}")))?;

        if ctx.is_cancelled() {
            return Err(KvmError::new(
                KVM_ERROR_UI_BRIDGE_CANCELLED,
                "UI bridge type_text cancelled or connection changed during execution",
            ));
        }

        match res {
            Ok(resp) if resp.ok => {
                self.record_ping_cache(true, resp.ui_access.unwrap_or(false), true, None);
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
                    KVM_ERROR_TIMEOUT => Err(KvmError::new(
                        ERR_PARTIAL_DELIVERY,
                        format!("timed out after dispatch: {msg}"),
                    )),
                    other => Err(KvmError::new(
                        ERR_PARTIAL_DELIVERY,
                        format!("{other}: {msg}"),
                    )),
                }
            }
            Err(err) if err.code == KVM_ERROR_UI_BRIDGE_CANCELLED => Err(err),
            Err(err) if err.code == KVM_ERROR_TIMEOUT => Err(KvmError::new(
                ERR_PARTIAL_DELIVERY,
                format!("timed out during type_text: {}", err.message),
            )),
            Err(err) if err.code == ERR_PARTIAL_DELIVERY => Err(err),
            Err(err) => {
                self.record_ping_cache(false, false, false, None);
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
                self.record_ping_cache(false, false, false, None);
                Err(err)
            }
        }
    }

    pub async fn probe_foreground_context(
        &self,
        timeout: Duration,
    ) -> Result<(String, Option<String>), KvmError> {
        // Avoid stalling every action_batch guard on a missing helper when recently probed absent.
        if let Some((false, _)) = self.cached_connected() {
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

    #[tokio::test]
    async fn tree_query_never_poisons_type_text_cap_and_upgrade_is_discovered_after_ttl() {
        use imcodes_aikvm_bridge::protocol::{CAP_UI_TREE, OP_TYPE_TEXT};

        let sample_tree = || {
            BridgeResponse::ok_tree(
                "tree".into(),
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
            )
        };

        // 1. get_ui_tree -> ensure_type_text_capability MUST still ping and discover `type_text`.
        let tx = Arc::new(MockTransport::with_replies(vec![
            Ok(sample_tree()),
            Ok(BridgeResponse::ok_ping_with_caps(
                "ping-2".into(),
                "windows",
                true,
                false,
                vec![CAP_UI_TREE.into(), CAP_TYPE_TEXT.into()],
            )),
            Ok(BridgeResponse::err(
                "type-3".into(),
                OP_TYPE_TEXT.into(),
                "timeout",
                "bridge timed out",
            )),
            Err(KvmError::new(KVM_ERROR_TIMEOUT, "serial reply timed out")),
        ]));
        let client =
            UsbUiBridgeClient::from_transport(Arc::clone(&tx) as Arc<dyn SerialBridgeTransport>);
        assert!(client.get_ui_tree(&Map::new(), Duration::from_secs(1)).await.is_ok());
        assert!(client.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap());
        assert_eq!(tx.captured.lock().unwrap()[1].op, "ping");

        // Post-dispatch timeout (both bridge reply and transport error) MUST map to ERR_PARTIAL_DELIVERY.
        let err1 = client.type_text("hi", Duration::from_secs(1)).await.unwrap_err();
        assert_eq!(err1.code, ERR_PARTIAL_DELIVERY);
        assert!(err1.message.to_ascii_lowercase().contains("timed out"));
        let err2 = client.type_text("hi", Duration::from_secs(1)).await.unwrap_err();
        assert_eq!(err2.code, ERR_PARTIAL_DELIVERY);
        assert!(err2.message.to_ascii_lowercase().contains("timed out"));

        // 2. Legacy ping (no caps) -> TTL expires -> get_ui_tree refreshes connected ONLY -> next check re-pings!
        let upg_tx = Arc::new(MockTransport::with_replies(vec![
            Ok(BridgeResponse::ok_ping("ping-1".into(), "windows", true, false)),
            Ok(sample_tree()),
            Ok(BridgeResponse::ok_ping_with_caps(
                "ping-3".into(),
                "windows",
                true,
                false,
                vec![CAP_UI_TREE.into(), CAP_TYPE_TEXT.into()],
            )),
        ]));
        let upg_client =
            UsbUiBridgeClient::from_transport(Arc::clone(&upg_tx) as Arc<dyn SerialBridgeTransport>);
        assert_eq!(upg_client.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap(), false);
        upg_client.expire_type_text_cap_for_test();
        assert!(upg_client.get_ui_tree(&Map::new(), Duration::from_secs(1)).await.is_ok());
        // Must re-ping even though get_ui_tree just refreshed `connected`.
        assert!(upg_client.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap());
        assert_eq!(upg_tx.captured.lock().unwrap().len(), 3);
    }

    #[test]
    fn pre_write_gate_checks_deadline_and_resync_poisons_stale_complete_json_without_executing() {
        use imcodes_aikvm_bridge::protocol::{CAP_TYPE_TEXT, CAP_UI_TREE, TypeTextSendError};
        use imcodes_aikvm_bridge::reconnect::{process_raw_frame, BridgeRuntimeInfo, UiTreeProvider, UiTreeSnapshot};

        // 1. Expired deadline right after POLLOUT: written==0 -> timeout; written>0 -> partial delivery.
        let expired = UiBridgeCancelContext {
            cancel_flag: None,
            conn_gen: None,
            expected_conn_gen: None,
            deadline: Instant::now() - Duration::from_millis(1),
        };
        assert_eq!(check_pre_write_gate(&expired, true, 0).unwrap_err().code, KVM_ERROR_TIMEOUT);
        assert_eq!(check_pre_write_gate(&expired, true, 12).unwrap_err().code, ERR_PARTIAL_DELIVERY);

        // 2. Cancelled right after POLLOUT: written==0 -> cancelled; written>0 -> partial delivery.
        let cancel_flag = Arc::new(AtomicBool::new(true));
        let cancelled = UiBridgeCancelContext {
            cancel_flag: Some(cancel_flag),
            conn_gen: None,
            expected_conn_gen: None,
            deadline: Instant::now() + Duration::from_secs(5),
        };
        assert_eq!(check_pre_write_gate(&cancelled, true, 0).unwrap_err().code, KVM_ERROR_UI_BRIDGE_CANCELLED);
        assert_eq!(check_pre_write_gate(&cancelled, true, 12).unwrap_err().code, ERR_PARTIAL_DELIVERY);

        // 3. Stale complete JSON missing ONLY trailing `\n` + FRAME_RESYNC_BYTES + NEW frame:
        //    OLD must NOT execute, NEW must execute EXACTLY ONCE.
        struct RecordingTextProvider {
            typed: StdMutex<Vec<String>>,
        }
        impl UiTreeProvider for RecordingTextProvider {
            fn runtime_info(&self) -> BridgeRuntimeInfo {
                BridgeRuntimeInfo { os: "windows", ui_access: true, elevated: false }
            }
            fn capabilities(&self) -> &'static [&'static str] {
                &[CAP_UI_TREE, CAP_TYPE_TEXT]
            }
            fn capture_ui_tree(&self, _: TreeLimits, _: &str, _: Duration) -> Result<UiTreeSnapshot, String> {
                Err("unused".into())
            }
            fn type_text(&self, text: &str) -> Result<(), TypeTextSendError> {
                self.typed.lock().unwrap().push(text.to_string());
                Ok(())
            }
        }

        let provider = RecordingTextProvider { typed: StdMutex::new(Vec::new()) };
        let mut decoder = LineFrameDecoder::new(MAX_FRAME_BYTES);
        let old_no_nl = encode_frame(&BridgeRequest::type_text("type-old", "OLD")).unwrap();
        let old_no_nl = &old_no_nl[..old_no_nl.len() - 1]; // strip ONLY trailing `\n`
        let new_wire = encode_frame(&BridgeRequest::type_text("type-new", "NEW")).unwrap();

        let mut replies = Vec::new();
        for chunk in [old_no_nl, FRAME_RESYNC_BYTES, new_wire.as_slice()] {
            for frame in decoder.push(chunk) {
                if let Ok(line) = frame {
                    if let Some(reply) = process_raw_frame(&line, &provider) {
                        replies.push(decode_frame::<BridgeResponse>(reply.strip_suffix(b"\n").unwrap()).unwrap());
                    }
                }
            }
        }
        assert_eq!(*provider.typed.lock().unwrap(), vec!["NEW".to_string()]);
        assert_eq!(replies.len(), 1);
        assert_eq!(replies[0].id, "type-new");
        assert!(replies[0].ok);

        // 4. Truncated mid-string JSON + FRAME_RESYNC_BYTES + NEW2 frame -> executes only NEW2.
        let mut replies2 = Vec::new();
        let new2_wire = encode_frame(&BridgeRequest::type_text("type-new2", "NEW2")).unwrap();
        for chunk in [br#"{"v":1,"id":"type-mid","op":"type_text","text":"PA"#.as_slice(), FRAME_RESYNC_BYTES, new2_wire.as_slice()] {
            for frame in decoder.push(chunk) {
                if let Ok(line) = frame {
                    if let Some(reply) = process_raw_frame(&line, &provider) {
                        replies2.push(decode_frame::<BridgeResponse>(reply.strip_suffix(b"\n").unwrap()).unwrap());
                    }
                }
            }
        }
        assert_eq!(*provider.typed.lock().unwrap(), vec!["NEW".to_string(), "NEW2".to_string()]);
        assert_eq!(replies2.len(), 1);
        assert_eq!(replies2[0].id, "type-new2");
    }

    #[test]
    fn normalize_target_os_maps_known_aliases_and_rejects_unknown() {
        assert_eq!(normalize_target_os("windows"), Some(KVM_TARGET_OS_WINDOWS));
        assert_eq!(normalize_target_os("  Win32 "), Some(KVM_TARGET_OS_WINDOWS));
        assert_eq!(normalize_target_os("win"), Some(KVM_TARGET_OS_WINDOWS));
        assert_eq!(normalize_target_os("macos"), Some(KVM_TARGET_OS_MACOS));
        assert_eq!(normalize_target_os("Darwin"), Some(KVM_TARGET_OS_MACOS));
        assert_eq!(normalize_target_os("OSX"), Some(KVM_TARGET_OS_MACOS));
        assert_eq!(normalize_target_os("linux"), Some(KVM_TARGET_OS_LINUX));
        assert_eq!(normalize_target_os("LINUX"), Some(KVM_TARGET_OS_LINUX));
        assert_eq!(normalize_target_os("freebsd"), None);
        assert_eq!(normalize_target_os(""), None);
    }

    #[tokio::test]
    async fn cached_target_os_tracks_ping_preserves_across_tree_and_clears_on_disconnect() {
        let sample_tree = || {
            BridgeResponse::ok_tree(
                "tree-2".into(),
                true,
                Some("Finder".into()),
                None,
                Some(42),
                UiNode {
                    role: "window".into(),
                    name: "Finder".into(),
                    class_name: String::new(),
                    automation_id: String::new(),
                    pid: Some(42),
                    enabled: true,
                    focused: true,
                    offscreen: false,
                    bounds: None,
                    children: vec![],
                },
                TreeLimits::default(),
                false,
            )
        };
        let tx = Arc::new(MockTransport::with_replies(vec![
            Ok(BridgeResponse::ok_ping("ping-1".into(), "darwin", true, false)),
            Ok(sample_tree()),
            Err(KvmError::new(KVM_ERROR_UI_BRIDGE_UNAVAILABLE, "disconnected")),
        ]));
        let client = UsbUiBridgeClient::from_transport(Arc::clone(&tx) as Arc<dyn SerialBridgeTransport>);

        assert_eq!(client.cached_target_os(), None);
        assert_eq!(
            client.probe_target_os(Duration::from_millis(250)).await,
            Some(KVM_TARGET_OS_MACOS)
        );
        // Second call uses cache without sending another ping.
        assert_eq!(
            client.probe_target_os(Duration::from_millis(250)).await,
            Some(KVM_TARGET_OS_MACOS)
        );
        assert_eq!(tx.captured.lock().unwrap().len(), 1);

        // Tree query keeps cached target OS intact.
        assert!(client.get_ui_tree(&Map::new(), Duration::from_secs(1)).await.is_ok());
        assert_eq!(client.cached_target_os(), Some(KVM_TARGET_OS_MACOS));

        // Disconnect clears cached target OS immediately.
        assert!(client.get_ui_tree(&Map::new(), Duration::from_secs(1)).await.is_err());
        assert_eq!(client.cached_target_os(), None);
    }
}
