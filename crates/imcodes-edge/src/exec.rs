use serde_json::{json, Value};
use std::collections::HashMap;
#[cfg(unix)]
use std::os::unix::process::ExitStatusExt;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::{mpsc, watch, Mutex};

pub const MAX_CONCURRENT_EXEC: usize = 10;
pub const REMOTE_EXEC_MIN_TIMEOUT_MS: u64 = 1_000;
pub const REMOTE_EXEC_MAX_TIMEOUT_MS: u64 = 3_600_000;
pub const REMOTE_EXEC_DEFAULT_TIMEOUT_MS: u64 = 900_000;
pub const REMOTE_EXEC_MAX_OUTPUT_BYTES: usize = 1_000_000;
pub const REMOTE_EXEC_MAX_CHUNK_BYTES: usize = 65_536;
pub const REMOTE_EXEC_MAX_COMMAND_BYTES: usize = 1_000_000;
pub const REMOTE_EXEC_MAX_ERROR_BYTES: usize = 4_096;
pub const POST_KILL_PIPE_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
pub const POST_KILL_WAIT_TIMEOUT: Duration = Duration::from_secs(2);
#[cfg(windows)]
pub const TASKKILL_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone)]
pub struct MachineExecWorker {
    active: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
    pipe_drain_timeout: Duration,
    #[cfg(test)]
    pipe_drain_entered_tx: watch::Sender<usize>,
    #[cfg(test)]
    test_cleanup: Option<TestCleanupConfig>,
}

#[cfg(test)]
#[derive(Debug, Clone, Copy)]
struct TestCleanupConfig {
    taskkill_budget: Duration,
    reap_budget: Duration,
    simulate_pending_taskkill: bool,
    simulate_pending_target_wait: bool,
}

impl MachineExecWorker {
    pub fn new() -> Self {
        #[cfg(test)]
        let (pipe_drain_entered_tx, _) = watch::channel(0usize);
        Self {
            active: Arc::new(Mutex::new(HashMap::new())),
            pipe_drain_timeout: POST_KILL_PIPE_DRAIN_TIMEOUT,
            #[cfg(test)]
            pipe_drain_entered_tx,
            #[cfg(test)]
            test_cleanup: None,
        }
    }

    #[cfg(test)]
    fn with_pipe_drain_timeout_for_test(timeout: Duration) -> Self {
        let (pipe_drain_entered_tx, _) = watch::channel(0usize);
        Self {
            active: Arc::new(Mutex::new(HashMap::new())),
            pipe_drain_timeout: timeout,
            pipe_drain_entered_tx,
            test_cleanup: None,
        }
    }

    #[cfg(test)]
    fn with_test_cleanup_for_test(pipe_drain_timeout: Duration, cfg: TestCleanupConfig) -> Self {
        let (pipe_drain_entered_tx, _) = watch::channel(0usize);
        Self {
            active: Arc::new(Mutex::new(HashMap::new())),
            pipe_drain_timeout,
            pipe_drain_entered_tx,
            test_cleanup: Some(cfg),
        }
    }

    #[cfg(test)]
    async fn wait_for_pipe_drain_entered_for_test(&self) {
        let mut rx = self.pipe_drain_entered_tx.subscribe();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if *rx.borrow_and_update() > 0 {
                    return;
                }
                if rx.changed().await.is_err() {
                    return;
                }
            }
        })
        .await
        .expect("timed out waiting for exec task to enter post-exit pipe drain");
    }

    #[cfg(test)]
    async fn wait_until_idle_for_test(&self) {
        for _ in 0..50 {
            if self.active_count().await == 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(self.active_count().await, 0);
    }

    #[allow(dead_code)]
    pub async fn active_count(&self) -> usize {
        self.active.lock().await.len()
    }

    pub async fn cancel_all(&self) {
        let map = self.active.lock().await;
        for tx in map.values() {
            let _ = tx.send(true);
        }
    }

    pub async fn dispatch(
        &self,
        cmd: Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        mut auth_rx: watch::Receiver<bool>,
    ) {
        if !*auth_rx.borrow() {
            return;
        }
        let correlation_id = match cmd.get("correlationId").and_then(|v| v.as_str()) {
            Some(s) if !s.trim().is_empty() && s.len() <= 128 => s.to_string(),
            _ => return,
        };

        let (cancel_tx, cancel_rx) = watch::channel(false);
        {
            let mut active = self.active.lock().await;
            if active.len() >= MAX_CONCURRENT_EXEC || active.contains_key(&correlation_id) {
                if *auth_rx.borrow() {
                    let _ = outbound_tx.send(error_result(
                        &correlation_id,
                        if active.len() >= MAX_CONCURRENT_EXEC {
                            "busy"
                        } else {
                            "duplicate_correlation_id"
                        },
                        0,
                    ));
                }
                return;
            }
            active.insert(correlation_id.clone(), cancel_tx);
        }

        let worker = self.clone();
        let pipe_drain_timeout = self.pipe_drain_timeout;
        #[cfg(test)]
        let pipe_drain_entered_tx = self.pipe_drain_entered_tx.clone();
        #[cfg(test)]
        let test_cleanup = self.test_cleanup;
        tokio::spawn(async move {
            let result = execute_single_with_pipe_drain(
                &correlation_id,
                &cmd,
                outbound_tx.clone(),
                cancel_rx,
                &mut auth_rx,
                pipe_drain_timeout,
                #[cfg(test)]
                Some(&pipe_drain_entered_tx),
                #[cfg(test)]
                test_cleanup,
            )
            .await;
            worker.active.lock().await.remove(&correlation_id);
            if *auth_rx.borrow() {
                let _ = outbound_tx.send(result);
            }
        });
    }
}

async fn wait_cancelled(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow_and_update() {
            return;
        }
        if rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

async fn wait_auth_revoked(auth_rx: &mut watch::Receiver<bool>) {
    loop {
        if !*auth_rx.borrow_and_update() {
            return;
        }
        if auth_rx.changed().await.is_err() {
            return;
        }
    }
}

fn normalize_error_message(err: &str) -> &str {
    if err.is_empty() {
        return "unknown_error";
    }
    let end = floor_char_boundary(err, REMOTE_EXEC_MAX_ERROR_BYTES);
    if end == 0 {
        "unknown_error"
    } else {
        &err[..end]
    }
}

fn error_result(correlation_id: &str, err: &str, duration_ms: u64) -> Value {
    json!({
        "type": "machine.exec_result",
        "correlationId": correlation_id,
        "ok": false,
        "exitCode": Value::Null,
        "stdout": "",
        "stderr": "",
        "truncated": false,
        "timedOut": false,
        "durationMs": duration_ms,
        "error": normalize_error_message(err),
    })
}

fn clamp_timeout_ms(raw: Option<&Value>) -> u64 {
    match raw.and_then(|v| v.as_u64()) {
        Some(v) => v.clamp(REMOTE_EXEC_MIN_TIMEOUT_MS, REMOTE_EXEC_MAX_TIMEOUT_MS),
        None => REMOTE_EXEC_DEFAULT_TIMEOUT_MS,
    }
}

fn default_shell() -> &'static str {
    #[cfg(windows)]
    {
        "powershell"
    }
    #[cfg(not(windows))]
    {
        "sh"
    }
}

fn resolve_shell(cmd: &Value) -> Result<&str, &'static str> {
    match cmd.get("shell") {
        None | Some(Value::Null) => Ok(default_shell()),
        Some(Value::String(s)) => Ok(s.as_str()),
        Some(_) => Err("invalid_shell"),
    }
}

fn build_powershell_script(command: &str) -> String {
    format!(
        "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); \
         [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); \
         $OutputEncoding = [Console]::OutputEncoding; \
         try {{ chcp.com 65001 > $null }} catch {{}}; \
         $global:LASTEXITCODE = 0;\n{command}"
    )
}

const WINDOWS_CMD_BOOTSTRAP_ENV: &str = "IMCODES_EDGE_CMD";
const WINDOWS_CMD_BOOTSTRAP_RAW_ARG: &str =
    r#"chcp.com 65001 >nul 2>&1 & cmd.exe /d /s /c "!IMCODES_EDGE_CMD!""#;

#[cfg(test)]
fn build_shell_command(shell: &str, command: &str, cwd: Option<&str>) -> Result<Command, String> {
    build_shell_command_with_scope(
        shell,
        command,
        cwd,
        crate::service::systemd_transient_scope_config(),
    )
}

fn build_shell_command_with_scope(
    shell: &str,
    command: &str,
    cwd: Option<&str>,
    scope: Option<&crate::service::SystemdTransientScopeConfig>,
) -> Result<Command, String> {
    if command.contains('\0') {
        return Err("invalid_command".to_string());
    }
    let mut cmd = match shell {
        "bash" => {
            #[cfg(windows)]
            {
                let _ = scope;
                return Err("unsupported_shell:bash".to_string());
            }
            #[cfg(not(windows))]
            {
                let args = vec!["-c".to_string(), command.to_string()];
                let (prog, prog_args) =
                    crate::service::wrap_command_with_systemd_scope(scope, "bash", &args, &[]);
                let mut c = Command::new(prog);
                c.args(prog_args);
                c
            }
        }
        "sh" => {
            #[cfg(windows)]
            {
                let _ = scope;
                return Err("unsupported_shell:sh".to_string());
            }
            #[cfg(not(windows))]
            {
                let args = vec!["-c".to_string(), command.to_string()];
                let (prog, prog_args) =
                    crate::service::wrap_command_with_systemd_scope(scope, "sh", &args, &[]);
                let mut c = Command::new(prog);
                c.args(prog_args);
                c
            }
        }
        "powershell" => {
            let script = build_powershell_script(command);
            #[cfg(windows)]
            {
                let _ = scope;
                let mut c = Command::new("powershell.exe");
                c.args([
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-Command",
                    &script,
                ]);
                c.creation_flags(CREATE_NO_WINDOW);
                c
            }
            #[cfg(not(windows))]
            {
                let args = vec![
                    "-NoLogo".to_string(),
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-Command".to_string(),
                    script,
                ];
                let (prog, prog_args) =
                    crate::service::wrap_command_with_systemd_scope(scope, "pwsh", &args, &[]);
                let mut c = Command::new(prog);
                c.args(prog_args);
                c
            }
        }
        "cmd" => {
            #[cfg(not(windows))]
            {
                let _ = scope;
                return Err("unsupported_shell:cmd".to_string());
            }
            #[cfg(windows)]
            {
                let _ = scope;
                if command.trim().is_empty() {
                    return Err("invalid_command".to_string());
                }
                let mut c = Command::new("cmd.exe");
                c.args(["/d", "/v:on", "/c"]);
                c.raw_arg(WINDOWS_CMD_BOOTSTRAP_RAW_ARG);
                c.env(WINDOWS_CMD_BOOTSTRAP_ENV, command);
                c.creation_flags(CREATE_NO_WINDOW);
                c
            }
        }
        other => return Err(format!("invalid_shell:{other}")),
    };

    if let Some(dir) = cwd {
        let path = Path::new(dir);
        if !path.is_dir() {
            return Err("invalid_cwd".to_string());
        }
        cmd.current_dir(path);
    }

    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.env("LANG", "C.UTF-8");
    cmd.env("LC_ALL", "C.UTF-8");
    cmd.env("PYTHONUTF8", "1");
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.env("DOTNET_CLI_FORCE_UTF8_ENCODING", "1");

    #[cfg(unix)]
    unsafe {
        cmd.pre_exec(|| {
            libc::setpgid(0, 0);
            #[cfg(target_os = "linux")]
            {
                // Raise child oom_score_adj so OOM killer targets runaway commands before the
                // daemon or unrelated host workloads. Raw syscalls only (async-signal-safe).
                const PATH: &[u8] = b"/proc/self/oom_score_adj\0";
                const VAL: &[u8] = b"800";
                let fd = libc::open(
                    PATH.as_ptr().cast::<libc::c_char>(),
                    libc::O_WRONLY | libc::O_CLOEXEC,
                );
                if fd >= 0 {
                    let _ = libc::write(fd, VAL.as_ptr().cast::<libc::c_void>(), VAL.len());
                    let _ = libc::close(fd);
                }
            }
            Ok(())
        });
    }

    Ok(cmd)
}

trait ChildReapOps {
    fn start_kill_nonblocking(&mut self) -> std::io::Result<()>;
    fn wait_exit(
        &mut self,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<Output = std::io::Result<std::process::ExitStatus>> + Send + '_,
        >,
    >;
}

impl ChildReapOps for tokio::process::Child {
    fn start_kill_nonblocking(&mut self) -> std::io::Result<()> {
        self.start_kill()
    }

    fn wait_exit(
        &mut self,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<Output = std::io::Result<std::process::ExitStatus>> + Send + '_,
        >,
    > {
        Box::pin(self.wait())
    }
}

#[cfg(test)]
struct PendingWaitProcess<'a> {
    child: Option<&'a mut tokio::process::Child>,
    start_kill_calls: usize,
}

#[cfg(test)]
impl<'a> PendingWaitProcess<'a> {
    fn new(child: Option<&'a mut tokio::process::Child>) -> Self {
        Self {
            child,
            start_kill_calls: 0,
        }
    }
}

#[cfg(test)]
impl ChildReapOps for PendingWaitProcess<'_> {
    fn start_kill_nonblocking(&mut self) -> std::io::Result<()> {
        self.start_kill_calls += 1;
        if let Some(child) = self.child.as_mut() {
            child.start_kill()
        } else {
            Ok(())
        }
    }

    fn wait_exit(
        &mut self,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<Output = std::io::Result<std::process::ExitStatus>> + Send + '_,
        >,
    > {
        Box::pin(std::future::pending())
    }
}

async fn reap_child_with_budget<C: ChildReapOps + ?Sized>(
    child: &mut C,
    wait_budget: Option<Duration>,
    reap_budget: Duration,
) -> bool {
    if let Some(budget) = wait_budget {
        if tokio::time::timeout(budget, child.wait_exit())
            .await
            .is_ok()
        {
            return true;
        }
    }
    let _ = child.start_kill_nonblocking();
    tokio::time::timeout(reap_budget, child.wait_exit())
        .await
        .is_ok()
}

async fn kill_process_tree(
    child: &mut tokio::process::Child,
    #[cfg(test)] test_cleanup: Option<TestCleanupConfig>,
) {
    let reap_budget = {
        #[cfg(test)]
        {
            test_cleanup.map_or(POST_KILL_WAIT_TIMEOUT, |c| c.reap_budget)
        }
        #[cfg(not(test))]
        {
            POST_KILL_WAIT_TIMEOUT
        }
    };
    #[cfg(any(windows, test))]
    let taskkill_budget = {
        #[cfg(test)]
        {
            test_cleanup.map_or(
                {
                    #[cfg(windows)]
                    {
                        TASKKILL_TIMEOUT
                    }
                    #[cfg(not(windows))]
                    {
                        POST_KILL_WAIT_TIMEOUT
                    }
                },
                |c| c.taskkill_budget,
            )
        }
        #[cfg(not(test))]
        {
            TASKKILL_TIMEOUT
        }
    };

    if let Some(pid) = child.id() {
        #[cfg(unix)]
        unsafe {
            libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
        }
        #[cfg(windows)]
        {
            let mut kill_cmd = tokio::process::Command::new("taskkill");
            kill_cmd
                .args(["/F", "/T", "/PID", &pid.to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .creation_flags(CREATE_NO_WINDOW);
            if let Ok(mut kill_child) = kill_cmd.spawn() {
                reap_child_with_budget(&mut kill_child, Some(taskkill_budget), reap_budget).await;
            }
        }
    }

    #[cfg(test)]
    if let Some(cfg) = test_cleanup {
        if cfg.simulate_pending_taskkill {
            let mut pending_tk = PendingWaitProcess::new(None);
            let tk_reaped =
                reap_child_with_budget(&mut pending_tk, Some(taskkill_budget), reap_budget).await;
            assert!(!tk_reaped);
            assert_eq!(pending_tk.start_kill_calls, 1);
        }
        if cfg.simulate_pending_target_wait {
            let mut pending_target = PendingWaitProcess::new(Some(child));
            let target_reaped =
                reap_child_with_budget(&mut pending_target, None, reap_budget).await;
            assert!(!target_reaped);
            assert_eq!(pending_target.start_kill_calls, 1);
            return;
        }
    }

    reap_child_with_budget(child, None, reap_budget).await;
}

struct StreamCapture {
    text: String,
    truncated: bool,
}

async fn await_stream_capture(
    mut handle: tokio::task::JoinHandle<StreamCapture>,
    drain_timeout: Option<Duration>,
) -> StreamCapture {
    match drain_timeout {
        None => handle.await.unwrap_or(StreamCapture {
            text: String::new(),
            truncated: false,
        }),
        Some(limit) => match tokio::time::timeout(limit, &mut handle).await {
            Ok(res) => res.unwrap_or(StreamCapture {
                text: String::new(),
                truncated: false,
            }),
            Err(_) => {
                handle.abort();
                let _ = handle.await;
                StreamCapture {
                    text: String::new(),
                    truncated: true,
                }
            }
        },
    }
}

async fn pump_stream<R: AsyncRead + Unpin>(
    mut reader: R,
    stream_name: &'static str,
    correlation_id: String,
    outbound_tx: mpsc::UnboundedSender<Value>,
    seq_counter: Arc<Mutex<u64>>,
    auth_rx: watch::Receiver<bool>,
) -> StreamCapture {
    let mut raw_buf = [0u8; 32 * 1024];
    let mut pending: Vec<u8> = Vec::new();
    let mut acc = String::new();
    let mut total_bytes = 0usize;
    let mut truncated = false;

    loop {
        let n = match reader.read(&mut raw_buf).await {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => break,
        };
        if truncated || !*auth_rx.borrow() {
            // Drain remaining pipe data without allocating unbounded memory so child won't block.
            continue;
        }
        pending.extend_from_slice(&raw_buf[..n]);

        while !pending.is_empty() && !truncated {
            let take = find_valid_utf8_prefix_len(&pending, REMOTE_EXEC_MAX_CHUNK_BYTES);
            if take == 0 {
                // Incomplete multi-byte UTF-8 char at tail; wait for more bytes unless invalid > 4 bytes.
                if pending.len() < 4 {
                    break;
                }
                // Decode with replacement for invalid sequence prefix
                let s = String::from_utf8_lossy(&pending).into_owned();
                pending.clear();
                forward_text_pieces(
                    &s,
                    stream_name,
                    &correlation_id,
                    &outbound_tx,
                    &seq_counter,
                    &auth_rx,
                    &mut acc,
                    &mut total_bytes,
                    &mut truncated,
                )
                .await;
                break;
            }
            let slice = pending.drain(..take).collect::<Vec<u8>>();
            let text = String::from_utf8_lossy(&slice).into_owned();
            forward_text_pieces(
                &text,
                stream_name,
                &correlation_id,
                &outbound_tx,
                &seq_counter,
                &auth_rx,
                &mut acc,
                &mut total_bytes,
                &mut truncated,
            )
            .await;
        }
    }

    if !pending.is_empty() && !truncated && *auth_rx.borrow() {
        let text = String::from_utf8_lossy(&pending).into_owned();
        forward_text_pieces(
            &text,
            stream_name,
            &correlation_id,
            &outbound_tx,
            &seq_counter,
            &auth_rx,
            &mut acc,
            &mut total_bytes,
            &mut truncated,
        )
        .await;
    }

    StreamCapture {
        text: acc,
        truncated,
    }
}

fn find_valid_utf8_prefix_len(buf: &[u8], max_len: usize) -> usize {
    let limit = buf.len().min(max_len);
    match std::str::from_utf8(&buf[..limit]) {
        Ok(_) => limit,
        Err(e) => {
            if e.valid_up_to() > 0 {
                e.valid_up_to()
            } else if e.error_len().is_some() {
                // Invalid sequence right at byte 0; consume whole prefix via lossy
                limit
            } else {
                // Incomplete multibyte sequence starting at byte 0
                0
            }
        }
    }
}

fn floor_char_boundary(s: &str, max_bytes: usize) -> usize {
    if s.len() <= max_bytes {
        return s.len();
    }
    let mut idx = max_bytes;
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

#[allow(clippy::too_many_arguments)]
async fn forward_text_pieces(
    text: &str,
    stream_name: &'static str,
    correlation_id: &str,
    outbound_tx: &mpsc::UnboundedSender<Value>,
    seq_counter: &Arc<Mutex<u64>>,
    auth_rx: &watch::Receiver<bool>,
    acc: &mut String,
    total_bytes: &mut usize,
    truncated: &mut bool,
) {
    let mut offset = 0usize;
    while offset < text.len() && !*truncated {
        if !*auth_rx.borrow() {
            *truncated = true;
            break;
        }
        let remaining_cap = REMOTE_EXEC_MAX_OUTPUT_BYTES.saturating_sub(*total_bytes);
        if remaining_cap == 0 {
            *truncated = true;
            break;
        }
        let max_slice = remaining_cap.min(REMOTE_EXEC_MAX_CHUNK_BYTES);
        let rel = floor_char_boundary(&text[offset..], max_slice);
        if rel == 0 {
            *truncated = true;
            break;
        }
        let piece = &text[offset..offset + rel];
        *total_bytes += piece.len();
        acc.push_str(piece);

        let mut seq_guard = seq_counter.lock().await;
        let seq = *seq_guard;
        *seq_guard += 1;
        drop(seq_guard);

        if *auth_rx.borrow() {
            let _ = outbound_tx.send(json!({
                "type": "machine.exec_chunk",
                "correlationId": correlation_id,
                "seq": seq,
                "stream": stream_name,
                "chunk": piece,
            }));
        }

        offset += rel;
        if *total_bytes >= REMOTE_EXEC_MAX_OUTPUT_BYTES && offset < text.len() {
            *truncated = true;
        }
    }
}

#[allow(dead_code)]
async fn execute_single(
    correlation_id: &str,
    cmd: &Value,
    outbound_tx: mpsc::UnboundedSender<Value>,
    cancel_rx: watch::Receiver<bool>,
    auth_rx: &mut watch::Receiver<bool>,
) -> Value {
    execute_single_with_pipe_drain(
        correlation_id,
        cmd,
        outbound_tx,
        cancel_rx,
        auth_rx,
        POST_KILL_PIPE_DRAIN_TIMEOUT,
        #[cfg(test)]
        None,
        #[cfg(test)]
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn execute_single_with_pipe_drain(
    correlation_id: &str,
    cmd: &Value,
    outbound_tx: mpsc::UnboundedSender<Value>,
    mut cancel_rx: watch::Receiver<bool>,
    auth_rx: &mut watch::Receiver<bool>,
    pipe_drain_timeout: Duration,
    #[cfg(test)] pipe_drain_entered_tx: Option<&watch::Sender<usize>>,
    #[cfg(test)] test_cleanup: Option<TestCleanupConfig>,
) -> Value {
    if !*auth_rx.borrow() {
        return error_result(correlation_id, "cancelled", 0);
    }
    let started = Instant::now();
    let shell = match resolve_shell(cmd) {
        Ok(s) => s,
        Err(e) => return error_result(correlation_id, e, 0),
    };
    let command = match cmd.get("command").and_then(|v| v.as_str()) {
        Some(c) if c.len() <= REMOTE_EXEC_MAX_COMMAND_BYTES => c,
        _ => return error_result(correlation_id, "invalid_command", 0),
    };
    let cwd = cmd.get("cwd").and_then(|v| v.as_str());
    let timeout_ms = clamp_timeout_ms(cmd.get("timeoutMs"));

    let scope = crate::service::systemd_transient_scope_config_async().await;
    let mut process_cmd = match build_shell_command_with_scope(shell, command, cwd, scope) {
        Ok(c) => c,
        Err(e) => return error_result(correlation_id, &e, started.elapsed().as_millis() as u64),
    };

    let mut child = match process_cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return error_result(
                correlation_id,
                &format!("spawn_failed:{e}"),
                started.elapsed().as_millis() as u64,
            )
        }
    };

    let stdout_pipe = child.stdout.take().expect("piped stdout");
    let stderr_pipe = child.stderr.take().expect("piped stderr");
    let seq_counter = Arc::new(Mutex::new(0u64));

    let stdout_task = tokio::spawn(pump_stream(
        stdout_pipe,
        "stdout",
        correlation_id.to_string(),
        outbound_tx.clone(),
        seq_counter.clone(),
        auth_rx.clone(),
    ));
    let stderr_task = tokio::spawn(pump_stream(
        stderr_pipe,
        "stderr",
        correlation_id.to_string(),
        outbound_tx,
        seq_counter,
        auth_rx.clone(),
    ));

    let mut timed_out = false;
    let mut cancelled = false;
    let mut wait_error: Option<String> = None;
    let overall_deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);

    let exit_status = tokio::select! {
        res = child.wait() => match res {
            Ok(status) => Some(status),
            Err(e) => {
                wait_error = Some(format!("wait_failed:{e}"));
                None
            }
        },
        _ = tokio::time::sleep_until(overall_deadline) => {
            timed_out = true;
            kill_process_tree(
                &mut child,
                #[cfg(test)]
                test_cleanup,
            )
            .await;
            None
        }
        _ = wait_cancelled(&mut cancel_rx) => {
            cancelled = true;
            kill_process_tree(
                &mut child,
                #[cfg(test)]
                test_cleanup,
            )
            .await;
            None
        }
        _ = wait_auth_revoked(auth_rx) => {
            cancelled = true;
            kill_process_tree(
                &mut child,
                #[cfg(test)]
                test_cleanup,
            )
            .await;
            None
        }
    };

    let (stdout_cap, stderr_cap) = if timed_out || cancelled {
        tokio::join!(
            await_stream_capture(stdout_task, Some(pipe_drain_timeout)),
            await_stream_capture(stderr_task, Some(pipe_drain_timeout)),
        )
    } else {
        #[cfg(test)]
        if let Some(tx) = pipe_drain_entered_tx {
            tx.send_modify(|n| *n += 1);
        }
        let remaining = overall_deadline.saturating_duration_since(tokio::time::Instant::now());
        let drain_deadline = tokio::time::Instant::now() + remaining.min(pipe_drain_timeout);
        let (mut stdout_task, mut stderr_task) = (stdout_task, stderr_task);
        let mut stdout_done: Option<StreamCapture> = None;
        let mut stderr_done: Option<StreamCapture> = None;
        while stdout_done.is_none() || stderr_done.is_none() {
            tokio::select! {
                res = &mut stdout_task, if stdout_done.is_none() => {
                    stdout_done = Some(res.unwrap_or(StreamCapture { text: String::new(), truncated: false }));
                }
                res = &mut stderr_task, if stderr_done.is_none() => {
                    stderr_done = Some(res.unwrap_or(StreamCapture { text: String::new(), truncated: false }));
                }
                _ = tokio::time::sleep_until(drain_deadline) => {
                    if stdout_done.is_none() {
                        stdout_task.abort();
                        let _ = (&mut stdout_task).await;
                        stdout_done = Some(StreamCapture { text: String::new(), truncated: true });
                    }
                    if stderr_done.is_none() {
                        stderr_task.abort();
                        let _ = (&mut stderr_task).await;
                        stderr_done = Some(StreamCapture { text: String::new(), truncated: true });
                    }
                }
                _ = wait_cancelled(&mut cancel_rx) => {
                    cancelled = true;
                    kill_process_tree(
                        &mut child,
                        #[cfg(test)]
                        test_cleanup,
                    )
                    .await;
                    if stdout_done.is_none() {
                        stdout_task.abort();
                        let _ = (&mut stdout_task).await;
                        stdout_done = Some(StreamCapture { text: String::new(), truncated: true });
                    }
                    if stderr_done.is_none() {
                        stderr_task.abort();
                        let _ = (&mut stderr_task).await;
                        stderr_done = Some(StreamCapture { text: String::new(), truncated: true });
                    }
                }
                _ = wait_auth_revoked(auth_rx) => {
                    cancelled = true;
                    kill_process_tree(
                        &mut child,
                        #[cfg(test)]
                        test_cleanup,
                    )
                    .await;
                    if stdout_done.is_none() {
                        stdout_task.abort();
                        let _ = (&mut stdout_task).await;
                        stdout_done = Some(StreamCapture { text: String::new(), truncated: true });
                    }
                    if stderr_done.is_none() {
                        stderr_task.abort();
                        let _ = (&mut stderr_task).await;
                        stderr_done = Some(StreamCapture { text: String::new(), truncated: true });
                    }
                }
            }
        }
        (
            stdout_done.unwrap_or(StreamCapture {
                text: String::new(),
                truncated: false,
            }),
            stderr_done.unwrap_or(StreamCapture {
                text: String::new(),
                truncated: false,
            }),
        )
    };

    let duration_ms = started.elapsed().as_millis() as u64;
    let truncated = stdout_cap.truncated || stderr_cap.truncated;
    let exit_code = exit_status.and_then(|s| s.code());
    #[cfg(unix)]
    let signal = exit_status.and_then(|s| s.signal());
    #[cfg(not(unix))]
    let signal: Option<i32> = None;

    build_exec_result(
        correlation_id,
        stdout_cap.text,
        stderr_cap.text,
        truncated,
        timed_out,
        cancelled,
        wait_error.as_deref(),
        exit_code,
        signal,
        duration_ms,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_exec_result(
    correlation_id: &str,
    stdout: String,
    stderr: String,
    truncated: bool,
    timed_out: bool,
    cancelled: bool,
    wait_error: Option<&str>,
    exit_code: Option<i32>,
    signal: Option<i32>,
    duration_ms: u64,
) -> Value {
    let failure_error: Option<String> = if timed_out {
        Some("timeout".to_string())
    } else if cancelled {
        Some("cancelled".to_string())
    } else if let Some(err) = wait_error {
        Some(err.to_string())
    } else if exit_code.is_some() {
        None
    } else if let Some(sig) = signal {
        Some(format!("process terminated by signal {sig}"))
    } else {
        Some("process terminated without exit code".to_string())
    };

    let (ok, reported_exit_code) = if failure_error.is_none() {
        (true, exit_code)
    } else {
        (false, None)
    };

    let mut result = json!({
        "type": "machine.exec_result",
        "correlationId": correlation_id,
        "ok": ok,
        "exitCode": reported_exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "truncated": truncated,
        "timedOut": timed_out,
        "durationMs": duration_ms,
    });

    if let Some(err) = failure_error {
        result["error"] = json!(normalize_error_message(&err));
    }

    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn executes_shell_and_streams_utf8_chunks() {
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        #[cfg(windows)]
        let (shell, cmd_str) = ("cmd", "echo hello-edge-测试");
        #[cfg(not(windows))]
        let (shell, cmd_str) = ("sh", "printf 'hello-edge-测试\\n'");

        let (_auth_tx, auth_rx) = watch::channel(true);
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-1",
                    "shell": shell,
                    "command": cmd_str,
                    "timeoutMs": 30_000
                }),
                tx,
                auth_rx,
            )
            .await;

        let mut chunks = Vec::new();
        let mut final_msg = None;
        while let Some(msg) = rx.recv().await {
            if msg["type"] == "machine.exec_result" {
                final_msg = Some(msg);
                break;
            }
            chunks.push(msg);
        }
        let res = final_msg.expect("result");
        assert_eq!(res["ok"], true, "exec_result failed: {res:?}");
        assert_eq!(res["exitCode"], 0, "exec_result exitCode: {res:?}");
        assert!(res["stdout"].as_str().unwrap().contains("hello-edge-测试"));
        assert!(!chunks.is_empty());
        assert_eq!(chunks[0]["seq"], 0);
        worker.wait_until_idle_for_test().await;
    }

    #[tokio::test]
    async fn kills_process_group_on_timeout_and_enforces_cap() {
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        #[cfg(not(windows))]
        let (shell, cmd_str) = ("sh", "sleep 10");
        #[cfg(windows)]
        let (shell, cmd_str) = ("cmd", "ping -n 15 127.0.0.1 >nul");

        let (_auth_tx, auth_rx) = watch::channel(true);
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-timeout",
                    "shell": shell,
                    "command": cmd_str,
                    "timeoutMs": 1000
                }),
                tx,
                auth_rx,
            )
            .await;

        let mut res = None;
        while let Some(msg) = rx.recv().await {
            if msg["type"] == "machine.exec_result" {
                res = Some(msg);
                break;
            }
        }
        let res = res.unwrap();
        assert_eq!(res["ok"], false);
        assert_eq!(res["timedOut"], true);
        assert_eq!(res["error"], "timeout");
    }

    #[tokio::test]
    async fn enforces_concurrency_cap_of_10_with_busy() {
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        #[cfg(not(windows))]
        let (shell, cmd_str) = ("sh", "sleep 2");
        #[cfg(windows)]
        let (shell, cmd_str) = ("cmd", "ping -n 4 127.0.0.1 >nul");

        let (_auth_tx, auth_rx) = watch::channel(true);
        for i in 0..10 {
            worker
                .dispatch(
                    json!({
                        "type": "machine.exec",
                        "correlationId": format!("busy-{i}"),
                        "shell": shell,
                        "command": cmd_str,
                        "timeoutMs": 15_000
                    }),
                    tx.clone(),
                    auth_rx.clone(),
                )
                .await;
        }
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "busy-11",
                    "shell": shell,
                    "command": cmd_str,
                    "timeoutMs": 15_000
                }),
                tx,
                auth_rx,
            )
            .await;

        let mut saw_busy = false;
        while let Some(msg) = rx.recv().await {
            if msg["type"] == "machine.exec_result" && msg["correlationId"] == "busy-11" {
                assert_eq!(msg["ok"], false);
                assert_eq!(msg["error"], "busy");
                saw_busy = true;
                break;
            }
        }
        assert!(saw_busy);
        worker.cancel_all().await;
    }

    #[test]
    fn chunks_multibyte_utf8_safely_at_char_boundaries() {
        let text = "😀".repeat(20_000); // 80,000 bytes (> 65,536)
        let boundary = floor_char_boundary(&text, REMOTE_EXEC_MAX_CHUNK_BYTES);
        assert!(boundary <= REMOTE_EXEC_MAX_CHUNK_BYTES);
        assert_eq!(boundary % 4, 0);
    }

    #[tokio::test]
    async fn revoked_session_kills_active_exec_and_suppresses_late_output() {
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (auth_tx, auth_rx) = watch::channel(true);
        #[cfg(not(windows))]
        let (shell, cmd_str) = ("sh", "sleep 5 && echo should-not-appear");
        #[cfg(windows)]
        let (shell, cmd_str) = ("cmd", "ping -n 6 127.0.0.1 >nul && echo should-not-appear");

        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-rev-exec",
                    "shell": shell,
                    "command": cmd_str,
                    "timeoutMs": 10_000
                }),
                tx,
                auth_rx,
            )
            .await;

        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(worker.active_count().await, 1);
        let _ = auth_tx.send(false);

        for _ in 0..30 {
            if worker.active_count().await == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(worker.active_count().await, 0);
        assert!(
            rx.try_recv().is_err(),
            "revoked session must suppress final exec_result"
        );
    }

    #[tokio::test]
    async fn await_stream_capture_aborts_open_pipe_after_timeout() {
        use tokio::io::AsyncWriteExt;

        let (mut writer, reader) = tokio::io::duplex(1024);
        let (tx, _rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        let seq = Arc::new(Mutex::new(0));

        // Simulate a detached grandchild holding the write end open without closing it.
        let handle = tokio::spawn(pump_stream(
            reader,
            "stdout",
            "corr-pipe-leak".to_string(),
            tx,
            seq,
            auth_rx,
        ));

        let started = Instant::now();
        let cap = await_stream_capture(handle, Some(Duration::from_millis(50))).await;
        assert!(started.elapsed() < Duration::from_millis(500));
        assert!(cap.text.is_empty());
        assert!(cap.truncated);
        // Reader handle must have been aborted & dropped, closing our duplex read end.
        assert!(writer.write_all(b"after-abort").await.is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn normal_exit_with_detached_pipe_holder_converges_marks_truncated_and_frees_slot() {
        let worker =
            MachineExecWorker::with_pipe_drain_timeout_for_test(Duration::from_millis(120));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // Parent sh outputs and exits 0 immediately while background grandchild holds stdout/stderr open.
        let started = Instant::now();
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-normal-pipe-leak",
                    "shell": "sh",
                    "command": "printf 'parent-done\\n'; (sleep 2) &",
                    "timeoutMs": 5_000
                }),
                tx,
                auth_rx,
            )
            .await;

        let mut chunks = String::new();
        let mut final_msg = None;
        while let Some(msg) = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("must converge well before grandchild or timeoutMs")
        {
            if msg["type"] == "machine.exec_result" {
                final_msg = Some(msg);
                break;
            }
            if msg["type"] == "machine.exec_chunk" {
                chunks.push_str(msg["chunk"].as_str().unwrap_or(""));
            }
        }
        let res = final_msg.expect("exec_result");
        assert!(started.elapsed() < Duration::from_millis(1_500));
        assert_eq!(res["ok"], true);
        assert_eq!(res["exitCode"], 0);
        assert_eq!(res["timedOut"], false);
        assert_eq!(res["truncated"], true);
        assert!(chunks.contains("parent-done"));
        worker.wait_until_idle_for_test().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn normal_exit_pipe_drain_converges_on_cancel_and_auth_revocation() {
        // 1) Cancellation during open-pipe drain after parent exit converges immediately.
        let worker_cancel =
            MachineExecWorker::with_pipe_drain_timeout_for_test(Duration::from_secs(5));
        let (tx1, mut rx1) = mpsc::unbounded_channel();
        let (_auth_tx1, auth_rx1) = watch::channel(true);
        worker_cancel
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-drain-cancel",
                    "shell": "sh",
                    "command": "(sleep 2) &",
                    "timeoutMs": 10_000
                }),
                tx1,
                auth_rx1,
            )
            .await;

        worker_cancel.wait_for_pipe_drain_entered_for_test().await;
        worker_cancel.cancel_all().await;
        let msg = tokio::time::timeout(Duration::from_secs(1), rx1.recv())
            .await
            .expect("cancel during drain must converge immediately")
            .expect("exec_result");
        assert_eq!(msg["type"], "machine.exec_result");
        assert_eq!(msg["ok"], false);
        assert!(msg["exitCode"].is_null());
        assert_eq!(msg["error"], "cancelled");
        assert_eq!(msg["truncated"], true);
        worker_cancel.wait_until_idle_for_test().await;

        // 2) Auth revocation during open-pipe drain suppresses final result and frees slot.
        let worker_auth =
            MachineExecWorker::with_pipe_drain_timeout_for_test(Duration::from_secs(5));
        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let (auth_tx2, auth_rx2) = watch::channel(true);
        worker_auth
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-drain-auth-rev",
                    "shell": "sh",
                    "command": "(sleep 2) &",
                    "timeoutMs": 10_000
                }),
                tx2,
                auth_rx2,
            )
            .await;
        worker_auth.wait_for_pipe_drain_entered_for_test().await;
        let _ = auth_tx2.send(false);
        worker_auth.wait_until_idle_for_test().await;
        assert!(rx2.try_recv().is_err());
    }

    #[tokio::test]
    async fn timeout_kills_runaway_process_and_releases_exec_slot() {
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        #[cfg(not(windows))]
        let (shell, cmd_str) = ("sh", "sleep 5");
        #[cfg(windows)]
        let (shell, cmd_str) = ("cmd", "ping -n 6 127.0.0.1 >nul");

        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-timeout-slot",
                    "shell": shell,
                    "command": cmd_str,
                    "timeoutMs": REMOTE_EXEC_MIN_TIMEOUT_MS
                }),
                tx,
                auth_rx,
            )
            .await;

        let mut got_timeout = false;
        while let Some(msg) = rx.recv().await {
            if msg["type"] == "machine.exec_result" && msg["correlationId"] == "corr-timeout-slot" {
                assert_eq!(msg["ok"], false);
                assert_eq!(msg["timedOut"], true);
                assert_eq!(msg["error"], "timeout");
                got_timeout = true;
                break;
            }
        }
        assert!(got_timeout);
        for _ in 0..20 {
            if worker.active_count().await == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(worker.active_count().await, 0);
    }

    #[test]
    fn resolves_shell_and_validates_supported_shells_without_spawning() {
        assert_eq!(resolve_shell(&json!({})), Ok(default_shell()));
        assert_eq!(
            resolve_shell(&json!({ "shell": null })),
            Ok(default_shell())
        );
        assert_eq!(
            resolve_shell(&json!({ "shell": "powershell" })),
            Ok("powershell")
        );
        assert_eq!(resolve_shell(&json!({ "shell": "" })), Ok(""));
        assert_eq!(resolve_shell(&json!({ "shell": "zsh" })), Ok("zsh"));
        assert_eq!(
            resolve_shell(&json!({ "shell": 123 })),
            Err("invalid_shell")
        );
        assert_eq!(
            resolve_shell(&json!({ "shell": true })),
            Err("invalid_shell")
        );
        assert_eq!(
            resolve_shell(&json!({ "shell": ["sh"] })),
            Err("invalid_shell")
        );

        assert!(build_shell_command(default_shell(), "echo ok", None).is_ok());
        assert_eq!(
            build_shell_command("", "echo ok", None).unwrap_err(),
            "invalid_shell:"
        );
        assert_eq!(
            build_shell_command("zsh", "echo ok", None).unwrap_err(),
            "invalid_shell:zsh"
        );
    }

    #[tokio::test]
    async fn defaults_absent_or_null_shell_and_rejects_invalid_or_non_string_shells() {
        let worker = MachineExecWorker::new();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // 1. Omitted shell defaults to OS default (`sh` on non-Windows, `powershell` on Windows).
        // Use a generous 60s timeout because cold-starting Windows PowerShell under parallel CI can exceed 5s.
        let (tx_omitted, mut rx_omitted) = mpsc::unbounded_channel();
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-shell-omitted",
                    "command": "echo ok-omitted",
                    "timeoutMs": 60_000
                }),
                tx_omitted,
                auth_rx.clone(),
            )
            .await;
        let mut omitted_result = None;
        while let Some(msg) = rx_omitted.recv().await {
            if msg["type"] == "machine.exec_result" && msg["correlationId"] == "corr-shell-omitted"
            {
                omitted_result = Some(msg);
                break;
            }
        }
        let omitted_res = omitted_result.expect("omitted shell result");
        assert_eq!(
            omitted_res["ok"], true,
            "omitted shell failed: {omitted_res:?}"
        );
        assert_eq!(
            omitted_res["exitCode"], 0,
            "omitted shell exitCode: {omitted_res:?}"
        );

        // 2. Explicit null shell also defaults cleanly
        let (tx_null, mut rx_null) = mpsc::unbounded_channel();
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-shell-null",
                    "shell": null,
                    "command": "echo ok-null",
                    "timeoutMs": 60_000
                }),
                tx_null,
                auth_rx.clone(),
            )
            .await;
        let mut null_result = None;
        while let Some(msg) = rx_null.recv().await {
            if msg["type"] == "machine.exec_result" && msg["correlationId"] == "corr-shell-null" {
                null_result = Some(msg);
                break;
            }
        }
        let null_res = null_result.expect("null shell result");
        assert_eq!(null_res["ok"], true, "null shell failed: {null_res:?}");
        assert_eq!(null_res["exitCode"], 0, "null shell exitCode: {null_res:?}");

        // 3. Empty string "", unknown string "zsh", and non-string shell 123 fail closed
        for (cid, shell_val, expected_err) in [
            ("corr-shell-empty", json!(""), "invalid_shell:"),
            ("corr-shell-unknown", json!("zsh"), "invalid_shell:zsh"),
            ("corr-shell-num", json!(123), "invalid_shell"),
        ] {
            let (tx_bad, mut rx_bad) = mpsc::unbounded_channel();
            worker
                .dispatch(
                    json!({
                        "type": "machine.exec",
                        "correlationId": cid,
                        "shell": shell_val,
                        "command": "echo nope",
                        "timeoutMs": 5_000
                    }),
                    tx_bad,
                    auth_rx.clone(),
                )
                .await;
            let mut bad_result = None;
            while let Some(msg) = rx_bad.recv().await {
                if msg["type"] == "machine.exec_result" && msg["correlationId"] == cid {
                    bad_result = Some(msg);
                    break;
                }
            }
            let bad_res = bad_result.expect("bad shell result");
            assert_eq!(bad_res["ok"], false, "unexpected ok for {cid}: {bad_res:?}");
            assert_eq!(
                bad_res["error"], expected_err,
                "unexpected error for {cid}: {bad_res:?}"
            );
        }
        worker.wait_until_idle_for_test().await;
    }

    #[tokio::test]
    async fn nonzero_exit_codes_return_ok_true_with_integer_exit_code_and_no_error() {
        let worker = MachineExecWorker::new();
        let (_auth_tx, auth_rx) = watch::channel(true);

        for code in [1i32, 42, 255] {
            let (tx, mut rx) = mpsc::unbounded_channel();
            let cid = format!("corr-nonzero-{code}");
            #[cfg(not(windows))]
            let (shell, cmd_str) = (
                "sh",
                format!("printf 'out-{code}\\n'; printf 'err-{code}\\n' >&2; exit {code}"),
            );
            #[cfg(windows)]
            let (shell, cmd_str) = (
                "cmd",
                format!("echo out-{code} & echo err-{code} 1>&2 & exit /b {code}"),
            );

            worker
                .dispatch(
                    json!({
                        "type": "machine.exec",
                        "correlationId": cid,
                        "shell": shell,
                        "command": cmd_str,
                        "timeoutMs": 10_000
                    }),
                    tx,
                    auth_rx.clone(),
                )
                .await;

            let mut final_msg = None;
            while let Some(msg) = rx.recv().await {
                if msg["type"] == "machine.exec_result" && msg["correlationId"] == cid {
                    final_msg = Some(msg);
                    break;
                }
            }
            let res = final_msg.expect("nonzero exec_result");
            assert_eq!(
                res["ok"], true,
                "nonzero exit must still be ok=true: {res:?}"
            );
            assert_eq!(res["exitCode"], code, "unexpected exitCode: {res:?}");
            assert_eq!(res["timedOut"], false, "unexpected timedOut: {res:?}");
            assert!(
                res.get("error").is_none(),
                "ok=true forbids error field: {res:?}"
            );
            assert!(res["stdout"]
                .as_str()
                .unwrap_or("")
                .contains(&format!("out-{code}")));
            assert!(res["stderr"]
                .as_str()
                .unwrap_or("")
                .contains(&format!("err-{code}")));
        }

        worker.wait_until_idle_for_test().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_signal_termination_returns_ok_false_null_exit_code_and_signal_error() {
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-signal-kill",
                    "shell": "sh",
                    "command": "kill -KILL $$",
                    "timeoutMs": 5_000
                }),
                tx,
                auth_rx,
            )
            .await;

        let mut final_msg = None;
        while let Some(msg) = rx.recv().await {
            if msg["type"] == "machine.exec_result" && msg["correlationId"] == "corr-signal-kill" {
                final_msg = Some(msg);
                break;
            }
        }
        let res = final_msg.expect("signal exec_result");
        assert_eq!(
            res["ok"], false,
            "signal termination must be ok=false: {res:?}"
        );
        assert!(
            res["exitCode"].is_null(),
            "signal termination must have null exitCode: {res:?}"
        );
        assert_eq!(res["timedOut"], false);
        let err = res["error"]
            .as_str()
            .expect("signal termination requires non-empty error");
        assert!(!err.is_empty() && err.len() <= REMOTE_EXEC_MAX_ERROR_BYTES);
        assert!(err.contains("signal"), "unexpected signal error: {err}");
        worker.wait_until_idle_for_test().await;
    }

    #[tokio::test]
    async fn error_result_and_build_exec_result_enforce_protocol_invariants_and_utf8_cap() {
        // 1. Direct build_exec_result cases
        let ok_zero = build_exec_result(
            "c0",
            String::new(),
            String::new(),
            false,
            false,
            false,
            None,
            Some(0),
            None,
            5,
        );
        assert_eq!(ok_zero["ok"], true);
        assert_eq!(ok_zero["exitCode"], 0);
        assert!(ok_zero.get("error").is_none());

        let ok_nonzero = build_exec_result(
            "c42",
            String::new(),
            String::new(),
            false,
            false,
            false,
            None,
            Some(42),
            None,
            5,
        );
        assert_eq!(ok_nonzero["ok"], true);
        assert_eq!(ok_nonzero["exitCode"], 42);
        assert!(ok_nonzero.get("error").is_none());

        let post_exit_cancel = build_exec_result(
            "c-cancel",
            String::new(),
            String::new(),
            true,
            false,
            true,
            None,
            Some(0),
            None,
            5,
        );
        assert_eq!(post_exit_cancel["ok"], false);
        assert!(post_exit_cancel["exitCode"].is_null());
        assert_eq!(post_exit_cancel["error"], "cancelled");

        let long_utf8_wait_err = "😀".repeat(1_200); // 4800 bytes > 4096
        let wait_fail = build_exec_result(
            "c-wait",
            String::new(),
            String::new(),
            false,
            false,
            false,
            Some(&long_utf8_wait_err),
            None,
            None,
            5,
        );
        assert_eq!(wait_fail["ok"], false);
        assert!(wait_fail["exitCode"].is_null());
        let wait_err = wait_fail["error"].as_str().expect("wait error");
        assert!(!wait_err.is_empty() && wait_err.len() <= REMOTE_EXEC_MAX_ERROR_BYTES);
        assert_eq!(wait_err.len() % 4, 0);

        let sig_fail = build_exec_result(
            "c-sig",
            String::new(),
            String::new(),
            false,
            false,
            false,
            None,
            None,
            Some(9),
            5,
        );
        assert_eq!(sig_fail["ok"], false);
        assert!(sig_fail["exitCode"].is_null());
        assert_eq!(sig_fail["error"], "process terminated by signal 9");

        // 2. error_result normalizes empty and truncates oversized multibyte UTF-8 strings
        let empty_err = error_result("c-empty", "", 1);
        assert_eq!(empty_err["ok"], false);
        assert!(empty_err["exitCode"].is_null());
        assert_eq!(empty_err["error"], "unknown_error");

        let long_cjk = "界".repeat(2_000); // 6000 bytes
        let trunc_err = error_result("c-trunc", &long_cjk, 1);
        let err_str = trunc_err["error"].as_str().expect("truncated error");
        assert!(!err_str.is_empty() && err_str.len() <= REMOTE_EXEC_MAX_ERROR_BYTES);
        assert_eq!(err_str.len() % 3, 0);

        // 3. End-to-end dispatch with oversized invalid shell name truncates error <= 4096 bytes
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        let huge_shell = "😀".repeat(1_500);
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-huge-shell",
                    "shell": huge_shell,
                    "command": "echo nope",
                    "timeoutMs": 5_000
                }),
                tx,
                auth_rx,
            )
            .await;
        let msg = rx.recv().await.expect("error result");
        assert_eq!(msg["ok"], false);
        assert!(msg["exitCode"].is_null());
        let dispatched_err = msg["error"].as_str().expect("dispatched error");
        assert!(!dispatched_err.is_empty() && dispatched_err.len() <= REMOTE_EXEC_MAX_ERROR_BYTES);
    }

    #[test]
    fn windows_shell_command_helpers_preserve_quotes_and_reset_lastexitcode() {
        let ps = build_powershell_script("Write-Output \"hi\"");
        let chcp_pos = ps
            .find("try { chcp.com 65001 > $null } catch {};")
            .expect("chcp");
        let reset_pos = ps
            .find("$global:LASTEXITCODE = 0;")
            .expect("LASTEXITCODE reset");
        let cmd_pos = ps.find("Write-Output \"hi\"").expect("user command");
        assert!(chcp_pos < reset_pos && reset_pos < cmd_pos);

        assert_eq!(WINDOWS_CMD_BOOTSTRAP_ENV, "IMCODES_EDGE_CMD");
        assert!(WINDOWS_CMD_BOOTSTRAP_RAW_ARG.contains("chcp.com 65001 >nul 2>&1"));
        assert!(WINDOWS_CMD_BOOTSTRAP_RAW_ARG.contains(r#"cmd.exe /d /s /c "!IMCODES_EDGE_CMD!""#));
        assert_eq!(
            build_shell_command(default_shell(), "echo ok\0bad", None).unwrap_err(),
            "invalid_command"
        );
    }

    #[cfg(not(windows))]
    #[tokio::test]
    async fn build_shell_command_wraps_with_systemd_scope_and_isolates_cgroup_and_pgid_kill() {
        let sys = crate::service::SystemdTransientScopeConfig {
            is_user: false,
            expand_environment_no: true,
        };
        let sys_cmd = build_shell_command_with_scope("bash", "echo hi", None, Some(&sys)).unwrap();
        assert_eq!(sys_cmd.as_std().get_program(), "systemd-run");
        let sys_args: Vec<String> = sys_cmd
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            sys_args,
            vec![
                "--scope",
                "--quiet",
                "--collect",
                "--expand-environment=no",
                "--",
                "bash",
                "-c",
                "echo hi",
            ]
        );

        let usr = crate::service::SystemdTransientScopeConfig {
            is_user: true,
            expand_environment_no: true,
        };
        let usr_cmd = build_shell_command_with_scope("sh", "echo hi", None, Some(&usr)).unwrap();
        assert_eq!(usr_cmd.as_std().get_program(), "systemd-run");
        let usr_args: Vec<String> = usr_cmd
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            usr_args,
            vec![
                "--user",
                "--scope",
                "--quiet",
                "--collect",
                "--expand-environment=no",
                "--",
                "sh",
                "-c",
                "echo hi",
            ]
        );

        let direct_cmd = build_shell_command_with_scope("sh", "echo hi", None, None).unwrap();
        assert_eq!(direct_cmd.as_std().get_program(), "sh");

        #[cfg(target_os = "linux")]
        {
            let probe_ok = std::process::Command::new("systemd-run")
                .args([
                    "--user",
                    "--scope",
                    "--quiet",
                    "--collect",
                    "--expand-environment=no",
                    "--",
                    "/bin/sh",
                    "-c",
                    ":",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if probe_ok {
                // Compare direct vs scoped literal `${VAR}` preservation when VAR is exported.
                let literal_cmd = r#"printf '%s' '${IMCODES_LITERAL_TEST}'"#;
                let mut direct_lit =
                    build_shell_command_with_scope("sh", literal_cmd, None, None).unwrap();
                direct_lit.env("IMCODES_LITERAL_TEST", "mutated_by_env");
                let direct_out = direct_lit.output().await.expect("direct literal shell");
                assert!(direct_out.status.success());

                let mut scoped_lit =
                    build_shell_command_with_scope("sh", literal_cmd, None, Some(&usr)).unwrap();
                scoped_lit.env("IMCODES_LITERAL_TEST", "mutated_by_env");
                let scoped_out = scoped_lit.output().await.expect("scoped literal shell");
                assert!(scoped_out.status.success());
                assert_eq!(direct_out.stdout, b"${IMCODES_LITERAL_TEST}");
                assert_eq!(scoped_out.stdout, direct_out.stdout);
                let parent_cgroup = std::fs::read_to_string("/proc/self/cgroup").unwrap_or_default();
                let mut cmd = build_shell_command_with_scope(
                    "sh",
                    "cat /proc/self/cgroup; sleep 30",
                    None,
                    Some(&usr),
                )
                .unwrap();
                let mut child = cmd.spawn().expect("spawn scoped shell");
                let child_pid = child.id().expect("child pid") as libc::pid_t;
                let mut stdout = child.stdout.take().unwrap();
                let mut line = Vec::new();
                let mut byte = [0u8; 1];
                while tokio::io::AsyncReadExt::read(&mut stdout, &mut byte)
                    .await
                    .unwrap_or(0)
                    == 1
                {
                    line.push(byte[0]);
                    if byte[0] == b'\n' {
                        break;
                    }
                }
                let child_cgroup = String::from_utf8_lossy(&line).into_owned();
                assert!(
                    child_cgroup.trim_end().ends_with(".scope"),
                    "expected transient .scope cgroup, got {child_cgroup:?}"
                );
                assert_ne!(child_cgroup.trim(), parent_cgroup.trim());

                let rc = unsafe { libc::kill(-child_pid, libc::SIGKILL) };
                assert_eq!(rc, 0, "kill(-pgid, SIGKILL) failed");
                let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
                    .await
                    .expect("killed child exits promptly")
                    .unwrap();
                assert!(!status.success());
            }
        }

        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::PermissionsExt;
            let hang_dir =
                std::env::temp_dir().join(format!("imcodes_exec_hang_ctl_{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&hang_dir).unwrap();
            let hang_ctl = hang_dir.join("mock-hanging-systemctl");
            std::fs::write(&hang_ctl, "#!/bin/sh\nsleep 30\n").unwrap();
            let mut perms = std::fs::metadata(&hang_ctl).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&hang_ctl, perms).unwrap();

            let started = std::time::Instant::now();
            let scope = crate::service::probe_systemd_transient_scope_with_systemctl_for_test(
                &hang_ctl,
                Duration::from_millis(120),
            );
            assert_eq!(scope, None);
            assert!(started.elapsed() < Duration::from_secs(2));
            let direct_fallback =
                build_shell_command_with_scope("sh", "echo fallback", None, scope.as_ref())
                    .unwrap();
            assert_eq!(direct_fallback.as_std().get_program(), "sh");
            let _ = std::fs::remove_dir_all(&hang_dir);
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_build_shell_command_uses_raw_arg_bypass_and_valid_cmd_quotes() {
        let cmd = build_shell_command("cmd", "echo \"hello\"", None).expect("cmd command");
        let std_cmd = cmd.as_std();
        assert_eq!(std_cmd.get_program(), "cmd.exe");
        let cmd_args: Vec<String> = std_cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(cmd_args, vec!["/d", "/v:on", "/c", WINDOWS_CMD_BOOTSTRAP_RAW_ARG]);
        assert!(std_cmd.get_envs().any(|(k, v)| {
            k == std::ffi::OsStr::new(WINDOWS_CMD_BOOTSTRAP_ENV)
                && v == Some(std::ffi::OsStr::new("echo \"hello\""))
        }));
        assert_eq!(
            build_shell_command("cmd", "echo bad\0cmd", None).unwrap_err(),
            "invalid_command"
        );
        for empty_cmd in ["", "   \t\r\n "] {
            assert_eq!(
                build_shell_command("cmd", empty_cmd, None).unwrap_err(),
                "invalid_command"
            );
        }

        let ps = build_shell_command("powershell", "exit 0", None).expect("ps command");
        let std_ps = ps.as_std();
        assert_eq!(std_ps.get_program(), "powershell.exe");
        let ps_args: Vec<String> = std_ps
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(ps_args
            .windows(2)
            .any(|w| w == ["-ExecutionPolicy", "Bypass"]));
        assert!(ps_args
            .last()
            .unwrap()
            .contains("$global:LASTEXITCODE = 0;"));
    }

    #[tokio::test]
    async fn bounded_cleanup_converges_on_pending_taskkill_and_target_wait_across_timeout_cancel_and_revocation(
    ) {
        // 1. Direct production `reap_child_with_budget`: both initial wait and post-start_kill reap
        //    hang forever, yet start_kill_nonblocking() fires and convergence finishes within budget.
        let mut pending_with_initial = PendingWaitProcess::new(None);
        let started = Instant::now();
        let reaped_tk = reap_child_with_budget(
            &mut pending_with_initial,
            Some(Duration::from_millis(25)),
            Duration::from_millis(25),
        )
        .await;
        assert!(!reaped_tk);
        assert_eq!(pending_with_initial.start_kill_calls, 1);
        assert!(started.elapsed() < Duration::from_millis(400));

        let mut pending_target_only = PendingWaitProcess::new(None);
        let started_target = Instant::now();
        let reaped_target =
            reap_child_with_budget(&mut pending_target_only, None, Duration::from_millis(25)).await;
        assert!(!reaped_target);
        assert_eq!(pending_target_only.start_kill_calls, 1);
        assert!(started_target.elapsed() < Duration::from_millis(400));

        let cleanup_cfg = TestCleanupConfig {
            taskkill_budget: Duration::from_millis(25),
            reap_budget: Duration::from_millis(25),
            simulate_pending_taskkill: true,
            simulate_pending_target_wait: true,
        };
        #[cfg(not(windows))]
        let (shell, slow_cmd, pipe_cmd) = ("sh", "sleep 10", "(sleep 2) &");
        #[cfg(windows)]
        let (shell, slow_cmd, pipe_cmd) = (
            "cmd",
            "ping -n 15 127.0.0.1 >nul",
            "powershell -NoProfile -Command \"Start-Process -NoNewWindow ping -ArgumentList '-n','3','127.0.0.1'\"",
        );

        // 2. Timeout with simulated stuck taskkill + stuck target wait converges & frees slot.
        let worker_to =
            MachineExecWorker::with_test_cleanup_for_test(Duration::from_millis(80), cleanup_cfg);
        let (tx_to, mut rx_to) = mpsc::unbounded_channel();
        let (_auth_tx_to, auth_rx_to) = watch::channel(true);
        let to_started = Instant::now();
        worker_to
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-stuck-timeout",
                    "shell": shell,
                    "command": slow_cmd,
                    "timeoutMs": REMOTE_EXEC_MIN_TIMEOUT_MS
                }),
                tx_to,
                auth_rx_to,
            )
            .await;
        let to_msg = tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(msg) = rx_to.recv().await {
                if msg["type"] == "machine.exec_result" {
                    return msg;
                }
            }
            panic!("missing timeout exec_result");
        })
        .await
        .expect("timeout with stuck cleanup must converge promptly");
        assert!(to_started.elapsed() < Duration::from_secs(2));
        assert_eq!(to_msg["ok"], false);
        assert!(to_msg["exitCode"].is_null());
        assert_eq!(to_msg["timedOut"], true);
        assert_eq!(to_msg["error"], "timeout");
        worker_to.wait_until_idle_for_test().await;

        // 3. Cancel during child wait with simulated stuck taskkill + stuck target wait.
        let worker_cancel =
            MachineExecWorker::with_test_cleanup_for_test(Duration::from_millis(80), cleanup_cfg);
        let (tx_c, mut rx_c) = mpsc::unbounded_channel();
        let (_auth_tx_c, auth_rx_c) = watch::channel(true);
        worker_cancel
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-stuck-cancel",
                    "shell": shell,
                    "command": slow_cmd,
                    "timeoutMs": 10_000
                }),
                tx_c,
                auth_rx_c,
            )
            .await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        worker_cancel.cancel_all().await;
        let cancel_msg = tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(msg) = rx_c.recv().await {
                if msg["type"] == "machine.exec_result" {
                    return msg;
                }
            }
            panic!("missing cancel exec_result");
        })
        .await
        .expect("cancel with stuck cleanup must converge promptly");
        assert_eq!(cancel_msg["ok"], false);
        assert!(cancel_msg["exitCode"].is_null());
        assert_eq!(cancel_msg["timedOut"], false);
        assert_eq!(cancel_msg["error"], "cancelled");
        worker_cancel.wait_until_idle_for_test().await;

        // 4. Auth revocation during wait with simulated stuck cleanup suppresses result & frees slot.
        let worker_auth =
            MachineExecWorker::with_test_cleanup_for_test(Duration::from_millis(80), cleanup_cfg);
        let (tx_a, mut rx_a) = mpsc::unbounded_channel();
        let (auth_tx_a, auth_rx_a) = watch::channel(true);
        worker_auth
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-stuck-auth",
                    "shell": shell,
                    "command": slow_cmd,
                    "timeoutMs": 10_000
                }),
                tx_a,
                auth_rx_a,
            )
            .await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        let _ = auth_tx_a.send(false);
        worker_auth.wait_until_idle_for_test().await;
        assert!(rx_a.try_recv().is_err());

        // 5. Unix post-exit pipe-drain cancel & auth revocation with simulated stuck cleanup.
        #[cfg(unix)]
        {
            let worker_drain_c =
                MachineExecWorker::with_test_cleanup_for_test(Duration::from_secs(5), cleanup_cfg);
            let (tx_dc, mut rx_dc) = mpsc::unbounded_channel();
            let (_auth_tx_dc, auth_rx_dc) = watch::channel(true);
            worker_drain_c
                .dispatch(
                    json!({
                        "type": "machine.exec",
                        "correlationId": "corr-stuck-drain-cancel",
                        "shell": "sh",
                        "command": pipe_cmd,
                        "timeoutMs": 10_000
                    }),
                    tx_dc,
                    auth_rx_dc,
                )
                .await;
            worker_drain_c.wait_for_pipe_drain_entered_for_test().await;
            worker_drain_c.cancel_all().await;
            let dc_msg = tokio::time::timeout(Duration::from_secs(2), rx_dc.recv())
                .await
                .expect("post-exit drain cancel with stuck cleanup must converge")
                .expect("exec_result");
            assert_eq!(dc_msg["ok"], false);
            assert!(dc_msg["exitCode"].is_null());
            assert_eq!(dc_msg["error"], "cancelled");
            worker_drain_c.wait_until_idle_for_test().await;

            let worker_drain_a =
                MachineExecWorker::with_test_cleanup_for_test(Duration::from_secs(5), cleanup_cfg);
            let (tx_da, mut rx_da) = mpsc::unbounded_channel();
            let (auth_tx_da, auth_rx_da) = watch::channel(true);
            worker_drain_a
                .dispatch(
                    json!({
                        "type": "machine.exec",
                        "correlationId": "corr-stuck-drain-auth",
                        "shell": "sh",
                        "command": pipe_cmd,
                        "timeoutMs": 10_000
                    }),
                    tx_da,
                    auth_rx_da,
                )
                .await;
            worker_drain_a.wait_for_pipe_drain_entered_for_test().await;
            let _ = auth_tx_da.send(false);
            worker_drain_a.wait_until_idle_for_test().await;
            assert!(rx_da.try_recv().is_err());
        }
        #[cfg(windows)]
        let _ = pipe_cmd;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_cmd_and_powershell_execute_embedded_double_quotes_with_pipe_and_redirection() {
        let cmd_str = r#"for /f "delims=" %A in ("quoted-pipe") do @echo %A | findstr "quoted-pipe" && echo "stderr-quoted" 1>&2 && exit /b 7"#;

        // Counterexample: old `.args(["/d", "/s", "/c", cmd_str])` escapes quotes into `\"`, breaking cmd.exe parsing.
        let legacy_out = tokio::process::Command::new("cmd.exe")
            .args(["/d", "/s", "/c", cmd_str])
            .stdin(Stdio::null())
            .output()
            .await
            .expect("legacy cmd.exe run");
        let legacy_stdout = String::from_utf8_lossy(&legacy_out.stdout);
        assert!(
            legacy_out.status.code() != Some(7) || legacy_stdout.contains("\\\""),
            "expected legacy args path to fail or corrupt quotes, got status={:?} stdout={legacy_stdout:?}",
            legacy_out.status.code()
        );

        // Production `build_shell_command("cmd", ...)` via `MachineExecWorker::dispatch` executes cleanly.
        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-win-cmd-quotes",
                    "shell": "cmd",
                    "command": cmd_str,
                    "timeoutMs": 15_000
                }),
                tx,
                auth_rx.clone(),
            )
            .await;
        let mut cmd_res = None;
        while let Some(msg) = rx.recv().await {
            if msg["type"] == "machine.exec_result" && msg["correlationId"] == "corr-win-cmd-quotes"
            {
                cmd_res = Some(msg);
                break;
            }
        }
        let cmd_res = cmd_res.expect("cmd quote result");
        assert_eq!(cmd_res["ok"], true, "cmd failed: {cmd_res:?}");
        assert_eq!(cmd_res["exitCode"], 7, "cmd exitCode: {cmd_res:?}");
        assert_eq!(cmd_res["timedOut"], false);
        assert!(cmd_res.get("error").is_none());
        let stdout = cmd_res["stdout"].as_str().unwrap_or("");
        let stderr = cmd_res["stderr"].as_str().unwrap_or("");
        assert!(
            stdout.contains("quoted-pipe") && !stdout.contains("\\\""),
            "stdout={stdout:?}"
        );
        assert!(
            stderr.contains("\"stderr-quoted\"") && !stderr.contains("\\\""),
            "stderr={stderr:?}"
        );

        // Production `powershell` resets $global:LASTEXITCODE = 0 after chcp preamble and handles quotes + exit code.
        let (tx_ps, mut rx_ps) = mpsc::unbounded_channel();
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": "corr-win-ps-quotes",
                    "shell": "powershell",
                    "command": "if ($LASTEXITCODE -ne 0) { exit 99 }; Write-Output \"ps-quoted\"; exit 9",
                    "timeoutMs": 60_000
                }),
                tx_ps,
                auth_rx,
            )
            .await;
        let mut ps_res = None;
        while let Some(msg) = rx_ps.recv().await {
            if msg["type"] == "machine.exec_result" && msg["correlationId"] == "corr-win-ps-quotes"
            {
                ps_res = Some(msg);
                break;
            }
        }
        let ps_res = ps_res.expect("ps quote result");
        assert_eq!(ps_res["ok"], true, "ps failed: {ps_res:?}");
        assert_eq!(ps_res["exitCode"], 9, "ps exitCode: {ps_res:?}");
        assert!(ps_res.get("error").is_none());
        assert!(ps_res["stdout"]
            .as_str()
            .unwrap_or("")
            .contains("ps-quoted"));
        worker.wait_until_idle_for_test().await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_cmd_preserves_utf8_special_chars_empty_nul_and_kills_nested_tree() {
        let worker = MachineExecWorker::new();
        let (_auth_tx, auth_rx) = watch::channel(true);

        async fn run_cmd(
            worker: &MachineExecWorker,
            auth_rx: &watch::Receiver<bool>,
            corr_id: &str,
            command: &str,
            timeout_ms: u64,
        ) -> Value {
            let (tx, mut rx) = mpsc::unbounded_channel();
            worker
                .dispatch(
                    json!({
                        "type": "machine.exec",
                        "correlationId": corr_id,
                        "shell": "cmd",
                        "command": command,
                        "timeoutMs": timeout_ms
                    }),
                    tx,
                    auth_rx.clone(),
                )
                .await;
            while let Some(msg) = rx.recv().await {
                if msg["type"] == "machine.exec_result" && msg["correlationId"] == corr_id {
                    return msg;
                }
            }
            panic!("missing exec_result for {corr_id}");
        }

        // 1. UTF-8 Chinese + `!` + `&` + `|` + `>` inside double quotes
        let bang_res = run_cmd(
            &worker,
            &auth_rx,
            "corr-win-bang-utf8",
            "echo \"hello! & world |测试>\"",
            15_000,
        )
        .await;
        assert_eq!(bang_res["ok"], true, "bang_res={bang_res:?}");
        assert_eq!(bang_res["exitCode"], 0);
        assert!(
            bang_res["stdout"]
                .as_str()
                .unwrap_or("")
                .contains("\"hello! & world |测试>\""),
            "stdout={:?}",
            bang_res["stdout"]
        );

        // 2. `%VAR%` expansion + caret escaping + non-zero exit code
        let env_res = run_cmd(
            &worker,
            &auth_rx,
            "corr-win-env-caret",
            "echo %SYSTEMDRIVE%^&echo caret-ok & exit /b 3",
            15_000,
        )
        .await;
        assert_eq!(env_res["ok"], true, "env_res={env_res:?}");
        assert_eq!(env_res["exitCode"], 3);
        let env_stdout = env_res["stdout"].as_str().unwrap_or("");
        assert!(!env_stdout.contains("%SYSTEMDRIVE%"), "stdout={env_stdout:?}");
        assert!(env_stdout.contains("caret-ok"), "stdout={env_stdout:?}");

        // 3. Empty and whitespace-only commands return clean invalid_command error without hanging or panicking
        for (cid, empty_cmd) in [("corr-win-empty", ""), ("corr-win-ws", "   \t\r\n ")] {
            let empty_res = run_cmd(&worker, &auth_rx, cid, empty_cmd, 15_000).await;
            assert_eq!(empty_res["ok"], false, "empty_res={empty_res:?}");
            assert!(empty_res["exitCode"].is_null(), "empty_res={empty_res:?}");
            assert_eq!(
                empty_res["error"], "invalid_command",
                "empty_res={empty_res:?}"
            );
        }

        // 4. Command with NUL byte returns clean invalid_command error without panic
        let nul_res = run_cmd(&worker, &auth_rx, "corr-win-nul", "echo bad\0cmd", 15_000).await;
        assert_eq!(nul_res["ok"], false, "nul_res={nul_res:?}");
        assert_eq!(nul_res["error"], "invalid_command");

        // 5. Timeout, cancel, and auth revocation cleanly kill outer cmd -> inner cmd -> grandchild tree
        let temp_dir = TempDirGuard::new("imcodes-win-tree");
        let exe = std::env::current_exe().expect("current_exe");
        let exe_str = exe.to_str().expect("utf8 current_exe");
        assert!(!exe_str.contains('"'), "unexpected quote in exe path: {exe_str}");

        for mode in [
            WinTreeTerminationMode::Timeout,
            WinTreeTerminationMode::Cancel,
            WinTreeTerminationMode::AuthRevocation,
        ] {
            verify_windows_nested_tree_termination(&temp_dir.path, exe_str, mode).await;
        }
    }

    const WINDOWS_NESTED_TREE_PIDS_ENV: &str = "IMCODES_TEST_NESTED_TREE_PIDS";

    #[test]
    fn nested_process_tree_helper() {
        let Ok(_path) = std::env::var(WINDOWS_NESTED_TREE_PIDS_ENV) else {
            return;
        };
        #[cfg(windows)]
        {
            let grandchild_pid = std::process::id();
            let (inner_pid, inner_exe, outer_pid, outer_exe) =
                win_tree::ancestor_two_pids(grandchild_pid)
                    .expect("expected outer cmd -> inner cmd -> helper process tree");
            let tmp_path = format!("{_path}.tmp");
            let payload = format!("{outer_pid} {inner_pid} {grandchild_pid} {outer_exe} {inner_exe}\n");
            std::fs::write(&tmp_path, payload).expect("write nested tree pids tmp");
            std::fs::rename(&tmp_path, &_path).expect("rename nested tree pids file");
            std::thread::sleep(Duration::from_secs(30));
        }
    }

    #[cfg(windows)]
    #[derive(Clone, Copy, Debug)]
    enum WinTreeTerminationMode {
        Timeout,
        Cancel,
        AuthRevocation,
    }

    #[cfg(windows)]
    struct TempDirGuard {
        path: std::path::PathBuf,
    }

    #[cfg(windows)]
    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            let unique = format!(
                "{prefix}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos()
            );
            let path = std::env::temp_dir().join(unique);
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    #[cfg(windows)]
    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[cfg(windows)]
    async fn verify_windows_nested_tree_termination(
        temp_dir: &Path,
        exe_str: &str,
        mode: WinTreeTerminationMode,
    ) {
        let corr_id = match mode {
            WinTreeTerminationMode::Timeout => "corr-win-tree-timeout",
            WinTreeTerminationMode::Cancel => "corr-win-tree-cancel",
            WinTreeTerminationMode::AuthRevocation => "corr-win-tree-auth",
        };
        let pid_file = temp_dir.join(format!("{corr_id}.pids"));
        let pid_file_str = pid_file.to_str().expect("utf8 pid file");
        assert!(
            !pid_file_str.contains('"'),
            "unexpected quote in pid file path: {pid_file_str}"
        );

        let command = format!(
            "set \"{WINDOWS_NESTED_TREE_PIDS_ENV}={pid_file_str}\" && \"{exe_str}\" --exact exec::tests::nested_process_tree_helper --nocapture"
        );
        let timeout_ms = match mode {
            WinTreeTerminationMode::Timeout => 3_000,
            WinTreeTerminationMode::Cancel | WinTreeTerminationMode::AuthRevocation => 30_000,
        };

        let worker = MachineExecWorker::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (auth_tx, auth_rx) = watch::channel(true);
        worker
            .dispatch(
                json!({
                    "type": "machine.exec",
                    "correlationId": corr_id,
                    "shell": "cmd",
                    "command": command,
                    "timeoutMs": timeout_ms
                }),
                tx,
                auth_rx,
            )
            .await;

        let wait_limit = match mode {
            WinTreeTerminationMode::Timeout => Duration::from_millis(2_500),
            WinTreeTerminationMode::Cancel | WinTreeTerminationMode::AuthRevocation => {
                Duration::from_secs(10)
            }
        };
        let (outer_pid, inner_pid, grandchild_pid) =
            win_tree::wait_for_nested_pids(&pid_file, wait_limit).await;

        let outer_guard = win_tree::ProcessGuard::open(outer_pid, "outer cmd.exe");
        let inner_guard = win_tree::ProcessGuard::open(inner_pid, "inner cmd.exe");
        let grandchild_guard = win_tree::ProcessGuard::open(grandchild_pid, "grandchild helper");

        assert!(
            outer_guard.is_active(),
            "{mode:?}: outer cmd.exe ({outer_pid}) should still be active before termination"
        );
        assert!(
            inner_guard.is_active(),
            "{mode:?}: inner cmd.exe ({inner_pid}) should still be active before termination"
        );
        assert!(
            grandchild_guard.is_active(),
            "{mode:?}: grandchild ({grandchild_pid}) should still be active before termination"
        );

        match mode {
            WinTreeTerminationMode::Timeout => {
                let msg = tokio::time::timeout(Duration::from_secs(10), async {
                    while let Some(msg) = rx.recv().await {
                        if msg["type"] == "machine.exec_result" && msg["correlationId"] == corr_id
                        {
                            return msg;
                        }
                    }
                    panic!("missing timeout exec_result for {corr_id}");
                })
                .await
                .expect("timeout exec_result must arrive promptly");
                assert_eq!(msg["ok"], false, "msg={msg:?}");
                assert!(msg["exitCode"].is_null(), "msg={msg:?}");
                assert_eq!(msg["timedOut"], true, "msg={msg:?}");
                assert_eq!(msg["error"], "timeout", "msg={msg:?}");
            }
            WinTreeTerminationMode::Cancel => {
                worker.cancel_all().await;
                let msg = tokio::time::timeout(Duration::from_secs(10), async {
                    while let Some(msg) = rx.recv().await {
                        if msg["type"] == "machine.exec_result" && msg["correlationId"] == corr_id
                        {
                            return msg;
                        }
                    }
                    panic!("missing cancel exec_result for {corr_id}");
                })
                .await
                .expect("cancel exec_result must arrive promptly");
                assert_eq!(msg["ok"], false, "msg={msg:?}");
                assert!(msg["exitCode"].is_null(), "msg={msg:?}");
                assert_eq!(msg["timedOut"], false, "msg={msg:?}");
                assert_eq!(msg["error"], "cancelled", "msg={msg:?}");
            }
            WinTreeTerminationMode::AuthRevocation => {
                let _ = auth_tx.send(false);
                worker.wait_until_idle_for_test().await;
                while let Ok(msg) = rx.try_recv() {
                    assert_ne!(
                        msg["type"], "machine.exec_result",
                        "auth revocation must suppress exec_result: {msg:?}"
                    );
                }
            }
        }

        worker.wait_until_idle_for_test().await;
        outer_guard.assert_exited(Duration::from_secs(5));
        inner_guard.assert_exited(Duration::from_secs(5));
        grandchild_guard.assert_exited(Duration::from_secs(5));
    }

    #[cfg(windows)]
    mod win_tree {
        use std::collections::HashMap;
        use std::ffi::c_void;
        use std::path::Path;
        use std::time::{Duration, Instant};

        const SYNCHRONIZE: u32 = 0x0010_0000;
        const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
        const PROCESS_TERMINATE: u32 = 0x0001;
        const STILL_ACTIVE: u32 = 259;
        const WAIT_OBJECT_0: u32 = 0;
        const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
        const INVALID_HANDLE_VALUE: *mut c_void = -1isize as *mut c_void;

        #[repr(C)]
        struct ProcessEntry32W {
            dw_size: u32,
            cnt_usage: u32,
            th32_process_id: u32,
            th32_default_heap_id: usize,
            th32_module_id: u32,
            cnt_threads: u32,
            th32_parent_process_id: u32,
            pc_pri_class_base: i32,
            dw_flags: u32,
            sz_exe_file: [u16; 260],
        }

        #[link(name = "kernel32")]
        extern "system" {
            fn OpenProcess(desired_access: u32, inherit_handles: i32, process_id: u32) -> *mut c_void;
            fn GetExitCodeProcess(process: *mut c_void, exit_code: *mut u32) -> i32;
            fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
            fn TerminateProcess(process: *mut c_void, exit_code: u32) -> i32;
            fn CloseHandle(object: *mut c_void) -> i32;
            fn CreateToolhelp32Snapshot(flags: u32, process_id: u32) -> *mut c_void;
            fn Process32FirstW(snapshot: *mut c_void, entry: *mut ProcessEntry32W) -> i32;
            fn Process32NextW(snapshot: *mut c_void, entry: *mut ProcessEntry32W) -> i32;
        }

        struct HandleGuard(*mut c_void);

        impl Drop for HandleGuard {
            fn drop(&mut self) {
                if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                    unsafe {
                        CloseHandle(self.0);
                    }
                }
            }
        }

        pub(super) struct ProcessGuard {
            handle: *mut c_void,
            pid: u32,
            label: &'static str,
        }

        impl ProcessGuard {
            pub(super) fn open(pid: u32, label: &'static str) -> Self {
                assert!(pid > 0, "invalid pid {pid} for {label}");
                let handle = unsafe {
                    OpenProcess(
                        SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
                        0,
                        pid,
                    )
                };
                assert!(
                    !handle.is_null(),
                    "OpenProcess failed for {label} pid={pid}: {:?}",
                    std::io::Error::last_os_error()
                );
                Self { handle, pid, label }
            }

            pub(super) fn is_active(&self) -> bool {
                let mut code = 0u32;
                let ok = unsafe { GetExitCodeProcess(self.handle, &mut code) };
                assert!(
                    ok != 0,
                    "GetExitCodeProcess failed for {} pid={}: {:?}",
                    self.label,
                    self.pid,
                    std::io::Error::last_os_error()
                );
                code == STILL_ACTIVE
            }

            pub(super) fn assert_exited(&self, timeout: Duration) {
                let wait_ms = timeout.as_millis().min(u32::MAX as u128) as u32;
                let wait_res = unsafe { WaitForSingleObject(self.handle, wait_ms) };
                assert_eq!(
                    wait_res, WAIT_OBJECT_0,
                    "{} pid={} did not exit within {:?} (wait_res={wait_res})",
                    self.label, self.pid, timeout
                );
                let mut code = 0u32;
                let ok = unsafe { GetExitCodeProcess(self.handle, &mut code) };
                assert!(
                    ok != 0,
                    "GetExitCodeProcess failed for {} pid={}: {:?}",
                    self.label,
                    self.pid,
                    std::io::Error::last_os_error()
                );
                assert_ne!(
                    code, STILL_ACTIVE,
                    "{} pid={} still active after WaitForSingleObject",
                    self.label, self.pid
                );
            }
        }

        impl Drop for ProcessGuard {
            fn drop(&mut self) {
                if !self.handle.is_null() {
                    let mut code = 0u32;
                    let ok = unsafe { GetExitCodeProcess(self.handle, &mut code) };
                    if ok != 0 && code == STILL_ACTIVE {
                        unsafe {
                            TerminateProcess(self.handle, 1);
                        }
                    }
                    unsafe {
                        CloseHandle(self.handle);
                    }
                    self.handle = std::ptr::null_mut();
                }
            }
        }

        pub(super) fn ancestor_two_pids(pid: u32) -> Option<(u32, String, u32, String)> {
            let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
            if snap.is_null() || snap == INVALID_HANDLE_VALUE {
                return None;
            }
            let _snap_guard = HandleGuard(snap);
            let mut entry = ProcessEntry32W {
                dw_size: std::mem::size_of::<ProcessEntry32W>() as u32,
                cnt_usage: 0,
                th32_process_id: 0,
                th32_default_heap_id: 0,
                th32_module_id: 0,
                cnt_threads: 0,
                th32_parent_process_id: 0,
                pc_pri_class_base: 0,
                dw_flags: 0,
                sz_exe_file: [0; 260],
            };
            let mut map: HashMap<u32, (u32, String)> = HashMap::new();
            let mut ok = unsafe { Process32FirstW(snap, &mut entry) };
            while ok != 0 {
                let len = entry
                    .sz_exe_file
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.sz_exe_file.len());
                let exe = String::from_utf16_lossy(&entry.sz_exe_file[..len]).to_ascii_lowercase();
                map.insert(entry.th32_process_id, (entry.th32_parent_process_id, exe));
                ok = unsafe { Process32NextW(snap, &mut entry) };
            }
            let (inner_pid, _) = map.get(&pid).cloned()?;
            let (outer_pid, inner_exe) = map.get(&inner_pid).cloned()?;
            let (_, outer_exe) = map.get(&outer_pid).cloned()?;
            if inner_pid == 0 || outer_pid == 0 {
                return None;
            }
            Some((inner_pid, inner_exe, outer_pid, outer_exe))
        }

        pub(super) async fn wait_for_nested_pids(
            pid_file: &Path,
            timeout: Duration,
        ) -> (u32, u32, u32) {
            let deadline = Instant::now() + timeout;
            while Instant::now() < deadline {
                if let Ok(content) = std::fs::read_to_string(pid_file) {
                    let parts: Vec<&str> = content.split_whitespace().collect();
                    if parts.len() == 5 {
                        if let (Ok(outer), Ok(inner), Ok(grandchild)) = (
                            parts[0].parse::<u32>(),
                            parts[1].parse::<u32>(),
                            parts[2].parse::<u32>(),
                        ) {
                            let outer_exe = parts[3];
                            let inner_exe = parts[4];
                            assert_eq!(
                                outer_exe, "cmd.exe",
                                "unexpected outer process exe: {outer_exe} ({content:?})"
                            );
                            assert_eq!(
                                inner_exe, "cmd.exe",
                                "unexpected inner process exe: {inner_exe} ({content:?})"
                            );
                            assert!(outer > 0 && inner > 0 && grandchild > 0);
                            assert_ne!(outer, inner);
                            assert_ne!(inner, grandchild);
                            return (outer, inner, grandchild);
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!(
                "timed out waiting for nested process tree pid file {:?}",
                pid_file
            );
        }
    }
}
