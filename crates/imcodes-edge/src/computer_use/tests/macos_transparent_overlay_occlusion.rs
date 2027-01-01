use super::*;

fn mk_detail(
    owner: &str,
    wid: u32,
    pid: i64,
    layer: i64,
    alpha: f64,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> MacosWindowDetail {
    MacosWindowDetail {
        bounds: WindowBoundsEntry {
            layer,
            pid,
            owner_name: owner.to_string(),
            x,
            y,
            width,
            height,
            alpha,
        },
        window_id: wid,
        window_title: None,
    }
}

fn m3_overlay_stack() -> Vec<MacosWindowDetail> {
    vec![
        mk_detail("MacGesture", 12105, 90129, 2_147_483_628, 1.0, 0.0, 0.0, 2560.0, 1440.0),
        mk_detail("Notification Center", 49, 920, 23, 1.0, 0.0, 0.0, 2560.0, 1440.0),
        mk_detail("Dock", 31, 752, 20, 1.0, 0.0, 0.0, 2560.0, 1440.0),
        mk_detail("Window Server", 150, 88, 24, 1.0, 0.0, 0.0, 2560.0, 25.0),
        mk_detail("Firefox", 1315, 18517, 0, 1.0, 1900.0, 100.0, 600.0, 1000.0),
        mk_detail("tart", 14762, 42162, 0, 1.0, 205.0, 96.0, 1794.0, 1113.0),
    ]
}

#[test]
pub(super) fn macos_hit_test_passes_through_transparent_overlays_for_window_and_screen_coords() {
    let details = m3_overlay_stack();

    // Window-relative point inside tart under MacGesture / Notification Center / Dock.
    assert_eq!(
        resolve_macos_target_window_screen_point_with_hit_test(
            &details,
            "tart",
            795.0,
            504.0,
            false,
            None,
            |sx, sy| {
                assert_eq!((sx, sy), (1000.0, 600.0));
                Some(MacosHitTestResult {
                    window_id: 14762,
                    pid: Some(42162),
                })
            },
        ),
        Ok((1000.0, 600.0))
    );

    // Screen coordinates inside tart under the same transparent overlay stack.
    assert_eq!(
        resolve_macos_target_window_screen_point_with_hit_test(
            &details,
            "tart",
            1000.0,
            600.0,
            true,
            None,
            |_, _| {
                Some(MacosHitTestResult {
                    window_id: 14762,
                    pid: Some(42162),
                })
            },
        ),
        Ok((1000.0, 600.0))
    );

    // Secondary monitor with negative screen coordinates passes bounds and hit-test.
    let multi = vec![
        mk_detail("MacGesture", 12106, 90129, 2_147_483_628, 1.0, -1440.0, 0.0, 4000.0, 1440.0),
        mk_detail("Editor", 5501, 2222, 0, 1.0, -1200.0, 50.0, 800.0, 600.0),
    ];
    assert_eq!(
        resolve_macos_target_window_screen_point_with_hit_test(
            &multi,
            "Editor",
            -1000.0,
            100.0,
            true,
            None,
            |sx, sy| {
                assert_eq!((sx, sy), (-1000.0, 100.0));
                Some(MacosHitTestResult {
                    window_id: 5501,
                    pid: Some(2222),
                })
            },
        ),
        Ok((-1000.0, 100.0))
    );
    assert_eq!(
        resolve_macos_target_window_screen_point_with_hit_test(
            &multi,
            "Editor",
            200.0,
            50.0,
            false,
            None,
            |sx, sy| {
                assert_eq!((sx, sy), (-1000.0, 100.0));
                Some(MacosHitTestResult {
                    window_id: 5501,
                    pid: Some(2222),
                })
            },
        ),
        Ok((-1000.0, 100.0))
    );
}

#[test]
pub(super) fn macos_hit_test_rejects_real_occluders_and_same_pid_modals() {
    let details = m3_overlay_stack();

    // Real occluders: Menubar (150), visible Dock bar (31), overlapping normal window (1315),
    // floating panel (layer=3), modal sheet (layer=8), and same-PID modal over target layer=0.
    for (label, hit_wid, hit_pid) in [
        ("menubar", 150, None),
        ("dock_bar", 31, Some(752)),
        ("other_normal_window", 1315, Some(18517)),
        ("floating_panel", 9001, Some(7777)),
        ("modal_sheet", 9002, Some(8888)),
        ("same_pid_modal", 14799, Some(42162)),
    ] {
        let res = resolve_macos_target_window_screen_point_with_hit_test(
            &details,
            "tart",
            1000.0,
            600.0,
            true,
            None,
            |_, _| {
                Some(MacosHitTestResult {
                    window_id: hit_wid,
                    pid: hit_pid,
                })
            },
        );
        assert_eq!(res, Err("window_occluded"), "expected occlusion for {label}");
    }
}

#[test]
pub(super) fn macos_hit_test_falls_back_fail_closed_when_unavailable_or_missing_wid() {
    let details = m3_overlay_stack();

    // Hit-test unavailable (None) -> legacy bbox scan rejects due to front overlays.
    assert_eq!(
        resolve_macos_target_window_screen_point_with_hit_test(
            &details,
            "tart",
            1000.0,
            600.0,
            true,
            None,
            |_, _| None,
        ),
        Err("window_occluded")
    );

    // Hit-test returned window_id == 0 -> treated as unavailable, fail-closed bbox fallback.
    assert_eq!(
        resolve_macos_target_window_screen_point_with_hit_test(
            &details,
            "tart",
            1000.0,
            600.0,
            true,
            None,
            |_, _| Some(MacosHitTestResult {
                window_id: 0,
                pid: Some(42162),
            }),
        ),
        Err("window_occluded")
    );

    // Target snapshot lacking window_id (0) -> must fall back to bbox scan even if hit-test exists.
    let no_wid = vec![
        mk_detail("MacGesture", 12105, 90129, 2_147_483_628, 1.0, 0.0, 0.0, 2560.0, 1440.0),
        mk_detail("tart", 0, 42162, 0, 1.0, 205.0, 96.0, 1794.0, 1113.0),
    ];
    let mut hit_called = false;
    assert_eq!(
        resolve_macos_target_window_screen_point_with_hit_test(
            &no_wid,
            "tart",
            1000.0,
            600.0,
            true,
            None,
            |_, _| {
                hit_called = true;
                Some(MacosHitTestResult {
                    window_id: 14762,
                    pid: Some(42162),
                })
            },
        ),
        Err("window_occluded")
    );
    assert!(!hit_called);
}

#[test]
pub(super) fn macos_ax_pid_hit_test_handles_overlays_missing_entries_and_fallback() {
    let details = m3_overlay_stack();

    // Passes through transparent overlays when hit_wid resolves to expected PID in snapshot.
    assert!(macos_point_hits_expected_pid_with_hit_test(
        &details,
        1000.0,
        600.0,
        42162,
        Some(MacosHitTestResult {
            window_id: 14762,
            pid: Some(42162),
        }),
    ));

    // Rejects real occluding windows: Menubar, Dock bar, another app's window.
    assert!(!macos_point_hits_expected_pid_with_hit_test(
        &details,
        10.0,
        10.0,
        42162,
        Some(MacosHitTestResult {
            window_id: 150,
            pid: None,
        }),
    ));
    assert!(!macos_point_hits_expected_pid_with_hit_test(
        &details,
        1280.0,
        1430.0,
        42162,
        Some(MacosHitTestResult {
            window_id: 31,
            pid: Some(752),
        }),
    ));
    assert!(!macos_point_hits_expected_pid_with_hit_test(
        &details,
        2100.0,
        600.0,
        42162,
        Some(MacosHitTestResult {
            window_id: 1315,
            pid: Some(18517),
        }),
    ));

    // Snapshot PID takes precedence over hit.pid when wid is present in snapshot.
    assert!(!macos_point_hits_expected_pid_with_hit_test(
        &details,
        1000.0,
        600.0,
        42162,
        Some(MacosHitTestResult {
            window_id: 1315,
            pid: Some(42162),
        }),
    ));

    // hit_wid absent from snapshot: fail closed when pid is None (e.g. WindowServer),
    // allow only when resolved pid matches expected_pid.
    assert!(!macos_point_hits_expected_pid_with_hit_test(
        &details,
        1000.0,
        600.0,
        42162,
        Some(MacosHitTestResult {
            window_id: 99999,
            pid: None,
        }),
    ));
    assert!(!macos_point_hits_expected_pid_with_hit_test(
        &details,
        1000.0,
        600.0,
        42162,
        Some(MacosHitTestResult {
            window_id: 99999,
            pid: Some(18517),
        }),
    ));
    assert!(macos_point_hits_expected_pid_with_hit_test(
        &details,
        1000.0,
        600.0,
        42162,
        Some(MacosHitTestResult {
            window_id: 99999,
            pid: Some(42162),
        }),
    ));

    // Unavailable hit-test falls back to CGWindowList bbox scan (fail closed under MacGesture).
    assert!(!macos_point_hits_expected_pid_with_hit_test(
        &details, 1000.0, 600.0, 42162, None,
    ));

    // Clear target with no overlay passes fallback bbox scan.
    let clear = vec![mk_detail("tart", 14762, 42162, 0, 1.0, 205.0, 96.0, 1794.0, 1113.0)];
    assert!(macos_point_hits_expected_pid_with_hit_test(
        &clear, 1000.0, 600.0, 42162, None,
    ));

    // Non-positive expected_pid is always rejected.
    assert!(!macos_point_hits_expected_pid_with_hit_test(
        &clear,
        1000.0,
        600.0,
        0,
        Some(MacosHitTestResult {
            window_id: 14762,
            pid: Some(0),
        }),
    ));
}

#[test]
pub(super) fn macos_native_and_rust_sources_wire_skylight_hit_test_parity() {
    let header_src = include_str!("../../../../../native/macos-remote-desktop/aidesk_cu_occlusion.h");
    let mac_src = include_str!("../../../../../native/macos-remote-desktop/aidesk_cu_server.mm");
    let cgevent_src = include_str!("../macos_aidesk_cgevent.rs");
    let ax2_src = include_str!("../macos_native_ax_2.rs");
    let hit_src = include_str!("../macos_window_hit_test.rs");

    assert!(header_src.contains("SLSMainConnectionID"));
    assert!(header_src.contains("SLSFindWindowAndOwner"));
    assert!(header_src.contains("SLSConnectionGetPID"));
    assert!(header_src.contains("using ConnectionGetPIDFn = int (*)(int cid, pid_t* out_pid);"));
    assert!(header_src.contains("IsTargetWindowPointOccluded("));
    assert!(header_src.contains("CheckPointHitsExpectedPid("));

    assert!(mac_src.contains("#include \"aidesk_cu_occlusion.h\""));
    assert!(mac_src.contains("CheckPointHitsExpectedPid(arr, pt, expectedPid, QueryMacosHitTestWindow)"));
    assert!(mac_src.contains("IsTargetWindowPointOccluded("));
    assert!(mac_src.contains("QueryMacosHitTestWindow,"));
    assert!(mac_src.contains("AideskCuTestResolveWindowPointWithHitTest("));
    assert!(mac_src.contains("AideskCuTestPointHitsExpectedPid("));

    assert!(hit_src.contains("SLSMainConnectionID"));
    assert!(hit_src.contains("SLSFindWindowAndOwner"));
    assert!(hit_src.contains("SLSConnectionGetPID"));
    assert!(hit_src.contains("SLSConnectionGetPIDFn = unsafe extern \"C\" fn(cid: i32, out_pid: *mut libc::pid_t) -> i32;"));

    assert!(cgevent_src.contains("query_macos_on_screen_window_details()"));
    assert!(cgevent_src.contains("resolve_macos_target_window_screen_point_with_hit_test("));
    assert!(cgevent_src.contains("query_macos_hit_test_window"));
    assert!(ax2_src.contains("macos_point_hits_expected_pid_with_hit_test("));
    assert!(ax2_src.contains("query_macos_hit_test_window(cx, cy)"));
}
