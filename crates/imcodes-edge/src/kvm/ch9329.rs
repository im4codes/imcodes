use super::{KvmError, KVM_ERROR_HID_UNAVAILABLE, KVM_ERROR_INVALID_REQUEST, KVM_ERROR_TIMEOUT};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

pub const ENV_KVM_HID_SERIAL_DEV: &str = "IMCODES_KVM_HID_SERIAL_DEV";
pub const ENV_KVM_HID_SERIAL_BAUD: &str = "IMCODES_KVM_HID_SERIAL_BAUD";

pub const CH9329_FRAME_HEADER: [u8; 2] = [0x57, 0xAB];
pub const CH9329_DEFAULT_ADDR: u8 = 0x00;
pub const CH9329_DEFAULT_BAUD: u32 = 9_600;
pub const CH9329_MAX_PAYLOAD_BYTES: usize = 64;

pub const CH9329_CMD_GET_INFO: u8 = 0x01;
pub const CH9329_CMD_SEND_KB_GENERAL_DATA: u8 = 0x02;
pub const CH9329_CMD_SEND_MS_ABS_DATA: u8 = 0x04;
pub const CH9329_CMD_SEND_MS_REL_DATA: u8 = 0x05;

pub const CH9329_RESP_GET_INFO: u8 = 0x81;
pub const CH9329_RESP_SEND_KB_GENERAL_DATA: u8 = 0x82;
pub const CH9329_RESP_SEND_MS_ABS_DATA: u8 = 0x84;
pub const CH9329_RESP_SEND_MS_REL_DATA: u8 = 0x85;
pub const CH9329_ABS_COORD_MAX: u16 = 4_095;

const PROBE_TIMEOUT: Duration = Duration::from_millis(350);
const ACK_TIMEOUT: Duration = Duration::from_millis(120);
const RX_BUFFER_MAX: usize = 512;
const DEFAULT_DEV_ROOT: &str = "/dev";

pub fn validate_ch9329_baud(baud: u32) -> Result<u32, KvmError> {
    match baud {
        9_600 | 57_600 | 115_200 => Ok(baud),
        other => Err(KvmError::new(
            KVM_ERROR_INVALID_REQUEST,
            format!("Unsupported CH9329 baud rate {other} (expected 9600, 57600, or 115200)"),
        )),
    }
}

pub fn compute_checksum(frame_without_sum: &[u8]) -> u8 {
    frame_without_sum
        .iter()
        .fold(0u8, |acc, b| acc.wrapping_add(*b))
}

pub fn encode_frame(addr: u8, cmd: u8, payload: &[u8]) -> Result<Vec<u8>, KvmError> {
    if payload.len() > CH9329_MAX_PAYLOAD_BYTES {
        return Err(KvmError::new(
            KVM_ERROR_INVALID_REQUEST,
            format!(
                "CH9329 payload too large ({} > {CH9329_MAX_PAYLOAD_BYTES})",
                payload.len()
            ),
        ));
    }
    let mut frame = Vec::with_capacity(6 + payload.len());
    frame.extend_from_slice(&CH9329_FRAME_HEADER);
    frame.push(addr);
    frame.push(cmd);
    frame.push(payload.len() as u8);
    frame.extend_from_slice(payload);
    let sum = compute_checksum(&frame);
    frame.push(sum);
    Ok(frame)
}

pub fn encode_get_info_frame() -> Vec<u8> {
    encode_frame(CH9329_DEFAULT_ADDR, CH9329_CMD_GET_INFO, &[])
        .expect("empty CH9329 GET_INFO payload always fits")
}

/// Encodes an 8-byte boot keyboard report (`[mod, reserved, k0..k5]`).
pub fn encode_keyboard_frame(report: [u8; 8]) -> Vec<u8> {
    encode_frame(CH9329_DEFAULT_ADDR, CH9329_CMD_SEND_KB_GENERAL_DATA, &report)
        .expect("8-byte CH9329 keyboard report always fits")
}

pub fn encode_keyboard_release_all_frame() -> Vec<u8> {
    encode_keyboard_frame([0u8; 8])
}

/// Scales AIKVM signed `[-32768, 32767]` or One-KVM `[0, 32767]` coordinates to CH9329 `[0, 4095]`.
pub fn scale_abs_to_ch9329(coord_0_to_32767: i16) -> u16 {
    let clamped = coord_0_to_32767.clamp(0, 32_767) as u32;
    ((clamped * u32::from(CH9329_ABS_COORD_MAX) + 16_383) / 32_767).min(u32::from(CH9329_ABS_COORD_MAX))
        as u16
}

/// Encodes a 7-byte CH9329 absolute mouse packet:
/// `[0x02, buttons, x_lo, x_hi, y_lo, y_hi, wheel]`.
pub fn encode_abs_mouse_frame(buttons: u8, abs_x_0_4095: u16, abs_y_0_4095: u16, wheel: i8) -> Vec<u8> {
    let x = abs_x_0_4095.min(CH9329_ABS_COORD_MAX).to_le_bytes();
    let y = abs_y_0_4095.min(CH9329_ABS_COORD_MAX).to_le_bytes();
    let payload = [0x02u8, buttons & 0x07, x[0], x[1], y[0], y[1], wheel as u8];
    encode_frame(CH9329_DEFAULT_ADDR, CH9329_CMD_SEND_MS_ABS_DATA, &payload)
        .expect("7-byte CH9329 abs mouse report always fits")
}

/// Encodes a 5-byte CH9329 relative mouse packet:
/// `[0x01, buttons, dx, dy, wheel]`.
pub fn encode_rel_mouse_frame(buttons: u8, dx: i8, dy: i8, wheel: i8) -> Vec<u8> {
    let payload = [0x01u8, buttons & 0x07, dx as u8, dy as u8, wheel as u8];
    encode_frame(CH9329_DEFAULT_ADDR, CH9329_CMD_SEND_MS_REL_DATA, &payload)
        .expect("5-byte CH9329 rel mouse report always fits")
}

pub fn encode_mouse_release_all_frame() -> Vec<u8> {
    encode_rel_mouse_frame(0, 0, 0, 0)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ch9329Frame {
    pub addr: u8,
    pub cmd: u8,
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ch9329ChipInfo {
    pub version: u8,
    pub usb_connected: bool,
    pub leds: u8,
}

/// Decodes one CH9329 frame from `buf`, skipping any leading garbage bytes before `0x57 0xAB`.
/// Returns `Ok(Some((frame, consumed)))`, `Ok(None)` when incomplete, or `Err` on oversized/bad checksum.
pub fn decode_response(buf: &[u8]) -> Result<Option<(Ch9329Frame, usize)>, KvmError> {
    let Some(start) = buf.windows(2).position(|w| w == CH9329_FRAME_HEADER) else {
        return Ok(None);
    };
    let slice = &buf[start..];
    if slice.len() < 6 {
        return Ok(None);
    }
    let addr = slice[2];
    let cmd = slice[3];
    let len = slice[4] as usize;
    if len > CH9329_MAX_PAYLOAD_BYTES {
        return Err(KvmError::new(
            KVM_ERROR_HID_UNAVAILABLE,
            format!("CH9329 response payload too large ({len} > {CH9329_MAX_PAYLOAD_BYTES})"),
        ));
    }
    let total = 5 + len + 1;
    if slice.len() < total {
        return Ok(None);
    }
    let expected_sum = compute_checksum(&slice[..total - 1]);
    let actual_sum = slice[total - 1];
    if expected_sum != actual_sum {
        return Err(KvmError::new(
            KVM_ERROR_HID_UNAVAILABLE,
            format!("CH9329 checksum mismatch (expected 0x{expected_sum:02x}, got 0x{actual_sum:02x})"),
        ));
    }
    Ok(Some((
        Ch9329Frame {
            addr,
            cmd,
            payload: slice[5..5 + len].to_vec(),
        },
        start + total,
    )))
}

pub fn parse_chip_info_response(frame: &Ch9329Frame) -> Option<Ch9329ChipInfo> {
    if frame.cmd != CH9329_RESP_GET_INFO || frame.payload.len() < 3 {
        return None;
    }
    Some(Ch9329ChipInfo {
        version: frame.payload[0],
        usb_connected: frame.payload[1] != 0,
        leds: frame.payload[2],
    })
}

pub trait Ch9329Transport: Send + Sync {
    fn device_label(&self) -> String;
    fn write_frame(&mut self, frame: &[u8]) -> Result<(), KvmError>;
    fn read_bytes(&mut self, buf: &mut [u8], timeout: Duration) -> Result<usize, KvmError>;
    fn disconnect(&mut self);
}

pub struct LinuxCh9329SerialTransport {
    path: PathBuf,
    baud: u32,
    #[cfg(target_os = "linux")]
    file: Option<std::fs::File>,
}

impl LinuxCh9329SerialTransport {
    pub fn new(path: PathBuf, baud: u32) -> Result<Self, KvmError> {
        let valid_baud = validate_ch9329_baud(baud)?;
        Ok(Self {
            path,
            baud: valid_baud,
            #[cfg(target_os = "linux")]
            file: None,
        })
    }

    #[cfg(target_os = "linux")]
    fn ensure_open(&mut self) -> Result<&mut std::fs::File, KvmError> {
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::OpenOptionsExt;

        if self.file.is_none() {
            let file = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .custom_flags(libc::O_NOCTTY | libc::O_NONBLOCK)
                .open(&self.path)
                .map_err(|e| {
                    KvmError::new(
                        KVM_ERROR_HID_UNAVAILABLE,
                        format!("Failed to open CH9329 serial {}: {e}", self.path.display()),
                    )
                })?;
            configure_ch9329_termios(file.as_raw_fd(), self.baud)?;
            self.file = Some(file);
        }
        Ok(self.file.as_mut().expect("serial fd initialized"))
    }
}

#[cfg(target_os = "linux")]
fn configure_ch9329_termios(fd: std::os::fd::RawFd, baud: u32) -> Result<(), KvmError> {
    let speed = match baud {
        9_600 => libc::B9600,
        57_600 => libc::B57600,
        115_200 => libc::B115200,
        _ => return Err(KvmError::new(KVM_ERROR_INVALID_REQUEST, "Unsupported CH9329 baud rate")),
    };
    unsafe {
        let mut tio: libc::termios = std::mem::zeroed();
        if libc::tcgetattr(fd, &mut tio) != 0 {
            return Err(KvmError::new(
                KVM_ERROR_HID_UNAVAILABLE,
                format!("tcgetattr failed: {}", std::io::Error::last_os_error()),
            ));
        }
        libc::cfmakeraw(&mut tio);
        tio.c_cflag &= !(libc::CSIZE | libc::PARENB | libc::CSTOPB);
        tio.c_cflag |= libc::CS8 | libc::CLOCAL | libc::CREAD;
        tio.c_cc[libc::VMIN] = 0;
        tio.c_cc[libc::VTIME] = 0;
        if libc::cfsetispeed(&mut tio, speed) != 0 || libc::cfsetospeed(&mut tio, speed) != 0 {
            return Err(KvmError::new(
                KVM_ERROR_HID_UNAVAILABLE,
                format!("cfset*speed failed: {}", std::io::Error::last_os_error()),
            ));
        }
        if libc::tcsetattr(fd, libc::TCSANOW, &tio) != 0 {
            return Err(KvmError::new(
                KVM_ERROR_HID_UNAVAILABLE,
                format!("tcsetattr failed: {}", std::io::Error::last_os_error()),
            ));
        }
        let _ = libc::tcflush(fd, libc::TCIOFLUSH);
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn poll_fd_ready(fd: std::os::fd::RawFd, events: i16, timeout: Duration) -> Result<bool, KvmError> {
    let timeout_ms = timeout.as_millis().min(i32::MAX as u128) as i32;
    let mut pfd = libc::pollfd {
        fd,
        events,
        revents: 0,
    };
    loop {
        let rc = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
        if rc > 0 {
            if (pfd.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL)) != 0 {
                return Err(KvmError::new(
                    KVM_ERROR_HID_UNAVAILABLE,
                    "CH9329 serial port disconnected",
                ));
            }
            return Ok((pfd.revents & events) != 0);
        }
        if rc == 0 {
            return Ok(false);
        }
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        return Err(KvmError::new(
            KVM_ERROR_HID_UNAVAILABLE,
            format!("CH9329 serial poll failed: {err}"),
        ));
    }
}

impl Ch9329Transport for LinuxCh9329SerialTransport {
    fn device_label(&self) -> String {
        format!("{}@{}", self.path.display(), self.baud)
    }

    #[cfg(target_os = "linux")]
    fn write_frame(&mut self, frame: &[u8]) -> Result<(), KvmError> {
        use std::io::Write;
        use std::os::fd::AsRawFd;

        let path_disp = self.path.display().to_string();
        let file = self.ensure_open()?;
        let mut written = 0usize;
        let deadline = Instant::now() + Duration::from_millis(500);
        while written < frame.len() {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                self.file = None;
                return Err(KvmError::new(
                    KVM_ERROR_TIMEOUT,
                    format!("CH9329 serial write timed out on {path_disp}"),
                ));
            }
            if !poll_fd_ready(file.as_raw_fd(), libc::POLLOUT, remaining)? {
                continue;
            }
            match file.write(&frame[written..]) {
                Ok(0) => {
                    self.file = None;
                    return Err(KvmError::new(
                        KVM_ERROR_HID_UNAVAILABLE,
                        format!("CH9329 serial write returned 0 bytes on {path_disp}"),
                    ));
                }
                Ok(n) => written += n,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => continue,
                Err(e) => {
                    self.file = None;
                    return Err(KvmError::new(
                        KVM_ERROR_HID_UNAVAILABLE,
                        format!("CH9329 serial write failed on {path_disp}: {e}"),
                    ));
                }
            }
        }
        Ok(())
    }

    #[cfg(not(target_os = "linux"))]
    fn write_frame(&mut self, _frame: &[u8]) -> Result<(), KvmError> {
        Err(KvmError::new(
            KVM_ERROR_HID_UNAVAILABLE,
            "CH9329 serial HID is only supported on Linux",
        ))
    }

    #[cfg(target_os = "linux")]
    fn read_bytes(&mut self, buf: &mut [u8], timeout: Duration) -> Result<usize, KvmError> {
        use std::io::Read;
        use std::os::fd::AsRawFd;

        let path_disp = self.path.display().to_string();
        let file = self.ensure_open()?;
        if !poll_fd_ready(file.as_raw_fd(), libc::POLLIN, timeout)? {
            return Ok(0);
        }
        match file.read(buf) {
            Ok(n) => Ok(n),
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => Ok(0),
            Err(e) => {
                self.file = None;
                Err(KvmError::new(
                    KVM_ERROR_HID_UNAVAILABLE,
                    format!("CH9329 serial read failed on {path_disp}: {e}"),
                ))
            }
        }
    }

    #[cfg(not(target_os = "linux"))]
    fn read_bytes(&mut self, _buf: &mut [u8], _timeout: Duration) -> Result<usize, KvmError> {
        Ok(0)
    }

    fn disconnect(&mut self) {
        #[cfg(target_os = "linux")]
        {
            self.file = None;
        }
    }
}

struct Ch9329Inner {
    transport: Box<dyn Ch9329Transport>,
    rx_buf: Vec<u8>,
}

fn is_ch9329_hid_ack(cmd: u8) -> bool {
    matches!(
        cmd,
        CH9329_RESP_SEND_KB_GENERAL_DATA
            | CH9329_RESP_SEND_MS_ABS_DATA
            | CH9329_RESP_SEND_MS_REL_DATA
    )
}

fn consume_next_frame(rx_buf: &mut Vec<u8>) -> Result<Option<Ch9329Frame>, KvmError> {
    if let Some(start) = rx_buf.windows(2).position(|w| w == CH9329_FRAME_HEADER) {
        if start > 0 {
            rx_buf.drain(..start);
        }
    } else if rx_buf.len() > 1 {
        // Keep trailing byte in case it is the leading 0x57 of a split header.
        let keep = *rx_buf.last().unwrap();
        rx_buf.clear();
        if keep == CH9329_FRAME_HEADER[0] {
            rx_buf.push(keep);
        }
        return Ok(None);
    } else {
        return Ok(None);
    }
    match decode_response(rx_buf) {
        Ok(Some((frame, consumed))) => {
            let drain_len = consumed.min(rx_buf.len());
            rx_buf.drain(..drain_len);
            Ok(Some(frame))
        }
        Ok(None) => Ok(None),
        Err(err) => {
            // Drop corrupt header so subsequent frames can resync cleanly.
            if rx_buf.len() >= 2 {
                rx_buf.drain(..2);
            } else {
                rx_buf.clear();
            }
            Err(err)
        }
    }
}

fn wait_for_response(
    inner: &mut Ch9329Inner,
    expected_cmd: u8,
    timeout: Duration,
    ignore_timeout: bool,
) -> Result<Option<Ch9329Frame>, KvmError> {
    let err_cmd = expected_cmd.wrapping_add(0x40); // WCH error response: cmd | 0xC0 == resp + 0x40
    let deadline = Instant::now() + timeout;
    let mut tmp = [0u8; 64];
    loop {
        loop {
            let frame = match consume_next_frame(&mut inner.rx_buf) {
                Ok(Some(f)) => f,
                Ok(None) => break,
                Err(e) => {
                    if ignore_timeout {
                        continue;
                    }
                    return Err(e);
                }
            };
            if frame.cmd == expected_cmd {
                if is_ch9329_hid_ack(expected_cmd) {
                    if let Some(&status) = frame.payload.first() {
                        if status != 0 {
                            return Err(KvmError::new(
                                KVM_ERROR_HID_UNAVAILABLE,
                                format!(
                                    "CH9329 command 0x{expected_cmd:02x} returned status 0x{status:02x}"
                                ),
                            ));
                        }
                    }
                }
                return Ok(Some(frame));
            }
            if frame.cmd == err_cmd {
                let status = frame.payload.first().copied().unwrap_or(0xFF);
                return Err(KvmError::new(
                    KVM_ERROR_HID_UNAVAILABLE,
                    format!(
                        "CH9329 error response cmd 0x{:02x} status 0x{status:02x}",
                        frame.cmd
                    ),
                ));
            }
            // Skip unrelated/stale HID ACKs (0x82/0x84/0x85) or stale GET_INFO (0x81).
            if is_ch9329_hid_ack(frame.cmd) || frame.cmd == CH9329_RESP_GET_INFO {
                continue;
            }
            return Err(KvmError::new(
                KVM_ERROR_HID_UNAVAILABLE,
                format!("Unexpected CH9329 response cmd 0x{:02x}", frame.cmd),
            ));
        }

        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            if ignore_timeout {
                return Ok(None);
            }
            return Err(KvmError::new(
                KVM_ERROR_TIMEOUT,
                format!("CH9329 response 0x{expected_cmd:02x} timed out"),
            ));
        }
        let n = inner.transport.read_bytes(&mut tmp, remaining)?;
        if n == 0 {
            if ignore_timeout {
                return Ok(None);
            }
            continue;
        }
        if inner.rx_buf.len().saturating_add(n) > RX_BUFFER_MAX {
            inner.rx_buf.clear();
            return Err(KvmError::new(
                KVM_ERROR_HID_UNAVAILABLE,
                "CH9329 response buffer exceeded limit",
            ));
        }
        inner.rx_buf.extend_from_slice(&tmp[..n]);
    }
}

pub struct Ch9329Client {
    inner: Arc<StdMutex<Ch9329Inner>>,
    armed: AtomicBool,
    released: AtomicBool,
}

impl Ch9329Client {
    pub fn new(transport: Box<dyn Ch9329Transport>) -> Self {
        Self {
            inner: Arc::new(StdMutex::new(Ch9329Inner {
                transport,
                rx_buf: Vec::with_capacity(64),
            })),
            armed: AtomicBool::new(false),
            released: AtomicBool::new(false),
        }
    }

    pub fn open_linux(path: PathBuf, baud: u32) -> Result<Self, KvmError> {
        Ok(Self::new(Box::new(LinuxCh9329SerialTransport::new(path, baud)?)))
    }

    /// Marks this client as an active HID session so disconnect/drop emits one release-all pair.
    /// Probe-only clients remain disarmed and never write keyboard/mouse frames to unidentified ports.
    pub fn mark_active(&self) {
        self.armed.store(true, Ordering::Release);
    }

    pub fn is_active(&self) -> bool {
        self.armed.load(Ordering::Acquire)
    }

    pub fn device_label(&self) -> String {
        self.inner
            .lock()
            .map(|t| t.transport.device_label())
            .unwrap_or_else(|_| "ch9329".to_string())
    }

    pub fn probe_chip_info(&self, timeout: Duration) -> Result<Ch9329ChipInfo, KvmError> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| KvmError::new(KVM_ERROR_HID_UNAVAILABLE, "CH9329 lock poisoned"))?;
        inner.transport.write_frame(&encode_get_info_frame())?;
        let Some(frame) = wait_for_response(&mut inner, CH9329_RESP_GET_INFO, timeout, false)? else {
            return Err(KvmError::new(
                KVM_ERROR_TIMEOUT,
                "CH9329 GET_INFO probe timed out",
            ));
        };
        parse_chip_info_response(&frame).ok_or_else(|| {
            KvmError::new(
                KVM_ERROR_HID_UNAVAILABLE,
                "Malformed CH9329 GET_INFO payload",
            )
        })
    }

    pub fn send_keyboard_report(&self, report: [u8; 8]) -> Result<(), KvmError> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| KvmError::new(KVM_ERROR_HID_UNAVAILABLE, "CH9329 lock poisoned"))?;
        inner.transport.write_frame(&encode_keyboard_frame(report))?;
        let _ = wait_for_response(
            &mut inner,
            CH9329_RESP_SEND_KB_GENERAL_DATA,
            ACK_TIMEOUT,
            true,
        )?;
        Ok(())
    }

    pub fn send_abs_mouse(&self, buttons: u8, abs_x_0_32767: i16, abs_y_0_32767: i16, wheel: i32) -> Result<(), KvmError> {
        let sx = scale_abs_to_ch9329(abs_x_0_32767);
        let sy = scale_abs_to_ch9329(abs_y_0_32767);
        let cw = wheel.clamp(-127, 127) as i8;
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| KvmError::new(KVM_ERROR_HID_UNAVAILABLE, "CH9329 lock poisoned"))?;
        inner
            .transport
            .write_frame(&encode_abs_mouse_frame(buttons, sx, sy, cw))?;
        let _ = wait_for_response(
            &mut inner,
            CH9329_RESP_SEND_MS_ABS_DATA,
            ACK_TIMEOUT,
            true,
        )?;
        Ok(())
    }

    pub fn send_rel_mouse(&self, buttons: u8, dx: i32, dy: i32, wheel: i32) -> Result<(), KvmError> {
        let cx = dx.clamp(-127, 127) as i8;
        let cy = dy.clamp(-127, 127) as i8;
        let cw = wheel.clamp(-127, 127) as i8;
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| KvmError::new(KVM_ERROR_HID_UNAVAILABLE, "CH9329 lock poisoned"))?;
        inner
            .transport
            .write_frame(&encode_rel_mouse_frame(buttons, cx, cy, cw))?;
        let _ = wait_for_response(
            &mut inner,
            CH9329_RESP_SEND_MS_REL_DATA,
            ACK_TIMEOUT,
            true,
        )?;
        Ok(())
    }

    pub fn release_all(&self) -> Result<(), KvmError> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| KvmError::new(KVM_ERROR_HID_UNAVAILABLE, "CH9329 lock poisoned"))?;
        let kb_res = inner
            .transport
            .write_frame(&encode_keyboard_release_all_frame());
        let ms_res = inner
            .transport
            .write_frame(&encode_mouse_release_all_frame());
        kb_res.and(ms_res)
    }

    pub fn disconnect(&self) {
        let should_release =
            self.armed.load(Ordering::Acquire) && !self.released.swap(true, Ordering::AcqRel);
        if let Ok(mut inner) = self.inner.lock() {
            if should_release {
                let _ = inner
                    .transport
                    .write_frame(&encode_keyboard_release_all_frame());
                let _ = inner
                    .transport
                    .write_frame(&encode_mouse_release_all_frame());
            }
            inner.rx_buf.clear();
            inner.transport.disconnect();
        }
    }

    /// Closes the underlying transport without sending release frames (used when device disconnected).
    pub fn close_without_release(&self) {
        self.released.store(true, Ordering::Release);
        if let Ok(mut inner) = self.inner.lock() {
            inner.rx_buf.clear();
            inner.transport.disconnect();
        }
    }
}

impl Drop for Ch9329Client {
    fn drop(&mut self) {
        self.disconnect();
    }
}

pub fn list_serial_hid_candidates(dev_root: &Path) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(dev_root) else {
        return Vec::new();
    };
    let mut paths: Vec<PathBuf> = rd
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with("ttyUSB") || name.starts_with("ttyACM") {
                Some(e.path())
            } else {
                None
            }
        })
        .collect();
    paths.sort();
    paths
}

/// Probes explicit `serial_dev` first; otherwise probes `/dev/ttyUSB*` / `/dev/ttyACM*`
/// only when a caller has already verified `/dev/hidg*` is absent.
/// Failed candidates remain disarmed and only close (never emit HID release frames).
pub fn discover_ch9329_client(
    explicit_dev: Option<&str>,
    baud: u32,
) -> Option<(PathBuf, Ch9329Client, Ch9329ChipInfo)> {
    let valid_baud = validate_ch9329_baud(baud).ok()?;
    if let Some(raw) = explicit_dev.map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(raw);
        if p.exists() {
            if let Ok(client) = Ch9329Client::open_linux(p.clone(), valid_baud) {
                if let Ok(info) = client.probe_chip_info(PROBE_TIMEOUT) {
                    if info.usb_connected {
                        client.mark_active();
                    }
                    return Some((p, client, info));
                }
            }
        }
        return None;
    }
    for cand in list_serial_hid_candidates(Path::new(DEFAULT_DEV_ROOT)) {
        if let Ok(client) = Ch9329Client::open_linux(cand.clone(), valid_baud) {
            if let Ok(info) = client.probe_chip_info(PROBE_TIMEOUT) {
                if info.usb_connected {
                    client.mark_active();
                }
                return Some((cand, client, info));
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    struct MockSerialState {
        written: Vec<Vec<u8>>,
        read_chunks: VecDeque<Vec<u8>>,
        disconnected: bool,
    }

    struct MockSerialTransport {
        state: Arc<StdMutex<MockSerialState>>,
    }

    impl Ch9329Transport for MockSerialTransport {
        fn device_label(&self) -> String {
            "mock://ch9329".to_string()
        }

        fn write_frame(&mut self, frame: &[u8]) -> Result<(), KvmError> {
            self.state.lock().unwrap().written.push(frame.to_vec());
            Ok(())
        }

        fn read_bytes(&mut self, buf: &mut [u8], _timeout: Duration) -> Result<usize, KvmError> {
            let mut st = self.state.lock().unwrap();
            let Some(chunk) = st.read_chunks.pop_front() else {
                return Ok(0);
            };
            let n = chunk.len().min(buf.len());
            buf[..n].copy_from_slice(&chunk[..n]);
            if n < chunk.len() {
                st.read_chunks.push_front(chunk[n..].to_vec());
            }
            Ok(n)
        }

        fn disconnect(&mut self) {
            self.state.lock().unwrap().disconnected = true;
        }
    }

    #[test]
    fn encodes_and_validates_ch9329_frames_and_checksums() {
        let info = encode_get_info_frame();
        assert_eq!(info, vec![0x57, 0xAB, 0x00, 0x01, 0x00, 0x03]);

        let kb = encode_keyboard_frame([0x02, 0x00, 0x04, 0, 0, 0, 0, 0]);
        assert_eq!(kb[..5], [0x57, 0xAB, 0x00, 0x02, 0x08]);
        assert_eq!(*kb.last().unwrap(), compute_checksum(&kb[..kb.len() - 1]));

        let abs = encode_abs_mouse_frame(0x01, 2048, 4095, -1);
        assert_eq!(abs[..6], [0x57, 0xAB, 0x00, 0x04, 0x07, 0x02]);
        assert_eq!(abs[6], 0x01);
        assert_eq!(abs[7..9], 2048u16.to_le_bytes());
        assert_eq!(abs[9..11], 4095u16.to_le_bytes());
        assert_eq!(abs[11], (-1i8) as u8);
        assert_eq!(*abs.last().unwrap(), compute_checksum(&abs[..abs.len() - 1]));

        let rel = encode_rel_mouse_frame(0x02, -10, 15, 1);
        assert_eq!(rel[..6], [0x57, 0xAB, 0x00, 0x05, 0x05, 0x01]);
        assert_eq!(rel[6], 0x02);
        assert_eq!(rel[7], (-10i8) as u8);
        assert_eq!(rel[8], 15u8);
        assert_eq!(rel[9], 1u8);
        assert_eq!(*rel.last().unwrap(), compute_checksum(&rel[..rel.len() - 1]));

        assert_eq!(scale_abs_to_ch9329(-100), 0);
        assert_eq!(scale_abs_to_ch9329(0), 0);
        assert_eq!(scale_abs_to_ch9329(32_767), 4_095);
        assert_eq!(validate_ch9329_baud(9_600).unwrap(), 9_600);
        assert_eq!(validate_ch9329_baud(57_600).unwrap(), 57_600);
        assert_eq!(validate_ch9329_baud(115_200).unwrap(), 115_200);
        assert_eq!(
            validate_ch9329_baud(12_345).unwrap_err().code,
            KVM_ERROR_INVALID_REQUEST
        );
        assert_eq!(
            encode_frame(0, 0x02, &[0u8; CH9329_MAX_PAYLOAD_BYTES + 1])
                .unwrap_err()
                .code,
            KVM_ERROR_INVALID_REQUEST
        );
    }

    #[test]
    fn decodes_partial_garbage_prefixed_bad_checksum_and_oversized_responses() {
        let valid = encode_frame(0x00, CH9329_RESP_GET_INFO, &[0x31, 0x01, 0x02, 0, 0, 0, 0, 0])
            .unwrap();
        // Partial frame returns Ok(None)
        assert_eq!(decode_response(&valid[..4]).unwrap(), None);
        // Leading noise resyncs cleanly
        let mut noisy = vec![0x00, 0xFF, 0x57];
        noisy.extend_from_slice(&valid);
        let (frame, consumed) = decode_response(&noisy).unwrap().unwrap();
        assert_eq!(consumed, noisy.len());
        let info = parse_chip_info_response(&frame).unwrap();
        assert_eq!(info.version, 0x31);
        assert!(info.usb_connected);
        assert_eq!(info.leds, 0x02);
        // Bad checksum fails cleanly
        let mut bad = valid.clone();
        *bad.last_mut().unwrap() ^= 0xFF;
        assert!(decode_response(&bad).is_err());
        // Oversized payload fails cleanly without allocating
        let oversized = vec![0x57, 0xAB, 0x00, 0x81, 0xFF, 0x00];
        assert!(decode_response(&oversized).is_err());
    }

    #[test]
    fn mock_client_probes_partial_chunks_sends_hid_and_releases_all_on_disconnect() {
        let resp = encode_frame(0x00, CH9329_RESP_GET_INFO, &[0x30, 0x01, 0x00]).unwrap();
        let state = Arc::new(StdMutex::new(MockSerialState {
            written: Vec::new(),
            read_chunks: VecDeque::from(vec![resp[..3].to_vec(), resp[3..].to_vec()]),
            disconnected: false,
        }));
        {
            let client = Ch9329Client::new(Box::new(MockSerialTransport {
                state: Arc::clone(&state),
            }));
            let info = client.probe_chip_info(Duration::from_millis(200)).unwrap();
            assert_eq!(info.version, 0x30);
            assert!(info.usb_connected);
            client.mark_active();

            client
                .send_keyboard_report([0x02, 0, 0x04, 0, 0, 0, 0, 0])
                .unwrap();
            client.send_abs_mouse(0x01, 16_384, 16_384, 0).unwrap();
            client.send_rel_mouse(0x00, 5, -5, 1).unwrap();
            client.release_all().unwrap();
            // Calling disconnect twice + drop must emit release-all only once.
            client.disconnect();
            client.disconnect();
        }
        let st = state.lock().unwrap();
        assert!(st.disconnected);
        // probe + kb + abs + rel + release_all(2) + single disconnect release_all(2)
        assert_eq!(st.written.len(), 8);
        assert_eq!(st.written[0], encode_get_info_frame());
        assert_eq!(st.written[6], encode_keyboard_release_all_frame());
        assert_eq!(st.written[7], encode_mouse_release_all_frame());
    }

    #[test]
    fn failed_probe_candidate_only_sends_get_info_and_never_emits_hid_frames_on_drop() {
        let state = Arc::new(StdMutex::new(MockSerialState {
            written: Vec::new(),
            read_chunks: VecDeque::new(),
            disconnected: false,
        }));
        {
            let probe = Ch9329Client::new(Box::new(MockSerialTransport {
                state: Arc::clone(&state),
            }));
            assert!(probe.probe_chip_info(Duration::from_millis(30)).is_err());
        }
        let st = state.lock().unwrap();
        assert!(st.disconnected);
        assert_eq!(st.written.len(), 1, "unidentified serial port must ONLY receive GET_INFO");
        assert_eq!(st.written[0], encode_get_info_frame());
    }

    #[test]
    fn consumes_coalesced_and_split_hid_acks_before_get_info_without_false_disconnect() {
        let kb_ack = encode_frame(0x00, CH9329_RESP_SEND_KB_GENERAL_DATA, &[0x00]).unwrap();
        let ms_ack = encode_frame(0x00, CH9329_RESP_SEND_MS_ABS_DATA, &[0x00]).unwrap();
        let info_resp = encode_frame(0x00, CH9329_RESP_GET_INFO, &[0x31, 0x01, 0x00]).unwrap();

        // Coalesce stale keyboard ACK + split GET_INFO response across chunks.
        let mut combined = kb_ack.clone();
        combined.extend_from_slice(&info_resp);

        let state = Arc::new(StdMutex::new(MockSerialState {
            written: Vec::new(),
            read_chunks: VecDeque::from(vec![
                ms_ack[..3].to_vec(),
                ms_ack[3..].to_vec(),
                combined[..4].to_vec(),
                combined[4..].to_vec(),
            ]),
            disconnected: false,
        }));
        let client = Ch9329Client::new(Box::new(MockSerialTransport {
            state: Arc::clone(&state),
        }));
        client.mark_active();

        // Mouse write consumes its split 0x84 ACK cleanly.
        client.send_abs_mouse(0x01, 1000, 2000, 0).unwrap();
        // Probe skips the coalesced 0x82 keyboard ACK and parses the following 0x81 GET_INFO!
        let info = client.probe_chip_info(Duration::from_millis(200)).unwrap();
        assert_eq!(info.version, 0x31);
        assert!(info.usb_connected);

        // Non-zero error ACK (0xC2) surfaces an error.
        state.lock().unwrap().read_chunks.push_back(
            encode_frame(0x00, 0xC2, &[0xE1]).unwrap(),
        );
        assert!(client.send_keyboard_report([0x01, 0, 0x06, 0, 0, 0, 0, 0]).is_err());
    }
}
