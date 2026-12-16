use super::driver::{create_kvm_driver, validate_kvm_endpoint_url, KvmConfig};
use super::hid::{normalize_hid_coord, normalize_key_name};
use super::msd::{validate_msd_image_name, validate_msd_image_url};
use super::video::{extract_multipart_boundary, parse_jpeg_dimensions, MultipartMjpegParser};
use super::*;
use crate::computer_use::{ComputerUseManager, COMPUTER_USE_MSG, COMPUTER_USE_RESULT_MSG};
use crate::config::EdgeConfig;
use crate::enrollment::ControlledNodeCredential;
use crate::exec::MachineExecWorker;
use crate::extension::NoopRemoteDesktopBridge;
use crate::file_transfer::FileTransferState;
use crate::port_forward::manager::{ManagerOptions, PortForwardManager};
use crate::upgrade::UpgradeCoordinator;
use crate::ws_client::{
    handle_inbound_text_frame_with_managers_and_kvm, is_privileged_command, SessionAuthState,
};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use serde_json::json;
use std::sync::{Arc, Mutex as StdMutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch, Mutex};
use tokio::time::{timeout, Duration};

fn minimal_jpeg_with_dimensions(width: u16, height: u16) -> Vec<u8> {
    let mut bytes = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x4A, 0x46];
    // SOF0 marker with 8-bit precision, height, width, 3 components
    bytes.extend_from_slice(&[0xFF, 0xC0, 0x00, 0x11, 0x08]);
    bytes.extend_from_slice(&height.to_be_bytes());
    bytes.extend_from_slice(&width.to_be_bytes());
    bytes.extend_from_slice(&[0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
    bytes.extend_from_slice(&[0xFF, 0xD9]);
    bytes
}

#[derive(Default)]
struct MockKvmServerState {
    require_cookie_auth: bool,
    msd_non_otg: bool,
    atx_enabled: bool,
    is_non_kvmd_html: bool,
    print_404: bool,
    requests: Vec<(String, String)>,
    mounted_image: Option<String>,
    mounted_cdrom: bool,
    connected: bool,
    last_headers: Vec<String>,
}

async fn start_mock_kvmd_server(
    state: Arc<StdMutex<MockKvmServerState>>,
    frames: Vec<Vec<u8>>,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let st = Arc::clone(&state);
            let stream_frames = frames.clone();
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut chunk = [0u8; 4096];
                let header_end = loop {
                    let Ok(n) = stream.read(&mut chunk).await else {
                        return;
                    };
                    if n == 0 {
                        break None;
                    }
                    raw.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        break Some(pos);
                    }
                };
                let Some(hend) = header_end else {
                    return;
                };
                let head_str = String::from_utf8_lossy(&raw[..hend]).to_string();
                let mut lines = head_str.lines();
                let req_line = lines.next().unwrap_or("");
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or("GET").to_string();
                let path = parts.next().unwrap_or("/").to_string();

                let mut content_len = 0usize;
                let mut cookie_header = String::new();
                let mut kvmd_user = String::new();
                let mut kvmd_passwd = String::new();
                for line in lines {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            content_len = v.trim().parse::<usize>().unwrap_or(0);
                        } else if k.trim().eq_ignore_ascii_case("cookie") {
                            cookie_header = v.trim().to_string();
                        } else if k.trim().eq_ignore_ascii_case("x-kvmd-user") {
                            kvmd_user = v.trim().to_string();
                        } else if k.trim().eq_ignore_ascii_case("x-kvmd-passwd") {
                            kvmd_passwd = v.trim().to_string();
                        }
                    }
                }
                while raw.len() < hend + 4 + content_len {
                    let Ok(n) = stream.read(&mut chunk).await else {
                        return;
                    };
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&chunk[..n]);
                }
                let body_bytes = &raw[hend + 4..raw.len().min(hend + 4 + content_len)];
                let body_str = String::from_utf8_lossy(body_bytes).to_string();

                let (require_cookie, msd_non_otg, atx_enabled, non_kvmd_html, print_404) = {
                    let mut g = st.lock().unwrap();
                    g.requests.push((method.clone(), path.clone()));
                    if !kvmd_user.is_empty() || !kvmd_passwd.is_empty() {
                        g.last_headers
                            .push(format!("user={kvmd_user},passwd={kvmd_passwd}"));
                    }
                    (
                        g.require_cookie_auth,
                        g.msd_non_otg,
                        g.atx_enabled,
                        g.is_non_kvmd_html,
                        g.print_404,
                    )
                };

                if non_kvmd_html {
                    let resp = "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/html\r\nContent-Length: 19\r\n\r\n<html>hello</html>";
                    let _ = stream.write_all(resp.as_bytes()).await;
                    return;
                }

                if path == "/api/auth/login" && method == "POST" {
                    if body_str.contains("user=admin") && body_str.contains("passwd=secret123") {
                        let json_body = r#"{"ok":true,"result":{}}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nSet-Cookie: auth_token=tok123; Path=/\r\nContent-Length: {}\r\n\r\n{}",
                            json_body.len(),
                            json_body
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    } else {
                        let json_body = r#"{"ok":false,"error":"ForbiddenError"}"#;
                        let resp = format!(
                            "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                            json_body.len(),
                            json_body
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    }
                    return;
                }

                if require_cookie && !cookie_header.contains("auth_token=tok123") {
                    let json_body = r#"{"ok":false,"error":"UnauthorizedError"}"#;
                    let resp = format!(
                        "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                        json_body.len(),
                        json_body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                    return;
                }

                if path.starts_with("/streamer/stream") {
                    let hdr = "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: multipart/x-mixed-replace; boundary=frame\r\nCache-Control: no-store\r\n\r\n";
                    if stream.write_all(hdr.as_bytes()).await.is_err() {
                        return;
                    }
                    for f in &stream_frames {
                        let part_hdr = format!(
                            "--frame\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
                            f.len()
                        );
                        if stream.write_all(part_hdr.as_bytes()).await.is_err() {
                            return;
                        }
                        if stream.write_all(f).await.is_err() {
                            return;
                        }
                        if stream.write_all(b"\r\n").await.is_err() {
                            return;
                        }
                        tokio::time::sleep(Duration::from_millis(55)).await;
                    }
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    return;
                }

                if path.starts_with("/streamer/snapshot") {
                    let frame = stream_frames
                        .first()
                        .cloned()
                        .unwrap_or_else(|| minimal_jpeg_with_dimensions(1280, 720));
                    let resp_hdr = format!(
                        "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
                        frame.len()
                    );
                    let _ = stream.write_all(resp_hdr.as_bytes()).await;
                    let _ = stream.write_all(&frame).await;
                    return;
                }

                if path.starts_with("/api/hid/print") && print_404 {
                    let body = r#"{"ok":false,"error":"NotFound"}"#;
                    let resp = format!(
                        "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                    return;
                }

                let json_body = if path.starts_with("/api/info") {
                    json!({ "ok": true, "result": { "system": { "kvmd": { "version": "3.290-onekvm" } }, "hw": { "platform": "arm" } } })
                } else if path.starts_with("/api/streamer") {
                    json!({ "ok": true, "result": { "enabled": true, "features": { "quality": true } } })
                } else if path.starts_with("/api/hid") {
                    json!({ "ok": true, "result": { "enabled": true, "online": true } })
                } else if path.starts_with("/api/msd/set_params") {
                    let mut g = st.lock().unwrap();
                    if let Some(q) = path.split_once('?').map(|x| x.1) {
                        for kv in q.split('&') {
                            if let Some((k, v)) = kv.split_once('=') {
                                if k == "image" {
                                    g.mounted_image = Some(v.to_string());
                                } else if k == "cdrom" {
                                    g.mounted_cdrom = v == "1";
                                }
                            }
                        }
                    }
                    json!({ "ok": true, "result": { "image": g.mounted_image, "cdrom": g.mounted_cdrom } })
                } else if path.starts_with("/api/msd/set_connected") {
                    let mut g = st.lock().unwrap();
                    g.connected = path.contains("connected=1");
                    json!({ "ok": true, "result": { "connected": g.connected } })
                } else if path.starts_with("/api/msd/write_remote") {
                    json!({ "ok": true, "result": { "written": true } })
                } else if path.starts_with("/api/msd/remove") {
                    json!({ "ok": true, "result": { "removed": true } })
                } else if path.starts_with("/api/msd") {
                    if msd_non_otg {
                        json!({ "ok": true, "result": { "enabled": false, "drive": null } })
                    } else {
                        let g = st.lock().unwrap();
                        json!({ "ok": true, "result": { "enabled": true, "drive": { "connected": g.connected, "cdrom": g.mounted_cdrom, "image": g.mounted_image }, "storage": { "images": { "ubuntu.iso": { "size": 1024 } } } } })
                    }
                } else if path.starts_with("/api/atx/click") {
                    json!({ "ok": true, "result": { "clicked": true } })
                } else if path.starts_with("/api/atx") {
                    json!({ "ok": true, "result": { "enabled": atx_enabled, "leds": { "power": true, "hdd": false } } })
                } else {
                    json!({ "ok": false, "error": "not_found" })
                };

                let text = json_body.to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    text.len(),
                    text
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });
    (base_url, handle)
}

#[test]
fn config_prefers_aikvm_json_falls_back_to_onekvm_and_redacts_secrets() {
    let dir = std::env::temp_dir().join(format!("aikvm-cfg-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();

    // Legacy fallback: onekvm.json
    std::fs::write(
        dir.join("onekvm.json"),
        r#"{"url":"http://127.0.0.1:8080","username":"legacyuser","password":"supersecretpassword"}"#,
    )
    .unwrap();
    let cfg_legacy = KvmConfig::load(Some(&dir));
    assert_eq!(cfg_legacy.explicit_url.as_deref(), Some("http://127.0.0.1:8080"));
    assert_eq!(cfg_legacy.username.as_deref(), Some("legacyuser"));
    assert_eq!(cfg_legacy.password.as_deref(), Some("supersecretpassword"));
    let dbg_legacy = format!("{cfg_legacy:?}");
    assert!(!dbg_legacy.contains("supersecretpassword"));
    assert!(!dbg_legacy.contains("legacyuser"));
    assert!(dbg_legacy.contains("[REDACTED]"));

    // aikvm.json takes precedence over onekvm.json
    std::fs::write(
        dir.join("aikvm.json"),
        r#"{"driver":"pikvm","url":"http://127.0.0.1:9090","username":"admin","password":"aikvm-secret-pw"}"#,
    )
    .unwrap();
    let cfg_aikvm = KvmConfig::load(Some(&dir));
    assert_eq!(cfg_aikvm.driver, "pikvm");
    assert_eq!(cfg_aikvm.explicit_url.as_deref(), Some("http://127.0.0.1:9090"));
    let dbg_aikvm = format!("{cfg_aikvm:?}");
    assert!(!dbg_aikvm.contains("aikvm-secret-pw"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn ssrf_and_driver_registry_enforce_loopback_and_unimplemented_bounds() {
    assert!(validate_kvm_endpoint_url("http://127.0.0.1:8080", false, &[]).is_ok());
    assert!(validate_kvm_endpoint_url("https://localhost:8443", false, &[]).is_ok());
    assert!(validate_kvm_endpoint_url("http://[::1]:8080", false, &[]).is_ok());

    let err_ssrf = validate_kvm_endpoint_url("http://192.168.1.50:8080", false, &[]).unwrap_err();
    assert_eq!(err_ssrf.code, KVM_ERROR_SSRF_BLOCKED);

    assert!(validate_kvm_endpoint_url(
        "http://192.168.1.50:8080",
        false,
        &["192.168.1.50".to_string()],
    )
    .is_ok());

    assert_eq!(
        validate_kvm_endpoint_url("file:///etc/passwd", false, &[])
            .unwrap_err()
            .code,
        KVM_ERROR_INVALID_URL_SCHEME
    );
    assert_eq!(
        validate_kvm_endpoint_url("http://admin:secret@127.0.0.1:8080", false, &[])
            .unwrap_err()
            .code,
        KVM_ERROR_INVALID_URL
    );

    assert_eq!(
        create_kvm_driver(KvmConfig::with_explicit_url("http://127.0.0.1:8080")).driver_id(),
        "kvmd_compat"
    );
    let mut jet_cfg = KvmConfig::with_explicit_url("http://127.0.0.1:8080");
    jet_cfg.driver = KVM_BACKEND_JETKVM.to_string();
    let jet = create_kvm_driver(jet_cfg);
    assert_eq!(jet.driver_id(), "unimplemented");

    let mut nano_cfg = KvmConfig::with_explicit_url("http://127.0.0.1:8080");
    nano_cfg.driver = KVM_BACKEND_NANOKVM.to_string();
    assert_eq!(create_kvm_driver(nano_cfg).driver_id(), "unimplemented");
}

#[test]
fn mjpeg_parser_handles_chunked_boundaries_dimension_parsing_and_oversized_drop() {
    assert_eq!(
        extract_multipart_boundary("multipart/x-mixed-replace; boundary=\"--frame\""),
        Some("frame".to_string())
    );
    let f1 = minimal_jpeg_with_dimensions(1920, 1080);
    let f2 = minimal_jpeg_with_dimensions(1280, 720);
    assert_eq!(parse_jpeg_dimensions(&f1), Some((1920, 1080)));
    assert_eq!(parse_jpeg_dimensions(&f2), Some((1280, 720)));

    let mut stream = Vec::new();
    stream.extend_from_slice(b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ");
    stream.extend_from_slice(f1.len().to_string().as_bytes());
    stream.extend_from_slice(b"\r\n\r\n");
    stream.extend_from_slice(&f1);
    stream.extend_from_slice(b"\r\n--frame\r\nContent-Type: image/jpeg\r\n\r\n");
    stream.extend_from_slice(&f2);
    stream.extend_from_slice(b"\r\n--frame--\r\n");

    let mut parser = MultipartMjpegParser::new("frame");
    let mut parsed = Vec::new();
    for ch in stream.chunks(7) {
        for item in parser.push_bytes(ch) {
            if let Ok(fr) = item {
                parsed.push(fr);
            }
        }
    }
    assert_eq!(parsed.len(), 2);
    assert_eq!(parsed[0].width, Some(1920));
    assert_eq!(parsed[0].height, Some(1080));
    assert_eq!(parsed[1].jpeg_bytes, f2);

    // Oversized Content-Length frame is rejected without breaking subsequent valid frame
    let oversized_len = KVM_LIMIT_MAX_FRAME_BYTES + 128;
    let mut bad_then_good = format!(
        "--frame\r\nContent-Type: image/jpeg\r\nContent-Length: {oversized_len}\r\n\r\n"
    )
    .into_bytes();
    bad_then_good.extend(vec![0xAAu8; 256]);
    bad_then_good.extend_from_slice(b"\r\n--frame\r\nContent-Type: image/jpeg\r\n\r\n");
    bad_then_good.extend_from_slice(&f2);
    bad_then_good.extend_from_slice(b"\r\n--frame\r\n");

    let events = parser.push_bytes(&bad_then_good);
    assert!(events.iter().any(|e| matches!(e, Err(err) if err.code == KVM_ERROR_FRAME_TOO_LARGE)));
    assert!(events.iter().any(|e| matches!(e, Ok(fr) if fr.jpeg_bytes == f2)));
}

#[test]
fn hid_and_msd_validators_cover_coordinate_scaling_keys_and_path_safety() {
    assert_eq!(normalize_hid_coord(0.0), -32768);
    assert_eq!(normalize_hid_coord(1.0), 32767);
    assert_eq!(normalize_hid_coord(0.5), 0);
    assert_eq!(normalize_key_name("return"), "Enter");
    assert_eq!(normalize_key_name("Ctrl"), "ControlLeft");
    assert_eq!(normalize_key_name("a"), "KeyA");
    assert_eq!(normalize_key_name("esc"), "Escape");

    assert!(validate_msd_image_name("debian-12.iso").is_ok());
    assert!(validate_msd_image_name("../passwd").is_err());
    assert!(validate_msd_image_name("sub/dir.iso").is_err());

    assert!(validate_msd_image_url("https://mirror.example.com/os.iso").is_ok());
    assert!(validate_msd_image_url("smb://nas.local/iso/win.iso").is_ok());
    assert!(validate_msd_image_url("file:///etc/shadow").is_err());
    assert!(validate_msd_image_url("http://host/iso\n--bad").is_err());
}

#[tokio::test]
async fn unimplemented_driver_returns_driver_not_implemented_and_no_capabilities() {
    let mut cfg = KvmConfig::with_explicit_url("http://127.0.0.1:8080");
    cfg.driver = KVM_BACKEND_JETKVM.to_string();
    let plugin = KvmPlugin::from_config(cfg);
    let probed = plugin.probe_capabilities().await;
    assert!(!probed.available);
    assert!(plugin.capabilities().is_empty());

    let driver = create_kvm_driver(KvmConfig {
        driver: KVM_BACKEND_NANOKVM.to_string(),
        ..KvmConfig::with_explicit_url("http://127.0.0.1:8080")
    });
    assert_eq!(
        driver.snapshot().await.unwrap_err().code,
        KVM_ERROR_DRIVER_NOT_IMPLEMENTED
    );
}

#[tokio::test]
async fn mock_onekvm_probe_cookie_auth_stream_dedup_hid_release_msd_and_atx() {
    let f1 = minimal_jpeg_with_dimensions(1280, 720);
    let state = Arc::new(StdMutex::new(MockKvmServerState {
        require_cookie_auth: true,
        msd_non_otg: false,
        atx_enabled: true,
        ..Default::default()
    }));
    // Repeat identical frame twice to test fingerprint deduplication, then a changed frame
    let f2 = minimal_jpeg_with_dimensions(800, 600);
    let (base_url, server_handle) =
        start_mock_kvmd_server(Arc::clone(&state), vec![f1.clone(), f1.clone(), f2.clone()]).await;

    let mut cfg = KvmConfig::with_explicit_url(base_url.clone());
    cfg.username = Some("admin".to_string());
    cfg.password = Some("secret123".to_string());

    let plugin = Arc::new(KvmPlugin::from_config(cfg));
    assert_eq!(plugin.driver_id(), "kvmd_compat");
    assert_eq!(plugin.video.dropped_frames_count(), 0);
    let probed = plugin.probe_capabilities().await;
    assert!(probed.available);
    assert_eq!(probed.backend.as_deref(), Some("onekvm"));
    assert!(probed.video_mjpeg);
    assert!(probed.hid);
    assert!(probed.msd);
    assert!(probed.atx);
    assert_eq!(
        plugin.capabilities(),
        vec![
            KVM_CAPABILITY_AIKVM,
            KVM_CAPABILITY_VIDEO_MJPEG,
            KVM_CAPABILITY_HID,
            KVM_CAPABILITY_MSD,
            KVM_CAPABILITY_ATX,
        ]
    );

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let (auth_tx, auth_rx) = watch::channel(true);

    // Start video stream (high fps so all non-duplicate frames emit quickly)
    assert!(plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v1", "requestId": "req-start", "fps": 30 }),
        &out_tx,
        &auth_rx,
    ));

    let mut received_frames = Vec::new();
    let mut got_streaming_state = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline && received_frames.len() < 2 {
        if let Ok(Some(msg)) = timeout(Duration::from_millis(400), out_rx.recv()).await {
            match msg.get("type").and_then(|v| v.as_str()) {
                Some(KVM_MSG_STATE) => {
                    if msg.get("state").and_then(|v| v.as_str()) == Some(KVM_STREAM_STATE_STREAMING)
                    {
                        assert_eq!(msg.get("backend").and_then(|v| v.as_str()), Some("onekvm"));
                        got_streaming_state = true;
                    }
                }
                Some(KVM_MSG_FRAME) => {
                    received_frames.push(msg);
                }
                _ => {}
            }
        }
    }
    assert!(got_streaming_state);
    // f1 (first), duplicate f1 suppressed, f2 emitted
    assert_eq!(received_frames.len(), 2);
    assert_eq!(
        BASE64_STANDARD
            .decode(received_frames[0]["data"].as_str().unwrap())
            .unwrap(),
        f1
    );
    assert_eq!(
        BASE64_STANDARD
            .decode(received_frames[1]["data"].as_str().unwrap())
            .unwrap(),
        f2
    );

    // Press ShiftLeft + left mouse button without releasing, then disconnect -> must release both
    assert!(plugin.dispatch_command(
        KVM_MSG_HID,
        &json!({ "type": KVM_MSG_HID, "requestId": "h1", "event": "key", "key": "Shift", "state": "pressed" }),
        &out_tx,
        &auth_rx,
    ));
    assert!(plugin.dispatch_command(
        KVM_MSG_HID,
        &json!({ "type": KVM_MSG_HID, "requestId": "h2", "event": "mouse_button", "button": "left", "state": "pressed" }),
        &out_tx,
        &auth_rx,
    ));

    let mut hid_acks = 0;
    while hid_acks < 2 {
        let msg = timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        if msg.get("type").and_then(|v| v.as_str()) == Some(KVM_MSG_HID) {
            assert_eq!(msg.get("ok").and_then(|v| v.as_bool()), Some(true));
            hid_acks += 1;
        }
    }
    plugin.on_disconnected().await;
    let (rem_keys, rem_btns) = plugin.hid_controller().pressed_state().await;
    assert!(rem_keys.is_empty());
    assert!(rem_btns.is_empty());
    {
        let g = state.lock().unwrap();
        assert!(g
            .requests
            .iter()
            .any(|(m, p)| m == "POST" && p == "/api/hid/events/send_key?key=ShiftLeft&state=false"));
        assert!(g.requests.iter().any(|(m, p)| {
            m == "POST" && p == "/api/hid/events/send_mouse_button?button=left&state=false"
        }));
        assert!(g
            .requests
            .iter()
            .any(|(m, p)| m == "POST" && p == "/api/auth/login"));
    }

    // MSD: upload_url, mount cdrom, unmount, remove
    assert!(plugin.dispatch_command(
        KVM_MSG_MSD,
        &json!({ "type": KVM_MSG_MSD, "requestId": "m1", "action": "upload_url", "url": "https://mirror.example.com/os.iso", "image": "os.iso" }),
        &out_tx,
        &auth_rx,
    ));
    let m1 = loop {
        let msg = timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        if msg.get("requestId").and_then(|v| v.as_str()) == Some("m1") {
            break msg;
        }
    };
    assert_eq!(m1["ok"], json!(true), "m1 failed: {m1}");

    assert!(plugin.dispatch_command(
        KVM_MSG_MSD,
        &json!({ "type": KVM_MSG_MSD, "requestId": "m2", "action": "mount", "image": "os.iso", "mode": "cdrom" }),
        &out_tx,
        &auth_rx,
    ));
    let m2 = loop {
        let msg = timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        if msg.get("requestId").and_then(|v| v.as_str()) == Some("m2") {
            break msg;
        }
    };
    assert_eq!(m2["ok"], json!(true), "m2 failed: {m2}");
    assert!(state.lock().unwrap().connected);
    assert!(state.lock().unwrap().mounted_cdrom);

    // ATX: reset
    assert!(plugin.dispatch_command(
        KVM_MSG_ATX,
        &json!({ "type": KVM_MSG_ATX, "requestId": "a1", "action": "reset" }),
        &out_tx,
        &auth_rx,
    ));
    let a1 = loop {
        let msg = timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        if msg.get("requestId").and_then(|v| v.as_str()) == Some("a1") {
            break msg;
        }
    };
    assert_eq!(a1["ok"], json!(true), "a1 failed: {a1}");
    assert!(state
        .lock()
        .unwrap()
        .requests
        .iter()
        .any(|(m, p)| m == "POST" && p == "/api/atx/click?button=reset"));

    drop(auth_tx);
    server_handle.abort();
}

#[tokio::test]
async fn non_otg_msd_omits_msd_capability_and_returns_msd_unavailable_non_otg() {
    let state = Arc::new(StdMutex::new(MockKvmServerState {
        msd_non_otg: true,
        atx_enabled: false,
        ..Default::default()
    }));
    let (base_url, server_handle) = start_mock_kvmd_server(Arc::clone(&state), vec![]).await;
    let plugin = Arc::new(KvmPlugin::from_config(KvmConfig::with_explicit_url(base_url)));
    let probed = plugin.probe_capabilities().await;
    assert!(probed.available);
    assert!(!probed.msd);
    assert!(probed.msd_non_otg);
    assert!(!plugin.capabilities().contains(&KVM_CAPABILITY_MSD.to_string()));
    assert!(!plugin.capabilities().contains(&KVM_CAPABILITY_ATX.to_string()));

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let (_auth_tx, auth_rx) = watch::channel(true);
    assert!(plugin.dispatch_command(
        KVM_MSG_MSD,
        &json!({ "type": KVM_MSG_MSD, "requestId": "msd-non-otg", "action": "mount", "image": "boot.iso" }),
        &out_tx,
        &auth_rx,
    ));
    let reply = timeout(Duration::from_secs(2), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply["ok"], json!(false));
    assert_eq!(reply["error"], json!(KVM_ERROR_MSD_UNAVAILABLE_NON_OTG));
    server_handle.abort();
}

#[tokio::test]
async fn non_kvmd_http_server_never_triggers_false_positive_capabilities() {
    let state = Arc::new(StdMutex::new(MockKvmServerState {
        is_non_kvmd_html: true,
        ..Default::default()
    }));
    let (base_url, server_handle) = start_mock_kvmd_server(state, vec![]).await;
    let plugin = KvmPlugin::from_config(KvmConfig::with_explicit_url(base_url));
    let probed = plugin.probe_capabilities().await;
    assert!(!probed.available);
    assert!(plugin.capabilities().is_empty());
    server_handle.abort();
}

#[tokio::test]
async fn computer_use_routes_screenshot_hid_msd_and_atx_to_kvm_when_no_desktop_helper() {
    let snap = minimal_jpeg_with_dimensions(1280, 720);
    let state = Arc::new(StdMutex::new(MockKvmServerState {
        atx_enabled: true,
        print_404: true, // exercises key-by-key print fallback too!
        ..Default::default()
    }));
    let (base_url, server_handle) =
        start_mock_kvmd_server(Arc::clone(&state), vec![snap.clone()]).await;
    let kvm = Arc::new(KvmPlugin::from_config(KvmConfig::with_explicit_url(base_url)));
    assert!(kvm.probe_capabilities().await.available);

    let mut mgr = ComputerUseManager::new().with_kvm_plugin(Arc::clone(&kvm));
    mgr.test_force_missing_desktop_ocu = true;
    let mgr = Arc::new(mgr);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. screenshot
    mgr.dispatch(
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-kvm-shot-1", "tool": "screenshot", "arguments": {} }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let shot_res = timeout(Duration::from_secs(3), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(shot_res["type"], json!(COMPUTER_USE_RESULT_MSG));
    assert_eq!(shot_res["ok"], json!(true));
    assert_eq!(shot_res["content"][0]["type"], json!("image"));
    assert_eq!(shot_res["content"][0]["mimeType"], json!("image/jpeg"));
    assert_eq!(
        BASE64_STANDARD
            .decode(shot_res["content"][0]["data"].as_str().unwrap())
            .unwrap(),
        snap
    );

    // 2. pixel click (640, 360) against 1280x720 -> abs (0, 0) + right click + double_click + drag + scroll + type + key + hold_key
    for (idx, frame) in [
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-kvm-act-1", "tool": "click", "arguments": { "x": 640, "y": 360 } }),
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-kvm-act-2", "tool": "right_click", "arguments": { "x": 0.5, "y": 0.5, "normalized": true } }),
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-kvm-act-3", "tool": "double_click", "arguments": { "x": 320, "y": 180 } }),
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-kvm-act-4", "tool": "triple_click", "arguments": { "x": 320, "y": 180 } }),
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-kvm-act-5", "tool": "middle_click", "arguments": { "x": 320, "y": 180 } }),
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-kvm-act-6", "tool": "move", "arguments": { "x": 1280, "y": 720 } }),
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-kvm-act-7", "tool": "mouse_down", "arguments": { "button": "left" } }),
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-kvm-act-8", "tool": "mouse_up", "arguments": { "button": "left" } }),
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-kvm-act-9", "tool": "drag", "arguments": { "from_x": 0.0, "from_y": 0.0, "to_x": 1.0, "to_y": 1.0, "normalized": true } }),
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-kvm-act-10", "tool": "scroll", "arguments": { "direction": "down", "amount": 5 } }),
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-kvm-act-11", "tool": "type", "arguments": { "text": "ls" } }),
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-kvm-act-12", "tool": "key", "arguments": { "key": "Ctrl+Alt+Delete" } }),
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-kvm-act-13", "tool": "hold_key", "arguments": { "key": "F2", "duration_ms": 15 } }),
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-kvm-msd-1", "tool": "kvm_msd", "arguments": { "action": "mount", "image": "debian.iso", "mode": "cdrom" } }),
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-kvm-atx-1", "tool": "kvm_atx", "arguments": { "action": "power" } }),
    ]
    .into_iter()
    .enumerate()
    {
        mgr.dispatch(frame, out_tx.clone(), auth_rx.clone()).await;
        let res = timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(res["ok"], json!(true), "step {idx} failed: {res}");
    }

    let g = state.lock().unwrap();
    assert!(g
        .requests
        .iter()
        .any(|(_, p)| p == "/api/hid/events/send_mouse_move?to_x=0&to_y=0"));
    assert!(g
        .requests
        .iter()
        .any(|(_, p)| p == "/api/hid/events/send_mouse_move?to_x=32767&to_y=32767"));
    assert!(g
        .requests
        .iter()
        .any(|(_, p)| p == "/api/hid/events/send_mouse_button?button=right&state=true"));
    assert!(g
        .requests
        .iter()
        .any(|(_, p)| p == "/api/hid/events/send_mouse_wheel?delta_x=0&delta_y=-5"));
    assert!(g
        .requests
        .iter()
        .any(|(_, p)| p == "/api/hid/events/send_key?key=KeyL&state=true"));
    assert!(g
        .requests
        .iter()
        .any(|(_, p)| p == "/api/hid/events/send_key?key=F2&state=false"));
    assert!(g
        .requests
        .iter()
        .any(|(_, p)| p == "/api/atx/click?button=power"));
    drop(g);
    server_handle.abort();
}

#[tokio::test]
async fn pre_auth_ws_rejects_kvm_privileged_commands() {
    assert!(is_privileged_command(KVM_MSG_START));
    assert!(is_privileged_command(KVM_MSG_HID));
    assert!(is_privileged_command(KVM_MSG_MSD));
    assert!(is_privileged_command(KVM_MSG_ATX));

    let tmp = std::env::temp_dir().join(format!("aikvm-ws-preauth-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp).unwrap();
    let cfg = EdgeConfig {
        credential_path: tmp.join("credential.json"),
        state_dir: tmp.clone(),
        binary_path: None,
        log_level: "info".to_string(),
        headless: true,
    };
    let cred = Arc::new(Mutex::new(ControlledNodeCredential {
        version: 1,
        server_id: "srv-1".to_string(),
        server_url: "http://127.0.0.1:8787".to_string(),
        token: "tok".to_string(),
        install_id: "inst".to_string(),
        abi_profile: "edge".to_string(),
        node_role: "controlled".to_string(),
        ref_name: None,
        enrolled_at: None,
        bound_user: None,
        claim_state: None,
        node_id: None,
        display_name: None,
    }));
    let bridge: Arc<dyn crate::extension::RemoteDesktopBridge> = Arc::new(NoopRemoteDesktopBridge);
    let exec_worker = MachineExecWorker::new();
    let file_state = Arc::new(FileTransferState::new(
        "srv-1".to_string(),
        "http://127.0.0.1:8787".to_string(),
        cfg.clone(),
    ));
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let pf_manager = Arc::new(
        PortForwardManager::new(
            tmp.clone(),
            out_tx.clone(),
            Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            ManagerOptions::default(),
        )
        .unwrap(),
    );
    let upgrader = UpgradeCoordinator::new(cfg.clone(), Arc::clone(&cred), Arc::clone(&bridge));
    let kvm = Arc::new(KvmPlugin::from_config(KvmConfig::with_explicit_url(
        "http://127.0.0.1:65530",
    )));
    let (_auth_tx, auth_rx) = watch::channel(false);
    let (auth_tx_mut, _auth_rx_dummy) = watch::channel(false);
    let (shutdown_tx, _shutdown_rx) = watch::channel(false);
    let mut session = SessionAuthState::default();

    let start_frame = json!({
        "type": KVM_MSG_START,
        "viewerId": "unauth-viewer",
        "requestId": "preauth-kvm-1"
    })
    .to_string();

    let _ = handle_inbound_text_frame_with_managers_and_kvm(
        &start_frame,
        &mut session,
        &auth_tx_mut,
        &auth_rx,
        &cred,
        &cfg,
        &exec_worker,
        &file_state,
        &pf_manager,
        &upgrader,
        &bridge,
        &out_tx,
        &shutdown_tx,
        false,
        None,
        None,
        None,
        Some(&kvm),
    )
    .await;

    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(out_rx.try_recv().is_err());
    let _ = std::fs::remove_dir_all(&tmp);
}
