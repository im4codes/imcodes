use super::*;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use idevice::remote_pairing::compute_auth_tag;
use std::net::{Ipv4Addr, Ipv6Addr};

fn make_endpoint(ip: IpAddr) -> WifiEndpoint {
    WifiEndpoint {
        addr: ip,
        scope_id: None,
    }
}

fn make_meta(last_ip: Option<&str>, last_port: Option<u16>, hostnames: &[&str]) -> PairedIosDeviceMeta {
    PairedIosDeviceMeta {
        udid: "00008140-001148123CC0801C".to_string(),
        device_name: Some("Test iPhone".to_string()),
        model: Some("iPhone17,3".to_string()),
        last_ip: last_ip.map(str::to_string),
        last_port,
        mdns_hostnames: hostnames.iter().map(|s| (*s).to_string()).collect(),
        updated_at_ms: 1_000,
    }
}

#[test]
fn normalizes_ipv4_mapped_ipv6_and_local_hostname_labels() {
    let mapped = IpAddr::V6(Ipv6Addr::new(0, 0, 0, 0, 0, 0xffff, 0xc0a8, 0x0132));
    assert_eq!(
        normalize_ip_addr(mapped),
        IpAddr::V4(Ipv4Addr::new(192, 168, 1, 50))
    );
    let plain_v4 = IpAddr::V4(Ipv4Addr::new(192, 168, 0, 230));
    assert_eq!(normalize_ip_addr(plain_v4), plain_v4);
    let plain_v6 = IpAddr::V6(Ipv6Addr::new(0xfe80, 0, 0, 0, 1, 2, 3, 4));
    assert_eq!(normalize_ip_addr(plain_v6), plain_v6);

    assert_eq!(
        sanitize_local_hostname_label("MY_WIN_PC 01"),
        "my-win-pc-01.local."
    );
    assert_eq!(sanitize_local_hostname_label("!!!"), "imcodes-host.local.");
}

#[test]
fn matches_by_auth_tag_across_dhcp_ip_change_and_non_default_srv_port() {
    let alt_irk = [0x42u8; 16];
    let wrong_irk = [0x99u8; 16];
    let mut rp = RpPairingFile::generate("IM.codes-win");
    rp.alt_irk = Some(alt_irk.to_vec());

    let service_id = "ABCDEF12-3456-7890-ABCD-EF1234567890";
    let auth_tag = B64.encode(compute_auth_tag(&alt_irk, service_id));
    let wrong_tag = B64.encode(compute_auth_tag(&wrong_irk, service_id));

    // Old IP and hostname in metadata no longer match after DHCP lease change.
    let meta = make_meta(Some("192.168.1.10"), Some(49152), &["OldName.local"]);
    let services = vec![
        DiscoveredRemotePairingService {
            instance_name: "OTHER-DEVICE".to_string(),
            hostname: "Other-iPhone.local".to_string(),
            port: 49152,
            endpoints: vec![make_endpoint(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 10)))],
            txt: HashMap::from([
                ("identifier".to_string(), service_id.to_string()),
                ("authTag".to_string(), wrong_tag),
            ]),
        },
        DiscoveredRemotePairingService {
            instance_name: service_id.to_string(),
            hostname: "Renamed-iPhone.local".to_string(),
            port: 51234,
            endpoints: vec![make_endpoint(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 88)))],
            txt: HashMap::from([
                ("identifier".to_string(), service_id.to_string()),
                ("authTag".to_string(), auth_tag.clone()),
            ]),
        },
    ];

    let matched = match_discovered_service_for_pairing(&rp, Some(&meta), &services).unwrap();
    assert_eq!(matched.match_kind, RemotePairingMatchKind::AuthTag);
    assert_eq!(matched.port, 51234);
    assert_eq!(matched.hostname, "Renamed-iPhone.local");
    assert_eq!(
        matched.endpoints,
        vec![make_endpoint(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 88)))]
    );

    // Without metadata, cryptographic authTag match still succeeds.
    let no_meta_match = match_discovered_service_for_pairing(&rp, None, &services).unwrap();
    assert_eq!(no_meta_match.match_kind, RemotePairingMatchKind::AuthTag);
    assert_eq!(no_meta_match.port, 51234);

    // Negative check: mismatched alt_irk must NOT match on authTag.
    let mut wrong_rp = RpPairingFile::generate("IM.codes-other");
    wrong_rp.alt_irk = Some([0x11u8; 16].to_vec());
    assert!(match_discovered_service_for_pairing(&wrong_rp, None, &services).is_none());
}

#[test]
fn matches_by_hostname_then_ip_when_auth_tag_absent() {
    let rp = RpPairingFile::generate("IM.codes-no-irk");
    let meta = make_meta(
        Some("192.168.1.55"),
        Some(49152),
        &["Test-iPhone.local"],
    );
    let services = vec![
        DiscoveredRemotePairingService {
            instance_name: "inst-ip".to_string(),
            hostname: "Different.local".to_string(),
            port: 50001,
            endpoints: vec![make_endpoint(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 55)))],
            txt: HashMap::new(),
        },
        DiscoveredRemotePairingService {
            instance_name: "inst-host".to_string(),
            hostname: "test-iphone.local".to_string(),
            port: 51234,
            endpoints: vec![make_endpoint(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 77)))],
            txt: HashMap::new(),
        },
    ];

    let by_host = match_discovered_service_for_pairing(&rp, Some(&meta), &services).unwrap();
    assert_eq!(by_host.match_kind, RemotePairingMatchKind::Hostname);
    assert_eq!(by_host.port, 51234);

    let by_ip = match_discovered_service_for_pairing(&rp, Some(&meta), &services[..1]).unwrap();
    assert_eq!(by_ip.match_kind, RemotePairingMatchKind::Ip);
    assert_eq!(by_ip.port, 50001);

    assert_eq!(
        resolve_remotepairing_port_for_addr(
            IpAddr::V4(Ipv4Addr::new(192, 168, 1, 55)),
            &services
        ),
        Some(50001)
    );
}

#[tokio::test]
async fn pure_rust_mdns_advertiser_publishes_txt_and_port_and_cleans_up_on_drop() {
    let service_id = format!("imcodes-test-{}", uuid::Uuid::new_v4());
    let alt_irk = [0x24u8; 16];
    let auth_tag = B64.encode(compute_auth_tag(&alt_irk, &service_id));
    let txt = vec![
        ("identifier".to_string(), service_id.clone()),
        ("authTag".to_string(), auth_tag.clone()),
        ("ver".to_string(), "1".to_string()),
        ("minVer".to_string(), "1".to_string()),
    ];

    // Start a dedicated browser first so we can verify both live resolution and Drop goodbye.
    let browser = ServiceDaemon::new().expect("mdns-sd browser daemon should start");
    browser
        .set_service_name_len_max(MDNS_SERVICE_NAME_LEN_MAX)
        .expect("service name len max should apply");
    let browse_rx = browser
        .browse(PAIRABLE_HOST_SERVICE_TYPE)
        .expect("mdns-sd browse should start");

    let adv = MdnsPairableHostAdvertiser::start_pure_rust(&service_id, 51234, &txt)
        .expect("pure-Rust mdns-sd advertiser should start");

    let sid = service_id.clone();
    let rx_resolve = browse_rx.clone();
    let (resolved_fullname, svc) = tokio::task::spawn_blocking(move || {
        let deadline = Instant::now() + Duration::from_millis(4000);
        while Instant::now() < deadline {
            match rx_resolve.recv_deadline(deadline) {
                Ok(ServiceEvent::ServiceResolved(info)) => {
                    if let Some(svc) = resolved_service_to_discovered(&info) {
                        if svc.instance_name == sid {
                            return Some((info.get_fullname().to_string(), svc));
                        }
                    }
                }
                Ok(_) => continue,
                Err(_) => break,
            }
        }
        None
    })
    .await
    .unwrap()
    .expect("pure-Rust mDNS loopback must discover the live _remotepairing-pairable-host._tcp.local. advertisement");

    assert_eq!(svc.port, 51234);
    assert_eq!(
        svc.txt.get("identifier").map(String::as_str),
        Some(service_id.as_str())
    );
    assert_eq!(
        svc.txt.get("authTag").map(String::as_str),
        Some(auth_tag.as_str())
    );
    assert_eq!(svc.txt.get("ver").map(String::as_str), Some("1"));
    assert_eq!(svc.txt.get("minVer").map(String::as_str), Some("1"));

    // Drop WITHOUT calling stop() first to exercise the real RAII Drop cleanup path.
    drop(adv);

    let removed = tokio::task::spawn_blocking(move || {
        let deadline = Instant::now() + Duration::from_millis(3000);
        while Instant::now() < deadline {
            match browse_rx.recv_deadline(deadline) {
                Ok(ServiceEvent::ServiceRemoved(_, fullname)) if fullname == resolved_fullname => {
                    return true;
                }
                Ok(_) => continue,
                Err(_) => break,
            }
        }
        false
    })
    .await
    .unwrap();

    let _ = browser.stop_browse(PAIRABLE_HOST_SERVICE_TYPE);
    shutdown_daemon_bounded(&browser);

    assert!(
        removed,
        "dropping an active MdnsPairableHostAdvertiser must unregister and emit ServiceRemoved"
    );
}
