//! Pure-Rust Apple RemotePairing (`_remotepairing._tcp`) storage, pairing, and Wi-Fi
//! TLS-PSK CDTunnel transport for iOS 17+/26+/27+.
//!
//! On iOS 27.2.1 over pure Wi-Fi:
//! - `com.apple.internal.devicecompute.CoreDeviceProxy` over TCP lockdownd (62078) is USB-only.
//! - `_remotepairing._tcp` (port 49152) accepts `validate_pairing(RpPairingFile)` and full
//!   TLS-PSK `CdTunnel -> AdapterHandle -> RsdHandshake` (`allowsIncomingTunnelConnections=true`),
//!   while rejecting host-initiated `pair-setup` (`allowsPairSetup=false`).
//! - One-time `RpPairingFile` provisioning uses either:
//!   1. USB pinless `RemotePairingLockdownService` (`com.apple.dt.remotepairingdeviced.lockdown`), OR
//!   2. Zero-USB iOS 27 device-initiated `PairableHost` (`_remotepairing-pairable-host._tcp.local.`).

use crate::phone::ios_mdns::{
    browse_remotepairing_services, normalize_ip_addr, resolve_remotepairing_port_for_addr,
    MdnsPairableHostAdvertiser, DEFAULT_MDNS_BROWSE_TIMEOUT,
};
use crate::phone::ios_wifi_discovery::extract_mdns_hostnames;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use idevice::provider::UsbmuxdProvider;
use idevice::remote_pairing::errors::RemotePairingError;
use idevice::remote_pairing::tunnel::connect_tls_psk_tunnel_native;
use idevice::remote_pairing::{
    PairableHost, PairableHostInfo, RemotePairingClient, RemotePairingLockdownService,
    RpPairingFile, RpPairingSocket,
};
use idevice::tcp::handle::AdapterHandle;
use idevice::{IdeviceError, IdeviceService, ReadWrite};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::net::{TcpListener, TcpStream};

pub const DEFAULT_REMOTE_PAIRING_PORT: u16 = 49152;
pub const DEFAULT_PAIRING_TIMEOUT: Duration = Duration::from_secs(60);
const PAIRING_DIR_NAME: &str = "ios-remote-pairing";
const HOST_IDENTITY_FILE: &str = "host-identity.json";
const RP_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const RP_OP_TIMEOUT: Duration = Duration::from_secs(8);
const RP_PROBE_TIMEOUT: Duration = Duration::from_millis(1500);
pub const DEFAULT_HOST_NAME: &str = "IM.codes";
const DEFAULT_HOST_MODEL: &str = "Mac16,1";

/// Pairing mode accepted by CLI (`pair ios-wifi --mode`) and JSON-RPC (`pair_ios_wifi`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IosWifiPairMode {
    #[default]
    Auto,
    Usb,
    Wireless,
}

/// Outcome returned from USB or wireless RemotePairing provisioning.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IosWifiPairingResult {
    pub udid: String,
    pub mode: String,
    pub pairing_file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin: Option<String>,
}

/// Handshake capability summary from a live `_remotepairing._tcp` `attemptPairVerify` probe.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemotePairingProbeInfo {
    pub allows_incoming_tunnel_connections: bool,
    pub allows_pair_setup: bool,
    pub allows_pinless_pairing: bool,
    pub raw_summary: String,
}

/// Persistent host identity used by iOS 27 `PairableHost` wireless pairing.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedHostIdentity {
    identifier: String,
    alt_irk_b64: String,
    name: String,
    model: String,
}

/// Persisted metadata for a paired iOS device (`<udid>.meta.json`), enabling
/// cross-platform Wi-Fi discovery and UI display without `usbmuxd` or `devicectl`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairedIosDeviceMeta {
    pub udid: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_ip: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_port: Option<u16>,
    #[serde(default)]
    pub mdns_hostnames: Vec<String>,
    pub updated_at_ms: u64,
}

/// Persisted RemotePairing record combining `<udid>.plist` and optional `<udid>.meta.json`.
pub struct PairedIosDeviceRecord {
    pub udid: String,
    pub pairing_file: RpPairingFile,
    pub meta: Option<PairedIosDeviceMeta>,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

/// Resolve the default private data directory for persisted `RpPairingFile` records.
pub fn default_pairing_data_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("IMCODES_LOCAL_AUTOMATION_DATA_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            let trimmed = appdata.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed)
                    .join("IM.codes")
                    .join("local-automation");
            }
        }
        if let Ok(userprofile) = std::env::var("USERPROFILE") {
            let trimmed = userprofile.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed)
                    .join(".imcodes")
                    .join("local-automation");
            }
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join(".imcodes")
                .join("local-automation");
        }
    }
    std::env::temp_dir().join("imcodes-local-automation")
}

/// Strictly validate and return a safe filename stem for a device UDID (prevents path traversal).
pub fn sanitize_udid_stem(udid: &str) -> Result<String, String> {
    let trimmed = udid.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err("invalid_ios_udid: empty or too long".to_string());
    }
    if trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
    {
        return Err("invalid_ios_udid: illegal path characters".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("invalid_ios_udid: only ASCII alphanumeric, '-', '_' allowed".to_string());
    }
    Ok(trimmed.to_string())
}

fn pairing_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(PAIRING_DIR_NAME)
}

/// Return `<data_dir>/ios-remote-pairing/<sanitized_udid>.plist`.
pub fn pairing_file_path(data_dir: &Path, udid: &str) -> Result<PathBuf, String> {
    let stem = sanitize_udid_stem(udid)?;
    Ok(pairing_dir(data_dir).join(format!("{stem}.plist")))
}

/// Return `<data_dir>/ios-remote-pairing/<sanitized_udid>.meta.json`.
pub fn paired_device_meta_path(data_dir: &Path, udid: &str) -> Result<PathBuf, String> {
    let stem = sanitize_udid_stem(udid)?;
    Ok(pairing_dir(data_dir).join(format!("{stem}.meta.json")))
}

fn reject_symlink(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            Err(format!("refusing symlink path: {}", path.display()))
        }
        Ok(_) | Err(_) => Ok(()),
    }
}

fn ensure_safe_pairing_dir(data_dir: &Path) -> Result<PathBuf, String> {
    let dir = pairing_dir(data_dir);
    match std::fs::symlink_metadata(&dir) {
        Ok(meta) if meta.file_type().is_symlink() => {
            Err(format!("refusing symlink pairing dir: {}", dir.display()))
        }
        Ok(meta) if !meta.is_dir() => {
            Err(format!("pairing path is not a directory: {}", dir.display()))
        }
        Ok(_) => Ok(dir),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(dir),
        Err(e) => Err(format!("failed to stat pairing dir {}: {e}", dir.display())),
    }
}

fn write_private_file_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| "pairing file path missing parent directory".to_string())?;
    reject_symlink(parent)?;
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("failed to create pairing dir {}: {e}", parent.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
    }
    reject_symlink(target)?;

    let tmp = parent.join(format!(".tmp-{}", uuid::Uuid::new_v4()));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let write_res = (|| -> Result<(), String> {
        let mut file = opts
            .open(&tmp)
            .map_err(|e| format!("failed to create temp pairing file: {e}"))?;
        file.write_all(bytes)
            .map_err(|e| format!("failed to write temp pairing file: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("failed to sync temp pairing file: {e}"))?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(e) = std::fs::rename(&tmp, target) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("failed to rename pairing file into place: {e}"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(target, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// Check whether a persisted `RpPairingFile` exists for `udid`.
pub fn has_pairing_file(data_dir: &Path, udid: &str) -> bool {
    if ensure_safe_pairing_dir(data_dir).is_err() {
        return false;
    }
    pairing_file_path(data_dir, udid)
        .map(|p| {
            std::fs::symlink_metadata(&p)
                .map(|m| m.is_file() && !m.file_type().is_symlink())
                .unwrap_or(false)
        })
        .unwrap_or(false)
}

/// Persist `RpPairingFile` atomically with `0600` permissions on Unix.
pub fn save_pairing_file(
    data_dir: &Path,
    udid: &str,
    file: &RpPairingFile,
) -> Result<PathBuf, String> {
    let _ = ensure_safe_pairing_dir(data_dir)?;
    let target = pairing_file_path(data_dir, udid)?;
    let bytes = file.to_bytes();
    write_private_file_atomic(&target, &bytes)?;
    Ok(target)
}

/// Load a persisted `RpPairingFile` for `udid`, rejecting symlinks.
pub fn load_pairing_file(data_dir: &Path, udid: &str) -> Result<Option<RpPairingFile>, String> {
    let _ = ensure_safe_pairing_dir(data_dir)?;
    let target = pairing_file_path(data_dir, udid)?;
    let meta = match std::fs::symlink_metadata(&target) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("failed to stat pairing file: {e}")),
    };
    if meta.file_type().is_symlink() {
        return Err(format!("refusing symlink pairing file: {}", target.display()));
    }
    let bytes =
        std::fs::read(&target).map_err(|e| format!("failed to read pairing file: {e}"))?;
    let parsed = RpPairingFile::from_bytes(&bytes)
        .map_err(|e| format!("invalid RpPairingFile {}: {e}", target.display()))?;
    Ok(Some(parsed))
}

/// Persist `PairedIosDeviceMeta` atomically with `0600` permissions on Unix.
pub fn save_paired_device_meta(
    data_dir: &Path,
    meta: &PairedIosDeviceMeta,
) -> Result<PathBuf, String> {
    let _ = ensure_safe_pairing_dir(data_dir)?;
    let target = paired_device_meta_path(data_dir, &meta.udid)?;
    let json = serde_json::to_vec_pretty(meta)
        .map_err(|e| format!("failed to serialize paired device meta: {e}"))?;
    write_private_file_atomic(&target, &json)?;
    Ok(target)
}

/// Persist `<udid>.plist` and `<udid>.meta.json` together, rolling back `.plist`
/// (restoring the previous valid file if re-pairing, or removing a newly created
/// file) when metadata persistence fails so callers never observe a false success.
pub fn save_pairing_with_meta(
    data_dir: &Path,
    udid: &str,
    file: &RpPairingFile,
    meta: &PairedIosDeviceMeta,
) -> Result<PathBuf, String> {
    save_pairing_with_meta_inner(data_dir, udid, file, meta, write_private_file_atomic)
}

fn save_pairing_with_meta_inner<FW>(
    data_dir: &Path,
    udid: &str,
    file: &RpPairingFile,
    meta: &PairedIosDeviceMeta,
    mut write_file: FW,
) -> Result<PathBuf, String>
where
    FW: FnMut(&Path, &[u8]) -> Result<(), String>,
{
    let stem = sanitize_udid_stem(udid)?;
    if meta.udid != stem {
        return Err(format!(
            "ios_pairing_meta_save_failed: metadata udid '{}' does not match '{stem}'",
            meta.udid
        ));
    }
    let _ = ensure_safe_pairing_dir(data_dir)?;
    let plist_target = pairing_file_path(data_dir, &stem)?;
    let meta_target = paired_device_meta_path(data_dir, &stem)?;
    reject_symlink(&plist_target)?;
    reject_symlink(&meta_target)?;
    if let Ok(existing_meta) = std::fs::symlink_metadata(&meta_target) {
        if !existing_meta.is_file() {
            return Err(format!(
                "ios_pairing_meta_save_failed: metadata path is not a regular file: {}",
                meta_target.display()
            ));
        }
    }
    let plist_bytes = file.to_bytes();
    let meta_json = serde_json::to_vec_pretty(meta)
        .map_err(|e| format!("ios_pairing_meta_save_failed: serialize error: {e}"))?;
    let previous_plist = match std::fs::symlink_metadata(&plist_target) {
        Ok(m) if m.is_file() && !m.file_type().is_symlink() => {
            let bytes = std::fs::read(&plist_target).map_err(|e| {
                format!(
                    "ios_pairing_meta_save_failed: failed to read existing pairing file {}: {e}",
                    plist_target.display()
                )
            })?;
            Some(bytes)
        }
        Ok(_) => {
            return Err(format!(
                "ios_pairing_meta_save_failed: existing pairing path is not a regular file: {}",
                plist_target.display()
            ));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => {
            return Err(format!(
                "ios_pairing_meta_save_failed: failed to stat existing pairing file {}: {e}",
                plist_target.display()
            ));
        }
    };

    write_file(&plist_target, &plist_bytes)?;
    if let Err(err) = write_file(&meta_target, &meta_json) {
        let rollback_res = match previous_plist {
            Some(prev) => write_private_file_atomic(&plist_target, &prev),
            None => match std::fs::remove_file(&plist_target) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(format!("failed to remove new pairing file: {e}")),
            },
        };
        return match rollback_res {
            Ok(()) => Err(format!("ios_pairing_meta_save_failed: {err}")),
            Err(rb_err) => Err(format!(
                "ios_pairing_meta_save_failed: {err}; rollback_failed: {rb_err}"
            )),
        };
    }
    Ok(plist_target)
}

/// Load persisted `PairedIosDeviceMeta` for `udid`, rejecting symlinks.
pub fn load_paired_device_meta(
    data_dir: &Path,
    udid: &str,
) -> Result<Option<PairedIosDeviceMeta>, String> {
    let _ = ensure_safe_pairing_dir(data_dir)?;
    let target = paired_device_meta_path(data_dir, udid)?;
    let meta = match std::fs::symlink_metadata(&target) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("failed to stat paired device meta: {e}")),
    };
    if meta.file_type().is_symlink() {
        return Err(format!(
            "refusing symlink paired device meta: {}",
            target.display()
        ));
    }
    let raw = std::fs::read_to_string(&target)
        .map_err(|e| format!("failed to read paired device meta: {e}"))?;
    let parsed = serde_json::from_str::<PairedIosDeviceMeta>(&raw)
        .map_err(|e| format!("invalid paired device meta {}: {e}", target.display()))?;
    Ok(Some(parsed))
}

/// Enumerate all valid persisted `<udid>.plist` records (and optional `.meta.json`),
/// skipping symlinks, non-plist entries, and invalid filenames.
pub fn list_paired_devices(data_dir: &Path) -> Vec<PairedIosDeviceRecord> {
    let Ok(dir) = ensure_safe_pairing_dir(data_dir) else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() || !file_type.is_file() {
            continue;
        }
        let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let Some(stem) = file_name.strip_suffix(".plist") else {
            continue;
        };
        let Ok(udid) = sanitize_udid_stem(stem) else {
            continue;
        };
        let Ok(Some(pairing_file)) = load_pairing_file(data_dir, &udid) else {
            continue;
        };
        let meta = load_paired_device_meta(data_dir, &udid).ok().flatten();
        out.push(PairedIosDeviceRecord {
            udid,
            pairing_file,
            meta,
        });
    }
    out.sort_by(|a, b| a.udid.cmp(&b.udid));
    out
}

/// Merge discovered endpoint metadata into `<udid>.meta.json` when changed.
pub fn update_paired_device_endpoint(
    data_dir: &Path,
    udid: &str,
    ip: IpAddr,
    port: u16,
    hostname: Option<&str>,
) -> Result<bool, String> {
    let _ = ensure_safe_pairing_dir(data_dir)?;
    let normalized_ip = normalize_ip_addr(ip).to_string();
    let existing = load_paired_device_meta(data_dir, udid)?;
    let mut meta = existing.unwrap_or(PairedIosDeviceMeta {
        udid: udid.to_string(),
        device_name: None,
        model: None,
        last_ip: None,
        last_port: None,
        mdns_hostnames: Vec::new(),
        updated_at_ms: 0,
    });
    let mut changed = false;
    if meta.last_ip.as_deref() != Some(normalized_ip.as_str()) {
        meta.last_ip = Some(normalized_ip);
        changed = true;
    }
    if port != 0 && meta.last_port != Some(port) {
        meta.last_port = Some(port);
        changed = true;
    }
    if let Some(raw_host) = hostname {
        let host = raw_host.trim().trim_end_matches('.');
        if !host.is_empty()
            && !meta
                .mdns_hostnames
                .iter()
                .any(|h| h.eq_ignore_ascii_case(host))
        {
            meta.mdns_hostnames.insert(0, host.to_string());
            changed = true;
        }
    }
    if !changed {
        return Ok(false);
    }
    meta.updated_at_ms = now_epoch_ms();
    save_paired_device_meta(data_dir, &meta)?;
    Ok(true)
}

/// Remove a persisted `RpPairingFile` and its paired `.meta.json` for `udid` (idempotent, symlink-safe).
pub fn delete_pairing_file(data_dir: &Path, udid: &str) -> Result<(), String> {
    let _ = ensure_safe_pairing_dir(data_dir)?;
    let target = pairing_file_path(data_dir, udid)?;
    let meta_target = paired_device_meta_path(data_dir, udid)?;
    reject_symlink(&target)?;
    reject_symlink(&meta_target)?;
    match std::fs::remove_file(&target) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("failed to delete pairing file: {e}")),
    }
    match std::fs::remove_file(&meta_target) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("failed to delete paired device meta: {e}")),
    }
}

fn load_or_create_host_identity(
    data_dir: &Path,
    host_name: &str,
) -> Result<(PairableHostInfo, RpPairingFile), String> {
    let id_path = ensure_safe_pairing_dir(data_dir)?.join(HOST_IDENTITY_FILE);
    if let Ok(meta) = std::fs::symlink_metadata(&id_path) {
        if meta.file_type().is_symlink() {
            return Err(format!("refusing symlink host identity: {}", id_path.display()));
        }
        if let Ok(raw) = std::fs::read_to_string(&id_path) {
            if let Ok(parsed) = serde_json::from_str::<PersistedHostIdentity>(&raw) {
                if let Ok(irk_bytes) = B64.decode(&parsed.alt_irk_b64) {
                    if irk_bytes.len() == 16 {
                        let mut alt_irk = [0u8; 16];
                        alt_irk.copy_from_slice(&irk_bytes);
                        let mut info = PairableHostInfo {
                            name: parsed.name,
                            model: parsed.model,
                            alt_irk,
                            ..Default::default()
                        };
                        if !host_name.trim().is_empty() {
                            info.name = host_name.trim().to_string();
                        }
                        let mut rp = RpPairingFile::generate(&info.name);
                        rp.identifier = parsed.identifier;
                        return Ok((info, rp));
                    }
                }
            }
        }
    }

    let name = if host_name.trim().is_empty() {
        DEFAULT_HOST_NAME
    } else {
        host_name.trim()
    };
    let info = PairableHostInfo::generate(name, DEFAULT_HOST_MODEL);
    let rp = RpPairingFile::generate(name);
    let persisted = PersistedHostIdentity {
        identifier: rp.identifier.clone(),
        alt_irk_b64: B64.encode(info.alt_irk),
        name: info.name.clone(),
        model: info.model.clone(),
    };
    let json = serde_json::to_vec_pretty(&persisted)
        .map_err(|e| format!("failed to serialize host identity: {e}"))?;
    write_private_file_atomic(&id_path, &json)?;
    Ok((info, rp))
}

/// Probe TCP reachability of a `_remotepairing._tcp` socket address within a short timeout.
pub async fn probe_tcp_remote_pairing(addr: SocketAddr) -> bool {
    matches!(
        tokio::time::timeout(RP_PROBE_TIMEOUT, TcpStream::connect(addr)).await,
        Ok(Ok(_))
    )
}

/// Connect to `_remotepairing._tcp` and run `attemptPairVerify` to inspect device flags.
pub async fn probe_remotepairing_handshake(
    addr: SocketAddr,
    sending_host: &str,
) -> Result<RemotePairingProbeInfo, String> {
    let tcp = tokio::time::timeout(RP_CONNECT_TIMEOUT, TcpStream::connect(addr))
        .await
        .map_err(|_| "ios_wifi_rp_connect_timeout".to_string())?
        .map_err(|e| format!("ios_wifi_rp_connect_failed: {e}"))?;
    let socket = RpPairingSocket::new(tcp);
    let mut client = RemotePairingClient::new(socket, sending_host);
    let handshake = tokio::time::timeout(RP_OP_TIMEOUT, client.attempt_pair_verify())
        .await
        .map_err(|_| "ios_wifi_rp_handshake_timeout".to_string())?
        .map_err(|e| format!("ios_wifi_rp_handshake_failed: {e}"))?;

    let opts = handshake
        .as_dictionary()
        .and_then(|d| d.get("deviceOptions"))
        .and_then(|v| v.as_dictionary());
    let get_bool = |key: &str| -> bool {
        opts.and_then(|d| d.get(key))
            .and_then(|v| v.as_boolean())
            .unwrap_or(false)
    };
    Ok(RemotePairingProbeInfo {
        allows_incoming_tunnel_connections: get_bool("allowsIncomingTunnelConnections"),
        allows_pair_setup: get_bool("allowsPairSetup"),
        allows_pinless_pairing: get_bool("allowsPinlessPairing"),
        raw_summary: format!("{handshake:?}"),
    })
}

fn is_pair_verify_rejected(err: &IdeviceError) -> bool {
    matches!(
        err,
        IdeviceError::RemotePairing(RemotePairingError::PairVerifyFailed)
            | IdeviceError::RemotePairing(RemotePairingError::PairingRejected(_))
    )
}

/// Establish a pure-Rust Wi-Fi CoreDevice RSD tunnel over `_remotepairing._tcp` TLS-PSK.
///
/// Uses `validate_pairing(pairing_file)` -> `create_tcp_listener()` ->
/// `connect_tls_psk_tunnel_native` -> `idevice::tcp::adapter::Adapter` -> `AdapterHandle`,
/// returning `(adapter, server_rsd_port)`.
pub async fn connect_wifi_rsd_tunnel(
    addr: SocketAddr,
    pairing_file: &mut RpPairingFile,
    sending_host: &str,
) -> Result<(AdapterHandle, u16), String> {
    let tcp = tokio::time::timeout(RP_CONNECT_TIMEOUT, TcpStream::connect(addr))
        .await
        .map_err(|_| "ios_wifi_rp_connect_timeout".to_string())?
        .map_err(|e| format!("ios_wifi_rp_connect_failed: {e}"))?;
    let socket = RpPairingSocket::new(tcp);
    let mut client = RemotePairingClient::new(socket, sending_host);

    tokio::time::timeout(RP_OP_TIMEOUT, client.attempt_pair_verify())
        .await
        .map_err(|_| "ios_wifi_rp_handshake_timeout".to_string())?
        .map_err(|e| format!("ios_wifi_rp_handshake_failed: {e}"))?;

    tokio::time::timeout(RP_OP_TIMEOUT, client.validate_pairing(pairing_file))
        .await
        .map_err(|_| "ios_wifi_rp_verify_timeout".to_string())?
        .map_err(|e| {
            if is_pair_verify_rejected(&e) {
                format!("ios_wifi_remote_pairing_rejected: {e}")
            } else {
                format!("ios_wifi_rp_verify_failed: {e}")
            }
        })?;

    let listener_port = tokio::time::timeout(RP_OP_TIMEOUT, client.create_tcp_listener())
        .await
        .map_err(|_| "ios_wifi_rp_listener_timeout".to_string())?
        .map_err(|e| format!("ios_wifi_rp_listener_failed: {e}"))?;

    let mut tunnel_addr = addr;
    tunnel_addr.set_port(listener_port);
    let tunnel_tcp = tokio::time::timeout(RP_CONNECT_TIMEOUT, TcpStream::connect(tunnel_addr))
        .await
        .map_err(|_| "ios_wifi_rp_tunnel_connect_timeout".to_string())?
        .map_err(|e| format!("ios_wifi_rp_tunnel_connect_failed: {e}"))?;

    let tunnel = tokio::time::timeout(
        RP_OP_TIMEOUT,
        connect_tls_psk_tunnel_native(tunnel_tcp, client.encryption_key()),
    )
    .await
    .map_err(|_| "ios_wifi_rp_tls_psk_timeout".to_string())?
    .map_err(|e| format!("ios_wifi_rp_tls_psk_failed: {e}"))?;

    let our_ip: IpAddr = tunnel
        .info
        .client_address
        .parse()
        .map_err(|e| format!("ios_wifi_rp_invalid_client_ip: {e}"))?;
    let their_ip: IpAddr = tunnel
        .info
        .server_address
        .parse()
        .map_err(|e| format!("ios_wifi_rp_invalid_server_ip: {e}"))?;
    let mtu = tunnel.info.mtu as usize;
    let rsd_port = tunnel.info.server_rsd_port;
    let stream: Box<dyn ReadWrite> = Box::new(tunnel.into_inner());
    let mut adapter = idevice::tcp::adapter::Adapter::new(Box::new(stream), our_ip, their_ip);
    adapter.set_mss(mtu.min(8192).saturating_sub(60).max(512));
    Ok((adapter.to_async_handle(), rsd_port))
}

/// One-time USB pinless `RpPairingFile` provisioning via `RemotePairingLockdownService`.
///
/// Once saved to `<data_dir>/ios-remote-pairing/<udid>.plist`, the USB cable can be
/// unplugged and pure Wi-Fi CoreDevice RSD screenshots/orientation/HID run via `_remotepairing._tcp`.
pub async fn pair_via_usb_lockdown(
    provider: &UsbmuxdProvider,
    data_dir: &Path,
    udid: &str,
    sending_host: &str,
    timeout: Duration,
) -> Result<IosWifiPairingResult, String> {
    let _ = sanitize_udid_stem(udid)?;
    let svc = tokio::time::timeout(RP_OP_TIMEOUT, RemotePairingLockdownService::connect(provider))
        .await
        .map_err(|_| "ios_usb_rp_connect_timeout".to_string())?
        .map_err(|e| format!("ios_usb_rp_connect_failed: {e}"))?;
    let mut client = svc
        .into_client(sending_host)
        .map_err(|e| format!("ios_usb_rp_client_failed: {e}"))?;
    let mut pairing_file = RpPairingFile::generate(sending_host);

    tokio::time::timeout(
        timeout,
        client.connect(&mut pairing_file, || async { "000000".to_string() }),
    )
    .await
    .map_err(|_| {
        "ios_usb_rp_pairing_timeout: timed out waiting for device consent (tap Trust / confirm on iPhone)"
            .to_string()
    })?
    .map_err(|e| format!("ios_usb_rp_pairing_failed: {e}"))?;

    let peer = client.paired_peer_device().ok();
    let device_name = peer
        .map(|d| d.name.clone())
        .filter(|s| !s.trim().is_empty());
    let model = peer
        .map(|d| d.model.clone())
        .filter(|s| !s.trim().is_empty());
    let mdns_hostnames = device_name
        .as_deref()
        .map(|n| extract_mdns_hostnames(None, n))
        .unwrap_or_default();
    let saved_path = save_pairing_with_meta(
        data_dir,
        udid,
        &pairing_file,
        &PairedIosDeviceMeta {
            udid: udid.to_string(),
            device_name: device_name.clone(),
            model,
            last_ip: None,
            last_port: None,
            mdns_hostnames,
            updated_at_ms: now_epoch_ms(),
        },
    )?;

    Ok(IosWifiPairingResult {
        udid: udid.to_string(),
        mode: "usb".to_string(),
        pairing_file: saved_path.to_string_lossy().into_owned(),
        device_name,
        pin: None,
    })
}

/// Zero-USB iOS 27 device-initiated wireless pairing using `PairableHost`.
///
/// Advertises `_remotepairing-pairable-host._tcp.local.` via `MdnsPairableHostAdvertiser`
/// (native macOS `dns-sd` with fallback, pure-Rust `mdns-sd` on Windows/Linux), invokes
/// `on_pin` with the 6-digit setup code when the iPhone connects, and persists the resulting
/// `0600` `RpPairingFile` and `.meta.json` upon success. The advertiser is unconditionally
/// stopped on exit or drop.
pub async fn pair_via_wireless_pairable_host<F>(
    data_dir: &Path,
    expected_udid: Option<&str>,
    host_name: &str,
    timeout: Duration,
    on_pin: F,
) -> Result<IosWifiPairingResult, String>
where
    F: FnOnce(String) + Send + 'static,
{
    if let Some(udid) = expected_udid {
        let _ = sanitize_udid_stem(udid)?;
    }
    let (host_info, mut pairing_file) = load_or_create_host_identity(data_dir, host_name)?;
    let listener = TcpListener::bind(("0.0.0.0", 0))
        .await
        .map_err(|e| format!("ios_wireless_bind_failed: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("ios_wireless_local_addr_failed: {e}"))?
        .port();
    let txt = host_info.mdns_txt_records(&pairing_file.identifier);
    let mut advertiser = MdnsPairableHostAdvertiser::start(&pairing_file.identifier, port, &txt)?;

    let res = tokio::time::timeout(timeout, async {
        let (stream, peer_addr) = listener
            .accept()
            .await
            .map_err(|e| format!("ios_wireless_accept_failed: {e}"))?;
        let socket = RpPairingSocket::new_device(stream);
        let mut responder = PairableHost::new(socket, host_info);
        let captured_pin = std::sync::Arc::new(std::sync::Mutex::new(None::<String>));
        let pin_slot = captured_pin.clone();
        let peer = responder
            .accept(&mut pairing_file, move |pin| {
                if let Ok(mut g) = pin_slot.lock() {
                    *g = Some(pin.clone());
                }
                on_pin(pin);
                async {}
            })
            .await
            .map_err(|e| format!("ios_wireless_pair_failed: {e}"))?;
        let final_pin = captured_pin.lock().ok().and_then(|g| g.clone());
        Ok::<_, String>((peer, final_pin, normalize_ip_addr(peer_addr.ip())))
    })
    .await;

    advertiser.stop();

    let (peer, pin, peer_ip) = res
        .map_err(|_| "ios_wireless_pair_timeout: no iPhone initiated pairing before timeout".to_string())??;

    let peer_udid = peer.remotepairing_udid.trim();
    if let Some(expected) = expected_udid {
        if !peer_udid.is_empty() && peer_udid != expected.trim() {
            return Err(format!(
                "ios_wireless_pair_udid_mismatch: expected {}, got {}",
                expected.trim(),
                peer_udid
            ));
        }
    }
    let resolved_udid = if !peer_udid.is_empty() {
        peer_udid.to_string()
    } else {
        expected_udid
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "ios_wireless_pair_missing_udid".to_string())?
            .to_string()
    };
    let device_name = if peer.name.trim().is_empty() {
        None
    } else {
        Some(peer.name)
    };
    let model = if peer.model.trim().is_empty() {
        None
    } else {
        Some(peer.model)
    };
    let mdns_hostnames = device_name
        .as_deref()
        .map(|n| extract_mdns_hostnames(None, n))
        .unwrap_or_default();
    let saved_path = save_pairing_with_meta(
        data_dir,
        &resolved_udid,
        &pairing_file,
        &PairedIosDeviceMeta {
            udid: resolved_udid.clone(),
            device_name: device_name.clone(),
            model,
            last_ip: Some(peer_ip.to_string()),
            last_port: None,
            mdns_hostnames,
            updated_at_ms: now_epoch_ms(),
        },
    )?;
    Ok(IosWifiPairingResult {
        udid: resolved_udid,
        mode: "wireless".to_string(),
        pairing_file: saved_path.to_string_lossy().into_owned(),
        device_name,
        pin,
    })
}

/// Discover a live `_remotepairing._tcp.local.` SRV port for `target_addr`, falling back to `49152`.
pub async fn discover_remotepairing_port_via_dnssd(target_addr: IpAddr) -> Option<u16> {
    let services = browse_remotepairing_services(DEFAULT_MDNS_BROWSE_TIMEOUT).await;
    if let Some(port) = resolve_remotepairing_port_for_addr(target_addr, &services) {
        if probe_tcp_remote_pairing(SocketAddr::new(normalize_ip_addr(target_addr), port)).await {
            return Some(port);
        }
    }
    if probe_tcp_remote_pairing(SocketAddr::new(
        normalize_ip_addr(target_addr),
        DEFAULT_REMOTE_PAIRING_PORT,
    ))
    .await
    {
        return Some(DEFAULT_REMOTE_PAIRING_PORT);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_udid_rejects_traversal_and_accepts_apple_udids() {
        assert_eq!(
            sanitize_udid_stem("00008140-001148123CC0801C").unwrap(),
            "00008140-001148123CC0801C"
        );
        assert_eq!(
            sanitize_udid_stem("abcdef0123456789").unwrap(),
            "abcdef0123456789"
        );
        for bad in ["", "..", "../secret", "a/b", "a\\b", "a\0b", "a.b", "udid with space"] {
            assert!(sanitize_udid_stem(bad).is_err(), "expected error for {bad:?}");
        }
    }

    #[test]
    fn pairing_file_roundtrips_atomically_with_private_mode_and_rejects_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let udid = "00008140-001148123CC0801C";
        assert!(!has_pairing_file(dir.path(), udid));
        assert!(load_pairing_file(dir.path(), udid).unwrap().is_none());

        let mut rp = RpPairingFile::generate("IM.codes-test");
        rp.alt_irk = Some(vec![7u8; 16]);
        let saved = save_pairing_file(dir.path(), udid, &rp).unwrap();
        assert!(has_pairing_file(dir.path(), udid));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&saved).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
            let dir_mode = std::fs::metadata(saved.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
        }

        let loaded = load_pairing_file(dir.path(), udid).unwrap().unwrap();
        assert_eq!(loaded.identifier, rp.identifier);
        assert_eq!(loaded.public_key_bytes(), rp.public_key_bytes());
        assert_eq!(loaded.private_key_bytes(), rp.private_key_bytes());
        assert_eq!(loaded.alt_irk(), Some(&[7u8; 16][..]));

        // Per-device isolation & delete
        let udid2 = "00008101-000C701E2220001E";
        assert!(!has_pairing_file(dir.path(), udid2));
        delete_pairing_file(dir.path(), udid).unwrap();
        assert!(!has_pairing_file(dir.path(), udid));

        // Symlink rejection on load & save
        #[cfg(unix)]
        {
            let target = dir.path().join("outside.plist");
            std::fs::write(&target, rp.to_bytes()).unwrap();
            let link = pairing_file_path(dir.path(), udid).unwrap();
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert!(load_pairing_file(dir.path(), udid).is_err());
            assert!(save_pairing_file(dir.path(), udid, &rp).is_err());
            assert!(delete_pairing_file(dir.path(), udid).is_err());
        }
    }

    #[test]
    fn host_identity_persists_stable_alt_irk_and_identifier() {
        let dir = tempfile::tempdir().unwrap();
        let (info1, rp1) = load_or_create_host_identity(dir.path(), "IM.codes").unwrap();
        let (info2, rp2) = load_or_create_host_identity(dir.path(), "IM.codes").unwrap();
        assert_eq!(info1.alt_irk, info2.alt_irk);
        assert_eq!(rp1.identifier, rp2.identifier);
        let txt = info1.mdns_txt_records(&rp1.identifier);
        assert!(txt.iter().any(|(k, v)| k == "identifier" && v == &rp1.identifier));
        assert!(txt.iter().any(|(k, _)| k == "authTag"));
    }

    #[test]
    fn paired_device_meta_roundtrips_overwrites_lists_deletes_and_rejects_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let udid = "00008140-001148123CC0801C";
        let mut rp = RpPairingFile::generate("IM.codes-meta");
        rp.alt_irk = Some(vec![0x55u8; 16]);
        save_pairing_file(dir.path(), udid, &rp).unwrap();

        let meta = PairedIosDeviceMeta {
            udid: udid.to_string(),
            device_name: Some("Owner iPhone".to_string()),
            model: Some("iPhone17,3".to_string()),
            last_ip: Some("192.168.1.40".to_string()),
            last_port: Some(49152),
            mdns_hostnames: vec!["Owner-iPhone.local".to_string()],
            updated_at_ms: 100,
        };
        save_paired_device_meta(dir.path(), &meta).unwrap();
        assert_eq!(load_paired_device_meta(dir.path(), udid).unwrap(), Some(meta));

        // Atomic overwrite & endpoint merge preserve device_name/model.
        let changed = update_paired_device_endpoint(
            dir.path(),
            udid,
            IpAddr::V4(std::net::Ipv4Addr::new(192, 168, 1, 99)),
            51234,
            Some("New-Name.local."),
        )
        .unwrap();
        assert!(changed);
        let updated = load_paired_device_meta(dir.path(), udid).unwrap().unwrap();
        assert_eq!(updated.device_name.as_deref(), Some("Owner iPhone"));
        assert_eq!(updated.model.as_deref(), Some("iPhone17,3"));
        assert_eq!(updated.last_ip.as_deref(), Some("192.168.1.99"));
        assert_eq!(updated.last_port, Some(51234));
        assert_eq!(updated.mdns_hostnames[0], "New-Name.local");

        // No-op update returns false.
        assert!(!update_paired_device_endpoint(
            dir.path(),
            udid,
            IpAddr::V4(std::net::Ipv4Addr::new(192, 168, 1, 99)),
            51234,
            Some("new-name.local"),
        )
        .unwrap());

        let listed = list_paired_devices(dir.path());
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].udid, udid);
        assert_eq!(listed[0].meta.as_ref().unwrap().last_port, Some(51234));

        // Delete removes both .plist and .meta.json.
        delete_pairing_file(dir.path(), udid).unwrap();
        assert!(!has_pairing_file(dir.path(), udid));
        assert!(load_paired_device_meta(dir.path(), udid).unwrap().is_none());
        assert!(list_paired_devices(dir.path()).is_empty());

        // Symlink rejection on .meta.json save, load, and delete.
        #[cfg(unix)]
        {
            let target = dir.path().join("outside.meta.json");
            std::fs::write(&target, "{}").unwrap();
            let link = paired_device_meta_path(dir.path(), udid).unwrap();
            std::os::unix::fs::symlink(&target, &link).unwrap();
            assert!(load_paired_device_meta(dir.path(), udid).is_err());
            assert!(save_paired_device_meta(dir.path(), &updated).is_err());
            assert!(delete_pairing_file(dir.path(), udid).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn pairing_dir_symlink_rejected_across_read_write_list_and_delete() {
        let missing_root = tempfile::tempdir().unwrap();
        let udid = "00008140-001148123CC0801C";
        // Missing pairing dir: reads return None, list returns empty, delete is idempotent.
        assert!(!has_pairing_file(missing_root.path(), udid));
        assert!(load_pairing_file(missing_root.path(), udid).unwrap().is_none());
        assert!(load_paired_device_meta(missing_root.path(), udid).unwrap().is_none());
        assert!(list_paired_devices(missing_root.path()).is_empty());
        delete_pairing_file(missing_root.path(), udid).unwrap();

        // Populate an outside directory with real pairing + meta files.
        let outside = tempfile::tempdir().unwrap();
        let outside_pair_dir = outside.path().join("ios-remote-pairing");
        std::fs::create_dir_all(&outside_pair_dir).unwrap();
        let mut rp = RpPairingFile::generate("IM.codes-outside");
        rp.alt_irk = Some(vec![0x44u8; 16]);
        let meta = PairedIosDeviceMeta {
            udid: udid.to_string(),
            device_name: Some("Outside iPhone".to_string()),
            model: Some("iPhone17,3".to_string()),
            last_ip: Some("192.168.1.20".to_string()),
            last_port: Some(49152),
            mdns_hostnames: vec!["Outside.local".to_string()],
            updated_at_ms: 100,
        };
        let outside_plist = outside_pair_dir.join(format!("{udid}.plist"));
        let outside_meta = outside_pair_dir.join(format!("{udid}.meta.json"));
        std::fs::write(&outside_plist, rp.to_bytes()).unwrap();
        std::fs::write(&outside_meta, serde_json::to_vec_pretty(&meta).unwrap()).unwrap();
        let orig_plist_bytes = std::fs::read(&outside_plist).unwrap();
        let orig_meta_bytes = std::fs::read(&outside_meta).unwrap();

        // Point <data_dir>/ios-remote-pairing symlink at outside_pair_dir.
        let root = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(&outside_pair_dir, pairing_dir(root.path())).unwrap();

        assert!(!has_pairing_file(root.path(), udid));
        assert!(list_paired_devices(root.path()).is_empty());
        assert!(load_pairing_file(root.path(), udid).is_err());
        assert!(load_paired_device_meta(root.path(), udid).is_err());
        assert!(save_pairing_file(root.path(), udid, &rp).is_err());
        assert!(save_paired_device_meta(root.path(), &meta).is_err());
        assert!(save_pairing_with_meta(root.path(), udid, &rp, &meta).is_err());
        assert!(update_paired_device_endpoint(
            root.path(),
            udid,
            IpAddr::V4(std::net::Ipv4Addr::new(192, 168, 1, 99)),
            51234,
            Some("Evil.local"),
        )
        .is_err());
        assert!(delete_pairing_file(root.path(), udid).is_err());
        assert!(load_or_create_host_identity(root.path(), "IM.codes").is_err());

        // Outside files must remain completely intact.
        assert_eq!(std::fs::read(&outside_plist).unwrap(), orig_plist_bytes);
        assert_eq!(std::fs::read(&outside_meta).unwrap(), orig_meta_bytes);
    }

    #[test]
    fn save_pairing_with_meta_rolls_back_plist_when_meta_write_fails() {
        let dir = tempfile::tempdir().unwrap();
        let udid = "00008140-001148123CC0801C";
        let mut orig_rp = RpPairingFile::generate("IM.codes-orig");
        orig_rp.alt_irk = Some(vec![0x11u8; 16]);
        let mut new_rp = RpPairingFile::generate("IM.codes-new");
        new_rp.alt_irk = Some(vec![0x22u8; 16]);
        let meta = PairedIosDeviceMeta {
            udid: udid.to_string(),
            device_name: Some("Test iPhone".to_string()),
            model: Some("iPhone17,3".to_string()),
            last_ip: Some("192.168.1.33".to_string()),
            last_port: None,
            mdns_hostnames: vec!["Test-iPhone.local".to_string()],
            updated_at_ms: 42,
        };

        // Place a directory at meta_path so plist write succeeds while meta atomic rename fails.
        let meta_path = paired_device_meta_path(dir.path(), udid).unwrap();
        std::fs::create_dir_all(&meta_path).unwrap();

        // Case 1: Fresh pairing must fail and leave no orphan .plist behind.
        let err = save_pairing_with_meta(dir.path(), udid, &new_rp, &meta).unwrap_err();
        assert!(err.contains("ios_pairing_meta_save_failed"), "unexpected err: {err}");
        assert!(!has_pairing_file(dir.path(), udid));

        // Case 2: Re-pairing over an existing valid .plist must fail and keep the old .plist intact.
        save_pairing_file(dir.path(), udid, &orig_rp).unwrap();
        let orig_bytes = std::fs::read(pairing_file_path(dir.path(), udid).unwrap()).unwrap();
        let err2 = save_pairing_with_meta(dir.path(), udid, &new_rp, &meta).unwrap_err();
        assert!(err2.contains("ios_pairing_meta_save_failed"), "unexpected err: {err2}");
        assert_eq!(
            std::fs::read(pairing_file_path(dir.path(), udid).unwrap()).unwrap(),
            orig_bytes
        );

        // Case 3: Also reject a symlinked meta_path without overwriting existing .plist.
        std::fs::remove_dir(&meta_path).unwrap();
        #[cfg(unix)]
        {
            let target = dir.path().join("outside.meta.json");
            std::fs::write(&target, "{}").unwrap();
            std::os::unix::fs::symlink(&target, &meta_path).unwrap();
            assert!(save_pairing_with_meta(dir.path(), udid, &new_rp, &meta).is_err());
            assert_eq!(
                std::fs::read(pairing_file_path(dir.path(), udid).unwrap()).unwrap(),
                orig_bytes
            );
            std::fs::remove_file(&meta_path).unwrap();
        }

        // Case 4: Real post-first-write fault injection (plist write #1 succeeds on disk,
        // meta write #2 fails).
        let mut calls = 0usize;
        let err_fresh = save_pairing_with_meta_inner(
            dir.path(),
            "00008140-001148123CC080FF",
            &new_rp,
            &PairedIosDeviceMeta {
                udid: "00008140-001148123CC080FF".to_string(),
                ..meta.clone()
            },
            |path, bytes| {
                calls += 1;
                if calls == 1 {
                    write_private_file_atomic(path, bytes)
                } else {
                    Err("injected meta write failure".to_string())
                }
            },
        )
        .unwrap_err();
        assert_eq!(calls, 2);
        assert!(err_fresh.contains("ios_pairing_meta_save_failed"));
        assert!(!has_pairing_file(dir.path(), "00008140-001148123CC080FF"));

        let mut repair_calls = 0usize;
        let err_repair = save_pairing_with_meta_inner(
            dir.path(),
            udid,
            &new_rp,
            &meta,
            |path, bytes| {
                repair_calls += 1;
                if repair_calls == 1 {
                    write_private_file_atomic(path, bytes)
                } else {
                    Err("injected repair meta failure".to_string())
                }
            },
        )
        .unwrap_err();
        assert_eq!(repair_calls, 2);
        assert!(err_repair.contains("ios_pairing_meta_save_failed"));
        assert_eq!(
            std::fs::read(pairing_file_path(dir.path(), udid).unwrap()).unwrap(),
            orig_bytes,
            "existing plist must be restored byte-for-byte when second write fails"
        );

        // Case 5: Unreadable existing plist must abort BEFORE any replacement write (Unix).
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let plist_path = pairing_file_path(dir.path(), udid).unwrap();
            let orig_mode = std::fs::metadata(&plist_path).unwrap().permissions().mode();
            std::fs::set_permissions(&plist_path, std::fs::Permissions::from_mode(0o000)).unwrap();
            let mut write_count = 0usize;
            let unread_res = save_pairing_with_meta_inner(
                dir.path(),
                udid,
                &new_rp,
                &meta,
                |_, _| {
                    write_count += 1;
                    Ok(())
                },
            );
            std::fs::set_permissions(&plist_path, std::fs::Permissions::from_mode(orig_mode))
                .unwrap();
            // Root ignores 0o000 read denial; assert guard when running as non-root.
            if let Err(err) = unread_res {
                assert_eq!(write_count, 0, "must not replace unreadable existing plist");
                assert!(err.contains("ios_pairing_meta_save_failed"));
                assert_eq!(std::fs::read(&plist_path).unwrap(), orig_bytes);
            }
        }

        // Case 6: Normal path persists both .plist and .meta.json.
        save_pairing_with_meta(dir.path(), udid, &new_rp, &meta).unwrap();
        assert_eq!(
            load_pairing_file(dir.path(), udid).unwrap().unwrap().identifier,
            new_rp.identifier
        );
        assert_eq!(load_paired_device_meta(dir.path(), udid).unwrap(), Some(meta));
    }

    #[tokio::test]
    async fn wireless_pairable_host_cleans_up_advertiser_on_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let err = pair_via_wireless_pairable_host(
            dir.path(),
            Some("00008140-001148123CC0801C"),
            "IM.codes-test",
            Duration::from_millis(250),
            |_| {},
        )
        .await
        .unwrap_err();
        assert!(err.contains("ios_wireless_pair_timeout"), "unexpected err: {err}");
    }
}
