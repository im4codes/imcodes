#[cfg_attr(not(any(target_os = "linux", test)), allow(unused_imports))]
use super::*;

#[cfg(any(target_os = "linux", test))]
pub(super) fn xdotool_button_num(button: CoordinateClickButton) -> &'static str {
    match button {
        CoordinateClickButton::Left => "1",
        CoordinateClickButton::Middle => "2",
        CoordinateClickButton::Right => "3",
    }
}

#[cfg(any(target_os = "linux", test))]
pub(super) const XDOTOOL_GEOM_BATCH_CHUNK_SIZE: usize = 32;

#[cfg(any(target_os = "linux", test))]
pub(super) fn build_xdotool_batch_geometry_chunks(wids: &[i64], chunk_size: usize) -> Vec<Vec<i64>> {
    let eff = chunk_size.max(1);
    wids.chunks(eff).map(|c| c.to_vec()).collect()
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn missing_geometry_window_ids(
    requested: &[i64],
    bounds_map: &HashMap<i64, WindowBoundsEntry>,
) -> Vec<i64> {
    requested
        .iter()
        .copied()
        .filter(|id| !bounds_map.contains_key(id))
        .collect()
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn is_linux_definitely_not_spawned(
    res: &Result<(bool, String), (&'static str, bool, bool)>,
) -> bool {
    matches!(
        res,
        Err(("linux_desktop_tool_spawn_failed", false, false))
            | Err(("authority_revoked_before_spawn", false, true))
            | Err(("deadline_exceeded_before_spawn", true, false))
    )
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn classify_linux_mutating_cmd_result(
    res: Result<(bool, String), (&'static str, bool, bool)>,
    dispatched_any: bool,
) -> DirectInputOutcome {
    match res {
        Ok((true, _)) => DirectInputOutcome::Completed,
        Ok((false, _)) => DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: false,
        },
        Err((code, timed_out, cancelled)) => {
            if !dispatched_any {
                if !timed_out && !cancelled && code == "linux_desktop_tool_spawn_failed" {
                    return DirectInputOutcome::Fallback(code.to_string());
                }
                if code == "authority_revoked_before_spawn" {
                    return DirectInputOutcome::Fatal {
                        error: "authority_revoked".to_string(),
                        timed_out: false,
                        cancelled: true,
                    };
                }
                if code == "deadline_exceeded_before_spawn" {
                    return DirectInputOutcome::Fatal {
                        error: "deadline_exceeded".to_string(),
                        timed_out: true,
                        cancelled: false,
                    };
                }
            }
            DirectInputOutcome::Fatal {
                error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                timed_out,
                cancelled,
            }
        }
    }
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn check_linux_no_coord_target_cursor(
    stacking_bottom_to_top: &[i64],
    target_wid: i64,
    bounds_by_wid: &HashMap<i64, WindowBoundsEntry>,
    cur_x: f64,
    cur_y: f64,
) -> Result<(), &'static str> {
    let Some(tb) = bounds_by_wid
        .get(&target_wid)
        .filter(|b| b.width.is_finite() && b.height.is_finite() && b.width > 0.0 && b.height > 0.0)
    else {
        return Err("linux_occlusion_unverified");
    };
    if cur_x < tb.x || cur_y < tb.y || cur_x > tb.x + tb.width || cur_y > tb.y + tb.height {
        return Err("coords_out_of_window");
    }
    check_x11_window_occlusion(stacking_bottom_to_top, target_wid, bounds_by_wid, cur_x, cur_y)
}

#[cfg(any(target_os = "linux", test))]
pub(super) async fn read_bounded_stdout_and_wait(
    child: &mut tokio::process::Child,
    max_bytes: usize,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<(std::process::ExitStatus, Vec<u8>, bool), (&'static str, bool, bool)> {
    use tokio::io::AsyncReadExt;
    let mut stdout = child.stdout.take();
    let reader_task = tokio::spawn(async move {
        let mut kept = Vec::new();
        let mut overflowed = false;
        if let Some(ref mut out) = stdout {
            let mut chunk = [0u8; 4096];
            loop {
                match out.read(&mut chunk).await {
                    Ok(0) => break,
                    Ok(n) => {
                        if kept.len() < max_bytes {
                            let take = (max_bytes - kept.len()).min(n);
                            kept.extend_from_slice(&chunk[..take]);
                            if take < n {
                                overflowed = true;
                            }
                        } else {
                            overflowed = true;
                        }
                    }
                    Err(_) => break,
                }
            }
        }
        (kept, overflowed)
    });
    let mut reader_task = reader_task;
    let status = tokio::select! {
        _ = wait_cancel_changed(cancel_rx) => {
            let _ = child.kill().await;
            reader_task.abort();
            return Err(("authority_revoked", false, true));
        }
        res = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), child.wait()) => match res {
            Ok(Ok(st)) => st,
            Ok(Err(_)) => {
                reader_task.abort();
                return Err(("linux_desktop_tool_wait_failed", false, false));
            }
            Err(_) => {
                let _ = child.kill().await;
                reader_task.abort();
                return Err(("deadline_exceeded", true, false));
            }
        }
    };
    let (buf, overflowed) = match tokio::time::timeout_at(
        tokio::time::Instant::from_std(deadline.max(Instant::now() + Duration::from_millis(250))),
        &mut reader_task,
    )
    .await
    {
        Ok(Ok(v)) => v,
        _ => (Vec::new(), true),
    };
    Ok((status, buf, overflowed))
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn build_xdotool_batch_geometry_args(wids: &[i64]) -> Vec<String> {
    let mut args = Vec::with_capacity(wids.len() * 3);
    for &wid in wids {
        args.push("getwindowgeometry".to_string());
        args.push("--shell".to_string());
        args.push(wid.to_string());
    }
    args
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn parse_xdotool_multi_window_geometry_shell(text: &str) -> HashMap<i64, WindowBoundsEntry> {
    let mut out = HashMap::new();
    let mut cur_wid: Option<i64> = None;
    let mut cur_lines = String::new();
    let flush = |wid: Option<i64>, buf: &str, map: &mut HashMap<i64, WindowBoundsEntry>| {
        if let Some(id) = wid.filter(|&v| v > 0) {
            if let Some(b) = parse_xdotool_window_geometry_shell(buf) {
                map.insert(id, b);
            }
        }
    };
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(raw_id) = trimmed.strip_prefix("WINDOW=") {
            flush(cur_wid, &cur_lines, &mut out);
            cur_wid = raw_id.trim().parse::<i64>().ok();
            cur_lines.clear();
        } else if !trimmed.is_empty() {
            cur_lines.push_str(trimmed);
            cur_lines.push('\n');
        }
    }
    flush(cur_wid, &cur_lines, &mut out);
    out
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn linux_key_to_x11_keysym(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.len() == 1 {
        let ch = trimmed.chars().next()?;
        if ch.is_ascii_alphanumeric() {
            return Some(ch.to_string());
        }
        let sym = match ch {
            ' ' => "space",
            '-' => "minus",
            '=' => "equal",
            '+' => "plus",
            '_' => "underscore",
            '[' => "bracketleft",
            ']' => "bracketright",
            '{' => "braceleft",
            '}' => "braceright",
            '\\' => "backslash",
            '|' => "bar",
            ';' => "semicolon",
            ':' => "colon",
            '\'' => "apostrophe",
            '"' => "quotedbl",
            ',' => "comma",
            '<' => "less",
            '.' => "period",
            '>' => "greater",
            '/' => "slash",
            '?' => "question",
            '`' => "grave",
            '~' => "asciitilde",
            '!' => "exclam",
            '@' => "at",
            '#' => "numbersign",
            '$' => "dollar",
            '%' => "percent",
            '^' => "asciicircum",
            '&' => "ampersand",
            '*' => "asterisk",
            '(' => "parenleft",
            ')' => "parenright",
            _ => return None,
        };
        return Some(sym.to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    let mapped = match lower.as_str() {
        "enter" | "return" => "Return",
        "esc" | "escape" => "Escape",
        "tab" => "Tab",
        "space" | "spacebar" => "space",
        "backspace" | "back" => "BackSpace",
        "del" | "delete" => "Delete",
        "ins" | "insert" => "Insert",
        "home" => "Home",
        "end" => "End",
        "pageup" | "page_up" | "pgup" | "prior" => "Prior",
        "pagedown" | "page_down" | "pgdn" | "next" => "Next",
        "left" | "arrowleft" => "Left",
        "up" | "arrowup" => "Up",
        "right" | "arrowright" => "Right",
        "down" | "arrowdown" => "Down",
        "capslock" | "caps_lock" => "Caps_Lock",
        "numlock" | "num_lock" => "Num_Lock",
        "scrolllock" | "scroll_lock" => "Scroll_Lock",
        "printscreen" | "print" | "sysrq" => "Print",
        "pause" => "Pause",
        "menu" | "apps" => "Menu",
        "ctrl" | "control" | "lctrl" | "control_l" | "controlleft" => "Control_L",
        "rctrl" | "control_r" | "controlright" => "Control_R",
        "shift" | "lshift" | "shift_l" | "shiftleft" => "Shift_L",
        "rshift" | "shift_r" | "shiftright" => "Shift_R",
        "alt" | "lalt" | "alt_l" | "altleft" | "option" => "Alt_L",
        "ralt" | "alt_r" | "altright" => "Alt_R",
        "win" | "lwin" | "super" | "super_l" | "meta" | "metaleft" | "cmd" | "command" => "Super_L",
        "rwin" | "super_r" | "metaright" => "Super_R",
        "minus" => "minus",
        "equal" | "equals" => "equal",
        "plus" => "plus",
        "comma" => "comma",
        "period" => "period",
        "slash" => "slash",
        "backslash" => "backslash",
        "semicolon" => "semicolon",
        "apostrophe" | "quote" => "apostrophe",
        "bracketleft" => "bracketleft",
        "bracketright" => "bracketright",
        "grave" => "grave",
        _ => {
            if let Some(rest) = lower.strip_prefix('f') {
                if let Ok(n) = rest.parse::<u8>() {
                    if (1..=24).contains(&n) {
                        return Some(format!("F{n}"));
                    }
                }
            }
            return None;
        }
    };
    Some(mapped.to_string())
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn linux_resolve_keysym_combo(keys: &[String]) -> Result<Vec<String>, &'static str> {
    if keys.is_empty() {
        return Err("linux_unsupported_key");
    }
    let mut syms = Vec::with_capacity(keys.len());
    for k in keys {
        let Some(sym) = linux_key_to_x11_keysym(k) else {
            return Err("linux_unsupported_key");
        };
        syms.push(sym);
    }
    Ok(syms)
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn linux_xdotool_key_combo_args(keysyms: &[String]) -> Vec<String> {
    vec![
        "key".to_string(),
        "--clearmodifiers".to_string(),
        keysyms.join("+"),
    ]
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn linux_xdotool_keydown_args(keysyms: &[String]) -> Vec<String> {
    let mut args = Vec::with_capacity(keysyms.len() * 3);
    for (idx, sym) in keysyms.iter().enumerate() {
        args.push("keydown".to_string());
        if idx == 0 {
            args.push("--clearmodifiers".to_string());
        }
        args.push(sym.clone());
    }
    args
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn linux_xdotool_keyup_args(keysyms: &[String]) -> Vec<String> {
    let mut args = Vec::with_capacity(keysyms.len() * 2);
    for sym in keysyms.iter().rev() {
        args.push("keyup".to_string());
        args.push(sym.clone());
    }
    args
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn linux_xdotool_move_args(abs_x: i64, abs_y: i64) -> Vec<String> {
    vec![
        "mousemove".to_string(),
        "--sync".to_string(),
        abs_x.to_string(),
        abs_y.to_string(),
    ]
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn linux_xdotool_mouse_button_state_args(
    pos: Option<(i64, i64)>,
    button: CoordinateClickButton,
    is_down: bool,
) -> Vec<String> {
    let mut args = Vec::new();
    if let Some((x, y)) = pos {
        args.push("mousemove".to_string());
        args.push("--sync".to_string());
        args.push(x.to_string());
        args.push(y.to_string());
    }
    if is_down {
        args.push("mousedown".to_string());
        args.push("--clearmodifiers".to_string());
    } else {
        args.push("mouseup".to_string());
    }
    args.push(xdotool_button_num(button).to_string());
    args
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn linux_xdotool_scroll_args(
    pos: Option<(i64, i64)>,
    delta_x: i32,
    delta_y: i32,
) -> Vec<String> {
    let mut args = Vec::new();
    if let Some((x, y)) = pos {
        args.push("mousemove".to_string());
        args.push("--sync".to_string());
        args.push(x.to_string());
        args.push(y.to_string());
    }
    let push_wheel = |out: &mut Vec<String>, btn: &str, count: i32| {
        if count <= 0 {
            return;
        }
        out.push("click".to_string());
        out.push("--clearmodifiers".to_string());
        if count > 1 {
            out.push("--repeat".to_string());
            out.push(count.min(100).to_string());
            out.push("--delay".to_string());
            out.push("0".to_string());
        }
        out.push(btn.to_string());
    };
    if delta_y > 0 {
        push_wheel(&mut args, "4", delta_y);
    } else if delta_y < 0 {
        push_wheel(&mut args, "5", delta_y.saturating_abs());
    }
    if delta_x > 0 {
        push_wheel(&mut args, "7", delta_x);
    } else if delta_x < 0 {
        push_wheel(&mut args, "6", delta_x.saturating_abs());
    }
    args
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn linux_xdotool_drag_args(
    sx: i64,
    sy: i64,
    ex: i64,
    ey: i64,
    button: CoordinateClickButton,
) -> Vec<String> {
    let btn = xdotool_button_num(button);
    vec![
        "mousemove".to_string(),
        "--sync".to_string(),
        sx.to_string(),
        sy.to_string(),
        "mousedown".to_string(),
        "--clearmodifiers".to_string(),
        btn.to_string(),
        "mousemove".to_string(),
        "--sync".to_string(),
        ex.to_string(),
        ey.to_string(),
        "mouseup".to_string(),
        btn.to_string(),
    ]
}

#[cfg(any(target_os = "linux", test))]
pub(super) fn linux_xdotool_click_args(
    abs_x: i64,
    abs_y: i64,
    button: CoordinateClickButton,
    clicks: u32,
) -> Vec<String> {
    let btn = xdotool_button_num(button);
    let mut args = vec![
        "mousemove".to_string(),
        "--sync".to_string(),
        abs_x.to_string(),
        abs_y.to_string(),
        "click".to_string(),
        "--clearmodifiers".to_string(),
    ];
    if clicks > 1 {
        args.push("--repeat".to_string());
        args.push(clicks.clamp(1, 3).to_string());
        args.push("--delay".to_string());
        args.push("0".to_string());
    }
    args.push(btn.to_string());
    args
}

#[cfg(all(target_os = "linux", not(test)))]
pub(super) async fn query_linux_installed_locales(
    ctx: &LinuxDesktopContext,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<Vec<String>, DirectInputOutcome> {
    let locale_bin = find_in_path_env(ctx.env.get("PATH").map(|s| s.as_str()), "locale")
        .unwrap_or_else(|| PathBuf::from("/usr/bin/locale"));
    let drop_user = ctx.user.as_ref().map(|u| (u.uid, u.gid));
    let mut cmd = tokio::process::Command::new(&locale_bin);
    cmd.arg("-a")
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    for (k, v) in &ctx.env {
        cmd.env(k, v);
    }
    apply_unix_pgid_and_drop(&mut cmd, drop_user);
    if cancel_rx.has_changed().unwrap_or(false) {
        return Err(DirectInputOutcome::Fatal {
            error: "authority_revoked".to_string(),
            timed_out: false,
            cancelled: true,
        });
    }
    if remaining_until(deadline).is_zero() {
        return Err(DirectInputOutcome::Fatal {
            error: "deadline_exceeded".to_string(),
            timed_out: true,
            cancelled: false,
        });
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return Err(DirectInputOutcome::Fallback("linux_locale_spawn_failed".to_string())),
    };
    let mut stdout = child.stdout.take();
    let status = tokio::select! {
        _ = wait_cancel_changed(cancel_rx) => {
            let _ = child.kill().await;
            return Err(DirectInputOutcome::Fatal {
                error: "authority_revoked".to_string(),
                timed_out: false,
                cancelled: true,
            });
        }
        res = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), child.wait()) => match res {
            Ok(Ok(st)) => st,
            Ok(Err(_)) => return Err(DirectInputOutcome::Fallback("linux_locale_wait_failed".to_string())),
            Err(_) => {
                let _ = child.kill().await;
                return Err(DirectInputOutcome::Fatal {
                    error: "deadline_exceeded".to_string(),
                    timed_out: true,
                    cancelled: false,
                });
            }
        }
    };
    if !status.success() {
        return Ok(Vec::new());
    }
    let mut buf = Vec::new();
    if let Some(ref mut out) = stdout {
        use tokio::io::AsyncReadExt;
        let _ = out.take(64 * 1024).read_to_end(&mut buf).await;
    }
    Ok(String::from_utf8_lossy(&buf)
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect())
}

#[cfg(all(target_os = "linux", not(test)))]
pub(super) async fn run_linux_desktop_cmd_output_bounded(
    ctx: &LinuxDesktopContext,
    prog: &Path,
    argv: &[String],
    utf8_override: Option<&str>,
    max_bytes: usize,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<(bool, String, bool), (&'static str, bool, bool)> {
    let drop_user = ctx.user.as_ref().map(|u| (u.uid, u.gid));
    let mut cmd = tokio::process::Command::new(prog);
    cmd.args(argv)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    for (k, v) in &ctx.env {
        cmd.env(k, v);
    }
    if let Some(loc) = utf8_override {
        cmd.env("LC_ALL", loc);
        cmd.env("LC_CTYPE", loc);
    }
    if let Some(ref u) = ctx.user {
        if Path::new(&u.home).is_dir() {
            cmd.current_dir(&u.home);
        }
    }
    apply_unix_pgid_and_drop(&mut cmd, drop_user);
    if cancel_rx.has_changed().unwrap_or(false) {
        return Err(("authority_revoked_before_spawn", false, true));
    }
    if remaining_until(deadline).is_zero() {
        return Err(("deadline_exceeded_before_spawn", true, false));
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return Err(("linux_desktop_tool_spawn_failed", false, false)),
    };
    let (status, buf, overflowed) =
        read_bounded_stdout_and_wait(&mut child, max_bytes, deadline, cancel_rx).await?;
    Ok((
        status.success(),
        String::from_utf8_lossy(&buf).to_string(),
        overflowed,
    ))
}

#[cfg(all(target_os = "linux", not(test)))]
pub(super) async fn run_linux_desktop_cmd_output(
    ctx: &LinuxDesktopContext,
    prog: &Path,
    argv: &[String],
    utf8_override: Option<&str>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<(bool, String), (&'static str, bool, bool)> {
    let (ok, out, _overflowed) = run_linux_desktop_cmd_output_bounded(
        ctx,
        prog,
        argv,
        utf8_override,
        16 * 1024,
        deadline,
        cancel_rx,
    )
    .await?;
    Ok((ok, out))
}

#[cfg(all(target_os = "linux", not(test)))]
pub(super) struct LiveLinuxKeyboardRunner<'a> {
    pub(super) ctx: &'a LinuxDesktopContext,
    pub(super) utf8_override: Option<&'a str>,
    pub(super) deadline: Instant,
}

#[cfg(all(target_os = "linux", not(test)))]
impl<'a> LinuxKeyboardCommandRunner for LiveLinuxKeyboardRunner<'a> {
    fn run_cmd<'b>(
        &'b mut self,
        prog: PathBuf,
        argv: Vec<String>,
        cancel_rx: &'b mut watch::Receiver<u64>,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<Output = Result<(bool, String), (&'static str, bool, bool)>>
                + Send
                + 'b,
        >,
    > {
        Box::pin(async move {
            run_linux_desktop_cmd_output(
                self.ctx,
                &prog,
                &argv,
                self.utf8_override,
                self.deadline,
                cancel_rx,
            )
            .await
        })
    }

    fn run_cleanup_cmd<'b>(
        &'b mut self,
        prog: PathBuf,
        argv: Vec<String>,
        cancel_rx: &'b mut watch::Receiver<u64>,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<Output = Result<(bool, String), (&'static str, bool, bool)>>
                + Send
                + 'b,
        >,
    > {
        Box::pin(async move {
            let cleanup_deadline = self
                .deadline
                .max(Instant::now() + Duration::from_secs(2));
            run_linux_desktop_cmd_output(
                self.ctx,
                &prog,
                &argv,
                self.utf8_override,
                cleanup_deadline,
                cancel_rx,
            )
            .await
        })
    }
}

#[cfg(all(target_os = "linux", not(test)))]
pub(super) async fn run_direct_linux_type_text(
    text: &str,
    bound_user: Option<&str>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> DirectInputOutcome {
    let ctx = match resolve_linux_desktop_context(true, false, bound_user).await {
        Ok(c) => c,
        Err(e) => return DirectInputOutcome::Fallback(e.to_string()),
    };
    let path_var = ctx.env.get("PATH").map(|s| s.as_str());
    let backend = match select_linux_keyboard_backend_with(&ctx.env, text, |name| {
        find_in_path_env(path_var, name)
    }) {
        Ok(b) => b,
        Err(e) => return DirectInputOutcome::Fallback(e.to_string()),
    };
    let mut utf8_override: Option<String> = None;
    if !text.is_ascii() {
        let effective = ctx
            .env
            .get("LC_ALL")
            .filter(|s| !s.trim().is_empty())
            .or_else(|| ctx.env.get("LC_CTYPE").filter(|s| !s.trim().is_empty()))
            .or_else(|| ctx.env.get("LANG").filter(|s| !s.trim().is_empty()))
            .map(|s| s.as_str())
            .unwrap_or("");
        if !linux_locale_is_utf8(effective) {
            let installed = match query_linux_installed_locales(&ctx, deadline, cancel_rx).await {
                Ok(i) => i,
                Err(outcome) => return outcome,
            };
            let Some(loc) = resolve_linux_utf8_locale_override(&ctx.env, &installed) else {
                return DirectInputOutcome::Fallback("linux_non_utf8_locale_fallback".to_string());
            };
            utf8_override = Some(loc);
        }
    }
    let mut runner = LiveLinuxKeyboardRunner {
        ctx: &ctx,
        utf8_override: utf8_override.as_deref(),
        deadline,
    };
    execute_linux_keyboard_segments_with(&backend, text, deadline, cancel_rx, &mut runner).await
}

#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn select_linux_x11_window_id_from_candidates(
    ids: &[String],
    active_win_id: Option<&str>,
    stacking: &[i64],
) -> Option<String> {
    if ids.is_empty() {
        return None;
    }
    if ids.len() == 1 {
        return Some(ids[0].clone());
    }
    if let Some(active) = active_win_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(hit) = ids.iter().find(|id| id.as_str() == active) {
            return Some(hit.clone());
        }
    }
    // _NET_CLIENT_LIST_STACKING is ordered bottom-to-top; pick the topmost matching window.
    for &wid_num in stacking.iter().rev() {
        let wid_str = wid_num.to_string();
        if let Some(hit) = ids.iter().find(|id| id.as_str() == wid_str) {
            return Some(hit.clone());
        }
    }
    None
}

#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn classify_linux_x11_precheck_error(code: &str) -> DirectInputOutcome {
    match code.trim() {
        "window_occluded"
        | "coords_out_of_window"
        | "linux_window_activate_failed"
        | "linux_occlusion_unverified"
        | "invalid_coordinates"
        | "invalid_drag_coordinates" => DirectInputOutcome::Fatal {
            error: code.to_string(),
            timed_out: false,
            cancelled: false,
        },
        _ => DirectInputOutcome::Fallback(code.to_string()),
    }
}

#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn parse_linux_fast_extra_input_or_outcome(
    tool: &str,
    args: &Map<String, Value>,
    coords_are_screen: bool,
) -> Result<FastExtraInputOp, DirectInputOutcome> {
    parse_fast_extra_input_args(tool, args, coords_are_screen)
        .map_err(classify_linux_x11_precheck_error)
}

#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn check_linux_x11_occlusion_or_missing_stacking(
    stacking: &[i64],
    target_num: i64,
    target_pos: Option<usize>,
    bounds_map: &HashMap<i64, WindowBoundsEntry>,
    abs_x: f64,
    abs_y: f64,
    hit_wid: Option<i64>,
    check_bounds: bool,
    tree_ids: Option<&HashSet<i64>>,
) -> Result<(), DirectInputOutcome> {
    if target_pos.is_some() {
        let res = if check_bounds {
            check_linux_no_coord_target_cursor(stacking, target_num, bounds_map, abs_x, abs_y)
        } else {
            check_x11_window_occlusion(stacking, target_num, bounds_map, abs_x, abs_y)
        };
        return res.map_err(classify_linux_x11_precheck_error);
    }
    if check_bounds {
        return check_linux_no_coord_hit_window_fallback(
            target_num,
            hit_wid,
            bounds_map.get(&target_num),
            abs_x,
            abs_y,
            tree_ids,
        )
        .map_err(classify_linux_x11_precheck_error);
    }
    // Coordinate operations without a valid stacking entry cannot safely verify occlusion
    // at (abs_x, abs_y) via getactivewindow alone (an unfocused topmost window can still
    // occlude the target point). Fail closed instead of dispatching natively or via OCU.
    Err(classify_linux_x11_precheck_error(
        "linux_occlusion_unverified",
    ))
}

#[cfg(any(target_os = "linux", test))]
pub(super) const LINUX_PROC_MATCH_MAX_PIDS: usize = 16;

#[cfg(any(target_os = "linux", test))]
pub(super) const LINUX_PROC_SCAN_MAX_ENTRIES: usize = 4096;

#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn linux_proc_comm_matches_app(comm: &str, app: &str) -> bool {
    let trimmed_app = app.trim();
    if trimmed_app.is_empty()
        || trimmed_app.contains('/')
        || trimmed_app.contains('\\')
        || trimmed_app.contains('\0')
    {
        return false;
    }
    let trimmed_comm = comm.trim();
    if trimmed_comm.is_empty() {
        return false;
    }
    trimmed_comm.eq_ignore_ascii_case(trimmed_app)
        || trimmed_comm.eq_ignore_ascii_case(&format!("{trimmed_app}.bin"))
}

#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn dedup_linux_x11_window_ids<I>(raw_ids: I) -> Vec<String>
where
    I: IntoIterator<Item = String>,
{
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in raw_ids {
        let trimmed = raw.trim();
        if !trimmed.is_empty()
            && trimmed.chars().all(|c| c.is_ascii_digit())
            && seen.insert(trimmed.to_string())
        {
            out.push(trimmed.to_string());
        }
    }
    out
}

#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn collect_matching_linux_pids_from_proc<FCancel>(
    proc_root: &Path,
    app: &str,
    expected_uid: Option<u32>,
    max_pids: usize,
    max_entries: usize,
    deadline: Option<Instant>,
    mut is_cancelled: FCancel,
) -> Result<Vec<u32>, DirectInputOutcome>
where
    FCancel: FnMut() -> bool,
{
    let check_abort = |cancelled: bool, dl: Option<Instant>| -> Result<(), DirectInputOutcome> {
        if cancelled {
            return Err(DirectInputOutcome::Fatal {
                error: "authority_revoked".to_string(),
                timed_out: false,
                cancelled: true,
            });
        }
        if let Some(d) = dl {
            if remaining_until(d).is_zero() {
                return Err(DirectInputOutcome::Fatal {
                    error: "deadline_exceeded".to_string(),
                    timed_out: true,
                    cancelled: false,
                });
            }
        }
        Ok(())
    };
    check_abort(is_cancelled(), deadline)?;
    if max_pids == 0 || max_entries == 0 {
        return Ok(Vec::new());
    }
    let trimmed_app = app.trim();
    if trimmed_app.is_empty()
        || trimmed_app.contains('/')
        || trimmed_app.contains('\\')
        || trimmed_app.contains('\0')
    {
        return Ok(Vec::new());
    }
    let Ok(entries) = std::fs::read_dir(proc_root) else {
        check_abort(is_cancelled(), deadline)?;
        return Ok(Vec::new());
    };
    let mut matched = Vec::new();
    let mut scanned = 0usize;
    for entry in entries.flatten() {
        check_abort(is_cancelled(), deadline)?;
        if scanned >= max_entries || matched.len() >= max_pids {
            break;
        }
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.is_empty() || !name_str.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        let Ok(pid) = name_str.parse::<u32>() else {
            continue;
        };
        scanned += 1;
        let pid_path = entry.path();
        if let Some(uid) = expected_uid {
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                let Ok(meta) = std::fs::metadata(&pid_path) else {
                    continue;
                };
                if meta.uid() != uid {
                    continue;
                }
            }
            #[cfg(not(unix))]
            {
                let _ = uid;
            }
        }
        let Ok(comm) = std::fs::read_to_string(pid_path.join("comm")) else {
            continue;
        };
        if linux_proc_comm_matches_app(&comm, trimmed_app) {
            matched.push(pid);
        }
    }
    // Always re-check cancel/deadline before returning, even when matched is empty.
    check_abort(is_cancelled(), deadline)?;
    Ok(matched)
}

#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn check_linux_x11_abort(
    deadline: Instant,
    cancel_rx: &watch::Receiver<u64>,
) -> Result<(), DirectInputOutcome> {
    if cancel_rx.has_changed().unwrap_or(false) {
        return Err(DirectInputOutcome::Fatal {
            error: "authority_revoked".to_string(),
            timed_out: false,
            cancelled: true,
        });
    }
    if remaining_until(deadline).is_zero() {
        return Err(DirectInputOutcome::Fatal {
            error: "deadline_exceeded".to_string(),
            timed_out: true,
            cancelled: false,
        });
    }
    Ok(())
}

#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) trait LinuxX11WindowOps {
    async fn search_flag(
        &mut self,
        flag: &str,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Vec<String>, DirectInputOutcome>;

    async fn query_active(
        &mut self,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Option<String>, DirectInputOutcome>;

    async fn query_stacking(
        &mut self,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Vec<i64>, DirectInputOutcome>;

    fn scan_pids(
        &mut self,
        app: &str,
        deadline: Instant,
        cancel_rx: &watch::Receiver<u64>,
    ) -> Result<Vec<u32>, DirectInputOutcome>;

    async fn search_pid(
        &mut self,
        pid: u32,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Vec<String>, DirectInputOutcome>;
}

#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) async fn resolve_linux_x11_window_from_candidates_with<O: LinuxX11WindowOps>(
    ids: &[String],
    cached_active: &mut Option<Option<String>>,
    cached_stacking: &mut Option<Vec<i64>>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
    ops: &mut O,
) -> Result<Option<String>, DirectInputOutcome> {
    if ids.len() == 1 {
        return Ok(Some(ids[0].clone()));
    }
    if ids.is_empty() {
        return Ok(None);
    }
    if cached_active.is_none() {
        let active = ops.query_active(deadline, cancel_rx).await?;
        *cached_active = Some(active);
    }
    let active_ref = cached_active.as_ref().and_then(|o| o.as_deref());
    if let Some(hit) = select_linux_x11_window_id_from_candidates(ids, active_ref, &[]) {
        return Ok(Some(hit));
    }
    if cached_stacking.is_none() {
        let stacking = ops.query_stacking(deadline, cancel_rx).await?;
        *cached_stacking = Some(stacking);
    }
    let stacking_ref = cached_stacking.as_deref().unwrap_or(&[]);
    Ok(select_linux_x11_window_id_from_candidates(
        ids,
        active_ref,
        stacking_ref,
    ))
}

#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) async fn find_linux_x11_window_id_with<O: LinuxX11WindowOps>(
    app: &str,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
    ops: &mut O,
) -> Result<String, DirectInputOutcome> {
    let mut cached_active: Option<Option<String>> = None;
    let mut cached_stacking: Option<Vec<i64>> = None;
    let mut saw_x11_candidates = false;
    for flag in ["--classname", "--class", "--name"] {
        let raw_ids = ops.search_flag(flag, deadline, cancel_rx).await?;
        let ids = dedup_linux_x11_window_ids(raw_ids);
        if !ids.is_empty() {
            saw_x11_candidates = true;
            if let Some(hit) = resolve_linux_x11_window_from_candidates_with(
                &ids,
                &mut cached_active,
                &mut cached_stacking,
                deadline,
                cancel_rx,
                ops,
            )
            .await?
            {
                return Ok(hit);
            }
        }
    }
    check_linux_x11_abort(deadline, cancel_rx)?;
    // Never scan /proc if any exact X11 search already matched windows (even if ambiguous).
    if saw_x11_candidates {
        return Err(DirectInputOutcome::Fallback(
            "linux_window_origin_unavailable".to_string(),
        ));
    }
    // Fallback for apps whose AT-SPI name differs from X11 WM_CLASS (e.g. LibreOffice reports
    // AT-SPI "soffice", comm "soffice.bin", WM_CLASS "libreoffice").
    let pids = ops.scan_pids(app, deadline, cancel_rx)?;
    check_linux_x11_abort(deadline, cancel_rx)?;
    if !pids.is_empty() {
        let mut raw_ids = Vec::new();
        for pid in pids {
            check_linux_x11_abort(deadline, cancel_rx)?;
            raw_ids.extend(ops.search_pid(pid, deadline, cancel_rx).await?);
        }
        let ids = dedup_linux_x11_window_ids(raw_ids);
        if let Some(hit) = resolve_linux_x11_window_from_candidates_with(
            &ids,
            &mut cached_active,
            &mut cached_stacking,
            deadline,
            cancel_rx,
            ops,
        )
        .await?
        {
            return Ok(hit);
        }
    }
    check_linux_x11_abort(deadline, cancel_rx)?;
    Err(DirectInputOutcome::Fallback(
        "linux_window_origin_unavailable".to_string(),
    ))
}

#[cfg(all(target_os = "linux", not(test)))]
pub(super) struct LiveLinuxX11WindowOps<'a> {
    pub(super) ctx: &'a LinuxDesktopContext,
    pub(super) xdotool: &'a Path,
    pub(super) pattern: String,
    pub(super) expected_uid: Option<u32>,
}

#[cfg(all(target_os = "linux", not(test)))]
impl<'a> LinuxX11WindowOps for LiveLinuxX11WindowOps<'a> {
    async fn search_flag(
        &mut self,
        flag: &str,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Vec<String>, DirectInputOutcome> {
        let argv = vec![
            "search".to_string(),
            "--onlyvisible".to_string(),
            flag.to_string(),
            "--".to_string(),
            self.pattern.clone(),
        ];
        match run_linux_desktop_cmd_output(self.ctx, self.xdotool, &argv, None, deadline, cancel_rx)
            .await
        {
            Ok((true, out)) => Ok(out.lines().map(ToString::to_string).collect()),
            Ok((false, _)) => Ok(Vec::new()),
            Err((code, timed_out, cancelled)) if timed_out || cancelled => {
                Err(DirectInputOutcome::Fatal {
                    error: code.to_string(),
                    timed_out,
                    cancelled,
                })
            }
            Err(_) => Ok(Vec::new()),
        }
    }

    async fn query_active(
        &mut self,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Option<String>, DirectInputOutcome> {
        let active_argv = vec!["getactivewindow".to_string()];
        match run_linux_desktop_cmd_output(
            self.ctx,
            self.xdotool,
            &active_argv,
            None,
            deadline,
            cancel_rx,
        )
        .await
        {
            Ok((true, active_out)) => {
                let trimmed = active_out.trim();
                if !trimmed.is_empty() && trimmed.chars().all(|c| c.is_ascii_digit()) {
                    Ok(Some(trimmed.to_string()))
                } else {
                    Ok(None)
                }
            }
            Ok((false, _)) => Ok(None),
            Err((code, timed_out, cancelled)) if timed_out || cancelled => {
                Err(DirectInputOutcome::Fatal {
                    error: code.to_string(),
                    timed_out,
                    cancelled,
                })
            }
            Err(_) => Ok(None),
        }
    }

    async fn query_stacking(
        &mut self,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Vec<i64>, DirectInputOutcome> {
        let path_var = self.ctx.env.get("PATH").map(|s| s.as_str());
        if let Some(xprop) = find_in_path_env(path_var, "xprop") {
            let xprop_argv = vec!["-root".to_string(), "_NET_CLIENT_LIST_STACKING".to_string()];
            match run_linux_desktop_cmd_output_bounded(
                self.ctx,
                &xprop,
                &xprop_argv,
                None,
                64 * 1024,
                deadline,
                cancel_rx,
            )
            .await
            {
                Ok((true, stack_out, false)) => {
                    return Ok(parse_x11_client_list_stacking(&stack_out));
                }
                Ok((true, _, true)) | Ok((false, _, _)) => {}
                Err((code, timed_out, cancelled)) if timed_out || cancelled => {
                    return Err(DirectInputOutcome::Fatal {
                        error: code.to_string(),
                        timed_out,
                        cancelled,
                    });
                }
                Err(_) => {}
            }
        }
        Ok(Vec::new())
    }

    fn scan_pids(
        &mut self,
        app: &str,
        deadline: Instant,
        cancel_rx: &watch::Receiver<u64>,
    ) -> Result<Vec<u32>, DirectInputOutcome> {
        collect_matching_linux_pids_from_proc(
            Path::new("/proc"),
            app,
            self.expected_uid,
            LINUX_PROC_MATCH_MAX_PIDS,
            LINUX_PROC_SCAN_MAX_ENTRIES,
            Some(deadline),
            || cancel_rx.has_changed().unwrap_or(false),
        )
    }

    async fn search_pid(
        &mut self,
        pid: u32,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Vec<String>, DirectInputOutcome> {
        let argv = vec![
            "search".to_string(),
            "--onlyvisible".to_string(),
            "--pid".to_string(),
            pid.to_string(),
        ];
        match run_linux_desktop_cmd_output(self.ctx, self.xdotool, &argv, None, deadline, cancel_rx)
            .await
        {
            Ok((true, out)) => Ok(out.lines().map(ToString::to_string).collect()),
            Ok((false, _)) => Ok(Vec::new()),
            Err((code, timed_out, cancelled)) if timed_out || cancelled => {
                Err(DirectInputOutcome::Fatal {
                    error: code.to_string(),
                    timed_out,
                    cancelled,
                })
            }
            Err(_) => Ok(Vec::new()),
        }
    }
}

