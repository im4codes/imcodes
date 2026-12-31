//! Wi-Fi / mDNS discovery and stale-endpoint fallback helpers for `IosBackend`.
//!
//! Separated from `ios.rs` to keep the main backend module concise while keeping
//! USB-first ordering, single-browse `list_devices()`, and same-request fallback
//! when a cached or persisted IP/port is stale after DHCP migration.

use super::*;

impl IosBackend {
    pub(super) async fn browse_remotepairing(&self) -> Vec<DiscoveredRemotePairingService> {
        #[cfg(test)]
        {
            self.mdns_browse_count
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if let Ok(guard) = self.mdns_services_override.lock() {
                if let Some(services) = guard.as_ref() {
                    return services.clone();
                }
            }
        }
        browse_remotepairing_services(DEFAULT_MDNS_BROWSE_TIMEOUT).await
    }

    pub(super) fn is_excluded_endpoint(
        excluded: &HashSet<(IpAddr, u16)>,
        ep: WifiEndpoint,
        port: u16,
    ) -> bool {
        let p = if port == 0 {
            DEFAULT_REMOTE_PAIRING_PORT
        } else {
            port
        };
        excluded.contains(&(normalize_ip_addr(ep.addr), p))
    }

    pub(super) fn filter_excluded_services(
        services: &[DiscoveredRemotePairingService],
        excluded: &HashSet<(IpAddr, u16)>,
    ) -> Vec<DiscoveredRemotePairingService> {
        if excluded.is_empty() {
            return services.to_vec();
        }
        services
            .iter()
            .filter_map(|svc| {
                let endpoints: Vec<WifiEndpoint> = svc
                    .endpoints
                    .iter()
                    .copied()
                    .filter(|ep| !Self::is_excluded_endpoint(excluded, *ep, svc.port))
                    .collect();
                if endpoints.is_empty() {
                    return None;
                }
                let mut cloned = svc.clone();
                cloned.endpoints = endpoints;
                Some(cloned)
            })
            .collect()
    }

    pub(super) async fn probe_candidates_with<F, Fut>(
        endpoints: &[WifiEndpoint],
        rp_port: u16,
        deadline: Instant,
        mut probe: F,
    ) -> Option<(WifiEndpoint, WifiPortProbe)>
    where
        F: FnMut(WifiEndpoint, u16) -> Fut,
        Fut: std::future::Future<Output = WifiPortProbe>,
    {
        let port = if rp_port == 0 {
            DEFAULT_REMOTE_PAIRING_PORT
        } else {
            rp_port
        };
        let mut lockdown_fallback: Option<(WifiEndpoint, WifiPortProbe)> = None;
        for &ep in endpoints {
            if deadline.saturating_duration_since(Instant::now()).is_zero() {
                break;
            }
            let ports = probe(ep, port).await;
            if ports.rp_49152 {
                return Some((ep, ports));
            }
            if ports.lockdown_62078 && lockdown_fallback.is_none() {
                lockdown_fallback = Some((ep, ports));
            }
        }
        lockdown_fallback
    }

    pub(super) async fn probe_candidates_for_port(
        &self,
        endpoints: &[WifiEndpoint],
        rp_port: u16,
        deadline: Instant,
    ) -> Option<(WifiEndpoint, WifiPortProbe)> {
        Self::probe_candidates_with(endpoints, rp_port, deadline, probe_wifi_ports_with_port).await
    }

    pub(super) async fn discover_wifi_endpoint_with_ports(
        &self,
        device_id: &str,
        mdns_hostnames: &[String],
        rp_port: u16,
    ) -> Option<(WifiEndpoint, u16, WifiPortProbe)> {
        let deadline = Instant::now() + WIFI_DISCOVERY_BUDGET;
        let port = if rp_port == 0 {
            DEFAULT_REMOTE_PAIRING_PORT
        } else {
            rp_port
        };
        if let Some((cached, cached_port)) = self.cached_wifi_endpoint_with_port(device_id) {
            let ports = probe_wifi_ports_with_port(cached, cached_port).await;
            if ports.any_open() {
                return Some((cached, cached_port, ports));
            }
            self.invalidate_wifi_state(device_id).await;
        }
        for host in mdns_hostnames {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            let lookup_budget = remaining.min(WIFI_RESOLVE_TIMEOUT);
            let Ok(Ok(iter)) = tokio::time::timeout(
                lookup_budget,
                tokio::net::lookup_host((host.as_str(), port)),
            )
            .await
            else {
                continue;
            };
            let candidates = sort_probe_addrs(iter.collect());
            if let Some((ep, ports)) = self
                .probe_candidates_for_port(&candidates, port, deadline)
                .await
            {
                self.cache_wifi_endpoint_with_port(device_id, ep, port);
                return Some((ep, port, ports));
            }
        }
        None
    }

    pub(super) fn maybe_refresh_paired_meta(
        &self,
        udid: &str,
        ep: WifiEndpoint,
        rp_port: u16,
        hostname: Option<&str>,
    ) {
        let _ = update_paired_device_endpoint(&self.data_dir, udid, ep.addr, rp_port, hostname);
    }

    pub(super) async fn probe_matched_services(
        &self,
        matches: &[crate::phone::ios_mdns::MatchedRemotePairingService],
        deadline: Instant,
    ) -> Option<(WifiEndpoint, u16, WifiPortProbe, Option<String>)> {
        let mut lockdown_fallback: Option<(WifiEndpoint, u16, WifiPortProbe, Option<String>)> =
            None;
        for matched in matches {
            if deadline.saturating_duration_since(Instant::now()).is_zero() {
                break;
            }
            if let Some((ep, ports)) = self
                .probe_candidates_for_port(&matched.endpoints, matched.port, deadline)
                .await
            {
                if ports.rp_49152 {
                    return Some((ep, matched.port, ports, Some(matched.hostname.clone())));
                }
                if lockdown_fallback.is_none() && ports.lockdown_62078 {
                    lockdown_fallback =
                        Some((ep, matched.port, ports, Some(matched.hostname.clone())));
                }
            }
        }
        lockdown_fallback
    }

    pub(super) async fn resolve_persisted_wifi_device(
        &self,
        device_id: &str,
        rp: &RpPairingFile,
        meta: Option<&PairedIosDeviceMeta>,
        mdns_services: Option<&[DiscoveredRemotePairingService]>,
        excluded: &HashSet<(IpAddr, u16)>,
        prefer_mdns: bool,
    ) -> Option<(WifiEndpoint, u16, WifiPortProbe, Option<String>)> {
        self.resolve_persisted_wifi_device_with_deadline(
            device_id,
            rp,
            meta,
            mdns_services,
            excluded,
            prefer_mdns,
            Instant::now() + WIFI_DISCOVERY_BUDGET,
        )
        .await
    }

    pub(super) async fn resolve_persisted_wifi_device_with_deadline(
        &self,
        device_id: &str,
        rp: &RpPairingFile,
        meta: Option<&PairedIosDeviceMeta>,
        mdns_services: Option<&[DiscoveredRemotePairingService]>,
        excluded: &HashSet<(IpAddr, u16)>,
        prefer_mdns: bool,
        deadline: Instant,
    ) -> Option<(WifiEndpoint, u16, WifiPortProbe, Option<String>)> {
        let preferred_port = self.preferred_rp_port(device_id, meta);
        let mut lockdown_fallback: Option<(WifiEndpoint, u16, WifiPortProbe, Option<String>)> =
            None;
        let mut record_fallback =
            |ep: WifiEndpoint, port: u16, ports: WifiPortProbe, host: Option<String>| {
                if lockdown_fallback.is_none() && ports.lockdown_62078 {
                    lockdown_fallback = Some((ep, port, ports, host));
                }
            };

        // 1. Live mDNS matches in strict priority order (authTag > hostname > IP);
        //    keep probing subsequent matching SRVs when an earlier SRV has no live RP port.
        if let Some(services) = mdns_services {
            let filtered = Self::filter_excluded_services(services, excluded);
            let matches = match_discovered_services_for_pairing(rp, meta, &filtered);
            if let Some((ep, port, ports, host)) =
                self.probe_matched_services(&matches, deadline).await
            {
                if ports.rp_49152 {
                    return Some((ep, port, ports, host));
                }
                record_fallback(ep, port, ports, host);
            }
        }

        if !prefer_mdns {
            // 2. Cached endpoint: require live RemotePairing port to short-circuit; a 62078-only
            //    response is retained as fallback while DNS/mDNS still look for RemotePairing.
            if let Some((cached, cached_port)) = self.cached_wifi_endpoint_with_port(device_id) {
                if !Self::is_excluded_endpoint(excluded, cached, cached_port) {
                    let ports = probe_wifi_ports_with_port(cached, cached_port).await;
                    if ports.rp_49152 {
                        return Some((cached, cached_port, ports, None));
                    }
                    if ports.lockdown_62078 {
                        record_fallback(cached, cached_port, ports, None);
                    } else {
                        self.invalidate_wifi_state(device_id).await;
                    }
                }
            }

            // 3. Persisted last_ip + last_port (and default 49152 fallback if different).
            if let Some(last_ip) = meta
                .and_then(|m| m.last_ip.as_deref())
                .and_then(|s| s.trim().parse::<IpAddr>().ok())
                .map(normalize_ip_addr)
            {
                let ep = WifiEndpoint {
                    addr: last_ip,
                    scope_id: None,
                };
                for port in [preferred_port, DEFAULT_REMOTE_PAIRING_PORT] {
                    if Self::is_excluded_endpoint(excluded, ep, port) {
                        if preferred_port == DEFAULT_REMOTE_PAIRING_PORT {
                            break;
                        }
                        continue;
                    }
                    let ports = probe_wifi_ports_with_port(ep, port).await;
                    if ports.rp_49152 {
                        return Some((ep, port, ports, None));
                    }
                    record_fallback(ep, port, ports, None);
                    if preferred_port == DEFAULT_REMOTE_PAIRING_PORT {
                        break;
                    }
                }
            }

            // 4. DNS lookup of persisted `.local` hostnames.
            if let Some(hostnames) = meta
                .map(|m| m.mdns_hostnames.as_slice())
                .filter(|h| !h.is_empty())
            {
                for host in hostnames {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        break;
                    }
                    let lookup_budget = remaining.min(WIFI_RESOLVE_TIMEOUT);
                    let Ok(Ok(iter)) = tokio::time::timeout(
                        lookup_budget,
                        tokio::net::lookup_host((host.as_str(), preferred_port)),
                    )
                    .await
                    else {
                        continue;
                    };
                    let candidates: Vec<WifiEndpoint> = sort_probe_addrs(iter.collect())
                        .into_iter()
                        .filter(|ep| !Self::is_excluded_endpoint(excluded, *ep, preferred_port))
                        .collect();
                    if let Some((ep, ports)) = self
                        .probe_candidates_for_port(&candidates, preferred_port, deadline)
                        .await
                    {
                        if ports.rp_49152 {
                            return Some((ep, preferred_port, ports, None));
                        }
                        record_fallback(ep, preferred_port, ports, None);
                    }
                }
            }
        }

        // 5. Bounded mDNS browse when caller did not already supply browse results.
        if mdns_services.is_none() {
            let services = self.browse_remotepairing().await;
            let filtered = Self::filter_excluded_services(&services, excluded);
            let matches = match_discovered_services_for_pairing(rp, meta, &filtered);
            let browse_deadline = Instant::now() + WIFI_DISCOVERY_BUDGET;
            if let Some((ep, port, ports, host)) =
                self.probe_matched_services(&matches, browse_deadline).await
            {
                if ports.rp_49152 {
                    return Some((ep, port, ports, host));
                }
                record_fallback(ep, port, ports, host);
            }
        }

        lockdown_fallback
    }

    pub(super) async fn resolve_mdns_wifi_fallback(
        &self,
        device_id: &str,
        excluded: &HashSet<(IpAddr, u16)>,
    ) -> Option<(WifiEndpoint, u16, WifiPortProbe, Option<IosProvider>)> {
        let rp = self.load_rp_pairing(device_id)?;
        let meta = load_paired_device_meta(&self.data_dir, device_id)
            .ok()
            .flatten();
        let (ep, rp_port, ports, hostname) = self
            .resolve_persisted_wifi_device(device_id, &rp, meta.as_ref(), None, excluded, true)
            .await?;
        if !ports.rp_49152 {
            return None;
        }
        self.cache_wifi_endpoint_with_port(device_id, ep, rp_port);
        self.maybe_refresh_paired_meta(device_id, ep, rp_port, hostname.as_deref());
        let lockdown_provider = if ports.lockdown_62078 {
            match UsbmuxdConnection::default().await {
                Ok(mut mux) => self
                    .build_wifi_provider(&mut mux, device_id, ep, rp_port)
                    .await
                    .ok(),
                Err(_) => None,
            }
        } else {
            None
        };
        Some((ep, rp_port, ports, lockdown_provider))
    }

    pub(super) async fn resolve_device(&self, device_id: &str) -> Result<ResolvedIosDevice, String> {
        let empty = HashSet::new();
        self.resolve_device_with_options(device_id, &empty, false)
            .await
    }

    pub(super) async fn resolve_device_with_options(
        &self,
        device_id: &str,
        excluded: &HashSet<(IpAddr, u16)>,
        prefer_mdns: bool,
    ) -> Result<ResolvedIosDevice, String> {
        let mut mux_opt = UsbmuxdConnection::default().await.ok();
        let addr = UsbmuxdAddr::default();
        let has_rp_pairing = self.load_rp_pairing(device_id).is_some();
        let mut lockdown_fallback: Option<ResolvedIosDevice> = None;

        // 1. Prefer live usbmuxd entries (USB first, then Network IP).
        if let Some(mux) = mux_opt.as_mut() {
            if let Ok(devices) = mux.get_devices().await {
                if let Some(usb_dev) = devices
                    .iter()
                    .find(|d| d.udid == device_id && matches!(d.connection_type, Connection::Usb))
                {
                    return Ok(ResolvedIosDevice::Usb(
                        usb_dev.to_provider(addr, DEFAULT_LABEL),
                    ));
                }
                if !prefer_mdns {
                    if let Some(net_dev) = devices.iter().find(|d| {
                        d.udid == device_id && matches!(d.connection_type, Connection::Network(_))
                    }) {
                        if let Connection::Network(ip) = net_dev.connection_type {
                            let ep = WifiEndpoint {
                                addr: normalize_ip_addr(ip),
                                scope_id: None,
                            };
                            let meta = load_paired_device_meta(&self.data_dir, device_id)
                                .ok()
                                .flatten();
                            let rp_port = self.preferred_rp_port(device_id, meta.as_ref());
                            if !Self::is_excluded_endpoint(excluded, ep, rp_port) {
                                let ports = probe_wifi_ports_with_port(ep, rp_port).await;
                                let lockdown_provider = if ports.lockdown_62078 {
                                    self.build_wifi_provider(mux, device_id, ep, rp_port)
                                        .await
                                        .ok()
                                } else {
                                    if ports.rp_49152 {
                                        self.cache_wifi_endpoint_with_port(device_id, ep, rp_port);
                                    }
                                    None
                                };
                                let resolved = ResolvedIosDevice::Wifi {
                                    endpoint: ep,
                                    rp_port,
                                    ports,
                                    lockdown_provider,
                                };
                                if ports.rp_49152 || !has_rp_pairing {
                                    return Ok(resolved);
                                }
                                if ports.lockdown_62078 && lockdown_fallback.is_none() {
                                    lockdown_fallback = Some(resolved);
                                }
                            }
                        }
                    }
                }
            }
        }

        // 2. Try cached Wi-Fi endpoint (require live RemotePairing port to short-circuit).
        if !prefer_mdns {
            if let Some((cached, rp_port)) = self.cached_wifi_endpoint_with_port(device_id) {
                if !Self::is_excluded_endpoint(excluded, cached, rp_port) {
                    let ports = probe_wifi_ports_with_port(cached, rp_port).await;
                    if ports.rp_49152 || (ports.lockdown_62078 && !has_rp_pairing) {
                        let lockdown_provider = match (ports.lockdown_62078, mux_opt.as_mut()) {
                            (true, Some(mux)) => self
                                .build_wifi_provider(mux, device_id, cached, rp_port)
                                .await
                                .ok(),
                            _ => None,
                        };
                        return Ok(ResolvedIosDevice::Wifi {
                            endpoint: cached,
                            rp_port,
                            ports,
                            lockdown_provider,
                        });
                    }
                    if ports.lockdown_62078 {
                        if lockdown_fallback.is_none() {
                            let lp = match mux_opt.as_mut() {
                                Some(mux) => self
                                    .build_wifi_provider(mux, device_id, cached, rp_port)
                                    .await
                                    .ok(),
                                None => None,
                            };
                            lockdown_fallback = Some(ResolvedIosDevice::Wifi {
                                endpoint: cached,
                                rp_port,
                                ports,
                                lockdown_provider: lp,
                            });
                        }
                    } else {
                        self.invalidate_wifi_state(device_id).await;
                    }
                }
            }
        }

        // 3. Discover pure Wi-Fi endpoint from devicectl mDNS `.local` hostnames (macOS).
        #[cfg(target_os = "macos")]
        {
            if !prefer_mdns {
                let entries = list_devicectl_entries().await;
                if let Some(entry) = entries.into_iter().find(|e| e.info.id == device_id) {
                    let meta = load_paired_device_meta(&self.data_dir, device_id)
                        .ok()
                        .flatten();
                    let preferred_port = self.preferred_rp_port(device_id, meta.as_ref());
                    if let Some((ep, rp_port, ports)) = self
                        .discover_wifi_endpoint_with_ports(
                            device_id,
                            &entry.mdns_hostnames,
                            preferred_port,
                        )
                        .await
                    {
                        if !Self::is_excluded_endpoint(excluded, ep, rp_port)
                            && (ports.rp_49152 || !has_rp_pairing)
                        {
                            let lockdown_provider = match (ports.lockdown_62078, mux_opt.as_mut()) {
                                (true, Some(mux)) => self
                                    .build_wifi_provider(mux, device_id, ep, rp_port)
                                    .await
                                    .ok(),
                                _ => None,
                            };
                            return Ok(ResolvedIosDevice::Wifi {
                                endpoint: ep,
                                rp_port,
                                ports,
                                lockdown_provider,
                            });
                        }
                        if ports.lockdown_62078 && lockdown_fallback.is_none() {
                            let lp = match mux_opt.as_mut() {
                                Some(mux) => self
                                    .build_wifi_provider(mux, device_id, ep, rp_port)
                                    .await
                                    .ok(),
                                None => None,
                            };
                            lockdown_fallback = Some(ResolvedIosDevice::Wifi {
                                endpoint: ep,
                                rp_port,
                                ports,
                                lockdown_provider: lp,
                            });
                        }
                    }
                    if !has_rp_pairing {
                        return if let Some(fb) = lockdown_fallback {
                            Ok(fb)
                        } else {
                            Err(format!(
                                "ios_wifi_unreachable: {device_id} unreachable over USB or Wi-Fi (ports {preferred_port}/{LOCKDOWN_TCP_PORT})"
                            ))
                        };
                    }
                }
            }
        }

        // 4. Discover locally persisted RemotePairing device (cross-platform: works on Windows/Linux
        //    with zero USB cable, zero usbmuxd/iTunes, and zero macOS devicectl).
        if let Some(rp) = self.load_rp_pairing(device_id) {
            let meta = load_paired_device_meta(&self.data_dir, device_id)
                .ok()
                .flatten();
            let preferred_port = self.preferred_rp_port(device_id, meta.as_ref());
            if let Some((ep, rp_port, ports, hostname)) = self
                .resolve_persisted_wifi_device(
                    device_id,
                    &rp,
                    meta.as_ref(),
                    None,
                    excluded,
                    prefer_mdns,
                )
                .await
            {
                if ports.rp_49152 {
                    self.cache_wifi_endpoint_with_port(device_id, ep, rp_port);
                    self.maybe_refresh_paired_meta(device_id, ep, rp_port, hostname.as_deref());
                }
                let lockdown_provider = match (ports.lockdown_62078, mux_opt.as_mut()) {
                    (true, Some(mux)) => self
                        .build_wifi_provider(mux, device_id, ep, rp_port)
                        .await
                        .ok(),
                    _ => None,
                };
                return Ok(ResolvedIosDevice::Wifi {
                    endpoint: ep,
                    rp_port,
                    ports,
                    lockdown_provider,
                });
            }
            if let Some(fb) = lockdown_fallback {
                return Ok(fb);
            }
            return Err(format!(
                "ios_wifi_unreachable: {device_id} unreachable over USB or Wi-Fi (ports {preferred_port}/{LOCKDOWN_TCP_PORT})"
            ));
        }

        if let Some(fb) = lockdown_fallback {
            return Ok(fb);
        }
        Err("ios_device_not_found: device not found over USB or Wi-Fi".to_string())
    }
}
