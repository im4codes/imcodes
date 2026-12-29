use super::*;

#[tokio::test]
pub(super) async fn computer_use_diagnostic_log_captures_stderr_tool_events_scrubs_secrets_and_rotates() {
    let dir = std::env::temp_dir().join(format!("cu_diag_log_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();

    // 1. Bounded fixed-buffer stderr drain classifies chunks, handles >64KB with no newlines,
    // and drops arbitrary text / JSON / image / credential payloads completely.
    let (client_stderr, mut server_stderr) = tokio::io::duplex(4096);
    let drain_handle = spawn_ocu_stderr_drain(
        client_stderr,
        Some(dir.clone()),
        "owner_diag_1".to_string(),
        "ocu_test_1".to_string(),
    );
    let synthetic_clipboard = "SYNTHETIC_CLIPBOARD_TEXT_DO_NOT_LOG";
    let synthetic_json = r#"{"text":"SYNTHETIC_JSON_TEXT_FIELD"}"#;
    let synthetic_image = "data:image/png;base64,iVBORw0KGgoSYNTHETICIMAGE";
    let synthetic_jwt = "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.SYNTHETICJWT";
    let synthetic_api_key = "sk-synthetic-api-key-placeholder-98765";
    let no_newline_blob = "N".repeat(68 * 1024);
    let payload_bytes = format!(
        "helper boot dxgi ok {synthetic_clipboard}\n{synthetic_json}\n{synthetic_image}\n{synthetic_jwt}\n{synthetic_api_key}\n{no_newline_blob}"
    );
    tokio::spawn(async move {
        server_stderr
            .write_all(payload_bytes.as_bytes())
            .await
            .unwrap();
    });
    drain_handle.await.unwrap();

    // 2. Dispatching a computer_use request writes tool_start + tool_end with allowlisted errorCategory/code only.
    let cred = Arc::new(Mutex::new(ControlledNodeCredential {
        version: 1,
        server_id: "srv_1".to_string(),
        server_url: "https://example.invalid".to_string(),
        node_id: Some("node_1".to_string()),
        token: "tok".to_string(),
        install_id: "inst_1".to_string(),
        abi_profile: "win-x64".to_string(),
        node_role: "full".to_string(),
        ref_name: None,
        display_name: Some("win-box".to_string()),
        enrolled_at: Some(0),
        bound_user: None,
        claim_state: None,
    }));
    let mgr = Arc::new(ComputerUseManager::with_provisioning(dir.clone(), cred));
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "cid_diag_1",
            "resourceOwner": {
                "sessionName": "deck_test",
                "sessionInstanceId": "inst_1",
                "runtimeEpoch": "ep_1"
            },
            "tool": "unlock_screen",
            "arguments": {},
            "timeoutMs": 2000
        }),
        out_tx,
        auth_rx,
    )
    .await;
    let reply = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
        .await
        .expect("reply timeout")
        .expect("reply frame");
    assert_eq!(reply["tool"], "unlock_screen");
    assert_ne!(reply["error"].as_str(), Some("invalid_timeoutMs"));
    assert_ne!(reply["error"].as_str(), Some("invalid_resourceOwner"));

    // Inject synthetic untrusted error payload through append_computer_use_diagnostic_event too.
    crate::remote_desktop::append_computer_use_diagnostic_event(
        &dir,
        "tool_end",
        json!({
            "tool": "type_text",
            "error": format!("raw fail {synthetic_clipboard} {synthetic_json} {synthetic_api_key}"),
            "line": synthetic_clipboard,
        }),
    );

    let log_path = crate::remote_desktop::computer_use_log_path(&dir);
    let content = std::fs::read_to_string(&log_path).unwrap();
    assert!(content.contains("ocu_helper_stderr"));
    assert!(content.contains("\"truncated\":true"));
    assert!(content.contains("ocu_helper_stderr_eof"));
    assert!(content.contains("tool_start"));
    assert!(content.contains("tool_end"));
    assert!(content.contains("errorCategory"));
    for forbidden in [
        synthetic_clipboard,
        "SYNTHETIC_JSON_TEXT_FIELD",
        "SYNTHETICIMAGE",
        "SYNTHETICJWT",
        synthetic_api_key,
        "NNNNNNNN",
        "helper boot",
    ] {
        assert!(
            !content.contains(forbidden),
            "unexpected raw payload leaked into computer-use.log: {forbidden}"
        );
    }

    // 3. Log rotation enforces size cap with bounded backups (.1, .2) BEFORE exceeding limit.
    std::fs::write(
        &log_path,
        vec![b'x'; (crate::remote_desktop::EDGE_DIAG_LOG_MAX_BYTES as usize) - 8],
    )
    .unwrap();
    crate::remote_desktop::append_computer_use_diagnostic_event(
        &dir,
        "post_rotate",
        json!({ "ok": true }),
    );
    assert!(log_path.with_extension("log.1").exists());
    let rotated_active = std::fs::read_to_string(&log_path).unwrap();
    assert!(rotated_active.contains("post_rotate"));
    assert!(
        std::fs::metadata(&log_path).unwrap().len()
            <= crate::remote_desktop::EDGE_DIAG_LOG_MAX_BYTES
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
pub(super) async fn ocu_mcp_client_drains_helper_stderr_and_logs_exit_across_close_kill_and_abnormal_exit() {
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("cu_helper_stderr_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let make_script = |name: &str, body: &str| {
        let p = dir.join(name);
        std::fs::write(&p, body).unwrap();
        let mut perms = std::fs::metadata(&p).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&p, perms).unwrap();
        p
    };

    // 1. Active close of a live process that exits cleanly when stdin hits EOF -> forcedKill=false, exitCode=0.
    let graceful_helper = make_script(
        "graceful-ocu.sh",
        "#!/bin/sh\necho 'stderr startup diagnostic Bearer tok_999' >&2\nread line\necho '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-03-26\"}}'\nwhile read next; do :; done\nexit 0\n",
    );
    let (_cancel_tx, mut cancel_rx) = watch::channel(0u64);
    let mut client1 = OcuMcpClient::start_inner(
        graceful_helper,
        "owner_sh".to_string(),
        None,
        #[cfg(target_os = "linux")]
        Some(LinuxDesktopContext {
            env: HashMap::new(),
            user: None,
            has_graphical_display: true,
        }),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
        true,
        Some(dir.clone()),
    )
    .await
    .expect("graceful helper starts cleanly");
    tokio::time::sleep(Duration::from_millis(60)).await;
    client1.close_with_reason("close").await;

    // 2. Abnormal unexpected exit (exit code 7) caught by replacement/close.
    let crash_helper = make_script(
        "crash-ocu.sh",
        "#!/bin/sh\nread line\necho '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-03-26\"}}'\nsleep 0.03\nexit 7\n",
    );
    let mut client2 = OcuMcpClient::start_inner(
        crash_helper,
        "owner_sh".to_string(),
        None,
        #[cfg(target_os = "linux")]
        Some(LinuxDesktopContext {
            env: HashMap::new(),
            user: None,
            has_graphical_display: true,
        }),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
        true,
        Some(dir.clone()),
    )
    .await
    .expect("crash helper starts cleanly");
    tokio::time::sleep(Duration::from_millis(120)).await;
    client2.close_with_reason("replaced_after_exit").await;

    // 3. Stubborn helper ignoring stdin EOF -> bounded forcedKill=true with real signal/exit logged.
    let stubborn_helper = make_script(
        "stubborn-ocu.sh",
        "#!/bin/sh\nread line\necho '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-03-26\"}}'\nsleep 10\n",
    );
    let mut client3 = OcuMcpClient::start_inner(
        stubborn_helper,
        "owner_sh".to_string(),
        None,
        #[cfg(target_os = "linux")]
        Some(LinuxDesktopContext {
            env: HashMap::new(),
            user: None,
            has_graphical_display: true,
        }),
        Instant::now() + Duration::from_secs(5),
        &mut cancel_rx,
        true,
        Some(dir.clone()),
    )
    .await
    .expect("stubborn helper starts cleanly");
    client3.close_with_reason("replaced").await;

    let log_content =
        std::fs::read_to_string(crate::remote_desktop::computer_use_log_path(&dir)).unwrap();
    let records: Vec<Value> = log_content
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert!(!log_content.contains("tok_999"));
    assert!(!log_content.contains("stderr startup diagnostic"));

    let exits: Vec<&Value> = records
        .iter()
        .filter(|v| v["event"] == "ocu_helper_exit")
        .collect();
    assert_eq!(exits.len(), 3, "every helper lifecycle must emit ocu_helper_exit");
    assert_eq!(exits[0]["closeReason"], "close");
    assert_eq!(exits[0]["exitCode"], 0);
    assert_eq!(exits[0]["forcedKill"], false);
    assert_eq!(exits[1]["closeReason"], "replaced_after_exit");
    assert_eq!(exits[1]["alreadyExited"], serde_json::Value::Null);
    assert_eq!(exits[1]["exitCode"], 7);
    assert_eq!(exits[2]["closeReason"], "replaced");
    assert_eq!(exits[2]["forcedKill"], true);
    assert!(exits[2]["closeDurationMs"].as_u64().is_some());
    assert!(exits[0]["clientId"].as_str().is_some());
    assert_ne!(exits[0]["clientId"], exits[1]["clientId"]);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
pub(super) fn batch_step_delay_validation_resolution_sampling_and_lsappinfo_parsing() {
    // 1. Validation for stepDelayMs & delayBeforeMs on action_batch and browser_batch
    let ok_action = json!({
        "type": "computer.use",
        "correlationId": "corr_delay_ok_ab",
        "tool": "action_batch",
        "arguments": {
            "stepDelayMs": [40, 120],
            "steps": [
                { "tool": "click", "arguments": { "x": 1, "y": 1 }, "delayBeforeMs": 0 },
                { "tool": "click", "arguments": { "x": 2, "y": 2 }, "delayBeforeMs": 250 },
                { "tool": "sleep", "arguments": { "ms": 20 } }
            ]
        }
    });
    assert!(validate_computer_use_frame(&ok_action).is_ok());

    let ok_browser = json!({
        "type": "computer.use",
        "correlationId": "corr_delay_ok_bb",
        "tool": "browser_batch",
        "arguments": {
            "stepDelayMs": 10000,
            "steps": [
                { "tool": "browser_click", "arguments": { "selector": "#ok" }, "delayBeforeMs": [0, 10000] }
            ]
        }
    });
    assert!(validate_computer_use_frame(&ok_browser).is_ok());

    for bad_val in [
        json!(-1),
        json!(10_001),
        json!(12.5),
        json!(null),
        json!("100"),
        json!([]),
        json!([100]),
        json!([100, 200, 300]),
        json!([200, 100]),
        json!([0, 10_001]),
    ] {
        let bad_top = json!({
            "type": "computer.use",
            "correlationId": "corr_delay_bad_top",
            "tool": "action_batch",
            "arguments": {
                "stepDelayMs": bad_val,
                "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }]
            }
        });
        assert_eq!(validate_computer_use_frame(&bad_top).unwrap_err().2, "invalid_stepDelayMs");

        let bad_step = json!({
            "type": "computer.use",
            "correlationId": "corr_delay_bad_step",
            "tool": "browser_batch",
            "arguments": {
                "steps": [
                    { "tool": "browser_press", "arguments": { "key": "Tab" } },
                    { "tool": "browser_press", "arguments": { "key": "Enter" }, "delayBeforeMs": bad_val }
                ]
            }
        });
        assert_eq!(validate_computer_use_frame(&bad_step).unwrap_err().2, "invalid_delayBeforeMs:1");
    }

    // 2. Resolution precedence & range sampling
    let top = json!(200);
    let zero = json!(0);
    let explicit = json!([40, 80]);
    assert_eq!(resolve_batch_step_delay_range(0, "click", None, None, Some(&top)), None);
    assert_eq!(
        resolve_batch_step_delay_range(0, "click", None, Some(&explicit), Some(&top)),
        Some(StepDelayRange { min_ms: 40, max_ms: 80 })
    );
    assert_eq!(
        resolve_batch_step_delay_range(1, "click", Some("click"), Some(&zero), Some(&top)),
        Some(StepDelayRange { min_ms: 0, max_ms: 0 })
    );
    assert_eq!(resolve_batch_step_delay_range(1, "sleep", Some("click"), None, Some(&top)), None);
    assert_eq!(resolve_batch_step_delay_range(2, "click", Some("sleep"), None, Some(&top)), None);
    assert_eq!(
        resolve_batch_step_delay_range(2, "click", Some("sleep"), Some(&explicit), Some(&top)),
        Some(StepDelayRange { min_ms: 40, max_ms: 80 })
    );
    assert_eq!(sample_step_delay_ms(None), 0);
    assert_eq!(sample_step_delay_ms(Some(StepDelayRange { min_ms: 0, max_ms: 0 })), 0);
    assert_eq!(sample_step_delay_ms(Some(StepDelayRange { min_ms: 55, max_ms: 55 })), 55);
    for _ in 0..20 {
        let s = sample_step_delay_ms(Some(StepDelayRange { min_ms: 40, max_ms: 80 }));
        assert!((40..=80).contains(&s));
    }

    // 3. macOS lsappinfo parser & helper gating
    let parsed = parse_macos_lsappinfo_foreground(
        r#" !cgsConnection "LSDisplayName"="Google Chrome" "CFBundleName"="Chrome" "bundleID"="com.google.Chrome" Arch=!!none "#,
    )
    .expect("must parse Chrome from lsappinfo output");
    assert_eq!(parsed.app.as_deref(), Some("Google Chrome"));
    assert_eq!(parsed.app_id.as_deref(), Some("com.google.Chrome"));

    let parsed_fallback = parse_macos_lsappinfo_foreground(
        r#"name="Finder" CFBundleIdentifier="com.apple.finder""#,
    )
    .expect("must parse Finder");
    assert_eq!(parsed_fallback.app.as_deref(), Some("Finder"));
    assert_eq!(parsed_fallback.app_id.as_deref(), Some("com.apple.finder"));

    let parsed_escaped = parse_macos_lsappinfo_foreground(
        r#""LSDisplayName"="Test \"App\"" bundleID=[ NULL ]"#,
    )
    .expect("must parse escaped quotes");
    assert_eq!(parsed_escaped.app.as_deref(), Some("Test \"App\""));
    assert_eq!(parsed_escaped.app_id, None);

    assert!(parse_macos_lsappinfo_foreground(r#"name=!!none "bundleID"="com.only.id""#).is_none());
    assert!(parse_macos_lsappinfo_foreground("").is_none());
    assert!(parse_macos_lsappinfo_foreground(r#""" ASN:0x0-0x1: bundleID="org.x""#).is_none());
    assert!(parse_macos_lsappinfo_foreground(r#""!!none" ASN:0x0-0x1: bundleID="org.x""#).is_none());
    assert!(parse_macos_lsappinfo_foreground(r#""[NULL]" ASN:0x0-0x1: bundleID="org.x""#).is_none());

    // Live LibreOffice Calc lsappinfo output (quoted app header before ASN:, no LSDisplayName/name)
    let libreoffice = parse_macos_lsappinfo_foreground(
        "\"LibreOffice\" ASN:0x0-0x6e4ea47c: (in front) \n    bundleID=\"org.libreoffice.script\"",
    )
    .expect("must parse leading quoted LibreOffice header before ASN:");
    assert_eq!(libreoffice.app.as_deref(), Some("LibreOffice"));
    assert_eq!(libreoffice.app_id.as_deref(), Some("org.libreoffice.script"));

    // Explicit LSDisplayName / name / CFBundleName keeps precedence over leading ASN header name
    let precedent = parse_macos_lsappinfo_foreground(
        "\"soffice\" ASN:0x0-0x6e4ea47c: (in front) LSDisplayName=\"LibreOffice Calc\" bundleID=\"org.libreoffice.script\"",
    )
    .expect("must preserve LSDisplayName precedence");
    assert_eq!(precedent.app.as_deref(), Some("LibreOffice Calc"));
    assert_eq!(precedent.app_id.as_deref(), Some("org.libreoffice.script"));

    // Tokenizer & macOS UTF-16 chunker checks
    assert!(tokenize_keyboard_text_segments("").is_empty());
    assert!(chunk_utf16_for_macos("", 20).is_empty());
    let mixed = "你好世界\t测试123\r\n第二行🎉\r-123";
    assert_eq!(
        tokenize_keyboard_text_segments(mixed),
        vec![
            KeyboardTextSegment::Text("你好世界".to_string()),
            KeyboardTextSegment::Tab,
            KeyboardTextSegment::Text("测试123".to_string()),
            KeyboardTextSegment::Return,
            KeyboardTextSegment::Text("第二行🎉".to_string()),
            KeyboardTextSegment::Return,
            KeyboardTextSegment::Text("-123".to_string()),
        ]
    );

    // Surrogate pair boundary check: 19 BMP chars + 1 emoji (2 UTF-16 units) MUST flush before emoji
    let boundary_str = format!("{}🎉end", "a".repeat(19));
    let chunks = chunk_utf16_for_macos(&boundary_str, 20);
    assert_eq!(chunks.len(), 2);
    assert_eq!(chunks[0].len(), 19);
    assert_eq!(chunks[1].len(), 5); // 2 (🎉) + 3 (end)
    for chunk in &chunks {
        assert!(chunk.len() <= 20);
        assert!(String::from_utf16(chunk).is_ok(), "must never split surrogate pair");
    }
    assert_eq!(
        String::from_utf16(&chunks.concat()).unwrap(),
        boundary_str
    );

    // CJK + emoji UTF-16 round-trip
    let cjk_chunks = chunk_utf16_for_macos("你好世界测试123第二行🎉", 20);
    assert_eq!(
        String::from_utf16(&cjk_chunks.concat()).unwrap(),
        "你好世界测试123第二行🎉"
    );

    // Linux backend selection & CLI safety (non-ASCII forbids ydotool; '--' protects leading '-')
    let x11_env: HashMap<String, String> = [("DISPLAY".into(), ":0".into())].into();
    let x11 = select_linux_keyboard_backend_with(&x11_env, "你好世界\t🎉", |n| {
        (n == "xdotool").then(|| PathBuf::from("/usr/bin/xdotool"))
    })
    .unwrap();
    assert_eq!(x11, LinuxKeyboardBackend::Xdotool(PathBuf::from("/usr/bin/xdotool")));
    let (_prog, x_args) =
        build_linux_keyboard_command_args(&x11, &KeyboardTextSegment::Text("--flag".into()));
    assert_eq!(
        x_args,
        vec!["type", "--clearmodifiers", "--delay", "0", "--", "--flag"]
    );
    // Script-tier delay selection and segment splitting for xdotool (ASCII=0, BMP non-ASCII=30, non-BMP=50)
    assert_eq!(
        build_linux_keyboard_command_args(&x11, &KeyboardTextSegment::Text("中文日本語한국어Привет".into())).1,
        vec!["type", "--clearmodifiers", "--delay", "30", "--", "中文日本語한국어Привет"]
    );
    assert_eq!(
        build_linux_keyboard_command_args(&x11, &KeyboardTextSegment::Text("🎉".into())).1,
        vec!["type", "--clearmodifiers", "--delay", "50", "--", "🎉"]
    );
    assert_eq!(
        build_linux_keyboard_command_args(&x11, &KeyboardTextSegment::Text("OK🎉测试".into())).1,
        vec!["type", "--clearmodifiers", "--delay", "50", "--", "OK🎉测试"]
    );
    assert!(split_xdotool_text_by_delay_tier("").is_empty());
    assert_eq!(split_xdotool_text_by_delay_tier("   "), vec![("   ".to_string(), 0)]);
    assert_eq!(
        split_xdotool_text_by_delay_tier("Hello中文123日本語한국어Привет🎉测试"),
        vec![
            ("Hello".to_string(), 0),
            ("中文".to_string(), 30),
            ("123".to_string(), 0),
            ("日本語한국어Привет".to_string(), 30),
            ("🎉".to_string(), 50),
            ("测试".to_string(), 30),
        ]
    );

    // Coexistence: DISPLAY + WAYLAND_DISPLAY with both xdotool and wtype installed MUST pick wtype (never xdotool)
    let coexist_env: HashMap<String, String> = [
        ("DISPLAY".into(), ":0".into()),
        ("WAYLAND_DISPLAY".into(), "wayland-0".into()),
    ]
    .into();
    let coexist_wtype_zh = select_linux_keyboard_backend_with(&coexist_env, "你好世界\t🎉", |n| {
        match n {
            "xdotool" => Some(PathBuf::from("/usr/bin/xdotool")),
            "wtype" => Some(PathBuf::from("/usr/bin/wtype")),
            _ => None,
        }
    })
    .unwrap();
    assert_eq!(
        coexist_wtype_zh,
        LinuxKeyboardBackend::Wtype(PathBuf::from("/usr/bin/wtype"))
    );
    let coexist_wtype_ascii = select_linux_keyboard_backend_with(&coexist_env, "hello", |n| {
        match n {
            "xdotool" => Some(PathBuf::from("/usr/bin/xdotool")),
            "wtype" => Some(PathBuf::from("/usr/bin/wtype")),
            _ => None,
        }
    })
    .unwrap();
    assert_eq!(
        coexist_wtype_ascii,
        LinuxKeyboardBackend::Wtype(PathBuf::from("/usr/bin/wtype"))
    );
    // When wtype is missing under Wayland+XWayland, non-ASCII falls back cleanly instead of selecting xdotool/ydotool
    assert_eq!(
        select_linux_keyboard_backend_with(&coexist_env, "你好", |n| {
            match n {
                "xdotool" => Some(PathBuf::from("/usr/bin/xdotool")),
                "ydotool" => Some(PathBuf::from("/usr/bin/ydotool")),
                _ => None,
            }
        }),
        Err("linux_unicode_keyboard_unavailable")
    );
    // Explicit XDG_SESSION_TYPE=x11 uses xdotool
    let explicit_x11_env: HashMap<String, String> = [
        ("DISPLAY".into(), ":0".into()),
        ("WAYLAND_DISPLAY".into(), "wayland-0".into()),
        ("XDG_SESSION_TYPE".into(), "x11".into()),
    ]
    .into();
    assert_eq!(
        select_linux_keyboard_backend_with(&explicit_x11_env, "你好", |n| {
            match n {
                "xdotool" => Some(PathBuf::from("/usr/bin/xdotool")),
                "wtype" => Some(PathBuf::from("/usr/bin/wtype")),
                _ => None,
            }
        }),
        Ok(LinuxKeyboardBackend::Xdotool(PathBuf::from("/usr/bin/xdotool")))
    );

    let wayland_env: HashMap<String, String> = [("WAYLAND_DISPLAY".into(), "wayland-0".into())].into();
    let wtype = select_linux_keyboard_backend_with(&wayland_env, "你好🎉", |n| {
        (n == "wtype").then(|| PathBuf::from("/usr/bin/wtype"))
    })
    .unwrap();
    assert_eq!(wtype, LinuxKeyboardBackend::Wtype(PathBuf::from("/usr/bin/wtype")));
    let (_wprog, w_args) =
        build_linux_keyboard_command_args(&wtype, &KeyboardTextSegment::Text("-123".into()));
    assert_eq!(w_args, vec!["--", "-123"]);

    // ydotool refuses non-ASCII so Chinese/emoji falls back cleanly to OCU instead of corrupting
    assert_eq!(
        select_linux_keyboard_backend_with(&wayland_env, "你好世界\t测试", |n| {
            (n == "ydotool").then(|| PathBuf::from("/usr/bin/ydotool"))
        }),
        Err("linux_unicode_keyboard_unavailable")
    );
    // Pure ASCII may use ydotool when xdotool/wtype are absent
    assert_eq!(
        select_linux_keyboard_backend_with(&wayland_env, "hello-123\t456\n", |n| {
            (n == "ydotool").then(|| PathBuf::from("/usr/bin/ydotool"))
        }),
        Ok(LinuxKeyboardBackend::Ydotool(PathBuf::from("/usr/bin/ydotool")))
    );

    // Windows SendInput script sanity: declares MOUSEINPUT/KEYBDINPUT/HARDWAREINPUT + UTF-8 Base64 decode
    let win_ps = build_windows_sendinput_ps_script();
    assert!(win_ps.contains("MOUSEINPUT"));
    assert!(win_ps.contains("KEYBDINPUT"));
    assert!(win_ps.contains("KEYEVENTF_UNICODE"));
    assert!(win_ps.contains("UTF8Encoding"));
    assert!(win_ps.contains("FromBase64String"));
    assert!(!encode_powershell_encoded_command(win_ps).is_empty());

    let official_aidesk = PathBuf::from(format!(
        "/Library/Application Support/imcodes-node/{MACOS_AIDESK_APP_NAME}/Contents/MacOS/{MACOS_AIDESK_EXECUTABLE}"
    ));
    let official_ocu = PathBuf::from(format!(
        "/Library/Application Support/imcodes-node/{MACOS_COMPUTER_USE_APP_NAME}/Contents/MacOS/{MACOS_COMPUTER_USE_EXECUTABLE}"
    ));
    assert!(should_use_macos_lsappinfo_foreground_probe_with(true, &official_aidesk, None, None));
    assert!(should_use_macos_lsappinfo_foreground_probe_with(true, &official_ocu, Some("  "), None));
    assert!(!should_use_macos_lsappinfo_foreground_probe_with(true, &official_aidesk, Some("/tmp/ocu"), None));
    assert!(!should_use_macos_lsappinfo_foreground_probe_with(true, &official_aidesk, None, Some("/tmp/dir")));
    assert!(!should_use_macos_lsappinfo_foreground_probe_with(true, Path::new("/tmp/open-computer-use"), None, None));
    assert!(!should_use_macos_lsappinfo_foreground_probe_with(false, &official_aidesk, None, None));
}

#[cfg(target_os = "linux")]
#[tokio::test]
pub(super) async fn action_batch_and_browser_batch_execute_step_delays_tight_probe_and_deadlines() {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::accept_async;
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;

    let dir = std::env::temp_dir().join(format!("imcodes-cu-delay-rust-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let log_file = dir.join("events.log");
    let lmode_file = dir.join("lmode.txt");
    let stub = dir.join("fake-ocu-delay.sh");
    let script = format!(
        r#"#!/bin/sh
LOG="{log}"
LMODE="{lmode}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
*'"method":"initialize"'*)
  printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":"2024-11-05","capabilities":{{}},"serverInfo":{{"name":"fake-delay-ocu","version":"1.0"}}}}}}\n' "$id"
  ;;
*'"method":"tools/call"'*)
  tool=$(printf '%s' "$line" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')
  ts=$(python3 -c 'import time;print(int(time.time()*1000))' 2>/dev/null || perl -MTime::HiRes=time -e 'printf "%d\n", time*1000')
  printf '%s|%s|%s\n' "$ts" "$tool" "$line" >> "$LOG"
  lmode=$(cat "$LMODE" 2>/dev/null || echo "normal")
  if [ "$tool" = "list_apps" ]; then
    if [ "$lmode" = "no_title" ]; then
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Notes\\"}}"}}]}}}}\n' "$id"
    else
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Notes\\",\\"windowTitle\\":\\"Inbox\\"}}"}}]}}}}\n' "$id"
    fi
  elif [ "$tool" = "get_app_state" ]; then
    printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"App: Notes\\nWindow: Inbox\\n[0] button \\"OK\\""}}]}}}}\n' "$id"
  else
    printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"ok"}}]}}}}\n' "$id"
  fi
  ;;
  esac
done
"#,
        log = log_file.display(),
        lmode = lmode_file.display()
    );
    std::fs::write(&stub, script).unwrap();
    std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();

    let prev = std::env::var_os("IMCODES_COMPUTER_USE_EXE");
    std::env::set_var("IMCODES_COMPUTER_USE_EXE", &stub);

    let mut mgr_inner = ComputerUseManager::new();
    mgr_inner.test_allow_headless_linux_ocu = true;
    let mgr = Arc::new(mgr_inner);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_auth_tx, auth_rx) = watch::channel(true);

    // 1. Tightened get_app_state probe params when list_apps has no windowTitle
    std::fs::write(&lmode_file, "no_title").unwrap();
    std::fs::write(&log_file, "").unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_tight_probe",
            "tool": "action_batch",
            "arguments": {
                "stopOnWindowChange": true,
                "returnStateAfter": "none",
                "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }]
            },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let tight_res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(tight_res["ok"], true, "{tight_res}");
    let tight_log = std::fs::read_to_string(&log_file).unwrap();
    let state_line = tight_log.lines().find(|l| l.contains("|get_app_state|")).unwrap();
    assert!(state_line.contains("\"text_limit\":200"), "{state_line}");
    assert!(state_line.contains("\"max_tree_nodes\":5"), "{state_line}");
    assert!(state_line.contains("\"max_tree_depth\":2"), "{state_line}");

    // 2. stepDelayMs + delayBeforeMs timing order (delay precedes foreground probe) & sleep interaction
    std::fs::write(&lmode_file, "normal").unwrap();
    std::fs::write(&log_file, "").unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_delay_order",
            "tool": "action_batch",
            "arguments": {
                "app": "Notes",
                "stopOnWindowChange": true,
                "stepDelayMs": 90,
                "returnStateAfter": "none",
                "steps": [
                    { "tool": "click", "arguments": { "x": 1, "y": 1 } },
                    { "tool": "click", "arguments": { "x": 2, "y": 2 }, "delayBeforeMs": 0 },
                    { "tool": "sleep", "arguments": { "ms": 20 } },
                    { "tool": "click", "arguments": { "x": 3, "y": 3 } },
                    { "tool": "click", "arguments": { "x": 4, "y": 4 }, "delayBeforeMs": 80 }
                ]
            },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let order_res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(order_res["ok"], true, "{order_res}");
    let order_log = std::fs::read_to_string(&log_file).unwrap();
    let events: Vec<(i64, String)> = order_log
        .lines()
        .filter_map(|l| {
            let mut parts = l.splitn(3, '|');
            let ts = parts.next()?.parse::<i64>().ok()?;
            let tool = parts.next()?.to_string();
            Some((ts, tool))
        })
        .collect();
    let clicks: Vec<i64> = events.iter().filter(|e| e.1 == "click").map(|e| e.0).collect();
    let probes: Vec<i64> = events.iter().filter(|e| e.1 == "list_apps").map(|e| e.0).collect();
    assert_eq!(clicks.len(), 4);
    assert_eq!(probes.len(), 5);
    assert!(probes[4] - clicks[2] >= 65, "delayBeforeMs must precede step 4 list_apps probe: {events:?}");
    assert!(probes[1] - clicks[0] < 65, "delayBeforeMs=0 must override stepDelayMs=90: {events:?}");

    // 3. Deadline expiration during stepDelayMs
    std::fs::write(&log_file, "").unwrap();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_delay_deadline",
            "tool": "action_batch",
            "arguments": {
                "app": "Notes",
                "returnStateAfter": "none",
                "steps": [
                    { "tool": "click", "arguments": { "x": 1, "y": 1 } },
                    { "tool": "click", "arguments": { "x": 2, "y": 2 }, "delayBeforeMs": [1500, 1500] }
                ]
            },
            "timeoutMs": 1000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let dl_res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(dl_res["ok"], false, "{dl_res}");
    assert_eq!(dl_res["timedOut"], true, "{dl_res}");
    let dl_summary: Value = serde_json::from_str(dl_res["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(dl_summary["completedSteps"], 1);
    assert_eq!(dl_summary["failedStepIndex"], 1);

    if let Some(p) = prev {
        std::env::set_var("IMCODES_COMPUTER_USE_EXE", p);
    } else {
        std::env::remove_var("IMCODES_COMPUTER_USE_EXE");
    }
    let _ = std::fs::remove_dir_all(&dir);

    // 4. browser_batch stepDelayMs + delayBeforeMs + deadline cutoff over local CDP WS
    let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_addr = ws_listener.local_addr().unwrap();
    let ws_ep = format!("ws://{ws_addr}/devtools/page/bb-delay");
    let eval_times: Arc<std::sync::Mutex<Vec<Instant>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let eval_times_srv = Arc::clone(&eval_times);
    tokio::spawn(async move {
        while let Ok((stream, _)) = ws_listener.accept().await {
            let eval_times_conn = Arc::clone(&eval_times_srv);
            tokio::spawn(async move {
                let mut ws = accept_async(stream).await.unwrap();
                while let Some(Ok(msg)) = ws.next().await {
                    if let Message::Text(txt) = msg {
                        let req: Value = serde_json::from_str(&txt).unwrap();
                        let id = req["id"].as_u64().unwrap();
                        let method = req["method"].as_str().unwrap_or("");
                        if method == "Page.navigate" {
                            let _ = ws.send(Message::Text(json!({ "id": id, "result": { "frameId": "f1" } }).to_string().into())).await;
                            let _ = ws.send(Message::Text(json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } }).to_string().into())).await;
                            continue;
                        }
                        if method == "Runtime.evaluate" {
                            eval_times_conn.lock().unwrap().push(Instant::now());
                        }
                        let expr = req["params"]["expression"].as_str().unwrap_or("");
                        let reply = if method == "Runtime.evaluate" && expr == "navigator.userAgent" {
                            json!({ "id": id, "result": { "result": { "value": "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36" } } })
                        } else if method == "Runtime.evaluate" && expr == "location.href" {
                            json!({ "id": id, "result": { "result": { "value": "about:blank" } } })
                        } else if method == "Runtime.evaluate" {
                            json!({ "id": id, "result": { "result": { "value": true } } })
                        } else {
                            json!({ "id": id, "result": {} })
                        };
                        let _ = ws.send(Message::Text(reply.to_string().into())).await;
                    }
                }
            });
        }
    });
    let http_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http_base = format!("http://{}", http_listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = http_listener.accept().await {
            let ws_ep = ws_ep.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let body = if req.contains("/json/version") {
                    json!({ "User-Agent": "HeadlessChrome/130.0.0.0" })
                } else {
                    json!({ "webSocketDebuggerUrl": ws_ep })
                };
                let body_str = serde_json::to_string(&body).unwrap();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body_str.len(),
                    body_str
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_bb_delay_open",
            "tool": "browser_open",
            "arguments": { "cdpEndpoint": http_base, "url": "https://bb-delay.test/", "returnSnapshotAfter": false },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let bb_open = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(bb_open["ok"], true, "{bb_open}");

    eval_times.lock().unwrap().clear();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_bb_delay_run",
            "tool": "browser_batch",
            "arguments": {
                "returnSnapshotAfter": false,
                "stepDelayMs": 90,
                "steps": [
                    { "tool": "browser_click", "arguments": { "selector": "#s0" } },
                    { "tool": "browser_click", "arguments": { "selector": "#s1" }, "delayBeforeMs": 0 },
                    { "tool": "sleep", "arguments": { "ms": 20 } },
                    { "tool": "browser_click", "arguments": { "selector": "#s3" } },
                    { "tool": "browser_click", "arguments": { "selector": "#s4" }, "delayBeforeMs": 80 }
                ]
            },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let bb_run = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(bb_run["ok"], true, "{bb_run}");
    let ts_list = eval_times.lock().unwrap().clone();
    assert_eq!(ts_list.len(), 4);
    assert!(ts_list[1].duration_since(ts_list[0]) < Duration::from_millis(65));
    assert!(ts_list[3].duration_since(ts_list[2]) >= Duration::from_millis(65));

    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_bb_delay_timeout",
            "tool": "browser_batch",
            "arguments": {
                "returnSnapshotAfter": false,
                "steps": [
                    { "tool": "browser_click", "arguments": { "selector": "#s0" } },
                    { "tool": "browser_click", "arguments": { "selector": "#s1" }, "delayBeforeMs": 1500 }
                ]
            },
            "timeoutMs": 1000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let bb_to = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(bb_to["ok"], false, "{bb_to}");
    assert_eq!(bb_to["timedOut"], true, "{bb_to}");
    assert!(bb_to["error"].as_str().unwrap().contains("browser_timeout"), "{bb_to}");
    let bb_to_summary: Value = serde_json::from_str(bb_to["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(bb_to_summary["stoppedEarly"], true, "{bb_to_summary}");
    assert_eq!(bb_to_summary["completedSteps"], 1, "{bb_to_summary}");
    assert_eq!(bb_to_summary["failedStepIndex"], 1, "{bb_to_summary}");

    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_rust_bb_delay_close",
            "tool": "browser_close",
            "arguments": {},
            "timeoutMs": 2000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let _ = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await;
}

#[cfg(target_os = "linux")]
#[tokio::test]
pub(super) async fn batch_wait_cancel_preserves_completed_steps_and_browser_cleanup_via_dispatch() {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::accept_async;
    let _env_guard = TEST_OCU_ENV_LOCK.lock().await;

    let dir = std::env::temp_dir().join(format!("imcodes-cu-cancel-rust-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let log_file = dir.join("calls.log");
    let stub = dir.join("fake-ocu-cancel.sh");
    let script = format!(
        r#"#!/bin/sh
LOG="{log}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
*'"method":"initialize"'*)
  printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":"2024-11-05","capabilities":{{}},"serverInfo":{{"name":"fake-cancel-ocu","version":"1.0"}}}}}}\n' "$id"
  ;;
*'"method":"tools/call"'*)
  tool=$(printf '%s' "$line" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')
  printf '%s\n' "$tool" >> "$LOG"
  if [ "$tool" = "list_apps" ]; then
    printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Notes\\",\\"windowTitle\\":\\"Inbox\\"}}"}}]}}}}\n' "$id"
  else
    printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"ok"}}]}}}}\n' "$id"
  fi
  ;;
  esac
done
"#,
        log = log_file.display(),
    );
    std::fs::write(&stub, script).unwrap();
    std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();

    struct EnvRestoreGuard(Option<std::ffi::OsString>);
    impl Drop for EnvRestoreGuard {
        fn drop(&mut self) {
            if let Some(p) = self.0.take() {
                std::env::set_var("IMCODES_COMPUTER_USE_EXE", p);
            } else {
                std::env::remove_var("IMCODES_COMPUTER_USE_EXE");
            }
        }
    }
    let _env_restore = EnvRestoreGuard(std::env::var_os("IMCODES_COMPUTER_USE_EXE"));
    std::env::set_var("IMCODES_COMPUTER_USE_EXE", &stub);

    let mut mgr_inner = ComputerUseManager::new();
    mgr_inner.test_allow_headless_linux_ocu = true;
    let mgr = Arc::new(mgr_inner);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();

    // 1. action_batch: step 0 completes, cancel_all() fires while waiting on step 1 delayBeforeMs ->
    //    preserves completedSteps=1, failedStepIndex=1
    {
        let (_auth_tx, auth_rx) = watch::channel(true);
        let mgr_c = Arc::clone(&mgr);
        let tx_c = out_tx.clone();
        let log_c = log_file.clone();
        let _ = std::fs::write(&log_file, "");
        let handle = tokio::spawn(async move {
            mgr_c
                .dispatch(
                    json!({
                        "type": "computer.use",
                        "correlationId": "corr_ab_cancel_step1",
                        "tool": "action_batch",
                        "arguments": {
                            "app": "Notes",
                            "returnStateAfter": "none",
                            "steps": [
                                { "tool": "click", "arguments": { "x": 1, "y": 1 } },
                                { "tool": "click", "arguments": { "x": 2, "y": 2 }, "delayBeforeMs": 2500 }
                            ]
                        },
                        "timeoutMs": 5000
                    }),
                    tx_c,
                    auth_rx,
                )
                .await;
        });
        for _ in 0..100 {
            if std::fs::read_to_string(&log_c).unwrap_or_default().contains("click") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
        mgr.cancel_all().await;
        handle.await.unwrap();
        let ab_res = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(ab_res["ok"], false, "{ab_res}");
        assert!(ab_res["error"].as_str().unwrap().contains("authority_revoked"), "{ab_res}");
        let summary: Value = serde_json::from_str(ab_res["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(summary["stoppedEarly"], true, "{summary}");
        assert_eq!(summary["completedSteps"], 1, "{summary}");
        assert_eq!(summary["failedStepIndex"], 1, "{summary}");
        let log_after = std::fs::read_to_string(&log_file).unwrap();
        assert_eq!(log_after.lines().filter(|l| *l == "click").count(), 1);
    }

    drop(_env_restore);
    let _ = std::fs::remove_dir_all(&dir);

    // 2. browser_batch: step 0 completes, cancel_tx fires while waiting on step 1 delayBeforeMs ->
    //    preserves completedSteps=1, failedStepIndex=1 AND cleans up browser session
    let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_addr = ws_listener.local_addr().unwrap();
    let ws_ep = format!("ws://{ws_addr}/devtools/page/bb-cancel");
    let eval_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let eval_count_srv = Arc::clone(&eval_count);
    tokio::spawn(async move {
        while let Ok((stream, _)) = ws_listener.accept().await {
            let eval_c = Arc::clone(&eval_count_srv);
            tokio::spawn(async move {
                let mut ws = accept_async(stream).await.unwrap();
                while let Some(Ok(msg)) = ws.next().await {
                    if let Message::Text(txt) = msg {
                        let req: Value = serde_json::from_str(&txt).unwrap();
                        let id = req["id"].as_u64().unwrap();
                        let method = req["method"].as_str().unwrap_or("");
                        if method == "Page.navigate" {
                            let _ = ws.send(Message::Text(json!({ "id": id, "result": { "frameId": "f1" } }).to_string().into())).await;
                            let _ = ws.send(Message::Text(json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } }).to_string().into())).await;
                            continue;
                        }
                        let expr = req["params"]["expression"].as_str().unwrap_or("");
                        if method == "Runtime.evaluate" && expr != "navigator.userAgent" && expr != "location.href" {
                            eval_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        }
                        let reply = if method == "Runtime.evaluate" && expr == "navigator.userAgent" {
                            json!({ "id": id, "result": { "result": { "value": "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36" } } })
                        } else if method == "Runtime.evaluate" && expr == "location.href" {
                            json!({ "id": id, "result": { "result": { "value": "about:blank" } } })
                        } else if method == "Runtime.evaluate" {
                            json!({ "id": id, "result": { "result": { "value": true } } })
                        } else {
                            json!({ "id": id, "result": {} })
                        };
                        let _ = ws.send(Message::Text(reply.to_string().into())).await;
                    }
                }
            });
        }
    });
    let http_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http_base = format!("http://{}", http_listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = http_listener.accept().await {
            let ws_ep = ws_ep.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let body = if req.contains("/json/version") {
                    json!({ "User-Agent": "HeadlessChrome/130.0.0.0" })
                } else {
                    json!({ "webSocketDebuggerUrl": ws_ep })
                };
                let body_str = serde_json::to_string(&body).unwrap();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body_str.len(),
                    body_str
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    let (_open_tx, open_auth_rx) = watch::channel(true);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_bb_cancel_open",
            "tool": "browser_open",
            "arguments": { "cdpEndpoint": http_base, "url": "https://bb-cancel.test/", "returnSnapshotAfter": false },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        open_auth_rx,
    )
    .await;
    let open_res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(open_res["ok"], true, "{open_res}");

    eval_count.store(0, std::sync::atomic::Ordering::SeqCst);
    let (_bb_auth_tx, bb_auth_rx) = watch::channel(true);
    let mgr_bb = Arc::clone(&mgr);
    let tx_bb = out_tx.clone();
    let eval_bb = Arc::clone(&eval_count);
    let bb_handle = tokio::spawn(async move {
        mgr_bb
            .dispatch(
                json!({
                    "type": "computer.use",
                    "correlationId": "corr_bb_cancel_step1",
                    "tool": "browser_batch",
                    "arguments": {
                        "returnSnapshotAfter": false,
                        "steps": [
                            { "tool": "browser_click", "arguments": { "selector": "#s0" } },
                            { "tool": "browser_click", "arguments": { "selector": "#s1" }, "delayBeforeMs": 2500 }
                        ]
                    },
                    "timeoutMs": 5000
                }),
                tx_bb,
                bb_auth_rx,
            )
            .await;
    });
    for _ in 0..100 {
        if eval_bb.load(std::sync::atomic::Ordering::SeqCst) >= 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(40)).await;
    let next_cancel = mgr.cancel_tx.borrow().wrapping_add(1);
    let _ = mgr.cancel_tx.send(next_cancel);
    bb_handle.await.unwrap();
    let bb_res = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(bb_res["ok"], false, "{bb_res}");
    assert!(bb_res["error"].as_str().unwrap().contains("authority_revoked"), "{bb_res}");
    let bb_summary: Value = serde_json::from_str(bb_res["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(bb_summary["stoppedEarly"], true, "{bb_summary}");
    assert_eq!(bb_summary["completedSteps"], 1, "{bb_summary}");
    assert_eq!(bb_summary["failedStepIndex"], 1, "{bb_summary}");
    assert_eq!(eval_count.load(std::sync::atomic::Ordering::SeqCst), 1);

    // Verify browser cleanup ran on cancel
    let (_snap_tx, snap_auth_rx) = watch::channel(true);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_bb_cancel_after_snap",
            "tool": "browser_snapshot",
            "arguments": {},
            "timeoutMs": 2000
        }),
        out_tx.clone(),
        snap_auth_rx,
    )
    .await;
    let snap_after = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(snap_after["ok"], false);
    assert_eq!(snap_after["error"], "browser_session_not_open");
}

#[tokio::test]
pub(super) async fn sleep_with_deadline_and_cancel_rejects_expired_wakeup_and_browser_trailing_snapshot_cancel_fails_preserving_steps() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::accept_async;

    // 1. sleep_with_deadline_and_cancel when dur == rem must return Deadline upon waking at/after deadline
    let (_cancel_tx, mut cancel_rx) = watch::channel(0u64);
    let dl = Instant::now() + Duration::from_millis(40);
    let wait_res = sleep_with_deadline_and_cancel(Duration::from_millis(40), dl, &mut cancel_rx).await;
    assert!(matches!(wait_res, Err(BatchWaitAbort::Deadline)));

    // 2. browser_batch: all steps finish, cancel fires during delayed trailing snapshot ->
    //    must return ok=false error="authority_revoked" with completedSteps=1, failedStepIndex=null, and clean up session
    let snap_started = Arc::new(tokio::sync::Notify::new());
    let snap_started_srv = Arc::clone(&snap_started);
    let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_addr = ws_listener.local_addr().unwrap();
    let ws_ep = format!("ws://{ws_addr}/devtools/page/bb-snap-cancel");
    tokio::spawn(async move {
        while let Ok((stream, _)) = ws_listener.accept().await {
            let notify = Arc::clone(&snap_started_srv);
            tokio::spawn(async move {
                let mut ws = accept_async(stream).await.unwrap();
                while let Some(Ok(msg)) = ws.next().await {
                    if let Message::Text(txt) = msg {
                        let req: Value = serde_json::from_str(&txt).unwrap();
                        let id = req["id"].as_u64().unwrap();
                        let method = req["method"].as_str().unwrap_or("");
                        if method == "Page.navigate" {
                            let _ = ws.send(Message::Text(json!({ "id": id, "result": { "frameId": "f1" } }).to_string().into())).await;
                            let _ = ws.send(Message::Text(json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } }).to_string().into())).await;
                            continue;
                        }
                        let expr = req["params"]["expression"].as_str().unwrap_or("");
                        if method == "Runtime.evaluate" && expr.contains("visibleText") && expr.contains("elements") {
                            notify.notify_one();
                            tokio::time::sleep(Duration::from_secs(5)).await;
                            continue;
                        }
                        let reply = if method == "Runtime.evaluate" && expr == "navigator.userAgent" {
                            json!({ "id": id, "result": { "result": { "value": "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36" } } })
                        } else if method == "Runtime.evaluate" && expr == "location.href" {
                            json!({ "id": id, "result": { "result": { "value": "about:blank" } } })
                        } else if method == "Runtime.evaluate" {
                            json!({ "id": id, "result": { "result": { "value": true } } })
                        } else {
                            json!({ "id": id, "result": {} })
                        };
                        let _ = ws.send(Message::Text(reply.to_string().into())).await;
                    }
                }
            });
        }
    });
    let http_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http_base = format!("http://{}", http_listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = http_listener.accept().await {
            let ws_ep = ws_ep.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let body = if req.contains("/json/version") {
                    json!({ "User-Agent": "HeadlessChrome/130.0.0.0" })
                } else {
                    json!({ "webSocketDebuggerUrl": ws_ep })
                };
                let body_str = serde_json::to_string(&body).unwrap();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body_str.len(),
                    body_str
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    let mgr = Arc::new(ComputerUseManager::new());
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let (_open_tx, open_auth_rx) = watch::channel(true);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_snap_cancel_open",
            "tool": "browser_open",
            "arguments": { "cdpEndpoint": http_base, "url": "https://snap-cancel.test/", "returnSnapshotAfter": false },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        open_auth_rx,
    )
    .await;
    let open_res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(open_res["ok"], true, "{open_res}");

    let (_bb_tx, bb_auth_rx) = watch::channel(true);
    let mgr_bb = Arc::clone(&mgr);
    let tx_bb = out_tx.clone();
    let handle = tokio::spawn(async move {
        mgr_bb
            .dispatch(
                json!({
                    "type": "computer.use",
                    "correlationId": "corr_snap_cancel_batch",
                    "tool": "browser_batch",
                    "arguments": {
                        "returnSnapshotAfter": true,
                        "steps": [{ "tool": "browser_click", "arguments": { "selector": "#s0" } }]
                    },
                    "timeoutMs": 5000
                }),
                tx_bb,
                bb_auth_rx,
            )
            .await;
    });

    tokio::time::timeout(Duration::from_secs(3), snap_started.notified()).await.unwrap();
    let next_cancel = mgr.cancel_tx.borrow().wrapping_add(1);
    let _ = mgr.cancel_tx.send(next_cancel);
    handle.await.unwrap();

    let snap_cancel_res = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(snap_cancel_res["ok"], false, "{snap_cancel_res}");
    assert_eq!(snap_cancel_res["error"], "authority_revoked", "{snap_cancel_res}");
    let summary: Value = serde_json::from_str(snap_cancel_res["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(summary["completedSteps"], 1, "{summary}");
    assert_eq!(summary["totalSteps"], 1, "{summary}");
    assert!(summary["failedStepIndex"].is_null(), "must not fabricate failedStepIndex: {summary}");

    let (_after_tx, after_auth_rx) = watch::channel(true);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_snap_cancel_after",
            "tool": "browser_snapshot",
            "arguments": {},
            "timeoutMs": 2000
        }),
        out_tx.clone(),
        after_auth_rx,
    )
    .await;
    let after_res = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(after_res["ok"], false);
    assert_eq!(after_res["error"], "browser_session_not_open");
}

pub(super) fn minimal_test_jpeg_1280x720() -> Vec<u8> {
    let mut bytes = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x4A, 0x46];
    bytes.extend_from_slice(&[0xFF, 0xC0, 0x00, 0x11, 0x08]);
    bytes.extend_from_slice(&720u16.to_be_bytes());
    bytes.extend_from_slice(&1280u16.to_be_bytes());
    bytes.extend_from_slice(&[0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
    bytes.extend_from_slice(&[0xFF, 0xD9]);
    bytes
}

pub(super) struct MockBatchKvmDriver {
    pub(super) hid_ops: Arc<std::sync::Mutex<Vec<String>>>,
    pub(super) snap_calls: Arc<std::sync::atomic::AtomicUsize>,
    pub(super) fail_on_hid_call: Arc<std::sync::atomic::AtomicUsize>,
    pub(super) auth_fail_on_hid_call: Arc<std::sync::atomic::AtomicBool>,
    pub(super) oversized_snapshot: Arc<std::sync::atomic::AtomicBool>,
    pub(super) snap_delay_ms: Arc<std::sync::atomic::AtomicU64>,
}

impl MockBatchKvmDriver {
    pub(super) fn new() -> Self {
        Self {
            hid_ops: Arc::new(std::sync::Mutex::new(Vec::new())),
            snap_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            fail_on_hid_call: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            auth_fail_on_hid_call: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            oversized_snapshot: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            snap_delay_ms: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        }
    }
}

impl crate::kvm::driver::KvmDriver for MockBatchKvmDriver {
    fn driver_id(&self) -> &'static str {
        "mock_batch_kvm"
    }
    fn backend_id(&self) -> String {
        "mock_kvm".to_string()
    }
    fn has_explicit_configuration(&self) -> bool {
        true
    }
    fn probe(&self) -> futures_util::future::BoxFuture<'_, crate::kvm::driver::KvmProbeResult> {
        Box::pin(async {
            crate::kvm::driver::KvmProbeResult {
                available: true,
                backend: Some("mock_kvm".to_string()),
                video_mjpeg: true,
                hid: true,
                ..Default::default()
            }
        })
    }
    fn snapshot(
        &self,
    ) -> futures_util::future::BoxFuture<
        '_,
        Result<crate::kvm::driver::KvmCapturedFrame, crate::kvm::KvmError>,
    > {
        let snaps = Arc::clone(&self.snap_calls);
        let oversized = Arc::clone(&self.oversized_snapshot);
        let delay_ms = self.snap_delay_ms.load(std::sync::atomic::Ordering::Acquire);
        Box::pin(async move {
            snaps.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            if delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            let jpeg_bytes = if oversized.load(std::sync::atomic::Ordering::Acquire) {
                let mut big = minimal_test_jpeg_1280x720();
                big.resize(COMPUTER_USE_MAX_IMAGE_BASE64_BYTES + 1024, 0xAB);
                big
            } else {
                minimal_test_jpeg_1280x720()
            };
            Ok(crate::kvm::driver::KvmCapturedFrame {
                jpeg_bytes,
                width: Some(1280),
                height: Some(720),
            })
        })
    }
    fn start_stream(
        &self,
        _frame_tx: mpsc::Sender<
            Result<crate::kvm::driver::KvmCapturedFrame, crate::kvm::KvmError>,
        >,
        _stop_rx: watch::Receiver<bool>,
    ) -> futures_util::future::BoxFuture<'_, Result<(), crate::kvm::KvmError>> {
        Box::pin(async { Ok(()) })
    }
    fn send_hid(
        &self,
        cmd: crate::kvm::driver::KvmHidCommand,
    ) -> futures_util::future::BoxFuture<'_, Result<(), crate::kvm::KvmError>> {
        let ops = Arc::clone(&self.hid_ops);
        let fail_on = Arc::clone(&self.fail_on_hid_call);
        let auth_fail = Arc::clone(&self.auth_fail_on_hid_call);
        Box::pin(async move {
            let n = {
                let mut guard = ops.lock().unwrap();
                guard.push(format!("{cmd:?}"));
                guard.len()
            };
            let target = fail_on.load(std::sync::atomic::Ordering::Acquire);
            if target > 0 && n == target {
                if auth_fail.load(std::sync::atomic::Ordering::Acquire) {
                    return Err(crate::kvm::KvmError::new(
                        crate::kvm::KVM_ERROR_AUTH_FAILED,
                        "KVM HID print authentication failed",
                    ));
                }
                return Err(crate::kvm::KvmError::new(
                    crate::kvm::KVM_ERROR_HID_UNAVAILABLE,
                    "injected_hid_failure",
                ));
            }
            Ok(())
        })
    }
    fn msd(
        &self,
        _req: crate::kvm::driver::KvmMsdRequest,
    ) -> futures_util::future::BoxFuture<'_, Result<Value, crate::kvm::KvmError>> {
        Box::pin(async { Ok(json!({})) })
    }
    fn atx(
        &self,
        _action: String,
    ) -> futures_util::future::BoxFuture<'_, Result<Value, crate::kvm::KvmError>> {
        Box::pin(async { Ok(json!({})) })
    }
}

#[tokio::test]
pub(super) async fn kvm_action_batch_executes_mixed_hid_sleep_delays_and_trailing_state_modes() {
    use std::sync::atomic::Ordering;

    assert!(is_kvm_routable_ocu_tool("action_batch"));

    let driver = Arc::new(MockBatchKvmDriver::new());
    let plugin = Arc::new(crate::kvm::KvmPlugin::from_driver(Arc::clone(&driver) as Arc<dyn crate::kvm::driver::KvmDriver>));
    let mut mgr_inner = ComputerUseManager::new().with_kvm_plugin(Arc::clone(&plugin));
    mgr_inner.test_force_missing_desktop_ocu = true;
    let mgr = Arc::new(mgr_inner);

    let (_ws_tx, mut ws_rx) = mpsc::unbounded_channel();
    let (auth_tx, auth_rx) = watch::channel(true);
    plugin.on_authenticated(_ws_tx, auth_rx.clone());
    let _idle = tokio::time::timeout(Duration::from_secs(10), ws_rx.recv()).await.unwrap().unwrap();
    let _keep_auth = auth_tx;

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();

    // 1. Mixed HID + sleep + drag (duration_ms) + stepDelayMs + delayBeforeMs with returnStateAfter="none"
    //    and omitted stopOnWindowChange (defaults to true, must succeed on pre-UIA KVM).
    let t0 = Instant::now();
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_kvm_ab_none",
            "tool": "action_batch",
            "arguments": {
                "returnStateAfter": "none",
                "stepDelayMs": 10,
                "steps": [
                    { "tool": "click", "arguments": { "x": 100, "y": 200 } },
                    { "tool": "sleep", "arguments": { "ms": 30 } },
                    { "tool": "drag", "delayBeforeMs": 10, "arguments": { "startX": 10, "startY": 10, "endX": 50, "endY": 50, "duration_ms": 500 } },
                    { "tool": "type_text", "arguments": { "text": "hi" } },
                    { "tool": "press_key", "arguments": { "key": "Enter" } }
                ]
            },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_none = tokio::time::timeout(Duration::from_secs(8), out_rx.recv())
        .await
        .expect("timed out waiting for corr_kvm_ab_none (timeoutMs=5000)")
        .unwrap();
    let elapsed = t0.elapsed();
    assert_eq!(res_none["ok"], true, "{res_none}");
    assert!(elapsed >= Duration::from_millis(45), "expected sleep+delays >= 45ms, got {elapsed:?}");
    let summary_none: Value = serde_json::from_str(res_none["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(summary_none["ok"], true);
    assert_eq!(summary_none["completedSteps"], 5);
    assert_eq!(summary_none["totalSteps"], 5);
    assert!(!res_none["content"].as_array().unwrap().iter().any(|c| c["type"] == "image"));
    let snaps_after_first = driver.snap_calls.load(Ordering::Acquire);
    assert!(snaps_after_first <= 1, "at most 1 lazy frame_dims snapshot, got {snaps_after_first}");
    // Run a second returnStateAfter="none" batch: cached dims mean 0 extra snapshots and 0 images.
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_kvm_ab_none_cached",
            "tool": "action_batch",
            "arguments": {
                "returnStateAfter": "none",
                "steps": [{ "tool": "click", "arguments": { "x": 120, "y": 220 } }]
            },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_none_2 = tokio::time::timeout(Duration::from_secs(8), out_rx.recv())
        .await
        .expect("timed out waiting for corr_kvm_ab_none_cached (timeoutMs=5000)")
        .unwrap();
    assert_eq!(res_none_2["ok"], true, "{res_none_2}");
    assert!(!res_none_2["content"].as_array().unwrap().iter().any(|c| c["type"] == "image"));
    assert_eq!(driver.snap_calls.load(Ordering::Acquire), snaps_after_first);
    let recorded = driver.hid_ops.lock().unwrap().clone();
    assert!(recorded.iter().any(|op| op.contains("MouseMoveAbs")), "{recorded:?}");
    assert!(recorded.iter().any(|op| op.contains("TypeText { text: \"hi\" }")), "{recorded:?}");
    assert!(recorded.iter().any(|op| op.contains("Key { key: \"Enter\"")), "{recorded:?}");

    // 2. returnStateAfter="snapshot" and default ("app_state") attach trailing compressed KVM screenshot.
    for (idx, extra_arg) in [
        json!({ "returnStateAfter": "snapshot" }),
        json!({}),
    ]
    .into_iter()
    .enumerate()
    {
        let mut batch_args = extra_arg;
        batch_args.as_object_mut().unwrap().insert(
            "steps".to_string(),
            json!([
                { "tool": "move", "arguments": { "x": 300, "y": 400 } },
                { "tool": "click", "arguments": { "x": 300, "y": 400 } }
            ]),
        );
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": format!("corr_kvm_ab_snap_{idx}"),
                "tool": "action_batch",
                "arguments": batch_args,
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let res_snap = tokio::time::timeout(Duration::from_secs(8), out_rx.recv())
            .await
            .expect("timed out waiting for corr_kvm_ab_snap (timeoutMs=5000)")
            .unwrap();
        assert_eq!(res_snap["ok"], true, "{res_snap}");
        let items = res_snap["content"].as_array().unwrap();
        assert!(items.iter().any(|c| c["type"] == "image" && c["mimeType"] == "image/jpeg"), "{res_snap}");
    }
    assert_eq!(driver.snap_calls.load(Ordering::Acquire), snaps_after_first + 2);

    // 3. Oversized trailing snapshot must fail compression limit safely without breaking completed batch.
    driver.oversized_snapshot.store(true, Ordering::Release);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_kvm_ab_oversized_snap",
            "tool": "action_batch",
            "arguments": {
                "returnStateAfter": "snapshot",
                "steps": [{ "tool": "click", "arguments": { "x": 50, "y": 50 } }]
            },
            "timeoutMs": 5000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    // Windows CI spawns PowerShell to compress >2MB snapshots under timeoutMs=5000.
    let res_over = tokio::time::timeout(Duration::from_secs(8), out_rx.recv())
        .await
        .expect("timed out waiting for corr_kvm_ab_oversized_snap (timeoutMs=5000)")
        .unwrap();
    assert_eq!(res_over["ok"], true, "oversized trailing snapshot must not fail completed batch: {res_over}");
    assert!(!res_over["content"].as_array().unwrap().iter().any(|c| c["type"] == "image"));
    driver.oversized_snapshot.store(false, Ordering::Release);

    plugin.on_disconnected().await;
}

#[tokio::test]
pub(super) async fn kvm_action_batch_fail_closed_guards_deadline_cancel_auth_and_coexistence() {
    use std::sync::atomic::Ordering;

    let driver = Arc::new(MockBatchKvmDriver::new());
    let plugin = Arc::new(crate::kvm::KvmPlugin::from_driver(Arc::clone(&driver) as Arc<dyn crate::kvm::driver::KvmDriver>));
    let mut mgr_inner = ComputerUseManager::new().with_kvm_plugin(Arc::clone(&plugin));
    mgr_inner.test_force_missing_desktop_ocu = true;
    let mgr = Arc::new(mgr_inner);

    let (_ws_tx, mut ws_rx) = mpsc::unbounded_channel();
    let (auth_tx, auth_rx) = watch::channel(true);
    plugin.on_authenticated(_ws_tx, auth_rx.clone());
    let _idle = tokio::time::timeout(Duration::from_secs(10), ws_rx.recv()).await.unwrap().unwrap();

    let (out_tx, mut out_rx) = mpsc::unbounded_channel();

    // 1. Explicit expectedApp / expectedWindowTitle fails closed on pre-UIA KVM without running steps.
    for (tag, guard_field, guard_val) in [
        ("app", "expectedApp", "Safari"),
        ("title", "expectedWindowTitle", "Inbox"),
    ] {
        let hid_before = driver.hid_ops.lock().unwrap().len();
        let snap_before = driver.snap_calls.load(Ordering::Acquire);
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": format!("corr_kvm_guard_{tag}"),
                "tool": "action_batch",
                "arguments": {
                    guard_field: guard_val,
                    "returnStateAfter": "none",
                    "steps": [{ "tool": "click", "arguments": { "x": 10, "y": 10 } }]
                },
                "timeoutMs": 3000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let res = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res["ok"], false, "{res}");
        assert_eq!(res["error"], "step_failed:0:foreground_context_unavailable", "{res}");
        assert_eq!(driver.hid_ops.lock().unwrap().len(), hid_before);
        assert_eq!(driver.snap_calls.load(Ordering::Acquire), snap_before);
    }

    // 2. Failing HID step stops batch early and records failedStepIndex & completedSteps.
    let hid_before = driver.hid_ops.lock().unwrap().len();
    driver.fail_on_hid_call.store(hid_before + 3, Ordering::Release); // fail on step 1 (after step 0 move+press+release -> step 1 key)
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_kvm_step_fail",
            "tool": "action_batch",
            "arguments": {
                "returnStateAfter": "none",
                "steps": [
                    { "tool": "press_key", "arguments": { "key": "a" } },
                    { "tool": "press_key", "arguments": { "key": "b" } },
                    { "tool": "press_key", "arguments": { "key": "c" } }
                ]
            },
            "timeoutMs": 3000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_fail = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_fail["ok"], false, "{res_fail}");
    let err_str = res_fail["error"].as_str().unwrap();
    assert!(err_str.starts_with("step_failed:1:hid_unavailable"), "{res_fail}");
    let summary_fail: Value = serde_json::from_str(res_fail["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(summary_fail["completedSteps"], 1);
    assert_eq!(summary_fail["failedStepIndex"], 1);
    driver.fail_on_hid_call.store(0, Ordering::Release);

    // 3. Deadline timeout during sleep aborts with deadline_exceeded and skips trailing snapshot.
    let snap_before_to = driver.snap_calls.load(Ordering::Acquire);
    mgr.dispatch(
        json!({
            "type": "computer.use",
            "correlationId": "corr_kvm_deadline",
            "tool": "action_batch",
            "arguments": {
                "returnStateAfter": "snapshot",
                "steps": [
                    { "tool": "press_key", "arguments": { "key": "x" } },
                    { "tool": "sleep", "arguments": { "ms": 2000 } }
                ]
            },
            "timeoutMs": 1000
        }),
        out_tx.clone(),
        auth_rx.clone(),
    )
    .await;
    let res_to = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert_eq!(res_to["ok"], false, "{res_to}");
    assert_eq!(res_to["timedOut"], true, "{res_to}");
    assert_eq!(res_to["error"], "deadline_exceeded", "{res_to}");
    assert_eq!(driver.snap_calls.load(Ordering::Acquire), snap_before_to);

    // 4. Mid-delay/sleep cancellation via cancel_tx returns authority_revoked immediately without step 2 or snapshot.
    let snap_before_cancel = driver.snap_calls.load(Ordering::Acquire);
    let mgr_c = Arc::clone(&mgr);
    let tx_c = out_tx.clone();
    let auth_c = auth_rx.clone();
    let t_cancel = Instant::now();
    let h_cancel = tokio::spawn(async move {
        mgr_c
            .dispatch(
                json!({
                    "type": "computer.use",
                    "correlationId": "corr_kvm_cancel",
                    "tool": "action_batch",
                    "arguments": {
                        "returnStateAfter": "snapshot",
                        "steps": [
                            { "tool": "press_key", "arguments": { "key": "y" } },
                            { "tool": "sleep", "arguments": { "ms": 2000 } },
                            { "tool": "press_key", "arguments": { "key": "z" } }
                        ]
                    },
                    "timeoutMs": 5000
                }),
                tx_c,
                auth_c,
            )
            .await;
    });
    tokio::time::sleep(Duration::from_millis(60)).await;
    let next_gen = mgr.cancel_tx.borrow().wrapping_add(1);
    let _ = mgr.cancel_tx.send(next_gen);
    h_cancel.await.unwrap();
    let res_cancel = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert!(t_cancel.elapsed() < Duration::from_millis(1_000));
    assert_eq!(res_cancel["ok"], false, "{res_cancel}");
    assert_eq!(res_cancel["error"], "step_failed:1:authority_revoked", "{res_cancel}");
    assert_eq!(driver.snap_calls.load(Ordering::Acquire), snap_before_cancel);

    // 5. Concurrent conn_gen change mid-sleep (via on_disconnected) aborts immediately with kvm_unavailable.
    let snap_before_conngen = driver.snap_calls.load(Ordering::Acquire);
    let hid_before_conngen = driver.hid_ops.lock().unwrap().len();
    let mgr_cg = Arc::clone(&mgr);
    let tx_cg = out_tx.clone();
    let auth_cg = auth_rx.clone();
    let t_cg = Instant::now();
    let h_cg = tokio::spawn(async move {
        mgr_cg
            .dispatch(
                json!({
                    "type": "computer.use",
                    "correlationId": "corr_kvm_conngen_drop",
                    "tool": "action_batch",
                    "arguments": {
                        "returnStateAfter": "snapshot",
                        "steps": [
                            { "tool": "press_key", "arguments": { "key": "k" } },
                            { "tool": "sleep", "arguments": { "ms": 2000 } },
                            { "tool": "press_key", "arguments": { "key": "m" } }
                        ]
                    },
                    "timeoutMs": 5000
                }),
                tx_cg,
                auth_cg,
            )
            .await;
    });
    tokio::time::sleep(Duration::from_millis(60)).await;
    plugin.on_disconnected().await;
    h_cg.await.unwrap();
    let res_cg = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
    assert!(t_cg.elapsed() < Duration::from_millis(1_000));
    assert_eq!(res_cg["ok"], false, "{res_cg}");
    assert_eq!(res_cg["error"], "step_failed:1:kvm_unavailable", "{res_cg}");
    assert_eq!(driver.snap_calls.load(Ordering::Acquire), snap_before_conngen);
    assert!(
        !driver.hid_ops.lock().unwrap()[hid_before_conngen..]
            .iter()
            .any(|op| op.contains("Key { key: \"m\"")),
        "step 2 must not execute after conn_gen drop"
    );

    // 6. Concurrent auth_rx drop mid-sleep aborts execute() immediately with kvm_unavailable.
    let (_ws_tx2, mut ws_rx2) = mpsc::unbounded_channel();
    plugin.on_authenticated(_ws_tx2, auth_rx.clone());
    let _idle2 = tokio::time::timeout(Duration::from_secs(10), ws_rx2.recv()).await.unwrap().unwrap();
    let snap_before_auth = driver.snap_calls.load(Ordering::Acquire);
    let hid_before_auth = driver.hid_ops.lock().unwrap().len();
    let req_auth = validate_computer_use_frame(&json!({
        "type": "computer.use",
        "correlationId": "corr_kvm_auth_drop",
        "tool": "action_batch",
        "arguments": {
            "returnStateAfter": "snapshot",
            "steps": [
                { "tool": "press_key", "arguments": { "key": "q" } },
                { "tool": "sleep", "arguments": { "ms": 2000 } },
                { "tool": "press_key", "arguments": { "key": "r" } }
            ]
        },
        "timeoutMs": 5000
    }))
    .unwrap();
    let mgr_a = Arc::clone(&mgr);
    let cancel_a = mgr.cancel_tx.subscribe();
    let auth_a = auth_rx.clone();
    let conn_gen_a = Some(plugin.current_conn_gen());
    let t_auth = Instant::now();
    let h_auth = tokio::spawn(async move {
        mgr_a
            .execute(
                req_auth,
                Instant::now() + Duration::from_secs(5),
                cancel_a,
                auth_a,
                conn_gen_a,
            )
            .await
    });
    tokio::time::sleep(Duration::from_millis(60)).await;
    let _ = auth_tx.send(false);
    let res_auth = tokio::time::timeout(Duration::from_secs(2), h_auth).await.unwrap().unwrap();
    assert!(t_auth.elapsed() < Duration::from_millis(1_000));
    assert!(!res_auth.ok);
    assert_eq!(res_auth.error.as_deref(), Some("step_failed:1:kvm_unavailable"));
    assert_eq!(driver.snap_calls.load(Ordering::Acquire), snap_before_auth);
    assert!(
        !driver.hid_ops.lock().unwrap()[hid_before_auth..]
            .iter()
            .any(|op| op.contains("Key { key: \"r\"")),
        "step 2 must not execute after auth_rx drop"
    );

    plugin.on_disconnected().await;
}

