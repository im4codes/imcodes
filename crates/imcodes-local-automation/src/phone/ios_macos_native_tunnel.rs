//! Pure-Rust macOS zero-pairing Native CoreDevice Wi-Fi tunnel.
//!
//! Piggybacks Apple's stock `com.apple.CoreDevice.remotepairingd` + `/usr/libexec/remoted`
//! kernel `utun` tunnel via `/usr/lib/libSystem.B.dylib` (`libxpc` + `libdispatch` + `proc_pidpath`):
//! 1. Browse `remotepairingd` for macOS-paired devices (`RemotePairing.BrowseRequest`),
//!    create a per-device XPC endpoint connection, call `InitiatePairingCommand` (ignoring
//!    error code `1002` = already paired), and call `CreateAssertionCommand` to obtain the
//!    in-tunnel `tunnelIPAddress` and keep the tunnel alive via `assertionIdentifier`.
//! 2. Outside an Aqua GUI session (when `remotepairingd` returns `XPC_ERROR_CONNECTION_INVALID`),
//!    fall back cleanly to `xcrun devicectl device info details --device <udid> --json-output`.
//! 3. Parse `/usr/libexec/remotectl dumpstate` once to recover `remoted`'s own RSD handshake UUID.
//! 4. Find `remoted`'s active in-tunnel RSD port via orphaned `/usr/sbin/sysctl -b net.inet.tcp.pcblist_n`
//!    (with `/usr/bin/nettop` CSV fallback).
//! 5. Connect plain TCP to `[tunnelIPAddress]:port` and run `RsdHandshake::new_with_uuid`.
//!
//! Zero Python, zero `pymobiledevice3`, zero `RpPairingFile`, zero PIN, zero USB, zero root.

use idevice::services::rsd::RsdHandshake;
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::time::Duration;
use uuid::Uuid;

pub const MACOS_LOCAL_NETWORK_PERMISSION_ERR: &str = "macos_local_network_permission_required";
pub const MACOS_NATIVE_AQUA_UNAVAILABLE_ERR: &str = "macos_native_aqua_unavailable";
const REMOTED_PATH: &str = "/usr/libexec/remoted";
const XSO_SOCKET: u32 = 0x001;
const XSO_INPCB: u32 = 0x010;
const INP_IPV6: u8 = 0x02;
const RSD_CONNECT_ATTEMPTS: usize = 5;
const RSD_CONNECT_RETRY_DELAY: Duration = Duration::from_millis(500);
const RSD_SOCKET_TIMEOUT: Duration = Duration::from_secs(5);
const CMD_TIMEOUT: Duration = Duration::from_secs(10);

/// Device entry discovered from `com.apple.CoreDevice.remotepairingd` browse.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MacosNativeDeviceEntry {
    pub udid: String,
    pub name: Option<String>,
}

/// Parsed TCP PCB entry from `net.inet.tcp.pcblist_n`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParsedTcpPcb {
    pub pid: i32,
    pub version_flag: u8,
    pub foreign_addr: [u8; 16],
    pub foreign_port: u16,
}

/// Parsed `Established` row from `nettop -n -x -L 1 -m tcp -J interface,state`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedNettopRow {
    pub pid: i32,
    pub foreign_addr: String,
    pub foreign_port: u16,
}

/// Parse `net.inet.tcp.pcblist_n` binary bytes into `(pid, version_flag, foreign_addr, foreign_port)`.
///
/// Mirrors XNU's `xinpgen` header + alternating `XSO_SOCKET (0x001)` (effective pid at +68)
/// and `XSO_INPCB (0x010)` (foreign_port BE u16 at +16, inp_vflag at +44, foreign_addr at +48..64)
/// records aligned to 8-byte boundaries, terminated by a 24-byte trailing `xinpgen`.
pub fn parse_tcp_pcbs(data: &[u8]) -> Vec<ParsedTcpPcb> {
    let mut out = Vec::new();
    if data.len() < 4 {
        return out;
    }
    let mut offset = u32::from_le_bytes([data[0], data[1], data[2], data[3]]) as usize;
    if offset < 4 {
        return out;
    }
    let mut pending_pid: Option<i32> = None;
    let mut pending_inpcb: Option<(u8, [u8; 16], u16)> = None;
    while offset + 8 <= data.len() {
        let length = u32::from_le_bytes([
            data[offset],
            data[offset + 1],
            data[offset + 2],
            data[offset + 3],
        ]) as usize;
        let kind = u32::from_le_bytes([
            data[offset + 4],
            data[offset + 5],
            data[offset + 6],
            data[offset + 7],
        ]);
        if length == 24 {
            break;
        }
        if length < 8 || offset + length > data.len() {
            break;
        }
        if kind == XSO_SOCKET && offset + 72 <= data.len() {
            let pid = i32::from_le_bytes([
                data[offset + 68],
                data[offset + 69],
                data[offset + 70],
                data[offset + 71],
            ]);
            pending_pid = Some(pid);
        } else if kind == XSO_INPCB && offset + 64 <= data.len() {
            let foreign_port = u16::from_be_bytes([data[offset + 16], data[offset + 17]]);
            let version_flag = data[offset + 44];
            let mut foreign_addr = [0u8; 16];
            foreign_addr.copy_from_slice(&data[offset + 48..offset + 64]);
            pending_inpcb = Some((version_flag, foreign_addr, foreign_port));
        }
        if let (Some(pid), Some((version_flag, foreign_addr, foreign_port))) =
            (pending_pid, pending_inpcb)
        {
            out.push(ParsedTcpPcb {
                pid,
                version_flag,
                foreign_addr,
                foreign_port,
            });
            pending_pid = None;
            pending_inpcb = None;
        }
        let step = (length + 7) & !7;
        offset = match offset.checked_add(step) {
            Some(next) => next,
            None => break,
        };
    }
    out
}

fn split_nettop_endpoint(endpoint: &str) -> Option<(String, u16)> {
    let sep = if endpoint.matches(':').count() == 1 { ':' } else { '.' };
    let (addr_part, port_part) = endpoint.rsplit_once(sep)?;
    let port = port_part.parse::<u16>().ok()?;
    let addr = addr_part.split('%').next()?.trim();
    if addr.is_empty() {
        return None;
    }
    Some((addr.to_string(), port))
}

/// Parse `nettop -n -x -L 1 -m tcp -J interface,state` CSV into `Established` rows.
pub fn parse_nettop_tcp_csv(text: &str) -> Vec<ParsedNettopRow> {
    let mut rows = Vec::new();
    let mut current_pid: Option<i32> = None;
    for line in text.lines() {
        let mut fields = line.split(',');
        let Some(first) = fields.next() else {
            continue;
        };
        let rest = first.strip_prefix("tcp6 ").or_else(|| first.strip_prefix("tcp4 "));
        let Some(pair) = rest else {
            current_pid = first
                .rsplit_once('.')
                .and_then(|(_, maybe_pid)| maybe_pid.parse::<i32>().ok());
            continue;
        };
        let Some(pid) = current_pid else {
            continue;
        };
        let _iface = fields.next();
        let Some(state) = fields.next() else {
            continue;
        };
        if state.trim() != "Established" {
            continue;
        }
        let Some((_local, foreign)) = pair.split_once("<->") else {
            continue;
        };
        if let Some((foreign_addr, foreign_port)) = split_nettop_endpoint(foreign.trim()) {
            rows.push(ParsedNettopRow {
                pid,
                foreign_addr,
                foreign_port,
            });
        }
    }
    rows
}

/// Parse `Local device -> UUID: <uuid>` from `/usr/libexec/remotectl dumpstate`.
pub fn parse_remotectl_local_uuid(text: &str) -> Option<Uuid> {
    let mut in_local_device = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed == "Local device" {
            in_local_device = true;
            continue;
        }
        if in_local_device {
            if let Some(rest) = trimmed.strip_prefix("UUID:") {
                if let Ok(uuid) = Uuid::parse_str(rest.trim()) {
                    return Some(uuid);
                }
            }
            if !line.starts_with([' ', '\t']) && !trimmed.is_empty() {
                in_local_device = false;
            }
        }
    }
    None
}

/// Extract `result.connectionProperties.tunnelIPAddress` from `devicectl device info details --json-output`.
pub fn parse_devicectl_tunnel_ip(raw: &str) -> Option<IpAddr> {
    let root: serde_json::Value = serde_json::from_str(raw).ok()?;
    let ip_str = root
        .get("result")
        .and_then(|r| r.get("connectionProperties"))
        .and_then(|c| c.get("tunnelIPAddress"))
        .and_then(serde_json::Value::as_str)?
        .trim();
    ip_str.parse::<IpAddr>().ok()
}

/// Classify a socket I/O error so macOS Local Network Privacy (`EPERM`) is never misreported
/// as missing pairing.
pub fn classify_native_connect_io_err(err: &std::io::Error, addr: SocketAddr) -> String {
    if err.kind() == std::io::ErrorKind::PermissionDenied || err.raw_os_error() == Some(1) {
        return format!(
            "{MACOS_LOCAL_NETWORK_PERMISSION_ERR}: macOS Local Network permission denied connecting to {addr}"
        );
    }
    format!("ios_macos_native_connect_failed ({addr}): {err}")
}

/// Guard holding Apple's `remotepairingd` tunnel assertion alive until dropped/closed.
pub struct MacosNativeTunnelHandle {
    pub tunnel_ip: IpAddr,
    #[cfg(target_os = "macos")]
    session: Option<macos::RemotePairingNativeSession>,
}

impl std::fmt::Debug for MacosNativeTunnelHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MacosNativeTunnelHandle")
            .field("tunnel_ip", &self.tunnel_ip)
            .finish()
    }
}

impl MacosNativeTunnelHandle {
    pub async fn close(mut self) {
        #[cfg(target_os = "macos")]
        if let Some(session) = self.session.take() {
            let _ = tokio::task::spawn_blocking(move || session.close()).await;
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = &mut self;
        }
    }
}

impl Drop for MacosNativeTunnelHandle {
    fn drop(&mut self) {
        #[cfg(target_os = "macos")]
        if let Some(session) = self.session.take() {
            session.close();
        }
    }
}

/// Connected macOS native `remoted` tunnel + verified `RsdHandshake`.
pub struct MacosNativeRsdConnection {
    pub handle: MacosNativeTunnelHandle,
    pub local_ip: IpAddr,
    pub handshake: RsdHandshake,
}

#[cfg(target_os = "macos")]
pub async fn browse_macos_native_devices(
    timeout: Duration,
) -> Result<Vec<MacosNativeDeviceEntry>, String> {
    tokio::task::spawn_blocking(move || macos::browse_devices_sync(timeout))
        .await
        .map_err(|e| format!("ios_macos_native_browse_join_failed: {e}"))?
}

#[cfg(not(target_os = "macos"))]
pub async fn browse_macos_native_devices(
    _timeout: Duration,
) -> Result<Vec<MacosNativeDeviceEntry>, String> {
    Err("ios_macos_native_unsupported".to_string())
}

#[cfg(target_os = "macos")]
pub async fn open_macos_native_tunnel(udid: &str) -> Result<MacosNativeTunnelHandle, String> {
    let udid_owned = udid.to_string();
    match tokio::task::spawn_blocking(move || macos::open_session_sync(&udid_owned)).await {
        Ok(Ok((tunnel_ip, session))) => Ok(MacosNativeTunnelHandle {
            tunnel_ip,
            session: Some(session),
        }),
        Ok(Err(err)) if err.starts_with(MACOS_NATIVE_AQUA_UNAVAILABLE_ERR) => {
            let tunnel_ip = macos::wake_tunnel_via_devicectl(udid).await?;
            Ok(MacosNativeTunnelHandle {
                tunnel_ip,
                session: None,
            })
        }
        Ok(Err(err)) => Err(err),
        Err(join_err) => Err(format!("ios_macos_native_open_join_failed: {join_err}")),
    }
}

#[cfg(not(target_os = "macos"))]
pub async fn open_macos_native_tunnel(_udid: &str) -> Result<MacosNativeTunnelHandle, String> {
    Err("ios_macos_native_unsupported".to_string())
}

#[cfg(target_os = "macos")]
pub async fn connect_macos_native_rsd(udid: &str) -> Result<MacosNativeRsdConnection, String> {
    let handle = open_macos_native_tunnel(udid).await?;
    let tunnel_ip = handle.tunnel_ip;
    let remoted_uuid = match tokio::task::spawn_blocking(macos::remoted_handshake_uuid).await {
        Ok(Ok(uuid)) => uuid,
        Ok(Err(err)) => {
            handle.close().await;
            return Err(err);
        }
        Err(err) => {
            handle.close().await;
            return Err(format!("ios_macos_native_uuid_join_failed: {err}"));
        }
    };

    let mut last_err: Option<String> = None;
    for attempt in 0..RSD_CONNECT_ATTEMPTS {
        if attempt > 0 {
            tokio::time::sleep(RSD_CONNECT_RETRY_DELAY).await;
        }
        let ports = tokio::task::spawn_blocking(move || macos::find_remoted_rsd_ports(tunnel_ip))
            .await
            .unwrap_or_default();
        for port in ports {
            let addr = SocketAddr::new(tunnel_ip, port);
            let stream = match tokio::time::timeout(
                RSD_SOCKET_TIMEOUT,
                tokio::net::TcpStream::connect(addr),
            )
            .await
            {
                Ok(Ok(s)) => s,
                Ok(Err(io_err)) => {
                    let msg = classify_native_connect_io_err(&io_err, addr);
                    if msg.starts_with(MACOS_LOCAL_NETWORK_PERMISSION_ERR) {
                        handle.close().await;
                        return Err(msg);
                    }
                    last_err = Some(msg);
                    continue;
                }
                Err(_) => {
                    last_err = Some(format!("ios_macos_native_connect_timeout ({addr})"));
                    continue;
                }
            };
            let local_ip = match stream.local_addr() {
                Ok(sa) => sa.ip(),
                Err(io_err) => {
                    last_err = Some(format!("ios_macos_native_local_addr_failed: {io_err}"));
                    continue;
                }
            };
            match tokio::time::timeout(
                RSD_SOCKET_TIMEOUT,
                RsdHandshake::new_with_uuid(stream, remoted_uuid),
            )
            .await
            {
                Ok(Ok(handshake)) => {
                    return Ok(MacosNativeRsdConnection {
                        handle,
                        local_ip,
                        handshake,
                    });
                }
                Ok(Err(e)) => {
                    last_err = Some(format!("ios_macos_native_rsd_handshake_failed: {e}"));
                }
                Err(_) => {
                    last_err = Some("ios_macos_native_rsd_handshake_timeout".to_string());
                }
            }
        }
    }

    handle.close().await;
    Err(last_err.unwrap_or_else(|| {
        format!("ios_macos_native_rsd_port_not_found: no remoted RSD socket found for {tunnel_ip}")
    }))
}

#[cfg(not(target_os = "macos"))]
pub async fn connect_macos_native_rsd(_udid: &str) -> Result<MacosNativeRsdConnection, String> {
    Err("ios_macos_native_unsupported".to_string())
}

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use std::ffi::{c_char, c_int, c_void, CStr, CString};
    use std::process::{Command, Stdio};
    use std::sync::{Arc, Condvar, Mutex, OnceLock};
    use std::time::Instant;

    const REMOTEPAIRING_MACH_SERVICE: &str = "com.apple.CoreDevice.remotepairingd";
    const REMOTEPAIRING_ALREADY_PAIRED: i64 = 1002;
    const BLOCK_IS_GLOBAL: c_int = 1 << 28;
    const CANCEL_WAIT_TIMEOUT: Duration = Duration::from_secs(2);
    const REPLY_TIMEOUT: Duration = Duration::from_secs(10);

    #[repr(C)]
    struct BlockDescriptor {
        reserved: usize,
        size: usize,
    }

    #[repr(C)]
    struct RustBlock<S> {
        isa: *const c_void,
        flags: c_int,
        reserved: c_int,
        invoke: extern "C" fn(*mut RustBlock<S>, *mut c_void),
        descriptor: *const BlockDescriptor,
        state: Arc<S>,
    }

    extern "C" {
        static _NSConcreteGlobalBlock: c_void;
        static _xpc_error_connection_invalid: c_void;

        fn dispatch_queue_create(label: *const c_char, attr: *const c_void) -> *mut c_void;
        fn dispatch_sync_f(
            queue: *mut c_void,
            context: *mut c_void,
            work: extern "C" fn(*mut c_void),
        );
        #[cfg(test)]
        fn dispatch_async_f(
            queue: *mut c_void,
            context: *mut c_void,
            work: extern "C" fn(*mut c_void),
        );
        fn dispatch_release(obj: *mut c_void);

        fn xpc_connection_create_mach_service(
            name: *const c_char,
            targetq: *mut c_void,
            flags: u64,
        ) -> *mut c_void;
        fn xpc_connection_create_from_endpoint(endpoint: *mut c_void) -> *mut c_void;
        fn xpc_connection_set_target_queue(conn: *mut c_void, targetq: *mut c_void);
        fn xpc_connection_set_event_handler(conn: *mut c_void, handler: *const c_void);
        fn xpc_connection_activate(conn: *mut c_void);
        fn xpc_connection_cancel(conn: *mut c_void);
        fn xpc_connection_send_message_with_reply(
            conn: *mut c_void,
            msg: *mut c_void,
            replyq: *mut c_void,
            handler: *const c_void,
        );

        fn xpc_dictionary_create(
            keys: *const *const c_char,
            values: *const *const c_void,
            count: usize,
        ) -> *mut c_void;
        fn xpc_dictionary_set_string(dict: *mut c_void, key: *const c_char, val: *const c_char);
        fn xpc_dictionary_set_bool(dict: *mut c_void, key: *const c_char, val: bool);
        fn xpc_dictionary_set_int64(dict: *mut c_void, key: *const c_char, val: i64);
        fn xpc_dictionary_set_value(dict: *mut c_void, key: *const c_char, val: *mut c_void);
        fn xpc_dictionary_get_value(dict: *mut c_void, key: *const c_char) -> *mut c_void;
        fn xpc_dictionary_get_string(dict: *mut c_void, key: *const c_char) -> *const c_char;
        fn xpc_dictionary_get_int64(dict: *mut c_void, key: *const c_char) -> i64;

        fn xpc_retain(obj: *mut c_void) -> *mut c_void;
        fn xpc_release(obj: *mut c_void);
        fn proc_pidpath(pid: c_int, buf: *mut c_void, buffersize: u32) -> c_int;
    }

    extern "C" fn noop_dispatch_barrier(_: *mut c_void) {}

    /// Wait until all previously submitted blocks and libxpc post-invoke cleanup on the
    /// private serial `queue` have exited. Callers must never execute on `queue`.
    #[inline]
    fn drain_serial_queue(queue: *mut c_void) {
        unsafe {
            dispatch_sync_f(queue, std::ptr::null_mut(), noop_dispatch_barrier);
        }
    }

    #[cfg(test)]
    pub(super) fn verify_drain_serial_queue_waits_for_post_signal() {
        use std::sync::atomic::{AtomicBool, Ordering};
        struct SharedWorkCtx {
            sig: Arc<Signal>,
            post_signal_done: Arc<AtomicBool>,
        }
        extern "C" fn shared_work(raw: *mut c_void) {
            let ctx = unsafe { Box::from_raw(raw as *mut SharedWorkCtx) };
            ctx.sig.set();
            std::thread::sleep(Duration::from_millis(30));
            ctx.post_signal_done.store(true, Ordering::Release);
        }
        let queue = unsafe {
            dispatch_queue_create(c"imcodes.native-rp-drain-test".as_ptr(), std::ptr::null())
        };
        assert!(!queue.is_null());
        let sig = Signal::new();
        let done_flag = Arc::new(AtomicBool::new(false));
        let raw_ctx = Box::into_raw(Box::new(SharedWorkCtx {
            sig: sig.clone(),
            post_signal_done: done_flag.clone(),
        }));
        unsafe {
            dispatch_async_f(queue, raw_ctx as *mut c_void, shared_work);
        }
        assert!(sig.wait_timeout(Duration::from_secs(2)));
        drain_serial_queue(queue);
        assert!(
            done_flag.load(Ordering::Acquire),
            "drain_serial_queue returned before post-signal work completed"
        );
        unsafe {
            dispatch_release(queue);
        }
    }

    #[inline]
    fn xpc_error_invalid_ptr() -> *mut c_void {
        unsafe { (&_xpc_error_connection_invalid as *const c_void) as *mut c_void }
    }

    /// Tiny thread-safe boolean signal (Condvar + Mutex).
    struct Signal {
        done: Mutex<bool>,
        cv: Condvar,
    }

    impl Signal {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                done: Mutex::new(false),
                cv: Condvar::new(),
            })
        }

        fn set(&self) {
            if let Ok(mut guard) = self.done.lock() {
                *guard = true;
                self.cv.notify_all();
            }
        }

        fn is_set(&self) -> bool {
            self.done.lock().map(|g| *g).unwrap_or(false)
        }

        fn wait_timeout(&self, timeout: Duration) -> bool {
            let deadline = Instant::now() + timeout;
            let Ok(mut guard) = self.done.lock() else {
                return false;
            };
            while !*guard {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return false;
                }
                match self.cv.wait_timeout(guard, remaining) {
                    Ok((g, _)) => guard = g,
                    Err(_) => return false,
                }
            }
            true
        }
    }

    struct RawXpcObj(*mut c_void);
    unsafe impl Send for RawXpcObj {}

    struct ReplyState {
        done: Arc<Signal>,
        reply: Mutex<Option<RawXpcObj>>,
    }

    extern "C" fn reply_block_invoke(block: *mut RustBlock<ReplyState>, obj: *mut c_void) {
        let state = unsafe { &(*block).state };
        if !obj.is_null() {
            unsafe {
                xpc_retain(obj);
            }
            if let Ok(mut slot) = state.reply.lock() {
                *slot = Some(RawXpcObj(obj));
            }
        }
        state.done.set();
    }

    struct BrowseEventState {
        want_udid: Option<String>,
        invalid: Arc<Signal>,
        found: Arc<Signal>,
        endpoint: Mutex<Option<RawXpcObj>>,
        devices: Mutex<Vec<MacosNativeDeviceEntry>>,
    }

    extern "C" fn browse_event_invoke(block: *mut RustBlock<BrowseEventState>, obj: *mut c_void) {
        let state = unsafe { &(*block).state };
        if obj.is_null() {
            return;
        }
        if obj == xpc_error_invalid_ptr() {
            state.invalid.set();
            state.found.set();
            return;
        }
        let Some((udid, name, ep)) = (unsafe { extract_device_found(obj) }) else {
            return;
        };
        if let Ok(mut list) = state.devices.lock() {
            if !list.iter().any(|d| d.udid == udid) {
                list.push(MacosNativeDeviceEntry {
                    udid: udid.clone(),
                    name,
                });
            }
        }
        if let Some(want) = state.want_udid.as_deref() {
            if udid != want {
                return;
            }
        }
        if !ep.is_null() && !state.found.is_set() {
            if let Ok(mut slot) = state.endpoint.lock() {
                if slot.is_none() {
                    unsafe {
                        xpc_retain(ep);
                    }
                    *slot = Some(RawXpcObj(ep));
                    state.found.set();
                }
            }
        }
    }

    struct SimpleInvalidState {
        invalid: Arc<Signal>,
    }

    extern "C" fn simple_invalid_invoke(block: *mut RustBlock<SimpleInvalidState>, obj: *mut c_void) {
        let state = unsafe { &(*block).state };
        if obj == xpc_error_invalid_ptr() {
            state.invalid.set();
        }
    }

    fn alloc_block<S>(
        invoke: extern "C" fn(*mut RustBlock<S>, *mut c_void),
        state: Arc<S>,
        descriptor: &'static BlockDescriptor,
    ) -> *mut RustBlock<S> {
        let block = Box::new(RustBlock {
            isa: unsafe { &_NSConcreteGlobalBlock },
            flags: BLOCK_IS_GLOBAL,
            reserved: 0,
            invoke,
            descriptor,
            state,
        });
        Box::into_raw(block)
    }

    static REPLY_DESC: BlockDescriptor = BlockDescriptor {
        reserved: 0,
        size: std::mem::size_of::<RustBlock<ReplyState>>(),
    };
    static BROWSE_DESC: BlockDescriptor = BlockDescriptor {
        reserved: 0,
        size: std::mem::size_of::<RustBlock<BrowseEventState>>(),
    };
    static SIMPLE_DESC: BlockDescriptor = BlockDescriptor {
        reserved: 0,
        size: std::mem::size_of::<RustBlock<SimpleInvalidState>>(),
    };

    unsafe fn xpc_get_string_opt(dict: *mut c_void, key: &[u8]) -> Option<String> {
        if dict.is_null() {
            return None;
        }
        let ptr = xpc_dictionary_get_string(dict, key.as_ptr() as *const c_char);
        if ptr.is_null() {
            return None;
        }
        Some(CStr::from_ptr(ptr).to_string_lossy().into_owned())
    }

    unsafe fn extract_device_found(obj: *mut c_void) -> Option<(String, Option<String>, *mut c_void)> {
        let value = xpc_dictionary_get_value(obj, c"value".as_ptr());
        if value.is_null() {
            return None;
        }
        let device_found = xpc_dictionary_get_value(value, c"deviceFound".as_ptr());
        if device_found.is_null() {
            return None;
        }
        let zero = xpc_dictionary_get_value(device_found, c"_0".as_ptr());
        if zero.is_null() {
            return None;
        }
        let info = xpc_dictionary_get_value(zero, c"deviceInfo".as_ptr());
        if info.is_null() {
            return None;
        }
        let udid = xpc_get_string_opt(info, b"udid\0")?;
        let name = xpc_get_string_opt(info, b"name\0").filter(|s| !s.trim().is_empty());
        let ep = xpc_dictionary_get_value(info, c"endpoint".as_ptr());
        Some((udid, name, ep))
    }

    struct PendingReply {
        done: Arc<Signal>,
        block_ptr: *mut RustBlock<ReplyState>,
    }

    unsafe impl Send for PendingReply {}

    fn send_request(
        conn: *mut c_void,
        queue: *mut c_void,
        mangled_type: &str,
        setup_body: impl FnOnce(*mut c_void),
        pending_out: &mut Vec<PendingReply>,
    ) -> Result<RawXpcObj, String> {
        let type_c = CString::new(mangled_type).map_err(|_| "invalid_xpc_type".to_string())?;
        let msg = unsafe { xpc_dictionary_create(std::ptr::null(), std::ptr::null(), 0) };
        let body = unsafe { xpc_dictionary_create(std::ptr::null(), std::ptr::null(), 0) };
        setup_body(body);
        unsafe {
            xpc_dictionary_set_string(msg, c"mangledTypeName".as_ptr(), type_c.as_ptr());
            xpc_dictionary_set_value(msg, c"value".as_ptr(), body);
            xpc_release(body);
        }

        let done = Signal::new();
        let state = Arc::new(ReplyState {
            done: done.clone(),
            reply: Mutex::new(None),
        });
        let block_ptr = alloc_block(reply_block_invoke, state.clone(), &REPLY_DESC);
        unsafe {
            xpc_connection_send_message_with_reply(conn, msg, queue, block_ptr as *const c_void);
            xpc_release(msg);
        }
        if !done.wait_timeout(REPLY_TIMEOUT) {
            pending_out.push(PendingReply { done, block_ptr });
            return Err(format!("ios_macos_native_xpc_timeout: {mangled_type}"));
        }
        // Drain the private serial queue before reclaiming `block_ptr` so libxpc has exited
        // both `reply_block_invoke` and any post-invoke block handling.
        drain_serial_queue(queue);
        let reply = state.reply.lock().ok().and_then(|mut s| s.take());
        unsafe {
            drop(Box::from_raw(block_ptr));
        }
        reply.ok_or_else(|| format!("ios_macos_native_xpc_empty_reply: {mangled_type}"))
    }

    fn send_browse_request(
        conn: *mut c_void,
        queue: *mut c_void,
    ) -> (Arc<Signal>, *mut RustBlock<ReplyState>) {
        let msg = unsafe { xpc_dictionary_create(std::ptr::null(), std::ptr::null(), 0) };
        let body = unsafe { xpc_dictionary_create(std::ptr::null(), std::ptr::null(), 0) };
        unsafe {
            xpc_dictionary_set_bool(body, c"currentDevicesOnly".as_ptr(), false);
            xpc_dictionary_set_string(
                msg,
                c"mangledTypeName".as_ptr(),
                c"RemotePairing.BrowseRequest".as_ptr(),
            );
            xpc_dictionary_set_value(msg, c"value".as_ptr(), body);
            xpc_release(body);
        }
        let done = Signal::new();
        let state = Arc::new(ReplyState {
            done: done.clone(),
            reply: Mutex::new(None),
        });
        let block_ptr = alloc_block(reply_block_invoke, state, &REPLY_DESC);
        unsafe {
            xpc_connection_send_message_with_reply(conn, msg, queue, block_ptr as *const c_void);
            xpc_release(msg);
        }
        (done, block_ptr)
    }

    fn cancel_conn_and_wait(
        conn: *mut c_void,
        queue: *mut c_void,
        invalid: &Signal,
        pending: Vec<PendingReply>,
    ) -> bool {
        unsafe {
            xpc_connection_cancel(conn);
        }
        let deadline = Instant::now() + CANCEL_WAIT_TIMEOUT;
        let inv_ok = invalid.wait_timeout(deadline.saturating_duration_since(Instant::now()));
        let mut completed_pending: Vec<(bool, PendingReply)> = Vec::with_capacity(pending.len());
        let mut any_pending_done = false;
        for p in pending {
            let done_ok = p.done.wait_timeout(deadline.saturating_duration_since(Instant::now()));
            if done_ok {
                any_pending_done = true;
            }
            completed_pending.push((done_ok, p));
        }
        unsafe {
            xpc_release(conn);
        }
        if inv_ok || any_pending_done {
            // Drain the private serial queue once before reclaiming any completed reply block
            // or returning `true` for the caller to reclaim the connection event handler block.
            drain_serial_queue(queue);
        }
        for (done_ok, p) in completed_pending {
            if done_ok {
                unsafe {
                    drop(Box::from_raw(p.block_ptr));
                }
            }
            // If libdispatch still hasn't delivered the reply after the cancel wait timeout,
            // intentionally leak the tiny block rather than risking a use-after-free.
        }
        inv_ok
    }

    pub struct RemotePairingNativeSession {
        queue: *mut c_void,
        browse_conn: *mut c_void,
        browse_invalid: Arc<Signal>,
        browse_block: *mut RustBlock<BrowseEventState>,
        browse_reply: Option<PendingReply>,
        device_conn: *mut c_void,
        device_invalid: Arc<Signal>,
        device_block: *mut RustBlock<SimpleInvalidState>,
        assertion_id: Option<*mut c_void>,
        pending_replies: Vec<PendingReply>,
    }

    unsafe impl Send for RemotePairingNativeSession {}

    impl RemotePairingNativeSession {
        pub fn close(mut self) {
            if let Some(aid) = self.assertion_id.take() {
                let _ = send_request(
                    self.device_conn,
                    self.queue,
                    "RemotePairing.ReleaseAssertionRequest",
                    |body| unsafe {
                        xpc_dictionary_set_value(body, c"assertionIdentifier".as_ptr(), aid);
                    },
                    &mut self.pending_replies,
                )
                .map(|r| unsafe { xpc_release(r.0) });
                unsafe {
                    xpc_release(aid);
                }
            }
            let dev_pending = std::mem::take(&mut self.pending_replies);
            if cancel_conn_and_wait(self.device_conn, self.queue, &self.device_invalid, dev_pending)
            {
                unsafe {
                    drop(Box::from_raw(self.device_block));
                }
            }
            let browse_pending = self.browse_reply.take().into_iter().collect();
            if cancel_conn_and_wait(
                self.browse_conn,
                self.queue,
                &self.browse_invalid,
                browse_pending,
            ) {
                unsafe {
                    drop(Box::from_raw(self.browse_block));
                }
            }
            unsafe {
                dispatch_release(self.queue);
            }
        }
    }

    pub fn browse_devices_sync(timeout: Duration) -> Result<Vec<MacosNativeDeviceEntry>, String> {
        let queue = unsafe { dispatch_queue_create(c"imcodes.native-rp-browse".as_ptr(), std::ptr::null()) };
        if queue.is_null() {
            return Err("ios_macos_native_dispatch_queue_failed".to_string());
        }
        let service_name = CString::new(REMOTEPAIRING_MACH_SERVICE).unwrap();
        let conn = unsafe { xpc_connection_create_mach_service(service_name.as_ptr(), queue, 0) };
        let invalid = Signal::new();
        let found = Signal::new();
        let state = Arc::new(BrowseEventState {
            want_udid: None,
            invalid: invalid.clone(),
            found,
            endpoint: Mutex::new(None),
            devices: Mutex::new(Vec::new()),
        });
        let block_ptr = alloc_block(browse_event_invoke, state.clone(), &BROWSE_DESC);
        unsafe {
            xpc_connection_set_event_handler(conn, block_ptr as *const c_void);
            xpc_connection_activate(conn);
        }
        let (reply_done, reply_block) = send_browse_request(conn, queue);
        let saw_invalid_early = invalid.wait_timeout(timeout);
        let devices = state.devices.lock().map(|g| g.clone()).unwrap_or_default();
        let ep_opt = state.endpoint.lock().ok().and_then(|mut s| s.take());
        if let Some(ep) = ep_opt {
            unsafe { xpc_release(ep.0) };
        }
        let inv_done = cancel_conn_and_wait(
            conn,
            queue,
            &invalid,
            vec![PendingReply {
                done: reply_done,
                block_ptr: reply_block,
            }],
        );
        if inv_done {
            unsafe { drop(Box::from_raw(block_ptr)) };
        }
        unsafe { dispatch_release(queue) };
        if saw_invalid_early && devices.is_empty() {
            return Err(format!("{MACOS_NATIVE_AQUA_UNAVAILABLE_ERR}: remotepairingd unavailable"));
        }
        Ok(devices)
    }

    pub fn open_session_sync(udid: &str) -> Result<(IpAddr, RemotePairingNativeSession), String> {
        let queue = unsafe { dispatch_queue_create(c"imcodes.native-rp".as_ptr(), std::ptr::null()) };
        if queue.is_null() {
            return Err("ios_macos_native_dispatch_queue_failed".to_string());
        }
        let service_name = CString::new(REMOTEPAIRING_MACH_SERVICE).unwrap();
        let browse_conn = unsafe { xpc_connection_create_mach_service(service_name.as_ptr(), queue, 0) };
        let browse_invalid = Signal::new();
        let found = Signal::new();
        let browse_state = Arc::new(BrowseEventState {
            want_udid: Some(udid.to_string()),
            invalid: browse_invalid.clone(),
            found: found.clone(),
            endpoint: Mutex::new(None),
            devices: Mutex::new(Vec::new()),
        });
        let browse_block = alloc_block(browse_event_invoke, browse_state.clone(), &BROWSE_DESC);
        unsafe {
            xpc_connection_set_event_handler(browse_conn, browse_block as *const c_void);
            xpc_connection_activate(browse_conn);
        }
        let (browse_reply_done, browse_reply_block) = send_browse_request(browse_conn, queue);
        let _ = found.wait_timeout(REPLY_TIMEOUT);
        let endpoint = browse_state.endpoint.lock().ok().and_then(|mut s| s.take());
        let saw_invalid = browse_invalid.is_set();
        let Some(endpoint) = endpoint else {
            let inv_done = cancel_conn_and_wait(
                browse_conn,
                queue,
                &browse_invalid,
                vec![PendingReply {
                    done: browse_reply_done,
                    block_ptr: browse_reply_block,
                }],
            );
            if inv_done {
                unsafe { drop(Box::from_raw(browse_block)) };
            }
            unsafe { dispatch_release(queue) };
            if saw_invalid {
                return Err(format!("{MACOS_NATIVE_AQUA_UNAVAILABLE_ERR}: remotepairingd unavailable"));
            }
            return Err(format!("ios_macos_native_device_not_found: {udid}"));
        };

        let device_conn = unsafe { xpc_connection_create_from_endpoint(endpoint.0) };
        unsafe {
            xpc_release(endpoint.0);
            // Serialize device event handler callbacks on the same private serial queue
            // so `drain_serial_queue(queue)` covers `device_block` reclamation too.
            xpc_connection_set_target_queue(device_conn, queue);
        }
        let device_invalid = Signal::new();
        let device_state = Arc::new(SimpleInvalidState {
            invalid: device_invalid.clone(),
        });
        let device_block = alloc_block(simple_invalid_invoke, device_state, &SIMPLE_DESC);
        unsafe {
            xpc_connection_set_event_handler(device_conn, device_block as *const c_void);
            xpc_connection_activate(device_conn);
        }

        let mut session = RemotePairingNativeSession {
            queue,
            browse_conn,
            browse_invalid,
            browse_block,
            browse_reply: Some(PendingReply {
                done: browse_reply_done,
                block_ptr: browse_reply_block,
            }),
            device_conn,
            device_invalid,
            device_block,
            assertion_id: None,
            pending_replies: Vec::new(),
        };

        // Ensure device is paired; code 1002 is benign ("already paired").
        let initiate = send_request(
            session.device_conn,
            session.queue,
            "RemotePairing.InitiatePairingCommand",
            |body| unsafe {
                xpc_dictionary_set_bool(body, c"requireNonInteractive".as_ptr(), false);
            },
            &mut session.pending_replies,
        );
        match initiate {
            Ok(reply) => {
                let err_obj = unsafe { xpc_dictionary_get_value(reply.0, c"error".as_ptr()) };
                let code = if !err_obj.is_null() {
                    unsafe { xpc_dictionary_get_int64(err_obj, c"code".as_ptr()) }
                } else {
                    0
                };
                unsafe { xpc_release(reply.0) };
                if !err_obj.is_null() && code != REMOTEPAIRING_ALREADY_PAIRED {
                    session.close();
                    return Err(format!("ios_macos_native_pairing_failed: code {code}"));
                }
            }
            Err(e) => {
                session.close();
                return Err(e);
            }
        }

        let assertion = match send_request(
            session.device_conn,
            session.queue,
            "RemotePairing.CreateAssertionCommand",
            |body| unsafe {
                xpc_dictionary_set_int64(body, c"flags".as_ptr(), 0);
            },
            &mut session.pending_replies,
        ) {
            Ok(r) => r,
            Err(e) => {
                session.close();
                return Err(e);
            }
        };

        let response = unsafe { xpc_dictionary_get_value(assertion.0, c"response".as_ptr()) };
        if response.is_null() {
            unsafe { xpc_release(assertion.0) };
            session.close();
            return Err("ios_macos_native_assertion_missing_response".to_string());
        }
        let aid = unsafe { xpc_dictionary_get_value(response, c"assertionIdentifier".as_ptr()) };
        if !aid.is_null() {
            unsafe { xpc_retain(aid) };
            session.assertion_id = Some(aid);
        }
        let info = unsafe { xpc_dictionary_get_value(response, c"info".as_ptr()) };
        let tunnel_ip_str = unsafe { xpc_get_string_opt(info, b"tunnelIPAddress\0") };
        unsafe { xpc_release(assertion.0) };
        let Some(ip) = tunnel_ip_str.and_then(|s| s.parse::<IpAddr>().ok()) else {
            session.close();
            return Err("ios_macos_native_missing_tunnel_ip".to_string());
        };
        Ok((ip, session))
    }

    pub async fn wake_tunnel_via_devicectl(udid: &str) -> Result<IpAddr, String> {
        let tmp = std::env::temp_dir()
            .join(format!("imcodes-devicectl-info-{}.json", Uuid::new_v4()));
        struct Guard(std::path::PathBuf);
        impl Drop for Guard {
            fn drop(&mut self) {
                let _ = std::fs::remove_file(&self.0);
            }
        }
        let _guard = Guard(tmp.clone());
        let tmp_str = tmp.to_string_lossy().into_owned();
        let status = tokio::time::timeout(
            CMD_TIMEOUT,
            tokio::process::Command::new("/usr/bin/xcrun")
                .args([
                    "devicectl",
                    "device",
                    "info",
                    "details",
                    "--device",
                    udid,
                    "--json-output",
                    &tmp_str,
                ])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .status(),
        )
        .await
        .map_err(|_| "ios_macos_native_devicectl_timeout".to_string())?
        .map_err(|e| format!("ios_macos_native_devicectl_unavailable: {e}"))?;
        if !status.success() {
            return Err("ios_macos_native_devicectl_failed".to_string());
        }
        let raw = tokio::fs::read_to_string(&tmp)
            .await
            .map_err(|e| format!("ios_macos_native_devicectl_read_failed: {e}"))?;
        parse_devicectl_tunnel_ip(&raw)
            .ok_or_else(|| "ios_macos_native_missing_tunnel_ip".to_string())
    }

    pub fn remoted_handshake_uuid() -> Result<Uuid, String> {
        static CACHED: OnceLock<Uuid> = OnceLock::new();
        if let Some(uuid) = CACHED.get() {
            return Ok(*uuid);
        }
        let out = Command::new("/usr/libexec/remotectl")
            .arg("dumpstate")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .map_err(|e| format!("ios_macos_native_remotectl_failed: {e}"))?;
        let text = String::from_utf8_lossy(&out.stdout);
        let uuid = parse_remotectl_local_uuid(&text)
            .ok_or_else(|| "ios_macos_native_remoted_uuid_not_found".to_string())?;
        let _ = CACHED.set(uuid);
        Ok(uuid)
    }

    fn proc_path(pid: i32) -> String {
        let mut buf = vec![0u8; 4096];
        let got = unsafe { proc_pidpath(pid, buf.as_mut_ptr() as *mut c_void, buf.len() as u32) };
        if got <= 0 {
            return String::new();
        }
        String::from_utf8_lossy(&buf[..got as usize]).into_owned()
    }

    fn read_orphaned_tcp_pcblist() -> Vec<u8> {
        let out = Command::new("/bin/sh")
            .args([
                "-c",
                "/bin/sh -c \"$0\" &",
                "i=0; while [ \"$(/bin/ps -o ppid= -p $$)\" -ne 1 ] && [ \"$i\" -lt 200 ]; do /bin/sleep 0.005; i=$((i+1)); done; exec /usr/sbin/sysctl -b net.inet.tcp.pcblist_n",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output();
        match out {
            Ok(o) if o.status.success() => o.stdout,
            _ => Vec::new(),
        }
    }

    fn read_nettop_tcp() -> String {
        let out = Command::new("/usr/bin/nettop")
            .args(["-n", "-x", "-L", "1", "-m", "tcp", "-J", "interface,state"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output();
        match out {
            Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).into_owned(),
            _ => String::new(),
        }
    }

    pub fn find_remoted_rsd_ports(tunnel_ip: IpAddr) -> Vec<u16> {
        let IpAddr::V6(target_v6) = tunnel_ip else {
            return Vec::new();
        };
        let target_bytes = target_v6.octets();
        let pcbs = parse_tcp_pcbs(&read_orphaned_tcp_pcblist());
        if !pcbs.is_empty() {
            let mut ports = Vec::new();
            for pcb in pcbs {
                if (pcb.version_flag & INP_IPV6) != 0
                    && pcb.foreign_addr == target_bytes
                    && proc_path(pcb.pid) == REMOTED_PATH
                    && !ports.contains(&pcb.foreign_port)
                {
                    ports.push(pcb.foreign_port);
                }
            }
            if !ports.is_empty() {
                return ports;
            }
        }
        let mut ports = Vec::new();
        for row in parse_nettop_tcp_csv(&read_nettop_tcp()) {
            let Ok(ip) = row.foreign_addr.parse::<Ipv6Addr>() else {
                continue;
            };
            if ip == target_v6 && proc_path(row.pid) == REMOTED_PATH && !ports.contains(&row.foreign_port) {
                ports.push(row.foreign_port);
            }
        }
        ports
    }
}

#[cfg(test)]
#[path = "ios_macos_native_tunnel_tests.rs"]
mod tests;
