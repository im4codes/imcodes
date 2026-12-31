//! Cross-platform pure-Rust mDNS-SD advertiser and browser for Apple RemotePairing.
//!
//! - Advertises `_remotepairing-pairable-host._tcp.local.` for zero-USB iOS 27
//!   `PairableHost` wireless pairing on Windows, Linux, and macOS (preserving
//!   macOS `/usr/bin/dns-sd -R` first with automatic pure-Rust fallback).
//! - Browses `_remotepairing._tcp.local.` with a bounded timeout and matches
//!   paired devices cryptographically via `PeerDevice::validate_auth_tag`,
//!   falling back to `.local` hostname and last-known IP.

use crate::phone::ios_remote_pairing::PairedIosDeviceMeta;
use crate::phone::ios_wifi_discovery::{sort_probe_addrs, WifiEndpoint};
use idevice::remote_pairing::{PeerDevice, RpPairingFile, PAIRABLE_HOST_SERVICE_TYPE};
use mdns_sd::{instance_name_unescaped, ResolvedService, ScopedIp, ServiceDaemon, ServiceEvent, ServiceInfo};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr, SocketAddrV6};
#[cfg(target_os = "macos")]
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

pub const REMOTE_PAIRING_SERVICE_TYPE: &str = "_remotepairing._tcp.local.";
pub const DEFAULT_MDNS_BROWSE_TIMEOUT: Duration = Duration::from_millis(1200);
const MDNS_CLEANUP_TIMEOUT: Duration = Duration::from_millis(500);
// `_remotepairing-pairable-host._tcp.local.` has a 27-byte service name, exceeding
// mdns-sd's 15-byte RFC default; mdns-sd caps this option at 30.
const MDNS_SERVICE_NAME_LEN_MAX: u8 = 30;

/// Unwrap IPv4-mapped IPv6 (`::ffff:a.b.c.d`) into plain `IpAddr::V4`.
pub fn normalize_ip_addr(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
        IpAddr::V4(v4) => IpAddr::V4(v4),
    }
}

/// Sanitize a host identifier into an RFC-safe `<label>.local.` hostname.
pub fn sanitize_local_hostname_label(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            out.push(lower);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 63 {
            break;
        }
    }
    let trimmed = out.trim_matches('-');
    let label = if trimmed.is_empty() {
        "imcodes-host"
    } else {
        trimmed
    };
    format!("{label}.local.")
}

fn local_advertiser_hostname() -> String {
    for var in ["COMPUTERNAME", "HOSTNAME"] {
        if let Ok(val) = std::env::var(var) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return sanitize_local_hostname_label(trimmed);
            }
        }
    }
    "imcodes-host.local.".to_string()
}

/// A resolved `_remotepairing._tcp.local.` service discovered over mDNS.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredRemotePairingService {
    pub instance_name: String,
    pub hostname: String,
    pub port: u16,
    pub endpoints: Vec<WifiEndpoint>,
    pub txt: HashMap<String, String>,
}

/// How a discovered mDNS service matched a persisted paired iOS device.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemotePairingMatchKind {
    AuthTag,
    Hostname,
    Ip,
}

/// Matched live endpoint candidates and SRV port for a paired iOS device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MatchedRemotePairingService {
    pub endpoints: Vec<WifiEndpoint>,
    pub port: u16,
    pub hostname: String,
    pub match_kind: RemotePairingMatchKind,
}

enum AdvertiserInner {
    #[cfg(target_os = "macos")]
    DnsSd(Child),
    PureRust {
        daemon: ServiceDaemon,
        fullname: String,
    },
}

/// RAII guard for advertising `_remotepairing-pairable-host._tcp.local.`.
///
/// Unconditionally unregisters/stops and shuts down the underlying advertiser on
/// `stop()` and `Drop` so no mDNS sockets, threads, or child processes leak.
pub struct MdnsPairableHostAdvertiser {
    inner: Option<AdvertiserInner>,
}

impl MdnsPairableHostAdvertiser {
    /// Start advertising `_remotepairing-pairable-host._tcp.local.`.
    ///
    /// On macOS, tries `/usr/bin/dns-sd -R` first to avoid regressing proven
    /// native Bonjour behavior, falling back to pure-Rust `mdns-sd` if spawn fails.
    /// On Windows and Linux, uses pure-Rust `mdns-sd` directly.
    pub fn start(
        service_identifier: &str,
        port: u16,
        txt_records: &[(String, String)],
    ) -> Result<Self, String> {
        #[cfg(target_os = "macos")]
        {
            if let Ok(adv) = Self::start_macos_dnssd(service_identifier, port, txt_records) {
                return Ok(adv);
            }
        }
        Self::start_pure_rust(service_identifier, port, txt_records)
    }

    #[cfg(target_os = "macos")]
    fn start_macos_dnssd(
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
        Ok(Self {
            inner: Some(AdvertiserInner::DnsSd(child)),
        })
    }

    /// Start a pure-Rust `mdns-sd` advertiser on all platforms.
    pub fn start_pure_rust(
        service_identifier: &str,
        port: u16,
        txt_records: &[(String, String)],
    ) -> Result<Self, String> {
        let daemon = ServiceDaemon::new()
            .map_err(|e| format!("ios_wireless_mdns_daemon_failed: {e}"))?;
        if let Err(e) = daemon.set_service_name_len_max(MDNS_SERVICE_NAME_LEN_MAX) {
            shutdown_daemon_bounded(&daemon);
            return Err(format!("ios_wireless_mdns_option_failed: {e}"));
        }
        let host_fqdn = local_advertiser_hostname();
        let props: HashMap<String, String> = txt_records.iter().cloned().collect();
        let info = ServiceInfo::new(
            PAIRABLE_HOST_SERVICE_TYPE,
            service_identifier,
            &host_fqdn,
            "",
            port,
            props,
        )
        .map_err(|e| {
            shutdown_daemon_bounded(&daemon);
            format!("ios_wireless_mdns_service_info_failed: {e}")
        })?
        .enable_addr_auto();
        let fullname = info.get_fullname().to_string();
        if let Err(e) = daemon.register(info) {
            shutdown_daemon_bounded(&daemon);
            return Err(format!("ios_wireless_mdns_register_failed: {e}"));
        }
        Ok(Self {
            inner: Some(AdvertiserInner::PureRust { daemon, fullname }),
        })
    }

    /// Explicitly stop advertising and release all underlying resources.
    pub fn stop(&mut self) {
        let Some(inner) = self.inner.take() else {
            return;
        };
        match inner {
            #[cfg(target_os = "macos")]
            AdvertiserInner::DnsSd(mut child) => {
                let _ = child.kill();
                let _ = child.wait();
            }
            AdvertiserInner::PureRust { daemon, fullname } => {
                if let Ok(rx) = daemon.unregister(&fullname) {
                    let _ = rx.recv_timeout(MDNS_CLEANUP_TIMEOUT);
                }
                shutdown_daemon_bounded(&daemon);
            }
        }
    }
}

impl Drop for MdnsPairableHostAdvertiser {
    fn drop(&mut self) {
        self.stop();
    }
}

fn shutdown_daemon_bounded(daemon: &ServiceDaemon) {
    if let Ok(rx) = daemon.shutdown() {
        let _ = rx.recv_timeout(MDNS_CLEANUP_TIMEOUT);
    }
}

struct BrowseCleanupGuard<'a> {
    daemon: &'a ServiceDaemon,
    service_type: &'a str,
}

impl Drop for BrowseCleanupGuard<'_> {
    fn drop(&mut self) {
        let _ = self.daemon.stop_browse(self.service_type);
        shutdown_daemon_bounded(self.daemon);
    }
}

fn resolved_service_to_discovered(info: &ResolvedService) -> Option<DiscoveredRemotePairingService> {
    let port = info.get_port();
    if port == 0 {
        return None;
    }
    let addrs: Vec<SocketAddr> = info
        .get_addresses()
        .iter()
        .filter_map(|scoped| match scoped {
            ScopedIp::V4(v4) => Some(SocketAddr::new(IpAddr::V4(*v4.addr()), port)),
            ScopedIp::V6(v6) => {
                let normalized = normalize_ip_addr(IpAddr::V6(*v6.addr()));
                match normalized {
                    IpAddr::V4(v4) => Some(SocketAddr::new(IpAddr::V4(v4), port)),
                    IpAddr::V6(ip6) => Some(SocketAddr::V6(SocketAddrV6::new(
                        ip6,
                        port,
                        0,
                        v6.scope_id().index,
                    ))),
                }
            }
            _ => None,
        })
        .collect();
    let endpoints = sort_probe_addrs(addrs);
    if endpoints.is_empty() {
        return None;
    }
    let txt: HashMap<String, String> = info
        .get_properties()
        .iter()
        .map(|p| (p.key().to_string(), p.val_str().to_string()))
        .collect();
    let fullname = info.get_fullname();
    let instance_name = instance_name_unescaped(fullname);
    let hostname = info.get_hostname().trim().trim_end_matches('.').to_string();
    Some(DiscoveredRemotePairingService {
        instance_name,
        hostname,
        port,
        endpoints,
        txt,
    })
}

/// Synchronously browse `service_type` up to `timeout`, always stopping and shutting down cleanly.
pub(crate) fn browse_service_type_blocking(
    service_type: &str,
    timeout: Duration,
) -> Vec<DiscoveredRemotePairingService> {
    let Ok(daemon) = ServiceDaemon::new() else {
        return Vec::new();
    };
    let _guard = BrowseCleanupGuard {
        daemon: &daemon,
        service_type,
    };
    if daemon
        .set_service_name_len_max(MDNS_SERVICE_NAME_LEN_MAX)
        .is_err()
    {
        return Vec::new();
    }
    let Ok(rx) = daemon.browse(service_type) else {
        return Vec::new();
    };
    let deadline = Instant::now() + timeout;
    let mut found: HashMap<String, DiscoveredRemotePairingService> = HashMap::new();
    while Instant::now() < deadline {
        match rx.recv_deadline(deadline) {
            Ok(ServiceEvent::ServiceResolved(info)) => {
                if let Some(svc) = resolved_service_to_discovered(&info) {
                    found.insert(info.get_fullname().to_string(), svc);
                }
            }
            Ok(_) => continue,
            Err(_) => break,
        }
    }
    found.into_values().collect()
}

/// Browse `_remotepairing._tcp.local.` with a strict timeout and guaranteed cleanup.
pub async fn browse_remotepairing_services(timeout: Duration) -> Vec<DiscoveredRemotePairingService> {
    let bounded = timeout.min(Duration::from_millis(5000));
    tokio::task::spawn_blocking(move || {
        browse_service_type_blocking(REMOTE_PAIRING_SERVICE_TYPE, bounded)
    })
    .await
    .unwrap_or_default()
}

fn txt_value_ci<'a>(txt: &'a HashMap<String, String>, key: &str) -> Option<&'a str> {
    if let Some(exact) = txt.get(key) {
        return Some(exact.as_str());
    }
    txt.iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.as_str())
}

fn normalize_hostname(host: &str) -> String {
    host.trim().trim_end_matches('.').to_ascii_lowercase()
}

/// Match all discovered `_remotepairing._tcp.local.` services for a persisted paired device,
/// ordered strictly by identity priority:
/// 1. Cryptographic `authTag` verification via `PeerDevice::validate_auth_tag(alt_irk, id, tag)`
///    (immune to DHCP IP and hostname changes).
/// 2. Case-insensitive `.local` hostname match against `meta.mdns_hostnames`.
/// 3. Normalized IP match against `meta.last_ip`.
///
/// Each input service appears at most once (under its highest-priority match kind).
pub fn match_discovered_services_for_pairing(
    rp: &RpPairingFile,
    meta: Option<&PairedIosDeviceMeta>,
    services: &[DiscoveredRemotePairingService],
) -> Vec<MatchedRemotePairingService> {
    let mut matched = Vec::new();
    let mut seen_indices = vec![false; services.len()];

    // Priority 1: cryptographic authTag match.
    if let Some(alt_irk) = rp.alt_irk().filter(|k| k.len() == 16) {
        for (idx, svc) in services.iter().enumerate() {
            let Some(auth_tag) = txt_value_ci(&svc.txt, "authTag").filter(|s| !s.is_empty()) else {
                continue;
            };
            let mut candidates: Vec<&str> = Vec::with_capacity(2);
            if let Some(txt_id) = txt_value_ci(&svc.txt, "identifier").filter(|s| !s.is_empty()) {
                candidates.push(txt_id);
            }
            if !svc.instance_name.is_empty() && !candidates.contains(&svc.instance_name.as_str()) {
                candidates.push(svc.instance_name.as_str());
            }
            if candidates
                .iter()
                .any(|cand| PeerDevice::validate_auth_tag(alt_irk, cand, auth_tag))
            {
                seen_indices[idx] = true;
                matched.push(MatchedRemotePairingService {
                    endpoints: svc.endpoints.clone(),
                    port: svc.port,
                    hostname: svc.hostname.clone(),
                    match_kind: RemotePairingMatchKind::AuthTag,
                });
            }
        }
    }

    let Some(meta) = meta else {
        return matched;
    };

    // Priority 2: `.local` hostname match.
    if !meta.mdns_hostnames.is_empty() {
        let wanted: Vec<String> = meta
            .mdns_hostnames
            .iter()
            .map(|h| normalize_hostname(h))
            .filter(|h| !h.is_empty())
            .collect();
        for (idx, svc) in services.iter().enumerate() {
            if seen_indices[idx] {
                continue;
            }
            let host = normalize_hostname(&svc.hostname);
            if !host.is_empty() && wanted.iter().any(|w| w == &host) {
                seen_indices[idx] = true;
                matched.push(MatchedRemotePairingService {
                    endpoints: svc.endpoints.clone(),
                    port: svc.port,
                    hostname: svc.hostname.clone(),
                    match_kind: RemotePairingMatchKind::Hostname,
                });
            }
        }
    }

    // Priority 3: last-known IP match.
    if let Some(last_ip) = meta
        .last_ip
        .as_deref()
        .and_then(|s| s.trim().parse::<IpAddr>().ok())
        .map(normalize_ip_addr)
    {
        for (idx, svc) in services.iter().enumerate() {
            if seen_indices[idx] {
                continue;
            }
            if svc
                .endpoints
                .iter()
                .any(|ep| normalize_ip_addr(ep.addr) == last_ip)
            {
                seen_indices[idx] = true;
                matched.push(MatchedRemotePairingService {
                    endpoints: svc.endpoints.clone(),
                    port: svc.port,
                    hostname: svc.hostname.clone(),
                    match_kind: RemotePairingMatchKind::Ip,
                });
            }
        }
    }

    matched
}

/// Match the highest-priority discovered `_remotepairing._tcp.local.` service to a paired device.
pub fn match_discovered_service_for_pairing(
    rp: &RpPairingFile,
    meta: Option<&PairedIosDeviceMeta>,
    services: &[DiscoveredRemotePairingService],
) -> Option<MatchedRemotePairingService> {
    match_discovered_services_for_pairing(rp, meta, services)
        .into_iter()
        .next()
}

/// Find the live SRV port advertised by `_remotepairing._tcp.local.` matching `target_addr`.
pub fn resolve_remotepairing_port_for_addr(
    target_addr: IpAddr,
    services: &[DiscoveredRemotePairingService],
) -> Option<u16> {
    let target = normalize_ip_addr(target_addr);
    services
        .iter()
        .find(|svc| {
            svc.endpoints
                .iter()
                .any(|ep| normalize_ip_addr(ep.addr) == target)
        })
        .map(|svc| svc.port)
}

#[cfg(test)]
#[path = "ios_mdns_tests.rs"]
mod tests;
