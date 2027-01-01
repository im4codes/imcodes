use super::*;

#[test]
pub(super) fn aidesk_cu_raw_app_coords_and_uncertain_write_never_bypass_aqua_or_replay() {
    // P0 #1: root LaunchDaemon sends raw app + window-relative coords (NO screenCoords)
    // so Aqua aidesk helper resolves CGWindowListCopyWindowInfo inside the GUI session.
    let parsed = CoordinateClickArgs {
        app: Some("LibreOffice".to_string()),
        coords_are_screen: false,
        x: 66.0,
        y: 202.0,
        button: CoordinateClickButton::Left,
        clicks: 1,
        smooth: false,
    };
    let click_payload = build_macos_aidesk_click_payload(&parsed, 4500).unwrap();
    assert_eq!(click_payload.get("app").and_then(|v| v.as_str()), Some("LibreOffice"));
    assert_eq!(click_payload.get("x").and_then(|v| v.as_f64()), Some(66.0));
    assert_eq!(click_payload.get("y").and_then(|v| v.as_f64()), Some(202.0));
    assert!(
        !click_payload.contains_key("screenCoords"),
        "window-relative click must NOT set screenCoords=true"
    );
    let neg_click = CoordinateClickArgs { x: -5.0, ..parsed.clone() };
    assert_eq!(build_macos_aidesk_click_payload(&neg_click, 4500), Err("coords_out_of_window"));
    let nan_click = CoordinateClickArgs { y: f64::NAN, ..parsed };
    assert_eq!(build_macos_aidesk_click_payload(&nan_click, 4500), Err("invalid_coordinates"));

    let mut rel_drag = Map::new();
    rel_drag.insert("app".to_string(), json!("LibreOffice"));
    rel_drag.insert("from_x".to_string(), json!(10.0));
    rel_drag.insert("from_y".to_string(), json!(20.0));
    rel_drag.insert("to_x".to_string(), json!(30.0));
    rel_drag.insert("to_y".to_string(), json!(40.0));
    let drag_payload = build_macos_aidesk_extra_input_payload("drag", &rel_drag, false, 4500).unwrap();
    assert!(!drag_payload.contains_key("screenCoords"));
    assert_eq!(drag_payload.get("app").and_then(|v| v.as_str()), Some("LibreOffice"));

    // Confirmed RewriteScroll element_frame screen coords DO set screenCoords=true.
    let mut screen_scroll = Map::new();
    screen_scroll.insert("app".to_string(), json!("LibreOffice"));
    screen_scroll.insert("x".to_string(), json!(500.0));
    screen_scroll.insert("y".to_string(), json!(600.0));
    screen_scroll.insert("direction".to_string(), json!("down"));
    let scroll_payload = build_macos_aidesk_extra_input_payload("scroll", &screen_scroll, true, 4500).unwrap();
    assert_eq!(scroll_payload.get("screenCoords").and_then(|v| v.as_bool()), Some(true));

    // P0 #3: uncertain write after dispatch started must NOT fall back / replay via OCU.
    assert_eq!(
        classify_aidesk_cu_input_result(Err("aidesk_cu_write_uncertain".to_string())),
        (
            DirectInputOutcome::Fatal {
                error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                timed_out: false,
                cancelled: false,
            },
            false
        )
    );
}

