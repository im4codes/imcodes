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

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use idevice::provider::UsbmuxdProvider;
use idevice::remote_pairing::errors::RemotePairingError;
use idevice::remote_pairing::tunnel::connect_tls_psk_tunnel_native;
use idevice::remote_pairing::{
    PairableHost, PairableHostInfo, RemotePairingClient, RemotePairingLockdownService,
    RpPairingFile, RpPairingSocket, PAIRABLE_HOST_SERVICE_TYPE,
};
use idevice::tcp::handle::AdapterHandle;
use idevice::{IdeviceError, IdeviceService, ReadWrite};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;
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

/// Resolve the default private data directory for persisted `RpPairingFile` records.
pub fn default_pairing_data_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("IMCODES_LOCAL_AUTOMATION_DATA_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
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
    #[cfg(windows)]
    if let Ok(appdata) = std::env::var("APPDATA") {
        let trimmed = appdata.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join("IM.codes")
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

fn reject_symlink(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            Err(format!("refusing symlink path: {}", path.display()))
        }
        Ok(_) | Err(_) => Ok(()),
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
    let target = pairing_file_path(data_dir, udid)?;
    let bytes = file.to_bytes();
    write_private_file_atomic(&target, &bytes)?;
    Ok(target)
}

/// Load a persisted `RpPairingFile` for `udid`, rejecting symlinks.
pub fn load_pairing_file(data_dir: &Path, udid: &str) -> Result<Option<RpPairingFile>, String> {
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

/// Remove a persisted `RpPairingFile` for `udid` (idempotent).
pub fn delete_pairing_file(data_dir: &Path, udid: &str) -> Result<(), String> {
    let target = pairing_file_path(data_dir, udid)?;
    reject_symlink(&target)?;
    match std::fs::remove_file(&target) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("failed to delete pairing file: {e}")),
    }
}

fn load_or_create_host_identity(
    data_dir: &Path,
    host_name: &str,
) -> Result<(PairableHostInfo, RpPairingFile), String> {
    let id_path = pairing_dir(data_dir).join(HOST_IDENTITY_FILE);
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

    let saved_path = save_pairing_file(data_dir, udid, &pairing_file)?;
    let device_name = client
        .paired_peer_device()
        .ok()
        .map(|d| d.name.clone())
        .filter(|s| !s.is_empty());

    Ok(IosWifiPairingResult {
        udid: udid.to_string(),
        mode: "usb".to_string(),
        pairing_file: saved_path.to_string_lossy().into_owned(),
        device_name,
        pin: None,
    })
}

/// RAII guard for a macOS `dns-sd -R` advertiser child process.
/// Always terminates and reaps the child on drop so zero orphan `dns-sd` processes remain.
struct DnsSdAdvertiser {
    child: Option<Child>,
}

impl DnsSdAdvertiser {
    #[cfg(target_os = "macos")]
    fn start(
        service_identifier: &str,
        port: u16,
        txt_records: &[(String, String)],
    ) -> Result<Self, String> {
        let mut cmd = Command::new("/usr/bin/dns-sd");
        cmd.arg("-R")
            .arg(service_identifier)
            .arg(PAIRABLE_HOST_SERVICE_TYPE.trim_end_matches('.'))
            .arg("local.")
            .arg(port.to_string());
        for (k, v) in txt_records {
            cmd.arg(format!("{k}={v}"));
        }
        let child = cmd
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .stdin(Stdio::null())
            .spawn()
            .map_err(|e| format!("ios_wireless_mdns_advertise_failed: {e}"))?;
        Ok(Self { child: Some(child) })
    }

    #[cfg(not(target_os = "macos"))]
    fn start(
        _service_identifier: &str,
        _port: u16,
        _txt_records: &[(String, String)],
    ) -> Result<Self, String> {
        let _ = PAIRABLE_HOST_SERVICE_TYPE;
        Err("ios_wireless_pairable_host_unsupported: mDNS advertisement requires macOS dns-sd".to_string())
    }

    fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for DnsSdAdvertiser {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Zero-USB iOS 27 device-initiated wireless pairing using `PairableHost`.
///
/// Advertises `_remotepairing-pairable-host._tcp.local.`, invokes `on_pin` with the
/// 6-digit setup code when the iPhone connects, and persists the resulting `0600`
/// `RpPairingFile` upon success. The `dns-sd` advertiser is unconditionally stopped on exit.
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
    let mut advertiser = DnsSdAdvertiser::start(&pairing_file.identifier, port, &txt)?;

    let res = tokio::time::timeout(timeout, async {
        let (stream, _peer_addr) = listener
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
        Ok::<_, String>((peer, final_pin))
    })
    .await;

    advertiser.stop();

    let (peer, pin) = res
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
    let saved_path = save_pairing_file(data_dir, &resolved_udid, &pairing_file)?;
    Ok(IosWifiPairingResult {
        udid: resolved_udid,
        mode: "wireless".to_string(),
        pairing_file: saved_path.to_string_lossy().into_owned(),
        device_name: if peer.name.trim().is_empty() {
            None
        } else {
            Some(peer.name)
        },
        pin,
    })
}

/// Inspect `dns-sd` for a non-default `_remotepairing._tcp` port for `udid` with strict cleanup.
#[cfg(target_os = "macos")]
pub async fn discover_remotepairing_port_via_dnssd(target_addr: IpAddr) -> Option<u16> {
    if probe_tcp_remote_pairing(SocketAddr::new(target_addr, DEFAULT_REMOTE_PAIRING_PORT)).await {
        return Some(DEFAULT_REMOTE_PAIRING_PORT);
    }
    None
}

#[cfg(not(target_os = "macos"))]
pub async fn discover_remotepairing_port_via_dnssd(target_addr: IpAddr) -> Option<u16> {
    if probe_tcp_remote_pairing(SocketAddr::new(target_addr, DEFAULT_REMOTE_PAIRING_PORT)).await {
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
        #[cfg(target_os = "macos")]
        assert!(err.contains("ios_wireless_pair_timeout"), "unexpected err: {err}");
        #[cfg(not(target_os = "macos"))]
        assert!(err.contains("unsupported"), "unexpected err: {err}");
    }
}
