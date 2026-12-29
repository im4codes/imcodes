use super::*;

#[cfg(target_os = "macos")]
impl Clone for CfOwned {
    fn clone(&self) -> Self {
        Self(unsafe { macos_cgevent::CFRetain(self.0) })
    }
}

#[cfg(target_os = "macos")]
impl Drop for CfOwned {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                macos_cgevent::CFRelease(self.0);
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub(super) fn cf_string(s: &str) -> Option<CfOwned> {
    unsafe {
        CfOwned::from_retained(macos_cgevent::CFStringCreateWithBytes(
            macos_cgevent::kCFAllocatorDefault,
            s.as_ptr(),
            s.len() as isize,
            macos_cgevent::K_CF_STRING_ENCODING_UTF8,
            0,
        ))
    }
}

#[cfg(target_os = "macos")]
pub(super) struct MacosCgSourceGuard(pub(super) macos_cgevent::CGEventSourceRef);

#[cfg(target_os = "macos")]
impl Drop for MacosCgSourceGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                macos_cgevent::CFRelease(self.0.cast());
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub(super) fn post_macos_unicode_chunk(
    source: macos_cgevent::CGEventSourceRef,
    units: &[u16],
) -> Result<(), String> {
    unsafe {
        let down = macos_cgevent::CGEventCreateKeyboardEvent(source, 0, true);
        let up = macos_cgevent::CGEventCreateKeyboardEvent(source, 0, false);
        if down.is_null() || up.is_null() {
            if !down.is_null() {
                macos_cgevent::CFRelease(down.cast());
            }
            if !up.is_null() {
                macos_cgevent::CFRelease(up.cast());
            }
            return Err("macos_cgevent_create_failed".to_string());
        }
        macos_cgevent::CGEventKeyboardSetUnicodeString(
            down,
            units.len() as macos_cgevent::UniCharCount,
            units.as_ptr(),
        );
        macos_cgevent::CGEventKeyboardSetUnicodeString(
            up,
            units.len() as macos_cgevent::UniCharCount,
            units.as_ptr(),
        );
        macos_cgevent::CGEventSetFlags(down, 0);
        macos_cgevent::CGEventSetFlags(up, 0);
        macos_cgevent::CGEventPost(macos_cgevent::K_CG_HID_EVENT_TAP, down);
        macos_cgevent::CGEventPost(macos_cgevent::K_CG_HID_EVENT_TAP, up);
        macos_cgevent::CFRelease(down.cast());
        macos_cgevent::CFRelease(up.cast());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(super) fn post_macos_keycode(
    source: macos_cgevent::CGEventSourceRef,
    keycode: macos_cgevent::CGKeyCode,
) -> Result<(), String> {
    unsafe {
        let down = macos_cgevent::CGEventCreateKeyboardEvent(source, keycode, true);
        let up = macos_cgevent::CGEventCreateKeyboardEvent(source, keycode, false);
        if down.is_null() || up.is_null() {
            if !down.is_null() {
                macos_cgevent::CFRelease(down.cast());
            }
            if !up.is_null() {
                macos_cgevent::CFRelease(up.cast());
            }
            return Err("macos_cgevent_create_failed".to_string());
        }
        macos_cgevent::CGEventSetFlags(down, 0);
        macos_cgevent::CGEventSetFlags(up, 0);
        macos_cgevent::CGEventPost(macos_cgevent::K_CG_HID_EVENT_TAP, down);
        macos_cgevent::CGEventPost(macos_cgevent::K_CG_HID_EVENT_TAP, up);
        macos_cgevent::CFRelease(down.cast());
        macos_cgevent::CFRelease(up.cast());
    }
    Ok(())
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(super) fn execute_keyboard_segments_cancellable<Fu, Fk>(
    text: &str,
    deadline: Instant,
    cancel_flag: &std::sync::atomic::AtomicBool,
    mut emit_unicode: Fu,
    mut emit_keycode: Fk,
) -> DirectInputOutcome
where
    Fu: FnMut(&[u16]) -> Result<(), String>,
    Fk: FnMut(u16) -> Result<(), String>,
{
    let mut dispatched_any = false;
    let check_stop = |dispatched: bool| -> Option<DirectInputOutcome> {
        if cancel_flag.load(std::sync::atomic::Ordering::Acquire) {
            return Some(DirectInputOutcome::Fatal {
                error: if dispatched {
                    DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string()
                } else {
                    "authority_revoked".to_string()
                },
                timed_out: false,
                cancelled: true,
            });
        }
        if Instant::now() >= deadline {
            return Some(DirectInputOutcome::Fatal {
                error: if dispatched {
                    DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string()
                } else {
                    "deadline_exceeded".to_string()
                },
                timed_out: true,
                cancelled: false,
            });
        }
        None
    };

    for seg in tokenize_keyboard_text_segments(text) {
        match seg {
            KeyboardTextSegment::Text(chunk) => {
                for units in chunk_utf16_for_macos(&chunk, MACOS_CGEVENT_MAX_UNICODE_UNITS) {
                    if units.is_empty() {
                        continue;
                    }
                    if let Some(stop) = check_stop(dispatched_any) {
                        return stop;
                    }
                    if let Err(err) = emit_unicode(&units) {
                        return if dispatched_any {
                            DirectInputOutcome::Fatal {
                                error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                                timed_out: false,
                                cancelled: false,
                            }
                        } else {
                            DirectInputOutcome::Fallback(err)
                        };
                    }
                    dispatched_any = true;
                }
            }
            KeyboardTextSegment::Tab => {
                if let Some(stop) = check_stop(dispatched_any) {
                    return stop;
                }
                if let Err(err) = emit_keycode(48) {
                    return if dispatched_any {
                        DirectInputOutcome::Fatal {
                            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                            timed_out: false,
                            cancelled: false,
                        }
                    } else {
                        DirectInputOutcome::Fallback(err)
                    };
                }
                dispatched_any = true;
            }
            KeyboardTextSegment::Return => {
                if let Some(stop) = check_stop(dispatched_any) {
                    return stop;
                }
                if let Err(err) = emit_keycode(36) {
                    return if dispatched_any {
                        DirectInputOutcome::Fatal {
                            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                            timed_out: false,
                            cancelled: false,
                        }
                    } else {
                        DirectInputOutcome::Fallback(err)
                    };
                }
                dispatched_any = true;
            }
        }
    }
    DirectInputOutcome::Completed
}

#[cfg(target_os = "macos")]
pub(super) fn macos_cgevent_type_text_cancellable(
    text: &str,
    deadline: Instant,
    cancel_flag: &std::sync::atomic::AtomicBool,
) -> DirectInputOutcome {
    if text.is_empty() {
        return DirectInputOutcome::Completed;
    }
    if unsafe { !macos_cgevent::CGPreflightPostEventAccess() || macos_cgevent::AXIsProcessTrusted() == 0 } {
        return DirectInputOutcome::Fallback("macos_post_event_access_denied".to_string());
    }
    let source = MacosCgSourceGuard(unsafe {
        macos_cgevent::CGEventSourceCreate(macos_cgevent::K_CG_EVENT_SOURCE_STATE_PRIVATE)
    });
    execute_keyboard_segments_cancellable(
        text,
        deadline,
        cancel_flag,
        |units| post_macos_unicode_chunk(source.0, units),
        |kc| post_macos_keycode(source.0, kc),
    )
}

#[cfg(target_os = "macos")]
pub(super) unsafe fn cfstring_to_rust(cf_str: macos_cgevent::CFStringRef) -> Option<String> {
    if cf_str.is_null() {
        return None;
    }
    let len = macos_cgevent::CFStringGetLength(cf_str);
    let max_size =
        macos_cgevent::CFStringGetMaximumSizeForEncoding(len, macos_cgevent::K_CF_STRING_ENCODING_UTF8);
    if max_size < 0 || max_size > 16 * 1024 {
        return None;
    }
    let mut buf = vec![0u8; (max_size as usize) + 1];
    if macos_cgevent::CFStringGetCString(
        cf_str,
        buf.as_mut_ptr().cast(),
        buf.len() as isize,
        macos_cgevent::K_CF_STRING_ENCODING_UTF8,
    ) != 0
    {
        let nul = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        String::from_utf8(buf[..nul].to_vec()).ok()
    } else {
        None
    }
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone)]
pub(super) struct MacosWindowDetail {
    pub(super) bounds: WindowBoundsEntry,
    pub(super) window_id: u32,
    pub(super) window_title: Option<String>,
}

#[cfg(target_os = "macos")]
pub(super) fn query_macos_on_screen_window_details() -> Result<Vec<MacosWindowDetail>, String> {
    let arr = unsafe {
        CfOwned::from_retained(macos_cgevent::CGWindowListCopyWindowInfo(
            macos_cgevent::K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY
                | macos_cgevent::K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
            macos_cgevent::K_CG_NULL_WINDOW_ID,
        ))
    }
    .ok_or_else(|| "macos_window_list_unavailable".to_string())?;
    let mut out = Vec::new();
    unsafe {
        let count = macos_cgevent::CFArrayGetCount(arr.as_ptr());
        for idx in 0..count {
            let dict =
                macos_cgevent::CFArrayGetValueAtIndex(arr.as_ptr(), idx) as macos_cgevent::CFDictionaryRef;
            if dict.is_null() {
                continue;
            }
            let layer_ref =
                macos_cgevent::CFDictionaryGetValue(dict, macos_cgevent::kCGWindowLayer.cast())
                    as macos_cgevent::CFNumberRef;
            let mut layer: i64 = -1;
            if layer_ref.is_null()
                || !macos_cgevent::CFNumberGetValue(
                    layer_ref,
                    macos_cgevent::K_CF_NUMBER_SINT64_TYPE,
                    (&mut layer as *mut i64).cast(),
                )
            {
                continue;
            }
            let pid_ref =
                macos_cgevent::CFDictionaryGetValue(dict, macos_cgevent::kCGWindowOwnerPID.cast())
                    as macos_cgevent::CFNumberRef;
            let mut pid: i64 = 0;
            if !pid_ref.is_null() {
                let _ = macos_cgevent::CFNumberGetValue(
                    pid_ref,
                    macos_cgevent::K_CF_NUMBER_SINT64_TYPE,
                    (&mut pid as *mut i64).cast(),
                );
            }
            let wid_ref =
                macos_cgevent::CFDictionaryGetValue(dict, macos_cgevent::kCGWindowNumber.cast())
                    as macos_cgevent::CFNumberRef;
            let mut wid_raw: i64 = 0;
            if !wid_ref.is_null() {
                let _ = macos_cgevent::CFNumberGetValue(
                    wid_ref,
                    macos_cgevent::K_CF_NUMBER_SINT64_TYPE,
                    (&mut wid_raw as *mut i64).cast(),
                );
            }
            let alpha_ref =
                macos_cgevent::CFDictionaryGetValue(dict, macos_cgevent::kCGWindowAlpha.cast())
                    as macos_cgevent::CFNumberRef;
            let mut alpha: f64 = 1.0;
            if !alpha_ref.is_null() {
                let _ = macos_cgevent::CFNumberGetValue(
                    alpha_ref,
                    macos_cgevent::K_CF_NUMBER_FLOAT64_TYPE,
                    (&mut alpha as *mut f64).cast(),
                );
            }
            let owner_ref =
                macos_cgevent::CFDictionaryGetValue(dict, macos_cgevent::kCGWindowOwnerName.cast())
                    as macos_cgevent::CFStringRef;
            let owner_name = cfstring_to_rust(owner_ref).unwrap_or_default();
            let title_ref =
                macos_cgevent::CFDictionaryGetValue(dict, macos_cgevent::kCGWindowName.cast())
                    as macos_cgevent::CFStringRef;
            let window_title = cfstring_to_rust(title_ref)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let bounds_ref =
                macos_cgevent::CFDictionaryGetValue(dict, macos_cgevent::kCGWindowBounds.cast())
                    as macos_cgevent::CFDictionaryRef;
            let mut rect = macos_cgevent::CGRect::default();
            if bounds_ref.is_null()
                || !macos_cgevent::CGRectMakeWithDictionaryRepresentation(bounds_ref, &mut rect)
            {
                continue;
            }
            out.push(MacosWindowDetail {
                bounds: WindowBoundsEntry {
                    layer,
                    pid,
                    owner_name,
                    x: rect.origin.x,
                    y: rect.origin.y,
                    width: rect.size.width,
                    height: rect.size.height,
                    alpha,
                },
                window_id: u32::try_from(wid_raw).unwrap_or(0),
                window_title,
            });
        }
    }
    Ok(out)
}

#[cfg(target_os = "macos")]
pub(super) fn query_macos_on_screen_windows() -> Result<Vec<WindowBoundsEntry>, String> {
    Ok(query_macos_on_screen_window_details()?
        .into_iter()
        .map(|d| d.bounds)
        .collect())
}

#[cfg(target_os = "macos")]
pub(super) fn macos_proc_path(pid: i64) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    let mut buf = vec![0u8; 4096];
    let rc = unsafe { macos_cgevent::proc_pidpath(pid as libc::c_int, buf.as_mut_ptr().cast(), buf.len() as u32) };
    if rc <= 0 {
        return None;
    }
    let len = (rc as usize).min(buf.len());
    String::from_utf8(buf[..len].to_vec()).ok()
}

#[cfg(target_os = "macos")]
pub(super) fn resolve_macos_bundle_id_for_pid(pid: i64) -> Option<String> {
    static BUNDLE_ID_CACHE: OnceLock<std::sync::Mutex<HashMap<(i64, String), Option<String>>>> =
        OnceLock::new();
    let exe_path = macos_proc_path(pid)?;
    let cache = BUNDLE_ID_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(hit) = guard.get(&(pid, exe_path.clone())) {
            return hit.clone();
        }
    }
    let mut app_dir: Option<PathBuf> = None;
    let mut cur = Path::new(&exe_path).parent();
    while let Some(dir) = cur {
        if dir
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|n| n.ends_with(".app"))
        {
            app_dir = Some(dir.to_path_buf());
            break;
        }
        cur = dir.parent();
    }
    let bundle_id = app_dir.and_then(|dir| {
        let dir_str = dir.to_str()?;
        let url = unsafe {
            CfOwned::from_retained(macos_cgevent::CFURLCreateFromFileSystemRepresentation(
                macos_cgevent::kCFAllocatorDefault,
                dir_str.as_ptr(),
                dir_str.len() as isize,
                1,
            ))
        }?;
        let bundle = unsafe {
            CfOwned::from_retained(macos_cgevent::CFBundleCreate(
                macos_cgevent::kCFAllocatorDefault,
                url.as_ptr(),
            ))
        }?;
        unsafe {
            let id_ref = macos_cgevent::CFBundleGetIdentifier(bundle.as_ptr());
            cfstring_to_rust(id_ref)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        }
    });
    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= 128 {
            guard.clear();
        }
        guard.insert((pid, exe_path), bundle_id.clone());
    }
    bundle_id
}

#[cfg(target_os = "macos")]
pub(super) fn macos_frontmost_application_live() -> Option<(i64, String, Option<String>)> {
    use std::ffi::{c_void, CStr};
    type MsgSendObj = unsafe extern "C" fn(*const c_void, *const c_void) -> *const c_void;
    type MsgSendPid = unsafe extern "C" fn(*const c_void, *const c_void) -> libc::pid_t;
    type MsgSendCstr =
        unsafe extern "C" fn(*const c_void, *const c_void) -> *const std::os::raw::c_char;
    unsafe {
        let pool = macos_cgevent::objc_autoreleasePoolPush();
        let res = (|| {
            let ws_cls = macos_cgevent::objc_getClass(c"NSWorkspace".as_ptr());
            if ws_cls.is_null() {
                return None;
            }
            let msg_obj: MsgSendObj = std::mem::transmute(macos_cgevent::objc_msgSend as *const ());
            let msg_pid: MsgSendPid = std::mem::transmute(macos_cgevent::objc_msgSend as *const ());
            let msg_cstr: MsgSendCstr =
                std::mem::transmute(macos_cgevent::objc_msgSend as *const ());

            let sel_shared = macos_cgevent::sel_registerName(c"sharedWorkspace".as_ptr());
            let ws = msg_obj(ws_cls, sel_shared);
            if ws.is_null() {
                return None;
            }
            let sel_front = macos_cgevent::sel_registerName(c"frontmostApplication".as_ptr());
            let app = msg_obj(ws, sel_front);
            if app.is_null() {
                return None;
            }
            let sel_pid = macos_cgevent::sel_registerName(c"processIdentifier".as_ptr());
            let pid = msg_pid(app, sel_pid) as i64;
            if pid <= 0 {
                return None;
            }
            let nsstring_to_rust = |obj: *const c_void| -> Option<String> {
                if obj.is_null() {
                    return None;
                }
                let sel_utf8 = macos_cgevent::sel_registerName(c"UTF8String".as_ptr());
                let ptr = msg_cstr(obj, sel_utf8);
                if ptr.is_null() {
                    return None;
                }
                CStr::from_ptr(ptr)
                    .to_str()
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            };
            let sel_name = macos_cgevent::sel_registerName(c"localizedName".as_ptr());
            let sel_bid = macos_cgevent::sel_registerName(c"bundleIdentifier".as_ptr());
            let bundle_id = nsstring_to_rust(msg_obj(app, sel_bid));
            let name = nsstring_to_rust(msg_obj(app, sel_name)).or_else(|| bundle_id.clone())?;
            Some((pid, name, bundle_id))
        })();
        macos_cgevent::objc_autoreleasePoolPop(pool);
        res
    }
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn is_macos_interactive_app_window_layer(layer: i64) -> bool {
    (0..=19).contains(&layer)
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn macos_bounds_match_focused(a: &WindowBoundsEntry, fx: f64, fy: f64, fw: f64, fh: f64) -> bool {
    (a.x - fx).abs() <= 2.0
        && (a.y - fy).abs() <= 2.0
        && (a.width - fw).abs() <= 2.0
        && (a.height - fh).abs() <= 2.0
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn select_front_macos_window_detail(
    details: &[MacosWindowDetail],
    active_pid: i64,
) -> Option<&MacosWindowDetail> {
    if active_pid <= 0 {
        return None;
    }
    details.iter().find(|d| {
        d.bounds.pid == active_pid
            && is_macos_interactive_app_window_layer(d.bounds.layer)
            && d.bounds.alpha > 0.01
            && d.bounds.width > 0.0
            && d.bounds.height > 0.0
    })
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn correlate_macos_foreground_from_details_with_focus(
    front_app: Option<(i64, String, Option<String>)>,
    details: &[MacosWindowDetail],
    focused_win_hint: Option<(f64, f64, f64, f64, Option<String>)>,
) -> Option<ForegroundContext> {
    let (active_pid, active_name, active_bundle_id) = front_app?;
    if let Some((fx, fy, fw, fh, ref ftitle)) = focused_win_hint {
        if fw > 0.0 && fh > 0.0 {
            let mut fallback_match: Option<&MacosWindowDetail> = None;
            for d in details {
                if d.bounds.pid != active_pid
                    || d.bounds.layer < 0
                    || d.bounds.layer == 20
                    || d.bounds.layer == 24
                    || d.bounds.layer == 25
                    || d.bounds.alpha <= 0.01
                    || d.bounds.width <= 0.0
                    || d.bounds.height <= 0.0
                {
                    continue;
                }
                if !macos_bounds_match_focused(&d.bounds, fx, fy, fw, fh) {
                    continue;
                }
                if let Some(ft) = ftitle.as_deref() {
                    if d.window_title.as_deref() == Some(ft) {
                        fallback_match = Some(d);
                        break;
                    }
                }
                if fallback_match.is_none() {
                    fallback_match = Some(d);
                }
            }
            if let Some(front) = fallback_match {
                let app_name = if front.bounds.owner_name.trim().is_empty() {
                    active_name
                } else {
                    front.bounds.owner_name.trim().to_string()
                };
                return Some(ForegroundContext {
                    app: Some(app_name),
                    app_id: active_bundle_id,
                    window_title: front.window_title.clone().or_else(|| ftitle.clone()),
                    window_id: (front.window_id > 0).then_some(front.window_id),
                    pid: Some(active_pid),
                });
            }
            return Some(ForegroundContext {
                app: Some(active_name),
                app_id: active_bundle_id,
                window_title: ftitle.clone(),
                window_id: None,
                pid: Some(active_pid),
            });
        }
    }
    if let Some(front) = select_front_macos_window_detail(details, active_pid) {
        let app_name = if front.bounds.owner_name.trim().is_empty() {
            active_name
        } else {
            front.bounds.owner_name.trim().to_string()
        };
        return Some(ForegroundContext {
            app: Some(app_name),
            app_id: active_bundle_id,
            window_title: front.window_title.clone(),
            window_id: (front.window_id > 0).then_some(front.window_id),
            pid: Some(active_pid),
        });
    }
    // Active app has NO visible interactive CG window: return real active app identity without
    // window_id/title so callers never confuse a background app's window with foreground.
    Some(ForegroundContext {
        app: Some(active_name),
        app_id: active_bundle_id,
        window_title: None,
        window_id: None,
        pid: Some(active_pid),
    })
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn correlate_macos_foreground_from_details(
    front_app: Option<(i64, String, Option<String>)>,
    details: &[MacosWindowDetail],
) -> Option<ForegroundContext> {
    correlate_macos_foreground_from_details_with_focus(front_app, details, None)
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn merge_macos_native_foreground_title_sample(ctx: &mut ForegroundContext, val: &Value) -> bool {
    if val.get("ok").and_then(|v| v.as_bool()) != Some(true)
        || val.get("found").and_then(|v| v.as_bool()) != Some(true)
    {
        return false;
    }
    let Some(val_pid) = val.get("pid").and_then(|v| v.as_i64()).filter(|&p| p > 0) else {
        return false;
    };
    if ctx.pid != Some(val_pid) {
        return false;
    }
    let val_wid = val
        .get("windowId")
        .and_then(|v| v.as_u64())
        .and_then(|w| u32::try_from(w).ok())
        .filter(|&w| w > 0);
    if ctx.window_id != val_wid {
        return false;
    }
    if let Some(t) = val
        .get("windowTitle")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        ctx.window_title = Some(t.to_string());
    }
    if ctx.app_id.is_none() {
        ctx.app_id = val
            .get("appId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
    }
    true
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn macos_cg_window_selection_is_ambiguous(details: &[MacosWindowDetail], active_pid: i64) -> bool {
    if active_pid <= 0 {
        return false;
    }
    let mut interactive_count = 0usize;
    let mut elevated_count = 0usize;
    let mut non_interactive_count = 0usize;
    let mut first_set = false;
    let mut first_is_normal = false;
    let mut first_is_unique_modal = false;
    let mut first_has_title = false;
    let mut any_normal_has_title = false;

    for d in details {
        if d.bounds.pid != active_pid
            || d.bounds.layer < 0
            || d.bounds.layer == 20
            || d.bounds.layer == 24
            || d.bounds.layer == 25
            || d.bounds.alpha <= 0.01
            || d.bounds.width <= 0.0
            || d.bounds.height <= 0.0
        {
            continue;
        }
        if !is_macos_interactive_app_window_layer(d.bounds.layer) {
            non_interactive_count += 1;
            continue;
        }
        interactive_count += 1;
        let has_title = d
            .window_title
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        if !first_set {
            first_set = true;
            first_is_normal = d.bounds.layer == 0;
            first_is_unique_modal = d.bounds.layer == 8;
            first_has_title = has_title;
        }
        if d.bounds.layer == 0 {
            if has_title {
                any_normal_has_title = true;
            }
        } else {
            elevated_count += 1;
        }
    }

    if interactive_count == 0 && non_interactive_count == 0 {
        return false;
    }
    if non_interactive_count > 0 {
        return true;
    }
    if interactive_count == 1 {
        return false;
    }
    if elevated_count == 0 && first_is_normal && (first_has_title || !any_normal_has_title) {
        return false;
    }
    if elevated_count == 1 && first_is_unique_modal {
        return false;
    }
    true
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn classify_macos_frontmost_preflight(
    app: Option<&str>,
    app_id: Option<&str>,
    blocklist: &[String],
) -> UiTreePreflightOutcome {
    let clean_app = app.map(str::trim).filter(|s| !s.is_empty());
    let clean_id = app_id.map(str::trim).filter(|s| !s.is_empty());
    if clean_app.is_none() && clean_id.is_none() {
        return if blocklist.is_empty() {
            UiTreePreflightOutcome::Allowed { canonical_app: None }
        } else {
            UiTreePreflightOutcome::Unverified("target_identity_unavailable".to_string())
        };
    }
    if let Some(matched) = match_blocked_ui_tree_app(&[clean_app, clean_id], blocklist) {
        return UiTreePreflightOutcome::Blocked(matched);
    }
    UiTreePreflightOutcome::Allowed {
        canonical_app: clean_id.or(clean_app).map(str::to_string),
    }
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn ensure_macos_canonical_target_for_blocklist(
    canonical: Option<String>,
    blocklist: &[String],
) -> Result<Option<String>, (String, bool)> {
    if !blocklist.is_empty()
        && canonical
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_none()
    {
        return Err((
            format!("{UI_TREE_TARGET_UNVERIFIED_ERROR_PREFIX}:target_identity_unavailable"),
            false,
        ));
    }
    Ok(canonical)
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn resolve_macos_ui_tree_target_from_snapshot(
    req_app: Option<&str>,
    front_app: Option<(i64, String, Option<String>)>,
    details: &[MacosWindowDetail],
    resolve_bundle_id_for_pid: impl Fn(i64) -> Option<String>,
    blocklist: &[String],
) -> Result<Option<String>, String> {
    if let Some(target) = req_app.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(matched) = match_blocked_ui_tree_app(&[Some(target)], blocklist) {
            return Err(matched);
        }
        let mut resolved_bundle: Option<String> = None;
        let mut matched_any = false;
        let mut ambiguous_bundle = false;
        for d in details {
            if is_macos_interactive_app_window_layer(d.bounds.layer)
                && d.bounds.width > 0.0
                && d.bounds.height > 0.0
                && d.bounds.pid > 0
                && app_name_matches_owner(&d.bounds.owner_name, target)
            {
                matched_any = true;
                let bid = resolve_bundle_id_for_pid(d.bounds.pid);
                if let Some(matched) = match_blocked_ui_tree_app(
                    &[Some(d.bounds.owner_name.as_str()), bid.as_deref()],
                    blocklist,
                ) {
                    return Err(matched);
                }
                if let Some(b) = bid {
                    match resolved_bundle.as_deref() {
                        None => resolved_bundle = Some(b),
                        Some(existing) if existing.eq_ignore_ascii_case(&b) => {}
                        Some(_) => ambiguous_bundle = true,
                    }
                }
            }
        }
        if !ambiguous_bundle && matched_any {
            if let Some(b) = resolved_bundle {
                return Ok(Some(b));
            }
        }
        return Ok(Some(target.to_string()));
    }
    let Some((fpid, fname, fbid)) = front_app else {
        return Ok(None);
    };
    let bundle_id = fbid.or_else(|| resolve_bundle_id_for_pid(fpid));
    if let Some(matched) =
        match_blocked_ui_tree_app(&[Some(fname.as_str()), bundle_id.as_deref()], blocklist)
    {
        return Err(matched);
    }
    Ok(bundle_id.or(Some(fname)))
}

#[cfg(any(target_os = "macos", test))]
pub(super) async fn resolve_macos_cgwindow_foreground_with_ax_fallback<F>(
    front_app: Option<(i64, String, Option<String>)>,
    details: Vec<MacosWindowDetail>,
    ui_tree_blocklist: &[String],
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
    probe_ax_focus: F,
) -> Result<Option<ForegroundContext>, (String, bool)>
where
    F: FnOnce(i64, Instant, &Arc<std::sync::atomic::AtomicBool>) -> Option<(f64, f64, f64, f64, Option<String>)>
        + Send
        + 'static,
{
    if cancel_rx.has_changed().unwrap_or(false) {
        return Err(("authority_revoked".to_string(), false));
    }
    if remaining_until(deadline).is_zero() {
        return Err(("deadline_exceeded".to_string(), true));
    }
    let Some((active_pid, active_name, active_bundle_id)) = front_app else {
        return Ok(None);
    };
    let blocked_front = match_blocked_ui_tree_app(
        &[Some(active_name.as_str()), active_bundle_id.as_deref()],
        ui_tree_blocklist,
    )
    .is_some();
    if blocked_front || !macos_cg_window_selection_is_ambiguous(&details, active_pid) {
        return Ok(correlate_macos_foreground_from_details(
            Some((active_pid, active_name, active_bundle_id)),
            &details,
        ));
    }
    let cancel_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let task_cancel = Arc::clone(&cancel_flag);
    let mut handle = tokio::task::spawn_blocking(move || probe_ax_focus(active_pid, deadline, &task_cancel));
    let focused_hint = tokio::select! {
        _ = wait_cancel_changed(cancel_rx) => {
            cancel_flag.store(true, std::sync::atomic::Ordering::Release);
            return Err(("authority_revoked".to_string(), false));
        }
        _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
            cancel_flag.store(true, std::sync::atomic::Ordering::Release);
            return Err(("deadline_exceeded".to_string(), true));
        }
        res = &mut handle => match res {
            Ok(hint) => {
                if cancel_flag.load(std::sync::atomic::Ordering::Acquire) || cancel_rx.has_changed().unwrap_or(false) {
                    return Err(("authority_revoked".to_string(), false));
                }
                if Instant::now() >= deadline {
                    return Err(("deadline_exceeded".to_string(), true));
                }
                hint
            }
            Err(_) => None,
        }
    };
    Ok(correlate_macos_foreground_from_details_with_focus(
        Some((active_pid, active_name, active_bundle_id)),
        &details,
        focused_hint,
    ))
}

#[cfg(target_os = "macos")]
pub(super) fn probe_macos_focused_window_hint_live(
    pid: i64,
    deadline: Instant,
    cancel_flag: &std::sync::atomic::AtomicBool,
) -> Option<(f64, f64, f64, f64, Option<String>)> {
    if pid <= 0 || unsafe { macos_cgevent::AXIsProcessTrusted() == 0 } {
        return None;
    }
    if cancel_flag.load(std::sync::atomic::Ordering::Acquire) || Instant::now() >= deadline {
        return None;
    }
    unsafe {
        let app_ax = CfOwned::from_retained(macos_cgevent::AXUIElementCreateApplication(
            pid as libc::pid_t,
        ))?;
        let rem_secs = remaining_until(deadline).as_secs_f32().clamp(0.01, 0.05);
        macos_cgevent::AXUIElementSetMessagingTimeout(app_ax.as_ptr(), rem_secs);
        let focused_win = ax_copy_attr_owned(app_ax.as_ptr(), "AXFocusedWindow")?;
        if cancel_flag.load(std::sync::atomic::Ordering::Acquire) || Instant::now() >= deadline {
            return None;
        }
        let rem_secs2 = remaining_until(deadline).as_secs_f32().clamp(0.01, 0.05);
        macos_cgevent::AXUIElementSetMessagingTimeout(focused_win.as_ptr(), rem_secs2);
        let k_pos = cf_string("AXPosition")?;
        let k_size = cf_string("AXSize")?;
        let k_title = cf_string("AXTitle")?;
        let ptrs = [k_pos.as_ptr(), k_size.as_ptr(), k_title.as_ptr()];
        let attrs_arr = CfOwned::from_retained(macos_cgevent::CFArrayCreate(
            macos_cgevent::kCFAllocatorDefault,
            ptrs.as_ptr(),
            ptrs.len() as isize,
            &macos_cgevent::kCFTypeArrayCallBacks as *const _ as *const std::ffi::c_void,
        ))?;
        let mut raw_vals: macos_cgevent::CFArrayRef = std::ptr::null();
        let rc = macos_cgevent::AXUIElementCopyMultipleAttributeValues(
            focused_win.as_ptr(),
            attrs_arr.as_ptr(),
            0,
            &mut raw_vals,
        );
        let vals = CfOwned::from_retained(raw_vals)?;
        if cancel_flag.load(std::sync::atomic::Ordering::Acquire) || Instant::now() >= deadline {
            return None;
        }
        if rc != macos_cgevent::K_AX_ERROR_SUCCESS {
            return None;
        }
        let cnt = macos_cgevent::CFArrayGetCount(vals.as_ptr());
        if cnt < 2 {
            return None;
        }
        let p_pos = macos_cgevent::CFArrayGetValueAtIndex(vals.as_ptr(), 0);
        let p_size = macos_cgevent::CFArrayGetValueAtIndex(vals.as_ptr(), 1);
        let p_title = if cnt >= 3 {
            macos_cgevent::CFArrayGetValueAtIndex(vals.as_ptr(), 2)
        } else {
            std::ptr::null()
        };
        let (x, y, w, h) = ax_extract_frame(p_pos, p_size)?;
        if w <= 0.0 || h <= 0.0 {
            return None;
        }
        let title = cf_extract_string(p_title, 160);
        Some((x, y, w, h, title))
    }
}

#[cfg(target_os = "macos")]
pub(super) async fn probe_macos_cgwindow_foreground_live_async(
    ui_tree_blocklist: &[String],
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<Option<ForegroundContext>, (String, bool)> {
    let front_app = macos_frontmost_application_live();
    let details = query_macos_on_screen_window_details().unwrap_or_default();
    let mut ctx = resolve_macos_cgwindow_foreground_with_ax_fallback(
        front_app,
        details,
        ui_tree_blocklist,
        deadline,
        cancel_rx,
        |pid, dl, cf| probe_macos_focused_window_hint_live(pid, dl, cf),
    )
    .await?;
    if let Some(ref mut c) = ctx {
        if c.app_id.is_none() {
            c.app_id = c.pid.and_then(resolve_macos_bundle_id_for_pid);
        }
    }
    Ok(ctx)
}

#[cfg(target_os = "macos")]
pub(super) fn format_macos_cgwindow_list_apps_live() -> Option<String> {
    let front_app = macos_frontmost_application_live();
    let front_pid = front_app.as_ref().map(|(pid, _, _)| *pid).unwrap_or(0);
    let details = query_macos_on_screen_window_details().ok()?;
    let mut lines = Vec::new();
    let mut seen_pids = HashSet::new();
    let mut has_front_win = false;
    for d in details {
        if !is_macos_interactive_app_window_layer(d.bounds.layer)
            || d.bounds.alpha <= 0.01
            || d.bounds.width <= 0.0
            || d.bounds.height <= 0.0
        {
            continue;
        }
        let owner = d.bounds.owner_name.trim();
        if owner.is_empty() {
            continue;
        }
        if d.bounds.pid > 0 && !seen_pids.insert(d.bounds.pid) {
            continue;
        }
        let bid = resolve_macos_bundle_id_for_pid(d.bounds.pid);
        let mut meta = Vec::new();
        let is_front = front_pid > 0 && d.bounds.pid == front_pid;
        if is_front {
            has_front_win = true;
            meta.push("frontmost".to_string());
        } else {
            meta.push("running".to_string());
        }
        if d.bounds.pid > 0 {
            meta.push(format!("pid={}", d.bounds.pid));
        }
        if d.window_id > 0 {
            meta.push(format!("wid={}", d.window_id));
        }
        if let Some(title) = d.window_title.as_deref() {
            let clean = title.replace(['\r', '\n'], " ");
            meta.push(format!("window={clean}"));
        }
        let left = match bid {
            Some(b) => format!("{owner} \u{2014} {b}"),
            None => owner.to_string(),
        };
        let entry = format!("{left} ({})", meta.join(", "));
        if is_front {
            lines.insert(0, entry);
        } else {
            lines.push(entry);
        }
    }
    if !has_front_win {
        if let Some((fpid, fname, fbid)) = front_app {
            let left = match fbid {
                Some(b) => format!("{fname} \u{2014} {b}"),
                None => fname,
            };
            lines.insert(0, format!("{left} (frontmost, pid={fpid})"));
        }
    }
    if lines.is_empty() {
        None
    } else {
        Some(lines.join("\n"))
    }
}

pub(super) static NEXT_NATIVE_HELPER_INSTANCE_ID: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(1);

pub(super) fn alloc_native_helper_instance_id() -> u64 {
    NEXT_NATIVE_HELPER_INSTANCE_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

#[cfg(target_os = "macos")]
pub(super) struct CachedMacosAxElement {
    pub(super) el: CfOwned,
}

pub(super) enum ElementTreeSnapshot {
    #[cfg(target_os = "macos")]
    MacosInProcess {
        pid: i64,
        proc_path: Option<String>,
        start_time: Option<(u64, i64)>,
        generation: u64,
        elements: Vec<CachedMacosAxElement>,
    },
    #[cfg(target_os = "macos")]
    AideskServer {
        pid: i64,
        generation: u64,
        len: usize,
    },
    #[cfg(windows)]
    WindowsUia {
        pid: u32,
        generation: u64,
        len: usize,
    },
    #[cfg(test)]
    TestNative {
        pid: i64,
        generation: u64,
        len: usize,
    },
    OcuMcp,
}

pub(super) struct StoredElementSnapshot {
    pub(super) owner_key: String,
    pub(super) display_name: Option<String>,
    pub(super) bundle_id: Option<String>,
    pub(super) req_app_norm: Option<String>,
    pub(super) helper_instance_id: u64,
    pub(super) kind: ElementTreeSnapshot,
}

pub(super) const MAX_STORED_ELEMENT_SNAPSHOTS: usize = 64;

#[derive(Clone)]
pub(super) enum LatestIndexedTreeSource {
    Native(String),
    OcuMcp,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) enum AppIdentityKey {
    Bundle(String),
    DisplayName(String),
}

#[derive(Default)]
pub(super) struct NativeElementSnapshotStore {
    pub(super) next_generation: u64,
    pub(super) next_snapshot_seq: u64,
    pub(super) by_id: HashMap<String, StoredElementSnapshot>,
    pub(super) id_order: VecDeque<String>,
    pub(super) latest_tree_source: HashMap<(String, AppIdentityKey), LatestIndexedTreeSource>,
    pub(super) last_owner_source: HashMap<String, LatestIndexedTreeSource>,
    pub(super) display_to_bundles: HashMap<(String, String), HashSet<String>>,
}

#[cfg(all(target_os = "macos", not(test)))]
#[derive(Default)]
pub(super) struct LiveAppAliasResolution {
    pub(super) unique_display_name: Option<String>,
    pub(super) unique_bundle_id: Option<String>,
}

#[cfg(all(target_os = "macos", not(test)))]
pub(super) fn macos_resolve_app_aliases_live(app_or_bid: &str) -> LiveAppAliasResolution {
    use std::ffi::{c_void, CStr};
    let target = app_or_bid.trim();
    if target.is_empty() {
        return LiveAppAliasResolution::default();
    }
    type MsgSendObj = unsafe extern "C" fn(*const c_void, *const c_void) -> *const c_void;
    type MsgSendUsize = unsafe extern "C" fn(*const c_void, *const c_void) -> usize;
    type MsgSendAt = unsafe extern "C" fn(*const c_void, *const c_void, usize) -> *const c_void;
    type MsgSendCstr =
        unsafe extern "C" fn(*const c_void, *const c_void) -> *const std::os::raw::c_char;
    let mut name_for_matched_bid: Option<String> = None;
    let mut matched_bids_for_target: Vec<String> = Vec::new();
    let mut matched_names: Vec<String> = Vec::new();
    let mut all_running: Vec<(Option<String>, Option<String>)> = Vec::new();
    unsafe {
        let pool = macos_cgevent::objc_autoreleasePoolPush();
        let ws_cls = macos_cgevent::objc_getClass(c"NSWorkspace".as_ptr());
        if !ws_cls.is_null() {
            let msg_obj: MsgSendObj = std::mem::transmute(macos_cgevent::objc_msgSend as *const ());
            let msg_usize: MsgSendUsize =
                std::mem::transmute(macos_cgevent::objc_msgSend as *const ());
            let msg_at: MsgSendAt = std::mem::transmute(macos_cgevent::objc_msgSend as *const ());
            let msg_cstr: MsgSendCstr =
                std::mem::transmute(macos_cgevent::objc_msgSend as *const ());
            let nsstring_to_rust = |obj: *const c_void| -> Option<String> {
                if obj.is_null() {
                    return None;
                }
                let sel_utf8 = macos_cgevent::sel_registerName(c"UTF8String".as_ptr());
                let ptr = msg_cstr(obj, sel_utf8);
                if ptr.is_null() {
                    return None;
                }
                CStr::from_ptr(ptr)
                    .to_str()
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            };
            let sel_shared = macos_cgevent::sel_registerName(c"sharedWorkspace".as_ptr());
            let ws = msg_obj(ws_cls, sel_shared);
            if !ws.is_null() {
                let sel_running = macos_cgevent::sel_registerName(c"runningApplications".as_ptr());
                let apps = msg_obj(ws, sel_running);
                if !apps.is_null() {
                    let sel_count = macos_cgevent::sel_registerName(c"count".as_ptr());
                    let sel_obj_at = macos_cgevent::sel_registerName(c"objectAtIndex:".as_ptr());
                    let sel_name = macos_cgevent::sel_registerName(c"localizedName".as_ptr());
                    let sel_bid = macos_cgevent::sel_registerName(c"bundleIdentifier".as_ptr());
                    let count = msg_usize(apps, sel_count);
                    let target_stripped = strip_app_suffix_ascii_ci(target);
                    for i in 0..count {
                        let app = msg_at(apps, sel_obj_at, i);
                        if app.is_null() {
                            continue;
                        }
                        let name = nsstring_to_rust(msg_obj(app, sel_name));
                        let bid = nsstring_to_rust(msg_obj(app, sel_bid));
                        all_running.push((name.clone(), bid.clone()));
                        if bid.as_deref().is_some_and(|b| b.eq_ignore_ascii_case(target)) {
                            if let Some(b) = bid {
                                if !matched_bids_for_target.iter().any(|x| x.eq_ignore_ascii_case(&b)) {
                                    matched_bids_for_target.push(b);
                                }
                            }
                            if let Some(n) = name {
                                name_for_matched_bid = Some(n);
                            }
                        } else if name.as_deref().is_some_and(|n| {
                            n.eq_ignore_ascii_case(target)
                                || n.eq_ignore_ascii_case(target_stripped)
                        }) {
                            if let Some(n) = name {
                                if !matched_names.iter().any(|x| x.eq_ignore_ascii_case(&n)) {
                                    matched_names.push(n);
                                }
                            }
                            if let Some(b) = bid {
                                if !matched_bids_for_target.iter().any(|x| x.eq_ignore_ascii_case(&b)) {
                                    matched_bids_for_target.push(b);
                                }
                            }
                        }
                    }
                }
            }
        }
        macos_cgevent::objc_autoreleasePoolPop(pool);
    }
    let unique_bundle_id = if matched_bids_for_target.len() == 1 {
        matched_bids_for_target.into_iter().next()
    } else {
        None
    };
    let unique_display_name = if let Some(n) = name_for_matched_bid {
        // Only treat the display name as unique if no distinct running bundle ID shares it.
        let mut distinct_bids: HashSet<String> = HashSet::new();
        for (rn, rb) in &all_running {
            if rn.as_deref().is_some_and(|x| x.eq_ignore_ascii_case(&n)) {
                if let Some(b) = rb {
                    distinct_bids.insert(b.to_ascii_lowercase());
                }
            }
        }
        if distinct_bids.len() <= 1 {
            Some(n)
        } else {
            None
        }
    } else if matched_names.len() == 1 {
        Some(matched_names.into_iter().next().unwrap())
    } else {
        None
    };
    LiveAppAliasResolution {
        unique_display_name,
        unique_bundle_id,
    }
}

