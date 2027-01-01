#[cfg_attr(not(any(target_os = "linux", windows, test)), allow(unused_imports))]
use super::*;

#[cfg(any(windows, test))]
pub(super) async fn cancel_release_with_bounded_retry<W, R>(
    writer: &mut W,
    reader: &mut R,
    next_id: &mut u64,
    target_id: u64,
    total_grace: Duration,
    max_attempts: usize,
) -> CancelReleaseOutcome
where
    W: tokio::io::AsyncWrite + Unpin,
    R: tokio::io::AsyncBufRead + Unpin,
{
    let deadline = tokio::time::Instant::now() + total_grace;
    let attempts = max_attempts.max(1);
    let mut last = CancelReleaseOutcome::AckTimedOut;
    for attempt in 0..attempts {
        let now = tokio::time::Instant::now();
        let Some(rem) = deadline.checked_duration_since(now) else {
            break;
        };
        if rem.is_zero() {
            break;
        }
        let cancel_id = *next_id;
        *next_id = next_id.saturating_add(1);
        last = await_windows_cancel_release_ack(writer, reader, cancel_id, target_id, rem).await;
        match last {
            CancelReleaseOutcome::Released
            | CancelReleaseOutcome::Disconnected
            | CancelReleaseOutcome::AckTimedOut => return last,
            CancelReleaseOutcome::ReleaseFailedAlive => {
                if attempt + 1 < attempts {
                    let sleep_rem = deadline
                        .saturating_duration_since(tokio::time::Instant::now())
                        .min(Duration::from_millis(20));
                    if !sleep_rem.is_zero() {
                        tokio::time::sleep(sleep_rem).await;
                    }
                }
            }
        }
    }
    last
}

#[cfg(any(windows, test))]
pub(super) async fn recover_windows_release_pending_response<W, R>(
    writer: &mut W,
    reader: &mut R,
    next_id: &mut u64,
    pending_release_target_id: &mut Option<u64>,
    resp_id: u64,
    resp_val: &Value,
    total_grace: Duration,
    max_attempts: usize,
) -> Result<(), (DirectInputOutcome, bool)>
where
    W: tokio::io::AsyncWrite + Unpin,
    R: tokio::io::AsyncBufRead + Unpin,
{
    if !response_has_release_pending(resp_val) {
        return Ok(());
    }
    let resp_timed_out = resp_val
        .get("timedOut")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let rel = cancel_release_with_bounded_retry(
        writer,
        reader,
        next_id,
        resp_id,
        total_grace,
        max_attempts,
    )
    .await;
    let (outcome, keep_alive) = map_cancel_release_outcome(rel, resp_timed_out, false);
    if keep_alive {
        *pending_release_target_id = Some(resp_id);
    } else {
        *pending_release_target_id = None;
    }
    Err((outcome, keep_alive))
}

#[cfg(all(windows, not(test)))]
pub(super) async fn run_direct_windows_type_text(
    text: &str,
    win_fast: Option<WinFastInputSlot<'_>>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> DirectInputOutcome {
    let Some(slot) = win_fast else {
        return DirectInputOutcome::Fallback("windows_fast_input_slot_missing".to_string());
    };
    let mut payload = Map::new();
    payload.insert("action".to_string(), json!("typeText"));
    payload.insert("textB64".to_string(), json!(BASE64_STANDARD.encode(text.as_bytes())));
    WindowsFastInputClient::request_with_slot(slot, payload, deadline, cancel_rx).await
}

#[cfg(any(windows, test))]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn build_windows_click_payload(args: &CoordinateClickArgs) -> Map<String, Value> {
    let mut payload = Map::new();
    payload.insert("action".to_string(), json!("click"));
    if let Some(app) = args.app.as_deref() {
        payload.insert("app".to_string(), json!(app));
    }
    payload.insert("x".to_string(), json!(args.x));
    payload.insert("y".to_string(), json!(args.y));
    payload.insert("screenCoords".to_string(), json!(args.coords_are_screen));
    payload.insert(
        "button".to_string(),
        json!(match args.button {
            CoordinateClickButton::Left => "left",
            CoordinateClickButton::Right => "right",
            CoordinateClickButton::Middle => "middle",
        }),
    );
    payload.insert("clickCount".to_string(), json!(args.clicks));
    payload.insert("smooth".to_string(), json!(args.smooth));
    payload
}

#[cfg(all(windows, not(test)))]
pub(super) async fn run_direct_windows_click(
    args: &CoordinateClickArgs,
    win_fast: Option<WinFastInputSlot<'_>>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> DirectInputOutcome {
    let Some(slot) = win_fast else {
        return DirectInputOutcome::Fallback("windows_fast_input_slot_missing".to_string());
    };
    let payload = build_windows_click_payload(args);
    WindowsFastInputClient::request_with_slot(slot, payload, deadline, cancel_rx).await
}

#[cfg(any(windows, test))]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn build_windows_extra_input_payload(
    op: &FastExtraInputOp,
) -> Map<String, Value> {
    let btn_str = |b: CoordinateClickButton| match b {
        CoordinateClickButton::Left => "left",
        CoordinateClickButton::Right => "right",
        CoordinateClickButton::Middle => "middle",
    };
    let mut payload = Map::new();
    match op {
        FastExtraInputOp::PressKey { app, keys } => {
            payload.insert("action".to_string(), json!("pressKey"));
            if let Some(a) = app {
                payload.insert("app".to_string(), json!(a));
            }
            payload.insert("keys".to_string(), json!(keys));
            payload.insert("holdMs".to_string(), json!(0));
        }
        FastExtraInputOp::HoldKey { app, keys, mode } => {
            payload.insert("action".to_string(), json!("holdKey"));
            if let Some(a) = app {
                payload.insert("app".to_string(), json!(a));
            }
            payload.insert("keys".to_string(), json!(keys));
            match mode {
                FastKeyHoldMode::DurationMs(ms) => {
                    payload.insert("holdMs".to_string(), json!(*ms));
                }
                FastKeyHoldMode::Down => {
                    payload.insert("keyState".to_string(), json!("down"));
                }
                FastKeyHoldMode::Up => {
                    payload.insert("keyState".to_string(), json!("up"));
                }
            }
        }
        FastExtraInputOp::Move {
            app,
            x,
            y,
            coords_are_screen,
            smooth,
        } => {
            payload.insert("action".to_string(), json!("move"));
            if let Some(a) = app {
                payload.insert("app".to_string(), json!(a));
            }
            payload.insert("hasPoint".to_string(), json!(true));
            payload.insert("x".to_string(), json!(*x));
            payload.insert("y".to_string(), json!(*y));
            payload.insert("screenCoords".to_string(), json!(*coords_are_screen));
            payload.insert("smooth".to_string(), json!(*smooth));
        }
        FastExtraInputOp::MouseButton {
            app,
            pos,
            coords_are_screen,
            button,
            is_down,
        } => {
            payload.insert(
                "action".to_string(),
                json!(if *is_down { "mouseDown" } else { "mouseUp" }),
            );
            if let Some(a) = app {
                payload.insert("app".to_string(), json!(a));
            }
            payload.insert("button".to_string(), json!(btn_str(*button)));
            payload.insert("screenCoords".to_string(), json!(*coords_are_screen));
            if let Some((x, y)) = pos {
                payload.insert("hasPoint".to_string(), json!(true));
                payload.insert("x".to_string(), json!(*x));
                payload.insert("y".to_string(), json!(*y));
            } else {
                payload.insert("hasPoint".to_string(), json!(false));
            }
        }
        FastExtraInputOp::Scroll {
            app,
            pos,
            coords_are_screen,
            delta_x,
            delta_y,
        } => {
            payload.insert("action".to_string(), json!("scroll"));
            if let Some(a) = app {
                payload.insert("app".to_string(), json!(a));
            }
            payload.insert("screenCoords".to_string(), json!(*coords_are_screen));
            payload.insert("deltaX".to_string(), json!(*delta_x));
            payload.insert("deltaY".to_string(), json!(*delta_y));
            if let Some((x, y)) = pos {
                payload.insert("hasPoint".to_string(), json!(true));
                payload.insert("x".to_string(), json!(*x));
                payload.insert("y".to_string(), json!(*y));
            } else {
                payload.insert("hasPoint".to_string(), json!(false));
            }
        }
        FastExtraInputOp::Drag {
            app,
            from_x,
            from_y,
            to_x,
            to_y,
            coords_are_screen,
            button,
            duration_ms,
        } => {
            payload.insert("action".to_string(), json!("drag"));
            if let Some(a) = app {
                payload.insert("app".to_string(), json!(a));
            }
            payload.insert("button".to_string(), json!(btn_str(*button)));
            payload.insert("screenCoords".to_string(), json!(*coords_are_screen));
            payload.insert("fromX".to_string(), json!(*from_x));
            payload.insert("fromY".to_string(), json!(*from_y));
            payload.insert("toX".to_string(), json!(*to_x));
            payload.insert("toY".to_string(), json!(*to_y));
            payload.insert("durationMs".to_string(), json!(*duration_ms));
        }
    }
    payload
}

#[cfg(all(windows, not(test)))]
pub(super) async fn run_direct_windows_extra_input(
    tool: &str,
    args: &Map<String, Value>,
    coords_are_screen: bool,
    win_fast: Option<WinFastInputSlot<'_>>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> DirectInputOutcome {
    if cancel_rx.has_changed().unwrap_or(false) {
        return DirectInputOutcome::Fatal {
            error: "authority_revoked".to_string(),
            timed_out: false,
            cancelled: true,
        };
    }
    if remaining_until(deadline).is_zero() {
        return DirectInputOutcome::Fatal {
            error: "deadline_exceeded".to_string(),
            timed_out: true,
            cancelled: false,
        };
    }
    let op = match parse_windows_fast_extra_input_or_outcome(tool, args, coords_are_screen) {
        Ok(op) => op,
        Err(outcome) => return outcome,
    };
    let Some(slot) = win_fast else {
        return DirectInputOutcome::Fallback("windows_fast_input_slot_missing".to_string());
    };
    let payload = build_windows_extra_input_payload(&op);
    WindowsFastInputClient::request_with_slot(slot, payload, deadline, cancel_rx).await
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum LinuxKeyboardBackend {
    Xdotool(PathBuf),
    Wtype(PathBuf),
    Ydotool(PathBuf),
}

#[cfg(any(target_os = "linux", windows, test))]
#[cfg_attr(all(test, not(target_os = "linux")), allow(dead_code))]
pub(super) fn find_in_path_env(path_var: Option<&str>, bin: &str) -> Option<PathBuf> {
    let paths = path_var.unwrap_or("/usr/local/bin:/usr/bin:/bin");
    for dir in std::env::split_paths(paths) {
        let candidate = dir.join(bin);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum LinuxDesktopProtocol {
    Wayland,
    X11,
    None,
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn resolve_linux_desktop_protocol(env: &HashMap<String, String>) -> LinuxDesktopProtocol {
    let has_display = env.get("DISPLAY").is_some_and(|v| !v.trim().is_empty());
    let has_wayland = env
        .get("WAYLAND_DISPLAY")
        .is_some_and(|v| !v.trim().is_empty());
    let xdg = env
        .get("XDG_SESSION_TYPE")
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if xdg == "wayland" {
        LinuxDesktopProtocol::Wayland
    } else if has_wayland && xdg != "x11" {
        LinuxDesktopProtocol::Wayland
    } else if has_display {
        LinuxDesktopProtocol::X11
    } else if has_wayland {
        LinuxDesktopProtocol::Wayland
    } else {
        LinuxDesktopProtocol::None
    }
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn select_linux_keyboard_backend_with<F>(
    env: &HashMap<String, String>,
    text: &str,
    mut find_bin: F,
) -> Result<LinuxKeyboardBackend, &'static str>
where
    F: FnMut(&str) -> Option<PathBuf>,
{
    let protocol = resolve_linux_desktop_protocol(env);
    let has_wayland = env
        .get("WAYLAND_DISPLAY")
        .is_some_and(|v| !v.trim().is_empty());
    let has_non_ascii = !text.is_ascii();

    if protocol == LinuxDesktopProtocol::Wayland {
        if has_wayland {
            if let Some(p) = find_bin("wtype") {
                return Ok(LinuxKeyboardBackend::Wtype(p));
            }
        }
        // Never fall back to X11/XWayland xdotool in a Wayland session: XTEST events are
        // discarded by native Wayland windows while xdotool still exits 0.
    } else if protocol == LinuxDesktopProtocol::X11 {
        if let Some(p) = find_bin("xdotool") {
            return Ok(LinuxKeyboardBackend::Xdotool(p));
        }
    }
    if !has_non_ascii {
        if let Some(p) = find_bin("ydotool") {
            return Ok(LinuxKeyboardBackend::Ydotool(p));
        }
        return Err("linux_keyboard_tool_unavailable");
    }
    Err("linux_unicode_keyboard_unavailable")
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn xdotool_delay_ms_for_char(ch: char) -> u32 {
    if (ch as u32) > 0xFFFF {
        50
    } else if !ch.is_ascii() {
        30
    } else {
        0
    }
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn xdotool_delay_ms_for_text(text: &str) -> u32 {
    text.chars().map(xdotool_delay_ms_for_char).max().unwrap_or(0)
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn split_xdotool_text_by_delay_tier(text: &str) -> Vec<(String, u32)> {
    let mut out: Vec<(String, u32)> = Vec::new();
    let mut cur = String::new();
    let mut cur_delay: Option<u32> = None;
    for ch in text.chars() {
        let tier = xdotool_delay_ms_for_char(ch);
        match cur_delay {
            None => {
                cur_delay = Some(tier);
                cur.push(ch);
            }
            Some(d) if d == tier => {
                cur.push(ch);
            }
            Some(d) => {
                out.push((std::mem::take(&mut cur), d));
                cur_delay = Some(tier);
                cur.push(ch);
            }
        }
    }
    if let Some(d) = cur_delay {
        if !cur.is_empty() {
            out.push((cur, d));
        }
    }
    out
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn expand_linux_keyboard_segments(
    backend: &LinuxKeyboardBackend,
    segments: Vec<KeyboardTextSegment>,
) -> Vec<KeyboardTextSegment> {
    if !matches!(backend, LinuxKeyboardBackend::Xdotool(_)) {
        return segments;
    }
    let mut out = Vec::new();
    for seg in segments {
        match seg {
            KeyboardTextSegment::Text(chunk) => {
                for (run, _delay) in split_xdotool_text_by_delay_tier(&chunk) {
                    out.push(KeyboardTextSegment::Text(run));
                }
            }
            other => out.push(other),
        }
    }
    out
}

#[cfg(any(target_os = "linux", test))]
pub(super) trait LinuxKeyboardCommandRunner {
    fn run_cmd<'a>(
        &'a mut self,
        prog: PathBuf,
        argv: Vec<String>,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<Output = Result<(bool, String), (&'static str, bool, bool)>>
                + Send
                + 'a,
        >,
    >;

    fn run_cleanup_cmd<'a>(
        &'a mut self,
        prog: PathBuf,
        argv: Vec<String>,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<Output = Result<(bool, String), (&'static str, bool, bool)>>
                + Send
                + 'a,
        >,
    > {
        self.run_cmd(prog, argv, cancel_rx)
    }
}

#[cfg(any(target_os = "linux", test))]
pub(super) async fn execute_linux_keyboard_segments_with<R>(
    backend: &LinuxKeyboardBackend,
    text: &str,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
    runner: &mut R,
) -> DirectInputOutcome
where
    R: LinuxKeyboardCommandRunner + Send,
{
    let mut dispatched_any = false;
    let segments = expand_linux_keyboard_segments(backend, tokenize_keyboard_text_segments(text));
    for seg in segments {
        if cancel_rx.has_changed().unwrap_or(false) {
            return DirectInputOutcome::Fatal {
                error: if dispatched_any {
                    DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string()
                } else {
                    "authority_revoked".to_string()
                },
                timed_out: false,
                cancelled: true,
            };
        }
        if remaining_until(deadline).is_zero() {
            return DirectInputOutcome::Fatal {
                error: if dispatched_any {
                    DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string()
                } else {
                    "deadline_exceeded".to_string()
                },
                timed_out: true,
                cancelled: false,
            };
        }
        let (prog, argv) = build_linux_keyboard_command_args(backend, &seg);
        match runner.run_cmd(prog, argv, cancel_rx).await {
            Ok((true, _)) => {
                dispatched_any = true;
            }
            Ok((false, _)) => {
                return if dispatched_any {
                    DirectInputOutcome::Fatal {
                        error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                        timed_out: false,
                        cancelled: false,
                    }
                } else {
                    DirectInputOutcome::Fallback("linux_keyboard_exit_nonzero".to_string())
                };
            }
            Err((code, timed_out, cancelled)) => {
                let partial = dispatched_any || timed_out || cancelled;
                return if partial {
                    DirectInputOutcome::Fatal {
                        error: if dispatched_any {
                            DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string()
                        } else {
                            code.to_string()
                        },
                        timed_out,
                        cancelled,
                    }
                } else {
                    DirectInputOutcome::Fallback(code.to_string())
                };
            }
        }
    }
    DirectInputOutcome::Completed
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn build_linux_keyboard_command_args(
    backend: &LinuxKeyboardBackend,
    seg: &KeyboardTextSegment,
) -> (PathBuf, Vec<String>) {
    match (backend, seg) {
        (LinuxKeyboardBackend::Xdotool(bin), KeyboardTextSegment::Text(chunk)) => (
            bin.clone(),
            vec![
                "type".to_string(),
                "--clearmodifiers".to_string(),
                "--delay".to_string(),
                xdotool_delay_ms_for_text(chunk).to_string(),
                "--".to_string(),
                chunk.clone(),
            ],
        ),
        (LinuxKeyboardBackend::Xdotool(bin), KeyboardTextSegment::Tab) => (
            bin.clone(),
            vec![
                "key".to_string(),
                "--clearmodifiers".to_string(),
                "Tab".to_string(),
            ],
        ),
        (LinuxKeyboardBackend::Xdotool(bin), KeyboardTextSegment::Return) => (
            bin.clone(),
            vec![
                "key".to_string(),
                "--clearmodifiers".to_string(),
                "Return".to_string(),
            ],
        ),
        (LinuxKeyboardBackend::Wtype(bin), KeyboardTextSegment::Text(chunk)) => (
            bin.clone(),
            vec!["--".to_string(), chunk.clone()],
        ),
        (LinuxKeyboardBackend::Wtype(bin), KeyboardTextSegment::Tab) => (
            bin.clone(),
            vec!["-k".to_string(), "Tab".to_string()],
        ),
        (LinuxKeyboardBackend::Wtype(bin), KeyboardTextSegment::Return) => (
            bin.clone(),
            vec!["-k".to_string(), "Return".to_string()],
        ),
        (LinuxKeyboardBackend::Ydotool(bin), KeyboardTextSegment::Text(chunk)) => (
            bin.clone(),
            vec![
                "type".to_string(),
                "--key-delay".to_string(),
                "0".to_string(),
                "--".to_string(),
                chunk.clone(),
            ],
        ),
        (LinuxKeyboardBackend::Ydotool(bin), KeyboardTextSegment::Tab) => (
            bin.clone(),
            vec!["key".to_string(), "15:1".to_string(), "15:0".to_string()],
        ),
        (LinuxKeyboardBackend::Ydotool(bin), KeyboardTextSegment::Return) => (
            bin.clone(),
            vec!["key".to_string(), "28:1".to_string(), "28:0".to_string()],
        ),
    }
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn linux_locale_is_utf8(val: &str) -> bool {
    let lower = val.trim().to_ascii_lowercase();
    lower.contains("utf-8") || lower.contains("utf8")
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn resolve_linux_utf8_locale_override(
    env: &HashMap<String, String>,
    installed_locales: &[String],
) -> Option<String> {
    let effective = env
        .get("LC_ALL")
        .filter(|s| !s.trim().is_empty())
        .or_else(|| env.get("LC_CTYPE").filter(|s| !s.trim().is_empty()))
        .or_else(|| env.get("LANG").filter(|s| !s.trim().is_empty()))
        .map(|s| s.as_str())
        .unwrap_or("");
    if linux_locale_is_utf8(effective) {
        return None;
    }
    let preferred = ["c.utf-8", "c.utf8", "en_us.utf-8", "en_us.utf8", "zh_cn.utf-8", "zh_cn.utf8"];
    for target in preferred {
        if let Some(found) = installed_locales
            .iter()
            .find(|l| l.trim().eq_ignore_ascii_case(target))
        {
            return Some(found.trim().to_string());
        }
    }
    installed_locales
        .iter()
        .find(|l| linux_locale_is_utf8(l))
        .map(|s| s.trim().to_string())
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn xdotool_escape_regex(raw: &str) -> String {
    let mut escaped = String::with_capacity(raw.len() + 4);
    for ch in raw.chars() {
        if matches!(
            ch,
            '\\' | '.' | '^' | '$' | '*' | '+' | '?' | '(' | ')' | '[' | ']' | '{' | '}' | '|'
        ) {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn parse_xdotool_window_geometry_shell(text: &str) -> Option<WindowBoundsEntry> {
    let mut x: Option<f64> = None;
    let mut y: Option<f64> = None;
    let mut width: Option<f64> = None;
    let mut height: Option<f64> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(v) = trimmed.strip_prefix("X=") {
            x = v.trim().parse::<f64>().ok();
        } else if let Some(v) = trimmed.strip_prefix("Y=") {
            y = v.trim().parse::<f64>().ok();
        } else if let Some(v) = trimmed.strip_prefix("WIDTH=") {
            width = v.trim().parse::<f64>().ok();
        } else if let Some(v) = trimmed.strip_prefix("HEIGHT=") {
            height = v.trim().parse::<f64>().ok();
        }
    }
    match (x, y, width, height) {
        (Some(x), Some(y), Some(width), Some(height))
            if x.is_finite() && y.is_finite() && width > 0.0 && height > 0.0 =>
        {
            Some(WindowBoundsEntry {
                layer: 0,
                pid: 0,
                owner_name: String::new(),
                x,
                y,
                width,
                height,
                alpha: 1.0,
            })
        }
        _ => None,
    }
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn parse_x11_client_list_stacking(text: &str) -> Vec<i64> {
    let raw = text.split_once('#').map(|(_, r)| r).unwrap_or(text);
    let mut out = Vec::new();
    for tok in raw.split(|c: char| c.is_whitespace() || c == ',') {
        let trimmed = tok.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed = if let Some(hex) = trimmed.strip_prefix("0x").or_else(|| trimmed.strip_prefix("0X")) {
            i64::from_str_radix(hex, 16).ok()
        } else {
            trimmed.parse::<i64>().ok()
        };
        if let Some(id) = parsed.filter(|&v| v > 0) {
            out.push(id);
        }
    }
    out
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn check_x11_window_occlusion(
    stacking_bottom_to_top: &[i64],
    target_wid: i64,
    bounds_by_wid: &HashMap<i64, WindowBoundsEntry>,
    screen_x: f64,
    screen_y: f64,
) -> Result<(), &'static str> {
    let Some(pos) = stacking_bottom_to_top.iter().position(|&id| id == target_wid) else {
        return Err("window_not_in_stacking");
    };
    for &above_id in &stacking_bottom_to_top[pos + 1..] {
        let Some(b) = bounds_by_wid
            .get(&above_id)
            .filter(|b| b.width.is_finite() && b.height.is_finite() && b.width > 0.0 && b.height > 0.0)
        else {
            return Err("linux_occlusion_unverified");
        };
        if screen_x >= b.x
            && screen_x <= b.x + b.width
            && screen_y >= b.y
            && screen_y <= b.y + b.height
        {
            return Err("window_occluded");
        }
    }
    Ok(())
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn build_linux_smooth_mousemove_steps(
    start_x: f64,
    start_y: f64,
    target_x: f64,
    target_y: f64,
    steps: usize,
) -> Vec<(i64, i64)> {
    let count = steps.clamp(2, 20);
    let mut out = Vec::with_capacity(count);
    for i in 1..=count {
        let t = (i as f64) / (count as f64);
        out.push((
            (start_x + (target_x - start_x) * t).round() as i64,
            (start_y + (target_y - start_y) * t).round() as i64,
        ));
    }
    out
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn parse_xdotool_mouselocation_with_window_shell(text: &str) -> Option<(f64, f64, Option<i64>)> {
    let mut x: Option<f64> = None;
    let mut y: Option<f64> = None;
    let mut wid: Option<i64> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(v) = trimmed.strip_prefix("X=") {
            x = v.trim().parse::<f64>().ok();
        } else if let Some(v) = trimmed.strip_prefix("Y=") {
            y = v.trim().parse::<f64>().ok();
        } else if let Some(v) = trimmed.strip_prefix("WINDOW=") {
            wid = v.trim().parse::<i64>().ok().filter(|&n| n > 0);
        }
    }
    match (x, y) {
        (Some(x), Some(y)) if x.is_finite() && y.is_finite() => Some((x, y, wid)),
        _ => None,
    }
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn parse_xwininfo_tree_window_ids(text: &str) -> HashSet<i64> {
    let mut out = HashSet::new();
    let mut in_children = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("Root window id:") || trimmed.starts_with("Parent window id:") {
            continue;
        }
        if trimmed.starts_with("xwininfo: Window id:") {
            if let Some(rest) = trimmed.strip_prefix("xwininfo: Window id:") {
                if let Some(tok) = rest.split_whitespace().next() {
                    if let Some(hex) = tok.strip_prefix("0x").or_else(|| tok.strip_prefix("0X")) {
                        if let Ok(id) = i64::from_str_radix(hex, 16) {
                            if id > 0 {
                                out.insert(id);
                            }
                        }
                    }
                }
            }
            continue;
        }
        if trimmed.ends_with("child:") || trimmed.ends_with("children:") {
            in_children = true;
            continue;
        }
        if in_children {
            if let Some(tok) = trimmed.split_whitespace().next() {
                if let Some(hex) = tok.strip_prefix("0x").or_else(|| tok.strip_prefix("0X")) {
                    if !hex.is_empty() && hex.len() <= 16 {
                        if let Ok(id) = i64::from_str_radix(hex, 16) {
                            if id > 0 {
                                out.insert(id);
                            }
                        }
                    }
                }
            }
        }
    }
    out
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn check_linux_no_coord_hit_window_fallback(
    target_wid: i64,
    hit_wid: Option<i64>,
    target_bounds: Option<&WindowBoundsEntry>,
    cur_x: f64,
    cur_y: f64,
    target_tree_ids: Option<&HashSet<i64>>,
) -> Result<(), &'static str> {
    let Some(tb) = target_bounds
        .filter(|b| b.width.is_finite() && b.height.is_finite() && b.width > 0.0 && b.height > 0.0)
    else {
        return Err("linux_occlusion_unverified");
    };
    if cur_x < tb.x || cur_y < tb.y || cur_x > tb.x + tb.width || cur_y > tb.y + tb.height {
        return Err("coords_out_of_window");
    }
    let Some(hit) = hit_wid.filter(|&w| w > 0) else {
        return Err("linux_occlusion_unverified");
    };
    if hit == target_wid {
        return Ok(());
    }
    if target_tree_ids.is_some_and(|set| set.contains(&hit)) {
        return Ok(());
    }
    Err("window_occluded")
}

#[cfg(any(target_os = "linux", test))]
#[cfg_attr(all(test, not(target_os = "linux")), allow(dead_code))]
pub(super) fn parse_xdotool_mouselocation_shell(text: &str) -> Option<(f64, f64)> {
    parse_xdotool_mouselocation_with_window_shell(text).map(|(x, y, _)| (x, y))
}

