use super::*;


pub const COMPUTER_USE_MSG: &str = "computer.use";
pub const COMPUTER_USE_RESULT_MSG: &str = "computer.use_result";

pub const COMPUTER_USE_UI_TREE_BLOCKLIST_CAPABILITY: &str = "computer_use.ui_tree_blocklist.v1";
pub const DEFAULT_UI_TREE_BLOCKLIST_APPS: &[&str] = &["WeChat"];
pub const UI_TREE_BLOCKLIST_MAX_APPS: usize = 64;
pub const UI_TREE_BLOCKLIST_MAX_APP_LENGTH: usize = 80;
pub const UI_TREE_APP_BLOCKED_ERROR_PREFIX: &str = "ui_tree_app_blocked";
pub const UI_TREE_TARGET_UNVERIFIED_ERROR_PREFIX: &str = "ui_tree_target_unverified";
pub(super) const WECHAT_UI_TREE_ALIASES: &[&str] = &["wechat", "weixin", "微信", "com.tencent.xinwechat"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum UiTreePreflightOutcome {
    Allowed { canonical_app: Option<String> },
    Blocked(String),
    Unverified(String),
}

pub(super) fn strip_ascii_ci_suffix<'a>(raw: &'a str, suffix: &str) -> Option<&'a str> {
    let start = raw.len().checked_sub(suffix.len())?;
    let tail = raw.get(start..)?;
    tail.eq_ignore_ascii_case(suffix).then_some(&raw[..start])
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) fn strip_app_suffix_ascii_ci(raw: &str) -> &str {
    strip_ascii_ci_suffix(raw, ".app").unwrap_or(raw)
}

pub fn normalize_ui_tree_app_identifier(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = strip_ascii_ci_suffix(trimmed, ".exe")
        .or_else(|| strip_ascii_ci_suffix(trimmed, ".app"))
        .unwrap_or(trimmed);
    stripped.trim().to_lowercase()
}

pub fn default_ui_tree_blocklist() -> Vec<String> {
    DEFAULT_UI_TREE_BLOCKLIST_APPS
        .iter()
        .map(|s| (*s).to_string())
        .collect()
}

pub fn effective_ui_tree_blocklist(explicit: Option<&[String]>) -> Vec<String> {
    match explicit {
        None => default_ui_tree_blocklist(),
        Some(list) => list.to_vec(),
    }
}

pub(super) fn is_wechat_ui_tree_alias(normalized: &str) -> bool {
    WECHAT_UI_TREE_ALIASES.contains(&normalized)
}

pub fn expand_ui_tree_blocklist_for_platform(blocklist: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut add_wechat = false;
    for item in blocklist {
        let norm = normalize_ui_tree_app_identifier(item);
        if norm.is_empty() {
            continue;
        }
        if is_wechat_ui_tree_alias(&norm) {
            add_wechat = true;
        } else if !out.iter().any(|existing: &String| existing == &norm) {
            out.push(norm);
        }
    }
    if add_wechat {
        for alias in WECHAT_UI_TREE_ALIASES {
            if !out.iter().any(|existing: &String| existing == alias) {
                out.push((*alias).to_string());
            }
        }
    }
    out
}

pub fn match_blocked_ui_tree_app(
    candidates: &[Option<&str>],
    blocklist: &[String],
) -> Option<String> {
    if blocklist.is_empty() {
        return None;
    }
    let normalized_blocklist: Vec<String> = blocklist
        .iter()
        .map(|item| normalize_ui_tree_app_identifier(item))
        .filter(|s| !s.is_empty())
        .collect();
    if normalized_blocklist.is_empty() {
        return None;
    }
    let block_wechat = normalized_blocklist
        .iter()
        .any(|entry| is_wechat_ui_tree_alias(entry));
    for cand in candidates.iter().flatten() {
        let trimmed = cand.trim();
        let norm = normalize_ui_tree_app_identifier(trimmed);
        if norm.is_empty() {
            continue;
        }
        if (block_wechat && is_wechat_ui_tree_alias(&norm))
            || normalized_blocklist.iter().any(|entry| entry == &norm)
        {
            return Some(trimmed.to_string());
        }
    }
    None
}

pub fn format_ui_tree_app_blocked_error(matched: &str) -> String {
    format!("{UI_TREE_APP_BLOCKED_ERROR_PREFIX}:{matched}")
}

pub(super) fn is_ui_tree_app_blocked_error(err: &str) -> bool {
    let trimmed = err.trim();
    trimmed == UI_TREE_APP_BLOCKED_ERROR_PREFIX
        || trimmed.starts_with(&format!("{UI_TREE_APP_BLOCKED_ERROR_PREFIX}:"))
}

pub(super) fn extract_ui_tree_app_blocked_name(err: &str) -> String {
    let trimmed = err.trim();
    trimmed
        .strip_prefix(&format!("{UI_TREE_APP_BLOCKED_ERROR_PREFIX}:"))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("blocked_app")
        .to_string()
}

pub(super) fn ui_tree_app_blocked_payload(matched: &str) -> ComputerUseResultPayload {
    let code = format_ui_tree_app_blocked_error(matched);
    let note = format!(
        "{code}: UI tree scanning for \"{matched}\" is blocked by the user's UI tree blocklist. Do NOT retry accessibility_tree or get_app_state for this app; use screenshot or AIKVMbox instead."
    );
    ComputerUseResultPayload::failure_with_content(
        code,
        false,
        vec![json!({ "type": "text", "text": note })],
        false,
    )
}

pub(super) fn ui_tree_app_blocked_skip_note(matched: &str) -> String {
    format!(
        "{}: skipped trailing UI tree scan for \"{matched}\" (blocked by UI tree blocklist).",
        format_ui_tree_app_blocked_error(matched)
    )
}

pub(super) fn ui_tree_target_unverified_payload(reason: &str) -> ComputerUseResultPayload {
    let clean = reason.trim();
    let suffix = if clean.is_empty() { "target_identity_unavailable" } else { clean };
    let code = format!("{UI_TREE_TARGET_UNVERIFIED_ERROR_PREFIX}:{suffix}");
    let note = format!(
        "{code}: could not verify target app identity before UI tree scanning ({suffix}). Refusing to probe accessibility/UIA while the UI tree blocklist is active; use screenshot or AIKVMbox instead."
    );
    ComputerUseResultPayload::failure_with_content(
        code,
        false,
        vec![json!({ "type": "text", "text": note })],
        false,
    )
}

pub(super) fn ui_tree_target_unverified_skip_note(reason: &str) -> String {
    let clean = reason.trim();
    let suffix = if clean.is_empty() { "target_identity_unavailable" } else { clean };
    format!(
        "{UI_TREE_TARGET_UNVERIFIED_ERROR_PREFIX}:{suffix}: skipped trailing UI tree scan (could not verify target app identity)."
    )
}

pub(super) fn pin_app_into_args(args: &Map<String, Value>, canonical_app: Option<&str>) -> Map<String, Value> {
    let mut out = args.clone();
    if let Some(app) = canonical_app.map(str::trim).filter(|s| !s.is_empty()) {
        out.insert("app".to_string(), json!(app));
    }
    out
}

pub(super) fn build_blocked_snapshot_screenshot_args(args: &Map<String, Value>) -> Map<String, Value> {
    let mut shot_args = args.clone();
    for key in [
        "app",
        "windowTitle",
        "window_title",
        "windowId",
        "window_id",
        "returnStateAfter",
        "returnSnapshotAfter",
        "includeState",
        "includeImage",
        "maxNodes",
        "maxDepth",
    ] {
        shot_args.remove(key);
    }
    shot_args
}

pub(super) enum BlockedSnapshotOutcome {
    Captured(ComputerUseResultPayload),
    Revoked,
    Unavailable,
}

pub(super) fn is_cancel_revoked(rx: &watch::Receiver<u64>, initial_cancel_ver: u64) -> bool {
    *rx.borrow() != initial_cancel_ver || rx.has_changed().unwrap_or(false)
}

pub(super) async fn wait_cancel_revoked(rx: &mut watch::Receiver<u64>, initial_cancel_ver: u64) {
    if is_cancel_revoked(rx, initial_cancel_ver) {
        return;
    }
    loop {
        if rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
        if is_cancel_revoked(rx, initial_cancel_ver) {
            return;
        }
    }
}

pub(super) async fn capture_blocked_snapshot_screenshot(
    mgr: Option<&ComputerUseManager>,
    client: Option<&mut OcuMcpClient>,
    args: &Map<String, Value>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
    initial_cancel_ver: u64,
) -> BlockedSnapshotOutcome {
    if is_cancel_revoked(cancel_rx, initial_cancel_ver) {
        return BlockedSnapshotOutcome::Revoked;
    }
    let safe_shot_args = build_blocked_snapshot_screenshot_args(args);
    if let Some(m) = mgr {
        if let Some(shot_payload) = m
            .try_fast_screenshot(&safe_shot_args, deadline, cancel_rx)
            .await
        {
            if shot_payload.error.as_deref() == Some("authority_revoked")
                || is_cancel_revoked(cancel_rx, initial_cancel_ver)
            {
                return BlockedSnapshotOutcome::Revoked;
            }
            if shot_payload.ok {
                return BlockedSnapshotOutcome::Captured(shot_payload);
            }
        }
    }
    if is_cancel_revoked(cancel_rx, initial_cancel_ver) {
        return BlockedSnapshotOutcome::Revoked;
    }
    if let Some(c) = client {
        if remaining_until(deadline) > Duration::from_millis(100) {
            let forwarded = forwarded_ocu_args("screenshot", &safe_shot_args);
            let res = tokio::select! {
                r = c.request(
                    "tools/call",
                    json!({ "name": "screenshot", "arguments": forwarded }),
                    deadline,
                ) => r,
                _ = wait_cancel_revoked(cancel_rx, initial_cancel_ver) => {
                    return BlockedSnapshotOutcome::Revoked;
                }
            };
            if is_cancel_revoked(cancel_rx, initial_cancel_ver) {
                return BlockedSnapshotOutcome::Revoked;
            }
            if let Ok(raw) = res {
                let mut norm_args = safe_shot_args.clone();
                norm_args.insert("includeImage".to_string(), json!(true));
                let mut shot_payload = normalize_ocu_result("screenshot", &norm_args, &raw);
                if shot_payload.ok {
                    compress_desktop_images_if_needed(
                        &mut shot_payload,
                        &safe_shot_args,
                        deadline,
                        cancel_rx,
                    )
                    .await;
                    if is_cancel_revoked(cancel_rx, initial_cancel_ver) {
                        return BlockedSnapshotOutcome::Revoked;
                    }
                    return BlockedSnapshotOutcome::Captured(shot_payload);
                }
            }
        }
    }
    BlockedSnapshotOutcome::Unavailable
}

#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub(super) fn parse_x11_active_window_id(raw: &str) -> Option<String> {
    let after = raw.split('#').nth(1)?;
    let token = after.split(|c: char| c.is_whitespace() || c == ',').find(|s| !s.is_empty())?;
    let hex = token.strip_prefix("0x").or_else(|| token.strip_prefix("0X"))?;
    let val = u64::from_str_radix(hex, 16).ok()?;
    if val == 0 {
        return None;
    }
    Some(format!("0x{val:x}"))
}

#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub(super) fn parse_x11_wm_pid(raw: &str) -> Option<u32> {
    let after = raw.split('=').nth(1)?;
    let token = after.trim().split_whitespace().next()?;
    let pid = token.parse::<u32>().ok()?;
    (pid > 0).then_some(pid)
}

#[cfg(test)]
pub(super) type UiTreeForegroundTestFn =
    Arc<dyn Fn(Option<&str>) -> Option<(Option<String>, Option<String>)> + Send + Sync>;

#[cfg(test)]
pub(super) fn ui_tree_foreground_test_hook_slot() -> &'static std::sync::Mutex<Option<UiTreeForegroundTestFn>> {
    static SLOT: OnceLock<std::sync::Mutex<Option<UiTreeForegroundTestFn>>> = OnceLock::new();
    SLOT.get_or_init(|| std::sync::Mutex::new(None))
}

#[cfg(test)]
pub(super) type UiTreePreflightOverrideTestFn =
    Arc<dyn Fn(Option<&str>) -> Option<Result<UiTreePreflightOutcome, (String, bool)>> + Send + Sync>;

#[cfg(test)]
pub(super) fn ui_tree_preflight_override_test_hook_slot(
) -> &'static std::sync::Mutex<Option<UiTreePreflightOverrideTestFn>> {
    static SLOT: OnceLock<std::sync::Mutex<Option<UiTreePreflightOverrideTestFn>>> =
        OnceLock::new();
    SLOT.get_or_init(|| std::sync::Mutex::new(None))
}

