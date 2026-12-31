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
