#[cfg_attr(not(any(target_os = "macos", test)), allow(unused_imports))]
use super::*;

#[cfg(any(target_os = "macos", test))]
#[derive(Default, Debug)]
pub(super) struct AideskUnsupportedOpsCache {
    pub(super) signature: Option<(PathBuf, u64, u64)>,
    pub(super) ops: HashSet<String>,
}

#[cfg(any(target_os = "macos", test))]
impl AideskUnsupportedOpsCache {
    pub(super) fn sync_signature(&mut self, sig: Option<(PathBuf, u64, u64)>) {
        if self.signature != sig {
            self.ops.clear();
            self.signature = sig;
        }
    }

    pub(super) fn is_op_unsupported(&mut self, sig: Option<(PathBuf, u64, u64)>, op: &str) -> bool {
        self.sync_signature(sig);
        self.ops.contains(op)
    }

    pub(super) fn mark_op_unsupported(&mut self, sig: Option<(PathBuf, u64, u64)>, op: &str) {
        self.sync_signature(sig);
        if !op.is_empty() {
            self.ops.insert(op.to_string());
        }
    }
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn should_use_aidesk_cu_input(is_root: bool, direct_post_event_ok: bool) -> bool {
    is_root || !direct_post_event_ok
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn is_aidesk_cu_fatal_preflight_error(code: &str) -> bool {
    matches!(
        code,
        "window_occluded"
            | "element_occluded"
            | "coords_out_of_window"
            | "window_not_found"
            | "invalid_coordinates"
            | "invalid_drag_coordinates"
            | "invalid_mouse_button"
            | "invalid_click_count"
            | "invalid_scroll_args"
            | "invalid_type_text_args"
            | "invalid_hold_duration"
            | "invalid_json_request"
    )
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn classify_aidesk_cu_input_result(res: Result<Value, String>) -> (DirectInputOutcome, bool) {
    match res {
        Ok(val) => {
            if val.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                return (DirectInputOutcome::Completed, false);
            }
            let code = val
                .get("code")
                .and_then(|v| v.as_str())
                .unwrap_or("aidesk_cu_failed");
            let timed_out = val.get("timedOut").and_then(|v| v.as_bool()) == Some(true);
            match code {
                DIRECT_INPUT_PARTIAL_DELIVERY_ERROR => (
                    DirectInputOutcome::Fatal {
                        error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                        timed_out,
                        cancelled: false,
                    },
                    false,
                ),
                "deadline_exceeded" => (
                    DirectInputOutcome::Fatal {
                        error: "deadline_exceeded".to_string(),
                        timed_out: true,
                        cancelled: false,
                    },
                    false,
                ),
                "authority_revoked" => (
                    DirectInputOutcome::Fatal {
                        error: "authority_revoked".to_string(),
                        timed_out: false,
                        cancelled: true,
                    },
                    false,
                ),
                c if is_aidesk_cu_fatal_preflight_error(c) => (
                    DirectInputOutcome::Fatal {
                        error: c.to_string(),
                        timed_out: false,
                        cancelled: false,
                    },
                    false,
                ),
                "unknown_op" | "aidesk_cu_server_unsupported" => {
                    (DirectInputOutcome::Fallback(code.to_string()), true)
                }
                other => (DirectInputOutcome::Fallback(other.to_string()), false),
            }
        }
        Err(err) => match err.as_str() {
            "deadline_exceeded" => (
                DirectInputOutcome::Fatal {
                    error: "deadline_exceeded".to_string(),
                    timed_out: true,
                    cancelled: false,
                },
                false,
            ),
            "authority_revoked" => (
                DirectInputOutcome::Fatal {
                    error: "authority_revoked".to_string(),
                    timed_out: false,
                    cancelled: true,
                },
                false,
            ),
            // EOF or uncertain write happens after request dispatch started -> never replay side-effecting input.
            "aidesk_cu_eof" | "aidesk_cu_write_uncertain" => (
                DirectInputOutcome::Fatal {
                    error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                    timed_out: false,
                    cancelled: false,
                },
                false,
            ),
            other => (DirectInputOutcome::Fallback(other.to_string()), false),
        },
    }
}

#[cfg(all(target_os = "macos", not(test)))]
pub(super) type MacosAideskCuSlot<'a> = Option<(&'a Arc<Mutex<AideskCuClientState>>, Option<&'a Path>)>;
#[cfg(not(all(target_os = "macos", not(test))))]
pub(super) type MacosAideskCuSlot<'a> = Option<()>;

#[cfg(target_os = "macos")]
#[derive(Default)]
pub(super) struct AideskCuClientState {
    pub(super) client: Option<AideskCuServerClient>,
    pub(super) unsupported_signature: Option<(PathBuf, u64, u64)>,
    pub(super) unsupported_ops: AideskUnsupportedOpsCache,
}

#[cfg(target_os = "macos")]
pub(super) struct AideskCuServerClient {
    pub(super) instance_id: u64,
    pub(super) child: tokio::process::Child,
    pub(super) stdin: tokio::process::ChildStdin,
    pub(super) stdout: tokio::io::BufReader<tokio::process::ChildStdout>,
    pub(super) next_id: u64,
}

#[cfg(target_os = "macos")]
impl Drop for AideskCuServerClient {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

#[cfg(target_os = "macos")]
pub(super) fn monotonic_now_ms() -> Option<u64> {
    let mut ts = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    let rc = unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut ts) };
    if rc != 0 || ts.tv_sec < 0 || ts.tv_nsec < 0 {
        return None;
    }
    Some(
        (ts.tv_sec as u64)
            .saturating_mul(1000)
            .saturating_add((ts.tv_nsec as u64) / 1_000_000),
    )
}

#[cfg(target_os = "macos")]
impl AideskCuServerClient {
    pub(super) async fn active_instance_id(slot: &Arc<Mutex<AideskCuClientState>>) -> Option<u64> {
        let mut guard = slot.lock().await;
        let dead = guard
            .client
            .as_mut()
            .is_some_and(|c| c.child.try_wait().ok().flatten().is_some());
        if dead {
            guard.client = None;
        }
        guard.client.as_ref().map(|c| c.instance_id)
    }

    pub(super) fn binary_signature(path: &Path) -> Option<(PathBuf, u64, u64)> {
        let meta = std::fs::metadata(path).ok()?;
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Some((path.to_path_buf(), mtime, meta.len()))
    }

    pub(super) async fn request_with_state(
        slot: &Arc<Mutex<AideskCuClientState>>,
        binary: &Path,
        payload: Map<String, Value>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Value, String> {
        Self::request_with_state_and_instance(slot, binary, payload, deadline, cancel_rx)
            .await
            .map(|(_, val)| val)
    }

    pub(super) async fn request_with_state_and_instance(
        slot: &Arc<Mutex<AideskCuClientState>>,
        binary: &Path,
        payload: Map<String, Value>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<(u64, Value), String> {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
        if !is_macos_aidesk_ocu_binary(binary) {
            return Err("not_aidesk_binary".to_string());
        }
        let mut guard = ComputerUseManager::acquire_mutex_with_deadline(
            slot,
            deadline,
            cancel_rx,
            "aidesk_cu_lock_timeout",
        )
        .await
        .map_err(|(_, m)| m)?;
        let op_name = payload
            .get("op")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let sig = Self::binary_signature(binary);
        if guard.unsupported_signature.is_some() && guard.unsupported_signature == sig {
            return Err("aidesk_cu_server_unsupported".to_string());
        }
        if !op_name.is_empty() && guard.unsupported_ops.is_op_unsupported(sig.clone(), &op_name) {
            return Err("aidesk_cu_server_op_unsupported".to_string());
        }
        let dead = guard
            .client
            .as_mut()
            .is_some_and(|c| c.child.try_wait().ok().flatten().is_some());
        if dead {
            guard.client = None;
        }
        if guard.client.is_none() {
            let spawn_res = Self::start(binary, deadline, cancel_rx).await;
            match spawn_res {
                Ok(client) => {
                    guard.unsupported_signature = None;
                    guard.unsupported_ops.sync_signature(sig.clone());
                    guard.client = Some(client);
                }
                Err(code) => {
                    if code == "aidesk_cu_server_unsupported" {
                        guard.unsupported_signature = sig;
                    }
                    return Err(code);
                }
            }
        }
        let remaining_ms = remaining_until(deadline).as_millis();
        if remaining_ms == 0 {
            return Err("deadline_exceeded".to_string());
        }
        let is_side_effecting_input = matches!(
            op_name.as_str(),
            "click"
                | "type_text"
                | "press_key"
                | "hold_key"
                | "move"
                | "mouse_down"
                | "mouse_up"
                | "scroll"
                | "drag"
        );
        let client = guard.client.as_mut().unwrap();
        let instance_id = client.instance_id;
        let req_id = client.next_id;
        client.next_id = client.next_id.saturating_add(1);
        let mut body = payload;
        body.insert("id".to_string(), json!(req_id));
        if body.contains_key("timeoutMs") || is_side_effecting_input {
            let rem_ms = remaining_ms.max(1) as u64;
            body.insert("timeoutMs".to_string(), json!(rem_ms));
            if let Some(now_ms) = monotonic_now_ms() {
                body.insert(
                    "deadlineMonotonicMs".to_string(),
                    json!(now_ms.saturating_add(rem_ms)),
                );
            }
        }
        let mut line = serde_json::to_string(&Value::Object(body))
            .map_err(|_| "aidesk_cu_serialize_failed".to_string())?;
        line.push('\n');
        let wr = tokio::select! {
            _ = wait_cancel_changed(cancel_rx) => {
                // Always drop the client on write-phase cancel so a half-written JSON line
                // can never corrupt the next request, and never replay side-effecting input.
                guard.client = None;
                return Err(if is_side_effecting_input {
                    "aidesk_cu_write_uncertain".to_string()
                } else {
                    "authority_revoked".to_string()
                });
            }
            res = tokio::time::timeout_at(
                tokio::time::Instant::from_std(deadline),
                async {
                    client.stdin.write_all(line.as_bytes()).await?;
                    client.stdin.flush().await
                },
            ) => res,
        };
        if !matches!(wr, Ok(Ok(()))) {
            guard.client = None;
            return Err(if is_side_effecting_input {
                "aidesk_cu_write_uncertain".to_string()
            } else {
                "aidesk_cu_write_failed".to_string()
            });
        }
        let mut resp_line = String::new();
        loop {
            resp_line.clear();
            let rr = tokio::select! {
                _ = wait_cancel_changed(cancel_rx) => {
                    if is_side_effecting_input {
                        // Signal cooperative cancel so hold_key/drag release pre-allocated up events before reap.
                        let _ = tokio::time::timeout(
                            Duration::from_millis(50),
                            async {
                                let cancel_line = b"{\"op\":\"cancel\"}\n";
                                let _ = client.stdin.write_all(cancel_line).await;
                                let _ = client.stdin.flush().await;
                            },
                        ).await;
                        let _ = tokio::time::timeout(
                            Duration::from_millis(150),
                            client.stdout.read_line(&mut resp_line),
                        ).await;
                    }
                    guard.client = None;
                    return Err(if is_side_effecting_input {
                        "aidesk_cu_eof".to_string()
                    } else {
                        "authority_revoked".to_string()
                    });
                }
                res = tokio::time::timeout_at(
                    tokio::time::Instant::from_std(deadline),
                    client.stdout.read_line(&mut resp_line),
                ) => res,
            };
            match rr {
                Ok(Ok(0)) | Ok(Err(_)) => {
                    guard.client = None;
                    return Err("aidesk_cu_eof".to_string());
                }
                Ok(Ok(_)) => {
                    let Ok(val) = serde_json::from_str::<Value>(resp_line.trim()) else {
                        continue;
                    };
                    if val.get("id").and_then(|v| v.as_u64()) != Some(req_id) {
                        continue;
                    }
                    if val.get("ok").and_then(|v| v.as_bool()) == Some(false) {
                        let code = val.get("code").and_then(|v| v.as_str()).unwrap_or("");
                        if matches!(code, "unknown_op" | "aidesk_cu_server_unsupported")
                            && !op_name.is_empty()
                        {
                            guard.unsupported_ops.mark_op_unsupported(sig.clone(), &op_name);
                        }
                    }
                    return Ok((instance_id, val));
                }
                Err(_) => {
                    if is_side_effecting_input {
                        let _ = tokio::time::timeout(
                            Duration::from_millis(50),
                            async {
                                let cancel_line = b"{\"op\":\"cancel\"}\n";
                                let _ = client.stdin.write_all(cancel_line).await;
                                let _ = client.stdin.flush().await;
                            },
                        ).await;
                        let _ = tokio::time::timeout(
                            Duration::from_millis(150),
                            client.stdout.read_line(&mut resp_line),
                        ).await;
                    }
                    guard.client = None;
                    return Err("deadline_exceeded".to_string());
                }
            }
        }
    }

    pub(super) async fn start(
        binary: &Path,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Self, String> {
        use tokio::io::AsyncBufReadExt;
        let Ok(identity) = resolve_macos_execution_identity().await else {
            return Err("macos_identity_unavailable".to_string());
        };
        let target = match identity {
            MacosExecutionIdentity::RootAqua(aqua) => MacosOcuSpawnTarget::RootAqua {
                uid: aqua.uid,
                name: aqua.name,
                home: aqua.home,
                temp_dir: aqua.temp_dir,
            },
            MacosExecutionIdentity::NonRootCurrentUser => MacosOcuSpawnTarget::NonRootCurrentUser,
        };
        let trampoline = resolve_accessible_disclaimed_trampoline(binary, &target);
        let (prog, prog_args) = build_macos_disclaimed_spawn_command_spec(
            &target,
            binary,
            &["--aidesk-cu-server".to_string()],
            trampoline.as_deref(),
        );
        let mut cmd = tokio::process::Command::new(prog);
        cmd.args(prog_args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let mut child = cmd
            .spawn()
            .map_err(|_| "aidesk_cu_spawn_failed".to_string())?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "aidesk_cu_stdin_missing".to_string())?;
        let stdout_pipe = child
            .stdout
            .take()
            .ok_or_else(|| "aidesk_cu_stdout_missing".to_string())?;
        let mut stdout = tokio::io::BufReader::new(stdout_pipe);
        let mut ready_line = String::new();
        let rr = tokio::select! {
            _ = wait_cancel_changed(cancel_rx) => return Err("authority_revoked".to_string()),
            res = tokio::time::timeout_at(
                tokio::time::Instant::from_std(deadline),
                stdout.read_line(&mut ready_line),
            ) => res,
        };
        match rr {
            Ok(Ok(n)) if n > 0 => {
                let parsed: Option<Value> = serde_json::from_str(ready_line.trim()).ok();
                if parsed.and_then(|v| v.get("ready").and_then(|r| r.as_bool())) == Some(true) {
                    Ok(Self {
                        instance_id: alloc_native_helper_instance_id(),
                        child,
                        stdin,
                        stdout,
                        next_id: 1,
                    })
                } else {
                    let _ = child.start_kill();
                    Err("aidesk_cu_server_unsupported".to_string())
                }
            }
            Ok(Ok(_)) | Ok(Err(_)) => {
                let _ = child.start_kill();
                Err("aidesk_cu_server_unsupported".to_string())
            }
            Err(_) => {
                let _ = child.start_kill();
                Err("deadline_exceeded".to_string())
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub(super) fn resolve_macos_bundle_pid(bundle_id: &str) -> Option<i64> {
    if !bundle_id.contains('.') || bundle_id.chars().any(|c| c.is_whitespace()) {
        return None;
    }
    let find_out = std::process::Command::new(MACOS_LSAPPINFO_PATH)
        .args(["find", &format!("bundleID={bundle_id}")])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !find_out.status.success() {
        return None;
    }
    let asn = String::from_utf8_lossy(&find_out.stdout)
        .lines()
        .next()?
        .trim()
        .to_string();
    if asn.is_empty() {
        return None;
    }
    let info_out = std::process::Command::new(MACOS_LSAPPINFO_PATH)
        .args(["info", "-only", "pid", &asn])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !info_out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&info_out.stdout);
    for line in text.lines() {
        if let Some((_, rest)) = line.split_once("pid=") {
            if let Ok(pid) = rest.trim().trim_matches('"').parse::<i64>() {
                if pid > 0 {
                    return Some(pid);
                }
            }
        }
    }
    None
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn classify_macos_cgevent_precheck_error(code: &str) -> DirectInputOutcome {
    if is_aidesk_cu_fatal_preflight_error(code) {
        DirectInputOutcome::Fatal {
            error: code.to_string(),
            timed_out: false,
            cancelled: false,
        }
    } else {
        DirectInputOutcome::Fallback(code.to_string())
    }
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn resolve_macos_cgevent_click_point(
    args: &CoordinateClickArgs,
    windows: &[WindowBoundsEntry],
    bundle_pid: Option<i64>,
) -> Result<(f64, f64), DirectInputOutcome> {
    if !args.x.is_finite() || !args.y.is_finite() {
        return Err(classify_macos_cgevent_precheck_error("invalid_coordinates"));
    }
    if let Some(app_name) = args.app.as_deref() {
        resolve_target_window_screen_point_with_coords(
            windows,
            app_name,
            args.x,
            args.y,
            args.coords_are_screen,
            bundle_pid,
        )
        .map_err(classify_macos_cgevent_precheck_error)
    } else if args.coords_are_screen {
        Ok((args.x, args.y))
    } else {
        Err(classify_macos_cgevent_precheck_error("window_not_found"))
    }
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn classify_macos_cgevent_aqua_exit(code_num: i32, stderr_tag: &str) -> DirectInputOutcome {
    if code_num == 5 {
        return DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: false,
        };
    }
    if code_num == 6 {
        return DirectInputOutcome::Fatal {
            error: "deadline_exceeded".to_string(),
            timed_out: true,
            cancelled: false,
        };
    }
    let safe_tag = if stderr_tag.is_empty() {
        "macos_cgevent_failed".to_string()
    } else {
        stderr_tag.to_string()
    };
    if code_num == 2 || code_num == 4 {
        DirectInputOutcome::Fallback(safe_tag)
    } else if is_aidesk_cu_fatal_preflight_error(&safe_tag) {
        DirectInputOutcome::Fatal {
            error: safe_tag,
            timed_out: false,
            cancelled: false,
        }
    } else {
        DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: false,
        }
    }
}

#[cfg(target_os = "macos")]
pub(super) fn macos_cgevent_click_cancellable(
    args: &CoordinateClickArgs,
    deadline: Instant,
    cancel_flag: &std::sync::atomic::AtomicBool,
) -> DirectInputOutcome {
    if unsafe { !macos_cgevent::CGPreflightPostEventAccess() || macos_cgevent::AXIsProcessTrusted() == 0 } {
        return DirectInputOutcome::Fallback("macos_post_event_access_denied".to_string());
    }
    if cancel_flag.load(std::sync::atomic::Ordering::Acquire) {
        return DirectInputOutcome::Fatal {
            error: "authority_revoked".to_string(),
            timed_out: false,
            cancelled: true,
        };
    }
    if Instant::now() >= deadline {
        return DirectInputOutcome::Fatal {
            error: "deadline_exceeded".to_string(),
            timed_out: true,
            cancelled: false,
        };
    }
    if !args.x.is_finite() || !args.y.is_finite() {
        return classify_macos_cgevent_precheck_error("invalid_coordinates");
    }
    let (screen_x, screen_y) = if let Some(app_name) = args.app.as_deref() {
        let details = match query_macos_on_screen_window_details() {
            Ok(w) => w,
            Err(e) => return DirectInputOutcome::Fallback(e),
        };
        let resolve = |bundle_pid: Option<i64>| {
            resolve_macos_target_window_screen_point_with_hit_test(
                &details,
                app_name,
                args.x,
                args.y,
                args.coords_are_screen,
                bundle_pid,
                query_macos_hit_test_window,
            )
            .map_err(classify_macos_cgevent_precheck_error)
        };
        match resolve(None) {
            Ok(pt) => pt,
            Err(DirectInputOutcome::Fatal { error, .. }) if error == "window_not_found" => {
                let pid = resolve_macos_bundle_pid(app_name);
                match resolve(pid) {
                    Ok(pt) => pt,
                    Err(outcome) => return outcome,
                }
            }
            Err(outcome) => return outcome,
        }
    } else {
        match resolve_macos_cgevent_click_point(args, &[], None) {
            Ok(pt) => pt,
            Err(outcome) => return outcome,
        }
    };

    let (down_type, up_type, cg_button) = match args.button {
        CoordinateClickButton::Left => (
            macos_cgevent::K_CG_EVENT_LEFT_MOUSE_DOWN,
            macos_cgevent::K_CG_EVENT_LEFT_MOUSE_UP,
            macos_cgevent::K_CG_MOUSE_BUTTON_LEFT,
        ),
        CoordinateClickButton::Right => (
            macos_cgevent::K_CG_EVENT_RIGHT_MOUSE_DOWN,
            macos_cgevent::K_CG_EVENT_RIGHT_MOUSE_UP,
            macos_cgevent::K_CG_MOUSE_BUTTON_RIGHT,
        ),
        CoordinateClickButton::Middle => (
            macos_cgevent::K_CG_EVENT_OTHER_MOUSE_DOWN,
            macos_cgevent::K_CG_EVENT_OTHER_MOUSE_UP,
            macos_cgevent::K_CG_MOUSE_BUTTON_CENTER,
        ),
    };
    let point = macos_cgevent::CGPoint {
        x: screen_x,
        y: screen_y,
    };
    let source = MacosCgSourceGuard(unsafe {
        macos_cgevent::CGEventSourceCreate(macos_cgevent::K_CG_EVENT_SOURCE_STATE_PRIVATE)
    });
    let mut dispatched_any = false;
    for click_state in 1..=args.clicks {
        if cancel_flag.load(std::sync::atomic::Ordering::Acquire) {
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
        if Instant::now() >= deadline {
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
        unsafe {
            let down = macos_cgevent::CGEventCreateMouseEvent(
                source.0,
                down_type,
                point,
                cg_button,
            );
            let up = macos_cgevent::CGEventCreateMouseEvent(
                source.0,
                up_type,
                point,
                cg_button,
            );
            if down.is_null() || up.is_null() {
                if !down.is_null() {
                    macos_cgevent::CFRelease(down.cast());
                }
                if !up.is_null() {
                    macos_cgevent::CFRelease(up.cast());
                }
                return if dispatched_any {
                    DirectInputOutcome::Fatal {
                        error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                        timed_out: false,
                        cancelled: false,
                    }
                } else {
                    DirectInputOutcome::Fallback("macos_cgevent_mouse_create_failed".to_string())
                };
            }
            macos_cgevent::CGEventSetFlags(down, 0);
            macos_cgevent::CGEventSetFlags(up, 0);
            macos_cgevent::CGEventSetIntegerValueField(
                down,
                macos_cgevent::K_CG_MOUSE_EVENT_CLICK_STATE,
                click_state as i64,
            );
            macos_cgevent::CGEventSetIntegerValueField(
                up,
                macos_cgevent::K_CG_MOUSE_EVENT_CLICK_STATE,
                click_state as i64,
            );
            macos_cgevent::CGEventPost(macos_cgevent::K_CG_HID_EVENT_TAP, down);
            macos_cgevent::CGEventPost(macos_cgevent::K_CG_HID_EVENT_TAP, up);
            dispatched_any = true;
            macos_cgevent::CFRelease(down.cast());
            macos_cgevent::CFRelease(up.cast());
        }
    }
    DirectInputOutcome::Completed
}

#[cfg(target_os = "macos")]
pub fn run_macos_cgevent_click_cli() -> i32 {
    use std::io::Read as _;
    let mut bytes = Vec::new();
    if std::io::stdin().read_to_end(&mut bytes).is_err() {
        eprintln!("macos_cgevent_stdin_read_failed");
        return 2;
    }
    let Ok(raw) = serde_json::from_slice::<Value>(&bytes) else {
        eprintln!("macos_cgevent_invalid_click_json");
        return 2;
    };
    let Some(obj) = raw.as_object() else {
        eprintln!("macos_cgevent_invalid_click_json");
        return 2;
    };
    let timeout_ms = obj
        .get("timeoutMs")
        .and_then(|v| v.as_u64())
        .filter(|&m| m > 0)
        .unwrap_or(30_000);
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let Some(parsed) = parse_fast_coordinate_click_args("click", obj) else {
        eprintln!("macos_cgevent_invalid_click_args");
        return 2;
    };
    let cancel_flag = std::sync::atomic::AtomicBool::new(false);
    match macos_cgevent_click_cancellable(&parsed, deadline, &cancel_flag) {
        DirectInputOutcome::Completed => 0,
        DirectInputOutcome::Fallback(code) => {
            eprintln!("{code}");
            4
        }
        DirectInputOutcome::Fatal { error, timed_out, .. } => {
            eprintln!("{error}");
            if error == DIRECT_INPUT_PARTIAL_DELIVERY_ERROR {
                5
            } else if timed_out {
                6
            } else {
                3
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub fn run_macos_cgevent_type_text_cli() -> i32 {
    use std::io::Read as _;
    let mut bytes = Vec::new();
    if std::io::stdin().read_to_end(&mut bytes).is_err() {
        eprintln!("macos_cgevent_stdin_read_failed");
        return 2;
    }
    let Ok(raw) = serde_json::from_slice::<Value>(&bytes) else {
        eprintln!("macos_cgevent_invalid_type_json");
        return 2;
    };
    let Some(obj) = raw.as_object() else {
        eprintln!("macos_cgevent_invalid_type_json");
        return 2;
    };
    let Some(text) = obj.get("text").and_then(|v| v.as_str()) else {
        eprintln!("macos_cgevent_missing_text");
        return 2;
    };
    let timeout_ms = obj
        .get("timeoutMs")
        .and_then(|v| v.as_u64())
        .filter(|&m| m > 0)
        .unwrap_or(30_000);
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let cancel_flag = std::sync::atomic::AtomicBool::new(false);
    match macos_cgevent_type_text_cancellable(text, deadline, &cancel_flag) {
        DirectInputOutcome::Completed => 0,
        DirectInputOutcome::Fallback(code) => {
            eprintln!("{code}");
            4
        }
        DirectInputOutcome::Fatal { error, timed_out, .. } => {
            eprintln!("{error}");
            if error == DIRECT_INPUT_PARTIAL_DELIVERY_ERROR {
                5
            } else if timed_out {
                6
            } else {
                3
            }
        }
    }
}

#[cfg(all(target_os = "macos", not(test)))]
pub(super) async fn run_macos_cgevent_internal_via_aqua(
    flag: &str,
    stdin_bytes: &[u8],
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> DirectInputOutcome {
    use crate::remote_desktop::ipc::{MACOS_LAUNCHCTL_PATH, MACOS_SUDO_PATH};
    use std::os::unix::fs::MetadataExt;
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
    let aqua = match resolve_macos_execution_identity().await {
        Ok(MacosExecutionIdentity::RootAqua(aqua)) => aqua,
        Ok(MacosExecutionIdentity::NonRootCurrentUser) => {
            return DirectInputOutcome::Fallback("macos_cgevent_unexpected_identity".to_string());
        }
        Err(code) => return DirectInputOutcome::Fallback(code.to_string()),
    };
    let Ok(exe) = std::env::current_exe() else {
        return DirectInputOutcome::Fallback("macos_cgevent_current_exe_failed".to_string());
    };
    let Ok(canon_exe) = std::fs::canonicalize(&exe) else {
        return DirectInputOutcome::Fallback("macos_cgevent_exe_unreadable".to_string());
    };
    let gid = unsafe {
        let pwd = libc::getpwuid(aqua.uid as libc::uid_t);
        if pwd.is_null() {
            return DirectInputOutcome::Fallback("macos_cgevent_aqua_gid_missing".to_string());
        }
        (*pwd).pw_gid as u32
    };
    if !is_path_executable_by_unix_user_with(&canon_exe, aqua.uid, gid, |p| {
        std::fs::metadata(p)
            .ok()
            .map(|m| (m.is_dir(), m.is_file(), m.mode(), m.uid(), m.gid()))
    }) {
        return DirectInputOutcome::Fallback("macos_cgevent_exe_inaccessible_by_aqua".to_string());
    }
    let mut cmd = tokio::process::Command::new(MACOS_LAUNCHCTL_PATH);
    cmd.args([
        "asuser",
        &aqua.uid.to_string(),
        MACOS_SUDO_PATH,
        "-u",
        &aqua.name,
        "-H",
        &canon_exe.to_string_lossy(),
        flag,
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::null())
    .stderr(Stdio::piped())
    .kill_on_drop(true);

    let Ok(mut child) = cmd.spawn() else {
        return DirectInputOutcome::Fallback("macos_cgevent_spawn_failed".to_string());
    };
    let mut stdin_dispatched = false;
    if let Some(mut stdin) = child.stdin.take() {
        let write_res = tokio::select! {
            _ = wait_cancel_changed(cancel_rx) => {
                let _ = child.kill().await;
                return DirectInputOutcome::Fatal {
                    error: "authority_revoked".to_string(),
                    timed_out: false,
                    cancelled: true,
                };
            }
            res = tokio::time::timeout_at(
                tokio::time::Instant::from_std(deadline),
                async {
                    stdin.write_all(stdin_bytes).await?;
                    stdin.shutdown().await
                },
            ) => res,
        };
        match write_res {
            Ok(Ok(())) => {
                stdin_dispatched = true;
            }
            Ok(Err(_)) => {
                let _ = child.kill().await;
                return DirectInputOutcome::Fallback("macos_cgevent_stdin_write_failed".to_string());
            }
            Err(_) => {
                let _ = child.kill().await;
                return DirectInputOutcome::Fatal {
                    error: "deadline_exceeded".to_string(),
                    timed_out: true,
                    cancelled: false,
                };
            }
        }
    }
    let mut stderr = child.stderr.take();
    let status = tokio::select! {
        _ = wait_cancel_changed(cancel_rx) => {
            let _ = child.kill().await;
            return DirectInputOutcome::Fatal {
                error: if stdin_dispatched {
                    DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string()
                } else {
                    "authority_revoked".to_string()
                },
                timed_out: false,
                cancelled: true,
            };
        }
        res = tokio::time::timeout_at(
            tokio::time::Instant::from_std(deadline),
            child.wait(),
        ) => match res {
            Ok(Ok(st)) => st,
            Ok(Err(_)) => return DirectInputOutcome::Fatal {
                error: if stdin_dispatched {
                    DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string()
                } else {
                    "macos_cgevent_wait_failed".to_string()
                },
                timed_out: false,
                cancelled: false,
            },
            Err(_) => {
                let _ = child.kill().await;
                return DirectInputOutcome::Fatal {
                    error: if stdin_dispatched {
                        DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string()
                    } else {
                        "deadline_exceeded".to_string()
                    },
                    timed_out: true,
                    cancelled: false,
                };
            }
        }
    };
    if status.success() {
        return DirectInputOutcome::Completed;
    }
    let code_num = status.code().unwrap_or(3);
    if code_num == 5 {
        return DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out: false,
            cancelled: false,
        };
    }
    if code_num == 6 {
        return DirectInputOutcome::Fatal {
            error: "deadline_exceeded".to_string(),
            timed_out: true,
            cancelled: false,
        };
    }
    let mut stderr_buf = Vec::new();
    if let Some(ref mut err_pipe) = stderr {
        use tokio::io::AsyncReadExt;
        let _ = err_pipe.take(512).read_to_end(&mut stderr_buf).await;
    }
    let tag = String::from_utf8_lossy(&stderr_buf)
        .lines()
        .next()
        .unwrap_or("macos_cgevent_failed")
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | ':'))
        .take(64)
        .collect::<String>();
    classify_macos_cgevent_aqua_exit(code_num, &tag)
}

#[cfg(any(target_os = "macos", test))]
pub(super) fn macos_aidesk_input_op_name(tool: &str) -> Option<&'static str> {
    match tool {
        "click" | "right_click" | "double_click" | "triple_click" | "middle_click" => Some("click"),
        "type_text" | "type" => Some("type_text"),
        "press_key" | "key" => Some("press_key"),
        "hold_key" => Some("hold_key"),
        "move" => Some("move"),
        "mouse_down" => Some("mouse_down"),
        "mouse_up" => Some("mouse_up"),
        "scroll" => Some("scroll"),
        "drag" => Some("drag"),
        _ => None,
    }
}

#[cfg(all(target_os = "macos", not(test)))]
pub(super) async fn dispatch_macos_aidesk_input(
    macos_aidesk_slot: MacosAideskCuSlot<'_>,
    payload: Map<String, Value>,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> DirectInputOutcome {
    let Some((slot, Some(binary))) = macos_aidesk_slot else {
        return DirectInputOutcome::Fallback("aidesk_cu_binary_unavailable".to_string());
    };
    if !is_macos_aidesk_ocu_binary(binary) {
        return DirectInputOutcome::Fallback("not_aidesk_binary".to_string());
    }
    let res = AideskCuServerClient::request_with_state(slot, binary, payload, deadline, cancel_rx)
        .await;
    let (outcome, _mark_unsupported) = classify_aidesk_cu_input_result(res);
    outcome
}

