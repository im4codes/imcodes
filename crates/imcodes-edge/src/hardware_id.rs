//! Local, side-effect-free AIKVM detection and hardware serial probing for
//! default controlled-node enrollment hostnames.

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::config::default_state_dir;
use crate::kvm::driver::{AIKVM_CONFIG_FILENAME, LEGACY_ONEKVM_CONFIG_FILENAME};

pub const MAX_ENROLLMENT_HOSTNAME_CHARS: usize = 64;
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
        Self {
            proc_root: PathBuf::from("/proc"),
            sys_root: PathBuf::from("/sys"),
            etc_root: PathBuf::from("/etc"),
            dev_root: PathBuf::from("/dev"),
            var_root: PathBuf::from("/var"),
            state_dir: Some(default_state_dir()),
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

fn read_bounded_bytes(path: &Path) -> Option<Vec<u8>> {
    let file = File::open(path).ok()?;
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

fn check_aikvm_config_file(state_dir: &Path) -> Option<bool> {
    let raw = read_bounded_lossy(&state_dir.join(AIKVM_CONFIG_FILENAME))
        .or_else(|| read_bounded_lossy(&state_dir.join(LEGACY_ONEKVM_CONFIG_FILENAME)))?;
    let parsed: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let obj = parsed.as_object()?;
    for key in ["driver", "backend"] {
        if let Some(val) = obj.get(key).and_then(|v| v.as_str()).map(str::trim) {
            if !val.is_empty() {
                return Some(!is_disabled_driver(val));
            }
        }
    }
    for key in [
        "url",
        "videoDevice",
        "video_device",
        "hidSerialDev",
        "hidSerialDevice",
        "hid_serial_device",
        "gadgetPath",
    ] {
        if obj
            .get(key)
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.trim().is_empty())
        {
            return Some(true);
        }
    }
    None
}

/// Fast, strictly local, side-effect-free AIKVM host detection used during enrollment.
pub fn is_aikvm_enrollment_host(ctx: &HardwareSerialProbeContext) -> bool {
    if let Some(driver) = read_first_env(ctx, &["IMCODES_KVM_DRIVER", "IMCODES_KVM_BACKEND"]) {
        return !is_disabled_driver(&driver);
    }
    if read_first_env(
        ctx,
        &[
            "IMCODES_KVM_URL",
            "IMCODES_ONEKVM_URL",
            "IMCODES_KVM_VIDEO_DEVICE",
            "IMCODES_KVM_HID_SERIAL_DEV",
            "IMCODES_KVM_HID_SERIAL_DEVICE",
        ],
    )
    .is_some()
    {
        return true;
    }
    if let Some(ref state_dir) = ctx.state_dir {
        if let Some(configured) = check_aikvm_config_file(state_dir) {
            return configured;
        }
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

fn detect_primary_nic_mac_serial(sys_root: &Path) -> Option<String> {
    let net_dir = sys_root.join("class/net");
    let entries = std::fs::read_dir(&net_dir).ok()?;
    let mut ifaces: Vec<(u8, String, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_string();
            if is_virtual_net_interface(&name) {
                return None;
            }
            Some((net_interface_priority(&name), name, entry.path()))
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

/// Formats `<base_hostname>-<serial>` with deduplication and char-safe prefix truncation
/// so `-<serial>` is always preserved within `MAX_ENROLLMENT_HOSTNAME_CHARS` (64 chars).
pub fn format_aikvm_hostname(base_hostname: &str, serial: Option<&str>) -> String {
    let base = base_hostname.trim();
    let base = if base.is_empty() { "unknown-host" } else { base };
    let Some(serial) = serial.map(str::trim).filter(|s| !s.is_empty()) else {
        return base.chars().take(MAX_ENROLLMENT_HOSTNAME_CHARS).collect();
    };
    let base_lower = base.to_ascii_lowercase();
    let serial_lower = serial.to_ascii_lowercase();
    if base_lower == serial_lower
        || base_lower.ends_with(&format!("-{serial_lower}"))
        || base_lower.ends_with(&format!("_{serial_lower}"))
    {
        return base.chars().take(MAX_ENROLLMENT_HOSTNAME_CHARS).collect();
    }

    let suffix = format!("-{serial}");
    let suffix_len = suffix.chars().count();
    let max_prefix = MAX_ENROLLMENT_HOSTNAME_CHARS.saturating_sub(suffix_len);
    let prefix_raw: String = base.chars().take(max_prefix).collect();
    let prefix = prefix_raw.trim_end_matches(|c: char| c == '-' || c == '_' || c.is_whitespace());
    if prefix.is_empty() {
        return serial.chars().take(MAX_ENROLLMENT_HOSTNAME_CHARS).collect();
    }
    format!("{prefix}{suffix}")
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

/// Computes the enrollment hostname for the current host environment.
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
        assert!(formatted_utf8.chars().count() <= MAX_ENROLLMENT_HOSTNAME_CHARS);
        assert!(formatted_utf8.ends_with("-016f41b1"));
        assert!(!formatted_utf8.ends_with("--016f41b1"));
    }
}
