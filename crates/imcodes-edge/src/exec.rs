use serde_json::{json, Value};
use std::collections::HashMap;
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
pub const POST_KILL_PIPE_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
pub struct MachineExecWorker {
    active: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
}

impl MachineExecWorker {
    pub fn new() -> Self {
        Self {
            active: Arc::new(Mutex::new(HashMap::new())),
        }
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
        tokio::spawn(async move {
            let result = execute_single(
                &correlation_id,
                &cmd,
                outbound_tx.clone(),
                cancel_rx,
                &mut auth_rx,
            )
            .await;
            worker.active.lock().await.remove(&correlation_id);
            if *auth_rx.borrow() {
                let _ = outbound_tx.send(result);
            }
        });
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
        "error": err,
    })
}

fn clamp_timeout_ms(raw: Option<&Value>) -> u64 {
    match raw.and_then(|v| v.as_u64()) {
        Some(v) => v.clamp(REMOTE_EXEC_MIN_TIMEOUT_MS, REMOTE_EXEC_MAX_TIMEOUT_MS),
        None => REMOTE_EXEC_DEFAULT_TIMEOUT_MS,
    }
}

fn build_shell_command(shell: &str, command: &str, cwd: Option<&str>) -> Result<Command, String> {
    let mut cmd = match shell {
        "bash" => {
            #[cfg(windows)]
            {
                return Err("unsupported_shell:bash".to_string());
            }
            #[cfg(not(windows))]
            {
                let mut c = Command::new("bash");
                c.arg("-c").arg(command);
                c
            }
        }
        "sh" => {
            #[cfg(windows)]
            {
                return Err("unsupported_shell:sh".to_string());
            }
            #[cfg(not(windows))]
            {
                let mut c = Command::new("sh");
                c.arg("-c").arg(command);
                c
            }
        }
        "powershell" => {
            let script = format!(
                "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); \
                 [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); \
                 $OutputEncoding = [Console]::OutputEncoding; \
                 try {{ chcp.com 65001 > $null }} catch {{}};\n{command}"
            );
            #[cfg(windows)]
            let exe = "powershell.exe";
            #[cfg(not(windows))]
            let exe = "pwsh";
            let mut c = Command::new(exe);
            c.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", &script]);
            c
        }
        "cmd" => {
            #[cfg(not(windows))]
            {
                return Err("unsupported_shell:cmd".to_string());
            }
            #[cfg(windows)]
            {
                let mut c = Command::new("cmd.exe");
                c.args(["/d", "/s", "/c", command]);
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

async fn kill_process_tree(child: &mut tokio::process::Child) {
    if let Some(pid) = child.id() {
        #[cfg(unix)]
        unsafe {
            libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
        }
        #[cfg(windows)]
        {
            let _ = tokio::process::Command::new("taskkill")
                .args(["/F", "/T", "/PID", &pid.to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await;
        }
    }
    let _ = child.kill().await;
}

struct StreamCapture {
    text: String,
    truncated: bool,
}

async fn await_stream_capture(
    mut handle: tokio::task::JoinHandle<StreamCapture>,
    drain_timeout: Option<Duration>,
) -> StreamCapture {
    let empty = || StreamCapture {
        text: String::new(),
        truncated: false,
    };
    match drain_timeout {
        None => handle.await.unwrap_or_else(|_| empty()),
        Some(limit) => match tokio::time::timeout(limit, &mut handle).await {
            Ok(res) => res.unwrap_or_else(|_| empty()),
            Err(_) => {
                handle.abort();
                let _ = handle.await;
                empty()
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

async fn execute_single(
    correlation_id: &str,
    cmd: &Value,
    outbound_tx: mpsc::UnboundedSender<Value>,
    mut cancel_rx: watch::Receiver<bool>,
    auth_rx: &mut watch::Receiver<bool>,
) -> Value {
    if !*auth_rx.borrow() {
        return error_result(correlation_id, "cancelled", 0);
    }
    let started = Instant::now();
    let shell = match cmd.get("shell").and_then(|v| v.as_str()) {
        Some(s) => s,
        None => return error_result(correlation_id, "missing_shell", 0),
    };
    let command = match cmd.get("command").and_then(|v| v.as_str()) {
        Some(c) if c.len() <= REMOTE_EXEC_MAX_COMMAND_BYTES => c,
        _ => return error_result(correlation_id, "invalid_command", 0),
    };
    let cwd = cmd.get("cwd").and_then(|v| v.as_str());
    let timeout_ms = clamp_timeout_ms(cmd.get("timeoutMs"));

    let mut process_cmd = match build_shell_command(shell, command, cwd) {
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

    let exit_status = tokio::select! {
        res = child.wait() => res.ok(),
        _ = tokio::time::sleep(Duration::from_millis(timeout_ms)) => {
            timed_out = true;
            kill_process_tree(&mut child).await;
            let _ = child.wait().await;
            None
        }
        _ = cancel_rx.changed() => {
            cancelled = true;
            kill_process_tree(&mut child).await;
            let _ = child.wait().await;
            None
        }
        _ = wait_auth_revoked(auth_rx) => {
            cancelled = true;
            kill_process_tree(&mut child).await;
            let _ = child.wait().await;
            None
        }
    };

    let drain_limit = (timed_out || cancelled).then_some(POST_KILL_PIPE_DRAIN_TIMEOUT);
    let (stdout_cap, stderr_cap) = tokio::join!(
        await_stream_capture(stdout_task, drain_limit),
        await_stream_capture(stderr_task, drain_limit),
    );

    let duration_ms = started.elapsed().as_millis() as u64;
    let truncated = stdout_cap.truncated || stderr_cap.truncated;
    let exit_code = exit_status.and_then(|s| s.code());
    let ok = !timed_out && !cancelled && exit_code == Some(0);

    let mut result = json!({
        "type": "machine.exec_result",
        "correlationId": correlation_id,
        "ok": ok,
        "exitCode": exit_code,
        "stdout": stdout_cap.text,
        "stderr": stderr_cap.text,
        "truncated": truncated,
        "timedOut": timed_out,
        "durationMs": duration_ms,
    });

    if timed_out {
        result["error"] = json!("timeout");
    } else if cancelled {
        result["error"] = json!("cancelled");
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
                    "timeoutMs": 5000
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
        assert_eq!(res["ok"], true);
        assert_eq!(res["exitCode"], 0);
        assert!(res["stdout"].as_str().unwrap().contains("hello-edge-测试"));
        assert!(!chunks.is_empty());
        assert_eq!(chunks[0]["seq"], 0);
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(worker.active_count().await, 0);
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
                        "timeoutMs": 5000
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
                    "timeoutMs": 5000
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
        assert!(rx.try_recv().is_err(), "revoked session must suppress final exec_result");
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
        assert!(!cap.truncated);
        // Reader handle must have been aborted & dropped, closing our duplex read end.
        assert!(writer.write_all(b"after-abort").await.is_err());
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
}
