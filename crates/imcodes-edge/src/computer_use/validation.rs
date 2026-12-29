use super::*;

pub(super) fn diff_screen_samples(
    baseline: &ScreenFrameSample,
    current: &ScreenFrameSample,
    threshold: f64,
) -> (bool, f64) {
    match (baseline, current) {
        (
            ScreenFrameSample::Grid {
                sample_width: bw,
                sample_height: bh,
                samples: bs,
                ..
            },
            ScreenFrameSample::Grid {
                sample_width: cw,
                sample_height: ch,
                samples: cs,
                ..
            },
        ) => {
            if bw != cw || bh != ch || bs.len() != cs.len() {
                return (true, 1.0);
            }
            let total = bs.len() / 3;
            if total == 0 {
                return (false, 0.0);
            }
            let channel_delta = if threshold == 0.0 {
                0u8
            } else {
                COMPUTER_USE_WAIT_SCREEN_CHANNEL_DELTA_THRESHOLD
            };
            let mut changed_samples = 0usize;
            for (b_px, c_px) in bs.chunks_exact(3).zip(cs.chunks_exact(3)) {
                let dr = b_px[0].abs_diff(c_px[0]);
                let dg = b_px[1].abs_diff(c_px[1]);
                let db = b_px[2].abs_diff(c_px[2]);
                if dr.max(dg).max(db) > channel_delta {
                    changed_samples += 1;
                }
            }
            let diff_ratio = (changed_samples as f64) / (total as f64);
            let changed = if threshold == 0.0 {
                diff_ratio > 0.0
            } else {
                diff_ratio >= threshold
            };
            (changed, diff_ratio)
        }
        _ => {
            let same = baseline.hash() == current.hash();
            (!same, if same { 0.0 } else { 1.0 })
        }
    }
}

pub(super) fn build_wait_screenshot_args_for_platform(
    args: &Map<String, Value>,
    force_jpeg_if_unset: bool,
    crop_region_in_helper: bool,
) -> Map<String, Value> {
    let mut out = Map::new();
    // Internal capture always requests includeImage so normalize_ocu_result retains bytes for diffing;
    // run_wait_for_screen_change_with strips images from its own return value unless the caller opted in.
    out.insert("includeImage".to_string(), json!(true));
    for key in ["imageFormat", "imageQuality", "imageMaxWidth", "display", "screen"] {
        if let Some(v) = args.get(key) {
            out.insert(key.to_string(), v.clone());
        }
    }
    if crop_region_in_helper {
        if let Some(region) = args.get("region") {
            out.insert("region".to_string(), region.clone());
        }
    }
    if force_jpeg_if_unset && !out.contains_key("imageFormat") {
        out.insert("imageFormat".to_string(), json!("jpeg"));
    }
    out
}

#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn build_wait_screenshot_args(args: &Map<String, Value>, force_jpeg_if_unset: bool) -> Map<String, Value> {
    build_wait_screenshot_args_for_platform(args, force_jpeg_if_unset, false)
}

pub(super) fn strip_image_items(mut payload: ComputerUseResultPayload) -> ComputerUseResultPayload {
    payload
        .content
        .retain(|item| item.get("type").and_then(|v| v.as_str()) != Some("image"));
    payload
}

pub(super) fn parse_wait_screen_threshold(args: &Map<String, Value>) -> Result<f64, &'static str> {
    let t1 = args.get("threshold");
    let t2 = args.get("changeThreshold");
    if let (Some(v1), Some(v2)) = (t1, t2) {
        let Some(f1) = v1.as_f64().filter(|n| n.is_finite()) else {
            return Err("invalid_threshold");
        };
        let Some(f2) = v2.as_f64().filter(|n| n.is_finite()) else {
            return Err("invalid_threshold");
        };
        if f1 != f2 {
            return Err("conflicting_threshold");
        }
    }
    let Some(raw) = t1.or(t2) else {
        return Ok(COMPUTER_USE_WAIT_SCREEN_THRESHOLD_DEFAULT);
    };
    let Some(val) = raw.as_f64() else {
        return Err("invalid_threshold");
    };
    if !val.is_finite()
        || !(COMPUTER_USE_WAIT_SCREEN_THRESHOLD_MIN..=COMPUTER_USE_WAIT_SCREEN_THRESHOLD_MAX)
            .contains(&val)
    {
        return Err("invalid_threshold");
    }
    Ok(val)
}

pub(super) fn extract_screenshot_bytes(
    payload: &ComputerUseResultPayload,
) -> Result<(Vec<u8>, Value), &'static str> {
    let Some(item) = payload
        .content
        .iter()
        .find(|item| item.get("type").and_then(|v| v.as_str()) == Some("image"))
    else {
        return Err("missing_screenshot_image");
    };
    let Some(b64) = item.get("data").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
        return Err("missing_screenshot_image");
    };
    let bytes = BASE64_STANDARD
        .decode(b64)
        .map_err(|_| "invalid_screenshot_image")?;
    Ok((bytes, item.clone()))
}

pub(super) enum WaitScreenSleepAbort {
    Deadline,
    Cancelled,
    BackendLost(&'static str),
}

#[cfg_attr(not(test), allow(dead_code))]
pub(super) async fn run_wait_for_screen_change_with<FCapture, FutCapture, FWaitLost, FutWaitLost, FIsLost>(
    args: &Map<String, Value>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
    force_jpeg_if_unset: bool,
    capture_fn: FCapture,
    is_lost_fn: FIsLost,
    wait_lost_fn: FWaitLost,
) -> ComputerUseResultPayload
where
    FCapture: FnMut(Map<String, Value>, Instant) -> FutCapture,
    FutCapture: std::future::Future<Output = ComputerUseResultPayload>,
    FIsLost: Fn() -> bool,
    FWaitLost: Fn() -> FutWaitLost,
    FutWaitLost: std::future::Future<Output = ()>,
{
    run_wait_for_screen_change_with_options(
        args,
        deadline,
        cancel_rx,
        force_jpeg_if_unset,
        false,
        capture_fn,
        is_lost_fn,
        wait_lost_fn,
    )
    .await
}

pub(super) async fn run_wait_for_screen_change_with_options<FCapture, FutCapture, FWaitLost, FutWaitLost, FIsLost>(
    args: &Map<String, Value>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
    force_jpeg_if_unset: bool,
    crop_region_in_helper: bool,
    mut capture_fn: FCapture,
    is_lost_fn: FIsLost,
    wait_lost_fn: FWaitLost,
) -> ComputerUseResultPayload
where
    FCapture: FnMut(Map<String, Value>, Instant) -> FutCapture,
    FutCapture: std::future::Future<Output = ComputerUseResultPayload>,
    FIsLost: Fn() -> bool,
    FWaitLost: Fn() -> FutWaitLost,
    FutWaitLost: std::future::Future<Output = ()>,
{
    let started = Instant::now();
    let wait_timeout_ms = args
        .get("timeoutMs")
        .and_then(|v| v.as_u64())
        .unwrap_or(COMPUTER_USE_WAIT_SCREEN_TIMEOUT_DEFAULT_MS);
    let poll_interval_ms = args
        .get("pollIntervalMs")
        .and_then(|v| v.as_u64())
        .unwrap_or(COMPUTER_USE_WAIT_SCREEN_POLL_DEFAULT_MS);
    let threshold = match parse_wait_screen_threshold(args) {
        Ok(t) => t,
        Err(code) => return ComputerUseResultPayload::failure(code, false),
    };
    let include_image = args
        .get("includeImage")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let region = match args.get("region") {
        None => None,
        Some(v) => match parse_screen_region(v) {
            Some(r) => Some(r),
            None => return ComputerUseResultPayload::failure("invalid_region", false),
        },
    };
    let needs_pixel_diff = region.is_some() || threshold > 0.0;
    let capture_args = build_wait_screenshot_args_for_platform(
        args,
        force_jpeg_if_unset && needs_pixel_diff,
        crop_region_in_helper,
    );
    let sample_region = if crop_region_in_helper { None } else { region };
    let wait_deadline = std::cmp::min(deadline, started + Duration::from_millis(wait_timeout_ms));

    if cancel_rx.has_changed().unwrap_or(false) {
        return ComputerUseResultPayload::failure("authority_revoked", false);
    }
    if is_lost_fn() {
        return ComputerUseResultPayload::failure(KVM_ERROR_KVM_UNAVAILABLE, false);
    }
    if remaining_until(wait_deadline).is_zero() {
        return ComputerUseResultPayload::failure("screenshot_timeout", true);
    }

    let base_res = tokio::select! {
        _ = wait_cancel_changed(cancel_rx) => Err(WaitScreenSleepAbort::Cancelled),
        _ = wait_lost_fn() => Err(WaitScreenSleepAbort::BackendLost(KVM_ERROR_KVM_UNAVAILABLE)),
        res = tokio::time::timeout_at(
            tokio::time::Instant::from_std(wait_deadline),
            capture_fn(capture_args.clone(), wait_deadline),
        ) => match res {
            Ok(p) => Ok(p),
            Err(_) => Err(WaitScreenSleepAbort::Deadline),
        }
    };
    let base_payload = match base_res {
        Ok(p) => p,
        Err(WaitScreenSleepAbort::Deadline) => {
            return ComputerUseResultPayload::failure("screenshot_timeout", true);
        }
        Err(WaitScreenSleepAbort::Cancelled) => {
            return ComputerUseResultPayload::failure("authority_revoked", false);
        }
        Err(WaitScreenSleepAbort::BackendLost(code)) => {
            return ComputerUseResultPayload::failure(code, false);
        }
    };
    if cancel_rx.has_changed().unwrap_or(false) {
        return ComputerUseResultPayload::failure("authority_revoked", false);
    }
    if is_lost_fn() {
        return ComputerUseResultPayload::failure(KVM_ERROR_KVM_UNAVAILABLE, false);
    }
    if !base_payload.ok {
        return strip_image_items(base_payload);
    }
    if remaining_until(wait_deadline).is_zero() {
        return ComputerUseResultPayload::failure("screenshot_timeout", true);
    }
    let (base_bytes, mut last_image_item) = match extract_screenshot_bytes(&base_payload) {
        Ok(v) => v,
        Err(code) => return ComputerUseResultPayload::failure(code, false),
    };
    let baseline_sample = match sample_screen_frame(&base_bytes, sample_region, threshold) {
        Ok(s) => s,
        Err(code) => return ComputerUseResultPayload::failure(code, false),
    };
    if cancel_rx.has_changed().unwrap_or(false) {
        return ComputerUseResultPayload::failure("authority_revoked", false);
    }
    if is_lost_fn() {
        return ComputerUseResultPayload::failure(KVM_ERROR_KVM_UNAVAILABLE, false);
    }
    if remaining_until(wait_deadline).is_zero() {
        return ComputerUseResultPayload::failure("screenshot_timeout", true);
    }

    let mut last_sample = baseline_sample.clone();
    let mut samples: u64 = 1;
    let mut changed = false;
    let mut timed_out = false;
    let mut diff_ratio = 0.0f64;

    loop {
        if cancel_rx.has_changed().unwrap_or(false) {
            return ComputerUseResultPayload::failure("authority_revoked", false);
        }
        if is_lost_fn() {
            return ComputerUseResultPayload::failure(KVM_ERROR_KVM_UNAVAILABLE, false);
        }
        let rem = remaining_until(wait_deadline);
        if rem.is_zero() {
            timed_out = true;
            break;
        }
        let sleep_dur = std::cmp::min(Duration::from_millis(poll_interval_ms), rem);
        let sleep_res = tokio::select! {
            res = sleep_with_deadline_and_cancel(sleep_dur, wait_deadline, cancel_rx) => match res {
                Ok(()) => Ok(()),
                Err(BatchWaitAbort::Deadline) => Err(WaitScreenSleepAbort::Deadline),
                Err(BatchWaitAbort::Cancelled) => Err(WaitScreenSleepAbort::Cancelled),
            },
            _ = wait_lost_fn() => Err(WaitScreenSleepAbort::BackendLost(KVM_ERROR_KVM_UNAVAILABLE)),
        };
        match sleep_res {
            Ok(()) => {}
            Err(WaitScreenSleepAbort::Deadline) => {
                timed_out = true;
                break;
            }
            Err(WaitScreenSleepAbort::Cancelled) => {
                return ComputerUseResultPayload::failure("authority_revoked", false);
            }
            Err(WaitScreenSleepAbort::BackendLost(code)) => {
                return ComputerUseResultPayload::failure(code, false);
            }
        }
        if remaining_until(wait_deadline).is_zero() {
            timed_out = true;
            break;
        }
        let next_res = tokio::select! {
            _ = wait_cancel_changed(cancel_rx) => Err(WaitScreenSleepAbort::Cancelled),
            _ = wait_lost_fn() => Err(WaitScreenSleepAbort::BackendLost(KVM_ERROR_KVM_UNAVAILABLE)),
            res = tokio::time::timeout_at(
                tokio::time::Instant::from_std(wait_deadline),
                capture_fn(capture_args.clone(), wait_deadline),
            ) => match res {
                Ok(p) => Ok(p),
                Err(_) => Err(WaitScreenSleepAbort::Deadline),
            }
        };
        let next_payload = match next_res {
            Ok(p) => p,
            Err(WaitScreenSleepAbort::Deadline) => {
                timed_out = true;
                break;
            }
            Err(WaitScreenSleepAbort::Cancelled) => {
                return ComputerUseResultPayload::failure("authority_revoked", false);
            }
            Err(WaitScreenSleepAbort::BackendLost(code)) => {
                return ComputerUseResultPayload::failure(code, false);
            }
        };
        if cancel_rx.has_changed().unwrap_or(false) {
            return ComputerUseResultPayload::failure("authority_revoked", false);
        }
        if is_lost_fn() {
            return ComputerUseResultPayload::failure(KVM_ERROR_KVM_UNAVAILABLE, false);
        }
        if !next_payload.ok {
            if next_payload.timed_out && remaining_until(wait_deadline).is_zero() {
                timed_out = true;
                break;
            }
            return strip_image_items(next_payload);
        }
        if remaining_until(wait_deadline).is_zero() {
            timed_out = true;
            break;
        }
        let (next_bytes, next_image_item) = match extract_screenshot_bytes(&next_payload) {
            Ok(v) => v,
            Err(code) => return ComputerUseResultPayload::failure(code, false),
        };
        let next_sample = match sample_screen_frame(&next_bytes, sample_region, threshold) {
            Ok(s) => s,
            Err(code) => return ComputerUseResultPayload::failure(code, false),
        };
        if cancel_rx.has_changed().unwrap_or(false) {
            return ComputerUseResultPayload::failure("authority_revoked", false);
        }
        if is_lost_fn() {
            return ComputerUseResultPayload::failure(KVM_ERROR_KVM_UNAVAILABLE, false);
        }
        if remaining_until(wait_deadline).is_zero() {
            timed_out = true;
            break;
        }
        samples += 1;
        last_sample = next_sample;
        last_image_item = next_image_item;
        let (is_changed, ratio) = diff_screen_samples(&baseline_sample, &last_sample, threshold);
        diff_ratio = ratio;
        if is_changed {
            changed = true;
            break;
        }
    }

    let elapsed_ms = started.elapsed().as_millis() as u64;
    let body = json!({
        "ok": true,
        "changed": changed,
        "timedOut": timed_out,
        "elapsedMs": elapsed_ms,
        "samples": samples,
        "baselineHash": baseline_sample.hash(),
        "lastHash": last_sample.hash(),
        "diffRatio": diff_ratio,
    });
    let mut content = vec![json!({
        "type": "text",
        "text": body.to_string(),
    })];
    let mut truncated = false;
    if include_image {
        let img_bytes = last_image_item
            .get("data")
            .and_then(|v| v.as_str())
            .map(|s| s.len())
            .unwrap_or(0);
        if img_bytes <= COMPUTER_USE_MAX_IMAGE_BASE64_BYTES {
            content.push(last_image_item);
        } else {
            truncated = true;
        }
    }
    ComputerUseResultPayload {
        ok: true,
        content,
        error: None,
        timed_out: false,
        truncated,
    }
}

pub(super) fn is_computer_use_tool(tool: &str) -> bool {
    COMPUTER_USE_TOOLS.contains(&tool)
}

pub(super) fn is_browser_tool(tool: &str) -> bool {
    matches!(
        tool,
        "browser_open"
            | "browser_navigate"
            | "browser_snapshot"
            | "browser_click"
            | "browser_fill"
            | "browser_press"
            | "browser_evaluate"
            | "browser_batch"
            | "browser_close"
    )
}

pub(super) fn is_action_tool(tool: &str) -> bool {
    matches!(
        tool,
        "click"
            | "move"
            | "mouse_down"
            | "mouse_up"
            | "right_click"
            | "double_click"
            | "triple_click"
            | "middle_click"
            | "perform_secondary_action"
            | "scroll"
            | "drag"
            | "type"
            | "type_text"
            | "key"
            | "press_key"
            | "hold_key"
            | "set_value"
    )
}

pub(super) fn is_kvm_hardware_tool(tool: &str) -> bool {
    matches!(tool, KVM_OCU_TOOL_KVM_MSD | KVM_OCU_TOOL_KVM_ATX)
}

pub(super) fn is_kvm_routable_ocu_tool(tool: &str) -> bool {
    tool == KVM_OCU_TOOL_SCREENSHOT
        || tool == COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL
        || tool == crate::kvm::KVM_OCU_TOOL_ACCESSIBILITY_TREE
        || tool == "action_batch"
        || is_action_tool(tool)
}

pub(super) fn is_action_batch_step_tool(tool: &str) -> bool {
    is_action_tool(tool) || tool == "sleep"
}

pub(super) fn is_browser_batch_step_tool(tool: &str) -> bool {
    matches!(
        tool,
        "browser_navigate"
            | "browser_wait_for"
            | "browser_click"
            | "browser_fill"
            | "browser_press"
            | "browser_evaluate"
            | "sleep"
    )
}

pub(super) fn parse_return_state_after<'a>(
    args: &'a Map<String, Value>,
    default_mode: &'a str,
) -> Result<&'a str, &'static str> {
    match args.get("returnStateAfter") {
        None => Ok(default_mode),
        Some(Value::String(s)) if matches!(s.as_str(), "none" | "app_state" | "snapshot") => {
            Ok(s.as_str())
        }
        Some(_) => Err("invalid_returnStateAfter"),
    }
}

pub(super) fn parse_return_snapshot_after(
    args: &Map<String, Value>,
    default_value: bool,
) -> Result<bool, &'static str> {
    match args.get("returnSnapshotAfter") {
        None => Ok(default_value),
        Some(Value::Bool(b)) => Ok(*b),
        Some(_) => Err("invalid_returnSnapshotAfter"),
    }
}

pub(super) fn validate_sleep_ms(step: &Map<String, Value>, step_args: &Map<String, Value>) -> Result<u64, &'static str> {
    let args_ms = step_args.get("ms");
    let top_ms = step.get("ms");
    if let (Some(a), Some(t)) = (args_ms, top_ms) {
        if a != t {
            return Err("invalid_sleep_ms");
        }
    }
    let raw = args_ms.or(top_ms).ok_or("invalid_sleep_ms")?;
    let Some(ms) = raw.as_u64() else {
        return Err("invalid_sleep_ms");
    };
    if raw.as_f64().is_none() || !(COMPUTER_USE_BATCH_SLEEP_MIN_MS..=COMPUTER_USE_BATCH_SLEEP_MAX_MS).contains(&ms) {
        return Err("invalid_sleep_ms");
    }
    Ok(ms)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct StepDelayRange {
    pub(super) min_ms: u64,
    pub(super) max_ms: u64,
}

pub(super) fn parse_bounded_delay_spec(raw: &Value, min_bound: u64, max_bound: u64) -> Option<StepDelayRange> {
    if let Some(ms) = raw.as_u64() {
        if !(min_bound..=max_bound).contains(&ms) {
            return None;
        }
        return Some(StepDelayRange {
            min_ms: ms,
            max_ms: ms,
        });
    }
    if let Some(arr) = raw.as_array() {
        if arr.len() != 2 {
            return None;
        }
        let min_ms = arr[0].as_u64()?;
        let max_ms = arr[1].as_u64()?;
        if min_ms < min_bound || max_ms > max_bound || min_ms > max_ms {
            return None;
        }
        return Some(StepDelayRange { min_ms, max_ms });
    }
    None
}

pub(super) fn parse_step_delay_spec(raw: &Value) -> Option<StepDelayRange> {
    parse_bounded_delay_spec(
        raw,
        COMPUTER_USE_BATCH_STEP_DELAY_MIN_MS,
        COMPUTER_USE_BATCH_STEP_DELAY_MAX_MS,
    )
}

pub(super) fn parse_retry_delay_spec(raw: &Value) -> Option<StepDelayRange> {
    parse_bounded_delay_spec(
        raw,
        COMPUTER_USE_BATCH_RETRY_DELAY_MIN_MS,
        COMPUTER_USE_BATCH_RETRY_DELAY_MAX_MS,
    )
}

pub(super) fn resolve_batch_retry_delay_range(raw: Option<&Value>) -> StepDelayRange {
    raw.and_then(parse_retry_delay_spec).unwrap_or(StepDelayRange {
        min_ms: COMPUTER_USE_BATCH_RETRY_DELAY_DEFAULT_MS,
        max_ms: COMPUTER_USE_BATCH_RETRY_DELAY_DEFAULT_MS,
    })
}

pub(super) fn parse_batch_retries(raw: &Value) -> Option<u64> {
    let n = raw.as_u64()?;
    if !(COMPUTER_USE_BATCH_STEP_RETRIES_MIN..=COMPUTER_USE_BATCH_STEP_RETRIES_MAX).contains(&n) {
        return None;
    }
    Some(n)
}

pub(super) fn resolve_batch_explicit_retries(
    step_retries: Option<&Value>,
    top_level_step_retries: Option<&Value>,
) -> Option<u64> {
    if let Some(v) = step_retries {
        return parse_batch_retries(v);
    }
    top_level_step_retries.and_then(parse_batch_retries)
}

pub(super) fn extract_leading_batch_error_code(raw_error: &str) -> String {
    let mut s = raw_error.trim();
    if s.is_empty() {
        return String::new();
    }
    loop {
        let Some(colon_idx) = s.find(':') else {
            break;
        };
        let prefix = &s[..colon_idx];
        if prefix.ends_with("Error")
            && !prefix.is_empty()
            && prefix.chars().all(|c| c.is_ascii_alphabetic())
        {
            s = s[colon_idx + 1..].trim_start();
            continue;
        }
        break;
    }
    let end = s
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .unwrap_or(s.len());
    if end == 0 {
        return String::new();
    }
    s[..end].to_ascii_lowercase()
}

pub(super) fn is_cdp_timeout_batch_error(raw_error: &str) -> bool {
    extract_leading_batch_error_code(raw_error) == "browser_cdp_timeout"
}

pub(super) const DIRECT_INPUT_PARTIAL_DELIVERY_ERROR: &str = "direct_input_partial_delivery";

pub(super) fn is_hard_non_retryable_batch_error(raw_error: &str, error_code: Option<&str>) -> bool {
    let trimmed = raw_error.trim();
    let code = match error_code {
        Some(c) => c.to_ascii_lowercase(),
        None => extract_leading_batch_error_code(trimmed),
    };
    if code.is_empty() {
        return trimmed.eq_ignore_ascii_case("broken pipe");
    }
    if matches!(
        code.as_str(),
        "direct_input_partial_delivery"
            | "aborted"
            | "cancelled"
            | "authority_revoked"
            | "deadline_exceeded"
            | "browser_timeout"
            | "aborterror"
            | "kvm_auth_failed"
            | "browser_cdp_not_connected"
            | "browser_closed"
            | "target_closed"
            | "session_closed"
            | "pipe_closed"
            | "transport_closed"
            | "broken_pipe"
            | "invalid_selector"
            | "url_required"
            | "value_required"
            | "key_required"
            | "script_required"
            | "unsupported_step_tool"
            | "drag_duration_unsupported_platform"
            | "stoponwindowchange"
            | "window_changed"
            | "eof"
    ) || code == crate::kvm::KVM_ERROR_AUTH_FAILED
        || code == crate::kvm::KVM_ERROR_KVM_UNAVAILABLE
    {
        return true;
    }
    code.starts_with("invalid_")
        || code.starts_with("unexpected_")
        || code.starts_with("foreground_")
}

pub(super) fn is_safe_default_retryable_batch_error(
    step_tool: &str,
    raw_error: &str,
    error_code: Option<&str>,
) -> bool {
    if matches!(step_tool, "sleep" | "browser_evaluate" | "browser_navigate") {
        return false;
    }
    let code = match error_code {
        Some(c) => c.to_ascii_lowercase(),
        None => extract_leading_batch_error_code(raw_error),
    };
    if is_hard_non_retryable_batch_error(raw_error, Some(&code)) {
        return false;
    }
    if step_tool == "browser_wait_for" && code == "wait_timeout" {
        return true;
    }
    matches!(code.as_str(), "element_not_found" | "no_app_state")
}

pub(super) fn resolve_batch_step_max_retries(
    step_tool: &str,
    explicit_retries: Option<u64>,
    raw_error: &str,
    error_code: Option<&str>,
) -> u64 {
    if step_tool == "sleep" || is_hard_non_retryable_batch_error(raw_error, error_code) {
        return 0;
    }
    if let Some(explicit) = explicit_retries {
        return explicit;
    }
    if is_safe_default_retryable_batch_error(step_tool, raw_error, error_code) {
        COMPUTER_USE_BATCH_SAFE_DEFAULT_RETRIES
    } else {
        0
    }
}

pub(super) fn min_retry_step_margin_ms(step_tool: &str, step_args: &Map<String, Value>) -> u64 {
    if step_tool == "drag" {
        if let Some(d) = step_args.get("duration_ms").and_then(|v| v.as_i64()) {
            if d > 0 {
                return COMPUTER_USE_BATCH_RETRY_MIN_STEP_MARGIN_MS.max((d as u64).saturating_add(2_000));
            }
        }
    }
    COMPUTER_USE_BATCH_RETRY_MIN_STEP_MARGIN_MS
}

pub(super) fn resolve_batch_step_delay_range(
    step_idx: usize,
    step_tool: &str,
    prev_step_tool: Option<&str>,
    step_delay_before_ms: Option<&Value>,
    top_level_step_delay_ms: Option<&Value>,
) -> Option<StepDelayRange> {
    if let Some(raw) = step_delay_before_ms {
        return parse_step_delay_spec(raw);
    }
    if step_idx == 0 {
        return None;
    }
    if step_tool == "sleep" || prev_step_tool == Some("sleep") {
        return None;
    }
    top_level_step_delay_ms.and_then(parse_step_delay_spec)
}

pub(super) fn sample_step_delay_ms(range: Option<StepDelayRange>) -> u64 {
    let Some(r) = range else {
        return 0;
    };
    if r.min_ms == 0 && r.max_ms == 0 {
        return 0;
    }
    if r.min_ms == r.max_ms {
        return r.min_ms;
    }
    rand::thread_rng().gen_range(r.min_ms..=r.max_ms)
}

pub(super) fn validate_computer_use_arguments(
    tool: &str,
    args: &Map<String, Value>,
) -> Result<(), String> {
    if tool == "unlock_screen" {
        if !args.is_empty() {
            return Err("invalid_unlock_arguments".to_string());
        }
        return Ok(());
    }
    if let Some(raw_mode) = args.get("returnStateAfter") {
        if !(is_action_tool(tool) || tool == "action_batch") {
            return Err("invalid_returnStateAfter".to_string());
        }
        if !matches!(
            raw_mode.as_str(),
            Some("none" | "app_state" | "snapshot")
        ) {
            return Err("invalid_returnStateAfter".to_string());
        }
    }
    if let Some(raw_snap) = args.get("returnSnapshotAfter") {
        let allowed = matches!(
            tool,
            "browser_open"
                | "browser_navigate"
                | "browser_click"
                | "browser_fill"
                | "browser_press"
                | "browser_evaluate"
                | "browser_batch"
        );
        if !allowed || !raw_snap.is_boolean() {
            return Err("invalid_returnSnapshotAfter".to_string());
        }
    }
    if let Some(v) = args.get("includeImage") {
        if !v.is_boolean() {
            return Err("invalid_includeImage".to_string());
        }
    }
    if let Some(v) = args.get("includeState") {
        if !v.is_boolean() {
            return Err("invalid_includeState".to_string());
        }
    }
    if let Some(v) = args.get("imageFormat") {
        if !matches!(v.as_str(), Some("jpeg" | "png" | "webp")) {
            return Err("invalid_imageFormat".to_string());
        }
    }
    if let Some(v) = args.get("imageQuality") {
        let valid = v.as_f64().is_some_and(|n| n.is_finite() && (1.0..=100.0).contains(&n));
        if !valid {
            return Err("invalid_imageQuality".to_string());
        }
    }
    if let Some(v) = args.get("imageMaxWidth") {
        let valid = v.as_f64().is_some_and(|n| n.is_finite() && (320.0..=3840.0).contains(&n));
        if !valid {
            return Err("invalid_imageMaxWidth".to_string());
        }
    }
    if let Some(v) = args.get("maxNodes") {
        let valid = v.as_i64().is_some_and(|n| (1..=COMPUTER_USE_STATE_MAX_NODES).contains(&n));
        if !valid {
            return Err("invalid_maxNodes".to_string());
        }
    }
    if let Some(v) = args.get("maxDepth") {
        let valid = v.as_i64().is_some_and(|n| (1..=COMPUTER_USE_STATE_MAX_DEPTH).contains(&n));
        if !valid {
            return Err("invalid_maxDepth".to_string());
        }
    }
    if let Some(v) = args.get("snapshotId") {
        if !is_action_tool(tool)
            || !v.as_str().is_some_and(|s| {
                let t = s.trim();
                !t.is_empty() && t.len() <= 128
            })
        {
            return Err("invalid_snapshotId".to_string());
        }
    }

    if tool == "click" {
        if let Some(v) = args.get("smooth") {
            if !v.is_boolean() {
                return Err("invalid_smooth".to_string());
            }
        }
    } else if tool == "action_batch" {
        if let Some(v) = args.get("stopOnWindowChange") {
            if !v.is_boolean() {
                return Err("invalid_stopOnWindowChange".to_string());
            }
        }
        for key in ["expectedApp", "expectedWindowTitle", "app"] {
            if let Some(v) = args.get(key) {
                if !v.as_str().is_some_and(|s| !s.trim().is_empty()) {
                    return Err("invalid_arguments".to_string());
                }
            }
        }
        if let Some(v) = args.get("stepDelayMs") {
            if parse_step_delay_spec(v).is_none() {
                return Err("invalid_stepDelayMs".to_string());
            }
        }
        if let Some(v) = args.get("stepRetries") {
            if parse_batch_retries(v).is_none() {
                return Err("invalid_stepRetries".to_string());
            }
        }
        if let Some(v) = args.get("retryDelayMs") {
            if parse_retry_delay_spec(v).is_none() {
                return Err("invalid_retryDelayMs".to_string());
            }
        }
        let Some(steps) = args.get("steps").and_then(|v| v.as_array()) else {
            return Err("invalid_steps".to_string());
        };
        if steps.is_empty() || steps.len() > COMPUTER_USE_ACTION_BATCH_MAX_STEPS {
            return Err("invalid_steps".to_string());
        }
        for (idx, step_val) in steps.iter().enumerate() {
            let Some(step) = step_val.as_object() else {
                return Err("invalid_step".to_string());
            };
            if let Some(v) = step.get("delayBeforeMs") {
                if parse_step_delay_spec(v).is_none() {
                    return Err(format!("invalid_delayBeforeMs:{idx}"));
                }
            }
            if let Some(v) = step.get("retries") {
                if parse_batch_retries(v).is_none() {
                    return Err(format!("invalid_step_retries:{idx}"));
                }
            }
            let Some(step_tool) = step.get("tool").and_then(|v| v.as_str()) else {
                return Err("invalid_step_tool".to_string());
            };
            if !is_action_batch_step_tool(step_tool) {
                return Err("invalid_step_tool".to_string());
            }
            let empty = Map::new();
            let step_args = match step.get("arguments") {
                None => &empty,
                Some(Value::Object(m)) => m,
                Some(_) => return Err("invalid_step_arguments".to_string()),
            };
            if let Some(v) = step_args.get("snapshotId") {
                if step_tool == "sleep"
                    || !v.as_str().is_some_and(|s| {
                        let t = s.trim();
                        !t.is_empty() && t.len() <= 128
                    })
                {
                    return Err("invalid_snapshotId".to_string());
                }
            }
            if step_tool == "sleep" {
                let _ = validate_sleep_ms(step, step_args).map_err(str::to_string)?;
            } else if step_tool == "click" {
                if let Some(v) = step_args.get("smooth") {
                    if !v.is_boolean() {
                        return Err("invalid_smooth".to_string());
                    }
                }
            } else if step_tool == "drag" {
                if let Some(d_val) = step_args.get("duration_ms") {
                    let Some(d) = d_val.as_i64() else {
                        return Err("invalid_drag_duration_ms".to_string());
                    };
                    if !(COMPUTER_USE_DRAG_DURATION_MIN_MS..=COMPUTER_USE_DRAG_DURATION_MAX_MS)
                        .contains(&d)
                    {
                        return Err("invalid_drag_duration_ms".to_string());
                    }
                }
            }
        }
    } else if tool == "browser_batch" {
        for key in ["cdpEndpoint", "url"] {
            if let Some(v) = args.get(key) {
                if !v.as_str().is_some_and(|s| !s.trim().is_empty()) {
                    return Err("invalid_arguments".to_string());
                }
            }
        }
        if let Some(v) = args.get("stepDelayMs") {
            if parse_step_delay_spec(v).is_none() {
                return Err("invalid_stepDelayMs".to_string());
            }
        }
        if let Some(v) = args.get("stepRetries") {
            if parse_batch_retries(v).is_none() {
                return Err("invalid_stepRetries".to_string());
            }
        }
        if let Some(v) = args.get("retryDelayMs") {
            if parse_retry_delay_spec(v).is_none() {
                return Err("invalid_retryDelayMs".to_string());
            }
        }
        let Some(steps) = args.get("steps").and_then(|v| v.as_array()) else {
            return Err("invalid_steps".to_string());
        };
        if steps.is_empty() || steps.len() > COMPUTER_USE_BROWSER_BATCH_MAX_STEPS {
            return Err("invalid_steps".to_string());
        }
        for (idx, step_val) in steps.iter().enumerate() {
            let Some(step) = step_val.as_object() else {
                return Err("invalid_step".to_string());
            };
            if let Some(v) = step.get("delayBeforeMs") {
                if parse_step_delay_spec(v).is_none() {
                    return Err(format!("invalid_delayBeforeMs:{idx}"));
                }
            }
            if let Some(v) = step.get("retries") {
                if parse_batch_retries(v).is_none() {
                    return Err(format!("invalid_step_retries:{idx}"));
                }
            }
            let Some(step_tool) = step.get("tool").and_then(|v| v.as_str()) else {
                return Err("invalid_step_tool".to_string());
            };
            if !is_browser_batch_step_tool(step_tool) {
                return Err("invalid_step_tool".to_string());
            }
            let empty = Map::new();
            let step_args = match step.get("arguments") {
                None => &empty,
                Some(Value::Object(m)) => m,
                Some(_) => return Err("invalid_step_arguments".to_string()),
            };
            match step_tool {
                "sleep" => {
                    let _ = validate_sleep_ms(step, step_args).map_err(str::to_string)?;
                }
                "browser_wait_for" => {
                    if optional_nonempty_str(step_args, "selector").is_none()
                        && optional_nonempty_str(step_args, "text").is_none()
                    {
                        return Err("invalid_wait_target".to_string());
                    }
                    if let Some(wt_val) = step_args.get("timeoutMs") {
                        let Some(wt) = wt_val.as_u64() else {
                            return Err("invalid_wait_timeoutMs".to_string());
                        };
                        if !(COMPUTER_USE_BROWSER_WAIT_MIN_MS..=COMPUTER_USE_BROWSER_WAIT_MAX_MS)
                            .contains(&wt)
                        {
                            return Err("invalid_wait_timeoutMs".to_string());
                        }
                    }
                    if let Some(pi_val) = step_args.get("pollIntervalMs") {
                        let Some(pi) = pi_val.as_u64() else {
                            return Err("invalid_wait_pollIntervalMs".to_string());
                        };
                        if !(25..=1_000).contains(&pi) {
                            return Err("invalid_wait_pollIntervalMs".to_string());
                        }
                    }
                }
                "browser_navigate" => {
                    if optional_nonempty_str(step_args, "url").is_none() {
                        return Err("invalid_step_url".to_string());
                    }
                }
                "browser_click" => {
                    if optional_nonempty_str(step_args, "selector").is_none()
                        && optional_nonempty_str(step_args, "text").is_none()
                    {
                        return Err("invalid_step_target".to_string());
                    }
                }
                "browser_fill" => {
                    if step_args.get("value").and_then(|v| v.as_str()).is_none()
                        || (optional_nonempty_str(step_args, "selector").is_none()
                            && optional_nonempty_str(step_args, "text").is_none())
                    {
                        return Err("invalid_step_fill".to_string());
                    }
                }
                "browser_press" => {
                    if optional_nonempty_str(step_args, "key").is_none() {
                        return Err("invalid_step_key".to_string());
                    }
                }
                "browser_evaluate" => {
                    if optional_nonempty_str(step_args, "script").is_none() {
                        return Err("invalid_step_script".to_string());
                    }
                }
                _ => return Err("invalid_step_tool".to_string()),
            }
        }
    } else if tool == COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL {
        if let Some(v) = args.get("timeoutMs") {
            let Some(t) = v.as_u64() else {
                return Err("invalid_timeoutMs".to_string());
            };
            if !(COMPUTER_USE_WAIT_SCREEN_TIMEOUT_MIN_MS..=COMPUTER_USE_WAIT_SCREEN_TIMEOUT_MAX_MS)
                .contains(&t)
            {
                return Err("invalid_timeoutMs".to_string());
            }
        }
        if let Some(v) = args.get("pollIntervalMs") {
            let Some(p) = v.as_u64() else {
                return Err("invalid_pollIntervalMs".to_string());
            };
            if !(COMPUTER_USE_WAIT_SCREEN_POLL_MIN_MS..=COMPUTER_USE_WAIT_SCREEN_POLL_MAX_MS)
                .contains(&p)
            {
                return Err("invalid_pollIntervalMs".to_string());
            }
        }
        let _ = parse_wait_screen_threshold(args).map_err(str::to_string)?;
        if let Some(v) = args.get("region") {
            if parse_screen_region(v).is_none() {
                return Err("invalid_region".to_string());
            }
        }
    } else if tool == "screenshot" {
        if let Some(v) = args.get("app") {
            if !v.as_str().is_some_and(|s| !s.trim().is_empty()) {
                return Err("invalid_arguments".to_string());
            }
        }
        for key in ["display", "screen"] {
            if let Some(v) = args.get(key) {
                if v.as_u64().is_none() {
                    return Err("invalid_display".to_string());
                }
            }
        }
        if let Some(v) = args.get("region") {
            if parse_screen_region(v).is_none() {
                return Err("invalid_region".to_string());
            }
        }
    }

    Ok(())
}

pub(super) fn default_timeout_ms_for(tool: &str) -> u64 {
    if tool == "shell_session1" {
        COMPUTER_USE_SHELL_DEFAULT_TIMEOUT_MS
    } else {
        COMPUTER_USE_DEFAULT_TIMEOUT_MS
    }
}

pub(super) fn max_timeout_ms_for(tool: &str) -> u64 {
    if tool == "shell_session1" {
        COMPUTER_USE_SHELL_MAX_TIMEOUT_MS
    } else {
        COMPUTER_USE_MAX_TIMEOUT_MS
    }
}

pub(super) fn truncate_utf8_bytes(value: &str, max_bytes: usize) -> (String, bool) {
    if value.len() <= max_bytes {
        return (value.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    (value[..end].to_string(), true)
}

pub(super) fn clamp_i64(value: Option<&Value>, fallback: i64, min: i64, max: i64) -> i64 {
    value
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite())
        .map(|n| (n.round() as i64).clamp(min, max))
        .unwrap_or(fallback)
}

pub(super) fn optional_nonempty_str<'a>(args: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub(super) fn owner_key_from_frame(resource_owner: Option<&Value>) -> Result<String, &'static str> {
    let Some(raw) = resource_owner else {
        return Ok("unowned".to_string());
    };
    let Some(obj) = raw.as_object() else {
        return Err("invalid_resourceOwner");
    };
    if obj.len() != 3 {
        return Err("invalid_resourceOwner");
    }
    let Some(session_name) = obj.get("sessionName").and_then(|v| v.as_str()) else {
        return Err("invalid_resourceOwner");
    };
    let Some(session_instance_id) = obj.get("sessionInstanceId").and_then(|v| v.as_str()) else {
        return Err("invalid_resourceOwner");
    };
    let Some(runtime_epoch) = obj.get("runtimeEpoch").and_then(|v| v.as_str()) else {
        return Err("invalid_resourceOwner");
    };
    for part in [session_name, session_instance_id, runtime_epoch] {
        if part.is_empty() || part.len() > 512 {
            return Err("invalid_resourceOwner");
        }
    }
    Ok(
        serde_json::to_string(&[session_name, session_instance_id, runtime_epoch])
            .unwrap_or_else(|_| format!("{session_name}\0{session_instance_id}\0{runtime_epoch}")),
    )
}

#[derive(Debug, Clone)]
pub struct ValidatedComputerUseRequest {
    pub correlation_id: String,
    pub tool: String,
    pub arguments: Map<String, Value>,
    pub timeout_ms: u64,
    pub owner_key: String,
    pub ui_tree_blocklist: Option<Vec<String>>,
}

#[derive(Debug, Clone)]
pub struct ComputerUseResultPayload {
    pub ok: bool,
    pub content: Vec<Value>,
    pub error: Option<String>,
    pub timed_out: bool,
    pub truncated: bool,
}

impl ComputerUseResultPayload {
    pub(crate) fn success(content: Vec<Value>, truncated: bool) -> Self {
        Self {
            ok: true,
            content,
            error: None,
            timed_out: false,
            truncated,
        }
    }

    pub(crate) fn failure(error: impl Into<String>, timed_out: bool) -> Self {
        Self::failure_with_content(error, timed_out, Vec::new(), false)
    }

    pub(super) fn failure_with_content(
        error: impl Into<String>,
        timed_out: bool,
        content: Vec<Value>,
        extra_truncated: bool,
    ) -> Self {
        let raw = error.into();
        let trimmed = raw.trim();
        let msg = if trimmed.is_empty() {
            "computer use tool failed"
        } else {
            trimmed
        };
        let (cut, truncated) = truncate_utf8_bytes(msg, COMPUTER_USE_MAX_ERROR_BYTES);
        Self {
            ok: false,
            content,
            error: Some(if cut.is_empty() {
                "computer use tool failed".to_string()
            } else {
                cut
            }),
            timed_out,
            truncated: truncated || extra_truncated,
        }
    }

    pub(super) fn into_frame(self, correlation_id: &str, tool: &str, duration_ms: u64) -> Value {
        let mut obj = Map::new();
        obj.insert("type".to_string(), json!(COMPUTER_USE_RESULT_MSG));
        obj.insert("correlationId".to_string(), json!(correlation_id));
        obj.insert("ok".to_string(), json!(self.ok));
        obj.insert("tool".to_string(), json!(tool));
        obj.insert("content".to_string(), Value::Array(self.content));
        obj.insert("durationMs".to_string(), json!(duration_ms));
        if !self.ok {
            let err = self
                .error
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "computer use tool failed".to_string());
            obj.insert("error".to_string(), json!(err));
        }
        if self.timed_out {
            obj.insert("timedOut".to_string(), json!(true));
        }
        if self.truncated {
            obj.insert("truncated".to_string(), json!(true));
        }
        Value::Object(obj)
    }
}

pub fn validate_computer_use_frame(
    raw: &Value,
) -> Result<ValidatedComputerUseRequest, (Option<String>, String, String)> {
    let Some(obj) = raw.as_object() else {
        return Err((None, String::new(), "not_object".to_string()));
    };
    let cid = obj
        .get("correlationId")
        .and_then(|v| v.as_str())
        .filter(|s| {
            let count = s.chars().count();
            (8..=128).contains(&count)
        })
        .map(ToString::to_string);
    let raw_tool = obj
        .get("tool")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "type"
                | "correlationId"
                | "tool"
                | "arguments"
                | "timeoutMs"
                | "resourceOwner"
                | "uiTreeBlocklist"
        ) {
            return Err((cid, raw_tool, "unknown_field".to_string()));
        }
    }
    if obj.get("type").and_then(|v| v.as_str()) != Some(COMPUTER_USE_MSG) {
        return Err((cid, raw_tool, "invalid_type".to_string()));
    }
    let Some(correlation_id) = cid.clone() else {
        return Err((None, raw_tool, "invalid_correlationId".to_string()));
    };
    if !is_computer_use_tool(&raw_tool) {
        return Err((Some(correlation_id), raw_tool, "invalid_tool".to_string()));
    }

    let arguments = match obj.get("arguments") {
        None => Map::new(),
        Some(Value::Object(map)) => {
            let serialized = serde_json::to_string(map).unwrap_or_default();
            if serialized.len() > COMPUTER_USE_MAX_ARGUMENT_BYTES {
                return Err((Some(correlation_id), raw_tool, "arguments_too_large".to_string()));
            }
            map.clone()
        }
        Some(_) => return Err((Some(correlation_id), raw_tool, "invalid_arguments".to_string())),
    };
    if let Err(err_code) = validate_computer_use_arguments(&raw_tool, &arguments) {
        return Err((Some(correlation_id), raw_tool, err_code));
    }

    let max_t = max_timeout_ms_for(&raw_tool);
    let timeout_ms = match obj.get("timeoutMs") {
        None => default_timeout_ms_for(&raw_tool),
        Some(v) => {
            let Some(n) = v.as_u64() else {
                return Err((Some(correlation_id), raw_tool, "invalid_timeoutMs".to_string()));
            };
            if n < COMPUTER_USE_MIN_TIMEOUT_MS || n > max_t {
                return Err((Some(correlation_id), raw_tool, "invalid_timeoutMs".to_string()));
            }
            n
        }
    };

    let owner_key = match owner_key_from_frame(obj.get("resourceOwner")) {
        Ok(k) => k,
        Err(err_code) => return Err((Some(correlation_id), raw_tool, err_code.to_string())),
    };

    let ui_tree_blocklist = match obj.get("uiTreeBlocklist") {
        None => None,
        Some(Value::Array(items)) => {
            if items.len() > UI_TREE_BLOCKLIST_MAX_APPS {
                return Err((
                    Some(correlation_id),
                    raw_tool,
                    "invalid_uiTreeBlocklist".to_string(),
                ));
            }
            let mut parsed = Vec::with_capacity(items.len());
            for item in items {
                let Some(raw) = item.as_str() else {
                    return Err((
                        Some(correlation_id),
                        raw_tool,
                        "invalid_uiTreeBlocklist".to_string(),
                    ));
                };
                let trimmed = raw.trim();
                let char_len = trimmed.chars().count();
                if char_len == 0 || char_len > UI_TREE_BLOCKLIST_MAX_APP_LENGTH {
                    return Err((
                        Some(correlation_id),
                        raw_tool,
                        "invalid_uiTreeBlocklist".to_string(),
                    ));
                }
                parsed.push(trimmed.to_string());
            }
            Some(parsed)
        }
        Some(_) => {
            return Err((
                Some(correlation_id),
                raw_tool,
                "invalid_uiTreeBlocklist".to_string(),
            ));
        }
    };

    Ok(ValidatedComputerUseRequest {
        correlation_id,
        tool: raw_tool,
        arguments,
        timeout_ms,
        owner_key,
        ui_tree_blocklist,
    })
}

#[derive(Clone, Default)]
pub(super) struct BrowserCleanupTracker {
    pub(super) tasks: Arc<std::sync::Mutex<Vec<tokio::task::JoinHandle<()>>>>,
}

impl BrowserCleanupTracker {
    pub(super) fn spawn(&self, mut state: BrowserCleanupState) {
        state.kill_local_sync();
        if !state.needs_async_cleanup() {
            return;
        }
        let handle = tokio::spawn(async move {
            state.run().await;
        });
        if let Ok(mut guard) = self.tasks.lock() {
            guard.retain(|h| !h.is_finished());
            guard.push(handle);
        }
    }

    pub(super) async fn drain_all(&self, timeout_dur: Duration) {
        let handles: Vec<_> = self
            .tasks
            .lock()
            .map(|mut g| g.drain(..).collect())
            .unwrap_or_default();
        if handles.is_empty() {
            return;
        }
        let _ = tokio::time::timeout(timeout_dur, async {
            for h in handles {
                let _ = h.await;
            }
        })
        .await;
    }
}

#[cfg(target_os = "macos")]
pub(super) fn resolve_macos_native_ocu_binary(state_dir: Option<&Path>) -> Option<PathBuf> {
    if native_env_overridden() {
        return None;
    }
    resolve_open_computer_use_binary_for_unix_user(state_dir, None).ok()
}

pub(super) enum FastElementActionResult {
    Completed,
    RewriteScroll { x: f64, y: f64 },
}

