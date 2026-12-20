use super::ch9329::{discover_ch9329_client, Ch9329Client, CH9329_DEFAULT_BAUD};
use super::jetkvm_driver::JetKvmDriver;
use super::nanokvm_driver::NanoKvmDriver;
use super::driver::{
    KvmCapturedFrame, KvmConfig, KvmDiagnostics, KvmDriver, KvmHidCommand, KvmInputAction,
    KvmMsdRequest, KvmProbeResult, KvmSubsystemDiagnostic,
};
use super::hid::{char_to_hid_key, normalize_key_name};
use super::kvmd_driver::KvmdCompatDriver;
use super::msd::validate_msd_image_name;
use super::one_kvm_v2::{extract_msd_filename_from_url, resolve_usb_hid_key, scale_kvmd_abs_to_onekvm};
use super::v4l2_capture::{V4l2CaptureEngine, V4l2CapturePixelFormat};
use super::{
    KvmError, KVM_ATX_ACTION_POWER, KVM_ATX_ACTION_POWER_LONG, KVM_ATX_ACTION_RESET,
    KVM_ATX_ACTION_STATUS, KVM_BACKEND_V4L2_HID, KVM_DIAG_HINT_ATX_UNAVAILABLE,
    KVM_DIAG_HINT_CH9329_SERIAL_HID, KVM_DIAG_HINT_CONSTRAINED_ENCODER,
    KVM_DIAG_HINT_HID_DEVICE_MISSING, KVM_DIAG_HINT_NON_OTG_MSD,
    KVM_DIAG_HINT_WRONG_PORT_OR_NO_CAPTURE, KVM_DIAG_STATUS_OK, KVM_DIAG_STATUS_UNAVAILABLE,
    KVM_DIAG_STATUS_WARNING, KVM_ERROR_ATX_UNAVAILABLE, KVM_ERROR_CAPTURE_DEVICE_NOT_FOUND,
    KVM_ERROR_HID_UNAVAILABLE, KVM_ERROR_HTTP_ERROR, KVM_ERROR_INVALID_REQUEST,
    KVM_ERROR_INVALID_URL, KVM_ERROR_KVM_UNAVAILABLE, KVM_ERROR_MSD_BUSY,
    KVM_ERROR_MSD_NOT_FOUND, KVM_ERROR_MSD_UNAVAILABLE_NON_OTG, KVM_ERROR_SSRF_BLOCKED,
    KVM_ERROR_TIMEOUT, KVM_LIMIT_HID_REL_MAX, KVM_LIMIT_HID_REL_MIN, KVM_LIMIT_HID_WHEEL_MAX,
    KVM_LIMIT_HID_WHEEL_MIN, KVM_MOUSE_BUTTON_BACK, KVM_MOUSE_BUTTON_EXTRA,
    KVM_MOUSE_BUTTON_FORWARD, KVM_MOUSE_BUTTON_LEFT, KVM_MOUSE_BUTTON_MIDDLE,
    KVM_MOUSE_BUTTON_RIGHT, KVM_MSD_ACTION_BIND, KVM_MSD_ACTION_LIST, KVM_MSD_ACTION_MOUNT,
    KVM_MSD_ACTION_REMOVE, KVM_MSD_ACTION_STATUS, KVM_MSD_ACTION_UNMOUNT,
    KVM_MSD_ACTION_UPLOAD_URL, KVM_MSD_MODE_CDROM, KVM_MSD_MODE_FLASH,
};
use futures_util::future::BoxFuture;
use futures_util::StreamExt;
use reqwest::redirect::Policy;
use reqwest::Client;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Write;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, RwLock};
use std::time::Duration;
use tokio::sync::{mpsc, watch, Mutex};
use url::Url;

const DEFAULT_SYSFS_HIDG_ROOT: &str = "/sys/class/hidg";
const DEFAULT_SYSFS_GADGET_ROOT: &str = "/sys/kernel/config/usb_gadget";
const DEFAULT_SYSFS_UDC_ROOT: &str = "/sys/class/udc";
const DEFAULT_SYSFS_USB_ROLE_ROOT: &str = "/sys/class/usb_role";
const DEFAULT_DEV_ROOT: &str = "/dev";
const DEFAULT_MSD_DIR: &str = "/var/lib/imcodes/kvm-msd";
const MSD_MAX_REMOTE_DOWNLOAD_BYTES: u64 = 8 * 1024 * 1024 * 1024; // 8 GiB
const HID_WRITE_POLL_TIMEOUT_MS: i32 = 150;
const ATX_PULSE_SHORT_MS: u64 = 500;
const ATX_PULSE_LONG_MS: u64 = 5_000;
const ATX_GPIO_RECLAIM_MAX_WAIT_MS: u64 = 800;
const ATX_GPIO_RECLAIM_POLL_MS: u64 = 50;
#[cfg(target_os = "linux")]
const ATX_SYSTEMCTL_STOP_TIMEOUT: Duration = Duration::from_secs(2);
const COMPETING_KVM_GPIO_HOLDERS: &[&str] =
    &["one-kvm", "kvmd", "kvmd-main", "pikvm-kvmd", "blikvm"];

pub(crate) fn is_competing_kvm_gpio_holder(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return false;
    }
    let base = Path::new(trimmed)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(trimmed)
        .trim()
        .to_ascii_lowercase();
    COMPETING_KVM_GPIO_HOLDERS.contains(&base.as_str())
}

#[cfg(target_os = "linux")]
fn competing_kvm_systemd_unit(name: &str) -> Option<&'static str> {
    let base = Path::new(name.trim())
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(name.trim())
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "one-kvm" => Some("one-kvm.service"),
        "kvmd" | "kvmd-main" | "pikvm-kvmd" => Some("kvmd.service"),
        "blikvm" => Some("blikvm.service"),
        _ => None,
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) enum GpioOpenError {
    Busy(KvmError),
    Other(KvmError),
}

impl GpioOpenError {
    fn into_kvm_error(self) -> KvmError {
        match self {
            Self::Busy(e) | Self::Other(e) => e,
        }
    }
}

pub(crate) async fn open_gpiochip_line_with_reclaim<T, FOpen, FReclaim, FSleep, Fut>(
    device: &Path,
    line: u32,
    mut open_once: FOpen,
    mut reclaim: FReclaim,
    mut sleep_fn: FSleep,
) -> Result<T, KvmError>
where
    FOpen: FnMut() -> Result<T, GpioOpenError>,
    FReclaim: FnMut(&Path, u32) -> Vec<String>,
    FSleep: FnMut(Duration) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let first_err = match open_once() {
        Ok(guard) => return Ok(guard),
        Err(GpioOpenError::Other(err)) => return Err(err),
        Err(GpioOpenError::Busy(err)) => err,
    };

    let reclaimed = reclaim(device, line);
    if reclaimed.is_empty() {
        return Err(KvmError::new(
            KVM_ERROR_ATX_UNAVAILABLE,
            format!(
                "GPIO {} line {line} is busy (held by a non-reclaimable process): {}",
                device.display(),
                first_err.message
            ),
        ));
    }

    let max_attempts = (ATX_GPIO_RECLAIM_MAX_WAIT_MS / ATX_GPIO_RECLAIM_POLL_MS).max(1);
    let mut last_err = first_err;
    for _ in 0..max_attempts {
        sleep_fn(Duration::from_millis(ATX_GPIO_RECLAIM_POLL_MS)).await;
        match open_once() {
            Ok(guard) => {
                eprintln!(
                    "imcodes-edge: kvm atx reclaimed GPIO {} line {line} from competing process(es): {}",
                    device.display(),
                    reclaimed.join(", ")
                );
                return Ok(guard);
            }
            Err(GpioOpenError::Busy(err)) => {
                last_err = err;
            }
            Err(GpioOpenError::Other(err)) => return Err(err),
        }
    }

    Err(KvmError::new(
        KVM_ERROR_ATX_UNAVAILABLE,
        format!(
            "GPIO {} line {line} remained busy after reclaiming {}: {}",
            device.display(),
            reclaimed.join(", "),
            last_err.message
        ),
    ))
}

// Standard USB HID Boot Keyboard report descriptor (8-byte report: modifiers, reserved, 6 keycodes)
pub const BOOT_KEYBOARD_REPORT_DESC: &[u8] = &[
    0x05, 0x01, 0x09, 0x06, 0xA1, 0x01, 0x05, 0x07, 0x19, 0xE0, 0x29, 0xE7, 0x15, 0x00, 0x25, 0x01,
    0x75, 0x01, 0x95, 0x08, 0x81, 0x02, 0x95, 0x01, 0x75, 0x08, 0x81, 0x01, 0x95, 0x06, 0x75, 0x08,
    0x15, 0x00, 0x26, 0xFF, 0x00, 0x05, 0x07, 0x19, 0x00, 0x2A, 0xFF, 0x00, 0x81, 0x00, 0xC0,
];

// Standard 4-byte Relative Mouse report descriptor (buttons[5], pad[3], rel X, rel Y, rel wheel)
pub const REL_MOUSE_REPORT_DESC: &[u8] = &[
    0x05, 0x01, 0x09, 0x02, 0xA1, 0x01, 0x09, 0x01, 0xA1, 0x00, 0x05, 0x09, 0x19, 0x01, 0x29, 0x05,
    0x15, 0x00, 0x25, 0x01, 0x95, 0x05, 0x75, 0x01, 0x81, 0x02, 0x95, 0x01, 0x75, 0x03, 0x81, 0x01,
    0x05, 0x01, 0x09, 0x30, 0x09, 0x31, 0x15, 0x81, 0x25, 0x7F, 0x75, 0x08, 0x95, 0x02, 0x81, 0x06,
    0x09, 0x38, 0x15, 0x81, 0x25, 0x7F, 0x75, 0x08, 0x95, 0x01, 0x81, 0x06, 0xC0, 0xC0,
];

// Standard 6-byte Absolute Mouse report descriptor (buttons[5], pad[3], abs X 0..32767, abs Y 0..32767, rel wheel)
pub const ABS_MOUSE_REPORT_DESC: &[u8] = &[
    0x05, 0x01, 0x09, 0x02, 0xA1, 0x01, 0x09, 0x01, 0xA1, 0x00, 0x05, 0x09, 0x19, 0x01, 0x29, 0x05,
    0x15, 0x00, 0x25, 0x01, 0x95, 0x05, 0x75, 0x01, 0x81, 0x02, 0x95, 0x01, 0x75, 0x03, 0x81, 0x01,
    0x05, 0x01, 0x09, 0x30, 0x16, 0x00, 0x00, 0x26, 0xFF, 0x7F, 0x75, 0x10, 0x95, 0x01, 0x81, 0x02,
    0x09, 0x31, 0x16, 0x00, 0x00, 0x26, 0xFF, 0x7F, 0x75, 0x10, 0x95, 0x01, 0x81, 0x02, 0x09, 0x38,
    0x15, 0x81, 0x25, 0x7F, 0x75, 0x08, 0x95, 0x01, 0x81, 0x06, 0xC0, 0xC0,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HidGadgetKind {
    Keyboard,
    MouseRel,
    MouseAbs,
    ConsumerOrOther,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DiscoveredHidDevices {
    pub keyboard: Option<PathBuf>,
    pub mouse_rel: Option<PathBuf>,
    pub mouse_abs: Option<PathBuf>,
    pub msd_lun_dir: Option<PathBuf>,
    pub ui_serial_dev: Option<PathBuf>,
}

/// Endpoint budget model for USB composite gadgets on constrained UDCs (e.g. `dwc2` `EPs: 7`,
/// where `ep0` is control and `ep1..ep6` provide 6 bidirectional/shared slots).
pub const DEFAULT_UDC_EP_SLOTS: usize = 6;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GadgetEndpointPlan {
    pub include_keyboard: bool,
    pub include_mouse_rel: bool,
    pub include_mouse_abs: bool,
    pub include_msd: bool,
    pub include_acm: bool,
    pub include_gser: bool,
    pub used_ep_slots: usize,
    pub used_in_eps: usize,
    pub used_out_eps: usize,
    pub fits_budget: bool,
}

/// Reads non-zero `g_tx_fifo_size[1..15]` entries from Linux debugfs for `dwc2` UDCs when
/// available, so gadget planning never triggers `dwc2_hsotg_ep_enable: No suitable fifo found`.
pub fn detect_udc_tx_fifo_count(udc_name: &str) -> Option<usize> {
    let params_path = Path::new("/sys/kernel/debug/usb").join(udc_name).join("params");
    let raw = fs::read_to_string(params_path).ok()?;
    let count = raw
        .lines()
        .filter_map(|line| {
            let (k, v) = line.split_once(':')?;
            let k = k.trim();
            if !k.starts_with("g_tx_fifo_size[") || k == "g_tx_fifo_size[0]" {
                return None;
            }
            let size = v.trim().parse::<usize>().ok()?;
            (size > 0).then_some(size)
        })
        .count();
    (count > 0).then_some(count)
}

/// Plans USB ConfigFS gadget functions replacing unused `hid.usb3` (consumer control) with
/// CDC-ACM (`acm.usb0`, standard Windows `usbser.sys` `COMx`) when the endpoint budget permits,
/// or falling back to `gser.usb0` (`usb_f_serial`) if only 1 extra data EP pair fits.
pub fn plan_gadget_endpoints(
    include_keyboard: bool,
    include_mouse_rel: bool,
    include_mouse_abs: bool,
    include_msd: bool,
    enable_ui_serial: bool,
    max_ep_slots: usize,
) -> GadgetEndpointPlan {
    let mut keep_mouse_rel = include_mouse_rel;
    let msd_slots = usize::from(include_msd);

    // On 5-TX-FIFO dwc2 controllers (e.g. Amlogic c9040000.usb with g_tx_fifo_size[1..5]),
    // CDC-ACM needs 2 TX FIFOs (notify IN + bulk IN) and MSD needs 1 TX FIFO. When both MSD and
    // UI serial are enabled on a 5-slot budget, prefer absolute mouse over relative mouse so
    // keyboard + abs mouse + MSD + built-in Windows CDC-ACM serial all fit cleanly.
    if enable_ui_serial
        && max_ep_slots == 5
        && include_keyboard
        && include_mouse_rel
        && include_mouse_abs
        && include_msd
    {
        keep_mouse_rel = false;
    }

    let hid_count = usize::from(include_keyboard)
        + usize::from(keep_mouse_rel)
        + usize::from(include_mouse_abs);
    let base_slots = hid_count + msd_slots;
    let base_in = hid_count + msd_slots;
    let base_out = msd_slots;

    // CDC-ACM (`acm.usb0`) uses 1 interrupt IN + 1 bulk IN + 1 bulk OUT (2 EP/TX-FIFO slots on dwc2).
    // Generic serial (`gser.usb0`) uses 1 bulk IN + 1 bulk OUT (1 EP/TX-FIFO slot on dwc2).
    // Never bind serial when more than 3 HID devices are present (hid.usb3 must stay omitted).
    let (include_acm, include_gser, extra_slots, extra_in, extra_out) =
        if enable_ui_serial && hid_count <= 3 {
            if base_slots + 2 <= max_ep_slots {
                (true, false, 2, 2, 1)
            } else if base_slots + 1 <= max_ep_slots {
                (false, true, 1, 1, 1)
            } else {
                (false, false, 0, 0, 0)
            }
        } else {
            (false, false, 0, 0, 0)
        };

    let used_ep_slots = base_slots + extra_slots;
    GadgetEndpointPlan {
        include_keyboard,
        include_mouse_rel: keep_mouse_rel,
        include_mouse_abs,
        include_msd,
        include_acm,
        include_gser,
        used_ep_slots,
        used_in_eps: base_in + extra_in,
        used_out_eps: base_out + extra_out,
        fits_budget: used_ep_slots <= max_ep_slots,
    }
}

/// Discovers `/dev/ttyGS<n>` exported by a ConfigFS `acm.*` or `gser.*` serial function.
pub fn discover_ui_serial_device(
    usb_gadget_root: Option<&Path>,
    dev_root: &Path,
) -> Option<PathBuf> {
    if let Some(gadget_root) = usb_gadget_root {
        if let Ok(gadgets) = fs::read_dir(gadget_root) {
            let mut gadget_dirs: Vec<PathBuf> = gadgets
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            gadget_dirs.sort();
            for gdir in gadget_dirs {
                let funcs_dir = gdir.join("functions");
                if !funcs_dir.is_dir() {
                    continue;
                }
                if let Ok(funcs) = fs::read_dir(&funcs_dir) {
                    let mut names: Vec<(String, PathBuf)> = funcs
                        .flatten()
                        .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
                        .filter(|(n, _)| n.starts_with("acm.") || n.starts_with("gser."))
                        .collect();
                    names.sort_by(|a, b| a.0.cmp(&b.0));
                    for (_, fp) in names {
                        if let Some(port_num) = read_trimmed_file(&fp.join("port_num")) {
                            if let Ok(idx) = port_num.parse::<u32>() {
                                let cand = dev_root.join(format!("ttyGS{idx}"));
                                if cand.exists() {
                                    return Some(cand);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    let fallback = dev_root.join("ttyGS0");
    fallback.exists().then_some(fallback)
}

/// Classifies a USB HID gadget function from its HID Report Descriptor plus optional sysfs
/// `protocol`, `subclass`, and `report_length` attributes.
pub fn classify_hid_report_descriptor(
    report_desc: &[u8],
    proto: Option<u8>,
    _subclass: Option<u8>,
    report_len: Option<usize>,
) -> HidGadgetKind {
    // Consumer control (`Usage Page (Consumer)`) = 05 0C -> skip intentionally.
    if report_desc.windows(2).any(|w| w == [0x05, 0x0C]) && proto != Some(1) && proto != Some(2) {
        return HidGadgetKind::ConsumerOrOther;
    }

    // Walk short HID items looking at Generic Desktop top-level usage & axis Input flags.
    let mut usage_page: u16 = 0;
    let mut top_usage: Option<u16> = None;
    let mut pending_usages: Vec<u16> = Vec::new();
    let mut saw_rel_xy = false;
    let mut saw_abs_xy = false;
    let mut i = 0usize;
    while i < report_desc.len() {
        let prefix = report_desc[i];
        if prefix == 0xFE {
            // Long item
            let data_len = report_desc.get(i + 1).copied().unwrap_or(0) as usize;
            i = i.saturating_add(3 + data_len);
            continue;
        }
        let size_code = prefix & 0x03;
        let data_len = match size_code {
            0 => 0,
            1 => 1,
            2 => 2,
            _ => 4,
        };
        let item_type = (prefix >> 2) & 0x03;
        let item_tag = (prefix >> 4) & 0x0F;
        if i + 1 + data_len > report_desc.len() {
            break;
        }
        let data = &report_desc[i + 1..i + 1 + data_len];
        let val_u32 = match data_len {
            0 => 0,
            1 => u32::from(data[0]),
            2 => u32::from(u16::from_le_bytes([data[0], data[1]])),
            4 => u32::from_le_bytes([data[0], data[1], data[2], data[3]]),
            _ => 0,
        };
        match (item_type, item_tag) {
            (1, 0) => usage_page = val_u32 as u16, // Usage Page
            (2, 0) => pending_usages.push(val_u32 as u16), // Usage
            (0, 10) => {
                // Collection
                if top_usage.is_none() && usage_page == 0x01 {
                    if let Some(&u) = pending_usages.first() {
                        top_usage = Some(u);
                    }
                }
                pending_usages.clear();
            }
            (0, 8) => {
                // Input item: bit 2 = Relative (1) vs Absolute (0)
                if usage_page == 0x01 && (pending_usages.contains(&0x30) || pending_usages.contains(&0x31))
                {
                    if (val_u32 & 0x04) != 0 {
                        saw_rel_xy = true;
                    } else {
                        saw_abs_xy = true;
                    }
                }
                pending_usages.clear();
            }
            (0, 9) | (0, 11) | (0, 12) => {
                pending_usages.clear();
            }
            _ => {}
        }
        i += 1 + data_len;
    }

    if usage_page == 0x0C && top_usage.is_none() {
        return HidGadgetKind::ConsumerOrOther;
    }
    if top_usage == Some(0x06) || (proto == Some(1) && report_len.unwrap_or(8) >= 8) {
        return HidGadgetKind::Keyboard;
    }
    if top_usage == Some(0x02) || proto == Some(2) {
        if saw_abs_xy && !saw_rel_xy {
            return HidGadgetKind::MouseAbs;
        }
        if saw_rel_xy && !saw_abs_xy {
            return HidGadgetKind::MouseRel;
        }
        return match report_len {
            Some(len) if len >= 5 => HidGadgetKind::MouseAbs,
            Some(3 | 4) => HidGadgetKind::MouseRel,
            _ => HidGadgetKind::MouseRel,
        };
    }
    HidGadgetKind::ConsumerOrOther
}

fn read_trimmed_file(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok().map(|s| s.trim().to_string())
}

fn read_hid_sysfs_attrs(
    dir: &Path,
) -> Option<(Option<u8>, Option<u8>, Option<usize>, Vec<u8>)> {
    let report_desc = fs::read(dir.join("report_desc")).ok()?;
    let proto = read_trimmed_file(&dir.join("protocol")).and_then(|s| s.parse::<u8>().ok());
    let subclass = read_trimmed_file(&dir.join("subclass")).and_then(|s| s.parse::<u8>().ok());
    let report_len =
        read_trimmed_file(&dir.join("report_length")).and_then(|s| s.parse::<usize>().ok());
    Some((proto, subclass, report_len, report_desc))
}

/// Discovers `/dev/hidg*` roles and optional `mass_storage.usb0/lun.0` from Linux sysfs +
/// ConfigFS (`usb_gadget`), pairing major:minor `dev` numbers cleanly.
pub fn discover_hid_devices_from_sysfs(
    hidg_class_root: &Path,
    usb_gadget_root: Option<&Path>,
    dev_root: &Path,
) -> DiscoveredHidDevices {
    let mut out = DiscoveredHidDevices::default();
    let mut dev_meta_by_majmin: HashMap<String, (Option<u8>, Option<u8>, Option<usize>, Vec<u8>)> =
        HashMap::new();

    if let Some(gadget_root) = usb_gadget_root {
        if let Ok(gadgets) = fs::read_dir(gadget_root) {
            let mut gadget_dirs: Vec<PathBuf> = gadgets
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            gadget_dirs.sort();
            for gdir in gadget_dirs {
                let funcs_dir = gdir.join("functions");
                if !funcs_dir.is_dir() {
                    continue;
                }
                if out.msd_lun_dir.is_none() {
                    let lun0 = funcs_dir.join("mass_storage.usb0").join("lun.0");
                    if lun0.is_dir() && lun0.join("file").exists() {
                        out.msd_lun_dir = Some(lun0);
                    } else if let Ok(funcs) = fs::read_dir(&funcs_dir) {
                        for f in funcs.flatten() {
                            if f.file_name().to_string_lossy().starts_with("mass_storage.") {
                                let cand = f.path().join("lun.0");
                                if cand.is_dir() && cand.join("file").exists() {
                                    out.msd_lun_dir = Some(cand);
                                    break;
                                }
                            }
                        }
                    }
                }
                if let Ok(funcs) = fs::read_dir(&funcs_dir) {
                    for f in funcs.flatten() {
                        let fp = f.path();
                        if !f.file_name().to_string_lossy().starts_with("hid.") {
                            continue;
                        }
                        if let Some(dev_str) = read_trimmed_file(&fp.join("dev")) {
                            if let Some(attrs) = read_hid_sysfs_attrs(&fp) {
                                dev_meta_by_majmin.insert(dev_str, attrs);
                            }
                        }
                    }
                }
            }
        }
    }

    let Ok(entries) = fs::read_dir(hidg_class_root) else {
        return out;
    };
    let mut hidgs: Vec<(u32, String, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let idx = name.strip_prefix("hidg")?.parse::<u32>().ok()?;
            Some((idx, name, e.path()))
        })
        .collect();
    hidgs.sort_by_key(|(idx, _, _)| *idx);

    for (_idx, name, sys_path) in hidgs {
        let dev_node = dev_root.join(&name);
        if !dev_node.exists() {
            continue;
        }
        let attrs = read_hid_sysfs_attrs(&sys_path).or_else(|| {
            let majmin = read_trimmed_file(&sys_path.join("dev"))?;
            dev_meta_by_majmin.get(&majmin).cloned()
        });
        let Some((proto, subclass, report_len, desc)) = attrs else {
            continue;
        };
        match classify_hid_report_descriptor(&desc, proto, subclass, report_len) {
            HidGadgetKind::Keyboard => {
                if out.keyboard.is_none() {
                    out.keyboard = Some(dev_node);
                }
            }
            HidGadgetKind::MouseRel => {
                if out.mouse_rel.is_none() {
                    out.mouse_rel = Some(dev_node);
                }
            }
            HidGadgetKind::MouseAbs => {
                if out.mouse_abs.is_none() {
                    out.mouse_abs = Some(dev_node);
                }
            }
            HidGadgetKind::ConsumerOrOther => {}
        }
    }

    out.ui_serial_dev = discover_ui_serial_device(usb_gadget_root, dev_root);

    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GadgetBootstrapOutcome {
    Created,
    ExistingGadgetPreserved,
    NoUdc,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GadgetBootstrapOptions {
    pub enable_ui_serial: bool,
    pub max_ep_slots: usize,
}

impl Default for GadgetBootstrapOptions {
    fn default() -> Self {
        Self {
            enable_ui_serial: true,
            max_ep_slots: DEFAULT_UDC_EP_SLOTS,
        }
    }
}

/// Optionally creates a clean `imcodes-kvm` ConfigFS USB gadget (keyboard, rel mouse, abs mouse,
/// `mass_storage.usb0`, and optional `acm.usb0` / `gser.usb0` USB serial) when NO existing gadget
/// is present under `usb_gadget_root`. Never modifies or removes existing gadgets (such as `one-kvm`).
/// Intentionally omits `hid.usb3` consumer device to stay within constrained UDC endpoint budgets.
pub fn bootstrap_usb_gadget_if_missing(
    usb_gadget_root: &Path,
    udc_root: &Path,
    role_switch_root: Option<&Path>,
) -> std::io::Result<GadgetBootstrapOutcome> {
    bootstrap_usb_gadget_if_missing_with_options(
        usb_gadget_root,
        udc_root,
        role_switch_root,
        GadgetBootstrapOptions::default(),
    )
}

pub fn bootstrap_usb_gadget_if_missing_with_options(
    usb_gadget_root: &Path,
    udc_root: &Path,
    role_switch_root: Option<&Path>,
    options: GadgetBootstrapOptions,
) -> std::io::Result<GadgetBootstrapOutcome> {
    if usb_gadget_root.is_dir() {
        let has_existing = fs::read_dir(usb_gadget_root)?
            .flatten()
            .any(|e| e.path().is_dir());
        if has_existing {
            return Ok(GadgetBootstrapOutcome::ExistingGadgetPreserved);
        }
    }
    let udc_name = fs::read_dir(udc_root)
        .ok()
        .and_then(|rd| {
            let mut names: Vec<String> = rd
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| !n.is_empty())
                .collect();
            names.sort();
            names.into_iter().next()
        });
    let Some(udc_name) = udc_name else {
        return Ok(GadgetBootstrapOutcome::NoUdc);
    };

    if let Some(role_root) = role_switch_root {
        if let Ok(roles) = fs::read_dir(role_root) {
            for r in roles.flatten() {
                let role_file = r.path().join("role");
                if role_file.exists() {
                    if let Ok(cur) = fs::read_to_string(&role_file) {
                        if cur.trim() != "device" {
                            let _ = fs::write(&role_file, b"device");
                        }
                    }
                }
            }
        }
    }

    let gadget = usb_gadget_root.join("imcodes-kvm");
    fs::create_dir_all(gadget.join("strings/0x409"))?;
    fs::create_dir_all(gadget.join("configs/c.1/strings/0x409"))?;
    fs::write(gadget.join("idVendor"), b"0x1d6b")?;
    fs::write(gadget.join("idProduct"), b"0x0104")?;
    fs::write(gadget.join("bcdDevice"), b"0x0100")?;
    fs::write(gadget.join("bcdUSB"), b"0x0200")?;
    fs::write(gadget.join("strings/0x409/manufacturer"), b"IM.codes")?;
    fs::write(gadget.join("strings/0x409/product"), b"IM.codes USB KVM")?;
    fs::write(gadget.join("strings/0x409/serialnumber"), b"00000001")?;
    fs::write(gadget.join("configs/c.1/strings/0x409/configuration"), b"KVM")?;
    fs::write(gadget.join("configs/c.1/MaxPower"), b"250")?;

    let write_hid_fn = |name: &str, proto: &str, sub: &str, len: &str, desc: &[u8]| -> std::io::Result<()> {
        let f = gadget.join("functions").join(name);
        fs::create_dir_all(&f)?;
        fs::write(f.join("protocol"), proto)?;
        fs::write(f.join("subclass"), sub)?;
        fs::write(f.join("report_length"), len)?;
        fs::write(f.join("report_desc"), desc)?;
        let link = gadget.join("configs/c.1").join(name);
        if !link.exists() {
            #[cfg(unix)]
            std::os::unix::fs::symlink(&f, &link)?;
            #[cfg(not(unix))]
            fs::create_dir_all(&link)?;
        }
        Ok(())
    };

    let effective_ep_slots = detect_udc_tx_fifo_count(&udc_name)
        .map(|fifo| options.max_ep_slots.min(fifo))
        .unwrap_or(options.max_ep_slots);
    let plan = plan_gadget_endpoints(true, true, true, true, options.enable_ui_serial, effective_ep_slots);

    write_hid_fn("hid.usb0", "1", "1", "8", BOOT_KEYBOARD_REPORT_DESC)?;
    if plan.include_mouse_rel {
        write_hid_fn("hid.usb1", "2", "1", "4", REL_MOUSE_REPORT_DESC)?;
    }
    write_hid_fn("hid.usb2", "2", "0", "6", ABS_MOUSE_REPORT_DESC)?;

    let msd_fn = gadget.join("functions/mass_storage.usb0");
    fs::create_dir_all(msd_fn.join("lun.0"))?;
    let _ = fs::write(msd_fn.join("stall"), b"0");
    let _ = fs::write(msd_fn.join("lun.0/removable"), b"1");
    let _ = fs::write(msd_fn.join("lun.0/cdrom"), b"1");
    let _ = fs::write(msd_fn.join("lun.0/ro"), b"1");
    let msd_link = gadget.join("configs/c.1/mass_storage.usb0");
    if !msd_link.exists() {
        #[cfg(unix)]
        std::os::unix::fs::symlink(&msd_fn, &msd_link)?;
        #[cfg(not(unix))]
        fs::create_dir_all(&msd_link)?;
    }

    let serial_fn_name = if plan.include_acm {
        Some("acm.usb0")
    } else if plan.include_gser {
        Some("gser.usb0")
    } else {
        None
    };
    if let Some(fn_name) = serial_fn_name {
        let serial_fn = gadget.join("functions").join(fn_name);
        fs::create_dir_all(&serial_fn)?;
        let serial_link = gadget.join("configs/c.1").join(fn_name);
        if !serial_link.exists() {
            #[cfg(unix)]
            std::os::unix::fs::symlink(&serial_fn, &serial_link)?;
            #[cfg(not(unix))]
            fs::create_dir_all(&serial_link)?;
        }
    }

    fs::write(gadget.join("UDC"), udc_name.as_bytes())?;
    Ok(GadgetBootstrapOutcome::Created)
}

// ============================================================================
// Pure-Rust USB HID Report Encoding (shared & unit-tested across platforms)
// ============================================================================

/// Returns true for USB HID modifier usage codes `0xE0..=0xE7` and their modifier bit.
pub fn hid_modifier_bit_for_keycode(keycode: u8) -> Option<u8> {
    if (0xE0..=0xE7).contains(&keycode) {
        Some(1u8 << (keycode - 0xE0))
    } else {
        None
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct HidKeyboardState {
    pub modifiers: u8,
    pub keys: [u8; 6],
}

impl HidKeyboardState {
    pub fn apply(&mut self, keycode: u8, modifier_bit: u8, pressed: bool) -> [u8; 8] {
        if let Some(pure_mod_bit) = hid_modifier_bit_for_keycode(keycode) {
            if pressed {
                self.modifiers |= pure_mod_bit;
            } else {
                self.modifiers &= !pure_mod_bit;
            }
        } else if keycode != 0 {
            if pressed {
                self.modifiers |= modifier_bit;
                if !self.keys.contains(&keycode) {
                    if let Some(slot) = self.keys.iter_mut().find(|k| **k == 0) {
                        *slot = keycode;
                    }
                }
            } else {
                if modifier_bit != 0 {
                    self.modifiers &= !modifier_bit;
                }
                for slot in &mut self.keys {
                    if *slot == keycode {
                        *slot = 0;
                    }
                }
            }
        }
        self.to_report()
    }

    pub fn release_all(&mut self) -> [u8; 8] {
        self.modifiers = 0;
        self.keys = [0; 6];
        [0; 8]
    }

    pub fn to_report(&self) -> [u8; 8] {
        [
            self.modifiers,
            0,
            self.keys[0],
            self.keys[1],
            self.keys[2],
            self.keys[3],
            self.keys[4],
            self.keys[5],
        ]
    }
}

pub fn mouse_button_hid_bit(button: &str) -> Result<u8, KvmError> {
    match button.trim().to_ascii_lowercase().as_str() {
        KVM_MOUSE_BUTTON_LEFT | "primary" => Ok(0x01),
        KVM_MOUSE_BUTTON_RIGHT | "secondary" => Ok(0x02),
        KVM_MOUSE_BUTTON_MIDDLE => Ok(0x04),
        KVM_MOUSE_BUTTON_BACK => Ok(0x08),
        KVM_MOUSE_BUTTON_FORWARD => Ok(0x10),
        KVM_MOUSE_BUTTON_EXTRA => Ok(0x10),
        other => Err(KvmError::new(
            KVM_ERROR_INVALID_REQUEST,
            format!("Unsupported HID mouse button: {other}"),
        )),
    }
}

#[derive(Debug, Default, Clone)]
pub struct HidMouseState {
    pub buttons: u8,
    pub last_abs_x: i16,
    pub last_abs_y: i16,
}

pub fn encode_rel_mouse_report(buttons: u8, dx: i32, dy: i32, wheel: i32) -> [u8; 4] {
    let cx = dx.clamp(KVM_LIMIT_HID_REL_MIN, KVM_LIMIT_HID_REL_MAX) as i8;
    let cy = dy.clamp(KVM_LIMIT_HID_REL_MIN, KVM_LIMIT_HID_REL_MAX) as i8;
    let cw = wheel.clamp(KVM_LIMIT_HID_WHEEL_MIN, KVM_LIMIT_HID_WHEEL_MAX) as i8;
    [buttons & 0x1F, cx as u8, cy as u8, cw as u8]
}

pub fn encode_abs_mouse_report(buttons: u8, abs_x: i16, abs_y: i16, wheel: i32) -> [u8; 6] {
    let x = (abs_x.clamp(0, 32_767) as u16).to_le_bytes();
    let y = (abs_y.clamp(0, 32_767) as u16).to_le_bytes();
    let cw = wheel.clamp(KVM_LIMIT_HID_WHEEL_MIN, KVM_LIMIT_HID_WHEEL_MAX) as i8;
    [buttons & 0x1F, x[0], x[1], y[0], y[1], cw as u8]
}

// ============================================================================
// Direct USB HID Writer (nonblocking poll + UDC hot-plug / ESHUTDOWN recovery)
// ============================================================================

#[cfg(target_os = "linux")]
fn open_hidg_nonblock(path: &Path) -> Result<File, std::io::Error> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
}

#[cfg(target_os = "linux")]
fn poll_writable_fd(fd: std::os::fd::RawFd, timeout_ms: i32) -> Result<bool, std::io::Error> {
    let mut pfd = libc::pollfd {
        fd,
        events: libc::POLLOUT,
        revents: 0,
    };
    loop {
        let rc = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
        if rc > 0 {
            if (pfd.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL)) != 0 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "HID gadget fd POLLERR/POLLHUP",
                ));
            }
            return Ok((pfd.revents & libc::POLLOUT) != 0);
        }
        if rc == 0 {
            return Ok(false);
        }
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        return Err(err);
    }
}

fn any_udc_state(udc_root: &Path) -> Option<String> {
    let rd = fs::read_dir(udc_root).ok()?;
    for entry in rd.flatten() {
        if let Some(st) = read_trimmed_file(&entry.path().join("state")) {
            return Some(st);
        }
    }
    None
}

#[derive(Default)]
struct HidEndpointHandle {
    path: Option<PathBuf>,
    file: Option<File>,
}

impl HidEndpointHandle {
    fn set_path(&mut self, path: Option<PathBuf>) {
        if self.path != path {
            self.path = path;
            self.file = None;
        }
    }

    fn clear_fd(&mut self) {
        self.file = None;
    }

    #[cfg(target_os = "linux")]
    fn write_report(&mut self, report: &[u8]) -> Result<(), KvmError> {
        use std::os::fd::AsRawFd;
        let path = self.path.clone().ok_or_else(|| {
            KvmError::new(KVM_ERROR_HID_UNAVAILABLE, "HID gadget device not present")
        })?;

        for attempt in 0..2 {
            if self.file.is_none() {
                match open_hidg_nonblock(&path) {
                    Ok(f) => self.file = Some(f),
                    Err(e) => {
                        return Err(KvmError::new(
                            KVM_ERROR_HID_UNAVAILABLE,
                            format!("Failed to open {}: {e}", path.display()),
                        ));
                    }
                }
            }
            let Some(f) = self.file.as_mut() else {
                unreachable!();
            };
            match poll_writable_fd(f.as_raw_fd(), HID_WRITE_POLL_TIMEOUT_MS) {
                Ok(false) => {
                    // Timeout waiting for USB host to consume prior report -> reset fd & fail cleanly
                    self.file = None;
                    let udc = any_udc_state(Path::new(DEFAULT_SYSFS_UDC_ROOT))
                        .unwrap_or_else(|| "unknown".to_string());
                    return Err(KvmError::new(
                        KVM_ERROR_HID_UNAVAILABLE,
                        format!("USB HID write timed out (UDC state={udc})"),
                    ));
                }
                Ok(true) => match f.write(report) {
                    Ok(n) if n == report.len() => return Ok(()),
                    Ok(n) => {
                        self.file = None;
                        return Err(KvmError::new(
                            KVM_ERROR_HID_UNAVAILABLE,
                            format!("Short HID report write ({n}/{})", report.len()),
                        ));
                    }
                    Err(e) => {
                        let errno = e.raw_os_error();
                        self.file = None;
                        let is_transient_disconnect = matches!(
                            errno,
                            Some(libc::ESHUTDOWN | libc::ENOTCONN | libc::EPIPE | libc::ENXIO | libc::EAGAIN)
                        );
                        if attempt == 0
                            && is_transient_disconnect
                            && any_udc_state(Path::new(DEFAULT_SYSFS_UDC_ROOT)).as_deref()
                                == Some("configured")
                        {
                            // UDC already recovered to configured — reopen fresh fd and retry once.
                            continue;
                        }
                        let udc = any_udc_state(Path::new(DEFAULT_SYSFS_UDC_ROOT))
                            .unwrap_or_else(|| "unknown".to_string());
                        return Err(KvmError::new(
                            KVM_ERROR_HID_UNAVAILABLE,
                            format!("HID write failed on {} ({e}; UDC={udc})", path.display()),
                        ));
                    }
                },
                Err(e) => {
                    self.file = None;
                    if attempt == 0
                        && any_udc_state(Path::new(DEFAULT_SYSFS_UDC_ROOT)).as_deref()
                            == Some("configured")
                    {
                        continue;
                    }
                    return Err(KvmError::new(
                        KVM_ERROR_HID_UNAVAILABLE,
                        format!("HID poll failed on {}: {e}", path.display()),
                    ));
                }
            }
        }
        Err(KvmError::new(
            KVM_ERROR_HID_UNAVAILABLE,
            "HID report write exhausted retries",
        ))
    }

    #[cfg(not(target_os = "linux"))]
    fn write_report(&mut self, _report: &[u8]) -> Result<(), KvmError> {
        Err(KvmError::new(
            KVM_ERROR_HID_UNAVAILABLE,
            "USB HID gadget writes are only supported on Linux",
        ))
    }
}

#[derive(Default)]
struct DirectHidController {
    kbd: HidEndpointHandle,
    rel: HidEndpointHandle,
    abs: HidEndpointHandle,
    ch9329: Option<(PathBuf, Ch9329Client)>,
    kbd_state: HidKeyboardState,
    mouse_state: HidMouseState,
}

impl DirectHidController {
    fn sync_paths(&mut self, devs: &DiscoveredHidDevices) {
        self.kbd.set_path(devs.keyboard.clone());
        self.rel.set_path(devs.mouse_rel.clone());
        self.abs.set_path(devs.mouse_abs.clone());
        if self.has_hidg_endpoints() && self.ch9329.is_some() {
            self.ch9329 = None;
        }
    }

    fn has_hidg_endpoints(&self) -> bool {
        self.kbd.path.is_some() || self.rel.path.is_some() || self.abs.path.is_some()
    }

    fn ch9329_path(&self) -> Option<PathBuf> {
        self.ch9329.as_ref().map(|(p, _)| p.clone())
    }

    fn send_cmd_via_ch9329(&mut self, cmd: KvmHidCommand) -> Result<(), KvmError> {
        let Some((_, ref client)) = self.ch9329 else {
            return Err(KvmError::new(
                KVM_ERROR_HID_UNAVAILABLE,
                "No USB HID gadget or CH9329 serial HID device available",
            ));
        };
        match cmd {
            KvmHidCommand::MouseMoveAbs { x, y } => {
                let sx = scale_kvmd_abs_to_onekvm(x);
                let sy = scale_kvmd_abs_to_onekvm(y);
                self.mouse_state.last_abs_x = sx;
                self.mouse_state.last_abs_y = sy;
                client.send_abs_mouse(self.mouse_state.buttons, sx, sy, 0)
            }
            KvmHidCommand::MouseMoveRel { dx, dy } => {
                client.send_rel_mouse(self.mouse_state.buttons, dx, dy, 0)
            }
            KvmHidCommand::MouseButton { button, action } => {
                let bit = mouse_button_hid_bit(&button)?;
                match action {
                    KvmInputAction::Pressed => {
                        self.mouse_state.buttons |= bit;
                        client.send_abs_mouse(
                            self.mouse_state.buttons,
                            self.mouse_state.last_abs_x,
                            self.mouse_state.last_abs_y,
                            0,
                        )
                    }
                    KvmInputAction::Released => {
                        self.mouse_state.buttons &= !bit;
                        client.send_abs_mouse(
                            self.mouse_state.buttons,
                            self.mouse_state.last_abs_x,
                            self.mouse_state.last_abs_y,
                            0,
                        )
                    }
                    KvmInputAction::Click => {
                        self.mouse_state.buttons |= bit;
                        let press_res = client.send_abs_mouse(
                            self.mouse_state.buttons,
                            self.mouse_state.last_abs_x,
                            self.mouse_state.last_abs_y,
                            0,
                        );
                        if press_res.is_err() {
                            self.mouse_state.buttons &= !bit;
                            return press_res;
                        }
                        std::thread::sleep(Duration::from_millis(12));
                        self.mouse_state.buttons &= !bit;
                        client.send_abs_mouse(
                            self.mouse_state.buttons,
                            self.mouse_state.last_abs_x,
                            self.mouse_state.last_abs_y,
                            0,
                        )
                    }
                }
            }
            KvmHidCommand::MouseWheel { delta_x: _, delta_y } => client.send_abs_mouse(
                self.mouse_state.buttons,
                self.mouse_state.last_abs_x,
                self.mouse_state.last_abs_y,
                delta_y,
            ),
            KvmHidCommand::Key { key, action } => {
                let (keycode, mod_bit) = resolve_usb_hid_key(&key)?;
                match action {
                    KvmInputAction::Pressed => {
                        let rep = self.kbd_state.apply(keycode, mod_bit, true);
                        if let Err(e) = client.send_keyboard_report(rep) {
                            self.kbd_state.apply(keycode, mod_bit, false);
                            return Err(e);
                        }
                        Ok(())
                    }
                    KvmInputAction::Released => {
                        let rep = self.kbd_state.apply(keycode, mod_bit, false);
                        client.send_keyboard_report(rep)
                    }
                    KvmInputAction::Click => {
                        let down = self.kbd_state.apply(keycode, mod_bit, true);
                        if let Err(e) = client.send_keyboard_report(down) {
                            self.kbd_state.apply(keycode, mod_bit, false);
                            return Err(e);
                        }
                        std::thread::sleep(Duration::from_millis(12));
                        let up = self.kbd_state.apply(keycode, mod_bit, false);
                        client.send_keyboard_report(up)
                    }
                }
            }
            KvmHidCommand::TypeText { text } => {
                for ch in text.chars() {
                    let Some((key_name, need_shift)) = char_to_hid_key(ch) else {
                        continue;
                    };
                    let norm = normalize_key_name(key_name);
                    let (keycode, mod_bit) = resolve_usb_hid_key(&norm)?;
                    let eff_mod = if need_shift { mod_bit | 0x02 } else { mod_bit };
                    let down = self.kbd_state.apply(keycode, eff_mod, true);
                    if let Err(e) = client.send_keyboard_report(down) {
                        self.kbd_state.apply(keycode, eff_mod, false);
                        return Err(e);
                    }
                    std::thread::sleep(Duration::from_millis(8));
                    let up = self.kbd_state.apply(keycode, eff_mod, false);
                    client.send_keyboard_report(up)?;
                }
                Ok(())
            }
        }
    }

    fn send_cmd(&mut self, cmd: KvmHidCommand) -> Result<(), KvmError> {
        if !self.has_hidg_endpoints() && self.ch9329.is_some() {
            return self.send_cmd_via_ch9329(cmd);
        }
        match cmd {
            KvmHidCommand::MouseMoveAbs { x, y } => {
                let sx = scale_kvmd_abs_to_onekvm(x);
                let sy = scale_kvmd_abs_to_onekvm(y);
                self.mouse_state.last_abs_x = sx;
                self.mouse_state.last_abs_y = sy;
                let report = encode_abs_mouse_report(self.mouse_state.buttons, sx, sy, 0);
                self.abs.write_report(&report)
            }
            KvmHidCommand::MouseMoveRel { dx, dy } => {
                let report = encode_rel_mouse_report(self.mouse_state.buttons, dx, dy, 0);
                self.rel.write_report(&report)
            }
            KvmHidCommand::MouseButton { button, action } => {
                let bit = mouse_button_hid_bit(&button)?;
                let mut send_state = |pressed: bool| -> Result<(), KvmError> {
                    if pressed {
                        self.mouse_state.buttons |= bit;
                    } else {
                        self.mouse_state.buttons &= !bit;
                    }
                    if self.abs.path.is_some() {
                        let rep = encode_abs_mouse_report(
                            self.mouse_state.buttons,
                            self.mouse_state.last_abs_x,
                            self.mouse_state.last_abs_y,
                            0,
                        );
                        self.abs.write_report(&rep)
                    } else {
                        let rep = encode_rel_mouse_report(self.mouse_state.buttons, 0, 0, 0);
                        self.rel.write_report(&rep)
                    }
                };
                match action {
                    KvmInputAction::Pressed => send_state(true),
                    KvmInputAction::Released => send_state(false),
                    KvmInputAction::Click => {
                        send_state(true)?;
                        std::thread::sleep(Duration::from_millis(12));
                        send_state(false)
                    }
                }
            }
            KvmHidCommand::MouseWheel { delta_x: _, delta_y } => {
                if self.rel.path.is_some() {
                    let rep = encode_rel_mouse_report(self.mouse_state.buttons, 0, 0, delta_y);
                    self.rel.write_report(&rep)
                } else {
                    let rep = encode_abs_mouse_report(
                        self.mouse_state.buttons,
                        self.mouse_state.last_abs_x,
                        self.mouse_state.last_abs_y,
                        delta_y,
                    );
                    self.abs.write_report(&rep)
                }
            }
            KvmHidCommand::Key { key, action } => {
                let (keycode, mod_bit) = resolve_usb_hid_key(&key)?;
                match action {
                    KvmInputAction::Pressed => {
                        let rep = self.kbd_state.apply(keycode, mod_bit, true);
                        if let Err(e) = self.kbd.write_report(&rep) {
                            self.kbd_state.apply(keycode, mod_bit, false);
                            return Err(e);
                        }
                        Ok(())
                    }
                    KvmInputAction::Released => {
                        let rep = self.kbd_state.apply(keycode, mod_bit, false);
                        self.kbd.write_report(&rep)
                    }
                    KvmInputAction::Click => {
                        let down = self.kbd_state.apply(keycode, mod_bit, true);
                        if let Err(e) = self.kbd.write_report(&down) {
                            self.kbd_state.apply(keycode, mod_bit, false);
                            return Err(e);
                        }
                        std::thread::sleep(Duration::from_millis(12));
                        let up = self.kbd_state.apply(keycode, mod_bit, false);
                        self.kbd.write_report(&up)
                    }
                }
            }
            KvmHidCommand::TypeText { text } => {
                for ch in text.chars() {
                    let Some((key_name, need_shift)) = char_to_hid_key(ch) else {
                        continue;
                    };
                    let norm = normalize_key_name(key_name);
                    let (keycode, mod_bit) = resolve_usb_hid_key(&norm)?;
                    let eff_mod = if need_shift { mod_bit | 0x02 } else { mod_bit };
                    let down = self.kbd_state.apply(keycode, eff_mod, true);
                    self.kbd.write_report(&down)?;
                    std::thread::sleep(Duration::from_millis(8));
                    let up = self.kbd_state.apply(keycode, eff_mod, false);
                    self.kbd.write_report(&up)?;
                }
                Ok(())
            }
        }
    }

    fn reset_handles(&mut self) {
        self.kbd.clear_fd();
        self.rel.clear_fd();
        self.abs.clear_fd();
        if let Some((_, client)) = self.ch9329.take() {
            // Transport failed or disconnected: clear cached key/button state and close without hanging.
            self.kbd_state.release_all();
            self.mouse_state.buttons = 0;
            client.close_without_release();
        }
    }
}

// ============================================================================
// Direct ConfigFS MSD & ATX Helpers (unit-testable with scoped roots)
// ============================================================================

pub fn is_ssrf_safe_msd_ip(ip: IpAddr, allow_non_loopback: bool) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            if v4.is_loopback() || v4.is_link_local() || v4.is_unspecified() || v4.is_multicast() {
                return false;
            }
            if v4.is_private() && !allow_non_loopback {
                return false;
            }
            true
        }
        IpAddr::V6(v6) => {
            if v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || v6.is_unicast_link_local()
            {
                return false;
            }
            if v6.is_unique_local() && !allow_non_loopback {
                return false;
            }
            true
        }
    }
}

pub async fn validate_msd_download_url(
    raw: &str,
    allow_non_loopback: bool,
    allowed_hosts: &[String],
) -> Result<Url, KvmError> {
    let parsed = Url::parse(raw.trim())
        .map_err(|_| KvmError::new(KVM_ERROR_INVALID_URL, "Malformed MSD remote image URL"))?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(KvmError::new(
            KVM_ERROR_INVALID_URL,
            "Only http:// or https:// URLs are supported for direct MSD pull",
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(KvmError::new(
            KVM_ERROR_INVALID_URL,
            "MSD URL must not embed credentials",
        ));
    }
    let Some(host) = parsed.host_str() else {
        return Err(KvmError::new(KVM_ERROR_INVALID_URL, "MSD URL missing host"));
    };
    let host_lc = host.trim_matches(['[', ']']).to_ascii_lowercase();
    if host_lc == "localhost" {
        return Err(KvmError::new(
            KVM_ERROR_SSRF_BLOCKED,
            "Loopback MSD download host blocked by SSRF policy",
        ));
    }
    let allowlisted = allowed_hosts.iter().any(|h| h == &host_lc);
    if let Ok(ip) = host_lc.parse::<IpAddr>() {
        if !allowlisted && !is_ssrf_safe_msd_ip(ip, allow_non_loopback) {
            return Err(KvmError::new(
                KVM_ERROR_SSRF_BLOCKED,
                "MSD remote image IP blocked by SSRF policy",
            ));
        }
        return Ok(parsed);
    }
    let port = parsed.port_or_known_default().unwrap_or(80);
    let addrs = tokio::net::lookup_host((host_lc.as_str(), port))
        .await
        .map_err(|e| {
            KvmError::new(
                KVM_ERROR_HTTP_ERROR,
                format!("DNS resolution failed for MSD URL host: {e}"),
            )
        })?;
    let mut resolved = 0usize;
    for addr in addrs {
        resolved += 1;
        if !allowlisted && !is_ssrf_safe_msd_ip(addr.ip(), allow_non_loopback) {
            return Err(KvmError::new(
                KVM_ERROR_SSRF_BLOCKED,
                "MSD remote image resolved to blocked IP",
            ));
        }
    }
    if resolved == 0 {
        return Err(KvmError::new(
            KVM_ERROR_HTTP_ERROR,
            "MSD remote image host resolved to no addresses",
        ));
    }
    Ok(parsed)
}

#[cfg(unix)]
fn query_storage_space(path: &Path) -> Option<(u64, u64)> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let mut target = path;
    while !target.exists() {
        target = target.parent()?;
    }
    let c_path = CString::new(target.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if rc != 0 {
        return None;
    }
    let frsize = if stat.f_frsize > 0 {
        stat.f_frsize as u64
    } else {
        stat.f_bsize as u64
    };
    let total = (stat.f_blocks as u64).saturating_mul(frsize);
    let avail = (stat.f_bavail as u64).saturating_mul(frsize);
    Some((avail, total))
}

fn is_lun_file_cleared(lun_file: &Path) -> bool {
    read_trimmed_file(lun_file).is_none_or(|s| s.is_empty())
}

fn eject_direct_msd_lun(lun_dir: &Path) -> Result<(), KvmError> {
    let lun_file = lun_dir.join("file");
    let forced = lun_dir.join("forced_eject");

    // On Linux configfs (f_mass_storage), a 0-byte write (b"") is a silent no-op that never
    // invokes fsg_store_file. Writing a single newline (b"\n") triggers kernel ejection while
    // leaving trimmed file contents empty on regular test files as well.
    let first_err = fs::write(&lun_file, b"\n").err();
    if first_err.is_none() && is_lun_file_cleared(&lun_file) {
        return Ok(());
    }

    let mut last_err = first_err;
    let has_forced = forced.exists();
    for attempt in 0..3 {
        if has_forced {
            let _ = fs::write(&forced, b"1\n");
        }
        last_err = fs::write(&lun_file, b"\n").err();
        if last_err.is_none() && is_lun_file_cleared(&lun_file) {
            return Ok(());
        }
        if attempt < 2 {
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    if let Some(cur) = read_trimmed_file(&lun_file).filter(|s| !s.is_empty()) {
        return Err(KvmError::new(
            KVM_ERROR_MSD_BUSY,
            match last_err {
                Some(e) => format!("Failed to eject MSD LUN (still mounted: {cur}): {e}"),
                None => format!("Failed to eject MSD LUN: backing file still mounted ({cur})"),
            },
        ));
    }
    if let Some(e) = last_err {
        let code = if e.raw_os_error() == Some(16 /* EBUSY */) {
            KVM_ERROR_MSD_BUSY
        } else {
            KVM_ERROR_KVM_UNAVAILABLE
        };
        return Err(KvmError::new(code, format!("Failed to unmount MSD LUN: {e}")));
    }
    Ok(())
}

pub fn read_direct_msd_state(lun_dir: Option<&Path>, images_dir: &Path) -> Value {
    let available = lun_dir.is_some_and(|d| d.join("file").exists());
    let file_str = lun_dir
        .and_then(|d| read_trimmed_file(&d.join("file")))
        .filter(|s| !s.is_empty());
    let cdrom = lun_dir
        .and_then(|d| read_trimmed_file(&d.join("cdrom")))
        .map(|s| s != "0")
        .unwrap_or(true);
    let mode = if cdrom {
        KVM_MSD_MODE_CDROM
    } else {
        KVM_MSD_MODE_FLASH
    };
    let active_image = file_str
        .as_deref()
        .and_then(|p| Path::new(p).file_name())
        .map(|n| Value::String(n.to_string_lossy().into_owned()))
        .unwrap_or(Value::Null);
    let connected = file_str.is_some();

    let mut images = Vec::new();
    if let Ok(rd) = fs::read_dir(images_dir) {
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name.ends_with(".part") {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    images.push(json!({
                        "name": name,
                        "size": meta.len(),
                        "complete": true,
                    }));
                }
            }
        }
    }

    let mut storage = serde_json::Map::new();
    storage.insert(
        "path".to_string(),
        Value::String(images_dir.display().to_string()),
    );
    #[cfg(unix)]
    if let Some((free, size)) = query_storage_space(images_dir) {
        storage.insert("free".to_string(), json!(free));
        storage.insert("size".to_string(), json!(size));
    }

    json!({
        "enabled": available,
        "available": available,
        "connected": connected,
        "image": active_image,
        "cdrom": cdrom,
        "mode": mode,
        "drive": {
            "connected": connected,
            "image": active_image,
            "cdrom": cdrom,
            "mode": mode,
        },
        "images": images,
        "storage": Value::Object(storage),
    })
}

pub fn handle_direct_msd_fs_action(
    lun_dir: &Path,
    images_dir: &Path,
    req: &KvmMsdRequest,
) -> Result<Value, KvmError> {
    if !lun_dir.join("file").exists() {
        return Err(KvmError::new(
            KVM_ERROR_MSD_UNAVAILABLE_NON_OTG,
            "USB ConfigFS mass_storage LUN is unavailable",
        ));
    }
    fs::create_dir_all(images_dir).map_err(|e| {
        KvmError::new(
            KVM_ERROR_KVM_UNAVAILABLE,
            format!("Failed to create MSD images dir: {e}"),
        )
    })?;

    match req.action.as_str() {
        KVM_MSD_ACTION_STATUS | KVM_MSD_ACTION_LIST => {
            Ok(read_direct_msd_state(Some(lun_dir), images_dir))
        }
        KVM_MSD_ACTION_MOUNT => {
            let name = req.image.as_deref().ok_or_else(|| {
                KvmError::new(KVM_ERROR_INVALID_REQUEST, "MSD image name is required")
            })?;
            validate_msd_image_name(name)?;
            let img_path = images_dir.join(name);
            if !img_path.is_file() {
                return Err(KvmError::new(
                    KVM_ERROR_MSD_NOT_FOUND,
                    format!("MSD image '{name}' not found"),
                ));
            }
            // Must clear current image before swapping LUN mode/backing file cleanly.
            let currently_mounted = read_trimmed_file(&lun_dir.join("file")).unwrap_or_default();
            if !currently_mounted.is_empty() {
                eject_direct_msd_lun(lun_dir)?;
            }
            let cdrom = req.mode.as_deref() != Some(KVM_MSD_MODE_FLASH);
            let _ = fs::write(lun_dir.join("cdrom"), if cdrom { b"1" } else { b"0" });
            let _ = fs::write(lun_dir.join("ro"), if cdrom { b"1" } else { b"0" });
            let canonical = img_path
                .canonicalize()
                .unwrap_or(img_path);
            fs::write(lun_dir.join("file"), canonical.to_string_lossy().as_bytes()).map_err(|e| {
                let code = if e.raw_os_error() == Some(16 /* EBUSY */) {
                    KVM_ERROR_MSD_BUSY
                } else {
                    KVM_ERROR_KVM_UNAVAILABLE
                };
                KvmError::new(code, format!("Failed to mount MSD image '{name}': {e}"))
            })?;
            Ok(read_direct_msd_state(Some(lun_dir), images_dir))
        }
        KVM_MSD_ACTION_UNMOUNT => {
            eject_direct_msd_lun(lun_dir)?;
            Ok(read_direct_msd_state(Some(lun_dir), images_dir))
        }
        KVM_MSD_ACTION_REMOVE => {
            let name = req.image.as_deref().ok_or_else(|| {
                KvmError::new(KVM_ERROR_INVALID_REQUEST, "MSD image name is required")
            })?;
            validate_msd_image_name(name)?;
            let img_path = images_dir.join(name);
            if !img_path.is_file() {
                return Err(KvmError::new(
                    KVM_ERROR_MSD_NOT_FOUND,
                    format!("MSD image '{name}' not found"),
                ));
            }
            if let Some(cur) = read_trimmed_file(&lun_dir.join("file")) {
                if Path::new(&cur).file_name().and_then(|n| n.to_str()) == Some(name) {
                    return Err(KvmError::new(
                        KVM_ERROR_MSD_BUSY,
                        format!("MSD image '{name}' is currently mounted; unmount before removing"),
                    ));
                }
            }
            fs::remove_file(&img_path).map_err(|e| {
                KvmError::new(
                    KVM_ERROR_KVM_UNAVAILABLE,
                    format!("Failed to remove MSD image '{name}': {e}"),
                )
            })?;
            Ok(read_direct_msd_state(Some(lun_dir), images_dir))
        }
        other => Err(KvmError::new(
            KVM_ERROR_INVALID_REQUEST,
            format!("Unsupported direct MSD action: {other}"),
        )),
    }
}

pub(crate) const GPIOCHIP_PREFIX: &str = "gpiochip:";
pub(crate) const GPIOHANDLE_REQUEST_INPUT: u32 = 1 << 0;
pub(crate) const GPIOHANDLE_REQUEST_OUTPUT: u32 = 1 << 1;
pub(crate) const GPIOHANDLE_REQUEST_ACTIVE_LOW: u32 = 1 << 2;

/// Linux `<linux/gpio.h>` v1 character-device ioctl numbers (`_IOR`/`_IOWR('B'->0xB4, nr, size)`).
pub(crate) const GPIO_GET_CHIPINFO_IOCTL: u32 = 0x8044_B401;
pub(crate) const GPIO_GET_LINEHANDLE_IOCTL: u32 = 0xC16C_B403;
pub(crate) const GPIOHANDLE_GET_LINE_VALUES_IOCTL: u32 = 0xC040_B408;
pub(crate) const GPIOHANDLE_SET_LINE_VALUES_IOCTL: u32 = 0xC040_B409;

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct LinuxGpioChipInfo {
    pub name: [u8; 32],
    pub label: [u8; 32],
    pub lines: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct LinuxGpioHandleRequest {
    pub lineoffsets: [u32; 64],
    pub flags: u32,
    pub default_values: [u8; 64],
    pub consumer_label: [u8; 32],
    pub lines: u32,
    pub fd: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct LinuxGpioHandleData {
    pub values: [u8; 64],
}

const _: () = assert!(std::mem::size_of::<LinuxGpioChipInfo>() == 68);
const _: () = assert!(std::mem::size_of::<LinuxGpioHandleRequest>() == 364);
const _: () = assert!(std::mem::size_of::<LinuxGpioHandleData>() == 64);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum AtxGpioActiveLevel {
    High,
    Low,
}

impl AtxGpioActiveLevel {
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "high" => Some(Self::High),
            "low" => Some(Self::Low),
            _ => None,
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::High => "high",
            Self::Low => "low",
        }
    }

    /// Physical line value matching One-KVM `src/atx/gpio_linux.rs`:
    /// - `Low`: active=`0`, inactive=`1`
    /// - `High`: active=`1`, inactive=`0`
    pub(crate) fn physical_value(self, active: bool) -> u8 {
        match (self, active) {
            (Self::High, true) | (Self::Low, false) => 1,
            (Self::High, false) | (Self::Low, true) => 0,
        }
    }

    pub(crate) fn inactive_physical_value(self) -> u8 {
        self.physical_value(false)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AtxGpioSpec {
    Sysfs(PathBuf),
    Chardev {
        device: PathBuf,
        line: u32,
        active_level: AtxGpioActiveLevel,
    },
}

/// Strictly validates `/dev/gpiochip<digits>` device paths (no traversal, suffixes, or whitespace).
pub(crate) fn is_valid_gpiochip_device_path(raw: &str) -> bool {
    const DEV_PREFIX: &str = "/dev/gpiochip";
    let Some(suffix) = raw.strip_prefix(DEV_PREFIX) else {
        return false;
    };
    !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit())
}

pub(crate) fn gpiohandle_request_flags(output: bool, active_level: AtxGpioActiveLevel) -> u32 {
    if output {
        // Exact One-KVM `src/atx/gpio_linux.rs` contract: request OUTPUT only (never ACTIVE_LOW)
        // and drive explicit physical (active, inactive) values via `default_values` / `set_value`.
        return GPIOHANDLE_REQUEST_OUTPUT;
    }
    let mut flags = GPIOHANDLE_REQUEST_INPUT;
    if active_level == AtxGpioActiveLevel::Low {
        flags |= GPIOHANDLE_REQUEST_ACTIVE_LOW;
    }
    flags
}

/// Parses an ATX GPIO spec:
/// - `gpiochip:/dev/gpiochip<N>:<pin>[:<low|high>]` (defaults to `high` when level omitted)
/// - legacy sysfs GPIO value file path (e.g. `/sys/class/gpio/gpio7/value`)
pub(crate) fn parse_atx_gpio_spec(raw: &str) -> Result<AtxGpioSpec, KvmError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(KvmError::new(
            KVM_ERROR_ATX_UNAVAILABLE,
            "ATX GPIO spec must not be empty",
        ));
    }
    let Some(rest) = trimmed.strip_prefix(GPIOCHIP_PREFIX) else {
        return Ok(AtxGpioSpec::Sysfs(PathBuf::from(trimmed)));
    };
    let parts: Vec<&str> = rest.split(':').collect();
    if parts.len() != 2 && parts.len() != 3 {
        return Err(KvmError::new(
            KVM_ERROR_ATX_UNAVAILABLE,
            "Invalid gpiochip spec format (expected gpiochip:/dev/gpiochip<N>:<pin>[:<low|high>])",
        ));
    }
    let device = parts[0];
    if !is_valid_gpiochip_device_path(device) {
        return Err(KvmError::new(
            KVM_ERROR_ATX_UNAVAILABLE,
            format!("Invalid gpiochip device path: {device}"),
        ));
    }
    let pin_str = parts[1];
    if pin_str.is_empty() || !pin_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err(KvmError::new(
            KVM_ERROR_ATX_UNAVAILABLE,
            format!("Invalid gpiochip line number: {pin_str}"),
        ));
    }
    let line: u32 = pin_str.parse().map_err(|_| {
        KvmError::new(
            KVM_ERROR_ATX_UNAVAILABLE,
            format!("GPIO line number out of range: {pin_str}"),
        )
    })?;
    let active_level = if let Some(lvl_raw) = parts.get(2) {
        AtxGpioActiveLevel::parse(lvl_raw).ok_or_else(|| {
            KvmError::new(
                KVM_ERROR_ATX_UNAVAILABLE,
                format!("Invalid GPIO active_level '{lvl_raw}' (expected low or high)"),
            )
        })?
    } else {
        AtxGpioActiveLevel::High
    };
    Ok(AtxGpioSpec::Chardev {
        device: PathBuf::from(device),
        line,
        active_level,
    })
}

fn atx_gpio_spec_available_with<FSysfs, FChip>(
    raw: &str,
    mut sysfs_exists: FSysfs,
    mut probe_chip: FChip,
) -> bool
where
    FSysfs: FnMut(&Path) -> bool,
    FChip: FnMut(&Path, u32) -> bool,
{
    match parse_atx_gpio_spec(raw) {
        Ok(AtxGpioSpec::Sysfs(p)) => sysfs_exists(&p),
        Ok(AtxGpioSpec::Chardev { device, line, .. }) => probe_chip(&device, line),
        Err(_) => false,
    }
}

#[cfg(target_os = "linux")]
fn probe_gpiochip_accessible(device: &Path, line: u32) -> bool {
    use std::os::unix::io::IntoRawFd;
    // Open read/write (matching GPIO_GET_LINEHANDLE_IOCTL requirements) and query read-only
    // chip info so permissions, device type (rejects regular files), and pin range are validated
    // without ever requesting or toggling an output line.
    let Ok(chip_file) = fs::OpenOptions::new().read(true).write(true).open(device) else {
        return false;
    };
    let chip_fd = chip_file.into_raw_fd();
    let mut info = LinuxGpioChipInfo {
        name: [0u8; 32],
        label: [0u8; 32],
        lines: 0,
    };
    let rc = unsafe {
        libc::ioctl(
            chip_fd,
            GPIO_GET_CHIPINFO_IOCTL as _,
            &mut info as *mut LinuxGpioChipInfo,
        )
    };
    unsafe {
        libc::close(chip_fd);
    }
    rc >= 0 && line < info.lines
}

#[cfg(not(target_os = "linux"))]
fn probe_gpiochip_accessible(_device: &Path, _line: u32) -> bool {
    false
}

/// Trait abstracting a single GPIO line handle so pulse/deassert/cancel-drop ordering can be
/// deterministically unit-tested without real hardware.
pub(crate) trait GpioLineOps {
    fn set_value(&mut self, active: bool) -> Result<(), String>;
    fn read_raw_value(&self) -> Option<u8> {
        None
    }
    fn close_line(&mut self);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PersistentPulseReadback {
    pub active: Option<u8>,
    pub inactive: Option<u8>,
}

struct PersistentPulseBorrowGuard<'a, L: GpioLineOps> {
    slot: &'a mut Option<L>,
    asserted: bool,
}

impl<L: GpioLineOps> Drop for PersistentPulseBorrowGuard<'_, L> {
    fn drop(&mut self) {
        if self.asserted {
            let deassert_err = self.slot.as_mut().and_then(|l| l.set_value(false).err());
            if let Some(err) = deassert_err {
                eprintln!(
                    "[imcodes-edge] ATX GPIO fallback deassert failed during drop: {err}"
                );
                if let Some(mut broken) = self.slot.take() {
                    broken.close_line();
                }
            } else {
                self.asserted = false;
            }
        }
    }
}

/// Pulses a cached persistent GPIO output line while holding it open at the inactive level
/// across calls (matching One-KVM `src/atx/gpio_linux.rs`). Concurrent callers serialize on
/// `slot`; a write failure on a cached handle drops and reopens once before returning `Err`.
pub(crate) async fn pulse_persistent_line<L, FOpen, FOpenFut, FSleep, FSleepFut>(
    slot: &tokio::sync::Mutex<Option<L>>,
    mut open_fn: FOpen,
    duration: Duration,
    label: &str,
    sleep_fn: FSleep,
) -> Result<PersistentPulseReadback, KvmError>
where
    L: GpioLineOps,
    FOpen: FnMut() -> FOpenFut,
    FOpenFut: std::future::Future<Output = Result<L, KvmError>>,
    FSleep: FnOnce(Duration) -> FSleepFut,
    FSleepFut: std::future::Future<Output = ()>,
{
    let mut cached = slot.lock().await;
    let was_cached = cached.is_some();
    if !was_cached {
        *cached = Some(open_fn().await?);
    }

    let first_assert = cached
        .as_mut()
        .expect("slot populated")
        .set_value(true);
    if let Err(first_err) = first_assert {
        if was_cached {
            if let Some(mut broken) = cached.take() {
                broken.close_line();
            }
            *cached = Some(open_fn().await?);
            if let Err(retry_err) = cached.as_mut().expect("slot reopened").set_value(true) {
                if let Some(mut broken) = cached.take() {
                    broken.close_line();
                }
                return Err(KvmError::new(
                    KVM_ERROR_ATX_UNAVAILABLE,
                    format!("Failed to assert {label}: {retry_err}"),
                ));
            }
        } else {
            if let Some(mut broken) = cached.take() {
                broken.close_line();
            }
            return Err(KvmError::new(
                KVM_ERROR_ATX_UNAVAILABLE,
                format!("Failed to assert {label}: {first_err}"),
            ));
        }
    }

    let mut guard = PersistentPulseBorrowGuard {
        slot: &mut *cached,
        asserted: true,
    };
    let readback_active = guard.slot.as_ref().and_then(|l| l.read_raw_value());
    sleep_fn(duration).await;
    let deassert_res = guard
        .slot
        .as_mut()
        .expect("persistent handle present")
        .set_value(false);
    if let Err(err) = deassert_res {
        guard.asserted = false;
        if let Some(mut broken) = guard.slot.take() {
            broken.close_line();
        }
        return Err(KvmError::new(
            KVM_ERROR_ATX_UNAVAILABLE,
            format!("Failed to deassert {label}: {err}"),
        ));
    }
    guard.asserted = false;
    let readback_inactive = guard.slot.as_ref().and_then(|l| l.read_raw_value());
    drop(guard);
    Ok(PersistentPulseReadback {
        active: readback_active,
        inactive: readback_inactive,
    })
}

pub(crate) struct GpioPulseGuard<L: GpioLineOps> {
    pub line: L,
    pub asserted: bool,
    pub closed: bool,
}

impl<L: GpioLineOps> GpioPulseGuard<L> {
    pub(crate) fn new(line: L) -> Self {
        Self {
            line,
            asserted: false,
            closed: false,
        }
    }

    pub(crate) fn set_active(&mut self, active: bool) -> Result<(), String> {
        self.line.set_value(active)?;
        self.asserted = active;
        Ok(())
    }
}

impl<L: GpioLineOps> Drop for GpioPulseGuard<L> {
    fn drop(&mut self) {
        if self.closed {
            return;
        }
        if self.asserted {
            if let Err(err) = self.line.set_value(false) {
                eprintln!("[imcodes-edge] ATX GPIO fallback deassert failed during drop: {err}");
            } else {
                self.asserted = false;
            }
        }
        self.line.close_line();
        self.closed = true;
    }
}

pub(crate) async fn pulse_gpio_guard<L, FSleep, Fut>(
    line: L,
    duration: Duration,
    label: &str,
    sleep_fn: FSleep,
) -> Result<(), KvmError>
where
    L: GpioLineOps,
    FSleep: FnOnce(Duration) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let mut guard = GpioPulseGuard::new(line);
    guard.set_active(true).map_err(|e| {
        KvmError::new(
            KVM_ERROR_ATX_UNAVAILABLE,
            format!("Failed to assert {label}: {e}"),
        )
    })?;
    sleep_fn(duration).await;
    // Propagate normal deassert failure (do NOT swallow!) while Drop still performs
    // fallback deassert + close.
    guard.set_active(false).map_err(|e| {
        KvmError::new(
            KVM_ERROR_ATX_UNAVAILABLE,
            format!("Failed to deassert {label}: {e}"),
        )
    })?;
    Ok(())
}

#[cfg(target_os = "linux")]
struct GpioLineGuard {
    fd: i32,
    active_level: AtxGpioActiveLevel,
    output: bool,
}

#[cfg(target_os = "linux")]
impl GpioLineGuard {
    fn get_raw_value(&self) -> Result<u8, std::io::Error> {
        let mut data = LinuxGpioHandleData { values: [0u8; 64] };
        let rc = unsafe {
            libc::ioctl(
                self.fd,
                GPIOHANDLE_GET_LINE_VALUES_IOCTL as _,
                &mut data as *mut LinuxGpioHandleData,
            )
        };
        if rc < 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(data.values[0])
    }

    fn get_value(&self) -> Result<bool, std::io::Error> {
        Ok(self.get_raw_value()? != 0)
    }
}

#[cfg(target_os = "linux")]
impl GpioLineOps for GpioLineGuard {
    fn set_value(&mut self, active: bool) -> Result<(), String> {
        let mut data = LinuxGpioHandleData { values: [0u8; 64] };
        data.values[0] = if self.output {
            self.active_level.physical_value(active)
        } else if active {
            1
        } else {
            0
        };
        let rc = unsafe {
            libc::ioctl(
                self.fd,
                GPIOHANDLE_SET_LINE_VALUES_IOCTL as _,
                &mut data as *mut LinuxGpioHandleData,
            )
        };
        if rc < 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        Ok(())
    }

    fn read_raw_value(&self) -> Option<u8> {
        self.get_raw_value().ok()
    }

    fn close_line(&mut self) {
        if self.fd >= 0 {
            unsafe {
                libc::close(self.fd);
            }
            self.fd = -1;
        }
    }
}

#[cfg(target_os = "linux")]
impl Drop for GpioLineGuard {
    fn drop(&mut self) {
        self.close_line();
    }
}

#[cfg(target_os = "linux")]
fn open_gpiochip_line_raw(
    device: &Path,
    line: u32,
    active_level: AtxGpioActiveLevel,
    output: bool,
) -> Result<GpioLineGuard, GpioOpenError> {
    use std::os::unix::io::IntoRawFd;
    let chip_file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(device)
        .map_err(|e| {
            let kvm_err = KvmError::new(
                KVM_ERROR_ATX_UNAVAILABLE,
                format!("Failed to open GPIO chip {}: {e}", device.display()),
            );
            if e.raw_os_error() == Some(libc::EBUSY) {
                GpioOpenError::Busy(kvm_err)
            } else {
                GpioOpenError::Other(kvm_err)
            }
        })?;
    let chip_fd = chip_file.into_raw_fd();
    let mut req = LinuxGpioHandleRequest {
        lineoffsets: [0u32; 64],
        flags: gpiohandle_request_flags(output, active_level),
        default_values: [0u8; 64],
        consumer_label: [0u8; 32],
        lines: 1,
        fd: -1,
    };
    if output {
        req.default_values[0] = active_level.inactive_physical_value();
    }
    req.lineoffsets[0] = line;
    let label = b"imcodes-atx";
    req.consumer_label[..label.len()].copy_from_slice(label);
    let rc = unsafe {
        libc::ioctl(
            chip_fd,
            GPIO_GET_LINEHANDLE_IOCTL as _,
            &mut req as *mut LinuxGpioHandleRequest,
        )
    };
    let ioctl_err = if rc < 0 {
        Some(std::io::Error::last_os_error())
    } else {
        None
    };
    unsafe {
        libc::close(chip_fd);
    }
    if let Some(e) = ioctl_err {
        let kvm_err = KvmError::new(
            KVM_ERROR_ATX_UNAVAILABLE,
            format!(
                "GPIO_GET_LINEHANDLE_IOCTL failed for {} line {line}: {e}",
                device.display()
            ),
        );
        return Err(if e.raw_os_error() == Some(libc::EBUSY) {
            GpioOpenError::Busy(kvm_err)
        } else {
            GpioOpenError::Other(kvm_err)
        });
    }
    if req.fd < 0 {
        return Err(GpioOpenError::Other(KvmError::new(
            KVM_ERROR_ATX_UNAVAILABLE,
            format!(
                "GPIO_GET_LINEHANDLE_IOCTL returned invalid fd for {} line {line}",
                device.display()
            ),
        )));
    }
    Ok(GpioLineGuard {
        fd: req.fd,
        active_level,
        output,
    })
}

#[cfg(target_os = "linux")]
#[derive(Default)]
struct PersistentAtxGpioPool {
    slots: StdMutex<HashMap<(PathBuf, u32, AtxGpioActiveLevel), Arc<tokio::sync::Mutex<Option<GpioLineGuard>>>>>,
}

#[cfg(target_os = "linux")]
impl PersistentAtxGpioPool {
    fn slot(
        &self,
        device: &Path,
        line: u32,
        active_level: AtxGpioActiveLevel,
    ) -> Arc<tokio::sync::Mutex<Option<GpioLineGuard>>> {
        let key = (device.to_path_buf(), line, active_level);
        let mut map = self.slots.lock().unwrap();
        Arc::clone(
            map.entry(key)
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(None))),
        )
    }

    /// Best-effort eager open for free lines at driver startup (never reclaims competing daemons).
    fn eager_init_spec_if_free(&self, spec_raw: Option<&str>) {
        let Some(raw) = spec_raw else {
            return;
        };
        let Ok(AtxGpioSpec::Chardev {
            device,
            line,
            active_level,
        }) = parse_atx_gpio_spec(raw)
        else {
            return;
        };
        let slot = self.slot(&device, line, active_level);
        let Ok(mut guard) = slot.try_lock() else {
            return;
        };
        if guard.is_some() {
            return;
        }
        if let Ok(line_guard) = open_gpiochip_line_raw(&device, line, active_level, true) {
            *guard = Some(line_guard);
        }
    }
}

#[cfg(not(target_os = "linux"))]
#[derive(Default)]
struct PersistentAtxGpioPool;

#[cfg(not(target_os = "linux"))]
impl PersistentAtxGpioPool {
    fn eager_init_spec_if_free(&self, _spec_raw: Option<&str>) {}
}

#[cfg(target_os = "linux")]
fn open_gpiochip_line(
    device: &Path,
    line: u32,
    active_level: AtxGpioActiveLevel,
    output: bool,
) -> Result<GpioLineGuard, KvmError> {
    open_gpiochip_line_raw(device, line, active_level, output).map_err(GpioOpenError::into_kvm_error)
}

#[cfg(target_os = "linux")]
fn find_competing_kvm_gpio_holders_in_proc(
    proc_root: &Path,
    device: &Path,
    self_pid: u32,
) -> Vec<(u32, String)> {
    use std::os::linux::fs::MetadataExt as _;
    use std::os::unix::fs::FileTypeExt as _;

    let canonical_target = fs::canonicalize(device).ok();
    let target_rdev = fs::metadata(device)
        .ok()
        .filter(|m| m.file_type().is_char_device())
        .map(|m| m.st_rdev());

    let Ok(proc_entries) = fs::read_dir(proc_root) else {
        return Vec::new();
    };
    let mut holders = Vec::new();
    for entry in proc_entries.flatten() {
        let Some(pid_str) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let Ok(pid) = pid_str.parse::<u32>() else {
            continue;
        };
        if pid <= 1 || pid == self_pid {
            continue;
        }
        let pid_dir = entry.path();
        let Ok(fd_entries) = fs::read_dir(pid_dir.join("fd")) else {
            continue;
        };
        let holds_device = fd_entries.flatten().any(|fd_entry| {
            let fd_path = fd_entry.path();
            if let Ok(link_target) = fs::read_link(&fd_path) {
                if link_target == device {
                    return true;
                }
                if let Some(ref canon) = canonical_target {
                    if &link_target == canon {
                        return true;
                    }
                }
            }
            if let Some(rdev) = target_rdev {
                if let Ok(meta) = fs::metadata(&fd_path) {
                    if meta.file_type().is_char_device() && meta.st_rdev() == rdev {
                        return true;
                    }
                }
            }
            false
        });
        if !holds_device {
            continue;
        }

        let comm = fs::read_to_string(pid_dir.join("comm")).unwrap_or_default();
        if is_competing_kvm_gpio_holder(&comm) {
            holders.push((pid, comm.trim().to_string()));
            continue;
        }
        let cmdline_bytes = fs::read(pid_dir.join("cmdline")).unwrap_or_default();
        let argv0 = cmdline_bytes
            .split(|&b| b == 0)
            .next()
            .map(|s| String::from_utf8_lossy(s).into_owned())
            .unwrap_or_default();
        if is_competing_kvm_gpio_holder(&argv0) {
            let label = Path::new(argv0.trim())
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(argv0.trim())
                .to_string();
            holders.push((pid, label));
        }
    }
    holders
}

#[cfg(target_os = "linux")]
fn run_systemctl_stop_bounded(unit: &str) {
    let mut child = match std::process::Command::new("systemctl")
        .args(["stop", unit])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => return,
    };
    let deadline = std::time::Instant::now() + ATX_SYSTEMCTL_STOP_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => return,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn reclaim_competing_kvm_gpio_holders(device: &Path, _line: u32) -> Vec<String> {
    if unsafe { libc::geteuid() } != 0 {
        return Vec::new();
    }
    let self_pid = std::process::id();
    let holders = find_competing_kvm_gpio_holders_in_proc(Path::new("/proc"), device, self_pid);
    if holders.is_empty() {
        return Vec::new();
    }
    let mut stopped_units: Vec<&'static str> = Vec::new();
    let mut reclaimed = Vec::with_capacity(holders.len());
    for (pid, name) in holders {
        if let Some(unit) = competing_kvm_systemd_unit(&name) {
            if !stopped_units.contains(&unit) {
                stopped_units.push(unit);
                run_systemctl_stop_bounded(unit);
            }
        }
        let pid_t = pid as libc::pid_t;
        if pid > 1 && pid != self_pid && unsafe { libc::kill(pid_t, 0) } == 0 {
            let _ = unsafe { libc::kill(pid_t, libc::SIGTERM) };
        }
        reclaimed.push(format!("{name}(pid={pid})"));
    }
    reclaimed
}

#[cfg(all(test, target_os = "linux"))]
pub(super) fn find_competing_kvm_gpio_holders_in_proc_for_test(
    proc_root: &Path,
    device: &Path,
    self_pid: u32,
) -> Vec<(u32, String)> {
    find_competing_kvm_gpio_holders_in_proc(proc_root, device, self_pid)
}

fn read_gpio_bool(spec_opt: Option<&str>) -> Option<bool> {
    let spec = parse_atx_gpio_spec(spec_opt?).ok()?;
    match spec {
        AtxGpioSpec::Sysfs(p) => {
            let raw = read_trimmed_file(&p)?;
            match raw.to_ascii_lowercase().as_str() {
                "1" | "true" | "on" | "high" => Some(true),
                "0" | "false" | "off" | "low" => Some(false),
                _ => None,
            }
        }
        AtxGpioSpec::Chardev {
            device,
            line,
            active_level,
        } => {
            #[cfg(target_os = "linux")]
            {
                let guard = open_gpiochip_line(&device, line, active_level, false).ok()?;
                guard.get_value().ok()
            }
            #[cfg(not(target_os = "linux"))]
            {
                let _ = (device, line, active_level);
                None
            }
        }
    }
}

pub(crate) fn has_atx_gpio_config_with<FSysfs, FChip>(
    cfg: &KvmConfig,
    mut sysfs_exists: FSysfs,
    mut probe_chip: FChip,
) -> bool
where
    FSysfs: FnMut(&Path) -> bool,
    FChip: FnMut(&Path, u32) -> bool,
{
    cfg.atx_power_gpio
        .as_deref()
        .is_some_and(|p| atx_gpio_spec_available_with(p, &mut sysfs_exists, &mut probe_chip))
        || cfg
            .atx_reset_gpio
            .as_deref()
            .is_some_and(|p| atx_gpio_spec_available_with(p, &mut sysfs_exists, &mut probe_chip))
}

pub fn has_atx_gpio_config(cfg: &KvmConfig) -> bool {
    has_atx_gpio_config_with(cfg, |p| p.exists(), probe_gpiochip_accessible)
}

struct SysfsLineOps {
    path: PathBuf,
}

impl GpioLineOps for SysfsLineOps {
    fn set_value(&mut self, active: bool) -> Result<(), String> {
        let bytes: &[u8] = if active { b"1" } else { b"0" };
        fs::write(&self.path, bytes).map_err(|e| e.to_string())
    }

    fn close_line(&mut self) {}
}

async fn pulse_atx_gpio_pin_with_reclaim_flag(
    spec_raw: &str,
    duration: Duration,
    reclaimed_flag: Option<&std::sync::atomic::AtomicBool>,
    pool: Option<&PersistentAtxGpioPool>,
) -> Result<(), KvmError> {
    let spec = parse_atx_gpio_spec(spec_raw)?;
    match spec {
        AtxGpioSpec::Sysfs(p) => {
            let label = format!("ATX GPIO {}", p.display());
            let res = pulse_gpio_guard(SysfsLineOps { path: p.clone() }, duration, &label, tokio::time::sleep).await;
            match &res {
                Ok(()) => eprintln!(
                    "imcodes-edge: kvm atx pulse spec={} path={} duration_ms={} result=ok",
                    spec_raw,
                    p.display(),
                    duration.as_millis()
                ),
                Err(e) => eprintln!(
                    "imcodes-edge: kvm atx pulse spec={} path={} duration_ms={} result=err({})",
                    spec_raw,
                    p.display(),
                    duration.as_millis(),
                    e.message
                ),
            }
            res
        }
        AtxGpioSpec::Chardev {
            device,
            line,
            active_level,
        } => {
            #[cfg(target_os = "linux")]
            {
                let phys_active = active_level.physical_value(true);
                let phys_inactive = active_level.inactive_physical_value();
                let label = format!("GPIO {} line {line}", device.display());
                let open_line = || {
                    let dev = device.clone();
                    async move {
                        open_gpiochip_line_with_reclaim(
                            &dev,
                            line,
                            || open_gpiochip_line_raw(&dev, line, active_level, true),
                            |d, ln| {
                                let reclaimed = reclaim_competing_kvm_gpio_holders(d, ln);
                                if !reclaimed.is_empty() {
                                    if let Some(flag) = reclaimed_flag {
                                        flag.store(true, std::sync::atomic::Ordering::Release);
                                    }
                                }
                                reclaimed
                            },
                            tokio::time::sleep,
                        )
                        .await
                    }
                };
                let fallback_slot;
                let slot = if let Some(p) = pool {
                    p.slot(&device, line, active_level)
                } else {
                    fallback_slot = Arc::new(tokio::sync::Mutex::new(None));
                    fallback_slot
                };
                let res = pulse_persistent_line(
                    slot.as_ref(),
                    open_line,
                    duration,
                    &label,
                    tokio::time::sleep,
                )
                .await;
                let did_reclaim =
                    reclaimed_flag.is_some_and(|f| f.load(std::sync::atomic::Ordering::Acquire));
                match &res {
                    Ok(rb) => eprintln!(
                        "imcodes-edge: kvm atx pulse device={} line={} active_level={} phys_active={} phys_inactive={} readback_active={:?} readback_inactive={:?} duration_ms={} reclaimed={} result=ok",
                        device.display(),
                        line,
                        active_level.as_str(),
                        phys_active,
                        phys_inactive,
                        rb.active,
                        rb.inactive,
                        duration.as_millis(),
                        did_reclaim
                    ),
                    Err(e) => eprintln!(
                        "imcodes-edge: kvm atx pulse device={} line={} active_level={} phys_active={} phys_inactive={} readback_active=None readback_inactive=None duration_ms={} reclaimed={} result=err({})",
                        device.display(),
                        line,
                        active_level.as_str(),
                        phys_active,
                        phys_inactive,
                        duration.as_millis(),
                        did_reclaim,
                        e.message
                    ),
                }
                res.map(|_| ())
            }
            #[cfg(not(target_os = "linux"))]
            {
                let _ = (device, line, active_level, duration, reclaimed_flag, pool);
                Err(KvmError::new(
                    KVM_ERROR_ATX_UNAVAILABLE,
                    "Linux gpiochip ATX control is only supported on Linux",
                ))
            }
        }
    }
}

async fn pulse_atx_gpio_pin(spec_raw: &str, duration: Duration) -> Result<(), KvmError> {
    pulse_atx_gpio_pin_with_reclaim_flag(spec_raw, duration, None, None).await
}

pub(crate) async fn execute_direct_atx_action_with<FSysfs, FChip, FRead, FPulse, Fut>(
    cfg: &KvmConfig,
    action: &str,
    mut sysfs_exists: FSysfs,
    mut probe_chip: FChip,
    mut read_bool: FRead,
    mut pulse_pin: FPulse,
) -> Result<Value, KvmError>
where
    FSysfs: FnMut(&Path) -> bool,
    FChip: FnMut(&Path, u32) -> bool,
    FRead: FnMut(Option<&str>) -> Option<bool>,
    FPulse: FnMut(String, Duration) -> Fut,
    Fut: std::future::Future<Output = Result<(), KvmError>>,
{
    let power_wired = cfg
        .atx_power_gpio
        .as_deref()
        .is_some_and(|p| atx_gpio_spec_available_with(p, &mut sysfs_exists, &mut probe_chip));
    let reset_wired = cfg
        .atx_reset_gpio
        .as_deref()
        .is_some_and(|p| atx_gpio_spec_available_with(p, &mut sysfs_exists, &mut probe_chip));
    if !power_wired && !reset_wired {
        return Err(KvmError::new(
            KVM_ERROR_ATX_UNAVAILABLE,
            "ATX GPIO pins are not configured",
        ));
    }
    match action {
        KVM_ATX_ACTION_STATUS => {}
        KVM_ATX_ACTION_POWER => {
            let p = cfg
                .atx_power_gpio
                .as_deref()
                .filter(|_| power_wired)
                .ok_or_else(|| {
                    KvmError::new(KVM_ERROR_ATX_UNAVAILABLE, "ATX power GPIO not configured")
                })?;
            pulse_pin(p.to_string(), Duration::from_millis(ATX_PULSE_SHORT_MS)).await?;
        }
        KVM_ATX_ACTION_POWER_LONG => {
            let p = cfg
                .atx_power_gpio
                .as_deref()
                .filter(|_| power_wired)
                .ok_or_else(|| {
                    KvmError::new(KVM_ERROR_ATX_UNAVAILABLE, "ATX power GPIO not configured")
                })?;
            pulse_pin(p.to_string(), Duration::from_millis(ATX_PULSE_LONG_MS)).await?;
        }
        KVM_ATX_ACTION_RESET => {
            let p = cfg
                .atx_reset_gpio
                .as_deref()
                .filter(|_| reset_wired)
                .ok_or_else(|| {
                    KvmError::new(KVM_ERROR_ATX_UNAVAILABLE, "ATX reset GPIO not configured")
                })?;
            pulse_pin(p.to_string(), Duration::from_millis(ATX_PULSE_SHORT_MS)).await?;
        }
        other => {
            return Err(KvmError::new(
                KVM_ERROR_INVALID_REQUEST,
                format!("Unsupported ATX action: {other}"),
            ));
        }
    }
    let power_led = read_bool(cfg.atx_power_led.as_deref());
    let hdd_led = read_bool(cfg.atx_hdd_led.as_deref());
    Ok(json!({
        "enabled": true,
        "wired": {
            "power": power_wired,
            "reset": reset_wired,
        },
        "leds": {
            "power": power_led,
            "hdd": hdd_led,
        }
    }))
}

pub async fn execute_direct_atx_action(cfg: &KvmConfig, action: &str) -> Result<Value, KvmError> {
    execute_direct_atx_action_with(
        cfg,
        action,
        |p| p.exists(),
        probe_gpiochip_accessible,
        read_gpio_bool,
        |spec, dur| async move { pulse_atx_gpio_pin(&spec, dur).await },
    )
    .await
}

// ============================================================================
// Pure-Rust Linux V4L2 + HID Gadget Driver (`v4l2_hid`)
// ============================================================================

const GADGET_REBOOTSTRAP_COOLDOWN: Duration = Duration::from_secs(2);

pub(crate) fn should_rebootstrap_gadget(
    last_attempt: &mut Option<std::time::Instant>,
    now: std::time::Instant,
    min_interval: Duration,
) -> bool {
    if last_attempt.is_some_and(|prev| now.saturating_duration_since(prev) < min_interval) {
        return false;
    }
    *last_attempt = Some(now);
    true
}

pub(crate) fn is_hid_device_missing_error(err: &KvmError) -> bool {
    if err.code != KVM_ERROR_HID_UNAVAILABLE {
        return false;
    }
    let m = err.message.to_ascii_lowercase();
    m.contains("not present")
        || m.contains("no such file")
        || m.contains("no such device")
        || m.contains("enodev")
        || m.contains("enoent")
        || m.contains("enxio")
        || m.contains("eshutdown")
        || m.contains("transport endpoint is not connected")
        || m.contains("cannot send after transport endpoint shutdown")
        || m.contains("device not configured")
}

pub struct V4l2HidDriver {
    config: KvmConfig,
    capture: V4l2CaptureEngine,
    hid_state: Arc<StdMutex<DirectHidController>>,
    discovered_hid: Arc<RwLock<DiscoveredHidDevices>>,
    chosen_capture_format: Arc<RwLock<Option<V4l2CapturePixelFormat>>>,
    gadget_bootstrapped: Arc<StdMutex<bool>>,
    last_gadget_rebootstrap: Arc<StdMutex<Option<std::time::Instant>>>,
    atx_gpio_pool: Arc<PersistentAtxGpioPool>,
    http: Client,
    sysfs_hidg_root: PathBuf,
    sysfs_gadget_root: PathBuf,
    sysfs_udc_root: PathBuf,
    sysfs_usb_role_root: PathBuf,
    dev_root: PathBuf,
}

impl V4l2HidDriver {
    pub fn new(config: KvmConfig) -> Self {
        let sysfs_gadget_root = config
            .gadget_path
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(DEFAULT_SYSFS_GADGET_ROOT));
        let capture = V4l2CaptureEngine::new(config.video_device.clone());
        let http = Client::builder()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .build()
            .unwrap_or_else(|_| Client::new());
        let atx_gpio_pool = Arc::new(PersistentAtxGpioPool::default());
        atx_gpio_pool.eager_init_spec_if_free(config.atx_power_gpio.as_deref());
        atx_gpio_pool.eager_init_spec_if_free(config.atx_reset_gpio.as_deref());
        Self {
            config,
            capture,
            hid_state: Arc::new(StdMutex::new(DirectHidController::default())),
            discovered_hid: Arc::new(RwLock::new(DiscoveredHidDevices::default())),
            chosen_capture_format: Arc::new(RwLock::new(None)),
            gadget_bootstrapped: Arc::new(StdMutex::new(false)),
            last_gadget_rebootstrap: Arc::new(StdMutex::new(None)),
            atx_gpio_pool,
            http,
            sysfs_hidg_root: PathBuf::from(DEFAULT_SYSFS_HIDG_ROOT),
            sysfs_gadget_root,
            sysfs_udc_root: PathBuf::from(DEFAULT_SYSFS_UDC_ROOT),
            sysfs_usb_role_root: PathBuf::from(DEFAULT_SYSFS_USB_ROLE_ROOT),
            dev_root: PathBuf::from(DEFAULT_DEV_ROOT),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_sysfs_roots(
        mut self,
        hidg: PathBuf,
        gadget: PathBuf,
        udc: PathBuf,
        usb_role: PathBuf,
        dev: PathBuf,
    ) -> Self {
        self.sysfs_hidg_root = hidg;
        self.sysfs_gadget_root = gadget;
        self.sysfs_udc_root = udc;
        self.sysfs_usb_role_root = usb_role;
        self.dev_root = dev;
        self
    }

    #[cfg(test)]
    pub(crate) fn set_ch9329_for_test(&self, path: PathBuf, client: Ch9329Client) {
        client.mark_active();
        if let Ok(mut h) = self.hid_state.lock() {
            h.ch9329 = Some((path, client));
        }
    }

    fn clone_for_rebootstrap(&self) -> Self {
        Self {
            config: self.config.clone(),
            capture: V4l2CaptureEngine::new(self.config.video_device.clone()),
            hid_state: Arc::clone(&self.hid_state),
            discovered_hid: Arc::clone(&self.discovered_hid),
            chosen_capture_format: Arc::clone(&self.chosen_capture_format),
            gadget_bootstrapped: Arc::clone(&self.gadget_bootstrapped),
            last_gadget_rebootstrap: Arc::clone(&self.last_gadget_rebootstrap),
            atx_gpio_pool: Arc::clone(&self.atx_gpio_pool),
            http: self.http.clone(),
            sysfs_hidg_root: self.sysfs_hidg_root.clone(),
            sysfs_gadget_root: self.sysfs_gadget_root.clone(),
            sysfs_udc_root: self.sysfs_udc_root.clone(),
            sysfs_usb_role_root: self.sysfs_usb_role_root.clone(),
            dev_root: self.dev_root.clone(),
        }
    }

    fn msd_images_dir(&self) -> PathBuf {
        self.config
            .msd_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(DEFAULT_MSD_DIR))
    }

    fn maybe_bootstrap_gadget(&self) {
        if !self.config.auto_create_gadget {
            return;
        }
        #[cfg(target_os = "linux")]
        {
            if unsafe { libc::geteuid() } != 0 {
                return;
            }
        }
        let Ok(mut done) = self.gadget_bootstrapped.lock() else {
            return;
        };
        if *done {
            return;
        }
        *done = true;
        let _ = bootstrap_usb_gadget_if_missing_with_options(
            &self.sysfs_gadget_root,
            &self.sysfs_udc_root,
            Some(&self.sysfs_usb_role_root),
            GadgetBootstrapOptions {
                enable_ui_serial: self.config.enable_ui_serial,
                max_ep_slots: DEFAULT_UDC_EP_SLOTS,
            },
        );
    }

    fn hid_devices_missing_on_disk(&self) -> bool {
        let devs = discover_hid_devices_from_sysfs(
            &self.sysfs_hidg_root,
            Some(&self.sysfs_gadget_root),
            &self.dev_root,
        );
        devs.keyboard.is_none() && devs.mouse_rel.is_none() && devs.mouse_abs.is_none()
    }

    fn rebootstrap_gadget_and_refresh_hid(&self) -> bool {
        self.rebootstrap_gadget_and_refresh_hid_with_bootstrap(|| self.maybe_bootstrap_gadget())
    }

    fn rebootstrap_gadget_and_refresh_hid_with_bootstrap<F>(&self, bootstrap: F) -> bool
    where
        F: FnOnce(),
    {
        let mut devs = discover_hid_devices_from_sysfs(
            &self.sysfs_hidg_root,
            Some(&self.sysfs_gadget_root),
            &self.dev_root,
        );
        if devs.keyboard.is_some() || devs.mouse_rel.is_some() || devs.mouse_abs.is_some() {
            if let Ok(mut g) = self.discovered_hid.write() {
                *g = devs.clone();
            }
            if let Ok(mut h) = self.hid_state.lock() {
                h.sync_paths(&devs);
            }
            return true;
        }
        if !self.config.auto_create_gadget {
            return false;
        }
        let allowed = self
            .last_gadget_rebootstrap
            .lock()
            .map(|mut last| {
                should_rebootstrap_gadget(
                    &mut last,
                    std::time::Instant::now(),
                    GADGET_REBOOTSTRAP_COOLDOWN,
                )
            })
            .unwrap_or(false);
        if !allowed {
            return false;
        }
        if let Ok(mut done) = self.gadget_bootstrapped.lock() {
            *done = false;
        }
        if let Ok(mut h) = self.hid_state.lock() {
            h.reset_handles();
        }
        eprintln!("imcodes-edge: kvm hid devices missing; attempting USB gadget rebootstrap");
        bootstrap();
        devs = discover_hid_devices_from_sysfs(
            &self.sysfs_hidg_root,
            Some(&self.sysfs_gadget_root),
            &self.dev_root,
        );
        if let Ok(mut g) = self.discovered_hid.write() {
            *g = devs.clone();
        }
        if let Ok(mut h) = self.hid_state.lock() {
            h.sync_paths(&devs);
        }
        devs.keyboard.is_some() || devs.mouse_rel.is_some() || devs.mouse_abs.is_some()
    }

    #[cfg(test)]
    pub(crate) fn set_gadget_bootstrapped_for_test(&self, done: bool) {
        if let Ok(mut g) = self.gadget_bootstrapped.lock() {
            *g = done;
        }
    }

    #[cfg(test)]
    pub(crate) fn gadget_bootstrapped_for_test(&self) -> bool {
        self.gadget_bootstrapped.lock().map(|g| *g).unwrap_or(false)
    }

    #[cfg(test)]
    pub(crate) fn rebootstrap_gadget_and_refresh_hid_for_test<F>(&self, bootstrap: F) -> bool
    where
        F: FnOnce(),
    {
        self.rebootstrap_gadget_and_refresh_hid_with_bootstrap(bootstrap)
    }

    #[cfg(test)]
    pub(crate) fn discovered_hid_for_test(&self) -> DiscoveredHidDevices {
        self.discovered_hid
            .read()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    fn refresh_hid_and_msd(&self) -> (DiscoveredHidDevices, Option<PathBuf>) {
        let mut devs = discover_hid_devices_from_sysfs(
            &self.sysfs_hidg_root,
            Some(&self.sysfs_gadget_root),
            &self.dev_root,
        );
        if devs.keyboard.is_none()
            && devs.mouse_rel.is_none()
            && devs.mouse_abs.is_none()
            && self.config.auto_create_gadget
        {
            self.maybe_bootstrap_gadget();
            devs = discover_hid_devices_from_sysfs(
                &self.sysfs_hidg_root,
                Some(&self.sysfs_gadget_root),
                &self.dev_root,
            );
        }
        let has_hidg =
            devs.keyboard.is_some() || devs.mouse_rel.is_some() || devs.mouse_abs.is_some();
        let mut ch9329_path = self.hid_state.lock().ok().and_then(|h| h.ch9329_path());
        if !has_hidg && ch9329_path.is_none() && cfg!(target_os = "linux") {
            let baud = self.config.hid_serial_baud.unwrap_or(CH9329_DEFAULT_BAUD);
            if let Some((path, client, info)) =
                discover_ch9329_client(self.config.hid_serial_device.as_deref(), baud)
            {
                if info.usb_connected {
                    ch9329_path = Some(path.clone());
                    if let Ok(mut h) = self.hid_state.lock() {
                        h.ch9329 = Some((path, client));
                    }
                } else {
                    client.close_without_release();
                }
            }
        }
        if let Ok(mut g) = self.discovered_hid.write() {
            *g = devs.clone();
        }
        if let Ok(mut h) = self.hid_state.lock() {
            h.sync_paths(&devs);
            if has_hidg {
                ch9329_path = None;
            }
        }
        (devs, ch9329_path)
    }

    pub async fn probe_impl(&self) -> KvmProbeResult {
        let video_info = tokio::task::spawn_blocking({
            let dev = self.config.video_device.clone();
            move || super::v4l2_capture::probe_v4l2_capture_device(dev.as_deref())
        })
        .await
        .ok()
        .flatten();
        if let Ok(mut f) = self.chosen_capture_format.write() {
            *f = video_info.as_ref().map(|v| v.chosen_format);
        }
        let (hid_devs, ch9329_path, ch9329_usb_disconnected) = tokio::task::spawn_blocking({
            let this_hid_state = Arc::clone(&self.hid_state);
            let sysfs_hidg = self.sysfs_hidg_root.clone();
            let sysfs_gadget = self.sysfs_gadget_root.clone();
            let dev_root = self.dev_root.clone();
            let serial_dev = self.config.hid_serial_device.clone();
            let serial_baud = self.config.hid_serial_baud.unwrap_or(CH9329_DEFAULT_BAUD);
            move || {
                let devs =
                    discover_hid_devices_from_sysfs(&sysfs_hidg, Some(&sysfs_gadget), &dev_root);
                let has_hidg = devs.keyboard.is_some()
                    || devs.mouse_rel.is_some()
                    || devs.mouse_abs.is_some();
                let mut ch_path: Option<PathBuf> = None;
                let mut ch_usb_disconnected: Option<PathBuf> = None;
                if has_hidg {
                    return (devs, None, None);
                }
                // Re-check any already-cached CH9329 handle via bounded GET_INFO (never leaves
                // unplugged/disconnected adapters advertised as ready, and never touches held keys).
                let existing_ok = if let Ok(mut h) = this_hid_state.lock() {
                    let probe_status = if let Some((ref path, ref client)) = h.ch9329 {
                        Some((path.clone(), client.probe_chip_info(Duration::from_millis(350))))
                    } else {
                        None
                    };
                    match probe_status {
                        Some((path, Ok(info))) if info.usb_connected => {
                            ch_path = Some(path);
                            true
                        }
                        Some((path, Ok(_))) => {
                            ch_usb_disconnected = Some(path);
                            if let Some((_, dead)) = h.ch9329.take() {
                                h.kbd_state.release_all();
                                h.mouse_state.buttons = 0;
                                dead.close_without_release();
                            }
                            false
                        }
                        Some((_, Err(_))) => {
                            if let Some((_, dead)) = h.ch9329.take() {
                                h.kbd_state.release_all();
                                h.mouse_state.buttons = 0;
                                dead.close_without_release();
                            }
                            false
                        }
                        None => false,
                    }
                } else {
                    false
                };
                if !existing_ok && ch_usb_disconnected.is_none() && cfg!(target_os = "linux") {
                    if let Some((path, client, info)) =
                        discover_ch9329_client(serial_dev.as_deref(), serial_baud)
                    {
                        if info.usb_connected {
                            ch_path = Some(path.clone());
                            if let Ok(mut h) = this_hid_state.lock() {
                                h.ch9329 = Some((path, client));
                            }
                        } else {
                            ch_usb_disconnected = Some(path);
                            client.close_without_release();
                        }
                    }
                }
                (devs, ch_path, ch_usb_disconnected)
            }
        })
        .await
        .unwrap_or_default();
        let hid_devs = if hid_devs.keyboard.is_none()
            && hid_devs.mouse_rel.is_none()
            && hid_devs.mouse_abs.is_none()
            && self.config.auto_create_gadget
        {
            self.refresh_hid_and_msd().0
        } else {
            if let Ok(mut g) = self.discovered_hid.write() {
                *g = hid_devs.clone();
            }
            if let Ok(mut h) = self.hid_state.lock() {
                h.sync_paths(&hid_devs);
            }
            hid_devs
        };
        let has_video = video_info.is_some();
        let has_hidg = hid_devs.keyboard.is_some()
            || hid_devs.mouse_abs.is_some()
            || hid_devs.mouse_rel.is_some();
        let has_ch9329 = !has_hidg && ch9329_path.is_some();
        let has_hid = has_hidg || has_ch9329;
        let has_msd = hid_devs.msd_lun_dir.is_some();
        let has_atx = has_atx_gpio_config(&self.config);
        let available = has_video || has_hid || has_msd;

        let encoder_caps = super::encoder::probe_host_system_ffmpeg_cached(
            &super::encoder::KvmEncoderOptions {
                ffmpeg_path: self.config.ffmpeg_path.clone(),
                allow_constrained_1080p: self.config.allow_constrained_1080p,
            },
        )
        .await;
        let capture_h264 = video_info.as_ref().is_some_and(|v| v.supports_h264);
        let video_mjpeg = video_info
            .as_ref()
            .is_some_and(|v| v.chosen_format != V4l2CapturePixelFormat::H264 || v.supports_mjpeg);
        let video_h264 = has_video && (capture_h264 || encoder_caps.is_h264_available());

        let mut hints = Vec::new();
        let video_diag = if let Some(ref info) = video_info {
            let mode = match info.chosen_format {
                V4l2CapturePixelFormat::H264 => "v4l2_h264",
                V4l2CapturePixelFormat::Mjpeg => "v4l2_mjpeg",
                V4l2CapturePixelFormat::Yuyv => "v4l2_yuyv",
                V4l2CapturePixelFormat::Nv12 => "v4l2_nv12",
            };
            if !capture_h264 && !encoder_caps.is_h264_available() {
                hints.push(KVM_DIAG_HINT_CONSTRAINED_ENCODER.to_string());
            }
            KvmSubsystemDiagnostic {
                status: KVM_DIAG_STATUS_OK.to_string(),
                mode: Some(mode.to_string()),
                code: None,
                detail: Some(info.path.display().to_string()),
            }
        } else {
            hints.push(KVM_DIAG_HINT_WRONG_PORT_OR_NO_CAPTURE.to_string());
            KvmSubsystemDiagnostic {
                status: KVM_DIAG_STATUS_UNAVAILABLE.to_string(),
                mode: Some("v4l2".to_string()),
                code: Some(KVM_ERROR_CAPTURE_DEVICE_NOT_FOUND.to_string()),
                detail: Some("No V4L2 video capture device detected".to_string()),
            }
        };

        let hid_diag = if has_hidg {
            KvmSubsystemDiagnostic {
                status: KVM_DIAG_STATUS_OK.to_string(),
                mode: Some("hidg".to_string()),
                code: None,
                detail: None,
            }
        } else if let Some(ref p) = ch9329_path {
            hints.push(KVM_DIAG_HINT_CH9329_SERIAL_HID.to_string());
            KvmSubsystemDiagnostic {
                status: KVM_DIAG_STATUS_OK.to_string(),
                mode: Some("ch9329".to_string()),
                code: None,
                detail: Some(p.display().to_string()),
            }
        } else if let Some(ref p) = ch9329_usb_disconnected {
            hints.push(KVM_DIAG_HINT_CH9329_SERIAL_HID.to_string());
            hints.push(KVM_DIAG_HINT_HID_DEVICE_MISSING.to_string());
            KvmSubsystemDiagnostic {
                status: KVM_DIAG_STATUS_WARNING.to_string(),
                mode: Some("ch9329".to_string()),
                code: Some(KVM_ERROR_HID_UNAVAILABLE.to_string()),
                detail: Some(format!("{} (USB disconnected)", p.display())),
            }
        } else {
            hints.push(KVM_DIAG_HINT_HID_DEVICE_MISSING.to_string());
            KvmSubsystemDiagnostic {
                status: KVM_DIAG_STATUS_UNAVAILABLE.to_string(),
                mode: None,
                code: Some(KVM_ERROR_HID_UNAVAILABLE.to_string()),
                detail: Some("Neither /dev/hidg* nor CH9329 serial HID detected".to_string()),
            }
        };

        let msd_diag = if has_msd {
            KvmSubsystemDiagnostic {
                status: KVM_DIAG_STATUS_OK.to_string(),
                mode: Some("configfs_msd".to_string()),
                code: None,
                detail: None,
            }
        } else {
            hints.push(KVM_DIAG_HINT_NON_OTG_MSD.to_string());
            KvmSubsystemDiagnostic {
                status: KVM_DIAG_STATUS_UNAVAILABLE.to_string(),
                mode: Some("non_otg".to_string()),
                code: Some(KVM_ERROR_MSD_UNAVAILABLE_NON_OTG.to_string()),
                detail: Some("USB OTG mass storage LUN unavailable".to_string()),
            }
        };

        let atx_diag = if has_atx {
            KvmSubsystemDiagnostic {
                status: KVM_DIAG_STATUS_OK.to_string(),
                mode: Some("gpio".to_string()),
                code: None,
                detail: None,
            }
        } else {
            hints.push(KVM_DIAG_HINT_ATX_UNAVAILABLE.to_string());
            KvmSubsystemDiagnostic {
                status: KVM_DIAG_STATUS_UNAVAILABLE.to_string(),
                mode: None,
                code: Some(KVM_ERROR_ATX_UNAVAILABLE.to_string()),
                detail: None,
            }
        };

        KvmProbeResult {
            available,
            backend: if available {
                Some(KVM_BACKEND_V4L2_HID.to_string())
            } else {
                None
            },
            video_mjpeg,
            video_h264,
            hid: has_hid,
            msd: has_msd,
            msd_non_otg: !has_msd,
            atx: has_atx,
            diagnostic_error: (!available).then(|| {
                KvmError::new(
                    KVM_ERROR_CAPTURE_DEVICE_NOT_FOUND,
                    "No V4L2 capture device, HID gadget, or CH9329 serial HID detected",
                )
            }),
            diagnostics: Some(KvmDiagnostics {
                video: Some(video_diag),
                hid: Some(hid_diag),
                msd: Some(msd_diag),
                atx: Some(atx_diag),
                backend: Some(KvmSubsystemDiagnostic {
                    status: if available {
                        KVM_DIAG_STATUS_OK
                    } else {
                        KVM_DIAG_STATUS_WARNING
                    }
                    .to_string(),
                    mode: Some(KVM_BACKEND_V4L2_HID.to_string()),
                    code: None,
                    detail: None,
                }),
                hints,
            }),
        }
    }

    async fn pull_remote_msd_image(
        &self,
        url_raw: &str,
        explicit_image: Option<&str>,
    ) -> Result<(String, u64), KvmError> {
        let parsed = validate_msd_download_url(
            url_raw,
            self.config.allow_non_loopback,
            &self.config.allowed_hosts,
        )
        .await?;
        let filename = match explicit_image {
            Some(name) => {
                validate_msd_image_name(name)?;
                name.to_string()
            }
            None => {
                let candidate = extract_msd_filename_from_url(url_raw);
                if candidate.is_empty() {
                    "image.iso".to_string()
                } else {
                    candidate
                }
            }
        };
        validate_msd_image_name(&filename)?;
        let dir = self.msd_images_dir();
        fs::create_dir_all(&dir).map_err(|e| {
            KvmError::new(
                KVM_ERROR_KVM_UNAVAILABLE,
                format!("Failed to create MSD directory: {e}"),
            )
        })?;
        let final_path = dir.join(&filename);
        let part_path = dir.join(format!(".{filename}.part"));

        let resp = self
            .http
            .get(parsed)
            .send()
            .await
            .map_err(|e| {
                let code = if e.is_timeout() {
                    KVM_ERROR_TIMEOUT
                } else {
                    KVM_ERROR_HTTP_ERROR
                };
                KvmError::new(code, format!("MSD download failed: {e}"))
            })?;
        if !resp.status().is_success() {
            return Err(KvmError::new(
                KVM_ERROR_HTTP_ERROR,
                format!("MSD download HTTP {}", resp.status().as_u16()),
            ));
        }
        if let Some(len) = resp.content_length() {
            if len > MSD_MAX_REMOTE_DOWNLOAD_BYTES {
                return Err(KvmError::new(
                    KVM_ERROR_INVALID_REQUEST,
                    "Remote MSD image exceeds 8 GiB limit",
                ));
            }
        }
        let mut out = File::create(&part_path).map_err(|e| {
            KvmError::new(
                KVM_ERROR_KVM_UNAVAILABLE,
                format!("Failed to create staging MSD image: {e}"),
            )
        })?;
        let mut total = 0u64;
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = match chunk {
                Ok(c) => c,
                Err(e) => {
                    let _ = fs::remove_file(&part_path);
                    return Err(KvmError::new(
                        KVM_ERROR_HTTP_ERROR,
                        format!("MSD download stream error: {e}"),
                    ));
                }
            };
            total = total.saturating_add(chunk.len() as u64);
            if total > MSD_MAX_REMOTE_DOWNLOAD_BYTES {
                let _ = fs::remove_file(&part_path);
                return Err(KvmError::new(
                    KVM_ERROR_INVALID_REQUEST,
                    "Remote MSD image exceeds 8 GiB limit",
                ));
            }
            if let Err(e) = out.write_all(&chunk) {
                let _ = fs::remove_file(&part_path);
                return Err(KvmError::new(
                    KVM_ERROR_KVM_UNAVAILABLE,
                    format!("MSD write failed: {e}"),
                ));
            }
        }
        drop(out);
        fs::rename(&part_path, &final_path).map_err(|e| {
            let _ = fs::remove_file(&part_path);
            KvmError::new(
                KVM_ERROR_KVM_UNAVAILABLE,
                format!("Failed to finalize MSD image: {e}"),
            )
        })?;
        Ok((filename, total))
    }
}

impl KvmDriver for V4l2HidDriver {
    fn driver_id(&self) -> &'static str {
        KVM_BACKEND_V4L2_HID
    }

    fn backend_id(&self) -> String {
        KVM_BACKEND_V4L2_HID.to_string()
    }

    fn has_explicit_configuration(&self) -> bool {
        self.config.driver.trim().eq_ignore_ascii_case(KVM_BACKEND_V4L2_HID)
            || self.config.video_device.is_some()
            || self.config.msd_dir.is_some()
            || self.config.gadget_path.is_some()
    }

    fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
        Box::pin(async move { self.probe_impl().await })
    }

    fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
        Box::pin(async move { self.capture.snapshot().await })
    }

    fn start_stream(
        &self,
        frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
        stop_rx: watch::Receiver<bool>,
    ) -> BoxFuture<'_, Result<(), KvmError>> {
        Box::pin(async move { self.capture.start_stream(frame_tx, stop_rx).await })
    }

    fn supports_raw_h264_capture(&self) -> bool {
        self.chosen_capture_format
            .read()
            .ok()
            .and_then(|g| *g)
            == Some(V4l2CapturePixelFormat::H264)
    }

    fn start_h264_stream(
        &self,
        sample_tx: mpsc::Sender<Result<Vec<u8>, KvmError>>,
        stop_rx: watch::Receiver<bool>,
    ) -> BoxFuture<'_, Result<(), KvmError>> {
        Box::pin(async move { self.capture.start_h264_stream(sample_tx, stop_rx).await })
    }

    fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
        Box::pin(async move {
            let needs_discovery = self
                .discovered_hid
                .read()
                .map(|g| g.keyboard.is_none() && g.mouse_abs.is_none() && g.mouse_rel.is_none())
                .unwrap_or(true)
                && self
                    .hid_state
                    .lock()
                    .ok()
                    .and_then(|h| h.ch9329_path())
                    .is_none();
            if needs_discovery {
                let sysfs_hidg = self.sysfs_hidg_root.clone();
                let sysfs_gadget = self.sysfs_gadget_root.clone();
                let dev_root = self.dev_root.clone();
                let serial_dev = self.config.hid_serial_device.clone();
                let serial_baud = self.config.hid_serial_baud.unwrap_or(CH9329_DEFAULT_BAUD);
                let discovered_hid = Arc::clone(&self.discovered_hid);
                let hid_state_disc = Arc::clone(&self.hid_state);
                let _ = tokio::task::spawn_blocking(move || {
                    let devs =
                        discover_hid_devices_from_sysfs(&sysfs_hidg, Some(&sysfs_gadget), &dev_root);
                    let has_hidg = devs.keyboard.is_some()
                        || devs.mouse_rel.is_some()
                        || devs.mouse_abs.is_some();
                    if !has_hidg && cfg!(target_os = "linux") {
                        if let Some((path, client, info)) =
                            discover_ch9329_client(serial_dev.as_deref(), serial_baud)
                        {
                            if info.usb_connected {
                                if let Ok(mut h) = hid_state_disc.lock() {
                                    h.ch9329 = Some((path, client));
                                }
                            } else {
                                client.close_without_release();
                            }
                        }
                    }
                    if let Ok(mut g) = discovered_hid.write() {
                        *g = devs.clone();
                    }
                    if let Ok(mut h) = hid_state_disc.lock() {
                        h.sync_paths(&devs);
                    }
                })
                .await;
            }
            let retry_cmd = cmd.clone();
            let hid_state = Arc::clone(&self.hid_state);
            let res = tokio::task::spawn_blocking(move || {
                let mut guard = hid_state.lock().map_err(|_| {
                    KvmError::new(KVM_ERROR_HID_UNAVAILABLE, "HID lock poisoned")
                })?;
                guard.send_cmd(cmd)
            })
            .await
            .map_err(|e| {
                KvmError::new(
                    KVM_ERROR_HID_UNAVAILABLE,
                    format!("HID task failed: {e}"),
                )
            })?;
            if let Err(ref err) = res {
                if let Ok(mut guard) = self.hid_state.lock() {
                    guard.reset_handles();
                }
                if self.config.auto_create_gadget && is_hid_device_missing_error(err) {
                    let driver_clone = self.clone_for_rebootstrap();
                    let recovered = tokio::task::spawn_blocking(move || {
                        driver_clone.rebootstrap_gadget_and_refresh_hid()
                    })
                    .await
                    .unwrap_or(false);
                    if recovered {
                        let hid_state_retry = Arc::clone(&self.hid_state);
                        let retry_res = tokio::task::spawn_blocking(move || {
                            let mut guard = hid_state_retry.lock().map_err(|_| {
                                KvmError::new(KVM_ERROR_HID_UNAVAILABLE, "HID lock poisoned")
                            })?;
                            guard.send_cmd(retry_cmd)
                        })
                        .await
                        .map_err(|e| {
                            KvmError::new(
                                KVM_ERROR_HID_UNAVAILABLE,
                                format!("HID task failed: {e}"),
                            )
                        })?;
                        if retry_res.is_err() {
                            if let Ok(mut guard) = self.hid_state.lock() {
                                guard.reset_handles();
                            }
                        }
                        return retry_res;
                    }
                }
            }
            res
        })
    }

    fn msd(&self, req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
        Box::pin(async move {
            let (devs, _) = self.refresh_hid_and_msd();
            let Some(lun_dir) = devs.msd_lun_dir else {
                return Err(KvmError::new(
                    KVM_ERROR_MSD_UNAVAILABLE_NON_OTG,
                    "USB ConfigFS mass_storage LUN is unavailable",
                ));
            };
            let images_dir = self.msd_images_dir();
            if matches!(
                req.action.as_str(),
                KVM_MSD_ACTION_UPLOAD_URL | KVM_MSD_ACTION_BIND
            ) {
                let url_raw = req.url.as_deref().ok_or_else(|| {
                    KvmError::new(KVM_ERROR_INVALID_URL, "MSD url is required")
                })?;
                let (filename, size) = self
                    .pull_remote_msd_image(url_raw, req.image.as_deref())
                    .await?;
                if req.action == KVM_MSD_ACTION_BIND {
                    let mount_req = KvmMsdRequest {
                        action: KVM_MSD_ACTION_MOUNT.to_string(),
                        image: Some(filename.clone()),
                        url: None,
                        mode: req.mode.clone(),
                    };
                    let mut st = handle_direct_msd_fs_action(&lun_dir, &images_dir, &mount_req)?;
                    if let Some(obj) = st.as_object_mut() {
                        obj.insert("downloadedBytes".to_string(), json!(size));
                    }
                    return Ok(st);
                }
                let mut st = read_direct_msd_state(Some(&lun_dir), &images_dir);
                if let Some(obj) = st.as_object_mut() {
                    obj.insert("downloadedImage".to_string(), json!(filename));
                    obj.insert("downloadedBytes".to_string(), json!(size));
                }
                return Ok(st);
            }
            handle_direct_msd_fs_action(&lun_dir, &images_dir, &req)
        })
    }

    fn atx(&self, action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
        Box::pin(async move {
            let reclaimed = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let reclaimed_pulse = Arc::clone(&reclaimed);
            let pool_pulse = Arc::clone(&self.atx_gpio_pool);
            let res = execute_direct_atx_action_with(
                &self.config,
                &action,
                |p| p.exists(),
                probe_gpiochip_accessible,
                read_gpio_bool,
                move |spec, dur| {
                    let flag = Arc::clone(&reclaimed_pulse);
                    let pool = Arc::clone(&pool_pulse);
                    async move {
                        pulse_atx_gpio_pin_with_reclaim_flag(&spec, dur, Some(&flag), Some(&pool))
                            .await
                    }
                },
            )
            .await;
            if self.config.auto_create_gadget
                && (reclaimed.load(std::sync::atomic::Ordering::Acquire)
                    || action != KVM_ATX_ACTION_STATUS)
            {
                let driver_clone = self.clone_for_rebootstrap();
                let did_reclaim = reclaimed.load(std::sync::atomic::Ordering::Acquire);
                let _ = tokio::task::spawn_blocking(move || {
                    if did_reclaim {
                        let deadline = std::time::Instant::now() + Duration::from_millis(300);
                        while std::time::Instant::now() < deadline {
                            if driver_clone.hid_devices_missing_on_disk() {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(50));
                        }
                    }
                    if driver_clone.hid_devices_missing_on_disk() {
                        driver_clone.rebootstrap_gadget_and_refresh_hid();
                    }
                })
                .await;
            }
            res
        })
    }

    fn ui_serial_dev(&self) -> Option<PathBuf> {
        self.config
            .ui_serial_dev
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                self.discovered_hid
                    .read()
                    .ok()
                    .and_then(|g| g.ui_serial_dev.clone())
            })
    }
}

// ============================================================================
// Auto Driver (`driver = "auto"`): tries `kvmd`, then `nanokvm`, `jetkvm`, `v4l2_hid`
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoBackendSelection {
    Kvmd,
    NanoKvm,
    JetKvm,
    V4l2Hid,
}

pub struct AutoKvmDriver {
    config: KvmConfig,
    kvmd: KvmdCompatDriver,
    nanokvm: NanoKvmDriver,
    jetkvm: JetKvmDriver,
    v4l2_hid: V4l2HidDriver,
    selected: Arc<RwLock<Option<AutoBackendSelection>>>,
    probe_mutex: Arc<Mutex<()>>,
}

impl AutoKvmDriver {
    pub fn new(config: KvmConfig) -> Self {
        Self {
            kvmd: KvmdCompatDriver::new(config.clone()),
            nanokvm: NanoKvmDriver::new(config.clone()),
            jetkvm: JetKvmDriver::new(config.clone()),
            v4l2_hid: V4l2HidDriver::new(config.clone()),
            config,
            selected: Arc::new(RwLock::new(None)),
            probe_mutex: Arc::new(Mutex::new(())),
        }
    }

    fn current_selection(&self) -> Option<AutoBackendSelection> {
        self.selected.read().ok().and_then(|g| *g)
    }

    async fn ensure_selected(&self) -> AutoBackendSelection {
        if let Some(sel) = self.current_selection() {
            return sel;
        }
        let _guard = self.probe_mutex.lock().await;
        if let Some(sel) = self.current_selection() {
            return sel;
        }
        let _ = self.probe_impl().await;
        self.current_selection().unwrap_or(AutoBackendSelection::Kvmd)
    }

    pub async fn probe_impl(&self) -> KvmProbeResult {
        let allow_third_party = self.config.explicit_url.is_some();
        let allow_v4l2_fallback = cfg!(target_os = "linux")
            && self.config.auto_discover
            && self.config.explicit_url.is_none();
        let (sel, result) = resolve_auto_probe_all(
            &self.kvmd,
            allow_third_party.then_some(&self.nanokvm as &dyn KvmDriver),
            allow_third_party.then_some(&self.jetkvm as &dyn KvmDriver),
            &self.v4l2_hid,
            allow_v4l2_fallback,
        )
        .await;
        if let Ok(mut g) = self.selected.write() {
            *g = sel;
        }
        result
    }
}

/// Shared cross-OS `auto` backend resolution:
/// 1. `kvmd` wins when available or when it returns a concrete `auth_failed`.
/// 2. If `explicit_url` is set, tries `nanokvm` then `jetkvm` (preserving positive auth/webrtc IDs).
/// 3. Otherwise falls back to local `v4l2_hid` when permitted.
pub(crate) async fn resolve_auto_probe_all(
    kvmd: &dyn KvmDriver,
    nanokvm: Option<&dyn KvmDriver>,
    jetkvm: Option<&dyn KvmDriver>,
    v4l2_hid: &dyn KvmDriver,
    allow_v4l2_fallback: bool,
) -> (Option<AutoBackendSelection>, KvmProbeResult) {
    let kvmd_probe = kvmd.probe().await;
    if kvmd_probe.available {
        return (Some(AutoBackendSelection::Kvmd), kvmd_probe);
    }
    let kvmd_auth_failed = kvmd_probe
        .diagnostic_error
        .as_ref()
        .is_some_and(|e| e.code == super::KVM_ERROR_AUTH_FAILED);
    if kvmd_auth_failed {
        return (None, kvmd_probe);
    }
    let mut identified_failure: Option<KvmProbeResult> = None;
    if let Some(nk) = nanokvm {
        let nk_probe = nk.probe().await;
        if nk_probe.available {
            return (Some(AutoBackendSelection::NanoKvm), nk_probe);
        }
        if NanoKvmDriver::is_positive_identification(&nk_probe) {
            identified_failure = Some(nk_probe);
        }
    }
    if let Some(jk) = jetkvm {
        let jk_probe = jk.probe().await;
        if jk_probe.available {
            return (Some(AutoBackendSelection::JetKvm), jk_probe);
        }
        if identified_failure.is_none() && JetKvmDriver::is_positive_identification(&jk_probe) {
            identified_failure = Some(jk_probe);
        }
    }
    if let Some(id_probe) = identified_failure {
        return (None, id_probe);
    }
    if allow_v4l2_fallback {
        let v4l2_probe = v4l2_hid.probe().await;
        if v4l2_probe.available {
            return (Some(AutoBackendSelection::V4l2Hid), v4l2_probe);
        }
    }
    (None, kvmd_probe)
}

/// Helper for unit testing `auto` fallback between `kvmd` and `v4l2_hid` cleanly across any OS.
#[allow(dead_code)]
pub(crate) async fn resolve_auto_probe_pair(
    kvmd: &dyn KvmDriver,
    v4l2_hid: &dyn KvmDriver,
    allow_v4l2_fallback: bool,
) -> (Option<AutoBackendSelection>, KvmProbeResult) {
    resolve_auto_probe_all(kvmd, None, None, v4l2_hid, allow_v4l2_fallback).await
}

impl KvmDriver for AutoKvmDriver {
    fn driver_id(&self) -> &'static str {
        match self.current_selection() {
            Some(AutoBackendSelection::NanoKvm) => self.nanokvm.driver_id(),
            Some(AutoBackendSelection::JetKvm) => self.jetkvm.driver_id(),
            Some(AutoBackendSelection::V4l2Hid) => self.v4l2_hid.driver_id(),
            Some(AutoBackendSelection::Kvmd) | None => self.kvmd.driver_id(),
        }
    }

    fn backend_id(&self) -> String {
        match self.current_selection() {
            Some(AutoBackendSelection::NanoKvm) => self.nanokvm.backend_id(),
            Some(AutoBackendSelection::JetKvm) => self.jetkvm.backend_id(),
            Some(AutoBackendSelection::V4l2Hid) => self.v4l2_hid.backend_id(),
            Some(AutoBackendSelection::Kvmd) | None => self.kvmd.backend_id(),
        }
    }

    fn has_explicit_configuration(&self) -> bool {
        self.kvmd.has_explicit_configuration() || self.v4l2_hid.has_explicit_configuration()
    }

    fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
        Box::pin(async move { self.probe_impl().await })
    }

    fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
        Box::pin(async move {
            match self.ensure_selected().await {
                AutoBackendSelection::NanoKvm => self.nanokvm.snapshot().await,
                AutoBackendSelection::JetKvm => self.jetkvm.snapshot().await,
                AutoBackendSelection::V4l2Hid => self.v4l2_hid.snapshot().await,
                AutoBackendSelection::Kvmd => self.kvmd.snapshot().await,
            }
        })
    }

    fn start_stream(
        &self,
        frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
        stop_rx: watch::Receiver<bool>,
    ) -> BoxFuture<'_, Result<(), KvmError>> {
        Box::pin(async move {
            match self.ensure_selected().await {
                AutoBackendSelection::NanoKvm => self.nanokvm.start_stream(frame_tx, stop_rx).await,
                AutoBackendSelection::JetKvm => self.jetkvm.start_stream(frame_tx, stop_rx).await,
                AutoBackendSelection::V4l2Hid => self.v4l2_hid.start_stream(frame_tx, stop_rx).await,
                AutoBackendSelection::Kvmd => self.kvmd.start_stream(frame_tx, stop_rx).await,
            }
        })
    }

    fn supports_raw_h264_capture(&self) -> bool {
        match self.current_selection() {
            Some(AutoBackendSelection::V4l2Hid) => self.v4l2_hid.supports_raw_h264_capture(),
            _ => false,
        }
    }

    fn start_h264_stream(
        &self,
        sample_tx: mpsc::Sender<Result<Vec<u8>, KvmError>>,
        stop_rx: watch::Receiver<bool>,
    ) -> BoxFuture<'_, Result<(), KvmError>> {
        Box::pin(async move {
            match self.ensure_selected().await {
                AutoBackendSelection::V4l2Hid => {
                    self.v4l2_hid.start_h264_stream(sample_tx, stop_rx).await
                }
                AutoBackendSelection::Kvmd
                | AutoBackendSelection::NanoKvm
                | AutoBackendSelection::JetKvm => Err(KvmError::new(
                    crate::kvm::KVM_ERROR_DRIVER_NOT_IMPLEMENTED,
                    "Selected backend does not use raw H.264 V4L2 capture stream",
                )),
            }
        })
    }

    fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
        Box::pin(async move {
            match self.ensure_selected().await {
                AutoBackendSelection::NanoKvm => self.nanokvm.send_hid(cmd).await,
                AutoBackendSelection::JetKvm => self.jetkvm.send_hid(cmd).await,
                AutoBackendSelection::V4l2Hid => self.v4l2_hid.send_hid(cmd).await,
                AutoBackendSelection::Kvmd => self.kvmd.send_hid(cmd).await,
            }
        })
    }

    fn msd(&self, req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
        Box::pin(async move {
            match self.ensure_selected().await {
                AutoBackendSelection::NanoKvm => self.nanokvm.msd(req).await,
                AutoBackendSelection::JetKvm => self.jetkvm.msd(req).await,
                AutoBackendSelection::V4l2Hid => self.v4l2_hid.msd(req).await,
                AutoBackendSelection::Kvmd => self.kvmd.msd(req).await,
            }
        })
    }

    fn atx(&self, action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
        Box::pin(async move {
            match self.ensure_selected().await {
                AutoBackendSelection::NanoKvm => self.nanokvm.atx(action).await,
                AutoBackendSelection::JetKvm => self.jetkvm.atx(action).await,
                AutoBackendSelection::V4l2Hid => self.v4l2_hid.atx(action).await,
                AutoBackendSelection::Kvmd => self.kvmd.atx(action).await,
            }
        })
    }

    fn ui_serial_dev(&self) -> Option<PathBuf> {
        self.config
            .ui_serial_dev
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .or_else(|| self.v4l2_hid.ui_serial_dev())
    }
}
