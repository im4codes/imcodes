use super::*;

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(super) fn build_windows_sendinput_ps_script() -> &'static str {
    include_str!("windows_sendinput_script.ps1")
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(super) fn encode_powershell_encoded_command(script: &str) -> String {
    let mut utf16_bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        utf16_bytes.extend_from_slice(&unit.to_le_bytes());
    }
    BASE64_STANDARD.encode(&utf16_bytes)
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(super) const WINDOWS_FAST_INPUT_BOOTSTRAP_PS: &str = "[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$b=[Console]::In.ReadLine();if([string]::IsNullOrWhiteSpace($b)){exit 1};&([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b))))";

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(super) fn build_windows_fast_input_command_args() -> Vec<String> {
    vec![
        "-NoProfile".to_string(),
        "-NonInteractive".to_string(),
        "-ExecutionPolicy".to_string(),
        "Bypass".to_string(),
        "-EncodedCommand".to_string(),
        encode_powershell_encoded_command(WINDOWS_FAST_INPUT_BOOTSTRAP_PS),
    ]
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub(super) fn build_windows_fast_input_bootstrap_line(script: &str) -> String {
    let mut line = BASE64_STANDARD.encode(script.as_bytes());
    line.push('\n');
    line
}

#[cfg(any(windows, test))]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) async fn bootstrap_windows_fast_input_io<W, R>(
    stdin: &mut W,
    stdout: &mut R,
    script: &str,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> Result<(), DirectInputOutcome>
where
    W: tokio::io::AsyncWrite + Unpin,
    R: tokio::io::AsyncBufRead + Unpin,
{
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
    let bootstrap_line = build_windows_fast_input_bootstrap_line(script);
    let write_res = tokio::select! {
        _ = wait_cancel_changed(cancel_rx) => {
            return Err(DirectInputOutcome::Fatal {
                error: "authority_revoked".to_string(),
                timed_out: false,
                cancelled: true,
            });
        }
        res = tokio::time::timeout_at(
            tokio::time::Instant::from_std(deadline),
            async {
                stdin.write_all(bootstrap_line.as_bytes()).await?;
                stdin.flush().await
            },
        ) => res,
    };
    match write_res {
        Ok(Ok(())) => {}
        Ok(Err(_)) => {
            return Err(DirectInputOutcome::Fallback(
                "windows_fast_input_bootstrap_write_failed".to_string(),
            ));
        }
        Err(_) => {
            return Err(DirectInputOutcome::Fatal {
                error: "deadline_exceeded".to_string(),
                timed_out: true,
                cancelled: false,
            });
        }
    }
    let mut ready_line = String::new();
    loop {
        ready_line.clear();
        let read_res = tokio::select! {
            _ = wait_cancel_changed(cancel_rx) => {
                return Err(DirectInputOutcome::Fatal {
                    error: "authority_revoked".to_string(),
                    timed_out: false,
                    cancelled: true,
                });
            }
            res = tokio::time::timeout_at(
                tokio::time::Instant::from_std(deadline),
                stdout.read_line(&mut ready_line),
            ) => res,
        };
        match read_res {
            Ok(Ok(0)) => {
                return Err(DirectInputOutcome::Fallback(
                    "windows_fast_input_eof_before_ready".to_string(),
                ));
            }
            Ok(Ok(_)) => {
                if ready_line.contains("\"ready\":true") {
                    return Ok(());
                }
            }
            Ok(Err(_)) => {
                return Err(DirectInputOutcome::Fallback(
                    "windows_fast_input_ready_read_failed".to_string(),
                ));
            }
            Err(_) => {
                return Err(DirectInputOutcome::Fatal {
                    error: "deadline_exceeded".to_string(),
                    timed_out: true,
                    cancelled: false,
                });
            }
        }
    }
}

#[cfg(any(windows, test))]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) struct SessionBoundClient<T> {
    pub(super) session_id: u32,
    pub(super) client: T,
}

#[cfg(any(windows, test))]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn reconcile_session_bound_slot<T>(
    slot: &mut Option<SessionBoundClient<T>>,
    desired_session: Option<u32>,
) -> Result<Option<T>, DirectInputOutcome> {
    let Some(sid) = desired_session else {
        return Err(DirectInputOutcome::Fallback(
            "no_active_windows_user_session".to_string(),
        ));
    };
    if let Some(existing) = slot.as_ref() {
        if existing.session_id == sid {
            return Ok(None);
        }
    }
    Ok(slot.take().map(|stale| stale.client))
}

#[cfg(any(windows, test))]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn decode_base64_utf8_nonempty(raw: Option<&Value>) -> Option<String> {
    let b64 = raw?.as_str()?.trim();
    if b64.is_empty() {
        return None;
    }
    let bytes = BASE64_STANDARD.decode(b64).ok()?;
    let decoded = String::from_utf8(bytes).ok()?;
    let trimmed = decoded.trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

#[cfg(any(windows, test))]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn parse_windows_fast_foreground_app_response(
    trimmed: &str,
    expected_id: u64,
) -> Option<Result<UiTreePreflightOutcome, (String, bool)>> {
    if trimmed.is_empty() || trimmed.contains("\"ready\":true") {
        return None;
    }
    let parsed = serde_json::from_str::<Value>(trimmed).ok()?;
    if parsed.get("id").and_then(|v| v.as_u64()) != Some(expected_id) {
        return None;
    }
    if parsed.get("blocked").and_then(|v| v.as_bool()) == Some(true) {
        let code = parsed
            .get("code")
            .and_then(|v| v.as_str())
            .unwrap_or(UI_TREE_APP_BLOCKED_ERROR_PREFIX);
        return Some(Ok(UiTreePreflightOutcome::Blocked(
            extract_ui_tree_app_blocked_name(code),
        )));
    }
    if parsed.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let code = parsed
            .get("code")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("windows_foreground_app_failed")
            .to_string();
        if is_ui_tree_app_blocked_error(&code) {
            return Some(Ok(UiTreePreflightOutcome::Blocked(
                extract_ui_tree_app_blocked_name(&code),
            )));
        }
        let timed_out = parsed.get("timedOut").and_then(|v| v.as_bool()) == Some(true)
            || code == "deadline_exceeded";
        if timed_out || code == "authority_revoked" {
            return Some(Err((code, timed_out)));
        }
        return Some(Ok(UiTreePreflightOutcome::Unverified(code)));
    }
    if parsed.get("verified").and_then(|v| v.as_bool()) != Some(true) {
        let code = parsed
            .get("code")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("target_identity_unavailable")
            .to_string();
        return Some(Ok(UiTreePreflightOutcome::Unverified(code)));
    }
    let Some(app_name) = decode_base64_utf8_nonempty(parsed.get("appB64")) else {
        return Some(Ok(UiTreePreflightOutcome::Unverified(
            "target_identity_unavailable".to_string(),
        )));
    };
    Some(Ok(UiTreePreflightOutcome::Allowed {
        canonical_app: Some(app_name),
    }))
}

#[cfg(any(windows, test))]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn parse_windows_fast_foreground_response(
    trimmed: &str,
    expected_id: u64,
) -> Option<Result<Option<ForegroundContext>, String>> {
    if trimmed.is_empty() || trimmed.contains("\"ready\":true") {
        return None;
    }
    let parsed = serde_json::from_str::<Value>(trimmed).ok()?;
    if parsed.get("id").and_then(|v| v.as_u64()) != Some(expected_id) {
        return None;
    }
    if parsed.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let code = parsed
            .get("code")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("windows_fast_foreground_failed");
        return Some(Err(code.to_string()));
    }
    let window_id = parsed
        .get("windowId")
        .and_then(|v| v.as_i64())
        .and_then(|w| u32::try_from(w).ok())
        .filter(|&w| w != 0);
    let pid = parsed.get("pid").and_then(|v| v.as_i64()).filter(|&p| p > 0);
    let app = decode_base64_utf8_nonempty(parsed.get("appB64"));
    let window_title = decode_base64_utf8_nonempty(parsed.get("titleB64"));
    if app.is_none() && window_id.is_none() && window_title.is_none() {
        return Some(Ok(None));
    }
    Some(Ok(Some(ForegroundContext {
        app,
        app_id: None,
        window_title,
        window_id,
        pid,
    })))
}

#[cfg(any(windows, test))]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) struct WindowsFastUiaTreeParsed {
    pub(super) app: Option<String>,
    pub(super) pid: u32,
    pub(super) generation: u64,
    pub(super) count: usize,
    pub(super) truncated: bool,
    pub(super) text: String,
}

#[cfg(any(windows, test))]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn parse_windows_fast_uia_tree_response(
    trimmed: &str,
    expected_id: u64,
) -> Option<Result<WindowsFastUiaTreeParsed, (String, bool)>> {
    if trimmed.is_empty() || trimmed.contains("\"ready\":true") {
        return None;
    }
    let parsed = serde_json::from_str::<Value>(trimmed).ok()?;
    if parsed.get("id").and_then(|v| v.as_u64()) != Some(expected_id) {
        return None;
    }
    if parsed.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let code = parsed
            .get("code")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("windows_uia_failed")
            .to_string();
        let timed_out = parsed.get("timedOut").and_then(|v| v.as_bool()) == Some(true)
            || code == "deadline_exceeded";
        return Some(Err((code, timed_out)));
    }
    let text = decode_base64_utf8_nonempty(parsed.get("textB64"))?;
    let app = decode_base64_utf8_nonempty(parsed.get("appB64"));
    let pid = parsed.get("pid").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as u32;
    let generation = parsed.get("generation").and_then(|v| v.as_u64()).unwrap_or(0);
    let count = parsed.get("count").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    let truncated = parsed.get("truncated").and_then(|v| v.as_bool()) == Some(true);
    Some(Ok(WindowsFastUiaTreeParsed {
        app,
        pid,
        generation,
        count,
        truncated,
        text,
    }))
}

#[cfg(any(windows, test))]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn is_windows_fast_input_fail_closed_code(code: &str) -> bool {
    let bare = code
        .strip_prefix("windows_not_dispatched:")
        .unwrap_or(code)
        .trim();
    matches!(
        bare,
        "window_occluded"
            | "coords_out_of_window"
            | "window_not_found"
            | "window_not_visible"
            | "set_foreground_failed"
            | "invalid_coordinates"
            | "invalid_drag_coordinates"
            | "get_window_rect_failed"
            | "window_origin_unavailable"
            | "authority_revoked"
    )
}

#[cfg(any(windows, test))]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn classify_windows_fast_input_precheck_error(code: &str) -> DirectInputOutcome {
    if is_windows_fast_input_fail_closed_code(code) {
        let bare = code
            .strip_prefix("windows_not_dispatched:")
            .unwrap_or(code)
            .trim();
        DirectInputOutcome::Fatal {
            error: code.to_string(),
            timed_out: false,
            cancelled: bare == "authority_revoked",
        }
    } else {
        DirectInputOutcome::Fallback(code.to_string())
    }
}

#[cfg(any(windows, test))]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn parse_windows_fast_extra_input_or_outcome(
    tool: &str,
    args: &Map<String, Value>,
    coords_are_screen: bool,
) -> Result<FastExtraInputOp, DirectInputOutcome> {
    parse_fast_extra_input_args(tool, args, coords_are_screen)
        .map_err(classify_windows_fast_input_precheck_error)
}

#[cfg(any(windows, test))]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn parse_windows_fast_input_response(trimmed: &str, expected_id: u64) -> Option<DirectInputOutcome> {
    if trimmed.is_empty() || trimmed.contains("\"ready\":true") {
        return None;
    }
    let parsed = serde_json::from_str::<Value>(trimmed).ok()?;
    if parsed.get("id").and_then(|v| v.as_u64()) != Some(expected_id) {
        return None;
    }
    if parsed.get("ok").and_then(|v| v.as_bool()) == Some(true) {
        return Some(DirectInputOutcome::Completed);
    }
    let code = parsed
        .get("code")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            parsed
                .get("error")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or("windows_fast_input_failed");
    let partial = parsed.get("partial").and_then(|v| v.as_bool()) == Some(true)
        || code == DIRECT_INPUT_PARTIAL_DELIVERY_ERROR
        || code.contains(DIRECT_INPUT_PARTIAL_DELIVERY_ERROR);
    let timed_out =
        parsed.get("timedOut").and_then(|v| v.as_bool()) == Some(true) || code.contains("deadline_exceeded");
    if partial {
        return Some(DirectInputOutcome::Fatal {
            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
            timed_out,
            cancelled: false,
        });
    }
    if timed_out {
        return Some(DirectInputOutcome::Fatal {
            error: code.to_string(),
            timed_out: true,
            cancelled: false,
        });
    }
    Some(classify_windows_fast_input_precheck_error(code))
}

#[cfg(all(windows, not(test)))]
pub(super) struct WindowsFastInputClient {
    pub(super) instance_id: u64,
    pub(super) process: crate::remote_desktop::windows_session::ActiveUserProcessGuard,
    pub(super) stdin: tokio::net::windows::named_pipe::NamedPipeServer,
    pub(super) stdout: tokio::io::BufReader<tokio::net::windows::named_pipe::NamedPipeServer>,
    pub(super) next_id: u64,
    pub(super) pending_release_target_id: Option<u64>,
    pub(super) _ctl_drain: tokio::task::JoinHandle<()>,
    pub(super) _stderr_drain: tokio::task::JoinHandle<()>,
}

#[cfg(all(windows, not(test)))]
impl WindowsFastInputClient {
    pub(super) fn resolve_target_session_id() -> Option<u32> {
        use crate::remote_desktop::windows_session;
        if windows_session::is_service_process() {
            windows_session::resolve_active_desktop_user_session_id()
        } else {
            windows_session::current_process_session_id().ok()
        }
    }

    pub(super) async fn start(
        session_id: u32,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Self, DirectInputOutcome> {
        use crate::remote_desktop::windows_session;
        use tokio::io::AsyncBufReadExt;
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
        let ps_sys = PathBuf::from(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
        let exe_path = if ps_sys.is_file() {
            ps_sys
        } else {
            find_in_path_env(std::env::var("PATH").ok().as_deref(), "powershell.exe").unwrap_or(ps_sys)
        };
        let cmd_args = build_windows_fast_input_command_args();
        let spawned = tokio::select! {
            _ = wait_cancel_changed(cancel_rx) => {
                return Err(DirectInputOutcome::Fatal {
                    error: "authority_revoked".to_string(),
                    timed_out: false,
                    cancelled: true,
                });
            }
            res = tokio::time::timeout_at(
                tokio::time::Instant::from_std(deadline),
                if windows_session::is_service_process() {
                    futures_util::future::Either::Left(windows_session::spawn_piped_in_session(
                        session_id,
                        &exe_path,
                        &cmd_args,
                        None,
                        None,
                        true,
                        true,
                        &[],
                        deadline,
                    ))
                } else {
                    futures_util::future::Either::Right(windows_session::spawn_piped_in_current_session(
                        &exe_path,
                        &cmd_args,
                        None,
                        None,
                        true,
                        true,
                        &[],
                        deadline,
                    ))
                },
            ) => match res {
                Ok(Ok(s)) => s,
                Ok(Err(e)) => return Err(DirectInputOutcome::Fallback(e)),
                Err(_) => return Err(DirectInputOutcome::Fatal {
                    error: "deadline_exceeded".to_string(),
                    timed_out: true,
                    cancelled: false,
                }),
            },
        };
        let mut ctl = spawned.ctl;
        let ctl_drain = tokio::spawn(async move {
            let mut line = String::new();
            while matches!(ctl.read_line(&mut line).await, Ok(n) if n > 0) {
                line.clear();
            }
        });
        let mut err_pipe = spawned.stderr;
        let stderr_drain = tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut discard = [0u8; 1024];
            while matches!(err_pipe.read(&mut discard).await, Ok(n) if n > 0) {}
        });
        let Some(mut stdin) = spawned.stdin else {
            spawned.process.terminate();
            ctl_drain.abort();
            stderr_drain.abort();
            return Err(DirectInputOutcome::Fallback("windows_sendinput_stdin_missing".to_string()));
        };
        let mut stdout = tokio::io::BufReader::new(spawned.stdout);
        if let Err(outcome) = bootstrap_windows_fast_input_io(
            &mut stdin,
            &mut stdout,
            build_windows_sendinput_ps_script(),
            deadline,
            cancel_rx,
        )
        .await
        {
            spawned.process.terminate();
            ctl_drain.abort();
            stderr_drain.abort();
            return Err(outcome);
        }
        Ok(Self {
            instance_id: alloc_native_helper_instance_id(),
            process: spawned.process,
            stdin,
            stdout,
            next_id: 1,
            pending_release_target_id: None,
            _ctl_drain: ctl_drain,
            _stderr_drain: stderr_drain,
        })
    }

    pub(super) async fn active_instance_id(slot: &Arc<Mutex<Option<SessionBoundClient<Self>>>>) -> Option<u64> {
        let mut guard = slot.lock().await;
        let target_sid = Self::resolve_target_session_id();
        match reconcile_session_bound_slot(&mut guard, target_sid) {
            Ok(Some(stale)) => stale.terminate(),
            Ok(None) => {}
            Err(_) => {
                if let Some(stale) = guard.take() {
                    stale.client.terminate();
                }
                return None;
            }
        }
        guard.as_ref().map(|c| c.client.instance_id)
    }

    pub(super) async fn request_with_slot_inner(
        slot: &Arc<Mutex<Option<SessionBoundClient<Self>>>>,
        payload: Map<String, Value>,
        mutating_input: bool,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<(u64, String), DirectInputOutcome> {
        Self::request_with_slot_and_instance(slot, payload, mutating_input, deadline, cancel_rx)
            .await
            .map(|(_, id, line)| (id, line))
    }

    pub(super) async fn request_with_slot_and_instance(
        slot: &Arc<Mutex<Option<SessionBoundClient<Self>>>>,
        mut payload: Map<String, Value>,
        mutating_input: bool,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<(u64, u64, String), DirectInputOutcome> {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
        let mut guard = slot.lock().await;
        let target_sid = Self::resolve_target_session_id();
        match reconcile_session_bound_slot(&mut guard, target_sid) {
            Ok(Some(stale)) => stale.terminate(),
            Ok(None) => {}
            Err(outcome) => {
                if let Some(stale) = guard.take() {
                    stale.client.terminate();
                }
                return Err(outcome);
            }
        }
        let sid = target_sid.unwrap();
        if let Some(pending_tid) = guard
            .as_ref()
            .and_then(|c| c.client.pending_release_target_id)
        {
            let rel = {
                let c = guard.as_mut().unwrap();
                Self::send_cancel_release_and_await(&mut c.client, pending_tid).await
            };
            let (outcome, keep_alive) = map_cancel_release_outcome(rel, false, false);
            if keep_alive {
                // Keep the only live holder of _activeHeldKeys/_activeHeldMouseUpFlags
                // alive in the slot so a subsequent attempt can retry release.
                return Err(outcome);
            }
            if let Some(c) = guard.take() {
                c.client.terminate();
            }
            if rel != CancelReleaseOutcome::Released {
                return Err(outcome);
            }
        }
        if guard.is_none() {
            match Self::start(sid, deadline, cancel_rx).await {
                Ok(client) => {
                    *guard = Some(SessionBoundClient {
                        session_id: sid,
                        client,
                    });
                }
                Err(outcome) => return Err(outcome),
            }
        }
        if Self::resolve_target_session_id() != Some(sid) {
            if let Some(stale) = guard.take() {
                stale.client.terminate();
            }
            return Err(DirectInputOutcome::Fallback(
                "windows_session_changed_before_write".to_string(),
            ));
        }
        if cancel_rx.has_changed().unwrap_or(false) {
            return Err(DirectInputOutcome::Fatal {
                error: "authority_revoked".to_string(),
                timed_out: false,
                cancelled: true,
            });
        }
        let rem_ms = remaining_until(deadline).as_millis() as u64;
        if rem_ms == 0 {
            return Err(DirectInputOutcome::Fatal {
                error: "deadline_exceeded".to_string(),
                timed_out: true,
                cancelled: false,
            });
        }
        let client = &mut guard.as_mut().unwrap().client;
        let instance_id = client.instance_id;
        let id = client.next_id;
        client.next_id = client.next_id.saturating_add(1);
        payload.insert("id".to_string(), json!(id));
        payload.insert("timeoutMs".to_string(), json!(rem_ms));
        let Ok(mut line) = serde_json::to_string(&Value::Object(payload)) else {
            return Err(DirectInputOutcome::Fallback(
                "windows_fast_input_serialize_failed".to_string(),
            ));
        };
        line.push('\n');

        let write_res = tokio::select! {
            _ = wait_cancel_changed(cancel_rx) => {
                if let Some(c) = guard.take() {
                    c.client.terminate();
                }
                return Err(DirectInputOutcome::Fatal {
                    error: "authority_revoked".to_string(),
                    timed_out: false,
                    cancelled: true,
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
        match write_res {
            Ok(Ok(())) => {}
            Ok(Err(_)) => {
                if let Some(c) = guard.take() {
                    c.client.terminate();
                }
                return Err(DirectInputOutcome::Fallback(
                    "windows_fast_input_stdin_write_failed".to_string(),
                ));
            }
            Err(_) => {
                if let Some(c) = guard.take() {
                    c.client.terminate();
                }
                return Err(DirectInputOutcome::Fatal {
                    error: "deadline_exceeded".to_string(),
                    timed_out: true,
                    cancelled: false,
                });
            }
        }

        let mut resp_line = String::new();
        loop {
            resp_line.clear();
            let read_res = tokio::select! {
                _ = wait_cancel_changed(cancel_rx) => {
                    if mutating_input {
                        let rel = {
                            let c = guard.as_mut().unwrap();
                            Self::send_cancel_release_and_await(&mut c.client, id).await
                        };
                        let (outcome, keep_alive) = map_cancel_release_outcome(rel, false, true);
                        if keep_alive {
                            if let Some(c) = guard.as_mut() {
                                c.client.pending_release_target_id = Some(id);
                            }
                        } else if let Some(c) = guard.take() {
                            c.client.terminate();
                        }
                        return Err(outcome);
                    }
                    if let Some(c) = guard.take() {
                        c.client.terminate();
                    }
                    return Err(DirectInputOutcome::Fatal {
                        error: "authority_revoked".to_string(),
                        timed_out: false,
                        cancelled: true,
                    });
                }
                res = tokio::time::timeout_at(
                    tokio::time::Instant::from_std(deadline),
                    client.stdout.read_line(&mut resp_line),
                ) => res,
            };
            match read_res {
                Ok(Ok(0)) | Ok(Err(_)) => {
                    if let Some(c) = guard.take() {
                        c.client.terminate();
                    }
                    if mutating_input {
                        return Err(DirectInputOutcome::Fatal {
                            error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                            timed_out: false,
                            cancelled: false,
                        });
                    }
                    return Err(DirectInputOutcome::Fallback(
                        "windows_fast_read_eof".to_string(),
                    ));
                }
                Ok(Ok(_)) => {
                    let trimmed = resp_line.trim();
                    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                        if val.get("id").and_then(|v| v.as_u64()) == Some(id) {
                            if mutating_input {
                                let rec = {
                                    let c = guard.as_mut().unwrap();
                                    recover_windows_release_pending_response(
                                        &mut c.client.stdin,
                                        &mut c.client.stdout,
                                        &mut c.client.next_id,
                                        &mut c.client.pending_release_target_id,
                                        id,
                                        &val,
                                        Duration::from_millis(350),
                                        3,
                                    )
                                    .await
                                };
                                if let Err((outcome, keep_alive)) = rec {
                                    if !keep_alive {
                                        if let Some(c) = guard.take() {
                                            c.client.terminate();
                                        }
                                    }
                                    return Err(outcome);
                                }
                            }
                            return Ok((instance_id, id, trimmed.to_string()));
                        }
                    }
                }
                Err(_) => {
                    if mutating_input {
                        let rel = {
                            let c = guard.as_mut().unwrap();
                            Self::send_cancel_release_and_await(&mut c.client, id).await
                        };
                        let (outcome, keep_alive) = map_cancel_release_outcome(rel, true, false);
                        if keep_alive {
                            if let Some(c) = guard.as_mut() {
                                c.client.pending_release_target_id = Some(id);
                            }
                        } else if let Some(c) = guard.take() {
                            c.client.terminate();
                        }
                        return Err(outcome);
                    }
                    if let Some(c) = guard.take() {
                        c.client.terminate();
                    }
                    return Err(DirectInputOutcome::Fatal {
                        error: "deadline_exceeded".to_string(),
                        timed_out: true,
                        cancelled: false,
                    });
                }
            }
        }
    }

    pub(super) async fn send_cancel_release_and_await(client: &mut Self, orig_id: u64) -> CancelReleaseOutcome {
        cancel_release_with_bounded_retry(
            &mut client.stdin,
            &mut client.stdout,
            &mut client.next_id,
            orig_id,
            Duration::from_millis(350),
            3,
        )
        .await
    }

    pub(super) async fn request_with_slot(
        slot: &Arc<Mutex<Option<SessionBoundClient<Self>>>>,
        payload: Map<String, Value>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> DirectInputOutcome {
        match Self::request_with_slot_inner(slot, payload, true, deadline, cancel_rx).await {
            Ok((id, line)) => parse_windows_fast_input_response(&line, id)
                .unwrap_or_else(|| DirectInputOutcome::Fallback("windows_fast_input_failed".to_string())),
            Err(outcome) => outcome,
        }
    }

    pub(super) fn terminate(self) {
        self.process.terminate();
        self._ctl_drain.abort();
        self._stderr_drain.abort();
    }
}

#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum CancelReleaseOutcome {
    Released,
    ReleaseFailedAlive,
    AckTimedOut,
    Disconnected,
}

#[cfg(any(windows, test))]
pub(super) fn response_has_release_pending(val: &Value) -> bool {
    val.get("releasePending").and_then(|v| v.as_bool()) == Some(true)
}

#[cfg(any(windows, test))]
pub(super) fn map_cancel_release_outcome(
    rel: CancelReleaseOutcome,
    timed_out: bool,
    cancelled: bool,
) -> (DirectInputOutcome, bool) {
    match rel {
        CancelReleaseOutcome::Released => (
            DirectInputOutcome::Fatal {
                error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR.to_string(),
                timed_out,
                cancelled,
            },
            false,
        ),
        CancelReleaseOutcome::ReleaseFailedAlive | CancelReleaseOutcome::AckTimedOut => (
            DirectInputOutcome::Fatal {
                error: "direct_input_partial_delivery:release_incomplete".to_string(),
                timed_out,
                cancelled,
            },
            true,
        ),
        CancelReleaseOutcome::Disconnected => (
            DirectInputOutcome::Fatal {
                error: "direct_input_partial_delivery:release_incomplete".to_string(),
                timed_out,
                cancelled,
            },
            false,
        ),
    }
}

#[cfg(any(windows, test))]
pub(super) async fn await_windows_cancel_release_ack<W, R>(
    writer: &mut W,
    reader: &mut R,
    cancel_id: u64,
    target_id: u64,
    grace: Duration,
) -> CancelReleaseOutcome
where
    W: tokio::io::AsyncWrite + Unpin,
    R: tokio::io::AsyncBufRead + Unpin,
{
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
    let msg = format!(
        "{{\"action\":\"cancelRelease\",\"id\":{cancel_id},\"targetId\":{target_id}}}\n"
    );
    let grace_deadline = tokio::time::Instant::now() + grace;
    match tokio::time::timeout_at(grace_deadline, async {
        writer.write_all(msg.as_bytes()).await?;
        writer.flush().await
    })
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(_)) => return CancelReleaseOutcome::Disconnected,
        Err(_) => return CancelReleaseOutcome::AckTimedOut,
    }
    let mut buf = String::new();
    loop {
        buf.clear();
        match tokio::time::timeout_at(grace_deadline, reader.read_line(&mut buf)).await {
            Ok(Ok(n)) if n > 0 => {
                if let Ok(val) = serde_json::from_str::<Value>(buf.trim()) {
                    // Only accept the matching cancelRelease ack with released==true;
                    // ignore any late/racing response for target_id!
                    if val.get("id").and_then(|v| v.as_u64()) == Some(cancel_id)
                        && val.get("released").and_then(|v| v.as_bool()) == Some(true)
                    {
                        return if val.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                            CancelReleaseOutcome::Released
                        } else {
                            CancelReleaseOutcome::ReleaseFailedAlive
                        };
                    }
                }
            }
            Ok(Ok(_)) | Ok(Err(_)) => return CancelReleaseOutcome::Disconnected,
            Err(_) => return CancelReleaseOutcome::AckTimedOut,
        }
    }
}

