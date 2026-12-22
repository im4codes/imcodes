use super::driver::{
    create_kvm_driver, validate_kvm_endpoint_url, KvmConfig, KvmHidCommand, KvmInputAction,
};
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
    assert_eq!(jet.driver_id(), KVM_BACKEND_JETKVM);

    let mut nano_cfg = KvmConfig::with_explicit_url("http://127.0.0.1:8080");
    nano_cfg.driver = KVM_BACKEND_NANOKVM.to_string();
    assert_eq!(create_kvm_driver(nano_cfg).driver_id(), KVM_BACKEND_NANOKVM);

    let mut custom_cfg = KvmConfig::with_explicit_url("http://127.0.0.1:8080");
    custom_cfg.driver = KVM_BACKEND_CUSTOM.to_string();
    assert_eq!(create_kvm_driver(custom_cfg).driver_id(), "unimplemented");

    let mut unknown_cfg = KvmConfig::with_explicit_url("http://127.0.0.1:8080");
    unknown_cfg.driver = "unknown_vendor".to_string();
    assert_eq!(create_kvm_driver(unknown_cfg).driver_id(), "unimplemented");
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
    cfg.driver = KVM_BACKEND_CUSTOM.to_string();
    let plugin = KvmPlugin::from_config(cfg);
    let probed = plugin.probe_capabilities().await;
    assert!(!probed.available);
    assert!(plugin.capabilities().is_empty());

    let driver = create_kvm_driver(KvmConfig {
        driver: KVM_BACKEND_CUSTOM.to_string(),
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
    let mut expected_caps = vec![KVM_CAPABILITY_AIKVM, KVM_CAPABILITY_VIDEO_MJPEG];
    if probed.video_h264 {
        expected_caps.push(KVM_CAPABILITY_VIDEO_H264);
    }
    expected_caps.extend([
        KVM_CAPABILITY_HID,
        KVM_CAPABILITY_MSD,
        KVM_CAPABILITY_ATX,
    ]);
    assert_eq!(plugin.capabilities(), expected_caps);

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let (auth_tx, auth_rx) = watch::channel(true);

    // Start video stream (high fps so all non-duplicate frames emit quickly)
    let frame_queue = plugin.frame_queue();
    assert!(plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v1", "requestId": "req-start", "fps": 30 }),
        &out_tx,
        &auth_rx,
    ));

    let mut received_frames = Vec::new();
    let mut got_streaming_state = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline && (!got_streaming_state || received_frames.len() < 2) {
        tokio::select! {
            msg_opt = async {
                if !got_streaming_state {
                    timeout(Duration::from_millis(400), out_rx.recv()).await.ok().flatten()
                } else {
                    std::future::pending().await
                }
            } => {
                if let Some(msg) = msg_opt {
                    if msg.get("type").and_then(|v| v.as_str()) == Some(KVM_MSG_STATE)
                        && msg.get("state").and_then(|v| v.as_str()) == Some(KVM_STREAM_STATE_STREAMING)
                    {
                        assert_eq!(msg.get("backend").and_then(|v| v.as_str()), Some("onekvm"));
                        got_streaming_state = true;
                    }
                }
            }
            frame_opt = frame_queue.pop() => {
                if let Some(frame) = frame_opt {
                    received_frames.push(frame.into_ws_value());
                }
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

#[tokio::test]
async fn outbound_acks_omit_null_request_id_and_invalid_stop_preserves_other_viewers() {
    let snap = minimal_jpeg_with_dimensions(1280, 720);
    let state = Arc::new(StdMutex::new(MockKvmServerState {
        atx_enabled: true,
        ..Default::default()
    }));
    let (base_url, server_handle) = start_mock_kvmd_server(state, vec![snap]).await;
    let plugin = Arc::new(KvmPlugin::from_config(KvmConfig::with_explicit_url(base_url)));
    assert!(plugin.probe_capabilities().await.available);

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. Commands WITHOUT requestId must omit requestId completely (never requestId: null)
    //    and HID/MSD acks must not echo url/text.
    plugin.dispatch_command(
        KVM_MSG_HID,
        &json!({ "type": KVM_MSG_HID, "event": KVM_HID_EVENT_TYPE_TEXT, "text": "secret-password" }),
        &out_tx,
        &auth_rx,
    );
    let hid_ack = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(hid_ack["type"], json!(KVM_MSG_HID));
    assert_eq!(hid_ack["ok"], json!(true));
    assert!(hid_ack.get("requestId").is_none(), "unexpected null requestId: {hid_ack}");
    assert!(hid_ack.get("text").is_none(), "HID ack echoed secret text: {hid_ack}");

    plugin.dispatch_command(
        KVM_MSG_MSD,
        &json!({ "type": KVM_MSG_MSD, "action": KVM_MSD_ACTION_BIND, "url": "https://mirror.example.com/os.iso" }),
        &out_tx,
        &auth_rx,
    );
    let msd_ack = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(msd_ack["type"], json!(KVM_MSG_MSD));
    assert_eq!(msd_ack["action"], json!(KVM_MSD_ACTION_BIND));
    assert_eq!(msd_ack["ok"], json!(true));
    assert!(msd_ack.get("requestId").is_none());
    assert!(msd_ack.get("url").is_none());

    plugin.dispatch_command(
        KVM_MSG_ATX,
        &json!({ "type": KVM_MSG_ATX, "action": KVM_ATX_ACTION_POWER }),
        &out_tx,
        &auth_rx,
    );
    let atx_ack = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(atx_ack["type"], json!(KVM_MSG_ATX));
    assert_eq!(atx_ack["ok"], json!(true));
    assert!(atx_ack.get("requestId").is_none());

    // 2. Two viewers active; invalid kvm.stop (empty/missing viewerId) rejects without dropping viewers.
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v1" }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v2" }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(plugin.video.viewer_count().await, 2);

    plugin.dispatch_command(
        KVM_MSG_STOP,
        &json!({ "type": KVM_MSG_STOP, "viewerId": "   " }),
        &out_tx,
        &auth_rx,
    );
    let stop_err = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(stop_err["type"], json!(KVM_MSG_STATE));
    assert_eq!(stop_err["state"], json!(KVM_STREAM_STATE_ERROR));
    assert_eq!(stop_err["error"], json!(KVM_ERROR_INVALID_REQUEST));
    assert!(stop_err.get("requestId").is_none());
    assert_eq!(plugin.video.viewer_count().await, 2);

    plugin.on_disconnected().await;
    server_handle.abort();
}

#[tokio::test]
async fn dynamic_reprobe_updates_msd_on_same_connection_and_unimplemented_surfaces_diagnostics() {
    // 1. Empty MSD result must NOT report MSD as available
    assert_eq!(
        super::kvmd_driver::classify_msd_probe_response(&json!({ "ok": true, "result": {} })),
        (false, false)
    );

    // 2. Dynamic MSD hardware toggle on same authenticated connection
    let state = Arc::new(StdMutex::new(MockKvmServerState {
        msd_non_otg: true,
        ..Default::default()
    }));
    let (base_url, server_handle) = start_mock_kvmd_server(Arc::clone(&state), vec![]).await;
    let plugin = Arc::new(KvmPlugin::from_config(KvmConfig::with_explicit_url(base_url)));
    plugin.set_probe_interval_for_test(Duration::from_millis(40));

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let (_auth_tx, auth_rx) = watch::channel(true);
    let mut cap_rx = plugin.capability_watch();
    plugin.on_authenticated(out_tx.clone(), auth_rx.clone());

    let init_state = timeout(Duration::from_secs(10), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(init_state["state"], json!(KVM_STREAM_STATE_IDLE));
    assert!(!plugin.capabilities().contains(&KVM_CAPABILITY_MSD.to_string()));

    // Toggle mock device from non-OTG to OTG MSD on the same connection
    state.lock().unwrap().msd_non_otg = false;
    timeout(Duration::from_secs(2), async {
        loop {
            cap_rx.changed().await.unwrap();
            if plugin.capabilities().contains(&KVM_CAPABILITY_MSD.to_string()) {
                break;
            }
        }
    })
    .await
    .expect("dynamic reprobe should advertise kvm.msd.v1 without reconnect");

    plugin.dispatch_command(
        KVM_MSG_MSD,
        &json!({ "type": KVM_MSG_MSD, "requestId": "msd-dyn-1", "action": KVM_MSD_ACTION_MOUNT, "image": "ubuntu.iso", "mode": KVM_MSD_MODE_CDROM }),
        &out_tx,
        &auth_rx,
    );
    let mount_reply = timeout(Duration::from_secs(2), async {
        loop {
            let msg = out_rx.recv().await.unwrap();
            if msg.get("requestId") == Some(&json!("msd-dyn-1")) {
                break msg;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(mount_reply["ok"], json!(true), "mount failed: {mount_reply}");
    plugin.on_disconnected().await;
    server_handle.abort();

    // 3. Unimplemented driver diagnostics propagate through ALL plugin WS + OCU entrypoints
    let mut jet_cfg = KvmConfig::with_explicit_url("http://127.0.0.1:8080");
    jet_cfg.driver = KVM_BACKEND_CUSTOM.to_string();
    let jet_plugin = Arc::new(KvmPlugin::from_config(jet_cfg));

    let (jtx, mut jrx) = mpsc::unbounded_channel::<Value>();
    let (_jauth_tx, jauth_rx) = watch::channel(true);
    for (msg_type, payload) in [
        (KVM_MSG_START, json!({ "type": KVM_MSG_START, "viewerId": "v1" })),
        (KVM_MSG_HID, json!({ "type": KVM_MSG_HID, "event": KVM_HID_EVENT_KEY, "key": "Enter", "state": "click" })),
        (KVM_MSG_MSD, json!({ "type": KVM_MSG_MSD, "action": KVM_MSD_ACTION_STATUS })),
        (KVM_MSG_ATX, json!({ "type": KVM_MSG_ATX, "action": KVM_ATX_ACTION_STATUS })),
    ] {
        jet_plugin.dispatch_command(msg_type, &payload, &jtx, &jauth_rx);
        let reply = timeout(Duration::from_secs(2), jrx.recv()).await.unwrap().unwrap();
        assert_eq!(reply["error"], json!(KVM_ERROR_DRIVER_NOT_IMPLEMENTED), "{msg_type}: {reply}");
    }

    let mut mgr = ComputerUseManager::new().with_kvm_plugin(Arc::clone(&jet_plugin));
    mgr.test_force_missing_desktop_ocu = true;
    let mgr = Arc::new(mgr);
    assert!(jet_plugin.probe_capabilities().await.diagnostic_error.is_some());
    for (idx, tool) in [
        KVM_OCU_TOOL_SCREENSHOT,
        "click",
        KVM_OCU_TOOL_KVM_MSD,
        KVM_OCU_TOOL_KVM_ATX,
    ]
    .into_iter()
    .enumerate()
    {
        mgr.dispatch(
            json!({ "type": COMPUTER_USE_MSG, "correlationId": format!("jet-ocu-{idx}"), "tool": tool, "arguments": {} }),
            jtx.clone(),
            jauth_rx.clone(),
        )
        .await;
        let res = timeout(Duration::from_secs(2), jrx.recv()).await.unwrap().unwrap();
        assert_eq!(res["ok"], json!(false));
        assert!(
            res["error"].as_str().unwrap_or("").contains(KVM_ERROR_DRIVER_NOT_IMPLEMENTED),
            "{tool}: {res}"
        );
    }
}

#[tokio::test]
async fn snapshot_fallback_first_frame_timeout_eof_recovery_and_slow_queue_bounds() {
    use super::driver::{KvmCapturedFrame, KvmDriver, KvmHidCommand, KvmMsdRequest, KvmProbeResult};
    use futures_util::future::BoxFuture;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    struct SyntheticVideoDriver {
        stream_mode: Arc<StdMutex<&'static str>>,
        snap_ok: Arc<AtomicBool>,
        snap_calls: Arc<AtomicUsize>,
        frames: Vec<Vec<u8>>,
    }

    impl KvmDriver for SyntheticVideoDriver {
        fn driver_id(&self) -> &'static str { "synthetic" }
        fn backend_id(&self) -> String { "kvmd".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            Box::pin(async {
                KvmProbeResult {
                    available: true,
                    backend: Some("kvmd".to_string()),
                    video_mjpeg: true,
                    hid: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            let ok = self.snap_ok.load(Ordering::Acquire);
            let calls = self.snap_calls.fetch_add(1, Ordering::AcqRel);
            let f = self.frames[calls % self.frames.len()].clone();
            Box::pin(async move {
                if !ok {
                    return Err(KvmError::new(KVM_ERROR_STREAMER_UNAVAILABLE, "snap down"));
                }
                Ok(KvmCapturedFrame { jpeg_bytes: f, width: Some(640), height: Some(480) })
            })
        }
        fn start_stream(
            &self,
            frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            mut stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            let mode = *self.stream_mode.lock().unwrap();
            let frames = self.frames.clone();
            Box::pin(async move {
                match mode {
                    "404" => Err(KvmError::new(KVM_ERROR_STREAMER_UNAVAILABLE, "stream 404")),
                    "hang" => {
                        let _ = stop_rx.changed().await;
                        Ok(())
                    }
                    "eof" => Ok(()),
                    _ => {
                        for f in frames {
                            if *stop_rx.borrow() {
                                break;
                            }
                            let _ = frame_tx.send(Ok(KvmCapturedFrame {
                                jpeg_bytes: f,
                                width: Some(640),
                                height: Some(480),
                            })).await;
                            tokio::time::sleep(Duration::from_millis(36)).await;
                        }
                        Ok(())
                    }
                }
            })
        }
        fn send_hid(&self, _cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    let frames: Vec<Vec<u8>> = (1..=16u16)
        .map(|i| minimal_jpeg_with_dimensions(640 + i, 480))
        .collect();
    let stream_mode = Arc::new(StdMutex::new("404"));
    let snap_ok = Arc::new(AtomicBool::new(true));
    let snap_calls = Arc::new(AtomicUsize::new(0));
    let drv = Arc::new(SyntheticVideoDriver {
        stream_mode: Arc::clone(&stream_mode),
        snap_ok: Arc::clone(&snap_ok),
        snap_calls: Arc::clone(&snap_calls),
        frames,
    });
    let plugin = Arc::new(KvmPlugin::from_driver(drv));
    plugin.video.set_stream_timings_for_test(
        Duration::from_millis(60),
        Duration::from_millis(120),
        Duration::from_millis(240),
    );
    assert!(plugin.probe_capabilities().await.available);

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. Stream 404 -> falls back to snapshot and delivers frames
    let q = plugin.frame_queue();
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-snap", "fps": 30 }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    let snap_frame = timeout(Duration::from_secs(2), q.pop()).await.unwrap().unwrap();
    assert_eq!(snap_frame.seq, 1);

    // Stop and verify ZERO extra snapshots occur after stop
    plugin.dispatch_command(
        KVM_MSG_STOP,
        &json!({ "type": KVM_MSG_STOP, "viewerId": "v-snap" }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    let calls_at_stop = snap_calls.load(Ordering::Acquire);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(snap_calls.load(Ordering::Acquire), calls_at_stop);
    assert_eq!(q.len(), 0);

    // 2. Stream hangs before first frame -> first_frame_timeout cancels and falls back to snapshot
    *stream_mode.lock().unwrap() = "hang";
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-hang", "fps": 30 }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    let hang_fallback_frame = timeout(Duration::from_secs(2), q.pop()).await.unwrap().unwrap();
    assert!(hang_fallback_frame.seq >= 2);
    plugin.stop_viewer_for_test_or_all().await;

    // 3. Burst under paused/slow consumer: queue stays bounded at 2, drops oldest, seq jumps on resume!
    *stream_mode.lock().unwrap() = "burst";
    snap_ok.store(false, Ordering::Release);
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-burst", "fps": 30 }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    timeout(Duration::from_secs(2), async {
        while plugin.video.dropped_frames_count() == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("burst frames should overflow 2-frame queue");
    assert!(q.len() <= KVM_LIMIT_MAX_STREAM_QUEUE_FRAMES);
    assert!(plugin.video.dropped_frames_count() > 0);
    let first_popped = timeout(Duration::from_secs(1), q.pop()).await.unwrap().unwrap();
    let second_popped = timeout(Duration::from_secs(1), q.pop()).await.unwrap().unwrap();
    assert!(second_popped.seq > first_popped.seq);
    // Stop cleanly, drain prior stream error events, and confirm EOF stream can be restarted cleanly
    plugin.video.stop_all().await;
    while out_rx.try_recv().is_ok() {}
    *stream_mode.lock().unwrap() = "eof";
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-eof", "requestId": "req-eof-1", "fps": 30 }),
        &out_tx,
        &auth_rx,
    );
    let eof_state = loop {
        let msg = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
        if msg.get("requestId").and_then(|v| v.as_str()) == Some("req-eof-1") {
            break msg;
        }
    };
    assert_eq!(eof_state["state"], json!(KVM_STREAM_STATE_STREAMING));
    plugin.video.stop_all().await;
}

impl KvmPlugin {
    async fn stop_viewer_for_test_or_all(&self) {
        self.video.stop_all().await;
    }
}

#[tokio::test]
async fn hid_ordering_release_retry_404_print_and_ocu_hold_key_timeout_cleanup() {
    use super::driver::{KvmCapturedFrame, KvmDriver, KvmHidCommand, KvmInputAction, KvmMsdRequest, KvmProbeResult};
    use futures_util::future::BoxFuture;
    use std::collections::HashSet;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    struct HidSafetyDriver {
        held_keys: Arc<StdMutex<HashSet<String>>>,
        held_buttons: Arc<StdMutex<HashSet<String>>>,
        events: Arc<StdMutex<Vec<String>>>,
        delay_next_press_ms: Arc<StdMutex<u64>>,
        fail_releases_remaining: Arc<AtomicUsize>,
        print_404: Arc<AtomicBool>,
    }

    impl KvmDriver for HidSafetyDriver {
        fn driver_id(&self) -> &'static str { "hid_safety" }
        fn backend_id(&self) -> String { "kvmd".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            Box::pin(async {
                KvmProbeResult {
                    available: true,
                    backend: Some("kvmd".to_string()),
                    hid: true,
                    video_mjpeg: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            let f = minimal_jpeg_with_dimensions(1280, 720);
            Box::pin(async move { Ok(KvmCapturedFrame { jpeg_bytes: f, width: Some(1280), height: Some(720) }) })
        }
        fn start_stream(
            &self,
            _frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            mut stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async move {
                let _ = stop_rx.changed().await;
                Ok(())
            })
        }
        fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            let held_keys = Arc::clone(&self.held_keys);
            let held_buttons = Arc::clone(&self.held_buttons);
            let events = Arc::clone(&self.events);
            let delay = match &cmd {
                KvmHidCommand::Key { action: KvmInputAction::Pressed, .. } => {
                    let mut d = self.delay_next_press_ms.lock().unwrap();
                    let val = *d;
                    *d = 0;
                    val
                }
                _ => 0,
            };
            let fail_rel = Arc::clone(&self.fail_releases_remaining);
            let p404 = self.print_404.load(Ordering::Acquire);
            Box::pin(async move {
                if delay > 0 {
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                }
                match cmd {
                    KvmHidCommand::Key { key, action } => {
                        if action == KvmInputAction::Released {
                            let rem = fail_rel.load(Ordering::Acquire);
                            if rem > 0 {
                                fail_rel.store(rem - 1, Ordering::Release);
                                return Err(KvmError::new(KVM_ERROR_HTTP_ERROR, "transient release err"));
                            }
                            held_keys.lock().unwrap().remove(&key);
                            events.lock().unwrap().push(format!("key_up:{key}"));
                        } else if action == KvmInputAction::Pressed {
                            held_keys.lock().unwrap().insert(key.clone());
                            events.lock().unwrap().push(format!("key_down:{key}"));
                        }
                    }
                    KvmHidCommand::MouseButton { button, action } => {
                        if action == KvmInputAction::Released {
                            let rem = fail_rel.load(Ordering::Acquire);
                            if rem > 0 {
                                fail_rel.store(rem - 1, Ordering::Release);
                                return Err(KvmError::new(KVM_ERROR_HTTP_ERROR, "transient btn release err"));
                            }
                            held_buttons.lock().unwrap().remove(&button);
                            events.lock().unwrap().push(format!("btn_up:{button}"));
                        } else if action == KvmInputAction::Pressed {
                            held_buttons.lock().unwrap().insert(button.clone());
                            events.lock().unwrap().push(format!("btn_down:{button}"));
                        }
                    }
                    KvmHidCommand::TypeText { .. } if p404 => {
                        return Err(KvmError::new(
                            KVM_ERROR_HTTP_ERROR,
                            super::kvmd_driver::KVM_HID_PRINT_UNSUPPORTED,
                        ));
                    }
                    _ => {}
                }
                Ok(())
            })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    let held_keys = Arc::new(StdMutex::new(HashSet::new()));
    let held_buttons = Arc::new(StdMutex::new(HashSet::new()));
    let events = Arc::new(StdMutex::new(Vec::new()));
    let delay_next_press_ms = Arc::new(StdMutex::new(60));
    let fail_releases_remaining = Arc::new(AtomicUsize::new(0));
    let print_404 = Arc::new(AtomicBool::new(true));

    let drv = Arc::new(HidSafetyDriver {
        held_keys: Arc::clone(&held_keys),
        held_buttons: Arc::clone(&held_buttons),
        events: Arc::clone(&events),
        delay_next_press_ms: Arc::clone(&delay_next_press_ms),
        fail_releases_remaining: Arc::clone(&fail_releases_remaining),
        print_404: Arc::clone(&print_404),
    });
    let plugin = Arc::new(KvmPlugin::from_driver(drv));
    assert!(plugin.probe_capabilities().await.available);

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. Delayed press + immediate release MUST stay strictly ordered
    plugin.dispatch_command(
        KVM_MSG_HID,
        &json!({ "type": KVM_MSG_HID, "requestId": "ord-1", "event": "key", "key": "ShiftLeft", "state": "pressed" }),
        &out_tx,
        &auth_rx,
    );
    plugin.dispatch_command(
        KVM_MSG_HID,
        &json!({ "type": KVM_MSG_HID, "requestId": "ord-2", "event": "key", "key": "ShiftLeft", "state": "released" }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(
        *events.lock().unwrap(),
        vec!["key_down:ShiftLeft".to_string(), "key_up:ShiftLeft".to_string()]
    );
    assert!(held_keys.lock().unwrap().is_empty());

    // 2. First release fails cleanly (>3 attempts) -> ledger retains key, then release_all clears it!
    fail_releases_remaining.store(4, Ordering::Release);
    plugin
        .hid_controller()
        .send_key("ControlLeft", KvmInputAction::Pressed)
        .await
        .unwrap();
    let rel_err = plugin
        .hid_controller()
        .send_key("ControlLeft", KvmInputAction::Released)
        .await;
    assert!(rel_err.is_err());
    let (rem_keys, _) = plugin.hid_controller().pressed_state().await;
    assert_eq!(rem_keys, vec!["ControlLeft".to_string()]);
    plugin.hid_controller().release_all().await.unwrap();
    assert!(held_keys.lock().unwrap().is_empty());

    // 3. 404 print fallback with uppercase 'A' tracks ShiftLeft through ledger & releases it
    plugin
        .hid_controller()
        .handle_message(&json!({ "event": KVM_HID_EVENT_TYPE_TEXT, "text": "A" }))
        .await
        .unwrap();
    assert!(held_keys.lock().unwrap().is_empty());

    // 4. OCU hold_key aborted by ComputerUseManager timeout -> cleanup releases F2!
    let mut mgr = ComputerUseManager::new().with_kvm_plugin(Arc::clone(&plugin));
    mgr.test_force_missing_desktop_ocu = true;
    let mgr = Arc::new(mgr);
    mgr.dispatch(
        json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "cu-hold-timeout-1",
            "tool": "hold_key",
            "arguments": { "key": "F2", "duration_ms": 5000 },
            "timeoutMs": 1000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res = timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res["ok"], json!(false));
    assert_eq!(res["timedOut"], json!(true));
    assert!(held_keys.lock().unwrap().is_empty(), "held_keys leaked after timeout: {:?}", *held_keys.lock().unwrap());
    assert!(plugin.hid_controller().pressed_state().await.0.is_empty());
}

#[tokio::test]
async fn pikvm_write_remote_ndjson_progress_error_idle_timeout_and_premature_eof() {
    #[derive(Clone, Copy)]
    enum Mode {
        MultiLineSlowProgress,
        TrailingError,
        TruncatedEof,
        StallTimeout,
    }

    async fn spawn_write_remote_server(mode: Mode) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = stream.read(&mut buf).await else { return; };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req.lines().next().unwrap_or("").split_whitespace().nth(1).unwrap_or("/");
                    if path.starts_with("/api/msd/write_remote") {
                        let hdr = "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/x-ndjson\r\n\r\n";
                        let _ = stream.write_all(hdr.as_bytes()).await;
                        match mode {
                            Mode::MultiLineSlowProgress => {
                                for chunk in [
                                    &b"{\"ok\":true,\"result\":{\"size\":300,\"written\":1"[..],
                                    &b"00,\"completed\":false}}\n"[..],
                                    &b"{\"ok\":true,\"result\":{\"size\":300,\"written\":200,\"completed\":false}}\n"[..],
                                    &b"{\"ok\":true,\"result\":{\"size\":300,\"written\":300,\"completed\":true}}\n"[..],
                                ] {
                                    let _ = stream.write_all(chunk).await;
                                    let _ = stream.flush().await;
                                    tokio::time::sleep(Duration::from_millis(60)).await;
                                }
                            }
                            Mode::TrailingError => {
                                let _ = stream.write_all(b"{\"ok\":true,\"result\":{\"written\":50,\"size\":100,\"completed\":false}}\n").await;
                                let _ = stream.write_all(b"{\"ok\":false,\"result\":{\"error\":\"NoSpace\",\"error_msg\":\"disk full\"}}\n").await;
                            }
                            Mode::TruncatedEof => {
                                let _ = stream.write_all(b"{\"ok\":true,\"result\":{\"written\":50,\"size\":100,\"completed\":false}}\n").await;
                            }
                            Mode::StallTimeout => {
                                let _ = stream.write_all(b"{\"ok\":true,\"result\":{\"written\":50,\"size\":100,\"completed\":false}}\n").await;
                                tokio::time::sleep(Duration::from_millis(400)).await;
                            }
                        }
                        return;
                    }
                    let body = json!({ "ok": true, "result": { "enabled": true, "drive": { "connected": false }, "storage": { "images": {} } } }).to_string();
                    let resp = format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}", body.len(), body);
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });
        (format!("http://{addr}"), handle)
    }

    // 1. Multi-line NDJSON progress exceeding per-chunk idle timeout in total duration -> succeeds!
    let (u1, h1) = spawn_write_remote_server(Mode::MultiLineSlowProgress).await;
    let drv1 = super::kvmd_driver::KvmdCompatDriver::new(KvmConfig::with_explicit_url(u1))
        .with_write_remote_timeouts(Duration::from_millis(120), Duration::from_secs(5));
    let ok_res = drv1
        .msd(super::driver::KvmMsdRequest {
            action: KVM_MSD_ACTION_UPLOAD_URL.to_string(),
            image: Some("big.iso".to_string()),
            url: Some("https://mirror.example.com/big.iso".to_string()),
            mode: None,
        })
        .await
        .unwrap();
    assert_eq!(ok_res["completed"], json!(true));
    assert_eq!(ok_res["written"], json!(300));
    h1.abort();

    // 2. Trailing error record
    let (u2, h2) = spawn_write_remote_server(Mode::TrailingError).await;
    let drv2 = super::kvmd_driver::KvmdCompatDriver::new(KvmConfig::with_explicit_url(u2))
        .with_write_remote_timeouts(Duration::from_millis(200), Duration::from_secs(5));
    let err2 = drv2
        .msd(super::driver::KvmMsdRequest {
            action: KVM_MSD_ACTION_BIND.to_string(),
            image: None,
            url: Some("https://mirror.example.com/big.iso".to_string()),
            mode: None,
        })
        .await
        .unwrap_err();
    assert!(err2.message.contains("disk full"));
    h2.abort();

    // 3. Premature EOF (incomplete progress at stream end)
    let (u3, h3) = spawn_write_remote_server(Mode::TruncatedEof).await;
    let drv3 = super::kvmd_driver::KvmdCompatDriver::new(KvmConfig::with_explicit_url(u3))
        .with_write_remote_timeouts(Duration::from_millis(200), Duration::from_secs(5));
    assert!(drv3
        .msd(super::driver::KvmMsdRequest {
            action: KVM_MSD_ACTION_UPLOAD_URL.to_string(),
            image: None,
            url: Some("https://mirror.example.com/big.iso".to_string()),
            mode: None,
        })
        .await
        .is_err());
    h3.abort();

    // 4. Silent stall triggers idle timeout
    let (u4, h4) = spawn_write_remote_server(Mode::StallTimeout).await;
    let drv4 = super::kvmd_driver::KvmdCompatDriver::new(KvmConfig::with_explicit_url(u4))
        .with_write_remote_timeouts(Duration::from_millis(90), Duration::from_secs(5));
    let err4 = drv4
        .msd(super::driver::KvmMsdRequest {
            action: KVM_MSD_ACTION_UPLOAD_URL.to_string(),
            image: None,
            url: Some("https://mirror.example.com/big.iso".to_string()),
            mode: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err4.code, KVM_ERROR_TIMEOUT);
    h4.abort();
}

#[tokio::test]
async fn ocu_enforces_1_5_mib_screenshot_limit_and_action_image_truncation() {
    use super::driver::{KvmCapturedFrame, KvmDriver, KvmHidCommand, KvmMsdRequest, KvmProbeResult};
    use futures_util::future::BoxFuture;

    struct BigSnapDriver {
        bytes: Arc<StdMutex<Vec<u8>>>,
    }

    impl KvmDriver for BigSnapDriver {
        fn driver_id(&self) -> &'static str { "big_snap" }
        fn backend_id(&self) -> String { "kvmd".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            Box::pin(async {
                KvmProbeResult {
                    available: true,
                    backend: Some("kvmd".to_string()),
                    video_mjpeg: true,
                    hid: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            let b = self.bytes.lock().unwrap().clone();
            Box::pin(async move {
                Ok(KvmCapturedFrame { jpeg_bytes: b, width: Some(1920), height: Some(1080) })
            })
        }
        fn start_stream(
            &self,
            _frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            _stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn send_hid(&self, _cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    // 1.5 MiB exact (1_572_864 bytes -> 2_097_152 base64 chars == OCU limit) passes
    let exact_bytes = vec![0xABu8; 1_572_864];
    let bytes_ref = Arc::new(StdMutex::new(exact_bytes));
    let plugin = Arc::new(KvmPlugin::from_driver(Arc::new(BigSnapDriver {
        bytes: Arc::clone(&bytes_ref),
    })));
    assert!(plugin.probe_capabilities().await.available);

    let mut mgr = ComputerUseManager::new().with_kvm_plugin(Arc::clone(&plugin));
    mgr.test_force_missing_desktop_ocu = true;
    let mgr = Arc::new(mgr);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let (_auth_tx, auth_rx) = watch::channel(true);

    mgr.dispatch(
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "shot-exact-limit", "tool": "screenshot", "arguments": {} }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let ok_shot = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(ok_shot["ok"], json!(true));
    assert_eq!(
        ok_shot["content"][0]["data"].as_str().unwrap().len(),
        crate::computer_use::COMPUTER_USE_MAX_IMAGE_BASE64_BYTES
    );

    // 1 byte over 1.5 MiB -> base64 is 2_097_156 > 2_097_152
    *bytes_ref.lock().unwrap() = vec![0xCDu8; 1_572_865];
    mgr.dispatch(
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "shot-over-limit", "tool": "screenshot", "arguments": {} }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let over_shot = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        assert_eq!(over_shot["ok"], json!(false));
        assert_eq!(over_shot["truncated"], json!(true));
        assert!(over_shot["error"].as_str().unwrap_or("").contains(KVM_ERROR_FRAME_TOO_LARGE));
    }

    // Action with includeImage=true omits oversized image cleanly with truncated=true and ok=true
    mgr.dispatch(
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "click-over-limit", "tool": "click", "arguments": { "x": 0.5, "y": 0.5, "includeImage": true } }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let ok_click = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(ok_click["ok"], json!(true));
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        assert_eq!(ok_click["truncated"], json!(true));
        assert!(ok_click["content"]
            .as_array()
            .unwrap()
            .iter()
            .all(|c| c.get("type").and_then(|v| v.as_str()) != Some("image")));
    }
}

#[tokio::test]
async fn round3_utf16_char_limits_match_js_length_semantics() {
    let cjk_req = "字".repeat(KVM_LIMIT_MAX_REQUEST_ID_CHARS);
    let emoji_req = "😀".repeat(KVM_LIMIT_MAX_REQUEST_ID_CHARS / 2);
    assert!(is_non_empty_bounded_utf16(&cjk_req, KVM_LIMIT_MAX_REQUEST_ID_CHARS));
    assert!(!is_non_empty_bounded_utf16(
        &format!("{cjk_req}a"),
        KVM_LIMIT_MAX_REQUEST_ID_CHARS
    ));
    assert!(is_non_empty_bounded_utf16(&emoji_req, KVM_LIMIT_MAX_REQUEST_ID_CHARS));
    assert!(!is_non_empty_bounded_utf16(
        &format!("{emoji_req}a"),
        KVM_LIMIT_MAX_REQUEST_ID_CHARS
    ));

    let cjk_img = format!("{}.iso", "镜".repeat(KVM_LIMIT_MSD_MAX_IMAGE_NAME_CHARS - 4));
    assert!(validate_msd_image_name(&cjk_img).is_ok());
    assert!(validate_msd_image_name(&format!("{cjk_img}x")).is_err());

    // Error truncation counts UTF-16 code units without splitting surrogate pairs
    let mixed = format!("{}😀tail", "a".repeat(KVM_LIMIT_MAX_ERROR_MESSAGE_CHARS - 1));
    let err = KvmError::new(KVM_ERROR_HTTP_ERROR, mixed);
    assert_eq!(utf16_unit_len(&err.message), KVM_LIMIT_MAX_ERROR_MESSAGE_CHARS - 1);

    // KvmVideoController + KvmHidController accept CJK/emoji at exact UTF-16 bounds and reject +1
    let drv = Arc::new(super::driver::UnimplementedKvmDriver::new(KVM_BACKEND_JETKVM));
    let video = super::video::KvmVideoController::new(Arc::clone(&drv) as Arc<dyn super::driver::KvmDriver>);
    let viewer_cjk = "端".repeat(KVM_LIMIT_MAX_VIEWER_SESSION_ID_CHARS);
    let (out_tx, _out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    assert!(video
        .start_viewer(
            &json!({ "type": KVM_MSG_START, "requestId": cjk_req, "viewerId": viewer_cjk }),
            vec![],
            out_tx.clone(),
            auth_rx.clone()
        )
        .await
        .is_ok());
    assert!(video
        .start_viewer(
            &json!({ "type": KVM_MSG_START, "requestId": cjk_req, "viewerId": format!("{viewer_cjk}x") }),
            vec![],
            out_tx,
            auth_rx
        )
        .await
        .is_err());
    video.stop_all().await;

    let hid = super::hid::KvmHidController::new(drv);
    let ok_key = "键".repeat(KVM_LIMIT_HID_MAX_KEY_NAME_CHARS);
    // Reaches driver_not_implemented (past validation), whereas +1 hits invalid_request
    let err_ok_len = hid
        .handle_message(&json!({ "type": KVM_MSG_HID, "event": KVM_HID_EVENT_KEY, "key": ok_key, "state": "pressed" }))
        .await
        .unwrap_err();
    assert_eq!(err_ok_len.code, KVM_ERROR_DRIVER_NOT_IMPLEMENTED);
    let err_too_long = hid
        .handle_message(&json!({ "type": KVM_MSG_HID, "event": KVM_HID_EVENT_KEY, "key": format!("{ok_key}x"), "state": "pressed" }))
        .await
        .unwrap_err();
    assert_eq!(err_too_long.code, KVM_ERROR_INVALID_REQUEST);
}

#[tokio::test]
async fn round3_video_post_first_frame_idle_and_half_frame_stalls_recover_while_steady_dup_frames_stay_live() {
    use super::driver::{KvmCapturedFrame, KvmDriver, KvmHidCommand, KvmMsdRequest, KvmProbeResult};
    use futures_util::future::BoxFuture;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Clone, Copy)]
    enum StreamBehavior {
        StallAfterFirstFrame,
        SteadyDuplicateFrames,
    }

    struct IdleTestDriver {
        behavior: Arc<StdMutex<StreamBehavior>>,
        snap_calls: Arc<AtomicUsize>,
        snap_ok: Arc<std::sync::atomic::AtomicBool>,
        frame_bytes: Vec<u8>,
    }

    impl KvmDriver for IdleTestDriver {
        fn driver_id(&self) -> &'static str { "idle_test" }
        fn backend_id(&self) -> String { "kvmd".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            Box::pin(async {
                KvmProbeResult {
                    available: true,
                    backend: Some("kvmd".to_string()),
                    video_mjpeg: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            let calls = Arc::clone(&self.snap_calls);
            let ok = self.snap_ok.load(Ordering::Acquire);
            let bytes = self.frame_bytes.clone();
            Box::pin(async move {
                calls.fetch_add(1, Ordering::AcqRel);
                if ok {
                    Ok(KvmCapturedFrame { jpeg_bytes: bytes, width: Some(640), height: Some(480) })
                } else {
                    Err(KvmError::new(KVM_ERROR_STREAMER_UNAVAILABLE, "snapshot down"))
                }
            })
        }
        fn start_stream(
            &self,
            frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            mut stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            let behavior = *self.behavior.lock().unwrap();
            let bytes = self.frame_bytes.clone();
            Box::pin(async move {
                let first = KvmCapturedFrame { jpeg_bytes: bytes.clone(), width: Some(640), height: Some(480) };
                let _ = frame_tx.send(Ok(first)).await;
                match behavior {
                    StreamBehavior::StallAfterFirstFrame => {
                        // Simulate silent/half-frame hang: hold stream open indefinitely without another complete frame.
                        while !*stop_rx.borrow() {
                            if stop_rx.changed().await.is_err() {
                                break;
                            }
                        }
                        Ok(())
                    }
                    StreamBehavior::SteadyDuplicateFrames => {
                        for _ in 0..8 {
                            if *stop_rx.borrow() {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(25)).await;
                            let _ = frame_tx
                                .send(Ok(KvmCapturedFrame {
                                    jpeg_bytes: bytes.clone(),
                                    width: Some(640),
                                    height: Some(480),
                                }))
                                .await;
                        }
                        Ok(())
                    }
                }
            })
        }
        fn send_hid(&self, _cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    let behavior = Arc::new(StdMutex::new(StreamBehavior::SteadyDuplicateFrames));
    let snap_calls = Arc::new(AtomicUsize::new(0));
    let snap_ok = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let drv = Arc::new(IdleTestDriver {
        behavior: Arc::clone(&behavior),
        snap_calls: Arc::clone(&snap_calls),
        snap_ok: Arc::clone(&snap_ok),
        frame_bytes: minimal_jpeg_with_dimensions(640, 480),
    });
    let plugin = Arc::new(KvmPlugin::from_driver(drv));
    plugin.video.set_stream_timings_for_test(
        Duration::from_millis(80),
        Duration::from_millis(40),
        Duration::from_millis(80),
    );
    plugin.video.set_stream_idle_timeout_for_test(Duration::from_millis(75));
    assert!(plugin.probe_capabilities().await.available);

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. Steady duplicate frames arriving every 25ms > 75ms idle window do NOT stall or hit snapshot!
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-steady", "fps": 30 }),
        &out_tx,
        &auth_rx,
    );
    let _start_ack = timeout(Duration::from_secs(1), out_rx.recv()).await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(180)).await;
    assert_eq!(snap_calls.load(Ordering::Acquire), 0);
    while out_rx.try_recv().is_ok() {}

    // 2. Switch to post-first-frame stall -> idle timeout triggers snapshot fallback + error emission + reconnect!
    *behavior.lock().unwrap() = StreamBehavior::StallAfterFirstFrame;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(snap_calls.load(Ordering::Acquire) >= 1);

    // Once snapshot comes back healthy, snapshot fallback delivers new frames while stream stays stalled
    snap_ok.store(true, Ordering::Release);
    let q = plugin.frame_queue();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    let mut got_recovery_frame = false;
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(frame)) = timeout(Duration::from_millis(50), q.pop()).await {
            if !frame.payload_bytes.is_empty() && frame.seq >= 1 {
                got_recovery_frame = true;
                break;
            }
        }
    }
    assert!(got_recovery_frame, "post-frame stall should trigger snapshot fallback");

    // 3. Real TCP MJPEG hang after frame 1 (half-frame sent, then frozen socket) via KvmdCompatDriver
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let req_count = Arc::new(AtomicUsize::new(0));
    let rc = Arc::clone(&req_count);
    let frame_a = minimal_jpeg_with_dimensions(800, 600);
    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { break; };
            let rc2 = Arc::clone(&rc);
            let fa = frame_a.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let Ok(n) = stream.read(&mut buf).await else { return; };
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req.lines().next().unwrap_or("").split_whitespace().nth(1).unwrap_or("/");
                if path == "/api/info" {
                    let body = json!({ "ok": true, "result": { "system": { "kvmd": { "version": "3.290" } }, "hw": { "platform": "arm" } } }).to_string();
                    let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}", body.len(), body).as_bytes()).await;
                } else if path == "/api/streamer" {
                    let body = json!({ "ok": true, "result": { "enabled": true } }).to_string();
                    let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}", body.len(), body).as_bytes()).await;
                } else if path.starts_with("/streamer/stream") {
                    let c = rc2.fetch_add(1, Ordering::AcqRel);
                    let hdr = "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=frame\r\n\r\n";
                    let _ = stream.write_all(hdr.as_bytes()).await;
                    let part1 = format!("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n", fa.len());
                    let _ = stream.write_all(part1.as_bytes()).await;
                    let _ = stream.write_all(&fa).await;
                    let _ = stream.write_all(b"\r\n--frame\r\nContent-Type: image/jpeg\r\n\r\n").await;
                    // Send half JPEG frame with no end boundary, then hang forever on attempt 0
                    let _ = stream.write_all(&fa[..4]).await;
                    let _ = stream.flush().await;
                    if c == 0 {
                        tokio::time::sleep(Duration::from_secs(5)).await;
                    }
                } else if path.starts_with("/streamer/snapshot") {
                    let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n", fa.len()).as_bytes()).await;
                    let _ = stream.write_all(&fa).await;
                } else {
                    let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n").await;
                }
            });
        }
    });
    let tcp_plugin = Arc::new(KvmPlugin::from_config(KvmConfig::with_explicit_url(format!("http://{addr}"))));
    tcp_plugin.video.set_stream_timings_for_test(
        Duration::from_millis(80),
        Duration::from_millis(40),
        Duration::from_millis(80),
    );
    tcp_plugin.video.set_stream_idle_timeout_for_test(Duration::from_millis(80));
    assert!(tcp_plugin.probe_capabilities().await.available);
    let q2 = tcp_plugin.frame_queue();
    tcp_plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-tcp-hang", "fps": 30 }),
        &out_tx,
        &auth_rx,
    );
    tokio::time::sleep(Duration::from_millis(260)).await;
    assert!(req_count.load(Ordering::Acquire) >= 2, "half-frame TCP hang should trigger reconnect");
    let _ = timeout(Duration::from_millis(200), plugin.video.stop_all()).await.unwrap();
    let _ = timeout(Duration::from_millis(200), tcp_plugin.video.stop_all()).await.unwrap();
    assert_eq!(q2.len(), 0);
    srv.abort();
}

#[tokio::test]
async fn round3_delayed_probe_generation_isolation_blocks_old_conn_hid_and_viewer_after_reconnect() {
    use super::driver::{KvmCapturedFrame, KvmDriver, KvmHidCommand, KvmMsdRequest, KvmProbeResult};
    use futures_util::future::BoxFuture;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct SlowProbeDriver {
        probe_gate: Arc<tokio::sync::Notify>,
        probe_started: Arc<AtomicBool>,
        hid_cmds: Arc<StdMutex<Vec<String>>>,
        stream_starts: Arc<std::sync::atomic::AtomicUsize>,
    }

    impl KvmDriver for SlowProbeDriver {
        fn driver_id(&self) -> &'static str { "slow_probe" }
        fn backend_id(&self) -> String { "kvmd".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            let gate = Arc::clone(&self.probe_gate);
            let started = Arc::clone(&self.probe_started);
            Box::pin(async move {
                started.store(true, Ordering::Release);
                gate.notified().await;
                KvmProbeResult {
                    available: true,
                    backend: Some("kvmd".to_string()),
                    video_mjpeg: true,
                    hid: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            Box::pin(async { Ok(KvmCapturedFrame { jpeg_bytes: minimal_jpeg_with_dimensions(640, 480), width: Some(640), height: Some(480) }) })
        }
        fn start_stream(
            &self,
            _frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            mut stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            let starts = Arc::clone(&self.stream_starts);
            Box::pin(async move {
                starts.fetch_add(1, Ordering::AcqRel);
                while !*stop_rx.borrow() {
                    if stop_rx.changed().await.is_err() {
                        break;
                    }
                }
                Ok(())
            })
        }
        fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            let cmds = Arc::clone(&self.hid_cmds);
            Box::pin(async move {
                if let KvmHidCommand::Key { key, action } = cmd {
                    cmds.lock().unwrap().push(format!("key:{key}:{action:?}"));
                }
                Ok(())
            })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    let gate = Arc::new(tokio::sync::Notify::new());
    let probe_started = Arc::new(AtomicBool::new(false));
    let hid_cmds = Arc::new(StdMutex::new(Vec::new()));
    let stream_starts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let drv = Arc::new(SlowProbeDriver {
        probe_gate: Arc::clone(&gate),
        probe_started: Arc::clone(&probe_started),
        hid_cmds: Arc::clone(&hid_cmds),
        stream_starts: Arc::clone(&stream_starts),
    });
    let plugin = Arc::new(KvmPlugin::from_driver(drv));
    let (out_tx_1, mut out_rx_1) = mpsc::unbounded_channel();
    let (auth_tx_1, auth_rx_1) = watch::channel(true);

    // Connection 1 sends HID + START before probe completes -> both block in handle_command awaiting probe
    plugin.dispatch_command(
        KVM_MSG_HID,
        &json!({ "type": KVM_MSG_HID, "requestId": "old-hid", "event": KVM_HID_EVENT_KEY, "key": "KeyA", "state": "pressed" }),
        &out_tx_1,
        &auth_rx_1,
    );
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "requestId": "old-start", "viewerId": "old-viewer" }),
        &out_tx_1,
        &auth_rx_1,
    );

    // Wait until probe is actively blocked
    timeout(Duration::from_secs(1), async {
        while !probe_started.load(Ordering::Acquire) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();

    // Connection 1 drops, then Connection 2 authenticates BEFORE old probe unblocks!
    let _ = auth_tx_1.send(false);
    plugin.on_disconnected().await;
    let (out_tx_2, mut out_rx_2) = mpsc::unbounded_channel();
    let (auth_tx_2, auth_rx_2) = watch::channel(true);
    let _ = auth_tx_2; // keep receiver alive
    // Unblock probe and let stale tasks settle
    gate.notify_waiters();
    tokio::time::sleep(Duration::from_millis(60)).await;

    // Neither old HID key press nor old viewer stream started!
    assert!(hid_cmds.lock().unwrap().is_empty(), "stale HID ran after disconnect: {:?}", *hid_cmds.lock().unwrap());
    assert_eq!(plugin.video.viewer_count().await, 0);
    assert_eq!(stream_starts.load(Ordering::Acquire), 0);
    assert!(out_rx_1.try_recv().is_err());

    // Now connection 2 works cleanly
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "requestId": "new-start", "viewerId": "new-viewer" }),
        &out_tx_2,
        &auth_rx_2,
    );
    let ok = timeout(Duration::from_secs(1), out_rx_2.recv()).await.unwrap().unwrap();
    assert_eq!(ok["requestId"], json!("new-start"));
    assert_eq!(ok["state"], json!(KVM_STREAM_STATE_STREAMING));
    assert_eq!(plugin.video.viewer_count().await, 1);

    plugin.shutdown().await;
}

#[tokio::test]
async fn round3_hid_cancel_and_timeout_preempts_fallback_typing_and_hold_key() {
    use super::driver::{KvmCapturedFrame, KvmDriver, KvmHidCommand, KvmMsdRequest, KvmProbeResult};
    use futures_util::future::BoxFuture;

    struct SlowHidDriver {
        events: Arc<StdMutex<Vec<String>>>,
        held: Arc<StdMutex<std::collections::HashSet<String>>>,
    }

    impl KvmDriver for SlowHidDriver {
        fn driver_id(&self) -> &'static str { "slow_hid" }
        fn backend_id(&self) -> String { "kvmd".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            Box::pin(async {
                KvmProbeResult { available: true, backend: Some("kvmd".to_string()), hid: true, ..Default::default() }
            })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            Box::pin(async { Err(KvmError::new(KVM_ERROR_STREAMER_UNAVAILABLE, "none")) })
        }
        fn start_stream(
            &self,
            _frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            _stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            let events = Arc::clone(&self.events);
            let held = Arc::clone(&self.held);
            Box::pin(async move {
                match cmd {
                    KvmHidCommand::TypeText { .. } => {
                        Err(KvmError::new(KVM_ERROR_HTTP_ERROR, super::kvmd_driver::KVM_HID_PRINT_UNSUPPORTED))
                    }
                    KvmHidCommand::Key { key, action } => {
                        tokio::time::sleep(Duration::from_millis(35)).await;
                        events.lock().unwrap().push(format!("{key}:{action:?}"));
                        match action {
                            super::driver::KvmInputAction::Pressed => { held.lock().unwrap().insert(key); }
                            super::driver::KvmInputAction::Released => { held.lock().unwrap().remove(&key); }
                            super::driver::KvmInputAction::Click => { held.lock().unwrap().remove(&key); }
                        }
                        Ok(())
                    }
                    _ => Ok(()),
                }
            })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    let events = Arc::new(StdMutex::new(Vec::new()));
    let held = Arc::new(StdMutex::new(std::collections::HashSet::new()));
    let drv = Arc::new(SlowHidDriver {
        events: Arc::clone(&events),
        held: Arc::clone(&held),
    });
    let plugin = Arc::new(KvmPlugin::from_driver(drv));
    assert!(plugin.probe_capabilities().await.available);

    // 1. OCU type_text 404 char-by-char fallback aborts promptly when deadline expires
    let mgr = Arc::new(ComputerUseManager::new().with_kvm_plugin(Arc::clone(&plugin)));
    let (_cancel_tx, cancel_rx) = watch::channel(0u64);
    let mut args = serde_json::Map::new();
    args.insert("text".to_string(), json!("abcdefghijklmnop"));
    let res = mgr
        .run_kvm_tool_for_test("type", &args, Duration::from_millis(90), cancel_rx.clone())
        .await;
    assert!(!res.ok);
    assert!(res.timed_out);
    let count_at_timeout = events.lock().unwrap().len();
    tokio::time::sleep(Duration::from_millis(160)).await;
    let count_later = events.lock().unwrap().len();
    // Should NOT continue typing remaining ~14 chars after timeout!
    assert!(count_later <= count_at_timeout + 2 && count_later < 10, "typing leaked after timeout: before={count_at_timeout}, after={count_later}");
    let (rem_keys, rem_btns) = plugin.hid_controller().pressed_state().await;
    assert!(rem_keys.is_empty() && rem_btns.is_empty());
    assert!(held.lock().unwrap().is_empty());

    // 2. OCU hold_key with long duration_ms times out cleanly and releases key via urgent release_all
    let mut hold_args = serde_json::Map::new();
    hold_args.insert("key".to_string(), json!("Shift"));
    hold_args.insert("duration_ms".to_string(), json!(5000));
    let hold_res = mgr
        .run_kvm_tool_for_test("hold_key", &hold_args, Duration::from_millis(80), cancel_rx)
        .await;
    assert!(!hold_res.ok);
    assert!(hold_res.timed_out);
    let (rem_keys2, rem_btns2) = plugin.hid_controller().pressed_state().await;
    assert!(rem_keys2.is_empty() && rem_btns2.is_empty());
    assert!(held.lock().unwrap().is_empty(), "held key stayed down: {:?}", *held.lock().unwrap());

    // 3. Cancel flag also cancels direct execute_ocu_action_cancellable fallback
    let flag = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let cancelled = plugin
        .execute_ocu_tool_cancellable("click", &serde_json::Map::new(), Some(flag), None)
        .await;
    assert!(!cancelled.ok);
}

#[tokio::test]
async fn round3_hid_ledger_preserves_repeat_press_and_compensates_unknown_press_failure() {
    use super::driver::{KvmCapturedFrame, KvmDriver, KvmHidCommand, KvmInputAction, KvmMsdRequest, KvmProbeResult};
    use futures_util::future::BoxFuture;
    use std::sync::atomic::Ordering;

    struct FlakyLedgerDriver {
        fail_next_key_down: Arc<std::sync::atomic::AtomicBool>,
        apply_down_even_on_fail: Arc<std::sync::atomic::AtomicBool>,
        fail_releases_left: Arc<std::sync::atomic::AtomicUsize>,
        server_keys: Arc<StdMutex<std::collections::HashSet<String>>>,
        server_buttons: Arc<StdMutex<std::collections::HashSet<String>>>,
    }

    impl KvmDriver for FlakyLedgerDriver {
        fn driver_id(&self) -> &'static str { "flaky_ledger" }
        fn backend_id(&self) -> String { "kvmd".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            Box::pin(async { KvmProbeResult { available: true, backend: Some("kvmd".to_string()), hid: true, ..Default::default() } })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            Box::pin(async { Err(KvmError::new(KVM_ERROR_STREAMER_UNAVAILABLE, "none")) })
        }
        fn start_stream(&self, _tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>, _stop: watch::Receiver<bool>) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            let fail_down = Arc::clone(&self.fail_next_key_down);
            let apply_on_fail = Arc::clone(&self.apply_down_even_on_fail);
            let fail_rel = Arc::clone(&self.fail_releases_left);
            let skeys = Arc::clone(&self.server_keys);
            let sbtns = Arc::clone(&self.server_buttons);
            Box::pin(async move {
                match cmd {
                    KvmHidCommand::Key { key, action: KvmInputAction::Pressed } => {
                        if fail_down.swap(false, Ordering::AcqRel) {
                            if apply_on_fail.load(Ordering::Acquire) {
                                skeys.lock().unwrap().insert(key);
                            }
                            return Err(KvmError::new(KVM_ERROR_HTTP_ERROR, "broken pipe after apply"));
                        }
                        skeys.lock().unwrap().insert(key);
                        Ok(())
                    }
                    KvmHidCommand::Key { key, action: KvmInputAction::Released } => {
                        if fail_rel.fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| n.checked_sub(1)).is_ok() {
                            return Err(KvmError::new(KVM_ERROR_HTTP_ERROR, "transient release failure"));
                        }
                        skeys.lock().unwrap().remove(&key);
                        Ok(())
                    }
                    KvmHidCommand::MouseButton { button, action: KvmInputAction::Pressed } => {
                        if fail_down.swap(false, Ordering::AcqRel) {
                            if apply_on_fail.load(Ordering::Acquire) {
                                sbtns.lock().unwrap().insert(button);
                            }
                            return Err(KvmError::new(KVM_ERROR_HTTP_ERROR, "broken pipe after apply"));
                        }
                        sbtns.lock().unwrap().insert(button);
                        Ok(())
                    }
                    KvmHidCommand::MouseButton { button, action: KvmInputAction::Released } => {
                        if fail_rel.fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| n.checked_sub(1)).is_ok() {
                            return Err(KvmError::new(KVM_ERROR_HTTP_ERROR, "transient release failure"));
                        }
                        sbtns.lock().unwrap().remove(&button);
                        Ok(())
                    }
                    _ => Ok(()),
                }
            })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> { Box::pin(async { Ok(json!({})) }) }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> { Box::pin(async { Ok(json!({})) }) }
    }

    let fail_down = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let apply_on_fail = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let fail_rel = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let server_keys = Arc::new(StdMutex::new(std::collections::HashSet::new()));
    let server_buttons = Arc::new(StdMutex::new(std::collections::HashSet::new()));
    let drv = Arc::new(FlakyLedgerDriver {
        fail_next_key_down: Arc::clone(&fail_down),
        apply_down_even_on_fail: Arc::clone(&apply_on_fail),
        fail_releases_left: Arc::clone(&fail_rel),
        server_keys: Arc::clone(&server_keys),
        server_buttons: Arc::clone(&server_buttons),
    });
    let hid = super::hid::KvmHidController::new(drv);

    // 1. Repeat Down failure must KEEP KeyA in pressed_keys!
    hid.send_key("KeyA", super::driver::KvmInputAction::Pressed).await.unwrap();
    fail_down.store(true, Ordering::Release);
    assert!(hid.send_key("KeyA", super::driver::KvmInputAction::Pressed).await.is_err());
    let (keys_after_repeat_err, _) = hid.pressed_state().await;
    assert_eq!(keys_after_repeat_err, vec!["KeyA".to_string()]);
    assert!(server_keys.lock().unwrap().contains("KeyA"));
    hid.release_all().await.unwrap();
    assert!(server_keys.lock().unwrap().is_empty());

    // 2. Initial Down where server applied press then dropped HTTP before reply AND initial compensating retries also fail (3 attempts)
    apply_on_fail.store(true, Ordering::Release);
    fail_down.store(true, Ordering::Release);
    fail_rel.store(3, Ordering::Release);
    assert!(hid.send_key("KeyB", super::driver::KvmInputAction::Pressed).await.is_err());
    let (keys_stuck, _) = hid.pressed_state().await;
    assert_eq!(keys_stuck, vec!["KeyB".to_string()]);
    assert!(server_keys.lock().unwrap().contains("KeyB"));
    // Next release_all cleans it up on server and ledger!
    hid.release_all().await.unwrap();
    assert!(hid.pressed_state().await.0.is_empty());
    assert!(server_keys.lock().unwrap().is_empty());

    // 3. Same for mouse button: repeat fail keeps "left", initial uncertain failure cleans up via compensating release
    hid.send_mouse_button("left", super::driver::KvmInputAction::Pressed).await.unwrap();
    fail_down.store(true, Ordering::Release);
    assert!(hid.send_mouse_button("left", super::driver::KvmInputAction::Pressed).await.is_err());
    assert_eq!(hid.pressed_state().await.1, vec!["left".to_string()]);
    hid.release_all().await.unwrap();
    assert!(server_buttons.lock().unwrap().is_empty());

    fail_down.store(true, Ordering::Release);
    fail_rel.store(0, Ordering::Release);
    assert!(hid.send_mouse_button("right", super::driver::KvmInputAction::Pressed).await.is_err());
    // Compensating release succeeded cleanly -> neither ledger nor server holds "right"
    assert!(hid.pressed_state().await.1.is_empty());
    assert!(!server_buttons.lock().unwrap().contains("right"));
}

#[tokio::test]
async fn round3_pikvm_nested_result_image_progress_validation() {
    #[derive(Clone, Copy)]
    enum Mode {
        NestedPartialEof,
        NestedCompleteWritten,
        NestedCompleteInStorage,
    }

    async fn spawn_nested(mode: Mode) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { break; };
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = stream.read(&mut buf).await else { return; };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req.lines().next().unwrap_or("").split_whitespace().nth(1).unwrap_or("/");
                    if path.starts_with("/api/msd/write_remote") {
                        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/x-ndjson\r\n\r\n").await;
                        let line = match mode {
                            Mode::NestedPartialEof => b"{\"ok\":true,\"result\":{\"image\":{\"name\":\"os.iso\",\"size\":100,\"written\":50,\"in_storage\":false}}}\n".as_slice(),
                            Mode::NestedCompleteWritten => b"{\"ok\":true,\"result\":{\"image\":{\"name\":\"os.iso\",\"size\":100,\"written\":100}}}\n".as_slice(),
                            Mode::NestedCompleteInStorage => b"{\"ok\":true,\"result\":{\"image\":{\"name\":\"os.iso\",\"size\":100,\"in_storage\":true}}}\n".as_slice(),
                        };
                        let _ = stream.write_all(line).await;
                        return;
                    }
                    let body = json!({ "ok": true, "result": { "enabled": true, "drive": { "connected": false }, "storage": { "images": {} } } }).to_string();
                    let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}", body.len(), body).as_bytes()).await;
                });
            }
        });
        (format!("http://{addr}"), handle)
    }

    let (u1, h1) = spawn_nested(Mode::NestedPartialEof).await;
    let d1 = super::kvmd_driver::KvmdCompatDriver::new(KvmConfig::with_explicit_url(u1));
    let err1 = d1
        .msd(super::driver::KvmMsdRequest {
            action: KVM_MSD_ACTION_UPLOAD_URL.to_string(),
            image: None,
            url: Some("https://mirror.example.com/os.iso".to_string()),
            mode: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err1.code, KVM_ERROR_HTTP_ERROR);
    h1.abort();

    let (u2, h2) = spawn_nested(Mode::NestedCompleteWritten).await;
    let d2 = super::kvmd_driver::KvmdCompatDriver::new(KvmConfig::with_explicit_url(u2));
    assert!(d2
        .msd(super::driver::KvmMsdRequest {
            action: KVM_MSD_ACTION_UPLOAD_URL.to_string(),
            image: None,
            url: Some("https://mirror.example.com/os.iso".to_string()),
            mode: None,
        })
        .await
        .is_ok());
    h2.abort();

    let (u3, h3) = spawn_nested(Mode::NestedCompleteInStorage).await;
    let d3 = super::kvmd_driver::KvmdCompatDriver::new(KvmConfig::with_explicit_url(u3));
    assert!(d3
        .msd(super::driver::KvmMsdRequest {
            action: KVM_MSD_ACTION_UPLOAD_URL.to_string(),
            image: None,
            url: Some("https://mirror.example.com/os.iso".to_string()),
            mode: None,
        })
        .await
        .is_ok());
    h3.abort();
}

#[tokio::test]
async fn round3_unconfigured_desktop_ocu_does_not_bypass_to_kvm_not_configured() {
    let _env_guard = crate::computer_use::tests::TEST_OCU_ENV_LOCK.lock().await;
    let mut cfg = KvmConfig::load(None);
    cfg.auto_discover = false;
    cfg.explicit_url = None;
    let unconfigured_plugin = Arc::new(KvmPlugin::from_config(cfg));
    let probed = unconfigured_plugin.probe_capabilities().await;
    assert!(!probed.available);
    assert_eq!(
        probed.diagnostic_error.as_ref().map(|e| e.code),
        Some(KVM_ERROR_KVM_NOT_CONFIGURED)
    );
    assert!(unconfigured_plugin.has_diagnostic_failure());
    assert!(!unconfigured_plugin.has_intentional_diagnostic_failure());

    // Normal desktop OCU click MUST fall back to normal OCU path (NOT kvm_not_configured)
    let mut mgr = ComputerUseManager::new().with_kvm_plugin(Arc::clone(&unconfigured_plugin));
    mgr.test_force_missing_desktop_ocu = true;
    let mgr = Arc::new(mgr);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let (_auth_tx, auth_rx) = watch::channel(true);

    mgr.dispatch(
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "desktop-click-noapp", "tool": "click", "arguments": { "x": 0.5, "y": 0.5 } }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let click_noapp_res = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(click_noapp_res["ok"], json!(false));
    let click_err = click_noapp_res["error"].as_str().unwrap_or("");
    assert!(
        !click_err.contains(KVM_ERROR_KVM_NOT_CONFIGURED),
        "default desktop OCU leaked kvm_not_configured: {click_err}"
    );
    assert!(
        click_err.contains("Missing required argument: app")
            || click_err.contains("open_computer_use_helper_unavailable")
            || click_err.contains("linux_desktop_")
            || click_err.contains("linux_no_active_desktop_user"),
        "expected normal desktop OCU path, got: {click_err}"
    );

    mgr.dispatch(
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "desktop-shot", "tool": "screenshot", "arguments": {} }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let shot_res = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert!(
        !shot_res["error"].as_str().unwrap_or("").contains(KVM_ERROR_KVM_NOT_CONFIGURED),
        "default desktop OCU screenshot leaked kvm_not_configured: {:?}",
        shot_res
    );

    // Explicit KVM hardware tool STILL surfaces kvm_not_configured
    mgr.dispatch(
        json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-hw-msd-1", "tool": KVM_OCU_TOOL_KVM_MSD, "arguments": { "action": "status" } }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let msd_res = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert!(msd_res["error"].as_str().unwrap_or("").contains(KVM_ERROR_KVM_NOT_CONFIGURED));

    // Explicit unimplemented driver (driver="custom") STILL surfaces driver_not_implemented on OCU too
    let jet_plugin = Arc::new(KvmPlugin::from_config(KvmConfig {
        driver: KVM_BACKEND_CUSTOM.to_string(),
        ..KvmConfig::load(None)
    }));
    assert!(!jet_plugin.probe_capabilities().await.available);
    assert!(jet_plugin.has_intentional_diagnostic_failure());
    let mut jet_mgr = ComputerUseManager::new().with_kvm_plugin(jet_plugin);
    jet_mgr.test_force_missing_desktop_ocu = true;
    let jet_mgr = Arc::new(jet_mgr);
    jet_mgr
        .dispatch(
            json!({ "type": COMPUTER_USE_MSG, "correlationId": "cu-jet-click-1", "tool": "click", "arguments": { "x": 0.5, "y": 0.5 } }),
            out_tx,
            auth_rx,
        )
        .await;
    let jet_res = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert!(jet_res["error"].as_str().unwrap_or("").contains(KVM_ERROR_DRIVER_NOT_IMPLEMENTED));
}

#[tokio::test]
async fn round4_last_viewer_stop_invalidates_queued_and_inflight_ws_hid_and_preserves_restart() {
    use super::driver::{KvmCapturedFrame, KvmDriver, KvmHidCommand, KvmInputAction, KvmMsdRequest, KvmProbeResult};
    use futures_util::future::BoxFuture;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct BlockingMoveDriver {
        move_entered: Arc<AtomicBool>,
        move_gate: Arc<tokio::sync::Notify>,
        events: Arc<StdMutex<Vec<String>>>,
        held_keys: Arc<StdMutex<std::collections::HashSet<String>>>,
        held_buttons: Arc<StdMutex<std::collections::HashSet<String>>>,
    }

    impl KvmDriver for BlockingMoveDriver {
        fn driver_id(&self) -> &'static str { "blocking_move" }
        fn backend_id(&self) -> String { "kvmd".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            Box::pin(async {
                KvmProbeResult {
                    available: true,
                    backend: Some("kvmd".to_string()),
                    video_mjpeg: true,
                    hid: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            Box::pin(async {
                Ok(KvmCapturedFrame {
                    jpeg_bytes: minimal_jpeg_with_dimensions(640, 480),
                    width: Some(640),
                    height: Some(480),
                })
            })
        }
        fn start_stream(
            &self,
            frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            mut stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async move {
                let _ = frame_tx
                    .send(Ok(KvmCapturedFrame {
                        jpeg_bytes: minimal_jpeg_with_dimensions(640, 480),
                        width: Some(640),
                        height: Some(480),
                    }))
                    .await;
                while !*stop_rx.borrow() {
                    if stop_rx.changed().await.is_err() {
                        break;
                    }
                }
                Ok(())
            })
        }
        fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            let move_entered = Arc::clone(&self.move_entered);
            let move_gate = Arc::clone(&self.move_gate);
            let events = Arc::clone(&self.events);
            let hk = Arc::clone(&self.held_keys);
            let hb = Arc::clone(&self.held_buttons);
            Box::pin(async move {
                match cmd {
                    KvmHidCommand::MouseMoveAbs { x, y } => {
                        events.lock().unwrap().push(format!("move:{x},{y}"));
                        if !move_entered.swap(true, Ordering::AcqRel) {
                            move_gate.notified().await;
                        }
                        Ok(())
                    }
                    KvmHidCommand::Key { key, action } => {
                        events.lock().unwrap().push(format!("key:{key}:{action:?}"));
                        match action {
                            KvmInputAction::Pressed => { hk.lock().unwrap().insert(key); }
                            KvmInputAction::Released | KvmInputAction::Click => { hk.lock().unwrap().remove(&key); }
                        }
                        Ok(())
                    }
                    KvmHidCommand::MouseButton { button, action } => {
                        events.lock().unwrap().push(format!("btn:{button}:{action:?}"));
                        match action {
                            KvmInputAction::Pressed => { hb.lock().unwrap().insert(button); }
                            KvmInputAction::Released | KvmInputAction::Click => { hb.lock().unwrap().remove(&button); }
                        }
                        Ok(())
                    }
                    _ => Ok(()),
                }
            })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> { Box::pin(async { Ok(json!({})) }) }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> { Box::pin(async { Ok(json!({})) }) }
    }

    let move_entered = Arc::new(AtomicBool::new(false));
    let move_gate = Arc::new(tokio::sync::Notify::new());
    let events = Arc::new(StdMutex::new(Vec::new()));
    let held_keys = Arc::new(StdMutex::new(std::collections::HashSet::new()));
    let held_buttons = Arc::new(StdMutex::new(std::collections::HashSet::new()));
    let drv = Arc::new(BlockingMoveDriver {
        move_entered: Arc::clone(&move_entered),
        move_gate: Arc::clone(&move_gate),
        events: Arc::clone(&events),
        held_keys: Arc::clone(&held_keys),
        held_buttons: Arc::clone(&held_buttons),
    });
    let plugin = Arc::new(KvmPlugin::from_driver(drv));
    assert!(plugin.probe_capabilities().await.available);

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. Start sole viewer "v1"
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "requestId": "start-1", "viewerId": "v1" }),
        &out_tx,
        &auth_rx,
    );
    let start_ack = timeout(Duration::from_secs(1), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(start_ack["state"], json!(KVM_STREAM_STATE_STREAMING));

    // 2. Dispatch blocking MouseMoveAbs, followed immediately by queued ShiftLeft Down & left mouse Down
    plugin.dispatch_command(
        KVM_MSG_HID,
        &json!({ "type": KVM_MSG_HID, "requestId": "hid-move", "event": KVM_HID_EVENT_MOUSE_MOVE_ABS, "x": 0.5, "y": 0.5 }),
        &out_tx,
        &auth_rx,
    );
    timeout(Duration::from_secs(1), async {
        while !move_entered.load(Ordering::Acquire) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();

    plugin.dispatch_command(
        KVM_MSG_HID,
        &json!({ "type": KVM_MSG_HID, "requestId": "hid-key", "event": KVM_HID_EVENT_KEY, "key": "ShiftLeft", "state": KVM_INPUT_STATE_PRESSED }),
        &out_tx,
        &auth_rx,
    );
    plugin.dispatch_command(
        KVM_MSG_HID,
        &json!({ "type": KVM_MSG_HID, "requestId": "hid-btn", "event": KVM_HID_EVENT_MOUSE_BUTTON, "button": KVM_MOUSE_BUTTON_LEFT, "state": KVM_INPUT_STATE_PRESSED }),
        &out_tx,
        &auth_rx,
    );

    // 3. Stop last viewer "v1" -> hid_gen advances atomically and urgent release_all is queued
    plugin.dispatch_command(
        KVM_MSG_STOP,
        &json!({ "type": KVM_MSG_STOP, "requestId": "stop-1", "viewerId": "v1" }),
        &out_tx,
        &auth_rx,
    );
    // Let stop_viewer enqueue release_all before releasing the blocked move
    timeout(Duration::from_secs(1), async {
        while plugin.video.viewer_count().await != 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(15)).await;

    // 4. Unblock first MouseMoveAbs -> urgent release_all runs, queued Down ops are dropped
    move_gate.notify_waiters();
    let mut saw_stop = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(msg)) = timeout(Duration::from_millis(100), out_rx.recv()).await {
            if msg.get("requestId") == Some(&json!("stop-1")) {
                saw_stop = true;
                break;
            }
        }
    }
    assert!(saw_stop, "did not receive stop-1 reply");
    tokio::time::sleep(Duration::from_millis(30)).await;
    while let Ok(msg) = out_rx.try_recv() {
        if msg.get("requestId") == Some(&json!("hid-key")) || msg.get("requestId") == Some(&json!("hid-btn")) {
            assert_eq!(msg["ok"], json!(false), "pre-stop HID should fail cancelled: {msg}");
        }
    }

    let logged = events.lock().unwrap().clone();
    assert!(
        !logged.iter().any(|e| e.contains("ShiftLeft") || e.contains("btn:left")),
        "queued pre-stop Down pressed after last viewer stopped: {logged:?}"
    );
    assert!(held_keys.lock().unwrap().is_empty());
    assert!(held_buttons.lock().unwrap().is_empty());
    assert_eq!(plugin.hid_controller().pressed_state().await, (vec![], vec![]));

    // 5. Same connection restarts "v2" and new HID KeyA click succeeds cleanly
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "requestId": "start-2", "viewerId": "v2" }),
        &out_tx,
        &auth_rx,
    );
    let mut start2 = Value::Null;
    for _ in 0..4 {
        let msg = timeout(Duration::from_secs(1), out_rx.recv()).await.unwrap().unwrap();
        if msg.get("requestId") == Some(&json!("start-2")) {
            start2 = msg;
            break;
        }
    }
    assert_eq!(start2["requestId"], json!("start-2"));
    assert_eq!(start2["state"], json!(KVM_STREAM_STATE_STREAMING));

    plugin.dispatch_command(
        KVM_MSG_HID,
        &json!({ "type": KVM_MSG_HID, "requestId": "hid-key-2", "event": KVM_HID_EVENT_KEY, "key": "KeyA", "state": KVM_INPUT_STATE_CLICK }),
        &out_tx,
        &auth_rx,
    );
    let mut key2 = Value::Null;
    for _ in 0..4 {
        let msg = timeout(Duration::from_secs(1), out_rx.recv()).await.unwrap().unwrap();
        if msg.get("requestId") == Some(&json!("hid-key-2")) {
            key2 = msg;
            break;
        }
    }
    assert_eq!(key2["requestId"], json!("hid-key-2"));
    assert_eq!(key2["ok"], json!(true));
    let events_after = events.lock().unwrap().clone();
    assert!(
        events_after.iter().any(|e| e.contains("key:KeyA:Pressed"))
            && events_after.iter().any(|e| e.contains("key:KeyA:Released")),
        "expected KeyA press+release after restart, got: {events_after:?}"
    );
    plugin.shutdown().await;
}

#[tokio::test]
async fn round4_normal_disconnect_cancels_queued_and_multistep_ocu_kvm_before_reconnect() {
    use super::driver::{KvmCapturedFrame, KvmDriver, KvmHidCommand, KvmInputAction, KvmMsdRequest, KvmProbeResult};
    use futures_util::future::BoxFuture;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    struct OcuDisconnectDriver {
        block_first_move: Arc<AtomicBool>,
        move_entered: Arc<AtomicBool>,
        move_gate: Arc<tokio::sync::Notify>,
        char_delay_ms: Arc<std::sync::atomic::AtomicU64>,
        key_clicks: Arc<AtomicUsize>,
        events: Arc<StdMutex<Vec<String>>>,
        held_keys: Arc<StdMutex<std::collections::HashSet<String>>>,
        held_buttons: Arc<StdMutex<std::collections::HashSet<String>>>,
    }

    impl KvmDriver for OcuDisconnectDriver {
        fn driver_id(&self) -> &'static str { "ocu_disconnect" }
        fn backend_id(&self) -> String { "kvmd".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            Box::pin(async {
                KvmProbeResult {
                    available: true,
                    backend: Some("kvmd".to_string()),
                    video_mjpeg: true,
                    hid: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            Box::pin(async {
                Ok(KvmCapturedFrame {
                    jpeg_bytes: minimal_jpeg_with_dimensions(1000, 1000),
                    width: Some(1000),
                    height: Some(1000),
                })
            })
        }
        fn start_stream(
            &self,
            _frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            _stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            let block_first_move = Arc::clone(&self.block_first_move);
            let move_entered = Arc::clone(&self.move_entered);
            let move_gate = Arc::clone(&self.move_gate);
            let char_delay_ms = Arc::clone(&self.char_delay_ms);
            let key_clicks = Arc::clone(&self.key_clicks);
            let events = Arc::clone(&self.events);
            let hk = Arc::clone(&self.held_keys);
            let hb = Arc::clone(&self.held_buttons);
            Box::pin(async move {
                match cmd {
                    KvmHidCommand::MouseMoveAbs { x, y } => {
                        events.lock().unwrap().push(format!("move:{x},{y}"));
                        if block_first_move.swap(false, Ordering::AcqRel) {
                            move_entered.store(true, Ordering::Release);
                            move_gate.notified().await;
                        }
                        Ok(())
                    }
                    KvmHidCommand::MouseButton { button, action } => {
                        events.lock().unwrap().push(format!("btn:{button}:{action:?}"));
                        match action {
                            KvmInputAction::Pressed => { hb.lock().unwrap().insert(button); }
                            KvmInputAction::Released | KvmInputAction::Click => { hb.lock().unwrap().remove(&button); }
                        }
                        Ok(())
                    }
                    KvmHidCommand::TypeText { .. } => Err(KvmError::new(
                        KVM_ERROR_HTTP_ERROR,
                        super::kvmd_driver::KVM_HID_PRINT_UNSUPPORTED,
                    )),
                    KvmHidCommand::Key { key, action } => {
                        let d = char_delay_ms.load(Ordering::Acquire);
                        if d > 0 {
                            tokio::time::sleep(Duration::from_millis(d)).await;
                        }
                        events.lock().unwrap().push(format!("key:{key}:{action:?}"));
                        if matches!(action, KvmInputAction::Click | KvmInputAction::Pressed) {
                            key_clicks.fetch_add(1, Ordering::AcqRel);
                        }
                        match action {
                            KvmInputAction::Pressed => { hk.lock().unwrap().insert(key); }
                            KvmInputAction::Released | KvmInputAction::Click => { hk.lock().unwrap().remove(&key); }
                        }
                        Ok(())
                    }
                    _ => Ok(()),
                }
            })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> { Box::pin(async { Ok(json!({})) }) }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> { Box::pin(async { Ok(json!({})) }) }
    }

    let block_first_move = Arc::new(AtomicBool::new(true));
    let move_entered = Arc::new(AtomicBool::new(false));
    let move_gate = Arc::new(tokio::sync::Notify::new());
    let char_delay_ms = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let key_clicks = Arc::new(AtomicUsize::new(0));
    let events = Arc::new(StdMutex::new(Vec::new()));
    let held_keys = Arc::new(StdMutex::new(std::collections::HashSet::new()));
    let held_buttons = Arc::new(StdMutex::new(std::collections::HashSet::new()));
    let drv = Arc::new(OcuDisconnectDriver {
        block_first_move: Arc::clone(&block_first_move),
        move_entered: Arc::clone(&move_entered),
        move_gate: Arc::clone(&move_gate),
        char_delay_ms: Arc::clone(&char_delay_ms),
        key_clicks: Arc::clone(&key_clicks),
        events: Arc::clone(&events),
        held_keys: Arc::clone(&held_keys),
        held_buttons: Arc::clone(&held_buttons),
    });
    let plugin = Arc::new(KvmPlugin::from_driver(drv));
    assert!(plugin.probe_capabilities().await.available);

    let mut mgr = ComputerUseManager::new().with_kvm_plugin(Arc::clone(&plugin));
    mgr.test_force_missing_desktop_ocu = true;
    let mgr = Arc::new(mgr);

    // Part A: Blocking move inside OCU mouse_down interrupted by NORMAL disconnect (no cancel_all!)
    let (out_tx_1, _out_rx_1) = mpsc::unbounded_channel();
    let (auth_tx_1, auth_rx_1) = watch::channel(true);
    mgr.dispatch(
        json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "cu-r4-mousedown-1",
            "tool": "mouse_down",
            "arguments": { "x": 500, "y": 500, "button": "left" },
            "timeoutMs": 5000
        }),
        out_tx_1,
        auth_rx_1,
    )
    .await;
    timeout(Duration::from_secs(1), async {
        while !move_entered.load(Ordering::Acquire) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();

    // Normal disconnect runs while move is blocked: unblocks move AFTER disconnect queues release_all
    let _ = auth_tx_1.send(false);
    let plugin_disc = Arc::clone(&plugin);
    let disc_task = tokio::spawn(async move {
        plugin_disc.on_disconnected().await;
    });
    tokio::time::sleep(Duration::from_millis(15)).await;
    move_gate.notify_waiters();
    timeout(Duration::from_secs(1), disc_task).await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(25)).await;

    assert!(
        !events.lock().unwrap().iter().any(|e| e.contains("btn:left:Pressed")),
        "mouse_down step 2 ran after normal disconnect: {:?}",
        *events.lock().unwrap()
    );
    assert!(held_buttons.lock().unwrap().is_empty());
    assert_eq!(plugin.hid_controller().pressed_state().await, (vec![], vec![]));

    // Part B: OCU type_text 404 char-by-char fallback aborts promptly on normal disconnect without waiting full string
    events.lock().unwrap().clear();
    char_delay_ms.store(35, Ordering::Release);
    key_clicks.store(0, Ordering::Release);
    let (out_tx_2, _out_rx_2) = mpsc::unbounded_channel();
    let (auth_tx_2, auth_rx_2) = watch::channel(true);
    mgr.dispatch(
        json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "cu-r4-typetext-1",
            "tool": "type_text",
            "arguments": { "text": "abcdefghijkl" },
            "timeoutMs": 5000
        }),
        out_tx_2,
        auth_rx_2,
    )
    .await;
    timeout(Duration::from_secs(1), async {
        while key_clicks.load(Ordering::Acquire) < 1 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();

    let disc_start = std::time::Instant::now();
    let _ = auth_tx_2.send(false);
    plugin.on_disconnected().await;
    let disc_elapsed = disc_start.elapsed();
    let clicks_at_disc = key_clicks.load(Ordering::Acquire);
    tokio::time::sleep(Duration::from_millis(120)).await;
    let clicks_after = key_clicks.load(Ordering::Acquire);

    assert!(disc_elapsed < Duration::from_millis(200), "disconnect waited too long: {disc_elapsed:?}");
    assert!(clicks_after <= clicks_at_disc + 2 && clicks_after < 8, "type_text kept typing after disconnect: {clicks_at_disc} -> {clicks_after}");
    assert!(held_keys.lock().unwrap().is_empty());

    // Part C: Reconnect -> subsequent OCU click works cleanly!
    char_delay_ms.store(0, Ordering::Release);
    events.lock().unwrap().clear();
    let (out_tx_3, mut out_rx_3) = mpsc::unbounded_channel();
    let (_auth_tx_3, auth_rx_3) = watch::channel(true);
    mgr.dispatch(
        json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "cu-r4-reconnect-click",
            "tool": "click",
            "arguments": { "x": 100, "y": 200 },
            "timeoutMs": 5000
        }),
        out_tx_3,
        auth_rx_3,
    )
    .await;
    let ok_res = timeout(Duration::from_secs(2), out_rx_3.recv()).await.unwrap().unwrap();
    assert_eq!(ok_res["ok"], json!(true), "{ok_res}");
    assert!(events.lock().unwrap().iter().any(|e| e.contains("btn:left:Pressed")));
    assert!(held_buttons.lock().unwrap().is_empty());
}

#[tokio::test]
async fn round5_authenticated_ocu_works_on_initial_connect_and_reconnect_with_zero_prior_subscribers() {
    use super::driver::{KvmCapturedFrame, KvmDriver, KvmHidCommand, KvmInputAction, KvmMsdRequest, KvmProbeResult};
    use futures_util::future::BoxFuture;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct AuthOcuDriver {
        snap_calls: Arc<AtomicUsize>,
        hid_calls: Arc<AtomicUsize>,
    }

    impl KvmDriver for AuthOcuDriver {
        fn driver_id(&self) -> &'static str { "auth_ocu" }
        fn backend_id(&self) -> String { "kvmd".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            Box::pin(async {
                KvmProbeResult {
                    available: true,
                    backend: Some("kvmd".to_string()),
                    video_mjpeg: true,
                    hid: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            let snaps = Arc::clone(&self.snap_calls);
            Box::pin(async move {
                snaps.fetch_add(1, Ordering::AcqRel);
                Ok(KvmCapturedFrame {
                    jpeg_bytes: minimal_jpeg_with_dimensions(1280, 720),
                    width: Some(1280),
                    height: Some(720),
                })
            })
        }
        fn start_stream(
            &self,
            _frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            _stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            let hids = Arc::clone(&self.hid_calls);
            Box::pin(async move {
                if matches!(
                    cmd,
                    KvmHidCommand::MouseMoveAbs { .. }
                        | KvmHidCommand::MouseButton { action: KvmInputAction::Pressed, .. }
                ) {
                    hids.fetch_add(1, Ordering::AcqRel);
                }
                Ok(())
            })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    let snap_calls = Arc::new(AtomicUsize::new(0));
    let hid_calls = Arc::new(AtomicUsize::new(0));
    let plugin = Arc::new(KvmPlugin::from_driver(Arc::new(AuthOcuDriver {
        snap_calls: Arc::clone(&snap_calls),
        hid_calls: Arc::clone(&hid_calls),
    })));
    let mut mgr = ComputerUseManager::new().with_kvm_plugin(Arc::clone(&plugin));
    mgr.test_force_missing_desktop_ocu = true;
    let mgr = Arc::new(mgr);

    // 1. Initial authentication with ZERO watch subscribers prior to on_authenticated
    let (ws_tx_1, mut ws_rx_1) = mpsc::unbounded_channel();
    let (auth_tx_1, auth_rx_1) = watch::channel(true);
    plugin.on_authenticated(ws_tx_1, auth_rx_1.clone());
    // Wait until initial probe publishes IDLE state
    let state1 = timeout(Duration::from_secs(10), ws_rx_1.recv()).await.unwrap().unwrap();
    assert_eq!(state1["state"], json!(KVM_STREAM_STATE_IDLE));
    assert_eq!(plugin.current_conn_gen(), 1);
    assert_eq!(*plugin.subscribe_conn_gen().borrow(), 1);

    // Dispatch screenshot & click immediately on first authenticated session
    let (cu_tx_1, mut cu_rx_1) = mpsc::unbounded_channel();
    mgr.dispatch(
        json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "cu-r5-auth1-shot",
            "tool": "screenshot",
            "arguments": {},
            "timeoutMs": 5000
        }),
        cu_tx_1.clone(),
        auth_rx_1.clone(),
    )
    .await;
    let shot1 = timeout(Duration::from_secs(2), cu_rx_1.recv()).await.unwrap().unwrap();
    assert_eq!(shot1["ok"], json!(true), "{shot1}");

    mgr.dispatch(
        json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "cu-r5-auth1-click",
            "tool": "click",
            "arguments": { "x": 250, "y": 250 },
            "timeoutMs": 5000
        }),
        cu_tx_1,
        auth_rx_1,
    )
    .await;
    let click1 = timeout(Duration::from_secs(2), cu_rx_1.recv()).await.unwrap().unwrap();
    assert_eq!(click1["ok"], json!(true), "{click1}");
    assert!(snap_calls.load(Ordering::Acquire) >= 1);
    assert!(hid_calls.load(Ordering::Acquire) >= 2);

    // 2. Idle disconnect (no in-flight OCU), then re-authenticate with zero active subscribers
    let _ = auth_tx_1.send(false);
    plugin.on_disconnected().await;
    assert_eq!(plugin.current_conn_gen(), 2);

    let (ws_tx_2, mut ws_rx_2) = mpsc::unbounded_channel();
    let (_auth_tx_2, auth_rx_2) = watch::channel(true);
    plugin.on_authenticated(ws_tx_2, auth_rx_2.clone());
    let state2 = timeout(Duration::from_secs(10), ws_rx_2.recv()).await.unwrap().unwrap();
    assert_eq!(state2["state"], json!(KVM_STREAM_STATE_IDLE));
    assert_eq!(plugin.current_conn_gen(), 3);
    assert_eq!(*plugin.subscribe_conn_gen().borrow(), 3);

    let (cu_tx_2, mut cu_rx_2) = mpsc::unbounded_channel();
    mgr.dispatch(
        json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "cu-r5-auth2-shot",
            "tool": "screenshot",
            "arguments": {},
            "timeoutMs": 5000
        }),
        cu_tx_2.clone(),
        auth_rx_2.clone(),
    )
    .await;
    let shot2 = timeout(Duration::from_secs(2), cu_rx_2.recv()).await.unwrap().unwrap();
    assert_eq!(shot2["ok"], json!(true), "{shot2}");

    mgr.dispatch(
        json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "cu-r5-auth2-click",
            "tool": "click",
            "arguments": { "x": 300, "y": 300 },
            "timeoutMs": 5000
        }),
        cu_tx_2,
        auth_rx_2,
    )
    .await;
    let click2 = timeout(Duration::from_secs(2), cu_rx_2.recv()).await.unwrap().unwrap();
    assert_eq!(click2["ok"], json!(true), "{click2}");
    plugin.shutdown().await;
}

#[tokio::test]
async fn round5_overlapping_last_viewer_stop_and_new_viewer_start_releases_old_keys_without_touching_new_keys() {
    use super::driver::{KvmCapturedFrame, KvmDriver, KvmHidCommand, KvmInputAction, KvmMsdRequest, KvmProbeResult};
    use futures_util::future::BoxFuture;
    use std::sync::atomic::Ordering;

    struct OverlapStreamDriver {
        release_entered: Arc<std::sync::atomic::AtomicBool>,
        release_gate: Arc<tokio::sync::Notify>,
        held_keys: Arc<StdMutex<std::collections::HashSet<String>>>,
        held_buttons: Arc<StdMutex<std::collections::HashSet<String>>>,
        events: Arc<StdMutex<Vec<String>>>,
    }

    impl KvmDriver for OverlapStreamDriver {
        fn driver_id(&self) -> &'static str { "overlap_stream" }
        fn backend_id(&self) -> String { "kvmd".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            Box::pin(async {
                KvmProbeResult {
                    available: true,
                    backend: Some("kvmd".to_string()),
                    video_mjpeg: true,
                    hid: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            Box::pin(async {
                Ok(KvmCapturedFrame {
                    jpeg_bytes: minimal_jpeg_with_dimensions(640, 480),
                    width: Some(640),
                    height: Some(480),
                })
            })
        }
        fn start_stream(
            &self,
            frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            mut stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async move {
                let _ = frame_tx
                    .send(Ok(KvmCapturedFrame {
                        jpeg_bytes: minimal_jpeg_with_dimensions(640, 480),
                        width: Some(640),
                        height: Some(480),
                    }))
                    .await;
                while !*stop_rx.borrow() {
                    if stop_rx.changed().await.is_err() {
                        break;
                    }
                }
                Ok(())
            })
        }
        fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            let rel_entered = Arc::clone(&self.release_entered);
            let rel_gate = Arc::clone(&self.release_gate);
            let hk = Arc::clone(&self.held_keys);
            let hb = Arc::clone(&self.held_buttons);
            let ev = Arc::clone(&self.events);
            Box::pin(async move {
                match cmd {
                    KvmHidCommand::Key { key, action } => {
                        if action == KvmInputAction::Released
                            && key == "ShiftLeft"
                            && !rel_entered.swap(true, Ordering::AcqRel)
                        {
                            rel_gate.notified().await;
                        }
                        ev.lock().unwrap().push(format!("key:{key}:{action:?}"));
                        match action {
                            KvmInputAction::Pressed => { hk.lock().unwrap().insert(key); }
                            KvmInputAction::Released | KvmInputAction::Click => { hk.lock().unwrap().remove(&key); }
                        }
                    }
                    KvmHidCommand::MouseButton { button, action } => {
                        ev.lock().unwrap().push(format!("btn:{button}:{action:?}"));
                        match action {
                            KvmInputAction::Pressed => { hb.lock().unwrap().insert(button); }
                            KvmInputAction::Released | KvmInputAction::Click => { hb.lock().unwrap().remove(&button); }
                        }
                    }
                    _ => {}
                }
                Ok(())
            })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> { Box::pin(async { Ok(json!({})) }) }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> { Box::pin(async { Ok(json!({})) }) }
    }

    let release_entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let release_gate = Arc::new(tokio::sync::Notify::new());
    let held_keys = Arc::new(StdMutex::new(std::collections::HashSet::new()));
    let held_buttons = Arc::new(StdMutex::new(std::collections::HashSet::new()));
    let events = Arc::new(StdMutex::new(Vec::new()));
    let drv = Arc::new(OverlapStreamDriver {
        release_entered: Arc::clone(&release_entered),
        release_gate: Arc::clone(&release_gate),
        held_keys: Arc::clone(&held_keys),
        held_buttons: Arc::clone(&held_buttons),
        events: Arc::clone(&events),
    });
    let plugin = Arc::new(KvmPlugin::from_driver(drv));
    assert!(plugin.probe_capabilities().await.available);

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. Start viewer v1 and confirm ShiftLeft + left mouse button are actively held
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "requestId": "ov-start-1", "viewerId": "v1" }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(1), out_rx.recv()).await.unwrap().unwrap();

    plugin.dispatch_command(
        KVM_MSG_HID,
        &json!({ "type": KVM_MSG_HID, "requestId": "ov-shift-down", "event": KVM_HID_EVENT_KEY, "key": "ShiftLeft", "state": KVM_INPUT_STATE_PRESSED }),
        &out_tx,
        &auth_rx,
    );
    let s1 = timeout(Duration::from_secs(1), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(s1["ok"], json!(true));

    plugin.dispatch_command(
        KVM_MSG_HID,
        &json!({ "type": KVM_MSG_HID, "requestId": "ov-btn-down", "event": KVM_HID_EVENT_MOUSE_BUTTON, "button": KVM_MOUSE_BUTTON_LEFT, "state": KVM_INPUT_STATE_PRESSED }),
        &out_tx,
        &auth_rx,
    );
    let b1 = timeout(Duration::from_secs(1), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(b1["ok"], json!(true));
    assert!(held_keys.lock().unwrap().contains("ShiftLeft"));
    assert!(held_buttons.lock().unwrap().contains("left"));

    // 2. Stop last viewer v1 -> removes v1 under lock, advances hid_gen, enqueues UrgentRelease (which blocks on release_gate)
    plugin.dispatch_command(
        KVM_MSG_STOP,
        &json!({ "type": KVM_MSG_STOP, "requestId": "ov-stop-1", "viewerId": "v1" }),
        &out_tx,
        &auth_rx,
    );
    timeout(Duration::from_secs(1), async {
        while !release_entered.load(Ordering::Acquire) {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    })
    .await
    .unwrap();
    assert!(out_rx.try_recv().is_err(), "stop-1 reply must wait until release barrier finishes");

    // 3. Overlap BEFORE stop-1 finishes: start v2 (succeeds immediately!) and queue ControlLeft Pressed
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "requestId": "ov-start-2", "viewerId": "v2" }),
        &out_tx,
        &auth_rx,
    );
    let start2 = timeout(Duration::from_secs(1), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(start2["requestId"], json!("ov-start-2"));
    assert_eq!(start2["state"], json!(KVM_STREAM_STATE_STREAMING));

    plugin.dispatch_command(
        KVM_MSG_HID,
        &json!({ "type": KVM_MSG_HID, "requestId": "ov-ctrl-down", "event": KVM_HID_EVENT_KEY, "key": "ControlLeft", "state": KVM_INPUT_STATE_PRESSED }),
        &out_tx,
        &auth_rx,
    );
    tokio::time::sleep(Duration::from_millis(15)).await;

    // Now unblock v1 release barrier -> old ShiftLeft/left release completes BEFORE ControlLeft runs!
    release_gate.notify_waiters();
    let mut got_stop1 = false;
    let mut got_ctrl = false;
    while !(got_stop1 && got_ctrl) {
        let msg = timeout(Duration::from_secs(1), out_rx.recv()).await.unwrap().unwrap();
        match msg.get("requestId").and_then(|v| v.as_str()) {
            Some("ov-stop-1") => got_stop1 = true,
            Some("ov-ctrl-down") => {
                assert_eq!(msg["ok"], json!(true));
                got_ctrl = true;
            }
            _ => {}
        }
    }

    // Assert old ShiftLeft & left button were released, while new ControlLeft stayed held!
    let ev = events.lock().unwrap().clone();
    let shift_rel_idx = ev.iter().position(|e| e == "key:ShiftLeft:Released").expect("ShiftLeft released");
    let ctrl_press_idx = ev.iter().position(|e| e == "key:ControlLeft:Pressed").expect("ControlLeft pressed");
    assert!(shift_rel_idx < ctrl_press_idx, "old release barrier must precede new viewer input: {ev:?}");
    assert!(!held_keys.lock().unwrap().contains("ShiftLeft"));
    assert!(held_keys.lock().unwrap().contains("ControlLeft"));
    assert!(held_buttons.lock().unwrap().is_empty());
    assert_eq!(plugin.hid_controller().pressed_state().await, (vec!["ControlLeft".to_string()], vec![]));

    // 4. Multi-viewer control: start v3 alongside v2, stop v3 (remaining == 1) -> ControlLeft must stay held!
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "requestId": "ov-start-3", "viewerId": "v3" }),
        &out_tx,
        &auth_rx,
    );
    let start3 = timeout(Duration::from_secs(1), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(start3["viewerCount"], json!(2));

    plugin.dispatch_command(
        KVM_MSG_STOP,
        &json!({ "type": KVM_MSG_STOP, "requestId": "ov-stop-3", "viewerId": "v3" }),
        &out_tx,
        &auth_rx,
    );
    let stop3 = timeout(Duration::from_secs(1), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(stop3["viewerCount"], json!(1));
    assert!(held_keys.lock().unwrap().contains("ControlLeft"));
    assert_eq!(plugin.hid_controller().pressed_state().await, (vec!["ControlLeft".to_string()], vec![]));

    // Now stop v2 (remaining == 0) -> ControlLeft releases!
    plugin.dispatch_command(
        KVM_MSG_STOP,
        &json!({ "type": KVM_MSG_STOP, "requestId": "ov-stop-2", "viewerId": "v2" }),
        &out_tx,
        &auth_rx,
    );
    let stop2 = timeout(Duration::from_secs(1), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(stop2["viewerCount"], json!(0));
    assert!(held_keys.lock().unwrap().is_empty());
    assert_eq!(plugin.hid_controller().pressed_state().await, (vec![], vec![]));
    plugin.shutdown().await;
}

#[test]
fn host_profile_and_encoder_plan_enforces_constrained_and_standard_tiers() {
    use super::encoder::{
        build_ffmpeg_args, compute_encoder_plan, parse_ffmpeg_encoders_output, parse_proc_meminfo,
        select_best_h264_backend, select_working_h264_backends, DeviceProbeEnv,
        FfmpegCapabilities, HostProfile, KvmEncoderBackend, KvmPerformanceTier, KvmVideoCodec,
    };

    // 1. Parse /proc/meminfo accurately (1 GiB box)
    let raw_meminfo = "\
MemTotal:        1048576 kB
MemFree:           65536 kB
MemAvailable:     102400 kB
Buffers:           12345 kB
";
    assert_eq!(parse_proc_meminfo(raw_meminfo), (Some(1024), Some(100)));

    // 2. OneCloud S805 profile (armv7 + 4 cores + 1024 MiB RAM) -> constrained tier
    let s805 = HostProfile {
        cpu_cores: 4,
        arch: "armv7".to_string(),
        mem_total_mib: Some(1024),
        mem_available_mib: Some(512),
    };
    assert!(s805.is_hardware_constrained());

    let sw_caps = FfmpegCapabilities {
        ffmpeg_bin: Some("/usr/bin/ffmpeg".to_string()),
        selected_h264: Some(KvmEncoderBackend::FfmpegLibx264),
        available_h264_encoders: vec![KvmEncoderBackend::FfmpegLibx264],
        ..Default::default()
    };
    let s805_plan = compute_encoder_plan(
        &s805,
        &sw_caps,
        Some(KvmVideoCodec::H264),
        30,
        Some(1920),
        Some(1080),
        Some(4000),
        false,
    );
    assert_eq!(s805_plan.codec, KvmVideoCodec::H264);
    assert_eq!(s805_plan.backend, KvmEncoderBackend::FfmpegLibx264);
    assert_eq!(s805_plan.performance_tier, KvmPerformanceTier::Constrained);
    assert_eq!(s805_plan.fps, 5);
    assert_eq!(s805_plan.max_width, 1280);
    assert_eq!(s805_plan.max_height, 720);
    assert_eq!(s805_plan.max_bitrate_kbps, 400);
    assert_eq!(s805_plan.threads, Some(2));

    let args = build_ffmpeg_args(&s805_plan);
    assert!(args.windows(2).any(|w| w == ["-threads", "2"]), "args={args:?}");
    assert!(args.windows(2).any(|w| w == ["-preset", "ultrafast"]), "args={args:?}");
    assert!(args.windows(2).any(|w| w == ["-tune", "zerolatency"]), "args={args:?}");
    assert!(
        args.windows(2).any(|w| w == [
            "-vf",
            "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2"
        ]),
        "args={args:?}"
    );
    assert!(args.windows(2).any(|w| w == ["-f", "mpjpeg"]), "args={args:?}");
    assert!(args.windows(2).any(|w| w == ["-f", "flv"]), "args={args:?}");
    assert!(args.windows(2).any(|w| w == ["-b:v", "400k"]), "args={args:?}");
    assert!(!args.iter().any(|a| a == "-framerate" || a == "-probesize" || a == "-image2pipe"), "args={args:?}");
    // Zero shell metacharacters / injection
    assert!(!args.iter().any(|a| a == "sh" || a == "-c" || a.contains(";")));

    // Custom small cap & minimum stream dimension floor (64..=8192)
    let custom_small = compute_encoder_plan(
        &s805,
        &sw_caps,
        Some(KvmVideoCodec::H264),
        15,
        Some(320),
        Some(240),
        None,
        false,
    );
    assert_eq!(custom_small.max_width, 320);
    assert_eq!(custom_small.max_height, 240);

    let sub_min = compute_encoder_plan(
        &s805,
        &sw_caps,
        Some(KvmVideoCodec::H264),
        15,
        Some(17),
        Some(33),
        None,
        false,
    );
    assert_eq!(sub_min.max_width, KVM_LIMIT_MIN_STREAM_DIMENSION);
    assert_eq!(sub_min.max_height, KVM_LIMIT_MIN_STREAM_DIMENSION);

    // Env var IMCODES_KVM_ALLOW_CONSTRAINED_1080P must NOT override aikvm.json allowConstrained1080p: false
    let cfg_dir = std::env::temp_dir().join(format!("imcodes-kvm-noenv-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&cfg_dir).unwrap();
    std::fs::write(
        cfg_dir.join("aikvm.json"),
        serde_json::json!({
            "driver": "onekvm",
            "url": "http://127.0.0.1:1",
            "allowConstrained1080p": false,
        })
        .to_string(),
    )
    .unwrap();
    unsafe {
        std::env::set_var("IMCODES_KVM_ALLOW_CONSTRAINED_1080P", "1");
    }
    let loaded_cfg = KvmConfig::load(Some(&cfg_dir));
    unsafe {
        std::env::remove_var("IMCODES_KVM_ALLOW_CONSTRAINED_1080P");
    }
    assert!(
        !loaded_cfg.allow_constrained_1080p,
        "env var must never override explicit aikvm.json allowConstrained1080p: false"
    );
    let _ = std::fs::remove_dir_all(&cfg_dir);

    // 3. Explicit aikvm.json allowConstrained1080p allows 1080p while keeping -threads 2, <=5fps, <=400kbps
    let s805_1080 = compute_encoder_plan(
        &s805,
        &sw_caps,
        Some(KvmVideoCodec::Auto),
        15,
        None,
        None,
        None,
        true,
    );
    assert_eq!(s805_1080.performance_tier, KvmPerformanceTier::Constrained);
    assert_eq!(s805_1080.max_width, 1920);
    assert_eq!(s805_1080.max_height, 1080);
    assert_eq!(s805_1080.fps, 5);
    assert_eq!(s805_1080.threads, Some(2));
    assert_eq!(s805_1080.max_bitrate_kbps, 400);

    // 4. Low-core (2 cores, 4GB) also hits constrained
    let dual_core = HostProfile {
        cpu_cores: 2,
        arch: "x64".to_string(),
        mem_total_mib: Some(4096),
        mem_available_mib: Some(2048),
    };
    assert!(dual_core.is_hardware_constrained());
    let dual_plan = compute_encoder_plan(
        &dual_core,
        &sw_caps,
        Some(KvmVideoCodec::H264),
        15,
        None,
        None,
        None,
        false,
    );
    assert_eq!(dual_plan.performance_tier, KvmPerformanceTier::Constrained);
    assert_eq!(dual_plan.threads, Some(2));
    assert_eq!(dual_plan.fps, 5);

    // 5. Standard desktop/server (x64, 8 cores, 8GB RAM) software vs hardware
    let std_host = HostProfile {
        cpu_cores: 8,
        arch: "x64".to_string(),
        mem_total_mib: Some(8192),
        mem_available_mib: Some(4096),
    };
    assert!(!std_host.is_hardware_constrained());
    let std_sw = compute_encoder_plan(
        &std_host,
        &sw_caps,
        Some(KvmVideoCodec::H264),
        25,
        None,
        None,
        None,
        false,
    );
    assert_eq!(std_sw.performance_tier, KvmPerformanceTier::Standard);
    assert_eq!(std_sw.fps, 10);
    assert_eq!(std_sw.max_width, 1920);
    assert_eq!(std_sw.max_height, 1080);
    assert_eq!(std_sw.threads, Some(4));

    let hw_caps = FfmpegCapabilities {
        ffmpeg_bin: Some("/usr/bin/ffmpeg".to_string()),
        selected_h264: Some(KvmEncoderBackend::FfmpegVaapi),
        available_h264_encoders: vec![KvmEncoderBackend::FfmpegVaapi, KvmEncoderBackend::FfmpegLibx264],
        vaapi_device: Some("/dev/dri/renderD128".to_string()),
        ..Default::default()
    };
    // Even on S805, enabling hardware H.264 unlocks standard tier up to 30fps
    let s805_hw = compute_encoder_plan(
        &s805,
        &hw_caps,
        Some(KvmVideoCodec::H264),
        30,
        None,
        None,
        None,
        false,
    );
    assert_eq!(s805_hw.performance_tier, KvmPerformanceTier::Standard);
    assert_eq!(s805_hw.fps, 30);
    assert_eq!(s805_hw.max_width, 1920);
    assert_eq!(s805_hw.max_height, 1080);

    // 6. Legacy client (codec=None) stays MJPEG passthrough even when H264 is available
    let legacy_plan = compute_encoder_plan(&std_host, &sw_caps, None, 15, None, None, None, false);
    assert_eq!(legacy_plan.codec, KvmVideoCodec::Mjpeg);
    assert_eq!(legacy_plan.backend, KvmEncoderBackend::MjpegPassthrough);

    // 7. Encoder parsing + /dev/video* and /dev/dri/renderD* precondition checks
    let encoders_out = "\
Encoders:
 V..... = Video
 A..... = Audio
 ------
 V..... h264_v4l2m2m         V4L2 mem2mem H.264 encoder wrapper
 V....D h264_vaapi           H.264/AVC (VAAPI)
 V....D libx264              libx264 H.264
 V....D libopenh264          OpenH264
 A....D aac                  AAC
";
    let parsed = parse_ffmpeg_encoders_output(encoders_out);
    assert_eq!(
        parsed,
        vec!["h264_v4l2m2m", "h264_vaapi", "libx264", "libopenh264"]
    );
    // Without /dev/video* or /dev/dri/renderD*, both v4l2m2m and vaapi are skipped -> libx264
    let empty_env = DeviceProbeEnv::default();
    assert_eq!(
        select_best_h264_backend(&parsed, &empty_env),
        Some(KvmEncoderBackend::FfmpegLibx264)
    );
    // Even if /dev/video0 exists, if runtime smoke probe rejects v4l2m2m (non-encoder node), falls back cleanly
    let video_env = DeviceProbeEnv {
        v4l2_nodes: vec![std::path::PathBuf::from("/dev/video0")],
        vaapi_render_nodes: vec![],
        is_macos: false,
    };
    let working = select_working_h264_backends(&parsed, &video_env, |b| {
        b != KvmEncoderBackend::FfmpegV4l2m2m
    });
    assert_eq!(working.first().copied(), Some(KvmEncoderBackend::FfmpegLibx264));
}

#[test]
fn annex_b_parser_slices_access_units_and_marks_keyframes() {
    use super::encoder::AnnexBAccessUnitParser;

    let mut parser = AnnexBAccessUnitParser::new();
    // Chunk 1: split right inside a 4-byte start code between SPS, PPS, IDR, and a P-slice
    let mut stream = Vec::new();
    // AU1: SPS (7) + PPS (8) + IDR (5, first_mb=0 -> 0x80)
    stream.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1F]);
    stream.extend_from_slice(&[0x00, 0x00, 0x01, 0x68, 0xCE, 0x3C, 0x80]);
    stream.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21]);
    // AU2: non-IDR multi-slice (slice 1 first_mb=0 -> 0x80, slice 2 first_mb>0 -> 0x00)
    stream.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x41, 0x9A, 0x22]);
    stream.extend_from_slice(&[0x00, 0x00, 0x01, 0x41, 0x02, 0x33]);
    // AU3: standalone IDR (5) without repeated SPS/PPS -> parser should prepend cached SPS/PPS
    stream.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x99]);

    let mut aus = Vec::new();
    for chunk in stream.chunks(5) {
        aus.extend(parser.push_bytes(chunk).unwrap());
    }
    aus.extend(parser.flush_all());

    assert_eq!(aus.len(), 3, "expected 3 access units, got {}", aus.len());
    assert!(aus[0].keyframe);
    assert!(!aus[1].keyframe);
    assert!(aus[2].keyframe);
    // AU3 must contain prepended cached SPS (0x67) + PPS (0x68) before IDR (0x65)
    assert!(aus[2].data.windows(2).any(|w| w == [0x01, 0x67]));
    assert!(aus[2].data.windows(2).any(|w| w == [0x01, 0x68]));
    assert!(aus[2].data.windows(2).any(|w| w == [0x01, 0x65]));
}

#[test]
fn bounded_queue_preserves_latest_keyframe_under_backpressure() {
    use super::encoder::{KvmFrameMimeType, KvmVideoCodec};
    use super::video::{BoundedDropOldestFrameQueue, PendingVideoFrame};

    let make_h264 = |seq: u64, kf: bool| PendingVideoFrame {
        payload_bytes: vec![seq as u8],
        mime_type: KvmFrameMimeType::H264,
        codec: Some(KvmVideoCodec::H264),
        keyframe: Some(kf),
        width: Some(1280),
        height: Some(720),
        seq,
        timestamp_ms: 1000 + seq,
        heartbeat: false,
    };

    let q = BoundedDropOldestFrameQueue::new(2);
    assert_eq!(q.push_drop_oldest(make_h264(1, true)), 0); // [IDR1]
    assert_eq!(q.push_drop_oldest(make_h264(2, false)), 0); // [IDR1, P2]
    // Under backpressure with incoming P3: must evict old P2, NOT IDR1!
    assert_eq!(q.push_drop_oldest(make_h264(3, false)), 1);
    let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
    let f1 = rt.block_on(q.pop()).unwrap();
    let f2 = rt.block_on(q.pop()).unwrap();
    assert_eq!(f1.seq, 1);
    assert_eq!(f1.keyframe, Some(true));
    assert_eq!(f2.seq, 3);
    assert_eq!(f2.keyframe, Some(false));

    // When [P4, IDR5] and P6 arrives -> evicts P4, keeps IDR5
    assert_eq!(q.push_drop_oldest(make_h264(4, false)), 0);
    assert_eq!(q.push_drop_oldest(make_h264(5, true)), 0);
    assert_eq!(q.push_drop_oldest(make_h264(6, false)), 1);
    let g1 = rt.block_on(q.pop()).unwrap();
    let g2 = rt.block_on(q.pop()).unwrap();
    assert_eq!(g1.seq, 5);
    assert_eq!(g1.keyframe, Some(true));
    assert_eq!(g2.seq, 6);
}

#[test]
fn overload_monitor_steps_down_and_trips_circuit_breaker() {
    use super::encoder::{OverloadDecision, OverloadMonitor};

    let mut mon = OverloadMonitor::new(5);
    // Single slow sample (< 2 samples) does not trip prematurely
    assert_eq!(
        mon.record_encode_duration(Duration::from_millis(350)),
        OverloadDecision::Ok
    );
    // Sustained > 1.5x (200ms * 1.5 = 300ms) triggers 5 -> 2 fps step-down
    assert_eq!(
        mon.record_encode_duration(Duration::from_millis(360)),
        OverloadDecision::Ok
    );
    let d1 = mon.record_encode_duration(Duration::from_millis(360));
    assert!(matches!(d1, OverloadDecision::StepDown { new_fps: 2, .. }), "d1={d1:?}");

    // Low memory < 120 MiB requires consecutive samples before stepping down 2 -> 1 fps,
    // and then consecutive samples again before tripping circuit breaker to mjpeg_passthrough.
    assert_eq!(mon.record_mem_available(Some(100)), OverloadDecision::Ok);
    let recovered = mon.record_mem_available(Some(500));
    assert_eq!(recovered, OverloadDecision::Ok);
    assert_eq!(mon.record_mem_available(Some(100)), OverloadDecision::Ok);
    let d2 = mon.record_mem_available(Some(90));
    assert!(matches!(d2, OverloadDecision::StepDown { new_fps: 1, .. }), "d2={d2:?}");
    assert_eq!(mon.record_mem_available(Some(85)), OverloadDecision::Ok);
    let d3 = mon.record_mem_available(Some(80));
    assert!(matches!(d3, OverloadDecision::TripCircuitBreaker { .. }), "d3={d3:?}");
}

#[tokio::test]
async fn missing_ffmpeg_omits_h264_capability_and_falls_back_to_mjpeg_preserving_ocu() {
    let dir = std::env::temp_dir().join(format!("imcodes-kvm-noffmpeg-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let missing_bin = dir.join("nonexistent-ffmpeg");
    std::fs::write(
        dir.join("aikvm.json"),
        serde_json::json!({
            "driver": "onekvm",
            "url": "http://127.0.0.1:1",
            "allowConstrained1080p": true,
            "ffmpegPath": missing_bin.to_string_lossy(),
        })
        .to_string(),
    )
    .unwrap();
    let loaded = KvmConfig::load(Some(&dir));
    assert!(loaded.allow_constrained_1080p);
    assert_eq!(
        loaded.ffmpeg_path.as_deref(),
        Some(missing_bin.to_string_lossy().as_ref())
    );
    let _ = std::fs::remove_dir_all(&dir);

    struct StaticH264FallbackDriver {
        jpg: Vec<u8>,
    }
    impl driver::KvmDriver for StaticH264FallbackDriver {
        fn driver_id(&self) -> &'static str { "mock" }
        fn backend_id(&self) -> String { "onekvm".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> futures_util::future::BoxFuture<'_, driver::KvmProbeResult> {
            Box::pin(async {
                driver::KvmProbeResult {
                    available: true,
                    backend: Some("onekvm".to_string()),
                    video_mjpeg: true,
                    hid: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> futures_util::future::BoxFuture<'_, Result<driver::KvmCapturedFrame, KvmError>> {
            let jpg = self.jpg.clone();
            Box::pin(async move {
                Ok(driver::KvmCapturedFrame { jpeg_bytes: jpg, width: Some(1920), height: Some(1080) })
            })
        }
        fn start_stream(
            &self,
            frame_tx: mpsc::Sender<Result<driver::KvmCapturedFrame, KvmError>>,
            mut stop_rx: watch::Receiver<bool>,
        ) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
            let jpg = self.jpg.clone();
            Box::pin(async move {
                let _ = frame_tx
                    .send(Ok(driver::KvmCapturedFrame { jpeg_bytes: jpg, width: Some(1920), height: Some(1080) }))
                    .await;
                while !*stop_rx.borrow() {
                    if stop_rx.changed().await.is_err() { break; }
                }
                Ok(())
            })
        }
        fn send_hid(&self, _: driver::KvmHidCommand) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn msd(&self, _: driver::KvmMsdRequest) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _: String) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    let raw_jpg = minimal_jpeg_with_dimensions(1920, 1080);
    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(StaticH264FallbackDriver { jpg: raw_jpg.clone() }),
        encoder::KvmEncoderOptions {
            ffmpeg_path: Some(missing_bin.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    let probed = plugin.probe_capabilities().await;
    assert!(!probed.video_h264);
    assert!(!plugin.capabilities().contains(&KVM_CAPABILITY_VIDEO_H264.to_string()));

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    let q = plugin.frame_queue();
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v1", "requestId": "req-h264", "codec": "h264", "fps": 15 }),
        &out_tx,
        &auth_rx,
    );
    let st = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(st["codec"], json!(KVM_VIDEO_CODEC_MJPEG));
    assert_eq!(st["encoder"], json!(KVM_ENCODER_BACKEND_MJPEG_PASSTHROUGH));
    let frame = timeout(Duration::from_secs(2), q.pop()).await.unwrap().unwrap();
    assert_eq!(frame.mime_type.as_str(), KVM_FRAME_MIME_JPEG);
    assert_eq!(frame.payload_bytes, raw_jpg);

    // OCU screenshot returns full lossless JPEG untouched
    let ocu = plugin.execute_ocu_tool(KVM_OCU_TOOL_SCREENSHOT, &serde_json::Map::new()).await;
    assert!(ocu.ok);
    let decoded_ocu = BASE64_STANDARD.decode(ocu.content[0]["data"].as_str().unwrap()).unwrap();
    assert_eq!(decoded_ocu, raw_jpg);

    plugin.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn real_system_ffmpeg_probe_skips_unavailable_hw_encoders() {
    use super::encoder::{probe_ffmpeg_capabilities, resolve_ffmpeg_executable, DeviceProbeEnv, KvmEncoderOptions};

    if resolve_ffmpeg_executable(None).is_none() {
        return;
    }
    let env = DeviceProbeEnv {
        v4l2_nodes: Vec::new(),
        vaapi_render_nodes: Vec::new(),
        is_macos: cfg!(target_os = "macos"),
    };
    let caps = probe_ffmpeg_capabilities(&KvmEncoderOptions::default(), &env).await;
    if caps.is_h264_available() {
        assert_ne!(
            caps.selected_h264,
            Some(encoder::KvmEncoderBackend::FfmpegV4l2m2m)
        );
        assert_ne!(
            caps.selected_h264,
            Some(encoder::KvmEncoderBackend::FfmpegVaapi)
        );
    }
}

#[cfg(unix)]
struct MockFfmpegScriptOptions<'a> {
    path: &'a std::path::Path,
    pid_file: Option<&'a std::path::Path>,
    feed_log: &'a std::path::Path,
    stall_flag: Option<&'a std::path::Path>,
    swallow_flag: &'a std::path::Path,
    crash_flag: Option<&'a std::path::Path>,
    delay_flag: Option<&'a std::path::Path>,
    slow_frame16_flag: Option<&'a std::path::Path>,
    slow_eof_flag: Option<&'a std::path::Path>,
    eof_flag: Option<&'a std::path::Path>,
}

#[cfg(unix)]
fn shell_single_quote_opt(path: Option<&std::path::Path>) -> String {
    match path {
        Some(p) => format!("'{}'", p.to_string_lossy().replace('\'', "'\"'\"'")),
        None => "''".to_string(),
    }
}

#[cfg(unix)]
fn write_mock_ffmpeg_script_with_options(opts: MockFfmpegScriptOptions<'_>) {
    use std::os::unix::fs::PermissionsExt;
    let template = r#"#!/bin/sh
case " $* " in
  *" -encoders "*)
    printf "Encoders:\n V..... libx264              libx264 H.264\n"
    exit 0
    ;;
  *"imcodes_smoke_probe"*|*" -frames:v 1 "*)
    head -c 24576 >/dev/null 2>&1 || cat >/dev/null
    printf '\106\114\126\001\001\000\000\000\011\000\000\000\000'
    printf '\011\000\000\030\000\000\000\000\000\000\000\027\000\000\000\000\001\102\000\037\377\341\000\004\147\102\000\037\001\000\004\150\316\074\200\000\000\000\043'
    printf '\011\000\000\015\000\000\000\000\000\000\000\027\001\000\000\000\000\000\000\004\145\210\204\041\000\000\000\030'
    exit 0
    ;;
esac
export MOCK_PID_FILE=__PID_FILE__
export MOCK_FEED_LOG=__FEED_LOG__
export MOCK_STALL_FLAG=__STALL_FLAG__
export MOCK_SWALLOW_FLAG=__SWALLOW_FLAG__
export MOCK_CRASH_FLAG=__CRASH_FLAG__
export MOCK_DELAY_FLAG=__DELAY_FLAG__
export MOCK_SLOW_FRAME16_FLAG=__SLOW_FRAME16_FLAG__
export MOCK_SLOW_EOF_FLAG=__SLOW_EOF_FLAG__
export MOCK_EOF_FLAG=__EOF_FLAG__
if [ -n "$MOCK_PID_FILE" ]; then
  echo "$$" > "$MOCK_PID_FILE"
fi
if [ -n "$MOCK_STALL_FLAG" ] && [ -f "$MOCK_STALL_FLAG" ]; then
  exec sleep 30
fi
if command -v python3 >/dev/null 2>&1; then
  exec python3 -c '
import os, sys, time

feed_log = os.environ["MOCK_FEED_LOG"]
stall_flag = os.environ.get("MOCK_STALL_FLAG") or ""
swallow_flag = os.environ.get("MOCK_SWALLOW_FLAG") or ""
crash_flag = os.environ.get("MOCK_CRASH_FLAG") or ""
delay_flag = os.environ.get("MOCK_DELAY_FLAG") or ""
slow_frame16_flag = os.environ.get("MOCK_SLOW_FRAME16_FLAG") or ""
slow_eof_flag = os.environ.get("MOCK_SLOW_EOF_FLAG") or ""
eof_flag = os.environ.get("MOCK_EOF_FLAG") or ""

FLV_INIT = (
    b"\x46\x4c\x56\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00"
    b"\x09\x00\x00\x18\x00\x00\x00\x00\x00\x00\x00\x17\x00\x00\x00\x00\x01\x42\x00\x1f\xff\xe1\x00\x04\x67\x42\x00\x1f\x01\x00\x04\x68\xce\x3c\x80\x00\x00\x00\x23"
    b"\x09\x00\x00\x0d\x00\x00\x00\x00\x00\x00\x00\x17\x01\x00\x00\x00\x00\x00\x00\x04\x65\x88\x84\x21\x00\x00\x00\x18"
)
FLV_DELTA = b"\x09\x00\x00\x0d\x00\x00\x00\x00\x00\x00\x00\x27\x01\x00\x00\x00\x00\x00\x00\x04\x41\x9a\x22\x11\x00\x00\x00\x18"

def read_exact(stream, total):
    remaining = total
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            return False
        remaining -= len(chunk)
    return True

stdin = sys.stdin.buffer
stdout = sys.stdout.buffer
idx = 0
while True:
    line = stdin.readline()
    if not line:
        break
    clean = line.rstrip(b"\r\n")
    if clean.lower().startswith(b"content-length:"):
        try:
            length = int(clean.split(b":", 1)[1].strip())
        except ValueError:
            break
        blank = stdin.readline()
        if not blank:
            break
        if not read_exact(stdin, length + 2):
            break
        idx += 1
        if idx == 16 and slow_frame16_flag and os.path.exists(slow_frame16_flag):
            time.sleep(0.28)
        with open(feed_log, "a") as fl:
            fl.write("frame\n")
            fl.flush()
        if swallow_flag and os.path.exists(swallow_flag):
            continue
        if delay_flag and os.path.exists(delay_flag):
            time.sleep(0.15)
        try:
            if idx == 1:
                stdout.write(FLV_INIT)
                stdout.flush()
            elif crash_flag and os.path.exists(crash_flag):
                sys.exit(1)
            elif not (stall_flag and os.path.exists(stall_flag)):
                stdout.write(FLV_DELTA)
                stdout.flush()
        except BrokenPipeError:
            sys.exit(0)

if slow_eof_flag and os.path.exists(slow_eof_flag):
    if eof_flag:
        open(eof_flag, "a").close()
    time.sleep(0.35)
sys.exit(0)
'
fi
cr=$(printf '\r')
idx=0
while IFS= read -r line; do
  clean=${line%"$cr"}
  case "$clean" in
    Content-Length:*)
      len=${clean#Content-Length:}
      while :; do
        case "$len" in
          ' '*|'	'*) len=${len#?} ;;
          *) break ;;
        esac
      done
      case "$len" in
        ''|*[!0-9]*) break ;;
      esac
      IFS= read -r _blank || break
      want=$((len + 2))
      dd_out=$(LC_ALL=C dd bs=1 count="$want" 2>&1 >/dev/null) || break
      case "$dd_out" in
        "${want}+0 records in"*) ;;
        *) break ;;
      esac
      idx=$((idx + 1))
      if [ "$idx" -eq 16 ] && [ -n "$MOCK_SLOW_FRAME16_FLAG" ] && [ -f "$MOCK_SLOW_FRAME16_FLAG" ]; then
        sleep 0.28
      fi
      printf 'frame\n' >> "$MOCK_FEED_LOG"
      if [ -n "$MOCK_SWALLOW_FLAG" ] && [ -f "$MOCK_SWALLOW_FLAG" ]; then
        continue
      fi
      if [ -n "$MOCK_DELAY_FLAG" ] && [ -f "$MOCK_DELAY_FLAG" ]; then
        sleep 0.15
      fi
      if [ "$idx" -eq 1 ]; then
        printf '\106\114\126\001\001\000\000\000\011\000\000\000\000'
        printf '\011\000\000\030\000\000\000\000\000\000\000\027\000\000\000\000\001\102\000\037\377\341\000\004\147\102\000\037\001\000\004\150\316\074\200\000\000\000\043'
        printf '\011\000\000\015\000\000\000\000\000\000\000\027\001\000\000\000\000\000\000\004\145\210\204\041\000\000\000\030'
      elif [ -n "$MOCK_CRASH_FLAG" ] && [ -f "$MOCK_CRASH_FLAG" ]; then
        exit 1
      elif [ -z "$MOCK_STALL_FLAG" ] || [ ! -f "$MOCK_STALL_FLAG" ]; then
        printf '\011\000\000\015\000\000\000\000\000\000\000\047\001\000\000\000\000\000\000\004\101\232\042\021\000\000\000\030'
      fi
      ;;
  esac
done
if [ -n "$MOCK_SLOW_EOF_FLAG" ] && [ -f "$MOCK_SLOW_EOF_FLAG" ]; then
  if [ -n "$MOCK_EOF_FLAG" ]; then
    touch "$MOCK_EOF_FLAG"
  fi
  sleep 0.35
fi
exit 0
"#;
    let script = template
        .replace("__PID_FILE__", &shell_single_quote_opt(opts.pid_file))
        .replace("__FEED_LOG__", &shell_single_quote_opt(Some(opts.feed_log)))
        .replace("__STALL_FLAG__", &shell_single_quote_opt(opts.stall_flag))
        .replace("__SWALLOW_FLAG__", &shell_single_quote_opt(Some(opts.swallow_flag)))
        .replace("__CRASH_FLAG__", &shell_single_quote_opt(opts.crash_flag))
        .replace("__DELAY_FLAG__", &shell_single_quote_opt(opts.delay_flag))
        .replace("__SLOW_FRAME16_FLAG__", &shell_single_quote_opt(opts.slow_frame16_flag))
        .replace("__SLOW_EOF_FLAG__", &shell_single_quote_opt(opts.slow_eof_flag))
        .replace("__EOF_FLAG__", &shell_single_quote_opt(opts.eof_flag));
    std::fs::write(opts.path, script).unwrap();
    std::fs::set_permissions(opts.path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

#[cfg(unix)]
fn write_mock_ffmpeg_script(
    path: &std::path::Path,
    pid_file: &std::path::Path,
    feed_log: &std::path::Path,
    stall_flag: &std::path::Path,
    swallow_flag: &std::path::Path,
    crash_flag: &std::path::Path,
    delay_flag: &std::path::Path,
) {
    write_mock_ffmpeg_script_with_options(MockFfmpegScriptOptions {
        path,
        pid_file: Some(pid_file),
        feed_log,
        stall_flag: Some(stall_flag),
        swallow_flag,
        crash_flag: Some(crash_flag),
        delay_flag: Some(delay_flag),
        slow_frame16_flag: None,
        slow_eof_flag: None,
        eof_flag: None,
    });
}

#[cfg(unix)]
struct GatedSequenceMockDriver {
    inner: SequenceMockDriver,
    feed_log: std::path::PathBuf,
    gate_at_count: usize,
    gate_timeout: Duration,
}

#[cfg(unix)]
impl driver::KvmDriver for GatedSequenceMockDriver {
    fn driver_id(&self) -> &'static str { self.inner.driver_id() }
    fn backend_id(&self) -> String { self.inner.backend_id() }
    fn has_explicit_configuration(&self) -> bool { self.inner.has_explicit_configuration() }
    fn probe(&self) -> futures_util::future::BoxFuture<'_, driver::KvmProbeResult> {
        self.inner.probe()
    }
    fn snapshot(&self) -> futures_util::future::BoxFuture<'_, Result<driver::KvmCapturedFrame, KvmError>> {
        self.inner.snapshot()
    }
    fn start_stream(
        &self,
        frame_tx: mpsc::Sender<Result<driver::KvmCapturedFrame, KvmError>>,
        mut stop_rx: watch::Receiver<bool>,
    ) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
        let frames = self.inner.frames.clone();
        let interval = self.inner.frame_interval;
        let feed_log = self.feed_log.clone();
        let gate_at_count = self.gate_at_count;
        let gate_timeout = self.gate_timeout;
        Box::pin(async move {
            let mut sent = 0usize;
            let mut idx = 0usize;
            while !*stop_rx.borrow() {
                if sent == gate_at_count {
                    // Wait for mock ffmpeg to finish logging the 16th frame before pushing the 17th
                    // capture that triggers in-flight cap -> proc.shutdown().
                    let wait_deadline = tokio::time::Instant::now() + gate_timeout;
                    while !*stop_rx.borrow() && tokio::time::Instant::now() < wait_deadline {
                        let count = std::fs::read_to_string(&feed_log)
                            .map(|s| s.lines().count())
                            .unwrap_or(0);
                        if count >= gate_at_count {
                            break;
                        }
                        tokio::select! {
                            _ = stop_rx.changed() => break,
                            _ = tokio::time::sleep(Duration::from_millis(5)) => {}
                        }
                    }
                    if *stop_rx.borrow() {
                        break;
                    }
                }
                let (f, w, h) = &frames[idx % frames.len()];
                idx += 1;
                if frame_tx.send(Ok(driver::KvmCapturedFrame {
                    jpeg_bytes: f.clone(),
                    width: Some(*w),
                    height: Some(*h),
                })).await.is_err() {
                    break;
                }
                sent += 1;
                tokio::select! {
                    _ = stop_rx.changed() => break,
                    _ = tokio::time::sleep(interval) => {}
                }
            }
            Ok(())
        })
    }
    fn send_hid(&self, cmd: driver::KvmHidCommand) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
        self.inner.send_hid(cmd)
    }
    fn msd(&self, req: driver::KvmMsdRequest) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
        self.inner.msd(req)
    }
    fn atx(&self, req: String) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
        self.inner.atx(req)
    }
}

struct SequenceMockDriver {
    frames: Vec<(Vec<u8>, u32, u32)>,
    latest_raw: Vec<u8>,
    frame_interval: Duration,
    repeat_tail: bool,
    fail_stream: Arc<std::sync::atomic::AtomicBool>,
    hid_count: Arc<std::sync::atomic::AtomicUsize>,
}

impl driver::KvmDriver for SequenceMockDriver {
    fn driver_id(&self) -> &'static str { "mock" }
    fn backend_id(&self) -> String { "onekvm".to_string() }
    fn has_explicit_configuration(&self) -> bool { true }
    fn probe(&self) -> futures_util::future::BoxFuture<'_, driver::KvmProbeResult> {
        Box::pin(async {
            driver::KvmProbeResult {
                available: true,
                backend: Some("onekvm".to_string()),
                video_mjpeg: true,
                hid: true,
                ..Default::default()
            }
        })
    }
    fn snapshot(&self) -> futures_util::future::BoxFuture<'_, Result<driver::KvmCapturedFrame, KvmError>> {
        let jpg = self.latest_raw.clone();
        let (w, h) = video::parse_jpeg_dimensions(&jpg).unwrap_or((1920, 1080));
        Box::pin(async move {
            Ok(driver::KvmCapturedFrame { jpeg_bytes: jpg, width: Some(w), height: Some(h) })
        })
    }
    fn start_stream(
        &self,
        frame_tx: mpsc::Sender<Result<driver::KvmCapturedFrame, KvmError>>,
        mut stop_rx: watch::Receiver<bool>,
    ) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
        let frames = self.frames.clone();
        let interval = self.frame_interval;
        let repeat_tail = self.repeat_tail;
        let fail_stream = Arc::clone(&self.fail_stream);
        Box::pin(async move {
            if fail_stream.load(std::sync::atomic::Ordering::Acquire) {
                return Err(KvmError::new(KVM_ERROR_STREAMER_UNAVAILABLE, "forced outage"));
            }
            for (f, w, h) in &frames {
                if *stop_rx.borrow() { break; }
                let _ = frame_tx.send(Ok(driver::KvmCapturedFrame {
                    jpeg_bytes: f.clone(),
                    width: Some(*w),
                    height: Some(*h),
                })).await;
                tokio::time::sleep(interval).await;
            }
            if repeat_tail {
                let mut idx = 0usize;
                while !*stop_rx.borrow() {
                    let (f, w, h) = &frames[idx % frames.len()];
                    idx += 1;
                    if frame_tx.send(Ok(driver::KvmCapturedFrame {
                        jpeg_bytes: f.clone(),
                        width: Some(*w),
                        height: Some(*h),
                    })).await.is_err() {
                        break;
                    }
                    tokio::time::sleep(interval).await;
                }
            } else {
                while !*stop_rx.borrow() {
                    if stop_rx.changed().await.is_err() { break; }
                }
            }
            Ok(())
        })
    }
    fn send_hid(&self, _: driver::KvmHidCommand) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
        let c = Arc::clone(&self.hid_count);
        Box::pin(async move {
            c.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            Ok(())
        })
    }
    fn msd(&self, _: driver::KvmMsdRequest) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
        Box::pin(async { Ok(json!({})) })
    }
    fn atx(&self, _: String) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
        Box::pin(async { Ok(json!({})) })
    }
}

#[test]
fn flv_h264_demuxer_reconstructs_split_idr_and_multislice_across_read_pauses() {
    use super::encoder::FlvH264Demuxer;

    let mut flv = Vec::new();
    // FLV header (9 bytes) + PrevTagSize0 (4 bytes)
    flv.extend_from_slice(&[b'F', b'L', b'V', 0x01, 0x01, 0, 0, 0, 9, 0, 0, 0, 0]);

    let sps = [0x67u8, 0x42, 0x00, 0x1F];
    let pps = [0x68u8, 0xCE, 0x3C, 0x80];
    // AVCDecoderConfigurationRecord
    let mut seq_body = vec![0x17, 0x00, 0x00, 0x00, 0x00];
    seq_body.extend_from_slice(&[0x01, 0x42, 0x00, 0x1F, 0xFF, 0xE1]);
    seq_body.extend_from_slice(&(sps.len() as u16).to_be_bytes());
    seq_body.extend_from_slice(&sps);
    seq_body.push(0x01);
    seq_body.extend_from_slice(&(pps.len() as u16).to_be_bytes());
    seq_body.extend_from_slice(&pps);

    let push_flv_tag = |out: &mut Vec<u8>, body: &[u8]| {
        let sz = body.len() as u32;
        out.push(0x09); // video tag
        out.extend_from_slice(&sz.to_be_bytes()[1..4]);
        out.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0]);
        out.extend_from_slice(body);
        out.extend_from_slice(&(11 + sz).to_be_bytes());
    };

    push_flv_tag(&mut flv, &seq_body);

    // IDR tag containing two slices (must emit ONE complete AU with prepended SPS+PPS)
    let idr_s1 = [0x65u8, 0x88, 0x84, 0x21, 0xAA, 0xBB];
    let idr_s2 = [0x65u8, 0x02, 0x11, 0x22, 0xCC, 0xDD];
    let mut idr_body = vec![0x17, 0x01, 0x00, 0x00, 0x00];
    idr_body.extend_from_slice(&(idr_s1.len() as u32).to_be_bytes());
    idr_body.extend_from_slice(&idr_s1);
    idr_body.extend_from_slice(&(idr_s2.len() as u32).to_be_bytes());
    idr_body.extend_from_slice(&idr_s2);
    push_flv_tag(&mut flv, &idr_body);

    // Multi-slice P-frame tag
    let p_s1 = [0x41u8, 0x9A, 0x22, 0x11];
    let p_s2 = [0x41u8, 0x02, 0x33, 0x44];
    let mut p_body = vec![0x27, 0x01, 0x00, 0x00, 0x00];
    p_body.extend_from_slice(&(p_s1.len() as u32).to_be_bytes());
    p_body.extend_from_slice(&p_s1);
    p_body.extend_from_slice(&(p_s2.len() as u32).to_be_bytes());
    p_body.extend_from_slice(&p_s2);
    push_flv_tag(&mut flv, &p_body);

    // Feed arbitrary tiny chunks simulating >20ms stdout read pauses mid-IDR and between slices
    let mut demuxer = FlvH264Demuxer::new();
    let mut aus = Vec::new();
    for chunk in flv.chunks(3) {
        aus.extend(demuxer.push_bytes(chunk).unwrap());
    }

    assert_eq!(aus.len(), 2, "must emit exactly 1 IDR AU and 1 P AU");
    assert!(aus[0].keyframe);
    assert!(!aus[1].keyframe);

    let mut expected_idr = Vec::new();
    for nal in [&sps[..], &pps[..], &idr_s1[..], &idr_s2[..]] {
        expected_idr.extend_from_slice(&[0, 0, 0, 1]);
        expected_idr.extend_from_slice(nal);
    }
    assert_eq!(aus[0].data, expected_idr);

    let mut expected_p = Vec::new();
    for nal in [&p_s1[..], &p_s2[..]] {
        expected_p.extend_from_slice(&[0, 0, 0, 1]);
        expected_p.extend_from_slice(nal);
    }
    assert_eq!(aus[1].data, expected_p);
}

#[cfg(unix)]
#[tokio::test]
async fn mock_ffmpeg_dedups_static_frames_slices_h264_and_reaps_children_on_stop_and_circuit_break() {
    let dir = std::env::temp_dir().join(format!("imcodes-kvm-mockffmpeg-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let mock_ffmpeg = dir.join("mock-ffmpeg");
    let feed_log = dir.join("feeds.log");
    let pid_file = dir.join("ffmpeg.pid");
    let stall_flag = dir.join("block.flag");
    let swallow_flag = dir.join("swallow.flag");
    let crash_flag = dir.join("crash.flag");
    let delay_flag = dir.join("delay.flag");
    write_mock_ffmpeg_script(
        &mock_ffmpeg,
        &pid_file,
        &feed_log,
        &stall_flag,
        &swallow_flag,
        &crash_flag,
        &delay_flag,
    );

    let f1 = minimal_jpeg_with_dimensions(1280, 1024);
    let mut f2 = f1.clone();
    f2.push(0x00);

    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(SequenceMockDriver {
            frames: vec![
                (f1.clone(), 1280, 1024),
                (f1.clone(), 1280, 1024),
                (f1.clone(), 1280, 1024),
                (f2.clone(), 1280, 1024),
            ],
            latest_raw: f1.clone(),
            frame_interval: Duration::from_millis(250),
            repeat_tail: false,
            fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        }),
        encoder::KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    plugin.video.set_host_profile_for_test(encoder::HostProfile {
        cpu_cores: 4,
        arch: "armv7".to_string(),
        mem_total_mib: Some(1024),
        mem_available_mib: Some(512),
    });

    let probed = plugin.probe_capabilities().await;
    assert!(probed.video_h264, "expected mock ffmpeg to enable video_h264");
    assert!(plugin.capabilities().contains(&KVM_CAPABILITY_VIDEO_H264.to_string()));

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    let q = plugin.frame_queue();

    // Also verify invalid maxWidth < 64 is rejected cleanly.
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "bad", "requestId": "r-bad", "maxWidth": 32 }),
        &out_tx,
        &auth_rx,
    );
    let err_st = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(err_st["error"], json!(KVM_ERROR_INVALID_REQUEST));

    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-h264", "requestId": "r1", "codec": "h264", "fps": 15 }),
        &out_tx,
        &auth_rx,
    );
    let st = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(st["codec"], json!(KVM_VIDEO_CODEC_H264));
    assert_eq!(st["encoder"], json!(KVM_ENCODER_BACKEND_FFMPEG_LIBX264));
    assert_eq!(st["performanceTier"], json!(KVM_PERFORMANCE_TIER_CONSTRAINED));
    assert_eq!(st["fps"], json!(5));

    let au1 = timeout(Duration::from_secs(3), q.pop()).await.unwrap().unwrap();
    assert_eq!(au1.mime_type.as_str(), KVM_FRAME_MIME_H264);
    assert_eq!(au1.keyframe, Some(true));
    // 5:4 1280x1024 constrained to <=1280x720 must scale both axes to 900x720!
    assert_eq!(au1.width, Some(900));
    assert_eq!(au1.height, Some(720));

    let au2 = timeout(Duration::from_secs(3), q.pop()).await.unwrap().unwrap();
    assert_eq!(au2.mime_type.as_str(), KVM_FRAME_MIME_H264);
    assert_eq!(au2.keyframe, Some(false));

    let feeds_raw = std::fs::read_to_string(&feed_log).unwrap();
    let feed_count = feeds_raw.lines().count();
    assert_eq!(feed_count, 2, "duplicate static frames must not be fed to ffmpeg: {feeds_raw:?}");

    // OCU screenshot returns full lossless JPEG untouched (f2 was latest 1280x1024 frame)
    let ocu = plugin.execute_ocu_tool(KVM_OCU_TOOL_SCREENSHOT, &serde_json::Map::new()).await;
    assert!(ocu.ok);
    assert_eq!(ocu.content[0]["mimeType"], json!("image/jpeg"));
    let shot_bytes = BASE64_STANDARD.decode(ocu.content[0]["data"].as_str().unwrap()).unwrap();
    assert_eq!(shot_bytes, f2);
    assert_eq!(parse_jpeg_dimensions(&shot_bytes), Some((1280, 1024)));

    let pid_str = std::fs::read_to_string(&pid_file).unwrap();
    let pid: libc::pid_t = pid_str.trim().parse().unwrap();

    plugin.dispatch_command(
        KVM_MSG_STOP,
        &json!({ "type": KVM_MSG_STOP, "viewerId": "v-h264", "requestId": "r2" }),
        &out_tx,
        &auth_rx,
    );
    let _stop_st = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(120)).await;
    let alive = unsafe { libc::kill(pid, 0) } == 0;
    assert!(!alive, "mock ffmpeg pid {pid} must not remain alive or zombie after stop");
    plugin.shutdown().await;

    // Low-memory (< 120 MiB) circuit breaker + state sync check (P0 #4)
    let _ = std::fs::remove_file(&pid_file);
    std::fs::write(&stall_flag, "1").unwrap();
    let plugin2 = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(SequenceMockDriver {
            frames: vec![(f1.clone(), 1280, 1024), (f2.clone(), 1280, 1024)],
            latest_raw: f1.clone(),
            frame_interval: Duration::from_millis(100),
            repeat_tail: true,
            fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        }),
        encoder::KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    plugin2.video.set_mem_available_probe_for_test(Arc::new(|| Some(64)));
    let _ = plugin2.probe_capabilities().await;
    let (out2_tx, mut out2_rx) = mpsc::unbounded_channel();
    plugin2.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-lowmem", "requestId": "r3", "codec": "h264", "fps": 5 }),
        &out2_tx,
        &auth_rx,
    );
    let mut saw_step_down = false;
    let mut saw_mjpeg_fallback = false;
    let cb_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < cb_deadline {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(500), out2_rx.recv()).await {
            if ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_H264)
                && ev.get("fps").and_then(|v| v.as_u64()).is_some_and(|fps| fps < 5)
            {
                saw_step_down = true;
            }
            if ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_MJPEG)
                && ev.get("encoder").and_then(|v| v.as_str())
                    == Some(KVM_ENCODER_BACKEND_MJPEG_PASSTHROUGH)
            {
                saw_mjpeg_fallback = true;
                break;
            }
        }
    }
    assert!(saw_step_down, "expected fps step-down before circuit breaker");
    assert!(saw_mjpeg_fallback, "low MemAvailable must trip circuit breaker to mjpeg_passthrough");

    // Passive Auto second viewer joining while circuit-broken MUST reply mjpeg / mjpeg_passthrough (never stale h264)
    plugin2.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-lowmem-2", "requestId": "r-after-cb", "codec": "auto", "fps": 5 }),
        &out2_tx,
        &auth_rx,
    );
    let mut re_st = None;
    let r_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < r_deadline {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(300), out2_rx.recv()).await {
            if ev.get("requestId").and_then(|v| v.as_str()) == Some("r-after-cb") {
                re_st = Some(ev);
                break;
            }
        }
    }
    let re_st = re_st.expect("expected kvm.state reply for second viewer after circuit break");
    assert_eq!(re_st["codec"], json!(KVM_VIDEO_CODEC_MJPEG));
    assert_eq!(re_st["encoder"], json!(KVM_ENCODER_BACKEND_MJPEG_PASSTHROUGH));

    if let Ok(pid2_str) = std::fs::read_to_string(&pid_file) {
        if let Ok(pid2) = pid2_str.trim().parse::<libc::pid_t>() {
            tokio::time::sleep(Duration::from_millis(120)).await;
            let alive2 = unsafe { libc::kill(pid2, 0) } == 0;
            assert!(!alive2, "blocked ffmpeg pid {pid2} must be reaped after circuit breaker");
        }
    }

    plugin2.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn real_ffmpeg_mpjpeg_flv_constrains_5_4_portrait_custom_and_emits_before_eof() {
    use super::encoder::{
        build_ffmpeg_args, compute_encoder_plan, resolve_ffmpeg_executable, DeviceProbeEnv,
        EncoderOutputEvent, FfmpegCapabilities, FfmpegEncoderProcess, HostProfile,
        KvmEncoderBackend, KvmVideoCodec,
    };

    let Some(ffmpeg_bin) = resolve_ffmpeg_executable(None) else {
        return;
    };

    let make_real_jpeg = |w: u32, h: u32, color: &str| -> Vec<u8> {
        let out = std::process::Command::new(&ffmpeg_bin)
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                &format!("color=c={color}:s={w}x{h}"),
                "-frames:v",
                "1",
                "-f",
                "image2pipe",
                "-vcodec",
                "mjpeg",
                "pipe:1",
            ])
            .output()
            .unwrap();
        assert!(out.status.success(), "ffmpeg jpeg gen failed: {}", String::from_utf8_lossy(&out.stderr));
        out.stdout
    };

    let probe_annexb_dims = |annex_b: &[u8]| -> (u32, u32) {
        let tmp = std::env::temp_dir().join(format!("imcodes-ffprobe-{}.h264", uuid::Uuid::new_v4()));
        std::fs::write(&tmp, annex_b).unwrap();
        let ffprobe = std::path::Path::new(&ffmpeg_bin)
            .with_file_name("ffprobe")
            .to_string_lossy()
            .to_string();
        let probe_bin = if std::path::Path::new(&ffprobe).exists() {
            ffprobe
        } else {
            "ffprobe".to_string()
        };
        let out = std::process::Command::new(probe_bin)
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=width,height",
                "-of",
                "csv=s=x:p=0",
                tmp.to_string_lossy().as_ref(),
            ])
            .output()
            .unwrap();
        let _ = std::fs::remove_file(&tmp);
        assert!(out.status.success(), "ffprobe failed: {}", String::from_utf8_lossy(&out.stderr));
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let (ws, hs) = text.split_once('x').expect("expected WxH");
        (ws.parse().unwrap(), hs.parse().unwrap())
    };

    let s805 = HostProfile {
        cpu_cores: 4,
        arch: "armv7".to_string(),
        mem_total_mib: Some(1024),
        mem_available_mib: Some(512),
    };
    let caps = FfmpegCapabilities {
        ffmpeg_bin: Some(ffmpeg_bin.clone()),
        selected_h264: Some(KvmEncoderBackend::FfmpegLibx264),
        available_h264_encoders: vec![KvmEncoderBackend::FfmpegLibx264],
        ..Default::default()
    };
    let _ = DeviceProbeEnv::default();

    // Case A: Constrained 5:4 1280x1024 + single static frame emits BEFORE Frame 2 or EOF!
    let plan_720 = compute_encoder_plan(&s805, &caps, Some(KvmVideoCodec::H264), 15, None, None, None, false);
    let mut proc = FfmpegEncoderProcess::spawn(&ffmpeg_bin, &build_ffmpeg_args(&plan_720)).unwrap();
    let j_5_4 = make_real_jpeg(1280, 1024, "red");
    proc.write_jpeg(&j_5_4, Some((1280, 1024)), Duration::from_secs(2)).await.unwrap();
    let ev1 = timeout(Duration::from_secs(4), proc.out_rx.recv()).await.unwrap().unwrap();
    let au1 = match ev1 {
        EncoderOutputEvent::AccessUnit { au, .. } => au,
        other => panic!("expected first static frame AU before EOF, got {other:?}"),
    };
    assert!(au1.keyframe);
    let (w1, h1) = probe_annexb_dims(&au1.data);
    assert!(w1 <= 1280 && h1 <= 720, "5:4 output must fit 1280x720: got {w1}x{h1}");
    assert_eq!((w1, h1), (900, 720));
    assert_eq!(au1.width, Some(w1));
    assert_eq!(au1.height, Some(h1));

    // Write 5 more changing frames and verify ALL 6 AUs arrive BEFORE closing stdin!
    for color in ["green", "blue", "yellow", "cyan", "magenta"] {
        let j = make_real_jpeg(1280, 1024, color);
        proc.write_jpeg(&j, Some((1280, 1024)), Duration::from_secs(2)).await.unwrap();
        let ev = timeout(Duration::from_secs(4), proc.out_rx.recv()).await.unwrap().unwrap();
        match ev {
            EncoderOutputEvent::AccessUnit { au, .. } => {
                assert_eq!((au.width, au.height), (Some(900), Some(720)));
            }
            other => panic!("expected live AU before EOF, got {other:?}"),
        }
    }
    proc.shutdown().await;

    // Case B: Portrait 720x1280 constrained to 1280x720 -> height <= 720!
    let mut proc_port = FfmpegEncoderProcess::spawn(&ffmpeg_bin, &build_ffmpeg_args(&plan_720)).unwrap();
    let j_port = make_real_jpeg(720, 1280, "blue");
    proc_port.write_jpeg(&j_port, Some((720, 1280)), Duration::from_secs(2)).await.unwrap();
    let ev_p = timeout(Duration::from_secs(4), proc_port.out_rx.recv()).await.unwrap().unwrap();
    let au_p = match ev_p {
        EncoderOutputEvent::AccessUnit { au, .. } => au,
        other => panic!("expected portrait AU, got {other:?}"),
    };
    let (wp, hp) = probe_annexb_dims(&au_p.data);
    assert!(wp <= 1280 && hp <= 720, "portrait output must fit 1280x720: got {wp}x{hp}");
    assert_eq!((wp, hp), (404, 720));
    assert_eq!((au_p.width, au_p.height), (Some(wp), Some(hp)));
    proc_port.shutdown().await;

    // Case C: Custom small cap 320x240 from 640x480
    let plan_custom = compute_encoder_plan(&s805, &caps, Some(KvmVideoCodec::H264), 15, Some(320), Some(240), None, false);
    let mut proc_c = FfmpegEncoderProcess::spawn(&ffmpeg_bin, &build_ffmpeg_args(&plan_custom)).unwrap();
    let j_c = make_real_jpeg(640, 480, "white");
    proc_c.write_jpeg(&j_c, Some((640, 480)), Duration::from_secs(2)).await.unwrap();
    let ev_c = timeout(Duration::from_secs(4), proc_c.out_rx.recv()).await.unwrap().unwrap();
    let au_c = match ev_c {
        EncoderOutputEvent::AccessUnit { au, .. } => au,
        other => panic!("expected custom capped AU, got {other:?}"),
    };
    let (wc, hc) = probe_annexb_dims(&au_c.data);
    assert!(wc <= 320 && hc <= 240, "custom output must fit 320x240: got {wc}x{hc}");
    assert_eq!((wc, hc), (320, 240));
    assert_eq!((au_c.width, au_c.height), (Some(wc), Some(hc)));
    proc_c.shutdown().await;

    // Case D: 1366x768 laptop ratio capped to 1280x720 -> SPS & ffprobe both say 1280x720 (no 718 rounding skew!)
    let mut proc_1366 = FfmpegEncoderProcess::spawn(&ffmpeg_bin, &build_ffmpeg_args(&plan_720)).unwrap();
    let mut stream_1366 = Vec::new();
    for color in ["red", "green", "blue", "yellow", "cyan", "magenta"] {
        let j_1366 = make_real_jpeg(1366, 768, color);
        proc_1366.write_jpeg(&j_1366, Some((1366, 768)), Duration::from_secs(2)).await.unwrap();
        let ev = timeout(Duration::from_secs(4), proc_1366.out_rx.recv()).await.unwrap().unwrap();
        let au = match ev {
            EncoderOutputEvent::AccessUnit { au, .. } => au,
            other => panic!("expected 1366x768 AU, got {other:?}"),
        };
        stream_1366.extend_from_slice(&au.data);
        let (wf, hf) = probe_annexb_dims(&stream_1366);
        assert_eq!((wf, hf), (1280, 720), "ffprobe output for 1366x768 must be 1280x720");
        assert_eq!((au.width, au.height), (Some(wf), Some(hf)), "AU metadata must match actual ffprobe dims");
    }
    proc_1366.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn h264_queue_purge_late_joiner_snapshot_async_au_drop_cleanup_and_30fps_watchdog() {
    let dir = std::env::temp_dir().join(format!("imcodes-kvm-rework-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let mock_ffmpeg = dir.join("mock-ffmpeg");
    let feed_log = dir.join("feeds.log");
    let pid_file = dir.join("ffmpeg.pid");
    let stall_flag = dir.join("stall.flag");
    let swallow_flag = dir.join("swallow.flag");
    let crash_flag = dir.join("crash.flag");
    let delay_flag = dir.join("delay.flag");
    write_mock_ffmpeg_script(
        &mock_ffmpeg,
        &pid_file,
        &feed_log,
        &stall_flag,
        &swallow_flag,
        &crash_flag,
        &delay_flag,
    );

    let f1 = minimal_jpeg_with_dimensions(1280, 720);
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. P0 #4b + #5a: Legacy viewer switch purges queued H.264 IDR; late-joining H.264 viewer on static screen gets decodable frame!
    {
        let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
            Arc::new(SequenceMockDriver {
                frames: vec![(f1.clone(), 1280, 720)],
                latest_raw: f1.clone(),
                frame_interval: Duration::from_millis(200),
                repeat_tail: false,
                fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            }),
            encoder::KvmEncoderOptions {
                ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
                allow_constrained_1080p: false,
            },
        ));
        let _ = plugin.probe_capabilities().await;
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let q = plugin.frame_queue();

        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": "v1", "requestId": "s1", "codec": "h264", "fps": 5 }),
            &out_tx,
            &auth_rx,
        );
        let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
        // Wait for IDR AU to enqueue (do NOT pop it yet — we want to test queue purge & GOP cache!)
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while q.len() == 0 && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(q.len() >= 1, "expected H.264 IDR in queue");
        // Drain v1's IDR so queue is empty on static screen, then join v2!
        let first_au = q.pop().await.unwrap();
        assert_eq!(first_au.mime_type.as_str(), KVM_FRAME_MIME_H264);
        assert_eq!(first_au.keyframe, Some(true));

        // Second H.264 viewer joins while screen is completely static: must get immediate cached IDR!
        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": "v2", "requestId": "s2", "codec": "h264", "fps": 5 }),
            &out_tx,
            &auth_rx,
        );
        let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
        let late_au = timeout(Duration::from_secs(1), q.pop()).await.unwrap().unwrap();
        assert_eq!(late_au.mime_type.as_str(), KVM_FRAME_MIME_H264);
        assert_eq!(late_au.keyframe, Some(true));

        // Push one more H.264 frame into queue via v3 joining, then WITHOUT draining queue switch to legacy viewer (codec: None)
        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": "v3", "requestId": "s3", "codec": "h264", "fps": 5 }),
            &out_tx,
            &auth_rx,
        );
        let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
        assert!(q.len() >= 1);

        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": "legacy", "requestId": "s-legacy" }),
            &out_tx,
            &auth_rx,
        );
        let leg_st = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(leg_st["codec"], json!(KVM_VIDEO_CODEC_MJPEG));
        let next_frame = timeout(Duration::from_secs(2), q.pop()).await.unwrap().unwrap();
        assert_eq!(
            next_frame.mime_type.as_str(),
            KVM_FRAME_MIME_JPEG,
            "stale H.264 IDR must be purged before legacy viewer receives any frame"
        );
        plugin.shutdown().await;
    }

    // 2. P0 #5b + #5c: Snapshot fallback async H.264 AU emission + reconnect recovery clears last_fed_hash
    {
        std::fs::write(&delay_flag, "1").unwrap();
        let fail_stream = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
            Arc::new(SequenceMockDriver {
                frames: vec![(f1.clone(), 1280, 720)],
                latest_raw: f1.clone(),
                frame_interval: Duration::from_millis(200),
                repeat_tail: false,
                fail_stream: Arc::clone(&fail_stream),
                hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            }),
            encoder::KvmEncoderOptions {
                ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
                allow_constrained_1080p: false,
            },
        ));
        plugin
            .video
            .set_stream_timings_for_test(Duration::from_millis(200), Duration::from_millis(250), Duration::from_millis(400));
        let _ = plugin.probe_capabilities().await;
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let q = plugin.frame_queue();

        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": "v-snap", "requestId": "rs1", "codec": "h264", "fps": 5 }),
            &out_tx,
            &auth_rx,
        );
        let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
        // Delayed AU (150ms) during snapshot fallback MUST arrive asynchronously instead of being lost at end of window
        let snap_au = timeout(Duration::from_secs(3), q.pop()).await.unwrap().unwrap();
        assert_eq!(snap_au.mime_type.as_str(), KVM_FRAME_MIME_H264);
        assert_eq!(snap_au.keyframe, Some(true));

        // Now allow stream reconnect with the SAME f1 frame: last_fed_hash must be cleared so reconnect emits fresh IDR!
        let _ = std::fs::remove_file(&delay_flag);
        fail_stream.store(false, std::sync::atomic::Ordering::Release);
        let re_au = timeout(Duration::from_secs(3), q.pop()).await.unwrap().unwrap();
        assert_eq!(re_au.mime_type.as_str(), KVM_FRAME_MIME_H264);
        assert_eq!(re_au.keyframe, Some(true));
        plugin.shutdown().await;
    }

    // 3. P0 #6: Directly dropping KvmPlugin / KvmVideoController without calling stop/shutdown stops loop & reaps ffmpeg!
    {
        let _ = std::fs::remove_file(&pid_file);
        let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
            Arc::new(SequenceMockDriver {
                frames: vec![(f1.clone(), 1280, 720)],
                latest_raw: f1.clone(),
                frame_interval: Duration::from_millis(100),
                repeat_tail: true,
                fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            }),
            encoder::KvmEncoderOptions {
                ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
                allow_constrained_1080p: false,
            },
        ));
        let _ = plugin.probe_capabilities().await;
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let q = plugin.frame_queue();
        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": "v-drop", "requestId": "rd", "codec": "h264", "fps": 5 }),
            &out_tx,
            &auth_rx,
        );
        let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
        let _ = timeout(Duration::from_secs(2), q.pop()).await.unwrap().unwrap();
        let pid: libc::pid_t = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        assert_eq!(unsafe { libc::kill(pid, 0) }, 0, "mock ffmpeg must be running before drop");

        drop(plugin);
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_ne!(unsafe { libc::kill(pid, 0) }, 0, "dropping controller without stop/shutdown must stop loop & reap ffmpeg pid {pid}");
    }

    // 4. P0 #7: True 30fps (injected HW caps -> 30fps) continuous stdin read + swallow trips 16-in-flight cap BEFORE 1.5s!
    {
        let _ = std::fs::remove_file(&stall_flag);
        let _ = std::fs::remove_file(&feed_log);
        std::fs::write(&swallow_flag, "1").unwrap();
        let mut f_alt = f1.clone();
        f_alt.push(0x01);
        let hid_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
            Arc::new(GatedSequenceMockDriver {
                inner: SequenceMockDriver {
                    frames: vec![(f1.clone(), 1280, 720), (f_alt.clone(), 1280, 720)],
                    latest_raw: f1.clone(),
                    frame_interval: Duration::from_millis(35),
                    repeat_tail: true,
                    fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                    hid_count: Arc::clone(&hid_count),
                },
                feed_log: feed_log.clone(),
                gate_at_count: encoder::MAX_IN_FLIGHT_ENCODE_FRAMES,
                gate_timeout: Duration::from_millis(750),
            }),
            encoder::KvmEncoderOptions {
                ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
                allow_constrained_1080p: false,
            },
        ));
        plugin.video.set_host_profile_for_test(encoder::HostProfile {
            cpu_cores: 8,
            arch: "x64".to_string(),
            mem_total_mib: Some(8192),
            mem_available_mib: Some(4096),
        });
        plugin.video.set_encoder_caps_for_test(encoder::FfmpegCapabilities {
            ffmpeg_bin: Some(mock_ffmpeg.to_string_lossy().to_string()),
            selected_h264: Some(encoder::KvmEncoderBackend::FfmpegVaapi),
            available_h264_encoders: vec![encoder::KvmEncoderBackend::FfmpegVaapi],
            vaapi_device: Some("/dev/dri/renderD128".to_string()),
            ..Default::default()
        });
        plugin.video.set_mem_available_probe_for_test(Arc::new(|| Some(4096)));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let q = plugin.frame_queue();

        let started_at = std::time::Instant::now();
        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": "v-30fps", "requestId": "rw1", "codec": "h264", "fps": 30 }),
            &out_tx,
            &auth_rx,
        );
        let init_st = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(init_st["fps"], json!(30), "30fps test must actually negotiate 30fps");
        assert_eq!(init_st["codec"], json!(KVM_VIDEO_CODEC_H264));

        let mut fb_msg: Option<Value> = None;
        let deadline = tokio::time::Instant::now() + Duration::from_millis(1_450);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Some(ev)) = timeout(Duration::from_millis(200), out_rx.recv()).await {
                if ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_MJPEG) {
                    fb_msg = Some(ev);
                    break;
                }
            }
        }
        let elapsed = started_at.elapsed();
        let fb_msg = fb_msg.expect("30fps continuous-swallow must trip 16-in-flight cap BEFORE 1.45s stall deadline");
        assert!(
            elapsed < Duration::from_millis(1_450),
            "expected in-flight cap fallback before 1.5s wall-clock deadline, took {:?}",
            elapsed
        );
        assert!(
            fb_msg["message"].as_str().unwrap_or("").contains("stalled"),
            "expected stall reason, got {fb_msg}"
        );
        let feeds_raw = std::fs::read_to_string(&feed_log).unwrap();
        assert_eq!(
            feeds_raw.lines().count(),
            encoder::MAX_IN_FLIGHT_ENCODE_FRAMES,
            "mock ffmpeg must have read all 16 distinct frames before circuit-breaker cap tripped"
        );
        let jpeg_after = timeout(Duration::from_secs(2), q.pop()).await.unwrap().unwrap();
        assert_eq!(jpeg_after.mime_type.as_str(), KVM_FRAME_MIME_JPEG);
        plugin.dispatch_command(
            KVM_MSG_HID,
            &json!({ "type": KVM_MSG_HID, "event": KVM_HID_EVENT_KEY, "key": "Enter", "state": "click" }),
            &out_tx,
            &auth_rx,
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(hid_count.load(std::sync::atomic::Ordering::Acquire) >= 1, "HID must remain functional after watchdog fallback");
        plugin.shutdown().await;
        let _ = std::fs::remove_file(&swallow_flag);
    }

    // Blocked pipe > 256 KiB write_timeout test (normal memory 4096 MiB)
    {
        std::fs::write(&stall_flag, "1").unwrap();
        let _ = std::fs::remove_file(&pid_file);
        let mut huge_jpg = minimal_jpeg_with_dimensions(1280, 720);
        huge_jpg.resize(256 * 1024, 0xAA);
        let hid_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
            Arc::new(SequenceMockDriver {
                frames: vec![(huge_jpg.clone(), 1280, 720)],
                latest_raw: huge_jpg.clone(),
                frame_interval: Duration::from_millis(50),
                repeat_tail: false,
                fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                hid_count: Arc::clone(&hid_count),
            }),
            encoder::KvmEncoderOptions {
                ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
                allow_constrained_1080p: false,
            },
        ));
        plugin.video.set_mem_available_probe_for_test(Arc::new(|| Some(4096)));
        plugin.video.set_write_timeout_for_test(Duration::from_millis(120));
        let _ = plugin.probe_capabilities().await;
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let q = plugin.frame_queue();

        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": "v-wt", "requestId": "rwt", "codec": "h264", "fps": 5 }),
            &out_tx,
            &auth_rx,
        );
        let mut saw_timeout_fb = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Some(ev)) = timeout(Duration::from_millis(300), out_rx.recv()).await {
                if ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_MJPEG) {
                    saw_timeout_fb = true;
                    break;
                }
            }
        }
        assert!(saw_timeout_fb, "blocked >256KiB stdin pipe must trip write_timeout circuit breaker");
        let jpeg_after = timeout(Duration::from_secs(2), q.pop()).await.unwrap().unwrap();
        assert_eq!(jpeg_after.mime_type.as_str(), KVM_FRAME_MIME_JPEG);
        if let Ok(pid_str) = std::fs::read_to_string(&pid_file) {
            if let Ok(pid) = pid_str.trim().parse::<libc::pid_t>() {
                tokio::time::sleep(Duration::from_millis(120)).await;
                assert_ne!(unsafe { libc::kill(pid, 0) }, 0, "blocked-stdin child pid {pid} must be reaped");
            }
        }
        plugin.shutdown().await;
    }

    // Crash exit fallback test
    {
        let _ = std::fs::remove_file(&stall_flag);
        std::fs::write(&crash_flag, "1").unwrap();
        let mut f_alt = f1.clone();
        f_alt.push(0x02);
        let hid_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
            Arc::new(SequenceMockDriver {
                frames: vec![(f1.clone(), 1280, 720), (f_alt, 1280, 720)],
                latest_raw: f1.clone(),
                frame_interval: Duration::from_millis(250),
                repeat_tail: true,
                fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                hid_count: Arc::clone(&hid_count),
            }),
            encoder::KvmEncoderOptions {
                ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
                allow_constrained_1080p: false,
            },
        ));
        plugin.video.set_mem_available_probe_for_test(Arc::new(|| Some(4096)));
        let _ = plugin.probe_capabilities().await;
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let q = plugin.frame_queue();
        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": "v-crash", "requestId": "rcr", "codec": "h264", "fps": 5 }),
            &out_tx,
            &auth_rx,
        );
        let mut saw_crash_fb = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Some(ev)) = timeout(Duration::from_millis(300), out_rx.recv()).await {
                if ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_MJPEG) {
                    saw_crash_fb = true;
                    break;
                }
            }
        }
        assert!(saw_crash_fb, "unexpected ffmpeg crash must trip fallback to mjpeg_passthrough");
        // Verify stream recovers emitting JPEG frames after ffmpeg crash
        let mut saw_jpeg = false;
        let j_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while tokio::time::Instant::now() < j_deadline {
            if let Ok(Some(fr)) = timeout(Duration::from_millis(400), q.pop()).await {
                if fr.mime_type.as_str() == KVM_FRAME_MIME_JPEG {
                    saw_jpeg = true;
                    break;
                }
            }
        }
        assert!(saw_jpeg, "stream must continue emitting JPEG frames after ffmpeg crash fallback");
        plugin.dispatch_command(
            KVM_MSG_HID,
            &json!({ "type": KVM_MSG_HID, "event": KVM_HID_EVENT_KEY, "key": "Space", "state": "click" }),
            &out_tx,
            &auth_rx,
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(hid_count.load(std::sync::atomic::Ordering::Acquire) >= 1, "HID must keep working after ffmpeg crash");
        plugin.shutdown().await;
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn h264_encoded_frame_dimensions_match_sps_and_isolate_rate_limited_resolutions() {
    use super::encoder::resolve_ffmpeg_executable;

    let Some(ffmpeg_bin) = resolve_ffmpeg_executable(None) else {
        return;
    };
    let make_real_jpeg = |w: u32, h: u32, color: &str| -> Vec<u8> {
        let out = std::process::Command::new(&ffmpeg_bin)
            .args([
                "-hide_banner", "-loglevel", "error", "-f", "lavfi",
                "-i", &format!("color=c={color}:s={w}x{h}"),
                "-frames:v", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
            ])
            .output()
            .unwrap();
        assert!(out.status.success());
        out.stdout
    };

    let j_1366 = make_real_jpeg(1366, 768, "red");
    // Immediate resolution change sent at 20ms (< 200ms min_interval at 5fps) must be rate-limited
    // without overwriting the in-flight 1366x768 -> 1280x720 AU metadata.
    let j_small = make_real_jpeg(640, 480, "blue");

    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(SequenceMockDriver {
            frames: vec![(j_1366.clone(), 1366, 768), (j_small, 640, 480)],
            latest_raw: j_1366,
            frame_interval: Duration::from_millis(20),
            repeat_tail: false,
            fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        }),
        encoder::KvmEncoderOptions {
            ffmpeg_path: Some(ffmpeg_bin),
            allow_constrained_1080p: false,
        },
    ));
    plugin.video.set_host_profile_for_test(encoder::HostProfile {
        cpu_cores: 4,
        arch: "armv7".to_string(),
        mem_total_mib: Some(1024),
        mem_available_mib: Some(512),
    });
    let _ = plugin.probe_capabilities().await;
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    let q = plugin.frame_queue();

    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-dim", "requestId": "rd1", "codec": "h264", "fps": 5 }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    let au = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();
    assert_eq!(au.mime_type.as_str(), KVM_FRAME_MIME_H264);
    assert_eq!((au.width, au.height), (Some(1280), Some(720)));
    plugin.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn h264_circuit_breaker_and_fatal_exit_purge_queue_and_sync_effective_fps() {
    let dir = std::env::temp_dir().join(format!("imcodes-kvm-cb-sync-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let mock_ffmpeg = dir.join("mock-ffmpeg");
    let feed_log = dir.join("feeds.log");
    let pid_file = dir.join("ffmpeg.pid");
    let stall_flag = dir.join("stall.flag");
    let swallow_flag = dir.join("swallow.flag");
    let crash_flag = dir.join("crash.flag");
    let delay_flag = dir.join("delay.flag");
    write_mock_ffmpeg_script(
        &mock_ffmpeg,
        &pid_file,
        &feed_log,
        &stall_flag,
        &swallow_flag,
        &crash_flag,
        &delay_flag,
    );

    let f1 = minimal_jpeg_with_dimensions(1280, 720);
    let mut f2 = f1.clone();
    f2.push(0x11);
    let mut f3 = f1.clone();
    f3.push(0x22);
    let (_auth_tx, auth_rx) = watch::channel(true);

    // Part A: Unpopped H.264 IDR in queue before low-memory circuit breaker MUST be purged,
    // and re-joined MJPEG active cadence must match reported fallback fps (1 fps), not 15 fps!
    let mem_mib = Arc::new(std::sync::atomic::AtomicU64::new(4096));
    let mem_probe_val = Arc::clone(&mem_mib);
    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(SequenceMockDriver {
            frames: vec![(f1.clone(), 1280, 720), (f2.clone(), 1280, 720), (f3.clone(), 1280, 720)],
            latest_raw: f1.clone(),
            frame_interval: Duration::from_millis(60),
            repeat_tail: true,
            fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        }),
        encoder::KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    plugin
        .video
        .set_mem_available_probe_for_test(Arc::new(move || Some(mem_probe_val.load(std::sync::atomic::Ordering::Acquire))));
    let _ = plugin.probe_capabilities().await;
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let q = plugin.frame_queue();

    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v1", "requestId": "c1", "codec": "h264", "fps": 5 }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    // Wait until H.264 IDR is sitting unpopped inside queue!
    let wait_idr = tokio::time::Instant::now() + Duration::from_secs(2);
    while q.len() == 0 && tokio::time::Instant::now() < wait_idr {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(q.len() >= 1, "expected unpopped H.264 IDR in queue before circuit break");

    // Trip low-memory circuit breaker (5 -> 2 -> 1 fps -> MJPEG passthrough) WITHOUT popping q first.
    mem_mib.store(64, std::sync::atomic::Ordering::Release);
    let mut fb_fps = None;
    let cb_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < cb_deadline {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(300), out_rx.recv()).await {
            if ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_MJPEG)
                && ev.get("encoder").and_then(|v| v.as_str()) == Some(KVM_ENCODER_BACKEND_MJPEG_PASSTHROUGH)
            {
                fb_fps = ev.get("fps").and_then(|v| v.as_u64());
                break;
            }
        }
    }
    assert_eq!(fb_fps, Some(1), "circuit break after 2->1fps step-down must report 1 fps");

    // Join second passive Auto viewer requesting 15fps while active input is asserted:
    // reply must report mjpeg + 1 fps, stale IDR must be gone, and active emission cadence must stay <=1fps (~1000ms)!
    plugin.video.record_input_activity();
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v2", "requestId": "c2", "codec": "auto", "fps": 15 }),
        &out_tx,
        &auth_rx,
    );
    let mut v2_reply = None;
    let r2_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < r2_deadline {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(300), out_rx.recv()).await {
            if ev.get("requestId").and_then(|v| v.as_str()) == Some("c2") {
                v2_reply = Some(ev);
                break;
            }
        }
    }
    let v2_reply = v2_reply.expect("missing c2 reply");
    assert_eq!(v2_reply["codec"], json!(KVM_VIDEO_CODEC_MJPEG));
    assert_eq!(v2_reply["fps"], json!(1));

    // Drain any queued/replay JPEG frames immediately after v2 join and verify NONE are H.264!
    while q.len() > 0 {
        let pre = timeout(Duration::from_secs(2), q.pop()).await.unwrap().unwrap();
        assert_eq!(pre.mime_type.as_str(), KVM_FRAME_MIME_JPEG, "stale H.264 IDR must be purged on trip_to_mjpeg");
    }
    // Keep active input alive and measure two consecutive live fallback emissions: must stay <=1fps (~1000ms)!
    plugin.video.record_input_activity();
    let pf1 = timeout(Duration::from_secs(3), q.pop()).await.unwrap().unwrap();
    assert_eq!(pf1.mime_type.as_str(), KVM_FRAME_MIME_JPEG);
    let t_pf1 = std::time::Instant::now();
    plugin.video.record_input_activity();
    let pf2 = timeout(Duration::from_secs(3), q.pop()).await.unwrap().unwrap();
    let spacing = t_pf1.elapsed();
    assert_eq!(pf2.mime_type.as_str(), KVM_FRAME_MIME_JPEG);
    assert!(
        spacing >= Duration::from_millis(800),
        "active MJPEG fallback cadence must match reported 1 fps (observed spacing {:?})",
        spacing
    );
    plugin.shutdown().await;

    // Part B: After fatal error ends session (runtime=None) leaving a stale H.264 frame in queue,
    // subsequent legacy viewer start MUST clear the queue rather than delivering the old H.264 frame.
    struct FatalAfterIdrDriver {
        jpg: Vec<u8>,
        fail_next: Arc<std::sync::atomic::AtomicBool>,
    }
    impl driver::KvmDriver for FatalAfterIdrDriver {
        fn driver_id(&self) -> &'static str { "fatal-mock" }
        fn backend_id(&self) -> String { "onekvm".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> futures_util::future::BoxFuture<'_, driver::KvmProbeResult> {
            Box::pin(async {
                driver::KvmProbeResult {
                    available: true,
                    backend: Some("onekvm".to_string()),
                    video_mjpeg: true,
                    hid: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> futures_util::future::BoxFuture<'_, Result<driver::KvmCapturedFrame, KvmError>> {
            let jpg = self.jpg.clone();
            Box::pin(async move {
                Ok(driver::KvmCapturedFrame { jpeg_bytes: jpg, width: Some(1280), height: Some(720) })
            })
        }
        fn start_stream(
            &self,
            frame_tx: mpsc::Sender<Result<driver::KvmCapturedFrame, KvmError>>,
            _stop_rx: watch::Receiver<bool>,
        ) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
            let jpg = self.jpg.clone();
            let fail = Arc::clone(&self.fail_next);
            Box::pin(async move {
                if fail.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    Ok(())
                } else {
                    let _ = frame_tx.send(Ok(driver::KvmCapturedFrame { jpeg_bytes: jpg, width: Some(1280), height: Some(720) })).await;
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    Err(KvmError::new(KVM_ERROR_AUTH_FAILED, "auth revoked"))
                }
            })
        }
        fn send_hid(&self, _: driver::KvmHidCommand) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn msd(&self, _: driver::KvmMsdRequest) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _: String) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    let fail_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let plugin_f = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(FatalAfterIdrDriver {
            jpg: f1.clone(),
            fail_next: fail_flag,
        }),
        encoder::KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    let _ = plugin_f.probe_capabilities().await;
    let (out_fx, mut out_frx) = mpsc::unbounded_channel();
    let q_f = plugin_f.frame_queue();
    plugin_f.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-fatal", "requestId": "rf1", "codec": "h264", "fps": 5 }),
        &out_fx,
        &auth_rx,
    );
    // Wait for fatal error state without draining q_f (stale IDR sits inside q_f!).
    let mut saw_fatal = false;
    let f_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < f_deadline {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(300), out_frx.recv()).await {
            if ev.get("state").and_then(|v| v.as_str()) == Some(KVM_STREAM_STATE_ERROR) {
                saw_fatal = true;
                break;
            }
        }
    }
    assert!(saw_fatal);
    tokio::time::sleep(Duration::from_millis(50)).await;
    // Queue must already be purged on fatal exit before legacy client even connects!
    assert_eq!(q_f.len(), 0, "stale H.264 frames must never survive fatal loop termination");
    // Subsequent legacy start receives ONLY JPEG (no stale H.264 IDR).
    plugin_f.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-legacy-after-fatal", "requestId": "rf2" }),
        &out_fx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_frx.recv()).await.unwrap().unwrap();
    let leg_fr = timeout(Duration::from_secs(2), q_f.pop()).await.unwrap().unwrap();
    assert_eq!(leg_fr.mime_type.as_str(), KVM_FRAME_MIME_JPEG);
    plugin_f.shutdown().await;

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn real_ffmpeg_late_joiner_after_long_gop_decodes_subsequent_change() {
    use super::encoder::resolve_ffmpeg_executable;

    let Some(ffmpeg_bin) = resolve_ffmpeg_executable(None) else {
        return;
    };
    let make_real_jpeg = |color: &str| -> Vec<u8> {
        let out = std::process::Command::new(&ffmpeg_bin)
            .args([
                "-hide_banner", "-loglevel", "error", "-f", "lavfi",
                "-i", &format!("color=c={color}:s=640x480"),
                "-frames:v", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
            ])
            .output()
            .unwrap();
        assert!(out.status.success());
        out.stdout
    };

    let f_red = make_real_jpeg("red");
    let f_green = make_real_jpeg("green");
    let f_blue = make_real_jpeg("blue");
    let f_yellow = make_real_jpeg("yellow");
    let f_cyan = make_real_jpeg("cyan");

    let (trigger_tx, trigger_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    struct ScriptedGopDriver {
        initial: Vec<Vec<u8>>,
        latest: Vec<u8>,
        rx: tokio::sync::Mutex<Option<mpsc::UnboundedReceiver<Vec<u8>>>>,
    }
    impl driver::KvmDriver for ScriptedGopDriver {
        fn driver_id(&self) -> &'static str { "gop-mock" }
        fn backend_id(&self) -> String { "onekvm".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> futures_util::future::BoxFuture<'_, driver::KvmProbeResult> {
            Box::pin(async {
                driver::KvmProbeResult {
                    available: true,
                    backend: Some("onekvm".to_string()),
                    video_mjpeg: true,
                    hid: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> futures_util::future::BoxFuture<'_, Result<driver::KvmCapturedFrame, KvmError>> {
            let jpg = self.latest.clone();
            Box::pin(async move {
                Ok(driver::KvmCapturedFrame { jpeg_bytes: jpg, width: Some(640), height: Some(480) })
            })
        }
        fn start_stream(
            &self,
            frame_tx: mpsc::Sender<Result<driver::KvmCapturedFrame, KvmError>>,
            mut stop_rx: watch::Receiver<bool>,
        ) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
            let initial = self.initial.clone();
            Box::pin(async move {
                for f in initial {
                    if *stop_rx.borrow() { return Ok(()); }
                    let _ = frame_tx.send(Ok(driver::KvmCapturedFrame { jpeg_bytes: f, width: Some(640), height: Some(480) })).await;
                    tokio::time::sleep(Duration::from_millis(240)).await;
                }
                let mut rx = self.rx.lock().await.take().unwrap();
                loop {
                    tokio::select! {
                        _ = stop_rx.changed() => {
                            if *stop_rx.borrow() { break; }
                        }
                        maybe = rx.recv() => {
                            let Some(next) = maybe else { break; };
                            let _ = frame_tx.send(Ok(driver::KvmCapturedFrame { jpeg_bytes: next, width: Some(640), height: Some(480) })).await;
                        }
                    }
                }
                Ok(())
            })
        }
        fn send_hid(&self, _: driver::KvmHidCommand) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn msd(&self, _: driver::KvmMsdRequest) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _: String) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(ScriptedGopDriver {
            initial: vec![f_red, f_green, f_blue.clone()],
            latest: f_blue.clone(),
            rx: tokio::sync::Mutex::new(Some(trigger_rx)),
        }),
        encoder::KvmEncoderOptions {
            ffmpeg_path: Some(ffmpeg_bin.clone()),
            allow_constrained_1080p: false,
        },
    ));
    let _ = plugin.probe_capabilities().await;
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    let q = plugin.frame_queue();

    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v1", "requestId": "g1", "codec": "h264", "fps": 5 }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();

    // Drain initial 3 AUs (IDR + P1 + P2), leaving cached_gop.len() == 3 > queue capacity (2).
    let a0 = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();
    let a1 = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();
    let a2 = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();
    assert_eq!(a0.keyframe, Some(true));
    assert_eq!(a1.keyframe, Some(false));
    assert_eq!(a2.keyframe, Some(false));

    // Late joiner joins on long GOP (cached_gop.len() == 3 > 2): must get immediate JPEG preview,
    // and repeating the identical static blue frame must NOT trigger an FFmpeg encode/IDR!
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v2", "requestId": "g2", "codec": "h264", "fps": 5 }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    let preview = timeout(Duration::from_secs(2), q.pop()).await.unwrap().unwrap();
    assert_eq!(
        preview.mime_type.as_str(),
        KVM_FRAME_MIME_JPEG,
        "late joiner on >=2-frame GOP must receive immediate JPEG preview without re-encoding static frame"
    );
    for _ in 0..3 {
        trigger_tx.send(f_blue.clone()).unwrap();
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
    assert_eq!(q.len(), 0, "static screen after late join must emit zero extra H.264 frames");

    // Trigger ONE screen change (yellow) -> must emit fresh standalone IDR, then cyan -> P-frame!
    trigger_tx.send(f_yellow).unwrap();
    let first_post_join = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();
    assert_eq!(first_post_join.mime_type.as_str(), KVM_FRAME_MIME_H264);
    assert_eq!(
        first_post_join.keyframe,
        Some(true),
        "first changed frame after long-GOP late join must emit standalone IDR with SPS+PPS"
    );

    tokio::time::sleep(Duration::from_millis(240)).await;
    trigger_tx.send(f_cyan).unwrap();
    let next_au = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();
    assert_eq!(next_au.mime_type.as_str(), KVM_FRAME_MIME_H264);
    let post_join_h264 = vec![first_post_join, next_au];

    let mut annex_b = Vec::new();
    for au in &post_join_h264 {
        annex_b.extend_from_slice(&au.payload_bytes);
    }
    let h264_path = std::env::temp_dir().join(format!("imcodes-latejoin-{}.h264", uuid::Uuid::new_v4()));
    std::fs::write(&h264_path, &annex_b).unwrap();
    let dec = std::process::Command::new(&ffmpeg_bin)
        .args([
            "-v", "error", "-f", "h264", "-i",
            h264_path.to_string_lossy().as_ref(),
            "-f", "null", "-",
        ])
        .output()
        .unwrap();
    let ffprobe = std::path::Path::new(&ffmpeg_bin)
        .with_file_name("ffprobe")
        .to_string_lossy()
        .to_string();
    let probe_bin = if std::path::Path::new(&ffprobe).exists() { ffprobe } else { "ffprobe".to_string() };
    let cnt = std::process::Command::new(probe_bin)
        .args([
            "-v", "error", "-count_frames", "-select_streams", "v:0",
            "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0",
            h264_path.to_string_lossy().as_ref(),
        ])
        .output()
        .unwrap();
    let _ = std::fs::remove_file(&h264_path);
    assert!(
        dec.status.success() && dec.stderr.is_empty(),
        "late-joiner H.264 stream failed decode: {}",
        String::from_utf8_lossy(&dec.stderr)
    );
    assert_eq!(String::from_utf8_lossy(&cnt.stdout).trim(), "2");

    plugin.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn in_flight_frames_retain_oldest_at_16_cap_and_pin_stall_deadline() {
    use super::encoder::FfmpegEncoderProcess;
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-inflight-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let sink_bin = dir.join("swallow-bin");
    std::fs::write(&sink_bin, "#!/bin/sh\nexec cat >/dev/null\n").unwrap();
    std::fs::set_permissions(&sink_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

    let mut proc = FfmpegEncoderProcess::spawn(sink_bin.to_string_lossy().as_ref(), &[]).unwrap();
    let payload = minimal_jpeg_with_dimensions(1280, 720);

    proc.write_jpeg(&payload, Some((1280, 720)), Duration::from_secs(1))
        .await
        .unwrap();
    let first_deadline = proc
        .in_flight_stall_deadline(Duration::from_millis(1_500))
        .unwrap();
    tokio::time::sleep(Duration::from_millis(60)).await;

    for _ in 0..17 {
        proc.write_jpeg(&payload, Some((1280, 720)), Duration::from_secs(1))
            .await
            .unwrap();
    }
    assert_eq!(proc.in_flight_count(), 18, "in-flight queue must never evict frame #1 at 16 entries");
    assert_eq!(
        proc.in_flight_stall_deadline(Duration::from_millis(1_500)),
        Some(first_deadline),
        "stall deadline must stay pinned to frame #1 even past 16 writes"
    );
    assert!(
        proc.oldest_in_flight_elapsed().unwrap() >= Duration::from_millis(55),
        "oldest elapsed must reflect frame #1 age"
    );

    proc.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn concurrent_stop_and_start_during_slow_ffmpeg_shutdown_does_not_trip_new_session_to_mjpeg() {
    let dir = std::env::temp_dir().join(format!("imcodes-kvm-superseded-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let mock_ffmpeg = dir.join("mock-ffmpeg-slow-eof");
    let eof_flag = dir.join("eof.flag");
    let slow_eof_flag = dir.join("slow_eof.flag");
    let swallow_flag = dir.join("swallow.flag");
    let feed_log = dir.join("feeds.log");
    std::fs::write(&slow_eof_flag, "1").unwrap();
    std::fs::write(&swallow_flag, "1").unwrap();

    write_mock_ffmpeg_script_with_options(MockFfmpegScriptOptions {
        path: &mock_ffmpeg,
        pid_file: None,
        feed_log: &feed_log,
        stall_flag: None,
        swallow_flag: &swallow_flag,
        crash_flag: None,
        delay_flag: None,
        slow_frame16_flag: None,
        slow_eof_flag: Some(&slow_eof_flag),
        eof_flag: Some(&eof_flag),
    });

    let base_f = minimal_jpeg_with_dimensions(1280, 720);
    let mut frames = Vec::new();
    for i in 0u8..40u8 {
        let mut f = base_f.clone();
        f.push(i);
        frames.push((f, 1280, 720));
    }

    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(SequenceMockDriver {
            frames,
            latest_raw: base_f,
            frame_interval: Duration::from_millis(35),
            repeat_tail: true,
            fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        }),
        encoder::KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    let _ = plugin.probe_capabilities().await;
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    let q = plugin.frame_queue();

    // Start session 1 at 30fps with swallowed FFmpeg outputs -> trips 16 in-flight -> enters
    // trip_to_mjpeg -> drops stdin and enters child.wait() sleep (eof_flag touched).
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v1", "requestId": "race-1", "codec": "h264", "fps": 30 }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while !eof_flag.exists() && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(eof_flag.exists(), "old session must enter trip_to_mjpeg encoder shutdown");

    // Disable swallow/slow-eof for session 2, then immediately stop v1 and start v2 while session 1's
    // trip_to_mjpeg is STILL awaiting child shutdown.
    let _ = std::fs::remove_file(&slow_eof_flag);
    let _ = std::fs::remove_file(&swallow_flag);
    plugin.dispatch_command(
        KVM_MSG_STOP,
        &json!({ "type": KVM_MSG_STOP, "viewerId": "v1", "requestId": "race-stop" }),
        &out_tx,
        &auth_rx,
    );
    tokio::time::sleep(Duration::from_millis(20)).await;
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v2", "requestId": "race-2", "codec": "h264", "fps": 5 }),
        &out_tx,
        &auth_rx,
    );

    let mut saw_v2_streaming = false;
    let collect_until = tokio::time::Instant::now() + Duration::from_millis(450);
    while tokio::time::Instant::now() < collect_until {
        if let Ok(Some(msg)) = tokio::time::timeout(Duration::from_millis(60), out_rx.recv()).await {
            if msg.get("requestId") == Some(&json!("race-2")) {
                assert_eq!(msg["state"], json!(KVM_STREAM_STATE_STREAMING));
                assert_eq!(msg["codec"], json!(KVM_VIDEO_CODEC_H264));
                saw_v2_streaming = true;
            } else if saw_v2_streaming {
                assert_ne!(
                    msg.get("codec").and_then(|v| v.as_str()),
                    Some(KVM_VIDEO_CODEC_MJPEG),
                    "delayed trip_to_mjpeg from superseded session 1 must NEVER overwrite session 2 to MJPEG: {msg}"
                );
            }
        }
    }
    assert!(saw_v2_streaming, "new session v2 must enter H264 streaming");

    // Verify new session v2 actually keeps pushing H.264 frames (not blocked by a stale queue_gen bump).
    let fr = timeout(Duration::from_secs(3), q.pop()).await.unwrap().unwrap();
    assert_eq!(fr.mime_type.as_str(), KVM_FRAME_MIME_H264);

    plugin.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn real_ffmpeg_two_frame_gop_and_backpressure_chain_protection_heal_to_accurate_pixels() {
    use super::encoder::resolve_ffmpeg_executable;

    let Some(ffmpeg_bin) = resolve_ffmpeg_executable(None) else {
        return;
    };
    let make_real_jpeg = |color: &str| -> Vec<u8> {
        let out = std::process::Command::new(&ffmpeg_bin)
            .args([
                "-hide_banner", "-loglevel", "error", "-f", "lavfi",
                "-i", &format!("color=c={color}:s=640x480"),
                "-frames:v", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
            ])
            .output()
            .unwrap();
        assert!(out.status.success());
        out.stdout
    };
    let decode_rgb_samples = |frames: &[super::video::PendingVideoFrame]| -> Vec<(u8, u8, u8)> {
        let mut annex_b = Vec::new();
        for f in frames {
            annex_b.extend_from_slice(&f.payload_bytes);
        }
        let h264_path = std::env::temp_dir().join(format!("imcodes-chain-{}.h264", uuid::Uuid::new_v4()));
        std::fs::write(&h264_path, &annex_b).unwrap();
        let dec_err = std::process::Command::new(&ffmpeg_bin)
            .args(["-v", "error", "-f", "h264", "-i", h264_path.to_string_lossy().as_ref(), "-f", "null", "-"])
            .output()
            .unwrap();
        assert!(
            dec_err.status.success() && dec_err.stderr.is_empty(),
            "H.264 decode produced errors: {}",
            String::from_utf8_lossy(&dec_err.stderr)
        );
        let raw = std::process::Command::new(&ffmpeg_bin)
            .args(["-v", "error", "-f", "h264", "-i", h264_path.to_string_lossy().as_ref(), "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"])
            .output()
            .unwrap();
        let _ = std::fs::remove_file(&h264_path);
        assert!(raw.status.success());
        let frame_bytes = 640usize * 480 * 3;
        assert_eq!(raw.stdout.len() % frame_bytes, 0);
        raw.stdout
            .chunks_exact(frame_bytes)
            .map(|buf| {
                // Center pixel (320, 240)
                let off = (240 * 640 + 320) * 3;
                (buf[off], buf[off + 1], buf[off + 2])
            })
            .collect()
    };

    let f_red = make_real_jpeg("red");
    let f_green = make_real_jpeg("green");
    let f_blue = make_real_jpeg("blue");

    // Case 1: Unconsumed [IDR(red), P1(green)] + incoming P2(blue) under backpressure MUST preserve
    // [IDR, P1] instead of evicting P1 and corrupting P2, and then heal with standalone IDR(blue).
    {
        let (trigger_tx, trigger_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        struct BackpressureDriver {
            initial: Vec<Vec<u8>>,
            latest: Vec<u8>,
            rx: tokio::sync::Mutex<Option<mpsc::UnboundedReceiver<Vec<u8>>>>,
        }
        impl driver::KvmDriver for BackpressureDriver {
            fn driver_id(&self) -> &'static str { "bp-mock" }
            fn backend_id(&self) -> String { "onekvm".to_string() }
            fn has_explicit_configuration(&self) -> bool { true }
            fn probe(&self) -> futures_util::future::BoxFuture<'_, driver::KvmProbeResult> {
                Box::pin(async {
                    driver::KvmProbeResult {
                        available: true,
                        backend: Some("onekvm".to_string()),
                        video_mjpeg: true,
                        hid: true,
                        ..Default::default()
                    }
                })
            }
            fn snapshot(&self) -> futures_util::future::BoxFuture<'_, Result<driver::KvmCapturedFrame, KvmError>> {
                let jpg = self.latest.clone();
                Box::pin(async move {
                    Ok(driver::KvmCapturedFrame { jpeg_bytes: jpg, width: Some(640), height: Some(480) })
                })
            }
            fn start_stream(
                &self,
                frame_tx: mpsc::Sender<Result<driver::KvmCapturedFrame, KvmError>>,
                mut stop_rx: watch::Receiver<bool>,
            ) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
                let initial = self.initial.clone();
                Box::pin(async move {
                    for f in initial {
                        if *stop_rx.borrow() { return Ok(()); }
                        let _ = frame_tx.send(Ok(driver::KvmCapturedFrame { jpeg_bytes: f, width: Some(640), height: Some(480) })).await;
                        tokio::time::sleep(Duration::from_millis(240)).await;
                    }
                    let mut rx = self.rx.lock().await.take().unwrap();
                    loop {
                        tokio::select! {
                            _ = stop_rx.changed() => {
                                if *stop_rx.borrow() { break; }
                            }
                            maybe = rx.recv() => {
                                let Some(next) = maybe else { break; };
                                let _ = frame_tx.send(Ok(driver::KvmCapturedFrame { jpeg_bytes: next, width: Some(640), height: Some(480) })).await;
                            }
                        }
                    }
                    Ok(())
                })
            }
            fn send_hid(&self, _: driver::KvmHidCommand) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
                Box::pin(async { Ok(()) })
            }
            fn msd(&self, _: driver::KvmMsdRequest) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
                Box::pin(async { Ok(json!({})) })
            }
            fn atx(&self, _: String) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
                Box::pin(async { Ok(json!({})) })
            }
        }

        let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
            Arc::new(BackpressureDriver {
                initial: vec![f_red.clone(), f_green.clone()],
                latest: f_blue.clone(),
                rx: tokio::sync::Mutex::new(Some(trigger_rx)),
            }),
            encoder::KvmEncoderOptions {
                ffmpeg_path: Some(ffmpeg_bin.clone()),
                allow_constrained_1080p: false,
            },
        ));
        let _ = plugin.probe_capabilities().await;
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        let q = plugin.frame_queue();

        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": "v1", "requestId": "bp1", "codec": "h264", "fps": 5 }),
            &out_tx,
            &auth_rx,
        );
        let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();

        // Subcase 1A (pre-repair drain): [IDR(red), P1(green)] sit unconsumed in queue (len == 2),
        // P2(blue) is rejected under backpressure (dropped >= 1), consumer drains [IDR(red), P1(green)]
        // BEFORE repair IDR(blue) arrives, then receives standalone IDR(blue) -> 3 clean frames.
        let d = tokio::time::Instant::now() + Duration::from_secs(4);
        while q.len() < 2 && tokio::time::Instant::now() < d {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(q.len(), 2, "expected [IDR, P1] buffered in 2-slot queue");
        tokio::time::sleep(Duration::from_millis(220)).await;

        trigger_tx.send(f_blue.clone()).unwrap();
        let drop1_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while plugin.video.dropped_frames_count() < 1 && tokio::time::Instant::now() < drop1_deadline {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(plugin.video.dropped_frames_count() >= 1, "P2 must be dropped before evicting P1");

        let mut pre_repair = Vec::new();
        while q.len() > 0 {
            pre_repair.push(q.pop().await.unwrap());
        }
        if pre_repair.len() == 2 {
            // Repair IDR arrives once min_interval expires.
            let repair = timeout(Duration::from_secs(3), q.pop()).await.unwrap().unwrap();
            pre_repair.push(repair);
            assert_eq!(pre_repair[0].keyframe, Some(true));
            assert_eq!(pre_repair[1].keyframe, Some(false));
            assert_eq!(pre_repair[2].keyframe, Some(true));
            assert!(pre_repair[2].seq > pre_repair[1].seq);
            let samples = decode_rgb_samples(&pre_repair);
            assert_eq!(samples.len(), 3);
            assert!(samples[0].0 > 180 && samples[0].1 < 60 && samples[0].2 < 60, "frame 0 red: {:?}", samples[0]);
            // FFmpeg lavfi color=c=green is #008000 (G~128), NOT #00FF00 (and NOT (16,235,16) corruption).
            assert!((105..=160).contains(&samples[1].1) && samples[1].0 < 40 && samples[1].2 < 40, "frame 1 green: {:?}", samples[1]);
            assert!(samples[2].2 > 180 && samples[2].0 < 60 && samples[2].1 < 60, "frame 2 blue: {:?}", samples[2]);
        } else {
            // If repair already purged [IDR, P1] under extreme scheduler jitter, must hold only valid IDR(blue).
            assert_eq!(pre_repair.len(), 1);
            assert_eq!(pre_repair[0].keyframe, Some(true));
            let samples = decode_rgb_samples(&pre_repair);
            assert!(samples[0].2 > 180 && samples[0].0 < 60 && samples[0].1 < 60, "repair IDR blue: {:?}", samples[0]);
        }
        plugin.shutdown().await;
    }

    // Subcase 1B (post-repair zero-consumption): consumer pops ZERO frames until AFTER repair IDR(blue)
    // arrives into the still-full [IDR(red), P1(green)] queue. Queue MUST purge both IDR(red) AND
    // orphan P1(green), leaving ONLY standalone [IDR(blue)] (never [P1(green), IDR(blue)]).
    {
        let (trigger_tx, trigger_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        struct ZeroConsumeBackpressureDriver {
            initial: Vec<Vec<u8>>,
            latest: Vec<u8>,
            rx: tokio::sync::Mutex<Option<mpsc::UnboundedReceiver<Vec<u8>>>>,
        }
        impl driver::KvmDriver for ZeroConsumeBackpressureDriver {
            fn driver_id(&self) -> &'static str { "bp0-mock" }
            fn backend_id(&self) -> String { "onekvm".to_string() }
            fn has_explicit_configuration(&self) -> bool { true }
            fn probe(&self) -> futures_util::future::BoxFuture<'_, driver::KvmProbeResult> {
                Box::pin(async {
                    driver::KvmProbeResult {
                        available: true,
                        backend: Some("onekvm".to_string()),
                        video_mjpeg: true,
                        hid: true,
                        ..Default::default()
                    }
                })
            }
            fn snapshot(&self) -> futures_util::future::BoxFuture<'_, Result<driver::KvmCapturedFrame, KvmError>> {
                let jpg = self.latest.clone();
                Box::pin(async move {
                    Ok(driver::KvmCapturedFrame { jpeg_bytes: jpg, width: Some(640), height: Some(480) })
                })
            }
            fn start_stream(
                &self,
                frame_tx: mpsc::Sender<Result<driver::KvmCapturedFrame, KvmError>>,
                mut stop_rx: watch::Receiver<bool>,
            ) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
                let initial = self.initial.clone();
                Box::pin(async move {
                    for f in initial {
                        if *stop_rx.borrow() { return Ok(()); }
                        let _ = frame_tx.send(Ok(driver::KvmCapturedFrame { jpeg_bytes: f, width: Some(640), height: Some(480) })).await;
                        tokio::time::sleep(Duration::from_millis(240)).await;
                    }
                    let mut rx = self.rx.lock().await.take().unwrap();
                    loop {
                        tokio::select! {
                            _ = stop_rx.changed() => {
                                if *stop_rx.borrow() { break; }
                            }
                            maybe = rx.recv() => {
                                let Some(next) = maybe else { break; };
                                let _ = frame_tx.send(Ok(driver::KvmCapturedFrame { jpeg_bytes: next, width: Some(640), height: Some(480) })).await;
                            }
                        }
                    }
                    Ok(())
                })
            }
            fn send_hid(&self, _: driver::KvmHidCommand) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
                Box::pin(async { Ok(()) })
            }
            fn msd(&self, _: driver::KvmMsdRequest) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
                Box::pin(async { Ok(json!({})) })
            }
            fn atx(&self, _: String) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
                Box::pin(async { Ok(json!({})) })
            }
        }

        let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
            Arc::new(ZeroConsumeBackpressureDriver {
                initial: vec![f_red.clone(), f_green.clone()],
                latest: f_blue.clone(),
                rx: tokio::sync::Mutex::new(Some(trigger_rx)),
            }),
            encoder::KvmEncoderOptions {
                ffmpeg_path: Some(ffmpeg_bin.clone()),
                allow_constrained_1080p: false,
            },
        ));
        let _ = plugin.probe_capabilities().await;
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        let q = plugin.frame_queue();

        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": "v1", "requestId": "bp0", "codec": "h264", "fps": 5 }),
            &out_tx,
            &auth_rx,
        );
        let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();

        let d = tokio::time::Instant::now() + Duration::from_secs(4);
        while q.len() < 2 && tokio::time::Instant::now() < d {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(q.len(), 2);
        assert_eq!(plugin.video.dropped_frames_count(), 0);
        tokio::time::sleep(Duration::from_millis(220)).await;

        trigger_tx.send(f_blue.clone()).unwrap();
        // Wait WITHOUT popping until P2 rejected (+1) AND repair IDR(blue) purged [IDR(red), P1(green)] (+2) -> >= 3 drops!
        let repair_deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        while plugin.video.dropped_frames_count() < 3 && tokio::time::Instant::now() < repair_deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(
            plugin.video.dropped_frames_count() >= 3,
            "expected >=3 total drops (rejected P2 + evicted IDR(red) + purged orphan P1(green)), got {}",
            plugin.video.dropped_frames_count()
        );
        assert_eq!(
            q.len(),
            1,
            "full queue after repair IDR enqueue must leave ONLY standalone [IDR(blue)] (no orphan P1(green))"
        );

        let only = timeout(Duration::from_secs(1), q.pop()).await.unwrap().unwrap();
        assert_eq!(only.mime_type.as_str(), KVM_FRAME_MIME_H264);
        assert_eq!(only.keyframe, Some(true));
        tokio::time::sleep(Duration::from_millis(250)).await;
        assert_eq!(q.len(), 0, "static screen after repair IDR must emit no extra frames");

        let samples = decode_rgb_samples(&[only]);
        assert_eq!(samples.len(), 1);
        assert!(samples[0].2 > 180 && samples[0].0 < 60 && samples[0].1 < 60, "decoded post-repair IDR must be pure blue: {:?}", samples[0]);
        plugin.shutdown().await;
    }

    // Case 2: Late joiner v2 joins on 2-frame GOP ([IDR(red), P1(green)]): MUST NOT replay [IDR, P1]
    // into 2-slot queue (which would drop P1 on P2); receives JPEG(green) + standalone IDR(blue)!
    {
        let (trigger_tx, trigger_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        struct TwoFrameJoinDriver {
            initial: Vec<Vec<u8>>,
            latest: Vec<u8>,
            rx: tokio::sync::Mutex<Option<mpsc::UnboundedReceiver<Vec<u8>>>>,
        }
        impl driver::KvmDriver for TwoFrameJoinDriver {
            fn driver_id(&self) -> &'static str { "2f-mock" }
            fn backend_id(&self) -> String { "onekvm".to_string() }
            fn has_explicit_configuration(&self) -> bool { true }
            fn probe(&self) -> futures_util::future::BoxFuture<'_, driver::KvmProbeResult> {
                Box::pin(async {
                    driver::KvmProbeResult {
                        available: true,
                        backend: Some("onekvm".to_string()),
                        video_mjpeg: true,
                        hid: true,
                        ..Default::default()
                    }
                })
            }
            fn snapshot(&self) -> futures_util::future::BoxFuture<'_, Result<driver::KvmCapturedFrame, KvmError>> {
                let jpg = self.latest.clone();
                Box::pin(async move {
                    Ok(driver::KvmCapturedFrame { jpeg_bytes: jpg, width: Some(640), height: Some(480) })
                })
            }
            fn start_stream(
                &self,
                frame_tx: mpsc::Sender<Result<driver::KvmCapturedFrame, KvmError>>,
                mut stop_rx: watch::Receiver<bool>,
            ) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
                let initial = self.initial.clone();
                Box::pin(async move {
                    for f in initial {
                        if *stop_rx.borrow() { return Ok(()); }
                        let _ = frame_tx.send(Ok(driver::KvmCapturedFrame { jpeg_bytes: f, width: Some(640), height: Some(480) })).await;
                        tokio::time::sleep(Duration::from_millis(240)).await;
                    }
                    let mut rx = self.rx.lock().await.take().unwrap();
                    loop {
                        tokio::select! {
                            _ = stop_rx.changed() => {
                                if *stop_rx.borrow() { break; }
                            }
                            maybe = rx.recv() => {
                                let Some(next) = maybe else { break; };
                                let _ = frame_tx.send(Ok(driver::KvmCapturedFrame { jpeg_bytes: next, width: Some(640), height: Some(480) })).await;
                            }
                        }
                    }
                    Ok(())
                })
            }
            fn send_hid(&self, _: driver::KvmHidCommand) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
                Box::pin(async { Ok(()) })
            }
            fn msd(&self, _: driver::KvmMsdRequest) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
                Box::pin(async { Ok(json!({})) })
            }
            fn atx(&self, _: String) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
                Box::pin(async { Ok(json!({})) })
            }
        }

        let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
            Arc::new(TwoFrameJoinDriver {
                initial: vec![f_red, f_green.clone()],
                latest: f_green,
                rx: tokio::sync::Mutex::new(Some(trigger_rx)),
            }),
            encoder::KvmEncoderOptions {
                ffmpeg_path: Some(ffmpeg_bin.clone()),
                allow_constrained_1080p: false,
            },
        ));
        let _ = plugin.probe_capabilities().await;
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        let q = plugin.frame_queue();

        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": "v1", "requestId": "j1", "codec": "h264", "fps": 5 }),
            &out_tx,
            &auth_rx,
        );
        let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
        let _a0 = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();
        let _a1 = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();

        // Late joiner v2 joins on 2-frame GOP -> gets JPEG preview immediately, then blue arrives cleanly!
        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": "v2", "requestId": "j2", "codec": "h264", "fps": 5 }),
            &out_tx,
            &auth_rx,
        );
        let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
        let preview = timeout(Duration::from_secs(2), q.pop()).await.unwrap().unwrap();
        assert_eq!(preview.mime_type.as_str(), KVM_FRAME_MIME_JPEG);
        assert_eq!(q.len(), 0, "must NOT stuff 2-frame [IDR, P1] replay into 2-slot queue");

        // Trigger blue and DO NOT pop before it finishes encoding; then decode what v2 gets -> pure blue!
        trigger_tx.send(f_blue).unwrap();
        let blue_au = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();
        assert_eq!(blue_au.mime_type.as_str(), KVM_FRAME_MIME_H264);
        assert_eq!(blue_au.keyframe, Some(true));
        let samples = decode_rgb_samples(&[blue_au]);
        assert_eq!(samples.len(), 1);
        assert!(samples[0].2 > 180 && samples[0].0 < 60 && samples[0].1 < 60, "v2 decoded pixel must be pure blue: {:?}", samples[0]);

        plugin.shutdown().await;
    }
}

#[cfg(unix)]
#[tokio::test]
async fn real_ffmpeg_rate_limit_retains_single_intra_window_change_without_dropping_after_static_join() {
    use super::encoder::resolve_ffmpeg_executable;
    use std::os::unix::fs::PermissionsExt;

    let Some(real_ffmpeg) = resolve_ffmpeg_executable(None) else {
        return;
    };
    let dir = std::env::temp_dir().join(format!("imcodes-kvm-defer-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let spawn_log = dir.join("spawns.log");
    let wrapper_ffmpeg = dir.join("ffmpeg-wrapper");
    let wrapper = format!(
        "#!/bin/sh\ncase \" $* \" in\n  *\" -encoders \"*|*\" -decoders \"*|*\" -hwaccels \"*|*\"imcodes_smoke_probe\"*|*\" -frames:v 1 \"*) ;;\n  *) printf 'spawn\\n' >> \"{}\" ;;\nesac\nexec \"{}\" \"$@\"\n",
        spawn_log.display(),
        real_ffmpeg,
    );
    std::fs::write(&wrapper_ffmpeg, wrapper).unwrap();
    std::fs::set_permissions(&wrapper_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    let make_real_jpeg = |color: &str| -> Vec<u8> {
        let out = std::process::Command::new(&real_ffmpeg)
            .args([
                "-hide_banner", "-loglevel", "error", "-f", "lavfi",
                "-i", &format!("color=c={color}:s=640x480"),
                "-frames:v", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
            ])
            .output()
            .unwrap();
        assert!(out.status.success());
        out.stdout
    };
    let f_red = make_real_jpeg("red");
    let f_green = make_real_jpeg("green");
    let f_blue = make_real_jpeg("blue");
    let f_yellow = make_real_jpeg("yellow");

    let (trigger_tx, trigger_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    struct DeferDriver {
        latest: Vec<u8>,
        rx: tokio::sync::Mutex<Option<mpsc::UnboundedReceiver<Vec<u8>>>>,
    }
    impl driver::KvmDriver for DeferDriver {
        fn driver_id(&self) -> &'static str { "defer-mock" }
        fn backend_id(&self) -> String { "onekvm".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> futures_util::future::BoxFuture<'_, driver::KvmProbeResult> {
            Box::pin(async {
                driver::KvmProbeResult {
                    available: true,
                    backend: Some("onekvm".to_string()),
                    video_mjpeg: true,
                    hid: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> futures_util::future::BoxFuture<'_, Result<driver::KvmCapturedFrame, KvmError>> {
            let jpg = self.latest.clone();
            Box::pin(async move {
                Ok(driver::KvmCapturedFrame { jpeg_bytes: jpg, width: Some(640), height: Some(480) })
            })
        }
        fn start_stream(
            &self,
            frame_tx: mpsc::Sender<Result<driver::KvmCapturedFrame, KvmError>>,
            mut stop_rx: watch::Receiver<bool>,
        ) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async move {
                let mut rx = self.rx.lock().await.take().unwrap();
                loop {
                    tokio::select! {
                        _ = stop_rx.changed() => {
                            if *stop_rx.borrow() { break; }
                        }
                        maybe = rx.recv() => {
                            let Some(next) = maybe else { break; };
                            let _ = frame_tx.send(Ok(driver::KvmCapturedFrame { jpeg_bytes: next, width: Some(640), height: Some(480) })).await;
                        }
                    }
                }
                Ok(())
            })
        }
        fn send_hid(&self, _: driver::KvmHidCommand) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn msd(&self, _: driver::KvmMsdRequest) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _: String) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(DeferDriver {
            latest: f_blue.clone(),
            rx: tokio::sync::Mutex::new(Some(trigger_rx)),
        }),
        encoder::KvmEncoderOptions {
            ffmpeg_path: Some(wrapper_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    let _ = plugin.probe_capabilities().await;
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    let q = plugin.frame_queue();

    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v1", "requestId": "d1", "codec": "h264", "fps": 5 }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();

    // Send red, green, blue spaced at 230ms (respecting fps=5 -> min_interval=200ms).
    trigger_tx.send(f_red).unwrap();
    let _a0 = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(230)).await;
    trigger_tx.send(f_green).unwrap();
    let _a1 = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(230)).await;
    let t_blue = std::time::Instant::now();
    trigger_tx.send(f_blue.clone()).unwrap();
    let _a2 = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();

    // Wait briefly so we are STILL inside the 200ms rate-limit window, join v2 on static blue, then
    // immediately send ONE changed frame (yellow) STILL inside the 200ms window and stop sending!
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v2", "requestId": "d2", "codec": "h264", "fps": 5 }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    let preview = timeout(Duration::from_secs(2), q.pop()).await.unwrap().unwrap();
    assert_eq!(preview.mime_type.as_str(), KVM_FRAME_MIME_JPEG);

    let spawn_before_change = std::fs::read_to_string(&spawn_log).unwrap_or_default().lines().count();
    assert_eq!(spawn_before_change, 1, "static late join must not respawn FFmpeg");

    // Send yellow strictly inside the 200ms rate-limit window (or if blue decode already exceeded 160ms,
    // send green first + yellow 40ms later). Verify even intra-window change is deferred and emitted!
    trigger_tx.send(f_yellow.clone()).unwrap();
    let yellow_au = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();
    assert_eq!(yellow_au.mime_type.as_str(), KVM_FRAME_MIME_H264);
    assert_eq!(yellow_au.keyframe, Some(true));
    assert!(
        t_blue.elapsed() >= Duration::from_millis(180),
        "rate limit min_interval=200ms must not be violated by late join"
    );

    // Now test explicit intra-window deferral: send f_red, wait ONLY 45ms (<200ms), send f_blue once
    // and send no more frames — f_blue MUST be retained and encoded after min_interval expires!
    let t_red = std::time::Instant::now();
    trigger_tx.send(f_red_again(&real_ffmpeg)).unwrap();
    let _r_au = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();
    // Force an explicit fresh window: wait 220ms, emit f_green, wait 45ms, emit f_blue, stop sending.
    tokio::time::sleep(Duration::from_millis(220)).await;
    let t_burst_start = std::time::Instant::now();
    trigger_tx.send(make_real_jpeg("green")).unwrap();
    tokio::time::sleep(Duration::from_millis(45)).await;
    trigger_tx.send(f_blue).unwrap();
    let g_au = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();
    assert_eq!(g_au.mime_type.as_str(), KVM_FRAME_MIME_H264);
    let b_au = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();
    assert_eq!(b_au.mime_type.as_str(), KVM_FRAME_MIME_H264);
    assert!(
        t_burst_start.elapsed() >= Duration::from_millis(180),
        "deferred changed frame inside min_interval must wait for rate limit instead of dropping"
    );
    let _ = t_red;

    let spawn_after_change = std::fs::read_to_string(&spawn_log).unwrap_or_default().lines().count();
    assert_eq!(spawn_after_change, 2, "only the first post-join change frame should respawn FFmpeg once");

    plugin.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
fn f_red_again(ffmpeg_bin: &str) -> Vec<u8> {
    let out = std::process::Command::new(ffmpeg_bin)
        .args([
            "-hide_banner", "-loglevel", "error", "-f", "lavfi",
            "-i", "color=c=red:s=640x480",
            "-frames:v", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
        ])
        .output()
        .unwrap();
    assert!(out.status.success());
    out.stdout
}

#[test]
fn queue_eviction_and_chain_break_protect_complete_gop_with_zero_consumption() {
    use super::encoder::{KvmFrameMimeType, KvmVideoCodec};
    use super::video::{BoundedDropOldestFrameQueue, PendingVideoFrame, QueuePushOutcome};

    let make_h264 = |seq: u64, kf: bool| PendingVideoFrame {
        payload_bytes: vec![seq as u8],
        mime_type: KvmFrameMimeType::H264,
        codec: Some(KvmVideoCodec::H264),
        keyframe: Some(kf),
        width: Some(640),
        height: Some(480),
        seq,
        timestamp_ms: 1000 + seq,
        heartbeat: false,
    };

    let make_jpeg = |seq: u64| PendingVideoFrame {
        payload_bytes: vec![0xff, 0xd8, seq as u8],
        mime_type: KvmFrameMimeType::Jpeg,
        codec: Some(KvmVideoCodec::Mjpeg),
        keyframe: None,
        width: Some(640),
        height: Some(480),
        seq,
        timestamp_ms: 1000 + seq,
        heartbeat: false,
    };

    let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();

    // 1. Cap=2, zero consumption: [IDR1, P2] -> reject P3 (chain_broken=true, needs_active_repair=true)
    // -> repair IDR5 with ZERO consumption purges BOTH IDR1 and orphan P2 leaving ONLY [IDR5].
    let q = BoundedDropOldestFrameQueue::new(2);
    q.reset_for_generation(1);
    assert_eq!(q.push_drop_oldest_for_gen(1, make_h264(1, true)), QueuePushOutcome { dropped: 0, h264_chain_broken: false, needs_active_repair: false });
    assert_eq!(q.push_drop_oldest_for_gen(1, make_h264(2, false)), QueuePushOutcome { dropped: 0, h264_chain_broken: false, needs_active_repair: false });
    assert_eq!(q.push_drop_oldest_for_gen(1, make_h264(3, false)), QueuePushOutcome { dropped: 1, h264_chain_broken: true, needs_active_repair: true });
    assert_eq!(q.len(), 2, "P3 rejection must keep [IDR1, P2] intact");

    // Push repair IDR5 with ZERO prior consumption: MUST purge IDR1 AND orphan P2 -> only [IDR5]!
    assert_eq!(q.push_drop_oldest_for_gen(1, make_h264(5, true)), QueuePushOutcome { dropped: 2, h264_chain_broken: false, needs_active_repair: false });
    assert_eq!(q.len(), 1, "must purge orphan P2 when evicting IDR1");
    let f5 = rt.block_on(q.pop()).unwrap();
    assert_eq!(f5.seq, 5);
    assert_eq!(f5.keyframe, Some(true));

    // 2. Broken chain flag MUST reject trailing in-flight P-frames (P13) even after consumer drains [IDR10, P11],
    // until a fresh IDR14 arrives.
    q.reset_for_generation(2);
    assert_eq!(q.push_drop_oldest_for_gen(2, make_h264(10, true)), QueuePushOutcome { dropped: 0, h264_chain_broken: false, needs_active_repair: false });
    assert_eq!(q.push_drop_oldest_for_gen(2, make_h264(11, false)), QueuePushOutcome { dropped: 0, h264_chain_broken: false, needs_active_repair: false });
    assert_eq!(q.push_drop_oldest_for_gen(2, make_h264(12, false)), QueuePushOutcome { dropped: 1, h264_chain_broken: true, needs_active_repair: true });
    let d1 = rt.block_on(q.pop()).unwrap();
    let d2 = rt.block_on(q.pop()).unwrap();
    assert_eq!((d1.seq, d2.seq), (10, 11));
    assert_eq!(q.len(), 0);
    // In-flight P13 depends on dropped P12 -> MUST be rejected even though queue is empty!
    assert_eq!(q.push_drop_oldest_for_gen(2, make_h264(13, false)), QueuePushOutcome { dropped: 1, h264_chain_broken: true, needs_active_repair: true });
    assert_eq!(q.len(), 0);
    // Fresh IDR14 heals the chain, then P15 is accepted!
    assert_eq!(q.push_drop_oldest_for_gen(2, make_h264(14, true)), QueuePushOutcome { dropped: 0, h264_chain_broken: false, needs_active_repair: false });
    assert_eq!(q.push_drop_oldest_for_gen(2, make_h264(15, false)), QueuePushOutcome { dropped: 0, h264_chain_broken: false, needs_active_repair: false });
    assert_eq!(q.len(), 2);

    // 3. Multi-GOP cap=3 eviction ([IDR1, P2, IDR3] + P4 -> purges [IDR1, P2], leaves [IDR3, P4]) and
    // cap=2 multi-IDR eviction ([IDR20, IDR21] + IDR22 -> evicts only IDR20, leaves [IDR21, IDR22]).
    let q3 = BoundedDropOldestFrameQueue::new(3);
    q3.reset_for_generation(1);
    assert_eq!(q3.push_drop_oldest_for_gen(1, make_h264(1, true)).dropped, 0);
    assert_eq!(q3.push_drop_oldest_for_gen(1, make_h264(2, false)).dropped, 0);
    assert_eq!(q3.push_drop_oldest_for_gen(1, make_h264(3, true)).dropped, 0);
    assert_eq!(q3.push_drop_oldest_for_gen(1, make_h264(4, false)), QueuePushOutcome { dropped: 2, h264_chain_broken: false, needs_active_repair: false });
    assert_eq!(q3.len(), 2);
    let r1 = rt.block_on(q3.pop()).unwrap();
    let r2 = rt.block_on(q3.pop()).unwrap();
    assert_eq!((r1.seq, r1.keyframe, r2.seq, r2.keyframe), (3, Some(true), 4, Some(false)));

    q.reset_for_generation(3);
    assert_eq!(q.push_drop_oldest_for_gen(3, make_h264(20, true)).dropped, 0);
    assert_eq!(q.push_drop_oldest_for_gen(3, make_h264(21, true)).dropped, 0);
    assert_eq!(q.push_drop_oldest_for_gen(3, make_h264(22, true)), QueuePushOutcome { dropped: 1, h264_chain_broken: false, needs_active_repair: false });
    assert_eq!(q.len(), 2);
    let i1 = rt.block_on(q.pop()).unwrap();
    let i2 = rt.block_on(q.pop()).unwrap();
    assert_eq!((i1.seq, i1.keyframe, i2.seq, i2.keyframe), (21, Some(true), 22, Some(true)));

    // 4. Late-joiner JPEG preview boundary clears backlogged [P31, P32], keeps [JPEG(33)],
    // fences out pre-join P34 WITHOUT triggering static active repair (needs_active_repair=false),
    // and unlocks cleanly once fresh IDR35 arrives!
    q.reset_for_generation(4);
    assert_eq!(q.push_drop_oldest_for_gen(4, make_h264(30, true)).dropped, 0);
    let _ = rt.block_on(q.pop()).unwrap();
    assert_eq!(q.push_drop_oldest_for_gen(4, make_h264(31, false)).dropped, 0);
    assert_eq!(q.push_drop_oldest_for_gen(4, make_h264(32, false)).dropped, 0);
    assert_eq!(q.push_h264_preview_boundary_for_gen(4, make_jpeg(33)), 2);
    assert_eq!(q.len(), 1);
    assert_eq!(
        q.push_drop_oldest_for_gen(4, make_h264(34, false)),
        QueuePushOutcome { dropped: 1, h264_chain_broken: true, needs_active_repair: false }
    );
    assert_eq!(q.len(), 1, "in-flight P34 must NOT evict preview JPEG(33)");
    let p_prev = rt.block_on(q.pop()).unwrap();
    assert_eq!((p_prev.seq, p_prev.mime_type), (33, KvmFrameMimeType::Jpeg));
    // Subsequent IDR35 heals preview fence and P36 passes!
    assert_eq!(q.push_drop_oldest_for_gen(4, make_h264(35, true)), QueuePushOutcome { dropped: 0, h264_chain_broken: false, needs_active_repair: false });
    assert_eq!(q.push_drop_oldest_for_gen(4, make_h264(36, false)), QueuePushOutcome { dropped: 0, h264_chain_broken: false, needs_active_repair: false });
    assert_eq!(q.len(), 2);
}

#[cfg(unix)]
#[tokio::test]
async fn real_ffmpeg_late_joiner_preview_boundary_isolates_inflight_delta_without_static_reencode() {
    use super::encoder::resolve_ffmpeg_executable;
    use std::os::unix::fs::PermissionsExt;

    let Some(real_ffmpeg) = resolve_ffmpeg_executable(None) else {
        return;
    };
    if !std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_ok_and(|o| o.status.success())
    {
        return;
    }

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-pboundary-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let spawn_log = dir.join("spawns.log");
    let feed_log = dir.join("feeds.log");
    let p3_ready_flag = dir.join("p3_ready.flag");
    let release_p3_flag = dir.join("release_p3.flag");
    let proxy_ffmpeg = dir.join("ffmpeg-p3-delay");

    let proxy_py = format!(
        r#"#!/usr/bin/env python3
import os, subprocess, sys, threading, time

REAL = {real:?}
SPAWN_LOG = {spawn_log:?}
FEED_LOG = {feed_log:?}
P3_READY = {p3_ready:?}
RELEASE_P3 = {release_p3:?}

args = sys.argv[1:]
joined = " " + " ".join(args) + " "
if " -encoders " in joined or " -decoders " in joined or " -hwaccels " in joined or "imcodes_smoke_probe" in joined or " -frames:v 1 " in joined:
    os.execv(REAL, [REAL] + args)

with open(SPAWN_LOG, "a") as f:
    f.write("spawn\n")
with open(SPAWN_LOG, "r") as f:
    spawn_num = sum(1 for _ in f)

proc = subprocess.Popen([REAL] + args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=sys.stderr)

def pump_in():
    try:
        while True:
            line = sys.stdin.buffer.readline()
            if not line:
                break
            proc.stdin.write(line)
            s = line.decode("ascii", "ignore").strip()
            if s.lower().startswith("content-length:"):
                n = int(s.split(":", 1)[1].strip())
                blank = sys.stdin.buffer.readline()
                proc.stdin.write(blank)
                # read body (n bytes) + trailing \r\n header separator if present
                body = b""
                while len(body) < n:
                    chunk = sys.stdin.buffer.read(n - len(body))
                    if not chunk:
                        break
                    body += chunk
                proc.stdin.write(body)
                tail = sys.stdin.buffer.read(2)
                if tail:
                    proc.stdin.write(tail)
                with open(FEED_LOG, "a") as fl:
                    fl.write("feed\n")
            proc.stdin.flush()
    except Exception:
        pass
    finally:
        try:
            proc.stdin.close()
        except Exception:
            pass

def read_exact(stream, n):
    buf = b""
    while len(buf) < n:
        c = stream.read(n - len(buf))
        if not c:
            return buf
        buf += c
    return buf

def pump_out():
    try:
        hdr = read_exact(proc.stdout, 13)
        if len(hdr) < 13:
            return
        sys.stdout.buffer.write(hdr)
        sys.stdout.buffer.flush()
        avc_nalu_idx = 0
        while True:
            th = read_exact(proc.stdout, 11)
            if len(th) < 11:
                break
            tag_type = th[0]
            data_size = (th[1] << 16) | (th[2] << 8) | th[3]
            body = read_exact(proc.stdout, data_size)
            prev_size = read_exact(proc.stdout, 4)
            is_nalu = (tag_type == 9 and len(body) >= 2 and body[1] == 1)
            if is_nalu:
                avc_nalu_idx += 1
                if spawn_num == 1 and avc_nalu_idx == 4:
                    with open(P3_READY, "w") as rf:
                        rf.write("1")
                    deadline = time.monotonic() + 5.0
                    while not os.path.exists(RELEASE_P3) and time.monotonic() < deadline:
                        time.sleep(0.01)
            sys.stdout.buffer.write(th + body + prev_size)
            sys.stdout.buffer.flush()
    except Exception:
        pass

t_in = threading.Thread(target=pump_in, daemon=True)
t_out = threading.Thread(target=pump_out, daemon=True)
t_in.start()
t_out.start()
t_out.join()
proc.wait()
sys.exit(proc.returncode or 0)
"#,
        real = real_ffmpeg,
        spawn_log = spawn_log.to_string_lossy().to_string(),
        feed_log = feed_log.to_string_lossy().to_string(),
        p3_ready = p3_ready_flag.to_string_lossy().to_string(),
        release_p3 = release_p3_flag.to_string_lossy().to_string(),
    );
    std::fs::write(&proxy_ffmpeg, proxy_py).unwrap();
    std::fs::set_permissions(&proxy_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    let make_real_jpeg = |color: &str| -> Vec<u8> {
        let out = std::process::Command::new(&real_ffmpeg)
            .args([
                "-hide_banner", "-loglevel", "error", "-f", "lavfi",
                "-i", &format!("color=c={color}:s=640x480"),
                "-frames:v", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
            ])
            .output()
            .unwrap();
        assert!(out.status.success());
        out.stdout
    };
    let f_red = make_real_jpeg("red");
    let f_lime = make_real_jpeg("lime");
    let f_blue = make_real_jpeg("blue");
    let f_yellow = make_real_jpeg("yellow");
    let f_cyan = make_real_jpeg("cyan");

    let (trigger_tx, trigger_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    struct P3DelayDriver {
        latest: Vec<u8>,
        rx: tokio::sync::Mutex<Option<mpsc::UnboundedReceiver<Vec<u8>>>>,
    }
    impl driver::KvmDriver for P3DelayDriver {
        fn driver_id(&self) -> &'static str { "p3-delay-mock" }
        fn backend_id(&self) -> String { "onekvm".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> futures_util::future::BoxFuture<'_, driver::KvmProbeResult> {
            Box::pin(async {
                driver::KvmProbeResult {
                    available: true,
                    backend: Some("onekvm".to_string()),
                    video_mjpeg: true,
                    hid: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> futures_util::future::BoxFuture<'_, Result<driver::KvmCapturedFrame, KvmError>> {
            let jpg = self.latest.clone();
            Box::pin(async move {
                Ok(driver::KvmCapturedFrame { jpeg_bytes: jpg, width: Some(640), height: Some(480) })
            })
        }
        fn start_stream(
            &self,
            frame_tx: mpsc::Sender<Result<driver::KvmCapturedFrame, KvmError>>,
            mut stop_rx: watch::Receiver<bool>,
        ) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async move {
                let mut rx = self.rx.lock().await.take().unwrap();
                loop {
                    tokio::select! {
                        _ = stop_rx.changed() => {
                            if *stop_rx.borrow() { break; }
                        }
                        maybe = rx.recv() => {
                            let Some(next) = maybe else { break; };
                            let _ = frame_tx.send(Ok(driver::KvmCapturedFrame { jpeg_bytes: next, width: Some(640), height: Some(480) })).await;
                        }
                    }
                }
                Ok(())
            })
        }
        fn send_hid(&self, _: driver::KvmHidCommand) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn msd(&self, _: driver::KvmMsdRequest) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _: String) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(P3DelayDriver {
            latest: f_yellow.clone(),
            rx: tokio::sync::Mutex::new(Some(trigger_rx)),
        }),
        encoder::KvmEncoderOptions {
            ffmpeg_path: Some(proxy_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    let _ = plugin.probe_capabilities().await;
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    let q = plugin.frame_queue();

    // 1. Start v1 and consume IDR(red).
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v1", "requestId": "pb1", "codec": "h264", "fps": 5 }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    trigger_tx.send(f_red).unwrap();
    let a0 = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();
    assert_eq!(a0.keyframe, Some(true));

    // 2. Backlog P1(lime) + P2(blue) inside queue (len == 2), without consuming.
    tokio::time::sleep(Duration::from_millis(230)).await;
    trigger_tx.send(f_lime).unwrap();
    tokio::time::sleep(Duration::from_millis(230)).await;
    trigger_tx.send(f_blue).unwrap();
    let bp_deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    while q.len() < 2 && tokio::time::Instant::now() < bp_deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(q.len(), 2, "expected [P1, P2] backlogged in 2-slot queue");

    // 3. Feed P3(yellow) and wait until proxy holds P3 FLV output in-flight!
    tokio::time::sleep(Duration::from_millis(230)).await;
    trigger_tx.send(f_yellow.clone()).unwrap();
    let p3_deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    while !p3_ready_flag.exists() && tokio::time::Instant::now() < p3_deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(p3_ready_flag.exists(), "expected P3(yellow) held in-flight in FFmpeg stdout");

    // 4. v2 joins while [P1, P2] sit in queue and P3 is still in-flight!
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v2", "requestId": "pb2", "codec": "h264", "fps": 5 }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(q.len(), 1, "preview boundary must clear [P1, P2] and keep only [JPEG(yellow)]");

    // 5. Release delayed P3 output into enqueue_h264_au AND repeat static f_yellow!
    let drops_before_p3 = plugin.video.dropped_frames_count();
    std::fs::write(&release_p3_flag, "1").unwrap();
    let drop_p3_deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    while plugin.video.dropped_frames_count() <= drops_before_p3 && tokio::time::Instant::now() < drop_p3_deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        plugin.video.dropped_frames_count() > drops_before_p3,
        "in-flight pre-join P3 must be rejected at preview boundary"
    );

    // Repeat identical static yellow frames -> must emit ZERO extra encodes or respawns, and keep JPEG intact!
    for _ in 0..3 {
        trigger_tx.send(f_yellow.clone()).unwrap();
        tokio::time::sleep(Duration::from_millis(110)).await;
    }
    assert_eq!(q.len(), 1, "JPEG preview must remain intact and no orphan P-frames may be queued");
    let preview = timeout(Duration::from_secs(1), q.pop()).await.unwrap().unwrap();
    assert_eq!(preview.mime_type.as_str(), KVM_FRAME_MIME_JPEG);
    assert_eq!(q.len(), 0);
    let spawns_while_static = std::fs::read_to_string(&spawn_log).unwrap_or_default().lines().count();
    let feeds_while_static = std::fs::read_to_string(&feed_log).unwrap_or_default().lines().count();
    assert_eq!(spawns_while_static, 1, "static post-join screen must NOT respawn FFmpeg");
    assert_eq!(feeds_while_static, 4, "static post-join screen must NOT re-feed f_yellow (only red, lime, blue, yellow)");

    // 6. Next real change (cyan) -> respawns FFmpeg ONCE, emits standalone IDR decoding cleanly to cyan!
    trigger_tx.send(f_cyan).unwrap();
    let cyan_au = timeout(Duration::from_secs(4), q.pop()).await.unwrap().unwrap();
    assert_eq!(cyan_au.mime_type.as_str(), KVM_FRAME_MIME_H264);
    assert_eq!(cyan_au.keyframe, Some(true));
    assert_eq!(std::fs::read_to_string(&spawn_log).unwrap_or_default().lines().count(), 2);

    let h264_path = dir.join("cyan.h264");
    std::fs::write(&h264_path, &cyan_au.payload_bytes).unwrap();
    let dec = std::process::Command::new(&real_ffmpeg)
        .args(["-v", "error", "-f", "h264", "-i", h264_path.to_string_lossy().as_ref(), "-f", "null", "-"])
        .output()
        .unwrap();
    assert!(dec.status.success() && dec.stderr.is_empty(), "cyan IDR stderr: {}", String::from_utf8_lossy(&dec.stderr));
    let raw = std::process::Command::new(&real_ffmpeg)
        .args(["-v", "error", "-f", "h264", "-i", h264_path.to_string_lossy().as_ref(), "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"])
        .output()
        .unwrap();
    let frame_bytes = 640usize * 480 * 3;
    assert_eq!(raw.stdout.len(), frame_bytes);
    let off = (240 * 640 + 320) * 3;
    let (r, g, b) = (raw.stdout[off], raw.stdout[off + 1], raw.stdout[off + 2]);
    assert!(r < 40 && g > 200 && b > 200, "decoded post-boundary IDR must be pure cyan, got ({r}, {g}, {b})");

    plugin.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
fn create_no_python3_bin_dir(dir: &std::path::Path) -> std::path::PathBuf {
    use std::os::unix::fs::symlink;
    let no_py_bin = dir.join("no-py-bin");
    std::fs::create_dir_all(&no_py_bin).unwrap();
    for tool in ["sh", "dd", "sleep", "touch", "head", "cat"] {
        let found = std::env::var_os("PATH")
            .and_then(|p| {
                std::env::split_paths(&p)
                    .map(|d| d.join(tool))
                    .find(|cand| cand.is_file())
            });
        if let Some(src) = found {
            let _ = symlink(src, no_py_bin.join(tool));
        }
    }
    no_py_bin
}

#[cfg(unix)]
#[tokio::test]
async fn mock_ffmpeg_script_handles_chunked_frames_and_posix_fallback_without_python3() {
    use std::io::Write;

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-mocksh-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let mock_ffmpeg = dir.join("mock-ffmpeg");
    let pid_file = dir.join("ffmpeg.pid");
    let feed_log = dir.join("feeds.log");
    let stall_flag = dir.join("stall.flag");
    let swallow_flag = dir.join("swallow.flag");
    let crash_flag = dir.join("crash.flag");
    let delay_flag = dir.join("delay.flag");
    write_mock_ffmpeg_script(
        &mock_ffmpeg,
        &pid_file,
        &feed_log,
        &stall_flag,
        &swallow_flag,
        &crash_flag,
        &delay_flag,
    );

    // Build an isolated PATH without python3 so the POSIX /bin/sh fallback is directly exercised.
    let no_py_bin = create_no_python3_bin_dir(&dir);

    let send_chunked_frames = |path_override: Option<&std::path::Path>, count: usize| {
        let _ = std::fs::remove_file(&feed_log);
        std::fs::write(&swallow_flag, "1").unwrap();
        let mut cmd = std::process::Command::new(&mock_ffmpeg);
        cmd.stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        if let Some(bin_dir) = path_override {
            cmd.env("PATH", bin_dir);
        }
        let mut child = cmd.spawn().unwrap();
        let mut stdin = child.stdin.take().unwrap();
        for idx in 0..count {
            let body = vec![(idx as u8).wrapping_add(1); 128 + idx * 7];
            let hdr = format!(
                "--ffmpegframe\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
                body.len()
            );
            // Deliberately split header and body writes to exercise partial/short pipe reads.
            let split_hdr = hdr.len() / 2;
            stdin.write_all(&hdr.as_bytes()[..split_hdr]).unwrap();
            stdin.flush().unwrap();
            stdin.write_all(&hdr.as_bytes()[split_hdr..]).unwrap();
            let split_body = body.len() / 3;
            stdin.write_all(&body[..split_body]).unwrap();
            stdin.flush().unwrap();
            stdin.write_all(&body[split_body..]).unwrap();
            stdin.write_all(b"\r\n").unwrap();
            stdin.flush().unwrap();
        }
        drop(stdin);
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
        let lines = std::fs::read_to_string(&feed_log).unwrap_or_default().lines().count();
        assert_eq!(lines, count, "all {count} chunked frames must be logged");
    };

    // 1. Default PATH (uses python3 single-process reader when available)
    send_chunked_frames(None, 24);
    // 2. PATH without python3 (verifies zero-tr/zero-sed POSIX /bin/sh fallback)
    send_chunked_frames(Some(&no_py_bin), 8);

    // 3. Also verify FLV init + delta stdout output under non-swallow POSIX /bin/sh fallback
    let _ = std::fs::remove_file(&swallow_flag);
    let _ = std::fs::remove_file(&feed_log);
    let mut cmd = std::process::Command::new(&mock_ffmpeg);
    cmd.env("PATH", &no_py_bin)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped());
    let mut child = cmd.spawn().unwrap();
    {
        let mut stdin = child.stdin.take().unwrap();
        for _ in 0..2 {
            let body = [0xffu8, 0xd8u8, 0xffu8, 0xd9u8];
            let hdr = format!(
                "--ffmpegframe\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
                body.len()
            );
            stdin.write_all(hdr.as_bytes()).unwrap();
            stdin.write_all(&body).unwrap();
            stdin.write_all(b"\r\n").unwrap();
        }
    }
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    assert!(out.stdout.starts_with(b"FLV"), "expected FLV header from fallback");
    assert!(out.stdout.len() > 80, "expected FLV init + delta payload, got {} bytes", out.stdout.len());

    // 4. Counterexample for EOF mid-separator and EOF mid-body across BOTH python3 and POSIX fallback:
    //    only the complete first frame may be logged (1 line) and encoded (80 bytes FLV init, no fake delta).
    let assert_rejects_truncated_second_frame = |path_override: Option<&std::path::Path>, second_tail: &[u8]| {
        let _ = std::fs::remove_file(&swallow_flag);
        let _ = std::fs::remove_file(&feed_log);
        let mut cmd = std::process::Command::new(&mock_ffmpeg);
        cmd.stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        if let Some(bin_dir) = path_override {
            cmd.env("PATH", bin_dir);
        }
        let mut child = cmd.spawn().unwrap();
        {
            let mut stdin = child.stdin.take().unwrap();
            let body = [0xffu8, 0xd8u8, 0xffu8, 0xd9u8];
            let hdr = format!(
                "--ffmpegframe\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
                body.len()
            );
            stdin.write_all(hdr.as_bytes()).unwrap();
            stdin.write_all(&body).unwrap();
            stdin.write_all(b"\r\n").unwrap();

            // Second frame truncated before completing len + 2 bytes (either partial separator or partial body)
            stdin.write_all(hdr.as_bytes()).unwrap();
            stdin.write_all(second_tail).unwrap();
            stdin.flush().unwrap();
        }
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
        let lines = std::fs::read_to_string(&feed_log).unwrap_or_default().lines().count();
        assert_eq!(lines, 1, "truncated second frame must not be counted");
        assert_eq!(out.stdout.len(), 80, "truncated second frame must not emit delta FLV bytes");
    };

    // Truncated in trailing CRLF separator (4B body + single \r, missing \n)
    assert_rejects_truncated_second_frame(None, &[0xff, 0xd8, 0xff, 0xd9, b'\r']);
    assert_rejects_truncated_second_frame(Some(&no_py_bin), &[0xff, 0xd8, 0xff, 0xd9, b'\r']);
    // Truncated mid-body (only 2 of 4 bytes)
    assert_rejects_truncated_second_frame(None, &[0xff, 0xd8]);
    assert_rejects_truncated_second_frame(Some(&no_py_bin), &[0xff, 0xd8]);

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn h264_30fps_watchdog_waits_for_delayed_16th_frame_read_across_python3_and_posix_fallback() {
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-30fps-gate-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let mock_ffmpeg = dir.join("mock-ffmpeg");
    let mock_ffmpeg_no_py = dir.join("mock-ffmpeg-no-py");
    let feed_log = dir.join("feeds.log");
    let swallow_flag = dir.join("swallow.flag");
    let slow_frame16_flag = dir.join("slow16.flag");
    std::fs::write(&swallow_flag, "1").unwrap();
    std::fs::write(&slow_frame16_flag, "1").unwrap();

    write_mock_ffmpeg_script_with_options(MockFfmpegScriptOptions {
        path: &mock_ffmpeg,
        pid_file: None,
        feed_log: &feed_log,
        stall_flag: None,
        swallow_flag: &swallow_flag,
        crash_flag: None,
        delay_flag: None,
        slow_frame16_flag: Some(&slow_frame16_flag),
        slow_eof_flag: None,
        eof_flag: None,
    });

    let no_py_bin = create_no_python3_bin_dir(&dir);
    let wrapper = format!(
        "#!/bin/sh\nPATH={} exec {} \"$@\"\n",
        shell_single_quote_opt(Some(&no_py_bin)),
        shell_single_quote_opt(Some(&mock_ffmpeg)),
    );
    std::fs::write(&mock_ffmpeg_no_py, wrapper).unwrap();
    std::fs::set_permissions(&mock_ffmpeg_no_py, std::fs::Permissions::from_mode(0o755)).unwrap();

    let f1 = minimal_jpeg_with_dimensions(1280, 720);
    let mut f_alt = f1.clone();
    f_alt.push(0x01);
    let (_auth_tx, auth_rx) = watch::channel(true);

    for (label, ffmpeg_bin) in [("python3", &mock_ffmpeg), ("posix-fallback", &mock_ffmpeg_no_py)] {
        let _ = std::fs::remove_file(&feed_log);
        let hid_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
            Arc::new(GatedSequenceMockDriver {
                inner: SequenceMockDriver {
                    frames: vec![(f1.clone(), 1280, 720), (f_alt.clone(), 1280, 720)],
                    latest_raw: f1.clone(),
                    frame_interval: Duration::from_millis(35),
                    repeat_tail: true,
                    fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                    hid_count: Arc::clone(&hid_count),
                },
                feed_log: feed_log.clone(),
                gate_at_count: encoder::MAX_IN_FLIGHT_ENCODE_FRAMES,
                gate_timeout: Duration::from_millis(750),
            }),
            encoder::KvmEncoderOptions {
                ffmpeg_path: Some(ffmpeg_bin.to_string_lossy().to_string()),
                allow_constrained_1080p: false,
            },
        ));
        plugin.video.set_host_profile_for_test(encoder::HostProfile {
            cpu_cores: 8,
            arch: "x64".to_string(),
            mem_total_mib: Some(8192),
            mem_available_mib: Some(4096),
        });
        plugin.video.set_encoder_caps_for_test(encoder::FfmpegCapabilities {
            ffmpeg_bin: Some(ffmpeg_bin.to_string_lossy().to_string()),
            selected_h264: Some(encoder::KvmEncoderBackend::FfmpegVaapi),
            available_h264_encoders: vec![encoder::KvmEncoderBackend::FfmpegVaapi],
            vaapi_device: Some("/dev/dri/renderD128".to_string()),
            ..Default::default()
        });
        plugin.video.set_mem_available_probe_for_test(Arc::new(|| Some(4096)));
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();

        let started_at = std::time::Instant::now();
        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": format!("v-{label}"), "requestId": format!("rw-{label}"), "codec": "h264", "fps": 30 }),
            &out_tx,
            &auth_rx,
        );
        let init_st = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(init_st["fps"], json!(30), "{label}: must negotiate 30fps");

        let mut fb_msg: Option<Value> = None;
        let deadline = tokio::time::Instant::now() + Duration::from_millis(1_450);
        while tokio::time::Instant::now() < deadline {
            if let Ok(Some(ev)) = timeout(Duration::from_millis(200), out_rx.recv()).await {
                if ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_MJPEG) {
                    fb_msg = Some(ev);
                    break;
                }
            }
        }
        let elapsed = started_at.elapsed();
        assert!(fb_msg.is_some(), "{label}: must trigger MJPEG fallback before 1.45s");
        assert!(
            elapsed >= Duration::from_millis(700) && elapsed < Duration::from_millis(1_450),
            "{label}: expected gated 280ms 16th-frame delay to finish within [700ms, 1450ms), took {:?}",
            elapsed
        );
        let feeds_raw = std::fs::read_to_string(&feed_log).unwrap();
        assert_eq!(
            feeds_raw.lines().count(),
            encoder::MAX_IN_FLIGHT_ENCODE_FRAMES,
            "{label}: gated driver must preserve all 16 logged frames despite >200ms 16th-frame delay"
        );
        plugin.shutdown().await;
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn onekvm_v2_hid_binary_encoding_scaling_clamping_and_key_errors() {
    use super::one_kvm_v2::{
        encode_consumer_frame, encode_keyboard_frame, encode_mouse_abs_frame,
        encode_mouse_button_frame, encode_mouse_rel_frame, encode_mouse_scroll_frame,
        is_onekvm_v2_info_payload, resolve_usb_hid_key, scale_kvmd_abs_to_onekvm,
    };

    assert_eq!(scale_kvmd_abs_to_onekvm(-32_768), 0);
    assert_eq!(scale_kvmd_abs_to_onekvm(0), 16_384);
    assert_eq!(scale_kvmd_abs_to_onekvm(32_767), 32_767);
    assert_eq!(scale_kvmd_abs_to_onekvm(-100_000), 0);
    assert_eq!(scale_kvmd_abs_to_onekvm(100_000), 32_767);

    assert_eq!(encode_mouse_abs_frame(-32_768, 32_767), [2, 1, 0, 0, 0xff, 0x7f, 0]);
    assert_eq!(encode_mouse_rel_frame(-40_000, 40_000), [2, 0, 0x00, 0x80, 0xff, 0x7f, 0]);
    assert_eq!(encode_mouse_scroll_frame(-300), [2, 4, 0, 0, 0, 0, 0x80]);
    assert_eq!(encode_mouse_scroll_frame(300), [2, 4, 0, 0, 0, 0, 0x7f]);
    assert_eq!(encode_mouse_button_frame("left", true).unwrap(), [2, 2, 0, 0, 0, 0, 0]);
    assert_eq!(encode_mouse_button_frame("middle", false).unwrap(), [2, 3, 0, 0, 0, 0, 1]);
    assert_eq!(encode_mouse_button_frame("right", true).unwrap(), [2, 2, 0, 0, 0, 0, 2]);
    assert_eq!(
        encode_mouse_button_frame("back", true).unwrap_err().code,
        KVM_ERROR_INVALID_REQUEST
    );

    assert_eq!(encode_keyboard_frame(true, 4, 0x02), [1, 0, 4, 2]);
    assert_eq!(encode_keyboard_frame(false, 4, 0), [1, 1, 4, 0]);
    assert_eq!(encode_consumer_frame(0x00e9), [3, 0xe9, 0x00]);

    assert_eq!(resolve_usb_hid_key("a").unwrap(), (4, 0));
    assert_eq!(resolve_usb_hid_key("ControlLeft").unwrap(), (224, 0x01));
    assert_eq!(resolve_usb_hid_key("ShiftRight").unwrap(), (229, 0x20));
    assert_eq!(resolve_usb_hid_key("IntlBackslash").unwrap(), (100, 0));
    assert_eq!(resolve_usb_hid_key("F24").unwrap(), (115, 0));
    assert_eq!(
        resolve_usb_hid_key("NonExistentMagicKey").unwrap_err().code,
        KVM_ERROR_INVALID_REQUEST
    );

    // Classic kvmd and modern One-KVM payloads remain mutually exclusive.
    assert!(!is_onekvm_v2_info_payload(&json!({
        "ok": true,
        "result": { "system": { "kvmd": { "version": "3.0" } } }
    })));
    assert!(is_onekvm_v2_info_payload(&json!({
        "version": "0.2.9",
        "platform": { "mode": "linux" },
        "capabilities": { "video": { "available": true } }
    })));
}

fn find_http_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4)
}

fn parse_http_content_length(head: &str) -> usize {
    head.lines()
        .find_map(|line| {
            let (name, val) = line.split_once(':')?;
            if name.trim().eq_ignore_ascii_case("content-length") {
                val.trim().parse::<usize>().ok()
            } else {
                None
            }
        })
        .unwrap_or(0)
}

async fn peek_http_request_head(stream: &tokio::net::TcpStream) -> Option<String> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    let mut peek = vec![0u8; 4096];
    loop {
        match stream.peek(&mut peek).await {
            Ok(0) => return None,
            Ok(n) => {
                if find_http_header_end(&peek[..n]).is_some() {
                    return Some(String::from_utf8_lossy(&peek[..n]).into_owned());
                }
                if n == peek.len() && peek.len() < 16 * 1024 {
                    peek.resize(peek.len() * 2, 0);
                    continue;
                }
                if n == peek.len() || tokio::time::Instant::now() >= deadline {
                    return Some(String::from_utf8_lossy(&peek[..n]).into_owned());
                }
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            Err(_) => return None,
        }
    }
}

async fn read_http_request(stream: &mut tokio::net::TcpStream) -> Option<String> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let mut header_end: Option<usize> = None;
    let mut expected_total: Option<usize> = None;
    loop {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if header_end.is_none() {
            if let Some(end) = find_http_header_end(&buf) {
                header_end = Some(end);
                let head = String::from_utf8_lossy(&buf[..end]);
                expected_total = Some(end + parse_http_content_length(&head));
            }
        }
        if let Some(total) = expected_total {
            if buf.len() >= total {
                break;
            }
        }
        if buf.len() >= 64 * 1024 {
            break;
        }
    }
    if buf.is_empty() {
        None
    } else {
        Some(String::from_utf8_lossy(&buf).into_owned())
    }
}

async fn send_http_response_and_close(
    stream: &mut tokio::net::TcpStream,
    headers: &[u8],
    body: &[u8],
) {
    let _ = stream.write_all(headers).await;
    if !body.is_empty() {
        let _ = stream.write_all(body).await;
    }
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
    let deadline = tokio::time::Instant::now() + Duration::from_millis(100);
    let mut sink = [0u8; 256];
    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        if rem.is_zero() {
            break;
        }
        match tokio::time::timeout(rem, stream.read(&mut sink)).await {
            Ok(Ok(0)) | Ok(Err(_)) | Err(_) => break,
            Ok(Ok(_)) => continue,
        }
    }
}

#[tokio::test]
async fn onekvm_v2_probe_auth_fallback_snapshot_stream_ws_hid_msd_and_atx() {
    use futures_util::{SinkExt, StreamExt};

    #[derive(Default)]
    struct MockOneKvmState {
        snapshot_503: bool,
        msd_unavailable: bool,
        hid_ws_next_status: u8,
        hid_ws_fail_connect: bool,
        atx_power_status: String,
        images: Vec<Value>,
        mounted_media: Vec<Value>,
        login_calls: usize,
        auth_failures: usize,
        ws_cookies: Vec<String>,
        ws_frames: Vec<Vec<u8>>,
        msd_actions: Vec<String>,
        atx_actions: Vec<String>,
        mjpeg_open_count: usize,
        mjpeg_active_clients: usize,
    }

    let state = Arc::new(StdMutex::new(MockOneKvmState {
        atx_power_status: "off".to_string(),
        images: vec![json!({ "id": "img_1", "name": "boot.iso", "size": 1024 })],
        ..Default::default()
    }));
    let (msd_ev_tx, _) = tokio::sync::broadcast::channel::<Value>(16);
    let frame1 = minimal_jpeg_with_dimensions(1920, 1080);
    let mut frame2 = minimal_jpeg_with_dimensions(1920, 1080);
    frame2.push(0x01);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");

    let srv_state = Arc::clone(&state);
    let msd_ev_srv = msd_ev_tx.clone();
    let f1_srv = frame1.clone();
    let f2_srv = frame2.clone();
    let server_handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let st = Arc::clone(&srv_state);
            let msd_tx = msd_ev_srv.clone();
            let f1 = f1_srv.clone();
            let f2 = f2_srv.clone();
            tokio::spawn(async move {
                let Some(head_preview) = peek_http_request_head(&stream).await else {
                    return;
                };
                if (head_preview.starts_with("GET /api/ws/hid ") || head_preview.starts_with("GET /api/ws "))
                    && head_preview.to_ascii_lowercase().contains("upgrade: websocket")
                {
                    let is_hid = head_preview.starts_with("GET /api/ws/hid ");
                    let has_cookie = head_preview.lines().any(|l| {
                        l.to_ascii_lowercase().starts_with("cookie:")
                            && l.contains("one_kvm_session=tok123")
                    });
                    if !has_cookie {
                        let _ = read_http_request(&mut stream).await;
                        send_http_response_and_close(
                            &mut stream,
                            b"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                            &[],
                        )
                        .await;
                        return;
                    }
                    let cookie_line = head_preview
                        .lines()
                        .find(|l| l.to_ascii_lowercase().starts_with("cookie:"))
                        .unwrap_or("")
                        .to_string();
                    if !is_hid {
                        let Ok(mut ws_stream) = tokio_tungstenite::accept_async(stream).await else {
                            return;
                        };
                        let mut rx: Option<tokio::sync::broadcast::Receiver<Value>> = None;
                        loop {
                            tokio::select! {
                                msg = ws_stream.next() => {
                                    match msg {
                                        Some(Ok(tokio_tungstenite::tungstenite::Message::Text(txt))) => {
                                            if let Ok(v) = serde_json::from_str::<Value>(txt.as_str()) {
                                                let has_topic = v.get("type").and_then(|t| t.as_str()) == Some("subscribe")
                                                    && v.get("payload").and_then(|p| p.get("topics")).and_then(|t| t.as_array())
                                                        .is_some_and(|arr| arr.iter().any(|x| x.as_str() == Some("msd.download_progress")));
                                                if has_topic && rx.is_none() {
                                                    rx = Some(msd_tx.subscribe());
                                                }
                                            }
                                        }
                                        Some(Ok(tokio_tungstenite::tungstenite::Message::Ping(p))) => {
                                            let _ = ws_stream.send(tokio_tungstenite::tungstenite::Message::Pong(p)).await;
                                        }
                                        Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_))) | None | Some(Err(_)) => break,
                                        _ => {}
                                    }
                                }
                                ev = async {
                                    match rx.as_mut() {
                                        Some(r) => r.recv().await,
                                        None => std::future::pending().await,
                                    }
                                } => {
                                    if let Ok(val) = ev {
                                        let _ = ws_stream.send(tokio_tungstenite::tungstenite::Message::Text(val.to_string().into())).await;
                                    }
                                }
                            }
                        }
                        return;
                    }
                    let fail_connect = {
                        let mut g = st.lock().unwrap();
                        g.ws_cookies.push(cookie_line);
                        g.hid_ws_fail_connect
                    };
                    let Ok(mut ws_stream) = tokio_tungstenite::accept_async(stream).await else {
                        return;
                    };
                    let initial_status = if fail_connect { 1u8 } else { 0u8 };
                    let _ = ws_stream
                        .send(tokio_tungstenite::tungstenite::Message::Binary(
                            vec![initial_status].into(),
                        ))
                        .await;
                    if fail_connect {
                        let _ = ws_stream.close(None).await;
                        return;
                    }
                    while let Some(Ok(msg)) = ws_stream.next().await {
                        match msg {
                            tokio_tungstenite::tungstenite::Message::Binary(bytes) => {
                                let next_st = {
                                    let mut g = st.lock().unwrap();
                                    g.ws_frames.push(bytes.to_vec());
                                    let reply = g.hid_ws_next_status;
                                    g.hid_ws_next_status = 0;
                                    reply
                                };
                                if next_st != 0 {
                                    let _ = ws_stream
                                        .send(tokio_tungstenite::tungstenite::Message::Binary(
                                            vec![next_st].into(),
                                        ))
                                        .await;
                                }
                            }
                            tokio_tungstenite::tungstenite::Message::Ping(p) => {
                                let _ = ws_stream
                                    .send(tokio_tungstenite::tungstenite::Message::Pong(p))
                                    .await;
                            }
                            tokio_tungstenite::tungstenite::Message::Close(_) => break,
                            _ => {}
                        }
                    }
                    return;
                }

                let mut raw = Vec::new();
                let mut chunk = [0u8; 4096];
                let hend = loop {
                    let Ok(r) = stream.read(&mut chunk).await else {
                        return;
                    };
                    if r == 0 {
                        return;
                    }
                    raw.extend_from_slice(&chunk[..r]);
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos;
                    }
                };
                let head_str = String::from_utf8_lossy(&raw[..hend]).to_string();
                let mut lines = head_str.lines();
                let req_line = lines.next().unwrap_or("");
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or("GET").to_string();
                let path = parts.next().unwrap_or("/").to_string();
                let mut content_len = 0usize;
                let mut content_type = String::new();
                let mut cookie_hdr = String::new();
                for l in lines {
                    if let Some((k, v)) = l.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            content_len = v.trim().parse().unwrap_or(0);
                        } else if k.trim().eq_ignore_ascii_case("content-type") {
                            content_type = v.trim().to_ascii_lowercase();
                        } else if k.trim().eq_ignore_ascii_case("cookie") {
                            cookie_hdr = v.trim().to_string();
                        }
                    }
                }
                while raw.len() < hend + 4 + content_len {
                    let Ok(r) = stream.read(&mut chunk).await else {
                        return;
                    };
                    if r == 0 {
                        break;
                    }
                    raw.extend_from_slice(&chunk[..r]);
                }
                let body_str = String::from_utf8_lossy(
                    &raw[hend + 4..raw.len().min(hend + 4 + content_len)],
                )
                .to_string();

                let authed = cookie_hdr.contains("one_kvm_session=tok123");
                if path == "/api/auth/login" && method == "POST" {
                    st.lock().unwrap().login_calls += 1;
                    if !content_type.contains("application/json") {
                        let msg = b"Expected request with Content-Type: application/json";
                        let hdr = format!(
                            "HTTP/1.1 415 Unsupported Media Type\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                            msg.len()
                        );
                        let _ = stream.write_all(hdr.as_bytes()).await;
                        let _ = stream.write_all(msg).await;
                        return;
                    }
                    let v: Value = serde_json::from_str(&body_str).unwrap_or(Value::Null);
                    if v.get("username").and_then(|x| x.as_str()) == Some("mock-kvm-user")
                        && v.get("password").and_then(|x| x.as_str()) == Some("mock-kvm-pass-123")
                    {
                        let body = serde_json::to_vec(&json!({ "next": "authenticated" })).unwrap();
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nSet-Cookie: one_kvm_session=tok123; Path=/; HttpOnly\r\nContent-Length: {}\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(hdr.as_bytes()).await;
                        let _ = stream.write_all(&body).await;
                    } else {
                        st.lock().unwrap().auth_failures += 1;
                        let body = b"{\"error\":\"invalid_credentials\"}";
                        let hdr = format!(
                            "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(hdr.as_bytes()).await;
                        let _ = stream.write_all(body).await;
                    }
                    return;
                }

                if !authed {
                    let _ = stream
                        .write_all(b"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                        .await;
                    return;
                }

                let (snap_503, msd_unavail) = {
                    let g = st.lock().unwrap();
                    (g.snapshot_503, g.msd_unavailable)
                };

                if path == "/api/stream/mjpeg" && method == "GET" {
                    {
                        let mut g = st.lock().unwrap();
                        g.mjpeg_open_count += 1;
                        g.mjpeg_active_clients += 1;
                    }
                    let hdr = "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=frame\r\n\r\n";
                    if stream.write_all(hdr.as_bytes()).await.is_ok() {
                        for frame in [f1.clone(), f2.clone()] {
                            let part = format!(
                                "--frame\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
                                frame.len()
                            );
                            if stream.write_all(part.as_bytes()).await.is_err()
                                || stream.write_all(&frame).await.is_err()
                                || stream.write_all(b"\r\n").await.is_err()
                            {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(25)).await;
                        }
                        let mut sink_buf = [0u8; 64];
                        for _ in 0..40 {
                            match timeout(Duration::from_millis(50), stream.read(&mut sink_buf)).await
                            {
                                Ok(Ok(0)) | Ok(Err(_)) => break,
                                _ => {
                                    let part = format!(
                                        "--frame\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
                                        f2.len()
                                    );
                                    if stream.write_all(part.as_bytes()).await.is_err()
                                        || stream.write_all(&f2).await.is_err()
                                        || stream.write_all(b"\r\n").await.is_err()
                                    {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    let mut g = st.lock().unwrap();
                    g.mjpeg_active_clients = g.mjpeg_active_clients.saturating_sub(1);
                    return;
                }

                if path == "/api/snapshot" && method == "GET" {
                    if snap_503 {
                        let msg = b"No frame available";
                        let hdr = format!(
                            "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                            msg.len()
                        );
                        let _ = stream.write_all(hdr.as_bytes()).await;
                        let _ = stream.write_all(msg).await;
                    } else {
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
                            f1.len()
                        );
                        let _ = stream.write_all(hdr.as_bytes()).await;
                        let _ = stream.write_all(&f1).await;
                    }
                    return;
                }

                let (status, json_body) = match (method.as_str(), path.as_str()) {
                    ("GET", "/api/info") => (
                        200,
                        json!({
                            "version": "0.2.9",
                            "initialized": true,
                            "platform": { "mode": "linux", "otg": { "available": !msd_unavail } },
                            "capabilities": {
                                "video": { "available": true, "backend": "/dev/video1" },
                                "hid": { "available": true, "backend": "Otg" },
                                "msd": { "available": !msd_unavail },
                                "atx": { "available": true, "backend": "Gpio" }
                            }
                        }),
                    ),
                    ("GET", "/api/stream/status") => (
                        200,
                        json!({ "state": "ready", "format": "MJPEG", "resolution": [1920, 1080], "clients": 0 }),
                    ),
                    ("GET", "/api/hid/status") => (
                        200,
                        json!({ "available": true, "backend": "otg", "online": true }),
                    ),
                    ("GET", "/api/msd/status") => {
                        let mounted = st.lock().unwrap().mounted_media.clone();
                        (
                            200,
                            if msd_unavail {
                                json!({ "available": false, "state": { "available": false } })
                            } else {
                                json!({
                                    "available": true,
                                    "state": {
                                        "available": true,
                                        "disk_mode": "single",
                                        "mounted_count": mounted.len(),
                                        "mounted_media": mounted
                                    }
                                })
                            },
                        )
                    }
                    ("GET", "/api/msd/images") => (
                        200,
                        Value::Array(st.lock().unwrap().images.clone()),
                    ),
                    ("POST", "/api/msd/images/download") => {
                        {
                            let mut g = st.lock().unwrap();
                            g.msd_actions.push(format!("download:{body_str}"));
                            if !g.images.iter().any(|i| i.get("name").and_then(|v| v.as_str()) == Some("boot.iso")) {
                                g.images.push(json!({ "id": "img_1", "name": "boot.iso", "size": 1024 }));
                            }
                        }
                        let msd_tx_bg = msd_tx.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(25)).await;
                            let _ = msd_tx_bg.send(json!({
                                "event": "msd.download_progress",
                                "data": { "download_id": "dl_1", "filename": "boot.iso", "status": "completed", "progress_pct": 100.0 }
                            }));
                        });
                        (200, json!({ "download_id": "dl_1", "status": "started" }))
                    }
                    ("POST", "/api/msd/images/img_1/mount") => {
                        let req_v: Value = serde_json::from_str(&body_str).unwrap_or(Value::Null);
                        let cdrom = req_v.get("cdrom").and_then(|v| v.as_bool()).unwrap_or(true);
                        let mut g = st.lock().unwrap();
                        g.msd_actions.push(format!("mount:{body_str}"));
                        g.mounted_media = vec![json!({ "id": "img_1", "name": "boot.iso", "kind": "image", "cdrom": cdrom })];
                        (200, json!({ "mounted": true }))
                    }
                    ("DELETE", "/api/msd/images/img_1/mount") => {
                        let mut g = st.lock().unwrap();
                        g.msd_actions.push("unmount:img_1".to_string());
                        g.mounted_media.clear();
                        (200, json!({ "unmounted": true }))
                    }
                    ("DELETE", "/api/msd/images/img_1") => {
                        let mut g = st.lock().unwrap();
                        g.msd_actions.push("delete:img_1".to_string());
                        g.images.retain(|i| i.get("id").and_then(|v| v.as_str()) != Some("img_1"));
                        (200, json!({ "deleted": true }))
                    }
                    ("GET", "/api/atx/status") => {
                        let pwr = st.lock().unwrap().atx_power_status.clone();
                        (
                            200,
                            json!({ "available": true, "backend": "gpio", "power_status": pwr, "hdd_status": "unknown" }),
                        )
                    }
                    ("POST", "/api/atx/power") => {
                        st.lock().unwrap().atx_actions.push(body_str.clone());
                        (200, json!({ "ok": true }))
                    }
                    _ => (404, json!({ "error": "not_found" })),
                };
                let bytes = serde_json::to_vec(&json_body).unwrap();
                let hdr = format!(
                    "HTTP/1.1 {status} OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                    bytes.len()
                );
                let _ = stream.write_all(hdr.as_bytes()).await;
                let _ = stream.write_all(&bytes).await;
            });
        }
    });

    // 1. Test wrong password fails immediately with AUTH_FAILED (without retry flooding).
    let mut bad_cfg = KvmConfig::with_explicit_url(&base_url);
    bad_cfg.username = Some("mock-kvm-user".to_string());
    bad_cfg.password = Some("wrong".to_string());
    let bad_driver = create_kvm_driver(bad_cfg);
    let bad_probe = bad_driver.probe().await;
    assert!(!bad_probe.available);
    assert_eq!(bad_probe.diagnostic_error.unwrap().code, KVM_ERROR_AUTH_FAILED);
    assert_eq!(state.lock().unwrap().auth_failures, 1);

    // 2. Test both driver=auto and driver=onekvm recognize modern One-KVM v2 via 415 -> JSON login fallback.
    for drv_mode in [KVM_BACKEND_AUTO, KVM_BACKEND_ONEKVM] {
        let mut cfg = KvmConfig::with_explicit_url(&base_url);
        cfg.driver = drv_mode.to_string();
        cfg.username = Some("mock-kvm-user".to_string());
        cfg.password = Some("mock-kvm-pass-123".to_string());
        let driver = create_kvm_driver(cfg);
        let probe = driver.probe().await;
        assert!(probe.available, "mode {drv_mode} should detect modern One-KVM");
        assert_eq!(probe.backend.as_deref(), Some(KVM_BACKEND_ONEKVM));
        assert!(probe.video_mjpeg);
        assert!(probe.hid);
        assert!(probe.msd);
        assert!(!probe.msd_non_otg);
        assert!(probe.atx);
    }

    let mut cfg = KvmConfig::with_explicit_url(&base_url);
    cfg.driver = KVM_BACKEND_AUTO.to_string();
    cfg.username = Some("mock-kvm-user".to_string());
    cfg.password = Some("mock-kvm-pass-123".to_string());
    let driver = create_kvm_driver(cfg);
    assert!(driver.probe().await.available);

    // 3. Video: snapshot 200 OK + 503 MJPEG fallback (closes client cleanly) + live stream
    let snap_direct = driver.snapshot().await.unwrap();
    assert_eq!(snap_direct.width, Some(1920));
    assert_eq!(snap_direct.height, Some(1080));

    state.lock().unwrap().snapshot_503 = true;
    let snap_fb = driver.snapshot().await.unwrap();
    assert_eq!(snap_fb.jpeg_bytes, frame1);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(state.lock().unwrap().mjpeg_active_clients, 0, "503 snapshot fallback must drop stream client");
    state.lock().unwrap().snapshot_503 = false;

    let (ftx, mut frx) = mpsc::channel(4);
    let (stx, srx) = watch::channel(false);
    let d_stream = Arc::clone(&driver);
    let st_task = tokio::spawn(async move { d_stream.start_stream(ftx, srx).await });
    let got1 = timeout(Duration::from_secs(2), frx.recv()).await.unwrap().unwrap().unwrap();
    let got2 = timeout(Duration::from_secs(2), frx.recv()).await.unwrap().unwrap().unwrap();
    assert_eq!(got1.jpeg_bytes, frame1);
    assert_eq!(got2.jpeg_bytes, frame2);
    let _ = stx.send(true);
    st_task.await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(state.lock().unwrap().mjpeg_active_clients, 0, "stopped stream must close client");

    // 4. WS Binary HID (mouse abs/rel/button/wheel, modifier+key, TypeText, and status 1/2 errors)
    driver.send_hid(KvmHidCommand::MouseMoveAbs { x: 32_767, y: -32_768 }).await.unwrap();
    driver.send_hid(KvmHidCommand::MouseMoveRel { dx: -10, dy: 25 }).await.unwrap();
    driver.send_hid(KvmHidCommand::MouseButton { button: "left".to_string(), action: KvmInputAction::Click }).await.unwrap();
    driver.send_hid(KvmHidCommand::MouseWheel { delta_x: 0, delta_y: -3 }).await.unwrap();
    driver.send_hid(KvmHidCommand::Key { key: "ShiftLeft".to_string(), action: KvmInputAction::Pressed }).await.unwrap();
    driver.send_hid(KvmHidCommand::Key { key: "KeyA".to_string(), action: KvmInputAction::Click }).await.unwrap();
    driver.send_hid(KvmHidCommand::Key { key: "ShiftLeft".to_string(), action: KvmInputAction::Released }).await.unwrap();
    driver.send_hid(KvmHidCommand::TypeText { text: "a!".to_string() }).await.unwrap();

    {
        let g = state.lock().unwrap();
        assert!(!g.ws_cookies.is_empty());
        assert_eq!(g.ws_frames[0], vec![2, 1, 0xff, 0x7f, 0, 0, 0]);
        assert_eq!(g.ws_frames[1], vec![2, 0, (-10i16).to_le_bytes()[0], (-10i16).to_le_bytes()[1], 25, 0, 0]);
        assert_eq!(g.ws_frames[2], vec![2, 2, 0, 0, 0, 0, 0]);
        assert_eq!(g.ws_frames[3], vec![2, 3, 0, 0, 0, 0, 0]);
        assert_eq!(g.ws_frames[4], vec![2, 4, 0, 0, 0, 0, (-3i8) as u8]);
        assert_eq!(g.ws_frames[5], vec![1, 0, 225, 0x02]);
        assert_eq!(g.ws_frames[6], vec![1, 0, 4, 0x02]);
        assert_eq!(g.ws_frames[7], vec![1, 1, 4, 0x02]);
        assert_eq!(g.ws_frames[8], vec![1, 1, 225, 0x00]);
    }

    // Server invalid packet (byte 2) surfaces KVM_ERROR_INVALID_REQUEST
    state.lock().unwrap().hid_ws_next_status = 2;
    let invalid_err = driver
        .send_hid(KvmHidCommand::Key { key: "Enter".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap_err();
    assert_eq!(invalid_err.code, KVM_ERROR_INVALID_REQUEST);

    // Server hidUnavailable (byte 1) surfaces KVM_ERROR_KVM_UNAVAILABLE without panic
    state.lock().unwrap().hid_ws_next_status = 1;
    let unavail_err = driver
        .send_hid(KvmHidCommand::Key { key: "Enter".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap_err();
    assert_eq!(unavail_err.code, KVM_ERROR_KVM_UNAVAILABLE);

    // 5. MSD actions + classic client drive/storage projection
    let msd_st = driver
        .msd(super::driver::KvmMsdRequest { action: "status".to_string(), image: None, url: None, mode: None })
        .await
        .unwrap();
    assert_eq!(msd_st["state"]["disk_mode"], json!("single"));
    assert_eq!(msd_st["drive"]["connected"], json!(false));
    let msd_ls = driver
        .msd(super::driver::KvmMsdRequest { action: "list".to_string(), image: None, url: None, mode: None })
        .await
        .unwrap();
    assert_eq!(msd_ls["images"][0]["id"], json!("img_1"));
    assert_eq!(msd_ls["storage"]["images"][0]["name"], json!("boot.iso"));
    driver
        .msd(super::driver::KvmMsdRequest {
            action: "upload_url".to_string(),
            image: Some("boot.iso".to_string()),
            url: Some("https://example.com/boot.iso".to_string()),
            mode: None,
        })
        .await
        .unwrap();
    driver
        .msd(super::driver::KvmMsdRequest {
            action: "mount".to_string(),
            image: Some("boot.iso".to_string()),
            url: None,
            mode: Some("flash".to_string()),
        })
        .await
        .unwrap();
    let mounted_ls = driver
        .msd(super::driver::KvmMsdRequest { action: "list".to_string(), image: None, url: None, mode: None })
        .await
        .unwrap();
    assert_eq!(mounted_ls["drive"]["connected"], json!(true));
    assert_eq!(mounted_ls["drive"]["image"], json!("boot.iso"));
    assert_eq!(mounted_ls["drive"]["cdrom"], json!(false));
    assert_eq!(mounted_ls["state"]["mounted_media"][0]["name"], json!("boot.iso"));
    driver
        .msd(super::driver::KvmMsdRequest { action: "unmount".to_string(), image: None, url: None, mode: None })
        .await
        .unwrap();
    let unmounted_ls = driver
        .msd(super::driver::KvmMsdRequest { action: "list".to_string(), image: None, url: None, mode: None })
        .await
        .unwrap();
    assert_eq!(unmounted_ls["drive"]["connected"], json!(false));
    assert_eq!(unmounted_ls["drive"]["image"], Value::Null);
    driver
        .msd(super::driver::KvmMsdRequest { action: "remove".to_string(), image: Some("boot.iso".to_string()), url: None, mode: None })
        .await
        .unwrap();
    {
        let g = state.lock().unwrap();
        assert!(g.msd_actions.iter().any(|a| a.contains("download:") && a.contains("boot.iso")));
        assert!(g.msd_actions.iter().any(|a| a.contains("mount:") && a.contains("\"cdrom\":false")));
        assert!(g.msd_actions.iter().any(|a| a == "unmount:img_1"));
        assert!(g.msd_actions.iter().any(|a| a == "delete:img_1"));
    }

    // 6. ATX actions + leds projection across off / on / unknown
    let atx_st = driver.atx("status".to_string()).await.unwrap();
    assert_eq!(atx_st["backend"], json!("gpio"));
    assert_eq!(atx_st["leds"]["power"], json!(false));
    assert_eq!(atx_st["leds"]["hdd"], Value::Null);
    state.lock().unwrap().atx_power_status = "on".to_string();
    assert_eq!(driver.atx("status".to_string()).await.unwrap()["leds"]["power"], json!(true));
    state.lock().unwrap().atx_power_status = "unknown".to_string();
    assert_eq!(driver.atx("status".to_string()).await.unwrap()["leds"]["power"], Value::Null);
    driver.atx("power".to_string()).await.unwrap();
    driver.atx("power_long".to_string()).await.unwrap();
    driver.atx("reset".to_string()).await.unwrap();
    {
        let g = state.lock().unwrap();
        assert_eq!(g.atx_actions.len(), 3);
        assert!(g.atx_actions[0].contains("\"short\""));
        assert!(g.atx_actions[1].contains("\"long\""));
        assert!(g.atx_actions[2].contains("\"reset\""));
    }

    // 7. Non-OTG / unavailable MSD surfaces KVM_ERROR_MSD_UNAVAILABLE_NON_OTG cleanly
    state.lock().unwrap().msd_unavailable = true;
    let re_probe = driver.probe().await;
    assert!(!re_probe.msd);
    assert!(re_probe.msd_non_otg);
    let msd_err = driver
        .msd(super::driver::KvmMsdRequest { action: "status".to_string(), image: None, url: None, mode: None })
        .await
        .unwrap_err();
    assert_eq!(msd_err.code, KVM_ERROR_MSD_UNAVAILABLE_NON_OTG);

    // 8. SSRF policy blocks non-loopback endpoints when allow_non_loopback=false
    let mut ssrf_cfg = KvmConfig::with_explicit_url("https://198.51.100.42");
    ssrf_cfg.allow_non_loopback = false;
    let ssrf_probe = create_kvm_driver(ssrf_cfg).probe().await;
    assert!(!ssrf_probe.available);
    assert_eq!(ssrf_probe.diagnostic_error.unwrap().code, KVM_ERROR_SSRF_BLOCKED);

    server_handle.abort();
}

#[ignore = "live hardware integration test; requires IMCODES_LIVE_KVM_URL/USER/PASSWORD env"]
#[tokio::test]
async fn live_onekvm_end_to_end_including_h264() {
    let url = std::env::var("IMCODES_LIVE_KVM_URL").expect("IMCODES_LIVE_KVM_URL required");
    let user = std::env::var("IMCODES_LIVE_KVM_USER").expect("IMCODES_LIVE_KVM_USER required");
    let passwd =
        std::env::var("IMCODES_LIVE_KVM_PASSWORD").expect("IMCODES_LIVE_KVM_PASSWORD required");

    // 1. Verify strict TLS fails on self-signed cert when allow_insecure_tls=false
    let mut strict_cfg = KvmConfig::with_explicit_url(&url);
    strict_cfg.allow_non_loopback = true;
    strict_cfg.allow_insecure_tls = false;
    strict_cfg.username = Some(user.clone());
    strict_cfg.password = Some(passwd.clone());
    assert!(!create_kvm_driver(strict_cfg).probe().await.available);

    // 2. Verify wrong credentials return KVM_ERROR_AUTH_FAILED
    let mut bad_cfg = KvmConfig::with_explicit_url(&url);
    bad_cfg.allow_non_loopback = true;
    bad_cfg.allow_insecure_tls = true;
    bad_cfg.username = Some(user.clone());
    bad_cfg.password = Some("definitely-wrong-password-123".to_string());
    let bad_probe = create_kvm_driver(bad_cfg).probe().await;
    assert!(!bad_probe.available);
    assert_eq!(bad_probe.diagnostic_error.unwrap().code, KVM_ERROR_AUTH_FAILED);

    // 3. Probe under both auto and onekvm
    for drv_mode in [KVM_BACKEND_AUTO, KVM_BACKEND_ONEKVM] {
        let mut cfg = KvmConfig::with_explicit_url(&url);
        cfg.driver = drv_mode.to_string();
        cfg.allow_non_loopback = true;
        cfg.allow_insecure_tls = true;
        cfg.username = Some(user.clone());
        cfg.password = Some(passwd.clone());
        let p = create_kvm_driver(cfg).probe().await;
        assert!(p.available, "live One-KVM probe failed under driver={drv_mode}");
        assert_eq!(p.backend.as_deref(), Some(KVM_BACKEND_ONEKVM));
        assert!(p.video_mjpeg);
        assert!(p.hid);
        assert!(p.msd && !p.msd_non_otg);
        assert!(p.atx);
        println!("LIVE_PROBE[{drv_mode}]: {:?}", p.to_capability_vec());
    }

    // Main live driver session
    let mut cfg = KvmConfig::with_explicit_url(&url);
    cfg.driver = KVM_BACKEND_AUTO.to_string();
    cfg.allow_non_loopback = true;
    cfg.allow_insecure_tls = true;
    cfg.username = Some(user.clone());
    cfg.password = Some(passwd.clone());
    let compat = Arc::new(super::kvmd_driver::KvmdCompatDriver::new(cfg));
    let probed = compat.probe().await;
    assert!(probed.available);

    // 4. Snapshot check
    let snap = compat.snapshot().await.unwrap();
    assert!(snap.jpeg_bytes.starts_with(&[0xFF, 0xD8]) && snap.jpeg_bytes.len() > 1000);
    println!(
        "LIVE_SNAPSHOT: bytes={} width={:?} height={:?}",
        snap.jpeg_bytes.len(),
        snap.width,
        snap.height
    );

    // 5. Raw MJPEG stream (3+ frames + clean stop)
    let (ftx, mut frx) = mpsc::channel(8);
    let (stx, srx) = watch::channel(false);
    let c_stream = Arc::clone(&compat);
    let stream_task = tokio::spawn(async move { c_stream.start_stream(ftx, srx).await });
    let mut raw_count = 0usize;
    while raw_count < 3 {
        let frame = timeout(Duration::from_secs(5), frx.recv())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(frame.jpeg_bytes.starts_with(&[0xFF, 0xD8]));
        raw_count += 1;
    }
    let _ = stx.send(true);
    stream_task.await.unwrap().unwrap();
    println!("LIVE_MJPEG_STREAM: received={raw_count} frames and stopped cleanly");

    // 6. Read-only MSD (status + list) & ATX (status only - NEVER trigger power actions!)
    let msd_st = compat
        .msd(super::driver::KvmMsdRequest { action: "status".to_string(), image: None, url: None, mode: None })
        .await
        .unwrap();
    let msd_ls = compat
        .msd(super::driver::KvmMsdRequest { action: "list".to_string(), image: None, url: None, mode: None })
        .await
        .unwrap();
    let atx_st = compat.atx("status".to_string()).await.unwrap();
    println!("LIVE_MSD_STATUS: {msd_st}");
    println!("LIVE_MSD_IMAGES: {msd_ls}");
    println!("LIVE_ATX_STATUS: {atx_st}");

    // 7. Live /api/hid/status (UDC state) + WSS /api/ws/hid genuine handshake byte check
    let hid_status = compat.test_onekvm_hid_status().await.unwrap();
    println!("LIVE_HID_STATUS: {hid_status}");
    assert!(hid_status.get("available").and_then(|v| v.as_bool()) == Some(true));
    let ws_status = compat.test_onekvm_hid_ws_handshake().await.unwrap();
    println!("LIVE_WS_HID_HANDSHAKE: initial_status_byte={ws_status}");
    compat.test_disconnect_onekvm_hid_ws().await;

    // 8. Real end-to-end H.264 pipeline via KvmPlugin + /usr/bin/ffmpeg + ffprobe verification
    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        compat.clone(),
        encoder::KvmEncoderOptions {
            ffmpeg_path: Some("/usr/bin/ffmpeg".to_string()),
            allow_constrained_1080p: true,
        },
    ));
    let _ = plugin.probe_capabilities().await;
    let (_auth_tx, auth_rx) = watch::channel(true);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let q = plugin.frame_queue();

    // 8a. Live H.264 stream from live One-KVM target (SPS/PPS + IDR + real delta P-frames + ffprobe -count_frames)
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "live-h264", "requestId": "req-h264", "codec": "h264", "fps": 15 }),
        &out_tx,
        &auth_rx,
    );
    let start_state = timeout(Duration::from_secs(5), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    println!("LIVE_H264_START_STATE: {start_state}");
    assert_eq!(start_state.get("state").and_then(|v| v.as_str()), Some(KVM_STREAM_STATE_STREAMING));
    assert_eq!(start_state.get("codec").and_then(|v| v.as_str()), Some(KVM_VIDEO_CODEC_H264));

    let mut annexb_stream = Vec::new();
    let mut h264_keyframes = 0usize;
    let mut h264_deltas = 0usize;
    let mut h264_width = 0u32;
    let mut h264_height = 0u32;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    while tokio::time::Instant::now() < deadline && (h264_keyframes == 0 || h264_deltas < 3) {
        while let Ok(st_ev) = out_rx.try_recv() {
            println!("LIVE_H264_STATE_EVENT: {st_ev}");
        }
        if let Ok(Some(frame)) = timeout(Duration::from_secs(3), q.pop()).await {
            println!(
                "LIVE_QUEUE_FRAME: mime={} keyframe={:?} bytes={} dims={:?}x{:?}",
                frame.mime_type.as_str(),
                frame.keyframe,
                frame.payload_bytes.len(),
                frame.width,
                frame.height
            );
            if frame.mime_type.as_str() == KVM_FRAME_MIME_H264 {
                let kf = frame.keyframe.unwrap_or(false);
                if kf {
                    h264_keyframes += 1;
                    h264_width = frame.width.unwrap_or(0);
                    h264_height = frame.height.unwrap_or(0);
                } else {
                    h264_deltas += 1;
                }
                annexb_stream.extend_from_slice(&frame.payload_bytes);
            }
        }
    }
    while let Ok(st_ev) = out_rx.try_recv() {
        println!("LIVE_H264_STATE_EVENT: {st_ev}");
    }
    assert!(h264_keyframes >= 1, "expected at least 1 H.264 IDR keyframe from live 1920x1080 stream");
    assert!(
        h264_deltas >= 3,
        "expected >=3 real H.264 delta P-frames from live dynamic 1920x1080 stream (got {h264_deltas})"
    );
    assert!(
        annexb_stream.windows(4).any(|w| w == [0, 0, 0, 1]),
        "expected Annex-B 00 00 00 01 NAL start codes"
    );

    let tmp_h264 = std::env::temp_dir().join(format!("live-onekvm-{}.h264", uuid::Uuid::new_v4()));
    std::fs::write(&tmp_h264, &annexb_stream).unwrap();
    let probe_out = std::process::Command::new("/usr/bin/ffprobe")
        .args([
            "-v", "error", "-count_frames", "-select_streams", "v:0",
            "-show_entries", "stream=codec_name,width,height,nb_read_frames",
            "-of", "json",
        ])
        .arg(&tmp_h264)
        .output()
        .unwrap();
    let _ = std::fs::remove_file(&tmp_h264);
    assert!(probe_out.status.success(), "ffprobe failed: {}", String::from_utf8_lossy(&probe_out.stderr));
    let probe_json: Value = serde_json::from_slice(&probe_out.stdout).unwrap();
    assert_eq!(probe_json["streams"][0]["codec_name"], json!("h264"));
    assert_eq!(probe_json["streams"][0]["width"], json!(1920));
    assert_eq!(probe_json["streams"][0]["height"], json!(1080));
    let read_frames: usize = probe_json["streams"][0]["nb_read_frames"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!(read_frames >= 4, "expected >=4 parsed H.264 frames in ffprobe, got {read_frames}");
    println!(
        "LIVE_H264_VERIFIED: keyframes={h264_keyframes} deltas={h264_deltas} bytes={} frame={h264_width}x{h264_height} ffprobe={}",
        annexb_stream.len(),
        probe_json["streams"][0]
    );

    // 8b. Stop H.264 viewer, switch to MJPEG, then back to auto (H.264)
    plugin.dispatch_command(
        KVM_MSG_STOP,
        &json!({ "type": KVM_MSG_STOP, "viewerId": "live-h264", "requestId": "req-stop-h264" }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(3), out_rx.recv()).await;
    tokio::time::sleep(Duration::from_millis(250)).await;

    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "live-mjpeg", "requestId": "req-mjpeg", "codec": "mjpeg", "fps": 5 }),
        &out_tx,
        &auth_rx,
    );
    let mjpeg_state = timeout(Duration::from_secs(5), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    println!("LIVE_MJPEG_SWITCH_STATE: {mjpeg_state}");
    assert_eq!(mjpeg_state.get("codec").and_then(|v| v.as_str()), Some(KVM_VIDEO_CODEC_MJPEG));

    let mut got_mjpeg = false;
    let m_deadline = tokio::time::Instant::now() + Duration::from_secs(6);
    while tokio::time::Instant::now() < m_deadline && !got_mjpeg {
        if let Ok(Some(frame)) = timeout(Duration::from_secs(2), q.pop()).await {
            if frame.mime_type.as_str() == KVM_FRAME_MIME_JPEG {
                got_mjpeg = true;
            }
        }
    }
    assert!(got_mjpeg, "expected MJPEG frames after switching from H264");

    plugin.dispatch_command(
        KVM_MSG_STOP,
        &json!({ "type": KVM_MSG_STOP, "viewerId": "live-mjpeg", "requestId": "req-stop-mjpeg" }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(3), out_rx.recv()).await;
    tokio::time::sleep(Duration::from_millis(200)).await;

    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "live-auto", "requestId": "req-auto", "codec": "auto", "fps": 10 }),
        &out_tx,
        &auth_rx,
    );
    let auto_state = timeout(Duration::from_secs(5), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    println!("LIVE_AUTO_SWITCH_STATE: {auto_state}");
    assert_eq!(auto_state.get("codec").and_then(|v| v.as_str()), Some(KVM_VIDEO_CODEC_H264));

    let mut got_auto_h264 = false;
    let a_deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    while tokio::time::Instant::now() < a_deadline && !got_auto_h264 {
        if let Ok(Some(frame)) = timeout(Duration::from_secs(2), q.pop()).await {
            if frame.mime_type.as_str() == KVM_FRAME_MIME_H264 {
                got_auto_h264 = true;
            }
        }
    }
    assert!(got_auto_h264, "expected H264 under codec=auto on switch back");

    plugin.shutdown().await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    println!("LIVE_H264_MJPEG_SWITCH_AND_SHUTDOWN_OK");
}

#[ignore = "live hardware integration test; requires IMCODES_LIVE_KVM_URL/USER/PASSWORD env"]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_onekvm_native_v4l2m2m_end_to_end() {
    fn read_cpu_stat() -> Option<(u64, u64)> {
        let raw = std::fs::read_to_string("/proc/stat").ok()?;
        let line = raw.lines().find(|l| l.starts_with("cpu "))?;
        let vals: Vec<u64> = line
            .split_whitespace()
            .skip(1)
            .filter_map(|v| v.parse::<u64>().ok())
            .collect();
        if vals.len() < 4 {
            return None;
        }
        let idle = vals[3].saturating_add(vals.get(4).copied().unwrap_or(0));
        let total: u64 = vals.iter().sum();
        Some((idle, total))
    }

    fn read_temp_mc() -> Option<i64> {
        std::fs::read_to_string("/sys/class/thermal/thermal_zone0/temp")
            .ok()?
            .trim()
            .parse::<i64>()
            .ok()
    }

    let url = std::env::var("IMCODES_LIVE_KVM_URL").expect("IMCODES_LIVE_KVM_URL required");
    let user = std::env::var("IMCODES_LIVE_KVM_USER").expect("IMCODES_LIVE_KVM_USER required");
    let passwd =
        std::env::var("IMCODES_LIVE_KVM_PASSWORD").expect("IMCODES_LIVE_KVM_PASSWORD required");
    let req_fps: u32 = std::env::var("IMCODES_LIVE_KVM_FPS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(15);

    let mut cfg = KvmConfig::with_explicit_url(&url);
    cfg.driver = KVM_BACKEND_AUTO.to_string();
    cfg.allow_non_loopback = true;
    cfg.allow_insecure_tls = true;
    cfg.username = Some(user);
    cfg.password = Some(passwd);
    let compat = Arc::new(super::kvmd_driver::KvmdCompatDriver::new(cfg));
    let probed = compat.probe().await;
    assert!(probed.available, "live driver probe failed");

    // Probe with ffmpeg path forced nonexistent so zero-FFmpeg native_v4l2m2m path is exercised end-to-end.
    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        compat.clone(),
        encoder::KvmEncoderOptions {
            ffmpeg_path: Some("/nonexistent-imcodes-ffmpeg".to_string()),
            allow_constrained_1080p: false,
        },
    ));
    let caps = plugin.probe_capabilities().await;
    println!("LIVE_NATIVE_CAPS: {:?}", caps);
    assert!(
        caps.video_h264,
        "expected H.264 support via native_v4l2m2m even with nonexistent ffmpeg"
    );

    let (_auth_tx, auth_rx) = watch::channel(true);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let q = plugin.frame_queue();

    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({
            "type": KVM_MSG_START,
            "viewerId": "live-native-v4l2",
            "requestId": "req-native-v4l2",
            "codec": "auto",
            "fps": req_fps,
        }),
        &out_tx,
        &auth_rx,
    );
    let start_state = timeout(Duration::from_secs(5), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    println!("LIVE_NATIVE_START_STATE: {start_state}");
    assert_eq!(
        start_state.get("state").and_then(|v| v.as_str()),
        Some(KVM_STREAM_STATE_STREAMING)
    );
    assert_eq!(
        start_state.get("codec").and_then(|v| v.as_str()),
        Some(KVM_VIDEO_CODEC_H264)
    );
    assert_eq!(
        start_state.get("encoder").and_then(|v| v.as_str()),
        Some(KVM_ENCODER_BACKEND_NATIVE_V4L2M2M)
    );

    let mut live_h264_bytes = Vec::new();
    let mut live_keyframes = 0usize;
    let mut live_deltas = 0usize;
    let live_deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    while tokio::time::Instant::now() < live_deadline && (live_keyframes == 0 || live_deltas < 3) {
        while let Ok(st_ev) = out_rx.try_recv() {
            println!("LIVE_NATIVE_STATE_EVENT: {st_ev}");
            assert_ne!(
                st_ev.get("codec").and_then(|v| v.as_str()),
                Some(KVM_VIDEO_CODEC_MJPEG),
                "unexpected fallback to MJPEG during native_v4l2m2m live test: {st_ev}"
            );
        }
        let rem = live_deadline.saturating_duration_since(tokio::time::Instant::now());
        if rem.is_zero() {
            break;
        }
        if let Ok(Some(frame)) = timeout(rem.min(Duration::from_secs(2)), q.pop()).await {
            if frame.mime_type.as_str() == KVM_FRAME_MIME_H264 {
                if frame.keyframe.unwrap_or(false) {
                    live_keyframes += 1;
                } else {
                    live_deltas += 1;
                }
                live_h264_bytes.extend_from_slice(&frame.payload_bytes);
            }
        }
    }
    assert!(
        live_keyframes >= 1,
        "expected >=1 H.264 keyframe from live One-KVM target"
    );
    assert!(
        live_h264_bytes.windows(4).any(|w| w == [0, 0, 0, 1]),
        "expected Annex-B NAL start codes from live One-KVM target"
    );
    let tmp_live = std::env::temp_dir().join(format!("live-native-hdr-{}.h264", uuid::Uuid::new_v4()));
    std::fs::write(&tmp_live, &live_h264_bytes).unwrap();
    let live_probe = std::process::Command::new("/usr/bin/ffprobe")
        .args([
            "-v",
            "error",
            "-count_frames",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_name,width,height,nb_read_frames",
            "-of",
            "json",
        ])
        .arg(&tmp_live)
        .output()
        .unwrap();
    let _ = std::fs::remove_file(&tmp_live);
    assert!(
        live_probe.status.success(),
        "live ffprobe failed: {}",
        String::from_utf8_lossy(&live_probe.stderr)
    );
    println!(
        "LIVE_NATIVE_ONEKVM_STREAM: keyframes={live_keyframes} deltas={live_deltas} bytes={} ffprobe={}",
        live_h264_bytes.len(),
        String::from_utf8_lossy(&live_probe.stdout).trim()
    );

    plugin.dispatch_command(
        KVM_MSG_STOP,
        &json!({ "type": KVM_MSG_STOP, "viewerId": "live-native-v4l2", "requestId": "req-stop-native" }),
        &out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(3), out_rx.recv()).await;
    plugin.shutdown().await;
    tokio::time::sleep(Duration::from_millis(200)).await;

    // Part B: Verify exact NV12 Cb/Cr channel order on real V4L2 M2M silicon (red left / blue right 640x480 yuvj422p).
    let color_jpg_path = std::env::temp_dir().join(format!("live-color-{}.jpg", uuid::Uuid::new_v4()));
    let gen_color = std::process::Command::new("/usr/bin/ffmpeg")
        .args([
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=red:size=320x480[l];color=blue:size=320x480[r];[l][r]hstack",
            "-vframes",
            "1",
            "-pix_fmt",
            "yuvj422p",
            "-q:v",
            "2",
        ])
        .arg(&color_jpg_path)
        .output()
        .unwrap();
    assert!(
        gen_color.status.success(),
        "ffmpeg color chart failed: {}",
        String::from_utf8_lossy(&gen_color.stderr)
    );
    let color_jpg = std::fs::read(&color_jpg_path).unwrap();
    let _ = std::fs::remove_file(&color_jpg_path);

    let host_res = encoder::HostProfile::probe();
    let enc_caps = encoder::probe_ffmpeg_capabilities(
        &encoder::KvmEncoderOptions {
            ffmpeg_path: Some("/nonexistent-imcodes-ffmpeg".to_string()),
            allow_constrained_1080p: true,
        },
        &encoder::DeviceProbeEnv::probe_host(),
    )
    .await;
    let color_plan = encoder::compute_encoder_plan(
        &host_res,
        &enc_caps,
        Some(encoder::KvmVideoCodec::H264),
        15,
        Some(640),
        Some(480),
        None,
        true,
    );
    assert_eq!(color_plan.backend, encoder::KvmEncoderBackend::NativeV4l2m2m);
    let color_dev = color_plan.v4l2_m2m_device.clone().unwrap();
    let mut color_proc = super::v4l2_m2m::NativeV4l2m2mEncoderProcess::spawn(&color_dev, &color_plan).unwrap();
    color_proc
        .write_jpeg(&color_jpg, Some((640, 480)), Duration::from_secs(2))
        .await
        .unwrap();
    let mut color_h264 = Vec::new();
    let color_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < color_deadline && color_h264.is_empty() {
        if let Ok(Some(encoder::EncoderOutputEvent::AccessUnit { au, .. })) =
            timeout(Duration::from_secs(2), color_proc.out_rx.recv()).await
        {
            color_h264.extend_from_slice(&au.data);
        }
    }
    color_proc.shutdown().await;
    assert!(!color_h264.is_empty(), "expected H.264 AU for color chart");
    let color_h264_path = std::env::temp_dir().join(format!("live-color-{}.h264", uuid::Uuid::new_v4()));
    let color_rgb_path = std::env::temp_dir().join(format!("live-color-{}.rgb", uuid::Uuid::new_v4()));
    std::fs::write(&color_h264_path, &color_h264).unwrap();
    let dec_color = std::process::Command::new("/usr/bin/ffmpeg")
        .args(["-y", "-v", "error", "-i"])
        .arg(&color_h264_path)
        .args(["-vframes", "1", "-f", "rawvideo", "-pix_fmt", "rgb24"])
        .arg(&color_rgb_path)
        .output()
        .unwrap();
    let _ = std::fs::remove_file(&color_h264_path);
    assert!(
        dec_color.status.success(),
        "ffmpeg color decode failed: {}",
        String::from_utf8_lossy(&dec_color.stderr)
    );
    let rgb = std::fs::read(&color_rgb_path).unwrap();
    let _ = std::fs::remove_file(&color_rgb_path);
    assert!(rgb.len() >= 640 * 480 * 3);
    let left_off = (240 * 640 + 160) * 3;
    let right_off = (240 * 640 + 480) * 3;
    let (lr, lg, lb) = (rgb[left_off], rgb[left_off + 1], rgb[left_off + 2]);
    let (rr, rg, rb) = (rgb[right_off], rgb[right_off + 1], rgb[right_off + 2]);
    println!(
        "LIVE_NATIVE_COLOR_CHECK: left_rgb=({lr},{lg},{lb}) right_rgb=({rr},{rg},{rb})"
    );
    assert!(
        lr > 180 && lb < 70 && rb > 180 && rr < 70,
        "NV12 Cb/Cr UV plane mismatch: left=({lr},{lg},{lb}) right=({rr},{rg},{rb})"
    );

    // Part B2: Raw NativeV4l2m2mEncoderProcess 1920x1080 dynamic 40-frame sustained benchmark (no OverloadMonitor)
    let dyn_dir = std::env::temp_dir().join(format!("live-dyn-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dyn_dir).unwrap();
    let gen_dyn = std::process::Command::new("/usr/bin/ffmpeg")
        .args([
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=1920x1080:rate=15",
            "-vframes",
            "24",
            "-pix_fmt",
            "yuvj422p",
            "-q:v",
            "3",
        ])
        .arg(dyn_dir.join("f%02d.jpg"))
        .output()
        .unwrap();
    assert!(
        gen_dyn.status.success(),
        "ffmpeg testsrc2 generation failed: {}",
        String::from_utf8_lossy(&gen_dyn.stderr)
    );
    let mut dyn_frames = Vec::with_capacity(24);
    for idx in 1..=24 {
        dyn_frames.push(Arc::new(
            std::fs::read(dyn_dir.join(format!("f{idx:02}.jpg"))).unwrap(),
        ));
    }
    let _ = std::fs::remove_dir_all(&dyn_dir);
    let avg_jpg_bytes = dyn_frames.iter().map(|f| f.len()).sum::<usize>() / dyn_frames.len();
    let raw_plan = encoder::compute_encoder_plan(
        &host_res,
        &enc_caps,
        Some(encoder::KvmVideoCodec::H264),
        15,
        Some(1920),
        Some(1080),
        None,
        true,
    );
    println!(
        "LIVE_NATIVE_BENCH_CORPUS: frames={} avg_jpeg_bytes={avg_jpg_bytes} threads={:?}",
        dyn_frames.len(),
        raw_plan.threads
    );
    for bench_threads in [2usize, 3usize, 4usize] {
        let mut raw_plan_t = raw_plan.clone();
        raw_plan_t.threads = Some(bench_threads);

        let (raw_live_ftx, mut raw_live_frx) = mpsc::channel(16);
        let (raw_live_stx, raw_live_srx) = watch::channel(false);
        let raw_compat_bg = Arc::clone(&compat);
        let raw_ok_task = tokio::spawn(async move { raw_compat_bg.start_stream(raw_live_ftx, raw_live_srx).await });
        let raw_ok_intervals: Arc<std::sync::Mutex<Vec<f64>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
        let raw_iv_ref = Arc::clone(&raw_ok_intervals);
        let raw_ok_drain = tokio::spawn(async move {
            let mut prev: Option<tokio::time::Instant> = None;
            while let Some(res) = raw_live_frx.recv().await {
                if res.is_ok() {
                    let now = tokio::time::Instant::now();
                    if let Some(p) = prev {
                        raw_iv_ref.lock().unwrap().push(now.duration_since(p).as_secs_f64() * 1000.0);
                    }
                    prev = Some(now);
                }
            }
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        raw_ok_intervals.lock().unwrap().clear();

        let raw_dev = raw_plan_t.v4l2_m2m_device.clone().unwrap();
        let mut raw_proc = super::v4l2_m2m::NativeV4l2m2mEncoderProcess::spawn(&raw_dev, &raw_plan_t).unwrap();
        let mut out_rx_raw = std::mem::replace(&mut raw_proc.out_rx, mpsc::channel(1).1);
        let raw_recv_handle = tokio::spawn(async move {
            let mut count = 0usize;
            let mut first_at: Option<tokio::time::Instant> = None;
            let mut prev_at: Option<tokio::time::Instant> = None;
            let mut gaps = Vec::new();
            while let Some(ev) = out_rx_raw.recv().await {
                if let encoder::EncoderOutputEvent::AccessUnit { au, .. } = ev {
                    let now = tokio::time::Instant::now();
                    if first_at.is_none() {
                        first_at = Some(now);
                    } else if let Some(p) = prev_at {
                        let g = now.duration_since(p).as_secs_f64() * 1000.0;
                        if g > 200.0 {
                            println!("RAW_BENCH_GAP[{bench_threads}t]: frame={} gap_ms={g:.1} bytes={}", count, au.data.len());
                        }
                        gaps.push(g);
                    }
                    prev_at = Some(now);
                    count += 1;
                    if count >= 48 {
                        break;
                    }
                }
            }
            let steady_s = first_at.map(|t| t.elapsed().as_secs_f64()).unwrap_or(0.0);
            (count, steady_s, gaps)
        });
        let raw_cpu_0 = read_cpu_stat();
        let raw_temp_0 = read_temp_mc();
        let raw_t0 = tokio::time::Instant::now();
        for i in 0..48usize {
            raw_proc
                .write_jpeg(&dyn_frames[i % dyn_frames.len()], Some((1920, 1080)), Duration::from_secs(2))
                .await
                .unwrap();
        }
        let (raw_count, raw_steady_s, mut raw_gaps) =
            timeout(Duration::from_secs(12), raw_recv_handle).await.unwrap().unwrap();
        let raw_cpu_1 = read_cpu_stat();
        let raw_temp_1 = read_temp_mc();
        let raw_wall_s = raw_t0.elapsed().as_secs_f64();
        raw_proc.shutdown().await;
        let _ = raw_live_stx.send(true);
        let _ = raw_ok_task.await;
        let _ = raw_ok_drain.await;

        let mut ok_iv = raw_ok_intervals.lock().unwrap().clone();
        ok_iv.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let ok_p50 = ok_iv.get(ok_iv.len() / 2).copied().unwrap_or(0.0);
        let ok_p95 = ok_iv.get((ok_iv.len() * 95) / 100).copied().unwrap_or(0.0);
        let ok_max = ok_iv.last().copied().unwrap_or(0.0);

        let raw_fps = if raw_wall_s > 0.0 { raw_count as f64 / raw_wall_s } else { 0.0 };
        let steady_fps = if raw_steady_s > 0.0 { (raw_count.saturating_sub(1)) as f64 / raw_steady_s } else { 0.0 };
        raw_gaps.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let raw_p50 = raw_gaps.get(raw_gaps.len() / 2).copied().unwrap_or(0.0);
        let raw_p95 = raw_gaps.get((raw_gaps.len() * 95) / 100).copied().unwrap_or(0.0);
        let raw_max = raw_gaps.last().copied().unwrap_or(0.0);
        let raw_cpu = match (raw_cpu_0, raw_cpu_1) {
            (Some((i0, t0)), Some((i1, t1))) if t1 > t0 => Some((1.0 - (i1 - i0) as f64 / (t1 - t0) as f64) * 100.0),
            _ => None,
        };
        println!(
            "RAW_NATIVE_48FRAMES[{bench_threads}t]: count={raw_count} wall_s={raw_wall_s:.2} steady_s={raw_steady_s:.2} raw_fps={raw_fps:.2} steady_fps={steady_fps:.2} p50_ms={raw_p50:.1} p95_ms={raw_p95:.1} max_ms={raw_max:.1} cpu_pct={raw_cpu:?} temp_before={raw_temp_0:?} temp_after={raw_temp_1:?} onekvm_samples={} onekvm_p50_ms={ok_p50:.1} onekvm_p95_ms={ok_p95:.1} onekvm_max_ms={ok_max:.1}",
            ok_iv.len()
        );
    }

    use futures_util::future::BoxFuture;
    use super::driver::{KvmCapturedFrame, KvmHidCommand, KvmMsdRequest};
    struct LiveBenchDriver {
        frames: Vec<Arc<Vec<u8>>>,
        fps: u32,
    }
    impl super::driver::KvmDriver for LiveBenchDriver {
        fn driver_id(&self) -> &'static str {
            "live-bench"
        }
        fn backend_id(&self) -> String {
            KVM_BACKEND_ONEKVM.to_string()
        }
        fn has_explicit_configuration(&self) -> bool {
            true
        }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            Box::pin(async {
                KvmProbeResult {
                    available: true,
                    backend: Some(KVM_BACKEND_ONEKVM.to_string()),
                    video_mjpeg: true,
                    hid: false,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            let first = (*self.frames[0]).clone();
            Box::pin(async move {
                Ok(KvmCapturedFrame {
                    jpeg_bytes: first,
                    width: Some(1920),
                    height: Some(1080),
                })
            })
        }
        fn start_stream(
            &self,
            frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            mut stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            let frames = self.frames.clone();
            let interval = Duration::from_micros(1_000_000 / u64::from(self.fps.max(1)));
            Box::pin(async move {
                let mut ticker = tokio::time::interval(interval);
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                let mut idx = 0usize;
                loop {
                    tokio::select! {
                        _ = stop_rx.changed() => {
                            if *stop_rx.borrow() { break; }
                        }
                        _ = ticker.tick() => {
                            let bytes = (*frames[idx % frames.len()]).clone();
                            idx = idx.wrapping_add(1);
                            if frame_tx.send(Ok(KvmCapturedFrame {
                                jpeg_bytes: bytes,
                                width: Some(1920),
                                height: Some(1080),
                            })).await.is_err() {
                                break;
                            }
                        }
                    }
                }
                Ok(())
            })
        }
        fn send_hid(&self, _cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    // Hold concurrent live MJPEG subscription on live One-KVM target to measure real co-residency contention.
    let (live_ftx, mut live_frx) = mpsc::channel(16);
    let (live_stx, live_srx) = watch::channel(false);
    let compat_bg = Arc::clone(&compat);
    let onekvm_stream_task = tokio::spawn(async move { compat_bg.start_stream(live_ftx, live_srx).await });
    let onekvm_intervals: Arc<std::sync::Mutex<Vec<f64>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let intervals_ref = Arc::clone(&onekvm_intervals);
    let onekvm_drain_task = tokio::spawn(async move {
        let mut prev: Option<tokio::time::Instant> = None;
        while let Some(res) = live_frx.recv().await {
            if res.is_ok() {
                let now = tokio::time::Instant::now();
                if let Some(p) = prev {
                    intervals_ref.lock().unwrap().push(now.duration_since(p).as_secs_f64() * 1000.0);
                }
                prev = Some(now);
            }
        }
    });
    // Wait until one-kvm background capture is flowing steadily.
    tokio::time::sleep(Duration::from_millis(500)).await;
    onekvm_intervals.lock().unwrap().clear();

    let bench_driver = Arc::new(LiveBenchDriver {
        frames: dyn_frames,
        fps: req_fps,
    });
    let bench_plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        bench_driver,
        encoder::KvmEncoderOptions {
            ffmpeg_path: Some("/nonexistent-imcodes-ffmpeg".to_string()),
            allow_constrained_1080p: true,
        },
    ));
    let _ = bench_plugin.probe_capabilities().await;
    let (b_out_tx, mut b_out_rx) = mpsc::unbounded_channel();
    let b_q = bench_plugin.frame_queue();

    let cpu_before = read_cpu_stat();
    let temp_before = read_temp_mc();
    let t_start = tokio::time::Instant::now();

    bench_plugin.dispatch_command(
        KVM_MSG_START,
        &json!({
            "type": KVM_MSG_START,
            "viewerId": "live-bench-v4l2",
            "requestId": "req-bench-v4l2",
            "codec": "auto",
            "fps": req_fps,
        }),
        &b_out_tx,
        &auth_rx,
    );
    let b_start_state = timeout(Duration::from_secs(5), b_out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        b_start_state.get("encoder").and_then(|v| v.as_str()),
        Some(KVM_ENCODER_BACKEND_NATIVE_V4L2M2M)
    );

    let mut annexb_stream = Vec::new();
    let mut h264_keyframes = 0usize;
    let mut h264_deltas = 0usize;
    let mut h264_width = 0u32;
    let mut h264_height = 0u32;
    let mut first_frame_ms: Option<f64> = None;
    let mut steady_start: Option<tokio::time::Instant> = None;
    let mut steady_frames = 0usize;
    let mut inter_frame_ms = Vec::new();
    let mut prev_frame_at: Option<tokio::time::Instant> = None;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(7);
    let mut last_activity_bump = tokio::time::Instant::now();
    while tokio::time::Instant::now() < deadline {
        if last_activity_bump.elapsed() >= Duration::from_millis(500) {
            bench_plugin.video.record_input_activity();
            last_activity_bump = tokio::time::Instant::now();
        }
        while let Ok(st_ev) = b_out_rx.try_recv() {
            println!("LIVE_NATIVE_STATE_EVENT: {st_ev}");
            assert_ne!(
                st_ev.get("codec").and_then(|v| v.as_str()),
                Some(KVM_VIDEO_CODEC_MJPEG),
                "unexpected fallback to MJPEG during native_v4l2m2m live benchmark: {st_ev}"
            );
        }
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        if rem.is_zero() {
            break;
        }
        match timeout(rem.min(Duration::from_secs(2)), b_q.pop()).await {
            Ok(Some(frame)) if frame.mime_type.as_str() == KVM_FRAME_MIME_H264 => {
                let now = tokio::time::Instant::now();
                if first_frame_ms.is_none() {
                    first_frame_ms = Some(t_start.elapsed().as_secs_f64() * 1000.0);
                    steady_start = Some(now);
                } else if let Some(prev) = prev_frame_at {
                    let gap_ms = now.duration_since(prev).as_secs_f64() * 1000.0;
                    if gap_ms > 200.0 {
                        println!(
                            "LIVE_NATIVE_FRAME: idx={} t_ms={:.1} gap_ms={gap_ms:.1} keyframe={:?} bytes={}",
                            steady_frames + 1,
                            t_start.elapsed().as_secs_f64() * 1000.0,
                            frame.keyframe,
                            frame.payload_bytes.len()
                        );
                    }
                    inter_frame_ms.push(gap_ms);
                    steady_frames += 1;
                }
                prev_frame_at = Some(now);
                if frame.keyframe.unwrap_or(false) {
                    h264_keyframes += 1;
                    h264_width = frame.width.unwrap_or(0);
                    h264_height = frame.height.unwrap_or(0);
                } else {
                    h264_deltas += 1;
                }
                annexb_stream.extend_from_slice(&frame.payload_bytes);
            }
            _ => {}
        }
    }

    let cpu_after = read_cpu_stat();
    let temp_after = read_temp_mc();
    let _ = live_stx.send(true);
    let _ = onekvm_stream_task.await;
    let _ = onekvm_drain_task.await;

    let mut ok_iv = onekvm_intervals.lock().unwrap().clone();
    ok_iv.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let ok_p50 = ok_iv.get(ok_iv.len() / 2).copied().unwrap_or(0.0);
    let ok_p95 = ok_iv.get((ok_iv.len() * 95) / 100).copied().unwrap_or(0.0);
    let ok_max = ok_iv.last().copied().unwrap_or(0.0);

    let steady_secs = steady_start
        .map(|s| s.elapsed().as_secs_f64())
        .unwrap_or(0.0);
    let measured_fps = if steady_secs > 0.0 {
        steady_frames as f64 / steady_secs
    } else {
        0.0
    };
    let cpu_pct = match (cpu_before, cpu_after) {
        (Some((i0, t0)), Some((i1, t1))) if t1 > t0 => {
            let dt = (t1 - t0) as f64;
            let di = (i1 - i0) as f64;
            Some((1.0 - di / dt) * 100.0)
        }
        _ => None,
    };
    inter_frame_ms.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let p50_ms = inter_frame_ms
        .get(inter_frame_ms.len() / 2)
        .copied()
        .unwrap_or(0.0);
    let p95_ms = inter_frame_ms
        .get((inter_frame_ms.len() * 95) / 100)
        .copied()
        .unwrap_or(0.0);
    let max_ms = inter_frame_ms.last().copied().unwrap_or(0.0);

    println!(
        "LIVE_NATIVE_METRICS: threads={:?} keyframes={h264_keyframes} deltas={h264_deltas} steady_frames={steady_frames} steady_secs={steady_secs:.2} measured_fps={measured_fps:.2} first_frame_ms={:?} p50_ms={p50_ms:.1} p95_ms={p95_ms:.1} max_ms={max_ms:.1} cpu_pct={cpu_pct:?} temp_before={temp_before:?} temp_after={temp_after:?} onekvm_samples={} onekvm_p50_ms={ok_p50:.1} onekvm_p95_ms={ok_p95:.1} onekvm_max_ms={ok_max:.1} bytes={} dims={h264_width}x{h264_height}",
        raw_plan.threads,
        first_frame_ms,
        ok_iv.len(),
        annexb_stream.len(),
    );

    assert!(h264_keyframes >= 1, "expected >=1 H.264 IDR keyframe");
    assert!(
        h264_deltas >= 3,
        "expected >=3 H.264 delta P-frames (got {h264_deltas})"
    );
    assert!(
        measured_fps >= 10.0,
        "expected >= 10.0 fps @ 1080p on ARMv7 V4L2 M2M, got {measured_fps:.2} fps"
    );
    assert!(
        annexb_stream.windows(4).any(|w| w == [0, 0, 0, 1]),
        "expected Annex-B NAL start codes"
    );

    let tmp_h264 = std::env::temp_dir().join(format!("live-native-{}.h264", uuid::Uuid::new_v4()));
    std::fs::write(&tmp_h264, &annexb_stream).unwrap();
    let probe_out = std::process::Command::new("/usr/bin/ffprobe")
        .args([
            "-v",
            "error",
            "-count_frames",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_name,width,height,nb_read_frames",
            "-of",
            "json",
        ])
        .arg(&tmp_h264)
        .output()
        .unwrap();
    assert!(
        probe_out.status.success(),
        "ffprobe failed: {}",
        String::from_utf8_lossy(&probe_out.stderr)
    );
    let probe_json: Value = serde_json::from_slice(&probe_out.stdout).unwrap();
    assert_eq!(probe_json["streams"][0]["codec_name"], json!("h264"));
    assert_eq!(probe_json["streams"][0]["width"], json!(1920));
    assert_eq!(probe_json["streams"][0]["height"], json!(1080));
    let read_frames: usize = probe_json["streams"][0]["nb_read_frames"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(
        read_frames,
        h264_keyframes + h264_deltas,
        "ffprobe decoded frame count must match emitted Annex-B frames"
    );

    let dec_out = std::process::Command::new("/usr/bin/ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(&tmp_h264)
        .args(["-f", "null", "-"])
        .output()
        .unwrap();
    let _ = std::fs::remove_file(&tmp_h264);
    assert!(
        dec_out.status.success() && dec_out.stderr.is_empty(),
        "ffmpeg decode check failed: {}",
        String::from_utf8_lossy(&dec_out.stderr)
    );
    println!("LIVE_NATIVE_FFPROBE: {}", probe_json["streams"][0]);

    bench_plugin.dispatch_command(
        KVM_MSG_STOP,
        &json!({ "type": KVM_MSG_STOP, "viewerId": "live-bench-v4l2", "requestId": "req-stop-bench" }),
        &b_out_tx,
        &auth_rx,
    );
    let _ = timeout(Duration::from_secs(3), b_out_rx.recv()).await;
    bench_plugin.shutdown().await;
    tokio::time::sleep(Duration::from_millis(250)).await;
    println!("LIVE_NATIVE_V4L2M2M_SHUTDOWN_OK");
}

#[tokio::test]
async fn onekvm_v2_explicit_driver_form_first_and_classic_kvmd_compat() {
    // Classic form-first server that rejects JSON payloads with 403 Forbidden (never 415).
    #[derive(Default)]
    struct ClassicAuthLog {
        form_logins: usize,
        json_logins: usize,
    }
    let log = Arc::new(StdMutex::new(ClassicAuthLog::default()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");

    let log_srv = Arc::clone(&log);
    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { break; };
            let st = Arc::clone(&log_srv);
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let hend = loop {
                    let Ok(r) = stream.read(&mut tmp).await else { return; };
                    if r == 0 { return; }
                    buf.extend_from_slice(&tmp[..r]);
                    if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") { break p; }
                };
                let head = String::from_utf8_lossy(&buf[..hend]).to_string();
                let mut lines = head.lines();
                let req_line = lines.next().unwrap_or("");
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or("GET").to_string();
                let path = parts.next().unwrap_or("/").to_string();
                let mut clen = 0usize;
                let mut ctype = String::new();
                let mut cookie = String::new();
                for l in lines {
                    if let Some((k, v)) = l.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            clen = v.trim().parse().unwrap_or(0);
                        } else if k.trim().eq_ignore_ascii_case("content-type") {
                            ctype = v.trim().to_ascii_lowercase();
                        } else if k.trim().eq_ignore_ascii_case("cookie") {
                            cookie = v.trim().to_string();
                        }
                    }
                }
                while buf.len() < hend + 4 + clen {
                    let Ok(r) = stream.read(&mut tmp).await else { return; };
                    if r == 0 { break; }
                    buf.extend_from_slice(&tmp[..r]);
                }
                let body = String::from_utf8_lossy(&buf[hend + 4..buf.len().min(hend + 4 + clen)]).to_string();

                if path == "/api/auth/login" && method == "POST" {
                    if ctype.contains("application/json") {
                        st.lock().unwrap().json_logins += 1;
                        let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n").await;
                        return;
                    }
                    st.lock().unwrap().form_logins += 1;
                    if body.contains("user=mock-kvm-user") && body.contains("passwd=mock-kvm-pass-123") {
                        let b = b"{\"ok\":true}";
                        let h = format!("HTTP/1.1 200 OK\r\nConnection: close\r\nSet-Cookie: kvmd=classic123; Path=/\r\nContent-Length: {}\r\n\r\n", b.len());
                        let _ = stream.write_all(h.as_bytes()).await;
                        let _ = stream.write_all(b).await;
                    } else {
                        let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n").await;
                    }
                    return;
                }
                if !cookie.contains("kvmd=classic123") {
                    let _ = stream.write_all(b"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n").await;
                    return;
                }
                let payload = match path.as_str() {
                    "/api/info" => json!({ "ok": true, "result": { "system": { "kvmd": { "version": "3.285" } } } }),
                    "/api/streamer" | "/api/hid" | "/api/msd" | "/api/atx" => json!({ "ok": true, "result": { "enabled": true } }),
                    _ => json!({ "ok": true, "result": {} }),
                };
                let bytes = serde_json::to_vec(&payload).unwrap();
                let h = format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n", bytes.len());
                let _ = stream.write_all(h.as_bytes()).await;
                let _ = stream.write_all(&bytes).await;
            });
        }
    });

    // Explicit driver=onekvm against classic kvmd succeeds via form-first login (0 JSON attempts).
    let mut cfg = KvmConfig::with_explicit_url(&base_url);
    cfg.driver = KVM_BACKEND_ONEKVM.to_string();
    cfg.username = Some("mock-kvm-user".to_string());
    cfg.password = Some("mock-kvm-pass-123".to_string());
    let probed = create_kvm_driver(cfg).probe().await;
    assert!(probed.available);
    assert_eq!(log.lock().unwrap().json_logins, 0);
    assert_eq!(log.lock().unwrap().form_logins, 1);

    // Wrong password submits exactly once (no fallback retry on 403).
    let mut bad_cfg = KvmConfig::with_explicit_url(&base_url);
    bad_cfg.driver = KVM_BACKEND_ONEKVM.to_string();
    bad_cfg.username = Some("mock-kvm-user".to_string());
    bad_cfg.password = Some("wrong-pass".to_string());
    let bad_probed = create_kvm_driver(bad_cfg).probe().await;
    assert!(!bad_probed.available);
    assert_eq!(bad_probed.diagnostic_error.unwrap().code, KVM_ERROR_AUTH_FAILED);
    assert_eq!(log.lock().unwrap().json_logins, 0);
    assert_eq!(log.lock().unwrap().form_logins, 2);

    srv.abort();
}

#[tokio::test]
async fn onekvm_v2_mjpeg_stop_rx_interrupts_header_wait_and_full_queue() {
    #[derive(Default)]
    struct StreamMockState {
        block_headers: bool,
        active_conns: usize,
    }
    let state = Arc::new(StdMutex::new(StreamMockState { block_headers: true, active_conns: 0 }));
    let frame = minimal_jpeg_with_dimensions(640, 480);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");

    let srv_st = Arc::clone(&state);
    let srv_f = frame.clone();
    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { break; };
            let st = Arc::clone(&srv_st);
            let f = srv_f.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let Ok(n) = stream.read(&mut buf).await else { return; };
                if n == 0 { return; }
                let head = String::from_utf8_lossy(&buf[..n]);
                let path = head.lines().next().unwrap_or("").split_whitespace().nth(1).unwrap_or("/");
                if path == "/api/info" {
                    let b = serde_json::to_vec(&json!({
                        "version": "0.2.9",
                        "platform": { "mode": "linux" },
                        "capabilities": { "video": { "available": true } }
                    }))
                    .unwrap();
                    let h = format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n", b.len());
                    let _ = stream.write_all(h.as_bytes()).await;
                    let _ = stream.write_all(&b).await;
                    return;
                }
                if path == "/api/stream/mjpeg" {
                    st.lock().unwrap().active_conns += 1;
                    let block = st.lock().unwrap().block_headers;
                    if block {
                        let mut sink = [0u8; 32];
                        let _ = timeout(Duration::from_secs(5), stream.read(&mut sink)).await;
                        st.lock().unwrap().active_conns -= 1;
                        return;
                    }
                    let hdr = "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=frame\r\n\r\n";
                    if stream.write_all(hdr.as_bytes()).await.is_ok() {
                        for _ in 0..4 {
                            let part = format!("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n", f.len());
                            if stream.write_all(part.as_bytes()).await.is_err()
                                || stream.write_all(&f).await.is_err()
                                || stream.write_all(b"\r\n").await.is_err()
                            {
                                break;
                            }
                        }
                        let mut sink = [0u8; 32];
                        let _ = timeout(Duration::from_secs(5), stream.read(&mut sink)).await;
                    }
                    st.lock().unwrap().active_conns -= 1;
                }
            });
        }
    });

    let mut cfg = KvmConfig::with_explicit_url(&base_url);
    cfg.driver = KVM_BACKEND_ONEKVM.to_string();
    let driver = Arc::new(create_kvm_driver(cfg));
    assert!(driver.probe().await.available);

    // Case A: stop_rx already true on entry never opens stream.
    let (ftx0, _frx0) = mpsc::channel(1);
    let (_stx0, srx0) = watch::channel(true);
    driver.start_stream(ftx0, srx0).await.unwrap();
    assert_eq!(state.lock().unwrap().active_conns, 0);

    // Case B: stop_rx signaled while HTTP response headers are blocked.
    let (ftx1, _frx1) = mpsc::channel(1);
    let (stx1, srx1) = watch::channel(false);
    let d1 = Arc::clone(&driver);
    let t1 = tokio::spawn(async move { d1.start_stream(ftx1, srx1).await });
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(state.lock().unwrap().active_conns, 1);
    let _ = stx1.send(true);
    timeout(Duration::from_millis(500), t1).await.unwrap().unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(state.lock().unwrap().active_conns, 0);

    // Case C: stop_rx (via sender drop) while bounded frame_tx (cap=1) is full & receiver kept alive unread.
    state.lock().unwrap().block_headers = false;
    let (ftx2, _frx2_alive_unread) = mpsc::channel(1);
    let (stx2, srx2) = watch::channel(false);
    let d2 = Arc::clone(&driver);
    let t2 = tokio::spawn(async move { d2.start_stream(ftx2, srx2).await });
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(state.lock().unwrap().active_conns, 1);
    drop(stx2);
    timeout(Duration::from_millis(500), t2).await.unwrap().unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(state.lock().unwrap().active_conns, 0);

    srv.abort();
}

#[tokio::test]
async fn onekvm_v2_hid_ws_delayed_rejection_close_and_missing_greeting_fail_closed() {
    use futures_util::{SinkExt, StreamExt};

    #[derive(Clone, Copy)]
    enum Mode {
        DelayedRejectBeforePong,
        CloseWithoutPong,
        MissingGreeting,
    }
    let mode = Arc::new(StdMutex::new(Mode::DelayedRejectBeforePong));
    let next_cmd_idx = Arc::new(StdMutex::new(0usize));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");

    let srv_mode = Arc::clone(&mode);
    let srv_idx = Arc::clone(&next_cmd_idx);
    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { break; };
            let m = Arc::clone(&srv_mode);
            let idx = Arc::clone(&srv_idx);
            tokio::spawn(async move {
                let mut peek = [0u8; 4096];
                let Ok(n) = stream.peek(&mut peek).await else { return; };
                if n == 0 { return; }
                let head = String::from_utf8_lossy(&peek[..n]);
                if head.starts_with("GET /api/ws/hid ") {
                    let cur_mode = *m.lock().unwrap();
                    let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else { return; };
                    if matches!(cur_mode, Mode::MissingGreeting) {
                        // Do not send initial status frame; keep socket open briefly.
                        tokio::time::sleep(Duration::from_millis(2_000)).await;
                        return;
                    }
                    let _ = ws.send(tokio_tungstenite::tungstenite::Message::Binary(vec![0u8].into())).await;
                    while let Some(Ok(msg)) = ws.next().await {
                        match msg {
                            tokio_tungstenite::tungstenite::Message::Binary(_) => {
                                let seq = {
                                    let mut g = idx.lock().unwrap();
                                    *g += 1;
                                    *g
                                };
                                let mode_now = *m.lock().unwrap();
                                match mode_now {
                                    Mode::DelayedRejectBeforePong if seq == 1 => {
                                        // Delay 45ms (> old 15ms heuristic) then emit status=1 before Pong.
                                        tokio::time::sleep(Duration::from_millis(45)).await;
                                        let _ = ws.send(tokio_tungstenite::tungstenite::Message::Binary(vec![1u8].into())).await;
                                    }
                                    Mode::CloseWithoutPong => {
                                        let _ = ws.close(None).await;
                                        break;
                                    }
                                    _ => {}
                                }
                            }
                            tokio_tungstenite::tungstenite::Message::Ping(p) => {
                                let _ = ws.send(tokio_tungstenite::tungstenite::Message::Pong(p)).await;
                            }
                            tokio_tungstenite::tungstenite::Message::Close(_) => break,
                            _ => {}
                        }
                    }
                    return;
                }
                let mut tmp = [0u8; 4096];
                let n = stream.read(&mut tmp).await.unwrap_or(0);
                let head_http = String::from_utf8_lossy(&tmp[..n]);
                let req_path = head_http.lines().next().unwrap_or("").split_whitespace().nth(1).unwrap_or("/");
                let b = if req_path == "/api/hid/status" {
                    serde_json::to_vec(&json!({ "available": true, "backend": "otg", "online": true })).unwrap()
                } else {
                    serde_json::to_vec(&json!({
                        "version": "0.2.9",
                        "platform": { "mode": "linux" },
                        "capabilities": { "hid": { "available": true } }
                    }))
                    .unwrap()
                };
                let h = format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n", b.len());
                let _ = stream.write_all(h.as_bytes()).await;
                let _ = stream.write_all(&b).await;
            });
        }
    });

    let mut cfg = KvmConfig::with_explicit_url(&base_url);
    cfg.driver = KVM_BACKEND_ONEKVM.to_string();
    let driver = super::kvmd_driver::KvmdCompatDriver::new(cfg);
    assert!(driver.probe().await.available);

    // 1. Delayed rejection (45ms) fails the exact rejected command (never misattributed to next).
    let err1 = driver
        .send_hid(KvmHidCommand::Key { key: "Enter".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap_err();
    assert_eq!(err1.code, KVM_ERROR_KVM_UNAVAILABLE);

    // Next command on fresh connection succeeds cleanly and measures RTT overhead.
    let t0 = std::time::Instant::now();
    driver
        .send_hid(KvmHidCommand::Key { key: "Enter".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap();
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    println!("HID_WS_BARRIER_RTT_MS={elapsed_ms:.2}");

    // 2. Server closes WS after binary frame before Pong -> fails closed (never false Ok).
    *mode.lock().unwrap() = Mode::CloseWithoutPong;
    let err_close = driver
        .send_hid(KvmHidCommand::Key { key: "Enter".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap_err();
    assert_eq!(err_close.code, KVM_ERROR_KVM_UNAVAILABLE);

    // 3. Handshake without initial status frame fails closed (never fabricates 0).
    driver.test_disconnect_onekvm_hid_ws().await;
    *mode.lock().unwrap() = Mode::MissingGreeting;
    let err_greet = driver.test_onekvm_hid_ws_handshake().await.unwrap_err();
    assert_eq!(err_greet.code, KVM_ERROR_KVM_UNAVAILABLE);

    srv.abort();
}

#[tokio::test]
async fn onekvm_v2_msd_download_id_wait_early_complete_and_failure_propagation() {
    use futures_util::{SinkExt, StreamExt};

    #[derive(Clone, Copy)]
    enum DlMode {
        DelayedComplete,
        EarlyCompleteBeforePostReply,
        DelayedFailure,
        EarlyFailureBeforePostReply,
        UnrelatedDownloadIdleTimeout,
    }
    #[derive(Default)]
    struct DlState {
        mode: Option<DlMode>,
        images: Vec<Value>,
        seq: usize,
    }
    let st = Arc::new(StdMutex::new(DlState {
        mode: Some(DlMode::DelayedComplete),
        ..Default::default()
    }));
    let (ev_tx, _) = tokio::sync::broadcast::channel::<Value>(32);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");

    let srv_st = Arc::clone(&st);
    let srv_ev = ev_tx.clone();
    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { break; };
            let st_c = Arc::clone(&srv_st);
            let ev_c = srv_ev.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut n0 = 0usize;
                let mut peek = [0u8; 4096];
                if let Ok(n) = stream.peek(&mut peek).await {
                    n0 = n;
                }
                if n0 == 0 { return; }
                let head_p = String::from_utf8_lossy(&peek[..n0]);
                if head_p.starts_with("GET /api/ws ") {
                    let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else { return; };
                    // Upstream One-KVM registers broadcast receiver ONLY AFTER reading the subscribe message,
                    // intentionally delayed here so only a client waiting for the WS barrier catches instant events.
                    let mut rx: Option<tokio::sync::broadcast::Receiver<Value>> = None;
                    loop {
                        tokio::select! {
                            msg = ws.next() => {
                                match msg {
                                    Some(Ok(tokio_tungstenite::tungstenite::Message::Text(txt))) => {
                                        if let Ok(v) = serde_json::from_str::<Value>(txt.as_str()) {
                                            let sub_ok = v.get("type").and_then(|t| t.as_str()) == Some("subscribe")
                                                && v.get("payload").and_then(|p| p.get("topics")).and_then(|t| t.as_array())
                                                    .is_some_and(|arr| arr.iter().any(|x| x.as_str() == Some("msd.download_progress")));
                                            if sub_ok && rx.is_none() {
                                                tokio::time::sleep(Duration::from_millis(50)).await;
                                                rx = Some(ev_c.subscribe());
                                            }
                                        }
                                    }
                                    Some(Ok(tokio_tungstenite::tungstenite::Message::Ping(p))) => {
                                        let _ = ws.send(tokio_tungstenite::tungstenite::Message::Pong(p)).await;
                                    }
                                    Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_))) | None | Some(Err(_)) => break,
                                    _ => {}
                                }
                            }
                            ev = async {
                                match rx.as_mut() {
                                    Some(r) => r.recv().await,
                                    None => std::future::pending().await,
                                }
                            } => {
                                if let Ok(v) = ev {
                                    let _ = ws.send(tokio_tungstenite::tungstenite::Message::Text(v.to_string().into())).await;
                                }
                            }
                        }
                    }
                    return;
                }
                let hend = loop {
                    let Ok(r) = stream.read(&mut tmp).await else { return; };
                    if r == 0 { return; }
                    buf.extend_from_slice(&tmp[..r]);
                    if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") { break p; }
                };
                let head = String::from_utf8_lossy(&buf[..hend]).to_string();
                let req_line = head.lines().next().unwrap_or("");
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or("GET");
                let path = parts.next().unwrap_or("/");
                let (code, body_val) = match (method, path) {
                    ("GET", "/api/info") => (
                        200,
                        json!({
                            "version": "0.2.9",
                            "platform": { "mode": "linux", "otg": { "available": true } },
                            "capabilities": { "msd": { "available": true } }
                        }),
                    ),
                    ("GET", "/api/msd/status") => (
                        200,
                        json!({ "available": true, "state": { "available": true, "mounted_media": [] } }),
                    ),
                    ("GET", "/api/msd/images") => (200, Value::Array(st_c.lock().unwrap().images.clone())),
                    ("POST", "/api/msd/images/download") => {
                        let (mode, dl_id) = {
                            let mut g = st_c.lock().unwrap();
                            g.seq += 1;
                            (g.mode.unwrap(), format!("dl_{}", g.seq))
                        };
                        match mode {
                            DlMode::DelayedComplete => {
                                let st_bg = Arc::clone(&st_c);
                                let ev_bg = ev_c.clone();
                                let id_bg = dl_id.clone();
                                tokio::spawn(async move {
                                    tokio::time::sleep(Duration::from_millis(50)).await;
                                    st_bg.lock().unwrap().images = vec![json!({ "id": "img_dl1", "name": "delayed.iso", "size": 2048 })];
                                    let _ = ev_bg.send(json!({
                                        "event": "msd.download_progress",
                                        "data": { "download_id": id_bg, "status": "completed" }
                                    }));
                                });
                            }
                            DlMode::EarlyCompleteBeforePostReply => {
                                st_c.lock().unwrap().images = vec![json!({ "id": "img_dl2", "name": "early.iso", "size": 4096 })];
                                let _ = ev_c.send(json!({
                                    "event": "msd.download_progress",
                                    "data": { "download_id": dl_id, "status": "completed" }
                                }));
                                tokio::time::sleep(Duration::from_millis(40)).await;
                            }
                            DlMode::DelayedFailure => {
                                let ev_bg = ev_c.clone();
                                let id_bg = dl_id.clone();
                                tokio::spawn(async move {
                                    tokio::time::sleep(Duration::from_millis(40)).await;
                                    let _ = ev_bg.send(json!({
                                        "event": "msd.download_progress",
                                        "data": { "download_id": id_bg, "status": "failed", "error_code": "MSD_REMOTE_DOWNLOAD_FAILED" }
                                    }));
                                });
                            }
                            DlMode::EarlyFailureBeforePostReply => {
                                let _ = ev_c.send(json!({
                                    "event": "msd.download_progress",
                                    "data": { "download_id": dl_id, "status": "failed", "error_code": "MSD_EARLY_FAIL" }
                                }));
                                tokio::time::sleep(Duration::from_millis(40)).await;
                            }
                            DlMode::UnrelatedDownloadIdleTimeout => {
                                let ev_bg = ev_c.clone();
                                tokio::spawn(async move {
                                    for _ in 0..8 {
                                        tokio::time::sleep(Duration::from_millis(45)).await;
                                        let _ = ev_bg.send(json!({
                                            "event": "msd.download_progress",
                                            "data": { "download_id": "unrelated_other_dl", "status": "downloading", "progress_pct": 50.0 }
                                        }));
                                    }
                                });
                            }
                        }
                        (200, json!({ "download_id": dl_id, "status": "started" }))
                    }
                    _ => (404, json!({ "error": "not_found" })),
                };
                let bytes = serde_json::to_vec(&body_val).unwrap();
                let h = format!("HTTP/1.1 {code} OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n", bytes.len());
                let _ = stream.write_all(h.as_bytes()).await;
                let _ = stream.write_all(&bytes).await;
            });
        }
    });

    let mut cfg = KvmConfig::with_explicit_url(&base_url);
    cfg.driver = KVM_BACKEND_ONEKVM.to_string();
    let driver = super::kvmd_driver::KvmdCompatDriver::new(cfg)
        .with_write_remote_timeouts(Duration::from_millis(180), Duration::from_millis(800));
    assert!(driver.probe().await.available);

    // 1. Delayed completion waits until WS terminal event & exposes listed image.
    let res1 = driver
        .msd(super::driver::KvmMsdRequest {
            action: "upload_url".to_string(),
            image: Some("delayed.iso".to_string()),
            url: Some("https://example.com/delayed.iso".to_string()),
            mode: None,
        })
        .await
        .unwrap();
    assert_eq!(res1["storage"]["images"][0]["name"], json!("delayed.iso"));

    // 2. Early completion emitted BEFORE POST returns download_id still succeeds despite delayed server subscribe.
    st.lock().unwrap().mode = Some(DlMode::EarlyCompleteBeforePostReply);
    let res2 = driver
        .msd(super::driver::KvmMsdRequest {
            action: "upload_url".to_string(),
            image: Some("early.iso".to_string()),
            url: Some("https://example.com/early.iso".to_string()),
            mode: None,
        })
        .await
        .unwrap();
    assert_eq!(res2["storage"]["images"][0]["name"], json!("early.iso"));

    // 3. Delayed failure propagates error instead of returning premature Ok.
    st.lock().unwrap().mode = Some(DlMode::DelayedFailure);
    let err3 = driver
        .msd(super::driver::KvmMsdRequest {
            action: "upload_url".to_string(),
            image: Some("fail.iso".to_string()),
            url: Some("https://example.com/fail.iso".to_string()),
            mode: None,
        })
        .await
        .unwrap_err();
    assert!(err3.message.contains("MSD_REMOTE_DOWNLOAD_FAILED"));

    // 4. Early failure emitted BEFORE POST returns download_id is not lost.
    st.lock().unwrap().mode = Some(DlMode::EarlyFailureBeforePostReply);
    let err4 = driver
        .msd(super::driver::KvmMsdRequest {
            action: "upload_url".to_string(),
            image: Some("early-fail.iso".to_string()),
            url: Some("https://example.com/early-fail.iso".to_string()),
            mode: None,
        })
        .await
        .unwrap_err();
    assert!(err4.message.contains("MSD_EARLY_FAIL"));

    // 5. Progress events for unrelated download_ids do NOT refresh idle timeout.
    st.lock().unwrap().mode = Some(DlMode::UnrelatedDownloadIdleTimeout);
    let t_start = std::time::Instant::now();
    let err5 = driver
        .msd(super::driver::KvmMsdRequest {
            action: "upload_url".to_string(),
            image: Some("stalled.iso".to_string()),
            url: Some("https://example.com/stalled.iso".to_string()),
            mode: None,
        })
        .await
        .unwrap_err();
    assert_eq!(err5.code, KVM_ERROR_TIMEOUT);
    assert!(t_start.elapsed() < Duration::from_millis(450), "unrelated events must not extend idle deadline");

    srv.abort();
}

#[tokio::test]
async fn onekvm_v2_hid_udc_not_configured_rejects_even_with_ws_greeting_zero_and_recovers() {
    use futures_util::{SinkExt, StreamExt};

    #[derive(Clone, Copy)]
    enum HidScenario {
        OtgNotAttached,
        OtgConfigured,
        Ch9329OnlineWithOtgNotAttached,
        Ch9329OfflineWithOtgConfigured,
    }
    struct UdcMockState {
        scenario: HidScenario,
        ws_frames_received: usize,
    }
    let state = Arc::new(StdMutex::new(UdcMockState {
        scenario: HidScenario::OtgNotAttached,
        ws_frames_received: 0,
    }));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");

    let st_srv = Arc::clone(&state);
    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { break; };
            let st = Arc::clone(&st_srv);
            tokio::spawn(async move {
                let mut peek = [0u8; 4096];
                let Ok(n) = stream.peek(&mut peek).await else { return; };
                if n == 0 { return; }
                let head_p = String::from_utf8_lossy(&peek[..n]);
                if head_p.starts_with("GET /api/ws/hid ") {
                    // Mimic upstream One-KVM 0.2.9: always sends greeting byte 0 and replies Pong even when UDC is not attached.
                    let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else { return; };
                    let _ = ws.send(tokio_tungstenite::tungstenite::Message::Binary(vec![0u8].into())).await;
                    while let Some(Ok(msg)) = ws.next().await {
                        match msg {
                            tokio_tungstenite::tungstenite::Message::Binary(_) => {
                                st.lock().unwrap().ws_frames_received += 1;
                            }
                            tokio_tungstenite::tungstenite::Message::Ping(p) => {
                                let _ = ws.send(tokio_tungstenite::tungstenite::Message::Pong(p)).await;
                            }
                            tokio_tungstenite::tungstenite::Message::Close(_) => break,
                            _ => {}
                        }
                    }
                    return;
                }
                let mut buf = [0u8; 4096];
                let rn = stream.read(&mut buf).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..rn]);
                let path = head.lines().next().unwrap_or("").split_whitespace().nth(1).unwrap_or("/");
                let scenario = st.lock().unwrap().scenario;
                let payload = match path {
                    "/api/info" => json!({
                        "version": "0.2.9",
                        "platform": { "mode": "linux" },
                        "capabilities": { "hid": { "available": true, "backend": "Otg" } }
                    }),
                    "/api/hid/status" => match scenario {
                        HidScenario::OtgNotAttached => json!({
                            "available": true,
                            "backend": "otg",
                            "online": false,
                            "error": "UDC is not in configured state",
                            "error_code": "udc_not_configured",
                            "otg": { "enabled": true, "udc_state": "not attached" }
                        }),
                        HidScenario::OtgConfigured => json!({
                            "available": true,
                            "backend": "otg",
                            "online": true,
                            "error": null,
                            "error_code": null,
                            "otg": { "enabled": true, "udc_state": "configured" }
                        }),
                        HidScenario::Ch9329OnlineWithOtgNotAttached => json!({
                            "available": true,
                            "backend": "ch9329",
                            "online": true,
                            "error": null,
                            "error_code": null,
                            "otg": { "enabled": true, "udc_state": "not attached" }
                        }),
                        HidScenario::Ch9329OfflineWithOtgConfigured => json!({
                            "available": true,
                            "backend": "ch9329",
                            "online": false,
                            "error": "Serial port disconnected",
                            "error_code": "serial_disconnected",
                            "otg": { "enabled": true, "udc_state": "configured" }
                        }),
                    },
                    _ => json!({}),
                };
                let bytes = serde_json::to_vec(&payload).unwrap();
                let h = format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n", bytes.len());
                let _ = stream.write_all(h.as_bytes()).await;
                let _ = stream.write_all(&bytes).await;
            });
        }
    });

    let mut cfg = KvmConfig::with_explicit_url(&base_url);
    cfg.driver = KVM_BACKEND_ONEKVM.to_string();
    let driver = super::kvmd_driver::KvmdCompatDriver::new(cfg);
    assert!(driver.probe().await.available);

    // 1. OTG with UDC not attached rejects before touching WS.
    let err = driver
        .send_hid(KvmHidCommand::Key { key: "Enter".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap_err();
    assert_eq!(err.code, KVM_ERROR_KVM_UNAVAILABLE);
    assert!(err.message.contains("udc_not_configured"), "unexpected error: {}", err.message);
    assert_eq!(state.lock().unwrap().ws_frames_received, 0);

    // 2. Same OTG driver recovers once UDC is configured.
    state.lock().unwrap().scenario = HidScenario::OtgConfigured;
    driver
        .send_hid(KvmHidCommand::Key { key: "Enter".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap();
    let after_otg = state.lock().unwrap().ws_frames_received;
    assert!(after_otg >= 2);

    // 3. Composite CH9329 serial HID online with unrelated OTG UDC "not attached" succeeds cleanly.
    driver.test_disconnect_onekvm_hid_ws().await;
    state.lock().unwrap().scenario = HidScenario::Ch9329OnlineWithOtgNotAttached;
    driver
        .send_hid(KvmHidCommand::Key { key: "Enter".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap();
    assert!(state.lock().unwrap().ws_frames_received > after_otg);

    // 4. Non-OTG CH9329 truly offline still rejects cleanly even when OTG UDC is configured.
    driver.test_disconnect_onekvm_hid_ws().await;
    state.lock().unwrap().scenario = HidScenario::Ch9329OfflineWithOtgConfigured;
    let err_serial = driver
        .send_hid(KvmHidCommand::Key { key: "Enter".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap_err();
    assert_eq!(err_serial.code, KVM_ERROR_KVM_UNAVAILABLE);
    assert!(err_serial.message.contains("serial_disconnected"), "unexpected error: {}", err_serial.message);

    srv.abort();
}

#[tokio::test]
async fn onekvm_v2_msd_unmount_routes_image_vs_drive_and_mixed_mounts() {
    #[derive(Default)]
    struct MountState {
        mounted_media: Vec<Value>,
        actions: Vec<String>,
    }
    let state = Arc::new(StdMutex::new(MountState {
        mounted_media: vec![json!({
            "id": "drive",
            "name": "Virtual USB Drive",
            "kind": "drive",
            "cdrom": false
        })],
        actions: Vec::new(),
    }));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");

    let st_srv = Arc::clone(&state);
    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { break; };
            let st = Arc::clone(&st_srv);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let rn = stream.read(&mut buf).await.unwrap_or(0);
                if rn == 0 { return; }
                let head = String::from_utf8_lossy(&buf[..rn]).to_string();
                let mut parts = head.lines().next().unwrap_or("").split_whitespace();
                let method = parts.next().unwrap_or("GET");
                let path = parts.next().unwrap_or("/");
                let body_val = match (method, path) {
                    ("GET", "/api/info") => json!({
                        "version": "0.2.9",
                        "platform": { "mode": "linux", "otg": { "available": true } },
                        "capabilities": { "msd": { "available": true } }
                    }),
                    ("GET", "/api/msd/status") => {
                        let mounted = st.lock().unwrap().mounted_media.clone();
                        json!({
                            "available": true,
                            "state": {
                                "available": true,
                                "disk_mode": "multi",
                                "mounted_count": mounted.len(),
                                "mounted_media": mounted
                            }
                        })
                    }
                    ("GET", "/api/msd/images") => json!([{ "id": "img_1", "name": "boot.iso", "size": 1024 }]),
                    ("DELETE", "/api/msd/drive/mount") => {
                        let mut g = st.lock().unwrap();
                        g.actions.push("DELETE /api/msd/drive/mount".to_string());
                        g.mounted_media.retain(|m| m.get("kind").and_then(|k| k.as_str()) != Some("drive"));
                        json!({ "unmounted": true })
                    }
                    ("DELETE", "/api/msd/images/img_1/mount") => {
                        let mut g = st.lock().unwrap();
                        g.actions.push("DELETE /api/msd/images/img_1/mount".to_string());
                        g.mounted_media.retain(|m| m.get("id").and_then(|i| i.as_str()) != Some("img_1"));
                        json!({ "unmounted": true })
                    }
                    ("DELETE", p) if p.starts_with("/api/msd/images/") => {
                        // Upstream image unmount handler ignores kind=drive while still returning 200 OK.
                        st.lock().unwrap().actions.push(format!("DELETE {p}"));
                        json!({ "unmounted": false })
                    }
                    _ => json!({}),
                };
                let bytes = serde_json::to_vec(&body_val).unwrap();
                let h = format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n", bytes.len());
                let _ = stream.write_all(h.as_bytes()).await;
                let _ = stream.write_all(&bytes).await;
            });
        }
    });

    let mut cfg = KvmConfig::with_explicit_url(&base_url);
    cfg.driver = KVM_BACKEND_ONEKVM.to_string();
    let driver = create_kvm_driver(cfg);
    assert!(driver.probe().await.available);

    // 1. Virtual USB drive only: projected as connected, generic unmount hits /api/msd/drive/mount.
    let before_drive = driver
        .msd(super::driver::KvmMsdRequest { action: "list".to_string(), image: None, url: None, mode: None })
        .await
        .unwrap();
    assert_eq!(before_drive["drive"]["connected"], json!(true));
    let after_drive = driver
        .msd(super::driver::KvmMsdRequest { action: "unmount".to_string(), image: None, url: None, mode: None })
        .await
        .unwrap();
    assert_eq!(after_drive["drive"]["connected"], json!(false));
    assert_eq!(state.lock().unwrap().actions, vec!["DELETE /api/msd/drive/mount"]);

    // 2. Image only: generic unmount hits /api/msd/images/img_1/mount.
    state.lock().unwrap().actions.clear();
    state.lock().unwrap().mounted_media = vec![json!({
        "id": "img_1",
        "name": "boot.iso",
        "kind": "image",
        "cdrom": true
    })];
    let after_img = driver
        .msd(super::driver::KvmMsdRequest { action: "unmount".to_string(), image: None, url: None, mode: None })
        .await
        .unwrap();
    assert_eq!(after_img["drive"]["connected"], json!(false));
    assert_eq!(state.lock().unwrap().actions, vec!["DELETE /api/msd/images/img_1/mount"]);

    // 3. Mixed mount (drive + image): generic unmount unmounts BOTH via their respective endpoints.
    state.lock().unwrap().actions.clear();
    state.lock().unwrap().mounted_media = vec![
        json!({ "id": "drive", "name": "Virtual USB Drive", "kind": "drive", "cdrom": false }),
        json!({ "id": "img_1", "name": "boot.iso", "kind": "image", "cdrom": true }),
    ];
    let after_mixed = driver
        .msd(super::driver::KvmMsdRequest { action: "unmount".to_string(), image: None, url: None, mode: None })
        .await
        .unwrap();
    assert_eq!(after_mixed["drive"]["connected"], json!(false));
    assert_eq!(after_mixed["state"]["mounted_media"], json!([]));
    {
        let acts = &state.lock().unwrap().actions;
        assert!(acts.contains(&"DELETE /api/msd/drive/mount".to_string()));
        assert!(acts.contains(&"DELETE /api/msd/images/img_1/mount".to_string()));
    }

    // 4. Empty unmount remains idempotent.
    state.lock().unwrap().actions.clear();
    let empty_res = driver
        .msd(super::driver::KvmMsdRequest { action: "unmount".to_string(), image: None, url: None, mode: None })
        .await
        .unwrap();
    assert_eq!(empty_res["drive"]["connected"], json!(false));
    assert!(state.lock().unwrap().actions.is_empty());

    srv.abort();
}

#[test]
fn v4l2m2m_build_ffmpeg_args_uses_nv12_and_preserves_other_backends() {
    use super::encoder::{
        build_ffmpeg_args, EncoderPlan, KvmEncoderBackend, KvmPerformanceTier, KvmVideoCodec,
        LIVE_FLUSH_PROBE_TIMEOUT,
    };

    assert!(
        LIVE_FLUSH_PROBE_TIMEOUT >= Duration::from_millis(2_500),
        "LIVE_FLUSH_PROBE_TIMEOUT must be >= 2500ms for ARMv7 cold starts"
    );

    let make_plan = |backend: KvmEncoderBackend| EncoderPlan {
        codec: KvmVideoCodec::H264,
        backend,
        performance_tier: KvmPerformanceTier::Constrained,
        fps: 5,
        max_bitrate_kbps: 400,
        max_width: 1280,
        max_height: 720,
        threads: Some(2),
        vaapi_device: (backend == KvmEncoderBackend::FfmpegVaapi)
            .then(|| "/dev/dri/renderD128".to_string()),
        v4l2_m2m_device: None,
        hw_mjpeg_decoder: None,
    };

    let v4l2_args = build_ffmpeg_args(&make_plan(KvmEncoderBackend::FfmpegV4l2m2m));
    assert!(
        !v4l2_args.iter().any(|a| a == "yuv420p"),
        "h264_v4l2m2m args must never force yuv420p: {:?}",
        v4l2_args
    );
    let v4l2_vf = v4l2_args
        .windows(2)
        .find(|w| w[0] == "-vf")
        .map(|w| w[1].as_str())
        .unwrap();
    assert!(
        v4l2_vf.ends_with(",format=nv12"),
        "h264_v4l2m2m -vf must convert output to nv12: {v4l2_vf}"
    );

    let vaapi_args = build_ffmpeg_args(&make_plan(KvmEncoderBackend::FfmpegVaapi));
    let vaapi_vf = vaapi_args
        .windows(2)
        .find(|w| w[0] == "-vf")
        .map(|w| w[1].as_str())
        .unwrap();
    assert!(vaapi_vf.ends_with(",format=nv12,hwupload"));
    assert!(vaapi_args.windows(2).any(|w| w == ["-vaapi_device", "/dev/dri/renderD128"]));

    for sw_backend in [
        KvmEncoderBackend::FfmpegLibx264,
        KvmEncoderBackend::FfmpegOpenh264,
        KvmEncoderBackend::FfmpegVideotoolbox,
        KvmEncoderBackend::FfmpegQsv,
    ] {
        let args = build_ffmpeg_args(&make_plan(sw_backend));
        assert!(
            args.windows(2).any(|w| w == ["-pix_fmt", "yuv420p"]),
            "backend {:?} must preserve -pix_fmt yuv420p: {:?}",
            sw_backend,
            args
        );
    }
}

#[test]
fn flv_h264_demuxer_handles_empty_avcc_with_annexb_and_strict_avcc_after_config() {
    use super::encoder::FlvH264Demuxer;

    let push_flv_tag = |out: &mut Vec<u8>, body: &[u8]| {
        let sz = body.len() as u32;
        out.push(0x09);
        out.extend_from_slice(&sz.to_be_bytes()[1..4]);
        out.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0]);
        out.extend_from_slice(body);
        out.extend_from_slice(&(11 + sz).to_be_bytes());
    };
    let flv_header = [b'F', b'L', b'V', 0x01, 0x01, 0, 0, 0, 9, 0, 0, 0, 0];

    // 1. Real Baseline 1280x720 SPS + empty 0-byte avc_packet_type=0 + mixed 3/4-byte Annex-B tags
    //    containing intra-NAL 00 00 03 emulation prevention bytes, followed by standalone IDR & P-frame.
    let sps_720p = [
        0x67u8, 0x42, 0xC0, 0x1F, 0xD9, 0x00, 0x50, 0x05, 0xBB, 0x01, 0x10, 0x00, 0x00, 0x03,
        0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0x20, 0xF1, 0x83, 0x19, 0x60,
    ];
    let pps = [0x68u8, 0xCE, 0x3C, 0x80];
    let idr_with_epb = [0x65u8, 0x88, 0x84, 0x00, 0x00, 0x03, 0x00, 0x01, 0xAA, 0xBB];
    let p_with_epb = [0x41u8, 0x9A, 0x00, 0x00, 0x03, 0x01, 0x22, 0x33];

    let mut flv = flv_header.to_vec();
    // 0-byte avc_packet_type=0 sequence header (as emitted by h264_v4l2m2m)
    push_flv_tag(&mut flv, &[0x17, 0x00, 0x00, 0x00, 0x00]);

    // Parameter-set-only tag (mixed 4-byte SPS + 3-byte PPS, NO VCL slice) MUST emit 0 AUs
    // while still caching SPS/PPS and dimensions for the next IDR.
    let mut sps_pps_only_tag = vec![0x17, 0x01, 0x00, 0x00, 0x00];
    sps_pps_only_tag.extend_from_slice(&[0x00, 0x00, 0x00, 0x01]);
    sps_pps_only_tag.extend_from_slice(&sps_720p);
    sps_pps_only_tag.extend_from_slice(&[0x00, 0x00, 0x01]);
    sps_pps_only_tag.extend_from_slice(&pps);
    push_flv_tag(&mut flv, &sps_pps_only_tag);

    // AUD + SEI metadata-only tag (NO VCL slice) MUST also emit 0 AUs.
    let mut aud_sei_only_tag = vec![0x27, 0x01, 0x00, 0x00, 0x00];
    aud_sei_only_tag.extend_from_slice(&[0x00, 0x00, 0x01, 0x09, 0x10]);
    aud_sei_only_tag.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x06, 0x05, 0x01, 0x80]);
    push_flv_tag(&mut flv, &aud_sei_only_tag);

    let mut demuxer = FlvH264Demuxer::new();
    for chunk in flv.chunks(7) {
        let non_vcl_aus = demuxer.push_bytes(chunk).unwrap();
        assert!(
            non_vcl_aus.is_empty(),
            "non-VCL Annex-B tags (SPS/PPS or AUD/SEI) must never emit an AU, got {}",
            non_vcl_aus.len()
        );
    }

    // Tag 1 (standalone IDR after SPS/PPS-only tag): cached SPS/PPS MUST be prepended!
    let mut tag1_body = Vec::new();
    let mut tag1 = vec![0x17, 0x01, 0x00, 0x00, 0x00];
    tag1.extend_from_slice(&[0x00, 0x00, 0x00, 0x01]);
    tag1.extend_from_slice(&idr_with_epb);
    push_flv_tag(&mut tag1_body, &tag1);

    // Tag 2 (P-frame): 3-byte AUD + 4-byte P-slice with 00 00 03 preserved
    let mut tag2 = vec![0x27, 0x01, 0x00, 0x00, 0x00];
    tag2.extend_from_slice(&[0x00, 0x00, 0x01, 0x09, 0x30]);
    tag2.extend_from_slice(&[0x00, 0x00, 0x00, 0x01]);
    tag2.extend_from_slice(&p_with_epb);
    push_flv_tag(&mut tag1_body, &tag2);

    // Tag 3 (standalone keyframe missing SPS/PPS): 3-byte IDR -> cached SPS/PPS must still be prepended!
    let mut tag3 = vec![0x17, 0x01, 0x00, 0x00, 0x00];
    tag3.extend_from_slice(&[0x00, 0x00, 0x01, 0x65, 0x88, 0x99]);
    push_flv_tag(&mut tag1_body, &tag3);

    let mut aus = Vec::new();
    for chunk in tag1_body.chunks(7) {
        aus.extend(demuxer.push_bytes(chunk).unwrap());
    }
    assert_eq!(aus.len(), 3);
    assert!(aus[0].keyframe);
    assert_eq!((aus[0].width, aus[0].height), (Some(1280), Some(720)));
    assert!(
        aus[0].data.windows(sps_720p.len()).any(|w| w == sps_720p),
        "AU1 after SPS/PPS-only tag must prepend cached SPS"
    );
    assert!(
        aus[0].data.windows(pps.len()).any(|w| w == pps),
        "AU1 after SPS/PPS-only tag must prepend cached PPS"
    );
    assert!(
        aus[0].data.windows(idr_with_epb.len()).any(|w| w == idr_with_epb),
        "intra-NAL 00 00 03 emulation prevention bytes must be preserved in AU1"
    );

    assert!(!aus[1].keyframe);
    assert_eq!((aus[1].width, aus[1].height), (Some(1280), Some(720)));
    assert!(
        aus[1].data.windows(p_with_epb.len()).any(|w| w == p_with_epb),
        "intra-NAL 00 00 03 emulation prevention bytes must be preserved in P frame"
    );

    assert!(aus[2].keyframe);
    assert!(aus[2].data.windows(sps_720p.len()).any(|w| w == sps_720p));
    assert!(aus[2].data.windows(pps.len()).any(|w| w == pps));

    // 2. Non-empty truncated avcC (1..=6 bytes) MUST still fail
    for bad_len in 1..=6 {
        let mut bad_flv = flv_header.to_vec();
        let mut bad_seq = vec![0x17, 0x00, 0x00, 0x00, 0x00];
        bad_seq.extend(vec![0x01u8; bad_len]);
        push_flv_tag(&mut bad_flv, &bad_seq);
        let mut d = FlvH264Demuxer::new();
        let err = d.push_bytes(&bad_flv).unwrap_err();
        assert!(
            err.contains("Truncated AVCDecoderConfigurationRecord"),
            "truncated {bad_len}-byte avcC must fail, got {err}"
        );
    }

    // 3. Once valid non-empty avcC is parsed (has_avcc_config == true), an AVCC NAL whose 4-byte
    //    length prefix is 0x00000105 (261 bytes -> starts with 00 00 01!) MUST use AVCC length parsing.
    let mut avcc_flv = flv_header.to_vec();
    let mut seq = vec![0x17, 0x00, 0x00, 0x00, 0x00, 0x01, 0x42, 0xC0, 0x1F, 0xFF, 0xE1];
    seq.extend_from_slice(&(sps_720p.len() as u16).to_be_bytes());
    seq.extend_from_slice(&sps_720p);
    seq.push(0x01);
    seq.extend_from_slice(&(pps.len() as u16).to_be_bytes());
    seq.extend_from_slice(&pps);
    push_flv_tag(&mut avcc_flv, &seq);

    let mut nal_261 = vec![0x65u8; 0x0105];
    nal_261[1] = 0x88;
    let mut avcc_idr = vec![0x17, 0x01, 0x00, 0x00, 0x00];
    avcc_idr.extend_from_slice(&(nal_261.len() as u32).to_be_bytes()); // [0x00, 0x00, 0x01, 0x05]
    avcc_idr.extend_from_slice(&nal_261);
    push_flv_tag(&mut avcc_flv, &avcc_idr);

    let mut avcc_demuxer = FlvH264Demuxer::new();
    let avcc_aus = avcc_demuxer.push_bytes(&avcc_flv).unwrap();
    assert_eq!(avcc_aus.len(), 1);
    assert!(avcc_aus[0].keyframe);
    let mut expected_avcc = Vec::new();
    for nal in [&sps_720p[..], &pps[..], &nal_261[..]] {
        expected_avcc.extend_from_slice(&[0x00, 0x00, 0x00, 0x01]);
        expected_avcc.extend_from_slice(nal);
    }
    assert_eq!(avcc_aus[0].data, expected_avcc);

    // Non-VCL AVCC tag (AUD + SEI without VCL) must also emit 0 AUs.
    let mut avcc_non_vcl_flv = Vec::new();
    let mut avcc_aud_sei = vec![0x27, 0x01, 0x00, 0x00, 0x00];
    avcc_aud_sei.extend_from_slice(&2u32.to_be_bytes());
    avcc_aud_sei.extend_from_slice(&[0x09, 0x10]);
    avcc_aud_sei.extend_from_slice(&4u32.to_be_bytes());
    avcc_aud_sei.extend_from_slice(&[0x06, 0x05, 0x01, 0x80]);
    push_flv_tag(&mut avcc_non_vcl_flv, &avcc_aud_sei);
    assert!(avcc_demuxer.push_bytes(&avcc_non_vcl_flv).unwrap().is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn smoke_probe_v4l2m2m_uses_nv12_and_accepts_cold_start_empty_avcc_annexb() {
    use super::encoder::{
        probe_ffmpeg_capabilities, DeviceProbeEnv, KvmEncoderBackend, KvmEncoderOptions,
    };
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-v4l2probe-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let mock_ffmpeg = dir.join("mock-ffmpeg");
    let args_log = dir.join("v4l2-probe-args.log");

    // Emit FLV header + empty 0-byte avc_packet_type=0 + Annex-B keyframe tag after 1.25s cold start
    // (> old 1100ms timeout, < 2500ms LIVE_FLUSH_PROBE_TIMEOUT) ONLY when -pix_fmt nv12 is passed.
    let script = format!(
        r#"#!/usr/bin/env python3
import sys, time
args = sys.argv[1:]
if "-encoders" in args:
    sys.stdout.write("Encoders:\n V..... h264_v4l2m2m         V4L2 mem2mem H.264\n V..... libx264              libx264\n")
    sys.exit(0)
if "h264_v4l2m2m" in args:
    with open({log_path:?}, "w") as f:
        f.write(" ".join(args))
    if "-pix_fmt" in args:
        idx = args.index("-pix_fmt")
        if idx + 1 >= len(args) or args[idx + 1] != "nv12":
            sys.exit(1)
    frame = sys.stdin.buffer.read(128 * 128 * 3 // 2)
    if len(frame) != 128 * 128 * 3 // 2:
        sys.exit(1)
    time.sleep(1.25)
    def flv_tag(body):
        sz = len(body)
        return bytes([9, (sz >> 16) & 0xff, (sz >> 8) & 0xff, sz & 0xff, 0, 0, 0, 0, 0, 0, 0]) + body + (11 + sz).to_bytes(4, "big")
    flv_hdr = b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00"
    seq0 = bytes([0x17, 0x00, 0x00, 0x00, 0x00])
    tag1 = bytes([0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 1, 0x67, 0x42, 0xC0, 0x1F, 0, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80, 0, 0, 0, 1, 0x65, 0x88, 0x84])
    sys.stdout.buffer.write(flv_hdr + flv_tag(seq0) + flv_tag(tag1))
    sys.stdout.buffer.flush()
    time.sleep(5)
elif "libx264" in args:
    sys.exit(1)
"#,
        log_path = args_log.to_string_lossy().to_string()
    );
    std::fs::write(&mock_ffmpeg, script).unwrap();
    std::fs::set_permissions(&mock_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    let env = DeviceProbeEnv {
        v4l2_nodes: vec![std::path::PathBuf::from("/dev/video0")],
        vaapi_render_nodes: Vec::new(),
        is_macos: false,
    };
    let caps = probe_ffmpeg_capabilities(
        &KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
        &env,
    )
    .await;

    assert_eq!(caps.selected_h264, Some(KvmEncoderBackend::FfmpegV4l2m2m));
    let logged = std::fs::read_to_string(&args_log).unwrap();
    assert!(logged.contains("-pix_fmt nv12"), "logged probe args: {logged}");
    assert!(!logged.contains("yuv420p"), "logged probe args: {logged}");

    // Also verify fatal ffmpeg stderr ("Error while opening encoder" while pipe:0 stays open)
    // aborts smoke_probe_encoder immediately without stalling LIVE_FLUSH_PROBE_TIMEOUT (2500ms).
    let fatal_script = r#"#!/usr/bin/env python3
import sys, time
args = sys.argv[1:]
if "-encoders" in args:
    sys.stdout.write("Encoders:\n V..... h264_v4l2m2m         V4L2 mem2mem H.264\n V..... libx264              libx264\n")
    sys.exit(0)
if "h264_v4l2m2m" in args:
    sys.stdin.buffer.read(128 * 128 * 3 // 2)
    sys.stderr.write("[vost#0:0/h264_v4l2m2m] Error while opening encoder\n")
    sys.stderr.flush()
    time.sleep(5)
elif "libx264" in args:
    sys.stdin.buffer.read(128 * 128 * 3 // 2)
    def flv_tag(body):
        sz = len(body)
        return bytes([9, (sz >> 16) & 0xff, (sz >> 8) & 0xff, sz & 0xff, 0, 0, 0, 0, 0, 0, 0]) + body + (11 + sz).to_bytes(4, "big")
    flv_hdr = b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00"
    seq0 = bytes([0x17, 0x00, 0x00, 0x00, 0x00, 0x01, 0x42, 0xC0, 0x1F, 0xFF, 0xE1, 0x00, 0x04, 0x67, 0x42, 0xC0, 0x1F, 0x01, 0x00, 0x04, 0x68, 0xCE, 0x3C, 0x80])
    tag1 = bytes([0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 3, 0x65, 0x88, 0x84])
    sys.stdout.buffer.write(flv_hdr + flv_tag(seq0) + flv_tag(tag1))
    sys.stdout.buffer.flush()
    time.sleep(5)
"#;
    std::fs::write(&mock_ffmpeg, fatal_script).unwrap();
    let t0 = std::time::Instant::now();
    let fallback_caps = probe_ffmpeg_capabilities(
        &KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
        &env,
    )
    .await;
    let elapsed = t0.elapsed();
    assert_eq!(fallback_caps.selected_h264, Some(KvmEncoderBackend::FfmpegLibx264));
    assert!(
        elapsed < Duration::from_millis(1_200),
        "fatal stderr probe should fail fast well before 2500ms timeout, took {:?}",
        elapsed
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn encoder_stall_limit_grants_cold_start_grace_until_first_au_then_drops_to_steady_limit() {
    use super::encoder::FfmpegEncoderProcess;
    use super::video::compute_encoder_stall_limit;
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-stallgrace-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let sink_bin = dir.join("cat-sink");
    std::fs::write(&sink_bin, "#!/bin/sh\nexec cat >/dev/null\n").unwrap();
    std::fs::set_permissions(&sink_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

    let mut proc = FfmpegEncoderProcess::spawn(sink_bin.to_string_lossy().as_ref(), &[]).unwrap();
    assert!(!proc.has_emitted_au());

    // Without encoder_proc -> steady 1500ms floor (or min_interval * 3 when larger)
    assert_eq!(
        compute_encoder_stall_limit(Duration::from_millis(100), None),
        Duration::from_millis(1_500)
    );
    // Before first AU -> 3500ms cold-start grace
    assert_eq!(
        compute_encoder_stall_limit(Duration::from_millis(100), Some(&proc)),
        Duration::from_millis(3_500)
    );
    assert_eq!(
        compute_encoder_stall_limit(Duration::from_millis(1_500), Some(&proc)),
        Duration::from_millis(4_500)
    );

    // After first AU completes -> drops back to steady limit (1500ms at 10fps)
    let _ = proc.record_au_completed();
    assert!(proc.has_emitted_au());
    assert_eq!(
        compute_encoder_stall_limit(Duration::from_millis(100), Some(&proc)),
        Duration::from_millis(1_500)
    );

    proc.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn live_h264_pipeline_survives_1850ms_cold_start_first_frame_without_tripping_to_mjpeg() {
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-coldstart-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let mock_ffmpeg = dir.join("mock-ffmpeg-coldstart");
    let pid_file = dir.join("ffmpeg.pid");

    // Probe succeeds immediately with standard encoders; live encode pauses 1.85s (> old 1.5s limit,
    // < 3.5s cold-start grace) before emitting Frame 1 Annex-B AU inside empty-avcC FLV tags.
    let script = format!(
        r#"#!/usr/bin/env python3
import os, sys, time
args = sys.argv[1:]
if "-encoders" in args:
    sys.stdout.write("Encoders:\n V..... libx264              libx264 H.264\n")
    sys.exit(0)
if "-s" in args and "128x128" in args:
    sys.stdin.read(128 * 128 * 3 // 2)
    def flv_tag(body):
        sz = len(body)
        return bytes([9, (sz >> 16) & 0xff, (sz >> 8) & 0xff, sz & 0xff, 0, 0, 0, 0, 0, 0, 0]) + body + (11 + sz).to_bytes(4, "big")
    flv_hdr = b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00"
    seq0 = bytes([0x17, 0x00, 0x00, 0x00, 0x00])
    tag1 = bytes([0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 1, 0x67, 0x42, 0xC0, 0x1F, 0, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80, 0, 0, 0, 1, 0x65, 0x88, 0x84])
    sys.stdout.buffer.write(flv_hdr + flv_tag(seq0) + flv_tag(tag1))
    sys.stdout.buffer.flush()
    time.sleep(5)
    sys.exit(0)

with open({pid_path:?}, "w") as f:
    f.write(str(os.getpid()))
def flv_tag(body):
    sz = len(body)
    return bytes([9, (sz >> 16) & 0xff, (sz >> 8) & 0xff, sz & 0xff, 0, 0, 0, 0, 0, 0, 0]) + body + (11 + sz).to_bytes(4, "big")
sys.stdout.buffer.write(b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00" + flv_tag(bytes([0x17, 0x00, 0x00, 0x00, 0x00])))
sys.stdout.buffer.flush()
buf = b""
first = True
while True:
    chunk = sys.stdin.buffer.read1(65536) if hasattr(sys.stdin.buffer, "read1") else sys.stdin.buffer.read(65536)
    if not chunk:
        break
    buf += chunk
    while b"Content-Length: " in buf:
        idx = buf.index(b"Content-Length: ")
        eol = buf.find(b"\r\n\r\n", idx)
        if eol == -1:
            break
        hdr = buf[idx:eol].decode()
        length = int(hdr.split("Content-Length: ")[1].split("\r\n")[0])
        if len(buf) < eol + 4 + length + 2:
            break
        buf = buf[eol + 4 + length + 2:]
        if first:
            first = False
            time.sleep(1.85)
        tag = bytes([0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 1, 0x67, 0x42, 0xC0, 0x1F, 0, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80, 0, 0, 0, 1, 0x65, 0x88, 0x84])
        sys.stdout.buffer.write(flv_tag(tag))
        sys.stdout.buffer.flush()
"#,
        pid_path = pid_file.to_string_lossy().to_string()
    );
    std::fs::write(&mock_ffmpeg, script).unwrap();
    std::fs::set_permissions(&mock_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    let f1 = minimal_jpeg_with_dimensions(1280, 720);
    let mut f2 = f1.clone();
    f2.push(0x01);
    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(SequenceMockDriver {
            frames: vec![(f1.clone(), 1280, 720), (f2.clone(), 1280, 720)],
            latest_raw: f2.clone(),
            frame_interval: Duration::from_millis(200),
            repeat_tail: true,
            fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        }),
        encoder::KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    plugin.video.set_mem_available_probe_for_test(Arc::new(|| Some(4096)));
    let _ = plugin.probe_capabilities().await;
    let (auth_tx, auth_rx) = tokio::sync::watch::channel(true);
    let _keep = auth_tx;
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let q = plugin.frame_queue();

    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-cold", "requestId": "rcold", "codec": "h264", "fps": 5 }),
        &out_tx,
        &auth_rx,
    );

    let frame = timeout(Duration::from_secs(5), q.pop())
        .await
        .expect("must emit H.264 first frame within 5s even after 1.85s cold start")
        .unwrap();
    assert_eq!(frame.mime_type.as_str(), KVM_FRAME_MIME_H264);

    // Confirm no fallback event to MJPEG was emitted
    while let Ok(ev) = out_rx.try_recv() {
        assert_ne!(
            ev.get("codec").and_then(|v| v.as_str()),
            Some(KVM_VIDEO_CODEC_MJPEG),
            "1.85s cold start must NOT trip H.264 -> MJPEG circuit breaker: {ev}"
        );
    }

    plugin.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn smoke_probe_rejects_annexb_parameter_sets_without_vcl_frame() {
    use super::encoder::{
        probe_ffmpeg_capabilities, DeviceProbeEnv, KvmEncoderOptions,
    };
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-novclprobe-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let mock_ffmpeg = dir.join("mock-ffmpeg");

    // Emit FLV header + 0-byte avc_packet_type=0 + mixed 3/4-byte SPS/PPS-only Annex-B tag,
    // and NEVER emit any VCL frame -> smoke_probe_encoder MUST wait budget and reject.
    let script = r#"#!/usr/bin/env python3
import sys, time
args = sys.argv[1:]
if "-encoders" in args:
    sys.stdout.write("Encoders:\n V..... h264_v4l2m2m         V4L2 mem2mem H.264\n")
    sys.exit(0)
sys.stdin.buffer.read(128 * 128 * 3 // 2)
def flv_tag(body):
    sz = len(body)
    return bytes([9, (sz >> 16) & 0xff, (sz >> 8) & 0xff, sz & 0xff, 0, 0, 0, 0, 0, 0, 0]) + body + (11 + sz).to_bytes(4, "big")
flv_hdr = b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00"
seq0 = bytes([0x17, 0x00, 0x00, 0x00, 0x00])
param_tag = bytes([0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 1, 0x67, 0x42, 0xC0, 0x1F, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80])
sys.stdout.buffer.write(flv_hdr + flv_tag(seq0) + flv_tag(param_tag))
sys.stdout.buffer.flush()
time.sleep(10)
"#;
    std::fs::write(&mock_ffmpeg, script).unwrap();
    std::fs::set_permissions(&mock_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    let env = DeviceProbeEnv {
        v4l2_nodes: vec![std::path::PathBuf::from("/dev/video0")],
        vaapi_render_nodes: Vec::new(),
        is_macos: false,
    };
    let t0 = std::time::Instant::now();
    let caps = probe_ffmpeg_capabilities(
        &KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
        &env,
    )
    .await;
    let elapsed = t0.elapsed();

    assert_eq!(
        caps.selected_h264, None,
        "parameter-set-only Annex-B output without a VCL frame must fail smoke probe"
    );
    assert!(
        elapsed >= super::encoder::LIVE_FLUSH_PROBE_TIMEOUT - Duration::from_millis(200),
        "probe without VCL frame should exhaust LIVE_FLUSH_PROBE_TIMEOUT budget ({:?}), elapsed={:?}",
        super::encoder::LIVE_FLUSH_PROBE_TIMEOUT,
        elapsed
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn live_h264_pipeline_ignores_early_annexb_param_sets_until_delayed_1900ms_idr() {
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-paramfirst-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let mock_ffmpeg = dir.join("mock-ffmpeg-paramfirst");

    let sps_720p: [u8; 25] = [
        0x67, 0x42, 0xC0, 0x1F, 0xD9, 0x00, 0x50, 0x05, 0xBB, 0x01, 0x10, 0x00, 0x00, 0x03,
        0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0x20, 0xF1, 0x83, 0x19, 0x60,
    ];
    let pps: [u8; 4] = [0x68, 0xCE, 0x3C, 0x80];
    let idr_nal: [u8; 4] = [0x65, 0x88, 0x84, 0x21];

    // Live encoder immediately emits empty avc_packet_type=0 + mixed 4/3-byte SPS/PPS-only tag on Frame 1,
    // then sleeps 1.90s (> 1.5s steady stall limit, < 3.5s cold-start grace) before emitting standalone IDR.
    let script = r#"#!/usr/bin/env python3
import sys, time
args = sys.argv[1:]
if "-encoders" in args:
    sys.stdout.write("Encoders:\n V..... libx264              libx264 H.264\n")
    sys.exit(0)
def flv_tag(body):
    sz = len(body)
    return bytes([9, (sz >> 16) & 0xff, (sz >> 8) & 0xff, sz & 0xff, 0, 0, 0, 0, 0, 0, 0]) + body + (11 + sz).to_bytes(4, "big")
if "-s" in args and "128x128" in args:
    sys.stdin.buffer.read(128 * 128 * 3 // 2)
    flv_hdr = b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00"
    seq0 = bytes([0x17, 0x00, 0x00, 0x00, 0x00])
    tag1 = bytes([0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 1, 0x67, 0x42, 0xC0, 0x1F, 0, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80, 0, 0, 0, 1, 0x65, 0x88, 0x84])
    sys.stdout.buffer.write(flv_hdr + flv_tag(seq0) + flv_tag(tag1))
    sys.stdout.buffer.flush()
    time.sleep(5)
    sys.exit(0)

sps = bytes([0x67, 0x42, 0xC0, 0x1F, 0xD9, 0x00, 0x50, 0x05, 0xBB, 0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x03, 0x20, 0xF1, 0x83, 0x19, 0x60])
pps = bytes([0x68, 0xCE, 0x3C, 0x80])
idr = bytes([0x65, 0x88, 0x84, 0x21])
sys.stdout.buffer.write(b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00" + flv_tag(bytes([0x17, 0x00, 0x00, 0x00, 0x00])))
sys.stdout.buffer.flush()
buf = b""
first = True
while True:
    chunk = sys.stdin.buffer.read1(65536) if hasattr(sys.stdin.buffer, "read1") else sys.stdin.buffer.read(65536)
    if not chunk:
        break
    buf += chunk
    while b"Content-Length: " in buf:
        idx = buf.index(b"Content-Length: ")
        eol = buf.find(b"\r\n\r\n", idx)
        if eol == -1:
            break
        hdr = buf[idx:eol].decode()
        length = int(hdr.split("Content-Length: ")[1].split("\r\n")[0])
        if len(buf) < eol + 4 + length + 2:
            break
        buf = buf[eol + 4 + length + 2:]
        if first:
            first = False
            # Immediately emit SPS/PPS-only tag (mixed 4-byte/3-byte start codes, NO VCL)
            param_tag = bytes([0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 1]) + sps + bytes([0, 0, 1]) + pps
            sys.stdout.buffer.write(flv_tag(param_tag))
            sys.stdout.buffer.flush()
            time.sleep(1.90)
        # Emit standalone IDR-only tag without inline SPS/PPS
        idr_tag = bytes([0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 1]) + idr
        sys.stdout.buffer.write(flv_tag(idr_tag))
        sys.stdout.buffer.flush()
"#;
    std::fs::write(&mock_ffmpeg, script).unwrap();
    std::fs::set_permissions(&mock_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    let f1 = minimal_jpeg_with_dimensions(1280, 720);
    let mut f2 = f1.clone();
    f2.push(0x01);
    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(SequenceMockDriver {
            frames: vec![(f1.clone(), 1280, 720), (f2.clone(), 1280, 720)],
            latest_raw: f2.clone(),
            frame_interval: Duration::from_millis(200),
            repeat_tail: true,
            fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        }),
        encoder::KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    plugin.video.set_mem_available_probe_for_test(Arc::new(|| Some(4096)));
    let _ = plugin.probe_capabilities().await;
    let (auth_tx, auth_rx) = tokio::sync::watch::channel(true);
    let _keep = auth_tx;
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let q = plugin.frame_queue();

    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-param-first", "requestId": "rpf", "codec": "h264", "fps": 5 }),
        &out_tx,
        &auth_rx,
    );

    // During the first ~1.0s when ONLY SPS/PPS has been emitted, NO frame may be published.
    let early = timeout(Duration::from_millis(1_000), q.pop()).await;
    assert!(
        early.is_err(),
        "parameter-set-only Annex-B tag must not emit a frame or confirm first AU early"
    );

    // After the ~1.90s delayed IDR arrives, the first real H.264 frame emits with cached SPS/PPS + IDR.
    let frame = timeout(Duration::from_secs(4), q.pop())
        .await
        .expect("delayed ~1.9s IDR after early SPS/PPS must survive cold-start grace without tripping")
        .unwrap();
    assert_eq!(frame.mime_type.as_str(), KVM_FRAME_MIME_H264);
    assert!(frame.payload_bytes.windows(sps_720p.len()).any(|w| w == sps_720p));
    assert!(frame.payload_bytes.windows(pps.len()).any(|w| w == pps));
    assert!(frame.payload_bytes.windows(idr_nal.len()).any(|w| w == idr_nal));

    while let Ok(ev) = out_rx.try_recv() {
        assert_ne!(
            ev.get("codec").and_then(|v| v.as_str()),
            Some(KVM_VIDEO_CODEC_MJPEG),
            "1.9s IDR after early SPS/PPS must NOT trip H.264 -> MJPEG: {ev}"
        );
    }

    plugin.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn encoder_write_timeout_grants_cold_start_grace_only_while_frame0_in_flight_without_au() {
    use super::encoder::FfmpegEncoderProcess;
    use super::video::{
        compute_encoder_write_timeout, DEFAULT_ENCODER_COLD_START_STALL_GRACE,
        DEFAULT_ENCODER_WRITE_TIMEOUT,
    };
    use std::os::unix::fs::PermissionsExt;

    assert_eq!(DEFAULT_ENCODER_WRITE_TIMEOUT, Duration::from_millis(1_500));
    assert_eq!(DEFAULT_ENCODER_COLD_START_STALL_GRACE, Duration::from_millis(3_500));

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-writetimeout-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let sink_bin = dir.join("cat-sink");
    std::fs::write(&sink_bin, "#!/bin/sh\nexec cat >/dev/null\n").unwrap();
    std::fs::set_permissions(&sink_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

    let mut proc = FfmpegEncoderProcess::spawn(sink_bin.to_string_lossy().as_ref(), &[]).unwrap();
    assert!(!proc.has_emitted_au());
    assert_eq!(proc.in_flight_count(), 0);

    // Without encoder_proc -> preserves base_write_timeout strictly
    assert_eq!(
        compute_encoder_write_timeout(Duration::from_millis(120), None),
        Duration::from_millis(120)
    );
    assert_eq!(
        compute_encoder_write_timeout(DEFAULT_ENCODER_WRITE_TIMEOUT, None),
        Duration::from_millis(1_500)
    );

    // Frame 0 (in_flight_count == 0, !has_emitted_au) -> preserves base_write_timeout strictly
    assert_eq!(
        compute_encoder_write_timeout(Duration::from_millis(120), Some(&proc)),
        Duration::from_millis(120)
    );
    assert_eq!(
        compute_encoder_write_timeout(Duration::from_millis(300), Some(&proc)),
        Duration::from_millis(300)
    );

    // Feed Frame 0 so it enters in_flight_frames while no AU has emitted yet -> 3500ms floor
    let j0 = minimal_jpeg_with_dimensions(1280, 720);
    proc.write_jpeg(&j0, Some((1280, 720)), Duration::from_millis(500))
        .await
        .unwrap();
    assert_eq!(proc.in_flight_count(), 1);
    assert!(!proc.has_emitted_au());
    assert_eq!(
        compute_encoder_write_timeout(Duration::from_millis(300), Some(&proc)),
        Duration::from_millis(3_500)
    );
    assert_eq!(
        compute_encoder_write_timeout(Duration::from_millis(5_000), Some(&proc)),
        Duration::from_millis(5_000)
    );

    // After first AU emits -> steady-state preserves base_write_timeout even while frames are in flight
    let _ = proc.record_au_completed();
    assert!(proc.has_emitted_au());
    let mut j1 = j0.clone();
    j1.push(0x01);
    proc.write_jpeg(&j1, Some((1280, 720)), Duration::from_millis(500))
        .await
        .unwrap();
    assert_eq!(proc.in_flight_count(), 1);
    assert_eq!(
        compute_encoder_write_timeout(Duration::from_millis(300), Some(&proc)),
        Duration::from_millis(300)
    );
    assert_eq!(
        compute_encoder_write_timeout(DEFAULT_ENCODER_WRITE_TIMEOUT, Some(&proc)),
        Duration::from_millis(1_500)
    );

    proc.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn live_h264_pipeline_write_timeout_handles_cold_start_and_steady_stalls() {
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-coldwrite-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let mock_ffmpeg = dir.join("mock-ffmpeg-coldwrite");
    let mode_file = dir.join("mode.txt");
    let pid_file = dir.join("ffmpeg.pid");

    let script = format!(
        r#"#!/usr/bin/env python3
import os, sys, time

args = sys.argv[1:]
if "-encoders" in args:
    sys.stdout.write("Encoders:\n V..... libx264              libx264 H.264\n")
    sys.exit(0)
if "-s" in args and "128x128" in args:
    sys.stdin.read(128 * 128 * 3 // 2)
    def flv_tag(body):
        sz = len(body)
        return bytes([9, (sz >> 16) & 0xff, (sz >> 8) & 0xff, sz & 0xff, 0, 0, 0, 0, 0, 0, 0]) + body + (11 + sz).to_bytes(4, "big")
    flv_hdr = b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00"
    seq0 = bytes([0x17, 0x00, 0x00, 0x00, 0x00])
    tag1 = bytes([0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 1, 0x67, 0x42, 0xC0, 0x1F, 0, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80, 0, 0, 0, 1, 0x65, 0x88, 0x84])
    sys.stdout.buffer.write(flv_hdr + flv_tag(seq0) + flv_tag(tag1))
    sys.stdout.buffer.flush()
    time.sleep(5)
    sys.exit(0)

with open({pid_path:?}, "w") as f:
    f.write(str(os.getpid()))
with open({mode_path:?}, "r") as f:
    mode = f.read().strip()

def flv_tag(body):
    sz = len(body)
    return bytes([9, (sz >> 16) & 0xff, (sz >> 8) & 0xff, sz & 0xff, 0, 0, 0, 0, 0, 0, 0]) + body + (11 + sz).to_bytes(4, "big")

sys.stdout.buffer.write(b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00" + flv_tag(bytes([0x17, 0x00, 0x00, 0x00, 0x00])))
sys.stdout.buffer.flush()

if mode == "stall_frame0":
    time.sleep(30)
    sys.exit(0)

buf = b""
frame_idx = 0
while True:
    chunk = sys.stdin.buffer.read1(65536) if hasattr(sys.stdin.buffer, "read1") else sys.stdin.buffer.read(65536)
    if not chunk:
        break
    buf += chunk
    while b"Content-Length: " in buf:
        idx = buf.index(b"Content-Length: ")
        eol = buf.find(b"\r\n\r\n", idx)
        if eol == -1:
            break
        hdr = buf[idx:eol].decode()
        length = int(hdr.split("Content-Length: ")[1].split("\r\n")[0])
        if len(buf) < eol + 4 + length + 2:
            break
        buf = buf[eol + 4 + length + 2:]
        frame_idx += 1
        if frame_idx == 1 and mode == "cold_start_f1":
            # Frame 0 is now in-flight; sleep 1.1s (> 300ms base write timeout) before reading Frame 1
            time.sleep(1.1)
        if frame_idx == 1:
            tag = bytes([0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 1, 0x67, 0x42, 0xC0, 0x1F, 0, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80, 0, 0, 0, 1, 0x65, 0x88, 0x84])
            sys.stdout.buffer.write(flv_tag(tag))
            sys.stdout.buffer.flush()
            if mode == "stall_after_au":
                time.sleep(30)
                sys.exit(0)
        else:
            tag = bytes([0x27, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 1, 0x41, 0x9A, 0x22, 0x11])
            sys.stdout.buffer.write(flv_tag(tag))
            sys.stdout.buffer.flush()
"#,
        pid_path = pid_file.to_string_lossy().to_string(),
        mode_path = mode_file.to_string_lossy().to_string()
    );
    std::fs::write(&mock_ffmpeg, script).unwrap();
    std::fs::set_permissions(&mock_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    let small_f0 = minimal_jpeg_with_dimensions(1280, 720);
    let mut huge_f0 = small_f0.clone();
    huge_f0.resize(512 * 1024, 0xAA);
    let mut huge_f1 = small_f0.clone();
    huge_f1.resize(512 * 1024, 0xBB);
    let mut small_f2 = small_f0.clone();
    small_f2.push(0x02);
    let (auth_tx, auth_rx) = tokio::sync::watch::channel(true);
    let _keep = auth_tx;

    // Case A: Frame 0 (>64KiB pipe buffer) blocked stdin with 300ms timeout trips fast (<1.5s) and reaps PID
    {
        let _ = std::fs::remove_file(&pid_file);
        std::fs::write(&mode_file, "stall_frame0").unwrap();
        let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
            Arc::new(SequenceMockDriver {
                frames: vec![(huge_f0.clone(), 1280, 720)],
                latest_raw: huge_f0.clone(),
                frame_interval: Duration::from_millis(50),
                repeat_tail: true,
                fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            }),
            encoder::KvmEncoderOptions {
                ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
                allow_constrained_1080p: false,
            },
        ));
        plugin.video.set_mem_available_probe_for_test(Arc::new(|| Some(4096)));
        plugin.video.set_write_timeout_for_test(Duration::from_millis(300));
        let _ = plugin.probe_capabilities().await;
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();

        let started_at = std::time::Instant::now();
        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": "v-f0-stall", "requestId": "rf0", "codec": "h264", "fps": 5 }),
            &out_tx,
            &auth_rx,
        );

        let mut fb_msg: Option<Value> = None;
        let deadline = tokio::time::Instant::now() + Duration::from_millis(1_500);
        while tokio::time::Instant::now() < deadline {
            match timeout(Duration::from_millis(200), out_rx.recv()).await {
                Ok(Some(msg)) => {
                    if msg.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_MJPEG) {
                        fb_msg = Some(msg);
                        break;
                    }
                }
                Ok(None) => break,
                Err(_) => continue,
            }
        }
        let elapsed = started_at.elapsed();
        assert!(
            fb_msg.is_some(),
            "Frame 0 blocked stdin with 300ms base write timeout must fall back to MJPEG fast without waiting 3.5s grace (elapsed {elapsed:?})"
        );
        assert!(
            elapsed < Duration::from_millis(1_500),
            "Frame 0 stall must not receive 3.5s cold-start grace: elapsed {elapsed:?}"
        );
        let pid: libc::pid_t = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_ne!(unsafe { libc::kill(pid, 0) }, 0, "blocked Frame 0 mock ffmpeg pid {pid} must be reaped");
        plugin.shutdown().await;
    }

    // Case B: Frame 0 in-flight for 1.1s while Frame 1 (>64KiB pipe buffer) waits in write_jpeg with 300ms base timeout -> succeeds!
    {
        let _ = std::fs::remove_file(&pid_file);
        std::fs::write(&mode_file, "cold_start_f1").unwrap();
        let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
            Arc::new(SequenceMockDriver {
                frames: vec![
                    (small_f0.clone(), 1280, 720),
                    (huge_f1.clone(), 1280, 720),
                    (small_f2.clone(), 1280, 720),
                ],
                latest_raw: small_f2.clone(),
                frame_interval: Duration::from_millis(40),
                repeat_tail: true,
                fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            }),
            encoder::KvmEncoderOptions {
                ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
                allow_constrained_1080p: false,
            },
        ));
        plugin.video.set_mem_available_probe_for_test(Arc::new(|| Some(4096)));
        plugin.video.set_write_timeout_for_test(Duration::from_millis(300));
        let _ = plugin.probe_capabilities().await;
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let q = plugin.frame_queue();

        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": "v-cold-f1", "requestId": "rcf1", "codec": "h264", "fps": 20 }),
            &out_tx,
            &auth_rx,
        );

        let f0_au = timeout(Duration::from_secs(4), q.pop())
            .await
            .expect("cold-start Frame 0 AU must arrive")
            .unwrap();
        assert_eq!(f0_au.mime_type.as_str(), KVM_FRAME_MIME_H264);
        assert_eq!(f0_au.keyframe, Some(true));

        let f1_au = timeout(Duration::from_secs(3), q.pop())
            .await
            .expect("Frame 1 (>64KiB pipe buffer) waiting 1.1s during Frame 0 cold start must succeed and emit delta AU")
            .unwrap();
        assert_eq!(f1_au.mime_type.as_str(), KVM_FRAME_MIME_H264);
        assert_eq!(f1_au.keyframe, Some(false));

        while let Ok(ev) = out_rx.try_recv() {
            assert_ne!(
                ev.get("codec").and_then(|v| v.as_str()),
                Some(KVM_VIDEO_CODEC_MJPEG),
                "cold-start Frame 1 pipe wait must NOT trip H.264 -> MJPEG: {ev}"
            );
        }
        plugin.shutdown().await;
    }

    // Case C: Steady state (after AU0 emitted) -> blocked Frame 1 (>64KiB) still times out at 300ms base write timeout
    {
        let _ = std::fs::remove_file(&pid_file);
        std::fs::write(&mode_file, "stall_after_au").unwrap();
        let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
            Arc::new(SequenceMockDriver {
                frames: vec![(small_f0.clone(), 1280, 720), (huge_f1.clone(), 1280, 720)],
                latest_raw: huge_f1.clone(),
                frame_interval: Duration::from_millis(120),
                repeat_tail: true,
                fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            }),
            encoder::KvmEncoderOptions {
                ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
                allow_constrained_1080p: false,
            },
        ));
        plugin.video.set_mem_available_probe_for_test(Arc::new(|| Some(4096)));
        plugin.video.set_write_timeout_for_test(Duration::from_millis(300));
        let _ = plugin.probe_capabilities().await;
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let q = plugin.frame_queue();

        plugin.dispatch_command(
            KVM_MSG_START,
            &json!({ "type": KVM_MSG_START, "viewerId": "v-steady-stall", "requestId": "rss", "codec": "h264", "fps": 5 }),
            &out_tx,
            &auth_rx,
        );

        let f0_au = timeout(Duration::from_secs(2), q.pop())
            .await
            .expect("initial AU0 must emit before steady-state stall")
            .unwrap();
        assert_eq!(f0_au.mime_type.as_str(), KVM_FRAME_MIME_H264);

        let stall_started = std::time::Instant::now();
        let mut fb_msg: Option<Value> = None;
        let deadline = tokio::time::Instant::now() + Duration::from_millis(1_500);
        while tokio::time::Instant::now() < deadline {
            match timeout(Duration::from_millis(200), out_rx.recv()).await {
                Ok(Some(msg)) => {
                    if msg.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_MJPEG) {
                        fb_msg = Some(msg);
                        break;
                    }
                }
                Ok(None) => break,
                Err(_) => continue,
            }
        }
        let elapsed = stall_started.elapsed();
        assert!(
            fb_msg.is_some(),
            "steady-state stall after AU0 must time out at 300ms base write timeout (elapsed {elapsed:?})"
        );
        assert!(
            elapsed < Duration::from_millis(1_500),
            "steady-state stall must not receive 3.5s cold-start grace: elapsed {elapsed:?}"
        );
        let pid: libc::pid_t = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_ne!(unsafe { libc::kill(pid, 0) }, 0, "steady-state stalled mock ffmpeg pid {pid} must be reaped");
        plugin.shutdown().await;
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn onekvm_v2_hid_health_allows_only_stale_otg_eshutdown_on_configured_udc() {
    use super::one_kvm_v2::{
        check_onekvm_hid_status_health, is_stale_otg_eshutdown_on_configured_udc,
    };

    // Recoverable stale eshutdown observed on 192.168.2.108 after OTG cable replug:
    // udc_state="configured", gadget_active=true, otg.error=null, error_code="eshutdown".
    let recoverable = json!({
        "available": true,
        "backend": "otg",
        "otg": {
            "enabled": true,
            "health": "healthy",
            "gadget_active": true,
            "udc_state": "configured",
            "error": null
        },
        "online": false,
        "error": "Failed to write keyboard report: Cannot send after transport endpoint shutdown (os error 108)",
        "error_code": "eshutdown"
    });
    assert!(is_stale_otg_eshutdown_on_configured_udc(&recoverable));
    assert!(check_onekvm_hid_status_health(&recoverable).is_ok());

    // Case-insensitive variant with whitespace-empty otg.error also recovers.
    let recoverable_case = json!({
        "available": true,
        "backend": " OTG ",
        "otg": {
            "gadget_active": true,
            "udc_state": "Configured",
            "error": "  "
        },
        "online": false,
        "error_code": "ESHUTDOWN"
    });
    assert!(is_stale_otg_eshutdown_on_configured_udc(&recoverable_case));
    assert!(check_onekvm_hid_status_health(&recoverable_case).is_ok());

    // Counterexamples that MUST still be rejected with KVM_ERROR_KVM_UNAVAILABLE:
    let rejected_cases = [
        (
            "not attached with eshutdown",
            json!({
                "available": true,
                "backend": "otg",
                "otg": { "enabled": true, "gadget_active": true, "udc_state": "not attached", "error": null },
                "online": false,
                "error_code": "eshutdown"
            }),
        ),
        (
            "configured udc with non-eshutdown error_code",
            json!({
                "available": true,
                "backend": "otg",
                "otg": { "enabled": true, "gadget_active": true, "udc_state": "configured", "error": null },
                "online": false,
                "error_code": "udc_not_configured"
            }),
        ),
        (
            "configured udc with online=false and no error_code",
            json!({
                "available": true,
                "backend": "otg",
                "otg": { "enabled": true, "gadget_active": true, "udc_state": "configured", "error": null },
                "online": false,
                "error_code": null
            }),
        ),
        (
            "configured udc with gadget_active=false",
            json!({
                "available": true,
                "backend": "otg",
                "otg": { "enabled": true, "gadget_active": false, "udc_state": "configured", "error": null },
                "online": false,
                "error_code": "eshutdown"
            }),
        ),
        (
            "configured udc with non-empty otg.error",
            json!({
                "available": true,
                "backend": "otg",
                "otg": { "enabled": true, "gadget_active": true, "udc_state": "configured", "error": "gadget bind failed" },
                "online": false,
                "error_code": "eshutdown"
            }),
        ),
        (
            "available=false",
            json!({
                "available": false,
                "backend": "otg",
                "otg": { "enabled": true, "gadget_active": true, "udc_state": "configured", "error": null },
                "online": false,
                "error_code": "eshutdown"
            }),
        ),
        (
            "non-otg ch9329 backend with online=false and eshutdown",
            json!({
                "available": true,
                "backend": "ch9329",
                "otg": { "enabled": true, "gadget_active": true, "udc_state": "configured", "error": null },
                "online": false,
                "error_code": "eshutdown"
            }),
        ),
        (
            "non-otg ch9329 backend with online=false only",
            json!({
                "available": true,
                "backend": "ch9329",
                "otg": { "enabled": true, "gadget_active": true, "udc_state": "configured", "error": null },
                "online": false,
                "error_code": null
            }),
        ),
    ];

    for (label, payload) in rejected_cases {
        assert!(
            !is_stale_otg_eshutdown_on_configured_udc(&payload),
            "{label}: must not classify as recoverable stale OTG eshutdown"
        );
        let err = check_onekvm_hid_status_health(&payload)
            .expect_err(&format!("{label}: must be rejected"));
        assert_eq!(err.code, KVM_ERROR_KVM_UNAVAILABLE, "{label}: unexpected code");
    }
}

#[tokio::test]
async fn onekvm_v2_hid_recovers_from_stale_otg_eshutdown_without_caching_stale_ttl_and_rejects_ws_unavailable() {
    use futures_util::{SinkExt, StreamExt};

    #[derive(Clone, Copy)]
    enum StaleScenario {
        OtgNotAttached,
        OtgStaleEshutdownKeepStale,
        OtgStaleEshutdownAutoHealsOnWs,
        OtgStaleEshutdownWithWsUnavailable,
    }
    struct MockState {
        scenario: StaleScenario,
        hid_status_hits: usize,
        ws_connects: usize,
        ws_frames_received: usize,
    }
    let state = Arc::new(StdMutex::new(MockState {
        scenario: StaleScenario::OtgNotAttached,
        hid_status_hits: 0,
        ws_connects: 0,
        ws_frames_received: 0,
    }));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");

    let st_srv = Arc::clone(&state);
    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { break; };
            let st = Arc::clone(&st_srv);
            tokio::spawn(async move {
                let mut peek = [0u8; 4096];
                let Ok(n) = stream.peek(&mut peek).await else { return; };
                if n == 0 { return; }
                let head_p = String::from_utf8_lossy(&peek[..n]);
                if head_p.starts_with("GET /api/ws/hid ") {
                    let greeting = {
                        let mut g = st.lock().unwrap();
                        g.ws_connects += 1;
                        match g.scenario {
                            StaleScenario::OtgStaleEshutdownWithWsUnavailable => 1u8,
                            StaleScenario::OtgStaleEshutdownAutoHealsOnWs => 0u8,
                            _ => 0u8,
                        }
                    };
                    let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else { return; };
                    let _ = ws.send(tokio_tungstenite::tungstenite::Message::Binary(vec![greeting].into())).await;
                    while let Some(Ok(msg)) = ws.next().await {
                        match msg {
                            tokio_tungstenite::tungstenite::Message::Binary(_) => {
                                st.lock().unwrap().ws_frames_received += 1;
                            }
                            tokio_tungstenite::tungstenite::Message::Ping(p) => {
                                let _ = ws.send(tokio_tungstenite::tungstenite::Message::Pong(p)).await;
                            }
                            tokio_tungstenite::tungstenite::Message::Close(_) => break,
                            _ => {}
                        }
                    }
                    return;
                }
                let mut buf = [0u8; 4096];
                let rn = stream.read(&mut buf).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..rn]);
                let path = head.lines().next().unwrap_or("").split_whitespace().nth(1).unwrap_or("/");
                let payload = match path {
                    "/api/info" => json!({
                        "version": "0.2.9",
                        "platform": { "mode": "linux" },
                        "capabilities": { "hid": { "available": true, "backend": "Otg" } }
                    }),
                    "/api/hid/status" => {
                        let mut g = st.lock().unwrap();
                        g.hid_status_hits += 1;
                        match g.scenario {
                            StaleScenario::OtgNotAttached => json!({
                                "available": true,
                                "backend": "otg",
                                "online": false,
                                "error": "UDC is not in configured state",
                                "error_code": "udc_not_configured",
                                "otg": { "enabled": true, "health": "healthy", "gadget_active": true, "udc_state": "not attached", "error": null }
                            }),
                            StaleScenario::OtgStaleEshutdownKeepStale
                            | StaleScenario::OtgStaleEshutdownWithWsUnavailable => json!({
                                "available": true,
                                "backend": "otg",
                                "online": false,
                                "error": "Failed to write keyboard report: Cannot send after transport endpoint shutdown (os error 108)",
                                "error_code": "eshutdown",
                                "otg": { "enabled": true, "health": "healthy", "gadget_active": true, "udc_state": "configured", "error": null }
                            }),
                            StaleScenario::OtgStaleEshutdownAutoHealsOnWs => {
                                if g.ws_connects > 0 {
                                    json!({
                                        "available": true,
                                        "backend": "otg",
                                        "online": true,
                                        "error": null,
                                        "error_code": null,
                                        "otg": { "enabled": true, "health": "healthy", "gadget_active": true, "udc_state": "configured", "error": null }
                                    })
                                } else {
                                    json!({
                                        "available": true,
                                        "backend": "otg",
                                        "online": false,
                                        "error": "Failed to write keyboard report: Cannot send after transport endpoint shutdown (os error 108)",
                                        "error_code": "eshutdown",
                                        "otg": { "enabled": true, "health": "healthy", "gadget_active": true, "udc_state": "configured", "error": null }
                                    })
                                }
                            }
                        }
                    }
                    _ => json!({}),
                };
                let bytes = serde_json::to_vec(&payload).unwrap();
                let h = format!("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n", bytes.len());
                let _ = stream.write_all(h.as_bytes()).await;
                let _ = stream.write_all(&bytes).await;
            });
        }
    });

    let mut cfg = KvmConfig::with_explicit_url(&base_url);
    cfg.driver = KVM_BACKEND_ONEKVM.to_string();
    let driver = super::kvmd_driver::KvmdCompatDriver::new(cfg);

    // 1. Initial probe under stale eshutdown (configured UDC) must not poison health_cache with a positive TTL!
    state.lock().unwrap().scenario = StaleScenario::OtgStaleEshutdownKeepStale;
    assert!(driver.probe().await.available);
    let hits_after_probe = state.lock().unwrap().hid_status_hits;

    // 2. Switching to not-attached immediately after stale-eshutdown probe MUST re-probe and reject without opening WS.
    state.lock().unwrap().scenario = StaleScenario::OtgNotAttached;
    let err_not_attached = driver
        .send_hid(KvmHidCommand::Key { key: "ShiftLeft".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap_err();
    assert_eq!(err_not_attached.code, KVM_ERROR_KVM_UNAVAILABLE);
    assert!(err_not_attached.message.contains("udc_not_configured"));
    assert_eq!(state.lock().unwrap().ws_connects, 0);
    assert!(state.lock().unwrap().hid_status_hits > hits_after_probe);

    // 3. Replug cable: configured UDC + stale eshutdown -> opens fresh WS, sends HID frames, and STILL does NOT cache positive TTL.
    state.lock().unwrap().scenario = StaleScenario::OtgStaleEshutdownKeepStale;
    let hits_before_stale1 = state.lock().unwrap().hid_status_hits;
    driver
        .send_hid(KvmHidCommand::Key { key: "ShiftLeft".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap();
    let hits_after_stale1 = state.lock().unwrap().hid_status_hits;
    assert!(hits_after_stale1 > hits_before_stale1);
    assert_eq!(state.lock().unwrap().ws_connects, 1);
    assert!(state.lock().unwrap().ws_frames_received >= 2);

    // Next call while still reporting stale eshutdown MUST re-probe /api/hid/status (no stale positive cache) and reopen WS!
    driver
        .send_hid(KvmHidCommand::MouseMoveRel { dx: 10, dy: -5 })
        .await
        .unwrap();
    let hits_after_stale2 = state.lock().unwrap().hid_status_hits;
    assert!(hits_after_stale2 > hits_after_stale1, "stale eshutdown must not cache positive health TTL");
    assert_eq!(state.lock().unwrap().ws_connects, 2, "stale eshutdown must reopen WS until status becomes online=true");

    // 4. Once WS reopen heals status to online:true, next send caches normal positive TTL.
    state.lock().unwrap().scenario = StaleScenario::OtgStaleEshutdownAutoHealsOnWs;
    driver
        .send_hid(KvmHidCommand::Key { key: "Enter".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap();
    let hits_after_healed = state.lock().unwrap().hid_status_hits;
    assert!(hits_after_healed > hits_after_stale2);
    driver
        .send_hid(KvmHidCommand::MouseMoveRel { dx: 4, dy: 4 })
        .await
        .unwrap();
    assert_eq!(state.lock().unwrap().hid_status_hits, hits_after_healed, "genuine online:true uses TTL cache");

    // 5. Boundary check: when WS reports ONEKVM_HID_STATUS_UNAVAILABLE (1) on fresh connect during stale eshutdown,
    // command MUST fail with KVM_ERROR_KVM_UNAVAILABLE and MUST NOT cache positive health.
    driver.test_disconnect_onekvm_hid_ws().await;
    state.lock().unwrap().scenario = StaleScenario::OtgStaleEshutdownWithWsUnavailable;
    let err_ws_unavail = driver
        .send_hid(KvmHidCommand::Key { key: "Enter".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap_err();
    assert_eq!(err_ws_unavail.code, KVM_ERROR_KVM_UNAVAILABLE);
    let hits_after_ws_unavail = state.lock().unwrap().hid_status_hits;

    // Following call when cable unplugs again immediately sees NotAttached without skipping probe.
    state.lock().unwrap().scenario = StaleScenario::OtgNotAttached;
    let err_recheck = driver
        .send_hid(KvmHidCommand::Key { key: "Enter".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap_err();
    assert_eq!(err_recheck.code, KVM_ERROR_KVM_UNAVAILABLE);
    assert!(state.lock().unwrap().hid_status_hits > hits_after_ws_unavail);

    srv.abort();
}

#[tokio::test]
async fn onekvm_v2_hid_ws_disconnect_after_auth_retry_clears_positive_health_cache() {
    struct AuthRetryMockState {
        hid_status_online: bool,
        allow_login: bool,
        hid_status_hits: usize,
        login_hits: usize,
        ws_attempts: usize,
        ws_frames_received: usize,
    }
    let state = Arc::new(StdMutex::new(AuthRetryMockState {
        hid_status_online: true,
        allow_login: true,
        hid_status_hits: 0,
        login_hits: 0,
        ws_attempts: 0,
        ws_frames_received: 0,
    }));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");

    let st_srv = Arc::clone(&state);
    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { break; };
            let st = Arc::clone(&st_srv);
            tokio::spawn(async move {
                let Some(head_p) = peek_http_request_head(&stream).await else {
                    return;
                };
                if head_p.starts_with("GET /api/ws/hid ") {
                    let attempt = {
                        let mut g = st.lock().unwrap();
                        g.ws_attempts += 1;
                        g.ws_attempts
                    };
                    let has_refreshed_cookie = head_p.lines().any(|l| {
                        l.to_ascii_lowercase().starts_with("cookie:")
                            && l.contains("one_kvm_session=refreshed")
                    });
                    // Attempt 1 (initial) and Attempt 3 (Step 3 fresh 401 trigger) reject with 401.
                    if !has_refreshed_cookie || attempt == 3 {
                        // Drain request and shut down gracefully so Windows Winsock delivers 401 instead of RST.
                        let _ = read_http_request(&mut stream).await;
                        send_http_response_and_close(
                            &mut stream,
                            b"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                            &[],
                        )
                        .await;
                        return;
                    }
                    // Retry with refreshed cookie: upgrade WebSocket cleanly, then immediately
                    // disconnect before sending the greeting byte so `open_ws_conn` returns Kvm err.
                    if let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await {
                        let _ = ws.close(None).await;
                    }
                    return;
                }

                let head = read_http_request(&mut stream).await.unwrap_or_default();
                let mut parts = head.lines().next().unwrap_or("").split_whitespace();
                let method = parts.next().unwrap_or("GET");
                let path = parts.next().unwrap_or("/");

                if path == "/api/auth/login" && method == "POST" {
                    let allow = {
                        let mut g = st.lock().unwrap();
                        g.login_hits += 1;
                        g.allow_login
                    };
                    if allow {
                        let body = b"{}";
                        let h = format!(
                            "HTTP/1.1 200 OK\r\nConnection: close\r\nSet-Cookie: one_kvm_session=refreshed; Path=/\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                            body.len()
                        );
                        send_http_response_and_close(&mut stream, h.as_bytes(), body).await;
                    } else {
                        send_http_response_and_close(
                            &mut stream,
                            b"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                            &[],
                        )
                        .await;
                    }
                    return;
                }

                let payload = match path {
                    "/api/info" => json!({
                        "version": "0.2.9",
                        "platform": { "mode": "linux" },
                        "capabilities": { "hid": { "available": true, "backend": "Otg" } }
                    }),
                    "/api/hid/status" => {
                        let mut g = st.lock().unwrap();
                        g.hid_status_hits += 1;
                        if g.hid_status_online {
                            json!({
                                "available": true,
                                "backend": "otg",
                                "online": true,
                                "error": null,
                                "error_code": null,
                                "otg": { "enabled": true, "gadget_active": true, "udc_state": "configured", "error": null }
                            })
                        } else {
                            json!({
                                "available": true,
                                "backend": "otg",
                                "online": false,
                                "error": "UDC is not in configured state",
                                "error_code": "udc_not_configured",
                                "otg": { "enabled": true, "gadget_active": true, "udc_state": "not attached", "error": null }
                            })
                        }
                    }
                    _ => json!({}),
                };
                let bytes = serde_json::to_vec(&payload).unwrap();
                let h = format!(
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                    bytes.len()
                );
                send_http_response_and_close(&mut stream, h.as_bytes(), &bytes).await;
            });
        }
    });

    let mut cfg = KvmConfig::with_explicit_url(&base_url);
    cfg.driver = KVM_BACKEND_ONEKVM.to_string();
    cfg.username = Some("admin".to_string());
    cfg.password = Some("secret".to_string());
    let driver = super::kvmd_driver::KvmdCompatDriver::new(cfg);

    // 1. Seed positive TTL cache only after probe(). Wait until probe is done, then also ensure
    // send_hid hits healthy GET (writing positive health_cache) before WS 401 -> login -> retry disconnect!
    // Clear probe state by setting login allowed + hid_status_online=true, and force probe via send_hid:
    // First call probes `/api/info` via `ensure_protocol_if_unknown` and `probe()`, wait: `driver.probe()`
    // populates protocol=OneKvmV2 cleanly without expiring; use a fresh driver directly via `send_hid` or
    // run `probe()` then disconnect once so `health_cache` starts empty before the healthy GET inside `send_hid`!
    assert!(driver.probe().await.available);
    driver.test_disconnect_onekvm_hid_ws().await;
    let hits_before = state.lock().unwrap().hid_status_hits;

    // Healthy GET inside `send_hid` caches `Ok(())`, initial WS returns 401, login refreshes cookie,
    // retry WS upgrades and disconnects before greeting -> `send_hid` MUST return Err.
    let err1 = driver
        .send_hid(KvmHidCommand::Key { key: "Enter".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap_err();
    assert_eq!(err1.code, KVM_ERROR_KVM_UNAVAILABLE);
    let (hits_after_first, logins_after_first, ws_after_first) = {
        let g = state.lock().unwrap();
        (g.hid_status_hits, g.login_hits, g.ws_attempts)
    };
    assert!(hits_after_first > hits_before, "first send_hid must GET /api/hid/status");
    assert_eq!(logins_after_first, 1, "401 on initial WS must trigger cookie refresh login");
    assert_eq!(ws_after_first, 2, "must attempt initial WS (401) + retry WS (disconnect)");

    // 2. Flip HID status to unavailable within positive TTL and immediately send next HID command
    // (WITHOUT calling test_disconnect_onekvm_hid_ws). Cache MUST have been cleared!
    state.lock().unwrap().hid_status_online = false;
    let err2 = driver
        .send_hid(KvmHidCommand::Key { key: "Enter".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap_err();
    assert_eq!(err2.code, KVM_ERROR_KVM_UNAVAILABLE);
    assert!(err2.message.contains("udc_not_configured"));
    {
        let g = state.lock().unwrap();
        assert!(g.hid_status_hits > hits_after_first, "next command within TTL must re-probe /api/hid/status");
        assert_eq!(g.ws_attempts, ws_after_first, "must reject before opening another WS when now unavailable");
        assert_eq!(g.ws_frames_received, 0);
    }

    // 3. Also verify `refresh_cookie()` failing after WS 401 clears positive health_cache!
    {
        let mut g = state.lock().unwrap();
        g.hid_status_online = true;
        g.allow_login = false;
    }
    let hits_before_fail_login = state.lock().unwrap().hid_status_hits;
    let err3 = driver
        .send_hid(KvmHidCommand::Key { key: "Enter".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap_err();
    assert_eq!(err3.code, KVM_ERROR_AUTH_FAILED);
    assert_eq!(state.lock().unwrap().login_hits, 2, "Step 3 must have hit 401 -> failed refresh_cookie");
    let hits_after_fail_login = state.lock().unwrap().hid_status_hits;
    assert!(hits_after_fail_login > hits_before_fail_login);

    state.lock().unwrap().hid_status_online = false;
    let err4 = driver
        .send_hid(KvmHidCommand::Key { key: "Enter".to_string(), action: KvmInputAction::Click })
        .await
        .unwrap_err();
    assert!(err4.message.contains("udc_not_configured"));
    assert!(state.lock().unwrap().hid_status_hits > hits_after_fail_login);

    srv.abort();
}

#[test]
fn hardware_encoder_plan_and_args_use_slice_threads_and_fast_bilinear() {
    use super::encoder::{
        build_ffmpeg_args, compute_encoder_plan, FfmpegCapabilities, HostProfile,
        KvmEncoderBackend, KvmVideoCodec,
    };

    let make_host = |cpu_cores: usize| HostProfile {
        cpu_cores,
        arch: "armv7".to_string(),
        mem_total_mib: Some(1024),
        mem_available_mib: Some(512),
    };
    let make_caps = |backend: KvmEncoderBackend| FfmpegCapabilities {
        ffmpeg_bin: Some("/usr/bin/ffmpeg".to_string()),
        selected_h264: Some(backend),
        available_h264_encoders: vec![backend, KvmEncoderBackend::FfmpegLibx264],
        vaapi_device: (backend == KvmEncoderBackend::FfmpegVaapi)
            .then(|| "/dev/dri/renderD128".to_string()),
        ..Default::default()
    };

    // 1. CPU core clamping: 0 -> 1, 1 -> 1, 4 -> 4, 8 -> 4
    for (cores, expected) in [(0usize, 1usize), (1, 1), (4, 4), (8, 4)] {
        let plan = compute_encoder_plan(
            &make_host(cores),
            &make_caps(KvmEncoderBackend::FfmpegV4l2m2m),
            Some(KvmVideoCodec::H264),
            15,
            None,
            None,
            None,
            false,
        );
        assert_eq!(plan.threads, Some(expected), "cores={cores}");
    }

    // 2. 4-core V4L2M2M injects slice threads before pipe:0 and filter_threads + fast_bilinear before -vf
    let v4l2_plan_4 = compute_encoder_plan(
        &make_host(4),
        &make_caps(KvmEncoderBackend::FfmpegV4l2m2m),
        Some(KvmVideoCodec::H264),
        15,
        None,
        None,
        None,
        false,
    );
    let v4l2_args_4 = build_ffmpeg_args(&v4l2_plan_4);
    let pos_slice = v4l2_args_4
        .windows(4)
        .position(|w| w == ["-thread_type", "slice", "-threads", "4"])
        .expect("4-core HW args must include -thread_type slice -threads 4");
    let pos_input = v4l2_args_4
        .windows(4)
        .position(|w| w == ["-f", "mpjpeg", "-i", "pipe:0"])
        .expect("must include -f mpjpeg -i pipe:0");
    let pos_filter = v4l2_args_4
        .windows(4)
        .position(|w| w == ["-filter_threads", "4", "-sws_flags", "fast_bilinear"])
        .expect("4-core HW args must include -filter_threads 4 -sws_flags fast_bilinear");
    let pos_vf = v4l2_args_4.iter().position(|a| a == "-vf").unwrap();
    let pos_cv = v4l2_args_4.iter().position(|a| a == "-c:v").unwrap();
    assert!(pos_slice < pos_input, "decode slice threads must precede -f mpjpeg -i pipe:0: {v4l2_args_4:?}");
    assert!(pos_input < pos_filter && pos_filter < pos_vf, "filter_threads + fast_bilinear must sit between input and -vf: {v4l2_args_4:?}");
    assert!(!v4l2_args_4[pos_cv..].iter().any(|a| a == "-threads"), "must not inject encoder -threads for HW: {v4l2_args_4:?}");
    assert!(v4l2_args_4[pos_vf + 1].ends_with(",format=nv12"));

    // 3. 0-core / 1-core boundary: no -threads / -thread_type / -filter_threads, keeps -sws_flags fast_bilinear
    for cores in [0usize, 1] {
        let plan = compute_encoder_plan(
            &make_host(cores),
            &make_caps(KvmEncoderBackend::FfmpegV4l2m2m),
            Some(KvmVideoCodec::H264),
            15,
            None,
            None,
            None,
            false,
        );
        let args = build_ffmpeg_args(&plan);
        assert!(!args.iter().any(|a| a == "-threads" || a == "-thread_type" || a == "-filter_threads"), "cores={cores} args={args:?}");
        assert!(args.windows(2).any(|w| w == ["-sws_flags", "fast_bilinear"]), "cores={cores} args={args:?}");
    }

    // 4. VAAPI keeps -vaapi_device before decode slice threads and format=nv12,hwupload intact
    let vaapi_plan = compute_encoder_plan(
        &make_host(4),
        &make_caps(KvmEncoderBackend::FfmpegVaapi),
        Some(KvmVideoCodec::H264),
        15,
        None,
        None,
        None,
        false,
    );
    let vaapi_args = build_ffmpeg_args(&vaapi_plan);
    let vaapi_dev_pos = vaapi_args
        .windows(2)
        .position(|w| w == ["-vaapi_device", "/dev/dri/renderD128"])
        .unwrap();
    let vaapi_slice_pos = vaapi_args
        .windows(4)
        .position(|w| w == ["-thread_type", "slice", "-threads", "4"])
        .unwrap();
    let vaapi_input_pos = vaapi_args.windows(4).position(|w| w == ["-f", "mpjpeg", "-i", "pipe:0"]).unwrap();
    let vaapi_filter_pos = vaapi_args
        .windows(4)
        .position(|w| w == ["-filter_threads", "4", "-sws_flags", "fast_bilinear"])
        .unwrap();
    let vaapi_vf_pos = vaapi_args.iter().position(|a| a == "-vf").unwrap();
    assert!(vaapi_dev_pos < vaapi_slice_pos);
    assert!(vaapi_slice_pos < vaapi_input_pos);
    assert!(vaapi_input_pos < vaapi_filter_pos);
    assert!(vaapi_filter_pos < vaapi_vf_pos);
    assert!(vaapi_args[vaapi_vf_pos + 1].ends_with(",format=nv12,hwupload"));

    // 5. Other HW backends (QSV, VideoToolbox) also get decode/filter optimizations while keeping -pix_fmt yuv420p
    for hw_other in [KvmEncoderBackend::FfmpegQsv, KvmEncoderBackend::FfmpegVideotoolbox] {
        let plan = compute_encoder_plan(
            &make_host(4),
            &make_caps(hw_other),
            Some(KvmVideoCodec::H264),
            15,
            None,
            None,
            None,
            false,
        );
        let args = build_ffmpeg_args(&plan);
        assert!(args.windows(4).any(|w| w == ["-thread_type", "slice", "-threads", "4"]), "{hw_other:?} args={args:?}");
        assert!(args.windows(4).any(|w| w == ["-filter_threads", "4", "-sws_flags", "fast_bilinear"]), "{hw_other:?} args={args:?}");
        assert!(args.windows(2).any(|w| w == ["-pix_fmt", "yuv420p"]), "{hw_other:?} args={args:?}");
    }

    // 6. Software encoders remain untouched (no -thread_type / -filter_threads / -sws_flags)
    for sw in [KvmEncoderBackend::FfmpegLibx264, KvmEncoderBackend::FfmpegOpenh264] {
        let plan = compute_encoder_plan(
            &make_host(4),
            &make_caps(sw),
            Some(KvmVideoCodec::H264),
            15,
            None,
            None,
            None,
            false,
        );
        let args = build_ffmpeg_args(&plan);
        assert!(!args.iter().any(|a| a == "-thread_type" || a == "-filter_threads" || a == "-sws_flags"), "{sw:?} args={args:?}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn real_ffmpeg_slice_threads_and_fast_bilinear_flush_first_frame_with_open_stdin() {
    use super::encoder::{
        build_ffmpeg_args, compute_encoder_plan, resolve_ffmpeg_executable, EncoderOutputEvent,
        FfmpegCapabilities, FfmpegEncoderProcess, HostProfile, KvmEncoderBackend, KvmVideoCodec,
    };

    let Some(ffmpeg_bin) = resolve_ffmpeg_executable(None) else {
        return;
    };

    // Generate a real 1920x1080 JPEG frame to exercise full slice MJPEG decode + fast_bilinear nv12 filter.
    let out = std::process::Command::new(&ffmpeg_bin)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=1920x1080",
            "-frames:v",
            "1",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "pipe:1",
        ])
        .output()
        .unwrap();
    assert!(out.status.success(), "ffmpeg jpeg gen failed: {}", String::from_utf8_lossy(&out.stderr));
    let jpeg_1080p = out.stdout;

    let host_4core = HostProfile {
        cpu_cores: 4,
        arch: "armv7".to_string(),
        mem_total_mib: Some(1024),
        mem_available_mib: Some(512),
    };
    let hw_caps = FfmpegCapabilities {
        ffmpeg_bin: Some(ffmpeg_bin.clone()),
        selected_h264: Some(KvmEncoderBackend::FfmpegV4l2m2m),
        available_h264_encoders: vec![KvmEncoderBackend::FfmpegV4l2m2m],
        ..Default::default()
    };
    let hw_plan = compute_encoder_plan(&host_4core, &hw_caps, Some(KvmVideoCodec::H264), 15, None, None, None, false);
    let hw_args = build_ffmpeg_args(&hw_plan);
    let vf_idx = hw_args.iter().position(|a| a == "-vf").unwrap();

    // Reuse the exact generated HW input + filter prefix through -vf (including -thread_type slice,
    // -threads 4, -filter_threads 4, -sws_flags fast_bilinear, format=nv12), encoding with libx264
    // so real FFmpeg runs on any host while verifying single-frame open-stdin immediate flush.
    let mut live_args = hw_args[..=vf_idx + 1].to_vec();
    live_args.extend([
        "-c:v".to_string(),
        "libx264".to_string(),
        "-preset".to_string(),
        "ultrafast".to_string(),
        "-tune".to_string(),
        "zerolatency".to_string(),
        "-profile:v".to_string(),
        "baseline".to_string(),
        "-g".to_string(),
        "30".to_string(),
        "-keyint_min".to_string(),
        "30".to_string(),
        "-b:v".to_string(),
        "2000k".to_string(),
        "-maxrate".to_string(),
        "2000k".to_string(),
        "-bufsize".to_string(),
        "4000k".to_string(),
        "-an".to_string(),
        "-sn".to_string(),
        "-dn".to_string(),
        "-flush_packets".to_string(),
        "1".to_string(),
        "-f".to_string(),
        "flv".to_string(),
        "pipe:1".to_string(),
    ]);

    let mut proc = FfmpegEncoderProcess::spawn(&ffmpeg_bin, &live_args).unwrap();
    proc.write_jpeg(&jpeg_1080p, Some((1920, 1080)), Duration::from_secs(2))
        .await
        .unwrap();
    let ev = timeout(Duration::from_secs(4), proc.out_rx.recv())
        .await
        .expect("single static 1080p frame with -thread_type slice must flush immediately without waiting for frame 2 or EOF")
        .unwrap();
    let au = match ev {
        EncoderOutputEvent::AccessUnit { au, .. } => au,
        other => panic!("expected first H.264 AccessUnit before EOF, got {other:?}"),
    };
    assert!(au.keyframe);
    assert_eq!((au.width, au.height), (Some(1920), Some(1080)));
    proc.shutdown().await;
}

#[test]
fn zune_jpeg_nv12_channel_order_subsampling_luma_odd_dims_and_downscale() {
    use super::encoder::resolve_ffmpeg_executable;
    use super::v4l2_m2m::decode_jpeg_to_nv12;

    // 1. Always-on pure-Rust decode of minimal 128x128 JPEG (works without ffmpeg installed)
    let black_probe_jpeg: &[u8] = &[
        0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02, 0x00, 0x00, 0x01,
        0x00, 0x01, 0x00, 0x00, 0xFF, 0xDB, 0x00, 0x43, 0x00, 0x08, 0x28, 0x28, 0x2F, 0x28, 0x2F, 0x37,
        0x37, 0x37, 0x37, 0x37, 0x37, 0x41, 0x3C, 0x41, 0x43, 0x43, 0x43, 0x41, 0x41, 0x41, 0x41, 0x43,
        0x43, 0x43, 0x48, 0x48, 0x48, 0x55, 0x55, 0x55, 0x48, 0x48, 0x48, 0x43, 0x43, 0x48, 0x48, 0x50,
        0x50, 0x55, 0x55, 0x5C, 0x5F, 0x5C, 0x57, 0x57, 0x55, 0x57, 0x5F, 0x5F, 0x64, 0x64, 0x64, 0x78,
        0x78, 0x73, 0x73, 0x8C, 0x8C, 0x91, 0xAC, 0xAC, 0xCF, 0xFF, 0xC4, 0x00, 0x4B, 0x00, 0x01, 0x01,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x08,
        0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x10, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x11, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xFF, 0xC0, 0x00, 0x11, 0x08, 0x00, 0x80, 0x00, 0x80, 0x03,
        0x01, 0x22, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00, 0xFF, 0xDA, 0x00, 0x0C, 0x03, 0x01, 0x00,
        0x02, 0x11, 0x03, 0x11, 0x00, 0x3F, 0x00, 0x9F, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x7F, 0xFF, 0xD9,
    ];
    let probe_nv12 = decode_jpeg_to_nv12(black_probe_jpeg, 1920, 1080).unwrap();
    assert_eq!((probe_nv12.width, probe_nv12.height), (128, 128));
    assert_eq!(probe_nv12.data.len(), 128 * 128 * 3 / 2);

    let Some(ffmpeg_bin) = resolve_ffmpeg_executable(None) else {
        return;
    };

    let gen_jpeg = |lavfi: &str, pix_fmt: &str| -> Vec<u8> {
        let out = std::process::Command::new(&ffmpeg_bin)
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                lavfi,
                "-frames:v",
                "1",
                "-pix_fmt",
                pix_fmt,
                "-f",
                "image2pipe",
                "-vcodec",
                "mjpeg",
                "pipe:1",
            ])
            .output()
            .unwrap();
        assert!(out.status.success(), "ffmpeg gen failed: {}", String::from_utf8_lossy(&out.stderr));
        out.stdout
    };

    // 2. RED (4:2:0) and BLUE (4:2:2) verify exact NV12 U=Cb, V=Cr plane ordering (no UV swap!).
    let red_jpg = gen_jpeg("color=c=red:s=64x64", "yuvj420p");
    let red_nv12 = decode_jpeg_to_nv12(&red_jpg, 1920, 1080).unwrap();
    let red_uv_start = 64 * 64;
    let red_cb = red_nv12.data[red_uv_start];
    let red_cr = red_nv12.data[red_uv_start + 1];
    assert!(red_cb < 105 && red_cr > 220, "RED NV12 UV must have low Cb and high Cr: cb={red_cb} cr={red_cr}");

    let blue_jpg = gen_jpeg("color=c=blue:s=64x64", "yuvj422p");
    let blue_nv12 = decode_jpeg_to_nv12(&blue_jpg, 1920, 1080).unwrap();
    let blue_cb = blue_nv12.data[64 * 64];
    let blue_cr = blue_nv12.data[64 * 64 + 1];
    assert!(blue_cb > 220 && blue_cr < 120, "BLUE 4:2:2 NV12 UV must have high Cb and low Cr: cb={blue_cb} cr={blue_cr}");

    // 3. Grayscale Luma JPEG fills UV with neutral 0x80
    let gray_jpg = gen_jpeg("color=c=gray:s=64x64", "gray");
    let gray_nv12 = decode_jpeg_to_nv12(&gray_jpg, 1920, 1080).unwrap();
    assert_eq!(gray_nv12.data.len(), 64 * 64 * 3 / 2);
    assert!(gray_nv12.data[64 * 64..].iter().all(|&b| b == 0x80));

    // 4. Odd dimensions clamp safely to even (639x479 -> 638x478)
    let odd_jpg = gen_jpeg("color=c=green:s=639x479", "yuvj420p");
    let odd_nv12 = decode_jpeg_to_nv12(&odd_jpg, 1920, 1080).unwrap();
    assert_eq!((odd_nv12.width, odd_nv12.height), (638, 478));
    assert_eq!(odd_nv12.data.len(), 638 * 478 * 3 / 2);

    // 5. Dynamic downscale constrains 5:4 1280x1024 to 900x720 under 1280x720 cap
    let big_jpg = gen_jpeg("color=c=yellow:s=1280x1024", "yuvj420p");
    let scaled_nv12 = decode_jpeg_to_nv12(&big_jpg, 1280, 720).unwrap();
    assert_eq!((scaled_nv12.width, scaled_nv12.height), (900, 720));
    assert_eq!(scaled_nv12.data.len(), 900 * 720 * 3 / 2);
}

#[tokio::test]
async fn native_v4l2m2m_plan_selection_without_ffmpeg_and_fallback_when_absent() {
    use super::encoder::{
        compute_encoder_plan, probe_ffmpeg_capabilities, DeviceProbeEnv, FfmpegCapabilities,
        HostProfile, KvmEncoderBackend, KvmEncoderOptions, KvmPerformanceTier, KvmVideoCodec,
    };

    let armv7_host = HostProfile {
        cpu_cores: 4,
        arch: "armv7".to_string(),
        mem_total_mib: Some(1024),
        mem_available_mib: Some(512),
    };

    // 1. native_v4l2m2m with zero ffmpeg binary unlocks H.264 1080p standard tier & scaled decode threads
    let native_caps = FfmpegCapabilities {
        ffmpeg_bin: None,
        selected_h264: Some(KvmEncoderBackend::NativeV4l2m2m),
        available_h264_encoders: vec![KvmEncoderBackend::NativeV4l2m2m],
        v4l2_m2m_device: Some("/dev/video0".to_string()),
        ..Default::default()
    };
    assert!(native_caps.is_h264_available());
    let plan = compute_encoder_plan(
        &armv7_host,
        &native_caps,
        Some(KvmVideoCodec::Auto),
        15,
        None,
        None,
        None,
        false,
    );
    assert_eq!(plan.codec, KvmVideoCodec::H264);
    assert_eq!(plan.backend, KvmEncoderBackend::NativeV4l2m2m);
    assert_eq!(plan.performance_tier, KvmPerformanceTier::Standard);
    assert_eq!(plan.fps, 15);
    assert_eq!((plan.max_width, plan.max_height), (1920, 1080));
    assert_eq!(plan.threads, Some(4));
    assert_eq!(plan.v4l2_m2m_device.as_deref(), Some("/dev/video0"));
    assert_eq!(plan.backend.as_str(), KVM_ENCODER_BACKEND_NATIVE_V4L2M2M);

    // 2. NativeV4l2m2m without verified device path refuses false positive & falls back to MJPEG
    let missing_dev_caps = FfmpegCapabilities {
        ffmpeg_bin: None,
        selected_h264: Some(KvmEncoderBackend::NativeV4l2m2m),
        available_h264_encoders: vec![KvmEncoderBackend::NativeV4l2m2m],
        v4l2_m2m_device: None,
        ..Default::default()
    };
    assert!(!missing_dev_caps.is_h264_available());
    let mjpeg_plan = compute_encoder_plan(
        &armv7_host,
        &missing_dev_caps,
        Some(KvmVideoCodec::H264),
        15,
        None,
        None,
        None,
        false,
    );
    assert_eq!(mjpeg_plan.codec, KvmVideoCodec::Mjpeg);
    assert_eq!(mjpeg_plan.backend, KvmEncoderBackend::MjpegPassthrough);

    // 3. probe_ffmpeg_capabilities with empty v4l2_nodes & nonexistent ffmpeg falls back cleanly
    let probed_none = probe_ffmpeg_capabilities(
        &KvmEncoderOptions {
            ffmpeg_path: Some("/nonexistent/imcodes-missing-ffmpeg".to_string()),
            allow_constrained_1080p: false,
        },
        &DeviceProbeEnv {
            v4l2_nodes: Vec::new(),
            vaapi_render_nodes: Vec::new(),
            is_macos: false,
        },
    )
    .await;
    assert!(!probed_none.is_h264_available());
    assert_eq!(probed_none.selected_h264, None);
}

#[cfg(unix)]
#[tokio::test]
async fn hw_mjpeg_probe_and_build_ffmpeg_args_with_mock_fallback() {
    use super::encoder::{
        build_ffmpeg_args, compute_encoder_plan, parse_ffmpeg_decoders_output,
        parse_ffmpeg_hwaccels_output, probe_ffmpeg_capabilities, DeviceProbeEnv,
        FfmpegCapabilities, HostProfile, KvmEncoderBackend, KvmEncoderOptions, KvmVideoCodec,
    };
    use std::os::unix::fs::PermissionsExt;

    assert_eq!(
        parse_ffmpeg_decoders_output(" V....D mjpeg_qsv  MJPEG QSV\n V....D mjpeg  MJPEG\n"),
        vec!["mjpeg_qsv", "mjpeg"]
    );
    assert_eq!(
        parse_ffmpeg_hwaccels_output("Hardware acceleration methods:\nvaapi\nqsv\n"),
        vec!["vaapi", "qsv"]
    );

    let host = HostProfile {
        cpu_cores: 4,
        arch: "x86_64".to_string(),
        mem_total_mib: Some(8192),
        mem_available_mib: Some(4096),
    };

    // 1. Verify build_ffmpeg_args emits direct HW MJPEG flags when verified, and falls back when None
    let vaapi_hw_caps = FfmpegCapabilities {
        ffmpeg_bin: Some("/usr/bin/ffmpeg".to_string()),
        selected_h264: Some(KvmEncoderBackend::FfmpegVaapi),
        available_h264_encoders: vec![KvmEncoderBackend::FfmpegVaapi],
        vaapi_device: Some("/dev/dri/renderD128".to_string()),
        hw_mjpeg_decoders: vec!["vaapi".to_string()],
        ..Default::default()
    };
    let vaapi_hw_plan = compute_encoder_plan(&host, &vaapi_hw_caps, Some(KvmVideoCodec::H264), 15, None, None, None, false);
    assert_eq!(vaapi_hw_plan.hw_mjpeg_decoder.as_deref(), Some("vaapi"));
    let vaapi_hw_args = build_ffmpeg_args(&vaapi_hw_plan);
    assert!(vaapi_hw_args.windows(4).any(|w| w == ["-hwaccel", "vaapi", "-hwaccel_output_format", "vaapi"]));
    assert!(vaapi_hw_args.iter().any(|a| a.starts_with("scale_vaapi=") && a.contains("format=nv12")));
    assert!(!vaapi_hw_args.iter().any(|a| a == "-thread_type" || a.contains("hwupload")));

    let qsv_hw_caps = FfmpegCapabilities {
        ffmpeg_bin: Some("/usr/bin/ffmpeg".to_string()),
        selected_h264: Some(KvmEncoderBackend::FfmpegQsv),
        available_h264_encoders: vec![KvmEncoderBackend::FfmpegQsv],
        hw_mjpeg_decoders: vec!["mjpeg_qsv".to_string()],
        ..Default::default()
    };
    let qsv_hw_plan = compute_encoder_plan(&host, &qsv_hw_caps, Some(KvmVideoCodec::H264), 15, None, None, None, false);
    let qsv_hw_args = build_ffmpeg_args(&qsv_hw_plan);
    assert!(qsv_hw_args.windows(2).any(|w| w == ["-c:v", "mjpeg_qsv"]));
    assert!(qsv_hw_args.iter().any(|a| a.starts_with("scale_qsv=") && a.contains("format=nv12")));

    // 2. Mock probe verifying live-flush succeeds for mjpeg_vaapi -> enabled; fails -> falls back cleanly
    let dir = std::env::temp_dir().join(format!("imcodes-hwmjpeg-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let mock_bin = dir.join("mock-ffmpeg");
    let fail_flag = dir.join("fail-hw-mjpeg.flag");
    let script = format!(
        r#"#!/bin/sh
case " $* " in
  *" -encoders "*)
    printf " V..... h264_vaapi  VAAPI\n"
    exit 0
    ;;
  *" -decoders "*)
    printf " V....D mjpeg_vaapi  VAAPI MJPEG\n"
    exit 0
    ;;
  *" -hwaccels "*)
    printf "Hardware acceleration methods:\nvaapi\n"
    exit 0
    ;;
  *" -c:v mjpeg_vaapi "*)
    if [ -f "{fail_flag}" ]; then
      echo "Device creation failed" >&2
      exit 1
    fi
    head -c 64 >/dev/null 2>&1 || true
    printf '\106\114\126\001\001\000\000\000\011\000\000\000\000'
    printf '\011\000\000\030\000\000\000\000\000\000\000\027\000\000\000\000\001\102\000\037\377\341\000\004\147\102\000\037\001\000\004\150\316\074\200\000\000\000\043'
    printf '\011\000\000\015\000\000\000\000\000\000\000\027\001\000\000\000\000\000\000\004\145\210\204\041\000\000\000\030'
    sleep 1
    exit 0
    ;;
  *)
    head -c 24576 >/dev/null 2>&1 || true
    printf '\106\114\126\001\001\000\000\000\011\000\000\000\000'
    printf '\011\000\000\030\000\000\000\000\000\000\000\027\000\000\000\000\001\102\000\037\377\341\000\004\147\102\000\037\001\000\004\150\316\074\200\000\000\000\043'
    printf '\011\000\000\015\000\000\000\000\000\000\000\027\001\000\000\000\000\000\000\004\145\210\204\041\000\000\000\030'
    sleep 1
    exit 0
    ;;
esac
"#,
        fail_flag = fail_flag.display()
    );
    std::fs::write(&mock_bin, script).unwrap();
    std::fs::set_permissions(&mock_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

    let env = DeviceProbeEnv {
        v4l2_nodes: Vec::new(),
        vaapi_render_nodes: vec![std::path::PathBuf::from("/dev/dri/renderD128")],
        is_macos: false,
    };
    let opts = KvmEncoderOptions {
        ffmpeg_path: Some(mock_bin.to_string_lossy().to_string()),
        allow_constrained_1080p: false,
    };

    let ok_caps = probe_ffmpeg_capabilities(&opts, &env).await;
    assert_eq!(ok_caps.selected_h264, Some(KvmEncoderBackend::FfmpegVaapi));
    assert_eq!(ok_caps.hw_mjpeg_decoders, vec!["mjpeg_vaapi"]);

    std::fs::write(&fail_flag, "1").unwrap();
    let fb_caps = probe_ffmpeg_capabilities(&opts, &env).await;
    assert_eq!(fb_caps.selected_h264, Some(KvmEncoderBackend::FfmpegVaapi));
    assert!(fb_caps.hw_mjpeg_decoders.is_empty(), "failed HW MJPEG probe must fall back to CPU mpjpeg");
    let fb_plan = compute_encoder_plan(&host, &fb_caps, Some(KvmVideoCodec::H264), 15, None, None, None, false);
    assert_eq!(fb_plan.hw_mjpeg_decoder, None);
    let fb_args = build_ffmpeg_args(&fb_plan);
    assert!(fb_args.iter().any(|a| a.contains("hwupload")));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn v4l2_capture_format_and_dimension_selection_prefers_mjpg_over_yuyv() {
    use super::v4l2_capture::{
        select_best_capture_dimensions, select_preferred_capture_format, V4l2CapturePixelFormat,
        V4L2_FOURCC_H264, V4L2_FOURCC_JPEG, V4L2_FOURCC_MJPG, V4L2_FOURCC_NV12,
        V4L2_FOURCC_YUYV,
    };

    // MS2109 advertises both MJPG and YUYV; MUST prefer MJPG to avoid 32-bit vmalloc OOM.
    assert_eq!(
        select_preferred_capture_format(&[V4L2_FOURCC_YUYV, V4L2_FOURCC_MJPG]),
        Some((V4l2CapturePixelFormat::Mjpeg, V4L2_FOURCC_MJPG))
    );
    assert_eq!(
        select_preferred_capture_format(&[V4L2_FOURCC_JPEG, V4L2_FOURCC_MJPG]),
        Some((V4l2CapturePixelFormat::Mjpeg, V4L2_FOURCC_MJPG))
    );
    assert_eq!(
        select_preferred_capture_format(&[V4L2_FOURCC_YUYV, V4L2_FOURCC_NV12]),
        Some((V4l2CapturePixelFormat::Nv12, V4L2_FOURCC_NV12))
    );
    assert_eq!(
        select_preferred_capture_format(&[V4L2_FOURCC_YUYV]),
        Some((V4l2CapturePixelFormat::Yuyv, V4L2_FOURCC_YUYV))
    );
    assert_eq!(
        select_preferred_capture_format(&[V4L2_FOURCC_H264]),
        Some((V4l2CapturePixelFormat::H264, V4L2_FOURCC_H264))
    );
    assert_eq!(select_preferred_capture_format(&[0x12345678]), None);

    assert_eq!(
        select_best_capture_dimensions(&[(1280, 720), (1920, 1080), (640, 480)], 1920, 1080),
        Some((1920, 1080))
    );
    assert_eq!(
        select_best_capture_dimensions(&[(3840, 2160), (1280, 720)], 1920, 1080),
        Some((1280, 720))
    );
    assert_eq!(
        select_best_capture_dimensions(&[(3840, 2160), (2560, 1440)], 1920, 1080),
        Some((2560, 1440))
    );
}

#[test]
fn v4l2_capture_pure_rust_yuyv_nv12_and_dht_jpeg_roundtrip_decode_with_zune() {
    use super::v4l2_capture::{encode_nv12_to_jpeg, encode_yuyv_to_jpeg, ensure_jpeg_dht};
    use zune_jpeg::JpegDecoder;

    let (w, h) = (32u32, 32u32);
    // Bright NV12 frame (Y=180, Cb=90, Cr=190)
    let mut nv12 = vec![180u8; (w * h) as usize];
    for _ in 0..((w * h) / 4) {
        nv12.push(90);
        nv12.push(190);
    }
    let nv12_jpeg = encode_nv12_to_jpeg(&nv12, w, h, w).unwrap();
    let mut dec = JpegDecoder::new(&nv12_jpeg);
    let pixels = dec.decode().unwrap();
    let info = dec.info().unwrap();
    assert_eq!((info.width, info.height), (32, 32));
    assert_eq!(pixels.len(), 32 * 32 * 3);

    // Strip DHT (FF C4) from nv12_jpeg to simulate MJPEG webcam omitting DHT tables.
    let dht_pos = nv12_jpeg
        .windows(2)
        .position(|win| win == [0xFF, 0xC4])
        .expect("encoded jpeg contains DHT");
    let dht_len = u16::from_be_bytes([nv12_jpeg[dht_pos + 2], nv12_jpeg[dht_pos + 3]]) as usize;
    let mut no_dht = Vec::with_capacity(nv12_jpeg.len());
    no_dht.extend_from_slice(&nv12_jpeg[..dht_pos]);
    no_dht.extend_from_slice(&nv12_jpeg[dht_pos + 2 + dht_len..]);
    let restored = ensure_jpeg_dht(&no_dht).unwrap();
    assert!(restored.windows(2).any(|win| win == [0xFF, 0xC4]));
    let mut dec_restored = JpegDecoder::new(&restored);
    assert_eq!(dec_restored.decode().unwrap().len(), 32 * 32 * 3);

    // YUYV roundtrip (Y0, U, Y1, V)
    let mut yuyv = Vec::with_capacity((w * h * 2) as usize);
    for _ in 0..((w * h) / 2) {
        yuyv.extend_from_slice(&[200, 128, 200, 128]);
    }
    let yuyv_jpeg = encode_yuyv_to_jpeg(&yuyv, w, h, w * 2).unwrap();
    let mut dec_yuyv = JpegDecoder::new(&yuyv_jpeg);
    let decoded = dec_yuyv.decode().unwrap();
    assert_eq!(decoded.len(), 32 * 32 * 3);
}

#[test]
fn v4l2_hid_descriptor_classification_discovery_bootstrap_and_reports() {
    use super::one_kvm_v2::scale_kvmd_abs_to_onekvm;
    use super::v4l2_hid_driver::{
        bootstrap_usb_gadget_if_missing, classify_hid_report_descriptor,
        discover_hid_devices_from_sysfs, encode_abs_mouse_report, encode_rel_mouse_report,
        GadgetBootstrapOutcome, HidGadgetKind, HidKeyboardState, ABS_MOUSE_REPORT_DESC,
        BOOT_KEYBOARD_REPORT_DESC, REL_MOUSE_REPORT_DESC,
    };

    assert_eq!(
        classify_hid_report_descriptor(BOOT_KEYBOARD_REPORT_DESC, Some(1), Some(1), Some(8)),
        HidGadgetKind::Keyboard
    );
    assert_eq!(
        classify_hid_report_descriptor(REL_MOUSE_REPORT_DESC, Some(2), Some(1), Some(4)),
        HidGadgetKind::MouseRel
    );
    assert_eq!(
        classify_hid_report_descriptor(ABS_MOUSE_REPORT_DESC, Some(2), Some(0), Some(6)),
        HidGadgetKind::MouseAbs
    );
    let consumer_desc = [
        0x05, 0x0c, 0x09, 0x01, 0xa1, 0x01, 0x15, 0x00, 0x26, 0xff, 0x03, 0x19, 0x00, 0x2a, 0xff,
        0x03, 0x75, 0x10, 0x95, 0x01, 0x81, 0x00, 0xc0,
    ];
    assert_eq!(
        classify_hid_report_descriptor(&consumer_desc, Some(0), Some(0), Some(2)),
        HidGadgetKind::ConsumerOrOther
    );

    // Keyboard state press/release/release_all
    let mut kbd = HidKeyboardState::default();
    assert_eq!(kbd.apply(0xE1, 0, true), [0x02, 0, 0, 0, 0, 0, 0, 0]);
    assert_eq!(kbd.apply(0x04, 0, true), [0x02, 0, 0x04, 0, 0, 0, 0, 0]);
    assert_eq!(kbd.apply(0x04, 0, false), [0x02, 0, 0, 0, 0, 0, 0, 0]);
    assert_eq!(kbd.release_all(), [0; 8]);

    // Mouse reports
    assert_eq!(
        encode_abs_mouse_report(0x01, scale_kvmd_abs_to_onekvm(32767), 0, -2),
        [0x01, 0xFF, 0x7F, 0x00, 0x00, 0xFE]
    );
    assert_eq!(
        encode_rel_mouse_report(0x02, 300, -300, 5),
        [0x02, 127, (-127i8) as u8, 5]
    );

    // Isolated ConfigFS gadget bootstrap & sysfs discovery
    let dir = std::env::temp_dir().join(format!("kvm-v4l2-hid-test-{}", uuid::Uuid::new_v4()));
    let gadget_root = dir.join("usb_gadget");
    let udc_root = dir.join("udc");
    let role_root = dir.join("usb_role");
    let hidg_root = dir.join("class_hidg");
    let dev_root = dir.join("dev");
    std::fs::create_dir_all(&gadget_root).unwrap();
    std::fs::create_dir_all(udc_root.join("c9040000.usb")).unwrap();
    std::fs::create_dir_all(role_root.join("role0")).unwrap();
    std::fs::write(role_root.join("role0/role"), b"host\n").unwrap();

    let created =
        bootstrap_usb_gadget_if_missing(&gadget_root, &udc_root, Some(&role_root)).unwrap();
    assert_eq!(created, GadgetBootstrapOutcome::Created);
    assert_eq!(
        std::fs::read_to_string(role_root.join("role0/role")).unwrap(),
        "device"
    );
    assert!(gadget_root.join("imcodes-kvm/functions/hid.usb0").is_dir());
    assert!(gadget_root.join("imcodes-kvm/functions/hid.usb1").is_dir());
    assert!(gadget_root.join("imcodes-kvm/functions/hid.usb2").is_dir());
    assert!(gadget_root.join("imcodes-kvm/functions/mass_storage.usb0/lun.0").is_dir());
    assert!(!gadget_root.join("imcodes-kvm/functions/hid.usb3").exists());
    assert_eq!(
        std::fs::read_to_string(gadget_root.join("imcodes-kvm/UDC")).unwrap(),
        "c9040000.usb"
    );

    // Second run MUST preserve existing gadget untouched.
    assert_eq!(
        bootstrap_usb_gadget_if_missing(&gadget_root, &udc_root, Some(&role_root)).unwrap(),
        GadgetBootstrapOutcome::ExistingGadgetPreserved
    );

    // Simulate ConfigFS dev nodes + /sys/class/hidg + /dev
    std::fs::write(gadget_root.join("imcodes-kvm/functions/hid.usb0/dev"), b"241:0\n").unwrap();
    std::fs::write(gadget_root.join("imcodes-kvm/functions/hid.usb1/dev"), b"241:1\n").unwrap();
    std::fs::write(gadget_root.join("imcodes-kvm/functions/hid.usb2/dev"), b"241:2\n").unwrap();
    std::fs::write(gadget_root.join("imcodes-kvm/functions/mass_storage.usb0/lun.0/file"), b"").unwrap();
    std::fs::create_dir_all(&dev_root).unwrap();
    for (idx, majmin) in [(0, "241:0\n"), (1, "241:1\n"), (2, "241:2\n")] {
        let hg = hidg_root.join(format!("hidg{idx}"));
        std::fs::create_dir_all(&hg).unwrap();
        std::fs::write(hg.join("dev"), majmin).unwrap();
        std::fs::write(dev_root.join(format!("hidg{idx}")), b"").unwrap();
    }

    let discovered = discover_hid_devices_from_sysfs(&hidg_root, Some(&gadget_root), &dev_root);
    assert_eq!(discovered.keyboard, Some(dev_root.join("hidg0")));
    assert_eq!(discovered.mouse_rel, Some(dev_root.join("hidg1")));
    assert_eq!(discovered.mouse_abs, Some(dev_root.join("hidg2")));
    assert_eq!(
        discovered.msd_lun_dir,
        Some(gadget_root.join("imcodes-kvm/functions/mass_storage.usb0/lun.0"))
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn v4l2_hid_msd_atx_ssrf_and_auto_fallback_contracts() {
    use super::driver::{create_kvm_driver, KvmConfig, KvmDriver, KvmMsdRequest, KvmProbeResult};
    use super::v4l2_hid_driver::{
        execute_direct_atx_action, handle_direct_msd_fs_action, resolve_auto_probe_pair,
        validate_msd_download_url, AutoBackendSelection, V4l2HidDriver,
    };

    // create_kvm_driver maps KVM_BACKEND_V4L2_HID cleanly (no longer unimplemented)
    let drv = create_kvm_driver(KvmConfig {
        driver: KVM_BACKEND_V4L2_HID.to_string(),
        ..KvmConfig::load(None)
    });
    assert_eq!(drv.driver_id(), KVM_BACKEND_V4L2_HID);

    // Scoped V4l2HidDriver with sysfs_roots wiring
    let dir = std::env::temp_dir().join(format!("kvm-msd-atx-test-{}", uuid::Uuid::new_v4()));
    let lun_dir = dir.join("usb_gadget/g1/functions/mass_storage.usb0/lun.0");
    let images_dir = dir.join("images");
    std::fs::create_dir_all(&lun_dir).unwrap();
    std::fs::create_dir_all(&images_dir).unwrap();
    std::fs::write(lun_dir.join("file"), b"").unwrap();
    std::fs::write(lun_dir.join("cdrom"), b"1").unwrap();
    std::fs::write(lun_dir.join("ro"), b"1").unwrap();
    std::fs::write(images_dir.join("ubuntu.iso"), b"iso-bytes").unwrap();

    let status_val = handle_direct_msd_fs_action(
        &lun_dir,
        &images_dir,
        &KvmMsdRequest {
            action: KVM_MSD_ACTION_LIST.to_string(),
            image: None,
            url: None,
            mode: None,
        },
    )
    .unwrap();
    assert_eq!(status_val["available"], json!(true));
    assert_eq!(status_val["connected"], json!(false));
    assert_eq!(status_val["images"][0]["name"], json!("ubuntu.iso"));
    #[cfg(unix)]
    {
        assert!(status_val["storage"]["free"].as_u64().unwrap_or(0) > 0);
        assert!(status_val["storage"]["size"].as_u64().unwrap_or(0) > 0);
    }

    let mounted = handle_direct_msd_fs_action(
        &lun_dir,
        &images_dir,
        &KvmMsdRequest {
            action: KVM_MSD_ACTION_MOUNT.to_string(),
            image: Some("ubuntu.iso".to_string()),
            url: None,
            mode: Some(KVM_MSD_MODE_FLASH.to_string()),
        },
    )
    .unwrap();
    assert_eq!(mounted["connected"], json!(true));
    assert_eq!(mounted["image"], json!("ubuntu.iso"));
    assert_eq!(mounted["cdrom"], json!(false));

    // Removing while mounted returns KVM_ERROR_MSD_BUSY
    let rm_busy = handle_direct_msd_fs_action(
        &lun_dir,
        &images_dir,
        &KvmMsdRequest {
            action: KVM_MSD_ACTION_REMOVE.to_string(),
            image: Some("ubuntu.iso".to_string()),
            url: None,
            mode: None,
        },
    )
    .unwrap_err();
    assert_eq!(rm_busy.code, KVM_ERROR_MSD_BUSY);

    let unmounted = handle_direct_msd_fs_action(
        &lun_dir,
        &images_dir,
        &KvmMsdRequest {
            action: KVM_MSD_ACTION_UNMOUNT.to_string(),
            image: None,
            url: None,
            mode: None,
        },
    )
    .unwrap();
    assert_eq!(unmounted["connected"], json!(false));
    // Must write b"\n" (1 byte), never 0-byte b"" (which is a silent no-op on Linux configfs).
    assert_eq!(std::fs::read(lun_dir.join("file")).unwrap(), b"\n");

    // Stuck/unwritable backing file triggers forced_eject ("1\n") and returns KVM_ERROR_MSD_BUSY
    // instead of silently claiming success while still mounted.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let forced_path = lun_dir.join("forced_eject");
        std::fs::write(&forced_path, b"0").unwrap();
        let file_path = lun_dir.join("file");
        std::fs::write(&file_path, "/var/lib/imcodes/msd/ubuntu.iso").unwrap();
        let mut perms = std::fs::metadata(&file_path).unwrap().permissions();
        perms.set_mode(0o444);
        std::fs::set_permissions(&file_path, perms.clone()).unwrap();

        let err_unmount = handle_direct_msd_fs_action(
            &lun_dir,
            &images_dir,
            &KvmMsdRequest {
                action: KVM_MSD_ACTION_UNMOUNT.to_string(),
                image: None,
                url: None,
                mode: None,
            },
        );
        let err_mount = handle_direct_msd_fs_action(
            &lun_dir,
            &images_dir,
            &KvmMsdRequest {
                action: KVM_MSD_ACTION_MOUNT.to_string(),
                image: Some("ubuntu.iso".to_string()),
                url: None,
                mode: Some(KVM_MSD_MODE_CDROM.to_string()),
            },
        );

        let forced_after = std::fs::read_to_string(&forced_path).unwrap();
        perms.set_mode(0o644);
        let _ = std::fs::set_permissions(&file_path, perms);
        std::fs::write(&file_path, b"\n").unwrap();

        // When running as root (perm 0o444 is still writable by root), skip assertion.
        let is_root = unsafe { libc::geteuid() } == 0;
        if !is_root {
            assert_eq!(forced_after, "1\n");
            assert_eq!(err_unmount.unwrap_err().code, KVM_ERROR_MSD_BUSY);
            assert_eq!(err_mount.unwrap_err().code, KVM_ERROR_MSD_BUSY);
        }
    }
    let _ = handle_direct_msd_fs_action(
        &lun_dir,
        &images_dir,
        &KvmMsdRequest {
            action: KVM_MSD_ACTION_REMOVE.to_string(),
            image: Some("ubuntu.iso".to_string()),
            url: None,
            mode: None,
        },
    )
    .unwrap();
    assert!(!images_dir.join("ubuntu.iso").exists());

    // MSD SSRF checks
    assert_eq!(
        validate_msd_download_url("http://127.0.0.1/boot.iso", false, &[])
            .await
            .unwrap_err()
            .code,
        KVM_ERROR_SSRF_BLOCKED
    );
    assert_eq!(
        validate_msd_download_url("http://169.254.169.254/latest.iso", true, &[])
            .await
            .unwrap_err()
            .code,
        KVM_ERROR_SSRF_BLOCKED
    );
    assert_eq!(
        validate_msd_download_url("http://192.168.1.10/boot.iso", false, &[])
            .await
            .unwrap_err()
            .code,
        KVM_ERROR_SSRF_BLOCKED
    );
    assert!(
        validate_msd_download_url("https://198.51.100.10/boot.iso", false, &[])
            .await
            .is_ok()
    );

    // Direct ATX GPIO
    let uncfg_cfg = KvmConfig::load(None);
    assert_eq!(
        execute_direct_atx_action(&uncfg_cfg, KVM_ATX_ACTION_STATUS)
            .await
            .unwrap_err()
            .code,
        KVM_ERROR_ATX_UNAVAILABLE
    );
    let pwr_pin = dir.join("gpio_power");
    let pwr_led = dir.join("led_power");
    std::fs::write(&pwr_pin, b"0").unwrap();
    std::fs::write(&pwr_led, b"1").unwrap();
    let mut atx_cfg = KvmConfig::load(None);
    atx_cfg.atx_power_gpio = Some(pwr_pin.to_string_lossy().to_string());
    atx_cfg.atx_power_led = Some(pwr_led.to_string_lossy().to_string());
    let atx_res = execute_direct_atx_action(&atx_cfg, KVM_ATX_ACTION_POWER)
        .await
        .unwrap();
    assert_eq!(atx_res["enabled"], json!(true));
    assert_eq!(atx_res["leds"]["power"], json!(true));
    assert_eq!(std::fs::read_to_string(&pwr_pin).unwrap(), "0");

    // V4l2HidDriver scoped probe with no video/hid discovers msd only if present
    let scoped = V4l2HidDriver::new(KvmConfig {
        driver: KVM_BACKEND_V4L2_HID.to_string(),
        video_device: Some(dir.join("nonexistent_video").to_string_lossy().to_string()),
        msd_dir: Some(images_dir.to_string_lossy().to_string()),
        ..KvmConfig::load(None)
    })
    .with_sysfs_roots(
        dir.join("empty_hidg"),
        dir.join("usb_gadget"),
        dir.join("empty_udc"),
        dir.join("empty_role"),
        dir.join("empty_dev"),
    );
    let scoped_probe = scoped.probe().await;
    assert!(scoped_probe.available);
    assert!(scoped_probe.msd);
    assert_eq!(scoped_probe.backend.as_deref(), Some(KVM_BACKEND_V4L2_HID));

    // resolve_auto_probe_pair verifies kvmd unavailable -> fallback to v4l2_hid
    struct StubProbeDriver {
        id: &'static str,
        res: KvmProbeResult,
    }
    impl KvmDriver for StubProbeDriver {
        fn driver_id(&self) -> &'static str { self.id }
        fn backend_id(&self) -> String { self.id.to_string() }
        fn has_explicit_configuration(&self) -> bool { false }
        fn probe(&self) -> futures_util::future::BoxFuture<'_, KvmProbeResult> {
            let r = self.res.clone();
            Box::pin(async move { r })
        }
        fn snapshot(&self) -> futures_util::future::BoxFuture<'_, Result<super::driver::KvmCapturedFrame, KvmError>> {
            Box::pin(async { unreachable!() })
        }
        fn start_stream(
            &self,
            _tx: tokio::sync::mpsc::Sender<Result<super::driver::KvmCapturedFrame, KvmError>>,
            _stop: tokio::sync::watch::Receiver<bool>,
        ) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn send_hid(&self, _cmd: super::driver::KvmHidCommand) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn msd(&self, _req: KvmMsdRequest) -> futures_util::future::BoxFuture<'_, Result<serde_json::Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _action: String) -> futures_util::future::BoxFuture<'_, Result<serde_json::Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    let kvmd_down = StubProbeDriver {
        id: "kvmd",
        res: KvmProbeResult::default(),
    };
    let v4l2_up = StubProbeDriver {
        id: KVM_BACKEND_V4L2_HID,
        res: KvmProbeResult {
            available: true,
            backend: Some(KVM_BACKEND_V4L2_HID.to_string()),
            video_mjpeg: true,
            hid: true,
            ..Default::default()
        },
    };
    let (sel, chosen) = resolve_auto_probe_pair(&kvmd_down, &v4l2_up, true).await;
    assert_eq!(sel, Some(AutoBackendSelection::V4l2Hid));
    assert!(chosen.available);
    assert_eq!(chosen.backend.as_deref(), Some(KVM_BACKEND_V4L2_HID));

    let kvmd_up = StubProbeDriver {
        id: "kvmd",
        res: KvmProbeResult {
            available: true,
            backend: Some("onekvm".to_string()),
            video_mjpeg: true,
            ..Default::default()
        },
    };
    let (sel_kvmd, chosen_kvmd) = resolve_auto_probe_pair(&kvmd_up, &v4l2_up, true).await;
    assert_eq!(sel_kvmd, Some(AutoBackendSelection::Kvmd));
    assert_eq!(chosen_kvmd.backend.as_deref(), Some("onekvm"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn gadget_endpoint_plan_replaces_hid3_with_acm_within_budget() {
    let plan = super::v4l2_hid_driver::plan_gadget_endpoints(true, true, true, true, true, 6);
    assert!(plan.fits_budget);
    assert!(plan.include_acm);
    assert!(!plan.include_gser);
    assert_eq!(plan.used_ep_slots, 6);

    let tight = super::v4l2_hid_driver::plan_gadget_endpoints(true, true, true, true, true, 5);
    assert!(tight.fits_budget);
    assert!(tight.include_acm);
    assert!(!tight.include_mouse_rel);
    assert!(tight.include_mouse_abs);
    assert!(tight.include_msd);
    assert!(!tight.include_gser);
    assert_eq!(tight.used_ep_slots, 5);

    let very_tight = super::v4l2_hid_driver::plan_gadget_endpoints(true, false, true, true, true, 4);
    assert!(very_tight.fits_budget);
    assert!(!very_tight.include_acm);
    assert!(very_tight.include_gser);
    assert_eq!(very_tight.used_ep_slots, 4);

    let disabled = super::v4l2_hid_driver::plan_gadget_endpoints(true, true, true, true, false, 6);
    assert!(!disabled.include_acm);
    assert!(!disabled.include_gser);
    assert_eq!(disabled.used_ep_slots, 4);
}

#[test]
fn bootstrap_usb_gadget_creates_acm_usb0_and_discovers_ttygs() {
    let base = std::env::temp_dir().join(format!(
        "imcodes-kvm-acm-test-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let gadget_root = base.join("usb_gadget");
    let udc_root = base.join("udc");
    let dev_root = base.join("dev");
    std::fs::create_dir_all(&gadget_root).unwrap();
    std::fs::create_dir_all(udc_root.join("dummy_udc")).unwrap();
    std::fs::create_dir_all(&dev_root).unwrap();

    let outcome = super::v4l2_hid_driver::bootstrap_usb_gadget_if_missing_with_options(
        &gadget_root,
        &udc_root,
        None,
        super::v4l2_hid_driver::GadgetBootstrapOptions {
            enable_ui_serial: true,
            max_ep_slots: super::v4l2_hid_driver::DEFAULT_UDC_EP_SLOTS,
        },
    )
    .unwrap();
    assert_eq!(
        outcome,
        super::v4l2_hid_driver::GadgetBootstrapOutcome::Created
    );
    let acm_dir = gadget_root.join("imcodes-kvm/functions/acm.usb0");
    assert!(acm_dir.is_dir());
    assert!(gadget_root.join("imcodes-kvm/configs/c.1/acm.usb0").exists());
    assert!(!gadget_root.join("imcodes-kvm/functions/hid.usb3").exists());

    std::fs::write(acm_dir.join("port_num"), "0\n").unwrap();
    std::fs::write(dev_root.join("ttyGS0"), "").unwrap();
    assert_eq!(
        super::v4l2_hid_driver::discover_ui_serial_device(Some(&gadget_root), &dev_root),
        Some(dev_root.join("ttyGS0"))
    );

    // Calling again preserves existing gadget.
    let second = super::v4l2_hid_driver::bootstrap_usb_gadget_if_missing(
        &gadget_root,
        &udc_root,
        None,
    )
    .unwrap();
    assert_eq!(
        second,
        super::v4l2_hid_driver::GadgetBootstrapOutcome::ExistingGadgetPreserved
    );

    let _ = std::fs::remove_dir_all(&base);
}

#[tokio::test]
async fn kvm_plugin_routes_accessibility_tree_via_ui_bridge_and_guards_action_batch() {
    use futures_util::future::BoxFuture;
    use imcodes_aikvm_bridge::protocol::{BridgeResponse, TreeLimits, UiNode};
    use super::driver::{KvmCapturedFrame, KvmMsdRequest};
    use super::usb_ui_bridge::{SerialBridgeTransport, UsbUiBridgeClient, KVM_ERROR_UI_BRIDGE_UNAVAILABLE};

    struct StubDriver {
        res: KvmProbeResult,
    }
    impl KvmDriver for StubDriver {
        fn driver_id(&self) -> &'static str {
            "stub"
        }
        fn backend_id(&self) -> String {
            "stub".to_string()
        }
        fn has_explicit_configuration(&self) -> bool {
            true
        }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            let r = self.res.clone();
            Box::pin(async move { r })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            Box::pin(async { Err(KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "no video")) })
        }
        fn start_stream(
            &self,
            _frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            _stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Err(KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "no stream")) })
        }
        fn send_hid(&self, _cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    struct StaticTransport {
        ok: bool,
    }
    impl SerialBridgeTransport for StaticTransport {
        fn device_label(&self) -> String {
            "/dev/ttyGS-test".to_string()
        }
        fn roundtrip(
            &self,
            _request_frame: &[u8],
            request_id: &str,
            _timeout: Duration,
        ) -> Result<BridgeResponse, KvmError> {
            if !self.ok {
                return Err(KvmError::new(
                    KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
                    "imcodes-aikvm-bridge not running",
                ));
            }
            Ok(BridgeResponse::ok_tree(
                request_id.to_string(),
                true,
                Some("notepad.exe".to_string()),
                Some("Untitled - Notepad".to_string()),
                Some(4242),
                UiNode {
                    role: "window".into(),
                    name: "Untitled - Notepad".into(),
                    class_name: "Notepad".into(),
                    automation_id: String::new(),
                    pid: Some(4242),
                    enabled: true,
                    focused: true,
                    offscreen: false,
                    bounds: None,
                    children: vec![],
                },
                TreeLimits::default(),
                false,
            ))
        }
    }

    let mut plugin = KvmPlugin::from_driver(Arc::new(StubDriver {
        res: KvmProbeResult {
            available: true,
            backend: Some("stub".to_string()),
            hid: true,
            ..Default::default()
        },
    }));
    plugin.set_ui_bridge_for_test(Arc::new(UsbUiBridgeClient::from_transport(Arc::new(
        StaticTransport { ok: true },
    ))));
    let ok_res = plugin
        .execute_ocu_tool(KVM_OCU_TOOL_ACCESSIBILITY_TREE, &Map::new())
        .await;
    assert!(ok_res.ok, "{ok_res:?}");
    let txt = ok_res.content[0]["text"].as_str().unwrap();
    let parsed: Value = serde_json::from_str(txt).unwrap();
    assert_eq!(parsed["app"], "notepad.exe");
    assert_eq!(parsed["uiAccess"], true);

    plugin.set_ui_bridge_for_test(Arc::new(UsbUiBridgeClient::from_transport(Arc::new(
        StaticTransport { ok: false },
    ))));
    let err_res = plugin
        .execute_ocu_tool(KVM_OCU_TOOL_ACCESSIBILITY_TREE, &Map::new())
        .await;
    assert!(!err_res.ok);
    assert!(
        err_res
            .error
            .as_deref()
            .unwrap_or("")
            .contains("imcodes-aikvm-bridge"),
        "{err_res:?}"
    );
}

#[tokio::test]
async fn kvm_plugin_routes_type_text_via_ui_bridge_with_safe_hid_fallback_and_no_partial_replay() {
    use super::driver::{KvmCapturedFrame, KvmMsdRequest};
    use super::usb_ui_bridge::{
        SerialBridgeTransport, UsbUiBridgeClient, KVM_ERROR_UI_BRIDGE_UNAVAILABLE,
    };
    use futures_util::future::BoxFuture;
    use imcodes_aikvm_bridge::protocol::{
        decode_frame, BridgeRequest, BridgeResponse, CAP_TYPE_TEXT, CAP_UI_TREE,
        ERR_INPUT_BLOCKED, ERR_PARTIAL_DELIVERY, ERR_UNSUPPORTED_OP, OP_TYPE_TEXT,
    };
    use std::collections::VecDeque;
    use std::sync::Mutex as StdMutex;

    struct RecordingDriver {
        res: KvmProbeResult,
        hid_cmds: Arc<StdMutex<Vec<KvmHidCommand>>>,
    }
    impl KvmDriver for RecordingDriver {
        fn driver_id(&self) -> &'static str {
            "rec"
        }
        fn backend_id(&self) -> String {
            "rec".to_string()
        }
        fn has_explicit_configuration(&self) -> bool {
            true
        }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            let r = self.res.clone();
            Box::pin(async move { r })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            Box::pin(async { Err(KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "no video")) })
        }
        fn start_stream(
            &self,
            _frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            _stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Err(KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "no stream")) })
        }
        fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            self.hid_cmds.lock().unwrap().push(cmd);
            Box::pin(async { Ok(()) })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    struct SeqTransport {
        replies: StdMutex<VecDeque<Result<BridgeResponse, KvmError>>>,
        ops: StdMutex<Vec<String>>,
        on_roundtrip: Option<Box<dyn Fn(&str) + Send + Sync>>,
    }
    impl SerialBridgeTransport for SeqTransport {
        fn device_label(&self) -> String {
            "/dev/ttyGS-seq".to_string()
        }
        fn roundtrip(
            &self,
            request_frame: &[u8],
            request_id: &str,
            _timeout: Duration,
        ) -> Result<BridgeResponse, KvmError> {
            let line = request_frame.strip_suffix(b"\n").unwrap_or(request_frame);
            let req: BridgeRequest = decode_frame(line).unwrap();
            assert_eq!(req.id, request_id);
            self.ops.lock().unwrap().push(req.op.clone());
            if let Some(cb) = &self.on_roundtrip {
                cb(&req.op);
            }
            self.replies
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| Err(KvmError::new(KVM_ERROR_UI_BRIDGE_UNAVAILABLE, "empty")))
        }
    }

    let make_plugin = |hid_cmds: Arc<StdMutex<Vec<KvmHidCommand>>>| {
        KvmPlugin::from_driver(Arc::new(RecordingDriver {
            res: KvmProbeResult {
                available: true,
                backend: Some("rec".to_string()),
                hid: true,
                ..Default::default()
            },
            hid_cmds,
        }))
    };

    let text_args = |text: &str| {
        let mut m = Map::new();
        m.insert("text".to_string(), json!(text));
        m
    };

    // 1. Capable bridge handles `type`, `type_text`, and plain `set_value` without touching HID.
    let hid_cmds = Arc::new(StdMutex::new(Vec::new()));
    let mut plugin = make_plugin(Arc::clone(&hid_cmds));
    let tx = Arc::new(SeqTransport {
        replies: StdMutex::new(
            vec![
                Ok(BridgeResponse::ok_ping_with_caps(
                    "ping-1".into(),
                    "windows",
                    true,
                    false,
                    vec![CAP_UI_TREE.into(), CAP_TYPE_TEXT.into()],
                )),
                Ok(BridgeResponse::ok_type_text("type-2".into(), true)),
                Ok(BridgeResponse::ok_type_text("type-3".into(), true)),
                Ok(BridgeResponse::ok_type_text("type-4".into(), true)),
            ]
            .into(),
        ),
        ops: StdMutex::new(Vec::new()),
        on_roundtrip: None,
    });
    plugin.set_ui_bridge_for_test(Arc::new(UsbUiBridgeClient::from_transport(tx)));
    assert!(plugin.execute_ocu_tool("type_text", &text_args("中文🎉")).await.ok);
    assert!(plugin.execute_ocu_tool("type", &text_args("hello")).await.ok);
    assert!(plugin.execute_ocu_tool("set_value", &text_args("world")).await.ok);
    assert!(hid_cmds.lock().unwrap().is_empty(), "HID must not run when bridge handles text");

    // 2. Element-targeted `set_value` bypasses `ui_bridge.type_text` and goes straight to HID.
    let mut elem_args = text_args("val");
    elem_args.insert("elementIndex".to_string(), json!(3));
    let _ = plugin.execute_ocu_tool("set_value", &elem_args).await;
    assert!(!hid_cmds.lock().unwrap().is_empty(), "element-targeted set_value must skip ui_bridge.type_text");

    // 3. UIPI block (ERR_INPUT_BLOCKED) falls back cleanly to physical HID.
    let hid_blocked = Arc::new(StdMutex::new(Vec::new()));
    let mut plugin = make_plugin(Arc::clone(&hid_blocked));
    plugin.set_ui_bridge_for_test(Arc::new(UsbUiBridgeClient::from_transport(Arc::new(
        SeqTransport {
            replies: StdMutex::new(
                vec![
                    Ok(BridgeResponse::ok_ping_with_caps(
                        "ping-1".into(),
                        "windows",
                        false,
                        false,
                        vec![CAP_UI_TREE.into(), CAP_TYPE_TEXT.into()],
                    )),
                    Ok(BridgeResponse::err(
                        "type-2".into(),
                        OP_TYPE_TEXT.into(),
                        ERR_INPUT_BLOCKED,
                        "uipi blocked",
                    )),
                ]
                .into(),
            ),
            ops: StdMutex::new(Vec::new()),
            on_roundtrip: None,
        },
    ))));
    assert!(plugin.execute_ocu_tool("type_text", &text_args("abc")).await.ok);
    assert!(!hid_blocked.lock().unwrap().is_empty(), "UIPI zero-dispatch block must fall back to HID");

    // 4. Partial delivery and timeout fail closed without HID replay.
    let hid_partial = Arc::new(StdMutex::new(Vec::new()));
    let mut plugin = make_plugin(Arc::clone(&hid_partial));
    plugin.set_ui_bridge_for_test(Arc::new(UsbUiBridgeClient::from_transport(Arc::new(
        SeqTransport {
            replies: StdMutex::new(
                vec![
                    Ok(BridgeResponse::ok_ping_with_caps(
                        "ping-1".into(),
                        "windows",
                        true,
                        false,
                        vec![CAP_UI_TREE.into(), CAP_TYPE_TEXT.into()],
                    )),
                    Ok(BridgeResponse::err_partial(
                        "type-2".into(),
                        OP_TYPE_TEXT.into(),
                        ERR_PARTIAL_DELIVERY,
                        "half sent",
                    )),
                    Err(KvmError::new(KVM_ERROR_TIMEOUT, "timed out after write")),
                ]
                .into(),
            ),
            ops: StdMutex::new(Vec::new()),
            on_roundtrip: None,
        },
    ))));
    let r_partial = plugin.execute_ocu_tool("type_text", &text_args("abc")).await;
    assert!(!r_partial.ok);
    assert!(r_partial.error.as_deref().unwrap_or("").contains(ERR_PARTIAL_DELIVERY));
    assert!(hid_partial.lock().unwrap().is_empty(), "partial delivery must NEVER replay via HID");

    let r_timeout = plugin.execute_ocu_tool("type_text", &text_args("abc")).await;
    assert!(!r_timeout.ok);
    assert!(r_timeout.timed_out);
    assert!(hid_partial.lock().unwrap().is_empty(), "timeout must NEVER replay via HID");

    // 5. Legacy bridge omitting `capabilities` falls back to HID cleanly without extra pings.
    let hid_legacy = Arc::new(StdMutex::new(Vec::new()));
    let mut plugin = make_plugin(Arc::clone(&hid_legacy));
    let legacy_tx = Arc::new(SeqTransport {
        replies: StdMutex::new(
            vec![Ok(BridgeResponse::ok_ping("ping-1".into(), "windows", true, false))].into(),
        ),
        ops: StdMutex::new(Vec::new()),
        on_roundtrip: None,
    });
    plugin.set_ui_bridge_for_test(Arc::new(UsbUiBridgeClient::from_transport(Arc::clone(&legacy_tx) as Arc<dyn SerialBridgeTransport>)));
    assert!(plugin.execute_ocu_tool("type_text", &text_args("abc")).await.ok);
    assert!(plugin.execute_ocu_tool("type_text", &text_args("def")).await.ok);
    assert_eq!(legacy_tx.ops.lock().unwrap().len(), 1);
    assert!(!hid_legacy.lock().unwrap().is_empty());

    // 6. Cancel or conn_gen change during capability/bridge check aborts without HID fallback.
    let hid_cancel = Arc::new(StdMutex::new(Vec::new()));
    let mut plugin = make_plugin(Arc::clone(&hid_cancel));
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancel_clone = Arc::clone(&cancel_flag);
    plugin.set_ui_bridge_for_test(Arc::new(UsbUiBridgeClient::from_transport(Arc::new(
        SeqTransport {
            replies: StdMutex::new(
                vec![
                    Ok(BridgeResponse::ok_ping_with_caps(
                        "ping-1".into(),
                        "windows",
                        true,
                        false,
                        vec![CAP_UI_TREE.into(), CAP_TYPE_TEXT.into()],
                    )),
                    Ok(BridgeResponse::err(
                        "type-2".into(),
                        OP_TYPE_TEXT.into(),
                        ERR_UNSUPPORTED_OP,
                        "unsupported",
                    )),
                ]
                .into(),
            ),
            ops: StdMutex::new(Vec::new()),
            on_roundtrip: Some(Box::new(move |op| {
                if op == OP_TYPE_TEXT {
                    cancel_clone.store(true, Ordering::Release);
                }
            })),
        },
    ))));
    let cancelled_res = plugin
        .execute_ocu_tool_cancellable("type_text", &text_args("abc"), Some(cancel_flag), None)
        .await;
    assert!(!cancelled_res.ok);
    assert!(hid_cancel.lock().unwrap().is_empty(), "cancelled op must NEVER fall back to HID");

    // 7. conn_gen change mid-call aborts cleanly without HID fallback.
    let hid_gen = Arc::new(StdMutex::new(Vec::new()));
    let mut plugin_gen = make_plugin(Arc::clone(&hid_gen));
    let conn_gen = Arc::clone(&plugin_gen.conn_gen);
    let expected_gen = conn_gen.load(Ordering::Acquire);
    plugin_gen.set_ui_bridge_for_test(Arc::new(UsbUiBridgeClient::from_transport(Arc::new(
        SeqTransport {
            replies: StdMutex::new(
                vec![
                    Ok(BridgeResponse::ok_ping_with_caps(
                        "ping-1".into(),
                        "windows",
                        true,
                        false,
                        vec![CAP_UI_TREE.into(), CAP_TYPE_TEXT.into()],
                    )),
                    Ok(BridgeResponse::err(
                        "type-2".into(),
                        OP_TYPE_TEXT.into(),
                        ERR_UNSUPPORTED_OP,
                        "unsupported",
                    )),
                ]
                .into(),
            ),
            ops: StdMutex::new(Vec::new()),
            on_roundtrip: Some(Box::new(move |op| {
                if op == OP_TYPE_TEXT {
                    conn_gen.fetch_add(1, Ordering::AcqRel);
                }
            })),
        },
    ))));
    let gen_res = plugin_gen
        .execute_ocu_tool_cancellable("type_text", &text_args("abc"), None, Some(expected_gen))
        .await;
    assert!(!gen_res.ok);
    assert!(hid_gen.lock().unwrap().is_empty(), "conn_gen mismatch must NEVER fall back to HID");

    // 8. Success reply where cancel changed mid-call fails closed (not ok: true).
    let hid_late = Arc::new(StdMutex::new(Vec::new()));
    let mut plugin_late = make_plugin(Arc::clone(&hid_late));
    let late_cancel = Arc::new(AtomicBool::new(false));
    let late_cancel_cb = Arc::clone(&late_cancel);
    plugin_late.set_ui_bridge_for_test(Arc::new(UsbUiBridgeClient::from_transport(Arc::new(
        SeqTransport {
            replies: StdMutex::new(
                vec![
                    Ok(BridgeResponse::ok_ping_with_caps(
                        "ping-1".into(),
                        "windows",
                        true,
                        false,
                        vec![CAP_UI_TREE.into(), CAP_TYPE_TEXT.into()],
                    )),
                    Ok(BridgeResponse::ok_type_text("type-2".into(), true)),
                ]
                .into(),
            ),
            ops: StdMutex::new(Vec::new()),
            on_roundtrip: Some(Box::new(move |op| {
                if op == OP_TYPE_TEXT {
                    late_cancel_cb.store(true, Ordering::Release);
                }
            })),
        },
    ))));
    let late_res = plugin_late
        .execute_ocu_tool_cancellable("type_text", &text_args("abc"), Some(late_cancel), None)
        .await;
    assert!(!late_res.ok, "cancel during successful bridge type_text must fail closed");
    assert!(hid_late.lock().unwrap().is_empty());

    // 9. Explicit `retries: 2` action_batch where bridge type_text times out post-write:
    //    must attempt EXACTLY ONCE and send ZERO HID commands!
    //    Use an op-aware mock transport so background `probe_target_os` pings from
    //    `on_authenticated` cannot race with or consume the `type_text` timeout reply.
    struct OpAwareTimeoutTransport {
        ops: StdMutex<Vec<String>>,
    }
    impl SerialBridgeTransport for OpAwareTimeoutTransport {
        fn device_label(&self) -> String {
            "/dev/ttyGS-batch".to_string()
        }
        fn roundtrip(
            &self,
            request_frame: &[u8],
            request_id: &str,
            _timeout: Duration,
        ) -> Result<BridgeResponse, KvmError> {
            let line = request_frame.strip_suffix(b"\n").unwrap_or(request_frame);
            let req: BridgeRequest = decode_frame(line).unwrap();
            assert_eq!(req.id, request_id);
            self.ops.lock().unwrap().push(req.op.clone());
            if req.op == OP_TYPE_TEXT {
                Err(KvmError::new(
                    KVM_ERROR_TIMEOUT,
                    "USB UIA bridge type_text timed out waiting for reply",
                ))
            } else {
                Ok(BridgeResponse::ok_ping_with_caps(
                    req.id,
                    "windows",
                    true,
                    false,
                    vec![CAP_UI_TREE.into(), CAP_TYPE_TEXT.into()],
                ))
            }
        }
    }
    let hid_batch = Arc::new(StdMutex::new(Vec::new()));
    let mut plugin_batch = KvmPlugin::from_driver(Arc::new(RecordingDriver {
        res: KvmProbeResult {
            available: true,
            backend: Some("rec".to_string()),
            hid: true,
            ..Default::default()
        },
        hid_cmds: Arc::clone(&hid_batch),
    }));
    let batch_tx = Arc::new(OpAwareTimeoutTransport {
        ops: StdMutex::new(Vec::new()),
    });
    plugin_batch.set_ui_bridge_for_test(Arc::new(UsbUiBridgeClient::from_transport(
        Arc::clone(&batch_tx) as Arc<dyn SerialBridgeTransport>,
    )));
    let plugin_batch = Arc::new(plugin_batch);
    let mut mgr_inner = ComputerUseManager::new().with_kvm_plugin(Arc::clone(&plugin_batch));
    mgr_inner.test_force_missing_desktop_ocu = true;
    let mgr = Arc::new(mgr_inner);
    let (_ws_tx, mut ws_rx) = mpsc::unbounded_channel();
    let (auth_tx, auth_rx) = watch::channel(true);
    plugin_batch.on_authenticated(_ws_tx, auth_rx.clone());
    let _ = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv()).await;
    let _keep_auth = auth_tx;
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    mgr.dispatch(
        json!({
            "type": COMPUTER_USE_MSG,
            "correlationId": "corr_kvm_bridge_no_retry",
            "tool": "action_batch",
            "arguments": {
                "returnStateAfter": "none",
                "stopOnWindowChange": false,
                "steps": [
                    {
                        "tool": "type_text",
                        "retries": 2,
                        "arguments": { "text": "no-double-type" }
                    }
                ]
            },
            "timeoutMs": 5000
        }),
        out_tx,
        auth_rx,
    )
    .await;
    let batch_res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(batch_res["ok"], false, "{batch_res}");
    assert_eq!(batch_res["timedOut"], true, "{batch_res}");
    let type_attempts = batch_tx
        .ops
        .lock()
        .unwrap()
        .iter()
        .filter(|op| op.as_str() == OP_TYPE_TEXT)
        .count();
    assert_eq!(type_attempts, 1, "action_batch must NOT retry post-write bridge timeout");
    assert!(
        hid_batch.lock().unwrap().is_empty(),
        "action_batch retry must NEVER fall back to HID after post-write bridge timeout"
    );
}

#[tokio::test]
async fn queued_bridge_type_text_aborts_before_dispatch_when_cancelled_behind_held_lock() {
    use super::driver::{KvmCapturedFrame, KvmMsdRequest};
    use super::usb_ui_bridge::{
        SerialBridgeTransport, UiBridgeCancelContext, UsbUiBridgeClient,
        KVM_ERROR_UI_BRIDGE_CANCELLED,
    };
    use futures_util::future::BoxFuture;
    use imcodes_aikvm_bridge::protocol::{decode_frame, BridgeRequest, BridgeResponse, CAP_TYPE_TEXT, CAP_UI_TREE};
    use std::sync::Mutex as StdMutex;

    struct DummyDriver {
        hid_cmds: Arc<StdMutex<Vec<KvmHidCommand>>>,
    }
    impl KvmDriver for DummyDriver {
        fn driver_id(&self) -> &'static str { "dummy" }
        fn backend_id(&self) -> String { "dummy".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            Box::pin(async {
                KvmProbeResult {
                    available: true,
                    backend: Some("dummy".to_string()),
                    hid: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            Box::pin(async { Err(KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "no video")) })
        }
        fn start_stream(
            &self,
            _frame_tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>,
            _stop_rx: watch::Receiver<bool>,
        ) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Err(KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "no stream")) })
        }
        fn send_hid(&self, cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            self.hid_cmds.lock().unwrap().push(cmd);
            Box::pin(async { Ok(()) })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    struct LockedTransport {
        lock: Arc<StdMutex<()>>,
        dispatched_type_text: Arc<AtomicBool>,
    }
    impl SerialBridgeTransport for LockedTransport {
        fn device_label(&self) -> String { "/dev/ttyGS-locked".to_string() }
        fn roundtrip(&self, request_frame: &[u8], request_id: &str, _timeout: Duration) -> Result<BridgeResponse, KvmError> {
            let line = request_frame.strip_suffix(b"\n").unwrap_or(request_frame);
            let req: BridgeRequest = decode_frame(line).unwrap();
            if req.op == "ping" {
                return Ok(BridgeResponse::ok_ping_with_caps(
                    request_id.to_string(),
                    "windows",
                    true,
                    false,
                    vec![CAP_UI_TREE.into(), CAP_TYPE_TEXT.into()],
                ));
            }
            self.dispatched_type_text.store(true, Ordering::Release);
            Ok(BridgeResponse::ok_type_text(request_id.to_string(), true))
        }
        fn roundtrip_cancellable(
            &self,
            request_frame: &[u8],
            request_id: &str,
            ctx: &UiBridgeCancelContext,
        ) -> Result<BridgeResponse, KvmError> {
            let _guard = loop {
                if ctx.is_cancelled() {
                    return Err(KvmError::new(
                        KVM_ERROR_UI_BRIDGE_CANCELLED,
                        "cancelled while waiting for lock",
                    ));
                }
                match self.lock.try_lock() {
                    Ok(g) => break g,
                    Err(std::sync::TryLockError::WouldBlock) => {
                        if ctx.remaining().is_zero() {
                            return Err(KvmError::new(KVM_ERROR_TIMEOUT, "lock timeout"));
                        }
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(std::sync::TryLockError::Poisoned(_)) => unreachable!(),
                }
            };
            if ctx.is_cancelled() {
                return Err(KvmError::new(KVM_ERROR_UI_BRIDGE_CANCELLED, "cancelled after lock"));
            }
            self.roundtrip(request_frame, request_id, ctx.remaining())
        }
    }

    let hid_cmds = Arc::new(StdMutex::new(Vec::new()));
    let lock = Arc::new(StdMutex::new(()));
    let dispatched = Arc::new(AtomicBool::new(false));
    let mut plugin = KvmPlugin::from_driver(Arc::new(DummyDriver {
        hid_cmds: Arc::clone(&hid_cmds),
    }));
    let bridge = Arc::new(UsbUiBridgeClient::from_transport(Arc::new(LockedTransport {
        lock: Arc::clone(&lock),
        dispatched_type_text: Arc::clone(&dispatched),
    })));
    assert!(bridge.ensure_type_text_capability(Duration::from_secs(1)).await.unwrap());
    plugin.set_ui_bridge_for_test(bridge);
    let plugin = Arc::new(plugin);

    // Hold the serial lock simulating a slow prior UI tree call.
    let held = lock.lock().unwrap();
    let cancel = Arc::new(AtomicBool::new(false));
    let cancel_bg = Arc::clone(&cancel);
    let plugin_bg = Arc::clone(&plugin);
    let mut m = Map::new();
    m.insert("text".to_string(), json!("never-send"));
    let task = tokio::spawn(async move {
        plugin_bg
            .execute_ocu_tool_cancellable("type_text", &m, Some(cancel_bg), None)
            .await
    });
    tokio::time::sleep(Duration::from_millis(30)).await;
    cancel.store(true, Ordering::Release);
    tokio::time::sleep(Duration::from_millis(30)).await;
    drop(held);

    let res = task.await.unwrap();
    assert!(!res.ok, "{res:?}");
    assert!(!dispatched.load(Ordering::Acquire), "queued type_text MUST NOT dispatch after cancel");
    assert!(hid_cmds.lock().unwrap().is_empty(), "queued cancel MUST NOT fall back to HID");
}

#[tokio::test]
async fn v4l2_hid_ch9329_fallback_routes_hid_reports_non_otg_msd_and_diagnostics() {
    use super::ch9329::{
        encode_frame, Ch9329Client, Ch9329Transport, CH9329_CMD_SEND_KB_GENERAL_DATA,
        CH9329_CMD_SEND_MS_ABS_DATA, CH9329_RESP_GET_INFO, CH9329_RESP_SEND_KB_GENERAL_DATA,
    };
    use super::driver::{KvmHidCommand, KvmInputAction, KvmMsdRequest};
    use super::v4l2_hid_driver::V4l2HidDriver;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct RecordingCh9329 {
        frames: Arc<StdMutex<Vec<Vec<u8>>>>,
        usb_connected: Arc<AtomicBool>,
        rx_queue: Arc<StdMutex<Vec<u8>>>,
    }
    impl Ch9329Transport for RecordingCh9329 {
        fn device_label(&self) -> String {
            "mock://ttyUSB-test".to_string()
        }
        fn write_frame(&mut self, frame: &[u8]) -> Result<(), KvmError> {
            self.frames.lock().unwrap().push(frame.to_vec());
            Ok(())
        }
        fn read_bytes(&mut self, buf: &mut [u8], _timeout: Duration) -> Result<usize, KvmError> {
            {
                let mut q = self.rx_queue.lock().unwrap();
                if !q.is_empty() {
                    let n = q.len().min(buf.len());
                    buf[..n].copy_from_slice(&q[..n]);
                    q.drain(..n);
                    return Ok(n);
                }
            }
            let connected = if self.usb_connected.load(Ordering::Acquire) { 0x01 } else { 0x00 };
            let resp = encode_frame(0x00, CH9329_RESP_GET_INFO, &[0x31, connected, 0x00]).unwrap();
            let n = resp.len().min(buf.len());
            buf[..n].copy_from_slice(&resp[..n]);
            Ok(n)
        }
        fn disconnect(&mut self) {}
    }

    let tmp = std::env::temp_dir().join(format!("imcodes-kvm-ch9329-{}", uuid::Uuid::new_v4()));
    let hidg = tmp.join("hidg");
    let gadget = tmp.join("gadget");
    let udc = tmp.join("udc");
    let usb_role = tmp.join("usb_role");
    let dev = tmp.join("dev");
    for d in [&hidg, &gadget, &udc, &usb_role, &dev] {
        std::fs::create_dir_all(d).unwrap();
    }

    let frames = Arc::new(StdMutex::new(Vec::<Vec<u8>>::new()));
    let usb_connected = Arc::new(AtomicBool::new(true));
    let rx_queue = Arc::new(StdMutex::new(Vec::<u8>::new()));
    let client = Ch9329Client::new(Box::new(RecordingCh9329 {
        frames: Arc::clone(&frames),
        usb_connected: Arc::clone(&usb_connected),
        rx_queue: Arc::clone(&rx_queue),
    }));
    let cfg = KvmConfig {
        driver: KVM_BACKEND_V4L2_HID.to_string(),
        video_device: Some(tmp.join("no-such-video").display().to_string()),
        auto_discover: false,
        ..KvmConfig::default()
    };
    let driver = V4l2HidDriver::new(cfg).with_sysfs_roots(hidg, gadget, udc, usb_role, dev);
    driver.set_ch9329_for_test(PathBuf::from("/dev/ttyUSB99-mock"), client);

    let probed = driver.probe().await;
    assert!(probed.available);
    assert_eq!(probed.backend.as_deref(), Some(KVM_BACKEND_V4L2_HID));
    assert!(probed.hid);
    assert!(!probed.msd);
    assert!(probed.msd_non_otg);
    let diag = probed.diagnostics.expect("expected diagnostics");
    assert_eq!(diag.hid.as_ref().and_then(|d| d.mode.as_deref()), Some("ch9329"));
    assert_eq!(
        diag.video.as_ref().and_then(|d| d.code.as_deref()),
        Some(KVM_ERROR_CAPTURE_DEVICE_NOT_FOUND)
    );
    assert_eq!(
        diag.msd.as_ref().and_then(|d| d.code.as_deref()),
        Some(KVM_ERROR_MSD_UNAVAILABLE_NON_OTG)
    );
    assert!(diag.hints.iter().any(|h| h == KVM_DIAG_HINT_CH9329_SERIAL_HID));
    assert!(diag.hints.iter().any(|h| h == KVM_DIAG_HINT_NON_OTG_MSD));
    assert!(diag.hints.iter().any(|h| h == KVM_DIAG_HINT_WRONG_PORT_OR_NO_CAPTURE));

    driver
        .send_hid(KvmHidCommand::MouseMoveAbs { x: 0, y: 0 })
        .await
        .unwrap();
    driver
        .send_hid(KvmHidCommand::Key {
            key: "Enter".to_string(),
            action: KvmInputAction::Click,
        })
        .await
        .unwrap();
    let msd_err = driver
        .msd(KvmMsdRequest {
            action: KVM_MSD_ACTION_STATUS.to_string(),
            image: None,
            url: None,
            mode: None,
        })
        .await
        .unwrap_err();
    assert_eq!(msd_err.code, KVM_ERROR_MSD_UNAVAILABLE_NON_OTG);

    let sent = frames.lock().unwrap();
    assert!(sent.iter().any(|f| f.get(3) == Some(&CH9329_CMD_SEND_MS_ABS_DATA)));
    assert!(sent.iter().any(|f| f.get(3) == Some(&CH9329_CMD_SEND_KB_GENERAL_DATA)));
    drop(sent);

    // Coalesced 0x82 ACK followed by 0x81 GET_INFO during re-probe must NOT falsely disconnect or drop held keys.
    driver
        .send_hid(KvmHidCommand::Key {
            key: "ControlLeft".to_string(),
            action: KvmInputAction::Pressed,
        })
        .await
        .unwrap();
    {
        let mut q = rx_queue.lock().unwrap();
        q.extend_from_slice(&encode_frame(0x00, CH9329_RESP_SEND_KB_GENERAL_DATA, &[0x00]).unwrap());
        q.extend_from_slice(&encode_frame(0x00, CH9329_RESP_GET_INFO, &[0x31, 0x01, 0x00]).unwrap());
    }
    let reprobed_ok = driver.probe().await;
    assert!(reprobed_ok.hid, "coalesced 0x82 ACK before 0x81 must keep CH9329 hid ready");
    frames.lock().unwrap().clear();
    driver
        .send_hid(KvmHidCommand::Key {
            key: "KeyC".to_string(),
            action: KvmInputAction::Pressed,
        })
        .await
        .unwrap();
    {
        let sent_after = frames.lock().unwrap();
        let kb = sent_after
            .iter()
            .find(|f| f.get(3) == Some(&CH9329_CMD_SEND_KB_GENERAL_DATA))
            .expect("expected keyboard report after re-probe");
        assert_eq!(kb[5], 0x01, "held LeftCtrl modifier must survive coalesced ACK re-probe");
        assert_eq!(kb[7], 0x06, "KeyC usage must be set alongside held LeftCtrl");
    }

    // Unplugging USB target flips probe to unavailable/warning instead of staying falsely ready!
    usb_connected.store(false, Ordering::Release);
    let disconnected_probe = driver.probe().await;
    assert!(!disconnected_probe.hid, "disconnected CH9329 must not stay ready");
    let disc_diag = disconnected_probe.diagnostics.unwrap();
    assert_eq!(
        disc_diag.hid.as_ref().map(|d| d.status.as_str()),
        Some(KVM_DIAG_STATUS_WARNING)
    );

    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn round2_auto_mode_selects_third_party_backends_preserves_kvmd_auth_and_legacy_wire_errors() {
    use super::driver::{
        KvmCapturedFrame, KvmDiagnostics, KvmDriver, KvmHidCommand, KvmMsdRequest,
        KvmProbeResult, KvmSubsystemDiagnostic,
    };
    use super::v4l2_hid_driver::{resolve_auto_probe_all, AutoBackendSelection};
    use futures_util::future::BoxFuture;

    struct StaticProbeDriver {
        id: &'static str,
        probe: KvmProbeResult,
    }
    impl KvmDriver for StaticProbeDriver {
        fn driver_id(&self) -> &'static str { self.id }
        fn backend_id(&self) -> String { self.id.to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            let p = self.probe.clone();
            Box::pin(async move { p })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            Box::pin(async { Err(KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "unused")) })
        }
        fn start_stream(&self, _tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>, _rx: watch::Receiver<bool>) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Err(KvmError::new(KVM_ERROR_KVM_UNAVAILABLE, "unused")) })
        }
        fn send_hid(&self, _cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    let down = |id: &'static str, code: &'static str| StaticProbeDriver {
        id,
        probe: KvmProbeResult {
            available: false,
            backend: Some(id.to_string()),
            diagnostic_error: Some(KvmError::new(code, "down")),
            ..Default::default()
        },
    };
    let up = |id: &'static str| StaticProbeDriver {
        id,
        probe: KvmProbeResult {
            available: true,
            backend: Some(id.to_string()),
            video_mjpeg: true,
            ..Default::default()
        },
    };

    // 1. KVMD wins when available
    let (sel, _) = resolve_auto_probe_all(&up("kvmd"), Some(&up("nanokvm")), Some(&up("jetkvm")), &up("v4l2_hid"), true).await;
    assert_eq!(sel, Some(AutoBackendSelection::Kvmd));

    // 2. KVMD auth_failed is NOT swallowed by third-party probes
    let (sel, res) = resolve_auto_probe_all(&down("kvmd", KVM_ERROR_AUTH_FAILED), Some(&up("nanokvm")), Some(&up("jetkvm")), &up("v4l2_hid"), true).await;
    assert_eq!(sel, None);
    assert_eq!(res.diagnostic_error.unwrap().code, KVM_ERROR_AUTH_FAILED);

    // 3. Auto selects NanoKVM when KVMD doesn't match
    let (sel, res) = resolve_auto_probe_all(&down("kvmd", KVM_ERROR_HTTP_ERROR), Some(&up("nanokvm")), Some(&up("jetkvm")), &down("v4l2_hid", KVM_ERROR_KVM_UNAVAILABLE), false).await;
    assert_eq!(sel, Some(AutoBackendSelection::NanoKvm));
    assert_eq!(res.backend.as_deref(), Some("nanokvm"));

    // 4. Auto selects JetKVM when neither KVMD nor NanoKVM matches
    let (sel, res) = resolve_auto_probe_all(&down("kvmd", KVM_ERROR_HTTP_ERROR), Some(&down("nanokvm", KVM_ERROR_HTTP_ERROR)), Some(&up("jetkvm")), &down("v4l2_hid", KVM_ERROR_KVM_UNAVAILABLE), false).await;
    assert_eq!(sel, Some(AutoBackendSelection::JetKvm));
    assert_eq!(res.backend.as_deref(), Some("jetkvm"));

    // 5. Auto preserves JetKVM positive auth_failed identification instead of generic kvmd error
    let (sel, res) = resolve_auto_probe_all(&down("kvmd", KVM_ERROR_HTTP_ERROR), Some(&down("nanokvm", KVM_ERROR_HTTP_ERROR)), Some(&down("jetkvm", KVM_ERROR_AUTH_FAILED)), &down("v4l2_hid", KVM_ERROR_KVM_UNAVAILABLE), false).await;
    assert_eq!(sel, None);
    assert_eq!(res.backend.as_deref(), Some("jetkvm"));
    assert_eq!(res.diagnostic_error.unwrap().code, KVM_ERROR_AUTH_FAILED);

    // 6. Auto falls back to local v4l2_hid when allowed and no URL configured
    let (sel, _) = resolve_auto_probe_all(&down("kvmd", KVM_ERROR_KVM_UNAVAILABLE), None, None, &up("v4l2_hid"), true).await;
    assert_eq!(sel, Some(AutoBackendSelection::V4l2Hid));

    // 7. Legacy wire error mapping keeps baseline-accepted top-level codes while preserving granular code in diagnostics
    for granular in [
        KVM_ERROR_NO_SIGNAL,
        KVM_ERROR_CAPTURE_DEVICE_NOT_FOUND,
        KVM_ERROR_BACKEND_UNREACHABLE,
        KVM_ERROR_WEBRTC_SESSION_REQUIRED,
    ] {
        let reply = build_state_error_reply(
            KVM_STREAM_STATE_UNAVAILABLE,
            vec![],
            KVM_BACKEND_V4L2_HID,
            Some("r1"),
            granular,
            "detail",
            None,
        );
        let top = reply["error"].as_str().unwrap();
        assert!(
            matches!(top, KVM_ERROR_KVM_UNAVAILABLE | KVM_ERROR_STREAMER_UNAVAILABLE),
            "unexpected legacy wire code for {granular}: {top}"
        );
        assert_eq!(reply["diagnostics"]["backend"]["code"], json!(granular));

        let err_reply = build_error_reply(KVM_MSG_MSD, &json!({"requestId":"r2"}), granular, "detail");
        assert!(matches!(
            err_reply["error"].as_str().unwrap(),
            KVM_ERROR_KVM_UNAVAILABLE | KVM_ERROR_STREAMER_UNAVAILABLE
        ));
    }

    // 8. Live KvmPlugin START success carries diagnostics and re-probe preserves streaming state!
    struct DynamicDiagDriver {
        available: Arc<std::sync::atomic::AtomicBool>,
        mode: Arc<StdMutex<&'static str>>,
    }
    impl KvmDriver for DynamicDiagDriver {
        fn driver_id(&self) -> &'static str { KVM_BACKEND_V4L2_HID }
        fn backend_id(&self) -> String { KVM_BACKEND_V4L2_HID.to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> BoxFuture<'_, KvmProbeResult> {
            let avail = self.available.load(std::sync::atomic::Ordering::Acquire);
            let mode = *self.mode.lock().unwrap();
            Box::pin(async move {
                KvmProbeResult {
                    available: avail,
                    backend: Some(KVM_BACKEND_V4L2_HID.to_string()),
                    video_mjpeg: avail,
                    video_h264: false,
                    hid: avail,
                    msd: false,
                    msd_non_otg: true,
                    atx: false,
                    diagnostic_error: (!avail).then(|| KvmError::new(KVM_ERROR_CAPTURE_DEVICE_NOT_FOUND, "missing")),
                    diagnostics: Some(KvmDiagnostics {
                        hid: Some(KvmSubsystemDiagnostic {
                            status: KVM_DIAG_STATUS_OK.to_string(),
                            mode: Some(mode.to_string()),
                            code: None,
                            detail: None,
                        }),
                        ..Default::default()
                    }),
                }
            })
        }
        fn snapshot(&self) -> BoxFuture<'_, Result<KvmCapturedFrame, KvmError>> {
            Box::pin(async { Ok(KvmCapturedFrame { jpeg_bytes: minimal_jpeg_with_dimensions(640, 480), width: Some(640), height: Some(480) }) })
        }
        fn start_stream(&self, tx: mpsc::Sender<Result<KvmCapturedFrame, KvmError>>, mut stop: watch::Receiver<bool>) -> BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async move {
                let _ = tx.send(Ok(KvmCapturedFrame { jpeg_bytes: minimal_jpeg_with_dimensions(640, 480), width: Some(640), height: Some(480) })).await;
                let _ = stop.changed().await;
                Ok(())
            })
        }
        fn send_hid(&self, _cmd: KvmHidCommand) -> BoxFuture<'_, Result<(), KvmError>> { Box::pin(async { Ok(()) }) }
        fn msd(&self, _req: KvmMsdRequest) -> BoxFuture<'_, Result<Value, KvmError>> { Box::pin(async { Err(KvmError::new(KVM_ERROR_MSD_UNAVAILABLE_NON_OTG, "no otg")) }) }
        fn atx(&self, _action: String) -> BoxFuture<'_, Result<Value, KvmError>> { Box::pin(async { Err(KvmError::new(KVM_ERROR_ATX_UNAVAILABLE, "no atx")) }) }
    }

    let avail = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let mode = Arc::new(StdMutex::new("hidg"));
    let plugin = Arc::new(KvmPlugin::from_driver(Arc::new(DynamicDiagDriver {
        available: Arc::clone(&avail),
        mode: Arc::clone(&mode),
    })));
    plugin.set_probe_interval_for_test(Duration::from_millis(80));
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    plugin.on_authenticated(out_tx.clone(), auth_rx.clone());
    // Consume initial idle state
    let init = timeout(Duration::from_secs(10), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(init["state"], json!(KVM_STREAM_STATE_IDLE));
    assert_eq!(init["diagnostics"]["hid"]["mode"], json!("hidg"));

    // Late-joining START success MUST include diagnostics + backend
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-late", "requestId": "req-late", "codec": "mjpeg" }),
        &out_tx,
        &auth_rx,
    );
    let started = timeout(Duration::from_secs(2), async {
        loop {
            let msg = out_rx.recv().await.unwrap();
            if msg.get("requestId") == Some(&json!("req-late")) {
                break msg;
            }
        }
    }).await.unwrap();
    assert_eq!(started["state"], json!(KVM_STREAM_STATE_STREAMING));
    assert_eq!(started["backend"], json!(KVM_BACKEND_V4L2_HID));
    assert_eq!(started["diagnostics"]["hid"]["mode"], json!("hidg"));

    // Changing diagnostics during re-probe pushes update preserving state=="streaming"!
    *mode.lock().unwrap() = "ch9329";
    let updated = timeout(Duration::from_secs(2), async {
        loop {
            let msg = out_rx.recv().await.unwrap();
            if msg.get("type") == Some(&json!(KVM_MSG_STATE))
                && msg["diagnostics"]["hid"]["mode"] == json!("ch9329")
            {
                break msg;
            }
        }
    }).await.unwrap();
    assert_eq!(updated["state"], json!(KVM_STREAM_STATE_STREAMING));

    // Becoming unavailable emits unavailable with legacy-safe top-level error + granular diagnostic
    avail.store(false, std::sync::atomic::Ordering::Release);
    let unavail = timeout(Duration::from_secs(2), async {
        loop {
            let msg = out_rx.recv().await.unwrap();
            if msg.get("type") == Some(&json!(KVM_MSG_STATE))
                && msg["state"] == json!(KVM_STREAM_STATE_UNAVAILABLE)
            {
                break msg;
            }
        }
    }).await.unwrap();
    assert_eq!(unavail["error"], json!(KVM_ERROR_KVM_UNAVAILABLE));
    assert_eq!(unavail["diagnostics"]["backend"]["code"], json!(KVM_ERROR_CAPTURE_DEVICE_NOT_FOUND));

    // probe_capabilities stores latest diagnostics on KvmVideoController, and emit_video_streaming_state includes them.
    let stored_diag = plugin.video.latest_diagnostics_for_test();
    assert_eq!(
        stored_diag.as_ref().and_then(|d| d.hid.as_ref()).and_then(|h| h.mode.as_deref()),
        Some("ch9329")
    );
    let (diag_tx, mut diag_rx) = mpsc::unbounded_channel();
    let (diag_auth_tx, diag_auth_rx) = watch::channel(true);
    let plan = super::encoder::EncoderPlan {
        codec: super::encoder::KvmVideoCodec::Mjpeg,
        backend: super::encoder::KvmEncoderBackend::MjpegPassthrough,
        performance_tier: super::encoder::KvmPerformanceTier::Standard,
        fps: 10,
        max_width: 1280,
        max_height: 720,
        max_bitrate_kbps: 0,
        threads: None,
        vaapi_device: None,
        v4l2_m2m_device: None,
        hw_mjpeg_decoder: None,
    };
    super::video::emit_video_streaming_state(
        &diag_auth_rx,
        &diag_tx,
        &[KVM_CAPABILITY_AIKVM.to_string(), KVM_CAPABILITY_VIDEO_MJPEG.to_string()],
        KVM_BACKEND_V4L2_HID,
        1,
        10,
        &plan,
        Some("fps step-down"),
        stored_diag.as_ref(),
    );
    drop(diag_auth_tx);
    let emitted = diag_rx.recv().await.expect("expected emitted streaming state");
    assert_eq!(emitted["state"], json!(KVM_STREAM_STATE_STREAMING));
    assert_eq!(emitted["message"], json!("fps step-down"));
    assert_eq!(emitted["diagnostics"]["hid"]["mode"], json!("ch9329"));

    plugin.on_disconnected().await;
}

#[test]
fn system_probe_cache_ttl_uses_shorter_negative_retry_window() {
    use super::encoder::{
        system_probe_cache_ttl, FfmpegCapabilities, KvmEncoderBackend,
        SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
    };

    let neg = FfmpegCapabilities::default();
    let pos = FfmpegCapabilities {
        ffmpeg_bin: None,
        selected_h264: Some(KvmEncoderBackend::NativeV4l2m2m),
        available_h264_encoders: vec![KvmEncoderBackend::NativeV4l2m2m],
        vaapi_device: None,
        v4l2_m2m_device: Some("/dev/video0".to_string()),
        hw_mjpeg_decoders: Vec::new(),
    };
    let neg_ttl = system_probe_cache_ttl(&neg);
    let pos_ttl = system_probe_cache_ttl(&pos);
    assert_eq!(neg_ttl, SYSTEM_PROBE_NEGATIVE_CACHE_TTL);
    assert!(
        neg_ttl < pos_ttl,
        "negative probe cache TTL ({neg_ttl:?}) must be shorter than positive TTL ({pos_ttl:?})"
    );
    assert_eq!(pos_ttl, Duration::from_secs(30 * 60));
}

#[cfg(unix)]
#[tokio::test]
async fn video_controller_reprobes_h264_after_negative_cooldown_and_recovers() {
    use super::encoder::{DeviceProbeEnv, KvmEncoderOptions};
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-reprobe-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let mock_ffmpeg = dir.join("mock-ffmpeg");
    let count_file = dir.join("count.txt");
    let script = format!(
        r#"#!/usr/bin/env python3
import os, sys, time
count_path = {count_path:?}
args = sys.argv[1:]
if "-encoders" in args:
    c = int(open(count_path).read().strip()) if os.path.exists(count_path) else 0
    c += 1
    with open(count_path, "w") as f:
        f.write(str(c))
    if c == 1:
        sys.exit(1)
    sys.stdout.write("Encoders:\n V..... libx264              libx264\n")
    sys.exit(0)
if "-decoders" in args or "-hwaccels" in args:
    sys.exit(0)
if "libx264" in args:
    sys.stdin.buffer.read(128 * 128 * 3 // 2)
    def flv_tag(body):
        sz = len(body)
        return bytes([9, (sz >> 16) & 0xff, (sz >> 8) & 0xff, sz & 0xff, 0, 0, 0, 0, 0, 0, 0]) + body + (11 + sz).to_bytes(4, "big")
    flv_hdr = b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00"
    seq0 = bytes([0x17, 0x00, 0x00, 0x00, 0x00])
    tag1 = bytes([0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 1, 0x67, 0x42, 0xC0, 0x1F, 0, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80, 0, 0, 0, 1, 0x65, 0x88, 0x84])
    sys.stdout.buffer.write(flv_hdr + flv_tag(seq0) + flv_tag(tag1))
    sys.stdout.buffer.flush()
    time.sleep(5)
"#,
        count_path = count_file.to_string_lossy().to_string()
    );
    std::fs::write(&mock_ffmpeg, script).unwrap();
    std::fs::set_permissions(&mock_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    let driver = create_kvm_driver(KvmConfig::default());
    let controller = KvmVideoController::new_with_controllers_and_encoder(
        driver,
        Arc::new(AtomicU64::new(0)),
        Arc::new(AtomicU64::new(0)),
        None,
        KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    );
    controller.set_probe_env_for_test(DeviceProbeEnv::default());
    controller.set_negative_reprobe_cooldown_for_test(Duration::from_millis(120));

    // First probe fails transiently: negative cooldown suppresses immediate spin-probing.
    assert!(!controller.probe_h264_available().await);
    assert!(controller.is_h264_probed());
    assert!(!controller.probe_h264_available().await);
    assert_eq!(std::fs::read_to_string(&count_file).unwrap().trim(), "1");

    // Once cooldown expires, probe automatically retries and recovers H.264, latching positive.
    tokio::time::sleep(Duration::from_millis(160)).await;
    assert!(!controller.is_h264_probed());
    assert!(controller.probe_h264_available().await);
    assert!(controller.is_h264_probed());
    assert!(controller.cached_h264_available());
    assert_eq!(std::fs::read_to_string(&count_file).unwrap().trim(), "2");

    // Positive result stays cached without spawning another probe.
    assert!(controller.probe_h264_available().await);
    assert_eq!(std::fs::read_to_string(&count_file).unwrap().trim(), "2");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn system_probe_cache_skips_reprobe_while_hw_h264_active_and_releases_on_guard_drop() {
    use super::encoder::{
        probe_system_ffmpeg_cached_with, ActiveHwH264SessionGuard, FfmpegCapabilities,
        HostSystemProbeCache, KvmEncoderBackend, SYSTEM_PROBE_CACHE_TTL,
        SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Mutex;

    let cache = Mutex::new(HostSystemProbeCache::default());
    let counter = Arc::new(AtomicUsize::new(0));
    let probes = Arc::new(AtomicUsize::new(0));

    let pos_caps = FfmpegCapabilities {
        ffmpeg_bin: None,
        selected_h264: Some(KvmEncoderBackend::NativeV4l2m2m),
        available_h264_encoders: vec![KvmEncoderBackend::NativeV4l2m2m],
        vaapi_device: None,
        v4l2_m2m_device: Some("/dev/video0".to_string()),
        hw_mjpeg_decoders: Vec::new(),
    };

    // Cold probe with explicit ffmpeg_path populates shared native positive entry.
    let probes_c = Arc::clone(&probes);
    let pos_c = pos_caps.clone();
    let counter_c = Arc::clone(&counter);
    let first = probe_system_ffmpeg_cached_with(
        &cache,
        Some("/opt/ffmpeg-a"),
        SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
        || counter_c.load(Ordering::Acquire),
        || async move {
            probes_c.fetch_add(1, Ordering::AcqRel);
            pos_c
        },
    )
    .await;
    assert_eq!(first.selected_h264, Some(KvmEncoderBackend::NativeV4l2m2m));
    assert_eq!(first.vaapi_device, None);
    assert_eq!(probes.load(Ordering::Acquire), 1);

    // Expire native cache past 30m TTL while an active hardware H.264 session holds a guard.
    // Explicit ffmpeg_path (/opt/ffmpeg-a, /opt/ffmpeg-b) AND None must ALL reuse cached native
    // without re-opening /dev/video* or running ffmpeg.
    let guard1 = ActiveHwH264SessionGuard::acquire_on(Arc::clone(&counter));
    assert_eq!(counter.load(Ordering::Acquire), 1);
    {
        let mut g = cache.lock().await;
        if let Some((ref mut at, _)) = g.native {
            *at = std::time::Instant::now() - SYSTEM_PROBE_CACHE_TTL - Duration::from_secs(60);
        }
        g.by_ffmpeg_path.clear();
    }
    for path in [Some("/opt/ffmpeg-a"), Some("/opt/ffmpeg-b"), None] {
        let probes_c = Arc::clone(&probes);
        let counter_c = Arc::clone(&counter);
        let cached_during_active = probe_system_ffmpeg_cached_with(
            &cache,
            path,
            SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
            || counter_c.load(Ordering::Acquire),
            || async move {
                probes_c.fetch_add(1, Ordering::AcqRel);
                FfmpegCapabilities::default()
            },
        )
        .await;
        assert_eq!(
            cached_during_active.selected_h264,
            Some(KvmEncoderBackend::NativeV4l2m2m),
            "active HW H.264 session must preserve native positive cache for ffmpeg_path={path:?}"
        );
        assert_eq!(probes.load(Ordering::Acquire), 1);
    }

    // Panic while holding a second guard must still decrement count cleanly on unwind.
    let counter_panic = Arc::clone(&counter);
    let panic_res = std::panic::catch_unwind(move || {
        let _guard2 = ActiveHwH264SessionGuard::acquire_on(counter_panic);
        panic!("simulated encoder panic");
    });
    assert!(panic_res.is_err());
    assert_eq!(counter.load(Ordering::Acquire), 1);

    // Concurrent native session start DURING an in-flight probe returning EBUSY/None must NOT
    // overwrite the cached native capability or pollute the path slot.
    drop(guard1);
    assert_eq!(counter.load(Ordering::Acquire), 0);
    let probes_c = Arc::clone(&probes);
    let counter_c = Arc::clone(&counter);
    let counter_during = Arc::clone(&counter);
    let race_res = probe_system_ffmpeg_cached_with(
        &cache,
        Some("/opt/ffmpeg-a"),
        SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
        || counter_c.load(Ordering::Acquire),
        || async move {
            probes_c.fetch_add(1, Ordering::AcqRel);
            // Simulate a native session acquiring the device while the probe was running.
            counter_during.fetch_add(1, Ordering::AcqRel);
            FfmpegCapabilities::default()
        },
    )
    .await;
    assert_eq!(race_res.selected_h264, Some(KvmEncoderBackend::NativeV4l2m2m));
    assert_eq!(probes.load(Ordering::Acquire), 2);
    assert!(cache.lock().await.by_ffmpeg_path.is_empty());
    counter.store(0, Ordering::Release);

    // Dropping the last guard with no native device falls back per explicit ffmpeg_path with
    // isolated cache slots for different executables.
    let fallback_cache = Mutex::new(HostSystemProbeCache::default());
    let fb_probes = Arc::new(AtomicUsize::new(0));
    let mk_sw = |bin: &str| FfmpegCapabilities {
        ffmpeg_bin: Some(bin.to_string()),
        selected_h264: Some(KvmEncoderBackend::FfmpegLibx264),
        available_h264_encoders: vec![KvmEncoderBackend::FfmpegLibx264],
        ..Default::default()
    };
    let p1 = Arc::clone(&fb_probes);
    let r_a1 = probe_system_ffmpeg_cached_with(
        &fallback_cache,
        Some("/opt/ffmpeg-a"),
        SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
        || 0,
        || async move {
            p1.fetch_add(1, Ordering::AcqRel);
            mk_sw("/opt/ffmpeg-a")
        },
    )
    .await;
    let p2 = Arc::clone(&fb_probes);
    let r_b1 = probe_system_ffmpeg_cached_with(
        &fallback_cache,
        Some("/opt/ffmpeg-b"),
        SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
        || 0,
        || async move {
            p2.fetch_add(1, Ordering::AcqRel);
            mk_sw("/opt/ffmpeg-b")
        },
    )
    .await;
    let p3 = Arc::clone(&fb_probes);
    let r_a2 = probe_system_ffmpeg_cached_with(
        &fallback_cache,
        Some("/opt/ffmpeg-a"),
        SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
        || 0,
        || async move {
            p3.fetch_add(1, Ordering::AcqRel);
            mk_sw("/opt/ffmpeg-WRONG")
        },
    )
    .await;
    assert_eq!(r_a1.ffmpeg_bin.as_deref(), Some("/opt/ffmpeg-a"));
    assert_eq!(r_b1.ffmpeg_bin.as_deref(), Some("/opt/ffmpeg-b"));
    assert_eq!(r_a2.ffmpeg_bin.as_deref(), Some("/opt/ffmpeg-a"));
    assert_eq!(fb_probes.load(Ordering::Acquire), 2);

    // Negative cache still uses short TTL (10s) and refreshes once elapsed.
    let mut neg_inner = HostSystemProbeCache::default();
    neg_inner.default_entry = Some((
        std::time::Instant::now() - SYSTEM_PROBE_NEGATIVE_CACHE_TTL - Duration::from_secs(1),
        FfmpegCapabilities::default(),
    ));
    let neg_cache = Mutex::new(neg_inner);
    let neg_probes = Arc::new(AtomicUsize::new(0));
    let neg_probes_c = Arc::clone(&neg_probes);
    let recovered = probe_system_ffmpeg_cached_with(
        &neg_cache,
        None,
        SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
        || 0,
        || async move {
            neg_probes_c.fetch_add(1, Ordering::AcqRel);
            pos_caps
        },
    )
    .await;
    assert_eq!(recovered.selected_h264, Some(KvmEncoderBackend::NativeV4l2m2m));
    assert_eq!(neg_probes.load(Ordering::Acquire), 1);
}

#[tokio::test]
async fn slow_custom_ffmpeg_probe_does_not_block_default_or_other_path_and_preserves_native_cache() {
    use super::encoder::{
        probe_system_ffmpeg_cached_with, ActiveHwH264SessionGuard, FfmpegCapabilities,
        HostSystemProbeCache, KvmEncoderBackend, SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::{oneshot, Mutex};

    let cache = Arc::new(Mutex::new(HostSystemProbeCache::default()));
    let active_hw = Arc::new(AtomicUsize::new(0));
    let (slow_entered_tx, slow_entered_rx) = oneshot::channel::<()>();
    let (slow_release_tx, slow_release_rx) = oneshot::channel::<()>();

    let slow_caps = FfmpegCapabilities {
        ffmpeg_bin: Some("/tmp/slow-mock-ffmpeg".to_string()),
        selected_h264: Some(KvmEncoderBackend::FfmpegLibx264),
        available_h264_encoders: vec![KvmEncoderBackend::FfmpegLibx264],
        ..Default::default()
    };
    let other_caps = FfmpegCapabilities {
        ffmpeg_bin: Some("/tmp/other-fast-ffmpeg".to_string()),
        selected_h264: Some(KvmEncoderBackend::FfmpegLibx264),
        available_h264_encoders: vec![KvmEncoderBackend::FfmpegLibx264],
        ..Default::default()
    };
    let native_caps = FfmpegCapabilities {
        ffmpeg_bin: None,
        selected_h264: Some(KvmEncoderBackend::NativeV4l2m2m),
        available_h264_encoders: vec![KvmEncoderBackend::NativeV4l2m2m],
        v4l2_m2m_device: Some("/dev/video0".to_string()),
        ..Default::default()
    };

    // Task A: slow explicit `ffmpeg_path: Some(...)` blocks on barrier inside probe_fn.
    let cache_a = Arc::clone(&cache);
    let active_a = Arc::clone(&active_hw);
    let slow_caps_a = slow_caps.clone();
    let task_a = tokio::spawn(async move {
        probe_system_ffmpeg_cached_with(
            &cache_a,
            Some("/tmp/slow-mock-ffmpeg"),
            SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
            || active_a.load(Ordering::Acquire),
            || async move {
                let _ = slow_entered_tx.send(());
                let _ = slow_release_rx.await;
                slow_caps_a
            },
        )
        .await
    });

    timeout(Duration::from_secs(2), slow_entered_rx)
        .await
        .expect("task A did not enter slow probe_fn")
        .expect("slow_entered_tx dropped");

    // Task C: different explicit `ffmpeg_path: Some(...)` must finish immediately while Task A is blocked.
    let other_res = timeout(
        Duration::from_millis(500),
        probe_system_ffmpeg_cached_with(
            &cache,
            Some("/tmp/other-fast-ffmpeg"),
            SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
            || active_hw.load(Ordering::Acquire),
            || async { other_caps.clone() },
        ),
    )
    .await
    .expect("other explicit ffmpeg_path probe was blocked by slow custom probe");
    assert_eq!(other_res.ffmpeg_bin.as_deref(), Some("/tmp/other-fast-ffmpeg"));

    // Task B: default `ffmpeg_path: None` must finish immediately while Task A is blocked.
    let default_res = timeout(
        Duration::from_millis(500),
        probe_system_ffmpeg_cached_with(
            &cache,
            None,
            SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
            || active_hw.load(Ordering::Acquire),
            || async { native_caps.clone() },
        ),
    )
    .await
    .expect("default ffmpeg_path: None probe was blocked by slow custom probe");
    assert_eq!(default_res.selected_h264, Some(KvmEncoderBackend::NativeV4l2m2m));

    // Subsequent explicit `ffmpeg_path` immediately hits the shared fresh NativeV4l2m2m cache.
    let shared_hit_probes = Arc::new(AtomicUsize::new(0));
    let shared_hit_probes_c = Arc::clone(&shared_hit_probes);
    let shared_hit = probe_system_ffmpeg_cached_with(
        &cache,
        Some("/tmp/never-called-ffmpeg"),
        SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
        || active_hw.load(Ordering::Acquire),
        || async move {
            shared_hit_probes_c.fetch_add(1, Ordering::AcqRel);
            FfmpegCapabilities::default()
        },
    )
    .await;
    assert_eq!(shared_hit.selected_h264, Some(KvmEncoderBackend::NativeV4l2m2m));
    assert_eq!(shared_hit_probes.load(Ordering::Acquire), 0);

    // Activate a native HW session before releasing Task A: Task A's non-native writeback MUST
    // return the cached native capability and NOT pollute `/tmp/slow-mock-ffmpeg` or overwrite `native`.
    let hw_guard = ActiveHwH264SessionGuard::acquire_on(Arc::clone(&active_hw));
    let _ = slow_release_tx.send(());
    let task_a_res = timeout(Duration::from_secs(2), task_a)
        .await
        .expect("task A did not complete after barrier release")
        .expect("task A panicked");
    assert_eq!(task_a_res.selected_h264, Some(KvmEncoderBackend::NativeV4l2m2m));
    {
        let g = cache.lock().await;
        assert_eq!(
            g.native.as_ref().and_then(|(_, c)| c.selected_h264),
            Some(KvmEncoderBackend::NativeV4l2m2m)
        );
        assert!(!g.by_ffmpeg_path.contains_key("/tmp/slow-mock-ffmpeg"));
    }
    drop(hw_guard);

    // Without an active HW session, a slow non-native explicit probe writes its own slot while
    // preserving the existing fresh `cache.native` entry.
    let (slow2_entered_tx, slow2_entered_rx) = oneshot::channel::<()>();
    let (slow2_release_tx, slow2_release_rx) = oneshot::channel::<()>();
    let cache_a2 = Arc::clone(&cache);
    let active_a2 = Arc::clone(&active_hw);
    {
        let mut g = cache_a2.lock().await;
        g.native = Some((
            std::time::Instant::now() - super::encoder::SYSTEM_PROBE_CACHE_TTL - Duration::from_secs(5),
            native_caps.clone(),
        ));
    }

    let task_a2 = tokio::spawn(async move {
        probe_system_ffmpeg_cached_with(
            &cache_a2,
            Some("/tmp/slow-mock-ffmpeg-2"),
            SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
            || active_a2.load(Ordering::Acquire),
            || async move {
                let _ = slow2_entered_tx.send(());
                let _ = slow2_release_rx.await;
                slow_caps
            },
        )
        .await
    });
    timeout(Duration::from_secs(2), slow2_entered_rx)
        .await
        .expect("task A2 did not enter slow probe_fn")
        .expect("slow2_entered_tx dropped");
    // Refresh `native` concurrently while task A2 is in flight.
    {
        let mut g = cache.lock().await;
        g.native = Some((std::time::Instant::now(), native_caps.clone()));
    }
    let _ = slow2_release_tx.send(());
    let task_a2_res = timeout(Duration::from_secs(2), task_a2)
        .await
        .expect("task A2 did not finish")
        .expect("task A2 panicked");
    assert_eq!(task_a2_res.ffmpeg_bin.as_deref(), Some("/tmp/slow-mock-ffmpeg"));
    {
        let g = cache.lock().await;
        assert_eq!(
            g.native.as_ref().and_then(|(_, c)| c.selected_h264),
            Some(KvmEncoderBackend::NativeV4l2m2m)
        );
        assert_eq!(
            g.by_ffmpeg_path
                .get("/tmp/slow-mock-ffmpeg-2")
                .and_then(|(_, c)| c.ffmpeg_bin.as_deref()),
            Some("/tmp/slow-mock-ffmpeg")
        );
    }
}

#[tokio::test]
async fn concurrent_default_probes_deduplicate_and_cancel_leaves_cache_unlocked() {
    use super::encoder::{
        probe_system_ffmpeg_cached_with, FfmpegCapabilities, HostSystemProbeCache,
        KvmEncoderBackend, SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::{oneshot, Mutex};

    let cache = Arc::new(Mutex::new(HostSystemProbeCache::default()));
    let probe_calls = Arc::new(AtomicUsize::new(0));
    let (entered_tx, entered_rx) = oneshot::channel::<()>();
    let (release_tx, release_rx) = oneshot::channel::<()>();
    let native_caps = FfmpegCapabilities {
        ffmpeg_bin: None,
        selected_h264: Some(KvmEncoderBackend::NativeV4l2m2m),
        available_h264_encoders: vec![KvmEncoderBackend::NativeV4l2m2m],
        v4l2_m2m_device: Some("/dev/video0".to_string()),
        ..Default::default()
    };

    let c1 = Arc::clone(&cache);
    let p1 = Arc::clone(&probe_calls);
    let n1 = native_caps.clone();
    let t1 = tokio::spawn(async move {
        probe_system_ffmpeg_cached_with(
            &c1,
            None,
            SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
            || 0,
            || async move {
                p1.fetch_add(1, Ordering::AcqRel);
                let _ = entered_tx.send(());
                let _ = release_rx.await;
                n1
            },
        )
        .await
    });

    timeout(Duration::from_secs(2), entered_rx)
        .await
        .expect("first default probe did not start")
        .expect("entered_tx dropped");

    let c2 = Arc::clone(&cache);
    let p2 = Arc::clone(&probe_calls);
    let n2 = native_caps.clone();
    let t2 = tokio::spawn(async move {
        probe_system_ffmpeg_cached_with(
            &c2,
            None,
            SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
            || 0,
            || async move {
                p2.fetch_add(1, Ordering::AcqRel);
                n2
            },
        )
        .await
    });

    // Yield so t2 parks on default_probe_flight before t1 completes.
    tokio::time::sleep(Duration::from_millis(25)).await;
    let _ = release_tx.send(());
    let (r1, r2) = timeout(Duration::from_secs(2), async {
        (t1.await.expect("t1 panic"), t2.await.expect("t2 panic"))
    })
    .await
    .expect("concurrent default probes did not finish");
    assert_eq!(r1.selected_h264, Some(KvmEncoderBackend::NativeV4l2m2m));
    assert_eq!(r2.selected_h264, Some(KvmEncoderBackend::NativeV4l2m2m));
    assert_eq!(
        probe_calls.load(Ordering::Acquire),
        1,
        "concurrent cold default probes must deduplicate via default_probe_flight"
    );

    // Dropping/aborting an in-flight probe must leave both `cache` and `default_probe_flight` unlocked.
    let cancel_cache = Arc::new(Mutex::new(HostSystemProbeCache::default()));
    let (cancel_entered_tx, cancel_entered_rx) = oneshot::channel::<()>();
    let cc = Arc::clone(&cancel_cache);
    let aborted_task = tokio::spawn(async move {
        probe_system_ffmpeg_cached_with(
            &cc,
            None,
            SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
            || 0,
            || async move {
                let _ = cancel_entered_tx.send(());
                std::future::pending::<FfmpegCapabilities>().await
            },
        )
        .await
    });
    timeout(Duration::from_secs(2), cancel_entered_rx)
        .await
        .expect("cancelled probe did not enter probe_fn")
        .expect("cancel_entered_tx dropped");
    aborted_task.abort();
    let _ = aborted_task.await;

    let after_cancel = timeout(
        Duration::from_millis(500),
        probe_system_ffmpeg_cached_with(
            &cancel_cache,
            None,
            SYSTEM_PROBE_NEGATIVE_CACHE_TTL,
            || 0,
            || async { native_caps },
        ),
    )
    .await
    .expect("probe after cancel was deadlocked");
    assert_eq!(after_cancel.selected_h264, Some(KvmEncoderBackend::NativeV4l2m2m));
}

#[cfg(unix)]
#[tokio::test]
async fn probe_ffmpeg_capabilities_short_circuits_with_zero_ffmpeg_calls_when_native_v4l2m2m_succeeds() {
    use super::encoder::{
        probe_ffmpeg_capabilities_with_native_result, DeviceProbeEnv, KvmEncoderBackend,
        KvmEncoderOptions,
    };
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-native-shortcircuit-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let calls_log = dir.join("ffmpeg_calls.log");
    let spy_ffmpeg = dir.join("spy-ffmpeg");
    let script = format!(
        r#"#!/bin/sh
echo "$*" >> "{log}"
case "$*" in
  *"-encoders"*)
    printf 'Encoders:\n V..... libx264 libx264\n'
    exit 0
    ;;
  *"-decoders"*|*"-hwaccels"*)
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
"#,
        log = calls_log.display()
    );
    std::fs::write(&spy_ffmpeg, script).unwrap();
    std::fs::set_permissions(&spy_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    let opts = KvmEncoderOptions {
        ffmpeg_path: Some(spy_ffmpeg.to_string_lossy().to_string()),
        allow_constrained_1080p: false,
    };
    let env = DeviceProbeEnv {
        v4l2_nodes: vec![std::path::PathBuf::from("/dev/video0")],
        vaapi_render_nodes: vec![std::path::PathBuf::from("/dev/dri/renderD128")],
        is_macos: false,
    };

    // Native V4L2 M2M succeeded -> must return immediately with zero ffmpeg invocations
    // and vaapi_device=None, even when explicit ffmpeg_path and VAAPI nodes are present.
    let native_caps = probe_ffmpeg_capabilities_with_native_result(
        &opts,
        &env,
        Some("/dev/video0".to_string()),
    )
    .await;
    assert_eq!(native_caps.selected_h264, Some(KvmEncoderBackend::NativeV4l2m2m));
    assert_eq!(
        native_caps.available_h264_encoders,
        vec![KvmEncoderBackend::NativeV4l2m2m]
    );
    assert_eq!(native_caps.v4l2_m2m_device.as_deref(), Some("/dev/video0"));
    assert_eq!(native_caps.vaapi_device, None);
    assert!(native_caps.ffmpeg_bin.is_none());
    assert!(
        !calls_log.exists(),
        "ffmpeg must never be invoked when NativeV4l2m2m probe succeeds"
    );

    // Without Native V4L2 M2M -> falls back to probing ffmpeg as before.
    let fallback_caps = probe_ffmpeg_capabilities_with_native_result(&opts, &env, None).await;
    assert_eq!(
        fallback_caps.ffmpeg_bin.as_deref(),
        Some(spy_ffmpeg.to_string_lossy().as_ref())
    );
    assert!(calls_log.exists(), "ffmpeg must be probed when NativeV4l2m2m is absent");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn encoder_admission_and_forward_progress_prevent_false_stall_while_catching_true_hang() {
    use super::encoder::{
        compute_progress_stall_deadline, compute_progress_stall_elapsed, EncoderProgressState,
        MAX_IN_FLIGHT_ENCODE_FRAMES,
    };
    use super::video::{
        compute_encoder_stall_limit, evaluate_encoder_admission, EncoderAdmissionDecision,
    };

    struct StubNative {
        emitted: bool,
    }
    impl EncoderProgressState for StubNative {
        fn has_emitted_au(&self) -> bool {
            self.emitted
        }
        fn in_flight_count(&self) -> usize {
            3
        }
        fn is_native_v4l2m2m(&self) -> bool {
            true
        }
    }

    // Native V4L2 M2M gets 3.5s cold-start grace and 3.0s steady floor (vs 1.5s for FFmpeg).
    assert_eq!(
        compute_encoder_stall_limit(Duration::from_millis(100), Some(&StubNative { emitted: false })),
        Duration::from_millis(3_500)
    );
    assert_eq!(
        compute_encoder_stall_limit(Duration::from_millis(100), Some(&StubNative { emitted: true })),
        Duration::from_millis(3_000)
    );

    // Admission: Native backpressure defers instead of stalling when forward progress is healthy.
    let limit = Duration::from_millis(3_000);
    assert_eq!(
        evaluate_encoder_admission(2, Some(3), true, Some(Duration::from_millis(400)), limit),
        EncoderAdmissionDecision::Feed
    );
    assert_eq!(
        evaluate_encoder_admission(3, Some(3), true, Some(Duration::from_millis(400)), limit),
        EncoderAdmissionDecision::DeferForBackpressure
    );
    // True hang (> stall_limit) still trips even under backpressure.
    assert_eq!(
        evaluate_encoder_admission(3, Some(3), true, Some(Duration::from_millis(3_100)), limit),
        EncoderAdmissionDecision::TripStall
    );
    // FFmpeg cold start (no AU emitted yet): preserves 16-frame swallow watchdog.
    assert_eq!(
        evaluate_encoder_admission(
            MAX_IN_FLIGHT_ENCODE_FRAMES,
            None,
            false,
            Some(Duration::from_millis(500)),
            Duration::from_millis(1_500)
        ),
        EncoderAdmissionDecision::TripStall
    );
    // FFmpeg steady streaming with recent AU progress: defers at 16 in-flight instead of tripping.
    assert_eq!(
        evaluate_encoder_admission(
            MAX_IN_FLIGHT_ENCODE_FRAMES,
            None,
            true,
            Some(Duration::from_millis(400)),
            Duration::from_millis(1_500)
        ),
        EncoderAdmissionDecision::DeferForBackpressure
    );
    // FFmpeg steady streaming that stops emitting AUs (> stall_limit): still trips to MJPEG.
    assert_eq!(
        evaluate_encoder_admission(
            MAX_IN_FLIGHT_ENCODE_FRAMES,
            None,
            true,
            Some(Duration::from_millis(1_600)),
            Duration::from_millis(1_500)
        ),
        EncoderAdmissionDecision::TripStall
    );

    // Forward-progress elapsed/deadline calculations.
    let base = std::time::Instant::now();
    // Cold start (no AU emitted yet): uses oldest in-flight frame.
    let oldest = base;
    let now = base + Duration::from_millis(2_000);
    assert_eq!(
        compute_progress_stall_elapsed(Some(oldest), None, now),
        Some(Duration::from_millis(2_000))
    );
    // Steady pipeline: oldest frame is 2500ms old, but AU arrived 200ms ago -> no false stall.
    let recent_au = base + Duration::from_millis(2_300);
    let now_steady = base + Duration::from_millis(2_500);
    assert_eq!(
        compute_progress_stall_elapsed(Some(oldest), Some(recent_au), now_steady),
        Some(Duration::from_millis(200))
    );
    assert_eq!(
        compute_progress_stall_deadline(Some(oldest), Some(recent_au), limit),
        Some(tokio::time::Instant::from_std(recent_au + limit))
    );
    // Idle-then-burst: stale last_au older than oldest in-flight frame must NOT mask a hang.
    let stale_au = base;
    let burst_oldest = base + Duration::from_millis(10_000);
    let now_hung = base + Duration::from_millis(13_500);
    assert_eq!(
        compute_progress_stall_elapsed(Some(burst_oldest), Some(stale_au), now_hung),
        Some(Duration::from_millis(3_500))
    );
    assert_eq!(
        compute_progress_stall_deadline(Some(burst_oldest), Some(stale_au), limit),
        Some(tokio::time::Instant::from_std(burst_oldest + limit))
    );
}

#[test]
fn overload_monitor_hw_and_explicit_h264_step_down_to_1fps_without_tripping_and_ignore_idle_fps() {
    use super::encoder::{OverloadDecision, OverloadMonitor};

    // Hardware H.264: steps all the way down 15 -> 7 -> 5 -> 2 -> 1 and stays on H.264.
    let mut hw = OverloadMonitor::with_policy(15, false, false);
    for expected_fps in [7u64, 5, 2, 1] {
        assert_eq!(hw.record_encode_duration(Duration::from_millis(1_500)), OverloadDecision::Ok);
        assert_eq!(hw.record_encode_duration(Duration::from_millis(1_500)), OverloadDecision::Ok);
        let d = hw.record_encode_duration(Duration::from_millis(1_500));
        assert!(
            matches!(d, OverloadDecision::StepDown { new_fps, .. } if new_fps == expected_fps),
            "expected step down to {expected_fps}, got {d:?}"
        );
    }
    // Further slow encodes and sustained low memory at 1 fps keep H.264 without tripping.
    assert_eq!(hw.record_encode_duration(Duration::from_millis(5_000)), OverloadDecision::Ok);
    assert_eq!(hw.record_encode_duration(Duration::from_millis(5_000)), OverloadDecision::Ok);
    assert_eq!(hw.record_encode_duration(Duration::from_millis(5_000)), OverloadDecision::Ok);
    assert_eq!(hw.record_mem_available(Some(80)), OverloadDecision::Ok);
    assert_eq!(hw.record_mem_available(Some(80)), OverloadDecision::Ok);
    assert_eq!(hw.current_fps(), 1);

    // Software + explicit H.264: slow encodes step down to 1 fps without tripping,
    // while sustained low memory still trips for OOM safety.
    let mut sw_explicit = OverloadMonitor::with_policy(2, false, true);
    assert_eq!(
        sw_explicit.record_encode_duration(Duration::from_millis(1_000)),
        OverloadDecision::Ok
    );
    assert_eq!(
        sw_explicit.record_encode_duration(Duration::from_millis(1_000)),
        OverloadDecision::Ok
    );
    assert!(matches!(
        sw_explicit.record_encode_duration(Duration::from_millis(1_000)),
        OverloadDecision::StepDown { new_fps: 1, .. }
    ));
    assert_eq!(
        sw_explicit.record_encode_duration(Duration::from_millis(5_000)),
        OverloadDecision::Ok
    );
    assert_eq!(
        sw_explicit.record_encode_duration(Duration::from_millis(5_000)),
        OverloadDecision::Ok
    );
    assert_eq!(
        sw_explicit.record_encode_duration(Duration::from_millis(5_000)),
        OverloadDecision::Ok
    );
    assert_eq!(sw_explicit.record_mem_available(Some(90)), OverloadDecision::Ok);
    assert!(matches!(
        sw_explicit.record_mem_available(Some(85)),
        OverloadDecision::TripCircuitBreaker { .. }
    ));

    // Idle low-fps interval (idle_fps=2 => 500ms) prevents 250ms encode from tripping 10fps monitor.
    let mut idle_mon = OverloadMonitor::with_policy(10, false, false);
    for _ in 0..6 {
        assert_eq!(
            idle_mon.record_encode_duration_with_interval(
                Duration::from_millis(250),
                Duration::from_millis(500),
            ),
            OverloadDecision::Ok
        );
    }
    assert_eq!(idle_mon.current_fps(), 10);
    // When active interval returns to 100ms, EMA is already warmed (~250ms > 150ms),
    // so 2 consecutive active samples step down 10 -> 5 fps.
    assert_eq!(
        idle_mon.record_encode_duration_with_interval(
            Duration::from_millis(250),
            Duration::from_millis(100),
        ),
        OverloadDecision::Ok
    );
    assert!(matches!(
        idle_mon.record_encode_duration_with_interval(
            Duration::from_millis(250),
            Duration::from_millis(100),
        ),
        OverloadDecision::StepDown { new_fps: 5, .. }
    ));
}

#[cfg(unix)]
#[tokio::test]
async fn circuit_broken_session_restarts_on_explicit_h264_but_not_on_auto_join_and_respects_mjpeg_viewer() {
    use super::encoder::{
        EncoderPlan, FfmpegCapabilities, HostProfile, KvmEncoderBackend, KvmEncoderOptions,
        KvmPerformanceTier, KvmVideoCodec,
    };
    use super::video::should_restart_session_on_viewer_start;
    use std::os::unix::fs::PermissionsExt;

    let h264_plan = EncoderPlan {
        codec: KvmVideoCodec::H264,
        backend: KvmEncoderBackend::FfmpegVaapi,
        performance_tier: KvmPerformanceTier::Standard,
        fps: 10,
        max_width: 1280,
        max_height: 720,
        max_bitrate_kbps: 2000,
        threads: None,
        vaapi_device: Some("/dev/dri/renderD128".to_string()),
        v4l2_m2m_device: None,
        hw_mjpeg_decoder: None,
    };
    let mjpeg_plan = EncoderPlan {
        codec: KvmVideoCodec::Mjpeg,
        backend: KvmEncoderBackend::MjpegPassthrough,
        ..h264_plan.clone()
    };

    assert!(should_restart_session_on_viewer_start(
        true,
        &h264_plan,
        &h264_plan,
        Some(KvmVideoCodec::H264),
    ));
    assert!(!should_restart_session_on_viewer_start(
        true,
        &h264_plan,
        &h264_plan,
        Some(KvmVideoCodec::Auto),
    ));
    assert!(!should_restart_session_on_viewer_start(
        true,
        &h264_plan,
        &h264_plan,
        None,
    ));
    assert!(should_restart_session_on_viewer_start(
        true,
        &h264_plan,
        &mjpeg_plan,
        Some(KvmVideoCodec::Mjpeg),
    ));

    // End-to-end controller verification: mock ffmpeg fails on attempts 1 and 2 (causing
    // circuit_broken_to_mjpeg=true) and succeeds on attempt 3.
    // Proves: Auto join stays MJPEG; new viewerId explicit h264 restarts (attempt 2);
    // existing viewerId explicit h264 restarts (attempt 3); mixed MJPEG still negotiates MJPEG.
    let dir = std::env::temp_dir().join(format!("imcodes-kvm-cb-recover-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let count_file = dir.join("spawn_count.txt");
    let mock_ffmpeg = dir.join("mock-ffmpeg");
    let script = format!(
        r#"#!/usr/bin/env python3
import os, sys, time
cf = {cf:?}
n = 0
if os.path.exists(cf):
    with open(cf, "r") as f:
        n = int(f.read().strip() or "0")
n += 1
with open(cf, "w") as f:
    f.write(str(n))
if n <= 2:
    sys.stderr.write("transient encoder failure\n")
    sys.stderr.flush()
    sys.exit(1)
# Attempt 3+: emit valid FLV header + SPS/PPS + IDR and stay alive
def flv_tag(body):
    sz = len(body)
    return bytes([9, (sz >> 16) & 0xff, (sz >> 8) & 0xff, sz & 0xff, 0, 0, 0, 0, 0, 0, 0]) + body + (11 + sz).to_bytes(4, "big")
flv_hdr = b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00"
seq0 = bytes([0x17, 0x00, 0x00, 0x00, 0x00, 0x01, 0x42, 0xC0, 0x1F, 0xFF, 0xE1, 0x00, 0x04, 0x67, 0x42, 0xC0, 0x1F, 0x01, 0x00, 0x04, 0x68, 0xCE, 0x3C, 0x80])
tag1 = bytes([0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 3, 0x65, 0x88, 0x84])
sys.stdout.buffer.write(flv_hdr + flv_tag(seq0) + flv_tag(tag1))
sys.stdout.buffer.flush()
while sys.stdin.buffer.read(4096):
    time.sleep(0.05)
"#,
        cf = count_file.to_string_lossy().to_string()
    );
    std::fs::write(&mock_ffmpeg, script).unwrap();
    std::fs::set_permissions(&mock_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    let f1 = minimal_jpeg_with_dimensions(640, 360);
    let (_auth_tx, auth_rx) = tokio::sync::watch::channel(true);
    let driver = Arc::new(SequenceMockDriver {
        frames: vec![(f1.clone(), 640, 360)],
        latest_raw: f1,
        frame_interval: Duration::from_millis(50),
        repeat_tail: true,
        fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
    });
    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        driver,
        KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    plugin.video.set_host_profile_for_test(HostProfile {
        cpu_cores: 8,
        arch: "x64".to_string(),
        mem_total_mib: Some(8192),
        mem_available_mib: Some(4096),
    });
    plugin.video.set_encoder_caps_for_test(FfmpegCapabilities {
        ffmpeg_bin: Some(mock_ffmpeg.to_string_lossy().to_string()),
        selected_h264: Some(KvmEncoderBackend::FfmpegVaapi),
        available_h264_encoders: vec![KvmEncoderBackend::FfmpegVaapi],
        vaapi_device: Some("/dev/dri/renderD128".to_string()),
        ..Default::default()
    });
    plugin.video.set_mem_available_probe_for_test(Arc::new(|| Some(4096)));

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v1", "requestId": "r1", "codec": "h264", "fps": 10 }),
        &out_tx,
        &auth_rx,
    );
    let init = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(init["codec"], json!(KVM_VIDEO_CODEC_H264));

    // Wait for attempt 1 failure to trip circuit breaker to MJPEG.
    let mut tripped = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(200), out_rx.recv()).await {
            if ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_MJPEG) {
                tripped = true;
                break;
            }
        }
    }
    assert!(tripped, "first encoder failure must trip session to MJPEG");
    assert_eq!(std::fs::read_to_string(&count_file).unwrap().trim(), "1");

    // Joining with Auto must NOT restart the circuit-broken session.
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-auto", "requestId": "r2", "codec": "auto", "fps": 10 }),
        &out_tx,
        &auth_rx,
    );
    let auto_reply = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(auto_reply["codec"], json!(KVM_VIDEO_CODEC_MJPEG));
    assert_eq!(std::fs::read_to_string(&count_file).unwrap().trim(), "1");

    // New viewerId sending explicit H.264 MUST reset circuit breaker and restart H.264 (attempt 2).
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-retry-new", "requestId": "r2b", "codec": "h264", "fps": 10 }),
        &out_tx,
        &auth_rx,
    );
    let mut new_viewer_h264 = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(200), out_rx.recv()).await {
            if ev.get("requestId").and_then(|v| v.as_str()) == Some("r2b")
                && ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_H264)
            {
                new_viewer_h264 = true;
                break;
            }
        }
    }
    assert!(new_viewer_h264, "new viewerId with explicit h264 must reset circuit breaker and restart H.264");
    let mut tripped_again = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(200), out_rx.recv()).await {
            if ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_MJPEG) {
                tripped_again = true;
                break;
            }
        }
    }
    assert!(tripped_again, "second encoder failure must trip session back to MJPEG");
    assert_eq!(std::fs::read_to_string(&count_file).unwrap().trim(), "2");

    // Existing viewerId explicitly clicking H.264 resets circuit breaker and restarts H.264 (attempt 3).
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v1", "requestId": "r3", "codec": "h264", "fps": 10 }),
        &out_tx,
        &auth_rx,
    );
    let mut recovered_h264 = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(200), out_rx.recv()).await {
            if ev.get("requestId").and_then(|v| v.as_str()) == Some("r3")
                && ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_H264)
            {
                recovered_h264 = true;
                break;
            }
        }
    }
    assert!(recovered_h264, "explicit h264 start must reset circuit breaker and restart H.264");
    let wait_spawn = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < wait_spawn {
        if std::fs::read_to_string(&count_file).ok().as_deref().map(str::trim) == Some("3") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(std::fs::read_to_string(&count_file).unwrap().trim(), "3");

    // Adding an MJPEG viewer must still negotiate MJPEG for all viewers.
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-mjpeg", "requestId": "r4", "codec": "mjpeg", "fps": 10 }),
        &out_tx,
        &auth_rx,
    );
    let mut negotiated_mjpeg = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(200), out_rx.recv()).await {
            if ev.get("requestId").and_then(|v| v.as_str()) == Some("r4")
                && ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_MJPEG)
            {
                negotiated_mjpeg = true;
                break;
            }
        }
    }
    assert!(negotiated_mjpeg, "mixed h264+mjpeg viewers must negotiate MJPEG");

    plugin.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn ffmpeg_slow_aus_at_16_in_flight_defer_instead_of_tripping_then_trip_when_stopped() {
    use super::encoder::{FfmpegCapabilities, HostProfile, KvmEncoderBackend, KvmEncoderOptions};
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-ffmpeg-bp-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let stop_au_flag = dir.join("stop_au");
    let feed_log = dir.join("feeds.log");
    let au0_ready = dir.join("au0_ready");
    let mock_ffmpeg = dir.join("mock-ffmpeg-bp");
    let script = format!(
        r#"#!/usr/bin/env python3
import os, sys, threading, time
stop_flag = {sf:?}
feed_log = {fl:?}
au0_ready = {ar:?}
def flv_tag(body):
    sz = len(body)
    return bytes([9, (sz >> 16) & 0xff, (sz >> 8) & 0xff, sz & 0xff, 0, 0, 0, 0, 0, 0, 0]) + body + (11 + sz).to_bytes(4, "big")
flv_hdr = b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00"
seq0 = bytes([0x17, 0x00, 0x00, 0x00, 0x00, 0x01, 0x42, 0xC0, 0x1F, 0xFF, 0xE1, 0x00, 0x04, 0x67, 0x42, 0xC0, 0x1F, 0x01, 0x00, 0x04, 0x68, 0xCE, 0x3C, 0x80])
idr = bytes([0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 3, 0x65, 0x88, 0x84])
first_frame = threading.Event()
def reader():
    buf = b""
    cnt = 0
    with open(feed_log, "a", buffering=1) as f:
        while True:
            chunk = sys.stdin.buffer.read1(65536)
            if not chunk:
                break
            buf += chunk
            while True:
                idx = buf.find(b"--ffmpegframe\r\n")
                if idx < 0:
                    break
                hdr_end = buf.find(b"\r\n\r\n", idx)
                if hdr_end < 0:
                    break
                cnt += 1
                f.write(f"{{cnt}}\n")
                if cnt == 1:
                    first_frame.set()
                buf = buf[hdr_end + 4:]
t = threading.Thread(target=reader, daemon=True)
t.start()
# Emit AU #0 immediately once frame #1 arrives and signal readiness before the 33ms burst.
first_frame.wait()
sys.stdout.buffer.write(flv_hdr + flv_tag(seq0) + flv_tag(idr))
sys.stdout.buffer.flush()
with open(au0_ready, "w") as rf:
    rf.write("1\n")
# Then emit 1 AU every 350ms while input keeps flowing at 30fps (reaches 16 in-flight in ~0.55s).
while not os.path.exists(stop_flag):
    time.sleep(0.35)
    if os.path.exists(stop_flag):
        break
    sys.stdout.buffer.write(flv_tag(idr))
    sys.stdout.buffer.flush()
# Stop emitting AUs while keeping stdin/stdout open to verify true hang still trips.
while True:
    time.sleep(0.2)
"#,
        sf = stop_au_flag.to_string_lossy().to_string(),
        fl = feed_log.to_string_lossy().to_string(),
        ar = au0_ready.to_string_lossy().to_string(),
    );
    std::fs::write(&mock_ffmpeg, script).unwrap();
    std::fs::set_permissions(&mock_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    let f1 = minimal_jpeg_with_dimensions(1280, 720);
    let frames: Vec<(Vec<u8>, u32, u32)> = (0u8..30)
        .map(|i| {
            let mut f = f1.clone();
            f.push(i);
            (f, 1280, 720)
        })
        .collect();
    let (_auth_tx, auth_rx) = tokio::sync::watch::channel(true);
    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(GatedSequenceMockDriver {
            inner: SequenceMockDriver {
                frames,
                latest_raw: f1,
                frame_interval: Duration::from_millis(33),
                repeat_tail: true,
                fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            },
            feed_log: au0_ready.clone(),
            gate_at_count: 1,
            gate_timeout: Duration::from_secs(5),
        }),
        KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    plugin.video.set_host_profile_for_test(HostProfile {
        cpu_cores: 8,
        arch: "x64".to_string(),
        mem_total_mib: Some(8192),
        mem_available_mib: Some(4096),
    });
    plugin.video.set_encoder_caps_for_test(FfmpegCapabilities {
        ffmpeg_bin: Some(mock_ffmpeg.to_string_lossy().to_string()),
        selected_h264: Some(KvmEncoderBackend::FfmpegVaapi),
        available_h264_encoders: vec![KvmEncoderBackend::FfmpegVaapi],
        vaapi_device: Some("/dev/dri/renderD128".to_string()),
        ..Default::default()
    });
    plugin.video.set_mem_available_probe_for_test(Arc::new(|| Some(4096)));

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-bp", "requestId": "rbp", "codec": "h264", "fps": 30 }),
        &out_tx,
        &auth_rx,
    );
    let init = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(init["codec"], json!(KVM_VIDEO_CODEC_H264));

    // Wait for mock FFmpeg cold start + AU #0 flush before starting the 1,150ms backpressure hold.
    let ready_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !au0_ready.exists() {
        assert!(
            tokio::time::Instant::now() < ready_deadline,
            "mock FFmpeg did not emit AU #0 within 5s"
        );
        if let Ok(Some(ev)) = timeout(Duration::from_millis(25), out_rx.recv()).await {
            assert_ne!(
                ev.get("codec").and_then(|v| v.as_str()),
                Some(KVM_VIDEO_CODEC_MJPEG),
                "unexpected MJPEG fallback before AU #0 ready: {ev}"
            );
        }
    }

    // Wait long enough for 30fps input to fill 16 in-flight frames while slow AUs keep flowing.
    let hold_until = tokio::time::Instant::now() + Duration::from_millis(1_150);
    while tokio::time::Instant::now() < hold_until {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(100), out_rx.recv()).await {
            assert_ne!(
                ev.get("codec").and_then(|v| v.as_str()),
                Some(KVM_VIDEO_CODEC_MJPEG),
                "FFmpeg emitting AUs every 350ms must defer at 16 in-flight instead of tripping to MJPEG: {ev}"
            );
        }
    }
    let feeds_before_hang = std::fs::read_to_string(&feed_log)
        .unwrap_or_default()
        .lines()
        .count();
    assert!(
        feeds_before_hang >= 16,
        "expected >= 16 frames fed to verify backpressure deferral at cap, got {feeds_before_hang}"
    );

    // Stop AU output while keeping active input -> true hang must trip cleanly to MJPEG after stall_limit (~1.5s).
    std::fs::write(&stop_au_flag, "1").unwrap();
    let mut tripped = false;
    let trip_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < trip_deadline {
        plugin.video.record_input_activity();
        if let Ok(Some(ev)) = timeout(Duration::from_millis(200), out_rx.recv()).await {
            if ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_MJPEG) {
                tripped = true;
                break;
            }
        }
    }
    assert!(tripped, "stopping AU emission must still trip to MJPEG");

    plugin.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn atx_gpiochip_and_onekvm_discovery_contracts() {
    use super::driver::{
        parse_onekvm_atx_config_json, query_onekvm_atx_raw_json_from_db,
        read_onekvm_atx_config_from_db, AIKVM_CONFIG_FILENAME,
    };
    use super::v4l2_hid_driver::{
        execute_direct_atx_action_with, gpiohandle_request_flags, has_atx_gpio_config_with,
        is_valid_gpiochip_device_path, parse_atx_gpio_spec, pulse_gpio_guard, AtxGpioActiveLevel,
        AtxGpioSpec, GpioLineOps, LinuxGpioChipInfo, LinuxGpioHandleData, LinuxGpioHandleRequest,
        GPIOHANDLE_GET_LINE_VALUES_IOCTL, GPIOHANDLE_REQUEST_ACTIVE_LOW, GPIOHANDLE_REQUEST_INPUT,
        GPIOHANDLE_REQUEST_OUTPUT, GPIOHANDLE_SET_LINE_VALUES_IOCTL, GPIO_GET_CHIPINFO_IOCTL,
        GPIO_GET_LINEHANDLE_IOCTL,
    };

    // 1. Strict device path & spec parsing (valid chardev, legacy sysfs, rejected variants).
    assert!(is_valid_gpiochip_device_path("/dev/gpiochip0"));
    assert!(is_valid_gpiochip_device_path("/dev/gpiochip1"));
    assert!(is_valid_gpiochip_device_path("/dev/gpiochip12"));
    for bad in [
        "",
        "/dev/gpiochip",
        "/dev/gpiochip1a",
        "/dev/gpiochip1/../foo",
        "/dev/gpiochip1/",
        "/tmp/gpiochip1",
        "/dev/gpiochip 1",
    ] {
        assert!(!is_valid_gpiochip_device_path(bad), "expected reject for {bad:?}");
    }

    assert_eq!(
        parse_atx_gpio_spec("gpiochip:/dev/gpiochip1:7:low").unwrap(),
        AtxGpioSpec::Chardev {
            device: PathBuf::from("/dev/gpiochip1"),
            line: 7,
            active_level: AtxGpioActiveLevel::Low,
        }
    );
    // Explicit gpiochip strings may still omit active_level (defaults to High).
    assert_eq!(
        parse_atx_gpio_spec("gpiochip:/dev/gpiochip0:12").unwrap(),
        AtxGpioSpec::Chardev {
            device: PathBuf::from("/dev/gpiochip0"),
            line: 12,
            active_level: AtxGpioActiveLevel::High,
        }
    );
    assert_eq!(
        parse_atx_gpio_spec("/sys/class/gpio/gpio7/value").unwrap(),
        AtxGpioSpec::Sysfs(PathBuf::from("/sys/class/gpio/gpio7/value"))
    );
    for bad_spec in [
        "",
        "   ",
        "gpiochip:/dev/gpiochip1",
        "gpiochip:/dev/gpiochip1:7:low:extra",
        "gpiochip:/dev/gpiochip1/../gpiochip2:7:low",
        "gpiochip:/dev/gpiochip1:abc:low",
        "gpiochip:/dev/gpiochip1:+7:low",
        "gpiochip:/dev/gpiochip1:7:floating",
    ] {
        assert!(parse_atx_gpio_spec(bad_spec).is_err(), "expected error for {bad_spec:?}");
    }

    // 2. Linux UAPI struct layout, ioctl numbers, and active-low request flags.
    assert_eq!(std::mem::size_of::<LinuxGpioChipInfo>(), 68);
    assert_eq!(std::mem::size_of::<LinuxGpioHandleRequest>(), 364);
    assert_eq!(std::mem::size_of::<LinuxGpioHandleData>(), 64);
    assert_eq!(GPIO_GET_CHIPINFO_IOCTL, 0x8044_B401);
    assert_eq!(GPIO_GET_LINEHANDLE_IOCTL, 0xC16C_B403);
    assert_eq!(GPIOHANDLE_GET_LINE_VALUES_IOCTL, 0xC040_B408);
    assert_eq!(GPIOHANDLE_SET_LINE_VALUES_IOCTL, 0xC040_B409);
    assert_eq!(
        gpiohandle_request_flags(true, AtxGpioActiveLevel::Low),
        GPIOHANDLE_REQUEST_OUTPUT
    );
    assert_eq!(
        gpiohandle_request_flags(true, AtxGpioActiveLevel::High),
        GPIOHANDLE_REQUEST_OUTPUT
    );
    assert_eq!(
        gpiohandle_request_flags(false, AtxGpioActiveLevel::Low),
        GPIOHANDLE_REQUEST_INPUT | GPIOHANDLE_REQUEST_ACTIVE_LOW
    );
    assert_eq!(AtxGpioActiveLevel::Low.physical_value(true), 0);
    assert_eq!(AtxGpioActiveLevel::Low.physical_value(false), 1);
    assert_eq!(AtxGpioActiveLevel::Low.inactive_physical_value(), 1);
    assert_eq!(AtxGpioActiveLevel::High.physical_value(true), 1);
    assert_eq!(AtxGpioActiveLevel::High.physical_value(false), 0);
    assert_eq!(AtxGpioActiveLevel::High.inactive_physical_value(), 0);

    // 2b. Pulse / deassert / cancel-drop ordering using a fake GpioLineOps handle.
    struct FakeGpioLine {
        events: std::sync::Arc<std::sync::Mutex<Vec<&'static str>>>,
        fail_assert: bool,
        fail_deassert_calls: usize,
    }
    impl GpioLineOps for FakeGpioLine {
        fn set_value(&mut self, active: bool) -> Result<(), String> {
            let mut ev = self.events.lock().unwrap();
            if active {
                ev.push("set:1");
                if self.fail_assert {
                    return Err("mock assert ioctl error".to_string());
                }
                Ok(())
            } else {
                ev.push("set:0");
                if self.fail_deassert_calls > 0 {
                    self.fail_deassert_calls -= 1;
                    return Err("mock deassert ioctl error".to_string());
                }
                Ok(())
            }
        }
        fn close_line(&mut self) {
            self.events.lock().unwrap().push("close");
        }
    }

    // Normal pulse: assert -> deassert -> close.
    let ev_ok = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    pulse_gpio_guard(
        FakeGpioLine {
            events: std::sync::Arc::clone(&ev_ok),
            fail_assert: false,
            fail_deassert_calls: 0,
        },
        Duration::from_millis(1),
        "fake-ok",
        |_| async {},
    )
    .await
    .expect("normal pulse should succeed");
    assert_eq!(*ev_ok.lock().unwrap(), vec!["set:1", "set:0", "close"]);

    // Cancel during sleep: Drop MUST deassert before closing.
    let ev_cancel = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    {
        let fut = pulse_gpio_guard(
            FakeGpioLine {
                events: std::sync::Arc::clone(&ev_cancel),
                fail_assert: false,
                fail_deassert_calls: 0,
            },
            Duration::from_secs(60),
            "fake-cancel",
            |_| std::future::pending::<()>(),
        );
        let mut pinned = Box::pin(fut);
        let waker = futures_util::task::noop_waker();
        let mut cx = std::task::Context::from_waker(&waker);
        assert!(std::future::Future::poll(pinned.as_mut(), &mut cx).is_pending());
        assert_eq!(*ev_cancel.lock().unwrap(), vec!["set:1"]);
        // Dropping `pinned` simulates cancellation during sleep.
    }
    assert_eq!(*ev_cancel.lock().unwrap(), vec!["set:1", "set:0", "close"]);

    // Deassert failure: MUST return Err(atx_unavailable), retry fallback deassert on drop, and still close.
    let ev_fail = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let deassert_err = pulse_gpio_guard(
        FakeGpioLine {
            events: std::sync::Arc::clone(&ev_fail),
            fail_assert: false,
            fail_deassert_calls: 2,
        },
        Duration::from_millis(1),
        "fake-deassert-fail",
        |_| async {},
    )
    .await
    .unwrap_err();
    assert_eq!(deassert_err.code, KVM_ERROR_ATX_UNAVAILABLE);
    assert!(deassert_err.message.contains("deassert"));
    assert_eq!(*ev_fail.lock().unwrap(), vec!["set:1", "set:0", "set:0", "close"]);

    // Assert failure: MUST return Err(atx_unavailable), NOT deassert, and still close.
    let ev_assert_fail = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let assert_err = pulse_gpio_guard(
        FakeGpioLine {
            events: std::sync::Arc::clone(&ev_assert_fail),
            fail_assert: true,
            fail_deassert_calls: 0,
        },
        Duration::from_millis(1),
        "fake-assert-fail",
        |_| async {},
    )
    .await
    .unwrap_err();
    assert_eq!(assert_err.code, KVM_ERROR_ATX_UNAVAILABLE);
    assert_eq!(*ev_assert_fail.lock().unwrap(), vec!["set:1", "close"]);

    // 3. OneCloud exact JSON shape + secret exclusion + strict active_level validation.
    let onecloud_json = r#"{
        "users": [{"username":"admin","password_hash":"SECRET_HASH"}],
        "api_tokens": ["SECRET_TOKEN"],
        "atx": {
            "enabled": true,
            "driver": "gpio",
            "power": { "enabled": true, "device": "/dev/gpiochip1", "pin": 7, "active_level": "low" },
            "reset": { "enabled": false },
            "led": { "enabled": false },
            "hdd": { "enabled": false }
        }
    }"#;
    let parsed = parse_onekvm_atx_config_json(onecloud_json).expect("parse onecloud atx");
    assert_eq!(parsed.power.as_deref(), Some("gpiochip:/dev/gpiochip1:7:low"));
    assert_eq!(parsed.reset, None);
    assert_eq!(parsed.power_led, None);
    assert_eq!(parsed.hdd_led, None);

    // Missing/null/numeric/bool/invalid active_level MUST be rejected in One-KVM auto-discovery
    // while keeping other valid pins in the same object.
    for bad_power_entry in [
        r#"{"enabled": true, "device": "/dev/gpiochip1", "pin": 7}"#,
        r#"{"enabled": true, "device": "/dev/gpiochip1", "pin": 7, "active_level": null}"#,
        r#"{"enabled": true, "device": "/dev/gpiochip1", "pin": 7, "active_level": 0}"#,
        r#"{"enabled": true, "device": "/dev/gpiochip1", "pin": 7, "active_level": true}"#,
        r#"{"enabled": true, "device": "/dev/gpiochip1", "pin": 7, "active_level": "floating"}"#,
    ] {
        let j = format!(
            r#"{{"enabled":true,"driver":"gpio","power":{bad_power_entry},"reset":{{"enabled":true,"device":"/dev/gpiochip1","pin":8,"active_level":"low"}}}}"#
        );
        let p = parse_onekvm_atx_config_json(&j).expect("valid reset should still parse");
        assert_eq!(p.power, None, "bad power active_level must be rejected: {bad_power_entry}");
        assert_eq!(p.reset.as_deref(), Some("gpiochip:/dev/gpiochip1:8:low"));
    }

    assert!(parse_onekvm_atx_config_json(r#"{"enabled":false,"driver":"gpio","power":{"enabled":true,"device":"/dev/gpiochip1","pin":7,"active_level":"low"}}"#).is_none());
    assert!(parse_onekvm_atx_config_json(r#"{"enabled":true,"driver":"serial","power":{"enabled":true,"device":"/dev/gpiochip1","pin":7,"active_level":"low"}}"#).is_none());
    assert!(parse_onekvm_atx_config_json(r#"{"enabled":true,"driver":"gpio","power":{"enabled":true,"device":"/dev/gpiochip1/../evil","pin":7,"active_level":"low"}}"#).is_none());

    // 4. Partial-pin execution & chardev accessibility gating vs sysfs (NEVER touches real /dev/gpiochip*).
    let mut cfg = KvmConfig::default();
    cfg.atx_power_gpio = parsed.power.clone();
    // Path exists on disk (`sysfs_exists` = true) but chardev probe fails (permission denied / regular file / pin OOR).
    assert!(!has_atx_gpio_config_with(&cfg, |_| true, |_, _| false));
    let unopenable_err = execute_direct_atx_action_with(
        &cfg,
        KVM_ATX_ACTION_STATUS,
        |_| true,
        |_, _| false,
        |_| None,
        |_, _| async { panic!("must not pulse when chip probe fails") },
    )
    .await
    .unwrap_err();
    assert_eq!(unopenable_err.code, KVM_ERROR_ATX_UNAVAILABLE);

    // Accessible chardev probe enables status & power/power_long, keeps unconfigured reset unavailable.
    let fake_chip = |p: &std::path::Path, line: u32| {
        p == std::path::Path::new("/dev/gpiochip1") && line == 7
    };
    assert!(has_atx_gpio_config_with(&cfg, |_| false, fake_chip));
    let status = execute_direct_atx_action_with(
        &cfg,
        KVM_ATX_ACTION_STATUS,
        |_| false,
        fake_chip,
        |_| None,
        |_, _| async { panic!("status must not pulse") },
    )
    .await
    .unwrap();
    assert_eq!(status["enabled"], true);
    assert_eq!(status["leds"]["power"], Value::Null);
    assert_eq!(status["leds"]["hdd"], Value::Null);

    let reset_err = execute_direct_atx_action_with(
        &cfg,
        KVM_ATX_ACTION_RESET,
        |_| false,
        fake_chip,
        |_| None,
        |_, _| async { panic!("unconfigured reset must not pulse") },
    )
    .await
    .unwrap_err();
    assert_eq!(reset_err.code, KVM_ERROR_ATX_UNAVAILABLE);

    // Legacy sysfs continues using `sysfs_exists` and never invokes `probe_chip`.
    let mut sysfs_cfg = KvmConfig::default();
    sysfs_cfg.atx_power_gpio = Some("/sys/class/gpio/gpio7/value".to_string());
    assert!(has_atx_gpio_config_with(
        &sysfs_cfg,
        |p| p == std::path::Path::new("/sys/class/gpio/gpio7/value"),
        |_, _| panic!("sysfs path must not call chardev probe"),
    ));

    let pulses = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, u64)>::new()));
    for (action, expected_ms) in [
        (KVM_ATX_ACTION_POWER, 500u64),
        (KVM_ATX_ACTION_POWER_LONG, 5_000u64),
    ] {
        let p_ref = std::sync::Arc::clone(&pulses);
        let res = execute_direct_atx_action_with(
            &cfg,
            action,
            |_| false,
            fake_chip,
            |_| None,
            move |spec, dur| {
                let p_ref = std::sync::Arc::clone(&p_ref);
                async move {
                    p_ref.lock().unwrap().push((spec, dur.as_millis() as u64));
                    Ok(())
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(res["enabled"], true);
        let last = pulses.lock().unwrap().last().cloned().unwrap();
        assert_eq!(last.0, "gpiochip:/dev/gpiochip1:7:low");
        assert!(last.1 >= expected_ms, "expected duration >= {expected_ms}ms, got {}", last.1);
    }

    // 5. Real temp SQLite read-only discovery + SQL-level projection secret exclusion + explicit override precedence.
    let dir = std::env::temp_dir().join(format!("imcodes-onekvm-atx-test-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let kv_db = dir.join("kv.db");
    let blob_db = dir.join("blob.db");
    let multi_col_blob_db = dir.join("multi_col_blob.db");
    let multi_col_disabled_db = dir.join("multi_col_disabled.db");
    let create_script = r#"
import json, sqlite3, sys
atx = {
    "enabled": True,
    "driver": "gpio",
    "secret_token": "DO_NOT_LEAK_NESTED_ATX_SECRET",
    "power": {
        "enabled": True,
        "device": "/dev/gpiochip1",
        "pin": 7,
        "active_level": "low",
        "extra_pin_secret": "DO_NOT_LEAK_PIN_SECRET"
    },
    "reset": {
        "enabled": True,
        "device": {"nested": "DO_NOT_LEAK_OBJ_SECRET"},
        "pin": 8,
        "active_level": "low"
    },
    "led": {"enabled": False},
    "hdd": {"enabled": False}
}
c1 = sqlite3.connect(sys.argv[1])
c1.execute("CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT)")
c1.execute("INSERT INTO config VALUES ('atx', ?)", (json.dumps(atx),))
c1.execute("INSERT INTO config VALUES ('users', '{\"password\":\"DO_NOT_LEAK_KV_USER\"}')")
c1.commit(); c1.close()
c2 = sqlite3.connect(sys.argv[2])
c2.execute("CREATE TABLE config (data TEXT)")
c2.execute("INSERT INTO config VALUES (?)", (json.dumps({"atx": atx, "api_tokens": ["DO_NOT_LEAK_BLOB_TOKEN"]}),))
c2.commit(); c2.close()
c3 = sqlite3.connect(sys.argv[3])
c3.execute("CREATE TABLE config (data TEXT, config TEXT)")
c3.execute("INSERT INTO config VALUES (?, ?)", (json.dumps({"api_tokens": ["DO_NOT_LEAK_DATA_COL_TOKEN"]}), json.dumps({"atx": atx, "users": ["DO_NOT_LEAK_CONFIG_COL_USER"]})))
c3.commit(); c3.close()
c4 = sqlite3.connect(sys.argv[4])
c4.execute("CREATE TABLE config (data TEXT, config TEXT)")
c4.execute("INSERT INTO config VALUES (?, ?)", (json.dumps({"atx": {"enabled": False, "driver": "gpio"}, "api_tokens": ["DO_NOT_LEAK_DATA_COL_TOKEN"]}), json.dumps({"atx": atx})))
c4.commit(); c4.close()
"#;
    let status = std::process::Command::new("python3")
        .args([
            "-c",
            create_script,
            kv_db.to_str().unwrap(),
            blob_db.to_str().unwrap(),
            multi_col_blob_db.to_str().unwrap(),
            multi_col_disabled_db.to_str().unwrap(),
        ])
        .status()
        .expect("python3 available to create temp sqlite fixtures");
    assert!(status.success());

    for (label, db_path) in [
        ("kv", &kv_db),
        ("blob", &blob_db),
        ("multi_col_blob", &multi_col_blob_db),
    ] {
        let raw = query_onekvm_atx_raw_json_from_db(db_path).expect("raw projection query");
        for forbidden in [
            "DO_NOT_LEAK_NESTED_ATX_SECRET",
            "DO_NOT_LEAK_PIN_SECRET",
            "DO_NOT_LEAK_OBJ_SECRET",
            "DO_NOT_LEAK_KV_USER",
            "DO_NOT_LEAK_BLOB_TOKEN",
            "DO_NOT_LEAK_DATA_COL_TOKEN",
            "DO_NOT_LEAK_CONFIG_COL_USER",
            "api_tokens",
            "users",
        ] {
            assert!(
                !raw.contains(forbidden),
                "{label} raw projection leaked {forbidden:?}: {raw}"
            );
        }
        let parsed_db = read_onekvm_atx_config_from_db(db_path).expect("db discovery");
        assert_eq!(parsed_db.power.as_deref(), Some("gpiochip:/dev/gpiochip1:7:low"));
        assert_eq!(parsed_db.reset, None);
    }

    // Explicit disabled ATX object in earlier candidate column preserves precedence (does not fall through).
    let disabled_raw =
        query_onekvm_atx_raw_json_from_db(&multi_col_disabled_db).expect("disabled atx object returned");
    assert!(!disabled_raw.contains("DO_NOT_LEAK_DATA_COL_TOKEN"));
    assert!(read_onekvm_atx_config_from_db(&multi_col_disabled_db).is_none());

    // Auto-discovery populates when explicit fields are all unset.
    let auto_cfg = KvmConfig::load_with_onekvm_db_paths(Some(&dir), std::slice::from_ref(&kv_db));
    assert_eq!(auto_cfg.atx_power_gpio.as_deref(), Some("gpiochip:/dev/gpiochip1:7:low"));

    // Explicit config in aikvm.json takes precedence over One-KVM DB.
    std::fs::write(
        dir.join(AIKVM_CONFIG_FILENAME),
        r#"{"atxPowerGpio":"/sys/class/gpio/gpio99/value"}"#,
    )
    .unwrap();
    let override_cfg = KvmConfig::load_with_onekvm_db_paths(Some(&dir), std::slice::from_ref(&kv_db));
    assert_eq!(override_cfg.atx_power_gpio.as_deref(), Some("/sys/class/gpio/gpio99/value"));
    assert_eq!(override_cfg.atx_reset_gpio, None);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn onekvm_app_config_nested_atx_discovery_and_fallback_contracts() {
    use super::driver::{
        onekvm_sql_kv_projection, parse_onekvm_atx_config_json,
        query_onekvm_atx_raw_json_from_db, read_onekvm_atx_config_from_db,
    };

    let dir = std::env::temp_dir().join(format!(
        "imcodes-onekvm-app-config-atx-test-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();

    let onecloud_db = dir.join("onecloud_app_config.db");
    let atx_wins_enabled_db = dir.join("atx_wins_enabled.db");
    let atx_wins_disabled_db = dir.join("atx_wins_disabled.db");
    let app_config_wins_disabled_db = dir.join("app_config_wins_disabled.db");
    let malformed_atx_falls_back_db = dir.join("malformed_atx_falls_back.db");
    let generic_key_db = dir.join("generic_key.db");
    let without_rowid_db = dir.join("without_rowid.db");
    let disabled_db = dir.join("disabled.db");
    let serial_db = dir.join("serial.db");
    let empty_db = dir.join("empty.db");
    let missing_atx_db = dir.join("missing_atx.db");
    let name_val_app_config_db = dir.join("name_val_app_config.db");
    let name_val_atx_wins_db = dir.join("name_val_atx_wins.db");
    let name_val_generic_db = dir.join("name_val_generic.db");
    let atx_col_non_json_db = dir.join("atx_col_non_json.db");
    let multi_col_non_json_db = dir.join("multi_col_non_json.db");

    let create_script = r#"
import json, sqlite3, sys

def pin(enabled, device, pin_num, active_level):
    return {"enabled": enabled, "device": device, "pin": pin_num, "active_level": active_level}

onecloud_app_config = {
    "initialized": True,
    "rustdesk": {"password": "SECRET_RUSTDESK_PASSWORD", "relay": "SECRET_RELAY_HOST"},
    "auth": {"device_password": "SECRET_DEVICE_PASSWORD", "password": "SECRET_AUTH_PASSWORD"},
    "mcp": {"api_key": "SECRET_MCP_API_KEY"},
    "stream": {"token": "SECRET_STREAM_TOKEN"},
    "padding": "X" * 20000,
    "atx": {
        "enabled": True,
        "driver": "gpio",
        "device": "",
        "baud_rate": 9600,
        "power": pin(True, "/dev/gpiochip1", 7, "low"),
        "reset": pin(False, "", 1, "high"),
        "led": pin(False, "", 0, "high"),
        "hdd": pin(False, "", 0, "high"),
    },
}

alt_atx_9 = {
    "enabled": True,
    "driver": "gpio",
    "power": pin(True, "/dev/gpiochip1", 9, "high"),
    "reset": pin(False, "", 1, "high"),
    "led": pin(False, "", 0, "high"),
    "hdd": pin(False, "", 0, "high"),
}

alt_atx_11 = {
    "enabled": True,
    "driver": "gpio",
    "power": pin(True, "/dev/gpiochip1", 11, "low"),
    "reset": pin(False, "", 1, "high"),
    "led": pin(False, "", 0, "high"),
    "hdd": pin(False, "", 0, "high"),
}

disabled_atx = {
    "enabled": False,
    "driver": "gpio",
    "power": pin(True, "/dev/gpiochip1", 7, "low"),
}

serial_atx = {
    "enabled": True,
    "driver": "serial",
    "device": "/dev/ttyUSB0",
    "power": pin(True, "/dev/gpiochip1", 7, "low"),
}

def make_kv(path, rows, without_rowid=False):
    c = sqlite3.connect(path)
    suffix = " WITHOUT ROWID" if without_rowid else ""
    c.execute(f"CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT){suffix}")
    for k, v in rows:
        c.execute("INSERT INTO config VALUES (?, ?, '2026-01-01T00:00:00Z')", (k, v))
    c.commit(); c.close()

def make_nv(path, rows):
    c = sqlite3.connect(path)
    c.execute("CREATE TABLE config (name TEXT PRIMARY KEY, value TEXT, updated_at TEXT)")
    for k, v in rows:
        c.execute("INSERT INTO config VALUES (?, ?, '2026-01-01T00:00:00Z')", (k, v))
    c.commit(); c.close()

args = sys.argv[1:]
# 0: Exact onecloud schema/payload with non-JSON sibling row before app_config
make_kv(args[0], [
    ("version", "plain-text-not-json"),
    ("a_custom", json.dumps({"atx": alt_atx_11})),
    ("app_config", json.dumps(onecloud_app_config)),
])
# 1: key='atx' (enabled pin 9) beats key='app_config' (pin 7)
make_kv(args[1], [
    ("version", "not-json"),
    ("app_config", json.dumps(onecloud_app_config)),
    ("atx", json.dumps(alt_atx_9)),
])
# 2: key='atx' (disabled) beats key='app_config' (enabled)
make_kv(args[2], [
    ("app_config", json.dumps(onecloud_app_config)),
    ("atx", json.dumps(disabled_atx)),
])
# 3: key='app_config' (disabled) beats generic key='a_custom' (enabled)
make_kv(args[3], [
    ("a_custom", json.dumps({"atx": alt_atx_11})),
    ("app_config", json.dumps({"initialized": True, "atx": disabled_atx})),
])
# 4: malformed JSON in key='atx' does not crash and falls back to app_config
make_kv(args[4], [
    ("atx", "{malformed-json"),
    ("app_config", json.dumps(onecloud_app_config)),
])
# 5: generic $.atx rows ordered deterministically by key ASC (a_first beats z_second)
make_kv(args[5], [
    ("version", "plain-text"),
    ("z_second", json.dumps({"atx": alt_atx_9})),
    ("a_first", json.dumps({"atx": alt_atx_11})),
])
# 6: WITHOUT ROWID table with generic $.atx rows
make_kv(args[6], [
    ("version", "plain-text"),
    ("z_second", json.dumps({"atx": alt_atx_9})),
    ("a_first", json.dumps({"atx": alt_atx_11})),
], without_rowid=True)
# 7: disabled app_config.atx
make_kv(args[7], [("app_config", json.dumps({"atx": disabled_atx}))])
# 8: non-gpio driver
make_kv(args[8], [("app_config", json.dumps({"atx": serial_atx}))])
# 9: empty config table
make_kv(args[9], [])
# 10: app_config missing atx
make_kv(args[10], [
    ("version", "plain-text"),
    ("app_config", json.dumps({"initialized": True, "rustdesk": {"password": "SECRET_RUSTDESK_PASSWORD"}})),
])
# 11-13: name/value variants
make_nv(args[11], [
    ("version", "plain-text"),
    ("a_custom", json.dumps({"atx": alt_atx_11})),
    ("app_config", json.dumps(onecloud_app_config)),
])
make_nv(args[12], [
    ("app_config", json.dumps(onecloud_app_config)),
    ("atx", json.dumps(alt_atx_9)),
])
make_nv(args[13], [
    ("version", "plain-text"),
    ("z_second", json.dumps({"atx": alt_atx_9})),
    ("a_first", json.dumps({"atx": alt_atx_11})),
])
# 14: atx column variant with non-JSON row before valid row
c14 = sqlite3.connect(args[14])
c14.execute("CREATE TABLE config (atx TEXT)")
c14.execute("INSERT INTO config VALUES ('not-json')")
c14.execute("INSERT INTO config VALUES (?)", (json.dumps(onecloud_app_config["atx"]),))
c14.commit(); c14.close()
# 15: multi-column variant with non-JSON row before valid row
c15 = sqlite3.connect(args[15])
c15.execute("CREATE TABLE config (data TEXT, config TEXT)")
c15.execute("INSERT INTO config VALUES ('not-json', 'still-not-json')")
c15.execute("INSERT INTO config VALUES (?, ?)", (json.dumps(onecloud_app_config), "{}"))
c15.commit(); c15.close()
"#;
    let status = std::process::Command::new("python3")
        .args([
            "-c",
            create_script,
            onecloud_db.to_str().unwrap(),
            atx_wins_enabled_db.to_str().unwrap(),
            atx_wins_disabled_db.to_str().unwrap(),
            app_config_wins_disabled_db.to_str().unwrap(),
            malformed_atx_falls_back_db.to_str().unwrap(),
            generic_key_db.to_str().unwrap(),
            without_rowid_db.to_str().unwrap(),
            disabled_db.to_str().unwrap(),
            serial_db.to_str().unwrap(),
            empty_db.to_str().unwrap(),
            missing_atx_db.to_str().unwrap(),
            name_val_app_config_db.to_str().unwrap(),
            name_val_atx_wins_db.to_str().unwrap(),
            name_val_generic_db.to_str().unwrap(),
            atx_col_non_json_db.to_str().unwrap(),
            multi_col_non_json_db.to_str().unwrap(),
        ])
        .status()
        .expect("python3 available to create temp sqlite fixtures");
    assert!(status.success());

    let sql_fallback_query = onekvm_sql_kv_projection();
    let run_sqlite3_fallback = |db_path: &std::path::Path| -> Option<String> {
        let output = match std::process::Command::new("sqlite3")
            .args(["-readonly", db_path.to_str().unwrap(), &sql_fallback_query])
            .output()
        {
            Ok(out) => out,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                // Environments without the standalone sqlite3 CLI (e.g. minimal CI runners)
                // still execute the exact same SQL fallback query read-only via python3's sqlite3 module.
                std::process::Command::new("python3")
                    .args([
                        "-c",
                        r#"import pathlib, sqlite3, sys
uri = pathlib.Path(sys.argv[1]).resolve().as_uri() + "?mode=ro"
conn = sqlite3.connect(uri, uri=True, timeout=1.0)
try:
    row = conn.execute(sys.argv[2]).fetchone()
    if row and row[0] is not None:
        sys.stdout.write(str(row[0]))
finally:
    conn.close()
"#,
                        db_path.to_str().unwrap(),
                        &sql_fallback_query,
                    ])
                    .output()
                    .expect("python3 sqlite3 available to validate fallback projection")
            }
            Err(err) => panic!(
                "sqlite3 fallback invocation failed for {}: {err}",
                db_path.display()
            ),
        };
        assert!(
            output.status.success(),
            "sqlite3 fallback failed for {}: {}",
            db_path.display(),
            String::from_utf8_lossy(&output.stderr)
        );
        let s = String::from_utf8(output.stdout).unwrap();
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    };

    let forbidden_secrets = [
        "SECRET_RUSTDESK_PASSWORD",
        "SECRET_RELAY_HOST",
        "SECRET_DEVICE_PASSWORD",
        "SECRET_AUTH_PASSWORD",
        "SECRET_MCP_API_KEY",
        "SECRET_STREAM_TOKEN",
        "rustdesk",
        "device_password",
        "api_key",
        "password",
        "initialized",
        "auth",
        "mcp",
        "stream",
    ];
    let assert_no_secrets = |label: &str, raw: &str| {
        for forbidden in forbidden_secrets {
            assert!(
                !raw.contains(forbidden),
                "{label} raw projection leaked {forbidden:?}: {raw}"
            );
        }
    };

    // Exact onecloud app_config (with >20KB padding + secrets + non-JSON sibling row) via BOTH Python and sqlite3 fallback.
    for (label, db_path, expected_power) in [
        ("onecloud_app_config", &onecloud_db, Some("gpiochip:/dev/gpiochip1:7:low")),
        ("atx_wins_enabled", &atx_wins_enabled_db, Some("gpiochip:/dev/gpiochip1:9:high")),
        ("atx_wins_disabled", &atx_wins_disabled_db, None),
        ("app_config_wins_disabled", &app_config_wins_disabled_db, None),
        ("malformed_atx_falls_back", &malformed_atx_falls_back_db, Some("gpiochip:/dev/gpiochip1:7:low")),
        ("generic_key", &generic_key_db, Some("gpiochip:/dev/gpiochip1:11:low")),
        ("without_rowid", &without_rowid_db, Some("gpiochip:/dev/gpiochip1:11:low")),
        ("disabled", &disabled_db, None),
        ("serial", &serial_db, None),
    ] {
        let py_raw = query_onekvm_atx_raw_json_from_db(db_path)
            .unwrap_or_else(|| panic!("{label} python query returned None"));
        assert_no_secrets(&format!("{label}[py]"), &py_raw);
        let py_cfg = read_onekvm_atx_config_from_db(db_path);
        assert_eq!(
            py_cfg.as_ref().and_then(|c| c.power.as_deref()),
            expected_power,
            "{label}[py] power mismatch"
        );
        if let Some(c) = &py_cfg {
            assert_eq!(c.reset, None);
            assert_eq!(c.power_led, None);
            assert_eq!(c.hdd_led, None);
        }

        let sql_raw = run_sqlite3_fallback(db_path)
            .unwrap_or_else(|| panic!("{label} sqlite3 fallback returned None"));
        assert_no_secrets(&format!("{label}[sqlite3]"), &sql_raw);
        let sql_cfg = parse_onekvm_atx_config_json(&sql_raw);
        assert_eq!(
            sql_cfg.as_ref().and_then(|c| c.power.as_deref()),
            expected_power,
            "{label}[sqlite3] power mismatch"
        );
        if let Some(c) = &sql_cfg {
            assert_eq!(c.reset, None);
            assert_eq!(c.power_led, None);
            assert_eq!(c.hdd_led, None);
        }
    }

    // Empty table and app_config without atx return None on both paths.
    for (label, db_path) in [("empty", &empty_db), ("missing_atx", &missing_atx_db)] {
        assert!(
            query_onekvm_atx_raw_json_from_db(db_path).is_none(),
            "{label}[py] expected None"
        );
        assert!(
            run_sqlite3_fallback(db_path).is_none(),
            "{label}[sqlite3] expected None"
        );
    }

    // name/value, atx-column, and multi-column variants via Python path.
    for (label, db_path, expected_power) in [
        ("name_val_app_config", &name_val_app_config_db, "gpiochip:/dev/gpiochip1:7:low"),
        ("name_val_atx_wins", &name_val_atx_wins_db, "gpiochip:/dev/gpiochip1:9:high"),
        ("name_val_generic", &name_val_generic_db, "gpiochip:/dev/gpiochip1:11:low"),
        ("atx_col_non_json", &atx_col_non_json_db, "gpiochip:/dev/gpiochip1:7:low"),
        ("multi_col_non_json", &multi_col_non_json_db, "gpiochip:/dev/gpiochip1:7:low"),
    ] {
        let raw = query_onekvm_atx_raw_json_from_db(db_path)
            .unwrap_or_else(|| panic!("{label} python query returned None"));
        assert_no_secrets(label, &raw);
        let cfg = read_onekvm_atx_config_from_db(db_path)
            .unwrap_or_else(|| panic!("{label} expected parsed config"));
        assert_eq!(cfg.power.as_deref(), Some(expected_power), "{label} power mismatch");
        assert_eq!(cfg.reset, None);
        assert_eq!(cfg.power_led, None);
        assert_eq!(cfg.hdd_led, None);
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn h264_auto_recovers_after_transient_failure_and_emits_fresh_idr_from_cached_frame() {
    use super::encoder::{FfmpegCapabilities, HostProfile, KvmEncoderBackend, KvmEncoderOptions};
    use std::os::unix::fs::PermissionsExt;

    struct NotifyChangeMockDriver {
        first: (Vec<u8>, u32, u32),
        second: (Vec<u8>, u32, u32),
        release_second: Arc<tokio::sync::Notify>,
    }

    impl driver::KvmDriver for NotifyChangeMockDriver {
        fn driver_id(&self) -> &'static str { "mock-notify" }
        fn backend_id(&self) -> String { "onekvm".to_string() }
        fn has_explicit_configuration(&self) -> bool { true }
        fn probe(&self) -> futures_util::future::BoxFuture<'_, driver::KvmProbeResult> {
            Box::pin(async {
                driver::KvmProbeResult {
                    available: true,
                    backend: Some("onekvm".to_string()),
                    video_mjpeg: true,
                    hid: true,
                    ..Default::default()
                }
            })
        }
        fn snapshot(&self) -> futures_util::future::BoxFuture<'_, Result<driver::KvmCapturedFrame, KvmError>> {
            let (jpg, w, h) = self.first.clone();
            Box::pin(async move {
                Ok(driver::KvmCapturedFrame { jpeg_bytes: jpg, width: Some(w), height: Some(h) })
            })
        }
        fn start_stream(
            &self,
            frame_tx: mpsc::Sender<Result<driver::KvmCapturedFrame, KvmError>>,
            mut stop_rx: watch::Receiver<bool>,
        ) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
            let first = self.first.clone();
            let second = self.second.clone();
            let release = Arc::clone(&self.release_second);
            Box::pin(async move {
                let _ = frame_tx.send(Ok(driver::KvmCapturedFrame {
                    jpeg_bytes: first.0,
                    width: Some(first.1),
                    height: Some(first.2),
                })).await;
                tokio::select! {
                    _ = release.notified() => {
                        let _ = frame_tx.send(Ok(driver::KvmCapturedFrame {
                            jpeg_bytes: second.0,
                            width: Some(second.1),
                            height: Some(second.2),
                        })).await;
                    }
                    _ = stop_rx.changed() => return Ok(()),
                }
                while !*stop_rx.borrow() {
                    if stop_rx.changed().await.is_err() {
                        break;
                    }
                }
                Ok(())
            })
        }
        fn send_hid(&self, _: driver::KvmHidCommand) -> futures_util::future::BoxFuture<'_, Result<(), KvmError>> {
            Box::pin(async { Ok(()) })
        }
        fn msd(&self, _: driver::KvmMsdRequest) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
        fn atx(&self, _: String) -> futures_util::future::BoxFuture<'_, Result<Value, KvmError>> {
            Box::pin(async { Ok(json!({})) })
        }
    }

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-autorec-ok-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let count_file = dir.join("spawn_count.txt");
    let mock_ffmpeg = dir.join("mock-ffmpeg");
    let script = format!(
        r#"#!/usr/bin/env python3
import os, sys, time
cf = {cf:?}
n = int(open(cf).read().strip() or "0") if os.path.exists(cf) else 0
n += 1
with open(cf, "w") as f:
    f.write(str(n))
def read_frame():
    buf = b""
    while True:
        chunk = sys.stdin.buffer.read1(65536)
        if not chunk:
            return None
        buf += chunk
        if b"Content-Length:" in buf and b"\r\n\r\n" in buf:
            hdr_end = buf.find(b"\r\n\r\n")
            hdr = buf[:hdr_end].decode("ascii", "ignore")
            for line in hdr.split("\r\n"):
                if line.lower().startswith("content-length:"):
                    clen = int(line.split(":", 1)[1].strip())
                    body_start = hdr_end + 4
                    while len(buf) < body_start + clen + 2:
                        more = sys.stdin.buffer.read1(65536)
                        if not more:
                            return None
                        buf += more
                    return buf[body_start:body_start + clen]
# Attempt 1: consume first frame completely, then exit asynchronously BEFORE emitting any AU.
read_frame()
if n == 1:
    sys.stderr.write("transient async encoder failure\n")
    sys.stderr.flush()
    sys.exit(1)
def flv_tag(body):
    sz = len(body)
    return bytes([9, (sz >> 16) & 0xff, (sz >> 8) & 0xff, sz & 0xff, 0, 0, 0, 0, 0, 0, 0]) + body + (11 + sz).to_bytes(4, "big")
flv_hdr = b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00"
seq0 = bytes([0x17, 0x00, 0x00, 0x00, 0x00, 0x01, 0x42, 0xC0, 0x1F, 0xFF, 0xE1, 0x00, 0x04, 0x67, 0x42, 0xC0, 0x1F, 0x01, 0x00, 0x04, 0x68, 0xCE, 0x3C, 0x80])
idr = bytes([0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 3, 0x65, 0x88, 0x84])
pframe = bytes([0x27, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 3, 0x41, 0x9a, 0x01])
sys.stdout.buffer.write(flv_hdr + flv_tag(seq0) + flv_tag(idr))
sys.stdout.buffer.flush()
# Wait for a changed frame, then emit a P-frame.
if read_frame() is not None:
    sys.stdout.buffer.write(flv_tag(pframe))
    sys.stdout.buffer.flush()
while sys.stdin.buffer.read1(4096):
    time.sleep(0.05)
"#,
        cf = count_file.to_string_lossy().to_string(),
    );
    std::fs::write(&mock_ffmpeg, script).unwrap();
    std::fs::set_permissions(&mock_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    // Only ONE frame is emitted until `release_second` is notified: proves both
    // (a) async failure immediately emits cached MJPEG without waiting for next capture frame, and
    // (b) auto-recovery re-seeds cached frame to emit a fresh IDR without any new capture frame.
    let f1 = minimal_jpeg_with_dimensions(640, 360);
    let mut f2 = f1.clone();
    f2.push(0x42);
    let release_second = Arc::new(tokio::sync::Notify::new());
    let (_auth_tx, auth_rx) = tokio::sync::watch::channel(true);
    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(NotifyChangeMockDriver {
            first: (f1, 640, 360),
            second: (f2, 640, 360),
            release_second: Arc::clone(&release_second),
        }),
        KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    plugin.video.set_host_profile_for_test(HostProfile {
        cpu_cores: 8,
        arch: "x64".to_string(),
        mem_total_mib: Some(8192),
        mem_available_mib: Some(4096),
    });
    plugin.video.set_encoder_caps_for_test(FfmpegCapabilities {
        ffmpeg_bin: Some(mock_ffmpeg.to_string_lossy().to_string()),
        selected_h264: Some(KvmEncoderBackend::FfmpegVaapi),
        available_h264_encoders: vec![KvmEncoderBackend::FfmpegVaapi],
        vaapi_device: Some("/dev/dri/renderD128".to_string()),
        ..Default::default()
    });
    plugin.video.set_mem_available_probe_for_test(Arc::new(|| Some(4096)));
    plugin.video.set_h264_recovery_timings_for_test(
        vec![Duration::from_millis(180), Duration::from_millis(360)],
        Duration::from_secs(60),
        2,
    );

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let q = plugin.frame_queue();
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-ar", "requestId": "rar", "codec": "h264", "fps": 10 }),
        &out_tx,
        &auth_rx,
    );
    let init = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(init["codec"], json!(KVM_VIDEO_CODEC_H264));

    // Wait for async failure to emit MJPEG state AND immediately emit a cached JPEG frame
    // even though no second capture frame has been sent.
    let mut saw_mjpeg_state = false;
    let d_trip = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < d_trip {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(150), out_rx.recv()).await {
            if ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_MJPEG) {
                saw_mjpeg_state = true;
                break;
            }
        }
    }
    assert!(saw_mjpeg_state, "async failure must fall back to MJPEG first");
    let fallback_jpeg = timeout(Duration::from_millis(150), q.pop())
        .await
        .expect("async failure after write_jpeg must immediately emit cached JPEG without waiting for next capture")
        .expect("queue must remain open");
    assert_eq!(fallback_jpeg.mime_type.as_str(), KVM_FRAME_MIME_JPEG);

    // Wait for auto-recovery state (still NO new capture frame delivered).
    let mut saw_recovered_h264 = false;
    let d_rec = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < d_rec {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(150), out_rx.recv()).await {
            if ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_H264) {
                saw_recovered_h264 = true;
                assert!(
                    ev.get("message")
                        .and_then(|v| v.as_str())
                        .is_some_and(|m| m.contains("Automatically recovering")),
                    "expected auto recovery message, got {ev}"
                );
                break;
            }
        }
    }
    assert!(saw_recovered_h264, "H.264 must automatically recover after backoff");

    // Verify a fresh H.264 IDR frame is emitted strictly from the re-seeded cached frame.
    let mut saw_h264_idr = false;
    let f_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < f_deadline {
        if let Ok(Some(frame)) = timeout(Duration::from_millis(200), q.pop()).await {
            if frame.mime_type.as_str() == KVM_FRAME_MIME_H264 && frame.keyframe == Some(true) {
                saw_h264_idr = true;
                break;
            }
        }
    }
    assert!(saw_h264_idr, "auto-recovered H.264 must emit a fresh IDR from cached frame");
    assert_eq!(std::fs::read_to_string(&count_file).unwrap().trim(), "2");

    // Now release the changed frame and verify a P-frame flows cleanly.
    release_second.notify_one();
    let mut saw_pframe = false;
    let p_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < p_deadline {
        if let Ok(Some(frame)) = timeout(Duration::from_millis(200), q.pop()).await {
            if frame.mime_type.as_str() == KVM_FRAME_MIME_H264 && frame.keyframe == Some(false) {
                saw_pframe = true;
                break;
            }
        }
    }
    assert!(saw_pframe, "changed frame after recovery must emit an H.264 P-frame");

    plugin.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn h264_auto_recovery_aborts_cleanly_if_session_stopped_while_waiting_for_cached_frame() {
    use super::encoder::{FfmpegCapabilities, HostProfile, KvmEncoderBackend, KvmEncoderOptions};
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-autorec-gate-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let mock_ffmpeg = dir.join("mock-ffmpeg");
    std::fs::write(&mock_ffmpeg, "#!/bin/sh\nexit 1\n").unwrap();
    std::fs::set_permissions(&mock_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    let f1 = minimal_jpeg_with_dimensions(640, 360);
    let (_auth_tx, auth_rx) = tokio::sync::watch::channel(true);
    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(SequenceMockDriver {
            frames: vec![(f1.clone(), 640, 360)],
            latest_raw: f1,
            frame_interval: Duration::from_millis(40),
            repeat_tail: false,
            fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        }),
        KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    plugin.video.set_host_profile_for_test(HostProfile {
        cpu_cores: 8,
        arch: "x64".to_string(),
        mem_total_mib: Some(8192),
        mem_available_mib: Some(4096),
    });
    plugin.video.set_encoder_caps_for_test(FfmpegCapabilities {
        ffmpeg_bin: Some(mock_ffmpeg.to_string_lossy().to_string()),
        selected_h264: Some(KvmEncoderBackend::FfmpegVaapi),
        available_h264_encoders: vec![KvmEncoderBackend::FfmpegVaapi],
        vaapi_device: Some("/dev/dri/renderD128".to_string()),
        ..Default::default()
    });
    plugin.video.set_mem_available_probe_for_test(Arc::new(|| Some(4096)));
    plugin.video.set_h264_recovery_timings_for_test(
        vec![Duration::from_millis(80)],
        Duration::from_secs(60),
        2,
    );

    let hooks = super::video::H264RecoveryTestHooks::default();
    let entered_cache_wait = Arc::clone(&hooks.entered_cache_wait);
    let exited_stale = Arc::clone(&hooks.exited_stale);
    plugin.video.set_h264_recovery_test_hooks(hooks);

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let q = plugin.frame_queue();
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-gate", "requestId": "rgate", "codec": "h264", "fps": 10 }),
        &out_tx,
        &auth_rx,
    );
    let init = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(init["codec"], json!(KVM_VIDEO_CODEC_H264));

    // Wait for fallback to MJPEG (scheduling auto-recovery at +80ms) AND confirm fallback JPEG arrived.
    let mut tripped = false;
    let d = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < d {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(150), out_rx.recv()).await {
            if ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_MJPEG) {
                tripped = true;
                break;
            }
        }
    }
    assert!(tripped, "expected trip to MJPEG");
    let fb_jpeg = timeout(Duration::from_millis(200), q.pop())
        .await
        .expect("fallback JPEG must be enqueued before gating recovery")
        .expect("queue must remain open");
    assert_eq!(fb_jpeg.mime_type.as_str(), KVM_FRAME_MIME_JPEG);

    // Hold latest_frame lock BEFORE recovery deadline and synchronize deterministically on
    // `entered_cache_wait` so the recovery task is provably parked at `latest_frame.lock().await`.
    let latest_arc = plugin.video.latest_frame_for_test();
    let latest_guard = latest_arc.lock().await;
    timeout(Duration::from_secs(2), entered_cache_wait.notified())
        .await
        .expect("recovery task must reach latest_frame.lock().await");

    // Pin stop_all() and poll until Pending, verifying viewer_count == 0 / runtime revoked
    // while KEEPING stop_fut alive (do NOT let stop_taken_session's 750ms abort fire).
    let stop_fut = plugin.video.stop_all();
    tokio::pin!(stop_fut);
    assert!(
        timeout(Duration::from_millis(20), &mut stop_fut).await.is_err(),
        "stop_all() must remain pending while recovery task holds inside attempt_h264_recovery"
    );
    let (streaming, viewer_count) = plugin.video.runtime_active_and_viewers_for_test().await;
    assert_eq!(viewer_count, 0, "stop_all must have cleared viewers before waiting on task exit");
    assert!(!streaming, "stop_all must have cleared runtime before waiting on task exit");

    // Release latest_frame lock while stop_fut is still alive and assert NATURAL exit (< 500ms,
    // well before the 750ms abort watchdog) via the stale-generation check.
    let released_at = std::time::Instant::now();
    drop(latest_guard);
    timeout(Duration::from_millis(500), &mut stop_fut)
        .await
        .expect("recovery task must exit naturally once latest_frame lock is released");
    assert!(
        released_at.elapsed() < Duration::from_millis(500),
        "expected natural exit before 750ms abort timeout, took {:?}",
        released_at.elapsed()
    );
    assert!(
        exited_stale.load(std::sync::atomic::Ordering::Acquire),
        "attempt_h264_recovery must re-check generation after acquiring latest_frame and exit stale"
    );

    // Inspect EVERY message and frame emitted after trip (NO unconditional drain/clear!).
    while let Ok(ev) = out_rx.try_recv() {
        assert_ne!(
            ev.get("codec").and_then(|v| v.as_str()),
            Some(KVM_VIDEO_CODEC_H264),
            "stopped session must NEVER emit stale H.264 state: {ev}"
        );
    }
    assert_eq!(q.len(), 0, "stopped session must NEVER enqueue stale recovery frames");

    plugin.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn h264_auto_recovery_stops_after_bounded_retries_and_allows_manual_h264_retry() {
    use super::encoder::{FfmpegCapabilities, HostProfile, KvmEncoderBackend, KvmEncoderOptions};
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-autorec-cap-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let count_file = dir.join("spawn_count.txt");
    let mock_ffmpeg = dir.join("mock-ffmpeg");
    let script = format!(
        r#"#!/usr/bin/env python3
import os, sys, time
cf = {cf:?}
n = int(open(cf).read().strip() or "0") if os.path.exists(cf) else 0
n += 1
with open(cf, "w") as f:
    f.write(str(n))
if n <= 3:
    sys.stderr.write("persistent encoder failure\n")
    sys.stderr.flush()
    sys.exit(1)
def flv_tag(body):
    sz = len(body)
    return bytes([9, (sz >> 16) & 0xff, (sz >> 8) & 0xff, sz & 0xff, 0, 0, 0, 0, 0, 0, 0]) + body + (11 + sz).to_bytes(4, "big")
flv_hdr = b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00"
seq0 = bytes([0x17, 0x00, 0x00, 0x00, 0x00, 0x01, 0x42, 0xC0, 0x1F, 0xFF, 0xE1, 0x00, 0x04, 0x67, 0x42, 0xC0, 0x1F, 0x01, 0x00, 0x04, 0x68, 0xCE, 0x3C, 0x80])
idr = bytes([0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 3, 0x65, 0x88, 0x84])
sys.stdin.buffer.read1(4096)
sys.stdout.buffer.write(flv_hdr + flv_tag(seq0) + flv_tag(idr))
sys.stdout.buffer.flush()
while sys.stdin.buffer.read1(4096):
    time.sleep(0.05)
"#,
        cf = count_file.to_string_lossy().to_string(),
    );
    std::fs::write(&mock_ffmpeg, script).unwrap();
    std::fs::set_permissions(&mock_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    let f1 = minimal_jpeg_with_dimensions(640, 360);
    let (_auth_tx, auth_rx) = tokio::sync::watch::channel(true);
    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(SequenceMockDriver {
            frames: vec![(f1.clone(), 640, 360)],
            latest_raw: f1,
            frame_interval: Duration::from_millis(40),
            repeat_tail: true,
            fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        }),
        KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    plugin.video.set_host_profile_for_test(HostProfile {
        cpu_cores: 8,
        arch: "x64".to_string(),
        mem_total_mib: Some(8192),
        mem_available_mib: Some(4096),
    });
    plugin.video.set_encoder_caps_for_test(FfmpegCapabilities {
        ffmpeg_bin: Some(mock_ffmpeg.to_string_lossy().to_string()),
        selected_h264: Some(KvmEncoderBackend::FfmpegVaapi),
        available_h264_encoders: vec![KvmEncoderBackend::FfmpegVaapi],
        vaapi_device: Some("/dev/dri/renderD128".to_string()),
        ..Default::default()
    });
    plugin.video.set_mem_available_probe_for_test(Arc::new(|| Some(4096)));
    // 2 auto retries => 3 total spawns (initial + retry 1 + retry 2), then exhausted.
    plugin.video.set_h264_recovery_timings_for_test(
        vec![Duration::from_millis(80), Duration::from_millis(120)],
        Duration::from_secs(60),
        2,
    );

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-cap", "requestId": "rcap", "codec": "h264", "fps": 10 }),
        &out_tx,
        &auth_rx,
    );

    let mut mjpeg_trips = 0usize;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline && mjpeg_trips < 3 {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(200), out_rx.recv()).await {
            if ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_MJPEG) {
                mjpeg_trips += 1;
            }
        }
    }
    assert_eq!(mjpeg_trips, 3, "expected initial + 2 auto retries to trip to MJPEG");
    assert_eq!(std::fs::read_to_string(&count_file).unwrap().trim(), "3");

    // Wait well past max backoff: must NOT spawn a 4th automatic attempt.
    tokio::time::sleep(Duration::from_millis(360)).await;
    assert_eq!(
        std::fs::read_to_string(&count_file).unwrap().trim(),
        "3",
        "exhausted auto-recovery must stop retrying and stay on MJPEG"
    );

    // Explicit manual H.264 click MUST still trigger a fresh attempt (#4) and recover.
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-cap", "requestId": "rmanual", "codec": "h264", "fps": 10 }),
        &out_tx,
        &auth_rx,
    );
    let mut manual_h264 = false;
    let m_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < m_deadline {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(200), out_rx.recv()).await {
            if ev.get("requestId").and_then(|v| v.as_str()) == Some("rmanual")
                && ev.get("codec").and_then(|v| v.as_str()) == Some(KVM_VIDEO_CODEC_H264)
            {
                manual_h264 = true;
                break;
            }
        }
    }
    assert!(manual_h264, "manual H.264 click must still recover after auto-recovery exhaustion");
    let wait_spawn = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < wait_spawn {
        if std::fs::read_to_string(&count_file).ok().as_deref().map(str::trim) == Some("4") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(std::fs::read_to_string(&count_file).unwrap().trim(), "4");

    plugin.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn h264_auto_recovery_resets_backoff_count_after_stable_window() {
    use super::encoder::{FfmpegCapabilities, HostProfile, KvmEncoderBackend, KvmEncoderOptions};
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-autorec-rst-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let count_file = dir.join("spawn_count.txt");
    let fail_second_flag = dir.join("fail_second");
    let mock_ffmpeg = dir.join("mock-ffmpeg");
    let script = format!(
        r#"#!/usr/bin/env python3
import os, sys, time
cf = {cf:?}
fs = {fs:?}
n = int(open(cf).read().strip() or "0") if os.path.exists(cf) else 0
n += 1
with open(cf, "w") as f:
    f.write(str(n))
if n == 1:
    sys.stderr.write("first transient failure\n")
    sys.stderr.flush()
    sys.exit(1)
def flv_tag(body):
    sz = len(body)
    return bytes([9, (sz >> 16) & 0xff, (sz >> 8) & 0xff, sz & 0xff, 0, 0, 0, 0, 0, 0, 0]) + body + (11 + sz).to_bytes(4, "big")
flv_hdr = b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00"
seq0 = bytes([0x17, 0x00, 0x00, 0x00, 0x00, 0x01, 0x42, 0xC0, 0x1F, 0xFF, 0xE1, 0x00, 0x04, 0x67, 0x42, 0xC0, 0x1F, 0x01, 0x00, 0x04, 0x68, 0xCE, 0x3C, 0x80])
idr = bytes([0x17, 0x01, 0x00, 0x00, 0x00, 0, 0, 0, 3, 0x65, 0x88, 0x84])
sys.stdin.buffer.read1(4096)
sys.stdout.buffer.write(flv_hdr + flv_tag(seq0) + flv_tag(idr))
sys.stdout.buffer.flush()
while True:
    if n == 2 and os.path.exists(fs):
        sys.stderr.write("second transient failure after stability\n")
        sys.stderr.flush()
        sys.exit(1)
    time.sleep(0.06)
    sys.stdout.buffer.write(flv_tag(idr))
    sys.stdout.buffer.flush()
"#,
        cf = count_file.to_string_lossy().to_string(),
        fs = fail_second_flag.to_string_lossy().to_string(),
    );
    std::fs::write(&mock_ffmpeg, script).unwrap();
    std::fs::set_permissions(&mock_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    let f1 = minimal_jpeg_with_dimensions(640, 360);
    let (_auth_tx, auth_rx) = tokio::sync::watch::channel(true);
    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(SequenceMockDriver {
            frames: vec![(f1.clone(), 640, 360)],
            latest_raw: f1,
            frame_interval: Duration::from_millis(40),
            repeat_tail: true,
            fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        }),
        KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    plugin.video.set_host_profile_for_test(HostProfile {
        cpu_cores: 8,
        arch: "x64".to_string(),
        mem_total_mib: Some(8192),
        mem_available_mib: Some(4096),
    });
    plugin.video.set_encoder_caps_for_test(FfmpegCapabilities {
        ffmpeg_bin: Some(mock_ffmpeg.to_string_lossy().to_string()),
        selected_h264: Some(KvmEncoderBackend::FfmpegVaapi),
        available_h264_encoders: vec![KvmEncoderBackend::FfmpegVaapi],
        vaapi_device: Some("/dev/dri/renderD128".to_string()),
        ..Default::default()
    });
    plugin.video.set_mem_available_probe_for_test(Arc::new(|| Some(4096)));
    // Only 1 backoff slot! If the counter was NOT reset after stability, the 2nd trip would be exhausted.
    plugin.video.set_h264_recovery_timings_for_test(
        vec![Duration::from_millis(80)],
        Duration::from_millis(160),
        2,
    );

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let q = plugin.frame_queue();
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-rst", "requestId": "rrst", "codec": "h264", "fps": 10 }),
        &out_tx,
        &auth_rx,
    );

    // Wait until attempt 2 auto-recovers.
    let mut recovered_once = false;
    let d1 = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < d1 {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(200), out_rx.recv()).await {
            if ev.get("message")
                .and_then(|v| v.as_str())
                .is_some_and(|m| m.contains("Automatically recovering"))
            {
                recovered_once = true;
                break;
            }
        }
    }
    assert!(recovered_once, "first failure must auto-recover (attempt 2)");

    // Synchronize on actual H.264 AUs AND elapsed stable window (>= 160ms, >= 3 AUs)
    // rather than sleeping blindly.
    let recovered_at = std::time::Instant::now();
    let mut aus_after_recover = 0u64;
    let stab_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < stab_deadline {
        if let Ok(Some(frame)) = timeout(Duration::from_millis(120), q.pop()).await {
            if frame.mime_type.as_str() == KVM_FRAME_MIME_H264 {
                aus_after_recover += 1;
            }
        }
        if aus_after_recover >= 3 && recovered_at.elapsed() >= Duration::from_millis(180) {
            break;
        }
    }
    assert!(
        aus_after_recover >= 3 && recovered_at.elapsed() >= Duration::from_millis(160),
        "expected >=3 H.264 AUs across >=160ms stable window, got aus={aus_after_recover} elapsed={:?}",
        recovered_at.elapsed()
    );
    // Trigger a 2nd transient failure; because counter reset, it MUST auto-recover again (attempt 3).
    std::fs::write(&fail_second_flag, "1").unwrap();

    let mut recovered_twice = false;
    let d2 = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < d2 {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(200), out_rx.recv()).await {
            if ev.get("message")
                .and_then(|v| v.as_str())
                .is_some_and(|m| m.contains("Automatically recovering"))
            {
                recovered_twice = true;
                break;
            }
        }
    }
    assert!(
        recovered_twice,
        "after stable window, consecutive_h264_trips must reset so a later fault auto-recovers again"
    );
    let wait_spawn = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < wait_spawn {
        if std::fs::read_to_string(&count_file).ok().as_deref().map(str::trim) == Some("3") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(std::fs::read_to_string(&count_file).unwrap().trim(), "3");

    plugin.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn explicit_mjpeg_session_never_auto_upgrades_to_h264() {
    use super::encoder::{FfmpegCapabilities, HostProfile, KvmEncoderBackend, KvmEncoderOptions};
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("imcodes-kvm-mjpeg-stay-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let count_file = dir.join("spawn_count.txt");
    let mock_ffmpeg = dir.join("mock-ffmpeg");
    let script = format!(
        "#!/bin/sh\necho 1 >> \"{cf}\"\nexit 1\n",
        cf = count_file.display()
    );
    std::fs::write(&mock_ffmpeg, script).unwrap();
    std::fs::set_permissions(&mock_ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();

    let f1 = minimal_jpeg_with_dimensions(640, 360);
    let (_auth_tx, auth_rx) = tokio::sync::watch::channel(true);
    let plugin = Arc::new(KvmPlugin::from_driver_with_encoder_opts(
        Arc::new(SequenceMockDriver {
            frames: vec![(f1.clone(), 640, 360)],
            latest_raw: f1,
            frame_interval: Duration::from_millis(40),
            repeat_tail: true,
            fail_stream: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            hid_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        }),
        KvmEncoderOptions {
            ffmpeg_path: Some(mock_ffmpeg.to_string_lossy().to_string()),
            allow_constrained_1080p: false,
        },
    ));
    plugin.video.set_host_profile_for_test(HostProfile {
        cpu_cores: 8,
        arch: "x64".to_string(),
        mem_total_mib: Some(8192),
        mem_available_mib: Some(4096),
    });
    plugin.video.set_encoder_caps_for_test(FfmpegCapabilities {
        ffmpeg_bin: Some(mock_ffmpeg.to_string_lossy().to_string()),
        selected_h264: Some(KvmEncoderBackend::FfmpegVaapi),
        available_h264_encoders: vec![KvmEncoderBackend::FfmpegVaapi],
        vaapi_device: Some("/dev/dri/renderD128".to_string()),
        ..Default::default()
    });
    plugin.video.set_h264_recovery_timings_for_test(
        vec![Duration::from_millis(60)],
        Duration::from_secs(60),
        2,
    );

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    plugin.dispatch_command(
        KVM_MSG_START,
        &json!({ "type": KVM_MSG_START, "viewerId": "v-mj", "requestId": "rmj", "codec": "mjpeg", "fps": 10 }),
        &out_tx,
        &auth_rx,
    );
    let init = timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(init["codec"], json!(KVM_VIDEO_CODEC_MJPEG));

    let hold_until = tokio::time::Instant::now() + Duration::from_millis(250);
    while tokio::time::Instant::now() < hold_until {
        if let Ok(Some(ev)) = timeout(Duration::from_millis(60), out_rx.recv()).await {
            assert_ne!(
                ev.get("codec").and_then(|v| v.as_str()),
                Some(KVM_VIDEO_CODEC_H264),
                "explicit MJPEG session must never auto-upgrade to H.264: {ev}"
            );
        }
    }
    assert!(!count_file.exists(), "explicit MJPEG session must never spawn H.264 encoder");

    plugin.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn v4l2_capture_drain_keeps_newest_requeues_stale_and_drops_on_full() {
    use super::driver::KvmCapturedFrame;
    use super::v4l2_capture::{
        drain_latest_ready_buffer, try_send_frame_nonblocking, CaptureSendOutcome,
    };

    // Multiple ready buffers + empty buffer + EAGAIN: keep newest valid buffer, requeue stale/empty.
    let mut dq_seq = std::collections::VecDeque::from([
        Ok((1, 200)),
        Ok((3, 0)),
        Ok((2, 300)),
        #[cfg(unix)]
        Err(std::io::Error::from_raw_os_error(libc::EAGAIN)),
        #[cfg(not(unix))]
        Err(std::io::Error::new(std::io::ErrorKind::WouldBlock, "would block")),
    ]);
    let mut requeued = Vec::new();
    let (latest, err) = drain_latest_ready_buffer(
        (0, 100),
        || dq_seq.pop_front().unwrap(),
        |idx| {
            requeued.push(idx);
            Ok(())
        },
    );
    assert!(err.is_none());
    assert_eq!(latest, Some((2, 300)));
    assert_eq!(requeued, vec![0, 3, 1]);

    // Fatal DQBUF error while draining still preserves latest valid buffer and surfaces the error.
    let mut dq_err = std::collections::VecDeque::from([
        Ok((1, 200)),
        Err(std::io::Error::new(std::io::ErrorKind::Other, "device vanished")),
    ]);
    let mut requeued_err = Vec::new();
    let (latest_err, surfaced) = drain_latest_ready_buffer(
        (0, 100),
        || dq_err.pop_front().unwrap(),
        |idx| {
            requeued_err.push(idx);
            Ok(())
        },
    );
    assert_eq!(latest_err, Some((1, 200)));
    assert_eq!(requeued_err, vec![0]);
    assert!(surfaced.is_some());

    // Non-blocking frame delivery drops immediately when channel is full and respects stop/closed.
    let (tx, rx) = mpsc::channel::<Result<KvmCapturedFrame, KvmError>>(1);
    let (stop_tx, stop_rx) = watch::channel(false);
    let mk_frame = |tag: u8| KvmCapturedFrame {
        jpeg_bytes: vec![tag],
        width: Some(16),
        height: Some(16),
    };
    assert_eq!(
        try_send_frame_nonblocking(&tx, mk_frame(1), &stop_rx),
        CaptureSendOutcome::Sent
    );
    assert_eq!(
        try_send_frame_nonblocking(&tx, mk_frame(2), &stop_rx),
        CaptureSendOutcome::DroppedFull
    );
    let _ = stop_tx.send(true);
    assert_eq!(
        try_send_frame_nonblocking(&tx, mk_frame(3), &stop_rx),
        CaptureSendOutcome::Closed
    );
    let _ = stop_tx.send(false);
    drop(rx);
    assert_eq!(
        try_send_frame_nonblocking(&tx, mk_frame(4), &stop_rx),
        CaptureSendOutcome::Closed
    );
}

#[test]
fn raw_rx_drain_keeps_latest_counts_drops_and_preserves_trailing_error() {
    use super::driver::KvmCapturedFrame;
    use super::video::{drain_raw_rx_latest, DrainedRawFrame};

    let (tx, mut rx) = mpsc::channel::<Result<KvmCapturedFrame, KvmError>>(4);
    let mk = |tag: u8| KvmCapturedFrame {
        jpeg_bytes: vec![tag],
        width: Some(32),
        height: Some(32),
    };
    tx.try_send(Ok(mk(2))).unwrap();
    tx.try_send(Err(KvmError::new(KVM_ERROR_STREAMER_UNAVAILABLE, "boom")))
        .unwrap();

    match drain_raw_rx_latest(Some(Ok(mk(1))), &mut rx) {
        DrainedRawFrame::Frame {
            frame,
            dropped,
            trailing_err,
        } => {
            assert_eq!(frame.jpeg_bytes, vec![2]);
            assert_eq!(dropped, 1);
            assert_eq!(
                trailing_err.as_ref().map(|e| e.code),
                Some(KVM_ERROR_STREAMER_UNAVAILABLE)
            );
        }
        other => panic!("expected DrainedRawFrame::Frame, got {}", match other {
            DrainedRawFrame::Err(_) => "Err",
            DrainedRawFrame::Closed => "Closed",
            DrainedRawFrame::Frame { .. } => "Frame",
        }),
    }

    assert!(matches!(
        drain_raw_rx_latest(
            Some(Err(KvmError::new(KVM_ERROR_STREAMER_UNAVAILABLE, "direct"))),
            &mut rx
        ),
        DrainedRawFrame::Err(_)
    ));
    assert!(matches!(
        drain_raw_rx_latest(None, &mut rx),
        DrainedRawFrame::Closed
    ));
}

#[test]
fn fast_frame_fingerprint_detects_single_byte_and_length_changes_on_large_frame() {
    use super::video::fast_frame_fingerprint;

    let mut base = vec![0x5au8; 600 * 1024];
    for (i, b) in base.iter_mut().enumerate() {
        *b = (i.wrapping_mul(31) ^ (i >> 7)) as u8;
    }
    let fp_base = fast_frame_fingerprint(&base);
    assert_eq!(fp_base, fast_frame_fingerprint(&base));

    for idx in [0usize, 300 * 1024, base.len() - 1] {
        let mut flipped = base.clone();
        flipped[idx] ^= 0x01;
        assert_ne!(
            fp_base,
            fast_frame_fingerprint(&flipped),
            "1-byte flip at offset {idx} must change fingerprint"
        );
    }

    let mut with_zero_1 = base.clone();
    with_zero_1.push(0);
    assert_ne!(fp_base, fast_frame_fingerprint(&with_zero_1));

    let mut with_zero_8 = base.clone();
    with_zero_8.extend_from_slice(&[0u8; 8]);
    assert_ne!(fp_base, fast_frame_fingerprint(&with_zero_8));
    assert_ne!(
        fast_frame_fingerprint(&[]),
        fast_frame_fingerprint(&[0u8])
    );
}

#[test]
fn h264_pacing_ignores_idle_fps_while_mjpeg_preserves_idle_throttling() {
    use super::encoder::KvmVideoCodec;
    use super::video::compute_min_interval_ms;

    assert_eq!(
        compute_min_interval_ms(KvmVideoCodec::H264, 15, 2, 15, false),
        Duration::from_millis(66)
    );
    assert_eq!(
        compute_min_interval_ms(KvmVideoCodec::H264, 15, 2, 7, false),
        Duration::from_millis(142)
    );
    assert_eq!(
        compute_min_interval_ms(KvmVideoCodec::Mjpeg, 15, 2, 15, false),
        Duration::from_millis(500)
    );
    assert_eq!(
        compute_min_interval_ms(KvmVideoCodec::Mjpeg, 15, 2, 15, true),
        Duration::from_millis(66)
    );
}

#[test]
fn native_v4l2m2m_decode_workers_and_overload_step_up_hysteresis_and_non_backlog_pacing() {
    use super::encoder::{
        compute_encoder_plan, FfmpegCapabilities, HostProfile, KvmEncoderBackend, KvmVideoCodec,
        OverloadDecision, OverloadMonitor,
    };
    use super::v4l2_m2m::{compute_native_service_duration, select_native_au_duration};
    use std::time::Instant;

    // 4-core host gets 4 decode workers (clamped to 2..=4).
    let caps = FfmpegCapabilities {
        selected_h264: Some(KvmEncoderBackend::NativeV4l2m2m),
        available_h264_encoders: vec![KvmEncoderBackend::NativeV4l2m2m],
        v4l2_m2m_device: Some("/dev/video0".to_string()),
        ..Default::default()
    };
    for (cores, expected) in [(1usize, 2usize), (2, 2), (4, 4), (8, 4)] {
        let host = HostProfile {
            cpu_cores: cores,
            arch: "armv7".to_string(),
            mem_total_mib: Some(1024),
            mem_available_mib: Some(768),
        };
        let plan = compute_encoder_plan(
            &host,
            &caps,
            Some(KvmVideoCodec::Auto),
            15,
            None,
            None,
            None,
            false,
        );
        assert_eq!(plan.backend, KvmEncoderBackend::NativeV4l2m2m);
        assert_eq!(plan.threads, Some(expected), "cores={cores}");
    }

    // Effective service time ignores sparse inter-AU pacing gaps and excludes cold-start AU #0.
    let service = compute_native_service_duration(
        Duration::from_millis(25),
        Duration::from_millis(120),
        Duration::from_millis(40),
        4,
    );
    assert_eq!(service, Duration::from_millis(40));
    assert_eq!(
        select_native_au_duration(
            true,
            Some(service),
            Duration::from_millis(500),
            None,
            false
        ),
        None
    );
    assert_eq!(
        select_native_au_duration(
            false,
            Some(service),
            Duration::from_millis(90),
            Some(Duration::from_millis(450)),
            false
        ),
        Some(service)
    );
    assert_eq!(
        select_native_au_duration(
            false,
            None,
            Duration::from_millis(60),
            Some(Duration::from_millis(450)),
            false
        ),
        Some(Duration::from_millis(60))
    );

    // Step-up hysteresis: 5 -> 7 -> 10 -> 15 with cooldown, memory gate, and ceiling at initial_fps.
    let mut mon = OverloadMonitor::with_policy(15, false, false);
    let mut now = Instant::now();
    // Force step downs: 15 -> 7 -> 5.
    for expected in [7u64, 5] {
        let mut stepped = None;
        for _ in 0..3 {
            let d = mon.record_encode_duration_with_interval_at(
                Duration::from_millis(500),
                Duration::from_millis(66),
                now,
            );
            if matches!(d, OverloadDecision::StepDown { .. }) {
                stepped = Some(d);
            }
            now += Duration::from_millis(100);
        }
        assert!(matches!(stepped, Some(OverloadDecision::StepDown { new_fps, .. }) if new_fps == expected));
    }

    // Fast frames inside cooldown MUST NOT oscillate back up.
    for _ in 0..12 {
        assert_eq!(
            mon.record_encode_duration_with_interval_at(
                Duration::from_millis(20),
                Duration::from_millis(200),
                now,
            ),
            OverloadDecision::Ok
        );
        now += Duration::from_millis(50);
    }
    assert_eq!(mon.current_fps(), 5);

    // After cooldown, low memory blocks step-up.
    now += Duration::from_secs(6);
    assert_eq!(mon.record_mem_available(Some(80)), OverloadDecision::Ok);
    for _ in 0..12 {
        assert_eq!(
            mon.record_encode_duration_with_interval_at(
                Duration::from_millis(20),
                Duration::from_millis(200),
                now,
            ),
            OverloadDecision::Ok
        );
        now += Duration::from_millis(50);
    }
    assert_eq!(mon.current_fps(), 5);

    // Restore healthy memory and verify smooth recovery 5 -> 7 -> 10 -> 15, then clamp at 15.
    assert_eq!(mon.record_mem_available(Some(700)), OverloadDecision::Ok);
    for expected in [7u64, 10, 15] {
        now += Duration::from_secs(6);
        let mut last = OverloadDecision::Ok;
        for _ in 0..10 {
            last = mon.record_encode_duration_with_interval_at(
                Duration::from_millis(20),
                Duration::from_millis(66),
                now,
            );
            now += Duration::from_millis(20);
        }
        assert!(
            matches!(last, OverloadDecision::StepUp { new_fps, .. } if new_fps == expected),
            "expected StepUp to {expected}, got {last:?}"
        );
    }
    now += Duration::from_secs(10);
    for _ in 0..12 {
        assert_eq!(
            mon.record_encode_duration_with_interval_at(
                Duration::from_millis(10),
                Duration::from_millis(66),
                now,
            ),
            OverloadDecision::Ok
        );
    }
    assert_eq!(mon.current_fps(), 15);
}

#[cfg(target_os = "linux")]
#[test]
fn turbojpeg_planar_yuv_to_nv12_formats_alignment_downscale_and_errors() {
    use super::v4l2_m2m::decode_jpeg_to_nv12;
    use turbojpeg::{Compressor, Image, PixelFormat, Subsamp};

    let encode_split_rgb = |w: usize, h: usize, subsamp: Subsamp| -> Vec<u8> {
        let mut pixels = vec![0u8; w * h * 3];
        for y in 0..h {
            for x in 0..w {
                let off = (y * w + x) * 3;
                // Top half pure red (high Cr, low Cb), bottom half pure blue (high Cb, low Cr).
                if y < h / 2 {
                    pixels[off] = 255;
                    pixels[off + 1] = 0;
                    pixels[off + 2] = 0;
                } else {
                    pixels[off] = 0;
                    pixels[off + 1] = 0;
                    pixels[off + 2] = 255;
                }
            }
        }
        let img = Image {
            pixels: pixels.as_slice(),
            width: w,
            pitch: w * 3,
            height: h,
            format: PixelFormat::RGB,
        };
        let mut comp = Compressor::new().unwrap();
        comp.set_quality(95).unwrap();
        comp.set_subsamp(subsamp).unwrap();
        comp.compress_to_vec(img).unwrap()
    };

    let encode_gray = |w: usize, h: usize| -> Vec<u8> {
        let mut pixels = vec![0u8; w * h];
        for y in 0..h {
            for x in 0..w {
                pixels[y * w + x] = if y < h / 2 { 200 } else { 40 };
            }
        }
        let img = Image {
            pixels: pixels.as_slice(),
            width: w,
            pitch: w,
            height: h,
            format: PixelFormat::GRAY,
        };
        let mut comp = Compressor::new().unwrap();
        comp.set_quality(95).unwrap();
        comp.set_subsamp(Subsamp::Gray).unwrap();
        comp.compress_to_vec(img).unwrap()
    };

    let assert_split_chroma = |frame: &super::v4l2_m2m::Nv12Frame, label: &str| {
        let w = frame.width as usize;
        let h = frame.height as usize;
        assert_eq!(frame.data.len(), w * h + w * (h / 2), "{label}: bad NV12 size");
        let uv_off = w * h;
        // Sample safely at top/bottom edges away from the horizontal color seam.
        let top_cy = 0;
        let bot_cy = (h / 2).saturating_sub(1);
        let sample_cx = (w / 4).max(1).min((w / 2).saturating_sub(1));
        let top_idx = uv_off + top_cy * w + sample_cx * 2;
        let (top_cb, top_cr) = (frame.data[top_idx], frame.data[top_idx + 1]);
        assert!(
            top_cr > 190 && top_cb < 110,
            "{label}: expected red top half (low Cb, high Cr), got Cb={top_cb} Cr={top_cr}"
        );
        // Only check bottom chroma when height is large enough to have distinct bottom row.
        if bot_cy > top_cy + 1 {
            let bot_idx = uv_off + bot_cy * w + sample_cx * 2;
            let (bot_cb, bot_cr) = (frame.data[bot_idx], frame.data[bot_idx + 1]);
            assert!(
                bot_cb > 190 && bot_cr < 110,
                "{label}: expected blue bottom half (high Cb, low Cr), got Cb={bot_cb} Cr={bot_cr}"
            );
        }
    };

    // 1. All color subsamplings across odd, non-4-aligned, and 1366x768 dimensions.
    for (src_w, src_h, exp_w, exp_h) in [
        (19usize, 15usize, 18u32, 14u32),
        (62, 34, 62, 34),
        (1366, 768, 1366, 768),
    ] {
        for subsamp in [Subsamp::Sub2x1, Subsamp::Sub2x2, Subsamp::None] {
            let jpeg = encode_split_rgb(src_w, src_h, subsamp);
            let frame = decode_jpeg_to_nv12(&jpeg, 1920, 1080).unwrap();
            assert_eq!((frame.width, frame.height), (exp_w, exp_h));
            assert_split_chroma(&frame, &format!("{src_w}x{src_h} {subsamp:?}"));
        }

        let gray_jpeg = encode_gray(src_w, src_h);
        let gray_frame = decode_jpeg_to_nv12(&gray_jpeg, 1920, 1080).unwrap();
        assert_eq!((gray_frame.width, gray_frame.height), (exp_w, exp_h));
        let y_len = (exp_w as usize) * (exp_h as usize);
        assert_eq!(gray_frame.data.len(), y_len + y_len / 2);
        assert!(gray_frame.data[0] > 180, "expected bright gray top row");
        assert!(gray_frame.data[y_len - 1] < 60, "expected dark gray bottom row");
        assert!(
            gray_frame.data[y_len..].iter().all(|&v| v == 0x80),
            "gray NV12 UV plane must be neutral 0x80"
        );
    }

    // 2. Downscale 320x240 -> 160x120 across all 4 formats.
    for subsamp in [Subsamp::Sub2x1, Subsamp::Sub2x2, Subsamp::None] {
        let jpeg = encode_split_rgb(320, 240, subsamp);
        let frame = decode_jpeg_to_nv12(&jpeg, 160, 120).unwrap();
        assert_eq!((frame.width, frame.height), (160, 120));
        assert_split_chroma(&frame, &format!("downscale {subsamp:?}"));
    }
    let gray_ds = decode_jpeg_to_nv12(&encode_gray(320, 240), 160, 120).unwrap();
    assert_eq!((gray_ds.width, gray_ds.height), (160, 120));
    assert_eq!(gray_ds.data.len(), 160 * 120 + 160 * 60);
    assert!(gray_ds.data[0] > 180 && gray_ds.data[160 * 120 - 1] < 60);
    assert!(gray_ds.data[160 * 120..].iter().all(|&v| v == 0x80));

    // 3. Empty, corrupted, and truncated JPEGs return Err without panicking.
    assert!(decode_jpeg_to_nv12(&[], 1920, 1080).is_err());
    assert!(decode_jpeg_to_nv12(b"not-a-jpeg-at-all", 1920, 1080).is_err());
    let valid = encode_split_rgb(64, 48, Subsamp::Sub2x1);
    assert!(decode_jpeg_to_nv12(&valid[..valid.len() / 2], 1920, 1080).is_err());
}

#[test]
fn nv12_buffer_pool_reuses_exact_allocation_handles_resize_and_caps_size() {
    use super::v4l2_m2m::Nv12BufferPool;

    let pool = Nv12BufferPool::new(2);
    let len_1080 = 1920 * 1080 * 3 / 2;
    let len_720 = 1280 * 720 * 3 / 2;

    // Steady-state same-size checkout/recycle reuses exact allocation pointer with zero reallocation.
    let mut b1 = pool.checkout(len_1080);
    let ptr1 = b1.as_ptr();
    b1.fill(0xAA);
    pool.recycle(b1);
    assert_eq!(pool.len(), 1);
    let b2 = pool.checkout(len_1080);
    assert_eq!(b2.len(), len_1080);
    assert_eq!(b2.as_ptr(), ptr1, "same-size recycle must reuse exact buffer allocation");
    pool.recycle(b2);

    // Resolution switch 1080p -> 720p -> 1080p reuses capacity without panic or realloc.
    let b_720 = pool.checkout(len_720);
    assert_eq!(b_720.len(), len_720);
    assert_eq!(b_720.as_ptr(), ptr1);
    pool.recycle(b_720);
    let b_1080_again = pool.checkout(len_1080);
    assert_eq!(b_1080_again.len(), len_1080);
    assert_eq!(b_1080_again.as_ptr(), ptr1);
    pool.recycle(b_1080_again);

    // Pool cap limits retained buffer count.
    let a = pool.checkout(len_720);
    let b = pool.checkout(len_720);
    let c = pool.checkout(len_720);
    pool.recycle(a);
    pool.recycle(b);
    pool.recycle(c);
    assert_eq!(pool.len(), 2);

    // Oversized outlier buffer (> 16 MiB) must not be pinned in the pool.
    let pool_empty = Nv12BufferPool::new(2);
    let huge = vec![0u8; 17 * 1024 * 1024];
    pool_empty.recycle(huge);
    assert_eq!(pool_empty.len(), 0);
}

#[test]
fn overload_monitor_steps_30_to_20_to_15_smoothly_and_native_gop_scales_to_60() {
    use super::encoder::OverloadMonitor;
    use super::v4l2_m2m::native_v4l2m2m_gop;

    assert_eq!(OverloadMonitor::step_down_fps(30), Some(20));
    assert_eq!(OverloadMonitor::step_down_fps(25), Some(20));
    assert_eq!(OverloadMonitor::step_down_fps(20), Some(15));
    assert_eq!(OverloadMonitor::step_down_fps(15), Some(7));
    assert_eq!(OverloadMonitor::step_up_fps(15, 30), Some(20));
    assert_eq!(OverloadMonitor::step_up_fps(20, 30), Some(25));
    assert_eq!(OverloadMonitor::step_up_fps(25, 30), Some(30));
    assert_eq!(OverloadMonitor::step_up_fps(30, 30), None);

    assert_eq!(native_v4l2m2m_gop(15), 150);
    assert_eq!(native_v4l2m2m_gop(30), 300);
    assert_eq!(native_v4l2m2m_gop(60), 300);
    assert_eq!(native_v4l2m2m_gop(240), 300);
    assert_eq!(native_v4l2m2m_gop(1), 30);
}

#[test]
fn uncapped_fps_policy_and_capture_frame_interval_selection() {
    use super::encoder::{EncoderPlan, KvmEncoderBackend, KvmPerformanceTier, KvmVideoCodec};
    use super::v4l2_capture::{
        select_best_capture_timeperframe, CaptureFrameInterval, V4L2_CAPTURE_DEFAULT_FPS,
    };
    use super::video::should_monitor_encode_time;

    assert_eq!(KVM_LIMIT_MAX_FPS, 240);
    assert_eq!(V4L2_CAPTURE_DEFAULT_FPS, 60);

    let make_plan = |backend, fps| EncoderPlan {
        codec: KvmVideoCodec::H264,
        backend,
        performance_tier: KvmPerformanceTier::Standard,
        fps,
        max_width: 1920,
        max_height: 1080,
        max_bitrate_kbps: 2_000,
        threads: None,
        vaapi_device: None,
        v4l2_m2m_device: None,
        hw_mjpeg_decoder: None,
    };
    assert!(!should_monitor_encode_time(&make_plan(KvmEncoderBackend::NativeV4l2m2m, 60)));
    assert!(!should_monitor_encode_time(&make_plan(KvmEncoderBackend::NativeV4l2m2m, 240)));
    assert!(should_monitor_encode_time(&make_plan(KvmEncoderBackend::NativeV4l2m2m, 30)));
    assert!(should_monitor_encode_time(&make_plan(KvmEncoderBackend::FfmpegLibx264, 240)));

    assert_eq!(
        select_best_capture_timeperframe(
            &[
                CaptureFrameInterval::Discrete { numerator: 1, denominator: 30 },
                CaptureFrameInterval::Discrete { numerator: 1, denominator: 60 },
            ],
            240,
        ),
        Some((1, 60))
    );
    assert_eq!(
        select_best_capture_timeperframe(
            &[
                CaptureFrameInterval::Discrete { numerator: 1, denominator: 30 },
                CaptureFrameInterval::Discrete { numerator: 1001, denominator: 60000 },
            ],
            240,
        ),
        Some((1001, 60000))
    );
    assert_eq!(
        select_best_capture_timeperframe(
            &[CaptureFrameInterval::Discrete { numerator: 1, denominator: 30 }],
            240,
        ),
        Some((1, 30))
    );
    assert_eq!(
        select_best_capture_timeperframe(
            &[CaptureFrameInterval::Range {
                min_numerator: 1,
                min_denominator: 300,
                max_numerator: 1,
                max_denominator: 15,
            }],
            240,
        ),
        Some((1, 240))
    );
    assert_eq!(
        select_best_capture_timeperframe(
            &[CaptureFrameInterval::Range {
                min_numerator: 1,
                min_denominator: 120,
                max_numerator: 1,
                max_denominator: 15,
            }],
            240,
        ),
        Some((1, 120))
    );
    assert_eq!(select_best_capture_timeperframe(&[], 240), None);
}

#[cfg(target_os = "linux")]
#[test]
fn turbojpeg_chunked_uv_pack_matches_scalar_reference_and_overwrites_poisoned_pool_buffer() {
    use super::v4l2_m2m::{decode_jpeg_to_nv12, Nv12BufferPool};
    use turbojpeg::{Compressor, Image, PixelFormat, Subsamp};

    // Build an odd/non-8-multiple gradient test image for Sub2x1 and Sub2x2 and verify
    // decoding through a poisoned recycled Nv12BufferPool buffer overwrites every byte identically.
    for (src_w, src_h) in [(19usize, 15usize), (62, 34), (1366, 768)] {
        let mut pixels = vec![0u8; src_w * src_h * 3];
        for y in 0..src_h {
            for x in 0..src_w {
                let off = (y * src_w + x) * 3;
                pixels[off] = ((x * 13 + y * 7) % 256) as u8;
                pixels[off + 1] = ((x * 5 + y * 17) % 256) as u8;
                pixels[off + 2] = ((x * 11 + y * 3) % 256) as u8;
            }
        }
        let img = Image {
            pixels: pixels.as_slice(),
            width: src_w,
            pitch: src_w * 3,
            height: src_h,
            format: PixelFormat::RGB,
        };
        for subsamp in [Subsamp::Sub2x1, Subsamp::Sub2x2] {
            let mut comp = Compressor::new().unwrap();
            comp.set_quality(90).unwrap();
            comp.set_subsamp(subsamp).unwrap();
            let jpeg = comp.compress_to_vec(img).unwrap();

            let unpooled = decode_jpeg_to_nv12(&jpeg, 1920, 1080).unwrap();
            let pool = Nv12BufferPool::new(1);
            let poison = vec![0xAAu8; unpooled.data.len()];
            let poison_ptr = poison.as_ptr();
            pool.recycle(poison);

            let mut scratch = Vec::new();
            let mut tj = super::v4l2_m2m::new_turbojpeg_decompressor_for_test();
            let (pooled, _, _, dec) = super::v4l2_m2m::decode_jpeg_to_nv12_for_test(
                &mut tj,
                &jpeg,
                1920,
                1080,
                &mut scratch,
                Some(&pool),
            )
            .unwrap();
            assert_eq!(dec, "turbojpeg");
            assert_eq!(pooled.data.as_ptr(), poison_ptr);
            assert_eq!(pooled.width, unpooled.width);
            assert_eq!(pooled.height, unpooled.height);
            assert_eq!(pooled.data, unpooled.data);
        }
    }

    // Odd dimensions (1919x1079 -> 1918x1078), 4:4:4, Gray, DCT downscaling (1920x1080 -> 1280x720),
    // and corrupt JPEG fallback must never panic or overflow.
    assert_eq!(
        super::v4l2_m2m::select_dct_scaling_factor_for_test(1920, 1080, 1920, 1080),
        (1, 1)
    );
    assert_eq!(
        super::v4l2_m2m::select_dct_scaling_factor_for_test(1920, 1080, 1280, 720),
        (3, 4)
    );
    {
        let mut comp = Compressor::new().unwrap();
        comp.set_quality(85).unwrap();
        let mut scratch = Vec::new();
        let mut tj = super::v4l2_m2m::new_turbojpeg_decompressor_for_test();

        for (w, h, max_w, max_h, subsamp, fmt, bpp) in [
            (1919usize, 1079usize, 1920u32, 1080u32, Subsamp::Sub2x1, PixelFormat::RGB, 3usize),
            (64, 48, 1920, 1080, Subsamp::None, PixelFormat::RGB, 3),
            (64, 48, 1920, 1080, Subsamp::Gray, PixelFormat::GRAY, 1),
            (1920, 1080, 1280, 720, Subsamp::Sub2x1, PixelFormat::RGB, 3),
        ] {
            let mut pixels = vec![0u8; w * h * bpp];
            for y in 0..h {
                for x in 0..w {
                    let off = (y * w + x) * bpp;
                    pixels[off] = ((x * 3 + y * 5) % 256) as u8;
                    if bpp == 3 {
                        pixels[off + 1] = ((x * 7 + y * 2) % 256) as u8;
                        pixels[off + 2] = ((x * 11 + y * 13) % 256) as u8;
                    }
                }
            }
            comp.set_subsamp(subsamp).unwrap();
            let jpeg = comp
                .compress_to_vec(Image {
                    pixels: pixels.as_slice(),
                    width: w,
                    pitch: w * bpp,
                    height: h,
                    format: fmt,
                })
                .unwrap();
            let (frame, _, _, dec) = super::v4l2_m2m::decode_jpeg_to_nv12_for_test(
                &mut tj,
                &jpeg,
                max_w,
                max_h,
                &mut scratch,
                None,
            )
            .unwrap();
            assert_eq!(dec, "turbojpeg");
            let expected_w = if w > max_w as usize || h > max_h as usize {
                max_w
            } else {
                (w & !1) as u32
            };
            let expected_h = if w > max_w as usize || h > max_h as usize {
                max_h
            } else {
                (h & !1) as u32
            };
            assert_eq!((frame.width, frame.height), (expected_w, expected_h));
            assert_eq!(
                frame.data.len(),
                (expected_w as usize) * (expected_h as usize) * 3 / 2
            );
            if subsamp == Subsamp::Gray {
                let y_len = (expected_w as usize) * (expected_h as usize);
                assert!(frame.data[y_len..].iter().all(|&b| b == 0x80));
            }
        }

        // Corrupt JPEG must return Err cleanly (falling back to zune-jpeg without panic).
        assert!(super::v4l2_m2m::decode_jpeg_to_nv12_for_test(
            &mut tj,
            b"not-a-jpeg",
            1920,
            1080,
            &mut scratch,
            None,
        )
        .is_err());
    }

    // Direct bit-exact comparison of chunked Sub2x1 / Sub2x2 packing against scalar reference
    // across odd/non-8-multiple half_w (9, 31, 683) and padded strides.
    for (src_w, src_h) in [(19usize, 15usize), (62, 34), (1366, 768)] {
        let dst_w = src_w & !1;
        let dst_h = src_h & !1;
        let half_w = dst_w / 2;
        let half_h = dst_h / 2;
        let y_stride = src_w + 3;
        let uv_stride = src_w.div_ceil(2) + 2;
        let y_plane: Vec<u8> = (0..(y_stride * src_h)).map(|i| (i * 29 + 7) as u8).collect();
        for subsamp in [Subsamp::Sub2x1, Subsamp::Sub2x2] {
            let uv_h = if subsamp == Subsamp::Sub2x1 { src_h } else { src_h.div_ceil(2) };
            let u_plane: Vec<u8> = (0..(uv_stride * uv_h)).map(|i| (i * 17 + 3) as u8).collect();
            let v_plane: Vec<u8> = (0..(uv_stride * uv_h)).map(|i| (i * 31 + 11) as u8).collect();

            let mut expected = vec![0u8; dst_w * dst_h + dst_w * half_h];
            for y in 0..dst_h {
                expected[y * dst_w..(y + 1) * dst_w]
                    .copy_from_slice(&y_plane[y * y_stride..y * y_stride + dst_w]);
            }
            let uv_off = dst_w * dst_h;
            for cy in 0..half_h {
                for cx in 0..half_w {
                    let (u, v) = if subsamp == Subsamp::Sub2x2 {
                        (u_plane[cy * uv_stride + cx], v_plane[cy * uv_stride + cx])
                    } else {
                        // Sub2x1 uses fast single-row (even-row) sampling.
                        (u_plane[(cy * 2) * uv_stride + cx], v_plane[(cy * 2) * uv_stride + cx])
                    };
                    expected[uv_off + cy * dst_w + cx * 2] = u;
                    expected[uv_off + cy * dst_w + cx * 2 + 1] = v;
                }
            }

            let pool = Nv12BufferPool::new(1);
            let poison = vec![0x55u8; expected.len()];
            let poison_ptr = poison.as_ptr();
            pool.recycle(poison);

            let got = super::v4l2_m2m::pack_planar_yuv_to_nv12_for_test(
                &y_plane,
                y_stride,
                &u_plane,
                &v_plane,
                uv_stride,
                src_w,
                src_h,
                dst_w,
                dst_h,
                subsamp,
                Some(&pool),
            )
            .unwrap();
            assert_eq!(got.as_ptr(), poison_ptr);
            assert_eq!(got, expected, "bit-exact mismatch for {src_w}x{src_h} {subsamp:?}");
        }
    }
}

#[test]
fn atx_gpio_reclaim_whitelist_rejects_system_and_self_processes() {
    use super::v4l2_hid_driver::is_competing_kvm_gpio_holder;

    for allowed in [
        "one-kvm",
        "/usr/bin/one-kvm",
        "/opt/one-kvm/bin/one-kvm",
        "kvmd",
        "kvmd-main",
        "/usr/sbin/pikvm-kvmd",
        "blikvm",
        "ONE-KVM",
    ] {
        assert!(
            is_competing_kvm_gpio_holder(allowed),
            "expected {allowed:?} to be recognized as competing KVM GPIO holder"
        );
    }

    for rejected in [
        "",
        "   ",
        "systemd",
        "init",
        "sshd",
        "imcodes-edge",
        "imcodes-node",
        "/usr/local/bin/imcodes-edge",
        "python3",
        "sh",
        "bash",
        "one-kvm-helper",
        "kvmd-web",
    ] {
        assert!(
            !is_competing_kvm_gpio_holder(rejected),
            "expected {rejected:?} to be rejected from ATX GPIO reclaim whitelist"
        );
    }
}

#[tokio::test]
async fn atx_gpio_open_reclaims_competing_holder_on_ebusy_and_refuses_non_competing() {
    use super::v4l2_hid_driver::{open_gpiochip_line_with_reclaim, GpioOpenError};
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let dev = Path::new("/dev/gpiochip1");

    // 1. EBUSY held by whitelisted competing KVM process -> reclaims once and retries until open succeeds.
    let attempts = AtomicUsize::new(0);
    let reclaim_calls = AtomicUsize::new(0);
    let sleeps = AtomicUsize::new(0);
    let res = open_gpiochip_line_with_reclaim(
        dev,
        7,
        || {
            let n = attempts.fetch_add(1, Ordering::AcqRel);
            if n < 2 {
                Err(GpioOpenError::Busy(KvmError::new(
                    KVM_ERROR_ATX_UNAVAILABLE,
                    "GPIO_GET_LINEHANDLE_IOCTL failed for /dev/gpiochip1 line 7: Device or resource busy (os error 16)",
                )))
            } else {
                Ok("acquired-line-7")
            }
        },
        |_d, _l| {
            reclaim_calls.fetch_add(1, Ordering::AcqRel);
            vec!["one-kvm(pid=4242)".to_string()]
        },
        |_dur| {
            sleeps.fetch_add(1, Ordering::AcqRel);
            async {}
        },
    )
    .await
    .unwrap();
    assert_eq!(res, "acquired-line-7");
    assert_eq!(reclaim_calls.load(Ordering::Acquire), 1);
    assert_eq!(attempts.load(Ordering::Acquire), 3);
    assert_eq!(sleeps.load(Ordering::Acquire), 2);

    // 2. EBUSY held by non-competing process -> NEVER retries/signals and returns clear busy error.
    let non_comp_attempts = AtomicUsize::new(0);
    let non_comp_sleeps = AtomicUsize::new(0);
    let err = open_gpiochip_line_with_reclaim(
        dev,
        7,
        || {
            non_comp_attempts.fetch_add(1, Ordering::AcqRel);
            Err::<(), _>(GpioOpenError::Busy(KvmError::new(
                KVM_ERROR_ATX_UNAVAILABLE,
                "Device or resource busy (os error 16)",
            )))
        },
        |_d, _l| Vec::new(),
        |_dur| {
            non_comp_sleeps.fetch_add(1, Ordering::AcqRel);
            async {}
        },
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, KVM_ERROR_ATX_UNAVAILABLE);
    assert!(err.message.contains("/dev/gpiochip1"), "msg={}", err.message);
    assert!(err.message.contains("line 7"), "msg={}", err.message);
    assert!(err.message.to_ascii_lowercase().contains("busy"), "msg={}", err.message);
    assert_eq!(non_comp_attempts.load(Ordering::Acquire), 1);
    assert_eq!(non_comp_sleeps.load(Ordering::Acquire), 0);

    // 3. Non-EBUSY error (e.g. ENOENT / EACCES) -> does NOT invoke reclaim.
    let other_reclaim = AtomicUsize::new(0);
    let other_err = open_gpiochip_line_with_reclaim(
        dev,
        7,
        || {
            Err::<(), _>(GpioOpenError::Other(KvmError::new(
                KVM_ERROR_ATX_UNAVAILABLE,
                "Permission denied (os error 13)",
            )))
        },
        |_d, _l| {
            other_reclaim.fetch_add(1, Ordering::AcqRel);
            vec!["one-kvm(pid=999)".to_string()]
        },
        |_dur| async {},
    )
    .await
    .unwrap_err();
    assert_eq!(other_err.code, KVM_ERROR_ATX_UNAVAILABLE);
    assert!(other_err.message.contains("Permission denied"));
    assert_eq!(other_reclaim.load(Ordering::Acquire), 0);
}

#[tokio::test]
async fn atx_status_reports_wired_power_and_reset_flags() {
    use super::driver::KvmConfig;
    use super::v4l2_hid_driver::execute_direct_atx_action_with;

    // Power-only wiring (matches onecloud live setup).
    let mut power_only = KvmConfig::default();
    power_only.atx_power_gpio = Some("gpiochip:/dev/gpiochip1:7:low".to_string());
    let fake_chip = |p: &std::path::Path, line: u32| {
        p == std::path::Path::new("/dev/gpiochip1") && (line == 7 || line == 8)
    };
    let status_power = execute_direct_atx_action_with(
        &power_only,
        KVM_ATX_ACTION_STATUS,
        |_| false,
        fake_chip,
        |_| Some(true),
        |_, _| async { panic!("status must not pulse") },
    )
    .await
    .unwrap();
    assert_eq!(status_power["enabled"], true);
    assert_eq!(status_power["wired"]["power"], true);
    assert_eq!(status_power["wired"]["reset"], false);
    assert_eq!(status_power["leds"]["power"], true);

    // Both power and reset wired.
    let mut both = power_only;
    both.atx_reset_gpio = Some("gpiochip:/dev/gpiochip1:8:low".to_string());
    let status_both = execute_direct_atx_action_with(
        &both,
        KVM_ATX_ACTION_STATUS,
        |_| false,
        fake_chip,
        |_| None,
        |_, _| async { panic!("status must not pulse") },
    )
    .await
    .unwrap();
    assert_eq!(status_both["enabled"], true);
    assert_eq!(status_both["wired"]["power"], true);
    assert_eq!(status_both["leds"]["power"], Value::Null);
    assert_eq!(status_both["wired"]["reset"], true);
}

#[cfg(target_os = "linux")]
#[test]
fn atx_proc_scan_identifies_only_whitelisted_holders_of_target_gpiochip() {
    use super::v4l2_hid_driver::find_competing_kvm_gpio_holders_in_proc_for_test;
    use std::os::unix::fs::symlink;

    let tmp = std::env::temp_dir().join(format!("imcodes_atx_proc_{}", uuid::Uuid::new_v4()));
    let proc_root = tmp.join("proc");
    let target_dev = tmp.join("dev/gpiochip1");
    std::fs::create_dir_all(target_dev.parent().unwrap()).unwrap();
    std::fs::write(&target_dev, b"").unwrap();

    let mk_pid = |pid: u32, comm: &str, argv0: &str, fd_target: &std::path::Path| {
        let dir = proc_root.join(pid.to_string());
        std::fs::create_dir_all(dir.join("fd")).unwrap();
        std::fs::write(dir.join("comm"), format!("{comm}\n")).unwrap();
        std::fs::write(dir.join("cmdline"), format!("{argv0}\0--flag\0")).unwrap();
        symlink(fd_target, dir.join("fd/3")).unwrap();
    };

    // PID 100: whitelisted comm holding target gpiochip -> MATCH
    mk_pid(100, "one-kvm", "/usr/bin/one-kvm", &target_dev);
    // PID 101: python3 comm but whitelisted argv0 -> MATCH
    mk_pid(101, "python3", "/usr/bin/kvmd-main", &target_dev);
    // PID 102: non-competing sshd holding target gpiochip -> REJECT
    mk_pid(102, "sshd", "/usr/sbin/sshd", &target_dev);
    // PID 103: self PID holding target gpiochip -> REJECT
    mk_pid(103, "one-kvm", "/usr/bin/one-kvm", &target_dev);
    // PID 104: whitelisted comm holding a DIFFERENT device -> REJECT
    let other_dev = tmp.join("dev/gpiochip0");
    std::fs::write(&other_dev, b"").unwrap();
    mk_pid(104, "one-kvm", "/usr/bin/one-kvm", &other_dev);

    let mut found = find_competing_kvm_gpio_holders_in_proc_for_test(&proc_root, &target_dev, 103);
    found.sort_by_key(|(pid, _)| *pid);
    assert_eq!(
        found,
        vec![
            (100, "one-kvm".to_string()),
            (101, "kvmd-main".to_string()),
        ]
    );
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn decode_error_classifier_skips_transient_corrupt_frames_and_trips_at_threshold() {
    use super::v4l2_m2m::{
        classify_decode_error, DecodeErrorAction, MAX_CONSECUTIVE_DECODE_ERRORS,
    };

    assert_eq!(MAX_CONSECUTIVE_DECODE_ERRORS, 10);
    let mut consecutive = 0u32;

    // 1..=3 corrupt frames skip (logging on 1), then a good frame resets the streak.
    assert_eq!(
        classify_decode_error(&mut consecutive, MAX_CONSECUTIVE_DECODE_ERRORS),
        DecodeErrorAction::Skip { log: true }
    );
    assert_eq!(
        classify_decode_error(&mut consecutive, MAX_CONSECUTIVE_DECODE_ERRORS),
        DecodeErrorAction::Skip { log: false }
    );
    assert_eq!(
        classify_decode_error(&mut consecutive, MAX_CONSECUTIVE_DECODE_ERRORS),
        DecodeErrorAction::Skip { log: false }
    );
    assert_eq!(consecutive, 3);
    consecutive = 0; // Ok(frame)

    // 9 consecutive corrupt frames still skip (logging on 1 and 5); 10th trips Fatal.
    for i in 1..MAX_CONSECUTIVE_DECODE_ERRORS {
        let action = classify_decode_error(&mut consecutive, MAX_CONSECUTIVE_DECODE_ERRORS);
        assert_eq!(
            action,
            DecodeErrorAction::Skip {
                log: i == 1 || i == 5
            },
            "unexpected action at consecutive error {i}"
        );
    }
    assert_eq!(
        classify_decode_error(&mut consecutive, MAX_CONSECUTIVE_DECODE_ERRORS),
        DecodeErrorAction::Fatal
    );
    assert_eq!(consecutive, 10);
}

#[test]
fn v4l2_hid_rebootstrap_recovers_missing_gadget_with_cooldown_and_config_default() {
    use super::driver::{KvmConfig, KvmFileConfig};
    use super::v4l2_hid_driver::{
        is_hid_device_missing_error, should_rebootstrap_gadget, V4l2HidDriver,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};

    // 1. Default auto_create_gadget follows platform; JSON explicit false overrides, omitted keeps None.
    assert_eq!(KvmConfig::default().auto_create_gadget, cfg!(target_os = "linux"));
    let parsed_default: KvmFileConfig = serde_json::from_str("{}").unwrap();
    assert_eq!(parsed_default.auto_create_gadget, None);
    let parsed_off: KvmFileConfig =
        serde_json::from_str(r#"{"autoCreateGadget": false}"#).unwrap();
    assert_eq!(parsed_off.auto_create_gadget, Some(false));
    let parsed_on: KvmFileConfig =
        serde_json::from_str(r#"{"autoCreateGadget": true}"#).unwrap();
    assert_eq!(parsed_on.auto_create_gadget, Some(true));

    // 2. Error classification for HID device disappearance.
    assert!(is_hid_device_missing_error(&KvmError::new(
        KVM_ERROR_HID_UNAVAILABLE,
        "HID gadget device not present"
    )));
    assert!(is_hid_device_missing_error(&KvmError::new(
        KVM_ERROR_HID_UNAVAILABLE,
        "Failed to open /dev/hidg0: No such file or directory (os error 2)"
    )));
    assert!(is_hid_device_missing_error(&KvmError::new(
        KVM_ERROR_HID_UNAVAILABLE,
        "HID write failed on /dev/hidg1 (Cannot send after transport endpoint shutdown; UDC=unknown)"
    )));
    assert!(!is_hid_device_missing_error(&KvmError::new(
        KVM_ERROR_HID_UNAVAILABLE,
        "USB HID write timed out (UDC state=configured)"
    )));
    assert!(!is_hid_device_missing_error(&KvmError::new(
        KVM_ERROR_ATX_UNAVAILABLE,
        "No such file or directory"
    )));

    // 3. Cooldown helper prevents thrashing on non-OTG hosts.
    let t0 = std::time::Instant::now();
    let mut last = None;
    assert!(should_rebootstrap_gadget(&mut last, t0, Duration::from_secs(2)));
    assert!(!should_rebootstrap_gadget(
        &mut last,
        t0 + Duration::from_millis(500),
        Duration::from_secs(2)
    ));
    assert!(should_rebootstrap_gadget(
        &mut last,
        t0 + Duration::from_secs(2),
        Duration::from_secs(2)
    ));

    // 4. Rebootstrap resets gadget_bootstrapped, recreates hidg sysfs/dev, and refreshes discovered_hid.
    let tmp = std::env::temp_dir().join(format!("imcodes-rebootstrap-{}", uuid::Uuid::new_v4()));
    let sysfs_hidg = tmp.join("sys/class/hidg");
    let sysfs_gadget = tmp.join("config/usb_gadget");
    let sysfs_udc = tmp.join("sys/class/udc");
    let sysfs_role = tmp.join("sys/class/usb_role");
    let dev_root = tmp.join("dev");
    for d in [&sysfs_hidg, &sysfs_gadget, &sysfs_udc, &sysfs_role, &dev_root] {
        std::fs::create_dir_all(d).unwrap();
    }

    let mut cfg = KvmConfig::default();
    cfg.auto_create_gadget = true;
    let driver = V4l2HidDriver::new(cfg).with_sysfs_roots(
        sysfs_hidg.clone(),
        sysfs_gadget.clone(),
        sysfs_udc.clone(),
        sysfs_role.clone(),
        dev_root.clone(),
    );
    driver.set_gadget_bootstrapped_for_test(true);

    // First call with missing hidg and bootstrap leaving it missing: triggers once, returns false.
    let calls = AtomicUsize::new(0);
    let ok1 = driver.rebootstrap_gadget_and_refresh_hid_for_test(|| {
        calls.fetch_add(1, Ordering::AcqRel);
    });
    assert!(!ok1);
    assert_eq!(calls.load(Ordering::Acquire), 1);
    assert!(!driver.gadget_bootstrapped_for_test());

    // Immediate second call while still missing is throttled by the 2s cooldown.
    let ok2 = driver.rebootstrap_gadget_and_refresh_hid_for_test(|| {
        calls.fetch_add(1, Ordering::AcqRel);
    });
    assert!(!ok2);
    assert_eq!(calls.load(Ordering::Acquire), 1);

    // Fresh driver simulating successful gadget recreation (keyboard hidg0 appears).
    let driver2 = V4l2HidDriver::new({
        let mut c = KvmConfig::default();
        c.auto_create_gadget = true;
        c
    })
    .with_sysfs_roots(
        sysfs_hidg.clone(),
        sysfs_gadget.clone(),
        sysfs_udc,
        sysfs_role,
        dev_root.clone(),
    );
    driver2.set_gadget_bootstrapped_for_test(true);
    let calls2 = AtomicUsize::new(0);
    let ok3 = driver2.rebootstrap_gadget_and_refresh_hid_for_test(|| {
        calls2.fetch_add(1, Ordering::AcqRel);
        let kbd_fn = sysfs_gadget.join("imcodes-kvm/functions/hid.usb0");
        std::fs::create_dir_all(&kbd_fn).unwrap();
        std::fs::write(kbd_fn.join("protocol"), b"1\n").unwrap();
        std::fs::write(kbd_fn.join("subclass"), b"1\n").unwrap();
        std::fs::write(kbd_fn.join("report_length"), b"8\n").unwrap();
        std::fs::write(kbd_fn.join("report_desc"), &[0x05u8, 0x01, 0x09, 0x06, 0xa1, 0x01]).unwrap();
        std::fs::write(kbd_fn.join("dev"), b"240:0\n").unwrap();
        std::fs::write(dev_root.join("hidg0"), b"").unwrap();
        let hidg0_sys = sysfs_hidg.join("hidg0");
        std::fs::create_dir_all(&hidg0_sys).unwrap();
        std::fs::write(hidg0_sys.join("dev"), b"240:0\n").unwrap();
    });
    assert!(ok3);
    assert_eq!(calls2.load(Ordering::Acquire), 1);
    assert_eq!(
        driver2.discovered_hid_for_test().keyboard,
        Some(dev_root.join("hidg0"))
    );

    // auto_create_gadget=false must never reset gadget_bootstrapped or call bootstrap.
    let mut cfg_off = KvmConfig::default();
    cfg_off.auto_create_gadget = false;
    let tmp_off = std::env::temp_dir().join(format!("imcodes-rebootstrap-off-{}", uuid::Uuid::new_v4()));
    let driver_off = V4l2HidDriver::new(cfg_off).with_sysfs_roots(
        tmp_off.join("hidg"),
        tmp_off.join("gadget"),
        tmp_off.join("udc"),
        tmp_off.join("role"),
        tmp_off.join("dev"),
    );
    driver_off.set_gadget_bootstrapped_for_test(true);
    let calls_off = AtomicUsize::new(0);
    assert!(!driver_off.rebootstrap_gadget_and_refresh_hid_for_test(|| {
        calls_off.fetch_add(1, Ordering::AcqRel);
    }));
    assert_eq!(calls_off.load(Ordering::Acquire), 0);
    assert!(driver_off.gadget_bootstrapped_for_test());

    let _ = std::fs::remove_dir_all(&tmp);
    let _ = std::fs::remove_dir_all(&tmp_off);
}

#[tokio::test]
async fn persistent_atx_gpio_pool_reuses_handle_and_reopens_on_write_error() {
    use super::v4l2_hid_driver::{
        pulse_persistent_line, AtxGpioActiveLevel, GpioLineOps, PersistentPulseReadback,
    };
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex as StdMutex};

    struct FakePersistentLine {
        level: AtxGpioActiveLevel,
        phys_val: u8,
        fail_next_assert: Arc<AtomicBool>,
        events: Arc<StdMutex<Vec<String>>>,
        closes: Arc<AtomicUsize>,
    }

    impl GpioLineOps for FakePersistentLine {
        fn set_value(&mut self, active: bool) -> Result<(), String> {
            let phys = self.level.physical_value(active);
            if active && self.fail_next_assert.swap(false, Ordering::AcqRel) {
                self.events.lock().unwrap().push("err_assert".to_string());
                return Err("stale fd".to_string());
            }
            self.phys_val = phys;
            self.events
                .lock()
                .unwrap()
                .push(format!("set:{active}:phys={phys}"));
            Ok(())
        }
        fn read_raw_value(&self) -> Option<u8> {
            Some(self.phys_val)
        }
        fn close_line(&mut self) {
            self.closes.fetch_add(1, Ordering::AcqRel);
            self.events.lock().unwrap().push("close".to_string());
        }
    }

    let events = Arc::new(StdMutex::new(Vec::new()));
    let opens = Arc::new(AtomicUsize::new(0));
    let closes = Arc::new(AtomicUsize::new(0));
    let fail_next = Arc::new(AtomicBool::new(false));
    let slot: Arc<tokio::sync::Mutex<Option<FakePersistentLine>>> =
        Arc::new(tokio::sync::Mutex::new(None));

    let make_open = || {
        let ev = Arc::clone(&events);
        let op = Arc::clone(&opens);
        let cl = Arc::clone(&closes);
        let fn_err = Arc::clone(&fail_next);
        move || {
            let ev = Arc::clone(&ev);
            let op = Arc::clone(&op);
            let cl = Arc::clone(&cl);
            let fn_err = Arc::clone(&fn_err);
            async move {
                op.fetch_add(1, Ordering::AcqRel);
                ev.lock().unwrap().push("open:phys=1".to_string());
                Ok(FakePersistentLine {
                    level: AtxGpioActiveLevel::Low,
                    phys_val: AtxGpioActiveLevel::Low.inactive_physical_value(),
                    fail_next_assert: fn_err,
                    events: ev,
                    closes: cl,
                })
            }
        }
    };

    // 1. First pulse opens once, drives active=0 then inactive=1, reads back both, keeps handle open.
    let rb1 = pulse_persistent_line(
        slot.as_ref(),
        make_open(),
        Duration::from_millis(1),
        "gpiochip1:7",
        |_| async {},
    )
    .await
    .unwrap();
    assert_eq!(
        rb1,
        PersistentPulseReadback {
            active: Some(0),
            inactive: Some(1),
        }
    );
    assert_eq!(opens.load(Ordering::Acquire), 1);
    assert_eq!(closes.load(Ordering::Acquire), 0);

    // 2. Second pulse reuses the SAME cached handle (no reopen, no close).
    let rb2 = pulse_persistent_line(
        slot.as_ref(),
        make_open(),
        Duration::from_millis(1),
        "gpiochip1:7",
        |_| async {},
    )
    .await
    .unwrap();
    assert_eq!(rb2, rb1);
    assert_eq!(opens.load(Ordering::Acquire), 1);
    assert_eq!(closes.load(Ordering::Acquire), 0);

    // 3. Cached handle write error drops/closes broken fd, reopens once, and succeeds.
    fail_next.store(true, Ordering::Release);
    let rb3 = pulse_persistent_line(
        slot.as_ref(),
        make_open(),
        Duration::from_millis(1),
        "gpiochip1:7",
        |_| async {},
    )
    .await
    .unwrap();
    assert_eq!(rb3, rb1);
    assert_eq!(opens.load(Ordering::Acquire), 2);
    assert_eq!(closes.load(Ordering::Acquire), 1);

    // 4. Cancel mid-sleep deasserts back to inactive physical 1 while keeping the healthy handle open.
    let started = Arc::new(tokio::sync::Notify::new());
    let started_tx = Arc::clone(&started);
    let slot_cancel = Arc::clone(&slot);
    let open_cancel = make_open();
    let cancel_task = tokio::spawn(async move {
        let _ = pulse_persistent_line(
            slot_cancel.as_ref(),
            open_cancel,
            Duration::from_secs(10),
            "gpiochip1:7",
            |_| async move {
                started_tx.notify_one();
                std::future::pending::<()>().await;
            },
        )
        .await;
    });
    started.notified().await;
    tokio::task::yield_now().await;
    cancel_task.abort();
    let _ = cancel_task.await;
    assert_eq!(closes.load(Ordering::Acquire), 1);
    assert!(slot.lock().await.is_some());
    assert_eq!(slot.lock().await.as_ref().unwrap().phys_val, 1);

    // 5. Concurrent pulses serialize cleanly on the same slot without extra opens.
    let s1 = Arc::clone(&slot);
    let s2 = Arc::clone(&slot);
    let o1 = make_open();
    let o2 = make_open();
    let (r1, r2) = tokio::join!(
        pulse_persistent_line(s1.as_ref(), o1, Duration::from_millis(5), "gpiochip1:7", tokio::time::sleep),
        pulse_persistent_line(s2.as_ref(), o2, Duration::from_millis(5), "gpiochip1:7", tokio::time::sleep),
    );
    assert!(r1.is_ok() && r2.is_ok());
    assert_eq!(opens.load(Ordering::Acquire), 2);
    assert_eq!(closes.load(Ordering::Acquire), 1);
}

