use crate::remote_desktop::{
    constant_time_eq, is_valid_rd_capability, is_valid_rd_id, validate_daemon_command,
    validate_daemon_message, REMOTE_DESKTOP_MSG_ANSWER, REMOTE_DESKTOP_MSG_CANCEL,
    REMOTE_DESKTOP_MSG_LEASE, REMOTE_DESKTOP_MSG_MODE_STATE, REMOTE_DESKTOP_MSG_OFFER,
    REMOTE_DESKTOP_MSG_PREPARE, REMOTE_DESKTOP_MSG_STOP, REMOTE_DESKTOP_MSG_TERMINAL,
    REMOTE_DESKTOP_TERMINAL_PROTOCOL_ERROR, REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
    REMOTE_DESKTOP_WORKER_CRASH_TYPE, REMOTE_DESKTOP_WORKER_HELLO_TYPE,
    REMOTE_DESKTOP_WORKER_IPC_VERSION,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rand::RngCore;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
#[cfg(unix)]
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, watch};
use tokio::time::{Duration, Instant};

pub const REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES: usize = 512 * 1024;
#[allow(dead_code)]
pub const MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES: usize = (256 + 16) * 1024;
pub const DEFAULT_PREPARE_READY_TIMEOUT_MS: u64 = 15_000;
pub const DEFAULT_OFFER_ANSWER_TIMEOUT_MS: u64 = 15_000;
pub const DEFAULT_DISCONNECT_GRACE_MS: u64 = 5 * 60_000;
#[allow(dead_code)]
pub const DEFAULT_HELLO_TIMEOUT_MS: u64 = 2_000;
pub const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 30_000;
#[cfg(unix)]
pub const MACOS_UNIX_SOCKET_PATH_MAX_BYTES: usize = 103;

pub const MACOS_IPC_MSG_HELLO: &str = "remote_desktop.macos_ipc.hello";
pub const MACOS_IPC_MSG_AUTHENTICATED: &str = "remote_desktop.macos_ipc.authenticated";
pub const MACOS_IPC_MSG_HOST_COMMAND: &str = "remote_desktop.macos_ipc.host_command";
pub const MACOS_IPC_MSG_WORKER_MESSAGE: &str = "remote_desktop.macos_ipc.worker_message";
pub const MACOS_IPC_MSG_VIRTUAL_DISPLAY_REQUEST: &str =
    "remote_desktop.macos_ipc.virtual_display_request";
pub const MACOS_IPC_MSG_VIRTUAL_DISPLAY_REPLY: &str =
    "remote_desktop.macos_ipc.virtual_display_reply";
pub const MACOS_IPC_MSG_UNLOCK_REQUEST: &str = "remote_desktop.macos_ipc.unlock_request";
pub const MACOS_IPC_MSG_UNLOCK_REPLY: &str = "remote_desktop.macos_ipc.unlock_reply";
pub const MACOS_IPC_MSG_PRIVACY_REQUEST: &str = "remote_desktop.macos_ipc.privacy_request";
pub const MACOS_IPC_MSG_PRIVACY_REPLY: &str = "remote_desktop.macos_ipc.privacy_reply";

#[allow(dead_code)]
pub const MACOS_RD_LAUNCH_AGENT_ARG: &str = "--macos-remote-desktop-launch-agent";
#[allow(dead_code)]
pub const MACOS_RD_ENV_SOCKET: &str = "IMCODES_REMOTE_DESKTOP_SOCKET";
#[allow(dead_code)]
pub const MACOS_RD_ENV_LAUNCH_CHALLENGE: &str = "IMCODES_REMOTE_DESKTOP_LAUNCH_CHALLENGE";
#[allow(dead_code)]
pub const MACOS_RD_ENV_WORKER_GENERATION: &str = "IMCODES_REMOTE_DESKTOP_WORKER_GENERATION";
#[allow(dead_code)]
pub const MACOS_RD_ENV_SESSION_TYPE: &str = "IMCODES_REMOTE_DESKTOP_SESSION_TYPE";
#[allow(dead_code)]
pub const MACOS_RD_ENV_AUDIT_SESSION_ID: &str = "IMCODES_REMOTE_DESKTOP_AUDIT_SESSION_ID";
#[allow(dead_code)]
pub const MACOS_RD_SESSION_TYPE_AQUA: &str = "Aqua";
#[allow(dead_code)]
pub const MACOS_AIDESK_RESPONSIBLE_APP_PATH: &str =
    "/Library/Application Support/aidesk/aiDesk.to by IM.codes.app";
#[allow(dead_code)]
pub const MACOS_AIDESK_COMPONENT_DIR_ARG_PREFIX: &str = "--aidesk-component-dir=";
#[cfg(unix)]
#[allow(dead_code)]
const MACOS_OPEN_PATH: &str = "/usr/bin/open";
#[cfg(unix)]
#[allow(dead_code)]
const MACOS_LAUNCHCTL_PATH: &str = "/bin/launchctl";
#[cfg(unix)]
#[allow(dead_code)]
const MACOS_ENV_PATH: &str = "/usr/bin/env";
#[cfg(target_os = "macos")]
const MACOS_DEV_CONSOLE_PATH: &str = "/dev/console";

#[cfg(target_os = "macos")]
#[repr(C)]
struct MacosAuditTidAddr {
    at_port: i32,
    at_type: u32,
    at_addr: [u32; 4],
}

#[cfg(target_os = "macos")]
#[repr(C)]
struct MacosAuditInfoAddr {
    ai_auid: u32,
    ai_mask: [u32; 2],
    ai_termid: MacosAuditTidAddr,
    ai_asid: i32,
    ai_flags: u64,
}

#[cfg(target_os = "macos")]
const _: () = {
    assert!(std::mem::size_of::<MacosAuditInfoAddr>() == 48);
    assert!(std::mem::offset_of!(MacosAuditInfoAddr, ai_asid) == 36);
};

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn getaudit_addr(auditinfo_addr: *mut MacosAuditInfoAddr, length: libc::c_int) -> libc::c_int;
}

#[cfg(target_os = "macos")]
fn validate_macos_audit_session_context(
    uid: u32,
    getaudit_rc: libc::c_int,
    ai_asid: i32,
    os_err: Option<&str>,
) -> Result<u32, String> {
    if uid == 0 {
        return Err("macos_worker_refuses_root_uid".to_string());
    }
    if getaudit_rc != 0 {
        let msg = os_err.unwrap_or("unknown");
        return Err(format!("macos_getaudit_addr_failed:{msg}"));
    }
    if ai_asid <= 0 {
        return Err(format!("macos_invalid_audit_session_id:{ai_asid}"));
    }
    Ok(ai_asid as u32)
}

#[cfg(target_os = "macos")]
pub fn current_macos_audit_session_id() -> Result<u32, String> {
    let uid = unsafe { libc::geteuid() };
    let mut info = std::mem::MaybeUninit::<MacosAuditInfoAddr>::zeroed();
    let rc = unsafe {
        getaudit_addr(
            info.as_mut_ptr(),
            std::mem::size_of::<MacosAuditInfoAddr>() as libc::c_int,
        )
    };
    let err_str = if rc != 0 {
        Some(std::io::Error::last_os_error().to_string())
    } else {
        None
    };
    let ai_asid = if rc == 0 {
        unsafe { info.assume_init() }.ai_asid
    } else {
        0
    };
    validate_macos_audit_session_context(uid, rc, ai_asid, err_str.as_deref())
}

#[cfg(unix)]
#[allow(dead_code)]
fn is_sealed_root_dir_entry(is_dir: bool, is_symlink: bool, uid: u32, mode: u32) -> bool {
    is_dir && !is_symlink && uid == 0 && (mode & 0o022) == 0
}

#[cfg(unix)]
#[allow(dead_code)]
pub fn is_sealed_root_component_dir(dir: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Some(raw) = dir.to_str() else {
        return false;
    };
    if !raw.starts_with('/')
        || raw.len() < 2
        || raw.ends_with('/')
        || raw.contains("//")
        || raw.contains("/./")
        || raw.contains("/../")
        || raw == "/."
        || raw == "/.."
        || raw.ends_with("/.")
        || raw.ends_with("/..")
    {
        return false;
    }
    let Ok(canon) = std::fs::canonicalize(dir) else {
        return false;
    };
    if canon != dir {
        return false;
    }
    let mut cursor = canon.as_path();
    loop {
        let Ok(meta) = std::fs::symlink_metadata(cursor) else {
            return false;
        };
        let ft = meta.file_type();
        if !is_sealed_root_dir_entry(ft.is_dir(), ft.is_symlink(), meta.uid(), meta.mode()) {
            return false;
        }
        if cursor == Path::new("/") {
            break;
        }
        let Some(parent) = cursor.parent() else {
            return false;
        };
        cursor = parent;
    }
    true
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn parse_launchctl_aqua_asid(output: &str) -> Result<u32, String> {
    let mut saw_aqua = false;
    let mut asid: Option<u32> = None;
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed == "services = {" {
            break;
        }
        let Some((key, val)) = trimmed.split_once('=') else {
            continue;
        };
        let key = key.trim();
        let val = val.trim();
        if key == "session" {
            saw_aqua = val == MACOS_RD_SESSION_TYPE_AQUA;
        } else if key == "asid" {
            if let Ok(parsed) = val.parse::<u32>() {
                if parsed > 0 {
                    asid = Some(parsed);
                }
            }
        }
    }
    if !saw_aqua {
        return Err("macos_no_active_aqua_user".to_string());
    }
    asid.ok_or_else(|| "macos_invalid_audit_session_id:0".to_string())
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn build_macos_open_responsible_args(
    app_path: &Path,
    component_dir: &Path,
    env_vars: &[(&str, &OsStr)],
) -> Vec<OsString> {
    let mut args = Vec::with_capacity(6 + env_vars.len() * 2);
    args.push(OsString::from("-n"));
    args.push(OsString::from("-W"));
    args.push(OsString::from("-g"));
    for &(key, val) in env_vars {
        args.push(OsString::from("--env"));
        let mut kv = OsString::from(key);
        kv.push("=");
        kv.push(val);
        args.push(kv);
    }
    args.push(app_path.as_os_str().to_os_string());
    args.push(OsString::from("--args"));
    let mut dir_arg = OsString::from(MACOS_AIDESK_COMPONENT_DIR_ARG_PREFIX);
    dir_arg.push(component_dir.as_os_str());
    args.push(dir_arg);
    args.push(OsString::from(MACOS_RD_LAUNCH_AGENT_ARG));
    args
}

#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn build_macos_worker_command_spec(
    exe: &Path,
    responsible_app: Option<&Path>,
    sealed_component_dir: Option<&Path>,
    root_console_uid: Option<u32>,
    env_vars: &[(&str, &OsStr)],
) -> (OsString, Vec<OsString>, bool) {
    match (root_console_uid, responsible_app, sealed_component_dir) {
        (Some(uid), Some(app_path), Some(canon_dir)) => {
            let mut args = vec![
                OsString::from("asuser"),
                OsString::from(uid.to_string()),
                OsString::from(MACOS_OPEN_PATH),
            ];
            args.extend(build_macos_open_responsible_args(app_path, canon_dir, env_vars));
            (OsString::from(MACOS_LAUNCHCTL_PATH), args, false)
        }
        (None, Some(app_path), Some(canon_dir)) => {
            let args = build_macos_open_responsible_args(app_path, canon_dir, env_vars);
            (OsString::from(MACOS_OPEN_PATH), args, false)
        }
        (Some(uid), _, _) => {
            let mut args = vec![
                OsString::from("asuser"),
                OsString::from(uid.to_string()),
                OsString::from(MACOS_ENV_PATH),
            ];
            for &(key, val) in env_vars {
                let mut kv = OsString::from(key);
                kv.push("=");
                kv.push(val);
                args.push(kv);
            }
            args.push(exe.as_os_str().to_os_string());
            args.push(OsString::from(MACOS_RD_LAUNCH_AGENT_ARG));
            (OsString::from(MACOS_LAUNCHCTL_PATH), args, false)
        }
        (None, _, _) => (
            exe.as_os_str().to_os_string(),
            vec![OsString::from(MACOS_RD_LAUNCH_AGENT_ARG)],
            true,
        ),
    }
}

#[cfg(target_os = "macos")]
struct MacosLaunchSessionContext {
    uid: u32,
    audit_session_id: u32,
    is_root_daemon: bool,
}

#[cfg(target_os = "macos")]
async fn resolve_macos_launch_session_context() -> Result<MacosLaunchSessionContext, String> {
    use std::os::unix::fs::MetadataExt;
    let euid = unsafe { libc::geteuid() };
    if euid > 0 {
        let audit_session_id = current_macos_audit_session_id()?;
        return Ok(MacosLaunchSessionContext {
            uid: euid,
            audit_session_id,
            is_root_daemon: false,
        });
    }
    let meta = std::fs::metadata(MACOS_DEV_CONSOLE_PATH)
        .map_err(|e| format!("macos_no_active_aqua_user:{e}"))?;
    let console_uid = meta.uid();
    if console_uid == 0 {
        return Err("macos_no_active_aqua_user".to_string());
    }
    let domain = format!("gui/{console_uid}");
    let output = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::process::Command::new(MACOS_LAUNCHCTL_PATH)
            .arg("print")
            .arg(&domain)
            .stdin(Stdio::null())
            .output(),
    )
    .await
    .map_err(|_| "macos_launchctl_print_timeout".to_string())?
    .map_err(|e| format!("macos_launchctl_print:{e}"))?;
    if !output.status.success() {
        return Err("macos_no_active_aqua_user".to_string());
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let audit_session_id = parse_launchctl_aqua_asid(&stdout)?;
    Ok(MacosLaunchSessionContext {
        uid: console_uid,
        audit_session_id,
        is_root_daemon: true,
    })
}

#[allow(dead_code)]
pub fn generate_nonce_b64url() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

#[allow(dead_code)]
pub fn windows_pipe_path(suffix: &str) -> String {
    format!(r"\\.\pipe\imcodes-remote-desktop-{suffix}")
}

/// Frames one serializable JSON value as a single bounded `\n`-delimited JSONL frame.
/// Rejects embedded `\n`, `\r`, `\0`, or lines exceeding `max_bytes`.
/// Note: typed `Serialize` structs preserve exact field declaration order under
/// `serde_json` (unlike `serde_json::Value` without `preserve_order`).
pub fn frame_jsonl_serializable<T: Serialize + ?Sized>(
    value: &T,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let serialized = serde_json::to_string(value).map_err(|e| format!("json_encode:{e}"))?;
    let bytes = serialized.as_bytes();
    if bytes.iter().any(|&b| b == b'\n' || b == b'\r' || b == b'\0') {
        return Err("jsonl_control_char_forbidden".to_string());
    }
    if bytes.len() + 1 > max_bytes {
        return Err("jsonl_frame_too_large".to_string());
    }
    let mut out = Vec::with_capacity(bytes.len() + 1);
    out.extend_from_slice(bytes);
    out.push(b'\n');
    Ok(out)
}

/// Frames one JSON value as a single bounded `\n`-delimited JSONL frame.
/// Rejects embedded `\n`, `\r`, `\0`, or lines exceeding `max_bytes`.
pub fn frame_jsonl(value: &Value, max_bytes: usize) -> Result<Vec<u8>, String> {
    frame_jsonl_serializable(value, max_bytes)
}

/// Reads a single `\n`-delimited line from an async buffered reader without unbounded allocation.
/// Returns `Ok(None)` on clean EOF with empty line.
pub async fn read_bounded_jsonl_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<String>, String> {
    let mut acc: Vec<u8> = Vec::new();
    loop {
        let available = reader
            .fill_buf()
            .await
            .map_err(|e| format!("ipc_read:{e}"))?;
        if available.is_empty() {
            if acc.is_empty() {
                return Ok(None);
            }
            return Err("ipc_unexpected_eof".to_string());
        }
        if let Some(nl_pos) = available.iter().position(|&b| b == b'\n') {
            let chunk = &available[..nl_pos];
            if acc.len() + chunk.len() + 1 > max_bytes {
                reader.consume(nl_pos + 1);
                return Err("ipc_frame_too_large".to_string());
            }
            acc.extend_from_slice(chunk);
            reader.consume(nl_pos + 1);
            if acc.ends_with(b"\r") {
                acc.pop();
            }
            if acc.iter().any(|&b| b == b'\r' || b == b'\0') {
                return Err("ipc_forbidden_control_char".to_string());
            }
            let text = String::from_utf8(acc).map_err(|_| "ipc_invalid_utf8".to_string())?;
            return Ok(Some(text));
        } else {
            let len = available.len();
            if acc.len() + len + 1 > max_bytes {
                reader.consume(len);
                return Err("ipc_frame_too_large".to_string());
            }
            acc.extend_from_slice(available);
            reader.consume(len);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchdogStage {
    Preparing,
    OfferPending,
    Connected,
}

#[derive(Debug, Clone)]
pub struct TrackedSession {
    pub request_id: String,
    pub session_id: String,
    pub capability: String,
    #[allow(dead_code)]
    pub daemon_generation: u64,
    pub local_generation: u64,
    pub stage: WatchdogStage,
    pub stage_deadline: Option<Instant>,
    pub worker_pid: Option<u32>,
    pub connection_generation: u64,
    pub stopping: bool,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct WorkerCrashInfo {
    pub pid: u32,
    pub exception_code: u64,
    pub module: String,
    pub module_offset: u64,
}

#[derive(Debug, Clone)]
pub enum WorkerInboundOutcome {
    Forward(Value),
    Crash(WorkerCrashInfo),
    Ignore,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct WatchdogExpired {
    pub session_id: String,
    pub worker_pid: Option<u32>,
    pub connection_generation: u64,
    pub terminal: Value,
}

pub struct RemoteDesktopWorkerCore {
    sessions: HashMap<String, TrackedSession>,
    local_generation_seq: u64,
    prepare_ready_timeout: Duration,
    offer_answer_timeout: Duration,
    disconnect_grace_timeout: Duration,
    disconnect_grace_deadline: Option<Instant>,
}

impl RemoteDesktopWorkerCore {
    pub fn new(
        prepare_ready_timeout: Duration,
        offer_answer_timeout: Duration,
        disconnect_grace_timeout: Duration,
    ) -> Self {
        Self {
            sessions: HashMap::new(),
            local_generation_seq: 0,
            prepare_ready_timeout,
            offer_answer_timeout,
            disconnect_grace_timeout,
            disconnect_grace_deadline: None,
        }
    }

    #[allow(dead_code)]
    pub fn has_active_sessions(&self) -> bool {
        !self.sessions.is_empty()
    }

    #[allow(dead_code)]
    pub fn active_session_count(&self) -> usize {
        self.sessions.len()
    }

    pub fn active_session_ids(&self) -> std::collections::HashSet<String> {
        self.sessions.keys().cloned().collect()
    }

    pub fn track_command(
        &mut self,
        cmd: &Value,
        connection_generation: u64,
        worker_pid: Option<u32>,
        now: Instant,
    ) -> Result<Value, &'static str> {
        validate_daemon_command(cmd)?;
        let msg_type = cmd["type"].as_str().unwrap_or("");
        let session_id = cmd["sessionId"].as_str().unwrap_or("").to_string();
        let request_id = cmd["requestId"].as_str().unwrap_or("").to_string();
        let capability = cmd["capability"].as_str().unwrap_or("").to_string();

        match msg_type {
            REMOTE_DESKTOP_MSG_PREPARE => {
                self.local_generation_seq += 1;
                let local_gen = self.local_generation_seq;
                let daemon_gen = cmd["daemonGeneration"].as_u64().unwrap_or(1);
                let tracked = TrackedSession {
                    request_id,
                    session_id: session_id.clone(),
                    capability,
                    daemon_generation: daemon_gen,
                    local_generation: local_gen,
                    stage: WatchdogStage::Preparing,
                    stage_deadline: Some(now + self.prepare_ready_timeout),
                    worker_pid,
                    connection_generation,
                    stopping: false,
                };
                self.sessions.insert(session_id, tracked);
                let mut rewritten =
                    crate::remote_desktop::normalize_daemon_command_for_worker(cmd.clone());
                if let Some(obj) = rewritten.as_object_mut() {
                    obj.insert("daemonGeneration".to_string(), json!(local_gen));
                }
                Ok(rewritten)
            }
            REMOTE_DESKTOP_MSG_LEASE => {
                if let Some(tracked) = self.sessions.get_mut(&session_id) {
                    if !constant_time_eq(tracked.capability.as_bytes(), capability.as_bytes()) {
                        return Err("capability_mismatch");
                    }
                    if tracked.stopping {
                        return Err("session_stopping");
                    }
                    tracked.request_id = request_id;
                    let mut rewritten = cmd.clone();
                    if let Some(obj) = rewritten.as_object_mut() {
                        obj.insert(
                            "daemonGeneration".to_string(),
                            json!(tracked.local_generation),
                        );
                    }
                    Ok(rewritten)
                } else {
                    Err("unknown_session")
                }
            }
            REMOTE_DESKTOP_MSG_OFFER => {
                if let Some(tracked) = self.sessions.get_mut(&session_id) {
                    if !constant_time_eq(tracked.capability.as_bytes(), capability.as_bytes()) {
                        return Err("capability_mismatch");
                    }
                    if tracked.stopping {
                        return Err("session_stopping");
                    }
                    tracked.stage = WatchdogStage::OfferPending;
                    tracked.stage_deadline = Some(now + self.offer_answer_timeout);
                    Ok(cmd.clone())
                } else {
                    Err("unknown_session")
                }
            }
            REMOTE_DESKTOP_MSG_STOP | REMOTE_DESKTOP_MSG_CANCEL => {
                if let Some(tracked) = self.sessions.get_mut(&session_id) {
                    if !constant_time_eq(tracked.capability.as_bytes(), capability.as_bytes()) {
                        return Err("capability_mismatch");
                    }
                    // Retain session tracking until the worker confirms cleanup via TERMINAL
                    // or disconnects/exits so TERMINAL replies remain authenticated and the
                    // commit fence cannot clear on enqueue alone.
                    tracked.stopping = true;
                    Ok(cmd.clone())
                } else {
                    Err("unknown_session")
                }
            }
            _ => {
                if let Some(tracked) = self.sessions.get(&session_id) {
                    if !constant_time_eq(tracked.capability.as_bytes(), capability.as_bytes()) {
                        return Err("capability_mismatch");
                    }
                    if tracked.stopping {
                        return Err("session_stopping");
                    }
                    Ok(cmd.clone())
                } else {
                    Err("unknown_session")
                }
            }
        }
    }

    pub fn validate_worker_hello(msg: &Value, expected_nonce: &str) -> Result<u32, String> {
        let Some(obj) = msg.as_object() else {
            return Err("hello_not_object".to_string());
        };
        if obj.get("type").and_then(|v| v.as_str()) != Some(REMOTE_DESKTOP_WORKER_HELLO_TYPE) {
            return Err("hello_bad_type".to_string());
        }
        if obj.get("ipcVersion").and_then(|v| v.as_u64()) != Some(REMOTE_DESKTOP_WORKER_IPC_VERSION)
        {
            return Err("hello_bad_ipc_version".to_string());
        }
        let Some(nonce) = obj.get("nonce").and_then(|v| v.as_str()) else {
            return Err("hello_missing_nonce".to_string());
        };
        if !constant_time_eq(nonce.as_bytes(), expected_nonce.as_bytes()) {
            return Err("hello_nonce_mismatch".to_string());
        }
        let pid = obj
            .get("pid")
            .and_then(|v| v.as_u64())
            .and_then(|p| u32::try_from(p).ok())
            .filter(|&p| p > 0)
            .ok_or_else(|| "hello_bad_pid".to_string())?;
        Ok(pid)
    }

    pub fn push_inbound_line(&mut self, line: &str, expected_nonce: Option<&str>) -> WorkerInboundOutcome {
        self.push_inbound_line_for_generation(line, expected_nonce, None)
    }

    pub fn push_inbound_line_for_generation(
        &mut self,
        line: &str,
        expected_nonce: Option<&str>,
        expected_generation: Option<u64>,
    ) -> WorkerInboundOutcome {
        let Ok(val) = serde_json::from_str::<Value>(line) else {
            return WorkerInboundOutcome::Ignore;
        };
        let Some(msg_type) = val.get("type").and_then(|v| v.as_str()) else {
            return WorkerInboundOutcome::Ignore;
        };
        if msg_type == REMOTE_DESKTOP_WORKER_CRASH_TYPE {
            if let Some(expected) = expected_nonce {
                let Some(actual) = val.get("nonce").and_then(|v| v.as_str()) else {
                    return WorkerInboundOutcome::Ignore;
                };
                if !constant_time_eq(actual.as_bytes(), expected.as_bytes()) {
                    return WorkerInboundOutcome::Ignore;
                }
            }
            let pid = val
                .get("pid")
                .and_then(|v| v.as_u64())
                .and_then(|p| u32::try_from(p).ok())
                .unwrap_or(0);
            let exc = val.get("exceptionCode").and_then(|v| v.as_u64()).unwrap_or(0);
            let module = val
                .get("module")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .chars()
                .take(64)
                .collect();
            let offset = val.get("moduleOffset").and_then(|v| v.as_u64()).unwrap_or(0);
            return WorkerInboundOutcome::Crash(WorkerCrashInfo {
                pid,
                exception_code: exc,
                module,
                module_offset: offset,
            });
        }

        if validate_daemon_message(&val).is_err() {
            return WorkerInboundOutcome::Ignore;
        }

        let Some(sid) = val.get("sessionId").and_then(|v| v.as_str()) else {
            return WorkerInboundOutcome::Ignore;
        };
        let Some(cap) = val.get("capability").and_then(|v| v.as_str()) else {
            return WorkerInboundOutcome::Ignore;
        };

        let Some(tracked) = self.sessions.get_mut(sid) else {
            return WorkerInboundOutcome::Ignore;
        };
        if let Some(gen_id) = expected_generation {
            if tracked.connection_generation != gen_id {
                return WorkerInboundOutcome::Ignore;
            }
        }
        if !constant_time_eq(tracked.capability.as_bytes(), cap.as_bytes()) {
            return WorkerInboundOutcome::Ignore;
        }

        match msg_type {
            REMOTE_DESKTOP_MSG_MODE_STATE => {
                if tracked.stage == WatchdogStage::Preparing {
                    tracked.stage = WatchdogStage::Connected;
                    tracked.stage_deadline = None;
                }
            }
            REMOTE_DESKTOP_MSG_ANSWER => {
                tracked.stage = WatchdogStage::Connected;
                tracked.stage_deadline = None;
            }
            REMOTE_DESKTOP_MSG_TERMINAL => {
                self.sessions.remove(sid);
            }
            _ => {}
        }
        WorkerInboundOutcome::Forward(val)
    }

    pub fn collect_expired_watchdogs(&mut self, now: Instant) -> Vec<WatchdogExpired> {
        let expired_ids: Vec<String> = self
            .sessions
            .iter()
            .filter_map(|(sid, t)| match t.stage_deadline {
                Some(dl) if now >= dl => Some(sid.clone()),
                _ => None,
            })
            .collect();
        let mut out = Vec::new();
        for sid in expired_ids {
            if let Some(t) = self.sessions.remove(&sid) {
                out.push(WatchdogExpired {
                    session_id: t.session_id.clone(),
                    worker_pid: t.worker_pid,
                    connection_generation: t.connection_generation,
                    terminal: make_terminal_message(
                        &t.request_id,
                        &t.session_id,
                        &t.capability,
                        REMOTE_DESKTOP_TERMINAL_WORKER_FAILED,
                        None,
                    ),
                });
            }
        }
        out
    }

    pub fn arm_disconnect_grace(&mut self, now: Instant) {
        if !self.sessions.is_empty() && self.disconnect_grace_deadline.is_none() {
            self.disconnect_grace_deadline = Some(now + self.disconnect_grace_timeout);
        }
    }

    pub fn clear_disconnect_grace(&mut self) {
        self.disconnect_grace_deadline = None;
    }

    pub fn check_disconnect_grace_expired(&mut self, now: Instant) -> Vec<Value> {
        let Some(dl) = self.disconnect_grace_deadline else {
            return Vec::new();
        };
        if now < dl {
            return Vec::new();
        }
        self.disconnect_grace_deadline = None;
        self.fail_all_sessions(crate::remote_desktop::REMOTE_DESKTOP_TERMINAL_BROWSER_DISCONNECTED)
    }

    pub fn fail_all_sessions(&mut self, reason: &str) -> Vec<Value> {
        let drained: Vec<TrackedSession> = self.sessions.drain().map(|(_, v)| v).collect();
        self.disconnect_grace_deadline = None;
        drained
            .into_iter()
            .map(|t| {
                make_terminal_message(&t.request_id, &t.session_id, &t.capability, reason, None)
            })
            .collect()
    }

    pub fn fail_sessions_for_generation(&mut self, generation: u64, reason: &str) -> Vec<Value> {
        let matching_ids: Vec<String> = self
            .sessions
            .iter()
            .filter_map(|(sid, t)| (t.connection_generation == generation).then(|| sid.clone()))
            .collect();
        let mut out = Vec::with_capacity(matching_ids.len());
        for sid in matching_ids {
            if let Some(t) = self.sessions.remove(&sid) {
                out.push(make_terminal_message(
                    &t.request_id,
                    &t.session_id,
                    &t.capability,
                    reason,
                    None,
                ));
            }
        }
        if self.sessions.is_empty() {
            self.disconnect_grace_deadline = None;
        }
        out
    }
}

pub fn make_terminal_message(
    request_id: &str,
    session_id: &str,
    capability: &str,
    reason: &str,
    detail: Option<&str>,
) -> Value {
    let mut obj = json!({
        "type": REMOTE_DESKTOP_MSG_TERMINAL,
        "requestId": request_id,
        "sessionId": session_id,
        "capability": capability,
        "reason": reason,
    });
    if let Some(d) = detail {
        let trimmed: String = d.chars().take(256).collect();
        if !trimmed.is_empty() {
            if let Some(map) = obj.as_object_mut() {
                map.insert("detail".to_string(), json!(trimmed));
            }
        }
    }
    obj
}

pub fn extract_terminal_fallback_for_malformed(
    val: &Value,
) -> Option<(String, String, String)> {
    let obj = val.as_object()?;
    let msg_type = obj.get("type")?.as_str()?;
    if msg_type == REMOTE_DESKTOP_MSG_STOP || msg_type == REMOTE_DESKTOP_MSG_CANCEL {
        return None;
    }
    let rid = obj.get("requestId")?.as_str()?.to_string();
    let sid = obj.get("sessionId")?.as_str()?.to_string();
    let cap = obj.get("capability")?.as_str()?.to_string();
    if is_valid_rd_id(&rid) && is_valid_rd_id(&sid) && is_valid_rd_capability(&cap) {
        Some((rid, sid, cap))
    } else {
        None
    }
}

pub fn protocol_error_terminal(val: &Value) -> Option<Value> {
    let (rid, sid, cap) = extract_terminal_fallback_for_malformed(val)?;
    Some(make_terminal_message(
        &rid,
        &sid,
        &cap,
        REMOTE_DESKTOP_TERMINAL_PROTOCOL_ERROR,
        None,
    ))
}

#[cfg(unix)]
fn chown_unix_path(path: &Path, uid: u32) -> Result<(), String> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let c_path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| "uds_chown_invalid_path".to_string())?;
    let rc = unsafe { libc::chown(c_path.as_ptr(), uid as libc::uid_t, (-1i32) as libc::gid_t) };
    if rc != 0 {
        return Err(format!("uds_chown_failed:{}", std::io::Error::last_os_error()));
    }
    Ok(())
}

#[cfg(unix)]
pub fn create_secure_uds_listener(
    runtime_dir: &Path,
    socket_name: &str,
) -> Result<(PathBuf, tokio::net::UnixListener), String> {
    create_secure_uds_listener_for_uid(runtime_dir, socket_name, None)
}

#[cfg(unix)]
pub fn create_secure_uds_listener_for_uid(
    runtime_dir: &Path,
    socket_name: &str,
    owner_uid: Option<u32>,
) -> Result<(PathBuf, tokio::net::UnixListener), String> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    if runtime_dir.as_os_str().is_empty()
        || socket_name.is_empty()
        || socket_name.contains('/')
        || socket_name.contains('\0')
    {
        return Err("invalid_uds_path".to_string());
    }
    if crate::remote_desktop::is_symlink_path(runtime_dir) {
        return Err("uds_runtime_dir_symlink_refused".to_string());
    }
    if let Some(parent) = runtime_dir.parent() {
        if crate::remote_desktop::has_symlink_component_from(parent, runtime_dir) {
            return Err("uds_parent_symlink_refused".to_string());
        }
    }
    std::fs::create_dir_all(runtime_dir).map_err(|e| format!("uds_mkdir:{e}"))?;
    let dir_meta =
        std::fs::symlink_metadata(runtime_dir).map_err(|e| format!("uds_stat_dir:{e}"))?;
    if dir_meta.file_type().is_symlink() || !dir_meta.file_type().is_dir() {
        return Err("uds_runtime_dir_symlink_refused".to_string());
    }
    let euid = unsafe { libc::geteuid() };
    if let Some(target_uid) = owner_uid {
        if dir_meta.uid() != euid && dir_meta.uid() != target_uid {
            return Err("uds_runtime_dir_wrong_owner".to_string());
        }
    }
    std::fs::set_permissions(runtime_dir, std::fs::Permissions::from_mode(0o700))
        .map_err(|e| format!("uds_chmod_dir:{e}"))?;
    if let Some(target_uid) = owner_uid.filter(|&uid| uid != euid) {
        chown_unix_path(runtime_dir, target_uid)?;
    }

    let sock_path = runtime_dir.join(socket_name);
    if sock_path.to_string_lossy().len() > MACOS_UNIX_SOCKET_PATH_MAX_BYTES {
        return Err("uds_socket_path_too_long".to_string());
    }
    if let Ok(meta) = std::fs::symlink_metadata(&sock_path) {
        if meta.file_type().is_symlink() {
            return Err("uds_socket_symlink_refused".to_string());
        }
        std::fs::remove_file(&sock_path).map_err(|e| format!("uds_remove_stale:{e}"))?;
    }

    let listener =
        tokio::net::UnixListener::bind(&sock_path).map_err(|e| format!("uds_bind:{e}"))?;
    std::fs::set_permissions(&sock_path, std::fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("uds_chmod_sock:{e}"))?;
    if let Some(target_uid) = owner_uid.filter(|&uid| uid != euid) {
        chown_unix_path(&sock_path, target_uid)?;
    }
    Ok((sock_path, listener))
}

#[cfg(unix)]
pub fn verify_unix_peer_uid(stream: &tokio::net::UnixStream, expected: u32) -> Result<u32, String> {
    let cred = stream
        .peer_cred()
        .map_err(|e| format!("uds_peer_cred:{e}"))?;
    let actual = cred.uid();
    if actual != expected {
        return Err(format!("uds_peer_uid_mismatch:expected={expected},actual={actual}"));
    }
    Ok(actual)
}

#[cfg(unix)]
#[allow(dead_code)]
pub fn verify_unix_peer_same_uid(stream: &tokio::net::UnixStream) -> Result<u32, String> {
    verify_unix_peer_uid(stream, unsafe { libc::geteuid() })
}

#[derive(Debug, Clone)]
pub enum IpcMode {
    #[allow(dead_code)]
    RawWorkerJsonl { expected_nonce: String },
    #[allow(dead_code)]
    MacosEnvelope {
        uid: u32,
        expected_generation: Option<u64>,
        expected_challenge: Option<String>,
        send_authenticated: bool,
    },
}

type RuntimeSessionCheckFn = Arc<dyn Fn() -> Result<(), &'static str> + Send + Sync>;
type RuntimeRevokeFn = Arc<dyn Fn() + Send + Sync>;

#[derive(Clone)]
pub struct WorkerSessionHandle {
    outbound_tx: Arc<StdMutex<Option<mpsc::UnboundedSender<Value>>>>,
    pub worker_pid: Option<u32>,
    pub connection_generation: u64,
    closed: Arc<StdMutex<bool>>,
    closed_rx: watch::Receiver<bool>,
    exit_rx: Option<watch::Receiver<bool>>,
    session_check: Option<RuntimeSessionCheckFn>,
    revoke_action: Option<RuntimeRevokeFn>,
}

impl std::fmt::Debug for WorkerSessionHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkerSessionHandle")
            .field("worker_pid", &self.worker_pid)
            .field("connection_generation", &self.connection_generation)
            .field("closed", &self.closed)
            .field("has_session_check", &self.session_check.is_some())
            .finish()
    }
}

impl WorkerSessionHandle {
    pub fn enforce_runtime_session(&self) -> Result<(), String> {
        if let Some(ref check) = self.session_check {
            if check().is_err() {
                *self.closed.lock().unwrap() = true;
                let _ = self.outbound_tx.lock().unwrap().take();
                if let Some(ref revoke) = self.revoke_action {
                    revoke();
                }
                return Err("protected_desktop".to_string());
            }
        }
        Ok(())
    }

    pub fn send(&self, cmd: Value) -> Result<(), String> {
        self.enforce_runtime_session()?;
        if *self.closed.lock().unwrap() {
            return Err("worker_connection_closed".to_string());
        }
        let guard = self.outbound_tx.lock().unwrap();
        let Some(tx) = guard.as_ref() else {
            return Err("worker_channel_closed".to_string());
        };
        tx.send(cmd).map_err(|_| "worker_channel_closed".to_string())
    }

    pub fn close_outbound(&self) {
        let _ = self.outbound_tx.lock().unwrap().take();
    }

    pub fn is_closed(&self) -> bool {
        *self.closed.lock().unwrap()
    }

    pub fn is_fully_closed(&self) -> bool {
        (*self.closed.lock().unwrap() || *self.closed_rx.borrow())
            && self.exit_rx.as_ref().is_none_or(|rx| *rx.borrow())
    }

    pub async fn wait_fully_closed_unbounded(&mut self) -> bool {
        while !*self.closed_rx.borrow() {
            if self.closed_rx.changed().await.is_err() {
                if !*self.closed_rx.borrow() {
                    return false;
                }
                break;
            }
        }
        if let Some(ref mut exit_rx) = self.exit_rx {
            while !*exit_rx.borrow() {
                if exit_rx.changed().await.is_err() {
                    if !*exit_rx.borrow() {
                        return false;
                    }
                    break;
                }
            }
        }
        self.is_fully_closed()
    }

    pub async fn wait_fully_closed(&mut self, timeout: Duration) -> bool {
        if self.is_fully_closed() {
            return true;
        }
        matches!(
            tokio::time::timeout(timeout, self.wait_fully_closed_unbounded()).await,
            Ok(true)
        )
    }

    #[cfg(test)]
    pub fn from_raw_with_close_for_test(
        outbound_tx: mpsc::UnboundedSender<Value>,
        connection_generation: u64,
        worker_pid: Option<u32>,
        closed: Arc<StdMutex<bool>>,
        closed_rx: watch::Receiver<bool>,
        exit_rx: Option<watch::Receiver<bool>>,
    ) -> Self {
        Self {
            outbound_tx: Arc::new(StdMutex::new(Some(outbound_tx))),
            worker_pid,
            connection_generation,
            closed,
            closed_rx,
            exit_rx,
            session_check: None,
            revoke_action: None,
        }
    }
}

pub enum WorkerEvent {
    Line(String),
    Disconnected(String),
}

// Typed wire envelopes for `IpcMode::MacosEnvelope`.
// The native macOS worker parses host envelopes sequentially via literal key-order
// expectations (`ParseHostCommandFrame`, `ParseVirtualDisplayReplyFrame`,
// `ParseUnlockReplyFrame`), so declaration order here is part of the wire contract.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MacosAuthenticatedEnvelope<'a> {
    #[serde(rename = "type")]
    msg_type: &'static str,
    ipc_version: u64,
    worker_generation: u64,
    uid: u32,
    audit_session_id: u32,
    pid_version: u32,
    session_type: &'static str,
    launch_challenge: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MacosHostCommandEnvelope<'a> {
    #[serde(rename = "type")]
    msg_type: &'static str,
    ipc_version: u64,
    worker_generation: u64,
    command: &'a Value,
}

#[derive(Serialize)]
struct MacosVirtualDisplayErrorReply {
    ok: bool,
    error: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MacosVirtualDisplayReplyEnvelope {
    #[serde(rename = "type")]
    msg_type: &'static str,
    ipc_version: u64,
    worker_generation: u64,
    request_id: u64,
    reply: MacosVirtualDisplayErrorReply,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MacosUnlockReplyEnvelope {
    #[serde(rename = "type")]
    msg_type: &'static str,
    ipc_version: u64,
    worker_generation: u64,
    request_id: u64,
    configured: bool,
    secret: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MacosPrivacyReplyEnvelope {
    #[serde(rename = "type")]
    msg_type: &'static str,
    ipc_version: u64,
    worker_generation: u64,
    request_id: u64,
    shielded: bool,
    input_released: bool,
    real_frame_generation: u64,
}

async fn pump_framed_stream<R, W>(
    reader: R,
    mut writer: W,
    mode: IpcMode,
    max_frame_bytes: usize,
    hello_timeout: Duration,
    mut outbound_rx: mpsc::UnboundedReceiver<Value>,
    event_tx: mpsc::UnboundedSender<WorkerEvent>,
    closed_flag: Arc<StdMutex<bool>>,
    closed_tx: Arc<watch::Sender<bool>>,
    on_ready: tokio::sync::oneshot::Sender<Result<Option<u32>, String>>,
) where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let mut buf_reader = BufReader::new(reader);

    let handshake_res: Result<(Option<u32>, u64), String> = match &mode {
        IpcMode::RawWorkerJsonl { expected_nonce } => {
            match tokio::time::timeout(
                hello_timeout,
                read_bounded_jsonl_line(&mut buf_reader, max_frame_bytes),
            )
            .await
            {
                Ok(Ok(Some(line))) => {
                    let parsed: Value = serde_json::from_str(&line)
                        .map_err(|_| "hello_invalid_json".to_string())
                        .unwrap_or(Value::Null);
                    match RemoteDesktopWorkerCore::validate_worker_hello(&parsed, expected_nonce) {
                        Ok(pid) => Ok((Some(pid), 0)),
                        Err(e) => Err(e),
                    }
                }
                Ok(Ok(None)) => Err("hello_eof".to_string()),
                Ok(Err(e)) => Err(e),
                Err(_) => Err("hello_timeout".to_string()),
            }
        }
        IpcMode::MacosEnvelope {
            uid,
            expected_generation,
            ref expected_challenge,
            send_authenticated,
        } => {
            match tokio::time::timeout(
                hello_timeout,
                read_bounded_jsonl_line(&mut buf_reader, max_frame_bytes),
            )
            .await
            {
                Ok(Ok(Some(line))) => {
                    let parsed: Result<Value, _> = serde_json::from_str(&line);
                    match parsed {
                        Ok(v)
                            if v.get("type").and_then(|t| t.as_str()) == Some(MACOS_IPC_MSG_HELLO)
                                && v.get("ipcVersion").and_then(|n| n.as_u64())
                                    == Some(REMOTE_DESKTOP_WORKER_IPC_VERSION) =>
                        {
                            let worker_gen = v
                                .get("workerGeneration")
                                .and_then(|n| n.as_u64())
                                .filter(|&g| g > 0);
                            let challenge = v
                                .get("challenge")
                                .and_then(|s| s.as_str())
                                .filter(|c| !c.is_empty() && c.len() <= 128);
                            match (worker_gen, challenge) {
                                (Some(gen_id), Some(chal))
                                    if expected_generation.is_none_or(|exp| exp == gen_id)
                                        && expected_challenge
                                            .as_deref()
                                            .is_none_or(|exp| {
                                                constant_time_eq(exp.as_bytes(), chal.as_bytes())
                                            }) =>
                                {
                                    if !send_authenticated {
                                        Ok((None, gen_id))
                                    } else {
                                        let auth = MacosAuthenticatedEnvelope {
                                            msg_type: MACOS_IPC_MSG_AUTHENTICATED,
                                            ipc_version: REMOTE_DESKTOP_WORKER_IPC_VERSION,
                                            worker_generation: gen_id,
                                            uid: *uid,
                                            audit_session_id: 1,
                                            pid_version: 1,
                                            session_type: MACOS_RD_SESSION_TYPE_AQUA,
                                            launch_challenge: chal,
                                        };
                                        match frame_jsonl_serializable(&auth, max_frame_bytes) {
                                            Ok(bytes) => {
                                                if writer.write_all(&bytes).await.is_err()
                                                    || writer.flush().await.is_err()
                                                {
                                                    Err("macos_auth_write_failed".to_string())
                                                } else {
                                                    Ok((None, gen_id))
                                                }
                                            }
                                            Err(e) => Err(e),
                                        }
                                    }
                                }
                                _ => Err("macos_hello_invalid_fields".to_string()),
                            }
                        }
                        _ => Err("macos_hello_bad_frame".to_string()),
                    }
                }
                Ok(Ok(None)) => Err("macos_hello_eof".to_string()),
                Ok(Err(e)) => Err(e),
                Err(_) => Err("macos_hello_timeout".to_string()),
            }
        }
    };

    let macos_gen = match handshake_res {
        Ok((pid, gen_id)) => {
            let _ = on_ready.send(Ok(pid));
            gen_id
        }
        Err(err) => {
            *closed_flag.lock().unwrap() = true;
            let _ = closed_tx.send(true);
            let _ = on_ready.send(Err(err.clone()));
            let _ = event_tx.send(WorkerEvent::Disconnected(err));
            return;
        }
    };

    loop {
        tokio::select! {
            outbound = outbound_rx.recv() => {
                match outbound {
                    Some(cmd) => {
                        let framed = match mode {
                            IpcMode::RawWorkerJsonl { .. } => frame_jsonl(&cmd, max_frame_bytes),
                            IpcMode::MacosEnvelope { .. } => {
                                let env = MacosHostCommandEnvelope {
                                    msg_type: MACOS_IPC_MSG_HOST_COMMAND,
                                    ipc_version: REMOTE_DESKTOP_WORKER_IPC_VERSION,
                                    worker_generation: macos_gen,
                                    command: &cmd,
                                };
                                frame_jsonl_serializable(&env, max_frame_bytes)
                            }
                        };
                        match framed {
                            Ok(bytes) => {
                                if writer.write_all(&bytes).await.is_err() || writer.flush().await.is_err() {
                                    *closed_flag.lock().unwrap() = true;
                                    let _ = closed_tx.send(true);
                                    let _ = event_tx.send(WorkerEvent::Disconnected("ipc_write_failed".to_string()));
                                    break;
                                }
                            }
                            Err(e) => {
                                *closed_flag.lock().unwrap() = true;
                                let _ = closed_tx.send(true);
                                let _ = event_tx.send(WorkerEvent::Disconnected(e));
                                break;
                            }
                        }
                    }
                    None => {
                        *closed_flag.lock().unwrap() = true;
                        let _ = closed_tx.send(true);
                        break;
                    }
                }
            }
            inbound = read_bounded_jsonl_line(&mut buf_reader, max_frame_bytes) => {
                match inbound {
                    Ok(Some(line)) => {
                        match mode {
                            IpcMode::RawWorkerJsonl { .. } => {
                                let _ = event_tx.send(WorkerEvent::Line(line));
                            }
                            IpcMode::MacosEnvelope { .. } => {
                                let Ok(env) = serde_json::from_str::<Value>(&line) else {
                                    continue;
                                };
                                let t = env.get("type").and_then(|v| v.as_str()).unwrap_or("");
                                match t {
                                    MACOS_IPC_MSG_WORKER_MESSAGE => {
                                        if let Some(inner) = env.get("message").filter(|m| !m.is_null()) {
                                            if let Ok(inner_txt) = serde_json::to_string(inner) {
                                                let _ = event_tx.send(WorkerEvent::Line(inner_txt));
                                            }
                                        }
                                    }
                                    MACOS_IPC_MSG_VIRTUAL_DISPLAY_REQUEST => {
                                        let rid = env.get("requestId").and_then(|v| v.as_u64()).unwrap_or(0);
                                        let reply = MacosVirtualDisplayReplyEnvelope {
                                            msg_type: MACOS_IPC_MSG_VIRTUAL_DISPLAY_REPLY,
                                            ipc_version: REMOTE_DESKTOP_WORKER_IPC_VERSION,
                                            worker_generation: macos_gen,
                                            request_id: rid,
                                            reply: MacosVirtualDisplayErrorReply {
                                                ok: false,
                                                error: "unsupported",
                                            },
                                        };
                                        if let Ok(bytes) = frame_jsonl_serializable(&reply, max_frame_bytes) {
                                            let _ = writer.write_all(&bytes).await;
                                            let _ = writer.flush().await;
                                        }
                                    }
                                    MACOS_IPC_MSG_UNLOCK_REQUEST => {
                                        let rid = env.get("requestId").and_then(|v| v.as_u64()).unwrap_or(0);
                                        let reply = MacosUnlockReplyEnvelope {
                                            msg_type: MACOS_IPC_MSG_UNLOCK_REPLY,
                                            ipc_version: REMOTE_DESKTOP_WORKER_IPC_VERSION,
                                            worker_generation: macos_gen,
                                            request_id: rid,
                                            configured: false,
                                            secret: "",
                                        };
                                        if let Ok(bytes) = frame_jsonl_serializable(&reply, max_frame_bytes) {
                                            let _ = writer.write_all(&bytes).await;
                                            let _ = writer.flush().await;
                                        }
                                    }
                                    MACOS_IPC_MSG_PRIVACY_REQUEST => {
                                        let rid = env.get("requestId").and_then(|v| v.as_u64()).unwrap_or(0);
                                        let shield = env.get("shield").and_then(|v| v.as_bool()).unwrap_or(false);
                                        let reply = MacosPrivacyReplyEnvelope {
                                            msg_type: MACOS_IPC_MSG_PRIVACY_REPLY,
                                            ipc_version: REMOTE_DESKTOP_WORKER_IPC_VERSION,
                                            worker_generation: macos_gen,
                                            request_id: rid,
                                            shielded: shield,
                                            input_released: true,
                                            real_frame_generation: 0,
                                        };
                                        if let Ok(bytes) = frame_jsonl_serializable(&reply, max_frame_bytes) {
                                            let _ = writer.write_all(&bytes).await;
                                            let _ = writer.flush().await;
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                    Ok(None) => {
                        *closed_flag.lock().unwrap() = true;
                        let _ = closed_tx.send(true);
                        let _ = event_tx.send(WorkerEvent::Disconnected("ipc_eof".to_string()));
                        break;
                    }
                    Err(e) => {
                        *closed_flag.lock().unwrap() = true;
                        let _ = closed_tx.send(true);
                        let _ = event_tx.send(WorkerEvent::Disconnected(e));
                        break;
                    }
                }
            }
        }
    }
}

/// Connects and authenticates over a bound Unix Domain Socket listener.
#[cfg(unix)]
pub async fn accept_uds_worker(
    listener: tokio::net::UnixListener,
    mode: IpcMode,
    connection_generation: u64,
    connect_timeout: Duration,
    hello_timeout: Duration,
    event_tx: mpsc::UnboundedSender<WorkerEvent>,
) -> Result<WorkerSessionHandle, String> {
    let (stream, _) = tokio::time::timeout(connect_timeout, listener.accept())
        .await
        .map_err(|_| "uds_connect_timeout".to_string())?
        .map_err(|e| format!("uds_accept:{e}"))?;
    let expected_uid = match &mode {
        IpcMode::MacosEnvelope { uid, .. } => *uid,
        IpcMode::RawWorkerJsonl { .. } => unsafe { libc::geteuid() },
    };
    verify_unix_peer_uid(&stream, expected_uid)?;
    let peer_pid = stream
        .peer_cred()
        .ok()
        .and_then(|c| c.pid())
        .and_then(|p| u32::try_from(p).ok())
        .filter(|&p| p > 0);
    let (reader, writer) = stream.into_split();
    let (outbound_tx, outbound_rx) = mpsc::unbounded_channel();
    let closed = Arc::new(StdMutex::new(false));
    let (closed_tx, closed_rx) = watch::channel(false);
    let closed_tx = Arc::new(closed_tx);
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
    let max_bytes = match mode {
        IpcMode::RawWorkerJsonl { .. } => REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES,
        IpcMode::MacosEnvelope { .. } => MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
    };
    tokio::spawn(pump_framed_stream(
        reader,
        writer,
        mode,
        max_bytes,
        hello_timeout,
        outbound_rx,
        event_tx,
        Arc::clone(&closed),
        Arc::clone(&closed_tx),
        ready_tx,
    ));
    let pid = ready_rx
        .await
        .map_err(|_| "uds_handshake_dropped".to_string())??;
    Ok(WorkerSessionHandle {
        outbound_tx: Arc::new(StdMutex::new(Some(outbound_tx))),
        worker_pid: pid.or(peer_pid),
        connection_generation,
        closed,
        closed_rx,
        exit_rx: None,
        session_check: None,
        revoke_action: None,
    })
}

    #[allow(dead_code)]
    pub const X11_SOCKET_DIR: &str = "/tmp/.X11-unix";
    #[allow(dead_code)]
    pub const LINUX_DESKTOP_DISPLAY_MARKER_PATH: &str = "/usr/local/lib/imcodes/desktop-display";
    #[allow(dead_code)]
    pub const LINUX_DESKTOP_SESSION_SCRIPT_PATH: &str =
        "/usr/local/lib/imcodes/imcodes-desktop-session.sh";
    #[allow(dead_code)]
    pub const LINUX_DESKTOP_SESSION_SERVICE_PATH: &str =
        "/etc/systemd/system/imcodes-desktop-session.service";
    #[allow(dead_code)]
    pub const LINUX_PASSWD_PATH: &str = "/etc/passwd";
    #[allow(dead_code)]
    pub const LINUX_RUNTIME_ROOT_DIR: &str = "/run";
    #[allow(dead_code)]
    pub const LINUX_RUN_USER_DIR: &str = "/run/user";
    #[allow(dead_code)]
    const DEFAULT_X11_DISPLAY_NUMBER: u32 = 99;
    #[allow(dead_code)]
    const PHYSICAL_X11_DISPLAY_THRESHOLD: u32 = 10;

    #[allow(dead_code)]
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct LinuxRuntimePathStat {
        pub uid: u32,
        pub gid: u32,
        pub is_directory: bool,
        pub is_socket: bool,
    }

    #[allow(dead_code)]
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct ResolveLinuxDisplayOptions<'a> {
        pub display_marker_path: Option<&'a Path>,
        pub session_script_path: Option<&'a Path>,
    }

    #[allow(dead_code)]
    #[derive(Clone, Copy)]
    pub struct ResolveLinuxAudioOptions<'a> {
        pub display_marker_path: Option<&'a Path>,
        pub session_script_path: Option<&'a Path>,
        pub session_service_path: Option<&'a Path>,
        pub runtime_root_dir: Option<&'a Path>,
        pub passwd_path: Option<&'a Path>,
        pub run_user_dir: Option<&'a Path>,
        pub current_uid: Option<u32>,
    }

    #[allow(dead_code)]
    fn parse_digits_u32(s: &str) -> Option<u32> {
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        s.parse::<u32>().ok()
    }

    #[allow(dead_code)]
    fn parse_display_var_number(display: &str) -> Option<u32> {
        let rest = display.strip_prefix(':')?;
        match rest.split_once('.') {
            Some((num, screen)) => {
                parse_digits_u32(screen)?;
                parse_digits_u32(num)
            }
            None => parse_digits_u32(rest),
        }
    }

    #[allow(dead_code)]
    pub fn list_x11_display_numbers(socket_dir: &Path) -> Vec<u32> {
        let Ok(entries) = std::fs::read_dir(socket_dir) else {
            return Vec::new();
        };
        let mut numbers: Vec<u32> = entries
            .flatten()
            .filter_map(|e| e.file_name().to_str().map(str::to_string))
            .filter_map(|name| name.strip_prefix('X').and_then(parse_digits_u32))
            .collect();
        numbers.sort_unstable();
        numbers.dedup();
        numbers
    }

    #[allow(dead_code)]
    pub fn read_managed_linux_desktop_display_number(
        display_marker_path: Option<&Path>,
        session_script_path: Option<&Path>,
    ) -> Option<u32> {
        if let Some(marker) = display_marker_path {
            if let Ok(raw) = std::fs::read_to_string(marker) {
                if let Some(n) = raw.trim().strip_prefix(':').and_then(parse_digits_u32) {
                    return Some(n);
                }
            }
        }
        if let Some(script_path) = session_script_path {
            if let Ok(script) = std::fs::read_to_string(script_path) {
                for line in script.lines() {
                    let trimmed = line.trim_end();
                    if let Some(num) = trimmed
                        .strip_prefix("export DISPLAY=\":")
                        .and_then(|s| s.strip_suffix('"'))
                        .and_then(parse_digits_u32)
                    {
                        return Some(num);
                    }
                }
            }
        }
        None
    }

    #[allow(dead_code)]
    pub fn resolve_linux_worker_display_env_with(
        env: &HashMap<String, String>,
        socket_dir: &Path,
        accessible: Option<&[u32]>,
        options: Option<&ResolveLinuxDisplayOptions<'_>>,
    ) -> HashMap<String, String> {
        if env.get("DISPLAY").is_some_and(|d| !d.is_empty()) {
            return env.clone();
        }
        let numbers = list_x11_display_numbers(socket_dir);
        let usable: Vec<u32> = match accessible {
            Some(acc) => numbers
                .iter()
                .copied()
                .filter(|n| acc.contains(n))
                .collect(),
            None => Vec::new(),
        };
        let chosen = if !usable.is_empty() {
            let managed = match options {
                Some(opts) => read_managed_linux_desktop_display_number(
                    opts.display_marker_path,
                    opts.session_script_path,
                ),
                None if socket_dir == Path::new(X11_SOCKET_DIR) => {
                    read_managed_linux_desktop_display_number(
                        Some(Path::new(LINUX_DESKTOP_DISPLAY_MARKER_PATH)),
                        Some(Path::new(LINUX_DESKTOP_SESSION_SCRIPT_PATH)),
                    )
                }
                None => None,
            };
            if let Some(m) = managed.filter(|m| usable.contains(m)) {
                Some(m)
            } else if let Some(&phys) = usable.iter().find(|&&n| n < PHYSICAL_X11_DISPLAY_THRESHOLD) {
                Some(phys)
            } else if usable.contains(&DEFAULT_X11_DISPLAY_NUMBER) {
                Some(DEFAULT_X11_DISPLAY_NUMBER)
            } else {
                usable.first().copied()
            }
        } else {
            numbers.first().copied()
        };
        let mut out = env.clone();
        out.insert(
            "DISPLAY".to_string(),
            format!(":{}", chosen.unwrap_or(DEFAULT_X11_DISPLAY_NUMBER)),
        );
        out
    }

    #[allow(dead_code)]
    struct ParsedManagedDesktopUnit {
        user: String,
        runtime_dir_name: String,
    }

    #[allow(dead_code)]
    fn parse_managed_desktop_service_unit(unit_content: &str) -> Option<ParsedManagedDesktopUnit> {
        let mut user: Option<String> = None;
        let mut runtime_dir_name = "imcodes-desktop".to_string();
        let mut in_service = false;
        for raw_line in unit_content.lines() {
            let line = raw_line.trim();
            if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
                continue;
            }
            if line.starts_with('[') && line.ends_with(']') {
                in_service = line == "[Service]";
                continue;
            }
            if !in_service {
                continue;
            }
            let Some((k, v)) = line.split_once('=') else {
                continue;
            };
            let key = k.trim();
            let val = v.trim();
            if key == "User" && !val.is_empty() {
                user = Some(val.to_string());
            } else if key == "RuntimeDirectory" && !val.is_empty() {
                let first = val.split_whitespace().next()?;
                if first.is_empty() || first.contains('/') || first.contains("..") {
                    return None;
                }
                runtime_dir_name = first.to_string();
            }
        }
        let user = user.filter(|u| u != "root")?;
        Some(ParsedManagedDesktopUnit {
            user,
            runtime_dir_name,
        })
    }

    #[allow(dead_code)]
    struct PasswdUserEntry {
        uid: u32,
        gid: u32,
        home: String,
    }

    #[allow(dead_code)]
    fn lookup_passwd_user(passwd_content: &str, user_name: &str) -> Option<PasswdUserEntry> {
        for raw_line in passwd_content.lines() {
            if raw_line.is_empty() || raw_line.starts_with('#') {
                continue;
            }
            let fields: Vec<&str> = raw_line.split(':').collect();
            if fields.len() < 6 || fields[0] != user_name {
                continue;
            }
            let uid = fields[2].parse::<u32>().ok().filter(|&u| u > 0)?;
            let gid = fields[3].parse::<u32>().ok().filter(|&g| g > 0)?;
            let home = fields[5];
            if home.is_empty() {
                return None;
            }
            return Some(PasswdUserEntry {
                uid,
                gid,
                home: home.to_string(),
            });
        }
        None
    }

    #[allow(dead_code)]
    pub fn resolve_linux_worker_audio_env_with<F>(
        env: &HashMap<String, String>,
        options: &ResolveLinuxAudioOptions<'_>,
        stat_fn: F,
    ) -> HashMap<String, String>
    where
        F: Fn(&Path) -> Option<LinuxRuntimePathStat>,
    {
        let has_explicit_pulse = env.get("PULSE_SERVER").is_some_and(|v| !v.is_empty());
        let has_explicit_policy = env
            .get("IMCODES_RD_AUDIO_POLICY")
            .is_some_and(|v| !v.is_empty());
        let has_explicit_uid = env.get("IMCODES_RD_AUDIO_UID").is_some_and(|v| !v.is_empty());
        if has_explicit_pulse || has_explicit_policy || has_explicit_uid {
            return env.clone();
        }

        let mut out = env.clone();
        let chosen_display = env
            .get("DISPLAY")
            .and_then(|d| parse_display_var_number(d));
        let managed_display = read_managed_linux_desktop_display_number(
            options.display_marker_path,
            options.session_script_path,
        );

        if chosen_display.is_some() && chosen_display == managed_display {
            if let (Some(service_path), Some(runtime_root), Some(passwd_path)) = (
                options.session_service_path,
                options.runtime_root_dir,
                options.passwd_path,
            ) {
                if let (Ok(unit_content), Ok(passwd_content)) = (
                    std::fs::read_to_string(service_path),
                    std::fs::read_to_string(passwd_path),
                ) {
                    if let Some(parsed_unit) = parse_managed_desktop_service_unit(&unit_content) {
                        if let Some(user_entry) =
                            lookup_passwd_user(&passwd_content, &parsed_unit.user)
                        {
                            if options
                                .current_uid
                                .is_none_or(|uid| uid == 0 || uid == user_entry.uid)
                            {
                                let runtime_dir = runtime_root.join(&parsed_unit.runtime_dir_name);
                                let pulse_socket = runtime_dir.join("pulse").join("native");
                                let runtime_stat = stat_fn(&runtime_dir);
                                let socket_stat = stat_fn(&pulse_socket);
                                let runtime_bad = runtime_stat
                                    .is_some_and(|s| !s.is_directory || s.uid != user_entry.uid);
                                let socket_bad = socket_stat
                                    .is_some_and(|s| !s.is_socket || s.uid != user_entry.uid);
                                if runtime_bad || socket_bad {
                                    out.insert(
                                        "IMCODES_RD_AUDIO_POLICY".to_string(),
                                        "disabled".to_string(),
                                    );
                                    return out;
                                }
                                let rt_str = runtime_dir.to_string_lossy().into_owned();
                                let sock_str = pulse_socket.to_string_lossy().into_owned();
                                out.insert(
                                    "IMCODES_RD_AUDIO_POLICY".to_string(),
                                    "managed".to_string(),
                                );
                                out.insert("XDG_RUNTIME_DIR".to_string(), rt_str.clone());
                                out.insert("PULSE_SERVER".to_string(), format!("unix:{sock_str}"));
                                out.insert("IMCODES_RD_AUDIO_RUNTIME_DIR".to_string(), rt_str);
                                out.insert("IMCODES_RD_AUDIO_SOCKET".to_string(), sock_str);
                                out.insert(
                                    "IMCODES_RD_AUDIO_UID".to_string(),
                                    user_entry.uid.to_string(),
                                );
                                out.insert(
                                    "IMCODES_RD_AUDIO_GID".to_string(),
                                    user_entry.gid.to_string(),
                                );
                                out.insert("IMCODES_RD_AUDIO_HOME".to_string(), user_entry.home);
                                return out;
                            }
                        }
                    }
                }
            }
        }

        if let (Some(run_user_dir), Some(uid)) = (options.run_user_dir, options.current_uid) {
            if uid > 0 {
                let user_runtime_dir = run_user_dir.join(uid.to_string());
                let user_pulse_socket = user_runtime_dir.join("pulse").join("native");
                let rt_ok = stat_fn(&user_runtime_dir)
                    .is_some_and(|s| s.is_directory && s.uid == uid);
                let sock_ok = stat_fn(&user_pulse_socket)
                    .is_some_and(|s| s.is_socket && s.uid == uid);
                if rt_ok && sock_ok {
                    let rt_str = user_runtime_dir.to_string_lossy().into_owned();
                    let sock_str = user_pulse_socket.to_string_lossy().into_owned();
                    out.insert("IMCODES_RD_AUDIO_POLICY".to_string(), "user".to_string());
                    out.insert("XDG_RUNTIME_DIR".to_string(), rt_str.clone());
                    out.insert("PULSE_SERVER".to_string(), format!("unix:{sock_str}"));
                    out.insert("IMCODES_RD_AUDIO_RUNTIME_DIR".to_string(), rt_str);
                    out.insert("IMCODES_RD_AUDIO_SOCKET".to_string(), sock_str);
                    return out;
                }
            }
        }

        out.insert(
            "IMCODES_RD_AUDIO_POLICY".to_string(),
            "disabled".to_string(),
        );
        out
    }

    #[cfg(unix)]
    async fn probe_x11_display(socket_path: &Path) -> bool {
        use tokio::io::AsyncReadExt;
        const X11_SETUP_REQUEST: [u8; 12] = [0x6c, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        let fut = async {
            let mut stream = tokio::net::UnixStream::connect(socket_path).await.ok()?;
            stream.write_all(&X11_SETUP_REQUEST).await.ok()?;
            let mut buf = [0u8; 8];
            let n = stream.read(&mut buf).await.ok()?;
            Some(n > 0 && buf[0] == 1)
        };
        matches!(
            tokio::time::timeout(Duration::from_millis(1500), fut).await,
            Ok(Some(true))
        )
    }

    #[cfg(unix)]
    pub async fn accessible_x11_display_numbers(socket_dir: &Path) -> Vec<u32> {
        let numbers = list_x11_display_numbers(socket_dir);
        let mut futs = Vec::with_capacity(numbers.len());
        for n in numbers {
            let sock = socket_dir.join(format!("X{n}"));
            futs.push(async move {
                if probe_x11_display(&sock).await {
                    Some(n)
                } else {
                    None
                }
            });
        }
        futures_util::future::join_all(futs)
            .await
            .into_iter()
            .flatten()
            .collect()
    }

    #[cfg(unix)]
    fn default_linux_runtime_path_stat(path: &Path) -> Option<LinuxRuntimePathStat> {
        use std::os::unix::fs::{FileTypeExt, MetadataExt};
        let meta = std::fs::metadata(path).ok()?;
        Some(LinuxRuntimePathStat {
            uid: meta.uid(),
            gid: meta.gid(),
            is_directory: meta.is_dir(),
            is_socket: meta.file_type().is_socket(),
        })
    }

    #[cfg(unix)]
    pub async fn resolve_linux_worker_runtime_env(
        base_env: &HashMap<String, String>,
        socket_dir: &Path,
    ) -> HashMap<String, String> {
        let display_env = if base_env.get("DISPLAY").is_some_and(|d| !d.is_empty()) {
            base_env.clone()
        } else {
            let accessible = accessible_x11_display_numbers(socket_dir).await;
            resolve_linux_worker_display_env_with(base_env, socket_dir, Some(&accessible), None)
        };
        let current_uid = Some(unsafe { libc::geteuid() } as u32);
        let audio_opts = if socket_dir == Path::new(X11_SOCKET_DIR) {
            ResolveLinuxAudioOptions {
                display_marker_path: Some(Path::new(LINUX_DESKTOP_DISPLAY_MARKER_PATH)),
                session_script_path: Some(Path::new(LINUX_DESKTOP_SESSION_SCRIPT_PATH)),
                session_service_path: Some(Path::new(LINUX_DESKTOP_SESSION_SERVICE_PATH)),
                runtime_root_dir: Some(Path::new(LINUX_RUNTIME_ROOT_DIR)),
                passwd_path: Some(Path::new(LINUX_PASSWD_PATH)),
                run_user_dir: Some(Path::new(LINUX_RUN_USER_DIR)),
                current_uid,
            }
        } else {
            ResolveLinuxAudioOptions {
                display_marker_path: None,
                session_script_path: None,
                session_service_path: None,
                runtime_root_dir: None,
                passwd_path: None,
                run_user_dir: None,
                current_uid,
            }
        };
        resolve_linux_worker_audio_env_with(&display_env, &audio_opts, default_linux_runtime_path_stat)
    }

/// Spawns `imcodes-linux-remote-desktop-worker` using stdio JSONL pipes (matching `linux-remote-desktop-worker-host.ts`).
#[allow(dead_code)]
pub async fn spawn_linux_stdio_worker(
    worker_path: &Path,
    connection_generation: u64,
    event_tx: mpsc::UnboundedSender<WorkerEvent>,
) -> Result<WorkerSessionHandle, String> {
    let resolved_env = {
        #[cfg(unix)]
        {
            let base: HashMap<String, String> = std::env::vars().collect();
            resolve_linux_worker_runtime_env(&base, Path::new(X11_SOCKET_DIR)).await
        }
        #[cfg(not(unix))]
        {
            HashMap::<String, String>::new()
        }
    };
    spawn_linux_stdio_worker_with_env(worker_path, connection_generation, event_tx, &resolved_env)
        .await
}

#[allow(dead_code)]
pub async fn spawn_linux_stdio_worker_with_env(
    worker_path: &Path,
    connection_generation: u64,
    event_tx: mpsc::UnboundedSender<WorkerEvent>,
    env_overrides: &HashMap<String, String>,
) -> Result<WorkerSessionHandle, String> {
    let mut cmd = tokio::process::Command::new(worker_path);
    cmd.envs(env_overrides)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| format!("linux_worker_spawn:{e}"))?;
    let pid = child.id();
    let stdin = child.stdin.take().ok_or("linux_worker_missing_stdin")?;
    let stdout = child.stdout.take().ok_or("linux_worker_missing_stdout")?;
    let (outbound_tx, mut outbound_rx) = mpsc::unbounded_channel::<Value>();
    let closed = Arc::new(StdMutex::new(false));
    let (closed_tx, closed_rx) = watch::channel(false);
    let (exit_tx, exit_rx) = watch::channel(false);
    let closed_clone = Arc::clone(&closed);

    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut writer = stdin;
        loop {
            tokio::select! {
                outbound = outbound_rx.recv() => {
                    match outbound {
                        Some(val) => {
                            match frame_jsonl(&val, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES) {
                                Ok(bytes) => {
                                    if writer.write_all(&bytes).await.is_err() || writer.flush().await.is_err() {
                                        *closed_clone.lock().unwrap() = true;
                                        let _ = event_tx.send(WorkerEvent::Disconnected("linux_stdin_write_failed".to_string()));
                                        break;
                                    }
                                }
                                Err(e) => {
                                    *closed_clone.lock().unwrap() = true;
                                    let _ = event_tx.send(WorkerEvent::Disconnected(e));
                                    break;
                                }
                            }
                        }
                        None => {
                            *closed_clone.lock().unwrap() = true;
                            break;
                        }
                    }
                }
                line = read_bounded_jsonl_line(&mut reader, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES) => {
                    match line {
                        Ok(Some(txt)) => {
                            let _ = event_tx.send(WorkerEvent::Line(txt));
                        }
                        Ok(None) => {
                            *closed_clone.lock().unwrap() = true;
                            let _ = event_tx.send(WorkerEvent::Disconnected("linux_worker_eof".to_string()));
                            break;
                        }
                        Err(e) => {
                            *closed_clone.lock().unwrap() = true;
                            let _ = event_tx.send(WorkerEvent::Disconnected(e));
                            break;
                        }
                    }
                }
            }
        }
        let _ = child.kill().await;
        if child.wait().await.is_ok() {
            let _ = exit_tx.send(true);
        }
        let _ = closed_tx.send(true);
    });

    Ok(WorkerSessionHandle {
        outbound_tx: Arc::new(StdMutex::new(Some(outbound_tx))),
        worker_pid: pid,
        connection_generation,
        closed,
        closed_rx,
        exit_rx: Some(exit_rx),
        session_check: None,
        revoke_action: None,
    })
}

/// Continuously verifies that an active ordinary-desktop session remains unlocked,
/// active, and user-authenticated after launch; on any lock/disconnect/unknown transition,
/// synchronously terminates the worker, closes outbound IPC, and emits `protected_desktop`.
#[cfg_attr(not(windows), allow(dead_code))]
fn spawn_ordinary_session_watchdog(
    poll_interval: Duration,
    session_check: RuntimeSessionCheckFn,
    closed: Arc<StdMutex<bool>>,
    outbound_tx: Arc<StdMutex<Option<mpsc::UnboundedSender<Value>>>>,
    closed_tx: Arc<watch::Sender<bool>>,
    mut exit_rx: watch::Receiver<bool>,
    event_tx: mpsc::UnboundedSender<WorkerEvent>,
    terminate_fn: Arc<dyn Fn() + Send + Sync>,
) -> (RuntimeSessionCheckFn, RuntimeRevokeFn) {
    use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};

    let revoked_once = Arc::new(AtomicBool::new(false));
    let revoke_action: RuntimeRevokeFn = {
        let closed = Arc::clone(&closed);
        let outbound_tx = Arc::clone(&outbound_tx);
        let closed_tx = Arc::clone(&closed_tx);
        let event_tx = event_tx.clone();
        let terminate_fn = Arc::clone(&terminate_fn);
        let revoked_once = Arc::clone(&revoked_once);
        Arc::new(move || {
            if revoked_once.swap(true, AtomicOrdering::AcqRel) {
                return;
            }
            *closed.lock().unwrap() = true;
            let _ = outbound_tx.lock().unwrap().take();
            let _ = closed_tx.send(true);
            terminate_fn();
            let _ = event_tx.send(WorkerEvent::Disconnected("protected_desktop".to_string()));
        })
    };

    let check_bg = Arc::clone(&session_check);
    let revoke_bg = Arc::clone(&revoke_action);
    let closed_bg = Arc::clone(&closed);
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(poll_interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // Consume immediate first tick so first check occurs after `poll_interval`.
        ticker.tick().await;
        loop {
            tokio::select! {
                _ = ticker.tick() => {
                    if *closed_bg.lock().unwrap() || *exit_rx.borrow() {
                        break;
                    }
                    if check_bg().is_err() {
                        revoke_bg();
                        break;
                    }
                }
                res = exit_rx.changed() => {
                    if res.is_err() || *exit_rx.borrow() {
                        break;
                    }
                }
                _ = closed_tx.closed() => {
                    break;
                }
            }
        }
    });

    (session_check, revoke_action)
}

/// RAII cancellation-safe guard owning an in-flight worker spawn prior to IPC handshake
/// completion. On both explicit launch/handshake failure AND `tokio::select!` future
/// drop/cancellation, terminates the pending worker process cleanly and releases waiter
/// resources; only `disarm()` transitions ownership to the steady-state `WorkerSessionHandle`.
#[cfg_attr(not(windows), allow(dead_code))]
struct PendingWorkerLaunchGuard {
    terminate_fn: Option<Box<dyn FnOnce() + Send>>,
    wait_task: Option<tokio::task::JoinHandle<()>>,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl PendingWorkerLaunchGuard {
    fn new<F>(terminate_fn: F, wait_task: tokio::task::JoinHandle<()>) -> Self
    where
        F: FnOnce() + Send + 'static,
    {
        Self {
            terminate_fn: Some(Box::new(terminate_fn)),
            wait_task: Some(wait_task),
        }
    }

    fn disarm(mut self) {
        self.terminate_fn = None;
        self.wait_task = None;
    }

    async fn cancel_and_wait(mut self, timeout: Duration) {
        if let Some(terminate) = self.terminate_fn.take() {
            terminate();
        }
        if let Some(wait_task) = self.wait_task.take() {
            let _ = tokio::time::timeout(timeout, wait_task).await;
        }
    }
}

impl Drop for PendingWorkerLaunchGuard {
    fn drop(&mut self) {
        if let Some(terminate) = self.terminate_fn.take() {
            terminate();
        }
        // Detach (do not abort) `wait_task` so it completes immediately after
        // process termination, updates `exit_rx`, and drops OS process handles.
        self.wait_task = None;
    }
}

/// Spawns `imcodes-remote-desktop-worker.exe --pipe <path> --nonce <b64url>` and completes Named Pipe handshake on Windows.
#[cfg(windows)]
pub async fn spawn_windows_named_pipe_worker(
    worker_exe: &Path,
    pipe_suffix: &str,
    connection_generation: u64,
    connect_timeout: Duration,
    hello_timeout: Duration,
    event_tx: mpsc::UnboundedSender<WorkerEvent>,
) -> Result<(WorkerSessionHandle, String), String> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let pipe_path = windows_pipe_path(pipe_suffix);
    let nonce = generate_nonce_b64url();
    let prepared = super::windows_session::prepare_active_user_launch()?;

    let server = match prepared.as_ref() {
        Some(active_user) => active_user.create_secured_named_pipe(&pipe_path)?,
        None => ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create(&pipe_path)
            .map_err(|e| format!("named_pipe_create:{e}"))?,
    };

    let (exit_tx, exit_rx) = watch::channel(false);
    let mut active_user_watchdog_ctx = None;
    let (child_pid, launch_guard) = match prepared {
        Some(active_user) => {
            let active_session_id = active_user.session_id();
            let proc_handle = active_user.spawn_worker(worker_exe, &pipe_path, &nonce)?;
            let pid = proc_handle.pid();
            let wait_handle = proc_handle.clone();
            let watchdog_handle = proc_handle.clone();
            active_user_watchdog_ctx = Some((active_session_id, watchdog_handle));
            let exit_tx_wait = exit_tx.clone();
            let wait_task = tokio::task::spawn_blocking(move || {
                wait_handle.wait_exit();
                let _ = exit_tx_wait.send(true);
            });
            let guard = PendingWorkerLaunchGuard::new(
                move || {
                    proc_handle.terminate();
                },
                wait_task,
            );
            (Some(pid), guard)
        }
        None => {
            let mut cmd = tokio::process::Command::new(worker_exe);
            cmd.args(["--pipe", &pipe_path, "--nonce", &nonce])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(0x0800_0000);
            let mut child = cmd.spawn().map_err(|e| format!("windows_worker_spawn:{e}"))?;
            let pid = child.id();
            let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel::<()>();
            let exit_tx_wait = exit_tx.clone();
            let wait_task = tokio::spawn(async move {
                tokio::select! {
                    res = child.wait() => {
                        if res.is_ok() {
                            let _ = exit_tx_wait.send(true);
                        }
                    }
                    Ok(()) = &mut cancel_rx => {
                        let _ = child.start_kill();
                        let _ = child.wait().await;
                        let _ = exit_tx_wait.send(true);
                    }
                }
            });
            let guard = PendingWorkerLaunchGuard::new(
                move || {
                    let _ = cancel_tx.send(());
                },
                wait_task,
            );
            (pid, guard)
        }
    };

    if let Err(err) = tokio::time::timeout(connect_timeout, server.connect())
        .await
        .map_err(|_| "named_pipe_connect_timeout".to_string())
        .and_then(|res| res.map_err(|e| format!("named_pipe_connect:{e}")))
    {
        launch_guard.cancel_and_wait(Duration::from_secs(2)).await;
        return Err(err);
    }

    let (reader, writer) = tokio::io::split(server);
    let (outbound_tx, outbound_rx) = mpsc::unbounded_channel();
    let closed = Arc::new(StdMutex::new(false));
    let (closed_tx, closed_rx) = watch::channel(false);
    let closed_tx = Arc::new(closed_tx);
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
    let expected_nonce = nonce.clone();
    tokio::spawn(pump_framed_stream(
        reader,
        writer,
        IpcMode::RawWorkerJsonl {
            expected_nonce: expected_nonce.clone(),
        },
        REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES,
        hello_timeout,
        outbound_rx,
        event_tx.clone(),
        Arc::clone(&closed),
        Arc::clone(&closed_tx),
        ready_tx,
    ));

    let pid = match ready_rx
        .await
        .map_err(|_| "named_pipe_handshake_dropped".to_string())
        .and_then(|res| res)
    {
        Ok(pid) => pid,
        Err(err) => {
            launch_guard.cancel_and_wait(Duration::from_secs(2)).await;
            return Err(err);
        }
    };
    launch_guard.disarm();
    let outbound_tx_arc = Arc::new(StdMutex::new(Some(outbound_tx)));
    let (session_check, revoke_action) =
        if let Some((expected_session_id, watchdog_handle)) = active_user_watchdog_ctx {
            let check: RuntimeSessionCheckFn = Arc::new(move || {
                super::windows_session::verify_running_active_user_session(expected_session_id)
            });
            let term: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                watchdog_handle.terminate();
            });
            let (check, revoke) = spawn_ordinary_session_watchdog(
                Duration::from_millis(250),
                check,
                Arc::clone(&closed),
                Arc::clone(&outbound_tx_arc),
                Arc::clone(&closed_tx),
                exit_rx.clone(),
                event_tx,
                term,
            );
            (Some(check), Some(revoke))
        } else {
            (None, None)
        };
    let handle = WorkerSessionHandle {
        outbound_tx: outbound_tx_arc,
        worker_pid: pid.or(child_pid),
        connection_generation,
        closed,
        closed_rx,
        exit_rx: Some(exit_rx),
        session_check,
        revoke_action,
    };
    // Verify the session did not lock/disconnect right as handshake finished.
    if let Err(err) = handle.enforce_runtime_session() {
        return Err(err);
    }
    Ok((handle, nonce))
}

pub type BoxFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;

/// Backend abstraction used by `EdgeRemoteDesktopBridge` so platform IPC transports
/// (Windows Named Pipe, macOS UDS, Linux stdio) and isolated tests share identical behavior.
pub trait WorkerLauncher: Send + Sync {
    fn start_worker(
        &self,
        connection_generation: u64,
        event_tx: mpsc::UnboundedSender<WorkerEvent>,
    ) -> BoxFuture<'_, Result<(WorkerSessionHandle, Option<String>), String>>;

    #[allow(dead_code)]
    fn runtime_capabilities(&self) -> Vec<String>;
}

pub type LaunchTrustVerifier = Arc<dyn Fn() -> Result<PathBuf, String> + Send + Sync>;

pub struct PlatformWorkerLauncher {
    #[allow(dead_code)]
    state_dir: PathBuf,
    launch_verifier: LaunchTrustVerifier,
    #[allow(dead_code)]
    capabilities_provider: Arc<dyn Fn() -> Vec<String> + Send + Sync>,
    #[cfg(test)]
    spawn_hook: Option<Arc<dyn Fn(&Path) + Send + Sync>>,
}

impl PlatformWorkerLauncher {
    pub fn new(
        state_dir: PathBuf,
        launch_verifier: LaunchTrustVerifier,
        capabilities_provider: Arc<dyn Fn() -> Vec<String> + Send + Sync>,
    ) -> Self {
        Self {
            state_dir,
            launch_verifier,
            capabilities_provider,
            #[cfg(test)]
            spawn_hook: None,
        }
    }

    #[cfg(test)]
    pub fn with_spawn_hook_for_test(
        state_dir: PathBuf,
        launch_verifier: LaunchTrustVerifier,
        capabilities_provider: Arc<dyn Fn() -> Vec<String> + Send + Sync>,
        spawn_hook: Arc<dyn Fn(&Path) + Send + Sync>,
    ) -> Self {
        Self {
            state_dir,
            launch_verifier,
            capabilities_provider,
            spawn_hook: Some(spawn_hook),
        }
    }
}

impl WorkerLauncher for PlatformWorkerLauncher {
    fn start_worker(
        &self,
        connection_generation: u64,
        event_tx: mpsc::UnboundedSender<WorkerEvent>,
    ) -> BoxFuture<'_, Result<(WorkerSessionHandle, Option<String>), String>> {
        Box::pin(async move {
            // Re-verify artifact trust on disk at launch time before ANY spawn.
            let exe = (self.launch_verifier)()?;
            if !exe.is_file() || crate::remote_desktop::is_symlink_path(&exe) {
                return Err("remote_desktop_worker_trust_verification_failed".to_string());
            }
            #[cfg(test)]
            if let Some(ref hook) = self.spawn_hook {
                hook(&exe);
            }

            #[cfg(target_os = "windows")]
            {
                let suffix = format!("{}-{}", std::process::id(), connection_generation);
                let (handle, nonce) = spawn_windows_named_pipe_worker(
                    &exe,
                    &suffix,
                    connection_generation,
                    Duration::from_millis(DEFAULT_CONNECT_TIMEOUT_MS),
                    Duration::from_millis(DEFAULT_HELLO_TIMEOUT_MS),
                    event_tx,
                )
                .await?;
                Ok((handle, Some(nonce)))
            }

            #[cfg(target_os = "macos")]
            {
                let session = resolve_macos_launch_session_context().await?;
                let worker_generation = connection_generation.max(1);
                let challenge = generate_nonce_b64url();
                let preferred_dir = self.state_dir.join("rd-run");
                let sock_name = format!("rd-{worker_generation}.sock");
                let (runtime_dir, remove_runtime_dir) = if session.is_root_daemon {
                    (
                        PathBuf::from(format!(
                            "/private/tmp/imcodes-rd-{}-{}-{}",
                            std::process::id(),
                            session.uid,
                            worker_generation
                        )),
                        true,
                    )
                } else if preferred_dir.join(&sock_name).to_string_lossy().len()
                    <= MACOS_UNIX_SOCKET_PATH_MAX_BYTES
                {
                    (preferred_dir, false)
                } else {
                    (
                        std::env::temp_dir().join(format!("imcodes-rd-{}", std::process::id())),
                        true,
                    )
                };
                let (sock_path, listener) = create_secure_uds_listener_for_uid(
                    &runtime_dir,
                    &sock_name,
                    session.is_root_daemon.then_some(session.uid),
                )?;
                let gen_str = worker_generation.to_string();
                let asid_str = session.audit_session_id.to_string();
                let env_pairs: [(&str, &OsStr); 5] = [
                    (MACOS_RD_ENV_SOCKET, sock_path.as_os_str()),
                    (MACOS_RD_ENV_LAUNCH_CHALLENGE, OsStr::new(&challenge)),
                    (MACOS_RD_ENV_WORKER_GENERATION, OsStr::new(&gen_str)),
                    (MACOS_RD_ENV_SESSION_TYPE, OsStr::new(MACOS_RD_SESSION_TYPE_AQUA)),
                    (MACOS_RD_ENV_AUDIT_SESSION_ID, OsStr::new(&asid_str)),
                ];
                let canon_component_dir = std::fs::canonicalize(&exe)
                    .ok()
                    .and_then(|p| p.parent().map(Path::to_path_buf))
                    .filter(|dir| is_sealed_root_component_dir(dir));
                let app_path = Path::new(MACOS_AIDESK_RESPONSIBLE_APP_PATH);
                let responsible_app = std::fs::symlink_metadata(app_path)
                    .ok()
                    .filter(|m| !m.file_type().is_symlink() && m.file_type().is_dir())
                    .map(|_| app_path);
                let (program, args, pass_env_to_command) = build_macos_worker_command_spec(
                    &exe,
                    responsible_app,
                    canon_component_dir.as_deref(),
                    session.is_root_daemon.then_some(session.uid),
                    &env_pairs,
                );
                let mut cmd = tokio::process::Command::new(&program);
                cmd.args(&args)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::inherit())
                    .kill_on_drop(true);
                if pass_env_to_command {
                    cmd.envs(env_pairs);
                }
                let mut child = cmd.spawn().map_err(|e| {
                    let _ = std::fs::remove_file(&sock_path);
                    if remove_runtime_dir {
                        let _ = std::fs::remove_dir(&runtime_dir);
                    }
                    format!("macos_worker_spawn:{e}")
                })?;
                let pid = child.id();
                let handle = accept_uds_worker(
                    listener,
                    IpcMode::MacosEnvelope {
                        uid: session.uid,
                        expected_generation: Some(worker_generation),
                        expected_challenge: Some(challenge),
                        send_authenticated: false,
                    },
                    connection_generation,
                    Duration::from_millis(DEFAULT_CONNECT_TIMEOUT_MS),
                    Duration::from_millis(15_000),
                    event_tx,
                )
                .await;
                match handle {
                    Ok(mut h) => {
                        h.worker_pid = h.worker_pid.or(pid);
                        let (exit_tx, exit_rx) = watch::channel(false);
                        h.exit_rx = Some(exit_rx);
                        tokio::spawn(async move {
                            if child.wait().await.is_ok() {
                                let _ = exit_tx.send(true);
                            }
                            let _ = std::fs::remove_file(&sock_path);
                            if remove_runtime_dir {
                                let _ = std::fs::remove_dir(&runtime_dir);
                            }
                        });
                        Ok((h, None))
                    }
                    Err(e) => {
                        let _ = child.kill().await;
                        let _ = child.wait().await;
                        let _ = std::fs::remove_file(&sock_path);
                        if remove_runtime_dir {
                            let _ = std::fs::remove_dir(&runtime_dir);
                        }
                        Err(e)
                    }
                }
            }

            #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
            {
                let handle = spawn_linux_stdio_worker(&exe, connection_generation, event_tx).await?;
                Ok((handle, None))
            }
        })
    }

    fn runtime_capabilities(&self) -> Vec<String> {
        (self.capabilities_provider)()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tokio::io::AsyncWriteExt;
    use uuid::Uuid;

    fn sample_capability() -> &'static str {
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    }

    fn sample_prepare(sid: &str, mode: &str, epoch: u64) -> Value {
        json!({
            "type": "remote_desktop.prepare",
            "requestId": "req_1",
            "sessionId": sid,
            "capability": sample_capability(),
            "expiresAt": 9_999_999_999_999u64,
            "leaseExpiresAt": 9_999_999_999_999u64,
            "daemonGeneration": 1,
            "mode": mode,
            "inputEpoch": epoch,
            "iceServers": []
        })
    }

    #[tokio::test]
    async fn jsonl_framing_rejects_oversized_and_control_chars() {
        let mut huge = "a".repeat(REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES);
        huge.push('\n');
        let mut cursor = std::io::Cursor::new(huge.into_bytes());
        let err = read_bounded_jsonl_line(&mut cursor, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES)
            .await
            .unwrap_err();
        assert_eq!(err, "ipc_frame_too_large");

        let with_nul = b"{\"ok\":true\0}\n".to_vec();
        let mut cursor2 = std::io::Cursor::new(with_nul);
        let err2 = read_bounded_jsonl_line(&mut cursor2, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES)
            .await
            .unwrap_err();
        assert_eq!(err2, "ipc_forbidden_control_char");

        let crlf = b"{\"type\":\"ping\"}\r\n".to_vec();
        let mut cursor3 = std::io::Cursor::new(crlf);
        assert_eq!(
            read_bounded_jsonl_line(&mut cursor3, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES)
                .await
                .unwrap(),
            Some("{\"type\":\"ping\"}".to_string())
        );

        let large_val = json!({ "s": "x".repeat(REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES) });
        assert_eq!(
            frame_jsonl(&large_val, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES).unwrap_err(),
            "jsonl_frame_too_large"
        );
    }

    #[test]
    fn worker_core_tracks_generation_capability_and_watchdogs() {
        let nonce = generate_nonce_b64url();
        assert_eq!(nonce.len(), 43);
        assert_eq!(
            windows_pipe_path("abc"),
            r"\\.\pipe\imcodes-remote-desktop-abc"
        );

        let mut core = RemoteDesktopWorkerCore::new(
            Duration::from_millis(50),
            Duration::from_millis(50),
            Duration::from_millis(50),
        );
        let now = Instant::now();
        let prep = sample_prepare("sess_1", "control", 1);
        let rewritten = core.track_command(&prep, 10, Some(4242), now).unwrap();
        assert_eq!(rewritten["daemonGeneration"], 1);
        assert!(core.has_active_sessions());

        // Lease with wrong capability is rejected
        let bad_lease = json!({
            "type": "remote_desktop.lease",
            "requestId": "req_2",
            "sessionId": "sess_1",
            "capability": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "leaseExpiresAt": 9_999_999_999_999u64,
            "daemonGeneration": 99,
            "mode": "control",
            "inputEpoch": 1
        });
        assert_eq!(
            core.track_command(&bad_lease, 10, Some(4242), now).unwrap_err(),
            "capability_mismatch"
        );

        // Spoofed worker answer for wrong capability is ignored
        let spoof_answer = json!({
            "type": "remote_desktop.answer",
            "requestId": "req_1",
            "sessionId": "sess_1",
            "capability": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "sdp": "v=0"
        })
        .to_string();
        assert!(matches!(
            core.push_inbound_line(&spoof_answer, Some(&nonce)),
            WorkerInboundOutcome::Ignore
        ));

        // Watchdog expires cleanly after prepare_ready_timeout
        let expired = core.collect_expired_watchdogs(now + Duration::from_millis(60));
        assert_eq!(expired.len(), 1);
        assert_eq!(expired[0].terminal["reason"], REMOTE_DESKTOP_TERMINAL_WORKER_FAILED);
        assert!(!core.has_active_sessions());

        // Crash event validates nonce before propagating
        let crash_line = json!({
            "type": REMOTE_DESKTOP_WORKER_CRASH_TYPE,
            "ipcVersion": 1,
            "nonce": nonce,
            "pid": 4242,
            "exceptionCode": 3221225477u64,
            "module": "worker.exe",
            "moduleOffset": 4096
        })
        .to_string();
        assert!(matches!(
            core.push_inbound_line(&crash_line, Some(&nonce)),
            WorkerInboundOutcome::Crash(c) if c.pid == 4242 && c.module == "worker.exe"
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn uds_raw_and_macos_envelope_roundtrip_and_symlink_safety() {
        use std::os::unix::fs::symlink;

        let short_base = PathBuf::from(format!("/tmp/rd_ipc_{}", std::process::id()));
        let _ = fs::remove_dir_all(&short_base);
        fs::create_dir_all(&short_base).unwrap();

        // Symlinked dir refused
        let link_dir = short_base.join("symlink_dir");
        symlink(&short_base, &link_dir).unwrap();
        assert!(create_secure_uds_listener(&link_dir, "a.sock").is_err());

        // Raw UDS JSONL handshake
        let raw_dir = short_base.join("raw");
        let (raw_sock, raw_listener) = create_secure_uds_listener(&raw_dir, "raw.sock").unwrap();
        let nonce = generate_nonce_b64url();
        let nonce_client = nonce.clone();
        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();

        let srv_task = tokio::spawn(async move {
            accept_uds_worker(
                raw_listener,
                IpcMode::RawWorkerJsonl {
                    expected_nonce: nonce,
                },
                1,
                Duration::from_secs(2),
                Duration::from_secs(2),
                ev_tx,
            )
            .await
        });

        let mut client = tokio::net::UnixStream::connect(&raw_sock).await.unwrap();
        let hello = frame_jsonl(
            &json!({
                "type": REMOTE_DESKTOP_WORKER_HELLO_TYPE,
                "ipcVersion": 1,
                "nonce": nonce_client,
                "pid": 12345
            }),
            REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES,
        )
        .unwrap();
        client.write_all(&hello).await.unwrap();
        client.flush().await.unwrap();

        let handle = srv_task.await.unwrap().unwrap();
        assert_eq!(handle.worker_pid, Some(12345));
        handle.send(sample_prepare("s_raw", "view", 0)).unwrap();

        let (cread, mut cwrite) = client.into_split();
        let mut creader = BufReader::new(cread);
        let got_cmd = read_bounded_jsonl_line(&mut creader, REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES)
            .await
            .unwrap()
            .unwrap();
        let parsed_cmd: Value = serde_json::from_str(&got_cmd).unwrap();
        assert_eq!(parsed_cmd["type"], "remote_desktop.prepare");

        cwrite
            .write_all(
                &frame_jsonl(
                    &json!({
                        "type": "remote_desktop.answer",
                        "requestId": "req_1",
                        "sessionId": "s_raw",
                        "capability": sample_capability(),
                        "sdp": "v=0"
                    }),
                    REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES,
                )
                .unwrap(),
            )
            .await
            .unwrap();
        match ev_rx.recv().await.unwrap() {
            WorkerEvent::Line(line) => {
                let v: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(v["type"], "remote_desktop.answer");
            }
            WorkerEvent::Disconnected(e) => panic!("unexpected disconnect: {e}"),
        }

        // macOS envelope UDS mode
        let mac_dir = short_base.join("mac");
        let (mac_sock, mac_listener) = create_secure_uds_listener(&mac_dir, "mac.sock").unwrap();
        let uid = unsafe { libc::geteuid() };
        let (mac_ev_tx, mut mac_ev_rx) = mpsc::unbounded_channel();
        let chal = generate_nonce_b64url();
        assert_eq!(chal.len(), 43);
        let mac_ev_tx_chal = chal.clone();
        let mac_srv = tokio::spawn(async move {
            accept_uds_worker(
                mac_listener,
                IpcMode::MacosEnvelope {
                    uid,
                    expected_generation: Some(7),
                    expected_challenge: Some(mac_ev_tx_chal),
                    send_authenticated: true,
                },
                2,
                Duration::from_secs(2),
                Duration::from_secs(2),
                mac_ev_tx,
            )
            .await
        });

        let mclient = tokio::net::UnixStream::connect(&mac_sock).await.unwrap();
        let (mread, mut mwrite) = mclient.into_split();
        let mut mreader = BufReader::new(mread);
        mwrite
            .write_all(
                &frame_jsonl(
                    &json!({
                        "type": MACOS_IPC_MSG_HELLO,
                        "ipcVersion": 1,
                        "workerGeneration": 7,
                        "challenge": chal
                    }),
                    MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
                )
                .unwrap(),
            )
            .await
            .unwrap();
        let auth_line = read_bounded_jsonl_line(&mut mreader, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap();
        let auth_val: Value = serde_json::from_str(&auth_line).unwrap();
        assert_eq!(auth_val["type"], MACOS_IPC_MSG_AUTHENTICATED);
        assert_eq!(auth_val["launchChallenge"], chal);
        let expected_auth_prefix = format!(
            "{{\"type\":\"{}\",\"ipcVersion\":1,\"workerGeneration\":7,\"uid\":{uid},\"auditSessionId\":1,\"pidVersion\":1,\"sessionType\":\"Aqua\",\"launchChallenge\":\"{chal}\"}}",
            MACOS_IPC_MSG_AUTHENTICATED
        );
        assert_eq!(auth_line, expected_auth_prefix);

        let mac_handle = mac_srv.await.unwrap().unwrap();
        mac_handle.send(sample_prepare("s_mac", "view", 0)).unwrap();
        let host_cmd_line =
            read_bounded_jsonl_line(&mut mreader, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
                .await
                .unwrap()
                .unwrap();
        let expected_host_prefix = format!(
            "{{\"type\":\"{}\",\"ipcVersion\":1,\"workerGeneration\":7,\"command\":{{",
            MACOS_IPC_MSG_HOST_COMMAND
        );
        assert!(
            host_cmd_line.starts_with(&expected_host_prefix) && host_cmd_line.ends_with("}}"),
            "host_command wire key order mismatch: {host_cmd_line}"
        );
        let host_cmd_val: Value = serde_json::from_str(&host_cmd_line).unwrap();
        assert_eq!(host_cmd_val["type"], MACOS_IPC_MSG_HOST_COMMAND);
        assert_eq!(host_cmd_val["workerGeneration"], 7);
        assert_eq!(host_cmd_val["command"]["sessionId"], "s_mac");

        // Privacy proxy request answered cleanly without hanging
        mwrite
            .write_all(
                &frame_jsonl(
                    &json!({
                        "type": MACOS_IPC_MSG_PRIVACY_REQUEST,
                        "ipcVersion": 1,
                        "workerGeneration": 7,
                        "requestId": 11,
                        "shield": true
                    }),
                    MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
                )
                .unwrap(),
            )
            .await
            .unwrap();
        let priv_line =
            read_bounded_jsonl_line(&mut mreader, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
                .await
                .unwrap()
                .unwrap();
        assert_eq!(
            priv_line,
            format!(
                "{{\"type\":\"{}\",\"ipcVersion\":1,\"workerGeneration\":7,\"requestId\":11,\"shielded\":true,\"inputReleased\":true,\"realFrameGeneration\":0}}",
                MACOS_IPC_MSG_PRIVACY_REPLY
            )
        );
        let priv_val: Value = serde_json::from_str(&priv_line).unwrap();
        assert_eq!(priv_val["type"], MACOS_IPC_MSG_PRIVACY_REPLY);
        assert_eq!(priv_val["shielded"], true);

        // Unwrapped worker_message
        mwrite
            .write_all(
                &frame_jsonl(
                    &json!({
                        "type": MACOS_IPC_MSG_WORKER_MESSAGE,
                        "ipcVersion": 1,
                        "workerGeneration": 7,
                        "message": {
                            "type": "remote_desktop.answer",
                            "requestId": "req_1",
                            "sessionId": "s_mac",
                            "capability": sample_capability(),
                            "sdp": "v=0"
                        }
                    }),
                    MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
                )
                .unwrap(),
            )
            .await
            .unwrap();
        match mac_ev_rx.recv().await.unwrap() {
            WorkerEvent::Line(txt) => {
                let inner: Value = serde_json::from_str(&txt).unwrap();
                assert_eq!(inner["sessionId"], "s_mac");
            }
            other => panic!("unexpected event: {:?}", matches!(other, WorkerEvent::Line(_))),
        }

        let _ = fs::remove_dir_all(&short_base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn linux_stdio_worker_streams_jsonl_and_kills_on_drop() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("rd_stdio_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-linux-worker.sh");
        fs::write(
            &script,
            "#!/bin/sh\nread line\nprintf '{\"type\":\"remote_desktop.answer\",\"requestId\":\"req_1\",\"sessionId\":\"s1\",\"capability\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"sdp\":\"v=0\"}\\n'\n",
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        let handle = spawn_linux_stdio_worker(&script, 1, ev_tx).await.unwrap();
        handle.send(sample_prepare("s1", "view", 0)).unwrap();

        match tokio::time::timeout(Duration::from_secs(3), ev_rx.recv())
            .await
            .unwrap()
            .unwrap()
        {
            WorkerEvent::Line(line) => {
                let v: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(v["type"], "remote_desktop.answer");
            }
            WorkerEvent::Disconnected(e) => panic!("unexpected disconnect: {e}"),
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn platform_launcher_rechecks_trust_at_launch_and_refuses_spawn_when_unverified() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let dir = std::env::temp_dir().join(format!("rd_launch_trust_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let spawns = Arc::new(AtomicUsize::new(0));
        let spawns_cb = Arc::clone(&spawns);
        let launcher = PlatformWorkerLauncher::with_spawn_hook_for_test(
            dir.clone(),
            Arc::new(|| Err("remote_desktop_worker_trust_verification_failed".to_string())),
            Arc::new(Vec::new),
            Arc::new(move |_path| {
                spawns_cb.fetch_add(1, Ordering::AcqRel);
            }),
        );
        let (ev_tx, _ev_rx) = mpsc::unbounded_channel();
        let err = launcher.start_worker(1, ev_tx).await.unwrap_err();
        assert_eq!(err, "remote_desktop_worker_trust_verification_failed");
        assert_eq!(
            spawns.load(Ordering::Acquire),
            0,
            "unverified worker must never reach spawn"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn track_command_retains_session_on_teardown_until_terminal_and_rejects_mismatched_commands() {
        let mut core = RemoteDesktopWorkerCore::new(
            Duration::from_secs(5),
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let now = Instant::now();
        core.track_command(&sample_prepare("sess_t", "control", 1), 1, None, now)
            .unwrap();
        assert!(core.has_active_sessions());

        // Rejected commands must fail without removing the live session.
        let bad_cap = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let bad_stop = json!({
            "type": REMOTE_DESKTOP_MSG_STOP,
            "requestId": "req_bad",
            "sessionId": "sess_t",
            "capability": bad_cap
        });
        assert_eq!(
            core.track_command(&bad_stop, 1, None, now).unwrap_err(),
            "capability_mismatch"
        );
        assert!(core.has_active_sessions());

        // Valid STOP marks stopping and retains session until worker confirms TERMINAL.
        let stop = json!({
            "type": REMOTE_DESKTOP_MSG_STOP,
            "requestId": "req_stop",
            "sessionId": "sess_t",
            "capability": sample_capability()
        });
        assert!(core.track_command(&stop, 1, None, now).is_ok());
        assert!(core.has_active_sessions());

        // Offer after STOP is rejected without erasing stopping session.
        let offer = json!({
            "type": REMOTE_DESKTOP_MSG_OFFER,
            "requestId": "req_offer",
            "sessionId": "sess_t",
            "capability": sample_capability(),
            "sdp": "v=0"
        });
        assert_eq!(
            core.track_command(&offer, 1, None, now).unwrap_err(),
            "session_stopping"
        );
        assert!(core.has_active_sessions());

        // Worker TERMINAL removes and forwards cleanly.
        let term = json!({
            "type": REMOTE_DESKTOP_MSG_TERMINAL,
            "requestId": "req_stop",
            "sessionId": "sess_t",
            "capability": sample_capability(),
            "reason": "stopped_by_controller"
        })
        .to_string();
        assert!(matches!(
            core.push_inbound_line(&term, None),
            WorkerInboundOutcome::Forward(v) if v["type"] == REMOTE_DESKTOP_MSG_TERMINAL
        ));
        assert!(!core.has_active_sessions());
    }

    #[test]
    fn linux_display_and_audio_env_resolution_matches_node_host() {
        let dir = std::env::temp_dir().join(format!("rd_lin_env_{}", Uuid::new_v4()));
        let sock_dir = dir.join("X11-unix");
        let imcodes_dir = dir.join("imcodes");
        let systemd_dir = dir.join("systemd");
        let run_dir = dir.join("run");
        let run_user_dir = run_dir.join("user");
        fs::create_dir_all(&sock_dir).unwrap();
        fs::create_dir_all(&imcodes_dir).unwrap();
        fs::create_dir_all(&systemd_dir).unwrap();
        fs::create_dir_all(&run_user_dir).unwrap();

        // Socket files X0 (Xwayland login greeter), X98 (demo), X99 (managed)
        fs::write(sock_dir.join("X0"), b"").unwrap();
        fs::write(sock_dir.join("X98"), b"").unwrap();
        fs::write(sock_dir.join("X99"), b"").unwrap();
        let marker = imcodes_dir.join("desktop-display");
        let script = imcodes_dir.join("imcodes-desktop-session.sh");
        fs::write(&marker, ":99\n").unwrap();

        // Explicit DISPLAY is never overridden
        let explicit = HashMap::from([("DISPLAY".to_string(), ":7".to_string())]);
        let disp_opts = ResolveLinuxDisplayOptions {
            display_marker_path: Some(&marker),
            session_script_path: Some(&script),
        };
        assert_eq!(
            resolve_linux_worker_display_env_with(&explicit, &sock_dir, Some(&[99]), Some(&disp_opts))
                .get("DISPLAY")
                .map(String::as_str),
            Some(":7")
        );

        // Prefers accessible managed display (:99) over inaccessible :0 / accessible :98
        let empty = HashMap::new();
        let resolved_disp = resolve_linux_worker_display_env_with(
            &empty,
            &sock_dir,
            Some(&[98, 99]),
            Some(&disp_opts),
        );
        assert_eq!(resolved_disp.get("DISPLAY").map(String::as_str), Some(":99"));

        // Falls back to legacy session script when marker is missing
        fs::remove_file(&marker).unwrap();
        fs::write(&script, "#!/bin/sh\nexport DISPLAY=\":98\"\n").unwrap();
        let resolved_script = resolve_linux_worker_display_env_with(
            &empty,
            &sock_dir,
            Some(&[98, 99]),
            Some(&disp_opts),
        );
        assert_eq!(
            resolved_script.get("DISPLAY").map(String::as_str),
            Some(":98")
        );

        // Falls back to :99 when socket dir is missing
        let resolved_empty = resolve_linux_worker_display_env_with(
            &empty,
            &dir.join("missing-x11"),
            None,
            None,
        );
        assert_eq!(resolved_empty.get("DISPLAY").map(String::as_str), Some(":99"));

        // Managed audio env resolves uid/gid/home/socket when managed unit & display match
        fs::write(&marker, ":99\n").unwrap();
        let service_file = systemd_dir.join("imcodes-desktop-session.service");
        fs::write(
            &service_file,
            "[Unit]\nDescription=Desktop\n[Service]\nUser=desktopuser\nRuntimeDirectory=imcodes-desktop\n",
        )
        .unwrap();
        let passwd_file = dir.join("passwd");
        fs::write(
            &passwd_file,
            "root:x:0:0:root:/root:/bin/bash\ndesktopuser:x:1001:1002::/home/desktopuser:/bin/bash\n",
        )
        .unwrap();
        let audio_opts = ResolveLinuxAudioOptions {
            display_marker_path: Some(&marker),
            session_script_path: Some(&script),
            session_service_path: Some(&service_file),
            runtime_root_dir: Some(&run_dir),
            passwd_path: Some(&passwd_file),
            run_user_dir: Some(&run_user_dir),
            current_uid: Some(0),
        };
        let expected_rt = run_dir.join("imcodes-desktop");
        let expected_sock = expected_rt.join("pulse").join("native");
        let audio_managed = resolve_linux_worker_audio_env_with(&resolved_disp, &audio_opts, |p| {
            if p == expected_rt {
                Some(LinuxRuntimePathStat {
                    uid: 1001,
                    gid: 1002,
                    is_directory: true,
                    is_socket: false,
                })
            } else if p == expected_sock {
                Some(LinuxRuntimePathStat {
                    uid: 1001,
                    gid: 1002,
                    is_directory: false,
                    is_socket: true,
                })
            } else {
                None
            }
        });
        assert_eq!(
            audio_managed.get("IMCODES_RD_AUDIO_POLICY").map(String::as_str),
            Some("managed")
        );
        assert_eq!(
            audio_managed.get("XDG_RUNTIME_DIR"),
            Some(&expected_rt.to_string_lossy().into_owned())
        );
        assert_eq!(
            audio_managed.get("PULSE_SERVER"),
            Some(&format!("unix:{}", expected_sock.display()))
        );
        assert_eq!(
            audio_managed.get("IMCODES_RD_AUDIO_UID").map(String::as_str),
            Some("1001")
        );

        // Wrong uid on pulse socket disables managed audio safely
        let audio_bad_uid = resolve_linux_worker_audio_env_with(&resolved_disp, &audio_opts, |p| {
            if p == expected_rt {
                Some(LinuxRuntimePathStat {
                    uid: 9999,
                    gid: 9999,
                    is_directory: true,
                    is_socket: false,
                })
            } else {
                None
            }
        });
        assert_eq!(
            audio_bad_uid.get("IMCODES_RD_AUDIO_POLICY").map(String::as_str),
            Some("disabled")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn linux_stdio_worker_passes_env_overrides_and_x11_socket_probe_filters_accessible() {
        use std::os::unix::fs::PermissionsExt;
        use tokio::io::AsyncReadExt;

        let dir = std::env::temp_dir().join(format!("rd_x11_probe_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        // Bind a mock X11 unix socket X42 that accepts unauthenticated handshake ([1, ...])
        let ok_sock = dir.join("X42");
        let ok_listener = tokio::net::UnixListener::bind(&ok_sock).unwrap();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = ok_listener.accept().await {
                let mut req = [0u8; 12];
                let _ = s.read_exact(&mut req).await;
                let _ = s.write_all(&[1, 0, 11, 0, 0, 0, 0, 0]).await;
            }
        });

        // Bind a mock X11 unix socket X7 that rejects ([0, ...])
        let bad_sock = dir.join("X7");
        let bad_listener = tokio::net::UnixListener::bind(&bad_sock).unwrap();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = bad_listener.accept().await {
                let mut req = [0u8; 12];
                let _ = s.read_exact(&mut req).await;
                let _ = s.write_all(&[0, 0, 11, 0, 0, 0, 0, 0]).await;
            }
        });

        let resolved = resolve_linux_worker_runtime_env(&HashMap::new(), &dir).await;
        assert_eq!(resolved.get("DISPLAY").map(String::as_str), Some(":42"));
        assert_eq!(
            resolved.get("IMCODES_RD_AUDIO_POLICY").map(String::as_str),
            Some("disabled")
        );

        let script = dir.join("env-echo.sh");
        fs::write(
            &script,
            "#!/bin/sh\nread line\nprintf '{\"type\":\"remote_desktop.answer\",\"requestId\":\"req_1\",\"sessionId\":\"s1\",\"capability\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"sdp\":\"%s|%s\"}\\n' \"$DISPLAY\" \"$IMCODES_RD_AUDIO_POLICY\"\n",
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        let handle = spawn_linux_stdio_worker_with_env(&script, 1, ev_tx, &resolved)
            .await
            .unwrap();
        handle.send(sample_prepare("s1", "view", 0)).unwrap();

        match tokio::time::timeout(Duration::from_secs(3), ev_rx.recv())
            .await
            .unwrap()
            .unwrap()
        {
            WorkerEvent::Line(line) => {
                let v: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(v["sdp"], ":42|disabled");
            }
            WorkerEvent::Disconnected(e) => panic!("unexpected disconnect: {e}"),
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn wait_fully_closed_returns_false_when_watch_sender_drops_without_confirming() {
        let (cmd_tx, _cmd_rx) = mpsc::unbounded_channel();
        let closed = Arc::new(StdMutex::new(true));
        let (_closed_tx, closed_rx) = watch::channel(true);
        let (exit_tx, exit_rx) = watch::channel(false);
        let mut handle = WorkerSessionHandle::from_raw_with_close_for_test(
            cmd_tx,
            1,
            None,
            closed,
            closed_rx,
            Some(exit_rx),
        );
        drop(exit_tx);
        assert!(
            !handle.wait_fully_closed(Duration::from_millis(50)).await,
            "dropped exit_tx with false must never report confirmed exit"
        );
        assert!(!handle.wait_fully_closed_unbounded().await);

        let (cmd_tx2, _cmd_rx2) = mpsc::unbounded_channel();
        let closed2 = Arc::new(StdMutex::new(false));
        let (closed_tx2, closed_rx2) = watch::channel(false);
        let (exit_tx2, exit_rx2) = watch::channel(true);
        let mut handle2 = WorkerSessionHandle::from_raw_with_close_for_test(
            cmd_tx2,
            2,
            None,
            closed2,
            closed_rx2,
            Some(exit_rx2),
        );
        drop(closed_tx2);
        let _ = exit_tx2;
        assert!(
            !handle2.wait_fully_closed(Duration::from_millis(50)).await,
            "dropped closed_tx with false must never report confirmed close"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_audit_session_helper_returns_positive_asid_and_rejects_root_or_invalid_asid() {
        let asid = current_macos_audit_session_id().expect("live macOS session must have positive audit session id");
        assert!(asid > 0);
        assert_eq!(
            validate_macos_audit_session_context(0, 0, asid as i32, None).unwrap_err(),
            "macos_worker_refuses_root_uid"
        );
        assert_eq!(
            validate_macos_audit_session_context(501, -1, 0, Some("eperm")).unwrap_err(),
            "macos_getaudit_addr_failed:eperm"
        );
        assert_eq!(
            validate_macos_audit_session_context(501, 0, 0, None).unwrap_err(),
            "macos_invalid_audit_session_id:0"
        );
        assert_eq!(
            validate_macos_audit_session_context(501, 0, -5, None).unwrap_err(),
            "macos_invalid_audit_session_id:-5"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn macos_non_bootstrap_envelope_validates_challenge_and_omits_authenticated_frame() {
        let short_id = &Uuid::new_v4().simple().to_string()[..8];
        let short_base = std::env::temp_dir().join(format!("rd_nb_{short_id}"));
        fs::create_dir_all(&short_base).unwrap();
        let uid = unsafe { libc::geteuid() };
        let expected_chal = generate_nonce_b64url();
        assert_eq!(expected_chal.len(), 43);
        assert!(expected_chal
            .bytes()
            .all(|b| matches!(b, b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_')));

        // 1. Valid HELLO without bootstrap: accepts directly and sends HOST_COMMAND without AUTHENTICATED
        let (sock1, listener1) = create_secure_uds_listener(&short_base, "ok.sock").unwrap();
        let (ev_tx1, mut ev_rx1) = mpsc::unbounded_channel();
        let chal1 = expected_chal.clone();
        let srv1 = tokio::spawn(async move {
            accept_uds_worker(
                listener1,
                IpcMode::MacosEnvelope {
                    uid,
                    expected_generation: Some(1),
                    expected_challenge: Some(chal1),
                    send_authenticated: false,
                },
                1,
                Duration::from_secs(2),
                Duration::from_secs(2),
                ev_tx1,
            )
            .await
        });

        let c1 = tokio::net::UnixStream::connect(&sock1).await.unwrap();
        let (r1, mut w1) = c1.into_split();
        let mut reader1 = BufReader::new(r1);
        w1.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_HELLO,
                    "ipcVersion": 1,
                    "workerGeneration": 1,
                    "challenge": expected_chal,
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        let handle1 = srv1.await.unwrap().unwrap();
        handle1.send(sample_prepare("s_nb", "view", 0)).unwrap();

        let first_frame = read_bounded_jsonl_line(&mut reader1, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
            .await
            .unwrap()
            .unwrap();
        let expected_host_prefix = format!(
            "{{\"type\":\"{}\",\"ipcVersion\":1,\"workerGeneration\":1,\"command\":{{",
            MACOS_IPC_MSG_HOST_COMMAND
        );
        assert!(
            first_frame.starts_with(&expected_host_prefix) && first_frame.ends_with("}}"),
            "non-bootstrap host_command wire key order mismatch: {first_frame}"
        );
        // Counterexample proof: building the same envelope with serde_json::json! (BTreeMap-backed
        // without preserve_order) emits `"command":` first, which native `ClassifyHostFrame` /
        // `ParseHostCommandFrame` rejects with EX_PROTOCOL.
        let unordered_counterexample = serde_json::to_string(&json!({
            "type": MACOS_IPC_MSG_HOST_COMMAND,
            "ipcVersion": REMOTE_DESKTOP_WORKER_IPC_VERSION,
            "workerGeneration": 1,
            "command": sample_prepare("s_nb", "view", 0),
        }))
        .unwrap();
        assert!(unordered_counterexample.starts_with("{\"command\":"));
        assert!(!unordered_counterexample.starts_with("{\"type\":"));

        let first_val: Value = serde_json::from_str(&first_frame).unwrap();
        assert_ne!(first_val["type"], MACOS_IPC_MSG_AUTHENTICATED);
        assert_eq!(first_val["type"], MACOS_IPC_MSG_HOST_COMMAND);
        assert_eq!(first_val["workerGeneration"], 1);
        assert_eq!(first_val["command"]["sessionId"], "s_nb");

        // Verify reply writer family preserves exact sequential key order expected by native worker parsers
        w1.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_VIRTUAL_DISPLAY_REQUEST,
                    "ipcVersion": 1,
                    "workerGeneration": 1,
                    "requestId": 3,
                    "request": { "action": "readiness" }
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        let vd_reply =
            read_bounded_jsonl_line(&mut reader1, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
                .await
                .unwrap()
                .unwrap();
        assert_eq!(
            vd_reply,
            format!(
                "{{\"type\":\"{}\",\"ipcVersion\":1,\"workerGeneration\":1,\"requestId\":3,\"reply\":{{\"ok\":false,\"error\":\"unsupported\"}}}}",
                MACOS_IPC_MSG_VIRTUAL_DISPLAY_REPLY
            )
        );

        w1.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_UNLOCK_REQUEST,
                    "ipcVersion": 1,
                    "workerGeneration": 1,
                    "requestId": 4,
                    "reveal": false
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        let unlock_reply =
            read_bounded_jsonl_line(&mut reader1, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
                .await
                .unwrap()
                .unwrap();
        assert_eq!(
            unlock_reply,
            format!(
                "{{\"type\":\"{}\",\"ipcVersion\":1,\"workerGeneration\":1,\"requestId\":4,\"configured\":false,\"secret\":\"\"}}",
                MACOS_IPC_MSG_UNLOCK_REPLY
            )
        );

        w1.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_PRIVACY_REQUEST,
                    "ipcVersion": 1,
                    "workerGeneration": 1,
                    "requestId": 5,
                    "shield": false
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        let priv_reply =
            read_bounded_jsonl_line(&mut reader1, MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES)
                .await
                .unwrap()
                .unwrap();
        assert_eq!(
            priv_reply,
            format!(
                "{{\"type\":\"{}\",\"ipcVersion\":1,\"workerGeneration\":1,\"requestId\":5,\"shielded\":false,\"inputReleased\":true,\"realFrameGeneration\":0}}",
                MACOS_IPC_MSG_PRIVACY_REPLY
            )
        );

        drop(w1);
        let _ = ev_rx1.recv().await;

        // 2. Wrong challenge in HELLO must fail closed with macos_hello_invalid_fields
        let (sock2, listener2) = create_secure_uds_listener(&short_base, "bad_chal.sock").unwrap();
        let (ev_tx2, _ev_rx2) = mpsc::unbounded_channel();
        let chal2 = expected_chal.clone();
        let srv2 = tokio::spawn(async move {
            accept_uds_worker(
                listener2,
                IpcMode::MacosEnvelope {
                    uid,
                    expected_generation: Some(1),
                    expected_challenge: Some(chal2),
                    send_authenticated: false,
                },
                1,
                Duration::from_secs(2),
                Duration::from_secs(2),
                ev_tx2,
            )
            .await
        });
        let c2 = tokio::net::UnixStream::connect(&sock2).await.unwrap();
        let (_r2, mut w2) = c2.into_split();
        w2.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_HELLO,
                    "ipcVersion": 1,
                    "workerGeneration": 1,
                    "challenge": generate_nonce_b64url(),
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(srv2.await.unwrap().unwrap_err(), "macos_hello_invalid_fields");

        // 3. Stale workerGeneration must fail closed with macos_hello_invalid_fields
        let (sock3, listener3) = create_secure_uds_listener(&short_base, "bad_gen.sock").unwrap();
        let (ev_tx3, _ev_rx3) = mpsc::unbounded_channel();
        let chal3 = expected_chal.clone();
        let srv3 = tokio::spawn(async move {
            accept_uds_worker(
                listener3,
                IpcMode::MacosEnvelope {
                    uid,
                    expected_generation: Some(3),
                    expected_challenge: Some(chal3),
                    send_authenticated: false,
                },
                3,
                Duration::from_secs(2),
                Duration::from_secs(2),
                ev_tx3,
            )
            .await
        });
        let c3 = tokio::net::UnixStream::connect(&sock3).await.unwrap();
        let (_r3, mut w3) = c3.into_split();
        w3.write_all(
            &frame_jsonl(
                &json!({
                    "type": MACOS_IPC_MSG_HELLO,
                    "ipcVersion": 1,
                    "workerGeneration": 2,
                    "challenge": expected_chal,
                }),
                MACOS_REMOTE_DESKTOP_IPC_MAX_FRAME_BYTES,
            )
            .unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(srv3.await.unwrap().unwrap_err(), "macos_hello_invalid_fields");

        let _ = fs::remove_dir_all(&short_base);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_platform_launcher_spawns_launch_agent_with_required_env_and_fallback_socket_path() {
        use std::os::unix::fs::PermissionsExt;

        // Long state_dir exceeding MACOS_UNIX_SOCKET_PATH_MAX_BYTES to also exercise temp_dir fallback
        let base = std::env::temp_dir().join(format!(
            "imcodes_macos_launcher_{}_{}",
            "x".repeat(80),
            Uuid::new_v4()
        ));
        fs::create_dir_all(&base).unwrap();
        let worker_script = base.join("mock-macos-worker.py");
        let captured_json = base.join("captured_launch.json");
        let script_body = format!(
            r#"#!/usr/bin/env python3
import json, os, socket, sys

info = {{
    "argv": sys.argv[1:],
    "socket": os.environ.get("IMCODES_REMOTE_DESKTOP_SOCKET", ""),
    "challenge": os.environ.get("IMCODES_REMOTE_DESKTOP_LAUNCH_CHALLENGE", ""),
    "generation": os.environ.get("IMCODES_REMOTE_DESKTOP_WORKER_GENERATION", ""),
    "sessionType": os.environ.get("IMCODES_REMOTE_DESKTOP_SESSION_TYPE", ""),
    "auditSessionId": os.environ.get("IMCODES_REMOTE_DESKTOP_AUDIT_SESSION_ID", ""),
}}
with open({captured:?}, "w") as f:
    json.dump(info, f)

sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
sock.connect(info["socket"])
hello = {{
    "type": "remote_desktop.macos_ipc.hello",
    "ipcVersion": 1,
    "workerGeneration": int(info["generation"]),
    "challenge": info["challenge"],
}}
sock.sendall((json.dumps(hello) + "\n").encode())
buf = b""
while b"\n" not in buf:
    chunk = sock.recv(65536)
    if not chunk:
        break
    buf += chunk
line = buf.split(b"\n", 1)[0].decode()
expected_prefix = '{{"type":"remote_desktop.macos_ipc.host_command","ipcVersion":1,"workerGeneration":' + info["generation"] + ',"command":{{'
assert line.startswith(expected_prefix) and line.endswith("}}}}"), f"host_command raw key order mismatch: {{line}}"
frame = json.loads(line)
assert frame["type"] == "remote_desktop.macos_ipc.host_command", f"unexpected first frame: {{frame}}"
reply = {{
    "type": "remote_desktop.macos_ipc.worker_message",
    "ipcVersion": 1,
    "workerGeneration": int(info["generation"]),
    "message": {{
        "type": "remote_desktop.answer",
        "requestId": "req_1",
        "sessionId": frame["command"]["sessionId"],
        "capability": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "sdp": "v=0",
    }},
}}
sock.sendall((json.dumps(reply) + "\n").encode())
"#,
            captured = captured_json.to_string_lossy().into_owned(),
        );
        fs::write(&worker_script, script_body).unwrap();
        fs::set_permissions(&worker_script, fs::Permissions::from_mode(0o755)).unwrap();

        let worker_path_for_verifier = worker_script.clone();
        let launcher = PlatformWorkerLauncher::new(
            base.clone(),
            Arc::new(move || Ok(worker_path_for_verifier.clone())),
            Arc::new(Vec::new),
        );
        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        // Pass connection_generation = 0 to prove IMCODES_REMOTE_DESKTOP_WORKER_GENERATION never becomes "0"
        let (handle, nonce) = launcher.start_worker(0, ev_tx).await.unwrap();
        assert!(nonce.is_none());
        handle.send(sample_prepare("sess_mac_launch", "view", 0)).unwrap();

        let ev = tokio::time::timeout(Duration::from_secs(5), ev_rx.recv())
            .await
            .unwrap()
            .unwrap();
        match ev {
            WorkerEvent::Line(txt) => {
                let msg: Value = serde_json::from_str(&txt).unwrap();
                assert_eq!(msg["type"], "remote_desktop.answer");
                assert_eq!(msg["sessionId"], "sess_mac_launch");
            }
            WorkerEvent::Disconnected(e) => panic!("unexpected worker disconnect: {e}"),
        }

        let captured: Value = serde_json::from_str(&fs::read_to_string(&captured_json).unwrap()).unwrap();
        assert_eq!(captured["argv"], json!(["--macos-remote-desktop-launch-agent"]));
        let sock_env = captured["socket"].as_str().unwrap();
        assert!(sock_env.starts_with('/'));
        assert!(sock_env.len() <= MACOS_UNIX_SOCKET_PATH_MAX_BYTES);
        let chal_env = captured["challenge"].as_str().unwrap();
        assert_eq!(chal_env.len(), 43);
        assert!(chal_env
            .bytes()
            .all(|b| matches!(b, b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_')));
        assert_eq!(captured["generation"], "1");
        assert_eq!(captured["sessionType"], "Aqua");
        let expected_asid = current_macos_audit_session_id().unwrap().to_string();
        assert_eq!(captured["auditSessionId"], expected_asid);

        drop(handle);
        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn ordinary_user_ipc_enforces_principal_isolation_and_nonce_auth() {
        let expected_user_sid = "S-1-5-21-1000000000-2000000000-3000000000-1001";
        let other_user_sid = "S-1-5-21-1000000000-2000000000-3000000000-1002";

        // 1. Broad/invalid SIDs fail closed before any IPC listener/worker starts.
        assert!(super::super::windows_session::build_pipe_security_sddl("S-1-5-11").is_err());
        assert!(super::super::windows_session::build_pipe_security_sddl("S-1-1-0").is_err());
        let sddl = super::super::windows_session::build_pipe_security_sddl(expected_user_sid)
            .expect("concrete active user SID builds least-privilege SDDL");
        assert!(!sddl.contains("S-1-5-11"));

        // Helper exercising the same principal-isolation gate + RawWorkerJsonl nonce pump.
        async fn connect_fixture(
            expected_sid: &str,
            caller_sid: &str,
            hello_line: &str,
            expected_nonce: &str,
        ) -> Result<Option<u32>, String> {
            if !super::super::windows_session::is_authorized_pipe_principal(expected_sid, caller_sid)
            {
                return Err("pipe_access_denied_for_principal".to_string());
            }
            let (server, mut client) = tokio::io::duplex(4096);
            let (reader, writer) = tokio::io::split(server);
            let (_out_tx, out_rx) = mpsc::unbounded_channel();
            let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
            let closed = Arc::new(StdMutex::new(false));
            let (closed_tx, _closed_rx) = watch::channel(false);
            let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
            tokio::spawn(pump_framed_stream(
                reader,
                writer,
                IpcMode::RawWorkerJsonl {
                    expected_nonce: expected_nonce.to_string(),
                },
                REMOTE_DESKTOP_WORKER_MAX_LINE_BYTES,
                Duration::from_secs(2),
                out_rx,
                ev_tx,
                closed,
                Arc::new(closed_tx),
                ready_tx,
            ));

            client.write_all(hello_line.as_bytes()).await.unwrap();
            client.write_all(b"\n").await.unwrap();
            let pid = ready_rx
                .await
                .map_err(|_| "handshake_dropped".to_string())??;
            if pid.is_some() {
                assert!(ev_rx.try_recv().is_err());
            }
            Ok(pid)
        }

        let nonce = "expected_secret_nonce_123456";
        let valid_hello = serde_json::json!({
            "type": super::REMOTE_DESKTOP_WORKER_HELLO_TYPE,
            "ipcVersion": super::REMOTE_DESKTOP_WORKER_IPC_VERSION,
            "pid": 4242,
            "nonce": nonce,
        })
        .to_string();

        // Expected active user with valid nonce succeeds.
        assert_eq!(
            connect_fixture(expected_user_sid, expected_user_sid, &valid_hello, nonce)
                .await
                .expect("expected ordinary user with valid nonce should connect"),
            Some(4242)
        );

        // Unrelated local user SID is denied even if knowing nonce.
        assert_eq!(
            connect_fixture(expected_user_sid, other_user_sid, &valid_hello, nonce)
                .await
                .unwrap_err(),
            "pipe_access_denied_for_principal"
        );

        // Expected user with wrong nonce fails handshake authentication.
        let wrong_hello = serde_json::json!({
            "type": super::REMOTE_DESKTOP_WORKER_HELLO_TYPE,
            "ipcVersion": super::REMOTE_DESKTOP_WORKER_IPC_VERSION,
            "pid": 4242,
            "nonce": "wrong_nonce",
        })
        .to_string();
        assert_eq!(
            connect_fixture(expected_user_sid, expected_user_sid, &wrong_hello, nonce)
                .await
                .unwrap_err(),
            "hello_nonce_mismatch"
        );

        // Expected user sending unauthenticated spoof frame before hello fails closed.
        let spoof = serde_json::json!({
            "type": super::REMOTE_DESKTOP_MSG_ANSWER,
            "sessionId": "s1",
            "sdp": "v=0",
        });
        assert!(connect_fixture(
            expected_user_sid,
            expected_user_sid,
            &spoof.to_string(),
            nonce
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn pending_worker_launch_guard_terminates_and_completes_waiter_on_select_cancel() {
        use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};

        // 1. Cancellation via tokio::select! drops the pending launch future mid-await:
        //    terminate_fn MUST fire, waiter task MUST complete cleanly, and exit_rx MUST become true.
        let terminated = Arc::new(AtomicBool::new(false));
        let (proc_kill_tx, proc_kill_rx) = tokio::sync::oneshot::channel::<()>();
        let (exit_tx, mut exit_rx) = watch::channel(false);
        let (waiter_done_tx, waiter_done_rx) = tokio::sync::oneshot::channel::<()>();

        let term_flag = Arc::clone(&terminated);
        let wait_task = tokio::spawn(async move {
            let _ = proc_kill_rx.await;
            let _ = exit_tx.send(true);
            let _ = waiter_done_tx.send(());
        });
        let guard = PendingWorkerLaunchGuard::new(
            move || {
                term_flag.store(true, AtomicOrdering::Release);
                let _ = proc_kill_tx.send(());
            },
            wait_task,
        );

        let (revoke_tx, revoke_rx) = tokio::sync::oneshot::channel::<()>();
        let launch_fut = async move {
            let _guard = guard;
            // Simulate waiting indefinitely for pipe connect or hello handshake.
            std::future::pending::<()>().await;
            #[allow(unreachable_code)]
            Ok::<(), String>(())
        };
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            let _ = revoke_tx.send(());
        });

        let selected = tokio::select! {
            _ = revoke_rx => Err("session_revoked".to_string()),
            res = launch_fut => res,
        };
        assert_eq!(selected.unwrap_err(), "session_revoked");
        assert!(terminated.load(AtomicOrdering::Acquire));
        tokio::time::timeout(Duration::from_secs(1), waiter_done_rx)
            .await
            .expect("waiter task should finish instead of hanging")
            .unwrap();
        tokio::time::timeout(Duration::from_secs(1), exit_rx.changed())
            .await
            .ok();
        assert!(*exit_rx.borrow());

        // 2. Explicit error cleanup (`cancel_and_wait`) terminates and awaits waiter exit.
        let (kill2_tx, kill2_rx) = tokio::sync::oneshot::channel::<()>();
        let (exit2_tx, exit2_rx) = watch::channel(false);
        let wait2 = tokio::spawn(async move {
            let _ = kill2_rx.await;
            let _ = exit2_tx.send(true);
        });
        let guard2 = PendingWorkerLaunchGuard::new(
            move || {
                let _ = kill2_tx.send(());
            },
            wait2,
        );
        guard2.cancel_and_wait(Duration::from_secs(1)).await;
        assert!(*exit2_rx.borrow());

        // 3. Disarm after handshake success keeps worker alive until natural exit.
        let disarmed_killed = Arc::new(AtomicBool::new(false));
        let disarmed_killed_flag = Arc::clone(&disarmed_killed);
        let (exit3_tx, exit3_rx) = watch::channel(false);
        let (natural_tx, natural_rx) = tokio::sync::oneshot::channel::<()>();
        let wait3 = tokio::spawn(async move {
            let _ = natural_rx.await;
            let _ = exit3_tx.send(true);
        });
        let guard3 = PendingWorkerLaunchGuard::new(
            move || {
                disarmed_killed_flag.store(true, AtomicOrdering::Release);
            },
            wait3,
        );
        guard3.disarm();
        assert!(!disarmed_killed.load(AtomicOrdering::Acquire));
        assert!(!*exit3_rx.borrow());
        let _ = natural_tx.send(());
    }

    #[tokio::test]
    async fn runtime_ordinary_session_watchdog_and_send_fail_closed_on_lock_transition() {
        use std::sync::atomic::{AtomicBool, AtomicU8, Ordering as AtomicOrdering};

        // Case 1: Background watchdog stops an already-running session automatically on Lock transition.
        let lock_state = Arc::new(AtomicU8::new(0)); // 0 = valid, 1 = locked, 2 = unknown
        let terminated = Arc::new(AtomicBool::new(false));
        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<Value>();
        let outbound_tx_arc = Arc::new(StdMutex::new(Some(cmd_tx)));
        let closed = Arc::new(StdMutex::new(false));
        let (closed_tx, closed_rx) = watch::channel(false);
        let closed_tx_arc = Arc::new(closed_tx);
        let (_exit_tx, exit_rx) = watch::channel(false);
        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();

        let state_check = Arc::clone(&lock_state);
        let term_flag = Arc::clone(&terminated);
        let (session_check, revoke_action) = super::spawn_ordinary_session_watchdog(
            Duration::from_millis(15),
            Arc::new(move || match state_check.load(AtomicOrdering::Acquire) {
                0 => Ok(()),
                1 => Err("session_locked"),
                _ => Err("session_lock_state_unknown"),
            }),
            Arc::clone(&closed),
            Arc::clone(&outbound_tx_arc),
            Arc::clone(&closed_tx_arc),
            exit_rx.clone(),
            ev_tx,
            Arc::new(move || {
                term_flag.store(true, AtomicOrdering::Release);
            }),
        );
        let handle = WorkerSessionHandle {
            outbound_tx: outbound_tx_arc,
            worker_pid: Some(777),
            connection_generation: 1,
            closed: Arc::clone(&closed),
            closed_rx: closed_rx.clone(),
            exit_rx: Some(exit_rx),
            session_check: Some(session_check),
            revoke_action: Some(revoke_action),
        };

        // While unlocked, commands flow cleanly.
        handle.send(serde_json::json!({"type": "ping"})).unwrap();
        assert_eq!(cmd_rx.recv().await.unwrap()["type"], "ping");

        // Transition active session to Locked without sending any command:
        // watchdog must terminate worker, close IPC, and emit protected_desktop.
        lock_state.store(1, AtomicOrdering::Release);
        match tokio::time::timeout(Duration::from_secs(1), ev_rx.recv())
            .await
            .expect("watchdog should emit disconnect quickly on lock")
            .unwrap()
        {
            WorkerEvent::Disconnected(reason) => assert_eq!(reason, "protected_desktop"),
            WorkerEvent::Line(l) => panic!("unexpected line after lock: {l}"),
        }
        assert!(terminated.load(AtomicOrdering::Acquire));
        assert!(handle.is_closed());
        assert!(*closed_rx.borrow());
        assert!(handle.send(serde_json::json!({"type": "after_lock"})).is_err());
        assert!(cmd_rx.try_recv().is_err());

        // Case 2: Synchronous `send()` before next watchdog tick blocks unknown/lock state immediately.
        let lock_state2 = Arc::new(AtomicU8::new(0));
        let terminated2 = Arc::new(AtomicBool::new(false));
        let (cmd2_tx, mut cmd2_rx) = mpsc::unbounded_channel::<Value>();
        let outbound2_arc = Arc::new(StdMutex::new(Some(cmd2_tx)));
        let closed2 = Arc::new(StdMutex::new(false));
        let (closed2_tx, closed2_rx) = watch::channel(false);
        let closed2_tx_arc = Arc::new(closed2_tx);
        let (_exit2_tx, exit2_rx) = watch::channel(false);
        let (ev2_tx, mut ev2_rx) = mpsc::unbounded_channel();

        let state_check2 = Arc::clone(&lock_state2);
        let term_flag2 = Arc::clone(&terminated2);
        let (session_check2, revoke_action2) = super::spawn_ordinary_session_watchdog(
            Duration::from_secs(60),
            Arc::new(move || match state_check2.load(AtomicOrdering::Acquire) {
                0 => Ok(()),
                1 => Err("session_locked"),
                _ => Err("session_lock_state_unknown"),
            }),
            Arc::clone(&closed2),
            Arc::clone(&outbound2_arc),
            Arc::clone(&closed2_tx_arc),
            exit2_rx.clone(),
            ev2_tx,
            Arc::new(move || {
                term_flag2.store(true, AtomicOrdering::Release);
            }),
        );
        let handle2 = WorkerSessionHandle {
            outbound_tx: outbound2_arc,
            worker_pid: Some(778),
            connection_generation: 2,
            closed: Arc::clone(&closed2),
            closed_rx: closed2_rx,
            exit_rx: Some(exit2_rx),
            session_check: Some(session_check2),
            revoke_action: Some(revoke_action2),
        };

        lock_state2.store(2, AtomicOrdering::Release);
        assert_eq!(
            handle2
                .send(serde_json::json!({"type": "prepare_while_unknown"}))
                .unwrap_err(),
            "protected_desktop"
        );
        assert!(terminated2.load(AtomicOrdering::Acquire));
        assert!(cmd2_rx.try_recv().is_err());
        match ev2_rx.try_recv().unwrap() {
            WorkerEvent::Disconnected(reason) => assert_eq!(reason, "protected_desktop"),
            WorkerEvent::Line(l) => panic!("unexpected line: {l}"),
        }
    }

    #[cfg(unix)]
    #[test]
    fn macos_parse_launchctl_aqua_asid_validates_session_and_asid() {
        let sample = "\
gui/501 = {
\ttype = login
\thandle = 100017
\tsession = Aqua
\tsecurity context = {
\t\tuid = 501
\t\tasid = 100017
\t}
\tservices = {
\t\t0\t0\tcom.example.foo
\t}
}
";
        assert_eq!(parse_launchctl_aqua_asid(sample).unwrap(), 100017);

        let background = "\
user/501 = {
\tsession = Background
\tsecurity context = {
\t\tasid = 100001
\t}
}
";
        assert_eq!(
            parse_launchctl_aqua_asid(background).unwrap_err(),
            "macos_no_active_aqua_user"
        );

        let zero_asid = "\
gui/501 = {
\tsession = Aqua
\tsecurity context = {
\t\tasid = 0
\t}
}
";
        assert_eq!(
            parse_launchctl_aqua_asid(zero_asid).unwrap_err(),
            "macos_invalid_audit_session_id:0"
        );

        let spoofed_in_services = "\
gui/501 = {
\tsession = Background
\tservices = {
\t\tsession = Aqua
\t\tasid = 12345
\t}
}
";
        assert_eq!(
            parse_launchctl_aqua_asid(spoofed_in_services).unwrap_err(),
            "macos_no_active_aqua_user"
        );
    }

    #[cfg(unix)]
    #[test]
    fn macos_is_sealed_root_component_dir_checks_lexicals_ownership_and_mode() {
        assert!(is_sealed_root_dir_entry(true, false, 0, 0o40755));
        assert!(is_sealed_root_dir_entry(true, false, 0, 0o40750));
        assert!(is_sealed_root_dir_entry(true, false, 0, 0o40700));
        assert!(!is_sealed_root_dir_entry(true, true, 0, 0o40755));
        assert!(!is_sealed_root_dir_entry(false, false, 0, 0o100755));
        assert!(!is_sealed_root_dir_entry(true, false, 501, 0o40755));
        assert!(!is_sealed_root_dir_entry(true, false, 0, 0o40775));
        assert!(!is_sealed_root_dir_entry(true, false, 0, 0o40757));

        let base = std::env::temp_dir().join(format!("rd_seal_{}", Uuid::new_v4().simple()));
        let sub = base.join("comp");
        fs::create_dir_all(&sub).unwrap();
        let sym = base.join("link");
        std::os::unix::fs::symlink(&sub, &sym).unwrap();

        assert!(!is_sealed_root_component_dir(Path::new("relative/path")));
        assert!(!is_sealed_root_component_dir(Path::new("/")));
        assert!(!is_sealed_root_component_dir(Path::new("/usr/local/")));
        assert!(!is_sealed_root_component_dir(Path::new("/usr//local")));
        assert!(!is_sealed_root_component_dir(Path::new("/usr/./local")));
        assert!(!is_sealed_root_component_dir(Path::new("/usr/../usr")));
        assert!(!is_sealed_root_component_dir(&base.join("missing")));
        assert!(!is_sealed_root_component_dir(&sym));
        // Non-root user temp directory fails uid == 0 check.
        if unsafe { libc::geteuid() } != 0 {
            assert!(!is_sealed_root_component_dir(&sub));
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn macos_responsible_open_args_and_command_spec_preserve_discrete_args_with_spaces() {
        let app_path = Path::new(MACOS_AIDESK_RESPONSIBLE_APP_PATH);
        let comp_dir = Path::new("/Library/Application Support/imcodes/my components");
        let exe_path = comp_dir.join("imcodes-edge");
        let sock_path = OsString::from("/private/tmp/imcodes rd/rd-1.sock");
        let envs: [(&str, &OsStr); 5] = [
            (MACOS_RD_ENV_SOCKET, sock_path.as_os_str()),
            (MACOS_RD_ENV_LAUNCH_CHALLENGE, OsStr::new("chal_123")),
            (MACOS_RD_ENV_WORKER_GENERATION, OsStr::new("7")),
            (MACOS_RD_ENV_SESSION_TYPE, OsStr::new(MACOS_RD_SESSION_TYPE_AQUA)),
            (MACOS_RD_ENV_AUDIT_SESSION_ID, OsStr::new("100017")),
        ];

        let open_args = build_macos_open_responsible_args(app_path, comp_dir, &envs);
        let expected_open: Vec<OsString> = vec![
            "-n",
            "-W",
            "-g",
            "--env",
            "IMCODES_REMOTE_DESKTOP_SOCKET=/private/tmp/imcodes rd/rd-1.sock",
            "--env",
            "IMCODES_REMOTE_DESKTOP_LAUNCH_CHALLENGE=chal_123",
            "--env",
            "IMCODES_REMOTE_DESKTOP_WORKER_GENERATION=7",
            "--env",
            "IMCODES_REMOTE_DESKTOP_SESSION_TYPE=Aqua",
            "--env",
            "IMCODES_REMOTE_DESKTOP_AUDIT_SESSION_ID=100017",
            MACOS_AIDESK_RESPONSIBLE_APP_PATH,
            "--args",
            "--aidesk-component-dir=/Library/Application Support/imcodes/my components",
            MACOS_RD_LAUNCH_AGENT_ARG,
        ]
        .into_iter()
        .map(OsString::from)
        .collect();
        assert_eq!(open_args, expected_open);

        // 1. Non-root + sealed + responsible app -> /usr/bin/open
        let (prog1, args1, pass_env1) =
            build_macos_worker_command_spec(&exe_path, Some(app_path), Some(comp_dir), None, &envs);
        assert_eq!(prog1, OsString::from("/usr/bin/open"));
        assert_eq!(args1, expected_open);
        assert!(!pass_env1);

        // 2. Root + sealed + responsible app -> /bin/launchctl asuser <uid> /usr/bin/open ...
        let (prog2, args2, pass_env2) = build_macos_worker_command_spec(
            &exe_path,
            Some(app_path),
            Some(comp_dir),
            Some(501),
            &envs,
        );
        assert_eq!(prog2, OsString::from("/bin/launchctl"));
        assert_eq!(args2[0], OsString::from("asuser"));
        assert_eq!(args2[1], OsString::from("501"));
        assert_eq!(args2[2], OsString::from("/usr/bin/open"));
        assert_eq!(&args2[3..], expected_open.as_slice());
        assert!(!pass_env2);

        // 3. Root fallback (unsealed or app missing) -> /bin/launchctl asuser <uid> /usr/bin/env K=V ... exe --macos-remote-desktop-launch-agent
        let (prog3, args3, pass_env3) =
            build_macos_worker_command_spec(&exe_path, None, None, Some(501), &envs);
        assert_eq!(prog3, OsString::from("/bin/launchctl"));
        assert!(!pass_env3);
        let expected_root_fallback: Vec<OsString> = vec![
            OsString::from("asuser"),
            OsString::from("501"),
            OsString::from("/usr/bin/env"),
            OsString::from("IMCODES_REMOTE_DESKTOP_SOCKET=/private/tmp/imcodes rd/rd-1.sock"),
            OsString::from("IMCODES_REMOTE_DESKTOP_LAUNCH_CHALLENGE=chal_123"),
            OsString::from("IMCODES_REMOTE_DESKTOP_WORKER_GENERATION=7"),
            OsString::from("IMCODES_REMOTE_DESKTOP_SESSION_TYPE=Aqua"),
            OsString::from("IMCODES_REMOTE_DESKTOP_AUDIT_SESSION_ID=100017"),
            exe_path.as_os_str().to_os_string(),
            OsString::from(MACOS_RD_LAUNCH_AGENT_ARG),
        ];
        assert_eq!(args3, expected_root_fallback);

        // 4. Non-root fallback -> direct exe + --macos-remote-desktop-launch-agent with envs
        let (prog4, args4, pass_env4) =
            build_macos_worker_command_spec(&exe_path, Some(app_path), None, None, &envs);
        assert_eq!(prog4, exe_path.as_os_str().to_os_string());
        assert_eq!(args4, vec![OsString::from(MACOS_RD_LAUNCH_AGENT_ARG)]);
        assert!(pass_env4);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_uds_listener_and_peer_uid_verification_enforce_expected_uid() {
        let short_id = &Uuid::new_v4().simple().to_string()[..8];
        let dir = std::env::temp_dir().join(format!("rd_uid_{short_id}"));
        let my_uid = unsafe { libc::geteuid() };
        let (sock_path, listener) =
            create_secure_uds_listener_for_uid(&dir, "u.sock", Some(my_uid)).unwrap();
        let client_fut = tokio::net::UnixStream::connect(&sock_path);
        let accept_fut = listener.accept();
        let (client_res, accept_res) = tokio::join!(client_fut, accept_fut);
        let _client = client_res.unwrap();
        let (server_stream, _) = accept_res.unwrap();

        assert_eq!(verify_unix_peer_uid(&server_stream, my_uid).unwrap(), my_uid);
        assert_eq!(verify_unix_peer_same_uid(&server_stream).unwrap(), my_uid);
        let mismatched = my_uid.saturating_add(1);
        let err = verify_unix_peer_uid(&server_stream, mismatched).unwrap_err();
        assert_eq!(
            err,
            format!("uds_peer_uid_mismatch:expected={mismatched},actual={my_uid}")
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
