use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::{mpsc, watch, Mutex};
use tokio::time::Duration;

pub const MACHINE_TERMINAL_CAPABILITY: &str = "machine.terminal.v1";

pub const MAX_CONCURRENT_TERMINALS: usize = 8;
pub const TERMINAL_MIN_COLS: u16 = 1;
pub const TERMINAL_MAX_COLS: u16 = 500;
pub const TERMINAL_MIN_ROWS: u16 = 1;
pub const TERMINAL_MAX_ROWS: u16 = 200;
pub const TERMINAL_MAX_INPUT_BYTES: usize = 16_384;
pub const TERMINAL_OUTPUT_CHUNK_BYTES: usize = 16_384;
pub const TERMINAL_INPUT_QUEUE_CAPACITY: usize = 256;
pub const TERMINAL_MAX_ID_LEN: usize = 64;
pub const TERMINAL_MAX_CWD_BYTES: usize = 4_096;
pub const POST_EXIT_READER_DRAIN_TIMEOUT: Duration = Duration::from_millis(250);

#[derive(Debug, Clone)]
pub struct MachineTerminalManager {
    sessions: Arc<Mutex<HashMap<String, SessionSlot>>>,
}

#[derive(Debug, Clone)]
enum SessionSlot {
    Opening { cancel_tx: watch::Sender<bool> },
    Active(Arc<TerminalSessionHandle>),
}

#[derive(Debug)]
struct TerminalSessionHandle {
    input_tx: mpsc::Sender<Vec<u8>>,
    close_tx: watch::Sender<Option<String>>,
    resizer: Arc<PtyResizer>,
}

impl Default for MachineTerminalManager {
    fn default() -> Self {
        Self::new()
    }
}

impl MachineTerminalManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    #[allow(dead_code)]
    pub async fn active_count(&self) -> usize {
        self.sessions.lock().await.len()
    }

    pub async fn close_all(&self, reason: &str) {
        let slots: Vec<SessionSlot> = {
            let map = self.sessions.lock().await;
            map.values().cloned().collect()
        };
        for slot in slots {
            match slot {
                SessionSlot::Opening { cancel_tx } => {
                    let _ = cancel_tx.send(true);
                }
                SessionSlot::Active(handle) => {
                    let _ = handle.close_tx.send(Some(reason.to_string()));
                }
            }
        }
    }

    pub async fn dispatch(
        &self,
        msg_type: &str,
        cmd: Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        if !*auth_rx.borrow() {
            return;
        }
        match msg_type {
            "machine.terminal.open" => {
                self.handle_open(cmd, outbound_tx, auth_rx).await;
            }
            "machine.terminal.input" => {
                self.handle_input(cmd, outbound_tx, auth_rx).await;
            }
            "machine.terminal.resize" => {
                self.handle_resize(cmd, outbound_tx, auth_rx).await;
            }
            "machine.terminal.close" => {
                self.handle_close(cmd, outbound_tx, auth_rx).await;
            }
            _ => {}
        }
    }

    async fn handle_open(
        &self,
        cmd: Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        mut auth_rx: watch::Receiver<bool>,
    ) {
        let request_id = cmd
            .get("requestId")
            .and_then(|v| v.as_str())
            .filter(|s| s.len() <= 128 && !s.contains('\0'))
            .map(String::from);
        let raw_terminal_id = cmd.get("terminalId").and_then(|v| v.as_str());
        let terminal_id = match raw_terminal_id {
            Some(id) if is_valid_terminal_id(id) => id.to_string(),
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    None,
                    request_id.as_deref(),
                    "invalid_request",
                    Some("invalid terminalId"),
                );
                return;
            }
        };

        let cols = match parse_bounded_u16(cmd.get("cols"), TERMINAL_MIN_COLS, TERMINAL_MAX_COLS) {
            Some(v) => v,
            None => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "invalid_request",
                    Some("invalid cols"),
                );
                return;
            }
        };
        let rows = match parse_bounded_u16(cmd.get("rows"), TERMINAL_MIN_ROWS, TERMINAL_MAX_ROWS) {
            Some(v) => v,
            None => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "invalid_request",
                    Some("invalid rows"),
                );
                return;
            }
        };

        let shell_req = match cmd.get("shell") {
            None | Some(Value::Null) => "default",
            Some(Value::String(s)) if is_valid_shell_hint(s) => s.as_str(),
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "invalid_request",
                    Some("invalid shell"),
                );
                return;
            }
        };

        let cwd = match cmd.get("cwd") {
            None | Some(Value::Null) => None,
            Some(Value::String(s))
                if !s.is_empty() && !s.contains('\0') && s.len() <= TERMINAL_MAX_CWD_BYTES =>
            {
                if !Path::new(s).is_dir() {
                    send_error(
                        &outbound_tx,
                        &auth_rx,
                        Some(&terminal_id),
                        request_id.as_deref(),
                        "invalid_cwd",
                        Some("working directory does not exist"),
                    );
                    return;
                }
                Some(s.clone())
            }
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "invalid_cwd",
                    Some("invalid cwd"),
                );
                return;
            }
        };

        let resolved_shell = match resolve_shell_spec(shell_req) {
            Ok(spec) => spec,
            Err((code, msg)) => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    code,
                    Some(&msg),
                );
                return;
            }
        };

        let (cancel_open_tx, cancel_open_rx) = watch::channel(false);
        {
            let mut map = self.sessions.lock().await;
            if map.contains_key(&terminal_id) {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "duplicate_terminal_id",
                    Some("terminal session already exists"),
                );
                return;
            }
            if map.len() >= MAX_CONCURRENT_TERMINALS {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(&terminal_id),
                    request_id.as_deref(),
                    "busy",
                    Some("maximum concurrent terminal sessions reached"),
                );
                return;
            }
            map.insert(
                terminal_id.clone(),
                SessionSlot::Opening {
                    cancel_tx: cancel_open_tx,
                },
            );
        }

        let manager = self.clone();
        let tid = terminal_id.clone();
        let req_id_clone = request_id.clone();
        let shell_label = resolved_shell.label.clone();

        tokio::spawn(async move {
            let spawn_res = tokio::task::spawn_blocking(move || {
                spawn_pty_session(&resolved_shell, cwd.as_deref(), cols, rows)
            })
            .await;

            let mut spawned = match spawn_res {
                Ok(Ok(s)) => s,
                Ok(Err((code, msg))) => {
                    manager.sessions.lock().await.remove(&tid);
                    send_error(
                        &outbound_tx,
                        &auth_rx,
                        Some(&tid),
                        req_id_clone.as_deref(),
                        code,
                        Some(&msg),
                    );
                    return;
                }
                Err(e) => {
                    manager.sessions.lock().await.remove(&tid);
                    send_error(
                        &outbound_tx,
                        &auth_rx,
                        Some(&tid),
                        req_id_clone.as_deref(),
                        "spawn_failed",
                        Some(&format!("pty spawn task error: {e}")),
                    );
                    return;
                }
            };

            if *cancel_open_rx.borrow() || !*auth_rx.borrow() {
                spawned.terminate_sync();
                manager.sessions.lock().await.remove(&tid);
                return;
            }

            let (input_tx, mut input_rx) = mpsc::channel::<Vec<u8>>(TERMINAL_INPUT_QUEUE_CAPACITY);
            let (close_tx, mut close_rx) = watch::channel::<Option<String>>(None);
            let handle = Arc::new(TerminalSessionHandle {
                input_tx,
                close_tx,
                resizer: Arc::clone(&spawned.resizer),
            });

            {
                let mut map = manager.sessions.lock().await;
                if *cancel_open_rx.borrow() || !*auth_rx.borrow() || !map.contains_key(&tid) {
                    drop(map);
                    spawned.terminate_sync();
                    manager.sessions.lock().await.remove(&tid);
                    return;
                }
                map.insert(tid.clone(), SessionSlot::Active(handle));
            }

            let mut opened = json!({
                "type": "machine.terminal.opened",
                "terminalId": tid,
                "shell": shell_label,
                "cols": cols,
                "rows": rows,
            });
            if let Some(pid) = spawned.pid {
                opened["pid"] = json!(pid);
            }
            if let Some(ref req) = req_id_clone {
                opened["requestId"] = json!(req);
            }
            if *auth_rx.borrow() && outbound_tx.send(opened).is_err() {
                spawned.terminate_sync();
                manager.sessions.lock().await.remove(&tid);
                return;
            }

            // Start I/O threads strictly AFTER sending `machine.terminal.opened`
            // so initial prompt output never races ahead of `opened`.
            let reader_file = spawned.reader.take().expect("pty reader present");
            let mut writer_file = spawned.writer.take().expect("pty writer present");
            let mut child_wait = spawned.waiter.take().expect("pty child waiter present");
            let resizer_for_kill = Arc::clone(&spawned.resizer);
            let kill_handle = spawned.killer.take().expect("pty killer present");

            let writer_task = tokio::task::spawn_blocking(move || {
                while let Some(chunk) = input_rx.blocking_recv() {
                    if writer_file.write_all(&chunk).is_err() {
                        break;
                    }
                    let _ = writer_file.flush();
                }
            });

            let output_seq = Arc::new(AtomicU64::new(0));
            let stop_reader = Arc::new(AtomicBool::new(false));
            let stop_reader_flag = Arc::clone(&stop_reader);
            let tid_out = tid.clone();
            let out_tx_reader = outbound_tx.clone();
            let auth_rx_reader = auth_rx.clone();
            let mut reader_task = tokio::task::spawn_blocking(move || {
                let mut reader = reader_file;
                let mut buf = vec![0u8; TERMINAL_OUTPUT_CHUNK_BYTES];
                loop {
                    if stop_reader_flag.load(Ordering::Relaxed) {
                        break;
                    }
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            if !*auth_rx_reader.borrow() {
                                break;
                            }
                            let seq = output_seq.fetch_add(1, Ordering::Relaxed) + 1;
                            let encoded = BASE64.encode(&buf[..n]);
                            if out_tx_reader
                                .send(json!({
                                    "type": "machine.terminal.output",
                                    "terminalId": tid_out,
                                    "data": encoded,
                                    "seq": seq,
                                }))
                                .is_err()
                            {
                                break;
                            }
                        }
                        Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
            });

            let mut wait_task = tokio::task::spawn_blocking(move || child_wait.wait());

            let (exit_status, close_reason): (Option<ExitStatusInfo>, Option<String>) = tokio::select! {
                wait_res = &mut wait_task => {
                    let info = wait_res.unwrap_or_default();
                    // Allow remaining buffered PTY bytes to flush before `exit`.
                    let _ = tokio::time::timeout(POST_EXIT_READER_DRAIN_TIMEOUT, &mut reader_task).await;
                    (Some(info), None)
                }
                changed = close_rx.changed() => {
                    let reason = if changed.is_ok() {
                        close_rx.borrow().clone()
                    } else {
                        Some("closed".to_string())
                    };
                    stop_reader.store(true, Ordering::Relaxed);
                    resizer_for_kill.close_handle();
                    let _ = tokio::task::spawn_blocking(move || kill_handle.kill()).await;
                    let info = tokio::time::timeout(Duration::from_secs(2), &mut wait_task)
                        .await
                        .ok()
                        .and_then(|r| r.ok());
                    let _ = tokio::time::timeout(POST_EXIT_READER_DRAIN_TIMEOUT, &mut reader_task).await;
                    (info, reason)
                }
                changed = auth_rx.changed() => {
                    if changed.is_ok() && !*auth_rx.borrow() {
                        stop_reader.store(true, Ordering::Relaxed);
                        resizer_for_kill.close_handle();
                        let _ = tokio::task::spawn_blocking(move || kill_handle.kill()).await;
                        let _ = tokio::time::timeout(Duration::from_secs(2), &mut wait_task).await;
                        let _ = tokio::time::timeout(POST_EXIT_READER_DRAIN_TIMEOUT, &mut reader_task).await;
                        (None, Some("authority_revoked".to_string()))
                    } else {
                        stop_reader.store(true, Ordering::Relaxed);
                        resizer_for_kill.close_handle();
                        let _ = tokio::task::spawn_blocking(move || kill_handle.kill()).await;
                        (None, Some("auth_channel_closed".to_string()))
                    }
                }
            };

            stop_reader.store(true, Ordering::Relaxed);
            resizer_for_kill.close_handle();
            drop(writer_task);

            manager.sessions.lock().await.remove(&tid);

            if *auth_rx.borrow() {
                let mut exit_frame = json!({
                    "type": "machine.terminal.exit",
                    "terminalId": tid,
                    "exitCode": exit_status.as_ref().and_then(|s| s.exit_code),
                });
                if let Some(sig) = exit_status.as_ref().and_then(|s| s.signal.as_ref()) {
                    exit_frame["signal"] = json!(sig);
                }
                if let Some(reason) = close_reason {
                    exit_frame["reason"] = json!(reason);
                }
                let _ = outbound_tx.send(exit_frame);
            }
        });
    }

    async fn handle_input(
        &self,
        cmd: Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        let terminal_id = match cmd.get("terminalId").and_then(|v| v.as_str()) {
            Some(id) if is_valid_terminal_id(id) => id,
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    None,
                    None,
                    "invalid_request",
                    Some("invalid terminalId"),
                );
                return;
            }
        };
        let encoded = match cmd.get("data").and_then(|v| v.as_str()) {
            Some(s) if !s.is_empty() && s.len() <= 24_576 => s,
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(terminal_id),
                    None,
                    "invalid_request",
                    Some("invalid input data"),
                );
                return;
            }
        };
        let decoded = match BASE64.decode(encoded.as_bytes()) {
            Ok(bytes) if !bytes.is_empty() && bytes.len() <= TERMINAL_MAX_INPUT_BYTES => bytes,
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(terminal_id),
                    None,
                    "invalid_request",
                    Some("invalid base64 input chunk"),
                );
                return;
            }
        };

        let slot = { self.sessions.lock().await.get(terminal_id).cloned() };
        match slot {
            Some(SessionSlot::Active(handle)) => {
                if handle.input_tx.try_send(decoded).is_err() {
                    send_error(
                        &outbound_tx,
                        &auth_rx,
                        Some(terminal_id),
                        None,
                        "io_error",
                        Some("terminal input channel closed or saturated"),
                    );
                }
            }
            Some(SessionSlot::Opening { .. }) => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(terminal_id),
                    None,
                    "busy",
                    Some("terminal is still opening"),
                );
            }
            None => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(terminal_id),
                    None,
                    "not_found",
                    Some("terminal session not found"),
                );
            }
        }
    }

    async fn handle_resize(
        &self,
        cmd: Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        let terminal_id = match cmd.get("terminalId").and_then(|v| v.as_str()) {
            Some(id) if is_valid_terminal_id(id) => id,
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    None,
                    None,
                    "invalid_request",
                    Some("invalid terminalId"),
                );
                return;
            }
        };
        let cols = match parse_bounded_u16(cmd.get("cols"), TERMINAL_MIN_COLS, TERMINAL_MAX_COLS) {
            Some(v) => v,
            None => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(terminal_id),
                    None,
                    "invalid_request",
                    Some("invalid cols"),
                );
                return;
            }
        };
        let rows = match parse_bounded_u16(cmd.get("rows"), TERMINAL_MIN_ROWS, TERMINAL_MAX_ROWS) {
            Some(v) => v,
            None => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(terminal_id),
                    None,
                    "invalid_request",
                    Some("invalid rows"),
                );
                return;
            }
        };

        let slot = { self.sessions.lock().await.get(terminal_id).cloned() };
        match slot {
            Some(SessionSlot::Active(handle)) => {
                if let Err(err) = handle.resizer.resize(cols, rows) {
                    send_error(
                        &outbound_tx,
                        &auth_rx,
                        Some(terminal_id),
                        None,
                        "io_error",
                        Some(&err),
                    );
                }
            }
            Some(SessionSlot::Opening { .. }) => {}
            None => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    Some(terminal_id),
                    None,
                    "not_found",
                    Some("terminal session not found"),
                );
            }
        }
    }

    async fn handle_close(
        &self,
        cmd: Value,
        outbound_tx: mpsc::UnboundedSender<Value>,
        auth_rx: watch::Receiver<bool>,
    ) {
        let terminal_id = match cmd.get("terminalId").and_then(|v| v.as_str()) {
            Some(id) if is_valid_terminal_id(id) => id,
            _ => {
                send_error(
                    &outbound_tx,
                    &auth_rx,
                    None,
                    None,
                    "invalid_request",
                    Some("invalid terminalId"),
                );
                return;
            }
        };
        let reason = cmd
            .get("reason")
            .and_then(|v| v.as_str())
            .filter(|s| s.len() <= 128 && !s.contains('\0'))
            .unwrap_or("closed")
            .to_string();

        let slot = { self.sessions.lock().await.get(terminal_id).cloned() };
        match slot {
            Some(SessionSlot::Opening { cancel_tx }) => {
                let _ = cancel_tx.send(true);
            }
            Some(SessionSlot::Active(handle)) => {
                let _ = handle.close_tx.send(Some(reason));
            }
            None => {
                // Idempotent close; ignore or emit exit only when active.
            }
        }
    }
}

fn send_error(
    outbound_tx: &mpsc::UnboundedSender<Value>,
    auth_rx: &watch::Receiver<bool>,
    terminal_id: Option<&str>,
    request_id: Option<&str>,
    code: &str,
    message: Option<&str>,
) {
    if !*auth_rx.borrow() {
        return;
    }
    let mut payload = json!({
        "type": "machine.terminal.error",
        "code": code,
    });
    if let Some(tid) = terminal_id {
        payload["terminalId"] = json!(tid);
    }
    if let Some(req) = request_id {
        payload["requestId"] = json!(req);
    }
    if let Some(msg) = message {
        let truncated: String = msg.chars().take(512).collect();
        payload["message"] = json!(truncated);
    }
    let _ = outbound_tx.send(payload);
}

pub fn is_valid_terminal_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= TERMINAL_MAX_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn parse_bounded_u16(val: Option<&Value>, min: u16, max: u16) -> Option<u16> {
    let n = val?.as_u64()?;
    if n < min as u64 || n > max as u64 {
        return None;
    }
    Some(n as u16)
}

fn is_valid_shell_hint(shell: &str) -> bool {
    matches!(
        shell,
        "default" | "bash" | "sh" | "zsh" | "powershell" | "cmd"
    )
}

#[derive(Debug, Clone)]
struct ShellSpec {
    executable: String,
    args: Vec<String>,
    label: String,
}

fn resolve_shell_spec(hint: &str) -> Result<ShellSpec, (&'static str, String)> {
    #[cfg(unix)]
    {
        match hint {
            "default" => {
                if let Ok(env_shell) = std::env::var("SHELL") {
                    let trimmed = env_shell.trim();
                    if !trimmed.is_empty() && Path::new(trimmed).is_file() {
                        let label = Path::new(trimmed)
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or("sh")
                            .to_string();
                        return Ok(ShellSpec {
                            executable: trimmed.to_string(),
                            args: vec!["-i".to_string()],
                            label,
                        });
                    }
                }
                for (path, label) in [("/bin/bash", "bash"), ("/bin/zsh", "zsh"), ("/bin/sh", "sh")]
                {
                    if Path::new(path).is_file() {
                        return Ok(ShellSpec {
                            executable: path.to_string(),
                            args: vec!["-i".to_string()],
                            label: label.to_string(),
                        });
                    }
                }
                Ok(ShellSpec {
                    executable: "sh".to_string(),
                    args: vec!["-i".to_string()],
                    label: "sh".to_string(),
                })
            }
            "bash" => Ok(ShellSpec {
                executable: "bash".to_string(),
                args: vec!["-i".to_string()],
                label: "bash".to_string(),
            }),
            "sh" => Ok(ShellSpec {
                executable: "sh".to_string(),
                args: vec!["-i".to_string()],
                label: "sh".to_string(),
            }),
            "zsh" => Ok(ShellSpec {
                executable: "zsh".to_string(),
                args: vec!["-i".to_string()],
                label: "zsh".to_string(),
            }),
            "powershell" => Ok(ShellSpec {
                executable: "pwsh".to_string(),
                args: vec!["-NoLogo".to_string()],
                label: "powershell".to_string(),
            }),
            "cmd" => Err((
                "unsupported_shell",
                "cmd shell is only supported on Windows".to_string(),
            )),
            other => Err(("invalid_request", format!("invalid shell: {other}"))),
        }
    }

    #[cfg(windows)]
    {
        match hint {
            "default" | "powershell" => Ok(ShellSpec {
                executable: "powershell.exe".to_string(),
                args: vec!["-NoLogo".to_string()],
                label: "powershell".to_string(),
            }),
            "cmd" => Ok(ShellSpec {
                executable: "cmd.exe".to_string(),
                args: Vec::new(),
                label: "cmd".to_string(),
            }),
            "bash" | "sh" | "zsh" => Err((
                "unsupported_shell",
                format!("shell '{hint}' is not supported natively on Windows"),
            )),
            other => Err(("invalid_request", format!("invalid shell: {other}"))),
        }
    }
}

#[derive(Debug, Default)]
struct ExitStatusInfo {
    exit_code: Option<i32>,
    signal: Option<String>,
}

struct SpawnedPty {
    pid: Option<u32>,
    reader: Option<Box<dyn Read + Send>>,
    writer: Option<Box<dyn Write + Send>>,
    waiter: Option<Box<dyn ChildWaiter + Send>>,
    killer: Option<Box<dyn ChildKiller + Send>>,
    resizer: Arc<PtyResizer>,
}

impl SpawnedPty {
    fn terminate_sync(&mut self) {
        self.resizer.close_handle();
        if let Some(killer) = self.killer.take() {
            killer.kill();
        }
        if let Some(mut waiter) = self.waiter.take() {
            let _ = waiter.wait();
        }
    }
}

trait ChildWaiter: Send {
    fn wait(&mut self) -> ExitStatusInfo;
}

trait ChildKiller: Send {
    fn kill(self: Box<Self>);
}

#[cfg(unix)]
mod platform_pty {
    use super::*;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::process::{CommandExt, ExitStatusExt};
    use std::process::{Child, Command, Stdio};

    #[derive(Debug)]
    pub struct PtyResizer {
        fd: std::sync::Mutex<Option<OwnedFd>>,
    }

    impl PtyResizer {
        pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
            let guard = self.fd.lock().map_err(|_| "resizer_lock_poisoned".to_string())?;
            let fd = guard
                .as_ref()
                .ok_or_else(|| "terminal closed".to_string())?
                .as_raw_fd();
            let ws = libc::winsize {
                ws_row: rows,
                ws_col: cols,
                ws_xpixel: 0,
                ws_ypixel: 0,
            };
            let rc = unsafe { libc::ioctl(fd, libc::TIOCSWINSZ as _, &ws) };
            if rc != 0 {
                return Err(format!("ioctl TIOCSWINSZ failed: {}", std::io::Error::last_os_error()));
            }
            Ok(())
        }

        pub fn close_handle(&self) {
            if let Ok(mut guard) = self.fd.lock() {
                let _ = guard.take();
            }
        }
    }

    struct UnixChildWaiter(Child);

    impl ChildWaiter for UnixChildWaiter {
        fn wait(&mut self) -> ExitStatusInfo {
            match self.0.wait() {
                Ok(status) => ExitStatusInfo {
                    exit_code: status.code(),
                    signal: status.signal().map(|s| format!("SIG{s}")),
                },
                Err(_) => ExitStatusInfo::default(),
            }
        }
    }

    struct UnixChildKiller {
        pid: u32,
    }

    impl ChildKiller for UnixChildKiller {
        fn kill(self: Box<Self>) {
            unsafe {
                libc::kill(-(self.pid as libc::pid_t), libc::SIGKILL);
                libc::kill(self.pid as libc::pid_t, libc::SIGKILL);
            }
        }
    }

    fn set_cloexec(fd: libc::c_int) {
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFD);
            if flags >= 0 {
                let _ = libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
            }
        }
    }

    pub fn spawn(
        shell: &ShellSpec,
        cwd: Option<&str>,
        cols: u16,
        rows: u16,
    ) -> Result<SpawnedPty, (&'static str, String)> {
        let mut master_raw: libc::c_int = -1;
        let mut slave_raw: libc::c_int = -1;
        let ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let rc = unsafe {
            libc::openpty(
                &mut master_raw,
                &mut slave_raw,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &ws,
            )
        };
        if rc != 0 {
            return Err((
                "spawn_failed",
                format!("openpty failed: {}", std::io::Error::last_os_error()),
            ));
        }

        set_cloexec(master_raw);
        set_cloexec(slave_raw);

        let master_fd = unsafe { OwnedFd::from_raw_fd(master_raw) };
        let slave_fd = unsafe { OwnedFd::from_raw_fd(slave_raw) };

        let reader_fd = master_fd
            .try_clone()
            .map_err(|e| ("spawn_failed", format!("dup master reader failed: {e}")))?;
        let writer_fd = master_fd
            .try_clone()
            .map_err(|e| ("spawn_failed", format!("dup master writer failed: {e}")))?;

        let mut cmd = Command::new(&shell.executable);
        cmd.args(&shell.args);
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }
        cmd.stdin(Stdio::null());
        cmd.stdout(Stdio::null());
        cmd.stderr(Stdio::null());
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        if std::env::var_os("LANG").is_none() {
            cmd.env("LANG", "C.UTF-8");
        }

        let slave_fd_num = slave_fd.as_raw_fd();
        unsafe {
            cmd.pre_exec(move || {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::ioctl(slave_fd_num, libc::TIOCSCTTY as _, 0) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::dup2(slave_fd_num, 0) == -1
                    || libc::dup2(slave_fd_num, 1) == -1
                    || libc::dup2(slave_fd_num, 2) == -1
                {
                    return Err(std::io::Error::last_os_error());
                }
                if slave_fd_num > 2 {
                    libc::close(slave_fd_num);
                }
                #[cfg(target_os = "linux")]
                {
                    const PATH: &[u8] = b"/proc/self/oom_score_adj\0";
                    const VAL: &[u8] = b"600";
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

        let child = cmd
            .spawn()
            .map_err(|e| ("spawn_failed", format!("failed to spawn shell '{}': {e}", shell.executable)))?;
        drop(slave_fd);

        let pid = child.id();
        Ok(SpawnedPty {
            pid: Some(pid),
            reader: Some(Box::new(std::fs::File::from(reader_fd))),
            writer: Some(Box::new(std::fs::File::from(writer_fd))),
            waiter: Some(Box::new(UnixChildWaiter(child))),
            killer: Some(Box::new(UnixChildKiller { pid })),
            resizer: Arc::new(PtyResizer {
                fd: std::sync::Mutex::new(Some(master_fd)),
            }),
        })
    }
}

#[cfg(windows)]
mod platform_pty {
    use super::*;
    use std::collections::BTreeMap;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::FromRawHandle;
    use std::ptr;

    type HANDLE = *mut c_void;
    type HPCON = *mut c_void;
    type HRESULT = i32;
    type BOOL = i32;
    type DWORD = u32;

    const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE: usize = 0x0002_0016;
    const EXTENDED_STARTUPINFO_PRESENT: DWORD = 0x0008_0000;
    const CREATE_UNICODE_ENVIRONMENT: DWORD = 0x0000_0400;
    const INFINITE: DWORD = 0xFFFF_FFFF;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: DWORD = 0x0000_2000;

    #[repr(C)]
    #[derive(Copy, Clone)]
    struct COORD {
        x: i16,
        y: i16,
    }

    #[repr(C)]
    struct SECURITY_ATTRIBUTES {
        n_length: DWORD,
        lp_security_descriptor: *mut c_void,
        b_inherit_handle: BOOL,
    }

    #[repr(C)]
    struct STARTUPINFOW {
        cb: DWORD,
        lp_reserved: *mut u16,
        lp_desktop: *mut u16,
        lp_title: *mut u16,
        dw_x: DWORD,
        dw_y: DWORD,
        dw_x_size: DWORD,
        dw_y_size: DWORD,
        dw_x_count_chars: DWORD,
        dw_y_count_chars: DWORD,
        dw_fill_attribute: DWORD,
        dw_flags: DWORD,
        w_show_window: u16,
        cb_reserved2: u16,
        lp_reserved2: *mut u8,
        h_std_input: HANDLE,
        h_std_output: HANDLE,
        h_std_error: HANDLE,
    }

    #[repr(C)]
    struct STARTUPINFOEXW {
        startup_info: STARTUPINFOW,
        lp_attribute_list: *mut c_void,
    }

    #[repr(C)]
    struct PROCESS_INFORMATION {
        h_process: HANDLE,
        h_thread: HANDLE,
        dw_process_id: DWORD,
        dw_thread_id: DWORD,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IO_COUNTERS {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: DWORD,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: DWORD,
        affinity: usize,
        priority_class: DWORD,
        scheduling_class: DWORD,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        basic_limit_information: JOBOBJECT_BASIC_LIMIT_INFORMATION,
        io_info: IO_COUNTERS,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreatePipe(
            h_read_pipe: *mut HANDLE,
            h_write_pipe: *mut HANDLE,
            lp_pipe_attributes: *const SECURITY_ATTRIBUTES,
            n_size: DWORD,
        ) -> BOOL;
        fn CloseHandle(h_object: HANDLE) -> BOOL;
        fn CreatePseudoConsole(
            size: COORD,
            h_input: HANDLE,
            h_output: HANDLE,
            dw_flags: DWORD,
            ph_pc: *mut HPCON,
        ) -> HRESULT;
        fn ResizePseudoConsole(h_pc: HPCON, size: COORD) -> HRESULT;
        fn ClosePseudoConsole(h_pc: HPCON);
        fn InitializeProcThreadAttributeList(
            lp_attribute_list: *mut c_void,
            dw_attribute_count: DWORD,
            dw_flags: DWORD,
            lp_size: *mut usize,
        ) -> BOOL;
        fn UpdateProcThreadAttribute(
            lp_attribute_list: *mut c_void,
            dw_flags: DWORD,
            attribute: usize,
            lp_value: *const c_void,
            cb_size: usize,
            lp_previous_value: *mut c_void,
            lp_return_size: *mut usize,
        ) -> BOOL;
        fn DeleteProcThreadAttributeList(lp_attribute_list: *mut c_void);
        fn CreateProcessW(
            lp_application_name: *const u16,
            lp_command_line: *mut u16,
            lp_process_attributes: *const SECURITY_ATTRIBUTES,
            lp_thread_attributes: *const SECURITY_ATTRIBUTES,
            b_inherit_handles: BOOL,
            dw_creation_flags: DWORD,
            lp_environment: *const c_void,
            lp_current_directory: *const u16,
            lp_startup_info: *const STARTUPINFOW,
            lp_process_information: *mut PROCESS_INFORMATION,
        ) -> BOOL;
        fn WaitForSingleObject(h_handle: HANDLE, dw_milliseconds: DWORD) -> DWORD;
        fn GetExitCodeProcess(h_process: HANDLE, lp_exit_code: *mut DWORD) -> BOOL;
        fn CreateJobObjectW(
            lp_job_attributes: *const SECURITY_ATTRIBUTES,
            lp_name: *const u16,
        ) -> HANDLE;
        fn SetInformationJobObject(
            h_job: HANDLE,
            job_object_information_class: i32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: DWORD,
        ) -> BOOL;
        fn AssignProcessToJobObject(h_job: HANDLE, h_process: HANDLE) -> BOOL;
        fn TerminateJobObject(h_job: HANDLE, u_exit_code: u32) -> BOOL;
        fn TerminateProcess(h_process: HANDLE, u_exit_code: u32) -> BOOL;
    }

    #[derive(Debug)]
    struct OwnedHandle(HANDLE);
    unsafe impl Send for OwnedHandle {}
    unsafe impl Sync for OwnedHandle {}
    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    #[derive(Debug)]
    struct OwnedHpcon(HPCON);
    unsafe impl Send for OwnedHpcon {}
    unsafe impl Sync for OwnedHpcon {}
    impl Drop for OwnedHpcon {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    ClosePseudoConsole(self.0);
                }
            }
        }
    }

    #[derive(Debug)]
    pub struct PtyResizer {
        hpcon: std::sync::Mutex<Option<OwnedHpcon>>,
    }

    impl PtyResizer {
        pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
            let guard = self
                .hpcon
                .lock()
                .map_err(|_| "resizer_lock_poisoned".to_string())?;
            let hpc = guard
                .as_ref()
                .ok_or_else(|| "terminal closed".to_string())?;
            let size = COORD {
                x: cols.min(i16::MAX as u16) as i16,
                y: rows.min(i16::MAX as u16) as i16,
            };
            let hr = unsafe { ResizePseudoConsole(hpc.0, size) };
            if hr != 0 {
                return Err(format!("ResizePseudoConsole failed: 0x{hr:08x}"));
            }
            Ok(())
        }

        pub fn close_handle(&self) {
            if let Ok(mut guard) = self.hpcon.lock() {
                let _ = guard.take();
            }
        }
    }

    struct WinChildWaiter {
        process: OwnedHandle,
        _job: Option<OwnedHandle>,
    }

    impl ChildWaiter for WinChildWaiter {
        fn wait(&mut self) -> ExitStatusInfo {
            unsafe {
                WaitForSingleObject(self.process.0, INFINITE);
                let mut code: DWORD = 0;
                if GetExitCodeProcess(self.process.0, &mut code) != 0 {
                    ExitStatusInfo {
                        exit_code: Some(code as i32),
                        signal: None,
                    }
                } else {
                    ExitStatusInfo::default()
                }
            }
        }
    }

    struct WinChildKiller {
        process: HANDLE,
        job: Option<HANDLE>,
    }
    unsafe impl Send for WinChildKiller {}

    impl ChildKiller for WinChildKiller {
        fn kill(self: Box<Self>) {
            unsafe {
                if let Some(job) = self.job {
                    if !job.is_null() {
                        TerminateJobObject(job, 1);
                    }
                }
                if !self.process.is_null() {
                    TerminateProcess(self.process, 1);
                }
            }
        }
    }

    fn build_unicode_env_block() -> Vec<u16> {
        let mut merged: BTreeMap<String, (String, String)> = BTreeMap::new();
        for (k, v) in std::env::vars_os() {
            let ks = k.to_string_lossy().into_owned();
            let vs = v.to_string_lossy().into_owned();
            merged.insert(ks.to_ascii_uppercase(), (ks, vs));
        }
        merged
            .entry("TERM".to_string())
            .or_insert_with(|| ("TERM".to_string(), "xterm-256color".to_string()));
        merged
            .entry("COLORTERM".to_string())
            .or_insert_with(|| ("COLORTERM".to_string(), "truecolor".to_string()));
        merged.insert(
            "PYTHONUTF8".to_string(),
            ("PYTHONUTF8".to_string(), "1".to_string()),
        );
        merged.insert(
            "PYTHONIOENCODING".to_string(),
            ("PYTHONIOENCODING".to_string(), "utf-8".to_string()),
        );

        let mut block = Vec::<u16>::new();
        for (_, (k, v)) in merged {
            block.extend(std::ffi::OsStr::new(&k).encode_wide());
            block.push(b'=' as u16);
            block.extend(std::ffi::OsStr::new(&v).encode_wide());
            block.push(0);
        }
        block.push(0);
        block
    }

    pub fn spawn(
        shell: &ShellSpec,
        cwd: Option<&str>,
        cols: u16,
        rows: u16,
    ) -> Result<SpawnedPty, (&'static str, String)> {
        unsafe {
            let mut in_read: HANDLE = ptr::null_mut();
            let mut in_write: HANDLE = ptr::null_mut();
            let mut out_read: HANDLE = ptr::null_mut();
            let mut out_write: HANDLE = ptr::null_mut();

            if CreatePipe(&mut in_read, &mut in_write, ptr::null(), 0) == 0 {
                return Err((
                    "spawn_failed",
                    format!("CreatePipe input failed: {}", std::io::Error::last_os_error()),
                ));
            }
            let in_read_guard = OwnedHandle(in_read);
            let in_write_guard = OwnedHandle(in_write);

            if CreatePipe(&mut out_read, &mut out_write, ptr::null(), 0) == 0 {
                return Err((
                    "spawn_failed",
                    format!("CreatePipe output failed: {}", std::io::Error::last_os_error()),
                ));
            }
            let out_read_guard = OwnedHandle(out_read);
            let out_write_guard = OwnedHandle(out_write);

            let mut hpcon: HPCON = ptr::null_mut();
            let size = COORD {
                x: cols.min(i16::MAX as u16) as i16,
                y: rows.min(i16::MAX as u16) as i16,
            };
            let hr = CreatePseudoConsole(size, in_read_guard.0, out_write_guard.0, 0, &mut hpcon);
            if hr != 0 || hpcon.is_null() {
                return Err((
                    "spawn_failed",
                    format!("CreatePseudoConsole failed: 0x{hr:08x}"),
                ));
            }
            let hpcon_guard = OwnedHpcon(hpcon);

            // Close pipe ends owned by ConPTY in this process once CreatePseudoConsole succeeded.
            drop(in_read_guard);
            drop(out_write_guard);

            let mut attr_size: usize = 0;
            InitializeProcThreadAttributeList(ptr::null_mut(), 1, 0, &mut attr_size);
            if attr_size == 0 {
                return Err(("spawn_failed", "InitializeProcThreadAttributeList returned 0".into()));
            }
            let mut attr_buf = vec![0u8; attr_size];
            let attr_ptr = attr_buf.as_mut_ptr() as *mut c_void;
            if InitializeProcThreadAttributeList(attr_ptr, 1, 0, &mut attr_size) == 0 {
                return Err((
                    "spawn_failed",
                    format!(
                        "InitializeProcThreadAttributeList failed: {}",
                        std::io::Error::last_os_error()
                    ),
                ));
            }
            struct AttrListGuard(*mut c_void);
            impl Drop for AttrListGuard {
                fn drop(&mut self) {
                    unsafe {
                        DeleteProcThreadAttributeList(self.0);
                    }
                }
            }
            let _attr_guard = AttrListGuard(attr_ptr);

            if UpdateProcThreadAttribute(
                attr_ptr,
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                hpcon_guard.0,
                std::mem::size_of::<HPCON>(),
                ptr::null_mut(),
                ptr::null_mut(),
            ) == 0
            {
                return Err((
                    "spawn_failed",
                    format!(
                        "UpdateProcThreadAttribute failed: {}",
                        std::io::Error::last_os_error()
                    ),
                ));
            }

            let mut cmdline = shell.executable.clone();
            for arg in &shell.args {
                cmdline.push(' ');
                cmdline.push_str(arg);
            }
            let mut cmdline_w: Vec<u16> = std::ffi::OsStr::new(&cmdline)
                .encode_wide()
                .chain(Some(0))
                .collect();
            let cwd_w: Option<Vec<u16>> = cwd.map(|d| {
                std::ffi::OsStr::new(d)
                    .encode_wide()
                    .chain(Some(0))
                    .collect()
            });
            let env_block = build_unicode_env_block();

            let mut si: STARTUPINFOEXW = std::mem::zeroed();
            si.startup_info.cb = std::mem::size_of::<STARTUPINFOEXW>() as DWORD;
            si.lp_attribute_list = attr_ptr;
            let mut pi: PROCESS_INFORMATION = std::mem::zeroed();

            if CreateProcessW(
                ptr::null(),
                cmdline_w.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                0,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                env_block.as_ptr() as *const c_void,
                cwd_w.as_ref().map_or(ptr::null(), |v| v.as_ptr()),
                &si.startup_info,
                &mut pi,
            ) == 0
            {
                return Err((
                    "spawn_failed",
                    format!("CreateProcessW failed: {}", std::io::Error::last_os_error()),
                ));
            }
            if !pi.h_thread.is_null() {
                CloseHandle(pi.h_thread);
            }

            let proc_guard = OwnedHandle(pi.h_process);
            let job_handle = CreateJobObjectW(ptr::null(), ptr::null());
            let job_guard = if !job_handle.is_null() {
                let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                limits.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let _ = SetInformationJobObject(
                    job_handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    &limits as *const _ as *const c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as DWORD,
                );
                let _ = AssignProcessToJobObject(job_handle, proc_guard.0);
                Some(OwnedHandle(job_handle))
            } else {
                None
            };

            let out_read_raw = out_read_guard.0;
            std::mem::forget(out_read_guard);
            let in_write_raw = in_write_guard.0;
            std::mem::forget(in_write_guard);

            let killer = Box::new(WinChildKiller {
                process: proc_guard.0,
                job: job_guard.as_ref().map(|j| j.0),
            });

            Ok(SpawnedPty {
                pid: Some(pi.dw_process_id),
                reader: Some(Box::new(std::fs::File::from_raw_handle(out_read_raw))),
                writer: Some(Box::new(std::fs::File::from_raw_handle(in_write_raw))),
                waiter: Some(Box::new(WinChildWaiter {
                    process: proc_guard,
                    _job: job_guard,
                })),
                killer: Some(killer),
                resizer: Arc::new(PtyResizer {
                    hpcon: std::sync::Mutex::new(Some(hpcon_guard)),
                }),
            })
        }
    }
}

use platform_pty::{spawn as spawn_pty_session, PtyResizer};

#[cfg(test)]
mod tests {
    use super::*;

    async fn recv_until<F>(rx: &mut mpsc::UnboundedReceiver<Value>, mut pred: F) -> Value
    where
        F: FnMut(&Value) -> bool,
    {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
            let msg = tokio::time::timeout(rem, rx.recv())
                .await
                .expect("timed out waiting for terminal message")
                .expect("terminal channel closed");
            if pred(&msg) {
                return msg;
            }
        }
    }

    #[tokio::test]
    async fn rejects_invalid_and_oversized_requests() {
        let mgr = MachineTerminalManager::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        // Bad terminalId
        mgr.dispatch(
            "machine.terminal.open",
            json!({ "type": "machine.terminal.open", "terminalId": "bad id", "cols": 80, "rows": 24 }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let err = rx.recv().await.unwrap();
        assert_eq!(err["type"], "machine.terminal.error");
        assert_eq!(err["code"], "invalid_request");

        // Out-of-bounds cols/rows
        mgr.dispatch(
            "machine.terminal.open",
            json!({ "type": "machine.terminal.open", "terminalId": "t-bounds", "cols": 501, "rows": 24, "requestId": "r1" }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let err = rx.recv().await.unwrap();
        assert_eq!(err["code"], "invalid_request");
        assert_eq!(err["requestId"], "r1");

        // Nonexistent cwd
        mgr.dispatch(
            "machine.terminal.open",
            json!({ "type": "machine.terminal.open", "terminalId": "t-cwd", "cols": 80, "rows": 24, "cwd": "/nonexistent_imcodes_dir_xyz" }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let err = rx.recv().await.unwrap();
        assert_eq!(err["code"], "invalid_cwd");

        // Invalid base64 input / oversized input
        mgr.dispatch(
            "machine.terminal.input",
            json!({ "type": "machine.terminal.input", "terminalId": "t-missing", "data": "!!not-b64!!" }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        assert_eq!(rx.recv().await.unwrap()["code"], "invalid_request");

        let huge = BASE64.encode(vec![b'a'; TERMINAL_MAX_INPUT_BYTES + 1]);
        mgr.dispatch(
            "machine.terminal.input",
            json!({ "type": "machine.terminal.input", "terminalId": "t-missing", "data": huge }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        assert_eq!(rx.recv().await.unwrap()["code"], "invalid_request");
        assert_eq!(mgr.active_count().await, 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn interactive_pty_read_write_resize_utf8_and_exit() {
        let mgr = MachineTerminalManager::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_auth_tx, auth_rx) = watch::channel(true);

        mgr.dispatch(
            "machine.terminal.open",
            json!({
                "type": "machine.terminal.open",
                "terminalId": "term-unix-1",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
                "cwd": "/tmp",
                "requestId": "open-1"
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;

        let opened = rx.recv().await.unwrap();
        assert_eq!(opened["type"], "machine.terminal.opened");
        assert_eq!(opened["terminalId"], "term-unix-1");
        assert_eq!(opened["shell"], "sh");
        assert_eq!(opened["cols"], 80);
        assert_eq!(opened["rows"], 24);
        assert_eq!(opened["requestId"], "open-1");

        // Resize to 112x38 before checking stty size
        mgr.dispatch(
            "machine.terminal.resize",
            json!({
                "type": "machine.terminal.resize",
                "terminalId": "term-unix-1",
                "cols": 112,
                "rows": 38,
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;

        let script = "stty size; pwd; printf '__UTF8_\\344\\270\\255\\346\\226\\207__\\n'; exit 7\n";
        mgr.dispatch(
            "machine.terminal.input",
            json!({
                "type": "machine.terminal.input",
                "terminalId": "term-unix-1",
                "data": BASE64.encode(script.as_bytes()),
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;

        let mut collected = Vec::<u8>::new();
        let mut last_seq = 0u64;
        let exit_msg = recv_until(&mut rx, |m| {
            if m["type"] == "machine.terminal.output" {
                let seq = m["seq"].as_u64().unwrap();
                assert!(seq > last_seq, "output seq must increase monotonically");
                last_seq = seq;
                let chunk = BASE64.decode(m["data"].as_str().unwrap()).unwrap();
                collected.extend_from_slice(&chunk);
                return false;
            }
            m["type"] == "machine.terminal.exit"
        })
        .await;

        let out_str = String::from_utf8_lossy(&collected);
        assert_eq!(exit_msg["terminalId"], "term-unix-1");
        assert_eq!(exit_msg["exitCode"], 7);
        assert!(out_str.contains("38 112"), "expected resized stty size in output: {out_str:?}");
        assert!(out_str.contains("__UTF8_中文__"), "expected UTF-8 output: {out_str:?}");
        assert!(out_str.contains("/tmp"), "expected cwd /tmp in output: {out_str:?}");

        for _ in 0..40 {
            if mgr.active_count().await == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(mgr.active_count().await, 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn enforces_concurrent_cap_duplicate_id_close_and_auth_revoked() {
        let mgr = MachineTerminalManager::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (auth_tx, auth_rx) = watch::channel(true);

        for i in 0..MAX_CONCURRENT_TERMINALS {
            let tid = format!("cap-{i}");
            mgr.dispatch(
                "machine.terminal.open",
                json!({
                    "type": "machine.terminal.open",
                    "terminalId": tid,
                    "cols": 80,
                    "rows": 24,
                    "shell": "sh",
                }),
                tx.clone(),
                auth_rx.clone(),
            )
            .await;
            let _ = recv_until(&mut rx, |m| {
                m["type"] == "machine.terminal.opened" && m["terminalId"] == tid
            })
            .await;
        }
        assert_eq!(mgr.active_count().await, MAX_CONCURRENT_TERMINALS);

        // Duplicate ID rejected
        mgr.dispatch(
            "machine.terminal.open",
            json!({
                "type": "machine.terminal.open",
                "terminalId": "cap-0",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let dup = recv_until(&mut rx, |m| {
            m["type"] == "machine.terminal.error" && m["terminalId"] == "cap-0"
        })
        .await;
        assert_eq!(dup["code"], "duplicate_terminal_id");

        // 9th concurrent session rejected as busy
        mgr.dispatch(
            "machine.terminal.open",
            json!({
                "type": "machine.terminal.open",
                "terminalId": "cap-overflow",
                "cols": 80,
                "rows": 24,
                "shell": "sh",
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let busy = recv_until(&mut rx, |m| {
            m["type"] == "machine.terminal.error" && m["terminalId"] == "cap-overflow"
        })
        .await;
        assert_eq!(busy["code"], "busy");

        // Explicit close kills sleep and emits exit
        mgr.dispatch(
            "machine.terminal.input",
            json!({
                "type": "machine.terminal.input",
                "terminalId": "cap-0",
                "data": BASE64.encode(b"sleep 30\n"),
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        mgr.dispatch(
            "machine.terminal.close",
            json!({
                "type": "machine.terminal.close",
                "terminalId": "cap-0",
                "reason": "user_closed",
            }),
            tx.clone(),
            auth_rx.clone(),
        )
        .await;
        let closed_exit = recv_until(&mut rx, |m| {
            m["type"] == "machine.terminal.exit" && m["terminalId"] == "cap-0"
        })
        .await;
        assert_eq!(closed_exit["reason"], "user_closed");

        // Revoking auth tears down all remaining sessions silently without emitting frames post-revoke
        let _ = auth_tx.send(false);
        mgr.close_all("authority_revoked").await;
        for _ in 0..50 {
            if mgr.active_count().await == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(mgr.active_count().await, 0);
        while let Ok(msg) = rx.try_recv() {
            assert_ne!(
                msg["type"], "machine.terminal.exit",
                "no exit frame should emit after auth revocation"
            );
        }
    }
}
