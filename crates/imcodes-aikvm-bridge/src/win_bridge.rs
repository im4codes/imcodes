//! Transparent, standard user-space Windows implementation for `imcodes-aikvm-bridge`.
//!
//! Design boundaries:
//! - Standard interactive user-session process (`asInvoker`), visible in Task Manager.
//! - Uses only documented Windows APIs: named mutex (single-instance), SetupAPI (COM port
//!   discovery by USB VID/PID), Win32 serial I/O (`\\.\COMx`), and COM `IUIAutomation`.
//! - Zero process hiding, stealth, DLL injection, or silent elevation.

#![cfg(windows)]
#![allow(non_snake_case, non_camel_case_types, clippy::upper_case_acronyms)]

use imcodes_aikvm_bridge::protocol::{
    encode_clipboard_utf16_nul, encode_type_text_events, send_type_text_events, truncate_chars,
    uia_control_type_role, LineFrameDecoder, SetClipboardError, TreeLimits, TypeTextEvent,
    TypeTextSendError, UiBounds, UiNode, CAP_SET_CLIPBOARD, CAP_TYPE_TEXT, CAP_UI_TREE,
    MAX_FRAME_BYTES, MAX_NODE_STRING_CHARS,
};
use imcodes_aikvm_bridge::reconnect::{
    extract_com_port_from_friendly_name, hardware_id_matches_vid_pid, process_raw_frame,
    BridgeRuntimeInfo, ReconnectBackoff, UiTreeProvider, UiTreeSnapshot,
};
use std::ffi::c_void;
use std::path::Path;
use std::ptr;
use std::time::{Duration, Instant};

type HANDLE = *mut c_void;
type HWND = *mut c_void;
type HDEVINFO = *mut c_void;
type BSTR = *mut u16;
type BOOL = i32;
type DWORD = u32;
type HRESULT = i32;
type ULONG = u32;

const INVALID_HANDLE_VALUE: HANDLE = (-1isize) as HANDLE;
const FALSE: BOOL = 0;
const TRUE: BOOL = 1;
const S_OK: HRESULT = 0;
const S_FALSE: HRESULT = 1;
const RPC_E_CHANGED_MODE: HRESULT = 0x80010106u32 as i32;
const COINIT_MULTITHREADED: DWORD = 0x0;
const CLSCTX_INPROC_SERVER: DWORD = 0x1;

const ERROR_ALREADY_EXISTS: DWORD = 183;
const ERROR_FILE_NOT_FOUND: DWORD = 2;
const ERROR_ACCESS_DENIED: DWORD = 5;
const ERROR_GEN_FAILURE: DWORD = 31;
const ERROR_BAD_COMMAND: DWORD = 22;
const ERROR_OPERATION_ABORTED: DWORD = 995;
const WAIT_OBJECT_0: DWORD = 0;

const GENERIC_READ: DWORD = 0x80000000;
const GENERIC_WRITE: DWORD = 0x40000000;
const OPEN_EXISTING: DWORD = 3;
const FILE_ATTRIBUTE_NORMAL: DWORD = 0x80;
const PURGE_TXABORT: DWORD = 0x0001;
const PURGE_RXABORT: DWORD = 0x0002;
const PURGE_TXCLEAR: DWORD = 0x0004;
const PURGE_RXCLEAR: DWORD = 0x0008;
const SETDTR: DWORD = 5;
const SETRTS: DWORD = 3;
const NOPARITY: u8 = 0;
const ONESTOPBIT: u8 = 0;

const DIGCF_PRESENT: DWORD = 0x00000002;
const SPDRP_HARDWAREID: DWORD = 0x00000001;
const SPDRP_FRIENDLYNAME: DWORD = 0x0000000C;

const TOKEN_QUERY: DWORD = 0x0008;
const TOKEN_ELEVATION: DWORD = 20;
const TOKEN_UI_ACCESS: DWORD = 26;
const PROCESS_QUERY_LIMITED_INFORMATION: DWORD = 0x1000;
const EVENT_MODIFY_STATE: DWORD = 0x0002;

const INPUT_KEYBOARD: DWORD = 1;
const KEYEVENTF_KEYUP: DWORD = 0x0002;
const KEYEVENTF_UNICODE: DWORD = 0x0004;
const MAX_SEND_INPUT_BATCH: usize = 64;

#[cfg(test)]
const CF_TEXT: DWORD = 1;
#[cfg(test)]
const CF_OEMTEXT: DWORD = 7;
const CF_UNICODETEXT: DWORD = 13;
#[cfg(test)]
const CF_LOCALE: DWORD = 16;
const GMEM_MOVEABLE: DWORD = 0x0002;
const HWND_MESSAGE: HWND = (-3isize) as HWND;
const CLIPBOARD_OPEN_MAX_ATTEMPTS: usize = 5;
const CLIPBOARD_OPEN_RETRY_DELAY: Duration = Duration::from_millis(15);

#[repr(C)]
#[derive(Clone, Copy)]
struct MOUSEINPUT {
    dx: i32,
    dy: i32,
    mouse_data: DWORD,
    dw_flags: DWORD,
    time: DWORD,
    dw_extra_info: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct KEYBDINPUT {
    w_vk: u16,
    w_scan: u16,
    dw_flags: DWORD,
    time: DWORD,
    dw_extra_info: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
union INPUT_UNION {
    mi: MOUSEINPUT,
    ki: KEYBDINPUT,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct INPUT {
    input_type: DWORD,
    u: INPUT_UNION,
}

#[cfg(target_pointer_width = "64")]
const _: () = assert!(std::mem::size_of::<INPUT>() == 40);
#[cfg(target_pointer_width = "32")]
const _: () = assert!(std::mem::size_of::<INPUT>() == 28);

const SINGLE_INSTANCE_MUTEX_NAME: &str = "Local\\IM.codes.AIKVM.Bridge";
const STOP_EVENT_NAME: &str = "Local\\IM.codes.AIKVM.Bridge.Stop";

#[repr(C)]
#[derive(Clone, Copy)]
struct GUID {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

// Verified from mingw-w64 / Windows SDK `uiautomationclient.h`.
const CLSID_CUI_AUTOMATION: GUID = GUID {
    data1: 0xff48dba4,
    data2: 0x60ef,
    data3: 0x4201,
    data4: [0xaa, 0x87, 0x54, 0x10, 0x3e, 0xef, 0x59, 0x4e],
};

const IID_IUI_AUTOMATION: GUID = GUID {
    data1: 0x30cbe57d,
    data2: 0xd9d0,
    data3: 0x452a,
    data4: [0xab, 0x13, 0x7a, 0xc5, 0xac, 0x48, 0x25, 0xee],
};

const GUID_DEVCLASS_PORTS: GUID = GUID {
    data1: 0x4d36e978,
    data2: 0xe325,
    data3: 0x11ce,
    data4: [0xbf, 0xc1, 0x08, 0x00, 0x2b, 0xe1, 0x03, 0x18],
};

#[repr(C)]
struct RECT {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[repr(C)]
struct SP_DEVINFO_DATA {
    cb_size: DWORD,
    class_guid: GUID,
    dev_inst: DWORD,
    reserved: usize,
}

#[repr(C)]
struct DCB {
    dcb_length: DWORD,
    baud_rate: DWORD,
    flags: DWORD,
    w_reserved: u16,
    xon_lim: u16,
    xoff_lim: u16,
    byte_size: u8,
    parity: u8,
    stop_bits: u8,
    xon_char: i8,
    xoff_char: i8,
    error_char: i8,
    eof_char: i8,
    evt_char: i8,
    w_reserved1: u16,
}

#[repr(C)]
struct COMMTIMEOUTS {
    read_interval_timeout: DWORD,
    read_total_timeout_multiplier: DWORD,
    read_total_timeout_constant: DWORD,
    write_total_timeout_multiplier: DWORD,
    write_total_timeout_constant: DWORD,
}

#[repr(C)]
struct COMSTAT {
    flags: DWORD,
    cb_in_que: DWORD,
    cb_out_que: DWORD,
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateMutexW(attrs: *const c_void, initial_owner: BOOL, name: *const u16) -> HANDLE;
    fn CreateEventW(
        attrs: *const c_void,
        manual_reset: BOOL,
        initial_state: BOOL,
        name: *const u16,
    ) -> HANDLE;
    fn OpenEventW(desired_access: DWORD, inherit: BOOL, name: *const u16) -> HANDLE;
    fn SetEvent(event: HANDLE) -> BOOL;
    fn WaitForSingleObject(handle: HANDLE, timeout_ms: DWORD) -> DWORD;
    fn CreateFileW(
        name: *const u16,
        access: DWORD,
        share: DWORD,
        sec: *const c_void,
        disp: DWORD,
        flags: DWORD,
        template: HANDLE,
    ) -> HANDLE;
    fn ReadFile(
        handle: HANDLE,
        buf: *mut u8,
        len: DWORD,
        read: *mut DWORD,
        overlapped: *mut c_void,
    ) -> BOOL;
    fn WriteFile(
        handle: HANDLE,
        buf: *const u8,
        len: DWORD,
        written: *mut DWORD,
        overlapped: *mut c_void,
    ) -> BOOL;
    fn CloseHandle(handle: HANDLE) -> BOOL;
    fn GetLastError() -> DWORD;
    fn GetCommState(handle: HANDLE, dcb: *mut DCB) -> BOOL;
    fn SetCommState(handle: HANDLE, dcb: *mut DCB) -> BOOL;
    fn SetCommTimeouts(handle: HANDLE, timeouts: *const COMMTIMEOUTS) -> BOOL;
    fn SetupComm(handle: HANDLE, in_queue: DWORD, out_queue: DWORD) -> BOOL;
    fn PurgeComm(handle: HANDLE, flags: DWORD) -> BOOL;
    fn ClearCommError(handle: HANDLE, errors: *mut DWORD, stat: *mut COMSTAT) -> BOOL;
    fn EscapeCommFunction(handle: HANDLE, func: DWORD) -> BOOL;
    fn GetCurrentProcess() -> HANDLE;
    fn OpenProcess(desired_access: DWORD, inherit: BOOL, pid: DWORD) -> HANDLE;
    fn QueryFullProcessImageNameW(
        process: HANDLE,
        flags: DWORD,
        exe_name: *mut u16,
        size: *mut DWORD,
    ) -> BOOL;
    fn GlobalAlloc(flags: DWORD, bytes: usize) -> HANDLE;
    fn GlobalLock(mem: HANDLE) -> *mut c_void;
    fn GlobalUnlock(mem: HANDLE) -> BOOL;
    fn GlobalFree(mem: HANDLE) -> HANDLE;
    fn GetModuleHandleW(module_name: *const u16) -> HANDLE;
}

#[link(name = "advapi32")]
extern "system" {
    fn OpenProcessToken(process: HANDLE, access: DWORD, token: *mut HANDLE) -> BOOL;
    fn GetTokenInformation(
        token: HANDLE,
        info_class: DWORD,
        info: *mut c_void,
        len: DWORD,
        ret_len: *mut DWORD,
    ) -> BOOL;
}

#[link(name = "user32")]
extern "system" {
    fn GetForegroundWindow() -> HWND;
    fn GetWindowThreadProcessId(hwnd: HWND, pid: *mut DWORD) -> DWORD;
    fn GetWindowTextW(hwnd: HWND, buf: *mut u16, max_count: i32) -> i32;
    fn SendInput(c_inputs: u32, p_inputs: *const INPUT, cb_size: i32) -> u32;
    fn OpenClipboard(hwnd_new_owner: HWND) -> BOOL;
    fn EmptyClipboard() -> BOOL;
    fn SetClipboardData(format: DWORD, mem: HANDLE) -> HANDLE;
    fn CloseClipboard() -> BOOL;
    fn CreateWindowExW(
        ex_style: DWORD,
        class_name: *const u16,
        window_name: *const u16,
        style: DWORD,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        parent: HWND,
        menu: HANDLE,
        instance: HANDLE,
        param: *mut c_void,
    ) -> HWND;
    fn DestroyWindow(hwnd: HWND) -> BOOL;
}

#[link(name = "ole32")]
extern "system" {
    fn CoInitializeEx(reserved: *mut c_void, coinit: DWORD) -> HRESULT;
    fn CoUninitialize();
    fn CoCreateInstance(
        rclsid: *const GUID,
        outer: *mut c_void,
        ctx: DWORD,
        riid: *const GUID,
        out: *mut *mut c_void,
    ) -> HRESULT;
}

#[link(name = "oleaut32")]
extern "system" {
    fn SysFreeString(bstr: BSTR);
    fn SysStringLen(bstr: BSTR) -> u32;
}

#[link(name = "setupapi")]
extern "system" {
    fn SetupDiGetClassDevsW(
        class_guid: *const GUID,
        enumerator: *const u16,
        hwnd_parent: HWND,
        flags: DWORD,
    ) -> HDEVINFO;
    fn SetupDiEnumDeviceInfo(
        dev_info: HDEVINFO,
        member_index: DWORD,
        dev_info_data: *mut SP_DEVINFO_DATA,
    ) -> BOOL;
    fn SetupDiGetDeviceRegistryPropertyW(
        dev_info: HDEVINFO,
        dev_info_data: *mut SP_DEVINFO_DATA,
        property: DWORD,
        reg_type: *mut DWORD,
        buf: *mut u8,
        buf_size: DWORD,
        req_size: *mut DWORD,
    ) -> BOOL;
    fn SetupDiDestroyDeviceInfoList(dev_info: HDEVINFO) -> BOOL;
}

fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn wide_slice_to_string(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

fn bstr_to_string_and_free(bstr: BSTR) -> String {
    if bstr.is_null() {
        return String::new();
    }
    unsafe {
        let len = SysStringLen(bstr) as usize;
        let slice = std::slice::from_raw_parts(bstr, len);
        let out = String::from_utf16_lossy(slice);
        SysFreeString(bstr);
        out
    }
}

struct OwnedHandle(HANDLE);
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

struct ComPtr(*mut c_void);
impl ComPtr {
    fn as_ptr(&self) -> *mut c_void {
        self.0
    }
    fn vtbl_fn<T: Copy>(&self, index: usize) -> T {
        unsafe {
            let vtbl = *(self.0 as *const *const usize);
            let fn_addr = *vtbl.add(index);
            std::mem::transmute_copy(&fn_addr)
        }
    }
}
impl Drop for ComPtr {
    fn drop(&mut self) {
        if !self.0.is_null() {
            let release: extern "system" fn(*mut c_void) -> ULONG = self.vtbl_fn(2);
            unsafe {
                release(self.0);
            }
        }
    }
}

fn query_token_bool(info_class: DWORD) -> bool {
    let mut token: HANDLE = ptr::null_mut();
    let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) };
    if ok == FALSE || token.is_null() {
        return false;
    }
    let _guard = OwnedHandle(token);
    let mut val: DWORD = 0;
    let mut ret_len: DWORD = 0;
    let res = unsafe {
        GetTokenInformation(
            token,
            info_class,
            (&mut val as *mut DWORD).cast(),
            std::mem::size_of::<DWORD>() as DWORD,
            &mut ret_len,
        )
    };
    res != FALSE && val != 0
}

pub fn runtime_info() -> BridgeRuntimeInfo {
    BridgeRuntimeInfo {
        os: "windows",
        ui_access: query_token_bool(TOKEN_UI_ACCESS),
        elevated: query_token_bool(TOKEN_ELEVATION),
    }
}

fn query_process_exe_basename(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    let proc_handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid) };
    if proc_handle.is_null() {
        return None;
    }
    let _guard = OwnedHandle(proc_handle);
    let mut buf = vec![0u16; 512];
    let mut len = buf.len() as DWORD;
    let ok = unsafe { QueryFullProcessImageNameW(proc_handle, 0, buf.as_mut_ptr(), &mut len) };
    if ok == FALSE || len == 0 {
        return None;
    }
    let full = String::from_utf16_lossy(&buf[..len as usize]);
    Path::new(&full)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
}

fn read_device_reg_string(dev_info: HDEVINFO, dev_data: &mut SP_DEVINFO_DATA, prop: DWORD) -> Option<String> {
    let mut reg_type: DWORD = 0;
    let mut buf = vec![0u8; 2048];
    let mut req: DWORD = 0;
    let ok = unsafe {
        SetupDiGetDeviceRegistryPropertyW(
            dev_info,
            dev_data,
            prop,
            &mut reg_type,
            buf.as_mut_ptr(),
            buf.len() as DWORD,
            &mut req,
        )
    };
    if ok == FALSE || req < 2 {
        return None;
    }
    let u16_len = (req as usize) / 2;
    let words: Vec<u16> = buf[..u16_len * 2]
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    // For REG_MULTI_SZ (hardware IDs), replace internal NUL separators with newlines.
    let joined: String = words
        .split(|&w| w == 0)
        .filter(|s| !s.is_empty())
        .map(wide_slice_to_string)
        .collect::<Vec<_>>()
        .join("\n");
    if joined.is_empty() {
        None
    } else {
        Some(joined)
    }
}

/// Discovers a USB CDC-ACM serial COM port matching the configured VID/PID.
pub fn discover_usb_serial_port(vid: u16, pid: u16) -> Option<String> {
    let dev_info = unsafe {
        SetupDiGetClassDevsW(
            &GUID_DEVCLASS_PORTS,
            ptr::null(),
            ptr::null_mut(),
            DIGCF_PRESENT,
        )
    };
    if dev_info.is_null() || dev_info == INVALID_HANDLE_VALUE {
        return None;
    }
    let mut found = None;
    let mut index: DWORD = 0;
    loop {
        let mut dev_data = SP_DEVINFO_DATA {
            cb_size: std::mem::size_of::<SP_DEVINFO_DATA>() as DWORD,
            class_guid: GUID_DEVCLASS_PORTS,
            dev_inst: 0,
            reserved: 0,
        };
        let ok = unsafe { SetupDiEnumDeviceInfo(dev_info, index, &mut dev_data) };
        if ok == FALSE {
            break;
        }
        index += 1;
        let Some(hwid) = read_device_reg_string(dev_info, &mut dev_data, SPDRP_HARDWAREID) else {
            continue;
        };
        if !hardware_id_matches_vid_pid(&hwid, vid, pid) {
            continue;
        }
        if let Some(friendly) = read_device_reg_string(dev_info, &mut dev_data, SPDRP_FRIENDLYNAME) {
            if let Some(port) = extract_com_port_from_friendly_name(&friendly) {
                found = Some(port);
                break;
            }
        }
    }
    unsafe {
        SetupDiDestroyDeviceInfoList(dev_info);
    }
    found
}

fn open_serial_port(port: &str) -> Result<OwnedHandle, String> {
    let device_path = if port.starts_with(r"\\.\") {
        port.to_string()
    } else {
        format!(r"\\.\{port}")
    };
    let wide = to_wide_null(&device_path);
    let h = unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            0,
            ptr::null(),
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            ptr::null_mut(),
        )
    };
    if h.is_null() || h == INVALID_HANDLE_VALUE {
        let err = unsafe { GetLastError() };
        return Err(format!("open {device_path} failed: win32 error {err}"));
    }
    let handle = OwnedHandle(h);
    unsafe {
        let _ = SetupComm(handle.0, 65_536, 65_536);
        let mut dcb: DCB = std::mem::zeroed();
        dcb.dcb_length = std::mem::size_of::<DCB>() as DWORD;
        if GetCommState(handle.0, &mut dcb) != FALSE {
            dcb.baud_rate = 115_200;
            dcb.byte_size = 8;
            dcb.parity = NOPARITY;
            dcb.stop_bits = ONESTOPBIT;
            // fBinary=1, fDtrControl=DTR_CONTROL_ENABLE(1<<4), fRtsControl=RTS_CONTROL_ENABLE(1<<12)
            dcb.flags = 0x0001 | (1 << 4) | (1 << 12);
            let _ = SetCommState(handle.0, &mut dcb);
        }
        let timeouts = COMMTIMEOUTS {
            read_interval_timeout: 50,
            read_total_timeout_multiplier: 0,
            read_total_timeout_constant: 250,
            write_total_timeout_multiplier: 0,
            write_total_timeout_constant: 1_500,
        };
        let _ = SetCommTimeouts(handle.0, &timeouts);
        let _ = EscapeCommFunction(handle.0, SETDTR);
        let _ = EscapeCommFunction(handle.0, SETRTS);
        let _ = PurgeComm(
            handle.0,
            PURGE_RXABORT | PURGE_TXABORT | PURGE_RXCLEAR | PURGE_TXCLEAR,
        );
    }
    Ok(handle)
}

fn is_disconnect_error(err: DWORD) -> bool {
    matches!(
        err,
        ERROR_FILE_NOT_FOUND
            | ERROR_ACCESS_DENIED
            | ERROR_GEN_FAILURE
            | ERROR_BAD_COMMAND
            | ERROR_OPERATION_ABORTED
    )
}

fn write_all_serial(handle: HANDLE, bytes: &[u8]) -> Result<(), DWORD> {
    let mut offset = 0usize;
    while offset < bytes.len() {
        let mut written: DWORD = 0;
        let ok = unsafe {
            WriteFile(
                handle,
                bytes[offset..].as_ptr(),
                (bytes.len() - offset) as DWORD,
                &mut written,
                ptr::null_mut(),
            )
        };
        if ok == FALSE {
            return Err(unsafe { GetLastError() });
        }
        if written == 0 {
            return Err(ERROR_GEN_FAILURE);
        }
        offset += written as usize;
    }
    Ok(())
}


pub struct WindowsUiaProvider {
    com_initialized: bool,
}

impl WindowsUiaProvider {
    pub fn new() -> Self {
        let hr = unsafe { CoInitializeEx(ptr::null_mut(), COINIT_MULTITHREADED) };
        let com_initialized = hr == S_OK || hr == S_FALSE || hr != RPC_E_CHANGED_MODE && hr >= 0;
        Self { com_initialized }
    }

    fn read_element_node(
        elem: &ComPtr,
        walker: &ComPtr,
        depth: u32,
        limits: TreeLimits,
        node_count: &mut usize,
        truncated: &mut bool,
        deadline: Instant,
    ) -> Option<UiNode> {
        if *node_count >= limits.max_nodes || Instant::now() >= deadline {
            *truncated = true;
            return None;
        }
        *node_count += 1;

        let get_pid: extern "system" fn(*mut c_void, *mut i32) -> HRESULT = elem.vtbl_fn(20);
        let get_ctrl_type: extern "system" fn(*mut c_void, *mut i32) -> HRESULT = elem.vtbl_fn(21);
        let get_name: extern "system" fn(*mut c_void, *mut BSTR) -> HRESULT = elem.vtbl_fn(23);
        let get_focused: extern "system" fn(*mut c_void, *mut BOOL) -> HRESULT = elem.vtbl_fn(26);
        let get_enabled: extern "system" fn(*mut c_void, *mut BOOL) -> HRESULT = elem.vtbl_fn(28);
        let get_auto_id: extern "system" fn(*mut c_void, *mut BSTR) -> HRESULT = elem.vtbl_fn(29);
        let get_class_name: extern "system" fn(*mut c_void, *mut BSTR) -> HRESULT = elem.vtbl_fn(30);
        let get_offscreen: extern "system" fn(*mut c_void, *mut BOOL) -> HRESULT = elem.vtbl_fn(38);
        let get_rect: extern "system" fn(*mut c_void, *mut RECT) -> HRESULT = elem.vtbl_fn(43);

        let mut pid: i32 = 0;
        let _ = get_pid(elem.as_ptr(), &mut pid);
        let mut ctrl_type: i32 = 0;
        let _ = get_ctrl_type(elem.as_ptr(), &mut ctrl_type);

        let mut b_name: BSTR = ptr::null_mut();
        let name = if get_name(elem.as_ptr(), &mut b_name) == S_OK {
            truncate_chars(&bstr_to_string_and_free(b_name), MAX_NODE_STRING_CHARS)
        } else {
            String::new()
        };

        let mut b_auto: BSTR = ptr::null_mut();
        let automation_id = if get_auto_id(elem.as_ptr(), &mut b_auto) == S_OK {
            truncate_chars(&bstr_to_string_and_free(b_auto), MAX_NODE_STRING_CHARS)
        } else {
            String::new()
        };

        let mut b_cls: BSTR = ptr::null_mut();
        let class_name = if get_class_name(elem.as_ptr(), &mut b_cls) == S_OK {
            truncate_chars(&bstr_to_string_and_free(b_cls), MAX_NODE_STRING_CHARS)
        } else {
            String::new()
        };

        let mut focused: BOOL = 0;
        let _ = get_focused(elem.as_ptr(), &mut focused);
        let mut enabled: BOOL = 1;
        let _ = get_enabled(elem.as_ptr(), &mut enabled);
        let mut offscreen: BOOL = 0;
        let _ = get_offscreen(elem.as_ptr(), &mut offscreen);

        let mut rect = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        let bounds = if get_rect(elem.as_ptr(), &mut rect) == S_OK {
            Some(UiBounds {
                x: rect.left,
                y: rect.top,
                w: rect.right.saturating_sub(rect.left),
                h: rect.bottom.saturating_sub(rect.top),
            })
        } else {
            None
        };

        let mut children = Vec::new();
        if depth < limits.max_depth && *node_count < limits.max_nodes && Instant::now() < deadline {
            let get_first_child: extern "system" fn(*mut c_void, *mut c_void, *mut *mut c_void) -> HRESULT =
                walker.vtbl_fn(4);
            let get_next_sibling: extern "system" fn(*mut c_void, *mut c_void, *mut *mut c_void) -> HRESULT =
                walker.vtbl_fn(6);

            let mut child_raw: *mut c_void = ptr::null_mut();
            if get_first_child(walker.as_ptr(), elem.as_ptr(), &mut child_raw) == S_OK
                && !child_raw.is_null()
            {
                let mut current = ComPtr(child_raw);
                loop {
                    if *node_count >= limits.max_nodes || Instant::now() >= deadline {
                        *truncated = true;
                        break;
                    }
                    if let Some(child_node) = Self::read_element_node(
                        &current,
                        walker,
                        depth + 1,
                        limits,
                        node_count,
                        truncated,
                        deadline,
                    ) {
                        children.push(child_node);
                    }
                    let mut next_raw: *mut c_void = ptr::null_mut();
                    let hr = get_next_sibling(walker.as_ptr(), current.as_ptr(), &mut next_raw);
                    if hr != S_OK || next_raw.is_null() {
                        break;
                    }
                    current = ComPtr(next_raw);
                }
            }
        } else if depth >= limits.max_depth {
            // Check if element has a child so `truncated` reflects depth cut accurately.
            let get_first_child: extern "system" fn(*mut c_void, *mut c_void, *mut *mut c_void) -> HRESULT =
                walker.vtbl_fn(4);
            let mut probe_raw: *mut c_void = ptr::null_mut();
            if get_first_child(walker.as_ptr(), elem.as_ptr(), &mut probe_raw) == S_OK
                && !probe_raw.is_null()
            {
                let _probe = ComPtr(probe_raw);
                *truncated = true;
            }
        }

        Some(UiNode {
            role: uia_control_type_role(ctrl_type).to_string(),
            name,
            class_name,
            automation_id,
            pid: (pid > 0).then_some(pid as u32),
            enabled: enabled != 0,
            focused: focused != 0,
            offscreen: offscreen != 0,
            bounds,
            children,
        })
    }
}

impl Drop for WindowsUiaProvider {
    fn drop(&mut self) {
        if self.com_initialized {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

fn send_type_text_via_win32(text: &str) -> Result<(), TypeTextSendError> {
    let events = encode_type_text_events(text);
    send_type_text_events(&events, MAX_SEND_INPUT_BATCH, |batch| {
        let mut inputs = Vec::with_capacity(batch.len());
        for &(ev, is_key_up) in batch {
            let (w_vk, w_scan, base_flags) = match ev {
                TypeTextEvent::UnicodeUnit(unit) => (0u16, unit, KEYEVENTF_UNICODE),
                TypeTextEvent::VirtualKey(vk) => (vk, 0u16, 0u32),
            };
            let dw_flags = base_flags | if is_key_up { KEYEVENTF_KEYUP } else { 0 };
            inputs.push(INPUT {
                input_type: INPUT_KEYBOARD,
                u: INPUT_UNION {
                    ki: KEYBDINPUT {
                        w_vk,
                        w_scan,
                        dw_flags,
                        time: 0,
                        dw_extra_info: 0,
                    },
                },
            });
        }
        let sent = unsafe {
            SendInput(
                inputs.len() as u32,
                inputs.as_ptr(),
                std::mem::size_of::<INPUT>() as i32,
            )
        };
        if sent == 0 {
            let err = unsafe { GetLastError() };
            return Err(format!("SendInput returned 0 (win32 error {err})"));
        }
        Ok(sent as usize)
    })
}

struct ClipboardGuard;
impl Drop for ClipboardGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseClipboard();
        }
    }
}

struct MessageWindowGuard(HWND);
impl MessageWindowGuard {
    fn create() -> Result<Self, SetClipboardError> {
        let class_name = to_wide_null("STATIC");
        let window_name = to_wide_null("");
        let hinst = unsafe { GetModuleHandleW(ptr::null()) };
        let hwnd = unsafe {
            CreateWindowExW(
                0,
                class_name.as_ptr(),
                window_name.as_ptr(),
                0,
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                ptr::null_mut(),
                hinst,
                ptr::null_mut(),
            )
        };
        if hwnd.is_null() {
            let err = unsafe { GetLastError() };
            return Err(SetClipboardError::Failed(format!(
                "CreateWindowExW(HWND_MESSAGE) failed (win32 error {err})"
            )));
        }
        Ok(Self(hwnd))
    }
}
impl Drop for MessageWindowGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = DestroyWindow(self.0);
            }
        }
    }
}

struct OwnedHGlobal(HANDLE);
impl OwnedHGlobal {
    fn release(&mut self) -> HANDLE {
        let h = self.0;
        self.0 = ptr::null_mut();
        h
    }
}
impl Drop for OwnedHGlobal {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = GlobalFree(self.0);
            }
        }
    }
}

fn allocate_clipboard_utf16_hglobal(text: &str) -> Result<OwnedHGlobal, SetClipboardError> {
    let utf16 = encode_clipboard_utf16_nul(text);
    let byte_len = utf16
        .len()
        .checked_mul(std::mem::size_of::<u16>())
        .ok_or_else(|| SetClipboardError::Failed("clipboard payload size overflow".to_string()))?;

    let hmem = unsafe { GlobalAlloc(GMEM_MOVEABLE, byte_len) };
    if hmem.is_null() {
        let err = unsafe { GetLastError() };
        return Err(SetClipboardError::Failed(format!(
            "GlobalAlloc failed (win32 error {err})"
        )));
    }
    let guard = OwnedHGlobal(hmem);

    let locked = unsafe { GlobalLock(guard.0) };
    if locked.is_null() {
        let err = unsafe { GetLastError() };
        return Err(SetClipboardError::Failed(format!(
            "GlobalLock failed (win32 error {err})"
        )));
    }
    unsafe {
        ptr::copy_nonoverlapping(utf16.as_ptr() as *const u8, locked as *mut u8, byte_len);
        let _ = GlobalUnlock(guard.0);
    }
    Ok(guard)
}

fn open_clipboard_with_retry(owner: HWND) -> Result<ClipboardGuard, SetClipboardError> {
    let mut last_err: DWORD = 0;
    for attempt in 0..CLIPBOARD_OPEN_MAX_ATTEMPTS {
        if unsafe { OpenClipboard(owner) } != FALSE {
            return Ok(ClipboardGuard);
        }
        last_err = unsafe { GetLastError() };
        if attempt + 1 < CLIPBOARD_OPEN_MAX_ATTEMPTS {
            std::thread::sleep(CLIPBOARD_OPEN_RETRY_DELAY);
        }
    }
    Err(SetClipboardError::Busy(format!(
        "OpenClipboard failed after {CLIPBOARD_OPEN_MAX_ATTEMPTS} attempts (win32 error {last_err})"
    )))
}

fn set_clipboard_text_with_owner(text: &str, owner: HWND) -> Result<(), SetClipboardError> {
    // Allocate and populate the payload BEFORE opening or emptying the clipboard so
    // allocation/lock failures never wipe the user's existing clipboard contents.
    let mut hmem = allocate_clipboard_utf16_hglobal(text)?;
    let _clip = open_clipboard_with_retry(owner)?;

    if unsafe { EmptyClipboard() } == FALSE {
        let err = unsafe { GetLastError() };
        return Err(SetClipboardError::Failed(format!(
            "EmptyClipboard failed (win32 error {err})"
        )));
    }

    let set_res = unsafe { SetClipboardData(CF_UNICODETEXT, hmem.0) };
    if set_res.is_null() {
        let err = unsafe { GetLastError() };
        // `hmem` drops and calls GlobalFree ONLY when SetClipboardData fails.
        return Err(SetClipboardError::Failed(format!(
            "SetClipboardData failed (win32 error {err})"
        )));
    }
    // Ownership transferred to Windows; prevent OwnedHGlobal from freeing it.
    let _ = hmem.release();
    Ok(())
}

fn set_clipboard_text_via_win32(text: &str) -> Result<(), SetClipboardError> {
    let owner = MessageWindowGuard::create()?;
    set_clipboard_text_with_owner(text, owner.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[link(name = "user32")]
    extern "system" {
        fn GetClipboardData(format: DWORD) -> HANDLE;
        fn IsClipboardFormatAvailable(format: DWORD) -> BOOL;
        fn CountClipboardFormats() -> i32;
        fn EnumClipboardFormats(format: DWORD) -> DWORD;
        fn GetClipboardOwner() -> HWND;
    }

    fn clipboard_formats_are_safe_to_restore(formats: &[DWORD]) -> bool {
        formats
            .iter()
            .all(|&fmt| matches!(fmt, CF_TEXT | CF_OEMTEXT | CF_UNICODETEXT | CF_LOCALE))
    }

    #[test]
    fn clipboard_format_guard_allows_only_empty_or_plain_text_formats() {
        assert!(clipboard_formats_are_safe_to_restore(&[]));
        assert!(clipboard_formats_are_safe_to_restore(&[
            CF_UNICODETEXT,
            CF_TEXT,
            CF_OEMTEXT,
            CF_LOCALE
        ]));
        assert!(!clipboard_formats_are_safe_to_restore(&[CF_UNICODETEXT, 2])); // CF_BITMAP
        assert!(!clipboard_formats_are_safe_to_restore(&[15])); // CF_HDROP
        assert!(!clipboard_formats_are_safe_to_restore(&[0xC123])); // registered HTML/custom
    }

    fn inspect_and_snapshot_plain_text_clipboard() -> Result<Option<Option<String>>, String> {
        if unsafe { CountClipboardFormats() } == 0 {
            return Ok(Some(None));
        }
        let owner = MessageWindowGuard::create().map_err(|e| format!("{e:?}"))?;
        let _clip = open_clipboard_with_retry(owner.0).map_err(|e| format!("{e:?}"))?;
        let mut formats = Vec::new();
        let mut fmt = 0u32;
        loop {
            fmt = unsafe { EnumClipboardFormats(fmt) };
            if fmt == 0 {
                break;
            }
            formats.push(fmt);
        }
        if !clipboard_formats_are_safe_to_restore(&formats) {
            return Ok(None);
        }
        if unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT) } == FALSE {
            return Ok(Some(None));
        }
        let hmem = unsafe { GetClipboardData(CF_UNICODETEXT) };
        if hmem.is_null() {
            return Err(format!(
                "GetClipboardData(CF_UNICODETEXT) failed: win32 error {}",
                unsafe { GetLastError() }
            ));
        }
        let locked = unsafe { GlobalLock(hmem) } as *const u16;
        if locked.is_null() {
            return Err(format!("GlobalLock failed: win32 error {}", unsafe {
                GetLastError()
            }));
        }
        let mut len = 0usize;
        unsafe {
            while *locked.add(len) != 0 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(locked, len);
            let s = String::from_utf16_lossy(slice);
            let _ = GlobalUnlock(hmem);
            Ok(Some(Some(s)))
        }
    }

    fn read_clipboard_utf16_text(owner: HWND) -> Result<Option<String>, String> {
        let _clip = open_clipboard_with_retry(owner).map_err(|e| format!("{e:?}"))?;
        if unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT) } == FALSE {
            return Ok(None);
        }
        let hmem = unsafe { GetClipboardData(CF_UNICODETEXT) };
        if hmem.is_null() {
            return Err(format!(
                "GetClipboardData(CF_UNICODETEXT) failed: win32 error {}",
                unsafe { GetLastError() }
            ));
        }
        let locked = unsafe { GlobalLock(hmem) } as *const u16;
        if locked.is_null() {
            return Err(format!("GlobalLock failed: win32 error {}", unsafe {
                GetLastError()
            }));
        }
        let mut len = 0usize;
        unsafe {
            while *locked.add(len) != 0 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(locked, len);
            let s = String::from_utf16_lossy(slice);
            let _ = GlobalUnlock(hmem);
            Ok(Some(s))
        }
    }

    struct ClipboardRestoreGuard(Option<String>);
    impl Drop for ClipboardRestoreGuard {
        fn drop(&mut self) {
            if let Some(prev) = self.0.take() {
                let _ = set_clipboard_text_via_win32(&prev);
            } else if let Ok(owner) = MessageWindowGuard::create() {
                if let Ok(_clip) = open_clipboard_with_retry(owner.0) {
                    unsafe {
                        let _ = EmptyClipboard();
                    }
                }
            }
        }
    }

    #[test]
    fn win32_set_clipboard_roundtrips_chinese_crlf_and_emoji_with_valid_owner() {
        let Some(original) =
            inspect_and_snapshot_plain_text_clipboard().expect("inspect clipboard safely")
        else {
            eprintln!("SKIP: clipboard contains non-text formats; refusing to clobber user data");
            return;
        };
        let _restore = ClipboardRestoreGuard(original);

        let owner = MessageWindowGuard::create().expect("create HWND_MESSAGE owner");
        let sample = "Hi中文测试！123\n第二行🎉";
        set_clipboard_text_with_owner(sample, owner.0).expect("set clipboard via win32");
        let recorded_owner = unsafe { GetClipboardOwner() };
        assert!(!recorded_owner.is_null(), "clipboard owner must be non-null");
        assert_eq!(recorded_owner, owner.0);

        let readback = read_clipboard_utf16_text(owner.0)
            .expect("readback clipboard")
            .expect("expected CF_UNICODETEXT");
        assert_eq!(readback, "Hi中文测试！123\r\n第二行🎉");
    }
}

impl UiTreeProvider for WindowsUiaProvider {
    fn runtime_info(&self) -> BridgeRuntimeInfo {
        runtime_info()
    }

    fn capabilities(&self) -> &'static [&'static str] {
        &[CAP_UI_TREE, CAP_TYPE_TEXT, CAP_SET_CLIPBOARD]
    }

    fn type_text(&self, text: &str) -> Result<(), TypeTextSendError> {
        send_type_text_via_win32(text)
    }

    fn set_clipboard(&self, text: &str) -> Result<(), SetClipboardError> {
        set_clipboard_text_via_win32(text)
    }

    fn capture_ui_tree(
        &self,
        limits: TreeLimits,
        scope: &str,
        budget: Duration,
    ) -> Result<UiTreeSnapshot, String> {
        let mut uia_raw: *mut c_void = ptr::null_mut();
        let hr = unsafe {
            CoCreateInstance(
                &CLSID_CUI_AUTOMATION,
                ptr::null_mut(),
                CLSCTX_INPROC_SERVER,
                &IID_IUI_AUTOMATION,
                &mut uia_raw,
            )
        };
        if hr != S_OK || uia_raw.is_null() {
            return Err(format!("CoCreateInstance(CUIAutomation) failed: 0x{hr:08X}"));
        }
        let uia = ComPtr(uia_raw);

        let mut walker_raw: *mut c_void = ptr::null_mut();
        let get_walker: extern "system" fn(*mut c_void, *mut *mut c_void) -> HRESULT =
            uia.vtbl_fn(14);
        let hr = get_walker(uia.as_ptr(), &mut walker_raw);
        if hr != S_OK || walker_raw.is_null() {
            return Err(format!("get_ControlViewWalker failed: 0x{hr:08X}"));
        }
        let walker = ComPtr(walker_raw);

        let fg_hwnd = unsafe { GetForegroundWindow() };
        let mut fg_pid: DWORD = 0;
        let mut fg_title: Option<String> = None;
        if !fg_hwnd.is_null() {
            unsafe {
                GetWindowThreadProcessId(fg_hwnd, &mut fg_pid);
                let mut tbuf = vec![0u16; 512];
                let tlen = GetWindowTextW(fg_hwnd, tbuf.as_mut_ptr(), tbuf.len() as i32);
                if tlen > 0 {
                    fg_title = Some(String::from_utf16_lossy(&tbuf[..tlen as usize]));
                }
            }
        }
        let fg_app = (fg_pid > 0)
            .then(|| query_process_exe_basename(fg_pid))
            .flatten();

        let mut root_raw: *mut c_void = ptr::null_mut();
        if scope == "foreground" && !fg_hwnd.is_null() {
            let from_hwnd: extern "system" fn(*mut c_void, HWND, *mut *mut c_void) -> HRESULT =
                uia.vtbl_fn(6);
            let _ = from_hwnd(uia.as_ptr(), fg_hwnd, &mut root_raw);
        }
        if root_raw.is_null() {
            let get_root: extern "system" fn(*mut c_void, *mut *mut c_void) -> HRESULT =
                uia.vtbl_fn(5);
            let hr = get_root(uia.as_ptr(), &mut root_raw);
            if hr != S_OK || root_raw.is_null() {
                return Err(format!("GetRootElement failed: 0x{hr:08X}"));
            }
        }
        let root_elem = ComPtr(root_raw);
        let deadline = Instant::now() + budget;
        let mut node_count = 0usize;
        let mut truncated = false;
        let tree = Self::read_element_node(
            &root_elem,
            &walker,
            0,
            limits,
            &mut node_count,
            &mut truncated,
            deadline,
        )
        .ok_or_else(|| "UIA root capture exceeded budget".to_string())?;

        Ok(UiTreeSnapshot {
            app: fg_app,
            window_title: fg_title,
            pid: (fg_pid > 0).then_some(fg_pid),
            tree,
            truncated,
        })
    }
}

pub fn signal_stop_event() {
    let name = to_wide_null(STOP_EVENT_NAME);
    let h = unsafe { OpenEventW(EVENT_MODIFY_STATE, FALSE, name.as_ptr()) };
    if !h.is_null() {
        let _guard = OwnedHandle(h);
        unsafe {
            let _ = SetEvent(h);
        }
    }
}

fn should_stop(stop_event: HANDLE) -> bool {
    if stop_event.is_null() {
        return false;
    }
    unsafe { WaitForSingleObject(stop_event, 0) == WAIT_OBJECT_0 }
}

/// Runs the resilient USB CDC-ACM serial bridge loop with single-instance protection and
/// automatic COM hotplug/reopen recovery.
pub fn run_serial_loop(explicit_port: Option<&str>, vid: u16, pid: u16) -> Result<(), String> {
    let mutex_name = to_wide_null(SINGLE_INSTANCE_MUTEX_NAME);
    let mutex = unsafe { CreateMutexW(ptr::null(), FALSE, mutex_name.as_ptr()) };
    if mutex.is_null() {
        return Err("CreateMutexW failed".to_string());
    }
    let already_exists = unsafe { GetLastError() == ERROR_ALREADY_EXISTS };
    let _mutex_guard = OwnedHandle(mutex);
    if already_exists {
        return Ok(());
    }

    let stop_name = to_wide_null(STOP_EVENT_NAME);
    let stop_event = unsafe { CreateEventW(ptr::null(), TRUE, FALSE, stop_name.as_ptr()) };
    let _stop_guard = OwnedHandle(stop_event);

    let provider = WindowsUiaProvider::new();
    let mut backoff = ReconnectBackoff::default();
    let mut read_buf = vec![0u8; 8192];

    while !should_stop(stop_event) {
        let port = explicit_port
            .map(ToOwned::to_owned)
            .or_else(|| discover_usb_serial_port(vid, pid));
        let Some(port) = port else {
            let delay = backoff.next_delay();
            if !stop_event.is_null() {
                unsafe {
                    let _ = WaitForSingleObject(stop_event, delay.as_millis() as DWORD);
                }
            } else {
                std::thread::sleep(delay);
            }
            continue;
        };

        let serial = match open_serial_port(&port) {
            Ok(h) => {
                backoff.reset();
                h
            }
            Err(_) => {
                let delay = backoff.next_delay();
                if !stop_event.is_null() {
                    unsafe {
                        let _ = WaitForSingleObject(stop_event, delay.as_millis() as DWORD);
                    }
                } else {
                    std::thread::sleep(delay);
                }
                continue;
            }
        };

        let mut decoder = LineFrameDecoder::new(MAX_FRAME_BYTES);
        while !should_stop(stop_event) {
            let mut n_read: DWORD = 0;
            let ok = unsafe {
                ReadFile(
                    serial.0,
                    read_buf.as_mut_ptr(),
                    read_buf.len() as DWORD,
                    &mut n_read,
                    ptr::null_mut(),
                )
            };
            if ok == FALSE {
                let err = unsafe { GetLastError() };
                if is_disconnect_error(err) {
                    break;
                }
                let mut comm_errs: DWORD = 0;
                let mut stat: COMSTAT = unsafe { std::mem::zeroed() };
                if unsafe { ClearCommError(serial.0, &mut comm_errs, &mut stat) } == FALSE {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
                continue;
            }
            if n_read == 0 {
                // Read timeout expired; verify the handle is still healthy so unplug recovers cleanly.
                let mut comm_errs: DWORD = 0;
                let mut stat: COMSTAT = unsafe { std::mem::zeroed() };
                if unsafe { ClearCommError(serial.0, &mut comm_errs, &mut stat) } == FALSE {
                    break;
                }
                continue;
            }
            let mut write_broken = false;
            for frame in decoder.push(&read_buf[..n_read as usize]) {
                let Ok(raw) = frame else {
                    continue;
                };
                if let Some(reply) = process_raw_frame(&raw, &provider) {
                    if write_all_serial(serial.0, &reply).is_err() {
                        write_broken = true;
                        break;
                    }
                }
            }
            if write_broken {
                break;
            }
        }
        // `serial` drops here, closing the stale COM handle before rescanning.
        if !should_stop(stop_event) {
            let delay = backoff.next_delay();
            if !stop_event.is_null() {
                unsafe {
                    let _ = WaitForSingleObject(stop_event, delay.as_millis() as DWORD);
                }
            } else {
                std::thread::sleep(delay);
            }
        }
    }
    Ok(())
}

