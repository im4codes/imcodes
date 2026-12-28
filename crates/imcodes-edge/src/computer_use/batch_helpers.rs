use super::*;

pub(super) async fn compress_desktop_images_if_needed(
    payload: &mut ComputerUseResultPayload,
    args: &Map<String, Value>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) {
    let requested_fmt = optional_nonempty_str(args, "imageFormat");
    let mut next_content = Vec::with_capacity(payload.content.len());
    for item in payload.content.drain(..) {
        if item.get("type").and_then(|v| v.as_str()) == Some("image") {
            let data = item.get("data").and_then(|v| v.as_str()).unwrap_or("");
            let mime = item.get("mimeType").and_then(|v| v.as_str()).unwrap_or("image/png");
            match compress_desktop_image_b64(data, mime, args, deadline, cancel_rx).await {
                DesktopCompressOutcome::Encoded { data: out_data, mime: out_mime, truncated } => {
                    payload.truncated |= truncated;
                    next_content.push(json!({ "type": "image", "data": out_data, "mimeType": out_mime }));
                    continue;
                }
                DesktopCompressOutcome::Dropped { .. } => {
                    payload.truncated = true;
                    continue;
                }
                DesktopCompressOutcome::UnsupportedKeepSmall => {
                    if data.len() > COMPUTER_USE_MAX_IMAGE_BASE64_BYTES {
                        payload.truncated = true;
                        continue;
                    }
                    if let Some(fmt) = requested_fmt {
                        let expected_mime = match fmt {
                            "png" => "image/png",
                            "webp" => "image/webp",
                            _ => "image/jpeg",
                        };
                        if mime != expected_mime {
                            payload.truncated = true;
                        }
                    }
                }
            }
        }
        next_content.push(item);
    }
    payload.content = next_content;
}

#[cfg(any(target_os = "macos", test))]
pub(super) async fn finalize_screenshot_payload_with<F, Fut>(
    payload: &mut ComputerUseResultPayload,
    args: &Map<String, Value>,
    already_encoded_by_helper: bool,
    mut compress_fn: F,
) -> Result<(), (String, bool)>
where
    F: FnMut(String, String) -> Fut,
    Fut: std::future::Future<Output = DesktopCompressOutcome>,
{
    let requested_fmt = optional_nonempty_str(args, "imageFormat");
    let mut next_content = Vec::with_capacity(payload.content.len());
    let mut valid_images = 0usize;
    for item in payload.content.drain(..) {
        if item.get("type").and_then(|v| v.as_str()) == Some("image") {
            let data = item.get("data").and_then(|v| v.as_str()).unwrap_or("");
            let mime = item.get("mimeType").and_then(|v| v.as_str()).unwrap_or("image/jpeg");
            let within_limit = !data.is_empty() && data.len() <= COMPUTER_USE_MAX_IMAGE_BASE64_BYTES;
            let expected_helper_mime = match requested_fmt {
                Some(f) if f.eq_ignore_ascii_case("png") => "image/png",
                Some(f) if f.eq_ignore_ascii_case("jpeg") || f.eq_ignore_ascii_case("jpg") || f.eq_ignore_ascii_case("webp") => "image/jpeg",
                Some(_) => mime,
                None => "image/jpeg",
            };
            // Native helper already encoded with ImageIO using requested format/quality/maxWidth.
            // Keep it directly when it fits within COMPUTER_USE_MAX_IMAGE_BASE64_BYTES.
            if already_encoded_by_helper && within_limit && mime == expected_helper_mime {
                if requested_fmt.is_some_and(|f| f.eq_ignore_ascii_case("webp")) {
                    payload.truncated = true;
                }
                valid_images += 1;
                next_content.push(item);
                continue;
            }
            let was_oversize = data.len() > COMPUTER_USE_MAX_IMAGE_BASE64_BYTES;
            match compress_fn(data.to_string(), mime.to_string()).await {
                DesktopCompressOutcome::Encoded {
                    data: out_data,
                    mime: out_mime,
                    truncated,
                } => {
                    if out_data.is_empty() || out_data.len() > COMPUTER_USE_MAX_IMAGE_BASE64_BYTES {
                        return Err((
                            format!(
                                "screenshot_too_large: exceeds max {COMPUTER_USE_MAX_IMAGE_BASE64_BYTES} base64 bytes"
                            ),
                            false,
                        ));
                    }
                    payload.truncated |= truncated;
                    valid_images += 1;
                    next_content.push(json!({ "type": "image", "data": out_data, "mimeType": out_mime }));
                    continue;
                }
                DesktopCompressOutcome::Dropped {
                    reason: TranscodeAbortReason::Canceled,
                } => {
                    return Err(("authority_revoked".to_string(), false));
                }
                DesktopCompressOutcome::Dropped {
                    reason: TranscodeAbortReason::TimedOut,
                } => {
                    return Err(("deadline_exceeded".to_string(), true));
                }
                DesktopCompressOutcome::Dropped {
                    reason: TranscodeAbortReason::Failed,
                } => {
                    let msg = if was_oversize {
                        format!(
                            "screenshot_too_large: exceeds max {COMPUTER_USE_MAX_IMAGE_BASE64_BYTES} base64 bytes"
                        )
                    } else {
                        "screenshot_compress_failed".to_string()
                    };
                    return Err((msg, false));
                }
                DesktopCompressOutcome::UnsupportedKeepSmall => {
                    if data.is_empty() {
                        return Err(("screenshot_capture_failed".to_string(), false));
                    }
                    if was_oversize {
                        return Err((
                            format!(
                                "screenshot_too_large: exceeds max {COMPUTER_USE_MAX_IMAGE_BASE64_BYTES} base64 bytes"
                            ),
                            false,
                        ));
                    }
                    if let Some(fmt) = requested_fmt {
                        let expected_mime = match fmt {
                            "png" => "image/png",
                            "webp" => "image/webp",
                            _ => "image/jpeg",
                        };
                        if mime != expected_mime {
                            payload.truncated = true;
                        }
                    }
                    valid_images += 1;
                    next_content.push(item);
                    continue;
                }
            }
        }
        next_content.push(item);
    }
    payload.content = next_content;
    if valid_images == 0 {
        return Err(("screenshot_capture_failed".to_string(), false));
    }
    Ok(())
}

#[cfg(any(all(target_os = "macos", not(test)), test))]
pub(super) async fn finalize_native_screenshot_response(
    val: &Value,
    args: &Map<String, Value>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> ComputerUseResultPayload {
    if cancel_rx.has_changed().unwrap_or(false) {
        return ComputerUseResultPayload::failure("authority_revoked", false);
    }
    if remaining_until(deadline).is_zero() {
        return ComputerUseResultPayload::failure("deadline_exceeded", true);
    }
    match map_aidesk_screenshot_response(val) {
        Ok(mut payload) => {
            let cancel_base = cancel_rx.clone();
            if let Err((err, timed_out)) = finalize_screenshot_payload_with(
                &mut payload,
                args,
                true,
                |data, mime| {
                    let mut rx = cancel_base.clone();
                    async move {
                        compress_desktop_image_b64(&data, &mime, args, deadline, &mut rx).await
                    }
                },
            )
            .await
            {
                return ComputerUseResultPayload::failure(err, timed_out);
            }
            payload
        }
        Err((msg, timed_out)) => ComputerUseResultPayload::failure(msg, timed_out),
    }
}

pub(super) fn normalize_ocu_result(
    tool: &str,
    args: &Map<String, Value>,
    raw: &Value,
) -> ComputerUseResultPayload {
    let return_state_after = parse_return_state_after(args, "none").unwrap_or("none");
    let include_image = args.get("includeImage").and_then(|v| v.as_bool()) == Some(true)
        || return_state_after == "snapshot";
    let include_state = args.get("includeState").and_then(|v| v.as_bool()) == Some(true)
        || return_state_after != "none"
        || !is_action_tool(tool);
    let is_error = raw.get("isError").and_then(|v| v.as_bool()) == Some(true);
    let should_bound_state = !is_error
        && (matches!(tool, "get_app_state" | "accessibility_tree")
            || (is_action_tool(tool) && include_state));
    let items = raw
        .get("content")
        .and_then(|v| v.as_array())
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let mut content = Vec::new();
    let mut truncated = false;
    let combined_state_text = if should_bound_state {
        let joined = items
            .iter()
            .filter_map(|item| {
                (item.get("type").and_then(|v| v.as_str()) == Some("text"))
                    .then(|| item.get("text").and_then(|v| v.as_str()))
                    .flatten()
            })
            .collect::<Vec<_>>()
            .join("\n");
        Some(bound_state_text(&joined, args))
    } else {
        None
    };
    let mut emitted_state_text = false;

    for item in items {
        let Some(kind) = item.get("type").and_then(|v| v.as_str()) else {
            continue;
        };
        if kind == "text" {
            if !include_state && !is_error {
                continue;
            }
            if let Some((ref bounded, b_trunc)) = combined_state_text {
                if emitted_state_text {
                    continue;
                }
                emitted_state_text = true;
                truncated |= b_trunc;
                content.push(json!({ "type": "text", "text": bounded }));
            } else if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                let (cut, t_trunc) = truncate_utf8_bytes(t, COMPUTER_USE_MAX_TEXT_BYTES);
                truncated |= t_trunc;
                content.push(json!({ "type": "text", "text": cut }));
            }
        } else if kind == "image" && include_image {
            let Some(data) = item.get("data").and_then(|v| v.as_str()) else {
                continue;
            };
            let mime = item
                .get("mimeType")
                .and_then(|v| v.as_str())
                .filter(|m| matches!(*m, "image/png" | "image/jpeg" | "image/webp"))
                .unwrap_or("image/png");
            if BASE64_STANDARD.decode(data).is_ok() {
                content.push(json!({ "type": "image", "data": data, "mimeType": mime }));
            } else {
                truncated = true;
            }
        }
    }

    if is_error {
        let err_text = content
            .iter()
            .find_map(|item| {
                (item.get("type").and_then(|v| v.as_str()) == Some("text"))
                    .then(|| item.get("text").and_then(|v| v.as_str()))
                    .flatten()
            })
            .unwrap_or("computer use tool failed")
            .to_string();
        let mut res = ComputerUseResultPayload::failure(err_text, false);
        res.content = content;
        res.truncated |= truncated;
        return res;
    }

    if is_action_tool(tool) && !include_state {
        let mut out = vec![json!({ "type": "text", "text": format!("{tool} completed") })];
        out.extend(content);
        return ComputerUseResultPayload::success(out, truncated);
    }

    ComputerUseResultPayload::success(content, truncated)
}

pub(super) fn extract_mcp_text(raw: &Value) -> String {
    raw.get("content")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    (item.get("type").and_then(|v| v.as_str()) == Some("text"))
                        .then(|| item.get("text").and_then(|v| v.as_str()))
                        .flatten()
                })
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

pub(super) fn value_has_structured_state_keys(val: &Value) -> bool {
    match val {
        Value::Object(obj) => {
            const STATE_KEYS: &[&str] = &[
                "elements",
                "nodes",
                "tree",
                "children",
                "apps",
                "windows",
                "windowTitle",
                "window_title",
                "activeApp",
                "active_app",
                "visibleText",
            ];
            if STATE_KEYS.iter().any(|k| obj.contains_key(*k)) {
                return true;
            }
            const ACK_ONLY_KEYS: &[&str] = &["ok", "status", "success", "completed", "message", "text"];
            if !obj.is_empty() && obj.keys().all(|k| ACK_ONLY_KEYS.contains(&k.as_str())) {
                return false;
            }
            false
        }
        Value::Array(arr) => arr.iter().any(value_has_structured_state_keys),
        _ => false,
    }
}

pub(super) fn ocu_response_has_useful_state(raw: &Value, need_image: bool) -> bool {
    let items = raw
        .get("content")
        .and_then(|v| v.as_array())
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let has_state = items.iter().any(|item| {
        if item.get("type").and_then(|v| v.as_str()) != Some("text") {
            return false;
        }
        let Some(t) = item.get("text").and_then(|v| v.as_str()) else {
            return false;
        };
        let trimmed = t.trim();
        if trimmed.is_empty() {
            return false;
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
            return value_has_structured_state_keys(&parsed);
        }
        trimmed.lines().any(|line| {
            let l = line.trim();
            l.starts_with('[')
                || l.starts_with("App:")
                || l.starts_with("Active App:")
                || l.starts_with("Window:")
                || l.starts_with("Window Title:")
                || l.contains("AXWindow")
                || l.contains("AXApplication")
        })
    });
    if !has_state {
        return false;
    }
    if need_image {
        return items
            .iter()
            .any(|item| item.get("type").and_then(|v| v.as_str()) == Some("image"));
    }
    true
}

#[allow(clippy::too_many_arguments)]
pub(super) fn serialize_bounded_batch_summary(
    ok: bool,
    stopped_early: bool,
    stop_reason: Option<&str>,
    completed_steps: usize,
    total_steps: usize,
    failed_step_index: Option<usize>,
    foreground: Option<&ForegroundContext>,
    eval_outputs: Option<&[Value]>,
    retry_meta: Option<(&[Value], usize)>,
    max_bytes: usize,
) -> (String, bool) {
    let clamp_opt_str = |s: Option<&str>, limit: usize| -> (Option<String>, bool) {
        match s {
            None => (None, false),
            Some(v) => {
                let (cut, t) = truncate_utf8_bytes(v, limit);
                (Some(cut), t)
            }
        }
    };
    let (mut sr, mut trunc) = clamp_opt_str(stop_reason, 512);
    let (mut app_s, app_t) = clamp_opt_str(foreground.and_then(|f| f.app.as_deref()), 256);
    let (mut win_s, win_t) = clamp_opt_str(foreground.and_then(|f| f.window_title.as_deref()), 256);
    trunc |= app_t || win_t;

    let build_json = |sr_v: &Option<String>,
                      app_v: &Option<String>,
                      win_v: &Option<String>,
                      evals: Option<Vec<Value>>,
                      eval_trunc: bool,
                      include_retries: bool| -> Value {
        let mut map = Map::new();
        map.insert("ok".to_string(), json!(ok));
        map.insert("stoppedEarly".to_string(), json!(stopped_early));
        map.insert("stopReason".to_string(), json!(sr_v));
        map.insert("completedSteps".to_string(), json!(completed_steps));
        map.insert("totalSteps".to_string(), json!(total_steps));
        map.insert("failedStepIndex".to_string(), json!(failed_step_index));
        if foreground.is_some() {
            map.insert("activeApp".to_string(), json!(app_v));
            map.insert("windowTitle".to_string(), json!(win_v));
        }
        if include_retries {
            if let Some((retried, total_attempts)) = retry_meta {
                if !retried.is_empty() {
                    map.insert("retriedSteps".to_string(), Value::Array(retried.to_vec()));
                    map.insert("totalAttempts".to_string(), json!(total_attempts));
                }
            }
        }
        if let Some(ev) = evals {
            map.insert("evaluateResults".to_string(), Value::Array(ev));
            if eval_trunc {
                map.insert("evaluateResultsTruncated".to_string(), json!(true));
            }
        }
        Value::Object(map)
    };

    if let Some(raw_evals) = eval_outputs {
        let full_val = build_json(&sr, &app_s, &win_s, Some(raw_evals.to_vec()), false, true);
        let full_str = serde_json::to_string(&full_val).unwrap_or_else(|_| "{}".to_string());
        if full_str.len() <= max_bytes {
            return (full_str, trunc);
        }
        trunc = true;
        // Budget variable evaluateResults incrementally before serialization so outer JSON never breaks.
        let skeleton_val = build_json(&sr, &app_s, &win_s, Some(Vec::new()), true, true);
        let skeleton_len = serde_json::to_string(&skeleton_val).map(|s| s.len()).unwrap_or(256);
        let mut remaining_budget = max_bytes.saturating_sub(skeleton_len).saturating_sub(64);
        let mut bounded_evals: Vec<Value> = Vec::new();
        for item in raw_evals {
            let step_idx = item.get("step").cloned().unwrap_or(json!(0));
            let serialized_item = serde_json::to_string(item).unwrap_or_else(|_| "null".to_string());
            if serialized_item.len() + 2 <= remaining_budget {
                remaining_budget = remaining_budget.saturating_sub(serialized_item.len() + 1);
                bounded_evals.push(item.clone());
                continue;
            }
            if remaining_budget > 80 {
                let raw_text = item
                    .get("value")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| {
                        serde_json::to_string(item.get("value").unwrap_or(&Value::Null))
                            .unwrap_or_else(|_| "null".to_string())
                    });
                let slice_budget = remaining_budget.saturating_sub(64);
                let (cut, _) = truncate_utf8_bytes(&raw_text, slice_budget);
                let compact = json!({ "step": step_idx, "value": cut, "truncated": true });
                let compact_str = serde_json::to_string(&compact).unwrap_or_default();
                if compact_str.len() + 2 <= remaining_budget {
                    bounded_evals.push(compact);
                }
            }
            break;
        }
        let candidate = serde_json::to_string(&build_json(&sr, &app_s, &win_s, Some(bounded_evals), true, true))
            .unwrap_or_else(|_| "{}".to_string());
        if candidate.len() <= max_bytes {
            return (candidate, true);
        }
        let fallback = serde_json::to_string(&build_json(&sr, &app_s, &win_s, Some(Vec::new()), true, true))
            .unwrap_or_else(|_| "{}".to_string());
        if fallback.len() <= max_bytes {
            return (fallback, true);
        }
    }

    let base_val = build_json(&sr, &app_s, &win_s, None, false, true);
    let base_str = serde_json::to_string(&base_val).unwrap_or_else(|_| "{}".to_string());
    if base_str.len() <= max_bytes {
        return (base_str, trunc);
    }
    sr = sr.map(|s| truncate_utf8_bytes(&s, 64).0);
    app_s = app_s.map(|s| truncate_utf8_bytes(&s, 64).0);
    win_s = win_s.map(|s| truncate_utf8_bytes(&s, 64).0);
    let compact = serde_json::to_string(&build_json(&sr, &app_s, &win_s, None, false, true))
        .unwrap_or_else(|_| "{}".to_string());
    if compact.len() <= max_bytes {
        return (compact, true);
    }
    let tiny = serde_json::to_string(&build_json(&sr, &app_s, &win_s, None, false, false))
        .unwrap_or_else(|_| "{}".to_string());
    (tiny, true)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct ForegroundContext {
    pub(super) app: Option<String>,
    pub(super) app_id: Option<String>,
    pub(super) window_title: Option<String>,
    pub(super) window_id: Option<u32>,
    pub(super) pid: Option<i64>,
}

pub(super) fn split_status_and_window(inner: &str) -> (Vec<String>, Option<String>) {
    let trimmed = inner.trim();
    let lower = trimmed.to_ascii_lowercase();
    let mut win_idx: Option<usize> = None;
    if lower.starts_with("window=") {
        win_idx = Some(0);
    } else {
        for sep in [',', ';'] {
            let mut search_start = 0usize;
            while let Some(rel) = trimmed[search_start..].find(sep) {
                let idx = search_start + rel;
                let after = lower[idx + 1..].trim_start();
                if after.starts_with("window=") {
                    if win_idx.is_none_or(|cur| idx < cur) {
                        win_idx = Some(idx);
                    }
                    break;
                }
                search_start = idx + 1;
            }
        }
    }
    let (meta_part, win_part) = match win_idx {
        Some(idx) => {
            let meta = trimmed[..idx].trim();
            let rest = trimmed[idx..]
                .trim_start_matches(|c: char| c == ',' || c == ';' || c.is_ascii_whitespace());
            let win_val = if rest.len() >= 7 && rest[..7].eq_ignore_ascii_case("window=") {
                Some(rest[7..].trim().to_string())
            } else {
                None
            };
            (meta, win_val)
        }
        None => (trimmed, None),
    };
    let meta_tokens = meta_part
        .split(|c: char| c == ',' || c == ';')
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect();
    (meta_tokens, win_part)
}

pub(super) fn is_valid_status_token(tok: &str) -> bool {
    matches!(
        tok,
        "frontmost" | "active" | "focused" | "running" | "inactive" | "hidden" | "background"
    ) || tok
        .strip_prefix("pid=")
        .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()))
        || tok.starts_with("last-used=")
        || tok.starts_with("uses=")
}

pub(super) struct ParsedTrailingStatusTag {
    pub(super) prefix: String,
    pub(super) is_active_flag: bool,
    pub(super) is_excluded: bool,
    pub(super) has_running: bool,
    pub(super) has_pid: bool,
    pub(super) window_title: Option<String>,
}

pub(super) fn parse_list_apps_trailing_tag(line: &str) -> Option<ParsedTrailingStatusTag> {
    let trimmed = line.trim();
    let open_ch = if trimmed.ends_with(']') {
        '['
    } else if trimmed.ends_with(')') {
        '('
    } else {
        return None;
    };
    let bytes = trimmed.as_bytes();
    let mut pos = 0usize;
    while pos < trimmed.len() {
        let rel = trimmed[pos..].find(open_ch)?;
        let open_idx = pos + rel;
        pos = open_idx + 1;
        if open_idx >= trimmed.len() - 1 {
            break;
        }
        if open_idx > 0 && !trimmed[..open_idx].chars().next_back().is_some_and(char::is_whitespace) {
            continue;
        }
        let inner = trimmed[open_idx + 1..bytes.len() - 1].trim();
        if inner.is_empty() {
            continue;
        }
        let (meta_tokens, raw_window) = split_status_and_window(inner);
        if meta_tokens.is_empty() || !meta_tokens.iter().all(|t| is_valid_status_token(t)) {
            continue;
        }
        let is_active_flag = meta_tokens
            .iter()
            .any(|t| matches!(t.as_str(), "frontmost" | "active" | "focused"));
        let is_excluded = meta_tokens
            .iter()
            .any(|t| matches!(t.as_str(), "inactive" | "hidden" | "background"));
        let has_running = meta_tokens.iter().any(|t| t == "running");
        let has_pid = meta_tokens.iter().any(|t| t.starts_with("pid="));
        let window_title = raw_window.and_then(|raw| {
            let unquoted = unquote_window_title(&raw);
            if unquoted.is_empty() || unquoted.eq_ignore_ascii_case("untitled") {
                None
            } else {
                Some(unquoted)
            }
        });
        return Some(ParsedTrailingStatusTag {
            prefix: trimmed[..open_idx].trim().to_string(),
            is_active_flag,
            is_excluded,
            has_running,
            has_pid,
            window_title,
        });
    }
    None
}

pub(super) fn strip_trailing_app_status_tags(line: &str) -> (String, bool) {
    let mut s = line.trim().to_string();
    let mut is_active_flag = false;
    while let Some(tag) = parse_list_apps_trailing_tag(&s) {
        is_active_flag |= tag.is_active_flag;
        s = tag.prefix;
    }
    (s.trim().to_string(), is_active_flag)
}

pub(super) fn split_app_display_and_id(raw: &str) -> (String, Option<String>) {
    let trimmed = raw.trim();
    for sep in [" \u{2014} ", " -- "] {
        if let Some((left, right)) = trimmed.split_once(sep) {
            let l = left.trim();
            let r = right.trim();
            if !l.is_empty() {
                return (
                    l.to_string(),
                    if r.is_empty() { None } else { Some(r.to_string()) },
                );
            }
        }
    }
    (trimmed.to_string(), None)
}

pub(super) fn extract_running_window_candidate(line: &str) -> Option<ForegroundContext> {
    let tag = parse_list_apps_trailing_tag(line)?;
    if !tag.has_running || !tag.has_pid || tag.is_excluded || tag.prefix.is_empty() {
        return None;
    }
    let (app, app_id) = split_app_display_and_id(&tag.prefix);
    if app.is_empty() {
        return None;
    }
    Some(ForegroundContext {
        app: Some(app),
        app_id,
        window_title: tag.window_title,
        window_id: None,
        pid: None,
    })
}

pub(super) fn unquote_window_title(raw: &str) -> String {
    let s = raw.trim();
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        s[1..s.len() - 1].trim().to_string()
    } else {
        s.to_string()
    }
}

pub(super) fn foreground_matches_app_name(ctx: &ForegroundContext, candidate: &str) -> bool {
    let target = candidate.trim();
    if target.is_empty() {
        return false;
    }
    ctx.app
        .as_deref()
        .is_some_and(|a| a.trim().eq_ignore_ascii_case(target))
        || ctx
            .app_id
            .as_deref()
            .is_some_and(|id| id.trim().eq_ignore_ascii_case(target))
}

pub(super) fn foreground_identities_conflict(a: &ForegroundContext, b: &ForegroundContext) -> bool {
    let mut a_vals = Vec::new();
    if let Some(x) = a.app.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        a_vals.push(x);
    }
    if let Some(x) = a.app_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        a_vals.push(x);
    }
    let mut b_vals = Vec::new();
    if let Some(x) = b.app.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        b_vals.push(x);
    }
    if let Some(x) = b.app_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        b_vals.push(x);
    }
    if a_vals.is_empty() || b_vals.is_empty() {
        return false;
    }
    !a_vals
        .iter()
        .any(|av| b_vals.iter().any(|bv| av.eq_ignore_ascii_case(bv)))
}

pub(super) fn first_nonempty_json_str(map: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(s) = map.get(*key).and_then(|v| v.as_str()).map(str::trim) {
            if !s.is_empty() {
                return Some(s.to_string());
            }
        }
    }
    None
}

pub(super) fn parse_foreground_from_list_apps(text: &str) -> ForegroundContext {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return ForegroundContext::default();
    }
    if let Ok(json_val) = serde_json::from_str::<Value>(trimmed) {
        if let Some(obj) = json_val.as_object() {
            let app = first_nonempty_json_str(obj, &["activeApp", "frontmostApp", "active_app"]);
            let app_id = first_nonempty_json_str(obj, &["bundleId", "appId", "activeAppId"]);
            let title = first_nonempty_json_str(
                obj,
                &["windowTitle", "window_title", "activeWindow", "window", "title"],
            );
            if app.is_some() || title.is_some() {
                return ForegroundContext {
                    app,
                    app_id,
                    window_title: title,
                    window_id: None,
                    pid: None,
                };
            }
            if let Some(arr) = obj.get("apps").and_then(|v| v.as_array()) {
                return parse_foreground_from_app_array(arr);
            }
        } else if let Some(arr) = json_val.as_array() {
            return parse_foreground_from_app_array(arr);
        }
    }

    let mut ctx = ForegroundContext::default();
    let mut running_window_candidates: Vec<ForegroundContext> = Vec::new();
    for line in trimmed.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let lower = line.to_ascii_lowercase();
        for prefix in ["active app:", "active_app:", "frontmost:", "active:"] {
            if let Some(rest) = lower.starts_with(prefix).then(|| line[prefix.len()..].trim()) {
                if !rest.is_empty() {
                    let (stripped, _) = strip_trailing_app_status_tags(rest);
                    let (name, id) = split_app_display_and_id(&stripped);
                    if !name.is_empty() {
                        ctx.app = Some(name);
                        if id.is_some() {
                            ctx.app_id = id;
                        }
                    }
                }
            }
        }
        for prefix in ["window title:", "window_title:", "window:"] {
            if let Some(rest) = lower.starts_with(prefix).then(|| line[prefix.len()..].trim()) {
                if !rest.is_empty() {
                    ctx.window_title = Some(unquote_window_title(rest));
                }
            }
        }
        if ctx.app.is_none() && line.starts_with("* ") {
            let (stripped, _) = strip_trailing_app_status_tags(&line[2..]);
            let (name, id) = split_app_display_and_id(&stripped);
            if !name.is_empty() {
                ctx.app = Some(name);
                ctx.app_id = id;
            }
        }
        if ctx.app.is_none() {
            let (stripped, has_active_flag) = strip_trailing_app_status_tags(line);
            if has_active_flag && !stripped.is_empty() {
                let (name, id) = split_app_display_and_id(&stripped);
                if !name.is_empty() {
                    ctx.app = Some(name);
                    ctx.app_id = id;
                }
            } else if let Some(candidate) = extract_running_window_candidate(line) {
                running_window_candidates.push(candidate);
            }
        }
    }
    if ctx.app.is_none() && running_window_candidates.len() == 1 {
        return running_window_candidates.into_iter().next().unwrap_or_default();
    }
    ctx
}

pub(super) fn parse_foreground_from_app_array(arr: &[Value]) -> ForegroundContext {
    let pick = |item: &Map<String, Value>| ForegroundContext {
        app: first_nonempty_json_str(item, &["name", "app", "appName", "id", "bundleId"]),
        app_id: first_nonempty_json_str(item, &["bundleId", "appId", "id"]),
        window_title: first_nonempty_json_str(
            item,
            &["windowTitle", "window_title", "activeWindow", "window", "title"],
        ),
        window_id: None,
        pid: None,
    };
    for entry in arr {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let is_active = ["isActive", "active", "frontmost", "focused", "is_active"]
            .iter()
            .any(|k| obj.get(*k).and_then(|v| v.as_bool()) == Some(true));
        if is_active {
            return pick(obj);
        }
    }
    ForegroundContext::default()
}

pub(super) fn parse_foreground_from_app_state(text: &str) -> ForegroundContext {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return ForegroundContext::default();
    }
    if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(trimmed) {
        return ForegroundContext {
            app: first_nonempty_json_str(&obj, &["app", "appName", "activeApp", "name"]),
            app_id: first_nonempty_json_str(&obj, &["bundleId", "appId"]),
            window_title: first_nonempty_json_str(
                &obj,
                &["windowTitle", "window_title", "window", "title"],
            ),
            window_id: None,
            pid: None,
        };
    }

    let mut ctx = ForegroundContext::default();
    for line in trimmed.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let lower = line.to_ascii_lowercase();
        for prefix in ["active app:", "app:", "application:"] {
            if ctx.app.is_none() && lower.starts_with(prefix) {
                let val = line[prefix.len()..].trim();
                if !val.is_empty() {
                    let (name, id) = split_app_display_and_id(val);
                    ctx.app = Some(name);
                    if id.is_some() {
                        ctx.app_id = id;
                    }
                }
            }
        }
        for prefix in ["app=", "active app=", "active_app=", "application="] {
            if ctx.app_id.is_none() && lower.starts_with(prefix) {
                let raw_val = line[prefix.len()..].trim();
                let clean = raw_val
                    .split(" (pid ")
                    .next()
                    .unwrap_or(raw_val)
                    .trim();
                if !clean.is_empty() {
                    ctx.app_id = Some(clean.to_string());
                }
            }
        }
        for prefix in ["window title:", "window_title:", "window:"] {
            if ctx.window_title.is_none() && lower.starts_with(prefix) {
                let val = line[prefix.len()..].trim();
                if !val.is_empty() {
                    let lower_val = val.to_ascii_lowercase();
                    let mut extracted_title: Option<String> = None;
                    for marker in ["\", app:", "\", active app:", "\", application:"] {
                        if let Some(idx) = lower_val.rfind(marker) {
                            let title_slice = val[..idx].trim().trim_start_matches('"').trim();
                            let app_slice = val[idx + marker.len()..].trim().trim_end_matches('.').trim();
                            if !title_slice.is_empty() {
                                extracted_title = Some(title_slice.to_string());
                            }
                            if ctx.app.is_none() && !app_slice.is_empty() {
                                ctx.app = Some(app_slice.to_string());
                            }
                            break;
                        }
                    }
                    if extracted_title.is_none() {
                        for marker in [", app:", ", active app:", ", application:"] {
                            if let Some(idx) = lower_val.rfind(marker) {
                                let title_slice = unquote_window_title(&val[..idx]);
                                let app_slice = val[idx + marker.len()..].trim().trim_end_matches('.').trim();
                                if !title_slice.is_empty() {
                                    extracted_title = Some(title_slice);
                                }
                                if ctx.app.is_none() && !app_slice.is_empty() {
                                    ctx.app = Some(app_slice.to_string());
                                }
                                break;
                            }
                        }
                    }
                    ctx.window_title = Some(extracted_title.unwrap_or_else(|| unquote_window_title(val)));
                }
            }
        }
        if ctx.window_title.is_none()
            && (line.contains("AXWindow") || line.contains("[Window]") || lower.contains("role=window"))
        {
            if let Some(start) = line.find('"') {
                if let Some(rel_end) = line[start + 1..].find('"') {
                    let quoted = line[start + 1..start + 1 + rel_end].trim();
                    if !quoted.is_empty() {
                        ctx.window_title = Some(quoted.to_string());
                    }
                }
            }
        }
    }
    if ctx.app.is_none() && ctx.app_id.is_some() {
        ctx.app = ctx.app_id.clone();
    }
    ctx
}

pub(super) async fn fetch_trailing_app_state(
    client: &mut OcuMcpClient,
    preferred_app: Option<&str>,
    args: &Map<String, Value>,
    deadline: Instant,
) -> Result<Value, String> {
    let mut state_args = Map::new();
    if let Some(app_name) = preferred_app {
        state_args.insert("app".to_string(), json!(app_name));
    }
    if let Some(v) = args.get("maxNodes") {
        state_args.insert("maxNodes".to_string(), v.clone());
    }
    if let Some(v) = args.get("maxDepth") {
        state_args.insert("maxDepth".to_string(), v.clone());
    }
    let forwarded = forwarded_ocu_args("get_app_state", &state_args);
    client
        .request(
            "tools/call",
            json!({ "name": "get_app_state", "arguments": forwarded }),
            deadline,
        )
        .await
}

#[cfg(target_os = "macos")]
pub(super) const MACOS_LSAPPINFO_PATH: &str = "/usr/bin/lsappinfo";
#[cfg(target_os = "macos")]
pub(super) const MACOS_LSAPPINFO_PROBE_TIMEOUT: Duration = Duration::from_millis(1_500);

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) fn is_lsappinfo_placeholder(raw: &str) -> bool {
    let t = raw.trim();
    t.is_empty() || t == "!!none" || (t.starts_with('[') && t.ends_with(']'))
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) fn extract_lsappinfo_leading_header_name(trimmed: &str) -> Option<String> {
    let bytes = trimmed.as_bytes();
    if bytes.first() != Some(&b'"') {
        return None;
    }
    let mut pos = 1usize;
    let mut name = String::new();
    let mut closed = false;
    while pos < bytes.len() {
        if bytes[pos] == b'\\' && pos + 1 < bytes.len() {
            let next_char = trimmed[pos + 1..].chars().next()?;
            name.push(next_char);
            pos += 1 + next_char.len_utf8();
        } else if bytes[pos] == b'"' {
            pos += 1;
            closed = true;
            break;
        } else {
            let ch = trimmed[pos..].chars().next()?;
            name.push(ch);
            pos += ch.len_utf8();
        }
    }
    if !closed {
        return None;
    }
    let rest = &trimmed[pos..];
    if !rest.starts_with(char::is_whitespace) {
        return None;
    }
    if !rest.trim_start().starts_with("ASN:") {
        return None;
    }
    if is_lsappinfo_placeholder(&name) {
        return None;
    }
    Some(name.trim().to_string())
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) fn parse_macos_lsappinfo_foreground(text: &str) -> Option<ForegroundContext> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let header_name = extract_lsappinfo_leading_header_name(trimmed);
    let bytes = trimmed.as_bytes();
    let mut pos = 0usize;
    let mut display_name: Option<String> = None;
    let mut plain_name: Option<String> = None;
    let mut bundle_name: Option<String> = None;
    let mut bundle_id: Option<String> = None;

    while pos < bytes.len() {
        while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
            pos += 1;
        }
        if pos >= bytes.len() {
            break;
        }
        // Parse key (either "key" or bare key up to '=' or whitespace)
        let key: String = if bytes[pos] == b'"' {
            pos += 1;
            let start = pos;
            while pos < bytes.len() && bytes[pos] != b'"' {
                pos += 1;
            }
            let k = trimmed[start..pos].to_string();
            if pos < bytes.len() && bytes[pos] == b'"' {
                pos += 1;
            }
            k
        } else {
            let start = pos;
            while pos < bytes.len() && bytes[pos] != b'=' && !bytes[pos].is_ascii_whitespace() {
                pos += 1;
            }
            trimmed[start..pos].to_string()
        };
        while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
            pos += 1;
        }
        if pos >= bytes.len() || bytes[pos] != b'=' {
            continue;
        }
        pos += 1; // skip '='
        while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
            pos += 1;
        }
        if pos >= bytes.len() {
            break;
        }
        let val: String = if bytes[pos] == b'"' {
            pos += 1;
            let mut out = String::new();
            while pos < bytes.len() {
                if bytes[pos] == b'\\' && pos + 1 < bytes.len() {
                    let next_char = trimmed[pos + 1..].chars().next()?;
                    out.push(next_char);
                    pos += 1 + next_char.len_utf8();
                } else if bytes[pos] == b'"' {
                    pos += 1;
                    break;
                } else {
                    let ch = trimmed[pos..].chars().next()?;
                    out.push(ch);
                    pos += ch.len_utf8();
                }
            }
            out
        } else if bytes[pos] == b'[' {
            let start = pos;
            while pos < bytes.len() && bytes[pos] != b']' {
                pos += 1;
            }
            if pos < bytes.len() {
                pos += 1;
            }
            trimmed[start..pos].to_string()
        } else {
            let start = pos;
            while pos < bytes.len() && !bytes[pos].is_ascii_whitespace() {
                pos += 1;
            }
            trimmed[start..pos].to_string()
        };

        if is_lsappinfo_placeholder(&val) {
            continue;
        }
        let clean_val = val.trim().to_string();
        match key.as_str() {
            "LSDisplayName" => {
                if display_name.is_none() {
                    display_name = Some(clean_val);
                }
            }
            "name" | "AppName" => {
                if plain_name.is_none() {
                    plain_name = Some(clean_val);
                }
            }
            "CFBundleName" => {
                if bundle_name.is_none() {
                    bundle_name = Some(clean_val);
                }
            }
            "bundleID" | "CFBundleIdentifier" => {
                if bundle_id.is_none() {
                    bundle_id = Some(clean_val);
                }
            }
            _ => {}
        }
    }

    let app = display_name
        .or(plain_name)
        .or(bundle_name)
        .or(header_name)?;
    Some(ForegroundContext {
        app: Some(app),
        app_id: bundle_id,
        window_title: None,
        window_id: None,
        pid: None,
    })
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn should_use_macos_lsappinfo_foreground_probe_with(
    is_macos: bool,
    binary: &Path,
    explicit_exe: Option<&str>,
    explicit_dir: Option<&str>,
) -> bool {
    if !is_macos {
        return false;
    }
    if explicit_exe.is_some_and(|s| !s.trim().is_empty())
        || explicit_dir.is_some_and(|s| !s.trim().is_empty())
    {
        return false;
    }
    is_macos_disclaimed_ocu_target(binary)
}

#[cfg(target_os = "macos")]
pub(super) fn should_use_macos_lsappinfo_foreground_probe(binary: &Path) -> bool {
    let exe_env = std::env::var("IMCODES_COMPUTER_USE_EXE").ok();
    let dir_env = std::env::var("IMCODES_COMPUTER_USE_HELPER_DIR").ok();
    should_use_macos_lsappinfo_foreground_probe_with(
        true,
        binary,
        exe_env.as_deref(),
        dir_env.as_deref(),
    )
}

#[cfg(not(target_os = "macos"))]
pub(super) fn should_use_macos_lsappinfo_foreground_probe(_binary: &Path) -> bool {
    false
}

#[cfg(target_os = "macos")]
pub(super) async fn run_lsappinfo_command_bounded(
    program: &str,
    args: &[String],
    timeout: Duration,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<Option<String>, (String, bool)> {
    if timeout.is_zero() {
        return Err(("deadline_exceeded".to_string(), false));
    }
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let output = tokio::select! {
        _ = wait_cancel_changed(cancel_rx) => return Err(("authority_revoked".to_string(), false)),
        res = tokio::time::timeout(timeout, cmd.output()) => match res {
            Ok(Ok(out)) if out.status.success() => out,
            _ => return Ok(None),
        }
    };
    Ok(Some(String::from_utf8_lossy(&output.stdout).into_owned()))
}

#[cfg(target_os = "macos")]
pub(super) async fn probe_macos_lsappinfo_foreground(
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<Option<ForegroundContext>, (String, bool)> {
    use crate::remote_desktop::ipc::MACOS_LAUNCHCTL_PATH;

    let Ok(identity) = resolve_macos_execution_identity().await else {
        return Ok(None);
    };
    let (program, prefix_args): (&str, Vec<String>) = match identity {
        MacosExecutionIdentity::RootAqua(aqua) => (
            MACOS_LAUNCHCTL_PATH,
            vec![
                "asuser".to_string(),
                aqua.uid.to_string(),
                MACOS_LSAPPINFO_PATH.to_string(),
            ],
        ),
        MacosExecutionIdentity::NonRootCurrentUser => (MACOS_LSAPPINFO_PATH, Vec::new()),
    };

    let mut front_args = prefix_args.clone();
    front_args.push("front".to_string());
    let Some(front_out) = run_lsappinfo_command_bounded(
        program,
        &front_args,
        remaining_until(deadline).min(MACOS_LSAPPINFO_PROBE_TIMEOUT),
        cancel_rx,
    )
    .await? else {
        return Ok(None);
    };
    let asn = front_out.trim();
    if asn.is_empty()
        || !asn.starts_with("ASN:")
        || asn.chars().any(char::is_whitespace)
        || asn.contains('\0')
    {
        return Ok(None);
    }

    let mut info_args = prefix_args;
    info_args.extend([
        "info".to_string(),
        "-only".to_string(),
        "name".to_string(),
        "-only".to_string(),
        "bundleID".to_string(),
        asn.to_string(),
    ]);
    let Some(info_out) = run_lsappinfo_command_bounded(
        program,
        &info_args,
        remaining_until(deadline).min(MACOS_LSAPPINFO_PROBE_TIMEOUT),
        cancel_rx,
    )
    .await? else {
        return Ok(None);
    };
    Ok(parse_macos_lsappinfo_foreground(&info_out))
}

#[cfg(not(target_os = "macos"))]
pub(super) async fn probe_macos_lsappinfo_foreground(
    _deadline: Instant,
    _cancel_rx: &mut watch::Receiver<u64>,
) -> Result<Option<ForegroundContext>, (String, bool)> {
    Ok(None)
}

