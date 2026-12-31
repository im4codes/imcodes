use super::*;

#[test]
fn parses_synthetic_tcp_pcblist_n_with_xso_socket_and_inpcb() {
    let mut buf = Vec::new();
    // Leading xinpgen header (length = 24)
    buf.extend_from_slice(&24u32.to_le_bytes());
    buf.resize(24, 0);

    // Record 1: XSO_SOCKET (length 72, effective pid = 399 at offset +68)
    let mut sock = vec![0u8; 72];
    sock[0..4].copy_from_slice(&72u32.to_le_bytes());
    sock[4..8].copy_from_slice(&XSO_SOCKET.to_le_bytes());
    sock[68..72].copy_from_slice(&399i32.to_le_bytes());
    buf.extend_from_slice(&sock);

    // Record 2: XSO_INPCB (length 68 -> aligned 72, IPv6 fdde:fb14:3183::1 port 60219)
    let mut inp = vec![0u8; 72];
    inp[0..4].copy_from_slice(&68u32.to_le_bytes());
    inp[4..8].copy_from_slice(&XSO_INPCB.to_le_bytes());
    inp[16..18].copy_from_slice(&60219u16.to_be_bytes());
    inp[44] = INP_IPV6;
    let target: Ipv6Addr = "fdde:fb14:3183::1".parse().unwrap();
    inp[48..64].copy_from_slice(&target.octets());
    buf.extend_from_slice(&inp);

    // Trailing xinpgen end marker (length = 24)
    buf.extend_from_slice(&24u32.to_le_bytes());
    buf.resize(buf.len() + 20, 0);

    let parsed = parse_tcp_pcbs(&buf);
    assert_eq!(parsed.len(), 1);
    assert_eq!(parsed[0].pid, 399);
    assert_eq!(parsed[0].version_flag, INP_IPV6);
    assert_eq!(parsed[0].foreign_addr, target.octets());
    assert_eq!(parsed[0].foreign_port, 60219);
}

#[test]
fn parses_nettop_tcp_csv_and_strips_scope_id() {
    let csv = "\
remoted.399,,,
tcp6 fe80::a266:cc8d:3573:cd4a%utun5.1025<->fe80::61f6:7468:8ae7:147f%utun5.1026,utun5,Established,
tcp6 fdde:fb14:3183::2.58123<->fdde:fb14:3183::1%utun8.60219,utun8,Established,
tcp6 fdde:fb14:3183::2.58124<->fdde:fb14:3183::1.60220,utun8,SynSent,
otherproc.123,,,
tcp4 192.168.2.70:5555<->192.168.2.1:443,en0,Established,
";
    let rows = parse_nettop_tcp_csv(csv);
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0].pid, 399);
    assert_eq!(rows[0].foreign_addr, "fe80::61f6:7468:8ae7:147f");
    assert_eq!(rows[0].foreign_port, 1026);
    assert_eq!(rows[1].pid, 399);
    assert_eq!(rows[1].foreign_addr, "fdde:fb14:3183::1");
    assert_eq!(rows[1].foreign_port, 60219);
    assert_eq!(rows[2].pid, 123);
    assert_eq!(rows[2].foreign_addr, "192.168.2.1");
    assert_eq!(rows[2].foreign_port, 443);
}

#[test]
fn parses_remotectl_local_device_uuid_and_devicectl_tunnel_ip() {
    let dump = "\
Local device
\tUUID: F186CBB2-39D0-425A-A0B6-EA72E7CA8294
\tProduct Type: Mac15,9
Remote device
\tUUID: 00000000-0000-0000-0000-000000000000
";
    assert_eq!(
        parse_remotectl_local_uuid(dump),
        Some(Uuid::parse_str("F186CBB2-39D0-425A-A0B6-EA72E7CA8294").unwrap())
    );
    assert_eq!(parse_remotectl_local_uuid("No local device"), None);

    let json = r#"{"result":{"connectionProperties":{"tunnelIPAddress":"fdde:fb14:3183::1"}}}"#;
    assert_eq!(
        parse_devicectl_tunnel_ip(json),
        Some("fdde:fb14:3183::1".parse().unwrap())
    );
    assert_eq!(parse_devicectl_tunnel_ip(r#"{"result":{}}"#), None);
}

#[test]
fn classifies_eperm_as_local_network_permission_required() {
    let err = std::io::Error::from_raw_os_error(1);
    let addr: SocketAddr = "[fdde:fb14:3183::1]:60219".parse().unwrap();
    let msg = classify_native_connect_io_err(&err, addr);
    assert!(msg.starts_with(MACOS_LOCAL_NETWORK_PERMISSION_ERR), "msg={msg}");

    let refused = std::io::Error::new(std::io::ErrorKind::ConnectionRefused, "refused");
    assert!(
        classify_native_connect_io_err(&refused, addr)
            .starts_with("ios_macos_native_connect_failed")
    );
}

#[cfg(target_os = "macos")]
#[test]
fn drain_serial_queue_waits_for_post_signal_cleanup_before_reclaim() {
    macos::verify_drain_serial_queue_waits_for_post_signal();
}
