use crate::enrollment::ControlledNodeCredential;
use crate::extension::{RemoteDesktopBridge, TryRunIdleError};
use crate::kvm::{KvmPlugin, KVM_ERROR_KVM_UNAVAILABLE, KVM_OCU_TOOL_KVM_ATX, KVM_OCU_TOOL_KVM_MSD, KVM_OCU_TOOL_SCREENSHOT};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use rand::Rng as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
#[cfg(target_os = "linux")]
use crate::remote_desktop::linux_desktop::should_enable_linux_desktop_a11y_self_heal_env;
use crate::remote_desktop::linux_desktop::{
    CachedLinuxDesktopA11yStatus, LinuxDesktopA11yCoordination,
};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use tokio::sync::OwnedRwLockReadGuard;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader as AsyncBufReader};
use tokio::sync::{mpsc, oneshot, watch, Mutex, Semaphore};
use tokio_tungstenite::tungstenite::Message;
use uuid::Uuid;

pub const COMPUTER_USE_MSG: &str = "computer.use";
pub const COMPUTER_USE_RESULT_MSG: &str = "computer.use_result";

pub const COMPUTER_USE_DEFAULT_TIMEOUT_MS: u64 = 30_000;
pub const COMPUTER_USE_MIN_TIMEOUT_MS: u64 = 1_000;
pub const COMPUTER_USE_MAX_TIMEOUT_MS: u64 = 120_000;
pub const COMPUTER_USE_SHELL_DEFAULT_TIMEOUT_MS: u64 = 1_800_000;
pub const COMPUTER_USE_SHELL_MAX_TIMEOUT_MS: u64 = 3_600_000;
pub const COMPUTER_USE_SHELL_CONCURRENCY_LIMIT: usize = 8;
pub const COMPUTER_USE_MAX_ARGUMENT_BYTES: usize = 64 * 1024;
pub const COMPUTER_USE_MAX_TEXT_BYTES: usize = 256 * 1024;
pub const COMPUTER_USE_MAX_IMAGE_BASE64_BYTES: usize = 2 * 1024 * 1024;
pub const COMPUTER_USE_MAX_ERROR_BYTES: usize = 8 * 1024;
pub const SHELL_SESSION1_OUTPUT_MAX_BYTES: usize = 96 * 1024;
pub const COMPUTER_USE_DRAG_DURATION_MIN_MS: i64 = 100;
pub const COMPUTER_USE_DRAG_DURATION_MAX_MS: i64 = 20_000;
const COMPUTER_USE_STATE_DEFAULT_MAX_NODES: i64 = 200;
const COMPUTER_USE_STATE_MAX_NODES: i64 = 1_500;
const COMPUTER_USE_STATE_DEFAULT_MAX_DEPTH: i64 = 20;
const COMPUTER_USE_STATE_MAX_DEPTH: i64 = 80;
const COMPUTER_USE_BROWSER_SNAPSHOT_DEFAULT_MAX_NODES: i64 = 80;
const MAX_BROWSER_OWNERS: usize = 8;

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_AIDESK_APP_NAME: &str = "aiDesk.to by IM.codes.app";
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_COMPUTER_USE_APP_NAME: &str = "Open Computer Use.app";
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_AIDESK_EXECUTABLE: &str = "aidesk-agent";
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_COMPUTER_USE_EXECUTABLE: &str = "OpenComputerUse";
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_COMPUTER_USE_LEGACY_EXECUTABLE: &str = "OpenComputerUseLegacy";
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const MACOS_SONOMA_DARWIN_MAJOR: u32 = 23;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
struct TrustedMacosBrowserSpec {
    path: String,
    bundle_id: String,
    team_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserCdpConfig {
    #[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
    trusted_macos_browsers: Vec<TrustedMacosBrowserSpec>,
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn browser_cdp_config() -> &'static BrowserCdpConfig {
    static CONFIG: OnceLock<BrowserCdpConfig> = OnceLock::new();
    CONFIG.get_or_init(|| {
        serde_json::from_str(include_str!("../../../shared/browser-cdp-config.json"))
            .expect("valid shared/browser-cdp-config.json")
    })
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn trusted_macos_browser_specs() -> &'static [TrustedMacosBrowserSpec] {
    &browser_cdp_config().trusted_macos_browsers
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn find_trusted_macos_browser_spec(binary: &Path) -> Option<&'static TrustedMacosBrowserSpec> {
    use std::path::Component;
    if !binary.is_absolute() {
        return None;
    }
    let raw = binary.to_str()?;
    if raw.contains('\0')
        || binary
            .components()
            .any(|c| matches!(c, Component::CurDir | Component::ParentDir))
    {
        return None;
    }
    trusted_macos_browser_specs()
        .iter()
        .find(|spec| spec.path == raw)
}

fn extract_ua_token_version<'a>(user_agent: &'a str, prefix: &str) -> Option<&'a str> {
    let idx = user_agent.find(prefix)?;
    let rest = &user_agent[idx + prefix.len()..];
    let len = rest
        .bytes()
        .take_while(|b| b.is_ascii_digit() || *b == b'.')
        .count();
    let ver = &rest[..len];
    let valid = !ver.is_empty()
        && ver.as_bytes()[0].is_ascii_digit()
        && !ver.ends_with('.')
        && !ver.contains("..");
    valid.then_some(ver)
}

pub fn build_browser_user_agent_metadata(user_agent: &str) -> Option<Value> {
    let chrome_full = extract_ua_token_version(user_agent, "Chrome/");
    let edge_full = extract_ua_token_version(user_agent, "Edg/");
    if chrome_full.is_none() && edge_full.is_none() {
        return None;
    }
    let primary_full = edge_full.or(chrome_full).unwrap_or("131.0.0.0");
    let chrome_full_resolved = chrome_full.unwrap_or(primary_full);
    let primary_major = primary_full.split('.').next().filter(|s| !s.is_empty()).unwrap_or("131");
    let chrome_major = chrome_full_resolved
        .split('.')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(primary_major);
    let primary_brand = if edge_full.is_some() {
        "Microsoft Edge"
    } else {
        "Google Chrome"
    };

    let is_android = user_agent.contains("Android");
    let is_windows = user_agent.contains("Windows");
    let is_mac = user_agent.contains("Macintosh") || user_agent.contains("Mac OS X");
    let (platform, platform_version) = if is_android {
        ("Android", "14.0.0")
    } else if is_windows {
        ("Windows", "10.0.0")
    } else if is_mac {
        ("macOS", "15.0.0")
    } else {
        ("Linux", "")
    };

    let architecture = if is_windows {
        let lower = user_agent.to_ascii_lowercase();
        if lower.contains("arm") || lower.contains("aarch64") {
            "arm"
        } else {
            "x86"
        }
    } else if is_android || matches!(std::env::consts::ARCH, "aarch64" | "arm") {
        "arm"
    } else {
        "x86"
    };

    Some(json!({
        "brands": [
            { "brand": "Chromium", "version": chrome_major },
            { "brand": primary_brand, "version": primary_major },
            { "brand": "Not_A Brand", "version": "24" }
        ],
        "fullVersionList": [
            { "brand": "Chromium", "version": chrome_full_resolved },
            { "brand": primary_brand, "version": primary_full },
            { "brand": "Not_A Brand", "version": "24.0.0.0" }
        ],
        "platform": platform,
        "platformVersion": platform_version,
        "architecture": architecture,
        "model": "",
        "mobile": is_android && user_agent.contains("Mobile"),
        "bitness": "64",
        "wow64": false
    }))
}

pub const COMPUTER_USE_TOOLS: &[&str] = &[
    "list_apps",
    "get_app_state",
    "accessibility_tree",
    "screenshot",
    "click",
    "move",
    "mouse_down",
    "mouse_up",
    "right_click",
    "double_click",
    "triple_click",
    "middle_click",
    "perform_secondary_action",
    "scroll",
    "drag",
    "type",
    "type_text",
    "key",
    "press_key",
    "hold_key",
    "set_value",
    "action_batch",
    "shell_session1",
    "browser_open",
    "browser_navigate",
    "browser_snapshot",
    "browser_click",
    "browser_fill",
    "browser_press",
    "browser_evaluate",
    "browser_batch",
    "browser_close",
    "unlock_screen",
    KVM_OCU_TOOL_KVM_MSD,
    KVM_OCU_TOOL_KVM_ATX,
];

pub const COMPUTER_USE_UNLOCK_SCREEN_MAX_ATTEMPTS: u32 = 3;
pub const COMPUTER_USE_UNLOCK_SCREEN_LOCKOUT_MS: u64 = 15 * 60 * 1_000;
const COMPUTER_USE_UNLOCK_ATTEMPTS_FILE: &str = "mcp-unlock-attempts.json";
const COMPUTER_USE_UNLOCK_POLL_MAX_MS: u64 = 10_000;
const COMPUTER_USE_UNLOCK_POLL_INTERVAL_MS: u64 = 250;

pub const COMPUTER_USE_ACTION_BATCH_MAX_STEPS: usize = 12;
pub const COMPUTER_USE_BROWSER_BATCH_MAX_STEPS: usize = 16;
pub const COMPUTER_USE_BATCH_SLEEP_MIN_MS: u64 = 10;
pub const COMPUTER_USE_BATCH_SLEEP_MAX_MS: u64 = 2_000;
pub const COMPUTER_USE_BATCH_STEP_DELAY_MIN_MS: u64 = 0;
pub const COMPUTER_USE_BATCH_STEP_DELAY_MAX_MS: u64 = 10_000;
pub const COMPUTER_USE_BROWSER_WAIT_MIN_MS: u64 = 100;
pub const COMPUTER_USE_BROWSER_WAIT_MAX_MS: u64 = 10_000;
pub const COMPUTER_USE_BROWSER_WAIT_DEFAULT_MS: u64 = 3_000;

fn is_computer_use_tool(tool: &str) -> bool {
    COMPUTER_USE_TOOLS.contains(&tool)
}

fn is_browser_tool(tool: &str) -> bool {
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

fn is_action_tool(tool: &str) -> bool {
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

fn is_kvm_hardware_tool(tool: &str) -> bool {
    matches!(tool, KVM_OCU_TOOL_KVM_MSD | KVM_OCU_TOOL_KVM_ATX)
}

fn is_kvm_routable_ocu_tool(tool: &str) -> bool {
    tool == KVM_OCU_TOOL_SCREENSHOT
        || tool == crate::kvm::KVM_OCU_TOOL_ACCESSIBILITY_TREE
        || tool == "action_batch"
        || is_action_tool(tool)
}

fn is_action_batch_step_tool(tool: &str) -> bool {
    is_action_tool(tool) || tool == "sleep"
}

fn is_browser_batch_step_tool(tool: &str) -> bool {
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

fn parse_return_state_after<'a>(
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

fn parse_return_snapshot_after(
    args: &Map<String, Value>,
    default_value: bool,
) -> Result<bool, &'static str> {
    match args.get("returnSnapshotAfter") {
        None => Ok(default_value),
        Some(Value::Bool(b)) => Ok(*b),
        Some(_) => Err("invalid_returnSnapshotAfter"),
    }
}

fn validate_sleep_ms(step: &Map<String, Value>, step_args: &Map<String, Value>) -> Result<u64, &'static str> {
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
struct StepDelayRange {
    min_ms: u64,
    max_ms: u64,
}

fn parse_step_delay_spec(raw: &Value) -> Option<StepDelayRange> {
    if let Some(ms) = raw.as_u64() {
        if !(COMPUTER_USE_BATCH_STEP_DELAY_MIN_MS..=COMPUTER_USE_BATCH_STEP_DELAY_MAX_MS).contains(&ms)
        {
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
        if min_ms < COMPUTER_USE_BATCH_STEP_DELAY_MIN_MS
            || max_ms > COMPUTER_USE_BATCH_STEP_DELAY_MAX_MS
            || min_ms > max_ms
        {
            return None;
        }
        return Some(StepDelayRange { min_ms, max_ms });
    }
    None
}

fn resolve_batch_step_delay_range(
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

fn sample_step_delay_ms(range: Option<StepDelayRange>) -> u64 {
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

fn validate_computer_use_arguments(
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

    if tool == "action_batch" {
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
            if step_tool == "sleep" {
                let _ = validate_sleep_ms(step, step_args).map_err(str::to_string)?;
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
    }

    Ok(())
}

fn default_timeout_ms_for(tool: &str) -> u64 {
    if tool == "shell_session1" {
        COMPUTER_USE_SHELL_DEFAULT_TIMEOUT_MS
    } else {
        COMPUTER_USE_DEFAULT_TIMEOUT_MS
    }
}

fn max_timeout_ms_for(tool: &str) -> u64 {
    if tool == "shell_session1" {
        COMPUTER_USE_SHELL_MAX_TIMEOUT_MS
    } else {
        COMPUTER_USE_MAX_TIMEOUT_MS
    }
}

fn truncate_utf8_bytes(value: &str, max_bytes: usize) -> (String, bool) {
    if value.len() <= max_bytes {
        return (value.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    (value[..end].to_string(), true)
}

fn clamp_i64(value: Option<&Value>, fallback: i64, min: i64, max: i64) -> i64 {
    value
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite())
        .map(|n| (n.round() as i64).clamp(min, max))
        .unwrap_or(fallback)
}

fn optional_nonempty_str<'a>(args: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn owner_key_from_frame(resource_owner: Option<&Value>) -> Result<String, &'static str> {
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

    fn failure_with_content(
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

    fn into_frame(self, correlation_id: &str, tool: &str, duration_ms: u64) -> Value {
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
            "type" | "correlationId" | "tool" | "arguments" | "timeoutMs" | "resourceOwner"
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

    Ok(ValidatedComputerUseRequest {
        correlation_id,
        tool: raw_tool,
        arguments,
        timeout_ms,
        owner_key,
    })
}

#[derive(Clone, Default)]
struct BrowserCleanupTracker {
    tasks: Arc<std::sync::Mutex<Vec<tokio::task::JoinHandle<()>>>>,
}

impl BrowserCleanupTracker {
    fn spawn(&self, mut state: BrowserCleanupState) {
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

    async fn drain_all(&self, timeout_dur: Duration) {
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

pub struct ComputerUseManager {
    shell_sem: Arc<Semaphore>,
    cancel_tx: watch::Sender<u64>,
    browsers: Arc<Mutex<HashMap<String, Arc<Mutex<BrowserController>>>>>,
    browser_order: Arc<Mutex<Vec<String>>>,
    browser_cleanups: BrowserCleanupTracker,
    ocu_client: Arc<Mutex<Option<OcuMcpClient>>>,
    ocu_provision_lock: Arc<Mutex<()>>,
    unlock_mutex: Arc<Mutex<()>>,
    state_dir: Option<PathBuf>,
    cred_shared: Option<Arc<Mutex<ControlledNodeCredential>>>,
    remote_desktop_bridge: Option<Arc<dyn RemoteDesktopBridge>>,
    kvm_plugin: Option<Arc<KvmPlugin>>,
    linux_a11y_coord: Arc<LinuxDesktopA11yCoordination>,
    #[cfg(test)]
    test_allow_headless_linux_ocu: bool,
    #[cfg(test)]
    pub(crate) test_force_missing_desktop_ocu: bool,
    #[cfg(test)]
    test_unlock_backend: Option<Arc<dyn TestUnlockBackend>>,
}

struct ActiveDesktopOpGuard {
    _read_guard: OwnedRwLockReadGuard<()>,
}

async fn acquire_desktop_op_guard(
    coord: &Arc<LinuxDesktopA11yCoordination>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<ActiveDesktopOpGuard, (&'static str, String)> {
    tokio::select! {
        _ = wait_cancel_changed(cancel_rx) => {
            Err(("authority_revoked", "authority_revoked".to_string()))
        }
        res = tokio::time::timeout_at(
            tokio::time::Instant::from_std(deadline),
            Arc::clone(&coord.desktop_op_gate).read_owned(),
        ) => {
            match res {
                Ok(guard) => Ok(ActiveDesktopOpGuard { _read_guard: guard }),
                Err(_) => Err(("timeout", "linux_desktop_restarting_timeout".to_string())),
            }
        }
    }
}

impl Default for ComputerUseManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ComputerUseManager {
    pub fn new() -> Self {
        let (cancel_tx, _) = watch::channel(0u64);
        Self {
            shell_sem: Arc::new(Semaphore::new(COMPUTER_USE_SHELL_CONCURRENCY_LIMIT)),
            cancel_tx,
            browsers: Arc::new(Mutex::new(HashMap::new())),
            browser_order: Arc::new(Mutex::new(Vec::new())),
            browser_cleanups: BrowserCleanupTracker::default(),
            ocu_client: Arc::new(Mutex::new(None)),
            ocu_provision_lock: Arc::new(Mutex::new(())),
            unlock_mutex: Arc::new(Mutex::new(())),
            state_dir: None,
            cred_shared: None,
            remote_desktop_bridge: None,
            kvm_plugin: None,
            linux_a11y_coord: Arc::new(LinuxDesktopA11yCoordination::new()),
            #[cfg(test)]
            test_allow_headless_linux_ocu: false,
            #[cfg(test)]
            test_force_missing_desktop_ocu: false,
            #[cfg(test)]
            test_unlock_backend: None,
        }
    }

    pub fn with_provisioning(
        state_dir: PathBuf,
        cred_shared: Arc<Mutex<ControlledNodeCredential>>,
    ) -> Self {
        let mut mgr = Self::new();
        mgr.linux_a11y_coord = Arc::new(LinuxDesktopA11yCoordination::from_state_dir(&state_dir));
        mgr.state_dir = Some(state_dir);
        mgr.cred_shared = Some(cred_shared);
        mgr
    }

    pub fn with_remote_desktop_bridge(mut self, bridge: Arc<dyn RemoteDesktopBridge>) -> Self {
        self.remote_desktop_bridge = Some(bridge);
        self
    }

    pub fn with_kvm_plugin(mut self, kvm: Arc<KvmPlugin>) -> Self {
        self.kvm_plugin = Some(kvm);
        self
    }

    pub fn with_linux_a11y_coordination(mut self, coord: Arc<LinuxDesktopA11yCoordination>) -> Self {
        self.linux_a11y_coord = coord;
        self
    }

    pub async fn dispatch(
        self: &Arc<Self>,
        frame: Value,
        out_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        let req = match validate_computer_use_frame(&frame) {
            Ok(req) => req,
            Err((Some(cid), raw_tool, err_code)) => {
                // `shared/computer-use.ts` requires `tool` in `computer.use_result` to be a
                // valid member of `COMPUTER_USE_TOOLS`; otherwise WsBridge drops the result.
                // Use a benign read-only placeholder when the requested tool name was invalid.
                let tool = if is_computer_use_tool(&raw_tool) {
                    raw_tool
                } else {
                    "list_apps".to_string()
                };
                if *auth_rx.borrow() {
                    let reply = ComputerUseResultPayload::failure(err_code, false)
                        .into_frame(&cid, &tool, 0);
                    let _ = out_tx.send(reply);
                }
                return;
            }
            Err((None, _, err_code)) => {
                eprintln!("imcodes-edge: ignored invalid computer.use frame ({err_code})");
                return;
            }
        };

        let mgr = Arc::clone(self);
        let cancel_rx = self.cancel_tx.subscribe();
        let expected_kvm_conn_gen = self.kvm_plugin.as_ref().map(|k| k.current_conn_gen());
        let deadline = Instant::now() + Duration::from_millis(req.timeout_ms);
        tokio::spawn(async move {
            let started = Instant::now();
            let cid = req.correlation_id.clone();
            let tool = req.tool.clone();
            let owner_diag: String = req.owner_key.chars().take(64).collect();
            if let Some(dir) = mgr.state_dir.as_deref() {
                crate::remote_desktop::append_computer_use_diagnostic_event(
                    dir,
                    "tool_start",
                    json!({
                        "correlationId": cid.chars().take(64).collect::<String>(),
                        "tool": tool,
                        "ownerKey": owner_diag,
                    }),
                );
            }
            let payload = mgr
                .execute(
                    req,
                    deadline,
                    cancel_rx,
                    auth_rx.clone(),
                    expected_kvm_conn_gen,
                )
                .await;
            let duration_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
            if let Some(dir) = mgr.state_dir.as_deref() {
                let mut end_obj = serde_json::Map::new();
                end_obj.insert(
                    "correlationId".to_string(),
                    json!(cid.chars().take(64).collect::<String>()),
                );
                end_obj.insert("tool".to_string(), json!(tool));
                end_obj.insert("ok".to_string(), json!(payload.ok));
                end_obj.insert("truncated".to_string(), json!(payload.truncated));
                end_obj.insert("timedOut".to_string(), json!(payload.timed_out));
                end_obj.insert("durationMs".to_string(), json!(duration_ms));
                if let Some(err) = payload.error.as_deref() {
                    let err_summary = crate::remote_desktop::summarize_diag_error(err);
                    end_obj.insert(
                        "errorCategory".to_string(),
                        json!(err_summary.category),
                    );
                    if let Some(code) = err_summary.code {
                        end_obj.insert("errorCode".to_string(), json!(code));
                    }
                    end_obj.insert(
                        "errorByteLen".to_string(),
                        json!(err_summary.byte_len),
                    );
                }
                crate::remote_desktop::append_computer_use_diagnostic_event(
                    dir,
                    "tool_end",
                    Value::Object(end_obj),
                );
            }
            if *auth_rx.borrow() {
                let _ = out_tx.send(payload.into_frame(&cid, &tool, duration_ms));
            }
        });
    }

    pub async fn cancel_all(&self) {
        let next = self.cancel_tx.borrow().wrapping_add(1);
        let _ = self.cancel_tx.send(next);

        let all_browsers: Vec<Arc<Mutex<BrowserController>>> = {
            let mut map = self.browsers.lock().await;
            let mut order = self.browser_order.lock().await;
            order.clear();
            map.drain().map(|(_, v)| v).collect()
        };
        for ctrl in all_browsers {
            let mut guard = ctrl.lock().await;
            let state = guard.take_cleanup_state();
            self.browser_cleanups.spawn(state);
        }
        self.browser_cleanups.drain_all(Duration::from_secs(2)).await;
        let mut ocu = self.ocu_client.lock().await;
        if let Some(mut client) = ocu.take() {
            client.close_with_reason("cancel_all").await;
        }
    }

    async fn configured_bound_user(&self) -> Option<String> {
        let cs = self.cred_shared.as_ref()?;
        cs.lock().await.bound_user.clone()
    }

    async fn acquire_mutex_with_deadline<'a, T>(
        mutex: &'a Mutex<T>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
        timeout_err: &str,
    ) -> Result<tokio::sync::MutexGuard<'a, T>, (&'static str, String)> {
        tokio::select! {
            _ = wait_cancel_changed(cancel_rx) => Err(("authority_revoked", "authority_revoked".to_string())),
            res = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), mutex.lock()) => {
                match res {
                    Ok(g) => Ok(g),
                    Err(_) => Err(("timeout", timeout_err.to_string())),
                }
            }
        }
    }

    async fn has_desktop_ocu_helper(&self) -> bool {
        #[cfg(test)]
        if self.test_force_missing_desktop_ocu {
            return false;
        }
        let state_dir = self.state_dir.as_deref();
        #[cfg(target_os = "linux")]
        {
            let bound_user = self.configured_bound_user().await;
            let user_ids = resolve_linux_ocu_spawn_context(bound_user.as_deref(), false)
                .await
                .ok()
                .and_then(|ctx| ctx.user.map(|u| (u.uid, u.gid)));
            resolve_open_computer_use_binary_for_unix_user(state_dir, user_ids).is_ok()
        }
        #[cfg(not(target_os = "linux"))]
        {
            resolve_open_computer_use_binary_for_unix_user(state_dir, None).is_ok()
        }
    }

    #[cfg(test)]
    pub async fn run_kvm_tool_for_test(
        &self,
        tool: &str,
        args: &Map<String, Value>,
        timeout_dur: Duration,
        mut cancel_rx: watch::Receiver<u64>,
    ) -> ComputerUseResultPayload {
        let (_auth_tx, auth_rx) = watch::channel(true);
        let expected_conn_gen = self.kvm_plugin.as_ref().map(|k| k.current_conn_gen());
        let deadline = Instant::now() + timeout_dur;
        if tool == "action_batch" {
            return match run_ocu_action_batch(
                ActionBatchBackend::Kvm {
                    manager: self,
                    auth_rx,
                    expected_conn_gen,
                },
                args,
                deadline,
                &mut cancel_rx,
            )
            .await
            {
                Ok((payload, _)) => payload,
                Err(e) => {
                    let timed_out = e.contains("timeout");
                    ComputerUseResultPayload::failure(e, timed_out)
                }
            };
        }
        self.run_kvm_tool(tool, args, deadline, cancel_rx, auth_rx, expected_conn_gen)
            .await
    }

    async fn run_kvm_tool(
        &self,
        tool: &str,
        args: &Map<String, Value>,
        deadline: Instant,
        mut cancel_rx: watch::Receiver<u64>,
        mut auth_rx: watch::Receiver<bool>,
        expected_conn_gen: Option<u64>,
    ) -> ComputerUseResultPayload {
        let Some(kvm) = self.kvm_plugin.as_ref() else {
            return ComputerUseResultPayload::failure(KVM_ERROR_KVM_UNAVAILABLE, false);
        };
        if !*auth_rx.borrow() || expected_conn_gen.is_some_and(|g| g != kvm.current_conn_gen()) {
            return ComputerUseResultPayload::failure(
                crate::kvm::KVM_ERROR_KVM_UNAVAILABLE,
                false,
            );
        }
        let mut conn_watch_rx = kvm.subscribe_conn_gen();
        if expected_conn_gen.is_some_and(|g| g != *conn_watch_rx.borrow()) {
            return ComputerUseResultPayload::failure(
                crate::kvm::KVM_ERROR_KVM_UNAVAILABLE,
                false,
            );
        }
        let hid_cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let outcome = tokio::select! {
            _ = wait_cancel_changed(&mut cancel_rx) => {
                Err(("authority_revoked", false))
            }
            _ = async {
                while *auth_rx.borrow() {
                    if auth_rx.changed().await.is_err() {
                        break;
                    }
                }
            } => {
                Err((crate::kvm::KVM_ERROR_KVM_UNAVAILABLE, false))
            }
            _ = async {
                if let Some(expected) = expected_conn_gen {
                    while *conn_watch_rx.borrow() == expected {
                        if conn_watch_rx.changed().await.is_err() {
                            break;
                        }
                    }
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
                Err((crate::kvm::KVM_ERROR_KVM_UNAVAILABLE, false))
            }
            res = tokio::time::timeout_at(
                tokio::time::Instant::from_std(deadline),
                kvm.execute_ocu_tool_cancellable(
                    tool,
                    args,
                    Some(Arc::clone(&hid_cancel)),
                    expected_conn_gen,
                ),
            ) => match res {
                Ok(payload) => Ok(payload),
                Err(_) => Err(("kvm_timeout", true)),
            }
        };
        let mut payload = match outcome {
            Ok(p) => p,
            Err((code, timed_out)) => {
                hid_cancel.store(true, std::sync::atomic::Ordering::Release);
                let _ = tokio::time::timeout(
                    Duration::from_secs(3),
                    kvm.hid_controller().release_all(),
                )
                .await;
                return ComputerUseResultPayload::failure(code, timed_out);
            }
        };

        let had_image = payload
            .content
            .iter()
            .any(|item| item.get("type").and_then(|v| v.as_str()) == Some("image"));
        if had_image {
            compress_desktop_images_if_needed(&mut payload, args, deadline, &mut cancel_rx).await;
            let still_has_image = payload
                .content
                .iter()
                .any(|item| item.get("type").and_then(|v| v.as_str()) == Some("image"));
            if tool == KVM_OCU_TOOL_SCREENSHOT && payload.ok && !still_has_image {
                return ComputerUseResultPayload {
                    ok: false,
                    content: Vec::new(),
                    error: Some(format!(
                        "{}: screenshot exceeds OCU {} byte base64 limit",
                        crate::kvm::KVM_ERROR_FRAME_TOO_LARGE,
                        COMPUTER_USE_MAX_IMAGE_BASE64_BYTES
                    )),
                    timed_out: false,
                    truncated: true,
                };
            }
            if payload.ok && !still_has_image && payload.truncated {
                payload.content.push(json!({
                    "type": "text",
                    "text": format!(
                        "attached image omitted (exceeds OCU {} byte base64 limit)",
                        COMPUTER_USE_MAX_IMAGE_BASE64_BYTES
                    ),
                }));
            }
        }
        payload
    }

    async fn execute(
        self: &Arc<Self>,
        req: ValidatedComputerUseRequest,
        deadline: Instant,
        mut cancel_rx: watch::Receiver<u64>,
        auth_rx: watch::Receiver<bool>,
        expected_kvm_conn_gen: Option<u64>,
    ) -> ComputerUseResultPayload {
        if req.tool == "unlock_screen" {
            return self.run_unlock_screen(deadline, cancel_rx).await;
        }
        if req.tool == "shell_session1" {
            let bound_user = self.configured_bound_user().await;
            return run_shell_session1(
                &req.arguments,
                deadline,
                Arc::clone(&self.shell_sem),
                bound_user.as_deref(),
                cancel_rx,
            )
            .await;
        }
        if is_kvm_hardware_tool(&req.tool) {
            return self
                .run_kvm_tool(
                    &req.tool,
                    &req.arguments,
                    deadline,
                    cancel_rx,
                    auth_rx,
                    expected_kvm_conn_gen,
                )
                .await;
        }
        if is_kvm_routable_ocu_tool(&req.tool)
            && self
                .kvm_plugin
                .as_ref()
                .is_some_and(|k| k.is_kvm_enabled() || k.has_intentional_diagnostic_failure())
            && !self.has_desktop_ocu_helper().await
        {
            if req.tool == "action_batch" {
                return match run_ocu_action_batch(
                    ActionBatchBackend::Kvm {
                        manager: self,
                        auth_rx,
                        expected_conn_gen: expected_kvm_conn_gen,
                    },
                    &req.arguments,
                    deadline,
                    &mut cancel_rx,
                )
                .await
                {
                    Ok((payload, _)) => payload,
                    Err(e) => {
                        let timed_out = e.contains("timeout");
                        ComputerUseResultPayload::failure(e, timed_out)
                    }
                };
            }
            return self
                .run_kvm_tool(
                    &req.tool,
                    &req.arguments,
                    deadline,
                    cancel_rx,
                    auth_rx,
                    expected_kvm_conn_gen,
                )
                .await;
        }
        if is_browser_tool(&req.tool) {
            let _desktop_op_guard =
                match acquire_desktop_op_guard(&self.linux_a11y_coord, deadline, &mut cancel_rx)
                    .await
                {
                    Ok(g) => g,
                    Err(("authority_revoked", msg)) => {
                        return ComputerUseResultPayload::failure(msg, false);
                    }
                    Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
                };
            if req.tool == "browser_close" {
                let maybe = {
                    let map = match Self::acquire_mutex_with_deadline(
                        &self.browsers,
                        deadline,
                        &mut cancel_rx,
                        "browser_timeout",
                    )
                    .await
                    {
                        Ok(m) => m,
                        Err(("authority_revoked", msg)) => {
                            return ComputerUseResultPayload::failure(msg, false);
                        }
                        Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
                    };
                    map.get(&req.owner_key).cloned()
                };
                if let Some(ctrl) = maybe {
                    let mut guard = match Self::acquire_mutex_with_deadline(
                        &ctrl,
                        deadline,
                        &mut cancel_rx,
                        "browser_timeout",
                    )
                    .await
                    {
                        Ok(g) => g,
                        Err(("authority_revoked", msg)) => {
                            return ComputerUseResultPayload::failure(msg, false);
                        }
                        Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
                    };
                    let close_res = tokio::select! {
                        _ = wait_cancel_changed(&mut cancel_rx) => Err(("authority_revoked".to_string(), false)),
                        res = guard.close_within(deadline, &self.browser_cleanups) => res,
                    };
                    if let Err((err, timed_out)) = close_res {
                        return ComputerUseResultPayload::failure(err, timed_out);
                    }
                    drop(guard);
                    let mut map = self.browsers.lock().await;
                    let mut order = self.browser_order.lock().await;
                    if map
                        .get(&req.owner_key)
                        .is_some_and(|existing| Arc::ptr_eq(existing, &ctrl))
                    {
                        map.remove(&req.owner_key);
                        order.retain(|k| k != &req.owner_key);
                    }
                }
                return ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": "browser closed" })],
                    false,
                );
            }
            if req.tool == "browser_snapshot" {
                let existing = match Self::acquire_mutex_with_deadline(
                    &self.browsers,
                    deadline,
                    &mut cancel_rx,
                    "browser_timeout",
                )
                .await
                {
                    Ok(map) => map.get(&req.owner_key).cloned(),
                    Err(("authority_revoked", msg)) => {
                        return ComputerUseResultPayload::failure(msg, false);
                    }
                    Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
                };
                let Some(ctrl) = existing else {
                    return ComputerUseResultPayload::failure("browser_session_not_open", false);
                };
                let mut guard = match Self::acquire_mutex_with_deadline(
                    &ctrl,
                    deadline,
                    &mut cancel_rx,
                    "browser_timeout",
                )
                .await
                {
                    Ok(g) => g,
                    Err(("authority_revoked", msg)) => {
                        return ComputerUseResultPayload::failure(msg, false);
                    }
                    Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
                };
                return guard
                    .run(
                        &req.tool,
                        &req.arguments,
                        deadline,
                        None,
                        &self.browser_cleanups,
                        cancel_rx,
                    )
                    .await;
            }
            let ctrl = match self
                .get_or_create_browser(&req.owner_key, deadline, &mut cancel_rx)
                .await
            {
                Ok(c) => c,
                Err((err, timed_out)) => return ComputerUseResultPayload::failure(err, timed_out),
            };
            let mut guard = match Self::acquire_mutex_with_deadline(
                &ctrl,
                deadline,
                &mut cancel_rx,
                "browser_timeout",
            )
            .await
            {
                Ok(g) => g,
                Err(("authority_revoked", msg)) => {
                    return ComputerUseResultPayload::failure(msg, false);
                }
                Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
            };
            let bound_user = self.configured_bound_user().await;
            return guard
                .run(
                    &req.tool,
                    &req.arguments,
                    deadline,
                    bound_user.as_deref(),
                    &self.browser_cleanups,
                    cancel_rx,
                )
                .await;
        }
        #[cfg_attr(not(target_os = "linux"), allow(unused_mut))]
        let mut payload = {
            let _desktop_op_guard =
                match acquire_desktop_op_guard(&self.linux_a11y_coord, deadline, &mut cancel_rx)
                    .await
                {
                    Ok(g) => g,
                    Err(("authority_revoked", msg)) => {
                        return ComputerUseResultPayload::failure(msg, false);
                    }
                    Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
                };
            self.run_ocu_tool(
                &req.tool,
                &req.arguments,
                &req.owner_key,
                deadline,
                cancel_rx,
            )
            .await
        };
        #[cfg(target_os = "linux")]
        {
            self.maybe_trigger_linux_desktop_a11y_self_heal(&req.tool, &mut payload);
        }
        payload
    }

    async fn run_ocu_tool(
        &self,
        tool: &str,
        args: &Map<String, Value>,
        owner_key: &str,
        deadline: Instant,
        mut cancel_rx: watch::Receiver<u64>,
    ) -> ComputerUseResultPayload {
        if tool == "drag" {
            if let Some(dur) = args.get("duration_ms") {
                if !cfg!(windows) {
                    return ComputerUseResultPayload::failure(
                        "drag_duration_unsupported_platform",
                        false,
                    );
                }
                let Some(d) = dur.as_i64() else {
                    return ComputerUseResultPayload::failure("invalid_drag_duration_ms", false);
                };
                if !(COMPUTER_USE_DRAG_DURATION_MIN_MS..=COMPUTER_USE_DRAG_DURATION_MAX_MS)
                    .contains(&d)
                {
                    return ComputerUseResultPayload::failure("invalid_drag_duration_ms", false);
                }
                let total_ms = remaining_until(deadline).as_millis() as i64;
                if d + 2_000 > total_ms {
                    return ComputerUseResultPayload::failure(
                        "drag_duration_exceeds_timeout",
                        false,
                    );
                }
            }
        }

        let state_dir = self.state_dir.as_deref();
        let bound_user = self.configured_bound_user().await;
        #[cfg(test)]
        let allow_headless_linux_test = self.test_allow_headless_linux_ocu;
        #[cfg(not(test))]
        let allow_headless_linux_test = false;

        #[cfg(target_os = "linux")]
        let (binary, pre_resolved_linux_ctx) = match self
            .prepare_linux_ocu_launch(
                state_dir,
                bound_user.as_deref(),
                deadline,
                &mut cancel_rx,
                allow_headless_linux_test,
            )
            .await
        {
            Ok((bin, ctx)) => (bin, Some(ctx)),
            Err((err, timed_out)) => return ComputerUseResultPayload::failure(err, timed_out),
        };
        #[cfg(not(target_os = "linux"))]
        let binary = match resolve_open_computer_use_binary_for_unix_user(state_dir, None) {
            Ok(b) => b,
            Err(code) => {
                let explicit_set = std::env::var("IMCODES_COMPUTER_USE_EXE")
                    .ok()
                    .is_some_and(|s| !s.trim().is_empty());
                if !explicit_set {
                    if let (Some(sd), Some(cs)) = (state_dir, self.cred_shared.as_ref()) {
                        let _prov_guard = match Self::acquire_mutex_with_deadline(
                            &self.ocu_provision_lock,
                            deadline,
                            &mut cancel_rx,
                            "open_computer_use_provision_timeout",
                        )
                        .await
                        {
                            Ok(g) => g,
                            Err(("authority_revoked", msg)) => {
                                return ComputerUseResultPayload::failure(msg, false);
                            }
                            Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
                        };
                        if let Ok(b) = resolve_open_computer_use_binary_for_unix_user(Some(sd), None) {
                            b
                        } else {
                            let cred = match Self::acquire_mutex_with_deadline(
                                cs,
                                deadline,
                                &mut cancel_rx,
                                "open_computer_use_provision_timeout",
                            )
                            .await
                            {
                                Ok(g) => g.clone(),
                                Err(("authority_revoked", msg)) => {
                                    return ComputerUseResultPayload::failure(msg, false);
                                }
                                Err((_, msg)) => {
                                    return ComputerUseResultPayload::failure(msg, true);
                                }
                            };
                            let inst_res = tokio::select! {
                                _ = wait_cancel_changed(&mut cancel_rx) => {
                                    return ComputerUseResultPayload::failure("authority_revoked", false);
                                }
                                res = tokio::time::timeout_at(
                                    tokio::time::Instant::from_std(deadline),
                                    ensure_computer_use_helper_installed(sd, &cred),
                                ) => res,
                            };
                            if inst_res.is_err() {
                                return ComputerUseResultPayload::failure(
                                    "open_computer_use_provision_timeout",
                                    true,
                                );
                            }
                            match resolve_open_computer_use_binary_for_unix_user(Some(sd), None) {
                                Ok(b) => b,
                                Err(c) => return ComputerUseResultPayload::failure(c, false),
                            }
                        }
                    } else {
                        return ComputerUseResultPayload::failure(code, false);
                    }
                } else {
                    return ComputerUseResultPayload::failure(code, false);
                }
            }
        };

        if let Err(err) = verify_open_computer_use_binary_for_launch(&binary) {
            return ComputerUseResultPayload::failure(err, false);
        }

        let mut guard = match Self::acquire_mutex_with_deadline(
            &self.ocu_client,
            deadline,
            &mut cancel_rx,
            "open_computer_use_mcp_timeout",
        )
        .await
        {
            Ok(g) => g,
            Err(("authority_revoked", msg)) => {
                return ComputerUseResultPayload::failure(msg, false);
            }
            Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
        };
        #[cfg(target_os = "linux")]
        let desired_linux_uid = pre_resolved_linux_ctx
            .as_ref()
            .and_then(|c| c.user.as_ref().map(|u| u.uid));
        #[cfg(target_os = "linux")]
        let desired_linux_a11y_epoch = self.linux_a11y_coord.current_bus_epoch();
        let mut replace_reason: Option<&'static str> = None;
        if let Some(ref mut existing) = *guard {
            let dead = !existing.process.is_alive();
            let mismatch = existing.binary != binary
                || existing.owner_key != owner_key
                || {
                    #[cfg(target_os = "linux")]
                    {
                        existing.linux_uid != desired_linux_uid
                            || existing.linux_a11y_bus_epoch != desired_linux_a11y_epoch
                    }
                    #[cfg(not(target_os = "linux"))]
                    {
                        false
                    }
                };
            if dead {
                replace_reason = Some("replaced_after_exit");
            } else if mismatch {
                replace_reason = Some("replaced");
            }
        }
        if let Some(reason) = replace_reason {
            if let Some(mut old) = guard.take() {
                old.close_with_reason(reason).await;
            }
        }
        if guard.is_none() {
            #[cfg(target_os = "linux")]
            let start_res = OcuMcpClient::start_with_linux_context_and_state_dir(
                binary.clone(),
                owner_key.to_string(),
                bound_user.as_deref(),
                pre_resolved_linux_ctx,
                deadline,
                &mut cancel_rx,
                allow_headless_linux_test,
                self.state_dir.clone(),
            )
            .await;
            #[cfg(not(target_os = "linux"))]
            let start_res = {
                let _ = allow_headless_linux_test;
                OcuMcpClient::start_with_state_dir(
                    binary.clone(),
                    owner_key.to_string(),
                    bound_user.as_deref(),
                    deadline,
                    &mut cancel_rx,
                    self.state_dir.clone(),
                )
                .await
            };
            match start_res {
                #[cfg(target_os = "linux")]
                Ok(mut client) => {
                    client.linux_a11y_bus_epoch = desired_linux_a11y_epoch;
                    *guard = Some(client);
                }
                #[cfg(not(target_os = "linux"))]
                Ok(client) => {
                    *guard = Some(client);
                }
                Err(e) => {
                    let timed_out = e.contains("timeout");
                    return ComputerUseResultPayload::failure(e, timed_out);
                }
            }
        }

        let client = guard.as_mut().unwrap();
        if tool == "action_batch" {
            return match run_ocu_action_batch(
                ActionBatchBackend::Desktop(client),
                args,
                deadline,
                &mut cancel_rx,
            )
            .await
            {
                Ok((payload, client_broken)) => {
                    if client_broken {
                        if let Some(mut broken) = guard.take() {
                            broken.close_with_reason("client_broken").await;
                        }
                    }
                    payload
                }
                Err(e) => {
                    if e != "authority_revoked" {
                        if let Some(mut broken) = guard.take() {
                            broken.close_with_reason("client_broken").await;
                        }
                    }
                    let timed_out = e.contains("timeout");
                    ComputerUseResultPayload::failure(e, timed_out)
                }
            };
        }

        let return_state_after = parse_return_state_after(args, "none").unwrap_or("none");
        let helper_tool = helper_tool_name(tool);
        let forwarded = forwarded_ocu_args(tool, args);
        let outcome = tokio::select! {
            res = async {
                let mut res = client
                    .request(
                        "tools/call",
                        json!({ "name": helper_tool, "arguments": forwarded }),
                        deadline,
                    )
                    .await?;
                if is_action_tool(tool) && is_no_app_state_error(&res) {
                    if let Some(app_name) = optional_nonempty_str(args, "app") {
                        let _ = client
                            .request(
                                "tools/call",
                                json!({
                                    "name": "get_app_state",
                                    "arguments": {
                                        "app": app_name,
                                        "text_limit": 1_000,
                                        "max_tree_nodes": 1_500,
                                        "max_tree_depth": 80,
                                    }
                                }),
                                deadline,
                            )
                            .await;
                        res = client
                            .request(
                                "tools/call",
                                json!({ "name": helper_tool, "arguments": forwarded_ocu_args(tool, args) }),
                                deadline,
                            )
                            .await?;
                    }
                }
                let mut follow_up_state: Option<Value> = None;
                let action_ok = res.get("isError").and_then(|v| v.as_bool()) != Some(true);
                if action_ok
                    && is_action_tool(tool)
                    && return_state_after != "none"
                    && !ocu_response_has_useful_state(&res, return_state_after == "snapshot")
                    && remaining_until(deadline) > Duration::from_millis(100)
                {
                    if let Ok(state_res) = fetch_trailing_app_state(
                        client,
                        optional_nonempty_str(args, "app"),
                        args,
                        deadline,
                    )
                    .await
                    {
                        follow_up_state = Some(state_res);
                    }
                }
                Ok::<(Value, Option<Value>), String>((res, follow_up_state))
            } => res,
            _ = wait_cancel_changed(&mut cancel_rx) => Err("authority_revoked".to_string()),
        };

        match outcome {
            Ok((raw, Some(state_raw))) => {
                let mut payload = normalize_ocu_result(tool, args, &raw);
                if payload.ok {
                    let state_payload = normalize_ocu_result("get_app_state", args, &state_raw);
                    if state_payload.ok {
                        payload.content.extend(state_payload.content);
                        payload.truncated |= state_payload.truncated;
                    }
                }
                compress_desktop_images_if_needed(&mut payload, args, deadline, &mut cancel_rx).await;
                payload
            }
            Ok((raw, None)) => {
                let mut payload = normalize_ocu_result(tool, args, &raw);
                compress_desktop_images_if_needed(&mut payload, args, deadline, &mut cancel_rx).await;
                payload
            }
            Err(e) => {
                if let Some(mut broken) = guard.take() {
                    broken.close_with_reason("client_broken").await;
                }
                let timed_out = e.contains("timeout");
                ComputerUseResultPayload::failure(e, timed_out)
            }
        }
    }

    #[cfg(target_os = "linux")]
    async fn prepare_linux_ocu_launch(
        &self,
        state_dir: Option<&Path>,
        bound_user: Option<&str>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
        allow_headless_linux_test: bool,
    ) -> Result<(PathBuf, LinuxDesktopContext), (String, bool)> {
        let explicit_set = std::env::var("IMCODES_COMPUTER_USE_EXE")
            .ok()
            .is_some_and(|s| !s.trim().is_empty());
        let is_root = crate::config::is_effective_root();
        let cred_shared = self.cred_shared.as_ref();
        let ocu_provision_lock = &self.ocu_provision_lock;
        prepare_linux_ocu_launch_with(
            state_dir,
            explicit_set,
            cred_shared.is_some(),
            is_root,
            || resolve_linux_ocu_spawn_context(bound_user, allow_headless_linux_test),
            resolve_open_computer_use_binary_for_unix_user,
            || {
                let mut crx = cancel_rx.clone();
                async move {
                    Self::acquire_mutex_with_deadline(
                        ocu_provision_lock,
                        deadline,
                        &mut crx,
                        "open_computer_use_provision_timeout",
                    )
                    .await
                }
            },
            |sd: PathBuf| {
                let mut crx = cancel_rx.clone();
                async move {
                    let Some(cs) = cred_shared else {
                        return Err(OcuProvisionAbort::Unavailable(
                            "open_computer_use_helper_unavailable",
                        ));
                    };
                    let cred = match Self::acquire_mutex_with_deadline(
                        cs,
                        deadline,
                        &mut crx,
                        "open_computer_use_provision_timeout",
                    )
                    .await
                    {
                        Ok(g) => g.clone(),
                        Err(("authority_revoked", _)) => return Err(OcuProvisionAbort::Revoked),
                        Err((_, _)) => return Err(OcuProvisionAbort::Timeout),
                    };
                    tokio::select! {
                        _ = wait_cancel_changed(&mut crx) => Err(OcuProvisionAbort::Revoked),
                        res = tokio::time::timeout_at(
                            tokio::time::Instant::from_std(deadline),
                            ensure_computer_use_helper_installed(&sd, &cred),
                        ) => match res {
                            Ok(inner) => Ok(inner),
                            Err(_) => Err(OcuProvisionAbort::Timeout),
                        },
                    }
                }
            },
        )
        .await
    }

    async fn get_or_create_browser(
        &self,
        owner_key: &str,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Arc<Mutex<BrowserController>>, (String, bool)> {
        let evicted: Option<Arc<Mutex<BrowserController>>>;
        let ctrl = {
            let mut map = Self::acquire_mutex_with_deadline(
                &self.browsers,
                deadline,
                cancel_rx,
                "browser_timeout",
            )
            .await
            .map_err(|(kind, msg)| (msg, kind == "timeout"))?;
            let mut order = Self::acquire_mutex_with_deadline(
                &self.browser_order,
                deadline,
                cancel_rx,
                "browser_timeout",
            )
            .await
            .map_err(|(kind, msg)| (msg, kind == "timeout"))?;
            if let Some(existing) = map.get(owner_key) {
                evicted = None;
                Arc::clone(existing)
            } else {
                evicted = if map.len() >= MAX_BROWSER_OWNERS {
                    if let Some(oldest_key) = (!order.is_empty()).then(|| order.remove(0)) {
                        map.remove(&oldest_key)
                    } else {
                        None
                    }
                } else {
                    None
                };
                let created = Arc::new(Mutex::new(BrowserController::default()));
                map.insert(owner_key.to_string(), Arc::clone(&created));
                order.push(owner_key.to_string());
                created
            }
        };
        if let Some(old) = evicted {
            match Self::acquire_mutex_with_deadline(
                &old,
                deadline,
                cancel_rx,
                "browser_timeout",
            )
            .await
            {
                Ok(mut guard) => {
                    let state = guard.take_cleanup_state();
                    self.browser_cleanups.spawn(state);
                }
                Err((kind, msg)) => return Err((msg, kind == "timeout")),
            }
        }
        Ok(ctrl)
    }

    #[cfg(target_os = "linux")]
    fn maybe_trigger_linux_desktop_a11y_self_heal(
        &self,
        tool: &str,
        payload: &mut ComputerUseResultPayload,
    ) {
        if !should_enable_linux_desktop_a11y_self_heal_env() {
            return;
        }
        let (Some(state_dir), Some(bridge)) =
            (self.state_dir.as_ref(), self.remote_desktop_bridge.as_ref())
        else {
            return;
        };
        let state_dir_run = state_dir.clone();
        let bridge_run = Arc::clone(bridge);
        let coord_run = Arc::clone(&self.linux_a11y_coord);
        trigger_linux_desktop_a11y_self_heal_with(
            tool,
            payload,
            &self.linux_a11y_coord,
            true,
            move |coord| {
                tokio::spawn(async move {
                    struct ResetInFlight(Arc<LinuxDesktopA11yCoordination>);
                    impl Drop for ResetInFlight {
                        fn drop(&mut self) {
                            self.0.repair_in_flight.store(false, Ordering::Release);
                        }
                    }
                    let _reset = ResetInFlight(Arc::clone(&coord));
                    let outcome =
                        crate::remote_desktop::linux_desktop::run_linux_desktop_a11y_repair_once(
                            state_dir_run,
                            bridge_run,
                            coord_run,
                            None,
                        )
                        .await;
                    eprintln!(
                        "imcodes-edge: ocu_triggered linux_desktop_a11y_repair outcome={}",
                        outcome.as_str()
                    );
                });
            },
        );
    }
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn is_linux_at_spi_accessibility_failure(payload: &ComputerUseResultPayload) -> bool {
    if payload.ok {
        return false;
    }
    let mut combined = payload
        .error
        .as_deref()
        .unwrap_or_default()
        .to_ascii_lowercase();
    for item in &payload.content {
        if item.get("type").and_then(|v| v.as_str()) == Some("text") {
            if let Some(text) = item.get("text").and_then(|v| v.as_str()) {
                if !combined.is_empty() {
                    combined.push('\n');
                }
                combined.push_str(&text.to_ascii_lowercase());
            }
        }
    }
    if combined.is_empty() {
        return false;
    }
    const DIRECT_PATTERNS: &[&str] = &[
        "at-spi",
        "atspi",
        "at_spi",
        "org.a11y",
        "a11y bus",
        "a11y_bus",
        "dbus_session_bus_address",
        "org.freedesktop.dbus",
        "dbus-daemon",
        "session bus",
        "no dbus",
        "no app state is available",
        "assistive technolog",
    ];
    if DIRECT_PATTERNS.iter().any(|p| combined.contains(p)) {
        return true;
    }
    if combined.contains("accessibility")
        && [
            "bus",
            "service",
            "unavailable",
            "disabled",
            "failed",
            "not enabled",
            "not running",
            "missing",
            "bridge",
            "tree",
        ]
        .iter()
        .any(|kw| combined.contains(kw))
    {
        return true;
    }
    false
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn append_ocu_diagnostic_note(payload: &mut ComputerUseResultPayload, note: &str) {
    if let Some(ref mut err) = payload.error {
        if !err.is_empty() {
            err.push('\n');
        }
        err.push_str(note);
        let (cut, _) = truncate_utf8_bytes(err, COMPUTER_USE_MAX_ERROR_BYTES);
        *err = cut;
    }
    payload.content.push(json!({ "type": "text", "text": note }));
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn trigger_linux_desktop_a11y_self_heal_with<FSpawn>(
    tool: &str,
    payload: &mut ComputerUseResultPayload,
    coord: &Arc<LinuxDesktopA11yCoordination>,
    enabled: bool,
    spawn_repair: FSpawn,
) -> bool
where
    FSpawn: FnOnce(Arc<LinuxDesktopA11yCoordination>),
{
    if !enabled {
        return false;
    }
    if tool != "accessibility_tree" && tool != "get_app_state" {
        return false;
    }
    if !is_linux_at_spi_accessibility_failure(payload) {
        return false;
    }
    match coord.peek_cached_status() {
        CachedLinuxDesktopA11yStatus::NotApplicable
        | CachedLinuxDesktopA11yStatus::AlreadyRepaired {
            version: crate::remote_desktop::linux_desktop::LINUX_DESKTOP_A11Y_VERSION,
        } => false,
        CachedLinuxDesktopA11yStatus::CapReached {
            last_reason,
            manual_hint,
        } => {
            let reason_suffix = last_reason
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .map(|s| format!(" ({s})"))
                .unwrap_or_default();
            append_ocu_diagnostic_note(
                payload,
                &format!(
                    "[imcodes] Managed Linux desktop AT-SPI2 auto-repair reached max retry limit{reason_suffix}. Run manually: {manual_hint}"
                ),
            );
            false
        }
        CachedLinuxDesktopA11yStatus::Unknown
        | CachedLinuxDesktopA11yStatus::AlreadyRepaired { .. } => {
            if coord
                .repair_in_flight
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                eprintln!(
                    "imcodes-edge: triggering background linux_desktop_a11y_repair after {tool} failure"
                );
                spawn_repair(Arc::clone(coord));
                append_ocu_diagnostic_note(
                    payload,
                    "[imcodes] Legacy managed Linux desktop missing AT-SPI2/D-Bus; background self-heal check triggered (applies once idle — retry shortly).",
                );
                true
            } else {
                append_ocu_diagnostic_note(
                    payload,
                    "[imcodes] Managed Linux desktop AT-SPI2 background self-heal is already running — retry shortly.",
                );
                false
            }
        }
    }
}

async fn wait_cancel_changed(rx: &mut watch::Receiver<u64>) {
    if rx.has_changed().unwrap_or(false) {
        return;
    }
    if rx.changed().await.is_err() {
        std::future::pending::<()>().await;
    }
}

// ---------------------------------------------------------------------------
// Active Desktop User & Graphical Session Context (Linux / macOS / Windows)
// ---------------------------------------------------------------------------

#[cfg(all(unix, any(target_os = "linux", test)))]
#[derive(Debug, Clone)]
#[allow(dead_code)]
struct LinuxDesktopContext {
    user: Option<crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile>,
    env: HashMap<String, String>,
    has_graphical_display: bool,
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)]
enum LinuxX11ProbeStatus {
    Dead,
    AliveAuthRequired,
    AnonymousOk,
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
struct LinuxX11SocketInfo {
    display_num: u32,
    uid: u32,
    status: LinuxX11ProbeStatus,
}

#[cfg(any(target_os = "linux", test))]
#[allow(dead_code)]
impl LinuxX11SocketInfo {
    fn is_alive(&self) -> bool {
        matches!(
            self.status,
            LinuxX11ProbeStatus::AliveAuthRequired | LinuxX11ProbeStatus::AnonymousOk
        )
    }

    fn is_anonymous_ok(&self) -> bool {
        self.status == LinuxX11ProbeStatus::AnonymousOk
    }
}

#[cfg(any(target_os = "linux", test))]
#[allow(dead_code)]
fn is_usable_x11_socket(s: &LinuxX11SocketInfo, managed_display: Option<u32>) -> bool {
    if !s.is_alive() {
        return false;
    }
    if s.uid > 0 && s.uid < 65534 {
        return true;
    }
    s.uid == 0 && managed_display == Some(s.display_num)
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
struct LinuxRunUserSessionInfo {
    uid: u32,
    has_bus: bool,
    wayland_sockets: Vec<String>,
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
struct LinuxDesktopSessionPlan {
    user: Option<crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile>,
    display: Option<String>,
    wayland_display: Option<String>,
    xdg_runtime_dir: Option<String>,
    clear_inherited_display_env: bool,
    managed_display_selected: bool,
}

#[cfg(any(target_os = "linux", test))]
#[allow(dead_code)]
fn parse_x11_display_number(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    let after_colon = trimmed.rsplit(':').next()?;
    let num_part = after_colon.split('.').next()?;
    if num_part.is_empty() {
        return None;
    }
    num_part.parse::<u32>().ok()
}

#[cfg(any(target_os = "linux", test))]
#[allow(dead_code)]
fn parse_local_x11_display_number(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix(':') {
        let num_part = rest.split('.').next()?;
        return (!num_part.is_empty())
            .then(|| num_part.parse::<u32>().ok())
            .flatten();
    }
    if let Some(rest) = trimmed.strip_prefix("unix:") {
        if let Some(sock_rest) = rest.strip_prefix("/tmp/.X11-unix/X") {
            return (!sock_rest.is_empty())
                .then(|| sock_rest.parse::<u32>().ok())
                .flatten();
        }
        let num_part = rest.split('.').next()?;
        return (!num_part.is_empty())
            .then(|| num_part.parse::<u32>().ok())
            .flatten();
    }
    if let Some(sock_rest) = trimmed.strip_prefix("/tmp/.X11-unix/X") {
        return (!sock_rest.is_empty())
            .then(|| sock_rest.parse::<u32>().ok())
            .flatten();
    }
    None
}

#[cfg(any(target_os = "linux", test))]
#[allow(dead_code)]
fn parse_run_user_runtime_dir_uid(raw: &str) -> Option<u32> {
    let trimmed = raw.trim().trim_end_matches('/');
    let rest = trimmed.strip_prefix("/run/user/")?;
    if rest.is_empty() || rest.contains('/') {
        return None;
    }
    rest.parse::<u32>().ok()
}

#[cfg(any(target_os = "linux", test))]
#[allow(clippy::too_many_arguments, dead_code)]
fn resolve_linux_desktop_session_with<FLookupUid, FLookupName, FHostUser>(
    is_root: bool,
    current_uid: u32,
    require_graphical_user: bool,
    allow_headless_unprivileged: bool,
    env_display: Option<&str>,
    env_wayland: Option<&str>,
    env_xdg_runtime_dir: Option<&str>,
    managed_display: Option<u32>,
    managed_user: Option<&str>,
    x11_sockets: &[LinuxX11SocketInfo],
    run_user_sessions: &[LinuxRunUserSessionInfo],
    bound_user: Option<&str>,
    lookup_uid: FLookupUid,
    lookup_name: FLookupName,
    host_unambiguous_user: FHostUser,
) -> Result<LinuxDesktopSessionPlan, &'static str>
where
    FLookupUid: Fn(u32) -> Option<crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile>,
    FLookupName: Fn(&str) -> Option<crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile>,
    FHostUser: Fn() -> Option<String>,
{
    let env_display_clean = env_display.map(str::trim).filter(|s| !s.is_empty());
    let env_wayland_clean = env_wayland.map(str::trim).filter(|s| !s.is_empty());

    if !is_root {
        let user = lookup_uid(current_uid);
        let managed_user_matches_current = managed_user
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "root")
            .is_some_and(|m_name| {
                user.as_ref()
                    .is_some_and(|u| u.name == m_name)
                    || lookup_name(m_name).is_some_and(|p| p.uid == current_uid)
            });
        let is_accessible_by_current_non_root = |s: &LinuxX11SocketInfo| -> bool {
            is_usable_x11_socket(s, managed_display)
                && (s.uid == current_uid
                    || s.is_anonymous_ok()
                    || (s.uid == 0
                        && managed_display == Some(s.display_num)
                        && managed_user_matches_current))
        };
        let display = if let Some(raw_disp) = env_display_clean {
            if parse_x11_display_number(raw_disp).is_none() {
                return Err("linux_no_active_desktop_user");
            }
            if let Some(num) = parse_local_x11_display_number(raw_disp) {
                let Some(_sock) = x11_sockets
                    .iter()
                    .find(|s| s.display_num == num && is_accessible_by_current_non_root(s))
                else {
                    return Err("linux_no_active_desktop_user");
                };
                Some(raw_disp.to_string())
            } else {
                Some(raw_disp.to_string())
            }
        } else {
            managed_display
                .and_then(|m| {
                    x11_sockets.iter().find(|s| {
                        s.display_num == m
                            && s.uid == current_uid
                            && is_usable_x11_socket(s, managed_display)
                    })
                })
                .or_else(|| {
                    x11_sockets
                        .iter()
                        .find(|s| s.uid == current_uid && is_usable_x11_socket(s, managed_display))
                })
                .or_else(|| {
                    managed_display.and_then(|m| {
                        x11_sockets
                            .iter()
                            .find(|s| s.display_num == m && is_accessible_by_current_non_root(s))
                    })
                })
                .or_else(|| {
                    x11_sockets
                        .iter()
                        .find(|s| is_usable_x11_socket(s, managed_display) && s.is_anonymous_ok())
                })
                .map(|s| format!(":{}", s.display_num))
        };
        let managed_display_selected = managed_display.is_some_and(|m| {
            display
                .as_deref()
                .and_then(parse_local_x11_display_number)
                == Some(m)
        });
        let sess = run_user_sessions.iter().find(|s| s.uid == current_uid);
        let wayland_display = if managed_display_selected {
            None
        } else {
            env_wayland_clean
                .map(ToString::to_string)
                .or_else(|| sess.and_then(|s| s.wayland_sockets.first().cloned()))
        };
        let xdg_runtime_dir = sess.map(|s| format!("/run/user/{}", s.uid));
        let has_graphical = display.is_some() || wayland_display.is_some();
        if require_graphical_user && !has_graphical {
            return Err("linux_no_active_desktop_user");
        }
        return Ok(LinuxDesktopSessionPlan {
            user,
            display,
            wayland_display,
            xdg_runtime_dir,
            clear_inherited_display_env: false,
            managed_display_selected,
        });
    }

    // Helper: pick an X11 socket + matching Wayland/XDG info belonging strictly to the SAME UID.
    // When a managed X11 display is selected (whose XDG_RUNTIME_DIR may switch away from `/run/user/<uid>`),
    // omit relative Wayland names from `/run/user/<uid>` so clients do not look up the wrong runtime dir.
    let session_for_uid_and_x11 = |prof: crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile,
                                   disp: Option<String>,
                                   managed_display_selected: bool|
     -> LinuxDesktopSessionPlan {
        let sess = run_user_sessions.iter().find(|s| s.uid == prof.uid);
        let wayland = if managed_display_selected {
            None
        } else {
            env_wayland_clean
                .and_then(|w| {
                    sess.and_then(|s| s.wayland_sockets.iter().find(|ws| ws.as_str() == w).cloned())
                })
                .or_else(|| sess.and_then(|s| s.wayland_sockets.first().cloned()))
        };
        let xdg = sess.map(|s| format!("/run/user/{}", s.uid));
        LinuxDesktopSessionPlan {
            user: Some(prof),
            display: disp,
            wayland_display: wayland,
            xdg_runtime_dir: xdg,
            clear_inherited_display_env: true,
            managed_display_selected,
        }
    };

    // Resolve the target non-root user for an accessible root-owned managed X11 display (:99).
    let resolve_managed_root_display_user =
        || -> Option<crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile> {
            if let Some(m_user) = managed_user
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != "root")
            {
                if let Some(prof) = lookup_name(m_user).filter(|p| p.uid > 0 && p.uid < 65534) {
                    return Some(prof);
                }
            }
            if let Some(b_user) = bound_user
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != "root")
            {
                if let Some(prof) = lookup_name(b_user).filter(|p| p.uid > 0 && p.uid < 65534) {
                    return Some(prof);
                }
            }
            let human_sessions: Vec<&LinuxRunUserSessionInfo> = run_user_sessions
                .iter()
                .filter(|s| (1000..65534).contains(&s.uid))
                .collect();
            if human_sessions.len() == 1 {
                if let Some(prof) =
                    lookup_uid(human_sessions[0].uid).filter(|p| p.uid > 0 && p.uid < 65534)
                {
                    return Some(prof);
                }
            }
            if let Some(h_user) = host_unambiguous_user() {
                if let Some(prof) = lookup_name(&h_user).filter(|p| p.uid > 0 && p.uid < 65534) {
                    return Some(prof);
                }
            }
            for fallback in [
                crate::remote_desktop::linux_desktop::LINUX_FALLBACK_DESKTOP_USER,
                "nobody",
            ] {
                if let Some(prof) = lookup_name(fallback).filter(|p| p.uid > 0) {
                    return Some(prof);
                }
            }
            None
        };

    // 1. Explicit DISPLAY in environment: MUST resolve an ALIVE X socket matching THAT exact local display AND
    // bind to THAT display's non-root owner (never fall back to another user's X socket or UID, and never pick dead sockets).
    // A root-owned socket is only permitted when it explicitly matches an alive managed display.
    if let Some(raw_disp) = env_display_clean {
        let Some(num) = parse_local_x11_display_number(raw_disp) else {
            return Err("linux_no_active_desktop_user");
        };
        let is_managed = managed_display == Some(num);
        let Some(sock) = x11_sockets
            .iter()
            .find(|s| s.display_num == num && is_usable_x11_socket(s, managed_display))
        else {
            return Err("linux_no_active_desktop_user");
        };
        if sock.uid > 0 && sock.uid < 65534 {
            let Some(prof) = lookup_uid(sock.uid).filter(|p| p.uid > 0 && p.uid < 65534) else {
                return Err("linux_no_active_desktop_user");
            };
            return Ok(session_for_uid_and_x11(
                prof,
                Some(format!(":{num}")),
                is_managed,
            ));
        }
        if is_managed && sock.uid == 0 {
            let Some(prof) = resolve_managed_root_display_user() else {
                return Err("linux_no_active_desktop_user");
            };
            return Ok(session_for_uid_and_x11(prof, Some(format!(":{num}")), true));
        }
        return Err("linux_no_active_desktop_user");
    }

    // 2. Explicit WAYLAND_DISPLAY in environment: disambiguate identically named sockets via
    // XDG_RUNTIME_DIR (or absolute path) first, then unique match, then explicit bound_user;
    // fail closed whenever multiple non-root sessions match or an explicit path is invalid.
    if let Some(raw_wl) = env_wayland_clean {
        let path_wl = Path::new(raw_wl);
        let (wl_socket_name, wl_path_uid) = if path_wl.is_absolute() {
            let Some(parent_uid) = path_wl
                .parent()
                .and_then(|p| p.to_str())
                .and_then(parse_run_user_runtime_dir_uid)
                .filter(|&uid| uid > 0 && uid < 65534)
            else {
                return Err("linux_no_active_desktop_user");
            };
            let Some(name) = path_wl
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|s| s.starts_with("wayland-") && !s.ends_with(".lock"))
            else {
                return Err("linux_no_active_desktop_user");
            };
            (name, Some(parent_uid))
        } else {
            (raw_wl, None)
        };
        let env_xdg_uid = env_xdg_runtime_dir
            .and_then(parse_run_user_runtime_dir_uid)
            .filter(|&uid| uid > 0 && uid < 65534);
        if let Some(raw_xdg) = env_xdg_runtime_dir.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(u) = parse_run_user_runtime_dir_uid(raw_xdg) {
                if u > 0 && env_xdg_uid.is_none() {
                    return Err("linux_no_active_desktop_user");
                }
            } else if wl_path_uid.is_none() {
                return Err("linux_no_active_desktop_user");
            }
        }
        let target_uid_hint = match (wl_path_uid, env_xdg_uid) {
            (Some(a), Some(b)) if a != b => return Err("linux_no_active_desktop_user"),
            (Some(a), _) => Some(a),
            (None, b) => b,
        };

        let matches: Vec<&LinuxRunUserSessionInfo> = run_user_sessions
            .iter()
            .filter(|s| {
                s.uid > 0
                    && s.uid < 65534
                    && s.wayland_sockets.iter().any(|ws| ws == wl_socket_name)
            })
            .collect();
        let chosen_sess = if let Some(hint_uid) = target_uid_hint {
            matches.into_iter().find(|s| s.uid == hint_uid)
        } else if matches.len() == 1 {
            Some(matches[0])
        } else if let Some(b_name) = bound_user
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "root")
        {
            lookup_name(b_name)
                .filter(|p| p.uid > 0 && p.uid < 65534)
                .and_then(|b| matches.into_iter().find(|s| s.uid == b.uid))
        } else {
            None
        };
        let Some(sess) = chosen_sess else {
            return Err("linux_no_active_desktop_user");
        };
        let Some(prof) = lookup_uid(sess.uid).filter(|p| p.uid > 0 && p.uid < 65534) else {
            return Err("linux_no_active_desktop_user");
        };
        let own_disp = x11_sockets
            .iter()
            .find(|s| s.uid == prof.uid && is_usable_x11_socket(s, managed_display))
            .map(|s| format!(":{}", s.display_num));
        return Ok(LinuxDesktopSessionPlan {
            user: Some(prof),
            display: own_disp,
            wayland_display: Some(wl_socket_name.to_string()),
            xdg_runtime_dir: Some(format!("/run/user/{}", sess.uid)),
            clear_inherited_display_env: true,
            managed_display_selected: false,
        });
    }

    // 3. No DISPLAY/WAYLAND preset: resolve coherent active X11 socket + user together.
    // 3a. Alive managed desktop display (:99 etc.) first — including root-owned Xvfb sockets.
    if let Some(m_num) = managed_display {
        if let Some(sock) = x11_sockets
            .iter()
            .find(|s| s.display_num == m_num && is_usable_x11_socket(s, managed_display))
        {
            let prof = if sock.uid > 0 && sock.uid < 65534 {
                lookup_uid(sock.uid).filter(|p| p.uid > 0 && p.uid < 65534)
            } else if sock.uid == 0 {
                resolve_managed_root_display_user()
            } else {
                None
            };
            let Some(prof) = prof else {
                return Err("linux_no_active_desktop_user");
            };
            return Ok(session_for_uid_and_x11(
                prof,
                Some(format!(":{}", sock.display_num)),
                true,
            ));
        }
    }

    // 3b. Alive non-root X11 sockets (includes auth-required user Xorg sockets and anonymous sockets; never dead sockets).
    let pool: Vec<&LinuxX11SocketInfo> = x11_sockets
        .iter()
        .filter(|s| s.uid > 0 && s.uid < 65534 && is_usable_x11_socket(s, managed_display))
        .collect();
    if !pool.is_empty() {
        // Explicit bound_user owning an active X socket.
        let bound_prof = bound_user
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "root")
            .and_then(&lookup_name)
            .filter(|p| p.uid > 0 && p.uid < 65534);
        if let Some(ref b) = bound_prof {
            if let Some(sock) = pool.iter().find(|s| s.uid == b.uid) {
                return Ok(session_for_uid_and_x11(
                    b.clone(),
                    Some(format!(":{}", sock.display_num)),
                    false,
                ));
            }
        }

        // Prefer real human UIDs (1000..65534) over system greeter UIDs (<1000).
        let human_socks: Vec<&LinuxX11SocketInfo> = pool
            .iter()
            .copied()
            .filter(|s| (1000..65534).contains(&s.uid))
            .collect();
        let target_socks = if !human_socks.is_empty() {
            human_socks
        } else {
            pool
        };
        let mut distinct_uids: Vec<u32> = target_socks.iter().map(|s| s.uid).collect();
        distinct_uids.sort_unstable();
        distinct_uids.dedup();
        if distinct_uids.len() == 1 {
            let uid = distinct_uids[0];
            if let Some(prof) = lookup_uid(uid) {
                let sock = target_socks.iter().find(|s| s.uid == uid).unwrap();
                return Ok(session_for_uid_and_x11(
                    prof,
                    Some(format!(":{}", sock.display_num)),
                    false,
                ));
            }
        }

        // Multiple human desktop sessions active simultaneously without DISPLAY or matching bound_user: fail closed.
        return Err("linux_no_active_desktop_user");
    }

    // 4. Wayland-only sessions (no active X11 sockets).
    let wl_sessions: Vec<&LinuxRunUserSessionInfo> = run_user_sessions
        .iter()
        .filter(|s| (1000..65534).contains(&s.uid) && !s.wayland_sockets.is_empty())
        .collect();
    if !wl_sessions.is_empty() {
        let bound_prof = bound_user
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "root")
            .and_then(&lookup_name)
            .filter(|p| p.uid > 0 && p.uid < 65534);
        if let Some(ref b) = bound_prof {
            if let Some(sess) = wl_sessions.iter().find(|s| s.uid == b.uid) {
                return Ok(LinuxDesktopSessionPlan {
                    user: Some(b.clone()),
                    display: None,
                    wayland_display: sess.wayland_sockets.first().cloned(),
                    xdg_runtime_dir: Some(format!("/run/user/{}", sess.uid)),
                    clear_inherited_display_env: true,
                    managed_display_selected: false,
                });
            }
        }
        if wl_sessions.len() == 1 {
            let sess = wl_sessions[0];
            if let Some(prof) = lookup_uid(sess.uid) {
                return Ok(LinuxDesktopSessionPlan {
                    user: Some(prof),
                    display: None,
                    wayland_display: sess.wayland_sockets.first().cloned(),
                    xdg_runtime_dir: Some(format!("/run/user/{}", sess.uid)),
                    clear_inherited_display_env: true,
                    managed_display_selected: false,
                });
            }
        }
        return Err("linux_no_active_desktop_user");
    }

    // If graphical X11 sockets exist (e.g. owned by root display manager) and graphical user is required,
    // fail closed rather than picking an unrelated user.
    if require_graphical_user {
        return Err("linux_no_active_desktop_user");
    }

    // 5. Truly headless host (no active X11 or Wayland desktop sessions).
    if allow_headless_unprivileged {
        for fallback in [
            crate::remote_desktop::linux_desktop::LINUX_FALLBACK_DESKTOP_USER,
            "nobody",
        ] {
            if let Some(prof) = lookup_name(fallback).filter(|p| p.uid > 0) {
                return Ok(LinuxDesktopSessionPlan {
                    user: Some(prof),
                    display: None,
                    wayland_display: None,
                    xdg_runtime_dir: None,
                    clear_inherited_display_env: true,
                    managed_display_selected: false,
                });
            }
        }
        return Err("linux_no_active_desktop_user");
    }

    // Headless shell_session1: single human session, explicit bound_user, or unambiguous host user,
    // strictly WITHOUT any X11/Wayland display vars.
    let human_sessions: Vec<&LinuxRunUserSessionInfo> = run_user_sessions
        .iter()
        .filter(|s| (1000..65534).contains(&s.uid) && s.has_bus)
        .collect();
    if human_sessions.len() == 1 {
        if let Some(prof) = lookup_uid(human_sessions[0].uid) {
            return Ok(LinuxDesktopSessionPlan {
                xdg_runtime_dir: Some(format!("/run/user/{}", prof.uid)),
                user: Some(prof),
                display: None,
                wayland_display: None,
                clear_inherited_display_env: true,
                managed_display_selected: false,
            });
        }
    }
    if let Some(name) = bound_user.map(str::trim).filter(|s| !s.is_empty() && *s != "root") {
        if let Some(prof) = lookup_name(name).filter(|p| p.uid > 0) {
            return Ok(LinuxDesktopSessionPlan {
                xdg_runtime_dir: run_user_sessions
                    .iter()
                    .find(|s| s.uid == prof.uid)
                    .map(|s| format!("/run/user/{}", s.uid)),
                user: Some(prof),
                display: None,
                wayland_display: None,
                clear_inherited_display_env: true,
                managed_display_selected: false,
            });
        }
    }
    if let Some(name) = host_unambiguous_user() {
        if let Some(prof) = lookup_name(&name).filter(|p| p.uid > 0) {
            return Ok(LinuxDesktopSessionPlan {
                xdg_runtime_dir: run_user_sessions
                    .iter()
                    .find(|s| s.uid == prof.uid)
                    .map(|s| format!("/run/user/{}", s.uid)),
                user: Some(prof),
                display: None,
                wayland_display: None,
                clear_inherited_display_env: true,
                managed_display_selected: false,
            });
        }
    }

    Err("linux_no_active_desktop_user")
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
fn is_owned_unix_socket(path: &Path, expected_uid: u32) -> bool {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    std::fs::symlink_metadata(path).is_ok_and(|meta| {
        !meta.file_type().is_symlink()
            && meta.file_type().is_socket()
            && meta.uid() == expected_uid
    })
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
fn assemble_linux_desktop_env_with(
    base_env: &HashMap<String, String>,
    plan: &LinuxDesktopSessionPlan,
    is_root: bool,
    require_graphical_user: bool,
    managed_runtime_dir: Option<&Path>,
    run_user_root: &Path,
) -> Result<LinuxDesktopContext, &'static str> {
    use std::os::unix::fs::MetadataExt;

    let mut env = base_env.clone();
    if plan.clear_inherited_display_env {
        env.remove("DISPLAY");
        env.remove("WAYLAND_DISPLAY");
        env.remove("XAUTHORITY");
        env.remove("XDG_RUNTIME_DIR");
        env.remove("DBUS_SESSION_BUS_ADDRESS");
    } else if plan.managed_display_selected {
        env.remove("WAYLAND_DISPLAY");
    }

    if let Some(ref u) = plan.user {
        if is_root {
            env.insert("USER".to_string(), u.name.clone());
            env.insert("LOGNAME".to_string(), u.name.clone());
            env.insert("HOME".to_string(), u.home.clone());
        }
        let user_runtime_dir = run_user_root.join(u.uid.to_string());
        let managed_xdg = if plan.managed_display_selected {
            managed_runtime_dir.and_then(|candidate| {
                let link_meta = std::fs::symlink_metadata(candidate).ok()?;
                if !link_meta.file_type().is_symlink()
                    && link_meta.is_dir()
                    && link_meta.uid() == u.uid
                    && (link_meta.mode() & 0o077) == 0
                {
                    Some(candidate.to_string_lossy().into_owned())
                } else {
                    None
                }
            })
        } else {
            None
        };
        let effective_xdg = managed_xdg.clone().or_else(|| {
            plan.xdg_runtime_dir.as_ref().map(|p| {
                if run_user_root == Path::new("/run/user") {
                    p.clone()
                } else {
                    user_runtime_dir.to_string_lossy().into_owned()
                }
            })
        });
        if let Some(ref xdg) = effective_xdg {
            if Path::new(xdg).is_dir() {
                env.insert("XDG_RUNTIME_DIR".to_string(), xdg.clone());
            }
        }
        // When launching against the managed headless desktop, prefer the managed bus socket
        // (`<managed_xdg>/bus`) where `imcodes-desktop-session.sh` hosts XFCE + `org.a11y.Bus`,
        // falling back to `/run/user/<uid>/bus` only when a verified managed socket is absent.
        // Non-managed host desktops keep preferring `/run/user/<uid>/bus`. Never let a plain
        // non-socket file shadow a live user bus.
        let user_bus = user_runtime_dir.join("bus");
        let managed_bus = managed_xdg
            .as_deref()
            .map(|xdg| Path::new(xdg).join("bus"))
            .filter(|p| is_owned_unix_socket(p, u.uid));
        let xdg_bus = effective_xdg
            .as_deref()
            .map(|xdg| Path::new(xdg).join("bus"))
            .filter(|p| is_owned_unix_socket(p, u.uid));
        let selected_bus = if plan.managed_display_selected {
            managed_bus
                .or_else(|| is_owned_unix_socket(&user_bus, u.uid).then_some(user_bus))
                .or(xdg_bus)
        } else {
            is_owned_unix_socket(&user_bus, u.uid)
                .then_some(user_bus)
                .or(xdg_bus)
        };
        if let Some(bus) = selected_bus {
            env.insert(
                "DBUS_SESSION_BUS_ADDRESS".to_string(),
                format!("unix:path={}", bus.display()),
            );
        }
        if plan.display.is_some()
            && (plan.clear_inherited_display_env
                || env.get("XAUTHORITY").is_none_or(|s| s.trim().is_empty()))
        {
            let home_xauth = Path::new(&u.home).join(".Xauthority");
            let xdg_xauth = env
                .get("XDG_RUNTIME_DIR")
                .map(|xdg| Path::new(xdg).join("Xauthority"))
                .filter(|p| p.is_file());
            let run_user_xauth = user_runtime_dir.join("Xauthority");
            if home_xauth.is_file() {
                env.insert(
                    "XAUTHORITY".to_string(),
                    home_xauth.to_string_lossy().into_owned(),
                );
            } else if let Some(rt_xauth) = xdg_xauth {
                env.insert(
                    "XAUTHORITY".to_string(),
                    rt_xauth.to_string_lossy().into_owned(),
                );
            } else if run_user_xauth.is_file() {
                env.insert(
                    "XAUTHORITY".to_string(),
                    run_user_xauth.to_string_lossy().into_owned(),
                );
            }
        }
    }

    if let Some(ref disp) = plan.display {
        env.insert("DISPLAY".to_string(), disp.clone());
    }
    if !plan.managed_display_selected {
        if let Some(ref wl) = plan.wayland_display {
            env.insert("WAYLAND_DISPLAY".to_string(), wl.clone());
        }
    }

    if env.get("PATH").is_none_or(|s| s.trim().is_empty()) {
        env.insert(
            "PATH".to_string(),
            "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".to_string(),
        );
    }

    let has_graphical_display = env.get("DISPLAY").is_some_and(|s| !s.trim().is_empty())
        || env
            .get("WAYLAND_DISPLAY")
            .is_some_and(|s| !s.trim().is_empty());

    if require_graphical_user && !has_graphical_display {
        return Err("linux_no_active_desktop_user");
    }

    Ok(LinuxDesktopContext {
        user: plan.user.clone(),
        env,
        has_graphical_display,
    })
}

#[cfg(target_os = "linux")]
async fn resolve_linux_desktop_context(
    require_graphical_user: bool,
    allow_headless_unprivileged: bool,
    bound_user: Option<&str>,
) -> Result<LinuxDesktopContext, &'static str> {
    use crate::local_panel_window::detect_wayland_sockets_in_dir;
    use crate::remote_desktop::ipc::{
        list_x11_display_numbers, probe_x11_display_statuses,
        read_managed_linux_desktop_display_number, read_managed_linux_desktop_unit,
        X11DisplayProbeStatus, LINUX_DESKTOP_DISPLAY_MARKER_PATH,
        LINUX_DESKTOP_SESSION_SCRIPT_PATH, LINUX_DESKTOP_SESSION_SERVICE_PATH,
        LINUX_RUNTIME_ROOT_DIR, X11_SOCKET_DIR,
    };
    use crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile;
    use std::os::unix::fs::MetadataExt;

    let is_root = crate::config::is_effective_root();
    let current_uid = unsafe { libc::geteuid() };
    let x11_dir = Path::new(X11_SOCKET_DIR);
    let existing_x11 = list_x11_display_numbers(x11_dir);
    let statuses = if existing_x11.is_empty() {
        std::collections::BTreeMap::new()
    } else {
        probe_x11_display_statuses(x11_dir).await
    };
    let x11_sockets: Vec<LinuxX11SocketInfo> = existing_x11
        .iter()
        .filter_map(|&display_num| {
            let meta = std::fs::metadata(x11_dir.join(format!("X{display_num}"))).ok()?;
            let status = match statuses
                .get(&display_num)
                .copied()
                .unwrap_or(X11DisplayProbeStatus::Dead)
            {
                X11DisplayProbeStatus::Dead => LinuxX11ProbeStatus::Dead,
                X11DisplayProbeStatus::AliveAuthRequired => LinuxX11ProbeStatus::AliveAuthRequired,
                X11DisplayProbeStatus::AnonymousOk => LinuxX11ProbeStatus::AnonymousOk,
            };
            Some(LinuxX11SocketInfo {
                display_num,
                uid: meta.uid(),
                status,
            })
        })
        .collect();

    let mut run_user_sessions: Vec<LinuxRunUserSessionInfo> = Vec::new();
    if let Ok(entries) = std::fs::read_dir("/run/user") {
        for entry in entries.flatten() {
            let Some(uid) = entry.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else {
                continue;
            };
            if !(1..65534).contains(&uid) {
                continue;
            }
            let rt = entry.path();
            let has_bus = is_owned_unix_socket(&rt.join("bus"), uid);
            let wayland_sockets = detect_wayland_sockets_in_dir(&rt);
            if has_bus || !wayland_sockets.is_empty() {
                run_user_sessions.push(LinuxRunUserSessionInfo {
                    uid,
                    has_bus,
                    wayland_sockets,
                });
            }
        }
        run_user_sessions.sort_by_key(|s| s.uid);
    }

    let lookup_uid = |uid: u32| -> Option<LinuxDesktopUserProfile> {
        if let Some(info) = crate::user_context::lookup_unix_user_by_uid(uid) {
            return Some(LinuxDesktopUserProfile {
                name: info.username,
                uid: info.uid,
                gid: info.gid,
                home: info.home_dir,
            });
        }
        if !is_root && uid == current_uid {
            let username = std::env::var("USER")
                .or_else(|_| std::env::var("LOGNAME"))
                .unwrap_or_else(|_| "user".to_string());
            let home = std::env::var("HOME").unwrap_or_else(|_| format!("/home/{username}"));
            return Some(LinuxDesktopUserProfile {
                name: username,
                uid,
                gid: unsafe { libc::getegid() },
                home,
            });
        }
        None
    };

    let lookup_name = |name: &str| -> Option<LinuxDesktopUserProfile> {
        crate::user_context::lookup_unix_user(name).ok().map(|u| LinuxDesktopUserProfile {
            name: u.username,
            uid: u.uid,
            gid: u.gid,
            home: u.home_dir,
        })
    };

    let env: HashMap<String, String> = std::env::vars().collect();
    let env_display = env.get("DISPLAY").cloned();
    let env_wayland = env.get("WAYLAND_DISPLAY").cloned();
    let env_xdg_runtime_dir = env.get("XDG_RUNTIME_DIR").cloned();
    let managed_display = read_managed_linux_desktop_display_number(
        Some(Path::new(LINUX_DESKTOP_DISPLAY_MARKER_PATH)),
        Some(Path::new(LINUX_DESKTOP_SESSION_SCRIPT_PATH)),
    );
    let managed_unit = read_managed_linux_desktop_unit(Some(Path::new(
        LINUX_DESKTOP_SESSION_SERVICE_PATH,
    )));

    let plan = resolve_linux_desktop_session_with(
        is_root,
        current_uid,
        require_graphical_user,
        allow_headless_unprivileged,
        env_display.as_deref(),
        env_wayland.as_deref(),
        env_xdg_runtime_dir.as_deref(),
        managed_display,
        managed_unit.as_ref().map(|u| u.user.as_str()),
        &x11_sockets,
        &run_user_sessions,
        bound_user,
        lookup_uid,
        lookup_name,
        crate::user_context::detect_unambiguous_host_binding_user,
    )?;

    let managed_runtime_dir = managed_unit
        .as_ref()
        .map(|unit| Path::new(LINUX_RUNTIME_ROOT_DIR).join(&unit.runtime_dir_name));

    assemble_linux_desktop_env_with(
        &env,
        &plan,
        is_root,
        require_graphical_user,
        managed_runtime_dir.as_deref(),
        Path::new("/run/user"),
    )
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
enum MacosExecutionIdentity<T> {
    NonRootCurrentUser,
    RootAqua(T),
}

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
fn resolve_macos_execution_identity_with<T>(
    is_root: bool,
    aqua_res: Result<T, ()>,
) -> Result<MacosExecutionIdentity<T>, &'static str> {
    if !is_root {
        return Ok(MacosExecutionIdentity::NonRootCurrentUser);
    }
    aqua_res
        .map(MacosExecutionIdentity::RootAqua)
        .map_err(|()| "macos_no_active_aqua_user")
}

#[cfg(target_os = "macos")]
async fn resolve_macos_execution_identity(
) -> Result<MacosExecutionIdentity<crate::remote_desktop::ipc::MacosAquaUserSession>, &'static str>
{
    use crate::remote_desktop::ipc::{
        resolve_macos_aqua_user_session_with, RealMacosSystemCommandRunner,
    };
    use std::os::unix::fs::MetadataExt;
    if !crate::config::is_effective_root() {
        return Ok(MacosExecutionIdentity::NonRootCurrentUser);
    }
    let console_uid = std::fs::metadata("/dev/console").ok().map(|m| m.uid());
    let runner = RealMacosSystemCommandRunner;
    let res = resolve_macos_aqua_user_session_with(console_uid, &runner).await.map_err(|_| ());
    resolve_macos_execution_identity_with(true, res)
}

#[cfg(unix)]
fn apply_unix_pgid_and_drop(
    cmd: &mut tokio::process::Command,
    drop_user: Option<(u32, u32)>,
) {
    unsafe {
        cmd.pre_exec(move || {
            let _ = libc::setsid();
            if let Some((uid, gid)) = drop_user {
                let cur_uid = libc::geteuid();
                if cur_uid == 0 && uid != 0 {
                    let gids = [gid as libc::gid_t];
                    if libc::setgroups(gids.len() as _, gids.as_ptr()) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    if libc::setgid(gid as libc::gid_t) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    if libc::setuid(uid as libc::uid_t) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
            }
            Ok(())
        });
    }
}

#[cfg(unix)]
fn kill_unix_process_group(pid: u32) {
    if pid > 0 {
        unsafe {
            let _ = libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
        }
    }
}

#[cfg(unix)]
fn fchown_dir_fd(fd: std::os::fd::RawFd, uid: u32, gid: u32) -> std::io::Result<()> {
    let rc = unsafe { libc::fchown(fd, uid as libc::uid_t, gid as libc::gid_t) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn fchown_dir_nofollow(path: &Path, uid: u32, gid: u32) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let c_path = CString::new(path.as_os_str().to_string_lossy().as_bytes())
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let raw_fd = unsafe { libc::open(c_path.as_ptr(), flags) };
    if raw_fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: `raw_fd` was returned by `open` above and is owned exclusively here.
    let owned_fd = unsafe { OwnedFd::from_raw_fd(raw_fd) };
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(owned_fd.as_raw_fd(), &mut st) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFDIR {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotADirectory,
            "not a directory",
        ));
    }
    fchown_dir_fd(owned_fd.as_raw_fd(), uid, gid)
}

// ---------------------------------------------------------------------------
// shell_session1
// ---------------------------------------------------------------------------

#[derive(Default)]
struct BoundedPipeBuffer {
    bytes: Vec<u8>,
    truncated: bool,
}

async fn stream_bounded_async_pipe<R: AsyncRead + Unpin>(
    mut reader: R,
    limit: usize,
    shared: Arc<std::sync::Mutex<BoundedPipeBuffer>>,
) {
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if let Ok(mut guard) = shared.lock() {
                    if guard.bytes.len() < limit {
                        let take = (limit - guard.bytes.len()).min(n);
                        guard.bytes.extend_from_slice(&buf[..take]);
                        if take < n {
                            guard.truncated = true;
                        }
                    } else {
                        guard.truncated = true;
                    }
                }
            }
        }
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn spawn_pipe_capture_task<R: AsyncRead + Unpin + Send + 'static>(
    reader: R,
    limit: usize,
) -> (
    AbortJoinOnDrop<()>,
    Arc<std::sync::Mutex<BoundedPipeBuffer>>,
) {
    let shared = Arc::new(std::sync::Mutex::new(BoundedPipeBuffer::default()));
    let shared_c = Arc::clone(&shared);
    let jh = tokio::spawn(stream_bounded_async_pipe(reader, limit, shared_c));
    (AbortJoinOnDrop(Some(jh)), shared)
}

#[cfg(not(windows))]
fn spawn_empty_pipe_capture<R: AsyncRead + Unpin + Send + 'static>(
    reader: Option<R>,
    limit: usize,
) -> (
    AbortJoinOnDrop<()>,
    Arc<std::sync::Mutex<BoundedPipeBuffer>>,
) {
    let shared = Arc::new(std::sync::Mutex::new(BoundedPipeBuffer::default()));
    let jh = match reader {
        Some(r) => {
            let shared_c = Arc::clone(&shared);
            Some(tokio::spawn(stream_bounded_async_pipe(r, limit, shared_c)))
        }
        None => None,
    };
    (AbortJoinOnDrop(jh), shared)
}

fn take_pipe_buffer(shared: &Arc<std::sync::Mutex<BoundedPipeBuffer>>) -> (Vec<u8>, bool) {
    if let Ok(mut g) = shared.lock() {
        let bytes = std::mem::take(&mut g.bytes);
        let truncated = g.truncated;
        (bytes, truncated)
    } else {
        (Vec::new(), false)
    }
}

struct AbortJoinOnDrop<T>(Option<tokio::task::JoinHandle<T>>);

impl<T> AbortJoinOnDrop<T> {
    fn abort_now(&mut self) {
        if let Some(h) = self.0.take() {
            h.abort();
        }
    }
}

impl<T> Drop for AbortJoinOnDrop<T> {
    fn drop(&mut self) {
        self.abort_now();
    }
}

async fn finish_pipe_pair_until(
    mut a: AbortJoinOnDrop<()>,
    mut b: AbortJoinOnDrop<()>,
    until_deadline: Instant,
) {
    let h1 = a.0.take();
    let h2 = b.0.take();
    let rem = remaining_until(until_deadline);
    if rem.is_zero() {
        if let Some(h) = h1 {
            h.abort();
        }
        if let Some(h) = h2 {
            h.abort();
        }
        return;
    }
    let abort1 = h1.as_ref().map(|h| h.abort_handle());
    let abort2 = h2.as_ref().map(|h| h.abort_handle());
    let join_fut = async {
        match (h1, h2) {
            (Some(x), Some(y)) => {
                let _ = tokio::join!(x, y);
            }
            (Some(x), None) | (None, Some(x)) => {
                let _ = x.await;
            }
            (None, None) => {}
        }
    };
    if tokio::time::timeout_at(tokio::time::Instant::from_std(until_deadline), join_fut)
        .await
        .is_err()
    {
        if let Some(ab) = abort1 {
            ab.abort();
        }
        if let Some(ab) = abort2 {
            ab.abort();
        }
    }
}

#[cfg(not(windows))]
struct ChildProcessCleanupGuard {
    child: Option<tokio::process::Child>,
    #[cfg(unix)]
    pid: u32,
}

#[cfg(not(windows))]
impl ChildProcessCleanupGuard {
    fn new(child: tokio::process::Child) -> Self {
        #[cfg(unix)]
        let pid = child.id().unwrap_or(0);
        Self {
            child: Some(child),
            #[cfg(unix)]
            pid,
        }
    }

    fn kill_tree_now(&mut self) {
        #[cfg(unix)]
        kill_unix_process_group(self.pid);
        if let Some(ref mut c) = self.child {
            let _ = c.start_kill();
        }
    }
}

#[cfg(not(windows))]
impl Drop for ChildProcessCleanupGuard {
    fn drop(&mut self) {
        self.kill_tree_now();
    }
}

async fn run_shell_session1(
    args: &Map<String, Value>,
    deadline: Instant,
    shell_sem: Arc<Semaphore>,
    bound_user: Option<&str>,
    mut cancel_rx: watch::Receiver<u64>,
) -> ComputerUseResultPayload {
    let Some(command) = optional_nonempty_str(args, "command") else {
        let payload = json!({
            "exitCode": Value::Null,
            "stdout": "",
            "stderr": "",
            "timedOut": false,
            "error": "command is required",
            "truncated": false,
        });
        return ComputerUseResultPayload {
            ok: false,
            content: vec![json!({ "type": "text", "text": payload.to_string() })],
            error: Some("command is required".to_string()),
            timed_out: false,
            truncated: false,
        };
    };

    let cwd = optional_nonempty_str(args, "cwd").map(PathBuf::from);
    let shell = optional_nonempty_str(args, "shell");

    let permit = tokio::select! {
        res = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), shell_sem.acquire_owned()) => {
            match res {
                Ok(Ok(p)) => p,
                Ok(Err(_)) => return ComputerUseResultPayload::failure("shell_semaphore_closed", false),
                Err(_) => return ComputerUseResultPayload::failure("shell_concurrency_timeout", true),
            }
        }
        _ = wait_cancel_changed(&mut cancel_rx) => {
            return ComputerUseResultPayload::failure("authority_revoked", false);
        }
    };

    let res = execute_shell_in_active_desktop(
        command,
        shell,
        cwd.as_deref(),
        bound_user,
        deadline,
        cancel_rx,
    )
    .await;
    drop(permit);
    res
}

async fn execute_shell_in_active_desktop(
    command: &str,
    shell: Option<&str>,
    cwd: Option<&Path>,
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))] bound_user: Option<&str>,
    deadline: Instant,
    #[cfg_attr(not(windows), allow(unused_mut))] mut cancel_rx: watch::Receiver<u64>,
) -> ComputerUseResultPayload {
    #[cfg(windows)]
    {
        use crate::remote_desktop::windows_session;

        let (exe_path, cmd_args, raw_suffix, extra_env_owned): (
            PathBuf,
            Vec<String>,
            Option<String>,
            Vec<(String, String)>,
        ) = if shell == Some("cmd") {
            (
                PathBuf::from(crate::user_context::trusted_windows_cmd_path()),
                vec![
                    "/d".to_string(),
                    "/v:on".to_string(),
                    "/s".to_string(),
                    "/c".to_string(),
                ],
                Some(crate::exec::build_windows_cmd_bootstrap_raw_arg()),
                vec![(
                    crate::exec::WINDOWS_CMD_BOOTSTRAP_ENV.to_string(),
                    command.to_string(),
                )],
            )
        } else {
            (
                PathBuf::from(crate::user_context::trusted_windows_powershell_path()),
                vec![
                    "-NoLogo".to_string(),
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-ExecutionPolicy".to_string(),
                    "Bypass".to_string(),
                    "-Command".to_string(),
                    command.to_string(),
                ],
                None,
                Vec::new(),
            )
        };

        let cwd_buf = cwd.map(Path::to_path_buf);
        let extra_refs: Vec<(&str, &str)> = extra_env_owned
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();

        let spawned = tokio::select! {
            _ = wait_cancel_changed(&mut cancel_rx) => {
                return ComputerUseResultPayload::failure("authority_revoked", false);
            }
            res = tokio::time::timeout_at(
                tokio::time::Instant::from_std(deadline),
                if windows_session::is_service_process() {
                    futures_util::future::Either::Left(windows_session::spawn_piped_in_active_user_session(
                        &exe_path,
                        &cmd_args,
                        raw_suffix.as_deref(),
                        cwd_buf.as_deref(),
                        true,
                        false,
                        &extra_refs,
                        deadline,
                    ))
                } else {
                    futures_util::future::Either::Right(windows_session::spawn_piped_in_current_session(
                        &exe_path,
                        &cmd_args,
                        raw_suffix.as_deref(),
                        cwd_buf.as_deref(),
                        true,
                        false,
                        &extra_refs,
                        deadline,
                    ))
                },
            ) => match res {
                Ok(inner) => inner,
                Err(_) => Err("shell_session1_timeout".to_string()),
            },
        };
        match spawned {
            Ok(proc_info) => {
                let (out_task, out_buf) = spawn_pipe_capture_task(
                    proc_info.stdout,
                    SHELL_SESSION1_OUTPUT_MAX_BYTES,
                );
                let (err_task, err_buf) = spawn_pipe_capture_task(
                    proc_info.stderr,
                    SHELL_SESSION1_OUTPUT_MAX_BYTES,
                );
                let mut ctl_reader = proc_info.ctl;

                let mut timed_out = false;
                let mut cancelled = false;
                let mut proxy_err: Option<String> = None;
                let exit_code = tokio::select! {
                    res = windows_session::read_cu_proxy_exit_frame(&mut ctl_reader, deadline) => {
                        match res {
                            Ok(code) => Some(code),
                            Err((err, is_to)) => {
                                timed_out = is_to;
                                if !is_to {
                                    proxy_err = Some(err);
                                }
                                None
                            }
                        }
                    }
                    _ = wait_cancel_changed(&mut cancel_rx) => {
                        cancelled = true;
                        None
                    }
                };
                if timed_out || cancelled {
                    drop(ctl_reader);
                    proc_info.process.terminate();
                    finish_pipe_pair_until(out_task, err_task, deadline).await;
                } else {
                    let drain_deadline = deadline.min(Instant::now() + Duration::from_millis(250));
                    finish_pipe_pair_until(out_task, err_task, drain_deadline).await;
                }
                let (out_bytes, out_trunc) = take_pipe_buffer(&out_buf);
                let (err_bytes, err_trunc) = take_pipe_buffer(&err_buf);
                let truncated = out_trunc || err_trunc;
                let stdout = String::from_utf8_lossy(&out_bytes).into_owned();
                let stderr = String::from_utf8_lossy(&err_bytes).into_owned();
                let err_str = if cancelled {
                    Some("authority_revoked".to_string())
                } else if timed_out {
                    Some("shell_session1_timeout".to_string())
                } else {
                    proxy_err
                };
                return format_shell_result(
                    exit_code,
                    stdout,
                    stderr,
                    timed_out,
                    truncated,
                    err_str.as_deref(),
                );
            }
            Err(err) => {
                let is_to = err.contains("timeout");
                return format_shell_result(None, String::new(), String::new(), is_to, false, Some(&err));
            }
        }
    }

    #[cfg(not(windows))]
    {
        let shell_bin = if shell == Some("bash") { "bash" } else { "sh" };
        #[cfg(target_os = "macos")]
        let cmd = {
            use crate::remote_desktop::ipc::{MACOS_ENV_PATH, MACOS_LAUNCHCTL_PATH, MACOS_SUDO_PATH};
            match resolve_macos_execution_identity().await {
                Ok(MacosExecutionIdentity::RootAqua(aqua)) => {
                    let mut c = tokio::process::Command::new(MACOS_LAUNCHCTL_PATH);
                    c.args([
                        "asuser",
                        &aqua.uid.to_string(),
                        MACOS_SUDO_PATH,
                        "-n",
                        "-u",
                        &aqua.name,
                        MACOS_ENV_PATH,
                        &format!("HOME={}", aqua.home),
                        &format!("TMPDIR={}", aqua.temp_dir),
                        "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                        shell_bin,
                        "-lc",
                        command,
                    ]);
                    if let Some(dir) = cwd {
                        c.current_dir(dir);
                    }
                    apply_unix_pgid_and_drop(&mut c, None);
                    c
                }
                Ok(MacosExecutionIdentity::NonRootCurrentUser) => {
                    let mut c = tokio::process::Command::new(shell_bin);
                    c.args(["-lc", command]);
                    if let Some(dir) = cwd {
                        c.current_dir(dir);
                    }
                    apply_unix_pgid_and_drop(&mut c, None);
                    c
                }
                Err(code) => {
                    return format_shell_result(None, String::new(), String::new(), false, false, Some(code));
                }
            }
        };

        #[cfg(target_os = "linux")]
        let cmd = {
            let ctx = match resolve_linux_desktop_context(false, false, bound_user).await {
                Ok(c) => c,
                Err(code) => {
                    return format_shell_result(None, String::new(), String::new(), false, false, Some(code));
                }
            };
            let mut c = tokio::process::Command::new(shell_bin);
            c.args(["-lc", command]);
            c.env_clear();
            for (k, v) in &ctx.env {
                c.env(k, v);
            }
            if let Some(dir) = cwd {
                c.current_dir(dir);
            } else if let Some(ref u) = ctx.user {
                if Path::new(&u.home).is_dir() {
                    c.current_dir(&u.home);
                }
            }
            let drop_user = ctx.user.as_ref().map(|u| (u.uid, u.gid));
            apply_unix_pgid_and_drop(&mut c, drop_user);
            c
        };

        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        let cmd = {
            let mut c = tokio::process::Command::new(shell_bin);
            c.args(["-lc", command]);
            if let Some(dir) = cwd {
                c.current_dir(dir);
            }
            apply_unix_pgid_and_drop(&mut c, None);
            c
        };

        spawn_and_collect_tokio_shell(cmd, deadline, cancel_rx).await
    }
}

#[cfg(not(windows))]
async fn spawn_and_collect_tokio_shell(
    mut cmd: tokio::process::Command,
    deadline: Instant,
    mut cancel_rx: watch::Receiver<u64>,
) -> ComputerUseResultPayload {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return format_shell_result(
                None,
                String::new(),
                String::new(),
                false,
                false,
                Some(&e.to_string()),
            );
        }
    };
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let mut guard = ChildProcessCleanupGuard::new(child);

    let (out_task, out_buf) = spawn_empty_pipe_capture(stdout_pipe, SHELL_SESSION1_OUTPUT_MAX_BYTES);
    let (err_task, err_buf) = spawn_empty_pipe_capture(stderr_pipe, SHELL_SESSION1_OUTPUT_MAX_BYTES);

    let mut timed_out = false;
    let mut cancelled = false;
    let wait_res = tokio::select! {
        res = tokio::time::timeout_at(
            tokio::time::Instant::from_std(deadline),
            guard.child.as_mut().unwrap().wait(),
        ) => {
            match res {
                Ok(r) => r.ok(),
                Err(_) => {
                    timed_out = true;
                    None
                }
            }
        }
        _ = wait_cancel_changed(&mut cancel_rx) => {
            cancelled = true;
            None
        }
    };
    if timed_out || cancelled {
        guard.kill_tree_now();
        if let Some(ref mut c) = guard.child {
            let _ = c.try_wait();
        }
        finish_pipe_pair_until(out_task, err_task, deadline).await;
    } else {
        let drain_deadline = deadline.min(Instant::now() + Duration::from_millis(250));
        finish_pipe_pair_until(out_task, err_task, drain_deadline).await;
    }
    let (out_bytes, out_trunc) = take_pipe_buffer(&out_buf);
    let (err_bytes, err_trunc) = take_pipe_buffer(&err_buf);
    let truncated = out_trunc || err_trunc;
    let stdout = String::from_utf8_lossy(&out_bytes).into_owned();
    let stderr = String::from_utf8_lossy(&err_bytes).into_owned();
    let exit_code = wait_res.and_then(|s| s.code());
    let err_str = if cancelled {
        Some("authority_revoked")
    } else if timed_out {
        Some("shell_session1_timeout")
    } else {
        None
    };
    format_shell_result(exit_code, stdout, stderr, timed_out, truncated, err_str)
}

fn truncate_str_to_json_budget(s: &str, max_json_bytes: usize) -> (String, bool) {
    let full_len = serde_json::to_string(s)
        .map(|j| j.len())
        .unwrap_or(usize::MAX);
    if full_len <= max_json_bytes {
        return (s.to_string(), false);
    }
    if max_json_bytes < 2 {
        return (String::new(), !s.is_empty());
    }
    let mut lo = 0usize;
    let mut hi = s.len();
    while lo < hi {
        let mid = lo + (hi - lo).div_ceil(2);
        let mut boundary = mid;
        while boundary > lo && !s.is_char_boundary(boundary) {
            boundary -= 1;
        }
        if boundary == lo {
            break;
        }
        let encoded_len = serde_json::to_string(&s[..boundary])
            .map(|j| j.len())
            .unwrap_or(usize::MAX);
        if encoded_len <= max_json_bytes {
            lo = boundary;
        } else {
            hi = boundary - 1;
        }
    }
    (s[..lo].to_string(), true)
}

fn format_shell_result(
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    timed_out: bool,
    truncated: bool,
    error: Option<&str>,
) -> ComputerUseResultPayload {
    // Measure metadata skeleton size assuming `truncated: true` (+1 byte vs `false`) so
    // the re-serialized payload is guaranteed to fit within `COMPUTER_USE_MAX_TEXT_BYTES`.
    let mut skeleton = json!({
        "exitCode": exit_code,
        "stdout": "",
        "stderr": "",
        "timedOut": timed_out,
        "truncated": true,
    });
    if let Some(err) = error {
        skeleton["error"] = json!(err);
    }
    let skeleton_bytes = skeleton.to_string().len();
    let stream_budget = COMPUTER_USE_MAX_TEXT_BYTES.saturating_sub(skeleton_bytes);
    let out_raw_len = serde_json::to_string(&stdout)
        .map(|j| j.len().saturating_sub(2))
        .unwrap_or(usize::MAX);
    let err_raw_len = serde_json::to_string(&stderr)
        .map(|j| j.len().saturating_sub(2))
        .unwrap_or(usize::MAX);

    let (out_cap, err_cap) = if out_raw_len.saturating_add(err_raw_len) <= stream_budget {
        (out_raw_len + 2, err_raw_len + 2)
    } else {
        let half = stream_budget / 2;
        if out_raw_len <= half {
            (out_raw_len + 2, stream_budget.saturating_sub(out_raw_len) + 2)
        } else if err_raw_len <= half {
            (stream_budget.saturating_sub(err_raw_len) + 2, err_raw_len + 2)
        } else {
            (half + 2, stream_budget.saturating_sub(half) + 2)
        }
    };

    let (stdout_fit, out_json_trunc) = truncate_str_to_json_budget(&stdout, out_cap);
    let (stderr_fit, err_json_trunc) = truncate_str_to_json_budget(&stderr, err_cap);
    let any_trunc = truncated || out_json_trunc || err_json_trunc;

    let mut payload = json!({
        "exitCode": exit_code,
        "stdout": stdout_fit,
        "stderr": stderr_fit,
        "timedOut": timed_out,
        "truncated": any_trunc,
    });
    if let Some(err) = error {
        payload["error"] = json!(err);
    }
    let text = payload.to_string();
    let ok = error.is_none() && !timed_out;
    if ok {
        ComputerUseResultPayload::success(vec![json!({ "type": "text", "text": text })], any_trunc)
    } else {
        let mut res = ComputerUseResultPayload::failure(error.unwrap_or("shell_session1_failed"), timed_out);
        res.content = vec![json!({ "type": "text", "text": text })];
        res.truncated = any_trunc;
        res
    }
}

// ---------------------------------------------------------------------------
// Built-in CDP Browser Automation (browser_*)
// ---------------------------------------------------------------------------

pub fn normalize_browser_user_agent(raw: &str) -> String {
    raw.replace("HeadlessChrome/", "Chrome/")
}

pub fn build_browser_launch_args_for_display(
    user_data_dir: &Path,
    args: &Map<String, Value>,
    is_linux: bool,
    has_graphical_display: bool,
    debug_port: u16,
) -> Vec<String> {
    let explicit_headless = args.get("headless").and_then(|v| v.as_bool());
    let headless = explicit_headless == Some(true)
        || (is_linux && explicit_headless != Some(false) && !has_graphical_display);
    let mut out = vec![
        format!("--remote-debugging-port={debug_port}"),
        "--remote-debugging-address=127.0.0.1".to_string(),
        format!("--user-data-dir={}", user_data_dir.to_string_lossy()),
        "--no-first-run".to_string(),
        "--no-default-browser-check".to_string(),
        "--disable-background-networking".to_string(),
        "--disable-blink-features=AutomationControlled".to_string(),
    ];
    if let Some(ua) = optional_nonempty_str(args, "userAgent") {
        out.push(format!("--user-agent={}", normalize_browser_user_agent(ua)));
    }
    if headless {
        out.insert(1, "--headless=new".to_string());
    }
    if is_linux {
        out.insert(1, "--disable-dev-shm-usage".to_string());
        if args.get("noSandbox").and_then(|v| v.as_bool()) != Some(false) {
            out.insert(1, "--no-sandbox".to_string());
        }
    }
    out.push("about:blank".to_string());
    out
}

fn browser_executable_candidates(args: &Map<String, Value>) -> Vec<String> {
    if let Some(explicit) = optional_nonempty_str(args, "executablePath")
        .map(ToString::to_string)
        .or_else(|| {
            std::env::var("IMCODES_BROWSER_EXE")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
    {
        return vec![explicit];
    }
    let channel = optional_nonempty_str(args, "channel").map(|s| s.to_ascii_lowercase());
    let wants = |name: &str| -> bool {
        match channel.as_deref() {
            None => true,
            Some(c) => c == name || (name == "msedge" && c == "edge"),
        }
    };
    let mut out = Vec::new();
    #[cfg(target_os = "windows")]
    {
        if wants("msedge") {
            out.push(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe".to_string());
            out.push(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe".to_string());
            if let Ok(local) = std::env::var("LOCALAPPDATA") {
                out.push(format!(r"{local}\Microsoft\Edge\Application\msedge.exe"));
            }
        }
        if wants("chrome") {
            out.push(r"C:\Program Files\Google\Chrome\Application\chrome.exe".to_string());
            out.push(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe".to_string());
            if let Ok(local) = std::env::var("LOCALAPPDATA") {
                out.push(format!(r"{local}\Google\Chrome\Application\chrome.exe"));
            }
        }
        if let Ok(entries) = std::fs::read_dir(r"C:\Users") {
            for entry in entries.flatten() {
                let p = entry.path();
                if !p.is_dir() {
                    continue;
                }
                if wants("msedge") {
                    out.push(p.join(r"AppData\Local\Microsoft\Edge\Application\msedge.exe").to_string_lossy().into_owned());
                }
                if wants("chrome") {
                    out.push(p.join(r"AppData\Local\Google\Chrome\Application\chrome.exe").to_string_lossy().into_owned());
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if wants("chrome") {
            out.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".to_string());
        }
        if wants("msedge") {
            out.push("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge".to_string());
        }
        if wants("chromium") {
            out.push("/Applications/Chromium.app/Contents/MacOS/Chromium".to_string());
        }
    }
    #[cfg(target_os = "linux")]
    {
        if wants("chrome") {
            out.extend([
                "/usr/bin/google-chrome".to_string(),
                "/usr/bin/google-chrome-stable".to_string(),
                "google-chrome".to_string(),
                "google-chrome-stable".to_string(),
            ]);
        }
        if wants("chromium") {
            out.extend([
                "/usr/bin/chromium".to_string(),
                "/usr/bin/chromium-browser".to_string(),
                "chromium".to_string(),
                "chromium-browser".to_string(),
            ]);
        }
        if wants("msedge") {
            out.extend([
                "/usr/bin/microsoft-edge".to_string(),
                "/usr/bin/microsoft-edge-stable".to_string(),
                "microsoft-edge".to_string(),
                "microsoft-edge-stable".to_string(),
            ]);
        }
    }
    out
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn join_lexical_dot_clean(base: &Path, rel: &Path) -> PathBuf {
    let mut out = base.to_path_buf();
    for comp in rel.components() {
        match comp {
            std::path::Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

fn find_in_path_matching_with<F>(
    bin: &str,
    path_var: Option<&std::ffi::OsStr>,
    cwd: Option<&Path>,
    pred: F,
) -> Option<PathBuf>
where
    F: Fn(&Path) -> bool,
{
    let path_var = path_var?;
    for dir in std::env::split_paths(path_var) {
        let raw_candidate = if dir.as_os_str().is_empty() {
            PathBuf::from(bin)
        } else {
            dir.join(bin)
        };
        let candidate = if raw_candidate.is_absolute() {
            raw_candidate
        } else if let Some(base) = cwd {
            join_lexical_dot_clean(base, &raw_candidate)
        } else {
            raw_candidate
        };
        if is_executable_file(&candidate) && pred(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn find_in_path_matching<F>(bin: &str, pred: F) -> Option<PathBuf>
where
    F: Fn(&Path) -> bool,
{
    let path_var = std::env::var_os("PATH")?;
    let cwd = std::env::current_dir().ok();
    find_in_path_matching_with(bin, Some(path_var.as_os_str()), cwd.as_deref(), pred)
}

fn find_in_path(bin: &str) -> Option<PathBuf> {
    find_in_path_matching(bin, |_| true)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
const SNAP_WRAPPER_MARKERS: &[&str] = &[
    "/snap/bin/",
    "/usr/bin/snap",
    "snap run",
    "snap install",
    "chromium snap",
    "firefox snap",
    "transitional package",
];

#[cfg(all(unix, any(target_os = "linux", test)))]
const MAX_SNAP_SYMLINK_HOPS: usize = 16;

#[cfg(all(unix, any(target_os = "linux", test)))]
fn matches_snap_path(candidate: &Path) -> bool {
    let s = candidate.to_string_lossy();
    s.starts_with("/snap/")
        || s.starts_with("/var/lib/snapd/snap/")
        || s == "/usr/bin/snap"
        || candidate.file_name().and_then(|n| n.to_str()) == Some("snap")
}

#[cfg(all(unix, any(target_os = "linux", test)))]
fn is_linux_snap_browser_wrapper(candidate: &Path) -> bool {
    let raw = candidate.to_string_lossy();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    let normalized = Path::new(trimmed);
    if matches_snap_path(normalized) {
        return true;
    }

    let mut current = if normalized.is_absolute() {
        normalized.to_path_buf()
    } else {
        let base = std::env::current_dir()
            .ok()
            .and_then(|d| std::fs::canonicalize(&d).ok().or(Some(d)))
            .unwrap_or_else(|| PathBuf::from("."));
        base.join(normalized)
    };
    let mut visited = HashSet::new();
    for _ in 0..MAX_SNAP_SYMLINK_HOPS {
        if matches_snap_path(&current) {
            return true;
        }
        let parent_dir = current.parent().unwrap_or_else(|| Path::new("/"));
        let real_parent =
            std::fs::canonicalize(parent_dir).unwrap_or_else(|_| parent_dir.to_path_buf());
        let canonical_entry = if let Some(name) = current.file_name() {
            real_parent.join(name)
        } else {
            real_parent.clone()
        };
        if matches_snap_path(&canonical_entry) {
            return true;
        }
        if !visited.insert(canonical_entry.clone()) {
            break;
        }
        let Ok(link_meta) = std::fs::symlink_metadata(&canonical_entry) else {
            break;
        };
        if !link_meta.file_type().is_symlink() {
            break;
        }
        let Ok(raw_target) = std::fs::read_link(&canonical_entry) else {
            break;
        };
        let next = if raw_target.is_absolute() {
            raw_target
        } else {
            real_parent.join(raw_target)
        };
        if matches_snap_path(&next) {
            return true;
        }
        current = next;
    }

    if let Ok(resolved) = std::fs::canonicalize(normalized) {
        if matches_snap_path(&resolved) {
            return true;
        }
    }

    if let Ok(meta) = std::fs::metadata(normalized) {
        if meta.is_file() && meta.len() <= 32 * 1024 {
            if let Ok(mut f) = std::fs::File::open(normalized) {
                use std::io::Read as _;
                let limit = (meta.len() as usize).min(4096);
                let mut buf = vec![0u8; limit];
                if let Ok(n) = f.read(&mut buf) {
                    if n >= 2 && buf[0] == b'#' && buf[1] == b'!' {
                        let head = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                        if SNAP_WRAPPER_MARKERS.iter().any(|m| head.contains(m)) {
                            return true;
                        }
                    }
                }
            }
        }
    }

    false
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
enum UnixExecIdentity {
    /// Child process retains the current process's effective UID/GID, supplementary groups, and ACLs.
    CurrentProcess,
    /// Root daemon drops privileges via `setgroups([gid])`, `setgid(gid)`, and `setuid(uid)`.
    Dropped { uid: u32, gid: u32 },
    /// Test helper identity with explicit supplementary groups.
    #[cfg(test)]
    Explicit {
        uid: u32,
        gid: u32,
        groups: Vec<u32>,
    },
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
fn current_unix_exec_identity(
    target_user: Option<&crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile>,
) -> UnixExecIdentity {
    let is_effective_root = unsafe { libc::geteuid() } == 0;
    if is_effective_root {
        match target_user {
            Some(u) if u.uid != 0 => UnixExecIdentity::Dropped {
                uid: u.uid,
                gid: u.gid,
            },
            _ => UnixExecIdentity::CurrentProcess,
        }
    } else {
        UnixExecIdentity::CurrentProcess
    }
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[derive(Debug, Clone, Copy)]
#[allow(dead_code)]
struct UnixPathTrustMeta {
    uid: u32,
    gid: u32,
    mode: u32,
    is_symlink: bool,
    is_dir: bool,
    is_file: bool,
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
fn fs_trust_lstat(path: &Path) -> Option<UnixPathTrustMeta> {
    use std::os::unix::fs::MetadataExt;
    let st = std::fs::symlink_metadata(path).ok()?;
    Some(UnixPathTrustMeta {
        uid: st.uid(),
        gid: st.gid(),
        mode: st.mode(),
        is_symlink: st.file_type().is_symlink(),
        is_dir: st.is_dir(),
        is_file: st.is_file(),
    })
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
fn fs_eaccess_x_ok(path: &Path) -> bool {
    let Ok(c_path) = std::ffi::CString::new(path.as_os_str().to_string_lossy().as_bytes()) else {
        return false;
    };
    unsafe { libc::faccessat(libc::AT_FDCWD, c_path.as_ptr(), libc::X_OK, libc::AT_EACCESS) == 0 }
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
fn can_uid_gid_mode_exec_or_traverse(
    meta: UnixPathTrustMeta,
    euid: u32,
    egid: u32,
    groups: &[u32],
) -> bool {
    if euid == 0 {
        return if meta.is_dir {
            true
        } else {
            (meta.mode & 0o111) != 0
        };
    }
    if meta.uid == euid {
        (meta.mode & 0o100) != 0
    } else if meta.gid == egid || groups.contains(&meta.gid) {
        (meta.mode & 0o010) != 0
    } else {
        (meta.mode & 0o001) != 0
    }
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
fn can_identity_exec_or_traverse_with<FAccess>(
    path: &Path,
    meta: UnixPathTrustMeta,
    exec_identity: &UnixExecIdentity,
    access_x_ok: &FAccess,
) -> bool
where
    FAccess: Fn(&Path) -> bool,
{
    match exec_identity {
        UnixExecIdentity::CurrentProcess => {
            (meta.is_dir || (meta.mode & 0o111) != 0) && access_x_ok(path)
        }
        UnixExecIdentity::Dropped { uid, gid } => {
            can_uid_gid_mode_exec_or_traverse(meta, *uid, *gid, &[])
        }
        #[cfg(test)]
        UnixExecIdentity::Explicit { uid, gid, groups } => {
            can_uid_gid_mode_exec_or_traverse(meta, *uid, *gid, groups)
        }
    }
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
fn ancestors_traversable_by_with<FLstat, FAccess>(
    start_dir: Option<&Path>,
    exec_identity: &UnixExecIdentity,
    lstat_fn: &FLstat,
    access_x_ok: &FAccess,
) -> bool
where
    FLstat: Fn(&Path) -> Option<UnixPathTrustMeta>,
    FAccess: Fn(&Path) -> bool,
{
    let Some(mut current) = start_dir else {
        return true;
    };
    loop {
        if current.as_os_str().is_empty() {
            return false;
        }
        let Some(st) = lstat_fn(current) else {
            return false;
        };
        if !st.is_symlink
            && (!st.is_dir
                || !can_identity_exec_or_traverse_with(current, st, exec_identity, access_x_ok))
        {
            return false;
        }
        let Some(parent) = current.parent() else {
            break;
        };
        if parent == current {
            break;
        }
        current = parent;
    }
    true
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
fn is_usable_linux_auto_browser_with<FLstat, FCanon, FAccess>(
    candidate: &Path,
    exec_identity: &UnixExecIdentity,
    cwd: Option<&Path>,
    lstat_fn: FLstat,
    canon_fn: FCanon,
    access_x_ok: FAccess,
) -> bool
where
    FLstat: Fn(&Path) -> Option<UnixPathTrustMeta>,
    FCanon: Fn(&Path) -> Option<PathBuf>,
    FAccess: Fn(&Path) -> bool,
{
    let abs_candidate_buf;
    let abs_candidate = if candidate.is_absolute() {
        candidate
    } else if let Some(base) = cwd {
        abs_candidate_buf = join_lexical_dot_clean(base, candidate);
        abs_candidate_buf.as_path()
    } else {
        return false;
    };
    if is_linux_snap_browser_wrapper(abs_candidate) {
        return false;
    }
    if !ancestors_traversable_by_with(
        abs_candidate.parent(),
        exec_identity,
        &lstat_fn,
        &access_x_ok,
    ) {
        return false;
    }
    let Some(real_exe) = canon_fn(abs_candidate) else {
        return false;
    };
    if !ancestors_traversable_by_with(real_exe.parent(), exec_identity, &lstat_fn, &access_x_ok) {
        return false;
    }
    let Some(real_st) = lstat_fn(&real_exe) else {
        return false;
    };
    real_st.is_file && can_identity_exec_or_traverse_with(&real_exe, real_st, exec_identity, &access_x_ok)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
fn is_usable_linux_auto_browser(candidate: &Path, exec_identity: &UnixExecIdentity) -> bool {
    let cwd = std::env::current_dir().ok();
    is_executable_file(candidate)
        && is_usable_linux_auto_browser_with(
            candidate,
            exec_identity,
            cwd.as_deref(),
            fs_trust_lstat,
            |p| std::fs::canonicalize(p).ok(),
            fs_eaccess_x_ok,
        )
}

#[cfg(all(unix, any(target_os = "linux", test)))]
fn is_trusted_owner(uid: u32, trusted_uid: Option<u32>) -> bool {
    match trusted_uid {
        None => true,
        Some(0) => uid == 0,
        Some(t) => uid == t || uid == 0,
    }
}

#[cfg(all(unix, any(target_os = "linux", test)))]
fn lookup_unix_group_members_by_gid(gid: u32) -> Option<Vec<String>> {
    let mut grp = std::mem::MaybeUninit::<libc::group>::uninit();
    let mut buf = vec![0u8; 4096];
    loop {
        let mut result: *mut libc::group = std::ptr::null_mut();
        let rc = unsafe {
            libc::getgrgid_r(
                gid as libc::gid_t,
                grp.as_mut_ptr(),
                buf.as_mut_ptr().cast::<libc::c_char>(),
                buf.len(),
                &mut result,
            )
        };
        if rc == libc::ERANGE {
            if buf.len() >= 1024 * 1024 {
                return None;
            }
            buf.resize(buf.len() * 2, 0);
            continue;
        }
        if rc != 0 || result.is_null() {
            return None;
        }
        let gr = unsafe { &*result };
        let mut members = Vec::new();
        if !gr.gr_mem.is_null() {
            let mut idx = 0;
            loop {
                let ptr = unsafe { *gr.gr_mem.add(idx) };
                if ptr.is_null() {
                    break;
                }
                members.push(
                    unsafe { std::ffi::CStr::from_ptr(ptr) }
                        .to_string_lossy()
                        .into_owned(),
                );
                idx += 1;
            }
        }
        return Some(members);
    }
}

#[cfg(all(unix, any(target_os = "linux", test)))]
fn parse_nsswitch_sources(line_value: &str) -> Option<Vec<String>> {
    let mut cleaned = String::with_capacity(line_value.len());
    let mut in_bracket = false;
    for ch in line_value.chars() {
        if ch == '[' {
            if in_bracket {
                return None;
            }
            in_bracket = true;
            cleaned.push(' ');
        } else if ch == ']' {
            if !in_bracket {
                return None;
            }
            in_bracket = false;
            cleaned.push(' ');
        } else if !in_bracket {
            cleaned.push(ch);
        }
    }
    if in_bracket {
        return None;
    }
    Some(cleaned.split_whitespace().map(str::to_string).collect())
}

#[cfg(all(unix, any(target_os = "linux", test)))]
fn nsswitch_proves_local_passwd_group_authoritative(
    nsswitch_text: &str,
    uid: u32,
    systemd_userdb_entries: Option<&[String]>,
    systemd_static_userdb_entries: Option<&[String]>,
) -> bool {
    let mut passwd_sources: Option<Vec<String>> = None;
    let mut group_sources: Option<Vec<String>> = None;
    let mut initgroups_sources: Option<Vec<String>> = None;

    for raw_line in nsswitch_text.lines() {
        let no_comment = raw_line.split('#').next().unwrap_or("").trim();
        if no_comment.is_empty() {
            continue;
        }
        let Some((db, rest)) = no_comment.split_once(':') else {
            continue;
        };
        let db = db.trim();
        match db {
            "passwd" => {
                if passwd_sources.is_some() {
                    return false;
                }
                let Some(parsed) = parse_nsswitch_sources(rest) else {
                    return false;
                };
                passwd_sources = Some(parsed);
            }
            "group" => {
                if group_sources.is_some() {
                    return false;
                }
                let Some(parsed) = parse_nsswitch_sources(rest) else {
                    return false;
                };
                group_sources = Some(parsed);
            }
            "initgroups" => {
                if initgroups_sources.is_some() {
                    return false;
                }
                let Some(parsed) = parse_nsswitch_sources(rest) else {
                    return false;
                };
                initgroups_sources = Some(parsed);
            }
            _ => {}
        }
    }

    let (Some(pw), Some(gr)) = (passwd_sources, group_sources) else {
        return false;
    };
    if pw.first().map(String::as_str) != Some("files")
        || gr.first().map(String::as_str) != Some("files")
    {
        return false;
    }
    if let Some(ref ig) = initgroups_sources {
        if ig.first().map(String::as_str) != Some("files") {
            return false;
        }
    }

    let mut uses_systemd = false;
    for src in pw
        .iter()
        .chain(gr.iter())
        .chain(initgroups_sources.iter().flatten())
    {
        match src.as_str() {
            "files" => {}
            "systemd" => uses_systemd = true,
            _ => return false,
        }
    }

    if uses_systemd {
        // Reject systemd dynamic-user range, any external userdb socket besides
        // `io.systemd.DynamicUser`, and any static drop-in userdb records.
        if uid >= 61_184 {
            return false;
        }
        let Some(entries) = systemd_userdb_entries else {
            return false;
        };
        if entries
            .iter()
            .any(|name| name != "io.systemd.DynamicUser")
        {
            return false;
        }
        let Some(static_entries) = systemd_static_userdb_entries else {
            return false;
        };
        if !static_entries.is_empty() {
            return false;
        }
    }
    true
}

#[cfg(all(unix, any(target_os = "linux", test)))]
fn parse_passwd_entry_for_upg(passwd_text: &str, owner_uid: u32, gid: u32) -> Option<String> {
    let mut matched_owner: Option<(String, u32)> = None;
    for raw_line in passwd_text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('+') || line.starts_with('-') {
            return None;
        }
        let mut parts = line.split(':');
        let name = parts.next()?.trim();
        let _pass = parts.next()?;
        let uid = parts.next()?.parse::<u32>().ok()?;
        let pw_gid = parts.next()?.parse::<u32>().ok()?;
        if uid == owner_uid {
            if matched_owner.is_some() {
                return None;
            }
            matched_owner = Some((name.to_string(), pw_gid));
        } else if pw_gid == gid {
            return None;
        }
    }
    let (owner_name, owner_gid) = matched_owner?;
    if owner_name.is_empty() || owner_gid != gid {
        return None;
    }
    Some(owner_name)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
fn parse_group_has_only_owner(group_text: &str, owner_name: &str, gid: u32) -> bool {
    let mut matched_members: Option<Vec<String>> = None;
    for raw_line in group_text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('+') || line.starts_with('-') {
            return false;
        }
        let mut parts = line.split(':');
        let Some(_name) = parts.next() else {
            return false;
        };
        let Some(_pass) = parts.next() else {
            return false;
        };
        let Some(Ok(entry_gid)) = parts.next().map(str::parse::<u32>) else {
            return false;
        };
        let Some(members_str) = parts.next() else {
            return false;
        };
        if entry_gid == gid {
            if matched_members.is_some() {
                return false;
            }
            matched_members = Some(
                members_str
                    .split(',')
                    .map(str::trim)
                    .filter(|m| !m.is_empty())
                    .map(str::to_string)
                    .collect(),
            );
        }
    }
    let Some(members) = matched_members else {
        return false;
    };
    !members.iter().any(|m| m != owner_name)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(clippy::too_many_arguments)]
fn is_sole_member_private_group_with<FUser, FGroup>(
    uid: u32,
    gid: u32,
    nsswitch_text: &str,
    systemd_userdb_entries: Option<&[String]>,
    systemd_static_userdb_entries: Option<&[String]>,
    passwd_text: &str,
    group_text: &str,
    lookup_user: &FUser,
    lookup_group_members: &FGroup,
) -> bool
where
    FUser: Fn(u32) -> Option<(String, u32)>,
    FGroup: Fn(u32) -> Option<Vec<String>>,
{
    if uid == 0 || uid != gid {
        return false;
    }
    if !nsswitch_proves_local_passwd_group_authoritative(
        nsswitch_text,
        uid,
        systemd_userdb_entries,
        systemd_static_userdb_entries,
    ) {
        return false;
    }
    let Some(owner_name) = parse_passwd_entry_for_upg(passwd_text, uid, gid) else {
        return false;
    };
    if !parse_group_has_only_owner(group_text, &owner_name, gid) {
        return false;
    }
    let Some((nss_name, nss_gid)) = lookup_user(uid) else {
        return false;
    };
    if nss_name != owner_name || nss_gid != gid {
        return false;
    }
    let Some(nss_members) = lookup_group_members(gid) else {
        return false;
    };
    !nss_members.iter().any(|m| m != &owner_name)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
fn read_userdb_dir_entries(dirs: &[&str]) -> Option<Vec<String>> {
    let mut names = Vec::new();
    for dir in dirs {
        match std::fs::read_dir(Path::new(dir)) {
            Ok(entries) => {
                for entry in entries {
                    let entry = entry.ok()?;
                    names.push(entry.file_name().to_string_lossy().into_owned());
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
    }
    Some(names)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
const SYSTEMD_STATIC_USERDB_DIRS: &[&str] = &[
    "/etc/userdb",
    "/run/userdb",
    "/run/host/userdb",
    "/usr/lib/userdb",
];

#[cfg(all(unix, any(target_os = "linux", test)))]
fn make_cached_private_group_checker() -> impl Fn(u32, u32) -> bool {
    let cache = std::cell::RefCell::new(HashMap::<(u32, u32), bool>::new());
    move |uid: u32, gid: u32| -> bool {
        if let Some(&cached) = cache.borrow().get(&(uid, gid)) {
            return cached;
        }
        let val = if uid == 0 || uid != gid {
            false
        } else if let (Ok(nsswitch_text), Ok(passwd_text), Ok(group_text)) = (
            std::fs::read_to_string("/etc/nsswitch.conf"),
            std::fs::read_to_string("/etc/passwd"),
            std::fs::read_to_string("/etc/group"),
        ) {
            let userdb_entries = read_userdb_dir_entries(&["/run/systemd/userdb"]);
            let static_userdb_entries = read_userdb_dir_entries(SYSTEMD_STATIC_USERDB_DIRS);
            is_sole_member_private_group_with(
                uid,
                gid,
                &nsswitch_text,
                userdb_entries.as_deref(),
                static_userdb_entries.as_deref(),
                &passwd_text,
                &group_text,
                &|u| {
                    crate::user_context::lookup_unix_user_by_uid(u as libc::uid_t)
                        .map(|info| (info.username, info.gid))
                },
                &lookup_unix_group_members_by_gid,
            )
        } else {
            false
        };
        cache.borrow_mut().insert((uid, gid), val);
        val
    }
}

#[cfg(all(unix, any(target_os = "linux", test)))]
fn is_unix_trust_mode_safe<FPrivate>(
    uid: u32,
    gid: u32,
    mode: u32,
    allow_root_sticky_temp: bool,
    is_private_group: &FPrivate,
) -> bool
where
    FPrivate: Fn(u32, u32) -> bool,
{
    if (mode & 0o022) == 0 {
        return true;
    }
    if allow_root_sticky_temp && uid == 0 && (mode & 0o1000) != 0 {
        return true;
    }
    (mode & 0o002) == 0 && uid > 0 && is_private_group(uid, gid)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
fn ancestors_are_safe_with<FLstat, FAccess, FPrivate>(
    start_path: &Path,
    trusted_uid: Option<u32>,
    exec_identity: &UnixExecIdentity,
    strict_from: bool,
    lstat_fn: &FLstat,
    access_x_ok: &FAccess,
    is_private_group: &FPrivate,
) -> bool
where
    FLstat: Fn(&Path) -> Option<UnixPathTrustMeta>,
    FAccess: Fn(&Path) -> bool,
    FPrivate: Fn(u32, u32) -> bool,
{
    let mut current = start_path;
    loop {
        let Some(st) = lstat_fn(current) else {
            return false;
        };
        if !is_trusted_owner(st.uid, trusted_uid) {
            return false;
        }
        if !is_unix_trust_mode_safe(st.uid, st.gid, st.mode, !strict_from, is_private_group) {
            return false;
        }
        if st.is_symlink
            || !st.is_dir
            || !can_identity_exec_or_traverse_with(current, st, exec_identity, access_x_ok)
        {
            return false;
        }
        let Some(parent) = current.parent() else {
            break;
        };
        if parent == current {
            break;
        }
        current = parent;
    }
    true
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
#[allow(clippy::too_many_arguments)]
fn resolve_trusted_playwright_executable_with<FLstat, FCanon, FAccess, FPrivate>(
    root: &Path,
    version_dir_name: &str,
    rel_exe: &str,
    trusted_uid: Option<u32>,
    exec_identity: &UnixExecIdentity,
    lstat_fn: &FLstat,
    canon_fn: &FCanon,
    access_x_ok: &FAccess,
    is_private_group: &FPrivate,
) -> Option<PathBuf>
where
    FLstat: Fn(&Path) -> Option<UnixPathTrustMeta>,
    FCanon: Fn(&Path) -> Option<PathBuf>,
    FAccess: Fn(&Path) -> bool,
    FPrivate: Fn(u32, u32) -> bool,
{
    let configured_root = if root.is_absolute() {
        root.to_path_buf()
    } else {
        let base = std::env::current_dir().ok()?;
        join_lexical_dot_clean(&base, root)
    };
    let version_dir = configured_root.join(version_dir_name);
    let rel_path = Path::new(rel_exe);
    let sub_dir = version_dir.join(rel_path.parent()?);
    let exe_path = version_dir.join(rel_path);

    let root_lstat = lstat_fn(&configured_root)?;
    if !is_trusted_owner(root_lstat.uid, trusted_uid) {
        return None;
    }

    for dir in [&version_dir, &sub_dir] {
        let st = lstat_fn(dir)?;
        if st.is_symlink || !st.is_dir {
            return None;
        }
    }
    let exe_lstat = lstat_fn(&exe_path)?;
    if exe_lstat.is_symlink || !exe_lstat.is_file {
        return None;
    }

    let real_root = canon_fn(&configured_root)?;
    let real_exe = canon_fn(&exe_path)?;
    let rel_from_root = real_exe.strip_prefix(&real_root).ok()?;
    if rel_from_root.as_os_str().is_empty() {
        return None;
    }

    if let Some(parent) = configured_root.parent() {
        if !ancestors_are_safe_with(
            parent,
            trusted_uid,
            exec_identity,
            false,
            lstat_fn,
            access_x_ok,
            is_private_group,
        ) {
            return None;
        }
    }

    let mut cur: &Path = &real_exe;
    loop {
        let st = lstat_fn(cur)?;
        if !is_trusted_owner(st.uid, trusted_uid) {
            return None;
        }
        if !is_unix_trust_mode_safe(st.uid, st.gid, st.mode, false, is_private_group) {
            return None;
        }
        if !can_identity_exec_or_traverse_with(cur, st, exec_identity, access_x_ok) {
            return None;
        }
        if cur == real_root {
            if let Some(parent_above_root) = cur.parent() {
                if parent_above_root != cur
                    && !ancestors_are_safe_with(
                        parent_above_root,
                        trusted_uid,
                        exec_identity,
                        false,
                        lstat_fn,
                        access_x_ok,
                        is_private_group,
                    )
                {
                    return None;
                }
            }
            break;
        }
        cur = cur.parent()?;
    }

    let real_exe_st = lstat_fn(&real_exe)?;
    (real_exe_st.is_file
        && can_identity_exec_or_traverse_with(&real_exe, real_exe_st, exec_identity, access_x_ok))
    .then_some(real_exe)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
fn resolve_trusted_playwright_executable(
    root: &Path,
    version_dir_name: &str,
    rel_exe: &str,
    trusted_uid: Option<u32>,
    exec_identity: &UnixExecIdentity,
) -> Option<PathBuf> {
    let is_private_group = make_cached_private_group_checker();
    resolve_trusted_playwright_executable_with(
        root,
        version_dir_name,
        rel_exe,
        trusted_uid,
        exec_identity,
        &fs_trust_lstat,
        &|p| std::fs::canonicalize(p).ok(),
        &fs_eaccess_x_ok,
        &is_private_group,
    )
}

#[cfg(all(unix, any(target_os = "linux", test)))]
fn parse_playwright_chromium_revision(dir_name: &str) -> Option<u64> {
    let rest = dir_name.strip_prefix("chromium-")?;
    let digits_len = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits_len == 0 {
        return None;
    }
    let tail = &rest[digits_len..];
    if !tail.is_empty() && !tail.starts_with('-') && !tail.starts_with('_') {
        return None;
    }
    rest[..digits_len].parse::<u64>().ok()
}

#[cfg(all(unix, any(target_os = "linux", test)))]
fn collect_playwright_cache_roots_with(
    xdg_cache_home: Option<&str>,
    target_home: Option<&str>,
    current_home: Option<&str>,
    playwright_browsers_path: Option<&str>,
    cwd: Option<&Path>,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut add_root = |candidate: Option<&str>, allow_relative: bool| {
        let Some(trimmed) = candidate.map(str::trim).filter(|s| !s.is_empty()) else {
            return;
        };
        let p = Path::new(trimmed);
        let normalized = if p.is_absolute() {
            p.to_path_buf()
        } else if allow_relative {
            let Some(base) = cwd else {
                return;
            };
            join_lexical_dot_clean(base, p)
        } else {
            return;
        };
        if seen.insert(normalized.clone()) {
            roots.push(normalized);
        }
    };

    if let Some(xdg) = xdg_cache_home.map(str::trim).filter(|s| !s.is_empty()) {
        if Path::new(xdg).is_absolute() {
            let joined = Path::new(xdg).join("ms-playwright");
            add_root(joined.to_str(), false);
        }
    }
    if let Some(home) = target_home.map(str::trim).filter(|s| !s.is_empty()) {
        let joined = Path::new(home).join(".cache").join("ms-playwright");
        add_root(joined.to_str(), false);
    }
    if let Some(home) = current_home.map(str::trim).filter(|s| !s.is_empty()) {
        let joined = Path::new(home).join(".cache").join("ms-playwright");
        add_root(joined.to_str(), false);
    }
    if let Some(env_pw) = playwright_browsers_path
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "0")
    {
        add_root(Some(env_pw), true);
    }
    roots
}

#[cfg(all(unix, any(target_os = "linux", test)))]
const PLAYWRIGHT_CHROMIUM_RELATIVE_EXES: &[&str] = &["chrome-linux64/chrome", "chrome-linux/chrome"];

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(clippy::too_many_arguments)]
fn find_playwright_chromium_executable_with_ops<
    FRootIsDir,
    FListDirs,
    FLstat,
    FCanon,
    FAccess,
    FPrivate,
>(
    xdg_cache_home: Option<&str>,
    target_home: Option<&str>,
    current_home: Option<&str>,
    playwright_browsers_path: Option<&str>,
    cwd: Option<&Path>,
    trusted_uid: Option<u32>,
    exec_identity: &UnixExecIdentity,
    root_is_dir: FRootIsDir,
    list_subdirs: FListDirs,
    lstat_fn: FLstat,
    canon_fn: FCanon,
    access_x_ok: FAccess,
    is_private_group: FPrivate,
) -> Option<PathBuf>
where
    FRootIsDir: Fn(&Path) -> bool,
    FListDirs: Fn(&Path) -> Vec<String>,
    FLstat: Fn(&Path) -> Option<UnixPathTrustMeta>,
    FCanon: Fn(&Path) -> Option<PathBuf>,
    FAccess: Fn(&Path) -> bool,
    FPrivate: Fn(u32, u32) -> bool,
{
    #[derive(Clone)]
    struct PwCandidate {
        revision: u64,
        root_order: usize,
        rel_order: usize,
        root: PathBuf,
        version_dir_name: String,
        rel_exe: &'static str,
    }

    let roots = collect_playwright_cache_roots_with(
        xdg_cache_home,
        target_home,
        current_home,
        playwright_browsers_path,
        cwd,
    );
    let mut candidates: Vec<PwCandidate> = Vec::new();
    for (root_order, root) in roots.iter().enumerate() {
        if !root_is_dir(root) {
            continue;
        }
        for dir_name in list_subdirs(root) {
            let Some(revision) = parse_playwright_chromium_revision(&dir_name) else {
                continue;
            };
            for (rel_order, &rel_exe) in PLAYWRIGHT_CHROMIUM_RELATIVE_EXES.iter().enumerate() {
                candidates.push(PwCandidate {
                    revision,
                    root_order,
                    rel_order,
                    root: root.clone(),
                    version_dir_name: dir_name.clone(),
                    rel_exe,
                });
            }
        }
    }

    candidates.sort_by(|a, b| {
        b.revision
            .cmp(&a.revision)
            .then_with(|| a.root_order.cmp(&b.root_order))
            .then_with(|| a.rel_order.cmp(&b.rel_order))
    });

    for c in candidates {
        if let Some(verified) = resolve_trusted_playwright_executable_with(
            &c.root,
            &c.version_dir_name,
            c.rel_exe,
            trusted_uid,
            exec_identity,
            &lstat_fn,
            &canon_fn,
            &access_x_ok,
            &is_private_group,
        ) {
            return Some(verified);
        }
    }
    None
}

#[cfg(all(unix, any(target_os = "linux", test)))]
fn find_playwright_chromium_executable_with(
    xdg_cache_home: Option<&str>,
    target_home: Option<&str>,
    current_home: Option<&str>,
    playwright_browsers_path: Option<&str>,
    cwd: Option<&Path>,
    trusted_uid: Option<u32>,
    exec_identity: &UnixExecIdentity,
) -> Option<PathBuf> {
    let is_private_group = make_cached_private_group_checker();
    find_playwright_chromium_executable_with_ops(
        xdg_cache_home,
        target_home,
        current_home,
        playwright_browsers_path,
        cwd,
        trusted_uid,
        exec_identity,
        |root| std::fs::metadata(root).is_ok_and(|m| m.is_dir()),
        |root| {
            let Ok(entries) = std::fs::read_dir(root) else {
                return Vec::new();
            };
            entries
                .flatten()
                .filter_map(|entry| {
                    let ft = entry.file_type().ok()?;
                    ft.is_dir()
                        .then(|| entry.file_name().to_string_lossy().into_owned())
                })
                .collect()
        },
        fs_trust_lstat,
        |p| std::fs::canonicalize(p).ok(),
        fs_eaccess_x_ok,
        is_private_group,
    )
}

#[cfg(target_os = "linux")]
fn find_playwright_chromium_executable(
    target_user: Option<&crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile>,
) -> Option<PathBuf> {
    let xdg_cache = std::env::var("XDG_CACHE_HOME").ok();
    let current_home = std::env::var("HOME").ok();
    let pw_path = std::env::var("PLAYWRIGHT_BROWSERS_PATH").ok();
    let cwd = std::env::current_dir().ok();
    let exec_identity = current_unix_exec_identity(target_user);
    let trusted_uid = match exec_identity {
        UnixExecIdentity::Dropped { uid, .. } => Some(uid),
        _ => Some(unsafe { libc::geteuid() }),
    };
    find_playwright_chromium_executable_with(
        xdg_cache.as_deref(),
        target_user.map(|u| u.home.as_str()),
        current_home.as_deref(),
        pw_path.as_deref(),
        cwd.as_deref(),
        trusted_uid,
        &exec_identity,
    )
}

fn first_existing_browser(
    args: &Map<String, Value>,
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
    target_user: Option<&crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile>,
) -> Result<PathBuf, &'static str> {
    let explicit = optional_nonempty_str(args, "executablePath")
        .map(ToString::to_string)
        .or_else(|| {
            std::env::var("IMCODES_BROWSER_EXE")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        });
    #[cfg(target_os = "linux")]
    let linux_exec_identity = current_unix_exec_identity(target_user);
    for candidate in browser_executable_candidates(args) {
        let has_sep = candidate.contains('/') || candidate.contains('\\');
        let resolved = if has_sep {
            let p = PathBuf::from(&candidate);
            let normalized = if !p.is_absolute() && explicit.is_none() {
                std::env::current_dir()
                    .ok()
                    .map(|cwd| join_lexical_dot_clean(&cwd, &p))
                    .unwrap_or(p)
            } else {
                p
            };
            if is_executable_file(&normalized) {
                Some(normalized)
            } else {
                None
            }
        } else {
            #[cfg(target_os = "linux")]
            {
                if explicit.is_none() {
                    find_in_path_matching(&candidate, |p| {
                        is_usable_linux_auto_browser(p, &linux_exec_identity)
                    })
                } else {
                    find_in_path(&candidate)
                }
            }
            #[cfg(not(target_os = "linux"))]
            {
                find_in_path(&candidate)
            }
        };
        let Some(p) = resolved else {
            continue;
        };
        #[cfg(target_os = "linux")]
        if explicit.is_none() && !is_usable_linux_auto_browser(&p, &linux_exec_identity) {
            continue;
        }
        return Ok(p);
    }
    #[cfg(target_os = "linux")]
    {
        let channel = optional_nonempty_str(args, "channel").map(|s| s.to_ascii_lowercase());
        if explicit.is_none() && matches!(channel.as_deref(), None | Some("chromium")) {
            if let Some(pw) = find_playwright_chromium_executable(target_user) {
                return Ok(pw);
            }
        }
    }
    let _ = explicit;
    Err("browser_executable_not_found")
}

fn reserve_free_port() -> Result<u16, &'static str> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))
        .map_err(|_| "browser_debug_port_unavailable")?;
    let port = listener
        .local_addr()
        .map_err(|_| "browser_debug_port_unavailable")?
        .port();
    drop(listener);
    if port == 0 {
        return Err("browser_debug_port_unavailable");
    }
    Ok(port)
}

enum SpawnedBrowserHandle {
    #[cfg(not(windows))]
    TokioChild {
        child: tokio::process::Child,
        pid: u32,
    },
    #[cfg(windows)]
    TokioChild(tokio::process::Child),
    #[cfg(windows)]
    ActiveUser(crate::remote_desktop::windows_session::ActiveUserProcessGuard),
}

impl SpawnedBrowserHandle {
    fn try_wait_exit(&mut self) -> Option<Option<i32>> {
        match self {
            #[cfg(not(windows))]
            Self::TokioChild { child, .. } => match child.try_wait() {
                Ok(Some(status)) => Some(status.code()),
                Ok(None) => None,
                Err(_) => Some(None),
            },
            #[cfg(windows)]
            Self::TokioChild(child) => match child.try_wait() {
                Ok(Some(status)) => Some(status.code()),
                Ok(None) => None,
                Err(_) => Some(None),
            },
            #[cfg(windows)]
            Self::ActiveUser(handle) => handle.try_wait_exit().map(Some),
        }
    }

    fn kill(&mut self) {
        match self {
            #[cfg(not(windows))]
            Self::TokioChild { child, pid } => {
                kill_unix_process_group(*pid);
                let _ = child.start_kill();
                let _ = child.try_wait();
            }
            #[cfg(windows)]
            Self::TokioChild(child) => {
                let _ = child.start_kill();
                let _ = child.try_wait();
            }
            #[cfg(windows)]
            Self::ActiveUser(handle) => {
                handle.terminate();
            }
        }
    }
}

impl Drop for SpawnedBrowserHandle {
    fn drop(&mut self) {
        self.kill();
    }
}

struct CdpClient {
    cmd_tx: mpsc::UnboundedSender<CdpCommand>,
    reader_task: tokio::task::JoinHandle<()>,
}

impl CdpClient {
    fn is_alive(&self) -> bool {
        !self.reader_task.is_finished() && !self.cmd_tx.is_closed()
    }
}

enum CdpCommand {
    Call {
        method: String,
        params: Value,
        resp_tx: oneshot::Sender<Result<Value, String>>,
    },
    WaitEvent {
        method: String,
        waiter_tx: oneshot::Sender<()>,
    },
}

async fn apply_cdp_user_agent_override(
    client: &CdpClient,
    ua: &str,
    ua_meta: Option<&Value>,
    timeout_dur: Duration,
) -> Result<(), String> {
    if ua.is_empty() {
        return Ok(());
    }
    let mut params = Map::new();
    params.insert("userAgent".to_string(), json!(ua));
    if let Some(meta) = ua_meta {
        params.insert("userAgentMetadata".to_string(), meta.clone());
    }
    let primary_res = client
        .call(
            "Emulation.setUserAgentOverride",
            Value::Object(params),
            timeout_dur,
        )
        .await;
    if primary_res.is_ok() {
        return Ok(());
    }
    let primary_err = primary_res.err().unwrap_or_default();
    if primary_err.contains("timeout") || primary_err.contains("closed") {
        return Err(primary_err);
    }
    if ua_meta.is_some() {
        let retry_res = client
            .call(
                "Emulation.setUserAgentOverride",
                json!({ "userAgent": ua }),
                timeout_dur,
            )
            .await;
        if retry_res.is_ok() {
            return Ok(());
        }
        if let Err(err) = retry_res {
            if err.contains("timeout") || err.contains("closed") {
                return Err(err);
            }
        }
    }
    client
        .call(
            "Network.setUserAgentOverride",
            json!({ "userAgent": ua }),
            timeout_dur,
        )
        .await
        .map(|_| ())
}

impl CdpClient {
    async fn connect(ws_url: &str, timeout_dur: Duration) -> Result<Self, String> {
        let (ws_stream, _) = tokio::time::timeout(
            timeout_dur,
            tokio_tungstenite::connect_async(ws_url),
        )
        .await
        .map_err(|_| "browser_cdp_connect_timeout".to_string())?
        .map_err(|e| format!("browser_cdp_connect_failed:{e}"))?;

        let (mut write, mut read) = ws_stream.split();
        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<CdpCommand>();

        let reader_task = tokio::spawn(async move {
            let mut next_id: u64 = 1;
            let mut pending: HashMap<u64, oneshot::Sender<Result<Value, String>>> = HashMap::new();
            let mut waiters: Vec<(String, oneshot::Sender<()>)> = Vec::new();
            loop {
                tokio::select! {
                    cmd = cmd_rx.recv() => {
                        let Some(cmd) = cmd else {
                            break;
                        };
                        match cmd {
                            CdpCommand::Call { method, params, resp_tx } => {
                                let id = next_id;
                                next_id += 1;
                                let frame = json!({
                                    "id": id,
                                    "method": method,
                                    "params": params,
                                });
                                pending.insert(id, resp_tx);
                                if write.send(Message::Text(frame.to_string().into())).await.is_err() {
                                    if let Some(tx) = pending.remove(&id) {
                                        let _ = tx.send(Err("browser_cdp_closed".to_string()));
                                    }
                                    break;
                                }
                            }
                            CdpCommand::WaitEvent { method, waiter_tx } => {
                                waiters.push((method, waiter_tx));
                            }
                        }
                    }
                    inbound = read.next() => {
                        match inbound {
                            Some(Ok(Message::Text(txt))) => {
                                let Ok(val) = serde_json::from_str::<Value>(&txt) else {
                                    continue;
                                };
                                if let Some(id) = val.get("id").and_then(|v| v.as_u64()) {
                                    if let Some(tx) = pending.remove(&id) {
                                        if let Some(err) = val.get("error") {
                                            let msg = err
                                                .get("message")
                                                .and_then(|v| v.as_str())
                                                .map(ToString::to_string)
                                                .unwrap_or_else(|| err.to_string());
                                            let _ = tx.send(Err(msg));
                                        } else {
                                            let _ = tx.send(Ok(val.get("result").cloned().unwrap_or(Value::Null)));
                                        }
                                    }
                                } else if let Some(method) = val.get("method").and_then(|v| v.as_str()) {
                                    if val.get("sessionId").is_none() {
                                        let mut remaining = Vec::with_capacity(waiters.len());
                                        for (w_method, tx) in waiters.drain(..) {
                                            if w_method == method {
                                                let _ = tx.send(());
                                            } else {
                                                remaining.push((w_method, tx));
                                            }
                                        }
                                        waiters = remaining;
                                    }
                                }
                            }
                            Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                            Some(Ok(_)) => {}
                        }
                    }
                }
            }
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err("browser_cdp_closed".to_string()));
            }
        });

        Ok(Self {
            cmd_tx,
            reader_task,
        })
    }

    async fn call(&self, method: &str, params: Value, timeout_dur: Duration) -> Result<Value, String> {
        let (resp_tx, resp_rx) = oneshot::channel();
        self.cmd_tx
            .send(CdpCommand::Call {
                method: method.to_string(),
                params,
                resp_tx,
            })
            .map_err(|_| "browser_cdp_not_connected".to_string())?;
        tokio::time::timeout(timeout_dur, resp_rx)
            .await
            .map_err(|_| format!("browser_cdp_timeout:{method}"))?
            .map_err(|_| "browser_cdp_closed".to_string())?
    }

    fn subscribe_event(&self, method: &str) -> oneshot::Receiver<()> {
        let (waiter_tx, waiter_rx) = oneshot::channel();
        let _ = self.cmd_tx.send(CdpCommand::WaitEvent {
            method: method.to_string(),
            waiter_tx,
        });
        waiter_rx
    }

    fn close(self) {
        self.reader_task.abort();
    }
}

async fn remove_browser_profile_dir_retry(dir: &Path, deadline: Option<Instant>) -> Result<(), String> {
    let mut last_err = None;
    for attempt in 0..6 {
        let res = match deadline {
            Some(dl) => {
                match tokio::time::timeout_at(tokio::time::Instant::from_std(dl), tokio::fs::remove_dir_all(dir)).await {
                    Ok(inner) => inner,
                    Err(_) => return Err("browser_timeout".to_string()),
                }
            }
            None => tokio::fs::remove_dir_all(dir).await,
        };
        match res {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if attempt < 5 {
                    let sleep_dur = match deadline {
                        Some(dl) => remaining_until(dl).min(Duration::from_millis(50)),
                        None => Duration::from_millis(50),
                    };
                    if sleep_dur.is_zero() {
                        break;
                    }
                    tokio::time::sleep(sleep_dur).await;
                }
            }
        }
    }
    Err(last_err
        .map(|e| format!("browser_profile_cleanup_failed:{e}"))
        .unwrap_or_else(|| "browser_profile_cleanup_failed".to_string()))
}

struct BrowserCleanupState {
    child: Option<SpawnedBrowserHandle>,
    user_data_dir: Option<PathBuf>,
    client: Option<CdpClient>,
    cdp_http_endpoint: Option<String>,
    created_target_id: Option<String>,
}

impl BrowserCleanupState {
    fn kill_local_sync(&mut self) {
        if let Some(mut handle) = self.child.take() {
            handle.kill();
        }
    }

    fn needs_async_cleanup(&self) -> bool {
        self.client.is_some()
            || self.created_target_id.is_some()
            || self.user_data_dir.is_some()
    }

    async fn run_cdp_close_and_dir(&mut self, owned_browser: bool) {
        if let Some(client) = self.client.take() {
            if owned_browser {
                let _ = tokio::time::timeout(
                    Duration::from_millis(800),
                    client.call("Browser.close", json!({}), Duration::from_millis(800)),
                )
                .await;
            } else if let Some(ref target_id) = self.created_target_id {
                let closed_via_cdp = tokio::time::timeout(
                    Duration::from_millis(500),
                    client.call(
                        "Target.closeTarget",
                        json!({ "targetId": target_id }),
                        Duration::from_millis(500),
                    ),
                )
                .await
                .is_ok_and(|r| r.is_ok());
                if !closed_via_cdp {
                    if let Some(ref base) = self.cdp_http_endpoint {
                        if let Ok(http) = reqwest::Client::builder().no_proxy().build() {
                            let _ = http
                                .get(format!("{base}/json/close/{target_id}"))
                                .timeout(Duration::from_millis(500))
                                .send()
                                .await;
                        }
                    }
                }
            }
            client.close();
        } else if let (Some(ref target_id), Some(ref base)) =
            (&self.created_target_id, &self.cdp_http_endpoint)
        {
            if let Ok(http) = reqwest::Client::builder().no_proxy().build() {
                let _ = http
                    .get(format!("{base}/json/close/{target_id}"))
                    .timeout(Duration::from_millis(500))
                    .send()
                    .await;
            }
        }
        self.created_target_id = None;
        self.cdp_http_endpoint = None;
        if let Some(dir) = self.user_data_dir.take() {
            let _ = remove_browser_profile_dir_retry(&dir, None).await;
        }
    }

    async fn run(mut self) {
        self.kill_local_sync();
        let owned = false; // Child was already terminated synchronously when handing off async cleanup.
        self.run_cdp_close_and_dir(owned).await;
    }
}

async fn close_external_target_http(
    base: &str,
    target_id: &str,
    deadline: Instant,
) -> Result<(), (String, bool)> {
    let rem_http = remaining_until(deadline);
    if rem_http.is_zero() {
        return Err(("browser_timeout".to_string(), true));
    }
    let http = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|_| ("browser_close_failed".to_string(), false))?;
    match tokio::time::timeout_at(
        tokio::time::Instant::from_std(deadline),
        http.get(format!("{base}/json/close/{target_id}")).send(),
    )
    .await
    {
        Ok(Ok(resp)) if resp.status().is_success() => Ok(()),
        Ok(Ok(_)) => Err(("browser_close_failed".to_string(), false)),
        Ok(Err(e)) if e.is_timeout() => Err(("browser_timeout".to_string(), true)),
        Ok(Err(_)) => Err(("browser_close_failed".to_string(), false)),
        Err(_) => Err(("browser_timeout".to_string(), true)),
    }
}

#[derive(Default)]
struct BrowserController {
    child: Option<SpawnedBrowserHandle>,
    user_data_dir: Option<PathBuf>,
    client: Option<CdpClient>,
    cdp_http_endpoint: Option<String>,
    created_target_id: Option<String>,
    #[cfg(test)]
    test_pre_spawn_delay: Option<Duration>,
}

impl BrowserController {
    fn take_cleanup_state(&mut self) -> BrowserCleanupState {
        let mut state = BrowserCleanupState {
            child: self.child.take(),
            user_data_dir: self.user_data_dir.take(),
            client: self.client.take(),
            cdp_http_endpoint: self.cdp_http_endpoint.take(),
            created_target_id: self.created_target_id.take(),
        };
        state.kill_local_sync();
        state
    }

    async fn close_within(
        &mut self,
        deadline: Instant,
        cleanup_tracker: &BrowserCleanupTracker,
    ) -> Result<(), (String, bool)> {
        let owned_browser = self.child.is_some();
        if let Some(client) = self.client.as_ref() {
            let rem = remaining_until(deadline);
            if rem.is_zero() {
                if owned_browser {
                    let state = self.take_cleanup_state();
                    cleanup_tracker.spawn(state);
                }
                return Err(("browser_timeout".to_string(), true));
            }
            if owned_browser {
                if tokio::time::timeout_at(
                    tokio::time::Instant::from_std(deadline),
                    client.call("Browser.close", json!({}), rem.min(Duration::from_millis(800))),
                )
                .await
                .is_err()
                {
                    let state = self.take_cleanup_state();
                    cleanup_tracker.spawn(state);
                    return Err(("browser_timeout".to_string(), true));
                }
            } else if let Some(ref target_id) = self.created_target_id {
                let cdp_res = tokio::time::timeout_at(
                    tokio::time::Instant::from_std(deadline),
                    client.call(
                        "Target.closeTarget",
                        json!({ "targetId": target_id }),
                        rem.min(Duration::from_millis(500)),
                    ),
                )
                .await;
                let closed_via_cdp = cdp_res.as_ref().is_ok_and(|r| r.is_ok());
                let cdp_timed_out = cdp_res.is_err()
                    || cdp_res
                        .as_ref()
                        .is_ok_and(|r| r.as_ref().is_err_and(|e| e.contains("timeout")));
                if cdp_res.is_err() {
                    // Deadline expired while waiting on external Target.closeTarget; keep controller
                    // state intact so the caller gets timedOut=true and can retry cleanly.
                    return Err(("browser_timeout".to_string(), true));
                }
                if !closed_via_cdp {
                    let Some(ref base) = self.cdp_http_endpoint else {
                        return Err(("browser_close_failed".to_string(), false));
                    };
                    if let Err((err, http_timed_out)) =
                        close_external_target_http(base, target_id, deadline).await
                    {
                        if http_timed_out || cdp_timed_out {
                            return Err(("browser_timeout".to_string(), true));
                        }
                        return Err((err, false));
                    }
                }
            }
            if let Some(client) = self.client.take() {
                client.close();
            }
        } else if !owned_browser {
            if let Some(ref target_id) = self.created_target_id {
                let Some(ref base) = self.cdp_http_endpoint else {
                    return Err(("browser_close_failed".to_string(), false));
                };
                // Even if the CDP WebSocket dropped earlier (`browser_snapshot` cleared `self.client`),
                // we still close our created page target via `/json/close/{targetId}` and preserve
                // target ownership on failure/timeout for retry.
                close_external_target_http(base, target_id, deadline).await?;
            }
        }
        self.created_target_id = None;
        self.cdp_http_endpoint = None;
        if let Some(mut handle) = self.child.take() {
            handle.kill();
        }
        if let Some(dir) = self.user_data_dir.take() {
            if let Err(err) = remove_browser_profile_dir_retry(&dir, Some(deadline)).await {
                if err == "browser_timeout" {
                    self.user_data_dir = Some(dir);
                    return Err(("browser_timeout".to_string(), true));
                }
            }
        }
        Ok(())
    }

    async fn run(
        &mut self,
        tool: &str,
        args: &Map<String, Value>,
        deadline: Instant,
        bound_user: Option<&str>,
        cleanup_tracker: &BrowserCleanupTracker,
        mut cancel_rx: watch::Receiver<u64>,
    ) -> ComputerUseResultPayload {
        if tool == "browser_snapshot" {
            let live = self.client.as_ref().is_some_and(CdpClient::is_alive);
            if !live {
                self.client = None;
                return ComputerUseResultPayload::failure("browser_session_not_open", false);
            }
            let snap_fut = self.snapshot(args, deadline);
            return tokio::select! {
                res = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), snap_fut) => {
                    match res {
                        Ok(Ok(payload)) => payload,
                        Ok(Err(err)) => {
                            let timed_out = err.contains("timeout");
                            ComputerUseResultPayload::failure(err, timed_out)
                        }
                        Err(_) => ComputerUseResultPayload::failure("browser_timeout", true),
                    }
                }
                _ = wait_cancel_changed(&mut cancel_rx) => {
                    ComputerUseResultPayload::failure("authority_revoked", false)
                }
            };
        }

        let started_unopened = self.client.is_none();
        if tool == "browser_batch" {
            if self.client.as_ref().is_some_and(|c| !c.is_alive()) {
                let state = self.take_cleanup_state();
                cleanup_tracker.spawn(state);
            }
            if self.client.is_none() {
                let start_fut = self.start_or_attach(args, deadline, bound_user, cleanup_tracker);
                let init_res = tokio::select! {
                    res = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), start_fut) => res,
                    _ = wait_cancel_changed(&mut cancel_rx) => {
                        let state = self.take_cleanup_state();
                        cleanup_tracker.spawn(state);
                        return ComputerUseResultPayload::failure("authority_revoked", false);
                    }
                };
                match init_res {
                    Ok(Ok(())) => {}
                    Ok(Err(err)) => {
                        let is_timeout = err.contains("timeout");
                        let state = self.take_cleanup_state();
                        cleanup_tracker.spawn(state);
                        return ComputerUseResultPayload::failure(err, is_timeout);
                    }
                    Err(_) => {
                        let state = self.take_cleanup_state();
                        cleanup_tracker.spawn(state);
                        return ComputerUseResultPayload::failure("browser_timeout", true);
                    }
                }
            }
            let (payload, cancelled) = self.run_browser_batch(args, deadline, &mut cancel_rx).await;
            if cancelled {
                let state = self.take_cleanup_state();
                cleanup_tracker.spawn(state);
            }
            return payload;
        }
        let fut = self.run_inner(tool, args, deadline, bound_user, cleanup_tracker);
        tokio::select! {
            res = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), fut) => {
                match res {
                    Ok(Ok(payload)) => payload,
                    Ok(Err((err, is_timeout))) => {
                        if started_unopened
                            || self.client.is_none()
                            || (is_timeout && matches!(tool, "browser_open" | "browser_navigate"))
                        {
                            let state = self.take_cleanup_state();
                            cleanup_tracker.spawn(state);
                        }
                        ComputerUseResultPayload::failure(err, is_timeout)
                    }
                    Err(_) => {
                        if started_unopened
                            || self.client.is_none()
                            || matches!(tool, "browser_open" | "browser_navigate")
                        {
                            let state = self.take_cleanup_state();
                            cleanup_tracker.spawn(state);
                        }
                        ComputerUseResultPayload::failure("browser_timeout", true)
                    }
                }
            }
            _ = wait_cancel_changed(&mut cancel_rx) => {
                let state = self.take_cleanup_state();
                cleanup_tracker.spawn(state);
                ComputerUseResultPayload::failure("authority_revoked", false)
            }
        }
    }

    async fn run_inner(
        &mut self,
        tool: &str,
        args: &Map<String, Value>,
        deadline: Instant,
        bound_user: Option<&str>,
        cleanup_tracker: &BrowserCleanupTracker,
    ) -> Result<ComputerUseResultPayload, (String, bool)> {
        if self.client.as_ref().is_some_and(|c| !c.is_alive()) {
            let state = self.take_cleanup_state();
            cleanup_tracker.spawn(state);
        }
        if self.client.is_none() {
            self.start_or_attach(args, deadline, bound_user, cleanup_tracker)
                .await
                .map_err(|e| {
                    let timed_out = e.contains("timeout");
                    (e, timed_out)
                })?;
        }

        match tool {
            "browser_open" | "browser_navigate" => {
                let url = optional_nonempty_str(args, "url");
                if tool == "browser_navigate" && url.is_none() {
                    return Err(("url_required".to_string(), false));
                }
                if let Some(target_url) = url {
                    self.navigate(target_url, deadline).await?;
                }
                if parse_return_snapshot_after(args, true).unwrap_or(true) {
                    self.snapshot(args, deadline).await.map_err(|e| (e, false))
                } else {
                    Ok(ComputerUseResultPayload::success(
                        vec![json!({ "type": "text", "text": format!("{tool} completed") })],
                        false,
                    ))
                }
            }
            "browser_snapshot" => self.snapshot(args, deadline).await.map_err(|e| (e, false)),
            "browser_click" => {
                let script = browser_selector_script(args, "click");
                self.eval_in_page(&script, deadline)
                    .await
                    .map_err(|e| (e, false))?;
                let mut payload = ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": "browser_click completed" })],
                    false,
                );
                if parse_return_snapshot_after(args, false).unwrap_or(false)
                    && remaining_until(deadline) > Duration::from_millis(100)
                {
                    let snap = self.snapshot(args, deadline).await.map_err(|e| (e, false))?;
                    payload.content.extend(snap.content);
                    payload.truncated |= snap.truncated;
                }
                Ok(payload)
            }
            "browser_fill" => {
                if args.get("value").and_then(|v| v.as_str()).is_none() {
                    return Err(("value_required".to_string(), false));
                }
                let script = browser_selector_script(args, "fill");
                self.eval_in_page(&script, deadline)
                    .await
                    .map_err(|e| (e, false))?;
                let mut payload = ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": "browser_fill completed" })],
                    false,
                );
                if parse_return_snapshot_after(args, false).unwrap_or(false)
                    && remaining_until(deadline) > Duration::from_millis(100)
                {
                    let snap = self.snapshot(args, deadline).await.map_err(|e| (e, false))?;
                    payload.content.extend(snap.content);
                    payload.truncated |= snap.truncated;
                }
                Ok(payload)
            }
            "browser_press" => {
                let Some(key) = optional_nonempty_str(args, "key") else {
                    return Err(("key_required".to_string(), false));
                };
                if optional_nonempty_str(args, "selector").is_some()
                    || optional_nonempty_str(args, "text").is_some()
                {
                    let script = browser_selector_script(args, "focus");
                    self.eval_in_page(&script, deadline)
                        .await
                        .map_err(|e| (e, false))?;
                }
                let rem = remaining_until(deadline).min(Duration::from_secs(30));
                let client = self
                    .client
                    .as_ref()
                    .ok_or_else(|| ("browser_cdp_not_connected".to_string(), false))?;
                client
                    .call(
                        "Input.dispatchKeyEvent",
                        json!({ "type": "keyDown", "key": key }),
                        rem,
                    )
                    .await
                    .map_err(|e| (e, false))?;
                client
                    .call(
                        "Input.dispatchKeyEvent",
                        json!({ "type": "keyUp", "key": key }),
                        remaining_until(deadline).min(Duration::from_secs(30)),
                    )
                    .await
                    .map_err(|e| (e, false))?;
                let mut payload = ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": "browser_press completed" })],
                    false,
                );
                if parse_return_snapshot_after(args, false).unwrap_or(false)
                    && remaining_until(deadline) > Duration::from_millis(100)
                {
                    let snap = self.snapshot(args, deadline).await.map_err(|e| (e, false))?;
                    payload.content.extend(snap.content);
                    payload.truncated |= snap.truncated;
                }
                Ok(payload)
            }
            "browser_evaluate" => {
                let Some(script) = optional_nonempty_str(args, "script") else {
                    return Err(("script_required".to_string(), false));
                };
                let val = self
                    .eval_in_page(script, deadline)
                    .await
                    .map_err(|e| (e, false))?;
                let json_str = serde_json::to_string(&val).unwrap_or_else(|_| "null".to_string());
                let (text, truncated) = truncate_utf8_bytes(&json_str, COMPUTER_USE_MAX_TEXT_BYTES);
                let mut payload = ComputerUseResultPayload::success(
                    vec![json!({ "type": "text", "text": text })],
                    truncated,
                );
                if parse_return_snapshot_after(args, false).unwrap_or(false)
                    && remaining_until(deadline) > Duration::from_millis(100)
                {
                    let snap = self.snapshot(args, deadline).await.map_err(|e| (e, false))?;
                    payload.content.extend(snap.content);
                    payload.truncated |= snap.truncated;
                }
                Ok(payload)
            }
            _ => Err((format!("unsupported_browser_tool:{tool}"), false)),
        }
    }

    async fn start_or_attach(
        &mut self,
        args: &Map<String, Value>,
        deadline: Instant,
        bound_user: Option<&str>,
        cleanup_tracker: &BrowserCleanupTracker,
    ) -> Result<(), String> {
        let http = reqwest::Client::builder()
            .no_proxy()
            .build()
            .map_err(|e| format!("browser_http_client_failed:{e}"))?;

        if let Some(cdp_endpoint) = optional_nonempty_str(args, "cdpEndpoint") {
            let parsed = url::Url::parse(cdp_endpoint)
                .map_err(|_| "browser_cdp_endpoint_invalid: expected an http(s) or ws(s) CDP endpoint".to_string())?;
            let scheme = parsed.scheme();
            if !matches!(scheme, "http" | "https" | "ws" | "wss") {
                return Err("browser_cdp_endpoint_invalid: expected an http(s) or ws(s) CDP endpoint".to_string());
            }
            let base_scheme = if scheme == "https" || scheme == "wss" {
                "https"
            } else {
                "http"
            };
            let host = parsed
                .host_str()
                .ok_or_else(|| "browser_cdp_endpoint_invalid".to_string())?;
            let port_part = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
            let base = format!("{base_scheme}://{host}{port_part}");
            let version_ua = wait_for_cdp(
                &http,
                &base,
                None,
                deadline.min(Instant::now() + Duration::from_secs(10)),
            )
            .await
            .unwrap_or_default();
            let needs_page_target =
                matches!(scheme, "http" | "https") || parsed.path().contains("/devtools/browser/");
            let (ws_url, created_target_id) = if needs_page_target {
                new_page_target(&http, &base, "about:blank", deadline).await?
            } else {
                (cdp_endpoint.to_string(), None)
            };
            // Record external page target ownership immediately before awaiting configuration so
            // cancellation or post-create errors never orphan the newly opened browser tab.
            self.cdp_http_endpoint = Some(base);
            self.created_target_id = created_target_id;
            let client = match connect_and_configure_page(&ws_url, args, &version_ua, deadline).await
            {
                Ok(c) => c,
                Err(e) => {
                    let state = self.take_cleanup_state();
                    cleanup_tracker.spawn(state);
                    return Err(e);
                }
            };
            self.client = Some(client);
            return Ok(());
        }

        #[cfg(target_os = "linux")]
        let pre_resolved_ctx = {
            let explicit_headless = args.get("headless").and_then(|v| v.as_bool());
            let require_gui = explicit_headless == Some(false);
            let allow_unprivileged = explicit_headless != Some(false);
            resolve_linux_desktop_context(require_gui, allow_unprivileged, bound_user).await
        };
        #[cfg(target_os = "linux")]
        let target_linux_user = pre_resolved_ctx
            .as_ref()
            .ok()
            .and_then(|c| c.user.as_ref());
        #[cfg(not(target_os = "linux"))]
        let target_linux_user: Option<&crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile> = None;

        let browser_exe = first_existing_browser(args, target_linux_user).map_err(ToString::to_string)?;
        #[cfg(target_os = "macos")]
        let macos_identity = resolve_macos_execution_identity()
            .await
            .map_err(ToString::to_string)?;
        #[cfg(target_os = "macos")]
        let temp_dir = {
            let (aqua_temp, owner) = match &macos_identity {
                MacosExecutionIdentity::RootAqua(aqua) => {
                    (Some(aqua.temp_dir.as_str()), Some((aqua.uid, aqua.gid)))
                }
                MacosExecutionIdentity::NonRootCurrentUser => (None, None),
            };
            create_browser_user_data_dir(aqua_temp, owner)?
        };
        #[cfg(target_os = "linux")]
        let temp_dir = create_browser_user_data_dir(
            None,
            target_linux_user.map(|u| (u.uid, u.gid)),
        )?;
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let temp_dir = create_browser_user_data_dir(None, None)?;
        // Record profile ownership immediately after creation so cancellation/timeout during
        // subsequent async port/spawn steps never leaks `temp_dir`.
        self.user_data_dir = Some(temp_dir.clone());
        #[cfg(test)]
        if let Some(delay) = self.test_pre_spawn_delay {
            tokio::time::sleep(delay).await;
        }
        let port = match reserve_free_port() {
            Ok(p) => p,
            Err(e) => {
                let state = self.take_cleanup_state();
                cleanup_tracker.spawn(state);
                return Err(e.to_string());
            }
        };

        #[cfg(target_os = "linux")]
        let spawned = spawn_browser_process(
            &browser_exe,
            &temp_dir,
            args,
            bound_user,
            port,
            Some(pre_resolved_ctx),
        )
        .await;
        #[cfg(target_os = "macos")]
        let spawned = spawn_browser_process(
            &browser_exe,
            &temp_dir,
            args,
            bound_user,
            port,
            Some(macos_identity),
        )
        .await;
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let spawned = spawn_browser_process(&browser_exe, &temp_dir, args, bound_user, port).await;

        let spawned = match spawned {
            Ok(h) => h,
            Err(e) => {
                let state = self.take_cleanup_state();
                cleanup_tracker.spawn(state);
                return Err(e);
            }
        };
        self.child = Some(spawned);

        let base = format!("http://127.0.0.1:{port}");
        let setup_res = async {
            let version_ua = wait_for_cdp(&http, &base, self.child.as_mut(), deadline).await?;
            let (ws_url, created_target_id) =
                new_page_target(&http, &base, "about:blank", deadline).await?;
            self.cdp_http_endpoint = Some(base.clone());
            self.created_target_id = created_target_id;
            connect_and_configure_page(&ws_url, args, &version_ua, deadline).await
        }
        .await;

        match setup_res {
            Ok(client) => {
                self.client = Some(client);
                Ok(())
            }
            Err(e) => {
                let state = self.take_cleanup_state();
                cleanup_tracker.spawn(state);
                Err(e)
            }
        }
    }

    async fn navigate(&self, url: &str, deadline: Instant) -> Result<(), (String, bool)> {
        let client = self
            .client
            .as_ref()
            .ok_or_else(|| ("browser_cdp_not_connected".to_string(), false))?;
        let load_rx = client.subscribe_event("Page.loadEventFired");
        let call_rem = remaining_until(deadline).min(Duration::from_secs(30));
        let nav_res = client
            .call("Page.navigate", json!({ "url": url }), call_rem)
            .await
            .map_err(|e| {
                let to = e.contains("timeout");
                (e, to)
            })?;
        if let Some(err_text) = nav_res
            .get("errorText")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            return Err((format!("browser_navigation_failed:{err_text}"), false));
        }
        let wait_rem = remaining_until(deadline);
        if wait_rem.is_zero() {
            return Err(("browser_timeout".to_string(), true));
        }
        if tokio::time::timeout(wait_rem, load_rx).await.is_err() {
            return Err(("browser_timeout".to_string(), true));
        }
        Ok(())
    }

    async fn eval_in_page(&self, expression: &str, deadline: Instant) -> Result<Value, String> {
        let client = self
            .client
            .as_ref()
            .ok_or_else(|| "browser_cdp_not_connected".to_string())?;
        let rem = remaining_until(deadline).min(Duration::from_secs(30));
        eval_in_cdp_client(client, expression, rem).await
    }

    async fn snapshot(
        &self,
        args: &Map<String, Value>,
        deadline: Instant,
    ) -> Result<ComputerUseResultPayload, String> {
        let text_limit = clamp_i64(
            args.get("textLimit"),
            32_000,
            1_000,
            COMPUTER_USE_MAX_TEXT_BYTES as i64,
        );
        let max_nodes = clamp_i64(
            args.get("maxNodes"),
            COMPUTER_USE_BROWSER_SNAPSHOT_DEFAULT_MAX_NODES,
            1,
            COMPUTER_USE_STATE_MAX_NODES,
        );
        let max_depth_js = args
            .get("maxDepth")
            .and_then(|v| v.as_i64())
            .map(|n| n.clamp(1, COMPUTER_USE_STATE_MAX_DEPTH).to_string())
            .unwrap_or_else(|| "null".to_string());
        let expr = format!(
            "(() => {{
                const root = document.body || document.documentElement;
                const depthOf = (el) => {{
                    let d = 0;
                    let cur = el;
                    while (cur && cur !== root && cur.parentElement) {{
                        d += 1;
                        cur = cur.parentElement;
                    }}
                    return d;
                }};
                const rawMatched = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role=\"button\"],[role=\"link\"]'));
                const maxDepthLimit = {max_depth_js};
                const filtered = maxDepthLimit === null ? rawMatched : rawMatched.filter((el) => depthOf(el) <= maxDepthLimit);
                const depthOmitted = rawMatched.length - filtered.length;
                const kept = filtered.slice(0, {max_nodes});
                const omittedElements = depthOmitted + (filtered.length - kept.length);
                const elements = kept.map((el) => ({{
                    tag: el.tagName.toLowerCase(),
                    text: (el.innerText || el.textContent || '').trim().slice(0, 160),
                    aria: el.getAttribute('aria-label') || '',
                    role: el.getAttribute('role') || '',
                    placeholder: el.getAttribute('placeholder') || '',
                    type: el.getAttribute('type') || '',
                    id: el.id || '',
                    name: el.getAttribute('name') || '',
                    href: el.href || ''
                }}));
                const res = {{ url: location.href, title: document.title, visibleText: (document.body?.innerText || '').slice(0, {text_limit}), elements }};
                if (omittedElements > 0) {{
                    res.elementsTruncated = true;
                    res.omittedElements = omittedElements;
                }}
                return res;
            }})()"
        );
        let page_val = self.eval_in_page(&expr, deadline).await?;
        let elements_trunc = page_val
            .get("elementsTruncated")
            .and_then(|v| v.as_bool())
            == Some(true);
        let mut combined = match page_val {
            Value::Object(m) => m,
            other => {
                let mut m = Map::new();
                m.insert("page".to_string(), other);
                m
            }
        };
        if let Some(ref ep) = self.cdp_http_endpoint {
            if let Ok(u) = url::Url::parse(ep) {
                if let (Some(h), Some(p)) = (u.host_str(), u.port()) {
                    combined.insert(
                        "automation".to_string(),
                        json!({
                            "cdpEndpoint": format!("{}://{}:{}", u.scheme(), h, p),
                            "cdpHost": h,
                            "cdpPort": p,
                        }),
                    );
                }
            }
        }
        let json_str = serde_json::to_string(&Value::Object(combined)).unwrap_or_else(|_| "{}".to_string());
        let (text, text_trunc) = truncate_utf8_bytes(&json_str, COMPUTER_USE_MAX_TEXT_BYTES);
        let mut items = vec![json!({ "type": "text", "text": text })];
        let mut img_trunc = false;
        if args.get("includeImage").and_then(|v| v.as_bool()) == Some(true) {
            if let Some(client) = self.client.as_ref() {
                let (maybe_img, t) = capture_browser_screenshot(client, args, deadline).await?;
                img_trunc = t;
                if let Some(img_item) = maybe_img {
                    items.push(img_item);
                }
            }
        }
        Ok(ComputerUseResultPayload::success(
            items,
            text_trunc || img_trunc || elements_trunc,
        ))
    }

    async fn run_browser_batch(
        &self,
        args: &Map<String, Value>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> (ComputerUseResultPayload, bool) {
        let Some(steps) = args.get("steps").and_then(|v| v.as_array()) else {
            return (ComputerUseResultPayload::failure("invalid_steps", false), false);
        };
        let return_snapshot_after = match parse_return_snapshot_after(args, true) {
            Ok(v) => v,
            Err(e) => return (ComputerUseResultPayload::failure(e, false), false),
        };
        let total_steps = steps.len();
        let mut completed_steps: usize = 0;
        let mut stopped_early = false;
        let mut stop_reason: Option<String> = None;
        let mut failed_step_index: Option<usize> = None;
        let mut eval_outputs: Vec<Value> = Vec::new();
        let mut timed_out = false;
        let mut cancelled = false;

        for (idx, step_val) in steps.iter().enumerate() {
            if cancel_rx.has_changed().unwrap_or(false) {
                cancelled = true;
                stopped_early = true;
                stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                failed_step_index = Some(idx);
                break;
            }
            if remaining_until(deadline).is_zero() {
                stopped_early = true;
                timed_out = true;
                stop_reason = Some("browser_timeout".to_string());
                failed_step_index = Some(idx);
                break;
            }
            let Some(step) = step_val.as_object() else {
                stopped_early = true;
                stop_reason = Some(format!("step_failed:{idx}:invalid_step"));
                failed_step_index = Some(idx);
                break;
            };
            let step_tool = step.get("tool").and_then(|v| v.as_str()).unwrap_or("");
            let prev_step_tool = idx
                .checked_sub(1)
                .and_then(|prev_idx| steps.get(prev_idx))
                .and_then(|v| v.as_object())
                .and_then(|s| s.get("tool"))
                .and_then(|v| v.as_str());
            let step_delay_ms = sample_step_delay_ms(resolve_batch_step_delay_range(
                idx,
                step_tool,
                prev_step_tool,
                step.get("delayBeforeMs"),
                args.get("stepDelayMs"),
            ));
            if step_delay_ms > 0 {
                match sleep_with_deadline_and_cancel(Duration::from_millis(step_delay_ms), deadline, cancel_rx).await {
                    Ok(()) => {}
                    Err(BatchWaitAbort::Deadline) => {
                        stopped_early = true;
                        timed_out = true;
                        stop_reason = Some("browser_timeout".to_string());
                        failed_step_index = Some(idx);
                        break;
                    }
                    Err(BatchWaitAbort::Cancelled) => {
                        cancelled = true;
                        stopped_early = true;
                        stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                        failed_step_index = Some(idx);
                        break;
                    }
                }
            }
            let empty_map = Map::new();
            let step_args = step
                .get("arguments")
                .and_then(|v| v.as_object())
                .unwrap_or(&empty_map);

            match step_tool {
                "sleep" => {
                    let ms = match validate_sleep_ms(step, step_args) {
                        Ok(ms) => ms,
                        Err(e) => {
                            stopped_early = true;
                            stop_reason = Some(format!("step_failed:{idx}:{e}"));
                            failed_step_index = Some(idx);
                            break;
                        }
                    };
                    match sleep_with_deadline_and_cancel(Duration::from_millis(ms), deadline, cancel_rx).await {
                        Ok(()) => {}
                        Err(BatchWaitAbort::Deadline) => {
                            stopped_early = true;
                            timed_out = true;
                            stop_reason = Some("browser_timeout".to_string());
                            failed_step_index = Some(idx);
                            break;
                        }
                        Err(BatchWaitAbort::Cancelled) => {
                            cancelled = true;
                            stopped_early = true;
                            stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                            failed_step_index = Some(idx);
                            break;
                        }
                    }
                }
                "browser_navigate" => {
                    let Some(url) = optional_nonempty_str(step_args, "url") else {
                        stopped_early = true;
                        stop_reason = Some(format!("step_failed:{idx}:url_required"));
                        failed_step_index = Some(idx);
                        break;
                    };
                    let nav_res = tokio::select! {
                        res = self.navigate(url, deadline) => Ok(res),
                        _ = wait_cancel_changed(cancel_rx) => Err(()),
                    };
                    match nav_res {
                        Ok(Ok(())) => {}
                        Ok(Err((err, to))) => {
                            stopped_early = true;
                            timed_out |= to;
                            stop_reason = Some(format!("step_failed:{idx}:{err}"));
                            failed_step_index = Some(idx);
                            break;
                        }
                        Err(()) => {
                            cancelled = true;
                            stopped_early = true;
                            stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                            failed_step_index = Some(idx);
                            break;
                        }
                    }
                }
                "browser_wait_for" => {
                    let wait_ms = clamp_i64(
                        step_args.get("timeoutMs"),
                        COMPUTER_USE_BROWSER_WAIT_DEFAULT_MS as i64,
                        COMPUTER_USE_BROWSER_WAIT_MIN_MS as i64,
                        COMPUTER_USE_BROWSER_WAIT_MAX_MS as i64,
                    ) as u64;
                    let poll_ms = clamp_i64(step_args.get("pollIntervalMs"), 50, 25, 1_000) as u64;
                    let wait_deadline = deadline.min(Instant::now() + Duration::from_millis(wait_ms));
                    let check_script = browser_wait_check_script(step_args);
                    let mut matched = false;
                    loop {
                        let eval_res = tokio::select! {
                            res = self.eval_in_page(&check_script, wait_deadline) => Ok(res),
                            _ = wait_cancel_changed(cancel_rx) => Err(()),
                        };
                        match eval_res {
                            Ok(Ok(Value::Bool(true))) => {
                                matched = true;
                                break;
                            }
                            Ok(Ok(_)) => {}
                            Ok(Err(err)) => {
                                stopped_early = true;
                                timed_out |= remaining_until(deadline).is_zero();
                                if err.contains("timeout") {
                                    let target = optional_nonempty_str(step_args, "selector")
                                        .or_else(|| optional_nonempty_str(step_args, "text"))
                                        .unwrap_or("target");
                                    stop_reason = Some(format!("step_failed:{idx}:wait_timeout:{target}"));
                                } else {
                                    stop_reason = Some(format!("step_failed:{idx}:{err}"));
                                }
                                failed_step_index = Some(idx);
                                break;
                            }
                            Err(()) => {
                                cancelled = true;
                                stopped_early = true;
                                stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                                failed_step_index = Some(idx);
                                break;
                            }
                        }
                        let now = Instant::now();
                        if now >= wait_deadline || remaining_until(deadline).is_zero() {
                            stopped_early = true;
                            timed_out |= remaining_until(deadline).is_zero();
                            let target = optional_nonempty_str(step_args, "selector")
                                .or_else(|| optional_nonempty_str(step_args, "text"))
                                .unwrap_or("target");
                            stop_reason = Some(format!("step_failed:{idx}:wait_timeout:{target}"));
                            failed_step_index = Some(idx);
                            break;
                        }
                        let sleep_for = Duration::from_millis(poll_ms)
                            .min(wait_deadline.saturating_duration_since(now))
                            .min(remaining_until(deadline));
                        if !sleep_for.is_zero() {
                            let cancelled_sleep = tokio::select! {
                                _ = tokio::time::sleep(sleep_for) => false,
                                _ = wait_cancel_changed(cancel_rx) => true,
                            };
                            if cancelled_sleep {
                                cancelled = true;
                                stopped_early = true;
                                stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                                failed_step_index = Some(idx);
                                break;
                            }
                        }
                    }
                    if !matched {
                        break;
                    }
                }
                "browser_click" => {
                    let script = browser_selector_script(step_args, "click");
                    let res = tokio::select! {
                        r = self.eval_in_page(&script, deadline) => Ok(r),
                        _ = wait_cancel_changed(cancel_rx) => Err(()),
                    };
                    match res {
                        Ok(Ok(_)) => {}
                        Ok(Err(err)) => {
                            stopped_early = true;
                            timed_out |= remaining_until(deadline).is_zero();
                            stop_reason = Some(format!("step_failed:{idx}:{err}"));
                            failed_step_index = Some(idx);
                            break;
                        }
                        Err(()) => {
                            cancelled = true;
                            stopped_early = true;
                            stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                            failed_step_index = Some(idx);
                            break;
                        }
                    }
                }
                "browser_fill" => {
                    if step_args.get("value").and_then(|v| v.as_str()).is_none() {
                        stopped_early = true;
                        stop_reason = Some(format!("step_failed:{idx}:value_required"));
                        failed_step_index = Some(idx);
                        break;
                    }
                    let script = browser_selector_script(step_args, "fill");
                    let res = tokio::select! {
                        r = self.eval_in_page(&script, deadline) => Ok(r),
                        _ = wait_cancel_changed(cancel_rx) => Err(()),
                    };
                    match res {
                        Ok(Ok(_)) => {}
                        Ok(Err(err)) => {
                            stopped_early = true;
                            timed_out |= remaining_until(deadline).is_zero();
                            stop_reason = Some(format!("step_failed:{idx}:{err}"));
                            failed_step_index = Some(idx);
                            break;
                        }
                        Err(()) => {
                            cancelled = true;
                            stopped_early = true;
                            stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                            failed_step_index = Some(idx);
                            break;
                        }
                    }
                }
                "browser_press" => {
                    let Some(key) = optional_nonempty_str(step_args, "key") else {
                        stopped_early = true;
                        stop_reason = Some(format!("step_failed:{idx}:key_required"));
                        failed_step_index = Some(idx);
                        break;
                    };
                    if optional_nonempty_str(step_args, "selector").is_some()
                        || optional_nonempty_str(step_args, "text").is_some()
                    {
                        let script = browser_selector_script(step_args, "focus");
                        let focus_res = tokio::select! {
                            r = self.eval_in_page(&script, deadline) => Ok(r),
                            _ = wait_cancel_changed(cancel_rx) => Err(()),
                        };
                        match focus_res {
                            Ok(Ok(_)) => {}
                            Ok(Err(err)) => {
                                stopped_early = true;
                                timed_out |= remaining_until(deadline).is_zero();
                                stop_reason = Some(format!("step_failed:{idx}:{err}"));
                                failed_step_index = Some(idx);
                                break;
                            }
                            Err(()) => {
                                cancelled = true;
                                stopped_early = true;
                                stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                                failed_step_index = Some(idx);
                                break;
                            }
                        }
                    }
                    let Some(client) = self.client.as_ref() else {
                        stopped_early = true;
                        stop_reason = Some(format!("step_failed:{idx}:browser_cdp_not_connected"));
                        failed_step_index = Some(idx);
                        break;
                    };
                    let rem = remaining_until(deadline).min(Duration::from_secs(30));
                    let kd_res = tokio::select! {
                        r = client.call("Input.dispatchKeyEvent", json!({ "type": "keyDown", "key": key }), rem) => Ok(r),
                        _ = wait_cancel_changed(cancel_rx) => Err(()),
                    };
                    match kd_res {
                        Ok(Ok(_)) => {}
                        Ok(Err(err)) => {
                            stopped_early = true;
                            timed_out |= err.contains("timeout");
                            stop_reason = Some(format!("step_failed:{idx}:{err}"));
                            failed_step_index = Some(idx);
                            break;
                        }
                        Err(()) => {
                            cancelled = true;
                            stopped_early = true;
                            stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                            failed_step_index = Some(idx);
                            break;
                        }
                    }
                    let rem_up = remaining_until(deadline).min(Duration::from_secs(30));
                    let ku_res = tokio::select! {
                        r = client.call("Input.dispatchKeyEvent", json!({ "type": "keyUp", "key": key }), rem_up) => Ok(r),
                        _ = wait_cancel_changed(cancel_rx) => Err(()),
                    };
                    match ku_res {
                        Ok(Ok(_)) => {}
                        Ok(Err(err)) => {
                            stopped_early = true;
                            timed_out |= err.contains("timeout");
                            stop_reason = Some(format!("step_failed:{idx}:{err}"));
                            failed_step_index = Some(idx);
                            break;
                        }
                        Err(()) => {
                            cancelled = true;
                            stopped_early = true;
                            stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                            failed_step_index = Some(idx);
                            break;
                        }
                    }
                }
                "browser_evaluate" => {
                    let Some(script) = optional_nonempty_str(step_args, "script") else {
                        stopped_early = true;
                        stop_reason = Some(format!("step_failed:{idx}:script_required"));
                        failed_step_index = Some(idx);
                        break;
                    };
                    let res = tokio::select! {
                        r = self.eval_in_page(script, deadline) => Ok(r),
                        _ = wait_cancel_changed(cancel_rx) => Err(()),
                    };
                    match res {
                        Ok(Ok(val)) => eval_outputs.push(json!({ "step": idx, "value": val })),
                        Ok(Err(err)) => {
                            stopped_early = true;
                            timed_out |= remaining_until(deadline).is_zero();
                            stop_reason = Some(format!("step_failed:{idx}:{err}"));
                            failed_step_index = Some(idx);
                            break;
                        }
                        Err(()) => {
                            cancelled = true;
                            stopped_early = true;
                            stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                            failed_step_index = Some(idx);
                            break;
                        }
                    }
                }
                other => {
                    stopped_early = true;
                    stop_reason = Some(format!("step_failed:{idx}:unsupported_step_tool:{other}"));
                    failed_step_index = Some(idx);
                    break;
                }
            }
            completed_steps += 1;
        }

        let mut extra_content: Vec<Value> = Vec::new();
        let mut snap_truncated = false;

        if return_snapshot_after
            && !cancelled
            && !timed_out
            && remaining_until(deadline) > Duration::from_millis(100)
            && self.client.as_ref().is_some_and(CdpClient::is_alive)
        {
            let snap_res = tokio::select! {
                r = self.snapshot(args, deadline) => Ok(r),
                _ = wait_cancel_changed(cancel_rx) => Err(()),
            };
            if let Ok(Ok(snap)) = snap_res {
                snap_truncated |= snap.truncated;
                extra_content = snap.content;
            } else if snap_res.is_err() {
                cancelled = true;
                if !stopped_early {
                    stop_reason = Some("authority_revoked".to_string());
                }
            }
        }

        let is_failure = stopped_early || cancelled;
        let (summary_text, mut truncated) = serialize_bounded_batch_summary(
            !is_failure,
            is_failure,
            stop_reason.as_deref(),
            completed_steps,
            total_steps,
            failed_step_index,
            None,
            Some(&eval_outputs),
            COMPUTER_USE_MAX_TEXT_BYTES,
        );
        truncated |= snap_truncated;
        let mut content = vec![json!({ "type": "text", "text": summary_text })];
        content.extend(extra_content);

        if is_failure {
            let err = stop_reason.unwrap_or_else(|| "browser_batch_stopped_early".to_string());
            (
                ComputerUseResultPayload::failure_with_content(
                    err,
                    timed_out,
                    content,
                    truncated,
                ),
                cancelled,
            )
        } else {
            (ComputerUseResultPayload::success(content, truncated), cancelled)
        }
    }
}

enum BatchWaitAbort {
    Deadline,
    Cancelled,
}

async fn sleep_with_deadline_and_cancel(
    dur: Duration,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<(), BatchWaitAbort> {
    if cancel_rx.has_changed().unwrap_or(false) {
        return Err(BatchWaitAbort::Cancelled);
    }
    let rem = remaining_until(deadline);
    if rem.is_zero() || rem < dur {
        if !rem.is_zero() {
            let deadline_at = tokio::time::Instant::from_std(deadline);
            tokio::select! {
                _ = tokio::time::sleep_until(deadline_at) => {}
                _ = wait_cancel_changed(cancel_rx) => return Err(BatchWaitAbort::Cancelled),
            }
        }
        return if cancel_rx.has_changed().unwrap_or(false) {
            Err(BatchWaitAbort::Cancelled)
        } else {
            Err(BatchWaitAbort::Deadline)
        };
    }
    let wake_at = tokio::time::Instant::now() + dur;
    tokio::select! {
        _ = tokio::time::sleep_until(wake_at) => {}
        _ = wait_cancel_changed(cancel_rx) => return Err(BatchWaitAbort::Cancelled),
    }
    if cancel_rx.has_changed().unwrap_or(false) {
        return Err(BatchWaitAbort::Cancelled);
    }
    if remaining_until(deadline).is_zero() {
        return Err(BatchWaitAbort::Deadline);
    }
    Ok(())
}

fn remaining_until(deadline: Instant) -> Duration {
    deadline.saturating_duration_since(Instant::now())
}

async fn wait_for_cdp(
    http: &reqwest::Client,
    base: &str,
    mut child: Option<&mut SpawnedBrowserHandle>,
    deadline: Instant,
) -> Result<String, String> {
    let url = format!("{base}/json/version");
    while Instant::now() < deadline {
        if let Some(ref mut handle) = child {
            if let Some(code) = handle.try_wait_exit() {
                return Err(match code {
                    Some(c) => format!("browser_process_exited:{c}"),
                    None => "browser_process_exited".to_string(),
                });
            }
        }
        let req_timeout = remaining_until(deadline).min(Duration::from_secs(2));
        if let Ok(resp) = http.get(&url).timeout(req_timeout).send().await {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>().await {
                    let ua = val
                        .get("User-Agent")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    return Ok(ua);
                }
            }
        }
        if let Some(ref mut handle) = child {
            if let Some(code) = handle.try_wait_exit() {
                return Err(match code {
                    Some(c) => format!("browser_process_exited:{c}"),
                    None => "browser_process_exited".to_string(),
                });
            }
        }
        let sleep_dur = remaining_until(deadline).min(Duration::from_millis(100));
        if sleep_dur.is_zero() {
            break;
        }
        tokio::time::sleep(sleep_dur).await;
    }
    Err("browser_debug_port_unavailable".to_string())
}

async fn new_page_target(
    http: &reqwest::Client,
    base: &str,
    page_url: &str,
    deadline: Instant,
) -> Result<(String, Option<String>), String> {
    let encoded: String = url::form_urlencoded::byte_serialize(page_url.as_bytes()).collect();
    let endpoint = format!("{base}/json/new?{encoded}");
    let req_timeout = remaining_until(deadline).min(Duration::from_secs(10));
    if req_timeout.is_zero() {
        return Err("browser_timeout".to_string());
    }
    let mut resp = http
        .put(&endpoint)
        .timeout(req_timeout)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "browser_timeout".to_string()
            } else {
                format!("browser_target_failed:{e}")
            }
        })?;
    if resp.status().as_u16() == 405 {
        let req_timeout2 = remaining_until(deadline).min(Duration::from_secs(10));
        if req_timeout2.is_zero() {
            return Err("browser_timeout".to_string());
        }
        resp = http
            .get(&endpoint)
            .timeout(req_timeout2)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    "browser_timeout".to_string()
                } else {
                    format!("browser_target_failed:{e}")
                }
            })?;
    }
    if !resp.status().is_success() {
        return Err(format!("browser_target_failed:{}", resp.status().as_u16()));
    }
    let val = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), resp.json::<Value>())
        .await
        .map_err(|_| "browser_timeout".to_string())?
        .map_err(|_| "browser_target_missing_ws".to_string())?;
    let ws = val
        .get("webSocketDebuggerUrl")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .ok_or_else(|| "browser_target_missing_ws".to_string())?;
    let id = val
        .get("id")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    Ok((ws, id))
}

async fn connect_and_configure_page(
    ws_url: &str,
    args: &Map<String, Value>,
    version_ua: &str,
    deadline: Instant,
) -> Result<CdpClient, String> {
    let client = CdpClient::connect(ws_url, remaining_until(deadline).min(Duration::from_secs(30))).await?;
    let _ = client
        .call(
            "Page.enable",
            json!({}),
            remaining_until(deadline).min(Duration::from_secs(30)),
        )
        .await;

    let explicit_ua = optional_nonempty_str(args, "userAgent").map(ToString::to_string);
    let source_ua = match explicit_ua {
        Some(u) => u,
        None if !version_ua.is_empty() => version_ua.to_string(),
        None => eval_in_cdp_client(
            &client,
            "navigator.userAgent",
            remaining_until(deadline).min(Duration::from_secs(15)),
        )
        .await
        .ok()
        .and_then(|v| v.as_str().map(ToString::to_string))
        .unwrap_or_default(),
    };
    let ua = normalize_browser_user_agent(&source_ua);
    if !ua.is_empty() {
        let ua_meta = build_browser_user_agent_metadata(&ua);
        let _ = apply_cdp_user_agent_override(
            &client,
            &ua,
            ua_meta.as_ref(),
            remaining_until(deadline).min(Duration::from_secs(15)),
        )
        .await;
    }
    Ok(client)
}

async fn eval_in_cdp_client(
    client: &CdpClient,
    expression: &str,
    timeout_dur: Duration,
) -> Result<Value, String> {
    let ms = timeout_dur.as_millis().min(30_000) as u64;
    let res = client
        .call(
            "Runtime.evaluate",
            json!({
                "expression": expression,
                "awaitPromise": true,
                "returnByValue": true,
                "timeout": ms,
            }),
            timeout_dur.min(Duration::from_secs(30)),
        )
        .await?;
    if let Some(ex) = res.get("exceptionDetails") {
        let text = ex
            .get("exception")
            .and_then(|e| e.get("description"))
            .and_then(|v| v.as_str())
            .or_else(|| ex.get("text").and_then(|v| v.as_str()))
            .unwrap_or("browser_evaluate_failed");
        return Err(text.to_string());
    }
    if let Some(result) = res.get("result") {
        if let Some(val) = result.get("value") {
            return Ok(val.clone());
        }
        if let Some(desc) = result.get("description") {
            return Ok(desc.clone());
        }
    }
    Ok(Value::Null)
}

async fn capture_browser_screenshot(
    client: &CdpClient,
    args: &Map<String, Value>,
    deadline: Instant,
) -> Result<(Option<Value>, bool), String> {
    let format = match optional_nonempty_str(args, "imageFormat") {
        Some("png") => "png",
        Some("webp") => "webp",
        _ => "jpeg",
    };
    let quality = clamp_i64(args.get("imageQuality"), 60, 1, 100);
    let max_width = clamp_i64(args.get("imageMaxWidth"), 1280, 320, 3840) as f64;
    let metrics = client
        .call(
            "Page.getLayoutMetrics",
            json!({}),
            remaining_until(deadline).min(Duration::from_secs(15)),
        )
        .await
        .ok();
    let clip = metrics
        .as_ref()
        .and_then(|m| m.get("cssVisualViewport"))
        .and_then(|vp| {
            let w = vp.get("clientWidth").and_then(|v| v.as_f64()).filter(|&n| n > 0.0)?;
            let h = vp.get("clientHeight").and_then(|v| v.as_f64()).filter(|&n| n > 0.0)?;
            let x = vp.get("pageX").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let y = vp.get("pageY").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let scale = (max_width / w).min(1.0);
            Some(json!({ "x": x, "y": y, "width": w, "height": h, "scale": scale }))
        });
    let attempts: Vec<(&str, Option<i64>)> = if format == "png" {
        vec![("png", None), ("jpeg", Some(45))]
    } else {
        vec![(format, Some(quality)), (format, Some(40)), ("jpeg", Some(25))]
    };

    let mut used_fallback = false;
    for (fmt, q) in attempts {
        let mut params = Map::new();
        params.insert("format".to_string(), json!(fmt));
        params.insert("fromSurface".to_string(), json!(true));
        params.insert("captureBeyondViewport".to_string(), json!(false));
        if let Some(qv) = q {
            params.insert("quality".to_string(), json!(qv));
        }
        if let Some(ref c) = clip {
            params.insert("clip".to_string(), c.clone());
        }
        let raw = client
            .call(
                "Page.captureScreenshot",
                Value::Object(params),
                remaining_until(deadline).min(Duration::from_secs(30)),
            )
            .await?;
        let data = raw
            .get("data")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "browser_screenshot_missing_data".to_string())?;
        if data.len() <= COMPUTER_USE_MAX_IMAGE_BASE64_BYTES {
            return Ok((
                Some(json!({
                    "type": "image",
                    "data": data,
                    "mimeType": format!("image/{fmt}"),
                })),
                used_fallback,
            ));
        }
        used_fallback = true;
    }
    Ok((None, true))
}

fn browser_wait_check_script(args: &Map<String, Value>) -> String {
    let selector = serde_json::to_string(&optional_nonempty_str(args, "selector")).unwrap_or_else(|_| "null".into());
    let text = serde_json::to_string(&optional_nonempty_str(args, "text")).unwrap_or_else(|_| "null".into());
    let exact = args.get("exact").and_then(|v| v.as_bool()) == Some(true);
    format!(
        r#"(() => {{
            const selector = {selector};
            const explicitText = {text};
            const exact = {exact};
            function visible(el) {{ const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }}
            function hasVisibleText(wanted) {{
                if (!wanted) return false;
                const all = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],label,[tabindex],span,div,p,h1,h2,h3,h4,li,td,th'));
                for (const candidate of all) {{
                    if (!visible(candidate)) continue;
                    const t = (candidate.innerText || candidate.textContent || candidate.getAttribute('aria-label') || candidate.getAttribute('placeholder') || '').trim();
                    if (exact ? t === wanted : t.includes(wanted)) return true;
                }}
                return false;
            }}
            if (selector) {{
                if (selector.startsWith('text=')) {{
                    if (hasVisibleText(selector.slice('text='.length).trim())) return true;
                }} else {{
                    let el = null;
                    try {{ el = document.querySelector(selector); }}
                    catch (error) {{ throw new Error('invalid_selector: ' + (error instanceof Error ? error.message : String(error))); }}
                    if (el && visible(el)) return true;
                }}
            }}
            if (explicitText && hasVisibleText(explicitText)) return true;
            return false;
        }})()"#
    )
}

fn browser_selector_script(args: &Map<String, Value>, action: &str) -> String {
    let selector = serde_json::to_string(&optional_nonempty_str(args, "selector")).unwrap_or_else(|_| "null".into());
    let text = serde_json::to_string(&optional_nonempty_str(args, "text")).unwrap_or_else(|_| "null".into());
    let value = serde_json::to_string(args.get("value").and_then(|v| v.as_str()).unwrap_or(""))
        .unwrap_or_else(|_| "\"\"".into());
    let exact = args.get("exact").and_then(|v| v.as_bool()) == Some(true);
    let action_json = serde_json::to_string(action).unwrap_or_else(|_| "\"click\"".into());
    format!(
        r#"(() => {{
            const selector = {selector};
            const explicitText = {text};
            const exact = {exact};
            const value = {value};
            function visible(el) {{ const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }}
            function byVisibleText(wanted) {{
                if (!wanted) return null;
                const interactive = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],label,[tabindex]'));
                const all = interactive.length > 0 ? interactive : Array.from(document.querySelectorAll('*'));
                const matches = all.map((candidate) => {{
                    const t = (candidate.innerText || candidate.textContent || candidate.getAttribute('aria-label') || candidate.getAttribute('placeholder') || '').trim();
                    return {{ candidate, t }};
                }}).filter(({{ candidate, t }}) => visible(candidate) && (exact ? t === wanted : t.includes(wanted)));
                const exactMatch = matches.find(({{ t }}) => t === wanted);
                if (exactMatch) return exactMatch.candidate;
                matches.sort((a, b) => a.t.length - b.t.length);
                return matches[0]?.candidate || null;
            }}
            let el = null;
            let selectorError = null;
            let selectorText = selector;
            if (selector) {{
                if (selector.startsWith('text=')) {{
                    selectorText = selector.slice('text='.length).trim();
                }} else {{
                    try {{ el = document.querySelector(selector); }}
                    catch (error) {{ selectorError = error instanceof Error ? error.message : String(error); }}
                }}
                if (!el) el = byVisibleText(selectorText);
            }}
            if (!el) el = byVisibleText(explicitText);
            if (!el && selectorError) throw new Error('invalid_selector: ' + selectorError);
            if (!el) throw new Error('element_not_found: ' + (selector || explicitText || 'selector_or_text_required'));
            el.scrollIntoView({{ block: 'center', inline: 'center' }});
            el.focus?.();
            if ({action_json} === 'click') {{ el.click(); return true; }}
            if ({action_json} === 'fill') {{
                el.value = value;
                el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                el.dispatchEvent(new Event('change', {{ bubbles: true }}));
                return true;
            }}
            return true;
        }})()"#
    )
}

#[cfg(unix)]
#[allow(dead_code)]
fn is_unix_dir_traversable_by(dir: &Path, target_uid: u32, target_gid: u32) -> bool {
    use std::os::unix::fs::MetadataExt;
    if target_uid == 0 {
        return true;
    }
    let resolved = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    for ancestor in resolved.ancestors() {
        let Ok(meta) = std::fs::metadata(ancestor) else {
            return false;
        };
        if !meta.is_dir() {
            return false;
        }
        let mode = meta.mode();
        let ok = if meta.uid() == target_uid {
            (mode & 0o100) != 0
        } else if meta.gid() == target_gid {
            (mode & 0o010) != 0
        } else {
            (mode & 0o001) != 0
        };
        if !ok {
            return false;
        }
    }
    true
}

#[cfg(unix)]
#[allow(dead_code)]
fn resolve_browser_profile_parent_dir(
    default_temp: &Path,
    aqua_temp_dir: Option<&str>,
    drop_user: Option<(u32, u32)>,
) -> PathBuf {
    if let Some(aqua_temp) = aqua_temp_dir {
        let trimmed = aqua_temp.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
        return PathBuf::from("/tmp");
    }
    if let Some((uid, gid)) = drop_user {
        if uid > 0 && !is_unix_dir_traversable_by(default_temp, uid, gid) {
            return PathBuf::from("/tmp");
        }
    }
    default_temp.to_path_buf()
}

#[cfg(unix)]
fn remove_verified_empty_dir(dir: &Path, expected_dev: u64, expected_ino: u64) {
    use std::os::unix::fs::MetadataExt;
    if let Ok(meta) = std::fs::symlink_metadata(dir) {
        if meta.is_dir() && meta.dev() == expected_dev && meta.ino() == expected_ino {
            let _ = std::fs::remove_dir(dir);
        }
    }
}

#[cfg(unix)]
fn create_exclusive_owned_dir_with<FChown>(
    dir: &Path,
    owner: Option<(u32, u32)>,
    mut chown_fd: FChown,
) -> Result<(), String>
where
    FChown: FnMut(std::os::fd::RawFd, u32, u32) -> std::io::Result<()>,
{
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::fs::DirBuilderExt;

    let creator_euid = unsafe { libc::geteuid() };
    std::fs::DirBuilder::new()
        .recursive(false)
        .mode(0o700)
        .create(dir)
        .map_err(|e| format!("browser_profile_dir_failed:{e}"))?;

    let c_path = CString::new(dir.as_os_str().to_string_lossy().as_bytes()).map_err(|e| {
        let _ = std::fs::remove_dir(dir);
        format!("browser_profile_dir_failed:{e}")
    })?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let raw_fd = unsafe { libc::open(c_path.as_ptr(), flags) };
    if raw_fd < 0 {
        let err = std::io::Error::last_os_error();
        let _ = std::fs::remove_dir(dir);
        return Err(format!("browser_profile_dir_failed:{err}"));
    }
    // SAFETY: `raw_fd` was returned by `open` above and is owned exclusively here.
    let owned_fd = unsafe { OwnedFd::from_raw_fd(raw_fd) };
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(owned_fd.as_raw_fd(), &mut st) } != 0 {
        let err = std::io::Error::last_os_error();
        let _ = std::fs::remove_dir(dir);
        return Err(format!("browser_profile_dir_failed:{err}"));
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFDIR || st.st_uid != creator_euid {
        if st.st_uid == creator_euid {
            remove_verified_empty_dir(dir, st.st_dev as u64, st.st_ino as u64);
        }
        return Err("browser_profile_dir_replaced".to_string());
    }
    if unsafe { libc::fchmod(owned_fd.as_raw_fd(), 0o700) } != 0 {
        let err = std::io::Error::last_os_error();
        drop(owned_fd);
        remove_verified_empty_dir(dir, st.st_dev as u64, st.st_ino as u64);
        return Err(format!("browser_profile_dir_failed:{err}"));
    }
    if let Some((uid, gid)) = owner {
        if let Err(err) = chown_fd(owned_fd.as_raw_fd(), uid, gid) {
            drop(owned_fd);
            remove_verified_empty_dir(dir, st.st_dev as u64, st.st_ino as u64);
            return Err(format!("browser_profile_chown_failed:{err}"));
        }
    }
    Ok(())
}

#[cfg(unix)]
fn create_browser_user_data_dir_with<FChown>(
    default_temp: &Path,
    aqua_temp: Option<&str>,
    owner: Option<(u32, u32)>,
    mut chown_fd: FChown,
) -> Result<PathBuf, String>
where
    FChown: FnMut(std::os::fd::RawFd, u32, u32) -> std::io::Result<()>,
{
    let dir_name = format!("imcodes-browser-{}", Uuid::new_v4());
    let parent = resolve_browser_profile_parent_dir(default_temp, aqua_temp, owner);
    let candidate = parent.join(&dir_name);
    match create_exclusive_owned_dir_with(&candidate, owner, &mut chown_fd) {
        Ok(())
            if parent == Path::new("/tmp")
                || owner.is_none_or(|(uid, gid)| is_unix_dir_traversable_by(&parent, uid, gid)) =>
        {
            Ok(candidate)
        }
        Ok(()) => {
            let _ = std::fs::remove_dir(&candidate);
            let fallback = PathBuf::from("/tmp").join(&dir_name);
            create_exclusive_owned_dir_with(&fallback, owner, &mut chown_fd)?;
            Ok(fallback)
        }
        Err(e) if parent != Path::new("/tmp") => {
            let fallback = PathBuf::from("/tmp").join(&dir_name);
            create_exclusive_owned_dir_with(&fallback, owner, &mut chown_fd)
                .map_err(|e2| format!("{e} (fallback: {e2})"))?;
            Ok(fallback)
        }
        Err(e) => Err(e),
    }
}

fn create_browser_user_data_dir(
    #[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(unused_variables))]
    aqua_temp: Option<&str>,
    #[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(unused_variables))]
    owner: Option<(u32, u32)>,
) -> Result<PathBuf, String> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let default_temp = std::env::temp_dir();
        create_browser_user_data_dir_with(&default_temp, aqua_temp, owner, fchown_dir_fd)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let dir_name = format!("imcodes-browser-{}", Uuid::new_v4());
        let temp_dir = std::env::temp_dir().join(&dir_name);
        std::fs::create_dir_all(&temp_dir).map_err(|e| format!("browser_profile_dir_failed:{e}"))?;
        Ok(temp_dir)
    }
}

async fn spawn_browser_process(
    browser_exe: &Path,
    user_data_dir: &Path,
    args: &Map<String, Value>,
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))] bound_user: Option<&str>,
    port: u16,
    #[cfg(target_os = "linux")] pre_resolved_linux_ctx: Option<
        Result<LinuxDesktopContext, &'static str>,
    >,
    #[cfg(target_os = "macos")] pre_resolved_macos_identity: Option<
        MacosExecutionIdentity<crate::remote_desktop::ipc::MacosAquaUserSession>,
    >,
) -> Result<SpawnedBrowserHandle, String> {
    #[cfg(target_os = "linux")]
    {
        let ctx = match pre_resolved_linux_ctx {
            Some(res) => res.map_err(ToString::to_string)?,
            None => {
                let explicit_headless = args.get("headless").and_then(|v| v.as_bool());
                let require_gui = explicit_headless == Some(false);
                let allow_unprivileged = explicit_headless != Some(false);
                resolve_linux_desktop_context(require_gui, allow_unprivileged, bound_user)
                    .await
                    .map_err(ToString::to_string)?
            }
        };
        let launch_args = build_browser_launch_args_for_display(
            user_data_dir,
            args,
            true,
            ctx.has_graphical_display,
            port,
        );
        let mut cmd = tokio::process::Command::new(browser_exe);
        cmd.args(&launch_args)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        for (k, v) in &ctx.env {
            cmd.env(k, v);
        }
        apply_unix_pgid_and_drop(&mut cmd, ctx.user.as_ref().map(|u| (u.uid, u.gid)));
        let child = cmd
            .spawn()
            .map_err(|e| format!("browser_spawn_failed:{e}"))?;
        let pid = child.id().unwrap_or(0);
        Ok(SpawnedBrowserHandle::TokioChild { child, pid })
    }

    #[cfg(target_os = "macos")]
    {
        let identity = match pre_resolved_macos_identity {
            Some(id) => id,
            None => resolve_macos_execution_identity()
                .await
                .map_err(ToString::to_string)?,
        };
        let launch_args = build_browser_launch_args_for_display(user_data_dir, args, false, true, port);
        let target = match identity {
            MacosExecutionIdentity::RootAqua(aqua) => MacosOcuSpawnTarget::RootAqua {
                uid: aqua.uid,
                name: aqua.name,
                home: aqua.home,
                temp_dir: aqua.temp_dir,
            },
            MacosExecutionIdentity::NonRootCurrentUser => MacosOcuSpawnTarget::NonRootCurrentUser,
        };
        let trampoline = resolve_accessible_disclaimed_trampoline(browser_exe, &target);
        let (prog, prog_args) = build_macos_browser_spawn_command_spec(
            &target,
            browser_exe,
            &launch_args,
            trampoline.as_deref(),
        );
        let mut cmd = tokio::process::Command::new(prog);
        cmd.args(prog_args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        apply_unix_pgid_and_drop(&mut cmd, None);
        let child = cmd
            .spawn()
            .map_err(|e| format!("browser_spawn_failed:{e}"))?;
        let pid = child.id().unwrap_or(0);
        return Ok(SpawnedBrowserHandle::TokioChild { child, pid });
    }

    #[cfg(windows)]
    {
        use crate::remote_desktop::windows_session;

        let explicit_headless = args.get("headless").and_then(|v| v.as_bool());
        if windows_session::is_service_process() {
            // Never launch Chrome as LocalSystem / Session 0 service identity when no active
            // interactive user session exists: fail closed cleanly instead.
            let sid = windows_session::active_desktop_user_sid()?;
            let _ = windows_session::grant_path_access_to_user_sid(user_data_dir, &sid);
            let launch_args =
                build_browser_launch_args_for_display(user_data_dir, args, false, true, port);
            let hidden = explicit_headless == Some(true);
            let cmd_line = windows_session::build_windows_command_line(browser_exe, &launch_args);
            let (proc_handle, _) =
                windows_session::spawn_in_active_user_session(browser_exe, &cmd_line, hidden)?;
            return Ok(SpawnedBrowserHandle::ActiveUser(proc_handle));
        }

        let launch_args =
            build_browser_launch_args_for_display(user_data_dir, args, false, true, port);
        let hidden = explicit_headless == Some(true);
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut cmd = tokio::process::Command::new(browser_exe);
        cmd.args(&launch_args)
            .creation_flags(if hidden { CREATE_NO_WINDOW } else { 0 })
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let child = cmd
            .spawn()
            .map_err(|e| format!("browser_spawn_failed:{e}"))?;
        Ok(SpawnedBrowserHandle::TokioChild(child))
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = (browser_exe, user_data_dir, args, port);
        Err("unsupported_platform".to_string())
    }
}

// ---------------------------------------------------------------------------
// OCU Desktop GUI Helper Resolution + MCP Stdio Execution
// ---------------------------------------------------------------------------

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn parse_darwin_major_version(darwin_release: &str) -> Option<u32> {
    let trimmed = darwin_release.trim();
    let first = trimmed.split('.').next()?;
    if first.is_empty() || !first.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    first.parse::<u32>().ok()
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn macos_required_helper_name(darwin_release: Option<&str>) -> &'static str {
    if darwin_release
        .and_then(parse_darwin_major_version)
        .is_some_and(|major| major < MACOS_SONOMA_DARWIN_MAJOR)
    {
        MACOS_COMPUTER_USE_LEGACY_EXECUTABLE
    } else {
        MACOS_COMPUTER_USE_EXECUTABLE
    }
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn macos_aidesk_bundle_has_required_helper(
    app_bundle: &Path,
    darwin_release: Option<&str>,
) -> bool {
    let required = macos_required_helper_name(darwin_release);
    if required == MACOS_COMPUTER_USE_LEGACY_EXECUTABLE {
        return app_bundle
            .join("Contents")
            .join("Helpers")
            .join(MACOS_COMPUTER_USE_LEGACY_EXECUTABLE)
            .is_file();
    }
    true
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn macos_open_computer_use_candidates(
    exe_dir: Option<&Path>,
    helper_dir_override: Option<&str>,
    explicit_override: Option<&str>,
) -> Vec<PathBuf> {
    let push_bundle_candidates = |out: &mut Vec<PathBuf>, root: &Path| {
        out.push(
            root.join(MACOS_AIDESK_APP_NAME)
                .join("Contents")
                .join("MacOS")
                .join(MACOS_AIDESK_EXECUTABLE),
        );
        out.push(
            root.join(MACOS_COMPUTER_USE_APP_NAME)
                .join("Contents")
                .join("MacOS")
                .join(MACOS_COMPUTER_USE_EXECUTABLE),
        );
    };

    let mut out = Vec::new();
    if let Some(explicit) = explicit_override.map(str::trim).filter(|s| !s.is_empty()) {
        out.push(PathBuf::from(explicit));
        return out;
    }
    if let Some(hdir) = helper_dir_override.map(str::trim).filter(|s| !s.is_empty()) {
        let p = Path::new(hdir);
        push_bundle_candidates(&mut out, p);
        out.push(p.join("open-computer-use"));
    }
    if let Some(dir) = exe_dir {
        let helper_base = dir.join("computer-use-helper");
        let darwin_uni = helper_base.join("darwin-universal");
        push_bundle_candidates(&mut out, &darwin_uni);
        out.push(darwin_uni.join("open-computer-use"));
        push_bundle_candidates(&mut out, &helper_base);
        out.push(helper_base.join("open-computer-use"));
    }
    // 1. Packaged aidesk responsible .app bundle (TCC owner: to.aidesk.app)
    out.push(
        Path::new("/Library/Application Support/aidesk")
            .join(MACOS_AIDESK_APP_NAME)
            .join("Contents")
            .join("MacOS")
            .join(MACOS_AIDESK_EXECUTABLE),
    );
    // 2. imcodes-node-computer-use runtime root
    push_bundle_candidates(
        &mut out,
        Path::new("/Library/Application Support/imcodes-node-computer-use"),
    );
    // 3. imcodes-node computer-use-helper dir
    let imcodes_node_helper =
        Path::new("/Library/Application Support/imcodes-node/computer-use-helper");
    push_bundle_candidates(&mut out, imcodes_node_helper);
    out.push(imcodes_node_helper.join("darwin-universal").join("open-computer-use"));
    out.push(imcodes_node_helper.join("open-computer-use"));

    let mut seen = HashSet::new();
    out.retain(|p| seen.insert(p.clone()));
    out
}

#[cfg(target_os = "macos")]
fn current_darwin_release() -> Option<String> {
    use std::ffi::CStr;
    let mut info: libc::utsname = unsafe { std::mem::zeroed() };
    if unsafe { libc::uname(&mut info) } != 0 {
        return None;
    }
    unsafe { CStr::from_ptr(info.release.as_ptr()) }
        .to_str()
        .ok()
        .map(ToString::to_string)
}

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
fn verify_macos_candidate_with<FVerifyAidesk, FVerifyOcu, FHelper, FExec>(
    candidate: &Path,
    darwin_release: Option<&str>,
    verify_aidesk: FVerifyAidesk,
    verify_ocu: FVerifyOcu,
    has_required_helper: FHelper,
    is_exec: FExec,
) -> Option<PathBuf>
where
    FVerifyAidesk: Fn(&Path) -> Option<PathBuf>,
    FVerifyOcu: Fn(&Path) -> Option<PathBuf>,
    FHelper: Fn(&Path, Option<&str>) -> bool,
    FExec: Fn(&Path) -> bool,
{
    let app_bundle = candidate.parent()?.parent()?.parent()?;
    let app_name = app_bundle.file_name().and_then(|n| n.to_str());
    let file_name = candidate.file_name().and_then(|n| n.to_str());
    if app_name == Some(MACOS_AIDESK_APP_NAME) && file_name == Some(MACOS_AIDESK_EXECUTABLE) {
        let verified_app = verify_aidesk(app_bundle)?;
        if !has_required_helper(&verified_app, darwin_release) {
            return None;
        }
        return Some(
            verified_app
                .join("Contents")
                .join("MacOS")
                .join(MACOS_AIDESK_EXECUTABLE),
        );
    }
    if app_name == Some(MACOS_COMPUTER_USE_APP_NAME)
        && file_name == Some(MACOS_COMPUTER_USE_EXECUTABLE)
    {
        if !is_exec(candidate) {
            return None;
        }
        let verified_app = verify_ocu(app_bundle)?;
        return Some(
            verified_app
                .join("Contents")
                .join("MacOS")
                .join(MACOS_COMPUTER_USE_EXECUTABLE),
        );
    }
    // Fail closed: arbitrary or unsigned standalone executables on macOS MUST never pass signature verification.
    None
}

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
fn verify_macos_disclaimed_browser_candidate_with<FNoSymlink, FExec, FVerifySig>(
    candidate: &Path,
    no_symlink_components: FNoSymlink,
    is_exec: FExec,
    verify_sig: FVerifySig,
) -> Option<PathBuf>
where
    FNoSymlink: Fn(&Path) -> bool,
    FExec: Fn(&Path) -> bool,
    FVerifySig: Fn(&Path, &TrustedMacosBrowserSpec) -> bool,
{
    let spec = find_trusted_macos_browser_spec(candidate)?;
    if !no_symlink_components(candidate) || !is_exec(candidate) {
        return None;
    }
    if !verify_sig(candidate, spec) {
        return None;
    }
    Some(candidate.to_path_buf())
}

#[cfg(target_os = "macos")]
fn path_has_no_symlink_components(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let mut cur = PathBuf::new();
    let components: Vec<_> = path.components().collect();
    for (idx, comp) in components.iter().enumerate() {
        cur.push(comp.as_os_str());
        let Ok(meta) = std::fs::symlink_metadata(&cur) else {
            return false;
        };
        if meta.file_type().is_symlink() {
            return false;
        }
        let is_last = idx + 1 == components.len();
        if is_last {
            if !meta.file_type().is_file() {
                return false;
            }
        } else if !meta.file_type().is_dir() {
            return false;
        }
    }
    std::fs::canonicalize(path).ok().as_deref() == Some(path)
}

#[cfg(target_os = "macos")]
fn verify_macos_candidate(candidate: &Path, darwin_release: Option<&str>) -> Option<PathBuf> {
    use crate::remote_desktop::ipc::{
        verify_macos_responsible_app_identity_with, MacosResponsibleAppVerifier,
        RealMacosResponsibleAppVerifier,
    };
    if let Some(ocu_path) = verify_macos_candidate_with(
        candidate,
        darwin_release,
        |app_bundle| {
            verify_macos_responsible_app_identity_with(app_bundle, &RealMacosResponsibleAppVerifier)
                .ok()
        },
        |app_bundle| {
            let canonical_app = std::fs::canonicalize(app_bundle).ok()?;
            let expected_req = crate::remote_desktop::artifact::apple_designated_requirement(
                "com.ifuryst.opencomputeruse",
                "J9P29FA5BX",
            );
            RealMacosResponsibleAppVerifier
                .verify_app(
                    &canonical_app,
                    "com.ifuryst.opencomputeruse",
                    "J9P29FA5BX",
                    &expected_req,
                )
                .ok()?;
            Some(canonical_app)
        },
        macos_aidesk_bundle_has_required_helper,
        is_executable_file,
    ) {
        return Some(ocu_path);
    }

    verify_macos_disclaimed_browser_candidate_with(
        candidate,
        path_has_no_symlink_components,
        is_executable_file,
        |bin, spec| {
            let expected_req = match spec.team_id.as_deref() {
                Some(team_id) => {
                    crate::remote_desktop::artifact::apple_designated_requirement(
                        &spec.bundle_id,
                        team_id,
                    )
                }
                None => format!(
                    "identifier {}",
                    if spec.bundle_id.chars().all(|c| c.is_ascii_alphanumeric()) {
                        spec.bundle_id.clone()
                    } else {
                        format!("\"{}\"", spec.bundle_id)
                    }
                ),
            };
            crate::remote_desktop::artifact::verify_macos_executable_signature(
                bin,
                spec.team_id.as_deref(),
                &expected_req,
            )
            .is_ok()
        },
    )
}

pub const OCU_SOURCE_DIGEST_FILENAME: &str = ".open-computer-use-source.sha256";
#[cfg_attr(not(windows), allow(dead_code))]
pub const WINDOWS_DEFAULT_OCU_DIR: &str = r"C:\ProgramData\imcodes-node\computer-use-helper";
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub const LINUX_SYSTEM_OCU_DIR: &str = "/opt/imcodes/computer-use-helper";

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn validate_macos_archive_entries(entries: &[&str]) -> Result<&'static str, &'static str> {
    if entries.is_empty() {
        return Err("computer_use_app_archive_empty");
    }
    let mut detected_root: Option<&'static str> = None;
    for raw_entry in entries {
        let entry = raw_entry.strip_suffix('/').unwrap_or(raw_entry);
        if entry.is_empty() || entry.starts_with('/') || entry.contains('\\') {
            return Err("computer_use_app_archive_unsafe");
        }
        let mut parts = entry.split('/');
        let first = parts.next().unwrap_or("");
        let root_name = if first == MACOS_AIDESK_APP_NAME {
            MACOS_AIDESK_APP_NAME
        } else if first == MACOS_COMPUTER_USE_APP_NAME {
            MACOS_COMPUTER_USE_APP_NAME
        } else {
            return Err("computer_use_app_archive_unsafe");
        };
        if let Some(prev) = detected_root {
            if prev != root_name {
                return Err("computer_use_app_archive_unsafe");
            }
        } else {
            detected_root = Some(root_name);
        }
        for comp in parts {
            if comp.is_empty() || comp == "." || comp == ".." {
                return Err("computer_use_app_archive_unsafe");
            }
        }
    }
    detected_root.ok_or("computer_use_app_archive_empty")
}

pub fn read_sha256_marker(marker_path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(marker_path).ok()?;
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(trimmed)
    } else {
        None
    }
}

pub fn write_sha256_marker(marker_path: &Path, sha256: &str) -> Result<(), String> {
    if let Some(parent) = marker_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("ocu_marker_dir:{e}"))?;
    }
    let tmp = marker_path.with_file_name(format!(".sha256.{}.tmp", Uuid::new_v4()));
    std::fs::write(&tmp, format!("{}\n", sha256.trim().to_ascii_lowercase()))
        .map_err(|e| format!("ocu_marker_write:{e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644));
    }
    std::fs::rename(&tmp, marker_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("ocu_marker_rename:{e}")
    })
}

#[cfg(target_os = "macos")]
fn validate_extracted_app_tree(path: &Path) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(path).map_err(|_| "computer_use_app_archive_unsafe".to_string())?;
    let ft = meta.file_type();
    if ft.is_symlink() || (!ft.is_dir() && !ft.is_file()) {
        return Err("computer_use_app_archive_unsafe".to_string());
    }
    if ft.is_dir() {
        for entry in std::fs::read_dir(path).map_err(|_| "computer_use_app_archive_unsafe".to_string())? {
            let entry = entry.map_err(|_| "computer_use_app_archive_unsafe".to_string())?;
            validate_extracted_app_tree(&entry.path())?;
        }
    }
    Ok(())
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(crate) async fn publish_extracted_app_when_idle<F>(
    extracted_app: &Path,
    app_name: &str,
    install_root: &Path,
    digest_path: &Path,
    archive_sha256: &str,
    bridge: Option<&dyn RemoteDesktopBridge>,
    verify_published: F,
) -> Result<PathBuf, String>
where
    F: FnOnce(&Path) -> bool + Send + 'static,
{
    let dest_app = install_root.join(app_name);
    let backup_app = install_root.join(format!("{app_name}.{}.old", Uuid::new_v4()));
    let extracted_owned = extracted_app.to_path_buf();
    let dest_owned = dest_app.clone();
    let backup_owned = backup_app.clone();
    let digest_owned = digest_path.to_path_buf();
    let sha_owned = archive_sha256.to_string();

    let do_publish = move || -> Result<(), String> {
        let mut moved_existing = false;
        if std::fs::symlink_metadata(&dest_owned).is_ok() {
            std::fs::rename(&dest_owned, &backup_owned)
                .map_err(|e| format!("computer_use_backup_rename:{e}"))?;
            moved_existing = true;
        }
        if let Err(e) = std::fs::rename(&extracted_owned, &dest_owned) {
            if moved_existing {
                let _ = std::fs::rename(&backup_owned, &dest_owned);
            }
            return Err(format!("computer_use_publish_rename:{e}"));
        }
        if !verify_published(&dest_owned) {
            let _ = std::fs::remove_dir_all(&dest_owned);
            if moved_existing {
                let _ = std::fs::rename(&backup_owned, &dest_owned);
            }
            return Err("computer_use_app_untrusted_signature".to_string());
        }
        let _ = std::fs::remove_dir_all(&backup_owned);
        write_sha256_marker(&digest_owned, &sha_owned)?;
        Ok(())
    };

    if let Some(b) = bridge {
        match b
            .try_run_when_idle_sync(Box::new(move || {
                do_publish().map_err(TryRunIdleError::ActionFailed)
            }))
            .await
        {
            Ok(()) => Ok(dest_app),
            Err(TryRunIdleError::ActiveSession | TryRunIdleError::Cancelled) => {
                Err("active_session_deferred".to_string())
            }
            Err(TryRunIdleError::ActionFailed(e)) => Err(e),
        }
    } else {
        do_publish()?;
        Ok(dest_app)
    }
}

#[cfg(target_os = "macos")]
pub(crate) async fn install_macos_aidesk_app_from_archive(
    archive_path: &Path,
    archive_sha256: &str,
    install_root: &Path,
) -> Result<PathBuf, String> {
    install_macos_aidesk_app_from_archive_when_idle(
        archive_path,
        archive_sha256,
        install_root,
        None,
    )
    .await
}

#[cfg(target_os = "macos")]
pub(crate) async fn install_macos_aidesk_app_from_archive_when_idle(
    archive_path: &Path,
    archive_sha256: &str,
    install_root: &Path,
    bridge: Option<&dyn RemoteDesktopBridge>,
) -> Result<PathBuf, String> {
    let rel = current_darwin_release();
    let digest_path = install_root.join(OCU_SOURCE_DIGEST_FILENAME);
    if read_sha256_marker(&digest_path).is_some_and(|s| s.eq_ignore_ascii_case(archive_sha256)) {
        for cand_name in [MACOS_AIDESK_APP_NAME, MACOS_COMPUTER_USE_APP_NAME] {
            let existing = install_root.join(cand_name);
            let exe = existing.join("Contents").join("MacOS").join(if cand_name == MACOS_AIDESK_APP_NAME {
                MACOS_AIDESK_EXECUTABLE
            } else {
                MACOS_COMPUTER_USE_EXECUTABLE
            });
            if verify_macos_candidate(&exe, rel.as_deref()).is_some() {
                return Ok(existing);
            }
        }
    }

    std::fs::create_dir_all(install_root)
        .map_err(|e| format!("computer_use_runtime_root_mkdir:{e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(install_root, std::fs::Permissions::from_mode(0o755));
        if crate::config::is_effective_root() {
            fchown_dir_nofollow(install_root, 0, 0)
                .map_err(|e| format!("computer_use_runtime_root_chown:{e}"))?;
        }
    }

    let list_out = tokio::process::Command::new("/usr/bin/unzip")
        .args(["-Z1", &archive_path.to_string_lossy()])
        .output()
        .await
        .map_err(|e| format!("computer_use_unzip_failed:{e}"))?;
    if !list_out.status.success() {
        return Err("computer_use_app_archive_invalid".to_string());
    }
    let list_text = String::from_utf8_lossy(&list_out.stdout).into_owned();
    let entries: Vec<&str> = list_text
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let app_name = validate_macos_archive_entries(&entries)?;

    let extract_root = install_root.join(format!(".open-computer-use-extract-{}", Uuid::new_v4()));
    let _ = std::fs::remove_dir_all(&extract_root);
    std::fs::create_dir_all(&extract_root)
        .map_err(|e| format!("computer_use_extract_dir:{e}"))?;

    let publish_res = async {
        let ditto_out = tokio::process::Command::new("/usr/bin/ditto")
            .args([
                "-x",
                "-k",
                &archive_path.to_string_lossy(),
                &extract_root.to_string_lossy(),
            ])
            .output()
            .await
            .map_err(|e| format!("computer_use_ditto_failed:{e}"))?;
        if !ditto_out.status.success() {
            return Err("computer_use_ditto_failed".to_string());
        }
        let extracted_app = extract_root.join(app_name);
        if !extracted_app.is_dir() {
            return Err("computer_use_app_archive_unsafe".to_string());
        }
        validate_extracted_app_tree(&extracted_app)?;
        if crate::config::is_effective_root() {
            let chown_out = tokio::process::Command::new("/usr/sbin/chown")
                .args(["-R", "root:wheel", &extract_root.to_string_lossy()])
                .output()
                .await
                .map_err(|e| format!("computer_use_chown_failed:{e}"))?;
            if !chown_out.status.success() {
                return Err("computer_use_chown_failed".to_string());
            }
        }
        let extracted_exe = extracted_app
            .join("Contents")
            .join("MacOS")
            .join(if app_name == MACOS_AIDESK_APP_NAME {
                MACOS_AIDESK_EXECUTABLE
            } else {
                MACOS_COMPUTER_USE_EXECUTABLE
            });
        if verify_macos_candidate(&extracted_exe, rel.as_deref()).is_none() {
            return Err("computer_use_app_untrusted_signature".to_string());
        }

        let app_name_owned = app_name.to_string();
        let rel_owned = rel.clone();
        publish_extracted_app_when_idle(
            &extracted_app,
            &app_name,
            install_root,
            &digest_path,
            archive_sha256,
            bridge,
            move |dest| {
                let dest_exe = dest
                    .join("Contents")
                    .join("MacOS")
                    .join(if app_name_owned == MACOS_AIDESK_APP_NAME {
                        MACOS_AIDESK_EXECUTABLE
                    } else {
                        MACOS_COMPUTER_USE_EXECUTABLE
                    });
                verify_macos_candidate(&dest_exe, rel_owned.as_deref()).is_some()
            },
        )
        .await
    }
    .await;

    let _ = std::fs::remove_dir_all(&extract_root);
    publish_res
}

#[cfg(windows)]
fn apply_windows_computer_use_helper_acls(dir: &Path) {
    let sys_root = std::env::var("SystemRoot")
        .or_else(|_| std::env::var("WINDIR"))
        .unwrap_or_else(|_| r"C:\Windows".to_string());
    let icacls = PathBuf::from(sys_root).join("System32").join("icacls.exe");
    let dir_str = dir.to_string_lossy().into_owned();
    let cmds: &[&[&str]] = &[
        &[&dir_str, "/reset"],
        &[&dir_str, "/grant:r", "*S-1-5-18:(OI)(CI)F"],
        &[&dir_str, "/grant:r", "*S-1-5-32-544:(OI)(CI)F"],
        &[&dir_str, "/grant:r", "*S-1-5-11:(OI)(CI)RX"],
        &[&dir_str, "/inheritance:r"],
        &[&dir_str, "/setowner", "*S-1-5-18", "/T"],
    ];
    for args in cmds {
        let _ = std::process::Command::new(&icacls)
            .args(*args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// Downloads and verifies the macOS `open-computer-use.app.zip` archive into
/// `<state_dir>/computer-use-helper/darwin-universal/open-computer-use.app.zip` without
/// touching `/Library/Application Support/aidesk/`. Returns `(archive_path, sha256)`.
#[cfg(target_os = "macos")]
pub(crate) async fn stage_macos_computer_use_helper_archive(
    state_dir: &Path,
    cred: &ControlledNodeCredential,
) -> Result<(PathBuf, String), String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|e| format!("ocu_http_client:{e}"))?;
    let downloaded = crate::remote_desktop::artifact::download_rd_artifact(
        &client,
        cred,
        "mac",
        "universal",
        "computer-use-helper",
        Some("open-computer-use.app.zip"),
    )
    .await?;
    let helper_dir = state_dir.join("computer-use-helper").join("darwin-universal");
    std::fs::create_dir_all(&helper_dir).map_err(|e| format!("ocu_helper_dir:{e}"))?;
    let archive_path = helper_dir.join("open-computer-use.app.zip");
    let tmp = helper_dir.join(format!(".open-computer-use.app.zip.{}.tmp", Uuid::new_v4()));
    std::fs::write(&tmp, &downloaded.bytes).map_err(|e| format!("ocu_archive_write:{e}"))?;
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644));
    }
    std::fs::rename(&tmp, &archive_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("ocu_archive_rename:{e}")
    })?;
    Ok((archive_path, downloaded.sha256))
}

pub async fn ensure_computer_use_helper_installed(
    #[cfg_attr(windows, allow(unused_variables))] state_dir: &Path,
    cred: &ControlledNodeCredential,
) -> Result<PathBuf, String> {
    #[cfg(target_os = "macos")]
    {
        let (archive_path, sha256) =
            stage_macos_computer_use_helper_archive(state_dir, cred).await?;
        let install_root = Path::new(crate::remote_desktop::ipc::MACOS_AIDESK_RESPONSIBLE_APP_PATH)
            .parent()
            .unwrap_or_else(|| Path::new("/Library/Application Support/aidesk"));
        let installed_app =
            install_macos_aidesk_app_from_archive(&archive_path, &sha256, install_root).await?;
        let exe = installed_app.join("Contents").join("MacOS").join(
            if installed_app.file_name().and_then(|n| n.to_str()) == Some(MACOS_AIDESK_APP_NAME) {
                MACOS_AIDESK_EXECUTABLE
            } else {
                MACOS_COMPUTER_USE_EXECUTABLE
            },
        );
        return Ok(exe);
    }

    #[cfg(not(target_os = "macos"))]
    {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(90))
            .build()
            .map_err(|e| format!("ocu_http_client:{e}"))?;

        let os = crate::config::runtime_os();
        let arch = if os == "win" {
            "x64"
        } else {
            crate::config::runtime_arch()
        };
        let expected_name = if os == "win" {
            "open-computer-use.exe"
        } else {
            "open-computer-use"
        };

        let downloaded = crate::remote_desktop::artifact::download_rd_artifact(
            &client,
            cred,
            os,
            arch,
            "computer-use-helper",
            Some(expected_name),
        )
        .await?;

        let key = if os == "linux" {
            format!("linux-{arch}")
        } else {
            format!("{os}-{arch}")
        };
        #[cfg(windows)]
        {
            let _ = &key;
            let dest_dir = PathBuf::from(WINDOWS_DEFAULT_OCU_DIR);
            std::fs::create_dir_all(&dest_dir).map_err(|e| format!("ocu_dest_dir:{e}"))?;
            let target_bin = dest_dir.join("open-computer-use.exe");
            let digest_path = dest_dir.join(OCU_SOURCE_DIGEST_FILENAME);
            let target_is_symlink = std::fs::symlink_metadata(&target_bin)
                .is_ok_and(|m| m.file_type().is_symlink());
            if !target_is_symlink
                && read_sha256_marker(&digest_path)
                    .is_some_and(|s| s.eq_ignore_ascii_case(&downloaded.sha256))
                && is_executable_file(&target_bin)
            {
                if let Some(pin) = crate::remote_desktop::artifact::compiled_windows_signer_pin() {
                    if crate::upgrade::verify_windows_authenticode_trust(&target_bin, pin).is_ok() {
                        return Ok(target_bin);
                    }
                } else {
                    return Ok(target_bin);
                }
            }
            let tmp = dest_dir.join(format!(".open-computer-use.exe.{}.tmp", Uuid::new_v4()));
            std::fs::write(&tmp, &downloaded.bytes).map_err(|e| format!("ocu_bin_write:{e}"))?;
            if let Some(pin) = crate::remote_desktop::artifact::compiled_windows_signer_pin() {
                if let Err(err) = crate::upgrade::verify_windows_authenticode_trust(&tmp, pin) {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(format!("signed_open_computer_use_helper_unavailable:{err}"));
                }
            }
            std::fs::rename(&tmp, &target_bin).map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                format!("ocu_bin_rename:{e}")
            })?;
            if crate::remote_desktop::windows_session::is_service_process() {
                apply_windows_computer_use_helper_acls(&dest_dir);
            }
            write_sha256_marker(&digest_path, &downloaded.sha256)?;
            return Ok(target_bin);
        }

        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            let binary_name = "open-computer-use";
            let is_root = cfg!(target_os = "linux") && crate::config::is_effective_root();
            if is_root {
                let segments = ["opt", "imcodes", "computer-use-helper", key.as_str()];
                let (dest_dir, dest_fd) =
                    ensure_trusted_dir_chain_from(Path::new("/"), &segments, 0, 1, 0)?;
                let target_bin = dest_dir.join(binary_name);
                if is_trusted_linux_root_helper_cached_at(
                    dest_fd.as_raw_fd(),
                    binary_name,
                    OCU_SOURCE_DIGEST_FILENAME,
                    &downloaded.sha256,
                    0,
                ) {
                    return Ok(target_bin);
                }
                let tmp_bin = format!(".{binary_name}.{}.tmp", Uuid::new_v4());
                atomic_write_file_at(
                    dest_fd.as_raw_fd(),
                    &tmp_bin,
                    binary_name,
                    &downloaded.bytes,
                    0o755,
                )?;
                let tmp_digest = format!(".{OCU_SOURCE_DIGEST_FILENAME}.{}.tmp", Uuid::new_v4());
                let digest_line = format!("{}\n", downloaded.sha256.trim());
                atomic_write_file_at(
                    dest_fd.as_raw_fd(),
                    &tmp_digest,
                    OCU_SOURCE_DIGEST_FILENAME,
                    digest_line.as_bytes(),
                    0o644,
                )?;
                return Ok(target_bin);
            }

            let dest_dir = ensure_linux_nonroot_ocu_dest_dir(state_dir, &key)?;
            let target_bin = dest_dir.join(binary_name);
            let digest_path = dest_dir.join(OCU_SOURCE_DIGEST_FILENAME);
            let target_is_symlink = std::fs::symlink_metadata(&target_bin)
                .is_ok_and(|m| m.file_type().is_symlink());
            if !target_is_symlink
                && read_sha256_marker(&digest_path)
                    .is_some_and(|s| s.eq_ignore_ascii_case(&downloaded.sha256))
                && is_executable_file(&target_bin)
            {
                return Ok(target_bin);
            }
            let tmp = dest_dir.join(format!(".{binary_name}.{}.tmp", Uuid::new_v4()));
            std::fs::write(&tmp, &downloaded.bytes).map_err(|e| format!("ocu_bin_write:{e}"))?;
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))
                    .map_err(|e| format!("ocu_bin_chmod:{e}"))?;
            }
            std::fs::rename(&tmp, &target_bin).map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                format!("ocu_bin_rename:{e}")
            })?;
            write_sha256_marker(&digest_path, &downloaded.sha256)?;
            Ok(target_bin)
        }
    }
}

pub fn select_open_computer_use_binary_with<FExists, FVerify>(
    candidates: &[PathBuf],
    require_release_signature: bool,
    explicit_override: Option<&str>,
    path_binary: Option<PathBuf>,
    is_file: FExists,
    verify_signature: FVerify,
) -> Result<PathBuf, &'static str>
where
    FExists: Fn(&Path) -> bool,
    FVerify: Fn(&Path) -> Result<PathBuf, &'static str>,
{
    if require_release_signature {
        // Production macOS and signed Windows builds never fall back to PATH or
        // unsigned helpers. Every concrete candidate (including explicit overrides)
        // must be an absolute path passing signature verification.
        for candidate in candidates {
            if !candidate.is_absolute() || !is_file(candidate) {
                continue;
            }
            if let Ok(verified) = verify_signature(candidate) {
                return Ok(verified);
            }
        }
        return Err("open_computer_use_helper_unavailable");
    }

    if let Some(exp) = explicit_override.map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(exp);
        if is_file(&p) {
            return Ok(p);
        }
        return Err("open_computer_use_helper_unavailable");
    }

    for candidate in candidates {
        if is_file(candidate) {
            return Ok(candidate.clone());
        }
    }
    if let Some(found) = path_binary {
        return Ok(found);
    }
    Err("open_computer_use_helper_unavailable")
}

fn verify_open_computer_use_binary_for_launch(binary: &Path) -> Result<(), &'static str> {
    #[cfg(target_os = "macos")]
    {
        let rel = current_darwin_release();
        return verify_macos_candidate(binary, rel.as_deref())
            .map(|_| ())
            .ok_or("signed_macos_open_computer_use_helper_authenticity_failed");
    }
    #[cfg(windows)]
    {
        if let Some(pin) = crate::remote_desktop::artifact::compiled_windows_signer_pin() {
            if !binary.is_absolute()
                || crate::upgrade::verify_windows_authenticode_trust(binary, pin).is_err()
            {
                return Err("signed_open_computer_use_helper_authenticity_failed");
            }
        }
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = binary;
        Ok(())
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn open_dir_nofollow_at(parent_fd: Option<libc::c_int>, name: &Path) -> std::io::Result<std::os::fd::OwnedFd> {
    use std::ffi::CString;
    use std::os::fd::FromRawFd;
    use std::os::unix::ffi::OsStrExt;

    let c_name = CString::new(name.as_os_str().as_bytes())
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let raw_fd = unsafe {
        match parent_fd {
            Some(pfd) => libc::openat(pfd, c_name.as_ptr(), flags),
            None => libc::open(c_name.as_ptr(), flags),
        }
    };
    if raw_fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(unsafe { std::os::fd::OwnedFd::from_raw_fd(raw_fd) })
}

#[cfg(all(unix, not(target_os = "macos")))]
fn fstat_trusted_dir_fd(
    fd: std::os::fd::RawFd,
    expected_uid: u32,
    path_hint: &Path,
) -> Result<libc::stat, String> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 {
        return Err(format!(
            "ocu_dest_dir:fstat:{}:{}",
            path_hint.display(),
            std::io::Error::last_os_error()
        ));
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFDIR {
        return Err(format!("ocu_dest_dir:not_a_dir:{}", path_hint.display()));
    }
    if st.st_uid != expected_uid {
        return Err(format!(
            "ocu_dest_dir:untrusted_owner:{}:{}:expected_{expected_uid}",
            path_hint.display(),
            st.st_uid
        ));
    }
    if (st.st_mode & 0o022) != 0 {
        return Err(format!(
            "ocu_dest_dir:untrusted_writable_mode:{}:{:o}",
            path_hint.display(),
            st.st_mode & 0o777
        ));
    }
    Ok(st)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn ensure_trusted_dir_chain_from(
    anchor: &Path,
    segments: &[&str],
    create_from_idx: usize,
    repair_mode_from_idx: usize,
    expected_uid: u32,
) -> Result<(PathBuf, std::os::fd::OwnedFd), String> {
    use std::ffi::CString;
    use std::os::fd::AsRawFd;

    let mut cur_path = anchor.to_path_buf();
    let mut cur_fd = open_dir_nofollow_at(None, &cur_path)
        .map_err(|e| format!("ocu_dest_dir:open_anchor:{}:{e}", cur_path.display()))?;
    fstat_trusted_dir_fd(cur_fd.as_raw_fd(), expected_uid, &cur_path)?;

    for (idx, seg) in segments.iter().enumerate() {
        cur_path.push(seg);
        let seg_path = Path::new(seg);
        let child_fd = match open_dir_nofollow_at(Some(cur_fd.as_raw_fd()), seg_path) {
            Ok(fd) => fd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && idx >= create_from_idx => {
                let c_seg = CString::new(seg.as_bytes())
                    .map_err(|err| format!("ocu_dest_dir:{err}"))?;
                let rc = unsafe { libc::mkdirat(cur_fd.as_raw_fd(), c_seg.as_ptr(), 0o755 as libc::mode_t) };
                if rc != 0 {
                    let mk_err = std::io::Error::last_os_error();
                    if mk_err.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(format!("ocu_dest_dir:mkdirat:{}:{mk_err}", cur_path.display()));
                    }
                }
                open_dir_nofollow_at(Some(cur_fd.as_raw_fd()), seg_path)
                    .map_err(|err| format!("ocu_dest_dir:openat:{}:{err}", cur_path.display()))?
            }
            Err(e) => {
                return Err(format!("ocu_dest_dir:openat:{}:{e}", cur_path.display()));
            }
        };
        let st = fstat_trusted_dir_fd(child_fd.as_raw_fd(), expected_uid, &cur_path)?;
        // Only after verifying expected owner and non-writable group/other bits, ensure 0755 on
        // imcodes-managed subdirectories so root umask (e.g. 0077) cannot strand non-root OCU.
        if idx >= repair_mode_from_idx
            && ((st.st_mode & 0o777) != 0o755)
            && unsafe { libc::fchmod(child_fd.as_raw_fd(), 0o755 as libc::mode_t) } != 0
        {
            return Err(format!(
                "ocu_dest_dir:fchmod:{}:{}",
                cur_path.display(),
                std::io::Error::last_os_error()
            ));
        }
        cur_fd = child_fd;
    }

    Ok((cur_path, cur_fd))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn read_trusted_file_at(
    dir_fd: libc::c_int,
    name: &str,
    expected_uid: u32,
    require_exec: bool,
    repair_0755: bool,
) -> Option<String> {
    use std::ffi::CString;
    use std::io::Read;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let c_name = CString::new(name.as_bytes()).ok()?;
    let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let raw_fd = unsafe { libc::openat(dir_fd, c_name.as_ptr(), flags) };
    if raw_fd < 0 {
        return None;
    }
    let owned_fd = unsafe { OwnedFd::from_raw_fd(raw_fd) };
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(owned_fd.as_raw_fd(), &mut st) } != 0 {
        return None;
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFREG
        || st.st_uid != expected_uid
        || (st.st_mode & 0o022) != 0
    {
        return None;
    }
    if require_exec {
        if (st.st_mode & 0o111) == 0 {
            return None;
        }
        if repair_0755
            && (st.st_mode & 0o555) != 0o555
            && unsafe { libc::fchmod(owned_fd.as_raw_fd(), 0o755 as libc::mode_t) } != 0
        {
            return None;
        }
        return Some(String::new());
    }
    let mut file = std::fs::File::from(owned_fd);
    let mut contents = String::new();
    file.read_to_string(&mut contents).ok()?;
    Some(contents)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn is_trusted_linux_root_helper_cached_at(
    dir_fd: libc::c_int,
    binary_name: &str,
    digest_name: &str,
    expected_sha256: &str,
    expected_uid: u32,
) -> bool {
    let Some(raw_digest) = read_trusted_file_at(dir_fd, digest_name, expected_uid, false, false)
    else {
        return false;
    };
    let trimmed = raw_digest.trim().to_ascii_lowercase();
    if trimmed.len() != 64
        || !trimmed.bytes().all(|b| b.is_ascii_hexdigit())
        || !trimmed.eq_ignore_ascii_case(expected_sha256)
    {
        return false;
    }
    read_trusted_file_at(dir_fd, binary_name, expected_uid, true, true).is_some()
}

#[cfg(all(unix, not(target_os = "macos")))]
fn atomic_write_file_at(
    dir_fd: libc::c_int,
    tmp_name: &str,
    target_name: &str,
    bytes: &[u8],
    mode: u32,
) -> Result<(), String> {
    use std::ffi::CString;
    use std::io::Write;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let c_tmp = CString::new(tmp_name.as_bytes()).map_err(|e| format!("ocu_bin_write:{e}"))?;
    let c_target =
        CString::new(target_name.as_bytes()).map_err(|e| format!("ocu_bin_rename:{e}"))?;
    let flags = libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let raw_fd = unsafe { libc::openat(dir_fd, c_tmp.as_ptr(), flags, mode as libc::c_uint) };
    if raw_fd < 0 {
        return Err(format!("ocu_bin_write:{}", std::io::Error::last_os_error()));
    }
    let owned_fd = unsafe { OwnedFd::from_raw_fd(raw_fd) };
    if unsafe { libc::fchmod(owned_fd.as_raw_fd(), mode as libc::mode_t) } != 0 {
        let err = std::io::Error::last_os_error();
        drop(owned_fd);
        unsafe {
            libc::unlinkat(dir_fd, c_tmp.as_ptr(), 0);
        }
        return Err(format!("ocu_bin_chmod:{err}"));
    }
    let mut file = std::fs::File::from(owned_fd);
    if let Err(e) = file.write_all(bytes).and_then(|_| file.flush()) {
        drop(file);
        unsafe {
            libc::unlinkat(dir_fd, c_tmp.as_ptr(), 0);
        }
        return Err(format!("ocu_bin_write:{e}"));
    }
    drop(file);
    if unsafe { libc::renameat(dir_fd, c_tmp.as_ptr(), dir_fd, c_target.as_ptr()) } != 0 {
        let err = std::io::Error::last_os_error();
        unsafe {
            libc::unlinkat(dir_fd, c_tmp.as_ptr(), 0);
        }
        return Err(format!("ocu_bin_rename:{err}"));
    }
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn ensure_dir_nofollow_mode_0755(path: &Path) -> std::io::Result<()> {
    let fd = open_dir_nofollow_at(None, path)?;
    use std::os::fd::AsRawFd;
    if unsafe { libc::fchmod(fd.as_raw_fd(), 0o755 as libc::mode_t) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn ensure_linux_nonroot_ocu_dest_dir(state_dir: &Path, arch_key: &str) -> Result<PathBuf, String> {
    // Keep state_dir untouched (may hold credential.json at 0700) and create
    // state_dir/computer-use-helper/<arch> under current user ownership.
    let helper_root = state_dir.join("computer-use-helper");
    let arch_dir = helper_root.join(arch_key);
    std::fs::create_dir_all(&arch_dir).map_err(|e| format!("ocu_dest_dir:{e}"))?;
    let _ = ensure_dir_nofollow_mode_0755(&helper_root);
    let _ = ensure_dir_nofollow_mode_0755(&arch_dir);
    Ok(arch_dir)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
enum OcuProvisionAbort {
    Timeout,
    Revoked,
    Unavailable(&'static str),
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
async fn prepare_linux_ocu_launch_with<
    FResolveCtx,
    FutCtx,
    FResolveBin,
    FAcquireLock,
    FutLock,
    FInstall,
    FutInst,
    G,
>(
    state_dir: Option<&Path>,
    explicit_set: bool,
    has_cred: bool,
    is_root: bool,
    mut resolve_ctx: FResolveCtx,
    mut resolve_bin: FResolveBin,
    mut acquire_lock: FAcquireLock,
    mut install_helper: FInstall,
) -> Result<(PathBuf, LinuxDesktopContext), (String, bool)>
where
    FResolveCtx: FnMut() -> FutCtx,
    FutCtx: std::future::Future<Output = Result<LinuxDesktopContext, &'static str>>,
    FResolveBin: FnMut(Option<&Path>, Option<(u32, u32)>) -> Result<PathBuf, &'static str>,
    FAcquireLock: FnMut() -> FutLock,
    FutLock: std::future::Future<Output = Result<G, (&'static str, String)>>,
    FInstall: FnMut(PathBuf) -> FutInst,
    FutInst: std::future::Future<Output = Result<Result<PathBuf, String>, OcuProvisionAbort>>,
{
    if is_root {
        let mut ctx = resolve_ctx().await.map_err(|e| (e.to_string(), false))?;
        let (uid, gid) = ctx
            .user
            .as_ref()
            .filter(|u| u.uid > 0)
            .map(|u| (u.uid, u.gid))
            .ok_or_else(|| ("linux_no_active_desktop_user".to_string(), false))?;
        if let Ok(b) = resolve_bin(state_dir, Some((uid, gid))) {
            return Ok((b, ctx));
        }
        if explicit_set {
            return Err(("open_computer_use_helper_unavailable".to_string(), false));
        }
        let Some(sd) = state_dir else {
            return Err(("open_computer_use_helper_unavailable".to_string(), false));
        };
        if !has_cred {
            return Err(("open_computer_use_helper_unavailable".to_string(), false));
        }
        let _prov_guard = acquire_lock()
            .await
            .map_err(|(kind, msg)| (msg, kind != "authority_revoked"))?;
        if let Ok(b) = resolve_bin(Some(sd), Some((uid, gid))) {
            return Ok((b, ctx));
        }
        match install_helper(sd.to_path_buf()).await {
            Ok(_) => {}
            Err(OcuProvisionAbort::Revoked) => {
                return Err(("authority_revoked".to_string(), false));
            }
            Err(OcuProvisionAbort::Timeout) => {
                return Err(("open_computer_use_provision_timeout".to_string(), true));
            }
            Err(OcuProvisionAbort::Unavailable(c)) => {
                return Err((c.to_string(), false));
            }
        }
        // Re-resolve desktop context after installation I/O and re-run selection for the exact
        // launch identity so selection and spawn cannot diverge across session switches.
        ctx = resolve_ctx().await.map_err(|e| (e.to_string(), false))?;
        let (uid2, gid2) = ctx
            .user
            .as_ref()
            .filter(|u| u.uid > 0)
            .map(|u| (u.uid, u.gid))
            .ok_or_else(|| ("linux_no_active_desktop_user".to_string(), false))?;
        let b = resolve_bin(Some(sd), Some((uid2, gid2))).map_err(|c| (c.to_string(), false))?;
        return Ok((b, ctx));
    }

    let bin = match resolve_bin(state_dir, None) {
        Ok(b) => b,
        Err(code) => {
            if explicit_set || !has_cred {
                return Err((code.to_string(), false));
            }
            let Some(sd) = state_dir else {
                return Err((code.to_string(), false));
            };
            let _prov_guard = acquire_lock()
                .await
                .map_err(|(kind, msg)| (msg, kind != "authority_revoked"))?;
            if let Ok(b) = resolve_bin(Some(sd), None) {
                b
            } else {
                match install_helper(sd.to_path_buf()).await {
                    Ok(_) => {}
                    Err(OcuProvisionAbort::Revoked) => {
                        return Err(("authority_revoked".to_string(), false));
                    }
                    Err(OcuProvisionAbort::Timeout) => {
                        return Err(("open_computer_use_provision_timeout".to_string(), true));
                    }
                    Err(OcuProvisionAbort::Unavailable(c)) => {
                        return Err((c.to_string(), false));
                    }
                }
                resolve_bin(Some(sd), None).map_err(|c| (c.to_string(), false))?
            }
        }
    };
    let ctx = resolve_ctx().await.map_err(|e| (e.to_string(), false))?;
    Ok((bin, ctx))
}

#[cfg(target_os = "linux")]
async fn resolve_linux_ocu_spawn_context(
    bound_user: Option<&str>,
    #[cfg_attr(not(test), allow(unused_variables))] allow_headless_linux_test: bool,
) -> Result<LinuxDesktopContext, &'static str> {
    match resolve_linux_desktop_context(true, false, bound_user).await {
        Ok(c) => Ok(c),
        Err(err) => {
            #[cfg(test)]
            if allow_headless_linux_test
                && err == "linux_no_active_desktop_user"
                && !crate::config::is_effective_root()
            {
                return Ok(LinuxDesktopContext {
                    user: None,
                    env: std::env::vars().collect(),
                    has_graphical_display: false,
                });
            }
            Err(err)
        }
    }
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
struct UnixPathMeta {
    is_dir: bool,
    is_file: bool,
    is_symlink: bool,
    mode: u32,
    uid: u32,
    gid: u32,
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn is_unix_exec_path_valid_with<FLstat, FReadlink, FCheckEntry, FCheckSymlink>(
    path: &Path,
    cwd: Option<&Path>,
    mut lstat_fn: FLstat,
    mut readlink_fn: FReadlink,
    mut check_entry: FCheckEntry,
    mut check_symlink: FCheckSymlink,
) -> bool
where
    FLstat: FnMut(&Path) -> Option<UnixPathMeta>,
    FReadlink: FnMut(&Path) -> Option<PathBuf>,
    FCheckEntry: FnMut(&Path, &UnixPathMeta, bool) -> bool,
    FCheckSymlink: FnMut(&Path, &UnixPathMeta) -> bool,
{
    use std::collections::VecDeque;
    use std::ffi::OsString;
    use std::path::Component;

    enum OwnedComp {
        Root,
        Cur,
        Parent,
        Normal(OsString),
    }

    fn push_front_components(queue: &mut VecDeque<OwnedComp>, p: &Path) {
        let comps: Vec<OwnedComp> = p
            .components()
            .filter_map(|c| match c {
                Component::Prefix(_) => None,
                Component::RootDir => Some(OwnedComp::Root),
                Component::CurDir => Some(OwnedComp::Cur),
                Component::ParentDir => Some(OwnedComp::Parent),
                Component::Normal(s) => Some(OwnedComp::Normal(s.to_os_string())),
            })
            .collect();
        for c in comps.into_iter().rev() {
            queue.push_front(c);
        }
    }

    const MAX_SYMLINK_HOPS: usize = 40;
    let start_path = if path.is_absolute() {
        path.to_path_buf()
    } else if let Some(base) = cwd {
        base.join(path)
    } else {
        return false;
    };
    if !start_path.is_absolute() {
        return false;
    }

    let mut queue = VecDeque::new();
    push_front_components(&mut queue, &start_path);
    let mut cur = PathBuf::new();
    let mut hops = 0usize;

    while let Some(comp) = queue.pop_front() {
        match comp {
            OwnedComp::Root => {
                if queue.is_empty() {
                    return false;
                }
                cur = PathBuf::from("/");
                let Some(meta) = lstat_fn(&cur) else {
                    return false;
                };
                if meta.is_symlink || !meta.is_dir || !check_entry(&cur, &meta, false) {
                    return false;
                }
            }
            OwnedComp::Cur => {
                if queue.is_empty() {
                    return false;
                }
            }
            OwnedComp::Parent => {
                if queue.is_empty() {
                    return false;
                }
                cur.pop();
            }
            OwnedComp::Normal(name) => {
                let next = cur.join(name);
                let Some(meta) = lstat_fn(&next) else {
                    return false;
                };
                if meta.is_symlink {
                    if !check_symlink(&next, &meta) {
                        return false;
                    }
                    hops += 1;
                    if hops > MAX_SYMLINK_HOPS {
                        return false;
                    }
                    let Some(target) = readlink_fn(&next) else {
                        return false;
                    };
                    if target.as_os_str().is_empty() {
                        return false;
                    }
                    if target.is_absolute() {
                        cur.clear();
                    }
                    push_front_components(&mut queue, &target);
                } else {
                    let is_final = queue.is_empty();
                    if !check_entry(&next, &meta, is_final) {
                        return false;
                    }
                    if is_final {
                        return true;
                    }
                    cur = next;
                }
            }
        }
    }
    false
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn is_path_executable_by_unix_user_with_ops<FLstat, FReadlink>(
    path: &Path,
    cwd: Option<&Path>,
    uid: u32,
    gid: u32,
    lstat_fn: FLstat,
    readlink_fn: FReadlink,
) -> bool
where
    FLstat: FnMut(&Path) -> Option<UnixPathMeta>,
    FReadlink: FnMut(&Path) -> Option<PathBuf>,
{
    is_unix_exec_path_valid_with(
        path,
        cwd,
        lstat_fn,
        readlink_fn,
        |_p, meta, is_final| {
            let kind_ok = if is_final { meta.is_file } else { meta.is_dir };
            kind_ok && unix_mode_allows_exec(meta.mode, meta.uid, meta.gid, uid, gid)
        },
        |_p, _meta| true,
    )
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn is_path_trusted_root_chain_with<FLstat, FReadlink>(
    path: &Path,
    cwd: Option<&Path>,
    required_owner_uid: u32,
    lstat_fn: FLstat,
    readlink_fn: FReadlink,
) -> bool
where
    FLstat: FnMut(&Path) -> Option<UnixPathMeta>,
    FReadlink: FnMut(&Path) -> Option<PathBuf>,
{
    is_unix_exec_path_valid_with(
        path,
        cwd,
        lstat_fn,
        readlink_fn,
        |_p, meta, is_final| {
            let kind_ok = if is_final { meta.is_file } else { meta.is_dir };
            kind_ok && meta.uid == required_owner_uid && (meta.mode & 0o022) == 0
        },
        |_p, meta| meta.uid == required_owner_uid,
    )
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn real_unix_lstat(path: &Path) -> Option<UnixPathMeta> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::symlink_metadata(path).ok()?;
    Some(UnixPathMeta {
        is_dir: m.is_dir(),
        is_file: m.is_file(),
        is_symlink: m.file_type().is_symlink(),
        mode: m.mode(),
        uid: m.uid(),
        gid: m.gid(),
    })
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn is_path_executable_by_unix_user_real_in(
    path: &Path,
    cwd: Option<&Path>,
    uid: u32,
    gid: u32,
) -> bool {
    is_path_executable_by_unix_user_with_ops(
        path,
        cwd,
        uid,
        gid,
        real_unix_lstat,
        |p| std::fs::read_link(p).ok(),
    )
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn is_path_executable_by_unix_user_real(path: &Path, uid: u32, gid: u32) -> bool {
    let cwd = std::env::current_dir().ok();
    is_path_executable_by_unix_user_real_in(path, cwd.as_deref(), uid, gid)
}

#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn is_path_trusted_root_chain_real_in(
    path: &Path,
    cwd: Option<&Path>,
    required_owner_uid: u32,
) -> bool {
    is_path_trusted_root_chain_with(
        path,
        cwd,
        required_owner_uid,
        real_unix_lstat,
        |p| std::fs::read_link(p).ok(),
    )
}

#[cfg(not(target_os = "macos"))]
fn non_macos_open_computer_use_candidates(
    state_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    helper_dir: Option<&str>,
    explicit: Option<&str>,
    target_os: &str,
    target_arch: &str,
) -> Vec<PathBuf> {
    let binary = if target_os == "windows" {
        "open-computer-use.exe"
    } else {
        "open-computer-use"
    };
    let arch_key = match (target_os, target_arch) {
        ("linux", "x86_64") => "linux-x64",
        ("linux", "aarch64") => "linux-arm64",
        ("windows", "x86_64") => "win32-x64",
        ("windows", "aarch64") => "win32-arm64",
        _ => "unknown",
    };
    let mut candidates = Vec::new();
    if let Some(exp) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        candidates.push(PathBuf::from(exp));
    }
    if let Some(hdir) = helper_dir.map(str::trim).filter(|s| !s.is_empty()) {
        candidates.push(Path::new(hdir).join(binary));
        candidates.push(Path::new(hdir).join(arch_key).join(binary));
    }
    if let Some(sd) = state_dir {
        candidates.push(sd.join("computer-use-helper").join(binary));
        candidates.push(sd.join("computer-use-helper").join(arch_key).join(binary));
    }
    if let Some(dir) = exe_dir {
        candidates.push(dir.join("computer-use-helper").join(binary));
        candidates.push(dir.join("computer-use-helper").join(arch_key).join(binary));
    }
    if target_os == "linux" {
        candidates.push(PathBuf::from(format!("{LINUX_SYSTEM_OCU_DIR}/{binary}")));
        candidates.push(PathBuf::from(format!("{LINUX_SYSTEM_OCU_DIR}/{arch_key}/{binary}")));
        candidates.push(PathBuf::from(format!("/etc/imcodes/node/computer-use-helper/{binary}")));
        candidates.push(PathBuf::from(format!("/etc/imcodes/node/computer-use-helper/{arch_key}/{binary}")));
        candidates.push(PathBuf::from(format!("/var/lib/imcodes-node/computer-use-helper/{binary}")));
        candidates.push(PathBuf::from(format!("/var/lib/imcodes-node/computer-use-helper/{arch_key}/{binary}")));
        candidates.push(PathBuf::from(format!(
            "/usr/lib/node_modules/imcodes/dist/computer-use-helper/{arch_key}/{binary}"
        )));
        candidates.push(PathBuf::from(format!(
            "/usr/local/lib/node_modules/imcodes/dist/computer-use-helper/{arch_key}/{binary}"
        )));
    } else if target_os == "windows" {
        candidates.push(PathBuf::from(format!(r"{WINDOWS_DEFAULT_OCU_DIR}\open-computer-use.exe")));
    }
    candidates
}

#[cfg(not(target_os = "macos"))]
fn anchor_path_against_cwd(path: &Path, resolve_cwd: Option<&Path>) -> Option<PathBuf> {
    if path.as_os_str().is_empty() {
        return None;
    }
    if path.is_absolute() {
        return Some(path.to_path_buf());
    }
    let base = resolve_cwd.filter(|b| b.is_absolute())?;
    Some(join_lexical_dot_clean(base, path))
}

#[cfg(not(target_os = "macos"))]
#[allow(clippy::too_many_arguments)]
fn resolve_non_macos_open_computer_use_binary_with<FAccess, FVerify>(
    state_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    helper_dir: Option<&str>,
    explicit: Option<&str>,
    path_var: Option<&std::ffi::OsStr>,
    resolve_cwd: Option<&Path>,
    target_os: &str,
    target_arch: &str,
    require_release_signature: bool,
    is_accessible: FAccess,
    verify_signature: FVerify,
) -> Result<PathBuf, &'static str>
where
    FAccess: Fn(&Path, bool) -> bool,
    FVerify: Fn(&Path) -> Result<PathBuf, &'static str>,
{
    let explicit_trimmed = explicit.map(str::trim).filter(|s| !s.is_empty());
    let explicit_anchored = if let Some(exp) = explicit_trimmed {
        let Some(abs_exp) = anchor_path_against_cwd(Path::new(exp), resolve_cwd) else {
            return Err("open_computer_use_helper_unavailable");
        };
        Some(abs_exp)
    } else {
        None
    };

    if !require_release_signature {
        if let Some(ref abs_exp) = explicit_anchored {
            return if abs_exp.is_absolute() && is_accessible(abs_exp, true) {
                Ok(abs_exp.clone())
            } else {
                Err("open_computer_use_helper_unavailable")
            };
        }
    }

    let binary = if target_os == "windows" {
        "open-computer-use.exe"
    } else {
        "open-computer-use"
    };
    let mut candidates = Vec::new();
    if let Some(ref abs_exp) = explicit_anchored {
        candidates.push(abs_exp.clone());
    }
    candidates.extend(
        non_macos_open_computer_use_candidates(
            state_dir,
            exe_dir,
            helper_dir,
            None,
            target_os,
            target_arch,
        )
        .into_iter()
        .filter_map(|cand| anchor_path_against_cwd(&cand, resolve_cwd)),
    );

    let path_binary = if require_release_signature {
        None
    } else {
        find_in_path_matching_with(binary, path_var, resolve_cwd, |cand| {
            cand.is_absolute() && is_accessible(cand, false)
        })
    };

    select_open_computer_use_binary_with(
        &candidates,
        require_release_signature,
        None,
        path_binary,
        |cand| {
            let is_explicit = explicit_anchored.as_ref().is_some_and(|exp| exp == cand);
            cand.is_absolute() && is_accessible(cand, is_explicit)
        },
        verify_signature,
    )
}

fn resolve_open_computer_use_binary_for_unix_user(
    state_dir: Option<&Path>,
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))] target_user: Option<(u32, u32)>,
) -> Result<PathBuf, &'static str> {
    let explicit = std::env::var("IMCODES_COMPUTER_USE_EXE")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let helper_dir = std::env::var("IMCODES_COMPUTER_USE_HELPER_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));

    #[cfg(target_os = "macos")]
    {
        let rel = current_darwin_release();
        let candidates = macos_open_computer_use_candidates(
            exe_dir.as_deref(),
            helper_dir.as_deref(),
            explicit.as_deref(),
        );
        return select_open_computer_use_binary_with(
            &candidates,
            true,
            explicit.as_deref(),
            None,
            is_executable_file,
            |cand| {
                verify_macos_candidate(cand, rel.as_deref())
                    .ok_or("open_computer_use_helper_unavailable")
            },
        );
    }

    #[cfg(not(target_os = "macos"))]
    {
        let resolve_cwd = std::env::current_dir().ok();
        let path_var = std::env::var_os("PATH");

        #[cfg(windows)]
        let pin = crate::remote_desktop::artifact::compiled_windows_signer_pin();
        #[cfg(not(windows))]
        let pin: Option<&'static str> = None;

        #[cfg(target_os = "linux")]
        let target_check = if crate::config::is_effective_root() {
            let Some((uid, gid)) = target_user else {
                return Err("open_computer_use_helper_unavailable");
            };
            Some((uid, gid))
        } else {
            None
        };

        resolve_non_macos_open_computer_use_binary_with(
            state_dir,
            exe_dir.as_deref(),
            helper_dir.as_deref(),
            explicit.as_deref(),
            path_var.as_deref(),
            resolve_cwd.as_deref(),
            std::env::consts::OS,
            std::env::consts::ARCH,
            pin.is_some(),
            |cand, is_explicit| {
                #[cfg(target_os = "linux")]
                if let Some((uid, gid)) = target_check {
                    if !is_path_executable_by_unix_user_real_in(cand, resolve_cwd.as_deref(), uid, gid) {
                        return false;
                    }
                    return is_explicit
                        || is_path_trusted_root_chain_real_in(cand, resolve_cwd.as_deref(), 0);
                }
                #[cfg(not(target_os = "linux"))]
                let _ = is_explicit;
                cand.is_absolute() && is_executable_file(cand)
            },
            |cand| {
                #[cfg(windows)]
                {
                    if let Some(p) = pin {
                        crate::upgrade::verify_windows_authenticode_trust(cand, p)
                            .map_err(|_| "open_computer_use_helper_unavailable")?;
                        return Ok(cand.to_path_buf());
                    }
                }
                Ok(cand.to_path_buf())
            },
        )
    }
}

enum OcuStdin {
    Tokio(tokio::process::ChildStdin),
    #[cfg(windows)]
    ActiveUserPipe(tokio::net::windows::named_pipe::NamedPipeServer),
}

enum OcuProcessHandle {
    #[cfg(not(windows))]
    TokioChild {
        child: tokio::process::Child,
        pid: u32,
    },
    #[cfg(windows)]
    TokioChild(tokio::process::Child),
    #[cfg(windows)]
    ActiveUser {
        process: Arc<crate::remote_desktop::windows_session::ActiveUserProcessGuard>,
        ctl: Option<AsyncBufReader<tokio::net::windows::named_pipe::NamedPipeServer>>,
    },
}

fn exit_status_parts(status: std::process::ExitStatus) -> (Option<i32>, Option<i32>) {
    #[cfg(unix)]
    let signal = {
        use std::os::unix::process::ExitStatusExt;
        status.signal()
    };
    #[cfg(not(unix))]
    let signal = None;
    (status.code(), signal)
}

impl OcuProcessHandle {
    fn pid_u32(&self) -> Option<u32> {
        match self {
            #[cfg(not(windows))]
            Self::TokioChild { pid, .. } => Some(*pid),
            #[cfg(windows)]
            Self::TokioChild(child) => child.id(),
            #[cfg(windows)]
            Self::ActiveUser { process, .. } => process.pid(),
        }
    }

    fn try_wait_exit(&mut self) -> Option<i32> {
        self.try_wait_exit_status().and_then(|(code, _)| code)
    }

    fn try_wait_exit_status(&mut self) -> Option<(Option<i32>, Option<i32>)> {
        match self {
            #[cfg(not(windows))]
            Self::TokioChild { child, .. } => child
                .try_wait()
                .ok()
                .flatten()
                .map(exit_status_parts),
            #[cfg(windows)]
            Self::TokioChild(child) => child
                .try_wait()
                .ok()
                .flatten()
                .map(exit_status_parts),
            #[cfg(windows)]
            Self::ActiveUser { process, .. } => process.try_wait_exit().map(|code| (Some(code), None)),
        }
    }

    async fn wait_exit_bounded(
        &mut self,
        timeout: Duration,
    ) -> Result<(Option<i32>, Option<i32>), ()> {
        match self {
            #[cfg(not(windows))]
            Self::TokioChild { child, .. } => {
                match tokio::time::timeout(timeout, child.wait()).await {
                    Ok(Ok(status)) => Ok(exit_status_parts(status)),
                    _ => Err(()),
                }
            }
            #[cfg(windows)]
            Self::TokioChild(child) => {
                match tokio::time::timeout(timeout, child.wait()).await {
                    Ok(Ok(status)) => Ok(exit_status_parts(status)),
                    _ => Err(()),
                }
            }
            #[cfg(windows)]
            Self::ActiveUser { process, .. } => {
                let proc_arc = Arc::clone(process);
                let timeout_ms = timeout.as_millis().clamp(1, u32::MAX as u128) as u32;
                match tokio::task::spawn_blocking(move || proc_arc.wait_exit_timeout(timeout_ms))
                    .await
                {
                    Ok(Some(code)) => Ok((Some(code), None)),
                    _ => Err(()),
                }
            }
        }
    }

    fn is_alive(&mut self) -> bool {
        self.try_wait_exit_status().is_none()
    }

    fn kill(&mut self) {
        match self {
            #[cfg(not(windows))]
            Self::TokioChild { child, pid } => {
                kill_unix_process_group(*pid);
                let _ = child.start_kill();
                let _ = child.try_wait();
            }
            #[cfg(windows)]
            Self::TokioChild(child) => {
                let _ = child.start_kill();
                let _ = child.try_wait();
            }
            #[cfg(windows)]
            Self::ActiveUser { process, ctl } => {
                drop(ctl.take());
                process.terminate();
            }
        }
    }
}

impl Drop for OcuProcessHandle {
    fn drop(&mut self) {
        self.kill();
    }
}

#[cfg(any(target_os = "macos", test))]
pub const INTERNAL_SPAWN_DISCLAIMED_FLAG: &str = "--internal-spawn-disclaimed";

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
pub(crate) fn is_macos_aidesk_ocu_binary(binary: &Path) -> bool {
    let Some(contents_dir) = binary.parent() else {
        return false;
    };
    if contents_dir.file_name().and_then(|n| n.to_str()) != Some("MacOS") {
        return false;
    }
    let Some(app_bundle) = contents_dir.parent().and_then(|p| p.parent()) else {
        return false;
    };
    let app_name = app_bundle.file_name().and_then(|n| n.to_str());
    let file_name = binary.file_name().and_then(|n| n.to_str());
    app_name == Some(MACOS_AIDESK_APP_NAME) && file_name == Some(MACOS_AIDESK_EXECUTABLE)
}

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
fn is_macos_disclaimed_ocu_target(binary: &Path) -> bool {
    let Some(app_bundle) = binary.parent().and_then(|p| p.parent()).and_then(|p| p.parent()) else {
        return false;
    };
    let app_name = app_bundle.file_name().and_then(|n| n.to_str());
    let file_name = binary.file_name().and_then(|n| n.to_str());
    (app_name == Some(MACOS_AIDESK_APP_NAME) && file_name == Some(MACOS_AIDESK_EXECUTABLE))
        || (app_name == Some(MACOS_COMPUTER_USE_APP_NAME)
            && file_name == Some(MACOS_COMPUTER_USE_EXECUTABLE))
}

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
fn is_macos_disclaimed_browser_target(binary: &Path) -> bool {
    find_trusted_macos_browser_spec(binary).is_some()
}

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
fn is_macos_disclaimed_target(binary: &Path) -> bool {
    is_macos_disclaimed_ocu_target(binary) || is_macos_disclaimed_browser_target(binary)
}

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
pub fn validate_disclaimed_macos_spawn_args_with<FVerify>(
    args: &[String],
    verify_binary: FVerify,
) -> Result<(PathBuf, Vec<String>), String>
where
    FVerify: Fn(&Path) -> Option<PathBuf>,
{
    let Some(raw_bin) = args.first() else {
        return Err("missing_target_binary".to_string());
    };
    if raw_bin.trim().is_empty() || raw_bin.contains('\0') {
        return Err("invalid_target_binary".to_string());
    }
    let bin_path = Path::new(raw_bin);
    if !bin_path.is_absolute() {
        return Err("relative_target_binary_rejected".to_string());
    }
    let verified = verify_binary(bin_path)
        .ok_or_else(|| "unverified_target_binary".to_string())?;
    if !verified.is_absolute() {
        return Err("unverified_target_binary".to_string());
    }
    let mut forwarded = Vec::with_capacity(args.len().saturating_sub(1));
    for arg in &args[1..] {
        if arg.contains('\0') {
            return Err("invalid_target_arg".to_string());
        }
        forwarded.push(arg.clone());
    }
    Ok((verified, forwarded))
}

#[cfg(unix)]
#[allow(dead_code)]
fn unix_mode_allows_exec(
    mode: u32,
    file_uid: u32,
    file_gid: u32,
    caller_uid: u32,
    caller_gid: u32,
) -> bool {
    if caller_uid == 0 {
        return mode & 0o111 != 0;
    }
    if file_uid == caller_uid {
        mode & 0o100 != 0
    } else if file_gid == caller_gid {
        mode & 0o010 != 0
    } else {
        mode & 0o001 != 0
    }
}

#[cfg(unix)]
#[allow(dead_code)]
fn is_path_executable_by_unix_user_with<FMeta>(
    path: &Path,
    uid: u32,
    gid: u32,
    mut meta_fn: FMeta,
) -> bool
where
    FMeta: FnMut(&Path) -> Option<(bool, bool, u32, u32, u32)>,
{
    use std::path::Component;
    if !path.is_absolute() {
        return false;
    }
    let components: Vec<Component<'_>> = path.components().collect();
    if components.len() < 2 {
        return false;
    }
    let mut cur = PathBuf::new();
    for (idx, comp) in components.iter().enumerate() {
        cur.push(comp.as_os_str());
        let Some((is_dir, is_file, mode, m_uid, m_gid)) = meta_fn(&cur) else {
            return false;
        };
        let is_last = idx + 1 == components.len();
        if is_last {
            if !is_file || !unix_mode_allows_exec(mode, m_uid, m_gid, uid, gid) {
                return false;
            }
        } else if !is_dir || !unix_mode_allows_exec(mode, m_uid, m_gid, uid, gid) {
            return false;
        }
    }
    true
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
enum MacosOcuSpawnTarget {
    RootAqua {
        uid: u32,
        name: String,
        home: String,
        temp_dir: String,
    },
    NonRootCurrentUser,
}

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
fn build_macos_disclaimed_spawn_command_spec(
    target: &MacosOcuSpawnTarget,
    binary: &Path,
    child_args: &[String],
    trampoline_exe: Option<&Path>,
) -> (PathBuf, Vec<String>) {
    let binary_str = binary.to_string_lossy().into_owned();
    match target {
        MacosOcuSpawnTarget::RootAqua {
            uid,
            name,
            home,
            temp_dir,
        } => {
            let mut args = vec![
                "asuser".to_string(),
                uid.to_string(),
                "/usr/bin/sudo".to_string(),
                "-n".to_string(),
                "-u".to_string(),
                name.clone(),
                "/usr/bin/env".to_string(),
                format!("HOME={home}"),
                format!("TMPDIR={temp_dir}"),
                "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin".to_string(),
            ];
            if let Some(trampoline) = trampoline_exe {
                args.push(trampoline.to_string_lossy().into_owned());
                args.push(INTERNAL_SPAWN_DISCLAIMED_FLAG.to_string());
            }
            args.push(binary_str);
            args.extend(child_args.iter().cloned());
            (PathBuf::from("/bin/launchctl"), args)
        }
        MacosOcuSpawnTarget::NonRootCurrentUser => {
            if let Some(trampoline) = trampoline_exe {
                let mut args = Vec::with_capacity(2 + child_args.len());
                args.push(INTERNAL_SPAWN_DISCLAIMED_FLAG.to_string());
                args.push(binary_str);
                args.extend(child_args.iter().cloned());
                (trampoline.to_path_buf(), args)
            } else {
                (binary.to_path_buf(), child_args.to_vec())
            }
        }
    }
}

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
fn build_macos_ocu_spawn_command_spec(
    target: &MacosOcuSpawnTarget,
    binary: &Path,
    trampoline_exe: Option<&Path>,
) -> (PathBuf, Vec<String>) {
    build_macos_disclaimed_spawn_command_spec(
        target,
        binary,
        &["mcp".to_string()],
        trampoline_exe,
    )
}

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
fn build_macos_browser_spawn_command_spec(
    target: &MacosOcuSpawnTarget,
    binary: &Path,
    launch_args: &[String],
    trampoline_exe: Option<&Path>,
) -> (PathBuf, Vec<String>) {
    build_macos_disclaimed_spawn_command_spec(target, binary, launch_args, trampoline_exe)
}

#[cfg(target_os = "macos")]
fn resolve_accessible_disclaimed_trampoline(
    binary: &Path,
    target: &MacosOcuSpawnTarget,
) -> Option<PathBuf> {
    use std::os::unix::fs::MetadataExt;
    if cfg!(test) || !is_macos_disclaimed_target(binary) {
        return None;
    }
    let exe = std::env::current_exe().ok()?;
    let canon_exe = std::fs::canonicalize(&exe).ok()?;
    match target {
        MacosOcuSpawnTarget::RootAqua { uid, .. } => {
            let gid = unsafe {
                let pwd = libc::getpwuid(*uid as libc::uid_t);
                if pwd.is_null() {
                    return None;
                }
                (*pwd).pw_gid as u32
            };
            is_path_executable_by_unix_user_with(&canon_exe, *uid, gid, |p| {
                std::fs::metadata(p)
                    .ok()
                    .map(|m| (m.is_dir(), m.is_file(), m.mode(), m.uid(), m.gid()))
            })
            .then_some(canon_exe)
        }
        MacosOcuSpawnTarget::NonRootCurrentUser => {
            is_executable_file(&canon_exe).then_some(canon_exe)
        }
    }
}

#[cfg(target_os = "macos")]
static DISCLAIMED_CHILD_PID: std::sync::atomic::AtomicI32 =
    std::sync::atomic::AtomicI32::new(0);

#[cfg(target_os = "macos")]
extern "C" fn forward_disclaimed_signal(sig: libc::c_int) {
    let pid = DISCLAIMED_CHILD_PID.load(std::sync::atomic::Ordering::Acquire);
    if pid > 0 {
        unsafe {
            libc::kill(pid as libc::pid_t, sig);
        }
    }
}

#[cfg(target_os = "macos")]
fn spawn_disclaimed_child_and_wait(verified_binary: &Path, forwarded_args: &[String]) -> i32 {
    use std::ffi::CString;
    use std::sync::atomic::Ordering;

    extern "C" {
        fn _NSGetEnviron() -> *mut *mut *mut libc::c_char;
    }

    struct SpawnAttrGuard {
        attr: libc::posix_spawnattr_t,
        initialized: bool,
    }
    impl Drop for SpawnAttrGuard {
        fn drop(&mut self) {
            if self.initialized {
                unsafe {
                    libc::posix_spawnattr_destroy(&mut self.attr);
                }
            }
        }
    }

    struct SigActionGuard {
        saved: Vec<(libc::c_int, libc::sigaction)>,
    }
    impl Drop for SigActionGuard {
        fn drop(&mut self) {
            DISCLAIMED_CHILD_PID.store(0, Ordering::Release);
            unsafe {
                for (sig, prev) in &self.saved {
                    libc::sigaction(*sig, prev, std::ptr::null_mut());
                }
            }
        }
    }

    let Ok(c_bin) = CString::new(verified_binary.as_os_str().to_string_lossy().as_bytes()) else {
        eprintln!("imcodes-edge: invalid binary path for disclaimed spawn");
        return 2;
    };
    let mut c_args = Vec::with_capacity(1 + forwarded_args.len());
    c_args.push(c_bin.clone());
    for arg in forwarded_args {
        let Ok(c_arg) = CString::new(arg.as_bytes()) else {
            eprintln!("imcodes-edge: invalid arg for disclaimed spawn");
            return 2;
        };
        c_args.push(c_arg);
    }
    let mut argv_ptrs: Vec<*mut libc::c_char> =
        c_args.iter().map(|s| s.as_ptr() as *mut libc::c_char).collect();
    argv_ptrs.push(std::ptr::null_mut());

    unsafe {
        let mut attr_guard = SpawnAttrGuard {
            attr: std::mem::zeroed(),
            initialized: false,
        };
        let init_rc = libc::posix_spawnattr_init(&mut attr_guard.attr);
        if init_rc != 0 {
            eprintln!("imcodes-edge: posix_spawnattr_init failed: errno={init_rc}");
            return 1;
        }
        attr_guard.initialized = true;

        let sym = libc::dlsym(
            libc::RTLD_DEFAULT,
            b"responsibility_spawnattrs_setdisclaim\0"
                .as_ptr()
                .cast::<libc::c_char>(),
        );
        if !sym.is_null() {
            type SetDisclaimFn =
                unsafe extern "C" fn(*mut libc::posix_spawnattr_t, libc::c_int) -> libc::c_int;
            let setdisclaim: SetDisclaimFn = std::mem::transmute(sym);
            let disclaim_rc = setdisclaim(&mut attr_guard.attr, 1);
            if disclaim_rc != 0 {
                eprintln!(
                    "imcodes-edge: responsibility_spawnattrs_setdisclaim failed: errno={disclaim_rc}"
                );
            }
        }

        let mut block_set: libc::sigset_t = std::mem::zeroed();
        let mut old_set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut block_set);
        for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            libc::sigaddset(&mut block_set, sig);
        }
        let mask_rc = libc::pthread_sigmask(libc::SIG_BLOCK, &block_set, &mut old_set);
        if mask_rc != 0 {
            eprintln!("imcodes-edge: pthread_sigmask(SIG_BLOCK) failed: errno={mask_rc}");
            return 1;
        }

        // Restore the pre-block signal mask AND default signal disposition for
        // SIGTERM/SIGINT/SIGHUP so a daemon parent inheriting SIG_IGN never leaves
        // disclaimed children ignoring forwarded termination signals.
        let mut spawn_flags: libc::c_short = 0;
        let getflags_rc = libc::posix_spawnattr_getflags(&attr_guard.attr, &mut spawn_flags);
        if getflags_rc != 0 {
            let _ = libc::pthread_sigmask(libc::SIG_SETMASK, &old_set, std::ptr::null_mut());
            eprintln!("imcodes-edge: posix_spawnattr_getflags failed: errno={getflags_rc}");
            return 1;
        }
        let setflags_rc = libc::posix_spawnattr_setflags(
            &mut attr_guard.attr,
            spawn_flags
                | (libc::POSIX_SPAWN_SETSIGMASK as libc::c_short)
                | (libc::POSIX_SPAWN_SETSIGDEF as libc::c_short),
        );
        if setflags_rc != 0 {
            let _ = libc::pthread_sigmask(libc::SIG_SETMASK, &old_set, std::ptr::null_mut());
            eprintln!(
                "imcodes-edge: posix_spawnattr_setflags(POSIX_SPAWN_SETSIGMASK|POSIX_SPAWN_SETSIGDEF) failed: errno={setflags_rc}"
            );
            return 1;
        }
        let setsigmask_rc = libc::posix_spawnattr_setsigmask(&mut attr_guard.attr, &old_set);
        if setsigmask_rc != 0 {
            let _ = libc::pthread_sigmask(libc::SIG_SETMASK, &old_set, std::ptr::null_mut());
            eprintln!("imcodes-edge: posix_spawnattr_setsigmask failed: errno={setsigmask_rc}");
            return 1;
        }
        let setsigdef_rc = libc::posix_spawnattr_setsigdefault(&mut attr_guard.attr, &block_set);
        if setsigdef_rc != 0 {
            let _ = libc::pthread_sigmask(libc::SIG_SETMASK, &old_set, std::ptr::null_mut());
            eprintln!("imcodes-edge: posix_spawnattr_setsigdefault failed: errno={setsigdef_rc}");
            return 1;
        }

        let envp: *const *mut libc::c_char = (*_NSGetEnviron()) as *const *mut libc::c_char;
        let mut child_pid: libc::pid_t = 0;
        let spawn_rc = libc::posix_spawn(
            &mut child_pid,
            c_bin.as_ptr(),
            std::ptr::null(),
            &attr_guard.attr,
            argv_ptrs.as_ptr(),
            envp,
        );
        if spawn_rc != 0 || child_pid <= 0 {
            let _ = libc::pthread_sigmask(libc::SIG_SETMASK, &old_set, std::ptr::null_mut());
            eprintln!("imcodes-edge: posix_spawn failed: errno={spawn_rc}");
            return 127;
        }

        DISCLAIMED_CHILD_PID.store(child_pid as i32, Ordering::Release);
        let mut sa: libc::sigaction = std::mem::zeroed();
        sa.sa_sigaction = forward_disclaimed_signal as usize;
        libc::sigemptyset(&mut sa.sa_mask);
        sa.sa_flags = libc::SA_RESTART;
        let mut sig_guard = SigActionGuard {
            saved: Vec::with_capacity(3),
        };
        for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            let mut prev: libc::sigaction = std::mem::zeroed();
            if libc::sigaction(sig, &sa, &mut prev) == 0 {
                sig_guard.saved.push((sig, prev));
            }
        }
        let unmask_rc = libc::pthread_sigmask(libc::SIG_SETMASK, &old_set, std::ptr::null_mut());
        if unmask_rc != 0 {
            eprintln!("imcodes-edge: pthread_sigmask(SIG_SETMASK) failed: errno={unmask_rc}");
        }

        let exit_code = loop {
            let mut status: libc::c_int = 0;
            let waited = libc::waitpid(child_pid, &mut status, 0);
            if waited == -1 {
                let err = std::io::Error::last_os_error();
                if err.raw_os_error() == Some(libc::EINTR) {
                    continue;
                }
                break 1;
            }
            if libc::WIFEXITED(status) {
                break libc::WEXITSTATUS(status);
            }
            if libc::WIFSIGNALED(status) {
                break 128 + libc::WTERMSIG(status);
            }
            break 1;
        };
        drop(sig_guard);
        exit_code
    }
}

#[cfg(target_os = "macos")]
pub fn run_disclaimed_macos_spawn_cli(args: &[String]) -> i32 {
    let darwin_release = current_darwin_release();
    match validate_disclaimed_macos_spawn_args_with(args, |bin| {
        verify_macos_candidate(bin, darwin_release.as_deref())
    }) {
        Ok((verified_bin, forwarded_args)) => {
            spawn_disclaimed_child_and_wait(&verified_bin, &forwarded_args)
        }
        Err(err) => {
            eprintln!("imcodes-edge: disclaimed spawn rejected: {err}");
            2
        }
    }
}

static OCU_CLIENT_SEQ: AtomicU64 = AtomicU64::new(1);

fn spawn_ocu_stderr_drain<R>(
    reader: R,
    state_dir: Option<PathBuf>,
    owner_key: String,
    client_id: String,
) -> tokio::task::JoinHandle<()>
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    let owner_diag: String = owner_key.chars().take(64).collect();
    crate::remote_desktop::spawn_bounded_diag_pipe_drain(
        reader,
        state_dir,
        crate::remote_desktop::DiagPipeTarget::ComputerUse,
        "stderr",
        json!({
            "ownerKey": owner_diag,
            "clientId": client_id,
        }),
    )
}

struct OcuMcpClient {
    client_id: String,
    started_at: Instant,
    binary: PathBuf,
    owner_key: String,
    state_dir: Option<PathBuf>,
    #[cfg(target_os = "linux")]
    linux_uid: Option<u32>,
    #[cfg(target_os = "linux")]
    linux_a11y_bus_epoch: u64,
    process: OcuProcessHandle,
    stdin: Option<OcuStdin>,
    line_rx: mpsc::UnboundedReceiver<String>,
    next_id: u64,
    reader_task: Option<tokio::task::JoinHandle<()>>,
    stderr_task: Option<tokio::task::JoinHandle<()>>,
    exit_logged: bool,
}

impl Drop for OcuMcpClient {
    fn drop(&mut self) {
        if let Some(handle) = self.reader_task.take() {
            handle.abort();
        }
        drop(self.stdin.take());
        if !self.exit_logged {
            let pid = self.process.pid_u32();
            let uptime_ms = self.started_at.elapsed().as_millis().min(u64::MAX as u128) as u64;
            let pre_exit = self.process.try_wait_exit_status();
            let forced_kill = pre_exit.is_none();
            let (exit_code, signal, wait_timed_out) = match pre_exit {
                Some((code, sig)) => (code, sig, false),
                None => {
                    self.process.kill();
                    let mut reaped = None;
                    for _ in 0..10 {
                        if let Some(st) = self.process.try_wait_exit_status() {
                            reaped = Some(st);
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    match reaped {
                        Some((code, sig)) => (code, sig, false),
                        None => (None, None, true),
                    }
                }
            };
            if let Some(dir) = self.state_dir.as_deref() {
                let owner_diag: String = self.owner_key.chars().take(64).collect();
                crate::remote_desktop::append_computer_use_diagnostic_event(
                    dir,
                    "ocu_helper_exit",
                    json!({
                        "clientId": self.client_id,
                        "ownerKey": owner_diag,
                        "pid": pid,
                        "closeReason": "dropped",
                        "exitCode": exit_code,
                        "signal": signal,
                        "forcedKill": forced_kill,
                        "waitTimedOut": wait_timed_out,
                        "uptimeMs": uptime_ms,
                    }),
                );
            }
            self.exit_logged = true;
        }
        if let Some(handle) = self.stderr_task.take() {
            handle.abort();
        }
    }
}

impl OcuMcpClient {
    #[cfg_attr(target_os = "linux", allow(dead_code))]
    #[cfg_attr(not(test), allow(dead_code))]
    async fn start(
        binary: PathBuf,
        owner_key: String,
        bound_user: Option<&str>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Self, String> {
        Self::start_with_state_dir(binary, owner_key, bound_user, deadline, cancel_rx, None).await
    }

    #[cfg_attr(target_os = "linux", allow(dead_code))]
    async fn start_with_state_dir(
        binary: PathBuf,
        owner_key: String,
        bound_user: Option<&str>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
        state_dir: Option<PathBuf>,
    ) -> Result<Self, String> {
        Self::start_inner(
            binary,
            owner_key,
            bound_user,
            #[cfg(target_os = "linux")]
            None,
            deadline,
            cancel_rx,
            false,
            state_dir,
        )
        .await
    }

    #[cfg(target_os = "linux")]
    #[allow(dead_code)]
    async fn start_with_linux_context(
        binary: PathBuf,
        owner_key: String,
        bound_user: Option<&str>,
        pre_resolved_linux_ctx: Option<LinuxDesktopContext>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
        allow_headless_linux_test: bool,
    ) -> Result<Self, String> {
        Self::start_with_linux_context_and_state_dir(
            binary,
            owner_key,
            bound_user,
            pre_resolved_linux_ctx,
            deadline,
            cancel_rx,
            allow_headless_linux_test,
            None,
        )
        .await
    }

    #[cfg(target_os = "linux")]
    async fn start_with_linux_context_and_state_dir(
        binary: PathBuf,
        owner_key: String,
        bound_user: Option<&str>,
        pre_resolved_linux_ctx: Option<LinuxDesktopContext>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
        allow_headless_linux_test: bool,
        state_dir: Option<PathBuf>,
    ) -> Result<Self, String> {
        Self::start_inner(
            binary,
            owner_key,
            bound_user,
            pre_resolved_linux_ctx,
            deadline,
            cancel_rx,
            allow_headless_linux_test,
            state_dir,
        )
        .await
    }

    #[cfg(test)]
    async fn start_for_test_allow_headless_linux(
        binary: PathBuf,
        owner_key: String,
        bound_user: Option<&str>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Self, String> {
        Self::start_inner(
            binary,
            owner_key,
            bound_user,
            #[cfg(target_os = "linux")]
            None,
            deadline,
            cancel_rx,
            true,
            None,
        )
        .await
    }

    async fn start_inner(
        binary: PathBuf,
        owner_key: String,
        bound_user: Option<&str>,
        #[cfg(target_os = "linux")] pre_resolved_linux_ctx: Option<LinuxDesktopContext>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
        allow_headless_linux_test: bool,
        state_dir: Option<PathBuf>,
    ) -> Result<Self, String> {
        let client_id = format!("ocu_{}", OCU_CLIENT_SEQ.fetch_add(1, Ordering::Relaxed));
        let owner_diag: String = owner_key.chars().take(64).collect();
        let bin_name = binary
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("open-computer-use")
            .to_string();
        if let Some(dir) = state_dir.as_deref() {
            crate::remote_desktop::append_computer_use_diagnostic_event(
                dir,
                "ocu_helper_spawn_start",
                json!({
                    "clientId": client_id,
                    "ownerKey": owner_diag,
                    "binary": bin_name,
                }),
            );
        }
        let mut client = match Self::spawn(
            client_id.clone(),
            binary,
            owner_key.clone(),
            bound_user,
            #[cfg(target_os = "linux")]
            pre_resolved_linux_ctx,
            deadline,
            cancel_rx,
            allow_headless_linux_test,
            state_dir.clone(),
        )
        .await
        {
            Ok(c) => c,
            Err(e) => {
                if let Some(dir) = state_dir.as_deref() {
                    crate::remote_desktop::append_computer_use_diagnostic_event(
                        dir,
                        "ocu_helper_spawn_failed",
                        json!({
                            "clientId": client_id,
                            "ownerKey": owner_diag,
                            "binary": bin_name,
                            "error": e,
                        }),
                    );
                }
                return Err(e);
            }
        };
        let init_res = tokio::select! {
            _ = wait_cancel_changed(cancel_rx) => Err("authority_revoked".to_string()),
            res = client.request(
                "initialize",
                json!({
                    "protocolVersion": "2025-03-26",
                    "capabilities": {},
                    "clientInfo": {
                        "name": "imcodes-controlled-node",
                        "version": crate::config::DAEMON_VERSION
                    }
                }),
                deadline,
            ) => res,
        };
        if let Err(e) = init_res {
            if let Some(dir) = state_dir.as_deref() {
                crate::remote_desktop::append_computer_use_diagnostic_event(
                    dir,
                    "ocu_helper_init_failed",
                    json!({
                        "clientId": client.client_id,
                        "ownerKey": owner_diag,
                        "pid": client.process.pid_u32(),
                        "exitCode": client.process.try_wait_exit(),
                        "error": e,
                    }),
                );
            }
            client.close_with_reason("init_failed").await;
            return Err(e);
        }
        if let Some(dir) = state_dir.as_deref() {
            crate::remote_desktop::append_computer_use_diagnostic_event(
                dir,
                "ocu_helper_initialized",
                json!({
                    "clientId": client.client_id,
                    "ownerKey": owner_diag,
                    "pid": client.process.pid_u32(),
                }),
            );
        }
        client
            .notify(
                json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
                deadline,
            )
            .await;
        Ok(client)
    }

    async fn spawn(
        client_id: String,
        binary: PathBuf,
        owner_key: String,
        #[cfg_attr(not(target_os = "linux"), allow(unused_variables))] bound_user: Option<&str>,
        #[cfg(target_os = "linux")] pre_resolved_linux_ctx: Option<LinuxDesktopContext>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
        #[cfg_attr(not(all(target_os = "linux", test)), allow(unused_variables))]
        allow_headless_linux_test: bool,
        state_dir: Option<PathBuf>,
    ) -> Result<Self, String> {
        let started_at = Instant::now();
        #[cfg(windows)]
        {
            use crate::remote_desktop::windows_session;

            if windows_session::is_service_process() {
                let args = vec!["mcp".to_string()];
                let spawned = tokio::select! {
                    _ = wait_cancel_changed(cancel_rx) => {
                        return Err("authority_revoked".to_string());
                    }
                    res = tokio::time::timeout_at(
                        tokio::time::Instant::from_std(deadline),
                        windows_session::spawn_piped_in_active_user_session(
                            &binary,
                            &args,
                            None,
                            None,
                            true,
                            true,
                            &[("OPEN_COMPUTER_USE_WINDOWS_ALLOW_UIA_TEXT_FALLBACK", "1")],
                            deadline,
                        ),
                    ) => match res {
                        Ok(inner) => inner?,
                        Err(_) => return Err("open_computer_use_mcp_timeout:spawn".to_string()),
                    },
                };
                let (line_tx, line_rx) = mpsc::unbounded_channel();
                let stdout_pipe = spawned.stdout;
                let reader_task = tokio::spawn(async move {
                    let mut lines = AsyncBufReader::new(stdout_pipe).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        let trimmed = line.trim().to_string();
                        if !trimmed.is_empty() && line_tx.send(trimmed).is_err() {
                            break;
                        }
                    }
                });
                let stderr_task = Some(spawn_ocu_stderr_drain(
                    spawned.stderr,
                    state_dir.clone(),
                    owner_key.clone(),
                    client_id.clone(),
                ));
                let stdin_pipe = spawned
                    .stdin
                    .ok_or_else(|| "open_computer_use_mcp_stdin_missing".to_string())?;
                return Ok(Self {
                    client_id,
                    started_at,
                    binary,
                    owner_key,
                    state_dir,
                    process: OcuProcessHandle::ActiveUser {
                        process: Arc::new(spawned.process),
                        ctl: Some(spawned.ctl),
                    },
                    stdin: Some(OcuStdin::ActiveUserPipe(stdin_pipe)),
                    line_rx,
                    next_id: 1,
                    reader_task: Some(reader_task),
                    stderr_task,
                    exit_logged: false,
                });
            }

            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let mut cmd = tokio::process::Command::new(&binary);
            cmd.arg("mcp")
                .env("OPEN_COMPUTER_USE_WINDOWS_ALLOW_UIA_TEXT_FALLBACK", "1")
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            let mut child = cmd
                .spawn()
                .map_err(|e| format!("open_computer_use_spawn_failed:{e}"))?;
            let stdin = child
                .stdin
                .take()
                .ok_or_else(|| "open_computer_use_mcp_stdin_missing".to_string())?;
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| "open_computer_use_mcp_stdout_missing".to_string())?;
            let stderr_task = child.stderr.take().map(|pipe| {
                spawn_ocu_stderr_drain(
                    pipe,
                    state_dir.clone(),
                    owner_key.clone(),
                    client_id.clone(),
                )
            });
            let (line_tx, line_rx) = mpsc::unbounded_channel();
            let reader_task = tokio::spawn(async move {
                let mut lines = AsyncBufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let trimmed = line.trim().to_string();
                    if !trimmed.is_empty() && line_tx.send(trimmed).is_err() {
                        break;
                    }
                }
            });
            return Ok(Self {
                client_id,
                started_at,
                binary,
                owner_key,
                state_dir,
                process: OcuProcessHandle::TokioChild(child),
                stdin: Some(OcuStdin::Tokio(stdin)),
                line_rx,
                next_id: 1,
                reader_task: Some(reader_task),
                stderr_task,
                exit_logged: false,
            });
        }

        #[cfg(not(windows))]
        {
            let _ = cancel_rx;
            #[cfg(target_os = "linux")]
            let (mut cmd, spawned_linux_uid) = {
                if !binary.is_absolute() {
                    return Err("open_computer_use_helper_unavailable".to_string());
                }
                let ctx = match pre_resolved_linux_ctx {
                    Some(c) => c,
                    None => resolve_linux_ocu_spawn_context(bound_user, allow_headless_linux_test)
                        .await
                        .map_err(str::to_string)?,
                };
                let mut c = tokio::process::Command::new(&binary);
                c.arg("mcp").env_clear();
                for (k, v) in &ctx.env {
                    c.env(k, v);
                }
                if let Some(ref u) = ctx.user {
                    if Path::new(&u.home).is_dir() {
                        c.current_dir(&u.home);
                    }
                }
                let drop_user = ctx.user.as_ref().map(|u| (u.uid, u.gid));
                let linux_uid = drop_user.map(|(uid, _)| uid);
                apply_unix_pgid_and_drop(&mut c, drop_user);
                (c, linux_uid)
            };

            #[cfg(target_os = "macos")]
            let mut cmd = {
                let target = match resolve_macos_execution_identity().await.map_err(ToString::to_string)? {
                    MacosExecutionIdentity::RootAqua(aqua) => MacosOcuSpawnTarget::RootAqua {
                        uid: aqua.uid,
                        name: aqua.name,
                        home: aqua.home,
                        temp_dir: aqua.temp_dir,
                    },
                    MacosExecutionIdentity::NonRootCurrentUser => {
                        MacosOcuSpawnTarget::NonRootCurrentUser
                    }
                };
                if is_macos_aidesk_ocu_binary(&binary) {
                    let reclaim_uid = match &target {
                        MacosOcuSpawnTarget::RootAqua { uid, .. } => *uid,
                        MacosOcuSpawnTarget::NonRootCurrentUser => unsafe { libc::geteuid() as u32 },
                    };
                    let _ = tokio::time::timeout_at(
                        tokio::time::Instant::from_std(deadline),
                        crate::macos_aidesk_refresh::reclaim_legacy_ocu_app_agent_if_needed(
                            reclaim_uid,
                        ),
                    )
                    .await;
                }
                let trampoline = resolve_accessible_disclaimed_trampoline(&binary, &target);
                let (prog, prog_args) =
                    build_macos_ocu_spawn_command_spec(&target, &binary, trampoline.as_deref());
                let mut c = tokio::process::Command::new(prog);
                c.args(prog_args);
                apply_unix_pgid_and_drop(&mut c, None);
                c
            };

            #[cfg(not(any(target_os = "linux", target_os = "macos")))]
            let mut cmd = {
                let _ = deadline;
                let mut c = tokio::process::Command::new(&binary);
                c.arg("mcp");
                apply_unix_pgid_and_drop(&mut c, None);
                c
            };

            let _ = deadline;
            cmd.stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            let mut child = cmd
                .spawn()
                .map_err(|e| format!("open_computer_use_spawn_failed:{e}"))?;
            let pid = child.id().unwrap_or(0);
            let stdin = child
                .stdin
                .take()
                .ok_or_else(|| "open_computer_use_mcp_stdin_missing".to_string())?;
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| "open_computer_use_mcp_stdout_missing".to_string())?;
            let stderr_task = child.stderr.take().map(|pipe| {
                spawn_ocu_stderr_drain(
                    pipe,
                    state_dir.clone(),
                    owner_key.clone(),
                    client_id.clone(),
                )
            });
            let (line_tx, line_rx) = mpsc::unbounded_channel();
            let reader_task = tokio::spawn(async move {
                let mut lines = AsyncBufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let trimmed = line.trim().to_string();
                    if !trimmed.is_empty() && line_tx.send(trimmed).is_err() {
                        break;
                    }
                }
            });
            Ok(Self {
                client_id,
                started_at,
                binary,
                owner_key,
                state_dir,
                #[cfg(target_os = "linux")]
                linux_uid: spawned_linux_uid,
                #[cfg(target_os = "linux")]
                linux_a11y_bus_epoch: 0,
                process: OcuProcessHandle::TokioChild { child, pid },
                stdin: Some(OcuStdin::Tokio(stdin)),
                line_rx,
                next_id: 1,
                reader_task: Some(reader_task),
                stderr_task,
                exit_logged: false,
            })
        }
    }

    async fn write_line(&mut self, value: &Value, deadline: Instant) -> Result<(), String> {
        let mut line = value.to_string();
        line.push('\n');
        let write_deadline = tokio::time::Instant::from_std(deadline);
        let Some(stdin) = self.stdin.as_mut() else {
            return Err("open_computer_use_mcp_not_running".to_string());
        };
        match stdin {
            OcuStdin::Tokio(s) => {
                tokio::time::timeout_at(write_deadline, async {
                    s.write_all(line.as_bytes()).await?;
                    s.flush().await
                })
                .await
                .map_err(|_| "open_computer_use_mcp_timeout:write".to_string())?
                .map_err(|_| "open_computer_use_mcp_not_running".to_string())?;
                Ok(())
            }
            #[cfg(windows)]
            OcuStdin::ActiveUserPipe(s) => {
                tokio::time::timeout_at(write_deadline, async {
                    s.write_all(line.as_bytes()).await?;
                    s.flush().await
                })
                .await
                .map_err(|_| "open_computer_use_mcp_timeout:write".to_string())?
                .map_err(|_| "open_computer_use_mcp_not_running".to_string())?;
                Ok(())
            }
        }
    }

    async fn notify(&mut self, value: Value, deadline: Instant) {
        let _ = self.write_line(&value, deadline).await;
    }

    async fn request(
        &mut self,
        method: &str,
        params: Value,
        deadline: Instant,
    ) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        self.write_line(&payload, deadline).await?;

        let tokio_deadline = tokio::time::Instant::from_std(deadline);
        loop {
            let line = tokio::time::timeout_at(tokio_deadline, self.line_rx.recv())
                .await
                .map_err(|_| format!("open_computer_use_mcp_timeout:{method}"))?;
            let Some(line) = line else {
                return Err("open_computer_use_mcp_exited".to_string());
            };
            let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if msg.get("id").and_then(|v| v.as_u64()) != Some(id) {
                continue;
            }
            if let Some(err) = msg.get("error") {
                let text = err
                    .get("message")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| err.to_string());
                return Err(text);
            }
            return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
        }
    }

    #[cfg_attr(target_os = "linux", allow(dead_code))]
    async fn close(&mut self) {
        self.close_with_reason("close").await;
    }

    async fn close_with_reason(&mut self, close_reason: &'static str) {
        if self.exit_logged {
            return;
        }
        let close_started = Instant::now();
        let pid = self.process.pid_u32();
        let uptime_ms = self.started_at.elapsed().as_millis().min(u64::MAX as u128) as u64;
        let already = self.process.try_wait_exit_status();
        let owner_diag: String = self.owner_key.chars().take(64).collect();
        if let Some(dir) = self.state_dir.as_deref() {
            crate::remote_desktop::append_computer_use_diagnostic_event(
                dir,
                "ocu_helper_close_requested",
                json!({
                    "clientId": self.client_id,
                    "ownerKey": owner_diag,
                    "pid": pid,
                    "closeReason": close_reason,
                    "uptimeMs": uptime_ms,
                    "alreadyExited": already.is_some(),
                }),
            );
        }
        // Close stdin first to give the helper an EOF opportunity to exit cleanly.
        drop(self.stdin.take());
        if let Some(handle) = self.reader_task.take() {
            handle.abort();
        }
        let (exit_code, signal, forced_kill, wait_timed_out) = match already {
            Some((code, sig)) => (code, sig, false, false),
            None => match self
                .process
                .wait_exit_bounded(Duration::from_millis(350))
                .await
            {
                Ok((code, sig)) => (code, sig, false, false),
                Err(()) => {
                    self.process.kill();
                    match self
                        .process
                        .wait_exit_bounded(Duration::from_millis(1000))
                        .await
                    {
                        Ok((code, sig)) => (code, sig, true, false),
                        Err(()) => (None, None, true, true),
                    }
                }
            },
        };
        if let Some(handle) = self.stderr_task.take() {
            let mut handle = handle;
            if tokio::time::timeout(Duration::from_millis(200), &mut handle)
                .await
                .is_err()
            {
                handle.abort();
            }
        }
        let close_duration_ms = close_started.elapsed().as_millis().min(u64::MAX as u128) as u64;
        if let Some(dir) = self.state_dir.as_deref() {
            crate::remote_desktop::append_computer_use_diagnostic_event(
                dir,
                "ocu_helper_exit",
                json!({
                    "clientId": self.client_id,
                    "ownerKey": owner_diag,
                    "pid": pid,
                    "closeReason": close_reason,
                    "exitCode": exit_code,
                    "signal": signal,
                    "forcedKill": forced_kill,
                    "waitTimedOut": wait_timed_out,
                    "closeDurationMs": close_duration_ms,
                    "uptimeMs": uptime_ms,
                }),
            );
        }
        self.exit_logged = true;
    }
}

fn forwarded_ocu_args(tool: &str, args: &Map<String, Value>) -> Map<String, Value> {
    let mut next = Map::new();
    for (k, v) in args {
        if matches!(
            k.as_str(),
            "includeImage"
                | "includeState"
                | "returnStateAfter"
                | "returnSnapshotAfter"
                | "imageFormat"
                | "imageQuality"
                | "imageMaxWidth"
                | "duration_ms"
                | "maxNodes"
                | "maxDepth"
        ) {
            continue;
        }
        next.insert(k.clone(), v.clone());
    }
    if tool == "get_app_state" || tool == "accessibility_tree" {
        if !next.contains_key("text_limit") {
            next.insert("text_limit".to_string(), json!(1_000));
        }
        next.insert(
            "max_tree_nodes".to_string(),
            json!(clamp_i64(
                args.get("maxNodes"),
                COMPUTER_USE_STATE_DEFAULT_MAX_NODES,
                1,
                COMPUTER_USE_STATE_MAX_NODES,
            )),
        );
        next.insert(
            "max_tree_depth".to_string(),
            json!(clamp_i64(
                args.get("maxDepth"),
                COMPUTER_USE_STATE_DEFAULT_MAX_DEPTH,
                1,
                COMPUTER_USE_STATE_MAX_DEPTH,
            )),
        );
    }
    if tool == "click" {
        if !next.contains_key("mouse_button") {
            if let Some(btn) = next.remove("button") {
                next.insert("mouse_button".to_string(), btn);
            }
        }
        if !next.contains_key("click_count") {
            if let Some(clicks) = next.remove("clicks") {
                next.insert("click_count".to_string(), clicks);
            }
        }
    }
    next
}

fn helper_tool_name(tool: &str) -> &str {
    if tool == "accessibility_tree" {
        "get_app_state"
    } else {
        tool
    }
}

fn is_no_app_state_error(raw: &Value) -> bool {
    if raw.get("isError").and_then(|v| v.as_bool()) != Some(true) {
        return false;
    }
    raw.get("content")
        .and_then(|v| v.as_array())
        .is_some_and(|arr| {
            arr.iter().any(|item| {
                item.get("type").and_then(|v| v.as_str()) == Some("text")
                    && item
                        .get("text")
                        .and_then(|v| v.as_str())
                        .is_some_and(|t| t.contains("No app state is available"))
            })
        })
}

fn bound_state_text(text: &str, args: &Map<String, Value>) -> (String, bool) {
    let max_nodes = clamp_i64(
        args.get("maxNodes"),
        COMPUTER_USE_STATE_DEFAULT_MAX_NODES,
        1,
        COMPUTER_USE_STATE_MAX_NODES,
    ) as usize;
    let lines: Vec<&str> = text.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
    let mut kept: Vec<&str> = Vec::new();
    let mut kept_nodes = 0usize;
    let mut kept_bytes = 0usize;
    let mut index = 0usize;
    while index < lines.len() {
        let line = lines[index];
        let is_node = !line.trim().is_empty();
        if is_node && kept_nodes >= max_nodes {
            break;
        }
        let next_bytes = line.len() + if kept.is_empty() { 0 } else { 1 };
        if kept_bytes + next_bytes > COMPUTER_USE_MAX_TEXT_BYTES.saturating_sub(64) {
            break;
        }
        kept.push(line);
        kept_bytes += next_bytes;
        if is_node {
            kept_nodes += 1;
        }
        index += 1;
    }
    if index >= lines.len() {
        return (text.to_string(), false);
    }
    let omitted = lines[index..]
        .iter()
        .filter(|line| !line.trim().is_empty())
        .count()
        .max(1);
    let bounded = kept.join("\n");
    let marker = format!("truncated: {omitted} nodes omitted");
    let out = if bounded.is_empty() {
        marker
    } else {
        format!("{bounded}\n{marker}")
    };
    (out, true)
}

#[cfg_attr(not(any(target_os = "macos", target_os = "windows", test)), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TranscodeAbortReason {
    TimedOut,
    Canceled,
    Failed,
}

#[cfg_attr(not(any(target_os = "macos", target_os = "windows", test)), allow(dead_code))]
async fn run_bounded_transcode_command(
    mut cmd: tokio::process::Command,
    stdin_bytes: Option<&[u8]>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<std::process::Output, TranscodeAbortReason> {
    #[cfg(all(test, target_os = "windows"))]
    let max_step = Duration::from_secs(20);
    #[cfg(not(all(test, target_os = "windows")))]
    let max_step = Duration::from_secs(10);
    let step_rem = remaining_until(deadline).min(max_step);
    if step_rem.is_zero() {
        return Err(TranscodeAbortReason::TimedOut);
    }
    cmd.stdin(if stdin_bytes.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);

    let mut child = cmd.spawn().map_err(|_| TranscodeAbortReason::Failed)?;
    let stdin_opt = child.stdin.take();
    let stdout_opt = child.stdout.take();
    let stderr_opt = child.stderr.take();

    let run_io = async {
        if let (Some(mut stdin), Some(bytes)) = (stdin_opt, stdin_bytes) {
            if stdin.write_all(bytes).await.is_err() || stdin.shutdown().await.is_err() {
                return Err(TranscodeAbortReason::Failed);
            }
        }
        let read_out = async {
            let mut buf = Vec::new();
            if let Some(mut out) = stdout_opt {
                let _ = out.read_to_end(&mut buf).await;
            }
            buf
        };
        let read_err = async {
            let mut buf = Vec::new();
            if let Some(mut err) = stderr_opt {
                let _ = err.read_to_end(&mut buf).await;
            }
            buf
        };
        let (status_res, stdout, stderr) = tokio::join!(child.wait(), read_out, read_err);
        let status = status_res.map_err(|_| TranscodeAbortReason::Failed)?;
        Ok(std::process::Output {
            status,
            stdout,
            stderr,
        })
    };

    tokio::select! {
        res = tokio::time::timeout(step_rem, run_io) => {
            match res {
                Ok(inner) => inner,
                Err(_) => {
                    let _ = child.kill().await;
                    Err(TranscodeAbortReason::TimedOut)
                }
            }
        }
        _ = wait_cancel_changed(cancel_rx) => {
            let _ = child.kill().await;
            Err(TranscodeAbortReason::Canceled)
        }
    }
}

enum DesktopCompressOutcome {
    Encoded { data: String, mime: String, truncated: bool },
    DroppedTruncated,
    UnsupportedKeepSmall,
}

#[cfg(any(target_os = "windows", test))]
fn windows_desktop_compress_ps_script() -> &'static str {
    r#"$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
$bytes = [Convert]::FromBase64String([string]$payload.data)
$srcStream = [System.IO.MemoryStream]::new($bytes)
$src = [System.Drawing.Image]::FromStream($srcStream)
$encodeAttempt = {
  param([string]$fmt, [int64]$q, [int]$mw)
  $scale = [Math]::Min(1.0, [double]$mw / [double]$src.Width)
  $w = [Math]::Max(1, [int][Math]::Round($src.Width * $scale))
  $h = [Math]::Max(1, [int][Math]::Round($src.Height * $scale))
  $bmp = [System.Drawing.Bitmap]::new($w, $h)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.DrawImage($src, 0, 0, $w, $h)
  $out = [System.IO.MemoryStream]::new()
  if ($fmt -eq 'png') {
    $m = 'image/png'
    $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
  } else {
    $m = 'image/jpeg'
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $encParams = [System.Drawing.Imaging.EncoderParameters]::new(1)
    $encParams.Param[0] = [System.Drawing.Imaging.EncoderParameter]::new([System.Drawing.Imaging.Encoder]::Quality, $q)
    $bmp.Save($out, $codec, $encParams)
  }
  $g.Dispose(); $bmp.Dispose()
  $b64 = [Convert]::ToBase64String($out.ToArray())
  $out.Dispose()
  return @{ data = $b64; mimeType = $m }
}
try {
  $attempts = if ([string]$payload.format -eq 'png') {
    @(
      @{ fmt = 'png'; q = [int64]$payload.quality; mw = [int]$payload.maxWidth },
      @{ fmt = 'jpeg'; q = [int64]45; mw = [Math]::Min([int]$payload.maxWidth, 1280) }
    )
  } else {
    @(
      @{ fmt = 'jpeg'; q = [int64]$payload.quality; mw = [int]$payload.maxWidth },
      @{ fmt = 'jpeg'; q = [Math]::Min([int64]$payload.quality, 40); mw = [Math]::Min([int]$payload.maxWidth, 960) }
    )
  }
  $usedFallback = $false
  foreach ($a in $attempts) {
    $res = & $encodeAttempt $a.fmt $a.q $a.mw
    if ($res.data.Length -le [int]$payload.maxB64Bytes) {
      [pscustomobject]@{ data = $res.data; mimeType = $res.mimeType; usedFallback = $usedFallback } | ConvertTo-Json -Compress
      exit 0
    }
    $usedFallback = $true
  }
  [pscustomobject]@{ data = ''; mimeType = 'image/jpeg'; usedFallback = $true } | ConvertTo-Json -Compress
} finally {
  $src.Dispose(); $srcStream.Dispose()
}"#
}

#[cfg(any(target_os = "windows", test))]
fn windows_desktop_compress_ps_args() -> Vec<String> {
    vec![
        "-NoProfile".to_string(),
        "-NonInteractive".to_string(),
        "-ExecutionPolicy".to_string(),
        "Bypass".to_string(),
        "-EncodedCommand".to_string(),
        crate::user_context::encode_powershell_encoded_command(
            windows_desktop_compress_ps_script(),
        ),
    ]
}

async fn compress_desktop_image_b64(
    data: &str,
    _mime: &str,
    args: &Map<String, Value>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> DesktopCompressOutcome {
    let requested_fmt = optional_nonempty_str(args, "imageFormat");
    let want_compression = args.contains_key("imageFormat")
        || args.contains_key("imageQuality")
        || args.contains_key("imageMaxWidth")
        || data.len() > COMPUTER_USE_MAX_IMAGE_BASE64_BYTES;
    if !want_compression {
        return DesktopCompressOutcome::UnsupportedKeepSmall;
    }
    if BASE64_STANDARD.decode(data).is_err() {
        return if data.len() > COMPUTER_USE_MAX_IMAGE_BASE64_BYTES {
            DesktopCompressOutcome::DroppedTruncated
        } else {
            DesktopCompressOutcome::UnsupportedKeepSmall
        };
    }
    let format = match requested_fmt {
        Some("png") => "png",
        _ => "jpeg",
    };
    let webp_degraded = requested_fmt == Some("webp");
    let quality = clamp_i64(args.get("imageQuality"), 60, 1, 100);
    let max_width = clamp_i64(args.get("imageMaxWidth"), 1280, 320, 3840);

    #[cfg(target_os = "macos")]
    {
        if remaining_until(deadline).is_zero() {
            return DesktopCompressOutcome::DroppedTruncated;
        }
        let raw_bytes = match BASE64_STANDARD.decode(data) {
            Ok(b) => b,
            Err(_) => return DesktopCompressOutcome::DroppedTruncated,
        };
        let scratch = std::env::temp_dir().join(format!("imcodes-ocu-img-{}", uuid::Uuid::new_v4()));
        if tokio::fs::create_dir_all(&scratch).await.is_err() {
            return DesktopCompressOutcome::DroppedTruncated;
        }
        let in_path = scratch.join("in.img");
        let outcome = if tokio::fs::write(&in_path, &raw_bytes).await.is_err() {
            DesktopCompressOutcome::DroppedTruncated
        } else {
            let mut probe_cmd = tokio::process::Command::new("/usr/bin/sips");
            probe_cmd.arg("-g").arg("pixelWidth").arg(&in_path);
            let probe_res = run_bounded_transcode_command(probe_cmd, None, deadline, cancel_rx).await;
            match probe_res {
                Err(TranscodeAbortReason::TimedOut | TranscodeAbortReason::Canceled) => {
                    DesktopCompressOutcome::DroppedTruncated
                }
                _ => {
                    let width_probe = probe_res
                        .ok()
                        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
                        .unwrap_or_default();
                    let current_width = width_probe
                        .lines()
                        .find_map(|line| line.trim().strip_prefix("pixelWidth:"))
                        .and_then(|v| v.trim().parse::<i64>().ok());

                    let attempts: Vec<(&str, i64, i64)> = if format == "png" {
                        vec![("png", quality, max_width), ("jpeg", 45, max_width.min(1280))]
                    } else {
                        vec![("jpeg", quality, max_width), ("jpeg", quality.min(40), max_width.min(960))]
                    };
                    let mut used_fallback = webp_degraded;
                    let mut final_out: Option<DesktopCompressOutcome> = None;
                    for (fmt, q, mw) in attempts {
                        let out_path = scratch.join(if fmt == "png" { "out.png" } else { "out.jpg" });
                        let mut cmd = tokio::process::Command::new("/usr/bin/sips");
                        cmd.arg("-s").arg("format").arg(fmt);
                        if fmt == "jpeg" {
                            cmd.arg("-s").arg("formatOptions").arg(q.to_string());
                        }
                        if current_width.is_some_and(|w| w > mw) {
                            cmd.arg("--resampleWidth").arg(mw.to_string());
                        }
                        cmd.arg(&in_path).arg("--out").arg(&out_path);
                        match run_bounded_transcode_command(cmd, None, deadline, cancel_rx).await {
                            Err(TranscodeAbortReason::TimedOut | TranscodeAbortReason::Canceled) => {
                                final_out = Some(DesktopCompressOutcome::DroppedTruncated);
                                break;
                            }
                            Ok(o) if o.status.success() => {
                                if let Ok(out_bytes) = tokio::fs::read(&out_path).await {
                                    let out_b64 = BASE64_STANDARD.encode(&out_bytes);
                                    if out_b64.len() <= COMPUTER_USE_MAX_IMAGE_BASE64_BYTES {
                                        final_out = Some(DesktopCompressOutcome::Encoded {
                                            data: out_b64,
                                            mime: if fmt == "png" { "image/png".to_string() } else { "image/jpeg".to_string() },
                                            truncated: used_fallback,
                                        });
                                        break;
                                    }
                                }
                            }
                            _ => {}
                        }
                        used_fallback = true;
                    }
                    final_out.unwrap_or(DesktopCompressOutcome::DroppedTruncated)
                }
            }
        };
        let _ = tokio::fs::remove_dir_all(&scratch).await;
        return outcome;
    }

    #[cfg(target_os = "windows")]
    {
        if remaining_until(deadline).is_zero() {
            return DesktopCompressOutcome::DroppedTruncated;
        }
        let payload = json!({
            "data": data,
            "format": format,
            "quality": quality,
            "maxWidth": max_width,
            "maxB64Bytes": COMPUTER_USE_MAX_IMAGE_BASE64_BYTES,
        })
        .to_string();
        let mut cmd = tokio::process::Command::new(crate::user_context::trusted_windows_powershell_path());
        cmd.args(windows_desktop_compress_ps_args());
        cmd.creation_flags(crate::remote_desktop::WINDOWS_CU_COMPRESS_CREATION_FLAGS);
        match run_bounded_transcode_command(cmd, Some(payload.as_bytes()), deadline, cancel_rx).await {
            Ok(out) if out.status.success() => {
                if let Ok(parsed) = serde_json::from_slice::<Value>(&out.stdout) {
                    if let (Some(d), Some(m)) = (
                        parsed.get("data").and_then(|v| v.as_str()),
                        parsed.get("mimeType").and_then(|v| v.as_str()),
                    ) {
                        if !d.is_empty() && d.len() <= COMPUTER_USE_MAX_IMAGE_BASE64_BYTES {
                            let used_fallback = parsed.get("usedFallback").and_then(|v| v.as_bool()) == Some(true) || webp_degraded;
                            return DesktopCompressOutcome::Encoded {
                                data: d.to_string(),
                                mime: m.to_string(),
                                truncated: used_fallback,
                            };
                        }
                    }
                }
                return DesktopCompressOutcome::DroppedTruncated;
            }
            _ => return DesktopCompressOutcome::DroppedTruncated,
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (format, webp_degraded, quality, max_width, deadline, cancel_rx);
        DesktopCompressOutcome::UnsupportedKeepSmall
    }
}

async fn compress_desktop_images_if_needed(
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
                DesktopCompressOutcome::DroppedTruncated => {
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

fn normalize_ocu_result(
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

fn extract_mcp_text(raw: &Value) -> String {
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

fn value_has_structured_state_keys(val: &Value) -> bool {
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

fn ocu_response_has_useful_state(raw: &Value, need_image: bool) -> bool {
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
fn serialize_bounded_batch_summary(
    ok: bool,
    stopped_early: bool,
    stop_reason: Option<&str>,
    completed_steps: usize,
    total_steps: usize,
    failed_step_index: Option<usize>,
    foreground: Option<&ForegroundContext>,
    eval_outputs: Option<&[Value]>,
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
                      eval_trunc: bool| -> Value {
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
        if let Some(ev) = evals {
            map.insert("evaluateResults".to_string(), Value::Array(ev));
            if eval_trunc {
                map.insert("evaluateResultsTruncated".to_string(), json!(true));
            }
        }
        Value::Object(map)
    };

    if let Some(raw_evals) = eval_outputs {
        let full_val = build_json(&sr, &app_s, &win_s, Some(raw_evals.to_vec()), false);
        let full_str = serde_json::to_string(&full_val).unwrap_or_else(|_| "{}".to_string());
        if full_str.len() <= max_bytes {
            return (full_str, trunc);
        }
        trunc = true;
        // Budget variable evaluateResults incrementally before serialization so outer JSON never breaks.
        let skeleton_val = build_json(&sr, &app_s, &win_s, Some(Vec::new()), true);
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
        let candidate = serde_json::to_string(&build_json(&sr, &app_s, &win_s, Some(bounded_evals), true))
            .unwrap_or_else(|_| "{}".to_string());
        if candidate.len() <= max_bytes {
            return (candidate, true);
        }
        let fallback = serde_json::to_string(&build_json(&sr, &app_s, &win_s, Some(Vec::new()), true))
            .unwrap_or_else(|_| "{}".to_string());
        if fallback.len() <= max_bytes {
            return (fallback, true);
        }
    }

    let base_val = build_json(&sr, &app_s, &win_s, None, false);
    let base_str = serde_json::to_string(&base_val).unwrap_or_else(|_| "{}".to_string());
    if base_str.len() <= max_bytes {
        return (base_str, trunc);
    }
    sr = sr.map(|s| truncate_utf8_bytes(&s, 64).0);
    app_s = app_s.map(|s| truncate_utf8_bytes(&s, 64).0);
    win_s = win_s.map(|s| truncate_utf8_bytes(&s, 64).0);
    let tiny = serde_json::to_string(&build_json(&sr, &app_s, &win_s, None, false))
        .unwrap_or_else(|_| "{}".to_string());
    (tiny, true)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct ForegroundContext {
    app: Option<String>,
    app_id: Option<String>,
    window_title: Option<String>,
}

fn split_status_and_window(inner: &str) -> (Vec<String>, Option<String>) {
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

fn is_valid_status_token(tok: &str) -> bool {
    matches!(
        tok,
        "frontmost" | "active" | "focused" | "running" | "inactive" | "hidden" | "background"
    ) || tok
        .strip_prefix("pid=")
        .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()))
        || tok.starts_with("last-used=")
        || tok.starts_with("uses=")
}

struct ParsedTrailingStatusTag {
    prefix: String,
    is_active_flag: bool,
    is_excluded: bool,
    has_running: bool,
    has_pid: bool,
    window_title: Option<String>,
}

fn parse_list_apps_trailing_tag(line: &str) -> Option<ParsedTrailingStatusTag> {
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

fn strip_trailing_app_status_tags(line: &str) -> (String, bool) {
    let mut s = line.trim().to_string();
    let mut is_active_flag = false;
    while let Some(tag) = parse_list_apps_trailing_tag(&s) {
        is_active_flag |= tag.is_active_flag;
        s = tag.prefix;
    }
    (s.trim().to_string(), is_active_flag)
}

fn split_app_display_and_id(raw: &str) -> (String, Option<String>) {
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

fn extract_running_window_candidate(line: &str) -> Option<ForegroundContext> {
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
    })
}

fn unquote_window_title(raw: &str) -> String {
    let s = raw.trim();
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        s[1..s.len() - 1].trim().to_string()
    } else {
        s.to_string()
    }
}

fn foreground_matches_app_name(ctx: &ForegroundContext, candidate: &str) -> bool {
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

fn foreground_identities_conflict(a: &ForegroundContext, b: &ForegroundContext) -> bool {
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

fn first_nonempty_json_str(map: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(s) = map.get(*key).and_then(|v| v.as_str()).map(str::trim) {
            if !s.is_empty() {
                return Some(s.to_string());
            }
        }
    }
    None
}

fn parse_foreground_from_list_apps(text: &str) -> ForegroundContext {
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

fn parse_foreground_from_app_array(arr: &[Value]) -> ForegroundContext {
    let pick = |item: &Map<String, Value>| ForegroundContext {
        app: first_nonempty_json_str(item, &["name", "app", "appName", "id", "bundleId"]),
        app_id: first_nonempty_json_str(item, &["bundleId", "appId", "id"]),
        window_title: first_nonempty_json_str(
            item,
            &["windowTitle", "window_title", "activeWindow", "window", "title"],
        ),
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

fn parse_foreground_from_app_state(text: &str) -> ForegroundContext {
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

async fn fetch_trailing_app_state(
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
const MACOS_LSAPPINFO_PATH: &str = "/usr/bin/lsappinfo";
#[cfg(target_os = "macos")]
const MACOS_LSAPPINFO_PROBE_TIMEOUT: Duration = Duration::from_millis(1_500);

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn is_lsappinfo_placeholder(raw: &str) -> bool {
    let t = raw.trim();
    t.is_empty() || t == "!!none" || (t.starts_with('[') && t.ends_with(']'))
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn parse_macos_lsappinfo_foreground(text: &str) -> Option<ForegroundContext> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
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

    let app = display_name.or(plain_name).or(bundle_name)?;
    Some(ForegroundContext {
        app: Some(app),
        app_id: bundle_id,
        window_title: None,
    })
}

#[cfg(any(target_os = "macos", test))]
fn should_use_macos_lsappinfo_foreground_probe_with(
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
fn should_use_macos_lsappinfo_foreground_probe(binary: &Path) -> bool {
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
fn should_use_macos_lsappinfo_foreground_probe(_binary: &Path) -> bool {
    false
}

#[cfg(target_os = "macos")]
async fn run_lsappinfo_command_bounded(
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
async fn probe_macos_lsappinfo_foreground(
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
async fn probe_macos_lsappinfo_foreground(
    _deadline: Instant,
    _cancel_rx: &mut watch::Receiver<u64>,
) -> Result<Option<ForegroundContext>, (String, bool)> {
    Ok(None)
}

async fn probe_foreground_context(
    client: &mut OcuMcpClient,
    need_window_title: bool,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<ForegroundContext, (String, bool)> {
    if remaining_until(deadline).is_zero() {
        return Err(("deadline_exceeded".to_string(), false));
    }
    let fast_ctx = if should_use_macos_lsappinfo_foreground_probe(&client.binary) {
        probe_macos_lsappinfo_foreground(deadline, cancel_rx).await?
    } else {
        None
    };
    let mut ctx = match fast_ctx {
        Some(c) => c,
        None => {
            if remaining_until(deadline).is_zero() {
                return Err(("deadline_exceeded".to_string(), false));
            }
            let list_res = tokio::select! {
                res = client.request("tools/call", json!({ "name": "list_apps", "arguments": {} }), deadline) => res.map_err(|e| (e, true))?,
                _ = wait_cancel_changed(cancel_rx) => return Err(("authority_revoked".to_string(), false)),
            };
            if list_res.get("isError").and_then(|v| v.as_bool()) == Some(true) {
                let msg = extract_mcp_text(&list_res);
                let detail = if msg.trim().is_empty() {
                    "list_apps_failed".to_string()
                } else {
                    msg.trim().chars().take(120).collect()
                };
                return Err((format!("foreground_probe_failed:{detail}"), false));
            }
            parse_foreground_from_list_apps(&extract_mcp_text(&list_res))
        }
    };
    // Never treat an unverified target app as foreground; only query get_app_state for the
    // foreground app actually reported by lsappinfo/list_apps.
    if need_window_title && ctx.window_title.is_none() {
        if let Some(active_app) = ctx.app.as_deref() {
            if remaining_until(deadline).is_zero() {
                return Err(("deadline_exceeded".to_string(), false));
            }
            let state_res = tokio::select! {
                res = client.request(
                    "tools/call",
                    json!({
                        "name": "get_app_state",
                        "arguments": {
                            "app": active_app,
                            "text_limit": 200,
                            "max_tree_nodes": 5,
                            "max_tree_depth": 2,
                        }
                    }),
                    deadline,
                ) => res.map_err(|e| (e, true))?,
                _ = wait_cancel_changed(cancel_rx) => return Err(("authority_revoked".to_string(), false)),
            };
            if state_res.get("isError").and_then(|v| v.as_bool()) != Some(true) {
                let state_ctx = parse_foreground_from_app_state(&extract_mcp_text(&state_res));
                if foreground_identities_conflict(&ctx, &state_ctx) {
                    let state_app = state_ctx.app.as_deref().or(state_ctx.app_id.as_deref()).unwrap_or("unknown");
                    return Err((
                        format!("foreground_probe_conflict:list={active_app},state={state_app}"),
                        false,
                    ));
                }
                if ctx.app_id.is_none() && state_ctx.app_id.is_some() {
                    ctx.app_id = state_ctx.app_id;
                }
                if ctx.window_title.is_none() {
                    ctx.window_title = state_ctx.window_title;
                }
            }
        }
    }

    Ok(ctx)
}

fn check_foreground_guard(
    current: &ForegroundContext,
    baseline: Option<&ForegroundContext>,
    stop_on_window_change: bool,
    expected_app: Option<&str>,
    target_app: Option<&str>,
    expected_window_title: Option<&str>,
) -> Option<String> {
    let Some(cur_app) = current.app.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return Some("foreground_identity_unavailable:missing_app".to_string());
    };
    if stop_on_window_change {
        let Some(cur_title) = current
            .window_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Some("foreground_identity_unavailable:missing_window_title".to_string());
        };
        if let Some(base) = baseline {
            if let Some(base_app) = base.app.as_deref().map(str::trim) {
                if !cur_app.eq_ignore_ascii_case(base_app) {
                    return Some(format!("window_changed:app:expected={base_app},actual={cur_app}"));
                }
            }
            if let Some(base_title) = base.window_title.as_deref().map(str::trim) {
                if cur_title != base_title {
                    return Some(format!(
                        "window_changed:title:expected={base_title},actual={cur_title}"
                    ));
                }
            }
        }
    }
    if let Some(exp_app) = expected_app {
        if !foreground_matches_app_name(current, exp_app) {
            return Some(format!(
                "unexpected_app:expected={},actual={cur_app}",
                exp_app.trim(),
            ));
        }
    }
    if let Some(t_app) = target_app {
        if !foreground_matches_app_name(current, t_app) {
            return Some(format!(
                "unexpected_app:target={},actual={cur_app}",
                t_app.trim(),
            ));
        }
    }
    if let Some(exp_title) = expected_window_title {
        let exp_norm = exp_title.trim().to_ascii_lowercase();
        let matched = current
            .window_title
            .as_deref()
            .is_some_and(|t| t.trim().to_ascii_lowercase().contains(&exp_norm));
        if !matched {
            return Some(format!(
                "unexpected_window_title:expected={},actual={}",
                exp_title.trim(),
                current.window_title.as_deref().unwrap_or("unknown")
            ));
        }
    }
    None
}

enum ActionBatchBackend<'a> {
    Desktop(&'a mut OcuMcpClient),
    Kvm {
        manager: &'a ComputerUseManager,
        auth_rx: watch::Receiver<bool>,
        expected_conn_gen: Option<u64>,
    },
}

impl ActionBatchBackend<'_> {
    fn is_kvm(&self) -> bool {
        matches!(self, Self::Kvm { .. })
    }

    fn is_kvm_authority_lost(&self) -> bool {
        match self {
            Self::Desktop(_) => false,
            Self::Kvm {
                manager,
                auth_rx,
                expected_conn_gen,
            } => {
                let Some(kvm) = manager.kvm_plugin.as_ref() else {
                    return true;
                };
                !*auth_rx.borrow()
                    || expected_conn_gen.is_some_and(|g| g != kvm.current_conn_gen())
            }
        }
    }

    async fn wait_authority_lost(&self) {
        match self {
            Self::Desktop(_) => std::future::pending::<()>().await,
            Self::Kvm {
                manager,
                auth_rx,
                expected_conn_gen,
            } => {
                let Some(kvm) = manager.kvm_plugin.as_ref() else {
                    return;
                };
                let mut auth = auth_rx.clone();
                let mut conn_watch = kvm.subscribe_conn_gen();
                if !*auth.borrow()
                    || expected_conn_gen.is_some_and(|g| g != *conn_watch.borrow())
                {
                    return;
                }
                tokio::select! {
                    _ = async {
                        while *auth.borrow() {
                            if auth.changed().await.is_err() {
                                break;
                            }
                        }
                    } => {}
                    _ = async {
                        if let Some(expected) = *expected_conn_gen {
                            while *conn_watch.borrow() == expected {
                                if conn_watch.changed().await.is_err() {
                                    break;
                                }
                            }
                        } else {
                            std::future::pending::<()>().await;
                        }
                    } => {}
                }
            }
        }
    }
}

enum ActionBatchWaitAbort {
    Deadline,
    Cancelled,
    BackendLost(&'static str),
}

async fn sleep_for_action_batch_backend(
    dur: Duration,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
    backend: &ActionBatchBackend<'_>,
) -> Result<(), ActionBatchWaitAbort> {
    if backend.is_kvm_authority_lost() {
        return Err(ActionBatchWaitAbort::BackendLost(
            crate::kvm::KVM_ERROR_KVM_UNAVAILABLE,
        ));
    }
    tokio::select! {
        res = sleep_with_deadline_and_cancel(dur, deadline, cancel_rx) => match res {
            Ok(()) => Ok(()),
            Err(BatchWaitAbort::Deadline) => Err(ActionBatchWaitAbort::Deadline),
            Err(BatchWaitAbort::Cancelled) => Err(ActionBatchWaitAbort::Cancelled),
        },
        _ = backend.wait_authority_lost() => Err(ActionBatchWaitAbort::BackendLost(
            crate::kvm::KVM_ERROR_KVM_UNAVAILABLE,
        )),
    }
}

async fn run_ocu_action_batch(
    mut backend: ActionBatchBackend<'_>,
    args: &Map<String, Value>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<(ComputerUseResultPayload, bool), String> {
    let Some(steps) = args.get("steps").and_then(|v| v.as_array()) else {
        return Ok((ComputerUseResultPayload::failure("invalid_steps", false), false));
    };
    let stop_on_window_change = args
        .get("stopOnWindowChange")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let expected_app = optional_nonempty_str(args, "expectedApp");
    let expected_window_title = optional_nonempty_str(args, "expectedWindowTitle");
    let explicit_target_app = optional_nonempty_str(args, "app");
    let batch_app = explicit_target_app.or(expected_app);
    let return_state_after = match parse_return_state_after(args, "app_state") {
        Ok(mode) => mode,
        Err(code) => return Ok((ComputerUseResultPayload::failure(code, false), false)),
    };

    let need_guard = if backend.is_kvm() {
        expected_app.is_some() || expected_window_title.is_some()
    } else {
        stop_on_window_change || expected_app.is_some() || expected_window_title.is_some()
    };
    let need_window_title = stop_on_window_change || expected_window_title.is_some();

    let mut baseline: Option<ForegroundContext> = None;
    let mut latest_ctx = ForegroundContext::default();
    let total_steps = steps.len();
    let mut completed_steps: usize = 0;
    let mut stopped_early = false;
    let mut stop_reason: Option<String> = None;
    let mut failed_step_index: Option<usize> = None;
    let mut timed_out = false;
    let mut client_broken = false;
    let mut cancelled = false;

    for (idx, step_val) in steps.iter().enumerate() {
        if cancel_rx.has_changed().unwrap_or(false) {
            cancelled = true;
            stopped_early = true;
            stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
            failed_step_index = Some(idx);
            break;
        }
        if backend.is_kvm_authority_lost() {
            client_broken = true;
            stopped_early = true;
            stop_reason = Some(format!(
                "step_failed:{idx}:{}",
                crate::kvm::KVM_ERROR_KVM_UNAVAILABLE
            ));
            failed_step_index = Some(idx);
            break;
        }
        if remaining_until(deadline).is_zero() {
            stopped_early = true;
            timed_out = true;
            stop_reason = Some("deadline_exceeded".to_string());
            failed_step_index = Some(idx);
            break;
        }
        let Some(step) = step_val.as_object() else {
            stopped_early = true;
            stop_reason = Some(format!("step_failed:{idx}:invalid_step"));
            failed_step_index = Some(idx);
            break;
        };
        let step_tool = step.get("tool").and_then(|v| v.as_str()).unwrap_or("");
        if !is_action_batch_step_tool(step_tool) {
            stopped_early = true;
            stop_reason = Some(format!("step_failed:{idx}:invalid_step_tool"));
            failed_step_index = Some(idx);
            break;
        }
        let prev_step_tool = idx
            .checked_sub(1)
            .and_then(|prev_idx| steps.get(prev_idx))
            .and_then(|v| v.as_object())
            .and_then(|s| s.get("tool"))
            .and_then(|v| v.as_str());
        let step_delay_ms = sample_step_delay_ms(resolve_batch_step_delay_range(
            idx,
            step_tool,
            prev_step_tool,
            step.get("delayBeforeMs"),
            args.get("stepDelayMs"),
        ));
        if step_delay_ms > 0 {
            match sleep_for_action_batch_backend(
                Duration::from_millis(step_delay_ms),
                deadline,
                cancel_rx,
                &backend,
            )
            .await
            {
                Ok(()) => {}
                Err(ActionBatchWaitAbort::Deadline) => {
                    stopped_early = true;
                    timed_out = true;
                    stop_reason = Some("deadline_exceeded".to_string());
                    failed_step_index = Some(idx);
                    break;
                }
                Err(ActionBatchWaitAbort::Cancelled) => {
                    cancelled = true;
                    stopped_early = true;
                    stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                    failed_step_index = Some(idx);
                    break;
                }
                Err(ActionBatchWaitAbort::BackendLost(code)) => {
                    client_broken = true;
                    stopped_early = true;
                    stop_reason = Some(format!("step_failed:{idx}:{code}"));
                    failed_step_index = Some(idx);
                    break;
                }
            }
        }
        let empty_map = Map::new();
        let raw_step_args = step
            .get("arguments")
            .and_then(|v| v.as_object())
            .unwrap_or(&empty_map);
        let step_target_app = optional_nonempty_str(raw_step_args, "app").or(explicit_target_app);

        if need_guard {
            match &mut backend {
                ActionBatchBackend::Desktop(client) => {
                    match probe_foreground_context(client, need_window_title, deadline, cancel_rx).await {
                        Ok(current_ctx) => {
                            latest_ctx = current_ctx.clone();
                            if let Some(reason) = check_foreground_guard(
                                &current_ctx,
                                baseline.as_ref(),
                                stop_on_window_change,
                                expected_app,
                                step_target_app,
                                expected_window_title,
                            ) {
                                stopped_early = true;
                                stop_reason = Some(reason);
                                failed_step_index = Some(idx);
                                break;
                            }
                            if baseline.is_none() {
                                baseline = Some(current_ctx);
                            }
                        }
                        Err((err, broken)) => {
                            if err == "authority_revoked" {
                                cancelled = true;
                                client_broken |= broken;
                                stopped_early = true;
                                stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                                failed_step_index = Some(idx);
                                break;
                            }
                            client_broken |= broken;
                            stopped_early = true;
                            timed_out |= err.contains("timeout") || remaining_until(deadline).is_zero();
                            stop_reason = Some(format!("step_failed:{idx}:{err}"));
                            failed_step_index = Some(idx);
                            break;
                        }
                    }
                }
                ActionBatchBackend::Kvm { manager, .. } => {
                    // Query foreground context via USB serial UIA bridge when available; fail closed
                    // with `foreground_context_unavailable` on pre-UIA or disconnected KVM links.
                    let fg_res = match manager.kvm_plugin.as_ref() {
                        Some(kvm) => {
                            let probe_budget = remaining_until(deadline).min(Duration::from_millis(1_500));
                            if probe_budget.is_zero() {
                                Err(crate::kvm::KvmError::new(
                                    crate::kvm::KVM_ERROR_TIMEOUT,
                                    "deadline exceeded",
                                ))
                            } else {
                                kvm.probe_foreground_context(probe_budget).await
                            }
                        }
                        None => Err(crate::kvm::KvmError::new(
                            crate::kvm::KVM_ERROR_KVM_UNAVAILABLE,
                            "kvm plugin absent",
                        )),
                    };
                    match fg_res {
                        Ok((app, window_title)) => {
                            let current_ctx = ForegroundContext {
                                app: Some(app),
                                app_id: None,
                                window_title,
                            };
                            latest_ctx = current_ctx.clone();
                            if let Some(reason) = check_foreground_guard(
                                &current_ctx,
                                baseline.as_ref(),
                                stop_on_window_change,
                                expected_app,
                                step_target_app,
                                expected_window_title,
                            ) {
                                stopped_early = true;
                                stop_reason = Some(reason);
                                failed_step_index = Some(idx);
                                break;
                            }
                            if baseline.is_none() {
                                baseline = Some(current_ctx);
                            }
                        }
                        Err(_) => {
                            stopped_early = true;
                            stop_reason = Some(format!("step_failed:{idx}:foreground_context_unavailable"));
                            failed_step_index = Some(idx);
                            break;
                        }
                    }
                }
            }
        }

        if step_tool == "sleep" {
            let ms = match validate_sleep_ms(step, raw_step_args) {
                Ok(ms) => ms,
                Err(e) => {
                    stopped_early = true;
                    stop_reason = Some(format!("step_failed:{idx}:{e}"));
                    failed_step_index = Some(idx);
                    break;
                }
            };
            match sleep_for_action_batch_backend(
                Duration::from_millis(ms),
                deadline,
                cancel_rx,
                &backend,
            )
            .await
            {
                Ok(()) => {}
                Err(ActionBatchWaitAbort::Deadline) => {
                    stopped_early = true;
                    timed_out = true;
                    stop_reason = Some("deadline_exceeded".to_string());
                    failed_step_index = Some(idx);
                    break;
                }
                Err(ActionBatchWaitAbort::Cancelled) => {
                    cancelled = true;
                    stopped_early = true;
                    stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                    failed_step_index = Some(idx);
                    break;
                }
                Err(ActionBatchWaitAbort::BackendLost(code)) => {
                    client_broken = true;
                    stopped_early = true;
                    stop_reason = Some(format!("step_failed:{idx}:{code}"));
                    failed_step_index = Some(idx);
                    break;
                }
            }
            completed_steps += 1;
            continue;
        }

        let mut step_args = raw_step_args.clone();
        if !step_args.contains_key("app") {
            if let Some(app_name) = latest_ctx.app.as_deref().or(batch_app) {
                step_args.insert("app".to_string(), json!(app_name));
            }
        }
        if step_tool == "drag" {
            if let Some(dur) = step_args.get("duration_ms") {
                if !backend.is_kvm() && !cfg!(windows) {
                    stopped_early = true;
                    stop_reason = Some(format!("step_failed:{idx}:drag_duration_unsupported_platform"));
                    failed_step_index = Some(idx);
                    break;
                }
                let valid = dur.as_i64().is_some_and(|d| {
                    (COMPUTER_USE_DRAG_DURATION_MIN_MS..=COMPUTER_USE_DRAG_DURATION_MAX_MS).contains(&d)
                        && d + 2_000 <= remaining_until(deadline).as_millis() as i64
                });
                if !valid {
                    stopped_early = true;
                    stop_reason = Some(format!("step_failed:{idx}:invalid_drag_duration_ms"));
                    failed_step_index = Some(idx);
                    break;
                }
            }
        }

        match &mut backend {
            ActionBatchBackend::Desktop(client) => {
                let helper_tool = helper_tool_name(step_tool);
                let forwarded = forwarded_ocu_args(step_tool, &step_args);
                let mut retry_cancel = cancel_rx.clone();
                let step_call_res: Result<Value, String> = tokio::select! {
                    res = async {
                        let mut res = client
                            .request(
                                "tools/call",
                                json!({ "name": helper_tool, "arguments": forwarded }),
                                deadline,
                            )
                            .await?;
                        if is_action_tool(step_tool) && is_no_app_state_error(&res) {
                            if let Some(app_name) = optional_nonempty_str(&step_args, "app") {
                                let _ = client
                                    .request(
                                        "tools/call",
                                        json!({
                                            "name": "get_app_state",
                                            "arguments": {
                                                "app": app_name,
                                                "text_limit": 1_000,
                                                "max_tree_nodes": 1_500,
                                                "max_tree_depth": 80,
                                            }
                                        }),
                                        deadline,
                                    )
                                    .await?;
                                if need_guard {
                                    let recheck = probe_foreground_context(client, need_window_title, deadline, &mut retry_cancel)
                                        .await
                                        .map_err(|(err, _)| err)?;
                                    if let Some(reason) = check_foreground_guard(
                                        &recheck,
                                        baseline.as_ref(),
                                        stop_on_window_change,
                                        expected_app,
                                        step_target_app,
                                        expected_window_title,
                                    ) {
                                        return Err(reason);
                                    }
                                }
                                if remaining_until(deadline).is_zero() {
                                    return Err("deadline_exceeded".to_string());
                                }
                                res = client
                                    .request(
                                        "tools/call",
                                        json!({ "name": helper_tool, "arguments": forwarded_ocu_args(step_tool, &step_args) }),
                                        deadline,
                                    )
                                    .await?;
                            }
                        }
                        Ok::<Value, String>(res)
                    } => res,
                    _ = wait_cancel_changed(cancel_rx) => Err("authority_revoked".to_string()),
                };

                let step_res = match step_call_res {
                    Ok(v) => v,
                    Err(err) => {
                        if err == "authority_revoked" {
                            cancelled = true;
                            client_broken = true;
                            stopped_early = true;
                            stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                            failed_step_index = Some(idx);
                            break;
                        }
                        // Preserve completedSteps so callers know 0..idx succeeded before transport/step error.
                        if !err.starts_with("window_changed")
                            && !err.starts_with("unexpected_")
                            && !err.starts_with("foreground_")
                        {
                            client_broken = true;
                        }
                        stopped_early = true;
                        timed_out |= err.contains("timeout") || remaining_until(deadline).is_zero();
                        stop_reason = Some(format!("step_failed:{idx}:{err}"));
                        failed_step_index = Some(idx);
                        break;
                    }
                };

                if step_res.get("isError").and_then(|v| v.as_bool()) == Some(true) {
                    let err_detail = extract_mcp_text(&step_res);
                    let detail = if err_detail.trim().is_empty() {
                        "step_failed".to_string()
                    } else {
                        err_detail.trim().chars().take(160).collect::<String>()
                    };
                    stopped_early = true;
                    stop_reason = Some(format!("step_failed:{idx}:{detail}"));
                    failed_step_index = Some(idx);
                    break;
                }
            }
            ActionBatchBackend::Kvm {
                manager,
                auth_rx,
                expected_conn_gen,
            } => {
                let step_payload = manager
                    .run_kvm_tool(
                        step_tool,
                        &step_args,
                        deadline,
                        cancel_rx.clone(),
                        auth_rx.clone(),
                        *expected_conn_gen,
                    )
                    .await;
                if !step_payload.ok {
                    let err = step_payload.error.as_deref().unwrap_or("step_failed");
                    if err == "authority_revoked" || cancel_rx.has_changed().unwrap_or(false) {
                        cancelled = true;
                        client_broken = true;
                        stopped_early = true;
                        stop_reason = Some(format!("step_failed:{idx}:authority_revoked"));
                        failed_step_index = Some(idx);
                        break;
                    }
                    if err.contains(crate::kvm::KVM_ERROR_KVM_UNAVAILABLE) {
                        client_broken = true;
                    }
                    stopped_early = true;
                    timed_out |= step_payload.timed_out
                        || err.contains("timeout")
                        || remaining_until(deadline).is_zero();
                    let detail: String = err.trim().chars().take(160).collect();
                    stop_reason = Some(format!("step_failed:{idx}:{detail}"));
                    failed_step_index = Some(idx);
                    break;
                }
            }
        }
        completed_steps += 1;
    }

    let mut post_state_raw: Option<Value> = None;
    let mut extra_content: Vec<Value> = Vec::new();
    let mut state_truncated = false;
    if return_state_after != "none"
        && !cancelled
        && !client_broken
        && !timed_out
        && remaining_until(deadline) > Duration::from_millis(100)
    {
        match &mut backend {
            ActionBatchBackend::Desktop(client) => {
                if (!stopped_early || latest_ctx.app.is_none())
                    && remaining_until(deadline) > Duration::from_millis(150)
                {
                    match probe_foreground_context(client, false, deadline, cancel_rx).await {
                        Ok(post_ctx) if post_ctx.app.is_some() => {
                            latest_ctx.app = post_ctx.app;
                            if post_ctx.app_id.is_some() {
                                latest_ctx.app_id = post_ctx.app_id;
                            }
                            if post_ctx.window_title.is_some() {
                                latest_ctx.window_title = post_ctx.window_title;
                            }
                        }
                        Err((err, broken)) => {
                            client_broken |= broken;
                            if err == "authority_revoked" {
                                cancelled = true;
                                if !stopped_early {
                                    stop_reason = Some("authority_revoked".to_string());
                                }
                            }
                        }
                        _ => {}
                    }
                }
                if !cancelled && !client_broken && remaining_until(deadline) > Duration::from_millis(100) {
                    let target_app = latest_ctx.app.as_deref().or(batch_app);
                    let state_res = tokio::select! {
                        res = fetch_trailing_app_state(client, target_app, args, deadline) => Ok(res),
                        _ = wait_cancel_changed(cancel_rx) => Err(()),
                    };
                    match state_res {
                        Ok(Ok(raw_state)) => {
                            if latest_ctx.window_title.is_none() || !stopped_early {
                                let parsed_post = parse_foreground_from_app_state(&extract_mcp_text(&raw_state));
                                if parsed_post.app.is_some() {
                                    latest_ctx.app = parsed_post.app;
                                }
                                if parsed_post.window_title.is_some() {
                                    latest_ctx.window_title = parsed_post.window_title;
                                }
                            }
                            post_state_raw = Some(raw_state);
                        }
                        Ok(Err(_)) => {
                            client_broken = true;
                        }
                        Err(()) => {
                            cancelled = true;
                            client_broken = true;
                            if !stopped_early {
                                stop_reason = Some("authority_revoked".to_string());
                            }
                        }
                    }
                }
                if !cancelled {
                    if let Some(raw_state) = post_state_raw {
                        let mut norm_args = args.clone();
                        if return_state_after == "snapshot" {
                            norm_args.insert("includeImage".to_string(), json!(true));
                        }
                        norm_args.insert("includeState".to_string(), json!(true));
                        let mut state_payload = normalize_ocu_result("get_app_state", &norm_args, &raw_state);
                        compress_desktop_images_if_needed(&mut state_payload, &norm_args, deadline, cancel_rx).await;
                        if cancel_rx.has_changed().unwrap_or(false) {
                            cancelled = true;
                            if !stopped_early {
                                stop_reason = Some("authority_revoked".to_string());
                            }
                        } else if state_payload.ok {
                            state_truncated |= state_payload.truncated;
                            extra_content = state_payload.content;
                        }
                    }
                }
            }
            ActionBatchBackend::Kvm {
                manager,
                auth_rx,
                expected_conn_gen,
            } => {
                if !manager
                    .kvm_plugin
                    .as_ref()
                    .is_none_or(|k| !*auth_rx.borrow() || expected_conn_gen.is_some_and(|g| g != k.current_conn_gen()))
                {
                    let snap_payload = manager
                        .run_kvm_tool(
                            KVM_OCU_TOOL_SCREENSHOT,
                            args,
                            deadline,
                            cancel_rx.clone(),
                            auth_rx.clone(),
                            *expected_conn_gen,
                        )
                        .await;
                    if snap_payload.error.as_deref() == Some("authority_revoked")
                        || cancel_rx.has_changed().unwrap_or(false)
                    {
                        cancelled = true;
                        client_broken = true;
                        if !stopped_early {
                            stop_reason = Some("authority_revoked".to_string());
                        }
                    } else if snap_payload.ok {
                        state_truncated |= snap_payload.truncated;
                        extra_content = snap_payload.content;
                    }
                }
            }
        }
    }

    let is_failure = stopped_early || cancelled;
    let (summary_text, mut truncated) = serialize_bounded_batch_summary(
        !is_failure,
        is_failure,
        stop_reason.as_deref(),
        completed_steps,
        total_steps,
        failed_step_index,
        Some(&latest_ctx),
        None,
        COMPUTER_USE_MAX_TEXT_BYTES,
    );
    truncated |= state_truncated;
    let mut content = vec![json!({ "type": "text", "text": summary_text })];
    content.extend(extra_content);

    if is_failure {
        let err = stop_reason.unwrap_or_else(|| "action_batch_stopped_early".to_string());
        Ok((
            ComputerUseResultPayload::failure_with_content(err, timed_out, content, truncated),
            client_broken,
        ))
    } else {
        Ok((ComputerUseResultPayload::success(content, truncated), client_broken))
    }
}

// Free-function `run_ocu_tool` moved into `impl ComputerUseManager` above.

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
enum UnlockPlatformState {
    Unlocked,
    Locked,
    Inactive,
    Unavailable(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
enum UnlockPerformOutcome {
    Dispatched,
    AlreadyUnlocked,
    NotConfigured,
    WorkerUnsupported,
    NotAttempted(String),
    AttemptedFailed(String),
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
const MACOS_NATIVE_AUTOLOCK_DIR: &str = "/var/db/aidesk-autounlock";
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
const MACOS_NATIVE_LEDGER_VERSION: &str = "aidesk-auto-unlock-ledger-v1";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
struct UnlockAttemptLedger {
    #[serde(default)]
    failures: u32,
    #[serde(default)]
    first_failure_at_ms: Option<u64>,
    #[serde(default)]
    locked_until_ms: Option<u64>,
    #[serde(default)]
    synced_native_attempts: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
struct NativeAutoUnlockLedgerRecord {
    attempts: u32,
    locked_out_until_ms: u64,
    last_nonce: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
enum LedgerLoadOutcome<T> {
    Absent,
    Present(T),
    FailClosed(String),
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
fn parse_macos_native_ledger_text(text: &str) -> Option<NativeAutoUnlockLedgerRecord> {
    if text.is_empty() {
        return None;
    }
    let fields: Vec<&str> = text.split('\n').collect();
    // Preserve compatibility with C++ `ParseAutoUnlockLedger` (std::getline skips trailing empty field).
    if fields.len() != 4 || fields[0] != MACOS_NATIVE_LEDGER_VERSION || fields[1].is_empty() || fields[2].is_empty() {
        return None;
    }
    let attempts = fields[1].parse::<u32>().ok()?;
    let locked_out_until_ms = fields[2].parse::<u64>().ok()?;
    Some(NativeAutoUnlockLedgerRecord {
        attempts,
        locked_out_until_ms,
        last_nonce: fields[3].to_string(),
    })
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
fn serialize_macos_native_ledger_text(record: &NativeAutoUnlockLedgerRecord) -> Option<String> {
    if record.last_nonce.contains('\n') || record.last_nonce.contains('\0') {
        return None;
    }
    let nonce = if record.last_nonce.is_empty() {
        "mcp-unlock"
    } else {
        record.last_nonce.as_str()
    };
    Some(format!(
        "{MACOS_NATIVE_LEDGER_VERSION}\n{}\n{}\n{nonce}",
        record.attempts, record.locked_out_until_ms
    ))
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
fn unlock_attempts_file_path(state_dir: &Path) -> PathBuf {
    state_dir.join(COMPUTER_USE_UNLOCK_ATTEMPTS_FILE)
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
fn load_unlock_attempt_ledger_strict(state_dir: &Path) -> LedgerLoadOutcome<UnlockAttemptLedger> {
    let path = unlock_attempts_file_path(state_dir);
    let meta = match std::fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return LedgerLoadOutcome::Absent,
        Err(_) => return LedgerLoadOutcome::FailClosed("unlock_ledger_unreadable".to_string()),
    };
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 8 * 1024 {
        return LedgerLoadOutcome::FailClosed("unlock_ledger_unsafe".to_string());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let euid = unsafe { libc::geteuid() };
        if meta.uid() != euid || (meta.mode() & 0o077) != 0 {
            return LedgerLoadOutcome::FailClosed("unlock_ledger_unsafe".to_string());
        }
    }
    let raw = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(_) => return LedgerLoadOutcome::FailClosed("unlock_ledger_unreadable".to_string()),
    };
    match serde_json::from_slice::<UnlockAttemptLedger>(&raw) {
        Ok(ledger) if ledger.failures <= 1_000 && ledger.synced_native_attempts <= 1_000 => {
            LedgerLoadOutcome::Present(ledger)
        }
        _ => LedgerLoadOutcome::FailClosed("unlock_ledger_corrupt".to_string()),
    }
}

#[cfg(unix)]
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn inspect_unix_native_ledger_dir(dir: &Path, expected_uid: u32) -> LedgerLoadOutcome<()> {
    use std::os::unix::fs::MetadataExt;
    let meta = match std::fs::symlink_metadata(dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return LedgerLoadOutcome::Absent,
        Err(_) => {
            return LedgerLoadOutcome::FailClosed("unlock_native_ledger_unreadable".to_string());
        }
    };
    if meta.file_type().is_symlink()
        || !meta.is_dir()
        || meta.uid() != expected_uid
        || (meta.mode() & 0o077) != 0
    {
        return LedgerLoadOutcome::FailClosed("unlock_native_ledger_unsafe".to_string());
    }
    LedgerLoadOutcome::Present(())
}

#[cfg(unix)]
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn load_macos_native_ledger_strict(
    native_dir: &Path,
    target_uid: u32,
    expected_owner_uid: u32,
) -> LedgerLoadOutcome<NativeAutoUnlockLedgerRecord> {
    use std::ffi::CString;
    use std::io::Read;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::FromRawFd;

    match inspect_unix_native_ledger_dir(native_dir, expected_owner_uid) {
        LedgerLoadOutcome::Absent => return LedgerLoadOutcome::Absent,
        LedgerLoadOutcome::FailClosed(err) => return LedgerLoadOutcome::FailClosed(err),
        LedgerLoadOutcome::Present(()) => {}
    }

    let path = native_dir.join(format!("ledger-{target_uid}"));
    let Ok(c_path) = CString::new(path.as_os_str().as_bytes()) else {
        return LedgerLoadOutcome::FailClosed("unlock_native_ledger_unsafe".to_string());
    };
    let fd = unsafe { libc::open(c_path.as_ptr(), libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
    if fd < 0 {
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::NotFound {
            return LedgerLoadOutcome::Absent;
        }
        return LedgerLoadOutcome::FailClosed("unlock_native_ledger_unreadable".to_string());
    }
    let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 {
        return LedgerLoadOutcome::FailClosed("unlock_native_ledger_unreadable".to_string());
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFREG
        || st.st_uid != expected_owner_uid
        || (st.st_mode & 0o077) != 0
        || st.st_nlink != 1
        || st.st_size <= 0
        || st.st_size > 4096
    {
        return LedgerLoadOutcome::FailClosed("unlock_native_ledger_unsafe".to_string());
    }
    let mut contents = String::new();
    if (&mut file).take(4097).read_to_string(&mut contents).is_err() || contents.len() > 4096 {
        return LedgerLoadOutcome::FailClosed("unlock_native_ledger_unreadable".to_string());
    }
    match parse_macos_native_ledger_text(&contents) {
        Some(rec) => LedgerLoadOutcome::Present(rec),
        None => LedgerLoadOutcome::FailClosed("unlock_native_ledger_corrupt".to_string()),
    }
}

#[cfg(unix)]
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn save_macos_native_ledger(
    native_dir: &Path,
    target_uid: u32,
    expected_owner_uid: u32,
    record: &NativeAutoUnlockLedgerRecord,
) -> Result<bool, String> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    match inspect_unix_native_ledger_dir(native_dir, expected_owner_uid) {
        LedgerLoadOutcome::Absent => return Ok(false),
        LedgerLoadOutcome::FailClosed(err) => return Err(err),
        LedgerLoadOutcome::Present(()) => {}
    }
    let euid = unsafe { libc::geteuid() };
    if euid != expected_owner_uid {
        return Err("unlock_native_ledger_unprivileged".to_string());
    }
    let body = serialize_macos_native_ledger_text(record)
        .ok_or_else(|| "unlock_native_ledger_encode".to_string())?;
    let path = native_dir.join(format!("ledger-{target_uid}"));
    let tmp_path = native_dir.join(format!(
        "ledger-{target_uid}.{}.{}.tmp",
        std::process::id(),
        Uuid::new_v4().simple()
    ));
    let write_res = (|| -> std::io::Result<()> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW);
        let mut f = opts.open(&tmp_path)?;
        f.write_all(body.as_bytes())?;
        f.sync_all()?;
        std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600))?;
        std::fs::rename(&tmp_path, &path)
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("unlock_native_ledger_write_failed:{e}"));
    }
    Ok(true)
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
fn save_unlock_attempt_ledger(state_dir: &Path, ledger: &UnlockAttemptLedger) -> Result<(), String> {
    use std::io::Write;

    if let Err(e) = std::fs::create_dir_all(state_dir) {
        return Err(format!("unlock_ledger_dir_failed:{e}"));
    }
    let path = unlock_attempts_file_path(state_dir);
    if let Ok(meta) = std::fs::symlink_metadata(&path) {
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err("unlock_ledger_unsafe".to_string());
        }
    }
    let tmp_path = state_dir.join(format!(
        "{COMPUTER_USE_UNLOCK_ATTEMPTS_FILE}.{}.{}.tmp",
        std::process::id(),
        Uuid::new_v4().simple()
    ));
    let body = serde_json::to_vec(ledger).map_err(|e| format!("unlock_ledger_encode:{e}"))?;
    let write_res = (|| -> std::io::Result<()> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true)
                .create_new(true)
                .mode(0o600)
                .custom_flags(libc::O_NOFOLLOW);
            let mut f = opts.open(&tmp_path)?;
            f.write_all(&body)?;
            f.sync_all()?;
            std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600))?;
        }
        #[cfg(not(unix))]
        {
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            let mut f = opts.open(&tmp_path)?;
            f.write_all(&body)?;
            f.sync_all()?;
        }
        std::fs::rename(&tmp_path, &path)
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("unlock_ledger_write_failed:{e}"));
    }
    Ok(())
}

#[derive(Debug, Clone)]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
struct UnlockLedgerConfig {
    native_ledger_dir: Option<PathBuf>,
    native_uid: Option<u32>,
    native_expected_owner_uid: u32,
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
impl UnlockLedgerConfig {
    fn platform_default() -> Self {
        #[cfg(target_os = "macos")]
        {
            use std::os::unix::fs::MetadataExt;
            let console_uid = std::fs::metadata("/dev/console")
                .ok()
                .map(|m| m.uid())
                .filter(|&u| u > 0);
            Self {
                native_ledger_dir: Some(PathBuf::from(MACOS_NATIVE_AUTOLOCK_DIR)),
                native_uid: console_uid,
                native_expected_owner_uid: 0,
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            Self {
                native_ledger_dir: None,
                native_uid: None,
                native_expected_owner_uid: 0,
            }
        }
    }
}

#[derive(Debug, Clone)]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
struct CombinedUnlockAttemptSnapshot {
    had_mcp_file: bool,
    prev_mcp: UnlockAttemptLedger,
    prev_native: Option<NativeAutoUnlockLedgerRecord>,
    effective_attempts: u32,
    effective_first_failure_ms: Option<u64>,
    is_locked_out: bool,
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
fn load_combined_unlock_attempt_snapshot(
    state_dir: &Path,
    cfg: &UnlockLedgerConfig,
    now_ms: u64,
) -> Result<CombinedUnlockAttemptSnapshot, String> {
    let (had_mcp_file, prev_mcp) = match load_unlock_attempt_ledger_strict(state_dir) {
        LedgerLoadOutcome::Absent => (false, UnlockAttemptLedger::default()),
        LedgerLoadOutcome::Present(l) => (true, l),
        LedgerLoadOutcome::FailClosed(err) => return Err(err),
    };

    #[cfg(unix)]
    let prev_native = match (&cfg.native_ledger_dir, cfg.native_uid) {
        (Some(dir), Some(uid)) => {
            match load_macos_native_ledger_strict(dir, uid, cfg.native_expected_owner_uid) {
                LedgerLoadOutcome::Absent => None,
                LedgerLoadOutcome::Present(rec) => Some(rec),
                LedgerLoadOutcome::FailClosed(err) => return Err(err),
            }
        }
        _ => None,
    };
    #[cfg(not(unix))]
    let prev_native: Option<NativeAutoUnlockLedgerRecord> = {
        let _ = cfg;
        None
    };

    let mcp_locked = prev_mcp.locked_until_ms.is_some_and(|u| now_ms < u);
    let native_locked = prev_native
        .as_ref()
        .is_some_and(|n| n.locked_out_until_ms > now_ms);
    if mcp_locked || native_locked {
        return Ok(CombinedUnlockAttemptSnapshot {
            had_mcp_file,
            prev_mcp,
            prev_native,
            effective_attempts: COMPUTER_USE_UNLOCK_SCREEN_MAX_ATTEMPTS,
            effective_first_failure_ms: Some(now_ms),
            is_locked_out: true,
        });
    }

    let mcp_expired_window = prev_mcp
        .first_failure_at_ms
        .is_some_and(|first| now_ms.saturating_sub(first) >= COMPUTER_USE_UNLOCK_SCREEN_LOCKOUT_MS);
    let mcp_expired_lock = prev_mcp.locked_until_ms.is_some_and(|u| now_ms >= u);
    let mcp_active = if mcp_expired_window || mcp_expired_lock {
        0
    } else {
        prev_mcp.failures
    };
    let mcp_first = if mcp_expired_window || mcp_expired_lock {
        None
    } else {
        prev_mcp.first_failure_at_ms
    };

    let native_active = prev_native.as_ref().map_or(0, |n| {
        if n.locked_out_until_ms > 0 && n.locked_out_until_ms <= now_ms {
            0
        } else {
            n.attempts
        }
    });
    let native_delta = native_active.saturating_sub(prev_mcp.synced_native_attempts);
    let effective_attempts = mcp_active.saturating_add(native_delta).max(native_active);

    Ok(CombinedUnlockAttemptSnapshot {
        had_mcp_file,
        prev_mcp,
        prev_native,
        effective_attempts,
        effective_first_failure_ms: mcp_first,
        is_locked_out: effective_attempts >= COMPUTER_USE_UNLOCK_SCREEN_MAX_ATTEMPTS,
    })
}

#[cfg(unix)]
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn remove_macos_native_ledger_if_present(
    native_dir: &Path,
    target_uid: u32,
    expected_owner_uid: u32,
) -> Result<(), String> {
    match inspect_unix_native_ledger_dir(native_dir, expected_owner_uid) {
        LedgerLoadOutcome::Absent => return Ok(()),
        LedgerLoadOutcome::FailClosed(err) => return Err(err),
        LedgerLoadOutcome::Present(()) => {}
    }
    let euid = unsafe { libc::geteuid() };
    if euid != expected_owner_uid {
        return Err("unlock_native_ledger_unprivileged".to_string());
    }
    let path = native_dir.join(format!("ledger-{target_uid}"));
    match std::fs::symlink_metadata(&path) {
        Ok(m) => {
            if m.file_type().is_symlink() || !m.is_file() {
                return Err("unlock_native_ledger_unsafe".to_string());
            }
            std::fs::remove_file(&path)
                .map_err(|e| format!("unlock_native_ledger_remove_failed:{e}"))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("unlock_native_ledger_remove_failed:{e}")),
    }
}

#[derive(Debug, Clone)]
#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
struct UnlockAttemptReceipt {
    snap: CombinedUnlockAttemptSnapshot,
    native_written: bool,
    written_native_attempts: u32,
    written_native_nonce: String,
    mcp_written: bool,
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
fn restore_native_ledger_from_parts(
    cfg: &UnlockLedgerConfig,
    prev_native: &Option<NativeAutoUnlockLedgerRecord>,
    written_attempts: u32,
    written_nonce: &str,
) -> Result<(), String> {
    #[cfg(unix)]
    if let (Some(dir), Some(uid)) = (&cfg.native_ledger_dir, cfg.native_uid) {
        match load_macos_native_ledger_strict(dir, uid, cfg.native_expected_owner_uid) {
            LedgerLoadOutcome::Present(current) => {
                // Avoid clobbering concurrent updates from another writer (e.g. native SecurityAgent).
                if current.attempts != written_attempts || current.last_nonce != written_nonce {
                    return Ok(());
                }
            }
            LedgerLoadOutcome::Absent => return Ok(()),
            LedgerLoadOutcome::FailClosed(err) => return Err(err),
        }
        match prev_native {
            Some(prev_nat) => {
                save_macos_native_ledger(dir, uid, cfg.native_expected_owner_uid, prev_nat)?;
            }
            None => {
                remove_macos_native_ledger_if_present(dir, uid, cfg.native_expected_owner_uid)?;
            }
        }
    }
    #[cfg(not(unix))]
    let _ = (cfg, prev_native, written_attempts, written_nonce);
    Ok(())
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
fn persist_recorded_unlock_attempt(
    state_dir: &Path,
    cfg: &UnlockLedgerConfig,
    snap: &CombinedUnlockAttemptSnapshot,
    now_ms: u64,
) -> Result<UnlockAttemptReceipt, String> {
    let next_attempts = snap.effective_attempts.saturating_add(1);
    let next_locked_until = if next_attempts >= COMPUTER_USE_UNLOCK_SCREEN_MAX_ATTEMPTS {
        Some(now_ms.saturating_add(COMPUTER_USE_UNLOCK_SCREEN_LOCKOUT_MS))
    } else {
        None
    };
    let written_nonce = snap
        .prev_native
        .as_ref()
        .map(|n| n.last_nonce.clone())
        .unwrap_or_else(|| "mcp-unlock".to_string());
    #[cfg(unix)]
    let native_written = if let (Some(dir), Some(uid)) = (&cfg.native_ledger_dir, cfg.native_uid) {
        let next_native = NativeAutoUnlockLedgerRecord {
            attempts: next_attempts,
            locked_out_until_ms: next_locked_until.unwrap_or(0),
            last_nonce: written_nonce.clone(),
        };
        save_macos_native_ledger(dir, uid, cfg.native_expected_owner_uid, &next_native)?
    } else {
        false
    };
    #[cfg(not(unix))]
    let native_written = {
        let _ = cfg;
        false
    };

    let next_mcp = UnlockAttemptLedger {
        failures: next_attempts,
        first_failure_at_ms: Some(snap.effective_first_failure_ms.unwrap_or(now_ms)),
        locked_until_ms: next_locked_until,
        synced_native_attempts: if native_written { next_attempts } else { 0 },
    };
    if let Err(mcp_err) = save_unlock_attempt_ledger(state_dir, &next_mcp) {
        if native_written {
            if let Err(comp_err) = restore_native_ledger_from_parts(
                cfg,
                &snap.prev_native,
                next_attempts,
                &written_nonce,
            ) {
                return Err(format!("{mcp_err};rollback_failed:{comp_err}"));
            }
        }
        return Err(mcp_err);
    }
    Ok(UnlockAttemptReceipt {
        snap: snap.clone(),
        native_written,
        written_native_attempts: next_attempts,
        written_native_nonce: written_nonce,
        mcp_written: true,
    })
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
fn restore_unlock_attempt_snapshot(
    state_dir: &Path,
    cfg: &UnlockLedgerConfig,
    receipt: &UnlockAttemptReceipt,
) -> Result<(), String> {
    let mut errs: Vec<String> = Vec::new();
    if receipt.mcp_written {
        let res = if receipt.snap.had_mcp_file {
            save_unlock_attempt_ledger(state_dir, &receipt.snap.prev_mcp)
        } else {
            let p = unlock_attempts_file_path(state_dir);
            match std::fs::symlink_metadata(&p) {
                Ok(m) if m.file_type().is_symlink() || !m.is_file() => {
                    Err("unlock_ledger_unsafe".to_string())
                }
                Ok(_) => std::fs::remove_file(&p)
                    .map_err(|e| format!("unlock_ledger_remove_failed:{e}")),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(format!("unlock_ledger_remove_failed:{e}")),
            }
        };
        if let Err(e) = res {
            errs.push(e);
        }
    }
    if receipt.native_written {
        if let Err(e) = restore_native_ledger_from_parts(
            cfg,
            &receipt.snap.prev_native,
            receipt.written_native_attempts,
            &receipt.written_native_nonce,
        ) {
            errs.push(e);
        }
    }
    if errs.is_empty() {
        Ok(())
    } else {
        Err(format!("unlock_ledger_rollback_failed:{}", errs.join(";")))
    }
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
fn clear_unlock_attempt_ledger(state_dir: &Path, cfg: &UnlockLedgerConfig) {
    let path = unlock_attempts_file_path(state_dir);
    let _ = std::fs::remove_file(path);
    #[cfg(unix)]
    if let (Some(dir), Some(uid)) = (&cfg.native_ledger_dir, cfg.native_uid) {
        if let LedgerLoadOutcome::Present(prev_nat) =
            load_macos_native_ledger_strict(dir, uid, cfg.native_expected_owner_uid)
        {
            let reset = NativeAutoUnlockLedgerRecord {
                attempts: 0,
                locked_out_until_ms: 0,
                last_nonce: prev_nat.last_nonce,
            };
            let _ = save_macos_native_ledger(dir, uid, cfg.native_expected_owner_uid, &reset);
        }
    }
    #[cfg(not(unix))]
    let _ = cfg;
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
fn parse_macos_readiness_unlock_state(stdout: &str) -> UnlockPlatformState {
    let Ok(val) = serde_json::from_str::<Value>(stdout) else {
        return UnlockPlatformState::Unavailable("auto_unlock_readiness_invalid".to_string());
    };
    let state = val
        .get("sessionState")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if state == "active_unlocked" {
        return UnlockPlatformState::Unlocked;
    }
    if state == "inactive" || state.is_empty() {
        return UnlockPlatformState::Inactive;
    }
    if val.get("accessibility").and_then(|v| v.as_bool()) == Some(false) {
        return UnlockPlatformState::Unavailable(
            "auto_unlock_accessibility_unavailable".to_string(),
        );
    }
    UnlockPlatformState::Locked
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
fn unlock_success_payload(unlocked: bool, already_unlocked: bool) -> ComputerUseResultPayload {
    let text = json!({
        "ok": true,
        "unlocked": unlocked,
        "alreadyUnlocked": already_unlocked,
    })
    .to_string();
    ComputerUseResultPayload::success(vec![json!({ "type": "text", "text": text })], false)
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
struct UnlockProbeResult {
    state: UnlockPlatformState,
    reaper: Option<tokio::task::JoinHandle<()>>,
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
struct UnlockConfigResult {
    configured: Result<bool, String>,
    reaper: Option<tokio::task::JoinHandle<()>>,
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
struct UnlockPerformResult {
    outcome: UnlockPerformOutcome,
    reaper: Option<tokio::task::JoinHandle<()>>,
}

#[cfg(test)]
trait TestUnlockBackend: Send + Sync {
    fn probe_state<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPlatformState> + Send + 'a>>;
    fn probe_state_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockProbeResult> + Send + 'a>> {
        let fut = self.probe_state(deadline, cancel_rx);
        Box::pin(async move {
            UnlockProbeResult {
                state: fut.await,
                reaper: None,
            }
        })
    }
    fn is_configured<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<bool, String>> + Send + 'a>>;
    fn is_configured_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockConfigResult> + Send + 'a>> {
        let fut = self.is_configured(deadline, cancel_rx);
        Box::pin(async move {
            UnlockConfigResult {
                configured: fut.await,
                reaper: None,
            }
        })
    }
    fn perform_unlock<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformOutcome> + Send + 'a>>;
    fn perform_unlock_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformResult> + Send + 'a>> {
        let fut = self.perform_unlock(deadline, cancel_rx);
        Box::pin(async move {
            UnlockPerformResult {
                outcome: fut.await,
                reaper: None,
            }
        })
    }
    fn now_ms(&self) -> u64 {
        now_unix_ms()
    }
    fn now_instant(&self) -> Instant {
        Instant::now()
    }
    fn poll_interval(&self) -> Duration {
        Duration::from_millis(10)
    }
    fn ledger_config(&self) -> UnlockLedgerConfig {
        UnlockLedgerConfig {
            native_ledger_dir: None,
            native_uid: None,
            native_expected_owner_uid: 0,
        }
    }
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
trait UnlockBackend: Send + Sync {
    fn probe_state_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockProbeResult> + Send + 'a>>;
    fn is_configured_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockConfigResult> + Send + 'a>>;
    fn perform_unlock_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformResult> + Send + 'a>>;
    fn now_ms(&self) -> u64 {
        now_unix_ms()
    }
    fn now_instant(&self) -> Instant {
        Instant::now()
    }
    fn poll_interval(&self) -> Duration {
        Duration::from_millis(COMPUTER_USE_UNLOCK_POLL_INTERVAL_MS)
    }
    fn ledger_config(&self) -> UnlockLedgerConfig {
        UnlockLedgerConfig::platform_default()
    }
}

#[cfg(test)]
struct TestUnlockBackendAdapter(Arc<dyn TestUnlockBackend>);

#[cfg(test)]
impl UnlockBackend for TestUnlockBackendAdapter {
    fn probe_state_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockProbeResult> + Send + 'a>> {
        self.0.probe_state_tracked(deadline, cancel_rx)
    }
    fn is_configured_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockConfigResult> + Send + 'a>> {
        self.0.is_configured_tracked(deadline, cancel_rx)
    }
    fn perform_unlock_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformResult> + Send + 'a>> {
        self.0.perform_unlock_tracked(deadline, cancel_rx)
    }
    fn now_ms(&self) -> u64 {
        self.0.now_ms()
    }
    fn now_instant(&self) -> Instant {
        self.0.now_instant()
    }
    fn poll_interval(&self) -> Duration {
        self.0.poll_interval()
    }
    fn ledger_config(&self) -> UnlockLedgerConfig {
        self.0.ledger_config()
    }
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn resolve_verified_rd_worker_exe(state_dir: &Path) -> Result<PathBuf, String> {
    let feature_enabled = crate::remote_desktop::is_remote_desktop_feature_enabled();
    let override_exe = std::env::var("IMCODES_REMOTE_DESKTOP_WORKER_EXE")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    crate::remote_desktop::artifact::verify_worker_executable_for_launch(
        state_dir,
        feature_enabled,
        override_exe.as_deref(),
    )
    .map_err(|_| "unlock_worker_unavailable".to_string())
}

#[cfg(any(target_os = "windows", test))]
fn map_windows_config_run_to_result(
    run: crate::remote_desktop::windows_session::WindowsUnlockRunResult,
) -> UnlockConfigResult {
    use crate::remote_desktop::windows_session::WindowsUnlockRunOutcome;
    let configured = match run.outcome {
        WindowsUnlockRunOutcome::Exited(0) => Ok(true),
        WindowsUnlockRunOutcome::Exited(22) => Ok(false),
        WindowsUnlockRunOutcome::Exited(2) => Err("unlock_worker_unsupported".to_string()),
        WindowsUnlockRunOutcome::Exited(_) => Err("unlock_state_check_failed".to_string()),
        WindowsUnlockRunOutcome::NotLaunched(r) | WindowsUnlockRunOutcome::FailedAfterLaunch(r) => {
            Err(r)
        }
        WindowsUnlockRunOutcome::CancelledAfterLaunch => Err("authority_revoked".to_string()),
        WindowsUnlockRunOutcome::TimedOutAfterLaunch => Err("unlock_timeout".to_string()),
    };
    UnlockConfigResult {
        configured,
        reaper: run.reaper,
    }
}

#[cfg(any(target_os = "windows", test))]
fn map_windows_perform_run_to_result(
    run: crate::remote_desktop::windows_session::WindowsUnlockRunResult,
) -> UnlockPerformResult {
    use crate::remote_desktop::windows_session::WindowsUnlockRunOutcome;
    let outcome = match run.outcome {
        WindowsUnlockRunOutcome::Exited(0) => UnlockPerformOutcome::Dispatched,
        WindowsUnlockRunOutcome::Exited(20) => UnlockPerformOutcome::AlreadyUnlocked,
        WindowsUnlockRunOutcome::Exited(22) => UnlockPerformOutcome::NotConfigured,
        WindowsUnlockRunOutcome::Exited(2) => UnlockPerformOutcome::WorkerUnsupported,
        WindowsUnlockRunOutcome::Exited(18) => {
            UnlockPerformOutcome::NotAttempted("unlock_requires_system_service".to_string())
        }
        WindowsUnlockRunOutcome::Exited(24) => {
            UnlockPerformOutcome::NotAttempted("unlock_signin_desktop_unavailable".to_string())
        }
        WindowsUnlockRunOutcome::Exited(_) => {
            UnlockPerformOutcome::AttemptedFailed("unlock_worker_failed".to_string())
        }
        WindowsUnlockRunOutcome::NotLaunched(r) => UnlockPerformOutcome::NotAttempted(r),
        WindowsUnlockRunOutcome::FailedAfterLaunch(e) => UnlockPerformOutcome::AttemptedFailed(e),
        WindowsUnlockRunOutcome::CancelledAfterLaunch => {
            UnlockPerformOutcome::AttemptedFailed("authority_revoked".to_string())
        }
        WindowsUnlockRunOutcome::TimedOutAfterLaunch => {
            UnlockPerformOutcome::AttemptedFailed("unlock_timeout".to_string())
        }
    };
    UnlockPerformResult {
        outcome,
        reaper: run.reaper,
    }
}

#[cfg(target_os = "windows")]
struct WindowsUnlockBackend {
    worker_exe: PathBuf,
}

#[cfg(target_os = "windows")]
impl UnlockBackend for WindowsUnlockBackend {
    fn probe_state_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockProbeResult> + Send + 'a>> {
        Box::pin(async move {
            let mut fut = tokio::task::spawn_blocking(
                crate::remote_desktop::windows_session::query_console_session_locked,
            );
            let await_or_handoff = |handle: tokio::task::JoinHandle<Result<Option<bool>, String>>| async move {
                let mut h = handle;
                match tokio::time::timeout(Duration::from_secs(3), &mut h).await {
                    Ok(_) => None,
                    Err(_) => Some(tokio::spawn(async move {
                        let _ = h.await;
                    })),
                }
            };
            tokio::select! {
                _ = wait_cancel_changed(cancel_rx) => UnlockProbeResult {
                    state: UnlockPlatformState::Unavailable("authority_revoked".to_string()),
                    reaper: await_or_handoff(fut).await,
                },
                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => UnlockProbeResult {
                    state: UnlockPlatformState::Unavailable("unlock_timeout".to_string()),
                    reaper: await_or_handoff(fut).await,
                },
                res = &mut fut => UnlockProbeResult {
                    state: match res {
                        Ok(Ok(Some(false))) => UnlockPlatformState::Unlocked,
                        Ok(Ok(Some(true))) | Ok(Ok(None)) => UnlockPlatformState::Locked,
                        Ok(Err(e)) => UnlockPlatformState::Unavailable(e),
                        Err(_) => UnlockPlatformState::Unavailable("unlock_probe_failed".to_string()),
                    },
                    reaper: None,
                },
            }
        })
    }

    fn is_configured_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockConfigResult> + Send + 'a>> {
        Box::pin(async move {
            let probe_deadline = deadline.min(Instant::now() + Duration::from_secs(5));
            let run = crate::remote_desktop::windows_session::run_windows_unlock_worker_flag(
                &self.worker_exe,
                "--unlock-secret-state",
                probe_deadline,
                cancel_rx,
            )
            .await;
            map_windows_config_run_to_result(run)
        })
    }

    fn perform_unlock_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformResult> + Send + 'a>> {
        Box::pin(async move {
            let run = crate::remote_desktop::windows_session::run_windows_unlock_worker_flag(
                &self.worker_exe,
                "--perform-auto-unlock",
                deadline,
                cancel_rx,
            )
            .await;
            map_windows_perform_run_to_result(run)
        })
    }
}

#[cfg(target_os = "macos")]
struct MacosUnlockBackend {
    worker_exe: PathBuf,
    unlock_dir: PathBuf,
}

#[cfg(target_os = "macos")]
impl UnlockBackend for MacosUnlockBackend {
    fn probe_state_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockProbeResult> + Send + 'a>> {
        use crate::remote_desktop::ipc::UnixOneShotError;
        Box::pin(async move {
            let probe_deadline = deadline.min(Instant::now() + Duration::from_secs(5));
            let run = crate::remote_desktop::ipc::run_macos_worker_one_shot(
                &self.worker_exe,
                "--imcodes-readiness-v1",
                None,
                probe_deadline,
                cancel_rx,
            )
            .await;
            let state = match run.output {
                Ok(out) => {
                    if out.status_code == 64 {
                        UnlockPlatformState::Unavailable("unlock_worker_unsupported".to_string())
                    } else if out.status_code != 0 && out.stdout.is_empty() {
                        UnlockPlatformState::Unavailable("unlock_readiness_failed".to_string())
                    } else {
                        parse_macos_readiness_unlock_state(&out.stdout)
                    }
                }
                Err(UnixOneShotError::NotLaunched(e)) | Err(UnixOneShotError::FailedAfterLaunch(e)) => {
                    UnlockPlatformState::Unavailable(e)
                }
                Err(UnixOneShotError::CancelledAfterLaunch) => {
                    UnlockPlatformState::Unavailable("authority_revoked".to_string())
                }
                Err(UnixOneShotError::TimedOutAfterLaunch) => {
                    UnlockPlatformState::Unavailable("unlock_timeout".to_string())
                }
            };
            UnlockProbeResult {
                state,
                reaper: run.reaper,
            }
        })
    }

    fn is_configured_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockConfigResult> + Send + 'a>> {
        Box::pin(async move {
            if cancel_rx.has_changed().unwrap_or(false) {
                return UnlockConfigResult {
                    configured: Err("authority_revoked".to_string()),
                    reaper: None,
                };
            }
            if Instant::now() >= deadline {
                return UnlockConfigResult {
                    configured: Err("unlock_timeout".to_string()),
                    reaper: None,
                };
            }
            UnlockConfigResult {
                configured: Ok(crate::remote_desktop::ipc::read_macos_unlock_secret(&self.unlock_dir, false).0),
                reaper: None,
            }
        })
    }

    fn perform_unlock_tracked<'a>(
        &'a self,
        deadline: Instant,
        cancel_rx: &'a mut watch::Receiver<u64>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformResult> + Send + 'a>> {
        use crate::remote_desktop::ipc::UnixOneShotError;
        Box::pin(async move {
            if cancel_rx.has_changed().unwrap_or(false) {
                return UnlockPerformResult {
                    outcome: UnlockPerformOutcome::NotAttempted("authority_revoked".to_string()),
                    reaper: None,
                };
            }
            if Instant::now() >= deadline {
                return UnlockPerformResult {
                    outcome: UnlockPerformOutcome::NotAttempted("unlock_timeout".to_string()),
                    reaper: None,
                };
            }
            let Some(secret_bytes) =
                crate::remote_desktop::ipc::read_macos_unlock_secret_bytes(&self.unlock_dir)
            else {
                return UnlockPerformResult {
                    outcome: UnlockPerformOutcome::NotConfigured,
                    reaper: None,
                };
            };
            let run = crate::remote_desktop::ipc::run_macos_worker_one_shot(
                &self.worker_exe,
                "--imcodes-perform-auto-unlock-v1",
                Some(secret_bytes),
                deadline,
                cancel_rx,
            )
            .await;
            let outcome = match run.output {
                Ok(out) => match out.status_code {
                    0 => UnlockPerformOutcome::Dispatched,
                    20 => UnlockPerformOutcome::AlreadyUnlocked,
                    64 => UnlockPerformOutcome::WorkerUnsupported,
                    65 => UnlockPerformOutcome::NotConfigured,
                    69 => {
                        if out
                            .stderr
                            .contains("macos_sign_in_unlock_accessibility_unavailable")
                        {
                            UnlockPerformOutcome::NotAttempted(
                                "auto_unlock_accessibility_unavailable".to_string(),
                            )
                        } else if out.stderr.contains("macos_sign_in_unlock_session_inactive") {
                            UnlockPerformOutcome::NotAttempted(
                                "auto_unlock_session_inactive".to_string(),
                            )
                        } else {
                            UnlockPerformOutcome::NotAttempted("unlock_worker_unavailable".to_string())
                        }
                    }
                    _ => UnlockPerformOutcome::AttemptedFailed("unlock_worker_failed".to_string()),
                },
                Err(UnixOneShotError::NotLaunched(e)) => UnlockPerformOutcome::NotAttempted(e),
                Err(UnixOneShotError::CancelledAfterLaunch) => {
                    UnlockPerformOutcome::AttemptedFailed("authority_revoked".to_string())
                }
                Err(UnixOneShotError::TimedOutAfterLaunch) => {
                    UnlockPerformOutcome::AttemptedFailed("unlock_timeout".to_string())
                }
                Err(UnixOneShotError::FailedAfterLaunch(e)) => {
                    UnlockPerformOutcome::AttemptedFailed(e)
                }
            };
            UnlockPerformResult {
                outcome,
                reaper: run.reaper,
            }
        })
    }
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
fn handoff_unlock_reapers_to_guard(
    mut guard: Option<tokio::sync::OwnedMutexGuard<()>>,
    reapers: Vec<tokio::task::JoinHandle<()>>,
) {
    if reapers.is_empty() {
        return;
    }
    if let Some(held) = guard.take() {
        tokio::spawn(async move {
            let _keep_locked = held;
            for handle in reapers {
                let _ = handle.await;
            }
        });
    }
}

#[cfg_attr(
    not(any(target_os = "windows", target_os = "macos", test)),
    allow(dead_code)
)]
async fn execute_unlock_screen_flow(
    state_dir: &Path,
    backend: &dyn UnlockBackend,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
    guard: tokio::sync::OwnedMutexGuard<()>,
) -> ComputerUseResultPayload {
    struct UnlockFlowCleanup {
        guard: Option<tokio::sync::OwnedMutexGuard<()>>,
        reapers: Vec<tokio::task::JoinHandle<()>>,
    }
    impl Drop for UnlockFlowCleanup {
        fn drop(&mut self) {
            let reapers = std::mem::take(&mut self.reapers);
            handoff_unlock_reapers_to_guard(self.guard.take(), reapers);
        }
    }
    let mut cleanup = UnlockFlowCleanup {
        guard: Some(guard),
        reapers: Vec::new(),
    };

    if cancel_rx.has_changed().unwrap_or(false) {
        return ComputerUseResultPayload::failure("authority_revoked", false);
    }
    if backend.now_instant() >= deadline {
        return ComputerUseResultPayload::failure("unlock_timeout", true);
    }

    let initial_probe = backend.probe_state_tracked(deadline, cancel_rx).await;
    if let Some(r) = initial_probe.reaper {
        cleanup.reapers.push(r);
    }
    match initial_probe.state {
        UnlockPlatformState::Unlocked => {
            if backend.now_instant() > deadline {
                return ComputerUseResultPayload::failure("unlock_timeout", true);
            }
            return unlock_success_payload(false, true);
        }
        UnlockPlatformState::Inactive => {
            return ComputerUseResultPayload::failure("auto_unlock_session_inactive", false);
        }
        UnlockPlatformState::Unavailable(err) => {
            return ComputerUseResultPayload::failure(err.clone(), err.contains("timeout"));
        }
        UnlockPlatformState::Locked => {}
    }

    if cancel_rx.has_changed().unwrap_or(false) {
        return ComputerUseResultPayload::failure("authority_revoked", false);
    }
    if backend.now_instant() >= deadline {
        return ComputerUseResultPayload::failure("unlock_timeout", true);
    }

    let now_ms = backend.now_ms();
    let ledger_cfg = backend.ledger_config();
    let prev_snap = match load_combined_unlock_attempt_snapshot(state_dir, &ledger_cfg, now_ms) {
        Ok(s) => s,
        Err(err) => return ComputerUseResultPayload::failure(err, false),
    };
    if prev_snap.is_locked_out {
        return ComputerUseResultPayload::failure("unlock_rate_limited", false);
    }

    let cfg_check = backend.is_configured_tracked(deadline, cancel_rx).await;
    if let Some(r) = cfg_check.reaper {
        cleanup.reapers.push(r);
    }
    match cfg_check.configured {
        Ok(true) => {}
        Ok(false) => {
            return ComputerUseResultPayload::failure("auto_unlock_not_configured", false);
        }
        Err(err) => return ComputerUseResultPayload::failure(err.clone(), err.contains("timeout")),
    }

    if cancel_rx.has_changed().unwrap_or(false) {
        return ComputerUseResultPayload::failure("authority_revoked", false);
    }
    if backend.now_instant() >= deadline {
        return ComputerUseResultPayload::failure("unlock_timeout", true);
    }

    let receipt = match persist_recorded_unlock_attempt(state_dir, &ledger_cfg, &prev_snap, now_ms) {
        Ok(r) => r,
        Err(err) => return ComputerUseResultPayload::failure(err, false),
    };

    let perform_res = backend.perform_unlock_tracked(deadline, cancel_rx).await;
    if let Some(r) = perform_res.reaper {
        cleanup.reapers.push(r);
    }

    match perform_res.outcome {
        UnlockPerformOutcome::AlreadyUnlocked => {
            if let Err(err) = restore_unlock_attempt_snapshot(state_dir, &ledger_cfg, &receipt) {
                return ComputerUseResultPayload::failure(err, false);
            }
            unlock_success_payload(false, true)
        }
        UnlockPerformOutcome::NotConfigured => {
            if let Err(err) = restore_unlock_attempt_snapshot(state_dir, &ledger_cfg, &receipt) {
                return ComputerUseResultPayload::failure(format!("auto_unlock_not_configured:{err}"), false);
            }
            ComputerUseResultPayload::failure("auto_unlock_not_configured", false)
        }
        UnlockPerformOutcome::WorkerUnsupported => {
            if let Err(err) = restore_unlock_attempt_snapshot(state_dir, &ledger_cfg, &receipt) {
                return ComputerUseResultPayload::failure(format!("unlock_worker_unsupported:{err}"), false);
            }
            ComputerUseResultPayload::failure("unlock_worker_unsupported", false)
        }
        UnlockPerformOutcome::NotAttempted(err) => {
            let timed_out = err.contains("timeout");
            if let Err(rb_err) = restore_unlock_attempt_snapshot(state_dir, &ledger_cfg, &receipt) {
                return ComputerUseResultPayload::failure(format!("{err}:{rb_err}"), timed_out);
            }
            ComputerUseResultPayload::failure(err, timed_out)
        }
        UnlockPerformOutcome::AttemptedFailed(err) => {
            let timed_out = err.contains("timeout");
            ComputerUseResultPayload::failure(err, timed_out)
        }
        UnlockPerformOutcome::Dispatched => {
            let poll_limit =
                backend.now_instant() + Duration::from_millis(COMPUTER_USE_UNLOCK_POLL_MAX_MS);
            let poll_deadline = if deadline < poll_limit {
                deadline
            } else {
                poll_limit
            };
            let poll_step = backend.poll_interval();
            loop {
                if cancel_rx.has_changed().unwrap_or(false) {
                    return ComputerUseResultPayload::failure("authority_revoked", false);
                }
                let now_check = backend.now_instant();
                if now_check >= poll_deadline {
                    return ComputerUseResultPayload::failure(
                        "unlock_verification_failed",
                        now_check >= deadline,
                    );
                }
                let poll_probe = backend.probe_state_tracked(poll_deadline, cancel_rx).await;
                if let Some(r) = poll_probe.reaper {
                    cleanup.reapers.push(r);
                }
                match poll_probe.state {
                    UnlockPlatformState::Unlocked => {
                        let completed_at = backend.now_instant();
                        if completed_at > poll_deadline {
                            return ComputerUseResultPayload::failure(
                                "unlock_verification_failed",
                                completed_at >= deadline,
                            );
                        }
                        clear_unlock_attempt_ledger(state_dir, &ledger_cfg);
                        return unlock_success_payload(true, false);
                    }
                    UnlockPlatformState::Inactive => {
                        return ComputerUseResultPayload::failure(
                            "auto_unlock_session_inactive",
                            false,
                        );
                    }
                    UnlockPlatformState::Unavailable(err) => {
                        let timed_out = err.contains("timeout");
                        return ComputerUseResultPayload::failure(err, timed_out);
                    }
                    UnlockPlatformState::Locked => {}
                }
                let now_after = backend.now_instant();
                if now_after >= poll_deadline {
                    return ComputerUseResultPayload::failure(
                        "unlock_verification_failed",
                        now_after >= deadline,
                    );
                }
                let sleep_for = poll_deadline.saturating_duration_since(now_after).min(poll_step);
                tokio::select! {
                    _ = wait_cancel_changed(cancel_rx) => {
                        return ComputerUseResultPayload::failure("authority_revoked", false);
                    }
                    _ = tokio::time::sleep(sleep_for) => {}
                }
            }
        }
    }
}

impl ComputerUseManager {
    async fn acquire_owned_mutex_with_deadline<T>(
        mutex: &Arc<Mutex<T>>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
        timeout_err: &str,
    ) -> Result<tokio::sync::OwnedMutexGuard<T>, (&'static str, String)> {
        tokio::select! {
            _ = wait_cancel_changed(cancel_rx) => Err(("authority_revoked", "authority_revoked".to_string())),
            res = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), Arc::clone(mutex).lock_owned()) => {
                match res {
                    Ok(g) => Ok(g),
                    Err(_) => Err(("timeout", timeout_err.to_string())),
                }
            }
        }
    }

    async fn run_unlock_screen(
        &self,
        deadline: Instant,
        mut cancel_rx: watch::Receiver<u64>,
    ) -> ComputerUseResultPayload {
        let guard = match Self::acquire_owned_mutex_with_deadline(
            &self.unlock_mutex,
            deadline,
            &mut cancel_rx,
            "unlock_timeout",
        )
        .await
        {
            Ok(g) => g,
            Err(("authority_revoked", msg)) => return ComputerUseResultPayload::failure(msg, false),
            Err((_, msg)) => return ComputerUseResultPayload::failure(msg, true),
        };

        let Some(ref state_dir) = self.state_dir else {
            return ComputerUseResultPayload::failure("unlock_state_dir_unavailable", false);
        };

        #[cfg(test)]
        if let Some(ref mock) = self.test_unlock_backend {
            let adapter = TestUnlockBackendAdapter(Arc::clone(mock));
            return execute_unlock_screen_flow(state_dir, &adapter, deadline, &mut cancel_rx, guard).await;
        }

        #[cfg(target_os = "windows")]
        {
            let worker_exe = match resolve_verified_rd_worker_exe(state_dir) {
                Ok(p) => p,
                Err(e) => return ComputerUseResultPayload::failure(e, false),
            };
            let backend = WindowsUnlockBackend { worker_exe };
            return execute_unlock_screen_flow(state_dir, &backend, deadline, &mut cancel_rx, guard).await;
        }

        #[cfg(target_os = "macos")]
        {
            let worker_exe = match resolve_verified_rd_worker_exe(state_dir) {
                Ok(p) => p,
                Err(e) => return ComputerUseResultPayload::failure(e, false),
            };
            let unlock_dir =
                state_dir.join(crate::remote_desktop::ipc::MACOS_UNLOCK_SECRET_DIR);
            let backend = MacosUnlockBackend {
                worker_exe,
                unlock_dir,
            };
            return execute_unlock_screen_flow(state_dir, &backend, deadline, &mut cancel_rx, guard).await;
        }

        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            let _ = (state_dir, guard);
            ComputerUseResultPayload::failure("unsupported_platform", false)
        }
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    pub(crate) static TEST_OCU_ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    #[test]
    fn validates_computer_use_frames_and_rejects_bad_tool_args_and_timeouts() {
        // 1. Unknown tool with valid correlationId returns structured error metadata
        let bad_tool = json!({
            "type": "computer.use",
            "correlationId": "corr_bad_tool_01",
            "tool": "drop_table",
            "arguments": {},
        });
        let err = validate_computer_use_frame(&bad_tool).unwrap_err();
        assert_eq!(err.0.as_deref(), Some("corr_bad_tool_01"));
        assert_eq!(err.2, "invalid_tool");

        // 2. Oversized arguments > 64 KiB
        let big = "x".repeat(COMPUTER_USE_MAX_ARGUMENT_BYTES + 100);
        let big_args = json!({
            "type": "computer.use",
            "correlationId": "corr_big_args_01",
            "tool": "shell_session1",
            "arguments": { "command": big },
        });
        let err = validate_computer_use_frame(&big_args).unwrap_err();
        assert_eq!(err.0.as_deref(), Some("corr_big_args_01"));
        assert_eq!(err.2, "arguments_too_large");

        // 3. Timeout below min or above max for GUI tool vs shell_session1
        let low_t = json!({
            "type": "computer.use",
            "correlationId": "corr_low_time_01",
            "tool": "browser_open",
            "timeoutMs": 500,
        });
        assert_eq!(validate_computer_use_frame(&low_t).unwrap_err().2, "invalid_timeoutMs");

        let high_gui_t = json!({
            "type": "computer.use",
            "correlationId": "corr_high_gui_01",
            "tool": "browser_open",
            "timeoutMs": COMPUTER_USE_MAX_TIMEOUT_MS + 1,
        });
        assert_eq!(validate_computer_use_frame(&high_gui_t).unwrap_err().2, "invalid_timeoutMs");

        let valid_shell_t = json!({
            "type": "computer.use",
            "correlationId": "corr_shell_long_01",
            "tool": "shell_session1",
            "arguments": { "command": "echo hi" },
            "timeoutMs": 300_000,
        });
        let parsed = validate_computer_use_frame(&valid_shell_t).unwrap();
        assert_eq!(parsed.timeout_ms, 300_000);
        assert_eq!(parsed.tool, "shell_session1");
    }

    #[test]
    fn linux_display_detection_avoids_headless_when_gui_display_is_available() {
        let dir = Path::new("/tmp/test-browser-profile");
        let empty = Map::new();

        let with_display = build_browser_launch_args_for_display(dir, &empty, true, true, 9222);
        assert!(
            !with_display.iter().any(|a| a == "--headless=new"),
            "GUI display must NOT pass --headless=new: {with_display:?}"
        );
        assert!(with_display.iter().any(|a| a == "--no-sandbox"));
        assert!(with_display.iter().any(|a| a == "--remote-debugging-port=9222"));

        let no_display = build_browser_launch_args_for_display(dir, &empty, true, false, 9223);
        assert!(
            no_display.iter().any(|a| a == "--headless=new"),
            "missing GUI display on Linux must fall back to --headless=new: {no_display:?}"
        );

        let mut explicit_headless = Map::new();
        explicit_headless.insert("headless".to_string(), json!(true));
        let forced = build_browser_launch_args_for_display(dir, &explicit_headless, true, true, 9224);
        assert!(forced.iter().any(|a| a == "--headless=new"));
    }

    #[test]
    fn macos_responsible_app_keeps_aidesk_agent_entry_and_validates_legacy_helper_for_darwin_21_22() {
        assert_eq!(parse_darwin_major_version("21.6.0"), Some(21));
        assert_eq!(parse_darwin_major_version("22.5.0"), Some(22));
        assert_eq!(parse_darwin_major_version("23.0.0"), Some(23));
        assert_eq!(parse_darwin_major_version("24.1.0"), Some(24));
        assert_eq!(parse_darwin_major_version("invalid"), None);

        assert_eq!(macos_required_helper_name(Some("21.6.0")), "OpenComputerUseLegacy");
        assert_eq!(macos_required_helper_name(Some("22.4.0")), "OpenComputerUseLegacy");
        assert_eq!(macos_required_helper_name(Some("23.0.0")), "OpenComputerUse");
        assert_eq!(macos_required_helper_name(Some("24.1.0")), "OpenComputerUse");

        let cands = macos_open_computer_use_candidates(None, None, None);
        let cand_strs: Vec<String> = cands
            .iter()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .collect();
        // Always launch Contents/MacOS/aidesk-agent (TCC responsible process) — never Contents/Helpers/* directly!
        assert_eq!(
            cand_strs[0],
            "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent"
        );
        assert!(cand_strs.iter().any(|p| p.ends_with(
            "/Library/Application Support/imcodes-node-computer-use/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent"
        )));
        assert!(cand_strs.iter().any(|p| p.ends_with(
            "/Library/Application Support/imcodes-node-computer-use/Open Computer Use.app/Contents/MacOS/OpenComputerUse"
        )));
        assert!(
            !cand_strs.iter().any(|p| p.contains("Contents/Helpers/")),
            "must never bypass responsible .app by launching Contents/Helpers/* directly: {cand_strs:?}"
        );

        let dir = std::env::temp_dir().join(format!("imcodes_macos_bundle_test_{}", Uuid::new_v4()));
        let helpers = dir.join("Contents").join("Helpers");
        std::fs::create_dir_all(&helpers).unwrap();
        assert!(!macos_aidesk_bundle_has_required_helper(&dir, Some("21.6.0")));
        assert!(!macos_aidesk_bundle_has_required_helper(&dir, Some("22.5.0")));
        assert!(macos_aidesk_bundle_has_required_helper(&dir, Some("23.2.0")));
        std::fs::write(helpers.join("OpenComputerUseLegacy"), b"stub").unwrap();
        assert!(macos_aidesk_bundle_has_required_helper(&dir, Some("21.6.0")));
        assert!(macos_aidesk_bundle_has_required_helper(&dir, Some("22.5.0")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn dispatch_handles_shell_bad_tool_and_missing_ocu_helper_fast() {
        let mgr = Arc::new(ComputerUseManager::new());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // 1. Validation failure always returns computer.use_result promptly
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_test_bad_01",
                "tool": "nonexistent_tool",
                "arguments": {},
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let bad_reply = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(bad_reply["type"], COMPUTER_USE_RESULT_MSG);
        assert_eq!(bad_reply["correlationId"], "corr_test_bad_01");
        assert_eq!(bad_reply["ok"], false);
        assert_eq!(bad_reply["error"], "invalid_tool");

        // 2. shell_session1 executes and returns structured exitCode & stdout
        // Allow ample room for cold PowerShell CLR startup on contended Windows CI runners,
        // and keep the outer recv deadline strictly above `timeoutMs`.
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_test_shell_01",
                "tool": "shell_session1",
                "arguments": { "command": "echo cu_ok_123" },
                "timeoutMs": 15000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let sh_reply = tokio::time::timeout(Duration::from_secs(20), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(sh_reply["type"], COMPUTER_USE_RESULT_MSG);
        assert_eq!(sh_reply["correlationId"], "corr_test_shell_01");
        assert_eq!(sh_reply["ok"], true, "{sh_reply}");
        let body: Value = serde_json::from_str(sh_reply["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(body["exitCode"], 0);
        assert!(body["stdout"].as_str().unwrap().contains("cu_ok_123"));

        // 3. shell_session1 timeout enforces deadline and sets timedOut = true
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_test_shell_to",
                "tool": "shell_session1",
                "arguments": { "command": "sleep 5" },
                "timeoutMs": 1000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let to_reply = tokio::time::timeout(Duration::from_secs(6), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(to_reply["ok"], false);
        assert_eq!(to_reply["timedOut"], true);

        // 4. Missing open-computer-use helper fails fast with open_computer_use_helper_unavailable
        let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
        let prev_override = std::env::var_os("IMCODES_COMPUTER_USE_EXE");
        std::env::set_var("IMCODES_COMPUTER_USE_EXE", "/nonexistent/open-computer-use-missing");
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_test_ocu_miss",
                "tool": "list_apps",
                "arguments": {},
                "timeoutMs": 5000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let ocu_reply = tokio::time::timeout(Duration::from_secs(8), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        if let Some(prev) = prev_override {
            std::env::set_var("IMCODES_COMPUTER_USE_EXE", prev);
        } else {
            std::env::remove_var("IMCODES_COMPUTER_USE_EXE");
        }
        assert_eq!(ocu_reply["ok"], false);
        assert_eq!(ocu_reply["error"], "open_computer_use_helper_unavailable");
    }

    #[tokio::test]
    async fn browser_cdp_tools_open_navigate_snapshot_click_evaluate_close_and_timeout_cleanly() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ws_endpoint = format!("ws://127.0.0.1:{}/devtools/page/p1", addr.port());
        let http_base = format!("http://127.0.0.1:{}", addr.port());
        let ws_endpoint_c = ws_endpoint.clone();
        let hang_mode = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let hang_mode_c = Arc::clone(&hang_mode);

        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let ws_ep = ws_endpoint_c.clone();
                let hang = Arc::clone(&hang_mode_c);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    if req.to_ascii_lowercase().contains("upgrade: websocket") {
                        let key = req
                            .lines()
                            .find_map(|l| {
                                let (k, v) = l.split_once(':')?;
                                k.eq_ignore_ascii_case("sec-websocket-key").then(|| v.trim().to_string())
                            })
                            .unwrap_or_default();
                        let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
                        let hs = format!(
                            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                        );
                        if stream.write_all(hs.as_bytes()).await.is_err() {
                            return;
                        }
                        let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                            stream,
                            tokio_tungstenite::tungstenite::protocol::Role::Server,
                            None,
                        )
                        .await;
                        while let Some(Ok(msg)) = ws.next().await {
                            let Message::Text(txt) = msg else { continue };
                            let Ok(val) = serde_json::from_str::<Value>(&txt) else { continue };
                            let id = val["id"].as_u64().unwrap_or(0);
                            let method = val["method"].as_str().unwrap_or("");
                            if method == "Page.navigate" && hang.load(std::sync::atomic::Ordering::SeqCst) {
                                // Simulate hanging URL: acknowledge Page.navigate, never emit Page.loadEventFired
                                let resp = json!({ "id": id, "result": { "frameId": "f1" } });
                                let _ = ws.send(Message::Text(resp.to_string().into())).await;
                                continue;
                            }
                            let result = match method {
                                "Page.enable" | "Runtime.enable" | "Emulation.setUserAgentOverride" => json!({}),
                                "Page.navigate" => {
                                    let resp = json!({ "id": id, "result": { "frameId": "f1" } });
                                    let _ = ws.send(Message::Text(resp.to_string().into())).await;
                                    let ev = json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } });
                                    let _ = ws.send(Message::Text(ev.to_string().into())).await;
                                    continue;
                                }
                                "Runtime.evaluate" => {
                                    let expr = val["params"]["expression"].as_str().unwrap_or("");
                                    if expr.contains("document.querySelectorAll") {
                                        json!({
                                            "result": {
                                                "value": {
                                                    "url": "https://example.test/",
                                                    "title": "Example",
                                                    "visibleText": "Hello Mock",
                                                    "elements": []
                                                }
                                            }
                                        })
                                    } else if expr.contains("'click'") {
                                        json!({ "result": { "value": true } })
                                    } else {
                                        json!({ "result": { "value": 42 } })
                                    }
                                }
                                "Browser.close" => json!({}),
                                _ => json!({}),
                            };
                            let resp = json!({ "id": id, "result": result });
                            if ws.send(Message::Text(resp.to_string().into())).await.is_err() {
                                break;
                            }
                        }
                        return;
                    }
                    let (status, body) = if req.contains("GET /json/version") {
                        ("200 OK", json!({ "User-Agent": "HeadlessChrome/130.0.0.0" }))
                    } else if req.contains("/json/new") {
                        ("200 OK", json!({ "webSocketDebuggerUrl": ws_ep }))
                    } else {
                        ("404 Not Found", json!({}))
                    };
                    let body_str = serde_json::to_string(&body).unwrap();
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body_str.len(),
                        body_str
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let mgr = Arc::new(ComputerUseManager::new());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // 1. browser_open + navigate + snapshot
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_cdp_open_01",
                "tool": "browser_open",
                "arguments": { "cdpEndpoint": http_base, "url": "https://example.test/" },
                "timeoutMs": 5000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let open_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(open_res["ok"], true, "{open_res}");
        let snap: Value = serde_json::from_str(open_res["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(snap["title"], "Example");
        assert_eq!(snap["automation"]["cdpPort"], addr.port());

        // 2. browser_click
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_cdp_click_01",
                "tool": "browser_click",
                "arguments": { "selector": "button#go" },
                "timeoutMs": 5000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let click_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(click_res["ok"], true, "{click_res}");

        // 3. browser_evaluate
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_cdp_eval_01",
                "tool": "browser_evaluate",
                "arguments": { "script": "21 * 2" },
                "timeoutMs": 5000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let eval_res = tokio::time::timeout(Duration::from_secs(8), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(eval_res["ok"], true, "{eval_res}");
        assert_eq!(eval_res["content"][0]["text"], "42");

        // 4. browser_close
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_cdp_close_01",
                "tool": "browser_close",
                "arguments": {},
                "timeoutMs": 5000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let close_res = tokio::time::timeout(Duration::from_secs(8), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(close_res["ok"], true);

        // 5. Hanging URL strictly times out within timeoutMs with computer.use_result
        hang_mode.store(true, std::sync::atomic::Ordering::SeqCst);
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_cdp_hang_01",
                "tool": "browser_open",
                "arguments": { "cdpEndpoint": http_base, "url": "https://hanging.test/" },
                "timeoutMs": 1000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let hang_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(hang_res["ok"], false, "{hang_res}");
        assert_eq!(hang_res["timedOut"], true, "{hang_res}");

        srv.abort();
    }

    #[test]
    fn macos_archive_entries_reject_traversal_and_accept_aidesk_bundle() {
        assert_eq!(validate_macos_archive_entries(&[]).unwrap_err(), "computer_use_app_archive_empty");
        assert_eq!(
            validate_macos_archive_entries(&["aiDesk.to by IM.codes.app/../evil"]).unwrap_err(),
            "computer_use_app_archive_unsafe"
        );
        assert_eq!(
            validate_macos_archive_entries(&["/etc/passwd"]).unwrap_err(),
            "computer_use_app_archive_unsafe"
        );
        assert_eq!(
            validate_macos_archive_entries(&["aiDesk.to by IM.codes.app\\Contents"]).unwrap_err(),
            "computer_use_app_archive_unsafe"
        );
        assert_eq!(
            validate_macos_archive_entries(&[
                "aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent",
                "Open Computer Use.app/Contents/MacOS/OpenComputerUse",
            ])
            .unwrap_err(),
            "computer_use_app_archive_unsafe"
        );
        assert_eq!(
            validate_macos_archive_entries(&[
                "aiDesk.to by IM.codes.app/",
                "aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent",
                "aiDesk.to by IM.codes.app/Contents/Helpers/OpenComputerUseLegacy",
            ])
            .unwrap(),
            MACOS_AIDESK_APP_NAME
        );
    }

    #[test]
    fn sha256_marker_roundtrip_and_helper_reuse_check() {
        let dir = std::env::temp_dir().join(format!("imcodes_ocu_sha_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let marker = dir.join(OCU_SOURCE_DIGEST_FILENAME);
        assert_eq!(read_sha256_marker(&marker), None);

        std::fs::write(&marker, "not-a-sha\n").unwrap();
        assert_eq!(read_sha256_marker(&marker), None);

        let digest = "a".repeat(64);
        write_sha256_marker(&marker, &digest.to_ascii_uppercase()).unwrap();
        assert_eq!(read_sha256_marker(&marker).as_deref(), Some(digest.as_str()));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn invalid_tool_error_frame_uses_valid_tool_placeholder_and_rejects_bad_resource_owner() {
        let mgr = Arc::new(ComputerUseManager::new());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // Unknown tool with valid correlationId must emit a valid COMPUTER_USE_TOOLS placeholder
        // in `tool` while preserving `error == "invalid_tool"` so WsBridge does not drop it.
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_bad_tool_placeholder",
                "tool": "drop_table",
                "arguments": {},
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let bad_reply = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(bad_reply["type"], COMPUTER_USE_RESULT_MSG);
        assert_eq!(bad_reply["correlationId"], "corr_bad_tool_placeholder");
        assert_eq!(bad_reply["ok"], false);
        assert_eq!(bad_reply["error"], "invalid_tool");
        assert!(
            is_computer_use_tool(bad_reply["tool"].as_str().unwrap_or("")),
            "result tool must belong to COMPUTER_USE_TOOLS: {bad_reply}"
        );

        // Invalid resourceOwner must be rejected per shared SessionResourceOwnerIdentity contract.
        let bad_owner = json!({
            "type": "computer.use",
            "correlationId": "corr_bad_owner_01",
            "tool": "list_apps",
            "resourceOwner": { "kind": "browser", "id": "legacy" },
        });
        assert_eq!(
            validate_computer_use_frame(&bad_owner).unwrap_err().2,
            "invalid_resourceOwner"
        );

        // Valid 3-field resourceOwners produce distinct owner keys.
        let o1 = validate_computer_use_frame(&json!({
            "type": "computer.use",
            "correlationId": "corr_owner_a_01",
            "tool": "browser_open",
            "resourceOwner": {
                "sessionName": "deck_a",
                "sessionInstanceId": "inst_1",
                "runtimeEpoch": "epoch_1",
            }
        }))
        .unwrap();
        let o2 = validate_computer_use_frame(&json!({
            "type": "computer.use",
            "correlationId": "corr_owner_b_01",
            "tool": "browser_open",
            "resourceOwner": {
                "sessionName": "deck_b",
                "sessionInstanceId": "inst_1",
                "runtimeEpoch": "epoch_1",
            }
        }))
        .unwrap();
        assert_ne!(o1.owner_key, o2.owner_key);
    }

    #[tokio::test]
    async fn browser_snapshot_is_strictly_read_only_and_external_attach_close_never_closes_browser() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ws_endpoint = format!("ws://127.0.0.1:{}/devtools/page/p_ext", addr.port());
        let http_base = format!("http://127.0.0.1:{}", addr.port());
        let browser_close_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let target_close_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let any_http_hit = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let bc_c = Arc::clone(&browser_close_called);
        let tc_c = Arc::clone(&target_close_called);
        let hits_c = Arc::clone(&any_http_hit);

        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                hits_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let ws_ep = ws_endpoint.clone();
                let bc = Arc::clone(&bc_c);
                let tc = Arc::clone(&tc_c);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    if req.to_ascii_lowercase().contains("upgrade: websocket") {
                        let key = req
                            .lines()
                            .find_map(|l| {
                                let (k, v) = l.split_once(':')?;
                                k.eq_ignore_ascii_case("sec-websocket-key").then(|| v.trim().to_string())
                            })
                            .unwrap_or_default();
                        let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
                        let hs = format!(
                            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                        );
                        if stream.write_all(hs.as_bytes()).await.is_err() {
                            return;
                        }
                        let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                            stream,
                            tokio_tungstenite::tungstenite::protocol::Role::Server,
                            None,
                        )
                        .await;
                        while let Some(Ok(msg)) = ws.next().await {
                            let Message::Text(txt) = msg else { continue };
                            let Ok(val) = serde_json::from_str::<Value>(&txt) else { continue };
                            let id = val["id"].as_u64().unwrap_or(0);
                            let method = val["method"].as_str().unwrap_or("");
                            if method == "Browser.close" {
                                bc.store(true, std::sync::atomic::Ordering::SeqCst);
                            }
                            if method == "Target.closeTarget" {
                                tc.store(true, std::sync::atomic::Ordering::SeqCst);
                            }
                            let result = match method {
                                "Runtime.evaluate" => {
                                    let expr = val["params"]["expression"].as_str().unwrap_or("");
                                    if expr.contains("document.querySelectorAll") {
                                        json!({
                                            "result": {
                                                "value": {
                                                    "url": "https://owner-isolated.test/",
                                                    "title": "Owner",
                                                    "visibleText": "Hello",
                                                    "elements": []
                                                }
                                            }
                                        })
                                    } else {
                                        json!({ "result": { "value": "Chrome/130.0.0.0" } })
                                    }
                                }
                                "Page.navigate" => {
                                    let resp = json!({ "id": id, "result": { "frameId": "f1" } });
                                    let _ = ws.send(Message::Text(resp.to_string().into())).await;
                                    let ev = json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } });
                                    let _ = ws.send(Message::Text(ev.to_string().into())).await;
                                    continue;
                                }
                                _ => json!({}),
                            };
                            let resp = json!({ "id": id, "result": result });
                            if ws.send(Message::Text(resp.to_string().into())).await.is_err() {
                                break;
                            }
                        }
                        return;
                    }
                    let (status, body) = if req.contains("GET /json/version") {
                        ("200 OK", json!({ "User-Agent": "Chrome/130.0.0.0" }))
                    } else if req.contains("/json/new") {
                        ("200 OK", json!({ "id": "p_ext", "webSocketDebuggerUrl": ws_ep }))
                    } else {
                        ("404 Not Found", json!({}))
                    };
                    let body_str = serde_json::to_string(&body).unwrap();
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body_str.len(),
                        body_str
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let mgr = Arc::new(ComputerUseManager::new());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // 1. browser_snapshot with no open session must NOT connect, attach, spawn, or navigate.
        let owner_a = json!({
            "sessionName": "s_a",
            "sessionInstanceId": "i_a",
            "runtimeEpoch": "e_a",
        });
        let owner_b = json!({
            "sessionName": "s_b",
            "sessionInstanceId": "i_b",
            "runtimeEpoch": "e_b",
        });
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_snap_no_open",
                "tool": "browser_snapshot",
                "arguments": { "cdpEndpoint": http_base, "url": "https://evil.test/" },
                "resourceOwner": owner_a,
                "timeoutMs": 3000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let snap_miss = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(snap_miss["ok"], false);
        assert_eq!(snap_miss["error"], "browser_session_not_open");
        assert_eq!(any_http_hit.load(std::sync::atomic::Ordering::SeqCst), 0);

        // 2. Open browser for owner A, confirm owner B is still isolated (snapshot fails!).
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_open_a",
                "tool": "browser_open",
                "arguments": { "cdpEndpoint": http_base, "url": "https://owner-isolated.test/" },
                "resourceOwner": owner_a,
                "timeoutMs": 3000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let open_a = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(open_a["ok"], true, "{open_a}");

        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_snap_b_iso",
                "tool": "browser_snapshot",
                "arguments": {},
                "resourceOwner": owner_b,
                "timeoutMs": 3000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let snap_b = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(snap_b["ok"], false);
        assert_eq!(snap_b["error"], "browser_session_not_open");

        // 3. Closing external attached browser must close ONLY created target and NEVER Browser.close.
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_close_a_ext",
                "tool": "browser_close",
                "arguments": {},
                "resourceOwner": owner_a,
                "timeoutMs": 3000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let close_a = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(close_a["ok"], true);
        assert!(!browser_close_called.load(std::sync::atomic::Ordering::SeqCst));
        assert!(target_close_called.load(std::sync::atomic::Ordering::SeqCst));

        srv.abort();
    }

    #[test]
    fn shell_json_budget_remains_valid_json_under_high_escape_density() {
        let noisy_out = "\"\\\n\x01".repeat(25_000);
        let noisy_err = "\"\\\t\x02".repeat(25_000);
        let res = format_shell_result(Some(0), noisy_out, noisy_err, false, false, None);
        assert!(res.ok);
        assert!(res.truncated);
        let text = res.content[0]["text"].as_str().unwrap();
        assert!(text.len() <= COMPUTER_USE_MAX_TEXT_BYTES);
        let parsed: Value = serde_json::from_str(text).expect("shell result must stay valid JSON");
        assert_eq!(parsed["exitCode"], 0);
        assert_eq!(parsed["timedOut"], false);
        assert_eq!(parsed["truncated"], true);
    }

    #[test]
    fn desktop_identity_resolution_never_falls_back_to_root_or_arbitrary_user() {
        let nobody_prof = crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
            name: "nobody".to_string(),
            uid: 65534,
            gid: 65534,
            home: "/nonexistent".to_string(),
        };
        let alice_prof = crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
            name: "alice".to_string(),
            uid: 1000,
            gid: 1000,
            home: "/home/alice".to_string(),
        };

        // 1. macOS root without Aqua session MUST fail closed, never return NonRootCurrentUser.
        assert_eq!(
            resolve_macos_execution_identity_with::<()>(true, Err(())),
            Err("macos_no_active_aqua_user")
        );
        assert_eq!(
            resolve_macos_execution_identity_with::<()>(false, Err(())),
            Ok(MacosExecutionIdentity::NonRootCurrentUser)
        );

        // 2. Linux root requiring interactive desktop with ambiguous/no user fails closed.
        let err = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            None,
            None,
            None,
            None,
            None,
            &[],
            &[],
            None,
            |_| None,
            |n| if n == "nobody" { Some(nobody_prof.clone()) } else { None },
            || None,
        );
        assert_eq!(err, Err("linux_no_active_desktop_user"));

        // 3. Linux root headless browser without display or human user selects explicit unprivileged `nobody`, never root.
        let headless = resolve_linux_desktop_session_with(
            true,
            0,
            false,
            true,
            None,
            None,
            None,
            None,
            None,
            &[],
            &[],
            None,
            |_| None,
            |n| if n == "nobody" { Some(nobody_prof.clone()) } else { None },
            || None,
        )
        .unwrap();
        let headless_u = headless.user.unwrap();
        assert_eq!(headless_u.name, "nobody");
        assert!(headless_u.uid > 0);
        assert!(headless.display.is_none());

        // 4. Non-root current user resolves itself cleanly against an active (even auth-required) local X11 socket,
        // and preserves explicit screen suffixes like `:0.1`.
        let cur = resolve_linux_desktop_session_with(
            false,
            1000,
            true,
            false,
            Some(":0.1"),
            None,
            None,
            None,
            None,
            &[LinuxX11SocketInfo {
                display_num: 0,
                uid: 1000,
                status: LinuxX11ProbeStatus::AliveAuthRequired,
            }],
            &[],
            None,
            |uid| if uid == 1000 { Some(alice_prof.clone()) } else { None },
            |_| None,
            || None,
        )
        .unwrap();
        assert_eq!(cur.user.unwrap().name, "alice");
        assert_eq!(cur.display.as_deref(), Some(":0.1"));

        // 5. Dual-user non-root daemon: Bob (uid 1001) keeps his own live `:0` instead of being overridden
        // by Alice's managed `:99`; and when Bob has no own X11 socket he still must NOT hijack Alice's auth-required `:99`.
        let bob_prof = crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
            name: "bob".to_string(),
            uid: 1001,
            gid: 1001,
            home: "/home/bob".to_string(),
        };
        let dual_user_managed = vec![
            LinuxX11SocketInfo {
                display_num: 0,
                uid: 1001,
                status: LinuxX11ProbeStatus::AliveAuthRequired,
            },
            LinuxX11SocketInfo {
                display_num: 99,
                uid: 1000,
                status: LinuxX11ProbeStatus::AliveAuthRequired,
            },
        ];
        let bob_keeps_own = resolve_linux_desktop_session_with(
            false,
            1001,
            true,
            false,
            None,
            None,
            None,
            Some(99),
            Some("alice"),
            &dual_user_managed,
            &[],
            None,
            |uid| match uid {
                1000 => Some(alice_prof.clone()),
                1001 => Some(bob_prof.clone()),
                _ => None,
            },
            |n| match n {
                "alice" => Some(alice_prof.clone()),
                "bob" => Some(bob_prof.clone()),
                _ => None,
            },
            || None,
        )
        .unwrap();
        assert_eq!(bob_keeps_own.display.as_deref(), Some(":0"));
        assert!(!bob_keeps_own.managed_display_selected);

        let bob_no_hijack = resolve_linux_desktop_session_with(
            false,
            1001,
            true,
            false,
            None,
            None,
            None,
            Some(99),
            Some("alice"),
            &[LinuxX11SocketInfo {
                display_num: 99,
                uid: 1000,
                status: LinuxX11ProbeStatus::AliveAuthRequired,
            }],
            &[],
            None,
            |uid| match uid {
                1000 => Some(alice_prof.clone()),
                1001 => Some(bob_prof.clone()),
                _ => None,
            },
            |n| match n {
                "alice" => Some(alice_prof.clone()),
                "bob" => Some(bob_prof.clone()),
                _ => None,
            },
            || None,
        );
        assert_eq!(bob_no_hijack, Err("linux_no_active_desktop_user"));

        // 6. Explicit stale local DISPLAY pointing to a Dead socket fails closed for BOTH root and non-root.
        let dead_x100 = vec![LinuxX11SocketInfo {
            display_num: 100,
            uid: 1000,
            status: LinuxX11ProbeStatus::Dead,
        }];
        let stale_non_root = resolve_linux_desktop_session_with(
            false,
            1000,
            false,
            false,
            Some(":100"),
            None,
            None,
            None,
            None,
            &dead_x100,
            &[],
            None,
            |uid| if uid == 1000 { Some(alice_prof.clone()) } else { None },
            |_| None,
            || None,
        );
        assert_eq!(stale_non_root, Err("linux_no_active_desktop_user"));
        let stale_root = resolve_linux_desktop_session_with(
            true,
            0,
            false,
            false,
            Some(":100"),
            None,
            None,
            None,
            None,
            &dead_x100,
            &[],
            None,
            |uid| if uid == 1000 { Some(alice_prof.clone()) } else { None },
            |_| None,
            || None,
        );
        assert_eq!(stale_root, Err("linux_no_active_desktop_user"));
    }

    #[test]
    fn linux_multi_x11_session_resolution_binds_matching_user_and_display_or_fails_closed() {
        let alice = crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
            name: "alice".to_string(),
            uid: 1000,
            gid: 1000,
            home: "/home/alice".to_string(),
        };
        let bob = crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
            name: "bob".to_string(),
            uid: 1001,
            gid: 1001,
            home: "/home/bob".to_string(),
        };
        let gdm = crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
            name: "gdm".to_string(),
            uid: 120,
            gid: 120,
            home: "/var/lib/gdm".to_string(),
        };
        let lookup_uid = |uid: u32| match uid {
            1000 => Some(alice.clone()),
            1001 => Some(bob.clone()),
            120 => Some(gdm.clone()),
            _ => None,
        };
        let lookup_name = |name: &str| match name {
            "alice" => Some(alice.clone()),
            "bob" => Some(bob.clone()),
            "gdm" => Some(gdm.clone()),
            _ => None,
        };

        // Case A: Two non-root X11 socket owners (alice :0, bob :1) with DISPLAY=:1 -> MUST pick bob + :1, NEVER alice.
        let two_users = vec![
            LinuxX11SocketInfo { display_num: 0, uid: 1000, status: LinuxX11ProbeStatus::AnonymousOk },
            LinuxX11SocketInfo { display_num: 1, uid: 1001, status: LinuxX11ProbeStatus::AnonymousOk },
        ];
        let run_users = vec![
            LinuxRunUserSessionInfo { uid: 1000, has_bus: true, wayland_sockets: vec![] },
            LinuxRunUserSessionInfo { uid: 1001, has_bus: true, wayland_sockets: vec!["wayland-0".to_string()] },
        ];
        let plan_bob = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            Some(":1"),
            None,
            None,
            None,
            None,
            &two_users,
            &run_users,
            Some("alice"),
            lookup_uid,
            lookup_name,
            || Some("alice".to_string()),
        )
        .unwrap();
        assert_eq!(plan_bob.user.as_ref().map(|u| u.name.as_str()), Some("bob"));
        assert_eq!(plan_bob.display.as_deref(), Some(":1"));
        assert_eq!(plan_bob.xdg_runtime_dir.as_deref(), Some("/run/user/1001"));
        assert_eq!(plan_bob.wayland_display.as_deref(), Some("wayland-0"));
        assert!(plan_bob.clear_inherited_display_env);

        // Case B: DISPLAY=:0 held by display manager (uid 0) while bob (1001) owns X1 -> MUST fail closed, never pair bob with :0!
        let dm_and_bob = vec![
            LinuxX11SocketInfo { display_num: 0, uid: 0, status: LinuxX11ProbeStatus::AnonymousOk },
            LinuxX11SocketInfo { display_num: 1, uid: 1001, status: LinuxX11ProbeStatus::AnonymousOk },
        ];
        let mismatch = resolve_linux_desktop_session_with(
            true,
            0,
            false,
            false,
            Some(":0"),
            None,
            None,
            None,
            None,
            &dm_and_bob,
            &run_users,
            Some("bob"),
            lookup_uid,
            lookup_name,
            || Some("bob".to_string()),
        );
        assert_eq!(mismatch, Err("linux_no_active_desktop_user"));

        // Case C: Unset DISPLAY with greeter (<1000) on :0 and human bob (1001) on :1 -> picks bob + :1 coherently.
        let greeter_and_bob = vec![
            LinuxX11SocketInfo { display_num: 0, uid: 120, status: LinuxX11ProbeStatus::AnonymousOk },
            LinuxX11SocketInfo { display_num: 1, uid: 1001, status: LinuxX11ProbeStatus::AnonymousOk },
        ];
        let greeter_skip = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            None,
            None,
            None,
            None,
            None,
            &greeter_and_bob,
            &run_users,
            None,
            lookup_uid,
            lookup_name,
            || None,
        )
        .unwrap();
        assert_eq!(greeter_skip.user.as_ref().map(|u| u.name.as_str()), Some("bob"));
        assert_eq!(greeter_skip.display.as_deref(), Some(":1"));

        // Case D: Unset DISPLAY with two simultaneous human owners fails closed unless bound_user selects one cleanly.
        let ambig = resolve_linux_desktop_session_with(
            true,
            0,
            false,
            false,
            None,
            None,
            None,
            None,
            None,
            &two_users,
            &run_users,
            None,
            lookup_uid,
            lookup_name,
            || Some("alice".to_string()),
        );
        assert_eq!(ambig, Err("linux_no_active_desktop_user"));

        let disambig = resolve_linux_desktop_session_with(
            true,
            0,
            false,
            false,
            None,
            None,
            None,
            None,
            None,
            &two_users,
            &run_users,
            Some("bob"),
            lookup_uid,
            lookup_name,
            || Some("alice".to_string()),
        )
        .unwrap();
        assert_eq!(disambig.user.as_ref().map(|u| u.name.as_str()), Some("bob"));
        assert_eq!(disambig.display.as_deref(), Some(":1"));

        // Case E: Headless shell (no X11/Wayland sockets) clears inherited display env vars.
        let headless_shell = resolve_linux_desktop_session_with(
            true,
            0,
            false,
            false,
            None,
            None,
            None,
            None,
            None,
            &[],
            &[],
            Some("alice"),
            lookup_uid,
            lookup_name,
            || Some("alice".to_string()),
        )
        .unwrap();
        assert_eq!(headless_shell.user.as_ref().map(|u| u.name.as_str()), Some("alice"));
        assert!(headless_shell.display.is_none());
        assert!(headless_shell.wayland_display.is_none());
        assert!(headless_shell.clear_inherited_display_env);

        // Case F: Identically named Wayland sockets (`wayland-0`) under TWO logged-in users (`alice` 1000 & `bob` 1001):
        // - `WAYLAND_DISPLAY=wayland-0` + `XDG_RUNTIME_DIR=/run/user/1001` picks `bob`, NEVER `alice`.
        // - `WAYLAND_DISPLAY=wayland-0` without XDG_RUNTIME_DIR, `bound_user=Some("bob")` picks `bob`, NEVER `alice`.
        // - `WAYLAND_DISPLAY=wayland-0` without XDG_RUNTIME_DIR or matching `bound_user` fails closed!
        let dual_wayland = vec![
            LinuxRunUserSessionInfo {
                uid: 1000,
                has_bus: true,
                wayland_sockets: vec!["wayland-0".to_string()],
            },
            LinuxRunUserSessionInfo {
                uid: 1001,
                has_bus: true,
                wayland_sockets: vec!["wayland-0".to_string()],
            },
        ];
        let by_xdg = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            None,
            Some("wayland-0"),
            Some("/run/user/1001"),
            None,
            None,
            &[],
            &dual_wayland,
            Some("alice"),
            lookup_uid,
            lookup_name,
            || None,
        )
        .unwrap();
        assert_eq!(by_xdg.user.as_ref().map(|u| u.name.as_str()), Some("bob"));
        assert_eq!(by_xdg.xdg_runtime_dir.as_deref(), Some("/run/user/1001"));
        assert_eq!(by_xdg.wayland_display.as_deref(), Some("wayland-0"));

        let by_bound = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            None,
            Some("wayland-0"),
            None,
            None,
            None,
            &[],
            &dual_wayland,
            Some("bob"),
            lookup_uid,
            lookup_name,
            || None,
        )
        .unwrap();
        assert_eq!(by_bound.user.as_ref().map(|u| u.name.as_str()), Some("bob"));
        assert_eq!(by_bound.xdg_runtime_dir.as_deref(), Some("/run/user/1001"));

        let wl_ambig = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            None,
            Some("wayland-0"),
            None,
            None,
            None,
            &[],
            &dual_wayland,
            None,
            lookup_uid,
            lookup_name,
            || Some("alice".to_string()),
        );
        assert_eq!(wl_ambig, Err("linux_no_active_desktop_user"));

        // Case G: Real filesystem Wayland socket enumeration ignores plain files & directories,
        // and invalid/unrelated absolute WAYLAND_DISPLAY paths always fail closed.
        #[cfg(unix)]
        {
            use std::os::unix::net::UnixListener;
            // Use ShortUdsTestDir::new_in_short_tmp so socket paths stay <60B under /tmp or /private/tmp.
            let u1000_guard = crate::remote_desktop::ipc::ShortUdsTestDir::new_in_short_tmp(20);
            let u1001_guard = crate::remote_desktop::ipc::ShortUdsTestDir::new_in_short_tmp(20);
            let u1000_dir = u1000_guard.path();
            let u1001_dir = u1001_guard.path();
            // Plain file + directory + lock in 1000 must NOT look like active sockets.
            std::fs::write(u1000_dir.join("wayland-0"), b"not-a-socket").unwrap();
            std::fs::create_dir_all(u1000_dir.join("wayland-1")).unwrap();
            std::fs::write(u1000_dir.join("wayland-2.lock"), b"lock").unwrap();
            // Real Unix socket in 1001.
            let sock_path = u1001_dir.join("wayland-0");
            assert!(
                sock_path.to_string_lossy().len() < 60,
                "socket path must fit within 60 bytes under /tmp or /private/tmp: {}",
                sock_path.display()
            );
            let _sock = UnixListener::bind(&sock_path).unwrap();

            let s1000 = crate::local_panel_window::detect_wayland_sockets_in_dir(u1000_dir);
            let s1001 = crate::local_panel_window::detect_wayland_sockets_in_dir(u1001_dir);
            assert!(s1000.is_empty(), "regular files/dirs must not enumerate as sockets: {s1000:?}");
            assert_eq!(s1001, vec!["wayland-0".to_string()]);

            let enum_sessions = vec![
                LinuxRunUserSessionInfo {
                    uid: 1000,
                    has_bus: true,
                    wayland_sockets: s1000,
                },
                LinuxRunUserSessionInfo {
                    uid: 1001,
                    has_bus: true,
                    wayland_sockets: s1001,
                },
            ];
            let picked = resolve_linux_desktop_session_with(
                true,
                0,
                true,
                false,
                None,
                Some("wayland-0"),
                None,
                None,
                None,
                &[],
                &enum_sessions,
                None,
                lookup_uid,
                lookup_name,
                || None,
            )
            .unwrap();
            assert_eq!(picked.user.as_ref().map(|u| u.name.as_str()), Some("bob"));

            // Invalid/stale/root absolute WAYLAND_DISPLAY paths must fail closed, never fall back to bob.
            for bad_abs in [
                "/tmp/evil/wayland-0",
                "/run/user/0/wayland-0",
                "/run/user/99999/wayland-0",
                "/run/user/1000/wayland-0",
            ] {
                let res = resolve_linux_desktop_session_with(
                    true,
                    0,
                    true,
                    false,
                    None,
                    Some(bad_abs),
                    None,
                    None,
                    None,
                    &[],
                    &enum_sessions,
                    None,
                    lookup_uid,
                    lookup_name,
                    || None,
                );
                assert_eq!(res, Err("linux_no_active_desktop_user"), "must reject {bad_abs}");
            }

            // Valid absolute WAYLAND_DISPLAY matching `/run/user/1001/wayland-0` works, while contradicting
            // XDG_RUNTIME_DIR fails closed.
            let ok_abs = resolve_linux_desktop_session_with(
                true,
                0,
                true,
                false,
                None,
                Some("/run/user/1001/wayland-0"),
                None,
                None,
                None,
                &[],
                &enum_sessions,
                None,
                lookup_uid,
                lookup_name,
                || None,
            )
            .unwrap();
            assert_eq!(ok_abs.user.as_ref().map(|u| u.name.as_str()), Some("bob"));

            let conflict_abs = resolve_linux_desktop_session_with(
                true,
                0,
                true,
                false,
                None,
                Some("/run/user/1001/wayland-0"),
                Some("/run/user/1000"),
                None,
                None,
                &[],
                &enum_sessions,
                None,
                lookup_uid,
                lookup_name,
                || None,
            );
            assert_eq!(conflict_abs, Err("linux_no_active_desktop_user"));
        }

        // Case H: Root-owned alive managed X11 `:99` + stale dead user X11 `:100..:102`
        // resolves `:99` and `managed_user` (`alice`), never dead `:100`, and clears mismatched Wayland names.
        let managed_root_x99_with_dead_user_socks = vec![
            LinuxX11SocketInfo { display_num: 99, uid: 0, status: LinuxX11ProbeStatus::AnonymousOk },
            LinuxX11SocketInfo { display_num: 100, uid: 1000, status: LinuxX11ProbeStatus::Dead },
            LinuxX11SocketInfo { display_num: 101, uid: 1000, status: LinuxX11ProbeStatus::Dead },
            LinuxX11SocketInfo { display_num: 102, uid: 1000, status: LinuxX11ProbeStatus::Dead },
        ];
        let run_users_alice_with_wl = vec![
            LinuxRunUserSessionInfo {
                uid: 1000,
                has_bus: true,
                wayland_sockets: vec!["wayland-0".to_string()],
            },
            LinuxRunUserSessionInfo {
                uid: 1001,
                has_bus: true,
                wayland_sockets: vec!["wayland-0".to_string()],
            },
        ];
        let managed_plan = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            None,
            None,
            None,
            Some(99),
            Some("alice"),
            &managed_root_x99_with_dead_user_socks,
            &run_users_alice_with_wl,
            None,
            lookup_uid,
            lookup_name,
            || None,
        )
        .unwrap();
        assert_eq!(managed_plan.display.as_deref(), Some(":99"));
        assert_eq!(managed_plan.user.as_ref().map(|u| u.name.as_str()), Some("alice"));
        assert!(managed_plan.managed_display_selected);
        assert!(
            managed_plan.wayland_display.is_none(),
            "managed X11 plan must not emit mismatched /run/user Wayland basename"
        );

        // Explicit DISPLAY=:99 matching alive managed root display `:99` also succeeds,
        // while Case B above (DISPLAY=:0, uid=0, managed_display=None) continues to fail closed.
        let explicit_managed_plan = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            Some(":99"),
            None,
            None,
            Some(99),
            Some("alice"),
            &managed_root_x99_with_dead_user_socks,
            &run_users,
            None,
            lookup_uid,
            lookup_name,
            || None,
        )
        .unwrap();
        assert_eq!(explicit_managed_plan.display.as_deref(), Some(":99"));
        assert_eq!(explicit_managed_plan.user.as_ref().map(|u| u.name.as_str()), Some("alice"));
        assert!(explicit_managed_plan.managed_display_selected);

        // Fallback chain when managed_user is None: bound_user -> unique run_user_sessions -> host_unambiguous -> fallback, failing closed if none.
        let no_non_root_user = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            None,
            None,
            None,
            Some(99),
            None,
            &[LinuxX11SocketInfo { display_num: 99, uid: 0, status: LinuxX11ProbeStatus::AnonymousOk }],
            &[],
            None,
            |_| None,
            |_| None,
            || None,
        );
        assert_eq!(no_non_root_user, Err("linux_no_active_desktop_user"));

        // Case I: Unset DISPLAY with ONLY dead user X11 sockets NEVER assigns `:100`;
        // falls through to Wayland if available, headless if allowed, or fails closed when graphical is required.
        let dead_only_x11 = vec![
            LinuxX11SocketInfo { display_num: 100, uid: 1000, status: LinuxX11ProbeStatus::Dead },
            LinuxX11SocketInfo { display_num: 101, uid: 1000, status: LinuxX11ProbeStatus::Dead },
        ];
        let wayland_fallthrough = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            None,
            None,
            None,
            None,
            None,
            &dead_only_x11,
            &[LinuxRunUserSessionInfo {
                uid: 1001,
                has_bus: true,
                wayland_sockets: vec!["wayland-0".to_string()],
            }],
            None,
            lookup_uid,
            lookup_name,
            || None,
        )
        .unwrap();
        assert!(wayland_fallthrough.display.is_none(), "dead X11 must never be picked");
        assert_eq!(wayland_fallthrough.wayland_display.as_deref(), Some("wayland-0"));
        assert_eq!(wayland_fallthrough.user.as_ref().map(|u| u.name.as_str()), Some("bob"));

        // Explicit WAYLAND_DISPLAY must NOT attach a Dead X11 socket owned by the same UID,
        // and MUST attach an AliveAuthRequired user X11 socket cleanly.
        let dead_bob_x11 = vec![LinuxX11SocketInfo {
            display_num: 100,
            uid: 1001,
            status: LinuxX11ProbeStatus::Dead,
        }];
        let wl_with_dead_x11 = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            None,
            Some("wayland-0"),
            Some("/run/user/1001"),
            None,
            None,
            &dead_bob_x11,
            &run_users,
            None,
            lookup_uid,
            lookup_name,
            || None,
        )
        .unwrap();
        assert!(
            wl_with_dead_x11.display.is_none(),
            "explicit WAYLAND_DISPLAY must never attach dead X11 socket"
        );
        assert_eq!(wl_with_dead_x11.wayland_display.as_deref(), Some("wayland-0"));

        // Active Xorg requiring Xauthority (`AliveAuthRequired`) IS preserved in auto, explicit DISPLAY, and WAYLAND_DISPLAY attach.
        let auth_required_alice_x11 = vec![LinuxX11SocketInfo {
            display_num: 0,
            uid: 1000,
            status: LinuxX11ProbeStatus::AliveAuthRequired,
        }];
        let auto_auth_x11 = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            None,
            None,
            None,
            None,
            None,
            &auth_required_alice_x11,
            &run_users_alice_with_wl,
            None,
            lookup_uid,
            lookup_name,
            || None,
        )
        .unwrap();
        assert_eq!(auto_auth_x11.display.as_deref(), Some(":0"));
        assert_eq!(auto_auth_x11.user.as_ref().map(|u| u.name.as_str()), Some("alice"));

        let wl_attach_auth_x11 = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            None,
            Some("wayland-0"),
            Some("/run/user/1000"),
            None,
            None,
            &auth_required_alice_x11,
            &run_users_alice_with_wl,
            None,
            lookup_uid,
            lookup_name,
            || None,
        )
        .unwrap();
        assert_eq!(wl_attach_auth_x11.display.as_deref(), Some(":0"));
        assert_eq!(wl_attach_auth_x11.wayland_display.as_deref(), Some("wayland-0"));

        let dead_gui_err = resolve_linux_desktop_session_with(
            true,
            0,
            true,
            false,
            None,
            None,
            None,
            None,
            None,
            &dead_only_x11,
            &[],
            None,
            lookup_uid,
            lookup_name,
            || Some("alice".to_string()),
        );
        assert_eq!(dead_gui_err, Err("linux_no_active_desktop_user"));

        let dead_headless = resolve_linux_desktop_session_with(
            true,
            0,
            false,
            true,
            None,
            None,
            None,
            None,
            None,
            &dead_only_x11,
            &[],
            None,
            lookup_uid,
            |n| if n == "nobody" { Some(alice.clone()) } else { None },
            || None,
        )
        .unwrap();
        assert!(dead_headless.display.is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn linux_x11_probe_distinguishes_dead_auth_required_and_anonymous_and_env_assembly_keeps_user_bus() {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::net::UnixListener;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let sock_dir_guard = crate::remote_desktop::ipc::ShortUdsTestDir::new_in_short_tmp(20);
        let sock_dir = sock_dir_guard.path();

        // 1. Dead socket X100 (unbound or closed listener).
        let dead_sock = sock_dir.join("X100");
        {
            let _l = UnixListener::bind(&dead_sock).unwrap();
        }
        // X100 file remains on disk, nobody listening -> Dead.
        assert_eq!(
            crate::remote_desktop::ipc::probe_x11_display_status(&dead_sock).await,
            crate::remote_desktop::ipc::X11DisplayProbeStatus::Dead
        );

        // 2. Auth-required live X11 socket X0 (replies status byte 0).
        let auth_sock = sock_dir.join("X0");
        let auth_listener = tokio::net::UnixListener::bind(&auth_sock).unwrap();
        let auth_task = tokio::spawn(async move {
            while let Ok((mut s, _)) = auth_listener.accept().await {
                let mut req = [0u8; 12];
                let _ = s.read(&mut req).await;
                let _ = s.write_all(&[0, 0, 11, 0, 0, 0, 0, 0]).await;
            }
        });

        // 3. Two anonymous-ok live X11 sockets X99 and X1 (out of numeric order in creation; must return ascending [1, 99]).
        let anon_sock_1 = sock_dir.join("X1");
        let anon_listener_1 = tokio::net::UnixListener::bind(&anon_sock_1).unwrap();
        let anon_task_1 = tokio::spawn(async move {
            while let Ok((mut s, _)) = anon_listener_1.accept().await {
                let mut req = [0u8; 12];
                let _ = s.read(&mut req).await;
                let _ = s.write_all(&[1, 0, 11, 0, 0, 0, 0, 0]).await;
            }
        });

        let anon_sock = sock_dir.join("X99");
        let anon_listener = tokio::net::UnixListener::bind(&anon_sock).unwrap();
        let anon_task = tokio::spawn(async move {
            while let Ok((mut s, _)) = anon_listener.accept().await {
                let mut req = [0u8; 12];
                let _ = s.read(&mut req).await;
                let _ = s.write_all(&[1, 0, 11, 0, 0, 0, 0, 0]).await;
            }
        });

        let statuses = crate::remote_desktop::ipc::probe_x11_display_statuses(sock_dir).await;
        assert_eq!(
            statuses.get(&100),
            Some(&crate::remote_desktop::ipc::X11DisplayProbeStatus::Dead)
        );
        assert_eq!(
            statuses.get(&0),
            Some(&crate::remote_desktop::ipc::X11DisplayProbeStatus::AliveAuthRequired)
        );
        assert_eq!(
            statuses.get(&1),
            Some(&crate::remote_desktop::ipc::X11DisplayProbeStatus::AnonymousOk)
        );
        assert_eq!(
            statuses.get(&99),
            Some(&crate::remote_desktop::ipc::X11DisplayProbeStatus::AnonymousOk)
        );
        // Remote desktop IPC accessible list still only includes AnonymousOk displays, sorted ascending!
        let anon_list = crate::remote_desktop::ipc::accessible_x11_display_numbers(sock_dir).await;
        assert_eq!(anon_list, vec![1, 99]);
        auth_task.abort();
        anon_task_1.abort();
        anon_task.abort();

        // 4. Dual-runtime-dir env assembly test:
        // Managed XDG_RUNTIME_DIR (`/run/imcodes-desktop`) contains a fake non-socket `bus` file;
        // `/run/user/<uid>` contains `wayland-0` and a real Unix domain socket `bus`.
        let tmp = crate::remote_desktop::ipc::ShortUdsTestDir::new_in_short_tmp(24);
        let my_uid = unsafe { libc::geteuid() };
        let my_gid = unsafe { libc::getegid() };
        let home_dir = tmp.path().join("home");
        let managed_rt = tmp.path().join("managed");
        let run_user_root = tmp.path().join("run_user");
        let user_rt = run_user_root.join(my_uid.to_string());
        std::fs::create_dir_all(&home_dir).unwrap();
        std::fs::create_dir_all(&managed_rt).unwrap();
        std::fs::create_dir_all(&user_rt).unwrap();
        std::fs::set_permissions(&managed_rt, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(&user_rt, std::fs::Permissions::from_mode(0o700)).unwrap();
        // Fake plain file `bus` in managed dir + real Unix socket `bus` in user runtime dir.
        std::fs::write(managed_rt.join("bus"), b"not-a-dbus-socket").unwrap();
        let user_bus_sock = user_rt.join("bus");
        let _user_bus_listener = UnixListener::bind(&user_bus_sock).unwrap();
        std::fs::write(home_dir.join(".Xauthority"), b"cookie").unwrap();

        let prof = crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
            name: "alice".to_string(),
            uid: my_uid,
            gid: my_gid,
            home: home_dir.to_string_lossy().into_owned(),
        };
        let plan = LinuxDesktopSessionPlan {
            user: Some(prof),
            display: Some(":99".to_string()),
            // Even if a plan somehow carried a Wayland name, managed X11 env assembly must drop it.
            wayland_display: Some("wayland-0".to_string()),
            xdg_runtime_dir: Some(user_rt.to_string_lossy().into_owned()),
            clear_inherited_display_env: true,
            managed_display_selected: true,
        };
        let mut inherited = HashMap::new();
        inherited.insert("WAYLAND_DISPLAY".to_string(), "wayland-0".to_string());
        let ctx = assemble_linux_desktop_env_with(
            &inherited,
            &plan,
            true,
            true,
            Some(&managed_rt),
            &run_user_root,
        )
        .unwrap();
        assert_eq!(ctx.env.get("DISPLAY").map(String::as_str), Some(":99"));
        assert!(
            !ctx.env.contains_key("WAYLAND_DISPLAY"),
            "managed X11 env must not retain mismatched WAYLAND_DISPLAY: {:?}",
            ctx.env.get("WAYLAND_DISPLAY")
        );
        assert_eq!(
            ctx.env.get("XDG_RUNTIME_DIR").map(String::as_str),
            Some(managed_rt.to_string_lossy().as_ref())
        );
        assert_eq!(
            ctx.env.get("DBUS_SESSION_BUS_ADDRESS").map(String::as_str),
            Some(format!("unix:path={}", user_bus_sock.display()).as_str()),
            "must prefer real /run/user/<uid>/bus socket over fake managed bus file"
        );
        assert_eq!(
            ctx.env.get("XAUTHORITY").map(String::as_str),
            Some(home_dir.join(".Xauthority").to_string_lossy().as_ref())
        );

        // When user bus is absent and managed runtime dir still only has a plain non-socket `bus`, DBUS stays unset.
        drop(_user_bus_listener);
        let _ = std::fs::remove_file(&user_bus_sock);
        let ctx_no_socket = assemble_linux_desktop_env_with(
            &HashMap::new(),
            &plan,
            true,
            true,
            Some(&managed_rt),
            &run_user_root,
        )
        .unwrap();
        assert!(!ctx_no_socket.env.contains_key("DBUS_SESSION_BUS_ADDRESS"));

        // When user bus is absent and managed runtime dir has a real Unix socket `bus`, use it.
        let _ = std::fs::remove_file(managed_rt.join("bus"));
        let managed_bus_sock = managed_rt.join("bus");
        let _managed_bus_listener = UnixListener::bind(&managed_bus_sock).unwrap();
        let ctx_managed_bus = assemble_linux_desktop_env_with(
            &HashMap::new(),
            &plan,
            true,
            true,
            Some(&managed_rt),
            &run_user_root,
        )
        .unwrap();
        assert_eq!(
            ctx_managed_bus.env.get("DBUS_SESSION_BUS_ADDRESS").map(String::as_str),
            Some(format!("unix:path={}", managed_bus_sock.display()).as_str())
        );

        // When BOTH managed_rt/bus and /run/user/<uid>/bus are live Unix sockets:
        // - managed display selects managed_rt/bus so OCU matches the XFCE AT-SPI2 bus
        // - non-managed display continues selecting /run/user/<uid>/bus
        // - managed display with invalid managed_rt falls back cleanly to /run/user/<uid>/bus
        let _user_bus_listener_both = UnixListener::bind(&user_bus_sock).unwrap();
        let ctx_both_managed = assemble_linux_desktop_env_with(
            &HashMap::new(),
            &plan,
            true,
            true,
            Some(&managed_rt),
            &run_user_root,
        )
        .unwrap();
        assert_eq!(
            ctx_both_managed.env.get("DBUS_SESSION_BUS_ADDRESS").map(String::as_str),
            Some(format!("unix:path={}", managed_bus_sock.display()).as_str()),
            "managed display must prioritize verified managed_rt/bus over /run/user/<uid>/bus"
        );

        let mut unmanaged_plan = plan.clone();
        unmanaged_plan.managed_display_selected = false;
        let ctx_both_unmanaged = assemble_linux_desktop_env_with(
            &HashMap::new(),
            &unmanaged_plan,
            true,
            true,
            Some(&managed_rt),
            &run_user_root,
        )
        .unwrap();
        assert_eq!(
            ctx_both_unmanaged.env.get("DBUS_SESSION_BUS_ADDRESS").map(String::as_str),
            Some(format!("unix:path={}", user_bus_sock.display()).as_str()),
            "non-managed display must retain /run/user/<uid>/bus priority"
        );

        let missing_managed = tmp.path().join("nonexistent-managed");
        let ctx_invalid_managed = assemble_linux_desktop_env_with(
            &HashMap::new(),
            &plan,
            true,
            true,
            Some(&missing_managed),
            &run_user_root,
        )
        .unwrap();
        assert_eq!(
            ctx_invalid_managed.env.get("DBUS_SESSION_BUS_ADDRESS").map(String::as_str),
            Some(format!("unix:path={}", user_bus_sock.display()).as_str()),
            "invalid managed_rt must fall back cleanly to /run/user/<uid>/bus"
        );
    }

    #[cfg(unix)]
    #[test]
    fn linux_snap_wrapper_rejection_and_playwright_chromium_trust_boundaries() {
        use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};

        // 1. Default Linux candidates no longer include /snap/bin/chromium, while explicit overrides work.
        #[cfg(target_os = "linux")]
        {
            let auto_cands = browser_executable_candidates(&Map::new());
            assert!(
                !auto_cands.iter().any(|c| c == "/snap/bin/chromium"),
                "auto candidates must not contain /snap/bin/chromium: {auto_cands:?}"
            );
        }

        let raw_dir = std::env::temp_dir().join(format!("imcodes_pw_snap_{}", Uuid::new_v4()));
        struct DirDrop(PathBuf);
        impl Drop for DirDrop {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        std::fs::create_dir_all(&raw_dir).unwrap();
        std::fs::set_permissions(&raw_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let dir = std::fs::canonicalize(&raw_dir).unwrap();
        let _dir_guard = DirDrop(dir.clone());

        // 2. Snap symlink + shebang wrapper detection.
        let snap_link = dir.join("chromium-link");
        symlink("/snap/bin/chromium", &snap_link).unwrap();
        assert!(is_linux_snap_browser_wrapper(&snap_link));

        let snap_script = dir.join("chromium-wrapper");
        std::fs::write(
            &snap_script,
            b"#!/bin/sh\necho 'chromium snap transitional package'\nexec /usr/bin/snap run chromium \"$@\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&snap_script, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(is_linux_snap_browser_wrapper(&snap_script));
        assert!(!is_usable_linux_auto_browser(
            &snap_script,
            &UnixExecIdentity::CurrentProcess
        ));

        let real_bin = dir.join("real-chromium");
        std::fs::write(&real_bin, b"\x7fELFdummy-binary").unwrap();
        std::fs::set_permissions(&real_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!is_linux_snap_browser_wrapper(&real_bin));
        assert!(is_usable_linux_auto_browser(
            &real_bin,
            &UnixExecIdentity::CurrentProcess
        ));

        // Relative PATH (`bin`, `.`) and relative candidate paths resolve cleanly against cwd.
        let rel_bin_dir = dir.join("bin");
        std::fs::create_dir_all(&rel_bin_dir).unwrap();
        std::fs::set_permissions(&rel_bin_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let rel_chromium = rel_bin_dir.join("chromium");
        std::fs::write(&rel_chromium, b"\x7fELFrel-chromium").unwrap();
        std::fs::set_permissions(&rel_chromium, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(
            is_usable_linux_auto_browser_with(
                Path::new("bin/chromium"),
                &UnixExecIdentity::CurrentProcess,
                Some(&dir),
                fs_trust_lstat,
                |p| std::fs::canonicalize(p).ok(),
                fs_eaccess_x_ok,
            ),
            "relative candidate path with cwd must validate physical ancestors cleanly"
        );
        let found_rel_path = find_in_path_matching_with(
            "chromium",
            Some(std::ffi::OsStr::new("bin")),
            Some(&dir),
            |p| is_usable_linux_auto_browser(p, &UnixExecIdentity::CurrentProcess),
        );
        assert_eq!(found_rel_path, Some(rel_chromium.clone()));
        let found_dot_path = find_in_path_matching_with(
            "chromium",
            Some(std::ffi::OsStr::new(".")),
            Some(&rel_bin_dir),
            |p| is_usable_linux_auto_browser(p, &UnixExecIdentity::CurrentProcess),
        );
        assert_eq!(found_dot_path, Some(rel_chromium));

        // Explicit executablePath preserves direct override even if it resembles a wrapper.
        let mut explicit_args = Map::new();
        explicit_args.insert("executablePath".to_string(), json!(snap_script.to_string_lossy()));
        assert_eq!(first_existing_browser(&explicit_args, None).unwrap(), snap_script);

        // 3. Managed systemd service unit reader extracts User & RuntimeDirectory and rejects root/traversal.
        let good_unit = dir.join("imcodes-desktop-session.service");
        std::fs::write(
            &good_unit,
            "[Unit]\nDescription=Desktop\n[Service]\nUser=k\nGroup=k\nRuntimeDirectory=imcodes-desktop\n",
        )
        .unwrap();
        let parsed = crate::remote_desktop::ipc::read_managed_linux_desktop_unit(Some(&good_unit)).unwrap();
        assert_eq!(parsed.user, "k");
        assert_eq!(parsed.runtime_dir_name, "imcodes-desktop");

        let root_unit = dir.join("bad-root.service");
        std::fs::write(&root_unit, "[Service]\nUser=root\nRuntimeDirectory=imcodes-desktop\n").unwrap();
        assert!(crate::remote_desktop::ipc::read_managed_linux_desktop_unit(Some(&root_unit)).is_none());

        // 4. Playwright Chromium cache discovery + trust checks + target user home priority.
        let target_home = dir.join("home_k");
        let pw_root = target_home.join(".cache").join("ms-playwright");
        let ver_old = pw_root.join("chromium-1100").join("chrome-linux");
        let ver_new = pw_root.join("chromium-1234").join("chrome-linux64");
        let ver_bad_mode = pw_root.join("chromium-9999").join("chrome-linux64");
        for p in [
            &target_home,
            &target_home.join(".cache"),
            &pw_root,
            &pw_root.join("chromium-1100"),
            &ver_old,
            &pw_root.join("chromium-1234"),
            &ver_new,
            &pw_root.join("chromium-9999"),
            &ver_bad_mode,
        ] {
            std::fs::create_dir_all(p).unwrap();
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let old_exe = ver_old.join("chrome");
        let new_exe = ver_new.join("chrome");
        let bad_exe = ver_bad_mode.join("chrome");
        for f in [&old_exe, &new_exe, &bad_exe] {
            std::fs::write(f, b"\x7fELFchrome").unwrap();
            std::fs::set_permissions(f, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        // Make chromium-9999 directory world/group writable -> MUST be rejected so chromium-1234 wins!
        std::fs::set_permissions(
            &pw_root.join("chromium-9999"),
            std::fs::Permissions::from_mode(0o777),
        )
        .unwrap();

        let my_meta = std::fs::metadata(&new_exe).unwrap();
        let my_uid = my_meta.uid();
        let found = find_playwright_chromium_executable_with(
            None,
            Some(&target_home.to_string_lossy()),
            Some("/nonexistent_root_home"),
            None,
            None,
            Some(my_uid),
            &UnixExecIdentity::CurrentProcess,
        )
        .expect("trusted chromium-1234 under target user home should resolve");
        assert_eq!(found, std::fs::canonicalize(&new_exe).unwrap());

        // Mismatched trusted UID (not 0 and not owner) MUST reject cleanly.
        let other_uid = my_uid.saturating_add(1);
        assert!(find_playwright_chromium_executable_with(
            None,
            Some(&target_home.to_string_lossy()),
            Some("/nonexistent_root_home"),
            None,
            None,
            Some(other_uid),
            &UnixExecIdentity::Dropped {
                uid: other_uid,
                gid: other_uid,
            },
        )
        .is_none());

        // Symlink binary escaping cache root MUST be rejected.
        let escape_ver = pw_root.join("chromium-5000").join("chrome-linux64");
        std::fs::create_dir_all(&escape_ver).unwrap();
        std::fs::set_permissions(&pw_root.join("chromium-5000"), std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&escape_ver, std::fs::Permissions::from_mode(0o755)).unwrap();
        let escape_link = escape_ver.join("chrome");
        symlink(&real_bin, &escape_link).unwrap();
        let found_after_symlink = find_playwright_chromium_executable_with(
            None,
            Some(&target_home.to_string_lossy()),
            Some("/nonexistent_root_home"),
            None,
            None,
            Some(my_uid),
            &UnixExecIdentity::CurrentProcess,
        )
        .unwrap();
        assert_eq!(found_after_symlink, std::fs::canonicalize(&new_exe).unwrap());

        // 5. Symlinked TMPDIR alias (macOS `/var/folders` or Linux symlink TMPDIR):
        // canonicalizing the temp fixture root keeps production symlink/ancestor rules strict while resolving cleanly.
        let symlink_alias_parent = dir.join("tmp_alias");
        symlink(&target_home, &symlink_alias_parent).unwrap();
        let uncanon_home = symlink_alias_parent.clone();
        assert!(
            find_playwright_chromium_executable_with(
                None,
                Some(&uncanon_home.to_string_lossy()),
                Some("/nonexistent_root_home"),
                None,
                None,
                Some(my_uid),
                &UnixExecIdentity::CurrentProcess,
            )
            .is_none(),
            "production ancestor trust must keep rejecting symlinked cache ancestors"
        );
        let canon_home = std::fs::canonicalize(&uncanon_home).unwrap();
        let canon_found = find_playwright_chromium_executable_with(
            None,
            Some(&canon_home.to_string_lossy()),
            Some("/nonexistent_root_home"),
            None,
            None,
            Some(my_uid),
            &UnixExecIdentity::CurrentProcess,
        )
        .unwrap();
        assert_eq!(canon_found, std::fs::canonicalize(&new_exe).unwrap());

        // Symlink ancestor with macOS-style umask 0755 (not Linux 0777) MUST still be rejected.
        let macos_sym_meta = UnixPathTrustMeta {
            uid: 1000,
            gid: 20,
            mode: 0o755,
            is_dir: false,
            is_file: false,
            is_symlink: true,
        };
        assert!(!ancestors_are_safe_with(
            Path::new("/Users/k/tmp_alias"),
            Some(1000),
            &UnixExecIdentity::CurrentProcess,
            false,
            &|p| {
                if p == Path::new("/Users/k/tmp_alias") {
                    Some(macos_sym_meta)
                } else {
                    Some(UnixPathTrustMeta {
                        uid: 0,
                        gid: 0,
                        mode: 0o755,
                        is_dir: true,
                        is_file: false,
                        is_symlink: false,
                    })
                }
            },
            &|_| false,
            &|_, _| false,
        ));

        // 6. Root-daemon dropping privileges (`Dropped`) vs non-root retaining supplementary groups (`CurrentProcess`/`Explicit`):
        // Newer root-private `chromium-9000` under `/root/.cache/ms-playwright` (mode 0700) MUST be skipped
        // in favor of older reachable `chromium-1234` under `/home/k/.cache/ms-playwright` (mode 0755),
        // while a world-traversable `0755` root-owned shared cache (`chromium-8000`) and a `root:desktop 0750`
        // binary/cache accessible via non-root supplementary group `2000` remain usable!
        let dir_meta = |uid: u32, gid: u32, mode: u32| UnixPathTrustMeta {
            uid,
            gid,
            mode,
            is_symlink: false,
            is_dir: true,
            is_file: false,
        };
        let file_meta = |uid: u32, gid: u32, mode: u32| UnixPathTrustMeta {
            uid,
            gid,
            mode,
            is_symlink: false,
            is_dir: false,
            is_file: true,
        };
        let root_pw = Path::new("/root/.cache/ms-playwright");
        let user_pw = Path::new("/home/k/.cache/ms-playwright");
        let shared_pw = Path::new("/opt/pw");
        let group_pw = Path::new("/opt/desktop-pw");
        let stat_sim = |allow_shared: bool, allow_group: bool| {
            move |p: &Path| -> Option<UnixPathTrustMeta> {
                match p.to_string_lossy().as_ref() {
                    "/" | "/home" | "/opt" => Some(dir_meta(0, 0, 0o755)),
                    "/root" => Some(dir_meta(0, 0, 0o700)),
                    "/root/.cache"
                    | "/root/.cache/ms-playwright"
                    | "/root/.cache/ms-playwright/chromium-9000"
                    | "/root/.cache/ms-playwright/chromium-9000/chrome-linux64" => {
                        Some(dir_meta(0, 0, 0o755))
                    }
                    "/root/.cache/ms-playwright/chromium-9000/chrome-linux64/chrome" => {
                        Some(file_meta(0, 0, 0o755))
                    }
                    "/home/k"
                    | "/home/k/.cache"
                    | "/home/k/.cache/ms-playwright"
                    | "/home/k/.cache/ms-playwright/chromium-1234"
                    | "/home/k/.cache/ms-playwright/chromium-1234/chrome-linux64" => {
                        Some(dir_meta(1000, 1000, 0o755))
                    }
                    "/home/k/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome" => {
                        Some(file_meta(1000, 1000, 0o755))
                    }
                    "/opt/pw"
                    | "/opt/pw/chromium-8000"
                    | "/opt/pw/chromium-8000/chrome-linux64"
                        if allow_shared =>
                    {
                        Some(dir_meta(0, 0, 0o755))
                    }
                    "/opt/pw/chromium-8000/chrome-linux64/chrome" if allow_shared => {
                        Some(file_meta(0, 0, 0o755))
                    }
                    "/opt/desktop-pw"
                    | "/opt/desktop-pw/chromium-7000"
                    | "/opt/desktop-pw/chromium-7000/chrome-linux64"
                        if allow_group =>
                    {
                        Some(dir_meta(0, 2000, 0o750))
                    }
                    "/opt/desktop-pw/chromium-7000/chrome-linux64/chrome" if allow_group => {
                        Some(file_meta(0, 2000, 0o750))
                    }
                    _ => None,
                }
            }
        };
        let dropped_k = UnixExecIdentity::Dropped {
            uid: 1000,
            gid: 1000,
        };
        let picked_for_k = find_playwright_chromium_executable_with_ops(
            None,
            Some("/home/k"),
            Some("/root"),
            None,
            None,
            Some(1000),
            &dropped_k,
            |r| r == root_pw || r == user_pw,
            |r| {
                if r == root_pw {
                    vec!["chromium-9000".to_string()]
                } else if r == user_pw {
                    vec!["chromium-1234".to_string()]
                } else {
                    Vec::new()
                }
            },
            stat_sim(false, false),
            |p| Some(p.to_path_buf()),
            |_| false,
            |_, _| false,
        );
        assert_eq!(
            picked_for_k,
            Some(PathBuf::from(
                "/home/k/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome"
            )),
            "must skip unreachable root-private 0700 cache even at higher revision"
        );

        let picked_shared = find_playwright_chromium_executable_with_ops(
            None,
            Some("/home/k"),
            Some("/root"),
            Some("/opt/pw"),
            None,
            Some(1000),
            &dropped_k,
            |r| r == root_pw || r == user_pw || r == shared_pw,
            |r| {
                if r == root_pw {
                    vec!["chromium-9000".to_string()]
                } else if r == shared_pw {
                    vec!["chromium-8000".to_string()]
                } else if r == user_pw {
                    vec!["chromium-1234".to_string()]
                } else {
                    Vec::new()
                }
            },
            stat_sim(true, false),
            |p| Some(p.to_path_buf()),
            |_| false,
            |_, _| false,
        );
        assert_eq!(
            picked_shared,
            Some(PathBuf::from(
                "/opt/pw/chromium-8000/chrome-linux64/chrome"
            )),
            "shared 0755 root cache reachable by target user must remain eligible"
        );

        // Non-root process holding supplementary group `2000` CAN access `root:desktop 0750` browser & cache,
        // whereas root-dropped process `setgroups([1000])` cannot.
        let non_root_with_desktop_group = UnixExecIdentity::Explicit {
            uid: 1000,
            gid: 1000,
            groups: vec![2000],
        };
        let group_chrome = Path::new("/opt/desktop-pw/chromium-7000/chrome-linux64/chrome");
        assert!(is_usable_linux_auto_browser_with(
            group_chrome,
            &non_root_with_desktop_group,
            None,
            stat_sim(false, true),
            |p| Some(p.to_path_buf()),
            |_| false,
        ));
        assert!(!is_usable_linux_auto_browser_with(
            group_chrome,
            &dropped_k,
            None,
            stat_sim(false, true),
            |p| Some(p.to_path_buf()),
            |_| false,
        ));
        let picked_group_pw = find_playwright_chromium_executable_with_ops(
            None,
            Some("/home/k"),
            Some("/root"),
            Some("/opt/desktop-pw"),
            None,
            Some(1000),
            &non_root_with_desktop_group,
            |r| r == user_pw || r == group_pw,
            |r| {
                if r == group_pw {
                    vec!["chromium-7000".to_string()]
                } else if r == user_pw {
                    vec!["chromium-1234".to_string()]
                } else {
                    Vec::new()
                }
            },
            stat_sim(false, true),
            |p| Some(p.to_path_buf()),
            |_| false,
            |_, _| false,
        );
        assert_eq!(picked_group_pw, Some(group_chrome.to_path_buf()));

        // 7. Ubuntu umask 0002 (0775) sole-member User Private Group acceptance vs shared-group / 0777 / root 0775 rejection.
        let upg_stat_sim = |cache_uid: u32, cache_gid: u32, cache_mode: u32| {
            move |p: &Path| -> Option<UnixPathTrustMeta> {
                match p.to_string_lossy().as_ref() {
                    "/" | "/home" => Some(dir_meta(0, 0, 0o755)),
                    "/home/k" | "/home/k/.cache" => Some(dir_meta(1000, 1000, 0o700)),
                    "/home/k/.cache/ms-playwright"
                    | "/home/k/.cache/ms-playwright/chromium-1234"
                    | "/home/k/.cache/ms-playwright/chromium-1234/chrome-linux64" => {
                        Some(dir_meta(cache_uid, cache_gid, cache_mode))
                    }
                    "/home/k/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome" => {
                        Some(file_meta(cache_uid, cache_gid, 0o755))
                    }
                    _ => None,
                }
            }
        };
        let resolve_upg = |cache_uid: u32, cache_gid: u32, cache_mode: u32, trusted: Option<u32>, is_priv: bool| {
            find_playwright_chromium_executable_with_ops(
                None,
                Some("/home/k"),
                Some("/root"),
                None,
                None,
                trusted,
                &UnixExecIdentity::Dropped {
                    uid: cache_uid,
                    gid: cache_gid,
                },
                |r| r == user_pw,
                |r| {
                    if r == user_pw {
                        vec!["chromium-1234".to_string()]
                    } else {
                        Vec::new()
                    }
                },
                upg_stat_sim(cache_uid, cache_gid, cache_mode),
                |p| Some(p.to_path_buf()),
                |_| false,
                move |u, g| is_priv && u == 1000 && g == 1000,
            )
        };
        assert_eq!(
            resolve_upg(1000, 1000, 0o775, Some(1000), true),
            Some(PathBuf::from(
                "/home/k/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome"
            )),
            "0775 owned by sole-member private group must be accepted"
        );
        assert_eq!(
            resolve_upg(1000, 1000, 0o775, Some(1000), false),
            None,
            "0775 on shared/unverified group must be rejected"
        );
        assert_eq!(
            resolve_upg(1000, 1000, 0o777, Some(1000), true),
            None,
            "0777 world-writable dir must always be rejected"
        );
        assert_eq!(
            resolve_upg(0, 0, 0o775, Some(0), true),
            None,
            "root 0775 must always be rejected"
        );

        let sample_nss_files = "passwd: files\ngroup: files\n";
        let sample_nss_ubuntu = "passwd: files systemd\ngroup: files systemd\n";
        let sample_nss_ubuntu_initgroups =
            "passwd: files systemd\ngroup: files systemd\ninitgroups: files [SUCCESS=merge] systemd\n";
        let sample_nss_hybrid_sss = "passwd: files sss\ngroup: files systemd\n";
        let sample_nss_hybrid_ldap = "passwd: files\ngroup: files ldap\n";
        let sample_nss_hybrid_initgroups =
            "passwd: files systemd\ngroup: files systemd\ninitgroups: files sss\n";
        let sample_nss_compat = "passwd: compat\ngroup: compat\n";
        let sample_passwd = "root:x:0:0:root:/root:/bin/bash\nk:x:1000:1000::/home/k:/bin/bash\n";
        let sample_passwd_mismatch_gid =
            "root:x:0:0:root:/root:/bin/bash\nk:x:1000:1001::/home/k:/bin/bash\n";
        let passwd_with_second_user =
            "root:x:0:0:root:/root:/bin/bash\nk:x:1000:1000::/home/k:/bin/bash\nother:x:1001:1000::/home/other:/bin/bash\n";
        let group_empty = "root:x:0:\nk:x:1000:\n";
        let group_self = "root:x:0:\nk:x:1000:k\n";
        let group_shared = "root:x:0:\nk:x:1000:k,alice\n";
        let lookup_k = |u: u32| (u == 1000).then(|| ("k".to_string(), 1000u32));
        let empty_static: Vec<String> = Vec::new();
        let static_record = vec!["1000-k.membership".to_string()];
        let dynamic_only = vec!["io.systemd.DynamicUser".to_string()];
        let homed_active = vec![
            "io.systemd.DynamicUser".to_string(),
            "io.systemd.Home".to_string(),
        ];

        assert!(is_sole_member_private_group_with(
            1000,
            1000,
            sample_nss_files,
            None,
            None,
            sample_passwd,
            group_empty,
            &lookup_k,
            &|g| (g == 1000).then(Vec::new),
        ));
        assert!(is_sole_member_private_group_with(
            1000,
            1000,
            sample_nss_ubuntu,
            Some(&dynamic_only),
            Some(&empty_static),
            sample_passwd,
            group_self,
            &lookup_k,
            &|g| (g == 1000).then(|| vec!["k".to_string()]),
        ));
        assert!(is_sole_member_private_group_with(
            1000,
            1000,
            sample_nss_ubuntu_initgroups,
            Some(&dynamic_only),
            Some(&empty_static),
            sample_passwd,
            group_empty,
            &lookup_k,
            &|g| (g == 1000).then(Vec::new),
        ));
        // Hybrid NSS sources (sss, ldap, compat, initgroups sss, systemd-homed active, or static userdb records/unreadable) MUST fail closed!
        assert!(!is_sole_member_private_group_with(
            1000,
            1000,
            sample_nss_hybrid_sss,
            Some(&dynamic_only),
            Some(&empty_static),
            sample_passwd,
            group_empty,
            &lookup_k,
            &|g| (g == 1000).then(Vec::new),
        ));
        assert!(!is_sole_member_private_group_with(
            1000,
            1000,
            sample_nss_hybrid_ldap,
            None,
            None,
            sample_passwd,
            group_empty,
            &lookup_k,
            &|g| (g == 1000).then(Vec::new),
        ));
        assert!(!is_sole_member_private_group_with(
            1000,
            1000,
            sample_nss_hybrid_initgroups,
            Some(&dynamic_only),
            Some(&empty_static),
            sample_passwd,
            group_empty,
            &lookup_k,
            &|g| (g == 1000).then(Vec::new),
        ));
        assert!(!is_sole_member_private_group_with(
            1000,
            1000,
            sample_nss_compat,
            None,
            None,
            sample_passwd,
            group_empty,
            &lookup_k,
            &|g| (g == 1000).then(Vec::new),
        ));
        assert!(!is_sole_member_private_group_with(
            1000,
            1000,
            sample_nss_ubuntu,
            Some(&homed_active),
            Some(&empty_static),
            sample_passwd,
            group_empty,
            &lookup_k,
            &|g| (g == 1000).then(Vec::new),
        ));
        assert!(!is_sole_member_private_group_with(
            1000,
            1000,
            sample_nss_ubuntu,
            Some(&dynamic_only),
            Some(&static_record),
            sample_passwd,
            group_empty,
            &lookup_k,
            &|g| (g == 1000).then(Vec::new),
        ));
        assert!(!is_sole_member_private_group_with(
            1000,
            1000,
            sample_nss_ubuntu,
            Some(&dynamic_only),
            None,
            sample_passwd,
            group_empty,
            &lookup_k,
            &|g| (g == 1000).then(Vec::new),
        ));
        // uid != gid MUST be rejected!
        assert!(!is_sole_member_private_group_with(
            1000,
            1001,
            sample_nss_files,
            None,
            None,
            sample_passwd_mismatch_gid,
            "k:x:1001:\n",
            &|u| (u == 1000).then(|| ("k".to_string(), 1001u32)),
            &|g| (g == 1001).then(Vec::new),
        ));
        assert!(!is_sole_member_private_group_with(
            1000,
            1000,
            sample_nss_files,
            None,
            None,
            sample_passwd,
            group_shared,
            &lookup_k,
            &|g| (g == 1000).then(|| vec!["k".to_string(), "alice".to_string()]),
        ));
        assert!(!is_sole_member_private_group_with(
            1000,
            1000,
            sample_nss_files,
            None,
            None,
            passwd_with_second_user,
            group_empty,
            &lookup_k,
            &|g| (g == 1000).then(Vec::new),
        ));
        assert!(!is_sole_member_private_group_with(
            0,
            0,
            sample_nss_files,
            None,
            None,
            sample_passwd,
            group_empty,
            &|u| (u == 0).then(|| ("root".to_string(), 0u32)),
            &|g| (g == 0).then(Vec::new),
        ));

        // On real Ubuntu host (non-root standard user with UPG), live private-group check passes for current uid==gid.
        #[cfg(target_os = "linux")]
        {
            let cur_uid = unsafe { libc::geteuid() };
            let cur_gid = unsafe { libc::getegid() };
            if cur_uid > 0 && cur_uid == cur_gid && cur_uid < 61_184 {
                let checker = make_cached_private_group_checker();
                if let (Ok(nss), Ok(pw), Ok(gr)) = (
                    std::fs::read_to_string("/etc/nsswitch.conf"),
                    std::fs::read_to_string("/etc/passwd"),
                    std::fs::read_to_string("/etc/group"),
                ) {
                    let userdb = read_userdb_dir_entries(&["/run/systemd/userdb"]);
                    let static_userdb = read_userdb_dir_entries(SYSTEMD_STATIC_USERDB_DIRS);
                    if nsswitch_proves_local_passwd_group_authoritative(
                        &nss,
                        cur_uid,
                        userdb.as_deref(),
                        static_userdb.as_deref(),
                    ) && parse_passwd_entry_for_upg(&pw, cur_uid, cur_gid).is_some()
                    {
                        let _ = gr;
                        assert!(checker(cur_uid, cur_gid));
                    }
                }
            }
        }

        // System auto-browser helper also skips unreachable root-private binaries for `(1000, 1000)` while allowing `0:0`.
        let root_private_chrome = Path::new("/root/.cache/ms-playwright/chromium-9000/chrome-linux64/chrome");
        assert!(!is_usable_linux_auto_browser_with(
            root_private_chrome,
            &dropped_k,
            None,
            stat_sim(false, false),
            |p| Some(p.to_path_buf()),
            |_| false,
        ));
        assert!(is_usable_linux_auto_browser_with(
            root_private_chrome,
            &UnixExecIdentity::Dropped { uid: 0, gid: 0 },
            None,
            stat_sim(false, false),
            |p| Some(p.to_path_buf()),
            |_| false,
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn browser_wait_for_cdp_fails_fast_when_child_exits_early() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("imcodes_browser_early_exit_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let exit_exe = dir.join("chrome-early-exit");
        std::fs::write(&exit_exe, b"#!/bin/sh\nexit 42\n").unwrap();
        std::fs::set_permissions(&exit_exe, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mut ctrl = BrowserController::default();
        let tracker = BrowserCleanupTracker::default();
        let (_cancel_tx, cancel_rx) = watch::channel(0u64);
        let mut args = Map::new();
        args.insert("executablePath".to_string(), json!(exit_exe.to_string_lossy()));
        args.insert("headless".to_string(), json!(true));

        let t0 = Instant::now();
        let res = ctrl
            .run(
                "browser_open",
                &args,
                Instant::now() + Duration::from_secs(10),
                None,
                &tracker,
                cancel_rx,
            )
            .await;
        tracker.drain_all(Duration::from_secs(2)).await;
        let _ = std::fs::remove_dir_all(&dir);

        assert!(!res.ok);
        assert!(!res.timed_out, "early browser exit must not wait for browser_timeout: {res:?}");
        assert_eq!(res.error.as_deref(), Some("browser_process_exited:42"));
        assert!(
            t0.elapsed() < Duration::from_secs(2),
            "expected sub-2s fast failure on early child exit, got {:?}",
            t0.elapsed()
        );
    }

    #[test]
    fn macos_verifier_rejects_arbitrary_unsigned_executable_and_only_accepts_verified_bundles() {
        let dir = std::env::temp_dir().join(format!("imcodes_macos_gate_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let plain_exe = dir.join("open-computer-use");
        std::fs::write(&plain_exe, b"#!/bin/sh\necho hi\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&plain_exe, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        // Plain unsigned executable outside verified .app bundles MUST return None even when executable.
        let plain_verdict = verify_macos_candidate_with(
            &plain_exe,
            Some("24.0.0"),
            |p| Some(p.to_path_buf()),
            |p| Some(p.to_path_buf()),
            |_, _| true,
            is_executable_file,
        );
        assert_eq!(plain_verdict, None);

        // Selecting via macOS release signature gate also rejects the arbitrary executable override.
        let gate_res = select_open_computer_use_binary_with(
            std::slice::from_ref(&plain_exe),
            true,
            plain_exe.to_str(),
            None,
            is_executable_file,
            |cand| {
                verify_macos_candidate_with(
                    cand,
                    Some("24.0.0"),
                    |p| Some(p.to_path_buf()),
                    |p| Some(p.to_path_buf()),
                    |_, _| true,
                    is_executable_file,
                )
                .ok_or("open_computer_use_helper_unavailable")
            },
        );
        assert_eq!(gate_res, Err("open_computer_use_helper_unavailable"));

        // Verified aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent passes when verifier + helper succeed.
        let aidesk_exe = dir
            .join(MACOS_AIDESK_APP_NAME)
            .join("Contents")
            .join("MacOS")
            .join(MACOS_AIDESK_EXECUTABLE);
        std::fs::create_dir_all(aidesk_exe.parent().unwrap()).unwrap();
        std::fs::write(&aidesk_exe, b"#!/bin/sh\n").unwrap();
        let accepted = verify_macos_candidate_with(
            &aidesk_exe,
            Some("22.6.0"),
            |app| Some(app.to_path_buf()),
            |_| None,
            |_, _| true,
            |_| true,
        );
        assert_eq!(accepted, Some(aidesk_exe));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn release_signature_gate_rejects_unsigned_candidates_and_path_fallback() {
        #[cfg(windows)]
        let (abs_unsigned_str, abs_signed_str, path_bin_str) = (
            r"C:\tmp\unsigned\open-computer-use.exe",
            r"C:\ProgramData\aidesk\aiDesk.to by IM.codes.app\Contents\MacOS\aidesk-agent.exe",
            r"C:\usr\local\bin\open-computer-use.exe",
        );
        #[cfg(not(windows))]
        let (abs_unsigned_str, abs_signed_str, path_bin_str) = (
            "/tmp/unsigned/open-computer-use",
            "/Applications/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent",
            "/usr/local/bin/open-computer-use",
        );

        let abs_unsigned = PathBuf::from(abs_unsigned_str);
        let abs_signed = PathBuf::from(abs_signed_str);
        let cands = vec![abs_unsigned.clone(), abs_signed.clone()];

        // Signed platform gate rejects unsigned explicit override and selects signed candidate.
        let picked = select_open_computer_use_binary_with(
            &cands,
            true,
            Some(abs_unsigned_str),
            Some(PathBuf::from(path_bin_str)),
            |_| true,
            |p| {
                if p == abs_signed {
                    Ok(p.to_path_buf())
                } else {
                    Err("open_computer_use_helper_unavailable")
                }
            },
        );
        assert_eq!(picked, Ok(abs_signed));

        // Signed gate fails closed if only unsigned or PATH binary exists.
        let failed = select_open_computer_use_binary_with(
            &[abs_unsigned.clone()],
            true,
            Some(abs_unsigned_str),
            Some(PathBuf::from(path_bin_str)),
            |_| true,
            |_| Err("open_computer_use_helper_unavailable"),
        );
        assert_eq!(failed, Err("open_computer_use_helper_unavailable"));

        // Unsigned / dev platform preserves explicit override.
        let dev_picked = select_open_computer_use_binary_with(
            &[],
            false,
            Some(abs_unsigned_str),
            None,
            |p| p == abs_unsigned,
            |_| unreachable!("dev mode skips release signature check"),
        );
        assert_eq!(dev_picked, Ok(abs_unsigned));
    }

    #[cfg(windows)]
    const WIN_TIMEOUT_HELPER_PID_ENV: &str = "IMCODES_CU_WIN_TIMEOUT_HELPER_PID_FILE";

    #[cfg(windows)]
    #[test]
    fn windows_timeout_descendant_helper() {
        let Ok(pid_file) = std::env::var(WIN_TIMEOUT_HELPER_PID_ENV) else {
            return;
        };
        use std::io::Write as _;
        std::env::remove_var(WIN_TIMEOUT_HELPER_PID_ENV);
        let child = std::process::Command::new(crate::user_context::trusted_windows_cmd_path())
            .args(["/d", "/c", "ping -n 20 127.0.0.1 >nul"])
            .stdin(Stdio::null())
            .stdout(Stdio::inherit())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn descendant ping helper");
        let self_pid = std::process::id();
        let child_pid = child.id();
        std::fs::write(&pid_file, format!("{self_pid} {child_pid}"))
            .expect("write helper pids");
        let mut out = std::io::stdout().lock();
        writeln!(out, "started").unwrap();
        out.flush().unwrap();
        std::thread::sleep(Duration::from_secs(20));
    }

    #[tokio::test]
    async fn shell_timeout_enforces_deadline_even_with_inherited_pipe_descendant_or_saturated_semaphore() {
        let mgr = Arc::new(ComputerUseManager::new());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // 1. Subprocess spawns background descendant holding stdout open: must return near 1s, not 20s,
        // preserve live captured `started` output, and terminate the entire descendant tree (Job Object / PGID).
        #[cfg(windows)]
        let _win_pid_dir_guard = {
            struct DirCleanup(PathBuf);
            impl Drop for DirCleanup {
                fn drop(&mut self) {
                    let _ = std::fs::remove_dir_all(&self.0);
                }
            }
            let dir = std::env::temp_dir().join(format!("imcodes_win_shell_job_{}", Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            DirCleanup(dir)
        };
        #[cfg(windows)]
        let win_pid_path = _win_pid_dir_guard.0.join("bg.pids");
        #[cfg(windows)]
        let pipe_desc_args = {
            let exe_path = std::env::current_exe().expect("current_exe");
            let exe_str = exe_path.to_str().expect("utf8 current_exe");
            let pid_str = win_pid_path.to_str().expect("utf8 pid file");
            assert!(!exe_str.contains('"'), "unexpected quote in current_exe: {exe_str}");
            assert!(!pid_str.contains('"'), "unexpected quote in pid path: {pid_str}");
            json!({
                "shell": "cmd",
                "command": format!(
                    "set \"{WIN_TIMEOUT_HELPER_PID_ENV}={pid_str}\" && \"{exe_str}\" --exact computer_use::tests::windows_timeout_descendant_helper --nocapture"
                )
            })
        };
        #[cfg(not(windows))]
        let pipe_desc_args = json!({
            "command": "sleep 20 & echo started; sleep 20"
        });

        let t0 = Instant::now();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_shell_pipe_desc",
                "tool": "shell_session1",
                "arguments": pipe_desc_args,
                "timeoutMs": 1000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(res["ok"], false);
        assert_eq!(res["timedOut"], true);
        let text = res["content"][0]["text"].as_str().unwrap_or("");
        assert!(text.contains("started"), "live captured stdout must survive deadline abort: {res}");
        let max_elapsed = if cfg!(windows) {
            Duration::from_millis(1800)
        } else {
            Duration::from_millis(1450)
        };
        assert!(
            t0.elapsed() < max_elapsed,
            "shell timeout exceeded deadline noticeably: {:?}",
            t0.elapsed()
        );
        #[cfg(windows)]
        {
            let raw_pids = std::fs::read_to_string(&win_pid_path)
                .expect("descendant PID file must have been written before timeout");
            let pids: Vec<u32> = raw_pids
                .split_whitespace()
                .map(|s| s.parse::<u32>().expect("numeric helper pid"))
                .collect();
            assert_eq!(pids.len(), 2, "expected helper + descendant pid: {raw_pids:?}");
            for pid in pids {
                assert!(pid > 0);
                assert!(
                    !crate::remote_desktop::windows_session::is_pid_alive(pid),
                    "descendant pid {pid} survived Windows Job Object timeout kill"
                );
            }
        }

        // 2. Saturated semaphore + 1000ms timeout must fail at deadline rather than stalling forever.
        let held = mgr.shell_sem.clone().acquire_many_owned(COMPUTER_USE_SHELL_CONCURRENCY_LIMIT as u32).await.unwrap();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_shell_sem_to",
                "tool": "shell_session1",
                "arguments": { "command": "echo hi" },
                "timeoutMs": 1000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let sem_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(sem_res["ok"], false);
        assert_eq!(sem_res["timedOut"], true);
        assert_eq!(sem_res["error"], "shell_concurrency_timeout");
        drop(held);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ocu_slow_initialize_respects_timeout_and_kills_spawned_child_on_cancel() {
        let dir = std::env::temp_dir().join(format!("imcodes_ocu_hang_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let pid_file = dir.join("ocu.pid");
        let stub = dir.join("open-computer-use");
        let script = format!(
            "#!/bin/sh\necho $$ > \"{}\"\nwhile IFS= read -r _line; do sleep 30; done\n",
            pid_file.display()
        );
        std::fs::write(&stub, script).unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        // 1. Direct OcuMcpClient::start checks timeout + child cleanup cleanly on both Linux & macOS
        // without requiring a signed .app bundle for a mock shell script (and allowing headless CI runners).
        let (_cancel_tx, mut cancel_rx) = watch::channel(0u64);
        let t_client = Instant::now();
        let err = match OcuMcpClient::start_for_test_allow_headless_linux(
            stub.clone(),
            "owner-direct".to_string(),
            None,
            Instant::now() + Duration::from_millis(600),
            &mut cancel_rx,
        )
        .await
        {
            Ok(_) => panic!("slow OCU initialize must time out"),
            Err(e) => e,
        };
        assert!(err.contains("timeout") || err.contains("closed"), "unexpected err: {err}");
        assert!(t_client.elapsed() < Duration::from_millis(2000));
        tokio::time::sleep(Duration::from_millis(100)).await;
        if let Ok(pid_str) = std::fs::read_to_string(&pid_file) {
            if let Ok(pid) = pid_str.trim().parse::<i32>() {
                let alive = unsafe { libc::kill(pid, 0) == 0 };
                assert!(!alive, "timed-out OCU helper pid {pid} must be terminated");
            }
        }
        let _ = std::fs::remove_file(&pid_file);

        // 2. End-to-end ComputerUseManager::dispatch with IMCODES_COMPUTER_USE_EXE on Linux
        // (including headless CI containers without X11/Wayland sockets).
        #[cfg(target_os = "linux")]
        {
            let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
            let prev = std::env::var_os("IMCODES_COMPUTER_USE_EXE");
            std::env::set_var("IMCODES_COMPUTER_USE_EXE", &stub);

            let mut mgr_inner = ComputerUseManager::new();
            mgr_inner.test_allow_headless_linux_ocu = true;
            let mgr = Arc::new(mgr_inner);
            let (out_tx, mut out_rx) = mpsc::unbounded_channel();
            let (_auth_tx, auth_rx) = watch::channel(true);

            let t0 = Instant::now();
            mgr.dispatch(
                json!({
                    "type": "computer.use",
                    "correlationId": "corr_ocu_hang_init",
                    "tool": "list_apps",
                    "arguments": {},
                    "timeoutMs": 1000,
                }),
                out_tx,
                auth_rx,
            )
            .await;
            let res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            if let Some(p) = prev {
                std::env::set_var("IMCODES_COMPUTER_USE_EXE", p);
            } else {
                std::env::remove_var("IMCODES_COMPUTER_USE_EXE");
            }
            assert_eq!(res["ok"], false, "{res}");
            assert_eq!(res["timedOut"], true, "{res}");
            assert!(t0.elapsed() < Duration::from_millis(2500));

            tokio::time::sleep(Duration::from_millis(100)).await;
            if let Ok(pid_str) = std::fs::read_to_string(&pid_file) {
                if let Ok(pid) = pid_str.trim().parse::<i32>() {
                    let alive = unsafe { libc::kill(pid, 0) == 0 };
                    assert!(!alive, "timed-out OCU helper pid {pid} must be terminated");
                }
            }
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn browser_open_timeout_and_browser_close_respect_deadline_and_preserve_target_ownership() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ws_endpoint = format!("ws://127.0.0.1:{}/devtools/page/p_hang", addr.port());
        let http_base = format!("http://127.0.0.1:{}", addr.port());
        let hang_close = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let hang_nav = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let close_target_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));

        let ws_c = ws_endpoint.clone();
        let hc_c = Arc::clone(&hang_close);
        let hn_c = Arc::clone(&hang_nav);
        let tc_c = Arc::clone(&close_target_hits);

        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let ws_ep = ws_c.clone();
                let hc = Arc::clone(&hc_c);
                let hn = Arc::clone(&hn_c);
                let tc = Arc::clone(&tc_c);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    if req.to_ascii_lowercase().contains("upgrade: websocket") {
                        let key = req
                            .lines()
                            .find_map(|l| {
                                let (k, v) = l.split_once(':')?;
                                k.eq_ignore_ascii_case("sec-websocket-key").then(|| v.trim().to_string())
                            })
                            .unwrap_or_default();
                        let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
                        let hs = format!(
                            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                        );
                        if stream.write_all(hs.as_bytes()).await.is_err() {
                            return;
                        }
                        let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                            stream,
                            tokio_tungstenite::tungstenite::protocol::Role::Server,
                            None,
                        )
                        .await;
                        while let Some(Ok(msg)) = ws.next().await {
                            let Message::Text(txt) = msg else { continue };
                            let Ok(val) = serde_json::from_str::<Value>(&txt) else { continue };
                            let id = val["id"].as_u64().unwrap_or(0);
                            let method = val["method"].as_str().unwrap_or("");
                            if method == "Page.navigate" && hn.load(std::sync::atomic::Ordering::SeqCst) {
                                let resp = json!({ "id": id, "result": { "frameId": "f1" } });
                                let _ = ws.send(Message::Text(resp.to_string().into())).await;
                                // Never emit Page.loadEventFired while hang_nav == true.
                                continue;
                            }
                            if method == "Target.closeTarget" {
                                tc.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                if hc.load(std::sync::atomic::Ordering::SeqCst) {
                                    tokio::time::sleep(Duration::from_secs(5)).await;
                                    continue;
                                }
                            }
                            let result = match method {
                                "Runtime.evaluate" => json!({ "result": { "value": "Chrome/130.0.0.0" } }),
                                "Page.navigate" => {
                                    let resp = json!({ "id": id, "result": { "frameId": "f1" } });
                                    let _ = ws.send(Message::Text(resp.to_string().into())).await;
                                    let ev = json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } });
                                    let _ = ws.send(Message::Text(ev.to_string().into())).await;
                                    continue;
                                }
                                _ => json!({}),
                            };
                            let resp = json!({ "id": id, "result": result });
                            if ws.send(Message::Text(resp.to_string().into())).await.is_err() {
                                break;
                            }
                        }
                        return;
                    }
                    if req.contains("/json/close/") {
                        tc.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        if hc.load(std::sync::atomic::Ordering::SeqCst) {
                            tokio::time::sleep(Duration::from_secs(5)).await;
                        }
                        let _ = stream
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 18\r\nConnection: close\r\n\r\n\"Target is closing\"")
                            .await;
                        return;
                    }
                    let (status, body) = if req.contains("GET /json/version") {
                        ("200 OK", json!({ "User-Agent": "Chrome/130.0.0.0" }))
                    } else if req.contains("/json/new") {
                        ("200 OK", json!({ "id": "p_hang_target", "webSocketDebuggerUrl": ws_ep }))
                    } else {
                        ("404 Not Found", json!({}))
                    };
                    let body_str = serde_json::to_string(&body).unwrap();
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body_str.len(),
                        body_str
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let mgr = Arc::new(ComputerUseManager::new());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        let owner = json!({
            "sessionName": "s_deadline",
            "sessionInstanceId": "i_deadline",
            "runtimeEpoch": "e_deadline",
        });

        // 1. Hanging browser_open must return timedOut=true promptly near 1000ms (without waiting +800ms in close)
        // AND the owned cleanup task must still invoke Target.closeTarget.
        let t_open = Instant::now();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_open_hang_dl",
                "tool": "browser_open",
                "arguments": { "cdpEndpoint": http_base, "url": "https://hang.test/" },
                "resourceOwner": owner,
                "timeoutMs": 1000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let open_res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(open_res["ok"], false, "{open_res}");
        assert_eq!(open_res["timedOut"], true, "{open_res}");
        assert!(
            t_open.elapsed() < Duration::from_millis(1450),
            "browser_open hung past deadline: {:?}",
            t_open.elapsed()
        );
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(
            close_target_hits.load(std::sync::atomic::Ordering::SeqCst) >= 1,
            "owned cleanup must close external target after browser_open timeout"
        );

        // 2. Open successfully, then test hanging Target.closeTarget on browser_close:
        // must fail at deadline with timedOut=true (NOT ok=true!) AND allow retry once unblocked!
        hang_nav.store(false, std::sync::atomic::Ordering::SeqCst);
        hang_close.store(true, std::sync::atomic::Ordering::SeqCst);
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_open_ok_then_close_hang",
                "tool": "browser_open",
                "arguments": { "cdpEndpoint": http_base, "url": "https://ok.test/" },
                "resourceOwner": owner,
                "timeoutMs": 3000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let open_ok = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(open_ok["ok"], true, "{open_ok}");

        let t_close = Instant::now();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_close_hang",
                "tool": "browser_close",
                "arguments": {},
                "resourceOwner": owner,
                "timeoutMs": 1000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let close_hang = tokio::time::timeout(Duration::from_secs(3), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(close_hang["ok"], false, "hanging browser_close must fail: {close_hang}");
        assert_eq!(close_hang["timedOut"], true, "{close_hang}");
        assert!(t_close.elapsed() < Duration::from_millis(1450));

        // 3. Unblock Target.closeTarget and retry browser_close -> succeeds cleanly!
        hang_close.store(false, std::sync::atomic::Ordering::SeqCst);
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_close_retry_ok",
                "tool": "browser_close",
                "arguments": {},
                "resourceOwner": owner,
                "timeoutMs": 3000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let close_retry = tokio::time::timeout(Duration::from_secs(6), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(close_retry["ok"], true, "{close_retry}");

        srv.abort();
    }

    #[tokio::test]
    async fn browser_disconnected_cdp_close_uses_http_and_preserves_retry_and_early_cancel_cleans_profile() {
        // Part 1: WebSocket drops after browser_open -> browser_snapshot detects dead connection and sets
        // client = None; subsequent browser_close MUST attempt `/json/close/{id}`, fail without dropping
        // target ownership on HTTP 500, and succeed cleanly on retry once HTTP 200 is restored.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ws_endpoint = format!("ws://127.0.0.1:{}/devtools/page/p_drop", addr.port());
        let http_base = format!("http://127.0.0.1:{}", addr.port());
        let (drop_tx, _) = tokio::sync::broadcast::channel::<()>(4);
        let fail_http_close = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let http_close_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));

        let ws_c = ws_endpoint.clone();
        let drop_tx_c = drop_tx.clone();
        let fhc_c = Arc::clone(&fail_http_close);
        let hch_c = Arc::clone(&http_close_hits);
        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let ws_ep = ws_c.clone();
                let mut drop_rx = drop_tx_c.subscribe();
                let fhc = Arc::clone(&fhc_c);
                let hch = Arc::clone(&hch_c);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    if req.to_ascii_lowercase().contains("upgrade: websocket") {
                        let key = req
                            .lines()
                            .find_map(|l| {
                                let (k, v) = l.split_once(':')?;
                                k.eq_ignore_ascii_case("sec-websocket-key").then(|| v.trim().to_string())
                            })
                            .unwrap_or_default();
                        let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
                        let hs = format!(
                            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                        );
                        if stream.write_all(hs.as_bytes()).await.is_err() {
                            return;
                        }
                        let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                            stream,
                            tokio_tungstenite::tungstenite::protocol::Role::Server,
                            None,
                        )
                        .await;
                        loop {
                            let msg_opt = tokio::select! {
                                _ = drop_rx.recv() => {
                                    let _ = ws.close(None).await;
                                    break;
                                }
                                m = ws.next() => m,
                            };
                            let Some(Ok(msg)) = msg_opt else { break };
                            let Message::Text(txt) = msg else { continue };
                            let Ok(val) = serde_json::from_str::<Value>(&txt) else { continue };
                            let id = val["id"].as_u64().unwrap_or(0);
                            let method = val["method"].as_str().unwrap_or("");
                            if method == "Page.navigate" {
                                let _ = ws.send(Message::Text(json!({ "id": id, "result": { "frameId": "f1" } }).to_string().into())).await;
                                let _ = ws.send(Message::Text(json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } }).to_string().into())).await;
                                continue;
                            }
                            let result = match method {
                                "Runtime.evaluate" => {
                                    let expr = val["params"]["expression"].as_str().unwrap_or("");
                                    if expr.contains("document.querySelectorAll") {
                                        json!({
                                            "result": {
                                                "value": {
                                                    "url": "https://drop.test/",
                                                    "title": "DropTest",
                                                    "visibleText": "Hello",
                                                    "elements": []
                                                }
                                            }
                                        })
                                    } else {
                                        json!({ "result": { "value": "Chrome/130.0.0.0" } })
                                    }
                                }
                                "Page.navigate" => {
                                    let resp = json!({ "id": id, "result": { "frameId": "f1" } });
                                    let _ = ws.send(Message::Text(resp.to_string().into())).await;
                                    let ev = json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } });
                                    let _ = ws.send(Message::Text(ev.to_string().into())).await;
                                    continue;
                                }
                                _ => json!({}),
                            };
                            let resp = json!({ "id": id, "result": result });
                            if ws.send(Message::Text(resp.to_string().into())).await.is_err() {
                                break;
                            }
                        }
                        return;
                    }
                    if req.contains("/json/close/") {
                        hch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        if fhc.load(std::sync::atomic::Ordering::SeqCst) {
                            let _ = stream
                                .write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 4\r\nConnection: close\r\n\r\nfail")
                                .await;
                        } else {
                            let _ = stream
                                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                                .await;
                        }
                        return;
                    }
                    let (status, body) = if req.contains("GET /json/version") {
                        ("200 OK", json!({ "User-Agent": "Chrome/130.0.0.0" }))
                    } else if req.contains("/json/new") {
                        ("200 OK", json!({ "id": "p_drop_target", "webSocketDebuggerUrl": ws_ep }))
                    } else {
                        ("404 Not Found", json!({}))
                    };
                    let body_str = serde_json::to_string(&body).unwrap();
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body_str.len(),
                        body_str
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let mgr = Arc::new(ComputerUseManager::new());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        let owner = json!({
            "sessionName": "s_drop",
            "sessionInstanceId": "i_drop",
            "runtimeEpoch": "e_drop",
        });

        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_drop_open",
                "tool": "browser_open",
                "arguments": { "cdpEndpoint": http_base, "url": "https://drop.test/" },
                "resourceOwner": owner,
                "timeoutMs": 3000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let open_res = tokio::time::timeout(Duration::from_secs(6), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(open_res["ok"], true, "{open_res}");
        let _ = drop_tx.send(());
        tokio::time::sleep(Duration::from_millis(50)).await;

        // Snapshot observes closed WS and clears `client` while preserving target ownership.
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_drop_snap",
                "tool": "browser_snapshot",
                "arguments": {},
                "resourceOwner": owner,
                "timeoutMs": 3000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let snap_res = tokio::time::timeout(Duration::from_secs(6), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(snap_res["error"], "browser_session_not_open");

        // Close when HTTP /json/close fails -> MUST NOT return ok=true, MUST hit `/json/close`, and MUST retain target.
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_drop_close_fail",
                "tool": "browser_close",
                "arguments": {},
                "resourceOwner": owner,
                "timeoutMs": 3000,
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let close_fail = tokio::time::timeout(Duration::from_secs(6), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(close_fail["ok"], false, "HTTP 500 close must not report ok: {close_fail}");
        assert_eq!(http_close_hits.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Retry after HTTP recovers -> succeeds via `/json/close/{id}`!
        fail_http_close.store(false, std::sync::atomic::Ordering::SeqCst);
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_drop_close_retry",
                "tool": "browser_close",
                "arguments": {},
                "resourceOwner": owner,
                "timeoutMs": 3000,
            }),
            out_tx,
            auth_rx,
        )
        .await;
        let close_ok = tokio::time::timeout(Duration::from_secs(6), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(close_ok["ok"], true, "{close_ok}");
        assert_eq!(http_close_hits.load(std::sync::atomic::Ordering::SeqCst), 2);
        srv.abort();

        // Part 2: Cancelling startup right after `user_data_dir` creation while async pre-spawn resolution
        // is in progress MUST clean up the newly created profile directory.
        let stub_dir = std::env::temp_dir().join(format!("imcodes_browser_cancel_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&stub_dir).unwrap();
        let fake_browser = stub_dir.join("chrome");
        std::fs::write(&fake_browser, b"#!/bin/sh\nsleep 5\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&fake_browser, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let before_dirs: std::collections::HashSet<PathBuf> = std::fs::read_dir(std::env::temp_dir())
            .unwrap()
            .flatten()
            .filter_map(|e| {
                let is_browser = e
                    .file_name()
                    .to_str()
                    .is_some_and(|s| s.starts_with("imcodes-browser-"));
                is_browser.then(|| e.path())
            })
            .collect();

        let ctrl = Arc::new(Mutex::new(BrowserController {
            test_pre_spawn_delay: Some(Duration::from_millis(800)),
            ..BrowserController::default()
        }));
        let tracker = BrowserCleanupTracker::default();
        let (cancel_tx, cancel_rx) = watch::channel(0u64);
        let mut args = Map::new();
        args.insert("executablePath".to_string(), json!(fake_browser.to_string_lossy()));
        let ctrl_c = Arc::clone(&ctrl);
        let tracker_c = tracker.clone();
        let run_handle = tokio::spawn(async move {
            let mut guard = ctrl_c.lock().await;
            guard
                .run(
                    "browser_open",
                    &args,
                    Instant::now() + Duration::from_secs(5),
                    None,
                    &tracker_c,
                    cancel_rx,
                )
                .await
        });
        tokio::time::sleep(Duration::from_millis(80)).await;
        let _ = cancel_tx.send(1);
        let res = tokio::time::timeout(Duration::from_secs(2), run_handle)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(res.error.as_deref(), Some("authority_revoked"));
        tracker.drain_all(Duration::from_secs(2)).await;

        let after_dirs: Vec<PathBuf> = std::fs::read_dir(std::env::temp_dir())
            .unwrap()
            .flatten()
            .filter_map(|e| {
                let is_browser = e
                    .file_name()
                    .to_str()
                    .is_some_and(|s| s.starts_with("imcodes-browser-"));
                is_browser.then(|| e.path())
            })
            .filter(|p| !before_dirs.contains(p))
            .collect();
        assert!(after_dirs.is_empty(), "early-cancelled browser profile dirs leaked: {after_dirs:?}");
        let _ = std::fs::remove_dir_all(&stub_dir);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_browser_profile_parent_dir_handles_macos_aqua_linux_drop_and_fallback() {
        use std::os::unix::fs::PermissionsExt;

        let probe_root = PathBuf::from("/tmp").join(format!("imcodes_profile_parent_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&probe_root).unwrap();
        let private_dir = probe_root.join("private_0700");
        let shared_dir = probe_root.join("shared_0755");
        std::fs::create_dir_all(&private_dir).unwrap();
        std::fs::create_dir_all(&shared_dir).unwrap();
        std::fs::set_permissions(&private_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(&shared_dir, std::fs::Permissions::from_mode(0o755)).unwrap();

        let cur_uid = unsafe { libc::geteuid() };
        let cur_gid = unsafe { libc::getegid() };
        let other_uid = if cur_uid == 1000 { 1001 } else { 1000 };
        let other_gid = if cur_gid == 1000 { 1001 } else { 1000 };

        // macOS RootAqua with valid user temp_dir uses aqua.temp_dir even if default_temp is 0700
        assert_eq!(
            resolve_browser_profile_parent_dir(
                &private_dir,
                Some("/var/folders/vg/aqua_user/T/"),
                Some((501, 20)),
            ),
            PathBuf::from("/var/folders/vg/aqua_user/T/")
        );

        // macOS RootAqua with empty/whitespace aqua.temp_dir falls back to /tmp
        assert_eq!(
            resolve_browser_profile_parent_dir(&private_dir, Some("   "), Some((501, 20))),
            PathBuf::from("/tmp")
        );

        // Linux privilege drop to another user cannot traverse 0700 parent -> falls back to /tmp
        assert_eq!(
            resolve_browser_profile_parent_dir(&private_dir, None, Some((other_uid, other_gid))),
            PathBuf::from("/tmp")
        );

        // Linux privilege drop with traversable 0755 parent -> preserves default_temp
        assert_eq!(
            resolve_browser_profile_parent_dir(&shared_dir, None, Some((other_uid, other_gid))),
            shared_dir
        );

        // Non-root local run (no drop) preserves default_temp even if 0700
        assert_eq!(
            resolve_browser_profile_parent_dir(&private_dir, None, None),
            private_dir
        );

        let _ = std::fs::remove_dir_all(&probe_root);
    }

    #[cfg(unix)]
    #[test]
    fn exclusive_browser_profile_dir_rejects_symlink_replacement_and_chown_failure() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let probe_root = PathBuf::from("/tmp").join(format!("imcodes_profile_excl_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&probe_root).unwrap();

        // 1. Pre-existing symlink at target path MUST fail exclusively and leave symlink target untouched
        let victim_dir = probe_root.join("victim");
        std::fs::create_dir_all(&victim_dir).unwrap();
        std::fs::set_permissions(&victim_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let victim_meta_before = std::fs::metadata(&victim_dir).unwrap();
        let symlink_path = probe_root.join("imcodes-browser-symlink");
        std::os::unix::fs::symlink(&victim_dir, &symlink_path).unwrap();

        let mut chown_called = false;
        let err = create_exclusive_owned_dir_with(&symlink_path, Some((501, 20)), |_, _, _| {
            chown_called = true;
            Ok(())
        })
        .unwrap_err();
        assert!(err.starts_with("browser_profile_dir_failed:"), "{err}");
        assert!(!chown_called, "chown must never be attempted when symlink exists at path");
        let victim_meta_after = std::fs::metadata(&victim_dir).unwrap();
        assert_eq!(victim_meta_after.uid(), victim_meta_before.uid());
        assert_eq!(victim_meta_after.gid(), victim_meta_before.gid());
        assert_eq!(victim_meta_after.mode(), victim_meta_before.mode());

        // 2. fchown_dir_nofollow rejects symlinks directly, and fchown failure cleans up created dir
        let cur_uid = unsafe { libc::geteuid() };
        let other_uid = if cur_uid == 1000 { 1001 } else { 1000 };
        let cur_gid = unsafe { libc::getegid() };
        let other_gid = if cur_gid == 1000 { 1001 } else { 1000 };
        assert!(
            fchown_dir_nofollow(&symlink_path, cur_uid, cur_gid).is_err(),
            "fchown_dir_nofollow must reject symlink paths"
        );
        let _ = std::fs::remove_file(&symlink_path);

        let fail_dir = probe_root.join("imcodes-browser-chown-fail");
        let err = create_exclusive_owned_dir_with(&fail_dir, Some((501, 20)), |_, _, _| {
            Err(std::io::Error::from_raw_os_error(libc::EPERM))
        })
        .unwrap_err();
        assert!(err.starts_with("browser_profile_chown_failed:"), "{err}");
        assert!(!fail_dir.exists(), "created profile dir must be removed on fchown failure");

        if cur_uid != 0 {
            // Non-root real kernel fchown to another UID must fail with EPERM and clean up both aqua_temp candidate and /tmp fallback
            let err = create_browser_user_data_dir_with(
                &probe_root,
                Some(probe_root.to_str().unwrap()),
                Some((other_uid, other_gid)),
                fchown_dir_fd,
            )
            .unwrap_err();
            assert!(err.contains("browser_profile_chown_failed:"), "{err}");
            let remaining: Vec<_> = std::fs::read_dir(&probe_root)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with("imcodes-browser-"))
                .collect();
            assert!(remaining.is_empty(), "failed profile dir leaked: {remaining:?}");
        }

        // 3. Same-owner create_browser_user_data_dir_with succeeds exclusively with 0700 mode
        let created = create_browser_user_data_dir_with(
            &probe_root,
            Some(probe_root.to_str().unwrap()),
            Some((cur_uid, cur_gid)),
            fchown_dir_fd,
        )
        .unwrap();
        let meta = std::fs::symlink_metadata(&created).unwrap();
        assert!(meta.is_dir());
        assert!(!meta.file_type().is_symlink());
        assert_eq!(meta.mode() & 0o777, 0o700);
        let _ = std::fs::remove_dir_all(&created);

        let _ = std::fs::remove_dir_all(&probe_root);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn wait_for_cdp_fails_immediately_on_early_child_exit_zero_and_nonzero() {
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        for exit_code in [0i32, 1i32] {
            let port = reserve_free_port().unwrap();
            let base = format!("http://127.0.0.1:{port}");
            let child = tokio::process::Command::new("/bin/sh")
                .args(["-c", &format!("exit {exit_code}")])
                .spawn()
                .unwrap();
            let pid = child.id().unwrap_or(0);
            let mut handle = SpawnedBrowserHandle::TokioChild { child, pid };
            let start = Instant::now();
            let err = wait_for_cdp(&http, &base, Some(&mut handle), start + Duration::from_secs(10))
                .await
                .unwrap_err();
            assert_eq!(err, format!("browser_process_exited:{exit_code}"));
            assert!(
                start.elapsed() < Duration::from_secs(2),
                "wait_for_cdp did not fail fast on exit {exit_code}: {:?}",
                start.elapsed()
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn macos_disclaimed_spawn_trampoline_validation_and_command_specs() {
        let aidesk_bin = PathBuf::from(
            "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent",
        );
        let ocu_bin = PathBuf::from(
            "/Library/Application Support/imcodes-node-computer-use/Open Computer Use.app/Contents/MacOS/OpenComputerUse",
        );
        let trampoline = PathBuf::from("/usr/local/bin/imcodes-node-macos");

        assert!(is_macos_disclaimed_ocu_target(&aidesk_bin));
        assert!(is_macos_disclaimed_ocu_target(&ocu_bin));
        assert!(!is_macos_disclaimed_ocu_target(Path::new("/tmp/open-computer-use")));

        // Legacy reclaim guard must ONLY match aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent
        // and NEVER trigger when falling back to standalone Open Computer Use.app.
        assert!(is_macos_aidesk_ocu_binary(&aidesk_bin));
        assert!(!is_macos_aidesk_ocu_binary(&ocu_bin));
        assert!(!is_macos_aidesk_ocu_binary(Path::new(
            "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/Helpers/OpenComputerUse"
        )));
        assert!(!is_macos_aidesk_ocu_binary(Path::new(
            "/usr/local/bin/open-computer-use"
        )));

        // 1. Validation rejects empty, relative, null-byte, and unverified executables.
        assert_eq!(
            validate_disclaimed_macos_spawn_args_with(&[], |_| unreachable!()).unwrap_err(),
            "missing_target_binary"
        );
        assert_eq!(
            validate_disclaimed_macos_spawn_args_with(
                &["aidesk-agent".to_string(), "mcp".to_string()],
                |_| unreachable!()
            )
            .unwrap_err(),
            "relative_target_binary_rejected"
        );
        assert_eq!(
            validate_disclaimed_macos_spawn_args_with(
                &["/tmp/evil".to_string(), "mcp".to_string()],
                |_| None
            )
            .unwrap_err(),
            "unverified_target_binary"
        );
        assert_eq!(
            validate_disclaimed_macos_spawn_args_with(
                &[
                    aidesk_bin.to_string_lossy().into_owned(),
                    "bad\0arg".to_string()
                ],
                |p| Some(p.to_path_buf())
            )
            .unwrap_err(),
            "invalid_target_arg"
        );

        let (verified, forwarded) = validate_disclaimed_macos_spawn_args_with(
            &[
                aidesk_bin.to_string_lossy().into_owned(),
                "mcp".to_string(),
            ],
            |p| Some(p.to_path_buf()),
        )
        .unwrap();
        assert_eq!(verified, aidesk_bin);
        assert_eq!(forwarded, vec!["mcp".to_string()]);

        // 2. RootAqua wraps via launchctl asuser + sudo + env + trampoline --internal-spawn-disclaimed.
        let root_target = MacosOcuSpawnTarget::RootAqua {
            uid: 501,
            name: "k".to_string(),
            home: "/Users/k".to_string(),
            temp_dir: "/var/folders/tmp".to_string(),
        };
        let (prog, args) = build_macos_ocu_spawn_command_spec(
            &root_target,
            &aidesk_bin,
            Some(&trampoline),
        );
        assert_eq!(prog, PathBuf::from("/bin/launchctl"));
        assert_eq!(
            args,
            vec![
                "asuser",
                "501",
                "/usr/bin/sudo",
                "-n",
                "-u",
                "k",
                "/usr/bin/env",
                "HOME=/Users/k",
                "TMPDIR=/var/folders/tmp",
                "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                "/usr/local/bin/imcodes-node-macos",
                "--internal-spawn-disclaimed",
                "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent",
                "mcp",
            ]
        );

        // Fallback when current_exe() is unreachable by aqua.uid runs binary directly cleanly.
        let (fb_prog, fb_args) =
            build_macos_ocu_spawn_command_spec(&root_target, &aidesk_bin, None);
        assert_eq!(fb_prog, PathBuf::from("/bin/launchctl"));
        assert!(!fb_args.contains(&INTERNAL_SPAWN_DISCLAIMED_FLAG.to_string()));
        assert_eq!(
            &fb_args[fb_args.len() - 2..],
            &[
                "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent",
                "mcp",
            ]
        );

        // 3. NonRootCurrentUser uses trampoline --internal-spawn-disclaimed when available.
        let (nr_prog, nr_args) = build_macos_ocu_spawn_command_spec(
            &MacosOcuSpawnTarget::NonRootCurrentUser,
            &aidesk_bin,
            Some(&trampoline),
        );
        assert_eq!(nr_prog, trampoline);
        assert_eq!(
            nr_args,
            vec![
                "--internal-spawn-disclaimed",
                "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app/Contents/MacOS/aidesk-agent",
                "mcp",
            ]
        );
    }

    #[test]
    fn browser_launch_args_keeps_automation_controlled_and_builds_ua_metadata() {
        let dir = Path::new("/tmp/test-browser-profile");
        let empty = Map::new();
        for (is_linux, has_display) in [(false, true), (true, true), (true, false)] {
            let launch_args = build_browser_launch_args_for_display(dir, &empty, is_linux, has_display, 9222);
            assert!(
                launch_args
                    .iter()
                    .any(|a| a == "--disable-blink-features=AutomationControlled"),
                "must retain --disable-blink-features=AutomationControlled: {launch_args:?}"
            );
        }

        let normalized_ua = normalize_browser_user_agent(
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.6778.86 Safari/537.36",
        );
        assert!(!normalized_ua.contains("HeadlessChrome"));
        let meta = build_browser_user_agent_metadata(&normalized_ua).expect("chrome metadata");
        assert_eq!(meta["platform"], json!("macOS"));
        assert_eq!(meta["mobile"], json!(false));
        assert_eq!(meta["bitness"], json!("64"));
        let brands = meta["brands"].as_array().unwrap();
        assert!(brands.iter().any(|b| b["brand"] == json!("Google Chrome") && b["version"] == json!("131")));
        assert!(!meta.to_string().contains("HeadlessChrome"));

        let edge_meta = build_browser_user_agent_metadata(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.51",
        )
        .expect("edge metadata");
        assert_eq!(edge_meta["platform"], json!("Windows"));
        assert!(edge_meta["brands"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["brand"] == json!("Microsoft Edge")));

        assert!(build_browser_user_agent_metadata("CustomAgent/1.0").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn macos_disclaimed_browser_whitelist_and_command_specs() {
        let chrome = PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
        let edge = PathBuf::from("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
        let chromium = PathBuf::from("/Applications/Chromium.app/Contents/MacOS/Chromium");
        let trampoline = PathBuf::from("/Library/Application Support/imcodes-node/imcodes-node-macos");

        assert!(is_macos_disclaimed_browser_target(&chrome));
        assert!(is_macos_disclaimed_browser_target(&edge));
        assert!(is_macos_disclaimed_browser_target(&chromium));
        assert!(is_macos_disclaimed_target(&chrome));

        // Reject untrusted /tmp, relative, traversal, symlink, or unsigned override paths.
        assert!(!is_macos_disclaimed_browser_target(Path::new("/tmp/Google Chrome")));
        assert!(!is_macos_disclaimed_browser_target(Path::new("Google Chrome")));
        assert!(!is_macos_disclaimed_browser_target(Path::new(
            "/Applications/Google Chrome.app/Contents/MacOS/../../MacOS/Google Chrome"
        )));
        assert!(!is_macos_disclaimed_browser_target(Path::new(
            "/Users/k/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        )));

        assert!(verify_macos_disclaimed_browser_candidate_with(
            &chrome,
            |_| true,
            |_| true,
            |_, spec| spec.bundle_id == "com.google.Chrome" && spec.team_id.as_deref() == Some("EQHXZ8M8AV"),
        )
        .is_some());
        assert!(verify_macos_disclaimed_browser_candidate_with(
            &chrome,
            |_| false, // symlink present
            |_| true,
            |_, _| true,
        )
        .is_none());
        assert!(verify_macos_disclaimed_browser_candidate_with(
            &chrome,
            |_| true,
            |_| true,
            |_, _| false, // bad signature
        )
        .is_none());

        let launch_args = vec![
            "--remote-debugging-port=9222".to_string(),
            "--no-first-run".to_string(),
            "about:blank".to_string(),
        ];
        let root_target = MacosOcuSpawnTarget::RootAqua {
            uid: 501,
            name: "k".to_string(),
            home: "/Users/k".to_string(),
            temp_dir: "/var/folders/tmp".to_string(),
        };
        let (r_prog, r_args) = build_macos_browser_spawn_command_spec(
            &root_target,
            &chrome,
            &launch_args,
            Some(&trampoline),
        );
        assert_eq!(r_prog, PathBuf::from("/bin/launchctl"));
        assert!(r_args.contains(&INTERNAL_SPAWN_DISCLAIMED_FLAG.to_string()));
        assert!(r_args.ends_with(&[
            "/Library/Application Support/imcodes-node/imcodes-node-macos".to_string(),
            "--internal-spawn-disclaimed".to_string(),
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".to_string(),
            "--remote-debugging-port=9222".to_string(),
            "--no-first-run".to_string(),
            "about:blank".to_string(),
        ]));

        let (nr_prog, nr_args) = build_macos_browser_spawn_command_spec(
            &MacosOcuSpawnTarget::NonRootCurrentUser,
            &chrome,
            &launch_args,
            Some(&trampoline),
        );
        assert_eq!(nr_prog, trampoline);
        assert_eq!(nr_args[0], INTERNAL_SPAWN_DISCLAIMED_FLAG);
        assert_eq!(nr_args[1], chrome.to_string_lossy());
        assert_eq!(&nr_args[2..], launch_args.as_slice());
    }

    #[tokio::test]
    async fn cdp_session_config_skips_runtime_enable_and_falls_back_without_metadata() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ws_url = format!("ws://127.0.0.1:{}/devtools/page/1", addr.port());
        let recorded = Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
        let recorded_srv = Arc::clone(&recorded);

        let srv = tokio::spawn(async move {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let mut buf = vec![0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            if n == 0 {
                return;
            }
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let key = req
                .lines()
                .find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    k.eq_ignore_ascii_case("sec-websocket-key").then(|| v.trim().to_string())
                })
                .unwrap_or_default();
            let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
            let hs = format!(
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
            );
            stream.write_all(hs.as_bytes()).await.unwrap();
            let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                stream,
                tokio_tungstenite::tungstenite::protocol::Role::Server,
                None,
            )
            .await;
            while let Some(Ok(msg)) = ws.next().await {
                let Message::Text(txt) = msg else { continue };
                let Ok(val) = serde_json::from_str::<Value>(&txt) else { continue };
                let id = val["id"].as_u64().unwrap_or(0);
                let method = val["method"].as_str().unwrap_or("").to_string();
                let params = val["params"].clone();
                recorded_srv.lock().unwrap().push((method.clone(), params.clone()));
                if method == "Emulation.setUserAgentOverride" && params.get("userAgentMetadata").is_some() {
                    let err_resp = json!({
                        "id": id,
                        "error": { "code": -32602, "message": "Invalid parameters: userAgentMetadata unsupported" }
                    });
                    let _ = ws.send(Message::Text(err_resp.to_string().into())).await;
                    continue;
                }
                let result = if method == "Runtime.evaluate" {
                    json!({ "result": { "value": null } })
                } else {
                    json!({})
                };
                if ws
                    .send(Message::Text(json!({ "id": id, "result": result }).to_string().into()))
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });

        let empty = Map::new();
        let client = connect_and_configure_page(
            &ws_url,
            &empty,
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/130.0.0.0 Safari/537.36",
            Instant::now() + Duration::from_secs(5),
        )
        .await
        .unwrap();
        client.close();
        let _ = tokio::time::timeout(Duration::from_secs(2), srv).await;

        let calls = recorded.lock().unwrap();
        let methods: Vec<&str> = calls.iter().map(|(m, _)| m.as_str()).collect();
        assert!(!methods.contains(&"Runtime.enable"), "must not unconditionally call Runtime.enable: {methods:?}");
        let ua_calls: Vec<&Value> = calls
            .iter()
            .filter(|(m, _)| m == "Emulation.setUserAgentOverride")
            .map(|(_, p)| p)
            .collect();
        assert_eq!(ua_calls.len(), 2);
        assert!(ua_calls[0].get("userAgentMetadata").is_some());
        assert_eq!(
            ua_calls[1]["userAgent"].as_str().unwrap().contains("HeadlessChrome"),
            false
        );
        assert!(ua_calls[1].get("userAgentMetadata").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn unix_trampoline_accessibility_check_rejects_root_only_parent_dirs() {
        let exe = Path::new("/var/root/bin/imcodes-edge");
        let root_only_ok = is_path_executable_by_unix_user_with(exe, 501, 20, |p| match p.to_str() {
            Some("/" | "/var") => Some((true, false, 0o755, 0, 0)),
            Some("/var/root") => Some((true, false, 0o700, 0, 0)),
            Some("/var/root/bin") => Some((true, false, 0o755, 0, 0)),
            Some("/var/root/bin/imcodes-edge") => Some((false, true, 0o755, 0, 0)),
            _ => None,
        });
        assert!(!root_only_ok, "0700 root parent dir must fail accessibility for uid 501");

        let public_ok = is_path_executable_by_unix_user_with(
            Path::new("/usr/local/bin/imcodes-edge"),
            501,
            20,
            |p| match p.to_str() {
                Some("/" | "/usr" | "/usr/local" | "/usr/local/bin") => {
                    Some((true, false, 0o755, 0, 0))
                }
                Some("/usr/local/bin/imcodes-edge") => Some((false, true, 0o755, 0, 0)),
                _ => None,
            },
        );
        assert!(public_ok);
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    #[tokio::test]
    async fn linux_ocu_binary_skips_0700_locked_dir_and_enforces_root_trust_and_session_consistency() {
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::PermissionsExt;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let root = std::env::temp_dir().join(format!("imcodes_linux_ocu_perm_{}", Uuid::new_v4()));
        let locked_parent = root.join("var_lib_imcodes_node");
        let locked_helper = locked_parent.join("computer-use-helper");
        let locked_bin = locked_helper.join("open-computer-use");
        let locked_to_public_link = locked_helper.join("link-to-public");
        let public_parent = root.join("opt_imcodes");
        let public_helper = public_parent.join("computer-use-helper").join("linux-x64");
        let public_bin = public_helper.join("open-computer-use");
        let public_good_link = public_helper.join("good-link");
        let public_rel_bad_link = public_helper.join("rel-bad-link");
        let state_dir = root.join("etc_imcodes_node");
        let symlink_escape = public_helper.join("open-computer-use-escape");

        std::fs::create_dir_all(&locked_helper).unwrap();
        std::fs::create_dir_all(&public_helper).unwrap();
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::write(&locked_bin, b"#!/bin/sh\necho locked\n").unwrap();
        std::fs::write(&public_bin, b"#!/bin/sh\necho public\n").unwrap();
        std::os::unix::fs::symlink(&locked_bin, &symlink_escape).unwrap();
        std::os::unix::fs::symlink(&public_bin, &locked_to_public_link).unwrap();
        std::os::unix::fs::symlink(&public_bin, &public_good_link).unwrap();
        std::os::unix::fs::symlink("../../../var_lib_imcodes_node/computer-use-helper/open-computer-use", &public_rel_bad_link).unwrap();

        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&public_parent, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(
            public_parent.join("computer-use-helper"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        std::fs::set_permissions(&public_helper, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&public_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&locked_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&locked_helper, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&locked_parent, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(&state_dir, std::fs::Permissions::from_mode(0o700)).unwrap();

        // Simulate a target desktop user different from the owner of `locked_parent` (0700).
        let cur_uid = unsafe { libc::geteuid() };
        let other_uid = if cur_uid == 1000 { 2000 } else { 1000 };
        let other_gid = other_uid;

        // P0 #1: Symlink INSIDE a private 0700 dir pointing to an accessible 0755 target MUST be rejected
        // because execve(original_path) under dropped privileges fails traversing the 0700 parent!
        assert!(
            !is_path_executable_by_unix_user_real(&locked_to_public_link, other_uid, other_gid),
            "symlink inside 0700 parent pointing to 0755 binary must be rejected"
        );
        assert!(
            !is_path_executable_by_unix_user_real(&public_rel_bad_link, other_uid, other_gid),
            "relative symlink resolving through 0700 parent must be rejected"
        );
        assert!(
            is_path_executable_by_unix_user_real(&public_good_link, other_uid, other_gid),
            "symlink along accessible 0755 chain pointing to 0755 target must be accepted"
        );

        let selected = select_open_computer_use_binary_with(
            &[
                locked_bin.clone(),
                locked_to_public_link.clone(),
                symlink_escape.clone(),
                public_rel_bad_link.clone(),
                public_bin.clone(),
            ],
            false,
            None,
            None,
            |p| is_path_executable_by_unix_user_real(p, other_uid, other_gid),
            |p| Ok(p.to_path_buf()),
        );
        assert_eq!(
            selected,
            Ok(public_bin.clone()),
            "must skip 0700-parented bins, symlinks inside 0700 dirs, and symlink-escaped candidates"
        );

        // Explicit IMCODES_COMPUTER_USE_EXE pointing to an inaccessible 0700-parented binary or symlink fails closed.
        for bad_explicit in [&locked_bin, &locked_to_public_link] {
            let explicit_locked = select_open_computer_use_binary_with(
                std::slice::from_ref(&public_bin),
                false,
                bad_explicit.to_str(),
                Some(public_bin.clone()),
                |p| is_path_executable_by_unix_user_real(p, other_uid, other_gid),
                |p| Ok(p.to_path_buf()),
            );
            assert_eq!(explicit_locked, Err("open_computer_use_helper_unavailable"));
        }

        // Linux candidate list includes /opt/imcodes/computer-use-helper paths.
        let linux_cands = non_macos_open_computer_use_candidates(
            Some(&state_dir),
            None,
            None,
            None,
            "linux",
            "x86_64",
        );
        assert!(linux_cands.contains(&PathBuf::from("/opt/imcodes/computer-use-helper/open-computer-use")));
        assert!(linux_cands.contains(&PathBuf::from(
            "/opt/imcodes/computer-use-helper/linux-x64/open-computer-use"
        )));

        // P0 #3: System helper reuse check rejects untrusted pre-existing owner/mode/symlink and accepts clean root chain.
        let dir_meta = |uid: u32, mode: u32| UnixPathMeta {
            is_dir: true,
            is_file: false,
            is_symlink: false,
            mode,
            uid,
            gid: uid,
        };
        let file_meta = |uid: u32, mode: u32| UnixPathMeta {
            is_dir: false,
            is_file: true,
            is_symlink: false,
            mode,
            uid,
            gid: uid,
        };
        let target_sys_bin = Path::new("/opt/imcodes/computer-use-helper/linux-x64/open-computer-use");
        assert!(is_path_trusted_root_chain_with(
            target_sys_bin,
            None,
            0,
            |p| match p.to_str() {
                Some("/" | "/opt" | "/opt/imcodes" | "/opt/imcodes/computer-use-helper" | "/opt/imcodes/computer-use-helper/linux-x64") => {
                    Some(dir_meta(0, 0o755))
                }
                Some("/opt/imcodes/computer-use-helper/linux-x64/open-computer-use") => Some(file_meta(0, 0o755)),
                _ => None,
            },
            |_| None,
        ));
        // Wrong owner on /opt/imcodes must be rejected for reuse.
        assert!(!is_path_trusted_root_chain_with(
            target_sys_bin,
            None,
            0,
            |p| match p.to_str() {
                Some("/" | "/opt" | "/opt/imcodes/computer-use-helper" | "/opt/imcodes/computer-use-helper/linux-x64") => {
                    Some(dir_meta(0, 0o755))
                }
                Some("/opt/imcodes") => Some(dir_meta(1000, 0o755)),
                Some("/opt/imcodes/computer-use-helper/linux-x64/open-computer-use") => Some(file_meta(0, 0o755)),
                _ => None,
            },
            |_| None,
        ));
        // Group/world-writable directory (0775) or binary (0777) must be rejected for reuse.
        assert!(!is_path_trusted_root_chain_with(
            target_sys_bin,
            None,
            0,
            |p| match p.to_str() {
                Some("/" | "/opt" | "/opt/imcodes" | "/opt/imcodes/computer-use-helper") => Some(dir_meta(0, 0o755)),
                Some("/opt/imcodes/computer-use-helper/linux-x64") => Some(dir_meta(0, 0o775)),
                Some("/opt/imcodes/computer-use-helper/linux-x64/open-computer-use") => Some(file_meta(0, 0o755)),
                _ => None,
            },
            |_| None,
        ));
        assert!(!is_path_trusted_root_chain_with(
            target_sys_bin,
            None,
            0,
            |p| match p.to_str() {
                Some("/" | "/opt" | "/opt/imcodes" | "/opt/imcodes/computer-use-helper" | "/opt/imcodes/computer-use-helper/linux-x64") => {
                    Some(dir_meta(0, 0o755))
                }
                Some("/opt/imcodes/computer-use-helper/linux-x64/open-computer-use") => Some(file_meta(1000, 0o755)),
                _ => None,
            },
            |_| None,
        ));

        // P0 #3 (real fd chain): ensure_trusted_dir_chain_from rejects pre-existing untrusted owner/mode & symlinks,
        // and verifies cache/atomic_write_file_at inside the opened dirfd.
        let trusted_anchor = root.join("trusted_opt_anchor");
        std::fs::create_dir_all(&trusted_anchor).unwrap();
        std::fs::set_permissions(&trusted_anchor, std::fs::Permissions::from_mode(0o755)).unwrap();

        let (sys_dest, sys_fd) = ensure_trusted_dir_chain_from(
            &trusted_anchor,
            &["imcodes", "computer-use-helper", "linux-x64"],
            0,
            0,
            cur_uid,
        )
        .unwrap();
        assert_eq!(sys_dest, trusted_anchor.join("imcodes/computer-use-helper/linux-x64"));
        for d in [
            trusted_anchor.join("imcodes"),
            trusted_anchor.join("imcodes/computer-use-helper"),
            sys_dest.clone(),
        ] {
            assert_eq!(std::fs::metadata(d).unwrap().permissions().mode() & 0o777, 0o755);
        }
        assert_eq!(
            std::fs::metadata(&state_dir).unwrap().permissions().mode() & 0o777,
            0o700
        );

        // Pre-existing group-writable dir MUST fail closed (never fchmodded into acceptance).
        let writable_anchor = root.join("writable_anchor");
        std::fs::create_dir_all(writable_anchor.join("imcodes")).unwrap();
        std::fs::set_permissions(&writable_anchor, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(writable_anchor.join("imcodes"), std::fs::Permissions::from_mode(0o775)).unwrap();
        let writable_err = ensure_trusted_dir_chain_from(
            &writable_anchor,
            &["imcodes", "computer-use-helper", "linux-x64"],
            0,
            0,
            cur_uid,
        );
        assert!(writable_err.is_err(), "pre-existing 0775 dir must fail closed: {writable_err:?}");

        // Pre-existing wrong-owner dir MUST fail closed (never fchowned).
        let wrong_owner_uid = if cur_uid == 0 { 1000 } else { 0 };
        let owner_err = ensure_trusted_dir_chain_from(
            &trusted_anchor,
            &["imcodes", "computer-use-helper", "linux-x64"],
            0,
            0,
            wrong_owner_uid,
        );
        assert!(owner_err.is_err(), "wrong-owner pre-existing dir must fail closed: {owner_err:?}");

        // Rejects symlink components in system helper chain.
        let sym_anchor = root.join("sym_anchor");
        std::fs::create_dir_all(&sym_anchor).unwrap();
        std::fs::set_permissions(&sym_anchor, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(&public_helper, sym_anchor.join("imcodes")).unwrap();
        let sym_err = ensure_trusted_dir_chain_from(
            &sym_anchor,
            &["imcodes", "computer-use-helper", "linux-x64"],
            0,
            0,
            cur_uid,
        );
        assert!(sym_err.is_err(), "symlink helper dir must fail closed: {sym_err:?}");

        // Cache hit inside trusted dirfd rejects writable (0777) binary, accepts clean atomic write.
        let fake_sha = "a".repeat(64);
        std::fs::write(sys_dest.join("open-computer-use"), b"#!/bin/sh\n").unwrap();
        std::fs::set_permissions(sys_dest.join("open-computer-use"), std::fs::Permissions::from_mode(0o777)).unwrap();
        std::fs::write(sys_dest.join(OCU_SOURCE_DIGEST_FILENAME), format!("{fake_sha}\n")).unwrap();
        assert!(!is_trusted_linux_root_helper_cached_at(
            sys_fd.as_raw_fd(),
            "open-computer-use",
            OCU_SOURCE_DIGEST_FILENAME,
            &fake_sha,
            cur_uid,
        ));
        atomic_write_file_at(sys_fd.as_raw_fd(), ".ocu.tmp", "open-computer-use", b"#!/bin/sh\necho ok\n", 0o755).unwrap();
        atomic_write_file_at(
            sys_fd.as_raw_fd(),
            ".digest.tmp",
            OCU_SOURCE_DIGEST_FILENAME,
            format!("{fake_sha}\n").as_bytes(),
            0o644,
        )
        .unwrap();
        assert!(is_trusted_linux_root_helper_cached_at(
            sys_fd.as_raw_fd(),
            "open-computer-use",
            OCU_SOURCE_DIGEST_FILENAME,
            &fake_sha,
            cur_uid,
        ));
        drop(sys_fd);

        // Non-root selects state_dir/computer-use-helper/<arch> and keeps state_dir at 0700.
        let nonroot_dest = ensure_linux_nonroot_ocu_dest_dir(&state_dir, "linux-x64").unwrap();
        assert_eq!(
            nonroot_dest,
            state_dir.join("computer-use-helper").join("linux-x64")
        );
        assert_eq!(
            std::fs::metadata(&state_dir).unwrap().permissions().mode() & 0o777,
            0o700
        );

        // PATH lookup for dropped-privilege target user skips 0700-locked dir and selects 0755 dir.
        let joined_path = std::env::join_paths([&locked_helper, &public_helper]).unwrap();
        let path_found = find_in_path_matching_with(
            "open-computer-use",
            Some(joined_path.as_os_str()),
            None,
            |p| is_path_executable_by_unix_user_real(p, other_uid, other_gid),
        );
        assert_eq!(path_found, Some(public_bin.clone()));

        // P0 #2: Single desktop context binds selection + spawn across session switches, and fails closed when no desktop user exists.
        let user_a_bin = root.join("user_a_ocu");
        let user_b_bin = root.join("user_b_ocu");
        let make_ctx = |uid: u32, name: &str| LinuxDesktopContext {
            user: Some(crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
                name: name.to_string(),
                uid,
                gid: uid,
                home: format!("/home/{name}"),
            }),
            env: HashMap::new(),
            has_graphical_display: true,
        };

        // Case 2a: root without active desktop user must NEVER fall back to root executable check.
        let res_calls = AtomicUsize::new(0);
        let no_user_res = prepare_linux_ocu_launch_with(
            Some(&state_dir),
            false,
            true,
            true,
            || async { Err("linux_no_active_desktop_user") },
            |_, _| {
                res_calls.fetch_add(1, Ordering::SeqCst);
                Ok(public_bin.clone())
            },
            || async { Ok::<(), (&'static str, String)>(()) },
            |_| async { Ok(Ok(public_bin.clone())) },
        )
        .await;
        assert!(matches!(no_user_res, Err((ref e, false)) if e == "linux_no_active_desktop_user"));
        assert_eq!(res_calls.load(Ordering::SeqCst), 0);

        // Case 2b: fast-path selection invokes resolve_ctx exactly once and returns consistent (bin, ctx).
        let fast_ctx_calls = AtomicUsize::new(0);
        let (fast_bin, fast_ctx) = prepare_linux_ocu_launch_with(
            Some(&state_dir),
            false,
            true,
            true,
            || {
                let n = fast_ctx_calls.fetch_add(1, Ordering::SeqCst);
                async move {
                    assert_eq!(n, 0);
                    Ok(make_ctx(1000, "alice"))
                }
            },
            |_, target| match target {
                Some((1000, 1000)) => Ok(user_a_bin.clone()),
                _ => Err("open_computer_use_helper_unavailable"),
            },
            || async { Ok::<(), (&'static str, String)>(()) },
            |_| async { unreachable!("install must not run on fast hit") },
        )
        .await
        .unwrap();
        assert_eq!(fast_ctx_calls.load(Ordering::SeqCst), 1);
        assert_eq!(fast_bin, user_a_bin);
        assert_eq!(fast_ctx.user.unwrap().uid, 1000);

        // Case 2c: session switches UserA -> UserB during install -> post-install re-resolves UserB and re-selects UserB_bin.
        let switch_phase = AtomicUsize::new(0);
        let (switched_bin, switched_ctx) = prepare_linux_ocu_launch_with(
            Some(&state_dir),
            false,
            true,
            true,
            || {
                let phase = switch_phase.load(Ordering::SeqCst);
                async move {
                    if phase == 0 {
                        Ok(make_ctx(1000, "alice"))
                    } else {
                        Ok(make_ctx(2000, "bob"))
                    }
                }
            },
            |_, target| {
                let phase = switch_phase.load(Ordering::SeqCst);
                if phase == 0 {
                    // Before install finishes, helper isn't installed yet.
                    Err("open_computer_use_helper_unavailable")
                } else {
                    // After install + session switch, MUST be called with UserB (2000, 2000), NOT stale UserA (1000, 1000).
                    assert_eq!(target, Some((2000, 2000)));
                    Ok(user_b_bin.clone())
                }
            },
            || async { Ok::<(), (&'static str, String)>(()) },
            |_| {
                switch_phase.store(1, Ordering::SeqCst);
                async { Ok(Ok(user_b_bin.clone())) }
            },
        )
        .await
        .unwrap();
        assert_eq!(switched_bin, user_b_bin);
        assert_eq!(switched_ctx.user.unwrap().uid, 2000);

        // Relative helper paths MUST anchor against the selection base (daemon cwd) into an absolute
        // path preserving original components, and OcuMcpClient spawn with a distinct target home must
        // execute the checked helper (never a same-named decoy inside target_home) and fail closed when unreachable.
        let daemon_cwd = root.join("daemon_cwd");
        let target_home = root.join("target_home");
        std::fs::create_dir_all(daemon_cwd.join("rel_sub")).unwrap();
        std::fs::create_dir_all(daemon_cwd.join("locked_rel")).unwrap();
        std::fs::create_dir_all(target_home.join("rel_sub")).unwrap();
        std::fs::create_dir_all(target_home.join("only_in_home")).unwrap();

        let daemon_ocu_marker = daemon_cwd.join("ran_from_daemon.txt");
        let home_ocu_marker = target_home.join("ran_from_home.txt");
        let mcp_stub = |marker: &Path| {
            format!(
                "#!/bin/sh\necho hit > \"{}\"\nwhile IFS= read -r line; do\n  id=$(printf '%s\\n' \"$line\" | sed -n 's/.*\"id\":\\([0-9]*\\).*/\\1/p')\n  [ -n \"$id\" ] && printf '{{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{{\"protocolVersion\":\"2025-03-26\",\"capabilities\":{{}},\"serverInfo\":{{\"name\":\"stub\",\"version\":\"1.0\"}}}}}}\\n' \"$id\"\ndone\n",
                marker.display()
            )
        };
        let daemon_rel_real = daemon_cwd.join("rel_sub").join("open-computer-use");
        let home_decoy = target_home.join("rel_sub").join("open-computer-use");
        let home_only_bin = target_home.join("only_in_home").join("open-computer-use");
        std::fs::write(&daemon_rel_real, mcp_stub(&daemon_ocu_marker)).unwrap();
        std::fs::write(&home_decoy, mcp_stub(&home_ocu_marker)).unwrap();
        std::fs::write(&home_only_bin, mcp_stub(&home_ocu_marker)).unwrap();
        for p in [&daemon_cwd, &daemon_cwd.join("rel_sub"), &target_home, &target_home.join("rel_sub"), &target_home.join("only_in_home")] {
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        for b in [&daemon_rel_real, &home_decoy, &home_only_bin] {
            std::fs::set_permissions(b, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        // Symlink inside daemon_cwd pointing to public_bin via 0700 dir must still be rejected after anchoring.
        let locked_rel_link = daemon_cwd.join("locked_rel").join("link-ocu");
        std::os::unix::fs::symlink(&public_bin, &locked_rel_link).unwrap();
        std::fs::set_permissions(daemon_cwd.join("locked_rel"), std::fs::Permissions::from_mode(0o700)).unwrap();
        // Accessible symlink chain inside daemon_cwd preserves original components when anchored.
        let daemon_link_dir = daemon_cwd.join("via_link");
        std::os::unix::fs::symlink(daemon_cwd.join("rel_sub"), &daemon_link_dir).unwrap();

        // 1. Relative IMCODES_COMPUTER_USE_EXE resolves against daemon_cwd into an absolute path with
        // original symlink components intact, and spawning with u.home = target_home runs daemon_cwd's binary.
        let resolved_rel_explicit = resolve_non_macos_open_computer_use_binary_with(
            None,
            None,
            None,
            Some("./via_link/open-computer-use"),
            None,
            Some(&daemon_cwd),
            "linux",
            "x86_64",
            false,
            |cand, is_explicit| {
                assert!(cand.is_absolute());
                assert!(is_explicit);
                is_path_executable_by_unix_user_real_in(cand, Some(&daemon_cwd), other_uid, other_gid)
            },
            |p| Ok(p.to_path_buf()),
        )
        .unwrap();
        assert_eq!(resolved_rel_explicit, daemon_cwd.join("via_link").join("open-computer-use"));
        assert!(resolved_rel_explicit.is_absolute());

        #[cfg(target_os = "linux")]
        {
            let cur_gid = unsafe { libc::getegid() };
            let mut env_map = HashMap::new();
            env_map.insert("PATH".to_string(), "/usr/bin:/bin".to_string());
            let spawn_ctx = LinuxDesktopContext {
                user: Some(crate::remote_desktop::linux_desktop::LinuxDesktopUserProfile {
                    name: "targetuser".to_string(),
                    uid: cur_uid,
                    gid: cur_gid,
                    home: target_home.to_string_lossy().into_owned(),
                }),
                env: env_map,
                has_graphical_display: true,
            };
            let (_tx, mut crx) = watch::channel(0u64);
            let mut client = OcuMcpClient::start_with_linux_context(
                resolved_rel_explicit.clone(),
                "owner-rel-test".to_string(),
                None,
                Some(spawn_ctx.clone()),
                Instant::now() + Duration::from_secs(3),
                &mut crx,
                false,
            )
            .await
            .unwrap();
            client.close().await;
            assert!(daemon_ocu_marker.exists(), "must execute checked daemon_cwd binary");
            assert!(!home_ocu_marker.exists(), "must NEVER execute decoy inside target_home");

            // Passing an unanchored relative path directly to Linux OcuMcpClient::spawn must fail closed.
            let unanchored_err = OcuMcpClient::start_with_linux_context(
                PathBuf::from("rel_sub/open-computer-use"),
                "owner-rel-reject".to_string(),
                None,
                Some(spawn_ctx),
                Instant::now() + Duration::from_secs(3),
                &mut crx,
                false,
            )
            .await;
            assert!(
                matches!(unanchored_err, Err(ref e) if e == "open_computer_use_helper_unavailable"),
                "unanchored relative binary must fail closed: {:?}",
                unanchored_err.err()
            );
            assert!(!home_ocu_marker.exists());
        }

        // 2. Relative IMCODES_COMPUTER_USE_EXE that exists ONLY in target_home (missing in daemon_cwd),
        // or traverses a 0700 locked directory in daemon_cwd, or has resolve_cwd=None MUST fail closed
        // without falling back to public_bin candidates.
        for bad_rel in [
            "only_in_home/open-computer-use",
            "locked_rel/link-ocu",
            "rel_sub/../locked_rel/link-ocu",
        ] {
            let res = resolve_non_macos_open_computer_use_binary_with(
                Some(&public_parent),
                None,
                None,
                Some(bad_rel),
                None,
                Some(&daemon_cwd),
                "linux",
                "x86_64",
                false,
                |cand, is_explicit| {
                    is_path_executable_by_unix_user_real_in(
                        cand,
                        Some(&daemon_cwd),
                        other_uid,
                        other_gid,
                    ) && (is_explicit
                        || is_path_trusted_root_chain_real_in(cand, Some(&daemon_cwd), 0))
                },
                |p| Ok(p.to_path_buf()),
            );
            assert_eq!(res, Err("open_computer_use_helper_unavailable"), "bad_rel={bad_rel}");
        }
        let no_cwd_explicit = resolve_non_macos_open_computer_use_binary_with(
            Some(&public_parent),
            None,
            None,
            Some("rel_sub/open-computer-use"),
            None,
            None,
            "linux",
            "x86_64",
            false,
            |cand, _| is_executable_file(cand),
            |p| Ok(p.to_path_buf()),
        );
        assert_eq!(no_cwd_explicit, Err("open_computer_use_helper_unavailable"));

        // 3. Relative state_dir / helper_dir / PATH anchor to absolute under daemon_cwd and enforce root trust chain.
        let rel_path_nonroot = resolve_non_macos_open_computer_use_binary_with(
            None,
            None,
            None,
            None,
            Some(std::ffi::OsStr::new("rel_sub")),
            Some(&daemon_cwd),
            "linux",
            "x86_64",
            false,
            |cand, _| cand.is_absolute() && cand.starts_with(&root) && is_executable_file(cand),
            |p| Ok(p.to_path_buf()),
        )
        .unwrap();
        assert_eq!(rel_path_nonroot, daemon_rel_real);
        assert!(rel_path_nonroot.is_absolute());

        let rel_helper_nonroot = resolve_non_macos_open_computer_use_binary_with(
            None,
            None,
            Some("rel_sub"),
            None,
            None,
            Some(&daemon_cwd),
            "linux",
            "x86_64",
            false,
            |cand, _| cand.is_absolute() && cand.starts_with(&root) && is_executable_file(cand),
            |p| Ok(p.to_path_buf()),
        )
        .unwrap();
        assert_eq!(rel_helper_nonroot, daemon_rel_real);
        assert!(rel_helper_nonroot.is_absolute());

        // Under root trust check, relative candidates owned by non-root (daemon_cwd/rel_sub) MUST be rejected.
        let rel_untrusted_rejected = resolve_non_macos_open_computer_use_binary_with(
            Some(Path::new("rel_sub")),
            None,
            Some("rel_sub"),
            None,
            Some(std::ffi::OsStr::new("rel_sub")),
            Some(&daemon_cwd),
            "linux",
            "x86_64",
            false,
            |cand, is_explicit| {
                cand.starts_with(&root)
                    && is_path_executable_by_unix_user_real_in(
                        cand,
                        Some(&daemon_cwd),
                        other_uid,
                        other_gid,
                    )
                    && (is_explicit
                        || is_path_trusted_root_chain_real_in(cand, Some(&daemon_cwd), 0))
            },
            |p| Ok(p.to_path_buf()),
        );
        assert_eq!(rel_untrusted_rejected, Err("open_computer_use_helper_unavailable"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_disclaimed_spawn_forwards_signals_and_preserves_exit_status() {
        let test_dir = std::env::temp_dir().join(format!("imcodes_disclaim_sig_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&test_dir).unwrap();

        // 1. Normal non-zero exit code propagation via waitpid.
        let exit_code = spawn_disclaimed_child_and_wait(
            Path::new("/bin/sh"),
            &["-c".to_string(), "exit 42".to_string()],
        );
        assert_eq!(exit_code, 42);

        // 2. Forwarded SIGTERM, SIGINT, SIGHUP must not be masked in the spawned child
        //    and must terminate the child with 128 + signal.
        for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            let ready_path = test_dir.join(format!("ready_{sig}"));
            let _ = std::fs::remove_file(&ready_path);
            let ready_path_arg = ready_path.to_string_lossy().into_owned();
            let ready_path_poll = ready_path.clone();

            let sender = std::thread::spawn(move || {
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
                loop {
                    let ready = std::fs::read_to_string(&ready_path_poll)
                        .map(|s| s == "ready")
                        .unwrap_or(false);
                    let handler_installed = unsafe {
                        let mut cur: libc::sigaction = std::mem::zeroed();
                        libc::sigaction(sig, std::ptr::null(), &mut cur) == 0
                            && cur.sa_sigaction == forward_disclaimed_signal as usize
                    };
                    if ready && handler_installed {
                        unsafe {
                            libc::kill(libc::getpid(), sig);
                        }
                        return true;
                    }
                    if std::time::Instant::now() >= deadline {
                        return false;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
            });

            let status = spawn_disclaimed_child_and_wait(
                Path::new("/bin/sh"),
                &[
                    "-c".to_string(),
                    "printf ready > \"$1\"; exec /bin/sleep 30".to_string(),
                    "sh".to_string(),
                    ready_path_arg,
                ],
            );
            assert!(
                sender.join().unwrap(),
                "timed out waiting for child ready + signal handler for signal {sig}"
            );
            assert_eq!(
                status,
                128 + sig,
                "expected 128 + {sig} when forwarding unmasked signal {sig}, got {status}"
            );
        }

        // 3. Even when the parent daemon inherits SIGHUP = SIG_IGN (e.g. launchd/nohup/CI),
        //    POSIX_SPAWN_SETSIGDEF resets SIGTERM/SIGINT/SIGHUP to SIG_DFL in the child while
        //    leaving unrelated signals (e.g. SIGUSR1) untouched.
        struct RestoreSigGuard {
            sig: libc::c_int,
            prev: libc::sigaction,
        }
        impl Drop for RestoreSigGuard {
            fn drop(&mut self) {
                unsafe {
                    libc::sigaction(self.sig, &self.prev, std::ptr::null_mut());
                }
            }
        }
        let mut ign_sa: libc::sigaction = unsafe { std::mem::zeroed() };
        ign_sa.sa_sigaction = libc::SIG_IGN;
        unsafe { libc::sigemptyset(&mut ign_sa.sa_mask) };
        let mut prev_hup: libc::sigaction = unsafe { std::mem::zeroed() };
        assert_eq!(unsafe { libc::sigaction(libc::SIGHUP, &ign_sa, &mut prev_hup) }, 0);
        let _restore_hup = RestoreSigGuard {
            sig: libc::SIGHUP,
            prev: prev_hup,
        };
        let mut prev_usr1: libc::sigaction = unsafe { std::mem::zeroed() };
        assert_eq!(unsafe { libc::sigaction(libc::SIGUSR1, &ign_sa, &mut prev_usr1) }, 0);
        let _restore_usr1 = RestoreSigGuard {
            sig: libc::SIGUSR1,
            prev: prev_usr1,
        };

        let ready_ign = test_dir.join("ready_sighup_ign");
        let ready_ign_arg = ready_ign.to_string_lossy().into_owned();
        let ready_ign_poll = ready_ign.clone();
        let sender_ign = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            loop {
                let ready = std::fs::read_to_string(&ready_ign_poll)
                    .map(|s| s == "ready")
                    .unwrap_or(false);
                let handler_installed = unsafe {
                    let mut cur: libc::sigaction = std::mem::zeroed();
                    libc::sigaction(libc::SIGHUP, std::ptr::null(), &mut cur) == 0
                        && cur.sa_sigaction == forward_disclaimed_signal as usize
                };
                if ready && handler_installed {
                    unsafe {
                        libc::kill(libc::getpid(), libc::SIGHUP);
                    }
                    return true;
                }
                if std::time::Instant::now() >= deadline {
                    return false;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        });
        let status_ign = spawn_disclaimed_child_and_wait(
            Path::new("/bin/sh"),
            &[
                "-c".to_string(),
                // Sending SIGUSR1 to self must be ignored (inherited SIG_IGN preserved);
                // then sleep until parent forwards SIGHUP (reset to SIG_DFL via POSIX_SPAWN_SETSIGDEF).
                "kill -USR1 $$; printf ready > \"$1\"; exec /bin/sleep 30".to_string(),
                "sh".to_string(),
                ready_ign_arg,
            ],
        );
        assert!(sender_ign.join().unwrap(), "timed out waiting for child ready under SIGHUP=SIG_IGN");
        assert_eq!(
            status_ign,
            128 + libc::SIGHUP,
            "expected SIGHUP (129) even when parent had SIGHUP=SIG_IGN, got {status_ign}"
        );

        let _ = std::fs::remove_dir_all(&test_dir);
    }

    #[test]
    fn ocu_2_protocol_validation_enforces_batch_guardrails_and_return_modes() {
        let valid_action = json!({
            "type": "computer.use",
            "correlationId": "corr_ocu2_action_ok",
            "tool": "action_batch",
            "arguments": {
                "app": "Notes",
                "expectedApp": "Notes",
                "stopOnWindowChange": true,
                "returnStateAfter": "app_state",
                "steps": [
                    { "tool": "click", "arguments": { "x": 10, "y": 20 } },
                    { "tool": "sleep", "arguments": { "ms": 20 } },
                    { "tool": "type_text", "arguments": { "text": "hello" } }
                ]
            }
        });
        assert!(validate_computer_use_frame(&valid_action).is_ok());

        // Reject shell_session1, nested batch, oversized step list, out-of-bounds sleep, bad returnStateAfter
        let bad_shell = json!({
            "type": "computer.use",
            "correlationId": "corr_ocu2_bad_shell",
            "tool": "action_batch",
            "arguments": { "steps": [{ "tool": "shell_session1", "arguments": { "command": "id" } }] }
        });
        assert_eq!(validate_computer_use_frame(&bad_shell).unwrap_err().2, "invalid_step_tool");

        let bad_nested = json!({
            "type": "computer.use",
            "correlationId": "corr_ocu2_bad_nested",
            "tool": "action_batch",
            "arguments": { "steps": [{ "tool": "action_batch", "arguments": { "steps": [] } }] }
        });
        assert_eq!(validate_computer_use_frame(&bad_nested).unwrap_err().2, "invalid_step_tool");

        let too_many: Vec<Value> = (0..13)
            .map(|_| json!({ "tool": "press_key", "arguments": { "key": "Tab" } }))
            .collect();
        let bad_len = json!({
            "type": "computer.use",
            "correlationId": "corr_ocu2_too_many",
            "tool": "action_batch",
            "arguments": { "steps": too_many }
        });
        assert_eq!(validate_computer_use_frame(&bad_len).unwrap_err().2, "invalid_steps");

        let bad_sleep = json!({
            "type": "computer.use",
            "correlationId": "corr_ocu2_bad_sleep",
            "tool": "action_batch",
            "arguments": { "steps": [{ "tool": "sleep", "arguments": { "ms": 9 } }] }
        });
        assert_eq!(validate_computer_use_frame(&bad_sleep).unwrap_err().2, "invalid_sleep_ms");

        let bad_return_mode = json!({
            "type": "computer.use",
            "correlationId": "corr_ocu2_bad_mode",
            "tool": "click",
            "arguments": { "returnStateAfter": "raw_dump" }
        });
        assert_eq!(validate_computer_use_frame(&bad_return_mode).unwrap_err().2, "invalid_returnStateAfter");

        // browser_batch validation boundaries
        let valid_browser = json!({
            "type": "computer.use",
            "correlationId": "corr_ocu2_browser_ok",
            "tool": "browser_batch",
            "arguments": {
                "returnSnapshotAfter": true,
                "steps": [
                    { "tool": "browser_wait_for", "arguments": { "selector": "#ready", "timeoutMs": 200 } },
                    { "tool": "browser_fill", "arguments": { "selector": "#name", "value": "alice" } },
                    { "tool": "browser_click", "arguments": { "selector": "#submit" } }
                ]
            }
        });
        assert!(validate_computer_use_frame(&valid_browser).is_ok());

        let bad_wait = json!({
            "type": "computer.use",
            "correlationId": "corr_ocu2_bad_wait",
            "tool": "browser_batch",
            "arguments": { "steps": [{ "tool": "browser_wait_for", "arguments": { "timeoutMs": 500 } }] }
        });
        assert_eq!(validate_computer_use_frame(&bad_wait).unwrap_err().2, "invalid_wait_target");

        let bad_wait_ms = json!({
            "type": "computer.use",
            "correlationId": "corr_ocu2_bad_wait_ms",
            "tool": "browser_batch",
            "arguments": { "steps": [{ "tool": "browser_wait_for", "arguments": { "selector": "#x", "timeoutMs": 99 } }] }
        });
        assert_eq!(validate_computer_use_frame(&bad_wait_ms).unwrap_err().2, "invalid_wait_timeoutMs");

        let bad_snap_flag = json!({
            "type": "computer.use",
            "correlationId": "corr_ocu2_bad_snap",
            "tool": "browser_click",
            "arguments": { "selector": "#x", "returnSnapshotAfter": "yes" }
        });
        assert_eq!(validate_computer_use_frame(&bad_snap_flag).unwrap_err().2, "invalid_returnSnapshotAfter");
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn action_batch_enforces_fail_closed_early_stop_deadline_and_return_state_after() {
        use std::os::unix::fs::PermissionsExt;
        let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
        let dir = std::env::temp_dir().join(format!("imcodes_ocu2_ab_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let log_file = dir.join("calls.log");
        let mode_file = dir.join("mode.txt");
        let active_app_file = dir.join("active_app.txt");
        let stub = dir.join("fake-ocu.sh");

        let script = format!(
            r#"#!/bin/sh
LOG="{log}"
MODE_FILE="{mode}"
APP_FILE="{app}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":"2024-11-05","capabilities":{{}},"serverInfo":{{"name":"fake-ocu","version":"1.0"}}}}}}\n' "$id"
      ;;
    *'"method":"tools/call"'*)
      tool=$(printf '%s' "$line" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')
      printf '%s\n' "$tool" >> "$LOG"
      mode=$(cat "$MODE_FILE" 2>/dev/null || echo "normal")
      active=$(cat "$APP_FILE" 2>/dev/null || echo "Notes")
      if [ "$tool" = "list_apps" ]; then
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"%s\\",\\"windowTitle\\":\\"Main - %s\\"}}"}}]}}}}\n' "$id" "$active" "$active"
      elif [ "$tool" = "get_app_state" ]; then
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"App: %s\\nWindow: Main - %s\\n[0] button \\"Save\\""}}]}}}}\n' "$id" "$active" "$active"
      elif [ "$tool" = "click" ]; then
        if [ "$mode" = "switch_after_click" ]; then
          printf 'Terminal' > "$APP_FILE"
        fi
        if [ "$mode" = "fail_click" ]; then
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"isError":true,"content":[{{"type":"text","text":"element_missing"}}]}}}}\n' "$id"
        else
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"click completed"}}]}}}}\n' "$id"
        fi
      else
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"%s completed"}}]}}}}\n' "$id" "$tool"
      fi
      ;;
  esac
done
"#,
            log = log_file.display(),
            mode = mode_file.display(),
            app = active_app_file.display()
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

        // Case A: normal 3-step batch returns ok=true, stoppedEarly=false, trailing app_state
        std::fs::write(&mode_file, "normal").unwrap();
        std::fs::write(&active_app_file, "Notes").unwrap();
        std::fs::write(&log_file, "").unwrap();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_ab_case_a",
                "tool": "action_batch",
                "arguments": {
                    "app": "Notes",
                    "expectedApp": "Notes",
                    "steps": [
                        { "tool": "click", "arguments": { "x": 10, "y": 10 } },
                        { "tool": "sleep", "arguments": { "ms": 15 } },
                        { "tool": "type_text", "arguments": { "text": "ok" } }
                    ]
                },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let res_a = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_a["ok"], true, "{res_a}");
        let summary_a: Value = serde_json::from_str(res_a["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(summary_a["stoppedEarly"], false);
        assert_eq!(summary_a["completedSteps"], 3);
        let all_text_a: String = res_a["content"].as_array().unwrap().iter().filter_map(|i| i["text"].as_str()).collect::<Vec<_>>().join("\n");
        assert!(all_text_a.contains("App: Notes"), "{all_text_a}");

        // Case B: active window switches after step 0 -> step 1 (type_text) NEVER runs
        std::fs::write(&mode_file, "switch_after_click").unwrap();
        std::fs::write(&active_app_file, "Notes").unwrap();
        std::fs::write(&log_file, "").unwrap();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_ab_case_b",
                "tool": "action_batch",
                "arguments": {
                    "app": "Notes",
                    "steps": [
                        { "tool": "click", "arguments": { "x": 10, "y": 10 } },
                        { "tool": "type_text", "arguments": { "text": "must-not-run" } }
                    ]
                },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let res_b = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_b["ok"], false, "{res_b}");
        assert!(res_b["error"].as_str().unwrap().contains("window_changed"), "{res_b}");
        let log_b = std::fs::read_to_string(&log_file).unwrap();
        assert!(!log_b.contains("type_text"), "step 1 should not execute after window switch: {log_b}");
        let summary_b: Value = serde_json::from_str(res_b["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(summary_b["stoppedEarly"], true);
        assert_eq!(summary_b["completedSteps"], 1);
        assert_eq!(summary_b["failedStepIndex"], 1);

        // Case C: expectedApp mismatch before step 0 -> zero action steps execute
        std::fs::write(&mode_file, "normal").unwrap();
        std::fs::write(&active_app_file, "Safari").unwrap();
        std::fs::write(&log_file, "").unwrap();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_ab_case_c",
                "tool": "action_batch",
                "arguments": {
                    "expectedApp": "Notes",
                    "steps": [{ "tool": "click", "arguments": { "x": 5, "y": 5 } }]
                },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let res_c = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_c["ok"], false, "{res_c}");
        assert!(res_c["error"].as_str().unwrap().contains("unexpected_app"), "{res_c}");
        let log_c = std::fs::read_to_string(&log_file).unwrap();
        assert!(!log_c.contains("click"), "click must not run when expectedApp mismatches: {log_c}");

        // Case D: step failure stops batch fail-closed before subsequent steps
        std::fs::write(&mode_file, "fail_click").unwrap();
        std::fs::write(&active_app_file, "Notes").unwrap();
        std::fs::write(&log_file, "").unwrap();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_ab_case_d",
                "tool": "action_batch",
                "arguments": {
                    "steps": [
                        { "tool": "click", "arguments": { "x": 1, "y": 1 } },
                        { "tool": "type_text", "arguments": { "text": "never" } }
                    ]
                },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let res_d = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_d["ok"], false, "{res_d}");
        assert!(res_d["error"].as_str().unwrap().contains("element_missing"), "{res_d}");
        let log_d = std::fs::read_to_string(&log_file).unwrap();
        assert!(!log_d.contains("type_text"), "step after failed click must not run: {log_d}");

        // Case E: overall deadline truncates oversized batch sleep
        std::fs::write(&mode_file, "normal").unwrap();
        std::fs::write(&active_app_file, "Notes").unwrap();
        let t_dl = Instant::now();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_ab_case_e",
                "tool": "action_batch",
                "arguments": {
                    "stopOnWindowChange": false,
                    "steps": [{ "tool": "sleep", "arguments": { "ms": 2000 } }]
                },
                "timeoutMs": 1000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let res_e = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_e["ok"], false, "{res_e}");
        assert_eq!(res_e["timedOut"], true, "{res_e}");
        assert!(t_dl.elapsed() < Duration::from_millis(1700), "sleep should abort at deadline");

        // Case F: single-step click default vs returnStateAfter="app_state"
        std::fs::write(&log_file, "").unwrap();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_single_legacy",
                "tool": "click",
                "arguments": { "app": "Notes", "x": 10, "y": 10 },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let res_f1 = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_f1["ok"], true);
        assert_eq!(res_f1["content"].as_array().unwrap().len(), 1);
        assert_eq!(res_f1["content"][0]["text"], "click completed");

        std::fs::write(&log_file, "").unwrap();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_single_state_after",
                "tool": "click",
                "arguments": { "app": "Notes", "x": 10, "y": 10, "returnStateAfter": "app_state" },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let res_f2 = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_f2["ok"], true, "{res_f2}");
        let f2_text: String = res_f2["content"].as_array().unwrap().iter().filter_map(|i| i["text"].as_str()).collect::<Vec<_>>().join("\n");
        assert!(f2_text.contains("App: Notes"), "{f2_text}");

        mgr.cancel_all().await;
        if let Some(p) = prev {
            std::env::set_var("IMCODES_COMPUTER_USE_EXE", p);
        } else {
            std::env::remove_var("IMCODES_COMPUTER_USE_EXE");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn browser_batch_reuses_single_cdp_ws_and_stops_early_on_wait_timeout_plus_single_step_return_snapshot() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ws_endpoint = format!("ws://127.0.0.1:{}/devtools/page/p_batch", addr.port());
        let http_base = format!("http://127.0.0.1:{}", addr.port());
        let ws_connections = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let wait_ready = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let ops_log = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));

        let ws_c = ws_endpoint.clone();
        let wsc_c = Arc::clone(&ws_connections);
        let wr_c = Arc::clone(&wait_ready);
        let log_c = Arc::clone(&ops_log);

        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let ws_ep = ws_c.clone();
                let wsc = Arc::clone(&wsc_c);
                let wr = Arc::clone(&wr_c);
                let log = Arc::clone(&log_c);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    if req.to_ascii_lowercase().contains("upgrade: websocket") {
                        wsc.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        let key = req
                            .lines()
                            .find_map(|l| {
                                let (k, v) = l.split_once(':')?;
                                k.eq_ignore_ascii_case("sec-websocket-key").then(|| v.trim().to_string())
                            })
                            .unwrap_or_default();
                        let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
                        let hs = format!(
                            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                        );
                        if stream.write_all(hs.as_bytes()).await.is_err() {
                            return;
                        }
                        let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                            stream,
                            tokio_tungstenite::tungstenite::protocol::Role::Server,
                            None,
                        )
                        .await;
                        while let Some(Ok(msg)) = ws.next().await {
                            let Message::Text(txt) = msg else { continue };
                            let Ok(val) = serde_json::from_str::<Value>(&txt) else { continue };
                            let id = val["id"].as_u64().unwrap_or(0);
                            let method = val["method"].as_str().unwrap_or("");
                            if method == "Page.navigate" {
                                let _ = ws.send(Message::Text(json!({ "id": id, "result": { "frameId": "f1" } }).to_string().into())).await;
                                let _ = ws.send(Message::Text(json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } }).to_string().into())).await;
                                continue;
                            }
                            let result = match method {
                                "Page.enable" | "Runtime.enable" | "Emulation.setUserAgentOverride" => json!({}),
                                "Page.navigate" => {
                                    log.lock().unwrap().push("navigate".to_string());
                                    let resp = json!({ "id": id, "result": { "frameId": "f1" } });
                                    let _ = ws.send(Message::Text(resp.to_string().into())).await;
                                    let ev = json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } });
                                    let _ = ws.send(Message::Text(ev.to_string().into())).await;
                                    continue;
                                }
                                "Input.dispatchKeyEvent" => {
                                    let kind = val["params"]["type"].as_str().unwrap_or("");
                                    log.lock().unwrap().push(format!("key:{kind}"));
                                    json!({})
                                }
                                "Runtime.evaluate" => {
                                    let expr = val["params"]["expression"].as_str().unwrap_or("");
                                    if expr.contains("visibleText") && expr.contains("elements") {
                                        log.lock().unwrap().push("snapshot".to_string());
                                        json!({
                                            "result": {
                                                "value": {
                                                    "url": "https://batch.test/",
                                                    "title": "Batch Page",
                                                    "visibleText": "Ready",
                                                    "elements": []
                                                }
                                            }
                                        })
                                    } else if expr.contains("hasVisibleText") {
                                        log.lock().unwrap().push("wait_check".to_string());
                                        json!({ "result": { "value": wr.load(std::sync::atomic::Ordering::SeqCst) } })
                                    } else if expr.contains("'fill'") {
                                        log.lock().unwrap().push("fill".to_string());
                                        json!({ "result": { "value": true } })
                                    } else if expr.contains("'click'") {
                                        log.lock().unwrap().push("click".to_string());
                                        json!({ "result": { "value": true } })
                                    } else {
                                        log.lock().unwrap().push(format!("eval:{expr}"));
                                        json!({ "result": { "value": "done" } })
                                    }
                                }
                                _ => json!({}),
                            };
                            let resp = json!({ "id": id, "result": result });
                            if ws.send(Message::Text(resp.to_string().into())).await.is_err() {
                                break;
                            }
                        }
                        return;
                    }
                    let (status, body) = if req.contains("GET /json/version") {
                        ("200 OK", json!({ "User-Agent": "HeadlessChrome/130.0.0.0" }))
                    } else if req.contains("/json/new") {
                        ("200 OK", json!({ "webSocketDebuggerUrl": ws_ep }))
                    } else {
                        ("404 Not Found", json!({}))
                    };
                    let body_str = serde_json::to_string(&body).unwrap();
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body_str.len(),
                        body_str
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let mgr = Arc::new(ComputerUseManager::new());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // 1. Complete browser_batch over ONE single WebSocket connection + trailing snapshot
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_bb_ok_1",
                "tool": "browser_batch",
                "arguments": {
                    "cdpEndpoint": http_base,
                    "steps": [
                        { "tool": "browser_navigate", "arguments": { "url": "https://batch.test/" } },
                        { "tool": "browser_wait_for", "arguments": { "selector": "#ready", "timeoutMs": 300 } },
                        { "tool": "browser_fill", "arguments": { "selector": "#input", "value": "hello" } },
                        { "tool": "browser_click", "arguments": { "selector": "#go" } },
                        { "tool": "browser_press", "arguments": { "key": "Enter" } },
                        { "tool": "browser_evaluate", "arguments": { "script": "document.title" } }
                    ]
                },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let res_1 = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_1["ok"], true, "{res_1}");
        assert_eq!(ws_connections.load(std::sync::atomic::Ordering::SeqCst), 1, "entire browser_batch must reuse single CDP WS");
        let summary_1: Value = serde_json::from_str(res_1["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(summary_1["completedSteps"], 6);
        assert_eq!(summary_1["stoppedEarly"], false);
        assert!(res_1["content"][1]["text"].as_str().unwrap().contains("Batch Page"));

        // 2. browser_wait_for timeout aborts fail-closed BEFORE browser_click runs
        ops_log.lock().unwrap().clear();
        wait_ready.store(false, std::sync::atomic::Ordering::SeqCst);
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_bb_wait_timeout",
                "tool": "browser_batch",
                "arguments": {
                    "steps": [
                        { "tool": "browser_wait_for", "arguments": { "selector": "#never", "timeoutMs": 120, "pollIntervalMs": 30 } },
                        { "tool": "browser_click", "arguments": { "selector": "#danger" } }
                    ]
                },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let res_2 = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_2["ok"], false, "{res_2}");
        assert!(res_2["error"].as_str().unwrap().contains("wait_timeout"), "{res_2}");
        let logged_ops = ops_log.lock().unwrap().clone();
        assert!(!logged_ops.iter().any(|op| op == "click"), "click after wait timeout must never run: {logged_ops:?}");
        let summary_2: Value = serde_json::from_str(res_2["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(summary_2["stoppedEarly"], true);
        assert_eq!(summary_2["completedSteps"], 0);
        assert_eq!(summary_2["failedStepIndex"], 0);

        // 3. Single-step browser_click default vs returnSnapshotAfter=true (still reuses single WS!)
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_bclick_legacy",
                "tool": "browser_click",
                "arguments": { "selector": "#go" },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let res_3 = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_3["ok"], true);
        assert_eq!(res_3["content"].as_array().unwrap().len(), 1);

        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_bclick_snap",
                "tool": "browser_click",
                "arguments": { "selector": "#go", "returnSnapshotAfter": true },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let res_4 = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_4["ok"], true, "{res_4}");
        assert_eq!(res_4["content"].as_array().unwrap().len(), 2);
        assert!(res_4["content"][1]["text"].as_str().unwrap().contains("Batch Page"));
        assert_eq!(ws_connections.load(std::sync::atomic::Ordering::SeqCst), 1);

        mgr.cancel_all().await;
        srv.abort();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn action_batch_counterexamples_missing_identity_modal_target_conflict_retry_disconnect_and_post_app_state() {
        use std::os::unix::fs::PermissionsExt;
        let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
        let dir = std::env::temp_dir().join(format!("imcodes_ocu2_ce_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let log_file = dir.join("calls.log");
        let list_mode_file = dir.join("list_mode.txt");
        let click_mode_file = dir.join("click_mode.txt");
        let type_mode_file = dir.join("type_mode.txt");
        let stub = dir.join("fake-ocu-ce.sh");

        let script = format!(
            r#"#!/bin/sh
LOG="{log}"
LMODE="{lmode}"
CMODE="{cmode}"
TMODE="{tmode}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":"2024-11-05","capabilities":{{}},"serverInfo":{{"name":"fake-ocu","version":"1.0"}}}}}}\n' "$id"
      ;;
    *'"method":"tools/call"'*)
      tool=$(printf '%s' "$line" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')
      printf '%s:%s\n' "$tool" "$line" >> "$LOG"
      lmode=$(cat "$LMODE" 2>/dev/null || echo "notes_main")
      cmode=$(cat "$CMODE" 2>/dev/null || echo "normal")
      tmode=$(cat "$TMODE" 2>/dev/null || echo "normal")
      if [ "$tool" = "list_apps" ]; then
        if [ "$lmode" = "error" ]; then
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"isError":true,"content":[{{"type":"text","text":"list_apps_down"}}]}}}}\n' "$id"
        elif [ "$lmode" = "empty" ]; then
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[]}}}}\n' "$id"
        elif [ "$lmode" = "no_title" ]; then
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Notes\\"}}"}}]}}}}\n' "$id"
        elif [ "$lmode" = "notes_modal" ]; then
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Notes\\",\\"windowTitle\\":\\"Confirm Delete?\\"}}"}}]}}}}\n' "$id"
        elif [ "$lmode" = "calculator" ]; then
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Calculator\\",\\"windowTitle\\":\\"Calc\\"}}"}}]}}}}\n' "$id"
        elif [ "$lmode" = "terminal" ]; then
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Terminal\\",\\"windowTitle\\":\\"zsh\\"}}"}}]}}}}\n' "$id"
        else
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Notes\\",\\"windowTitle\\":\\"Inbox\\"}}"}}]}}}}\n' "$id"
        fi
      elif [ "$tool" = "get_app_state" ]; then
        if [ "$lmode" = "no_title" ]; then
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"App: Notes\\n[0] button \\"OK\\""}}]}}}}\n' "$id"
        elif [ "$cmode" = "retry_switch_to_terminal" ]; then
          printf 'terminal' > "$LMODE"
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"App: Terminal\\nWindow: zsh"}}]}}}}\n' "$id"
        elif printf '%s' "$line" | grep -q '"app":"Calculator"'; then
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"App: Calculator\\nWindow: Calc\\n[0] button \\"=\\""}}]}}}}\n' "$id"
        else
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"App: Notes\\nWindow: Inbox\\n[0] button \\"Save\\""}}]}}}}\n' "$id"
        fi
      elif [ "$tool" = "click" ]; then
        if [ "$cmode" = "json_ack" ]; then
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"ok\\":true}}"}}]}}}}\n' "$id"
        elif [ "$cmode" = "modal_after_click" ]; then
          printf 'notes_modal' > "$LMODE"
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"clicked"}}]}}}}\n' "$id"
        elif [ "$cmode" = "switch_to_calc_after_click" ]; then
          printf 'calculator' > "$LMODE"
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"clicked"}}]}}}}\n' "$id"
        elif [ "$cmode" = "retry_switch_to_terminal" ]; then
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"isError":true,"content":[{{"type":"text","text":"No app state is available"}}]}}}}\n' "$id"
        else
          printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"clicked"}}]}}}}\n' "$id"
        fi
      elif [ "$tool" = "type_text" ]; then
        if [ "$tmode" = "disconnect" ]; then
          exit 0
        fi
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"typed"}}]}}}}\n' "$id"
      else
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"%s completed"}}]}}}}\n' "$id" "$tool"
      fi
      ;;
  esac
done
"#,
            log = log_file.display(),
            lmode = list_mode_file.display(),
            cmode = click_mode_file.display(),
            tmode = type_mode_file.display()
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

        // 1a. list_apps returns isError or empty -> stops BEFORE step 0
        for mode in ["error", "empty"] {
            std::fs::write(&list_mode_file, mode).unwrap();
            std::fs::write(&click_mode_file, "normal").unwrap();
            std::fs::write(&type_mode_file, "normal").unwrap();
            std::fs::write(&log_file, "").unwrap();
            mgr.dispatch(
                json!({
                    "type": "computer.use",
                    "correlationId": format!("corr_ce_1a_{mode}"),
                    "tool": "action_batch",
                    "arguments": { "app": "Notes", "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }] },
                    "timeoutMs": 5000
                }),
                out_tx.clone(),
                auth_rx.clone(),
            ).await;
            let res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
            assert_eq!(res["ok"], false, "{res}");
            let summary: Value = serde_json::from_str(res["content"][0]["text"].as_str().unwrap()).unwrap();
            assert_eq!(summary["stoppedEarly"], true);
            assert_eq!(summary["completedSteps"], 0);
            let log = std::fs::read_to_string(&log_file).unwrap();
            assert!(!log.contains("click:"), "must not click when list_apps={mode}: {log}");
        }

        // 1b. missing windowTitle while stopOnWindowChange=true -> stops BEFORE step 0
        std::fs::write(&list_mode_file, "no_title").unwrap();
        std::fs::write(&log_file, "").unwrap();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_ce_1b_notitle",
                "tool": "action_batch",
                "arguments": { "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }] },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        ).await;
        let res_1b = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_1b["ok"], false, "{res_1b}");
        assert!(res_1b["error"].as_str().unwrap().contains("missing_window_title"), "{res_1b}");
        assert!(!std::fs::read_to_string(&log_file).unwrap().contains("click:"));

        // 1c. same-app modal popup changes windowTitle after step 0 -> step 1 never executes
        std::fs::write(&list_mode_file, "notes_main").unwrap();
        std::fs::write(&click_mode_file, "modal_after_click").unwrap();
        std::fs::write(&log_file, "").unwrap();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_ce_1c_modal",
                "tool": "action_batch",
                "arguments": {
                    "steps": [
                        { "tool": "click", "arguments": { "x": 1, "y": 1 } },
                        { "tool": "press_key", "arguments": { "key": "Return" } }
                    ]
                },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        ).await;
        let res_1c = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_1c["ok"], false, "{res_1c}");
        assert!(res_1c["error"].as_str().unwrap().contains("window_changed:title"), "{res_1c}");
        let log_1c = std::fs::read_to_string(&log_file).unwrap();
        assert!(!log_1c.contains("press_key:"), "modal popup must abort before press_key: {log_1c}");

        // 1d. target conflict (args.app="Notes" vs active="Terminal") -> stops BEFORE step 0
        std::fs::write(&list_mode_file, "terminal").unwrap();
        std::fs::write(&click_mode_file, "normal").unwrap();
        std::fs::write(&log_file, "").unwrap();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_ce_1d_conflict",
                "tool": "action_batch",
                "arguments": { "app": "Notes", "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }] },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        ).await;
        let res_1d = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_1d["ok"], false, "{res_1d}");
        assert!(res_1d["error"].as_str().unwrap().contains("unexpected_app"), "{res_1d}");
        assert!(!std::fs::read_to_string(&log_file).unwrap().contains("click:"));

        // 1e. No app state retry re-verifies foreground guard before re-clicking
        std::fs::write(&list_mode_file, "notes_main").unwrap();
        std::fs::write(&click_mode_file, "retry_switch_to_terminal").unwrap();
        std::fs::write(&log_file, "").unwrap();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_ce_1e_retry",
                "tool": "action_batch",
                "arguments": { "app": "Notes", "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }] },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        ).await;
        let res_1e = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_1e["ok"], false, "{res_1e}");
        let log_1e = std::fs::read_to_string(&log_file).unwrap();
        assert_eq!(log_1e.matches("click:").count(), 1, "retry click must be blocked after foreground switched: {log_1e}");

        // 4. Mid-batch helper disconnect on step 1 -> preserves completedSteps=1, failedStepIndex=1, step 2 not executed
        std::fs::write(&list_mode_file, "notes_main").unwrap();
        std::fs::write(&click_mode_file, "normal").unwrap();
        std::fs::write(&type_mode_file, "disconnect").unwrap();
        std::fs::write(&log_file, "").unwrap();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_ce_4_disconnect",
                "tool": "action_batch",
                "arguments": {
                    "steps": [
                        { "tool": "click", "arguments": { "x": 1, "y": 1 } },
                        { "tool": "type_text", "arguments": { "text": "drop" } },
                        { "tool": "press_key", "arguments": { "key": "Return" } }
                    ]
                },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        ).await;
        let res_4 = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_4["ok"], false, "{res_4}");
        let summary_4: Value = serde_json::from_str(res_4["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(summary_4["stoppedEarly"], true);
        assert_eq!(summary_4["completedSteps"], 1);
        assert_eq!(summary_4["failedStepIndex"], 1);
        assert!(!std::fs::read_to_string(&log_file).unwrap().contains("press_key:"));

        // 6a. Single-step click returning bare {"ok":true} JSON ack with returnStateAfter="app_state" still fetches get_app_state
        std::fs::write(&list_mode_file, "notes_main").unwrap();
        std::fs::write(&click_mode_file, "json_ack").unwrap();
        std::fs::write(&type_mode_file, "normal").unwrap();
        std::fs::write(&log_file, "").unwrap();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_ce_6a_json_ack",
                "tool": "click",
                "arguments": { "app": "Notes", "x": 1, "y": 1, "returnStateAfter": "app_state" },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        ).await;
        let res_6a = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_6a["ok"], true, "{res_6a}");
        let text_6a: String = res_6a["content"].as_array().unwrap().iter().filter_map(|i| i["text"].as_str()).collect::<Vec<_>>().join("\n");
        assert!(text_6a.contains("App: Notes"), "must fetch get_app_state after bare json ok ack: {text_6a}");

        // 6b. Final-step focus transition Notes -> Calculator fetches trailing Calculator state instead of stale Notes
        std::fs::write(&list_mode_file, "notes_main").unwrap();
        std::fs::write(&click_mode_file, "switch_to_calc_after_click").unwrap();
        std::fs::write(&log_file, "").unwrap();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_ce_6b_post_app",
                "tool": "action_batch",
                "arguments": { "steps": [{ "tool": "click", "arguments": { "x": 1, "y": 1 } }] },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        ).await;
        let res_6b = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_6b["ok"], true, "{res_6b}");
        let text_6b: String = res_6b["content"].as_array().unwrap().iter().filter_map(|i| i["text"].as_str()).collect::<Vec<_>>().join("\n");
        assert!(text_6b.contains("App: Calculator"), "trailing app_state must target post-batch foreground app: {text_6b}");

        mgr.cancel_all().await;
        if let Some(p) = prev {
            std::env::set_var("IMCODES_COMPUTER_USE_EXE", p);
        } else {
            std::env::remove_var("IMCODES_COMPUTER_USE_EXE");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn browser_batch_oversized_chinese_eval_before_early_stop_stays_valid_parseable_json() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ws_endpoint = format!("ws://127.0.0.1:{}/devtools/page/p_big", addr.port());
        let http_base = format!("http://127.0.0.1:{}", addr.port());
        let ws_c = ws_endpoint.clone();

        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let ws_ep = ws_c.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    if req.to_ascii_lowercase().contains("upgrade: websocket") {
                        let key = req
                            .lines()
                            .find_map(|l| {
                                let (k, v) = l.split_once(':')?;
                                k.eq_ignore_ascii_case("sec-websocket-key").then(|| v.trim().to_string())
                            })
                            .unwrap_or_default();
                        let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
                        let hs = format!(
                            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                        );
                        if stream.write_all(hs.as_bytes()).await.is_err() {
                            return;
                        }
                        let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                            stream,
                            tokio_tungstenite::tungstenite::protocol::Role::Server,
                            None,
                        )
                        .await;
                        while let Some(Ok(msg)) = ws.next().await {
                            let Message::Text(txt) = msg else { continue };
                            let Ok(val) = serde_json::from_str::<Value>(&txt) else { continue };
                            let id = val["id"].as_u64().unwrap_or(0);
                            let method = val["method"].as_str().unwrap_or("");
                            if method == "Page.navigate" {
                                let _ = ws.send(Message::Text(json!({ "id": id, "result": { "frameId": "f1" } }).to_string().into())).await;
                                let _ = ws.send(Message::Text(json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } }).to_string().into())).await;
                                continue;
                            }
                            let result = match method {
                                "Runtime.evaluate" => {
                                    let expr = val["params"]["expression"].as_str().unwrap_or("");
                                    if expr.contains("hasVisibleText") {
                                        json!({ "result": { "value": false } })
                                    } else if expr.contains("visibleText") {
                                        json!({ "result": { "value": { "url": "https://b.test/", "title": "Big", "visibleText": "OK", "elements": [] } } })
                                    } else if expr.contains("bigUtf8") {
                                        let huge = "中文状态输出".repeat(55_000);
                                        json!({ "result": { "value": huge } })
                                    } else {
                                        json!({ "result": { "value": "HeadlessChrome/130.0.0.0" } })
                                    }
                                }
                                _ => json!({}),
                            };
                            let _ = ws.send(Message::Text(json!({ "id": id, "result": result }).to_string().into())).await;
                        }
                        return;
                    }
                    let (status, body) = if req.contains("GET /json/version") {
                        ("200 OK", json!({ "User-Agent": "HeadlessChrome/130.0.0.0" }))
                    } else if req.contains("/json/new") {
                        ("200 OK", json!({ "webSocketDebuggerUrl": ws_ep }))
                    } else {
                        ("404 Not Found", json!({}))
                    };
                    let body_str = serde_json::to_string(&body).unwrap();
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body_str.len(),
                        body_str
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let mgr = Arc::new(ComputerUseManager::new());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_bb_huge_utf8",
                "tool": "browser_batch",
                "arguments": {
                    "cdpEndpoint": http_base,
                    "steps": [
                        { "tool": "browser_evaluate", "arguments": { "script": "bigUtf8()" } },
                        { "tool": "browser_wait_for", "arguments": { "selector": "#missing", "timeoutMs": 120, "pollIntervalMs": 30 } }
                    ]
                },
                "timeoutMs": 5000
            }),
            out_tx,
            auth_rx,
        ).await;
        let res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res["ok"], false, "{res}");
        assert_eq!(res["truncated"], true, "{res}");
        let parsed: Value = serde_json::from_str(res["content"][0]["text"].as_str().unwrap()).expect("summary JSON must remain valid parseable JSON");
        assert_eq!(parsed["stoppedEarly"], true);
        assert_eq!(parsed["completedSteps"], 1);
        assert_eq!(parsed["failedStepIndex"], 1);
        assert_eq!(parsed["evaluateResultsTruncated"], true);

        mgr.cancel_all().await;
        srv.abort();
    }

    #[test]
    fn bounds_state_text_validates_image_node_args_and_strips_return_snapshot_after() {
        let mut args = Map::new();
        args.insert("maxNodes".to_string(), json!(2));
        let (bounded, trunc) = bound_state_text("[0] btn A\n[1] btn B\n[2] btn C", &args);
        assert!(trunc);
        assert_eq!(bounded, "[0] btn A\n[1] btn B\ntruncated: 1 nodes omitted");

        let (exact, no_trunc) = bound_state_text("[0] btn A\n[1] btn B", &args);
        assert!(!no_trunc);
        assert_eq!(exact, "[0] btn A\n[1] btn B");

        let mut fwd_in = Map::new();
        fwd_in.insert("url".to_string(), json!("https://example.com"));
        fwd_in.insert("returnSnapshotAfter".to_string(), json!(true));
        fwd_in.insert("imageFormat".to_string(), json!("jpeg"));
        fwd_in.insert("imageQuality".to_string(), json!(60));
        fwd_in.insert("imageMaxWidth".to_string(), json!(1280));
        let fwd_out = forwarded_ocu_args("browser_navigate", &fwd_in);
        assert!(!fwd_out.contains_key("returnSnapshotAfter"));
        assert!(!fwd_out.contains_key("imageFormat"));
        assert_eq!(fwd_out.get("url"), Some(&json!("https://example.com")));

        let mut bad_q = Map::new();
        bad_q.insert("imageQuality".to_string(), json!(101));
        assert_eq!(
            validate_computer_use_arguments("action_batch", &bad_q),
            Err("invalid_imageQuality".to_string())
        );

        let mut ok_nodes_500 = Map::new();
        ok_nodes_500.insert("maxNodes".to_string(), json!(500));
        ok_nodes_500.insert("maxDepth".to_string(), json!(1));
        assert_eq!(validate_computer_use_arguments("get_app_state", &ok_nodes_500), Ok(()));

        let mut ok_nodes_501 = Map::new();
        ok_nodes_501.insert("maxNodes".to_string(), json!(501));
        ok_nodes_501.insert("maxDepth".to_string(), json!(80));
        assert_eq!(validate_computer_use_arguments("get_app_state", &ok_nodes_501), Ok(()));

        let mut ok_nodes_1500 = Map::new();
        ok_nodes_1500.insert("maxNodes".to_string(), json!(1500));
        assert_eq!(validate_computer_use_arguments("get_app_state", &ok_nodes_1500), Ok(()));

        let mut bad_nodes = Map::new();
        bad_nodes.insert("maxNodes".to_string(), json!(1501));
        assert_eq!(
            validate_computer_use_arguments("get_app_state", &bad_nodes),
            Err("invalid_maxNodes".to_string())
        );

        let mut bad_depth = Map::new();
        bad_depth.insert("maxDepth".to_string(), json!(81));
        assert_eq!(
            validate_computer_use_arguments("get_app_state", &bad_depth),
            Err("invalid_maxDepth".to_string())
        );
    }

    #[tokio::test]
    async fn browser_snapshot_applies_max_nodes_max_depth_and_desktop_webp_fallback_plus_transcode_kill() {
        // 1. Desktop webp fallback marks truncated=true while preserving real MIME (image/jpeg when transcoded, image/png when unsupported)
        let (_cancel_tx, mut cancel_rx) = watch::channel(0u64);
        let tiny_png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        let mut webp_payload = ComputerUseResultPayload::success(
            vec![json!({ "type": "image", "data": tiny_png, "mimeType": "image/png" })],
            false,
        );
        let mut webp_args = Map::new();
        webp_args.insert("imageFormat".to_string(), json!("webp"));
        compress_desktop_images_if_needed(
            &mut webp_payload,
            &webp_args,
            Instant::now() + Duration::from_secs(if cfg!(target_os = "windows") { 20 } else { 5 }),
            &mut cancel_rx,
        )
        .await;
        assert!(webp_payload.truncated, "webp fallback on desktop must mark truncated=true");
        assert_eq!(webp_payload.content.len(), 1);
        let actual_mime = webp_payload.content[0]["mimeType"].as_str().unwrap();
        if cfg!(any(target_os = "macos", target_os = "windows")) {
            assert_eq!(actual_mime, "image/jpeg");
        } else {
            assert_eq!(actual_mime, "image/png");
        }

        // 2. Bounded transcode command kills child cleanly on deadline timeout and cancel_rx change
        #[cfg(unix)]
        {
            let mut sleep_cmd = tokio::process::Command::new("/bin/sleep");
            sleep_cmd.arg("30");
            let t0 = Instant::now();
            let res_timeout = run_bounded_transcode_command(
                sleep_cmd,
                None,
                Instant::now() + Duration::from_millis(80),
                &mut cancel_rx,
            )
            .await;
            assert_eq!(res_timeout.unwrap_err(), TranscodeAbortReason::TimedOut);
            assert!(t0.elapsed() < Duration::from_secs(2));

            let (tx, mut rx) = watch::channel(0u64);
            let mut cancel_cmd = tokio::process::Command::new("/bin/sleep");
            cancel_cmd.arg("30");
            let t1 = Instant::now();
            let cancel_task = tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(60)).await;
                let _ = tx.send(1);
            });
            let res_cancel = run_bounded_transcode_command(
                cancel_cmd,
                None,
                Instant::now() + Duration::from_secs(10),
                &mut rx,
            )
            .await;
            let _ = cancel_task.await;
            assert_eq!(res_cancel.unwrap_err(), TranscodeAbortReason::Canceled);
            assert!(t1.elapsed() < Duration::from_secs(2));
        }

        // 3. Browser snapshot sends maxNodes/maxDepth to CDP eval and propagates elementsTruncated -> truncated=true
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ws_endpoint = format!("ws://127.0.0.1:{}/devtools/page/p_bounds", addr.port());
        let http_base = format!("http://127.0.0.1:{}", addr.port());
        let ws_c = ws_endpoint.clone();
        let seen_exprs = Arc::new(tokio::sync::Mutex::new(Vec::<String>::new()));
        let seen_exprs_srv = seen_exprs.clone();

        let srv = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let ws_ep = ws_c.clone();
                let seen_ref = seen_exprs_srv.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    if req.to_ascii_lowercase().contains("upgrade: websocket") {
                        let key = req
                            .lines()
                            .find_map(|l| {
                                let (k, v) = l.split_once(':')?;
                                k.eq_ignore_ascii_case("sec-websocket-key").then(|| v.trim().to_string())
                            })
                            .unwrap_or_default();
                        let accept = tokio_tungstenite::tungstenite::handshake::derive_accept_key(key.as_bytes());
                        let hs = format!(
                            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                        );
                        if stream.write_all(hs.as_bytes()).await.is_err() {
                            return;
                        }
                        let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
                            stream,
                            tokio_tungstenite::tungstenite::protocol::Role::Server,
                            None,
                        )
                        .await;
                        while let Some(Ok(msg)) = ws.next().await {
                            let Message::Text(txt) = msg else { continue };
                            let Ok(val) = serde_json::from_str::<Value>(&txt) else { continue };
                            let id = val["id"].as_u64().unwrap_or(0);
                            let method = val["method"].as_str().unwrap_or("");
                            if method == "Page.navigate" {
                                let _ = ws.send(Message::Text(json!({ "id": id, "result": { "frameId": "f1" } }).to_string().into())).await;
                                let _ = ws.send(Message::Text(json!({ "method": "Page.loadEventFired", "params": { "timestamp": 1 } }).to_string().into())).await;
                                continue;
                            }
                            let result = match method {
                                "Runtime.evaluate" => {
                                    let expr = val["params"]["expression"].as_str().unwrap_or("").to_string();
                                    let mut guard = seen_ref.lock().await;
                                    guard.push(expr.clone());
                                    if expr.contains("querySelectorAll") {
                                        let is_capped = expr.contains("slice(0, 1)") || expr.contains("maxDepthLimit = 2");
                                        if is_capped {
                                            json!({ "result": { "value": { "url": "https://dom.test/", "title": "DOM", "visibleText": "OK", "elements": [{ "id": "shallow-1" }], "elementsTruncated": true, "omittedElements": 2 } } })
                                        } else {
                                            json!({ "result": { "value": { "url": "https://dom.test/", "title": "DOM", "visibleText": "OK", "elements": [{ "id": "shallow-1" }, { "id": "deep-2" }] } } })
                                        }
                                    } else {
                                        json!({ "result": { "value": "HeadlessChrome/130.0.0.0" } })
                                    }
                                }
                                _ => json!({}),
                            };
                            let _ = ws.send(Message::Text(json!({ "id": id, "result": result }).to_string().into())).await;
                        }
                        return;
                    }
                    let (status, body) = if req.contains("GET /json/version") {
                        ("200 OK", json!({ "User-Agent": "HeadlessChrome/130.0.0.0" }))
                    } else if req.contains("/json/new") {
                        ("200 OK", json!({ "webSocketDebuggerUrl": ws_ep }))
                    } else {
                        ("404 Not Found", json!({}))
                    };
                    let body_str = serde_json::to_string(&body).unwrap();
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body_str.len(),
                        body_str
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let mgr = Arc::new(ComputerUseManager::new());
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        mgr.dispatch(
            json!({ "type": "computer.use", "correlationId": "corr_edge_dom_open", "tool": "browser_open", "arguments": { "url": "https://dom.test/", "cdpEndpoint": http_base }, "timeoutMs": 5000 }),
            out_tx.clone(),
            auth_rx.clone(),
        ).await;
        let open_res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(open_res["ok"], true, "{open_res}");

        // Default snapshot: untruncated
        mgr.dispatch(
            json!({ "type": "computer.use", "correlationId": "corr_edge_dom_def", "tool": "browser_snapshot", "arguments": {}, "timeoutMs": 5000 }),
            out_tx.clone(),
            auth_rx.clone(),
        ).await;
        let def_res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(def_res["ok"], true);
        assert!(def_res.get("truncated").is_none());

        // Capped maxNodes=1 & maxDepth=2: propagated into CDP JS and truncated=true set
        mgr.dispatch(
            json!({ "type": "computer.use", "correlationId": "corr_edge_dom_cap", "tool": "browser_snapshot", "arguments": { "maxNodes": 1, "maxDepth": 2 }, "timeoutMs": 5000 }),
            out_tx.clone(),
            auth_rx.clone(),
        ).await;
        let cap_res = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(cap_res["ok"], true);
        assert_eq!(cap_res["truncated"], true, "{cap_res}");
        let exprs = seen_exprs.lock().await;
        assert!(exprs.iter().any(|e| e.contains("slice(0, 1)") && e.contains("maxDepthLimit = 2")));

        mgr.dispatch(
            json!({ "type": "computer.use", "correlationId": "corr_edge_dom_close", "tool": "browser_close", "arguments": {}, "timeoutMs": 5000 }),
            out_tx,
            auth_rx,
        ).await;
        let _ = tokio::time::timeout(Duration::from_secs(5), out_rx.recv()).await.unwrap().unwrap();
        mgr.cancel_all().await;
        srv.abort();
    }

    #[test]
    fn parse_foreground_handles_macos_frontmost_and_window_app_lines() {
        let list_ctx = parse_foreground_from_list_apps(
            "Google Chrome \u{2014} com.google.Chrome [frontmost, running, last-used=2026-12-15, uses=10]\nTerminal \u{2014} com.apple.Terminal [running]",
        );
        assert_eq!(list_ctx.app.as_deref(), Some("Google Chrome"));
        assert_eq!(list_ctx.app_id.as_deref(), Some("com.google.Chrome"));

        let state_ctx = parse_foreground_from_app_state(
            "App=com.google.Chrome (pid 48079)\nWindow: \"Search - Google Chrome\", App: Google Chrome.\n0 standard window",
        );
        assert_eq!(state_ctx.app.as_deref(), Some("Google Chrome"));
        assert_eq!(state_ctx.app_id.as_deref(), Some("com.google.Chrome"));
        assert_eq!(state_ctx.window_title.as_deref(), Some("Search - Google Chrome"));
        assert!(!foreground_identities_conflict(&list_ctx, &state_ctx));
        assert!(foreground_matches_app_name(&list_ctx, "com.google.Chrome"));
        assert!(foreground_matches_app_name(&list_ctx, "Google Chrome"));

        let inactive_only = parse_foreground_from_list_apps(
            "Finder \u{2014} com.apple.finder [running, inactive]",
        );
        assert!(inactive_only.app.is_none());

        // Windows open-computer-use single capturable running window format
        let win_single = parse_foreground_from_list_apps(
            "ApplicationFrameHost -- ApplicationFrameHost [running, pid=12796, window=\u{8bbe}\u{7f6e}]",
        );
        assert_eq!(win_single.app.as_deref(), Some("ApplicationFrameHost"));
        assert_eq!(win_single.app_id.as_deref(), Some("ApplicationFrameHost"));
        assert_eq!(win_single.window_title.as_deref(), Some("\u{8bbe}\u{7f6e}"));

        // Multiple Windows [running, pid=...] lines remain ambiguous EVEN when titles contain active/focused/frontmost/inactive/commas/parens/brackets
        let win_multi_keywords = parse_foreground_from_list_apps(
            "editor -- editor [running, pid=1234, window=Project active (focused), [inactive]]\nnotes -- notes [running, pid=4231, window=Memo frontmost]",
        );
        assert!(win_multi_keywords.app.is_none());

        // Single Windows line whose title contains 'inactive' / 'hidden' must NOT be falsely excluded
        let win_single_inactive_title = parse_foreground_from_list_apps(
            "editor -- editor [running, pid=1234, window=Notes, inactive (hidden) draft]",
        );
        assert_eq!(win_single_inactive_title.app.as_deref(), Some("editor"));
        assert_eq!(win_single_inactive_title.window_title.as_deref(), Some("Notes, inactive (hidden) draft"));
    }

    #[tokio::test]
    async fn at_spi_failure_classifier_ocu_gate_and_nonblocking_trigger_behave_accurately() {
        assert!(is_linux_at_spi_accessibility_failure(
            &ComputerUseResultPayload::failure("Failed to connect to AT-SPI2 bus", false)
        ));
        assert!(is_linux_at_spi_accessibility_failure(
            &ComputerUseResultPayload::failure("org.a11y.Bus name has no owner", false)
        ));
        assert!(is_linux_at_spi_accessibility_failure(
            &ComputerUseResultPayload::failure(
                "DBUS_SESSION_BUS_ADDRESS unset; accessibility unavailable",
                false,
            )
        ));
        assert!(is_linux_at_spi_accessibility_failure(
            &ComputerUseResultPayload::failure("No app state is available", false)
        ));
        assert!(!is_linux_at_spi_accessibility_failure(
            &ComputerUseResultPayload::failure("open_computer_use_mcp_timeout:tools/call", true)
        ));
        assert!(!is_linux_at_spi_accessibility_failure(
            &ComputerUseResultPayload::success(vec![json!({"type":"text","text":"AT-SPI ok"})], false)
        ));

        let coord = Arc::new(LinuxDesktopA11yCoordination::new());
        let spawned = Arc::new(std::sync::atomic::AtomicUsize::new(0));

        // 0. Disabled / isolated mode (IMCODES_HOME or skip env) -> NEVER spawns
        let mut disabled_payload = ComputerUseResultPayload::failure("AT-SPI missing", false);
        let sp0 = Arc::clone(&spawned);
        assert!(!trigger_linux_desktop_a11y_self_heal_with(
            "accessibility_tree",
            &mut disabled_payload,
            &coord,
            false,
            move |_| {
                sp0.fetch_add(1, Ordering::AcqRel);
            },
        ));
        assert_eq!(spawned.load(Ordering::Acquire), 0);

        // 1. Non-a11y tool (click) does NOT trigger self-heal
        let mut click_payload = ComputerUseResultPayload::failure("AT-SPI bus missing", false);
        let sp1 = Arc::clone(&spawned);
        assert!(!trigger_linux_desktop_a11y_self_heal_with(
            "click",
            &mut click_payload,
            &coord,
            true,
            move |_| {
                sp1.fetch_add(1, Ordering::AcqRel);
            },
        ));
        assert_eq!(spawned.load(Ordering::Acquire), 0);

        // 2. accessibility_tree AT-SPI failure triggers immediately & non-blockingly ONCE + guards re-entrancy
        let started_t = Instant::now();
        let mut tree_payload = ComputerUseResultPayload::failure("org.a11y.Bus unavailable", false);
        let sp2 = Arc::clone(&spawned);
        assert!(trigger_linux_desktop_a11y_self_heal_with(
            "accessibility_tree",
            &mut tree_payload,
            &coord,
            true,
            move |_| {
                sp2.fetch_add(1, Ordering::AcqRel);
            },
        ));
        assert!(started_t.elapsed() < Duration::from_millis(50));
        assert_eq!(spawned.load(Ordering::Acquire), 1);
        assert!(tree_payload
            .error
            .as_deref()
            .unwrap()
            .contains("background self-heal check triggered"));

        // Second call while repair_in_flight == true MUST NOT duplicate spawn
        let mut state_payload = ComputerUseResultPayload::failure("No app state is available", false);
        let sp3 = Arc::clone(&spawned);
        assert!(!trigger_linux_desktop_a11y_self_heal_with(
            "get_app_state",
            &mut state_payload,
            &coord,
            true,
            move |_| {
                sp3.fetch_add(1, Ordering::AcqRel);
            },
        ));
        assert_eq!(spawned.load(Ordering::Acquire), 1);
        assert!(state_payload
            .error
            .as_deref()
            .unwrap()
            .contains("already running"));

        // 3. Cached CapReached (reloaded from real failed state with restart_required=true!)
        // surfaces manual command hint on the very 1st OCU failure without spawning a 4th install;
        // whereas in-progress 3rd attempt MUST NOT prematurely surface CapReached!
        let state_dir = std::env::temp_dir().join(format!("imcodes_cu_cap_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&state_dir).unwrap();
        let in_prog = crate::remote_desktop::linux_desktop::LinuxDesktopA11yRepairState {
            repaired_version: None,
            target_version: Some(crate::remote_desktop::linux_desktop::LINUX_DESKTOP_A11Y_VERSION),
            attempts: crate::remote_desktop::linux_desktop::LINUX_DESKTOP_A11Y_MAX_ATTEMPTS,
            last_attempt_at_ms: Some(12345),
            last_reason: Some("in_progress".to_string()),
            restart_required: true,
            bus_verify_pending: false,
        };
        let in_prog_coord = Arc::new(LinuxDesktopA11yCoordination::new());
        in_prog_coord.update_cached_from_state(&in_prog);
        assert_eq!(
            in_prog_coord.peek_cached_status(),
            CachedLinuxDesktopA11yStatus::Unknown
        );

        let persisted = crate::remote_desktop::linux_desktop::LinuxDesktopA11yRepairState {
            repaired_version: None,
            target_version: Some(crate::remote_desktop::linux_desktop::LINUX_DESKTOP_A11Y_VERSION),
            attempts: crate::remote_desktop::linux_desktop::LINUX_DESKTOP_A11Y_MAX_ATTEMPTS,
            last_attempt_at_ms: Some(12345),
            last_reason: Some("install_at_spi2_failed: dpkg_locked".to_string()),
            restart_required: true,
            bus_verify_pending: true,
        };
        let state_path = crate::remote_desktop::linux_desktop::resolve_linux_desktop_a11y_repair_state_path(
            &state_dir,
        );
        crate::remote_desktop::linux_desktop::write_linux_desktop_a11y_repair_state_under(
            &state_dir,
            &state_path,
            &persisted,
        )
        .unwrap();
        let reloaded = crate::remote_desktop::linux_desktop::read_linux_desktop_a11y_repair_state_under(
            &state_dir,
            &state_path,
        );
        let hydrated = Arc::new(LinuxDesktopA11yCoordination::new());
        hydrated.update_cached_from_state(&reloaded);

        let mut capped_payload = ComputerUseResultPayload::failure("AT-SPI missing", false);
        let sp4 = Arc::clone(&spawned);
        assert!(!trigger_linux_desktop_a11y_self_heal_with(
            "get_app_state",
            &mut capped_payload,
            &hydrated,
            true,
            move |_| {
                sp4.fetch_add(1, Ordering::AcqRel);
            },
        ));
        assert_eq!(spawned.load(Ordering::Acquire), 1);
        let err_msg = capped_payload.error.as_deref().unwrap();
        assert!(err_msg.contains("max retry limit (install_at_spi2_failed: dpkg_locked)"));
        assert!(err_msg.contains("systemctl try-restart imcodes-desktop-session.service"));
        let _ = std::fs::remove_dir_all(&state_dir);

        // 4. RwLock mutual exclusion gate: BOTH entry orders + timeout release!
        // Order A: OCU holds read guard -> restart try_write() is rejected until OCU drops guard
        let (_cancel_tx, cancel_rx) = watch::channel(0u64);
        let mut c_rx1 = cancel_rx.clone();
        let g1 = acquire_desktop_op_guard(
            &coord,
            Instant::now() + Duration::from_secs(1),
            &mut c_rx1,
        )
        .await
        .expect("read guard acquired when idle");
        assert!(!coord.is_ocu_idle());
        assert!(coord.desktop_op_gate.try_write().is_err());
        drop(g1);
        assert!(coord.is_ocu_idle());

        // Order B: Restart holds write guard -> incoming OCU request times out cleanly at deadline,
        // and another request blocked across barrier resumes promptly once write guard releases!
        let write_guard = Arc::clone(&coord.desktop_op_gate)
            .try_write_owned()
            .expect("write guard acquired when idle");
        let mut c_rx2 = cancel_rx.clone();
        let timeout_err = acquire_desktop_op_guard(
            &coord,
            Instant::now() + Duration::from_millis(30),
            &mut c_rx2,
        )
        .await
        .err()
        .expect("must timeout while restart holds exclusive write gate");
        assert_eq!(timeout_err.0, "timeout");
        assert_eq!(timeout_err.1, "linux_desktop_restarting_timeout");

        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let b_wait = Arc::clone(&barrier);
        let coord_read = Arc::clone(&coord);
        let mut c_rx3 = cancel_rx.clone();
        let reader = tokio::spawn(async move {
            b_wait.wait().await;
            let _rg = acquire_desktop_op_guard(
                &coord_read,
                Instant::now() + Duration::from_secs(2),
                &mut c_rx3,
            )
            .await
            .expect("reader resumes after restart releases write gate");
        });
        barrier.wait().await;
        tokio::time::sleep(Duration::from_millis(20)).await;
        drop(write_guard);
        reader.await.unwrap();
        assert!(coord.is_ocu_idle());

        // 5. Cancellation cleanly aborts waiting OCU guard without leaking lock
        let write_guard2 = Arc::clone(&coord.desktop_op_gate).try_write_owned().unwrap();
        let (c_tx, mut c_rx4) = watch::channel(0u64);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            let _ = c_tx.send(1);
        });
        let rev_err = acquire_desktop_op_guard(
            &coord,
            Instant::now() + Duration::from_secs(2),
            &mut c_rx4,
        )
        .await
        .err()
        .expect("cancel must abort waiting desktop op guard");
        assert_eq!(rev_err.0, "authority_revoked");
        drop(write_guard2);
        assert!(coord.is_ocu_idle());
    }

    #[test]
    fn windows_desktop_compress_uses_utf16le_encoded_command_with_silently_continue() {
        let args = windows_desktop_compress_ps_args();
        assert_eq!(args[0], "-NoProfile");
        assert_eq!(args[1], "-NonInteractive");
        assert_eq!(args[2], "-ExecutionPolicy");
        assert_eq!(args[3], "Bypass");
        assert_eq!(args[4], "-EncodedCommand");
        assert!(!args.iter().any(|arg| arg == "-Command"));
        let decoded_bytes = BASE64_STANDARD.decode(&args[5]).expect("valid base64");
        assert_eq!(decoded_bytes.len() % 2, 0);
        let u16s: Vec<u16> = decoded_bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let decoded = String::from_utf16(&u16s).expect("valid utf-16le");
        assert!(decoded.starts_with("$ProgressPreference = 'SilentlyContinue'\n$ErrorActionPreference = 'Stop'\n"));
        assert!(decoded.contains("[Console]::In.ReadToEnd() | ConvertFrom-Json"));
    }

    struct MockUnlockBackend {
        secret_value: &'static str,
        state_seq: std::sync::Mutex<std::collections::VecDeque<UnlockPlatformState>>,
        configured: std::sync::Mutex<Result<bool, String>>,
        perform_outcome: std::sync::Mutex<Vec<UnlockPerformOutcome>>,
        perform_calls: std::sync::atomic::AtomicUsize,
        configured_calls: std::sync::atomic::AtomicUsize,
        now_ms: std::sync::atomic::AtomicU64,
        clock_origin: Instant,
        clock_advance_ms: std::sync::atomic::AtomicU64,
        probe_advance_ms: std::sync::atomic::AtomicU64,
        perform_delay: Duration,
        probe_delay: Duration,
        active_execs: std::sync::atomic::AtomicUsize,
        max_concurrent_execs: std::sync::atomic::AtomicUsize,
        ledger_cfg: UnlockLedgerConfig,
    }

    impl MockUnlockBackend {
        fn new(
            states: Vec<UnlockPlatformState>,
            configured: Result<bool, String>,
            outcomes: Vec<UnlockPerformOutcome>,
        ) -> Self {
            Self {
                secret_value: "TopSecret_Unlock_991!",
                state_seq: std::sync::Mutex::new(states.into_iter().collect()),
                configured: std::sync::Mutex::new(configured),
                perform_outcome: std::sync::Mutex::new(outcomes),
                perform_calls: std::sync::atomic::AtomicUsize::new(0),
                configured_calls: std::sync::atomic::AtomicUsize::new(0),
                now_ms: std::sync::atomic::AtomicU64::new(1_700_000_000_000),
                clock_origin: Instant::now(),
                clock_advance_ms: std::sync::atomic::AtomicU64::new(0),
                probe_advance_ms: std::sync::atomic::AtomicU64::new(0),
                perform_delay: Duration::from_millis(0),
                probe_delay: Duration::from_millis(0),
                active_execs: std::sync::atomic::AtomicUsize::new(0),
                max_concurrent_execs: std::sync::atomic::AtomicUsize::new(0),
                ledger_cfg: UnlockLedgerConfig {
                    native_ledger_dir: None,
                    native_uid: None,
                    native_expected_owner_uid: 0,
                },
            }
        }
    }

    impl TestUnlockBackend for MockUnlockBackend {
        fn probe_state<'a>(
            &'a self,
            deadline: Instant,
            cancel_rx: &'a mut watch::Receiver<u64>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPlatformState> + Send + 'a>>
        {
            Box::pin(async move {
                if !self.probe_delay.is_zero() {
                    tokio::select! {
                        _ = wait_cancel_changed(cancel_rx) => {
                            return UnlockPlatformState::Unavailable("authority_revoked".to_string());
                        }
                        _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
                            return UnlockPlatformState::Unavailable("unlock_timeout".to_string());
                        }
                        _ = tokio::time::sleep(self.probe_delay) => {}
                    }
                }
                let adv = self.probe_advance_ms.load(std::sync::atomic::Ordering::SeqCst);
                if adv > 0 {
                    self.clock_advance_ms.fetch_add(adv, std::sync::atomic::Ordering::SeqCst);
                }
                let mut q = self.state_seq.lock().unwrap();
                if q.len() > 1 {
                    q.pop_front().unwrap()
                } else {
                    q.front()
                        .cloned()
                        .unwrap_or(UnlockPlatformState::Locked)
                }
            })
        }

        fn is_configured<'a>(
            &'a self,
            deadline: Instant,
            cancel_rx: &'a mut watch::Receiver<u64>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<bool, String>> + Send + 'a>>
        {
            Box::pin(async move {
                if cancel_rx.has_changed().unwrap_or(false) {
                    return Err("authority_revoked".to_string());
                }
                if self.now_instant() >= deadline {
                    return Err("unlock_timeout".to_string());
                }
                self.configured_calls
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                self.configured.lock().unwrap().clone()
            })
        }

        fn perform_unlock<'a>(
            &'a self,
            deadline: Instant,
            cancel_rx: &'a mut watch::Receiver<u64>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformOutcome> + Send + 'a>>
        {
            Box::pin(async move {
                let cur = self
                    .active_execs
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                    + 1;
                let prev_max = self
                    .max_concurrent_execs
                    .load(std::sync::atomic::Ordering::SeqCst);
                if cur > prev_max {
                    self.max_concurrent_execs
                        .store(cur, std::sync::atomic::Ordering::SeqCst);
                }
                let outcome_override = if !self.perform_delay.is_zero() {
                    tokio::select! {
                        _ = wait_cancel_changed(cancel_rx) => {
                            Some(UnlockPerformOutcome::NotAttempted("authority_revoked".to_string()))
                        }
                        _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
                            Some(UnlockPerformOutcome::NotAttempted("unlock_timeout".to_string()))
                        }
                        _ = tokio::time::sleep(self.perform_delay) => None
                    }
                } else {
                    None
                };
                self.active_execs
                    .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                if let Some(early) = outcome_override {
                    return early;
                }
                let idx = self
                    .perform_calls
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let _ = self.secret_value;
                let outcomes = self.perform_outcome.lock().unwrap();
                outcomes
                    .get(idx)
                    .or_else(|| outcomes.last())
                    .cloned()
                    .unwrap_or(UnlockPerformOutcome::Dispatched)
            })
        }

        fn now_ms(&self) -> u64 {
            self.now_ms.load(std::sync::atomic::Ordering::SeqCst)
        }

        fn now_instant(&self) -> Instant {
            let extra = self.clock_advance_ms.load(std::sync::atomic::Ordering::SeqCst);
            if extra == 0 {
                Instant::now()
            } else {
                self.clock_origin + Duration::from_millis(extra)
            }
        }

        fn poll_interval(&self) -> Duration {
            Duration::from_millis(5)
        }

        fn ledger_config(&self) -> UnlockLedgerConfig {
            self.ledger_cfg.clone()
        }
    }

    fn temp_unlock_state_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "imcodes-unlock-test-{label}-{}",
            Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn unlock_screen_validates_empty_arguments_and_parses_macos_readiness() {
        assert!(COMPUTER_USE_TOOLS.contains(&"unlock_screen"));
        assert_eq!(validate_computer_use_arguments("unlock_screen", &Map::new()), Ok(()));
        let mut bad = Map::new();
        bad.insert("password".to_string(), json!("secret"));
        assert_eq!(
            validate_computer_use_arguments("unlock_screen", &bad),
            Err("invalid_unlock_arguments".to_string())
        );

        assert_eq!(
            parse_macos_readiness_unlock_state(
                r#"{"sessionState":"active_unlocked","accessibility":false}"#
            ),
            UnlockPlatformState::Unlocked
        );
        assert_eq!(
            parse_macos_readiness_unlock_state(
                r#"{"sessionState":"locked","accessibility":true}"#
            ),
            UnlockPlatformState::Locked
        );
        assert_eq!(
            parse_macos_readiness_unlock_state(
                r#"{"sessionState":"locked","accessibility":false}"#
            ),
            UnlockPlatformState::Unavailable(
                "auto_unlock_accessibility_unavailable".to_string()
            )
        );
        assert_eq!(
            parse_macos_readiness_unlock_state(r#"{"sessionState":"inactive"}"#),
            UnlockPlatformState::Inactive
        );
    }

    #[tokio::test]
    async fn unlock_screen_rejects_linux_unsupported_and_non_empty_args_on_dispatch() {
        let dir = temp_unlock_state_dir("linux");
        let mut mgr_inner = ComputerUseManager::new();
        mgr_inner.state_dir = Some(dir.clone());
        let mgr = Arc::new(mgr_inner);
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_unlock_bad_args",
                "tool": "unlock_screen",
                "arguments": { "secret": "abc" },
                "timeoutMs": 5000
            }),
            out_tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let bad_res = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(bad_res["ok"], false);
        assert_eq!(bad_res["error"], "invalid_unlock_arguments");

        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            mgr.dispatch(
                json!({
                    "type": "computer.use",
                    "correlationId": "corr_unlock_linux",
                    "tool": "unlock_screen",
                    "arguments": {},
                    "timeoutMs": 5000
                }),
                out_tx,
                auth_rx,
            )
            .await;
            let linux_res = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(linux_res["ok"], false);
            assert_eq!(linux_res["error"], "unsupported_platform");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn unlock_screen_already_unlocked_is_idempotent_without_reading_secret() {
        let dir = temp_unlock_state_dir("already-unlocked");
        let mock = Arc::new(MockUnlockBackend::new(
            vec![UnlockPlatformState::Unlocked],
            Ok(false),
            vec![UnlockPerformOutcome::Dispatched],
        ));
        let mut mgr_inner = ComputerUseManager::new();
        mgr_inner.state_dir = Some(dir.clone());
        mgr_inner.test_unlock_backend = Some(mock.clone());
        let mgr = Arc::new(mgr_inner);
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_unlock_idle",
                "tool": "unlock_screen",
                "arguments": {},
                "timeoutMs": 5000
            }),
            out_tx,
            auth_rx,
        )
        .await;
        let res = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(res["ok"], true, "{res}");
        let parsed: Value = serde_json::from_str(res["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["unlocked"], false);
        assert_eq!(parsed["alreadyUnlocked"], true);
        assert_eq!(
            mock.configured_calls.load(std::sync::atomic::Ordering::SeqCst),
            0
        );
        assert_eq!(
            mock.perform_calls.load(std::sync::atomic::Ordering::SeqCst),
            0
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn unlock_screen_handles_missing_secret_old_worker_and_successful_poll_reset() {
        let dir = temp_unlock_state_dir("flows");
        // 1. Not configured
        let mock_missing = Arc::new(MockUnlockBackend::new(
            vec![UnlockPlatformState::Locked],
            Ok(false),
            vec![],
        ));
        let mut m1 = ComputerUseManager::new();
        m1.state_dir = Some(dir.clone());
        m1.test_unlock_backend = Some(mock_missing);
        let (_tx, cancel_rx) = watch::channel(0u64);
        let res1 = Arc::new(m1)
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
            .await;
        assert!(!res1.ok);
        assert_eq!(res1.error.as_deref(), Some("auto_unlock_not_configured"));

        // 2. Old worker unsupported does not consume lockout quota or leak secrets
        let mock_old = Arc::new(MockUnlockBackend::new(
            vec![UnlockPlatformState::Locked],
            Ok(true),
            vec![UnlockPerformOutcome::WorkerUnsupported],
        ));
        let mut m2 = ComputerUseManager::new();
        m2.state_dir = Some(dir.clone());
        m2.test_unlock_backend = Some(mock_old.clone());
        let res2 = Arc::new(m2)
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
            .await;
        assert!(!res2.ok);
        assert_eq!(res2.error.as_deref(), Some("unlock_worker_unsupported"));
        assert!(matches!(
            load_unlock_attempt_ledger_strict(&dir),
            LedgerLoadOutcome::Absent
        ));

        // 3. Locked -> Dispatched -> Locked -> Unlocked clears prior failures and emits unlocked=true
        save_unlock_attempt_ledger(
            &dir,
            &UnlockAttemptLedger {
                failures: 2,
                first_failure_at_ms: Some(1_700_000_000_000),
                locked_until_ms: None,
                synced_native_attempts: 0,
            },
        )
        .unwrap();
        let mock_ok = Arc::new(MockUnlockBackend::new(
            vec![
                UnlockPlatformState::Locked,
                UnlockPlatformState::Locked,
                UnlockPlatformState::Unlocked,
            ],
            Ok(true),
            vec![UnlockPerformOutcome::Dispatched],
        ));
        let mut m3 = ComputerUseManager::new();
        m3.state_dir = Some(dir.clone());
        m3.test_unlock_backend = Some(mock_ok.clone());
        let res3 = Arc::new(m3)
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx)
            .await;
        assert!(res3.ok, "{:?}", res3.error);
        let text = res3.content[0]["text"].as_str().unwrap();
        assert!(!text.contains(mock_ok.secret_value));
        let parsed: Value = serde_json::from_str(text).unwrap();
        assert_eq!(parsed["unlocked"], true);
        assert_eq!(parsed["alreadyUnlocked"], false);
        assert!(matches!(
            load_unlock_attempt_ledger_strict(&dir),
            LedgerLoadOutcome::Absent
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn unlock_screen_enforces_persistent_3_attempt_lockout_and_serializes_concurrent_calls() {
        let dir = temp_unlock_state_dir("lockout-mutex");
        let mock = Arc::new(MockUnlockBackend::new(
            vec![UnlockPlatformState::Locked],
            Ok(true),
            vec![UnlockPerformOutcome::AttemptedFailed("unlock_worker_failed".to_string())],
        ));
        let mut mgr_inner = ComputerUseManager::new();
        mgr_inner.state_dir = Some(dir.clone());
        mgr_inner.test_unlock_backend = Some(mock.clone());
        let mgr = Arc::new(mgr_inner);
        let (_tx, cancel_rx) = watch::channel(0u64);

        for attempt in 1..=3 {
            let res = mgr
                .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
                .await;
            assert!(!res.ok);
            assert_eq!(res.error.as_deref(), Some("unlock_worker_failed"), "attempt {attempt}");
        }
        // 4th attempt is locked out and never invokes worker
        let locked_res = mgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
            .await;
        assert!(!locked_res.ok);
        assert_eq!(locked_res.error.as_deref(), Some("unlock_rate_limited"));
        assert_eq!(
            mock.perform_calls.load(std::sync::atomic::Ordering::SeqCst),
            3
        );
        // Persists across manager recreation
        let mut fresh_inner = ComputerUseManager::new();
        fresh_inner.state_dir = Some(dir.clone());
        fresh_inner.test_unlock_backend = Some(mock.clone());
        let fresh_res = Arc::new(fresh_inner)
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
            .await;
        assert_eq!(fresh_res.error.as_deref(), Some("unlock_rate_limited"));

        // After 15 minutes pass, lockout expires cleanly
        mock.now_ms.fetch_add(
            COMPUTER_USE_UNLOCK_SCREEN_LOCKOUT_MS + 1,
            std::sync::atomic::Ordering::SeqCst,
        );
        *mock.perform_outcome.lock().unwrap() =
            vec![UnlockPerformOutcome::AttemptedFailed("unlock_worker_failed".to_string())];
        let after_expiry = mgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
            .await;
        assert_eq!(after_expiry.error.as_deref(), Some("unlock_worker_failed"));

        // Concurrency serialization check
        clear_unlock_attempt_ledger(&dir, &mock.ledger_config());
        let mut conc_mock = MockUnlockBackend::new(
            vec![UnlockPlatformState::Locked],
            Ok(true),
            vec![UnlockPerformOutcome::AlreadyUnlocked],
        );
        conc_mock.perform_delay = Duration::from_millis(30);
        let conc_mock = Arc::new(conc_mock);
        let mut cmgr_inner = ComputerUseManager::new();
        cmgr_inner.state_dir = Some(dir.clone());
        cmgr_inner.test_unlock_backend = Some(conc_mock.clone());
        let cmgr = Arc::new(cmgr_inner);
        let (r1, r2) = tokio::join!(
            cmgr.run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone()),
            cmgr.run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx),
        );
        assert!(r1.ok && r2.ok);
        assert_eq!(
            conc_mock
                .max_concurrent_execs
                .load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn unlock_screen_deadline_and_poll_clock_counterexamples() {
        let dir = temp_unlock_state_dir("deadline-clock");
        let (_tx, cancel_rx) = watch::channel(0u64);

        // 1. Timeout during perform_unlock before actual attempt -> NotAttempted charges 0 attempts
        let mut slow_mock = MockUnlockBackend::new(
            vec![UnlockPlatformState::Locked],
            Ok(true),
            vec![UnlockPerformOutcome::Dispatched],
        );
        slow_mock.perform_delay = Duration::from_millis(250);
        let slow_mock = Arc::new(slow_mock);
        let mut m1 = ComputerUseManager::new();
        m1.state_dir = Some(dir.clone());
        m1.test_unlock_backend = Some(slow_mock.clone());
        let res_timeout = Arc::new(m1)
            .run_unlock_screen(Instant::now() + Duration::from_millis(40), cancel_rx.clone())
            .await;
        assert!(!res_timeout.ok);
        assert_eq!(res_timeout.error.as_deref(), Some("unlock_timeout"));
        assert!(res_timeout.timed_out);
        assert!(matches!(
            load_unlock_attempt_ledger_strict(&dir),
            LedgerLoadOutcome::Absent
        ));

        // 2. Clock crosses deadline inside final probe_state -> Unlocked after deadline MUST be rejected
        let late_probe = MockUnlockBackend::new(
            vec![UnlockPlatformState::Locked, UnlockPlatformState::Unlocked],
            Ok(true),
            vec![UnlockPerformOutcome::Dispatched],
        );
        // Probe call #1 (pre-check Locked): advances +5ms; Probe call #2 (post-dispatch Unlocked): advances +200ms past 100ms deadline
        late_probe
            .probe_advance_ms
            .store(60, std::sync::atomic::Ordering::SeqCst);
        let late_probe = Arc::new(late_probe);
        let mut m2 = ComputerUseManager::new();
        m2.state_dir = Some(dir.clone());
        m2.test_unlock_backend = Some(late_probe.clone());
        let fake_deadline = late_probe.clock_origin + Duration::from_millis(100);
        let res_late = Arc::new(m2)
            .run_unlock_screen(fake_deadline, cancel_rx.clone())
            .await;
        assert!(!res_late.ok, "Unlocked observed past deadline must not succeed");
        assert_eq!(res_late.error.as_deref(), Some("unlock_verification_failed"));

        // 3. Blocking final probe_state respects deadline instead of hanging past timeout
        let mut hang_backend = MockUnlockBackend::new(
            vec![UnlockPlatformState::Unlocked],
            Ok(true),
            vec![UnlockPerformOutcome::Dispatched],
        );
        hang_backend.probe_delay = Duration::from_secs(5);
        let mut m3 = ComputerUseManager::new();
        m3.state_dir = Some(dir.clone());
        m3.test_unlock_backend = Some(Arc::new(hang_backend));
        let start = Instant::now();
        let res_hung = Arc::new(m3)
            .run_unlock_screen(start + Duration::from_millis(60), cancel_rx)
            .await;
        assert!(!res_hung.ok);
        assert_eq!(res_hung.error.as_deref(), Some("unlock_timeout"));
        assert!(start.elapsed() < Duration::from_secs(1));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn unlock_screen_corrupt_symlink_and_ledger_fail_closed() {
        let dir = temp_unlock_state_dir("ledger-fail-closed");
        let mock = Arc::new(MockUnlockBackend::new(
            vec![UnlockPlatformState::Locked],
            Ok(true),
            vec![UnlockPerformOutcome::Dispatched],
        ));
        let mut mgr_inner = ComputerUseManager::new();
        mgr_inner.state_dir = Some(dir.clone());
        mgr_inner.test_unlock_backend = Some(mock.clone());
        let mgr = Arc::new(mgr_inner);
        let (_tx, cancel_rx) = watch::channel(0u64);

        // Corrupt JSON (with strict 0o600 permissions on unix) fails closed and never invokes worker
        let corrupt_path = unlock_attempts_file_path(&dir);
        std::fs::write(&corrupt_path, "{corrupt").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&corrupt_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let res_corrupt = mgr
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
            .await;
        assert!(!res_corrupt.ok);
        assert_eq!(res_corrupt.error.as_deref(), Some("unlock_ledger_corrupt"));
        assert_eq!(
            mock.perform_calls.load(std::sync::atomic::Ordering::SeqCst),
            0
        );
        // Corrupt file was not silently deleted/reset
        assert!(corrupt_path.exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            // World/group-readable permissions fail closed as unsafe
            std::fs::set_permissions(&corrupt_path, std::fs::Permissions::from_mode(0o644)).unwrap();
            let res_mode = mgr
                .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
                .await;
            assert_eq!(res_mode.error.as_deref(), Some("unlock_ledger_unsafe"));

            let _ = std::fs::remove_file(&corrupt_path);
            let decoy = dir.join("decoy.txt");
            std::fs::write(&decoy, "x").unwrap();
            symlink(&decoy, &corrupt_path).unwrap();
            let res_sym = mgr
                .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
                .await;
            assert!(!res_sym.ok);
            assert_eq!(res_sym.error.as_deref(), Some("unlock_ledger_unsafe"));

            // Unified macOS native ledger cross-entry tests
            let _ = std::fs::remove_file(&corrupt_path);
            let native_dir = dir.join("native-aidesk");
            std::fs::create_dir_all(&native_dir).unwrap();
            std::fs::set_permissions(&native_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
            let my_uid = unsafe { libc::geteuid() };
            let mut u_mock = MockUnlockBackend::new(
                vec![UnlockPlatformState::Locked],
                Ok(true),
                vec![UnlockPerformOutcome::AttemptedFailed("unlock_worker_failed".to_string())],
            );
            u_mock.ledger_cfg = UnlockLedgerConfig {
                native_ledger_dir: Some(native_dir.clone()),
                native_uid: Some(my_uid),
                native_expected_owner_uid: my_uid,
            };
            let u_mock = Arc::new(u_mock);
            let mut umgr_inner = ComputerUseManager::new();
            umgr_inner.state_dir = Some(dir.clone());
            umgr_inner.test_unlock_backend = Some(u_mock.clone());
            let umgr = Arc::new(umgr_inner);

            // (a) Native ledger locked out (3 attempts) blocks MCP immediately
            save_macos_native_ledger(
                &native_dir,
                my_uid,
                my_uid,
                &NativeAutoUnlockLedgerRecord {
                    attempts: 3,
                    locked_out_until_ms: 1_700_000_050_000,
                    last_nonce: "native-nonce".to_string(),
                },
            )
            .unwrap();
            let r_nat_locked = umgr
                .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
                .await;
            assert_eq!(r_nat_locked.error.as_deref(), Some("unlock_rate_limited"));
            assert_eq!(
                u_mock.perform_calls.load(std::sync::atomic::Ordering::SeqCst),
                0
            );

            // (b) Native 2 + MCP 1 locks out both & updates native attempts=3 preserving nonce
            save_macos_native_ledger(
                &native_dir,
                my_uid,
                my_uid,
                &NativeAutoUnlockLedgerRecord {
                    attempts: 2,
                    locked_out_until_ms: 0,
                    last_nonce: "nonce-2".to_string(),
                },
            )
            .unwrap();
            let r_one_more = umgr
                .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
                .await;
            assert_eq!(r_one_more.error.as_deref(), Some("unlock_worker_failed"));
            match load_macos_native_ledger_strict(&native_dir, my_uid, my_uid) {
                LedgerLoadOutcome::Present(rec) => {
                    assert_eq!(rec.attempts, 3);
                    assert!(rec.locked_out_until_ms > 1_700_000_000_000);
                    assert_eq!(rec.last_nonce, "nonce-2");
                }
                other => panic!("unexpected native ledger state: {other:?}"),
            }
            let r_locked_both = umgr
                .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
                .await;
            assert_eq!(r_locked_both.error.as_deref(), Some("unlock_rate_limited"));

            // (c) Corrupt native ledger fails closed
            std::fs::write(native_dir.join(format!("ledger-{my_uid}")), "bad").unwrap();
            let r_nat_corrupt = umgr
                .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx.clone())
                .await;
            assert_eq!(
                r_nat_corrupt.error.as_deref(),
                Some("unlock_native_ledger_corrupt")
            );

            // (d) Confirmed unlock resets BOTH MCP & native ledger and persists cleanly
            clear_unlock_attempt_ledger(&dir, &u_mock.ledger_config());
            save_macos_native_ledger(
                &native_dir,
                my_uid,
                my_uid,
                &NativeAutoUnlockLedgerRecord {
                    attempts: 2,
                    locked_out_until_ms: 0,
                    last_nonce: "nonce-ok".to_string(),
                },
            )
            .unwrap();
            save_unlock_attempt_ledger(
                &dir,
                &UnlockAttemptLedger {
                    failures: 2,
                    first_failure_at_ms: Some(1_700_000_000_000),
                    locked_until_ms: None,
                    synced_native_attempts: 2,
                },
            )
            .unwrap();
            *u_mock.perform_outcome.lock().unwrap() = vec![UnlockPerformOutcome::Dispatched];
            *u_mock.state_seq.lock().unwrap() = vec![
                UnlockPlatformState::Locked,
                UnlockPlatformState::Unlocked,
            ]
            .into_iter()
            .collect();
            let r_success = umgr
                .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx)
                .await;
            assert!(r_success.ok, "{:?}", r_success.error);
            assert!(matches!(
                load_unlock_attempt_ledger_strict(&dir),
                LedgerLoadOutcome::Absent
            ));
            match load_macos_native_ledger_strict(&native_dir, my_uid, my_uid) {
                LedgerLoadOutcome::Present(rec) => {
                    assert_eq!(rec.attempts, 0);
                    assert_eq!(rec.locked_out_until_ms, 0);
                }
                other => panic!("unexpected native ledger after reset: {other:?}"),
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unlock_screen_cancel_kills_real_child_and_holds_mutex_until_reaped() {
        struct RealChildUnlockBackend {
            pid_file: PathBuf,
            active: std::sync::atomic::AtomicUsize,
            max_active: std::sync::atomic::AtomicUsize,
            calls: std::sync::atomic::AtomicUsize,
        }
        impl TestUnlockBackend for RealChildUnlockBackend {
            fn probe_state<'a>(
                &'a self,
                _deadline: Instant,
                _cancel_rx: &'a mut watch::Receiver<u64>,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPlatformState> + Send + 'a>>
            {
                Box::pin(async { UnlockPlatformState::Locked })
            }
            fn is_configured<'a>(
                &'a self,
                _deadline: Instant,
                _cancel_rx: &'a mut watch::Receiver<u64>,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<bool, String>> + Send + 'a>>
            {
                Box::pin(async { Ok(true) })
            }
            fn perform_unlock<'a>(
                &'a self,
                deadline: Instant,
                cancel_rx: &'a mut watch::Receiver<u64>,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformOutcome> + Send + 'a>>
            {
                Box::pin(async move {
                    let cur = self.active.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                    self.max_active.fetch_max(cur, std::sync::atomic::Ordering::SeqCst);
                    let call_idx = self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let outcome = if call_idx == 0 {
                        let script = format!("echo $$ > \"{}\"; sleep 30", self.pid_file.display());
                        let res = crate::remote_desktop::ipc::run_unix_one_shot_command(
                            std::ffi::OsStr::new("sh"),
                            &[std::ffi::OsString::from("-c"), std::ffi::OsString::from(script)],
                            None,
                            deadline,
                            cancel_rx,
                        )
                        .await;
                        match res {
                            Err(crate::remote_desktop::ipc::UnixOneShotError::CancelledAfterLaunch) => {
                                UnlockPerformOutcome::AttemptedFailed("authority_revoked".to_string())
                            }
                            Err(crate::remote_desktop::ipc::UnixOneShotError::TimedOutAfterLaunch) => {
                                UnlockPerformOutcome::AttemptedFailed("unlock_timeout".to_string())
                            }
                            _ => UnlockPerformOutcome::Dispatched,
                        }
                    } else {
                        UnlockPerformOutcome::AlreadyUnlocked
                    };
                    self.active.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                    outcome
                })
            }
        }

        let dir = temp_unlock_state_dir("cancel-reap");
        let pid_file = dir.join("child.pid");
        let backend = Arc::new(RealChildUnlockBackend {
            pid_file: pid_file.clone(),
            active: std::sync::atomic::AtomicUsize::new(0),
            max_active: std::sync::atomic::AtomicUsize::new(0),
            calls: std::sync::atomic::AtomicUsize::new(0),
        });
        let mut mgr_inner = ComputerUseManager::new();
        mgr_inner.state_dir = Some(dir.clone());
        mgr_inner.test_unlock_backend = Some(backend.clone());
        let mgr = Arc::new(mgr_inner);

        let (cancel_tx, cancel_rx1) = watch::channel(0u64);
        let (_ok_tx, cancel_rx2) = watch::channel(0u64);

        let m1 = Arc::clone(&mgr);
        let h1 = tokio::spawn(async move {
            m1.run_unlock_screen(Instant::now() + Duration::from_secs(10), cancel_rx1)
                .await
        });

        // Wait until child pid is written so we know subprocess is alive & holding mutex
        for _ in 0..100 {
            if pid_file.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let pid_str = std::fs::read_to_string(&pid_file).expect("child pid should exist");
        let child_pid: libc::pid_t = pid_str.trim().parse().unwrap();

        // Spawn 2nd caller while 1st holds mutex; it must wait until 1st cancels + reaps child
        let m2 = Arc::clone(&mgr);
        let h2 = tokio::spawn(async move {
            m2.run_unlock_screen(Instant::now() + Duration::from_secs(10), cancel_rx2)
                .await
        });

        tokio::time::sleep(Duration::from_millis(30)).await;
        let _ = cancel_tx.send(1);

        let (r1, r2) = tokio::join!(h1, h2);
        let r1 = r1.unwrap();
        let r2 = r2.unwrap();
        assert!(!r1.ok);
        assert_eq!(r1.error.as_deref(), Some("authority_revoked"));
        assert!(r2.ok, "follow-up call should succeed after mutex released: {:?}", r2.error);
        assert_eq!(backend.max_active.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Verify cancelled child was actually killed & reaped
        let alive = unsafe { libc::kill(child_pid, 0) } == 0;
        assert!(!alive, "cancelled child pid {child_pid} must not survive");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unlock_screen_ledger_rollback_and_compensation_counterexamples() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let dir = temp_unlock_state_dir("ledger-rollback-comp");
        let native_dir = dir.join("native-aidesk");
        std::fs::create_dir_all(&native_dir).unwrap();
        std::fs::set_permissions(&native_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let my_uid = unsafe { libc::geteuid() };
        let cfg = UnlockLedgerConfig {
            native_ledger_dir: Some(native_dir.clone()),
            native_uid: Some(my_uid),
            native_expected_owner_uid: my_uid,
        };
        let native_file = native_dir.join(format!("ledger-{my_uid}"));
        let mcp_file = unlock_attempts_file_path(&dir);

        // Case 1a: Direct persist + restore when neither native file nor MCP file existed previously.
        let snap0 = load_combined_unlock_attempt_snapshot(&dir, &cfg, 10_000).unwrap();
        assert_eq!(snap0.effective_attempts, 0);
        assert!(snap0.prev_native.is_none());
        let receipt0 = persist_recorded_unlock_attempt(&dir, &cfg, &snap0, 10_000).unwrap();
        assert!(native_file.exists(), "persist should create native ledger");
        assert!(mcp_file.exists(), "persist should create MCP ledger");
        restore_unlock_attempt_snapshot(&dir, &cfg, &receipt0).unwrap();
        assert!(!native_file.exists(), "rollback must remove newly-created native ledger");
        assert!(!mcp_file.exists(), "rollback must remove newly-created MCP ledger");
        let after1 = load_combined_unlock_attempt_snapshot(&dir, &cfg, 10_001).unwrap();
        assert_eq!(after1.effective_attempts, 0);

        // Case 1b: Full flow NotAttempted + AlreadyUnlocked with configured native ledger leaves zero residue.
        let mut mock_not_attempted = MockUnlockBackend::new(
            vec![UnlockPlatformState::Locked],
            Ok(true),
            vec![UnlockPerformOutcome::NotAttempted("worker_not_launched".to_string())],
        );
        mock_not_attempted.ledger_cfg = cfg.clone();
        let mut mgr_na = ComputerUseManager::new();
        mgr_na.state_dir = Some(dir.clone());
        mgr_na.test_unlock_backend = Some(Arc::new(mock_not_attempted));
        let (_tx1, cancel_rx1) = watch::channel(0u64);
        let res_na = Arc::new(mgr_na)
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx1)
            .await;
        assert!(!res_na.ok);
        assert!(!native_file.exists(), "NotAttempted must remove newly-created native ledger");
        assert!(!mcp_file.exists(), "NotAttempted must remove newly-created MCP ledger");

        let mut mock_already = MockUnlockBackend::new(
            vec![UnlockPlatformState::Locked],
            Ok(true),
            vec![UnlockPerformOutcome::AlreadyUnlocked],
        );
        mock_already.ledger_cfg = cfg.clone();
        let mut mgr_au = ComputerUseManager::new();
        mgr_au.state_dir = Some(dir.clone());
        mgr_au.test_unlock_backend = Some(Arc::new(mock_already));
        let (_tx2, cancel_rx2) = watch::channel(0u64);
        let res_au = Arc::new(mgr_au)
            .run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx2)
            .await;
        assert!(res_au.ok);
        assert!(!native_file.exists(), "AlreadyUnlocked must remove newly-created native ledger");
        assert!(!mcp_file.exists(), "AlreadyUnlocked must remove newly-created MCP ledger");

        // Case 2: External concurrent native writer between persist and restore must NOT be clobbered.
        save_macos_native_ledger(
            &native_dir,
            my_uid,
            my_uid,
            &NativeAutoUnlockLedgerRecord {
                attempts: 1,
                locked_out_until_ms: 0,
                last_nonce: "n1".to_string(),
            },
        )
        .unwrap();
        let snap2 = load_combined_unlock_attempt_snapshot(&dir, &cfg, 20_000).unwrap();
        assert_eq!(snap2.effective_attempts, 1);
        let receipt2 = persist_recorded_unlock_attempt(&dir, &cfg, &snap2, 20_000).unwrap();
        assert!(receipt2.native_written);
        assert_eq!(receipt2.written_native_attempts, 2);
        save_macos_native_ledger(
            &native_dir,
            my_uid,
            my_uid,
            &NativeAutoUnlockLedgerRecord {
                attempts: 3,
                locked_out_until_ms: 0,
                last_nonce: "n-ext".to_string(),
            },
        )
        .unwrap();
        restore_unlock_attempt_snapshot(&dir, &cfg, &receipt2).unwrap();
        let kept_native = load_macos_native_ledger_strict(&native_dir, my_uid, my_uid);
        match kept_native {
            LedgerLoadOutcome::Present(rec) => {
                assert_eq!(rec.attempts, 3);
                assert_eq!(rec.last_nonce, "n-ext");
            }
            other => panic!("expected external native ledger preserved, got {other:?}"),
        }

        // Case 3: Second-store write (MCP ledger) fails after native write succeeds -> native ledger compensated.
        let _ = std::fs::remove_file(&native_file);
        let _ = std::fs::remove_file(&mcp_file);
        let decoy = dir.join("mcp-decoy.txt");
        std::fs::write(&decoy, "decoy").unwrap();
        symlink(&decoy, &mcp_file).unwrap();

        // 3a: Prior native absent -> compensation removes newly-created native file.
        let snap3a = CombinedUnlockAttemptSnapshot {
            had_mcp_file: false,
            prev_mcp: UnlockAttemptLedger::default(),
            prev_native: None,
            effective_attempts: 0,
            effective_first_failure_ms: None,
            is_locked_out: false,
        };
        let err3a = persist_recorded_unlock_attempt(&dir, &cfg, &snap3a, 30_000).unwrap_err();
        assert!(err3a.contains("unlock_ledger_unsafe"), "unexpected err3a: {err3a}");
        assert!(!native_file.exists(), "compensation must delete native file when prev_native=None");

        // 3b: Prior native had attempts=1, nonce="n1" -> compensation restores prior record.
        let prev_rec = NativeAutoUnlockLedgerRecord {
            attempts: 1,
            locked_out_until_ms: 0,
            last_nonce: "n1".to_string(),
        };
        save_macos_native_ledger(&native_dir, my_uid, my_uid, &prev_rec).unwrap();
        let snap3b = CombinedUnlockAttemptSnapshot {
            had_mcp_file: false,
            prev_mcp: UnlockAttemptLedger::default(),
            prev_native: Some(prev_rec.clone()),
            effective_attempts: 1,
            effective_first_failure_ms: None,
            is_locked_out: false,
        };
        let err3b = persist_recorded_unlock_attempt(&dir, &cfg, &snap3b, 30_001).unwrap_err();
        assert!(err3b.contains("unlock_ledger_unsafe"), "unexpected err3b: {err3b}");
        match load_macos_native_ledger_strict(&native_dir, my_uid, my_uid) {
            LedgerLoadOutcome::Present(rec) => {
                assert_eq!(rec.attempts, 1);
                assert_eq!(rec.last_nonce, "n1");
            }
            other => panic!("expected native ledger compensated to n1, got {other:?}"),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn unlock_screen_unreaped_reaper_retains_mutex_until_finished_and_not_launched_restores_count() {
        struct ReaperHoldBackend {
            active_execs: Arc<std::sync::atomic::AtomicUsize>,
            max_active_execs: Arc<std::sync::atomic::AtomicUsize>,
            perform_calls: Arc<std::sync::atomic::AtomicUsize>,
            reaper_delay: Duration,
            first_outcome: UnlockPerformOutcome,
            probe_unlocked_after_first: bool,
        }

        impl TestUnlockBackend for ReaperHoldBackend {
            fn probe_state<'a>(
                &'a self,
                _deadline: Instant,
                _cancel_rx: &'a mut watch::Receiver<u64>,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPlatformState> + Send + 'a>> {
                let calls = self.perform_calls.load(std::sync::atomic::Ordering::SeqCst);
                let unlocked = self.probe_unlocked_after_first && calls >= 1;
                Box::pin(async move {
                    if unlocked {
                        UnlockPlatformState::Unlocked
                    } else {
                        UnlockPlatformState::Locked
                    }
                })
            }

            fn is_configured<'a>(
                &'a self,
                _deadline: Instant,
                _cancel_rx: &'a mut watch::Receiver<u64>,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<bool, String>> + Send + 'a>> {
                Box::pin(async { Ok(true) })
            }

            fn perform_unlock<'a>(
                &'a self,
                _deadline: Instant,
                _cancel_rx: &'a mut watch::Receiver<u64>,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformOutcome> + Send + 'a>> {
                Box::pin(async { UnlockPerformOutcome::AlreadyUnlocked })
            }

            fn perform_unlock_tracked<'a>(
                &'a self,
                _deadline: Instant,
                _cancel_rx: &'a mut watch::Receiver<u64>,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformResult> + Send + 'a>> {
                let active_execs = Arc::clone(&self.active_execs);
                let max_active_execs = Arc::clone(&self.max_active_execs);
                let perform_calls = Arc::clone(&self.perform_calls);
                let reaper_delay = self.reaper_delay;
                let first_outcome = self.first_outcome.clone();
                Box::pin(async move {
                    let cur = active_execs.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                    max_active_execs.fetch_max(cur, std::sync::atomic::Ordering::SeqCst);
                    let idx = perform_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if idx == 0 {
                        let reaper = tokio::spawn(async move {
                            tokio::time::sleep(reaper_delay).await;
                            active_execs.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                        });
                        UnlockPerformResult {
                            outcome: first_outcome,
                            reaper: Some(reaper),
                        }
                    } else {
                        active_execs.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                        UnlockPerformResult {
                            outcome: UnlockPerformOutcome::AlreadyUnlocked,
                            reaper: None,
                        }
                    }
                })
            }
        }

        // Case 1: AttemptedFailed with lingering reaper returns immediately while holding unlock_mutex until reaper completes.
        let dir1 = temp_unlock_state_dir("reaper-hold-mutex");
        let active1 = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let max1 = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let calls1 = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let backend1 = Arc::new(ReaperHoldBackend {
            active_execs: Arc::clone(&active1),
            max_active_execs: Arc::clone(&max1),
            perform_calls: Arc::clone(&calls1),
            reaper_delay: Duration::from_millis(180),
            first_outcome: UnlockPerformOutcome::AttemptedFailed("unlock_timeout".to_string()),
            probe_unlocked_after_first: false,
        });
        let mut mgr1_inner = ComputerUseManager::new();
        mgr1_inner.state_dir = Some(dir1.clone());
        mgr1_inner.test_unlock_backend = Some(backend1);
        let mgr1 = Arc::new(mgr1_inner);
        let (_tx1, cancel_rx1) = watch::channel(0u64);

        let t0 = Instant::now();
        let r1 = mgr1
            .run_unlock_screen(t0 + Duration::from_secs(2), cancel_rx1.clone())
            .await;
        assert!(!r1.ok);
        assert_eq!(r1.error.as_deref(), Some("unlock_timeout"));
        assert!(
            t0.elapsed() < Duration::from_millis(100),
            "caller should not block on slow reaper handoff"
        );
        assert_eq!(active1.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Call 2 arrives immediately with 40ms budget while reaper holds mutex -> times out waiting on mutex without entering backend.
        let r2 = mgr1
            .run_unlock_screen(Instant::now() + Duration::from_millis(40), cancel_rx1.clone())
            .await;
        assert!(!r2.ok);
        assert_eq!(r2.error.as_deref(), Some("unlock_timeout"));
        assert_eq!(calls1.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Call 3 waits past reaper completion and runs with zero overlap.
        let r3 = mgr1
            .run_unlock_screen(Instant::now() + Duration::from_millis(800), cancel_rx1)
            .await;
        assert!(r3.ok, "call 3 should succeed after reaper releases mutex: {:?}", r3.error);
        assert_eq!(calls1.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert_eq!(max1.load(std::sync::atomic::Ordering::SeqCst), 1);
        let _ = std::fs::remove_dir_all(&dir1);

        // Case 2: NotAttempted with lingering reaper holds mutex AND restores attempt count (0 charges).
        let dir2 = temp_unlock_state_dir("reaper-not-launched");
        let active2 = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let max2 = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let calls2 = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let backend2 = Arc::new(ReaperHoldBackend {
            active_execs: Arc::clone(&active2),
            max_active_execs: Arc::clone(&max2),
            perform_calls: Arc::clone(&calls2),
            reaper_delay: Duration::from_millis(150),
            first_outcome: UnlockPerformOutcome::NotAttempted("unlock_timeout".to_string()),
            probe_unlocked_after_first: true,
        });
        let mut mgr2_inner = ComputerUseManager::new();
        mgr2_inner.state_dir = Some(dir2.clone());
        mgr2_inner.test_unlock_backend = Some(backend2.clone());
        let mgr2 = Arc::new(mgr2_inner);
        let (_tx2, cancel_rx2) = watch::channel(0u64);

        let na1 = mgr2
            .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx2.clone())
            .await;
        assert!(!na1.ok);
        assert_eq!(na1.error.as_deref(), Some("unlock_timeout"));
        assert_eq!(active2.load(std::sync::atomic::Ordering::SeqCst), 1);

        let na2 = mgr2
            .run_unlock_screen(Instant::now() + Duration::from_millis(35), cancel_rx2.clone())
            .await;
        assert!(!na2.ok);
        assert_eq!(na2.error.as_deref(), Some("unlock_timeout"));

        let na3 = mgr2
            .run_unlock_screen(Instant::now() + Duration::from_millis(800), cancel_rx2)
            .await;
        assert!(na3.ok, "follow-up should succeed after NotAttempted reaper finishes: {:?}", na3.error);
        assert_eq!(max2.load(std::sync::atomic::Ordering::SeqCst), 1);
        let snap = load_combined_unlock_attempt_snapshot(
            &dir2,
            &backend2.ledger_config(),
            now_unix_ms(),
        )
        .unwrap();
        assert_eq!(snap.effective_attempts, 0, "NotAttempted must not charge attempts");
        let _ = std::fs::remove_dir_all(&dir2);
    }

    #[tokio::test]
    async fn unlock_screen_windows_production_driver_process_lifecycle_counterexamples() {
        use crate::remote_desktop::windows_session::{
            run_windows_unlock_driver, UnlockAsyncChild, UnlockBlockingProcess, UnlockLaunchDriver,
            UnlockPreparedSession,
        };
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Mutex as StdMutex;

        #[derive(Clone, Copy)]
        enum FakeBlockingMode {
            /// First wait times out, second post-terminate wait ALSO times out, exits only after `exit_ready` flips true.
            DoubleWaitTimeoutDelayedExit,
            /// `wait_exit_timeout` errors initially after launch until `exit_ready` flips true.
            WaitErrorDelayedExit,
            /// `wait_exit_timeout` ignores initial terminate and only confirms exit after `exit_ready` flips true (for outer cancel/timeout).
            SlowCancelExit,
            /// Succeeds immediately (follow-up call).
            ImmediateAlreadyUnlocked,
        }

        struct FakeBlockingProcess {
            mode: FakeBlockingMode,
            exit_ready: Arc<AtomicBool>,
            terminated: Arc<AtomicBool>,
            active: Arc<AtomicUsize>,
            dropped_alive: Arc<AtomicBool>,
        }

        impl UnlockBlockingProcess for FakeBlockingProcess {
            fn terminate(&self) {
                self.terminated.store(true, Ordering::SeqCst);
            }

            fn wait_exit_timeout(&self, _timeout_ms: u32) -> Result<Option<i32>, String> {
                if self.exit_ready.load(Ordering::SeqCst) {
                    if self.dropped_alive.swap(false, Ordering::SeqCst) {
                        self.active.fetch_sub(1, Ordering::SeqCst);
                    }
                    return Ok(Some(match self.mode {
                        FakeBlockingMode::ImmediateAlreadyUnlocked => 20,
                        _ => 1,
                    }));
                }
                match self.mode {
                    FakeBlockingMode::DoubleWaitTimeoutDelayedExit => Ok(None),
                    FakeBlockingMode::WaitErrorDelayedExit => {
                        Err("wait_worker_failed:injected".to_string())
                    }
                    FakeBlockingMode::SlowCancelExit => {
                        std::thread::sleep(Duration::from_millis(25));
                        Ok(None)
                    }
                    FakeBlockingMode::ImmediateAlreadyUnlocked => Ok(Some(20)),
                }
            }
        }

        struct FakePreparedSession {
            mode: FakeBlockingMode,
            exit_ready: Arc<AtomicBool>,
            terminated: Arc<AtomicBool>,
            active: Arc<AtomicUsize>,
            max_active: Arc<AtomicUsize>,
            spawn_calls: Arc<AtomicUsize>,
        }

        impl UnlockPreparedSession for FakePreparedSession {
            fn spawn_worker(
                self: Box<Self>,
                _exe: &Path,
                _flag: &str,
            ) -> Result<Arc<dyn UnlockBlockingProcess>, String> {
                self.spawn_calls.fetch_add(1, Ordering::SeqCst);
                let cur = self.active.fetch_add(1, Ordering::SeqCst) + 1;
                self.max_active.fetch_max(cur, Ordering::SeqCst);
                let proc_obj = Arc::new(FakeBlockingProcess {
                    mode: self.mode,
                    exit_ready: Arc::clone(&self.exit_ready),
                    terminated: Arc::clone(&self.terminated),
                    active: Arc::clone(&self.active),
                    dropped_alive: Arc::new(AtomicBool::new(true)),
                });
                if matches!(self.mode, FakeBlockingMode::ImmediateAlreadyUnlocked) {
                    self.exit_ready.store(true, Ordering::SeqCst);
                }
                Ok(proc_obj)
            }
        }

        struct FakeFallbackChild {
            fail_wait_until_ready: bool,
            wait_err_calls: usize,
            exit_ready: Arc<AtomicBool>,
            active: Arc<AtomicUsize>,
            alive: bool,
            exit_code: i32,
        }

        impl UnlockAsyncChild for FakeFallbackChild {
            fn start_kill(&mut self) {}

            fn wait<'a>(
                &'a mut self,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<i32, String>> + Send + 'a>> {
                Box::pin(async move {
                    if self.fail_wait_until_ready && !self.exit_ready.load(Ordering::SeqCst) {
                        self.wait_err_calls += 1;
                        return Err("unlock_worker_wait_failed:injected".to_string());
                    }
                    if self.alive {
                        self.alive = false;
                        self.active.fetch_sub(1, Ordering::SeqCst);
                    }
                    Ok(self.exit_code)
                })
            }
        }

        enum FakeDriverBehavior {
            PreparedBlocking {
                modes: StdMutex<Vec<FakeBlockingMode>>,
                prepare_release: Option<Arc<AtomicBool>>,
                exit_ready: Arc<AtomicBool>,
                terminated: Arc<AtomicBool>,
            },
            FallbackAsync {
                fail_first_wait_only: bool,
                exit_ready: Arc<AtomicBool>,
            },
        }

        struct FakeDriver {
            behavior: FakeDriverBehavior,
            active: Arc<AtomicUsize>,
            max_active: Arc<AtomicUsize>,
            spawn_calls: Arc<AtomicUsize>,
            backend_calls: Arc<AtomicUsize>,
        }

        impl UnlockLaunchDriver for FakeDriver {
            fn prepare(&self) -> Result<Option<Box<dyn UnlockPreparedSession>>, String> {
                match &self.behavior {
                    FakeDriverBehavior::PreparedBlocking {
                        modes,
                        prepare_release,
                        exit_ready,
                        terminated,
                    } => {
                        if let Some(rel) = prepare_release {
                            while !rel.load(Ordering::SeqCst) {
                                std::thread::sleep(Duration::from_millis(10));
                            }
                        }
                        let mut q = modes.lock().unwrap();
                        let mode = if q.is_empty() {
                            FakeBlockingMode::ImmediateAlreadyUnlocked
                        } else {
                            q.remove(0)
                        };
                        Ok(Some(Box::new(FakePreparedSession {
                            mode,
                            exit_ready: Arc::clone(exit_ready),
                            terminated: Arc::clone(terminated),
                            active: Arc::clone(&self.active),
                            max_active: Arc::clone(&self.max_active),
                            spawn_calls: Arc::clone(&self.spawn_calls),
                        })))
                    }
                    FakeDriverBehavior::FallbackAsync { .. } => Ok(None),
                }
            }

            fn spawn_fallback(
                &self,
                _exe: &Path,
                _flag: &str,
            ) -> Result<Box<dyn UnlockAsyncChild>, String> {
                match &self.behavior {
                    FakeDriverBehavior::FallbackAsync {
                        fail_first_wait_only,
                        exit_ready,
                    } => {
                        let idx = self.spawn_calls.fetch_add(1, Ordering::SeqCst);
                        let cur = self.active.fetch_add(1, Ordering::SeqCst) + 1;
                        self.max_active.fetch_max(cur, Ordering::SeqCst);
                        Ok(Box::new(FakeFallbackChild {
                            fail_wait_until_ready: *fail_first_wait_only && idx == 0,
                            wait_err_calls: 0,
                            exit_ready: Arc::clone(exit_ready),
                            active: Arc::clone(&self.active),
                            alive: true,
                            exit_code: if idx == 0 { 1 } else { 20 },
                        }))
                    }
                    FakeDriverBehavior::PreparedBlocking { .. } => {
                        Err("unexpected_fallback".to_string())
                    }
                }
            }
        }

        struct ProductionDriverUnlockBackend {
            driver: Arc<FakeDriver>,
            reap_grace: Duration,
        }

        impl TestUnlockBackend for ProductionDriverUnlockBackend {
            fn probe_state<'a>(
                &'a self,
                _deadline: Instant,
                _cancel_rx: &'a mut watch::Receiver<u64>,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPlatformState> + Send + 'a>> {
                Box::pin(async { UnlockPlatformState::Locked })
            }

            fn is_configured<'a>(
                &'a self,
                _deadline: Instant,
                _cancel_rx: &'a mut watch::Receiver<u64>,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<bool, String>> + Send + 'a>> {
                Box::pin(async { Ok(true) })
            }

            fn perform_unlock<'a>(
                &'a self,
                _deadline: Instant,
                _cancel_rx: &'a mut watch::Receiver<u64>,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformOutcome> + Send + 'a>> {
                Box::pin(async { UnlockPerformOutcome::AlreadyUnlocked })
            }

            fn perform_unlock_tracked<'a>(
                &'a self,
                deadline: Instant,
                cancel_rx: &'a mut watch::Receiver<u64>,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = UnlockPerformResult> + Send + 'a>> {
                let driver = Arc::clone(&self.driver);
                let reap_grace = self.reap_grace;
                driver.backend_calls.fetch_add(1, Ordering::SeqCst);
                Box::pin(async move {
                    let run = run_windows_unlock_driver(
                        driver,
                        Path::new("worker.exe"),
                        "--perform-auto-unlock",
                        deadline,
                        cancel_rx,
                        reap_grace,
                    )
                    .await;
                    map_windows_perform_run_to_result(run)
                })
            }
        }

        // 1. SystemSession: second wait_exit_timeout(inline) still times out -> charges 1 attempt and holds mutex until delayed exit confirms.
        {
            let dir = temp_unlock_state_dir("win-drv-double-timeout");
            let exit_ready = Arc::new(AtomicBool::new(false));
            let terminated = Arc::new(AtomicBool::new(false));
            let driver = Arc::new(FakeDriver {
                behavior: FakeDriverBehavior::PreparedBlocking {
                    modes: StdMutex::new(vec![
                        FakeBlockingMode::DoubleWaitTimeoutDelayedExit,
                        FakeBlockingMode::ImmediateAlreadyUnlocked,
                    ]),
                    prepare_release: None,
                    exit_ready: Arc::clone(&exit_ready),
                    terminated: Arc::clone(&terminated),
                },
                active: Arc::new(AtomicUsize::new(0)),
                max_active: Arc::new(AtomicUsize::new(0)),
                spawn_calls: Arc::new(AtomicUsize::new(0)),
                backend_calls: Arc::new(AtomicUsize::new(0)),
            });
            let backend = Arc::new(ProductionDriverUnlockBackend {
                driver: Arc::clone(&driver),
                reap_grace: Duration::from_millis(20),
            });
            let mut mgr_inner = ComputerUseManager::new();
            mgr_inner.state_dir = Some(dir.clone());
            mgr_inner.test_unlock_backend = Some(backend);
            let mgr = Arc::new(mgr_inner);
            let (_tx, cancel_rx) = watch::channel(0u64);

            let r1 = mgr
                .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx.clone())
                .await;
            assert!(!r1.ok);
            assert_eq!(r1.error.as_deref(), Some("unlock_timeout"));
            assert!(terminated.load(Ordering::SeqCst));
            assert_eq!(driver.active.load(Ordering::SeqCst), 1, "process still live while caller returns");

            // While process exit is unconfirmed, overlapping request fails waiting on mutex without touching backend.
            let r2 = mgr
                .run_unlock_screen(Instant::now() + Duration::from_millis(45), cancel_rx.clone())
                .await;
            assert!(!r2.ok);
            assert_eq!(r2.error.as_deref(), Some("unlock_timeout"));
            assert_eq!(driver.backend_calls.load(Ordering::SeqCst), 1);

            let snap_mid = load_combined_unlock_attempt_snapshot(
                &dir,
                &UnlockLedgerConfig {
                    native_ledger_dir: None,
                    native_uid: None,
                    native_expected_owner_uid: 0,
                },
                now_unix_ms(),
            )
            .unwrap();
            assert_eq!(snap_mid.effective_attempts, 1, "post-launch timeout must keep charge");

            // Confirm process exit after delay -> follow-up request runs with zero overlap.
            let er = Arc::clone(&exit_ready);
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(120)).await;
                er.store(true, Ordering::SeqCst);
            });
            let r3 = mgr
                .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx)
                .await;
            assert!(r3.ok, "follow-up should succeed once reaper confirms exit: {:?}", r3.error);
            assert_eq!(driver.max_active.load(Ordering::SeqCst), 1);
            assert_eq!(driver.backend_calls.load(Ordering::SeqCst), 2);
            let _ = std::fs::remove_dir_all(&dir);
        }

        // 2. SystemSession: wait_exit_timeout returns Err after launch -> never rolls back as NotAttempted AND holds mutex until confirmed exit.
        {
            let dir = temp_unlock_state_dir("win-drv-wait-err");
            let exit_ready = Arc::new(AtomicBool::new(false));
            let terminated = Arc::new(AtomicBool::new(false));
            let driver = Arc::new(FakeDriver {
                behavior: FakeDriverBehavior::PreparedBlocking {
                    modes: StdMutex::new(vec![
                        FakeBlockingMode::WaitErrorDelayedExit,
                        FakeBlockingMode::ImmediateAlreadyUnlocked,
                    ]),
                    prepare_release: None,
                    exit_ready: Arc::clone(&exit_ready),
                    terminated: Arc::clone(&terminated),
                },
                active: Arc::new(AtomicUsize::new(0)),
                max_active: Arc::new(AtomicUsize::new(0)),
                spawn_calls: Arc::new(AtomicUsize::new(0)),
                backend_calls: Arc::new(AtomicUsize::new(0)),
            });
            let backend = Arc::new(ProductionDriverUnlockBackend {
                driver: Arc::clone(&driver),
                reap_grace: Duration::from_millis(20),
            });
            let mut mgr_inner = ComputerUseManager::new();
            mgr_inner.state_dir = Some(dir.clone());
            mgr_inner.test_unlock_backend = Some(backend);
            let mgr = Arc::new(mgr_inner);
            let (_tx, cancel_rx) = watch::channel(0u64);

            let r1 = mgr
                .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx.clone())
                .await;
            assert!(!r1.ok);
            assert_eq!(r1.error.as_deref(), Some("wait_worker_failed:injected"));
            assert_eq!(driver.active.load(Ordering::SeqCst), 1);

            let r2 = mgr
                .run_unlock_screen(Instant::now() + Duration::from_millis(45), cancel_rx.clone())
                .await;
            assert!(!r2.ok);
            assert_eq!(r2.error.as_deref(), Some("unlock_timeout"));
            assert_eq!(driver.backend_calls.load(Ordering::SeqCst), 1);

            let snap_err = load_combined_unlock_attempt_snapshot(
                &dir,
                &UnlockLedgerConfig {
                    native_ledger_dir: None,
                    native_uid: None,
                    native_expected_owner_uid: 0,
                },
                now_unix_ms(),
            )
            .unwrap();
            assert_eq!(
                snap_err.effective_attempts, 1,
                "post-launch wait error must NOT be rolled back"
            );

            let er = Arc::clone(&exit_ready);
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(120)).await;
                er.store(true, Ordering::SeqCst);
            });
            let r3 = mgr
                .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx)
                .await;
            assert!(r3.ok, "{:?}", r3.error);
            assert_eq!(driver.max_active.load(Ordering::SeqCst), 1);
            let _ = std::fs::remove_dir_all(&dir);
        }

        // 3. Fallback async branch: child.wait() Err after spawn -> FailedAfterLaunch (not rolled back), and holds mutex while reap is delayed.
        {
            let dir = temp_unlock_state_dir("win-drv-fallback-wait-err");
            let exit_ready = Arc::new(AtomicBool::new(false));
            let driver = Arc::new(FakeDriver {
                behavior: FakeDriverBehavior::FallbackAsync {
                    fail_first_wait_only: true,
                    exit_ready: Arc::clone(&exit_ready),
                },
                active: Arc::new(AtomicUsize::new(0)),
                max_active: Arc::new(AtomicUsize::new(0)),
                spawn_calls: Arc::new(AtomicUsize::new(0)),
                backend_calls: Arc::new(AtomicUsize::new(0)),
            });
            let backend = Arc::new(ProductionDriverUnlockBackend {
                driver: Arc::clone(&driver),
                reap_grace: Duration::from_millis(20),
            });
            let mut mgr_inner = ComputerUseManager::new();
            mgr_inner.state_dir = Some(dir.clone());
            mgr_inner.test_unlock_backend = Some(backend);
            let mgr = Arc::new(mgr_inner);
            let (_tx, cancel_rx) = watch::channel(0u64);

            let r1 = mgr
                .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx.clone())
                .await;
            assert!(!r1.ok);
            assert_eq!(r1.error.as_deref(), Some("unlock_worker_wait_failed:injected"));
            assert_eq!(driver.active.load(Ordering::SeqCst), 1);

            let r2 = mgr
                .run_unlock_screen(Instant::now() + Duration::from_millis(45), cancel_rx.clone())
                .await;
            assert!(!r2.ok);
            assert_eq!(r2.error.as_deref(), Some("unlock_timeout"));
            assert_eq!(driver.backend_calls.load(Ordering::SeqCst), 1);

            let snap_fb = load_combined_unlock_attempt_snapshot(
                &dir,
                &UnlockLedgerConfig {
                    native_ledger_dir: None,
                    native_uid: None,
                    native_expected_owner_uid: 0,
                },
                now_unix_ms(),
            )
            .unwrap();
            assert_eq!(snap_fb.effective_attempts, 1, "fallback post-launch wait error must charge 1");

            let er = Arc::clone(&exit_ready);
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(120)).await;
                er.store(true, Ordering::SeqCst);
            });
            let r3 = mgr
                .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx)
                .await;
            assert!(r3.ok, "{:?}", r3.error);
            assert_eq!(driver.max_active.load(Ordering::SeqCst), 1);
            let _ = std::fs::remove_dir_all(&dir);
        }

        // 4. Outer cancel while SystemSession worker ignores terminate past REAP_GRACE -> holds mutex until confirmed exit and charges 1 attempt.
        {
            let dir = temp_unlock_state_dir("win-drv-delayed-cancel");
            let exit_ready = Arc::new(AtomicBool::new(false));
            let terminated = Arc::new(AtomicBool::new(false));
            let driver = Arc::new(FakeDriver {
                behavior: FakeDriverBehavior::PreparedBlocking {
                    modes: StdMutex::new(vec![
                        FakeBlockingMode::SlowCancelExit,
                        FakeBlockingMode::ImmediateAlreadyUnlocked,
                    ]),
                    prepare_release: None,
                    exit_ready: Arc::clone(&exit_ready),
                    terminated: Arc::clone(&terminated),
                },
                active: Arc::new(AtomicUsize::new(0)),
                max_active: Arc::new(AtomicUsize::new(0)),
                spawn_calls: Arc::new(AtomicUsize::new(0)),
                backend_calls: Arc::new(AtomicUsize::new(0)),
            });
            let backend = Arc::new(ProductionDriverUnlockBackend {
                driver: Arc::clone(&driver),
                reap_grace: Duration::from_millis(20),
            });
            let mut mgr_inner = ComputerUseManager::new();
            mgr_inner.state_dir = Some(dir.clone());
            mgr_inner.test_unlock_backend = Some(backend);
            let mgr = Arc::new(mgr_inner);
            let (cancel_tx, cancel_rx1) = watch::channel(0u64);
            let (_tx2, cancel_rx2) = watch::channel(0u64);

            let m1 = Arc::clone(&mgr);
            let h1 = tokio::spawn(async move {
                m1.run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx1)
                    .await
            });
            for _ in 0..100 {
                if driver.spawn_calls.load(Ordering::SeqCst) > 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let _ = cancel_tx.send(1);
            let r1 = h1.await.unwrap();
            assert!(!r1.ok);
            assert_eq!(r1.error.as_deref(), Some("authority_revoked"));
            assert_eq!(driver.active.load(Ordering::SeqCst), 1);

            let r2 = mgr
                .run_unlock_screen(Instant::now() + Duration::from_millis(45), cancel_rx2.clone())
                .await;
            assert!(!r2.ok);
            assert_eq!(r2.error.as_deref(), Some("unlock_timeout"));
            assert_eq!(driver.backend_calls.load(Ordering::SeqCst), 1);

            let er = Arc::clone(&exit_ready);
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(120)).await;
                er.store(true, Ordering::SeqCst);
            });
            let r3 = mgr
                .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx2)
                .await;
            assert!(r3.ok, "{:?}", r3.error);
            assert_eq!(driver.max_active.load(Ordering::SeqCst), 1);
            let _ = std::fs::remove_dir_all(&dir);
        }

        // 5. Queued cancel before spawn (prepare delayed behind flag) -> NotLaunched, never spawns, rolls back attempt count to 0.
        {
            let dir = temp_unlock_state_dir("win-drv-queued-cancel");
            let prepare_release = Arc::new(AtomicBool::new(false));
            let exit_ready = Arc::new(AtomicBool::new(true));
            let terminated = Arc::new(AtomicBool::new(false));
            let driver = Arc::new(FakeDriver {
                behavior: FakeDriverBehavior::PreparedBlocking {
                    modes: StdMutex::new(vec![FakeBlockingMode::ImmediateAlreadyUnlocked]),
                    prepare_release: Some(Arc::clone(&prepare_release)),
                    exit_ready,
                    terminated,
                },
                active: Arc::new(AtomicUsize::new(0)),
                max_active: Arc::new(AtomicUsize::new(0)),
                spawn_calls: Arc::new(AtomicUsize::new(0)),
                backend_calls: Arc::new(AtomicUsize::new(0)),
            });
            let backend = Arc::new(ProductionDriverUnlockBackend {
                driver: Arc::clone(&driver),
                reap_grace: Duration::from_millis(20),
            });
            let mut mgr_inner = ComputerUseManager::new();
            mgr_inner.state_dir = Some(dir.clone());
            mgr_inner.test_unlock_backend = Some(backend);
            let mgr = Arc::new(mgr_inner);
            let (cancel_tx, cancel_rx) = watch::channel(0u64);

            let m1 = Arc::clone(&mgr);
            let h1 = tokio::spawn(async move {
                m1.run_unlock_screen(Instant::now() + Duration::from_secs(5), cancel_rx)
                    .await
            });
            for _ in 0..100 {
                if driver.backend_calls.load(Ordering::SeqCst) > 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let _ = cancel_tx.send(1);
            let r1 = h1.await.unwrap();
            assert!(!r1.ok);
            assert_eq!(r1.error.as_deref(), Some("authority_revoked"));

            // Prepare handle still unwinding -> follow-up call must still wait on unlock_mutex
            let (_tx2, cancel_rx2) = watch::channel(0u64);
            let r2 = mgr
                .run_unlock_screen(Instant::now() + Duration::from_millis(45), cancel_rx2.clone())
                .await;
            assert!(!r2.ok);
            assert_eq!(r2.error.as_deref(), Some("unlock_timeout"));

            prepare_release.store(true, Ordering::SeqCst);
            let r3 = mgr
                .run_unlock_screen(Instant::now() + Duration::from_secs(2), cancel_rx2)
                .await;
            assert!(r3.ok, "follow-up should succeed once prepare reaper finishes: {:?}", r3.error);
            assert_eq!(driver.spawn_calls.load(Ordering::SeqCst), 1, "only r3 should spawn, never cancelled r1");
            let snap_q = load_combined_unlock_attempt_snapshot(
                &dir,
                &UnlockLedgerConfig {
                    native_ledger_dir: None,
                    native_uid: None,
                    native_expected_owner_uid: 0,
                },
                now_unix_ms(),
            )
            .unwrap();
            assert_eq!(
                snap_q.effective_attempts, 0,
                "queued cancel before spawn must roll back attempt count"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn windows_process_priority_flags_prioritize_rd_worker_over_cu_compression() {
        assert_eq!(crate::remote_desktop::WINDOWS_RD_WORKER_CREATION_FLAGS, 0x0800_8000);
        assert_eq!(crate::remote_desktop::WINDOWS_CU_COMPRESS_CREATION_FLAGS, 0x0800_4000);
    }

    #[tokio::test]
    async fn computer_use_diagnostic_log_captures_stderr_tool_events_scrubs_secrets_and_rotates() {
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
    async fn ocu_mcp_client_drains_helper_stderr_and_logs_exit_across_close_kill_and_abnormal_exit() {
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
    fn batch_step_delay_validation_resolution_sampling_and_lsappinfo_parsing() {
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
    async fn action_batch_and_browser_batch_execute_step_delays_tight_probe_and_deadlines() {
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
    async fn batch_wait_cancel_preserves_completed_steps_and_browser_cleanup_via_dispatch() {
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
    async fn sleep_with_deadline_and_cancel_rejects_expired_wakeup_and_browser_trailing_snapshot_cancel_fails_preserving_steps() {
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

    fn minimal_test_jpeg_1280x720() -> Vec<u8> {
        let mut bytes = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x4A, 0x46];
        bytes.extend_from_slice(&[0xFF, 0xC0, 0x00, 0x11, 0x08]);
        bytes.extend_from_slice(&720u16.to_be_bytes());
        bytes.extend_from_slice(&1280u16.to_be_bytes());
        bytes.extend_from_slice(&[0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
        bytes.extend_from_slice(&[0xFF, 0xD9]);
        bytes
    }

    struct MockBatchKvmDriver {
        hid_ops: Arc<std::sync::Mutex<Vec<String>>>,
        snap_calls: Arc<std::sync::atomic::AtomicUsize>,
        fail_on_hid_call: Arc<std::sync::atomic::AtomicUsize>,
        oversized_snapshot: Arc<std::sync::atomic::AtomicBool>,
    }

    impl MockBatchKvmDriver {
        fn new() -> Self {
            Self {
                hid_ops: Arc::new(std::sync::Mutex::new(Vec::new())),
                snap_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                fail_on_hid_call: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                oversized_snapshot: Arc::new(std::sync::atomic::AtomicBool::new(false)),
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
            Box::pin(async move {
                snaps.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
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
            Box::pin(async move {
                let n = {
                    let mut guard = ops.lock().unwrap();
                    guard.push(format!("{cmd:?}"));
                    guard.len()
                };
                let target = fail_on.load(std::sync::atomic::Ordering::Acquire);
                if target > 0 && n == target {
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
    async fn kvm_action_batch_executes_mixed_hid_sleep_delays_and_trailing_state_modes() {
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
        let _idle = tokio::time::timeout(Duration::from_secs(2), ws_rx.recv()).await.unwrap().unwrap();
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
        let res_none = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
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
        let res_none_2 = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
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
            let res_snap = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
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
        let res_over = tokio::time::timeout(Duration::from_secs(2), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res_over["ok"], true, "oversized trailing snapshot must not fail completed batch: {res_over}");
        assert!(!res_over["content"].as_array().unwrap().iter().any(|c| c["type"] == "image"));
        driver.oversized_snapshot.store(false, Ordering::Release);

        plugin.on_disconnected().await;
    }

    #[tokio::test]
    async fn kvm_action_batch_fail_closed_guards_deadline_cancel_auth_and_coexistence() {
        use std::sync::atomic::Ordering;

        let driver = Arc::new(MockBatchKvmDriver::new());
        let plugin = Arc::new(crate::kvm::KvmPlugin::from_driver(Arc::clone(&driver) as Arc<dyn crate::kvm::driver::KvmDriver>));
        let mut mgr_inner = ComputerUseManager::new().with_kvm_plugin(Arc::clone(&plugin));
        mgr_inner.test_force_missing_desktop_ocu = true;
        let mgr = Arc::new(mgr_inner);

        let (_ws_tx, mut ws_rx) = mpsc::unbounded_channel();
        let (auth_tx, auth_rx) = watch::channel(true);
        plugin.on_authenticated(_ws_tx, auth_rx.clone());
        let _idle = tokio::time::timeout(Duration::from_secs(2), ws_rx.recv()).await.unwrap().unwrap();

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
        let _idle2 = tokio::time::timeout(Duration::from_secs(2), ws_rx2.recv()).await.unwrap().unwrap();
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

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn desktop_helper_coexistence_routes_action_batch_to_desktop_instead_of_kvm() {
        use std::os::unix::fs::PermissionsExt;
        use std::sync::atomic::Ordering;

        let _env_guard = TEST_OCU_ENV_LOCK.lock().await;
        let dir = std::env::temp_dir().join(format!("imcodes_ocu_coexist_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let log_file = dir.join("desktop.log");
        let stub = dir.join("fake-ocu.sh");
        let script = format!(
            r#"#!/bin/sh
LOG="{log}"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"protocolVersion":"2024-11-05","capabilities":{{}},"serverInfo":{{"name":"fake-ocu","version":"1.0"}}}}}}\n' "$id"
      ;;
    *'"method":"tools/call"'*)
      tool=$(printf '%s' "$line" | sed -n 's/.*"name":"\([^"]*\)".*/\1/p')
      printf '%s\n' "$tool" >> "$LOG"
      if [ "$tool" = "list_apps" ]; then
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"{{\\"activeApp\\":\\"Notes\\",\\"windowTitle\\":\\"Notes\\"}}"}}]}}}}\n' "$id"
      elif [ "$tool" = "get_app_state" ]; then
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"App: Notes\\nWindow: Notes"}}]}}}}\n' "$id"
      else
        printf '{{"jsonrpc":"2.0","id":%s,"result":{{"content":[{{"type":"text","text":"ok"}}]}}}}\n' "$id"
      fi
      ;;
  esac
done
"#,
            log = log_file.display()
        );
        std::fs::write(&stub, script).unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        let prev = std::env::var_os("IMCODES_COMPUTER_USE_EXE");
        std::env::set_var("IMCODES_COMPUTER_USE_EXE", &stub);

        let driver = Arc::new(MockBatchKvmDriver::new());
        let plugin = Arc::new(crate::kvm::KvmPlugin::from_driver(Arc::clone(&driver) as Arc<dyn crate::kvm::driver::KvmDriver>));
        let mut mgr_inner = ComputerUseManager::new().with_kvm_plugin(Arc::clone(&plugin));
        mgr_inner.test_allow_headless_linux_ocu = true;
        let mgr = Arc::new(mgr_inner);

        let (_ws_tx, mut ws_rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        plugin.on_authenticated(_ws_tx, auth_rx.clone());
        let _idle = tokio::time::timeout(Duration::from_secs(2), ws_rx.recv()).await.unwrap().unwrap();

        let hid_before = driver.hid_ops.lock().unwrap().len();
        let snap_before = driver.snap_calls.load(Ordering::Acquire);
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        mgr.dispatch(
            json!({
                "type": "computer.use",
                "correlationId": "corr_coexist_ab",
                "tool": "action_batch",
                "arguments": {
                    "returnStateAfter": "none",
                    "steps": [{ "tool": "click", "arguments": { "x": 10, "y": 10 } }]
                },
                "timeoutMs": 5000
            }),
            out_tx,
            auth_rx,
        )
        .await;
        let res = tokio::time::timeout(Duration::from_secs(3), out_rx.recv()).await.unwrap().unwrap();
        assert_eq!(res["ok"], true, "{res}");
        assert_eq!(driver.hid_ops.lock().unwrap().len(), hid_before);
        assert_eq!(driver.snap_calls.load(Ordering::Acquire), snap_before);
        let desktop_log = std::fs::read_to_string(&log_file).unwrap();
        assert!(desktop_log.contains("click"), "expected desktop helper to receive click: {desktop_log}");

        if let Some(p) = prev {
            std::env::set_var("IMCODES_COMPUTER_USE_EXE", p);
        } else {
            std::env::remove_var("IMCODES_COMPUTER_USE_EXE");
        }
        plugin.on_disconnected().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
