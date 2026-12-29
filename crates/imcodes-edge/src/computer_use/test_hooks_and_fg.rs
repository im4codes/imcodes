use super::*;

#[cfg(test)]
pub(super) struct DirectExtraInputTestHookGuard;

#[cfg(test)]
impl DirectExtraInputTestHookGuard {
    pub(super) fn install(handler: DirectExtraInputTestFn) -> Self {
        *direct_extra_input_test_hook_slot().lock().unwrap() = Some(handler);
        Self
    }
}

#[cfg(test)]
impl Drop for DirectExtraInputTestHookGuard {
    fn drop(&mut self) {
        *direct_extra_input_test_hook_slot().lock().unwrap() = None;
    }
}

#[cfg(test)]
pub(super) fn direct_click_is_macos_override_slot() -> &'static std::sync::Mutex<Option<bool>> {
    TEST_DIRECT_CLICK_IS_MACOS_OVERRIDE.get_or_init(|| std::sync::Mutex::new(None))
}

#[cfg(test)]
pub(super) fn ocu_call_test_hook_slot() -> &'static std::sync::Mutex<Option<OcuCallTestFn>> {
    TEST_OCU_CALL_HOOK.get_or_init(|| std::sync::Mutex::new(None))
}

#[cfg(test)]
pub(super) struct DirectKeyboardTestHookGuard;

#[cfg(test)]
impl DirectKeyboardTestHookGuard {
    pub(super) fn install(handler: DirectKeyboardTestFn) -> Self {
        *direct_keyboard_test_hook_slot().lock().unwrap() = Some(handler);
        Self
    }
}

#[cfg(test)]
impl Drop for DirectKeyboardTestHookGuard {
    fn drop(&mut self) {
        *direct_keyboard_test_hook_slot().lock().unwrap() = None;
    }
}

#[cfg(test)]
pub(super) struct DirectClickTestHookGuard;

#[cfg(test)]
impl DirectClickTestHookGuard {
    pub(super) fn install(handler: DirectClickTestFn) -> Self {
        *direct_click_test_hook_slot().lock().unwrap() = Some(handler);
        Self
    }
}

#[cfg(test)]
impl Drop for DirectClickTestHookGuard {
    fn drop(&mut self) {
        *direct_click_test_hook_slot().lock().unwrap() = None;
    }
}

#[cfg(test)]
pub(super) struct DirectClickPlatformOverrideGuard;

#[cfg(test)]
impl DirectClickPlatformOverrideGuard {
    pub(super) fn install(is_macos: bool) -> Self {
        *direct_click_is_macos_override_slot().lock().unwrap() = Some(is_macos);
        Self
    }
}

#[cfg(test)]
impl Drop for DirectClickPlatformOverrideGuard {
    fn drop(&mut self) {
        *direct_click_is_macos_override_slot().lock().unwrap() = None;
    }
}

#[cfg(test)]
pub(super) struct OcuCallTestHookGuard;

#[cfg(test)]
impl OcuCallTestHookGuard {
    pub(super) fn install(handler: OcuCallTestFn) -> Self {
        *ocu_call_test_hook_slot().lock().unwrap() = Some(handler);
        Self
    }
}

#[cfg(test)]
impl Drop for OcuCallTestHookGuard {
    fn drop(&mut self) {
        *ocu_call_test_hook_slot().lock().unwrap() = None;
    }
}

#[cfg(test)]
pub(super) static TEST_NATIVE_HELPER_INSTANCE_ID: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(1);

#[cfg(test)]
pub(super) fn test_native_helper_instance_id() -> u64 {
    TEST_NATIVE_HELPER_INSTANCE_ID.load(std::sync::atomic::Ordering::SeqCst)
}

#[cfg(test)]
#[derive(Debug, Clone)]
pub(super) struct TestNativeAxOutput {
    pub(super) app: String,
    pub(super) app_id: Option<String>,
    pub(super) pid: i64,
    pub(super) text: String,
    pub(super) truncated: bool,
    pub(super) element_count: usize,
}

#[cfg(test)]
#[derive(Debug, Clone)]
pub(super) enum TestNativeAxResult {
    Ok(TestNativeAxOutput),
    Fallback(String),
    Fatal { error: String, timed_out: bool },
}

#[cfg(test)]
pub(super) type MacosCgWindowFgTestFn = Arc<dyn Fn() -> Option<ForegroundContext> + Send + Sync>;
#[cfg(test)]
pub(super) type MacosCgWindowListAppsTestFn = Arc<dyn Fn() -> Option<String> + Send + Sync>;
#[cfg(test)]
pub(super) type WindowsFgTestFn = Arc<dyn Fn() -> Result<Option<ForegroundContext>, String> + Send + Sync>;
#[cfg(test)]
pub(super) type MacosNativeAxTestFn = Arc<dyn Fn(Option<&str>, usize, usize) -> TestNativeAxResult + Send + Sync>;
#[cfg(test)]
pub(super) type MacosNativeScreenshotTestFn = Arc<dyn Fn(&Map<String, Value>) -> ComputerUseResultPayload + Send + Sync>;
#[cfg(test)]
pub(super) type MacosNativeElemActionTestFn = Arc<
    dyn Fn(i64, u64, usize, &str, Option<&str>) -> Result<Option<(f64, f64)>, String> + Send + Sync,
>;

#[cfg(test)]
pub(super) type MacosHelperFgTestFn = Arc<dyn Fn() -> Option<Value> + Send + Sync>;
#[cfg(test)]
pub(super) static TEST_MACOS_HELPER_FG_HOOK: OnceLock<std::sync::Mutex<Option<MacosHelperFgTestFn>>> =
    OnceLock::new();
#[cfg(test)]
pub(super) fn macos_helper_fg_test_hook_slot() -> &'static std::sync::Mutex<Option<MacosHelperFgTestFn>> {
    TEST_MACOS_HELPER_FG_HOOK.get_or_init(|| std::sync::Mutex::new(None))
}
#[cfg(test)]
pub(super) struct MacosHelperFgTestHookGuard;
#[cfg(test)]
impl MacosHelperFgTestHookGuard {
    pub(super) fn install(handler: MacosHelperFgTestFn) -> Self {
        *macos_helper_fg_test_hook_slot().lock().unwrap() = Some(handler);
        Self
    }
}
#[cfg(test)]
impl Drop for MacosHelperFgTestHookGuard {
    fn drop(&mut self) {
        *macos_helper_fg_test_hook_slot().lock().unwrap() = None;
    }
}

#[cfg(test)]
pub(super) static TEST_MACOS_CGWINDOW_FG_HOOK: OnceLock<std::sync::Mutex<Option<MacosCgWindowFgTestFn>>> =
    OnceLock::new();
#[cfg(test)]
pub(super) static TEST_MACOS_CGWINDOW_LIST_HOOK: OnceLock<std::sync::Mutex<Option<MacosCgWindowListAppsTestFn>>> =
    OnceLock::new();
#[cfg(test)]
pub(super) static TEST_WINDOWS_FG_HOOK: OnceLock<std::sync::Mutex<Option<WindowsFgTestFn>>> = OnceLock::new();
#[cfg(test)]
pub(super) static TEST_MACOS_NATIVE_AX_HOOK: OnceLock<std::sync::Mutex<Option<MacosNativeAxTestFn>>> =
    OnceLock::new();
#[cfg(test)]
pub(super) static TEST_MACOS_NATIVE_SCREENSHOT_HOOK: OnceLock<
    std::sync::Mutex<Option<MacosNativeScreenshotTestFn>>,
> = OnceLock::new();
#[cfg(test)]
pub(super) static TEST_MACOS_NATIVE_ELEM_ACTION_HOOK: OnceLock<
    std::sync::Mutex<Option<MacosNativeElemActionTestFn>>,
> = OnceLock::new();

#[cfg(test)]
pub(super) fn macos_cgwindow_fg_test_hook_slot() -> &'static std::sync::Mutex<Option<MacosCgWindowFgTestFn>> {
    TEST_MACOS_CGWINDOW_FG_HOOK.get_or_init(|| std::sync::Mutex::new(None))
}
#[cfg(test)]
pub(super) fn macos_cgwindow_list_test_hook_slot() -> &'static std::sync::Mutex<Option<MacosCgWindowListAppsTestFn>> {
    TEST_MACOS_CGWINDOW_LIST_HOOK.get_or_init(|| std::sync::Mutex::new(None))
}
#[cfg(test)]
pub(super) fn windows_fg_test_hook_slot() -> &'static std::sync::Mutex<Option<WindowsFgTestFn>> {
    TEST_WINDOWS_FG_HOOK.get_or_init(|| std::sync::Mutex::new(None))
}
#[cfg(test)]
pub(super) fn macos_native_ax_test_hook_slot() -> &'static std::sync::Mutex<Option<MacosNativeAxTestFn>> {
    TEST_MACOS_NATIVE_AX_HOOK.get_or_init(|| std::sync::Mutex::new(None))
}
#[cfg(test)]
pub(super) fn macos_native_screenshot_test_hook_slot(
) -> &'static std::sync::Mutex<Option<MacosNativeScreenshotTestFn>> {
    TEST_MACOS_NATIVE_SCREENSHOT_HOOK.get_or_init(|| std::sync::Mutex::new(None))
}
#[cfg(test)]
pub(super) fn macos_native_elem_action_test_hook_slot(
) -> &'static std::sync::Mutex<Option<MacosNativeElemActionTestFn>> {
    TEST_MACOS_NATIVE_ELEM_ACTION_HOOK.get_or_init(|| std::sync::Mutex::new(None))
}

#[cfg(test)]
pub(super) struct MacosCgWindowFgTestHookGuard;
#[cfg(test)]
impl MacosCgWindowFgTestHookGuard {
    pub(super) fn install(handler: MacosCgWindowFgTestFn) -> Self {
        *macos_cgwindow_fg_test_hook_slot().lock().unwrap() = Some(handler);
        Self
    }
}
#[cfg(test)]
impl Drop for MacosCgWindowFgTestHookGuard {
    fn drop(&mut self) {
        *macos_cgwindow_fg_test_hook_slot().lock().unwrap() = None;
    }
}

#[cfg(test)]
pub(super) struct MacosCgWindowListTestHookGuard;
#[cfg(test)]
impl MacosCgWindowListTestHookGuard {
    pub(super) fn install(handler: MacosCgWindowListAppsTestFn) -> Self {
        *macos_cgwindow_list_test_hook_slot().lock().unwrap() = Some(handler);
        Self
    }
}
#[cfg(test)]
impl Drop for MacosCgWindowListTestHookGuard {
    fn drop(&mut self) {
        *macos_cgwindow_list_test_hook_slot().lock().unwrap() = None;
    }
}

#[cfg(test)]
pub(super) struct WindowsFgTestHookGuard;
#[cfg(test)]
impl WindowsFgTestHookGuard {
    pub(super) fn install(handler: WindowsFgTestFn) -> Self {
        *windows_fg_test_hook_slot().lock().unwrap() = Some(handler);
        Self
    }
}
#[cfg(test)]
impl Drop for WindowsFgTestHookGuard {
    fn drop(&mut self) {
        *windows_fg_test_hook_slot().lock().unwrap() = None;
    }
}

#[cfg(test)]
pub(super) struct MacosNativeAxTestHookGuard;
#[cfg(test)]
impl MacosNativeAxTestHookGuard {
    pub(super) fn install(handler: MacosNativeAxTestFn) -> Self {
        *macos_native_ax_test_hook_slot().lock().unwrap() = Some(handler);
        Self
    }
}
#[cfg(test)]
impl Drop for MacosNativeAxTestHookGuard {
    fn drop(&mut self) {
        *macos_native_ax_test_hook_slot().lock().unwrap() = None;
    }
}

#[cfg(test)]
pub(super) struct MacosNativeScreenshotTestHookGuard;
#[cfg(test)]
impl MacosNativeScreenshotTestHookGuard {
    pub(super) fn install(handler: MacosNativeScreenshotTestFn) -> Self {
        *macos_native_screenshot_test_hook_slot().lock().unwrap() = Some(handler);
        Self
    }
}
#[cfg(test)]
impl Drop for MacosNativeScreenshotTestHookGuard {
    fn drop(&mut self) {
        *macos_native_screenshot_test_hook_slot().lock().unwrap() = None;
    }
}

#[cfg(test)]
pub(super) struct MacosNativeElemActionTestHookGuard;
#[cfg(test)]
impl MacosNativeElemActionTestHookGuard {
    pub(super) fn install(handler: MacosNativeElemActionTestFn) -> Self {
        *macos_native_elem_action_test_hook_slot().lock().unwrap() = Some(handler);
        Self
    }
}
#[cfg(test)]
impl Drop for MacosNativeElemActionTestHookGuard {
    fn drop(&mut self) {
        *macos_native_elem_action_test_hook_slot().lock().unwrap() = None;
    }
}

pub(super) async fn try_direct_coordinate_click(
    tool: &str,
    args: &Map<String, Value>,
    bound_user: Option<&str>,
    win_fast: Option<WinFastInputSlot<'_>>,
    macos_aidesk_slot: MacosAideskCuSlot<'_>,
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
    #[cfg(test)]
    let effective_is_macos = direct_click_is_macos_override_slot()
        .lock()
        .unwrap()
        .unwrap_or(cfg!(target_os = "macos"));
    #[cfg(not(test))]
    let effective_is_macos = cfg!(target_os = "macos");
    let Some(parsed) = parse_fast_coordinate_click_args(tool, args) else {
        return DirectInputOutcome::Fallback("direct_click_not_eligible".to_string());
    };
    if !should_use_direct_coordinate_click_for_platform(effective_is_macos, &parsed) {
        return DirectInputOutcome::Fallback("macos_smooth_uses_ocu".to_string());
    }
    #[cfg(test)]
    {
        let _ = (bound_user, win_fast, macos_aidesk_slot);
        let handler = direct_click_test_hook_slot().lock().unwrap().clone();
        return match handler {
            Some(f) => f(&parsed),
            None => DirectInputOutcome::Fallback("direct_click_disabled_in_unit_tests".to_string()),
        };
    }
    #[cfg(not(test))]
    {
        #[cfg(target_os = "macos")]
        {
            let _ = (bound_user, win_fast);
            return run_direct_macos_click(&parsed, macos_aidesk_slot, deadline, cancel_rx).await;
        }
        #[cfg(windows)]
        {
            let _ = (bound_user, macos_aidesk_slot);
            return run_direct_windows_click(&parsed, win_fast, deadline, cancel_rx).await;
        }
        #[cfg(target_os = "linux")]
        {
            let _ = (win_fast, macos_aidesk_slot);
            return run_direct_linux_click(&parsed, bound_user, deadline, cancel_rx).await;
        }
        #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
        {
            let _ = (bound_user, win_fast, macos_aidesk_slot, parsed);
            DirectInputOutcome::Fallback("direct_click_unsupported_platform".to_string())
        }
    }
}

pub(super) async fn try_direct_keyboard_type_text(
    tool: &str,
    args: &Map<String, Value>,
    bound_user: Option<&str>,
    win_fast: Option<WinFastInputSlot<'_>>,
    macos_aidesk_slot: MacosAideskCuSlot<'_>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> DirectInputOutcome {
    let _ = tool;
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
    let Some(text) = args.get("text").and_then(|v| v.as_str()) else {
        return DirectInputOutcome::Fallback("invalid_type_text_args".to_string());
    };
    if text.is_empty() {
        return DirectInputOutcome::Completed;
    }
    #[cfg(test)]
    {
        let _ = (bound_user, win_fast, macos_aidesk_slot);
        let handler = direct_keyboard_test_hook_slot().lock().unwrap().clone();
        return match handler {
            Some(f) => f(text),
            None => DirectInputOutcome::Fallback("direct_keyboard_disabled_in_unit_tests".to_string()),
        };
    }
    #[cfg(not(test))]
    {
        #[cfg(target_os = "macos")]
        {
            let _ = (bound_user, win_fast);
            return run_direct_macos_type_text(text, macos_aidesk_slot, deadline, cancel_rx).await;
        }
        #[cfg(windows)]
        {
            let _ = (bound_user, macos_aidesk_slot);
            return run_direct_windows_type_text(text, win_fast, deadline, cancel_rx).await;
        }
        #[cfg(target_os = "linux")]
        {
            let _ = (win_fast, macos_aidesk_slot);
            return run_direct_linux_type_text(text, bound_user, deadline, cancel_rx).await;
        }
        #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
        {
            let _ = (bound_user, win_fast, macos_aidesk_slot, text);
            DirectInputOutcome::Fallback("direct_keyboard_unsupported_platform".to_string())
        }
    }
}

pub(super) fn format_macos_target_app_ax_disabled(
    app: &str,
    app_id: Option<&str>,
    pid: i64,
    window_id: Option<u32>,
    proc_path_unavailable: bool,
    detail: Option<&str>,
) -> String {
    let win_opt = window_id.filter(|w| *w > 0);
    if let Some(d) = detail.map(str::trim).filter(|s| !s.is_empty()) {
        let mut msg = if d.contains(MACOS_TARGET_APP_AX_DISABLED_CODE) {
            d.to_string()
        } else {
            format!("{MACOS_TARGET_APP_AX_DISABLED_CODE}: {d}")
        };
        if let Some(w) = win_opt {
            let needle = format!("windowId={w}");
            if !msg.contains(&needle) {
                msg.push_str(&format!(" ({needle})"));
            }
        }
        return msg;
    }
    let label = if !app.trim().is_empty() {
        app.trim()
    } else {
        app_id.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("target app")
    };
    let win_suffix = win_opt
        .map(|w| format!(", windowId={w}"))
        .unwrap_or_default();
    let cause = if proc_path_unavailable {
        "and its running executable path is unavailable (likely auto-updated on disk while running)"
    } else {
        "(likely app/tccd mismatch after on-disk update or Secure Input active)"
    };
    format!(
        "{MACOS_TARGET_APP_AX_DISABLED_CODE}: Accessibility permission is granted, but target app '{label}' (pid={pid}{win_suffix}) returned kAXErrorAPIDisabled (-25211) {cause}. Restart the app, use browser_* CDP for Chrome/Edge, or use screenshot + coordinate actions."
    )
}

pub(super) fn format_aidesk_cu_server_ax_disabled_error(val: &Value, req_app: Option<&str>) -> String {
    let app = val
        .get("app")
        .and_then(|v| v.as_str())
        .or(req_app)
        .unwrap_or("target app");
    let app_id = val.get("appId").and_then(|v| v.as_str());
    let pid = val.get("pid").and_then(|v| v.as_i64()).unwrap_or(0);
    let win_id = val
        .get("windowId")
        .and_then(|v| v.as_u64())
        .and_then(|v| u32::try_from(v).ok());
    let proc_path_unavailable = val
        .get("procPathUnavailable")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let detail = val.get("detail").and_then(|v| v.as_str());
    format_macos_target_app_ax_disabled(app, app_id, pid, win_id, proc_path_unavailable, detail)
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn classify_macos_ax_api_disabled(
    process_trusted: bool,
    app: &str,
    app_id: Option<&str>,
    pid: i64,
    window_id: Option<u32>,
    proc_path_unavailable: bool,
) -> NativeAxRunError {
    if !process_trusted {
        return NativeAxRunError::Fallback("macos_ax_untrusted".to_string());
    }
    NativeAxRunError::Fatal {
        error: format_macos_target_app_ax_disabled(
            app,
            app_id,
            pid,
            window_id,
            proc_path_unavailable,
            None,
        ),
        timed_out: false,
        cancelled: false,
    }
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn is_cg_window_not_found_error(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("cgwindownotfound")
        || (lower.contains("-10005") && lower.contains("apple event"))
        || (lower.contains("-10005") && lower.contains("window"))
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn payload_has_nonempty_image(payload: &ComputerUseResultPayload) -> bool {
    payload.content.iter().any(|item| {
        item.get("type").and_then(|v| v.as_str()) == Some("image")
            && item
                .get("data")
                .and_then(|v| v.as_str())
                .is_some_and(|d| !d.is_empty())
    })
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn compose_cg_window_not_found_recovery(
    ax_err: &str,
    include_img: bool,
    shot: Option<ComputerUseResultPayload>,
) -> ComputerUseResultPayload {
    if !include_img {
        return ComputerUseResultPayload::failure(ax_err.to_string(), false);
    }
    if let Some(shot_payload) = shot {
        if shot_payload.ok && payload_has_nonempty_image(&shot_payload) {
            let mut content = Vec::with_capacity(1 + shot_payload.content.len());
            content.push(json!({ "type": "text", "text": ax_err }));
            content.extend(shot_payload.content);
            return ComputerUseResultPayload::success(content, shot_payload.truncated);
        }
        if !shot_payload.ok
            && (shot_payload.timed_out
                || matches!(
                    shot_payload.error.as_deref(),
                    Some("authority_revoked") | Some("deadline_exceeded")
                ))
        {
            return shot_payload;
        }
    }
    ComputerUseResultPayload::failure(ax_err.to_string(), false)
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn map_aidesk_screenshot_response(val: &Value) -> Result<ComputerUseResultPayload, (String, bool)> {
    if val.get("ok").and_then(|v| v.as_bool()) == Some(true) {
        let Some(data) = val
            .get("data")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        else {
            return Err(("screenshot_capture_failed".to_string(), false));
        };
        let mime = val
            .get("mimeType")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("image/jpeg");
        return Ok(ComputerUseResultPayload::success(
            vec![json!({
                "type": "image",
                "data": data,
                "mimeType": mime,
            })],
            false,
        ));
    }
    let code = val.get("code").and_then(|v| v.as_str()).unwrap_or("screenshot_capture_failed");
    let timed_out =
        val.get("timedOut").and_then(|v| v.as_bool()) == Some(true) || code == "deadline_exceeded";
    if matches!(code, "unknown_op" | "aidesk_cu_server_op_unsupported") {
        return Err((
            format!(
                "{MACOS_SCREENSHOT_UNSUPPORTED_HELPER_CODE}: installed aiDesk helper does not support native screenshot; upgrade aiDesk helper"
            ),
            false,
        ));
    }
    if timed_out {
        return Err(("deadline_exceeded".to_string(), true));
    }
    if code == "authority_revoked" {
        return Err(("authority_revoked".to_string(), false));
    }
    let detail = val
        .get("detail")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let msg = match detail {
        Some(d) if d.contains(code) => d.to_string(),
        Some(d) => format!("{code}: {d}"),
        None => code.to_string(),
    };
    Err((msg, false))
}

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
pub(super) fn is_macos_disclaimed_ocu_target(binary: &Path) -> bool {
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
pub(super) fn is_macos_disclaimed_browser_target(binary: &Path) -> bool {
    find_trusted_macos_browser_spec(binary).is_some()
}

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
pub(super) fn is_macos_disclaimed_target(binary: &Path) -> bool {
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
pub(super) fn unix_mode_allows_exec(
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
pub(super) fn is_path_executable_by_unix_user_with<FMeta>(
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
pub(super) enum MacosOcuSpawnTarget {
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
pub(super) fn build_macos_disclaimed_spawn_command_spec(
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
pub(super) fn build_macos_ocu_spawn_command_spec(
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
pub(super) fn build_macos_browser_spawn_command_spec(
    target: &MacosOcuSpawnTarget,
    binary: &Path,
    launch_args: &[String],
    trampoline_exe: Option<&Path>,
) -> (PathBuf, Vec<String>) {
    build_macos_disclaimed_spawn_command_spec(target, binary, launch_args, trampoline_exe)
}

#[cfg(target_os = "macos")]
pub(super) fn resolve_accessible_disclaimed_trampoline(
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
pub(super) static DISCLAIMED_CHILD_PID: std::sync::atomic::AtomicI32 =
    std::sync::atomic::AtomicI32::new(0);

#[cfg(target_os = "macos")]
pub(super) extern "C" fn forward_disclaimed_signal(sig: libc::c_int) {
    let pid = DISCLAIMED_CHILD_PID.load(std::sync::atomic::Ordering::Acquire);
    if pid > 0 {
        unsafe {
            libc::kill(pid as libc::pid_t, sig);
        }
    }
}

#[cfg(target_os = "macos")]
pub(super) fn spawn_disclaimed_child_and_wait(verified_binary: &Path, forwarded_args: &[String]) -> i32 {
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

pub(super) static OCU_CLIENT_SEQ: AtomicU64 = AtomicU64::new(1);

pub(super) fn spawn_ocu_stderr_drain<R>(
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

pub(super) struct OcuMcpClient {
    pub(super) client_id: String,
    pub(super) started_at: Instant,
    pub(super) binary: PathBuf,
    pub(super) owner_key: String,
    pub(super) state_dir: Option<PathBuf>,
    #[cfg(target_os = "linux")]
    pub(super) linux_uid: Option<u32>,
    #[cfg(target_os = "linux")]
    pub(super) linux_a11y_bus_epoch: u64,
    pub(super) process: OcuProcessHandle,
    pub(super) stdin: Option<OcuStdin>,
    pub(super) line_rx: mpsc::UnboundedReceiver<String>,
    pub(super) next_id: u64,
    pub(super) reader_task: Option<tokio::task::JoinHandle<()>>,
    pub(super) stderr_task: Option<tokio::task::JoinHandle<()>>,
    pub(super) exit_logged: bool,
}

