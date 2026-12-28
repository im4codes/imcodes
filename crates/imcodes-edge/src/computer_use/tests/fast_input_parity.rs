use super::*;

#[tokio::test]
pub(super) async fn win_linux_fast_input_parity_parsers_scripts_batch_geom_and_no_replay() {
    // 1. Click variants parse across platforms
    let mut click_args = Map::new();
    click_args.insert("app".to_string(), json!("Calc"));
    click_args.insert("x".to_string(), json!(100.0));
    click_args.insert("y".to_string(), json!(200.0));
    assert_eq!(
        parse_fast_coordinate_click_args("right_click", &click_args).unwrap().button,
        CoordinateClickButton::Right
    );
    assert_eq!(
        parse_fast_coordinate_click_args("double_click", &click_args).unwrap().clicks,
        2
    );
    assert_eq!(
        parse_fast_coordinate_click_args("triple_click", &click_args).unwrap().clicks,
        3
    );
    assert_eq!(
        parse_fast_coordinate_click_args("middle_click", &click_args).unwrap().button,
        CoordinateClickButton::Middle
    );

    // 2. Shared extra-input parser: keys, hold_key, move, mouse_down/up, scroll, drag, invalid inputs
    let mut pk = Map::new();
    pk.insert("key".to_string(), json!("ctrl+shift+s"));
    assert_eq!(
        parse_fast_extra_input_args("press_key", &pk, false),
        Ok(FastExtraInputOp::PressKey {
            app: None,
            keys: vec!["ctrl".into(), "shift".into(), "s".into()],
        })
    );
    let mut pk_mods = Map::new();
    pk_mods.insert("modifiers".to_string(), json!(["alt"]));
    pk_mods.insert("key".to_string(), json!("F4"));
    assert_eq!(
        parse_fast_extra_input_args("key", &pk_mods, false),
        Ok(FastExtraInputOp::PressKey {
            app: None,
            keys: vec!["alt".into(), "F4".into()],
        })
    );
    let mut hk = Map::new();
    hk.insert("key".to_string(), json!("Shift"));
    hk.insert("duration_ms".to_string(), json!(150));
    assert_eq!(
        parse_fast_extra_input_args("hold_key", &hk, false),
        Ok(FastExtraInputOp::HoldKey {
            app: None,
            keys: vec!["Shift".into()],
            mode: FastKeyHoldMode::DurationMs(150),
        })
    );
    let mut hk_state = Map::new();
    hk_state.insert("key".to_string(), json!("ctrl"));
    hk_state.insert("state".to_string(), json!("released"));
    assert_eq!(
        parse_fast_extra_input_args("hold_key", &hk_state, false),
        Ok(FastExtraInputOp::HoldKey {
            app: None,
            keys: vec!["ctrl".into()],
            mode: FastKeyHoldMode::Up,
        })
    );
    // Invalid negative non-screen coords & NaN/unpaired coords fail cleanly before dispatch
    let mut bad_mv = Map::new();
    bad_mv.insert("x".to_string(), json!(-5.0));
    bad_mv.insert("y".to_string(), json!(10.0));
    assert_eq!(
        parse_fast_extra_input_args("move", &bad_mv, false),
        Err("coords_out_of_window")
    );
    let mut screen_mv = bad_mv.clone();
    assert_eq!(
        parse_fast_extra_input_args("move", &screen_mv, true),
        Ok(FastExtraInputOp::Move {
            app: None,
            x: -5.0,
            y: 10.0,
            coords_are_screen: true,
            smooth: false,
        })
    );
    screen_mv.remove("y");
    assert_eq!(
        parse_fast_extra_input_args("move", &screen_mv, true),
        Err("invalid_coordinates")
    );
    let mut sc = Map::new();
    sc.insert("direction".to_string(), json!("up"));
    sc.insert("amount".to_string(), json!(4));
    assert_eq!(
        parse_fast_extra_input_args("scroll", &sc, false),
        Ok(FastExtraInputOp::Scroll {
            app: None,
            pos: None,
            coords_are_screen: false,
            delta_x: 0,
            delta_y: 4,
        })
    );
    let mut dr = Map::new();
    dr.insert("app".to_string(), json!("Notepad"));
    dr.insert("startX".to_string(), json!(10.0));
    dr.insert("startY".to_string(), json!(20.0));
    dr.insert("endX".to_string(), json!(90.0));
    dr.insert("endY".to_string(), json!(120.0));
    dr.insert("duration_ms".to_string(), json!(200));
    let drag_op = parse_fast_extra_input_args("drag", &dr, false).unwrap();
    assert_eq!(
        drag_op,
        FastExtraInputOp::Drag {
            app: Some("Notepad".into()),
            from_x: 10.0,
            from_y: 20.0,
            to_x: 90.0,
            to_y: 120.0,
            coords_are_screen: false,
            button: CoordinateClickButton::Left,
            duration_ms: 200,
        }
    );

    // 3. Windows payload & PS/C# script invariants (C# 5 safe + self-contained ImcodesWinUia)
    let wp = build_windows_extra_input_payload(&drag_op);
    assert_eq!(wp.get("action").and_then(|v| v.as_str()), Some("drag"));
    assert_eq!(wp.get("durationMs").and_then(|v| v.as_u64()), Some(200));
    assert_eq!(wp.get("fromX").and_then(|v| v.as_f64()), Some(10.0));
    assert_eq!(wp.get("toY").and_then(|v| v.as_f64()), Some(120.0));

    assert_eq!(
        parse_windows_fast_input_response(
            r#"{"id":3,"ok":false,"code":"windows_not_dispatched:unsupported_key","partial":false,"timedOut":false}"#,
            3
        ),
        Some(DirectInputOutcome::Fallback("windows_not_dispatched:unsupported_key".to_string()))
    );
    assert_eq!(
        parse_windows_fast_input_response(
            r#"{"id":4,"ok":false,"code":"direct_input_partial_delivery","partial":true,"timedOut":true}"#,
            4
        ),
        Some(DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: true,
            cancelled: false,
        })
    );
    // Pre-dispatch safety/focus/geometry rejections must fail closed (never silently fall back to OCU).
    for (raw_code, expect_cancelled) in [
        ("windows_not_dispatched:window_occluded", false),
        ("window_occluded", false),
        ("windows_not_dispatched:coords_out_of_window", false),
        ("coords_out_of_window", false),
        ("windows_not_dispatched:window_not_found", false),
        ("window_not_found", false),
        ("windows_not_dispatched:window_not_visible", false),
        ("windows_not_dispatched:set_foreground_failed", false),
        ("windows_not_dispatched:invalid_coordinates", false),
        ("windows_not_dispatched:get_window_rect_failed", false),
        ("windows_not_dispatched:window_origin_unavailable", false),
        ("windows_not_dispatched:authority_revoked", true),
    ] {
        let payload = format!(
            r#"{{"id":11,"ok":false,"code":"{raw_code}","partial":false,"timedOut":false}}"#
        );
        assert_eq!(
            parse_windows_fast_input_response(&payload, 11),
            Some(DirectInputOutcome::Fatal {
                error: raw_code.to_string(),
                timed_out: false,
                cancelled: expect_cancelled,
            }),
            "Windows pre-dispatch rejection {raw_code} must fail closed"
        );
    }
    // Capability-missing/helper codes keep Fallback.
    for fallback_code in [
        "windows_not_dispatched:invalid_keys",
        "windows_not_dispatched:helper_unavailable",
    ] {
        let payload = format!(
            r#"{{"id":12,"ok":false,"code":"{fallback_code}","partial":false,"timedOut":false}}"#
        );
        assert_eq!(
            parse_windows_fast_input_response(&payload, 12),
            Some(DirectInputOutcome::Fallback(fallback_code.to_string())),
            "Windows capability/helper code {fallback_code} must remain Fallback"
        );
    }

    let script = build_windows_sendinput_ps_script();
    assert!(
        !script.contains('\r'),
        "embedded windows_sendinput_script.ps1 must stay LF-only after git checkout filters"
    );
    for needle in [
        "KEYEVENTF_EXTENDEDKEY",
        "MOUSEEVENTF_WHEEL",
        "MOUSEEVENTF_HWHEEL",
        "GetLastActivePopup",
        "TryResolveVk",
        "PressKeys",
        "SetKeyState",
        "MoveCoordinate",
        "MouseButtonAction",
        "ScrollCoordinate",
        "DragCoordinate",
        "windows_not_dispatched:unsupported_key",
        "IsHighSurrogate",
        "pressKey",
        "holdKey",
        "mouseDown",
        "mouseUp",
        "BeginCommand",
        "EndCommand",
        "_cancelledIds",
        "_currentCommandCancelled",
        "targetId",
        "cancelRelease",
        "ReleaseAllActive",
        "_activeHeldKeys",
        "_activeHeldMouseUpFlags",
        "_stdoutLock",
        "WriteLineLocked",
        "releaseFailed",
        "GetCursorPos(out cur)",
        "VerifyHitTarget(targetHwnd, cur.X, cur.Y)",
        "HasPositiveVisibleBounds",
        "ClassifyModalPopup",
        "IsWindowEnabled",
        "ResolveActivePopupHwnd",
        "IsModalDialogElement",
        "ShouldSkipHiddenMenuChildren",
        "ExpandCollapseState.Collapsed",
        "modalQueue",
        "deferredMenuQueue",
    ] {
        assert!(script.contains(needle), "Windows PS script missing {needle}");
    }
    assert!(!script.contains("$\""));
    assert!(!script.contains("?."));
    // P0 #4: coordinate lookup must stay on MainWindowHandle (never replaced by modeless popup).
    let proc_start = script.find("$resolveTargetProcess = {").unwrap();
    let proc_end = script[proc_start..].find("\n}").unwrap() + proc_start;
    let proc_body = &script[proc_start..proc_end];
    assert!(
        proc_body.contains("$trimmedApp = $appName.Trim()")
            && proc_body.contains("$fileName = [System.IO.Path]::GetFileName($trimmedApp)")
            && proc_body.contains("$_.ProcessName -ieq $trimmedApp -or $_.ProcessName -ieq $fileName")
            && proc_body.contains("$fileName.EndsWith('.exe', [System.StringComparison]::OrdinalIgnoreCase)")
            && proc_body.contains("$_.MainWindowTitle -like \"*$trimmedApp*\"")
            && proc_body.contains("GetForegroundWindow()")
            && proc_body.contains("GetAncestor($fg, 2)")
            && proc_body.contains("$candidates.Count -gt 1")
            && proc_body.contains("$_.MainWindowHandle -eq $fg")
            && !proc_body.contains("ResolveActivePopup"),
        "$resolveTargetProcess must preserve .bin suffix, handle .exe/paths/titles, and prefer foreground/GA_ROOT MainWindowHandle without popups"
    );
    // Exact match on raw/filename MUST precede GetFileNameWithoutExtension stripping.
    let exact_pos = proc_body
        .find("$_.ProcessName -ieq $trimmedApp -or $_.ProcessName -ieq $fileName")
        .unwrap();
    let strip_pos = proc_body.find("GetFileNameWithoutExtension($fileName)").unwrap();
    let title_pos = proc_body.find("$_.MainWindowTitle -like").unwrap();
    assert!(exact_pos < strip_pos && strip_pos < title_pos);
    // When pwsh/powershell is installed, execute the REAL extracted $resolveTargetProcess block
    // against mocked soffice/soffice.bin, notepad.exe, full-path, title, and foreground multi-window fixtures.
    let pwsh_bin = ["pwsh", "powershell"].into_iter().find(|bin| {
        std::process::Command::new(bin)
            .args(["-NoProfile", "-Command", "exit 0"])
            .output()
            .is_ok_and(|o| o.status.success())
    });
    if let Some(bin) = pwsh_bin {
        let ps_harness = format!(
            r#"
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
public static class ImcodesWinFastInput {{
  public static long Fg = 0;
  public static long FgRoot = 0;
  public static IntPtr GetForegroundWindow() {{ return new IntPtr(Fg); }}
  public static IntPtr GetAncestor(IntPtr h, uint f) {{ return new IntPtr(FgRoot); }}
}}
'@
function Get-Process {{
  return @(
[pscustomobject]@{{ ProcessName = 'soffice'; MainWindowHandle = [IntPtr]111; MainWindowTitle = 'Launcher' }},
[pscustomobject]@{{ ProcessName = 'soffice.bin'; MainWindowHandle = [IntPtr]222; MainWindowTitle = '未命名 1 — LibreOffice Calc' }},
[pscustomobject]@{{ ProcessName = 'notepad'; MainWindowHandle = [IntPtr]333; MainWindowTitle = 'Untitled - Notepad' }},
[pscustomobject]@{{ ProcessName = 'calc.exe'; MainWindowHandle = [IntPtr]444; MainWindowTitle = 'CalcDotExe' }},
[pscustomobject]@{{ ProcessName = 'multi'; MainWindowHandle = [IntPtr]555; MainWindowTitle = 'Multi 1' }},
[pscustomobject]@{{ ProcessName = 'multi'; MainWindowHandle = [IntPtr]666; MainWindowTitle = 'Multi 2' }}
  )
}}
{proc_def}
function Assert-Handle($app, $expected) {{
  $p = & $resolveTargetProcess $app
  $got = if ($null -eq $p) {{ 0 }} else {{ $p.MainWindowHandle.ToInt64() }}
  if ($got -ne $expected) {{ throw "app=$app expected=$expected got=$got" }}
}}
Assert-Handle 'soffice.bin' 222
Assert-Handle 'soffice' 111
Assert-Handle 'notepad.exe' 333
Assert-Handle 'notepad' 333
Assert-Handle 'LibreOffice Calc' 222
Assert-Handle 'calc.exe' 444
if ([System.IO.Path]::DirectorySeparatorChar -eq [char]'\') {{
  Assert-Handle 'C:\Program Files\LibreOffice\program\soffice.bin' 222
  Assert-Handle 'C:\Windows\System32\notepad.exe' 333
}} else {{
  Assert-Handle '/opt/libreoffice/program/soffice.bin' 222
  Assert-Handle '/usr/bin/notepad.exe' 333
}}
[ImcodesWinFastInput]::Fg = 999
[ImcodesWinFastInput]::FgRoot = 666
Assert-Handle 'multi' 666
Write-Output 'WIN_RESOLVE_OK'
"#,
            proc_def = &script[proc_start..=proc_end + 1]
        );
        let out = std::process::Command::new(bin)
            .args(["-NoProfile", "-Command", &ps_harness])
            .output()
            .expect("run pwsh harness");
        assert!(
            out.status.success() && String::from_utf8_lossy(&out.stdout).contains("WIN_RESOLVE_OK"),
            "pwsh $resolveTargetProcess failed: stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
    }
    let uia_start = script.find("if ([string]$payload.action -eq 'uiaTree')").unwrap();
    let uia_end = script[uia_start..].find("if ([string]$payload.action -eq 'uiaElementAction')").unwrap() + uia_start;
    assert!(
        script[uia_start..uia_end].contains("& $resolveTargetProcess $targetApp"),
        "uiaTree lookup must reuse $resolveTargetProcess"
    );
    let resolve_start = script.find("$resolveTargetHwnd = {").unwrap();
    let resolve_end = script[resolve_start..].find("\n    }").unwrap() + resolve_start;
    assert!(
        script[resolve_start..resolve_end].contains("& $resolveTargetProcess $appName")
            && script[resolve_start..resolve_end].contains("return $match.MainWindowHandle")
            && !script[resolve_start..resolve_end].contains("ResolveActivePopup"),
        "$resolveTargetHwnd must reuse $resolveTargetProcess and not replace MainWindowHandle with a popup"
    );
    // P0 #4: menubar must NOT bypass hidden/zero-size bounds check.
    let skip_start = script.find("static bool ShouldSkipHiddenMenuChildren").unwrap();
    let skip_end = script[skip_start..].find("\n  static ").unwrap() + skip_start;
    assert!(
        !script[skip_start..skip_end].contains("if (role == \"menubar\") return false;"),
        "ShouldSkipHiddenMenuChildren must check bounds/offscreen on menubar too"
    );
    // P0 #4: IsModalDialogElement must check visible positive bounds first.
    let modal_start = script.find("static bool IsModalDialogElement").unwrap();
    let modal_end = script[modal_start..].find("\n  static ").unwrap() + modal_start;
    assert!(
        script[modal_start..modal_end].contains("ClassifyModalPopup"),
        "IsModalDialogElement must delegate to ClassifyModalPopup so WindowPattern.IsModal=false wins"
    );
    // P0 #1 (round 3 & 4): cancelRelease must NOT exit early on target_id response, must distinguish
    // Released vs ReleaseFailedAlive vs TransportFailed, and must retry within bounded grace.
    {
        let (mut client_w, mut server_r) = tokio::io::duplex(512);
        let (mut server_w, client_r) = tokio::io::duplex(512);
        let mut client_buf_r = tokio::io::BufReader::new(client_r);
        let responder = tokio::spawn(async move {
            use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
            let mut srv_buf = tokio::io::BufReader::new(&mut server_r);
            let mut line = String::new();
            srv_buf.read_line(&mut line).await.unwrap();
            assert!(line.contains("\"targetId\":7"), "{line}");
            assert!(line.contains("\"id\":8"), "{line}");
            // Original command's success response arrives FIRST — must be ignored!
            server_w.write_all(b"{\"id\":7,\"ok\":true}\n").await.unwrap();
            server_w.flush().await.unwrap();
            // Real cancelRelease ack arrives SECOND!
            server_w.write_all(b"{\"id\":8,\"ok\":true,\"released\":true,\"partial\":true}\n").await.unwrap();
            server_w.flush().await.unwrap();
        });
        let ok_ack = await_windows_cancel_release_ack(
            &mut client_w,
            &mut client_buf_r,
            8,
            7,
            Duration::from_secs(2),
        )
        .await;
        responder.await.unwrap();
        assert_eq!(ok_ack, CancelReleaseOutcome::Released);

        // Failure ack (ok: false, released: true) must return ReleaseFailedAlive (helper still alive!)
        let (mut w2, _r2_srv) = tokio::io::duplex(256);
        let mut r2 = tokio::io::BufReader::new(
            &b"{\"id\":9,\"ok\":false,\"released\":true,\"partial\":true}\n"[..],
        );
        assert_eq!(
            await_windows_cancel_release_ack(&mut w2, &mut r2, 9, 7, Duration::from_secs(1)).await,
            CancelReleaseOutcome::ReleaseFailedAlive
        );

        // EOF must return Disconnected (not keep alive)
        let (mut w3, _r3_srv) = tokio::io::duplex(256);
        let mut r3 = tokio::io::BufReader::new(&b""[..]);
        assert_eq!(
            await_windows_cancel_release_ack(&mut w3, &mut r3, 9, 7, Duration::from_secs(1)).await,
            CancelReleaseOutcome::Disconnected
        );

        // Round 5: normal command response with releasePending=true must trigger recovery and retain pending_release_target_id
        // when release fails (never letting next input dispatch with stuck modifier/button).
        {
            let (mut pw, mut pr_srv) = tokio::io::duplex(1024);
            let (mut pw_srv, pr) = tokio::io::duplex(1024);
            let mut pr_buf = tokio::io::BufReader::new(pr);
            let srv = tokio::spawn(async move {
                use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
                let mut srv_buf = tokio::io::BufReader::new(&mut pr_srv);
                for expected_id in [30u64, 31, 32] {
                    let mut l = String::new();
                    srv_buf.read_line(&mut l).await.unwrap();
                    assert!(l.contains(&format!("\"id\":{expected_id}")), "{l}");
                    assert!(l.contains("\"targetId\":7"), "{l}");
                    pw_srv
                        .write_all(format!("{{\"id\":{expected_id},\"ok\":false,\"released\":true,\"partial\":true}}\n").as_bytes())
                        .await
                        .unwrap();
                    pw_srv.flush().await.unwrap();
                }
            });
            let mut next_id_p = 30u64;
            let mut pending_tid: Option<u64> = None;
            let resp_val = json!({"id":7,"ok":false,"code":"direct_input_partial_delivery","partial":true,"timedOut":false,"releasePending":true});
            let rec = recover_windows_release_pending_response(
                &mut pw,
                &mut pr_buf,
                &mut next_id_p,
                &mut pending_tid,
                7,
                &resp_val,
                Duration::from_millis(500),
                3,
            )
            .await;
            srv.await.unwrap();
            assert_eq!(
                rec,
                Err((
                    DirectInputOutcome::Fatal {
                        error: "direct_input_partial_delivery:release_incomplete".to_string(),
                        timed_out: false,
                        cancelled: false,
                    },
                    true, // keep_alive!
                ))
            );
            assert_eq!(pending_tid, Some(7));
        }

        // Round 5: first cancelRelease ACK returns ok:false, retry gets NO response (grace timeout)
        // -> must return AckTimedOut with keep_alive==true and retain pending_release_target_id==Some(7) (NOT Disconnected!).
        {
            let (mut tw, mut tr_srv) = tokio::io::duplex(1024);
            let (mut tw_srv, tr) = tokio::io::duplex(1024);
            let mut tr_buf = tokio::io::BufReader::new(tr);
            let srv = tokio::spawn(async move {
                use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
                let mut srv_buf = tokio::io::BufReader::new(&mut tr_srv);
                let mut l1 = String::new();
                srv_buf.read_line(&mut l1).await.unwrap();
                assert!(l1.contains("\"id\":40"), "{l1}");
                tw_srv.write_all(b"{\"id\":40,\"ok\":false,\"released\":true,\"partial\":true}\n").await.unwrap();
                tw_srv.flush().await.unwrap();
                let mut l2 = String::new();
                srv_buf.read_line(&mut l2).await.unwrap();
                assert!(l2.contains("\"id\":41"), "{l2}");
                // Hold open without responding past grace timeout!
                tokio::time::sleep(Duration::from_millis(250)).await;
            });
            let mut next_id_t = 40u64;
            let mut pending_tid_t: Option<u64> = None;
            let resp_val = json!({"id":7,"ok":false,"code":"direct_input_partial_delivery","partial":true,"timedOut":false,"releasePending":true});
            let rec = recover_windows_release_pending_response(
                &mut tw,
                &mut tr_buf,
                &mut next_id_t,
                &mut pending_tid_t,
                7,
                &resp_val,
                Duration::from_millis(120),
                3,
            )
            .await;
            assert_eq!(
                rec,
                Err((
                    DirectInputOutcome::Fatal {
                        error: "direct_input_partial_delivery:release_incomplete".to_string(),
                        timed_out: false,
                        cancelled: false,
                    },
                    true, // AckTimedOut MUST keep helper alive!
                ))
            );
            assert_eq!(pending_tid_t, Some(7));
            srv.await.unwrap();
        }

        // Round 5: script carries releasePending in FastResult, PressKeys, SetKeyState, DragCoordinate, and PS JSON responses.
        assert!(script.contains("public bool releasePending;"));
        assert!(script.contains("releasePending = [bool]$res.releasePending"));
        for fn_sig in [
            "public static FastResult PressKeys(",
            "public static FastResult SetKeyState(",
            "public static FastResult DragCoordinate(",
        ] {
            let fs = script.find(fn_sig).unwrap();
            let fe = script[fs + 1..].find("\n  public static ").map(|o| fs + 1 + o).unwrap_or(script.len());
            let fbody = &script[fs..fe];
            assert!(fbody.contains("FastResult earlyErr = null;"), "{fn_sig} must capture earlyErr before finally");
            assert!(fbody.contains("releasePending = true"), "{fn_sig} must set releasePending = true when releaseFailed");
        }

        // Bounded retry: first ack ok:false -> retries with id+1 -> second ack ok:true => Released!
        let (mut rw, mut rr_srv) = tokio::io::duplex(1024);
        let (mut rw_srv, rr) = tokio::io::duplex(1024);
        let mut rr_buf = tokio::io::BufReader::new(rr);
        let retry_srv = tokio::spawn(async move {
            use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
            let mut srv_buf = tokio::io::BufReader::new(&mut rr_srv);
            let mut l1 = String::new();
            srv_buf.read_line(&mut l1).await.unwrap();
            assert!(l1.contains("\"id\":10"), "{l1}");
            rw_srv.write_all(b"{\"id\":10,\"ok\":false,\"released\":true,\"partial\":true}\n").await.unwrap();
            rw_srv.flush().await.unwrap();
            let mut l2 = String::new();
            srv_buf.read_line(&mut l2).await.unwrap();
            assert!(l2.contains("\"id\":11"), "{l2}");
            rw_srv.write_all(b"{\"id\":11,\"ok\":true,\"released\":true,\"partial\":true}\n").await.unwrap();
            rw_srv.flush().await.unwrap();
        });
        let mut next_id = 10u64;
        let retry_out = cancel_release_with_bounded_retry(
            &mut rw,
            &mut rr_buf,
            &mut next_id,
            7,
            Duration::from_millis(500),
            3,
        )
        .await;
        retry_srv.await.unwrap();
        assert_eq!(retry_out, CancelReleaseOutcome::Released);
        assert_eq!(next_id, 12);

        // Exhausted retries: all 3 acks ok:false -> returns ReleaseFailedAlive (production keeps helper alive in slot!)
        let (mut ew, mut er_srv) = tokio::io::duplex(1024);
        let (mut ew_srv, er) = tokio::io::duplex(1024);
        let mut er_buf = tokio::io::BufReader::new(er);
        let fail_srv = tokio::spawn(async move {
            use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
            let mut srv_buf = tokio::io::BufReader::new(&mut er_srv);
            for expected_id in [20u64, 21, 22] {
                let mut l = String::new();
                srv_buf.read_line(&mut l).await.unwrap();
                assert!(l.contains(&format!("\"id\":{expected_id}")), "{l}");
                ew_srv
                    .write_all(format!("{{\"id\":{expected_id},\"ok\":false,\"released\":true,\"partial\":true}}\n").as_bytes())
                    .await
                    .unwrap();
                ew_srv.flush().await.unwrap();
            }
        });
        let mut next_id_fail = 20u64;
        let fail_out = cancel_release_with_bounded_retry(
            &mut ew,
            &mut er_buf,
            &mut next_id_fail,
            7,
            Duration::from_millis(500),
            3,
        )
        .await;
        fail_srv.await.unwrap();
        assert_eq!(fail_out, CancelReleaseOutcome::ReleaseFailedAlive);
        assert_eq!(next_id_fail, 23);
    }
    // P0 #1 (round 4 & 6): Flush, MoveCoordinate, MouseButtonAction, ScrollCoordinate, DragCoordinate,
    // ClickWindowCoordinate, and DispatchMouseClickPair must all check budget and dispatch under lock (_heldLock).
    for fn_sig in [
        "static FastResult Flush(",
        "public static FastResult MoveCoordinate(",
        "public static FastResult MouseButtonAction(",
        "public static FastResult ScrollCoordinate(",
        "public static FastResult DragCoordinate(",
        "public static FastResult ClickWindowCoordinate(",
        "public static FastResult DispatchMouseClickPair(",
    ] {
        let fn_start = script.find(fn_sig).unwrap();
        let fn_end = script[fn_start + 1..]
            .find("\n  public static ")
            .or_else(|| script[fn_start + 1..].find("\n  static "))
            .map(|o| fn_start + 1 + o)
            .unwrap_or(script.len());
        let body = &script[fn_start..fn_end];
        assert!(
            body.contains("lock (_heldLock)"),
            "{fn_sig} must synchronize CheckBudget + dispatch under lock (_heldLock)"
        );
        // Every DispatchRawInput/SendInput/SetCursorPos in these functions must follow a lock (_heldLock) containing CheckBudget.
        for needle in ["DispatchRawInput(", "SendInput(", "SetCursorPos("] {
            for (pos, _) in body.match_indices(needle) {
                let prefix = &body[..pos];
                let last_lock = prefix.rfind("lock (_heldLock)").unwrap_or_else(|| {
                    panic!("{fn_sig} calls {needle} without lock (_heldLock)")
                });
                assert!(
                    prefix[last_lock..].contains("CheckBudget("),
                    "{fn_sig} must run CheckBudget inside lock (_heldLock) before {needle}"
                );
            }
        }
    }
    assert!(script.contains("_activeHeldRawKeyUps"));
    assert!(script.contains("RecordUnpairedKeyboardUp"));
    assert!(script.contains("heldStillPending"));
    assert!(script.contains("unpairedDown"));
    // P0 #1: every Windows cursor-moving mutator must mark dispatchedAny = true after SetCursorPos succeeds
    // and must NEVER return windows_not_dispatched after SetCursorPos moves the cursor.
    for (fn_name, move_marker) in [
        ("ClickWindowCoordinate", "SetCursorPos(screenX, screenY)"),
        ("MouseButtonAction", "SetCursorPos(screenX, screenY)"),
        ("ScrollCoordinate", "SetCursorPos(screenX, screenY)"),
        ("DragCoordinate", "SetCursorPos(sx, sy)"),
    ] {
        let fn_start = script.find(&format!("public static FastResult {fn_name}(")).unwrap();
        let fn_end = script[fn_start + 1..].find("public static ").map(|o| fn_start + 1 + o).unwrap_or(script.len());
        let body = &script[fn_start..fn_end];
        let move_pos = body.find(move_marker).unwrap();
        let after_raw = &body[move_pos..];
        let after_move = after_raw
            .find("\n    } else if (")
            .map(|o| &after_raw[..o])
            .unwrap_or(after_raw);
        assert!(
            after_move.contains("dispatchedAny = true;"),
            "{fn_name} must mark dispatchedAny=true after cursor move"
        );
        assert!(
            !after_move.contains("windows_not_dispatched:window_occluded"),
            "{fn_name} must not return windows_not_dispatched:window_occluded after {move_marker}"
        );
    }
    let uia_start = script.find("public static class ImcodesWinUia").unwrap();
    let uia_end = script[uia_start..].find("\n'@").map(|o| uia_start + o).unwrap();
    assert!(!script[uia_start..uia_end].contains("ImcodesWinFastInput"));

    // 4. Linux batched stacking geometry parser & argv builders
    assert_eq!(
        build_xdotool_batch_geometry_args(&[100, 200]),
        vec![
            "getwindowgeometry", "--shell", "100",
            "getwindowgeometry", "--shell", "200",
        ]
    );
    let multi = "\
WINDOW=100
X=10
Y=20
WIDTH=800
HEIGHT=600
SCREEN=0
WINDOW=200
X=50
Y=60
WIDTH=300
HEIGHT=200
SCREEN=0
";
    let geom_map = parse_xdotool_multi_window_geometry_shell(multi);
    assert_eq!(geom_map.len(), 2);
    assert_eq!(geom_map[&100].x, 10.0);
    assert_eq!(geom_map[&100].width, 800.0);
    assert_eq!(geom_map[&200].y, 60.0);
    assert_eq!(geom_map[&200].height, 200.0);

    // 5. Linux keysym mapping & argv construction
    assert_eq!(
        linux_resolve_keysym_combo(&["ctrl".into(), "shift".into(), "Return".into()]),
        Ok(vec!["Control_L".into(), "Shift_L".into(), "Return".into()])
    );
    assert_eq!(
        linux_resolve_keysym_combo(&["win".into(), "r".into()]),
        Ok(vec!["Super_L".into(), "r".into()])
    );
    assert_eq!(
        linux_resolve_keysym_combo(&["ctrl".into(), "unknown_key_xyz".into()]),
        Err("linux_unsupported_key")
    );
    assert_eq!(
        linux_xdotool_key_combo_args(&["Control_L".into(), "c".into()]),
        vec!["key", "--clearmodifiers", "Control_L+c"]
    );
    assert_eq!(
        linux_xdotool_keydown_args(&["Control_L".into(), "a".into()]),
        vec!["keydown", "--clearmodifiers", "Control_L", "keydown", "a"]
    );
    assert_eq!(
        linux_xdotool_keyup_args(&["Control_L".into(), "a".into()]),
        vec!["keyup", "a", "keyup", "Control_L"]
    );
    assert_eq!(
        linux_xdotool_scroll_args(Some((40, 50)), -2, 3),
        vec![
            "mousemove", "--sync", "40", "50",
            "click", "--clearmodifiers", "--repeat", "3", "--delay", "0", "4",
            "click", "--clearmodifiers", "--repeat", "2", "--delay", "0", "6",
        ]
    );
    assert_eq!(
        linux_xdotool_drag_args(10, 20, 300, 400, CoordinateClickButton::Left),
        vec![
            "mousemove", "--sync", "10", "20",
            "mousedown", "--clearmodifiers", "1",
            "mousemove", "--sync", "300", "400",
            "mouseup", "1",
        ]
    );

    // 6. Linux hold_key & drag no-replay + guaranteed release on error/cancel
    struct MockLinuxRunner {
        calls: Vec<Vec<String>>,
        fail_on_call: Option<usize>,
    }
    impl LinuxKeyboardCommandRunner for MockLinuxRunner {
        fn run_cmd<'a>(
            &'a mut self,
            _prog: PathBuf,
            argv: Vec<String>,
            _cancel_rx: &'a mut watch::Receiver<u64>,
        ) -> std::pin::Pin<
            Box<
                dyn std::future::Future<
                        Output = Result<(bool, String), (&'static str, bool, bool)>,
                    > + Send
                    + 'a,
            >,
        > {
            let idx = self.calls.len();
            self.calls.push(argv);
            let should_fail = self.fail_on_call == Some(idx);
            Box::pin(async move {
                if should_fail {
                    Ok((false, String::new()))
                } else {
                    Ok((true, String::new()))
                }
            })
        }
    }

    let (_tx, mut rx) = watch::channel(0u64);
    let mut hold_runner = MockLinuxRunner { calls: Vec::new(), fail_on_call: None };
    let res = execute_linux_hold_key_with(
        Path::new("/usr/bin/xdotool"),
        &["Shift_L".into()],
        15,
        Instant::now() + Duration::from_secs(5),
        &mut rx,
        &mut hold_runner,
    )
    .await;
    assert_eq!(res, DirectInputOutcome::Completed);
    assert_eq!(hold_runner.calls.len(), 2);
    assert_eq!(hold_runner.calls[0], vec!["keydown", "--clearmodifiers", "Shift_L"]);
    assert_eq!(hold_runner.calls[1], vec!["keyup", "Shift_L"]);

    // Hold key deadline expires mid-hold -> MUST still issue keyup and return partial_delivery!
    let mut hold_exp_runner = MockLinuxRunner { calls: Vec::new(), fail_on_call: None };
    let hold_exp_res = execute_linux_hold_key_with(
        Path::new("/usr/bin/xdotool"),
        &["Control_L".into(), "Alt_L".into()],
        500,
        Instant::now() + Duration::from_millis(25),
        &mut rx,
        &mut hold_exp_runner,
    )
    .await;
    assert_eq!(
        hold_exp_res,
        DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: true,
            cancelled: false,
        }
    );
    assert_eq!(
        hold_exp_runner.calls,
        vec![
            vec!["keydown", "--clearmodifiers", "Control_L", "keydown", "Alt_L"],
            vec!["keyup", "Alt_L", "keyup", "Control_L"],
        ]
    );

    // Stepped drag fails mid-move -> MUST still issue mouseup and return partial_delivery!
    let mut drag_runner = MockLinuxRunner { calls: Vec::new(), fail_on_call: Some(1) };
    let drag_res = execute_linux_drag_with(
        Path::new("/usr/bin/xdotool"),
        0,
        0,
        100,
        100,
        CoordinateClickButton::Left,
        80,
        Instant::now() + Duration::from_secs(5),
        &mut rx,
        &mut drag_runner,
    )
    .await;
    assert_eq!(
        drag_res,
        DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: false,
        }
    );
    assert_eq!(drag_runner.calls.first().unwrap()[4], "mousedown");
    assert_eq!(drag_runner.calls.last().unwrap(), &vec!["mouseup", "1"]);

    // P0 #2 counterexample: default duration_ms=0 drag fails -> MUST run mouseup cleanup AND return partial_delivery!
    let mut fast_drag_runner = MockLinuxRunner { calls: Vec::new(), fail_on_call: Some(0) };
    let fast_drag_res = execute_linux_drag_with(
        Path::new("/usr/bin/xdotool"),
        10,
        20,
        100,
        120,
        CoordinateClickButton::Right,
        0,
        Instant::now() + Duration::from_secs(5),
        &mut rx,
        &mut fast_drag_runner,
    )
    .await;
    assert_eq!(
        fast_drag_res,
        DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: false,
        }
    );
    assert_eq!(fast_drag_runner.calls.len(), 2);
    assert_eq!(fast_drag_runner.calls[1], vec!["mouseup", "3"]);

    // P0 #2 counterexample: hold_key cancelled mid-hold -> MUST release keys in reverse order!
    let (canc_tx, mut canc_rx) = watch::channel(0u64);
    let mut hold_canc_runner = MockLinuxRunner { calls: Vec::new(), fail_on_call: None };
    let canc_task = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(15)).await;
        let _ = canc_tx.send(1);
    });
    let hold_canc_res = execute_linux_hold_key_with(
        Path::new("/usr/bin/xdotool"),
        &["Control_L".into(), "Shift_L".into()],
        500,
        Instant::now() + Duration::from_secs(5),
        &mut canc_rx,
        &mut hold_canc_runner,
    )
    .await;
    canc_task.await.unwrap();
    assert_eq!(
        hold_canc_res,
        DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: true,
        }
    );
    assert_eq!(
        hold_canc_runner.calls,
        vec![
            vec!["keydown", "--clearmodifiers", "Control_L", "keydown", "Shift_L"],
            vec!["keyup", "Shift_L", "keyup", "Control_L"],
        ]
    );

    // P0 #1 counterexample: mutating xdotool classification never falls back after spawn/move!
    assert_eq!(
        classify_linux_mutating_cmd_result(Err(("linux_desktop_tool_spawn_failed", false, false)), false),
        DirectInputOutcome::Fallback("linux_desktop_tool_spawn_failed".to_string())
    );
    assert_eq!(
        classify_linux_mutating_cmd_result(Err(("linux_desktop_tool_spawn_failed", false, false)), true),
        DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: false,
        }
    );
    assert_eq!(
        classify_linux_mutating_cmd_result(Ok((false, String::new())), false),
        DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: false,
        }
    );
    assert_eq!(
        classify_linux_mutating_cmd_result(Err(("deadline_exceeded", true, false)), false),
        DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: true,
            cancelled: false,
        }
    );

    // P0 #3 counterexample: no-coord app+scroll/mouse_down checks cursor bounds & occlusion.
    let win_a = WindowBoundsEntry { layer: 0, pid: 1, owner_name: "A".into(), x: 0.0, y: 0.0, width: 500.0, height: 500.0, alpha: 1.0 };
    let win_b = WindowBoundsEntry { layer: 0, pid: 2, owner_name: "B".into(), x: 200.0, y: 200.0, width: 600.0, height: 600.0, alpha: 1.0 };
    let mut ab_map = HashMap::new();
    ab_map.insert(10, win_a);
    ab_map.insert(20, win_b);
    assert_eq!(check_linux_no_coord_target_cursor(&[10, 20], 10, &ab_map, 700.0, 700.0), Err("coords_out_of_window"));
    assert_eq!(check_linux_no_coord_target_cursor(&[10, 20], 10, &ab_map, 300.0, 300.0), Err("window_occluded"));
    assert_eq!(check_linux_no_coord_target_cursor(&[10, 20], 10, &ab_map, 50.0, 50.0), Ok(()));

    // P0 #3 (round 3): stacking-missing fallback uses cursor hit WINDOW + xwininfo tree check (fails closed on overlay).
    assert_eq!(
        parse_xdotool_mouselocation_with_window_shell("X=50\nY=60\nSCREEN=0\nWINDOW=999\n"),
        Some((50.0, 60.0, Some(999)))
    );
    let tree_ids = parse_xwininfo_tree_window_ids(
        "xwininfo: Window id: 0xa \"A\"\n  Root window id: 0x100 (the root window)\n  Parent window id: 0x200 \"wm\"\n     1 child:\n     0xb \"child\": () 10x10+0+0\n",
    );
    assert!(tree_ids.contains(&0xa) && tree_ids.contains(&0xb));
    assert!(!tree_ids.contains(&0x100) && !tree_ids.contains(&0x200));
    assert_eq!(
        check_linux_no_coord_hit_window_fallback(10, Some(0x100), ab_map.get(&10), 50.0, 50.0, Some(&tree_ids)),
        Err("window_occluded")
    );
    assert_eq!(
        check_linux_no_coord_hit_window_fallback(10, Some(999), ab_map.get(&10), 50.0, 50.0, Some(&tree_ids)),
        Err("window_occluded")
    );
    assert_eq!(
        check_linux_no_coord_hit_window_fallback(10, None, ab_map.get(&10), 50.0, 50.0, None),
        Err("linux_occlusion_unverified")
    );
    assert_eq!(
        check_linux_no_coord_hit_window_fallback(10, Some(0xb), ab_map.get(&10), 50.0, 50.0, Some(&tree_ids)),
        Ok(())
    );
    assert_eq!(
        check_linux_no_coord_hit_window_fallback(10, Some(10), ab_map.get(&10), 50.0, 50.0, None),
        Ok(())
    );

    // Multi-window X11 candidate selection: single fast path, active hit, stacking top-down, none.
    assert_eq!(
        select_linux_x11_window_id_from_candidates(&["101".into()], None, &[]),
        Some("101".into())
    );
    assert_eq!(
        select_linux_x11_window_id_from_candidates(
            &["101".into(), "202".into()],
            Some("202\n"),
            &[202, 101]
        ),
        Some("202".into())
    );
    assert_eq!(
        select_linux_x11_window_id_from_candidates(
            &["101".into(), "202".into()],
            Some("999"),
            &[101, 303, 202, 404]
        ),
        Some("202".into())
    );
    assert_eq!(
        select_linux_x11_window_id_from_candidates(
            &["101".into(), "202".into()],
            Some("999"),
            &[303, 404]
        ),
        None
    );

    // Linux /proc/<pid>/comm matching (exact app or <app>.bin; reject substring/traversal).
    assert!(linux_proc_comm_matches_app("soffice.bin", "soffice"));
    assert!(linux_proc_comm_matches_app("soffice.bin\n", "soffice"));
    assert!(linux_proc_comm_matches_app("soffice", "soffice"));
    assert!(linux_proc_comm_matches_app("SOFFICE.BIN", "soffice"));
    for (comm, app) in [
        ("mysoffice", "soffice"),
        ("soffice.bin.bak", "soffice"),
        ("soffice.bak", "soffice"),
        ("soffice", "a/b"),
        ("soffice", "a\\b"),
        ("", "soffice"),
        ("soffice", ""),
        ("soffice", "   "),
        ("soffice", "sof\0fice"),
    ] {
        assert!(
            !linux_proc_comm_matches_app(comm, app),
            "expected reject for comm={comm:?} app={app:?}"
        );
    }

    // Window ID deduplication preserves first-seen order and drops non-numeric lines.
    assert_eq!(
        dedup_linux_x11_window_ids(vec![
            "202".into(),
            "  101 ".into(),
            "202".into(),
            "".into(),
            "abc".into(),
            "303".into(),
            "101".into(),
        ]),
        vec!["202".to_string(), "101".to_string(), "303".to_string()]
    );

    // Bounded /proc/<pid>/comm scanning with temp fixture dir.
    let fake_proc = std::env::temp_dir().join(format!(
        "imcodes-fake-proc-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&fake_proc).unwrap();
    for (name, comm) in [
        ("1001", "soffice.bin\n"),
        ("1002", "soffice\n"),
        ("1003", "mysoffice\n"),
        ("1004", "soffice.bin.bak\n"),
        ("notapid", "soffice.bin\n"),
    ] {
        let p = fake_proc.join(name);
        std::fs::create_dir_all(&p).unwrap();
        std::fs::write(p.join("comm"), comm).unwrap();
    }
    let mut found = collect_matching_linux_pids_from_proc(
        &fake_proc,
        "soffice",
        None,
        16,
        4096,
        Some(Instant::now() + Duration::from_secs(5)),
        || false,
    )
    .unwrap();
    found.sort_unstable();
    assert_eq!(found, vec![1001, 1002]);
    // max_pids cap is strictly enforced.
    let capped =
        collect_matching_linux_pids_from_proc(&fake_proc, "soffice", None, 1, 4096, None, || false)
            .unwrap();
    assert_eq!(capped.len(), 1);
    // Expired deadline returns Fatal(deadline_exceeded), NEVER Ok(empty).
    let expired = collect_matching_linux_pids_from_proc(
        &fake_proc,
        "soffice",
        None,
        16,
        4096,
        Some(Instant::now() - Duration::from_millis(1)),
        || false,
    );
    assert_eq!(
        expired,
        Err(DirectInputOutcome::Fatal {
            error: "deadline_exceeded".to_string(),
            timed_out: true,
            cancelled: false,
        })
    );
    // Mid-scan cancellation returns Fatal(authority_revoked), even if 0 PIDs matched.
    let mut cancel_after = 0usize;
    let cancelled = collect_matching_linux_pids_from_proc(
        &fake_proc,
        "nonexistent_app",
        None,
        16,
        4096,
        Some(Instant::now() + Duration::from_secs(5)),
        || {
            cancel_after += 1;
            cancel_after >= 2
        },
    );
    assert_eq!(
        cancelled,
        Err(DirectInputOutcome::Fatal {
            error: "authority_revoked".to_string(),
            timed_out: false,
            cancelled: true,
        })
    );
    // Invalid app containing '/' returns Ok(empty).
    assert_eq!(
        collect_matching_linux_pids_from_proc(&fake_proc, "foo/bar", None, 16, 4096, None, || false),
        Ok(Vec::new())
    );
    // UID filtering matches owner and rejects mismatched uid on Unix.
    #[cfg(unix)]
    {
        let cur_uid = unsafe { libc::geteuid() };
        let mut same_uid = collect_matching_linux_pids_from_proc(
            &fake_proc,
            "soffice",
            Some(cur_uid),
            16,
            4096,
            None,
            || false,
        )
        .unwrap();
        same_uid.sort_unstable();
        assert_eq!(same_uid, vec![1001, 1002]);
        let wrong_uid = cur_uid.wrapping_add(1);
        let none_uid = collect_matching_linux_pids_from_proc(
            &fake_proc,
            "soffice",
            Some(wrong_uid),
            16,
            4096,
            None,
            || false,
        )
        .unwrap();
        assert!(none_uid.is_empty());
    }
    let _ = std::fs::remove_dir_all(&fake_proc);

    // Orchestration tests exercising real find_linux_x11_window_id_with via FakeOps:
    struct FakeLinuxX11Ops {
        classname_ids: Vec<String>,
        class_ids: Vec<String>,
        name_ids: Vec<String>,
        active: Option<String>,
        stacking: Vec<i64>,
        scan_result: Result<Vec<u32>, DirectInputOutcome>,
        cancel_on_scan: Option<watch::Sender<u64>>,
        cancel_sent: bool,
        pid_windows: HashMap<u32, Vec<String>>,
        scan_calls: usize,
        pid_queries: Vec<u32>,
    }
    impl LinuxX11WindowOps for FakeLinuxX11Ops {
        async fn search_flag(
            &mut self,
            flag: &str,
            _dl: Instant,
            _crx: &mut watch::Receiver<u64>,
        ) -> Result<Vec<String>, DirectInputOutcome> {
            Ok(match flag {
                "--classname" => self.classname_ids.clone(),
                "--class" => self.class_ids.clone(),
                "--name" => self.name_ids.clone(),
                _ => Vec::new(),
            })
        }
        async fn query_active(
            &mut self,
            _dl: Instant,
            _crx: &mut watch::Receiver<u64>,
        ) -> Result<Option<String>, DirectInputOutcome> {
            Ok(self.active.clone())
        }
        async fn query_stacking(
            &mut self,
            _dl: Instant,
            _crx: &mut watch::Receiver<u64>,
        ) -> Result<Vec<i64>, DirectInputOutcome> {
            Ok(self.stacking.clone())
        }
        fn scan_pids(
            &mut self,
            _app: &str,
            _dl: Instant,
            _crx: &watch::Receiver<u64>,
        ) -> Result<Vec<u32>, DirectInputOutcome> {
            self.scan_calls += 1;
            if !self.cancel_sent {
                if let Some(tx) = self.cancel_on_scan.as_ref() {
                    let _ = tx.send(1);
                    self.cancel_sent = true;
                }
            }
            self.scan_result.clone()
        }
        async fn search_pid(
            &mut self,
            pid: u32,
            _dl: Instant,
            _crx: &mut watch::Receiver<u64>,
        ) -> Result<Vec<String>, DirectInputOutcome> {
            self.pid_queries.push(pid);
            Ok(self.pid_windows.get(&pid).cloned().unwrap_or_default())
        }
    }

    let ok_dl = Instant::now() + Duration::from_secs(5);
    // 1. Fast X11 hit skips /proc scan completely.
    {
        let (_tx, mut rx) = watch::channel(0u64);
        let mut ops = FakeLinuxX11Ops {
            classname_ids: vec!["501".into()],
            class_ids: Vec::new(),
            name_ids: Vec::new(),
            active: None,
            stacking: Vec::new(),
            scan_result: Ok(vec![1638506]),
            cancel_on_scan: None,
            cancel_sent: false,
            pid_windows: HashMap::new(),
            scan_calls: 0,
            pid_queries: Vec::new(),
        };
        let hit = find_linux_x11_window_id_with("libreoffice", ok_dl, &mut rx, &mut ops)
            .await
            .unwrap();
        assert_eq!(hit, "501");
        assert_eq!(ops.scan_calls, 0);
    }
    // 2. Ambiguous X11 candidates (no active/stacking hit) MUST NOT fall back to /proc scan!
    {
        let (_tx, mut rx) = watch::channel(0u64);
        let mut pid_windows = HashMap::new();
        pid_windows.insert(1638506, vec!["999".into()]);
        let mut ops = FakeLinuxX11Ops {
            classname_ids: Vec::new(),
            class_ids: vec!["601".into(), "602".into()],
            name_ids: Vec::new(),
            active: None,
            stacking: Vec::new(),
            scan_result: Ok(vec![1638506]),
            cancel_on_scan: None,
            cancel_sent: false,
            pid_windows,
            scan_calls: 0,
            pid_queries: Vec::new(),
        };
        let res = find_linux_x11_window_id_with("soffice", ok_dl, &mut rx, &mut ops).await;
        assert_eq!(
            res,
            Err(DirectInputOutcome::Fallback(
                "linux_window_origin_unavailable".to_string()
            ))
        );
        assert_eq!(ops.scan_calls, 0, "ambiguous X11 match must never scan /proc");
    }
    // 3. All 3 X11 searches empty -> scans /proc, queries --pid, deduplicates, picks stacking winner.
    {
        let (_tx, mut rx) = watch::channel(0u64);
        let mut pid_windows = HashMap::new();
        pid_windows.insert(1001, vec!["701".into(), "702".into()]);
        pid_windows.insert(1002, vec!["702".into()]);
        let mut ops = FakeLinuxX11Ops {
            classname_ids: Vec::new(),
            class_ids: Vec::new(),
            name_ids: Vec::new(),
            active: None,
            stacking: vec![701, 702],
            scan_result: Ok(vec![1001, 1002]),
            cancel_on_scan: None,
            cancel_sent: false,
            pid_windows,
            scan_calls: 0,
            pid_queries: Vec::new(),
        };
        let hit = find_linux_x11_window_id_with("soffice", ok_dl, &mut rx, &mut ops)
            .await
            .unwrap();
        assert_eq!(hit, "702");
        assert_eq!(ops.scan_calls, 1);
        assert_eq!(ops.pid_queries, vec![1001, 1002]);
    }
    // 4. Cancel during /proc scan returns Fatal(authority_revoked) with 0 --pid queries.
    {
        let (tx, mut rx) = watch::channel(0u64);
        let mut pid_windows = HashMap::new();
        pid_windows.insert(1001, vec!["801".into()]);
        let mut ops = FakeLinuxX11Ops {
            classname_ids: Vec::new(),
            class_ids: Vec::new(),
            name_ids: Vec::new(),
            active: None,
            stacking: Vec::new(),
            scan_result: Ok(vec![]),
            cancel_on_scan: Some(tx),
            cancel_sent: false,
            pid_windows,
            scan_calls: 0,
            pid_queries: Vec::new(),
        };
        let res = find_linux_x11_window_id_with("soffice", ok_dl, &mut rx, &mut ops).await;
        assert_eq!(
            res,
            Err(DirectInputOutcome::Fatal {
                error: "authority_revoked".to_string(),
                timed_out: false,
                cancelled: true,
            })
        );
        assert_eq!(ops.pid_queries.len(), 0);
    }
    // 5. Empty scan where deadline expired returns Fatal(deadline_exceeded), NEVER Fallback.
    {
        let (_tx, mut rx) = watch::channel(0u64);
        let expired_dl = Instant::now() - Duration::from_millis(5);
        let mut ops = FakeLinuxX11Ops {
            classname_ids: Vec::new(),
            class_ids: Vec::new(),
            name_ids: Vec::new(),
            active: None,
            stacking: Vec::new(),
            scan_result: Ok(vec![]),
            cancel_on_scan: None,
            cancel_sent: false,
            pid_windows: HashMap::new(),
            scan_calls: 0,
            pid_queries: Vec::new(),
        };
        let res = find_linux_x11_window_id_with("soffice", expired_dl, &mut rx, &mut ops).await;
        assert_eq!(
            res,
            Err(DirectInputOutcome::Fatal {
                error: "deadline_exceeded".to_string(),
                timed_out: true,
                cancelled: false,
            })
        );
        assert_eq!(ops.pid_queries.len(), 0);
    }

    // Linux pre-dispatch occlusion/bounds/activate rejections fail closed; tool/spawn issues stay Fallback.
    for code in [
        "window_occluded",
        "coords_out_of_window",
        "linux_window_activate_failed",
        "linux_occlusion_unverified",
        "invalid_coordinates",
        "invalid_drag_coordinates",
    ] {
        assert_eq!(
            classify_linux_x11_precheck_error(code),
            DirectInputOutcome::Fatal {
                error: code.to_string(),
                timed_out: false,
                cancelled: false,
            },
            "Linux pre-check rejection {code} must fail closed"
        );
    }
    // Missing stacking on coordinate input must fail closed with linux_occlusion_unverified
    // (never treat active window == target as proof that an unfocused topmost window does not occlude).
    assert_eq!(
        check_linux_x11_occlusion_or_missing_stacking(
            &[],
            10,
            None,
            &ab_map,
            50.0,
            50.0,
            None,
            false,
            None,
        ),
        Err(DirectInputOutcome::Fatal {
            error: "linux_occlusion_unverified".to_string(),
            timed_out: false,
            cancelled: false,
        }),
        "empty stacking on Linux coordinate input must fail closed"
    );
    // Valid stacking + clear point still passes.
    assert_eq!(
        check_linux_x11_occlusion_or_missing_stacking(
            &[10, 20],
            10,
            Some(0),
            &ab_map,
            50.0,
            50.0,
            None,
            false,
            None,
        ),
        Ok(())
    );
    // Local extra-input coordinate parsing must fail closed on both Windows and Linux,
    // while keeping screen-mode negative coordinates and non-coordinate fallback errors intact.
    {
        let neg_mv: Map<String, Value> =
            json!({ "app": "Editor", "x": -1, "y": 10 }).as_object().unwrap().clone();
        assert_eq!(
            parse_windows_fast_extra_input_or_outcome("move", &neg_mv, false),
            Err(DirectInputOutcome::Fatal {
                error: "coords_out_of_window".to_string(),
                timed_out: false,
                cancelled: false,
            })
        );
        assert_eq!(
            parse_linux_fast_extra_input_or_outcome("move", &neg_mv, false),
            Err(DirectInputOutcome::Fatal {
                error: "coords_out_of_window".to_string(),
                timed_out: false,
                cancelled: false,
            })
        );
        assert!(
            matches!(
                parse_windows_fast_extra_input_or_outcome("move", &neg_mv, true),
                Ok(FastExtraInputOp::Move { x, y, coords_are_screen: true, .. }) if x == -1.0 && y == 10.0
            ),
            "Windows screen-mode negative coordinates must stay allowed"
        );
        assert!(
            matches!(
                parse_linux_fast_extra_input_or_outcome("move", &neg_mv, true),
                Ok(FastExtraInputOp::Move { x, y, coords_are_screen: true, .. }) if x == -1.0 && y == 10.0
            ),
            "Linux screen-mode negative coordinates must stay allowed"
        );
        let missing_y: Map<String, Value> =
            json!({ "app": "Editor", "x": 10 }).as_object().unwrap().clone();
        assert_eq!(
            parse_windows_fast_extra_input_or_outcome("move", &missing_y, false),
            Err(DirectInputOutcome::Fatal {
                error: "invalid_coordinates".to_string(),
                timed_out: false,
                cancelled: false,
            })
        );
        assert_eq!(
            parse_linux_fast_extra_input_or_outcome("move", &missing_y, false),
            Err(DirectInputOutcome::Fatal {
                error: "invalid_coordinates".to_string(),
                timed_out: false,
                cancelled: false,
            })
        );
        let missing_drag: Map<String, Value> =
            json!({ "app": "Editor", "from_x": 10, "from_y": 20 }).as_object().unwrap().clone();
        assert_eq!(
            parse_windows_fast_extra_input_or_outcome("drag", &missing_drag, false),
            Err(DirectInputOutcome::Fatal {
                error: "invalid_drag_coordinates".to_string(),
                timed_out: false,
                cancelled: false,
            })
        );
        assert_eq!(
            parse_linux_fast_extra_input_or_outcome("drag", &missing_drag, false),
            Err(DirectInputOutcome::Fatal {
                error: "invalid_drag_coordinates".to_string(),
                timed_out: false,
                cancelled: false,
            })
        );
        let bad_keys: Map<String, Value> =
            json!({ "app": "Editor", "keys": [] }).as_object().unwrap().clone();
        assert_eq!(
            parse_windows_fast_extra_input_or_outcome("press_key", &bad_keys, false),
            Err(DirectInputOutcome::Fallback("invalid_keys".to_string()))
        );
        assert_eq!(
            parse_linux_fast_extra_input_or_outcome("press_key", &bad_keys, false),
            Err(DirectInputOutcome::Fallback("invalid_keys".to_string()))
        );
    }
    for code in [
        "linux_desktop_tool_spawn_failed",
        "linux_window_origin_unavailable",
        "linux_xdotool_unavailable",
        "linux_x11_display_required",
    ] {
        assert_eq!(
            classify_linux_x11_precheck_error(code),
            DirectInputOutcome::Fallback(code.to_string()),
            "Linux capability error {code} must remain Fallback"
        );
    }

    // P0 #2 (round 3): pre-cancelled press_key spawns 0 cmds; mid-combo failure runs reverse keyup cleanup!
    {
        let (pre_tx, mut pre_rx) = watch::channel(0u64);
        pre_tx.send(1).unwrap();
        let mut pre_runner = MockLinuxRunner { calls: Vec::new(), fail_on_call: None };
        let pre_res = execute_linux_press_key_with(
            Path::new("/usr/bin/xdotool"),
            &["Control_L".into(), "c".into()],
            Instant::now() + Duration::from_secs(5),
            &mut pre_rx,
            &mut pre_runner,
        )
        .await;
        assert_eq!(
            pre_res,
            DirectInputOutcome::Fatal {
                error: "authority_revoked".to_string(),
                timed_out: false,
                cancelled: true,
            }
        );
        assert!(pre_runner.calls.is_empty(), "pre-cancelled press_key must spawn 0 commands");

        let (_ok_tx, mut ok_rx) = watch::channel(0u64);
        let mut combo_runner = MockLinuxRunner { calls: Vec::new(), fail_on_call: Some(0) };
        let combo_res = execute_linux_press_key_with(
            Path::new("/usr/bin/xdotool"),
            &["Control_L".into(), "c".into()],
            Instant::now() + Duration::from_secs(5),
            &mut ok_rx,
            &mut combo_runner,
        )
        .await;
        assert_eq!(
            combo_res,
            DirectInputOutcome::Fatal {
                error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                timed_out: false,
                cancelled: false,
            }
        );
        assert_eq!(
            combo_runner.calls,
            vec![
                vec!["key", "--clearmodifiers", "Control_L+c"],
                vec!["keyup", "c", "keyup", "Control_L"],
            ]
        );

        // P0 #2 (round 4): single-key PressKey MUST distinguish pre-spawn cancel/timeout (0 cleanup)
        // from post-spawn cancel/timeout (bounded keyup cleanup + partial delivery)!
        struct ErrMockLinuxRunner {
            calls: Vec<Vec<String>>,
            first_err: Option<(&'static str, bool, bool)>,
        }
        impl LinuxKeyboardCommandRunner for ErrMockLinuxRunner {
            fn run_cmd<'a>(
                &'a mut self,
                _prog: PathBuf,
                argv: Vec<String>,
                _cancel_rx: &'a mut watch::Receiver<u64>,
            ) -> std::pin::Pin<
                Box<dyn std::future::Future<Output = Result<(bool, String), (&'static str, bool, bool)>> + Send + 'a>,
            > {
                self.calls.push(argv);
                let err = self.first_err.take();
                Box::pin(async move {
                    match err {
                        Some(e) => Err(e),
                        None => Ok((true, String::new())),
                    }
                })
            }
        }

        // (a) Single-key pre-spawn cancel -> 0 cleanup calls, Fatal("authority_revoked")
        let mut r_pre_single = ErrMockLinuxRunner {
            calls: Vec::new(),
            first_err: Some(("authority_revoked_before_spawn", false, true)),
        };
        assert_eq!(
            execute_linux_press_key_with(
                Path::new("/usr/bin/xdotool"),
                &["Shift_L".into()],
                Instant::now() + Duration::from_secs(5),
                &mut ok_rx,
                &mut r_pre_single,
            )
            .await,
            DirectInputOutcome::Fatal {
                error: "authority_revoked".to_string(),
                timed_out: false,
                cancelled: true,
            }
        );
        assert_eq!(r_pre_single.calls, vec![vec!["key", "--clearmodifiers", "Shift_L"]]);

        // (b) Single-key POST-spawn cancel -> runs keyup Shift_L + Fatal(partial_delivery)
        let mut r_post_single_cancel = ErrMockLinuxRunner {
            calls: Vec::new(),
            first_err: Some(("authority_revoked", false, true)),
        };
        assert_eq!(
            execute_linux_press_key_with(
                Path::new("/usr/bin/xdotool"),
                &["Shift_L".into()],
                Instant::now() + Duration::from_secs(5),
                &mut ok_rx,
                &mut r_post_single_cancel,
            )
            .await,
            DirectInputOutcome::Fatal {
                error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                timed_out: false,
                cancelled: true,
            }
        );
        assert_eq!(
            r_post_single_cancel.calls,
            vec![
                vec!["key", "--clearmodifiers", "Shift_L"],
                vec!["keyup", "Shift_L"],
            ]
        );

        // (c) Single-key POST-spawn timeout -> runs keyup Shift_L + Fatal(partial_delivery)
        let mut r_post_single_to = ErrMockLinuxRunner {
            calls: Vec::new(),
            first_err: Some(("deadline_exceeded", true, false)),
        };
        assert_eq!(
            execute_linux_press_key_with(
                Path::new("/usr/bin/xdotool"),
                &["Shift_L".into()],
                Instant::now() + Duration::from_secs(5),
                &mut ok_rx,
                &mut r_post_single_to,
            )
            .await,
            DirectInputOutcome::Fatal {
                error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                timed_out: true,
                cancelled: false,
            }
        );
        assert_eq!(
            r_post_single_to.calls,
            vec![
                vec!["key", "--clearmodifiers", "Shift_L"],
                vec!["keyup", "Shift_L"],
            ]
        );

        // (d) Single-key pre-spawn deadline -> 0 cleanup calls, Fatal("deadline_exceeded")
        let mut r_pre_to = ErrMockLinuxRunner {
            calls: Vec::new(),
            first_err: Some(("deadline_exceeded_before_spawn", true, false)),
        };
        assert_eq!(
            execute_linux_press_key_with(
                Path::new("/usr/bin/xdotool"),
                &["Shift_L".into()],
                Instant::now() + Duration::from_secs(5),
                &mut ok_rx,
                &mut r_pre_to,
            )
            .await,
            DirectInputOutcome::Fatal {
                error: "deadline_exceeded".to_string(),
                timed_out: true,
                cancelled: false,
            }
        );
        assert_eq!(r_pre_to.calls, vec![vec!["key", "--clearmodifiers", "Shift_L"]]);
    }

    // P0 #5 counterexample: chunking & missing window ID detection + real >128KiB pipe non-deadlock!
    let wids_100: Vec<i64> = (1..=100).collect();
    let chunks = build_xdotool_batch_geometry_chunks(&wids_100, XDOTOOL_GEOM_BATCH_CHUNK_SIZE);
    assert_eq!(chunks.len(), 4);
    assert!(chunks.iter().all(|c| c.len() <= XDOTOOL_GEOM_BATCH_CHUNK_SIZE));
    let flattened: Vec<i64> = chunks.into_iter().flatten().collect();
    assert_eq!(flattened, wids_100);
    assert_eq!(missing_geometry_window_ids(&[10, 20, 30], &ab_map), vec![30]);

    #[cfg(unix)]
    {
        let mut pipe_child = tokio::process::Command::new("/bin/sh")
            .args(["-c", "i=0; while [ $i -lt 3000 ]; do printf '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde\\n'; i=$((i+1)); done"])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let (_ptx, mut prx) = watch::channel(0u64);
        let (st, buf, overflowed) = read_bounded_stdout_and_wait(
            &mut pipe_child,
            16 * 1024,
            Instant::now() + Duration::from_secs(5),
            &mut prx,
        )
        .await
        .unwrap();
        assert!(st.success(), "large stdout (>180KiB) must not deadlock pipe");
        assert_eq!(buf.len(), 16 * 1024);
        assert!(overflowed);
    }

    // P0 #1 counterexample: standalone & action_batch MUST NOT replay via OCU or retry on partial_delivery!
    {
        let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
        let direct_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let direct_hits_ref = Arc::clone(&direct_hits);
        let _click_guard = DirectClickTestHookGuard::install(Arc::new(move |_args| {
            direct_hits_ref.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            DirectInputOutcome::Fatal {
                error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                timed_out: false,
                cancelled: false,
            }
        }));
        let ocu_tools: Arc<std::sync::Mutex<Vec<String>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));
        let ocu_tools_ref = Arc::clone(&ocu_tools);
        let _ocu_guard = OcuCallTestHookGuard::install(Arc::new(move |tool, _args| {
            ocu_tools_ref.lock().unwrap().push(tool.to_string());
            if tool == "list_apps" {
                Ok(json!({ "content": [{ "type": "text", "text": r#"{"activeApp":"Calc","windowTitle":"Calc"}"# }] }))
            } else if tool == "get_app_state" {
                Ok(json!({ "content": [{ "type": "text", "text": "App: Calc\nWindow: Calc" }] }))
            } else {
                Ok(json!({ "content": [{ "type": "text", "text": "ocu_should_not_run" }] }))
            }
        }));
        let mgr = Arc::new(ComputerUseManager::new());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_p0_standalone_partial",
                "tool": "click",
                "arguments": { "app": "Calc", "x": 10.0, "y": 20.0 },
                "timeoutMs": 3000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let sa_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(sa_res["ok"], false, "{sa_res}");
        assert!(sa_res.to_string().contains(DIRECT_INPUT_PARTIAL_DELIVERY_ERROR), "{sa_res}");
        assert_eq!(direct_hits.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(ocu_tools.lock().unwrap().is_empty(), "{:?}", ocu_tools.lock().unwrap());

        // P0 rework counterexamples: missing-stacking occlusion rejection on coordinate click
        // and negative window-relative move coordinates must both abort before native input or OCU.
        drop(_click_guard);
        let native_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let native_calls_click = Arc::clone(&native_calls);
        let stack_ab_map = HashMap::from([(
            10i64,
            WindowBoundsEntry { layer: 0, pid: 1, owner_name: "Calc".into(), x: 0.0, y: 0.0, width: 500.0, height: 500.0, alpha: 1.0 },
        )]);
        let _click_guard_occ = DirectClickTestHookGuard::install(Arc::new(move |args| {
            if let Err(outcome) = check_linux_x11_occlusion_or_missing_stacking(
                &[],
                10,
                None,
                &stack_ab_map,
                args.x,
                args.y,
                None,
                false,
                None,
            ) {
                return outcome;
            }
            native_calls_click.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            DirectInputOutcome::Completed
        }));
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_p0_missing_stacking_click",
                "tool": "click",
                "arguments": { "app": "Calc", "x": 50.0, "y": 50.0 },
                "timeoutMs": 3000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let occ_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(occ_res["ok"], false, "{occ_res}");
        assert!(occ_res.to_string().contains("linux_occlusion_unverified"), "{occ_res}");
        assert_eq!(native_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert!(ocu_tools.lock().unwrap().is_empty(), "{:?}", ocu_tools.lock().unwrap());
        drop(_click_guard_occ);

        for (label, use_win) in [("win_neg_move", true), ("linux_neg_move", false)] {
            let extra_native = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let extra_native_ref = Arc::clone(&extra_native);
            let _extra_guard = DirectExtraInputTestHookGuard::install(Arc::new(move |tool, args, is_screen| {
                let parsed = if use_win {
                    parse_windows_fast_extra_input_or_outcome(tool, args, is_screen)
                } else {
                    parse_linux_fast_extra_input_or_outcome(tool, args, is_screen)
                };
                if let Err(outcome) = parsed {
                    return outcome;
                }
                extra_native_ref.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                DirectInputOutcome::Completed
            }));
            mgr.dispatch(
                json!({
                    "type": "computer.use",
                    "correlationId": format!("corr_p0_{label}"),
                    "tool": "move",
                    "arguments": { "app": "Editor", "x": -1, "y": 10 },
                    "timeoutMs": 3000
                }),
                out_tx.clone(),
                auth_rx.clone(),
            )
            .await;
            let mv_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
            assert_eq!(mv_res["ok"], false, "{label}: {mv_res}");
            assert!(mv_res.to_string().contains("coords_out_of_window"), "{label}: {mv_res}");
            assert_eq!(extra_native.load(std::sync::atomic::Ordering::SeqCst), 0, "{label}");
            assert!(ocu_tools.lock().unwrap().is_empty(), "{label}: {:?}", ocu_tools.lock().unwrap());
        }

        let direct_hits_batch = Arc::clone(&direct_hits);
        let _click_guard = DirectClickTestHookGuard::install(Arc::new(move |_args| {
            direct_hits_batch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            DirectInputOutcome::Fatal {
                error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                timed_out: false,
                cancelled: false,
            }
        }));

        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_p0_batch_partial",
                "tool": "action_batch",
                "arguments": {
                    "app": "Calc",
                    "stepRetries": 2,
                    "returnStateAfter": "none",
                    "steps": [{ "tool": "click", "arguments": { "app": "Calc", "x": 10.0, "y": 20.0 } }]
                },
                "timeoutMs": 3000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let batch_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(batch_res["ok"], false, "{batch_res}");
        assert!(batch_res.to_string().contains(DIRECT_INPUT_PARTIAL_DELIVERY_ERROR), "{batch_res}");
        assert_eq!(direct_hits.load(std::sync::atomic::Ordering::SeqCst), 2, "must not retry on partial_delivery");
        assert!(
            !ocu_tools.lock().unwrap().iter().any(|t| t == "click"),
            "must not replay click via OCU on partial_delivery: {:?}",
            ocu_tools.lock().unwrap()
        );
    }
}

