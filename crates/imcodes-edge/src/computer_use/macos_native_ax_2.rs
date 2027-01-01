#[cfg_attr(not(target_os = "macos"), allow(unused_imports))]
use super::*;

#[cfg(target_os = "macos")]
pub(super) fn macos_native_ax_tree_blocking(
    req_app: Option<&str>,
    ui_tree_blocklist: &[String],
    max_nodes: usize,
    max_depth: usize,
    deadline: Instant,
    cancel_flag: &std::sync::atomic::AtomicBool,
) -> Result<NativeAxTreeCapture, NativeAxRunError> {
    if unsafe { macos_cgevent::AXIsProcessTrusted() == 0 } {
        return Err(NativeAxRunError::Fallback("macos_ax_untrusted".to_string()));
    }
    if cancel_flag.load(std::sync::atomic::Ordering::Acquire) {
        return Err(NativeAxRunError::Fatal {
            error: "authority_revoked".to_string(),
            timed_out: false,
            cancelled: true,
        });
    }
    if Instant::now() >= deadline {
        return Err(NativeAxRunError::Fatal {
            error: "deadline_exceeded".to_string(),
            timed_out: true,
            cancelled: false,
        });
    }

    let front_app = macos_frontmost_application_live();
    let details = query_macos_on_screen_window_details().map_err(NativeAxRunError::Fallback)?;
    let (resolved_app, pid, win_title_fallback) = match req_app.map(str::trim).filter(|s| !s.is_empty()) {
        None => {
            let (fpid, fname, _) =
                front_app.ok_or_else(|| NativeAxRunError::Fallback("window_not_found".to_string()))?;
            let front_title = select_front_macos_window_detail(&details, fpid)
                .and_then(|d| d.window_title.clone());
            (fname, fpid, front_title)
        }
        Some(target) => {
            if let Some(win) = details.iter().find(|d| {
                is_macos_interactive_app_window_layer(d.bounds.layer)
                    && d.bounds.width > 0.0
                    && d.bounds.height > 0.0
                    && d.bounds.pid > 0
                    && app_name_matches_owner(&d.bounds.owner_name, target)
            }) {
                (win.bounds.owner_name.trim().to_string(), win.bounds.pid, win.window_title.clone())
            } else if target.contains('.') {
                let Some(bpid) = resolve_macos_bundle_pid(target) else {
                    return Err(NativeAxRunError::Fallback("window_not_found".to_string()));
                };
                let title = details
                    .iter()
                    .find(|d| d.bounds.pid == bpid && d.window_title.is_some())
                    .and_then(|d| d.window_title.clone());
                let name = details
                    .iter()
                    .find(|d| d.bounds.pid == bpid && !d.bounds.owner_name.trim().is_empty())
                    .map(|d| d.bounds.owner_name.trim().to_string())
                    .unwrap_or_else(|| target.to_string());
                (name, bpid, title)
            } else {
                return Err(NativeAxRunError::Fallback("window_not_found".to_string()));
            }
        }
    };
    if pid <= 0 {
        return Err(NativeAxRunError::Fallback("window_not_found".to_string()));
    }
    let app_id = resolve_macos_bundle_id_for_pid(pid);
    if let Some(matched) = match_blocked_ui_tree_app(
        &[req_app, Some(resolved_app.as_str()), app_id.as_deref()],
        ui_tree_blocklist,
    ) {
        return Err(NativeAxRunError::Fatal {
            error: format_ui_tree_app_blocked_error(&matched),
            timed_out: false,
            cancelled: false,
        });
    }
    let proc_path = macos_proc_path(pid);
    let start_time = macos_process_start_time(pid);

    let app_ax = unsafe {
        CfOwned::from_retained(macos_cgevent::AXUIElementCreateApplication(pid as libc::pid_t))
    }
    .ok_or_else(|| NativeAxRunError::Fallback("ax_app_create_failed".to_string()))?;

    ax_check_budget(deadline, cancel_flag)?;
    let mut app_vals_err: i32 = macos_cgevent::K_AX_ERROR_SUCCESS;
    let (focused_win, focused_el, main_win, all_windows, app_menu_bar, app_extras_menu_bar, app_children) = unsafe {
        ax_set_remaining_timeout(app_ax.as_ptr(), deadline);
        let k_fw = cf_string("AXFocusedWindow");
        let k_fe = cf_string("AXFocusedUIElement");
        let k_mw = cf_string("AXMainWindow");
        let k_ws = cf_string("AXWindows");
        let k_mb = cf_string("AXMenuBar");
        let k_emb = cf_string("AXExtrasMenuBar");
        let k_ch = cf_string("AXChildren");
        let mut fw_out: Option<CfOwned> = None;
        let mut fe_out: Option<CfOwned> = None;
        let mut mw_out: Option<CfOwned> = None;
        let mut ws_out: Option<CfOwned> = None;
        let mut mb_out: Option<CfOwned> = None;
        let mut emb_out: Option<CfOwned> = None;
        let mut ch_out: Option<CfOwned> = None;
        if let (Some(k_fw), Some(k_fe), Some(k_mw), Some(k_ws), Some(k_mb), Some(k_emb), Some(k_ch)) =
            (k_fw, k_fe, k_mw, k_ws, k_mb, k_emb, k_ch)
        {
            let ptrs = [
                k_fw.as_ptr(),
                k_fe.as_ptr(),
                k_mw.as_ptr(),
                k_ws.as_ptr(),
                k_mb.as_ptr(),
                k_emb.as_ptr(),
                k_ch.as_ptr(),
            ];
            if let Some(app_attrs_arr) = CfOwned::from_retained(macos_cgevent::CFArrayCreate(
                macos_cgevent::kCFAllocatorDefault,
                ptrs.as_ptr(),
                ptrs.len() as isize,
                &macos_cgevent::kCFTypeArrayCallBacks as *const _ as *const std::ffi::c_void,
            )) {
                let mut raw_vals: macos_cgevent::CFArrayRef = std::ptr::null();
                let rc = macos_cgevent::AXUIElementCopyMultipleAttributeValues(
                    app_ax.as_ptr(),
                    app_attrs_arr.as_ptr(),
                    0,
                    &mut raw_vals,
                );
                app_vals_err = rc;
                if let Some(vals) = CfOwned::from_retained(raw_vals) {
                    if rc == macos_cgevent::K_AX_ERROR_SUCCESS {
                        let cnt = macos_cgevent::CFArrayGetCount(vals.as_ptr());
                        let valid_el = |idx: isize| -> Option<CfOwned> {
                            if idx >= cnt {
                                return None;
                            }
                            let p = macos_cgevent::CFArrayGetValueAtIndex(vals.as_ptr(), idx);
                            if p.is_null() {
                                return None;
                            }
                            if macos_cgevent::CFGetTypeID(p) == macos_cgevent::AXValueGetTypeID()
                                && macos_cgevent::AXValueGetType(p)
                                    == macos_cgevent::K_AX_VALUE_AX_ERROR_TYPE
                            {
                                return None;
                            }
                            CfOwned::from_borrowed(p)
                        };
                        fw_out = valid_el(0);
                        fe_out = valid_el(1);
                        mw_out = valid_el(2);
                        ws_out = valid_el(3);
                        mb_out = valid_el(4);
                        emb_out = valid_el(5);
                        ch_out = valid_el(6);
                    }
                }
            }
        }
        (fw_out, fe_out, mw_out, ws_out, mb_out, emb_out, ch_out)
    };
    ax_check_budget(deadline, cancel_flag)?;
    if app_vals_err == macos_cgevent::K_AX_ERROR_API_DISABLED {
        let trusted = unsafe { macos_cgevent::AXIsProcessTrusted() != 0 };
        let win_id = macos_largest_visible_window_id(&details, pid);
        return Err(classify_macos_ax_api_disabled(
            trusted,
            &resolved_app,
            app_id.as_deref(),
            pid,
            win_id,
            proc_path.is_none(),
        ));
    }

    let mut candidates: Vec<(CfOwned, bool, AxWindowPriorityTier)> = Vec::new();
    let push_candidate = |list: &mut Vec<(CfOwned, bool, AxWindowPriorityTier)>,
                          item: CfOwned,
                          from_sheets: bool,
                          base_tier: AxWindowPriorityTier| {
        if let Some(existing) = list.iter_mut().find(|(el, _, _)| unsafe {
            macos_cgevent::CFEqual(el.as_ptr(), item.as_ptr()) != 0
        }) {
            if from_sheets {
                existing.1 = true;
            }
            if base_tier < existing.2 {
                existing.2 = base_tier;
            }
        } else {
            list.push((item, from_sheets, base_tier));
        }
    };
    let append_sheets = |list: &mut Vec<(CfOwned, bool, AxWindowPriorityTier)>,
                             win: &CfOwned| {
        if Instant::now() >= deadline {
            return;
        }
        unsafe { ax_set_remaining_timeout(win.as_ptr(), deadline); }
        let sheets = unsafe { ax_copy_attr_owned(win.as_ptr(), "AXSheets") };
        if let Some(arr) = sheets {
            unsafe {
                if macos_cgevent::CFGetTypeID(arr.as_ptr()) == macos_cgevent::CFArrayGetTypeID() {
                    let count = macos_cgevent::CFArrayGetCount(arr.as_ptr());
                    for i in 0..count {
                        let elem = macos_cgevent::CFArrayGetValueAtIndex(arr.as_ptr(), i);
                        if let Some(owned) = CfOwned::from_borrowed(elem) {
                            push_candidate(list, owned, true, AxWindowPriorityTier::ModalOrSheet);
                        }
                    }
                }
            }
        }
    };

    if let Some(w) = focused_win {
        append_sheets(&mut candidates, &w);
        push_candidate(&mut candidates, w, false, AxWindowPriorityTier::Focused);
    }
    if let Some(w) = main_win {
        append_sheets(&mut candidates, &w);
        push_candidate(&mut candidates, w, false, AxWindowPriorityTier::Main);
    }
    if let Some(wins) = all_windows {
        unsafe {
            if macos_cgevent::CFGetTypeID(wins.as_ptr()) == macos_cgevent::CFArrayGetTypeID() {
                let count = macos_cgevent::CFArrayGetCount(wins.as_ptr());
                for i in 0..count {
                    let elem = macos_cgevent::CFArrayGetValueAtIndex(wins.as_ptr(), i);
                    if let Some(owned) = CfOwned::from_borrowed(elem) {
                        append_sheets(&mut candidates, &owned);
                        push_candidate(&mut candidates, owned, false, AxWindowPriorityTier::Other);
                    }
                }
            }
        }
    }
    // Also inspect a bounded slice of direct AXApplication children so app-level
    // dialogs/sheets exposed outside AXWindows are discovered even when normal windows exist.
    if let Some(children) = app_children {
        unsafe {
            if macos_cgevent::CFGetTypeID(children.as_ptr()) == macos_cgevent::CFArrayGetTypeID() {
                let count = macos_cgevent::CFArrayGetCount(children.as_ptr()).min(32);
                for i in 0..count {
                    if Instant::now() >= deadline {
                        break;
                    }
                    let elem = macos_cgevent::CFArrayGetValueAtIndex(children.as_ptr(), i);
                    let Some(owned) = CfOwned::from_borrowed(elem) else {
                        continue;
                    };
                    if candidates.iter().any(|(existing, _, _)| {
                        macos_cgevent::CFEqual(existing.as_ptr(), owned.as_ptr()) != 0
                    }) {
                        continue;
                    }
                    ax_set_remaining_timeout(owned.as_ptr(), deadline);
                    let role_obj = ax_copy_attr_owned(owned.as_ptr(), "AXRole");
                    let role_str = role_obj
                        .as_ref()
                        .and_then(|p| cf_extract_string(p.as_ptr(), 64));
                    let Some(role) = role_str.as_deref() else {
                        continue;
                    };
                    if is_deferred_ax_menu_bar_role(role) {
                        continue;
                    }
                    if is_app_level_window_role(role) {
                        append_sheets(&mut candidates, &owned);
                        let is_modal_role = is_modal_ax_window_role(role);
                        push_candidate(
                            &mut candidates,
                            owned,
                            is_modal_role,
                            AxWindowPriorityTier::Other,
                        );
                    }
                }
            }
        }
    }
    ax_check_budget(deadline, cancel_flag)?;

    let mut metas: Vec<AxWindowPriorityMeta> = Vec::with_capacity(candidates.len());
    for (win, from_sheets, base_tier) in &candidates {
        let (is_modal, subrole, role) = if *from_sheets {
            (true, None, None)
        } else {
            ax_check_budget(deadline, cancel_flag)?;
            unsafe {
                ax_set_remaining_timeout(win.as_ptr(), deadline);
                let modal_ptr = ax_copy_attr_owned(win.as_ptr(), "AXModal");
                let modal = modal_ptr.as_ref().is_some_and(|p| {
                    macos_cgevent::CFGetTypeID(p.as_ptr()) == macos_cgevent::CFBooleanGetTypeID()
                        && macos_cgevent::CFBooleanGetValue(p.as_ptr()) != 0
                });
                let sr_ptr = ax_copy_attr_owned(win.as_ptr(), "AXSubrole");
                let sr = sr_ptr
                    .as_ref()
                    .and_then(|p| cf_extract_string(p.as_ptr(), 64));
                let role_ptr = ax_copy_attr_owned(win.as_ptr(), "AXRole");
                let role = role_ptr
                    .as_ref()
                    .and_then(|p| cf_extract_string(p.as_ptr(), 64));
                (modal, sr, role)
            }
        };
        metas.push(AxWindowPriorityMeta {
            from_sheets: *from_sheets,
            is_modal,
            subrole,
            role,
            base_tier: *base_tier,
        });
    }
    let ordered_indices = prioritize_ax_window_indices(&metas);
    let mut roots: Vec<CfOwned> = ordered_indices
        .into_iter()
        .map(|i| candidates[i].0.clone())
        .collect();
    if roots.is_empty() {
        roots.push(app_ax.clone());
    }

    const AX_ATTRS: [&str; 10] = [
        "AXRole",
        "AXTitle",
        "AXDescription",
        "AXValue",
        "AXIdentifier",
        "AXEnabled",
        "AXPosition",
        "AXSize",
        "AXChildren",
        "AXExpanded",
    ];
    let attr_strings: Vec<CfOwned> = AX_ATTRS
        .iter()
        .filter_map(|name| cf_string(name))
        .collect();
    if attr_strings.len() != AX_ATTRS.len() {
        return Err(NativeAxRunError::Fallback("cf_attr_alloc_failed".to_string()));
    }
    let attr_ptrs: Vec<*const std::ffi::c_void> = attr_strings.iter().map(|s| s.as_ptr()).collect();
    let attrs_array = unsafe {
        CfOwned::from_retained(macos_cgevent::CFArrayCreate(
            macos_cgevent::kCFAllocatorDefault,
            attr_ptrs.as_ptr(),
            attr_ptrs.len() as isize,
            &macos_cgevent::kCFTypeArrayCallBacks as *const _ as *const std::ffi::c_void,
        ))
    }
    .ok_or_else(|| NativeAxRunError::Fallback("cf_array_alloc_failed".to_string()))?;

    let visited: std::cell::RefCell<HashMap<usize, Vec<CfOwned>>> =
        std::cell::RefCell::new(HashMap::new());
    let mark_visited = |el: &CfOwned| -> bool {
        let h = unsafe { macos_cgevent::CFHash(el.as_ptr()) };
        let mut guard = visited.borrow_mut();
        let bucket = guard.entry(h).or_default();
        if bucket
            .iter()
            .any(|x| unsafe { macos_cgevent::CFEqual(x.as_ptr(), el.as_ptr()) != 0 })
        {
            false
        } else {
            bucket.push(el.clone());
            true
        }
    };

    let mut initial_roots: Vec<CfOwned> = Vec::new();
    for r in roots {
        if mark_visited(&r) {
            initial_roots.push(r);
        }
    }
    let mut initial_deferred: Vec<CfOwned> = Vec::new();
    for mb in [app_menu_bar, app_extras_menu_bar].into_iter().flatten() {
        if mark_visited(&mb) {
            initial_deferred.push(mb);
        }
    }

    let max_budget_bytes = COMPUTER_USE_MAX_TEXT_BYTES.saturating_sub(256);

    let bfs = run_ax_bfs_with_roots_and_deferral(
        initial_roots,
        initial_deferred,
        max_nodes,
        max_depth,
        max_budget_bytes,
        true,
        |_queue| Ok(()),
        |el, _depth, skip_children_enqueue, next_idx, from_deferred, has_more_primary| {
            ax_check_budget(deadline, cancel_flag)?;
            let mut raw_values: macos_cgevent::CFArrayRef = std::ptr::null();
            let ax_err = unsafe {
                ax_set_remaining_timeout(el.as_ptr(), deadline);
                macos_cgevent::AXUIElementCopyMultipleAttributeValues(
                    el.as_ptr(),
                    attrs_array.as_ptr(),
                    0,
                    &mut raw_values,
                )
            };
            let values_arr = unsafe { CfOwned::from_retained(raw_values) };
            // Re-check cancel & deadline immediately after blocking Mach IPC (never publish tail/expired trees).
            ax_check_budget(deadline, cancel_flag)?;
            if ax_err == macos_cgevent::K_AX_ERROR_API_DISABLED {
                let trusted = unsafe { macos_cgevent::AXIsProcessTrusted() != 0 };
                let win_id = macos_largest_visible_window_id(&details, pid);
                return Err(classify_macos_ax_api_disabled(
                    trusted,
                    &resolved_app,
                    app_id.as_deref(),
                    pid,
                    win_id,
                    proc_path.is_none(),
                ));
            }
            if ax_err != macos_cgevent::K_AX_ERROR_SUCCESS {
                return Ok(None);
            }
            let Some(values_arr) = values_arr else {
                return Ok(None);
            };

            let val_count = unsafe { macos_cgevent::CFArrayGetCount(values_arr.as_ptr()) };
            let safe_val = |idx: usize| -> *const std::ffi::c_void {
                if (idx as isize) >= val_count {
                    return std::ptr::null();
                }
                let ptr =
                    unsafe { macos_cgevent::CFArrayGetValueAtIndex(values_arr.as_ptr(), idx as isize) };
                if ptr.is_null() {
                    return std::ptr::null();
                }
                unsafe {
                    if macos_cgevent::CFGetTypeID(ptr) == macos_cgevent::AXValueGetTypeID()
                        && macos_cgevent::AXValueGetType(ptr)
                            == macos_cgevent::K_AX_VALUE_AX_ERROR_TYPE
                    {
                        return std::ptr::null();
                    }
                }
                ptr
            };

            let is_focused = focused_el.as_ref().is_some_and(|fel| {
                unsafe { macos_cgevent::CFEqual(el.as_ptr(), fel.as_ptr()) != 0 }
            });

            let role_str = unsafe { cf_extract_string(safe_val(0), 64) };
            let raw_role = role_str.as_deref().unwrap_or("");
            let is_menu_bar = is_deferred_ax_menu_bar_role(raw_role);
            if is_menu_bar && !from_deferred && has_more_primary {
                return Ok(Some(AxBfsNodeOutput {
                    is_focused,
                    root_title: None,
                    line: String::new(),
                    children: Vec::new(),
                    direct_omitted: 0,
                    defer_node: true,
                    defer_children: true,
                }));
            }

            let role = macos_short_ax_role(role_str.as_deref());
            let title = unsafe { cf_extract_string(safe_val(1), 100) };
            let maybe_root_title = if next_idx == 0 {
                unsafe { cf_extract_string(safe_val(1), 160) }
            } else {
                None
            };
            let desc = unsafe { cf_extract_string(safe_val(2), 100) };
            let value = unsafe { cf_extract_string(safe_val(3), 80) };
            let ident = unsafe { cf_extract_string(safe_val(4), 64) };
            let enabled_ptr = safe_val(5);
            let disabled = !enabled_ptr.is_null()
                && unsafe {
                    macos_cgevent::CFGetTypeID(enabled_ptr) == macos_cgevent::CFBooleanGetTypeID()
                        && macos_cgevent::CFBooleanGetValue(enabled_ptr) == 0
                };
            let frame = unsafe { ax_extract_frame(safe_val(6), safe_val(7)) };
            let expanded_ptr = safe_val(9);
            let expanded = !expanded_ptr.is_null()
                && unsafe {
                    macos_cgevent::CFGetTypeID(expanded_ptr) == macos_cgevent::CFBooleanGetTypeID()
                        && macos_cgevent::CFBooleanGetValue(expanded_ptr) != 0
                };

            let mut line = format!("[{next_idx}] {role}");
            if let Some(ref t) = title {
                line.push_str(&format!(" \"{t}\""));
            }
            if let Some(ref d) = desc {
                if title.as_deref() != Some(d.as_str()) {
                    line.push_str(&format!(" desc=\"{d}\""));
                }
            }
            if let Some(ref v) = value {
                line.push_str(&format!(" val=\"{v}\""));
            }
            if let Some(ref id_s) = ident {
                line.push_str(&format!(" id=\"{id_s}\""));
            }
            if disabled {
                line.push_str(" disabled");
            }
            if let Some((x, y, w, h)) = frame {
                line.push_str(&format!(" ({:.0},{:.0} {:.0}x{:.0})", x, y, w, h));
            }

            let skip_collapsed_menu = should_skip_ax_menu_children(raw_role, frame, expanded);
            let mut children: Vec<CfOwned> = Vec::new();
            let mut direct_omitted = 0usize;
            let children_ptr = safe_val(8);
            if !children_ptr.is_null()
                && unsafe {
                    macos_cgevent::CFGetTypeID(children_ptr)
                        == macos_cgevent::CFArrayGetTypeID()
                }
            {
                let child_count = unsafe { macos_cgevent::CFArrayGetCount(children_ptr) };
                if child_count > 0 {
                    if skip_collapsed_menu || skip_children_enqueue {
                        direct_omitted = child_count as usize;
                    } else {
                        for ci in 0..child_count {
                            let cptr =
                                unsafe { macos_cgevent::CFArrayGetValueAtIndex(children_ptr, ci) };
                            if let Some(c_owned) = unsafe { CfOwned::from_borrowed(cptr) } {
                                if mark_visited(&c_owned) {
                                    children.push(c_owned);
                                }
                            }
                        }
                    }
                }
            }
            Ok(Some(AxBfsNodeOutput {
                is_focused,
                root_title: maybe_root_title,
                line,
                children,
                direct_omitted,
                defer_node: false,
                defer_children: is_menu_bar,
            }))
        },
    )?;

    let captured: Vec<CachedMacosAxElement> = bfs
        .captured
        .into_iter()
        .map(|el| CachedMacosAxElement { el })
        .collect();
    if captured.is_empty() {
        return Err(NativeAxRunError::Fallback("ax_root_unreadable".to_string()));
    }
    let node_lines = bfs.node_lines;
    let omitted_count = bfs.omitted_count;
    let focused_idx = bfs.focused_idx;
    let win_title = bfs.root_title.or(win_title_fallback);

    let mut out_lines = Vec::with_capacity(node_lines.len() + 4);
    out_lines.push(format!("App: {resolved_app} (pid {pid})"));
    if let Some(ref wt) = win_title {
        out_lines.push(format!("Window: \"{wt}\""));
    }
    if let Some(fidx) = focused_idx {
        if let Some(fline) = node_lines.get(fidx) {
            out_lines.push(format!("Focused: {fline}"));
        }
    }
    out_lines.extend(node_lines);
    let truncated = omitted_count > 0;
    if truncated {
        out_lines.push(format!("truncated: {omitted_count} nodes omitted"));
    }

    Ok(NativeAxTreeCapture {
        app: resolved_app,
        app_id,
        pid,
        proc_path,
        start_time,
        window_title: win_title,
        text: out_lines.join("\n"),
        truncated,
        elements: captured,
    })
}

#[cfg(target_os = "macos")]
pub(super) fn macos_native_element_action_blocking(
    el: &CfOwned,
    expected_pid: i64,
    expected_proc_path: Option<&str>,
    expected_start_time: Option<(u64, i64)>,
    action: &str,
    set_value: Option<&str>,
    deadline: Instant,
    cancel_flag: &std::sync::atomic::AtomicBool,
) -> Result<Option<(f64, f64)>, (String, bool)> {
    let check_abort = || -> Result<(), (String, bool)> {
        if cancel_flag.load(std::sync::atomic::Ordering::Acquire) {
            return Err(("authority_revoked".to_string(), false));
        }
        if Instant::now() >= deadline {
            return Err(("deadline_exceeded".to_string(), true));
        }
        Ok(())
    };
    check_abort()?;
    if unsafe { macos_cgevent::AXIsProcessTrusted() == 0 } {
        return Err(("macos_ax_untrusted".to_string(), false));
    }
    if let Some(exp_start) = expected_start_time {
        if macos_process_start_time(expected_pid) != Some(exp_start) {
            return Err(("element_index_stale:process_changed".to_string(), false));
        }
    }
    if let Some(exp_path) = expected_proc_path {
        let cur_path = macos_proc_path(expected_pid);
        if cur_path.as_deref() != Some(exp_path) {
            return Err(("element_index_stale:process_changed".to_string(), false));
        }
    }
    unsafe {
        ax_set_remaining_timeout(el.as_ptr(), deadline);
        let role = ax_copy_attr_owned(el.as_ptr(), "AXRole");
        check_abort()?;
        if role.is_none() {
            return Err(("element_index_stale:element_invalid".to_string(), false));
        }
        match action {
            "click" | "perform_secondary_action" => {
                let ax_action = if action == "perform_secondary_action" {
                    "AXShowMenu"
                } else {
                    "AXPress"
                };
                if let Some(act_str) = cf_string(ax_action) {
                    check_abort()?;
                    ax_set_remaining_timeout(el.as_ptr(), deadline);
                    let perf_rc =
                        macos_cgevent::AXUIElementPerformAction(el.as_ptr(), act_str.as_ptr());
                    if perf_rc == macos_cgevent::K_AX_ERROR_SUCCESS {
                        return Ok(None);
                    }
                    if perf_rc != macos_cgevent::K_AX_ERROR_ACTION_UNSUPPORTED
                        && perf_rc != macos_cgevent::K_AX_ERROR_ATTRIBUTE_UNSUPPORTED
                    {
                        return Err(("ax_action_failed".to_string(), Instant::now() >= deadline));
                    }
                }
                check_abort()?;
                ax_set_remaining_timeout(el.as_ptr(), deadline);
                let pos = ax_copy_attr_owned(el.as_ptr(), "AXPosition")
                    .ok_or_else(|| ("ax_frame_unavailable".to_string(), false))?;
                let size = ax_copy_attr_owned(el.as_ptr(), "AXSize")
                    .ok_or_else(|| ("ax_frame_unavailable".to_string(), false))?;
                check_abort()?;
                let (x, y, w, h) = ax_extract_frame(pos.as_ptr(), size.as_ptr())
                    .filter(|(_, _, w, h)| *w > 0.0 && *h > 0.0)
                    .ok_or_else(|| ("ax_frame_unavailable".to_string(), false))?;
                let cx = x + w * 0.5;
                let cy = y + h * 0.5;

                // Verify topmost CGWindow (including floating/modal layers) belongs to expected_pid
                // and system-wide AX hit-test hits the same element.
                let details = query_macos_on_screen_window_details()
                    .map_err(|e| (e, false))?;
                if !macos_point_hits_expected_pid_with_hit_test(
                    &details,
                    cx,
                    cy,
                    expected_pid,
                    query_macos_hit_test_window(cx, cy),
                ) {
                    return Err(("element_occluded".to_string(), false));
                }
                let sys_ax = CfOwned::from_retained(macos_cgevent::AXUIElementCreateSystemWide())
                    .ok_or_else(|| ("ax_action_target_unverified".to_string(), false))?;
                ax_set_remaining_timeout(sys_ax.as_ptr(), deadline);
                let mut hit_raw: macos_cgevent::AXUIElementRef = std::ptr::null();
                let hit_rc = macos_cgevent::AXUIElementCopyElementAtPosition(
                    sys_ax.as_ptr(),
                    cx as f32,
                    cy as f32,
                    &mut hit_raw,
                );
                let hit_el = CfOwned::from_retained(hit_raw);
                check_abort()?;
                let same_el = hit_rc == macos_cgevent::K_AX_ERROR_SUCCESS
                    && hit_el.as_ref().is_some_and(|h| {
                        let mut hit_pid: libc::pid_t = 0;
                        macos_cgevent::AXUIElementGetPid(h.as_ptr(), &mut hit_pid)
                            == macos_cgevent::K_AX_ERROR_SUCCESS
                            && i64::from(hit_pid) == expected_pid
                            && macos_cgevent::CFEqual(h.as_ptr(), el.as_ptr()) != 0
                    });
                if !same_el {
                    return Err(("element_occluded".to_string(), false));
                }

                let src = MacosCgSourceGuard(macos_cgevent::CGEventSourceCreate(
                    macos_cgevent::K_CG_EVENT_SOURCE_STATE_PRIVATE,
                ));
                let secondary = action == "perform_secondary_action";
                let pt = macos_cgevent::CGPoint { x: cx, y: cy };
                let (down_t, up_t, btn) = if secondary {
                    (
                        macos_cgevent::K_CG_EVENT_RIGHT_MOUSE_DOWN,
                        macos_cgevent::K_CG_EVENT_RIGHT_MOUSE_UP,
                        macos_cgevent::K_CG_MOUSE_BUTTON_RIGHT,
                    )
                } else {
                    (
                        macos_cgevent::K_CG_EVENT_LEFT_MOUSE_DOWN,
                        macos_cgevent::K_CG_EVENT_LEFT_MOUSE_UP,
                        macos_cgevent::K_CG_MOUSE_BUTTON_LEFT,
                    )
                };
                let down = macos_cgevent::CGEventCreateMouseEvent(src.0, down_t, pt, btn);
                let up = macos_cgevent::CGEventCreateMouseEvent(src.0, up_t, pt, btn);
                if down.is_null() || up.is_null() {
                    if !down.is_null() {
                        macos_cgevent::CFRelease(down.cast());
                    }
                    if !up.is_null() {
                        macos_cgevent::CFRelease(up.cast());
                    }
                    return Err(("macos_cgevent_mouse_create_failed".to_string(), false));
                }
                check_abort()?;
                macos_cgevent::CGEventPost(macos_cgevent::K_CG_HID_EVENT_TAP, down);
                macos_cgevent::CGEventPost(macos_cgevent::K_CG_HID_EVENT_TAP, up);
                macos_cgevent::CFRelease(down.cast());
                macos_cgevent::CFRelease(up.cast());
                Ok(None)
            }
            "set_value" => {
                let text = set_value
                    .ok_or_else(|| ("invalid_set_value_args".to_string(), false))?;
                let attr = cf_string("AXValue")
                    .ok_or_else(|| ("cf_attr_alloc_failed".to_string(), false))?;
                let mut settable: u8 = 0;
                ax_set_remaining_timeout(el.as_ptr(), deadline);
                let settable_rc = macos_cgevent::AXUIElementIsAttributeSettable(
                    el.as_ptr(),
                    attr.as_ptr(),
                    &mut settable,
                );
                check_abort()?;
                if settable_rc != macos_cgevent::K_AX_ERROR_SUCCESS || settable == 0 {
                    return Err(("ax_value_not_settable".to_string(), false));
                }
                let val_cf = cf_string(text)
                    .ok_or_else(|| ("cf_value_alloc_failed".to_string(), false))?;
                check_abort()?;
                ax_set_remaining_timeout(el.as_ptr(), deadline);
                let rc = macos_cgevent::AXUIElementSetAttributeValue(
                    el.as_ptr(),
                    attr.as_ptr(),
                    val_cf.as_ptr(),
                );
                if rc == macos_cgevent::K_AX_ERROR_SUCCESS {
                    Ok(None)
                } else {
                    Err(("ax_set_value_failed".to_string(), Instant::now() >= deadline))
                }
            }
            "element_frame" => {
                ax_set_remaining_timeout(el.as_ptr(), deadline);
                let pos = ax_copy_attr_owned(el.as_ptr(), "AXPosition")
                    .ok_or_else(|| ("ax_frame_unavailable".to_string(), false))?;
                let size = ax_copy_attr_owned(el.as_ptr(), "AXSize")
                    .ok_or_else(|| ("ax_frame_unavailable".to_string(), false))?;
                check_abort()?;
                let (x, y, w, h) = ax_extract_frame(pos.as_ptr(), size.as_ptr())
                    .filter(|(_, _, w, h)| *w > 0.0 && *h > 0.0)
                    .ok_or_else(|| ("ax_frame_unavailable".to_string(), false))?;
                Ok(Some((x + w * 0.5, y + h * 0.5)))
            }
            _ => Err(("unsupported_element_action".to_string(), false)),
        }
    }
}

