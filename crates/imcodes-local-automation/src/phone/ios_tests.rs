use super::*;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV6};

#[test]
fn classifies_wifi_device_status_for_ready_pairing_required_and_unreachable() {
    let full_caps = CoreDeviceCaps {
        has_screencapture: true,
        has_hid_universal: true,
        has_hid_indigo: true,
        has_display_service: true,
        has_orientation_service: true,
        has_device_info: true,
        ..Default::default()
    };
    let (conn, status, caps) = classify_wifi_device_status(Some(&full_caps), true, true, true);
    assert!(conn);
    assert_eq!(status, "coredevice_ready");
    assert!(caps.contains(&"wifi".to_string()));
    assert!(caps.contains(&"lock".to_string()));
    assert!(caps.contains(&"ocr".to_string()));
    assert!(caps.contains(&"coredevice_screenshot".to_string()));
    assert!(caps.contains(&"coredevice_hid".to_string()));
    assert!(caps.contains(&"swipe".to_string()));
    assert!(caps.contains(&"tap".to_string()));
    assert!(!caps.contains(&"usb_required_for_touch".to_string()));

    // Paired Wi-Fi device with no RpPairingFile yet: connected + wifi_pairing_required + ocr + lock
    let (conn, status, caps) = classify_wifi_device_status(None, true, true, true);
    assert!(conn);
    assert_eq!(status, "wifi_pairing_required");
    assert!(caps.contains(&"wifi".to_string()));
    assert!(caps.contains(&"lock".to_string()));
    assert!(caps.contains(&"ocr".to_string()));
    assert!(!caps.contains(&"coredevice_hid".to_string()));
    assert!(!caps.contains(&"usb_required_for_touch".to_string()));

    // Reachable via devicectl only (no lockdownd 62078)
    let (conn, status, caps) = classify_wifi_device_status(None, false, false, true);
    assert!(conn);
    assert_eq!(status, "wifi_pairing_required");
    assert!(caps.contains(&"ocr".to_string()));
    assert!(!caps.contains(&"lock".to_string()));

    // Truly unreachable
    let (conn, status, caps) = classify_wifi_device_status(None, false, false, false);
    assert!(!conn);
    assert_eq!(status, "wifi_unreachable");
    assert_eq!(caps, vec!["wifi".to_string()]);
}

#[test]
fn classifies_macos_local_network_permission_error_distinctly() {
    let mapped = classify_macos_native_probe_error(
        "macos_local_network_permission_required: Operation not permitted (os error 1)",
    );
    assert_eq!(
        mapped,
        Some((
            false,
            "local_network_permission_required",
            vec!["wifi".to_string()]
        ))
    );
    assert_eq!(
        classify_macos_native_probe_error("ios_macos_native_device_not_found: abc"),
        None
    );
    assert_eq!(
        classify_macos_native_probe_error("ios_wifi_remote_pairing_rejected: bad key"),
        None
    );
}

#[test]
fn extracts_mdns_local_hostnames_and_sanitizes_device_name() {
    let cp = serde_json::json!({
        "localHostnames": [
            "KOCAs-iPhone-16.coredevice.local",
            "00008140-001148123CC0801C.coredevice.local"
        ],
        "potentialHostnames": [
            "KOCAs-iPhone-16.coredevice.local",
            "236E587B-47E4-5C91-9213-4D3E2B4434AD.coredevice.local"
        ]
    });
    let hosts = extract_mdns_hostnames(Some(&cp), "KOCA\u{2019}s iPhone 16");
    assert_eq!(
        hosts,
        vec![
            "KOCAs-iPhone-16.local",
            "00008140-001148123CC0801C.local",
            "236E587B-47E4-5C91-9213-4D3E2B4434AD.local",
        ]
    );

    let fallback = extract_mdns_hostnames(None, "KOCA\u{2019}s iPhone 16");
    assert_eq!(fallback, vec!["KOCAs-iPhone-16.local"]);
}

#[test]
fn sorts_ipv4_lan_before_link_local_ipv6_and_dedups() {
    let addrs = vec![
        SocketAddr::V6(SocketAddrV6::new(
            Ipv6Addr::new(0xfe80, 0, 0, 0, 1, 2, 3, 4),
            62078,
            0,
            5,
        )),
        SocketAddr::V4(std::net::SocketAddrV4::new(Ipv4Addr::new(169, 254, 1, 2), 62078)),
        SocketAddr::V4(std::net::SocketAddrV4::new(Ipv4Addr::new(192, 168, 0, 230), 62078)),
        SocketAddr::V4(std::net::SocketAddrV4::new(Ipv4Addr::new(192, 168, 0, 230), 62078)),
    ];
    let sorted = sort_probe_addrs(addrs);
    assert_eq!(sorted.len(), 3);
    assert_eq!(sorted[0].addr, IpAddr::V4(Ipv4Addr::new(192, 168, 0, 230)));
    assert_eq!(sorted[0].scope_id, None);
    assert_eq!(sorted[1].addr, IpAddr::V4(Ipv4Addr::new(169, 254, 1, 2)));
    assert_eq!(
        sorted[2].addr,
        IpAddr::V6(Ipv6Addr::new(0xfe80, 0, 0, 0, 1, 2, 3, 4))
    );
    assert_eq!(sorted[2].scope_id, Some(5));
}

#[test]
fn records_png_ihdr_orientation_fallback_for_portrait_and_landscape() {
    fn make_png_header(w: u32, h: u32) -> Vec<u8> {
        let mut buf = Vec::with_capacity(24);
        buf.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        buf.extend_from_slice(&13u32.to_be_bytes());
        buf.extend_from_slice(b"IHDR");
        buf.extend_from_slice(&w.to_be_bytes());
        buf.extend_from_slice(&h.to_be_bytes());
        buf
    }

    let backend = IosBackend::new();
    assert_eq!(backend.last_orientation("dev-a"), None);

    backend.record_png_orientation("dev-a", &make_png_header(1320, 2868));
    assert_eq!(backend.last_orientation("dev-a").as_deref(), Some("portrait"));
    assert_eq!(backend.last_orientation("dev-b"), None);

    backend.record_png_orientation("dev-a", &make_png_header(2868, 1320));
    assert_eq!(backend.last_orientation("dev-a").as_deref(), Some("landscape_left"));

    // Different devices keep independent orientations.
    backend.record_png_orientation("dev-b", &make_png_header(1170, 2532));
    assert_eq!(backend.last_orientation("dev-b").as_deref(), Some("portrait"));
    assert_eq!(backend.last_orientation("dev-a").as_deref(), Some("landscape_left"));
}

#[tokio::test]
async fn wifi_cache_and_eviction_are_isolated_per_device() {
    let backend = IosBackend::new();
    let ep1 = WifiEndpoint {
        addr: IpAddr::V4(Ipv4Addr::new(192, 168, 0, 230)),
        scope_id: None,
    };
    let ep2 = WifiEndpoint {
        addr: IpAddr::V4(Ipv4Addr::new(192, 168, 0, 231)),
        scope_id: None,
    };
    backend.cache_wifi_endpoint("udid-1", ep1);
    backend.cache_wifi_endpoint("udid-2", ep2);
    assert_eq!(backend.cached_wifi_endpoint("udid-1"), Some(ep1));
    assert_eq!(backend.cached_wifi_endpoint("udid-2"), Some(ep2));

    backend.invalidate_wifi_state("udid-1").await;
    assert_eq!(backend.cached_wifi_endpoint("udid-1"), None);
    assert_eq!(backend.cached_wifi_endpoint("udid-2"), Some(ep2));

    // Live SRV port is tracked alongside endpoint.
    backend.cache_wifi_endpoint_with_port("udid-3", ep1, 51234);
    assert_eq!(backend.cached_wifi_endpoint_with_port("udid-3"), Some((ep1, 51234)));
}

#[tokio::test]
async fn persisted_paired_device_lists_as_unreachable_and_resolves_non_default_port_without_usbmuxd() {
    use crate::phone::ios_remote_pairing::{
        save_paired_device_meta, save_pairing_file, PairedIosDeviceMeta,
    };

    let dir = tempfile::tempdir().unwrap();
    let backend = IosBackend::with_data_dir(dir.path().to_path_buf());
    let udid = "00008140-001148123CC08099";
    let mut rp = RpPairingFile::generate("IM.codes-win-test");
    rp.alt_irk = Some(vec![0x33u8; 16]);
    save_pairing_file(dir.path(), udid, &rp).unwrap();

    // Pick a closed local port so the sleeping device appears as wifi_unreachable with persisted name.
    let closed_port = {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        l.local_addr().unwrap().port()
    };
    save_paired_device_meta(
        dir.path(),
        &PairedIosDeviceMeta {
            udid: udid.to_string(),
            device_name: Some("Sleeping Win iPhone".to_string()),
            model: Some("iPhone17,3".to_string()),
            last_ip: Some("127.0.0.1".to_string()),
            last_port: Some(closed_port),
            mdns_hostnames: Vec::new(),
            updated_at_ms: 1,
        },
    )
    .unwrap();

    let listed = backend.list_devices().await.unwrap();
    let entry = listed.iter().find(|d| d.id == udid).expect("persisted device must be listed");
    assert_eq!(entry.name, "Sleeping Win iPhone");
    assert!(!entry.connected);
    assert_eq!(entry.status.as_deref(), Some("wifi_unreachable"));
    assert_eq!(entry.capabilities, vec!["wifi".to_string()]);

    // Open a listener on a non-default SRV port -> resolve_device finds it directly without usbmuxd/devicectl.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let live_port = listener.local_addr().unwrap().port();
    save_paired_device_meta(
        dir.path(),
        &PairedIosDeviceMeta {
            udid: udid.to_string(),
            device_name: Some("Sleeping Win iPhone".to_string()),
            model: Some("iPhone17,3".to_string()),
            last_ip: Some("127.0.0.1".to_string()),
            last_port: Some(live_port),
            mdns_hostnames: Vec::new(),
            updated_at_ms: 2,
        },
    )
    .unwrap();

    match backend.resolve_device(udid).await.expect("persisted live device must resolve") {
        ResolvedIosDevice::Wifi {
            endpoint,
            rp_port,
            ports,
            ..
        } => {
            assert_eq!(endpoint.addr, IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)));
            assert_eq!(rp_port, live_port);
            assert!(ports.rp_49152);
        }
        ResolvedIosDevice::Usb(_) => panic!("expected Wi-Fi resolution"),
    }
    drop(listener);
}

#[tokio::test]
async fn stale_tcp_reachable_endpoint_falls_back_to_live_mdns_on_resolve_list_and_control() {
    use crate::phone::ios_remote_pairing::{
        load_paired_device_meta, save_paired_device_meta, save_pairing_file, PairedIosDeviceMeta,
    };
    use base64::engine::general_purpose::STANDARD as B64;
    use base64::Engine as _;
    use idevice::remote_pairing::compute_auth_tag;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let dir = tempfile::tempdir().unwrap();
    let backend = IosBackend::with_data_dir(dir.path().to_path_buf());
    let udid = "00008140-001148123CC080AA";
    let alt_irk = [0x66u8; 16];
    let mut rp = RpPairingFile::generate("IM.codes-dhcp-test");
    rp.alt_irk = Some(alt_irk.to_vec());
    save_pairing_file(dir.path(), udid, &rp).unwrap();

    // Stale listener stays TCP-reachable and immediately drops connections (simulates old IP/port
    // still responding to TCP probes after DHCP migration or service reassignment).
    let stale_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let stale_port = stale_listener.local_addr().unwrap().port();
    let stale_accepts = Arc::new(AtomicUsize::new(0));
    let stale_accepts_bg = stale_accepts.clone();
    let stale_task = tokio::spawn(async move {
        while let Ok((stream, _)) = stale_listener.accept().await {
            stale_accepts_bg.fetch_add(1, Ordering::SeqCst);
            drop(stream);
        }
    });

    // Live listener stands in for the migrated device on a non-default SRV port.
    let live_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let live_port = live_listener.local_addr().unwrap().port();
    let live_accepts = Arc::new(AtomicUsize::new(0));
    let live_accepts_bg = live_accepts.clone();
    let live_task = tokio::spawn(async move {
        while let Ok((stream, _)) = live_listener.accept().await {
            live_accepts_bg.fetch_add(1, Ordering::SeqCst);
            drop(stream);
        }
    });

    let service_id = "DHCP-MIGRATED-IPHONE";
    let auth_tag = B64.encode(compute_auth_tag(&alt_irk, service_id));
    *backend.mdns_services_override.lock().unwrap() = Some(vec![
        DiscoveredRemotePairingService {
            instance_name: "STALE-RECORD".to_string(),
            hostname: "Old-Phone.local".to_string(),
            port: stale_port,
            endpoints: vec![WifiEndpoint {
                addr: IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
                scope_id: None,
            }],
            txt: HashMap::from([
                ("identifier".to_string(), service_id.to_string()),
                ("authTag".to_string(), auth_tag.clone()),
            ]),
        },
        DiscoveredRemotePairingService {
            instance_name: service_id.to_string(),
            hostname: "Migrated-Phone.local".to_string(),
            port: live_port,
            endpoints: vec![WifiEndpoint {
                addr: IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
                scope_id: None,
            }],
            txt: HashMap::from([
                ("identifier".to_string(), service_id.to_string()),
                ("authTag".to_string(), auth_tag),
            ]),
        },
    ]);

    save_paired_device_meta(
        dir.path(),
        &PairedIosDeviceMeta {
            udid: udid.to_string(),
            device_name: Some("Migrated iPhone".to_string()),
            model: Some("iPhone17,3".to_string()),
            last_ip: Some("127.0.0.1".to_string()),
            last_port: Some(stale_port),
            mdns_hostnames: vec!["Old-Phone.local".to_string()],
            updated_at_ms: 1,
        },
    )
    .unwrap();
    backend.cache_wifi_endpoint_with_port(
        udid,
        WifiEndpoint {
            addr: IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
            scope_id: None,
        },
        stale_port,
    );

    // 1. Control entry (perform_gesture) tries stale_port, fails, excludes it in the SAME request,
    //    falls back to the live mDNS candidate (live_port), refreshes cache + metadata, and connects.
    let _ = backend
        .perform_gesture(udid, PhoneGestureKind::KeyHome, None)
        .await;
    assert!(
        stale_accepts.load(Ordering::SeqCst) >= 1,
        "stale cached endpoint should be attempted first"
    );
    assert!(
        live_accepts.load(Ordering::SeqCst) >= 1,
        "control request must fall back to live mDNS non-default port {live_port} in the same request"
    );
    // The fake live_listener closes immediately without speaking RemotePairing, so the
    // failed transport evicts the transient cache while persisted metadata retains live_port.
    assert_eq!(backend.cached_wifi_endpoint_with_port(udid), None);
    let refreshed = load_paired_device_meta(dir.path(), udid).unwrap().unwrap();
    assert_eq!(refreshed.last_port, Some(live_port));
    assert!(refreshed
        .mdns_hostnames
        .iter()
        .any(|h| h.eq_ignore_ascii_case("Migrated-Phone.local")));

    // 2. list_devices() must run exactly ONE bounded mDNS browse, try stale_port then
    //    live_port from the SAME batch, and emit the device once.
    stale_accepts.store(0, Ordering::SeqCst);
    live_accepts.store(0, Ordering::SeqCst);
    backend.mdns_browse_count.store(0, Ordering::SeqCst);
    let listed = backend.list_devices().await.unwrap();
    let matches: Vec<_> = listed.iter().filter(|d| d.id == udid).collect();
    assert_eq!(matches.len(), 1, "list_devices must not duplicate deferred/paired entries");
    assert_eq!(
        backend.mdns_browse_count.load(Ordering::SeqCst),
        1,
        "list_devices must perform at most one bounded mDNS browse"
    );
    assert!(
        stale_accepts.load(Ordering::SeqCst) >= 1 && live_accepts.load(Ordering::SeqCst) >= 1,
        "list_devices must advance past stale TCP-open SRV to the later live SRV in the same batch"
    );

    stale_task.abort();
    live_task.abort();
}

#[tokio::test]
async fn probe_candidates_prefers_rp_over_earlier_lockdown_only_endpoint() {
    let ep_lockdown_only = WifiEndpoint {
        addr: IpAddr::V4(Ipv4Addr::new(192, 168, 1, 10)),
        scope_id: None,
    };
    let ep_rp_live = WifiEndpoint {
        addr: IpAddr::V6(Ipv6Addr::new(0xfe80, 0, 0, 0, 1, 2, 3, 4)),
        scope_id: Some(7),
    };
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut probed = Vec::new();
    let found = IosBackend::probe_candidates_with(
        &[ep_lockdown_only, ep_rp_live],
        51234,
        deadline,
        |ep, port| {
            probed.push((ep, port));
            async move {
                if ep == ep_lockdown_only {
                    WifiPortProbe {
                        rp_49152: false,
                        lockdown_62078: true,
                    }
                } else {
                    WifiPortProbe {
                        rp_49152: true,
                        lockdown_62078: false,
                    }
                }
            }
        },
    )
    .await
    .expect("must return live RemotePairing candidate");

    assert_eq!(probed, vec![(ep_lockdown_only, 51234), (ep_rp_live, 51234)]);
    assert_eq!(found.0, ep_rp_live);
    assert!(found.1.rp_49152);

    // When only 62078 is open across all candidates, retain the 62078 fallback.
    let fallback = IosBackend::probe_candidates_with(
        &[ep_lockdown_only],
        51234,
        deadline,
        |_, _| async {
            WifiPortProbe {
                rp_49152: false,
                lockdown_62078: true,
            }
        },
    )
    .await
    .expect("must keep 62078 fallback when no RP port is open");
    assert_eq!(fallback.0, ep_lockdown_only);
    assert!(fallback.1.lockdown_62078);
    assert!(!fallback.1.rp_49152);
}

#[test]
fn wifi_endpoint_failover_only_allows_pre_command_errors() {
    for pre in [
        "ios_wifi_rp_connect_timeout",
        "ios_wifi_rp_connect_failed: reset",
        "ios_wifi_rp_handshake_timeout",
        "ios_wifi_rp_handshake_failed: eof",
        "ios_wifi_rp_verify_timeout",
        "ios_wifi_rp_tls_psk_failed: bad psk",
        "ios_wifi_remote_pairing_rejected: unknown",
        "ios_coredevice_rsd_connect_failed: refused",
        "ios_coredevice_rsd_handshake_timeout",
    ] {
        assert!(
            is_wifi_pre_command_error(pre),
            "expected pre-command failover to be allowed for {pre}"
        );
    }

    for post in [
        "ios_coredevice_power_down_failed: pipe",
        "ios_coredevice_power_up_failed: timeout",
        "ios_coredevice_power_timeout",
        "ios_coredevice_home_down_failed: pipe",
        "ios_coredevice_home_up_failed: eof",
        "ios_coredevice_indigo_home_timeout",
        "ios_coredevice_hid_failed",
        "ios_wda_or_rsd_required: CoreDevice HID service unavailable",
        "macos_local_network_permission_required: eperm",
    ] {
        assert!(
            !is_wifi_pre_command_error(post),
            "must NOT fail over and replay after possible command start for {post}"
        );
    }
}

#[tokio::test]
async fn closed_first_srv_and_multi_addr_srv_still_reach_later_live_endpoint() {
    use crate::phone::ios_remote_pairing::{save_pairing_file, PairedIosDeviceMeta};
    use base64::engine::general_purpose::STANDARD as B64;
    use base64::Engine as _;
    use idevice::remote_pairing::compute_auth_tag;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let dir = tempfile::tempdir().unwrap();
    let backend = IosBackend::with_data_dir(dir.path().to_path_buf());
    let udid = "00008140-001148123CC080BB";
    let alt_irk = [0x77u8; 16];
    let mut rp = RpPairingFile::generate("IM.codes-multi-srv");
    rp.alt_irk = Some(alt_irk.to_vec());
    save_pairing_file(dir.path(), udid, &rp).unwrap();

    // Closed port simulates a stale SRV whose RemotePairing port is completely closed.
    let closed_port = {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        l.local_addr().unwrap().port()
    };

    // Live listener on a non-default SRV port simulates the real reachable iPhone.
    let live_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let live_port = live_listener.local_addr().unwrap().port();
    let live_accepts = Arc::new(AtomicUsize::new(0));
    let live_accepts_bg = live_accepts.clone();
    let live_task = tokio::spawn(async move {
        while let Ok((stream, _)) = live_listener.accept().await {
            live_accepts_bg.fetch_add(1, Ordering::SeqCst);
            drop(stream);
        }
    });

    let service_id = "MULTI-SRV-DEVICE";
    let auth_tag = B64.encode(compute_auth_tag(&alt_irk, service_id));
    let meta = PairedIosDeviceMeta {
        udid: udid.to_string(),
        device_name: Some("Multi SRV iPhone".to_string()),
        model: Some("iPhone17,3".to_string()),
        last_ip: None,
        last_port: None,
        mdns_hostnames: vec!["Fallback-Host.local".to_string()],
        updated_at_ms: 1,
    };

    // SRV 1 matches on Priority 1 (authTag) but has ALL RP ports closed.
    // SRV 2 matches on Priority 1 (authTag) with multiple addresses where only the later IPv4 works.
    let services = vec![
        DiscoveredRemotePairingService {
            instance_name: service_id.to_string(),
            hostname: "Dead-SRV.local".to_string(),
            port: closed_port,
            endpoints: vec![WifiEndpoint {
                addr: IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
                scope_id: None,
            }],
            txt: HashMap::from([
                ("identifier".to_string(), service_id.to_string()),
                ("authTag".to_string(), auth_tag.clone()),
            ]),
        },
        DiscoveredRemotePairingService {
            instance_name: service_id.to_string(),
            hostname: "Live-MultiAddr-SRV.local".to_string(),
            port: live_port,
            endpoints: vec![
                WifiEndpoint {
                    addr: IpAddr::V6(Ipv6Addr::LOCALHOST),
                    scope_id: None,
                },
                WifiEndpoint {
                    addr: IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
                    scope_id: None,
                },
            ],
            txt: HashMap::from([
                ("identifier".to_string(), service_id.to_string()),
                ("authTag".to_string(), auth_tag.clone()),
            ]),
        },
        // Priority 2 hostname-only entry must stay ranked after Priority 1 authTag matches.
        DiscoveredRemotePairingService {
            instance_name: "HOST-ONLY".to_string(),
            hostname: "Fallback-Host.local".to_string(),
            port: closed_port,
            endpoints: vec![WifiEndpoint {
                addr: IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
                scope_id: None,
            }],
            txt: HashMap::new(),
        },
    ];

    let all_matches = match_discovered_services_for_pairing(&rp, Some(&meta), &services);
    assert_eq!(all_matches.len(), 3);
    assert_eq!(all_matches[0].hostname, "Dead-SRV.local");
    assert_eq!(all_matches[1].hostname, "Live-MultiAddr-SRV.local");
    assert_eq!(all_matches[2].hostname, "Fallback-Host.local");
    assert_eq!(
        all_matches[2].match_kind,
        crate::phone::ios_mdns::RemotePairingMatchKind::Hostname
    );

    *backend.mdns_services_override.lock().unwrap() = Some(services.clone());

    // 1. Supplied-batch resolution skips dead SRV 1 and probes SRV 2's later live IPv4 endpoint.
    let empty = HashSet::new();
    let (ep, port, ports, host) = backend
        .resolve_persisted_wifi_device(udid, &rp, Some(&meta), Some(&services), &empty, true)
        .await
        .expect("must advance past closed SRV 1 to live SRV 2");
    assert_eq!(ep.addr, IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)));
    assert_eq!(port, live_port);
    assert!(ports.rp_49152);
    assert_eq!(host.as_deref(), Some("Live-MultiAddr-SRV.local"));

    // 2. Control failover browse path (mdns_services = None) also advances past closed SRV 1.
    let (fb_ep, fb_port, fb_ports, _) = backend
        .resolve_mdns_wifi_fallback(udid, &empty)
        .await
        .expect("control mDNS fallback must advance past closed SRV 1 to live SRV 2");
    assert_eq!(fb_ep.addr, IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)));
    assert_eq!(fb_port, live_port);
    assert!(fb_ports.rp_49152);

    // 3. list_devices() performs exactly 1 mDNS browse and reaches live_port.
    live_accepts.store(0, Ordering::SeqCst);
    backend.mdns_browse_count.store(0, Ordering::SeqCst);
    let listed = backend.list_devices().await.unwrap();
    let matches: Vec<_> = listed.iter().filter(|d| d.id == udid).collect();
    assert_eq!(matches.len(), 1);
    assert_eq!(backend.mdns_browse_count.load(Ordering::SeqCst), 1);
    assert!(live_accepts.load(Ordering::SeqCst) >= 1);

    // 4. Single SRV publishing 3 endpoints must yield matched_endpoints == 3 (not capped by srv count).
    let single_srv_3_addrs = vec![DiscoveredRemotePairingService {
        instance_name: service_id.to_string(),
        hostname: "Three-Addrs.local".to_string(),
        port: live_port,
        endpoints: vec![
            WifiEndpoint {
                addr: IpAddr::V4(Ipv4Addr::new(127, 0, 0, 2)),
                scope_id: None,
            },
            WifiEndpoint {
                addr: IpAddr::V6(Ipv6Addr::LOCALHOST),
                scope_id: None,
            },
            WifiEndpoint {
                addr: IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
                scope_id: None,
            },
        ],
        txt: HashMap::from([
            ("identifier".to_string(), service_id.to_string()),
            ("authTag".to_string(), auth_tag),
        ]),
    }];
    let count: usize = match_discovered_services_for_pairing(&rp, None, &single_srv_3_addrs)
        .iter()
        .map(|m| m.endpoints.len())
        .sum();
    assert_eq!(count, 3);

    live_task.abort();
}
