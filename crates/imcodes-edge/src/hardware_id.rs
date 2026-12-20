//! Local, side-effect-free AIKVM detection and hardware serial probing for
//! default controlled-node enrollment hostnames.

use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use crate::config::default_state_dir;
use crate::kvm::ch9329::ENV_KVM_HID_SERIAL_DEV;
use crate::kvm::driver::{KvmFileConfig, AIKVM_CONFIG_FILENAME, LEGACY_ONEKVM_CONFIG_FILENAME};
use crate::kvm::usb_ui_bridge::ENV_KVM_UI_SERIAL_DEV;

pub const MAX_ENROLLMENT_HOSTNAME_CHARS: usize = 64;
pub const MAX_ENROLLMENT_HOSTNAME_UTF16_LEN: usize = 64;
const MAX_PROBE_FILE_BYTES: u64 = 64 * 1024;
const MAX_UNTRIMMED_SERIAL_LEN: usize = 12;
const SERIAL_TAIL_LEN: usize = 8;

const VIRTUAL_NET_PREFIXES: &[&str] = &[
    "docker",
    "veth",
    "br-",
    "virbr",
    "tailscale",
    "wg",
    "tun",
    "tap",
    "cni",
    "flannel",
    "podman",
    "usb",
    "sit",
    "ip6tnl",
];

const PLACEHOLDER_VALUES: &[&str] = &[
    "",
    "unknown",
    "none",
    "na",
    "n/a",
    "null",
    "default",
    "default string",
    "defaultstring",
    "to be filled by o.e.m.",
    "tobefilledbyoem",
    "not specified",
    "notspecified",
    "not applicable",
    "notapplicable",
    "system serial number",
    "systemserialnumber",
    "chassis serial number",
    "chassisserialnumber",
    "board serial number",
    "boardserialnumber",
    "invalid",
    "0123456789",
    "1234567890",
];

const DISABLED_DRIVER_VALUES: &[&str] = &["none", "disabled", "off", "false", "0"];

#[derive(Debug, Clone)]
pub struct HardwareSerialProbeContext {
    pub proc_root: PathBuf,
    pub sys_root: PathBuf,
    pub etc_root: PathBuf,
    pub dev_root: PathBuf,
    pub var_root: PathBuf,
    pub state_dir: Option<PathBuf>,
    pub extra_aikvm_markers: Vec<PathBuf>,
    pub env_overrides: Option<Vec<(String, String)>>,
}

impl HardwareSerialProbeContext {
    pub fn host_default() -> Self {
        Self::host_default_with_state_dir(None)
    }

    pub fn host_default_with_state_dir(state_dir: Option<&Path>) -> Self {
        Self {
            proc_root: PathBuf::from("/proc"),
            sys_root: PathBuf::from("/sys"),
            etc_root: PathBuf::from("/etc"),
            dev_root: PathBuf::from("/dev"),
            var_root: PathBuf::from("/var"),
            state_dir: Some(
                state_dir
                    .map(Path::to_path_buf)
                    .unwrap_or_else(default_state_dir),
            ),
            extra_aikvm_markers: vec![
                PathBuf::from("/kvmapp"),
                PathBuf::from("/userdata/jetkvm"),
            ],
            env_overrides: None,
        }
    }

    #[cfg(test)]
    pub fn isolated(root: &Path) -> Self {
        Self {
            proc_root: root.join("proc"),
            sys_root: root.join("sys"),
            etc_root: root.join("etc"),
            dev_root: root.join("dev"),
            var_root: root.join("var"),
            state_dir: Some(root.join("state")),
            extra_aikvm_markers: vec![root.join("kvmapp"), root.join("userdata/jetkvm")],
            env_overrides: Some(Vec::new()),
        }
    }

    fn read_env(&self, key: &str) -> Option<String> {
        if let Some(ref overrides) = self.env_overrides {
            return overrides
                .iter()
                .find(|(k, _)| k == key)
                .map(|(_, v)| v.clone());
        }
        std::env::var(key).ok()
    }
}

fn read_first_env(ctx: &HardwareSerialProbeContext, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(val) = ctx.read_env(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn open_regular_file_nonblocking(path: &Path) -> Option<File> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
            .open(path)
            .ok()?;
        if !file.metadata().ok()?.is_file() {
            return None;
        }
        Some(file)
    }
    #[cfg(not(unix))]
    {
        if !std::fs::metadata(path).ok()?.is_file() {
            return None;
        }
        let file = File::open(path).ok()?;
        if !file.metadata().ok()?.is_file() {
            return None;
        }
        Some(file)
    }
}

fn read_bounded_bytes(path: &Path) -> Option<Vec<u8>> {
    let file = open_regular_file_nonblocking(path)?;
    let mut buf = Vec::new();
    file.take(MAX_PROBE_FILE_BYTES).read_to_end(&mut buf).ok()?;
    Some(buf)
}

fn read_bounded_lossy(path: &Path) -> Option<String> {
    let bytes = read_bounded_bytes(path)?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn has_dir_entry_with_prefix(dir: &Path, prefix: &str) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with(prefix))
    })
}

fn is_disabled_driver(val: &str) -> bool {
    DISABLED_DRIVER_VALUES.contains(&val.trim().to_ascii_lowercase().as_str())
}

fn is_truthy_env(val: &str) -> bool {
    matches!(
        val.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AikvmFileDecision {
    Driver(bool),
    ExplicitTarget,
    Unset,
}

fn check_aikvm_config_file(state_dir: &Path) -> AikvmFileDecision {
    let Some(raw) = read_bounded_lossy(&state_dir.join(AIKVM_CONFIG_FILENAME))
        .or_else(|| read_bounded_lossy(&state_dir.join(LEGACY_ONEKVM_CONFIG_FILENAME)))
    else {
        return AikvmFileDecision::Unset;
    };
    let Ok(parsed) = serde_json::from_str::<KvmFileConfig>(&raw) else {
        return AikvmFileDecision::Unset;
    };
    if let Some(driver) = parsed
        .driver
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return AikvmFileDecision::Driver(!is_disabled_driver(driver));
    }
    let has_explicit_target = [
        parsed.url.as_deref(),
        parsed.video_device.as_deref(),
        parsed.msd_dir.as_deref(),
        parsed.gadget_path.as_deref(),
        parsed.ui_serial_dev.as_deref(),
        parsed.hid_serial_device.as_deref(),
        parsed.atx_power_gpio.as_deref(),
        parsed.atx_reset_gpio.as_deref(),
        parsed.atx_power_led.as_deref(),
        parsed.atx_hdd_led.as_deref(),
    ]
    .into_iter()
    .any(|opt| opt.is_some_and(|s| !s.trim().is_empty()))
        || parsed.auto_create_gadget == Some(true)
        || parsed.enable_ui_serial == Some(true);
    if has_explicit_target {
        AikvmFileDecision::ExplicitTarget
    } else {
        AikvmFileDecision::Unset
    }
}

/// Fast, strictly local, side-effect-free AIKVM host detection used during enrollment.
pub fn is_aikvm_enrollment_host(ctx: &HardwareSerialProbeContext) -> bool {
    if let Some(driver) = read_first_env(ctx, &["IMCODES_KVM_DRIVER", "IMCODES_KVM_BACKEND"]) {
        return !is_disabled_driver(&driver);
    }
    let file_decision = ctx
        .state_dir
        .as_deref()
        .map(check_aikvm_config_file)
        .unwrap_or(AikvmFileDecision::Unset);
    if let AikvmFileDecision::Driver(enabled) = file_decision {
        return enabled;
    }
    if read_first_env(
        ctx,
        &[
            "IMCODES_KVM_URL",
            "IMCODES_ONEKVM_URL",
            "IMCODES_KVM_VIDEO_DEVICE",
            "IMCODES_KVM_MSD_DIR",
            "IMCODES_KVM_GADGET_PATH",
            ENV_KVM_UI_SERIAL_DEV,
            ENV_KVM_HID_SERIAL_DEV,
            "IMCODES_KVM_HID_SERIAL_DEVICE",
            "IMCODES_KVM_ATX_POWER_GPIO",
            "IMCODES_KVM_ATX_RESET_GPIO",
            "IMCODES_KVM_ATX_POWER_LED",
            "IMCODES_KVM_ATX_HDD_LED",
        ],
    )
    .is_some()
        || ["IMCODES_KVM_AUTO_GADGET", "IMCODES_KVM_ENABLE_UI_SERIAL"]
            .iter()
            .any(|key| ctx.read_env(key).is_some_and(|v| is_truthy_env(&v)))
    {
        return true;
    }
    if file_decision == AikvmFileDecision::ExplicitTarget {
        return true;
    }
    if has_dir_entry_with_prefix(&ctx.sys_root.join("class/hidg"), "hidg")
        || has_dir_entry_with_prefix(&ctx.dev_root, "hidg")
    {
        return true;
    }
    for marker in [
        ctx.etc_root.join("one-kvm/one-kvm.db"),
        ctx.etc_root.join("kvmd"),
        ctx.etc_root.join("pikvm"),
        ctx.etc_root.join("nanokvm"),
    ] {
        if marker.exists() {
            return true;
        }
    }
    ctx.extra_aikvm_markers.iter().any(|p| p.exists())
}

fn is_placeholder_value(val: &str) -> bool {
    let lower = val.trim().to_ascii_lowercase();
    if PLACEHOLDER_VALUES.contains(&lower.as_str()) {
        return true;
    }
    let collapsed: String = lower
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    PLACEHOLDER_VALUES.contains(&collapsed.as_str())
}

fn is_all_same_char(s: &str, ch: char) -> bool {
    !s.is_empty() && s.bytes().all(|b| b == ch as u8)
}

/// Normalizes a candidate hardware serial, rejecting empty, short, all-zero, all-`f`,
/// and OEM placeholder strings. Preserves the unique trailing suffix for long values.
pub fn normalize_hardware_serial(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| *c != '\0' && !c.is_control() && !matches!(*c, '\u{200E}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'))
        .collect();
    let trimmed = cleaned.trim();
    let without_prefix = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if is_placeholder_value(without_prefix) {
        return None;
    }
    let alnum: String = without_prefix
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if is_placeholder_value(&alnum)
        || alnum.len() < 4
        || is_all_same_char(&alnum, '0')
        || is_all_same_char(&alnum, 'f')
    {
        return None;
    }
    let concise = if alnum.len() > MAX_UNTRIMMED_SERIAL_LEN {
        let stripped = alnum.trim_start_matches('0');
        let base = if stripped.len() >= SERIAL_TAIL_LEN {
            stripped
        } else {
            alnum.as_str()
        };
        if base.len() > MAX_UNTRIMMED_SERIAL_LEN {
            &base[base.len() - SERIAL_TAIL_LEN..]
        } else {
            base
        }
    } else {
        alnum.as_str()
    };
    if concise.len() < 4 || is_all_same_char(concise, '0') || is_all_same_char(concise, 'f') {
        return None;
    }
    Some(concise.to_string())
}

fn read_normalized_serial(path: &Path) -> Option<String> {
    let raw = read_bounded_lossy(path)?;
    normalize_hardware_serial(&raw)
}

fn parse_cpuinfo_serial(cpuinfo: &str) -> Option<String> {
    for line in cpuinfo.lines() {
        let Some((key, val)) = line.split_once(':') else {
            continue;
        };
        if key.trim().eq_ignore_ascii_case("serial") {
            if let Some(serial) = normalize_hardware_serial(val) {
                return Some(serial);
            }
        }
    }
    None
}

fn detect_mmc_serial(sys_root: &Path) -> Option<String> {
    let block_dir = sys_root.join("block");
    let entries = std::fs::read_dir(&block_dir).ok()?;
    let mut devices: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_string();
            if !name.starts_with("mmcblk") {
                return None;
            }
            Some((name, entry.path()))
        })
        .collect();
    devices.sort_by(|a, b| a.0.cmp(&b.0));

    let mut non_mmc_candidates = Vec::new();
    for (_, path) in devices {
        let serial_path = path.join("device/serial");
        let Some(serial) = read_normalized_serial(&serial_path) else {
            continue;
        };
        let is_mmc = read_bounded_lossy(&path.join("device/type"))
            .is_some_and(|t| t.trim().eq_ignore_ascii_case("MMC"));
        if is_mmc {
            return Some(serial);
        }
        non_mmc_candidates.push(serial);
    }
    non_mmc_candidates.into_iter().next()
}

fn is_virtual_net_interface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower == "lo" {
        return true;
    }
    VIRTUAL_NET_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
}

fn net_interface_priority(name: &str) -> u8 {
    let lower = name.to_ascii_lowercase();
    if lower.starts_with("eth") || lower.starts_with("en") {
        0
    } else if lower.starts_with("wlan") || lower.starts_with("wl") {
        1
    } else {
        2
    }
}

fn has_virtual_net_components(path: &Path) -> bool {
    let normal_parts: Vec<&str> = path
        .components()
        .filter_map(|c| match c {
            Component::Normal(part) => part.to_str(),
            _ => None,
        })
        .collect();
    normal_parts.windows(3).any(|w| {
        w[0].eq_ignore_ascii_case("devices")
            && w[1].eq_ignore_ascii_case("virtual")
            && w[2].eq_ignore_ascii_case("net")
    })
}

fn is_virtual_net_sysfs_path(path: &Path) -> bool {
    if std::fs::read_link(path)
        .ok()
        .is_some_and(|target| has_virtual_net_components(&target))
    {
        return true;
    }
    std::fs::canonicalize(path)
        .ok()
        .is_some_and(|resolved| has_virtual_net_components(&resolved))
}

fn detect_primary_nic_mac_serial(sys_root: &Path) -> Option<String> {
    let net_dir = sys_root.join("class/net");
    let entries = std::fs::read_dir(&net_dir).ok()?;
    let mut ifaces: Vec<(u8, String, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_string();
            let path = entry.path();
            if is_virtual_net_interface(&name) || is_virtual_net_sysfs_path(&path) {
                return None;
            }
            Some((net_interface_priority(&name), name, path))
        })
        .collect();
    ifaces.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    for (_, _, path) in ifaces {
        if let Some(mac) = read_normalized_serial(&path.join("address")) {
            return Some(mac);
        }
    }
    None
}

/// Detects a stable hardware serial using the strict Linux priority chain:
/// 1. device-tree `serial-number`
/// 2. `soc0/serial_number`
/// 3. `/proc/cpuinfo` `Serial`
/// 4. DMI `product_serial` / `board_serial`
/// 5. `mmcblk*/device/serial` (preferring soldered `MMC` over removable `SD`)
/// 6. primary physical NIC MAC (wired > wireless > other non-virtual)
/// 7. `machine-id`
pub fn detect_hardware_serial(ctx: &HardwareSerialProbeContext) -> Option<String> {
    // 1. Device tree serial-number
    for rel in [
        ctx.proc_root.join("device-tree/serial-number"),
        ctx.sys_root
            .join("firmware/devicetree/base/serial-number"),
    ] {
        if let Some(serial) = read_normalized_serial(&rel) {
            return Some(serial);
        }
    }

    // 2. SoC serial_number
    if let Some(serial) =
        read_normalized_serial(&ctx.sys_root.join("bus/soc/devices/soc0/serial_number"))
    {
        return Some(serial);
    }

    // 3. /proc/cpuinfo Serial
    if let Some(cpuinfo) = read_bounded_lossy(&ctx.proc_root.join("cpuinfo")) {
        if let Some(serial) = parse_cpuinfo_serial(&cpuinfo) {
            return Some(serial);
        }
    }

    // 4. DMI product_serial / board_serial
    for rel in ["class/dmi/id/product_serial", "class/dmi/id/board_serial"] {
        if let Some(serial) = read_normalized_serial(&ctx.sys_root.join(rel)) {
            return Some(serial);
        }
    }

    // 5. mmcblk*/device/serial (prefer MMC over SD)
    if let Some(serial) = detect_mmc_serial(&ctx.sys_root) {
        return Some(serial);
    }

    // 6. Primary physical NIC MAC
    if let Some(serial) = detect_primary_nic_mac_serial(&ctx.sys_root) {
        return Some(serial);
    }

    // 7. machine-id fallback
    for path in [
        ctx.etc_root.join("machine-id"),
        ctx.var_root.join("lib/dbus/machine-id"),
    ] {
        if let Some(serial) = read_normalized_serial(&path) {
            return Some(serial);
        }
    }

    None
}

fn truncate_to_utf16_len(s: &str, max_utf16: usize) -> &str {
    let mut used = 0usize;
    let mut end = 0usize;
    for (idx, ch) in s.char_indices() {
        let ch_len = ch.len_utf16();
        if used + ch_len > max_utf16 {
            break;
        }
        used += ch_len;
        end = idx + ch.len_utf8();
    }
    &s[..end]
}

fn split_existing_serial_suffix<'a>(
    base: &'a str,
    serial: &str,
) -> Option<(&'a str, &'a str, &'a str)> {
    let serial_byte_len = serial.len();
    if base.len() <= serial_byte_len {
        return None;
    }
    let serial_start = base.len() - serial_byte_len;
    if !base.is_char_boundary(serial_start) {
        return None;
    }
    let existing_serial = &base[serial_start..];
    if !existing_serial.eq_ignore_ascii_case(serial) {
        return None;
    }
    let before = &base[..serial_start];
    let sep = if before.ends_with('-') {
        "-"
    } else if before.ends_with('_') {
        "_"
    } else {
        return None;
    };
    let prefix = &before[..before.len() - sep.len()];
    Some((prefix, sep, existing_serial))
}

fn format_prefix_with_suffix(raw_prefix: &str, sep: &str, serial: &str) -> String {
    let suffix = format!("{sep}{serial}");
    let suffix_utf16 = suffix.encode_utf16().count();
    if suffix_utf16 >= MAX_ENROLLMENT_HOSTNAME_UTF16_LEN {
        return truncate_to_utf16_len(serial, MAX_ENROLLMENT_HOSTNAME_UTF16_LEN).to_string();
    }
    let max_prefix_utf16 = MAX_ENROLLMENT_HOSTNAME_UTF16_LEN - suffix_utf16;
    let prefix_raw = truncate_to_utf16_len(raw_prefix, max_prefix_utf16);
    let prefix = prefix_raw.trim_end_matches(|c: char| c == '-' || c == '_' || c.is_whitespace());
    if prefix.is_empty() {
        return truncate_to_utf16_len(serial, MAX_ENROLLMENT_HOSTNAME_UTF16_LEN).to_string();
    }
    format!("{prefix}{suffix}")
}

/// Formats `<base_hostname>-<serial>` with deduplication and UTF-16-safe prefix truncation
/// so `-<serial>` (or an existing `-<serial>` / `_<serial>` suffix) is always preserved
/// within `MAX_ENROLLMENT_HOSTNAME_UTF16_LEN` (64 UTF-16 code units, matching server storage).
pub fn format_aikvm_hostname(base_hostname: &str, serial: Option<&str>) -> String {
    let base = base_hostname.trim();
    let base = if base.is_empty() { "unknown-host" } else { base };
    let Some(serial) = serial.map(str::trim).filter(|s| !s.is_empty()) else {
        return truncate_to_utf16_len(base, MAX_ENROLLMENT_HOSTNAME_UTF16_LEN).to_string();
    };
    if base.eq_ignore_ascii_case(serial) {
        return truncate_to_utf16_len(base, MAX_ENROLLMENT_HOSTNAME_UTF16_LEN).to_string();
    }
    if let Some((prefix, sep, existing_serial)) = split_existing_serial_suffix(base, serial) {
        return format_prefix_with_suffix(prefix, sep, existing_serial);
    }
    format_prefix_with_suffix(base, "-", serial)
}

/// Computes the enrollment hostname for a given host base name and probe context.
/// Non-AIKVM hosts always return their unmodified `base_hostname`.
pub fn enrollment_hostname_for_host(
    base_hostname: &str,
    ctx: &HardwareSerialProbeContext,
) -> String {
    if !is_aikvm_enrollment_host(ctx) {
        return base_hostname.to_string();
    }
    let serial = detect_hardware_serial(ctx);
    format_aikvm_hostname(base_hostname, serial.as_deref())
}

/// Computes the enrollment hostname for the current host using the specified state directory.
pub fn enrollment_hostname_fallback_in_state_dir(state_dir: &Path) -> String {
    let base = crate::config::host_name_fallback();
    let ctx = HardwareSerialProbeContext::host_default_with_state_dir(Some(state_dir));
    enrollment_hostname_for_host(&base, &ctx)
}

/// Computes the enrollment hostname for the current host environment (default state directory).
pub fn enrollment_hostname_fallback() -> String {
    let base = crate::config::host_name_fallback();
    let ctx = HardwareSerialProbeContext::host_default();
    enrollment_hostname_for_host(&base, &ctx)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct TestTempDir(PathBuf);

    impl TestTempDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("imcodes_hwid_test_{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestTempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn write_file(path: &Path, content: &[u8]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
    }

    #[test]
    fn normalize_rejects_placeholders_zeros_fs_and_keeps_tail_for_long_serials() {
        for bad in [
            "",
            "   \0\n",
            "0x00000000",
            "0000000000000000",
            "ffffffff",
            "FF:FF:FF:FF:FF:FF",
            "00:00:00:00:00:00",
            "To be filled by O.E.M.",
            "Default string",
            "Not Specified",
            "Not Applicable",
            "System Serial Number",
            "Chassis Serial Number",
            "Board Serial Number",
            "N/A",
            "NA",
            "None",
            "null",
            "unknown",
            "invalid",
            "0123456789",
            "1234567890",
            "abc",
        ] {
            assert_eq!(
                normalize_hardware_serial(bad),
                None,
                "expected placeholder rejection for {bad:?}"
            );
        }

        assert_eq!(
            normalize_hardware_serial("0x016f41b1\n"),
            Some("016f41b1".to_string())
        );
        assert_eq!(
            normalize_hardware_serial("00000000a1b2c3d4\0"),
            Some("a1b2c3d4".to_string())
        );
        assert_eq!(
            normalize_hardware_serial("02:ec:53:79:c7:94\n"),
            Some("02ec5379c794".to_string())
        );
        assert_eq!(
            normalize_hardware_serial("7a03c66dd0f141878898a1e9573664c2\n"),
            Some("573664c2".to_string())
        );
        assert_eq!(
            normalize_hardware_serial("0000000000001234"),
            Some("00001234".to_string())
        );
    }

    #[test]
    fn onecloud_real_device_shape_uses_mmc_serial_and_ignores_zero_cpuinfo() {
        let tmp = TestTempDir::new();
        let ctx = HardwareSerialProbeContext::isolated(tmp.path());
        write_file(&ctx.etc_root.join("one-kvm/one-kvm.db"), b"sqlite");
        write_file(
            &ctx.proc_root.join("cpuinfo"),
            b"Hardware\t: Amlogic\nSerial\t\t: 0000000000000000\n",
        );
        write_file(&ctx.sys_root.join("block/mmcblk1/device/type"), b"MMC\n");
        write_file(
            &ctx.sys_root.join("block/mmcblk1/device/serial"),
            b"0x016f41b1\n",
        );
        write_file(
            &ctx.sys_root.join("class/net/eth0/address"),
            b"02:ec:53:79:c7:94\n",
        );
        write_file(
            &ctx.etc_root.join("machine-id"),
            b"7a03c66dd0f141878898a1e9573664c2\n",
        );

        assert!(is_aikvm_enrollment_host(&ctx));
        assert_eq!(detect_hardware_serial(&ctx), Some("016f41b1".to_string()));
        assert_eq!(
            enrollment_hostname_for_host("onecloud", &ctx),
            "onecloud-016f41b1"
        );
    }

    #[test]
    fn full_priority_chain_and_placeholder_fallthrough_work_in_strict_order() {
        let tmp = TestTempDir::new();
        let ctx = HardwareSerialProbeContext::isolated(tmp.path());

        // Seed all 7 tiers from lowest to highest, asserting each higher tier wins cleanly.
        write_file(
            &ctx.var_root.join("lib/dbus/machine-id"),
            b"1111222233334444555566667777aaaa\n",
        );
        assert_eq!(detect_hardware_serial(&ctx), Some("7777aaaa".to_string()));

        write_file(
            &ctx.etc_root.join("machine-id"),
            b"1111222233334444555566667777bbbb\n",
        );
        assert_eq!(detect_hardware_serial(&ctx), Some("7777bbbb".to_string()));

        // Virtual/loopback/wireless vs wired NIC priority
        write_file(&ctx.sys_root.join("class/net/lo/address"), b"00:00:00:00:00:00\n");
        write_file(&ctx.sys_root.join("class/net/docker0/address"), b"02:42:ac:11:00:01\n");
        write_file(&ctx.sys_root.join("class/net/usb0/address"), b"02:aa:bb:cc:dd:ee\n");
        write_file(&ctx.sys_root.join("class/net/wlan0/address"), b"aa:bb:cc:11:22:33\n");
        assert_eq!(detect_hardware_serial(&ctx), Some("aabbcc112233".to_string()));

        write_file(&ctx.sys_root.join("class/net/eth0/address"), b"de:ad:be:ef:00:01\n");
        assert_eq!(detect_hardware_serial(&ctx), Some("deadbeef0001".to_string()));

        // Removable SD card vs soldered MMC preference
        write_file(&ctx.sys_root.join("block/mmcblk0/device/type"), b"SD\n");
        write_file(&ctx.sys_root.join("block/mmcblk0/device/serial"), b"0x11111111\n");
        assert_eq!(detect_hardware_serial(&ctx), Some("11111111".to_string()));

        write_file(&ctx.sys_root.join("block/mmcblk1/device/type"), b"MMC\n");
        write_file(&ctx.sys_root.join("block/mmcblk1/device/serial"), b"0x22222222\n");
        assert_eq!(detect_hardware_serial(&ctx), Some("22222222".to_string()));

        // DMI board_serial, then product_serial (with placeholder fallthrough)
        write_file(&ctx.sys_root.join("class/dmi/id/product_serial"), b"To be filled by O.E.M.\n");
        write_file(&ctx.sys_root.join("class/dmi/id/board_serial"), b"BOARD9876\n");
        assert_eq!(detect_hardware_serial(&ctx), Some("board9876".to_string()));

        write_file(&ctx.sys_root.join("class/dmi/id/product_serial"), b"PROD5432\n");
        assert_eq!(detect_hardware_serial(&ctx), Some("prod5432".to_string()));

        // /proc/cpuinfo Serial
        write_file(&ctx.proc_root.join("cpuinfo"), b"Serial\t: 0000000000000000\n");
        assert_eq!(detect_hardware_serial(&ctx), Some("prod5432".to_string()));
        write_file(&ctx.proc_root.join("cpuinfo"), b"Serial\t: 00000000dead1234\n");
        assert_eq!(detect_hardware_serial(&ctx), Some("dead1234".to_string()));

        // soc0/serial_number
        write_file(&ctx.sys_root.join("bus/soc/devices/soc0/serial_number"), b"Default string\n");
        assert_eq!(detect_hardware_serial(&ctx), Some("dead1234".to_string()));
        write_file(&ctx.sys_root.join("bus/soc/devices/soc0/serial_number"), b"SOC778899\n");
        assert_eq!(detect_hardware_serial(&ctx), Some("soc778899".to_string()));

        // device-tree serial-number (sys/firmware fallback then /proc/device-tree)
        write_file(&ctx.sys_root.join("firmware/devicetree/base/serial-number"), b"00000000a1b2c3d4\0");
        assert_eq!(detect_hardware_serial(&ctx), Some("a1b2c3d4".to_string()));
        write_file(&ctx.proc_root.join("device-tree/serial-number"), b"00000000f1e2d3c4\0");
        assert_eq!(detect_hardware_serial(&ctx), Some("f1e2d3c4".to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn sysfs_directory_symlinks_are_followed_cleanly() {
        let tmp = TestTempDir::new();
        let ctx = HardwareSerialProbeContext::isolated(tmp.path());
        let real_mmc = tmp.path().join("devices/mmc1");
        write_file(&real_mmc.join("device/type"), b"MMC\n");
        write_file(&real_mmc.join("device/serial"), b"0x0abc1234\n");
        fs::create_dir_all(ctx.sys_root.join("block")).unwrap();
        std::os::unix::fs::symlink(&real_mmc, ctx.sys_root.join("block/mmcblk1")).unwrap();

        let real_nic = tmp.path().join("devices/net-eth0");
        write_file(&real_nic.join("address"), b"02:11:22:33:44:55\n");
        fs::create_dir_all(ctx.sys_root.join("class/net")).unwrap();
        std::os::unix::fs::symlink(&real_nic, ctx.sys_root.join("class/net/eth0")).unwrap();

        assert_eq!(detect_hardware_serial(&ctx), Some("0abc1234".to_string()));
        fs::remove_file(real_mmc.join("device/serial")).unwrap();
        assert_eq!(detect_hardware_serial(&ctx), Some("021122334455".to_string()));
    }

    #[test]
    fn non_aikvm_and_disabled_hosts_never_append_serial() {
        let tmp = TestTempDir::new();
        let mut ctx = HardwareSerialProbeContext::isolated(tmp.path());
        write_file(&ctx.etc_root.join("machine-id"), b"7a03c66dd0f141878898a1e9573664c2\n");

        assert!(!is_aikvm_enrollment_host(&ctx));
        assert_eq!(enrollment_hostname_for_host("my-mac", &ctx), "my-mac");

        // Explicit env disable overrides appliance marker
        write_file(&ctx.etc_root.join("kvmd/main.yaml"), b"kvmd: {}\n");
        assert!(is_aikvm_enrollment_host(&ctx));
        ctx.env_overrides = Some(vec![("IMCODES_KVM_DRIVER".to_string(), "none".to_string())]);
        assert!(!is_aikvm_enrollment_host(&ctx));
        assert_eq!(enrollment_hostname_for_host("pikvm", &ctx), "pikvm");

        // Explicit aikvm.json disable also suppresses serial suffix
        ctx.env_overrides = Some(Vec::new());
        fs::remove_dir_all(ctx.etc_root.join("kvmd")).unwrap();
        write_file(
            &ctx.state_dir.as_ref().unwrap().join(AIKVM_CONFIG_FILENAME),
            br#"{"driver":"disabled"}"#,
        );
        assert!(!is_aikvm_enrollment_host(&ctx));
        assert_eq!(enrollment_hostname_for_host("linux-box", &ctx), "linux-box");

        // USB gadget /dev/hidg0 triggers AIKVM detection
        fs::remove_file(ctx.state_dir.as_ref().unwrap().join(AIKVM_CONFIG_FILENAME)).unwrap();
        write_file(&ctx.dev_root.join("hidg0"), b"");
        assert!(is_aikvm_enrollment_host(&ctx));
        assert_eq!(enrollment_hostname_for_host("nanokvm", &ctx), "nanokvm-573664c2");

        // Explicit env URL triggers AIKVM detection
        fs::remove_file(ctx.dev_root.join("hidg0")).unwrap();
        ctx.env_overrides = Some(vec![(
            "IMCODES_KVM_URL".to_string(),
            "http://127.0.0.1:8080".to_string(),
        )]);
        assert!(is_aikvm_enrollment_host(&ctx));
        assert_eq!(enrollment_hostname_for_host("jetkvm", &ctx), "jetkvm-573664c2");
    }

    #[test]
    fn format_deduplicates_and_truncates_utf8_prefix_while_preserving_serial() {
        assert_eq!(
            format_aikvm_hostname("onecloud", Some("016f41b1")),
            "onecloud-016f41b1"
        );
        assert_eq!(
            format_aikvm_hostname("onecloud-016f41b1", Some("016f41b1")),
            "onecloud-016f41b1"
        );
        assert_eq!(
            format_aikvm_hostname("ONECLOUD-016F41B1", Some("016f41b1")),
            "ONECLOUD-016F41B1"
        );
        assert_eq!(
            format_aikvm_hostname("onecloud_016f41b1", Some("016f41b1")),
            "onecloud_016f41b1"
        );
        assert_eq!(
            format_aikvm_hostname("016f41b1", Some("016f41b1")),
            "016f41b1"
        );
        assert_eq!(format_aikvm_hostname("onecloud", None), "onecloud");

        let long_ascii = "a".repeat(80);
        let formatted_ascii = format_aikvm_hostname(&long_ascii, Some("016f41b1"));
        assert_eq!(formatted_ascii.chars().count(), MAX_ENROLLMENT_HOSTNAME_CHARS);
        assert!(formatted_ascii.ends_with("-016f41b1"));

        let long_utf8 = "测试节点-".repeat(20);
        let formatted_utf8 = format_aikvm_hostname(&long_utf8, Some("016f41b1"));
        assert!(formatted_utf8.encode_utf16().count() <= MAX_ENROLLMENT_HOSTNAME_UTF16_LEN);
        assert!(formatted_utf8.ends_with("-016f41b1"));
        assert!(!formatted_utf8.ends_with("--016f41b1"));

        // Overlong names already carrying a matching -serial / _serial suffix must preserve it.
        let overlong_dash = format!("{}-016F41B1", "a".repeat(80));
        let fixed_dash = format_aikvm_hostname(&overlong_dash, Some("016f41b1"));
        assert_eq!(fixed_dash.encode_utf16().count(), MAX_ENROLLMENT_HOSTNAME_UTF16_LEN);
        assert!(fixed_dash.ends_with("-016F41B1"));
        assert_eq!(fixed_dash.len(), 64);

        let overlong_underscore = format!("{}_016F41B1", "a".repeat(80));
        let fixed_underscore = format_aikvm_hostname(&overlong_underscore, Some("016f41b1"));
        assert_eq!(
            fixed_underscore.encode_utf16().count(),
            MAX_ENROLLMENT_HOSTNAME_UTF16_LEN
        );
        assert!(fixed_underscore.ends_with("_016F41B1"));

        // Non-BMP prefixes must be budgeted by UTF-16 code units so server slice(0, 64) keeps serial.
        let emoji_with_suffix = format!("{}-016f41b1", "🚀".repeat(28));
        let fixed_emoji_suffix = format_aikvm_hostname(&emoji_with_suffix, Some("016f41b1"));
        assert!(fixed_emoji_suffix.encode_utf16().count() <= MAX_ENROLLMENT_HOSTNAME_UTF16_LEN);
        assert_eq!(fixed_emoji_suffix.encode_utf16().count(), 63);
        assert!(fixed_emoji_suffix.ends_with("-016f41b1"));

        let emoji_base = "🚀".repeat(35);
        let formatted_emoji = format_aikvm_hostname(&emoji_base, Some("016f41b1"));
        assert!(formatted_emoji.encode_utf16().count() <= MAX_ENROLLMENT_HOSTNAME_UTF16_LEN);
        assert_eq!(formatted_emoji.encode_utf16().count(), 63);
        assert!(formatted_emoji.ends_with("-016f41b1"));

        let emoji_no_serial = format_aikvm_hostname(&"🚀".repeat(40), None);
        assert_eq!(emoji_no_serial.encode_utf16().count(), MAX_ENROLLMENT_HOSTNAME_UTF16_LEN);
    }

    #[cfg(unix)]
    #[test]
    fn mac_layer_skips_virtual_sysfs_net_interfaces_and_keeps_physical() {
        let tmp = TestTempDir::new();
        let ctx = HardwareSerialProbeContext::isolated(tmp.path());
        write_file(
            &ctx.etc_root.join("machine-id"),
            b"1111222233334444555566667777aaaa\n",
        );

        let virt_br0 = ctx.sys_root.join("devices/virtual/net/br0");
        write_file(&virt_br0.join("address"), b"02:01:02:03:04:05\n");
        let virt_eth0 = ctx.sys_root.join("devices/virtual/net/eth0");
        write_file(&virt_eth0.join("address"), b"02:aa:bb:cc:dd:ee\n");

        let net_dir = ctx.sys_root.join("class/net");
        fs::create_dir_all(&net_dir).unwrap();
        std::os::unix::fs::symlink("../../devices/virtual/net/br0", net_dir.join("br0")).unwrap();
        std::os::unix::fs::symlink("../../devices/virtual/net/eth0", net_dir.join("eth0"))
            .unwrap();
        assert!(virt_br0.join("address").is_file());
        assert!(net_dir.join("br0/address").is_file());
        assert!(net_dir.join("eth0/address").is_file());

        // Only virtual interfaces exist -> must fall back to machine-id.
        assert_eq!(detect_hardware_serial(&ctx), Some("7777aaaa".to_string()));

        // Adding a physical wireless NIC must beat both virtual br0 and virtual eth0.
        let phys_wlan0 = ctx.sys_root.join("devices/platform/soc/net/wlan0");
        write_file(&phys_wlan0.join("address"), b"04:11:22:33:44:55\n");
        std::os::unix::fs::symlink(
            "../../devices/platform/soc/net/wlan0",
            net_dir.join("wlan0"),
        )
        .unwrap();
        assert!(net_dir.join("wlan0/address").is_file());
        assert_eq!(detect_hardware_serial(&ctx), Some("041122334455".to_string()));
    }

    #[test]
    fn aikvm_config_aliases_env_vars_and_state_dir_precedence_match_driver() {
        let tmp = TestTempDir::new();
        let mut ctx = HardwareSerialProbeContext::isolated(tmp.path());
        write_file(
            &ctx.etc_root.join("machine-id"),
            b"1111222233334444555566667777aaaa\n",
        );
        let state_dir = ctx.state_dir.clone().unwrap();

        // baseUrl alias enables detection without markers.
        write_file(
            &state_dir.join(AIKVM_CONFIG_FILENAME),
            br#"{"baseUrl":"http://127.0.0.1:8080"}"#,
        );
        assert!(is_aikvm_enrollment_host(&ctx));
        assert_eq!(enrollment_hostname_for_host("box", &ctx), "box-7777aaaa");

        // msdDir / gadgetPath / autoCreateGadget enable detection.
        write_file(
            &state_dir.join(AIKVM_CONFIG_FILENAME),
            br#"{"msdDir":"/var/lib/msd"}"#,
        );
        assert!(is_aikvm_enrollment_host(&ctx));
        write_file(
            &state_dir.join(AIKVM_CONFIG_FILENAME),
            br#"{"gadgetPath":"/sys/kernel/config/usb_gadget/g1"}"#,
        );
        assert!(is_aikvm_enrollment_host(&ctx));
        write_file(
            &state_dir.join(AIKVM_CONFIG_FILENAME),
            br#"{"autoCreateGadget":true}"#,
        );
        assert!(is_aikvm_enrollment_host(&ctx));

        // Explicit driver="none" overrides IMCODES_KVM_MSD_DIR env var and markers.
        write_file(
            &state_dir.join(AIKVM_CONFIG_FILENAME),
            br#"{"driver":"none"}"#,
        );
        write_file(&ctx.etc_root.join("kvmd/main.yaml"), b"kvmd: {}\n");
        ctx.env_overrides = Some(vec![(
            "IMCODES_KVM_MSD_DIR".to_string(),
            "/var/lib/msd".to_string(),
        )]);
        assert!(!is_aikvm_enrollment_host(&ctx));
        assert_eq!(enrollment_hostname_for_host("box", &ctx), "box");

        // Explicit IMCODES_KVM_DRIVER overrides file driver="none".
        ctx.env_overrides = Some(vec![(
            "IMCODES_KVM_DRIVER".to_string(),
            "v4l2_hid".to_string(),
        )]);
        assert!(is_aikvm_enrollment_host(&ctx));

        // Explicit env MSD_DIR / GADGET_PATH / AUTO_GADGET enable when driver is unset.
        fs::remove_dir_all(ctx.etc_root.join("kvmd")).unwrap();
        fs::remove_file(state_dir.join(AIKVM_CONFIG_FILENAME)).unwrap();
        for (k, v) in [
            ("IMCODES_KVM_MSD_DIR", "/var/lib/msd"),
            ("IMCODES_KVM_GADGET_PATH", "/sys/kernel/config/usb_gadget/g1"),
            ("IMCODES_KVM_AUTO_GADGET", "true"),
        ] {
            ctx.env_overrides = Some(vec![(k.to_string(), v.to_string())]);
            assert!(is_aikvm_enrollment_host(&ctx), "expected {k} to enable AIKVM");
        }
        ctx.env_overrides = Some(vec![(
            "IMCODES_KVM_AUTO_GADGET".to_string(),
            "false".to_string(),
        )]);
        assert!(!is_aikvm_enrollment_host(&ctx));
    }

    #[test]
    fn hid_serial_env_aliases_and_independent_boolean_flags_do_not_shadow_each_other() {
        let tmp = TestTempDir::new();
        let mut ctx = HardwareSerialProbeContext::isolated(tmp.path());
        write_file(&ctx.sys_root.join("block/mmcblk1/device/type"), b"MMC\n");
        write_file(
            &ctx.sys_root.join("block/mmcblk1/device/serial"),
            b"0x016f41b1\n",
        );

        let cases: &[(&[(&str, &str)], &str)] = &[
            (&[(ENV_KVM_HID_SERIAL_DEV, "/dev/ttyUSB0")], "box-016f41b1"),
            (&[("IMCODES_KVM_HID_SERIAL_DEVICE", "/dev/ttyUSB0")], "box-016f41b1"),
            (&[("IMCODES_KVM_ENABLE_UI_SERIAL", "1")], "box-016f41b1"),
            (
                &[
                    ("IMCODES_KVM_AUTO_GADGET", "0"),
                    ("IMCODES_KVM_ENABLE_UI_SERIAL", "1"),
                ],
                "box-016f41b1",
            ),
            (
                &[
                    ("IMCODES_KVM_AUTO_GADGET", "1"),
                    ("IMCODES_KVM_ENABLE_UI_SERIAL", "0"),
                ],
                "box-016f41b1",
            ),
            (
                &[
                    ("IMCODES_KVM_AUTO_GADGET", "0"),
                    ("IMCODES_KVM_ENABLE_UI_SERIAL", "0"),
                ],
                "box",
            ),
            (
                &[
                    ("IMCODES_KVM_DRIVER", "none"),
                    ("IMCODES_KVM_HID_SERIAL_DEVICE", "/dev/ttyUSB0"),
                    ("IMCODES_KVM_ENABLE_UI_SERIAL", "1"),
                ],
                "box",
            ),
        ];

        for (envs, expected) in cases {
            ctx.env_overrides = Some(
                envs.iter()
                    .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
                    .collect(),
            );
            assert_eq!(
                enrollment_hostname_for_host("box", &ctx),
                *expected,
                "unexpected enrollment hostname for envs {envs:?}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn fifo_config_and_serial_files_are_skipped_without_blocking() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::sync::mpsc;
        use std::time::Duration;

        fn mkfifo(path: &Path) {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            let c_path = CString::new(path.as_os_str().as_bytes()).unwrap();
            let rc = unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) };
            assert_eq!(rc, 0, "mkfifo failed for {}: {}", path.display(), std::io::Error::last_os_error());
        }

        let tmp = TestTempDir::new();
        let ctx = HardwareSerialProbeContext::isolated(tmp.path());
        let state_dir = ctx.state_dir.clone().unwrap();
        mkfifo(&state_dir.join(AIKVM_CONFIG_FILENAME));
        mkfifo(&ctx.proc_root.join("device-tree/serial-number"));
        write_file(
            &ctx.etc_root.join("machine-id"),
            b"1111222233334444555566667777cccc\n",
        );

        let ctx_non_aikvm = ctx.clone();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(enrollment_hostname_for_host("box", &ctx_non_aikvm));
        });
        assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap(), "box");

        // Fallback to onekvm.json must still work and FIFO serial-number must fall through to machine-id.
        write_file(
            &state_dir.join(LEGACY_ONEKVM_CONFIG_FILENAME),
            br#"{"driver":"v4l2_hid"}"#,
        );
        let ctx_aikvm = ctx.clone();
        let (tx2, rx2) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx2.send(enrollment_hostname_for_host("box", &ctx_aikvm));
        });
        assert_eq!(
            rx2.recv_timeout(Duration::from_secs(2)).unwrap(),
            "box-7777cccc"
        );
    }
}
