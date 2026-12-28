use super::*;

// ---------------------------------------------------------------------------
// shell_session1
// ---------------------------------------------------------------------------

#[derive(Default)]
pub(super) struct BoundedPipeBuffer {
    pub(super) bytes: Vec<u8>,
    pub(super) truncated: bool,
}

pub(super) async fn stream_bounded_async_pipe<R: AsyncRead + Unpin>(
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
pub(super) fn spawn_pipe_capture_task<R: AsyncRead + Unpin + Send + 'static>(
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
pub(super) fn spawn_empty_pipe_capture<R: AsyncRead + Unpin + Send + 'static>(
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

pub(super) fn take_pipe_buffer(shared: &Arc<std::sync::Mutex<BoundedPipeBuffer>>) -> (Vec<u8>, bool) {
    if let Ok(mut g) = shared.lock() {
        let bytes = std::mem::take(&mut g.bytes);
        let truncated = g.truncated;
        (bytes, truncated)
    } else {
        (Vec::new(), false)
    }
}

pub(super) struct AbortJoinOnDrop<T>(pub(super) Option<tokio::task::JoinHandle<T>>);

impl<T> AbortJoinOnDrop<T> {
    pub(super) fn abort_now(&mut self) {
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

pub(super) async fn finish_pipe_pair_until(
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
pub(super) struct ChildProcessCleanupGuard {
    pub(super) child: Option<tokio::process::Child>,
    #[cfg(unix)]
    pub(super) pid: u32,
}

#[cfg(not(windows))]
impl ChildProcessCleanupGuard {
    pub(super) fn new(child: tokio::process::Child) -> Self {
        #[cfg(unix)]
        let pid = child.id().unwrap_or(0);
        Self {
            child: Some(child),
            #[cfg(unix)]
            pid,
        }
    }

    pub(super) fn kill_tree_now(&mut self) {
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

pub(super) async fn run_shell_session1(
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

pub(super) async fn execute_shell_in_active_desktop(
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
pub(super) async fn spawn_and_collect_tokio_shell(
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

pub(super) fn truncate_str_to_json_budget(s: &str, max_json_bytes: usize) -> (String, bool) {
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

pub(super) fn format_shell_result(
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

pub(super) fn browser_executable_candidates(args: &Map<String, Value>) -> Vec<String> {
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

pub(super) fn is_executable_file(path: &Path) -> bool {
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

pub(super) fn join_lexical_dot_clean(base: &Path, rel: &Path) -> PathBuf {
    let mut out = base.to_path_buf();
    for comp in rel.components() {
        match comp {
            std::path::Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

pub(super) fn find_in_path_matching_with<F>(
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

pub(super) fn find_in_path_matching<F>(bin: &str, pred: F) -> Option<PathBuf>
where
    F: Fn(&Path) -> bool,
{
    let path_var = std::env::var_os("PATH")?;
    let cwd = std::env::current_dir().ok();
    find_in_path_matching_with(bin, Some(path_var.as_os_str()), cwd.as_deref(), pred)
}

pub(super) fn find_in_path(bin: &str) -> Option<PathBuf> {
    find_in_path_matching(bin, |_| true)
}

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) const SNAP_WRAPPER_MARKERS: &[&str] = &[
    "/snap/bin/",
    "/usr/bin/snap",
    "snap run",
    "snap install",
    "chromium snap",
    "firefox snap",
    "transitional package",
];

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) const MAX_SNAP_SYMLINK_HOPS: usize = 16;

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) fn matches_snap_path(candidate: &Path) -> bool {
    let s = candidate.to_string_lossy();
    s.starts_with("/snap/")
        || s.starts_with("/var/lib/snapd/snap/")
        || s == "/usr/bin/snap"
        || candidate.file_name().and_then(|n| n.to_str()) == Some("snap")
}

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) fn is_linux_snap_browser_wrapper(candidate: &Path) -> bool {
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
pub(super) enum UnixExecIdentity {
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
pub(super) fn current_unix_exec_identity(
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
pub(super) struct UnixPathTrustMeta {
    pub(super) uid: u32,
    pub(super) gid: u32,
    pub(super) mode: u32,
    pub(super) is_symlink: bool,
    pub(super) is_dir: bool,
    pub(super) is_file: bool,
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
pub(super) fn fs_trust_lstat(path: &Path) -> Option<UnixPathTrustMeta> {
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
pub(super) fn fs_eaccess_x_ok(path: &Path) -> bool {
    let Ok(c_path) = std::ffi::CString::new(path.as_os_str().to_string_lossy().as_bytes()) else {
        return false;
    };
    unsafe { libc::faccessat(libc::AT_FDCWD, c_path.as_ptr(), libc::X_OK, libc::AT_EACCESS) == 0 }
}

#[cfg(all(unix, any(target_os = "linux", test)))]
#[allow(dead_code)]
pub(super) fn can_uid_gid_mode_exec_or_traverse(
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
pub(super) fn can_identity_exec_or_traverse_with<FAccess>(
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
pub(super) fn ancestors_traversable_by_with<FLstat, FAccess>(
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
pub(super) fn is_usable_linux_auto_browser_with<FLstat, FCanon, FAccess>(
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
pub(super) fn is_usable_linux_auto_browser(candidate: &Path, exec_identity: &UnixExecIdentity) -> bool {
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
pub(super) fn is_trusted_owner(uid: u32, trusted_uid: Option<u32>) -> bool {
    match trusted_uid {
        None => true,
        Some(0) => uid == 0,
        Some(t) => uid == t || uid == 0,
    }
}

#[cfg(all(unix, any(target_os = "linux", test)))]
pub(super) fn lookup_unix_group_members_by_gid(gid: u32) -> Option<Vec<String>> {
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

