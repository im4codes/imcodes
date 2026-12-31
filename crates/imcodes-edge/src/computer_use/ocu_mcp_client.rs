use super::*;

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
    pub(super) async fn start(
        binary: PathBuf,
        owner_key: String,
        bound_user: Option<&str>,
        deadline: Instant,
        cancel_rx: &mut watch::Receiver<u64>,
    ) -> Result<Self, String> {
        Self::start_with_state_dir(binary, owner_key, bound_user, deadline, cancel_rx, None).await
    }

    #[cfg_attr(target_os = "linux", allow(dead_code))]
    pub(super) async fn start_with_state_dir(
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
    pub(super) async fn start_with_linux_context(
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
    pub(super) async fn start_with_linux_context_and_state_dir(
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
    pub(super) async fn start_for_test_allow_headless_linux(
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

    pub(super) async fn start_inner(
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

    pub(super) async fn spawn(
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

    pub(super) async fn write_line(&mut self, value: &Value, deadline: Instant) -> Result<(), String> {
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

    pub(super) async fn notify(&mut self, value: Value, deadline: Instant) {
        let _ = self.write_line(&value, deadline).await;
    }

    #[cfg(test)]
    pub(super) fn new_test_mock(owner_key: String, state_dir: Option<PathBuf>) -> Self {
        let (_tx, rx) = mpsc::unbounded_channel();
        Self {
            client_id: format!("ocu_test_mock_{}", OCU_CLIENT_SEQ.fetch_add(1, Ordering::Relaxed)),
            started_at: Instant::now(),
            binary: PathBuf::from("/test/mock-ocu"),
            owner_key,
            state_dir,
            #[cfg(target_os = "linux")]
            linux_uid: None,
            #[cfg(target_os = "linux")]
            linux_a11y_bus_epoch: 0,
            process: OcuProcessHandle::TestMock,
            stdin: None,
            line_rx: rx,
            next_id: 1,
            reader_task: None,
            stderr_task: None,
            exit_logged: true,
        }
    }

    pub(super) async fn request(
        &mut self,
        method: &str,
        params: Value,
        deadline: Instant,
    ) -> Result<Value, String> {
        #[cfg(test)]
        if method == "tools/call" {
            if let Some(hook) = ocu_call_test_hook_slot().lock().unwrap().clone() {
                let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                return hook(name, &args);
            }
        }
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
    pub(super) async fn close(&mut self) {
        self.close_with_reason("close").await;
    }

    pub(super) async fn close_with_reason(&mut self, close_reason: &'static str) {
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

pub(super) fn forwarded_ocu_args(tool: &str, args: &Map<String, Value>) -> Map<String, Value> {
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
                | "smooth"
                | "maxNodes"
                | "maxDepth"
                | "snapshotId"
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

pub(super) fn helper_tool_name(tool: &str) -> &str {
    if tool == "accessibility_tree" {
        "get_app_state"
    } else {
        tool
    }
}

pub(super) fn is_no_app_state_error(raw: &Value) -> bool {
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

pub(super) fn bound_state_text(text: &str, args: &Map<String, Value>) -> (String, bool) {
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
pub(super) enum TranscodeAbortReason {
    TimedOut,
    Canceled,
    Failed,
}

#[cfg_attr(not(any(target_os = "macos", target_os = "windows", test)), allow(dead_code))]
pub(super) async fn run_bounded_transcode_command(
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

pub(super) enum DesktopCompressOutcome {
    Encoded { data: String, mime: String, truncated: bool },
    Dropped { reason: TranscodeAbortReason },
    UnsupportedKeepSmall,
}

#[cfg(any(target_os = "windows", test))]
pub(super) fn windows_desktop_compress_ps_script() -> &'static str {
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
pub(super) fn windows_desktop_compress_ps_args() -> Vec<String> {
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

#[cfg(any(target_os = "macos", test))]
pub(super) struct TempScratchDirGuard(pub(super) Option<PathBuf>);

#[cfg(any(target_os = "macos", test))]
impl TempScratchDirGuard {
    pub(super) fn new(path: PathBuf) -> Self {
        Self(Some(path))
    }

    pub(super) fn path(&self) -> &Path {
        self.0.as_deref().expect("scratch guard path still held")
    }

    pub(super) async fn cleanup(mut self) {
        // Keep the guard armed across the await point so Drop still cleans the
        // scratch directory synchronously if the outer future is cancelled.
        if let Some(dir) = self.0.as_ref() {
            let _ = tokio::fs::remove_dir_all(dir).await;
            self.0 = None;
        }
    }
}

#[cfg(any(target_os = "macos", test))]
impl Drop for TempScratchDirGuard {
    fn drop(&mut self) {
        if let Some(dir) = self.0.take() {
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}

#[cfg(any(target_os = "macos", test))]
#[allow(clippy::too_many_arguments)]
pub(super) async fn transcode_image_with_tool_in_scratch(
    tool_path: &Path,
    scratch: PathBuf,
    raw_bytes: &[u8],
    format: &str,
    quality: i64,
    max_width: i64,
    webp_degraded: bool,
    deadline: Instant,
    cancel_rx: &mut watch::Receiver<u64>,
) -> DesktopCompressOutcome {
    if cancel_rx.has_changed().unwrap_or(false) {
        return DesktopCompressOutcome::Dropped { reason: TranscodeAbortReason::Canceled };
    }
    if remaining_until(deadline).is_zero() {
        return DesktopCompressOutcome::Dropped { reason: TranscodeAbortReason::TimedOut };
    }
    let scratch_guard = TempScratchDirGuard::new(scratch);
    if tokio::fs::create_dir_all(scratch_guard.path()).await.is_err() {
        return DesktopCompressOutcome::Dropped { reason: TranscodeAbortReason::Failed };
    }
    let in_path = scratch_guard.path().join("in.img");
    let outcome = if tokio::fs::write(&in_path, raw_bytes).await.is_err() {
        DesktopCompressOutcome::Dropped { reason: TranscodeAbortReason::Failed }
    } else {
        let mut probe_cmd = tokio::process::Command::new(tool_path);
        probe_cmd.arg("-g").arg("pixelWidth").arg(&in_path);
        let probe_res = run_bounded_transcode_command(probe_cmd, None, deadline, cancel_rx).await;
        match probe_res {
            Err(reason @ (TranscodeAbortReason::TimedOut | TranscodeAbortReason::Canceled)) => {
                DesktopCompressOutcome::Dropped { reason }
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
                    let out_path = scratch_guard.path().join(if fmt == "png" { "out.png" } else { "out.jpg" });
                    let mut cmd = tokio::process::Command::new(tool_path);
                    cmd.arg("-s").arg("format").arg(fmt);
                    if fmt == "jpeg" {
                        cmd.arg("-s").arg("formatOptions").arg(q.to_string());
                    }
                    if current_width.is_some_and(|w| w > mw) {
                        cmd.arg("--resampleWidth").arg(mw.to_string());
                    }
                    cmd.arg(&in_path).arg("--out").arg(&out_path);
                    match run_bounded_transcode_command(cmd, None, deadline, cancel_rx).await {
                        Err(reason @ (TranscodeAbortReason::TimedOut | TranscodeAbortReason::Canceled)) => {
                            final_out = Some(DesktopCompressOutcome::Dropped { reason });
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
                final_out.unwrap_or(DesktopCompressOutcome::Dropped { reason: TranscodeAbortReason::Failed })
            }
        }
    };
    scratch_guard.cleanup().await;
    outcome
}

pub(super) async fn compress_desktop_image_b64(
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
            DesktopCompressOutcome::Dropped { reason: TranscodeAbortReason::Failed }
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
        let raw_bytes = match BASE64_STANDARD.decode(data) {
            Ok(b) => b,
            Err(_) => return DesktopCompressOutcome::Dropped { reason: TranscodeAbortReason::Failed },
        };
        let scratch = std::env::temp_dir().join(format!("imcodes-ocu-img-{}", uuid::Uuid::new_v4()));
        return transcode_image_with_tool_in_scratch(
            Path::new("/usr/bin/sips"),
            scratch,
            &raw_bytes,
            format,
            quality,
            max_width,
            webp_degraded,
            deadline,
            cancel_rx,
        )
        .await;
    }

    #[cfg(target_os = "windows")]
    {
        if cancel_rx.has_changed().unwrap_or(false) {
            return DesktopCompressOutcome::Dropped { reason: TranscodeAbortReason::Canceled };
        }
        if remaining_until(deadline).is_zero() {
            return DesktopCompressOutcome::Dropped { reason: TranscodeAbortReason::TimedOut };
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
                return DesktopCompressOutcome::Dropped { reason: TranscodeAbortReason::Failed };
            }
            Err(reason) => return DesktopCompressOutcome::Dropped { reason },
            _ => return DesktopCompressOutcome::Dropped { reason: TranscodeAbortReason::Failed },
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (format, webp_degraded, quality, max_width, deadline, cancel_rx);
        DesktopCompressOutcome::UnsupportedKeepSmall
    }
}

